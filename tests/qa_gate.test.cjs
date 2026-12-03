'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  parseTapSummary,
  checkBomFiles,
  checkProtectedFiles,
  summarizeLiveMonitor,
  evaluateGate,
} = require('../tools/qa_gate.cjs');

test('parseTapSummary parses trailing TAP summary counts cleanly', () => {
  assert.equal(parseTapSummary(''), null);
  assert.equal(parseTapSummary('no tap summary here'), null);
  assert.deepEqual(parseTapSummary([
    'TAP version 13',
    '# tests 5',
    '# pass 5',
    '# fail 0',
    '1..643',
    '# tests 643',
    '# suites 0',
    '# pass 639',
    '# fail 0',
    '# cancelled 0',
    '# skipped 4',
  ].join('\n')), {
    tests: 643,
    pass: 639,
    fail: 0,
    skipped: 4,
    cancelled: 0,
  });
});

test('checkBomFiles detects UTF-8 BOM presence and missing files', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pka-bom-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.writeFileSync(path.join(dir, 'with-bom.py'), Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('print(1)\n')]));
  fs.writeFileSync(path.join(dir, 'no-bom.js'), 'use strict;\n', 'utf8');

  const okRes = checkBomFiles(dir, ['with-bom.py']);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.results[0].bom, true);

  const mixedRes = checkBomFiles(dir, ['with-bom.py', 'no-bom.js', 'missing.cjs']);
  assert.equal(mixedRes.ok, false);
  assert.equal(mixedRes.results[0].ok, true);
  assert.equal(mixedRes.results[1].bom, false);
  assert.equal(mixedRes.results[1].ok, false);
  assert.equal(mixedRes.results[2].exists, false);
  assert.equal(mixedRes.results[2].ok, false);
});

test('checkProtectedFiles flags protected targets and allows normal changes', () => {
  const clean = checkProtectedFiles([
    ' M reconstruction/app/ui/style.css',
    ' M reconstruction/app/ui/app.js',
    '?? tests/qa_gate.test.cjs',
  ]);
  assert.equal(clean.ok, true);
  assert.deepEqual(clean.violations, []);

  const dirty = checkProtectedFiles([
    ' M reconstruction/app/ui/app.js',
    ' M "dist-tools/PKA Tools.exe"',
    ' M native/pka_native.c',
    'R  old.cjs -> botfinal/engines/walker-engine.cjs',
    ' M local-data/profiles/electron/settings.json',
  ]);
  assert.equal(dirty.ok, false);
  assert.deepEqual(dirty.violations.map(v => v.file), [
    'dist-tools/PKA Tools.exe',
    'native/pka_native.c',
    'botfinal/engines/walker-engine.cjs',
    'local-data/profiles/electron/settings.json',
  ]);
});

test('summarizeLiveMonitor isolates the latest session by time gap or seq reset', () => {
  const empty = summarizeLiveMonitor('');
  assert.equal(empty.entries, 0);
  assert.equal(empty.cardinalStepMs, null);

  const entries = [
    // Old session 1 (> 60s earlier)
    { at: '2026-12-03T10:00:00.000Z', seq: 10, paused: false, sinkError: 'old error', phase: 'walker' },
    // Session 2 separated by > 60s gap
    { at: '2026-12-03T10:05:00.000Z', seq: 20, paused: false, phase: 'walker', sinkError: 'session2-old' },
    // Latest session 3 separated by seq reset (5 < 20)
    { at: '2026-12-03T10:05:10.000Z', seq: 5, paused: false, phase: 'walker', cardinalStepMs: 416.03, diagonalStepMs: 616.21 },
    { at: '2026-12-03T10:05:15.000Z', seq: 6, paused: false, phase: 'best-tile-order', targetId: 9001 },
    { at: '2026-12-03T10:05:18.000Z', seq: 6, paused: false, phase: 'waiting-perfect-lure', targetId: 9001 },
    { at: '2026-12-03T10:05:22.000Z', seq: 7, paused: false, phase: 'await-post-revive', targetId: null, sinkError: 'busy' },
    { at: '2026-12-03T10:05:25.000Z', seq: 8, paused: true, phase: 'walker', cardinalStepMs: 410.5, diagonalStepMs: 612.25 },
  ];

  const summary = summarizeLiveMonitor(entries.map(e => JSON.stringify(e)).join('\n'));
  assert.deepEqual(summary, {
    entries: 5,
    durationSec: 15,
    firstSeq: 5,
    lastSeq: 8,
    sinkErrors: 1,
    pausedTransitions: 1,
    wildEngagements: 1,
    bestTileOrders: 1,
    perfectLureWaits: 1,
    postReviveWaits: 1,
    cardinalStepMs: 410.5,
    diagonalStepMs: 612.25,
  });
});

test('evaluateGate returns APROVADO only when every check passes', () => {
  assert.deepEqual(evaluateGate({
    tests: { ok: true },
    smoke: { ok: true },
  }), {
    ok: true,
    verdict: 'APROVADO',
    failed: [],
  });

  assert.deepEqual(evaluateGate({
    tests: { ok: true },
    smoke: { ok: false },
    bom: { ok: false },
  }), {
    ok: false,
    verdict: 'BLOQUEADO',
    failed: ['smoke', 'bom'],
  });
});
