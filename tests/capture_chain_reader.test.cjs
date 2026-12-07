'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const profile = require('../reconstruction/executable-profile.cjs');
const clientHotkeys = require('../reconstruction/client-hotkeys.cjs');
const { createChainProvider } = require('../reconstruction/telemetry/chain-provider.cjs');
const { openChainAdapter } = require('../reconstruction/telemetry/chain-adapter.cjs');
const { createFrameCapture } = require('../reconstruction/engines/capture-engine.cjs');
const { createFrameAutomation } = require('../reconstruction/engines/frame-automation.cjs');
const { EngineRuntime } = require('../reconstruction/engine-runtime.cjs');

const SHA_ED25 = 'ed2560a00801b26796d8d666cf46d503a0c25c56075338e9102baef0d2f9c986';
const SHA_D38D = 'd38da24c620fe4887d10a72bae69942900f7754197e7bf7f7d2a005bf645b917';
const SHA_B2D5 = 'b2d5c5eafdf1e59a39e6e4f431c51e793e35a47c4c5dda54200f9ada4cc14583';
const SHA_OLD = '473df25c1edd23e7464ad3ba9b923a603051a8b4ae8004a95c06402f678294e6';

const pos = (x, y = 200, z = 7) => ({ x, y, z });

function fakeProvider() {
  let cb = null;
  let running = true;
  return {
    start(fn) { cb = fn; running = true; },
    stop() { running = false; },
    isRunning() { return running; },
    emit(frame) { cb?.(frame); },
  };
}

const SAMPLE_OTML = [
  'actionBarSettings:',
  '  ACTION_BAR_1:',
  '    type: 3',
  '    action: 7',
  '    itemId: 3156',
  '  ACTION_BAR_2:',
  '    type: 3',
  '    action: 1',
  '    itemId: 3162',
  '  ACTION_BAR_3:',
  '    type: 3',
  '    action: 1',
  '    itemId: 3160',
  '  ACTION_BAR_5:',
  '    type: 3',
  '    action: 3',
  '    itemId: 3162',
  '  ACTION_BAR_6:',
  '    type: 3',
  '    action: 6',
  '    itemId: 15650',
  '  ACTION_BAR_8:',
  '    type: 3',
  '    action: 6',
  '    itemId: 3552',
  '  ACTION_BAR_9:',
  '    type: 3',
  '    action: 6',
  '    itemId: 48407',
  '  ACTION_BAR_14:',
  '    type: 3',
  '    action: 7',
  '    itemId: 3156',
  'hotkeysConfigSettings:',
  '  hotkeyProfile_1:',
  '    actionProfile:',
  '      ACTION_BAR_1:',
  '        keys:',
  '          chatDisabled:',
  '            primaryKey:',
  '              key: Shift+F',
  '      ACTION_BAR_2:',
  '        keys:',
  '          chatDisabled:',
  '            primaryKey:',
  '              key: F2',
  '      ACTION_BAR_3:',
  '        keys:',
  '          chatDisabled:',
  '            primaryKey:',
  '              key: F3',
  '      ACTION_BAR_5:',
  '        keys:',
  '          chatDisabled:',
  '            primaryKey:',
  '              key: F5',
  '      ACTION_BAR_6:',
  '        keys:',
  '          chatDisabled:',
  '            primaryKey:',
  '              key: B',
  '      ACTION_BAR_8:',
  '        keys:',
  '          chatDisabled:',
  '            primaryKey:',
  '              key: N',
  '      ACTION_BAR_14:',
  '        keys:',
  '          chatDisabled:',
  '            primaryKey:',
  '              key: F12',
].join('\n');

test('executable-profile expo accessors de vtables/offsets para cada build e null para desconhecidos/antigos', () => {
  assert.equal(profile.tileVtableRvaFor(SHA_ED25), '0x1fdc3b8');
  assert.equal(profile.itemVtableRvaFor(SHA_ED25), '0x1fe00c0');
  assert.equal(profile.tileVtableRvaFor(SHA_D38D), '0x1fec640');
  assert.equal(profile.itemVtableRvaFor(SHA_D38D), '0x1ff04a8');
  assert.equal(profile.tileVtableRvaFor(SHA_B2D5), '0x2003ce8');
  assert.equal(profile.itemVtableRvaFor(SHA_B2D5), '0x2007b30');
  assert.equal(profile.tileThingsOffsetFor(SHA_B2D5), '0x58');
  assert.equal(profile.tilePosOffsetFor(SHA_B2D5), '0x70');
  assert.equal(profile.itemPosOffsetFor(SHA_B2D5), '0x20');
  assert.equal(profile.itemIdOffsetFor(SHA_B2D5), '0xDE');
  assert.equal(profile.itemIdOffsetFor(SHA_ED25), '0xD4');

  assert.equal(profile.tileVtableRvaFor(SHA_OLD), null);
  assert.equal(profile.itemVtableRvaFor(SHA_OLD), null);
  assert.equal(profile.tileVtableRvaFor('0'.repeat(64)), null);
});

test('chain-provider propaga --tile-vtable-rva, --item-vtable-rva e offsets opcionais', () => {
  const spawned = [];
  const child = { stdout: { setEncoding() {}, on() {}, removeAllListeners() {} }, on() {}, removeAllListeners() {}, kill() {} };
  const provider = createChainProvider({
    mode: 'live',
    pid: 29888,
    chainRva: '0x3A37BD8',
    mapTileBlocksRva: '0x3a39080',
    tileVtableRva: '0x2003ce8',
    itemVtableRva: '0x2007b30',
    tileThingsOffset: '0x58',
    tilePosOffset: '0x70',
    itemPosOffset: '0x20',
    itemIdOffset: '0xDE',
    tileRadius: 5,
    spawnImpl: (cmd, args) => { spawned.push({ cmd, args }); return child; },
  });
  provider.start(() => {});
  const args = spawned[0].args;
  for (const pair of [
    ['--tile-blocks-rva', '0x3a39080'],
    ['--tile-vtable-rva', '0x2003ce8'],
    ['--item-vtable-rva', '0x2007b30'],
    ['--tile-things-offset', '0x58'],
    ['--tile-pos-offset', '0x70'],
    ['--item-pos-offset', '0x20'],
    ['--item-id-offset', '0xDE'],
    ['--tile-radius', '5'],
  ]) {
    const idx = args.indexOf(pair[0]);
    assert.ok(idx >= 0, `faltou flag ${pair[0]}`);
    assert.equal(args[idx + 1], pair[1]);
  }
  provider.stop();
});

test('client-hotkeys cruza actionBarSettings com actionProfile e resolve itemId sem inventar em duplicatas/sem tecla', () => {
  const parsed = clientHotkeys.parseOtmlPokebarHotkeys(SAMPLE_OTML, 1);
  assert.equal(parsed.available, true);
  assert.ok(Array.isArray(parsed.actionBarItems));
  assert.equal(parsed.actionBarItems.length, 8);
  assert.deepEqual(parsed.actionBarByItemId['3162'], [2, 5]);
  assert.deepEqual(parsed.actionBarByItemId['3156'], [1, 14]);
  assert.deepEqual(parsed.revive, { slot: 1, key: 'shift+f' });

  const uniq = clientHotkeys.resolveActionBarHotkeyForItem(parsed, 15650);
  assert.equal(uniq.ok, true);
  assert.equal(uniq.key, 'b');
  assert.equal(uniq.slot, 6);
  assert.equal(uniq.action, 6);
  assert.equal(uniq.type, 3);

  const missing = clientHotkeys.resolveActionBarHotkeyForItem(parsed, 99999);
  assert.deepEqual(missing, { ok: false, reason: 'item-not-on-bar', itemId: 99999, key: null, slot: null, slots: [], keys: [] });

  const noKey = clientHotkeys.resolveActionBarHotkeyForItem(parsed, 48407);
  assert.equal(noKey.ok, false);
  assert.equal(noKey.reason, 'slot-without-key');
  assert.equal(noKey.slot, 9);

  const ambig = clientHotkeys.resolveActionBarHotkeyForItem(parsed, 3162);
  assert.equal(ambig.ok, false);
  assert.equal(ambig.reason, 'ambiguous-item-slots');
  assert.deepEqual(ambig.slots, [2, 5]);
  assert.deepEqual(ambig.keys, ['f2', 'f5']);

  const pref = clientHotkeys.resolveActionBarHotkeyForItem(parsed, 3162, { preferredSlot: 5 });
  assert.equal(pref.ok, true);
  assert.equal(pref.key, 'f5');
  assert.equal(pref.slot, 5);
});

test('chain-adapter habilita leitura passiva de chao para b2d5c5ea, mantem useWith fechado antes do 1o frame e trata useWithTile transiente', async () => {
  const providerArgs = [];
  const provider = fakeProvider();
  const sinkCalls = [];
  let nextMode = 'minimized';
  const sink = {
    step() { return { accepted: true }; },
    releaseWalk: async () => true,
    useWithTile(key, dx, dy) {
      sinkCalls.push(['useWithTile', key, dx, dy, nextMode]);
      if (nextMode === 'minimized') return { accepted: false, minimized: true, error: 'Janela minimizada' };
      if (nextMode === 'oov') return { accepted: false, outOfViewport: true, error: 'Tile fora da area visivel' };
      return { accepted: true, transport: 'PostMessageW', queuedAtMs: 123 };
    },
  };
  const faults = [];
  const adapter = await openChainAdapter({
    pid: 29888,
    config: { telemetry: { executableSha256: SHA_B2D5 }, looting: { captureEnabled: false, maxCaptureDist: 5 } },
    providerFactory: opts => { providerArgs.push(opts); return provider; },
    sink,
    clientHotkeysLoader: () => clientHotkeys.parseOtmlPokebarHotkeys(SAMPLE_OTML, 1),
  });
  adapter.on('fault', err => faults.push(err));

  assert.equal(providerArgs[0].mapTileBlocksRva, '0x3a39080');
  assert.equal(providerArgs[0].tileVtableRva, '0x2003ce8');
  assert.equal(providerArgs[0].itemVtableRva, '0x2007b30');
  assert.equal(providerArgs[0].itemIdOffset, '0xDE');
  assert.equal(providerArgs[0].tileRadius, 5);
  assert.equal(adapter.supportedCommands.includes('useWith'), false);

  provider.emit({
    seq: 1,
    sampledAtMs: Date.now(),
    player: { id: 1, name: 'Ash', hp: 100, pos: pos(100) },
    itemsAvailable: true,
    itemsRadius: 5,
    items: [{ id: 4007, pos: pos(102), stack: 1 }],
  });

  const snap = adapter.getSnapshot();
  assert.equal(snap.telemetry.itemsAvailable, true);
  assert.equal(snap.telemetry.itemsRadius, 5);
  assert.equal(snap.telemetry.clientHotkeys.actionBarItems.length, 8);
  assert.equal(adapter.supportedCommands.includes('useWith'), true);

  const minRes = await adapter.command('useWith', { x: 102, y: 200, key: 'b' });
  assert.equal(minRes.delivered, false);
  assert.equal(minRes.transient, true);
  assert.equal(minRes.minimized, true);
  assert.equal(faults.length, 0);

  nextMode = 'oov';
  const oovRes = await adapter.command('useWith', { x: 102, y: 200, key: 'b' });
  assert.equal(oovRes.delivered, false);
  assert.equal(oovRes.transient, true);
  assert.equal(oovRes.outOfViewport, true);
  assert.equal(faults.length, 0);

  nextMode = 'ok';
  const okRes = await adapter.command('useWith', { x: 102, y: 200, key: 'b' });
  assert.equal(okRes.delivered, true);
  assert.deepEqual(sinkCalls.at(-1), ['useWithTile', 'b', 2, 0, 'ok']);

  await adapter.close();
});

test('capture-engine resolve ballId pela Action Bar, respeita fallback por estoque/ausencia e preserva autonomia do usuario (normal vs shiny)', () => {
  const hk = clientHotkeys.parseOtmlPokebarHotkeys(SAMPLE_OTML, 1);
  const frameBase = {
    position: pos(100),
    creaturesAvailable: true,
    itemsAvailable: true,
    clientHotkeys: hk,
  };

  // 1) ballId 15650 -> key 'b' + slot 6; stack desconhecido NAO pula para fallback no retry 2
  const eng1 = createFrameCapture({
    looting: {
      captureEnabled: true,
      captureDelay: 500,
      maxAttemptsPerCorpse: 3,
      captureEntries: [{ name: 'Pikachu', corpseId: 4007, ballId: 15650, fallbackBallId: 3552 }],
    },
  });
  const first = eng1.step({ ...frameBase, items: [{ id: 4007, pos: pos(101), stack: 1 }] }, 0, false);
  assert.equal(first.phase, 'capture');
  assert.equal(first.order.parameter.ballKey, 'b');
  assert.equal(first.order.parameter.ballSlot, 6);
  assert.equal(first.order.parameter.ballId, 15650);

  const second = eng1.step({ ...frameBase, items: [{ id: 4007, pos: pos(101), stack: 1 }] }, 500, false);
  assert.equal(second.order.parameter.ballKey, 'b', 'sem itemCounts=0, nao troca para reserva');

  // 2) Quando itemCounts informa primary=0, cai para fallbackBallId 3552 ('n')
  const exhausted = eng1.step({
    ...frameBase,
    items: [{ id: 4007, pos: pos(101), stack: 1 }],
    itemCounts: [{ id: 15650, count: 0 }, { id: 3552, count: 12 }],
  }, 1000, false);
  assert.equal(exhausted.order.parameter.ballKey, 'n');
  assert.equal(exhausted.order.parameter.ballId, 3552);

  // 3) ballId ambiguo/sem tecla e sem ballKey global NAO inventa tecla
  const ambigEng = createFrameCapture({
    looting: {
      captureEnabled: true,
      captureEntries: [{ corpseId: 4007, ballId: 3162 }],
    },
  });
  const ambigStep = ambigEng.step({ ...frameBase, items: [{ id: 4007, pos: pos(101), stack: 1 }] }, 0, false);
  assert.equal(ambigStep, null);
  assert.equal(ambigEng.lastDiagnostic?.reason, 'ambiguous-item-slots');

  // 4) Isolamento de escolha do usuario (somente shiny configurado -> ignora corpo normal)
  const shinyOnly = createFrameCapture({
    looting: {
      captureEnabled: true,
      captureEntries: [{ name: 'Shiny Pidgey', corpseId: 9999, ballId: 15650 }],
    },
  });
  assert.equal(shinyOnly.step({ ...frameBase, items: [{ id: 4007, pos: pos(101), stack: 1 }] }, 0, false), null);
  const hitShiny = shinyOnly.step({
    ...frameBase,
    items: [{ id: 4007, pos: pos(101), stack: 1 }, { id: 9999, pos: pos(102), stack: 1 }],
  }, 0, false);
  assert.equal(hitShiny.order.parameter.corpseId, 9999);

  // 5) captureRandomMode escolhe entre elegiveis com RNG injetado
  const randEng = createFrameCapture({
    looting: {
      captureEnabled: true,
      captureRandomMode: true,
      maxCaptureDist: 5,
      captureEntries: [{ corpseId: 4007, ballId: 15650 }],
    },
  }, { random: () => 0.99 });
  const pickedRand = randEng.step({
    ...frameBase,
    items: [{ id: 4007, pos: pos(101), stack: 1 }, { id: 4007, pos: pos(103), stack: 1 }],
  }, 0, false);
  assert.equal(pickedRand.order.parameter.pos.x, 103);
});

test('frame-automation e EngineRuntime: captureAfterCombat aguarda monstros ativos, ballId chega ao useWithTile e toggle looting nao reabre leitor sem precisar', async () => {
  let nowMs = 1_000;
  let opens = 0;
  const provider = fakeProvider();
  const hk = clientHotkeys.parseOtmlPokebarHotkeys(SAMPLE_OTML, 1);
  const sinkCalls = [];
  const sink = {
    step() { return { accepted: true, queuedAtMs: nowMs }; },
    releaseWalk: async () => true,
    useWithTile(key, dx, dy) { sinkCalls.push(['useWithTile', key, dx, dy]); return { accepted: true, queuedAtMs: nowMs }; },
  };
  const runtime = new EngineRuntime({
    now: () => nowMs,
    automatic: false,
    openAdapter: async options => {
      opens += 1;
      return openChainAdapter({ ...options, provider, sink, now: () => nowMs, clientHotkeysLoader: () => hk });
    },
  });
  const cfg = {
    telemetry: { mode: 'chain', intervalMs: 5000, executableSha256: SHA_B2D5 },
    walker: { stepIntervalMs: 0, waypoints: [{ action: 'walk', pos: pos(110) }] },
    target: { monsters: [{ name: '*', minCount: 1, range: 6 }], combo: { enabled: true, finishRemainingCount: 2 } },
    looting: {
      captureEnabled: true,
      captureAfterCombat: true,
      maxCaptureDist: 4,
      captureEntries: [{ name: 'Rattata', corpseId: 4007, ballId: 15650 }],
    },
  };

  await runtime.setModules('walker', true, 29888, cfg);
  await runtime.setModules('target', true, 29888, cfg);
  await runtime.setModules('looting', true, 29888, cfg);
  assert.equal(opens, 1, 'leitura passiva de itens ja iniciada — ativar looting nao reabre leitor');

  // Primeiro combate engajado, depois wild restantes ignorados pelo finishRemainingCount, mas wildCount > 0 bloqueia captureAfterCombat
  provider.emit({
    seq: 1,
    sampledAtMs: nowMs,
    player: { id: 1, name: 'Ash', hp: 100, pos: pos(100) },
    creaturesAvailable: true,
    creatures: [
      { id: 10, name: 'Rattata', type: 1, hp: 100, pos: pos(101) },
      { id: 11, name: 'Rattata', type: 1, hp: 100, pos: pos(102) },
    ],
    itemsAvailable: true,
    itemsRadius: 4,
    items: [{ id: 4007, pos: pos(101), stack: 1 }],
  });
  await runtime.tick(); // inicia luta; finishRemainingCount=2 -> ja encerra engage na 1a amostra com 2 wilds!
  assert.equal(sinkCalls.length, 0, 'captureAfterCombat NAO dispara enquanto wildCount > 0');

  // Monstros sumiram -> agora capture dispara via useWithTile('b', 1, 0)
  nowMs = 2_000;
  provider.emit({
    seq: 2,
    sampledAtMs: nowMs,
    player: { id: 1, name: 'Ash', hp: 100, pos: pos(100) },
    creaturesAvailable: true,
    creatures: [],
    itemsAvailable: true,
    itemsRadius: 4,
    items: [{ id: 4007, pos: pos(101), stack: 1 }],
  });
  const capRes = await runtime.tick();
  assert.equal(capRes.status, 'capture');
  assert.deepEqual(capRes.faults, []);
  assert.deepEqual(sinkCalls, [['useWithTile', 'b', 1, 0]]);
  assert.equal(runtime.state.phases.looting, 'Captura: lançando Pokébola');

  await runtime.close();
});

test('looting UI: leitor de chao (intersecao Novo, stack 0) e Action Bar (Principal/Reserva) funcionam sem native look', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');

  function makeEl(tag = 'div') {
    const listeners = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      value: '',
      title: '',
      type: 'text',
      hidden: false,
      disabled: false,
      checked: false,
      isConnected: true,
      dataset: {},
      attributes: {},
      children: [],
      classList: {
        _set: new Set(),
        toggle(cls, force) {
          if (force === undefined) force = !this._set.has(cls);
          if (force) this._set.add(cls); else this._set.delete(cls);
          el.className = [...this._set].join(' ');
        },
        add(cls) { this._set.add(cls); el.className = [...this._set].join(' '); },
        remove(cls) { this._set.delete(cls); el.className = [...this._set].join(' '); },
        contains(cls) { return this._set.has(cls); },
      },
      append(...nodes) {
        for (const c of nodes) {
          if (c && typeof c === 'object') c.parentElement = el;
          this.children.push(c);
        }
      },
      replaceChildren(...nodes) {
        this.children = [];
        this.append(...nodes);
      },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k]; },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      click() {
        for (const fn of listeners.get('click') || []) fn();
      },
      trigger(ev) {
        for (const fn of listeners.get(ev) || []) fn();
      },
      closest() { return el; },
    };
    return el;
  }

  const sandbox = {
    window: {},
    document: {
      createElement: tag => makeEl(tag),
      createElementNS: (_ns, tag) => makeEl(tag),
      createTextNode: txt => ({ textContent: String(txt) }),
    },
    setTimeout,
    clearTimeout,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'reconstruction', 'app', 'ui', 'ui.js'), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'reconstruction', 'app', 'ui', 'looting.js'), 'utf8'), sandbox);

  const hk = clientHotkeys.parseOtmlPokebarHotkeys(SAMPLE_OTML, 1);
  const state = {
    config: {
      looting: {
        captureEnabled: true,
        maxCaptureDist: 3,
        captureAfterCombat: false,
        captureRandomMode: false,
        captureDelay: 300,
        ballSlot: 0,
        ballKey: '',
        captureEntries: [],
      },
    },
    session: {
      pid: 29888,
      online: true,
      stale: false,
      ageMs: 100,
      telemetry: {
        seq: 1,
        playerId: 1,
        position: pos(100, 200, 7),
        itemsAvailable: false,
        itemsRadius: 3,
        items: [],
        clientHotkeys: hk,
      },
    },
    runtime: { modules: [], phases: {} },
    copied: [],
    changes: 0,
  };

  const editorCtx = {
    getConfig: () => state.config,
    getSession: () => state.session,
    getRuntime: () => state.runtime,
    changed: () => { state.changes += 1; },
    run: () => {},
    log: () => {},
    node: (tag, cls, text) => {
      const node = makeEl(tag);
      if (cls) {
        for (const part of String(cls).split(/\s+/u).filter(Boolean)) node.classList.add(part);
      }
      if (text !== undefined) node.textContent = text;
      return node;
    },
    api: {
      copyText: async txt => { state.copied.push(txt); },
      command: async () => ({}),
    },
  };

  const root = makeEl('div');
  const ui = sandbox.window.PkaLootingUI.create(editorCtx);
  ui.render(root);

  const findAll = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (pred(node)) out.push(node);
    for (const ch of node.children || []) findAll(ch, pred, out);
    return out;
  };

  const startBtn = () => findAll(root, n => n.tagName === 'BUTTON' && /Iniciar captura|Pausar captura/u.test(n.textContent))[0];
  // 1) itemsAvailable=false -> Iniciar captura DESABILITADO (mesmo com items=[] sendo Array!)
  assert.equal(startBtn().disabled, true);

  // 2) Recebe seq=2 com piso (stack 0) e item visivel (stack 1) -> Iniciar captura HABILITA e filtra piso por padrao
  state.session.telemetry.seq = 2;
  state.session.telemetry.itemsAvailable = true;
  state.session.telemetry.items = [
    { id: 4600, pos: pos(101, 200, 7), stack: 0 },
    { id: 4007, pos: pos(101, 200, 7), stack: 1 },
  ];
  ui.refresh();
  assert.equal(startBtn().disabled, false);

  const groundText = () => findAll(root, n => n.classList?.contains('capture-reader-row')).map(r => findAll(r, x => x.classList?.contains('capture-reader-id'))[0]?.textContent);
  assert.equal(groundText().includes('#4600'), false, 'piso stack 0 oculto por padrao');
  assert.equal(groundText().includes('#4007'), true, 'corpo stack 1 exibido');

  // 3) Caminha e entra nova tile fora da janela anterior -> NAO marca 'Novo'; item novo DENTRO da intersecao -> marca 'Novo'
  state.session.telemetry.seq = 3;
  state.session.telemetry.position = pos(102, 200, 7); // janela anterior centrada em (100,200) raio 3 cobria x=[97..103]
  state.session.telemetry.items = [
    { id: 4600, pos: pos(101, 200, 7), stack: 0 },
    { id: 4007, pos: pos(101, 200, 7), stack: 1 },
    { id: 5555, pos: pos(102, 200, 7), stack: 1 }, // dentro da intersecao -> Novo!
    { id: 7777, pos: pos(105, 200, 7), stack: 1 }, // fora da janela anterior -> NAO Novo!
  ];
  ui.refresh();
  const badgesById = {};
  for (const row of findAll(root, n => n.classList?.contains('capture-reader-row'))) {
    const idLabel = findAll(row, x => x.classList?.contains('capture-reader-id'))[0]?.textContent;
    const isNew = findAll(row, x => x.classList?.contains('is-new')).length > 0;
    if (idLabel) badgesById[idLabel] = isNew;
  }
  assert.equal(badgesById['#5555'], true);
  assert.equal(badgesById['#7777'], false);
  assert.equal(badgesById['#4007'], false);

  // 4) Clicar em "Principal" (15650 na Action Bar) e "Usar corpo" (#5555) e "+ Adicionar corpo"
  const barRow15650 = findAll(root, n => n.classList?.contains('capture-reader-row')
    && findAll(n, x => x.textContent === '#15650').length > 0)[0];
  findAll(barRow15650, n => n.tagName === 'BUTTON' && n.textContent === 'Principal')[0].click();

  const groundRow5555 = findAll(root, n => n.classList?.contains('capture-reader-row')
    && findAll(n, x => x.textContent === '#5555').length > 0)[0];
  findAll(groundRow5555, n => n.tagName === 'BUTTON' && n.textContent === 'Usar corpo')[0].click();

  findAll(root, n => n.tagName === 'BUTTON' && n.textContent === '+ Adicionar corpo')[0].click();
  assert.equal(state.config.looting.captureEntries.length, 1);
  assert.deepEqual(
    JSON.parse(JSON.stringify(state.config.looting.captureEntries[0])),
    { name: '', corpseId: 5555, ballId: 15650, fallbackBallId: 0 }
  );
  assert.equal(findAll(root, n => n.tagName === 'INPUT' && n.value === undefined).length, 0);
});
