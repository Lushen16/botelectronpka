"""Leitura de itens no chao via g_map.m_tileBlocks[z] -> Tile+0x58 -> Item+0xD4.

Requer zero varredura de secoes: caminha somente a RB-tree do andar do player
e le ate <=4 blocos de 16 KB (radius=2) por amostra.
"""
import struct

DEFAULT_TILE_BLOCKS_RVA = 0x3a047d0
TILE_VTABLE_RVA = 0x1fdc3b8
TILE_THINGS_OFFSET = 0x58
TILE_POS_OFFSET = 0x70
ITEM_VTABLE_RVA = 0x1fe00c0
ITEM_POS_OFFSET = 0x20
ITEM_ID_OFFSET = 0xD4
MAX_TILE_RADIUS = 7


def _valid_ptr(va):
    return 0x10000 < va < 0x7ff000000000


def _opt_int(value, default):
    if value is None:
        return default
    return int(value, 0) if isinstance(value, str) else int(value)


def read_tile_items_around(
    read,
    base,
    tile_blocks_rva,
    player_pos,
    radius=2,
    tile_vtable_rva=None,
    item_vtable_rva=None,
    tile_things_offset=None,
    tile_pos_offset=None,
    item_pos_offset=None,
    item_id_offset=None,
):
    """Le itens visiveis em torno de `player_pos` no mesmo andar `z`.

    Retorna dict com `available` (bool), `items` (lista de `{id, pos, stack, va}`),
    `tileBlocksRva`, vtables resolvidas e `radius`. Lista vazia com `available=True`
    indica mapa valido sem itens no raio.
    """
    radius = max(0, min(int(radius), MAX_TILE_RADIUS))
    tv_rva = _opt_int(tile_vtable_rva, TILE_VTABLE_RVA)
    iv_rva = _opt_int(item_vtable_rva, ITEM_VTABLE_RVA)
    things_off = _opt_int(tile_things_offset, TILE_THINGS_OFFSET)
    tpos_off = _opt_int(tile_pos_offset, TILE_POS_OFFSET)
    ipos_off = _opt_int(item_pos_offset, ITEM_POS_OFFSET)
    iid_off = _opt_int(item_id_offset, ITEM_ID_OFFSET)
    tile_blocks_rva = _opt_int(tile_blocks_rva, DEFAULT_TILE_BLOCKS_RVA)

    meta = {
        'tileBlocksRva': hex(tile_blocks_rva),
        'tileVtableRva': hex(tv_rva),
        'tileThingsOffset': hex(things_off),
        'tilePosOffset': hex(tpos_off),
        'itemVtableRva': hex(iv_rva),
        'itemPosOffset': hex(ipos_off),
        'itemIdOffset': hex(iid_off),
        'radius': radius,
    }
    if not player_pos:
        return {**meta, 'available': False, 'items': []}

    px, py, pz = int(player_pos[0]), int(player_pos[1]), int(player_pos[2])
    if not (0 < px < 65536 and 0 < py < 65536 and 0 <= pz < 16):
        return {**meta, 'available': False, 'items': []}

    raw_map = read(base + tile_blocks_rva + pz * 0x10, 16)
    if not raw_map or len(raw_map) < 16:
        return {**meta, 'available': False, 'items': []}
    head, sz = struct.unpack('<QQ', raw_map)
    if not _valid_ptr(head) or sz > 256:
        return {**meta, 'available': False, 'items': []}
    hnode = read(head, 0x18)
    if not hnode or len(hnode) < 0x18:
        return {**meta, 'available': False, 'items': []}
    root = struct.unpack_from('<Q', hnode, 8)[0]

    needed_keys = {
        (((py + dy) >> 5) << 11) | ((px + dx) >> 5)
        for dy in range(-radius, radius + 1)
        for dx in range(-radius, radius + 1)
    }
    blocks = {}
    queue, seen = [root], {head, 0}
    while queue and len(blocks) < len(needed_keys) and len(seen) < 128:
        cur = queue.pop(0)
        if cur in seen or not _valid_ptr(cur):
            continue
        seen.add(cur)
        nb = read(cur, 0x30)
        if not nb or len(nb) < 0x30 or nb[0x19]:
            continue
        left, _, right = struct.unpack_from('<QQQ', nb, 0)
        key = struct.unpack_from('<I', nb, 0x20)[0]
        if key in needed_keys:
            arr = read(cur + 0x28, 1024 * 16)
            if arr and len(arr) == 1024 * 16:
                blocks[key] = arr
        queue.extend([left, right])

    tile_vt_expected = base + tv_rva
    item_vt_expected = base + iv_rva
    tile_read_size = max(0x80, things_off + 24, tpos_off + 10)
    item_read_size = max(0xE0, ipos_off + 10, iid_off + 2)
    items = []
    for dy in range(-radius, radius + 1):
        for dx in range(-radius, radius + 1):
            tx, ty = px + dx, py + dy
            arr = blocks.get(((ty >> 5) << 11) | (tx >> 5))
            if not arr:
                continue
            tptr = struct.unpack_from('<Q', arr, ((ty & 31) * 32 + (tx & 31)) * 16)[0]
            if not _valid_ptr(tptr):
                continue
            tb = read(tptr, tile_read_size)
            if not tb or len(tb) < tile_read_size:
                continue
            if struct.unpack_from('<Q', tb, 0)[0] != tile_vt_expected:
                continue
            if struct.unpack_from('<iih', tb, tpos_off) != (tx, ty, pz):
                continue
            bg, en, cp = struct.unpack_from('<QQQ', tb, things_off)
            if not (_valid_ptr(bg) and bg < en <= cp and (en - bg) <= 1024 and (en - bg) % 16 == 0):
                continue
            things = read(bg, en - bg)
            if not things:
                continue
            for stack in range(len(things) // 16):
                th = struct.unpack_from('<Q', things, stack * 16)[0]
                if not _valid_ptr(th):
                    continue
                ob = read(th, item_read_size)
                if not ob or len(ob) < iid_off + 2:
                    continue
                if struct.unpack_from('<Q', ob, 0)[0] != item_vt_expected:
                    continue
                ix, iy, iz = struct.unpack_from('<iih', ob, ipos_off)
                item_id = struct.unpack_from('<H', ob, iid_off)[0]
                if (ix, iy, iz) == (tx, ty, pz) and item_id > 0:
                    items.append({
                        'id': item_id,
                        'pos': {'x': ix, 'y': iy, 'z': iz},
                        'stack': stack,
                        'va': hex(th),
                    })
    return {**meta, 'available': True, 'items': items}


def _selftest():
    base = 0x7ff644800000
    tile_blocks_rva = 0x3a39080
    tile_vt_b2 = 0x2003ce8
    item_vt_b2 = 0x2007b30
    px, py, pz = 2963, 2296, 7

    map_head = 0x2000100000
    map_root = 0x2000200000
    tile_va = 0x2000300000
    things_va = 0x2000400000
    ground_va = 0x2000500000
    corpse_va = 0x2000600000

    mem = {}
    # std::map<uint32, TileBlock> entry for z=7: (head, size)
    mem[base + tile_blocks_rva + pz * 0x10] = struct.pack('<QQ', map_head, 1)
    # Sentinel head node (+0x08 = root)
    hnode = bytearray(0x18)
    struct.pack_into('<Q', hnode, 8, map_root)
    mem[map_head] = bytes(hnode)

    # RB-tree node: left=head, parent=head, right=head, is_nil=0, key=((py>>5)<<11)|(px>>5)
    block_key = ((py >> 5) << 11) | (px >> 5)
    node = bytearray(0x30)
    struct.pack_into('<QQQ', node, 0, map_head, map_head, map_head)
    node[0x19] = 0
    struct.pack_into('<I', node, 0x20, block_key)
    mem[map_root] = bytes(node)

    # 1024 shared_ptr<Tile> slots starting at map_root + 0x28
    arr = bytearray(1024 * 16)
    slot_idx = (py & 31) * 32 + (px & 31)
    struct.pack_into('<Q', arr, slot_idx * 16, tile_va)
    mem[map_root + 0x28] = bytes(arr)

    # Tile struct
    tile = bytearray(0x80)
    struct.pack_into('<Q', tile, 0, base + tile_vt_b2)
    struct.pack_into('<QQQ', tile, 0x58, things_va, things_va + 32, things_va + 32)
    struct.pack_into('<iih', tile, 0x70, px, py, pz)
    mem[tile_va] = bytes(tile)

    # Things vector: [ground_va (stack=0), corpse_va (stack=1)]
    things = struct.pack('<QQQQ', ground_va, 0, corpse_va, 0)
    mem[things_va] = things

    def make_item(item_id):
        buf = bytearray(0xE0)
        struct.pack_into('<Q', buf, 0, base + item_vt_b2)
        struct.pack_into('<iih', buf, 0x20, px, py, pz)
        struct.pack_into('<H', buf, 0xD4, item_id)
        return bytes(buf)

    mem[ground_va] = make_item(4600)
    mem[corpse_va] = make_item(4007)

    def fake_read(va, n):
        blob = mem.get(va)
        if blob is not None and len(blob) >= n:
            return blob[:n]
        return None

    # 1) Build b2d5c5ea vtable RVAs succeed and return both stack 0 and stack 1
    res_ok = read_tile_items_around(
        fake_read, base, tile_blocks_rva, (px, py, pz),
        radius=12, tile_vtable_rva=tile_vt_b2, item_vtable_rva=item_vt_b2,
    )
    assert res_ok['available'] is True
    assert res_ok['radius'] == MAX_TILE_RADIUS
    assert res_ok['tileVtableRva'] == hex(tile_vt_b2)
    assert res_ok['itemVtableRva'] == hex(item_vt_b2)
    assert [(it['id'], it['stack']) for it in res_ok['items']] == [(4600, 0), (4007, 1)]

    # 2) Mismatched default/old vtable RVAs reject all tiles/items
    res_mismatch = read_tile_items_around(
        fake_read, base, tile_blocks_rva, (px, py, pz), radius=2,
    )
    assert res_mismatch['available'] is True
    assert res_mismatch['items'] == []

    # 3) Mismatched item vtable only rejects items while tile matches
    res_item_mismatch = read_tile_items_around(
        fake_read, base, tile_blocks_rva, (px, py, pz),
        radius=2, tile_vtable_rva=tile_vt_b2, item_vtable_rva=0x1fe00c0,
    )
    assert res_item_mismatch['available'] is True
    assert res_item_mismatch['items'] == []
    return {'ok': True, 'itemsRead': len(res_ok['items']), 'radiusClampedTo': res_ok['radius']}


if __name__ == '__main__':
    import json, sys
    if '--selftest' in sys.argv:
        print(json.dumps(_selftest()))
    else:
        print('Use --selftest or import read_tile_items_around')
