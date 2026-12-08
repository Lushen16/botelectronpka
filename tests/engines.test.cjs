'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createAutomation, createRecorder, createProtocolSink, gateReason } = require('../reconstruction/automation.cjs');
const { createWalkerEngine } = require('../reconstruction/engines/walker-engine.cjs');
const { createPathPlanner } = require('../reconstruction/pathfinder.cjs');
const { createTargetEngine, findBestTile, countFreeSurrounding, effectiveFinishThreshold, isShiny, selectCluster, clusterTargetFor, clusterConvergenceWaitMs, highestPriorityIds } = require('../reconstruction/engines/target-engine.cjs');
const { pickLureOrderTile } = require('../reconstruction/engines/lure-engine.cjs');
const { createHealerEngine } = require('../reconstruction/engines/healer-engine.cjs');
const { DIRECTIONS } = require('../reconstruction/engines/shared.cjs');
const { mergeCreatureSnapshot, createCreatureSource } = require('../tools/creature_bridge.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const config = (patch = {}) => ({
  target: { combo: { enabled: false, sequenceText: '', stepDelay: 250 }, healSkill: {}, lureSkill: {}, ...patch.target },
  hoenn: { perfectLure: false, minWildsToEngage: 0, potionHpPercent: 0, useMedicine: false, ...patch.hoenn },
  healer: { healHpPercent: 0, ...patch.healer },
  /* `stepIntervalMs: 0`: a maioria destes testes avanca o relogio em 100 ms,
   * abaixo do piso de 406 ms medido no cliente real. O piso tem teste proprio
   * mais abaixo ("piso de cadencia..."), onde ele fica LIGADO de proposito. */
  walker: { loop: true, stepIntervalMs: 0, waypoints: [], ...patch.walker },
});

const roster = [{ slot: 1, uuid: 'uuid-1', name: 'Charizard' }];
const creature = (id, x, y, patch = {}) => ({ id, name: 'Wild', type: 1, healthPercent: 100, canAttack: true, pos: { x, y, z: 7 }, ...patch });

function snapshot(telemetry = {}, patch = {}) {
  return {
    pid: 10, online: true, stale: false, error: null, authExpired: false, ageMs: 30, paused: false,
    runtime: { modules: [], pid: null, paused: false },
    telemetry: {
      schema: 2, nativeVerified: true, pulseVersion: 3, tick: 1, playerId: 1, fightMode: 0, chaseMode: 0,
      clockMs: 0, position: { x: 100, y: 100, z: 7 }, activeSlot: 1, moves: [], nativeSequence: [],
      pokemonName: 'Charizard', comboPokemonName: 'Charizard', conditionEvents: true, conditionsKnown: true,
      conditions: [], roster, creatures: [], items: [], tiles: [], healthPercent: 100,
      ...telemetry,
    },
    ...patch,
  };
}

test('explicit creature frames bypass supplemental sources and blind is not zero', () => {
  const automation = createAutomation(config(), { now: () => 1000, creatureSource: assert.fail });
  const sink = createRecorder();
  const unavailable = automation.tick(snapshot({ creaturesAvailable: false, creatures: [creature(8,101,100)] }), sink);
  assert.equal(unavailable.detected, null);
  assert.equal(automation.state.creaturesAvailable, false);
  assert.deepEqual(sink.events, []);
  const empty = automation.tick(snapshot({ creaturesAvailable: true, creatures: [] }), sink);
  assert.equal(empty.fight.reason, 'no-creature');
  assert.equal(automation.state.creaturesAvailable, true);
});

test('readiness gates block every engine before sending', () => {
  const automation = createAutomation(config(), { now: () => 1000 });
  for (const patch of [{ online: false }, { stale: true }, { error: 'x' }, { authExpired: true },
    { ageMs: 1001 }, { paused: true }, { runtime: { paused: true, modules: ['target'], pid: 10 } },
    { telemetry: { nativeVerified: false } }, { telemetry: { pulseVersion: 2 } },
    { runtime: { modules: ['target'], pid: 11 } },
    { telemetry: { position: { x: 0, y: 0, z: 0 } } },
    { telemetry: { position: { x: 65535, y: 65535, z: 255 } } }]) {
    const recorder = createRecorder();
    const result = automation.tick(snapshot({ creatures: [creature(1, 101, 100)] }, patch), recorder);
    assert.equal(result.status, 'blocked');
    assert.deepEqual(recorder.events, []);
  }
  assert.equal(gateReason(snapshot()), null);
  /* Sentinelas tem motivo declarado, nao `null`: o gate precisa recusar antes
   * de o walker ver a posicao falsa. */
  assert.equal(gateReason(snapshot({ position: { x: 0, y: 0, z: 0 } })), 'no-position');
  assert.equal(gateReason(snapshot({ position: { x: 65535, y: 65535, z: 255 } })), 'no-position');
  /* (0,0,x) parcial e' coordenada real (waypoint 0,0 e' valido). */
  assert.equal(gateReason(snapshot({ position: { x: 0, y: 1, z: 7 } })), null);
});

test('walker steps one tile per tick and reports the direction', () => {
  const engine = createWalkerEngine(config({ walker: { waypoints: [{ action: 'walk', pos: { x: 103, y: 100, z: 7 } }] } }));
  const recorder = createRecorder();
  const first = engine.step({ position: { x: 100, y: 100, z: 7 } }, recorder, 0);
  assert.deepEqual(first.emitted, [['walk', DIRECTIONS.east]]);
  const second = engine.step({ position: { x: 101, y: 100, z: 7 } }, recorder, 100);
  assert.deepEqual(second.emitted, [['walk', DIRECTIONS.east]]);
  const arrived = engine.step({ position: { x: 103, y: 100, z: 7 } }, recorder, 200);
  assert.equal(arrived.action, 'advance');
  assert.deepEqual(recorder.events.map(event => [event.name, event.parameter]), [['walk', 1], ['walk', 1]]);
});

test('walker accepts a diagonal tile after approaching a regular waypoint', () => {
  const engine = createWalkerEngine(config({ walker: { waypoints: [
    { action: 'walk', pos: { x: 103, y: 101, z: 7 } },
    { action: 'walk', pos: { x: 103, y: 100, z: 7 } },
  ] } }));
  const recorder = createRecorder();
  engine.step({ position: { x: 100, y: 100, z: 7 } }, recorder, 0);
  const adjacent = { position: { x: 102, y: 100, z: 7 } };
  const result = engine.step(adjacent, recorder, 100);
  assert.equal(result.reason, 'arrived-within-one-tile');
  assert.equal(result.index, 1);
  assert.deepEqual(result.emitted, []);
  assert.deepEqual(engine.step(adjacent, recorder, 200).emitted, [['walk', DIRECTIONS.east]]);
});

test('one-tile tolerance does not advance special waypoints or apply across floors', () => {
  for (const [action, z] of [['stairs', 7], ['box', 7], ['safespot', 7], ['walk', 8]]) {
    const engine = createWalkerEngine(config({ walker: { waypoints: [
      { action, pos: { x: 102, y: 100, z } },
    ] } }));
    const recorder = createRecorder();
    engine.step({ position: { x: 100, y: 100, z: 7 } }, recorder, 0);
    assert.deepEqual(engine.step({ position: { x: 101, y: 100, z: 7 } }, recorder, 100).emitted,
      [['walk', DIRECTIONS.east]]);
  }
});

test('walker says once per visit, holds waits, and loops the route', () => {
  const engine = createWalkerEngine(config({ walker: { waypoints: [
    { action: 'say', pos: { x: 100, y: 100, z: 7 }, param: 'rota ok' },
    { action: 'wait', pos: { x: 100, y: 100, z: 7 }, param: 500 },
  ] } }));
  const recorder = createRecorder();
  assert.deepEqual(engine.step({ position: { x: 100, y: 100, z: 7 } }, recorder, 0).emitted, [['talk', 'rota ok']]);
  assert.equal(engine.step({ position: { x: 100, y: 100, z: 7 } }, recorder, 100).reason, 'wait');
  assert.equal(engine.step({ position: { x: 100, y: 100, z: 7 } }, recorder, 700).action, 'advance');
  assert.deepEqual(engine.step({ position: { x: 100, y: 100, z: 7 } }, recorder, 800).emitted, [['talk', 'rota ok']]);
  assert.equal(engine.step({ position: { x: 100, y: 100, z: 7 } }, recorder, 900).reason, 'wait');
  assert.equal(recorder.events.filter(event => event.name === 'talk').length, 2);
});

test('walker waits for a floor change on stairs and fails over', () => {
  const route = { loop: false, waypoints: [{ action: 'stairs', pos: { x: 100, y: 100, z: 7 } }] };
  const changed = createWalkerEngine(config({ walker: route }));
  const recorder = createRecorder();
  assert.equal(changed.step({ position: { x: 100, y: 100, z: 7 } }, recorder, 0).reason, 'stairs');
  assert.equal(changed.step({ position: { x: 100, y: 100, z: 7 } }, recorder, 1000).reason, 'stairs');
  const done = changed.step({ position: { x: 100, y: 100, z: 8 } }, recorder, 1100);
  assert.equal(done.action, 'done');
  assert.equal(done.reason, 'stairs');
  const stale = createWalkerEngine(config({ walker: route }));
  assert.equal(stale.step({ position: { x: 100, y: 100, z: 7 } }, createRecorder(), 0).reason, 'stairs');
  const timedOut = stale.step({ position: { x: 100, y: 100, z: 7 } }, createRecorder(), 6000);
  assert.equal(timedOut.action, 'done');
  assert.equal(timedOut.reason, 'stairs-timeout');
});

test('walking out of sync targets the nearest waypoint', () => {
  const engine = createWalkerEngine(config({ walker: { startNearestWaypoint: true, waypoints: [
    { action: 'walk', pos: { x: 150, y: 150, z: 7 } },
    { action: 'walk', pos: { x: 101, y: 100, z: 7 } },
  ] } }));
  const recorder = createRecorder();
  const result = engine.step({ position: { x: 100, y: 100, z: 7 } }, recorder, 0);
  assert.equal(result.index, 1);
  assert.deepEqual(result.emitted, [['walk', DIRECTIONS.east]]);
});

test('startNearest: desempate Euclidiano prefere o waypoint ABERTO (nao o atras do pilar)', () => {
  /* (2968,2304): wp[8]=(2971,2305) atras de pilar (Euclidiana 3.16);
   * wp[9]=(2968,2301) aberto (Euclidiana 3.00). Chebyshev empatava em 3 e o
   * `<` pegava o atras da parede. SEM mapa (fallback Euclidiano) deve escolher 9. */
  const engine = createWalkerEngine(config({ walker: { startNearestWaypoint: true, loop: true, waypoints: [
    { action: 'walk', pos: { x: 2900, y: 2300, z: 7 } },
    { action: 'walk', pos: { x: 2900, y: 2310, z: 7 } },
    { action: 'walk', pos: { x: 2900, y: 2320, z: 7 } },
    { action: 'walk', pos: { x: 2900, y: 2330, z: 7 } },
    { action: 'walk', pos: { x: 2900, y: 2340, z: 7 } },
    { action: 'walk', pos: { x: 2900, y: 2350, z: 7 } },
    { action: 'walk', pos: { x: 2900, y: 2360, z: 7 } },
    { action: 'walk', pos: { x: 2900, y: 2370, z: 7 } },
    { action: 'walk', pos: { x: 2971, y: 2305, z: 7 } }, // atras do pilar
    { action: 'walk', pos: { x: 2968, y: 2301, z: 7 } }, // aberto
  ] } }));
  const recorder = createRecorder();
  const result = engine.step({ position: { x: 2968, y: 2304, z: 7 } }, recorder, 0);
  assert.equal(result.index, 9, 'deve escolher o waypoint aberto (2968,2301), nao o atras do pilar (2971,2305)');
});

test('startNearest com mapa A*: rota bloqueada (parede) descarta o waypoint atras dela', () => {
  /* Sem mapa, wp[8]=(2970,2304) tem distancia Euclidiana 2.0 vs 5.0 de
   * wp[9]=(2968,2299) e vence. Com o planejador A* real e um anel de parede
   * isolando (2970,2304), o mapa descarta 8 (inalcancavel) e escolhe 9. */
  const blocked = { x: 2970, y: 2304, z: 7 };
  const isRingWall = p => p.z === 7
    && !(p.x === blocked.x && p.y === blocked.y)
    && Math.abs(p.x - blocked.x) <= 1 && Math.abs(p.y - blocked.y) <= 1;
  const map = { tile: p => (isRingWall(p) ? { seen: true, walkable: false } : { seen: true, walkable: true, speed: 10 }) };
  const waypoints = [
    { action: 'walk', pos: { x: 2900, y: 2300, z: 7 } },
    { action: 'walk', pos: { x: 2900, y: 2310, z: 7 } },
    { action: 'walk', pos: { x: 2900, y: 2320, z: 7 } },
    { action: 'walk', pos: { x: 2900, y: 2330, z: 7 } },
    { action: 'walk', pos: { x: 2900, y: 2340, z: 7 } },
    { action: 'walk', pos: { x: 2900, y: 2350, z: 7 } },
    { action: 'walk', pos: { x: 2900, y: 2360, z: 7 } },
    { action: 'walk', pos: { x: 2900, y: 2370, z: 7 } },
    { action: 'walk', pos: blocked }, // mais perto em linha reta (2.0), mas cercado por parede
    { action: 'walk', pos: { x: 2968, y: 2299, z: 7 } }, // aberto (Euclidiana 5.0)
  ];
  const noMapEngine = createWalkerEngine(config({ walker: { startNearestWaypoint: true, loop: true, waypoints } }));
  assert.equal(noMapEngine.step({ position: { x: 2968, y: 2304, z: 7 } }, createRecorder(), 0).index, 8,
    'sem mapa, o menor Euclidiano (2.0) deve apontar para wp[8]');

  const planner = createPathPlanner({ getMap: () => map });
  const mapEngine = createWalkerEngine(config({ walker: { startNearestWaypoint: true, loop: true, waypoints } }), { stepPlanner: planner });
  const result = mapEngine.step({ position: { x: 2968, y: 2304, z: 7 } }, createRecorder(), 0);
  assert.equal(result.index, 9, 'com mapa A*, o waypoint cercado por parede deve ser descartado');
});

test('startNearest com mapa A*: custo temporal do terreno vence menos passos em tile lento', () => {
  /* (100,100,7): wp[0]=(102,100,7) fica a apenas 2 passos, mas sobre piso lento
   * (speed=20 => fator 2 => 1600 ms). wp[1]=(100,103,7) fica a 3 passos rapidos
   * (speed=10 => fator 1 => 1200 ms). Exige `timed.cost` real de `pathfinder.cjs`. */
  const planner = createPathPlanner({
    getMap: () => ({
      tile: p => {
        if (p.z !== 7) return { seen: true, walkable: false };
        if (p.x >= 101 && p.x <= 103 && (p.y === 99 || p.y === 101)) return { seen: true, walkable: false };
        if (p.x === 103 && p.y === 100) return { seen: true, walkable: false };
        if ((p.x === 101 || p.x === 102) && p.y === 100) return { seen: true, walkable: true, speed: 20 };
        return { seen: true, walkable: true, speed: 10 };
      },
    }),
  });
  const timedSlow = planner.planTimed({ x: 100, y: 100, z: 7 }, { x: 102, y: 100, z: 7 }, { cardinalStepMs: 400, diagonalStepMs: 600 });
  const timedFast = planner.planTimed({ x: 100, y: 100, z: 7 }, { x: 100, y: 103, z: 7 }, { cardinalStepMs: 400, diagonalStepMs: 600 });
  assert.ok(Number.isFinite(timedSlow?.cost) && Number.isFinite(timedFast?.cost), 'pathfinder.planTimed deve expor cost');
  assert.ok(timedSlow.cost > timedFast.cost, `custo lento (${timedSlow.cost}) deve superar rapido (${timedFast.cost})`);

  const engine = createWalkerEngine(config({ walker: { startNearestWaypoint: true, loop: true, stepIntervalMs: 400, waypoints: [
    { action: 'walk', pos: { x: 102, y: 100, z: 7 } },
    { action: 'walk', pos: { x: 100, y: 103, z: 7 } },
  ] } }), { stepPlanner: planner });
  const result = engine.step({ position: { x: 100, y: 100, z: 7 } }, createRecorder(), 0);
  assert.equal(result.index, 1, 'deve escolher wp[1] de menor custo temporal (1200 ms vs 1600 ms)');
});

test('startNearest prioriza waypoint no MESMO andar z antes de outros andares', () => {
  const engine = createWalkerEngine(config({ walker: { startNearestWaypoint: true, loop: true, waypoints: [
    { action: 'walk', pos: { x: 100, y: 100, z: 8 } }, // mesmo (x,y), andar ERRADO, mais perto em plano
    { action: 'walk', pos: { x: 104, y: 100, z: 7 } }, // andar CORRETO, um pouco mais longe
  ] } }));
  const recorder = createRecorder();
  const result = engine.step({ position: { x: 100, y: 100, z: 7 } }, recorder, 0);
  assert.equal(result.index, 1, 'deve escolher o waypoint do andar do personagem (z=7), nao o z=8');
});

test('reselectNearest reinicia o cursor e mantem timing calibrado', () => {
  const engine = createWalkerEngine(config({ walker: { startNearestWaypoint: true, loop: true, waypoints: [
    { action: 'walk', pos: { x: 130, y: 100, z: 7 } },
    { action: 'walk', pos: { x: 200, y: 200, z: 7 } },
  ] } }));
  const recorder = createRecorder();
  engine.step({ position: { x: 100, y: 100, z: 7 } }, recorder, 0);
  assert.equal(engine.reselectNearest(), true, 'reselectNearest deve agir com startNearestWaypoint');
  const result = engine.step({ position: { x: 199, y: 199, z: 7 } }, recorder, 100);
  assert.equal(result.index, 1, 'apos reselect, inicia no waypoint mais proximo (200,200)');
});

test('reselectNearest e no-op quando startNearestWaypoint esta desligado', () => {
  const engine = createWalkerEngine(config({ walker: { loop: true, waypoints: [
    { action: 'walk', pos: { x: 130, y: 100, z: 7 } },
  ] } }));
  assert.equal(engine.reselectNearest(), false);
});

test('reselectNearest limpa pendingStairs, saidIndex e contadores ao retomar em outro ponto', () => {
  const engine = createWalkerEngine(config({ walker: { startNearestWaypoint: true, loop: true, waypoints: [
    { action: 'stairs', param: 'east', pos: { x: 100, y: 100, z: 7 } },
    { action: 'walk', pos: { x: 200, y: 200, z: 7 } },
  ] } }));
  const recorder = createRecorder();
  const enterStairs = engine.step({ position: { x: 100, y: 100, z: 7 } }, recorder, 0);
  assert.equal(enterStairs.reason, 'stairs-stepping');
  assert.ok(engine.state.pendingStairs, 'deve armar pendingStairs no waypoint stairs');

  assert.equal(engine.reselectNearest(), true);
  assert.equal(engine.state.pendingStairs, null, 'reselectNearest deve limpar pendingStairs');

  const resumed = engine.step({ position: { x: 199, y: 199, z: 7 } }, recorder, 10000);
  assert.equal(resumed.action, 'move');
  assert.equal(resumed.index, 1);
  assert.notEqual(resumed.reason, 'stairs-timeout');
});

test('target ignores non-attackable and blacklisted creatures and prioritises shiny', () => {
  const engine = createTargetEngine(config({ target: { shinyPriorityEnabled: true, ignoredCreaturesText: 'boss' } }));
  const recorder = createRecorder();
  const telemetry = {
    position: { x: 100, y: 100, z: 7 }, activeSlot: 1, roster, pokemonName: 'Charizard', healthPercent: 100,
    creatures: [
      creature(1, 101, 100, { canAttack: false }),
      creature(2, 100, 100, { name: 'Boss' }),
      creature(3, 105, 100),
      creature(4, 103, 100, { shinyIcon: 1 }),
    ],
  };
  const result = engine.step(telemetry, recorder, 0);
  assert.equal(result.targetId, 4);
  assert.deepEqual(recorder.events[0], { name: 'attack', parameter: 4 });
});

test('perfect lure holds fire below the minimum and attacks at the threshold', () => {
  const engine = createTargetEngine(config({ hoenn: { perfectLure: true, minWildsToEngage: 11 } }));
  const recorder = createRecorder();
  const pool = count => Array.from({ length: count }, (_, index) => creature(10 + index, 101 + (index % 3), 101));
  const base = { position: { x: 100, y: 100, z: 7 }, activeSlot: 1, roster, pokemonName: 'Charizard', healthPercent: 100 };
  assert.equal(engine.step({ ...base, creatures: pool(6) }, recorder, 0).action, 'luring');
  assert.deepEqual(recorder.events, []);
  const engaged = engine.step({ ...base, creatures: pool(11) }, recorder, 100);
  assert.equal(engaged.action, 'attack');
  assert.equal(recorder.events[0].name, 'attack');
});

test('combo follows the sequence with identity guard and step delay', () => {
  const engine = createTargetEngine(config({ target: { combo: { enabled: true, sequenceText: 'm1, m2', stepDelay: 250 } } }));
  const recorder = createRecorder();
  const telemetry = { position: { x: 100, y: 100, z: 7 }, activeSlot: 1, roster, pokemonName: 'Charizard', healthPercent: 90,
    creatures: [creature(7, 101, 100)] };
  engine.step(telemetry, recorder, 0);
  assert.deepEqual(recorder.events.map(event => event.name), ['attack', 'talk']);
  assert.deepEqual(recorder.events[1].extra, { expectedUuid: 'uuid-1', attackTargetId: 7 });
  engine.step(telemetry, recorder, 100);
  assert.equal(recorder.events.length, 2, 'step delay must hold the second skill');
  engine.step(telemetry, recorder, 300);
  assert.equal(recorder.events[2].parameter, 'm2');
  assert.equal(engine.step(telemetry, recorder, 4000).reason, 'combo-done');
});

test('combo emergency gate uses the schema target.lowHpComboPercent path', () => {
  const engine = createTargetEngine(config({ target: { lowHpComboPercent: 50,
    combo: { enabled: true, sequenceText: 'm1', stepDelay: 250 } } }));
  const recorder = createRecorder();
  const telemetry = { position: { x: 100, y: 100, z: 7 }, activeSlot: 1, roster, pokemonName: 'Charizard',
    creatures: [creature(7, 101, 100)] };
  assert.equal(engine.step({ ...telemetry, healthPercent: 90 }, recorder, 0).reason, 'low-hp-gate');
  assert.deepEqual(recorder.events.map(event => event.name), ['attack']);
  engine.step({ ...telemetry, healthPercent: 40 }, recorder, 250);
  assert.deepEqual(recorder.events.map(event => [event.name, event.parameter]), [['attack', 7], ['talk', 'm1']]);
});

test('combo waits lureDelay before the first skill', () => {
  const engine = createTargetEngine(config({ target: { combo: { enabled: true, sequenceText: 'm1',
    stepDelay: 250, lureDelay: 1000 } } }));
  const recorder = createRecorder();
  const telemetry = { position: { x: 100, y: 100, z: 7 }, activeSlot: 1, roster, pokemonName: 'Charizard',
    healthPercent: 90, creatures: [creature(7, 101, 100)] };
  assert.deepEqual(engine.step(telemetry, recorder, 0).emitted, [['attack', 7]]);
  assert.deepEqual(engine.step(telemetry, recorder, 999).emitted, []);
  assert.deepEqual(engine.step(telemetry, recorder, 1000).emitted.at(-1), ['talk', 'm1']);
});

test('combo without an identity guard reports the block instead of sending', () => {
  const engine = createTargetEngine(config({ target: { combo: { enabled: true, sequenceText: 'm1' } } }));
  const recorder = createRecorder();
  const result = engine.step({ position: { x: 100, y: 100, z: 7 }, activeSlot: 0, roster: [], pokemonName: 'Unknown',
    healthPercent: 100, creatures: [creature(7, 101, 100)] }, recorder, 0);
  assert.equal(result.reason, 'missing-uuid');
  assert.deepEqual(recorder.events.map(event => event.name), ['attack']);
});

test('native sequence replaces the configured spellwords', () => {
  const engine = createTargetEngine(config({ target: { combo: { enabled: true, useNativeSequence: true, sequenceText: 'm9' } } }));
  const recorder = createRecorder();
  engine.step({ position: { x: 100, y: 100, z: 7 }, activeSlot: 1, roster, pokemonName: 'Charizard', healthPercent: 100,
    nativeSequence: ['m3'], creatures: [creature(7, 101, 100)] }, recorder, 0);
  assert.deepEqual(recorder.events.map(event => [event.name, event.parameter]), [['attack', 7], ['talk', 'm3']]);
});

test('healer prefers the hotkey, honours cooldown, and only does one action per tick', () => {
  const engine = createHealerEngine({ healer: { healHpPercent: 55, healPokemonName: 'Charizard', healMoveSlot: 1, healResetSlot: 2 },
    hoenn: { potionHpPercent: 60, potionHotkey: 'F1', potionCooldownMs: 5000 } });
  const recorder = createRecorder();
  const telemetry = { healthPercent: 40, ownPokemon: { healthPercent: 40 }, conditions: [], roster, pokemonName: 'Charizard', activeSlot: 1 };
  assert.deepEqual(engine.step(telemetry, recorder, 0).emitted, [['hotkey', 'F1']]);
  assert.deepEqual(engine.step(telemetry, recorder, 400).emitted, [['talk', 'm1']]);
  assert.deepEqual(engine.step(telemetry, recorder, 1500).emitted, [['talk', 'm1']]);
  assert.deepEqual(engine.step({ ...telemetry, healthPercent: 90 }, recorder, 2600).emitted, [['talk', 'm2']]);
  assert.equal(engine.step({ ...telemetry, healthPercent: 90 }, recorder, 3800).emitted.length, 0);
});

test('healer uses medicine for conditions on its own cooldown', () => {
  const engine = createHealerEngine({ healer: { healHpPercent: 0 },
    hoenn: { potionHpPercent: 0, useMedicine: true, medicineHotkey: 'F2' } });
  const recorder = createRecorder();
  const telemetry = { healthPercent: 90, conditions: [{ type: '1', subId: 0 }], roster, pokemonName: 'Charizard', activeSlot: 1 };
  assert.deepEqual(engine.step(telemetry, recorder, 0).emitted, [['hotkey', 'F2']]);
  assert.deepEqual(engine.step(telemetry, recorder, 500).emitted, []);
  assert.deepEqual(engine.step(telemetry, recorder, 1600).emitted, [['hotkey', 'F2']]);
});

test('healer emits a numeric potion for the configured slot and blocks when no channel exists', () => {
  const engine = createHealerEngine({ healer: { healHpPercent: 0 }, hoenn: { potionHpPercent: 60, potionHotkey: '', potionActionBar: 3 } });
  const recorder = createRecorder();
  const telemetry = { healthPercent: 100, ownPokemon: { healthPercent: 50 }, roster };
  assert.deepEqual(engine.step(telemetry, recorder, 0).emitted, [['potion', 3]]);
  const missing = createHealerEngine({ healer: { healHpPercent: 0 }, hoenn: { potionHpPercent: 60, potionHotkey: '', potionActionBar: 0 } });
  const result = missing.step(telemetry, createRecorder(), 0);
  assert.deepEqual(result.emitted, []);
  assert.deepEqual(result.blocked, ['potion-channel-missing']);
});

test('healer requires a hotkey for medicine even with a configured slot', () => {
  const telemetry = { conditions: ['poison'], roster };
  const config = { useMedicine: true, medicineActionBar: 4 };
  const missing = createHealerEngine({ hoenn: config }).step(telemetry, createRecorder(), 0);
  assert.deepEqual(missing.emitted, []);
  assert.ok(missing.blocked.includes('medicine-channel-missing'));
  const configured = createHealerEngine({ hoenn: { ...config, medicineHotkey: 'F4' } });
  assert.deepEqual(configured.step(telemetry, createRecorder(), 0).emitted, [['hotkey', 'F4']]);
});

test('healer swaps back to the return pokemon after the heal cycle', () => {
  const engine = createHealerEngine({ healer: { healHpPercent: 55, healPokemonName: 'Charizard', healMoveSlot: 1, healResetSlot: 2, returnPokemonName: 'Blastoise' },
    hoenn: {} });
  const recorder = createRecorder();
  const party = [{ slot: 1, uuid: 'uuid-1', name: 'Charizard' }, { slot: 2, uuid: 'uuid-2', name: 'Blastoise' }];
  engine.step({ healthPercent: 40, roster: party, pokemonName: 'Blastoise', activeSlot: 2 }, recorder, 0);
  engine.step({ healthPercent: 90, roster: party, pokemonName: 'Charizard', activeSlot: 1 }, recorder, 1000);
  engine.step({ healthPercent: 90, roster: party, pokemonName: 'Charizard', activeSlot: 1 }, recorder, 2000);
  assert.deepEqual(recorder.events.map(event => [event.name, event.parameter]), [['talk', 'm1'], ['talk', 'm2'], ['switchPokemon', 'Blastoise']]);
});

test('automation heals before fighting and walks while luring', () => {
  const configValue = config({
    target: { combo: { enabled: true, sequenceText: 'm1', clusterLureEnabled: false } },
    hoenn: { perfectLure: true, minWildsToEngage: 3, potionHpPercent: 50, potionHotkey: 'F1' },
    walker: { waypoints: [{ action: 'walk', pos: { x: 110, y: 100, z: 7 } }] },
  });
  let clock = 0;
  const automation = createAutomation(configValue, { now: () => clock });
  const recorder = createRecorder();
  const hurt = automation.tick(snapshot({ ownPokemon: { healthPercent: 40 }, creatures: [creature(1, 101, 100), creature(2, 102, 100), creature(3, 103, 100)] }), recorder);
  assert.equal(hurt.status, 'heal');
  clock = 1500;
  const luring = automation.tick(snapshot({ healthPercent: 90, creatures: [creature(1, 101, 100)] }), recorder);
  assert.equal(luring.status, 'luring');
  assert.equal(luring.walk.emitted[0][0], 'walk');
  clock = 3000;
  const fighting = automation.tick(snapshot({ healthPercent: 90, creatures: [creature(1, 101, 100), creature(2, 102, 100), creature(3, 103, 100)] }), recorder);
  assert.equal(fighting.status, 'combat');
});

test('automation resumes walking on the first tick after a distance lure hold', () => {
  let clock = 0;
  const automation = createAutomation(config({
    target: { luring: { enabled: true, maxDistance: 3 } },
    hoenn: { perfectLure: true, minWildsToEngage: 3 },
    walker: { stepIntervalMs: 406, waypoints: [{ action: 'walk', pos: { x: 110, y: 100, z: 7 } }] },
  }), { now: () => clock });

  assert.equal(automation.tick(snapshot()).walk.action, 'move');
  clock = 200;
  const held = automation.tick(snapshot({ tick: 2, creatures: [creature(7, 104, 100)] }));
  assert.equal(held.status, 'lure-hold');
  assert.equal(held.lure.state, 'holding');
  assert.deepEqual(held.walk.emitted, []);

  clock = 500;
  const resumed = automation.tick(snapshot({ tick: 3, creatures: [creature(7, 103, 100)] }));
  assert.equal(resumed.lure.state, 'in-range');
  assert.equal(resumed.walk.action, 'move', resumed.walk.reason);
  assert.equal(resumed.walk.index, 0);
  assert.deepEqual(resumed.walk.emitted, [['walk', DIRECTIONS.east]]);
});

/**
 * ─── CONTEXTO DE LURE PARA O TARGET (auditoria G01, defeito B.4) ───
 *
 * `automation.cjs` passava ao Target `luring: config.target.luring.enabled === true`.
 * Mas `lure-engine.normalizeLuring()` deriva o modo por PRECEDENCIA:
 *   randomEnabled → 'random', frontEnabled → 'dynamic',
 *   enabled → 'distance', senao → 'off'.
 *
 * Com a config real (`enabled:false`, `frontEnabled:true`) o lure roda em
 * 'dynamic' e o Target recebia `luring:false` → `lureSkill` (buff ao lurar)
 * nunca era emitido pelo caminho nativo.
 *
 * Estes testes exercitam o PONTO DE ENTRADA (`createAutomation().tick`), nao a
 * funcao de normalizacao isolada — para provar que o contexto chega ao Target.
 */
const lureSkillConfig = (luringPatch, skillPatch = {}) => config({
  target: {
    monsters: [{ name: 'Wild', range: 20, minCount: 1, priority: 1 }],
    combo: { enabled: false, sequenceText: '', stepDelay: 250 },
    lureSkill: { enabled: true, move: 'm9', hpPercent: 90, ...skillPatch },
    luring: { maxDistance: 8, ...luringPatch },
  },
});

/* Alvo proximo e vida cheia: nada bloqueia a emissao do lureSkill. */
const lureSnapshot = (patch = {}) => snapshot({ healthPercent: 100, creatures: [creature(7, 101, 100)], ...patch });

/* O buff sai como `talk <move>`; `attack` tambem sai, entao procuramos o talk. */
const lureSkillTalks = recorder => recorder.events.filter(e => e.name === 'talk' && e.parameter === 'm9');

test('lure context: all options off sends no lureSkill', () => {
  let clock = 0;
  const automation = createAutomation(lureSkillConfig({ enabled: false, frontEnabled: false, randomEnabled: false }),
    { now: () => clock });
  const recorder = createRecorder();
  automation.tick(lureSnapshot(), recorder);
  assert.equal(lureSkillTalks(recorder).length, 0, 'modo off nao deve buffer');
});

test('lure context: only enabled on (distance) sends lureSkill', () => {
  let clock = 0;
  const automation = createAutomation(lureSkillConfig({ enabled: true, frontEnabled: false, randomEnabled: false }),
    { now: () => clock });
  const recorder = createRecorder();
  automation.tick(lureSnapshot(), recorder);
  assert.equal(lureSkillTalks(recorder).length, 1, 'distance e modo ativo');
});

test('lure context: only frontEnabled on (dynamic) sends lureSkill', () => {
  /* ESTE E' O CASO DA CONFIG REAL: enabled=false + frontEnabled=true.
   * Antes da correcao o Target recebia luring=false e nada saia. */
  let clock = 0;
  const automation = createAutomation(lureSkillConfig({ enabled: false, frontEnabled: true, randomEnabled: false }),
    { now: () => clock });
  const recorder = createRecorder();
  automation.tick(lureSnapshot(), recorder);
  assert.equal(lureSkillTalks(recorder).length, 1, 'dynamic e modo ativo');
});

test('lure context: only randomEnabled on (random) sends lureSkill', () => {
  let clock = 0;
  const automation = createAutomation(lureSkillConfig({ enabled: false, frontEnabled: false, randomEnabled: true }),
    { now: () => clock });
  const recorder = createRecorder();
  automation.tick(lureSnapshot(), recorder);
  assert.equal(lureSkillTalks(recorder).length, 1, 'random e modo ativo');
});

test('lure context: any active option is enough, whatever the precedence', () => {
  /* Precedencia do lure-engine: random > dynamic > distance. O contexto so'
   * precisa responder "existe modo ativo?". Testamos as tres combinacoes. */
  for (const patch of [
    { enabled: true, frontEnabled: true, randomEnabled: true },
    { enabled: false, frontEnabled: true, randomEnabled: true },
    { enabled: true, frontEnabled: false, randomEnabled: true },
    { enabled: true, frontEnabled: true, randomEnabled: false },
  ]) {
    let clock = 0;
    const automation = createAutomation(lureSkillConfig(patch), { now: () => clock });
    const recorder = createRecorder();
    automation.tick(lureSnapshot(), recorder);
    assert.equal(lureSkillTalks(recorder).length, 1, 'combinacao ativa: ' + JSON.stringify(patch));
  }
});

test('lure context: lureSkill respects hp threshold and cooldown', () => {
  let clock = 0;
  const automation = createAutomation(lureSkillConfig({ frontEnabled: true }),
    { now: () => clock });

  /* HP abaixo do limite (90) nao emite. */
  let recorder = createRecorder();
  automation.tick(lureSnapshot({ healthPercent: 50 }), recorder);
  assert.equal(lureSkillTalks(recorder).length, 0, 'hp 50 < 90 nao emite');

  /* HP no limite emite. */
  recorder = createRecorder();
  automation.tick(lureSnapshot({ healthPercent: 95, tick: 2 }), recorder);
  assert.equal(lureSkillTalks(recorder).length, 1, 'hp 95 >= 90 emite');

  /* Cooldown SKILL_RETRY_MS (300): dentro da janela nao repete. */
  clock = 100;
  recorder = createRecorder();
  automation.tick(lureSnapshot({ healthPercent: 95, tick: 3 }), recorder);
  assert.equal(lureSkillTalks(recorder).length, 0, 'dentro do cooldown nao repete');

  /* Passado o cooldown, volta a emitir. */
  clock = 400;
  recorder = createRecorder();
  automation.tick(lureSnapshot({ healthPercent: 95, tick: 4 }), recorder);
  assert.equal(lureSkillTalks(recorder).length, 1, 'apos cooldown emite de novo');
});

test('lure context: disabled lureSkill never emits even with an active lure mode', () => {
  let clock = 0;
  const automation = createAutomation(
    lureSkillConfig({ frontEnabled: true }, { enabled: false }), { now: () => clock });
  const recorder = createRecorder();
  automation.tick(lureSnapshot(), recorder);
  assert.equal(lureSkillTalks(recorder).length, 0, 'lureSkill.enabled=false manda mais');
});

test('walker waits for a new position sample rather than repeating a walk command', () => {
  const engine = createWalkerEngine(config({ walker: { waypoints: [
    { action: 'walk', pos: { x: 104, y: 100, z: 7 } },
  ] } }));
  const recorder = createRecorder();
  const first = { tick: 10, position: { x: 100, y: 100, z: 7 } };
  assert.equal(engine.step(first, recorder, 0).action, 'move');
  for (let now = 100; now <= 700; now += 100) {
    assert.equal(engine.step(first, recorder, now).reason, 'await-position-sample');
  }
  assert.equal(engine.step({ tick: 11, position: { x: 101, y: 100, z: 7 } }, recorder, 800).action, 'move');
  assert.deepEqual(recorder.events.map(event => event.parameter), [DIRECTIONS.east, DIRECTIONS.east]);
  assert.equal(engine.state.index, 0);
});

test('automation resumes the same waypoint once the last enemy disappears after a combo', () => {
  let clock = 0;
  const automation = createAutomation(config({
    target: { combo: { enabled: true, sequenceText: 'm1' } },
    walker: { waypoints: [{ action: 'walk', pos: { x: 110, y: 100, z: 7 } }] },
  }), { now: () => clock });
  assert.equal(automation.tick(snapshot()).walk.action, 'move');
  clock = 1000;
  const fighting = automation.tick(snapshot({ tick: 2, position: { x: 101, y: 100, z: 7 },
    creatures: [creature(1, 102, 100)] }));
  assert.equal(fighting.status, 'combat');
  assert.ok(fighting.emitted.some(([name, parameter]) => name === 'talk' && parameter === 'm1'));
  assert.equal(fighting.walk.action, 'skipped');
  clock = 2000;
  const resumed = automation.tick(snapshot({ tick: 3, position: { x: 101, y: 100, z: 7 } }));
  assert.equal(resumed.status, 'walking');
  assert.equal(resumed.walk.action, 'move');
  assert.equal(resumed.walk.index, 0);
});

test('every emitted command is encodable by the reconstructed protocol', () => {
  const sent = [];
  const sink = createProtocolSink(bytes => sent.push(bytes));
  const engine = createTargetEngine(config({ target: { combo: { enabled: true, sequenceText: 'm1 m2' } } }));
  engine.step({ position: { x: 100, y: 100, z: 7 }, activeSlot: 1, roster, pokemonName: 'Charizard', healthPercent: 100,
    creatures: [creature(7, 101, 100)] }, sink, 0);
  engine.step({ position: { x: 100, y: 100, z: 7 }, activeSlot: 1, roster, pokemonName: 'Charizard', healthPercent: 100,
    creatures: [creature(7, 101, 100)] }, sink, 300);
  const walker = createWalkerEngine(config({ walker: { waypoints: [{ action: 'walk', pos: { x: 101, y: 100, z: 7 } }] } }));
  walker.step({ position: { x: 100, y: 100, z: 7 } }, sink, 400);
  const healer = createHealerEngine({ healer: { healHpPercent: 60, healPokemonName: 'Charizard', healMoveSlot: 1 }, hoenn: {} });
  healer.step({ healthPercent: 30, roster, pokemonName: 'Charizard', activeSlot: 1 }, sink, 500);
  assert.ok(sent.length >= 4);
  for (const bytes of sent) {
    assert.ok(Buffer.isBuffer(bytes));
    assert.equal(bytes.readUInt32LE(0) > 0, true);
    assert.ok(bytes.readUInt32LE(4) >= 1 && bytes.readUInt32LE(4) <= 25);
  }
});

const scannerSnapshot = (creatures, now = 0, patch = {}) => ({
  schema: 2, pid: 10, generatedAt: new Date(now).toISOString(),
  player: { name: 'Player', pos: { x: 100, y: 100, z: 7 } }, creatures, ...patch,
});

test('all F1 through F12 rotate once each and respect range and refreshed HP', () => {
  let now = 0;
  const automation = createAutomation(config({ target: { skills: Array.from({ length: 12 }, (_, index) => ({
    key: `F${index + 1}`, minDistance: 2, maxDistance: 2, onlyIfHpBelow: 50,
  })) } }), { now: () => now });
  assert.deepEqual(automation.tick(snapshot({ creatures: [creature(7, 101, 100)] })).emitted,
    [['attack', 7]]);
  const keys = [];
  for (let index = 0; index < 12; index += 1) {
    const result = automation.tick(snapshot({ creatures: [creature(7, 102, 100, { healthPercent: 10 })] }));
    keys.push(...result.emitted.filter(([name]) => name === 'hotkey').map(([, key]) => key));
    now += 250;
  }
  assert.deepEqual(keys, Array.from({ length: 12 }, (_, index) => `f${index + 1}`));
});

test('scanner snapshots feed the real tick, sticky lock and protocol hotkeys at 250ms', () => {
  let now = 0;
  let scan = scannerSnapshot([creature(7, 102, 100)]);
  const automation = createAutomation(config({ target: { skills: [
    { key: 'F1', cooldownMs: 1000 }, { key: 'F12', cooldownMs: 500 },
  ] } }), { now: () => now, creatureSource: () => scan });
  const bytes = [];
  const sink = createProtocolSink(packet => bytes.push(packet));
  const tick = () => automation.tick(snapshot(), sink);
  assert.deepEqual(tick().emitted, [['attack', 7], ['hotkey', 'f1']]);
  scan = scannerSnapshot([creature(8, 101, 100), creature(7, 103, 100, { healthPercent: 10 })]);
  now = 249;
  assert.deepEqual(tick().emitted, []);
  now = 250;
  assert.deepEqual(tick().emitted, [['hotkey', 'f12']]);
  assert.equal(automation.state.target.targetId, 7);
  now = 500;
  assert.deepEqual(tick().emitted, []);
  now = 750;
  assert.deepEqual(tick().emitted, [['hotkey', 'f12']]);
  now = 1000;
  scan = scannerSnapshot([creature(7, 103, 100, { healthPercent: 0 }), creature(8, 101, 100)], now);
  assert.deepEqual(tick().emitted, [['attack', 8], ['hotkey', 'f1']]);
  assert.deepEqual(bytes.filter(packet => packet.readUInt32LE(4) === 20)
    .map(packet => packet.subarray(24).toString()), ['f1', 'f12', 'f12', 'f1']);
});

test('scanner integration rejects stale, future, foreign, malformed and errored snapshots', () => {
  for (const patch of [{ pid: 11 }, { schema: 1 }, { generatedAt: 'bad' },
    { generatedAt: new Date(1).toISOString() }, { generatedAt: new Date(-1001).toISOString() },
    { creatures: null }, { error: 'scanner failed' },
    { player: { name: 'Player', pos: { x: 100, y: 100, z: 8 } } },
    { player: { name: 'Player', pos: null } },
    { player: { name: 'Other', pos: { x: 100, y: 100, z: 7 } } }]) {
    const automation = createAutomation(config(), { now: () => 0,
      creatureSource: () => scannerSnapshot([creature(7, 101, 100)], 0, patch) });
    const recorder = createRecorder();
    assert.equal(automation.tick(snapshot({ playerName: 'Player' }), recorder).status, 'blocked');
    assert.deepEqual(recorder.events, []);
  }
});

test('scanner failures and native gates never fall back to old creatures or bypass readiness', () => {
  let calls = 0;
  const automation = createAutomation(config(), { now: () => 0, creatureSource: () => {
    calls += 1;
    throw Error('incomplete file');
  } });
  assert.equal(automation.tick(snapshot({}, { online: false })).reason, 'offline');
  assert.equal(calls, 0);
  const recorder = createRecorder();
  assert.equal(automation.tick(snapshot({ creatures: [creature(7, 101, 100)] }), recorder).reason,
    'creature-snapshot');
  assert.deepEqual(recorder.events, []);
});

test('adapter filters players, dead, foreign floors, unknown fields and invalid hotkeys', () => {
  const automation = createAutomation(config({ target: { skills: [
    { key: 'F13' }, { key: 'm1' }, { key: 'F0' }, { key: 'F2' },
  ] } }), { now: () => 0 });
  const result = automation.tick(snapshot({ playerName: 'Player', creatures: [
    creature(1, 100, 100, { is_player: true }), creature(2, 100, 100, { name: 'PLAYER' }),
    creature(3, 100, 100, { healthPercent: 0 }), creature(4, 100, 100, { healthPercent: null }),
    creature(5, 100, 100, { pos: { x: 100, y: 100, z: 8 } }),
    creature(6, 100, 100, { canAttack: null }), creature(7, 101, 100),
  ] }));
  assert.deepEqual(result.emitted, [['attack', 7], ['hotkey', 'f2']]);
});

test('hotkey GCD survives target changes and blocked ticks, and reset is explicit', () => {
  let now = 0;
  const automation = createAutomation(config({ target: { globalCooldownMs: 0,
    skills: [{ key: 'F1', cooldownMs: 1000 }, { key: 'F2' }] } }), { now: () => now });
  const tick = (id, patch) => automation.tick(snapshot({ creatures: [creature(id, 101, 100)] }, patch));
  assert.equal(tick(7).emitted[1][1], 'f1');
  now = 100;
  assert.equal(tick(7, { paused: true }).status, 'blocked');
  assert.equal(automation.state.target.targetId, null);
  assert.deepEqual(tick(8).emitted, [['attack', 8]]);
  now = 250;
  assert.deepEqual(tick(8).emitted, [['hotkey', 'f2']]);
  automation.reset();
  assert.equal(automation.state.target.targetId, null);
  assert.deepEqual(tick(8).emitted, [['attack', 8], ['hotkey', 'f1']]);
});

test('healer and combat share the global hotkey cooldown', () => {
  let now = 0;
  const automation = createAutomation(config({ target: { skills: [{ key: 'F2' }] },
    hoenn: { potionHpPercent: 50, potionHotkey: 'F1', potionCooldownMs: 1000 } }),
  { now: () => now });
  assert.deepEqual(automation.tick(snapshot({ ownPokemon: { healthPercent: 40 } })).emitted, [['hotkey', 'F1']]);
  now = 100;
  assert.deepEqual(automation.tick(snapshot({ creatures: [creature(7, 101, 100)] })).emitted,
    [['attack', 7]]);
  now = 250;
  assert.deepEqual(automation.tick(snapshot({ creatures: [creature(7, 101, 100)] })).emitted,
    [['hotkey', 'f2']]);
});

test('bridge merges copies without forging native verification, and reloads file on each tick', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'creature-bridge-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'creatures.json');
  const original = scannerSnapshot([creature(7, 101, 100)]);
  const session = snapshot();
  assert.equal(mergeCreatureSnapshot(session, original, 1000).telemetry.creatures.length, 1);
  assert.throws(() => mergeCreatureSnapshot(session, original, 1001));
  assert.throws(() => mergeCreatureSnapshot(session, original, 0, -1));
  const merged = mergeCreatureSnapshot(session, original, 0);
  merged.telemetry.creatures[0].pos.x = 999;
  assert.equal(original.creatures[0].pos.x, 101);
  assert.deepEqual(session.telemetry.creatures, []);
  assert.equal(mergeCreatureSnapshot(snapshot({ nativeVerified: false }), original, 0)
    .telemetry.nativeVerified, false);
  fs.writeFileSync(file, JSON.stringify(original));
  let now = 0;
  const automation = createAutomation(config(), { now: () => now,
    creatureSource: createCreatureSource(file, { now: () => now }) });
  assert.equal(automation.tick(session).fight.targetId, 7);
  fs.writeFileSync(file, JSON.stringify(scannerSnapshot([creature(8, 102, 100)])));
  assert.equal(automation.tick(session).fight.targetId, 8);
  fs.writeFileSync(file, '{');
  assert.equal(automation.tick(session).fight.targetId, 8);
  now = 1001;
  assert.equal(automation.tick(session).status, 'blocked');
  assert.equal(automation.state.target.targetId, null);
});

test('native autocombo triggers hotkey when configured', () => {
  const engine = createTargetEngine(config({ target: { combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'F5', stepDelay: 500 } } }));
  const recorder = createRecorder();
  const result = engine.step({ position: { x: 100, y: 100, z: 7 }, activeSlot: 1, roster, pokemonName: 'Charizard', healthPercent: 100,
    creatures: [creature(7, 101, 100)] }, recorder, 0);
  assert.equal(result.action, 'combo');
  assert.equal(result.native, true);
  assert.deepEqual(recorder.events.map(event => [event.name, event.parameter]), [['attack', 7], ['hotkey', 'F5']]);
});

test('combo Medicine handles debuff without consuming the AutoCombo hotkey', () => {
  const engine = createTargetEngine(config({ target: {
    combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'C',
      useMedicine: true, medicineHotkey: 'E', medicineDelayMs: 100 },
  } }));
  const telemetry = { position: { x: 100, y: 100, z: 7 }, conditions: ['poison'],
    creatures: [creature(7, 101, 100)] };
  const recorder = createRecorder();
  assert.equal(engine.step(telemetry, recorder, 0).reason, 'medicine-sent');
  assert.equal(engine.step(telemetry, recorder, 99).reason, 'medicine-wait');
  engine.step({ ...telemetry, conditions: [] }, recorder, 100);
  assert.deepEqual(recorder.events.filter(event => event.name === 'hotkey').map(event => event.parameter), ['E', 'C']);
});

test('native autocombo falls back to !autocombo when sequence is empty and no hotkey', () => {
  const engine = createTargetEngine(config({ target: { combo: { enabled: true, useNativeSequence: true, stepDelay: 500 } } }));
  const recorder = createRecorder();
  const result = engine.step({ position: { x: 100, y: 100, z: 7 }, activeSlot: 1, roster, pokemonName: 'Charizard', healthPercent: 100,
    creatures: [creature(7, 101, 100)] }, recorder, 0);
  assert.equal(result.action, 'combo');
  assert.equal(result.native, true);
  assert.deepEqual(recorder.events.map(event => [event.name, event.parameter]), [['attack', 7], ['combo', '!autocombo']]);
});

test('healer safety blocks healing and switch when pokemon has debuff/conditions', () => {
  const engine = createHealerEngine({ healer: { healHpPercent: 70, healPokemonName: 'Blastoise', healMoveSlot: 1 },
    hoenn: { useMedicine: false } }, { switchBeforeHeal: true });
  const recorder = createRecorder();
  const telemetry = { healthPercent: 40, conditions: [{ type: 'poison' }], roster: [{ name: 'Blastoise', uuid: 'b-uuid' }, { name: 'Charizard', uuid: 'c-uuid' }],
    pokemonName: 'Charizard', activeSlot: 1 };
  const result = engine.step(telemetry, recorder, 0);
  assert.equal(result.action, 'idle');
  assert.ok(result.blocked.includes('combat-pokemon-debuffed'));
  assert.equal(recorder.events.length, 0);
});

test('healer safety blocks healMove while pokemon is switching', () => {
  const engine = createHealerEngine({ healer: { healHpPercent: 70, healPokemonName: 'Blastoise', healMoveSlot: 1 },
    hoenn: {} }, { switchBeforeHeal: true });
  const recorder = createRecorder();
  const telemetry = { healthPercent: 40, conditions: [], roster: [{ name: 'Blastoise', uuid: 'b-uuid' }, { name: 'Charizard', uuid: 'c-uuid' }],
    pokemonName: 'Charizard', activeSlot: 1 };
  // First tick triggers switchPokemon
  const first = engine.step(telemetry, recorder, 0);
  assert.equal(first.action, 'heal');
  assert.deepEqual(recorder.events.map(e => [e.name, e.parameter]), [['switchPokemon', 'Blastoise']]);

  // Second tick before switch confirmed (still Charizard) must not send talk m1
  const recorder2 = createRecorder();
  const second = engine.step(telemetry, recorder2, 100);
  assert.equal(second.action, 'heal');
  assert.equal(recorder2.events.length, 0);

  // Third tick when switch confirmed (now Blastoise) sends talk m1 safely
  const recorder3 = createRecorder();
  const third = engine.step({ ...telemetry, pokemonName: 'Blastoise' }, recorder3, 200);
  assert.equal(third.action, 'heal');
  assert.deepEqual(recorder3.events.map(e => [e.name, e.parameter]), [['talk', 'm1']]);
});


test('combo perfect lure holds combo when monster is outside 3x3 of own pokemon', () => {
  const engine = createTargetEngine(config({ target: { combo: { enabled: true, sequenceText: 'm1', perfectingLureEnabled: true, perfectingLureRange: 1, perfectingLureHpPercent: 30, clusterLureEnabled: false } } }));
  const recorder = createRecorder();
  const pet = { id: 99, pos: { x: 100, y: 100, z: 7 }, healthPercent: 100 };
  const monsterFar = { id: 7, name: 'Magnemite', pos: { x: 105, y: 100, z: 7 }, canAttack: true, creatureType: 1, healthPercent: 100 };
  const telemetry = { position: { x: 100, y: 100, z: 7 }, ownPokemon: pet, activeSlot: 1, roster, pokemonName: 'Diglett', healthPercent: 100, creatures: [monsterFar] };

  // Waiting for the box must not attack: attacking here would kill the clump.
  const res1 = engine.step(telemetry, recorder, 0);
  assert.equal(res1.reason, 'waiting-perfect-lure');
  assert.deepEqual(recorder.events, []);

  // Second step still outside 3x3
  const res2 = engine.step(telemetry, recorder, 100);
  assert.equal(res2.reason, 'waiting-perfect-lure');
  assert.deepEqual(recorder.events, []);

  // When monster enters 3x3 (e.g. at 101, 100)
  const monsterNear = { ...monsterFar, pos: { x: 101, y: 100, z: 7 } };
  const res3 = engine.step({ ...telemetry, creatures: [monsterNear] }, recorder, 200);
  assert.equal(res3.action, 'combo');
  assert.deepEqual(recorder.events.map(e => e.name), ['attack', 'talk']);
  assert.equal(recorder.events.at(-1).parameter, 'm1');
});

test('minCount counts per rule range around the Pokemon, not the widest range', () => {
  const engine = createTargetEngine(config({ target: { monsters: [
    { name: 'Boss*', range: 2, priority: 1, minCount: 2 },
    { name: '*', range: 20, priority: 2, minCount: 9 },
  ] } }));
  const recorder = createRecorder();
  const pet = { id: 99, pos: { x: 100, y: 100, z: 7 }, healthPercent: 100 };
  const boss = (id, x) => creature(id, x, 100, { name: 'Boss1' });
  const wild = (id, x) => creature(id, x, 100, { name: 'Rattata' });
  const telemetry = { position: { x: 100, y: 100, z: 7 }, ownPokemon: pet, activeSlot: 1, roster,
    pokemonName: 'Charizard', healthPercent: 100,
    creatures: [boss(1, 103), boss(2, 103), ...Array.from({ length: 8 }, (_, i) => wild(10 + i, 105))] };

  // Bosses are 3 tiles from the pet (outside their range 2); the 8 wilds are
  // inside range 20 but below the 9 required. Counting with max(range) from
  // the widest rule would have engaged the two bosses.
  const result = engine.step(telemetry, recorder, 0);
  assert.equal(result.action, 'luring');
  assert.deepEqual(recorder.events, []);
});

test('healthy Pokemon still opens the perfect lure gate under hoenn.perfectLureMinHp', () => {
  const engine = createTargetEngine(config({
    target: { combo: { enabled: true, sequenceText: 'm1', stepDelay: 250,
      perfectingLureEnabled: true, perfectingLureRange: 1, perfectingLureHpPercent: 10 } },
    hoenn: { perfectLure: true, minWildsToEngage: 1, perfectLureMinHp: 60 },
  }));
  const recorder = createRecorder();
  const pet = { id: 99, pos: { x: 100, y: 100, z: 7 }, healthPercent: 50 };
  const telemetry = { position: { x: 100, y: 100, z: 7 }, ownPokemon: pet, activeSlot: 1, roster,
    pokemonName: 'Charizard', healthPercent: 100, creatures: [creature(7, 105, 100)] };
  const result = engine.step(telemetry, recorder, 0);
  assert.equal(result.action, 'combo');
  assert.deepEqual(recorder.events.map(e => e.name), ['attack', 'talk']);
});

test('perfect lure timeout waits in box waypoints and opens outside them', () => {
  const engine = createTargetEngine(config({
    target: { combo: { enabled: true, sequenceText: 'm1', stepDelay: 250,
      perfectingLureEnabled: true, perfectingLureRange: 1, clusterLureEnabled: false } },
    hoenn: { perfectLure: true, minWildsToEngage: 1, perfectLureMinHp: 0, perfectLureTimeoutMs: 1000 },
  }));
  const recorder = createRecorder();
  const pet = { id: 99, pos: { x: 100, y: 100, z: 7 }, healthPercent: 100 };
  const telemetry = { position: { x: 100, y: 100, z: 7 }, ownPokemon: pet, activeSlot: 1, roster,
    pokemonName: 'Charizard', healthPercent: 100, creatures: [creature(7, 105, 100)] };
  assert.equal(engine.step(telemetry, recorder, 1000).reason, 'waiting-perfect-lure');
  assert.equal(engine.step(telemetry, recorder, 2500, { boxMode: true }).reason, 'waiting-perfect-lure');
  assert.deepEqual(recorder.events, []);
  assert.equal(engine.step(telemetry, recorder, 2500, { boxMode: false }).action, 'combo');
  assert.deepEqual(recorder.events.map(e => e.name), ['attack', 'talk']);
});

test('BestTile encontra SQM com 8/8 espacos livres evitando paredes, treinador e monstros e emite order mesmo com nativeHotkey', () => {
  const blocked = new Set(['9,10,7', '9,9,7', '9,11,7']);
  const map = {
    tile(pos) {
      if (!pos || pos.z !== 7) return null;
      return { walkable: !blocked.has(`${pos.x},${pos.y},${pos.z}`) };
    },
  };
  const ownPos = { x: 10, y: 10, z: 7 };
  const playerPos = { x: 10, y: 12, z: 7 };
  const pool = [creature(7, 13, 10, { name: 'Magnemite' })];

  assert.equal(countFreeSurrounding(map, ownPos, playerPos), 5);
  const evalMove = findBestTile(map, ownPos, playerPos, pool, 4);
  assert.equal(evalMove.alreadyOptimal, false);
  assert.equal(evalMove.free, 8);
  assert.deepEqual(evalMove.pos, { x: 11, y: 10, z: 7 });

  const optimal = findBestTile(map, { x: 11, y: 10, z: 7 }, { x: 11, y: 12, z: 7 }, pool, 4);
  assert.equal(optimal.alreadyOptimal, true);

  const engine = createTargetEngine(config({
    target: {
      monsters: [{ name: '*', range: 15, minCount: 1 }],
      maxDistance: 15,
      combo: {
        enabled: true, useNativeSequence: true, nativeHotkey: 'c',
        bestTileEnabled: true, perfectingLureEnabled: true, perfectingLureRange: 3, perfectingLureHpPercent: 30,
      },
    },
    hoenn: { minWildsToEngage: 1, bestTile: false, bestTileRange: 4, bestTileMaxWaitMs: 2500, bestTileRetryMs: 700 },
  }), { mapProvider: () => map });
  const recorder = createRecorder();
  const baseTel = (tick, petPos, wildPos, petHp = 100) => ({
    tick,
    position: playerPos,
    playerName: 'Ash',
    ownPokemon: { id: 99, pos: petPos, healthPercent: petHp },
    healthPercent: 100,
    pokemonName: 'Diglett',
    creatures: [creature(7, wildPos.x, wildPos.y)],
  });

  const step1 = engine.step(baseTel(1, ownPos, { x: 13, y: 10, z: 7 }), recorder, 0);
  assert.equal(step1.reason, 'best-tile-order');
  assert.deepEqual(recorder.events, [{ name: 'order', parameter: { x: 11, y: 10, z: 7 } }]);

  const step2 = engine.step(baseTel(2, { x: 11, y: 10, z: 7 }, { x: 13, y: 10, z: 7 }), recorder, 500);
  assert.equal(step2.action, 'combo');
  assert.equal(recorder.events.some(e => e.name === 'hotkey' && e.parameter === 'c'), true);
});

test('BestTile libera imediatamente quando HP do Pokemon cai abaixo ou igual ao limite do Perfect Lure', () => {
  const blocked = new Set(['9,10,7', '9,9,7', '9,11,7']);
  const map = { tile: pos => (pos?.z === 7 ? { walkable: !blocked.has(`${pos.x},${pos.y},${pos.z}`) } : null) };
  const engine = createTargetEngine(config({
    target: {
      monsters: [{ name: '*', range: 15, minCount: 1 }],
      maxDistance: 15,
      combo: {
        enabled: true, useNativeSequence: true, nativeHotkey: 'c',
        bestTileEnabled: true, perfectingLureEnabled: true, perfectingLureRange: 1, perfectingLureHpPercent: 30,
      },
    },
    hoenn: { minWildsToEngage: 1, bestTile: false, perfectLure: false, perfectLureMinHp: 60 },
  }), { mapProvider: () => map });
  const recorder = createRecorder();
  const res = engine.step({
    tick: 1,
    position: { x: 10, y: 12, z: 7 },
    playerName: 'Ash',
    ownPokemon: { id: 99, pos: { x: 10, y: 10, z: 7 }, healthPercent: 30 },
    healthPercent: 100,
    pokemonName: 'Diglett',
    creatures: [creature(7, 15, 10)],
  }, recorder, 0);
  assert.equal(res.action, 'combo');
  assert.equal(recorder.events.some(e => e.name === 'order'), false);
  assert.equal(recorder.events.some(e => e.name === 'hotkey' && e.parameter === 'c'), true);
});

test('Perfect Lure com hoenn.perfectLure false espera TODOS no raio usando perfectingLureHpPercent=30 e reseta entre ciclos', () => {
  const engine = createTargetEngine(config({
    target: {
      monsters: [{ name: '*', range: 15, minCount: 1 }],
      maxDistance: 15,
      combo: {
        enabled: true, useNativeSequence: true, nativeHotkey: 'c',
        perfectingLureEnabled: true, perfectingLureRange: 3, perfectingLureHpPercent: 30,
        clusterLureEnabled: false,
      },
    },
    hoenn: { perfectLure: false, minWildsToEngage: 1, perfectLureMinHp: 60, perfectLureTimeoutMs: 10000 },
  }));
  const makeTel = (tick, wildXs, petHp = 50) => ({
    tick,
    position: { x: 100, y: 100, z: 7 },
    playerName: 'Ash',
    ownPokemon: { id: 99, pos: { x: 100, y: 100, z: 7 }, healthPercent: petHp },
    healthPercent: 100,
    pokemonName: 'Diglett',
    creatures: wildXs.map((x, idx) => creature(idx + 1, x, 100)),
  });

  // 2 monstros no raio 3 e 2 fora (dist 6), pet HP 50% (abaixo de hoenn 60, acima de combo 30): DEVE ESPERAR todos os 4!
  const rWait = engine.step(makeTel(1, [101, 102, 106, 106], 50), createRecorder(), 0);
  assert.equal(rWait.reason, 'waiting-perfect-lure');
  assert.equal(rWait.inBox, 2);
  assert.equal(rWait.needed, 4);

  // Todos os 4 entram no raio <= 3: comba ciclo 1
  const rec1 = createRecorder();
  const rCombo1 = engine.step(makeTel(2, [101, 102, 103, 103], 50), rec1, 200);
  assert.equal(rCombo1.action, 'combo');
  assert.equal(rec1.events.some(e => e.name === 'hotkey' && e.parameter === 'c'), true);

  // Apos revive (>10s depois), lure nao finalizou (3 monstros longe): finishCombo reseta timers e ciclo 2 ESPERA de novo!
  const telPostRevive = makeTel(3, [106, 106, 107], 90);
  assert.equal(engine.finishCombo(telPostRevive), false);
  const rec2 = createRecorder();
  const rCycle2Wait = engine.step(telPostRevive, rec2, 12000);
  assert.equal(rCycle2Wait.reason, 'waiting-perfect-lure');
  assert.equal(rCycle2Wait.inBox, 0);
  assert.equal(rCycle2Wait.needed, 3);
  assert.deepEqual(rec2.events, []);

  // Limite de HP do Perfect (30%) libera imediatamente mesmo com monstros longe
  const recHp = createRecorder();
  const rHp = engine.step(makeTel(4, [106, 106, 107], 30), recHp, 12200);
  assert.equal(rHp.action, 'combo');
  assert.equal(recHp.events.some(e => e.name === 'hotkey' && e.parameter === 'c'), true);

  // Capacidade fisica da box: range 1 suporta 8 tiles; 10 monstros no pool exige 8 (nao trava em 10)
  const capEngine = createTargetEngine(config({
    target: {
      monsters: [{ name: '*', range: 15, minCount: 1 }],
      maxDistance: 15,
      combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c', perfectingLureEnabled: true, perfectingLureRange: 1, perfectingLureHpPercent: 30 },
    },
  }));
  const around8 = [
    [99, 99], [100, 99], [101, 99],
    [99, 100],            [101, 100],
    [99, 101], [100, 101], [101, 101],
    [108, 100], [109, 100],
  ].map(([x, y], idx) => creature(idx + 1, x, y));
  const recCap = createRecorder();
  const rCap = capEngine.step({
    tick: 1,
    position: { x: 100, y: 100, z: 7 },
    playerName: 'Ash',
    ownPokemon: { id: 99, pos: { x: 100, y: 100, z: 7 }, healthPercent: 100 },
    healthPercent: 100,
    pokemonName: 'Diglett',
    creatures: around8,
  }, recCap, 0);
  assert.equal(rCap.action, 'combo');
});

test('Perfect Lure com minCount=8 e range=15 nao trava esperando selvagens a 10+ SQM e libera apos atingir cota ou ciclo', () => {
  const engine = createTargetEngine(config({
    target: {
      monsters: [{ name: '*', range: 15, minCount: 8 }],
      maxDistance: 15,
      combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c', perfectingLureEnabled: true, perfectingLureRange: 3, perfectingLureHpPercent: 30, clusterLureEnabled: false },
    },
    hoenn: { perfectLure: false, minWildsToEngage: 1, perfectLureTimeoutMs: 10000 },
  }));
  const mkTel = (tick, coords) => ({
    tick,
    position: { x: 100, y: 100, z: 7 },
    playerName: 'Ash',
    ownPokemon: { id: 99, pos: { x: 100, y: 100, z: 7 }, healthPercent: 90 },
    healthPercent: 100,
    pokemonName: 'Diglett',
    creatures: coords.map(([x, y], i) => creature(i + 1, x, y)),
  });

  // 8 monstros na box (<=3) + 4 monstros longe a 11..14 SQM (fora da scope 7): comba imediatamente!
  const boxed8 = [[101, 100], [99, 100], [100, 101], [100, 99], [102, 100], [98, 100], [100, 102], [103, 100]];
  const far4 = [[111, 100], [112, 100], [113, 100], [114, 100]];
  const r1 = engine.step(mkTel(1, [...boxed8, ...far4]), createRecorder(), 0);
  assert.equal(r1.action, 'combo');

  // Apos combo #1, em combate ativo (inCombat: true), sobram 2 perto na box e 3 longe (dist 12..14): nao trava 10s esperando os distantes
  engine.finishCombo(mkTel(2, [[101, 100], [99, 100], ...far4.slice(0, 3)]));
  const r2 = engine.step(mkTel(2, [[101, 100], [99, 100], ...far4.slice(0, 3)]), createRecorder(), 1000, { inCombat: true });
  assert.equal(r2.action, 'combo');

  // Se houver monstro proximo em puxada ativa (dist 5 <= lureScope 7) fora da box 3, continua esperando ele colar
  engine.finishCombo(mkTel(3, [[101, 100], [99, 100], [105, 100]]));
  const r3 = engine.step(mkTel(3, [[101, 100], [99, 100], [105, 100]]), createRecorder(), 2000, { inCombat: true });
  assert.equal(r3.reason, 'waiting-perfect-lure');
});

test('Trocar de targetId com comboIndex === 0 preserva BestTile, Perfect Lure e lureDelay', () => {
  const blocked = new Set(['9,10,7', '9,9,7', '9,11,7']);
  const map = { tile: pos => (pos?.z === 7 ? { walkable: !blocked.has(`${pos.x},${pos.y},${pos.z}`) } : null) };
  const engine = createTargetEngine(config({
    target: {
      monsters: [{ name: '*', range: 15, minCount: 1 }],
      maxDistance: 15,
      combo: {
        enabled: true, useNativeSequence: true, nativeHotkey: 'c', lureDelay: 1000,
        bestTileEnabled: true, perfectingLureEnabled: true, perfectingLureRange: 3, perfectingLureHpPercent: 30,
        clusterLureEnabled: false,
      },
    },
    hoenn: { minWildsToEngage: 1, bestTileMaxWaitMs: 2500, perfectLureTimeoutMs: 1200 },
  }), { mapProvider: () => map });

  const frame = (tick, creatures, petPos = { x: 10, y: 10, z: 7 }) => ({
    tick, position: { x: 10, y: 12, z: 7 }, playerName: 'Ash',
    ownPokemon: { id: 99, pos: petPos, healthPercent: 90 }, healthPercent: 100, pokemonName: 'Diglett', creatures,
  });

  // t=0: alvo id=1, BestTile ordena (11,10)
  const s1 = engine.step(frame(1, [creature(1, 13, 10)]), createRecorder(), 0);
  assert.equal(s1.reason, 'best-tile-order');

  // t=500: pet chega em (11,10) -> bestTileDone=true, espera perfect lure (monstro em x=16, dist=5)
  const s2 = engine.step(frame(2, [creature(1, 16, 10)], { x: 11, y: 10, z: 7 }), createRecorder(), 500, { inCombat: true });
  assert.equal(s2.reason, 'waiting-perfect-lure');

  // t=800: id=1 sai e outro monstro (id=2) assume targetId=2; nao pode zerar bestTileDone, perfectLureSince (500) nem targetSince (0)!
  const s3 = engine.step(frame(3, [creature(2, 15, 10), creature(3, 16, 10)], { x: 11, y: 10, z: 7 }), createRecorder(), 800, { inCombat: true });
  assert.equal(s3.reason, 'waiting-perfect-lure');
  assert.equal(engine.state.targetId, 2);

  // t=1700 (= 500 + 1200 timeout de Perfect Lure e >= 1000 lureDelay desde t=0): comba imediatamente sem refazer BestTile nem lureDelay!
  const rec = createRecorder();
  const s4 = engine.step(frame(4, [creature(2, 16, 10), creature(3, 16, 10)], { x: 11, y: 10, z: 7 }), rec, 1700, { inCombat: true });
  assert.equal(s4.action, 'combo');
  assert.equal(rec.events.some(e => e.name === 'hotkey' && e.parameter === 'c'), true);
});

test('targetCreaturesEnabled false pula attack sem bloquear BestTile/Perfect Lure/Combo e findBestTile respeita viewport dy<=5', () => {
  const walls = new Set(['9,10,7', '9,9,7', '9,11,7', '11,9,7', '11,10,7', '11,11,7']);
  const map = { tile: pos => (pos?.z === 7 ? { walkable: !walls.has(`${pos.x},${pos.y},${pos.z}`) } : null) };
  const candidate = findBestTile(map, { x: 10, y: 10, z: 7 }, { x: 10, y: 4, z: 7 }, [], 4);
  if (candidate && !candidate.alreadyOptimal) {
    assert.ok(Math.abs(candidate.pos.y - 4) <= 5, 'BestTile nunca excede |dy| <= 5 do player');
    assert.ok(Math.abs(candidate.pos.x - 10) <= 7, 'BestTile nunca excede |dx| <= 7 do player');
  }

  const engine = createTargetEngine(config({
    target: {
      monsters: [{ name: '*', range: 10, minCount: 1 }],
      maxDistance: 10,
      combo: {
        enabled: true, useNativeSequence: true, nativeHotkey: 'c',
        targetCreaturesEnabled: false, bestTileEnabled: false, perfectingLureEnabled: true, perfectingLureRange: 3,
      },
    },
  }));
  const rec = createRecorder();
  const res = engine.step({
    tick: 1, position: { x: 10, y: 10, z: 7 }, playerName: 'Ash',
    ownPokemon: { id: 99, pos: { x: 10, y: 10, z: 7 }, healthPercent: 90 }, healthPercent: 100,
    pokemonName: 'Diglett', creatures: [creature(1, 11, 10)],
  }, rec, 0);
  assert.equal(res.action, 'combo');
  assert.equal(rec.events.some(e => e.name === 'attack'), false);
  assert.equal(rec.events.some(e => e.name === 'hotkey' && e.parameter === 'c'), true);
});

test('pickLureOrderTile escolhe tile livre em regroup e acompanha corredor em follow', () => {
  const blocked = new Set(['101,100,7', '101,99,7']);
  const map = { tile: pos => (pos?.z === 7 ? { walkable: !blocked.has(`${pos.x},${pos.y},${pos.z}`) } : null) };
  const player = { x: 100, y: 100, z: 7 };
  const petFar = { x: 106, y: 100, z: 7 };
  const wilds = [{ pos: { x: 101, y: 101, z: 7 }, healthPercent: 100 }];

  const reg = pickLureOrderTile(map, player, petFar, { mode: 'regroup', wilds });
  assert.ok(reg, 'deve encontrar tile livre em volta do player');
  assert.notEqual(`${reg.pos.x},${reg.pos.y}`, '101,100', 'nao pode clicar em parede');
  assert.notEqual(`${reg.pos.x},${reg.pos.y}`, '101,101', 'nao pode clicar em tile ocupada por selvagem');
  assert.equal(Math.max(Math.abs(reg.dx), Math.abs(reg.dy)) <= 2, true);

  const corridor = [{ x: 101, y: 100, z: 7 }, { x: 102, y: 100, z: 7 }, { x: 103, y: 100, z: 7 }];
  const openMap = { tile: () => ({ walkable: true }) };
  const follow = pickLureOrderTile(openMap, player, { x: 99, y: 100, z: 7 }, {
    mode: 'follow', corridorAhead: corridor, range: 1, releaseDist: 3, maxAhead: 3,
  });
  assert.deepEqual(follow.pos, { x: 103, y: 100, z: 7 });
  assert.deepEqual({ dx: follow.dx, dy: follow.dy }, { dx: 3, dy: 0 });

  const lag = pickLureOrderTile(openMap, player, { x: 96, y: 100, z: 7 }, {
    mode: 'follow', corridorAhead: corridor, range: 4, releaseDist: 3, maxAhead: 3,
  });
  assert.ok(lag && Math.max(Math.abs(lag.dx), Math.abs(lag.dy)) <= 2, 'na faixa > releaseDist puxa para perto do treinador');
  assert.ok(lag.dx <= 1);
});

test('effectiveFinishThreshold e isShiny por nome respeitam Deixar Shiny ligado/desligado e legado', () => {
  assert.deepEqual(effectiveFinishThreshold({ leaveShinyEnabled: false, leaveShinyCount: 2, finishRemainingCount: 2 }), {
    count: 0, ignoreShiny: false, active: false,
  });
  assert.deepEqual(effectiveFinishThreshold({ leaveShinyEnabled: true, leaveShinyCount: 2, finishIgnoreShiny: false }), {
    count: 2, ignoreShiny: true, active: true,
  });
  assert.deepEqual(effectiveFinishThreshold({ finishRemainingCount: 1, finishIgnoreShiny: true }), {
    count: 1, ignoreShiny: true, active: true,
  });
  assert.equal(isShiny({ name: 'Shiny Electabuzz' }), true);
  assert.equal(isShiny({ name: 'shiny alakazam' }), true);
  assert.equal(isShiny({ name: 'Electabuzz' }), false);
});

test('BestTile garante alcançabilidade sem atravessar parede, desvia de monstros, rejeita notPathable e prefere arena 5x5 aberta', () => {
  // Parede vertical continua em x=11 (y=0..20) divide o mapa em dois lados; (13,10) e' 8/8 mas inalcançavel.
  const wallX11 = new Set();
  for (let y = 0; y <= 20; y += 1) wallX11.add(`11,${y},7`);
  const splitMap = {
    tile: pos => (pos?.z === 7 ? { walkable: !wallX11.has(`${pos.x},${pos.y},${pos.z}`) } : null),
  };
  // ownPos (10,10) tem apenas 5/8 por causa da parede em x=11; lado alcancavel (x<=10) tem (9,10) e (8,10) 8/8.
  const reachEval = findBestTile(splitMap, { x: 10, y: 10, z: 7 }, { x: 10, y: 12, z: 7 }, [], 4);
  assert.equal(reachEval.alreadyOptimal, false);
  assert.equal(reachEval.free, 8);
  assert.ok(reachEval.pos.x <= 9, 'nunca pode escolher SQM 8/8 atras de parede intransponivel');

  // Rejeita notPathable/blocked mesmo se walkable=true
  const npMap = {
    tile: pos => {
      if (pos?.z !== 7) return null;
      if (pos.x === 9 && pos.y === 10) return { walkable: true, notPathable: true };
      return { walkable: true };
    },
  };
  assert.equal(countFreeSurrounding(npMap, { x: 10, y: 10, z: 7 }, null), 7);
  const npEval = findBestTile(npMap, { x: 10, y: 10, z: 7 }, { x: 10, y: 12, z: 7 }, [], 4);
  assert.equal(npEval.free, 8);
  assert.ok(npEval.pos.x >= 11, 'tile com vizinho notPathable deve buscar centro 8/8 realmente livre');

  // Caminho livre de monstros vence caminho bloqueado por monstros; e arena 5x5 mais aberta (outerFree maior) vence corredor estreito
  // ownPos=(10,10), player=(10,11) -> (10,10) tem free=7 por causa do player; no anel 1, (9,9) e (10,9) tem free=8 e bfsSteps=1.
  // Paredes em (12,7..11) deixam (10,9) com outerFree=11 (e bloqueiam 11,9 abaixo de 8), enquanto (9,9) tem outerFree=16:
  // mesmo com petSqDist maior (2 vs 1), (9,9) deve vencer por outerFree (arena 5x5 aberta).
  const pinchedWalls = new Set(['12,7,7', '12,8,7', '12,9,7', '12,10,7', '12,11,7']);
  const openVsPinchMap = {
    tile: pos => (pos?.z === 7 ? { walkable: !pinchedWalls.has(`${pos.x},${pos.y},${pos.z}`) } : null),
  };
  const openPick = findBestTile(openVsPinchMap, { x: 10, y: 10, z: 7 }, { x: 10, y: 11, z: 7 }, [], 4);
  assert.equal(openPick.free, 8);
  assert.equal(openPick.outerFree, 16);
  assert.equal(openPick.pathClear, true);
  assert.deepEqual(openPick.pos, { x: 9, y: 9, z: 7 });

  // Parede em (10,9) e player em (10,11); se houver monstro bloqueando (9,10), caminho ate (9,9) via (9,10)/(10,9) fica obstruido:
  // pathClear=true favorece o lado sem monstros.
  const midWalls = new Set(['10,9,7', '13,8,7', '13,9,7', '13,10,7']);
  const pathMap = {
    tile: pos => (pos?.z === 7 ? { walkable: !midWalls.has(`${pos.x},${pos.y},${pos.z}`) } : null),
  };
  const pathPick = findBestTile(pathMap, { x: 10, y: 10, z: 7 }, { x: 10, y: 12, z: 7 }, [
    creature(1, 9, 10, { name: 'Rat' }),
  ], 4);
  assert.equal(pathPick.free, 8);
  assert.equal(pathPick.pathClear, true);
  assert.notEqual(pathPick.pos.x, 9, 'evita tile bloqueado ou com caminho obstruido por monstro');
});

test('BestTile nao refaz posicionamento no segundo combo da mesma luta quando targetCreaturesEnabled !== false', () => {
  const blocked = new Set(['9,10,7', '9,9,7', '9,11,7']);
  const map = { tile: pos => (pos?.z === 7 ? { walkable: !blocked.has(`${pos.x},${pos.y},${pos.z}`) } : null) };
  const engine = createTargetEngine(config({
    target: {
      monsters: [{ name: '*', range: 15, minCount: 1 }],
      maxDistance: 15,
      combo: {
        enabled: true, useNativeSequence: true, nativeHotkey: 'c', lureDelay: 0,
        bestTileEnabled: true, perfectingLureEnabled: false, targetCreaturesEnabled: true,
      },
    },
    hoenn: { minWildsToEngage: 1 },
  }), { mapProvider: () => map });

  const mk = (tick, petPos, wildsList) => ({
    tick,
    position: { x: 10, y: 12, z: 7 },
    playerName: 'Ash',
    ownPokemon: { id: 99, pos: petPos, healthPercent: 100 },
    healthPercent: 100,
    pokemonName: 'Diglett',
    creatures: wildsList,
  });

  // Combo 1: emite best-tile-order para (11,10), depois chega e comba
  const r1 = engine.step(mk(1, { x: 10, y: 10, z: 7 }, [creature(1, 13, 10)]), createRecorder(), 0);
  assert.equal(r1.reason, 'best-tile-order');
  const r2 = engine.step(mk(2, { x: 11, y: 10, z: 7 }, [creature(1, 13, 10)]), createRecorder(), 500);
  assert.equal(r2.action, 'combo');

  // Revive termina mas ainda ha monstro vivo -> finishCombo retorna false
  const f3 = mk(3, { x: 10, y: 10, z: 7 }, [creature(1, 13, 10)]);
  assert.equal(engine.finishCombo(f3), false);

  // Combo 2: mesmo que ownPos tenha encostado de novo em parede/treinador, NAO perde 5s refazendo BestTile na mesma luta
  const rec3 = createRecorder();
  const r3 = engine.step(f3, rec3, 1000, { inCombat: true });
  assert.notEqual(r3.reason, 'best-tile-order');
  assert.equal(r3.action, 'combo');
  assert.equal(rec3.events.some(e => e.name === 'order'), false);
});

test('pickLureOrderTile prefere SQM aberto 8/8 ao acompanhar corredor perto de parede e lado do pet no regroup', () => {
  // Parede em y=99 abaixo do corredor (y=100), lado norte (y>=101) totalmente aberto
  const wallY99 = new Set(['101,99,7', '102,99,7', '103,99,7', '104,99,7']);
  const edgeMap = {
    tile: pos => (pos?.z === 7 ? { walkable: !wallY99.has(`${pos.x},${pos.y},${pos.z}`) } : null),
  };
  const corridor = [{ x: 101, y: 100, z: 7 }, { x: 102, y: 100, z: 7 }, { x: 103, y: 100, z: 7 }];
  const openFollow = pickLureOrderTile(edgeMap, { x: 100, y: 100, z: 7 }, { x: 100, y: 101, z: 7 }, {
    mode: 'follow', corridorAhead: corridor, range: 1, releaseDist: 3, maxAhead: 3,
  });
  assert.equal(openFollow.pos.y, 101, 'deve deslocar 1 SQM para y=101 (8/8 livre) em vez de encostar na parede em y=100');

  // Regroup com releaseDist=2 respeita anel <= 2 e escolhe lado voltado para o Pokemon
  const reg = pickLureOrderTile(edgeMap, { x: 100, y: 102, z: 7 }, { x: 106, y: 102, z: 7 }, {
    mode: 'regroup', releaseDist: 2, wilds: [],
  });
  assert.equal(reg.dx > 0 && reg.dx <= 2, true);
  assert.deepEqual(reg.pos, { x: 102, y: 102, z: 7 });
});

/* ============================================================================
 * BEST TILE — CLAREIRA COM PAREDE/BOBINAS A DIREITA E CINCO MOBS AO CENTRO.
 *
 * Cenario descrito pelo usuario (Dugtrio junto a bobinas na borda superior
 * direita; cinco Magnemite a esquerda em espaco aberto). O pet 8/8 ENCOSTADO na
 * parede/bobina era declarado `alreadyOptimal` e nunca se procurava um tile mais
 * aberto no alcance. Reproduzido em fixture: pet em (38,4) com parede em x=39 e
 * y=0; o motor escolhia (37,3) (outerFree 11, encostado) em vez da arena aberta
 * a oeste. Correcao: a posicao ATUAL pontua como candidata e perde para um tile
 * com mais folga 5x5.
 * ========================================================================== */
test('BestTile sai de tile 8/8 encostado em parede/bobina para arena aberta a oeste na clareira descrita', () => {
  const W = 40, H = 30;
  const wall = { seen: true, walkable: false };
  const free = { seen: true, walkable: true };
  // parede/bobinas na coluna direita (x=39) e na linha de cima (y=0)
  const map = { tile: p => (p.x < 0 || p.y < 0 || p.x >= W || p.y >= H || p.x === W - 1 || p.y === 0) ? wall : free };
  const player = { x: 38, y: 5, z: 7 };
  const pool = [
    creature(1, 30, 5, { name: 'Magnemite' }), creature(2, 29, 6, { name: 'Magnemite' }),
    creature(3, 28, 5, { name: 'Magnemite' }), creature(4, 31, 7, { name: 'Magnemite' }),
    creature(5, 27, 6, { name: 'Magnemite' }),
  ];

  /* Pet encostado na parede (8/8 local, mas anel 5x5 pobre): deve sair. */
  const pinned = findBestTile(map, { x: 38, y: 4, z: 7 }, player, pool, 4);
  assert.equal(pinned.alreadyOptimal, false, 'tile 8/8 encostado nao pode ser declarado otimo');
  assert.ok(pinned.outerFree >= 12, 'destino deve ter folga 5x5 de arena aberta; obteve ' + pinned.outerFree);
  assert.ok(pinned.pos.x < 38, 'deve mover para oeste, afastando-se da parede/bobina: ' + JSON.stringify(pinned.pos));
  assert.ok(countFreeSurrounding(map, pinned.pos, player) >= 7, 'destino precisa de 7-8 vizinhos abertos');
  assert.equal(map.tile(pinned.pos).walkable, true, 'destino tem de ser caminhavel');

  /* Ja' numa arena aberta de verdade: permanece (sem ida-e-volta). */
  const openTile = findBestTile(map, { x: 20, y: 20, z: 7 }, { x: 20, y: 22, z: 7 }, pool, 4);
  assert.equal(openTile.alreadyOptimal, true, 'arena aberta 8/8 com folga nao deve se mover');
  assert.deepEqual(openTile.pos, { x: 20, y: 20, z: 7 });
});

test('BestTile rejeita destino nao caminhavel/ocupado e prefere vizinhanca 7-8 livre no alcance', () => {
  /* Piso todo livre (8/8) exceto uma parede em (13,10) e o tile do player. */
  const map = { tile: p => (p?.z === 7 ? { walkable: !(p.x === 13 && p.y === 10) } : null) };
  const player = { x: 10, y: 10, z: 7 };
  // Comeca num tile 5/8 (parede a leste + player a oeste + canto de monstro)
  const own = { x: 10, y: 9, z: 7 };
  const pool = [creature(1, 10, 10, { name: 'Rat' })];
  const ev = findBestTile(map, own, player, pool, 4);
  assert.equal(ev.alreadyOptimal, false);
  assert.equal(map.tile(ev.pos).walkable, true, 'nunca escolhe tile nao caminhavel');
  assert.equal(ev.free >= 7, true, 'destino precisa de 7-8 vizinhos livres, obteve ' + ev.free);
  assert.notDeepEqual(ev.pos, { x: 10, y: 10, z: 7 }, 'nunca escolhe o tile do treinador');
  assert.notDeepEqual(ev.pos, { x: 10, y: 10, z: 7 });
});

test('BestTile aplica histerese: com pet em tile bom e pedido pendente, nao reordena por ganho irrelevante', () => {
  const W = 40, H = 30;
  const wall = { seen: true, walkable: false };
  const free = { seen: true, walkable: true };
  const map = { tile: p => (p.x < 0 || p.y < 0 || p.x >= W || p.y >= H || p.x === W - 1 || p.y === 0) ? wall : free };
  const player = { x: 38, y: 5, z: 7 };
  const pool = [creature(1, 30, 5), creature(2, 29, 6), creature(3, 28, 5), creature(4, 31, 7), creature(5, 27, 6)];
  const own = { x: 38, y: 4, z: 7 };

  /* Sem pedido anterior: escolhe a arena aberta a oeste. */
  const first = findBestTile(map, own, player, pool, 4);
  assert.equal(first.alreadyOptimal, false);

  /* Pedido pendente num tile igualmente aberto (35,4, outerFree 16): a
   * histerese mantem o pedido (sem ganho relevante) em vez de trocar de
   * destino a cada amostra. */
  const held = findBestTile(map, own, player, pool, 4, { previous: { x: 35, y: 4, z: 7 } });
  assert.deepEqual(held.pos, { x: 35, y: 4, z: 7 }, 'pedido pendente bom nao pode ser trocado por empate');

  /* Pedido pendente ruim (37,3, outerFree 11, encostado): ganho relevante de
   * folga 5x5 justifica trocar. */
  const upgraded = findBestTile(map, own, player, pool, 4, { previous: { x: 37, y: 3, z: 7 } });
  assert.equal(upgraded.outerFree >= 12, true, 'ganho relevante de folga deve trocar o destino');
  assert.notDeepEqual(upgraded.pos, { x: 37, y: 3, z: 7 });
});

test('BestTile muda de um tile aberto sem alvos para uma clareira que cobre cinco Magnemite', () => {
  const map = { tile: ({ x, y }) => ({ seen: true, walkable: x >= 100 && x <= 113 && y >= 100 && y <= 111 }) };
  const pet = { x: 110, y: 105, z: 7 };
  const player = { x: 111, y: 109, z: 7 };
  const pack = [[104, 104], [104, 105], [105, 104], [105, 105], [106, 105]]
    .map(([x, y], i) => creature(i + 1, x, y, { name: 'Magnemite' }));
  const pick = findBestTile(map, pet, player, pack, 6);
  assert.equal(pick.aoeCount, 5);
  assert.equal(pick.free, 8);
  assert.equal(pick.alreadyOptimal, false);

  const occupied = findBestTile(map, pet, player, pack, 6, {
    previous: pick.pos,
    occupants: [...pack, { pos: pick.pos, healthPercent: 100 }],
  });
  assert.notDeepEqual(occupied.pos, pick.pos, 'um terceiro ocupando o destino anterior invalida a ordem pendente');
});

/* ============================================================================
 * FRENTE 2 — AGRUPAMENTO INTELIGENTE (Cluster AoE + Convergencia Ativa).
 * ==========================================================================*/

test('Frente 2 (b): 5 mobs juntos + 1 preso a 7 SQM atras de parede -> cluster fecha com os 5 e ignora o desgarrado', () => {
  /* Parede solida a leste de x=13 (o mob preso fica do outro lado). */
  const wall = new Set();
  for (let y = -10; y <= 30; y += 1) wall.add(`13,${y},7`);
  const map = { tile: p => (p?.z === 7 ? { walkable: !wall.has(`${p.x},${p.y},${p.z}`), notPathable: wall.has(`${p.x},${p.y},${p.z}`) } : null) };
  const cluster5 = [[10,10],[11,10],[10,11],[11,11],[12,10]].map(([x,y],i) => creature(i + 1, x, y));
  const straggler = creature(99, 18, 10);              /* 7 SQM do nucleo, atras da parede */
  const wilds = [...cluster5, straggler];

  const cluster = selectCluster(wilds, 2);
  assert.ok(cluster, 'deve achar nucleo denso');
  /* O desgarrado NAO entra no conjunto que fecha a box. */
  assert.equal(cluster.inAoE.some(m => m.id === 99), false, 'mob preso a 7 SQM nao conta para fechar');
  assert.equal(cluster.withinMargin.some(m => m.id === 99), false, 'desgarrado fora do nucleo+2');
  assert.ok(cluster.inAoE.length >= 5, 'os 5 do nucleo fecham o cluster');

  /* A ancora resolve longe da parede e NAO espera o 6o mob. Com minCount=5 os
   * 5 do nucleo ja' satisfazem a cota (o desgarrado preso nao conta). */
  const engine = createTargetEngine(config({
    target: {
      monsters: [{ name: '*', range: 12, minCount: 5 }], maxDistance: 12,
      combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c',
        perfectingLureEnabled: true, perfectingLureRange: 2, perfectingLureHpPercent: 30 },
    },
    hoenn: { perfectLure: false, minWildsToEngage: 5, perfectLureTimeoutMs: 10000 },
  }), { mapProvider: () => map });
  const tel = (tick) => ({
    tick, position: { x: 10, y: 12, z: 7 }, playerName: 'Ash',
    ownPokemon: { id: 50, pos: { x: 10, y: 10, z: 7 }, healthPercent: 90 },
    healthPercent: 100, pokemonName: 'Diglett', creatures: wilds,
  });
  /* Com minCount 5, clusterTarget = ceil(3.75) = 4; os 5 no raio fecham e o
   * desgarrado atras da parede e' ignorado. */
  const res = engine.step(tel(1), createRecorder(), 0);
  assert.equal(res.action, 'combo', 'libera pro combo com os 5 do cluster, sem esperar o preso');
});

test('Frente 2 (default): cluster liga sem o campo; soh clusterLureEnabled:false volta ao legado', () => {
  const baseCfg = (extra = {}) => config({
    target: {
      monsters: [{ name: '*', range: 15, minCount: 8 }], maxDistance: 15,
      combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c',
        perfectingLureEnabled: true, perfectingLureRange: 2, perfectingLureHpPercent: 30, ...extra },
    },
    hoenn: { perfectLure: false, minWildsToEngage: 8, perfectLureTimeoutMs: 10000 },
  });
  const wilds = [...[[99,100],[101,100],[100,99],[100,101]].map(([x,y],i)=>creature(i+1,x,y)),
    creature(20, 103, 100), creature(21, 100, 103), creature(22, 97, 100), creature(23, 100, 97)];
  const tel = (tick) => ({
    tick, position: { x: 100, y: 101, z: 7 }, playerName: 'Ash',
    ownPokemon: { id: 50, pos: { x: 100, y: 100, z: 7 }, healthPercent: 90 },
    healthPercent: 100, pokemonName: 'Diglett', creatures: wilds,
  });
  const map = { tile: () => ({ walkable: true }) };
  /* 8 mobs >= minCount, mas so' 4 no AoE (clusterTarget 6): o cluster age e
   * SEGURA em t=0 ate' convergir. SEM o campo = ligado por padrao. */
  const defEngine = createTargetEngine(baseCfg(), { mapProvider: () => map });
  const held = defEngine.step(tel(1), createRecorder(), 0);
  assert.equal(held.reason, 'waiting-perfect-lure', 'padrao ligado: espera ativa do cluster');
  assert.equal(held.needed, 6, 'alvo do cluster = 6 (ceil 0.75*8)');
  /* clusterLureEnabled:false -> legado: o mesmo cenario nao usa meta de 6 do cluster. */
  const offEngine = createTargetEngine(baseCfg({ clusterLureEnabled: false }), { mapProvider: () => map });
  const off = offEngine.step(tel(1), createRecorder(), 0);
  assert.notEqual(off.needed, 6, 'desligado nao usa o clusterTarget do cluster');
});

test('Frente 2 (c): minCount=8 -> clusterTarget=6 (nao 3); espera ativa <=2200 ms e libera sem exigir nova amostra', () => {
  assert.equal(clusterTargetFor(8), 6, 'minCount 8 -> ceil(0.75*8)=6');
  assert.equal(clusterTargetFor(3), 3, 'minCount <=3 usa o proprio valor');
  assert.equal(clusterTargetFor(4), 3, 'minCount 4 -> ceil(3)=3');
  /* Espera ativa limitada pela fisica: (d - radius)*450, teto 2200. */
  assert.equal(clusterConvergenceWaitMs(2, 2), 0, 'no raio: sem espera');
  assert.equal(clusterConvergenceWaitMs(3, 2), 450);
  assert.equal(clusterConvergenceWaitMs(4, 2), 900);
  assert.ok(clusterConvergenceWaitMs(10, 2) <= 2200, 'nunca passa de 2200 ms');
  assert.ok(clusterConvergenceWaitMs(10, 2) < 5000, 'sempre < janela de 5 s');

  const map = { tile: () => ({ walkable: true }) };
  const engine = createTargetEngine(config({
    target: {
      monsters: [{ name: '*', range: 15, minCount: 8 }], maxDistance: 15,
      combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c',
        perfectingLureEnabled: true, perfectingLureRange: 2, perfectingLureHpPercent: 30 },
    },
    hoenn: { perfectLure: false, minWildsToEngage: 8, perfectLureTimeoutMs: 10000 },
  }), { mapProvider: () => map });
  /* 8 mobs elegiveis (minCount) — 4 no raio 2 + 4 chegando (dist 3, dentro do
   * nucleo+2 mas fora do AoE). clusterTarget 6; espera ativa = (3-2)*450 = 450. */
  const wilds = [...[[99,100],[101,100],[100,99],[100,101]].map(([x,y],i)=>creature(i+1,x,y)),
    creature(20, 103, 100), creature(21, 100, 103), creature(22, 97, 100), creature(23, 100, 97)];
  const tel = (tick) => ({
    tick, position: { x: 100, y: 101, z: 7 }, playerName: 'Ash',
    ownPokemon: { id: 50, pos: { x: 100, y: 100, z: 7 }, healthPercent: 90 },
    healthPercent: 100, pokemonName: 'Diglett', creatures: wilds,
  });
  const held = engine.step(tel(1), createRecorder(), 0);
  assert.equal(held.reason, 'waiting-perfect-lure', 'ainda dentro da espera ativa');
  assert.equal(held.needed, 6, 'a meta e 6 mobs, nunca 3');
  /* Mesma amostra (sem nova leitura); passou a espera ativa (desconto fisico do
   * mob mais distante) e ja tem >= max(2, floor(6*0.6)=3) no raio: libera sem
   * exigir amostra nova. */
  const rec = createRecorder();
  const released = engine.step(tel(1), rec, 1000);
  assert.equal(released.action, 'combo', 'espera ativa vencida com >= parcial libera sem nova amostra');
  assert.ok(rec.events.some(e => e.name === 'hotkey' && e.parameter === 'c'));
});

test('Frente 2 (e): desgarrados nao alteram cursor idx/confirmedAbs/lap do Walker', () => {
  const { createWalkerEngine: makeWalker } = require('../reconstruction/engines/walker-engine.cjs');
  const waypoints = [
    { action: 'walk', pos: { x: 10, y: 10, z: 7 } },
    { action: 'walk', pos: { x: 14, y: 10, z: 7 } },
    { action: 'walk', pos: { x: 18, y: 10, z: 7 } },
  ];
  const make = () => makeWalker({ walker: { waypoints, loop: true, stepIntervalMs: 0 } });
  const sample = (tick, x) => ({ tick, position: { x, y: 10, z: 7 }, playerId: 1 });
  /* Dois walkers identicos; o segundo recebe telemetria com "desgarrados"
   * (criaturas irrelevantes). O cursor so' depende da posicao confirmada — os
   * desgarrados nao podem mudar index/absIndex/lap. */
  const clean = make();
  const messy = make();
  const sink = { command() {} };
  const seq = [[1, 10], [2, 11], [3, 12], [4, 13]];
  for (const [tick, x] of seq) {
    clean.step(sample(tick, x), sink, 0);
    messy.step({ ...sample(tick, x), creatures: [creature(900, 60, 60), creature(901, 5, 40)] }, sink, 0);
  }
  assert.equal(messy.state.index, clean.state.index, 'idx intocado por desgarrados');
  assert.equal(messy.state.absIndex, clean.state.absIndex, 'confirmedAbs intocado por desgarrados');
  assert.equal(messy.state.lap, clean.state.lap, 'lap intocado por desgarrados');
});

/* ============================================================================
 * POWER PLANT (auditoria ao vivo): minCount=8 em target.monsters[], combo.minCount
 * AUSENTE, hoenn.minWildsToEngage=1. Steelix (summon) HP cheio.
 * ==========================================================================*/
const ppCreature = (id, x, y, patch = {}) => ({ id, name: 'Magneton', type: 1, healthPercent: 100, canAttack: true, pos: { x, y, z: 7 }, ...patch });
function powerPlantEngine(extraCombo = {}) {
  return createTargetEngine(config({
    target: {
      monsters: [{ name: 'Magneton', range: 15, minCount: 8 }], maxDistance: 15,
      combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c',
        perfectingLureEnabled: true, perfectingLureRange: 2, perfectingLureHpPercent: 50, ...extraCombo },
    },
    hoenn: { perfectLure: false, minWildsToEngage: 1, perfectLureTimeoutMs: 10000 },
  }), { mapProvider: () => ({ tile: () => ({ walkable: true }) }) });
}
const ppTel = (tick, mobs, petHp = 100) => ({
  tick, position: { x: 100, y: 101, z: 7 }, playerName: 'Ash',
  ownPokemon: { id: 50, pos: { x: 100, y: 100, z: 7 }, healthPercent: petHp },
  healthPercent: 100, pokemonName: 'Steelix', creatures: mobs,
});

test('Power Plant (b): 8 Magnetons (6 no AoE + 2 desgarrados atras de parede) fecha cluster nos 6 e comba sem esperar os 2', () => {
  const engine = powerPlantEngine();
  /* 6 no AoE (raio 2 do summon em 100,100) + 2 longe (desgarrados). */
  const inPack = [[99,100],[101,100],[100,99],[100,101],[99,99],[101,101]].map(([x,y],i) => ppCreature(i+1, x, y));
  const stragglers = [ppCreature(90, 112, 100), ppCreature(91, 113, 101)];
  const mobs = [...inPack, ...stragglers];
  assert.equal(selectCluster(mobs, 2).inAoE.length, 6, 'cluster fecha nos 6 do nucleo');
  const r = engine.step(ppTel(1, mobs, 100), createRecorder(), 0);
  assert.equal(r.action, 'combo', '8 elegiveis (>= minCount): libera o combo sem esperar desgarrados');
});

test('Power Plant (c): 4 Magnetons com Steelix HP<=50% (embaixo do limite) fura minCount e comba', () => {
  const engine = powerPlantEngine();
  const mobs = [[99,100],[101,100],[100,99],[100,101]].map(([x,y],i) => ppCreature(i+1, x, y));
  /* HP 42 <= perfectingLureHpPercent 50 -> emergencia. */
  const r = engine.step(ppTel(1, mobs, 42), createRecorder(), 0);
  assert.equal(r.action, 'combo', 'HP de emergencia fura o minCount e comba');
});

test('Power Plant (d): so Magnetons na tela NAO conta como prioridade (nao fura minCount)', () => {
  const rules = [
    { name: 'Electabuzz', priority: 1, range: 15, minCount: 1 },
    { name: 'Magneton', priority: 2, range: 15, minCount: 8 },
    { name: '*', priority: 2, range: 15, minCount: 8 },
  ];
  const onlyMagneton = [[99,100],[101,100],[100,99],[100,101]].map(([x,y],i) => ppCreature(i+1, x, y));
  assert.equal(highestPriorityIds(onlyMagneton, rules).size, 0, 'so regra comum -> nenhum prioritario');
  /* Com Electabuzz (prioridade 1) presente -> conta como prioritario. */
  const withElecta = [...onlyMagneton, { id: 300, name: 'Electabuzz', type: 1, healthPercent: 100, canAttack: true, pos: { x: 104, y: 100, z: 7 } }];
  const ids = highestPriorityIds(withElecta, rules);
  assert.equal(ids.has(300), true, 'Electabuzz (prio superior) e prioritario');
  assert.equal(ids.has(1), false, 'Magneton (prio comum) nao e prioritario');
});

test('Power Plant (e): perfect vem PREENCHIDO (nao null) no retorno do combo', () => {
  const engine = powerPlantEngine();
  const inPack = [[99,100],[101,100],[100,99],[100,101],[99,99],[101,101],[99,101],[101,99]]
    .map(([x,y],i) => ppCreature(i+1, x, y));
  const r = engine.step(ppTel(1, inPack, 100), createRecorder(), 0);
  assert.equal(r.action, 'combo');
  assert.ok(r.perfect && typeof r.perfect === 'object', 'perfect nao pode ser null no combo: ' + JSON.stringify(r.perfect));
  assert.equal(typeof r.perfect.inAoE, 'number', 'perfect.inAoE presente');
  assert.equal((r.perfect).wildCount, inPack.length, 'perfect.wildCount = selvagens elegiveis');
  assert.equal((r.perfect).minCount, 8, 'perfect.minCount = minCount efetivo');
  assert.ok(typeof (r.perfect).reason === 'string' && r.perfect.reason.length > 0, 'perfect.reason presente');
});

test('Power Plant (f): alreadyInBox pula Best Tile mesmo com parede (alreadyOptimal:false) e comba em t=0', () => {
  const wall = new Set(['99,99,7']);
  const map = { tile: p => (p?.z === 7 ? { walkable: !wall.has(`${p.x},${p.y},${p.z}`) } : null) };
  const engine = createTargetEngine(config({
    target: {
      monsters: [{ name: 'Magneton', range: 15, minCount: 8 }], maxDistance: 15,
      combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c', bestTileEnabled: true,
        perfectingLureEnabled: true, perfectingLureRange: 2, perfectingLureHpPercent: 50, lureDelay: 3000 },
    },
    hoenn: { perfectLure: false, minWildsToEngage: 1, perfectLureTimeoutMs: 10000, bestTileMaxWaitMs: 2500 },
  }), { mapProvider: () => map });
  const mobs = [[99,100],[101,100],[100,99],[100,101],[101,101],[99,101],[101,99],[102,100]]
    .map(([x, y], i) => ppCreature(i + 1, x, y));
  const rec = createRecorder();
  const r = engine.step(ppTel(1, mobs, 100), rec, 0);
  assert.equal(r.action, 'combo', 'ja tem >=6 no AoE: pula bestTile e comba em t=0');
  assert.equal(rec.events.some(e => e.name === 'order'), false, 'nao manda order quando alreadyInBox');
});

test('Power Plant (g): ownPokemon null transitorio faz fallback na posicao do player na espera do cluster', () => {
  const engine = createTargetEngine(config({
    target: {
      monsters: [{ name: 'Magneton', range: 15, minCount: 8 }], maxDistance: 15,
      combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c', bestTileEnabled: false,
        perfectingLureEnabled: true, perfectingLureRange: 2, perfectingLureHpPercent: 50 },
    },
    hoenn: { perfectLure: false, minWildsToEngage: 1, perfectLureTimeoutMs: 10000 },
  }));
  const mobs = [[99,100],[101,100],[100,99],[100,101],[99,99],[101,101],[100,102],[102,100]]
    .map(([x, y], i) => ppCreature(i + 1, x, y));
  const r = engine.step({
    tick: 1, position: { x: 100, y: 100, z: 7 }, playerName: 'Ash',
    ownPokemon: null, healthPercent: 100, creatures: mobs,
  }, createRecorder(), 0);
  assert.equal(r.action, 'combo', 'usa player.pos no fallback e nao trava com inAoE=0');
  assert.ok(r.perfect.inAoE >= 6);
});


test('interrupcao momentanea NAO descarta pendingStairs; o passo de escada continua pendente', () => {
  /* Uma interrupcao de 1 tick (combate/amostra atrasada) zerava `pendingStairs`
   * e o Walker re-despachava o passo de escada, resetando STAIRS_TIMEOUT_MS.
   * Aqui: entra na escada, sofre `notifySkipped()` (interrupcao), e a mesma
   * posicao deve continuar em `stairs` (hold), sem re-despachar o passo. */
  const engine = createWalkerEngine(config({ walker: { loop: false, stepIntervalMs: 0, waypoints: [
    { action: 'stairs', param: 'east', pos: { x: 100, y: 100, z: 7 } },
    { action: 'walk', pos: { x: 200, y: 200, z: 7 } },
  ] } }));
  const recorder = createRecorder();
  const enter = engine.step({ tick: 1, position: { x: 100, y: 100, z: 7 } }, recorder, 0);
  assert.equal(enter.reason, 'stairs-stepping');
  assert.ok(engine.state.pendingStairs, 'pendingStairs armado');
  assert.equal(recorder.events.length, 1, 'um passo de escada despachado');

  engine.notifySkipped();
  const held = engine.step({ tick: 2, position: { x: 100, y: 100, z: 7 } }, recorder, 500);
  assert.equal(held.reason, 'stairs', 'interrupcao mantem em stairs: ' + JSON.stringify(held));
  assert.ok(engine.state.pendingStairs, 'pendingStairs sobrevive a interrupcao');
  assert.equal(recorder.events.length, 1, 'NAO re-despacha o passo de escada');
});

test('pendingStairs obsoleto (pausa levou o corpo para longe da escada) e descartado', () => {
  const engine = createWalkerEngine(config({ walker: { loop: false, stepIntervalMs: 0, waypoints: [
    { action: 'stairs', param: 'east', pos: { x: 100, y: 100, z: 7 } },
    { action: 'walk', pos: { x: 200, y: 200, z: 7 } },
  ] } }));
  const recorder = createRecorder();
  engine.step({ tick: 1, position: { x: 100, y: 100, z: 7 } }, recorder, 0);
  assert.ok(engine.state.pendingStairs);
  /* Corpo reapparece longe (andou manualmente durante pausa). */
  const next = engine.step({ tick: 2, position: { x: 150, y: 150, z: 7 } }, recorder, 500);
  assert.equal(engine.state.pendingStairs, null, 'pendente descartado fora do tile da escada');
  assert.notEqual(next.reason, 'stairs-timeout');
});

test('restartRoute reinicia uma rota finita concluida preservando a calibracao', () => {
  const engine = createWalkerEngine(config({ walker: { loop: false, stepIntervalMs: 0,
    waypoints: [{ action: 'walk', pos: { x: 100, y: 100, z: 7 } }] } }));
  const recorder = createRecorder();
  engine.step({ tick: 1, position: { x: 100, y: 100, z: 7 } }, recorder, 0);
  assert.equal(engine.state.finished, true, 'rota finita de 1 ponto concluida');
  const timingAntes = engine.chainDiagnostics.timing;
  assert.equal(engine.restartRoute(), true);
  assert.equal(engine.state.finished, false, 'restartRoute limpa finished');
  assert.equal(engine.state.index, 0, 'cursor volta ao inicio');
  assert.deepEqual(engine.chainDiagnostics.timing, timingAntes, 'timing preservado');
  const again = engine.step({ tick: 2, position: { x: 95, y: 100, z: 7 } }, recorder, 100);
  assert.notEqual(again.action, 'idle', 'volta a andar apos restart');
});

test('routeProgress preserva timing e obstaculos validos quando recria com a mesma rota', () => {
  const engine = createWalkerEngine(config({ walker: { loop: true, stepIntervalMs: 0,
    waypoints: [{ action: 'walk', pos: { x: 130, y: 100, z: 7 } }] } }));
  const recorder = createRecorder();
  engine.step({ tick: 1, position: { x: 100, y: 100, z: 7 } }, recorder, 1000);
  const snap = engine.progressSnapshot(2000);
  assert.ok(snap && Number.isFinite(snap.timing.cardinalStepMs), 'snapshot traz timing');
  assert.ok(Array.isArray(snap.timingHistory.cardinalStepMs), 'snapshot traz timingHistory');
  const clone = createWalkerEngine(config({ walker: { loop: true, stepIntervalMs: 0,
    waypoints: [{ action: 'walk', pos: { x: 130, y: 100, z: 7 } }] } }), { routeProgress: snap });
  assert.equal(clone.chainDiagnostics.timing.cardinalStepMs, snap.timing.cardinalStepMs,
    'timing restaurado do progressSnapshot');
});