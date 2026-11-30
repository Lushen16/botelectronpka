'use strict';

/**
 * Guarda de direcao anti-zigzag.
 *
 * ORIGEM: adaptado do `PathStrategy.smoothDirection` do projeto `nExBot`
 * (github.com/mCodex/nExBot, `utils/path_strategy.lua`), que roda DENTRO do
 * OTClient. O algoritmo e' puro e nao depende do cliente, entao porta direto:
 *
 *   - ring buffer das 3 ultimas direcoes aceitas;
 *   - direcao OPOSTA rejeitada se a ultima foi aceita ha < 150 ms;
 *   - apos 3 trocas "nao semelhantes" seguidas, amortecimento por ~200 ms
 *     (segura a ultima direcao aceita em vez de virar de novo).
 *
 * POR QUE AQUI: medido no cliente real (2026-11-30, `walker-live-monitor`),
 * a sequencia de waypoints era `5 7 9 0 3 6 8 9 9 11 ... 2 0 0 0 3 1 0 0 4`
 * com 7 inversoes de sentido em 32 amostras e `confirmedAbs` congelado: o
 * motor reenviava direcoes contraditorias a cada janela e o corpo ziguezagueava
 * em vez de percorrer a rota. A guarda corta a oscilacao fisica sem mexer no
 * plano: o A* ja calculou o caminho; ela so impede que dois comandos opostos
 * saiam quase juntos.
 *
 * IMPORTANTE: a guarda NUNCA inventa direcao. Quando rejeita/amortece, devolve
 * a direcao anterior aceita — que e' sempre uma direcao real do corredor — e o
 * chamador so a usa se ela ainda levar ao destino. Isso e' responsabilidade do
 * chamador (`stepChain`), que checa `canStepKnown` antes de despachar.
 */

/* Opostas no vocabulario do protocolo. */
const OPPOSITE = Object.freeze({ 0: 2, 1: 3, 2: 0, 3: 1, 4: 6, 5: 7, 6: 4, 7: 5 });

/* Vetor de deslocamento por direcao (protocolo: 0=N,1=E,2=S,3=W,4=NE..7=NW). */
const DELTA = Object.freeze({
  0: [0, -1], 1: [1, 0], 2: [0, 1], 3: [-1, 0],
  4: [1, -1], 5: [1, 1], 6: [-1, 1], 7: [-1, -1],
});

/* "Semelhantes" = angulo < 90 graus (produto escalar > 0). Trocar N<->NE nao
 * dispara zigzag; N<->S ou N<->E (perpendicular) disparam. */
const SIMILAR = (() => {
  const map = {};
  for (let a = 0; a < 8; a++) {
    map[a] = {};
    for (let b = 0; b < 8; b++) {
      const [ax, ay] = DELTA[a];
      const [bx, by] = DELTA[b];
      map[a][b] = (ax * bx + ay * by) > 0 || a === b;
    }
  }
  return map;
})();

const DEFAULTS = Object.freeze({
  /* Janela em que uma inversao de 180 graus e' tratada como oscilacao. */
  oppositeRejectMs: 150,
  /* Quantas trocas nao-semelhantes seguidas antes de amortecer. */
  rapidLimit: 3,
  /* Duracao do amortecimento, em ms. */
  dampenMs: 200,
  /* Janela considerada "trocas rapidas": 2x a rejeicao de oposta. */
  rapidWindowMs: 150,
});

/**
 * @param {object} [options]
 * @param {(dir:number)=>boolean} [options.isWalkable] predicado opcional de
 *   seguranca; se a direcao devolvida nao passar, a guarda devolve a original.
 * @param {()=>number} [options.now] relogio (para teste deterministico).
 */
function createDirectionGuard(options = {}) {
  const cfg = { ...DEFAULTS, ...(options.config || {}) };
  const now = typeof options.now === 'function' ? options.now : () => Date.now();

  const ring = [null, null, null];
  let head = 1;
  let size = 0;
  let lastAcceptedDir = null;
  let lastTs = 0;
  let rapid = 0;
  let dampenUntil = 0;
  /* Diagnostico: o `walk-audit` e o monitor leem isto. */
  const stats = { accepted: 0, rejectedOpposite: 0, dampened: 0, rapidChanges: 0 };

  function lastAccepted() {
    return lastAcceptedDir;
  }

  function push(dir) {
    ring[head] = dir;
    head = (head % 3) + 1;
    size = Math.min(size + 1, 3);
    lastAcceptedDir = dir;
  }

  /**
   * Devolve a direcao a usar neste passo.
   * @param {number|null} wanted direcao que o plano pediu
   * @returns {number|null} direcao efetiva (pode ser a anterior aceita)
   */
  function smooth(wanted) {
    if (!Number.isInteger(wanted) || wanted < 0 || wanted > 7) return wanted;

    const t = now();

    /* Forca: aceita e zera o estado (usado quando a rota mudou de fato, ex.
     * apos teleporte, troca de andar ou novo waypoint confirmado). */
    if (options.force) {
      push(wanted);
      lastTs = t;
      rapid = 0;
      dampenUntil = 0;
      stats.accepted += 1;
      return wanted;
    }

    if (t < dampenUntil) {
      const held = lastAccepted();
      if (held !== null && safe(held)) {
        stats.dampened += 1;
        return held;
      }
    }

    const last = lastAccepted();
    if (last !== null && wanted === last) {
      rapid = Math.max(0, rapid - 1);
      /* Renova o carimbo: a "idade" da direcao atual conta desde o ultimo
       * comando dela, nao desde a primeira vez que foi aceita. */
      lastTs = t;
      stats.accepted += 1;
      return wanted;
    }

    if (last !== null && OPPOSITE[last] === wanted && (t - lastTs) < cfg.oppositeRejectMs) {
      if (safe(last)) {
        stats.rejectedOpposite += 1;
        return last;
      }
    }

    const similar = last === null || SIMILAR[last]?.[wanted] === true;
    if (!similar) {
      /* So conta como "troca rapida" se ocorrer dentro da janela curta. */
      if (t - lastTs <= cfg.rapidWindowMs) rapid += 1;
      else rapid = 1;
      stats.rapidChanges += 1;

      if (rapid >= cfg.rapidLimit) {
        rapid = 0;
        dampenUntil = t + cfg.dampenMs;
        const held = last;
        if (held !== null && safe(held)) {
          stats.dampened += 1;
          return held;
        }
      }
    } else {
      rapid = Math.max(0, rapid - 1);
    }

    push(wanted);
    lastTs = t;
    stats.accepted += 1;
    return wanted;
  }

  function safe(dir) {
    if (typeof options.isWalkable !== 'function') return true;
    try { return options.isWalkable(dir) !== false; } catch { return true; }
  }

  function reset() {
    ring[0] = ring[1] = ring[2] = null;
    head = 1; size = 0; lastAcceptedDir = null; lastTs = 0; rapid = 0; dampenUntil = 0;
    stats.accepted = 0; stats.rejectedOpposite = 0; stats.dampened = 0; stats.rapidChanges = 0;
  }

  return {
    smooth,
    reset,
    get lastDirection() { return lastAccepted(); },
    get stats() { return { ...stats }; },
  };
}

module.exports = { createDirectionGuard, OPPOSITE, SIMILAR, DEFAULTS };
