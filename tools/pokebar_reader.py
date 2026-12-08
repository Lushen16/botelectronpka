"""Leitor passivo zero-scan da Pokebar (OTClient x64 / PokeAlliance).

Segue apenas ponteiros a partir de `base + uiRootRva` (`g_ui.m_rootWidget`)
sem varrer secoes ou heap do processo.
"""
import argparse
from collections import deque
import json
import re
import struct
import sys

DEFAULT_UI_ROOT_RVA = 0x3A39648
UI_ID_OFFSET = 0x20
UI_TOOLTIP_OFFSET = 0x40
UI_PARENT_ID_OFFSET = 0xB8
UI_CHILDREN_OFFSET = 0xF0
UILABEL_TEXT_OFFSET = 0x4E8
UILABEL_DRAW_TEXT_OFFSET = 0x508

PRIORITY_IDS = frozenset({
    'gameRootPanel',
    'gameLeftPanels',
    'gameRightPanels',
    'leftPanel1',
    'leftPanel2',
    'rightPanel1',
    'rightPanel2',
    'pokeBar',
})
_PRIORITY_LOWER = frozenset(name.lower() for name in PRIORITY_IDS)
_SLOT_RE = re.compile(r'^poke([1-6])$', re.IGNORECASE)
_PERCENT_RE = re.compile(r'(\d+)\s*%')
_COOLDOWN_RE = re.compile(r'(\d+)\s*/\s*(\d+)')


def _is_user_ptr(ptr):
    return isinstance(ptr, int) and 0x10000 < ptr < 0x7FF000000000 and (ptr % 8) == 0


def read_std_string(read, va):
    """Le uma std::string MSVC x64 (SSO <=15 ou heap ptr) em `va`."""
    if not isinstance(va, int) or not (0x10000 < va < 0x7FF000000000):
        return None
    head = read(va, 0x20)
    if not head or len(head) < 0x20:
        return None
    length, cap = struct.unpack_from('<QQ', head, 0x10)
    if length == 0 or length > 4096 or cap < length or cap > 4096:
        return None
    if cap >= 16:
        pointer = struct.unpack_from('<Q', head, 0)[0]
        if not (0x10000 < pointer < 0x7FF000000000):
            return None
        raw = read(pointer, int(length))
    else:
        if length > 15:
            return None
        raw = head[:int(length)]
    if not raw or len(raw) < length:
        return None
    text = raw.split(b'\x00', 1)[0]
    if not text:
        return None
    try:
        decoded = text.decode('utf-8')
    except UnicodeDecodeError:
        decoded = text.decode('latin-1', 'ignore')
    if decoded and all(ch.isprintable() for ch in decoded):
        return decoded
    return None


def read_ui_children(read, widget_va, max_children=512):
    """Le `m_children` em `widget_va + 0xF0` (MSVC std::deque<std::shared_ptr<UIWidget>>)."""
    if not _is_user_ptr(widget_va):
        return []
    hdr = read(widget_va + UI_CHILDREN_OFFSET, 32)
    if not hdr or len(hdr) < 32:
        return []
    map_ptr, map_size, my_off, my_size = struct.unpack_from('<QQQQ', hdr, 0)
    if not _is_user_ptr(map_ptr):
        return []
    if not (8 <= map_size <= 8192 and (map_size & (map_size - 1)) == 0):
        return []
    if my_size == 0 or my_size > max_children or my_off > 1000000:
        return []
    map_raw = read(map_ptr, map_size * 8)
    if not map_raw or len(map_raw) != map_size * 8:
        return []
    children = []
    for i in range(my_size):
        slot = (my_off + i) % map_size
        blk_ptr = struct.unpack_from('<Q', map_raw, slot * 8)[0]
        if not _is_user_ptr(blk_ptr):
            continue
        pair = read(blk_ptr, 8)
        if not pair or len(pair) < 8:
            continue
        child_va = struct.unpack_from('<Q', pair, 0)[0]
        if _is_user_ptr(child_va):
            children.append(child_va)
    return children


def parse_percent(text):
    """Extrai porcentagem 0..100 de labels como '100%' ou '0%'."""
    if not text:
        return None
    m = _PERCENT_RE.search(text)
    if not m:
        return None
    return max(0, min(100, int(m.group(1))))


def parse_cooldown_pair(text):
    """Extrai par `(movesReady, movesTotal)` de labels como '7/7' ou '0/8'."""
    if not text:
        return None, None
    m = _COOLDOWN_RE.search(text)
    if not m:
        return None, None
    return int(m.group(1)), int(m.group(2))


class PokebarReader:
    """Leitor zero-scan da Pokebar com cache validado do VA de `contentsPanel`."""

    def __init__(self, ui_root_rva=DEFAULT_UI_ROOT_RVA, max_bfs=2048,
                 label_text_offset=None, label_draw_text_offset=None):
        self.ui_root_rva = int(ui_root_rva)
        self.max_bfs = int(max_bfs)
        self.label_text_offset = UILABEL_TEXT_OFFSET if label_text_offset is None else int(label_text_offset)
        self.label_draw_text_offset = (
            UILABEL_DRAW_TEXT_OFFSET if label_draw_text_offset is None else int(label_draw_text_offset)
        )
        self._contents_panel_va = None

    def _is_valid_contents_panel(self, read, va):
        if not _is_user_ptr(va):
            return False
        if read_std_string(read, va + UI_ID_OFFSET) != 'contentsPanel':
            return False
        parent_id = read_std_string(read, va + UI_PARENT_ID_OFFSET)
        return (parent_id or '').lower() == 'pokebar'

    def _find_contents_panel(self, read, base):
        if not base or not isinstance(base, int):
            return None
        raw_root = read(base + self.ui_root_rva, 8)
        if not raw_root or len(raw_root) < 8:
            return None
        root_va = struct.unpack_from('<Q', raw_root, 0)[0]
        if not _is_user_ptr(root_va):
            return None
        if read_std_string(read, root_va + UI_ID_OFFSET) != 'root':
            return None

        queue = deque([root_va])
        seen = set()
        visited = 0
        while queue and visited < self.max_bfs:
            va = queue.popleft()
            if va in seen or not _is_user_ptr(va):
                continue
            seen.add(va)
            visited += 1
            ident = read_std_string(read, va + UI_ID_OFFSET)
            children = read_ui_children(read, va)
            if (ident or '').lower() == 'pokebar':
                for c_va in children:
                    if read_std_string(read, c_va + UI_ID_OFFSET) == 'contentsPanel':
                        return c_va
            prio = []
            for c_va in children:
                if c_va in seen:
                    continue
                c_id = read_std_string(read, c_va + UI_ID_OFFSET)
                if (c_id or '').lower() in _PRIORITY_LOWER:
                    prio.append(c_va)
                else:
                    queue.append(c_va)
            for c_va in reversed(prio):
                queue.appendleft(c_va)
        return None

    def _read_label_text(self, read, va):
        text = read_std_string(read, va + self.label_text_offset)
        if text is not None:
            return text
        return read_std_string(read, va + self.label_draw_text_offset)

    def _read_slot(self, read, slot_va):
        slot_id = read_std_string(read, slot_va + UI_ID_OFFSET)
        m = _SLOT_RE.match(slot_id or '')
        if not m:
            return None
        slot_num = int(m.group(1))
        name = None
        health_percent = None
        moves_ready = None
        moves_total = None
        hotkey = None

        for child_va in read_ui_children(read, slot_va, max_children=32):
            cid = read_std_string(read, child_va + UI_ID_OFFSET)
            if cid == 'portraitClip':
                p_children = read_ui_children(read, child_va, max_children=8)
                portrait_va = None
                for gc_va in p_children:
                    if read_std_string(read, gc_va + UI_ID_OFFSET) == 'portrait':
                        portrait_va = gc_va
                        break
                if portrait_va is None and p_children:
                    portrait_va = p_children[0]
                if portrait_va is not None:
                    name = read_std_string(read, portrait_va + UI_TOOLTIP_OFFSET)
            elif cid == 'portrait' and name is None:
                name = read_std_string(read, child_va + UI_TOOLTIP_OFFSET)
            elif cid == 'percent':
                health_percent = parse_percent(self._read_label_text(read, child_va))
            elif cid == 'cooldownText':
                moves_ready, moves_total = parse_cooldown_pair(self._read_label_text(read, child_va))
            elif cid == 'hotkeyLabel':
                txt = self._read_label_text(read, child_va)
                hotkey = txt.strip() if (txt and txt.strip()) else None

        if not name or not name.strip():
            return None
        return {
            'slot': slot_num,
            'name': name.strip(),
            'hp': health_percent,
            'healthPercent': health_percent,
            'movesReady': moves_ready,
            'movesTotal': moves_total,
            'hotkey': hotkey,
        }

    def sample(self, read, base):
        """Lê os slots 1..6 atuais da Pokebar; nunca propaga exceção."""
        try:
            if not self._is_valid_contents_panel(read, self._contents_panel_va):
                self._contents_panel_va = self._find_contents_panel(read, base)
            if self._contents_panel_va is None:
                return {'roster': [], 'available': False}
            by_slot = {}
            for slot_va in read_ui_children(read, self._contents_panel_va, max_children=32):
                entry = self._read_slot(read, slot_va)
                if entry and entry['slot'] not in by_slot:
                    by_slot[entry['slot']] = entry
            roster = [by_slot[s] for s in sorted(by_slot)]
            return {'roster': roster, 'available': True}
        except Exception:
            return {'roster': [], 'available': False}


def run_selftest() -> int:
    failures = []
    mem = bytearray(0x400000)
    base = 0x100000
    root_rva = 0x200
    heap_cursor = [0x300000]
    deque_cursor = [0x240000]

    def write_str(va, text):
        raw = text.encode('utf-8')
        if len(raw) <= 15:
            mem[va:va + len(raw)] = raw
            struct.pack_into('<QQ', mem, va + 0x10, len(raw), 15)
        else:
            ptr = heap_cursor[0]
            heap_cursor[0] += (len(raw) + 16) & ~15
            mem[ptr:ptr + len(raw)] = raw
            struct.pack_into('<QQQ', mem, va, ptr, 0, len(raw))
            struct.pack_into('<Q', mem, va + 0x18, len(raw) + 8)

    def mk_widget(va, wid, children=None, parent_id=None, tooltip=None, label_text=None, use_draw_only=False):
        children = children or []
        write_str(va + UI_ID_OFFSET, wid)
        if parent_id is not None:
            write_str(va + UI_PARENT_ID_OFFSET, parent_id)
        if tooltip is not None:
            write_str(va + UI_TOOLTIP_OFFSET, tooltip)
        if label_text is not None:
            off = UILABEL_DRAW_TEXT_OFFSET if use_draw_only else UILABEL_TEXT_OFFSET
            write_str(va + off, label_text)
        if children:
            map_va = deque_cursor[0]
            deque_cursor[0] += 0x100
            blk_base = deque_cursor[0]
            deque_cursor[0] += len(children) * 0x20 + 0x20
            map_sz = 8
            my_off = 6
            for idx, c_va in enumerate(children):
                slot = (my_off + idx) % map_sz
                bptr = blk_base + idx * 0x10
                struct.pack_into('<QQ', mem, bptr, c_va, bptr + 0x1000)
                struct.pack_into('<Q', mem, map_va + slot * 8, bptr)
            struct.pack_into('<QQQQ', mem, va + UI_CHILDREN_OFFSET, map_va, map_sz, my_off, len(children))

    def mk_slot(slot_va, slot_id, name, pct_txt, cd_txt, hk_txt):
        children_base = slot_va + 0x800
        bar_va = children_base
        clip_va = children_base + 0x800
        port_va = children_base + 0x1000
        pct_va = children_base + 0x1800
        cd_va = children_base + 0x2000
        hk_va = children_base + 0x2800
        mk_widget(bar_va, 'bar', parent_id=slot_id)
        mk_widget(port_va, 'portrait', parent_id='portraitClip', tooltip=name)
        mk_widget(clip_va, 'portraitClip', children=[port_va], parent_id=slot_id)
        mk_widget(pct_va, 'percent', parent_id=slot_id, label_text=pct_txt)
        mk_widget(cd_va, 'cooldownText', parent_id=slot_id, label_text=cd_txt, use_draw_only=(slot_id == 'poke2'))
        mk_widget(hk_va, 'hotkeyLabel', parent_id=slot_id, label_text=hk_txt)
        mk_widget(slot_va, slot_id, children=[bar_va, clip_va, pct_va, cd_va, hk_va], parent_id='contentsPanel')

    root_va = 0x110000
    grp_va = 0x111000
    glp_va = 0x112000
    lp1_va = 0x113000
    decoy_va = 0x114000
    pb_va = 0x115000
    cp_va = 0x116000
    cp2_va = 0x117000
    s1_va = 0x120000
    s2_va = 0x128000
    s6_va = 0x130000

    mk_slot(s1_va, 'poke1', 'Squirtle', '100%', '7/7', '1')
    mk_slot(s2_va, 'poke2', 'Alolan Ninetales', '0%', '0/8', '2')
    mk_slot(s6_va, 'poke6', 'Steelix', '85%', '9/9', '6')

    mk_widget(cp_va, 'contentsPanel', children=[s1_va, s2_va, s6_va], parent_id='pokeBar')
    mk_widget(pb_va, 'pokeBar', children=[cp_va], parent_id='leftPanel1')
    mk_widget(lp1_va, 'leftPanel1', children=[pb_va], parent_id='gameLeftPanels')
    mk_widget(decoy_va, 'otherPanel', children=[], parent_id='gameRootPanel')
    mk_widget(glp_va, 'gameLeftPanels', children=[lp1_va], parent_id='gameRootPanel')
    mk_widget(grp_va, 'gameRootPanel', children=[decoy_va, glp_va], parent_id='root')
    mk_widget(root_va, 'root', children=[grp_va])
    struct.pack_into('<Q', mem, base + root_rva, root_va)

    reads = []

    def reader(va, n):
        reads.append(va)
        if va < 0 or va + n > len(mem):
            return b''
        return bytes(mem[va:va + n])

    pr = PokebarReader(ui_root_rva=root_rva)
    res1 = pr.sample(reader, base)
    expected = [
        {'slot': 1, 'name': 'Squirtle', 'hp': 100, 'healthPercent': 100, 'movesReady': 7, 'movesTotal': 7, 'hotkey': '1'},
        {'slot': 2, 'name': 'Alolan Ninetales', 'hp': 0, 'healthPercent': 0, 'movesReady': 0, 'movesTotal': 8, 'hotkey': '2'},
        {'slot': 6, 'name': 'Steelix', 'hp': 85, 'healthPercent': 85, 'movesReady': 9, 'movesTotal': 9, 'hotkey': '6'},
    ]
    if not res1['available'] or res1['roster'] != expected:
        failures.append('sample1 mismatch: %s' % res1)
    if pr._contents_panel_va != cp_va:
        failures.append('cache VA mismatch')

    # 2a leitura deve reutilizar cache sem tocar base+root_rva nem root_va.
    reads.clear()
    res2 = pr.sample(reader, base)
    if res2 != res1:
        failures.append('sample2 mismatch')
    if (base + root_rva) in reads or root_va in reads:
        failures.append('cache deveria evitar releitura de root')

    # Mover contentsPanel para cp2_va invalida cache e redescobre.
    mem[cp_va + UI_ID_OFFSET:cp_va + UI_ID_OFFSET + 0x20] = b'\x00' * 0x20
    mk_widget(cp2_va, 'contentsPanel', children=[s6_va], parent_id='pokeBar')
    mk_widget(pb_va, 'pokeBar', children=[cp2_va], parent_id='leftPanel1')
    res3 = pr.sample(reader, base)
    if not res3['available'] or pr._contents_panel_va != cp2_va or len(res3['roster']) != 1 or res3['roster'][0]['slot'] != 6:
        failures.append('rediscover mismatch: %s' % res3)

    # root invalido nao caminha lixo.
    write_str(root_va + UI_ID_OFFSET, 'notRoot')
    pr_bad = PokebarReader(ui_root_rva=root_rva)
    res_bad = pr_bad.sample(reader, base)
    if res_bad != {'roster': [], 'available': False}:
        failures.append('bad root deveria falhar: %s' % res_bad)

    if failures:
        print(json.dumps({'selftest': 'failed', 'failures': failures}))
        return 1
    print(json.dumps({'selftest': 'ok', 'checks': ['sso+heap', 'deque wrap', 'cache', 'rediscover', 'bad-root']}))
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description='Leitor zero-scan da Pokebar.')
    ap.add_argument('--selftest', action='store_true')
    args = ap.parse_args(argv)
    if args.selftest:
        return run_selftest()
    ap.error('--selftest obrigatorio em execucao direta')
    return 2


if __name__ == '__main__':
    sys.exit(main())
