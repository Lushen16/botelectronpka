'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFrameAutomation } = require('../reconstruction/automation.cjs');
const { EngineRuntime } = require('../reconstruction/engine-runtime.cjs');
const { openChainAdapter } = require('../reconstruction/telemetry/chain-adapter.cjs');
const pos = (x, y = 10) => ({ x, y, z: 7 });
const enemy = (id, hp = 100) => ({ id, hp, type: 1, name: 'Wild', pos: pos(10 + id) });
const pet = { id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(10) };
const snapshot = (seq, overrides = {}) => ({ online: true, telemetry: { seq, player: { id: 9, name: 'Demo', pos: pos(10) },
  healthPercent: 100, creaturesAvailable: true, creatures: [enemy(1), pet], ...overrides } });
const options = { monsters: ['*'], maxDistance: 4, combo: { enabled: true, sequenceText: 'm1,m2', stepDelay: 300 } };
const talks = result => result.orders.filter(order => order.name === 'talk').map(order => order.parameter);
/* No frame path, o motor mapeia `hotkey` -> pedido `potion` (mesmo canal de
 * tecla do Medicine no protocolo), nunca `talk`. Os dois nomes sao aceitos aqui
 * porque o que importa e' NAO ser chat. */
const keyPresses = result => result.orders
  .filter(order => order.name === 'hotkey' || order.name === 'potion')
  .map(order => order.parameter);

for (const count of [7, 8]) {
  test(`Perfect solta o combo do Diglett a 50% de HP com ${count} criaturas fora do raio`, () => {
    const engine = createFrameAutomation({
      target: {
        monsters: [{ name: '*', range: 15, minCount: 8 }],
        combo: {
          enabled: true, useNativeSequence: true, nativeHotkey: 'c', lureDelay: 1000,
          perfectingLureEnabled: true, perfectingLureHpPercent: 50, perfectingLureRange: 3,
          useMedicineBeforeCombo: true, medicineHotkey: 'm', clusterLureEnabled: false,
        },
      },
      hoenn: { perfectLure: false, perfectLureTimeoutMs: 10000 },
    });
    const wilds = Array.from({ length: count }, (_, i) => ({
      ...enemy(i + 10), pos: pos(14 + i % 4, 10 + Math.floor(i / 4)),
    }));
    const frame = (seq, hp) => snapshot(seq, { creatures: [{ ...pet, name: 'Diglett', hp }, ...wilds] });
    const comboOrders = result => result.orders.filter(order => order.name === 'potion');

    const waiting = engine.tick(frame(1, 51), 0);
    assert.equal(waiting.phase, count < 8 ? 'luring' : 'waiting-perfect-lure');
    assert.deepEqual(comboOrders(waiting), []);
    const emergency = engine.tick(frame(2, 50), 5000);
    assert.equal(emergency.phase, 'combo');
    assert.deepEqual(comboOrders(emergency), [{ name: 'potion', parameter: 'c' }]);
  });
}

test('Perfect prioriza o primeiro golpe sobre force-box, poção e skill de cura no limite de HP', () => {
  const engine = createFrameAutomation({
    walker: { waypoints: [{ action: 'box', pos: pos(20) }] },
    hoenn: { forceBox: true, minWildsToEngage: 1, potionHpPercent: 50, potionHotkey: 'h' },
    target: { ...options, healSkill: { enabled: true, move: 'm8', hpPercent: 50 },
      combo: { enabled: true, sequenceText: 'm1,m2', stepDelay: 300, lureDelay: 5000,
        perfectingLureEnabled: true, perfectingLureHpPercent: 30 } },
  });
  const frame = (seq, hp) => snapshot(seq, { creatures: [enemy(1), { ...pet, hp }] });
  assert.equal(engine.tick(frame(1, 80), 0).phase, 'force-box');
  const urgent = engine.tick(frame(2, 30), 50);
  assert.equal(urgent.phase, 'combo');
  assert.deepEqual(talks(urgent), ['m1']);
  assert.deepEqual(keyPresses(urgent), []);
  assert.deepEqual(keyPresses(engine.tick(frame(3, 29), 100)), ['h']);
});

test('Perfect interrompe a espera do PokeStop quando o Diglett atinge o limite', () => {
  const engine = createFrameAutomation({
    target: { ...options, combo: {
      enabled: true, sequenceText: 'm1', usePokeStop: true,
      perfectingLureEnabled: true, perfectingLureHpPercent: 50,
    } },
  });
  const frame = (seq, hp) => snapshot(seq, { creatures: [{ ...pet, name: 'Diglett', hp }, enemy(1)] });
  assert.deepEqual(talks(engine.tick(frame(1, 51), 0)), ['!pokestop'], 'PokeStop padrao e talk atomico (!pokestop)');
  assert.deepEqual(talks(engine.tick(frame(2, 50), 50)), ['m1']);
});

test('Perfect conta a borda a partir do Pokémon afastado do treinador', () => {
  const engine = createFrameAutomation({ target: {
    monsters: [{ name: '*', range: 3, minCount: 2 }], maxDistance: 3,
    combo: { enabled: true, sequenceText: 'm1', perfectingLureEnabled: true, perfectingLureRange: 2, clusterLureEnabled: false },
  } });
  const observed = (seq, petPos) => snapshot(seq, { creatures: [
    ...(petPos ? [{ ...pet, pos: petPos }] : []),
    ...[101, 102].map((id, i) => ({ ...enemy(id), pos: pos(16 + i) })),
  ] });
  assert.deepEqual(talks(engine.tick(observed(1, pos(14)), 0)), []);
  assert.deepEqual(talks(engine.tick(observed(2, pos(15)), 5000)), ['m1']);
});

test('Perfect com mínimo de três repete o combo ao confirmar um sobrevivente dentro do raio', () => {
  const engine = createFrameAutomation({
    hoenn: { perfectLure: true, minWildsToEngage: 3, comboFallbackMs: 1000 },
    target: { monsters: [{ name: '*', range: 8, minCount: 3 }],
      combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c', perfectingLureRange: 3 },
    },
  });
  const first = snapshot(1, { creatures: [pet, enemy(1), enemy(2), enemy(3)] });
  const survivor = snapshot(2, { creatures: [pet, enemy(1, 30)] });
  const combos = r => r.orders.filter(o => o.parameter === 'c').length;
  assert.equal(combos(engine.tick(first, 0)), 1);
  assert.equal(combos(engine.tick(survivor, 900)), 0);
  engine.tick(survivor, 1000);
  assert.equal(combos(engine.tick(survivor, 1050)), 1);
  assert.equal(combos(engine.tick(survivor, 2100)), 0);
});

test('ordered skills and delayed revive wait for a positive observation of the active Pokemon', () => {
  const engine = createFrameAutomation({ target: { ...options, autoRevive: { enabled: true, hotkey: 'F', interval: 500, waitForPokemon: true } } });
  assert.deepEqual(talks(engine.tick(snapshot(1), 0)), ['m1']);
  assert.deepEqual(talks(engine.tick(snapshot(2), 299)), []);
  assert.deepEqual(talks(engine.tick(snapshot(3), 300)), ['m2']);
  assert.equal(engine.tick(snapshot(4), 799).phase, 'revive-delay');
  assert.deepEqual(engine.tick(snapshot(5), 800).orders, [{ name: 'potion', parameter: 'F' }]);
  assert.equal(engine.tick(snapshot(6, { creatures: [enemy(1)] }), 801).phase, 'await-pokemon');
  assert.equal(engine.tick(snapshot(7), 900).pokemonObserved, true);
});

test('damage requires lower HP; unchanged HP rotates to a different coordinate', () => {
  const engine = createFrameAutomation({ target: { monsters: ['*'], maxDistance: 5, damageTimeoutMs: 400 } });
  const step = (seq, hp) => engine.tick(snapshot(seq, { creatures: [enemy(1,hp),enemy(2)] }), (seq-1)*500);
  assert.deepEqual(step(1,100).orders[0], { name: 'attack', parameter: { x: 11, y: 10 } });
  assert.equal(step(2,100).targetId, 2);
  assert.equal(engine.state.target.effectVerified, false);
  assert.equal(engine.tick(snapshot(3,{ creatures:[enemy(2,70)] }), 600).effectVerified, true);
});

test('pause, provider loss, map change and entity change cancel pending skills', () => {
  for (const interrupt of [{ ...snapshot(2), paused: true }, null, snapshot(2,{ mapId: 2 }),
    snapshot(2,{ player: { id: 20, pos: pos(10) } })]) {
    const engine = createFrameAutomation({ target: options });
    assert.deepEqual(talks(engine.tick(snapshot(1), 0)), ['m1']);
    assert.deepEqual(engine.tick(interrupt, 300).orders, []);
    engine.tick(snapshot(3), 600);
    assert.ok(engine.state.target.comboIndex <= 1);
  }
});

test('pokemon potion respects cooldown, ignores trainer HP, and blind never interprets residual targets', () => {
  const engine = createFrameAutomation({ hoenn: { potionHpPercent: 30, potionHotkey: 'P', potionCooldownMs: 1000 } });
  assert.deepEqual(engine.tick(snapshot(0, { healthPercent: 10, ownPokemon: { id: 3, name: 'Pet', hp: 100, ownPokemon: true }, creaturesAvailable: false }), 0).orders, []);
  const step = (seq, now) => engine.tick(snapshot(seq, { healthPercent: 100, ownPokemon: { id: 3, name: 'Pet', hp: 20, ownPokemon: true }, creaturesAvailable: false }), now);
  assert.equal(step(1, 0).orders[0].parameter, 'P');
  assert.equal(step(2, 500).wildCount, null);
  assert.deepEqual(step(3, 999).orders, []);
  assert.equal(step(4, 1000).phase, 'pokemon-potion');
});

test('corpse id, fallback, per-body retry limit and walker hold', () => {
  const engine = createFrameAutomation({ looting: { captureEnabled:true, captureAfterCombat:true, captureDelay:500,
    maxAttemptsPerCorpse:2, captureEntries:[{ corpseId:20, ballSlot:1, fallbackBallKey:'B' }] } });
  const step = (seq,now) => engine.tick(snapshot(seq,{ creatures:[], itemsAvailable:true, items:[{ id:20, pos:pos(12), stack:0 }] }),now);
  assert.equal(step(1,0).orders[0].parameter.ballSlot,1);
  assert.equal(step(2,499).pauseWalker,true);
  assert.equal(step(3,500).orders[0].parameter.ballKey,'B');
  assert.equal(step(4,1000).pauseWalker,false);
});

test('observed empty waits for combat end; blacked-out frames cannot trigger after-combat capture', () => {
  const engine = createFrameAutomation({ target:{ ...options,endCombatDelayMs:500 } });
  engine.tick(snapshot(1),0);
  assert.equal(engine.tick(snapshot(2,{ creatures:[] }),100).phase,'await-combat-end');
  assert.equal(engine.tick(snapshot(3,{ creatures:[] }),600).phase,'walker');
  assert.equal(engine.tick(snapshot(4,{ creaturesAvailable:false }),650).phase,'blind');
});

test('returns the Pokémon to defensive mode once after the last lure target is gone', () => {
  const engine = createFrameAutomation({ target: { ...options, endCombatDelayMs: 500,
    combatStanceAuto: { enabled: true } } });
  const defensiveOrders = (seq, now, creatures) =>
    talks(engine.tick(snapshot(seq, { creatures }), now)).filter(text => text === '#s defensive');
  assert.deepEqual(defensiveOrders(1, 0, [enemy(1), enemy(2), pet]), []);
  assert.deepEqual(defensiveOrders(2, 300, [enemy(2), pet]), []);
  assert.deepEqual(defensiveOrders(3, 600, [pet]), []);
  assert.deepEqual(defensiveOrders(4, 1100, [pet]), ['#s defensive']);
  assert.deepEqual(defensiveOrders(5, 1600, [pet]), []);
});

test('force box issues a waypoint decision without estimating player movement', () => {
  const box = { action:'box',pos:pos(13) };
  const engine = createFrameAutomation({ walker:{waypoints:[box]}, hoenn:{forceBox:true,minWildsToEngage:1}, target:options });
  assert.deepEqual(engine.tick(snapshot(1),0).waypoint,box);
  assert.deepEqual(engine.tick(snapshot(2),9999).waypoint,box);
  assert.deepEqual(talks(engine.tick(snapshot(3,{player:{id:9,pos:pos(13)}}),10000)),['m1']);
});

test('exported alert state distinguishes missing perception from disappearance', () => {
  const engine = createFrameAutomation({alerts:{rules:[{name:'wild',type:'creature',creatureName:'Wild',enabled:true,creatureRange:3},
    {name:'off',type:'disconnected',enabled:true}]}});
  assert.equal(engine.tick(snapshot(1),0).monitor.actions[0].ruleId,'wild');
  engine.tick(snapshot(2,{creaturesAvailable:false}),100);
  assert.equal(engine.tick(snapshot(3),200).monitor.actions.length,0);
  assert.deepEqual(engine.tick(null,300).monitor.actions,[]);
  assert.deepEqual(engine.tick({online:false},301).monitor.actions,[]);
  assert.equal(engine.tick({online:false},302).monitor.actions[0].ruleId,'off');
  assert.equal(engine.state.alerts.find(rule=>rule.ruleId==='off').phase,'suppressed');
});

test('literal autocombo, range and finishRemaining release', () => {
  const engine = createFrameAutomation({ target: { ...options, combo: { enabled:true, sequenceText:'!autocombo', finishRemainingCount:1 } } });
  assert.deepEqual(talks(engine.tick(snapshot(1,{creatures:[enemy(9)]}),0)),[]);
  assert.deepEqual(talks(engine.tick(snapshot(2,{creatures:[enemy(1),enemy(2),pet]}),300)),['!autocombo']);
  assert.equal(engine.tick(snapshot(3),600).phase,'walker');
  assert.equal(engine.tick(snapshot(4),900).pauseWalker,false);
});

test('observed heal, reset, and return are distinct orders', () => {
  const engine = createFrameAutomation({ healer:{healPokemonName:'Pet',healHpPercent:40,healMoveSlot:2,
    healResetSlot:4,returnPokemonName:'Other'} });
  const step = (seq,hp) => engine.tick(snapshot(seq,{healthPercent:hp,creatures:[pet],
    roster:[{name:'Pet',slot:1,uuid:'pet'},{name:'Other',slot:2,uuid:'other'}],activeSlot:1}),seq*1000);
  assert.deepEqual(talks(step(1,30)),['m2']);
  assert.deepEqual(talks(step(2,90)),['m4']);
  assert.deepEqual(step(3,90).orders,[{name:'switchPokemon',parameter:'Other'}]);
});

test('fresh chat and HP edges respect configured cooldown, independently', () => {
  const engine = createFrameAutomation({alerts:{rules:[
    {name:'chat',type:'chat',enabled:true,cooldownMs:1000},
    {name:'hp',type:'hp',enabled:true,hpThreshold:30,hpOnce:true,cooldownMs:1000},
  ]}});
  const step = (seq,now,hp) => engine.tick(snapshot(seq,{healthPercent:hp,alertEvents:[{id:seq,kind:'talk'}]}),now)
    .monitor.actions.map(action=>action.ruleId);
  assert.deepEqual(step(1,0,20),['chat','hp']);
  assert.deepEqual(step(2,100,80),[]);
  assert.deepEqual(step(3,200,20),[]);
  assert.deepEqual(step(4,1100,80),['chat']);
  assert.deepEqual(step(5,1200,20),['hp']);
});

test('nativeHotkey in frame mode fires hotkey instead of !autocombo; empty hotkey uses !autocombo', () => {
  const withKey = createFrameAutomation({
    target: { monsters: ['*'], maxDistance: 5, combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'F7', autocomboBootstrap: 0 } },
  });
  const ordersWithKey = withKey.tick(snapshot(1), 0).orders;
  assert.equal(ordersWithKey.some(o => o.name === 'potion' && o.parameter === 'F7'), true);
  assert.equal(ordersWithKey.some(o => o.name === 'talk' && o.parameter === '!autocombo'), false,
    'com bootstrap desligado, nativeHotkey nao manda !autocombo');

  const withoutKey = createFrameAutomation({
    target: { monsters: ['*'], maxDistance: 5, combo: { enabled: true, useNativeSequence: true, nativeHotkey: '' } },
  });
  const ordersWithoutKey = withoutKey.tick(snapshot(1), 0).orders;
  assert.equal(ordersWithoutKey.some(o => o.name === 'talk' && o.parameter === '!autocombo'), true);
});

test('explicit monster minCount > 1 keeps luring when hoenn.minWildsToEngage is 1 without perfectLure', () => {
  const engine = createFrameAutomation({
    hoenn: { minWildsToEngage: 1, perfectLure: false },
    target: { monsters: [{ name: '*', minCount: 8, range: 7, priority: 1 }], combo: { enabled: true, useNativeSequence: true } },
  });
  const tick = engine.tick(snapshot(1, { creatures: [enemy(1), pet] }), 0);
  assert.equal(tick.pauseWalker, false);
  assert.deepEqual(tick.orders, []);
});

test('chain: passo temporizado do combo avanca no MESMO seq por now, sem re-atacar', () => {
  const engine = createFrameAutomation({ target: { ...options, autoRevive: { enabled: false } } });
  const snap = snapshot(1);
  /* Primeiro tick abre o combo com m1 + attack. */
  const first = engine.tick(snap, 0);
  assert.deepEqual(talks(first), ['m1']);
  const ataques1 = first.orders.filter(o => o.name === 'attack').length;
  /* MESMO seq (amostra repetida no chain), now avancou 300 ms: a proxima skill
   * do combo (m2) deve sair SEM nova amostra, e NENHUM novo attack. */
  const timed = engine.tick(snap, 300);
  assert.deepEqual(talks(timed), ['m2'], 'combo avanca por now dentro da mesma janela de 5s');
  assert.equal(timed.orders.filter(o => o.name === 'attack').length, 0,
    'attack duplicado no mesmo seq deve ser bloqueado');
  assert.equal(ataques1, 1);
  /* now antes do proximo stepDelay: nada. */
  assert.deepEqual(engine.tick(snap, 400).orders.filter(o => o.name === 'talk'), []);
});

test('acompanhamento distance: holdWalker quando o Pokemon se afasta, solta ao reagrupar', () => {
  const config = { target: { monsters: [], luring: { enabled: true, maxDistance: 3 } } };
  const engine = createFrameAutomation(config);
  const far = snapshot(1, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(20) }] });
  const held = engine.tick(far, 0);
  assert.equal(held.pokemonFollow.mode, 'distance');
  assert.equal(held.pokemonFollow.holdWalker, true);
  assert.equal(held.pauseWalker, true, 'deve segurar o walker enquanto afastado');
  assert.equal(held.pokemonFollow.reason, 'distance');
  const near = snapshot(2, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(10) }] });
  const released = engine.tick(near, 100);
  assert.equal(released.pokemonFollow.holdWalker, false);
  assert.equal(released.pokemonFollow.status, 'in-range');
});

test('acompanhamento dynamic: NAO pausa para recuperar; empurra o Pokemon pra frente (coleira)', () => {
  /* Lure dinamico = o personagem continua andando; o bot manda `order` pro
   * Pokemon ir a frente. So' pausa pela COLEIRA (pet atras alem de leashMax),
   * com histerese em leashResume. */
  const config = { target: { monsters: [], luring: { frontEnabled: true, maxDistance: 3, frontRegroupSteps: 2, frontRegroupMargin: 5, leashMaxSqm: 6, leashResumeSqm: 4 } } };
  const corridorEast = { walkerActive: true, corridorAhead: [pos(11), pos(12), pos(13)] };
  const engine = createFrameAutomation(config);
  // pet atras 3 SQM (oeste) -> anda, sem pausar.
  const r3 = engine.tick(snapshot(1, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(7) }] }), 0, corridorEast);
  assert.equal(r3.pokemonFollow.mode, 'dynamic');
  assert.equal(r3.pokemonFollow.holdWalker, false);
  assert.equal(r3.pauseWalker, false, 'nao pausa para recuperar (lure dinamico)');
  // pet atras 5 SQM (ainda <= leashMax 6) -> anda e emite order de follow (pet pra frente).
  const r5 = engine.tick(snapshot(2, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(5) }] }), 600, corridorEast);
  assert.equal(r5.pokemonFollow.holdWalker, false, 'ainda dentro do leash: continua');
  assert.equal(r5.pauseWalker, false);
  assert.equal(r5.orders.some(o => o.name === 'order'), true, 'emite order para o Pokemon acompanhar');
});

test('acompanhamento dynamic: para so quando o pet fica atras alem do leashMax', () => {
  const config = { target: { monsters: [], luring: { frontEnabled: true, maxDistance: 3, frontRegroupSteps: 2, frontRegroupMargin: 5, leashMaxSqm: 6, leashResumeSqm: 4 } } };
  const corridorEast = { walkerActive: true, corridorAhead: [pos(11), pos(12), pos(13)] };
  const engine = createFrameAutomation(config);
  const far = engine.tick(snapshot(1, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(1) }] }), 0, corridorEast); // dist 9 > 6, atras
  assert.equal(far.pokemonFollow.holdWalker, true);
  assert.equal(far.pauseWalker, true);
  assert.equal(far.pokemonFollow.status, 'leash');
  const mid = engine.tick(snapshot(2, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(5) }] }), 100, corridorEast); // dist 5 > resume 4, <= max 6
  assert.equal(mid.pokemonFollow.holdWalker, true, 'histerese: mantem ate <= resume');
  const back = engine.tick(snapshot(3, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(6) }] }), 200, corridorEast); // dist 4 <= resume
  assert.equal(back.pokemonFollow.holdWalker, false, 'voltou a <= leashResume: retoma');
});

test('acompanhamento Blind: creaturesAvailable=false retorna status Blind e nao segura', () => {
  const config = { target: { monsters: [], luring: { enabled: true, maxDistance: 3 } } };
  const engine = createFrameAutomation(config);
  const blind = snapshot(1, { creaturesAvailable: false });
  const r = engine.tick(blind, 0);
  assert.equal(r.pokemonFollow.status, 'Blind');
  assert.equal(r.pokemonFollow.reason, 'creatures-unavailable');
  assert.equal(r.pokemonFollow.holdWalker, false, 'Blind nao segura o walker por acompanhamento');
});

test('chain: combo multi-step que termina em runTimedStep arma autoRevive dentro da mesma janela 5s', () => {
  const engine = createFrameAutomation({
    target: { ...options, autoRevive: { enabled: true, hotkey: 'F', interval: 500, waitForPokemon: false } },
  });
  const snap = snapshot(1);
  const first = engine.tick(snap, 0);
  assert.deepEqual(talks(first), ['m1']);
  assert.equal(first.orders.filter(o => o.name === 'attack').length, 1);

  const second = engine.tick(snap, 300);
  assert.deepEqual(talks(second), ['m2']);
  assert.equal(second.orders.filter(o => o.name === 'attack').length, 0);
  assert.ok(engine.state.revive, 'combo concluido em runTimedStep deve armar autoRevive');

  assert.equal(engine.tick(snap, 600).orders.length, 0, 'antes de due nao envia revive');
  const rev = engine.tick(snap, 850);
  assert.deepEqual(rev.orders, [{ name: 'potion', parameter: 'F' }],
    'autoRevive deve disparar no mesmo seq apos interval');
});

test('acompanhamento distance e dynamic (range >= hold) liberam apos HOLD_TIMEOUT_MS (8s) por 3s', () => {
  const distCfg = { target: { monsters: [], luring: { enabled: true, maxDistance: 3 } } };
  const distEngine = createFrameAutomation(distCfg);
  const far = snapshot(1, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(20) }] });
  assert.equal(distEngine.tick(far, 0).pokemonFollow.holdWalker, true);
  assert.equal(distEngine.tick(far, 7900).pokemonFollow.holdWalker, true);
  const rel1 = distEngine.tick(far, 8000);
  assert.equal(rel1.pokemonFollow.status, 'release');
  assert.equal(rel1.pokemonFollow.holdWalker, false);
  assert.equal(distEngine.tick(far, 10500).pokemonFollow.status, 'release');
  assert.equal(distEngine.tick(far, 11000).pokemonFollow.holdWalker, true);

  const dynCfg = { target: { monsters: [], luring: { frontEnabled: true, maxDistance: 3, frontRegroupSteps: 1, frontRegroupMargin: 6, leashMaxSqm: 6, leashResumeSqm: 4 } } };
  const dynEngine = createFrameAutomation(dynCfg);
  const veryFar = snapshot(1, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(20) }] });
  const reg = dynEngine.tick(veryFar, 0);
  assert.equal(reg.pokemonFollow.status, 'leash', 'pet atras alem do leash -> segura');
  assert.equal(reg.pokemonFollow.holdWalker, true, 'range > leashMax sem corredor aguarda ate timeout');
  const dynRel = dynEngine.tick(veryFar, 8000);
  assert.equal(dynRel.pokemonFollow.status, 'release');
  assert.equal(dynRel.pokemonFollow.holdWalker, false);
});

test('B1: combo de 4 skills (stepDelay 1100) completa na mesma janela sem descontar ataques suprimidos', () => {
  const engine = createFrameAutomation({
    target: { monsters: ['*'], maxDistance: 4, combo: { enabled: true, sequenceText: 'm1,m2,m3,m4', stepDelay: 1100 } },
  });
  const snap = snapshot(1);
  const r0 = engine.tick(snap, 0);
  const r1 = engine.tick(snap, 1100);
  const r2 = engine.tick(snap, 2200);
  const r3 = engine.tick(snap, 3300);
  assert.equal(r0.orders.filter(o => o.name === 'attack').length, 1);
  assert.deepEqual(talks(r0), ['m1']);
  assert.equal(r1.orders.filter(o => o.name === 'attack').length, 0);
  assert.deepEqual(talks(r1), ['m2']);
  assert.equal(r2.orders.filter(o => o.name === 'attack').length, 0);
  assert.deepEqual(talks(r2), ['m3']);
  assert.equal(r3.orders.filter(o => o.name === 'attack').length, 0);
  assert.deepEqual(talks(r3), ['m4']);
  assert.equal(r3.phase, 'combo');
  assert.equal(engine.state.target.comboCompletedAt, 3300);
});

test('B2: revive com waitForPokemon exige observacao posterior ao envio e falha no timeout sem nova amostra', () => {
  const cfg = {
    hoenn: { pokeReadyTimeoutMs: 3000 },
    target: { ...options, autoRevive: { enabled: true, hotkey: 'F', interval: 500, waitForPokemon: true } },
  };
  const e1 = createFrameAutomation(cfg);
  const snap1 = snapshot(1);
  assert.deepEqual(talks(e1.tick(snap1, 0)), ['m1']);
  assert.deepEqual(talks(e1.tick(snap1, 300)), ['m2']);
  assert.deepEqual(e1.tick(snap1, 800).orders, [{ name: 'potion', parameter: 'F' }]);
  const wait1 = e1.tick(snap1, 801);
  assert.equal(wait1.phase, 'await-pokemon', 'mesmo seq nao pode usar observacao pre-envio');
  assert.deepEqual(wait1.orders, []);
  const wait2 = e1.tick(snap1, 900);
  assert.equal(wait2.phase, 'await-pokemon', 'nao pode iniciar novo combo antes de confirmar/expirar revive');
  assert.deepEqual(wait2.orders, []);
  const expired = e1.tick(snap1, 3800);
  assert.equal(expired.phase, 'revive-finished');
  assert.equal(expired.pokemonObserved, false, 'timeout sem nova amostra conclui sem observacao confirmada');

  const e2 = createFrameAutomation(cfg);
  e2.tick(snap1, 0);
  e2.tick(snap1, 300);
  e2.tick(snap1, 800);
  assert.equal(e2.tick(snap1, 801).phase, 'await-pokemon');
  const observed = e2.tick(snapshot(2), 900);
  assert.equal(observed.phase, 'revive-finished');
  assert.equal(observed.pokemonObserved, true);
});

test('B3: passo temporizado preserva contexto BOX e respeita espera do Perfect Lure apos timeout', () => {
  const cfg = {
    walker: { waypoints: [{ action: 'box', pos: pos(10) }] },
    hoenn: { forceBox: true, minWildsToEngage: 2, perfectLureTimeoutMs: 1000 },
    target: {
      monsters: ['*'],
      maxDistance: 7,
      combo: {
        enabled: true, sequenceText: 'm1,m2', stepDelay: 300,
        perfectingLureEnabled: true, perfectingLureRange: 1, perfectingLureHpPercent: 30,
        clusterLureEnabled: false,
      },
    },
  };
  const creatures = [enemy(1), { id: 2, hp: 100, type: 1, name: 'Far', pos: pos(15) }, pet];
  const engine = createFrameAutomation(cfg);
  const first = engine.tick(snapshot(1, { creatures }), 0);
  assert.equal(first.phase, 'waiting-perfect-lure');
  assert.deepEqual(talks(first), []);

  const repeated = engine.tick(snapshot(1, { creatures }), 1500);
  assert.equal(repeated.phase, 'waiting-perfect-lure', 'em BOX o passo temporizado nao libera por timeout');
  assert.deepEqual(talks(repeated), []);

  const fresh = engine.tick(snapshot(2, { creatures }), 1600);
  assert.equal(fresh.phase, 'waiting-perfect-lure');
  assert.deepEqual(talks(fresh), []);
});

test('* ataca todos os monstros selvagens da hunt e reconhece Diglett type=3 (id 0x404ac3f8) como ownPokemon', () => {
  const engine = createFrameAutomation({
    target: {
      monsters: [{ name: '*', range: 15, minCount: 1 }],
      ignoredCreaturesText: 'Mr. Mime',
      maxDistance: 15,
      combo: { enabled: true, sequenceText: 'm1', stepDelay: 300 },
    },
  });
  const creatures = [
    { id: 0x404ac3f8, hp: 100, type: 3, name: 'Diglett', pos: pos(10) },
    { id: 101, hp: 100, type: 1, name: 'Shiny Electabuzz', pos: pos(11) },
    { id: 102, hp: 100, type: 1, name: null, pos: pos(12) },
    { id: 103, hp: 100, type: 1, name: 'Mr. Mime', pos: pos(10) },
  ];
  const r1 = engine.tick(snapshot(1, { creatures }), 0);
  assert.equal(r1.targetId, 101, 'nao pode confundir Diglett type=3 com alvo e deve atacar selvagem longo');
  assert.equal(r1.wildCount, 2, 'Shiny Electabuzz + monstro sem nome decodificado');
  assert.equal(r1.orders.some(o => o.name === 'attack'), true);

  const engine2 = createFrameAutomation({
    target: { monsters: [{ name: '*', range: 15, minCount: 1 }], maxDistance: 15, combo: { enabled: true, sequenceText: 'm1', stepDelay: 300 } },
  });
  const r2 = engine2.tick(snapshot(1, {
    creatures: [
      { id: 0x404ac3f8, hp: 100, type: 3, name: 'Diglett', pos: pos(10) },
      { id: 102, hp: 100, type: 1, name: '', pos: pos(11) },
    ],
  }), 0);
  assert.equal(r2.targetId, 102, 'regra * deve atacar selvagem mesmo sem nome decodificado');
  assert.equal(r2.orders.some(o => o.name === 'attack'), true);
});

test('pos-revive com waitForPokemon=false nao entra em loop na mesma janela e aguarda Perfect Lure antes do proximo combo/revive', () => {
  const cfg = {
    walker: { waypoints: [{ action: 'walk', pos: pos(20) }] },
    hoenn: { minWildsToEngage: 1, perfectLure: false, perfectLureMinHp: 60, perfectLureTimeoutMs: 10000 },
    target: {
      monsters: [{ name: '*', range: 15, minCount: 1 }],
      maxDistance: 15,
      combo: {
        enabled: true, useNativeSequence: true, nativeHotkey: 'c', lureDelay: 1000,
        perfectingLureEnabled: true, perfectingLureRange: 3, perfectingLureHpPercent: 30,
        bestTileEnabled: true, finishRemainingCount: 0, clusterLureEnabled: false,
      },
      autoRevive: { enabled: true, hotkey: 'f', interval: 1500, waitForPokemon: false },
    },
  };
  const engine = createFrameAutomation(cfg);
  const frameWith = (seq, wildXs, petHp = 80) => snapshot(seq, {
    creatures: [
      { id: 8, hp: petHp, type: 3, ownPokemon: true, name: 'Diglett', pos: pos(10) },
      ...wildXs.map((x, i) => ({ id: 100 + i, hp: 100, type: 1, name: 'Wild' + i, pos: pos(x) })),
    ],
  });

  // seq=1 (t=0): abre ataque com lureDelay 1000
  const r0 = engine.tick(frameWith(1, [11, 12, 13], 80), 0);
  assert.equal(r0.orders.some(o => o.name === 'attack'), true);
  assert.equal(r0.orders.some(o => o.name === 'potion'), false);

  // seq=1 (t=1000): dispara hotkey 'c' do AutoCombo UMA vez e arma revive para t=2500
  const r1 = engine.tick(frameWith(1, [11, 12, 13], 80), 1000);
  assert.deepEqual(r1.orders, [{ name: 'talk', parameter: '!autocombo' }, { name: 'potion', parameter: 'c' }]);

  // seq=1 (t=1500): ainda em revive-delay
  const rDelay = engine.tick(frameWith(1, [11, 12, 13], 80), 1500);
  assert.equal(rDelay.phase, 'revive-delay');
  assert.deepEqual(rDelay.orders, []);

  // seq=1 (t=2500): dispara revive 'f' UMA vez
  const rRev = engine.tick(frameWith(1, [11, 12, 13], 80), 2500);
  assert.equal(rRev.phase, 'revive');
  assert.deepEqual(rRev.orders, [{ name: 'potion', parameter: 'f' }]);

  // seq=1 (t=2550..4900): finaliza revive e SEGURA a mesma janela sem loop de combo+revive
  const rFin = engine.tick(frameWith(1, [11, 12, 13], 80), 2550);
  assert.equal(rFin.phase, 'revive-finished');
  assert.deepEqual(rFin.orders, []);
  for (const t of [2600, 3500, 4900]) {
    const rHold = engine.tick(frameWith(1, [11, 12, 13], 80), t);
    assert.equal(rHold.phase, 'await-post-revive');
    assert.deepEqual(rHold.orders, []);
  }

  // seq=2 (t=5000): nova amostra com 3 monstros ainda fora da range do Perfect (dist 6): DEVE esperar Perfect Lure!
  const rNextLure = engine.tick(frameWith(2, [16, 16, 17], 50), 5000);
  assert.equal(rNextLure.phase, 'waiting-perfect-lure');
  assert.deepEqual(rNextLure.orders, []);

  // seq=3 (t=5500): 2 dentro da range (11,12) e 1 fora (15): continua esperando todos no raio (HP=50 > 30)
  const rPartial = engine.tick(frameWith(3, [11, 12, 15], 50), 5500);
  assert.equal(rPartial.phase, 'waiting-perfect-lure');
  assert.deepEqual(rPartial.orders, []);

  // seq=4 (t=6000): todos no raio <= 3 -> comba #2 ('c') e depois revive #2 ('f') apenas uma vez
  const rCombo2 = engine.tick(frameWith(4, [11, 12, 13], 80), 6000);
  assert.equal(rCombo2.phase, 'combo');
  assert.deepEqual(rCombo2.orders.filter(o => o.name === 'potion'), [{ name: 'potion', parameter: 'c' }]);

  const rRev2 = engine.tick(frameWith(4, [11, 12, 13], 80), 7500);
  assert.equal(rRev2.phase, 'revive');
  assert.deepEqual(rRev2.orders, [{ name: 'potion', parameter: 'f' }]);

  const rHold2 = engine.tick(frameWith(4, [11, 12, 13], 80), 8000);
  assert.equal(rHold2.phase, 'revive-finished');
  assert.deepEqual(rHold2.orders, []);
  const rHold2b = engine.tick(frameWith(4, [11, 12, 13], 80), 8100);
  assert.equal(rHold2b.phase, 'await-post-revive');
  assert.deepEqual(rHold2b.orders, []);

  // seq=5 (t=10000): sem monstros vivos -> volta para o walker
  const rWalk = engine.tick(frameWith(5, [], 100), 10000);
  assert.equal(rWalk.phase, 'walker');
  assert.equal(rWalk.allowMovement, true);
});

test('BestTile integrado no frame-automation emite uma ordem para tile 8/8, aguarda mesma janela e comba na janela seguinte', () => {
  const walls = new Set(['9,10,7', '9,9,7', '9,11,7']);
  const map = { tile: p => (p?.z === 7 ? { walkable: !walls.has(`${p.x},${p.y},${p.z}`) } : null) };
  const engine = createFrameAutomation({
    target: {
      monsters: [{ name: '*', range: 15, minCount: 1 }],
      maxDistance: 15,
      combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c', bestTileEnabled: true, perfectingLureEnabled: true, perfectingLureRange: 3, perfectingLureHpPercent: 30 },
    },
  }, undefined, { mapProvider: () => map });

  const makeSnap = (seq, petX, wildX) => ({
    online: true,
    telemetry: {
      seq,
      player: { id: 1, name: 'Demo', pos: { x: 8, y: 10, z: 7 } },
      healthPercent: 100,
      creaturesAvailable: true,
      creatures: [
        { id: 8, hp: 100, type: 3, ownPokemon: true, name: 'Diglett', pos: { x: petX, y: 10, z: 7 } },
        { id: 99, hp: 100, type: 1, name: 'Wild', pos: { x: wildX, y: 10, z: 7 } },
      ],
    },
  });

  const o1 = engine.tick(makeSnap(1, 10, 14), 0);
  assert.equal(o1.phase, 'best-tile-order');
  assert.deepEqual(o1.orders, [{ name: 'order', parameter: { pos: { x: 12, y: 10, z: 7 } } }]);

  const oHold = engine.tick(makeSnap(1, 10, 14), 1000);
  assert.equal(oHold.phase, 'best-tile-wait');
  assert.deepEqual(oHold.orders, []);

  const pending = engine.tick(makeSnap(2, 10, 14), 1200);
  assert.equal(pending.phase, 'best-tile-wait');
  assert.deepEqual(pending.orders, [], 'uma amostra nova nao reenvia a mesma ordem pendente');

  const stalled = engine.tick(makeSnap(3, 10, 14), 1450);
  assert.equal(stalled.phase, 'waiting-perfect-lure');
  assert.deepEqual(stalled.orders, []);
  const o2 = engine.tick(makeSnap(4, 12, 13), 5000);
  assert.equal(o2.phase, 'combo');
  assert.deepEqual(o2.orders.some(o => o.name === 'potion' && o.parameter === 'c'), true);
});

test('Dynamic Lure emite follow order keepWalk relativo a projectedPos durante caminhada e 1 order por sampleSeq', () => {
  const cfg = { target: { monsters: [], luring: { frontEnabled: true, frontRegroupMargin: 5, frontRegroupSteps: 3 } } };
  const engine = createFrameAutomation(cfg, undefined, { mapProvider: () => ({ tile: () => ({ walkable: true }) }) });
  const snap1 = snapshot(1, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(10) }] });
  const r1 = engine.tick(snap1, 0, {
    walkerActive: true,
    projectedPos: pos(10),
    corridorAhead: [pos(11), pos(12), pos(13)],
  });
  assert.equal(r1.phase, 'walker');
  assert.equal(r1.orders.length, 1);
  assert.equal(r1.orders[0].name, 'order');
  assert.deepEqual(r1.orders[0].parameter, { pos: pos(13), dx: 3, dy: 0 });
  assert.equal(r1.orders[0].extra.keepWalk, true);

  // MESMO sampleSeq (seq 1), projecao avancando e cooldown vencido: NAO reenvia.
  // O dedupe e' por amostra de telemetria, nao por destino (que muda por tick).
  const rMidHold = engine.tick(snap1, 300, {
    walkerActive: true,
    projectedPos: pos(12),
    corridorAhead: [pos(13), pos(14), pos(15)],
  });
  assert.deepEqual(rMidHold.orders, []);

  const rMidAhead1 = engine.tick(snap1, 450, {
    walkerActive: true,
    projectedPos: pos(15),
    corridorAhead: [pos(16), pos(17), pos(18)],
  });
  assert.deepEqual(rMidAhead1.orders, [], 'mesmo seq, mesmo com proj avancando e cooldown vencido: no maximo 1 order/amostra');

  const rMidAhead2 = engine.tick(snap1, 900, {
    walkerActive: true,
    projectedPos: pos(16),
    corridorAhead: [pos(17), pos(18), pos(19)],
  });
  assert.deepEqual(rMidAhead2.orders, []);

  // Amostra NOVA (seq 2) libera o follow mesmo que o destino coincida. Pet para
  // tras em (10,10) e player em (14,10) (dist 4 > Liberar 3): puxa 1 SQM a frente.
  const snap2 = snapshot(2, {
    player: { id: 9, name: 'Demo', pos: pos(14) },
    creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(10) }],
  });
  const rLagFresh = engine.tick(snap2, 1350, {
    walkerActive: true,
    projectedPos: pos(14),
    corridorAhead: [pos(15), pos(16), pos(17)],
  });
  assert.equal(rLagFresh.orders.length, 1);
  assert.deepEqual(rLagFresh.orders[0].parameter, { pos: pos(15), dx: 1, dy: 0 });
});

test('Dynamic Lure: nao pausa em frontRegroupMargin; pausa so pelo leash e respeita granularidade do follow', () => {
  /* Recuperar=3, Liberar=2 NAO pausam mais o Walker (lure dinamico anda). O que
   * manda na pausa e' o leash (default 6/4). `frontRegroupSteps` continua
   * definindo o tile de follow (1 SQM quando o pet esta perto do limiar). */
  const eng3 = createFrameAutomation({
    target: { monsters: [], luring: { frontEnabled: true, frontRegroupMargin: 3, frontRegroupSteps: 2 } },
  });
  // dist 2 -> anda, sem pausar.
  const r2 = eng3.tick(snapshot(1, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(12) }] }), 0);
  assert.equal(r2.pokemonFollow.holdWalker, false);
  // dist 3 (== frontRegroupMargin antigo): NAO pausa (so' leash default 6 pausa).
  const r3 = eng3.tick(snapshot(2, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(13) }] }), 100);
  assert.equal(r3.pokemonFollow.status, 'in-range', 'lure dinamico nao para em Recuperar');
  assert.equal(r3.pokemonFollow.holdWalker, false);
  // dist 4 (pet atras 4 <= leash 6): continua.
  const r4 = eng3.tick(snapshot(3, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(14) }] }), 600);
  assert.equal(r4.pokemonFollow.holdWalker, false);
  // dist 8 (pet atras 8 > leash 6): pausa pela coleira.
  const r8 = eng3.tick(snapshot(4, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(18) }] }), 1100);
  assert.equal(r8.pokemonFollow.status, 'leash');
  assert.equal(r8.pokemonFollow.holdWalker, true);
});

test('BestTile timeout no modo chain com mapa cai direto para combo no mesmo frame sem perder 5s', () => {
  const walls = new Set(['9,10,7', '9,9,7', '9,11,7']);
  const map = { tile: p => (p?.z === 7 ? { walkable: !walls.has(`${p.x},${p.y},${p.z}`) } : null) };
  const engine = createFrameAutomation({
    target: {
      monsters: [{ name: '*', range: 15, minCount: 1 }],
      maxDistance: 15,
      combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c', bestTileEnabled: true, perfectingLureEnabled: true, perfectingLureRange: 3 },
    },
    hoenn: { minWildsToEngage: 1, bestTileMaxWaitMs: 2500 },
  }, undefined, { mapProvider: () => map });
  const makeSnap = (seq) => ({
    online: true,
    telemetry: {
      seq, player: { id: 1, name: 'Demo', pos: { x: 8, y: 10, z: 7 } },
      healthPercent: 100, creaturesAvailable: true,
      creatures: [
        { id: 8, hp: 100, type: 3, ownPokemon: true, name: 'Diglett', pos: { x: 10, y: 10, z: 7 } },
        { id: 99, hp: 100, type: 1, name: 'Wild', pos: { x: 11, y: 10, z: 7 } },
      ],
    },
  });
  const o1 = engine.tick(makeSnap(1), 0);
  assert.equal(o1.phase, 'best-tile-order');
  const o2 = engine.tick(makeSnap(2), 5000);
  assert.equal(o2.phase, 'combo');
  assert.equal(o2.orders.some(o => o.name === 'potion' && o.parameter === 'c'), true);
});

test('Deixar Shiny OFF mata todo o lure com revive + combo ate 0 monstros (mesmo se leaveShinyCount=2)', () => {
  const cfg = {
    target: {
      monsters: [{ name: '*', range: 15, minCount: 1 }],
      maxDistance: 15,
      combo: {
        enabled: true, useNativeSequence: true, nativeHotkey: 'c', lureDelay: 0,
        bestTileEnabled: false, perfectingLureEnabled: false,
        leaveShinyEnabled: false, leaveShinyCount: 2, finishRemainingCount: 2, finishIgnoreShiny: true,
      },
      autoRevive: { enabled: true, hotkey: 'f', interval: 500, waitForPokemon: false },
    },
  };
  const engine = createFrameAutomation(cfg);
  const frameN = (seq, n, hp = 100) => snapshot(seq, {
    creatures: [
      { id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Diglett', pos: pos(10) },
      ...Array.from({ length: n }, (_, i) => ({ id: 100 + i, hp, type: 1, name: 'Electabuzz', pos: pos(11) })),
    ],
  });

  let seq = 1;
  let t = 0;
  for (const [n, hp] of [[9, 100], [5, 70], [2, 40], [1, 15]]) {
    const f = frameN(seq, n, hp);
    const c = engine.tick(f, t);
    assert.equal(c.orders.some(o => o.name === 'potion' && o.parameter === 'c'), true, `combo deve sair com ${n} monstros`);
    const r = engine.tick(f, t + 600);
    assert.deepEqual(r.orders, [{ name: 'potion', parameter: 'f' }], `revive deve sair com ${n} monstros`);
    const fin = engine.tick(f, t + 650);
    assert.equal(fin.phase, 'revive-finished');
    assert.equal(fin.pauseWalker, true, `com Deixar Shiny OFF e ${n} vivos, nao retoma walker`);
    seq += 1;
    t += 5000;
  }

  const end = engine.tick(frameN(seq, 0), t);
  assert.equal(end.phase, 'walker');
  assert.equal(end.pauseWalker, false);
});

test('Deixar Shiny ON (2): comba e bate revive enquanto > 2 vivos; para e anda ao ficar <= 2 ou 0', () => {
  const cfg = {
    target: {
      monsters: [{ name: '*', range: 15, minCount: 1 }],
      maxDistance: 15,
      combo: {
        enabled: true, useNativeSequence: true, nativeHotkey: 'c', lureDelay: 0,
        bestTileEnabled: false, perfectingLureEnabled: false,
        leaveShinyEnabled: true, leaveShinyCount: 2, finishIgnoreShiny: false,
      },
      autoRevive: { enabled: true, hotkey: 'f', interval: 500, waitForPokemon: false },
    },
  };
  const engine = createFrameAutomation(cfg);
  const frameN = (seq, n) => snapshot(seq, {
    creatures: [
      { id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Diglett', pos: pos(10) },
      ...Array.from({ length: n }, (_, i) => ({ id: 100 + i, hp: 100, type: 1, name: 'Electabuzz', pos: pos(11) })),
    ],
  });

  let seq = 1;
  let t = 0;
  for (const n of [9, 5, 3]) {
    const f = frameN(seq, n);
    const c = engine.tick(f, t);
    assert.equal(c.orders.some(o => o.name === 'potion' && o.parameter === 'c'), true, `combo deve sair com ${n} > 2`);
    const r = engine.tick(f, t + 600);
    assert.deepEqual(r.orders, [{ name: 'potion', parameter: 'f' }], `revive deve sair com ${n} > 2`);
    const fin = engine.tick(f, t + 650);
    assert.equal(fin.phase, 'revive-finished');
    seq += 1;
    t += 5000;
  }

  const leftTwo = engine.tick(frameN(seq, 2), t);
  assert.equal(leftTwo.phase, 'walker', 'ao ficarem 2 monstros vivos, deve liberar o walker');
  assert.equal(leftTwo.pauseWalker, false);
  assert.equal(leftTwo.orders.some(o => o.name === 'potion'), false);

  const engineZero = createFrameAutomation(cfg);
  const f9 = frameN(1, 9);
  assert.equal(engineZero.tick(f9, 0).orders.some(o => o.parameter === 'c'), true);
  assert.equal(engineZero.tick(f9, 600).orders.some(o => o.parameter === 'f'), true);
  assert.equal(engineZero.tick(f9, 650).phase, 'revive-finished');
  const cleared = engineZero.tick(frameN(2, 0), 5000);
  assert.equal(cleared.phase, 'walker');
  assert.equal(cleared.pauseWalker, false);
});

test('Deixar Shiny ON (2) retoma a rota mesmo com Shiny e com qualquer valor antigo de finishIgnoreShiny', () => {
  const mk = (finishIgnoreShiny) => createFrameAutomation({
    target: {
      monsters: [{ name: '*', range: 15, minCount: 1 }],
      maxDistance: 15,
      combo: {
        enabled: true, useNativeSequence: true, nativeHotkey: 'c', lureDelay: 0,
        bestTileEnabled: false, perfectingLureEnabled: false,
        leaveShinyEnabled: true, leaveShinyCount: 2, finishIgnoreShiny,
      },
      autoRevive: { enabled: true, hotkey: 'f', interval: 500, waitForPokemon: false },
    },
  });
  const frameWithShiny = (seq) => snapshot(seq, {
    creatures: [
      { id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Diglett', pos: pos(10) },
      { id: 101, hp: 100, type: 1, name: 'Shiny Electabuzz', pos: pos(11) },
      { id: 102, hp: 100, type: 1, name: 'Electabuzz', pos: pos(11) },
    ],
  });

  const keepShiny = mk(false);
  keepShiny.tick(frameWithShiny(1), 0);
  keepShiny.tick(frameWithShiny(1), 600);
  keepShiny.tick(frameWithShiny(1), 650);
  const f2 = keepShiny.tick(frameWithShiny(2), 5000);
  assert.equal(f2.phase, 'walker');
  assert.equal(f2.pauseWalker, false);
  assert.equal(f2.orders.some(o => o.name === 'potion' && o.parameter === 'c'), false);

  const skipShiny = mk(true);
  skipShiny.tick(frameWithShiny(1), 0);
  skipShiny.tick(frameWithShiny(1), 600);
  skipShiny.tick(frameWithShiny(1), 650);
  const f2Skip = skipShiny.tick(frameWithShiny(2), 5000);
  assert.equal(f2Skip.phase, 'walker', 'com finishIgnoreShiny=true e <= 2 restantes, libera o walker mesmo com Shiny');
  assert.equal(f2Skip.pauseWalker, false);
});

test('revive concluido em frame novo pos-combo com <= leaveShinyCount libera combate sem travar em await-post-revive', () => {
  const engine = createFrameAutomation({
    target: {
      monsters: [{ name: '*', range: 15, minCount: 1 }],
      maxDistance: 15,
      combo: {
        enabled: true, useNativeSequence: true, nativeHotkey: 'c', lureDelay: 0,
        bestTileEnabled: false, perfectingLureEnabled: false,
        leaveShinyEnabled: true, leaveShinyCount: 2, finishIgnoreShiny: false,
      },
      autoRevive: { enabled: true, hotkey: 'f', interval: 1000, waitForPokemon: false },
    },
  });
  const frameN = (seq, n) => snapshot(seq, {
    creatures: [
      { id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Diglett', pos: pos(10) },
      ...Array.from({ length: n }, (_, i) => ({ id: 100 + i, hp: 100, type: 1, name: 'Electabuzz', pos: pos(11) })),
    ],
  });

  const c1 = engine.tick(frameN(1, 5), 0);
  assert.equal(c1.orders.some(o => o.parameter === 'c'), true);
  assert.equal(engine.tick(frameN(1, 5), 500).phase, 'revive-delay');

  // Nova amostra seq=2 chega com apenas 2 vivos antes de revive.due: revive dispara para zerar CDs,
  // e imediatamente libera sem esperar 5s em await-post-revive.
  const revSent = engine.tick(frameN(2, 2), 1100);
  assert.equal(revSent.phase, 'revive');
  assert.deepEqual(revSent.orders, [{ name: 'potion', parameter: 'f' }]);

  const revFin = engine.tick(frameN(2, 2), 1200);
  assert.equal(revFin.phase, 'revive-finished');
  assert.equal(revFin.finishedCombat, true);
  assert.equal(engine.state.awaitingPostRevive, false);
  assert.equal(engine.state.fighting, false);

  // Na amostra seguinte (ou no proximo tick) o Walker ja retoma imediatamente sem esperar 5s em await-post-revive.
  const walked = engine.tick(frameN(3, 2), 1300);
  assert.equal(walked.phase, 'walker');
  assert.equal(walked.pauseWalker, false);
});

test('recordComboDispatched reancora revive.due e stepDelay para o instante real pos-despacho', () => {
  const nativeEngine = createFrameAutomation({
    target: {
      monsters: [{ name: '*', range: 15, minCount: 1 }],
      maxDistance: 15,
      combo: {
        enabled: true, useNativeSequence: true, nativeHotkey: 'c', lureDelay: 0,
        bestTileEnabled: false, perfectingLureEnabled: false,
      },
      autoRevive: { enabled: true, hotkey: 'f', interval: 1500, waitForPokemon: false },
    },
  });
  const snap = snapshot(1, {
    creatures: [
      { id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Diglett', pos: pos(10) },
      { id: 101, hp: 100, type: 1, name: 'Electabuzz', pos: pos(11) },
    ],
  });

  const c = nativeEngine.tick(snap, 0);
  assert.equal(c.orders.some(o => o.name === 'potion' && o.parameter === 'c'), true);
  nativeEngine.recordComboDispatched(150, 'potion', 'c');
  assert.equal(nativeEngine.state.revive.due, 1650);

  const early = nativeEngine.tick(snap, 1550);
  assert.equal(early.phase, 'revive-delay');
  assert.deepEqual(early.orders, []);

  const ready = nativeEngine.tick(snap, 1650);
  assert.equal(ready.phase, 'revive');
  assert.deepEqual(ready.orders, [{ name: 'potion', parameter: 'f' }]);

  const seqEngine = createFrameAutomation({
    target: {
      monsters: [{ name: '*', range: 15, minCount: 1 }],
      maxDistance: 15,
      combo: {
        enabled: true, useNativeSequence: false, sequenceText: 'm1,m2', stepDelay: 250, lureDelay: 0,
        bestTileEnabled: false, perfectingLureEnabled: false,
      },
      autoRevive: { enabled: true, hotkey: 'f', interval: 1500, waitForPokemon: false },
    },
  });
  const s1 = seqEngine.tick(snap, 0);
  assert.deepEqual(talks(s1), ['m1']);
  seqEngine.recordComboDispatched(120, 'talk', 'm1');
  assert.deepEqual(talks(seqEngine.tick(snap, 300)), [], 'stepDelay de 250 ms conta do despacho real em 120 ms');
  assert.deepEqual(talks(seqEngine.tick(snap, 370)), ['m2']);
});

test('Perfect Lure no modo chain libera quando >=75% ja fechou e o restante esta a 1 SQM apos 850ms na mesma janela', () => {
  const cfg = {
    hoenn: { minWildsToEngage: 1, perfectLureTimeoutMs: 10000 },
    target: {
      monsters: [{ name: '*', range: 15, minCount: 8 }],
      maxDistance: 15,
      combo: {
        enabled: true, useNativeSequence: true, nativeHotkey: 'c', lureDelay: 0,
        bestTileEnabled: false, perfectingLureEnabled: true, perfectingLureRange: 3, perfectingLureHpPercent: 30,
        clusterLureEnabled: false,
      },
      autoRevive: { enabled: true, hotkey: 'f', interval: 1500, waitForPokemon: false },
    },
  };
  const engine = createFrameAutomation(cfg);
  // 7 monstros em dist <= 3 e 1 em dist = 4 (1 SQM para entrar em range=3)
  const near7Plus1At4 = snapshot(1, {
    creatures: [
      { id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Diglett', pos: pos(10) },
      { id: 101, hp: 100, type: 1, name: 'W1', pos: { x: 11, y: 10, z: 7 } },
      { id: 102, hp: 100, type: 1, name: 'W2', pos: { x: 9, y: 10, z: 7 } },
      { id: 103, hp: 100, type: 1, name: 'W3', pos: { x: 10, y: 11, z: 7 } },
      { id: 104, hp: 100, type: 1, name: 'W4', pos: { x: 10, y: 9, z: 7 } },
      { id: 105, hp: 100, type: 1, name: 'W5', pos: { x: 12, y: 10, z: 7 } },
      { id: 106, hp: 100, type: 1, name: 'W6', pos: { x: 8, y: 10, z: 7 } },
      { id: 107, hp: 100, type: 1, name: 'W7', pos: { x: 13, y: 10, z: 7 } },
      { id: 108, hp: 100, type: 1, name: 'W8', pos: { x: 14, y: 10, z: 7 } },
    ],
  });

  const t0 = engine.tick(near7Plus1At4, 0);
  assert.equal(t0.phase, 'waiting-perfect-lure');
  assert.deepEqual(t0.orders, []);

  const t500 = engine.tick(near7Plus1At4, 500);
  assert.equal(t500.phase, 'waiting-perfect-lure');
  assert.deepEqual(t500.orders, []);

  // Apos 850 ms (aqui 900 ms) na MESMA janela seq=1, libera com attack + hotkey 'c'
  const t900 = engine.tick(near7Plus1At4, 900);
  assert.equal(t900.phase, 'combo');
  assert.equal(t900.orders.some(o => o.name === 'attack'), true, 'deve emitir um attack no desbloqueio mid-window');
  assert.equal(t900.orders.some(o => o.name === 'potion' && o.parameter === 'c'), true);

  // Revive sai normalmente 1500 ms depois dentro da mesma janela
  const tRev = engine.tick(near7Plus1At4, 2400);
  assert.equal(tRev.phase, 'revive');
  assert.deepEqual(tRev.orders, [{ name: 'potion', parameter: 'f' }]);
});

test('Perfect Lure NAO libera cedo com <75% na box, excesso >=3 SQM ou boxMode=true', () => {
  const mkEngine = (boxMode = false) => createFrameAutomation({
    walker: { waypoints: boxMode ? [{ action: 'box', pos: pos(10) }] : [] },
    hoenn: { forceBox: boxMode, minWildsToEngage: 1, perfectLureTimeoutMs: 10000 },
    target: {
      monsters: [{ name: '*', range: 15, minCount: 8 }],
      maxDistance: 15,
      combo: {
        enabled: true, useNativeSequence: true, nativeHotkey: 'c', lureDelay: 0,
        bestTileEnabled: false, perfectingLureEnabled: true, perfectingLureRange: 3, perfectingLureHpPercent: 30,
        clusterLureEnabled: false,
      },
    },
  });

  // < 75% (5 dentro, 3 a 4 SQM): continua esperando mesmo em t=2500
  const less75 = snapshot(1, {
    creatures: [
      { id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Diglett', pos: pos(10) },
      ...[11, 9, 12, 8, 13].map((x, i) => ({ id: 100 + i, hp: 100, type: 1, name: 'W', pos: pos(x) })),
      ...[14, 14, 14].map((x, i) => ({ id: 200 + i, hp: 100, type: 1, name: 'Far', pos: { x, y: 10 + i, z: 7 } })),
    ],
  });
  const e1 = mkEngine(false);
  assert.equal(e1.tick(less75, 0).phase, 'waiting-perfect-lure');
  assert.equal(e1.tick(less75, 2500).phase, 'waiting-perfect-lure');

  // Excesso >= 3 SQM (7 dentro, 1 em dist=6): continua esperando em t=2500
  const farExcess = snapshot(1, {
    creatures: [
      { id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Diglett', pos: pos(10) },
      ...[11, 9, 12, 8, 13, 7, 13].map((x, i) => ({ id: 100 + i, hp: 100, type: 1, name: 'W', pos: pos(x) })),
      { id: 299, hp: 100, type: 1, name: 'Far', pos: pos(16) },
    ],
  });
  const e2 = mkEngine(false);
  assert.equal(e2.tick(farExcess, 0).phase, 'waiting-perfect-lure');
  assert.equal(e2.tick(farExcess, 2500).phase, 'waiting-perfect-lure');

  // Em boxMode=true nunca libera antes da box fechar
  const inBox7Plus1 = snapshot(1, {
    creatures: [
      { id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Diglett', pos: pos(10) },
      ...[11, 9, 12, 8, 13, 7, 13].map((x, i) => ({ id: 100 + i, hp: 100, type: 1, name: 'W', pos: pos(x) })),
      { id: 299, hp: 100, type: 1, name: 'Near', pos: pos(14) },
    ],
  });
  const e3 = mkEngine(true);
  assert.equal(e3.tick(inBox7Plus1, 0).phase, 'waiting-perfect-lure');
  assert.equal(e3.tick(inBox7Plus1, 2500).phase, 'waiting-perfect-lure');
});

test('revive-finished com finishedCombat=true em frame repetido libera pauseWalker=false imediatamente', () => {
  const engine = createFrameAutomation({
    target: {
      monsters: [{ name: '*', range: 15, minCount: 1 }],
      maxDistance: 15,
      combo: {
        enabled: true, useNativeSequence: true, nativeHotkey: 'c', lureDelay: 0,
        bestTileEnabled: false, perfectingLureEnabled: false,
      },
      autoRevive: { enabled: true, hotkey: 'f', interval: 1000, waitForPokemon: false },
    },
  });
  const frameN = (seq, n) => snapshot(seq, {
    creatures: [
      { id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Diglett', pos: pos(10) },
      ...Array.from({ length: n }, (_, i) => ({ id: 100 + i, hp: 100, type: 1, name: 'Electabuzz', pos: pos(11) })),
    ],
  });

  // seq=1 dispara combo e entra em revive-delay (revive.due = 1000, comboSeq = 1)
  assert.equal(engine.tick(frameN(1, 5), 0).phase, 'combo');

  // seq=2 chega com todos mortos enquanto ainda estava em revive-delay -> dispara revive
  const rRev = engine.tick(frameN(2, 0), 1000);
  assert.equal(rRev.phase, 'revive');

  // Proximo tick ainda dentro de seq=2 (repeatedFrame=true): conclui revive e DEVE soltar pauseWalker=false imediatamente!
  const rFin = engine.tick(frameN(2, 0), 1050);
  assert.equal(rFin.phase, 'revive-finished');
  assert.equal(rFin.finishedCombat, true);
  assert.equal(rFin.pauseWalker, false);
  assert.equal(rFin.allowMovement, true);
});

test('PokeStop: apos o Best Tile resolver, o Pokemon fica parado com o !pokestop atomico antes do combo', () => {
  const petPos = pos(10);
  const creatures = [
    { id: 900, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: petPos },
    ...[101, 102, 103, 104, 105, 106, 107, 108].map((id, i) => {
      const ring = [[1,0],[-1,0],[0,1],[0,-1],[1,1],[-1,-1],[2,0],[-2,0]][i];
      return { id, hp: 100, type: 1, name: 'Wild' + id, pos: pos(10 + ring[0], 10 + ring[1]), canAttack: true, healthPercent: 100 };
    }),
  ];
  const frame = (seq) => ({ online: true, telemetry: { seq, player: { id: 9, name: 'D', pos: pos(10) },
    healthPercent: 100, creaturesAvailable: true, creatures, ownPokemon: creatures[0] } });
  const engine = createFrameAutomation({
    hoenn: { bestTile: true, bestTileRange: 4, minWildsToEngage: 8 },
    target: { monsters: [{ name: '*', range: 15, minCount: 8 }], maxDistance: 15,
      combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c', usePokeStop: true,
        bestTileEnabled: true, lureDelay: 0, stepDelay: 0 } },
    walker: { waypoints: [{ action: 'box', pos: pos(10) }] },
  });

  /* t=0: Best Tile resolve (pet ja' cercado) -> SO' o PokeStop (!pokestop via
   * talk atomico), SEM attack, e o walker segurado (Pokemon parado no lugar). */
  const r0 = engine.tick(frame(1), 0);
  assert.equal(r0.phase, 'pokestop');
  assert.deepEqual(r0.orders, [{ name: 'talk', parameter: '!pokestop' }],
    'nao pode atacar nem andar: o PokeStop mantem o Pokemon parado');
  assert.equal(r0.pauseWalker, true, 'Pokemon parado durante o PokeStop');

  /* Canal talk = 1 disparo limpo (sem flood). No tick seguinte o gate ja'
   * esgotou (1 tentativa) e o combo segue. */
  const combo = engine.tick(frame(2), 450);
  assert.equal(combo.orders.some(o => o.parameter === 'c'), true,
    'depois do PokeStop talk (1x), o combo sai: ' + JSON.stringify(combo.orders));
});


/* ============================================================================
 * TRAVA DO DIG (skill de dois tempos) x REVIVE.
 *
 * Causa raiz: o combo termina no ENVIO da ultima skill; o Revive dispara
 * `autoRevive.interval` ms depois. Se a ultima skill e "Dig" (dano resolve
 * ~3 s depois), o Revive cancela o segundo tempo e o dano se perde. A trava
 * `combo.skillLockMoves` + `combo.skillLockMs` adia o Revive ate o fim da
 * janela. Sem trava configurada, o comportamento e identico ao anterior.
 * ========================================================================== */
function digOptions(extra = {}) {
  return {
    monsters: ['*'], maxDistance: 4,
    combo: { enabled: true, sequenceText: 'm1,m5', stepDelay: 300,
      skillLockMoves: 'm5', skillLockMs: 3000 },
    autoRevive: { enabled: true, hotkey: 'F', interval: 500, waitForPokemon: false },
    ...extra,
  };
}

test('trava do Dig: Revive NAO dispara durante a janela de resolucao da skill', () => {
  const engine = createFrameAutomation({ target: digOptions() });
  assert.deepEqual(talks(engine.tick(snapshot(1), 0)), ['m1']);
  assert.deepEqual(talks(engine.tick(snapshot(2), 300)), ['m5'], 'ultima skill e o Dig');
  /* Intervalo do Revive (500 ms) venceria em 800, mas a trava (3000) segura. */
  for (const at of [800, 1500, 2500, 3299]) {
    const r = engine.tick(snapshot(3), at);
    assert.equal(r.orders.some(o => o.name === 'potion'), false,
      'Revive nao pode sair em ' + at + ' ms (dentro da janela do Dig)');
  }
});

test('trava do Dig: Revive dispara assim que a janela termina', () => {
  const engine = createFrameAutomation({ target: digOptions() });
  engine.tick(snapshot(1), 0);
  engine.tick(snapshot(2), 300);   // m5 = Dig -> lock ate 3300
  engine.tick(snapshot(3), 3299);  // ainda segura
  const fired = engine.tick(snapshot(4), 3300);
  assert.deepEqual(fired.orders.filter(o => o.name === 'potion'),
    [{ name: 'potion', parameter: 'F' }], 'Revive liberado no fim da janela');
});

test('trava do Dig: skill fora da lista nao sofre atraso extra', () => {
  /* Combo m1,m2 (nenhuma na lista): Revive dispara em 300+500=800 como antes. */
  const engine = createFrameAutomation({ target: {
    monsters: ['*'], maxDistance: 4,
    combo: { enabled: true, sequenceText: 'm1,m2', stepDelay: 300,
      skillLockMoves: 'm5', skillLockMs: 3000 },
    autoRevive: { enabled: true, hotkey: 'F', interval: 500, waitForPokemon: false },
  } });
  engine.tick(snapshot(1), 0);
  engine.tick(snapshot(2), 300);   // m2 (nao e lock)
  const r = engine.tick(snapshot(3), 800);
  assert.deepEqual(r.orders.filter(o => o.name === 'potion'),
    [{ name: 'potion', parameter: 'F' }], 'sem trava: Revive no intervalo normal');
});

test('trava do Dig: perfil legado sem os campos nao muda nada', () => {
  const engine = createFrameAutomation({ target: {
    monsters: ['*'], maxDistance: 4,
    combo: { enabled: true, sequenceText: 'm1,m2', stepDelay: 300 },
    autoRevive: { enabled: true, hotkey: 'F', interval: 500, waitForPokemon: false },
  } });
  engine.tick(snapshot(1), 0);
  engine.tick(snapshot(2), 300);
  const r = engine.tick(snapshot(3), 800);
  assert.deepEqual(r.orders.filter(o => o.name === 'potion'),
    [{ name: 'potion', parameter: 'F' }], 'legado sem trava: comportamento original');
});


test('trava do Dig no combo NATIVO (hotkey/!autocombo): Revive espera a janela', () => {
  /* No modo nativo o bot manda um unico `hotkey`/`combo`; nao existe parametro
   * de slot (m5) para casar. Se o usuario configurou alguma skill na lista, a
   * trava arma inteira no disparo do combo nativo. */
  for (const combo of [
    { enabled: true, useNativeSequence: true, nativeHotkey: 'c', stepDelay: 0,
      skillLockMoves: 'm5', skillLockMs: 3000 },
    { enabled: true, useNativeSequence: true, nativeHotkey: '', sequenceText: '!autocombo', stepDelay: 0,
      skillLockMoves: 'm5', skillLockMs: 3000 },
  ]) {
    const engine = createFrameAutomation({ target: {
      monsters: ['*'], maxDistance: 5, combo,
      autoRevive: { enabled: true, hotkey: 'F', interval: 500, waitForPokemon: false },
    } });
    const first = engine.tick(snapshot(1), 0);
    assert.equal(first.orders.some(o => o.name === 'potion' && o.parameter === 'c')
      || first.orders.some(o => o.name === 'talk' && o.parameter === '!autocombo'), true,
      'combo nativo dispara no tick 0');
    for (const at of [500, 1500, 2999]) {
      const r = engine.tick(snapshot(2), at);
      assert.equal(r.orders.some(o => o.name === 'potion' && o.parameter === 'F'), false,
        'Revive nao pode sair em ' + at + ' ms (janela nativa do Dig)');
    }
    const fired = engine.tick(snapshot(3), 3000);
    assert.ok(fired.orders.some(o => o.name === 'potion' && o.parameter === 'F'),
      'Revive liberado no fim da janela nativa');
  }
});

test('trava do Dig no combo NATIVO: sem skills na lista, Revive no intervalo normal', () => {
  const engine = createFrameAutomation({ target: {
    monsters: ['*'], maxDistance: 5,
    combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c', stepDelay: 0,
      skillLockMoves: '', skillLockMs: 3000 },
    autoRevive: { enabled: true, hotkey: 'F', interval: 500, waitForPokemon: false },
  } });
  engine.tick(snapshot(1), 0);
  const r = engine.tick(snapshot(2), 500);
  assert.ok(r.orders.some(o => o.name === 'potion' && o.parameter === 'F'),
    'sem trava configurada: Revive no intervalo normal');
});


/* ============================================================================
 * BOOTSTRAP DO AUTOCOMBO (!autocombo na ativacao da sessao de combate).
 * Arma o AutoCombo do jogo UMA vez ao ENGAJAR (nunca a cada alvo) quando cada
 * combo usa a TECLA (nativeHotkey). 1x padrao; 2x opcional (~500 ms). No modo
 * texto (sem nativeHotkey) o proprio combo ja manda !autocombo — sem duplicar.
 * ========================================================================== */
test('Perfect usa a cota da espécie presente e arma o AutoCombo após PokeStop no mesmo frame', () => {
  const engine = createFrameAutomation({ target: {
    monsters: [{ name: 'Ausente', range: 15, minCount: 20 }, { name: 'Wild', range: 15, minCount: 8 }],
    combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c', usePokeStop: true,
      perfectingLureEnabled: true, perfectingLureRange: 2, lureDelay: 0 },
  } });
  const wilds = Array.from({ length: 8 }, (_, i) => ({ ...enemy(101 + i),
    pos: pos(9 + i % 3, 9 + Math.floor(i / 3)) }));
  const frame = count => snapshot(count, { creatures: [pet, ...wilds.slice(0, count)] });
  assert.equal(engine.tick(frame(7), 0).phase, 'luring');
  const full = frame(8);
  const stop = engine.tick(full, 50);
  assert.equal(stop.phase, 'pokestop');
  assert.equal(stop.pauseWalker, true);
  const combo = engine.tick(full, 500);
  assert.equal(combo.phase, 'combo');
  assert.equal(bootstrapTalks(combo), 1);
  assert.ok(keyPresses(combo).includes('c'));
});

function bootstrapTalks(result) {
  return result.orders.filter(o => o.name === 'talk' && o.parameter === '!autocombo').length;
}

test('bootstrap do AutoCombo dispara 1x ao engajar (com nativeHotkey) e nao repete por alvo', () => {
  const engine = createFrameAutomation({ target: {
    monsters: ['*'], maxDistance: 5,
    combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'F7', stepDelay: 9999, autocomboBootstrap: 1 },
  } });
  const snap = snapshot(1);
  const first = engine.tick(snap, 0);
  assert.equal(bootstrapTalks(first), 1, '1 disparo de !autocombo na ativacao');
  assert.ok(first.orders.some(o => o.name === 'potion' && o.parameter === 'F7'), 'combo usa a tecla');
  const again = engine.tick(snap, 300);
  assert.equal(bootstrapTalks(again), 0, 'nao reenvia o bootstrap por alvo');
});

test('bootstrap do AutoCombo 2x dispara o segundo ~500 ms depois', () => {
  const engine = createFrameAutomation({ target: {
    monsters: ['*'], maxDistance: 5,
    combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'F7', stepDelay: 9999, autocomboBootstrap: 2 },
  } });
  const snap = snapshot(1);
  const first = engine.tick(snap, 0);
  assert.equal(bootstrapTalks(first), 1, 'primeiro disparo na ativacao');
  const before = engine.tick(snap, 400);
  assert.equal(bootstrapTalks(before), 0, 'antes de 500 ms nao dispara o segundo');
  const second = engine.tick(snap, 500);
  assert.equal(bootstrapTalks(second), 1, 'segundo disparo em ~500 ms');
  const third = engine.tick(snap, 1000);
  assert.equal(bootstrapTalks(third), 0, 'nao passa de 2 disparos');
});

test('bootstrap NAO duplica no modo texto (combo ja manda !autocombo)', () => {
  const engine = createFrameAutomation({ target: {
    monsters: ['*'], maxDistance: 5,
    combo: { enabled: true, useNativeSequence: true, nativeHotkey: '', stepDelay: 9999, autocomboBootstrap: 1 },
  } });
  const first = engine.tick(snapshot(1), 0);
  assert.equal(bootstrapTalks(first), 1, 'um unico !autocombo (o do proprio combo), sem duplicar');
});

test('bootstrap 0 desliga; perfil legado sem campo usa padrao 1', () => {
  const zero = createFrameAutomation({ target: {
    monsters: ['*'], maxDistance: 5,
    combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'F7', stepDelay: 9999, autocomboBootstrap: 0 },
  } });
  assert.equal(bootstrapTalks(zero.tick(snapshot(1), 0)), 0, '0 desliga');
  const legacy = createFrameAutomation({ target: {
    monsters: ['*'], maxDistance: 5,
    combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'F7', stepDelay: 9999 },
  } });
  assert.equal(bootstrapTalks(legacy.tick(snapshot(1), 0)), 1, 'legado sem campo usa padrao 1');
});

test('bootstrap preserva a trava do Dig no caminho !autocombo nativo', () => {
  const engine = createFrameAutomation({ target: {
    monsters: ['*'], maxDistance: 5,
    combo: { enabled: true, useNativeSequence: true, nativeHotkey: '', stepDelay: 9999,
      autocomboBootstrap: 1, skillLockMoves: 'm5', skillLockMs: 3000 },
    autoRevive: { enabled: true, hotkey: 'F', interval: 500, waitForPokemon: false },
  } });
  const snap = snapshot(1);
  engine.tick(snap, 0);
  for (const at of [500, 1500, 2999]) {
    const r = engine.tick(snap, at);
    assert.equal(r.orders.some(o => o.name === 'potion' && o.parameter === 'F'), false,
      'Revive bloqueado pela trava do Dig em ' + at + ' ms');
  }
  assert.ok(engine.tick(snap, 3000).orders.some(o => o.name === 'potion' && o.parameter === 'F'),
    'Revive liberado no fim da janela mesmo com bootstrap');
});


/* ============================================================================
 * COLEIRA (leash) INTELIGENTE com histerese.
 * Mandar o Pokemon PRA FRENTE (na direcao do corredor) NAO pode parar o Walker:
 * andar aproxima. So pausa quando o summon fica ATRAS alem de leashMaxSqm, e
 * retoma em <= leashResumeSqm (histerese). Pet ausente nao trava o Walker.
 * ========================================================================== */
function leashEngine(extra = {}) {
  return createFrameAutomation({ target: { monsters: [], luring: {
    frontEnabled: true, maxDistance: 3, frontRegroupMargin: 5, frontRegroupSteps: 3,
    leashMaxSqm: 6, leashResumeSqm: 4, ...extra } } });
}
const corridorEast = () => ({ walkerActive: true, corridorAhead: [pos(11), pos(12), pos(13)] });
const petAt = (x, y = 10) => ({ creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: "Pet", pos: pos(x, y) }] });

test('coleira: mandar o Pokemon para frente (no corredor) NAO para o Walker', () => {
  const engine = leashEngine();
  const r = engine.tick(snapshot(1, petAt(16)), 0, corridorEast());
  assert.equal(r.pokemonFollow.holdWalker, false, 'pet a frente: nao segura');
  assert.equal(r.pauseWalker, false, 'Walker continua andando');
  assert.equal(r.pokemonFollow.petAhead, true);
});

test('coleira: pet a frente mas DENTRO do raio tambem continua andando', () => {
  const engine = leashEngine();
  const r = engine.tick(snapshot(1, petAt(12)), 0, corridorEast());
  assert.equal(r.pokemonFollow.holdWalker, false);
  assert.equal(r.pauseWalker, false);
});

test('coleira: pet atras alem de leashMaxSqm pausa o Walker', () => {
  const engine = leashEngine();
  const r = engine.tick(snapshot(1, petAt(2)), 0, corridorEast()); // dist 8 > 6
  assert.equal(r.pokemonFollow.holdWalker, true, 'pet atras e longe: segura');
  assert.equal(r.pauseWalker, true);
  assert.equal(r.pokemonFollow.status, 'leash');
});

test('coleira: histerese — so retoma quando o pet volta a <= leashResumeSqm', () => {
  const engine = leashEngine();
  const far = engine.tick(snapshot(1, petAt(2)), 0, corridorEast());       // dist 8 -> hold
  assert.equal(far.pokemonFollow.holdWalker, true);
  const mid = engine.tick(snapshot(2, petAt(5)), 100, corridorEast());     // dist 5 (> resume 4, <= max 6) -> ainda hold
  assert.equal(mid.pokemonFollow.holdWalker, true, 'entre resume e max: mantem a pausa (histerese)');
  const back = engine.tick(snapshot(3, petAt(6)), 200, corridorEast());    // dist 4 <= resume 4 -> solta
  assert.equal(back.pokemonFollow.holdWalker, false, 'voltou a <= leashResumeSqm: retoma');
  assert.equal(back.pauseWalker, false);
});

test('coleira: pet ausente nao trava o Walker (fallback seguro)', () => {
  const engine = leashEngine();
  const r = engine.tick(snapshot(1, { creatures: [] }), 0, corridorEast());
  assert.equal(r.pokemonFollow.holdWalker, false, 'sem summon nao segura');
  assert.equal(r.pauseWalker, false);
});

test('coleira: sem corredor (walker parado) pet atras alem do leash ainda pausa', () => {
  const engine = leashEngine();
  // Sem corridorAhead: petAhead=false -> coleira explicita (max 6). Pet atras dist 8 -> segura.
  const r = engine.tick(snapshot(1, petAt(2)), 0, { walkerActive: false });
  assert.equal(r.pokemonFollow.holdWalker, true, 'sem corredor, pet atras e longe ainda segura');
});

test('coleira: perfil legado dynamic usa leash default 6/4 (sem pausar em 5 SQM)', () => {
  const engine = createFrameAutomation({ target: { monsters: [], luring: {
    frontEnabled: true, maxDistance: 3, frontRegroupMargin: 5, frontRegroupSteps: 3 } } });
  // Sem leash explicito: default 6/4. Pet atras dist 5 (<= 6) -> NAO pausa (lure dinamico anda).
  const r = engine.tick(snapshot(1, petAt(5)), 0, { walkerActive: false });
  assert.equal(r.pokemonFollow.holdWalker, false, 'dist 5 <= leash 6: continua andando');
  // Pet atras dist 8 (> 6) -> pausa pela coleira.
  const r2 = engine.tick(snapshot(2, petAt(2)), 100, { walkerActive: false });
  assert.equal(r2.pokemonFollow.holdWalker, true, 'dist 8 > leash 6: pausa');
  assert.equal(r2.pokemonFollow.status, 'leash');
});


/* ============================================================================
 * Walker nao pode ser pausado pelo combate quando o modulo target esta OFF.
 * O desligamento real e em `modulos` (frameConfigFor remove target e seta
 * monsters:[]), e `combateAtivo` deriva de `modulos`. Aqui garantimos que,
 * com so walker ativo, um selvagem na tela nao trava o Walker.
 * ========================================================================== */
test('target OFF (modulos sem target): selvagem na tela NAO pausa o Walker', () => {
  const creatures = [
    { id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Diglett', pos: pos(10) },
    { id: 1, hp: 100, type: 1, name: 'Wild', healthPercent: 100, canAttack: true, pos: pos(11) },
  ];
  const snap = { online: true, telemetry: { seq: 1, player: { id: 9, name: 'D', pos: pos(10) },
    healthPercent: 100, creaturesAvailable: true, creatures } };
  const base = { target: { maxDistance: 15, combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c', lureDelay: 0, bestTileEnabled: false } },
    walker: { waypoints: [{ action: 'walk', pos: pos(50) }] } };

  const off = createFrameAutomation({ ...base, target: { ...base.target, monsters: [] } }, ['walker']);
  const rOff = off.tick(snap, 0, { walkerActive: true });
  assert.equal(rOff.pauseWalker, false, 'target OFF nao pode pausar o Walker');
  assert.equal(rOff.orders.some(o => o.name === 'attack'), false, 'target OFF nao ataca');

  const on = createFrameAutomation(base, ['target', 'walker']);
  const rOn = on.tick(snap, 0, { walkerActive: true });
  assert.equal(rOn.orders.some(o => o.name === 'attack'), true, 'target ON ataca qualquer selvagem');
});


/* ============================================================================
 * ORDER DEDUP: o follow reenviava o MESMO tile destino a cada ~450 ms na mesma
 * amostra (hold/lure-pace), empilhando "Dugtrio, move!". Agora: mesmo destino +
 * mesmo `seq` (sem nova leitura) = nao reenvia.
 * ========================================================================== */
test('order follow: dedup por seq reduz spam — nao mais 9-10 cliques por amostra', () => {
  const engine = createFrameAutomation({ target: { monsters: [],
    luring: { frontEnabled: true, frontRegroupMargin: 5, frontRegroupSteps: 3, leashMaxSqm: 6, leashResumeSqm: 4 } } });
  const ctx = { walkerActive: true, corridorAhead: [pos(11), pos(12), pos(13)], projectedPos: pos(13) };
  const petAt = x => ({ creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Dugtrio', pos: pos(x) }] });
  // 100 ticks (5 s) da MESMA amostra (seq 1). Antes: ~9-10 orders. Agora: poucos,
  // e nunca o MESMO destino duas vezes seguidas na mesma amostra.
  const dests = [];
  for (let at = 0; at < 5000; at += 50) {
    const r = engine.tick(snapshot(1, petAt(9)), at, ctx);
    const o = r.orders.find(x => x.name === 'order');
    if (o) dests.push(o.parameter.pos.x + ',' + o.parameter.pos.y);
  }
  assert.ok(dests.length <= 3, 'dedup reduz o spam (foi ' + dests.length + ' em 100 ticks)');
  for (let i = 1; i < dests.length; i++) {
    assert.notEqual(dests[i], dests[i - 1], 'nunca o mesmo destino consecutivo: ' + JSON.stringify(dests));
  }
  // Nova amostra (seq 2) libera o reenvio mesmo com mesmo destino.
  const fresh = engine.tick(snapshot(2, petAt(9)), 5000, ctx);
  assert.ok(fresh.orders.some(o => o.name === 'order'), 'nova amostra libera o reenvio');
});

/* ============================================================================
 * ORDER DEDUP POR SAMPLE-SEQ (2cf89f8 mediu 9-11 follow orders por janela).
 * A projecao (`proj`) avanca a cada tick dentro da MESMA amostra (~480 ms),
 * entao o destino recalculado muda e o dedupe ANTIGO por destino furava. A regra
 * agora e' 1 follow `order` por sampleSeq, liberando no seq seguinte.
 * ========================================================================== */
test('order follow: mesmo com proj avancando 10 ticks na mesma amostra, emite no maximo 1 order por seq e libera no seq seguinte', () => {
  const engine = createFrameAutomation({ target: { monsters: [],
    luring: { frontEnabled: true, frontRegroupMargin: 5, frontRegroupSteps: 3, leashMaxSqm: 6, leashResumeSqm: 4 } } });
  const petAt = x => ({ creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Dugtrio', pos: pos(x) }] });
  /* 10 ticks do MESMO seq 1, com `projectedPos` mudando (projecao avanca) e
   * corredor diferente a cada tick. Antes: ~10 orders. Agora: 1. */
  let sameSeqOrders = 0;
  for (let i = 0; i < 10; i += 1) {
    const proj = pos(13 + i);
    const ctx = { walkerActive: true, corridorAhead: [pos(11 + i), pos(12 + i), pos(13 + i)], projectedPos: proj };
    const r = engine.tick(snapshot(1, petAt(9)), i * 480, ctx);
    if (r.orders.some(o => o.name === 'order')) sameSeqOrders += 1;
  }
  assert.equal(sameSeqOrders, 1, 'exatamente 1 follow order por sampleSeq (foi ' + sameSeqOrders + ')');

  /* Amostra nova (seq 2) libera o proximo order. */
  const fresh = engine.tick(snapshot(2, petAt(9)), 5000,
    { walkerActive: true, corridorAhead: [pos(11), pos(12), pos(13)], projectedPos: pos(13) });
  assert.ok(fresh.orders.some(o => o.name === 'order'), 'seq novo libera 1 order de novo');
});


/* ============================================================================
 * FRENTE 2 (d) — Escapes preservados no modo cluster: HP baixo do Perfect
 * libera o combo na hora, e a trava do Dig (`skillLockUntil`) continua
 * bloqueando reancoragem/ataque.
 * ========================================================================== */
test('Frente 2 (d): HP baixo do Perfect libera o combo mesmo em modo cluster (padrao) com cluster incompleto', () => {
  const engine = createFrameAutomation({
    target: {
      monsters: [{ name: '*', range: 15, minCount: 8 }], maxDistance: 15,
      combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c',
        perfectingLureEnabled: true, perfectingLureRange: 2, perfectingLureHpPercent: 30 },
    },
    hoenn: { perfectLure: false, minWildsToEngage: 8, perfectLureTimeoutMs: 10000 },
  });
  /* 2 mobs no raio (cluster parcial), pet com HP 25% <= 30 -> libera ja. */
  const frame = { online: true, telemetry: { seq: 1, player: { id: 9, name: 'D', pos: pos(10) },
    healthPercent: 100, creaturesAvailable: true,
    ownPokemon: { id: 50, pos: pos(10), healthPercent: 25 },
    creatures: [enemy(1), enemy(2), pet] } };
  const result = engine.tick(frame, 0, { walkerActive: true });
  assert.ok(result.orders.some(o => o.parameter === 'c'), 'HP baixo libera o combo na hora');
});

test('Frente 2 (d): trava do Dig (skillLockUntil) bloqueia a REANCORAGEM do Best Tile durante a janela', () => {
  const map = { tile: p => ({ walkable: !(p.x === 9 && Math.abs(p.y - 10) <= 1) }) };
  const engine = createFrameAutomation({
    target: {
      monsters: [{ name: '*', range: 15, minCount: 1 }], maxDistance: 15,
      combo: { enabled: true, sequenceText: 'm5', stepDelay: 100,
        skillLockMoves: 'm5', skillLockMs: 3000,
        bestTileEnabled: true, perfectingLureEnabled: false, useNativeSequence: false },
    },
    hoenn: { bestTile: true, bestTileRange: 4, bestTileMaxWaitMs: 20000, minWildsToEngage: 1 },
  }, ['walker', 'target'], { mapProvider: () => map });
  /* Pet longe de um alvo: Best Tile quer reancorar, mas a trava do Dig segura. */
  const frame = (seq) => ({ online: true, telemetry: { seq, player: { id: 9, name: 'D', pos: pos(10) },
    healthPercent: 100, creaturesAvailable: true,
    ownPokemon: { id: 50, pos: pos(10), healthPercent: 100 },
    creatures: [{ id: 1, hp: 100, type: 1, name: 'Wild', pos: pos(15) }, pet] } });
  /* Arma a trava de Dig (3 s a partir de t=0). */
  engine.recordComboDispatched(0, 'talk', 'm5');
  const locked = engine.tick(frame(1), 1000, { walkerActive: true });
  assert.equal(locked.orders.some(o => o.name === 'order'), false, 'nao reancora durante a trava do Dig');
  /* Depois da janela (t > 3000) a reancoragem pode voltar. */
  const after = engine.tick(frame(2), 3500, { walkerActive: true });
  assert.ok(after.orders.some(o => o.name === 'order'), 'apos a janela, Best Tile pode reancorar');
});


/* ============================================================================
 * EMERGENCY REVIVE — summon morre/some durante a hunt. Reaproveita o canal
 * do autoRevive (hotkey), com guarda contra Dig e off-screen transitorio
 * (seq 166: summon sumiu 1 amostra porque o player andou ~10 tiles) e
 * disjuntor de 3 tentativas.
 * ========================================================================== */
const emPet = (x, hp = 80) => ({ id: 8, hp, type: 3, ownPokemon: true, name: 'Diglett', healthPercent: hp, pos: pos(x) });
const emSnap = (seq, creatures, over = {}) => ({ online: true, telemetry: {
  seq, player: { id: 9, name: 'D', pos: pos(10) }, healthPercent: 100, creaturesAvailable: true, creatures, ...over } });
const emergencyPots = r => r.orders.filter(o => o.name === 'potion' && o.parameter === 'F').length;
function emEngine(over = {}) {
  return createFrameAutomation({ target: { monsters: [], maxDistance: 15,
    autoRevive: { enabled: true, hotkey: 'F', interval: 1500, waitForPokemon: false, ...over } },
    walker: { waypoints: [{ action: 'walk', pos: pos(90) }] } });
}

test('emergency revive (a): summon com HP <= 0 dispara Revive e retoma quando volta', () => {
  const e = emEngine();
  const r0 = e.tick(emSnap(1, [emPet(10, 0)]), 0, { walkerActive: true });
  assert.equal(r0.phase, 'emergency-revive');
  assert.equal(emergencyPots(r0), 1, 'um Revive pelo canal do autoRevive');
  const r1 = e.tick(emSnap(2, [emPet(10, 80)]), 5000, { walkerActive: true });
  assert.notEqual(r1.phase, 'emergency-revive', 'summon voltou: nao revive mais');
});

test('emergency revive (b): ownPos null durante a trava do Dig NAO dispara', () => {
  const e = createFrameAutomation({ target: { monsters: ['*'], maxDistance: 15,
    combo: { enabled: true, useNativeSequence: true, nativeHotkey: '', stepDelay: 0, skillLockMoves: 'm5', skillLockMs: 8000 },
    autoRevive: { enabled: true, hotkey: 'F', interval: 1500, waitForPokemon: false } },
    walker: { waypoints: [{ action: 'walk', pos: pos(90) }] } });
  // amostra 1 arma a trava (m5) via combo nativo
  e.tick(emSnap(1, [emPet(10), { id: 1, hp: 100, type: 1, name: 'W', healthPercent: 100, canAttack: true, pos: pos(11) }]), 0, { walkerActive: true });
  const lock = e.skillLockUntil ? e.skillLockUntil() : 0;
  // durante a trava, pet some: nao pode disparar emergency-revive
  const r = e.tick(emSnap(2, [{ id: 1, hp: 100, type: 1, name: 'W', healthPercent: 100, canAttack: true, pos: pos(11) }]), Math.min(2000, Math.max(0, lock - 1000)), { walkerActive: true });
  assert.notEqual(r.phase, 'emergency-revive', 'nao revive durante a janela do Dig');
  assert.equal(emergencyPots(r), 0);
});

test('emergency revive (d): sumico off-screen 1 amostra andando rapido NAO dispara; 2a sim', () => {
  const e = emEngine();
  e.tick(emSnap(1, [emPet(10)]), 0, { walkerActive: true }); // near, parado
  // amostra 2: pet some e o player andou ~30 tiles (off-screen transitorio)
  const r2 = e.tick(emSnap(2, [], { player: { id: 9, name: 'D', pos: pos(40) } }), 5000, { walkerActive: true });
  assert.equal(emergencyPots(r2), 0, '1a amostra rapida: nao reviver (era so off-screen)');
  // amostra 3: continua sem summon (seq distinto) -> dispara
  const r3 = e.tick(emSnap(3, [], { player: { id: 9, name: 'D', pos: pos(60) } }), 10000, { walkerActive: true });
  assert.equal(r3.phase, 'emergency-revive');
  assert.equal(emergencyPots(r3), 1, '2a amostra consecutiva sem summon: revive');
});

test('emergency revive (c): nao duplica Revive durante ciclo revive/await-post-revive do combo', () => {
  /* Combo termina -> autoRevive arma `revive` (revive-delay); o summon some nesse
   * meio. O emergency NAO pode disparar um segundo Revive por cima do ciclo. */
  const e = createFrameAutomation({ target: { monsters: ['*'], maxDistance: 15,
    combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c', lureDelay: 0, stepDelay: 0 },
    autoRevive: { enabled: true, hotkey: 'F', interval: 1500, waitForPokemon: false } },
    walker: { waypoints: [{ action: 'walk', pos: pos(90) }] } });
  const wild = { id: 1, hp: 100, type: 1, name: 'W', healthPercent: 100, canAttack: true, pos: pos(11) };
  // amostra 1: combo dispara e arma o ciclo de revive
  e.tick(emSnap(1, [emPet(10), wild]), 0, { walkerActive: true });
  // durante revive-delay (summon some) -> nao dispara emergency (phase de revive, sem 2o potion)
  const r = e.tick(emSnap(2, [wild]), 500, { walkerActive: true });
  assert.notEqual(r.phase, 'emergency-revive', 'nao duplica durante o ciclo de revive do combo');
});

test('emergency revive (e): disjuntor para apos 3 tentativas e reseta quando volta', () => {
  const e = emEngine();
  e.tick(emSnap(1, [emPet(10)]), 0, { walkerActive: true });
  let fired = 0;
  for (const [seq, at] of [[2, 5000], [3, 10000], [4, 15000]]) {
    fired += emergencyPots(e.tick(emSnap(seq, []), at, { walkerActive: true }));
  }
  assert.equal(fired, 3, '3 tentativas');
  const ex = e.tick(emSnap(5, []), 20000, { walkerActive: true });
  assert.equal(ex.phase, 'emergency-revive-exhausted');
  assert.equal(emergencyPots(ex), 0, 'disjuntor: para de disparar');
  // summon volta -> reseta; some de novo -> pode reviver outra vez
  e.tick(emSnap(6, [emPet(10)]), 25000, { walkerActive: true });
  const again = e.tick(emSnap(7, []), 30000, { walkerActive: true });
  assert.equal(again.phase, 'emergency-revive', 'reset apos o Pokemon voltar');
});

test('emergency revive (f): autoRevive desligado nunca dispara', () => {
  const e = createFrameAutomation({ target: { monsters: [], maxDistance: 15,
    autoRevive: { enabled: false, hotkey: 'F' } },
    walker: { waypoints: [{ action: 'walk', pos: pos(90) }] } });
  e.tick(emSnap(1, [emPet(10)]), 0, { walkerActive: true });
  for (const [seq, at] of [[2, 5000], [3, 10000]]) {
    const r = e.tick(emSnap(seq, []), at, { walkerActive: true });
    assert.equal(emergencyPots(r), 0, 'sem autoRevive nao revive');
    assert.notEqual(r.phase, 'emergency-revive');
  }
});

/* ============================================================================
 * PATCH GPT-SOL (a) — bug inverso do cluster: contagem de liberacao ao redor
 * do SUMMON OBSERVADO, nao do centroide. Se os 6 mobs estao no centroide mas a
 * 5-6 SQM do summon observado, NAO pode combar; quando ja' estao no AoE do
 * summon, pula Best Tile + lureDelay e comba na hora.
 * ========================================================================== */
test('cluster (a): 6 mobs no centroide mas a 5-6 SQM do summon NAO libera combo (ancora antes)', () => {
  const map = { tile: () => ({ walkable: true }) };
  const engine = createFrameAutomation({
    target: {
      monsters: [{ name: '*', range: 15, minCount: 8 }], maxDistance: 15,
      combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c',
        perfectingLureEnabled: true, perfectingLureRange: 2, perfectingLureHpPercent: 0,
        bestTileEnabled: true },
    },
    hoenn: { perfectLure: false, minWildsToEngage: 8, perfectLureTimeoutMs: 10000, bestTileMaxWaitMs: 2500 },
  }, undefined, { mapProvider: () => map });
  /* Summon em (10,10); 6 mobs agrupados em (16,10) — centroide denso, mas a 6 SQM
   * do summon observado. */
  const mobs = [[16,10],[16,11],[17,10],[16,9],[15,10],[17,11]]
    .map(([x, y], i) => ({ id: 100 + i, hp: 100, type: 1, name: 'Wild', pos: { x, y, z: 7 }, canAttack: true, healthPercent: 100 }));
  const frame = {
    online: true,
    telemetry: {
      seq: 1, player: { id: 9, name: 'D', pos: pos(10) }, healthPercent: 100, creaturesAvailable: true,
      ownPokemon: { id: 50, hp: 100, pos: pos(10), healthPercent: 90 },
      creatures: [...mobs, { id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(10) }],
    },
  };
  const r = engine.tick(frame, 0, { walkerActive: true });
  assert.notEqual(r.orders.some(o => o.parameter === 'c'), true,
    'NAO pode combar com o grupo a 6 SQM do summon observado: ' + JSON.stringify(r.orders));
});

test('cluster (a): quando ja esta no AoE do summon, pula Best Tile/lureDelay e comba imediato', () => {
  const map = { tile: () => ({ walkable: true }) };
  const engine = createFrameAutomation({
    target: {
      monsters: [{ name: '*', range: 15, minCount: 6 }], maxDistance: 15,
      combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c',
        perfectingLureEnabled: true, perfectingLureRange: 2, perfectingLureHpPercent: 0,
        bestTileEnabled: true, lureDelay: 5000 },
    },
    hoenn: { perfectLure: false, minWildsToEngage: 6, perfectLureTimeoutMs: 10000, bestTileMaxWaitMs: 2500 },
  }, undefined, { mapProvider: () => map });
  /* Summon em (10,10); 6 mobs JA' no raio 2. */
  const mobs = [[10,11],[9,10],[11,10],[10,9],[11,11],[9,9]]
    .map(([x, y], i) => ({ id: 200 + i, hp: 100, type: 1, name: 'Wild', pos: { x, y, z: 7 }, canAttack: true, healthPercent: 100 }));
  const frame = {
    online: true,
    telemetry: {
      seq: 1, player: { id: 9, name: 'D', pos: pos(10) }, healthPercent: 100, creaturesAvailable: true,
      ownPokemon: { id: 50, hp: 100, pos: pos(10), healthPercent: 90 },
      creatures: [...mobs, { id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(10) }],
    },
  };
  /* t=0, mesmo sem esperar lureDelay (5000): ja' na box -> comba na hora. */
  const r = engine.tick(frame, 0, { walkerActive: true });
  assert.equal(r.orders.some(o => o.parameter === 'c'), true,
    'ja na box: pula Best Tile/lureDelay e comba: ' + JSON.stringify(r.orders));
  assert.notEqual(r.orders.some(o => o.name === 'order'), true, 'nao reancora Best Tile quando ja esta na box');
});

/* ============================================================================
 * PATCH GPT-SOL (b) — postBestTileSeq nao trava 5 s: o timeout/seguranca de
 * Best Tile progride na MESMA sampleSeq sem reenviar `order` duplicado.
 * ========================================================================== */
test('Best Tile (b): timeout progride na MESMA sampleSeq sem reenviar order duplicado', () => {
  const wall = new Set(['9,10,7', '9,9,7', '9,11,7']);
  const map = { tile: p => (p?.z === 7 ? { walkable: !wall.has(`${p.x},${p.y},${p.z}`) } : null) };
  const engine = createFrameAutomation({
    target: {
      monsters: [{ name: '*', range: 15, minCount: 1 }], maxDistance: 15,
      combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c', bestTileEnabled: true,
        perfectingLureEnabled: false, lureDelay: 0 },
    },
    hoenn: { minWildsToEngage: 1, bestTileMaxWaitMs: 2500, bestTileRetryMs: 700 },
  }, undefined, { mapProvider: () => map });
  const makeSnap = () => ({
    online: true,
    telemetry: {
      seq: 1, player: { id: 1, name: 'Demo', pos: { x: 8, y: 10, z: 7 } },
      healthPercent: 100, creaturesAvailable: true,
      creatures: [
        { id: 8, hp: 100, type: 3, ownPokemon: true, name: 'Diglett', pos: { x: 10, y: 10, z: 7 } },
        { id: 99, hp: 100, type: 1, name: 'Wild', pos: { x: 13, y: 10, z: 7 }, canAttack: true },
      ],
    },
  });
  /* Mesma amostra (seq 1), relogio avanca ate' o timeout de 2500 ms. */
  let ordersCount = 0;
  let lastReason = null;
  let reachedCombo = false;
  for (let at = 0; at <= 2600; at += 100) {
    const r = engine.tick(makeSnap(), at, { walkerActive: true });
    ordersCount += r.orders.filter(o => o.name === 'order').length;
    if (r.orders.some(o => o.parameter === 'c')) reachedCombo = true;
    lastReason = r.phase;
  }
  assert.equal(ordersCount, 1, 'enviou 1 order de Best Tile (nao 9-10) mesmo avancando o relogio na mesma janela: ' + ordersCount);
  assert.equal(reachedCombo, true, 'o timeout de 2500 ms progrediu DENTRO da mesma sampleSeq ate o combo (reason final: ' + lastReason + ')');
});

/* ============================================================================
 * PATCH GPT-SOL (e) — player-down em 2 zeros: 1o zero so' pausa (sem resetar
 * combate/Healer) e retoma se vier HP>0; 2o zero consecutivo confirma e reseta.
 * ========================================================================== */
test('player-down (e): 1o zero apenas pausa sem resetar; HP>0 retoma; 2o zero consecutivo confirma', () => {
  const engine = createFrameAutomation({
    target: { monsters: [{ name: '*', range: 15, minCount: 1 }], maxDistance: 15,
      combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c', lureDelay: 0 } },
  });
  const frameAt = (seq, hp) => ({
    online: true,
    telemetry: {
      seq, player: { id: 9, name: 'D', pos: pos(10) }, healthPercent: hp, creaturesAvailable: true,
      ownPokemon: { id: 50, hp: 100, pos: pos(10), healthPercent: 90 },
      creatures: [enemy(1), pet],
    },
  });
  /* Estabelece combate. */
  const r0 = engine.tick(frameAt(1, 100), 0, { walkerActive: true });
  assert.notEqual(r0.phase, 'player-down');

  /* 1o zero (seq 2): apenas pausa, NAO reseta. */
  const r1 = engine.tick(frameAt(2, 0), 5000, { walkerActive: true });
  assert.equal(r1.phase, 'player-down-pending', '1º zero: pausa sem confirmar');
  assert.equal(r1.pauseWalker, true);

  /* HP>0 na amostra seguinte (seq 3): retoma normalmente, sem player-down. */
  const r2 = engine.tick(frameAt(3, 100), 10000, { walkerActive: true });
  assert.notEqual(r2.phase, 'player-down');
  assert.notEqual(r2.phase, 'player-down-pending');

  /* Novo 1o zero (seq 4) + 2o zero consecutivo (seq 5): confirma player-down. */
  const r3 = engine.tick(frameAt(4, 0), 15000, { walkerActive: true });
  assert.equal(r3.phase, 'player-down-pending');
  const r4 = engine.tick(frameAt(5, 0), 20000, { walkerActive: true });
  assert.equal(r4.phase, 'player-down', '2º zero consecutivo confirma player-down');
});

/* ============================================================================
 * FALSO-POSITIVO POS-REVIVE NORMAL: logo apos o ACK de um Revive normal
 * (summon vivo), a amostra N+1 vem com ownPos/hp nulos durante a animacao.
 * recordNormalReviveDispatched(N) suprime SO' o atalho de proximidade em N+1.
 * ========================================================================== */
test('normal-revive (a): apos ACK do Revive, amostra N+1 sem summon NAO dispara emergency', () => {
  const e = emEngine();
  e.tick(emSnap(1, [emPet(10)]), 0, { walkerActive: true });
  e.recordNormalReviveDispatched(1);
  /* Amostra FRESCA N+1 (seq 2): sem summon, mas NAO dispara Revive extra e
   * libera movimento. Ticks de relogio repetidos no mesmo seq seguem await-frame
   * (hold normal de amostra repetida), tambem sem potion. */
  const fresh = e.tick(emSnap(2, []), 5000, { walkerActive: true });
  assert.equal(emergencyPots(fresh), 0, 'N+1 fresco nao dispara Revive extra');
  assert.equal(fresh.allowMovement, true, 'N+1 fresco nao segura movimento');
  for (const at of [5200, 5400]) {
    const r = e.tick(emSnap(2, []), at, { walkerActive: true });
    assert.equal(emergencyPots(r), 0, 'N+1 repetido nao dispara Revive extra: ' + at);
  }
});

test('normal-revive (b): N+2 com HP positivo encerra limpo', () => {
  const e = emEngine();
  e.tick(emSnap(1, [emPet(10)]), 0, { walkerActive: true });
  e.recordNormalReviveDispatched(1);
  e.tick(emSnap(2, []), 5000, { walkerActive: true });
  const r = e.tick(emSnap(3, [emPet(10, 80)]), 10000, { walkerActive: true });
  assert.equal(emergencyPots(r), 0, 'N+2 com HP>0: sem Revive');
});

test('normal-revive (c): N+2 com ausencia persistente dispara emergency uma vez', () => {
  const e = emEngine();
  e.tick(emSnap(1, [emPet(10)]), 0, { walkerActive: true });
  e.recordNormalReviveDispatched(1);
  e.tick(emSnap(2, []), 5000, { walkerActive: true });
  const r = e.tick(emSnap(3, []), 10000, { walkerActive: true });
  assert.equal(emergencyPots(r), 1, 'N+2 ausencia persistente: dispara 1x');
});

test('normal-revive (controle 1): N+1 com hpSummon===0 explicito dispara imediatamente', () => {
  const e = emEngine();
  e.tick(emSnap(1, [emPet(10)]), 0, { walkerActive: true });
  e.recordNormalReviveDispatched(1);
  const r = e.tick(emSnap(2, [emPet(10, 0)]), 5000, { walkerActive: true });
  assert.equal(emergencyPots(r), 1, 'HP <= 0 explicito fura a supressao');
});

test('normal-revive (controle 2): sem recordNormalReviveDispatched dispara em N+1 por proximidade', () => {
  const e = emEngine();
  e.tick(emSnap(1, [emPet(10)]), 0, { walkerActive: true });
  const r = e.tick(emSnap(2, []), 5000, { walkerActive: true });
  assert.equal(emergencyPots(r), 1, 'sem ACK, proximidade dispara em N+1');
});

test('normal-revive (integracao EngineRuntime): ACK positivo do revive normal registra e suprime falso emergency em N+1', async t => {
  let publish;
  let now = 10000;
  const calls = [];
  const provider = { start(cb) { publish = cb; }, stop() {} };
  const sink = {
    releaseWalk: () => true,
    stepAsync: async (dir) => ({ accepted: true, heldDirection: dir, startedAtMs: now, requestedAtMs: now }),
    potion(key) { calls.push(['potion', key]); return { accepted: true, queuedAtMs: now }; },
    talk(text) { calls.push(['talk', text]); return { accepted: true, queuedAtMs: now }; },
  };
  const runtime = new EngineRuntime({ automatic: false, now: () => now,
    openAdapter: args => openChainAdapter({ ...args, provider, sink, now: () => now }) });
  t.after(() => runtime.close());
  const settings = {
    telemetry: { mode: 'chain', intervalMs: 5000 },
    walker: { waypoints: [{ action: 'walk', pos: pos(90) }] },
    target: {
      combatStanceAuto: { enabled: true },
      monsters: [{ name: '*', minCount: 1, range: 5 }],
      combo: { enabled: true, sequenceText: 'm1', lureDelay: 0, stepDelay: 0,
        bestTileEnabled: false, perfectingLureEnabled: false },
      autoRevive: { enabled: true, hotkey: 'F', interval: 1000, waitForPokemon: false },
    },
  };
  await runtime.setModules('target', true, 88, settings);
  await runtime.setModules('walker', true, 88, settings);
  const wildM = { id: 20, hp: 100, type: 1, name: 'Wild', healthPercent: 100, canAttack: true, pos: pos(11), struct_va: '0x2' };
  const petAlive = { id: (8 << 28) | 1, hp: 66, type: 3, ownPokemon: true, name: 'Steelix', healthPercent: 66, pos: pos(10) };

  // seq 1: combate + combo completo (m1) -> arma autoRevive (interval 1000).
  publish({ seq: 1, sampledAtMs: now, player: { id: 9, name: 'D', pos: pos(10), hp: 100 },
    creaturesAvailable: true, creatures: [petAlive, wildM] });
  await runtime.tick();
  now += 1000;
  // Ainda em seq 1 apos 1000ms: dispara Revive NORMAL (`potion` 'F') com ACK positivo -> registra normalReviveAckSeq=1.
  const reviveRes = await runtime.tick();
  assert.deepEqual(calls[0], ['talk', '#s defensive']);
  assert.equal(calls.filter(([, value]) => value === '#s defensive').length, 1);
  assert.equal(reviveRes.status, 'revive');
  assert.equal(calls.filter(([n]) => n === 'potion').length, 1);
  // Conclui revive-finished no mesmo seq 1 (now + 1ms) antes de publicar seq 2, espelhando a maratona real.
  now += 1;
  const finRes = await runtime.tick();
  assert.equal(finRes.status, 'revive-finished');

  // seq 2 (N+1 = 5000ms depois): summon ausente durante animacao de recolher/re-invocar -> ZERO emergency-revive!
  now = 15000;
  publish({ seq: 2, sampledAtMs: now, player: { id: 9, name: 'D', pos: pos(10), hp: 100 },
    creaturesAvailable: true, creatures: [] });
  const n1 = await runtime.tick();
  assert.notEqual(n1.status, 'emergency-revive', 'N+1 transitorio suprimido pela integracao EngineRuntime');
  assert.equal(calls.filter(([n]) => n === 'potion').length, 1, 'nenhum potion extra em N+1');

  // seq 3 (N+2): ausencia persistente -> dispara emergency-revive 1x.
  now = 20000;
  publish({ seq: 3, sampledAtMs: now, player: { id: 9, name: 'D', pos: pos(10), hp: 100 },
    creaturesAvailable: true, creatures: [] });
  const n2 = await runtime.tick();
  assert.equal(n2.status, 'emergency-revive', 'N+2 persistente volta a proteger o summon');
  assert.equal(calls.filter(([n]) => n === 'potion').length, 2);
});

/* ============================================================================
 * MAGNETON AUDIT HARDENING — 5 correcoes de Lure Dinamico e Perfect Lure
 * ========================================================================== */
test('Dynamic Lure (Magneton): durante luring abaixo de minCount nao ancora em cluster atras, segue corredor', () => {
  const engine = createFrameAutomation({
    target: {
      monsters: [{ name: '*', range: 15, minCount: 8 }],
      maxDistance: 15,
      combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c', perfectingLureEnabled: true,
        perfectingLureRange: 3, clusterLureEnabled: true },
      luring: { frontEnabled: true, frontRegroupMargin: 4, frontRegroupSteps: 3, leashMaxSqm: 6, leashResumeSqm: 4 },
    },
    hoenn: { minWildsToEngage: 1 },
  }, undefined, { mapProvider: () => ({ tile: () => ({ walkable: true }) }) });

  /* 4 Magnetons atras em x=6..7 (dist 3..4 do player em x=10); pet em x=10; corredor vai para +x (11..13). */
  const mobsBehind = [[6,10],[7,10],[6,11],[7,11]].map(([x, y], i) =>
    ({ id: 400 + i, name: 'Magneton', type: 1, hp: 100, healthPercent: 100, canAttack: true, pos: { x, y, z: 7 } }));
  const r = engine.tick({
    online: true,
    telemetry: {
      seq: 1, player: { id: 1, name: 'D', pos: pos(10) }, healthPercent: 100, creaturesAvailable: true,
      creatures: [...mobsBehind, { id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Steelix', pos: pos(10) }],
    },
  }, 0, {
    walkerActive: true,
    projectedPos: pos(10),
    corridorAhead: [pos(11), pos(12), pos(13)],
  });
  assert.equal(r.phase, 'luring');
  const order = r.orders.find(o => o.name === 'order');
  assert.ok(order, 'deve emitir follow order');
  assert.equal(order.extra.source, 'dynamic-lure-follow', 'nao puxa summon para tras via cluster-anchor');
  assert.ok(order.parameter.pos.x > 10, 'empurra o summon para frente no corredor: ' + JSON.stringify(order.parameter.pos));
});

test('Coleira: progresso aproximando renova HOLD_TIMEOUT_MS (nao abandona por release); imobilidade solta em 8s', () => {
  const cfg = {
    target: {
      monsters: [],
      luring: { frontEnabled: true, frontRegroupMargin: 4, frontRegroupSteps: 3, leashMaxSqm: 6, leashResumeSqm: 4 },
    },
  };
  const snapLeash = (seq, petX) => ({
    online: true,
    telemetry: {
      seq, player: { id: 1, name: 'D', pos: pos(16) }, healthPercent: 100, creaturesAvailable: true,
      creatures: [{ id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Steelix', pos: pos(petX) }],
    },
  });
  const ctx = { walkerActive: true, corridorAhead: [pos(17), pos(18), pos(19)] };

  // Caso A: pet aproxima de dist 10 -> dist 6 aos 5000ms: renova prazo e NAO solta em t=8000.
  const prog = createFrameAutomation(cfg, undefined, { mapProvider: () => ({ tile: () => ({ walkable: true }) }) });
  const a0 = prog.tick(snapLeash(1, 6), 0, ctx); // dist 10 > 6 -> leash
  assert.equal(a0.pokemonFollow.status, 'leash');
  assert.equal(a0.orders.filter(o => o.name === 'order').length, 1);
  // Mesmo seq 1 em t=2500: envia reforco regroup (max 2 por seq).
  const aRetry = prog.tick(snapLeash(1, 6), 2500, ctx);
  assert.equal(aRetry.orders.filter(o => o.name === 'order').length, 1, 'envia 2o regroup em 2500ms');
  const aRetry3 = prog.tick(snapLeash(1, 6), 5000, ctx);
  assert.equal(aRetry3.orders.filter(o => o.name === 'order').length, 0, 'respeita limite de 2 regroup no mesmo seq');
  // Nova amostra seq 2: pet aproximou para dist 6 (still > leashResumeSqm 4, < 10) -> renova deadline em 5001ms.
  const aMid = prog.tick(snapLeash(2, 10), 5001, ctx);
  assert.equal(aMid.pokemonFollow.status, 'leash');
  // Em t=8000 (antes de 5001+8000): NAO abandonou!
  const aAt8s = prog.tick(snapLeash(2, 10), 8000, ctx);
  assert.equal(aAt8s.pokemonFollow.status, 'leash', 'progresso real nao pode acionar release em 8s');
  assert.equal(aAt8s.pokemonFollow.holdWalker, true);

  // Caso B: pet completamente travado em dist 10 -> ainda solta via release aos 8000ms.
  const stuck = createFrameAutomation(cfg, undefined, { mapProvider: () => ({ tile: () => ({ walkable: true }) }) });
  stuck.tick(snapLeash(1, 6), 0, ctx);
  stuck.tick(snapLeash(2, 6), 5000, ctx);
  const sAt8s = stuck.tick(snapLeash(2, 6), 8000, ctx);
  assert.equal(sAt8s.pokemonFollow.status, 'release', 'pet realmente travado solta apos 8s');
  assert.equal(sAt8s.pokemonFollow.holdWalker, false);
});

test('Perfect Lure (Magneton): após timeout de Best Tile no mesmo seq usa destino projetado; em novo seq parado espera posição observada', () => {
  const wall = new Set(['7,10,7', '7,9,7', '7,11,7', '8,9,7']);
  const map = { tile: p => (p?.z === 7 ? { walkable: !wall.has(`${p.x},${p.y},${p.z}`) } : null) };
  const makeEngine = () => createFrameAutomation({
    target: {
      monsters: [{ name: '*', range: 15, minCount: 8 }], maxDistance: 15,
      combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c', bestTileEnabled: true,
        perfectingLureEnabled: true, perfectingLureRange: 2, perfectingLureHpPercent: 0,
        clusterLureEnabled: true, lureDelay: 0, usePokeStop: false },
    },
    hoenn: { minWildsToEngage: 1, bestTileMaxWaitMs: 2500, bestTileRetryMs: 700, perfectLureTimeoutMs: 10000 },
  }, undefined, { mapProvider: () => map });

  /* Caso 1: mesma janela (seq=1) vencendo bestTileMaxWaitMs em t=2500 -> libera via cobertura projetada sem esperar 5s. */
  const engine = makeEngine();
  const mobs = [[11,9],[11,11],[12,10],[11,10],[12,9],[12,11],[10,10],[10,11]]
    .map(([x, y], i) => ({ id: 500 + i, hp: 100, type: 1, name: 'Magneton', canAttack: true, healthPercent: 100, pos: { x, y, z: 7 } }));
  const snap = {
    online: true,
    telemetry: {
      seq: 1, player: { id: 1, name: 'D', pos: pos(8) }, healthPercent: 100, creaturesAvailable: true,
      creatures: [...mobs, { id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Steelix', pos: pos(8) }],
    },
  };
  const r0 = engine.tick(snap, 0, { walkerActive: true });
  assert.equal(r0.phase, 'best-tile-order');
  let comboAt = null;
  for (let at = 500; at <= 3000; at += 500) {
    const r = engine.tick(snap, at, { walkerActive: true });
    if (r.orders.some(o => o.parameter === 'c')) { comboAt = at; break; }
  }
  assert.equal(comboAt, 2500, 'timeout de Best Tile no mesmo seq usa destino projetado');

  /* Caso 2: nova amostra (seq avanca) em 50 ms ainda em (8,10) -> postBestTileProjected NAO dispara antecipado; aguarda Steelix chegar em pos(11). */
  const engineObs = makeEngine();
  const snapObs = {
    online: true,
    telemetry: {
      seq: 1, intervalMs: 50, player: { id: 1, name: 'D', pos: pos(8) }, healthPercent: 100, creaturesAvailable: true,
      creatures: [...mobs, { id: 8, hp: 90, type: 3, ownPokemon: true, name: 'Steelix', pos: pos(8) }],
    },
  };
  assert.equal(engineObs.tick(snapObs, 0, { walkerActive: true }).phase, 'best-tile-order');
  let earlyCombo = null;
  for (let step = 1; step <= 4; step++) {
    snapObs.telemetry.seq++;
    const r = engineObs.tick(snapObs, step * 500, { walkerActive: true });
    if (r.orders.some(o => o.parameter === 'c')) { earlyCombo = step * 500; break; }
  }
  assert.equal(earlyCombo, null, 'com seq avancando e summon ainda parado em (8,10), aguarda chegada observada ou convergencia');
  snapObs.telemetry.seq++;
  snapObs.telemetry.creatures.at(-1).pos = pos(11);
  assert.ok(keyPresses(engineObs.tick(snapObs, 2600, { walkerActive: true })).includes('c'));
});

/* ============================================================================
 * FRENTE 2/3 — GUARDAS TEMPORAIS PARA JANELAS CURTAS (< 2000 ms).
 * A 250 ms, "2 amostras" = 0,5 s (mais rapido que a troca de Pokemon de
 * ~550 ms) e "3 amostras" = 0,75 s (dispara desconexao falsa em mini-soluco).
 * Com `intervalMs: 250` os disjuntores passam a exigir uma janela MINIMA DE
 * RELOGIO alem da contagem de amostras. Com `intervalMs >= 2000` ou ausente o
 * comportamento antigo se mantem (coberto pelos testes acima que nao declaram
 * `intervalMs`).
 * ========================================================================== */
const shortPet = (x, hp = 80) => ({ id: 8, hp, type: 3, ownPokemon: true, name: 'Diglett', healthPercent: hp, pos: pos(x) });
const shortSnap = (seq, creatures, over = {}) => ({ online: true, telemetry: {
  seq, intervalMs: 250, player: { id: 9, name: 'D', pos: pos(10) },
  healthPercent: 100, creaturesAvailable: true, creatures, ...over } });
function shortEngine() {
  return createFrameAutomation({ target: { monsters: [], maxDistance: 15,
    autoRevive: { enabled: true, hotkey: 'F', interval: 1500, waitForPokemon: false } },
    walker: { waypoints: [{ action: 'walk', pos: pos(90) }] } });
}

test('shortInterval emergency: summon ausente 600 ms (3 frames @250) NAO reviva', () => {
  const e = shortEngine();
  /* Arma o summon como visto vivo e "perto". */
  e.tick(shortSnap(1, [shortPet(10)]), 0, { walkerActive: true });
  /* 600 ms de ausencia (frames em 250, 500, 600): abaixo dos 2000 ms exigidos. */
  const results = [250, 500, 600].map((at, i) =>
    e.tick(shortSnap(2 + i, []), at, { walkerActive: true }));
  assert.equal(results.reduce((n, r) => n + emergencyPots(r), 0), 0,
    '600 ms de ausencia NAO pode disparar emergency Revive em janela curta');
});

test('shortInterval emergency: summon ausente >= 2000 ms DISPARA', () => {
  const e = shortEngine();
  e.tick(shortSnap(1, [shortPet(10)]), 0, { walkerActive: true });
  /* Ausencia comeca na 1a amostra sem summon (t=250). Frames ate' 1750 ms de
   * relogio = 1500 ms de ausencia: ainda nao pode reviver. */
  const early = [250, 500, 750, 1000, 1250, 1500, 1750].map((at, i) =>
    e.tick(shortSnap(2 + i, []), at, { walkerActive: true }));
  assert.equal(early.reduce((n, r) => n + emergencyPots(r), 0), 0,
    'antes de 2000 ms de ausencia nao pode reviver (janela de troca de Pokemon)');
  /* t=2250 -> 2000 ms desde a 1a ausencia: dispara. */
  const fired = e.tick(shortSnap(20, []), 2250, { walkerActive: true });
  assert.equal(fired.phase, 'emergency-revive', 'ausencia sustentada >= 2000 ms dispara');
  assert.equal(emergencyPots(fired), 1);
});

test('shortInterval emergency: HP==0 explicito ainda dispara no primeiro frame', () => {
  const e = shortEngine();
  const r = e.tick(shortSnap(1, [shortPet(10, 0)]), 0, { walkerActive: true });
  assert.equal(r.phase, 'emergency-revive', 'HP <= 0 nao entra na guarda temporal');
  assert.equal(emergencyPots(r), 1);
});

test('shortInterval disconnect: player ausente 1000 ms (4 frames @250) NAO desconecta', () => {
  const config = { alerts: { rules: [{ name: 'off', type: 'disconnected', enabled: true }] } };
  const e = createFrameAutomation(config);
  e.tick(snapshot(1), 0);
  const lost = (seq, at) => e.tick({ online: false, telemetry: { seq, intervalMs: 250, player: null } }, at);
  const results = [250, 500, 750, 1000].map((at, i) => lost(2 + i, at));
  assert.equal(results.reduce((n, r) => n + r.monitor.actions.length, 0), 0,
    '1000 ms de ausencia NAO pode declarar desconexao em janela curta');
});

test('shortInterval disconnect: player ausente >= 6000 ms DISPARA uma vez', () => {
  const config = { alerts: { rules: [{ name: 'off', type: 'disconnected', enabled: true }] } };
  const e = createFrameAutomation(config);
  e.tick(snapshot(1), 0);
  const lost = (seq, at) => e.tick({ online: false, telemetry: { seq, intervalMs: 250, player: null } }, at);
  /* Ausencia comeca em t=250. Ate' t=6000 (5750 ms) ainda nao; t=6250 (6000 ms) sim. */
  const seqs = [250, 500, 750, 1000, 2000, 3000, 4000, 5000, 6000];
  const results = seqs.map((at, i) => lost(2 + i, at));
  assert.equal(results.reduce((n, r) => n + r.monitor.actions.length, 0), 0,
    'antes de 6000 ms sem amostra nenhuma desconexao');
  const fired = lost(20, 6250);
  assert.equal(fired.monitor.actions.length, 1, 'aos 6000 ms de ausencia dispara a desconexao');
});

test('shortInterval player-down: HP 0 por 500 ms (2 frames @250) NAO confirma', () => {
  const engine = createFrameAutomation({
    target: { monsters: [{ name: '*', range: 15, minCount: 1 }], maxDistance: 15,
      combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c', lureDelay: 0 } },
  });
  const frameAt = (seq, hp, at) => ({ online: true, telemetry: {
    seq, intervalMs: 250, player: { id: 9, name: 'D', pos: pos(10) }, healthPercent: hp,
    creaturesAvailable: true,
    ownPokemon: { id: 50, hp: 100, pos: pos(10), healthPercent: 90 }, creatures: [enemy(1), pet] } });
  engine.tick(frameAt(1, 100, 0), 0, { walkerActive: true });
  const r1 = engine.tick(frameAt(2, 0, 250), 250, { walkerActive: true });
  assert.equal(r1.phase, 'player-down-pending', '1o zero: so pausa');
  const r2 = engine.tick(frameAt(3, 0, 500), 500, { walkerActive: true });
  assert.notEqual(r2.phase, 'player-down', '500 ms nao confirma player-down em janela curta');
});

test('shortInterval player-down: HP 0 sustentado >= 2000 ms CONFIRMA', () => {
  const engine = createFrameAutomation({
    target: { monsters: [{ name: '*', range: 15, minCount: 1 }], maxDistance: 15,
      combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c', lureDelay: 0 } },
  });
  const frameAt = (seq, hp) => ({ online: true, telemetry: {
    seq, intervalMs: 250, player: { id: 9, name: 'D', pos: pos(10) }, healthPercent: hp,
    creaturesAvailable: true,
    ownPokemon: { id: 50, hp: 100, pos: pos(10), healthPercent: 90 }, creatures: [enemy(1), pet] } });
  engine.tick(frameAt(1, 100), 0, { walkerActive: true });
  engine.tick(frameAt(2, 0), 250, { walkerActive: true });
  const mid = engine.tick(frameAt(3, 0), 1000, { walkerActive: true });
  assert.notEqual(mid.phase, 'player-down', 'ainda abaixo de 2000 ms');
  for (const [seq, at] of [[4, 1500], [5, 1750], [6, 2000]]) engine.tick(frameAt(seq, 0), at, { walkerActive: true });
  const confirmed = engine.tick(frameAt(7, 0), 2250, { walkerActive: true });
  assert.equal(confirmed.phase, 'player-down', 'sustentado >= 2000 ms confirma');
});

test('Perfect em emergencia libera pocao no mesmo frame quando o alvo esta fora da regra', () => {
  const engine = createFrameAutomation({
    hoenn: { potionHpPercent: 50, potionHotkey: 'h' },
    target: { ...options, monsters: [{ name: '*', range: 1 }], maxDistance: 15,
      combo: { ...options.combo, perfectingLureEnabled: true, perfectingLureHpPercent: 30 } },
  });
  const result = engine.tick(snapshot(1, { creatures: [{ ...enemy(1), pos: pos(16) }, { ...pet, hp: 30 }] }), 0);
  assert.equal(result.phase, 'pokemon-potion');
  assert.deepEqual(keyPresses(result), ['h']);
});

test('HP zero seguido de respawn confirma player-down antes da troca de sessao', () => {
  for (const [id, position] of [[17, pos(10)], [9, pos(70)], [9, { ...pos(10), z: 8 }]]) {
    const engine = createFrameAutomation({ target: options });
    assert.equal(engine.tick(snapshot(19, { healthPercent: 0 }), 0).phase, 'player-down-pending');
    const result = engine.tick(snapshot(20, { player: { id, pos: position, name: 'Demo' } }), 5000);
    assert.equal(result.phase, 'player-down');
    assert.equal(result.respawnDetected, true);
    assert.deepEqual(result.orders, []);
  }
});

test('limiar com sobrevivente adia defensive ate o retorno do pet e envia uma vez', () => {
  const engine = createFrameAutomation({ target: { ...options, combatStanceAuto: { enabled: true },
    combo: { ...options.combo, finishRemainingCount: 2 } } });
  engine.tick(snapshot(1, { creatures: [enemy(1), enemy(2), enemy(3), pet] }), 0);
  const check = (seq, creatures) => talks(engine.tick(snapshot(seq, { creatures }), seq * 500))
    .filter(text => text === '#s defensive');
  assert.deepEqual(check(2, [enemy(1)]), []);
  assert.deepEqual(check(3, [enemy(1), pet]), ['#s defensive']);
  assert.deepEqual(check(4, [enemy(1), pet]), []);
});

test('Perfect repeats a completed combo when survivors stay in the box', () => {
  const engine = createFrameAutomation({ target: { monsters: [{ name: '*', range: 15 }], maxDistance: 15,
    combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'c', perfectingLureEnabled: true,
      perfectingLureRange: 3, finishRemainingCount: 0 },
    autoRevive: { enabled: true, hotkey: 'f', interval: 1500, waitForPokemon: false } } });
  const frame = (seq, farX) => snapshot(seq, { creatures: [pet, enemy(1), { ...enemy(2), pos: pos(farX) }] });
  assert.equal(engine.tick(frame(1, 12), 0).phase, 'combo');
  assert.equal(engine.tick(frame(1, 12), 1500).phase, 'revive');
  assert.equal(engine.tick(frame(1, 12), 1550).phase, 'revive-finished');
  assert.deepEqual(keyPresses(engine.tick(frame(2, 16), 5000)), ['c']);
});

test('cluster uses the satisfied Boss quota when the wildcard has equal priority', () => {
  const engine = createFrameAutomation({ target: { maxDistance: 15, monsters: [
    { name: 'Boss', priority: 1, range: 15, minCount: 2 },
    { name: '*', priority: 1, range: 15, minCount: 8 },
  ], combo: { enabled: true, sequenceText: 'm1', perfectingLureEnabled: true, perfectingLureRange: 3 } } });
  const result = engine.tick(snapshot(1, { creatures: [pet, enemy(1),
    { ...enemy(2), name: 'Boss' }, { ...enemy(3), name: 'Boss' }] }), 0);
  assert.equal(result.phase, 'combo');
  assert.equal(result.perfect.minCount, 2);
});

test('perfil Default (combo.perfectingLureEnabled:true, minCount:8, range:3): ignora desgarrado e mantem timeout de 10s', () => {
  const cfg = {
    hoenn: { perfectLure: false, minWildsToEngage: 1, perfectLureTimeoutMs: 10000 },
    target: {
      monsters: [{ name: '*', range: 15, minCount: 8 }],
      maxDistance: 15,
      combo: {
        enabled: true, useNativeSequence: true, nativeHotkey: 'c',
        perfectingLureEnabled: true, perfectingLureRange: 3, perfectingLureHpPercent: 30,
        bestTileEnabled: false, lureDelay: 0,
      },
    },
  };
  /* Caso A: 8 mobs no raio <=3 do summon (10,10) + 1 desgarrado em x=21 (dist 11) -> libera combo na hora! */
  const boxed8 = [[9,10],[11,10],[10,9],[10,11],[12,10],[8,10],[10,12],[13,10]]
    .map(([x, y], i) => ({ ...enemy(10 + i), pos: { x, y, z: 7 } }));
  const straggler = { ...enemy(99), pos: pos(21) };
  const engineStraggler = createFrameAutomation(cfg);
  const resA = engineStraggler.tick(snapshot(1, { creatures: [pet, ...boxed8, straggler] }), 0);
  assert.equal(resA.phase, 'combo', 'desgarrado a 11 SQM nao pode congelar 8 mobs ja dentro da range 3');
  assert.deepEqual(talks(resA), ['!autocombo']);
  assert.deepEqual(keyPresses(resA), ['c']);

  /* Caso B: 8 mobs presos fora da range 3 (dist 5) -> espera em t=0 e libera por timeout aos 10000 ms. */
  const outside8 = Array.from({ length: 8 }, (_, i) => ({
    ...enemy(20 + i),
    pos: { x: 15, y: 8 + Math.floor(i / 2), z: 7 },
  }));
  const engineTimeout = createFrameAutomation(cfg);
  const waitRes = engineTimeout.tick(snapshot(1, { creatures: [pet, ...outside8] }), 0);
  assert.equal(waitRes.phase, 'waiting-perfect-lure');
  assert.deepEqual(waitRes.orders, []);
  const timeoutRes = engineTimeout.tick(snapshot(2, { creatures: [pet, ...outside8] }), 10000);
  assert.equal(timeoutRes.phase, 'combo');
  assert.equal(timeoutRes.perfect?.reason, 'timeout');
  assert.deepEqual(keyPresses(timeoutRes), ['c']);
});
