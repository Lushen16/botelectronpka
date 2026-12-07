'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const clientHotkeys = require('../reconstruction/client-hotkeys.cjs');
const { openChainAdapter } = require('../reconstruction/telemetry/chain-adapter.cjs');
const { createFrameAutomation } = require('../reconstruction/automation.cjs');
const { createSafeHealerCycle, resolveSwapHotkey } = require('../reconstruction/engines/healer-engine.cjs');
const model = require('../reconstruction/app/ui/healer-model.js');

const pos = (x, y = 10) => ({ x, y, z: 7 });

/* Provider fake que emite frames com roster/activeSlot/ownPokemon. */
function fakeProvider() {
  let cb = null;
  return {
    start(fn) { cb = fn; },
    stop() { cb = null; },
    emit(frame) { if (cb) cb(frame); },
    isRunning() { return Boolean(cb); },
  };
}
function potionSink(accepted = true) {
  return {
    calls: [],
    potion(key) { this.calls.push(key); return { accepted, queuedAtMs: 1 }; },
    releaseWalk() { return true; },
    step() { return { accepted: true }; },
  };
}

const OTML = [
  'hotkeysConfigSettings:',
  '  hotkeyProfile_1:',
  '    pokebarProfile:',
  '      POKEBAR_1:',
  '        chatDisabled: true',
  '        primaryKey: 1',
  '      POKEBAR_2:',
  '        chatDisabled: true',
  '        primaryKey: 2',
  '      POKEBAR_3:',
  '        primaryKey: MouseX2',
  '      POKEBAR_CYCLE: MouseMid',
  '    actionProfile:',
  '      ACTION_BAR_AUTOCOMBO: c',
  '      ACTION_BAR_ORDER: r',
  '      ACTION_BAR_9: f9',
  'actionBarSettings:',
  '  ACTION_BAR_9:',
  '    itemId: 3156',
].join('\n');

const PROFILES = JSON.stringify({ Steelix: 1 });

function writeClientDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pka-client-'));
  fs.writeFileSync(path.join(dir, 'config.otml'), OTML);
  fs.mkdirSync(path.join(dir, 'settings'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings', 'profiles.json'), PROFILES);
  return dir;
}

function mockLoader(over = {}) {
  return () => ({
    available: true, profileIndex: 1,
    pokebar: { 1: '1', 2: '2' }, pokebarCycle: null,
    actionBar: { 9: 'f9' }, autoCombo: 'c', order: 'r',
    revive: { slot: 9, key: 'f9' }, ...over,
  });
}

/* ------------------------------------------------------------------ *
 * client-hotkeys: parsing + resolve + cache + ausentes
 * ------------------------------------------------------------------ */
test('client-hotkeys: parsing do config.otml (pokebar, filtro de mouse, revive itemId 3156)', () => {
  const r = clientHotkeys.parseOtmlPokebarHotkeys(OTML, 1);
  assert.equal(r.available, true);
  assert.deepEqual(r.pokebar, { 1: '1', 2: '2' }, 'POKEBAR_3 = MouseX2 filtrado');
  assert.equal(r.pokebarCycle, null, 'MouseMid (cycle) nao e tecla de teclado');
  assert.equal(r.autoCombo, 'c');
  assert.equal(r.order, 'r');
  assert.deepEqual(r.revive, { slot: 9, key: 'f9' }, 'Revive detectado por itemId 3156');
});

test('client-hotkeys: estrutura REAL aninhada (keys/chatDisabled/primaryKey/key)', () => {
  const real = [
    'hotkeysConfigSettings:',
    '  hotkeyProfile_1:',
    '    pokebarProfile:',
    '      POKEBAR_1:',
    '        keys:',
    '          chatDisabled:',
    '            primaryKey:',
    '              name: primaryKey',
    '              key: 1',
    '              config: 2',
    '            secondaryKey:',
    '              name: secondaryKey',
    '              key:',
    '              config: 2',
    '          chatEnabled:',
    '            primaryKey:',
    '              name: primaryKey',
    '              key:',
    '              config: 2',
    '      POKEBAR_2:',
    '        keys:',
    '          chatDisabled:',
    '            primaryKey:',
    '              key: 2',
    '    actionProfile:',
    '      ACTION_BAR_AUTOCOMBO:',
    '        keys:',
    '          chatDisabled:',
    '            primaryKey:',
    '              key: C',
    '      ACTION_BAR_ORDER:',
    '        keys:',
    '          chatDisabled:',
    '            primaryKey:',
    '              key: Q',
    'actionBarSettings:',
    '  ACTION_BAR_1:',
    '    itemId: 3156',
  ].join('\n');
  const r = clientHotkeys.parseOtmlPokebarHotkeys(real, 1);
  assert.deepEqual(r.pokebar, { 1: '1', 2: '2' }, 'le a chave aninhada key: <valor>');
  assert.equal(r.autoCombo, 'c');
  assert.equal(r.order, 'q');
});

test('client-hotkeys: fallback para chatEnabled quando chatDisabled esta vazio na estrutura real', () => {
  const realFallback = [
    'hotkeysConfigSettings:',
    '  hotkeyProfile_1:',
    '    pokebarProfile:',
    '      POKEBAR_4:',
    '        keys:',
    '          chatDisabled:',
    '            primaryKey:',
    '              name: primaryKey',
    '              key:',
    '              config: 2',
    '          chatEnabled:',
    '            primaryKey:',
    '              name: primaryKey',
    '              key: F2',
    '              config: 2',
  ].join('\n');
  const r = clientHotkeys.parseOtmlPokebarHotkeys(realFallback, 1);
  assert.deepEqual(r.pokebar, { 4: 'f2' }, 'faz fallback para chatEnabled quando chatDisabled nao tem key');
});

test('client-hotkeys: seleciona perfil case-insensitive; fallback para profile 1', () => {
  assert.equal(clientHotkeys.resolveProfileIndex('{"Ash":2,"Bob":1}', ' ash '), 2);
  assert.equal(clientHotkeys.resolveProfileIndex('{"Ash":2}', 'nobody'), 1);
  const otml2 = OTML.replace('hotkeyProfile_1:', 'hotkeyProfile_2:');
  const r = clientHotkeys.parseOtmlPokebarHotkeys(otml2, 2);
  assert.equal(r.profileIndex, 2);
  assert.deepEqual(r.pokebar, { 1: '1', 2: '2' });
  // perfi inexistente -> fallback profile 1 (mas o texto so' tem _2: cai em _1 vazio)
  const fallback = clientHotkeys.parseOtmlPokebarHotkeys(OTML, 5);
  assert.deepEqual(fallback.pokebar, { 1: '1', 2: '2' }, 'fallback para hotkeyProfile_1');
});

test('client-hotkeys: resolvePokebarHotkeyForPokemon (unico/ausente/ambiguo)', () => {
  const pokebar = { 1: '1', 2: '2' };
  const roster = [{ slot: 1, name: 'Steelix' }, { slot: 2, name: 'Blissey' }];
  assert.deepEqual(clientHotkeys.resolvePokebarHotkeyForPokemon(roster, 'blissey', pokebar),
    { key: '2', slot: 2, ambiguous: false });
  assert.deepEqual(clientHotkeys.resolvePokebarHotkeyForPokemon(roster, 'unknown', pokebar),
    { key: null, slot: null, ambiguous: false });
  const dup = [{ slot: 1, name: 'X' }, { slot: 3, name: 'X' }];
  assert.deepEqual(clientHotkeys.resolvePokebarHotkeyForPokemon(dup, 'X', pokebar),
    { key: null, slot: null, ambiguous: true });
});

test('client-hotkeys: loadClientHotkeys com cache por mtime e arquivo ausente sem crash', () => {
  const dir = writeClientDir();
  const first = clientHotkeys.loadClientHotkeys({ dataDir: dir, playerName: 'Steelix' });
  assert.equal(first.available, true);
  assert.deepEqual(first.pokebar, { 1: '1', 2: '2' });
  // Nova leitura usa cache (mesmo objeto).
  const second = clientHotkeys.loadClientHotkeys({ dataDir: dir, playerName: 'Steelix' });
  assert.equal(second, first, 'cache por mtime devolve a mesma instancia');
  // Diretorio inexistente nao lanca.
  const missing = clientHotkeys.loadClientHotkeys({ dataDir: path.join(dir, 'nope'), playerName: 'X' });
  assert.equal(missing.available, false);
  assert.deepEqual(missing.pokebar, {});
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ *
 * chain-adapter: switchPokemon
 * ------------------------------------------------------------------ */
function frame(overrides = {}) {
  return {
    seq: 1, pid: 42,
    player: { id: 1, name: 'D', pos: pos(10), hp: 100 },
    position: pos(10), healthPercent: 100, creaturesAvailable: true, creatures: [],
    roster: [{ slot: 1, name: 'Steelix', hp: 100 }, { slot: 2, name: 'Blissey', hp: 100 }],
    activeSlot: 1, ownPokemon: { id: 9, name: 'Steelix', pos: pos(10), healthPercent: 100 },
    ...overrides,
  };
}

test('chain-adapter: expoe switchPokemon so com roster slotado + pokebar; envia hotkey do slot', async () => {
  const provider = fakeProvider();
  const sink = potionSink();
  const adapter = await openChainAdapter({ pid: 42, provider, sink, clientHotkeysLoader: mockLoader() });
  provider.emit(frame());
  assert.ok(adapter.supportedCommands.includes('switchPokemon'), 'switchPokemon disponivel');
  const snapshot = adapter.getSnapshot();
  assert.equal(snapshot.telemetry.clientHotkeys.available, true);
  assert.deepEqual(snapshot.telemetry.clientHotkeys.pokebar, { 1: '1', 2: '2' });
  const ack = await adapter.command('switchPokemon', 'Blissey', {});
  assert.equal(ack.delivered, true);
  assert.equal(ack.slot, 2);
  assert.equal(ack.hotkey, '2');
  assert.deepEqual(sink.calls, ['2'], 'apertou a tecla do slot 2');
  await adapter.close();
});

test('chain-adapter: guarda anti-recolhimento (alvo ja ativo) nao aperta hotkey', async () => {
  const provider = fakeProvider();
  const sink = potionSink();
  const adapter = await openChainAdapter({ pid: 42, provider, sink, clientHotkeysLoader: mockLoader() });
  provider.emit(frame({ activeSlot: 2, ownPokemon: { id: 8, name: 'Blissey', pos: pos(10), healthPercent: 100 } }));
  const ack = await adapter.command('switchPokemon', 'Blissey', {});
  assert.equal(ack.delivered, true);
  assert.equal(ack.noopAlreadyActive, true);
  assert.deepEqual(sink.calls, [], 'NUNCA aperta o botao do Pokemon ativo');
  await adapter.close();
});

test('chain-adapter: anti-recolhimento deriva ownPokemon de creatures (forma real) e ambiguidade precede active', async () => {
  const provider = fakeProvider();
  const sink = potionSink();
  const adapter = await openChainAdapter({ pid: 42, provider, sink, clientHotkeysLoader: mockLoader() });
  // Forma real de producao: sem activeSlot e sem latest.ownPokemon — apenas creatures[ownPokemon].
  provider.emit(frame({
    activeSlot: null,
    ownPokemon: null,
    creatures: [{ id: (8 << 28) | 1, name: 'Blissey', type: 3, healthPercent: 95, pos: pos(10) }],
  }));
  const noop = await adapter.command('switchPokemon', 'Blissey', {});
  assert.equal(noop.delivered, true);
  assert.equal(noop.noopAlreadyActive, true);
  assert.deepEqual(sink.calls, [], 'nao recolhe summon derivado de creatures');
  // Ambiguidade (nome duplicado na pokebar) rejeita ANTES mesmo de checar alreadyActive.
  provider.emit(frame({
    activeSlot: 1,
    ownPokemon: { id: 9, name: 'DupMon', pos: pos(10), healthPercent: 90 },
    roster: [{ slot: 1, name: 'DupMon' }, { slot: 2, name: 'DupMon' }],
  }));
  const dup = await adapter.command('switchPokemon', 'DupMon', {});
  assert.equal(dup.delivered, false);
  assert.match(dup.error, /duplicado/i);
  assert.deepEqual(sink.calls, []);
  await adapter.close();
});

test('chain-adapter: nome duplicado/ausente falha sem emitir fault', async () => {
  const provider = fakeProvider();
  const sink = potionSink();
  const adapter = await openChainAdapter({ pid: 42, provider, sink, clientHotkeysLoader: mockLoader() });
  const faults = [];
  adapter.on('fault', (e) => faults.push(e));
  provider.emit(frame({ roster: [{ slot: 1, name: 'X' }, { slot: 3, name: 'X' }] }));
  const dup = await adapter.command('switchPokemon', 'X', {});
  assert.equal(dup.delivered, false);
  assert.match(dup.error, /duplicado/i);
  provider.emit(frame({ roster: [{ slot: 1, name: 'Steelix' }] }));
  const missing = await adapter.command('switchPokemon', 'Nope', {});
  assert.equal(missing.delivered, false);
  assert.match(missing.error, /indisponivel/i);
  assert.equal(faults.length, 0, 'sem fault fatal');
  await adapter.close();
});

test('chain-adapter: sem clientHotkeysLoader + givenProvider NAO vaza %APPDATA%', async () => {
  const provider = fakeProvider();
  const sink = potionSink();
  const adapter = await openChainAdapter({ pid: 42, provider, sink });
  provider.emit(frame());
  const snapshot = adapter.getSnapshot();
  assert.equal(snapshot.telemetry.clientHotkeys, undefined, 'snapshot sem clientHotkeys (nao leu disco)');
  assert.equal(adapter.supportedCommands.includes('switchPokemon'), false, 'sem hotkeys -> sem switchPokemon');
  await adapter.close();
});

/* ------------------------------------------------------------------ *
 * healer-engine + frame-automation: auto-mapeamento da Pokebar
 * ------------------------------------------------------------------ */
const healerCfg = (over = {}) => ({
  healer: {
    healHpPercent: 45, healPokemonName: 'Blissey', returnPokemonName: 'Steelix',
    healPokemonHotkey: '', returnPokemonHotkey: '', healMoveSlot: 5, healResolveMs: 3000,
    ...over.healer,
  },
  hoenn: { minWildsToEngage: 5, perfectLure: true },
  target: {
    monsters: [{ name: 'Outra espécie', minCount: 5, range: 5 }],
    combo: { enabled: true, sequenceText: 'm2', bestTileEnabled: false, perfectingLureEnabled: true },
    autoRevive: { enabled: true, hotkey: 'f', interval: 1500 },
  },
});

function rpcFrame(seq, hp, own, patch = {}) {
  return { online: true, telemetry: {
    seq, tick: seq, player: { id: 1, pos: pos(10) }, position: pos(10), playerId: 1,
    nativeVerified: true, pulseVersion: 3, healthPercent: hp, ownPokemon: own, pokemonName: own?.name,
    creaturesAvailable: true, creatures: [],
    roster: [{ slot: 1, name: 'Steelix', healthPercent: 90 }, { slot: 2, name: 'Blissey', healthPercent: 90 }],
    activeSlot: 1,
    clientHotkeys: { available: true, pokebar: { 1: '1', 2: '2' } },
    ...patch,
  } };
}
const steelix = { id: 8, name: 'Steelix', pos: pos(10), healthPercent: 90, type: 3, ownPokemon: true };
const blissey = { id: 9, name: 'Blissey', pos: pos(10), healthPercent: 90, type: 3, ownPokemon: true };

test('healer: ciclo completo usando APENAS auto-mapeamento da Pokebar (hotkeys manuais vazias)', () => {
  const engine = createFrameAutomation(healerCfg(), ['walker', 'target', 'healer']);
  const orders = (r) => r.orders.map(({ name, parameter }) => [name, parameter]);
  const ctx = { walkerActive: true, canSwitchPokemon: false };
  // Steelix ativo, HP baixo -> cura inicia e puxa Blissey pela Pokebar (slot 2 -> tecla 2).
  const start = engine.tick(rpcFrame(1, 40, steelix), 0, ctx);
  assert.equal(start.phase, 'healer');
  assert.equal(start.healerPhase, 'swap-to-healer');
  /* No frame path, `hotkey` vira `potion` (mesmo canal de tecla no protocolo). */
  assert.deepEqual(orders(start), [['potion', '2']], 'tecla da Pokebar do healer (slot 2)');
});

test('healer: resolveSwapHotkey usa manual com prioridade e senao a Pokebar', () => {
  const frame = { roster: [{ slot: 2, name: 'Blissey' }],
    clientHotkeys: { available: true, pokebar: { 2: '2' } } };
  assert.equal(resolveSwapHotkey(frame, 'Blissey', 'F7'), 'F7', 'manual tem prioridade');
  assert.equal(resolveSwapHotkey(frame, 'Blissey', ''), '2', 'sem manual -> Pokebar');
  assert.equal(resolveSwapHotkey(frame, 'Nope', ''), '', 'sem match -> vazio');
});

test('healer: reordenacao dinamica de slots segue a tecla nova', () => {
  const engine = createSafeHealerCycle(healerCfg());
  const f1 = { healthPercent: 40, roster: [
    { slot: 1, name: 'Steelix', healthPercent: 90 }, { slot: 2, name: 'Blissey', healthPercent: 90 }],
    activeSlot: 1, ownPokemon: steelix,
    clientHotkeys: { available: true, pokebar: { 1: '1', 2: '2' } }, creaturesAvailable: true };
  // count>0 mantem em clearing (ainda nao trocou).
  const clear1 = engine.step(f1, 0, { count: 2, seq: 1, fresh: true, canSwitchByName: false, canStart: true });
  assert.equal(clear1.phase, 'healer-clearing');
  // Pokebar reordenada: Blissey agora slot 3 tecla 3 (Steelix permanece slot 1).
  const f2 = { ...f1, roster: [{ slot: 1, name: 'Steelix', healthPercent: 90 }, { slot: 3, name: 'Blissey', healthPercent: 90 }],
    clientHotkeys: { available: true, pokebar: { 1: '1', 3: '3' } } };
  const r2 = engine.step(f2, 200, { count: 0, seq: 2, fresh: true, canSwitchByName: false, canStart: true });
  assert.equal(r2.phase, 'swap-to-healer');
  assert.deepEqual(r2.command, { name: 'hotkey', parameter: '3' }, 'disparo usou a tecla NOVA (slot 3)');
});

test('healer: autoHunter (returnPokemonName vazio) trava o Pokemon ativo e volta para ele', () => {
  const cfg = healerCfg({ healer: { returnPokemonName: '' } });
  const engine = createSafeHealerCycle(cfg);
  const frame = { healthPercent: 40, roster: [
    { slot: 1, name: 'Steelix', healthPercent: 90 }, { slot: 2, name: 'Blissey', healthPercent: 90 }],
    activeSlot: 1, ownPokemon: steelix,
    clientHotkeys: { available: true, pokebar: { 1: '1', 2: '2' } }, creaturesAvailable: true };
  const r = engine.step(frame, 0, { count: 0, seq: 1, fresh: true, canSwitchByName: false, canStart: true });
  assert.equal(r.command.parameter, '2', 'puxa o healer (Blissey slot 2)');
});

test('healer: bloqueia quando o Pokemon de cura esta com healthPercent 0 no roster', () => {
  const engine = createSafeHealerCycle(healerCfg());
  const frame = { healthPercent: 40, roster: [
    { slot: 1, name: 'Steelix', healthPercent: 90 }, { slot: 2, name: 'Blissey', healthPercent: 0 }],
    activeSlot: 1, ownPokemon: steelix,
    clientHotkeys: { available: true, pokebar: { 1: '1', 2: '2' } }, creaturesAvailable: true };
  const r = engine.step(frame, 0, { count: 0, seq: 1, fresh: true, canSwitchByName: false, canStart: true });
  assert.equal(r, null, 'healer desmaiado: nao inicia');
});

test('healer: guarda anti-recolhimento em swap-to-hunter quando o hunter ja esta ativo', () => {
  const engine = createSafeHealerCycle(healerCfg());
  // Avanca ate' swap-to-hunter e entao testa que estando o hunter ativo nao dispara tecla.
  const base = (own, seq, at) => ({ healthPercent: 40, roster: [
    { slot: 1, name: 'Steelix', healthPercent: 90 }, { slot: 2, name: 'Blissey', healthPercent: 90 }],
    activeSlot: 1, ownPokemon: own,
    clientHotkeys: { available: true, pokebar: { 1: '1', 2: '2' } }, creaturesAvailable: true });
  const opts = (seq) => ({ count: 0, seq, fresh: true, canSwitchByName: false, canStart: true });
  engine.step(base(steelix, 1, 0), 0, opts(1));            // swap-to-healer (2)
  engine.step(base(blissey, 2, 100), 100, opts(2));        // cast-heal (talk)
  engine.step(base(blissey, 2, 3500), 3500, opts(2));      // revive-healer (f), phase -> swap-to-hunter, due=4500
  // agora em swap-to-hunter, apos o settle (due=4500); owner JA' e' o Steelix -> pula sem tecla
  const r = engine.step(base(steelix, 3, 4600), 4600, opts(3));
  assert.equal(r.phase, 'revive-hunter', 'hunter ja ativo: pula direto sem apertar a tecla');
  assert.equal(r.command, undefined, 'nenhuma tecla de recolhimento');
});

test('healer: colisao hibrida manual+pokebar com a mesma tecla e rejeitada no idle', () => {
  // Manual healPokemonHotkey='1' colide com Steelix resolvido no slot 1 ('1').
  const cfg = healerCfg({ healer: { healPokemonHotkey: '1', returnPokemonHotkey: '' } });
  const engine = createSafeHealerCycle(cfg);
  const f = { healthPercent: 40, roster: [
    { slot: 1, name: 'Steelix', healthPercent: 90 }, { slot: 2, name: 'Blissey', healthPercent: 90 }],
    activeSlot: 1, ownPokemon: steelix,
    clientHotkeys: { available: true, pokebar: { 1: '1', 2: '2' } }, creaturesAvailable: true };
  assert.equal(engine.enabled(false, f), false);
  assert.equal(engine.step(f, 0, { count: 0, seq: 1, fresh: true, canSwitchByName: false, canStart: true }), null);
});

/* ------------------------------------------------------------------ *
 * healer-model: resolvedPokebarKey + autoPlan com hotkeys auto
 * ------------------------------------------------------------------ */
test('healer-model: resolvedPokebarKey e autoPlan com Pokebar auto e returnPokemonName vazio', () => {
  const session = { pid: 7, online: true, ageMs: 4000, telemetry: {
    nativeVerified: true, pulseVersion: 3, mode: 'chain', intervalMs: 5000,
    roster: [{ slot: 1, name: 'Steelix' }, { slot: 2, name: 'Blissey' }],
    activeSlot: 1, ownPokemon: { name: 'Steelix', healthPercent: 90 },
    clientHotkeys: { available: true, pokebar: { 1: '1', 2: '2' } } } };
  assert.deepEqual(model.resolvedPokebarKey(session, 'Blissey'), { slot: 2, key: '2' });
  assert.equal(model.resolvedPokebarKey(session, 'Nope'), null);
  const config = { healer: { healHpPercent: 45, healPokemonName: 'Blissey', returnPokemonName: '',
    healPokemonHotkey: '', returnPokemonHotkey: '' },
    target: { autoRevive: { hotkey: 'f' } }, tools: {} };
  const runtime = { modules: ['healer'], paused: false, pid: 7 };
  const plan = model.autoPlan(config, session, runtime);
  assert.ok(plan && plan.pid === 7, 'autoHunter + teclas da Pokebar efetivas: plano valido');
});
