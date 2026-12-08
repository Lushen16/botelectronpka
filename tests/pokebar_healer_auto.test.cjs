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
  '    pokemonProfile:',
  '      DEFENSIVE_MODE:',
  '        keys:',
  '          chatDisabled:',
  '            primaryKey:',
  '              key: MouseX1',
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
  assert.equal(r.defensiveMode, 'mousex1');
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


/* ============================================================================
 * PACOTE DE BLINDAGEM (Corte 2) — testes discriminantes.
 * ========================================================================== */

test('blindagem 1: ciclo end-to-end apenas com Pokebar auto', () => {
  const engine = createSafeHealerCycle(healerCfg());
  const opts = (seq) => ({ count: 0, seq, fresh: true, canSwitchByName: false, canStart: true });
  const frame = (own, seq) => ({ healthPercent: 40, roster: [
    { slot: 1, name: 'Steelix', healthPercent: 90 }, { slot: 2, name: 'Blissey', healthPercent: 90 }],
    activeSlot: own.name === 'Blissey' ? 2 : 1, ownPokemon: own,
    clientHotkeys: { available: true, pokebar: { 1: '1', 2: '2' } }, creaturesAvailable: true });
  const r1 = engine.step(frame(steelix, 1), 0, opts(1));
  assert.deepEqual(r1.command, { name: 'hotkey', parameter: '2' }, 'swap-to-healer pela Pokebar');
  const r2 = engine.step(frame(blissey, 2), 100, opts(2));
  assert.deepEqual(r2.command, { name: 'talk', parameter: 'm5' }, 'cast-heal');
  const r3 = engine.step(frame(blissey, 3), 3500, opts(3));
  assert.deepEqual(r3.command, { name: 'hotkey', parameter: 'f' }, 'revive-healer');
  const r4 = engine.step(frame(blissey, 4), 4600, opts(4));
  assert.equal(r4.phase, 'swap-to-hunter');
  assert.deepEqual(r4.command, { name: 'hotkey', parameter: '1' }, 'swap-to-hunter pela tecla do Steelix');
  const r5 = engine.step(frame(steelix, 5), 5700, opts(5));
  assert.deepEqual(r5.command, { name: 'hotkey', parameter: 'f' }, 'revive-hunter');
  const r6 = engine.step(frame(steelix, 6), 6800, opts(6));
  assert.ok(r6.phase === 'healer-finish' || r6.phase === 'healer-finished', 'termina');
});

test('blindagem 2: autoHunter volta ao Steelix e finaliza', () => {
  const engine = createSafeHealerCycle(healerCfg({ healer: { returnPokemonName: '' } }));
  const opts = (seq) => ({ count: 0, seq, fresh: true, canSwitchByName: false, canStart: true });
  const frame = (own, seq) => ({ healthPercent: 40, roster: [
    { slot: 1, name: 'Steelix', healthPercent: 90 }, { slot: 2, name: 'Blissey', healthPercent: 90 }],
    activeSlot: own.name === 'Blissey' ? 2 : 1, ownPokemon: own,
    clientHotkeys: { available: true, pokebar: { 1: '1', 2: '2' } }, creaturesAvailable: true });
  const r1 = engine.step(frame(steelix, 1), 0, opts(1));
  assert.equal(r1.command.parameter, '2', 'autoHunter trava Steelix e puxa Blissey');
  engine.step(frame(blissey, 2), 100, opts(2));
  engine.step(frame(blissey, 3), 3500, opts(3));
  const r4 = engine.step(frame(blissey, 4), 4600, opts(4));
  assert.deepEqual(r4.command, { name: 'hotkey', parameter: '1' }, 'volta ao Steelix (autoHunter latched)');
});

test('blindagem 3: perda de roster+clientHotkeys apos cast-heal -> retorna via latchedHunterKey ou expira limpo', () => {
  const engine = createSafeHealerCycle(healerCfg());
  const opts = (seq) => ({ count: 0, seq, fresh: true, canSwitchByName: false, canStart: true });
  const full = (own) => ({ healthPercent: 40, roster: [
    { slot: 1, name: 'Steelix', healthPercent: 90 }, { slot: 2, name: 'Blissey', healthPercent: 90 }],
    activeSlot: own.name === 'Blissey' ? 2 : 1, ownPokemon: own,
    clientHotkeys: { available: true, pokebar: { 1: '1', 2: '2' } }, creaturesAvailable: true });
  engine.step(full(steelix), 0, opts(1));
  engine.step(full(blissey), 100, opts(2));
  engine.step(full(blissey), 3500, opts(3));
  const lost = () => ({ healthPercent: 40, roster: undefined, activeSlot: 2, ownPokemon: blissey,
    clientHotkeys: undefined, creaturesAvailable: true });
  const r4 = engine.step(lost(), 4600, opts(4));
  assert.ok(r4 && r4.phase, 'ciclo continua sem roster/hotkeys');
  if (r4.command) assert.equal(r4.command.parameter, '1', 'usa latchedHunterKey');
  const r5 = engine.step(lost(), 20000, opts(5));
  assert.ok(['healer-aborted', 'healer-finished', 'revive-hunter', 'healer-finish', 'swap-to-hunter', 'recover-hunter'].includes(r5.phase),
    'nao estaciona (segue retornando via latched ou encerra): ' + JSON.stringify(r5));
  assert.notEqual(r5.phase, 'revive-healer', 'nunca estaciona em revive-healer');
});

test('blindagem 4: healer HP0 aborta; colisao de tecla aborta; autoHunter ignora activeSlot HP0', () => {
  const e1 = createSafeHealerCycle(healerCfg());
  const f = (roster) => ({ healthPercent: 40, roster, activeSlot: 1, ownPokemon: steelix,
    clientHotkeys: { available: true, pokebar: { 1: '1', 2: '2' } }, creaturesAvailable: true });
  e1.step(f([{ slot: 1, name: 'Steelix', healthPercent: 90 }, { slot: 2, name: 'Blissey', healthPercent: 90 }]), 0,
    { count: 2, seq: 1, fresh: true, canSwitchByName: false, canStart: true });
  const deadHealer = e1.step(f([{ slot: 1, name: 'Steelix', healthPercent: 90 }, { slot: 2, name: 'Blissey', healthPercent: 0 }]), 100,
    { count: 0, seq: 2, fresh: true, canSwitchByName: false, canStart: true });
  assert.equal(deadHealer.phase, 'healer-aborted', 'healer morto: aborta');
  assert.equal(deadHealer.command, undefined, 'sem apertar tecla');

  const e2 = createSafeHealerCycle(healerCfg());
  const collideStart = () => ({ healthPercent: 40,
    roster: [{ slot: 1, name: 'Steelix', healthPercent: 90 }, { slot: 2, name: 'Blissey', healthPercent: 90 }],
    activeSlot: 1, ownPokemon: steelix,
    clientHotkeys: { available: true, pokebar: { 1: '1', 2: '2' } }, creaturesAvailable: true });
  // Colisao DINAMICA: comeca distinto (1,2) e a Pokebar passa a colidir (5,5) no clearing.
  e2.step(collideStart(), 0, { count: 2, seq: 1, fresh: true, canSwitchByName: false, canStart: true });
  const collideNow = () => ({ healthPercent: 40,
    roster: [{ slot: 1, name: 'Steelix', healthPercent: 90 }, { slot: 2, name: 'Blissey', healthPercent: 90 }],
    activeSlot: 1, ownPokemon: steelix,
    clientHotkeys: { available: true, pokebar: { 1: '5', 2: '5' } }, creaturesAvailable: true });
  const aborted = e2.step(collideNow(), 100, { count: 0, seq: 2, fresh: true, canSwitchByName: false, canStart: true });
  assert.equal(aborted.phase, 'healer-aborted', 'colisao dinamica de tecla: aborta');
  assert.equal(aborted.command, undefined);

  const e3 = createSafeHealerCycle(healerCfg({ healer: { returnPokemonName: '' } }));
  const deadActive = { healthPercent: 40,
    roster: [{ slot: 1, name: 'Steelix', healthPercent: 0 }, { slot: 2, name: 'Blissey', healthPercent: 90 }],
    activeSlot: 1, ownPokemon: null,
    clientHotkeys: { available: true, pokebar: { 1: '1', 2: '2' } }, creaturesAvailable: true };
  assert.equal(e3.step(deadActive, 0, { count: 0, seq: 1, fresh: true, canSwitchByName: false, canStart: true }), null,
    'activeSlot HP0 nao vira hunter');
});

test('blindagem 5: switchPokemon direto com canDispatch false cancela; activeSlot HP0 nao retorna noop', async () => {
  const provider = fakeProvider();
  const sink = potionSink();
  const adapter = await openChainAdapter({ pid: 42, provider, sink, clientHotkeysLoader: mockLoader() });
  provider.emit(frame());
  const cancelled = await adapter.command('switchPokemon', 'Blissey', { canDispatch: () => false });
  assert.equal(cancelled.cancelled, true);
  assert.deepEqual(sink.calls, [], 'nao chama sink.potion');
  provider.emit(frame({ activeSlot: 2,
    roster: [{ slot: 1, name: 'Steelix', healthPercent: 100 }, { slot: 2, name: 'Blissey', healthPercent: 0 }],
    ownPokemon: { id: 8, name: 'Blissey', pos: pos(10), healthPercent: 0 } }));
  const ack = await adapter.command('switchPokemon', 'Blissey', {});
  assert.notEqual(ack.noopAlreadyActive, true, 'Pokemon desmaiado nao vira noop');
  assert.equal(ack.delivered, true, 'troca disparada');
  await adapter.close();
});

test('blindagem 6: normalizeKeySpec/rejeicoes, profileIndex fallback, autoPlan mesmo Pokemon', () => {
  assert.equal(clientHotkeys.normalizeKeySpec('Ctrl+Alt+Shift+1'), null, '3 modificadores rejeitado');
  assert.equal(clientHotkeys.normalizeKeySpec('Ctrl+Ctrl+1'), null, 'modificador duplicado rejeitado');
  assert.equal(clientHotkeys.normalizeKeySpec('Alt+Ctrl+1'), 'ctrl+alt+1', 'ordem canonica');
  assert.equal(clientHotkeys.normalizeKeySpec('Shift+Alt+f9'), 'alt+shift+f9');
  const only1 = [
    'hotkeysConfigSettings:', '  hotkeyProfile_1:', '    pokebarProfile:',
    '      POKEBAR_1:', '        chatDisabled: true', '        primaryKey: 1',
  ].join(String.fromCharCode(10));
  const r = clientHotkeys.parseOtmlPokebarHotkeys(only1, 5);
  assert.equal(r.profileIndex, 1, 'fallback publica profileIndex 1');
  const session = { pid: 7, online: true, ageMs: 4000, telemetry: {
    nativeVerified: true, pulseVersion: 3, mode: 'chain', intervalMs: 5000,
    roster: [{ slot: 1, name: 'Steelix' }], activeSlot: 1, ownPokemon: { name: 'Steelix', healthPercent: 90 },
    clientHotkeys: { available: true, pokebar: { 1: '1' } } } };
const cfg = { healer: { healHpPercent: 45, healPokemonName: 'Steelix', returnPokemonName: 'Steelix',
    healPokemonHotkey: '', returnPokemonHotkey: '' }, target: { autoRevive: { hotkey: 'f' } }, tools: {} };
  assert.equal(model.autoPlan(cfg, session, { modules: ['healer'], paused: false, pid: 7 }), null,
    'healPokemonName === returnPokemonName -> null');
});

test('blindagem 7: createFrameAutomation nao estaciona com perda mid-heal e recover-hunter nao spamma', () => {
  const automation = createFrameAutomation(healerCfg(), ['walker', 'target', 'healer']);
  const ctx = { walkerActive: true, canSwitchPokemon: false };
  const s1 = automation.tick(rpcFrame(1, 40, steelix), 0, ctx);
  assert.equal(s1.healerPhase, 'swap-to-healer');
  assert.deepEqual(s1.orders.map(o => [o.name, o.parameter]), [['potion', '2']]);
  const s2 = automation.tick(rpcFrame(2, 40, blissey, { activeSlot: 2 }), 5000, ctx);
  assert.equal(s2.healerPhase, 'cast-heal');
  const s3 = automation.tick(rpcFrame(3, 40, blissey, { activeSlot: 2 }), 10000, ctx);
  assert.equal(s3.healerPhase, 'revive-healer');
  // Perde roster + clientHotkeys no meio da cura (depois do revive-healer -> entra em recover-hunter via timeout ou latch).
  const lost = (seq) => ({ online: true, telemetry: {
    seq, tick: seq, player: { id: 1, pos: pos(10) }, position: pos(10), playerId: 1,
    nativeVerified: true, pulseVersion: 3, healthPercent: 40, ownPokemon: blissey, pokemonName: blissey.name,
    creaturesAvailable: true, creatures: [], roster: [], activeSlot: null, clientHotkeys: undefined,
  } });
  // Em swap-to-hunter, avanca usando latchedHunterKey ('1').
  const s4 = automation.tick(lost(4), 11500, ctx);
  assert.equal(s4.healerPhase, 'swap-to-hunter');
  assert.deepEqual(s4.orders.map(o => [o.name, o.parameter]), [['potion', '1']]);
  // Forca falha para entrar em recover-hunter no seq 5 sem repetir comandos antes do deadline.
  automation.rejectHealerCommand();
  const s5 = automation.tick(lost(5), 16500, ctx);
  assert.equal(s5.healerPhase, 'recover-hunter');
  assert.deepEqual(s5.orders.map(o => [o.name, o.parameter]), [['potion', '1']], 'emite 1x na entrada de recover-hunter');
  // Ticks intermediarios antes do deadline (16500 + 12000 = 28500): ZERO spam de troca!
  const s6 = automation.tick(lost(6), 21500, ctx);
  assert.equal(s6.healerPhase, 'recover-hunter');
  assert.deepEqual(s6.orders, [], 'nao spamma tecla durante espera de recover-hunter');
  const s7 = automation.tick(lost(7), 28500, ctx);
  assert.equal(s7.phase, 'healer-aborted', 'expira limpo para healer-aborted no deadline');
});

test('blindagem 8: activeSlot 2 stale enquanto ownPokemon e Steelix vivo NAO retorna noopAlreadyActive', async () => {
  const provider = fakeProvider();
  const sink = potionSink();
  const adapter = await openChainAdapter({ pid: 42, provider, sink, clientHotkeysLoader: mockLoader() });
  provider.emit(frame({
    activeSlot: 2,
    roster: [{ slot: 1, name: 'Steelix', healthPercent: 100 }, { slot: 2, name: 'Blissey', healthPercent: 100 }],
    ownPokemon: { id: 9, name: 'Steelix', pos: pos(10), healthPercent: 90 },
  }));
  const ack = await adapter.command('switchPokemon', 'Blissey', {});
  assert.notEqual(ack.noopAlreadyActive, true);
  assert.equal(ack.delivered, true);
  assert.deepEqual(sink.calls, ['2']);
  await adapter.close();
});

test('derivacao de activeSlot por ownPokemon: shared.activePokemon, model.activeEntry, autoHunter e bloqueio fainted', async () => {
  const shared = require('../reconstruction/engines/shared.cjs');
  const provider = fakeProvider();
  const sink = potionSink();
  const fullRoster = [
    { slot: 1, name: 'Squirtle', healthPercent: 100 },
    { slot: 2, name: 'Dugtrio', healthPercent: 100 },
    { slot: 3, name: 'Togepi', healthPercent: 100 },
    { slot: 4, name: 'Shiny Magnemite', healthPercent: 100 },
    { slot: 5, name: 'Pidgeot', healthPercent: 100 },
    { slot: 6, name: 'Steelix', healthPercent: 100 },
  ];
  const pokebarMap = { 1: '1', 2: '2', 3: '3', 4: '4', 5: '5', 6: '6' };
  const adapter = await openChainAdapter({
    pid: 29888,
    provider,
    sink,
    clientHotkeysLoader: () => ({ available: true, profileIndex: 1, pokebar: pokebarMap, revive: { slot: 1, key: 'f' } }),
  });

  provider.emit({
    seq: 1,
    sampledAtMs: Date.now(),
    player: { id: 1, name: 'D', hp: 35, pos: pos(10) },
    creaturesAvailable: true,
    creatures: [{ id: (8 << 28) | 1, name: 'Steelix', type: 3, healthPercent: 90, pos: pos(10) }],
    pokebarAvailable: true,
    roster: fullRoster,
  });
  const snap = adapter.getSnapshot();
  assert.equal(snap.telemetry.activeSlot, 6, 'slot 6 derivado automaticamente via ownPokemon');
  assert.equal(snap.telemetry.pokebarAvailable, true);
  const active = shared.activePokemon(snap.telemetry, 'Steelix');
  assert.ok(active && active.slot === 6, 'shared.activePokemon retorna slot 6');
  const uiActive = model.activeEntry(snap.telemetry);
  assert.ok(uiActive && uiActive.slot === 6 && uiActive.healthPercent === 90, 'healer-model.activeEntry combina slot 6 e HP vivo');

  // AutoHunter (returnPokemonName vazio) resolve Steelix (slot 6) e puxa Togepi (slot 3).
  const cfg = healerCfg({ healer: { healPokemonName: 'Togepi', returnPokemonName: '', healPokemonHotkey: '', returnPokemonHotkey: '' } });
  const cycle = createSafeHealerCycle(cfg);
  const step1 = cycle.step(snap.telemetry, 0, { count: 0, seq: 1, fresh: true, canSwitchByName: false, canStart: true });
  assert.equal(step1.phase, 'swap-to-healer');
  assert.deepEqual(step1.command, { name: 'hotkey', parameter: '3' });

  // Togepi desmaiado (healthPercent 0 na Pokebar) bloqueia inicio do ciclo.
  const faintedRoster = fullRoster.map(e => (e.slot === 3 ? { ...e, healthPercent: 0 } : e));
  provider.emit({
    seq: 2,
    sampledAtMs: Date.now(),
    player: { id: 1, name: 'D', hp: 35, pos: pos(10) },
    creaturesAvailable: true,
    creatures: [{ id: (8 << 28) | 1, name: 'Steelix', type: 3, healthPercent: 90, pos: pos(10) }],
    pokebarAvailable: true,
    roster: faintedRoster,
  });
  const cycleBlocked = createSafeHealerCycle(cfg);
  assert.equal(cycleBlocked.step(adapter.getSnapshot().telemetry, 0, { count: 0, seq: 2, fresh: true, canSwitchByName: false, canStart: true }), null);

  // Nome duplicado na Pokebar NAO chuta activeSlot.
  provider.emit({
    seq: 3,
    sampledAtMs: Date.now(),
    player: { id: 1, name: 'D', hp: 100, pos: pos(10) },
    creaturesAvailable: true,
    creatures: [{ id: (8 << 28) | 1, name: 'Steelix', type: 3, healthPercent: 90, pos: pos(10) }],
    pokebarAvailable: true,
    roster: [{ slot: 1, name: 'Steelix', healthPercent: 100 }, { slot: 6, name: 'Steelix', healthPercent: 100 }],
  });
  assert.equal(adapter.getSnapshot().telemetry.activeSlot, null, 'nome duplicado mantem activeSlot null');

  // pokebarAvailable=false com roster=[] preserva fallback [ownPokemon].
  provider.emit({
    seq: 4,
    sampledAtMs: Date.now(),
    player: { id: 1, name: 'D', hp: 100, pos: pos(10) },
    creaturesAvailable: true,
    creatures: [{ id: (8 << 28) | 1, name: 'Steelix', type: 3, healthPercent: 90, pos: pos(10) }],
    pokebarAvailable: false,
    roster: [],
  });
  const fallbackSnap = adapter.getSnapshot();
  assert.equal(fallbackSnap.telemetry.pokebarAvailable, false);
  assert.equal(fallbackSnap.telemetry.roster.length, 1);
  assert.equal(fallbackSnap.telemetry.roster[0].name, 'Steelix');

  await adapter.close();
});
