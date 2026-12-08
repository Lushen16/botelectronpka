'use strict';
const { EventEmitter } = require('node:events');
const { createLiveProvider, MIN_INTERVAL_MS, PROD_MIN_INTERVAL_MS } = require('./chain-provider.cjs');
const { createLiveSink } = require('./input-sink.cjs');
const { loadClientHotkeys, resolvePokebarHotkeyForPokemon } = require('../client-hotkeys.cjs');
const profile = require('../executable-profile.cjs');

const CHAIN_RVA = '0x3A03598';
function chainRvaFor(wanted = {}) {
  return wanted.executableSha256 ? profile.chainRvaFor(wanted.executableSha256) : null;
}

const SUPPORTED_SHA256 = 'ed2560a00801b26796d8d666cf46d503a0c25c56075338e9102baef0d2f9c986';

function formatSilentTalkCommand(rawText, commandName = 'talk') {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('#')) return trimmed;
  const isCommand = commandName === 'combo'
    || /^(?:m[1-9]\d*)(?:[\s,]+m[1-9]\d*)*$/iu.test(trimmed)
    || /^![a-z0-9_]/iu.test(trimmed);
  return isCommand ? '#s ' + trimmed : trimmed;
}

async function openChainAdapter({ pid, config, signal, provider: givenProvider, providerFactory = createLiveProvider,
  sink: givenSink, now = Date.now, pidFile = null, clientHotkeysLoader } = {}) {
  const wanted = config?.telemetry || {};
  const intervalMs = Math.max(MIN_INTERVAL_MS, Number(wanted.intervalMs) || PROD_MIN_INTERVAL_MS);
  const maxSessionMin = Number.isFinite(Number(wanted.maxSessionMin)) && Number(wanted.maxSessionMin) > 0
    ? Number(wanted.maxSessionMin) : 20;
  const name = wanted.playerName || config?.playerName || null;
  const creatureRva = wanted.creatureChainRva || profile.creatureChainRvaFor(wanted.executableSha256);
  const wantItemsRead = wanted.items !== false;
  const explicitCaptureItems = wanted.items === true || (wanted.items !== false && config?.looting?.captureEnabled === true);
  const tileBlocksRva = wanted.mapTileBlocksRva || wanted.tileBlocksRva
    || (wantItemsRead && wanted.executableSha256 ? profile.mapTileBlocksRvaFor(wanted.executableSha256) : null);
  const tileVtableRva = wanted.tileVtableRva
    || (tileBlocksRva && wanted.executableSha256 ? profile.tileVtableRvaFor(wanted.executableSha256) : null);
  const itemVtableRva = wanted.itemVtableRva
    || (tileBlocksRva && wanted.executableSha256 ? profile.itemVtableRvaFor(wanted.executableSha256) : null);
  const tileThingsOffset = wanted.tileThingsOffset
    || (tileBlocksRva && wanted.executableSha256 ? profile.tileThingsOffsetFor(wanted.executableSha256) : null);
  const tilePosOffset = wanted.tilePosOffset
    || (tileBlocksRva && wanted.executableSha256 ? profile.tilePosOffsetFor(wanted.executableSha256) : null);
  const itemPosOffset = wanted.itemPosOffset
    || (tileBlocksRva && wanted.executableSha256 ? profile.itemPosOffsetFor(wanted.executableSha256) : null);
  const itemIdOffset = wanted.itemIdOffset
    || (tileBlocksRva && wanted.executableSha256 ? profile.itemIdOffsetFor(wanted.executableSha256) : null);
  const desiredRadius = Number.isFinite(Number(config?.looting?.maxCaptureDist))
    ? Math.max(2, Math.min(7, Math.floor(Number(config.looting.maxCaptureDist))))
    : 5;
  const tileRadius = wanted.tileRadius !== undefined && wanted.tileRadius !== null
    ? wanted.tileRadius
    : (tileBlocksRva ? desiredRadius : undefined);
  const wantPokebar = wanted.pokebar !== false;
  const uiRootRva = wanted.uiRootRva
    || (wantPokebar && wanted.executableSha256 ? profile.uiRootRvaFor(wanted.executableSha256) : null);
  const typeOffset = wanted.typeOffset
    || (creatureRva && wanted.executableSha256 ? profile.typeOffsetFor(wanted.executableSha256) : null);
  const uiLabelTextOffset = wanted.uiLabelTextOffset
    || (uiRootRva && wanted.executableSha256 ? profile.uiLabelTextOffsetFor(wanted.executableSha256) : null);
  const uiLabelDrawTextOffset = wanted.uiLabelDrawTextOffset
    || (uiRootRva && wanted.executableSha256 ? profile.uiLabelDrawTextOffsetFor(wanted.executableSha256) : null);
  const events = new EventEmitter();
  let latest = null;
  let closed = false;
  let providerStopped = false;
  let consecutiveHotkeyFailures = 0;
  let failedHotkeySeq = null;
  /* HOTKEYS DO CLIENTE (Pokebar / action bar).
   *
   * ANTI-VAZAMENTO EM TESTES: quando o chamador injeta um `givenProvider`
   * simulado SEM `clientHotkeysLoader` e SEM `wanted.loadClientHotkeys === true`,
   * NAO lemos o `%APPDATA%` real da maquina — usamos um loader no-op. Em
   * producao (`!givenProvider`), com loader explicito, ou com opt-in de config,
   * carregamos as hotkeys do cliente. */
  const readClientHotkeys = (() => {
    if (typeof clientHotkeysLoader === 'function') {
      return () => clientHotkeysLoader({ dataDir: wanted.clientDataDir, playerName: name });
    }
    if (givenProvider && wanted.loadClientHotkeys !== true) {
      return () => ({ available: false, pokebar: {} });
    }
    return () => loadClientHotkeys({ dataDir: wanted.clientDataDir, playerName: name });
  })();
  let clientHotkeys = { available: false, pokebar: {} };
  try { clientHotkeys = readClientHotkeys() || { available: false, pokebar: {} }; } catch { clientHotkeys = { available: false, pokebar: {} }; }
  function refreshClientHotkeys() {
    try { clientHotkeys = readClientHotkeys() || { available: false, pokebar: {} }; } catch { clientHotkeys = { available: false, pokebar: {} }; }
    return clientHotkeys;
  }
  const provider = givenProvider || providerFactory({
    pid,
    name,
    chainRva: wanted.chainRva || chainRvaFor(wanted) || CHAIN_RVA,
    creatureChainRva: creatureRva,
    typeOffset,
    mapTileBlocksRva: tileBlocksRva,
    tileVtableRva,
    itemVtableRva,
    tileThingsOffset,
    tilePosOffset,
    itemPosOffset,
    itemIdOffset,
    tileRadius,
    uiRootRva,
    uiLabelTextOffset,
    uiLabelDrawTextOffset,
    intervalMs,
    maxSessionMin,
    pidFile: pidFile || wanted.pidFile || null,
    onExit: info => { try { events.emit('reader-exit', info || {}); } catch {} },
  });
  const sink = givenSink || createLiveSink({ pid });
  const sendHotkey = key => typeof sink.potionAsync === 'function' ? sink.potionAsync(key) : sink.potion(key);
  function stopProvider() {
    if (providerStopped) return;
    providerStopped = true;
    provider.stop();
  }
  const BASE_COMMANDS = ['walk', 'attack', 'order', 'talk', 'combo', 'potion', 'hotkey', 'stop'];
  const itemsAvailable = () => latest?.itemsAvailable === true && Array.isArray(latest.items);
  /* `switchPokemon` aparece SO' com hotkeys de Pokebar disponiveis E roster com
   * slots 1..6 — sem isso os testes existentes mantem o mesmo contrato. */
  const isOwnCreature = (c) => {
    const ctype = c?.type ?? c?.creatureType;
    return c?.ownPokemon === true || c?.isOwnPokemon === true || (c?.id >>> 28) === 8 || ctype === 3;
  };
  const deriveOwnPokemon = (rawFrame, mappedCreatures = null) => {
    const list = Array.isArray(mappedCreatures)
      ? mappedCreatures
      : (rawFrame?.creaturesAvailable === true && Array.isArray(rawFrame.creatures) ? rawFrame.creatures : []);
    const ownCreature = list.find(isOwnCreature) || null;
    const rawOwn = rawFrame?.ownPokemon && typeof rawFrame.ownPokemon === 'object' ? rawFrame.ownPokemon : null;
    if (rawOwn) {
      return {
        name: rawOwn.name ?? ownCreature?.name ?? null,
        healthPercent: Number.isFinite(rawOwn.healthPercent)
          ? rawOwn.healthPercent
          : (Number.isFinite(rawOwn.hp) ? rawOwn.hp : (ownCreature?.hp ?? ownCreature?.healthPercent ?? null)),
        pos: rawOwn.pos ?? ownCreature?.pos ?? null,
      };
    }
    if (ownCreature) {
      return {
        name: ownCreature.name ?? null,
        healthPercent: Number.isFinite(ownCreature.healthPercent)
          ? ownCreature.healthPercent
          : (Number.isFinite(ownCreature.hp) ? ownCreature.hp : null),
        pos: ownCreature.pos ?? null,
      };
    }
    return null;
  };
  const switchPokemonAvailable = () => clientHotkeys?.available === true
    && Object.keys(clientHotkeys.pokebar || {}).length > 0
    && Array.isArray(latest?.roster)
    && latest.roster.some(entry => Number.isInteger(entry?.slot) && entry.slot >= 1 && entry.slot <= 6);
  const deriveActiveSlot = (rawFrame, resolvedRoster, own) => {
    if (Number.isInteger(rawFrame?.activeSlot) && rawFrame.activeSlot >= 1 && rawFrame.activeSlot <= 6) {
      return rawFrame.activeSlot;
    }
    const ownName = typeof own?.name === 'string' ? own.name.trim().toLowerCase() : '';
    if (!ownName || !Array.isArray(resolvedRoster)) return null;
    const matches = resolvedRoster.filter((entry) => entry && Number.isInteger(entry.slot)
      && entry.slot >= 1 && entry.slot <= 6 && String(entry.name ?? '').trim().toLowerCase() === ownName);
    return matches.length === 1 ? matches[0].slot : null;
  };
  const currentCommands = () => {
    const commands = (explicitCaptureItems || itemsAvailable()) ? [...BASE_COMMANDS, 'useWith'] : [...BASE_COMMANDS];
    if (switchPokemonAvailable()) commands.push('switchPokemon');
    return commands;
  };

  provider.start((frame) => {
    latest = frame;
    /* Revalida hotkeys do cliente a cada amostra (cache por mtime no loader). */
    refreshClientHotkeys();
    events.emit('frame', frame);
  });
  if (signal) signal.addEventListener('abort', stopProvider, { once: true });

  const adapter = {
    get closed() { return closed; },
    get supportedCommands() { return currentCommands(); },
    capabilities: () => ({ state: 'valid', contract: 'pka-capabilities', version: 1, server: 'chain', serverValid: true, commands: currentCommands(), effects: [], unrecognised: [], reason: null }),
    on: (event, handler) => { events.on(event, handler); return adapter; },
    getSnapshot() {
      const player = latest ? latest.player : null;
      const creaturesAvailable = latest?.creaturesAvailable === true
        && Array.isArray(latest.creatures);
      const creatures = creaturesAvailable ? latest.creatures.map((c) => {
        const ctype = c.type ?? c.creatureType;
        const own = c.ownPokemon === true || c.isOwnPokemon === true || (c.id >>> 28) === 8 || ctype === 3;
        const isPlayer = ctype === 0 || c.is_player === true || (player && c.id === player.id) || (c.id >>> 28) === 1;
        const hp = c.hp ?? c.healthPercent;
        const cloned = structuredClone(c);
        if (own) {
          cloned.ownPokemon = true;
        } else if (typeof cloned.struct_va === 'string' && ctype === 1 && !isPlayer
            && (hp === null || hp === undefined || hp > 0)) {
          cloned.canAttack = true;
        }
        return cloned;
      }) : [];
      const hasItems = itemsAvailable();
      const items = hasItems ? structuredClone(latest.items) : [];
      const ageMs = latest?.sampledAtMs ? Math.max(0, now() - latest.sampledAtMs) : 100000;
      const maxAgeMs = Math.max(2000, intervalMs + Math.min(1500, Math.max(500, Math.round(intervalMs * 0.2))));
      const stale = !latest?.sampledAtMs || ageMs > maxAgeMs;
      const pos = player ? player.pos : null;
      const healthPercent = player ? (player.hp ?? null) : null;
      const ownPokemon = deriveOwnPokemon(latest, creatures);
      const rawRoster = Array.isArray(latest?.roster) ? latest.roster : [];
      const roster = rawRoster.length > 0
        ? structuredClone(rawRoster)
        : (latest?.roster !== undefined && latest?.pokebarAvailable !== false
          ? []
          : (ownPokemon ? [structuredClone(ownPokemon)] : []));
      const activeSlot = deriveActiveSlot(latest, roster, ownPokemon);
      const pokemonName = latest?.pokemonName ?? ownPokemon?.name ?? null;
      const playerId = latest?.playerId ?? player?.id ?? null;
      const wildCount = Number.isFinite(latest?.wildCount)
        ? latest.wildCount
        : (creaturesAvailable
            ? creatures.filter((c) => !c.ownPokemon && (c.type ?? c.creatureType) === 1 && (c.hp ?? c.healthPercent ?? 0) > 0).length
            : 0);
      return {
        pid,
        online: !!player && !latest?.error,
        error: latest?.error ?? null,
        stale,
        paused: latest?.paused === true,
        ageMs,
        runtimeReady: !!player && latest?.runtimeReady !== false,
        healthPercent,
        telemetry: {
          nativeVerified: true,
          pulseVersion: 3,
          mode: 'chain',
          intervalMs,
          position: pos,
          healthPercent,
          playerName: player ? player.name : null,
          playerId,
          pokemonName,
          ownPokemon,
          roster,
          activeSlot,
          wildCount,
          captureVersion: null,
          itemInspectorAvailable: false,
          player,
          creaturesAvailable,
          creatures,
          itemsAvailable: hasItems,
          items,
          itemsRadius: Number.isInteger(latest?.itemsRadius) ? latest.itemsRadius : (Number.isInteger(tileRadius) ? tileRadius : null),
          source: 'chain',
          mapId: latest?.mapId,
          sampledAtMs: latest?.sampledAtMs ?? null,
          seq: latest?.seq ?? 0,
          ...(latest?.pokebarAvailable !== undefined ? { pokebarAvailable: latest.pokebarAvailable === true } : {}),
          /* So' injeta `clientHotkeys` quando o cliente realmente disponibilizou
           * o mapeamento — mantem a forma do snapshot INALTERADA quando ausente
           * (compatibilidade total com os testes existentes). */
          ...(clientHotkeys?.available === true ? {
            clientHotkeys: {
              available: true,
              profileIndex: clientHotkeys.profileIndex,
              pokebar: { ...clientHotkeys.pokebar },
              moveHotkeys: { ...clientHotkeys.moveHotkeys },
              actionBar: clientHotkeys.actionBar ? { ...clientHotkeys.actionBar } : {},
              actionBarItems: Array.isArray(clientHotkeys.actionBarItems) ? structuredClone(clientHotkeys.actionBarItems) : [],
              actionBarByItemId: clientHotkeys.actionBarByItemId ? structuredClone(clientHotkeys.actionBarByItemId) : {},
              revive: clientHotkeys.revive ?? null,
              defensiveMode: clientHotkeys.defensiveMode ?? null,
            },
          } : {}),
        },
      };
    },
    walkTimeoutMs: 3500,
    async command(name, parameter, { canDispatch, extra } = {}) {
      if (closed) return { status: 0, delivered: false, cancelled: true };
      /* Chamada direta com snapshot velho: respeita o gate de dispatch para
       * comandos de acao (switchPokemon/hotkey/potion). `walk` gerencia
       * `canDispatch` internamente via `stepAsync`. */
      if (name !== 'walk' && typeof canDispatch === 'function' && canDispatch() === false) {
        return { status: 0, delivered: false, cancelled: true };
      }
      if (name !== 'walk' && extra?.keepWalk !== true && !await adapter.releaseWalk()) {
        return { status: 0, delivered: false, error: 'Soltura da seta pendente' };
      }
      if (name === 'stop') return { status: 0, delivered: true };
      if (name === 'switchPokemon') {
        /* Troca de Pokemon pela hotkey da Pokebar, com guarda anti-recolhimento:
         * apertar o botao do Pokemon ATIVO recolhe a ball. */
        const resolved = resolvePokebarHotkeyForPokemon(latest?.roster, parameter, clientHotkeys?.pokebar);
        if (resolved.ambiguous) {
          return { status: 0, delivered: false, error: 'Nome duplicado na pokebar' };
        }
        const own = deriveOwnPokemon(latest);
        const activeSlot = deriveActiveSlot(latest, latest?.roster, own);
        const ownName = own?.name;
        const wantedName = String(parameter ?? '').trim().toLowerCase();
        const rosterEntry = (Array.isArray(latest?.roster) ? latest.roster : [])
          .find(e => e && Number.isInteger(resolved.slot) && e.slot === resolved.slot)
          || (Array.isArray(latest?.roster) ? latest.roster : [])
            .find(e => e && String(e.name ?? '').trim().toLowerCase() === wantedName);
        /* NUNCA considera "ja' ativo" um Pokemon DESMAIADO (healthPercent 0):
         * recolher/trocar e' justamente o que precisa acontecer. */
        const rosterAlive = !rosterEntry || rosterEntry.healthPercent === undefined || rosterEntry.healthPercent !== 0;
        const ownAlive = !own || (own.healthPercent === undefined || own.healthPercent !== 0);
        const sameNameAsOwn = Boolean(ownName) && wantedName === String(ownName).trim().toLowerCase();
        const sameSlotAsActive = Number.isInteger(resolved.slot) && Number.isInteger(activeSlot)
          && activeSlot === resolved.slot;
        const alreadyActive = rosterAlive && ownAlive
          && (sameNameAsOwn
            || (sameSlotAsActive && !own
              && Boolean(rosterEntry && Number.isFinite(rosterEntry.healthPercent) && rosterEntry.healthPercent > 0)));
        if (alreadyActive) {
          return { status: 0, delivered: true, noopAlreadyActive: true, slot: resolved.slot };
        }
        if (!resolved.key) {
          return { status: 0, delivered: false, error: 'Slot/tecla da pokebar indisponivel' };
        }
        const seq = latest?.seq;
        if (failedHotkeySeq !== null && (!Number.isInteger(seq) || seq <= failedHotkeySeq)) {
          return { status: 0, delivered: false, cancelled: true };
        }
        const result = await sendHotkey(String(resolved.key));
        if (!result.accepted) {
          if (result.exitStatus === 1 || result.uncertain === true) {
            failedHotkeySeq = Number.isInteger(seq) ? seq : null;
            consecutiveHotkeyFailures += 1;
            try { await adapter.releaseWalk(); } catch {}
            if (consecutiveHotkeyFailures < 3) {
              return { ...result, status: 0, delivered: false, transient: true, sendUncertain: true };
            }
          }
          return { status: 0, delivered: false, error: result.error || 'switchPokemon rejeitado' };
        }
        failedHotkeySeq = null;
        consecutiveHotkeyFailures = 0;
        return { status: 0, delivered: true, transport: 'PostMessageW',
          slot: resolved.slot, hotkey: resolved.key, queuedAtMs: result.queuedAtMs };
      }
      if (name === 'walk') {
        const result = await (typeof sink.stepAsync === 'function'
          ? sink.stepAsync(Number(parameter), canDispatch, extra?.holdMs, extra?.holdUntil, extra?.repeatMs)
          : sink.step(Number(parameter)));
        if (result.cancelled) return { status: 0, delivered: false, cancelled: true };
        const winMeta = {
          ...(typeof result.minimized === 'boolean' ? { minimized: result.minimized } : {}),
          ...(typeof result.focused === 'boolean' ? { focused: result.focused } : {}),
          ...(typeof result.windowState === 'string' ? { windowState: result.windowState } : {}),
          ...(typeof result.windowStateChanged === 'boolean' ? { windowStateChanged: result.windowStateChanged } : {}),
        };
        if (result.busy || result.transient) {
          return { status: 0, delivered: false, transient: true, error: result.error, ...winMeta };
        }
        if (!result.accepted) {
          /* ENVIO INCERTO (exit != 0 com JSON estruturado, sem rejeicao
           * definitiva): NAO derruba a automacao nem faz retry cego. Solta a
           * seta e devolve `transient` para o runtime aguardar a proxima
           * amostra. Rejeicao DEFINITIVA (ex.: minimized com Win32 error 5,
           * sem transient) continua disparando `fault` como antes. */
          const sendUncertain = Number.isInteger(result.exitStatus) && result.transient !== true
            ? true : false;
          if (sendUncertain) {
            try { if (typeof adapter.releaseWalk === 'function') await adapter.releaseWalk(); } catch {}
            return { status: 0, delivered: false, transient: true, sendUncertain: true,
              exitStatus: result.exitStatus,
              error: result.error || ('envio incerto (exit ' + result.exitStatus + ')'),
              ...winMeta };
          }
          const error = Error(result.error || 'walk rejeitado');
          Object.assign(error, winMeta);
          if (events.listenerCount('fault')) events.emit('fault', error);
          throw error;
        }
        return { status: 0, delivered: true, transport: 'PostMessageW', queuedAtMs: result.queuedAtMs,
          ...winMeta,
          ...(Number.isInteger(result.heldDirection) ? { heldDirection: result.heldDirection } : {}),
          ...(Number.isFinite(result.startedAtMs) ? { startedAtMs: result.startedAtMs, requestedAtMs: result.requestedAtMs } : {}) };
      }
      if (name === 'attack') {
        const tile = parameter && typeof parameter === 'object' && (parameter.pos || parameter.tile);
        if (tile) {
          const player = latest?.player;
          if (!player?.pos) return { status: 0, delivered: false, error: 'sem posicao do player' };
          const dx = Number(tile.x) - player.pos.x;
          const dy = Number(tile.y) - player.pos.y;
          if (!Number.isInteger(dx) || !Number.isInteger(dy)) {
            return { status: 0, delivered: false, error: 'coordenada de tile invalida' };
          }
          if (typeof sink.attackTileAsync === 'function' || typeof sink.attackTile === 'function') {
            const result = typeof sink.attackTileAsync === 'function'
              ? await sink.attackTileAsync(dx, dy) : sink.attackTile(dx, dy);
            if (!result.accepted) {
              if (result.minimized === true || result.outOfViewport === true) {
                return {
                  status: 0,
                  delivered: false,
                  transient: true,
                  error: result.error || 'attack indisponivel no viewport',
                  ...(result.minimized === true ? { minimized: true } : {}),
                  ...(result.outOfViewport === true ? { outOfViewport: true } : {}),
                };
              }
              if (events.listenerCount('fault')) events.emit('fault', Error(result.error || 'attack rejeitado'));
              return { status: 0, delivered: false, error: result.error || 'click rejeitado' };
            }
            return { status: 0, delivered: true, transport: 'PostMessageW', queuedAtMs: result.queuedAtMs };
          }
        }
        let x, y;
        if (tile) {
          const player = latest?.player;
          if (!player) return { status: 0, delivered: false, error: 'sem posicao do player' };
          x = 960 + (Number(tile.x) - player.pos.x) * 32;
          y = 504 + (Number(tile.y) - player.pos.y) * 32;
        } else if (parameter && typeof parameter === 'object') {
          x = Number(parameter.x); y = Number(parameter.y);
        } else if (typeof parameter === 'string' && parameter.includes(',')) {
          const [a, b] = parameter.split(',');
          x = Number(a); y = Number(b);
        }
        if (!Number.isInteger(x) || !Number.isInteger(y)) {
          return { status: 0, delivered: false, error: 'attack exige {x,y} de cliente' };
        }
        const result = sink.clickClient(x, y);
        if (!result.accepted) {
          if (events.listenerCount('fault')) events.emit('fault', Error(result.error || 'attack rejeitado'));
          return { status: 0, delivered: false, error: result.error || 'click rejeitado' };
        }
        return { status: 0, delivered: true, transport: 'PostMessageW', queuedAtMs: result.queuedAtMs };
      }
      if (name === 'order') {
        let dx, dy;
        if (parameter && typeof parameter === 'object' && Number.isInteger(parameter.dx) && Number.isInteger(parameter.dy)) {
          dx = parameter.dx;
          dy = parameter.dy;
        } else {
          const tile = parameter && typeof parameter === 'object' ? (parameter.pos || parameter.tile || parameter) : null;
          if (!tile) return { status: 0, delivered: false, error: 'order exige pos' };
          const player = latest?.player;
          if (!player?.pos) return { status: 0, delivered: false, error: 'sem posicao do player' };
          dx = Number(tile.x) - player.pos.x;
          dy = Number(tile.y) - player.pos.y;
        }
        if (!Number.isInteger(dx) || !Number.isInteger(dy)) {
          return { status: 0, delivered: false, error: 'coordenada de tile invalida' };
        }
        if (typeof sink.orderTileAsync === 'function' || typeof sink.orderTile === 'function') {
          const result = typeof sink.orderTileAsync === 'function'
            ? await sink.orderTileAsync(dx, dy)
            : sink.orderTile(dx, dy);
          if (!result.accepted) {
            if (result.minimized === true || result.outOfViewport === true) {
              return {
                status: 0,
                delivered: false,
                transient: true,
                error: result.error || 'order indisponivel no viewport',
                ...(result.minimized === true ? { minimized: true } : {}),
                ...(result.outOfViewport === true ? { outOfViewport: true } : {}),
              };
            }
            if (events.listenerCount('fault')) events.emit('fault', Error(result.error || 'order rejeitado'));
            return { status: 0, delivered: false, error: result.error || 'order rejeitado' };
          }
          return { status: 0, delivered: true, transport: 'PostMessageW', queuedAtMs: result.queuedAtMs };
        }
        return { status: 0, delivered: false, unsupported: true, transient: true };
      }
      if (name === 'talk' || name === 'combo') {
        const rawText = typeof parameter === 'string' ? parameter : (parameter && parameter.text);
        if (typeof rawText !== 'string' || !rawText.trim()) {
          return { status: 0, delivered: false, error: name + ' exige texto' };
        }
        const move = name === 'talk' && /^m([1-9]\d*)$/iu.exec(rawText.trim());
        const hotkey = move && clientHotkeys?.available === true && clientHotkeys.moveHotkeys?.[move[1]];
        if (typeof hotkey === 'string' && hotkey.trim()) {
          const result = await sendHotkey(hotkey.trim());
          if (!result.accepted) {
            if (result.uncertain === true) {
              return { ...result, status: 0, ok: false, delivered: false, transient: true, sendUncertain: true };
            }
            if (events.listenerCount('fault')) events.emit('fault', Error(result.error || 'hotkey de move rejeitada'));
            return { status: 0, ok: false, delivered: false, error: result.error || 'hotkey de move rejeitada' };
          }
          return { status: 0, ok: true, delivered: true, transport: 'PostMessageW', queuedAtMs: result.queuedAtMs,
            slot: Number(move[1]), hotkey: hotkey.trim() };
        }
        const text = formatSilentTalkCommand(rawText, name);
        if (text.length > 200) {
          return { status: 0, delivered: false, error: name + ' excede 200 caracteres' };
        }
        const result = await (typeof sink.talkAsync === 'function' ? sink.talkAsync(text) : sink.talk(text));
        if (!result.accepted) {
          if (events.listenerCount('fault')) events.emit('fault', Error(result.error || name + ' rejeitado'));
          return { status: 0, delivered: false, error: result.error || name + ' rejeitado' };
        }
        return { status: 0, delivered: true, transport: 'PostMessageW+WM_CHAR', queuedAtMs: result.queuedAtMs };
      }
      if (name === 'potion' || name === 'hotkey') {
        const hotkey = typeof parameter === 'string' ? parameter
          : (Number.isInteger(parameter) && parameter > 0) ? String(parameter)
          : (parameter && (parameter.hotkey || parameter.slot));
        if (hotkey === undefined || hotkey === null || hotkey === '') {
          return { status: 0, delivered: false, error: name + ' exige hotkey' };
        }
        const seq = latest?.seq;
        if (failedHotkeySeq !== null && (!Number.isInteger(seq) || seq <= failedHotkeySeq)) {
          return { status: 0, delivered: false, cancelled: true };
        }
        const result = await sendHotkey(String(hotkey));
        if (!result.accepted) {
          if (result.exitStatus === 1 || result.uncertain === true) {
            failedHotkeySeq = Number.isInteger(seq) ? seq : null;
            consecutiveHotkeyFailures++;
            try { await adapter.releaseWalk(); } catch {}
            if (consecutiveHotkeyFailures < 3) {
              return { ...result, status: 0, delivered: false, transient: true, sendUncertain: true };
            }
          }
          if (events.listenerCount('fault')) events.emit('fault', Error(result.error || name + ' rejeitado'));
          return { status: 0, delivered: false, error: result.error || name + ' rejeitado' };
        }
        failedHotkeySeq = null;
        consecutiveHotkeyFailures = 0;
        return { status: 0, delivered: true, transport: 'PostMessageW', queuedAtMs: result.queuedAtMs };
      }
      if (name === 'useWith') {
        if (!itemsAvailable()) {
          return { status: 0, delivered: false, unsupported: true };
        }
        if (typeof sink.useWith === 'function') {
          const result = sink.useWith(parameter);
          if (!result?.accepted) {
            if (result?.minimized === true || result?.outOfViewport === true) {
              return {
                status: 0,
                delivered: false,
                transient: true,
                minimized: result.minimized === true,
                outOfViewport: result.outOfViewport === true,
                error: result.error || 'useWith bloqueado temporariamente',
              };
            }
            if (events.listenerCount('fault')) events.emit('fault', Error(result?.error || 'useWith rejeitado'));
            return { status: 0, delivered: false, error: result?.error || 'useWith rejeitado' };
          }
          return { status: 0, delivered: true, transport: result.transport || 'PostMessageW', queuedAtMs: result.queuedAtMs };
        }
        const player = latest?.player;
        if (!player?.pos) return { status: 0, delivered: false, error: 'sem posicao do player' };
        const key = parameter && typeof parameter === 'object' ? (parameter.key || parameter.hotkey) : null;
        const wx = parameter && typeof parameter === 'object' ? Number(parameter.x) : NaN;
        const wy = parameter && typeof parameter === 'object' ? Number(parameter.y) : NaN;
        if (!key || !Number.isFinite(wx) || !Number.isFinite(wy)) {
          return { status: 0, delivered: false, error: 'useWith exige key e {x,y}' };
        }
        const dx = wx - player.pos.x;
        const dy = wy - player.pos.y;
        if (typeof sink.useWithTileAsync === 'function' || typeof sink.useWithTile === 'function') {
          const tileResult = typeof sink.useWithTileAsync === 'function'
            ? await sink.useWithTileAsync(String(key), dx, dy) : sink.useWithTile(String(key), dx, dy);
          if (!tileResult?.accepted) {
            if (tileResult?.minimized === true || tileResult?.outOfViewport === true) {
              return {
                status: 0,
                delivered: false,
                transient: true,
                minimized: tileResult.minimized === true,
                outOfViewport: tileResult.outOfViewport === true,
                error: tileResult.error || 'useWith bloqueado temporariamente',
              };
            }
            if (events.listenerCount('fault')) events.emit('fault', Error(tileResult?.error || 'useWith rejeitado'));
            return { status: 0, delivered: false, error: tileResult?.error || 'useWith rejeitado' };
          }
          return { status: 0, delivered: true, transport: tileResult.transport || 'PostMessageW', queuedAtMs: tileResult.queuedAtMs };
        }
        const keyResult = await sendHotkey(String(key));
        if (!keyResult.accepted) {
          if (events.listenerCount('fault')) events.emit('fault', Error(keyResult.error || 'useWith hotkey rejeitada'));
          return { status: 0, delivered: false, error: keyResult.error || 'useWith hotkey rejeitada' };
        }
        const clickResult = typeof sink.clickTileAsync === 'function' ? await sink.clickTileAsync(dx, dy)
          : typeof sink.clickTile === 'function' ? sink.clickTile(dx, dy) : sink.clickClient(960 + dx * 32, 504 + dy * 32);
        if (!clickResult.accepted) {
          if (clickResult.minimized === true || clickResult.outOfViewport === true) {
            return {
              status: 0,
              delivered: false,
              transient: true,
              minimized: clickResult.minimized === true,
              outOfViewport: clickResult.outOfViewport === true,
              error: clickResult.error || 'useWith click bloqueado temporariamente',
            };
          }
          if (events.listenerCount('fault')) events.emit('fault', Error(clickResult.error || 'useWith click rejeitado'));
          return { status: 0, delivered: false, error: clickResult.error || 'useWith click rejeitado' };
        }
        return { status: 0, delivered: true, transport: 'PostMessageW', queuedAtMs: clickResult.queuedAtMs };
      }
      return { status: 0, delivered: false, unsupported: true };
    },
    async releaseWalk() { return typeof sink.releaseWalk !== 'function' || await sink.releaseWalk(); },
    async pauseWalker(paused) { return !paused || await adapter.releaseWalk(); },
    async close() {
      if (closed) return;
      closed = true;
      signal?.removeEventListener('abort', stopProvider);
      stopProvider();
      events.removeAllListeners();
      await sink.close?.();
    },
    get intervalMs() { return intervalMs; },
    get providerRunning() { return typeof provider.isRunning === 'function' ? provider.isRunning() : true; },
  };
  return adapter;
}

module.exports = { open: openChainAdapter, openChainAdapter, formatSilentTalkCommand, CHAIN_RVA, SUPPORTED_SHA256 };

