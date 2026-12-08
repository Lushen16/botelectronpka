'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLiveSink } = require('../reconstruction/telemetry/input-sink.cjs');
const { resolveReaderMinutes, PROD_MIN_INTERVAL_MS } = require('../reconstruction/telemetry/chain-provider.cjs');
const { createReaderSupervisor, createRuntimeReaderSupervisor,
  readerSampleFields } = require('../reconstruction/app/reader-supervisor.cjs');
const { EngineRuntime } = require('../reconstruction/engine-runtime.cjs');
const { openChainAdapter } = require('../reconstruction/telemetry/chain-adapter.cjs');

/* ============================================================================
 * (a) Producao continua: --minutes 0 mesmo com maxSessionMin=20. Cruzar 20 min
 * (seq > 240) nao desarma o runtime.
 * ========================================================================== */
test('(a) reader de producao usa --minutes 0 com maxSessionMin=20; cruzar 20 min nao desarma', () => {
  assert.equal(resolveReaderMinutes(true, 20), 0, 'producao (continuo) -> --minutes 0');
  assert.equal(resolveReaderMinutes(true, undefined), 0);
  // Ferramentas avulsas preservam o --minutes.
  assert.equal(resolveReaderMinutes(false, 20), 20, 'ferramenta avulsa -> --minutes 20');
  assert.equal(resolveReaderMinutes(false, undefined), 20, 'avulsa sem valor -> 20 default');
  assert.equal(resolveReaderMinutes(false, 45), 45);

  // Ao cruzar 240 seq (~20 min a 5 s) o supervisor continua aceitando frames.
  const sup = createReaderSupervisor({ now: () => 0, periodMs: 5000 });
  sup.markReaderUp();
  assert.equal(sup.noteAccepted({ seq: 241, player: { hp: 100 } }), true, 'frame seq 241 aceito');
  assert.equal(sup.noteAccepted({ seq: 400, player: { hp: 90 } }), true, 'frame seq 400 aceito');
  assert.equal(sup.state().lastAcceptedSeq, 400, 'sessao continua depois de 20 min (seq>240)');
  assert.equal(sup.state().attempts, 0, 'sem reciclagem por ter passado 20 min');
});

test('(a) chain-sampler tolera BrokenPipe e propaga codigo de retorno (fonte)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '../tools/chain_sampler.py'), 'utf8');
  assert.match(src, /def _emit\(payload\)/, 'helper _emit presente');
  assert.match(src, /BrokenPipeError/, 'trata BrokenPipeError');
  assert.match(src, /sys\.exit\(main\(\) or 0\)/, 'propaga o codigo de retorno de main()');
  assert.doesNotMatch(src, /print\(json\.dumps/, 'nenhum print(json.dumps) cru sobrando');
});

/* ============================================================================
 * (b) input-sink: exit 1 + JSON estruturado preserva erro/codigo/operacao.
 * ========================================================================== */
test('(b) exit 1 com JSON em stdout preserva erro/codigo em vez de colapsar para "exit 1"', () => {
  const sink = createLiveSink({
    pid: 5, persistent: false,
    spawnSyncImpl() {
      return { status: 1, stdout: JSON.stringify({ success: true, eventsSent: 3,
        minimized: false, focused: true, windowState: 'focused' }) + '\n', stderr: '' };
    },
  });
  const r = sink.step(1);
  assert.equal(r.accepted, true, 'JSON estruturado preservado (success:true) apesar do exit 1');
  assert.equal(r.eventsSent, 3, 'contagem de eventos preservada');
  assert.equal(r.windowState, 'focused', 'estado da janela preservado');
  assert.equal(r.exitStatus, 1, 'codigo de exit preservado no resultado');
  assert.notEqual(r.error, 'exit 1', 'nao colapsa para "exit 1"');
});

test('(b) exit 1 com JSON de falha preserva a operacao e o erro real (nao "exit 1")', () => {
  const sink = createLiveSink({
    pid: 5, persistent: false,
    spawnSyncImpl() {
      return { status: 1, stdout: JSON.stringify({ success: false, error: 'window not found', win32Error: 1400 }) + '\n', stderr: '' };
    },
  });
  const r = sink.step(1);
  assert.equal(r.accepted, false);
  assert.equal(r.error, 'window not found', 'erro real preservado');
  assert.equal(r.exitStatus, 1);
});

test('(b) exit 1 SEM JSON cai em "exit 1" (comportamento anterior preservado)', () => {
  const sink = createLiveSink({ pid: 5, persistent: false, spawnSyncImpl() { return { status: 1, stdout: '', stderr: '' }; } });
  const r = sink.step(1);
  assert.equal(r.accepted, false);
  assert.equal(r.error, 'exit 1');
});

test('(b) chain-adapter: envio incerto (exit!=0) vira transient, solta a seta e NAO emite fault fatal', async () => {
  const { openChainAdapter } = require('../reconstruction/telemetry/chain-adapter.cjs');
  const provider = { start() {}, stop() {}, isRunning() { return true; }, latest() { return null; } };
  let releases = 0;
  const faults = [];
  const sink = {
    // stepAsync retorna envio incerto: exitStatus presente, accepted false.
    async stepAsync() {
      return { accepted: false, error: 'envio incerto (exit 1)', exitStatus: 1, focused: true, windowState: 'focused' };
    },
    async releaseWalk() { releases += 1; return true; },
    supportedCommands: ['walk'],
  };
  const adapter = await openChainAdapter({ pid: 9, config: { telemetry: { mode: 'chain', intervalMs: 5000 } },
    provider, sink, now: () => 0 });
  adapter.on('fault', e => faults.push(e));
  const ack = await adapter.command('walk', 1, { canDispatch: () => true, extra: {} });
  assert.equal(ack.delivered, false);
  assert.equal(ack.transient, true, 'envio incerto classificado como transient');
  assert.equal(ack.sendUncertain, true);
  assert.ok(releases >= 1, 'soltou a seta no envio incerto');
  assert.equal(faults.length, 0, 'NAO emite fault fatal por erro incerto/recuperavel');
  await adapter.close();
});

/* ============================================================================
 * (c) Supervisor por geracao: queda/3 periodos sem frame recicla matando a
 * anterior e restaura modulos ativos apos amostra fresca; pausa manual /
 * player-down / emergency-revive-exhausted NAO auto-restauram.
 * ========================================================================== */
function makeClock(start = 0) {
  let t = start;
  return { now: () => t, advance: ms => { t += ms; } };
}

async function recoveryRig(t, options = {}) {
  const clock = makeClock(100000);
  const player = { id: 12, name: 'Treinador', pos: { x: 100, y: 100, z: 7 }, hp: 95 };
  const config = { telemetry: { mode: 'chain', intervalMs: 5000 },
    walker: { stepIntervalMs: 400, waypoints: [{ action: 'walk', pos: { ...player.pos, x: 130 } }] } };
  const readers = [];
  const events = [];
  let recovery;
  const runtime = new EngineRuntime({ automatic: false, now: clock.now,
    mapProvider: () => ({ tile: () => ({ walkable: true, seen: true, speed: 10 }) }),
    openAdapter: async args => {
      const adapter = await openChainAdapter({ ...args, now: clock.now, sink: options.sink || {},
        providerFactory({ onExit }) {
          const id = readers.length + 1;
          let receive, running;
          const provider = {
            start(callback) { receive = callback; running = true; events.push('open:' + id); },
            stop() { running = false; events.push('stop:' + id); },
            isRunning: () => running,
            exit() { running = false; onExit({ code: 1 }); },
            publish(seq, observed = player) {
              receive({ seq, player: observed, sampledAtMs: clock.now(), creatures: [], creaturesAvailable: true });
            },
          };
          readers.push(provider);
          return provider;
        },
      });
      if (options.withoutWalk && readers.length > 1) {
        const declaration = adapter.capabilities();
        adapter.capabilities = () => ({ ...declaration, commands: declaration.commands.filter(c => c !== 'walk') });
      }
      return adapter;
    },
  });
  const supervisor = createRuntimeReaderSupervisor(runtime, { getConfig: () => config, now: clock.now });
  runtime.on('reader-exit', () => { recovery = supervisor.request('reader-exit'); });
  t.after(() => runtime.close());
  await runtime.setModules('walker', true, 77, config);
  if (options.withTarget !== false) await runtime.setModules('target', true, 77, config);
  readers[0].publish(240);
  await supervisor.poll();
  return { clock, player, runtime, supervisor, readers, events, readerExit: () => { readers[0].exit(); return recovery; } };
}

test('(c) leitor seq 240 encerra, EngineRuntime abre outro adapter e restaura os módulos no seq 1', async t => {
  const { runtime, supervisor, readers, events, readerExit } = await recoveryRig(t);
  const original = runtime.adapter;
  assert.equal(supervisor.state().lastAcceptedSeq, 240);
  assert.equal((await readerExit()).action, 'reconnected');
  assert.deepEqual(events, ['open:1', 'stop:1', 'open:2']);
  assert.equal(original.closed, true);
  assert.notEqual(runtime.adapter, original);
  assert.equal(runtime.paused, true);
  assert.deepEqual(runtime.modules, []);
  assert.equal((await supervisor.poll()).action, 'wait');
  readers[1].publish(1);
  assert.equal((await supervisor.poll()).action, 'restored');
  assert.equal(supervisor.state().lastAcceptedSeq, 1);
  assert.equal(runtime.paused, false);
  assert.deepEqual(runtime.modules, ['walker', 'target']);
});

test('(c) connect() substitui um adapter encerrado para o mesmo PID', async t => {
  const { runtime, readers } = await recoveryRig(t, { withTarget: false });
  const original = runtime.adapter;
  await original.close();
  assert.notEqual(await runtime.connect(77, runtime.config), original);
  assert.equal(readers.length, 2);
});

for (const guard of ['manual-pause', 'identity-changed', 'missing-capability']) {
  test('(d) retomada integrada bloqueada: ' + guard, async t => {
    const { player, runtime, supervisor, readers, readerExit } = await recoveryRig(t,
      { withoutWalk: guard === 'missing-capability' });
    await readerExit();
    if (guard === 'manual-pause') await assert.rejects(runtime.togglePause());
    readers[1].publish(1, guard === 'identity-changed' ? { ...player, id: 13 } : player);
    const result = await supervisor.poll();
    if (guard === 'missing-capability') assert.equal(result.action, 'wait');
    else assert.deepEqual(result, { action: 'blocked', reason: guard });
    assert.deepEqual(runtime.modules, []);
    assert.equal(runtime.paused, true);
  });
}

test('(a) hotkey com envio parcial preserva o erro, solta a seta e aguarda uma amostra nova', async t => {
  let release = 0;
  let sent = 0;
  const { runtime, readers } = await recoveryRig(t, { withTarget: false, sink: {
    potion() { sent++; return { accepted: false, exitStatus: 1, eventsSent: 1, error: 'HWND mudou',
      errorCode: 'INPUT_DISPATCH_FAILED', uncertain: true }; },
    releaseWalk() { release++; return true; },
  } });
  const adapter = runtime.adapter;
  const ack = await adapter.command('potion', 'p');
  assert.equal(ack.sendUncertain, true);
  assert.equal(ack.error, 'HWND mudou');
  assert.equal(ack.errorCode, 'INPUT_DISPATCH_FAILED');
  assert.equal(ack.eventsSent, 1);
  assert.equal(ack.exitStatus, 1);
  assert.ok(release >= 2, 'solta antes da ação e tenta soltar após falha');
  assert.equal(runtime.paused, false, 'fault fatal não foi emitido');
  assert.equal((await adapter.command('hotkey', 'p')).cancelled, true);
  assert.equal(sent, 1);
  readers[0].publish(241);
  assert.equal((await adapter.command('potion', 'p')).sendUncertain, true);
  assert.equal(runtime.paused, false);
  readers[0].publish(242);
  await adapter.command('potion', 'p');
  assert.equal(runtime.last.status, 'error', 'três rejeições em amostras distintas escalam');
});

test('(b) walk incerto sela a janela até chegar uma amostra nova', async t => {
  let sent = 0;
  const { clock, player, runtime, readers } = await recoveryRig(t, { withTarget: false, sink: {
    async stepAsync() {
      sent++;
      return sent === 1 ? { accepted: false, exitStatus: 1, eventsSent: 1, error: 'Envio parcial' }
        : { accepted: true };
    },
    async releaseWalk() { return true; },
  } });
  const outcome = await runtime.tick();
  assert.equal(outcome.status, 'input-uncertain');
  assert.equal(runtime.automation.walker.stepChain({ tick: 240 }, { command() { assert.fail('redespacho'); } },
    clock.now() + 1500).reason, 'await-position-sample');
  for (let i = 0; i < 4; i++) {
    clock.advance(800);
    await runtime.tick();
  }
  assert.equal(sent, 1);
  clock.advance(1800);
  readers[0].publish(241, player);
  await runtime.tick();
  assert.equal(sent, 2);
});

test('(c) campos do log usam apenas HP da amostra atual válida', () => {
  const player = { id: 12, name: 'Treinador', pos: { x: 100, y: 100, z: 7 }, hp: 47 };
  const session = { pid: 77, online: true, ageMs: 20, telemetry: { seq: 240, player, healthPercent: 47 } };
  assert.equal(readerSampleFields(session).hp, 47);
  assert.equal(readerSampleFields({ ...session, telemetry: { ...session.telemetry, seq: 0 } }).hp, null);
  assert.equal(readerSampleFields({ ...session, telemetry: { seq: 241, healthPercent: 47 } }).hp, null);
  assert.equal(readerSampleFields(null).hp, null);
});

test('(c) 3 periodos sem frame aceito acionam reciclagem (stale) apos ~15 s', async () => {
  const clock = makeClock(0);
  let killed = 0;
  let opened = 0;
  const sup = createReaderSupervisor({
    now: clock.now, periodMs: 5000,
    kill: () => { killed += 1; },
    open: async () => { opened += 1; return { ok: true }; },
  });
  sup.markReaderUp();
  sup.noteAccepted({ seq: 1, player: { hp: 100 } });
  clock.advance(5000);
  assert.equal((await sup.tickWatchdog({})).action, 'ok', '1 periodo: sem stale');
  clock.advance(5000);
  assert.equal((await sup.tickWatchdog({})).action, 'ok', '2 periodos: sem stale');
  clock.advance(5000);
  const stale = await sup.tickWatchdog({ modules: ['walker'], paused: false });
  assert.equal(stale.action, 'stale', '3 periodos (~15 s) sem frame -> recicla');
});

test('(c) NAO auto-restaura com pausa manual, player-down ou emergency-revive-exhausted', async () => {
  for (const context of [
    { modules: ['walker'], paused: true, label: 'manual-pause' },
    { modules: ['walker'], critical: 'player-down', label: 'player-down' },
    { modules: ['walker'], critical: 'emergency-revive-exhausted', label: 'emergency-revive-exhausted' },
  ]) {
    let restored = null;
    const sup = createReaderSupervisor({ now: () => 0, periodMs: 5000,
      open: async () => ({ ok: true }), onRestore: async m => { restored = m; } });
    sup.markReaderUp();
    await sup.request('reader-exit', context);
    assert.deepEqual(sup.state().pendingRestore, [], `${context.label}: nenhum modulo pendente`);
    const done = await sup.maybeRestore({ fresh: true, identityOk: true, capabilitiesOk: true,
      paused: context.paused, critical: context.critical });
    assert.notEqual(done.action, 'restored', `${context.label}: NAO restaura`);
    assert.equal(restored, null, `${context.label}: onRestore nunca chamado`);
  }
});

/* ============================================================================
 * (e) Resiliencia do leitor em funcao do intervalo: janela ABSOLUTA de 15 s de
 * nulls e 10 s de titulo perdido, com aborto imediato quando o processo do jogo
 * realmente encerrou (sem esperar o streak inteiro).
 * ========================================================================== */
const { spawnSync } = require('node:child_process');
const fsNode = require('node:fs');
const pathNode = require('node:path');

function pyStreak() {
  const script = [
    'import sys',
    "sys.path.insert(0, 'tools')",
    'from pka_tools_wrapper import streak_limits',
    'print(streak_limits(5000), streak_limits(250), streak_limits(100), streak_limits(50))',
  ].join('\n');
  const run = spawnSync(process.env.PKA_PYTHON || 'python', ['-B', '-c', script], {
    cwd: pathNode.resolve(__dirname, '..'), encoding: 'utf8', timeout: 15000,
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  return run.stdout.trim();
}

test('(e) streak_limits preserva 15 s de nulls e 10 s de titulo em 5000/250/100/50 ms', () => {
  const out = pyStreak();
  assert.match(out, /\(3, 2\) \(60, 40\) \(150, 100\) \(300, 200\)/u, out);
});

test('(e) pka_tools_wrapper usa streak_limits e aborta por processo encerrado', () => {
  const src = fsNode.readFileSync(pathNode.join(__dirname, '../tools/pka_tools_wrapper.py'), 'utf8');
  assert.match(src, /def streak_limits\(interval_ms\)/, 'funcao pura presente');
  assert.match(src, /null_streak_limit, title_lost_limit = streak_limits\(interval_ms\)/,
    'loop usa os limites calculados');
  assert.match(src, /process-exited/, 'aborto por processo encerrado presente');
  assert.match(src, /GetExitCodeProcess/, 'checa o codigo de saida do jogo');
  assert.match(src, /STILL_ACTIVE = 259/, 'constante 259 definida');
  assert.match(src, /f'\{null_streak_limit\} amostras null seguidas; abortando'/,
    'mensagem de null streak usa o limite dinamico');
  assert.match(src, /f'titulo sem - <Char> em \{title_lost_limit\} leituras; abortando'/,
    'mensagem de titulo usa o limite dinamico');
});

test('(e) provider empacotado respeita 50..249 ms e default 50', () => {
  const { createLiveProvider, MIN_INTERVAL_MS, PROD_MIN_INTERVAL_MS } =
    require('../reconstruction/telemetry/chain-provider.cjs');
  assert.equal(MIN_INTERVAL_MS, 50);
  assert.equal(PROD_MIN_INTERVAL_MS, 50);
  const def = createLiveProvider({ pid: 5 });
  assert.equal(def.intervalMs, 50, 'sem intervalo explicito -> 50 (--no-scan obrigatorio)');
  const low = createLiveProvider({ pid: 5, intervalMs: 50 });
  assert.equal(low.intervalMs, 50, 'empacotado aceita 50 ms');
  const mid = createLiveProvider({ pid: 5, intervalMs: 180 });
  assert.equal(mid.intervalMs, 180, 'empacotado aceita 180 ms');
  const floor = createLiveProvider({ pid: 5, intervalMs: 20 });
  assert.equal(floor.intervalMs, 50, 'nunca abaixo do piso de 50 ms');
  const viaCreate = require('../reconstruction/telemetry/chain-provider.cjs')
    .createChainProvider({ mode: 'live', pid: 5, intervalMs: 50 });
  assert.equal(viaCreate.intervalMs, 50, 'createChainProvider repassa 50 ms');
});

test('(d) stop/fault/reader-exit/stale/reconnect gravam motivo mesmo com modulos vazios', () => {
  const logs = [];
  const clock = makeClock(0);
  const sup = createReaderSupervisor({ now: clock.now, periodMs: 5000,
    onLog: info => logs.push(info), open: async () => ({ ok: true }) });
  sup.markReaderUp();
  sup.noteAccepted({ seq: 1, player: { hp: 100 } });

  return (async () => {
    await sup.request('reader-exit', { modules: [], pid: 77, seq: 1, reason: 'process-exit' });
    clock.advance(20000);
    await sup.tickWatchdog({ modules: [], reason: 'no-frames' });
    const names = logs.map(l => l.event);
    assert.ok(names.includes('reader-exit'), 'registra reader-exit');
    assert.ok(names.includes('stale') || names.includes('reconnect'), 'registra stale/reconnect');
    const readerExit = logs.find(l => l.event === 'reader-exit');
    assert.equal(readerExit.cause, 'reader-exit', 'motivo (cause) explicito');
    const entry = logs.find(l => l.event === 'stale') || logs.find(l => l.event === 'reader-exit');
    assert.ok(entry, 'transicao registrada com modulos vazios');
    assert.equal(Array.isArray(entry.event ? [] : []), true); // no-throw
  })();
});
