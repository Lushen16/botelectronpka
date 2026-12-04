'use strict';

/**
 * Planejador de passo sobre o mapa OTMM.
 *
 * POR QUE EXISTE: o walker era guloso (`direction(pos, alvo)`) com contorno
 * `clockwise` depois de STUCK_LIMIT. Isso atravessa campo aberto, mas para em
 * parede, canto de sala e corredor com curva — justamente o que uma rota real
 * tem. O `otmm` ja' era lido pela interface (previa do mapa) e tem
 * `walkable` por tile; aqui ele vira decisao de passo.
 *
 * CONTRATO: `plan(from, to)` devolve `{ direction, remaining }` ou `null`.
 *   - `direction` 0..7 no vocabulario do protocolo;
 *   - `remaining` e' o CUSTO DO CAMINHO depois do primeiro passo, nao a
 *     distancia em linha reta. O walker usa isso na guarda de orbita: desviar
 *     de uma parede pode aumentar a distancia euclidiana e ainda assim estar
 *     progredindo.
 *   - `null` = sem mapa, sem rota, andar diferente ou limite de nos estourado.
 *     O walker cai no comportamento guloso.
 *
 * TILE:
 *   - bloco ausente ou tile nao visto -> PASSAVEL com penalidade (o minimapa
 *     so' conhece o que foi visto; tratar o desconhecido como parede impediria
 *     qualquer exploracao);
 *   - tile visto e nao caminhavel -> PAREDE;
 *   - tile visto e caminhavel -> livre.
 *
 * DIAGONAL: so' entra se os dois ortogonais tambem passarem. Sem isso o corpo
 * corta quina de parede.
 */

const CARDINAL = 10;
const DIAGONAL = 14;
const UNKNOWN_PENALTY = 10;
const DISTANT_CREATURE_COST_STEPS = 6;
const MAX_NODES_DEFAULT = 6000;
const CACHE_MS_DEFAULT = 750;

const NEIGHBORS = [
  [0, -1, 0, CARDINAL],
  [1, 0, 1, CARDINAL],
  [0, 1, 2, CARDINAL],
  [-1, 0, 3, CARDINAL],
  [1, -1, 4, DIAGONAL],
  [1, 1, 5, DIAGONAL],
  [-1, 1, 6, DIAGONAL],
  [-1, -1, 7, DIAGONAL],
];
const CARDINAL_NEIGHBORS = NEIGHBORS.slice(0, 4);
const OTMM_BASE_SPEED = 10;
const MIN_TERRAIN_FACTOR = 0.65;
const terrainFactor = tile => tile?.seen && tile.speed > 0
  ? Math.max(MIN_TERRAIN_FACTOR, Math.min(2, tile.speed / OTMM_BASE_SPEED)) : 1;

const keyOf = (x, y, z) => x + ',' + y + ',' + z;

/* Fila de prioridade minima simples: o pior caso e' mapa pequeno e limite de
 * nos, entao o custo de um heap binario aqui e' irrelevante. Folga de parede
 * entra na busca que pede folga como criterio secundario lexicografico
 * `(f, hug, turns)` — nunca soma no custo `g`/`f`, nunca alonga o caminho. */
const heapLessDefault = (a, b) => a.f < b.f;
const heapLessTurns = (a, b) => a.f < b.f - 1e-6
  || (Math.abs(a.f - b.f) <= 1e-6 && ((a.hug ?? 0) < (b.hug ?? 0)
    || ((a.hug ?? 0) === (b.hug ?? 0) && (a.turns ?? 0) < (b.turns ?? 0))));

class Heap {
  constructor(less = heapLessDefault) { this.items = []; this.less = less; }
  get size() { return this.items.length; }
  push(node) {
    const items = this.items;
    const less = this.less;
    items.push(node);
    let i = items.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!less(node, items[parent])) break;
      items[i] = items[parent];
      i = parent;
    }
    items[i] = node;
  }
  pop() {
    const items = this.items;
    const less = this.less;
    const first = items[0];
    const last = items.pop();
    if (items.length && last) {
      let i = 0;
      for (;;) {
        const left = i * 2 + 1;
        const right = left + 1;
        if (left >= items.length) break;
        const child = right < items.length && less(items[right], items[left]) ? right : left;
        if (!less(items[child], last)) break;
        items[i] = items[child];
        i = child;
      }
      items[i] = last;
    }
    return first;
  }
}

function octile(ax, ay, bx, by) {
  const dx = Math.abs(ax - bx);
  const dy = Math.abs(ay - by);
  return CARDINAL * (dx + dy) + (DIAGONAL - 2 * CARDINAL) * Math.min(dx, dy);
}

/**
 * @param {object} options
 * @param {() => object|null} options.getMap devolve um leitor OTMM (ou null).
 * @param {() => number} [options.now]
 * @param {number} [options.maxNodes]
 * @param {number} [options.cacheMs]
 */
function createPathPlanner(options = {}) {
  if (typeof options.getMap !== 'function') throw Error('Planejador exige getMap().');
  const getMap = options.getMap;
  const neighbors = options.cardinalOnly ? CARDINAL_NEIGHBORS : NEIGHBORS;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const maxNodes = Number.isInteger(options.maxNodes) && options.maxNodes > 0
    ? options.maxNodes : MAX_NODES_DEFAULT;
  const cacheMs = Number.isFinite(options.cacheMs) && options.cacheMs >= 0
    ? options.cacheMs : CACHE_MS_DEFAULT;
  let cache = { key: null, at: -Infinity, map: null, result: null };

  function classify(map, x, y, z) {
    if (x < 0 || x >= 65535 || y < 0 || y >= 65535) return -1;
    const tile = map.tile({ x, y, z });
    if (!tile) return 1;                 // bloco ausente: desconhecido
    if (!tile.seen) return 1;            // ainda nao visto
    return tile.walkable ? 0 : -1;       // -1 = parede
  }

  function search(map, from, goal, timing, exhausted, referenceOrder = false, terrain = map) {
    const goalKind = classify(map, goal.x, goal.y, goal.z);
    if (goalKind < 0 || (timing?.knownOnly && goalKind !== 0)) return null;
    if (samePosition(from, goal)) return { direction: null, remaining: 0, ...(timing ? { directions: [], cost: 0 } : {}) };
    const preferClearance = timing?.preferClearance === true;
    const wallMap = preferClearance ? terrain : map;
    /* Na hunt, mede paredes do terreno sem confundir criaturas com paredes. */
    const wallSides = (x, y, z) => {
      let walls = 0;
      if (classify(wallMap, x + 1, y, z) === -1) walls += 1;
      if (classify(wallMap, x - 1, y, z) === -1) walls += 1;
      if (classify(wallMap, x, y + 1, z) === -1) walls += 1;
      if (classify(wallMap, x, y - 1, z) === -1) walls += 1;
      return walls;
    };
    const heuristic = (x, y) => {
      if (!timing) return octile(x, y, goal.x, goal.y);
      const dx = Math.abs(x - goal.x), dy = Math.abs(y - goal.y);
      /* Heuristica ADMISSIVEL: o custo real de um passo e' `stepMs *
       * terrainFactor`, e `terrainFactor` pode cair a `MIN_TERRAIN_FACTOR`
       * (piso do OTMM). Usar o passo CHEIO superestimava o tempo restante em
       * piso rapido -> A* inadmissivel -> caminho subotimo (reproduzido: gri
       * de 4x4 com tiles `speed:20` deu 1701.7 contra 1660.7 do Dijkstra).
       * O piso garante `h <= custo real` sem deixar de guiar a busca. */
      const factor = referenceOrder ? 1 : MIN_TERRAIN_FACTOR;
      const cardinal = timing.cardinalStepMs * factor;
      const diagonal = Math.min(2 * cardinal, (timing.diagonalStepMs + (referenceOrder ? 0 : 1)) * factor);
      if (diagonal < cardinal) return diagonal * Math.max(dx, dy);
      return cardinal * Math.abs(dx - dy) + diagonal * Math.min(dx, dy);
    };

    const useTurnTie = Boolean(timing && timing.diagonalStepMs >= timing.cardinalStepMs * 2);
    const useWallTie = preferClearance || useTurnTie;
    const stateKey = (x, y, dir) => useTurnTie ? keyOf(x, y, from.z) + ',' + dir : keyOf(x, y, from.z);
    const startKey = stateKey(from.x, from.y, null);
    const open = new Heap(useWallTie ? heapLessTurns : heapLessDefault);
    const gScore = new Map([[startKey, 0]]);
    const bestHug = new Map([[startKey, 0]]);
    const bestTurns = new Map([[startKey, 0]]);
    // A heading can improve the remaining turn count. It cannot make up
    // a worse cost or wall contact at the same tile.
    const bestAtTile = useTurnTie && !referenceOrder ? new Map() : null;
    const betterTileScore = (g, hug, otherG, otherHug) =>
      g < otherG - 1e-6 || (Math.abs(g - otherG) <= 1e-6 && hug < otherHug);
    bestAtTile?.set(keyOf(from.x, from.y, from.z), { g: 0, hug: 0 });
    const came = new Map();
    const closed = new Set();
    open.push({ x: from.x, y: from.y, f: heuristic(from.x, from.y), g: 0, dir: null, turns: 0, hug: 0 });
    let nodes = 0;
    let goalKey = null;

    while (open.size) {
      const current = open.pop();
      const currentKey = stateKey(current.x, current.y, current.dir);
      if (closed.has(currentKey)) continue;
      const tileBest = bestAtTile?.get(keyOf(current.x, current.y, from.z));
      if (tileBest && betterTileScore(tileBest.g, tileBest.hug, current.g, current.hug)) continue;
      closed.add(currentKey);
      if (current.x === goal.x && current.y === goal.y) { goalKey = currentKey; break; }
      if (++nodes > maxNodes) {
        exhausted?.();
        return null;
      }

      for (const [dx, dy, dir, stepCost] of neighbors) {
        const x = current.x + dx;
        const y = current.y + dy;
        const diagonal = dx !== 0 && dy !== 0;
        if (diagonal) {
          /* Nao cortar quina: os dois ortogonais precisam passar. */
          const permitted = kind => timing ? kind === 0 : kind >= 0;
          if (!permitted(classify(map, current.x + dx, current.y, from.z))) continue;
          if (!permitted(classify(map, current.x, current.y + dy, from.z))) continue;
        }
        const kind = classify(map, x, y, from.z);
        if (kind < 0 || (timing?.knownOnly && kind !== 0)) continue;
        const neighborKey = stateKey(x, y, dir);
        if (closed.has(neighborKey)) continue;
        const duration = timing
          ? (diagonal ? timing.diagonalStepMs + 1 : timing.cardinalStepMs) * terrainFactor(map.tile({ x, y, z: from.z }))
          : stepCost;
        const soft = timing?.softTiles;
        const softOccupied = soft?.has(keyOf(x, y, from.z))
          || (diagonal && (soft?.has(keyOf(x, current.y, from.z)) || soft?.has(keyOf(current.x, y, from.z))));
        const creatureCost = softOccupied ? timing.cardinalStepMs * DISTANT_CREATURE_COST_STEPS : 0;
        const weight = duration + (kind === 1 ? (timing?.cardinalStepMs ?? UNKNOWN_PENALTY) : 0) + creatureCost;
        /* Contato com parede so' desempata planos de mesmo custo. */
        const cost = current.g + weight;
        const hug = preferClearance || (useTurnTie && !diagonal) ? current.hug + wallSides(x, y, from.z) : current.hug;
        const turns = useTurnTie && current.dir !== null && current.dir !== dir ? current.turns + 1 : current.turns;
        const tileKey = useTurnTie ? keyOf(x, y, from.z) : null;
        const tileBest = bestAtTile?.get(tileKey);
        if (tileBest && betterTileScore(tileBest.g, tileBest.hug, cost, hug)) continue;
        const prevCost = gScore.get(neighborKey) ?? Infinity;
        const prevHug = bestHug.get(neighborKey) ?? Infinity;
        const prevTurns = bestTurns.get(neighborKey) ?? Infinity;
        if (useWallTie) {
          if (cost > prevCost + 1e-6) continue;
          if (Math.abs(cost - prevCost) <= 1e-6) {
            if (hug > prevHug) continue;
            if (hug === prevHug && turns >= prevTurns) continue;
          }
        } else if (cost >= prevCost) {
          continue;
        }
        gScore.set(neighborKey, cost);
        bestHug.set(neighborKey, hug);
        bestTurns.set(neighborKey, turns);
        if (bestAtTile && (!tileBest || betterTileScore(cost, hug, tileBest.g, tileBest.hug))) {
          bestAtTile.set(tileKey, { g: cost, hug });
        }
        came.set(neighborKey, { key: currentKey, dir, cost: weight });
        open.push({ x, y, f: cost + heuristic(x, y), g: cost, dir, turns, hug });
      }
    }
    if (goalKey === null) return null;

    /* Reconstroi a lista start -> goal e devolve so' o primeiro passo.
     * `remaining` e' a soma dos custos DEPOIS do primeiro passo, para a guarda
     * de progresso do walker. */
    const dirs = [];
    const costs = [];
    let cursor = goalKey;
    while (cursor !== startKey) {
      const previous = came.get(cursor);
      if (!previous) return null;
      dirs.push(previous.dir);
      costs.push(previous.cost);
      cursor = previous.key;
    }
    dirs.reverse();
    costs.reverse();
    if (!timing && neighbors === NEIGHBORS && dirs.length > 1) {
      const anchors = [];
      let anchorX = from.x, anchorY = from.y;
      for (const direction of dirs.slice(0, 16)) {
        anchorX += NEIGHBORS[direction][0];
        anchorY += NEIGHBORS[direction][1];
        anchors.push([anchorX, anchorY]);
      }
      for (let index = anchors.length - 1; index > 0; index--) {
        const [endX, endY] = anchors[index];
        const deltaX = endX - from.x, deltaY = endY - from.y;
        const span = Math.max(Math.abs(deltaX), Math.abs(deltaY));
        let lastX = from.x, lastY = from.y, first = null;
        for (let step = 1; step <= span; step++) {
          const nextX = from.x + Math.sign(deltaX) * Math.round(step * Math.abs(deltaX) / span);
          const nextY = from.y + Math.sign(deltaY) * Math.round(step * Math.abs(deltaY) / span);
          if (classify(map, nextX, nextY, from.z) !== 0 || (nextX !== lastX && nextY !== lastY &&
              (classify(map, nextX, lastY, from.z) !== 0 || classify(map, lastX, nextY, from.z) !== 0))) break;
          first ??= NEIGHBORS.find(([dx, dy]) => dx === nextX - lastX && dy === nextY - lastY);
          lastX = nextX;
          lastY = nextY;
          if (step === span) return { direction: first[2], remaining: octile(from.x, from.y, endX, endY)
            - first[3] + costs.slice(index + 1).reduce((total, cost) => total + cost, 0) };
        }
      }
    }
    const remaining = costs.slice(1).reduce((total, cost) => total + cost, 0);
    const totalCost = (costs[0] ?? 0) + remaining;
    return { direction: dirs[0], remaining, ...(timing ? { directions: dirs, cost: totalCost } : {}) };
  }

  function planTimed(from, to, timing, blockedTiles = []) {
    if (!isPosition(from) || !isPosition(to) || from.z !== to.z) return null;
    const map = getMap();
    if (!map || typeof map.tile !== 'function') return null;
    const blocked = new Set(blockedTiles.map(p => keyOf(p.x, p.y, p.z)));
    const softTiles = timing?.softOccupants?.length
      ? new Set(timing.softOccupants.map(p => keyOf(p.x, p.y, p.z))) : null;
    const accessible = { tile: p => blocked.has(keyOf(p.x, p.y, p.z))
      ? { seen: true, walkable: false } : map.tile(p) };
    const timedSearch = options => {
      let exhausted = false;
      const exact = search(accessible, from, to, options, () => { exhausted = true; }, false, map);
      if (!exact && !exhausted) return null;
      if (exact && options.preferClearance) return exact;
      // Preserve the prior route choice at equal cost: changing the order of
      // diagonal and cardinal steps can change the samples used by the walker.
      const fallback = search(accessible, from, to, options, undefined, true, map);
      if (exact) return fallback && Math.abs(fallback.cost - exact.cost) <= 1e-6 ? fallback : exact;
      return fallback ? { ...fallback, optimal: false } : null;
    };
    try {
      // Prioriza um caminho confirmado e conserva a exploração de uma tile
      // por amostra quando só existe uma rota pelo desconhecido.
      const known = timedSearch({ ...timing, softTiles, knownOnly: true });
      return known ?? (timing?.knownOnly ? null : timedSearch({ ...timing, softTiles }));
    } catch { return null; }
  }

  function plan(from, to, blockedTile) {
    if (!isPosition(from) || !isPosition(to)) return null;
    if (from.z !== to.z) return null;
    const map = getMap();
    if (!map || typeof map.tile !== 'function') return null;
    if (blockedTile) {
      const tiles = Array.isArray(blockedTile) ? blockedTile : [blockedTile];
      const ocupadas = new Set(tiles.map(p => keyOf(p.x, p.y, p.z)));
      return search({ tile: position => ocupadas.has(keyOf(position.x, position.y, position.z))
        ? { seen: true, walkable: false } : map.tile(position) }, from, to);
    }
    const key = keyOf(from.x, from.y, from.z) + '>' + keyOf(to.x, to.y, to.z);
    const at = now();
    if (cache.key === key && cache.map === map && at - cache.at <= cacheMs
        && cache.result && canStep(from, cache.result.direction)) return cache.result;
    let result = null;
    try { result = search(map, from, to); } catch { result = null; }
    cache = { key, at, map, result };
    return result;
  }

  function canStep(from, direction, knownOnly = false) {
    const map = getMap();
    const offset = NEIGHBORS[direction];
    if (!map || !offset) return !knownOnly;
    const [dx, dy] = offset;
    const allowed = kind => knownOnly ? kind === 0 : kind >= 0;
    try {
      return allowed(classify(map, from.x + dx, from.y + dy, from.z))
        && (!dx || !dy || (allowed(classify(map, from.x + dx, from.y, from.z))
          && allowed(classify(map, from.x, from.y + dy, from.z))));
    } catch { return !knownOnly; }
  }

  function connectivity(from, to) {
    const map = getMap();
    if (!map || !isPosition(from) || !isPosition(to) || from.z !== to.z) return 'unknown';
    const ends = [from, to].map(p => classify(map, p.x, p.y, p.z));
    if (ends.includes(-1)) return 'blocked';
    if (ends.includes(1)) return 'unknown';
    const timing = { cardinalStepMs: 10, diagonalStepMs: 14, knownOnly: true };
    if (search(map, from, to, timing)) return 'reachable';
    let limited = false;
    const optimistic = search(map, from, to, undefined, () => { limited = true; });
    return optimistic || limited ? 'unknown' : 'blocked';
  }

  return { plan, planTimed, terrainFactor: position => terrainFactor(getMap()?.tile(position)),
    connectivity,
    canStep, canStepKnown: (from, direction) => canStep(from, direction, true),
    isTileUnknown: position => {
      const map = getMap();
      return Boolean(map && isPosition(position) && classify(map, position.x, position.y, position.z) > 0);
    },
    isTileBlocked: position => {
      const map = getMap();
      return Boolean(map && isPosition(position) && classify(map, position.x, position.y, position.z) < 0);
    },
    hasMap: () => typeof getMap()?.tile === 'function' };
}

function samePosition(a, b) { return a.x === b.x && a.y === b.y && a.z === b.z; }
function isPosition(value) {
  return Boolean(value) && [value.x, value.y, value.z].every(Number.isInteger);
}

module.exports = { createPathPlanner };
