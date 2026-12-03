'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');

const ROOT = path.resolve(__dirname, '..');

const SIBLING_EXCLUDED_TESTS = Object.freeze([
  'combat_fields.test.cjs',
  'route_store.test.cjs',
  'contracts.test.cjs',
  'preload.test.cjs',
  'renderer_api.test.cjs',
]);

const DEFAULT_BOM_FILES = Object.freeze([
  'tools/walker_input.py',
  'reconstruction/telemetry/input-sink.cjs',
  'reconstruction/telemetry/chain-adapter.cjs',
]);

const DEFAULT_PROTECTED_PATHS = Object.freeze([
  'dist-tools/PKA Tools.exe',
  'botfinal/',
  'research/shiba_tap/',
  'native/',
  'local-data/profiles/electron/settings.json',
  'readable/shared/',
  'tools/build_app.cjs',
]);

function parseTapSummary(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const pick = (name) => {
    const matches = [...text.matchAll(new RegExp(`^# ${name} (\\d+)\\s*$`, 'gmu'))];
    return matches.length ? Number(matches.at(-1)[1]) : null;
  };
  const tests = pick('tests');
  if (tests === null) return null;
  return {
    tests,
    pass: pick('pass') ?? 0,
    fail: pick('fail') ?? 0,
    skipped: pick('skipped') ?? 0,
    cancelled: pick('cancelled') ?? 0,
  };
}

function checkBomFiles(rootDir = ROOT, files = DEFAULT_BOM_FILES) {
  const results = files.map((relPath) => {
    const absPath = path.join(rootDir, relPath);
    try {
      const fd = fs.openSync(absPath, 'r');
      try {
        const buf = Buffer.alloc(3);
        const read = fs.readSync(fd, buf, 0, 3, 0);
        const bom = read === 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
        return { file: relPath, exists: true, bom, ok: bom };
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      return { file: relPath, exists: false, bom: false, ok: false, error: error.message };
    }
  });
  return { ok: results.every((r) => r.ok), results };
}

function parsePorcelainLine(line) {
  if (typeof line !== 'string' || line.length < 4) return null;
  let body = line.slice(3).trim();
  if (!body) return null;
  if (body.includes(' -> ')) body = body.split(' -> ').at(-1).trim();
  if (body.startsWith('"') && body.endsWith('"')) body = body.slice(1, -1);
  return body.replace(/\\/gu, '/');
}

function checkProtectedFiles(gitStatusLines, protectedPaths = DEFAULT_PROTECTED_PATHS) {
  const lines = Array.isArray(gitStatusLines)
    ? gitStatusLines
    : String(gitStatusLines || '').split(/\r?\n/u);
  const violations = [];
  for (const line of lines) {
    const file = parsePorcelainLine(line);
    if (!file) continue;
    for (const rule of protectedPaths) {
      const normalizedRule = rule.replace(/\\/gu, '/');
      if (normalizedRule.endsWith('/') ? file.startsWith(normalizedRule) : file === normalizedRule) {
        violations.push({ file, rule: normalizedRule, line: line.trimEnd() });
      }
    }
  }
  return { ok: violations.length === 0, violations };
}

function parseMonitorEntries(jsonlText) {
  if (typeof jsonlText !== 'string' || !jsonlText.trim()) return [];
  const entries = [];
  for (const line of jsonlText.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') entries.push(parsed);
    } catch {}
  }
  return entries;
}

function summarizeLiveMonitor(jsonlText) {
  const entries = parseMonitorEntries(jsonlText);
  if (!entries.length) {
    return {
      entries: 0,
      durationSec: 0,
      firstSeq: null,
      lastSeq: null,
      sinkErrors: 0,
      pausedTransitions: 0,
      wildEngagements: 0,
      bestTileOrders: 0,
      perfectLureWaits: 0,
      postReviveWaits: 0,
      cardinalStepMs: null,
      diagonalStepMs: null,
    };
  }

  let sessionStart = 0;
  for (let i = 1; i < entries.length; i += 1) {
    const prev = entries[i - 1];
    const curr = entries[i];
    const prevMs = Date.parse(prev.at);
    const currMs = Date.parse(curr.at);
    const gapReset = Number.isFinite(prevMs) && Number.isFinite(currMs) && currMs - prevMs > 60_000;
    const seqReset = Number.isInteger(prev.seq) && Number.isInteger(curr.seq) && curr.seq < prev.seq;
    if (gapReset || seqReset) sessionStart = i;
  }

  const session = entries.slice(sessionStart);
  let firstMs = null;
  let lastMs = null;
  let firstSeq = null;
  let lastSeq = null;
  let sinkErrors = 0;
  let pausedTransitions = 0;
  let wildEngagements = 0;
  let bestTileOrders = 0;
  let perfectLureWaits = 0;
  let postReviveWaits = 0;
  let cardinalStepMs = null;
  let diagonalStepMs = null;
  let prevPhase = null;
  let prevPaused = null;
  let prevTargetId = null;

  const combatPhases = new Set(['combat', 'combo', 'attack', 'waiting-perfect-lure', 'best-tile-order', 'pokestop']);

  for (let i = 0; i < session.length; i += 1) {
    const entry = session[i];
    const atMs = Date.parse(entry.at);
    if (Number.isFinite(atMs)) {
      if (firstMs === null) firstMs = atMs;
      lastMs = atMs;
    }
    if (Number.isInteger(entry.seq)) {
      if (firstSeq === null) firstSeq = entry.seq;
      lastSeq = entry.seq;
    }
    if (entry.sinkError) sinkErrors += 1;

    const paused = Boolean(entry.paused);
    if (i > 0 && paused !== prevPaused) pausedTransitions += 1;

    const phase = typeof entry.phase === 'string' ? entry.phase : null;
    if (phase === 'best-tile-order' && prevPhase !== 'best-tile-order') bestTileOrders += 1;
    if (phase === 'waiting-perfect-lure' && prevPhase !== 'waiting-perfect-lure') perfectLureWaits += 1;
    if (phase === 'await-post-revive' && prevPhase !== 'await-post-revive') postReviveWaits += 1;

    const curTarget = entry.targetId ?? null;
    const enteredCombat = phase && combatPhases.has(phase) && (!prevPhase || !combatPhases.has(prevPhase));
    if ((curTarget !== null && prevTargetId === null) || enteredCombat) wildEngagements += 1;

    const cMs = entry.cardinalStepMs ?? entry.timing?.cardinalStepMs;
    const dMs = entry.diagonalStepMs ?? entry.timing?.diagonalStepMs;
    if (Number.isFinite(cMs)) cardinalStepMs = Math.round(cMs * 100) / 100;
    if (Number.isFinite(dMs)) diagonalStepMs = Math.round(dMs * 100) / 100;

    prevPhase = phase;
    prevPaused = paused;
    prevTargetId = curTarget;
  }

  return {
    entries: session.length,
    durationSec: firstMs !== null && lastMs !== null && lastMs >= firstMs ? Math.round((lastMs - firstMs) / 1000) : 0,
    firstSeq,
    lastSeq,
    sinkErrors,
    pausedTransitions,
    wildEngagements,
    bestTileOrders,
    perfectLureWaits,
    postReviveWaits,
    cardinalStepMs,
    diagonalStepMs,
  };
}

function evaluateGate(checks) {
  const entries = Array.isArray(checks)
    ? checks.map((c, i) => [c?.name || String(i), c])
    : Object.entries(checks || {});
  const failed = entries
    .filter(([, value]) => value && value.ok === false)
    .map(([name]) => name);
  return {
    ok: failed.length === 0,
    verdict: failed.length === 0 ? 'APROVADO' : 'BLOQUEADO',
    failed,
  };
}

function parseTrailingJson(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  const lines = trimmed.split(/\r?\n/u);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const candidate = lines.slice(i).join('\n').trim();
    if (!candidate.startsWith('{')) continue;
    try { return JSON.parse(candidate); } catch {}
  }
  return null;
}

function runNodeScript(args, timeout = 120_000) {
  return spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function runUnitTestBatches(batchSize = 55) {
  const testsDir = path.join(ROOT, 'tests');
  const files = fs.readdirSync(testsDir)
    .filter((name) => name.endsWith('.test.cjs') && !SIBLING_EXCLUDED_TESTS.includes(name))
    .sort()
    .map((name) => `tests/${name}`);

  let totalTests = 0;
  let totalPass = 0;
  let totalFail = 0;
  let totalSkipped = 0;
  const batches = [];

  for (let i = 0; i < files.length; i += batchSize) {
    const slice = files.slice(i, i + batchSize);
    const res = runNodeScript(['--test', ...slice], 180_000);
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    const summary = parseTapSummary(combined);
    const exitCode = typeof res.status === 'number' ? res.status : 1;
    const batchOk = exitCode === 0 && summary !== null && summary.fail === 0;
    batches.push({
      range: `${i}..${i + slice.length - 1}`,
      files: slice.length,
      exitCode,
      ok: batchOk,
      summary,
      ...(batchOk ? {} : { errorTail: combined.trim().split(/\r?\n/u).slice(-25) }),
    });
    if (summary) {
      totalTests += summary.tests;
      totalPass += summary.pass;
      totalFail += summary.fail;
      totalSkipped += summary.skipped;
    }
  }

  return {
    ok: batches.every((b) => b.ok),
    files: files.length,
    excluded: SIBLING_EXCLUDED_TESTS,
    tests: totalTests,
    pass: totalPass,
    fail: totalFail,
    skipped: totalSkipped,
    batches,
  };
}

function runWalkAuditCheck() {
  const res = runNodeScript(['tools/walk-audit.cjs', '--json'], 120_000);
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  const exitCode = typeof res.status === 'number' ? res.status : 1;
  if (exitCode === 2 && /Falha ao abrir o mapa|Nenhuma rota em/u.test(combined)) {
    return { ok: true, skipped: true, reason: combined.trim() };
  }
  const parsed = parseTrailingJson(res.stdout || '');
  if (!parsed?.resumo) {
    return { ok: false, exitCode, error: combined.trim().slice(-500) };
  }
  const rotas = Array.isArray(parsed.rotas) ? parsed.rotas : [];
  const saltosIlegais = rotas.reduce((sum, r) => sum + (r.saltosContinuidade || 0), 0);
  const ilegais = rotas.reduce((sum, r) => sum + (r.comandosIlegais || 0), 0);
  const problemas = parsed.resumo.problemas ?? 0;
  return {
    ok: exitCode === 0 && problemas === 0 && saltosIlegais === 0 && ilegais === 0,
    exitCode,
    rotas: parsed.resumo.rotas,
    comandos: parsed.resumo.comandos,
    problemas,
    saltosIlegais,
    ilegais,
  };
}

function runSmokeCheck() {
  const res = runNodeScript(['tools/smoke_app.cjs'], 60_000);
  const exitCode = typeof res.status === 'number' ? res.status : 1;
  const parsed = parseTrailingJson(res.stdout || '');
  const failures = parsed?.failures ?? null;
  const tabs = parsed?.state?.tabs ?? null;
  return {
    ok: exitCode === 0 && Array.isArray(failures) && failures.length === 0,
    exitCode,
    tabs,
    profile: parsed?.state?.profile ?? null,
    failures,
  };
}

function runUiAuditCheck() {
  const res = runNodeScript(['tools/ui_audit.cjs'], 90_000);
  const exitCode = typeof res.status === 'number' ? res.status : 1;
  const parsed = parseTrailingJson(res.stdout || '');
  const failures = parsed?.failures ?? null;
  return {
    ok: exitCode === 0 && parsed?.ok === true && Array.isArray(failures) && failures.length === 0,
    exitCode,
    pending: parsed?.pending ?? [],
    failed: parsed?.failed ?? [],
    failures,
  };
}

function runProtectedCheck() {
  const res = spawnSync('git', ['status', '--porcelain'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (res.status !== 0) {
    return { ok: false, error: (res.stderr || 'git status falhou').trim(), violations: [] };
  }
  return checkProtectedFiles(res.stdout || '');
}

function main() {
  const { values } = parseArgs({
    options: {
      json: { type: 'boolean', default: false },
      quick: { type: 'boolean', default: false },
      'no-live': { type: 'boolean', default: false },
      'batch-size': { type: 'string', default: '55' },
    },
  });
  const batchSize = Math.max(10, Math.min(80, Number(values['batch-size']) || 55));

  const checks = {
    tests: runUnitTestBatches(batchSize),
    ...(values.quick ? {} : {
      walkAudit: runWalkAuditCheck(),
      smoke: runSmokeCheck(),
      uiAudit: runUiAuditCheck(),
    }),
    bom: checkBomFiles(ROOT),
    protectedFiles: runProtectedCheck(),
  };

  let liveMonitor = null;
  if (!values['no-live']) {
    const monitorPath = path.join(ROOT, 'local-data', 'walker-live-monitor.jsonl');
    if (fs.existsSync(monitorPath)) {
      liveMonitor = summarizeLiveMonitor(fs.readFileSync(monitorPath, 'utf8'));
    }
  }

  const gate = evaluateGate(checks);
  const report = {
    generatedAt: new Date().toISOString(),
    ...gate,
    checks,
    liveMonitor,
  };

  if (values.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    console.log(`VEREDITO: ${report.verdict}`);
    console.log(`Tests (${checks.tests.files} arquivos): ${checks.tests.pass}/${checks.tests.tests} pass · ${checks.tests.fail} fail · ${checks.tests.skipped} skipped`);
    if (checks.walkAudit) {
      console.log(checks.walkAudit.skipped
        ? `WalkAudit: PULADO (${checks.walkAudit.reason})`
        : `WalkAudit: ${checks.walkAudit.rotas} rotas · problemas=${checks.walkAudit.problemas} · saltos=${checks.walkAudit.saltosIlegais} · ilegais=${checks.walkAudit.ilegais}`);
    }
    if (checks.smoke) console.log(`SmokeApp: ok=${checks.smoke.ok} · tabs=[${(checks.smoke.tabs || []).join(', ')}]`);
    if (checks.uiAudit) console.log(`UiAudit: ok=${checks.uiAudit.ok} · pending=${checks.uiAudit.pending.length}`);
    console.log(`BOM: ok=${checks.bom.ok} · ProtectedFiles: ok=${checks.protectedFiles.ok}`);
    if (liveMonitor) {
      console.log(`LiveMonitor (ultima sessao): entries=${liveMonitor.entries} · ${liveMonitor.durationSec}s · sinkErrors=${liveMonitor.sinkErrors} · wilds=${liveMonitor.wildEngagements} · bestTile=${liveMonitor.bestTileOrders} · perfectWait=${liveMonitor.perfectLureWaits} · postRevive=${liveMonitor.postReviveWaits}`);
    }
    if (!report.ok) console.log(`Falhas: ${report.failed.join(', ')}`);
  }
  process.exitCode = report.ok ? 0 : 1;
}

module.exports = {
  SIBLING_EXCLUDED_TESTS,
  DEFAULT_BOM_FILES,
  DEFAULT_PROTECTED_PATHS,
  parseTapSummary,
  checkBomFiles,
  checkProtectedFiles,
  parseMonitorEntries,
  summarizeLiveMonitor,
  evaluateGate,
  parseTrailingJson,
};

if (require.main === module) main();
