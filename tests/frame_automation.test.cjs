'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFrameAutomation } = require('../reconstruction/automation.cjs');
const pos = (x, y = 10) => ({ x, y, z: 7 });
const enemy = (id, hp = 100) => ({ id, hp, type: 1, name: 'Wild', pos: pos(10 + id) });
const pet = { id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(10) };
const snapshot = (seq, overrides = {}) => ({ online: true, telemetry: { seq, player: { id: 9, name: 'Demo', pos: pos(10) },
  healthPercent: 100, creaturesAvailable: true, creatures: [enemy(1), pet], ...overrides } });
const options = { monsters: ['*'], maxDistance: 4, combo: { enabled: true, sequenceText: 'm1,m2', stepDelay: 300 } };
const talks = result => result.orders.filter(order => order.name === 'talk').map(order => order.parameter);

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

test('emergency potion respects cooldown; blind never interprets residual targets', () => {
  const engine = createFrameAutomation({ hoenn: { potionHpPercent: 30, potionHotkey: 'P', potionCooldownMs: 1000 } });
  const step = (seq, now) => engine.tick(snapshot(seq,{ healthPercent: 20, creaturesAvailable:false }),now);
  assert.equal(step(1,0).orders[0].parameter,'P');
  assert.equal(step(2,500).wildCount,null);
  assert.deepEqual(step(3,999).orders,[]);
  assert.equal(step(4,1000).phase,'emergency-potion');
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
    target: { monsters: ['*'], maxDistance: 5, combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'F7' } },
  });
  const ordersWithKey = withKey.tick(snapshot(1), 0).orders;
  assert.equal(ordersWithKey.some(o => o.name === 'potion' && o.parameter === 'F7'), true);
  assert.equal(ordersWithKey.some(o => o.name === 'talk' && o.parameter === '!autocombo'), false);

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

test('acompanhamento dynamic: usa Recuperar/Liberar exatos com histerese e ordena agrupamento', () => {
  const config = { target: { monsters: [], luring: { frontEnabled: true, maxDistance: 3, frontRegroupSteps: 2, frontRegroupMargin: 5 } } };
  const engine = createFrameAutomation(config);
  /* recoverDist = 5, releaseDist = 2 (histerese real sem somar maxDistance).
   * distance 3 sem agrupamento previo -> in-range (anda). */
  const step3 = snapshot(1, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(13) }] });
  const r3 = engine.tick(step3, 0);
  assert.equal(r3.pokemonFollow.mode, 'dynamic');
  assert.equal(r3.pokemonFollow.status, 'in-range');
  assert.equal(r3.pokemonFollow.holdWalker, false);
  /* distance 5 (>= recoverDist) -> regroup + holdWalker + emite order perto do player. */
  const step5 = snapshot(2, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(15) }] });
  const r5 = engine.tick(step5, 100);
  assert.equal(r5.pokemonFollow.status, 'regroup');
  assert.equal(r5.pokemonFollow.holdWalker, true);
  assert.equal(r5.orders.some(o => o.name === 'order'), true, 'regroup deve emitir order para puxar o Pokemon');
  /* distance 3 (ainda > releaseDist 2) durante reagrupamento -> holding-front (mantem histerese). */
  const step3Hold = snapshot(3, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(13) }] });
  const rHold = engine.tick(step3Hold, 200);
  assert.equal(rHold.pokemonFollow.status, 'holding-front');
  assert.equal(rHold.pokemonFollow.holdWalker, true);
  /* distance 2 (<= releaseDist) -> in-range, solta walker e zera regrouping. */
  const ok = snapshot(4, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(12) }] });
  const rOk = engine.tick(ok, 300);
  assert.equal(rOk.pokemonFollow.status, 'in-range');
  assert.equal(rOk.pokemonFollow.holdWalker, false);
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

  const dynCfg = { target: { monsters: [], luring: { frontEnabled: true, maxDistance: 3, frontRegroupSteps: 1, frontRegroupMargin: 6 } } };
  const dynEngine = createFrameAutomation(dynCfg);
  const veryFar = snapshot(1, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(20) }] });
  const reg = dynEngine.tick(veryFar, 0);
  assert.equal(reg.pokemonFollow.status, 'regroup');
  assert.equal(reg.pokemonFollow.holdWalker, true, 'range >= hold sem chase deve aguardar ate timeout');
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
        bestTileEnabled: true, finishRemainingCount: 0,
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
  assert.deepEqual(r1.orders, [{ name: 'potion', parameter: 'c' }]);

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
  assert.deepEqual(o1.orders, [{ name: 'order', parameter: { pos: { x: 11, y: 10, z: 7 } } }]);

  const oHold = engine.tick(makeSnap(1, 10, 14), 1000);
  assert.equal(oHold.phase, 'best-tile-wait');
  assert.deepEqual(oHold.orders, []);

  const o2 = engine.tick(makeSnap(2, 11, 12), 5000);
  assert.equal(o2.phase, 'combo');
  assert.deepEqual(o2.orders.some(o => o.name === 'potion' && o.parameter === 'c'), true);
});

test('Dynamic Lure emite follow order keepWalk relativo a projectedPos durante caminhada e respeita cooldown rapido', () => {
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

  // Mesmo seq (await-frame) antes do cooldown 450ms: nao reenvia order
  const rMidHold = engine.tick(snap1, 300, {
    walkerActive: true,
    projectedPos: pos(12),
    corridorAhead: [pos(13), pos(14), pos(15)],
  });
  assert.deepEqual(rMidHold.orders, []);

  // Apos cooldown 450ms, mesmo com projectedPos avancado para (15,10) e pet ainda desatualizado em (10,10),
  // segue ordenando 3 SQM a frente no corredor (pos(18), dx: 3) sem cair para 1 SQM!
  const rMidAhead1 = engine.tick(snap1, 450, {
    walkerActive: true,
    projectedPos: pos(15),
    corridorAhead: [pos(16), pos(17), pos(18)],
  });
  assert.equal(rMidAhead1.orders.length, 1);
  assert.deepEqual(rMidAhead1.orders[0].parameter, { pos: pos(18), dx: 3, dy: 0 });
  assert.equal(rMidAhead1.orders[0].extra.keepWalk, true);

  // Outro pulso rapido apos mais 450ms (t=900)
  const rMidAhead2 = engine.tick(snap1, 900, {
    walkerActive: true,
    projectedPos: pos(16),
    corridorAhead: [pos(17), pos(18), pos(19)],
  });
  assert.equal(rMidAhead2.orders.length, 1);
  assert.deepEqual(rMidAhead2.orders[0].parameter, { pos: pos(19), dx: 3, dy: 0 });

  // Em amostra nova onde o pet ficou para tras em (10,10) e o player em (14,10) (dist 4 > Liberar 3): puxa 1 SQM a frente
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

test('Dynamic Lure respeita Recuperar=3 e Recuperar=4 com Liberar configuravel e regroup rapido', () => {
  // Recuperar = 3, Liberar = 2
  const eng3 = createFrameAutomation({
    target: { monsters: [], luring: { frontEnabled: true, frontRegroupMargin: 3, frontRegroupSteps: 2 } },
  });
  assert.equal(eng3.tick(snapshot(1, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(12) }] }), 0).pokemonFollow.holdWalker, false);
  const stop3 = eng3.tick(snapshot(2, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(13) }] }), 100);
  assert.equal(stop3.pokemonFollow.status, 'regroup');
  assert.equal(stop3.pokemonFollow.holdWalker, true);
  assert.equal(stop3.orders.some(o => o.name === 'order'), true);
  // retry de regroup rapido em 600ms no mesmo frame
  assert.equal(eng3.tick(snapshot(2, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(13) }] }), 500).orders.some(o => o.name === 'order'), false);
  assert.equal(eng3.tick(snapshot(2, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(13) }] }), 700).orders.some(o => o.name === 'order'), true);
  const rel3 = eng3.tick(snapshot(3, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(12) }] }), 800);
  assert.equal(rel3.pokemonFollow.status, 'in-range');
  assert.equal(rel3.pokemonFollow.holdWalker, false);

  // Recuperar = 4, Liberar = 2
  const eng4 = createFrameAutomation({
    target: { monsters: [], luring: { frontEnabled: true, frontRegroupMargin: 4, frontRegroupSteps: 2 } },
  });
  assert.equal(eng4.tick(snapshot(1, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(13) }] }), 0).pokemonFollow.holdWalker, false);
  const stop4 = eng4.tick(snapshot(2, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(14) }] }), 100);
  assert.equal(stop4.pokemonFollow.status, 'regroup');
  assert.equal(stop4.pokemonFollow.holdWalker, true);
  const hold4 = eng4.tick(snapshot(3, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(13) }] }), 200);
  assert.equal(hold4.pokemonFollow.status, 'holding-front');
  assert.equal(hold4.pokemonFollow.holdWalker, true);
  const rel4 = eng4.tick(snapshot(4, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(12) }] }), 300);
  assert.equal(rel4.pokemonFollow.status, 'in-range');
  assert.equal(rel4.pokemonFollow.holdWalker, false);

  // Recuperar = 2, Liberar = 1
  const eng2 = createFrameAutomation({
    target: { monsters: [], luring: { frontEnabled: true, frontRegroupMargin: 2, frontRegroupSteps: 1 } },
  });
  assert.equal(eng2.tick(snapshot(1, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(11) }] }), 0).pokemonFollow.holdWalker, false);
  assert.equal(eng2.tick(snapshot(2, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(12) }] }), 100).pokemonFollow.holdWalker, true);
  assert.equal(eng2.tick(snapshot(3, { creatures: [{ id: 8, hp: 80, type: 3, ownPokemon: true, name: 'Pet', pos: pos(11) }] }), 200).pokemonFollow.holdWalker, false);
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

test('Deixar Shiny ON (2) protege Shiny pelo nome (telemetria chain) quando finishIgnoreShiny=false e libera quando true', () => {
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
  assert.notEqual(f2.phase, 'walker', 'com Shiny vivo nos 2 restantes e finishIgnoreShiny=false, deve continuar lutando');
  assert.equal(f2.pauseWalker, true);
  assert.equal(f2.orders.some(o => o.name === 'potion' && o.parameter === 'c'), true);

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
