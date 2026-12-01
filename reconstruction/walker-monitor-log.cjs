'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_KEEP = 3;

/**
 * Rotaciona o log de monitoramento ANTES de uma nova sessao escrever nele.
 *
 * Motivo: a versao anterior truncava o arquivo ao passar de 2 MB
 * (`fs.writeFileSync(monitorLogPath, '')`), o que apagou a sessao em que o
 * cursor travou. Aqui o arquivo cheio e' preservado com timestamp e apenas os
 * `keep` mais recentes ficam.
 *
 * Nao trunca por tamanho no meio da sessao: isso mutilaria a coleta em curso.
 * Se o arquivo passar do teto, a proxima abertura o rotaciona inteiro.
 */
function rotateJsonl(filePath, { keep = DEFAULT_KEEP, now = () => new Date() } = {}) {
  let size = 0;
  try {
    size = fs.statSync(filePath).size;
  } catch {
    return null;
  }
  if (!size) return null;

  const dir = path.dirname(filePath);
  const ext = path.extname(filePath);
  const base = path.basename(filePath, ext);
  const stamp = now().toISOString().replace(/\.\d+Z$/, '').replace(/[:]/g, '-');
  let target = path.join(dir, `${base}-${stamp}${ext}`);
  for (let n = 1; fs.existsSync(target); n += 1) {
    target = path.join(dir, `${base}-${stamp}-${n}${ext}`);
  }

  fs.renameSync(filePath, target);

  const rotated = listRotated(filePath);
  for (const old of rotated.slice(Math.max(0, keep))) {
    try {
      fs.unlinkSync(old);
    } catch {}
  }
  return target;
}

/** Rotacionados do mais novo para o mais antigo. */
function listRotated(filePath) {
  const dir = path.dirname(filePath);
  const ext = path.extname(filePath);
  const base = path.basename(filePath, ext);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const prefix = `${base}-`;
  return names
    .filter(name => name.startsWith(prefix) && name.endsWith(ext) && name !== path.basename(filePath))
    .sort((a, b) => b.localeCompare(a))
    .map(name => path.join(dir, name));
}

module.exports = { rotateJsonl, listRotated, DEFAULT_MAX_BYTES, DEFAULT_KEEP };
