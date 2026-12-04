'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  parseRelaunchWaitPid,
  buildRelaunchArgs,
  acquireSingleInstanceLock,
  createRelaunchHandler,
} = require('../reconstruction/app/relaunch.cjs');

test('parseRelaunchWaitPid and buildRelaunchArgs preserve flags and replace stale wait pid', () => {
  assert.equal(parseRelaunchWaitPid(['electron.exe', 'reconstruction/app']), null);
  assert.equal(parseRelaunchWaitPid(['electron.exe', '--relaunch-wait=0']), null);
  assert.equal(parseRelaunchWaitPid(['electron.exe', '--relaunch-wait=-5']), null);
  assert.equal(parseRelaunchWaitPid(['electron.exe', '--relaunch-wait=abc']), null);
  assert.equal(parseRelaunchWaitPid(['electron.exe', 'reconstruction/app', '--relaunch-wait=4321']), 4321);

  assert.deepEqual(
    buildRelaunchArgs(['electron.exe', 'reconstruction/app', '--dev', '--relaunch-wait=111'], 222),
    ['reconstruction/app', '--dev', '--relaunch-wait=222'],
  );
  assert.deepEqual(
    buildRelaunchArgs(['electron.exe', 'reconstruction/app', '--relaunch-wait=111'], 0),
    ['reconstruction/app'],
  );
});

test('acquireSingleInstanceLock only retries when launched with a valid --relaunch-wait pid', () => {
  let plainAttempts = 0;
  const plainApp = {
    requestSingleInstanceLock() {
      plainAttempts += 1;
      return false;
    },
  };
  let sleeps = 0;
  assert.equal(acquireSingleInstanceLock(plainApp, ['electron.exe', 'app'], {
    maxAttempts: 5,
    sleepMs: 10,
    sleep() { sleeps += 1; },
  }), false);
  assert.equal(plainAttempts, 1);
  assert.equal(sleeps, 0);

  let retryAttempts = 0;
  const retryApp = {
    requestSingleInstanceLock() {
      retryAttempts += 1;
      return retryAttempts >= 4;
    },
  };
  let retrySleeps = 0;
  assert.equal(acquireSingleInstanceLock(retryApp, ['electron.exe', 'app', '--relaunch-wait=777'], {
    maxAttempts: 5,
    sleepMs: 10,
    sleep() { retrySleeps += 1; },
  }), true);
  assert.equal(retryAttempts, 4);
  assert.equal(retrySleeps, 3);

  let exhaustedAttempts = 0;
  const busyApp = {
    requestSingleInstanceLock() {
      exhaustedAttempts += 1;
      return false;
    },
  };
  assert.equal(acquireSingleInstanceLock(busyApp, ['electron.exe', 'app', '--relaunch-wait=777'], {
    maxAttempts: 3,
    sleepMs: 0,
  }), false);
  assert.equal(exhaustedAttempts, 4);
});

test('createRelaunchHandler executes teardown in strict order and blocks concurrent calls', async () => {
  const trace = [];
  let releaseRuntime;
  let relaunchOptions = null;
  const env = { ELECTRON_RUN_AS_NODE: '1', ELECTRON_NO_ASAR: '1', KEEP: 'ok' };

  const handler = createRelaunchHandler({
    app: {
      releaseSingleInstanceLock() { trace.push('releaseLock'); },
      relaunch(opts) {
        assert.ok(!('ELECTRON_RUN_AS_NODE' in env), 'must clear ELECTRON_RUN_AS_NODE before relaunch');
        assert.ok(!('ELECTRON_NO_ASAR' in env), 'must clear ELECTRON_NO_ASAR before relaunch');
        assert.equal(env.KEEP, 'ok');
        relaunchOptions = opts;
        trace.push('relaunch');
      },
      exit(code) { trace.push(['exit', code]); },
    },
    session: {
      defaultSession: {
        async clearCache() { trace.push('clearCache'); },
        async clearCodeCaches() { trace.push('clearCodeCaches'); },
      },
    },
    onBeforeClose() { trace.push('beforeClose'); },
    unregisterShortcuts() { trace.push('unregisterShortcuts'); },
    closeLook() { trace.push('closeLook'); },
    closeMonitor() { trace.push('closeMonitor'); },
    closeRuntime() {
      trace.push('closeRuntime:start');
      return new Promise(resolve => {
        releaseRuntime = () => { trace.push('closeRuntime:end'); resolve(); };
      });
    },
    stopProviders() { trace.push('stopProviders'); },
    getWindow() {
      return {
        isDestroyed() { return false; },
        destroy() { trace.push('destroyWindow'); },
      };
    },
    env,
    argv: ['electron.exe', 'reconstruction/app', '--relaunch-wait=10'],
    pid: 999,
    execPath: 'C:\\app\\electron.exe',
  });

  const first = handler();
  await Promise.resolve();
  const duplicate = await handler();
  assert.deepEqual(duplicate, { accepted: false, busy: true });

  releaseRuntime();
  const result = await first;
  assert.deepEqual(result, { accepted: true });

  assert.deepEqual(trace, [
    'beforeClose',
    'unregisterShortcuts',
    'closeLook',
    'closeMonitor',
    'closeRuntime:start',
    'closeRuntime:end',
    'stopProviders',
    'clearCache',
    'clearCodeCaches',
    'releaseLock',
    'relaunch',
    'destroyWindow',
    ['exit', 0],
  ]);
  assert.deepEqual(relaunchOptions, {
    execPath: 'C:\\app\\electron.exe',
    args: ['reconstruction/app', '--relaunch-wait=999'],
  });
});

test('preload, main, and UI files expose Atualização relaunch contracts cleanly', () => {
  const root = path.resolve(__dirname, '..');
  const preloadSrc = fs.readFileSync(path.join(root, 'reconstruction/app/preload.cjs'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(root, 'reconstruction/app/main.cjs'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(root, 'reconstruction/app/ui/index.html'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(root, 'reconstruction/app/ui/style.css'), 'utf8');
  const appSrc = fs.readFileSync(path.join(root, 'reconstruction/app/ui/app.js'), 'utf8');

  assert.match(preloadSrc, /contextBridge\.exposeInMainWorld\('pka',exposed\.pka\)/u);
  assert.match(preloadSrc, /contextBridge\.exposeInMainWorld\('pkaApp',\{relaunch:\(\)=>ipcRenderer\.invoke\('pka-app:relaunch'\)\}\)/u);
  assert.match(mainSrc, /acquireSingleInstanceLock\(app,\s*process\.argv\)/u);
  assert.match(mainSrc, /ipcMain\.handle\('pka-app:relaunch'/u);
  assert.match(mainSrc, /event\.senderFrame\.url\s*!==\s*'pka:\/\/app\/index\.html'/u);
  assert.match(mainSrc, /if\s*\(smoke\s*\|\|\s*audit\)\s*return\s*\{\s*accepted:\s*true,\s*skipped:\s*true\s*\}/u);
  assert.match(htmlSrc, /id="reload-app"[^>]*class="reload-update"[^>]*>Atualização<\/button>/u);
  assert.match(cssSrc, /button\.reload-update\s*\{[^}]*background:\s*#1d6fe8/u);
  assert.match(appSrc, /\$\("reload-app"\)\?\.addEventListener\("click"/u);
  assert.match(appSrc, /window\.pkaApp\.relaunch\(\)/u);
});

test('relaunch prossegue mesmo se o closeRuntime travar (sessao de jogo viva)', async () => {
  let relaunched = false, exited = false;
  const handler = createRelaunchHandler({
    app: {
      releaseSingleInstanceLock() {},
      relaunch() { relaunched = true; },
      exit(code) { exited = code === 0; },
    },
    session: {},
    closeRuntime() { return new Promise(() => {}); }, // nunca resolve
    getWindow: () => null,
    env: {},
    argv: ['electron.exe', 'reconstruction/app'],
    pid: 5,
    execPath: 'e.exe',
    cleanupTimeoutMs: 50,
  });
  const result = await handler();
  assert.deepEqual(result, { accepted: true }, 'relaunch nao pode ficar preso no closeRuntime');
  assert.equal(relaunched, true, 'relaunch deve ser disparado');
  assert.equal(exited, true, 'processo deve sair para a nova instancia subir');
});
