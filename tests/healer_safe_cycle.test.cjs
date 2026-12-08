'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createFrameAutomation } = require('../reconstruction/engines/frame-automation.cjs');
const { createAutomation, createRecorder } = require('../reconstruction/automation.cjs');
const { EngineRuntime } = require('../reconstruction/engine-runtime.cjs');
const { openChainAdapter } = require('../reconstruction/telemetry/chain-adapter.cjs');
const { validateConfig } = require('../reconstruction/settings.cjs');
const schema = require('../reconstruction/app/ui/schema.js');
const legacySchema = require('../readable/shared/schema.js');
const model = require('../reconstruction/app/ui/healer-model.js');

const pos = (x, y = 10) => ({ x, y, z: 7 });
const hunter = { id: 8, name: 'Dugtrio', pos: pos(10), healthPercent: 90, type: 3, ownPokemon: true };
const healer = { ...hunter, id: 9, name: 'Blastoise' };
const wild = { id: 11, name: 'Magnemite', pos: pos(11), healthPercent: 100, type: 1, canAttack: true };
const config = (revive = false) => ({
  healer: { healHpPercent: 45, healPokemonName: 'Blastoise', returnPokemonName: 'Dugtrio',
    healPokemonHotkey: 'F7', returnPokemonHotkey: 'F9', healMoveSlot: 5, healResolveMs: 3000 },
  hoenn: { minWildsToEngage: 5, perfectLure: true },
  target: {
    monsters: [{ name: 'Outra espécie', minCount: 5, range: 5 }],
    combo: { enabled: true, sequenceText: 'm2', bestTileEnabled: false, perfectingLureEnabled: true },
    autoRevive: { enabled: revive, hotkey: 'F8', interval: 1500 },
  },
});
function snapshot(seq, hp, own = hunter, threats = []) {
  return { online: true, telemetry: { seq, tick: seq, player: { id: 1, pos: pos(10) }, position: pos(10), playerId: 1,
    nativeVerified: true, pulseVersion: 3, healthPercent: hp, ownPokemon: own, pokemonName: own?.name,
    creaturesAvailable: true, creatures: [...threats] } };
}
const create = (settings = config()) => createFrameAutomation(settings, ['walker', 'target', 'healer']);
const context = { walkerActive: true, canSwitchPokemon: false };
const orders = result => result.orders.map(({ name, parameter }) => [name, parameter]);

test('Healer fills the clearing phase with combat even for an unlisted wild below the lure minimum', () => {
  const engine = create();
  const clearing = engine.tick(snapshot(10, 40, hunter, [wild]), 0, context);
  assert.equal(clearing.phase, 'healer-clearing');
  assert.equal(clearing.pauseWalker, true);
  assert.equal(clearing.wildCount, 1);
  assert.ok(clearing.orders.some(order => order.name === 'attack'));
  assert.ok(!orders(clearing).some(([, value]) => value === 'F7'));
  const same = engine.tick(snapshot(10, 40, hunter, [wild]), 200, context);
  assert.equal(same.pauseWalker, true);
  assert.ok(!same.orders.some(order => order.name === 'attack' || order.parameter === 'F7'));
  const dead = engine.tick(snapshot(11, 40, hunter, [{ ...wild, healthPercent: 0 }]), 5000, context);
  assert.equal(dead.healerPhase, 'swap-to-healer');
  assert.deepEqual(orders(dead), [['potion', 'F7']]);
});

test('Healer confirms both swaps and performs the two Revives and heal in order on timers', () => {
  const engine = create();
  const ticks = [
    [1, 0, hunter, 'swap-to-healer', [['potion', 'F7']]],
    [1, 4500, hunter, 'cast-heal', []],
    [2, 5000, healer, 'cast-heal', [['talk', 'm5']]],
    [2, 7999, healer, 'revive-healer', []],
    [2, 8000, healer, 'revive-healer', [['potion', 'F8']]],
    [2, 9000, healer, 'swap-to-hunter', [['potion', 'F9']]],
    [2, 9100, healer, 'revive-hunter', []],
    [3, 10000, hunter, 'revive-hunter', [['potion', 'F8']]],
  ];
  for (const [seq, at, own, stage, expected] of ticks) {
    const result = engine.tick(snapshot(seq, 40, own), at, context);
    assert.equal(result.phase, 'healer');
    assert.equal(result.healerPhase, stage);
    assert.equal(result.allowMovement, false);
    assert.deepEqual(orders(result), expected);
  }
  const finished = engine.tick(snapshot(3, 40), 11000, context);
  assert.equal(finished.phase, 'healer-finished');
  assert.equal(finished.allowMovement, true);
  assert.deepEqual(orders(engine.tick(snapshot(3, 40), 11500, context)), []);
  assert.deepEqual(orders(engine.tick(snapshot(4, 40), 15000, context)), [['potion', 'F7']]);
});

test('Healer suppresses Emergency Revive during a swap even when the new sample shows zero summon HP', () => {
  const engine = create(config(true));
  assert.deepEqual(orders(engine.tick(snapshot(1, 40), 0, context)), [['potion', 'F7']]);
  const switching = engine.tick(snapshot(2, 40, { ...hunter, healthPercent: 0 }), 5000, context);
  assert.equal(switching.phase, 'healer');
  assert.deepEqual(orders(switching), []);
  const observed = engine.tick(snapshot(3, 40, healer), 10000, context);
  assert.deepEqual(orders(observed), [['talk', 'm5']]);
});

test('Healer recovers the hunter before fighting newly observed threats during a swap', () => {
  const engine = create();
  engine.tick(snapshot(1, 40), 0, context);
  const recovery = engine.tick(snapshot(2, 40, healer, [wild]), 5000, context);
  assert.equal(recovery.healerPhase, 'recover-hunter');
  assert.deepEqual(orders(recovery), [['potion', 'F9']]);
  const clearing = engine.tick(snapshot(3, 40, hunter, [wild]), 10000, context);
  assert.equal(clearing.phase, 'healer-clearing');
  assert.ok(clearing.orders.some(order => order.name === 'attack'));
  engine.interrupt();
  assert.equal(engine.state.healer.phase, 'idle');
});

test('Healer cannot swap while the Dig lock is outstanding, even on a new zero-threat sample', () => {
  const settings = config();
  settings.target.monsters = ['*'];
  settings.hoenn = {};
  Object.assign(settings.target.combo, { sequenceText: 'm5', skillLockMoves: 'm5', skillLockMs: 3000,
    perfectingLureEnabled: false, lureDelay: 0 });
  const engine = create(settings);
  assert.ok(orders(engine.tick(snapshot(1, 100, hunter, [wild]), 0, context)).some(([, cmd]) => cmd === 'm5'));
  engine.recordComboDispatched(100, 'talk', 'm5');
  const waiting = engine.tick(snapshot(2, 40), 1500, context);
  assert.equal(waiting.phase, 'healer-clearing');
  assert.deepEqual(orders(waiting), []);
  assert.deepEqual(orders(engine.tick(snapshot(2, 40), 3100, context)), [['potion', 'F7']]);
});

test('Healer exits when swaps cannot be confirmed and rejects commands without advancing the heal', () => {
  const engine = create();
  engine.tick(snapshot(1, 40), 0, context);
  engine.rejectHealerCommand();
  const pending = engine.tick(snapshot(1, 40), 200, context);
  assert.equal(pending.healerPhase, 'recover-hunter');
  assert.deepEqual(orders(pending), []);
  const recovered = engine.tick(snapshot(2, 40), 5000, context);
  assert.equal(recovered.phase, 'healer-aborted');
  assert.deepEqual(orders(recovered), []);
  assert.equal(recovered.allowMovement, true);
  assert.deepEqual(orders(engine.tick(snapshot(3, 40), 10000, context)), []);
});

test('The healing delay is measured from actual command delivery', () => {
  const engine = create();
  engine.tick(snapshot(1, 40), 0, context);
  const cast = engine.tick(snapshot(2, 40, healer), 5000, context);
  assert.deepEqual(orders(cast), [['talk', 'm5']]);
  engine.recordHealerDispatch('cast-heal', 5300);
  assert.deepEqual(orders(engine.tick(snapshot(2, 40, healer), 8000, context)), []);
  assert.deepEqual(orders(engine.tick(snapshot(2, 40, healer), 8300, context)), [['potion', 'F8']]);
});

test('Healer disabled leaves the lure minimum in control and does not swap', () => {
  const settings = config();
  settings.target.monsters = [{ name: '*', range: 7, minCount: 5 }];
  const engine = createFrameAutomation(settings, ['walker', 'target']);
  const result = engine.tick(snapshot(1, 40, hunter, [wild]), 0, context);
  assert.equal(result.phase, 'luring');
  assert.equal(result.allowMovement, true);
  assert.deepEqual(orders(result), []);
});

test('Healer detected options use the observed roster and slotless active Pokémon without changing manual config', () => {
  const ready = { online: true, ageMs: 0, telemetry: { nativeVerified: true, pulseVersion: 3, mode: 'chain',
    roster: [{ slot: 2, name: 'Blastoise' }, { slot: 1, name: 'Dugtrio' }], ownPokemon: hunter } };
  const manual = { healPokemonName: 'Manual', returnPokemonName: 'Dugtrio' };
  assert.deepEqual(model.detectedNames(ready), ['Dugtrio', 'Blastoise']);
  assert.equal(model.cycleNames(model.detectedNames(ready), manual.healPokemonName, 1), 'Dugtrio');
  assert.deepEqual(model.detectedNames({ ...ready, telemetry: { ...ready.telemetry, roster: [] } }), ['Dugtrio']);
  assert.equal(model.cycleNames(model.detectedNames({ ...ready, online: false }), manual.healPokemonName, 1), null);
  assert.deepEqual(manual, { healPokemonName: 'Manual', returnPokemonName: 'Dugtrio' });
});

test('Healer saves new settings, accepts profiles with no new fields and preserves old Dig locks', () => {
  const settings = schema.createConfig();
  const legacy = validateConfig(legacySchema.createConfig());
  assert.equal(legacy.healer.healPokemonHotkey, undefined);
  Object.assign(settings.healer, config().healer);
  Object.assign(settings.target.combo, { skillLockMoves: 'm5', skillLockMs: 3000 });
  const saved = validateConfig(settings);
  assert.deepEqual(validateConfig(JSON.parse(JSON.stringify(saved))), saved);
  assert.equal(saved.healer.healPokemonHotkey, 'F7');
  assert.equal(saved.healer.healResolveMs, 3000);
  assert.equal(saved.target.combo.skillLockMoves, 'm5');
  assert.throws(()=>validateConfig({ ...settings, healer: { ...settings.healer, healPokemonHotkey: 'F9' } }), /diferentes/u);
});

test('Legacy runtime uses the same clearing and switch guards when the complete sequence is configured', () => {
  const engine = createAutomation(config(), { now: state => state.telemetry.tick * 5000 });
  const recorder = createRecorder();
  const clearing = engine.tick(snapshot(1, 40, hunter, [wild]), recorder);
  assert.equal(clearing.status, 'healer-clearing');
  assert.ok(clearing.emitted.some(([name]) => name === 'attack'));
  assert.equal(engine.tick(snapshot(2, 40), createRecorder()).reason, 'swap-to-healer');
  assert.deepEqual(engine.tick(snapshot(3, 40, healer), createRecorder()).emitted, [['talk', 'm5']]);
});

test('Healer completes a whole verified cycle fast on 250 ms ticks (default 1500 ms heal, 450 ms settle)', () => {
  /* Config SEM healResolveMs explicito: exercita o padrao 1500 ms do motor.
   * REVIVE_SETTLE_MS e' 450 ms. Ticks a cada 250 ms; a healer e' confirmada
   * pelo `seq` 500 ms depois do disparo da troca. Prova que o ciclo inteiro
   * (troca -> cura -> resolve -> destroca -> volta) fecha em < 4000 ms. */
  const settings = config();
  delete settings.healer.healResolveMs;
  const engine = create(settings);
  const ticks = [
    [1, 0, hunter],        // idle -> clearing -> swap-to-healer (F7)
    [1, 250, hunter],      // aguarda confirmacao pelo seq
    [2, 500, healer],      // seq confirma healer -> cast-heal (m5); resolve vence 2000
    [2, 2000, healer],     // revive-healer (F8); settle vence 2450
    [2, 2500, healer],     // swap-to-hunter (F9)
    [2, 2750, healer],     // aguarda seq confirmar o principal
    [3, 3000, hunter],     // seq confirma principal -> revive-hunter (F8); settle vence 3450
  ];
  const emitted = [];
  for (const [seq, at, own] of ticks) {
    const result = engine.tick(snapshot(seq, 40, own), at, context);
    assert.equal(result.phase, 'healer');
    emitted.push(...orders(result));
  }
  const finished = engine.tick(snapshot(3, 40, hunter), 3450, context);
  assert.equal(finished.phase, 'healer-finished', 'ciclo concluido em 3450 ms (< 4000 ms)');
  assert.equal(finished.allowMovement, true);
  assert.deepEqual(emitted, [['potion', 'F7'], ['talk', 'm5'], ['potion', 'F8'], ['potion', 'F9'], ['potion', 'F8']]);
  assert.deepEqual(orders(finished), []);
});

test('The chain runtime sends configured switch and Revive keys through its existing sink', async t => {
  let publish;
  let now = 10000;
  const calls = [];
  const provider = { start(callback) { publish = callback; }, stop() {} };
  const sink = {
    releaseWalk: () => true,
    potion(key) { calls.push(['key', key]); return { accepted: true }; },
    talk(text) { calls.push(['talk', text]); return { accepted: true }; },
  };
  const runtime = new EngineRuntime({ automatic: false, now: () => now,
    openAdapter: args => openChainAdapter({ ...args, provider, sink, now: () => now }) });
  t.after(() => runtime.close());
  const settings = config();
  settings.telemetry = { mode: 'chain', intervalMs: 5000 };
  const started = await runtime.setModules('all', true, 77, settings);
  assert.deepEqual(started.modules, ['target', 'walker', 'healer']);
  function sample(seq, pokemon) {
    publish({ seq, sampledAtMs: now, player: { id: 1, pos: pos(10), hp: 40 },
      ownPokemon: pokemon, creaturesAvailable: true, creatures: [] });
  }
  sample(1, hunter);
  await runtime.tick();
  now = 15000;
  sample(2, healer);
  await runtime.tick();
  now = 18000;
  await runtime.tick();
  now = 19000;
  await runtime.tick();
  now = 20000;
  sample(3, hunter);
  await runtime.tick();
  now = 21000;
  await runtime.tick();
  assert.deepEqual(calls, [['key', 'F7'], ['talk', '#s m5'], ['key', 'F8'], ['key', 'F9'], ['key', 'F8']]);
  assert.equal(runtime.state.status, 'healer-finished');
});


test('Healer em healer-clearing com HP ja recuperado encerra LIMPO sem reentrar na limpeza', () => {
  /* Bug medido no log real (`01:47:41..01:47:56`): com o HP do treinador ja'
   * em 100%, o ciclo voltava para `healer-clearing` indefinidamente. Aqui o
   * ciclo fica preso em `healer-clearing` por causa de um selvagem, mas a
   * amostra seguinte ja' chega com HP 100 e o cacador ativo: o ciclo deve
   * FECHAR limpo, sem mandar F7 nem ficar limpando. */
  const engine = create();
  const clearing = engine.tick(snapshot(1, 40, hunter, [wild]), 0, context);
  assert.equal(clearing.phase, 'healer-clearing');
  assert.deepEqual(orders(clearing).filter(([, value]) => value === 'F7'), []);
  const full = engine.tick(snapshot(2, 100, hunter, [wild]), 500, context);
  assert.equal(full.phase, 'healer-finished', 'HP 100 + cacador ativo encerra limpo: ' + JSON.stringify(full));
  assert.deepEqual(orders(full), []);
  /* Nao reentra: proximos ticks com HP cheio nao reabrem a limpeza. */
  const after = engine.tick(snapshot(3, 100, hunter, [wild]), 1500, context);
  assert.notEqual(after.phase, 'healer-clearing');
});

test('Healer em recover-hunter com HP recuperado finaliza limpo em vez de reabrir a limpeza', () => {
  /* Entra em cura (HP 40), troca para o healer, e quando o cacador volta o HP
   * do treinador ja' esta' em 100. O ciclo NAO pode voltar para
   * `healer-clearing` so' porque existe selvagem na tela. */
  const engine = create();
  engine.tick(snapshot(1, 40, hunter), 0, context);
  const recover = engine.tick(snapshot(2, 40, healer, [wild]), 5000, context);
  assert.equal(recover.healerPhase, 'recover-hunter');
  const back = engine.tick(snapshot(3, 100, hunter, [wild]), 10000, context);
  assert.equal(back.phase, 'healer-finished', 'cacador de volta + HP 100 finaliza limpo: ' + JSON.stringify(back));
  assert.deepEqual(orders(back), []);
});