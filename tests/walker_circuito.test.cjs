'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EngineRuntime } = require('../reconstruction/engine-runtime.cjs');
const { openChainAdapter } = require('../reconstruction/telemetry/chain-adapter.cjs');

// Recorte do OTMM da rota de 12 pontos. Congelado para o replay funcionar
// mesmo sem cliente instalado e mesmo que o perfil salvo seja editado.
const terreno = [
  '######..........########.###',
  '######..#.......#.#.###.....',
  '##.##...........#..##.....##',
  '.#..................#......#',
  '...#..................#.#..#',
  '...#..................####..',
  '..##..................###..#',
  '..##.....##....#.......###.#',
  '#.......####..###.#....###..',
  '####...###......#.#.........',
  '.##....##.#.....###........#',
  '........#..#.....###........',
  '.............#....#.........',
  '.......#..........#.........',
  '.......##......###..........',
  '..........##.#..##..........',
  '.#.........##.#.###....##..#',
  '.###........#.#........#..#.',
  '..##........##.........#...#',
  '...#.............#.....#...#',
  '...#....................#...',
  '...#....................##..',
  '.###...#................##..',
  '#####.###.....#.###.........',
  '###.#..##.....#.####........',
];
const livre = (x, y) => terreno[y - 2294]?.[x - 2949] === '.';
const mapa = { tile: ({x, y}) => ({ seen: true, walkable: livre(x, y), speed: 10 }) };
const setas = [[0,-1], [1,0], [0,1], [-1,0], [1,-1], [1,1], [-1,1], [-1,-1]];
const pontos = [[2971,2303], [2968,2301], [2964,2298], [2960,2297],
  [2955,2300], [2953,2304], [2953,2309], [2956,2314], [2962,2315],
  [2968,2314], [2971,2311], [2970,2308]];
const waypoints = pontos.map(([x, y]) => ({ action: 'walk', pos: { x, y, z: 7 } }));

for (const [cardinal, diagonal] of [[300, 570], [400, 760], [650, 1100]]) {
  test(`circuito com pilares e seta mantida: ${cardinal}/${diagonal} ms`, async t => {
    let agora = 10000, receber, seq = 0, direcao = null, soltarEm = 0;
    const provider = { start(fn) { receber = fn; }, stop() {} };
    const sink = {
      stepAsync(dir, _guarda, holdMs) {
        direcao = dir;
        soltarEm = agora + (holdMs || 40);
        return { accepted: true, heldDirection: holdMs ? dir : undefined };
      },
      releaseWalk() { direcao = null; return true; },
    };
    const runtime = new EngineRuntime({
      now: () => agora, automatic: false, mapProvider: () => mapa,
      openAdapter: params => openChainAdapter({ ...params, now: () => agora, provider, sink }),
    });
    t.after(() => runtime.close());
    await runtime.setModules('walker', true, 77, {
      telemetry: { mode: 'chain', intervalMs: 5000 },
      walker: { loop: true, startNearestWaypoint: true, waypoints },
    });
    let pos = waypoints[0].pos, anterior, livreEm = agora, ultimoMovimento = agora, passagens = 0;
    for (; agora < 100000; agora += 25) {
      if (agora % 5000 === 0) {
        receber({ seq: ++seq, sampledAtMs: agora, player: { id: 1, hp: 100, pos: { ...pos } },
          creaturesAvailable: true, creatures: [] });
      }
      await runtime.tick();
      assert.ok(agora - ultimoMovimento <= 1200, 'parou em ' + JSON.stringify(pos));
      if (direcao === null || agora >= soltarEm || agora < livreEm) continue;
      const [dx, dy] = setas[direcao];
      livreEm = agora + (direcao < 4 ? cardinal : diagonal);
      const x = pos.x + dx, y = pos.y + dy;
      if (!livre(x, y) || (dx && dy && (!livre(x, pos.y) || !livre(pos.x, y)))) continue;
      assert.ok(anterior?.x !== x || anterior.y !== y, 'retornou imediatamente ao SQM ' + [x,y]);
      anterior = pos;
      pos = {x, y, z: 7};
      ultimoMovimento = agora;
      // Verifica a volta pelo movimento do corpo, independentemente do índice do motor.
      const marco = pontos[[3, 6, 9, 0][passagens % 4]];
      if (Math.max(Math.abs(x - marco[0]), Math.abs(y - marco[1])) <= 3) passagens++;
    }
    assert.ok(passagens >= 8, 'não completou duas voltas');
  });
}

for (const [cardinal, diagonal, offset, maxPausa] of [
  [400, 760, 3, 1200],
  [400, 760, 6, 1200],
  [650, 1100, 3, 1200],
  [650, 1100, 6, 1200],
]) {
  test(`circuito partindo do ponto ${offset} (${cardinal}/${diagonal} ms) sem pausas`, async t => {
    let agora = 10000, receber, seq = 0, direcao = null, soltarEm = 0;
    const provider = { start(fn) { receber = fn; }, stop() {} };
    const sink = {
      stepAsync(dir, _guarda, holdMs) {
        direcao = dir;
        soltarEm = agora + (holdMs || 40);
        return { accepted: true, heldDirection: holdMs ? dir : undefined };
      },
      releaseWalk() { direcao = null; return true; },
    };
    const runtime = new EngineRuntime({
      now: () => agora, automatic: false, mapProvider: () => mapa,
      openAdapter: params => openChainAdapter({ ...params, now: () => agora, provider, sink }),
    });
    t.after(() => runtime.close());
    await runtime.setModules('walker', true, 77, {
      telemetry: { mode: 'chain', intervalMs: 5000 },
      walker: { loop: true, startNearestWaypoint: true, waypoints },
    });
    let pos = waypoints[offset].pos, anterior, livreEm = agora, ultimoMovimento = agora, passagens = 0;
    const espera = [offset + 3, offset + 6, offset + 9, offset].map(i => i % pontos.length);
    for (; agora < 100000; agora += 25) {
      if (agora % 5000 === 0) {
        receber({ seq: ++seq, sampledAtMs: agora, player: { id: 1, hp: 100, pos: { ...pos } },
          creaturesAvailable: true, creatures: [] });
      }
      await runtime.tick();
      assert.ok(agora - ultimoMovimento <= maxPausa, 'parou em ' + JSON.stringify(pos));
      if (direcao === null || agora >= soltarEm || agora < livreEm) continue;
      const [dx, dy] = setas[direcao];
      livreEm = agora + (direcao < 4 ? cardinal : diagonal);
      const x = pos.x + dx, y = pos.y + dy;
      if (!livre(x, y) || (dx && dy && (!livre(x, pos.y) || !livre(pos.x, y)))) continue;
      assert.ok(anterior?.x !== x || anterior.y !== y, 'retornou imediatamente ao SQM ' + [x,y]);
      anterior = pos;
      pos = {x, y, z: 7};
      ultimoMovimento = agora;
      const marco = pontos[espera[passagens % 4]];
      if (Math.max(Math.abs(x - marco[0]), Math.abs(y - marco[1])) <= 3) passagens++;
    }
    assert.ok(passagens >= 8, 'não completou duas voltas a partir de ' + offset);
  });
}

test('repro 23:55:46..23:56:06: desvio após wp[0] em (2967,2300) não inverte rumo de volta para (2971,2303)', async t => {
  // Sequência cronológica fiel ao monitor real (ticks de 25 ms):
  // seq 31: obs=(2963,2296) -> despacha SE até (2971,2303), calibra diag=753 / card=322
  // seq 32: obs=(2969,2301) com criatura em wp[1]=(2968,2301) -> cruza wp[0]=(2971,2303), contorna por (2969,2300)->(2969,2298)
  // seq 33: obs=(2967,2300) (criatura saiu; corpo cruzou 1-2 SQMs além de wp[1]) -> motor antigo regride a wp[0] e manda LESTE (dir=1)!
  let agora = 10000, receber;
  const comandos = [];
  const provider = { start(fn) { receber = fn; }, stop() {} };
  const sink = {
    stepAsync(dir, _guarda, holdMs) {
      comandos.push({ agora, dir, holdMs: holdMs || 40 });
      return { accepted: true, heldDirection: holdMs ? dir : undefined, startedAtMs: agora, requestedAtMs: agora };
    },
    releaseWalk() { return true; },
  };
  const runtime = new EngineRuntime({
    now: () => agora, automatic: false, mapProvider: () => mapa,
    openAdapter: params => openChainAdapter({ ...params, now: () => agora, provider, sink }),
  });
  t.after(() => runtime.close());
  await runtime.setModules('walker', true, 77, {
    telemetry: { mode: 'chain', intervalMs: 5000 },
    walker: { loop: true, startNearestWaypoint: false, stepIntervalMs: 322, waypoints },
  });

  const entregar = async (seq, p, creatures = []) => {
    receber({ seq, sampledAtMs: agora, player: { id: 1, hp: 100, pos: { x: p[0], y: p[1], z: 7 } },
      creaturesAvailable: true, creatures });
    for (let t = 0; t < 5000; t += 25) {
      await runtime.tick();
      agora += 25;
    }
  };

  await entregar(31, [2963, 2296]);
  await entregar(32, [2969, 2301], [{ id: 0x40000001, pos: { x: 2968, y: 2301, z: 7 }, healthPercent: 100 }]);
  const antesSeq33 = comandos.length;
  await entregar(33, [2967, 2300], []);
  const trace32 = runtime.state.walker.trace.at(-1);
  const aposSeq33 = comandos.slice(antesSeq33);
  const primeiraDir = aposSeq33[0]?.dir;
  const dx = primeiraDir !== undefined ? setas[primeiraDir][0] : 0;
  // Observação crítica em seq=33: obs=(2967,2300). No motor antigo trace32 sai `diverged` com waypointConfirmado=0
  // e a primeira seta após seq=33 é dir=1 (dx=+1, LESTE), retornando indevidamente a wp[0]=(2971,2303).
  assert.ok(aposSeq33.length > 0, 'nenhum passo emitido após observação (2967,2300)');
  assert.ok(dx <= 0, `inversão indevida após seq=33 obs=(2967,2300): dir=${primeiraDir} (dx=${dx}) trace32=${JSON.stringify(trace32)}`);
});

test('U-turn de 180 graus preserva a ponta sem pular o waypoint e reverte legitimamente depois', async t => {
  let agora = 10000, receber;
  const cmds = [];
  const runtime = new EngineRuntime({
    now: () => agora, automatic: false, mapProvider: () => ({ tile: () => ({ seen: true, walkable: true, speed: 10 }) }),
    openAdapter: p => openChainAdapter({ ...p, now: () => agora, provider: { start(fn) { receber = fn; }, stop() {} },
      sink: { stepAsync(dir, _g, holdMs) { cmds.push({ agora, dir, holdMs: holdMs || 40 }); return { accepted: true, heldDirection: holdMs ? dir : undefined, startedAtMs: agora, requestedAtMs: agora }; }, releaseWalk() { return true; } } }),
  });
  t.after(() => runtime.close());
  const wps = [[100, 100], [104, 100], [100, 100]].map(([x, y]) => ({ action: 'walk', pos: { x, y, z: 7 } }));
  await runtime.setModules('walker', true, 77, { telemetry: { mode: 'chain', intervalMs: 5000 }, walker: { loop: true, stepIntervalMs: 400, waypoints: wps } });
  receber({ seq: 1, sampledAtMs: 10000, player: { id: 1, hp: 100, pos: { x: 100, y: 100, z: 7 } }, creaturesAvailable: true, creatures: [] });
  for (let ms = 10000; ms < 15000; ms += 50) { agora = ms; await runtime.tick(); }
  // Antes da ponta (103,100): continua Leste sem inverter prematuramente
  receber({ seq: 2, sampledAtMs: 15000, player: { id: 1, hp: 100, pos: { x: 103, y: 100, z: 7 } }, creaturesAvailable: true, creatures: [] });
  agora = 15000;
  const antes = await runtime.tick();
  assert.equal(antes.walk.direction, 1);
  // Na ponta (104,100): reverte legitimamente para Oeste
  receber({ seq: 3, sampledAtMs: 20000, player: { id: 1, hp: 100, pos: { x: 104, y: 100, z: 7 } }, creaturesAvailable: true, creatures: [] });
  agora = 20000;
  const ponta = await runtime.tick();
  assert.equal(ponta.walk.direction, 3);
  assert.equal(runtime.automation.walker.chainDiagnostics.confirmedIndex, 2);
});

test('obstáculo exige duas janelas maduras; ACK incerto na segunda janela não promove bloqueio', async t => {
  let agora = 10000, receber, aceitar = true;
  const runtime = new EngineRuntime({
    now: () => agora, automatic: false, mapProvider: () => ({ tile: () => ({ seen: true, walkable: true, speed: 10 }) }),
    openAdapter: p => openChainAdapter({ ...p, now: () => agora, provider: { start(fn) { receber = fn; }, stop() {} },
      sink: { step() { return aceitar ? { accepted: true, startedAtMs: agora, requestedAtMs: agora } : { accepted: false }; } } }),
  });
  t.after(() => runtime.close());
  await runtime.setModules('walker', true, 77, { telemetry: { mode: 'chain', intervalMs: 5000 },
    walker: { loop: false, stepIntervalMs: 400, waypoints: [{ action: 'walk', pos: { x: 110, y: 100, z: 7 } }] } });
  receber({ seq: 1, sampledAtMs: 10000, player: { id: 1, hp: 100, pos: { x: 100, y: 100, z: 7 } }, creaturesAvailable: true, creatures: [] });
  for (let ms = 10000; ms < 15000; ms += 50) { agora = ms; await runtime.tick(); }
  receber({ seq: 2, sampledAtMs: 15000, player: { id: 1, hp: 100, pos: { x: 100, y: 100, z: 7 } }, creaturesAvailable: true, creatures: [] });
  aceitar = false; // janela 2 falha no envio -> entrada incerta, não deve promover bloqueio
  agora = 15000; await runtime.tick();
  for (let ms = 15050; ms < 20000; ms += 50) { agora = ms; await runtime.tick(); }
  receber({ seq: 3, sampledAtMs: 20000, player: { id: 1, hp: 100, pos: { x: 100, y: 100, z: 7 } }, creaturesAvailable: true, creatures: [] });
  agora = 20000; await runtime.tick();
  assert.deepEqual(runtime.state.walker.obstacles, []);
});

test('notifySkipped isola geração contra ACK tardio, distingue ordens e expõe diagnósticos com lap-completed', async t => {
  let agora = 10000, receber, solturas = 0, acoes = [];
  let resolveAck;
  const runtime = new EngineRuntime({
    now: () => agora, automatic: false, mapProvider: () => ({ tile: () => ({ seen: true, walkable: true, speed: 10 }) }),
    openAdapter: p => openChainAdapter({ ...p, now: () => agora, provider: { start(fn) { receber = fn; }, stop() {} },
      sink: {
        stepAsync() { return new Promise(res => { resolveAck = res; }); },
        releaseWalk() { solturas++; return true; },
        talk(text) { acoes.push({ name: 'talk', text, solturasAteAgora: solturas }); return { accepted: true }; },
        attackTile(tile) { acoes.push({ name: 'attack', tile, solturasAteAgora: solturas }); return { accepted: true }; },
      } }),
  });
  t.after(() => runtime.close());
  const wps = [[100, 100], [103, 100], [100, 100]].map(([x, y]) => ({ action: 'walk', pos: { x, y, z: 7 } }));
  await runtime.setModules('all', true, 77, {
    telemetry: { mode: 'chain', intervalMs: 5000 },
    walker: { loop: true, stepIntervalMs: 400, waypoints: wps },
    target: { monsters: [{ name: '*', range: 20, minCount: 1, priority: 1 }], combo: { enabled: true, sequenceText: 'm1' } },
  });
  // Seq 1: abre janela de caminhada com stepAsync pendente; comando não-interruptivo (keepWalk: true) não solta a seta
  receber({ seq: 1, sampledAtMs: 10000, player: { id: 1, hp: 100, pos: { x: 100, y: 100, z: 7 } }, creaturesAvailable: true, creatures: [] });
  const p1 = runtime.tick();
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  const ack1 = resolveAck;
  assert.equal(typeof ack1, 'function');
  resolveAck = null;
  await runtime.adapter.command('talk', '!keep', { extra: { keepWalk: true } });
  assert.equal(solturas, 0);
  assert.ok(acoes.some(a => a.name === 'talk' && a.solturasAteAgora === 0));
  const diagBeforeInterrupt = runtime.automation.walker.chainDiagnostics;
  const savedAbs = diagBeforeInterrupt.confirmedAbs;
  const savedOcc = diagBeforeInterrupt.confirmedOcc;
  // Antes do ACK chegar, notifySkipped (via interrupção externa) invalida a geração e preserva cursores; ack1 tardio é descartado
  runtime.automation.walker.notifySkipped();
  ack1({ accepted: true, heldDirection: 1, startedAtMs: 10000, requestedAtMs: 10000 });
  await p1;
  assert.equal(runtime.automation.walker.chainDiagnostics.executionState, 'INTERROMPIDO');
  assert.equal(runtime.automation.walker.chainDiagnostics.confirmedAbs, savedAbs);
  assert.equal(runtime.automation.walker.chainDiagnostics.confirmedOcc, savedOcc);
  // Em seguida, combate interrompe a caminhada (releaseWalk + attack)
  receber({ seq: 2, sampledAtMs: 10050, player: { id: 1, hp: 100, pos: { x: 100, y: 100, z: 7 } }, creaturesAvailable: true,
    creatures: [{ id: 9, type: 1, name: 'Wild', hp: 100, pos: { x: 101, y: 100, z: 7 } }] });
  agora = 10050;
  await runtime.tick();
  assert.ok(acoes.some(a => a.name === 'attack' && a.solturasAteAgora >= 1), JSON.stringify(acoes));
  assert.ok(solturas >= 1);
  // Retoma imediatamente no frame autorizador e confirma lap-completed no wrap pelo índice 0
  receber({ seq: 3, sampledAtMs: 15000, player: { id: 1, hp: 100, pos: { x: 103, y: 100, z: 7 } }, creaturesAvailable: true, creatures: [] });
  agora = 15000;
  const r3 = runtime.tick();
  await new Promise(setImmediate);
  if (resolveAck) { const r = resolveAck; resolveAck = null; r({ accepted: true, heldDirection: 3, startedAtMs: 15000, requestedAtMs: 15000 }); }
  await r3;
  for (let ms = 15050; ms < 20000; ms += 50) {
    agora = ms;
    const tr = runtime.tick();
    await new Promise(setImmediate);
    if (resolveAck) { const r = resolveAck; resolveAck = null; r({ accepted: true, heldDirection: 3, startedAtMs: ms, requestedAtMs: ms }); }
    await tr;
  }
  receber({ seq: 4, sampledAtMs: 20000, player: { id: 1, hp: 100, pos: { x: 100, y: 100, z: 7 } }, creaturesAvailable: true, creatures: [] });
  agora = 20000;
  const r4 = runtime.tick();
  await new Promise(setImmediate);
  if (resolveAck) { const r = resolveAck; resolveAck = null; r({ accepted: true, heldDirection: 1, startedAtMs: 20000, requestedAtMs: 20000 }); }
  await r4;
  const st = runtime.state;
  const diag = runtime.automation.walker.chainDiagnostics;
  assert.equal(typeof st.walkerIndex, 'number');
  assert.ok(diag.confirmedAbs >= 3 && diag.lap >= 1);
  assert.ok(Array.isArray(diag.plausibleRange) && diag.plausibleRange.length === 2);
  assert.equal(diag.cursorEvent, 'lap-completed');
});

test('circuito assimétrico 406/850 ms com jitter de IPC de 35 ms completa voltas sem parar nem retornar ao SQM anterior', async t => {
  let agora = 10000, receber, seq = 0, direcao = null, soltarEm = 0, passoIdx = 0;
  const atrasos = [15, 35, 20, 30];
  const provider = { start(fn) { receber = fn; }, stop() {} };
  const sink = {
    stepAsync(dir, _g, holdMs) {
      const lag = atrasos[passoIdx++ % atrasos.length];
      direcao = dir;
      soltarEm = agora + (holdMs || 40);
      return { accepted: true, heldDirection: holdMs ? dir : undefined, requestedAtMs: agora, startedAtMs: agora + lag };
    },
    releaseWalk() { direcao = null; return true; },
  };
  const runtime = new EngineRuntime({
    now: () => agora, automatic: false, mapProvider: () => mapa,
    openAdapter: params => openChainAdapter({ ...params, now: () => agora, provider, sink }),
  });
  t.after(() => runtime.close());
  await runtime.setModules('walker', true, 77, { telemetry: { mode: 'chain', intervalMs: 5000 },
    walker: { loop: true, startNearestWaypoint: true, waypoints } });
  let pos = waypoints[0].pos, anterior, livreEm = agora, ultimoMovimento = agora, passagens = 0;
  const espera = [3, 6, 9, 0];
  for (; agora < 100000; agora += 25) {
    if (agora % 5000 === 0) {
      receber({ seq: ++seq, sampledAtMs: agora, player: { id: 1, hp: 100, pos: { ...pos } }, creaturesAvailable: true, creatures: [] });
    }
    await runtime.tick();
    assert.ok(agora - ultimoMovimento <= 1500, 'parou com latência IPC em ' + JSON.stringify(pos));
    if (direcao === null || agora >= soltarEm || agora < livreEm) continue;
    const [dx, dy] = setas[direcao];
    livreEm = agora + (direcao < 4 ? 406 : 850);
    const x = pos.x + dx, y = pos.y + dy;
    if (!livre(x, y) || (dx && dy && (!livre(x, pos.y) || !livre(pos.x, y)))) continue;
    assert.ok(anterior?.x !== x || anterior.y !== y, 'retornou imediatamente ao SQM ' + [x, y]);
    anterior = pos;
    pos = { x, y, z: 7 };
    ultimoMovimento = agora;
    const marco = pontos[espera[passagens % 4]];
    if (Math.max(Math.abs(x - marco[0]), Math.abs(y - marco[1])) <= 3) passagens++;
  }
  assert.ok(passagens >= 8, 'não completou duas voltas com latência IPC: passagens=' + passagens);
});

test('recupera cardinalStepMs e diagonalStepMs após pico temporário em circuito rápido 300/570 ms', async t => {
  let agora = 10000, receber, seq = 0, direcao = null, soltarEm = 0;
  const provider = { start(fn) { receber = fn; }, stop() {} };
  const sink = {
    stepAsync(dir, _g, holdMs) {
      direcao = dir;
      soltarEm = agora + (holdMs || 40);
      return { accepted: true, heldDirection: holdMs ? dir : undefined };
    },
    releaseWalk() { direcao = null; return true; },
  };
  const runtime = new EngineRuntime({
    now: () => agora, automatic: false, mapProvider: () => mapa,
    openAdapter: params => openChainAdapter({ ...params, now: () => agora, provider, sink }),
  });
  t.after(() => runtime.close());
  await runtime.setModules('walker', true, 77, {
    telemetry: { mode: 'chain', intervalMs: 5000 },
    walker: { loop: true, startNearestWaypoint: true, waypoints },
  });
  let pos = waypoints[0].pos, livreEm = agora;
  for (; agora < 95000; agora += 25) {
    if (agora % 5000 === 0) {
      receber({ seq: ++seq, sampledAtMs: agora, player: { id: 1, hp: 100, pos: { ...pos } }, creaturesAvailable: true, creatures: [] });
    }
    await runtime.tick();
    // Simula uma única janela lenta (t=20s..25s) que força calibração alta, depois volta para 300/570 ms.
    const lento = agora >= 20000 && agora < 25000;
    if (direcao === null || agora >= soltarEm || agora < livreEm) continue;
    const [dx, dy] = setas[direcao];
    livreEm = agora + (direcao < 4 ? (lento ? 750 : 300) : (lento ? 1400 : 570));
    const x = pos.x + dx, y = pos.y + dy;
    if (!livre(x, y) || (dx && dy && (!livre(x, pos.y) || !livre(pos.x, y)))) continue;
    pos = { x, y, z: 7 };
  }
  const { timing } = runtime.state.walker;
  assert.ok(timing.cardinalStepMs <= 370, 'cardinalStepMs nao recuperou do pico: ' + timing.cardinalStepMs);
  assert.ok(timing.diagonalStepMs <= 760, 'diagonalStepMs nao recuperou do pico: ' + timing.diagonalStepMs);
});

/* ─────────────────────────────────────────────────────────────────────────
 * CIRCUITO COM PILARES EM JANELAS DE 250 ms (FRENTE 3/3).
 *
 * Janela de amostra menor que o passo do personagem. O motor precisa:
 *   - NAO gerar buraco entre comandos (hold vence antes do proximo despacho);
 *   - NAO reportar falso obstaculo (o char lento parece parado numa janela);
 *   - NAO inverter rumo (anti-zigzag/anti-retorno);
 *   - calibrar honestamente atravessando varias janelas (boot frio de um
 *     char 650/1100 ms).
 * Antes da correcao `timingHistory` ficava vazio a 250 ms, `pilartrap` nunca
 * desarmava e `cardinalStepMs` congelava no inicial (falso obstaculo).
 * ───────────────────────────────────────────────────────────────────────── */
async function correrCircuito250(t, cardinal, diagonal, duracaoMs = 100000, intervalMs = 250) {
  let agora = 10000, receber, seq = 0, direcao = null, soltarEm = 0;
  const provider = { start(fn) { receber = fn; }, stop() {} };
  const sink = {
    stepAsync(dir, _g, holdMs) {
      direcao = dir;
      soltarEm = agora + (holdMs || 40);
      return { accepted: true, heldDirection: holdMs ? dir : undefined };
    },
    releaseWalk() { direcao = null; return true; },
  };
  const runtime = new EngineRuntime({
    now: () => agora, automatic: false, mapProvider: () => mapa,
    openAdapter: params => openChainAdapter({ ...params, now: () => agora, provider, sink }),
  });
  t.after(() => runtime.close());
  await runtime.setModules('walker', true, 77, {
    telemetry: { mode: 'chain', intervalMs },
    walker: { loop: true, startNearestWaypoint: true, waypoints },
  });
  let pos = waypoints[0].pos, anterior, livreEm = agora, ultimoMovimento = agora, passagens = 0;
  let reverses = 0, maxObs = 0;
  for (; agora < duracaoMs; agora += 25) {
    if (agora % intervalMs === 0) {
      receber({ seq: ++seq, sampledAtMs: agora, player: { id: 1, hp: 100, pos: { ...pos } },
        creaturesAvailable: true, creatures: [] });
    }
    await runtime.tick();
    maxObs = Math.max(maxObs, runtime.state.walker?.obstacles?.length || 0);
    if (direcao === null || agora >= soltarEm || agora < livreEm) continue;
    const [dx, dy] = setas[direcao];
    livreEm = agora + (direcao < 4 ? cardinal : diagonal);
    const x = pos.x + dx, y = pos.y + dy;
    if (!livre(x, y) || (dx && dy && (!livre(x, pos.y) || !livre(pos.x, y)))) continue;
    /* Retorno imediato ao SQM anterior = oscilacao (nao rota). */
    if (anterior?.x === x && anterior.y === y) reverses++;
    anterior = pos;
    pos = { x, y, z: 7 };
    ultimoMovimento = agora;
    const marco = pontos[[3, 6, 9, 0][passagens % 4]];
    if (Math.max(Math.abs(x - marco[0]), Math.abs(y - marco[1])) <= 3) passagens++;
  }
  const { timing } = runtime.state.walker;
  return { passagens, reverses, maxObs, timing, pos, ultimoMovimento };
}

for (const intervalMs of [50, 250]) {
  for (const [cardinal, diagonal] of [[326, 650], [400, 760], [650, 1100]]) {
    test(`circuito ${intervalMs} ms: ${cardinal}/${diagonal} ms sem buraco, falso obstaculo nem inversao`, async t => {
      const r = await correrCircuito250(t, cardinal, diagonal, 100000, intervalMs);
      assert.ok(r.passagens >= 8, `nao completou 2 voltas: passagens=${r.passagens}`);
      assert.equal(r.reverses, 0, `retorno imediato ao SQM anterior: reverses=${r.reverses}`);
      assert.equal(r.maxObs, 0, `falso obstaculo em circuito livre: maxObs=${r.maxObs}`);
    });
  }

  test(`circuito ${intervalMs} ms: char 650/1100 calibra cardinalStepMs >= 550`, async t => {
    const r = await correrCircuito250(t, 650, 1100, 100000, intervalMs);
    assert.ok(r.timing.cardinalStepMs >= 550,
      'boot frio de char lento precisa calibrar cardinalStepMs: ' + r.timing.cardinalStepMs);
  });
}
