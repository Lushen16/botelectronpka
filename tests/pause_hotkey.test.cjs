'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { normalizeAccelerator, createShortcutManager } = require('../reconstruction/app/shortcuts.cjs');
const { EngineRuntime } = require('../reconstruction/engine-runtime.cjs');
const { openChainAdapter } = require('../reconstruction/telemetry/chain-adapter.cjs');

test('normalizeAccelerator converts aliases, punctuation and function/numpad keys', () => {
  assert.equal(normalizeAccelerator('='), '=');
  assert.equal(normalizeAccelerator('equal'), '=');
  assert.equal(normalizeAccelerator('EQUALS'), '=');
  assert.equal(normalizeAccelerator('home'), 'Home');
  assert.equal(normalizeAccelerator('insert'), 'Insert');
  assert.equal(normalizeAccelerator('ins'), 'Insert');
  assert.equal(normalizeAccelerator('f9'), 'F9');
  assert.equal(normalizeAccelerator('ctrl+p'), 'Control+P');
  assert.equal(normalizeAccelerator('Ctrl++'), 'Control+Plus');
  assert.equal(normalizeAccelerator('Ctrl+='), 'Control+=');
  assert.equal(normalizeAccelerator('+'), 'Plus');
  assert.equal(normalizeAccelerator('numpad5'), 'num5');
  assert.equal(normalizeAccelerator(''), '');
  assert.equal(normalizeAccelerator('   '), '');
  assert.equal(normalizeAccelerator(null), '');
  assert.equal(normalizeAccelerator(123), '');
});

test('createShortcutManager prioritizes pause, blocks re-entrant repeat and reports failures', async () => {
  const registered = new Map();
  let unregisteredCount = 0;
  let menuCalls = 0;
  let pauseCalls = 0;
  let releasePause;

  const manager = createShortcutManager({
    globalShortcut: {
      unregisterAll() {
        unregisteredCount += 1;
        registered.clear();
      },
      register(key, fn) {
        if (key === 'BadKey') return false;
        if (key === 'ThrowKey') throw Error('invalid accelerator');
        registered.set(key, fn);
        return true;
      },
    },
    onMenu: () => { menuCalls += 1; },
    onPause: () => {
      pauseCalls += 1;
      return new Promise(resolve => { releasePause = resolve; });
    },
  });

  const first = manager.register({ menuHotkey: 'ins', pauseHotkey: '=' });
  assert.equal(unregisteredCount, 1);
  assert.deepEqual(first, { registered: true, menu: true, pause: true, menuKey: 'Insert', pauseKey: '=' });
  assert.ok(registered.has('='));
  assert.ok(registered.has('Insert'));

  // Key-repeat firing twice while pause is pending must invoke onPause only once.
  registered.get('=')();
  registered.get('=')();
  await Promise.resolve();
  assert.equal(pauseCalls, 1);

  releasePause();
  await new Promise(resolve => setImmediate(resolve));

  registered.get('=')();
  await Promise.resolve();
  assert.equal(pauseCalls, 2);
  releasePause();
  await new Promise(resolve => setImmediate(resolve));

  registered.get('Insert')();
  assert.equal(menuCalls, 1);

  // Shared key goes to Pause only.
  const dup = manager.register({ menuHotkey: 'f9', pauseHotkey: 'f9' });
  assert.deepEqual(dup, { registered: true, menu: false, pause: true, menuKey: 'F9', pauseKey: 'F9' });
  registered.get('F9')();
  await Promise.resolve();
  assert.equal(pauseCalls, 3);
  assert.equal(menuCalls, 1);
  releasePause();
  await new Promise(resolve => setImmediate(resolve));

  const bad = manager.register({ menuHotkey: 'Insert', pauseHotkey: 'BadKey' });
  assert.equal(bad.pause, false);
  assert.equal(bad.menu, true);

  const thrown = manager.register({ menuHotkey: '', pauseHotkey: 'ThrowKey' });
  assert.equal(thrown.pause, false);
  assert.equal(thrown.registered, false);
});

function createChainRuntimeFixture({ stallWalk = false } = {}) {
  let currentNow = 10000;
  let onFrame = null;
  let releaseWalkCommand = null;
  const releaseWalkCalls = [];
  const sentCommands = [];

  const provider = {
    start(cb) { onFrame = cb; },
    stop() {},
    isRunning() { return true; },
  };
  const sink = {
    async stepAsync(dir) {
      sentCommands.push(['walk', dir]);
      if (stallWalk) {
        return new Promise(resolve => {
          releaseWalkCommand = () => resolve({ accepted: true, heldDirection: dir });
        });
      }
      return { accepted: true, heldDirection: dir };
    },
    potion(hotkey) {
      sentCommands.push(['potion', hotkey]);
      return { accepted: true };
    },
    releaseWalk() {
      releaseWalkCalls.push(currentNow);
      return true;
    },
  };
  const runtime = new EngineRuntime({
    automatic: false,
    now: () => currentNow,
    mapProvider: () => ({ tile: () => ({ seen: true, walkable: true, speed: 10, flags: 0 }) }),
    openAdapter: opts => openChainAdapter({ ...opts, provider, sink, now: () => currentNow }),
  });

  const config = {
    telemetry: { mode: 'chain', intervalMs: 5000 },
    walker: {
      loop: true,
      stepIntervalMs: 400,
      continuousInput: true,
      waypoints: [
        { action: 'walk', pos: { x: 105, y: 100, z: 7 } },
        { action: 'walk', pos: { x: 110, y: 100, z: 7 } },
      ],
    },
    target: {
      monsters: [{ name: '*', range: 7, priority: 1, minCount: 1, creatureType: 1, movement: 'stand' }],
      maxDistance: 8,
      combo: { enabled: true, sequenceText: 'm1,m2', stepDelay: 300, lureDelay: 0 },
      autoRevive: { enabled: true, hotkey: 'F9', interval: 1500 },
    },
  };

  return {
    runtime,
    config,
    releaseWalkCalls,
    sentCommands,
    setNow(value) { currentNow = value; },
    releaseWalkInFlight() { releaseWalkCommand?.(); releaseWalkCommand = null; },
    publish(seq, sampledAtMs, creatures = []) {
      onFrame({
        seq,
        sampledAtMs,
        playerId: 1,
        player: { id: 1, name: 'Hero', hp: 100, pos: { x: 100, y: 100, z: 7 } },
        pokemonName: 'Pet',
        ownPokemon: { name: 'Pet', healthPercent: 100, pos: { x: 101, y: 100, z: 7 } },
        creaturesAvailable: true,
        creatures: [
          { id: 8, name: 'Pet', type: 3, ownPokemon: true, healthPercent: 100, pos: { x: 101, y: 100, z: 7 } },
          ...creatures,
        ],
      });
    },
  };
}

test('EngineRuntime.pause stops immediately during inFlight, preserves lastSeq via interrupt, and retains pause across setModules(false)', async t => {
  const fx = createChainRuntimeFixture({ stallWalk: true });
  t.after(() => fx.runtime.close());

  await fx.runtime.setModules('walker', true, 77, fx.config);
  await fx.runtime.setModules('target', true, 77, fx.config);
  assert.deepEqual(fx.runtime.state.modules, ['walker', 'target']);
  assert.equal(fx.runtime.state.paused, false);
  assert.deepEqual(fx.runtime.state.pausedModules, []);

  // Frame with no enemies: dispatches in-flight walk and stays inside command promise.
  fx.releaseWalkCalls.length = 0;
  fx.publish(1, 10000);
  const changes = [];
  fx.runtime.on('change', st => changes.push(st));

  const tickPromise = fx.runtime.tick();
  for (let i = 0; i < 5 && !fx.sentCommands.length; i += 1) await Promise.resolve();
  assert.equal(fx.sentCommands[0]?.[0], 'walk', 'walk step must be in-flight');
  assert.equal(fx.releaseWalkCalls.length, 0);

  // Trigger pause while inFlight is still blocked.
  const pausePromise = fx.runtime.pause();
  try {
    assert.ok(changes.length >= 1, 'pause emits change synchronously before inFlight settles');
    const syncState = changes[0];
    assert.equal(syncState.paused, true);
    assert.deepEqual(syncState.pausedModules, ['walker', 'target']);
    assert.deepEqual(syncState.phases, {});
    assert.equal(fx.releaseWalkCalls.length, 1, 'releaseWalk executes immediately while walk is inFlight');
  } finally {
    fx.releaseWalkInFlight();
    await tickPromise;
    await pausePromise;
  }

  // Test non-inFlight pause does not double-call releaseWalk and interrupts active combat/revive timers.
  const fx2 = createChainRuntimeFixture({ stallWalk: false });
  t.after(() => fx2.runtime.close());
  await fx2.runtime.setModules('walker', true, 77, fx2.config);
  await fx2.runtime.setModules('target', true, 77, fx2.config);

  const enemy = { id: 201, name: 'Wild', type: 1, healthPercent: 100, pos: { x: 101, y: 101, z: 7 }, canAttack: true };
  fx2.publish(1, 10000, [enemy]);
  await fx2.runtime.tick();
  assert.equal(fx2.runtime.frameAutomation.state.fighting, true);
  assert.deepEqual(fx2.runtime.state.phases, {
    walker: 'Walker: aguardando combate do Target · WP 1',
    target: 'Combo em andamento',
  });

  fx2.releaseWalkCalls.length = 0;
  await fx2.runtime.pause();
  assert.equal(fx2.releaseWalkCalls.length, 1, 'non-inFlight pause calls releaseWalk only once via pauseWalker');
  assert.equal(fx2.runtime.frameAutomation.state.fighting, false, 'interrupt clears fighting');
  assert.equal(fx2.runtime.frameAutomation.state.revive, null, 'interrupt clears revive timers');
  assert.deepEqual(fx2.runtime.state.phases, {}, 'paused state hides active phases');
  assert.deepEqual(fx2.runtime.state.pausedModules, ['walker', 'target']);

  // Disabling one module while globally paused keeps the remaining module paused.
  const afterDisable = await fx2.runtime.setModules('walker', false, 77, fx2.config);
  assert.deepEqual(afterDisable.modules, ['target']);
  assert.equal(afterDisable.paused, true);
  assert.deepEqual(afterDisable.pausedModules, ['target']);

  // Enabling a module resumes cleanly without re-firing old combo on the same seq=1.
  const commandsBeforeResume = fx2.sentCommands.length;
  const afterEnable = await fx2.runtime.setModules('walker', true, 77, fx2.config);
  assert.equal(afterEnable.paused, false);
  fx2.setNow(10400);
  await fx2.runtime.tick();
  assert.equal(fx2.sentCommands.length, commandsBeforeResume, 'interrupt preserved lastSeq so seq=1 does not refire combo');
});

test('PkaUI.status distinguishes idle from paused modules', () => {
  const uiCode = fs.readFileSync(path.join(__dirname, '../reconstruction/app/ui/ui.js'), 'utf8');
  const sandbox = { window: {} };
  vm.runInNewContext(uiCode, sandbox);
  const { status } = sandbox.window.PkaUI;

  assert.deepEqual(structuredClone(status({ modules: [], paused: true })), {
    step: null,
    text: 'Parado. Inicie o Target e o Walker para caçar.',
  });
  assert.deepEqual(structuredClone(status({ modules: ['target', 'walker'], paused: true, phases: { walker: 'Walker · WP 1/5 · walk' } })), {
    step: null,
    text: 'Bot pausado. Pressione a tecla de pausa novamente para retomar.',
  });
  assert.equal(status({ modules: ['walker'], paused: false, phases: { walker: 'Walker · WP 1/5 · walk' } }).step, 'Andar');
});

test('main.cjs and app.js contracts enforce startup shortcut registration and paused UI guard', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '../reconstruction/app/main.cjs'), 'utf8');
  const appSrc = fs.readFileSync(path.join(__dirname, '../reconstruction/app/ui/app.js'), 'utf8');

  assert.match(mainSrc, /if\s*\(!smoke\s*&&\s*!audit\)\s*registerShortcuts\(startupCfg\.tools\)/u);
  assert.match(mainSrc, /controller\.on\('settings',\s*settings\s*=>\s*\{[\s\S]*?if\s*\(!smoke\s*&&\s*!audit\)\s*registerShortcuts\(activeNormalizedConfig\(\)\?\.tools\)/u);
  assert.match(appSrc, /!runtime\.modules\.length \? "idle" : runtime\.paused \? "paused" : "running"/u);
});
