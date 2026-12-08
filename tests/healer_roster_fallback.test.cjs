'use strict';

/**
 * Healer com roster VAZIO — regressao do bug de 2026-11-12.
 *
 * CONTEXTO: nossa `pka_native.dll` publica `roster: []` (hardcoded). O healer
 * exigia `rosterMatches()` em modo nativo, entao travava em
 * `heal-pokemon-unresolved` e NUNCA curava. O fallback por `ownPokemon` so'
 * existia com `keyboardOnly`, que nao e' o modo de producao.
 *
 * Estes testes travam o comportamento novo:
 *   - roster vazio + Pokemon ativo compativel  -> CURA
 *   - roster vazio + Pokemon ativo incompativel -> NAO cura (evita curar errado)
 *   - roster valido                             -> CURA (caminho original intacto)
 *   - sem nome configurado + roster vazio       -> cura o ativo
 *   - HP saudavel                               -> nao faz nada
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { createHealerEngine } = require(path.join(__dirname, '..', 'reconstruction', 'engines', 'healer-engine.cjs'));
const healerModel = require('../reconstruction/app/ui/healer-model.js');

test('retomar com healer ativo não solicita nova ativação a cada snapshot', async () => {
  const session = { pid: 7, online: true, ageMs: 0, telemetry: { nativeVerified: true,
    pulseVersion: 3, mode: 'chain', ownPokemon: { name: 'Dugtrio', healthPercent: 60 } } };
  const config = { healer: { healHpPercent: 40, healPokemonName: 'Dugtrio' } };
  let starts = 0;
  const auto = healerModel.createAutomatic({ start: async () => { starts++; } });
  const runtime = { pid: 7, modules: ['walker'], paused: false };
  await auto.sync(config, session, runtime);
  runtime.modules.push('healer');
  for (let i = 0; i < 10; i++) {
    auto.pause();
    auto.resume(true);
    await auto.sync(config, session, runtime);
  }
  assert.equal(starts, 1);
  config.healer.healHpPercent = 45;
  await auto.sync(config, session, runtime);
  assert.equal(starts, 2);
});

test('Healer detects the observed Pokémon and accepts a fresh chain session with no roster', () => {
  const ownPokemon = { name: 'Dugtrio', healthPercent: 35 };
  const telemetry = { nativeVerified: true, pulseVersion: 3, ownPokemon, mode: 'chain', intervalMs: 5000 };
  const session = { pid: 7, online: true, ageMs: 4000, telemetry };
  const config = { healer: { healHpPercent: 40, healPokemonName: 'dugtrio', returnPokemonName: '' } };
  const runtime = { modules: [], paused: true };
  assert.deepEqual(healerModel.activeEntry(telemetry), ownPokemon);
  assert.equal(healerModel.autoPlan(config, session, runtime)?.pid, 7);
  assert.equal(healerModel.autoPlan(config, session, { modules: ['walker'], paused: true, pid: 7 }), null);
  assert.equal(healerModel.autoPlan(config, { ...session, stale: true }, runtime), null);
  assert.equal(healerModel.activeEntry({ ...telemetry, switchPending: true }), null);
});

test('Healer uses the configured skill and never sends m0 when reset is disabled', () => {
  const engine = createHealerEngine({ healer: {
    healPokemonName: 'Dugtrio', healHpPercent: 50, healMoveSlot: 5, healResetSlot: 0,
  } }, { switchBeforeHeal: true });
  const telemetry = { healthPercent: 50, ownPokemon: { name: 'Dugtrio' } };
  const sink = { command() {} };
  assert.deepEqual(engine.step(telemetry, sink, 0).emitted, [['talk', 'm5']]);
  assert.deepEqual(engine.step({ ...telemetry, healthPercent: 100 }, sink, 1000).emitted, []);
});

const CFG = {
  healer: {
    enabled: true, healHpPercent: 50, healPokemonName: 'Dugtrio',
    healMoveSlot: 5, healResetSlot: 1,
  },
};

function run(telemetry, config = CFG) {
  const emitted = [];
  const engine = createHealerEngine(config, { keyboardOnly: false });
  const result = engine.step(telemetry, { command: (n, p) => emitted.push([n, p]) }, Date.now());
  return { result, emitted };
}

test('roster vazio + Pokemon ativo compativel: healer CURA', () => {
  const { result, emitted } = run({
    healthPercent: 40,
    ownPokemon: { id: 1, name: 'Dugtrio', healthPercent: 30 },
    roster: [],
    pokemonName: 'Dugtrio',
  });
  assert.equal(result.action, 'heal');
  assert.deepEqual(emitted, [['talk', 'm5']],
    'deve curar pelo slot configurado');
  assert.deepEqual(result.blocked, [], 'nao pode bloquear com o ativo valido');
});

test('roster vazio + Pokemon ativo INCOMPATIVEL: nao cura', () => {
  const { result, emitted } = run({
    healthPercent: 40,
    ownPokemon: { id: 1, name: 'Squirtle', healthPercent: 30 },
    roster: [],
    pokemonName: 'Squirtle',
  });
  assert.equal(result.action, 'idle', 'nao pode curar o Pokemon errado');
  assert.deepEqual(emitted, []);
  assert.ok(result.blocked.includes('heal-pokemon-unresolved'));
});

test('roster valido continua funcionando', () => {
  const { result, emitted } = run({
    healthPercent: 40,
    ownPokemon: { id: 1, name: 'Outro', healthPercent: 100 },
    roster: [{ name: 'Dugtrio', uuid: 'u1', healthPercent: 30 }],
    pokemonName: 'Outro',
  });
  assert.equal(result.action, 'heal');
  assert.deepEqual(emitted, [['talk', 'm5']]);
});

test('sem healPokemonName configurado + roster vazio: cura o ativo', () => {
  const { result, emitted } = run(
    { healthPercent: 40, ownPokemon: { name: 'Qualquer' }, roster: [], pokemonName: 'Qualquer' },
    { healer: { enabled: true, healHpPercent: 50, healMoveSlot: 5 } },
  );
  assert.equal(result.action, 'heal');
  assert.deepEqual(emitted, [['talk', 'm5']]);
});

test('HP saudavel: healer nao age', () => {
  const { result, emitted } = run({
    healthPercent: 100,
    ownPokemon: { name: 'Dugtrio', healthPercent: 100 },
    roster: [],
    pokemonName: 'Dugtrio',
  });
  assert.equal(result.action, 'idle');
  assert.deepEqual(emitted, []);
});

test('roster vazio sem ownPokemon: bloqueia (nao inventa identidade)', () => {
  const { result, emitted } = run({
    healthPercent: 40,
    ownPokemon: null,
    roster: [],
    pokemonName: '',
  });
  assert.equal(result.action, 'idle');
  assert.deepEqual(emitted, []);
  assert.ok(result.blocked.includes('heal-pokemon-unresolved'));
});
