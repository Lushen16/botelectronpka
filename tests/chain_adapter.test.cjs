'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { openChainAdapter, formatSilentTalkCommand } = require('../reconstruction/telemetry/chain-adapter.cjs');
const { createChainProvider } = require('../reconstruction/telemetry/chain-provider.cjs');
const { createSeededRandom } = require('../reconstruction/engines/seeded-random.cjs');
const { createLiveSink } = require('../reconstruction/telemetry/input-sink.cjs');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');

function fakeProvider() {
  let cb = null;
  return {
    stopped: false,
    start(fn) { cb = fn; },
    stop() { this.stopped = true; cb = null; },
    emit(frame) { if (cb) cb(frame); },
  };
}

function fakeSink(outcome = true) {
  return { calls: [], step(direction) { this.calls.push(direction); return { accepted: outcome, queuedAtMs: 1 }; } };
}

function processOfInput({ ready = true, readyDelay = 0, onStep }) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stdin = new Writable({
    write(chunk, _encoding, done) {
      onStep(JSON.parse(chunk.toString()), child);
      done();
    },
  });
  child.kill = () => { child.emit('close', 1); return true; };
  child.stdin.on('finish', () => child.emit('close', 0));
  if (ready && readyDelay) setTimeout(() => child.stdout.write('{"ready":true}\n'), readyDelay);
  else if (ready) queueMicrotask(() => child.stdout.write('{"ready":true}\n'));
  else queueMicrotask(() => child.emit('close', 2));
  return child;
}

test('pausa e combate pedem a soltura da seta mantida antes da próxima ação', async () => {
  const ordem = [];
  const sink = createLiveSink({
    pid: 7, persistent: true,
    spawnImpl: () => processOfInput({ onStep(request, worker) {
      if (request.talk !== undefined) {
        ordem.push('talk');
        worker.stdout.write(JSON.stringify({ id: request.id, success: true, heldDirection: null, reasserted: null }) + '\n');
        return;
      }
      ordem.push(request.release ? 'soltar' : 'pressionar');
      worker.stdout.write(JSON.stringify({ id: request.id, success: true,
        heldDirection: request.release ? null : request.direction }) + '\n');
    } }),
    spawnSyncImpl() {
      ordem.push('ação');
      return { status: 0, stdout: '{"success":true}' };
    },
  });
  const adapter = await openChainAdapter({ pid: 7, provider: fakeProvider(), sink });
  try {
    assert.equal((await adapter.command('walk', 1, { extra: { holdMs: 470 } })).delivered, true);
    assert.equal(await adapter.pauseWalker(true), true);
    await adapter.command('walk', 1, { extra: { holdMs: 470 } });
    assert.equal((await adapter.command('talk', 'm1')).delivered, true);
    /* `talk` agora vai pelo DAEMON persistente (para reafirmar o HeldArrow),
     * nao pelo subprocesso one-shot — por isso vira 'talk', nao 'ação'. */
    assert.deepEqual(ordem, ['pressionar', 'soltar', 'pressionar', 'soltar', 'talk']);
  } finally { await adapter.close(); }
});

test('queda do worker durante uma seta mantida dispara só key-up de emergência', async () => {
  const enviado = [];
  const sink = createLiveSink({
    pid: 7, persistent: true,
    spawnImpl: () => processOfInput({ onStep(_request, worker) { worker.kill(); } }),
    execFileImpl(_cmd, args, _options, done) {
      enviado.push(args.slice(-2));
      done(null, '{"success":true}', '');
    },
  });
  try {
    assert.equal((await sink.stepAsync(1, () => true, 470)).transient, true);
    assert.deepEqual(enviado, [['--release-direction', '1']]);
  } finally { await sink.close(); }
});

test('worker aceita boot frio de 500 ms, valida cancelamento antes do envio e volta após fallback', async () => {
  let lancamentos = 0, mensagens = 0, fallback = 0, now = 10000;
  const sink = createLiveSink({
    pid: 7, persistent: true, now: () => now,
    spawnImpl() {
      lancamentos++;
      return processOfInput({ ready: lancamentos !== 1, readyDelay: 500, onStep(request, worker) {
        mensagens++;
        worker.stdout.write(JSON.stringify({ id: request.id, success: true }) + '\n');
      } });
    },
    execFileImpl(_cmd, _args, _options, done) { fallback++; done(null, '{"success":true}', ''); },
  });
  try {
    assert.equal((await sink.stepAsync(1)).accepted, true);
    now += 2100;
    assert.equal((await sink.stepAsync(1, () => false)).cancelled, true);
    assert.equal(mensagens, 0);
    assert.equal((await sink.stepAsync(1)).accepted, true);
    assert.deepEqual({ lancamentos, mensagens, fallback }, { lancamentos: 2, mensagens: 1, fallback: 1 });
  } finally {
    await sink.close();
  }
});

test('adapter reaproveita um worker de setas, mantém IDs e solicita EOF no fechamento', async () => {
  let launches = 0;
  const requests = [];
  let child;
  const sink = createLiveSink({
    pid: 7, persistent: true,
    spawnImpl(_command, args) {
      launches++;
      assert.deepEqual(args.slice(-3), ['--pid', '7', '--daemon']);
      return child = processOfInput({ onStep(request, worker) {
        requests.push(request);
        worker.stdout.write(JSON.stringify({ id: request.id, success: true, eventsSent: 2,
          startedAtMs: Date.now(), queuedAtMs: Date.now() }) + '\n');
      } });
    },
    execFileImpl() { assert.fail('Worker disponível deve processar o passo'); },
  });
  const adapter = await openChainAdapter({ pid: 7, provider: fakeProvider(), sink });
  try {
    const first = adapter.command('walk', 1);
    const busy = await adapter.command('walk', 1);
    assert.equal(busy.transient, true);
    assert.ok(Number.isFinite((await first).startedAtMs));
    assert.equal((await adapter.command('walk', 5)).delivered, true);
    assert.equal(launches, 1);
    assert.deepEqual(requests, [{ id: 1, direction: 1 }, { id: 2, direction: 5 }]);
  } finally {
    await adapter.close();
  }
  assert.equal(child.stdin.writableEnded, true);
});

test('worker indisponível antes do envio usa fallback e queda após envio evita repetir comando incerto', async () => {
  for (const ready of [false, true]) {
    let comandos = 0, fallback = 0;
    const sink = createLiveSink({ pid: 7, persistent: true,
      spawnImpl: () => processOfInput({ ready, onStep(_request, worker) { comandos++; worker.kill(); } }),
      execFileImpl(_cmd, _args, _options, done) { fallback++; done(null, '{"success":true}', ''); },
    });
    const adapter = await openChainAdapter({ pid: 7, provider: fakeProvider(), sink });
    const faults = [];
    adapter.on('fault', error => faults.push(error));
    try {
      const first = await adapter.command('walk', 1);
      assert.equal(first.delivered, !ready);
      assert.equal(fallback, ready ? 0 : 1);
      assert.equal((await adapter.command('walk', 1)).delivered, true);
      assert.equal(comandos, ready ? 1 : 0);
      assert.deepEqual(faults, []);
    } finally {
      await adapter.close();
    }
  }
});

test('adapter publica jogador do frame e caminha pelo sink', async () => {
  const provider = fakeProvider();
  const sink = fakeSink();
  const adapter = await openChainAdapter({ pid: 7, config: { telemetry: { intervalMs: 2000 } }, provider, sink });
  assert.deepEqual(adapter.getSnapshot().telemetry.player, null);
  provider.emit({ seq: 1, sampledAtMs: 5, player: { name: 'Ash', id: 1, hp: 100, pos: { x: 1, y: 2, z: 7 } } });
  assert.equal(adapter.getSnapshot().telemetry.player.name, 'Ash');
  const result = await adapter.command('walk', 4);
  assert.equal(result.delivered, true);
  assert.deepEqual(sink.calls, [4]);
  await adapter.close();
  assert.equal(provider.stopped, true);
});

test('walk rejeitado emite fault e close limpa listeners', async () => {
  const provider = fakeProvider();
  const faults = [];
  const adapter = await openChainAdapter({ pid: 7, config: {}, provider, sink: fakeSink(false) });
  adapter.on('fault', error => faults.push(error.message));
  await assert.rejects(() => adapter.command('walk', 1), /walk rejeitado/);
  assert.equal(faults.length, 1);
  await adapter.close();
});

test('comando desconhecido nao chama o sink', async () => {
  const sink = fakeSink();
  const adapter = await openChainAdapter({ pid: 7, provider: fakeProvider(), sink });
  const result = await adapter.command('revive', 'x');
  assert.equal(result.unsupported, true);
  assert.deepEqual(sink.calls, []);
  await adapter.close();
});

test('prng com a mesma semente repete a sequencia', () => {
  const a = createSeededRandom(42);
  const b = createSeededRandom(42);
  const c = createSeededRandom(43);
  const first = [a(), a(), a()];
  assert.deepEqual(first, [b(), b(), b()]);
  assert.notDeepEqual(first, [c(), c(), c()]);
});

test('adapter propaga items[], itemsAvailable e habilita useWith somente quando itemsAvailable=true', async () => {
  const provider = fakeProvider();
  const sink = fakeSink();
  const adapter = await openChainAdapter({ pid: 7, config: {}, provider, sink });

  assert.equal(adapter.getSnapshot().telemetry.itemsAvailable, false);
  assert.deepEqual(adapter.getSnapshot().telemetry.items, []);
  assert.equal(adapter.capabilities().commands.includes('useWith'), false);
  assert.equal((await adapter.command('useWith', { x: 1, y: 2, key: 'F1' })).unsupported, true);

  const corpse = { id: 4007, pos: { x: 2963, y: 2268, z: 7 }, stack: 1, va: '0x28be5c294d0' };
  provider.emit({ seq: 1, sampledAtMs: 10, player: { name: 'Ash', id: 1, hp: 100, pos: { x: 2962, y: 2268, z: 7 } }, itemsAvailable: true, items: [corpse] });
  const snap1 = adapter.getSnapshot().telemetry;
  assert.equal(snap1.itemsAvailable, true);
  assert.deepEqual(snap1.items, [corpse]);
  assert.equal(adapter.capabilities().commands.includes('useWith'), true);
  assert.equal(adapter.supportedCommands.includes('useWith'), true);
  snap1.items[0].id = 0;
  assert.equal(adapter.getSnapshot().telemetry.items[0].id, 4007);

  provider.emit({ seq: 2, sampledAtMs: 20, player: { name: 'Ash', id: 1, hp: 100, pos: { x: 2962, y: 2268, z: 7 } }, itemsAvailable: true, items: [] });
  const snap2 = adapter.getSnapshot().telemetry;
  assert.equal(snap2.itemsAvailable, true);
  assert.deepEqual(snap2.items, []);
  assert.equal(adapter.capabilities().commands.includes('useWith'), true);

  provider.emit({ seq: 3, sampledAtMs: 30, player: { name: 'Ash', id: 1, hp: 100, pos: { x: 2962, y: 2268, z: 7 } }, itemsAvailable: false, items: [corpse] });
  assert.equal(adapter.getSnapshot().telemetry.itemsAvailable, false);
  assert.deepEqual(adapter.getSnapshot().telemetry.items, []);
  assert.equal(adapter.capabilities().commands.includes('useWith'), false);

  await adapter.close();
});

test('createChainProvider propaga --items e --tile-blocks-rva quando configurado', async () => {
  const spawned = [];
  const child = { stdout: { setEncoding() {}, on() {}, removeAllListeners() {} }, on() {}, removeAllListeners() {}, kill() {} };
  const provider = createChainProvider({
    mode: 'live',
    pid: 15280,
    chainRva: '0x3A03598',
    mapTileBlocksRva: '0x3a047d0',
    tileRadius: 2,
    spawnImpl: (cmd, args) => { spawned.push({ cmd, args }); return child; },
  });
  provider.start(() => {});
  assert.equal(spawned.length, 1);
  assert.ok(spawned[0].args.includes('--items'));
  assert.ok(spawned[0].args.includes('--tile-blocks-rva'));
  assert.ok(spawned[0].args.includes('0x3a047d0'));
  assert.ok(spawned[0].args.includes('--tile-radius'));
  assert.ok(spawned[0].args.includes('2'));
  provider.stop();
});

test('adapter tolera intervalo de 5000 ms sem aceitar amostra de 10 s como fresca', async () => {
  let nowMs = 10_000;
  const provider = fakeProvider();
  const sink = fakeSink();
  const adapter = await openChainAdapter({
    pid: 7,
    config: { telemetry: { mode: 'chain', intervalMs: 5000 } },
    provider,
    sink,
    now: () => nowMs,
  });
  provider.emit({ seq: 1, sampledAtMs: 10_000, player: { name: 'Ash', id: 1, hp: 100, pos: { x: 100, y: 200, z: 7 } } });
  nowMs = 15_000;
  const fresh = adapter.getSnapshot();
  assert.equal(fresh.stale, false);
  assert.equal(fresh.ageMs, 5000);
  assert.equal(fresh.telemetry.mode, 'chain');
  assert.equal(fresh.telemetry.intervalMs, 5000);
  nowMs = 20_000;
  const expired = adapter.getSnapshot();
  assert.equal(expired.stale, true);
  await adapter.close();
});

test('EngineRuntime em modo chain executa walker e aceita ACK {status:0, delivered:true}', async () => {
  const { EngineRuntime } = require('../reconstruction/engine-runtime.cjs');
  let nowMs = 1_000;
  const provider = fakeProvider();
  const sink = fakeSink();
  const runtime = new EngineRuntime({
    now: () => nowMs,
    automatic: false,
    openAdapter: async options => openChainAdapter({ ...options, provider, sink, now: () => nowMs }),
  });
  const config = {
    telemetry: { mode: 'chain', intervalMs: 5000 },
    walker: {
      waypoints: [
        { action: 'walk', pos: { x: 100, y: 200, z: 7 } },
        { action: 'walk', pos: { x: 101, y: 200, z: 7 } },
      ],
    },
  };
  await runtime.setModules('walker', true, 7, config);
  provider.emit({ seq: 1, sampledAtMs: 2_000, player: { name: 'Ash', id: 42, hp: 100, pos: { x: 99, y: 200, z: 7 } }, creaturesAvailable: true, creatures: [] });
  nowMs = 2_100;
  const tick1 = await runtime.tick();
  assert.equal(tick1.status, 'walker');
  assert.deepEqual(tick1.faults, []);
  assert.equal(tick1.emitted.length, 1);
  assert.equal(tick1.emitted[0][0], 'walk');
  assert.equal(sink.calls.length, 1);
  await runtime.close();
});

test('walker-input-ui aceita sessao chain nao-stale com ageMs=4500', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const src = fs.readFileSync(path.join(__dirname, '..', 'reconstruction', 'walker-input-ui.js'), 'utf8');
  const model = {
    validPosition: pos => Boolean(pos && Number.isFinite(pos.x) && Number.isFinite(pos.y) && Number.isFinite(pos.z)),
    currentPosition: () => null,
  };
  const win = { PkaWalker: model };
  vm.runInNewContext(src, { window: win });
  const pos = model.currentPosition({
    online: true,
    stale: false,
    ageMs: 4500,
    telemetry: { source: 'chain', nativeVerified: true, position: { x: 2970, y: 2265, z: 7 } },
  });
  assert.deepEqual(pos, { x: 2970, y: 2265, z: 7 });
});

test('T5: padrao de producao respeita o piso do leitor e provider inclui --no-scan', () => {
  const { MIN_INTERVAL_MS, PROD_MIN_INTERVAL_MS } = require('../reconstruction/telemetry/chain-provider.cjs');
  assert.ok(PROD_MIN_INTERVAL_MS >= MIN_INTERVAL_MS && PROD_MIN_INTERVAL_MS >= 50);
  const spawned = [];
  const child = { stdout: { setEncoding() {}, on() {}, removeAllListeners() {} }, on() {}, removeAllListeners() {}, kill() {} };
  const provider = createChainProvider({
    mode: 'live',
    pid: 15280,
    chainRva: '0x3A03598',
    spawnImpl: (cmd, args) => { spawned.push({ cmd, args }); return child; },
  });
  provider.start(() => {});
  assert.ok(spawned[0].args.includes('--no-scan'));
  provider.stop();
});

test('T5: chain-adapter repassa o intervalo configurado ao provider ate MIN_INTERVAL_MS', async () => {
  const { MIN_INTERVAL_MS, PROD_MIN_INTERVAL_MS } = require('../reconstruction/telemetry/chain-provider.cjs');
  const cases = [[undefined, PROD_MIN_INTERVAL_MS], [MIN_INTERVAL_MS, MIN_INTERVAL_MS],
    [MIN_INTERVAL_MS - 1, MIN_INTERVAL_MS], [MIN_INTERVAL_MS + 17, MIN_INTERVAL_MS + 17]];
  for (const [wanted, expected] of cases) {
    const intervals = [];
    const adapter = await openChainAdapter({
      pid: 7, config: { telemetry: { intervalMs: wanted } }, sink: fakeSink(),
      clientHotkeysLoader: () => ({ available: false }),
      providerFactory(options) { intervals.push(options.intervalMs); return fakeProvider(); },
    });
    try {
      assert.deepEqual(intervals, [expected]);
      assert.equal(adapter.intervalMs, expected);
    } finally { await adapter.close(); }
  }
});

test('T3: mode replay usa replayAdapter com zero spawns e adapterFor padrao e chain', async () => {
  const { EngineRuntime } = require('../reconstruction/engine-runtime.cjs');
  const { openReplayAdapter } = require('../reconstruction/telemetry/replay-adapter.cjs');
  const runtime = new EngineRuntime({ automatic: false });
  assert.equal(runtime.adapterFor({ telemetry: { mode: 'replay' } }), openReplayAdapter);
  assert.equal(runtime.adapterFor({}), openChainAdapter);
  const replay = await openReplayAdapter({
    pid: 0,
    config: {
      telemetry: {
        mode: 'replay',
        replayFrames: [{ seq: 1, sampledAtMs: Date.now(), player: { id: 1, name: 'Ash', hp: 100, pos: { x: 10, y: 20, z: 7 } }, creaturesAvailable: true, creatures: [] }],
      },
    },
  });
  const snap = replay.getSnapshot();
  assert.equal(snap.telemetry.mode, 'replay');
  assert.equal(snap.telemetry.nativeVerified, false);
  await replay.close();
});

test('chain-adapter aceita hotkey, combo, potion numerico, attackTile e useWith antecipado em looting', async () => {
  const provider = fakeProvider();
  const sink = {
    calls: [],
    step(direction) { this.calls.push(['step', direction]); return { accepted: true, queuedAtMs: 1 }; },
    attackTile(dx, dy) { this.calls.push(['attackTile', dx, dy]); return { accepted: true, queuedAtMs: 2 }; },
    clickTile(dx, dy) { this.calls.push(['clickTile', dx, dy]); return { accepted: true, queuedAtMs: 3 }; },
    clickClient(x, y) { this.calls.push(['clickClient', x, y]); return { accepted: true, queuedAtMs: 4 }; },
    talk(text) { this.calls.push(['talk', text]); return { accepted: true, queuedAtMs: 5 }; },
    potion(hotkey) { this.calls.push(['potion', hotkey]); return { accepted: true, queuedAtMs: 6 }; },
  };
  const adapter = await openChainAdapter({
    pid: 7,
    config: { telemetry: { mode: 'chain', intervalMs: 5000 }, looting: { captureEnabled: true } },
    provider,
    sink,
  });
  assert.ok(adapter.capabilities().commands.includes('hotkey'));
  assert.ok(adapter.capabilities().commands.includes('combo'));
  assert.ok(adapter.capabilities().commands.includes('useWith'));

  provider.emit({ seq: 1, sampledAtMs: 10, player: { id: 1, name: 'Ash', hp: 100, pos: { x: 100, y: 200, z: 7 } }, itemsAvailable: true, items: [] });
  assert.equal((await adapter.command('hotkey', 'F5')).delivered, true);
  assert.equal((await adapter.command('potion', 3)).delivered, true);
  assert.equal((await adapter.command('combo', '!autocombo')).delivered, true);
  assert.equal((await adapter.command('attack', { pos: { x: 102, y: 199, z: 7 } })).delivered, true);
  assert.equal((await adapter.command('useWith', { x: 101, y: 201, key: 'F9' })).delivered, true);

  assert.deepEqual(sink.calls, [
    ['potion', 'F5'],
    ['potion', '3'],
    ['talk', '#s !autocombo'],
    ['attackTile', 2, -1],
    ['potion', 'F9'],
    ['clickTile', 1, 1],
  ]);
  await adapter.close();
});

test('EngineRuntime em chain ativa target/healer/looting/walker, reabre para items e despacha capture via useWith', async () => {
  const { EngineRuntime } = require('../reconstruction/engine-runtime.cjs');
  let nowMs = 1_000;
  let opens = 0;
  const provider = fakeProvider();
  const sink = {
    calls: [],
    step(direction) { this.calls.push(['step', direction]); return { accepted: true, queuedAtMs: nowMs }; },
    attackTile(dx, dy) { this.calls.push(['attackTile', dx, dy]); return { accepted: true, queuedAtMs: nowMs }; },
    clickTile(dx, dy) { this.calls.push(['clickTile', dx, dy]); return { accepted: true, queuedAtMs: nowMs }; },
    clickClient(x, y) { this.calls.push(['clickClient', x, y]); return { accepted: true, queuedAtMs: nowMs }; },
    talk(text) { this.calls.push(['talk', text]); return { accepted: true, queuedAtMs: nowMs }; },
    potion(hotkey) { this.calls.push(['potion', hotkey]); return { accepted: true, queuedAtMs: nowMs }; },
  };
  const runtime = new EngineRuntime({
    now: () => nowMs,
    automatic: false,
    openAdapter: async options => {
      opens += 1;
      return openChainAdapter({ ...options, provider, sink, now: () => nowMs });
    },
  });
  const baseCfg = {
    telemetry: { mode: 'chain', intervalMs: 5000 },
    walker: { stepIntervalMs: 0, waypoints: [{ action: 'walk', pos: { x: 105, y: 200, z: 7 } }] },
    target: { monsters: ['*'], combo: { enabled: true, useNativeSequence: true, nativeHotkey: 'F1', useMedicine: true, medicineHotkey: 'F3' }, autoRevive: { enabled: true, hotkey: 'F4' } },
    hoenn: { potionHpPercent: 30, potionHotkey: 'F2', useMedicine: true, medicineHotkey: 'F3' },
    looting: { captureEnabled: true, maxCaptureDist: 3, captureEntries: [{ corpseId: 4007, ballKey: 'F9' }] },
  };

  await runtime.setModules('walker', true, 7, baseCfg);
  assert.equal(opens, 1);
  provider.emit({
    seq: 1,
    sampledAtMs: nowMs,
    player: { id: 1, name: 'Ash', hp: 100, pos: { x: 100, y: 200, z: 7 } },
    creaturesAvailable: true,
    creatures: [],
    itemsAvailable: true,
    items: [{ id: 4007, pos: { x: 101, y: 200, z: 7 }, stack: 0 }],
  });
  const walkTick = await runtime.tick();
  assert.equal(walkTick.status, 'walker');
  assert.equal(sink.calls.some(c => c[0] === 'clickTile'), false);

  await runtime.setModules('target', true, 7, baseCfg);
  await runtime.setModules('healer', true, 7, baseCfg);
  await runtime.setModules('looting', true, 7, baseCfg);
  assert.deepEqual(runtime.state.modules.sort(), ['healer', 'looting', 'target', 'walker']);
  assert.equal(runtime.state.capabilityBlock, undefined);

  nowMs = 2_000;
  provider.emit({
    seq: 2,
    sampledAtMs: nowMs,
    player: { id: 1, name: 'Ash', hp: 100, pos: { x: 100, y: 200, z: 7 } },
    creaturesAvailable: true,
    creatures: [],
    itemsAvailable: true,
    items: [{ id: 4007, pos: { x: 101, y: 200, z: 7 }, stack: 0 }],
  });
  const capTick = await runtime.tick();
  assert.equal(capTick.status, 'capture');
  assert.deepEqual(capTick.faults, []);
  assert.ok(sink.calls.some(c => c[0] === 'potion' && c[1] === 'F9'));
  assert.ok(sink.calls.some(c => c[0] === 'clickTile' && c[1] === 1 && c[2] === 0));

  await runtime.close();
});

test('EngineRuntime em chain avanca waypoint e despacha proximo passo no mesmo tick sem perder 5s', async () => {
  const { EngineRuntime } = require('../reconstruction/engine-runtime.cjs');
  let nowMs = 1_000;
  const provider = fakeProvider();
  const sink = fakeSink();
  const runtime = new EngineRuntime({
    now: () => nowMs,
    automatic: false,
    openAdapter: async options => openChainAdapter({ ...options, provider, sink, now: () => nowMs }),
  });
  const config = {
    telemetry: { mode: 'chain', intervalMs: 5000 },
    walker: {
      stepIntervalMs: 0,
      waypoints: [
        { action: 'walk', pos: { x: 100, y: 200, z: 7 } },
        { action: 'walk', pos: { x: 105, y: 200, z: 7 } },
      ],
    },
  };
  await runtime.setModules('walker', true, 7, config);
  provider.emit({ seq: 1, sampledAtMs: nowMs, player: { name: 'Ash', id: 42, hp: 100, pos: { x: 100, y: 200, z: 7 } }, creaturesAvailable: true, creatures: [] });
  const tick1 = await runtime.tick();
  assert.equal(tick1.status, 'walker');
  assert.deepEqual(tick1.emitted, [['walk', 1]]);
  assert.deepEqual(sink.calls, [1]);
  await runtime.close();
});

test('executable-profile expoe uiRootRva 0x3a39648 para b2d5c5ea e createChainProvider propaga --pokebar/--ui-root-rva', () => {
  const profile = require('../reconstruction/executable-profile.cjs');
  assert.equal(
    profile.uiRootRvaFor('b2d5c5eafdf1e59a39e6e4f431c51e793e35a47c4c5dda54200f9ada4cc14583'),
    '0x3a39648'
  );
  assert.equal(
    profile.uiRootRvaFor('ed2560a00801b26796d8d666cf46d503a0c25c56075338e9102baef0d2f9c986'),
    null
  );
  const spawned = [];
  const child = { stdout: { setEncoding() {}, on() {}, removeAllListeners() {} }, on() {}, removeAllListeners() {}, kill() {} };
  const provider = createChainProvider({
    mode: 'live',
    pid: 29888,
    chainRva: '0x3A37BD8',
    uiRootRva: '0x3a39648',
    spawnImpl: (cmd, args) => { spawned.push({ cmd, args }); return child; },
  });
  provider.start(() => {});
  assert.equal(spawned.length, 1);
  assert.ok(spawned[0].args.includes('--pokebar'));
  const idx = spawned[0].args.indexOf('--ui-root-rva');
  assert.ok(idx >= 0 && spawned[0].args[idx + 1] === '0x3a39648');
  provider.stop();
});

test('executable-profile expoe offsets do build-2026-12-08 (e485b0cf) e chain-adapter propaga --type-offset e --ui-label-*-offset', async () => {
  const profile = require('../reconstruction/executable-profile.cjs');
  const SHA_E485 = 'e485b0cf3b2fee5cd63b7a79ca9eaea6d0a43de4ee0b2427805faa0f389e50c2';
  assert.equal(profile.chainRvaFor(SHA_E485), '0x3A97EA8');
  assert.equal(profile.creatureChainRvaFor(SHA_E485), '0x3a8fa10');
  assert.equal(profile.typeOffsetFor(SHA_E485), '0x15E');
  assert.equal(profile.mapTileBlocksRvaFor(SHA_E485), '0x3a99350');
  assert.equal(profile.tileVtableRvaFor(SHA_E485), '0x20508c8');
  assert.equal(profile.itemVtableRvaFor(SHA_E485), '0x2054780');
  assert.equal(profile.itemIdOffsetFor(SHA_E485), '0xDE');
  assert.equal(profile.uiRootRvaFor(SHA_E485), '0x3a99918');
  assert.equal(profile.uiLabelTextOffsetFor(SHA_E485), '0x4D0');
  assert.equal(profile.uiLabelDrawTextOffsetFor(SHA_E485), '0x4F0');

  const spawned = [];
  const child = { stdout: { setEncoding() {}, on() {}, removeAllListeners() {} }, on() {}, removeAllListeners() {}, kill() {} };
  const adapter = await openChainAdapter({
    pid: 4964,
    config: { telemetry: { mode: 'chain', executableSha256: SHA_E485 } },
    providerFactory: opts => createChainProvider({
      mode: 'live',
      ...opts,
      spawnImpl: (cmd, args) => { spawned.push({ cmd, args }); return child; },
    }),
    sink: { step() { return { accepted: true }; }, releaseWalk: async () => true },
    clientHotkeysLoader: () => ({ available: false, pokebar: {} }),
  });
  try {
    assert.equal(spawned.length, 1);
    const args = spawned[0].args;
    for (const [flag, val] of [
      ['--chain-rva', '0x3A97EA8'],
      ['--creature-chain-rva', '0x3a8fa10'],
      ['--type-offset', '0x15E'],
      ['--tile-blocks-rva', '0x3a99350'],
      ['--tile-vtable-rva', '0x20508c8'],
      ['--item-vtable-rva', '0x2054780'],
      ['--item-id-offset', '0xDE'],
      ['--ui-root-rva', '0x3a99918'],
      ['--ui-label-text-offset', '0x4D0'],
      ['--ui-label-draw-text-offset', '0x4F0'],
    ]) {
      const i = args.indexOf(flag);
      assert.ok(i >= 0, `faltou flag ${flag}`);
      assert.equal(args[i + 1], val);
    }
  } finally {
    await adapter.close();
  }
});

test('formatSilentTalkCommand prefixa #s em moves, combos e talkactions sem alterar falas livres nem duplicar #', async () => {
  assert.equal(formatSilentTalkCommand('m4'), '#s m4');
  assert.equal(formatSilentTalkCommand('m12'), '#s m12');
  assert.equal(formatSilentTalkCommand('m1,m2'), '#s m1,m2');
  assert.equal(formatSilentTalkCommand('m1, m2'), '#s m1, m2');
  assert.equal(formatSilentTalkCommand('!pokestop'), '#s !pokestop');
  assert.equal(formatSilentTalkCommand('!autocombo'), '#s !autocombo');
  assert.equal(formatSilentTalkCommand('!autocombo', 'combo'), '#s !autocombo');
  assert.equal(formatSilentTalkCommand('giga drain', 'combo'), '#s giga drain');
  assert.equal(formatSilentTalkCommand('#s m4'), '#s m4');
  assert.equal(formatSilentTalkCommand('#y oi'), '#y oi');
  assert.equal(formatSilentTalkCommand('hi'), 'hi');
  assert.equal(formatSilentTalkCommand('yes'), 'yes');
  assert.equal(formatSilentTalkCommand('   '), '');

  const provider = fakeProvider();
  const calls = [];
  const sink = {
    talk(text) { calls.push(text); return { accepted: true, queuedAtMs: 1 }; },
  };
  const adapter = await openChainAdapter({ pid: 7, config: { telemetry: { mode: 'chain' } }, provider, sink });
  try {
    assert.equal((await adapter.command('talk', 'm4')).delivered, true);
    assert.equal((await adapter.command('talk', 'm1,m2')).delivered, true);
    assert.equal((await adapter.command('talk', '!pokestop')).delivered, true);
    assert.equal((await adapter.command('talk', '!autocombo')).delivered, true);
    assert.equal((await adapter.command('combo', 'm1, m2')).delivered, true);
    assert.equal((await adapter.command('combo', 'giga drain')).delivered, true);
    assert.equal((await adapter.command('talk', '#s m4')).delivered, true);
    assert.equal((await adapter.command('talk', '#y oi')).delivered, true);
    assert.equal((await adapter.command('talk', 'hi')).delivered, true);
    assert.equal((await adapter.command('talk', 'yes')).delivered, true);

    assert.deepEqual(calls, [
      '#s m4',
      '#s m1,m2',
      '#s !pokestop',
      '#s !autocombo',
      '#s m1, m2',
      '#s giga drain',
      '#s m4',
      '#y oi',
      'hi',
      'yes',
    ]);

    const blank = await adapter.command('talk', '   ');
    assert.equal(blank.delivered, false);
    const tooLong = await adapter.command('talk', '!' + 'a'.repeat(198));
    assert.equal(tooLong.delivered, false);
    assert.match(tooLong.error, /200/);
  } finally {
    await adapter.close();
  }
});

test('config.otml extrai ACTION_1..ACTION_12 de pokemonProfile do perfil ativo', () => {
  const { parseOtmlPokebarHotkeys } = require('../reconstruction/client-hotkeys.cjs');
  const slots = Array.from({ length: 12 }, (_, i) => i + 1);
  const actions = slots.map(slot => [
    `      ACTION_${slot}:`, '        keys:', '          chatDisabled:', '            primaryKey:',
    `              key: F${slot}`,
  ].join('\n'));
  const otml = [
    'hotkeysConfigSettings:', '  hotkeyProfile_1:', '    pokemonProfile:', '      ACTION_4: Q',
    '  hotkeyProfile_2:', '    pokebarProfile:', '      POKEBAR_1: Alt+1',
    '    pokemonProfile:', ...actions, '      ACTION_13: F1',
  ].join('\n');

  const profile = parseOtmlPokebarHotkeys(otml, 2);
  assert.equal(profile.available, true);
  assert.equal(profile.profileIndex, 2);
  assert.deepEqual(profile.pokebar, { 1: 'alt+1' });
  assert.deepEqual(profile.moveHotkeys, Object.fromEntries(slots.map(slot => [slot, `f${slot}`])));
  assert.deepEqual(parseOtmlPokebarHotkeys(otml, 3).moveHotkeys, { 4: 'q' });
});

test('talk envia move unico pela hotkey mapeada e usa chat para os demais textos', async () => {
  let available = true;
  const provider = fakeProvider();
  const calls = [];
  const sink = {
    async potionAsync(key) { calls.push(['key', key]); return { accepted: true, queuedAtMs: 42 }; },
    async talkAsync(text) { calls.push(['talk', text]); return { accepted: true, queuedAtMs: 43 }; },
  };
  const adapter = await openChainAdapter({ pid: 7, provider, sink,
    clientHotkeysLoader: () => ({ available, moveHotkeys: { 1: 'f1', 4: 'f4', 5: ' ' } }),
  });
  try {
    assert.deepEqual(await adapter.command('talk', { text: ' M4 ' }), {
      status: 0, ok: true, delivered: true, transport: 'PostMessageW', queuedAtMs: 42, slot: 4, hotkey: 'f4',
    });
    assert.deepEqual(adapter.getSnapshot().telemetry.clientHotkeys.moveHotkeys, { 1: 'f1', 4: 'f4', 5: ' ' });
    for (const input of ['m13', 'm1,m2', 'm5', '!pokestop', 'hi']) {
      assert.equal((await adapter.command('talk', input)).transport, 'PostMessageW+WM_CHAR');
    }
    available = false;
    provider.emit({ seq: 1 });
    assert.equal((await adapter.command('talk', 'm4')).transport, 'PostMessageW+WM_CHAR');
    assert.deepEqual(calls, [
      ['key', 'f4'], ['talk', '#s m13'], ['talk', '#s m1,m2'], ['talk', '#s m5'],
      ['talk', '#s !pokestop'], ['talk', 'hi'], ['talk', '#s m4'],
    ]);
  } finally { await adapter.close(); }
});

test('chain-adapter aguarda as acoes de tile e hotkey assincronas quando disponiveis', async () => {
  const provider = fakeProvider();
  const calls = [];
  const sink = {};
  for (const method of ['potion', 'attackTile', 'clickTile', 'useWithTile']) {
    sink[method] = () => assert.fail(`${method}Async deve ter prioridade`);
    sink[method + 'Async'] = async (...args) => {
      calls.push([method, ...args]);
      return { accepted: true, queuedAtMs: 42 };
    };
  }
  const adapter = await openChainAdapter({ pid: 7, provider, sink });
  try {
    provider.emit({ seq: 1, player: { pos: { x: 100, y: 200, z: 7 } }, itemsAvailable: true, items: [] });
    assert.equal((await adapter.command('potion', 'f4')).delivered, true);
    assert.equal((await adapter.command('attack', { pos: { x: 102, y: 199 } })).delivered, true);
    assert.equal((await adapter.command('useWith', { key: 'f9', x: 101, y: 201 })).delivered, true);
    delete sink.useWithTileAsync;
    delete sink.useWithTile;
    assert.equal((await adapter.command('useWith', { key: 'f8', x: 103, y: 200 })).delivered, true);
    assert.deepEqual(calls, [
      ['potion', 'f4'], ['attackTile', 2, -1], ['useWithTile', 'f9', 1, 1], ['potion', 'f8'], ['clickTile', 3, 0],
    ]);
  } finally { await adapter.close(); }
});
