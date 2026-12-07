"""Descoberta offline/dev da cadeia da Pokebar (Fase 2) — SOMENTE LEITURA.

Ferramenta de desenvolvimento para mapear a arvore de widgets do cliente
(`root -> gameRootPanel -> pokeBar -> slots`) e os offsets de
`m_id`/`m_parent`/`m_children`/`UILabel`/`UIProgressBar`, alem do cache de RVAs.

NAO rode contra o cliente em hunt. Read-only: nunca escreve no processo do jogo;
so' usa `ReadProcessMemory` quando chamado com `--pid` numa sessao controlada.

Uso:
  python tools/pokebar_chain_discover.py --selftest         # 100% offline
  python tools/pokebar_chain_discover.py --pid 1234          # descoberta real
  python tools/pokebar_chain_discover.py --pid 1234 --validate-only --rva 0x...
"""

from __future__ import annotations

import argparse
import json
import struct
import sys
import tempfile
import time
from pathlib import Path

TOOLS = Path(__file__).resolve().parent
sys.path.insert(0, str(TOOLS))

SSO_MAX = 15  # std::string MSVC: <=15 bytes ficam inline


# ---------------------------------------------------------------------------
# std::string (MSVC): SSO vs heap.
# Layout 32 bytes: [ptr/cap-data (8)] [size (8)] [cap (8)] [buf 16]
# ---------------------------------------------------------------------------
def read_std_string(read, va):
    """Le um std::string MSVC em `va`. Retorna o texto ou None.
    `read(va, n)` devolve bytes. Trata SSO (size<=15 inline) e heap (ptr/size/cap)."""
    if not va:
        return None
    head = read(va, 0x20)
    return _decode_std_string_bytes(read, head)


def _decode_std_string_bytes(read, head):
    """Decodifica um bloco std::string MSVC ja lido (`len(head) >= 0x20`)."""
    if not head or len(head) < 0x18:
        return None
    length = struct.unpack_from('<Q', head, 0x10)[0]
    cap = struct.unpack_from('<Q', head, 0x18)[0] if len(head) >= 0x20 else 0
    if length == 0 or length > 4096 or cap < length or cap > 4096:
        return None
    if cap >= 16:
        pointer = struct.unpack_from('<Q', head, 0)[0]
        if not (0x10000 < pointer < 0x7FF000000000):
            return None
        raw = read(pointer, int(length))
    else:
        if length > SSO_MAX:
            return None
        raw = head[:int(length)]
    if not raw or len(raw) < length:
        return None
    text = raw.split(b'\x00', 1)[0]
    if len(text) == 0:
        return None
    try:
        decoded = text.decode('utf-8', 'ignore')
    except Exception:
        return None
    if decoded and all(32 <= ord(ch) < 127 for ch in decoded):
        return decoded
    return None


def find_strings_in_block(read, data):
    """Varre offsets alinhados a 8 bytes em `data` em busca de `std::string` MSVC validas."""
    if not data or len(data) < 0x20:
        return []
    found = []
    for off in range(0, len(data) - 0x20 + 1, 8):
        text = _decode_std_string_bytes(read, data[off:off + 0x20])
        if text:
            found.append({'offset': hex(off), 'offsetInt': off, 'text': text})
    return found


def find_deque_candidates(read, data, ui_vtables=None, max_entries=64):
    """Detecta MSVC x64 std::deque<void*> / _Deque_val ({_Map**, _Mapsize, _Myoff, _Mysize})."""
    if not data or len(data) < 32:
        return []
    candidates = []
    # Also support std::deque<std::shared_ptr<T>> (block size = 1 for 16-byte objects) OR std::deque<T*> (block size = 2 for 8-byte pointers).
    for off in range(0, len(data) - 32 + 1, 8):
        map_ptr, map_size, my_off, my_size = struct.unpack_from('<QQQQ', data, off)
        if not (0x10000 < map_ptr < 0x7FF000000000) or (map_ptr % 8) != 0:
            continue
        if not (8 <= map_size <= 4096 and (map_size & (map_size - 1)) == 0):
            continue
        if not (1 <= my_size <= max_entries):
            continue
        if my_off > 1000000:
            continue
        map_raw = read(map_ptr, map_size * 8)
        if not map_raw or len(map_raw) != map_size * 8:
            continue
        for elem_size, block_len in ((16, 1), (8, 2)):
            ptrs = []
            ok = True
            block_cache = {}
            limit = min(my_size, 24)
            for i in range(limit):
                idx = my_off + i
                blk_idx = (idx // block_len) % map_size
                slot_idx = idx % block_len
                blk_ptr = struct.unpack_from('<Q', map_raw, blk_idx * 8)[0]
                if not (0x10000 < blk_ptr < 0x7FF000000000) or (blk_ptr % 8) != 0:
                    ok = False
                    break
                if blk_ptr not in block_cache:
                    braw = read(blk_ptr, block_len * elem_size)
                    if not braw or len(braw) != block_len * elem_size:
                        ok = False
                        break
                    block_cache[blk_ptr] = braw
                p = struct.unpack_from('<Q', block_cache[blk_ptr], slot_idx * elem_size)[0]
                if not (0x10000 < p < 0x7FF000000000) or (p % 8) != 0:
                    ok = False
                    break
                ptrs.append(p)
            if not ok or not ptrs:
                continue
            vt_hits = 0
            for p in ptrs[:6]:
                head = read(p, 8)
                if not head or len(head) < 8:
                    ok = False
                    break
                vt = struct.unpack('<Q', head)[0]
                if ui_vtables and vt in ui_vtables:
                    vt_hits += 1
            if not ok:
                continue
            if ui_vtables and vt_hits == 0:
                continue
            candidates.append({
                'offset': hex(off),
                'kind': 'deque_ptr' if elem_size == 8 else 'deque_shared',
                'elemSize': elem_size,
                'count': my_size,
                'mapSize': map_size,
                'myOff': my_off,
                'vtHits': vt_hits,
                'ptrs': [hex(p) for p in ptrs[:16]],
            })
            break
    return candidates


def find_vector_candidates(read, data, ui_vtables=None, max_entries=64):
    """Localiza campos `{begin, end, cap}` em `data` que parecam `std::vector<void*>` ou `std::vector<shared_ptr>`."""
    if not data or len(data) < 24:
        return []
    candidates = []
    for off in range(0, len(data) - 24 + 1, 8):
        bg, en, cap = struct.unpack_from('<QQQ', data, off)
        if not (0x10000 < bg < 0x7FF000000000) or (bg % 8) != 0:
            continue
        if not (bg < en <= cap):
            continue
        byte_len = en - bg
        cap_len = cap - bg
        for elem_size in (8, 16):
            if byte_len % elem_size != 0 or cap_len % elem_size != 0 or byte_len > max_entries * elem_size or cap_len > 256 * elem_size:
                continue
            raw = read(bg, min(byte_len, 24 * elem_size))
            if not raw:
                continue
            n_read = len(raw) // elem_size
            ptrs = [struct.unpack_from('<Q', raw, i * elem_size)[0] for i in range(n_read)]
            if not (ptrs and all(0x10000 < p < 0x7FF000000000 and p % 8 == 0 for p in ptrs)):
                continue
            vt_hits = 0
            valid_mem = True
            for p in ptrs[:6]:
                head = read(p, 8)
                if not head or len(head) < 8:
                    valid_mem = False
                    break
                if ui_vtables and struct.unpack('<Q', head)[0] in ui_vtables:
                    vt_hits += 1
            if not valid_mem:
                continue
            if ui_vtables and vt_hits == 0:
                continue
            candidates.append({
                'offset': hex(off),
                'kind': 'vector_ptr' if elem_size == 8 else 'vector_shared',
                'elemSize': elem_size,
                'count': byte_len // elem_size,
                'vtHits': vt_hits,
                'ptrs': [hex(p) for p in ptrs[:16]],
            })
            break
    return candidates


# ---------------------------------------------------------------------------
# Guarda anti-scan de 30 min (mesma ideia de item_chain_discover.py).
# ---------------------------------------------------------------------------
SCAN_GUARD_SECONDS = 1800


def guard_check(guard_path, sha, now, fresh=False, seconds=SCAN_GUARD_SECONDS):
    """Retorna None se pode varrer; string de motivo se bloqueado.
    `fresh=True` ignora a guarda (e a regrava)."""
    guard_path = Path(guard_path)
    if not fresh and guard_path.is_file():
        try:
            guard = json.loads(guard_path.read_text(encoding='utf-8'))
            elapsed = now - float(guard.get('at', 0))
            if guard.get('sha') == sha and elapsed < seconds:
                return 'varredura recente (%.0f s) para este build; use --validate-only ou --fresh' % elapsed
        except (OSError, ValueError):
            pass
    guard_path.parent.mkdir(parents=True, exist_ok=True)
    guard_path.write_text(json.dumps({'sha': sha, 'at': now}), encoding='utf-8')
    return None


# ---------------------------------------------------------------------------
# Deteccao sintetica de arvore de widgets (usada no selftest).
# ---------------------------------------------------------------------------
def find_widget_by_id(read, root_va, target_id, max_nodes=512):
    """BFS sintetico na arvore de widgets: primeiro campo = vtable, offsets
    fixos m_id (0x18 std::string ptr), m_children vector (0x30 bg/end/cap).
    Retorna o VA do widget cujo m_id == target_id, ou None."""
    queue = [root_va]
    seen = set()
    visited = 0
    while queue and visited < max_nodes:
        va = queue.pop(0)
        if not va or va in seen:
            continue
        seen.add(va)
        visited += 1
        # m_id: std::string inline em 0x18 (data), size 0x28, cap 0x30.
        ident = read_std_string(read, va + 0x18)
        if ident == target_id:
            return va
        vec = read(va + 0x50, 24)
        if vec and len(vec) == 24:
            bg, en, cap = struct.unpack('<QQQ', vec)
            if 0x10000 < bg < 0x7FF000000000 and en >= bg and (en - bg) % 8 == 0 and (en - bg) <= max_nodes * 8:
                for i in range((en - bg) // 8):
                    child = struct.unpack_from('<Q', read(bg + i * 8, 8) or b'\x00' * 8, 0)[0]
                    if child:
                        queue.append(child)
    return None


def read_progress_bar(read, va):
    """UIProgressBar: percentuais/floats em offsets plausiveis. Retorna dict."""
    data = read(va, 0x60)
    if not data or len(data) < 0x60:
        return None
    out = {}
    for off in (0x18, 0x1C, 0x20, 0x24):
        val = struct.unpack_from('<f', data, off)[0]
        if -0.01 <= val <= 100.01:
            out['f%#x' % off] = round(val, 3)
    return out or None


def read_rect(read, va):
    """Rect (x,y,w,h) — le 4 inteiros em offsets plausiveis (0x08)."""
    data = read(va, 0x30)
    if not data or len(data) < 0x20:
        return None
    try:
        x, y, w, h = struct.unpack_from('<iiii', data, 0x08)
    except struct.error:
        return None
    return {'x': x, 'y': y, 'w': w, 'h': h}


def validate_candidate(block, vt, cached_vtables):
    """Contrato puro de validacao para --validate-only: um candidato e' valido
    quando ha' bloco lido E (sem vtables cacheadas OU a vtable lida pertence ao
    cache). Retorna bool. Usado no selftest offline e no caminho real."""
    if not block:
        return False
    if not cached_vtables:
        return True
    return vt in cached_vtables


def _is_user_ptr(ptr):
    return 0x10000 < ptr < 0x7FF000000000 and (ptr % 8) == 0


def read_ui_children(read, widget_va, max_children=512, diag=None):
    """Le m_children em UIWidget+0xF0: MSVC x64 std::deque<std::shared_ptr<UIWidget>>
    com _Map (+0xF0), _Mapsize (+0xF8), _Myoff (+0x100), _Mysize (+0x108), block_len=1."""
    hdr = read(widget_va + 0xF0, 32)
    if not hdr or len(hdr) < 32:
        return []
    map_ptr, map_size, my_off, my_size = struct.unpack_from('<QQQQ', hdr, 0)
    if my_size == 0:
        return []
    if not _is_user_ptr(map_ptr):
        if diag is not None:
            diag.append({'va': hex(widget_va), 'reason': 'bad_map_ptr', 'mapPtr': hex(map_ptr), 'mySize': my_size})
        return []
    if not (8 <= map_size <= 8192 and (map_size & (map_size - 1)) == 0):
        if diag is not None:
            diag.append({'va': hex(widget_va), 'reason': 'bad_map_size', 'mapSize': map_size, 'mySize': my_size})
        return []
    if my_size > max_children or my_off > 1000000:
        if diag is not None:
            diag.append({'va': hex(widget_va), 'reason': 'bounds', 'mapSize': map_size, 'myOff': my_off, 'mySize': my_size})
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


def _extract_progress_ints(blk):
    """Extrai floats/doubles (0..100) e inteiros plausiveis de UIProgressBar."""
    if not blk or len(blk) < 0x40:
        return None
    floats = {}
    ints = {}
    end = min(len(blk), 0x400)
    for off in range(0x18, end - 3, 4):
        if off in range(0x70, 0x80):
            continue
        fval = struct.unpack_from('<f', blk, off)[0]
        if fval == fval and 0.0 <= fval <= 100.0:
            if fval != 0.0 or (0x100 <= off <= 0x2A0):
                floats[hex(off)] = round(fval, 3)
        ival = struct.unpack_from('<i', blk, off)[0]
        if 1 <= ival <= 10000 and 0x100 <= off <= 0x380:
            ints[hex(off)] = ival
    return {'floats': floats, 'ints': ints}


def _build_vtable_map(cached_classes, cached_base, live_base):
    vt_map = {}
    if not cached_classes:
        return vt_map
    for cls, info in cached_classes.items():
        if not info or not info.get('vtable'):
            continue
        try:
            vt_val = int(info['vtable'], 0) if isinstance(info['vtable'], str) else int(info['vtable'])
        except (ValueError, TypeError):
            continue
        if cached_base and live_base and vt_val >= cached_base:
            vt_map[(vt_val - cached_base) + live_base] = cls
        else:
            vt_map[vt_val] = cls
    return vt_map


def walk_pokebar_tree(read, base, root_rva, cached_classes=None, cached_base=None,
                      target_id='pokeBar', max_bfs=8192, max_subtree_depth=6, max_subtree_nodes=256,
                      fallback_pokebar_va=None):
    """Zero-scan: segue base+root_rva por m_children (+0xF0) ate target_id e extrai subarvore."""
    raw_root = read(base + root_rva, 8)
    if not raw_root or len(raw_root) < 8:
        return {'ok': False, 'error': 'falha leitura base+root_rva', 'rootRva': hex(root_rva)}
    root_va = struct.unpack('<Q', raw_root)[0]
    if not _is_user_ptr(root_va):
        return {'ok': False, 'error': 'ponteiro raiz invalido', 'rootRva': hex(root_rva), 'rootVa': hex(root_va)}

    vt_map = _build_vtable_map(cached_classes, cached_base, base)
    target_lower = target_id.lower()

    queue = [(root_va, [])]
    head = 0
    seen = set()
    visited = 0
    found_va = None
    found_path = []
    deq_diag = []
    root_children_ids = []

    while head < len(queue) and visited < max_bfs:
        va, path = queue[head]
        head += 1
        if va in seen or not _is_user_ptr(va):
            continue
        seen.add(va)
        visited += 1
        ident = read_std_string(read, va + 0x20)
        cur_path = path + [{'va': hex(va), 'id': ident}]
        if len(path) == 1:
            root_children_ids.append(ident)
        if ident and (ident == target_id or ident.lower() == target_lower):
            found_va = va
            found_path = cur_path
            break
        for child_va in read_ui_children(read, va, diag=deq_diag):
            if child_va not in seen:
                queue.append((child_va, cur_path))

    parent_chain = []
    found_via = 'root-bfs' if found_va else None
    if not found_va and fallback_pokebar_va and _is_user_ptr(fallback_pokebar_va):
        fb_id = read_std_string(read, fallback_pokebar_va + 0x20)
        if fb_id and (fb_id == target_id or fb_id.lower() == target_lower):
            found_va = fallback_pokebar_va
            found_via = 'fallback-pokebar-va'
            cur = fallback_pokebar_va
            chain_seen = set()
            for _ in range(16):
                if not _is_user_ptr(cur) or cur in chain_seen:
                    break
                chain_seen.add(cur)
                c_blk = read(cur, 0x110)
                if not c_blk or len(c_blk) < 0x110:
                    break
                p_va = struct.unpack_from('<Q', c_blk, 0x98)[0]
                m_sz, m_off, c_sz = struct.unpack_from('<QQQ', c_blk, 0xF8)
                parent_chain.append({
                    'va': hex(cur),
                    'id': read_std_string(read, cur + 0x20),
                    'parentId': read_std_string(read, cur + 0xB8),
                    'parentPtr': hex(p_va),
                    'deq': {'mapSize': m_sz, 'myOff': m_off, 'mySize': c_sz},
                    'inRootBfsSeen': cur in seen,
                })
                cur = p_va if _is_user_ptr(p_va) else 0

    if not found_va:
        return {
            'ok': False,
            'rootRva': hex(root_rva),
            'rootVa': hex(root_va),
            'bfsVisited': visited,
            'rootChildIds': root_children_ids,
            'deqDiag': deq_diag[:32],
            'parentChain': parent_chain,
            'pathIds': [],
            'subtreeNodes': 0,
            'tree': None,
        }

    sub_seen = set()
    node_count = [0]
    raw_budget = {'slots_left': 3, 'nodes_left': 36}
    chrome_ids = {'miniwindowTopBar', 'miniwindowScrollBar', 'lockButton', 'minimizeButton', 'closeButton'}

    def dump_node(va, depth, capture_raw=False):
        if va in sub_seen or depth > max_subtree_depth or node_count[0] >= max_subtree_nodes:
            return None
        blk = None
        for read_sz in (0x800, 0x480, 0x300):
            cand_blk = read(va, read_sz)
            if cand_blk and len(cand_blk) >= 0x190:
                blk = cand_blk
                break
        if not blk or len(blk) < 0x190:
            blk = read(va, 0x300)
        if not blk or len(blk) < 0x110:
            return None
        sub_seen.add(va)
        node_count[0] += 1

        vt = struct.unpack_from('<Q', blk, 0)[0]
        vt_rva = (vt - base) if (base and vt >= base and (vt - base) < 0x20000000) else None
        cls = vt_map.get(vt)
        ident = read_std_string(read, va + 0x20)
        parent_id = read_std_string(read, va + 0xB8)
        rect_vals = struct.unpack_from('<iiii', blk, 0x70)
        rect = {'x': rect_vals[0], 'y': rect_vals[1], 'w': rect_vals[2], 'h': rect_vals[3]}
        strs = find_strings_in_block(read, blk)
        if cls == 'UILabel' and len(blk) >= 0x480:
            seen_offs = {s['offsetInt'] for s in strs}
            for off4 in range(4, len(blk) - 0x20 + 1, 8):
                txt4 = _decode_std_string_bytes(read, blk[off4:off4 + 0x20])
                if txt4 and off4 not in seen_offs:
                    strs.append({'offset': hex(off4), 'offsetInt': off4, 'text': txt4})
        child_vas = read_ui_children(read, va)

        signals = {}
        if len(blk) >= 0x3D0:
            signals = {
                'u1a0': hex(struct.unpack_from('<I', blk, 0x1A0)[0]),
                'u2d0': struct.unpack_from('<II', blk, 0x2D0),
                'u3a0': struct.unpack_from('<iiii', blk, 0x3A0),
                'u3ac': hex(struct.unpack_from('<I', blk, 0x3AC)[0]),
                'f3b0': [round(v, 3) for v in struct.unpack_from('<ffff', blk, 0x3B0)],
            }

        node = {
            'depth': depth,
            'va': hex(va),
            'vtable': hex(vt),
            'vtableRva': hex(vt_rva) if vt_rva is not None else None,
            'class': cls,
            'id': ident,
            'parentId': parent_id,
            'rect': rect,
            'flags80Hex': blk[0x80:0x98].hex(),
            'states150Hex': blk[0x150:0x190].hex() if len(blk) >= 0x190 else blk[0x150:].hex(),
            'signals': signals,
            'strings': [{k: v for k, v in s.items() if k != 'offsetInt'} for s in strs[:32]],
            'childCount': len(child_vas),
            'children': [],
        }
        if cls == 'UIProgressBar':
            node['intsProgress'] = _extract_progress_ints(blk)

        want_raw = capture_raw and raw_budget['nodes_left'] > 0
        if want_raw:
            node['rawHex'] = blk[:0x800].hex()
            raw_budget['nodes_left'] -= 1

        in_contents_slot_parent = (depth == 1 and ident not in chrome_ids and len(child_vas) > 0)
        n_slots = len(child_vas)
        for s_idx, c_va in enumerate(child_vas):
            child_capture = capture_raw
            if in_contents_slot_parent and s_idx in (0, 1, n_slots - 1) and raw_budget['slots_left'] > 0:
                child_capture = True
                raw_budget['slots_left'] -= 1
            child_node = dump_node(c_va, depth + 1, capture_raw=child_capture)
            if child_node is not None:
                node['children'].append(child_node)
        return node

    tree = dump_node(found_va, 0, capture_raw=False)
    return {
        'ok': True,
        'foundVia': found_via,
        'rootRva': hex(root_rva),
        'rootVa': hex(root_va),
        'bfsVisited': visited,
        'rootChildIds': root_children_ids,
        'deqDiag': deq_diag[:32],
        'parentChain': parent_chain,
        'path': found_path,
        'pathIds': [p['id'] for p in found_path],
        'subtreeNodes': node_count[0],
        'tree': tree,
    }


# ---------------------------------------------------------------------------
# --selftest: 100% offline, sem tocar em processo.
# ---------------------------------------------------------------------------
def run_selftest() -> int:
    failures = []

    # 1) std::string SSO (<=15) e heap MSVC.
    mem = bytearray(0x400000)
    # SSO: 'pokeBar' (7 bytes) inline em 0x10100.
    sso_va = 0x10100
    word = b'pokeBar'
    mem[sso_va:sso_va + len(word)] = word
    struct.pack_into('<Q', mem, sso_va + 0x10, len(word))  # size
    struct.pack_into('<Q', mem, sso_va + 0x18, 15)         # cap (<16 => SSO)
    # Heap: 19 bytes em 0x30000, std::string header em 0x20000.
    heap_va = 0x30000
    heap_text = b'gameRootPanelXXXXX'  # 19 bytes > 15
    mem[heap_va:heap_va + len(heap_text)] = heap_text
    big_va = 0x20000
    struct.pack_into('<Q', mem, big_va, heap_va)           # ptr (>0x10000)
    struct.pack_into('<Q', mem, big_va + 0x10, len(heap_text))  # size
    struct.pack_into('<Q', mem, big_va + 0x18, 32)         # cap >= 16

    def reader(va, n):
        return bytes(mem[va:va + n])

    if read_std_string(reader, sso_va) != 'pokeBar':
        failures.append('sso read_std_string')
    if read_std_string(reader, big_va) != 'gameRootPanelXXXXX':
        failures.append('heap read_std_string')

    # 1b) find_strings_in_block em offset arbitrario (ex.: 0x90).
    block = bytearray(0x200)
    block[0x90:0x90 + 7] = b'pokeBar'
    struct.pack_into('<Q', block, 0x90 + 0x10, 7)
    struct.pack_into('<Q', block, 0x90 + 0x18, 15)
    strs = find_strings_in_block(reader, bytes(block))
    if not any(item['offset'] == '0x90' and item['text'] == 'pokeBar' for item in strs):
        failures.append('find_strings_in_block offset 0x90')

    # 2) Arvore sintetica: root -> gameRootPanel -> pokeBar; busca por id.
    root_va = 0x80000
    child_va = 0x80100
    poke_va = 0x80200

    def set_id(va, text):
        mem[va + 0x18:va + 0x18 + len(text)] = text
        struct.pack_into('<Q', mem, va + 0x18 + 0x10, len(text))
        struct.pack_into('<Q', mem, va + 0x18 + 0x18, 15)

    def set_children(va, children):
        # vector<UIWidget*> {begin,end,cap} em 0x50 (sem sobrepor m_id em 0x18).
        base = 0x100000 + (va & 0xFFFF)
        for i, c in enumerate(children):
            struct.pack_into('<Q', mem, base + i * 8, c)
        struct.pack_into('<QQQ', mem, va + 0x50, base, base + len(children) * 8, base + len(children) * 8)

    set_id(root_va, b'root')
    set_children(root_va, [child_va])
    set_id(child_va, b'gameRootPanel')
    set_children(child_va, [poke_va])
    set_id(poke_va, b'pokeBar')
    set_children(poke_va, [])

    found = find_widget_by_id(reader, root_va, 'pokeBar')
    if found != poke_va:
        failures.append('find_widget_by_id tree')

    # 3) Guarda anti-scan em diretorio temporario.
    with tempfile.TemporaryDirectory() as tmp:
        guard = Path(tmp) / 'chain-scan-guard.json'
        first = guard_check(guard, 'sha-abc', now=1000.0)
        if first is not None:
            failures.append('guard primeira permissao')
        blocked = guard_check(guard, 'sha-abc', now=1100.0)
        if blocked is None:
            failures.append('guard deveria bloquear')
        forced = guard_check(guard, 'sha-abc', now=1100.0, fresh=True)
        if forced is not None:
            failures.append('guard --fresh deveria liberar')

    # 4) Contrato de --validate-only: sem candidato valido -> ok False (exit 1).
    if validate_candidate(None, 0, {0x1234}) is not False:
        failures.append('validate_only bloco ausente deve ser False')
    if validate_candidate(b'\x00' * 0x400, 0x9999, {0x1234}) is not False:
        failures.append('validate_only vtable fora do cache deve ser False')
    if validate_candidate(b'\x00' * 0x400, 0x1234, {0x1234}) is not True:
        failures.append('validate_only vtable no cache deve ser True')

    # 5) Zero-scan: read_ui_children (MSVC deque shared_ptr elemSize=16, wrap circular) + walk_pokebar_tree.
    w_base = 0x100000
    w_root_rva = 0x200
    w_root_va = 0x210000
    w_left_va = 0x211000
    w_poke_va = 0x212000
    w_cont_va = 0x213000
    w_slot_va = 0x214000
    w_lbl_va = 0x215000
    w_bar_va = 0x216000
    vt_lbl = w_base + 0x8800
    vt_bar = w_base + 0x9900
    struct.pack_into('<Q', mem, w_base + w_root_rva, w_root_va)

    def mk_widget(va, wid, children, vt=w_base + 0x7700, rect=(10, 20, 120, 30)):
        struct.pack_into('<Q', mem, va, vt)
        mem[va + 0x20:va + 0x20 + len(wid)] = wid
        struct.pack_into('<QQ', mem, va + 0x30, len(wid), 15)
        struct.pack_into('<iiii', mem, va + 0x70, *rect)
        if children:
            map_va = 0x280000 + (va & 0xFFFF)
            blk_base = 0x2A0000 + (va & 0xFFFF)
            map_sz = 8
            my_off = 6
            for idx, cva in enumerate(children):
                slot = (my_off + idx) % map_sz
                bptr = blk_base + idx * 0x10
                struct.pack_into('<QQ', mem, bptr, cva, bptr + 0x100)
                struct.pack_into('<Q', mem, map_va + slot * 8, bptr)
            struct.pack_into('<QQQQ', mem, va + 0xF0, map_va, map_sz, my_off, len(children))

    mk_widget(w_root_va, b'root', [w_left_va])
    mk_widget(w_left_va, b'leftPanel1', [w_poke_va])
    mk_widget(w_poke_va, b'pokeBar', [w_cont_va])
    mk_widget(w_cont_va, b'contentsPanel', [w_slot_va])
    mk_widget(w_slot_va, b'slot1', [w_lbl_va, w_bar_va])
    mk_widget(w_lbl_va, b'pokeName', [], vt=vt_lbl)
    mk_widget(w_bar_va, b'hpProgress', [], vt=vt_bar)
    struct.pack_into('<f', mem, w_bar_va + 0x120, 75.5)

    w_res = walk_pokebar_tree(
        reader, w_base, w_root_rva,
        cached_classes={'UILabel': {'vtable': hex(vt_lbl)}, 'UIProgressBar': {'vtable': hex(vt_bar)}},
        cached_base=w_base,
    )
    if not w_res.get('ok') or w_res.get('pathIds') != ['root', 'leftPanel1', 'pokeBar']:
        failures.append('walk_pokebar_tree pathIds')
    elif w_res.get('subtreeNodes') != 5:
        failures.append('walk_pokebar_tree subtreeNodes=%s' % w_res.get('subtreeNodes'))
    else:
        bar_node = w_res['tree']['children'][0]['children'][0]['children'][1]
        if bar_node.get('class') != 'UIProgressBar' or (bar_node.get('intsProgress') or {}).get('floats', {}).get('0x120') != 75.5:
            failures.append('walk_pokebar_tree UIProgressBar')

    if failures:
        print(json.dumps({'selftest': 'failed', 'failures': failures}))
        return 1
    print(json.dumps({'selftest': 'ok', 'checks': ['std::string sso', 'std::string heap',
                                                   'widget tree', 'scan guard']}))
    return 0


# ---------------------------------------------------------------------------
# Descoberta real (read-only), apenas com --pid.
# ---------------------------------------------------------------------------
def _resolve_rtti_modules():
    sys.path.insert(0, str(TOOLS))
    import scan_creatures as sc          # noqa: F401
    import pointer_scan_entities as pe   # noqa: F401
    import otclient_rtti as rtti         # noqa: F401
    return sc, pe, rtti


def _read_pe_sections(img_path):
    """Le nomes, RVAs e tamanhos virtuais das secoes PE do executavel em disco."""
    with open(img_path, 'rb') as fp:
        img = fp.read(0x800)
    pe_off = struct.unpack_from('<I', img, 0x3C)[0]
    nsec = struct.unpack_from('<H', img, pe_off + 6)[0]
    opt = struct.unpack_from('<H', img, pe_off + 20)[0]
    sec_off = pe_off + 24 + opt
    secoes = []
    for i in range(nsec):
        off = sec_off + i * 40
        if off + 40 > len(img):
            break
        nome = img[off:off + 8].rstrip(b'\x00').decode(errors='ignore')
        vs = struct.unpack_from('<I', img, off + 8)[0]
        rva = struct.unpack_from('<I', img, off + 12)[0]
        secoes.append((nome, rva, vs))
    return secoes


def discover(pid, rva=None, validate_only=False, fresh=False, out_path=None):
    sc, pe, rtti = _resolve_rtti_modules()
    handle = sc.k32.OpenProcess(sc.PROCESS_QUERY_INFORMATION | sc.PROCESS_VM_READ, False, pid)
    if not handle:
        raise SystemExit('nao abriu processo %d' % pid)
    try:
        module = next((m for m in pe.enum_modules(pid)
                       if m['name'].lower().startswith('pokealliance')
                       and 'launcher' not in m['name'].lower()), None)
        if not module:
            raise SystemExit('modulo pokealliance nao encontrado')
        base = module['base']
        read = lambda va, n: sc.read_mem(handle, va, n)
        img_path = sc.process_image_path(handle)
        sha = sc.file_sha256(img_path)
        raiz = Path(__file__).resolve().parent.parent
        guard_path = raiz / 'local-data' / 'chain-scan-guard.json'
        default_out = raiz / 'local-data' / 'pokebar-chain.json'
        out_path = Path(out_path) if out_path else default_out
        user_out = out_path is not None and out_path != default_out

        report = {'pid': pid, 'base': hex(base), 'sha': sha, 'classes': {},
                  'staticRootCandidates': [], 'pokebar': None, 'children': [],
                  'validateOnly': bool(validate_only)}

        # ------------------------------------------------------------------
        # --validate-only: ZERO varredura de imagem/heap de .data/.rdata.
        # Le apenas o bloco alvo (0x400 bytes) do RVA pedido/cacheado e valida
        # strings/vtable contra as vtables CACHEADAS no JSON (se existirem).
        # ------------------------------------------------------------------
        if validate_only:
            cache = {}
            if out_path.is_file():
                try:
                    cache = json.loads(out_path.read_text(encoding='utf-8')) or {}
                except (OSError, ValueError):
                    cache = {}
            cached_vtables = {}
            for cls, info in (cache.get('classes') or {}).items():
                if info and info.get('vtable'):
                    try:
                        cached_vtables[int(info['vtable'], 0) if isinstance(info['vtable'], str)
                                       else int(info['vtable'])] = cls
                    except (ValueError, TypeError):
                        pass
            target_rva = rva
            if target_rva is None:
                cands = cache.get('staticRootCandidates') or []
                if cands and cache.get('sha') in (None, sha):
                    raw_rva = cands[0].get('rva')
                    try:
                        target_rva = int(raw_rva, 0) if isinstance(raw_rva, str) else int(raw_rva)
                    except (ValueError, TypeError):
                        target_rva = None
            any_valid = False
            if target_rva is None:
                report['note'] = '--validate-only requer --rva ou cache valido em pokebar-chain.json'
            else:
                raw_ptr = read(base + target_rva, 8)
                target_va = struct.unpack('<Q', raw_ptr)[0] if raw_ptr and len(raw_ptr) == 8 else 0
                blk = read(target_va, 0x400) if 0x10000 < target_va < 0x7FF000000000 else None
                vt = struct.unpack_from('<Q', blk, 0)[0] if blk and len(blk) >= 8 else 0
                strs = find_strings_in_block(read, blk) if blk else []
                valid = validate_candidate(blk, vt, cached_vtables)
                any_valid = any_valid or valid
                report['staticRootCandidates'].append({
                    'rva': hex(target_rva),
                    'targetVa': hex(target_va) if target_va else None,
                    'vtableClass': cached_vtables.get(vt),
                    'strings': [{k: v for k, v in s.items() if k != 'offsetInt'} for s in strs[:16]],
                    'valid': valid,
                })
            # NAO sobrescreve o cache default; so' grava se --out explicito.
            if user_out:
                out_path.parent.mkdir(parents=True, exist_ok=True)
                out_path.write_text(json.dumps(report, indent=1), encoding='utf-8')
            print(json.dumps({'ok': any_valid, 'validateOnly': True,
                              'staticRootCandidates': report['staticRootCandidates'],
                              'out': str(out_path) if user_out else None}))
            return 0 if any_valid else 1

        # ------------------------------------------------------------------
        # Descoberta real (com varredura): le a imagem e resolve RTTI completa.
        # ------------------------------------------------------------------
        image = rtti.read_module_image(handle, base, module['size'])
        resolved = {}
        for cls in ('UIWidget', 'UILabel', 'UIMiniWindow', 'UIWindow', 'UIProgressBar', 'UIItem', 'UICreature'):
            resolved[cls] = rtti.resolve_class(image, base, cls)
        report['classes'] = {k: v for k, v in resolved.items()}

        ui_vtables = {info['vtable']: cls for cls, info in resolved.items() if info and info.get('vtable')}

        if not resolved.get('UIWidget'):
            report['note'] = 'UIWidget RTTI nao resolvida; sem varredura'
        else:
            blocked = guard_check(guard_path, sha, time.time(), fresh=fresh)
            if blocked:
                report['note'] = blocked
                report['validateOnly'] = True
                out_path.parent.mkdir(parents=True, exist_ok=True)
                out_path.write_text(json.dumps(report, indent=1), encoding='utf-8')
                print(json.dumps({'bloqueado': blocked, 'out': str(out_path)}))
                return 0

            # 1) Varre .data por ponteiros estaticos para vtables da familia UIWidget
            #    cujas strings contenham 'root', 'gameRootPanel' ou 'pokeBar'.
            for sec_name, sec_rva, sec_vs in _read_pe_sections(img_path):
                if sec_name != '.data':
                    continue
                sec_data = read(base + sec_rva, sec_vs) or b''
                for off in range(0, max(0, len(sec_data) - 8 + 1), 8):
                    ptr = struct.unpack_from('<Q', sec_data, off)[0]
                    if not (0x10000 < ptr < 0x7FF000000000) or ptr % 8 != 0:
                        continue
                    head = read(ptr, 8)
                    if not head or len(head) < 8:
                        continue
                    vt = struct.unpack('<Q', head)[0]
                    if vt not in ui_vtables:
                        continue
                    blk = read(ptr, 0x400)
                    strs = find_strings_in_block(read, blk)
                    texts_lower = [s['text'].lower() for s in strs]
                    if any(tag in texts_lower for tag in ('root', 'gamerootpanel', 'pokebar', 'poke_bar', 'pokemonbar')):
                        report['staticRootCandidates'].append({
                            'rva': hex(sec_rva + off),
                            'targetVa': hex(ptr),
                            'vtableClass': ui_vtables[vt],
                            'strings': [{k: v for k, v in s.items() if k != 'offsetInt'} for s in strs[:16]],
                            'vectorCandidates': find_vector_candidates(read, blk, ui_vtables),
                            'dequeCandidates': find_deque_candidates(read, blk, ui_vtables),
                            'rawHex': blk[:0x300].hex(),
                        })
                        if len(report['staticRootCandidates']) >= 16:
                            break

            # 2) Varre instancias UIMiniWindow / UIWindow / fallback UIWidget
            #    buscando 'pokebar'/'poke_bar'/'pokemonbar' em qualquer offset (0x400 bytes).
            window_ids = []
            pokebar_tags = ('pokebar', 'poke_bar', 'pokemonbar')
            for cls in ('UIMiniWindow', 'UIWindow', 'UIWidget'):
                info = resolved.get(cls)
                if not info:
                    continue
                instances = rtti.scan_instances(handle, info['vtable'])
                if cls == 'UIWidget' and len(instances) > 1024:
                    instances = instances[:1024]
                for inst_va in instances:
                    blk = read(inst_va, 0x400)
                    if not blk:
                        continue
                    strs = find_strings_in_block(read, blk)
                    if cls in ('UIMiniWindow', 'UIWindow') and strs:
                        window_ids.append({
                            'class': cls,
                            'va': hex(inst_va),
                            'strings': [s['text'] for s in strs[:8]],
                        })
                    match = next((s for s in strs if s['text'].lower() in pokebar_tags), None)
                    if not match:
                        continue
                    vec_cands = find_vector_candidates(read, blk, ui_vtables)
                    deq_cands = find_deque_candidates(read, blk, ui_vtables)
                    report['pokebar'] = {
                        'va': hex(inst_va),
                        'class': cls,
                        'm_id': match['text'],
                        'm_id_offset': match['offset'],
                        'strings': [{k: v for k, v in s.items() if k != 'offsetInt'} for s in strs[:24]],
                        'vectorCandidates': vec_cands,
                        'dequeCandidates': deq_cands,
                        'rect': read_rect(read, inst_va),
                        'rawHex': blk[:0x300].hex(),
                    }
                    m_id_off = match['offsetInt']
                    for cand in (vec_cands + deq_cands):
                        for child_hex in cand['ptrs'][:16]:
                            child_va = int(child_hex, 16)
                            c_blk = read(child_va, 0x400)
                            if not c_blk:
                                continue
                            c_vt = struct.unpack_from('<Q', c_blk, 0)[0] if len(c_blk) >= 8 else 0
                            c_strs = find_strings_in_block(read, c_blk)
                            c_vecs = find_vector_candidates(read, c_blk, ui_vtables)
                            c_deqs = find_deque_candidates(read, c_blk, ui_vtables)
                            grandchildren = []
                            for gc in (c_vecs + c_deqs)[:4]:
                                for g_hex in gc['ptrs'][:12]:
                                    g_va = int(g_hex, 16)
                                    g_blk = read(g_va, 0x400)
                                    if not g_blk:
                                        continue
                                    g_vt = struct.unpack_from('<Q', g_blk, 0)[0] if len(g_blk) >= 8 else 0
                                    g_strs = find_strings_in_block(read, g_blk)
                                    grandchildren.append({
                                        'containerOffset': gc['offset'],
                                        'containerKind': gc.get('kind', 'vector'),
                                        'va': g_hex,
                                        'vtableClass': ui_vtables.get(g_vt),
                                        'idAtSameOffset': read_std_string(read, g_va + m_id_off),
                                        'strings': [{k: v for k, v in s.items() if k != 'offsetInt'} for s in g_strs[:16]],
                                        'progress': read_progress_bar(read, g_va),
                                    })
                            report['children'].append({
                                'containerOffset': cand['offset'],
                                'containerKind': cand.get('kind', 'vector'),
                                'va': child_hex,
                                'vtableClass': ui_vtables.get(c_vt),
                                'idAtSameOffset': read_std_string(read, child_va + m_id_off),
                                'strings': [{k: v for k, v in s.items() if k != 'offsetInt'} for s in c_strs[:16]],
                                'progress': read_progress_bar(read, child_va),
                                'vectorCandidates': c_vecs,
                                'dequeCandidates': c_deqs,
                                'grandchildren': grandchildren,
                            })
                    break
                if report['pokebar']:
                    break
            if not report['pokebar'] and window_ids:
                report['miniWindowIds'] = window_ids[:100]

        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(report, indent=1), encoding='utf-8')
        print(json.dumps({'ok': True,
                          'staticRootCandidates': len(report['staticRootCandidates']),
                          'pokebar': report['pokebar'],
                          'children': len(report['children']),
                          'out': str(out_path)}))
        return 0
    finally:
        sc.k32.CloseHandle(handle)


def discover_walk_tree(pid, rva=0x3A39648, out_path=None):
    """100% zero-scan: abre o processo, le apenas cache de classes + ponteiros a partir de base+rva."""
    sc, pe, _ = _resolve_rtti_modules()
    handle = sc.k32.OpenProcess(sc.PROCESS_QUERY_INFORMATION | sc.PROCESS_VM_READ, False, pid)
    if not handle:
        raise SystemExit('nao abriu processo %d' % pid)
    try:
        module = next((m for m in pe.enum_modules(pid)
                       if m['name'].lower().startswith('pokealliance')
                       and 'launcher' not in m['name'].lower()), None)
        if not module:
            raise SystemExit('modulo pokealliance nao encontrado')
        base = module['base']
        read = lambda va, n: sc.read_mem(handle, va, n)
        raiz = Path(__file__).resolve().parent.parent
        cache_path = raiz / 'local-data' / 'pokebar-chain.json'
        cached_classes = {}
        cached_base = None
        fallback_pokebar_va = None
        if cache_path.is_file():
            try:
                cache = json.loads(cache_path.read_text(encoding='utf-8')) or {}
                cached_classes = cache.get('classes') or {}
                if cache.get('base'):
                    cached_base = int(cache['base'], 0) if isinstance(cache['base'], str) else int(cache['base'])
                if cache.get('pid') == pid and cached_base == base and (cache.get('pokebar') or {}).get('va'):
                    raw_fb = cache['pokebar']['va']
                    fallback_pokebar_va = int(raw_fb, 0) if isinstance(raw_fb, str) else int(raw_fb)
            except (OSError, ValueError, TypeError):
                cached_classes = {}
        target_out = Path(out_path) if out_path else (raiz / 'local-data' / 'pokebar-tree.json')
        res = walk_pokebar_tree(read, base, rva, cached_classes=cached_classes, cached_base=cached_base,
                                fallback_pokebar_va=fallback_pokebar_va)
        payload = {'pid': pid, 'base': hex(base), 'mode': 'walk-tree-zero-scan', **res}
        target_out.parent.mkdir(parents=True, exist_ok=True)
        target_out.write_text(json.dumps(payload, indent=1), encoding='utf-8')
        print(json.dumps({
            'ok': bool(res.get('ok')),
            'foundVia': res.get('foundVia'),
            'pid': pid,
            'base': hex(base),
            'rootRva': hex(rva),
            'bfsVisited': res.get('bfsVisited'),
            'pathIds': res.get('pathIds'),
            'parentChainIds': [p.get('id') for p in (res.get('parentChain') or [])],
            'subtreeNodes': res.get('subtreeNodes'),
            'out': str(target_out),
        }))
        return 0 if res.get('ok') else 1
    finally:
        sc.k32.CloseHandle(handle)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description='Descoberta offline da cadeia da Pokebar (read-only).')
    ap.add_argument('--pid', type=int, default=None)
    ap.add_argument('--validate-only', action='store_true',
                    help='Nao varre .data/.rdata; revalida apenas o cache/--rva.')
    ap.add_argument('--walk-tree', action='store_true',
                    help='100% zero-scan: percorre arvore UIWidget a partir de base+--rva ate pokeBar.')
    ap.add_argument('--rva', type=lambda v: int(v, 0), default=None,
                    help='RVA fixo para validar/caminhar (pula o scan).')
    ap.add_argument('--fresh', action='store_true',
                    help='Ignora cache/guarda e forca nova varredura.')
    ap.add_argument('--out', default=None, help='Saida JSON (default local-data/pokebar-chain.json ou pokebar-tree.json).')
    ap.add_argument('--selftest', action='store_true')
    args = ap.parse_args(argv)

    if args.selftest:
        return run_selftest()
    if not args.pid:
        ap.error('--pid obrigatorio fora do --selftest')
    if args.walk_tree:
        return discover_walk_tree(args.pid, rva=args.rva if args.rva is not None else 0x3A39648, out_path=args.out)
    return discover(args.pid, rva=args.rva, validate_only=args.validate_only, fresh=args.fresh, out_path=args.out)


if __name__ == '__main__':
    sys.exit(main())
