'use strict';

function parseRelaunchWaitPid(argv = []) {
  if (!Array.isArray(argv)) return null;
  for (const arg of argv) {
    if (typeof arg !== 'string') continue;
    const match = /^--relaunch-wait=([1-9]\d*)$/u.exec(arg);
    if (match) return Number(match[1]);
  }
  return null;
}

function buildRelaunchArgs(argv = [], pid) {
  const base = Array.isArray(argv) ? argv.slice(1) : [];
  const filtered = base.filter(arg => typeof arg !== 'string' || !arg.startsWith('--relaunch-wait='));
  if (Number.isInteger(pid) && pid > 0) {
    filtered.push('--relaunch-wait=' + pid);
  }
  return filtered;
}

function syncSleep(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.round(ms));
}

function acquireSingleInstanceLock(app, argv = [], options = {}) {
  if (app.requestSingleInstanceLock()) return true;
  if (parseRelaunchWaitPid(argv) === null) return false;
  const maxAttempts = Number.isInteger(options.maxAttempts) && options.maxAttempts >= 0 ? options.maxAttempts : 40;
  const sleepMs = Number.isFinite(options.sleepMs) && options.sleepMs >= 0 ? options.sleepMs : 150;
  const sleep = typeof options.sleep === 'function' ? options.sleep : syncSleep;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (sleepMs > 0) sleep(sleepMs);
    if (app.requestSingleInstanceLock()) return true;
  }
  return false;
}

function createRelaunchHandler({
  app,
  session,
  onBeforeClose,
  closeLook,
  closeMonitor,
  closeRuntime,
  stopProviders,
  unregisterShortcuts,
  getWindow,
  env = process.env,
  argv = process.argv,
  pid = process.pid,
  execPath = process.execPath,
  cleanupTimeoutMs = 2500,
} = {}) {
  let inProgress = false;

  /* Limita uma etapa de limpeza para que o relaunch NUNCA fique preso: com uma
   * sessao de jogo viva, `engineRuntime.close()` (stop + adapter.close) pode
   * demorar ou travar; sem teto o IPC `pka-app:relaunch` jamais resolvia e o
   * botao "Atualizacao" ficava em "Atualizando..." para sempre, sem reiniciar. */
  const bounded = async (fn, ms = cleanupTimeoutMs) => {
    if (typeof fn !== 'function') return;
    let timer;
    try {
      await Promise.race([
        Promise.resolve().then(fn),
        new Promise(resolve => { timer = setTimeout(resolve, ms); }),
      ]);
    } catch { /* limpeza best-effort: o relaunch tem de prosseguir */ }
    finally { if (timer) clearTimeout(timer); }
  };

  return async function relaunch() {
    if (inProgress) return { accepted: false, busy: true };
    inProgress = true;
    try {
      try { onBeforeClose?.(); } catch {}
      try { unregisterShortcuts?.(); } catch {}
      try { closeLook?.(); } catch {}
      try { closeMonitor?.(); } catch {}
      await bounded(closeRuntime);
      try { stopProviders?.(); } catch {}
      await bounded(() => session?.defaultSession?.clearCache?.());
      await bounded(() => session?.defaultSession?.clearCodeCaches?.({}));
      if (env && typeof env === 'object') {
        delete env.ELECTRON_RUN_AS_NODE;
        delete env.ELECTRON_NO_ASAR;
      }
      try { app.releaseSingleInstanceLock?.(); } catch {}
      app.relaunch({ execPath, args: buildRelaunchArgs(argv, pid) });
      try {
        const win = getWindow?.();
        if (win && !win.isDestroyed?.()) win.destroy();
      } catch {}
      app.exit(0);
      return { accepted: true };
    } catch (error) {
      inProgress = false;
      throw error;
    }
  };
}

module.exports = {
  parseRelaunchWaitPid,
  buildRelaunchArgs,
  syncSleep,
  acquireSingleInstanceLock,
  createRelaunchHandler,
};
