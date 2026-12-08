const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Controller } = require('../reconstruction/controller.cjs');

function fixture(ports) {
  const state = { activeProfile: 'Default', profiles: [{ name: 'Default', config: { walker: {} } }] };
  const store = {
    snapshot: () => structuredClone(state),
    async save(name, config) {
      const existing = state.profiles.find(profile => profile.name === name);
      if (existing) existing.config = structuredClone(config);
      else state.profiles.push({ name, config: structuredClone(config) });
      state.activeProfile = name;
    },
    async select(name) {
      if (!state.profiles.some(profile => profile.name === name)) throw Error('Missing profile');
      state.activeProfile = name;
    },
    async remove(name) {
      if (state.profiles.length < 2) throw Error('Last profile');
      state.profiles = state.profiles.filter(profile => profile.name !== name);
      state.activeProfile = state.profiles[0].name;
    },
  };
  return new Controller(store, ports);
}

test('bootstrap exposes offline state, not fabricated clients or running engines', async () => {
  const controller = fixture();
  const result = await controller.invoke('pka:bootstrap');
  assert.deepEqual(result.sessions, []);
  assert.deepEqual(result.runtime.modules, []);
  assert.equal(result.runtime.paused, true);
  assert.equal(result.settings.context, 1);
  assert.equal(result.settings.activeProfile, 'Default');
  result.settings.profiles[0].name = 'changed';
  assert.equal(controller.settings().profiles[0].name, 'Default');
});
test('a live flag alone never reports an engine as running', async () => {
  const controller = fixture({ allowLiveRuntime: true });
  await assert.rejects(controller.invoke('pka:runtime', 'target', true, 10, {}, 1), /Motor nativo/);
  assert.deepEqual(controller.snapshot().runtime.modules, []);
});
test('controller covers all recovered pka invocation channels', () => {
  const contracts = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../ipc_contracts.json')));
  const expected = contracts.apis.filter(api => api.namespace === 'pka')
    .flatMap(api => api.channels.filter(channel => channel.operation === 'invoke').map(channel => channel.channel));
  assert.deepEqual(fixture().channels().sort(), [...new Set(expected)].sort());
});
test('recovered channels delegate to their injected ports', async () => {
  const calls = [];
  const controller = fixture({
    showLook: (look, pinned) => { calls.push(['showLook', look, pinned]); return { shown: true }; },
    walkerProfiles: () => [{ id: 'wk_A.lua', name: 'A' }],
    loadWalkerProfile: (id, config) => ({ config, warnings: [], id }),
    shortcuts: tools => ({ registered: true, tools }),
    saveRoute: (id, waypoints) => { calls.push(['saveRoute', id, waypoints]); return true; },
  });
  assert.deepEqual(await controller.invoke('pka:showLook', { id: 5 }, true), { shown: true });
  assert.deepEqual(calls[0], ['showLook', { id: 5 }, true]);
  assert.deepEqual(await controller.invoke('pka:walkerProfiles', 1), [{ id: 'wk_A.lua', name: 'A' }]);
  assert.deepEqual((await controller.invoke('pka:loadWalkerProfile', 'wk_A.lua', { walker: {} }, 1)).id, 'wk_A.lua');
  assert.equal((await controller.invoke('pka:shortcuts', { menuHotkey: 'F1' }, 1)).registered, true);
  await controller.invoke('pka:autosave', 'Default', { walker: { luaProfile: 'wk_A.lua', luaRevision: '', waypoints: [] } }, 1);
  assert.deepEqual(calls[1][0], 'saveRoute');
  assert.equal(calls[1][1], 'wk_A.lua');
  assert.equal(calls[1][2].walker.luaProfile, 'wk_A.lua');
});
test('save changes context and emits complete settings', async () => {
  const controller = fixture();
  let event;
  controller.on('settings', settings => { event = settings; });
  const result = await controller.invoke('pka:save', 'Hunt', { walker: {} }, 1);
  assert.equal(result.activeProfile, 'Hunt');
  assert.equal(result.context, 2);
  assert.deepEqual(event, result);
  await assert.rejects(controller.invoke('pka:select', 'Default', 1), /desatualizado/);
  assert.equal((await controller.invoke('pka:select', 'Default', 2)).context, 3);
});
test('autosave preserves current context and rejects wrong active profile', async () => {
  const controller = fixture();
  const result = await controller.invoke('pka:autosave', 'Default', { walker: { luaProfile: 'route' } }, 1);
  assert.equal(result.luaProfile, 'route');
  assert.equal(controller.settings().context, 1);
  await assert.rejects(controller.invoke('pka:autosave', 'Other', {}, 1), /Perfil ativo mudou/);
});
test('autosave reports a route conflict after saving the profile and keeps its prior revision', async () => {
  const controller = fixture({ saveRoute: async () => { throw Error('Rota editada externamente.'); } });
  const draft = { target: { ignoredCreaturesText: 'alteração local' }, walker: { luaProfile: 'wk_A.lua', luaRevision: 'anterior' } };
  const saved = await controller.invoke('pka:autosave', 'Default', draft, 1);
  assert.deepEqual(saved, { luaProfile: 'wk_A.lua', luaRevision: 'anterior', routeError: 'Rota editada externamente.' });
  assert.deepEqual(controller.settings().profiles[0].config, draft);
});

test('autosave persists the revision returned by the route store', async () => {
  const controller = fixture({ saveRoute: async () => ({ revision: 'gravada' }) });
  const draft = { walker: { luaProfile: 'wk_A.lua', luaRevision: 'anterior' } };
  const saved = await controller.invoke('pka:autosave', 'Default', draft, 1);
  assert.deepEqual(saved, { luaProfile: 'wk_A.lua', luaRevision: 'gravada' });
  assert.equal(controller.settings().profiles[0].config.walker.luaRevision, 'gravada');
  assert.equal(draft.walker.luaRevision, 'anterior');
});
test('queued writes prevent stale concurrent changes and recover after failures', async () => {
  const controller = fixture();
  const operations = await Promise.allSettled([
    controller.invoke('pka:save', 'First', {}, 1), controller.invoke('pka:save', 'Second', {}, 1),
  ]);
  assert.deepEqual(operations.map(operation => operation.status), ['fulfilled', 'rejected']);
  assert.equal((await controller.invoke('pka:bootstrap')).settings.activeProfile, 'First');
});
test('native commands and enabling modules explicitly fail; stopping succeeds', async () => {
  const controller = fixture();
  for (const channel of ['command', 'mapInfo', 'mapRegion', 'openMap', 'resetMap', 'showLook',
    'gmLearning', 'loadWalkerProfile', 'performance']) {
    await assert.rejects(controller.invoke('pka:' + channel), /Motor nativo ainda nao reconstruido/);
  }
  await assert.rejects(controller.invoke('pka:runtime', 'target', true, 1, {}, 1), /Motor nativo/);
  await assert.rejects(controller.invoke('pka:monitor', true, 1, {}, 1), /Motor nativo/);
  assert.deepEqual((await controller.invoke('pka:runtime', 'all', false, null, null, 1)).runtime.modules, []);
  assert.equal((await controller.invoke('pka:monitor', false, null, null, 1)).monitor.enabled, false);
});
test('import/export and clipboard use injected ports, cancellation changes nothing', async () => {
  const controller = fixture({ importProfile: async () => false, exportProfile: async config => config, copyText: text => text });
  assert.equal(await controller.invoke('pka:import', {}, 1), false);
  assert.equal(controller.settings().activeProfile, 'Default');
  assert.deepEqual(await controller.invoke('pka:export', { value: 1 }, 1), { value: 1 });
  assert.equal(await controller.invoke('pka:copyText', 'text'), 'text');
});
function pauseFixture({ modules = [], sessions = [] } = {}) {
  const calls = [];
  const state = { modules: [...modules], paused: modules.length === 0, pid: 42 };
  const runtime = {
    calls,
    get sessions() { return sessions; },
    get state() {
      return { modules: [...state.modules], paused: state.paused, pid: state.pid, phase: 'Pausado', phases: {} };
    },
    async togglePause() {
      calls.push(['togglePause']);
      state.paused = !state.paused;
      return this.state;
    },
    cancelReaderRestore() { calls.push(['cancelReaderRestore']); },
    async setModules(module, enabled, pid, config) {
      calls.push(['setModules', module, enabled, pid, config]);
      if (module === 'hunt' && enabled) {
        state.modules = ['target', 'walker'];
        state.paused = false;
      }
      return this.state;
    },
  };
  const profile = { config: { walker: {}, target: {} } };
  const store = {
    snapshot: () => structuredClone({ activeProfile: 'Default', profiles: [{ name: 'Default', config: profile.config }] }),
    async save() {},
    async select() {},
    async remove() {},
  };
  return { controller: new Controller(store, { runtime }), runtime, calls, state };
}

test('pause hotkey cold-starts Cavebot+Combate when every module is off', async () => {
  const online = { pid: 42, online: true, stale: false, authExpired: false, error: null };
  const { controller, calls, state } = pauseFixture({ sessions: [online] });
  const result = await controller.invoke('pka:pause');

  // Must start through the joint hunt group, not `all` (which also enables the healer).
  const start = calls.find(call => call[0] === 'setModules');
  assert.ok(start, 'cold start must request modules');
  assert.equal(start[1], 'hunt', 'must request the hunt group, never all');
  assert.equal(start[2], true);
  assert.equal(start[3], 42, 'must start on the connected session PID');
  assert.equal(calls.filter(call => call[0] === 'setModules').length, 1, 'single joint start, no per-module calls');
  assert.deepEqual(state.modules, ['target', 'walker']);
  assert.equal(state.modules.includes('healer'), false, 'cold start must not enable the healer');
  assert.equal(result.runtime.paused, false);
});

test('pause hotkey toggles an already running runtime instead of cold-starting', async () => {
  const online = { pid: 42, online: true, stale: false, authExpired: false, error: null };
  const { controller, calls } = pauseFixture({ modules: ['target', 'walker'], sessions: [online] });
  await controller.invoke('pka:pause');
  assert.deepEqual(calls, [['togglePause']]);
});

test('pause hotkey refuses cold start without a live session or an active profile', async () => {
  const empty = pauseFixture({ sessions: [] });
  await assert.rejects(empty.controller.invoke('pka:pause'), /Entre no jogo com uma sessão conectada/);
  assert.equal(empty.calls.filter(call => call[0] === 'setModules').length, 0);

  const online = { pid: 42, online: true, stale: false, authExpired: false, error: null };
  const store = {
    snapshot: () => ({ activeProfile: 'Missing', profiles: [] }),
    async save() {}, async select() {}, async remove() {},
  };
  const runtime = pauseFixture({ sessions: [online] }).runtime;
  const controller = new Controller(store, { runtime });
  await assert.rejects(controller.invoke('pka:pause'), /Selecione um perfil/);
  assert.equal(runtime.calls.filter(call => call[0] === 'setModules').length, 0);
});

test('pause hotkey cold start fails loudly when the runtime starts only part of the group', async () => {
  const online = { pid: 42, online: true, stale: false, authExpired: false, error: null };
  const { controller, runtime } = pauseFixture({ sessions: [online] });
  runtime.setModules = async (...args) => {
    runtime.calls.push(['setModules', ...args.slice(1)]);
    return { modules: ['walker'], paused: false, pid: 42 };
  };
  await assert.rejects(controller.invoke('pka:pause'), /Cavebot e Combate indisponíveis/);
});

test('unknown channels and stale scoped operations are rejected', async () => {
  const controller = fixture();
  for (const channel of ['other:bootstrap', 'pka:constructor', 'pka:__proto__', null]) {
    await assert.rejects(controller.invoke(channel), /Canal IPC/);
  }
  await assert.rejects(controller.invoke('pka:shortcuts', {}, 0), /desatualizado/);
});
