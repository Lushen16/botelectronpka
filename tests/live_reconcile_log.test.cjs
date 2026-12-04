'use strict';

/**
 * Leitor passivo do `walker-live-monitor.jsonl` (cliente real).
 *
 * Prova que as QUATRO metricas que decidem a frente do walker sao extraidas
 * corretamente do que o monitor ja' grava — sem tocar no motor:
 *   1. ageMs atrasado       (`sampleAgeMs`)
 *   2. resets / diverged    (`plausibleRange === [0,0]`, `trace.motivo`)
 *   3. buraco de janela     (`trace.shortfall`, proxy)
 *   4. tempo real por tile  (`trace.cardinalStepMs` vs 400 ms)
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { analisar, parseLinhas } = require('../tools/live-reconcile-log.cjs');

const linha = (over = {}) => JSON.stringify({
  at: '2026-12-03T12:00:00.000Z',
  event: 'sample',
  seq: 1,
  walkerActive: true,
  sampleAgeMs: 300,
  trace: {
    seq: 1, despachados: 10, confirmados: 10, shortfall: 0,
    cardinalStepMs: 400, diagonalStepMs: 760,
    motivo: 'confirmed', plausibleRange: [5, 5], cursorEvent: 'advance',
  },
  ...over,
});

test('conta amostra atrasada pelo sampleAgeMs real', () => {
  const r = analisar([
    JSON.parse(linha({ sampleAgeMs: 300, trace: { seq: 1, shortfall: 0, cardinalStepMs: 400, motivo: 'confirmed', plausibleRange: [5, 5], cursorEvent: 'advance' } })),
    JSON.parse(linha({ sampleAgeMs: 3200, trace: { seq: 2, shortfall: 0, cardinalStepMs: 400, motivo: 'confirmed', plausibleRange: [6, 6], cursorEvent: 'advance' } })),
  ]);
  assert.equal(r.ageMs.amostrasAtrasadas, 1);
  assert.equal(r.ageMs.pior, 3200);
});

test('conta reset quando plausibleRange vira [0,0] e separa diverged', () => {
  const r = analisar([
    JSON.parse(linha({ trace: { seq: 1, shortfall: 0, cardinalStepMs: 400, motivo: 'confirmed', plausibleRange: [5, 5], cursorEvent: 'advance' } })),
    JSON.parse(linha({ trace: { seq: 2, shortfall: 6, cardinalStepMs: 650, motivo: 'diverged', plausibleRange: [0, 0], cursorEvent: 'reanchor' } })),
  ]);
  assert.equal(r.reconcile.resets, 1);
  assert.equal(r.reconcile.diverged, 1);
  assert.equal(r.reconcile.detalheResets[0].motivo, 'diverged');
});

test('buraco de janela usa shortfall como proxy e registra o maior', () => {
  const r = analisar([
    JSON.parse(linha({ trace: { seq: 1, shortfall: 0, cardinalStepMs: 400, motivo: 'confirmed', plausibleRange: [5, 5], cursorEvent: 'advance' } })),
    JSON.parse(linha({ trace: { seq: 2, shortfall: 7, cardinalStepMs: 650, motivo: 'lagged', plausibleRange: [7, 7], cursorEvent: 'stay' } })),
    JSON.parse(linha({ trace: { seq: 3, shortfall: 3, cardinalStepMs: 500, motivo: 'lagged', plausibleRange: [9, 9], cursorEvent: 'stay' } })),
  ]);
  assert.equal(r.buracoJanela.janelasComShortfall, 2);
  assert.equal(r.buracoJanela.maiorShortfall, 7);
  assert.match(r.buracoJanela.nota, /proxy/u);
});

test('tempo por tile compara o medido com os 400 ms projetados', () => {
  const r = analisar([
    JSON.parse(linha({ trace: { seq: 1, shortfall: 0, cardinalStepMs: 400, motivo: 'confirmed', plausibleRange: [1, 1], cursorEvent: 'advance' } })),
    JSON.parse(linha({ trace: { seq: 2, shortfall: 0, cardinalStepMs: 900, motivo: 'confirmed', plausibleRange: [2, 2], cursorEvent: 'advance' } })),
  ]);
  assert.equal(r.tempoPorTile.projetadoMs, 400);
  assert.equal(r.tempoPorTile.medidoMedio, 650);
  assert.equal(r.tempoPorTile.medidoPior, 900);
  assert.equal(r.tempoPorTile.deltaMedio, 250);
});

test('deduplica o trace repetido por seq (monitor grava 1x/s a mesma janela)', () => {
  const mesma = { seq: 4, shortfall: 0, cardinalStepMs: 400, motivo: 'confirmed', plausibleRange: [3, 3], cursorEvent: 'advance' };
  const r = analisar([
    JSON.parse(linha({ sampleAgeMs: 200, trace: mesma })),
    JSON.parse(linha({ sampleAgeMs: 400, trace: mesma })),
    JSON.parse(linha({ sampleAgeMs: 600, trace: mesma })),
  ]);
  assert.equal(r.janelasReconciliadas, 1);
});

test('linhas com walkerActive:false nao entram nas metricas', () => {
  const r = analisar([
    JSON.parse(linha({ walkerActive: false, trace: null })),
    JSON.parse(linha({ walkerActive: false, trace: null })),
  ]);
  assert.equal(r.linhasAtivas, 0);
  assert.equal(r.janelasReconciliadas, 0);
  assert.equal(r.ageMs.amostrasAtrasadas, 0);
});

test('parseLinhas ignora linhas invalidas e vazias', () => {
  const parsed = parseLinhas('{"a":1}\n\nlixo\n{"b":2}\n');
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].a, 1);
  assert.equal(parsed[1].b, 2);
});
