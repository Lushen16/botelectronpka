'use strict';
const { execFile, spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');

const ROOT = path.resolve(__dirname, '..', '..');

function createLiveSink({ pid, python, env = process.env, spawnSyncImpl = spawnSync,
  execFileImpl = execFile, spawnImpl = spawn, persistent = execFileImpl === execFile, timeoutMs = 4000, now = Date.now, viewportFile } = {}) {
  const defaultViewportFile = path.join(ROOT, 'local-data', 'keyboard-combat.json');
  const resolvedViewportFile = viewportFile !== undefined
    ? viewportFile
    : (fs.existsSync(defaultViewportFile) ? defaultViewportFile : null);
  if (!Number.isInteger(pid) || pid <= 0) throw TypeError('pid precisa ser inteiro positivo');
  const executable = python || env.PKA_PYTHON || 'python';
  const scriptArgs = args => [path.join(ROOT, 'tools', 'walker_input.py'), '--pid', String(pid), ...args];
  const options = { cwd: ROOT, windowsHide: true, encoding: 'utf8', timeout: timeoutMs, env };
  let walkInFlight = false;
  let worker = null;
  let closed = false;
  let requestId = 0;
  let retryAt = 0;
  let stepFinished = null;
  let releaseFinished = null;
  const possiblyHeld = new Set();

  function startWorker() {
    const child = spawnImpl(executable, scriptArgs(['--daemon']), {
      cwd: ROOT, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const current = { child, pending: null, ready: false, exited: false };
    const lines = createInterface({ input: child.stdout });
    let setReady;
    let setExit;
    current.startup = new Promise(resolve => { setReady = resolve; });
    current.exit = new Promise(resolve => { setExit = resolve; });
    const startupTimer = setTimeout(() => setReady(false), Math.min(1500, timeoutMs));
    const fail = () => {
      setReady(false);
      current.pending?.resolve(null);
    };
    child.once('error', fail);
    child.stdin.on('error', fail);
    child.once('close', () => {
      current.exited = true;
      clearTimeout(startupTimer);
      lines.close();
      fail();
      setExit();
      if (worker === current) worker = null;
    });
    lines.on('line', line => {
      let reply;
      try { reply = JSON.parse(line); } catch { fail(); return; }
      if (!reply || typeof reply !== 'object') { fail(); return; }
      if (reply.ready === true && !current.ready) {
        current.ready = true;
        clearTimeout(startupTimer);
        setReady(true);
      } else if (current.pending && reply.id === current.pending.id) {
        current.pending.resolve(reply);
      }
    });
    return current;
  }

  async function stopWorker(current, graceful = false) {
    if (!current || current.exited) return;
    if (!graceful) current.child.kill();
    else current.child.stdin.end();
    let timer;
    try {
      await Promise.race([current.exit, new Promise(resolve => {
        timer = setTimeout(() => { current.child.kill(); resolve(); }, 100);
      })]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function sendWorker(current, request) {
    const id = ++requestId;
    let timer;
    const reply = await new Promise(resolve => {
      current.pending = { id, resolve };
      timer = setTimeout(() => resolve(null), Math.min(timeoutMs, 850));
      try {
        current.child.stdin.write(JSON.stringify({ id, ...request }) + '\n', error => {
          if (error) resolve(null);
        });
      } catch { resolve(null); }
    });
    current.pending = null;
    clearTimeout(timer);
    return reply;
  }

  async function residentStep(direction, canDispatch, holdMs, holdUntil, repeatMs) {
    let current;
    try { current = worker ??= startWorker(); } catch {
      retryAt = now() + 2000;
      return undefined;
    }
    if (!await current.startup || current.exited) {
      retryAt = now() + 2000;
      await stopWorker(current);
      return undefined;
    }
    if (closed) return { success: false, error: 'Transportador encerrado', transient: true };
    if (!canDispatch()) return { success: false, cancelled: true };
    /* Nunca troca um hold por `tap` por causa da borda: encurta o hold até o
     * limite permitido. Descartar o hold aqui era a micro-parada entre SQMs. */
    if (holdMs && Number.isFinite(holdUntil)) {
      const folga = holdUntil - now() - 25;
      if (folga <= 0) holdMs = 0;
      else if (folga < holdMs) holdMs = Math.round(folga);
    }
    if (holdMs) possiblyHeld.add(direction);
    const reply = await sendWorker(current, { direction,
      ...(holdMs ? { holdMs, ...(Number.isInteger(repeatMs) && repeatMs > 0 ? { repeatMs } : {}) } : {}) });
    if (reply?.success) {
      possiblyHeld.clear();
      if (Number.isInteger(reply.heldDirection)) possiblyHeld.add(reply.heldDirection);
      return reply;
    }
    if (reply && !possiblyHeld.size) return reply;
    // O worker pode ter postado a tecla antes de morrer. Só o próximo passo
    // pode usar o fallback, depois que a telemetria resolver o envio incerto.
    retryAt = now() + 2000;
    await stopWorker(current);
    await releasePossibleArrows();
    if (reply) return reply;
    return { success: false, transient: true, error: 'Resposta do worker de movimento não recebida' };
  }

  async function residentOrderTile(dx, dy) {
    let current;
    try { current = worker ??= startWorker(); } catch {
      retryAt = now() + 2000;
      return undefined;
    }
    if (!await current.startup || current.exited) {
      retryAt = now() + 2000;
      await stopWorker(current);
      return undefined;
    }
    if (closed) return { success: false, error: 'Transportador encerrado', transient: true };
    if (walkInFlight || current.pending) return undefined;
    const reply = await sendWorker(current, {
      orderTile: [dx, dy],
      ...(resolvedViewportFile ? { viewportFile: resolvedViewportFile } : {}),
    });
    if (reply) return reply;
    retryAt = now() + 2000;
    await stopWorker(current);
    await releasePossibleArrows();
    return { success: false, transient: true, error: 'Resposta do worker de order não recebida' };
  }

  async function residentTalk(text) {
    let current;
    try { current = worker ??= startWorker(); } catch {
      retryAt = now() + 2000;
      return undefined;
    }
    if (!await current.startup || current.exited) {
      retryAt = now() + 2000;
      await stopWorker(current);
      return undefined;
    }
    if (closed) return { success: false, error: 'Transportador encerrado', transient: true };
    if (walkInFlight || current.pending) return undefined;
    const reply = await sendWorker(current, { talk: text });
    if (reply) return reply;
    retryAt = now() + 2000;
    await stopWorker(current);
    await releasePossibleArrows();
    return { success: false, transient: true, error: 'Resposta do worker de talk não recebida' };
  }

  function decode(outcome, queuedAtMs) {
    if (outcome.error) {
      const timedOut = outcome.error.killed === true || outcome.error.code === 'ETIMEDOUT';
      return { accepted: false, queuedAtMs, error: outcome.error.message, ...(timedOut ? { transient: true } : {}) };
    }
    if (outcome.status !== 0) {
      return { accepted: false, queuedAtMs, error: (outcome.stderr || '').trim() || 'exit ' + outcome.status };
    }
    const text = (outcome.stdout || '').trim().split('\n').pop();
    let parsed;
    try { parsed = JSON.parse(text); } catch { return { accepted: false, queuedAtMs, error: 'stdout invalido' }; }
    return inputResult(parsed, queuedAtMs);
  }

  function inputResult(parsed, requestedAtMs) {
    return { accepted: parsed.success === true, requestedAtMs, queuedAtMs: parsed.queuedAtMs ?? requestedAtMs,
      startedAtMs: parsed.startedAtMs, transport: parsed.transport, error: parsed.error, transient: parsed.transient,
      cancelled: parsed.cancelled,
      ...(typeof parsed.minimized === 'boolean' ? { minimized: parsed.minimized } : {}),
      ...(typeof parsed.focused === 'boolean' ? { focused: parsed.focused } : {}),
      ...(typeof parsed.windowState === 'string' ? { windowState: parsed.windowState } : {}),
      ...(typeof parsed.windowStateChanged === 'boolean' ? { windowStateChanged: parsed.windowStateChanged } : {}),
      ...(parsed.outOfViewport === true ? { outOfViewport: true } : {}),
      ...(Number.isInteger(parsed.heldDirection) ? { heldDirection: parsed.heldDirection } : {}),
      eventsSent: parsed.eventsSent, pointerEventsSent: parsed.pointerEventsSent };
  }

  function run(args) {
    const queuedAtMs = Date.now();
    return decode(spawnSyncImpl(executable, scriptArgs(args), options), queuedAtMs);
  }

  const validDirection = value => Number.isInteger(value) && value >= 0 && value <= 7;
  function runAsync(args, requestedAtMs = Date.now()) {
    return new Promise(resolve => {
      execFileImpl(executable, scriptArgs(args), { ...options, timeout: Math.min(timeoutMs, 1000) },
        (error, stdout, stderr) => resolve(decode({
          error: typeof error?.code === 'number' ? null : error,
          status: error?.code ?? (error ? 1 : 0), stdout, stderr,
        }, requestedAtMs)));
    });
  }

  async function releasePossibleArrows() {
    for (const direction of possiblyHeld) {
      const result = await runAsync(['--release-direction', String(direction)]);
      if (result.accepted) possiblyHeld.delete(direction);
    }
    return possiblyHeld.size === 0;
  }

  async function releaseWalkImpl() {
    if (stepFinished) await stepFinished;
    if (!possiblyHeld.size) return true;
    walkInFlight = true;
    try {
      const current = worker;
      if (current?.ready && !current.exited) {
        const reply = await sendWorker(current, { release: true });
        if (reply?.success) {
          possiblyHeld.clear();
          return true;
        }
        await stopWorker(current);
      }
      return await releasePossibleArrows();
    } finally {
      walkInFlight = false;
    }
  }

  function releaseWalk() {
    releaseFinished ??= releaseWalkImpl().finally(() => { releaseFinished = null; });
    return releaseFinished;
  }

  return {
    step(direction) {
      const queuedAtMs = Date.now();
      if (!validDirection(direction)) {
        return { accepted: false, queuedAtMs, error: 'direction fora de 0..7' };
      }
      if (closed) return { accepted: false, queuedAtMs, error: 'Transportador encerrado', transient: true };
      if (walkInFlight) return { accepted: false, busy: true, queuedAtMs, error: 'Passo em curso' };
      return run(['--direction', String(direction)]);
    },
    async stepAsync(direction, canDispatch = () => true, holdMs = 0, holdUntil, repeatMs) {
      const queuedAtMs = Date.now();
      if (!validDirection(direction)) return { accepted: false, queuedAtMs, error: 'direction fora de 0..7' };
      if (closed) return { accepted: false, queuedAtMs, error: 'Transportador encerrado', transient: true };
      if (walkInFlight) return { accepted: false, busy: true, queuedAtMs, error: 'Passo em curso' };
      walkInFlight = true;
      let finish;
      stepFinished = new Promise(resolve => { finish = resolve; });
      try {
        if (!worker && possiblyHeld.size && !await releasePossibleArrows()) {
          return { accepted: false, transient: true, queuedAtMs, error: 'Soltura da seta pendente' };
        }
        if (persistent && now() >= retryAt) {
          const reply = await residentStep(direction, canDispatch, holdMs, holdUntil, repeatMs);
          if (reply || closed) return inputResult(reply ?? { error: 'Transportador encerrado', transient: true }, queuedAtMs);
        }
        if (possiblyHeld.size && !await releasePossibleArrows()) {
          return { accepted: false, transient: true, queuedAtMs, error: 'Soltura da seta pendente' };
        }
        if (!canDispatch()) return inputResult({ cancelled: true }, queuedAtMs);
        return await runAsync(['--direction', String(direction)], queuedAtMs);
      } catch (error) {
        return { accepted: false, queuedAtMs, error: error.message };
      } finally {
        walkInFlight = false;
        stepFinished = null;
        finish();
      }
    },
    releaseWalk,
    async close() {
      closed = true;
      try { await releaseWalk(); } finally { await stopWorker(worker, true); }
    },
    clickClient(x, y) {
      const queuedAtMs = Date.now();
      if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0) {
        return { accepted: false, queuedAtMs, error: 'coordenada de cliente invalida' };
      }
      return run(['--click', String(x), String(y)]);
    },
    clickTile(dx, dy) {
      const queuedAtMs = Date.now();
      if (!Number.isInteger(dx) || !Number.isInteger(dy)) {
        return { accepted: false, queuedAtMs, error: 'delta de tile invalido' };
      }
      const args = ['--click-tile', String(dx), String(dy)];
      if (resolvedViewportFile) args.push('--viewport-file', resolvedViewportFile);
      return run(args);
    },
    attackTile(dx, dy) {
      const queuedAtMs = Date.now();
      if (!Number.isInteger(dx) || !Number.isInteger(dy)) {
        return { accepted: false, queuedAtMs, error: 'delta de tile invalido' };
      }
      const args = ['--attack-tile', String(dx), String(dy)];
      if (resolvedViewportFile) args.push('--viewport-file', resolvedViewportFile);
      return run(args);
    },
    orderTile(dx, dy) {
      const queuedAtMs = Date.now();
      if (!Number.isInteger(dx) || !Number.isInteger(dy)) {
        return { accepted: false, queuedAtMs, error: 'delta de tile invalido' };
      }
      const args = ['--order-tile', String(dx), String(dy)];
      if (resolvedViewportFile) args.push('--viewport-file', resolvedViewportFile);
      return run(args);
    },
    async orderTileAsync(dx, dy) {
      const queuedAtMs = Date.now();
      if (!Number.isInteger(dx) || !Number.isInteger(dy)) {
        return { accepted: false, queuedAtMs, error: 'delta de tile invalido' };
      }
      if (closed) return { accepted: false, queuedAtMs, error: 'Transportador encerrado', transient: true };
      if (persistent && !walkInFlight && !worker?.pending && now() >= retryAt) {
        const reply = await residentOrderTile(dx, dy);
        if (reply || closed) return inputResult(reply ?? { error: 'Transportador encerrado', transient: true }, queuedAtMs);
      }
      const args = ['--order-tile', String(dx), String(dy)];
      if (resolvedViewportFile) args.push('--viewport-file', resolvedViewportFile);
      return await runAsync(args, queuedAtMs);
    },
    async talk(text) {
      const queuedAtMs = Date.now();
      if (typeof text !== 'string' || !text || text.length > 200) {
        return { accepted: false, queuedAtMs, error: 'texto invalido (1..200)' };
      }
      /* Preferir o daemon persistente: ele tem o HeldArrow e reafirma a seta
       * apos o chat (o Enter/WM_CHAR tira o passo em andamento). Fallback para
       * o subprocesso one-shot so' quando o worker nao esta' disponivel. */
      if (persistent && !walkInFlight && !worker?.pending && now() >= retryAt) {
        const reply = await residentTalk(text);
        if (reply || closed) return inputResult(reply ?? { error: 'Transportador encerrado', transient: true }, queuedAtMs);
      }
      return run(['--talk', text]);
    },
    potion(hotkey) {
      const queuedAtMs = Date.now();
      if (typeof hotkey !== 'string' || !hotkey.trim()) {
        return { accepted: false, queuedAtMs, error: 'hotkey vazia' };
      }
      return run(['--potion', hotkey]);
    },
  };
}

function createInputSink({ mode = 'replay', outcomes = [], now = Date.now, ...live } = {}) {
  if (mode === 'live') return createLiveSink(live);
  if (mode !== 'replay') throw Error('modo deve ser live ou replay');
  const calls = [];
  const decide = () => (outcomes[calls.length] ?? true) === true;
  return {
    calls,
    step(direction) {
      const accepted = Number.isInteger(direction) && direction >= 0 && direction <= 7 && decide();
      const result = { accepted, queuedAtMs: now() };
      calls.push({ type: 'step', direction, ...result }); return result;
    },
    clickClient(x, y) {
      const accepted = Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && decide();
      const result = { accepted, queuedAtMs: now() };
      calls.push({ type: 'clickClient', x, y, ...result }); return result;
    },
    clickTile(dx, dy) {
      const accepted = Number.isInteger(dx) && Number.isInteger(dy) && decide();
      const result = { accepted, queuedAtMs: now() };
      calls.push({ type: 'clickTile', dx, dy, ...result }); return result;
    },
    attackTile(dx, dy) {
      const accepted = Number.isInteger(dx) && Number.isInteger(dy) && decide();
      const result = { accepted, queuedAtMs: now() };
      calls.push({ type: 'attackTile', dx, dy, ...result }); return result;
    },
    orderTile(dx, dy) {
      const accepted = Number.isInteger(dx) && Number.isInteger(dy) && decide();
      const result = { accepted, queuedAtMs: now() };
      calls.push({ type: 'orderTile', dx, dy, ...result }); return result;
    },
    talk(text) {
      const accepted = typeof text === 'string' && text.length > 0 && decide();
      const result = { accepted, queuedAtMs: now() };
      calls.push({ type: 'talk', text, ...result }); return result;
    },
    potion(hotkey) {
      const accepted = typeof hotkey === 'string' && hotkey.length > 0 && decide();
      const result = { accepted, queuedAtMs: now() };
      calls.push({ type: 'potion', hotkey, ...result }); return result;
    },
  };
}
module.exports = { createInputSink, createLiveSink };
