'use strict';

/**
 * M03 - pathfinding OTMM.
 *
 * O walker era guloso com contorno `clockwise`: travava em parede/corredor.
 * Aqui o planejador usa o mapa (tiles `walkable`) para escolher o passo.
 *
 * Cobre: desvio de parede, quina sem corte, bloco desconhecido passa,
 * alvo bloqueado preserva o destino, sem mapa cai no guloso, e uma parede longa
 * nao dispara a guarda de orbita (metrica e' custo de CAMINHO).
 */

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { encodeOtmm, OtmmReader, BLOCK_SIZE } = require('../reconstruction/otmm.cjs');
const { createPathPlanner } = require('../reconstruction/pathfinder.cjs');
const { createWalkerEngine } = require('../reconstruction/engines/walker-engine.cjs');

const FREE = 1;      // seen + walkable
const WALL = 1 | 2;  // seen + bloqueado

function makeMap(walls = []) {
  const blocked = new Set(walls);
  const tiles = [];
  for (let y = 0; y < BLOCK_SIZE; y += 1) {
    for (let x = 0; x < BLOCK_SIZE; x += 1) {
      tiles.push(blocked.has(x + ',' + y) ? [WALL, 0, 0] : [FREE, 0, 100]);
    }
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otmm-'));
  const file = path.join(dir, 'teste.otmm');
  fs.writeFileSync(file, encodeOtmm([{ x: 0, y: 0, z: 0, tiles }]));
  const reader = new OtmmReader(file);
  return { reader, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const pos = (x, y) => ({ x, y, z: 0 });

test('A* misto cruza pelo lado aberto do grupo sem alongar o percurso', () => {
  const map = { tile: ({ x, y }) => ({ seen: true, walkable: x >= 100 && x <= 111 && y >= 100 && y <= 110 }) };
  const planner = createPathPlanner({ getMap: () => map });
  const from = pos(108, 101), to = pos(108, 109);
  const creatures = [106, 107, 108, 109, 110].map(x => pos(x, 105));
  const timing = { cardinalStepMs: 400, diagonalStepMs: 650, preferClearance: true };
  const result = planner.planTimed(from, to, timing, creatures);
  const deltas = [[0, -1], [1, 0], [0, 1], [-1, 0], [1, -1], [1, 1], [-1, 1], [-1, -1]];
  let cursor = from;
  const tiles = result.directions.map(direction => {
    const [dx, dy] = deltas[direction];
    cursor = pos(cursor.x + dx, cursor.y + dy);
    return cursor;
  });
  assert.deepEqual(cursor, to);
  assert.equal(result.cost, 4706);
  assert.deepEqual(tiles.find(tile => tile.y === 105), pos(105, 105));
  assert.equal(tiles.some(tile => tile.x === 111), false);
});

test('suaviza a reta conhecida sem mudar o custo nem cortar quina', () => {
  const free = { seen: true, walkable: true };
  const from = pos(10, 10), to = pos(16, 14);
  assert.deepEqual(plannerFor({ tile: () => free }).plan(from, to), { direction: 5, remaining: 62 });
  for (const obstacle of [{ seen: true, walkable: false }, { seen: false }]) {
    const map = { tile: point => point.x === 10 && point.y === 11 ? obstacle : free };
    assert.notEqual(plannerFor(map).plan(from, to).direction, 5);
  }
});

test('suavizacao nao atravessa parede: corredor em L chega sem tile bloqueado', () => {
  const free = { seen: true, walkable: true };
  const wall = { seen: true, walkable: false };
  const walls = new Set();
  for (let y = 0; y <= 9; y += 1) walls.add(`13,${y}`);
  const map = { tile: point => (walls.has(`${point.x},${point.y}`) ? wall : free) };
  const planner = plannerFor(map);
  const delta = { 0: [0, -1], 1: [1, 0], 2: [0, 1], 3: [-1, 0],
    4: [1, -1], 5: [1, 1], 6: [-1, 1], 7: [-1, -1] };
  let position = { x: 10, y: 5, z: 0 };
  const goal = { x: 16, y: 5, z: 0 };
  let steps = 0;
  while ((position.x !== goal.x || position.y !== goal.y) && steps < 40) {
    const plan = planner.plan(position, goal);
    assert.ok(plan && Number.isInteger(plan.direction), 'plano ausente em ' + steps);
    const [dx, dy] = delta[plan.direction];
    position = { x: position.x + dx, y: position.y + dy, z: 0 };
    assert.ok(map.tile(position).walkable, 'passo bloqueado em ' + JSON.stringify(position));
    steps += 1;
  }
  assert.deepEqual(position, goal);
  assert.ok(steps <= 16, 'caminho longo demais: ' + steps);
});

test('suavizacao nao corta quina entre dois tiles bloqueados', () => {
  const free = { seen: true, walkable: true };
  const wall = { seen: true, walkable: false };
  const map = { tile: point => ((point.x === 11 && point.y === 10) || (point.x === 10 && point.y === 11)
    ? wall : free) };
  const plan = plannerFor(map).plan(pos(10, 10), pos(12, 12));
  assert.ok(plan && Number.isInteger(plan.direction));
  assert.notEqual(plan.direction, 5, 'nao pode sair na diagonal que corta a quina');
});

function plannerFor(map) {
  return createPathPlanner({ getMap: () => map, now: () => 0, cacheMs: 0 });
}

test('A* temporal devolve o trecho e distingue parede, mapa desconhecido e rota confirmada', () => {
  const livre = { seen: true, walkable: true };
  const parede = { seen: true, walkable: false };
  const plano = plannerFor({ tile: ({ x, y }) => y !== 10 ? parede : x === 13 ? parede : x === 8 ? null : livre });
  const t = { cardinalStepMs: 400, diagonalStepMs: 900 };
  assert.deepEqual(plano.planTimed(pos(9, 10), pos(12, 10), t).directions, [1, 1, 1]);
  assert.equal(plano.connectivity(pos(9, 10), pos(12, 10)), 'reachable');
  assert.equal(plano.connectivity(pos(9, 10), pos(14, 10)), 'blocked');
  assert.equal(plano.connectivity(pos(7, 10), pos(12, 10)), 'unknown');
});

test('A* temporal evita piso lento no OTMM e prefere cardinal quando a diagonal empata', () => {
  const comum = { seen: true, walkable: true, speed: 10 };
  const lento = plannerFor({ tile: ({ x, y }) => x === 11 && y === 10
    ? { ...comum, speed: 20 } : comum });
  const timing = { cardinalStepMs: 400, diagonalStepMs: 700 };
  assert.notEqual(lento.planTimed(pos(10, 10), pos(13, 10), { ...timing, diagonalStepMs: 520 }).direction, 1);
  const plano = plannerFor({ tile: () => comum });
  assert.equal(plano.planTimed(pos(10, 10), pos(11, 11), timing).direction, 5);
  assert.ok(plano.planTimed(pos(10, 10), pos(11, 11), { ...timing, diagonalStepMs: 800 }).direction < 4);
  const quina = plannerFor({ tile: ({ x, y }) => x === 11 && y === 10 ? null : comum });
  assert.notEqual(quina.planTimed(pos(10, 10), pos(11, 11), timing).direction, 5);
});

test('only distinct stalled samples trigger a detour, with and without a map', () => {
  for (const mapped of [true, false]) {
    const planner = mapped ? plannerFor({ tile: () => ({ seen: true, walkable: true }) }) : null;
    const engine = createWalkerEngine({ walker: { loop: false, stepIntervalMs: 0,
      waypoints: [{ action: 'walk', pos: pos(20,10) }] } }, { stepPlanner: planner });
    const step = tick => engine.step({ position: pos(10,10), tick }, { command() {} }, tick * 100);
    const first = step(1);
    for (const tick of [2,2,2,3,2]) assert.equal(step(tick).action, 'hold');
    const detour = step(4);
    assert.equal(detour.reason, mapped ? 'obstacle-replanned' : 'obstacle-detour');
    assert.notEqual(detour.direction, first.direction);
  }
});

test('enclosed dead end has no route, including diagonally across its corners', () => {
  const planner = plannerFor({ tile: ({ x, y }) => ({ seen: true, walkable: Math.abs(x-10) + Math.abs(y-10) !== 1 }) });
  assert.equal(planner.plan(pos(10,10),pos(20,10)), null);
});

test('with a map an unreachable goal does not trigger a greedy step into a dead end', () => {
  const planner = plannerFor({ tile: ({ x, y }) => ({ seen: true, walkable: y === 10 && [10,11,15].includes(x) }) });
  const engine = createWalkerEngine({ walker: { waypoints: [{ action: 'walk', pos: pos(15,10) }] } }, { stepPlanner: planner });
  assert.equal(engine.step({ position: pos(10,10), tick: 1 }, { command: assert.fail }, 0).reason, 'map-blocked');
});

/* Segue o plano ate' chegar, como o walker faria. */
function walkPlan(planner, from, goal, limit = 80) {
  const world = { ...from };
  const dirs = [];
  for (let i = 0; i < limit; i += 1) {
    if (world.x === goal.x && world.y === goal.y) return { reached: true, dirs };
    const planned = planner.plan(world, goal);
    if (!planned) return { reached: false, dirs, reason: 'sem-plano' };
    dirs.push(planned.direction);
    const [dx, dy] = { 0: [0, -1], 1: [1, 0], 2: [0, 1], 3: [-1, 0], 4: [1, -1], 5: [1, 1], 6: [-1, 1], 7: [-1, -1] }[planned.direction];
    world.x += dx;
    world.y += dy;
  }
  return { reached: false, dirs, reason: 'limite' };
}

test('contorna parede no caminho e chega', () => {
  const map = makeMap(['12,10']);
  try {
    const planner = plannerFor(map.reader);
    const run = walkPlan(planner, pos(10, 10), pos(14, 10));
    assert.equal(run.reached, true, run.reason);
    assert.ok(!(run.dirs[0] === 1 && run.dirs[1] === 1 && run.dirs[2] === 1),
      'nao pode insistir reto contra a parede');
  } finally { map.cleanup(); }
});

test('nao corta quina: com os dois ortogonais bloqueados usa cardinal', () => {
  const map = makeMap(['11,10', '10,11']);
  try {
    const planner = plannerFor(map.reader);
    const planned = planner.plan(pos(10, 10), pos(11, 11));
    assert.ok(planned);
    assert.ok([0, 1, 2, 3].includes(planned.direction), 'passo diagonal cortaria a quina');
  } finally { map.cleanup(); }
});

test('diagonal livre continua permitida', () => {
  const map = makeMap([]);
  try {
    const planned = plannerFor(map.reader).plan(pos(10, 10), pos(11, 11));
    assert.equal(planned.direction, 5);
  } finally { map.cleanup(); }
});

test('bloco desconhecido e passavel', () => {
  const map = makeMap([]);
  try {
    const planned = plannerFor(map.reader).plan(pos(60, 10), pos(70, 10));
    assert.ok(planned, 'saida do bloco conhecido nao pode virar parede');
    assert.equal(planned.direction, 1);
  } finally { map.cleanup(); }
});

test('alvo em cima de parede nao tem plano e nao recebe um passo na parede', () => {
  const map = makeMap(['14,10']);
  try {
    const planner = plannerFor(map.reader);
    const engine = createWalkerEngine({
      walker: { loop: false, waypoints: [{ action: 'box', pos: pos(14, 10) }] },
    }, { stepPlanner: planner });
    assert.equal(planner.plan(pos(13, 10), pos(14, 10)), null);
    const result = engine.step({ position: pos(13, 10), tick: 1 }, { command: assert.fail }, 0);
    assert.equal(result.reason, 'map-blocked');
  } finally { map.cleanup(); }
});

test('parede longa nao dispara stuck: remaining e caminho, nao reta', () => {
  const walls = [];
  for (let y = 4; y <= 16; y += 1) walls.push('12,' + y);
  const map = makeMap(walls);
  try {
    const planner = createPathPlanner({ getMap: () => map.reader, cardinalOnly: true });
    const engine = createWalkerEngine({
      walker: { loop: false, stepIntervalMs: 0, smartWalking: true,
        waypoints: [{ action: 'walk', pos: pos(14, 10) }] },
    }, { stepPlanner: planner });
    const world = { ...pos(10, 10) };
    let pending = null;
    const sink = { command: () => {} };
    for (let i = 0; i < 120; i += 1) {
      if (pending !== null) {
        const [dx, dy] = { 0: [0, -1], 1: [1, 0], 2: [0, 1], 3: [-1, 0], 4: [1, -1], 5: [1, 1], 6: [-1, 1], 7: [-1, -1] }[pending];
        world.x += dx; world.y += dy; pending = null;
        assert.equal(map.reader.tile(world)?.walkable, true);
      }
      const result = engine.step({ position: { ...world }, tick: i + 1, playerId: 1 }, sink, i * 50);
      if (result.action === 'move') {
        assert.ok(result.direction < 4, 'teclado aceita só direções cardinais');
        pending = result.direction;
      }
      if (result.action === 'done') {
        assert.ok(['arrived', 'arrived-within-one-tile'].includes(result.reason));
        return;
      }
      assert.notEqual(result.reason, 'stuck');
    }
    assert.fail('nao chegou antes do limite');
  } finally { map.cleanup(); }
});

test('sem mapa o planejador devolve null e o walker segue guloso', () => {
  const planner = createPathPlanner({ getMap: () => null });
  assert.equal(planner.plan(pos(10, 10), pos(14, 10)), null);
  const engine = createWalkerEngine({
    walker: { loop: false, stepIntervalMs: 0, waypoints: [{ action: 'walk', pos: pos(14, 10) }] },
  }, { stepPlanner: planner });
  const result = engine.step({ position: pos(10, 10), tick: 1, playerId: 1 }, { command: () => {} }, 0);
  assert.equal(result.action, 'move');
});

test('andar diferente devolve null', () => {
  const map = makeMap([]);
  try {
    assert.equal(plannerFor(map.reader).plan(pos(10, 10), { x: 10, y: 10, z: 1 }), null);
  } finally { map.cleanup(); }
});

test('o passo pendente aponta o tile da direcao planejada', () => {
  const map = makeMap([]);
  try {
    const engine = createWalkerEngine({
      walker: { loop: false, stepIntervalMs: 0, smartWalking: false,
        waypoints: [{ action: 'walk', pos: pos(11, 11) }] },
    }, { stepPlanner: plannerFor(map.reader) });
    const result = engine.step({ position: pos(10, 10), tick: 1, playerId: 1 }, { command: () => {} }, 0);
    assert.equal(result.action, 'move');
    const pending = engine.state.pendingStep;
    assert.deepEqual(pending.target, pos(11, 11));
  } finally { map.cleanup(); }
});

test('A* temporal em modo cardinal evita escadinha zigue-zague e minimiza trocas de direcao', () => {
  const livre = { seen: true, walkable: true, speed: 10 };
  const planner = plannerFor({ tile: () => livre });
  const plano = planner.planTimed(pos(10, 10), pos(14, 17), { cardinalStepMs: 330, diagonalStepMs: 898 });
  assert.ok(plano?.directions?.length === 11);
  let trocas = 0;
  for (let i = 1; i < plano.directions.length; i += 1) {
    if (plano.directions[i] !== plano.directions[i - 1]) trocas += 1;
  }
  assert.equal(trocas, 1, 'caminho cardinal em area livre deve ter 1 troca de direcao, nao escadinha: ' + plano.directions);
});


/* ---------------------------------------------------------------------------
 * Frente DeepSeek — folga de parede: em EMPATE de custo, prefere o trajeto
 * mais aberto (nao encostado em parede) sem alongar o caminho.
 * --------------------------------------------------------------------------- */
test('A* temporal prefere trajeto aberto em empate de custo (sem alongar)', () => {
  const free = { seen: true, walkable: true, speed: 10 };
  const wall = { seen: true, walkable: false };
  const walls = new Set(['11,10', '12,11', '14,12', '14,8']);
  const map = { tile: p => walls.has(p.x + ',' + p.y) ? wall : free };
  const planner = plannerFor(map);
  const timing = { cardinalStepMs: 400, diagonalStepMs: 2000, knownOnly: true };
  const plano = planner.planTimed(pos(10, 10), pos(14, 10), timing);

  const delta = { 0: [0, -1], 1: [1, 0], 2: [0, 1], 3: [-1, 0],
    4: [1, -1], 5: [1, 1], 6: [-1, 1], 7: [-1, -1] };
  let cx = 10, cy = 10, hug = 0;
  const cells = [[cx, cy]];
  for (const d of plano.directions) {
    cx += delta[d][0]; cy += delta[d][1]; cells.push([cx, cy]);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      if (walls.has((cx + dx) + ',' + (cy + dy))) hug += 1;
    }
  }
  assert.deepEqual([cx, cy], [14, 10], 'deve chegar ao destino');
  assert.equal(plano.directions.length, 6, 'nao pode alongar o caminho mais curto (6 passos)');
  /* Dois trajetos de 6 passos: o aberto encosta em 1 parede (folga), o colado em
   * 2. A folga de parede deve escolher o de menor contato (hug==1, rota 011121);
   * sem a folga o baseline escolhe 011112 com hug==2. */
  assert.ok(hug <= 1, 'deve preferir o trajeto mais aberto no empate: contato=' + hug
    + ' cells=' + cells.map(c => c.join(',')).join(' '));
  assert.deepEqual(plano.directions, [0, 1, 1, 1, 2, 1],
    'rota aberta esperada (011121); a rota colada (011112) encosta em 2 paredes');
});


test('A* temporal encontra o custo ótimo pelo piso rápido', () => {
  const map = { tile: ({ x, y }) => ({
    seen: true,
    walkable: x >= 1 && x <= 7 && y >= 1 && y <= 3,
    speed: y === 1 ? 6 : 10,
  }) };
  const planner = plannerFor(map);
  const result = planner.planTimed(pos(1, 2), pos(7, 2), { cardinalStepMs: 10, diagonalStepMs: 14 });
  // Referência da grade: diagonal no piso rápido, quatro cardinais e diagonal de volta.
  assert.equal(result?.cost, 15 * 0.65 + 4 * 10 * 0.65 + 15);
});

test('A* temporal com folga de parede nunca alonga corredor longo (800 passos, nao 802)', () => {
  /* Reproducao do Achado 4: corredor livre x=10..810, y=10..12 com paredes
   * externas. Desempate lexicografico garante exatamente 800 passos. */
  const free = { seen: true, walkable: true, speed: 10 };
  const wall = { seen: true, walkable: false };
  const map = {
    tile: p => (p.x >= 10 && p.x <= 810 && p.y >= 10 && p.y <= 12) ? free : wall,
  };
  const planner = plannerFor(map);
  const plano = planner.planTimed(pos(10, 10), pos(810, 10), {
    cardinalStepMs: 220, diagonalStepMs: 500, knownOnly: true,
  });
  assert.ok(plano?.directions, 'deve encontrar rota no corredor');
  assert.equal(plano.directions.length, 800,
    'folga de parede nao pode alongar caminho de 800 passos: obteve ' + plano.directions.length);
});

/* ---------------------------------------------------------------------------
 * A* TEMPORAL — ADMISSIBILIDADE DA HEURISTICA
 *
 * Bug reproduzido: a heuristica temporal usava o passo CHEIO
 * (`timing.cardinalStepMs`) mas o custo real multiplica por `terrainFactor`,
 * que pode cair ao piso `MIN_TERRAIN_FACTOR = 0.65`. Em piso rapido isso
 * superestimava o tempo restante -> heuristica INADMISSIVEL -> o A* devolvia
 * caminho SUBOTIMO (medido: 2361 contra 2300.7 do Dijkstra).
 *
 * Referencia independente de custo: Dijkstra exato sobre a MESMA regra de
 * movimento/terreno (sem heuristica), em grade pequena e fixa.
 * ------------------------------------------------------------------------- */

// Dijkstra de referencia — espelha reconstruction/pathfinder.cjs::search
// (limites, penalidade de tile desconhecido, quina de diagonal exigindo as duas
// ortogonais conhecidas quando ha `timing`) mas SEM heuristica.
function dijkstraCost(grid, from, goal, timing) {
  const MINF = 0.65;
  const NEI = [[0,-1],[1,0],[0,1],[-1,0],[1,-1],[1,1],[-1,1],[-1,-1]];
  const key = (x,y)=>x+','+y;
  const tf = t => t && t.seen && t.speed > 0 ? Math.max(MINF, Math.min(2, t.speed/10)) : 1;
  const classify = (x,y) => { const t = grid(x,y); if (!t) return 1; if (!t.seen) return 1; return t.walkable ? 0 : -1; };
  const dist = new Map([[key(from.x,from.y), 0]]);
  const open = [{x:from.x, y:from.y, g:0}];
  const run = knownOnly => {
    dist.clear(); dist.set(key(from.x,from.y), 0); open.length = 0; open.push({x:from.x, y:from.y, g:0});
    while (open.length) {
      open.sort((a,b)=>a.g-b.g);
      const cur = open.shift();
      if (cur.g > (dist.get(key(cur.x,cur.y)) ?? Infinity)) continue;
      if (cur.x === goal.x && cur.y === goal.y) return cur.g;
      for (const [dx,dy] of NEI) {
        const x = cur.x+dx, y = cur.y+dy;
        const diagonal = dx !== 0 && dy !== 0;
        if (diagonal) {
          if (classify(cur.x+dx, cur.y) !== 0) continue;
          if (classify(cur.x, cur.y+dy) !== 0) continue;
        }
        const kind = classify(x,y);
        if (kind < 0 || (knownOnly && kind !== 0)) continue;
        const dur = (diagonal ? timing.diagonalStepMs+1 : timing.cardinalStepMs) * tf(grid(x,y));
        const w = dur + (kind === 1 ? timing.cardinalStepMs : 0);
        const ng = cur.g + w;
        if (ng < (dist.get(key(x,y)) ?? Infinity)) { dist.set(key(x,y), ng); open.push({x,y,g:ng}); }
      }
    }
    return Infinity;
  };
  const ko = run(true);
  return Number.isFinite(ko) ? ko : run(false);
}

test('A* temporal respeita o custo minimo do terreno (heuristica admissivel)', () => {
  /* Grade fixa 4x4 (sem borda; fora = tile desconhecido), reproduz o caso em
   * que a heuristica antiga dava 2361 e o Dijkstra 2300.7. F=rapido(2.0),
   * s=lento(0.7), .=normal(1.0), #=parede. */
  const ROWS = ['Fs.s', '.#FF', 'FssF', '.ss.'];
  const speedOf = c => c === 's' ? 7 : c === 'F' ? 20 : 10;
  const grid = (x, y) => {
    if (y < 0 || y >= ROWS.length || x < 0 || x >= ROWS[y].length) return null;
    const c = ROWS[y][x];
    if (c === '#') return { seen: true, walkable: false };
    return { seen: true, walkable: true, speed: speedOf(c) };
  };
  const map = { tile: ({ x, y }) => grid(x, y) };
  const timing = { cardinalStepMs: 400, diagonalStepMs: 600 };
  const from = { x: 0, y: 0, z: 0 }, goal = { x: 3, y: 3, z: 0 };

  const planner = createPathPlanner({ getMap: () => map, now: () => 0, cacheMs: 0 });
  const plano = planner.planTimed(from, goal, timing);
  assert.ok(plano && Number.isFinite(plano.cost), 'deve achar caminho');

  const referencia = dijkstraCost(grid, from, goal, timing);
  assert.ok(Number.isFinite(referencia), 'Dijkstra deve achar caminho');
  assert.ok(Math.abs(plano.cost - referencia) <= 1e-6,
    'A* temporal deve igualar o custo minimo do Dijkstra: A*=' + plano.cost
    + ' Dijkstra=' + referencia);
});

test('A* temporal nunca supera o Dijkstra em varias grades/fixtures (heuristica admissivel)', () => {
  // Batida deterministica em grades fixas que exercitam piso rapido/lento.
  const fixtures = [
    ['Fs.s', '.#FF', 'FssF', '.ss.'],
    ['.F.F', 'ss.s', '.FF.', 'Fsss'],
    ['.s#.', 'ss.#', '.#.#', 's.#.'],
    ['....', '.FF.', '.ss.', '....'],
  ];
  const NEI = [[0,-1],[1,0],[0,1],[-1,0],[1,-1],[1,1],[-1,1],[-1,-1]];
  const tf = t => t && t.seen && t.speed > 0 ? Math.max(0.65, Math.min(2, t.speed/10)) : 1;
  const speedOf = c => c === 's' ? 7 : c === 'F' ? 20 : 10;
  for (const ROWS of fixtures) {
    const grid = (x, y) => {
      if (y < 0 || y >= ROWS.length || x < 0 || x >= ROWS[y].length) return null;
      const c = ROWS[y][x];
      if (c === '#') return { seen: true, walkable: false };
      return { seen: true, walkable: true, speed: speedOf(c) };
    };
    const map = { tile: ({ x, y }) => grid(x, y) };
    const timing = { cardinalStepMs: 400, diagonalStepMs: 600 };
    const from = { x: 0, y: 0, z: 0 }, goal = { x: 3, y: 3, z: 0 };
    const planner = createPathPlanner({ getMap: () => map, now: () => 0, cacheMs: 0 });
    const plano = planner.planTimed(from, goal, timing);
    const ref = dijkstraCost(grid, from, goal, timing);
    if (!plano || !Number.isFinite(ref)) continue;
    /* Recusto o caminho EMITIDO com a mesma regra para nao depender do numero
       de `cost` reportado: replay das direcoes. */
    let x = from.x, y = from.y, sum = 0, ilegal = false;
    for (const d of plano.directions) {
      const [dx, dy] = NEI[d]; x += dx; y += dy;
      const t = grid(x, y);
      const kind = !t ? 1 : (!t.seen ? 1 : (t.walkable ? 0 : -1));
      if (kind < 0) { ilegal = true; break; }
      const diagonal = dx !== 0 && dy !== 0;
      sum += (diagonal ? timing.diagonalStepMs + 1 : timing.cardinalStepMs) * tf(t)
        + (kind === 1 ? timing.cardinalStepMs : 0);
    }
    assert.equal(ilegal, false, 'caminho nao pode pisar parede: ' + JSON.stringify(ROWS));
    assert.ok(sum >= ref - 1e-6,
      'custo do caminho emitido nao pode ser menor que o minimo teorico (bug de replay): '
      + sum + ' < ' + ref);
    assert.ok(Math.abs(plano.cost - ref) <= 1e-6,
      'A*=' + plano.cost + ' deve igualar Dijkstra=' + ref + ' em ' + JSON.stringify(ROWS));
  }
});
