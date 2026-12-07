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


def find_vector_candidates(read, data, max_entries=64):
    """Localiza campos `{begin, end, cap}` em `data` que parecam `std::vector<void*>`."""
    if not data or len(data) < 24:
        return []
    candidates = []
    for off in range(0, len(data) - 24 + 1, 8):
        bg, en, cap = struct.unpack_from('<QQQ', data, off)
        if not (0x10000 < bg < 0x7FF000000000):
            continue
        if not (bg < en <= cap):
            continue
        byte_len = en - bg
        cap_len = cap - bg
        if byte_len % 8 != 0 or cap_len % 8 != 0 or byte_len > max_entries * 8 or cap_len > 256 * 8:
            continue
        ptrs_raw = read(bg, byte_len)
        if not ptrs_raw or len(ptrs_raw) != byte_len:
            continue
        ptrs = [struct.unpack_from('<Q', ptrs_raw, i * 8)[0] for i in range(byte_len // 8)]
        if ptrs and all(0x10000 < p < 0x7FF000000000 and p % 8 == 0 for p in ptrs):
            candidates.append({'offset': hex(off), 'count': len(ptrs), 'ptrs': [hex(p) for p in ptrs[:12]]})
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
        for cls in ('UIWidget', 'UILabel', 'UIMiniWindow', 'UIProgressBar', 'UIItem'):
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
                    if any(tag in texts_lower for tag in ('root', 'gamerootpanel', 'pokebar')):
                        report['staticRootCandidates'].append({
                            'rva': hex(sec_rva + off),
                            'targetVa': hex(ptr),
                            'vtableClass': ui_vtables[vt],
                            'strings': [{k: v for k, v in s.items() if k != 'offsetInt'} for s in strs[:16]],
                            'vectorCandidates': find_vector_candidates(read, blk),
                        })
                        if len(report['staticRootCandidates']) >= 16:
                            break

            # 2) Varre instancias UIMiniWindow (sem limite 64) e fallback UIWidget
            #    buscando 'pokebar' em qualquer offset de std::string (0x400 bytes).
            for cls in ('UIMiniWindow', 'UIWidget'):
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
                    match = next((s for s in strs if s['text'].lower() == 'pokebar'), None)
                    if not match:
                        continue
                    vec_cands = find_vector_candidates(read, blk)
                    report['pokebar'] = {
                        'va': hex(inst_va),
                        'class': cls,
                        'm_id': match['text'],
                        'm_id_offset': match['offset'],
                        'strings': [{k: v for k, v in s.items() if k != 'offsetInt'} for s in strs[:24]],
                        'vectorCandidates': vec_cands,
                        'rect': read_rect(read, inst_va),
                    }
                    m_id_off = match['offsetInt']
                    for vc in vec_cands:
                        for child_hex in vc['ptrs'][:12]:
                            child_va = int(child_hex, 16)
                            c_blk = read(child_va, 0x400)
                            if not c_blk:
                                continue
                            c_strs = find_strings_in_block(read, c_blk)
                            report['children'].append({
                                'vectorOffset': vc['offset'],
                                'va': child_hex,
                                'idAtSameOffset': read_std_string(read, child_va + m_id_off),
                                'strings': [{k: v for k, v in s.items() if k != 'offsetInt'} for s in c_strs[:16]],
                                'progress': read_progress_bar(read, child_va),
                            })
                    break
                if report['pokebar']:
                    break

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


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description='Descoberta offline da cadeia da Pokebar (read-only).')
    ap.add_argument('--pid', type=int, default=None)
    ap.add_argument('--validate-only', action='store_true',
                    help='Nao varre .data/.rdata; revalida apenas o cache/--rva.')
    ap.add_argument('--rva', type=lambda v: int(v, 0), default=None,
                    help='RVA fixo para validar (pula o scan).')
    ap.add_argument('--fresh', action='store_true',
                    help='Ignora cache/guarda e forca nova varredura.')
    ap.add_argument('--out', default=None, help='Saida JSON (default local-data/pokebar-chain.json).')
    ap.add_argument('--selftest', action='store_true')
    args = ap.parse_args(argv)

    if args.selftest:
        return run_selftest()
    if not args.pid:
        ap.error('--pid obrigatorio fora do --selftest')
    return discover(args.pid, rva=args.rva, validate_only=args.validate_only, fresh=args.fresh, out_path=args.out)


if __name__ == '__main__':
    sys.exit(main())
