'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { extrairTravamento, camposDe, CAMPOS } = require('../tools/extract-walker-freeze.cjs');

const pos = (x, y) => ({ x, y, z: 7 });

const linha = (over = {}) => JSON.stringify({
  at: '2026-12-01T20:31:00.000Z',
  event: 'sample',
  seq: 12,
  walkerActive: true,
  paused: false,
  obs: pos(1966, 2302),
  proj: pos(1969, 2304),
  idx: 10,
  projIdx: 11,
  confirmedAbs: 22,
  confirmedOcc: 7,
  plausibleRange: [7, 7],
  cursorEvent: 'diverged',
  walk: { action: 'hold', emitted: [], reason: 'map-unconfirmed' },
  phase: 'await-frame',
  ...over,
});

const linhas = (...objs) => objs.map(o => linha(o)).join('\n');

test('extrai a sequencia congelada mais longa e a linha anterior', () => {
  const texto = linhas(
    { seq: 10, idx: 9, at: '2026-12-01T20:30:50.000Z' },
    { seq: 11, idx: 10, at: '2026-12-01T20:30:55.000Z' },
    { seq: 12, idx: 10, at: '2026-12-01T20:31:00.000Z' },
    { seq: 13, idx: 10, at: '2026-12-01T20:31:05.000Z' },
    { seq: 14, idx: 10, at: '2026-12-01T20:31:10.000Z' },
  );
  const { resumo, janela } = extrairTravamento(texto, { max: 5 });

  assert.equal(resumo.travamento.idx, 10);
  assert.equal(resumo.travamento.repeticoes, 4);
  assert.equal(janela.length, 5, 'inclui a linha de transicao (seq 10, idx 9)');
  assert.equal(janela[0].seq, 10);
  assert.equal(janela.at(-1).seq, 14);
});

test('ignora linhas com walkerActive false', () => {
  const texto = [
    JSON.stringify({ at: 'x', seq: 1, walkerActive: false, idx: null, obs: null, walk: { reason: 'chain-budget' } }),
    linha({ seq: 2, idx: 10 }),
    linha({ seq: 3, idx: 10 }),
    linha({ seq: 4, idx: 10 }),
  ].join('\n');
  const { resumo } = extrairTravamento(texto);
  assert.equal(resumo.linhasAtivas, 3);
  assert.equal(resumo.linhasComIdx, 3);
  assert.equal(resumo.travamento.idx, 10);
});

test('escolhe a maior sequencia, nao a primeira', () => {
  const texto = linhas(
    { seq: 1, idx: 4 },
    { seq: 2, idx: 5 },
    { seq: 3, idx: 5 },
    { seq: 4, idx: 6 },
    { seq: 5, idx: 6 },
    { seq: 6, idx: 6 },
    { seq: 7, idx: 7 },
  );
  const { resumo } = extrairTravamento(texto);
  assert.equal(resumo.travamento.idx, 6);
  assert.equal(resumo.travamento.repeticoes, 3);
});

test('empate de tamanho prefere a ocorrencia mais recente', () => {
  const texto = linhas(
    { seq: 1, idx: 4 }, { seq: 2, idx: 4 }, { seq: 3, idx: 4 },
    { seq: 4, idx: 5 },
    { seq: 5, idx: 6 }, { seq: 6, idx: 6 }, { seq: 7, idx: 6 },
  );
  const { resumo } = extrairTravamento(texto);
  assert.equal(resumo.travamento.idx, 6);
});

test('sem linhas ativas devolve motivo e janela vazia', () => {
  const texto = JSON.stringify({ at: 'x', seq: 1, walkerActive: false, idx: null });
  const { resumo, janela } = extrairTravamento(texto);
  assert.equal(janela.length, 0);
  assert.match(resumo.motivo, /nenhuma linha com walkerActive:true/);
});

test('ativo com idx null aponta telemetria, nao reconciliacao', () => {
  const texto = linhas({ idx: null, obs: null });
  const { resumo, janela } = extrairTravamento(texto);
  assert.equal(janela.length, 0);
  assert.match(resumo.motivo, /idx inteiro/);
});

test('flag obs null no travamento indica falha anterior a reconciliacao', () => {
  const texto = linhas(
    { seq: 1, idx: 10, obs: null },
    { seq: 2, idx: 10, obs: null },
    { seq: 3, idx: 10, obs: null },
  );
  const { resumo } = extrairTravamento(texto);
  assert.equal(resumo.travamento.obsNulo, true);
  assert.match(resumo.motivo, /obs veio null/);
});

test('sem repeticao suficiente nao inventa travamento', () => {
  const texto = linhas({ seq: 1, idx: 1 }, { seq: 2, idx: 2 });
  const { resumo, janela } = extrairTravamento(texto);
  assert.equal(janela.length, 0);
  assert.match(resumo.motivo, /nenhuma repeticao de idx/);
});

test('respeita --max cortando pelo inicio da sequencia', () => {
  const texto = linhas(
    { seq: 1, idx: 9 },
    { seq: 2, idx: 10 }, { seq: 3, idx: 10 }, { seq: 4, idx: 10 }, { seq: 5, idx: 10 },
  );
  const { janela } = extrairTravamento(texto, { max: 3 });
  assert.equal(janela.length, 3);
  assert.deepEqual(janela.map(r => r.seq), [3, 4, 5]);
});

test('camposDe entrega exatamente os campos do diagnostico', () => {
  const entry = JSON.parse(linha());
  const campos = camposDe(entry);
  assert.deepEqual(Object.keys(campos).sort(), [...CAMPOS].sort());
  assert.equal(campos['walk.reason'], 'map-unconfirmed');
  assert.deepEqual(campos.plausibleRange, [7, 7]);
});

test('linha corrompida no meio nao quebra a leitura', () => {
  const texto = [linha({ seq: 1, idx: 10 }), '{ lixo', linha({ seq: 2, idx: 10 }), linha({ seq: 3, idx: 10 })].join('\n');
  const { resumo } = extrairTravamento(texto);
  assert.equal(resumo.travamento.idx, 10);
  assert.equal(resumo.travamento.repeticoes, 3);
});


/* ---------------------------------------------------------------------------
 * FRENTE 2 — classificacao de janela minimizada e sinkError
 * --------------------------------------------------------------------------- */

test('camposDe expoe minimized/sinkError quando presentes e null quando ausentes (log legado)', () => {
  const novo = JSON.parse(linha({ minimized: true, sinkError: 'Janela ocupada' }));
  const campos = camposDe(novo);
  assert.equal(campos.minimized, true);
  assert.equal(campos.sinkError, 'Janela ocupada');
  assert.ok(CAMPOS.includes('minimized'));
  assert.ok(CAMPOS.includes('sinkError'));

  const legado = JSON.parse(linha());
  const antigos = camposDe(legado);
  assert.equal(antigos.minimized, null, 'log legado sem minimized -> null');
  assert.equal(antigos.sinkError, null, 'log legado sem sinkError -> null');
});

test('resumo separa congelamento real de janela minimizada e conta sinkError', () => {
  const texto = [
    /* bloco REAL (mais longo): idx 10 travado, janela visivel */
    linha({ seq: 1, idx: 10, minimized: false }),
    linha({ seq: 2, idx: 10, minimized: false }),
    linha({ seq: 3, idx: 10, minimized: false }),
    linha({ seq: 4, idx: 10, minimized: false }),
    /* bloco MINIMIZADO: idx 11 travado, minimized true (throttling esperado) */
    linha({ seq: 5, idx: 11, minimized: true, sinkError: 'Falha no envio do passo' }),
    linha({ seq: 6, idx: 11, minimized: true, sinkError: 'Falha no envio do passo' }),
    linha({ seq: 7, idx: 11, minimized: true, sinkError: 'Falha no envio do passo' }),
  ].join('\n');
  const { resumo } = extrairTravamento(texto);
  assert.equal(resumo.travamento.minimized, false, 'travamento principal e o bloco real');
  assert.equal(resumo.travamento.repeticoes, 4);
  assert.ok(resumo.classificacao, 'resumo deve trazer classificacao');
  assert.equal(resumo.classificacao.congelamentosReais, 1, 'uma sequencia real de idx travado');
  assert.equal(resumo.classificacao.janelasMinimizadas, 1, 'uma sequencia travada em janela minimizada');
  assert.equal(resumo.classificacao.sinkErrorNaoNulo, 3, 'tres linhas com sinkError');
});

test('log legado em que todos os blocos sao visiveis nao cria janela minimizada', () => {
  const texto = linhas(
    { seq: 1, idx: 10 }, { seq: 2, idx: 10 }, { seq: 3, idx: 10 },
    { seq: 4, idx: 11 }, { seq: 5, idx: 11 }, { seq: 6, idx: 11 },
  );
  const { resumo } = extrairTravamento(texto);
  assert.equal(resumo.classificacao.janelasMinimizadas, 0);
  assert.equal(resumo.classificacao.congelamentosReais, 2);
  assert.equal(resumo.classificacao.sinkErrorNaoNulo, 0);
});
