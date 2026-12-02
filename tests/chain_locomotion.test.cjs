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
        combo: { enabled: true, sequenceText: '!autocombo', perfectingLureEnabled: true, perfectingLureRange: 2 },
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
        healing: { player: { id: 1, hp: 10, pos: observed } },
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
  const runtime = new EngineRuntime({
    now: () => now, automatic: false,
    mapProvider: () => ({ tile: options.tile ?? (() => ({ ...free, speed: 10 })) }),
    openAdapter: params => openChainAdapter({ ...params, provider, sink, now: () => now }),
  });
  const waypoints = options.route.map(([x, y]) => ({ action: 'walk', param: '', pos: { x, y, z: 7 } }));
  await runtime.setModules('walker', true, 77, {
    telemetry: { mode: 'chain', intervalMs: 5000 },
    walker: { loop: options.loop === true, stepIntervalMs: 400, waypoints },
  });
  testContext.after(() => runtime.close());
  let world = { x: options.route[0][0], y: options.route[0][1], z: 7 };
  let tecla = null;            // direção afundada agora
  let venceEm = -Infinity;     // quando a tecla sobe (hold expira)
  let proximoPassoEm = now;    // próximo SQM do cliente
  const movimentos = [];

  receive({ seq: 1, sampledAtMs: 10000, player: { id: 1, pos: { ...world }, hp: 100 },
    creaturesAvailable: true, creatures: [] });
  for (let ms = 10000; ms < 10000 + options.tail; ms += 50) {
    now = ms;
    await runtime.tick();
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
    if (ms % 5000 === 0 && ms > 10000) {
      receive({ seq: ms / 5000 + 1, sampledAtMs: ms, player: { id: 1, pos: { ...world }, hp: 100 },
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
  return { comandos, movimentos, world, runtime, buracos, maiorBuraco };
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
