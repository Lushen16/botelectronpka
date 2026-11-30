'use strict';

/**
 * Guarda de direcao anti-zigzag — contrato e prova de mutacao.
 *
 * Origem: adaptado de `PathStrategy.smoothDirection` do `mCodex/nExBot`
 * (OTClient, Lua). O invariante que ele protege: dois comandos OPOSTOS nao
 * podem sair quase juntos, e 3 trocas duras seguidas amortencem a direcao.
 *
 * Este arquivo tambem cobre a integracao minima com o Walker: a guarda NUNCA
 * pode segurar uma direcao que o mapa rejeita (senao travaria a rota). Esse e'
 * o caso perigoso do porte, porque o nExBot roda dentro do cliente e aqui a
 * direcao retida precisa ser validada por `canStepKnown`.
 */

const assert = require('node:assert/strict');
const test = require('node:test');

const { createDirectionGuard, OPPOSITE, SIMILAR } = require('../reconstruction/engines/direction-guard.cjs');

/* Relogio controlado. */
function guardAt(start = 0, opts = {}) {
  let t = start;
  const guard = createDirectionGuard({ now: () => t, ...opts });
  return { guard, set: ms => { t = ms; }, advance: ms => { t += ms; }, now: () => t };
}

test('mesma direcao passa direto e nao acumula trocas', () => {
  const { guard, advance } = guardAt();
  for (let i = 0; i < 10; i++) {
    advance(100);
    assert.equal(guard.smooth(1), 1);
  }
  assert.equal(guard.stats.rejectedOpposite, 0);
  assert.equal(guard.stats.dampened, 0);
});

test('oposta em menos de 150 ms e rejeitada; apos a janela e aceita', () => {
  const { guard, advance } = guardAt();
  assert.equal(guard.smooth(1), 1);          // leste
  advance(100);
  assert.equal(guard.smooth(3), 1, 'oeste <150ms deve ser rejeitado');
  assert.equal(guard.stats.rejectedOpposite, 1);
  advance(300);
  assert.equal(guard.smooth(3), 3, 'oeste depois da janela deve valer');
});

test('par oposto cardinal e diagonal (0<->2, 4<->6)', () => {
  assert.equal(OPPOSITE[0], 2);
  assert.equal(OPPOSITE[2], 0);
  assert.equal(OPPOSITE[4], 6);
  assert.equal(OPPOSITE[6], 4);
  assert.equal(OPPOSITE[1], 3);
});

test('direcoes semelhantes (angulo < 90) nao contam como zigzag', () => {
  /* N -> NE: produto escalar 1 > 0 -> semelhante. */
  assert.equal(SIMILAR[0][4], true);
  /* N -> E: perpendicular -> nao semelhante. */
  assert.equal(SIMILAR[0][1], false);
  /* N -> S: oposta -> nao semelhante. */
  assert.equal(SIMILAR[0][2], false);
});

test('3 trocas duras seguidas amortencem e seguram a direcao', () => {
  const { guard, advance } = guardAt();
  guard.smooth(1);            // leste
  advance(200);
  guard.smooth(0);            // norte (perpendicular)
  advance(100);
  guard.smooth(1);            // leste
  advance(100);
  const antes = guard.stats.dampened;
  const resposta = guard.smooth(0);   // 3a troca dura -> amortecer
  assert.equal(resposta, 1, 'deve segurar a ultima direcao aceita');
  assert.ok(guard.stats.dampened > antes, 'deve registrar amortecimento');
});

test('apos o amortecimento a direcao nova volta a ser aceita', () => {
  const { guard, advance } = guardAt();
  guard.smooth(1); advance(200);
  guard.smooth(0); advance(100);
  guard.smooth(1); advance(100);
  guard.smooth(0);                       // amortence aqui
  advance(260);                          // passa os 200 ms de amortecimento
  assert.equal(guard.smooth(0), 0, 'depois de 200ms o norte vale');
});

test('reset limpa estado e estatisticas', () => {
  const { guard, advance } = guardAt();
  guard.smooth(1); advance(50); guard.smooth(3);
  assert.equal(guard.lastDirection, 1);
  guard.reset();
  assert.equal(guard.lastDirection, null);
  assert.deepEqual(guard.stats, { accepted: 0, rejectedOpposite: 0, dampened: 0, rapidChanges: 0 });
});

test('isWalkable=false impede reter direcao ilegal (nunca trava a rota)', () => {
  /* A guarda so pode devolver a direcao anterior se o chamador a considera
   * legal. Aqui o "mapa" diz que leste nao serve mais: a guarda entao aceita
   * o oeste em vez de segurar um passo impossivel. */
  let permitido = new Set([1, 3]);
  const { guard, advance } = guardAt(0, { isWalkable: d => permitido.has(d) });
  assert.equal(guard.smooth(1), 1);
  advance(50);
  permitido = new Set([3]);             // leste deixa de ser valido
  assert.equal(guard.smooth(3), 3, 'nao pode segurar direcao ilegal');
});

test('direcao invalida nao contamina o estado', () => {
  const { guard } = guardAt();
  assert.equal(guard.smooth(9), 9);
  assert.equal(guard.smooth(null), null);
  assert.equal(guard.lastDirection, null);
});

test('force aceita a direcao e reseta (usado apos mudanca de rota/andar)', () => {
  let t = 0;
  const guard = createDirectionGuard({ now: () => t, force: true });
  guard.smooth(1);
  t += 10;
  assert.equal(guard.smooth(3), 3, 'force bypassa a rejeicao de oposta');
});
