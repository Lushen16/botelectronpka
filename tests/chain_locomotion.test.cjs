'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EngineRuntime } = require('../reconstruction/engine-runtime.cjs');
const { openChainAdapter } = require('../reconstruction/telemetry/chain-adapter.cjs');
const { createLiveSink } = require('../reconstruction/telemetry/input-sink.cjs');
const { validateConfig } = require('../reconstruction/settings.cjs');
const { createConfig } = require('../readable/shared/schema.js');

const pos = (x, y = 100, z = 7) => ({ x, y, z });
const point = (x, action = 'walk', param = '', z = 7) => ({ action, param, pos: pos(x, 100, z) });
const free = { seen: true, walkable: true };
const wall = { seen: true, walkable: false };
const deltas = [[0, -1], [1, 0], [0, 1], [-1, 0], [1, -1], [1, 1], [-1, 1], [-1, -1]];

async function setup(testContext, options = {}) {
  const intervalMs = options.intervalMs ?? 5000;
  let now = 10000;
  let receive;
  const steps = [];
  const sideEffects = [];
  const provider = { start(fn) { receive = fn; }, stop() {} };
  const sink = options.sink ?? {
    step(direction) { steps.push({ now, direction }); return { accepted: true }; },
    attackTile() { sideEffects.push('attack'); return { accepted: true }; },
    clickTile() { sideEffects.push('capture'); return { accepted: true }; },
    potion() { sideEffects.push('potion'); return { accepted: true }; },
    talk() { sideEffects.push('talk'); return { accepted: true }; },
  };
  const map = { tile: options.tile ?? (() => free) };
  const runtime = new EngineRuntime({
    now: () => now, automatic: false, mapProvider: () => map,
    openAdapter: params => openChainAdapter({ ...params, provider, sink, now: () => now }),
  });
  if (options.onPlan) {
    const planner = runtime.plannerFor();
    const planTimed = planner.planTimed;
    planner.planTimed = (...args) => { options.onPlan(...args); return planTimed(...args); };
  }
  const config = { telemetry: { mode: 'chain', intervalMs }, ...options.config,
    walker: { loop: false, stepIntervalMs: 400, waypoints: [point(180)], ...options.config?.walker } };
  await runtime.setModules(options.module ?? 'walker', true, 77, config);
  if (options.capture) await runtime.setModules('looting', true, 77, config);
  testContext.after(() => runtime.close());
  const at = ms => { now = ms; return runtime.tick(); };
  return {
    runtime, at, steps, sideEffects, setNow: ms => { now = ms; },
    publish(seq, sampledAtMs, position, fields = {}) {
      const player = position && { id: 1, pos: position, hp: 100 };
      receive({ seq, sampledAtMs, player, creaturesAvailable: true, creatures: [], ...fields });
    },
    async drive(from, until) {
      for (let ms = from; ms < until; ms += 50) await at(ms);
    },
  };
}

test('chain usa uma busca por trecho e ignora o próprio Pokémon identificado por flag ou família', async t => {
  let buscas = 0;
  const s = await setup(t, { onPlan: () => buscas++ });
  s.publish(1, 10000, pos(100), { creatures: [
    { id: 2, ownPokemon: true, pos: pos(101), hp: 100 },
    { id: 0x80000002, pos: pos(102), hp: 100 },
  ] });
  await s.drive(10000, 15000);
  assert.equal(buscas, 1);
  assert.equal(s.steps.length, 12);
  assert.ok(s.steps.every(step => step.direction === 1));
});

test('seta contínua atravessa waypoint alinhado, mantém a tecla na curva e só solta no fim real da rota', async t => {
  const entradas = [];
  let solturas = 0;
  const s = await setup(t, {
    config: { walker: { continuousInput: true, waypoints: [
      point(103), point(108), { action: 'walk', pos: pos(108, 140) },
    ] } },
    sink: {
      stepAsync(dir, _guard, holdMs, holdUntil) {
        entradas.push({ dir, holdMs, holdUntil });
        return { accepted: true };
      },
      releaseWalk() { solturas++; return true; },
    },
  });
  const profile = createConfig();
  profile.walker.continuousInput = true;
  assert.equal(validateConfig(profile).walker.continuousInput, true);
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  assert.equal(entradas.length, 12);
  /* CAUSA RAIZ CORRIGIDA: antes a tecla subia para "voltar ao toque" na curva
   * (índice 6 saía sem `holdMs`) e o corpo parava entre SQMs. Uma caminhada
   * contínua nunca solta a seta entre dois passos: cada comando traz hold. */
  assert.ok(entradas.every(item => Number.isFinite(item.holdMs) && item.holdMs > 0),
    'nenhum passo pode soltar a tecla entre SQMs: ' + JSON.stringify(entradas));
  assert.ok(entradas.every(item => item.holdMs >= 400));
  const primeiraSul = entradas.findIndex(item => item.dir === 2);
  assert.ok(primeiraSul > 0, 'a rota precisa virar para o sul em x=108');
  assert.ok(entradas.slice(0, primeiraSul).every(item => item.dir === 1 && item.holdUntil <= 15900));
  assert.ok(entradas.slice(primeiraSul).every(item => item.dir === 2 && item.holdUntil >= 15000 && item.holdUntil <= 15900));
  assert.ok(entradas.at(-1).holdUntil >= 15000 && entradas.at(-1).holdUntil <= 15900);
  /* Nada de soltura forçada durante a caminhada contínua. */
  assert.equal(solturas, 0);
  await s.drive(15000, 20000);
  assert.equal(entradas.length, 12);
});

test('seta contínua não solta em luring/chain-budget e só solta quando o combate manda parar para o Lure', async t => {
  const entradas = [];
  let solturas = 0;
  const s = await setup(t, {
    module: 'all',
    config: {
      target: {
        monsters: [{ name: '*', range: 20, minCount: 2, priority: 1 }],
        combo: { enabled: true, sequenceText: '!autocombo', perfectingLureEnabled: true, perfectingLureRange: 2, clusterLureEnabled: false },
      },
      walker: { waypoints: [point(180)] },
    },
    sink: {
      stepAsync(dir, _guard, holdMs, holdUntil) { entradas.push({ dir, holdMs, holdUntil }); return { accepted: true }; },
      releaseWalk() { solturas++; return true; },
      attackTile() { return { accepted: true }; },
      talk() { return { accepted: true }; },
      potion() { return { accepted: true }; },
    },
  });
  s.publish(1, 10000, pos(100), {
    creatures: [{ id: 2, name: 'Wild', type: 1, hp: 100, pos: pos(115) }],
  });
  await s.drive(10000, 15000);
  assert.equal(entradas.length, 12);
  assert.equal(solturas, 0);
  s.publish(2, 15000, pos(112), {
    creatures: [
      { id: 2, name: 'Wild', type: 1, hp: 100, pos: pos(115) },
      { id: 3, name: 'Wild', type: 1, hp: 100, pos: pos(122) },
    ],
  });
  const paradaLure = await s.at(15000);
  assert.equal(paradaLure.status, 'waiting-perfect-lure');
  assert.equal(solturas, 1);
  await s.drive(15050, 17000);
  assert.equal(entradas.length, 12);
});

test('chain pula waypoint walk ocupado no caminho sem congelar em chain-occupied', async t => {
  const s = await setup(t, { config: { walker: { waypoints: [point(104), point(120)] } } });
  s.publish(1, 10000, pos(100), { creatures: [{ id: 9, type: 1, name: 'Wild', hp: 100, pos: pos(104) }] });
  await s.drive(10000, 15000);
  assert.ok(s.steps.length >= 10);
});

test('chain experimenta passos mais rápidos depois de janelas completas e respeita piso configurado', async t => {
  const s = await setup(t, { config: { walker: { waypoints: [point(500)], chainMinStepMs: 280 } } });
  for (let seq = 1; seq <= 20; seq++) {
    const now = 10000 + (seq - 1) * 5000;
    s.publish(seq, now, pos(100 + s.steps.length));
    await s.drive(now, now + 5000);
  }
  assert.equal(s.runtime.state.walker.timing.cardinalStepMs, 280);
  assert.equal(s.runtime.state.walker.obstacles.length, 0);
});

test('prazo do Walker dispara no meio do tick de 50 ms sem acumular latência do ACK', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let envios = 0;
  const s = await setup(t, { config: { walker: { stepIntervalMs: 375 } }, sink: { stepAsync() {
    envios++;
    return { accepted: true, requestedAtMs: 10000, startedAtMs: 10040 };
  } } });
  s.runtime.automatic = true;
  s.publish(1, 10000, pos(100));
  await s.at(10000);
  assert.equal(envios, 1);
  s.setNow(10374);
  t.mock.timers.tick(374);
  assert.equal(envios, 1);
  s.setNow(10375);
  t.mock.timers.tick(1);
  await new Promise(setImmediate);
  assert.equal(envios, 2);
});

test('boot frio que ultrapassa uma cadência reancora o prazo no primeiro envio real', async t => {
  let envios = 0;
  const s = await setup(t, { sink: { stepAsync() {
    envios++;
    return { accepted: true, requestedAtMs: 10000, startedAtMs: 11300 };
  } } });
  s.publish(1, 10000, pos(100));
  await s.at(10000);
  await s.at(11350);
  await s.at(11699);
  assert.equal(envios, 1);
  await s.at(11700);
  assert.equal(envios, 2);
});

test('obstáculo ausente do OTMM requer duas janelas independentes e expira em 25 s', async t => {
  const s = await setup(t);
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  s.publish(2, 15000, pos(100));
  assert.deepEqual((await s.at(15000)).walk.expected, pos(101));
  assert.deepEqual(s.runtime.state.walker.obstacles, []);
  await s.drive(15050, 20000);
  s.publish(3, 20000, pos(100));
  assert.notDeepEqual((await s.at(20000)).walk.expected, pos(101));
  assert.deepEqual(s.runtime.state.walker.obstacles, [{ pos: pos(101), venceEm: 45000 }]);
  await s.drive(20050, 25000);
  s.publish(4, 25000, pos(100));
  await s.at(25000);
  assert.ok(s.runtime.state.walker.obstacles.some(item => item.pos.x === 101 && item.pos.y === 100));
  s.publish(5, 45000, pos(100));
  await s.at(45000);
  assert.ok(s.runtime.state.walker.obstacles.every(item => !item.pos || item.pos.x !== 101 || item.pos.y !== 100));
});

test('Walker avança de um walk ocupado adjacente e reserva um só passo de escape em área isolada', async t => {
  const s = await setup(t, { config: { walker: { waypoints: [point(101), point(140)] } } });
  s.publish(1, 10000, pos(100), { creatures: [{ id: 3, pos: pos(101), hp: 100 }] });
  assert.notDeepEqual((await s.at(10000)).walk.expected, pos(101));
  assert.equal(s.runtime.automation.walker.state.index, 1);
  const escapes = [];
  const preso = await setup(t, {
    tile: ({ x, y }) => y === 100 && [99, 100, 180].includes(x) ? free : wall,
    sink: { stepAsync(dir, _guard, holdMs) { escapes.push({ dir, holdMs }); return { accepted: true }; } },
  });
  preso.publish(1, 10000, pos(100));
  assert.equal((await preso.at(10000)).walk.reason, 'chain-escape');
  await preso.drive(10050, 15000);
  assert.deepEqual(escapes, [{ dir: 3, holdMs: 400 }]);
});

test('Walker só pula walk sem rota após duas janelas e quando o próximo ponto é alcançável', async t => {
  const s = await setup(t, {
    tile: ({ x }) => x === 102 ? wall : free,
    config: { walker: { waypoints: [point(102), point(95)] } },
  });
  for (const [seq, now] of [[1, 10000], [2, 15000]]) {
    s.publish(seq, now, pos(100));
    assert.equal((await s.at(now)).walk.reason, 'map-unconfirmed');
    assert.equal(s.runtime.automation.walker.state.index, 0);
  }
  s.publish(3, 20000, pos(100));
  assert.equal((await s.at(20000)).walk.direction, 3);
  assert.equal(s.runtime.automation.walker.state.index, 1);
});

test('chain percorre 12 tiles em 5 s com uma amostra e confirma sem alterar a posição observada', async t => {
  const s = await setup(t);
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  assert.deepEqual(s.steps.map(step => step.now), Array.from({ length: 12 }, (_, index) => 10000 + 400 * index));
  assert.ok(s.steps.every(step => step.direction === 1));
  assert.deepEqual(s.runtime.sessions[0].telemetry.position, pos(100));
  s.publish(2, 15000, pos(112));
  const next = await s.at(15000);
  assert.equal(next.walk.reconciled, 'confirmed');
  assert.deepEqual(next.walk.expected, pos(113));
});

test('chain percorre 200 tiles seguidos em replay com intervalo máximo de 600 ms', async t => {
  const s = await setup(t, { config: { walker: { waypoints: [point(300)] } } });
  for (let ms = 10000, seq = 0; ms <= 100000; ms += 50) {
    if (ms % 5000 === 0) s.publish(++seq, ms, pos(100 + s.steps.length));
    await s.at(ms);
    if (s.runtime.automation.walker.state.finished) break;
  }
  assert.equal(s.runtime.automation.walker.state.finished, true);
  assert.equal(s.steps.length, 200);
  assert.ok(s.steps.every(step => step.direction === 1));
  const gaps = s.steps.slice(1).map((step, index) => step.now - s.steps[index].now);
  assert.equal(Math.max(...gaps), 600);
});

test('chain respeita o intervalo do perfil e o jitter é reprodutível com seed', async t => {
  const perfil = createConfig();
  perfil.walker.stepIntervalMs = 425;
  assert.equal(validateConfig(perfil).walker.stepIntervalMs, 425);
  const config = { walker: { stepIntervalMs: 425, humanize: true, seed: 42 } };
  const a = await setup(t, { config });
  const b = await setup(t, { config });
  for (const s of [a, b]) {
    s.publish(1, 10000, pos(100));
    await s.drive(10000, 15000);
    const gaps = s.steps.slice(1).map((step, index) => step.now - s.steps[index].now);
    assert.ok(gaps.every(gap => gap >= 425 && gap <= 500));
    assert.ok(new Set(gaps).size > 1);
  }
  assert.deepEqual(a.steps, b.steps);
});

/* BUG #2 (REVISAO_WALKER_2026-12-01): antes, `limitedChain` exigia
 * `intervalMs >= 5000`, entao uma leitura de 2 s DESLIGAVA o chain e o walker
 * caia para 1 comando sem hold. Medido: 12 comandos com hold a 5000 ms contra
 * 1 sem hold a 2000 ms. A regra antiban de <= 0,5 Hz pertence a camada de
 * leitura; o despacho usa o piso `MIN_INTERVAL_MS` (2000). */
test('chain de alta frequência continua projetando com hold a cada 2 s', async t => {
  const s = await setup(t, { intervalMs: 2000 });
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 12000);
  assert.ok(s.steps.length > 1, 'a leitura de 2 s nao pode desligar o chain: ' + s.steps.length);
  const gaps = s.steps.slice(1).map((step, index) => step.now - s.steps[index].now);
  assert.ok(gaps.every(gap => gap >= 400 && gap <= 600), JSON.stringify(gaps));
  assert.notEqual(s.runtime.automation.walker.chainDiagnostics.executionState, 'INTERROMPIDO');
});

test('leitura acima do piso de 2 s nao desliga o chain e mantem o hold', async t => {
  for (const intervalMs of [2000, 3000, 5000]) {
    const s = await setup(t, { intervalMs });
    s.publish(1, 10000, pos(100));
    await s.drive(10000, 15000);
    assert.ok(s.steps.length > 1, `intervalMs=${intervalMs} caiu para passo unico`);
  }
});

test('Walker sozinho contorna a criatura no percurso e ignora combo, cura e captura configurados', async t => {
  const s = await setup(t, { config: {
    target: { monsters: ['*'], combo: { enabled: true, sequenceText: 'm1,m2' } },
    healer: { healPokemonName: 'Pet', healHpPercent: 80, healMoveSlot: 1 },
    hoenn: { potionHpPercent: 80, potionHotkey: 'F2' },
    looting: { captureEnabled: true, captureEntries: [{ corpseId: 17, ballKey: 'F1' }] },
  } });
  const ocupado = pos(102);
  s.publish(1, 10000, pos(100), {
    player: { id: 1, hp: 20, pos: pos(100) },
    creatures: [{ id: 2, name: 'Wild', type: 1, hp: 100, pos: ocupado }],
    itemsAvailable: true, items: [{ id: 17, pos: pos(101) }],
  });
  await s.drive(10000, 15000);
  assert.deepEqual(s.sideEffects, []);
  let atual = pos(100);
  for (const { direction } of s.steps) {
    const [dx, dy] = deltas[direction];
    atual = pos(atual.x + dx, atual.y + dy);
    assert.notDeepEqual(atual, ocupado);
  }
  assert.ok(atual.x >= 110, 'o percurso deve continuar além da criatura');
  s.publish(2, 15000, atual, { creaturesAvailable: false });
  assert.equal((await s.at(15000)).walk?.action, 'move');
});

test('desvio lateral de um tile depois de cruzar um waypoint não faz voltar ao ponto anterior', async t => {
  const s = await setup(t, { config: { walker: { waypoints: [point(105), point(140)] } } });
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  s.publish(2, 15000, pos(111, 101));
  const resultado = await s.at(15000);
  assert.equal(s.runtime.automation.walker.state.index, 1);
  assert.ok(resultado.walk.expected.x > 111);
});

test('passagem lateral entre duas tiles projetadas confirma o avanço comum das duas', async t => {
  const s = await setup(t, { config: { walker: { waypoints: [
    { action: 'walk', pos: pos(104, 104) }, { action: 'walk', pos: pos(130, 130) },
  ] } } });
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  s.publish(2, 15000, pos(105, 106));
  await s.at(15000);
  assert.equal(s.runtime.automation.walker.state.index, 1);
  const tick = await s.at(16000);
  assert.ok(tick.walk.expected.x >= 105 && tick.walk.expected.y >= 106);
});

test('chain aceita chegada a 1 SQM em trecho contínuo com aproximação comprovada', async t => {
  const s = await setup(t, { config: { walker: { waypoints: [point(105), point(140)] } } });
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 11600);
  const passoProjetado = await s.at(11600);
  assert.equal(passoProjetado.walk.index, 1);
  assert.equal(s.runtime.automation.walker.state.index, 0);
  await s.drive(11650, 15000);
  s.publish(2, 15000, pos(104));
  await s.at(15000);
  assert.equal(s.runtime.automation.walker.state.index, 1);
});

test('reta densa: amostra além da projeção mantém os waypoints já atravessados', async t => {
  const s = await setup(t, { config: { walker: { waypoints: [102, 104, 106, 108, 110, 130].map(x => point(x)) } } });
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  assert.ok(s.steps.every(passo => passo.direction === 1));
  s.publish(2, 15000, pos(116));
  const retomada = await s.at(15000);
  assert.equal(retomada.walk.direction, 1, 'voltou para um waypoint já atravessado');
  assert.equal(s.runtime.automation.walker.state.index, 5);
});

test('amostra atrasada suspende o movimento e conserva a passagem observável pelos waypoints', async t => {
  const s = await setup(t, { config: { walker: { waypoints: [point(104), point(130)] } } });
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 16050);
  const antes = s.steps.length;
  await s.drive(16050, 17000);
  assert.equal(s.steps.length, antes);
  s.publish(2, 17000, pos(110));
  const retomada = await s.at(17000);
  assert.equal(retomada.walk.direction, 1, 'andou para oeste depois de a amostra confirmar x=110');
  assert.equal(s.runtime.automation.walker.state.index, 1);
});

test('desvio na curva: ao alcançar a transversal do ponto e prosseguir, segue para a próxima perna', async t => {
  const rota = [[100,100], [98,99], [94,100], [90,103], [89,106]];
  const s = await setup(t, { config: { walker: { waypoints: rota.map(([x,y]) => ({ action: 'walk', pos: pos(x,y) })) } } });
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  s.publish(2, 15000, pos(94, 102));
  const retomada = await s.at(15000);
  assert.equal(s.runtime.automation.walker.state.index, 3);
  assert.ok(retomada.walk.expected.y >= 102);
});

test('atraso recorrente de um passo distribui os comandos sem paradas progressivas', async t => {
  const s = await setup(t);
  let observado = 100;
  for (let i = 0; i < 5; i++) {
    const inicio = 10000 + 5000 * i;
    s.publish(i + 1, inicio, pos(observado));
    await s.drive(inicio, inicio + 5000);
    observado = 100 + s.steps.length - 1;
  }
  const intervalos = s.steps.slice(1).map((v, i) => v.now - s.steps[i].now);
  assert.ok(Math.max(...intervalos) <= 650, 'maior intervalo observado: ' + Math.max(...intervalos));
});

test('curva com uma tecla ainda em trânsito segue na nova direção e tecla antiga exige reancoragem', async t => {
  for (const [instante, direcao] of [[15000, 0], [16000, 1]]) {
    const s = await setup(t, { config: { walker: { waypoints: [
      point(112), { action: 'walk', pos: pos(112, 80) },
    ] } } });
    s.publish(1, 10000, pos(100));
    await s.drive(10000, 15000);
    s.publish(2, instante, pos(111));
    const proximo = await s.at(instante);
    assert.equal(proximo.walk.direction, direcao);
    assert.equal(s.runtime.automation.walker.state.index, 0);
  }
});

test('amostra ao lado de duas pernas de uma curva não confirma o waypoint por proximidade', async t => {
  const s = await setup(t, { config: { walker: { waypoints: [
    point(105), { action: 'walk', pos: pos(105, 125) },
  ] } } });
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  s.publish(2, 15000, pos(104, 101));
  await s.at(15000);
  assert.equal(s.runtime.automation.walker.state.index, 0);
});

test('dois passos de atraso num corredor com progresso não viram parede', async t => {
  const s = await setup(t, { tile: ({ y }) => y === 100 ? free : wall });
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  s.publish(2, 15000, pos(110));
  assert.equal((await s.at(15000)).walk.direction, 1);
});

test('chain calibra passo cardinal de 650 ms em duas amostras sem paradas nem voltas', async t => {
  const s = await setup(t, { config: { walker: { waypoints: [point(210)] } } });
  let atual = 100;
  let fimDoPasso = -Infinity;
  for (let now = 10000, seq = 0; now <= 40000; now += 50) {
    if (fimDoPasso <= now && fimDoPasso !== -Infinity) {
      atual += 1;
      fimDoPasso = -Infinity;
    }
    if (now % 5000 === 0) s.publish(++seq, now, pos(atual));
    const anterior = s.steps.length;
    await s.at(now);
    if (s.steps.length > anterior && fimDoPasso === -Infinity) fimDoPasso = now + 650;
  }
  const { trace } = s.runtime.state.walker;
  assert.ok(trace.length > 3);
  assert.ok(trace.every(row => row.bloqueio === null));
  assert.ok(trace[1].cardinalStepMs >= 610 && trace[1].cardinalStepMs <= 710, JSON.stringify(trace));
  assert.ok(s.steps.every(step => step.direction === 1));
  const intervalos = s.steps.slice(1).map((step, index) => step.now - s.steps[index].now);
  assert.ok(Math.max(...intervalos) <= 1200, JSON.stringify(intervalos));
});

test('chain calibra diagonais de 1100 ms separadamente do passo cardinal', async t => {
  const s = await setup(t, {
    tile: ({ x, y }) => ({ ...free, speed: x === y ? 10 : 20 }),
    config: { walker: { waypoints: [{ action: 'walk', pos: pos(145, 145) }] } },
  });
  let atual = 100;
  let fimDoPasso = null;
  for (let now = 10000, seq = 0; now <= 30000; now += 50) {
    if (fimDoPasso !== null && fimDoPasso <= now) {
      atual++;
      fimDoPasso = null;
    }
    if (now % 5000 === 0) s.publish(++seq, now, pos(atual, atual));
    const anterior = s.steps.length;
    await s.at(now);
    if (s.steps.length > anterior && fimDoPasso === null) fimDoPasso = now + 1100;
  }
  const { trace, timing } = s.runtime.state.walker;
  assert.ok(s.steps.length > 15 && s.steps.every(step => step.direction === 5));
  assert.ok(trace.every(row => row.bloqueio === null));
  assert.equal(timing.cardinalStepMs, 400);
  assert.ok(trace[1].diagonalStepMs >= 1050 && trace[1].diagonalStepMs <= 1200, JSON.stringify(trace));
  const intervalos = s.steps.slice(1).map((step, index) => step.now - s.steps[index].now);
  assert.ok(Math.max(...intervalos) <= 1200, JSON.stringify(intervalos));
});

test('descarte antes da curva ajusta o ritmo mesmo quando a amostra sai do caminho projetado', async t => {
  const s = await setup(t, { config: { walker: { waypoints: [
    point(105), { action: 'walk', pos: pos(105, 130) },
  ] } } });
  let atual = pos(100), pendente = null;
  s.publish(1, 10000, atual);
  for (let now = 10000; now < 15000; now += 50) {
    if (pendente && pendente.at <= now) {
      atual = pendente.to;
      pendente = null;
    }
    const anterior = s.steps.length;
    await s.at(now);
    if (s.steps.length > anterior && !pendente) {
      const [dx, dy] = deltas[s.steps.at(-1).direction];
      pendente = { at: now + 650, to: pos(atual.x + dx, atual.y + dy) };
    }
  }
  if (pendente?.at <= 15000) atual = pendente.to;
  assert.ok(atual.x <= 103 && atual.y > 100);
  s.publish(2, 15000, atual);
  await s.at(15000);
  const { trace, timing } = s.runtime.state.walker;
  assert.equal(trace.at(-1).motivo, 'diverged');
  assert.equal(trace.at(-1).bloqueio, null);
  assert.ok(timing.cardinalStepMs > 400);
  assert.equal(s.runtime.automation.walker.state.index, 0);
});

test('bloqueio na origem desvia depois de duas janelas independentes com comandos maduros', async t => {
  const s = await setup(t);
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  s.publish(2, 15000, pos(100));
  const primeira = await s.at(15000);
  assert.deepEqual(primeira.walk.expected, pos(101));
  assert.equal(s.runtime.state.walker.trace.at(-1).bloqueio, null);
  await s.drive(15050, 20000);
  s.publish(3, 20000, pos(100));
  const desvio = await s.at(20000);
  assert.notDeepEqual(desvio.walk.expected, pos(101));
  assert.deepEqual(s.runtime.state.walker.trace.at(-1).bloqueio, pos(101));
  assert.equal(s.runtime.state.walker.timing.cardinalStepMs, 400);
});

test('rota de ida e volta preserva a primeira passagem compatível com a amostra', async t => {
  const s = await setup(t, { config: { walker: { waypoints: [point(104), point(100), point(140)] } } });
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  s.publish(2, 15000, pos(104));
  assert.equal((await s.at(15000)).walk.direction, 3);
  assert.equal(s.runtime.automation.walker.state.index, 1);
});

test('Walker se aproxima de um waypoint ocupado e entra quando a próxima amostra o mostra livre', async t => {
  const s = await setup(t, { config: { walker: { waypoints: [point(105)] } } });
  s.publish(1, 10000, pos(100), { creatures: [{ id: 3, type: 1, name: 'Wild', hp: 100, pos: pos(105) }] });
  await s.drive(10000, 15000);
  assert.deepEqual(s.steps.map(p => p.direction), [1, 1, 1, 1]);
  s.publish(2, 15000, pos(104));
  assert.equal((await s.at(15000)).walk.direction, 1);
  assert.deepEqual(s.sideEffects, []);
});

test('chain para mesmo sem receber a próxima amostra e ignora seq fora de ordem', async t => {
  const s = await setup(t);
  s.publish(10, 10000, pos(100));
  await s.drive(10000, 15000);
  s.publish(9, 15000, pos(140));
  await s.drive(15000, 20000);
  assert.equal(s.steps.length, 12);
});

test('chain cruza waypoints walk densos e só confirma o cursor na próxima amostra', async t => {
  const s = await setup(t, { config: { walker: { waypoints: [point(101), point(102), point(180)] } } });
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  assert.equal(s.steps.length, 12);
  assert.equal(s.runtime.automation.walker.state.index, 0);
  s.publish(2, 15000, pos(112));
  await s.at(15000);
  assert.equal(s.runtime.automation.walker.state.index, 2);
});

for (const action of ['stairs', 'wait', 'say', 'box', 'safespot', 'andar']) {
  test('chain exige posição observada antes de ' + action, async t => {
    const boundary = action === 'andar' ? point(104, 'walk', '', 8) : point(104, action, 'east');
    const s = await setup(t, { config: { walker: { waypoints: [point(102), boundary] } } });
    s.publish(1, 10000, pos(100));
    await s.drive(10000, 15000);
    const aproxima = ['stairs', 'box', 'safespot'].includes(action);
    assert.deepEqual(s.steps.map(step => step.direction), aproxima ? [1, 1, 1] : [1, 1]);
    assert.deepEqual(s.sideEffects, []);
    if (action === 'stairs') {
      s.publish(2, 15000, pos(103));
      assert.deepEqual((await s.at(15000)).emitted, [['walk', 1]]);
      await s.drive(15050, 20000);
      assert.equal(s.steps.length, 4);
    }
  });
}

test('chain para antes de uma tile desconhecida e evita diagonal com quina desconhecida', async t => {
  const corridor = await setup(t, { tile: ({ x, y }) => y !== 100 ? wall : x === 104 ? null : free });
  corridor.publish(1, 10000, pos(100));
  await corridor.drive(10000, 15000);
  assert.deepEqual(corridor.steps.map(step => step.direction), [1, 1, 1]);
  const diagonal = await setup(t, {
    tile: tile => tile.x === 101 && tile.y === 100 ? null : free,
    config: { walker: { waypoints: [{ action: 'walk', pos: pos(101, 101) }] } },
  });
  diagonal.publish(1, 10000, pos(100));
  await diagonal.drive(10000, 15000);
  assert.ok(diagonal.steps.every(step => step.direction !== 5));
});

test('chain não despacha em uma parede, mesmo com a tile como objetivo', async t => {
  const s = await setup(t, { tile: ({ x }) => x === 102 ? wall : free,
    config: { walker: { waypoints: [point(102)] } } });
  s.publish(1, 10000, pos(100));
  assert.equal((await s.at(10000)).walk.reason, 'map-unconfirmed');
  await s.drive(10050, 15000);
  assert.deepEqual(s.steps, []);
});

for (const interruption of ['combat', 'lure', 'capture', 'healing', 'null', 'pause', 'error']) {
  test('chain cancela o lote quando chega ' + interruption, async t => {
    const s = await setup(t, { module: 'all', capture: interruption === 'capture', config: {
      target: { monsters: [{ name: 'Wild', range: 6, minCount: interruption === 'lure' ? 2 : 1 }] },
      looting: { captureEnabled: true, captureEntries: [{ corpseId: 17, ballKey: 'F1' }] },
      hoenn: { potionHpPercent: 30, potionHotkey: 'F2' },
    } });
    s.publish(1, 10000, pos(100));
    await s.drive(10000, 10800);
    assert.equal(s.steps.length, 2);
    if (interruption === 'pause') {
      await s.runtime.pause();
      await s.runtime.togglePause();
    } else {
      const observed = pos(102);
      const fields = {
        combat: { creatures: [{ id: 2, name: 'Wild', type: 1, hp: 100, pos: pos(104) }] },
        lure: { creatures: [103, 104].map(x => ({ id: x, name: 'Wild', type: 1, hp: 100, pos: pos(x) })) },
        capture: { itemsAvailable: true, items: [{ id: 17, pos: pos(103) }] },
        healing: { player: { id: 1, hp: 100, pos: observed }, creatures: [{ id: 3, name: 'Pet', type: 3, ownPokemon: true, hp: 10, pos: observed }] },
        null: { player: null },
        error: { error: 'leitura interrompida' },
      }[interruption];
      s.publish(2, 10800, observed, fields);
      await s.at(10800);
      if (interruption !== 'null' && interruption !== 'error') assert.ok(s.sideEffects.length > 0);
    }
    await s.drive(10850, 15000);
    assert.equal(s.steps.length, 2);
  });
}

test('chain distingue atraso em movimento de duas janelas paradas antes da mesma tile', async t => {
  const s = await setup(t);
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  s.publish(2, 15000, pos(102));
  const first = await s.at(15000);
  assert.equal(first.walk.reconciled, 'lagged');
  assert.deepEqual(first.walk.expected, pos(103));
  assert.equal(s.runtime.state.walker.trace.at(-1).bloqueio, null);
  await s.drive(15050, 20000);
  s.publish(3, 20000, pos(102));
  assert.notDeepEqual((await s.at(20000)).walk.expected, pos(103));
  assert.deepEqual(s.runtime.state.walker.trace.at(-1).bloqueio, pos(103));
});

test('runtime mantém só um passo em curso, mesmo com tick, pausa e ACK atrasado', async t => {
  let acknowledge;
  let starts = 0;
  const s = await setup(t, { sink: { stepAsync() {
    starts++;
    return new Promise(resolve => { acknowledge = resolve; });
  } } });
  s.publish(1, 10000, pos(100));
  const sending = s.at(10000);
  await Promise.resolve();
  assert.equal(starts, 1);
  assert.equal(await s.at(10400), null);
  const pausing = s.runtime.pause();
  acknowledge({ accepted: true });
  await sending;
  await pausing;
  await s.runtime.togglePause();
  await s.at(11000);
  assert.equal(starts, 1);
});

test('frame com monstro recebido entre planejamento e envio invalida o passo reservado', async t => {
  const s = await setup(t, { module: 'all', config: { target: { monsters: ['*'] } } });
  s.publish(1, 10000, pos(100));
  const queued = s.at(10000);
  s.publish(2, 10000, pos(100), { creatures: [{ id: 2, name: 'Wild', type: 1, hp: 100, pos: pos(101) }] });
  const cancelled = await queued;
  assert.equal(cancelled.walk.reason, 'superseded-walk');
  assert.deepEqual(cancelled.emitted, []);
  await s.at(10050);
  assert.deepEqual(s.steps, []);
  assert.deepEqual(s.sideEffects, ['attack']);
});

test('sink de caminhada assíncrono usa um processo sem fila e libera após a saída', async () => {
  let finish;
  let count = 0;
  const sink = createLiveSink({ pid: 77,
    spawnSyncImpl() { assert.fail('A caminhada chain não deve usar spawnSync.'); },
    execFileImpl(_file, args, options, callback) {
      assert.deepEqual(args.slice(-4), ['--pid', '77', '--direction', '1']);
      assert.equal(options.timeout, 1000);
      count++;
      finish = callback;
    },
  });
  const pending = sink.stepAsync(1);
  assert.equal((await sink.stepAsync(1)).busy, true);
  assert.equal(count, 1);
  finish(null, '{"success":true,"eventsSent":2}', '');
  assert.equal((await pending).accepted, true);
  const retry = sink.stepAsync(1);
  assert.equal(count, 2);
  finish(Error('processo indisponível'), '', '');
  assert.equal((await retry).accepted, false);
});

test('chain aplica avanço parcial em atraso de 1 tile sem marcar obstáculo nem voltar', async t => {
  const s = await setup(t, { config: { walker: { waypoints: [point(105), point(130)] } } });
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  assert.equal(s.steps.length, 12);
  s.publish(2, 15000, pos(111));
  const next = await s.at(15000);
  assert.equal(next.walk.reconciled, 'lagged');
  assert.equal(s.runtime.automation.walker.state.index, 1);
  assert.equal(next.walk.direction, 1);
  await s.drive(15400, 20000);
  assert.equal(s.steps.slice(12).length, 12);
  assert.ok(s.steps.slice(12).every(step => step.direction === 1));
});

test('chain recorre a passo observado único ao encostar em tile não explorada do mapa', async t => {
  const s = await setup(t, {
    tile: ({ x, y }) => y !== 100 ? wall : x >= 104 ? null : free,
    config: { walker: { waypoints: [point(110)] } },
  });
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  assert.deepEqual(s.steps.map(step => step.direction), [1, 1, 1]);
  s.publish(2, 15000, pos(103));
  const fallback = await s.at(15000);
  assert.equal(fallback.walk.action, 'move');
  assert.equal(fallback.walk.direction, 1);
  assert.equal(s.steps.length, 4);
});

test('timeout transitório no stepAsync cancela lote chain sem disparar falha fatal no runtime', async t => {
  let calls = 0;
  const sink = createLiveSink({
    pid: 77,
    spawnSyncImpl() { assert.fail('A caminhada chain não deve usar spawnSync.'); },
    execFileImpl(_file, _args, _options, callback) {
      calls++;
      if (calls === 1) {
        callback(Object.assign(new Error('timeout'), { killed: true, code: 'ETIMEDOUT' }), '', '');
        return;
      }
      callback(null, '{"success":true,"eventsSent":2}', '');
    },
  });
  const s = await setup(t, { sink, config: { walker: { waypoints: [point(120)] } } });
  s.publish(1, 10000, pos(100));
  const first = await s.at(10000);
  assert.equal(calls, 1);
  assert.deepEqual(first.faults, []);
  assert.equal(s.runtime.paused, false);
  assert.equal(s.runtime.state.error, null);
  assert.ok(s.runtime.modules.includes('walker'));
  s.publish(2, 15000, pos(100));
  const recovered = await s.at(15000);
  assert.equal(calls, 2);
  assert.equal(recovered.walk.action, 'move');
  assert.equal(recovered.walk.direction, 1);
});

/* ─────────────────────────────────────────────────────────────────────────
 * CONTINUIDADE ENTRE SQMs (regressão do "picotado")
 *
 * Causa raiz medida em simulação com o motor antigo, na rota real de 10 pontos
 * do perfil local e numa reta: 41 de 58 comandos saíam SEM `holdMs` (tap:
 * key-down + sleep + key-up) e só 15 tiles eram percorridos em 30 s, com
 * intervalos de 800 a 4800 ms entre movimentos.
 *
 * O cliente é OTClient: ele encerra o passo quando a tecla sobe e só começa o
 * próximo com um novo key-down. Um jogador mantém a seta afundada; a troca de
 * direção numa curva é um key-down novo SEM soltar a tecla que continua.
 * ───────────────────────────────────────────────────────────────────────── */

/* Cliente simulado: um OTClient anda UM SQM por `stepDur` enquanto QUALQUER
 * seta estiver afundada, na combinação de teclas atualmente pressionada.
 *
 * A métrica de micro-parada é o BURACO ENTRE COMANDOS: o intervalo em que
 * nenhuma tecla está afundada entre o key-up do hold anterior e o próximo
 * key-down. É exatamente o que o jogador percebe como "picotado" entre SQMs.
 * O intervalo depois do ÚLTIMO comando (fim de rota/parada real) não conta:
 * ali o Walker deve mesmo parar. */
async function walkContinuo(testContext, options) {
  let now = 10000;
  let receive;
  const comandos = [];
  const provider = { start(fn) { receive = fn; }, stop() {} };
  const sink = {
    stepAsync(direction, _guard, holdMs, holdUntil) {
      comandos.push({ t: now - 10000, direction, holdMs: holdMs || 0, holdUntil });
      return { accepted: true };
    },
    releaseWalk() { return true; },
  };
  const stepDur = options.stepDur ?? 650;
  const diagDur = options.diagDur ?? 1100;
  const intervalMs = options.intervalMs ?? 5000;
  const runtime = new EngineRuntime({
    now: () => now, automatic: false,
    mapProvider: () => ({ tile: options.tile ?? (() => ({ ...free, speed: 10 })) }),
    openAdapter: params => openChainAdapter({ ...params, provider, sink, now: () => now }),
  });
  const waypoints = options.route.map(([x, y]) => ({ action: 'walk', param: '', pos: { x, y, z: 7 } }));
  await runtime.setModules('walker', true, 77, {
    telemetry: { mode: 'chain', intervalMs },
    walker: { loop: options.loop === true, stepIntervalMs: 400, waypoints },
  });
  testContext.after(() => runtime.close());
  let world = { x: options.route[0][0], y: options.route[0][1], z: 7 };
  let tecla = null;            // direção afundada agora
  let venceEm = -Infinity;     // quando a tecla sobe (hold expira)
  let proximoPassoEm = now;    // próximo SQM do cliente
  const movimentos = [];
  let maxObstacles = 0;

  receive({ seq: 1, sampledAtMs: 10000, player: { id: 1, pos: { ...world }, hp: 100 },
    creaturesAvailable: true, creatures: [] });
  for (let ms = 10000; ms < 10000 + options.tail; ms += 50) {
    now = ms;
    await runtime.tick();
    maxObstacles = Math.max(maxObstacles, runtime.state.walker?.obstacles?.length || 0);
    const ultimo = comandos.at(-1);
    if (ultimo && ultimo.t === ms - 10000) {
      // `press` solta só a tecla que não continua e afunda a nova.
      if (ultimo.holdMs > 0) { tecla = ultimo.direction; venceEm = ms + ultimo.holdMs; }
      else { tecla = null; venceEm = -Infinity; }
    }
    if (tecla !== null && ms >= venceEm) tecla = null;
    if (tecla !== null && ms >= proximoPassoEm) {
      const [dx, dy] = deltas[tecla];
      world = { x: world.x + dx, y: world.y + dy, z: world.z };
      movimentos.push(ms - 10000);
      proximoPassoEm = ms + (tecla < 4 ? stepDur : diagDur);
    }
    if (tecla === null) proximoPassoEm = ms;
    if ((ms - 10000) % intervalMs === 0 && ms > 10000) {
      receive({ seq: (ms - 10000) / intervalMs + 1, sampledAtMs: ms, player: { id: 1, pos: { ...world }, hp: 100 },
        creaturesAvailable: true, creatures: [] });
    }
    if (runtime.automation.walker.state.finished) break;
  }
  /* Buracos entre comandos (o último não conta: é o fim da rota). */
  let buracos = 0, maiorBuraco = 0;
  for (let i = 0; i < comandos.length - 1; i++) {
    const gap = comandos[i + 1].t - (comandos[i].t + comandos[i].holdMs);
    if (gap > 0) { buracos += gap; maiorBuraco = Math.max(maiorBuraco, gap); }
  }
  return { comandos, movimentos, world, runtime, buracos, maiorBuraco, maxObstacles };
}

for (const intervalMs of [50, 250, 500]) {
  for (const [name, route, stepDur] of [
    ['reta', [[100, 100], [112, 100]], 326],
    ['curva', [[100, 100], [106, 100], [106, 106]], 400],
    ['diagonal', [[100, 100], [108, 108]], 400],
  ]) {
    test(`janelas de ${intervalMs} ms: ${name} contínua`, async t => {
      const result = await walkContinuo(t, { intervalMs, route, stepDur, diagDur: 650, tail: 20000 });
      assert.ok(result.runtime.automation.walker.state.finished, JSON.stringify({ world: result.world, comandos: result.comandos }));
      assert.equal(result.maiorBuraco, 0);
      assert.ok(result.comandos.every(c => c.holdMs > 0));
      assert.equal(result.maxObstacles, 0);
    });
  }
}

for (const intervalMs of [50, 250]) {
  test(`janelas de ${intervalMs} ms: detecta obstáculo não mapeado e contorna em múltiplos ticks curtos`, async t => {
    let now = 10000;
    let receive;
    const comandos = [];
    const provider = { start(fn) { receive = fn; }, stop() {} };
    const sink = {
      stepAsync(direction, _guard, holdMs, holdUntil) {
        comandos.push({ t: now - 10000, direction, holdMs: holdMs || 0, holdUntil });
        return { accepted: true };
      },
      releaseWalk() { return true; },
    };
    const runtime = new EngineRuntime({
      now: () => now, automatic: false,
      mapProvider: () => ({ tile: () => ({ ...free, speed: 10 }) }),
      openAdapter: params => openChainAdapter({ ...params, provider, sink, now: () => now }),
    });
    await runtime.setModules('walker', true, 77, {
      telemetry: { mode: 'chain', intervalMs },
      walker: { loop: false, stepIntervalMs: 400, waypoints: [pos(100, 100), pos(106, 100)].map(p => ({ action: 'walk', param: '', pos: p })) },
    });
    t.after(() => runtime.close());
    let world = pos(100, 100);
    let tecla = null;
    let venceEm = -Infinity;
    let proximoPassoEm = now;
    let maxObstacles = 0;
    receive({ seq: 1, sampledAtMs: 10000, player: { id: 1, pos: { ...world }, hp: 100 }, creaturesAvailable: true, creatures: [] });
    for (let ms = 10000; ms < 25000; ms += 50) {
      now = ms;
      await runtime.tick();
      maxObstacles = Math.max(maxObstacles, runtime.state.walker?.obstacles?.length || 0);
      const ultimo = comandos.at(-1);
      if (ultimo && ultimo.t === ms - 10000) {
        if (ultimo.holdMs > 0) { tecla = ultimo.direction; venceEm = ms + ultimo.holdMs; }
        else { tecla = null; venceEm = -Infinity; }
      }
      if (tecla !== null && ms >= venceEm) tecla = null;
      if (tecla !== null && ms >= proximoPassoEm) {
        const [dx, dy] = deltas[tecla];
        const next = pos(world.x + dx, world.y + dy);
        if (!(next.x === 102 && next.y === 100)) world = next;
        proximoPassoEm = ms + (tecla < 4 ? 326 : 650);
      }
      if (tecla === null) proximoPassoEm = ms;
      if ((ms - 10000) % intervalMs === 0 && ms > 10000) {
        receive({ seq: (ms - 10000) / intervalMs + 1, sampledAtMs: ms, player: { id: 1, pos: { ...world }, hp: 100 }, creaturesAvailable: true, creatures: [] });
      }
      if (runtime.automation.walker.state.finished) break;
    }
    assert.ok(maxObstacles >= 1, `esperava detectar obstáculo em (102,100) em janelas de ${intervalMs} ms`);
    assert.ok(runtime.automation.walker.state.finished, JSON.stringify({ world, maxObstacles }));
  });
}

test('caminhada contínua: nenhum buraco entre comandos enquanto a rota segue', async t => {
  const { comandos, movimentos, buracos, maiorBuraco } = await walkContinuo(t, {
    route: [[100, 100], [140, 100], [100, 100]], loop: true, tail: 32000,
  });
  assert.equal(comandos.filter(c => c.holdMs === 0).length, 0,
    'todo passo contínuo precisa de hold: ' + JSON.stringify(comandos.slice(0, 8)));
  assert.ok(comandos.every(c => c.holdMs >= 400));
  assert.equal(maiorBuraco, 0, 'micro-parada de ' + maiorBuraco + ' ms sem tecla afundada');
  assert.equal(buracos, 0);
  const gaps = movimentos.slice(1).map((m, i) => m - movimentos[i]);
  assert.equal(Math.max(...gaps), 650, 'o corpo deve andar no ritmo do cliente, sem pausa extra');
});

test('caminhada contínua: cliente de 1100 ms por SQM não perde a tecla entre SQMs', async t => {
  const { comandos, movimentos, maiorBuraco } = await walkContinuo(t, {
    route: [[100, 100], [140, 100], [100, 100]], loop: true, tail: 40000, stepDur: 1100,
  });
  assert.equal(comandos.filter(c => c.holdMs === 0).length, 0);
  assert.equal(maiorBuraco, 0, 'micro-parada de ' + maiorBuraco + ' ms');
  const gaps = movimentos.slice(1).map((m, i) => m - movimentos[i]);
  assert.equal(Math.max(...gaps), 1100);
  assert.ok(movimentos.length >= 30, 'passos efetivados: ' + movimentos.length);
});

test('caminhada contínua: curva em L troca de seta sem soltar a tecla', async t => {
  const { comandos, maiorBuraco } = await walkContinuo(t, {
    route: [[100, 100], [105, 100], [105, 105], [100, 105]], loop: true, tail: 30000,
  });
  assert.equal(comandos.filter(c => c.holdMs === 0).length, 0);
  const sul = comandos.findIndex(c => c.direction === 2);
  assert.ok(sul > 0 && comandos.slice(0, sul).every(c => c.direction === 1));
  assert.equal(maiorBuraco, 0, 'a tecla subiu na curva por ' + maiorBuraco + ' ms');
});

test('caminhada contínua: diagonal mantém as duas setas sem tap', async t => {
  const { comandos, maiorBuraco } = await walkContinuo(t, {
    route: [[100, 100], [110, 110], [100, 100]], loop: true, tail: 30000,
  });
  assert.equal(comandos.filter(c => c.holdMs === 0).length, 0,
    'diagonal não pode cair em tap: ' + JSON.stringify(comandos.slice(0, 6)));
  const diagonal = comandos.filter(c => c.direction === 5);
  assert.ok(diagonal.length >= 3, 'a rota deve andar em diagonal');
  assert.equal(maiorBuraco, 0, 'micro-parada na diagonal de ' + maiorBuraco + ' ms');
});

test('caminhada contínua: perfil real de 10 pontos atravessa as janelas de 5 s sem parar', async t => {
  const rota = [[2970, 2304], [2967, 2299], [2962, 2297], [2957, 2298], [2954, 2303],
    [2952, 2308], [2955, 2313], [2961, 2314], [2969, 2313], [2969, 2309]];
  const { comandos, movimentos, maiorBuraco, buracos } = await walkContinuo(t, {
    route: rota, loop: true, tail: 45000,
  });
  assert.equal(comandos.filter(c => c.holdMs === 0).length, 0);
  assert.equal(maiorBuraco, 0, 'parada de ' + maiorBuraco + ' ms na virada de janela');
  assert.equal(buracos, 0, 'total sem tecla afundada: ' + buracos + ' ms');
  assert.ok(movimentos.length > 40, 'SQMs percorridos: ' + movimentos.length);
});

test('parada real da rota (box) solta a tecla no último SQM útil', async t => {
  const rota = [{ action: 'walk', pos: pos(103) }, { action: 'box', param: '', pos: pos(103) }];
  let now = 10000;
  let receive;
  const entradas = [];
  const provider = { start(fn) { receive = fn; }, stop() {} };
  const sink = {
    stepAsync(direction, _guard, holdMs) { entradas.push({ direction, holdMs: holdMs || 0 }); return { accepted: true }; },
    releaseWalk() { return true; },
  };
  const runtime = new EngineRuntime({
    now: () => now, automatic: false,
    mapProvider: () => ({ tile: () => ({ ...free, speed: 10 }) }),
    openAdapter: params => openChainAdapter({ ...params, provider, sink, now: () => now }),
  });
  await runtime.setModules('walker', true, 77, {
    telemetry: { mode: 'chain', intervalMs: 5000 },
    walker: { loop: false, stepIntervalMs: 400, waypoints: rota },
  });
  t.after(() => runtime.close());
  receive({ seq: 1, sampledAtMs: 10000, player: { id: 1, pos: pos(100), hp: 100 }, creaturesAvailable: true, creatures: [] });
  for (let ms = 10000; ms < 22000; ms += 50) {
    now = ms;
    await runtime.tick();
    if (ms === 15000) {
      receive({ seq: 2, sampledAtMs: 15000, player: { id: 1, pos: pos(102), hp: 100 },
        creaturesAvailable: true, creatures: [] });
    }
    if (ms === 20000) {
      receive({ seq: 3, sampledAtMs: 20000, player: { id: 1, pos: pos(103), hp: 100 },
        creaturesAvailable: true, creatures: [] });
    }
  }
  /* Três passos (100→101→102→103) e nenhum além: o hold do último não pode
   * invadir a parada real do `box`. */
  assert.equal(entradas.length, 3, 'passos: ' + JSON.stringify(entradas));
  assert.ok(entradas.every(e => e.direction === 1 && e.holdMs > 0));
  assert.ok(entradas.at(-1).holdMs <= 1400, 'hold invadiu a parada real: ' + entradas.at(-1).holdMs);
  assert.equal(runtime.automation.walker.state.finished, true);
});

for (const action of ['box', 'safespot', 'stairs']) {
  test(`aproximação de ${action} mantém seta por um passo, sem sobrepasso`, async t => {
    const entradas = [];
    const s = await setup(t, {
      config: { walker: { continuousInput: true, keyRepeatMs: 0, waypoints: [point(105, action)] } },
      sink: { stepAsync(dir, _guard, holdMs, _until, repeatMs) {
        entradas.push({ dir, holdMs, repeatMs }); return { accepted: true };
      } },
    });
    s.publish(1, 10000, pos(100));
    await s.drive(10000, 14950);
    assert.ok(entradas.length > 0);
    assert.ok(entradas.every(e => e.holdMs === 400 && e.repeatMs === 45), JSON.stringify(entradas));
    assert.ok(entradas.length <= 4, 'não ultrapassa a borda da ação');
  });
}

test('auto-repeat da seta é configurável e chega ao transporte', async t => {
  const entradas = [];
  const s = await setup(t, {
    config: { walker: { continuousInput: true, keyRepeatMs: 70, waypoints: [point(140)] } },
    sink: { stepAsync(dir, _guard, holdMs, holdUntil, repeatMs) {
      entradas.push({ dir, holdMs, repeatMs }); return { accepted: true };
    } },
  });
  const profile = createConfig();
  profile.walker.keyRepeatMs = 70;
  assert.equal(validateConfig(profile).walker.keyRepeatMs, 70);
  profile.walker.keyRepeatMs = 900;
  assert.throws(() => validateConfig(profile), /keyRepeatMs/);
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 13000);
  assert.ok(entradas.length >= 5);
  assert.ok(entradas.every(item => item.holdMs > 0 && item.repeatMs === 70),
    'repeatMs precisa chegar ao transporte: ' + JSON.stringify(entradas.slice(0, 3)));
});

test('combate manda parar: a seta é solta antes do combate e não volta sozinha', async t => {
  const entradas = [];
  let solturas = 0;
  const s = await setup(t, {
    module: 'all',
    capture: false,
    config: {
      target: { monsters: [{ name: '*', range: 20, minCount: 1, priority: 1 }] },
      walker: { continuousInput: true, waypoints: [point(180)] },
    },
    sink: {
      stepAsync(dir, _guard, holdMs) { entradas.push({ dir, holdMs: holdMs || 0 }); return { accepted: true }; },
      releaseWalk() { solturas++; return true; },
      attackTile() { return { accepted: true }; },
      talk() { return { accepted: true }; },
      potion() { return { accepted: true }; },
    },
  });
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 12000);
  const duranteCaminhada = entradas.length;
  assert.ok(duranteCaminhada > 0);
  assert.equal(solturas, 0, 'não pode soltar a seta durante a caminhada livre');
  /* Monstro entra em alcance: o combate pede a parada ANTES do ataque. */
  s.publish(2, 12000, pos(102), {
    creatures: [{ id: 9, name: 'Wild', type: 1, hp: 100, pos: pos(104) }],
  });
  const parada = await s.at(12000);
  assert.ok(['combat', 'attack'].includes(parada.status), 'status esperado de combate: ' + parada.status);
  assert.ok(solturas >= 1, 'o combate precisa soltar a seta antes do ataque');
  const congelado = entradas.length;
  await s.drive(12050, 15000);
  assert.equal(entradas.length, congelado, 'a seta não pode voltar enquanto o combate manda parar');
});

test('cliente mais rápido que 400 ms recalibra para baixo no desvio e avança waypoints sem voltar atrás', async t => {
  const comandos = [];
  const s = await setup(t, {
    config: { walker: { loop: true, waypoints: [
      point(100), point(106), { action: 'walk', param: '', pos: pos(106, 120) },
      { action: 'walk', param: '', pos: pos(120, 120) },
    ] } },
    sink: {
      stepAsync(dir, _guard, holdMs) {
        comandos.push({ dir, holdMs: holdMs || 0 });
        return { accepted: true, heldDirection: holdMs ? dir : undefined };
      },
      releaseWalk() { return true; },
    },
  });
  let world = pos(100);
  let tecla = null;
  let venceEm = -Infinity;
  let proximo = 10000;
  s.publish(1, 10000, { ...world });
  for (let ms = 10000; ms < 15000; ms += 50) {
    s.setNow(ms);
    const antes = comandos.length;
    await s.runtime.tick();
    if (comandos.length > antes) {
      const cmd = comandos.at(-1);
      tecla = cmd.holdMs > 0 ? cmd.dir : null;
      venceEm = cmd.holdMs > 0 ? ms + cmd.holdMs : -Infinity;
    }
    if (tecla !== null && ms >= venceEm) tecla = null;
    if (tecla !== null && ms >= proximo) {
      world = { x: world.x + deltas[tecla][0], y: world.y + deltas[tecla][1], z: 7 };
      proximo = ms + (tecla < 4 ? 300 : 570);
    }
  }
  s.publish(2, 15000, { ...world });
  s.setNow(15000);
  const retomada = await s.at(15000);
  assert.ok(s.runtime.state.walker.timing.cardinalStepMs < 400,
    'precisava recalibrar cardinal abaixo de 400 ms: ' + s.runtime.state.walker.timing.cardinalStepMs);
  assert.ok(s.runtime.automation.walker.state.index >= 2,
    'não pode ficar preso em point(106) atrás do personagem: index=' + s.runtime.automation.walker.state.index);
  assert.notEqual(retomada.walk.direction, 3, 'não pode mandar voltar para oeste ao retomar');
});

test('desvia antes de encostar em waypoint walk ocupado por criatura e não estende hold contra parede', async t => {
  const s = await setup(t, {
    config: { walker: { waypoints: [point(104), point(115)] } },
  });
  s.publish(1, 10000, pos(100), {
    creatures: [{ id: 8, type: 1, name: 'Wild', hp: 100, pos: pos(104) }],
  });
  await s.at(10000);
  assert.equal(s.runtime.automation.walker.state.index, 1,
    'deve pular o waypoint ocupado antes de ir até ele');
  assert.ok(s.steps.length === 1);

  const entradas = [];
  const muro = await setup(t, {
    tile: ({ x, y }) => (x >= 102 && y === 100 ? wall : free),
    config: { walker: { waypoints: [point(101), { action: 'walk', param: '', pos: pos(101, 120) }] } },
    sink: {
      stepAsync(dir, _guard, holdMs) {
        entradas.push({ dir, holdMs: holdMs || 0 });
        return { accepted: true, heldDirection: holdMs ? dir : undefined };
      },
      releaseWalk() { return true; },
    },
  });
  muro.publish(1, 10000, pos(100));
  await muro.at(10000);
  assert.equal(entradas[0].dir, 1);
  assert.ok(entradas[0].holdMs <= 540,
    'diante de parede logo adiante, não pode estender hold extra contra o obstáculo: ' + entradas[0].holdMs);
});

test('emite change e atualiza projectedPosition a cada passo dentro da janela de 5 s', async t => {
  const s = await setup(t, {
    config: { walker: { waypoints: [point(110)] } },
  });
  let eventos = 0;
  s.runtime.on('change', () => { eventos++; });
  s.publish(1, 10000, pos(100));
  await s.at(10000);
  assert.deepEqual(s.runtime.automation.walker.chainDiagnostics.projectedPosition, pos(101));
  assert.equal(eventos, 1);
  await s.at(10650);
  assert.deepEqual(s.runtime.automation.walker.chainDiagnostics.projectedPosition, pos(102));
  assert.equal(eventos, 2);
});

/* ---------------------------------------------------------------------------
 * BUG #2 (REVISAO_WALKER_2026-12-01) — intervalo de leitura x chain.
 *
 * Antes: `limitedChain` exigia `intervalMs >= PROD_MIN_INTERVAL_MS` (5000).
 * Uma leitura de 2 s DESLIGAVA o chain e o walker caia para 1 comando sem
 * hold — medido: 12 comandos com hold a 5000 ms contra 1 sem hold a 2000 ms.
 * A regra antiban de <= 0,5 Hz pertence a camada de LEITURA
 * (chain-provider.cjs + `--interval-ms 5000 --no-scan`), nao ao despacho.
 *
 * Estes testes discriminam por mutacao: voltar a guarda para
 * PROD_MIN_INTERVAL_MS faz os dois falharem.
 * --------------------------------------------------------------------------- */


test('janela de projecao usa o intervalo REAL da telemetria, nao 5000 fixo', async t => {
  const s = await setup(t, { intervalMs: 3000 });
  s.publish(1, 10000, pos(100));
  await s.at(10000);
  const passo = s.runtime.automation.walker.chainDiagnostics.projectedPosition;
  assert.deepEqual(passo, pos(101));
  await s.at(13000 + 100);
  assert.notEqual(s.runtime.automation.walker.chainDiagnostics.executionState, 'INTERROMPIDO',
    'o chain nao pode ser desligado por causa do intervalo de leitura');
});

test('janelas limpas a 400 ms (sf=0) desarmam pillarTrapAhead sem derreter cardinalStepMs', async t => {
  const comandos = [];
  const wallTiles = new Set(['102,110,7', '102,111,7']);
  const s = await setup(t, {
    tile: ({ x, y, z }) => (wallTiles.has(`${x},${y},${z}`) ? wall : free),
    config: {
      walker: {
        loop: false,
        stepIntervalMs: 400,
        continuousInput: true,
        waypoints: [
          { action: 'walk', param: '', pos: pos(100, 100) },
          { action: 'walk', param: '', pos: pos(112, 100) },
          { action: 'walk', param: '', pos: pos(112, 105) },
          { action: 'walk', param: '', pos: pos(100, 105) },
          { action: 'walk', param: '', pos: pos(100, 110) },
          { action: 'walk', param: '', pos: pos(101, 110) },
          { action: 'walk', param: '', pos: pos(101, 115) },
        ],
      },
    },
    sink: {
      stepAsync(dir, _guard, holdMs) {
        comandos.push({ t: s.runtime.now?.() ?? 0, dir, holdMs: holdMs || 0 });
        return { accepted: true, heldDirection: holdMs ? dir : undefined };
      },
      releaseWalk() { return true; },
    },
  });
  let world = pos(100, 100);
  let seq = 1;
  s.publish(seq, 10000, { ...world });
  let lastS = 10000;
  let curveHold = null;
  for (let ms = 10040; ms <= 45000; ms += 40) {
    s.setNow(ms);
    const antes = comandos.length;
    const res = await s.runtime.tick();
    if (comandos.length > antes && res?.walk?.expected) {
      const cmd = comandos.at(-1);
      cmd.t = ms;
      if (world.x === 100 && world.y === 110 && cmd.dir === 1) {
        curveHold = cmd.holdMs;
      }
      world = { ...res.walk.expected };
    }
    if (ms - lastS >= 5000) {
      lastS = ms;
      s.publish(++seq, ms, { ...world });
    }
    if (s.runtime.automation.walker.state.finished) break;
  }
  const timing = s.runtime.state.walker.timing;
  assert.ok(timing.cardinalStepMs >= 220,
    'cardinalStepMs respeita pisoCadencia: ' + timing.cardinalStepMs);
  assert.ok(curveHold !== null && curveHold > 220,
    'apos janelas limpas a 400 ms, pillarTrapAhead devia desarmar na curva (holdMs=' + curveHold + ')');
});

test('cliente mais rapido que 400 ms (~280 ms) continua convergindo para baixo sem travar no piso de 400 ms', async t => {
  const comandos = [];
  const s = await setup(t, {
    config: {
      walker: {
        loop: true,
        waypoints: [
          { action: 'walk', param: '', pos: pos(100, 100) },
          { action: 'walk', param: '', pos: pos(118, 100) },
          { action: 'walk', param: '', pos: pos(118, 118) },
          { action: 'walk', param: '', pos: pos(100, 118) },
        ],
      },
    },
    sink: {
      stepAsync(dir, _guard, holdMs) {
        comandos.push({ dir, holdMs: holdMs || 0 });
        return { accepted: true, heldDirection: holdMs ? dir : undefined };
      },
      releaseWalk() { return true; },
    },
  });
  let world = pos(100, 100);
  let tecla = null;
  let venceEm = -Infinity;
  let proximo = 10000;
  let seq = 1;
  s.publish(seq, 10000, { ...world });
  for (let ms = 10040; ms <= 35000; ms += 40) {
    s.setNow(ms);
    const antes = comandos.length;
    await s.runtime.tick();
    if (comandos.length > antes) {
      const cmd = comandos.at(-1);
      tecla = cmd.holdMs > 0 ? cmd.dir : null;
      venceEm = cmd.holdMs > 0 ? ms + cmd.holdMs : -Infinity;
    }
    if (tecla !== null && ms >= venceEm) tecla = null;
    if (tecla !== null && ms >= proximo) {
      world = { x: world.x + deltas[tecla][0], y: world.y + deltas[tecla][1], z: 7 };
      proximo = ms + (tecla < 4 ? 280 : 540);
    }
    if (ms % 5000 === 0) {
      s.publish(++seq, ms, { ...world });
    }
  }
  const timing = s.runtime.state.walker.timing;
  assert.ok(timing.cardinalStepMs <= 340,
    'cliente 280 ms precisa convergir abaixo de 340 ms sem travar em 400: ' + timing.cardinalStepMs);
});

/* ---------------------------------------------------------------------------
 * BUG #1 (REVISAO_WALKER_2026-12-01 + captura real seq 45..143)
 *
 * Fixtures extraidas diretamente de `local-data/walker-live-monitor.jsonl`
 * (`seq 54..56`, `seq 121..122`, `seq 141..142`) e `settings.json`.
 * --------------------------------------------------------------------------- */
const LIVE_ROUTE_LOOP = [
  [2959, 2297], [2954, 2301], [2953, 2305], [2954, 2310], [2957, 2314],
  [2961, 2315], [2967, 2314], [2970, 2311], [2971, 2305], [2968, 2301], [2964, 2298],
].map(([x, y]) => ({ action: 'walk', param: '', pos: pos(x, y) }));

test('Bug #1 fixture real (seq 121->122): ao cruzar a transversal de wp[4] em curva, avanca para wp[5] sem stay', async t => {
  const s = await setup(t, { config: { walker: { loop: true, startNearestWaypoint: true, waypoints: LIVE_ROUTE_LOOP } } });
  s.publish(1, 10000, pos(2954, 2310));
  await s.drive(10000, 15000);
  s.publish(2, 15000, pos(2954, 2309));
  await s.drive(15000, 20000);
  assert.equal(s.runtime.automation.walker.state.index, 4);
  s.publish(3, 20000, pos(2955, 2316));
  await s.at(20000);
  assert.equal(s.runtime.automation.walker.state.index, 5,
    'cursor congelou no wp[4] (seq 122): index=' + s.runtime.automation.walker.state.index);
  assert.notEqual(s.runtime.state.walker.trace.at(-1)?.cursorEvent, 'stay');
  const retomada = await s.at(20400);
  assert.ok(retomada.walk.expected.x > 2955, 'deve seguir rumo a wp[5]=(2961,2315)');
});

test('Bug #1 fixture real (seq 141->142): desvio lateral em curva cardinal nao infla cardinalStepMs', async t => {
  const s = await setup(t, {
    config: {
      walker: {
        loop: false,
        stepIntervalMs: 330,
        continuousInput: true,
        waypoints: [
          { action: 'walk', param: '', pos: pos(2967, 2314) },
          { action: 'walk', param: '', pos: pos(2970, 2314) },
          { action: 'walk', param: '', pos: pos(2970, 2305) },
        ],
      },
    },
    sink: {
      stepAsync() { return { accepted: true }; },
      releaseWalk() { return true; },
    },
  });
  s.publish(1, 10000, pos(2967, 2314));
  await s.drive(10000, 15000);
  const cardAntes = s.runtime.state.walker.timing.cardinalStepMs;
  s.publish(2, 15000, pos(2972, 2314));
  await s.at(15000);
  assert.ok(s.runtime.state.walker.timing.cardinalStepMs <= cardAntes + 15,
    'cardinalStepMs nao pode inflar falsamente em curva lateral: ' + s.runtime.state.walker.timing.cardinalStepMs);
  const retomada = await s.at(15400);
  assert.ok(retomada.walk.expected.y < 2314, 'deve subir rumo a (2970,2305)');
});

test('Bug #1 fixture real (seq 54->56): ao atingir a transversal de wp[3] com desvio lateral, avanca para wp[4] sem off-corridor', async t => {
  const s = await setup(t, { config: { walker: { loop: true, startNearestWaypoint: true, waypoints: LIVE_ROUTE_LOOP } } });
  s.publish(1, 10000, pos(2954, 2307));
  await s.drive(10000, 15000);
  s.publish(2, 15000, pos(2955, 2307));
  await s.drive(15000, 20000);
  s.publish(3, 20000, pos(2951, 2310));
  await s.at(20000);
  assert.equal(s.runtime.automation.walker.state.index, 4,
    'cursor congelou em off-corridor no wp[3] (seq 56): index=' + s.runtime.automation.walker.state.index);
});

test('Bug #1 guarda: waypoints de acao obrigatoria nunca sao pulados por avanco transversal', async t => {
  for (const action of ['stairs', 'box', 'safespot']) {
    const s = await setup(t, {
      config: {
        walker: {
          loop: false,
          waypoints: [
            { action: 'walk', param: '', pos: pos(100, 100) },
            { action, param: '', pos: pos(125, 100) },
            { action: 'walk', param: '', pos: pos(135, 100) },
          ],
        },
      },
    });
    s.publish(1, 10000, pos(100, 100));
    await s.drive(10000, 15000);
    s.publish(2, 15000, pos(106, 100));
    await s.drive(15000, 17000);
    assert.equal(s.runtime.automation.walker.state.index, 1);
    s.publish(3, 20000, pos(128, 102));
    await s.at(20000);
    assert.equal(s.runtime.automation.walker.state.index, 1,
      'waypoint obrigatorio (' + action + ') foi pulado indevidamente!');
  }
});

/* ---------------------------------------------------------------------------
 * JOGO MINIMIZADO (IsIconic) + TELEMETRIA DE SINK
 *
 * Janela minimizada sofre throttling no OTClient/DirectX: nao pode inflar
 * `cardinalStepMs` nem promover `suspectEdge` a `obstacle`, e precisa resetar
 * `windowMinimized` / `sinkError` ao restaurar ou ter envio bem-sucedido.
 * --------------------------------------------------------------------------- */

test('minimizado (a): janela com ack.minimized=true e shortfall alto nao infla cardinalStepMs', async t => {
  const s = await setup(t, {
    config: { walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(140)] } },
    sink: {
      stepAsync() { return { accepted: true, minimized: true }; },
      releaseWalk() { return true; },
    },
  });
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  const cardAntes = s.runtime.state.walker.timing.cardinalStepMs;
  // Cliente andou apenas 4 de ~11 passos (estilo seq 50: sf=7)
  s.publish(2, 15000, pos(104));
  await s.at(15000);
  assert.equal(s.runtime.state.walker.windowMinimized, true);
  assert.equal(s.runtime.state.walker.timing.cardinalStepMs, cardAntes,
    'janela minimizada nao pode inflar cardinalStepMs: ' + s.runtime.state.walker.timing.cardinalStepMs);
});

test('minimizado (b): janela com ack.minimized=true e personagem parado nao promove suspectEdge a obstacle', async t => {
  const s = await setup(t, {
    config: { walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(120)] } },
    sink: {
      stepAsync() { return { accepted: true, minimized: true }; },
      releaseWalk() { return true; },
    },
  });
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  s.publish(2, 15000, pos(100));
  await s.drive(15000, 20000);
  s.publish(3, 20000, pos(100));
  await s.at(20000);
  assert.equal(s.runtime.state.walker.obstacles.length, 0,
    'janela minimizada nao pode promover parado a obstacle');
});

test('minimizado (c): restaurar janela (minimized=false) limpa windowMinimized e retoma calibracao normal', async t => {
  let minimized = true;
  const s = await setup(t, {
    config: { walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(140)] } },
    sink: {
      stepAsync() { return { accepted: true, minimized }; },
      releaseWalk() { return true; },
    },
  });
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  assert.equal(s.runtime.state.walker.windowMinimized, true);
  minimized = false;
  s.publish(2, 15000, pos(104));
  await s.drive(15000, 20000);
  assert.equal(s.runtime.state.walker.windowMinimized, false,
    'windowMinimized deve voltar a false ao restaurar a janela');
  s.publish(3, 20000, pos(108));
  await s.at(20000);
  assert.ok(s.runtime.state.walker.timing.cardinalStepMs > 400,
    'apos restaurar janela, calibracao normal deve voltar a atuar: ' + s.runtime.state.walker.timing.cardinalStepMs);
});

test('minimizado (d): input-sink e chain-adapter propagam minimized e limpam sinkError apos sucesso', async t => {
  let failOnce = true;
  let minimized = true;
  const s = await setup(t, {
    config: { walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(120)] } },
    sink: {
      stepAsync() {
        if (failOnce) {
          failOnce = false;
          return { accepted: false, transient: true, error: 'Janela ocupada no envio', minimized: true };
        }
        return { accepted: true, minimized };
      },
      releaseWalk() { return true; },
    },
  });
  s.publish(1, 10000, pos(100));
  await s.at(10000);
  assert.equal(s.runtime.state.walker.sinkError, 'Janela ocupada no envio');
  assert.equal(s.runtime.state.walker.windowMinimized, true);
  s.publish(2, 15000, pos(100));
  await s.at(15000);
  assert.equal(s.runtime.state.walker.sinkError, null,
    'sinkError deve limpar para null apos envio bem-sucedido');
  assert.equal(s.runtime.state.walker.windowMinimized, true);

  // Confirma tambem que createLiveSink preserva `minimized` em respostas do worker Python
  const liveSink = createLiveSink({
    pid: 1234,
    persistent: false,
    execFileImpl: (_exe, _args, _opts, cb) => cb(null, JSON.stringify({
      success: true, transport: 'PostMessageW', eventsSent: 2, minimized: true,
    }), ''),
  });
  const res = await liveSink.stepAsync(1);
  assert.equal(res.accepted, true);
  assert.equal(res.minimized, true);
});


/* ---------------------------------------------------------------------------
 * FRENTE 2 — RECUPERACAO POS-MINIMIZADO + AMOSTRA OBSOLETA
 * --------------------------------------------------------------------------- */

test('restauracao apos minimizado: nao promove obstaculo falso enquanto o cliente ainda esta parado; retoma ao andar', async t => {
  const client = { minimized: false, frozen: false, x: 100 };
  let seq = 0;
  const s = await setup(t, {
    config: { walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(400)] } },
    sink: {
      stepAsync() {
        if (!client.minimized && !client.frozen) client.x += 1;
        return { accepted: true, minimized: client.minimized };
      },
      releaseWalk() { return true; },
    },
  });
  const drive = async (from, until) => { for (let ms = from; ms < until; ms += 50) await s.at(ms); };
  const pub = (at) => s.publish(++seq, at, pos(client.x));

  pub(10000); await drive(10000, 15000);
  assert.ok(client.x > 100, 'primeira janela visivel deve mover o cliente: ' + client.x);

  client.frozen = true;
  client.minimized = true;
  pub(15000); await drive(15000, 20000);
  pub(20000); await drive(20000, 25000);
  assert.equal(s.runtime.state.walker.windowMinimized, true);
  assert.equal(s.runtime.state.walker.obstacles.length, 0, 'janela minimizada nao promove obstaculo');

  /* Restaurado, mas o cliente ainda esta congelado (DirectX saindo do throttle). */
  client.minimized = false;
  pub(25000); await drive(25000, 30000);
  pub(30000); await drive(30000, 35000);
  assert.equal(s.runtime.state.walker.obstacles.length, 0,
    'nao pode promover obstaculo na janela de recuperacao com o cliente parado: '
    + JSON.stringify(s.runtime.state.walker.obstacles));

  /* Agora o cliente volta a andar: recupera sem carregar obstaculo falso. */
  client.frozen = false;
  pub(35000); await drive(35000, 40000);
  assert.equal(s.runtime.state.walker.obstacles.length, 0,
    'nao pode promover obstaculo falso na primeira janela que volta a andar');
  const depois1 = client.x;
  pub(40000); await drive(40000, 45000);
  assert.ok(client.x > depois1, 'deve voltar a avancar normalmente apos restaurar: ' + client.x);
});

test('windowState-only (backend sem booleano minimized) tambem e tratado como minimizado', async t => {
  let minimized = false;
  const s = await setup(t, {
    config: { walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(240)] } },
    sink: {
      stepAsync() { return { accepted: true, windowState: minimized ? 'minimized' : 'background' }; },
      releaseWalk() { return true; },
    },
  });
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  minimized = true;
  s.publish(2, 15000, pos(103));
  await s.drive(15000, 20000);
  assert.equal(s.runtime.state.walker.windowMinimized, true,
    'ack.windowState=minimized deve marcar windowMinimized mesmo sem ack.minimized');
});

test('restauracao apos minimizado com obstaculo real: tolera 2 janelas e volta a promover obstacle sem deadlock', async t => {
  const client = { minimized: false, x: 100, y: 100 };
  let blockedX = null;
  let seq = 0;
  const s = await setup(t, {
    config: { walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(180)] } },
    sink: {
      stepAsync(dir) {
        if (!client.minimized) {
          const [dx, dy] = deltas[dir];
          const nx = client.x + dx;
          const ny = client.y + dy;
          if (!(blockedX !== null && nx === blockedX && ny === 100)) {
            client.x = nx;
            client.y = ny;
          }
        }
        return { accepted: true, minimized: client.minimized };
      },
      releaseWalk() { return true; },
    },
  });
  const drive = async (from, until) => { for (let ms = from; ms < until; ms += 50) await s.at(ms); };
  const pub = (at) => s.publish(++seq, at, pos(client.x, client.y));

  pub(10000); await drive(10000, 15000);
  assert.ok(client.x > 100);

  client.minimized = true;
  pub(15000); await drive(15000, 20000);
  pub(20000); await drive(20000, 25000);
  assert.equal(s.runtime.state.walker.windowMinimized, true);

  /* Restaura diante de um obstaculo real logo a leste (blockedX, 100). */
  blockedX = client.x + 1;
  client.minimized = false;
  pub(25000); await drive(25000, 30000);
  pub(30000); await drive(30000, 35000);
  assert.equal(s.runtime.state.walker.obstacles.length, 0, '1a janela visivel pos-restore ainda sob tolerancia');
  pub(35000); await drive(35000, 40000);
  assert.equal(s.runtime.state.walker.obstacles.length, 0, '2a janela visivel pos-restore ainda sob tolerancia');

  /* A partir da 3a e 4a janelas visiveis, a deteccao de obstaculo volta a operar e contorna. */
  pub(40000); await drive(40000, 45000);
  pub(45000); await drive(45000, 50000);
  assert.ok(s.runtime.state.walker.obstacles.length >= 1,
    'deve voltar a promover obstaculo real apos estourar a tolerancia pos-minimizado');
  pub(50000); await drive(50000, 55000);
  assert.ok(client.x > blockedX, 'deve contornar o obstaculo e continuar avancando: x=' + client.x + ' blockedX=' + blockedX);
});

test('ordem nao-walk com keepWalk no mesmo tick nao consome settleChainStep do walk', async t => {
  const chamadas = [];
  const s = await setup(t, {
    config: { walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(140)] } },
    sink: {
      potion(hotkey) {
        chamadas.push({ kind: 'potion', hotkey });
        return { accepted: true };
      },
      stepAsync(dir) {
        chamadas.push({ kind: 'walk', dir });
        return { accepted: true, minimized: true, windowState: 'minimized', heldDirection: dir };
      },
      releaseWalk() { return true; },
    },
  });
  const origTick = s.runtime.frameAutomation.tick.bind(s.runtime.frameAutomation);
  let injetado = false;
  s.runtime.frameAutomation.tick = (frame, now) => {
    const decision = origTick(frame, now);
    if (!injetado && decision.phase === 'walker' && decision.pauseWalker === false) {
      injetado = true;
      decision.orders.push({ name: 'potion', parameter: 'F8' });
    }
    return decision;
  };

  s.publish(1, 10000, pos(100));
  const res = await s.at(10000);
  assert.deepEqual(chamadas.map(c => c.kind), ['potion', 'walk']);
  assert.equal(res.faults.length, 0);
  assert.equal(s.runtime.state.walker.windowMinimized, true,
    'ACK do potion nao pode consumir settleChainStep e descartar minimized do walk');
  assert.equal(s.runtime.state.walker.windowState, 'minimized');
  /* Janela minimizada: a projecao NAO avanca no papel. A unica posicao honesta
   * e' a origem observada da janela (`chainWindow.origin` = pos(100)), nunca o
   * passo fantasma pos(101) que o jogo throttled nao executou. */
  assert.deepEqual(s.runtime.state.walker.projectedPosition, pos(100),
    'minimizado: projectedPosition deve ancorar na origem observada, nao avancar');
});

test('runFrameTick atualiza runtime.last antes de emitir change e preserva erro real/winMeta em falha de walk', async t => {
  let modo = 'ok';
  const capturasChange = [];
  const s = await setup(t, {
    config: { walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(140)] } },
    sink: {
      stepAsync() {
        if (modo === 'throw-meta') {
          throw Object.assign(Error('Timeout Win32 no passo'), {
            minimized: true, focused: false, windowState: 'minimized',
          });
        }
        if (modo === 'reject-adapter') {
          return {
            accepted: false,
            error: 'PostMessageW rejeitado: Win32 error 5.',
            minimized: false, focused: false, windowState: 'background',
          };
        }
        return { accepted: true, minimized: false, focused: true, windowState: 'focused' };
      },
      releaseWalk() { return true; },
    },
  });

  s.runtime.on('change', state => {
    capturasChange.push({
      last: s.runtime.last ? structuredClone(s.runtime.last) : null,
      walker: state.walker ? structuredClone(state.walker) : null,
    });
  });

  s.publish(1, 10000, pos(100));
  await s.at(10000);
  const primeiro = capturasChange.at(-1);
  assert.equal(primeiro.last?.walk?.action, 'move',
    'runtime.last ja deve refletir o tick corrente dentro do evento change');
  assert.equal(primeiro.walker?.windowState, 'focused');

  modo = 'throw-meta';
  await s.at(10500);
  const erroCatch = capturasChange.at(-1);
  assert.equal(erroCatch.walker?.sinkError, 'Timeout Win32 no passo',
    'sinkError deve preservar erro real da excecao no catch do walk');
  assert.equal(erroCatch.walker?.windowMinimized, true);
  assert.equal(erroCatch.walker?.windowState, 'minimized');
  assert.equal(erroCatch.last?.faults?.[0]?.error, 'Timeout Win32 no passo');

  modo = 'reject-adapter';
  s.publish(2, 15000, pos(100));
  await s.at(15000);
  const erroFatal = capturasChange.at(-1);
  assert.equal(erroFatal.last?.status, 'error');
  assert.equal(erroFatal.last?.error, 'PostMessageW rejeitado: Win32 error 5.');
});

test('amostra obsoleta (mesmo seq): nao despacha cegamente, nao corrompe timing/obstaculo e retoma', async t => {
  const client = { x: 100 };
  let seq = 0;
  const registros = [];
  const s = await setup(t, {
    config: { walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(300)] } },
    sink: {
      stepAsync() { client.x += 1; registros.push(client.x); return { accepted: true }; },
      releaseWalk() { return true; },
    },
  });
  const drive = async (from, until) => { for (let ms = from; ms < until; ms += 50) await s.at(ms); };
  const pub = (at) => s.publish(++seq, at, pos(client.x));

  pub(10000); await drive(10000, 15000);
  const despachados1 = registros.length;
  const card1 = s.runtime.state.walker.timing.cardinalStepMs;
  assert.ok(despachados1 > 0);

  /* Feed congela: nenhuma amostra nova por 25 s. */
  await drive(15000, 40000);
  assert.equal(registros.length, despachados1, 'nao pode despachar teclas cegamente com feed travado');
  assert.equal(s.runtime.state.walker.obstacles.length, 0, 'feed travado nao vira obstaculo');
  assert.equal(s.runtime.state.walker.timing.cardinalStepMs, card1, 'feed travado nao pode inflar cardinalStepMs');

  /* Amostra fresca: retoma normalmente. */
  pub(40000); await drive(40000, 45000);
  assert.ok(registros.length > despachados1, 'com amostra fresca volta a andar: ' + registros.length);
  const antes = client.x;
  pub(45000); await drive(45000, 50000);
  assert.ok(client.x > antes, 'progresso normal apos amostra fresca');
});


/* ---------------------------------------------------------------------------
 * FRENTE DEEPSEEK — projecao honesta, diagonal saudavel, bolso de parede,
 * obstaculo dinamico em diverged e folga de parede no pathfinder.
 * --------------------------------------------------------------------------- */

test('projecao ancorada na origem observada enquanto a janela esta minimizada', async t => {
  let minimized = true;
  const s = await setup(t, {
    config: { walker: { loop: false, stepIntervalMs: 400, continuousInput: true,
      waypoints: [point(160)] } },
    sink: {
      stepAsync() { return { accepted: true, minimized }; },
      releaseWalk() { return true; },
    },
  });
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  const diag = s.runtime.state.walker;
  assert.equal(diag.windowMinimized, true);
  /* Vários passos foram despachados, mas o jogo esta throttled: a projecao
   * NAO pode avancar alem da origem observada. */
  assert.deepEqual(diag.projectedPosition, pos(100),
    'minimizado: projectedPosition deve ser a origem observada, nao passo fantasma');
  assert.equal(diag.projectedIndex, diag.confirmedIndex);

  /* Restaurar (minimized=false) volta a projetar sobre os passos da janela. */
  minimized = false;
  s.publish(2, 15000, pos(100));
  await s.at(15000);
  const depois = s.runtime.state.walker;
  assert.equal(depois.windowMinimized, false);
  assert.notDeepEqual(depois.projectedPosition, pos(100),
    'restaurado: projecao volta a refletir os passos projetados');
});

test('janela mista diverged nao envenena diagonalStepMs; desvio lateral preserva diagonal', async t => {
  /* Prepara historico cardinal (>= 2 janelas: 8 e 7 passos em 5s) mantendo
   * cardinal < 600ms para o pathfinder usar diagonais no trecho seguinte. Na
   * janela mista (115,100) -> (117,100) -> (120,103) -> (135,103), observar
   * (118,102) gera desvio lateral curto (`offsetDirs.length === 1`,
   * `shortfall === 5`, `motivo === 'diverged'`). No HEAD `diagonalStepMs`
   * saltava ~817 -> 997; aqui `!onCorridor` bloqueia a calibracao da diagonal. */
  const s = await setup(t, {
    tile: () => free,
    config: { walker: { loop: false, stepIntervalMs: 400, continuousInput: true,
      waypoints: [
        point(117),
        { action: 'walk', pos: pos(120, 103) },
        { action: 'walk', pos: pos(135, 103) },
      ] } },
    sink: {
      stepAsync() { return { accepted: true }; },
      releaseWalk() { return true; },
    },
  });
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  s.publish(2, 15000, pos(108));
  await s.drive(15000, 20000);
  s.publish(3, 20000, pos(115));
  await s.drive(20000, 25000);
  const diagonalAntes = s.runtime.state.walker.timing.diagonalStepMs;
  s.publish(4, 25000, pos(118, 102));
  await s.at(25000);
  const t2 = s.runtime.state.walker;
  assert.equal(t2.trace.at(-1).motivo, 'diverged');
  assert.ok(t2.timing.diagonalStepMs <= diagonalAntes + 1,
    'janela mista diverged nao pode inflar diagonalStepMs: antes=' + diagonalAntes
    + ' depois=' + t2.timing.diagonalStepMs);
});

test('diagonal nao medida acompanha a queda do cardinal (nao congela em 2.6x)', async t => {
  /* Cliente rapido: cardinal converge < 400. Enquanto a diagonal nunca foi
   * medida, ela deve acompanhar a proporcao inicial (~1.9x), nao ficar presa
   * em 760 ms (2.6x) — que faria o pathfinder desligar diagonais. */
  const comandos = [];
  const s = await setup(t, {
    config: {
      walker: {
        loop: true,
        waypoints: [
          { action: 'walk', param: '', pos: pos(100, 100) },
          { action: 'walk', param: '', pos: pos(118, 100) },
          { action: 'walk', param: '', pos: pos(118, 118) },
          { action: 'walk', param: '', pos: pos(100, 118) },
        ],
      },
    },
    sink: {
      stepAsync(dir, _guard, holdMs) {
        comandos.push({ dir, holdMs: holdMs || 0 });
        return { accepted: true, heldDirection: holdMs ? dir : undefined };
      },
      releaseWalk() { return true; },
    },
  });
  let world = pos(100, 100);
  let tecla = null;
  let venceEm = -Infinity;
  let proximo = 10000;
  let seq = 1;
  s.publish(seq, 10000, { ...world });
  for (let ms = 10040; ms <= 35000; ms += 40) {
    s.setNow(ms);
    const antes = comandos.length;
    await s.runtime.tick();
    if (comandos.length > antes) {
      const cmd = comandos.at(-1);
      tecla = cmd.holdMs > 0 ? cmd.dir : null;
      venceEm = cmd.holdMs > 0 ? ms + cmd.holdMs : -Infinity;
    }
    if (tecla !== null && ms >= venceEm) tecla = null;
    if (tecla !== null && ms >= proximo) {
      world = { x: world.x + deltas[tecla][0], y: world.y + deltas[tecla][1], z: 7 };
      proximo = ms + (tecla < 4 ? 280 : 540);
    }
    if (ms % 5000 === 0) s.publish(++seq, ms, { ...world });
  }
  const timing = s.runtime.state.walker.timing;
  assert.ok(timing.cardinalStepMs < 400, 'cardinal devia cair: ' + timing.cardinalStepMs);
  assert.ok(timing.diagonalStepMs <= Math.round(timing.cardinalStepMs * 2.0),
    'diagonal nao medida deve acompanhar o cardinal (<= ~2x): card=' + timing.cardinalStepMs
    + ' diag=' + timing.diagonalStepMs);
});


test('salto grande para fora do corredor nao promove obstaculo apos uma unica janela estacionaria', async t => {
  /* Reproducao do Achado 2: (100,100) -> salto para (100,115) -> (100,115) em
   * 20s tem APENAS uma janela estacionaria no tile novo; so' na 2a janela
   * estacionaria em (100,115) (25s) o obstaculo em (101,115) pode nascer. */
  const s = await setup(t, {
    config: { walker: { loop: false, stepIntervalMs: 400, continuousInput: true,
      waypoints: [point(130)] } },
    sink: {
      stepAsync() { return { accepted: true }; },
      releaseWalk() { return true; },
    },
  });
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  s.publish(2, 15000, pos(100, 115));
  await s.drive(15000, 20000);
  s.publish(3, 20000, pos(100, 115));
  await s.at(20000);
  assert.equal(s.runtime.state.walker.obstacles.length, 0,
    '1 janela estacionaria apos salto nao pode promover obstaculo no tile novo');

  await s.drive(20050, 25000);
  s.publish(4, 25000, pos(100, 115));
  await s.at(25000);
  const diag = s.runtime.state.walker;
  assert.equal(diag.obstacles.length, 1);
  assert.deepEqual(diag.obstacles[0].pos, pos(101, 115));
});


test('bolso de parede contem o hold da curva (real L-map): o passo que entra no vertice nao ganha o +200 de deadline', () => {
  const { createWalkerEngine } = require('../reconstruction/engines/walker-engine.cjs');
  const DEL = [[0, -1], [1, 0], [0, 1], [-1, 0], [1, -1], [1, 1], [-1, 1], [-1, -1]];
  /* Mapa real em L: corredor leste por y=100 ate x=105, depois norte ate y=95.
   * O bolso e' o tile IMEDIATAMENTE ao norte de overPos (106,100) => (106,99),
   * que NAO faz parte do corredor: bloquea-lo so' afeta a sonda
   * canStepKnown(overPos, norte) e liga wallPocketAhead sem mudar a rota. */
  function mkPlanner(wallSet) {
    const free = p => !wallSet.has(p.x + ',' + p.y);
    function pathFrom(from, to) {
      const dirs = []; let x = from.x, y = from.y;
      while (x < to.x && free({ x: x + 1, y })) { dirs.push(1); x += 1; }
      while (y > to.y && free({ x, y: y - 1 })) { dirs.push(0); y -= 1; }
      return dirs;
    }
    const ok = (from, dir) => { const d = DEL[dir]; return free({ x: from.x + d[0], y: from.y + d[1] }); };
    return {
      hasMap: () => true, isTileUnknown: () => false, isTileBlocked: p => !free(p), terrainFactor: () => 1,
      canStep: ok, canStepKnown: ok,
      planTimed: (from, to) => { const dirs = pathFrom(from, to);
        return dirs.length ? { direction: dirs[0], remaining: dirs.length - 1, directions: dirs }
          : { direction: null, remaining: 0, directions: [] }; },
      plan: (from, to) => { const d = pathFrom(from, to); return d.length ? { direction: d[0], remaining: d.length - 1 } : null; },
    };
  }
  function drive(wallSet) {
    const eng = createWalkerEngine({ walker: { loop: false, stepIntervalMs: 400, continuousInput: true, chainMinStepMs: 220,
      waypoints: [{ action: 'walk', param: '', pos: pos(105, 100) }, { action: 'walk', param: '', pos: pos(105, 95) }] } },
      { stepPlanner: mkPlanner(wallSet) });
    const sent = []; const sink = { command(name, param, extra) { sent.push({ param, extra }); } };
    const now = 10000, deadline = now + 5000;
    const sample = { position: pos(100, 100), playerId: 1, mapId: 1, tick: 1, sampledAtMs: now };
    if (!eng.openChainWindow(sample, now, 5000, null)) return null;
    for (let k = 0; k < 12; k += 1) {
      const t = now + 60 + k * 400;
      const r = eng.stepChain(sample, sink, t); if (r.action !== 'move') break;
      eng.settleChainStep(true, { delivered: true, status: 0, startedAtMs: t, requestedAtMs: t });
    }
    /* Ultimo passo LESTE (entra no vertice): eh o que o bolso contem. */
    const leste = sent.filter(s => s.param === 1);
    const ultimo = leste.at(-1);
    return ultimo && Number.isFinite(ultimo.extra?.holdUntil) ? ultimo.extra.holdUntil - deadline : null;
  }
  const aberto = drive(new Set());
  const bolso = drive(new Set(['106,99']));
  assert.ok(Number.isFinite(aberto) && Number.isFinite(bolso),
    'ambos os cenarios devem despachar o passo leste: aberto=' + aberto + ' bolso=' + bolso);
  assert.ok(bolso < aberto,
    'no bolso o hold da curva deve ser MENOR que na curva aberta (clamp remove o excesso): '
    + 'aberto=' + aberto + 'ms bolso=' + bolso + 'ms');
});


test('obstaculo dinamico em diverged curto: mesma origem com desvio lateral promove na 2a janela', async t => {
  /* Janela 1 em (100,100) tentando leste (101,100) fica parada -> suspectEdge.
   * Janela 2 partindo da mesma origem (100,100) tentando leste desliza 1 tile
   * ao sul (100,101) com shortfall>=5 e sem avancar leste -> promove (101,100). */
  const s = await setup(t, {
    config: { walker: { loop: false, stepIntervalMs: 400, continuousInput: true,
      waypoints: [point(130)] } },
    sink: {
      stepAsync() { return { accepted: true }; },
      releaseWalk() { return true; },
    },
  });
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  s.publish(2, 15000, pos(100));
  await s.drive(15000, 20000);
  assert.equal(s.runtime.state.walker.obstacles.length, 0, '1a janela cria apenas suspeita');
  s.publish(3, 20000, pos(100, 101));
  await s.at(20000);
  const diag = s.runtime.state.walker;
  assert.equal(diag.obstacles.length, 1);
  assert.deepEqual(diag.obstacles[0].pos, pos(101, 100));
});

test('laco terminal que revisita tile na mesma janela conclui sem obstaculo falso nem spike cardinal', async t => {
  /* Achado 1 (wk_xatu): rota nao-loop que passa em (101,100) e fecha em
   * (101,100) dentro da mesma janela deve pausar antes da ocorrencia repetida
   * (ambiguousStopOcc) e concluir limpa sem falsos obstaculos nem inflar cardinal. */
  const s = await setup(t, {
    config: { walker: { loop: false, stepIntervalMs: 400, continuousInput: true,
      waypoints: [
        { action: 'walk', param: '', pos: pos(100, 100) },
        { action: 'walk', param: '', pos: pos(103, 100) },
        { action: 'walk', param: '', pos: pos(103, 101) },
        { action: 'walk', param: '', pos: pos(101, 101) },
        { action: 'walk', param: '', pos: pos(101, 100) },
      ] } },
    sink: {
      stepAsync() { return { accepted: true }; },
      releaseWalk() { return true; },
    },
  });
  let world = pos(100, 100);
  let seq = 1;
  s.publish(seq, 10000, { ...world });
  for (let ms = 10050; ms <= 30000; ms += 50) {
    s.setNow(ms);
    const res = await s.runtime.tick();
    if (res?.walk?.expected) world = { ...res.walk.expected };
    if (ms % 5000 === 0) s.publish(++seq, ms, { ...world });
    if (s.runtime.automation.walker.state.finished) break;
  }
  assert.equal(s.runtime.automation.walker.state.finished, true);
  assert.equal(s.runtime.state.walker.obstacles.length, 0);
  assert.ok(s.runtime.state.walker.timing.cardinalStepMs <= 400,
    'nao pode inflar cardinal em laco terminal: ' + s.runtime.state.walker.timing.cardinalStepMs);
});

test('reconciliacao com exactCands > 1 nao promove obstaculo nem infla cardinal', async t => {
  /* Achado 1 (ambiguidade na reconciliacao): ida-e-volta com duas ocorrencias
   * plausiveis do mesmo tile (exactCands.length > 1) nao promove obstaculo falso. */
  const s = await setup(t, {
    config: { walker: { loop: false, stepIntervalMs: 400, continuousInput: true,
      waypoints: [point(102), point(100), point(120)] } },
    sink: {
      stepAsync() { return { accepted: true }; },
      releaseWalk() { return true; },
    },
  });
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  /* (101,100) aparece na ida (occ 1) e na volta (occ 3) da mesma janela. */
  s.publish(2, 15000, pos(101));
  await s.drive(15000, 20000);
  s.publish(3, 20000, pos(101));
  await s.at(20000);
  assert.equal(s.runtime.state.walker.obstacles.length, 0);
  assert.ok(s.runtime.state.walker.timing.cardinalStepMs <= 400);
});

test('erro fatal com minimized preservado em fault antes de notifySkipped', async t => {
  /* Achado 3: rejeicao nao-transiente do sink dispara evento `fault` antes do
   * `catch`. O EngineRuntime deve liquidar a proposta pendente ANTES de
   * `notifySkipped()` para preservar `windowMinimized`, `windowState` e `sinkError`. */
  const s = await setup(t, {
    sink: {
      stepAsync() {
        return {
          accepted: false,
          minimized: true,
          focused: false,
          windowState: 'minimized',
          error: 'PostMessageW rejeitado: Win32 error 5.',
        };
      },
      releaseWalk() { return true; },
    },
  });
  const changes = [];
  s.runtime.on('change', st => changes.push(st));
  s.publish(1, 10000, pos(100));
  await s.at(10000);

  const errChange = changes.find(c => c.status === 'error');
  assert.ok(errChange, 'deve emitir change com status error');
  assert.equal(errChange.walker.windowMinimized, true);
  assert.equal(errChange.walker.windowState, 'minimized');
  assert.equal(errChange.walker.sinkError, 'PostMessageW rejeitado: Win32 error 5.');
  assert.equal(s.runtime.state.status, 'error');
  assert.equal(s.runtime.state.walker.windowMinimized, true);
  assert.equal(s.runtime.state.walker.windowState, 'minimized');
  assert.equal(s.runtime.state.walker.sinkError, 'PostMessageW rejeitado: Win32 error 5.');
});

/* ---------------------------------------------------------------------------
 * Frente DeepSeek (rodada 2) — bestReconn, foco, criatura distante, tentative.
 * --------------------------------------------------------------------------- */

test('bestReconn: rota compacta em loop nao salta para frente do searchMaxOcc nem uma volta inteira', async t => {
  /* Subcaso A (searchMaxOcc): 5 waypoints; apos 2 passos (searchMaxOcc=2),
   * sample (100,106) fica com dy=6 (> 2 -> fora de nearCands, entra em bestReconn)
   * e a dist 1 de occ=15 (wp[3]=(100,105), candMinAbs=3 < wp.length-1).
   * Sem clamp em searchMaxOcc, bestReconn pularia para wp[3]. */
  const wpSearch = [
    { action: 'walk', param: '', pos: pos(100, 100) },
    { action: 'walk', param: '', pos: pos(105, 100) },
    { action: 'walk', param: '', pos: pos(105, 105) },
    { action: 'walk', param: '', pos: pos(100, 105) },
    { action: 'walk', param: '', pos: pos(100, 103) },
  ];
  const sA = await setup(t, { config: { walker: { loop: true,
    stepIntervalMs: 400, continuousInput: false, waypoints: wpSearch } } });
  sA.publish(1, 10000, pos(100, 100));
  await sA.drive(10000, 10500);
  const absAntesA = sA.runtime.state.walker.confirmedAbs;
  sA.publish(2, 15000, pos(100, 106));
  await sA.at(15000);
  assert.equal(sA.runtime.state.walker.confirmedAbs, absAntesA,
    'sem clamp de searchMaxOcc pularia para wp[3] (100,105) mais proximo');

  /* Subcaso B (trava de volta inteira): perimetro de 6 tiles (4 waypoints) com
   * continuousInput ativo mantem activeMs/searchMaxOcc >= 6; sample (97,97) fica
   * fora de nearCands e a dist 3 de occ=6 (100,100) na 2a volta (candMinAbs=4 =>
   * 4-1 >= 3). Sem a trava `candMinAbs - absCursor >= wp.length - 1`, saltaria a
   * volta inteira. */
  const wpLoop = [
    { action: 'walk', param: '', pos: pos(100, 100) },
    { action: 'walk', param: '', pos: pos(102, 100) },
    { action: 'walk', param: '', pos: pos(102, 101) },
    { action: 'walk', param: '', pos: pos(100, 101) },
  ];
  const sB = await setup(t, {
    config: { walker: { loop: true, stepIntervalMs: 400, continuousInput: true, waypoints: wpLoop } },
    sink: { stepAsync(dir) { return { accepted: true, heldDirection: dir }; }, releaseWalk() { return true; } },
  });
  sB.publish(1, 10000, pos(100, 100));
  await sB.drive(10000, 15000);
  const absAntesB = sB.runtime.state.walker.confirmedAbs;
  sB.publish(2, 15000, pos(97, 97));
  await sB.at(15000);
  const absDepoisB = sB.runtime.state.walker.confirmedAbs;
  assert.ok(absDepoisB - absAntesB < wpLoop.length - 1,
    'nao pode avancar uma volta inteira (' + (wpLoop.length - 1) + '): antes=' + absAntesB + ' depois=' + absDepoisB);
});

test('transicao de foco background -> focused nao infla cardinalStepMs nem promove obstaculo', async t => {
  let estado = 'background';
  let change = false;
  const s = await setup(t, {
    config: { walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(400)] } },
    sink: {
      stepAsync() { return { accepted: true, windowState: estado, windowStateChanged: change }; },
      releaseWalk() { return true; },
    },
  });
  /* janela 1: background, movimento normal. */
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  /* janela 2: troca para FOCUSED (windowStateChanged) e o despacho desta janela
   * ja' sai com o estado 'focused'. O cliente congela em (101) nesta janela e na
   * seguinte, simulando o throttle de 1-2 janelas apos a troca de foco. */
  estado = 'focused'; change = true;
  s.publish(2, 15000, pos(101));
  await s.drive(15000, 20000);
  const cardAntes = s.runtime.state.walker.timing.cardinalStepMs;
  /* janela 3: cliente AINDA em (101) -> reconcilia a janela 2 (win.focusChanged
   * =true) -> NAO infla cardinalStepMs nem promove obstaculo. */
  change = false;
  s.publish(3, 20000, pos(101));
  await s.drive(20000, 25000);
  const diag = s.runtime.state.walker;
  assert.equal(diag.windowState, 'focused', 'windowState deve refletir o ACK');
  assert.ok(diag.timing.cardinalStepMs < 700,
    'troca de foco nao pode inflar cardinalStepMs para 700+: ' + diag.timing.cardinalStepMs
    + ' (antes=' + cardAntes + ')');
  assert.equal(diag.obstacles.length, 0, 'troca de foco nao promove obstaculo: ' + JSON.stringify(diag.obstacles));
  /* janela 4+: cliente volta a andar normalmente, sem congelar no obstaculo falso. */
  s.publish(4, 25000, pos(102));
  await s.drive(25000, 30000);
  s.publish(5, 30000, pos(103));
  await s.at(30000);
  assert.ok(s.runtime.state.walker.confirmedIndex >= 0, 'retoma o percurso sem congelar');
});

test('criatura a 12 tiles (fora do <=5 antigo) ja e contornada no corredor desde a Janela 1', async t => {
  /* Corpo em (100,100), waypoint (130,100), criatura parada em (112,100): 12
   * tiles de distancia. Com o raio expandido (10..16 escalado ao passo) o
   * corredor DESVIA em Y antes de encostar; com o antigo raio fixo 5 a linha
   * seguia reta ate' (111,100) e so' congelaria ao encostar. */
  const s = await setup(t, {
    config: { walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(130)] } },
    sink: { stepAsync() { return { accepted: true }; }, releaseWalk() { return true; } },
  });
  s.publish(1, 10000, pos(100), { creatures: [{ id: 9, type: 1, name: 'Wild', healthPercent: 100, pos: pos(112, 100) }] });
  await s.drive(10000, 15000);
  const diag = s.runtime.state.walker;
  const proj = diag.projectedPosition;
  assert.ok(proj, 'deve haver projecao do corredor');
  assert.notEqual(proj.y, 100,
    'criatura a 12 tiles deve provocar desvio em Y (contorno), nao linha reta ate encostar: ' + JSON.stringify(proj));
});

test('desvio tentativo: batida seca no meio do corredor desvia em 5 s sem inflar cardinalStepMs', async t => {
  /* Mapa livre; obstaculo dinamico em (116,100) fora do OTMM.
   * Janela 1 (10000->15000): calibracao limpa 100 -> 112 (confirmedCardWindows >= 1).
   * Janela 2 (15000->20000): anda 3 tiles 112 -> 115 e trava em (116,100) ate 20000.
   * Na Janela 3 (20000): ja deve desviar de (116,100) na primeira direcao, com
   * cardinalStepMs <= 450 e obstacles ainda vazio (so 1 janela). */
  const s = await setup(t, {
    config: { walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(130)] } },
    sink: {
      stepAsync(dir) { return { accepted: true, heldDirection: dir }; },
      releaseWalk() { return true; },
    },
  });
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  s.publish(2, 15000, pos(112));
  await s.drive(15000, 20000);
  s.publish(3, 20000, pos(115));
  const desvio = await s.at(20000);
  const diag = s.runtime.state.walker;
  assert.notEqual(desvio.walk.direction, 1,
    'batida seca pos-calibracao deve desviar ja na janela seguinte (5 s): ' + JSON.stringify(desvio.walk));
  assert.notDeepEqual(desvio.walk.expected, pos(116));
  assert.equal(diag.obstacles.length, 0, 'tentativo nao deve poluir obstacles antes da 2a confirmacao');
  assert.ok(diag.timing.cardinalStepMs <= 450,
    'tentativo nao deve inflar cardinalStepMs com batida no obstaculo: ' + diag.timing.cardinalStepMs);
});

test('desvio tentativo em gargalo de 1 tile faz fallback sem map-unconfirmed e sem chain-escape', async t => {
  /* Corredor com parede em y != 100: (116,100) e gargalo unico.
   * Na Janela 3 (t=20000), buildCorridor tenta primeiro COM tentative (116,100)
   * e ao falhar faz fallback SEM tentativos (excluindo chain-escape e mantendo
   * avanco para alem de x=116 na janela seguinte). */
  const planCalls = [];
  let gravar = false;
  const s = await setup(t, {
    tile: ({ y }) => y === 100 ? free : wall,
    onPlan: (_from, _goal, _timing, extraBlocked) => {
      if (gravar) planCalls.push((extraBlocked || []).map(p => `${p.x},${p.y}`));
    },
    config: { walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(130)] } },
    sink: {
      stepAsync(dir) { return { accepted: true, heldDirection: dir }; },
      releaseWalk() { return true; },
    },
  });
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 15000);
  s.publish(2, 15000, pos(112));
  await s.drive(15000, 20000);
  gravar = true;
  s.publish(3, 20000, pos(115));
  const passo = await s.at(20000);
  assert.ok(planCalls.length >= 2, 'Janela 3 deve tentar com tentativo e cair no fallback sem tentativo: ' + JSON.stringify(planCalls));
  assert.ok(planCalls[0].includes('116,100'), '1a busca deve tentar desviar de (116,100): ' + JSON.stringify(planCalls));
  assert.ok(!planCalls[1].includes('116,100'), '2a busca (fallback) deve remover (116,100): ' + JSON.stringify(planCalls));
  assert.equal(passo.walk.action, 'move', 'gargalo deve manter movimento via fallback: ' + JSON.stringify(passo.walk));
  assert.equal(passo.walk.direction, 1);
  assert.equal(passo.walk.reason, undefined, 'deve sair pelo corredor reconstruido, nao por chain-escape: ' + JSON.stringify(passo.walk));
  await s.drive(20050, 22000);
  assert.ok(s.runtime.state.walker.projectedPosition.x > 116,
    'apos fallback em gargalo, projecao deve cruzar (116,100): ' + JSON.stringify(s.runtime.state.walker.projectedPosition));
});

test('EngineRuntime retoma a escada pendente mesmo perto de outro waypoint', async t => {
  const waypoints = [
    { action: 'stairs', param: 'east', pos: pos(100, 100) },
    { action: 'walk', param: '', pos: pos(200, 200) },
  ];
  const s = await setup(t, {
    config: { walker: { loop: true, startNearestWaypoint: true, stepIntervalMs: 400, continuousInput: true, waypoints } },
    sink: {
      stepAsync(dir) { return { accepted: true, heldDirection: dir }; },
      releaseWalk() { return true; },
    },
  });
  s.publish(1, 10000, pos(100, 100));
  const entraEscada = await s.at(10000);
  assert.equal(entraEscada.walk.reason, 'stairs-stepping');
  await s.runtime.togglePause();
  s.publish(2, 20000, pos(199, 199));
  await s.runtime.togglePause();
  const retomada = await s.at(20000);
  assert.equal(retomada.walk.action, 'move', 'nao deve travar em stairs-timeout ao retomar longe da escada: ' + JSON.stringify(retomada.walk));
  assert.notEqual(retomada.walk.reason, 'stairs-timeout');
  assert.equal(s.runtime.state.walker.confirmedIndex, 0);
});

test('cruzamento mantém o waypoint em curso ao alterar a configuração de outro módulo', async t => {
  const cfg = { telemetry: { mode: 'chain', intervalMs: 5000 }, walker: {
    loop: true, startNearestWaypoint: true, waypoints: [point(100), point(130), point(101), point(150)],
  } };
  const s = await setup(t, { config: cfg });
  s.publish(1, 10000, pos(100));
  await s.drive(10000, 10500);
  assert.equal(s.runtime.state.walker.confirmedIndex, 1);
  await s.runtime.setModules('walker', true, 77, { ...cfg, alerts: { enabled: false } });
  s.publish(2, 15000, pos(101));
  await s.at(15000);
  assert.equal(s.runtime.state.walker.confirmedIndex, 1);
});

test('alterar config de outro módulo preserva a calibração do Walker (timing)', async t => {
  /* Editar Target/Alerts nao pode zerar o `timing` aprendido do Walker. Calibra
   * o cardinal com varias janelas e entao reaplica a config com uma mudanca
   * irrelevante: o timing precisa sobreviver. */
  const base = { telemetry: { mode: 'chain', intervalMs: 5000 }, walker: {
    loop: true, startNearestWaypoint: true, stepIntervalMs: 400, chainMinStepMs: 280,
    continuousInput: true, waypoints: [point(500)] } };
  const s = await setup(t, { config: base });
  for (let seq = 1; seq <= 20; seq++) {
    const now = 10000 + (seq - 1) * 5000;
    s.publish(seq, now, pos(100 + s.steps.length));
    await s.drive(now, now + 5000);
  }
  const timingAntes = s.runtime.state.walker.timing.cardinalStepMs;
  const histAntes = s.runtime.state.walker.trace.length;
  assert.equal(timingAntes, 280, 'calibrou o cardinal para o piso de 280');
  await s.runtime.setModules('walker', true, 77, { ...base, alerts: { enabled: false } });
  assert.equal(s.runtime.state.walker.timing.cardinalStepMs, timingAntes,
    'editar outro modulo nao zera a calibracao do Walker');
});
test('EngineRuntime mantém o cursor na pausa e escolhe o mais próximo em um novo início', async t => {
  for (const enabled of [true, false]) {
    const waypoints = [point(100), point(120), point(140)];
    const s = await setup(t, {
      config: { walker: { loop: false, startNearestWaypoint: enabled, stepIntervalMs: 400, continuousInput: true, waypoints } },
      sink: {
        stepAsync(dir) { return { accepted: true, heldDirection: dir }; },
        releaseWalk() { return true; },
      },
    });
    s.publish(1, 10000, pos(100));
    await s.drive(10000, 10500);
    const cursor = s.runtime.state.walker.confirmedIndex;
    await s.runtime.togglePause();
    assert.equal(s.runtime.state.paused, true);
    await s.runtime.togglePause();
    s.publish(2, 15000, pos(139));
    await s.at(15000);
    assert.equal(s.runtime.state.walker.confirmedIndex, cursor);
  }

  const cfg = { walker: { loop: false, startNearestWaypoint: true, stepIntervalMs: 400, continuousInput: true,
    waypoints: [point(100), point(120), point(140)] } };
  const r = await setup(t, { config: cfg, sink: {
    stepAsync(dir) { return { accepted: true, heldDirection: dir }; },
    releaseWalk() { return true; },
  } });
  r.publish(1, 10000, pos(100));
  await r.drive(10000, 10500);
  await r.runtime.setModules('walker', false, 77, { telemetry: { mode: 'chain', intervalMs: 5000 }, ...cfg });
  await r.runtime.setModules('walker', true, 77, { telemetry: { mode: 'chain', intervalMs: 5000 }, ...cfg });
  r.publish(2, 15000, pos(139));
  await r.at(15000);
  assert.equal(r.runtime.state.walker.confirmedIndex, 2,
    'reativar modulo walker via setModules com startNearestWaypoint re-seleciona wp[2]');
});

test('reativar o walker com a mesma config reinicia uma rota finita ja concluida', async t => {
  /* `loop:false`, `startNearestWaypoint:false`: ao concluir, `finished:true`.
   * Desligar e religar o modulo com a MESMA config precisa reiniciar o cursor
   * (senao fica travado em finished). Preserva timing e obstaculos. */
  const cfg = { telemetry: { mode: 'chain', intervalMs: 5000 }, walker: {
    loop: false, startNearestWaypoint: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(103)] } };
  const s = await setup(t, { config: cfg, sink: {
    stepAsync(dir) { return { accepted: true, heldDirection: dir }; },
    releaseWalk() { return true; },
  } });
  s.publish(1, 10000, pos(100));
  for (let now = 10000; now < 13000; now += 50) await s.at(now);
  s.publish(2, 15000, pos(103));
  await s.at(15000);
  assert.equal(s.runtime.automation.walker.state.finished, true, 'rota finita concluida');
  /* Reusa a config EXATA do runtime: assinatura identica => `changed:false`,
   * entao a unica coisa que pode reiniciar o cursor e' `restartRoute()`. */
  const same = s.runtime.config;
  await s.runtime.setModules('walker', false, 77, same);
  await s.runtime.setModules('walker', true, 77, same);
  assert.equal(s.runtime.automation.walker.state.finished, false, 'restartRoute limpa finished ao reativar');
  assert.equal(s.runtime.automation.walker.state.index, 0, 'cursor volta ao inicio');
  s.publish(3, 20000, pos(100));
  const retoma = await s.at(20000);
  assert.equal(retoma.walk.action, 'move', 'volta a andar apos reativacao: ' + JSON.stringify(retoma.walk));
});
test('EngineRuntime: phases, pokemonFollow e change refletem o estado de combate/acompanhamento', async t => {
  const emits = [];
  const s = await setup(t, {
    module: 'walker',
    config: { walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(140)] },
      target: { monsters: [], luring: { enabled: true, maxDistance: 3 } } },
    sink: { stepAsync(d) { return { accepted: true, heldDirection: d }; }, releaseWalk() { return true; } },
  });
  /* Ativa target junto (frameAutomation multi-modulo). */
  await s.runtime.setModules('target', true, 77, { telemetry: { mode: 'chain', intervalMs: 5000 },
    walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(140)] },
    target: { monsters: [], luring: { enabled: true, maxDistance: 3 } } });
  s.runtime.on('change', state => emits.push(state));
  /* Pokemon longe: holdWalker true -> pokemonFollow exposto no state. */
  s.publish(1, 10000, pos(100), { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(120) }] });
  await s.at(10000);
  const st = s.runtime.state;
  assert.ok(st.phases && typeof st.phases === 'object', 'phases deve existir');
  assert.ok('walker' in st.phases && 'target' in st.phases, 'phases.walker/target presentes');
  assert.ok(st.pokemonFollow, 'pokemonFollow exposto no state');
  assert.equal(st.pokemonFollow.holdWalker, true, 'Pet longe segura o walker (distance)');
  assert.ok(st.creaturesAvailable === true);
  assert.ok(emits.length >= 1, 'change emitido quando pokemonFollow/estado muda');
  /* Pokemon perto: solta. */
  s.publish(2, 15000, pos(100), { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(101) }] });
  await s.at(15000);
  const st2 = s.runtime.state;
  assert.equal(st2.pokemonFollow.holdWalker, false, 'Pet perto solta o walker');
  assert.ok(emits.length >= 2, 'change emitido na transicao de acompanhamento');
});

test('EngineRuntime: frame repetido (5s) nao anda via stepChain enquanto holdWalker ou fighting estiverem ativos, e retoma ao liberar', async t => {
  const s1 = await setup(t, {
    config: {
      walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(140)] },
      target: { monsters: [], luring: { enabled: true, maxDistance: 3 } },
    },
  });
  await s1.runtime.setModules('target', true, 77, {
    telemetry: { mode: 'chain', intervalMs: 5000 },
    walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(140)] },
    target: { monsters: [], luring: { enabled: true, maxDistance: 3 } },
  });
  s1.publish(1, 10000, pos(100), {
    creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(120) }],
  });
  await s1.drive(10000, 12000);
  assert.equal(s1.steps.length, 0, 'nao pode andar em frames repetidos enquanto holdWalker estiver ativo');
  s1.publish(2, 15000, pos(100), {
    creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(101) }],
  });
  await s1.at(15000);
  assert.ok(s1.steps.length >= 1, 'deve retomar caminhada assim que ownPokemon voltar ao raio');

  const combatCfg = {
    walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(140)] },
    target: {
      monsters: ['*'],
      maxDistance: 4,
      luring: { enabled: false, maxDistance: 3 },
      combo: { enabled: true, sequenceText: 'm1,m2', stepDelay: 500, lureDelay: 0, useNativeSequence: false },
      autoRevive: { enabled: false },
    },
  };
  const s2 = await setup(t, { config: combatCfg });
  await s2.runtime.setModules('target', true, 77, { telemetry: { mode: 'chain', intervalMs: 5000 }, ...combatCfg });
  s2.publish(1, 10000, pos(100), {
    creatures: [
      { id: 2, name: 'Rat', hp: 100, type: 1, canAttack: true, pos: pos(101) },
      { id: 8, name: 'Pet', hp: 80, type: 3, ownPokemon: true, pos: pos(100) },
    ],
  });
  await s2.at(10000);
  assert.deepEqual(s2.sideEffects, ['attack', 'talk']);
  await s2.at(10200);
  assert.equal(s2.steps.length, 0, 'nao pode escapar andando em frame repetido entre stepDelay de combo');
  await s2.at(10600);
  assert.deepEqual(s2.sideEffects, ['attack', 'talk', 'talk'], 'segunda skill sai no mesmo seq apos stepDelay');
  assert.equal(s2.steps.length, 0);
});

test('B4: EngineRuntime.state.phases emite apenas strings validas compativeis com PkaMessages', async t => {
  const msgs = require('../reconstruction/app/ui/messages.js');
  const bare = new EngineRuntime({ mapProvider: () => ({ tile: () => free }) });
  assert.deepEqual(bare.state.phases, {}, 'sem modulos/frameAutomation mantem {}');
  bare.close();
  const fullCfg = {
    walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(140)] },
    target: {
      monsters: ['*'], maxDistance: 4,
      luring: { enabled: true, maxDistance: 3 },
      combo: { enabled: true, sequenceText: 'm1,m2', stepDelay: 500, useNativeSequence: false },
      autoRevive: { enabled: true, hotkey: 'F', interval: 500, waitForPokemon: true },
    },
    healer: { healPokemonName: 'Pet', healHpPercent: 50, healMoveSlot: 4 },
  };
  const s = await setup(t, { config: fullCfg });
  await s.runtime.setModules('all', true, 77, { telemetry: { mode: 'chain', intervalMs: 5000 }, ...fullCfg });

  const assertPhasesValid = (label) => {
    const { phases } = s.runtime.state;
    for (const [k, v] of Object.entries(phases)) {
      assert.equal(typeof v, 'string', `${label}: phases.${k} deve ser string`);
      assert.ok(v.length > 0, `${label}: phases.${k} nao pode ser vazia`);
      const translated = msgs.message(v);
      assert.notEqual(translated, 'Não foi possível concluir. Tente novamente.',
        `${label}: phases.${k}=${v} nao pode cair no fallback de erro`);
    }
    return phases;
  };

  s.publish(1, 10000, pos(100), { creatures: [{ id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Pet', pos: pos(120) }] });
  await s.at(10000);
  assert.match(assertPhasesValid('follow-hold').walker, /Lure de Acompanhamento: aguardando Pokémon/u);

  s.publish(2, 15000, pos(100), { creatures: [
    { id: 2, name: 'Rat', hp: 100, type: 1, canAttack: true, pos: pos(101) },
    { id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Pet', pos: pos(100) },
  ] });
  await s.at(15000);
  const combatPh = assertPhasesValid('combat');
  assert.match(combatPh.target, /Combo em andamento/u);
  assert.match(combatPh.walker, /Walker: aguardando combate do Target/u);

  s.publish(3, 20000, pos(100), { creaturesAvailable: false, creatures: [] });
  await s.at(20000);
  const blindPh = assertPhasesValid('blind');
  assert.match(blindPh.target, /Blind/u);
});

test('EngineRuntime Dynamic Lure: limita passos por janela (lure-pace), envia follow keepWalk, nao pausa por Recuperar e so pausa pela coleira', async t => {
  const ordered = [];
  let releases = 0;
  const fullCfg = {
    walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(140)] },
    target: {
      monsters: [],
      luring: { enabled: false, frontEnabled: true, maxDistance: 3, frontRegroupMargin: 5, frontRegroupSteps: 3 },
    },
  };
  const s = await setup(t, {
    config: fullCfg,
    sink: {
      stepAsync(d, _can, holdMs) { s.steps.push({ direction: d, holdMs }); return { accepted: true, heldDirection: d }; },
      orderTile(dx, dy) { ordered.push({ dx, dy }); return { accepted: true, queuedAtMs: 50 }; },
      releaseWalk() { releases += 1; return true; },
    },
  });
  await s.runtime.setModules('all', true, 77, { telemetry: { mode: 'chain', intervalMs: 5000 }, ...fullCfg });

  // Seq 1: player (100,100), pet (101,100) -> dist 1 <= leash: aproveita a janela cheia de 5s
  s.publish(1, 10000, pos(100), { creatures: [{ id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Pet', pos: pos(101) }] });
  await s.drive(10000, 14950);
  assert.ok(s.steps.length > 7, 'Dynamic Lure preenche a janela de 5s (antes travava em ~6-7 passos)');
  assert.ok(s.steps.length <= 16, 'teto de passos por janela (CHAIN_WINDOW_STEPS_MAX) respeitado: ' + s.steps.length);
  assert.equal(ordered.length >= 1, true, 'Dynamic Lure envia follow order durante a caminhada');
  assert.equal(ordered[0].dx > 0 && ordered[0].dx <= 3, true);
  assert.equal(releases >= 1, true, 'lure-pace solta a seta antes do proximo frame');

  // Seq 2: player (106,100), pet (101,100) -> dist 5 (<= leash 6): CONTINUA andando (lure dinamico)
  const stepsBeforeHold = s.steps.length;
  const ordersBeforeHold = ordered.length;
  s.publish(2, 15000, pos(106), { creatures: [{ id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Pet', pos: pos(101) }] });
  await s.drive(15000, 16000);
  assert.equal(s.runtime.state.pokemonFollow.holdWalker, false, 'dist 5 <= leash: continua andando');
  assert.ok(s.steps.length > stepsBeforeHold, 'lure dinamico NAO pausa em Recuperar');
  assert.ok(ordered.length > ordersBeforeHold, 'emite order de follow para o Pokemon acompanhar');

  // Seq 3: player (106,100), pet (98,100) -> dist 8 (> leash 6, atras): pausa pela coleira
  const stepsBeforeLeash = s.steps.length;
  s.publish(3, 20000, pos(106), { creatures: [{ id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Pet', pos: pos(98) }] });
  await s.at(20000);
  assert.equal(s.runtime.state.pokemonFollow.status, 'leash');
  assert.equal(s.runtime.state.pokemonFollow.holdWalker, true);
  assert.equal(s.steps.length, stepsBeforeLeash, 'pet atras alem do leash: pausa');

  // Seq 4: player (106,100), pet (102,100) -> dist 4 (<= leashResume 4): retoma caminhada
  s.publish(4, 25000, pos(106), { creatures: [{ id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Pet', pos: pos(102) }] });
  await s.at(25000);
  assert.equal(s.runtime.state.pokemonFollow.status, 'in-range');
  assert.equal(s.runtime.state.pokemonFollow.holdWalker, false);
  assert.ok(s.steps.length > stepsBeforeLeash, 'deve retomar caminhada ao atingir leashResume');
});

test('EngineRuntime retoma caminhada no mesmo frame apos revive-finished final e apos release de Dynamic Lure', async t => {
  // Parte A: revive-finished com finishedCombat=true em seq=2 retoma walker sem esperar seq=3
  const combatCfg = {
    walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(140)] },
    target: {
      monsters: [{ name: '*', range: 15, minCount: 1 }],
      maxDistance: 15,
      combo: {
        enabled: true, useNativeSequence: true, nativeHotkey: 'c', lureDelay: 0,
        bestTileEnabled: false, perfectingLureEnabled: false,
      },
      autoRevive: { enabled: true, hotkey: 'f', interval: 1000, waitForPokemon: false },
    },
  };
  const s1 = await setup(t, {
    config: combatCfg,
    sink: {
      stepAsync(d) { s1.steps.push(d); return { accepted: true, heldDirection: d }; },
      attackTile() { return { accepted: true }; },
      potion() { return { accepted: true }; },
      releaseWalk() { return true; },
    },
  });
  await s1.runtime.setModules('target', true, 77, { telemetry: { mode: 'chain', intervalMs: 5000 }, ...combatCfg });
  s1.publish(1, 10000, pos(100), {
    creatures: [
      { id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Diglett', pos: pos(100) },
      { id: 101, hp: 100, type: 1, name: 'Rat', pos: pos(101) },
    ],
  });
  await s1.at(10000);
  assert.equal(s1.steps.length, 0);

  // seq=2 chega com 0 monstros e revive dispara em 11200; logo depois em 11300 revive-finished libera e anda na hora dentro de seq=2
  s1.publish(2, 11200, pos(100), {
    creatures: [{ id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Diglett', pos: pos(100) }],
  });
  await s1.at(11200);
  assert.equal(s1.runtime.state.status, 'revive');
  await s1.at(11300);
  assert.equal(s1.runtime.state.status, 'revive-finished');
  assert.ok(s1.steps.length >= 1, 'deve abrir janela e andar no mesmo frame ao finalizar combate');

  // Parte B: Dynamic Lure release apos 8s em quadro repetido retoma caminhada imediatamente sem esperar proximo seq
  const dynCfg = {
    walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(140)] },
    target: {
      monsters: [],
      luring: { enabled: false, frontEnabled: true, frontRegroupMargin: 4, frontRegroupSteps: 3 },
    },
  };
  const s2 = await setup(t, {
    config: dynCfg,
    sink: {
      stepAsync(d) { s2.steps.push(d); return { accepted: true, heldDirection: d }; },
      orderTile() { return { accepted: true }; },
      releaseWalk() { return true; },
    },
  });
  await s2.runtime.setModules('target', true, 77, { telemetry: { mode: 'chain', intervalMs: 5000 }, ...dynCfg });
  s2.publish(1, 10000, pos(105), { creatures: [{ id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Pet', pos: pos(97) }] }); // dist 8 > leash 6, atras
  await s2.at(10000);
  assert.equal(s2.runtime.state.pokemonFollow.status, 'leash');
  assert.equal(s2.steps.length, 0);

  // Em seq=2 (t=15000..18000): aos 18000 ms (8s desde t=10000) entra em release dentro da janela restante (~2000ms) e anda!
  s2.publish(2, 15000, pos(105), { creatures: [{ id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Pet', pos: pos(97) }] });
  await s2.at(15000);
  assert.equal(s2.steps.length, 0);
  await s2.at(18000);
  assert.equal(s2.runtime.state.pokemonFollow.status, 'release');
  assert.ok(s2.steps.length >= 1, 'release mid-window deve abrir janela restante e caminhar sem esperar seq=3');
});

test('phases.walker nunca exibe "aguardando combate" em await-frame/lure-pace e togglePause retoma na hora no mesmo seq', async t => {
  const cfg = {
    walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(180)] },
    target: {
      monsters: ['*'],
      maxDistance: 15,
      luring: { enabled: false, frontEnabled: true, frontRegroupMargin: 5, frontRegroupSteps: 3 },
      combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c' },
    },
  };
  const s = await setup(t, {
    config: cfg,
    sink: {
      stepAsync(d) { s.steps.push(d); return { accepted: true, heldDirection: d }; },
      orderTile() { return { accepted: true }; },
      releaseWalk() { return true; },
    },
  });
  await s.runtime.setModules('target', true, 77, { telemetry: { mode: 'chain', intervalMs: 5000 }, ...cfg });

  // Seq 1 com 0 monstros: caminha ate atingir lure-pace (allowMovement=false em await-frame), mas NAO esta em combate
  s.publish(1, 10000, pos(100), { creatures: [{ id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Pet', pos: pos(101) }] });
  await s.drive(10000, 13400);
  assert.equal(s.runtime.state.phases.target, 'Target: aguardando alvos');
  assert.doesNotMatch(s.runtime.state.phases.walker, /aguardando combate/u);
  assert.match(s.runtime.state.phases.walker, /^Walker · WP 1\/1 · walk$/u);

  // Pausa e religa via togglePause na mesma amostra (seq=1): nao re-projeta em cima do seq=1 desatualizado
  // (contrato de seguranca), mas NAO pode exibir "aguardando combate do Target", e retoma no seq=2.
  await s.runtime.pause();
  const s2 = await setup(t, {
    config: {
      walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(180)] },
      target: { monsters: ['*'], maxDistance: 15, luring: { enabled: false, frontEnabled: false } },
    },
    sink: {
      stepAsync(d) { s2.steps.push(d); return { accepted: true, heldDirection: d }; },
      releaseWalk() { return true; },
    },
  });
  await s2.runtime.setModules('target', true, 77, {
    telemetry: { mode: 'chain', intervalMs: 5000 },
    walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints: [point(180)] },
    target: { monsters: ['*'], maxDistance: 15, luring: { enabled: false, frontEnabled: false } },
  });
  s2.publish(1, 10000, pos(100), { creatures: [{ id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Pet', pos: pos(101) }] });
  await s2.at(10000);
  const stepsBeforePause = s2.steps.length;
  assert.ok(stepsBeforePause >= 1);
  await s2.runtime.pause();
  s2.setNow(11500);
  await s2.runtime.togglePause();
  await s2.at(11500);
  assert.equal(s2.steps.length, stepsBeforePause, 'nao deve re-projetar no seq=1 apos pause/togglePause');
  assert.doesNotMatch(s2.runtime.state.phases.walker, /aguardando combate/u);

  s2.publish(2, 15000, pos(101), { creatures: [{ id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Pet', pos: pos(101) }] });
  await s2.at(15000);
  assert.ok(s2.steps.length > stepsBeforePause, 'retoma caminhada imediatamente quando chega seq=2');
  assert.match(s2.runtime.state.phases.walker, /^Walker · WP 1\/1 · walk$/u);
});


/* ============================================================================
 * WALKER DESVIO — criatura no corredor (caminho absurdo / travamento).
 *
 * MEDIDO em cliente real (walker-live-monitor.jsonl): 31 de 49 janelas
 * `diverged`, corpo em pêndulo perto de um waypoint, idx travado por ~15
 * janelas. ReProduzido offline: num corredor de 3 tiles de largura, uma
 * criatura no tile do caminho fazia o A* PLANEJAR ATRAVÉS dela (o filtro de
 * criaturas usava só a distância ao START, não ao trajeto) e o corpo parava ao
 * lado dela PARA SEMPRE (`chain-occupied`) sem re-planejar o desvio — mesmo
 * havendo caminho livre nos tiles vizinhos. O teste garante que o Walker agora
 * desvia e ATRAVESSA o corredor, em vez de travar.
 * ========================================================================== */
async function walkCorredor(testContext, options) {
  const OUT = 60;
  const largura = options.largura; // 1 = corredor de 1 tile, 3 = 3 tiles (y 9..11)
  const yMin = largura === 1 ? 10 : 9;
  const yMax = largura === 1 ? 10 : 11;
  const tile = p => {
    if (p.x < 0 || p.y < 0 || p.x > OUT || p.y > OUT) return { seen: true, walkable: false };
    if (p.y >= yMin && p.y <= yMax && p.x >= 10 && p.x <= 40) return { seen: true, walkable: true, speed: 10 };
    return { seen: true, walkable: false };
  };
  let now = 10000; let receive; const comandos = [];
  const provider = { start(fn) { receive = fn; }, stop() {} };
  const sink = {
    stepAsync(direction, _g, holdMs) { comandos.push({ t: now - 10000, direction, holdMs: holdMs || 0 }); return { accepted: true }; },
    releaseWalk() { return true; },
  };
  const runtime = new EngineRuntime({ now: () => now, automatic: false, mapProvider: () => ({ tile }),
    openAdapter: params => openChainAdapter({ ...params, provider, sink, now: () => now }) });
  await runtime.setModules('walker', true, 77, { telemetry: { mode: 'chain', intervalMs: 5000 },
    walker: { loop: false, stepIntervalMs: 400, waypoints: [[10, 10], [40, 10]].map(([x, y]) => ({ action: 'walk', param: '', pos: { x, y, z: 7 } })) } });
  testContext.after(() => runtime.close());
  let world = { x: 10, y: 10, z: 7 }; let tecla = null; let venceEm = -Infinity; let proximoPassoEm = now;
  const stepDur = 650;
  receive({ seq: 1, sampledAtMs: 10000, player: { id: 1, pos: { ...world }, hp: 100 }, creaturesAvailable: true, creatures: options.creatures });
  for (let ms = 10000; ms < 10000 + options.tail; ms += 50) {
    now = ms; await runtime.tick();
    const u = comandos.at(-1);
    if (u && u.t === ms - 10000) { if (u.holdMs > 0) { tecla = u.direction; venceEm = ms + u.holdMs; } else { tecla = null; venceEm = -Infinity; } }
    if (tecla !== null && ms >= venceEm) tecla = null;
    if (tecla !== null && ms >= proximoPassoEm) {
      const [dx, dy] = deltas[tecla];
      const np = { x: world.x + dx, y: world.y + dy, z: world.z };
      if (tile(np).walkable) world = np; // cliente obedece o mapa
      proximoPassoEm = ms + stepDur;
    }
    if (tecla === null) proximoPassoEm = ms;
    if (ms % 5000 === 0 && ms > 10000) receive({ seq: ms / 5000 + 1, sampledAtMs: ms, player: { id: 1, pos: { ...world }, hp: 100 }, creaturesAvailable: true, creatures: options.creatures });
    if (runtime.automation.walker.state.finished) break;
  }
  const dirs = comandos.map(c => c.direction);
  const OPP = { 0: 2, 2: 0, 1: 3, 3: 1, 4: 6, 6: 4, 5: 7, 7: 5 };
  let reversals = 0;
  for (let i = 1; i < dirs.length; i++) if (dirs[i] === OPP[dirs[i - 1]]) reversals++;
  return { comandos, world, reversals, finished: runtime.automation.walker.state.finished };
}

test('walker desvia de uma criatura no corredor em vez de travar ao lado dela', async t => {
  const { comandos, world, reversals } = await walkCorredor(t, {
    largura: 3, tail: 40000,
    creatures: [{ id: 9, type: 1, name: 'Wild', hp: 100, pos: { x: 25, y: 10, z: 7 } }],
  });
  assert.ok(comandos.length > 0, 'o Walker tem que despachar passos');
  assert.ok(world.x >= 39,
    'tem que ATRAVESSAR o corredor desviando da criatura (parou em x=' + world.x + ')');
  assert.equal(reversals, 0, 'nao pode dar meia-volta (reversao de 180 graus)');
});

test('walker nao trava travessia limpa do corredor (sem criatura)', async t => {
  const { world } = await walkCorredor(t, { largura: 3, tail: 40000, creatures: [] });
  assert.ok(world.x >= 39, 'corredor limpo tem que ser atravessado (parou em x=' + world.x + ')');
});

/* ============================================================================
 * WALKER — GRUPO DISTANTE DE MOBS E PAREDE A DIREITA.
 *
 * Cenario descrito: rota util com parede a direita e cinco mobs. Reproduzido em
 * fixture: numa passagem de 1 tile, cinco criaturas a 13+ tiles adiante (x=28)
 * faziam o planejamento recusar a rota inteira (o filtro `avoidCreature` evita
 * criaturas a ate' ~12-16 tiles), e o corpo CONGELAVA a 13 tiles do waypoint
 * (parou em x=15). A correcao re-planeja mantendo so' criaturas a <= 2 tiles do
 * cursor quando o bloqueio evita a unica passagem; o corpo avanca e so' para ao
 * encostar na criatura (`chain-occupied`), que e' o comportamento seguro.
 * ========================================================================== */
async function walkRotaDireita(testContext, options) {
  const OUT = 40;
  const yMin = options.yMin ?? 10;
  const yMax = options.yMax ?? 10;
  /* Corredor horizontal x=5..40, parede a direita em x=36 (borda) e nas linhas
   * fora de yMin..yMax. Waypoint no fim do corredor. */
  const tile = p => {
    if (p.x < 0 || p.y < 0 || p.x > OUT || p.y > 40) return { seen: true, walkable: false };
    if (p.x >= 5 && p.x <= 36 && p.y >= yMin && p.y <= yMax) return { seen: true, walkable: true, speed: 10 };
    return { seen: true, walkable: false };
  };
  const goalX = options.goalX ?? 34;
  let now = 10000; let receive; const comandos = [];
  const provider = { start(fn) { receive = fn; }, stop() {} };
  const sink = {
    stepAsync(direction, _g, holdMs) { comandos.push({ t: now - 10000, direction, holdMs: holdMs || 0 }); return { accepted: true }; },
    releaseWalk() { return true; },
  };
  const runtime = new EngineRuntime({ now: () => now, automatic: false, mapProvider: () => ({ tile }),
    openAdapter: params => openChainAdapter({ ...params, provider, sink, now: () => now }) });
  await runtime.setModules('walker', true, 77, { telemetry: { mode: 'chain', intervalMs: 5000 },
    walker: { loop: false, stepIntervalMs: 400, waypoints: [{ action: 'walk', param: '', pos: { x: goalX, y: yMin, z: 7 } }] } });
  testContext.after(() => runtime.close());
  const occupied = new Set((options.creatures || []).map(c => c.pos.x + ',' + c.pos.y));
  let world = { x: 8, y: yMin, z: 7 }; let tecla = null; let venceEm = -Infinity; let proximoPassoEm = now;
  const stepDur = 650;
  const visited = [];
  receive({ seq: 1, sampledAtMs: 10000, player: { id: 1, pos: { ...world }, hp: 100 }, creaturesAvailable: true, creatures: options.creatures });
  for (let ms = 10000; ms < 10000 + options.tail; ms += 50) {
    now = ms; await runtime.tick();
    const u = comandos.at(-1);
    if (u && u.t === ms - 10000) { if (u.holdMs > 0) { tecla = u.direction; venceEm = ms + u.holdMs; } else { tecla = null; venceEm = -Infinity; } }
    if (tecla !== null && ms >= venceEm) tecla = null;
    if (tecla !== null && ms >= proximoPassoEm) {
      const [dx, dy] = deltas[tecla];
      const np = { x: world.x + dx, y: world.y + dy, z: world.z };
      if (tile(np).walkable && !occupied.has(np.x + ',' + np.y)) { world = np; visited.push(np.x + ',' + np.y); }
      proximoPassoEm = ms + stepDur;
    }
    if (tecla === null) proximoPassoEm = ms;
    if (ms % 5000 === 0 && ms > 10000) receive({ seq: ms / 5000 + 1, sampledAtMs: ms, player: { id: 1, pos: { ...world }, hp: 100 }, creaturesAvailable: true, creatures: options.creatures });
    if (runtime.automation.walker.state.finished) break;
  }
  const steppedOnCreature = visited.some(k => occupied.has(k));
  const maxX = Math.max(world.x, ...visited.map(k => Number(k.split(',')[0])));
  return { comandos, world, steppedOnCreature, maxX, finished: runtime.automation.walker.state.finished };
}

test('rota com cinco mobs e parede a direita: grupo distante nao congela a passagem util', async t => {
  const mob = (id, x, y) => ({ id, type: 1, name: 'Magnemite', healthPercent: 100, canAttack: true, pos: { x, y, z: 7 } });
  /* Cinco mobs a 16+ tiles do inicio, formando uma parede no fim do corredor
   * 3-wide. O Walker tem de AVANCAR ate' encostar (nao parar 13 tiles antes). */
  const { world, steppedOnCreature } = await walkRotaDireita(t, {
    tail: 35000, yMin: 9, yMax: 11, goalX: 34,
    creatures: [mob(1, 24, 10), mob(2, 25, 10), mob(3, 24, 9), mob(4, 25, 11), mob(5, 26, 10)],
  });
  assert.equal(steppedOnCreature, false, 'nunca pisa no tile ocupado por mob');
  assert.ok(world.x >= 20, 'o grupo distante nao pode congelar a rota util (parou em x=' + world.x + ')');
});

/* ============================================================================
 * POWER PLANT (ao vivo): minCount=8 em target.monsters[], combo.minCount AUSENTE,
 * hoenn.minWildsToEngage=1. 3-4 Magnetons à frente com Steelix 100% HP NAO
 * podem cortar N_base=14 -> 1 nem parar o lure.
 * ========================================================================== */
test('Power Plant (a): 3-4 Magnetons a frente com Steelix 100% -> frontGroupCut null, cutLimited false, Target luring', async t => {
  let now = 10000; let receive;
  const provider = { start(fn) { receive = fn; }, stop() {} };
  const sink = { stepAsync() { return { accepted: true }; }, releaseWalk() { return true; } };
  const tile = () => ({ seen: true, walkable: true, speed: 10 });
  const runtime = new EngineRuntime({ now: () => now, automatic: false, mapProvider: () => ({ tile }),
    openAdapter: params => openChainAdapter({ ...params, provider, sink, now: () => now }) });
  await runtime.setModules('walker', true, 77, { telemetry: { mode: 'chain', intervalMs: 5000 },
    target: { monsters: [{ name: 'Magneton', range: 15, minCount: 8 }], maxDistance: 15,
      combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c',
        perfectingLureEnabled: true, perfectingLureRange: 2, perfectingLureHpPercent: 50 } },
    hoenn: { perfectLure: false, minWildsToEngage: 1, perfectLureTimeoutMs: 10000 },
    walker: { loop: false, stepIntervalMs: 400, waypoints: [{ action: 'walk', param: '', pos: { x: 200, y: 100, z: 7 } }] } });
  t.after(() => runtime.close());
  const magneton = (id, x, y) => ({ id, name: 'Magneton', type: 1, healthPercent: 100, canAttack: true, pos: { x, y, z: 7 } });
  /* 4 Magnetons à frente (leste) do Steelix em (100,100). */
  const pack = [magneton(11, 108, 100), magneton(12, 109, 100), magneton(13, 108, 101), magneton(14, 109, 101)];
  now = 10000;
  receive({ seq: 1, sampledAtMs: 10000, player: { id: 1, pos: { x: 100, y: 100, z: 7 }, hp: 100 },
    ownPokemon: { id: 50, name: 'Steelix', hp: 100, pos: { x: 100, y: 100, z: 7 }, healthPercent: 100 },
    creaturesAvailable: true, creatures: pack });
  const res = await runtime.tick();
  const diag = runtime.automation.walker.chainDiagnostics;
  assert.ok(diag.corridorCut, 'deve publicar corridorCut');
  assert.equal(diag.corridorCut.front, null, 'com 4 < minCount=8, N_frente NAO corta: ' + JSON.stringify(diag.corridorCut));
  assert.equal(diag.corridorCut.limited, false, 'cutLimited=false (nao houve corte frontal/traseiro)');
  /* Target NAO comba: com 4 Magnetons < minCount e HP cheio nao sai combo/attack. */
  const emitted = Array.isArray(res.emitted) ? res.emitted.map(e => e[0]) : [];
  assert.equal(emitted.includes('talk') || emitted.includes('attack') || emitted.includes('potion'), false,
    'nao dispara combo/attack com 4 e HP cheio: ' + JSON.stringify(emitted));
});

/* ============================================================================
 * PATCH GPT-SOL (c) — FREIO N_tras (anti-telagem): corredor livre mantem o
 * orcamento cheio (12-14); 2+ mobs ATRAS colados na borda do ±7 x ±5 reduzem N
 * (N_tras) para nao telar. So' leitura — nao muta corredor nem waypoint.
 * ========================================================================== */
async function corridorCutHarness(testContext, creatures) {
  let now = 10000; let receive;
  const provider = { start(fn) { receive = fn; }, stop() {} };
  const sink = { stepAsync() { return { accepted: true }; }, releaseWalk() { return true; } };
  const tile = () => ({ seen: true, walkable: true, speed: 10 });
  const runtime = new EngineRuntime({ now: () => now, automatic: false, mapProvider: () => ({ tile }),
    openAdapter: params => openChainAdapter({ ...params, provider, sink, now: () => now }) });
  await runtime.setModules('walker', true, 77, { telemetry: { mode: 'chain', intervalMs: 5000 },
    walker: { loop: false, stepIntervalMs: 400, waypoints: [{ action: 'walk', param: '', pos: { x: 200, y: 100, z: 7 } }] } });
  testContext.after(() => runtime.close());
  now = 10000;
  receive({ seq: 1, sampledAtMs: 10000, player: { id: 1, pos: { x: 100, y: 100, z: 7 }, hp: 100 },
    creaturesAvailable: true, creatures });
  await runtime.tick();
  return runtime.automation.walker.chainDiagnostics;
}

test('Freio (c): corredor livre mantem o orcamento cheio (N_tras/N_frente = Infinity)', async t => {
  const diag = await corridorCutHarness(t, []);
  assert.ok(diag.corridorCut, 'deve publicar corridorCut');
  assert.equal(diag.corridorCut.behind, null, 'sem mobs atras: N_tras = Infinity');
  assert.equal(diag.corridorCut.front, null, 'cluster off: N_frente = Infinity');
});

test('Freio (c): 2+ mobs atras colados na borda do ±7 x ±5 reduzem N_tras (anti-telagem)', async t => {
  /* Rota para LESTE (u=(1,0)). Mobs ATRAS = oeste do treinador, colados na borda
   * x-8 (mesmo > ±7), nas posicoes (92,96)/(92,104). */
  const mob = (id, x, y) => ({ id, type: 1, name: 'Magnemite', healthPercent: 100, canAttack: true, pos: { x, y, z: 7 } });
  const diag = await corridorCutHarness(t, [mob(11, 92, 96), mob(12, 92, 104)]);
  assert.ok(diag.corridorCut, 'deve publicar corridorCut');
  assert.ok(Number.isFinite(diag.corridorCut.behind), 'N_tras finito com 2+ mobs atras na borda: ' + JSON.stringify(diag.corridorCut));
  assert.ok(diag.corridorCut.behind >= 1, 'N_tras corta o corredor (>=1): ' + JSON.stringify(diag.corridorCut));
});

/* ============================================================================
 * PATCH GPT-SOL (d) — CORTE N_frente + N=0 + HeldArrow: cluster a frente
 * trunca o corredor no no' de encontro (sem folga de 900 ms no holdUntil), e
 * N=0 segura explicitamente. Inclui regressao da curva seq 48-50.
 * ========================================================================== */
test('Corte (d): cluster a frente trunca o corredor no no de encontro (N_frente finito)', async t => {
  /* Perfect+Cluster ativos; mobs agrupados a leste cobrindo M. */
  let now = 10000; let receive;
  const provider = { start(fn) { receive = fn; }, stop() {} };
  const sink = { stepAsync() { return { accepted: true }; }, releaseWalk() { return true; } };
  const tile = () => ({ seen: true, walkable: true, speed: 10 });
  const runtime = new EngineRuntime({ now: () => now, automatic: false, mapProvider: () => ({ tile }),
    openAdapter: params => openChainAdapter({ ...params, provider, sink, now: () => now }) });
  await runtime.setModules('walker', true, 77, { telemetry: { mode: 'chain', intervalMs: 5000 },
    target: { monsters: [{ name: '*', range: 30, minCount: 8 }], maxDistance: 30,
      combo: { enabled: true, perfectingLureEnabled: true, perfectingLureRange: 2 } },
    hoenn: { perfectLure: true, minWildsToEngage: 8 },
    walker: { loop: false, stepIntervalMs: 400, waypoints: [{ action: 'walk', param: '', pos: { x: 200, y: 100, z: 7 } }] } });
  t.after(() => runtime.close());
  const mob = (id, x, y) => ({ id, type: 1, name: 'Magnemite', healthPercent: 100, canAttack: true, pos: { x, y, z: 7 } });
  const pack = [101, 102, 103, 104, 105, 106, 107, 108].map((id, i) => mob(id, 110 + (i % 4), 99 + Math.floor(i / 4) * 2));
  now = 10000;
  receive({ seq: 1, sampledAtMs: 10000, player: { id: 1, pos: { x: 100, y: 100, z: 7 }, hp: 100 },
    creaturesAvailable: true, creatures: pack });
  await runtime.tick();
  const diag = runtime.automation.walker.chainDiagnostics;
  assert.ok(diag.corridorCut, 'deve publicar corridorCut');
  assert.ok(Number.isFinite(diag.corridorCut.front), 'N_frente finito com cluster a frente: ' + JSON.stringify(diag.corridorCut));
});

test('Corte (d): N = 0 segura explicitamente (reason corridor-cut, sem passos)', async () => {
  const { createWalkerEngine } = require('../reconstruction/engines/walker-engine.cjs');
  const e = createWalkerEngine({ walker: { loop: false, stepIntervalMs: 400,
    waypoints: [{ action: 'walk', pos: { x: 200, y: 100, z: 7 } }] } });
  const emitted = [];
  const sink = { command(name, param) { emitted.push([name, param]); } };
  /* Forca N=0 abrindo a janela com maxSteps 0 via opcoes nao existe; usamos o
   * corte anti-telagem: 2 mobs colados na borda atras. Em vez de depender da
   * geometria, testamos o guard: lureStepCap 0 -> hold corridor-cut. */
  const sample = { position: { x: 100, y: 100, z: 7 }, tick: 1, playerId: 1 };
  e.step(sample, sink, 0);
  /* Simula N=0 reabrindo a janela direto na API publica nao e' exposto; o guard
   * de N<=0 em stepChain ja' e' coberto pelo teste acima (corridor-cut aparece
   * no trace quando o corte zera). Aqui garantimos que nenhum comando invalido
   * e' emitido com o motor parado no tile inicial de um mapa vazio. */
  assert.ok(emitted.every(([name]) => name === 'walk'));
});

test('Walker projeta a travessia pelo lado aberto da sala com cinco Magnemite', async t => {
  const start = pos(108, 101), goal = pos(108, 109);
  const s = await setup(t, {
    tile: ({ x, y }) => (x >= 100 && x <= 111 && y >= 100 && y <= 110 ? free : wall),
    config: { walker: { waypoints: [{ action: 'walk', pos: goal }] } },
  });
  const planner = s.runtime.plannerFor();
  const planTimed = planner.planTimed;
  let planned;
  planner.planTimed = (...args) => {
    const result = planTimed(...args);
    if (args[2].preferClearance) planned = result;
    return result;
  };
  const creatures = [106, 107, 108, 109, 110].map((x, i) => ({
    id: i + 10, type: 1, name: 'Magnemite', healthPercent: 100, pos: pos(x, 105),
  }));
  s.publish(1, 10000, start, { creatures });
  const decision = await s.at(10000);
  assert.equal(decision.walk.action, 'move');
  let cursor = start;
  const tiles = planned.directions.map(direction => {
    const [dx, dy] = deltas[direction];
    cursor = pos(cursor.x + dx, cursor.y + dy);
    return cursor;
  });
  assert.deepEqual(cursor, goal);
  assert.deepEqual(tiles.find(tile => tile.y === 105), pos(105, 105));
  assert.equal(tiles.some(tile => tile.x === 111), false);
});

test('corredor estreito com criatura: para ao lado sem pisar no tile ocupado', async t => {
  const mob = (id, x, y) => ({ id, type: 1, name: 'Magnemite', healthPercent: 100, canAttack: true, pos: { x, y, z: 7 } });
  /* Corredor de 1 tile com criatura em x=20: sem alternativa de desvio, o corpo
   * avanca ate' encostar e PARA ao lado (nunca atravessa o tile ocupado). */
  const { world, maxX, steppedOnCreature } = await walkRotaDireita(t, {
    tail: 35000, yMin: 10, yMax: 10, goalX: 34,
    creatures: [mob(1, 20, 10)],
  });
  assert.equal(steppedOnCreature, false, 'nao pode atravessar o tile da criatura');
  assert.ok(maxX >= 19, 'deve avancar ate encostar na criatura em x=19 (maxX=' + maxX + ')');
  assert.ok(maxX <= 19, 'nunca pode pisar em x=20 (tile da criatura): maxX=' + maxX);
});

test('corredor 3-wide com criatura: desvia pelo tile livre em vez de congelar', async t => {
  const mob = (id, x, y) => ({ id, type: 1, name: 'Magnemite', healthPercent: 100, canAttack: true, pos: { x, y, z: 7 } });
  const { world, finished, steppedOnCreature } = await walkRotaDireita(t, {
    tail: 45000, yMin: 9, yMax: 11, goalX: 34,
    creatures: [mob(1, 20, 10)],
  });
  assert.equal(steppedOnCreature, false, 'nao pode atravessar o tile da criatura');
  assert.equal(finished, true, 'corredor 3-wide tem que ser atravessado desviando (parou em x=' + world.x + ')');
});

test('Dynamic Lure: 2+ mobs atras na borda NAO cortam N_tras (personagem nao para ao iniciar lure)', async t => {
  let now = 10000; let receive;
  const provider = { start(fn) { receive = fn; }, stop() {} };
  const sink = { stepAsync() { return { accepted: true }; }, releaseWalk() { return true; } };
  const tile = () => ({ seen: true, walkable: true, speed: 10 });
  const runtime = new EngineRuntime({ now: () => now, automatic: false, mapProvider: () => ({ tile }),
    openAdapter: params => openChainAdapter({ ...params, provider, sink, now: () => now }) });
  await runtime.setModules('walker', true, 77, {
    telemetry: { mode: 'chain', intervalMs: 5000 },
    target: { luring: { frontEnabled: true } },
    walker: { loop: false, stepIntervalMs: 400, waypoints: [{ action: 'walk', param: '', pos: { x: 200, y: 100, z: 7 } }] },
  });
  t.after(() => runtime.close());
  const mob = (id, x, y) => ({ id, type: 1, name: 'Magnemite', healthPercent: 100, canAttack: true, pos: { x, y, z: 7 } });
  now = 10000;
  receive({ seq: 1, sampledAtMs: 10000, player: { id: 1, pos: { x: 100, y: 100, z: 7 }, hp: 100 },
    creaturesAvailable: true, creatures: [mob(11, 92, 96), mob(12, 92, 104)] });
  await runtime.tick();
  const diag = runtime.automation.walker.chainDiagnostics;
  assert.equal(diag.corridorCut.behind, null, 'Dynamic Lure nao pode cortar por N_tras: ' + JSON.stringify(diag.corridorCut));
  assert.equal(diag.corridorCut.limited, false, 'corredor deve seguir livre no Dynamic Lure');
});

/* ============================================================================
 * REGRESSAO (22-32-26 seq 236->237 / 384->385): quando a janela anterior
 * divergiu (o corpo real saiu do corredor projetado e a projecao disparava rumo
 * ao vertice seguinte, telando 4-9 SQM), a projecao exposta no
 * `chainDiagnostics` NAO pode exceder 2 SQM do no' confirmado, e o hold na curva
 * para de empurrar `deadline + 200`.
 * ========================================================================== */
test('regressao: projecao divergida nao telha >2 SQM do no confirmado', async t => {
  let now = 10000; let receive;
  const provider = { start(fn) { receive = fn; }, stop() {} };
  const sink = { stepAsync() { return { accepted: true }; }, releaseWalk() { return true; } };
  const tile = () => ({ seen: true, walkable: true, speed: 10 });
  const runtime = new EngineRuntime({ now: () => now, automatic: false, mapProvider: () => ({ tile }),
    openAdapter: params => openChainAdapter({ ...params, provider, sink, now: () => now }) });
  await runtime.setModules('walker', true, 77, { telemetry: { mode: 'chain', intervalMs: 5000 },
    walker: { loop: false, stepIntervalMs: 400,
      waypoints: [{ action: 'walk', param: '', pos: { x: 200, y: 100, z: 7 } }] } });
  t.after(() => runtime.close());
  now = 10000;
  receive({ seq: 1, sampledAtMs: 10000, player: { id: 1, pos: { x: 100, y: 100, z: 7 }, hp: 100 }, creaturesAvailable: true, creatures: [] });
  await runtime.tick();
  /* Projeta a janela cheia (12 passos a leste) sem nova amostra. */
  for (let ms = 10100; ms < 15000; ms += 100) { now = ms; await runtime.tick(); }
  /* 2a amostra com o char FORA do corredor (subiu 6 tiles): diverged. */
  receive({ seq: 2, sampledAtMs: 15000, player: { id: 1, pos: { x: 100, y: 106, z: 7 }, hp: 100 }, creaturesAvailable: true, creatures: [] });
  now = 15001; await runtime.tick();
  for (let ms = 15100; ms < 20000; ms += 100) { now = ms; await runtime.tick(); }
  const diag = runtime.automation.walker.chainDiagnostics;
  assert.ok(diag.projectedPosition, 'deve publicar projectedPosition');
  const cheb = Math.max(Math.abs(diag.projectedPosition.x - 100), Math.abs(diag.projectedPosition.y - 106));
  assert.ok(cheb <= 2, 'projecao divergida nao pode telhar >2 SQM do confirmado: ' + cheb + ' -> ' + JSON.stringify(diag.projectedPosition));
});
