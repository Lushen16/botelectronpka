'use strict';

const { realPosition } = require('../engines/shared.cjs');

/**
 * SUPERVISAO DO LEITOR POR GERACAO (patch de estabilidade).
 *
 * Uma unica maquina de recuperacao por GERACAO:
 *   - `onExit` do leitor, `error` de spawn/socket/filho e o watchdog de amostra
 *     fresca convergem para `request()`.
 *   - Cada `request()` encerra a geracao anterior (kill) ANTES de abrir a nova,
 *     com backoff espacado e limite de tentativas.
 *   - Watchdog: 3 periodos (~15 s a 5 s) sem frame aceito recicla o leitor.
 *   - Auto-restauracao SEGURA: so' restaura os modulos antes ativos quando a
 *     queda foi causada pelo LEITOR e existe amostra fresca + identidade +
 *     capacidades revalidadas. NUNCA sobrepoe pausa manual, `player-down`,
 *     `emergency-revive-exhausted` nem perda real do personagem.
 *
 * Tudo puro/injetavel (agora, timers, kill, open, restore) para teste.
 */
const DEFAULT_READER_PERIOD_MS = 5000;
const STALE_PERIODS = 3; // 3 x 5 s ~= 15 s
const DEFAULT_MAX_ATTEMPTS = 5;

function createReaderSupervisor({
  now = Date.now,
  periodMs = DEFAULT_READER_PERIOD_MS,
  stalePeriods = STALE_PERIODS,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  backoffMs = () => periodMs, // espacado por padrao
  kill = () => {},
  open = async () => ({ ok: true }),
  onRestore = async () => {},
  onLog = () => {},
} = {}) {
  let generation = 0;
  let readerAlive = false;
  let lastAcceptedAt = 0;
  let lastAcceptedSeq = null;
  let lastValidHp = null;
  let attempts = 0;
  let nextAttemptAt = 0;
  let recovering = false;
  let restoreWanted = null; // { modules } capturado no momento da queda
  let retry = null;

  const staleMs = Math.max(periodMs, periodMs * stalePeriods);

  function log(event, extra = {}) {
    try {
      onLog({ event, generation, attempts, at: now(), readerAlive, lastAcceptedSeq, lastValidHp, ...extra });
    } catch {}
  }

  function noteAccepted(frame) {
    if (!Number.isInteger(frame?.seq) || frame.seq <= 0) return false;
    if (lastAcceptedSeq !== null && frame.seq <= lastAcceptedSeq) return false;
    lastAcceptedSeq = frame.seq;
    lastAcceptedAt = now();
    const hp = frame.player && Number.isFinite(frame.player.hp) ? frame.player.hp : null;
    // Nunca reutiliza HP velho como amostra nova: so' atualiza com frame aceito.
    if (hp !== null && frame.seq > 0) lastValidHp = hp;
    if (readerAlive) attempts = 0;
    return true;
  }

  /** Registra que o leitor subiu (nova geracao). */
  function markReaderUp() {
    generation += 1;
    readerAlive = true;
    lastAcceptedSeq = null;
    lastValidHp = null;
    lastAcceptedAt = now();
    log('reader-up');
  }

  /**
   * Solicitacao de recuperacao. `cause`: 'reader-exit' | 'error' | 'stale' |
   * 'reader'. `context`: { modules, paused, critical, pid, seq }.
   */
  async function request(cause, context = {}) {
    if (recovering) return { action: 'busy' };
    if (!retry && !restoreWanted?.modules.length) restoreWanted = captureRestore(context);
    retry ??= { cause, context };
    const t = now();
    if (t < nextAttemptAt) return { action: 'backoff', retryAt: nextAttemptAt };
    if (attempts >= maxAttempts) {
      retry = null;
      restoreWanted = null;
      log('recovery-exhausted', { cause });
      return { action: 'exhausted' };
    }
    recovering = true;
    attempts += 1;
    nextAttemptAt = t + Math.max(0, backoffMs(attempts));
    log('reader-exit', { cause, ...pickContext(context) });
    readerAlive = false;
    try {
      await kill(context);
      const opened = await open(context);
      if (opened && opened.ok === false) throw Error(opened.reason || 'open-failed');
      retry = null;
      markReaderUp();
      if (!restoreWanted?.modules?.length) {
        log('reconnect', { cause, restored: false });
        return { action: 'reconnected', restored: false };
      }
      // A restauracao real acontece no `tick` quando houver amostra fresca.
      return { action: 'reconnected', pendingRestore: true };
    } catch (error) {
      log('fault', { cause, error: error?.message });
      return { action: 'failed', error: error?.message };
    } finally {
      recovering = false;
    }
  }

  function pickContext(context = {}) {
    const out = {};
    for (const key of ['reason', 'origin', 'pid', 'seq']) {
      if (context[key] !== undefined) out[key] = context[key];
    }
    return out;
  }

  function captureRestore(context = {}) {
    const modules = Array.isArray(context.modules) ? [...context.modules] : [];
    if (!modules.length) return { modules: [] };
    if (context.paused === true) return { modules: [], blocked: 'manual-pause' };
    if (context.critical === 'player-down' || context.critical === true) return { modules: [], blocked: 'player-down' };
    if (context.critical === 'emergency-revive-exhausted') return { modules: [], blocked: 'emergency-revive-exhausted' };
    return { modules, identity: context.identity, intent: context.intent };
  }

  /** Watchdog: chamar periodicamente. Recicla apos `staleMs` sem frame aceito. */
  async function tickWatchdog(context = {}) {
    if (retry && !recovering && now() >= nextAttemptAt) {
      return { action: 'retry', trigger: request(retry.cause, retry.context) };
    }
    if (!readerAlive && !recovering) {
      // Sem leitor: deixa o chamador decidir reconectar (nao recicla em loop).
      return { action: 'idle' };
    }
    const t = now();
    if (readerAlive && t - lastAcceptedAt >= staleMs) {
      log('stale', { ageMs: t - lastAcceptedAt, ...pickContext(context) });
      return { action: 'stale', ageMs: t - lastAcceptedAt, trigger: request('stale', context) };
    }
    return { action: 'ok' };
  }

  /**
   * Auto-restauracao segura: so' restaura os modulos pendentes quando houver
   * amostra fresca + identidade + capacidades revalidadas. `context`:
   * { fresh, identityOk, capabilitiesOk, critical, paused }.
   */
  async function maybeRestore(context = {}) {
    if (!restoreWanted || !restoreWanted.modules.length) return { action: 'none' };
    if (recovering) return { action: 'wait' };
    const wanted = restoreWanted;
    const changedIdentity = context.fresh === true && (context.identityOk === false
      || (wanted.identity !== undefined && wanted.identity !== context.identity));
    const changedIntent = wanted.intent !== undefined && wanted.intent !== context.intent;
    if (context.critical === 'player-down' || context.critical === 'emergency-revive-exhausted'
        || context.paused === true || changedIntent || changedIdentity) {
      const reason = context.critical || (changedIdentity ? 'identity-changed' : 'manual-pause');
      log('reconnect', { restored: false, blocked: reason });
      restoreWanted = null;
      return { action: 'blocked', reason };
    }
    if (context.fresh !== true || context.identityOk === false || context.capabilitiesOk === false) {
      return { action: 'wait' };
    }
    const modules = [...restoreWanted.modules];
    restoreWanted = null;
    try { await onRestore(modules, wanted); } catch (error) {
      log('fault', { cause: 'restore-failed', error: error?.message });
      return { action: 'failed', error: error?.message };
    }
    log('reconnect', { restored: true, modules });
    return { action: 'restored', modules };
  }

  function state() {
    return { generation, readerAlive, attempts, lastAcceptedSeq, lastValidHp, recovering, retryPending: retry !== null,
      lastAcceptedAt, staleMs, pendingRestore: restoreWanted ? [...restoreWanted.modules] : [] };
  }

  return {
    markReaderUp,
    noteAccepted,
    request,
    tickWatchdog,
    maybeRestore,
    state,
    setReaderAlive(alive) { readerAlive = Boolean(alive); },
  };
}

function readerSampleFields(session) {
  const telemetry = session?.telemetry;
  const seq = Number.isInteger(telemetry?.seq) && telemetry.seq > 0 ? telemetry.seq : null;
  const ageMs = Number.isFinite(session?.ageMs) ? session.ageMs : null;
  const player = telemetry?.player;
  if (seq === null || !session.online || session.stale || session.error || session.authExpired
      || session.runtimeReady === false || !realPosition(player?.pos)) return { seq, ageMs, hp: null, identity: null };
  const name = typeof player.name === 'string' ? player.name.trim().toLowerCase() : '';
  const identity = Number.isInteger(session.pid) && Number.isInteger(player.id) && name
    ? JSON.stringify([session.pid, player.id, name]) : null;
  const hp = telemetry.healthPercent ?? player.hp;
  return { seq, ageMs, hp: Number.isFinite(hp) ? hp : null, identity };
}

function createRuntimeReaderSupervisor(runtime, { getConfig, onLog, now, periodMs } = {}) {
  let observedAdapter = null;
  let lastIdentity = null;
  const read = () => readerSampleFields(runtime.adapter?.providerRunning === false ? null : runtime.snapshot());
  const critical = sample => sample.hp === 0 || runtime.last?.status === 'player-down-pending'
    ? 'player-down' : runtime.last?.status;
  const compatible = modules => {
    const { ok, requirements } = runtime.compatibility(modules);
    return ok && requirements.every(req => req.commands.every(command =>
      runtime.adapter?.supportedCommands.includes(command)));
  };
  const supervisor = createReaderSupervisor({
    now, periodMs, onLog,
    open: async ({ pid }) => {
      const previous = runtime.adapter;
      const adapter = await runtime.replaceReader(pid, getConfig(pid));
      if (!adapter || adapter === previous || adapter.closed || adapter.providerRunning === false) {
        return { ok: false, reason: 'reader-not-open' };
      }
      observedAdapter = adapter;
      return { ok: true };
    },
    onRestore: async (modules, wanted) => {
      const adapter = runtime.adapter;
      const state = await runtime.setModules('all', true, runtime.pid, runtime.config, {
        modules, canRestore: () => {
          const sample = read();
          return adapter === runtime.adapter && wanted.intent === runtime.readerIntent
            && sample.identity === wanted.identity && sample.hp > 0 && compatible(modules);
        },
      });
      if (state.paused) throw Error('O runtime recusou a retomada do leitor.');
    },
  });

  const context = () => {
    const sample = readerSampleFields(runtime.snapshot());
    return { modules: runtime.modules, paused: runtime.paused, critical: critical(sample),
      pid: runtime.pid, seq: sample.seq, identity: sample.identity || lastIdentity, intent: runtime.readerIntent };
  };

  return {
    state: supervisor.state,
    request: cause => supervisor.request(cause, context()),
    async poll() {
      if (runtime.adapter !== observedAdapter) {
        observedAdapter = runtime.adapter;
        lastIdentity = null;
        if (observedAdapter && observedAdapter.providerRunning !== false) supervisor.markReaderUp();
      }
      if (runtime.adapter?.providerRunning === false) return supervisor.request('reader-exit', context());
      const sample = read();
      if (sample.identity && supervisor.noteAccepted({ seq: sample.seq, player: { hp: sample.hp } })) {
        lastIdentity = sample.identity;
      }
      const watchdog = await supervisor.tickWatchdog(context());
      if (watchdog.trigger) return watchdog.trigger;
      const pending = supervisor.state().pendingRestore;
      return supervisor.maybeRestore({ fresh: Boolean(sample.identity) && Number.isFinite(sample.hp), identity: sample.identity,
        capabilitiesOk: pending.length > 0 && compatible(pending), critical: critical(sample), intent: runtime.readerIntent });
    },
  };
}

module.exports = {
  createReaderSupervisor,
  createRuntimeReaderSupervisor,
  readerSampleFields,
  DEFAULT_READER_PERIOD_MS,
  STALE_PERIODS,
  DEFAULT_MAX_ATTEMPTS,
};
