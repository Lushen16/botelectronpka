'use strict';

const { distance, ignoredNames, isIgnored, Cooldown, isPosition } = require('./shared.cjs');
const { nativeRandomDeadline } = require('./native-random.cjs');

const HOLD_TIMEOUT_MS = 8000;
const RELEASE_MS = 3000;

function clamp(value, minimum, maximum, fallback) {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.floor(value)));
}

function normalizeLuring(config) {
  const source = config?.target?.luring || {};
  const luring = {
    enabled: source.enabled === true,
    maxDistance: clamp(source.maxDistance, 1, 16, 3),
    frontEnabled: source.frontEnabled === true,
    frontRegroupMargin: clamp(source.frontRegroupMargin, 2, 8, 5),
    frontRegroupSteps: clamp(source.frontRegroupSteps, 1, 7, 3),
    randomEnabled: source.randomEnabled === true,
    randomMinSeconds: clamp(source.randomMinSeconds, 5, 3600, 45),
    randomMaxSeconds: clamp(source.randomMaxSeconds, 5, 3600, 100),
    /* Coleira (leash) inteligente: o Walker so' pausa pelo summon quando ele
     * fica ATRAS alem de `leashMaxSqm`. Retoma com histerese em
     * `leashResumeSqm` (<= leashMaxSqm - 1). */
    leashMaxSqm: clamp(source.leashMaxSqm, 2, 16, 6),
    leashResumeSqm: clamp(source.leashResumeSqm, 1, 15, 4),
    /* Se o usuario definiu a coleira explicitamente, ela passa a comandar o
     * "segurar por distancia" em qualquer modo. Sem configurar (perfil legado),
     * vale o limiar do proprio modo (maxDistance / frontRegroupMargin). */
    leashExplicit: Number.isFinite(source.leashMaxSqm) || Number.isFinite(source.leashResumeSqm),
  };
  if (luring.randomMaxSeconds < luring.randomMinSeconds) luring.randomMaxSeconds = luring.randomMinSeconds;
  if (luring.frontRegroupSteps >= luring.frontRegroupMargin) luring.frontRegroupSteps = luring.frontRegroupMargin - 1;
  if (luring.leashResumeSqm >= luring.leashMaxSqm) luring.leashResumeSqm = Math.max(1, luring.leashMaxSqm - 2);
  luring.mode = luring.randomEnabled ? 'random' : luring.frontEnabled ? 'dynamic' : luring.enabled ? 'distance' : 'off';
  return luring;
}

function createLureEngine(config, options = {}) {
  const luring = normalizeLuring(config);
  const rng = typeof options.rng === 'function' ? options.rng : Math.random;
  const ignored = new Set(ignoredNames(config?.target?.ignoredCreaturesText));
  const state = {
    mode: luring.mode,
    phase: luring.mode === 'off' ? 'off' : 'idle',
    holdSince: null,
    releaseUntil: 0,
    nextCycleAt: 0,
    randomWaiting: false,
    randomUntil: 0,
    chaseState: 0,
  };

  function nearest(telemetry) {
    const position = telemetry?.position;
    let best = Infinity;
    for (const creature of Array.isArray(telemetry?.creatures) ? telemetry.creatures : []) {
      if (!creature || creature.canAttack !== true) continue;
      if (isIgnored(creature.name, ignored)) continue;
      const range = distance(position, creature.pos);
      if (range < best) best = range;
    }
    return best;
  }

  function emit(sink, name, parameter) {
    sink.command(name, parameter);
    return [[name, parameter]];
  }

  function step(telemetry, sink, now) {
    if (luring.mode === 'off') return { allowMovement: true, state: 'off', emitted: [] };
    const range = nearest(telemetry);

    if (luring.mode === 'distance') {
      if (!Number.isFinite(range)) { state.phase = 'no-monsters'; state.holdSince = null; return { allowMovement: true, state: state.phase, emitted: [] }; }
      if (now < state.releaseUntil) { state.phase = 'release'; return { allowMovement: true, state: state.phase, range, emitted: [] }; }
      if (range <= luring.maxDistance) { state.phase = 'in-range'; state.holdSince = null; return { allowMovement: true, state: state.phase, range, emitted: [] }; }
      if (state.holdSince === null) state.holdSince = now;
      if (now - state.holdSince >= HOLD_TIMEOUT_MS) {
        state.holdSince = null;
        state.releaseUntil = now + RELEASE_MS;
        state.phase = 'release';
        return { allowMovement: true, state: state.phase, range, emitted: [] };
      }
      state.phase = 'holding';
      return { allowMovement: false, state: state.phase, range, emitted: [] };
    }

    if (luring.mode === 'dynamic') {
      const accept = Math.min(luring.frontRegroupSteps, luring.frontRegroupMargin - 1);
      const hold = luring.frontRegroupMargin;
      if (!Number.isFinite(range) || range <= accept) {
        const emitted = state.chaseState === 1 ? emit(sink, 'chase', 0) : [];
        state.chaseState = 0;
        state.phase = 'in-range';
        return { allowMovement: true, state: state.phase, range, emitted };
      }
      if (range >= hold) {
        const emitted = state.chaseState === 0 ? emit(sink, 'chase', 1) : [];
        state.chaseState = 1;
        state.phase = 'regroup';
        return { allowMovement: true, state: state.phase, range, emitted };
      }
      state.phase = 'holding-front';
      return { allowMovement: false, state: state.phase, range, emitted: [] };
    }

    // random: alternates walking and waiting windows using the configured range.
    if (now >= state.nextCycleAt) {
      state.randomWaiting = !state.randomWaiting;
      state.randomUntil = nativeRandomDeadline(luring, now, rng()).until;
      state.nextCycleAt = state.randomUntil;
      state.phase = state.randomWaiting ? 'random-wait' : 'random-walk';
    }
    const allowMovement = !state.randomWaiting || now >= state.randomUntil;
    if (allowMovement && state.randomWaiting) { state.randomWaiting = false; state.phase = 'random-walk'; }
    return { allowMovement, state: state.phase, range, emitted: [] };
  }

  return {
    step,
    reset() { Object.assign(state, { phase: luring.mode === 'off' ? 'off' : 'idle', holdSince: null,
      releaseUntil: 0, nextCycleAt: 0, randomWaiting: false, randomUntil: 0, chaseState: 0 }); },
    get state() { return { ...state, mode: luring.mode }; },
    get config() { return { ...luring }; },
    name: 'lure',
  };
}

function pickLureOrderTile(map, anchorPos, petPos, options = {}) {
  if (!isPosition(anchorPos) || !isPosition(petPos) || anchorPos.z !== petPos.z) return null;
  const mode = options.mode === 'follow' ? 'follow'
    : options.mode === 'anchor' ? 'anchor' : 'regroup';
  const wilds = Array.isArray(options.wilds) ? options.wilds : [];
  const maxAhead = Number.isInteger(options.maxAhead) && options.maxAhead >= 1 ? options.maxAhead : 3;
  const releaseDist = Number.isFinite(options.releaseDist) ? options.releaseDist : 3;
  const range = Number.isFinite(options.range) ? options.range : distance(anchorPos, petPos);
  const isWalkable = pos => {
    if (!map || typeof map.tile !== 'function') return true;
    const tile = map.tile(pos);
    return Boolean(tile && tile.walkable === true && tile.notPathable !== true && tile.blocked !== true);
  };
  const inViewport = pos => Math.abs(pos.x - anchorPos.x) <= 7 && Math.abs(pos.y - anchorPos.y) <= 5;
  const isWild = pos => wilds.some(w => w?.pos && w.pos.z === pos.z && w.pos.x === pos.x && w.pos.y === pos.y
    && w.healthPercent !== 0);
  const freeNeighbors = pos => {
    let count = 0;
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        if (dx === 0 && dy === 0) continue;
        const n = { x: pos.x + dx, y: pos.y + dy, z: pos.z };
        if (n.x === anchorPos.x && n.y === anchorPos.y) continue;
        if (isWalkable(n)) count += 1;
      }
    }
    return count;
  };
  const maxRing = Math.max(1, Math.min(2, Math.floor(releaseDist)));
  const pickRegroupTile = (chosenMode = 'regroup') => {
    let best = null;
    for (let dx = -maxRing; dx <= maxRing; dx += 1) {
      for (let dy = -maxRing; dy <= maxRing; dy += 1) {
        if (dx === 0 && dy === 0) continue;
        const cand = { x: anchorPos.x + dx, y: anchorPos.y + dy, z: anchorPos.z };
        if (cand.x === petPos.x && cand.y === petPos.y && cand.z === petPos.z) continue;
        if (!inViewport(cand) || !isWalkable(cand) || isWild(cand)) continue;
        const anchorDist = Math.max(Math.abs(dx), Math.abs(dy));
        const petSq = (cand.x - petPos.x) ** 2 + (cand.y - petPos.y) ** 2;
        const free = freeNeighbors(cand);
        const manhattan = Math.abs(dx) + Math.abs(dy);
        if (!best
            || petSq < best.petSq
            || (petSq === best.petSq && free > best.free)
            || (petSq === best.petSq && free === best.free && anchorDist < best.anchorDist)
            || (petSq === best.petSq && free === best.free && anchorDist === best.anchorDist && manhattan < best.manhattan)) {
          best = { pos: cand, dx, dy, anchorDist, petSq, free, manhattan };
        }
      }
    }
    return best ? { pos: best.pos, dx: best.dx, dy: best.dy, mode: chosenMode } : null;
  };

  if (mode === 'regroup') return pickRegroupTile('regroup');
  if (mode === 'anchor') {
    /* FRENTE 2 — ANCORA NO CENTROIDE DO CLUSTER.
     * O cluster ja' esta' formado/adiantado durante a lure; em vez de empurrar o
     * summon para ALEM do grupo (`follow` projeta o corredor), ancora no tile
     * ABERTO (OTMM, 3x3/5x5 longe de parede) mais proximo do centroide, que
     * ainda deixe a maior parte dos mobs no raio de AoE. Sem centroide valido
     * cai no regroup. `anchorPos` aqui e' o centroide desejado. */
    const aoeRadius = Number.isInteger(options.aoeRadius) && options.aoeRadius >= 1 ? options.aoeRadius : 2;
    const center = isPosition(options.centroid) ? options.centroid : anchorPos;
    const ring = Math.max(1, Math.min(2, Math.floor(Number.isFinite(releaseDist) ? releaseDist : 2)));
    let best = null;
    for (let dx = -ring; dx <= ring; dx += 1) {
      for (let dy = -ring; dy <= ring; dy += 1) {
        const cand = { x: petPos.x + dx, y: petPos.y + dy, z: petPos.z };
        if (cand.x === anchorPos.x && cand.y === anchorPos.y) continue;
        if (!inViewport(cand) || !isWalkable(cand) || isWild(cand)) continue;
        const free = freeNeighbors(cand);
        const centroidDist = distance(cand, center);
        const inAoe = wilds.reduce((sum, w) => sum
          + (w?.pos && w.healthPercent !== 0 && distance(cand, w.pos) <= aoeRadius ? 1 : 0), 0);
        if (!best
            || free > best.free
            || (free === best.free && inAoe > best.inAoe)
            || (free === best.free && inAoe === best.inAoe && centroidDist < best.centroidDist)
            || (free === best.free && inAoe === best.inAoe && centroidDist === best.centroidDist
              && distance(cand, petPos) < best.petDist)) {
          best = { pos: cand, dx: cand.x - anchorPos.x, dy: cand.y - anchorPos.y, free, inAoe, centroidDist,
            petDist: distance(cand, petPos) };
        }
      }
    }
    return best ? { pos: best.pos, dx: best.dx, dy: best.dy, mode: 'anchor' } : pickRegroupTile('anchor');
  }

  const corridorAhead = Array.isArray(options.corridorAhead) ? options.corridorAhead : [];
  const ahead = corridorAhead.filter(p => isPosition(p) && p.z === anchorPos.z
    && distance(anchorPos, p) >= 1 && distance(anchorPos, p) <= maxAhead
    && inViewport(p) && isWalkable(p) && !isWild(p));

  if (!options.repeated && range > releaseDist) {
    const stepOne = ahead.find(p => distance(anchorPos, p) === 1 && distance(petPos, p) < range);
    if (stepOne) {
      return { pos: { ...stepOne }, dx: stepOne.x - anchorPos.x, dy: stepOne.y - anchorPos.y, mode: 'follow' };
    }
    if (ahead.length) {
      const lead = ahead[0];
      return { pos: { ...lead }, dx: lead.x - anchorPos.x, dy: lead.y - anchorPos.y, mode: 'follow' };
    }
    return pickRegroupTile('follow');
  }

  if (ahead.length) {
    let chosen = ahead[ahead.length - 1];
    if (map && typeof map.tile === 'function' && freeNeighbors(chosen) < 8) {
      const seenKeys = new Set([`${chosen.x},${chosen.y}`]);
      const alts = [...ahead.slice(0, -1)];
      for (let dx = -1; dx <= 1; dx += 1) {
        for (let dy = -1; dy <= 1; dy += 1) {
          if (dx === 0 && dy === 0) continue;
          alts.push({ x: chosen.x + dx, y: chosen.y + dy, z: chosen.z });
        }
      }
      let bestAlt = null;
      const baseFree = freeNeighbors(chosen);
      for (const cand of alts) {
        if (!isPosition(cand) || cand.z !== anchorPos.z) continue;
        const key = `${cand.x},${cand.y}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        if (!inViewport(cand) || !isWalkable(cand) || isWild(cand)) continue;
        const anchorDist = distance(anchorPos, cand);
        if (anchorDist < 2 || anchorDist > maxAhead) continue;
        const free = freeNeighbors(cand);
        if (free <= baseFree) continue;
        const alt = {
          pos: { ...cand },
          free,
          shiftDist: distance(cand, chosen),
          anchorDist,
          petSq: (cand.x - petPos.x) ** 2 + (cand.y - petPos.y) ** 2,
        };
        if (!bestAlt
            || alt.free > bestAlt.free
            || (alt.free === bestAlt.free && alt.shiftDist < bestAlt.shiftDist)
            || (alt.free === bestAlt.free && alt.shiftDist === bestAlt.shiftDist && alt.anchorDist > bestAlt.anchorDist)
            || (alt.free === bestAlt.free && alt.shiftDist === bestAlt.shiftDist && alt.anchorDist === bestAlt.anchorDist && alt.petSq < bestAlt.petSq)) {
          bestAlt = alt;
        }
      }
      if (bestAlt) chosen = bestAlt.pos;
    }
    if (!options.repeated && distance(petPos, chosen) === 0) return null;
    return { pos: { ...chosen }, dx: chosen.x - anchorPos.x, dy: chosen.y - anchorPos.y, mode: 'follow' };
  }
  if (range >= 2) return pickRegroupTile('follow');
  return null;
}

module.exports = { createLureEngine, normalizeLuring, pickLureOrderTile, HOLD_TIMEOUT_MS, RELEASE_MS };
