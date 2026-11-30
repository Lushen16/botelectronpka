'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');

function parseProcesses(output) {
  const pids = new Set();
  for (const line of output.split(/\r?\n/)) {
    const match = /^"PokeAlliance(?![^"]*Launcher)[^"]*\.exe","([0-9]+)"/i.exec(line.trim());
    if (match && Number.isSafeInteger(Number(match[1])) && Number(match[1]) > 0) pids.add(Number(match[1]));
  }
  return [...pids].sort((left, right) => left - right);
}

function discoverProcesses(run = spawnSync) {
  const result = run('tasklist.exe', ['/FO', 'CSV', '/NH'],
    { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  if (result.error || result.status !== 0) throw Error('Falha ao consultar os clientes abertos.');
  return parseProcesses(result.stdout);
}

function selectPid(pids, requested) {
  if (requested !== undefined && requested !== '') {
    if (!/^[0-9]+$/.test(String(requested)) || !Number.isSafeInteger(Number(requested)) || Number(requested) <= 0) {
      throw Error('PKA_PID invalido. Informe um PID inteiro positivo.');
    }
    const pid = Number(requested);
    if (!pids.includes(pid)) throw Error('O cliente PKA_PID=' + pid + ' nao esta aberto.');
    return pid;
  }
  if (!pids.length) throw Error('Nenhum cliente PokeAlliance aberto.');
  if (pids.length !== 1) throw Error('Mais de um cliente aberto: ' + pids.join(', ') + '. Defina PKA_PID para escolher.');
  return pids[0];
}

function parseVerboseProcesses(output) {
  const loggedIn = new Set();
  for (const line of String(output || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('"')) continue;
    const fields = [...trimmed.matchAll(/"((?:""|[^"])*)"/gu)].map(match => match[1].replace(/""/g, '"'));
    const image = fields[0] || '';
    const pid = Number(fields[1]);
    const title = (fields[8] ?? fields[fields.length - 1] ?? '').trim();
    if (/^PokeAlliance(?![^"]*Launcher)[^"]*\.exe$/iu.test(image)
        && Number.isSafeInteger(pid) && pid > 0
        && /^PokeAlliance\s*-\s*\S/u.test(title)) {
      loggedIn.add(pid);
    }
  }
  return [...loggedIn].sort((left, right) => left - right);
}

/**
 * When idle login clients coexist with one active character window, pick the
 * logged-in PID automatically; keep selectPid's ambiguity failure otherwise.
 */
function selectLoggedInPid(pids, requested, run = spawnSync) {
  if ((requested !== undefined && requested !== '') || !Array.isArray(pids) || pids.length <= 1) {
    return selectPid(pids, requested);
  }
  try {
    const result = run('tasklist.exe', ['/V', '/FO', 'CSV', '/NH', '/FI', 'IMAGENAME eq PokeAlliance_dx.exe'],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    if (!result.error && result.status === 0) {
      const allowed = new Set(pids);
      const loggedIn = parseVerboseProcesses(result.stdout).filter(pid => allowed.has(pid));
      if (loggedIn.length === 1) return loggedIn[0];
    }
  } catch { /* fall through to explicit selectPid error */ }
  return selectPid(pids, requested);
}

function providerOptions(root, environment, pids) {
  const pid = selectPid(pids, environment.PKA_PID);
  const snapshotFile = path.resolve(root, environment.PKA_SESSION_FILE || 'live-snapshot.json');
  const args = ['--watch', '--pid', String(pid), '--output', snapshotFile];
  const playerName = environment.PKA_PLAYER_NAME?.trim();
  if (playerName) args.push('--player-name', playerName);
  return { pid, snapshotFile, args };
}

function assessReadiness(pid, pipes, credentialsConfigured) {
  const pipeAvailable = pipes.some(filename => path.win32.basename(filename) === 'pka-runtime-2-' + pid);
  const blockers = [];
  if (!pipeAvailable) blockers.push('Canal pka-runtime-2-' + pid + ' ausente; o cliente aberto sozinho nao inicia o servidor nativo.');
  if (!credentialsConfigured) blockers.push('Configure a chave do canal em PKA_CHANNEL_KEY ou PKA_CHANNEL_KEY_FILE para este PID.');
  return { pid, pipeAvailable, credentialsConfigured, prerequisitesReady: blockers.length === 0,
    nativeVerified: false, blockers };
}

function useKeyboardWalker(environment, diagnostics = false, simulation = false) {
  if (diagnostics || simulation) return false;
  if (environment.PKA_WALKER_BACKEND) return environment.PKA_WALKER_BACKEND === 'keyboard';
  return !environment.PKA_CHANNEL_KEY && !environment.PKA_CHANNEL_KEY_FILE;
}

module.exports = { parseProcesses, parseVerboseProcesses, discoverProcesses, selectPid, selectLoggedInPid, providerOptions, assessReadiness, useKeyboardWalker };
