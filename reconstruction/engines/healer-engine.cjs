'use strict';

const { normalizeName, activePokemon, Cooldown, textFits } = require('./shared.cjs');
const { resolvePokebarHotkeyForPokemon, normalizeKeySpec } = require('../client-hotkeys.cjs');

const MEDICINE_RETRY_MS = 1500;
const HEAL_RETRY_MS = 1000;
const POTION_RETRY_MS = 1500;

/* Chave CANONICA de comparacao de hotkey: usa normalizeKeySpec (ordem de
 * modificadores ctrl<alt<shift, minusculo) e cai num fallback simples quando o
 * spec nao e' estritamente uma tecla fisica (ex.: manual arbitrario). */
function canonicalKey(value) {
  const normalized = normalizeKeySpec(value);
  if (normalized) return normalized;
  return String(value ?? '').trim().toLowerCase().replace(/\s+/gu, '');
}

/* Tecla de troca EFETIVA para um Pokemon: manual preenchida tem prioridade;
 * senao, resolve pela Pokebar a partir do roster + clientHotkeys do frame.
 * (Se a Pokebar for reordenada no meio da hunt, o slot novo e' seguido aqui.) */
function resolveSwapHotkey(frame, pokemonName, manualKey) {
  const manual = String(manualKey ?? '').trim();
  if (manual) return manual;
  const resolved = resolvePokebarHotkeyForPokemon(
    frame?.roster, pokemonName, frame?.clientHotkeys?.pokebar);
  return resolved.key || '';
}

function itemCommand(item, hotkey, slot, keyboardOnly = false) {
  const key = typeof hotkey === 'string' ? hotkey.trim() : '';
  if (key) return { name: 'hotkey', parameter: key };
  if (!keyboardOnly && item === 'potion' && Number.isInteger(slot) && slot >= 1 && slot <= 50) {
    return { name: 'potion', parameter: slot };
  }
  return null;
}

function rosterMatches(telemetry, name) {
  const wanted = normalizeName(name);
  if (!wanted) return null;
  const matches = (Array.isArray(telemetry?.roster) ? telemetry.roster : [])
    .filter(entry => entry && normalizeName(entry.name) === wanted);
  return matches.length === 1 ? matches[0] : null;
}

function createHealerEngine(config, options = {}) {
  const healer = config?.healer || {};
  const hoenn = config?.hoenn || {};
  const state = { potionAt: new Cooldown(), medicineAt: new Cooldown(), healAt: new Cooldown(),
    resetAt: new Cooldown(), switchAt: new Cooldown(), blocked: new Set(), healPokemon: null, switchingTo: null };
  const canSend = (name, parameter) => !options.canSend || options.canSend(name, parameter);

  function hotkeyChannel(prefix, hotkey, actionBar) {
    const command = itemCommand(prefix, hotkey, actionBar, options.keyboardOnly);
    if (!command) {
      state.blocked.add(prefix + '-channel-missing');
      return null;
    }
    if (command.name === 'hotkey') {
      const text = command.parameter;
      if (options.keyboardOnly && !/^(?:f(?:[1-9]|1[0-2])|[a-z0-9])$/iu.test(text)) {
        state.blocked.add(prefix + '-keyboard-channel-unsupported'); return null;
      }
      if (Buffer.byteLength(text, 'utf8') > 255) {
        state.blocked.add(prefix + '-hotkey-too-long');
        return null;
      }
    }
    return canSend(command.name, command.parameter) ? command : null;
  }

  function step(telemetry, sink, now) {
    const emitted = [];
    const send = (name, parameter, extra, cooldown) => {
      sink.command(name, parameter, extra); emitted.push([name, parameter]); state.pendingCooldown = cooldown;
    };
    const done = action => ({ action, emitted, waiting: Boolean(state.switchingTo) || telemetry.isSwitching === true || telemetry.switchPending === true, blocked: [...state.blocked] });
    const health = telemetry.healthPercent;
    const hasHealth = Number.isFinite(health) && health >= 0 && health <= 100;
    const pokemonHealth = telemetry.ownPokemon?.healthPercent;

    if (Number.isFinite(pokemonHealth) && pokemonHealth > 0 && pokemonHealth <= 100
        && Number(hoenn.potionHpPercent) > 0 && pokemonHealth <= Number(hoenn.potionHpPercent)
        && state.potionAt.ready(now, Math.max(0, Number(hoenn.potionCooldownMs) || POTION_RETRY_MS))) {
      const channel = hotkeyChannel('potion', hoenn.potionHotkey, hoenn.potionActionBar);
      if (channel) { send(channel.name, channel.parameter, undefined, state.potionAt); state.potionAt.use(now); return done('heal'); }
    }

    const conditions = Array.isArray(telemetry.conditions) ? telemetry.conditions : [];
    const hasConditions = conditions.length > 0;
    if (hasConditions && hoenn.useMedicine === true && state.medicineAt.ready(now, MEDICINE_RETRY_MS)) {
      const channel = hotkeyChannel('medicine', hoenn.medicineHotkey, hoenn.medicineActionBar);
      if (channel) { send(channel.name, channel.parameter, undefined, state.medicineAt); state.medicineAt.use(now); return done('heal'); }
    }

    if (hasConditions) {
      state.blocked.add('combat-pokemon-debuffed');
      return done('idle');
    }

    const isSwitching = telemetry.isSwitching === true || telemetry.switchPending === true;
    if (state.switchingTo) {
      if (activePokemon(telemetry, state.switchingTo)) state.switchingTo = null;
      else return done('heal');
    }
    if (isSwitching) {
      return done('heal');
    }

    if (Number(healer.healHpPercent) > 0 && hasHealth && health <= Number(healer.healHpPercent)) {
      /* Um Pokemon esta' curado se a identidade dele for conhecida. Isso vem de
       * duas fontes, em ordem:
       *
       *   1. `roster` — a pokebar do jogo (nome + uuid por slot). Fonte completa,
       *      permite escolher QUAL Pokemon curar.
       *   2. `ownPokemon` — o Pokemon invocado no mapa. Fonte parcial: so' cobre
       *      o ativo, mas e' o unico que existe quando a DLL nao publica roster.
       *
       * ANTES: o fallback (2) so' valia com `keyboardOnly`, entao em modo nativo
       * com `roster: []` o healer travava em 'heal-pokemon-unresolved' e nunca
       * curava. Medido: nossa pka_native.dll publica roster vazio (hardcoded).
       *
       * AGORA: (2) vale tambem em modo nativo, SEMPRE que o nome configurado for
       * compativel. Ainda exige que `healPokemonName` case com o Pokemon ativo
       * quando configurado — nao cura o Pokemon errado por engano. */
      const ownName = telemetry?.ownPokemon?.name;
      const ownCompatible = ownName
        && (!healer.healPokemonName || normalizeName(ownName) === normalizeName(healer.healPokemonName));
      const pokemon = rosterMatches(telemetry, healer.healPokemonName)
        || (ownCompatible ? { name: ownName, uuid: telemetry?.ownPokemon?.uuid } : null);
      if (!pokemon) state.blocked.add('heal-pokemon-unresolved');
      else if (options.keyboardOnly && (!activePokemon(telemetry, pokemon.name)
          && (!telemetry?.ownPokemon || normalizeName(telemetry.ownPokemon.name) !== normalizeName(pokemon.name)))) {
        state.blocked.add('keyboard-heal-requires-active-pokemon');
      }
      else if (options.switchBeforeHeal && !activePokemon(telemetry, pokemon.name)
          && !(ownCompatible && !telemetry.roster?.length)) {
        if (state.switchAt.ready(now, HEAL_RETRY_MS)) {
          state.switchingTo = pokemon.name;
          send('switchPokemon', textFits(pokemon.name, 255, 'Nome do Pokemon'), undefined, state.switchAt);
          state.switchAt.use(now);
        }
        return done('heal');
      }
      else if (Number.isInteger(healer.healMoveSlot) && healer.healMoveSlot >= 1 && state.healAt.ready(now, HEAL_RETRY_MS)
          && canSend('talk', 'm' + healer.healMoveSlot)) {
        state.healPokemon = pokemon;
        send('talk', 'm' + healer.healMoveSlot, pokemon.uuid ? { expectedUuid: pokemon.uuid } : undefined, state.healAt);
        state.healAt.use(now);
        return done('heal');
      }
    }

    if (state.healPokemon && (!options.switchBeforeHeal || (hasHealth && health > Number(healer.healHpPercent)))
        && Number.isInteger(healer.healResetSlot) && healer.healResetSlot > 0
        && healer.healResetSlot !== healer.healMoveSlot && state.resetAt.ready(now, HEAL_RETRY_MS)
        && canSend('talk', 'm' + healer.healResetSlot)) {
      send('talk', 'm' + healer.healResetSlot, state.healPokemon.uuid ? { expectedUuid: state.healPokemon.uuid } : undefined, state.resetAt);
      state.resetAt.use(now);
      state.healPokemon = null;
      return done('heal');
    }

    if (state.healPokemon && hasHealth && health > Number(healer.healHpPercent)) {
      state.healPokemon = null;
    }

    if (state.healPokemon === null && typeof healer.returnPokemonName === 'string' && healer.returnPokemonName.trim()
        && state.switchAt.ready(now, HEAL_RETRY_MS)) {
      const back = rosterMatches(telemetry, healer.returnPokemonName);
      if (back && normalizeName(back.name) !== normalizeName(telemetry.pokemonName)) {
        if (options.keyboardOnly) {
          state.blocked.add('keyboard-pokemon-switch-unsupported'); return done('idle');
        }
        state.switchingTo = back.name;
        send('switchPokemon', textFits(back.name, 255, 'Nome do Pokemon'), undefined, state.switchAt);
        state.switchAt.use(now);
        return done('heal');
      }
    }

    return done('idle');
  }

  return {
    step,
    recordDispatch(timestamp) {
      if (!Number.isFinite(timestamp)) throw Error('Registro de cura invalido.');
      state.pendingCooldown?.use(timestamp); state.pendingCooldown = null;
    },
    reset() { Object.assign(state, { potionAt: new Cooldown(), medicineAt: new Cooldown(), healAt: new Cooldown(),
      resetAt: new Cooldown(), switchAt: new Cooldown(), healPokemon: null, switchingTo: null, pendingCooldown: null }); },
    get state() { return { blocked: [...state.blocked], healing: state.healPokemon !== null || state.switchingTo !== null }; },
  };
}

const CLEAR_TIMEOUT_MS = 45000;
const SWAP_TIMEOUT_MS = 12000;
const REVIVE_SETTLE_MS = 450;
const RECOVERY_COOLDOWN_MS = 15000;

function healerSequenceSettings(config) {
  const fields = config?.healer || {};
  const healerName = String(fields.healPokemonName ?? '').trim();
  const hunterName = String(fields.returnPokemonName ?? '').trim();
  const reviveKey = String(config?.target?.autoRevive?.hotkey ?? '').trim();
  const healerKey = String(fields.healPokemonHotkey ?? '').trim();
  const hunterKey = String(fields.returnPokemonHotkey ?? '').trim();
  const threshold = Number(fields.healHpPercent);
  /* `hunterName === ''` = autoHunter: o caca ativo da hunt e' resolvido no frame.
   * So' rejeita igualdade quando o hunter for declarado e igual ao healer. */
  const autoHunter = hunterName === '';
  if (!(threshold > 0 && threshold <= 100) || !healerName
      || (!autoHunter && normalizeName(healerName) === normalizeName(hunterName))
      || !Number.isInteger(fields.healMoveSlot) || fields.healMoveSlot < 1 || fields.healMoveSlot > 100
      || !reviveKey) return null;
  return {
    healerName, hunterName, autoHunter, healerKey, hunterKey, reviveKey, threshold,
    move: 'm' + fields.healMoveSlot,
    resolveMs: Number.isInteger(fields.healResolveMs) ? Math.max(500, Math.min(15000, fields.healResolveMs)) : 1500,
  };
}

function observedPokemon(frame, name, requireAlive = true) {
  if (frame.isSwitching || frame.switchPending) return false;
  const own = frame.ownPokemon;
  if (own) return normalizeName(own.name) === normalizeName(name) && (!requireAlive || own.healthPercent !== 0);
  return Boolean(activePokemon(frame, name));
}

function createSafeHealerCycle(config) {
  const setup = healerSequenceSettings(config);
  let phase, due, deadline, swapSeq, lastCount, finishedSeq, cooldownUntil, failed;
  /* Nome do caca travado (latch) quando `autoHunter`: resolvido do proprio
   * Pokemon ativo na 1a entrada na cura, mantido ate' reset/finish. */
  let latchedHunterName = null;
  /* Tecla do caca travada (autoHunter/roster que some no meio da cura). */
  let latchedHunterKey = '';

  function reset() {
    phase = 'idle';
    due = deadline = cooldownUntil = 0;
    swapSeq = lastCount = finishedSeq = null;
    failed = false;
    latchedHunterName = null;
    latchedHunterKey = '';
  }
  reset();

  /* Nome do caca corrente: declarado ou (autoHunter) o Pokemon ativo do frame. */
  function hunterNameFor(frame) {
    if (!setup.autoHunter) return setup.hunterName;
    if (latchedHunterName) return latchedHunterName;
    const own = frame?.ownPokemon;
    if (own && typeof own.name === 'string' && own.name.trim()
        && (own.healthPercent === undefined || own.healthPercent !== 0)) return own.name.trim();
    const slot = frame?.activeSlot;
    const entry = (Array.isArray(frame?.roster) ? frame.roster : [])
      .find(e => e && Number.isInteger(e.slot) && e.slot === slot && typeof e.name === 'string' && e.name.trim()
        && (e.healthPercent === undefined || e.healthPercent !== 0));
    return entry ? entry.name.trim() : '';
  }

  function enabled(canSwitchByName, frame = null) {
    if (!setup) return false;
    if (setup.autoHunter && frame) {
      const hunterName = hunterNameFor(frame);
      if (!hunterName || normalizeName(hunterName) === normalizeName(setup.healerName)) return false;
    }
    if ((setup.healerKey && setup.hunterKey) || canSwitchByName) return true;
    if (!frame) return false;
    const hKey = resolveSwapHotkey(frame, setup.healerName, setup.healerKey);
    const hunterName = hunterNameFor(frame);
    if (!hunterName || normalizeName(hunterName) === normalizeName(setup.healerName)) return false;
    const rKey = resolveSwapHotkey(frame, hunterName, setup.hunterKey);
    return Boolean(hKey && rKey && canonicalKey(hKey) !== canonicalKey(rKey));
  }

  function finish(seq, now, recovery = false) {
    phase = 'idle';
    failed = false;
    latchedHunterName = null;
    latchedHunterKey = '';
    finishedSeq = Number.isInteger(seq) ? seq : null;
    cooldownUntil = now + (recovery || finishedSeq === null ? RECOVERY_COOLDOWN_MS : 0);
    return { phase: recovery ? 'healer-aborted' : 'healer-finished' };
  }

  function clear(now, count) {
    phase = 'healer-clearing';
    due = now;
    deadline = now + CLEAR_TIMEOUT_MS;
    lastCount = Number.isInteger(count) ? count : null;
    failed = false;
    return { phase };
  }

  /* Dispara a troca. `key` e' a tecla JA' resolvida no momento do disparo (manual
   * tem prioridade; senao Pokebar do frame). Sem tecla, cai em `switchPokemon`. */
  function swap(name, key, next, seq, now, stage = phase) {
    phase = next;
    swapSeq = Number.isInteger(seq) ? seq : null;
    deadline = now + SWAP_TIMEOUT_MS;
    return { phase: stage, command: key ? { name: 'hotkey', parameter: key } : { name: 'switchPokemon', parameter: name } };
  }

  /* Healer desmaiado no roster: NAO iniciar (curar um Pokemon morto nao ajuda e
   * travaria o ciclo). Nunca bloqueia quando `healthPercent == null`. */
  function healerDead(frame) {
    const entry = rosterMatches(frame, setup.healerName);
    return Boolean(entry && entry.healthPercent === 0);
  }

  function step(frame, now, { count, seq, fresh, canSwitchByName, canStart }) {
    if (!setup) return null;
    /* `enabled` so' barra o INICIO. Ciclo JA' iniciado continua ate' recuperar
     * ou expirar o `deadline` (nunca estaciona se roster/hotkeys sumirem). */
    if (phase === 'idle' && !enabled(canSwitchByName, frame)) return null;
    const hp = frame.healthPercent;
    if (phase === 'idle') {
      if (!fresh || now < cooldownUntil || (finishedSeq !== null && (!Number.isInteger(seq) || seq <= finishedSeq))
          || !(Number.isFinite(hp) && hp > 0 && hp <= setup.threshold)) return null;
      if (healerDead(frame)) return null;
      const hunterName = hunterNameFor(frame);
      /* Precisa de um caca valido e diferente do healer para o ciclo fazer sentido. */
      if (!hunterName || normalizeName(hunterName) === normalizeName(setup.healerName)) return null;
      /* Teclas efetivas: manual OU resolvida pela Pokebar. Sem nenhuma, exige roster. */
      const healerKey = resolveSwapHotkey(frame, setup.healerName, setup.healerKey);
      const hunterKey = resolveSwapHotkey(frame, hunterName, setup.hunterKey);
      if (healerKey && hunterKey && canonicalKey(healerKey) === canonicalKey(hunterKey)) return null;
      if (!healerKey && !rosterMatches(frame, setup.healerName)) return null;
      if (!hunterKey && !rosterMatches(frame, hunterName)) return null;
      if (setup.autoHunter) latchedHunterName = hunterName;
      if (hunterKey) latchedHunterKey = hunterKey;
      clear(now, count);
    }

    const activeHunterName = hunterNameFor(frame);
    const healerKey = resolveSwapHotkey(frame, setup.healerName, setup.healerKey);
    const hunterKeyRaw = resolveSwapHotkey(frame, activeHunterName, setup.hunterKey);
    if (hunterKeyRaw) latchedHunterKey = hunterKeyRaw;
    const hunterKey = hunterKeyRaw || latchedHunterKey;
    /* Via valida de volta ao caca: tecla (resolvida ou latched) OU switchPokemon
     * por nome com o roster confirmando o caca. */
    const hunterReturnAvailable = Boolean(hunterKey)
      || Boolean(canSwitchByName && activeHunterName && rosterMatches(frame, activeHunterName));

    if (phase === 'healer-clearing') {
      if (Number.isInteger(count) && (lastCount === null || count < lastCount)) deadline = now + CLEAR_TIMEOUT_MS;
      if (Number.isInteger(count)) lastCount = count;
      if (now >= deadline) return finish(seq, now, true);
      /* HP do treinador ja' recuperou durante a espera/respawn: nao ha o que
       * curar. Com o caca ativo (nunca trocamos para o healer, ou ja'
       * voltamos), encerra LIMPO em vez de reentrar em `healer-clearing` com
       * HP cheio (bug medido no log real: `01:47:41..01:47:56` com hp 100%).
       * Se o healer ainda estiver fora na arena, primeiro traz o caca de
       * volta (`recover-hunter`) e so' entao finaliza limpo. */
      if (Number.isFinite(hp) && hp > setup.threshold) {
        if (observedPokemon(frame, activeHunterName)) return finish(seq, now, false);
        if (observedPokemon(frame, setup.healerName) && hunterReturnAvailable) {
          return swap(activeHunterName, hunterKey, 'recover-hunter', seq, now, 'recover-hunter');
        }
      }
      if (count !== 0 || !canStart) return { phase };
      /* REVALIDACAO antes de apertar a tecla da healer. */
      if (healerDead(frame)) return finish(seq, now, true);
      if (healerKey && hunterKey && canonicalKey(healerKey) === canonicalKey(hunterKey)) return finish(seq, now, true);
      const healerReachable = Boolean(healerKey) || Boolean(canSwitchByName && rosterMatches(frame, setup.healerName));
      if (!healerReachable) return finish(seq, now, true);
      if (observedPokemon(frame, setup.healerName)) {
        phase = 'cast-heal';
        swapSeq = null;
        deadline = now + SWAP_TIMEOUT_MS;
      } else {
        return swap(setup.healerName, healerKey, 'cast-heal', seq, now, 'swap-to-healer');
      }
    }

    const observedAfterSwap = swapSeq === null || (Number.isInteger(seq) && seq > swapSeq);
    if (phase === 'recover-hunter') {
      if (observedAfterSwap && observedPokemon(frame, activeHunterName)) {
        /* Hunter ja' voltou com HP acima do limiar: cura nao e' mais
         * necessaria. Encerra LIMPO, sem reentrar em `healer-clearing`. */
        if (Number.isFinite(hp) && hp > setup.threshold) return finish(seq, now, false);
        return count > 0 ? clear(now, count) : finish(seq, now, true);
      }
      return now >= deadline ? finish(seq, now, true) : { phase };
    }
    if (phase === 'healer-finish') {
      if (now < due) return { phase };
      return finish(seq, now);
    }
    /* Uma troca recusada pode ter deixado o caçador no lugar. Antes de
     * apertar sua tecla de novo, dê à próxima amostra chance de confirmar. */
    if (failed && phase === 'cast-heal' && !observedAfterSwap && now < deadline) {
      return { phase: 'recover-hunter' };
    }
    if (failed || now >= deadline || (fresh && Number.isInteger(count) && count > 0)) {
      failed = false;
      if (observedAfterSwap && observedPokemon(frame, activeHunterName)) {
        /* Aborto de volta ao hunter com HP ja' cheio: encerra limpo. */
        if (Number.isFinite(hp) && hp > setup.threshold) return finish(seq, now, false);
        return count > 0 ? clear(now, count) : finish(seq, now, true);
      }
      if (!hunterReturnAvailable) {
        return now >= deadline ? finish(seq, now, true) : { phase };
      }
      return swap(activeHunterName, hunterKey, 'recover-hunter', seq, now, 'recover-hunter');
    }
    if (count !== 0 || now < due) return { phase };

    if (phase === 'cast-heal' && observedAfterSwap && observedPokemon(frame, setup.healerName)) {
      phase = 'revive-healer';
      due = now + setup.resolveMs;
      deadline = due + SWAP_TIMEOUT_MS;
      return { phase: 'cast-heal', command: { name: 'talk', parameter: setup.move } };
    }
    if (phase === 'revive-healer' && observedPokemon(frame, setup.healerName, false)) {
      phase = 'swap-to-hunter';
      due = now + REVIVE_SETTLE_MS;
      return { phase: 'revive-healer', command: { name: 'hotkey', parameter: setup.reviveKey } };
    }
    if (phase === 'swap-to-hunter') {
      /* ANTI-RECOLHIMENTO: se o caca JA' esta' ativo/observado, nao apertar a
       * tecla do caca (recolheria a ball). Pula direto para `revive-hunter`. */
      if (observedPokemon(frame, activeHunterName)) {
        phase = 'revive-hunter';
        swapSeq = null;
        deadline = now + SWAP_TIMEOUT_MS;
        return { phase: 'revive-hunter' };
      }
      /* Sem via de volta: aguarda deadline e encerra limpo. */
      if (!hunterReturnAvailable) return now >= deadline ? finish(seq, now, true) : { phase };
      return swap(activeHunterName, hunterKey, 'revive-hunter', seq, now);
    }
    if (phase === 'revive-hunter' && observedAfterSwap && observedPokemon(frame, activeHunterName)) {
      phase = 'healer-finish';
      due = now + REVIVE_SETTLE_MS;
      return { phase: 'revive-hunter', command: { name: 'hotkey', parameter: setup.reviveKey } };
    }
    /* revive-hunter sem confirmacao: se deadline venceu e nao ha via, encerra limpo. */
    if (phase === 'revive-hunter' && now >= deadline && !hunterReturnAvailable) return finish(seq, now, true);
    return { phase };
  }

  return {
    enabled, reset, step,
    recordDispatch(stage, now) {
      if (stage === 'cast-heal') due = now + setup.resolveMs;
      else if (stage === 'revive-healer' || stage === 'revive-hunter') due = now + REVIVE_SETTLE_MS;
      else return;
      deadline = due + SWAP_TIMEOUT_MS;
    },
    reject() { if (phase === 'healer-finish') phase = 'revive-hunter'; failed = true; },
    get phase() { return phase; },
    get clearing() { return phase === 'healer-clearing'; },
    get switching() { return phase !== 'idle' && phase !== 'healer-clearing'; },
  };
}

module.exports = { createHealerEngine, createSafeHealerCycle, healerSequenceSettings,
  resolveSwapHotkey, itemCommand, rosterMatches, MEDICINE_RETRY_MS, HEAL_RETRY_MS, POTION_RETRY_MS };
