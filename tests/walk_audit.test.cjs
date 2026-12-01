'use strict';

/**
 * Testes da ferramenta de auditoria `tools/walk-audit.cjs`.
 *
 * A ferramenta roda o Walker REAL sobre um mapa OTMM REAL e uma rota
 * `wk_*.lua` REAL e confere cada comando. Aqui validamos o JULGAMENTO
 * (`avaliarCaminho`) com mundos sintéticos determinísticos, para não depender
 * do mapa do usuário nem da pasta OTPbot na suíte.
 *
 * O tipo de achado que ele precisa pegar está medido no ambiente real:
 *   - waypoint sobre tile não-walkable prende o walker em `map-unconfirmed`
 *     (`wk_magmar` #35 em (416,1362), flags 3) — 10 s parado;
 *   - comando para tile bloqueada ou diagonal cortando quina é ilegal;
 *   - comando sem `holdMs` deixa a seta subir entre SQMs.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { OtmmReader, encodeOtmm, BLOCK_SIZE } = require('../reconstruction/otmm.cjs');
const { avaliarCaminho, waypointsDe } = require('../tools/walk-audit.cjs');

const DELTAS = [[0, -1], [1, 0], [0, 1], [-1, 0], [1, -1], [1, 1], [-1, 1], [-1, -1]];
const free = { seen: true, walkable: true, flags: 1 };
const wall = { seen: true, walkable: false, flags: 3 };
const tileAt = (i, j) => ({ x: i, y: j, z: 0 });
const pos = (x, y = 200, z = 7) => ({ x, y, z });

/* Um comando: direção + origem; o destino sai do delta. */
const cmd = (from, direction, extra = {}) => {
  const [dx, dy] = DELTAS[direction];
  return { de: { ...from }, direction, destino: { x: from.x + dx, y: from.y + dy, z: from.z },
    holdMs: 700, t: 0, ...extra };
};

function mapaDe(predicado) {
  return { tile: p => {
    if (![p.x, p.y, p.z].every(Number.isInteger)) return null;
    return predicado(p) ? { ...free } : { ...wall };
  } };
}

/* Constrói a lista de passos de uma reta em +x e liga os timestamps. */
function reta(origem, passos, extra = {}) {
  const out = [];
  let atual = { ...origem };
  for (let i = 0; i < passos; i++) {
    const c = cmd(atual, 1, { t: i * 700, ...extra });
    out.push(c);
    atual = { ...c.destino };
  }
  return out;
}

test('rota reta sobre piso livre: cobertura total, sem problema', () => {
  const comandos = reta(pos(100), 6);
  const waypoints = [pos(100), pos(106)].map(p => ({ action: 'walk', param: '', pos: p }));
  const r = avaliarCaminho(mapaDe(() => true), comandos, waypoints);
  assert.equal(r.problemas.length, 0, JSON.stringify(r.problemas));
  assert.equal(r.cobertura, '2/2');
  assert.equal(r.saltos, 0);
  assert.equal(r.ilegais, 0);
  assert.equal(r.buracos, 0);
});

test('comando para tile bloqueada é ilegal e reportado', () => {
  const comandos = reta(pos(100), 3);
  /* A última tile (103,200) vira parede. */
  const mapa = mapaDe(p => !(p.x === 103 && p.y === 200));
  const waypoints = [pos(100), pos(103)].map(p => ({ action: 'walk', param: '', pos: p }));
  const r = avaliarCaminho(mapa, comandos, waypoints);
  assert.equal(r.ilegais, 1, JSON.stringify(r.problemas));
  assert.ok(r.problemas.some(p => p.tipo === 'mapa' && /NÃO é walkable/.test(p.detalhe)));
});

test('diagonal que corta quina bloqueada é ilegal', () => {
  /* (101,200) e (101,199) são ortogonais da diagonal (100,200)->(101,199). */
  const mapa = mapaDe(p => !(p.x === 101 && p.y === 200));
  const comandos = [cmd(pos(100, 200), 4)]; // nordeste (4)
  const r = avaliarCaminho(mapa, comandos, [pos(100, 200), pos(101, 199)].map(p => ({ action: 'walk', param: '', pos: p })));
  assert.ok(r.problemas.some(p => p.tipo === 'quina'), JSON.stringify(r.problemas));
});

test('comando sem hold é reportado como picotado', () => {
  const comandos = reta(pos(100), 3, { holdMs: 0 });
  const waypoints = [pos(100), pos(103)].map(p => ({ action: 'walk', param: '', pos: p }));
  const r = avaliarCaminho(mapaDe(() => true), comandos, waypoints);
  assert.equal(r.problemas.filter(p => p.tipo === 'hold').length, 3);
});

test('buraco entre comandos conta quando a tecla anterior vence antes do próximo', () => {
  const comandos = reta(pos(100), 3);
  /* Tecla de 700 ms, próximo comando a 1400 ms: 700 ms sem tecla. */
  comandos[1].t = 1400;
  comandos[2].t = 2800;
  const waypoints = [pos(100), pos(103)].map(p => ({ action: 'walk', param: '', pos: p }));
  const r = avaliarCaminho(mapaDe(() => true), comandos, waypoints);
  assert.equal(r.buracos, 2);
  assert.equal(r.maiorBuraco, 700);
});

test('descontinuidade entre comandos é reportada', () => {
  const comandos = reta(pos(100), 3);
  /* Teleporta a origem do terceiro comando. */
  comandos[2].de = pos(110);
  const waypoints = [pos(100), pos(103)].map(p => ({ action: 'walk', param: '', pos: p }));
  const r = avaliarCaminho(mapaDe(() => true), comandos, waypoints);
  assert.equal(r.saltos, 1);
  assert.ok(r.problemas.some(p => p.tipo === 'continuidade'));
});

test('waypoint sobre tile não-walkable é denunciado (caso real do wk_magmar)', () => {
  /* (416,1362) tem flags 3 no minimap854.otmm real. */
  const mapa = mapaDe(p => !(p.x === 416 && p.y === 1362));
  const comandos = reta(pos(415, 1362), 1); // passa perto, mas não pisa no wp inválido
  const waypoints = [
    { action: 'walk', param: '', pos: pos(415, 1362) },
    { action: 'walk', param: '', pos: pos(416, 1362) },
  ];
  const r = avaliarCaminho(mapa, comandos, waypoints);
  assert.equal(r.waypointsInvalidos.length, 1);
  assert.deepEqual(r.waypointsInvalidos[0].pos, pos(416, 1362));
  assert.ok(r.problemas.some(p => p.tipo === 'waypoint' && /#1 \(416,1362,7\)/.test(p.detalhe)));
});

test('cobertura aceita chegada a 1 SQM do waypoint', () => {
  const comandos = reta(pos(100), 5);
  /* Waypoint em (106,201); o último passo chegou a (105,200), 1 SQM ao lado. */
  const waypoints = [
    { action: 'walk', param: '', pos: pos(100) },
    { action: 'walk', param: '', pos: pos(106, 201) },
  ];
  const r = avaliarCaminho(mapaDe(() => true), comandos, waypoints);
  assert.equal(r.cobertura, '2/2', JSON.stringify(r.problemas));
});

test('waypointsDe normaliza e descarta posições inválidas', () => {
  const wps = waypointsDe({ waypoints: [
    { pos: { x: 1, y: 2, z: 7 }, action: 'walk' },
    { pos: { x: 1.5, y: 2, z: 7 } },
    { pos: { x: 3, y: 4, z: 7 }, action: 'box', param: 'x' },
    null,
  ] });
  assert.equal(wps.length, 2);
  assert.deepEqual(wps[0], { action: 'walk', param: '', pos: { x: 1, y: 2, z: 7 } });
  assert.deepEqual(wps[1], { action: 'box', param: 'x', pos: { x: 3, y: 4, z: 7 } });
});

/* Integração com um OTMM real gravado em disco: a ferramenta abre o mapa e
 * avalia uma rota de 1 perna. Prova que o caminho `OtmmReader` -> auditoria
 * funciona sem depender do mapa do usuário. */
test('OTMM em disco: reta sobre placa livre é aprovada, parede é denunciada', () => {
  const tiles = [];
  for (let y = 0; y < BLOCK_SIZE; y++) {
    for (let x = 0; x < BLOCK_SIZE; x++) {
      const parede = x === 12 && y === 10;
      tiles.push([parede ? (1 | 2) : 1, 0, 100]);
    }
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'walk-audit-'));
  const arquivo = path.join(dir, 'teste.otmm');
  fs.writeFileSync(arquivo, encodeOtmm([{ x: 0, y: 0, z: 0, tiles }]));
  try {
    const mapa = new OtmmReader(arquivo);
    const waypoints = [tileAt(10, 10), tileAt(14, 10)].map(p => ({ action: 'walk', param: '', pos: p }));
    /* Contorna a parede em (12,10): desce para y=11, anda em x, sobe. */
    const caminho = [
      cmd(tileAt(10, 10), 1),          // -> (11,10)
      cmd(tileAt(11, 10), 2),          // -> (11,11)
      cmd(tileAt(11, 11), 1),          // -> (12,11)
      cmd(tileAt(12, 11), 1),          // -> (13,11)
      cmd(tileAt(13, 11), 0),          // -> (13,10)
      cmd(tileAt(13, 10), 1),          // -> (14,10)
    ].map((c, i) => ({ ...c, t: i * 700 }));
    const ok = avaliarCaminho(mapa, caminho, waypoints);
    assert.equal(ok.ilegais, 0, JSON.stringify(ok.problemas));
    assert.equal(ok.cobertura, '2/2');

    const ilegal = [{ ...cmd(tileAt(11, 10), 1), t: 0 }];  // -> (12,10) parede
    const ruim = avaliarCaminho(mapa, ilegal, waypoints);
    assert.equal(ruim.ilegais, 1);
    assert.ok(ruim.problemas.some(p => p.tipo === 'mapa'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('contrato: hold de curva cobre o proximo despacho (regressao do pillarTrap)', () => {
  /* MEDIDO 2026-11-30 (wk_rhyhorn real, tools/walk-audit.cjs): 29 de 29
   * buracos de hold vinham do ramo `pillarTrapAhead`, que cortava o hold
   * para o piso de cadencia e deixava ~180 ms de seta solta antes do
   * proximo comando. Este teste fixa o invariante que o audit mede:
   * `t_proximo >= t_atual + holdMs`. Reverter a correcao do motor quebra o
   * audit real (1 buraco de 130 ms no cenario em L), nao este contrato —
   * aqui so garantimos que a metrica do audit e a correta. */
  const comandos = [
    { de: pos(100), direction: 1, destino: pos(101), holdMs: 540, t: 0 },
    { de: pos(101), direction: 1, destino: pos(102), holdMs: 400, t: 400 },
  ];
  /* Aqui holdMs=540 > intervalo 400: cobre, sem buraco. */
  const r = avaliarCaminho(mapaDe(() => true), comandos, [
    { action: 'walk', param: '', pos: pos(100) }, { action: 'walk', param: '', pos: pos(102) },
  ]);
  assert.equal(r.buracos, 0, JSON.stringify(r.problemas));
});

/* ------------------------------------------------------------------------- */
/* Reancoragem x salto ilegal (medido 2026-12-01)                              */
/* ------------------------------------------------------------------------- */
/* O walker reancora na posicao OBSERVADA quando a amostra de 5 s nao casa     */
/* com um no do corredor: `plausibleRange` volta a [0,0] e a origem do        */
/* proximo comando fica 1-2 SQM a frente do `expected` anterior. Medido nas    */
/* 27 rotas reais: 137 de 137 gaps tinham caminho legal de <= 2 SQMs no OTMM.  */
/* Chamar isso de "salto" inflava o erro e escondia o defeito verdadeiro.      */

test('reancoragem de 1 SQM com caminho legal NAO conta como salto', () => {
  const comandos = reta(pos(100), 3);
  /* Terceiro comando reancora em (102,201): 1 SQM ao sul do destino anterior. */
  comandos[2].de = pos(102, 201);
  const waypoints = [pos(100), pos(103)].map(p => ({ action: 'walk', param: '', pos: p }));
  const r = avaliarCaminho(mapaDe(() => true), comandos, waypoints);
  assert.equal(r.saltos, 0, 'reancoragem legal nao e salto: ' + JSON.stringify(r.problemas));
  assert.equal(r.reancoragens, 1);
  assert.ok(!r.problemas.some(p => p.tipo === 'continuidade'));
});

test('reancoragem de 2 SQMs com caminho legal tambem e reancoragem', () => {
  const comandos = reta(pos(100), 3);
  comandos[2].de = pos(102, 202);
  const waypoints = [pos(100), pos(103)].map(p => ({ action: 'walk', param: '', pos: p }));
  const r = avaliarCaminho(mapaDe(() => true), comandos, waypoints);
  assert.equal(r.saltos, 0);
  assert.equal(r.reancoragens, 1);
});

test('descontinuidade sem caminho legal continua sendo salto ilegal', () => {
  /* Terreno livre em todo lugar: (110,200) esta a 9 SQMs e NAO e reancoragem. */
  const comandos = reta(pos(100), 3);
  comandos[2].de = pos(110);
  const waypoints = [pos(100), pos(103)].map(p => ({ action: 'walk', param: '', pos: p }));
  const r = avaliarCaminho(mapaDe(() => true), comandos, waypoints);
  assert.equal(r.saltos, 1);
  assert.equal(r.reancoragens, 0);
  assert.ok(r.problemas.some(p => p.tipo === 'continuidade'));
});

test('gap de 2 SQMs com parede no meio NAO e reancoragem (nao ha caminho legal)', () => {
  const comandos = reta(pos(100), 3);
  /* Destino anterior (102,200) -> nova origem (104,200), com parede em
   * (103,200). Nem o caminho reto nem as duas diagonais servem: as duas
   * tem (103,200) como quina bloqueada. */
  comandos[2].de = pos(104);
  const mapa = { tile: p => {
    if (![p.x, p.y, p.z].every(Number.isInteger)) return null;
    if (p.x === 103 && p.y === 200) return { ...wall };
    return { ...free };
  } };
  const waypoints = [pos(100), pos(104)].map(p => ({ action: 'walk', param: '', pos: p }));
  const r = avaliarCaminho(mapa, comandos, waypoints);
  assert.equal(r.saltos, 1, JSON.stringify(r.problemas));
  assert.equal(r.reancoragens, 0);
});

test('buraco antes da borda da janela de 5 s e reancoragem, nao falha', () => {
  const comandos = [
    { de: pos(100), direction: 1, destino: pos(101), holdMs: 400, t: 4000 },
    { de: pos(101), direction: 1, destino: pos(102), holdMs: 400, t: 6000 },
  ];
  const waypoints = [pos(100), pos(102)].map(p => ({ action: 'walk', param: '', pos: p }));
  const r = avaliarCaminho(mapaDe(() => true), comandos, waypoints);
  assert.equal(r.buracos, 0, 'gap que cruza a amostra nao e buraco de seta');
  assert.equal(r.buracosJanela, 1);
});

test('buraco dentro da janela continua sendo buraco real', () => {
  const comandos = [
    { de: pos(100), direction: 1, destino: pos(101), holdMs: 400, t: 0 },
    { de: pos(101), direction: 1, destino: pos(102), holdMs: 400, t: 1200 },
  ];
  const waypoints = [pos(100), pos(102)].map(p => ({ action: 'walk', param: '', pos: p }));
  const r = avaliarCaminho(mapaDe(() => true), comandos, waypoints);
  assert.equal(r.buracos, 1);
  assert.equal(r.buracosJanela, 0);
  /* hold vence em 400, proximo comando em 1200: 800 ms sem tecla. */
  assert.equal(r.maiorBuraco, 800);
});
