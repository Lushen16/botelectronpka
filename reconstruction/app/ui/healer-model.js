(function (root) {
  'use strict';
  const t = (value) => String(value ?? '').trim().toLowerCase();

  /* Canonicaliza uma hotkey (mesma regra de client-hotkeys.cjs / walker_input.py):
   * ate' 2 modificadores ctrl<alt<shift + tecla, minusculo, sem duplicatas.
   * Inline (sem require) para rodar no browser e no Node. */
  const MODIFIER_ORDER = ['ctrl', 'alt', 'shift'];
  const KEY_TOKEN = /^(?:[a-z0-9]|f(?:[1-9]|1[0-2]))$/u;
  function canonicalHotkey(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return '';
    if (/^mouse/iu.test(raw.trim())) return '';
    const parts = raw.trim().split('+').map((p) => p.trim().toLowerCase()).filter(Boolean);
    if (!parts.length || parts.length > 3) return '';
    const key = parts[parts.length - 1];
    if (!KEY_TOKEN.test(key)) return '';
    const mods = parts.slice(0, -1);
    const seen = new Set();
    for (const mod of mods) {
      if (!MODIFIER_ORDER.includes(mod) || seen.has(mod)) return '';
      seen.add(mod);
    }
    mods.sort((a, b) => MODIFIER_ORDER.indexOf(a) - MODIFIER_ORDER.indexOf(b));
    return [...mods, key].join('+');
  }

  /* Pokebar names a partir do roster (slots 1..6, unicos por nome). */
  function pokebarNames(roster) {
    const seen = new Set();
    const names = [];
    for (const entry of [...(Array.isArray(roster) ? roster : [])]
      .filter((e) => e && Number.isInteger(e.slot) && e.slot >= 1 && e.slot <= 6)
      .sort((a, b) => a.slot - b.slot)) {
      const name = String(entry.name ?? '').trim();
      const key = t(name);
      if (name && !seen.has(key)) { seen.add(key); names.push(name); }
    }
    return names;
  }

  function activeEntry(telemetry) {
    if (!telemetry || telemetry.isSwitching || telemetry.switchPending) return null;
    const roster = Array.isArray(telemetry.roster) ? telemetry.roster : [];
    const active = roster.find((entry) => entry && entry.slot === telemetry.activeSlot && t(entry.name));
    const own = telemetry.ownPokemon;
    if (active && (!t(telemetry.pokemonName) || t(active.name) === t(telemetry.pokemonName))) {
      return t(own?.name) === t(active.name)
        ? { ...active, healthPercent: own.healthPercent ?? active.healthPercent } : active;
    }
    return t(own?.name) ? own : null;
  }

  function nameAvailable(telemetry, name) {
    const wanted = t(name);
    if (!wanted) return false;
    const roster = Array.isArray(telemetry?.roster) ? telemetry.roster : [];
    const matches = roster.filter((entry) => t(entry?.name) === wanted);
    return matches.length === 1 || (!roster.length && t(activeEntry(telemetry)?.name) === wanted);
  }

  function detectedNames(session) {
    if (!sessionReady(session)) return [];
    const telemetry = session.telemetry;
    const roster = Array.isArray(telemetry.roster) ? telemetry.roster : [];
    const names = pokebarNames(roster);
    for (const entry of [...roster.filter((e) => e?.slot == null), activeEntry(telemetry)]) {
      const name = String(entry?.name ?? '').trim();
      if (name && !names.some((value) => t(value) === t(name))) names.push(name);
    }
    return names;
  }

  function sessionReady(session) {
    const telemetry = session?.telemetry;
    const maxAge = telemetry?.mode === 'chain'
      ? Math.max(2000, (Number(telemetry.intervalMs) || 5000) + 1500) : 1000;
    return !!session?.online && !session.stale && !session.error && !session.authExpired
      && session.runtimeReady !== false && session.ageMs <= maxAge
      && telemetry?.nativeVerified === true && telemetry.pulseVersion === 3;
  }

  /* Tecla da Pokebar de um Pokemon (slot unico + tecla configurada). Puro: roda
   * no browser e no Node sem `require`. Retorna { slot, key } ou null. */
  function resolvedPokebarKey(session, pokemonName) {
    const telemetry = session?.telemetry;
    const wanted = t(pokemonName);
    if (!wanted) return null;
    const roster = Array.isArray(telemetry?.roster) ? telemetry.roster : [];
    const matches = roster.filter((entry) => entry && Number.isInteger(entry.slot)
      && entry.slot >= 1 && entry.slot <= 6 && t(entry.name) === wanted);
    if (matches.length !== 1) return null;
    const slot = matches[0].slot;
    const pokebar = telemetry?.clientHotkeys?.pokebar;
    const key = pokebar ? (pokebar[String(slot)] ?? pokebar[slot] ?? null) : null;
    return key ? { slot, key } : null;
  }

  /* Tecla efetiva de troca: manual configurada OU auto-resolvida da Pokebar. */
  function effectiveSwapKey(session, pokemonName, manualKey) {
    const manual = String(manualKey ?? '').trim();
    if (manual) return manual;
    return resolvedPokebarKey(session, pokemonName)?.key || '';
  }

  function autoPlan(config, session, runtime, { paused = false } = {}) {
    const telemetry = session?.telemetry;
    const healer = config.healer;
    const running = runtime.modules.includes('healer');
    if (paused || (runtime.paused && runtime.modules.length > 0) || !sessionReady(session)) return null;
    if (telemetry.automationVersion !== 1 && telemetry.mode !== 'chain') return null;
    if (runtime.modules.length && runtime.pid !== session.pid) return null;
    if (!running && healer.healHpPercent <= 0) return null;

    const healerName = t(healer.healPokemonName);
    const declaredHunter = t(healer.returnPokemonName);
    const autoHunter = !declaredHunter;
    /* Hunter declarado igual ao healer: mesmo Pokemon nos dois papeis -> null
     * (mesma regra do motor). */
    if (declaredHunter && declaredHunter === healerName) return null;
    /* Hunter implicito (autoHunter em chain): Pokemon ativo da hunt. */
    const activeName = String(activeEntry(telemetry)?.name ?? '').trim();
    const hunterName = declaredHunter ? String(healer.returnPokemonName).trim() : activeName;
    const twoDistinct = Boolean(hunterName) && t(hunterName) !== healerName;

    const healKey = effectiveSwapKey(session, healer.healPokemonName, healer.healPokemonHotkey);
    const huntKey = twoDistinct ? effectiveSwapKey(session, hunterName, healer.returnPokemonHotkey) : '';
    const reviveKey = t(config.target?.autoRevive?.hotkey);
    /* Com dois Pokemon distintos, precisa de ambas as teclas (manual ou Pokebar)
     * e diferentes entre si (comparacao CANONICA), alem do Revive. */
    const keysOk = Boolean(reviveKey) && Boolean(healKey)
      && (!twoDistinct || (Boolean(huntKey) && canonicalHotkey(healKey) !== canonicalHotkey(huntKey)));

    if (healer.healHpPercent > 0 && (!healerName
        || (twoDistinct && telemetry.mode === 'chain' && !keysOk)
        || (!keysOk && (!nameAvailable(telemetry, healer.healPokemonName)
          || (twoDistinct && !nameAvailable(telemetry, hunterName)))))) return null;
    return { pid: session.pid,
      signature: JSON.stringify([session.pid, healer, config.tools, config.target?.autoRevive]) };
  }

  function cycleNames(names, current, step) {
    if (!names.length) return null;
    let index = names.findIndex((name) => t(name) === t(current));
    if (index < 0) index = step > 0 ? -1 : 0;
    return names[(index + step + names.length) % names.length];
  }

  const api = {
    activeEntry, nameAvailable, sessionReady, detectedNames, pokebarNames,
    resolvedPokebarKey, effectiveSwapKey, cycleNames, canonicalHotkey,
    cycleName: (roster, current, step) => cycleNames(pokebarNames(roster), current, step),
    autoPlan,
    createAutomatic: function ({ start, onError = () => {}, now = Date.now }) {
      let paused = false;
      let pending = false;
      let lastSignature = '';
      let deferUntil = 0;
      return {
        get paused() { return paused; },
        get pending() { return pending; },
        pause() { paused = true; },
        resume(alreadyRunning = false) {
          paused = false;
          if (!alreadyRunning && !pending) lastSignature = '';
        },
        defer(ms = 350) { deferUntil = now() + ms; },
        async sync(config, session, runtime) {
          if (pending || now() < deferUntil) return;
          const plan = autoPlan(config, session, runtime, { paused });
          if (plan) {
            if (lastSignature !== plan.signature) {
              lastSignature = plan.signature;
              pending = true;
              try { await start(plan.pid, structuredClone(config)); }
              catch (error) { if (!paused) onError(error); }
              finally { pending = false; }
            }
          } else if (!paused && session?.online && !session.stale) {
            lastSignature = '';
          }
        },
      };
    },
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PkaHealerModel = api;
})('undefined' !== typeof window ? window : globalThis);
