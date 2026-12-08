'use strict';

/**
 * Perfis de executavel aceitos pelo runtime.
 *
 * O cliente e atualizado pelo fornecedor e o hash muda a cada build. Em vez de
 * fixar um unico valor em cada arquivo (o que quebra o pipeline inteiro quando
 * o jogo atualiza), a lista fica aqui e todos consultam este modulo.
 *
 * Regra: um build novo so entra na lista depois de o layout ser VERIFICADO no
 * processo real — offset de tipo, vtables de Creature/Player e leitura de
 * posicao/hp/name/posse. Adicionar hash no achismo derruba a garantia de
 * identidade que protege contra ler a estrutura errada.
 *
 * builds verificados:
 *   473df25c...  build anterior (2026-10 / 2026-11-02)
 *   82eadedc...  build de 2026-11-03 (secoes com nomes ofuscados; layout
 *                confirmado por RTTI no PID 25876, typeOffset 0x186)
 */

const EXECUTABLE_SHA256 = '473df25c1edd23e7464ad3ba9b923a603051a8b4ae8004a95c06402f678294e6';

const SUPPORTED_EXECUTABLE_SHA256 = Object.freeze([
  EXECUTABLE_SHA256,
  '82eadedcba74e368a7b981a11a6a4d20546b490be6bd4565026c2de847554e1c',
  // build 2026-11-20 (exe 32.110.128 bytes). Hash do ARQUIVO como identidade;
  // layout shifted -0x10 verificado no PID 13304.
  '0ec61b0e401396660988943701c0417e7fce87d46a32f0dd641e7c0cf9b1f29e',
  // build 2026-11-22 (exe 32.934.960 bytes). Cadeia do player descoberta em
  // .data no PID 28604; layout de campos identico ao de 20/11.
  '14cad59648656a8f128d1582d9ad7e358a8f421798ccc26ee611ed52cc935ed8',
  // build 2026-11-23 (exe 35.041.840 bytes). Cadeia em .data no PID 33920,
  // verificada no jogo (pos + passo real de 1 tile). Mesmo RVA do 22/11.
  'ed2560a00801b26796d8d666cf46d503a0c25c56075338e9102baef0d2f9c986',
  // build 2026-11-29 (exe 34.002.480 bytes). Cadeias em .data verificadas no PID 22248
  // (Peganapicaa em 2966,2299,7; layout de offsets mantido em +0x20/+0x4C/+0x70/+0xB0/+0x176).
  'd38da24c620fe4887d10a72bae69942900f7754197e7bf7f7d2a005bf645b917',
  // build 2026-12-01 (exe 34.114.608 bytes). LocalPlayer e m_tileBlocks em .data verificados no PID 13768
  // (Peganapicaa em 2963,2296,7; offsets +0x20/+0x4C/+0x70/+0xB0/+0x176).
  'b2d5c5eafdf1e59a39e6e4f431c51e793e35a47c4c5dda54200f9ada4cc14583',
  // build 2026-12-08 (exe 35.682.864 bytes). Cadeias e UI verificadas ao vivo no PID 4964
  // (Negapro Down em 1052,1354,6; Steelix type=3 em +0x15E; UILabel 0x4D0/0x4F0).
  'e485b0cf3b2fee5cd63b7a79ca9eaea6d0a43de4ee0b2427805faa0f389e50c2',
]);

const SUPPORTED = new Set(SUPPORTED_EXECUTABLE_SHA256);

function isSupportedExecutable(sha256) {
  return typeof sha256 === 'string' && SUPPORTED.has(sha256.toLowerCase());
}

/** Perfil de layout por build. Offsets confirmados em processo real. */
const LAYOUTS = Object.freeze({
  '473df25c1edd23e7464ad3ba9b923a603051a8b4ae8004a95c06402f678294e6': Object.freeze({
    typeOffset: '0x186', label: 'build-2026-10',
  }),
  '82eadedcba74e368a7b981a11a6a4d20546b490be6bd4565026c2de847554e1c': Object.freeze({
    typeOffset: '0x186', label: 'build-2026-11-03',
  }),
  '0ec61b0e401396660988943701c0417e7fce87d46a32f0dd641e7c0cf9b1f29e': Object.freeze({
    typeOffset: '0x176', label: 'build-2026-11-20', chainRva: '0x39F8E08',
  }),
  '14cad59648656a8f128d1582d9ad7e358a8f421798ccc26ee611ed52cc935ed8': Object.freeze({
    typeOffset: '0x176', label: 'build-2026-11-22', chainRva: '0x3A03598',
  }),
  'ed2560a00801b26796d8d666cf46d503a0c25c56075338e9102baef0d2f9c986': Object.freeze({
    typeOffset: '0x176', label: 'build-2026-11-23', chainRva: '0x3A03598',
    /* Lista de criaturas: std::vector<Creature*> em .data. O container tem
     * begin/end/cap contiguos; o RVA aponta para o begin. Verificado com
     * 3 amostras a 5 s (Oddish estavel em 2976,2295,7). */
    creatureChainRva: '0x39fb498',
    creatureListKind: 'vector',
    /* Itens de chao/corpos ficam em g_map.m_tileBlocks[0..15] (nao em vetor
     * plano): std::map<uint32, TileBlock> stride 0x10 por andar z; TileBlock em
     * node+0x28 tem 1024 shared_ptr<Tile> ((y&31)*32 + (x&31)); Tile+0x58 e'
     * vector<shared_ptr<Thing>>; Item tem id uint16 em +0xD4. Verificado no
     * PID 15280 com corpo id=4007 em (2963,2268,7). */
    mapTileBlocksRva: '0x3a047d0',
    tileVtableRva: '0x1fdc3b8',
    tileThingsOffset: '0x58',
    tilePosOffset: '0x70',
    itemVtableRva: '0x1fe00c0',
    itemPosOffset: '0x20',
    itemIdOffset: '0xD4',
  }),
  'd38da24c620fe4887d10a72bae69942900f7754197e7bf7f7d2a005bf645b917': Object.freeze({
    typeOffset: '0x176', label: 'build-2026-11-29', chainRva: '0x3A18BD8',
    creatureChainRva: '0x3a10a50',
    creatureListKind: 'vector',
    mapTileBlocksRva: '0x3a1a080',
    tileVtableRva: '0x1fec640',
    tileThingsOffset: '0x58',
    tilePosOffset: '0x70',
    itemVtableRva: '0x1ff04a8',
    itemPosOffset: '0x20',
    itemIdOffset: '0xD4',
  }),
  'b2d5c5eafdf1e59a39e6e4f431c51e793e35a47c4c5dda54200f9ada4cc14583': Object.freeze({
    typeOffset: '0x176', label: 'build-2026-12-01', chainRva: '0x3A37BD8',
    /* Lista de criaturas em .data (std::vector<Creature*>): verificada em 3
     * amostras passivas a 5 s no PID 10472 com Diglett type=3 estavel em
     * (956,1406,6), ao lado do player Peganapicaa em (956,1404,6). */
    creatureChainRva: '0x3a2f940',
    creatureListKind: 'vector',
    mapTileBlocksRva: '0x3a39080',
    tileVtableRva: '0x2003ce8',
    tileThingsOffset: '0x58',
    tilePosOffset: '0x70',
    itemVtableRva: '0x2007b30',
    itemPosOffset: '0x20',
    /* Verificado ao vivo no PID 3312 (m_tileBlocks[10], raio 5: 307 itens / 121 piso + 186 nao-piso);
     * itemId mudou de 0xD4 para 0xDE neste build (0xD4 lia 0 em todos os Item structs). */
    itemIdOffset: '0xDE',
    /* Arvore UI (g_ui.m_rootWidget) em .data: verificada zero-scan no PID 29888
     * (root -> gameRootPanel -> gameLeftPanels -> leftPanel1 -> pokeBar -> contentsPanel -> poke1..poke6). */
    uiRootRva: '0x3a39648',
  }),
  'e485b0cf3b2fee5cd63b7a79ca9eaea6d0a43de4ee0b2427805faa0f389e50c2': Object.freeze({
    typeOffset: '0x15E', label: 'build-2026-12-08', chainRva: '0x3A97EA8',
    /* Lista de criaturas em .data (std::vector<std::shared_ptr<Creature>>): verificada no
     * PID 4964 com Steelix ownPokemon (type=3 em +0x15E, shift -0x18) em (1054,1356,6)
     * ao lado de Negapro Down em (1052,1354,6). */
    creatureChainRva: '0x3a8fa10',
    creatureListKind: 'vector',
    mapTileBlocksRva: '0x3a99350',
    tileVtableRva: '0x20508c8',
    tileThingsOffset: '0x58',
    tilePosOffset: '0x70',
    itemVtableRva: '0x2054780',
    itemPosOffset: '0x20',
    itemIdOffset: '0xDE',
    /* Arvore UI (g_ui.m_rootWidget) em .data: verificada zero-scan no PID 4964
     * (poke1..poke5: Dugtrio, Togepi, Pidgeot, Steelix, Gengar); UILabel text/drawText
     * deslocaram -0x18 para 0x4D0/0x4F0 neste build. */
    uiRootRva: '0x3a99918',
    uiLabelTextOffset: '0x4D0',
    uiLabelDrawTextOffset: '0x4F0',
  }),
});

function layoutFor(sha256) {
  if (typeof sha256 !== 'string') return null;
  return LAYOUTS[sha256.toLowerCase()] || null;
}

module.exports = {
  EXECUTABLE_SHA256,
  SUPPORTED_EXECUTABLE_SHA256,
  isSupportedExecutable,
  layoutFor,
  LAYOUTS,
  chainRvaFor: sha256 => (layoutFor(sha256) || {}).chainRva || null,
  creatureChainRvaFor: sha256 => (layoutFor(sha256) || {}).creatureChainRva || null,
  itemChainRvaFor: sha256 => (layoutFor(sha256) || {}).itemChainRva || null,
  mapTileBlocksRvaFor: sha256 => (layoutFor(sha256) || {}).mapTileBlocksRva || null,
  tileVtableRvaFor: sha256 => (layoutFor(sha256) || {}).tileVtableRva || null,
  itemVtableRvaFor: sha256 => (layoutFor(sha256) || {}).itemVtableRva || null,
  tileThingsOffsetFor: sha256 => (layoutFor(sha256) || {}).tileThingsOffset || null,
  tilePosOffsetFor: sha256 => (layoutFor(sha256) || {}).tilePosOffset || null,
  itemPosOffsetFor: sha256 => (layoutFor(sha256) || {}).itemPosOffset || null,
  itemIdOffsetFor: sha256 => (layoutFor(sha256) || {}).itemIdOffset || null,
  uiRootRvaFor: sha256 => (layoutFor(sha256) || {}).uiRootRva || null,
  typeOffsetFor: sha256 => (layoutFor(sha256) || {}).typeOffset || null,
  uiLabelTextOffsetFor: sha256 => (layoutFor(sha256) || {}).uiLabelTextOffset || null,
  uiLabelDrawTextOffsetFor: sha256 => (layoutFor(sha256) || {}).uiLabelDrawTextOffset || null,
};
