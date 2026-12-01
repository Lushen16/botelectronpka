'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { rotateJsonl, listRotated } = require('../reconstruction/walker-monitor-log.cjs');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pka-monitor-log-'));

test('rotate: arquivo existente e movido em vez de truncado', () => {
  const dir = tmp();
  const file = path.join(dir, 'walker-live-monitor.jsonl');
  const conteudo = '{"idx":10,"confirmedAbs":22,"walkerActive":true}\n';
  fs.writeFileSync(file, conteudo);

  const target = rotateJsonl(file, { now: () => new Date('2026-12-01T12:00:00Z') });

  assert.ok(target, 'devolve o caminho rotacionado');
  assert.equal(fs.existsSync(file), false, 'o log ativo deixou de existir para a nova sessao');
  assert.equal(fs.readFileSync(target, 'utf8'), conteudo, 'conteudo preservado byte a byte');
  assert.match(path.basename(target), /^walker-live-monitor-2026-12-01T12-00-00(-\d+)?\.jsonl$/);
});

test('rotate: arquivo vazio nao gera rotacao', () => {
  const dir = tmp();
  const file = path.join(dir, 'walker-live-monitor.jsonl');
  fs.writeFileSync(file, '');
  assert.equal(rotateJsonl(file), null);
  assert.deepEqual(listRotated(file), []);
});

test('rotate: arquivo inexistente devolve null sem lancar', () => {
  const dir = tmp();
  assert.equal(rotateJsonl(path.join(dir, 'nao-existe.jsonl')), null);
});

test('rotate: colisao de timestamp nao sobrescreve rotacionado anterior', () => {
  const dir = tmp();
  const file = path.join(dir, 'walker-live-monitor.jsonl');
  const when = () => new Date('2026-12-01T12:00:00Z');

  fs.writeFileSync(file, 'primeiro\n');
  const first = rotateJsonl(file, { now: when });
  fs.writeFileSync(file, 'segundo\n');
  const second = rotateJsonl(file, { now: when });

  assert.notEqual(first, second);
  assert.equal(fs.readFileSync(first, 'utf8'), 'primeiro\n');
  assert.equal(fs.readFileSync(second, 'utf8'), 'segundo\n');
});

test('rotate: mantem apenas os ultimos N rotacionados', () => {
  const dir = tmp();
  const file = path.join(dir, 'walker-live-monitor.jsonl');
  let tick = 0;
  const when = () => new Date(Date.UTC(2026, 11, 1, 12, 0, tick));

  for (let i = 0; i < 5; i += 1) {
    fs.writeFileSync(file, `sessao-${i}\n`);
    rotateJsonl(file, { keep: 3, now: when });
    tick += 1;
  }

  const restantes = listRotated(file);
  assert.equal(restantes.length, 3, 'sobram exatamente 3 rotacionados');
  const nomes = restantes.map(p => path.basename(p)).sort();
  assert.deepEqual(nomes, [
    'walker-live-monitor-2026-12-01T12-00-02.jsonl',
    'walker-live-monitor-2026-12-01T12-00-03.jsonl',
    'walker-live-monitor-2026-12-01T12-00-04.jsonl',
  ]);
});

test('rotacao preserva a sessao do travamento (regressao do truncamento em 2 MB)', () => {
  const dir = tmp();
  const file = path.join(dir, 'walker-live-monitor.jsonl');
  const linha = '{"at":"2026-11-30T20:31:00.000Z","idx":10,"confirmedAbs":22,"walkerActive":true}\n';
  fs.writeFileSync(file, linha.repeat(40000));

  assert.ok(fs.statSync(file).size > 2 * 1024 * 1024);
  const target = rotateJsonl(file);

  assert.ok(target);
  assert.equal(fs.statSync(target).size, fs.statSync(target).size);
  assert.equal(fs.readFileSync(target, 'utf8').split('\n').filter(Boolean).length, 40000,
    'nenhuma linha do travamento foi descartada');
});
