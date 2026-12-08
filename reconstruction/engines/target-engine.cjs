'use strict';

const { ignoredNames, normalizeName, isIgnored, parseSequence, Cooldown } = require('./shared.cjs');
const TargetEngine = require('../../target-engine.cjs');

const { DEFAULT_GLOBAL_COOLDOWN_MS } = TargetEngine;
const ATTACK_RETRY_MS = 300;
const ATTACK_EFFECT_WINDOW_MS = 2000;
const TARGET_RETRY_DELAY_MS = 4000;
const MAX_UNCONFIRMED_ATTACKS = 3;
const SKILL_RETRY_MS = 300;
/* PokeStop: manda o Pokemon ficar parado na box para os monstros chegarem.
 *
 * MEDIDO no Shiba (`native/pka_tap_572.jsonl`, 351,8 MB):
 *   - ordem real: Best Tile -> Aguardando PokeStop -> Perfect lure -> AutoCombo
 *   - `PokeStop sem confirmacao apos quatro tentativas` x336.531
 *   - fase `Aguardando confirmacao de PokeStop` dura 1.375 ms de mediana
 *
 * Ele tenta 4x e SEGUE o fluxo mesmo sem confirmacao — nao trava a hunt por
 * causa do pokestop. `combo.usePokeStop === true` na config real.
 *
 * ENVIO: PLUG-AND-PLAY. `combo.pokestopHotkey` e' OPCIONAL e vazio por padrao.
 *   - VAZIO (padrao): manda `!pokestop` via `talk` ATOMICO (Enter -> WM_CHAR
 *     em rajada -> Enter, sem sleep por caractere) e o `walker_input.py`
 *     reafirma a seta do HeldArrow logo depois, para o Walker nao micro-parar.
 *   - PREENCHIDO: manda a tecla da action bar via `hotkey` (mesmo canal do
 *     Medicine), sem abrir chat.
 * Qualquer valor invalido (contem `!`, longo demais) cai no caminho de talk. */
const POKESTOP_TEXT = '!pokestop';
/* Hotkey: 1 tentativa limpa por luta. MEDIDO em modo chain
 * (`walker-live-monitor-2026-12-06T22-32-26.jsonl`): a hotkey da action bar
 * (ex.: "p") NAO devolve confirmacao de condicao ao bot, entao as 4 tentativas
 * do contrato antigo do Shiba (`PokeStop sem confirmacao apos quatro
 * tentativas`) apenas reenviavam a mesma tecla a cada ~400 ms e DESPERDICAVAM
 * 0,8–1,2 s por luta (48 seqs com 4x, 17 com 5–6x). A tecla e' fire-and-forget:
 * 1 disparo e segue o fluxo. Talk (chat): idem, 1x limpo por entrada (4x em
 * 1,2 s geraria flood/mute). */
const POKESTOP_ATTEMPTS = 1;
const POKESTOP_TALK_ATTEMPTS = 1;
const POKESTOP_RETRY_MS = 400;

function pokestopAttempts(combo) {
  return resolvePokestopHotkey(combo) ? POKESTOP_ATTEMPTS : POKESTOP_TALK_ATTEMPTS;
}

/* Resolve a hotkey OPCIONAL de PokeStop. Vazio/invalido => null (o chamador
 * cai no `talk '!pokestop'`). Preenchido e plausivel => a tecla. */
function resolvePokestopHotkey(combo) {
  const raw = combo && typeof combo.pokestopHotkey === 'string' ? combo.pokestopHotkey.trim() : '';
  if (!raw || raw.includes('!') || raw.length > 32) return null;
  return raw;
}

function nativeComboWaitMs(combo, hoenn) {
  const fallback = hoenn?.comboFallbackMs;
  return Math.max(Number(combo?.stepDelay) || 0,
    Number.isFinite(fallback) && fallback > 0 ? fallback : 3000);
}

/* TRAVA DE RESOLUCAO DE SKILL (skill lock / cast window).
 *
 * Skills de dois tempos como "Dig" entram no chao e so' aplicam o dano alguns
 * segundos depois. O combo termina no ENVIO da ultima skill; o Revive dispara
 * `autoRevive.interval` ms depois e CANCELA o segundo tempo do Dig (dano
 * perdido). Aqui resolvemos, para a skill recem-disparada, quantos ms o combo
 * ainda precisa de silencio antes de liberar o Revive/troca.
 *
 * `combo.skillLockMoves`: lista de slots (ex.: "m5") ou nomes de skill ("dig")
 * separados por virgula/espaco. `combo.skillLockMs`: janela de resolucao
 * (padrao DEFAULT_SKILL_LOCK_MS). Sem skill na lista / desligado -> 0 (combo
 * mantem a velocidade atual, sem atraso extra). */
const DEFAULT_SKILL_LOCK_MS = 3000;
function parseSkillLockMoves(raw) {
  if (typeof raw !== 'string') return [];
  return raw.split(/[,;\s]+/u).map(v => v.trim().toLowerCase()).filter(Boolean);
}
function resolveSkillLockMs(combo, parameter) {
  if (!combo || typeof parameter !== 'string') return 0;
  const moves = parseSkillLockMoves(combo.skillLockMoves);
  if (!moves.length) return 0;
  const wanted = parameter.trim().toLowerCase();
  /* `!autocombo` no modo frame tambem e' combo NATIVO (o jogo executa a
   * sequencia): nao ha' slot para casar, entao arma a trava inteira. */
  if (wanted === '!autocombo') return nativeComboLockMs(combo);
  if (!wanted || !moves.includes(wanted)) return 0;
  const ms = Number(combo.skillLockMs);
  return Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_SKILL_LOCK_MS;
}
/* No combo NATIVO o bot manda um unico `hotkey`/`combo '!autocombo'` e o JOGO
 * executa a sequencia — nao ha' parametro de slot (`m5`) para casar. Se o
 * usuario configurou alguma skill na lista, presume-se que o combo nativo a
 * contem; entao armamos a trava inteira no disparo para nao cortar o Dig pelo
 * Revive (o gancho do ramo `talk` sozinho nao cobria o modo nativo). */
function nativeComboLockMs(combo) {
  const moves = parseSkillLockMoves(combo?.skillLockMoves);
  if (!moves.length) return 0;
  const ms = Number(combo.skillLockMs);
  return Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_SKILL_LOCK_MS;
}

function rosterUuid(telemetry, name) {
  const slot = Number(telemetry.activeSlot);
  const roster = Array.isArray(telemetry.roster) ? telemetry.roster : [];
  if (Number.isInteger(slot) && slot >= 1 && slot <= roster.length) {
    const entry = roster.find(item => item.slot === slot);
    if (entry && typeof entry.uuid === 'string' && entry.uuid) return entry.uuid;
  }
  if (name) {
    const wanted = normalizeName(name);
    const matches = roster.filter(item => normalizeName(item.name) === wanted);
    if (matches.length === 1 && typeof matches[0].uuid === 'string' && matches[0].uuid) return matches[0].uuid;
  }
  return undefined;
}

function isShiny(creature) {
  if (!creature || typeof creature !== 'object') return false;
  if (creature.shinyIcon === 1) return true;
  if (Number.isInteger(creature.lookType) && Number.isInteger(creature.shinyLookType) && creature.shinyLookType !== creature.normalLookType) {
    return creature.lookType === creature.shinyLookType;
  }
  if (typeof creature.name === 'string' && /^\s*shiny\b/iu.test(creature.name)) return true;
  return false;
}

function effectiveFinishThreshold(combo) {
  if (!combo || typeof combo !== 'object') return { count: 0, ignoreShiny: false, active: false };
  if (combo.leaveShinyEnabled === true) {
    const raw = Number(combo.leaveShinyCount ?? combo.finishRemainingCount ?? 2);
    const count = Number.isInteger(raw) && raw > 0 ? raw : 0;
    return { count, ignoreShiny: true, active: count > 0 };
  }
  if (combo.leaveShinyEnabled === false) {
    return { count: 0, ignoreShiny: false, active: false };
  }
  const legacy = Number(combo.finishRemainingCount ?? 0);
  const count = Number.isInteger(legacy) && legacy > 0 ? legacy : 0;
  return { count, ignoreShiny: combo.finishIgnoreShiny === true, active: count > 0 };
}

function findMatchingRule(name, rules) {
  if (!Array.isArray(rules) || !rules.length) return null;
  const cleanName = typeof name === 'string' ? name.trim().toLowerCase() : '';
  for (const rule of rules) {
    if (!rule || typeof rule !== 'object') continue;
    const pattern = (rule.name || '*').trim().toLowerCase();
    if (pattern === '*') return rule;
    if (!cleanName) continue;
    if (pattern === cleanName) return rule;
    if (pattern.startsWith('*') && cleanName.endsWith(pattern.slice(1))) return rule;
    if (pattern.endsWith('*') && cleanName.startsWith(pattern.slice(0, -1))) return rule;
  }
  return null;
}

function chebyshev(a, b) {
  if (!a || !b || !Number.isFinite(a.x) || !Number.isFinite(a.y)
      || !Number.isFinite(b.x) || !Number.isFinite(b.y)) return Infinity;
  return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
}

// O Min Count e o alcance da regra contam a partir do Pokemon (summon) quando a
// posicao dele e conhecida; sem ela, cai para o treinador.
function referencePoint(telemetry, player) {
  const pet = telemetry?.ownPokemon?.pos;
  return pet && Number.isFinite(pet.x) && Number.isFinite(pet.y) ? pet : player;
}

function ruleRange(rule, fallback) {
  return Number.isFinite(rule?.range) && rule.range > 0 ? rule.range : fallback;
}

// Aceita tanto a forma do schema ({name, range, minCount}) quanto a forma
// abreviada usada pelo motor puro (['*']).
function matchingRules(monsters, fallbackRange) {
  const list = Array.isArray(monsters) && monsters.length ? monsters : ['*'];
  return list.map((entry, index) => {
    if (typeof entry === 'string') {
      return { name: entry, priority: index, range: fallbackRange, minCount: 1 };
    }
    if (!entry || typeof entry !== 'object') return null;
    return {
      name: typeof entry.name === 'string' && entry.name.trim() ? entry.name : '*',
      priority: Number.isFinite(entry.priority) ? entry.priority : index,
      range: ruleRange(entry, fallbackRange),
      minCount: Number.isInteger(entry.minCount) && entry.minCount > 0 ? entry.minCount : 1,
    };
  }).filter(Boolean);
}

function satisfiedQuota(pool, rules) {
  const countByRule = new Map();
  for (const creature of pool) {
    const rule = findMatchingRule(creature.name, rules);
    if (rule) {
      const current = countByRule.get(rule) || 0;
      countByRule.set(rule, current + 1);
    }
  }

  for (const [rule, count] of countByRule.entries()) {
    const required = Number.isInteger(rule.minCount) && rule.minCount > 0 ? rule.minCount : 1;
    if (count >= required) return required;
  }

  return null;
}

function tileWalkable(map, pos) {
  if (!map || typeof map.tile !== 'function') return false;
  const tile = map.tile(pos);
  return Boolean(tile && tile.walkable === true && tile.notPathable !== true && tile.blocked !== true);
}

function countFreeSurrounding(map, center, playerPos) {
  if (!center || !Number.isFinite(center.x) || !Number.isFinite(center.y) || !Number.isInteger(center.z)) return 0;
  let free = 0;
  for (let dx = -1; dx <= 1; dx += 1) {
    for (let dy = -1; dy <= 1; dy += 1) {
      if (dx === 0 && dy === 0) continue;
      const neighbor = { x: center.x + dx, y: center.y + dy, z: center.z };
      if (!tileWalkable(map, neighbor)) continue;
      if (playerPos && neighbor.x === playerPos.x && neighbor.y === playerPos.y && neighbor.z === playerPos.z) continue;
      free += 1;
    }
  }
  return free;
}

/** Counts walkable terrain tiles on the 16-tile Chebyshev-2 ring around center. */
function countOuterFree(map, center) {
  if (!center || !Number.isFinite(center.x) || !Number.isFinite(center.y) || !Number.isInteger(center.z)) return 0;
  let free = 0;
  for (let dx = -2; dx <= 2; dx += 1) {
    for (let dy = -2; dy <= 2; dy += 1) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) !== 2) continue;
      if (tileWalkable(map, { x: center.x + dx, y: center.y + dy, z: center.z })) free += 1;
    }
  }
  return free;
}

/* ============================================================================
 * FRENTE 2 — AGRUPAMENTO INTELIGENTE (Cluster AoE + Convergencia Ativa).
 *
 * Em vez de contar todos os selvagens da TELA (contagem bruta) ou so' os que
 * orbitam o summon, escolhe o SUBCONJUNTO DENSO: o mob cujo raio de AoE contem
 * mais selvagens (alvos prioritarios pesam 2x). Mobs a mais de
 * `aoeRadius + CLUSTER_STRAGGLER_MARGIN` SQM do nucleo sao DESGARRADOS e
 * ignorados para fechar a box — um bicho preso atras de parede/bobina nunca
 * congela o combate nem puxa o centroide.
 *
 * `clusterTarget` e' CONTAGEM DE MOBS, nunca SQM:
 *   minCount <= 3 ? minCount : ceil(minCount * 0.75).
 *
 * A convergencia e' ativa e limitada pela fisica (<= 2200 ms, sempre < 5000):
 *   convergenceWaitMs = clamp((d - aoeRadius) * 450, 0, 2200)
 * onde `d` e' a distancia (Chebyshev) do mob mais distante do conjunto ate' o
 * centroide/ancora. Nao exige "2 amostras estaveis".
 * ==========================================================================*/
const CLUSTER_STRAGGLER_MARGIN = 2;
const CLUSTER_CONVERGENCE_MS_PER_SQM = 450;
const CLUSTER_CONVERGENCE_MAX_MS = 2200;

/** Contagem-alvo do cluster (mobs), nunca limitada pelo raio em SQM. */
function clusterTargetFor(minCount) {
  const base = Number.isInteger(minCount) && minCount > 0 ? minCount : 1;
  return base <= 3 ? base : Math.ceil(base * 0.75);
}

/** Espera ativa limitada pela fisica para os mobs convergirem (<= 2200 ms). */
function clusterConvergenceWaitMs(maxDist, aoeRadius) {
  const radius = Number.isInteger(aoeRadius) && aoeRadius >= 1 ? aoeRadius : 2;
  if (!Number.isFinite(maxDist)) return CLUSTER_CONVERGENCE_MAX_MS;
  const excess = Math.max(0, maxDist - radius);
  return Math.min(CLUSTER_CONVERGENCE_MAX_MS, Math.round(excess * CLUSTER_CONVERGENCE_MS_PER_SQM));
}

/** IDs dos selvagens que casam com a regra de MAIOR prioridade (menor indice). */
function highestPriorityIds(pool, rules) {
  const ids = new Set();
  if (!Array.isArray(rules) || !rules.length || !Array.isArray(pool)) return ids;
  /* So' marca prioridade quando ha' DIFERENCA REAL de prioridade entre regras
   * configuradas. Com uma unica regra (ex.: so' `*`/Magnetons) toda a tela
   * seria "prioritaria" e furaria o minCount indevidamente. */
  const priorities = new Set();
  for (const rule of rules) {
    if (rule && Number.isFinite(rule.priority)) priorities.add(rule.priority);
  }
  if (priorities.size < 2) return ids;
  let best = Infinity;
  for (const rule of rules) {
    if (rule && Number.isFinite(rule.priority) && rule.priority < best) best = rule.priority;
  }
  if (!Number.isFinite(best)) return ids;
  for (const mob of pool) {
    const rule = findMatchingRule(mob?.name, rules);
    if (rule && rule.priority === best && Number.isInteger(mob.id)) ids.add(mob.id);
  }
  return ids;
}

/**
 * Seleciona o cluster denso dentro do raio de AoE.
 * @returns {null|{core,centroid,inAoE,withinMargin,priorityInAoE,maxDist,radius}}
 */
function selectCluster(wilds, aoeRadius, options = {}) {
  const radius = Number.isInteger(aoeRadius) && aoeRadius >= 1 ? aoeRadius : 2;
  const priorityIds = options.priorityIds instanceof Set ? options.priorityIds : null;
  const valid = (Array.isArray(wilds) ? wilds : []).filter(m => m && m.pos
    && Number.isFinite(m.pos.x) && Number.isFinite(m.pos.y) && m.healthPercent !== 0);
  if (!valid.length) return null;
  const weight = m => (priorityIds && priorityIds.has(m.id) ? 2 : 1);
  /* Nucleo: posicao que maximiza a soma PONDERADA de mobs no raio de AoE.
   * Desempate por mais mobs (bruto) e depois pela menor soma de distancias. */
  let core = null;
  for (const m of valid) {
    let score = 0;
    let count = 0;
    let spread = 0;
    for (const o of valid) {
      const d = chebyshev(m.pos, o.pos);
      if (d <= radius) { score += weight(o); count += 1; spread += d; }
    }
    if (!core || score > core.score
        || (score === core.score && count > core.count)
        || (score === core.score && count === core.count && spread < core.spread)) {
      core = { pos: m.pos, score, count, spread };
    }
  }
  if (!core) return null;
  /* Conjunto candidato: mobs ate' `radius + margem` do nucleo (inclui os que
   * ainda estao chegando). Desgarrados (mais longe) ficam de fora. */
  const withinMargin = valid.filter(m => chebyshev(core.pos, m.pos) <= radius + CLUSTER_STRAGGLER_MARGIN);
  const sealed = valid.filter(m => chebyshev(core.pos, m.pos) <= radius);
  if (!sealed.length) return null;
  const centroid = {
    x: Math.round(sealed.reduce((s, m) => s + m.pos.x, 0) / sealed.length),
    y: Math.round(sealed.reduce((s, m) => s + m.pos.y, 0) / sealed.length),
    z: sealed[0].pos.z,
  };
  const inAoE = valid.filter(m => chebyshev(centroid, m.pos) <= radius);
  const priorityInAoE = priorityIds ? inAoE.filter(m => priorityIds.has(m.id)).length : 0;
  const maxDist = withinMargin.reduce((max, m) => Math.max(max, chebyshev(centroid, m.pos)), 0);
  return { core, centroid, inAoE, withinMargin, priorityInAoE, maxDist, radius };
}

/**
 * Contagem REAL de selvagens no AoE ao redor de uma posicao OBSERVADA (o summon
 * de verdade), nao do centroide usado para planejar/ancorar. E' esta contagem
 * que libera o combo: usar o centroide aqui permitia combar com mobs a 5-6 SQM
 * do summon (o "bug inverso"). `center` pode ser null -> 0.
 */
function aoeCountAt(center, wilds, aoeRadius) {
  const radius = Number.isInteger(aoeRadius) && aoeRadius >= 1 ? aoeRadius : 2;
  if (!center || !Number.isFinite(center.x) || !Number.isFinite(center.y)) return 0;
  return (Array.isArray(wilds) ? wilds : []).reduce((sum, m) => sum
    + (m?.pos && Number.isFinite(m.pos.x) && Number.isFinite(m.pos.y)
      && (m.healthPercent === undefined || m.healthPercent !== 0)
      && chebyshev(center, m.pos) <= radius ? 1 : 0), 0);
}

/** Bounded 8-directional BFS measuring shortest step distance without diagonal corner-cutting. */
function reachableBestTileSteps(map, start, maxSteps, playerPos, blockedSet = null) {
  const visited = new Map();
  visited.set(`${start.x},${start.y}`, 0);
  const queue = [start];
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head];
    const step = visited.get(`${cur.x},${cur.y}`);
    if (step >= maxSteps) continue;
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        if (dx === 0 && dy === 0) continue;
        const next = { x: cur.x + dx, y: cur.y + dy, z: start.z };
        const key = `${next.x},${next.y}`;
        if (visited.has(key) || !tileWalkable(map, next)) continue;
        if (playerPos && next.x === playerPos.x && next.y === playerPos.y && next.z === playerPos.z) continue;
        if (blockedSet && blockedSet.has(key)) continue;
        if (dx !== 0 && dy !== 0) {
          if (!tileWalkable(map, { x: cur.x + dx, y: cur.y, z: start.z })
              || !tileWalkable(map, { x: cur.x, y: cur.y + dy, z: start.z })) continue;
        }
        visited.set(key, step + 1);
        if (step + 1 < maxSteps) queue.push(next);
      }
    }
  }
  return visited;
}

/* Raio (Chebyshev) usado para contar a cobertura AoE de um tile: quantos
 * selvagens do pool ficam a <= 2 SQM do centro. E' a mesma nocao de "box" do
 * Perfect lure, mas so' como criterio de pontuacao do Best Tile. */
const BEST_TILE_AOE_RADIUS = 2;
/* Faixa de folga: um tile cujo anel 5x5 tem >= 12 tiles livres e' "arena
 * aberta"; abaixo disso e' corredor/borda. A comparacao e' por FAIXA, nao por
 * contagem exata, para nao trocar de destino por 1 tile de diferenca (evita
 * ordens de move repetidas). */
const BEST_TILE_OPEN_RING = 12;
const clearanceBand = outerFree => (Number.isFinite(outerFree) && outerFree >= BEST_TILE_OPEN_RING ? 1 : 0);

/* A mesma margem vale para escolher um destino e substituir uma ordem pendente.
 * Distancias e a folga fina so' desempatam quando a qualidade e' igual. */
function compareBestTileQuality(cand, best) {
  return cand.free - best.free
    || Number(cand.pathClear) - Number(best.pathClear)
    || cand.clearanceBand - best.clearanceBand
    || cand.aoeCount - best.aoeCount;
}

function isBetterBestTile(cand, best) {
  const quality = compareBestTileQuality(cand, best);
  if (quality !== 0) return quality > 0;
  if (cand.bfsSteps !== best.bfsSteps) return cand.bfsSteps < best.bfsSteps;
  if (cand.outerFree !== best.outerFree) return cand.outerFree > best.outerFree;
  if (cand.petSqDist !== best.petSqDist) return cand.petSqDist < best.petSqDist;
  if (cand.monsterDistSum !== best.monsterDistSum) return cand.monsterDistSum < best.monsterDistSum;
  return cand.trainerDist < best.trainerDist;
}

/* Monta a pontuacao de um tile em `cand`. `bfsSteps` e' o custo de passos desde
 * a posicao do pet (pathClear = caminho sem monstros). */
function bestTileCandidate(map, cand, dx, dy, pool, playerPos, pathClear, bfsSteps) {
  const free = countFreeSurrounding(map, cand, playerPos);
  const outerFree = countOuterFree(map, cand);
  return {
    pos: cand,
    free,
    pathClear: pathClear === true,
    clearanceBand: clearanceBand(outerFree),
    bfsSteps,
    aoeCount: pool.reduce((sum, m) => sum + (chebyshev(cand, m.pos) <= BEST_TILE_AOE_RADIUS ? 1 : 0), 0),
    outerFree,
    petSqDist: dx * dx + dy * dy,
    monsterDistSum: pool.reduce((sum, m) => sum + chebyshev(cand, m.pos), 0),
    trainerDist: playerPos ? chebyshev(playerPos, cand) : 0,
  };
}

/**
 * @param {object} [options]
 * @param {{x:number,y:number,z:number}|null} [options.previous] destino ja'
 *   ordenado no ciclo anterior. Serve para histerese: se o novo calculo nao
 *   trouxer ganho relevante, mantem o anterior e evita nova ordem.
 */
function findBestTile(map, ownPos, playerPos, pool = [], range = 4, options = {}) {
  if (!map || typeof map.tile !== 'function'
      || !ownPos || !Number.isFinite(ownPos.x) || !Number.isFinite(ownPos.y) || !Number.isInteger(ownPos.z)) {
    return null;
  }
  const searchRange = Math.max(1, Math.min(6, Number.isInteger(range) ? range : 4));
  const occupants = options?.occupants ?? pool;
  const livingOnFloor = m => m?.pos?.z === ownPos.z && m.healthPercent !== 0
    && Number.isFinite(m.pos.x) && Number.isFinite(m.pos.y);
  const targets = Array.isArray(pool) ? pool.filter(livingOnFloor) : [];
  const occupied = new Set();
  if (Array.isArray(occupants)) {
    for (const m of occupants) {
      if (livingOnFloor(m)) occupied.add(`${m.pos.x},${m.pos.y}`);
    }
  }
  const terrainSteps = reachableBestTileSteps(map, ownPos, searchRange, playerPos, null);
  const clearSteps = occupied.size ? reachableBestTileSteps(map, ownPos, searchRange, playerPos, occupied) : terrainSteps;
  /* A posicao ATUAL entra na disputa como candidata (bfsSteps 0, caminho
   * trivialmente limpo). Antes, um pet num tile 8/8 ENCOSTADO em parede/bobina
   * era declarado `alreadyOptimal` e nunca se procurava um tile mais aberto no
   * alcance — era o "Best Tile junto da parede". Com a posicao atual pontuando
   * como as demais, so' sai do lugar quando um candidato ganha em vizinhos
   * livres / caminho limpo / folga (5x5) / AoE; empate mantem o mais perto
   * (bfsSteps 0 vence), entao nao ha' ida-e-volta. */
  const current = bestTileCandidate(map, { ...ownPos }, 0, 0, targets, playerPos, true, 0);
  const previous = options?.previous;
  let best = current;
  let pending = null;
  for (let dx = -searchRange; dx <= searchRange; dx += 1) {
    for (let dy = -searchRange; dy <= searchRange; dy += 1) {
      if (dx === 0 && dy === 0) continue;
      const cand = { x: ownPos.x + dx, y: ownPos.y + dy, z: ownPos.z };
      const key = `${cand.x},${cand.y}`;
      if (!terrainSteps.has(key) || !tileWalkable(map, cand)) continue;
      if (playerPos && cand.x === playerPos.x && cand.y === playerPos.y && cand.z === playerPos.z) continue;
      if (playerPos && (Math.abs(cand.x - playerPos.x) > 7 || Math.abs(cand.y - playerPos.y) > 5)) continue;
      if (occupied.has(key)) continue;
      const pathClear = clearSteps.has(key);
      const bfsSteps = pathClear ? clearSteps.get(key) : terrainSteps.get(key);
      const candidate = bestTileCandidate(map, cand, dx, dy, targets, playerPos, pathClear, bfsSteps);
      if (previous?.z === cand.z && chebyshev(previous, cand) === 0) pending = candidate;
      if (isBetterBestTile(candidate, best)) best = candidate;
    }
  }
  /* Histerese: mantem o destino do ciclo anterior se o novo nao trouxer ganho
   * relevante. O anterior precisa continuar alcancavel e no mesmo andar. */
  if (best !== current && pending && compareBestTileQuality(best, pending) <= 0) best = pending;
  return {
    pos: best.pos,
    free: best.free,
    currentFree: current.free,
    outerFree: best.outerFree,
    clearanceBand: best.clearanceBand,
    aoeCount: best.aoeCount,
    bfsSteps: best.bfsSteps,
    pathClear: best.pathClear,
    alreadyOptimal: best === current,
  };
}

function createTargetEngine(config, options = {}) {
  const target = config?.target || {};
  const hoenn = config?.hoenn || {};
  const combo = target.combo || {};
  const comboEnabled = combo.enabled === true;
  const ignored = new Set([...ignoredNames(target.ignoredCreaturesText), ...ignoredNames(hoenn.ignoredCreaturesText)]);
  const ignoredByName = new Map();
  function shouldIgnore(name) {
    if (!ignored.size || !name) return false;
    if (ignoredByName.has(name)) return ignoredByName.get(name);
    const matches = isIgnored(name, ignored);
    if (ignoredByName.size >= 256) ignoredByName.clear();
    ignoredByName.set(name, matches);
    return matches;
  }
  const minWilds = Number.isInteger(hoenn.minWildsToEngage) ? hoenn.minWildsToEngage : 0;
  const perfectLure = hoenn.perfectLure === true && hoenn.forceBox !== true;
  const perfectingLureEnabled = combo.perfectingLureEnabled === true || perfectLure;
  const bestTileEnabled = combo.bestTileEnabled === true || hoenn.bestTile === true;
  const comboSafety = Number(combo.perfectingLureHpPercent ?? NaN);
  const hoennSafety = Number(hoenn.perfectLureMinHp ?? NaN);
  const primarySafety = perfectLure ? hoennSafety : comboSafety;
  const fallbackSafety = perfectLure ? comboSafety : hoennSafety;
  const safetyHp = Number.isFinite(primarySafety) ? primarySafety
    : Number.isFinite(fallbackSafety) ? fallbackSafety : 30;
  const state = {
    targetId: null, attackAt: new Cooldown(), attackDispatched: false, targetSince: null,
    attackObservation: null, deferredTargets: new Map(), attackDeadlines: new Map(), attemptsByTarget: new Map(),
    comboIndex: 0, comboAt: new Cooldown(), comboCompletedAt: null,
    medicineAt: new Cooldown(), medicinePrepared: false, finishing: null,
    pokeStopTries: 0, pokeStopAt: new Cooldown(), comboPokemonName: null, lastSkillCommand: null, rotationKeys: new Set(),
    bestTileSince: null, bestTileDone: false, bestTileTries: 0, bestTileAt: new Cooldown(),
    bestTileStationarySeq: null, bestTileOrigin: null, bestTileTarget: null, bestTileOrderedSeq: null, bestTileTimedOutSeq: null, perfectLureSince: null, survivorRepeat: false,
    healAt: new Cooldown(), lureAt: new Cooldown(), blocked: new Set(),
    /* Fim da janela de resolucao de skill de dois tempos (Dig). 0 = nenhuma. */
    skillLockUntil: 0,
  };
  let tickNow = 0;
  let engine = new TargetEngine({}, { now: () => tickNow });

  function perfectHpEmergency(telemetry) {
    const hp = telemetry.ownPokemon?.healthPercent;
    return comboEnabled && perfectingLureEnabled && safetyHp > 0
      && Number.isFinite(hp) && hp > 0 && hp <= safetyHp;
  }

  function engineConfig() {
    const gcd = target.globalCooldownMs;
    const rows = Array.isArray(target.monsters) ? target.monsters.filter(row => row && typeof row === 'object') : [];
    return {
      ...target,
      maxDistance: target.maxDistance ?? (rows.length ? Math.max(...rows.map(row => Number.isFinite(row.range) ? row.range : 8)) : 8),
      priorityMode: target.priorityMode ?? (rows.length ? 'highestPriorityList' : 'nearest'),
      /* `monsters: []` (modulo target ATIVO) = atacar qualquer selvagem
       * (curinga `*`), contrato legado. O "target desligado" NAO usa lista
       * vazia: `frameConfigFor` tambem remove `target` de `modulos`, e
       * `combateAtivo` (via modulos) e' quem impede o combate. */
      monsters: Array.isArray(target.monsters) && target.monsters.length === 0 ? ['*'] : target.monsters,
      globalCooldownMs: gcd === undefined ? DEFAULT_GLOBAL_COOLDOWN_MS
        : Number.isFinite(gcd) && gcd >= 0 ? Math.max(DEFAULT_GLOBAL_COOLDOWN_MS, gcd) : gcd,
      skills: Array.isArray(target.skills) ? target.skills.filter(skill => skill
        && typeof skill.key === 'string' && /^f(?:[1-9]|1[0-2])$/iu.test(skill.key.trim())) : [],
    };
  }

  function wilds(telemetry, includeIgnored = false) {
    const ownId = telemetry?.ownPokemon?.id;
    return (Array.isArray(telemetry?.creatures) ? telemetry.creatures : [])
      .filter(creature => creature && (creature.canAttack === true
        || (includeIgnored && (creature.type === 1 || creature.creatureType === 1)))
        && Number.isInteger(creature.id) && creature.id > 0 && creature.id <= 0xffffffff
        && creature.creatureType !== 3 && creature.isOwnPokemon !== true && creature.ownPokemon !== true
        && (creature.type === undefined || creature.type === 1)
        && (creature.name == null || typeof creature.name === 'string')
        && creature.creatureType !== 0 && creature.is_player !== true
        && (ownId === undefined || creature.id !== ownId))
      .filter(creature => includeIgnored || !shouldIgnore(creature.name));
  }

  function nearbyThreats(telemetry) {
    const position = telemetry.position;
    if (!position) return [];
    return wilds(telemetry, true).filter(creature => creature.pos?.z === position.z && creature.healthPercent !== 0
      && Math.abs(creature.pos.x - position.x) <= 7 && Math.abs(creature.pos.y - position.y) <= 5);
  }

  function candidates(telemetry, player, settings) {
    return engine.filterCandidates(player, wilds(telemetry), settings);
  }

  function finishCombo(telemetry, { forceClear = false } = {}) {
    const remaining = forceClear ? nearbyThreats(telemetry) : candidates(telemetry, telemetry.position, engineConfig());
    const { count: finishCount, ignoreShiny } = forceClear ? { count: 0 } : effectiveFinishThreshold(combo);
    if (remaining.length <= finishCount && (ignoreShiny || !remaining.some(isShiny))) {
      clearTarget();
      state.finishing = new Set(remaining.map(creature => creature.id));
      return true;
    }
    const completed = state.comboCompletedAt !== null;
    restartCombo({ preserveBestTile: combo.targetCreaturesEnabled !== false && state.bestTileDone === true });
    const clusterEnabled = combo.clusterLureEnabled !== false && hoenn.clusterLureEnabled !== false;
    if (perfectLure || (perfectingLureEnabled && clusterEnabled && completed)) {
      const center = telemetry?.ownPokemon?.pos || telemetry?.position;
      const range = Number.isInteger(combo.perfectingLureRange) && combo.perfectingLureRange >= 1
        ? combo.perfectingLureRange : 1;
      const insideBox = Boolean(center) && remaining.some(c => c.pos
        && Math.max(Math.abs(c.pos.x - center.x), Math.abs(c.pos.y - center.y)) <= range);
      state.survivorRepeat = insideBox;
    }
    return false;
  }

  function choose(player, pool, settings, ownPos, opts = {}) {
    const shiny = target.shinyPriorityEnabled === true ? pool.filter(isShiny) : [];
    const base = shiny.length ? shiny : pool;
    let working = base;
    if (opts.frameCommands === true && player) {
      const visible = working.filter(c => c.pos && Math.abs(c.pos.x - player.x) <= 9 && Math.abs(c.pos.y - player.y) <= 5);
      if (visible.length) working = visible;
      if (opts.preferRange > 0 && ownPos) {
        const boxed = working.filter(c => c.pos && chebyshev(ownPos, c.pos) <= opts.preferRange);
        if (boxed.length) working = boxed;
      }
    }
    /* Alcance/Max Distance contam a partir do POKEMON quando a posicao dele e'
     * conhecida (`ownPos`); senao do treinador. Sem isto, selvagens colados no
     * pet mas longe do treinador eram descartados aqui de novo (Perfect lure). */
    const anchor = ownPos || player;
    if (ownPos && working.some(c => !(c.pos && c.pos.x === ownPos.x && c.pos.y === ownPos.y && c.pos.z === ownPos.z))) {
      const nonOverlapping = working.filter(c => !(c.pos && c.pos.x === ownPos.x && c.pos.y === ownPos.y && c.pos.z === ownPos.z));
      return engine.selectTarget(anchor, nonOverlapping, settings);
    }
    return engine.selectTarget(anchor, working, settings);
  }

  function restartCombo(opts = {}) {
    const preserveBestTile = opts.preserveBestTile === true;
    state.medicinePrepared = false;
    state.comboIndex = 0;
    state.comboCompletedAt = null;
    state.comboPokemonName = null;
    state.lastSkillCommand = null;
    state.rotationKeys.clear();
    state.comboAt.reset();
    /* Novo ciclo de combo = novas tentativas de PokeStop. Sem zerar aqui, as 4
     * tentativas do primeiro alvo esgotariam para o resto da sessao. */
    state.pokeStopTries = 0;
    state.pokeStopAt.reset();
    /* Best Tile tambem e' por luta: preserva quando apenas trocou para combo #2
     * do mesmo combate; zera no proximo encontro (`clearTarget`/`reset`). */
    if (!preserveBestTile) {
      state.bestTileSince = null;
      state.bestTileDone = false;
      state.bestTileTries = 0;
      state.bestTileAt.reset();
      state.bestTileTarget = null;
      state.bestTileOrderedSeq = null;
      state.bestTileTimedOutSeq = null;
    }
    state.perfectLureSince = null;
  }

  function clearTarget() {
    state.survivorRepeat = false;
    engine.clearTarget();
    state.targetId = null;
    state.attackDispatched = false;
    state.attackObservation = null;
    state.deferredTargets.clear();
    state.attemptsByTarget.clear();
    state.finishing = null;
    restartCombo();
  }

  function observeAttack(telemetry, pool, now) {
    const observation = state.attackObservation;
    if (!observation) return;
    const creature = pool.find(candidate => candidate.id === observation.id);
    if (!creature || telemetry.playerId !== observation.playerId
        || observation.lastTick - telemetry.tick >= 1000) {
      state.attackObservation = null;
      return;
    }
    const hp = creature.healthPercent;
    const unknown = creature.healthUnknown === true && hp === null;
    if (telemetry.creaturesStale === true || !Number.isInteger(telemetry.tick)
        || telemetry.tick <= observation.lastTick
        || (!unknown && (!Number.isFinite(hp) || hp < 0 || hp > 100))) return;
    if (!unknown && Number.isFinite(observation.hp) && hp < observation.hp) {
      state.attemptsByTarget.delete(creature.id);
      state.effectVerified = true;
      state.attackObservation = null;
      return;
    }
    const comparable = !unknown && Number.isFinite(observation.hp);
    if (!unknown) observation.hp = hp;
    observation.lastTick = telemetry.tick;
    observation.samples += 1;
    const windowMs = Number.isFinite(target.damageTimeoutMs) && target.damageTimeoutMs > 0
      ? target.damageTimeoutMs : ATTACK_EFFECT_WINDOW_MS;
    const observedRetries = observation.frameCommands && comparable && (state.attemptsByTarget.get(creature.id) ?? 0) >= 2;
    if (observedRetries || (observation.samples >= (telemetry.creaturesAvailable === true ? 1 : 2) && now - observation.deliveredAt >= windowMs)) {
      state.deferredTargets.set(observation.id, now + TARGET_RETRY_DELAY_MS);
      state.attackObservation = null;
    }
  }

  function recordAttackDelivery(id, telemetry, deliveredAt, frameCommands = false) {
    const creature = telemetry.creatures?.find(creature => creature.id === id);
    const hp = creature?.healthPercent;
    if (id !== state.targetId || state.attackObservation?.id === id
        || telemetry.creaturesStale === true || !Number.isInteger(telemetry.tick)
        || (!(creature?.healthUnknown === true && hp === null) && (!Number.isFinite(hp) || hp <= 0 || hp > 100))) return;
    state.attackObservation = {
      id, hp, playerId: telemetry.playerId, lastTick: telemetry.tick, deliveredAt, samples: 0, frameCommands,
    };
    state.effectVerified = false;
  }

  /**
   * Sequencia de skills do combo.
   *
   * DOIS MODOS, e a distincao e' de CONTRATO (coberta por
   * tests/combat_fields.test.cjs):
   *
   *   useNativeSequence === true
   *     O JOGO executa o combo. O bot manda `combo '!autocombo'` e nao deve
   *     enumerar skills — enumerar seria executar a sequencia manual que a UI
   *     esconde no modo nativo. Se a telemetria trouxer `nativeSequence`, ele
   *     e' usado SO' para conferir/registrar, nunca como fonte de envio.
   *
   *     MEDIDO na captura do Shiba (`pka_tap_572.jsonl`, 256 MB): o
   *     fornecedor manda `combo '!autocombo'` e o interpretador do jogo
   *     (`exe+0x67fbf0`) resolve a sequencia a partir da config do runtime.
   *     `telemetry.nativeSequence` NUNCA apareceu (0 amostras) — o campo
   *     existe no contrato mas o fornecedor nao o publica.
   *
   *   useNativeSequence === false
   *     O BOT executa o combo, uma skill por vez. A fonte e' o roster do
   *     Pokemon ativo (cada Pokemon tem moves proprios: Diglett
   *     m5,m6,m3,m4,m1,m2; Squirtle m1..m7; Weedle so' m1,m2,m3) e, na
   *     falta dele, `combo.sequenceText`.
   *
   * Devolve `null` para sinalizar "modo nativo, nao enumerar".
   */
  function sequence(telemetry) {
    if (combo.useNativeSequence === true) {
      /* Se o jogo publicar `nativeSequence`, ele manda: e' a sequencia que o
       * runtime vai executar, e enumerar outra seria divergir dele.
       * MEDIDO: o fornecedor nao publica esse campo (0 amostras em 1171
       * frames de kind5 do pka_tap_572). Entao na pratica cai no `null`
       * abaixo e o bot manda `!autocombo`. */
      const nativo = (Array.isArray(telemetry.nativeSequence) ? telemetry.nativeSequence : [])
        .filter(value => typeof value === 'string' && /^m[1-9]\d*$/u.test(value));
      return nativo.length ? nativo : null;
    }
    const doRoster = movesDoPokemonAtivo(telemetry);
    if (doRoster.length) return doRoster;
    return parseSequence(combo.sequenceText);
  }

  /**
   * Move do slot ativo do roster. Devolve [] quando o roster nao cobre o
   * Pokemon atual — nunca chuta.
   *
   * O roster do Shiba traz `slot` 1..6 e `moves[].spellword`; o `activeSlot`
   * diz qual e' o atual. Casamos por slot quando ambos existem; senao, por
   * nome (o roster tambem traz `name`).
   */
  function movesDoPokemonAtivo(telemetry) {
    const roster = Array.isArray(telemetry?.roster) ? telemetry.roster : [];
    if (!roster.length) return [];
    const slot = Number.isInteger(telemetry.activeSlot) ? telemetry.activeSlot : null;
    const nome = normalizeName(telemetry.pokemonName);

    let entrada = null;
    if (slot !== null) entrada = roster.find(r => r && r.slot === slot) || null;
    if (!entrada && nome) entrada = roster.find(r => r && normalizeName(r.name) === nome) || null;
    if (!entrada || !Array.isArray(entrada.moves)) return [];

    return entrada.moves
      .map(m => (typeof m === 'string' ? m : m && m.spellword))
      .filter(v => typeof v === 'string' && /^m[1-9]\d*$/u.test(v));
  }

  function comboReady(now, fallbackDelay, skipLureDelay = false) {
    /* `skipLureDelay`: emergencia de HP do Pokemon no inicio do combo — o tank
     * esta' morrendo, entao NAO espera o `lureDelay` (que existe para os
     * monstros chegarem). Sem isto, uma amostra nova escolhe o alvo no mesmo
     * tick e o `lureDelay` adiava o combo justamente quando o HP despencou. */
    if (state.comboIndex === 0) {
      if (skipLureDelay) return true;
      return now - state.targetSince >= Math.max(0, Number(combo.lureDelay) || 0);
    }
    return state.comboAt.ready(now, Math.max(0, Number(combo.stepDelay) || fallbackDelay));
  }

  // Planning this priority action must not advance or reset the attack rotation.
  function healingAction(telemetry, now) {
    const hPlayer = Number.isFinite(telemetry?.healthPercent) ? telemetry.healthPercent : Infinity;
    const hPet = Number.isFinite(telemetry?.ownPokemon?.healthPercent) ? telemetry.ownPokemon.healthPercent : Infinity;
    const health = Math.min(hPlayer, hPet);
    if (!Number.isFinite(now) || target.healSkill?.enabled !== true
        || !Number.isFinite(health) || health < 0 || health > 100
        || !Number.isFinite(Number(target.healSkill.hpPercent))
        || health > Number(target.healSkill.hpPercent)
        || !/^m[1-9]\d*$/u.test(String(target.healSkill.move))
        || !state.healAt.ready(now, SKILL_RETRY_MS)) return null;
    return { name: 'talk', parameter: target.healSkill.move };
  }

  function step(telemetry, sink, now, context = {}) {
    if (telemetry.creaturesAvailable === false) {
      clearTarget();
      return { action: 'idle', emitted: [], reason: 'creatures-unavailable', effectVerified: false };
    }
    tickNow = now;
    if (!Number.isFinite(now)) {
      clearTarget();
      return { action: 'idle', emitted: [], reason: 'invalid-clock' };
    }
    const player = { ...telemetry.position, name: telemetry.playerName };
    const settings = engineConfig();
    const rules = matchingRules(settings.monsters, settings.maxDistance);
    const origin = referencePoint(telemetry, player);
    const forceClear = context.forceClear === true;
    const all = forceClear ? nearbyThreats(telemetry) : wilds(telemetry);
    const inRange = forceClear ? all.filter(creature => creature.canAttack === true) : all.filter(creature => {
      const rule = findMatchingRule(creature.name, rules);
      return Boolean(rule) && chebyshev(origin, creature.pos) <= rule.range;
    });
    // O alcance por regra ja foi aplicado acima (a partir do `origin`/pet); a
    // selecao nao deve filtrar de novo pelo TREINADOR, senao selvagens colados
    // no Pokemon mas longe do treinador somem do pool. Usa `origin`.
    const pool = forceClear ? inRange : inRange.length
      ? engine.filterCandidates(origin, inRange, { ...settings, maxDistance: Number.MAX_SAFE_INTEGER })
      : [];
    if (forceClear) state.finishing = null;
    else if (state.finishing) {
      if (pool.length && pool.every(creature => state.finishing.has(creature.id))) {
        return { action: 'idle', emitted: [], reason: 'finish-remaining' };
      }
      state.finishing = null;
    }
    // Perfect lure para a rota com os selvagens na tela; sem ele vale o alcance da regra.
    if (process.env.PKA_TDBG) console.log('TDBG', JSON.stringify({perfectLure, all: all.length, inRange: inRange.length, pool: pool.length, origin, rules, maxDistance: settings.maxDistance, monsters: settings.monsters}));
    const detected = perfectLure ? all.length : pool.length;

    if (!pool.length && detected === 0) {
      if (target.autoRevive?.enabled === true && typeof target.autoRevive.hotkey === 'string'
          && target.autoRevive.hotkey.trim() && state.comboCompletedAt !== null) {
        return { action: 'combat', emitted: [], targetId: null, reason: 'combo-done' };
      }
      clearTarget();
      return { action: 'idle', emitted: [], reason: 'no-creature' };
    }

    if (!perfectLure && state.survivorRepeat && !pool.some(c => c.pos && telemetry.ownPokemon?.pos
        && chebyshev(c.pos, telemetry.ownPokemon.pos) <= (combo.perfectingLureRange || 1))) state.survivorRepeat = false;

    const emergencyHpGate = Number(target.lowHpComboPercent ?? combo.lowHpComboPercent);
    const isHpEmergency = Number.isInteger(emergencyHpGate) && emergencyHpGate > 0 && Number.isFinite(telemetry.healthPercent) && telemetry.healthPercent <= emergencyHpGate;
    const isPerfectHpEmergency = perfectHpEmergency(telemetry);
    const shinyFound = pool.some(isShiny);
    const isShinyPriority = target.shinyPriorityEnabled === true && shinyFound;
    const hasExplicitMinCount = rules.some(r => Number.isInteger(r?.minCount) && r.minCount > 1);
    const metQuota = hasExplicitMinCount ? satisfiedQuota(pool, rules) : null;
    const minCountSatisfied = pool.length > 0 && (hasExplicitMinCount ? metQuota !== null : !rules.length || minWilds <= 0);
    const lureReady = (perfectLure || !hasExplicitMinCount) && minWilds > 0 && detected >= minWilds;
    const inCombat = forceClear || context.inCombat === true;
    /* `minCount` EFETIVO a partir da regra aplicavel (target.monsters[]), com
     * combo.minCount/hoenn.minWildsToEngage apenas como fallback. */
    const effectiveMinCount = hasExplicitMinCount
      ? metQuota ?? pool.reduce((largest, c) => Math.max(largest, findMatchingRule(c.name, rules)?.minCount ?? 1), 1)
      : (minWilds > 0 ? minWilds : 1);
    const priorityIdsGate = highestPriorityIds(pool, rules);
    const realPriorityPresent = priorityIdsGate.size > 0;
    /* FRENTE 2 — gate do cluster. O cluster so' pode ENTRAR no combate quando:
     *   - ja' existe `minCount` efetivo de selvagens elegiveis na tela; OU
     *   - emergencia de HP do Pokemon/treinador; OU
     *   - alvo de prioridade REALMENTE superior presente.
     * Bug Power Plant: com 4 Magnetons (minCount=8) e Steelix full HP o gate
     * entrava com a fracao parcial (0.6) e parava o lure. Agora, sem cota, sem
     * emergencia e sem prioridade real, o Target segue em `luring`. */
    const clusterOn = comboEnabled && perfectingLureEnabled && !forceClear
      && (combo.clusterLureEnabled !== false && hoenn.clusterLureEnabled !== false);
    const clusterGateOpen = (hasExplicitMinCount ? minCountSatisfied : pool.length >= effectiveMinCount)
      || isPerfectHpEmergency || isHpEmergency || realPriorityPresent
      /* Sobrevivente de um Perfect ja' fechado: repete o combo sem exigir a cota
       * inteira de novo (contrato do finishCombo/survivorRepeat). */
      || state.survivorRepeat === true;
    let gateCluster = null;
    if (clusterOn && clusterGateOpen) {
      const aoeRadiusGate = Number.isInteger(combo.perfectingLureRange) && combo.perfectingLureRange >= 1
        ? combo.perfectingLureRange : 2;
      const gateClusterBase = effectiveMinCount;
      const cluster = selectCluster(pool, aoeRadiusGate, { priorityIds: priorityIdsGate });
      if (cluster) {
        const cTarget = clusterTargetFor(gateClusterBase);
        const partialOk = Math.max(2, Math.floor(cTarget * 0.6));
        /* O gate exige a fracao PARCIAL do cluster (nao basta 1 alvo isolado):
         * senao um unico mob prioritario na tela engataria o combate e travaria
         * a rota. A prioridade continua pesando na escolha do cluster e como
         * escape DENTRO da espera ativa. */
        if (cluster.inAoE.length >= partialOk) gateCluster = cluster;
      }
    }

    if (!inCombat && !isHpEmergency && !isPerfectHpEmergency && !isShinyPriority && !minCountSatisfied
        && !lureReady && !gateCluster) {
      clearTarget();
      return { action: 'luring', emitted: [], detected, needed: minWilds || target.monsters?.find(r => r?.minCount > 1)?.minCount || 1 };
    }
    observeAttack(telemetry, pool, now);
    for (const [id, retryAt] of state.deferredTargets) {
      if (now >= retryAt) { state.deferredTargets.delete(id); state.attemptsByTarget.delete(id); }
    }
    const available = state.deferredTargets.size ? pool.filter(candidate => !state.deferredTargets.has(candidate.id)) : pool;
    if (telemetry.creaturesAvailable === true && pool.length && !available.length) {
      return { action: 'idle', emitted: [], reason: 'target-cooldown', effectVerified: false };
    }
    const preferRange = perfectingLureEnabled
      ? (Number.isInteger(combo.perfectingLureRange) && combo.perfectingLureRange >= 1 ? combo.perfectingLureRange : 1)
      : 0;
    const selection = forceClear ? { ...settings, monsters: ['*'], maxDistance: Number.MAX_SAFE_INTEGER } : settings;
    const creature = choose(player, available.length ? available : pool, selection, telemetry?.ownPokemon?.pos,
      { frameCommands: context.frameCommands === true, preferRange });
    if (!creature) {
      clearTarget();
      if (detected > 0) {
        return { action: 'luring', emitted: [], detected, needed: minWilds || 1 };
      }
      return { action: 'idle', emitted: [], reason: 'no-creature' };
    }
    const position = telemetry.position;
    const health = telemetry.healthPercent;
    const activeUuid = rosterUuid(telemetry, telemetry.pokemonName);
    const emitted = [];
    const send = (name, parameter, extra) => { sink.command(name, parameter, extra); emitted.push([name, parameter]); };
    /* Resumo `perfect` do ciclo (preenchido no bloco Perfect/Cluster) para o
     * monitor: tambem vai nos retornos de combo/attack, nao so' na espera. */
    let perfectInfo = null;

    if (state.targetId !== creature.id) {
      const hadTarget = state.targetId !== null;
      state.effectVerified = false;
      state.attackObservation = null;
      state.targetId = creature.id;
      if (!hadTarget || state.comboIndex > 0) {
        restartCombo();
        state.targetSince = now;
      } else if (state.targetSince === null) {
        state.targetSince = now;
      }
      state.attackAt.reset();
      state.attackDispatched = false;
    }

    const emergencyComboStart = isPerfectHpEmergency && state.comboIndex === 0;
    if (context.externalHealing !== true && !emergencyComboStart) {
      const healing = healingAction(telemetry, now);
      if (healing) {
        send(healing.name, healing.parameter);
        state.healAt.use(now);
        return { action: 'heal', emitted, targetId: creature.id, skill: healing.parameter };
      }
    }

    const lowHpOnly = comboEnabled && Number.isInteger(emergencyHpGate) && emergencyHpGate > 0
      && !isHpEmergency && !isPerfectHpEmergency;

    /* PULO IMEDIATO QUANDO JA' ESTA' NA BOX: se a cobertura REAL no summon
     * observado ja' satisfaz a regra do Cluster/Perfect, nao ha' por que rodar
     * Best Tile nem esperar `lureDelay` de convergencia — marca resolvido e cai
     * direto para pokestop -> combo. O centroide serve so' para ancorar. */
    const encounterMin = hasExplicitMinCount
      ? metQuota ?? findMatchingRule(creature.name, rules)?.minCount ?? 1 : Math.max(1, minWilds);
    const summonNow = telemetry?.ownPokemon?.pos || null;
    const aoeRadiusNow = Number.isInteger(combo.perfectingLureRange) && combo.perfectingLureRange >= 1
      ? combo.perfectingLureRange : 2;
    const clusterOnNow = combo.clusterLureEnabled !== false && hoenn.clusterLureEnabled !== false;
    let alreadyInBox = false;
    /* So' no modo CLUSTER: no Perfect legado a contagem ja' e' ao redor do
     * summon observado (`center`), entao o pulo de `lureDelay`/convergencia e'
     * um atalho do Cluster. Mantem o fluxo legado intacto. */
    if (clusterOnNow && perfectingLureEnabled && state.comboIndex === 0 && summonNow && !context.boxMode) {
      const realCount = aoeCountAt(summonNow, pool, aoeRadiusNow);
      const needInBox = clusterTargetFor(encounterMin);
      /* So' pula Best Tile se o terreno ja' estiver livre OU se houver >= 2
       * alvos (cota multi-mob real); com minCount <= 1 o Best Tile ainda busca
       * 8/8 livre primeiro antes de entrar em `waiting-perfect-lure`. */
      alreadyInBox = needInBox >= 2 && realCount >= needInBox;
    }

    if (comboEnabled && !lowHpOnly && bestTileEnabled && !state.bestTileDone && state.comboIndex === 0
        && !context.hotkeysBlocked) {
      if (isPerfectHpEmergency || alreadyInBox) {
        state.bestTileDone = true;
      } else {
        const bestTileRange = Number.isInteger(hoenn.bestTileRange) && hoenn.bestTileRange >= 1
          ? hoenn.bestTileRange : 4;
        const bestTileMaxWait = Number.isFinite(Number(hoenn.bestTileMaxWaitMs)) && Number(hoenn.bestTileMaxWaitMs) > 0
          ? Number(hoenn.bestTileMaxWaitMs) : 2500;
        const bestTileRetry = Number.isFinite(Number(hoenn.bestTileRetryMs)) && Number(hoenn.bestTileRetryMs) > 0
          ? Number(hoenn.bestTileRetryMs) : 700;
        const map = context.map || (typeof options.mapProvider === 'function' ? options.mapProvider() : null);
        if (map) {
          const ownPos = telemetry?.ownPokemon?.pos || null;
          if (!ownPos) {
            state.bestTileDone = true;
          } else {
            /* `previous` = destino ja' ordenado no ciclo anterior. A histerese
             * dentro de `findBestTile` evita reordenar para um tile que so'
             * ganha em desempate fino (era o "move repetido" ao lado da parede). */
            const evaluation = findBestTile(map, ownPos, position, pool, bestTileRange,
              { previous: state.bestTileTarget, occupants: telemetry.creatures });
            if (!evaluation || evaluation.alreadyOptimal
                || (evaluation.currentFree > 3 && evaluation.free < evaluation.currentFree + 2)
                || (state.bestTileTarget && ownPos.x === state.bestTileTarget.x
                  && ownPos.y === state.bestTileTarget.y && ownPos.z === state.bestTileTarget.z)) {
              state.bestTileDone = true;
            } else {
              if (state.bestTileSince === null) state.bestTileSince = now;
              const waited = now - state.bestTileSince;
              const stationary = state.bestTileTarget && state.bestTileOrigin
                && telemetry.tick > state.bestTileOrderedSeq && chebyshev(ownPos, state.bestTileOrigin) === 0;
              const stillStationary = stationary && state.bestTileStationarySeq !== null
                && telemetry.tick > state.bestTileStationarySeq;
              if (stationary) state.bestTileStationarySeq ??= telemetry.tick;
              else state.bestTileStationarySeq = null;
              if (waited >= bestTileMaxWait || (waited >= 900 && stillStationary)) {
                state.bestTileDone = true;
                if (state.bestTileTarget && state.bestTileOrderedSeq === (telemetry.tick ?? null)) {
                  state.bestTileTimedOutSeq = telemetry.tick ?? null;
                }
                if (context.frameCommands !== true) {
                  return { action: 'combat', emitted, targetId: creature.id,
                    reason: 'best-tile-timeout', waited, bestTile: evaluation.pos, freeSlots: evaluation.free };
                }
              }
              if (!state.bestTileDone) {
                if (context.canOrder !== false && context.suppressOrder !== true
                    && now >= state.skillLockUntil
                    && (state.bestTileTarget?.z !== evaluation.pos.z || chebyshev(state.bestTileTarget, evaluation.pos) !== 0)
                    && state.bestTileOrderedSeq !== (telemetry.tick ?? null)
                    && state.bestTileAt.ready(now, bestTileRetry)) {
                  state.bestTileStationarySeq = null;
                  state.bestTileOrigin = { ...ownPos };
                  state.bestTileTarget = evaluation.pos;
                  state.bestTileOrderedSeq = telemetry.tick ?? null;
                  state.bestTileTimedOutSeq = null;
                  state.bestTileTries += 1;
                  state.bestTileAt.use(now);
                  send('order', evaluation.pos);
                  return { action: 'combat', emitted, targetId: creature.id,
                    reason: 'best-tile-order', attempt: state.bestTileTries,
                    bestTile: evaluation.pos, freeSlots: evaluation.free };
                }
                return { action: 'combat', emitted, targetId: creature.id,
                  reason: 'best-tile-wait', attempt: state.bestTileTries,
                  bestTile: state.bestTileTarget || evaluation.pos, freeSlots: evaluation.free };
              }
            }
          }
        } else if (hoenn.bestTile === true) {
          const boxCenter = telemetry?.ownPokemon?.pos || position;
          const onBestTile = Boolean(creature.pos && boxCenter)
            && chebyshev(boxCenter, creature.pos) <= bestTileRange;
          if (!onBestTile) {
            if (state.bestTileSince === null) state.bestTileSince = now;
            const waited = now - state.bestTileSince;
            if (waited >= bestTileMaxWait) {
              state.bestTileDone = true;
              return { action: 'combat', emitted, targetId: creature.id,
                reason: 'best-tile-timeout', waited };
            }
            if (state.bestTileAt.ready(now, bestTileRetry)) {
              state.bestTileTries += 1;
              state.bestTileAt.use(now);
            }
            return { action: 'combat', emitted, targetId: creature.id,
              reason: 'best-tile-wait', attempt: state.bestTileTries };
          }
          /* Ja' esta' no melhor tile possivel (sem mapa para refinar o centro):
           * Best Tile RESOLVIDO — marca para liberar PokeStop/combo. */
          state.bestTileDone = true;
        } else {
          state.bestTileDone = true;
        }
      }
    }

    if (!forceClear && comboEnabled && !lowHpOnly && perfectingLureEnabled && state.comboIndex === 0) {
      const center = telemetry?.ownPokemon?.pos || telemetry?.position;
      const range = Number.isInteger(combo.perfectingLureRange) && combo.perfectingLureRange >= 1
        ? combo.perfectingLureRange : 1;
      const useMask = combo.perfectingSkillMaskEnabled === true
        && Array.isArray(combo.perfectingSkillMask) && combo.perfectingSkillMask.length > 0;
      const inBox = (pos) => {
        if (!pos || !center) return false;
        if (useMask) {
          return combo.perfectingSkillMask.some(offset => pos.x - center.x === offset.dx && pos.y - center.y === offset.dy);
        }
        return Math.max(Math.abs(pos.x - center.x), Math.abs(pos.y - center.y)) <= range;
      };

      const lureScope = Math.max(range + 4, 7);
      const nearbyPool = pool.filter(c => chebyshev(center, c.pos) <= lureScope);
      const effectivePool = nearbyPool.length ? nearbyPool : pool;
      const monstersInBox = effectivePool.filter(c => inBox(c.pos));
      const maxCapacity = useMask ? combo.perfectingSkillMask.length : ((2 * range + 1) * (2 * range + 1) - 1);
      if (state.perfectLureSince === null) state.perfectLureSince = now;
      const timeoutMs = Number.isFinite(Number(hoenn.perfectLureTimeoutMs)) && Number(hoenn.perfectLureTimeoutMs) > 0
        ? Number(hoenn.perfectLureTimeoutMs) : 10000;
      // Em waypoint de box o original nao libera por timeout: espera a box fechar.
      const isTimeout = context.boxMode !== true && context.allowPerfectLureTimeout !== false
        && (now - state.perfectLureSince >= timeoutMs);

      const explicitRuleMin = hasExplicitMinCount ? encounterMin : 0;
      const targetCount = explicitRuleMin > 1
        ? Math.min(effectivePool.length, explicitRuleMin, maxCapacity)
        : Math.min(effectivePool.length, maxCapacity);
      const hoennFloor = (perfectLure || context.boxMode === true) && minWilds > 0
        ? Math.min(minWilds, maxCapacity) : 0;
      const requiredInBox = Math.max(1, targetCount, hoennFloor);
      const boxConditionMet = monstersInBox.length >= requiredInBox;
      /* FRENTE 2 — modo CLUSTER (LIGADO por padrao; desligue com
       * `combo.clusterLureEnabled === false` ou `hoenn.clusterLureEnabled === false`).
       * Substitui a espera por "box cheia no
       * raio do pet" pela convergencia ativa sobre o SUBCONJUNTO DENSO:
       *   - clusterTarget = mobs (minCount<=3?minCount:ceil(0.75*minCount));
       *   - desgarrados (> aoeRadius+2 do nucleo) NAO contam para fechar;
       *   - espera ativa limitada pela fisica (<=2200 ms, < 5000);
       *   - libera ao convergir, ao vencer a espera com >= max(2, floor(0.6*alvo))
       *     no raio (ou alvo prioritario), por HP baixo ou por timeout.
       * Desligado, o comportamento e' o legado (boxClosingConverged). */
      const clusterActive = (combo.clusterLureEnabled !== false && hoenn.clusterLureEnabled !== false)
        && !useMask;
      let boxClosingConverged = false;
      if (clusterActive) {
        const aoeRadius = Number.isInteger(combo.perfectingLureRange) && combo.perfectingLureRange >= 1
          ? combo.perfectingLureRange : 2;
        const priorityIds = highestPriorityIds(effectivePool, rules);
        const cluster = selectCluster(effectivePool, aoeRadius, { priorityIds });
        if (cluster) {
          const baseMin = encounterMin;
          const clusterTarget = clusterTargetFor(baseMin);
          /* CONTAGEM REAL no summon OBSERVADO (fallback na posicao do treinador
           * quando `ownPokemon` vem nulo na transicao pos-revive). Quando o
           * Best Tile ordenou movimento NESTE mesmo `seq` e venceu o prazo de
           * 2500 ms (modo chain a cada 5 s), considera também `bestTileTarget`
           * e o tempo ja' decorrido desde `bestTileSince` para evitar espera
           * dupla de 5,1 s antes do combo. */
          const observedSummon = telemetry?.ownPokemon?.pos || telemetry?.position || null;
          const postBestTileProjected = Boolean(state.bestTileTarget)
            && state.bestTileTimedOutSeq !== null
            && state.bestTileTimedOutSeq === (telemetry.tick ?? null);
          const rawInAoE = aoeCountAt(observedSummon, effectivePool, aoeRadius);
          const targetInAoE = postBestTileProjected ? aoeCountAt(state.bestTileTarget, effectivePool, aoeRadius) : 0;
          const inAoE = Math.max(rawInAoE, targetInAoE);
          const priorityInAoE = priorityIds
            ? effectivePool.filter(m => priorityIds.has(m.id) && (
              (observedSummon && chebyshev(observedSummon, m.pos) <= aoeRadius)
              || (postBestTileProjected && chebyshev(state.bestTileTarget, m.pos) <= aoeRadius)
            )).length : 0;
          const convWaitMs = clusterConvergenceWaitMs(cluster.maxDist, aoeRadius);
          const waitStart = postBestTileProjected && state.bestTileSince !== null
            ? Math.min(state.perfectLureSince, state.bestTileSince)
            : state.perfectLureSince;
          const waited = now - waitStart;
          const partialOk = Math.max(2, Math.floor(clusterTarget * 0.6));
          const priorityOk = priorityInAoE >= 1;
          const converged = inAoE >= clusterTarget;
          const waitElapsed = waited >= convWaitMs;
          /* Ja' na box observada: libera na hora (sem esperar convergencia).
           * Sobrevivente de um Perfect ja' fechado com >=1 no AoE tambem libera
           * (contrato do finishCombo/survivorRepeat) sem exigir a cota de novo. */
          const survivorRelease = state.survivorRepeat === true && inAoE >= 1;
          const release = survivorRelease || isPerfectHpEmergency || isTimeout || alreadyInBox
            || converged || (waitElapsed && (inAoE >= partialOk || priorityOk));
          /* Resumo `perfect` para o monitor — vale tanto na espera quanto no
           * combo. `reason` = por que liberou (ou por que espera). */
          perfectInfo = {
            inAoE, centroidCount: cluster.inAoE.length, wildCount: effectivePool.length,
            minCount: baseMin, target: creature.id ?? null, clusterTarget,
            convergenceWaitMs: convWaitMs, convWaitElapsed: waitElapsed,
            hpEmergency: isPerfectHpEmergency, priorityInAoE,
            reason: release
              ? (isPerfectHpEmergency ? 'hp-emergency' : survivorRelease ? 'survivors' : isTimeout ? 'timeout'
                : alreadyInBox ? 'in-box' : converged ? 'converged' : 'partial-wait-elapsed')
              : 'cluster-wait',
          };
          if (!release) {
            return { action: 'combat', emitted, targetId: creature.id,
              reason: 'waiting-perfect-lure', inBox: inAoE, needed: clusterTarget,
              clusterTarget, convergenceWaitMs: convWaitMs, clusterInAoE: inAoE,
              perfect: perfectInfo };
          }
        }
        /* Sem cluster (nenhum selvagem valido): cai no combo para seguir a rota. */
      } else if (!boxConditionMet && !isTimeout && !isPerfectHpEmergency
          && context.frameCommands === true && context.boxMode !== true && context.allowPerfectLureTimeout !== false
          && !useMask && range >= 2 && effectivePool.length >= requiredInBox
          && monstersInBox.length >= Math.max(1, Math.ceil(requiredInBox * 0.75))) {
        const dists = effectivePool.map(c => chebyshev(center, c.pos)).filter(Number.isFinite).sort((a, b) => a - b);
        const nthDist = dists[requiredInBox - 1];
        const excessSqm = Number.isFinite(nthDist) ? nthDist - range : Infinity;
        if (excessSqm >= 1 && excessSqm <= 2) {
          const closingWaitMs = Math.min(timeoutMs, excessSqm * 850);
          boxClosingConverged = (now - state.perfectLureSince) >= closingWaitMs;
        }
      }

      if (!clusterActive && !isPerfectHpEmergency && !isTimeout && !boxConditionMet && !boxClosingConverged) {
        /* Sobrevivente de uma lure PERFECT ja' fechada: se tem ao menos 1
         * selvagem na box, libera o combo para ele sem esperar o Min Count
         * inteiro de novo. Logica escopada a `perfectLure` (ver finishCombo). */
        if (!(state.survivorRepeat === true && monstersInBox.length >= 1)) {
          perfectInfo = {
            inAoE: monstersInBox.length, centroidCount: monstersInBox.length,
            wildCount: effectivePool.length, minCount: requiredInBox,
            target: creature.id ?? null, reason: 'legacy-wait',
          };
          return { action: 'combat', emitted, targetId: creature.id,
            reason: 'waiting-perfect-lure', inBox: monstersInBox.length, needed: requiredInBox,
            perfect: perfectInfo };
        }
      }
    }

    const allowAttack = forceClear || !(comboEnabled && combo.targetCreaturesEnabled === false);
    /* POKESTOP — "o Pokemon permanece parado no lugar com a hotkey de PokeStop".
     *
     * Quando o Best Tile ja' resolveu (ou o Best Tile esta' desligado) e o
     * PokeStop esta' ligado, ANTES do combo: preta a HOTKEY de PokeStop (mesmo
     * canal do Medicine, sem abrir chat) e SEGURA o corpo (sem attack, sem
     * andar) ate' a sequencia de PokeStop terminar. A tecla em si e' o que
     * mantem o Pokemon parado enquanto a box fecha. Isto roda ANTES do bloco de
     * attack para que os ticks de espera nao balancem o alvo (o `attack` empurra
     * o Pokemon/alvo). Depois das tentativas, cai no combo.
     *
     * Gate de Best Tile: se o Best Tile esta' ligado, so' age depois de
     * `state.bestTileDone`; desligado, age direto (nao regride o PokeStop de
     * quem usa Pokestop sem Best Tile). */
    const pokeStopReadyGate = combo.usePokeStop === true && comboEnabled && !lowHpOnly && !emergencyComboStart
      && state.comboIndex === 0 && !context.hotkeysBlocked
      && (bestTileEnabled ? state.bestTileDone === true : true)
      && state.pokeStopTries < pokestopAttempts(combo);
    if (pokeStopReadyGate) {
      if (state.pokeStopAt.ready(now, POKESTOP_RETRY_MS)) {
        const pokeHotkey = resolvePokestopHotkey(combo);
        if (pokeHotkey) {
          /* Tecla da action bar (mesmo canal do Medicine): nao abre o chat. */
          send('hotkey', pokeHotkey);
        } else {
          /* Padrao plug-and-play: `!pokestop` via talk ATOMICO. O
           * walker_input.py reafirma a seta do HeldArrow depois. */
          send('talk', POKESTOP_TEXT, activeUuid ? { expectedUuid: activeUuid } : undefined);
        }
        state.pokeStopTries += 1;
        state.pokeStopAt.use(now);
        return { action: 'combat', emitted, targetId: creature.id,
          reason: 'pokestop', attempt: state.pokeStopTries };
      }
      /* Espera entre tentativas: SEGURA o Pokemon parado (sem novo attack nem
       * walk). A parada e' feita pelo proprio PokeStop ja' enviado. */
      return { action: 'hold', emitted, targetId: creature.id, reason: 'pokestop-wait' };
    }

    const needsAttack = allowAttack && context.suppressAttack !== true
      && (context.keyboardTransport !== true || !state.attackDispatched);
    for (const [id, deadline] of state.attackDeadlines) if (deadline <= now) state.attackDeadlines.delete(id);
    const attackDelay = context.frameCommands && Number.isFinite(target.attackCooldownMs) ? Math.max(0, target.attackCooldownMs) : 1000;
    if (needsAttack && !state.attackDeadlines.has(creature.id) && state.attackAt.ready(now, context.keyboardTransport ? ATTACK_RETRY_MS : attackDelay)) {
      const limit = Number.isSafeInteger(target.maxAttemptsPerTarget) && target.maxAttemptsPerTarget > 0
        ? target.maxAttemptsPerTarget : MAX_UNCONFIRMED_ATTACKS;
      const attempts = state.attemptsByTarget.get(creature.id) ?? 0;
      if (telemetry.creaturesAvailable === true && attempts >= limit) {
        if (creature.healthUnknown && state.attackObservation?.id === creature.id) {
          return { action: 'hold', emitted, targetId: creature.id, reason: 'await-target-hp', effectVerified: false };
        }
        state.deferredTargets.set(creature.id, now + TARGET_RETRY_DELAY_MS);
        state.attackObservation = null;
        state.effectVerified = false;
        return { action: 'idle', emitted, reason: 'unconfirmed-attacks', effectVerified: false };
      }
      send('attack', creature.id, telemetry.creaturesAvailable === true ? { pos: { ...creature.pos } } : undefined);
      if (context.frameCommands) state.attackDeadlines.set(creature.id, now + attackDelay);
      if (telemetry.creaturesAvailable === true) state.attemptsByTarget.set(creature.id, attempts + 1);
      state.attackAt.use(now);
    }

    if (Array.isArray(target.skills)) {
      const action = context.hotkeysBlocked ? null : engine.getCombatAction(player, settings);
      if (action) {
        send('hotkey', action.key);
        state.rotationKeys.add(action.key.toLowerCase());
        if (settings.skills.length && settings.skills.every(skill => state.rotationKeys.has(skill.key.trim().toLowerCase()))) {
          state.comboCompletedAt = now;
          state.comboPokemonName = telemetry.pokemonName;
          state.lastSkillCommand = { name: 'hotkey', parameter: action.key };
        }
      }
      return { action: action ? 'skill' : emitted.length ? 'attack' : 'hold',
        emitted, targetId: creature.id };
    }

    if (context.luring === true && target.lureSkill?.enabled === true
        && Number.isFinite(health) && health >= Number(target.lureSkill.hpPercent ?? 0)
        && /^m[1-9]\d*$/u.test(String(target.lureSkill.move))
        && state.lureAt.ready(now, SKILL_RETRY_MS)) {
      send('talk', target.lureSkill.move, activeUuid ? { expectedUuid: activeUuid } : undefined);
      state.lureAt.use(now);
    }

    if (!comboEnabled) return { action: emitted.length ? 'attack' : 'hold', emitted, targetId: creature.id };
    if (lowHpOnly) return { action: 'attack', emitted, targetId: creature.id, reason: 'low-hp-gate' };

    const medicineKey = typeof combo.medicineHotkey === 'string' ? combo.medicineHotkey.trim() : '';
    const prepareMedicine = combo.useMedicineBeforeCombo === true && state.comboIndex === 0 && !state.medicinePrepared;
    const treatDebuff = combo.useMedicine === true && Array.isArray(telemetry.conditions)
      && telemetry.conditions.length > 0 && state.medicineAt.ready(now, 1500);
    const medicineDelay = Number.isFinite(combo.medicineDelayMs) && combo.medicineDelayMs >= 0
      ? combo.medicineDelayMs : 50;
    if (!emergencyComboStart && medicineKey && (prepareMedicine || treatDebuff)) {
      if (!context.hotkeysBlocked && state.medicineAt.ready(now, 1500)) {
        send('hotkey', medicineKey);
        state.medicineAt.use(now);
        state.medicinePrepared = true;
        return { action: 'combat', emitted, targetId: creature.id, reason: 'medicine-sent' };
      }
      if (prepareMedicine) {
        return { action: 'combat', emitted, targetId: creature.id, reason: 'medicine-wait' };
      }
    }
    if (!emergencyComboStart && medicineKey && !state.medicineAt.ready(now, medicineDelay)) {
      return { action: 'combat', emitted, targetId: creature.id, reason: 'medicine-wait' };
    }

    if (combo.useNativeSequence === true) {
      const nativeHotkey = (typeof combo.nativeHotkey === 'string' && combo.nativeHotkey.trim())
        || (typeof combo.hotkey === 'string' && combo.hotkey.trim());
      if (nativeHotkey) {
        if (context.hotkeysBlocked) return { action: 'combat', emitted, targetId: creature.id, native: true };
        if (state.comboIndex === 0) {
          if (comboReady(now, settings.globalCooldownMs, emergencyComboStart || alreadyInBox)) {
            send('hotkey', nativeHotkey);
            state.comboIndex += 1;
            state.survivorRepeat = false;
            state.comboAt.use(now);
            state.comboCompletedAt = now;
            /* Combo nativo pode conter o Dig: trava o Revive pela janela. */
            const nativeLockMs = nativeComboLockMs(combo);
            if (nativeLockMs > 0) state.skillLockUntil = Math.max(state.skillLockUntil, now + nativeLockMs);
            state.comboPokemonName = telemetry.pokemonName;
            state.lastSkillCommand = { name: 'hotkey', parameter: nativeHotkey };
            return { action: 'combo', emitted, targetId: creature.id, step: state.comboIndex, native: true, perfect: perfectInfo };
          }
          return { action: 'combat', emitted, targetId: creature.id, native: true };
        }
        return { action: 'combat', emitted, targetId: creature.id,
          reason: state.comboAt.ready(now, nativeComboWaitMs(combo, hoenn)) ? 'combo-done' : 'await-combo-window', native: true };
      }
    }

    /* `sequence` devolve `null` no modo nativo (o jogo executa o combo, o bot
     * nao enumera). Tratar como vazio leva ao ramo de `!autocombo` abaixo. */
    const steps = context.frameCommands ? (combo.useNativeSequence === true || combo.sequenceText?.trim() === '!autocombo'
      ? ['!autocombo'] : parseSequence(combo.sequenceText)) : sequence(telemetry) || [];

    if (!steps.length) {
      if (combo.useNativeSequence === true && !context.hotkeysBlocked) {
        if (state.comboIndex === 0) {
          if (comboReady(now, settings.globalCooldownMs, emergencyComboStart || alreadyInBox)) {
            send('combo', '!autocombo', activeUuid ? { expectedUuid: activeUuid } : undefined);
            state.comboIndex += 1;
            state.survivorRepeat = false;
            state.comboAt.use(now);
            state.comboCompletedAt = now;
            /* Combo nativo pode conter o Dig: trava o Revive pela janela. */
            const nativeLockMs = nativeComboLockMs(combo);
            if (nativeLockMs > 0) state.skillLockUntil = Math.max(state.skillLockUntil, now + nativeLockMs);
            state.comboPokemonName = telemetry.pokemonName;
            state.lastSkillCommand = { name: 'combo', parameter: '!autocombo' };
            return { action: 'combo', emitted, targetId: creature.id, step: state.comboIndex, native: true, perfect: perfectInfo };
          }
          return { action: 'combat', emitted, targetId: creature.id, native: true };
        }
        return { action: 'combat', emitted, targetId: creature.id,
          reason: state.comboAt.ready(now, nativeComboWaitMs(combo, hoenn)) ? 'combo-done' : 'await-combo-window', native: true };
      }
      return { action: 'attack', emitted, targetId: creature.id, reason: 'empty-combo', perfect: perfectInfo };
    }
    if (state.comboIndex >= steps.length) return { action: 'combat', emitted, targetId: creature.id, reason: 'combo-done' };
    if (!comboReady(now, settings.globalCooldownMs, emergencyComboStart || alreadyInBox)) return { action: 'combat', emitted, targetId: creature.id };
    const move = steps[state.comboIndex];
    const guard = activeUuid ? { expectedUuid: activeUuid, attackTargetId: creature.id } : undefined;
    if (!guard && context.keyboardTransport !== true && !context.frameCommands) {
      /* Pokemon ausente NO MEIO do combo: o Shiba espera a recuperacao e retoma
       * do MESMO indice, em vez de reiniciar a sequencia.
       *
       * MEDIDO (`native/pka_tap_572.jsonl`, 351,8 MB): `target: Pokemon ausente
       * durante o combo; aguardando recuperacao` x267.265 — e' espera, nao
       * reinicio.
       *
       * `comboIndex` fica intacto e `comboAt` nao e' tocado: a espera nao gasta
       * passo nem prazo, e a volta do uuid continua da skill atual. Nao entra em
       * `state.blocked` porque o set e' acumulativo e a ausencia aqui e'
       * transitoria; o motivo fica no `reason` do retorno. O ataque continua
       * saindo nos ticks de espera (ele vem antes deste ponto e nao usa uuid).
       *
       * Em `comboIndex === 0` nada muda: ali o uuid ausente e' contrato do
       * transporte de teclado e segue `missing-uuid`. */
      if (state.comboIndex > 0) {
        return { action: 'combat', emitted, targetId: creature.id, reason: 'await-pokemon-recovery' };
      }
      state.blocked.add('combo-without-uuid');
      return { action: 'combat', emitted, targetId: creature.id, reason: 'missing-uuid', blocked: [...state.blocked] };
    }
    send('talk', move, guard);
    state.comboIndex += 1;
    state.survivorRepeat = false;
    state.comboAt.use(now);
    /* Skill de dois tempos (ex.: Dig): segura o Revive ate' o dano resolver. */
    const lockMs = resolveSkillLockMs(combo, move);
    if (lockMs > 0) state.skillLockUntil = Math.max(state.skillLockUntil, now + lockMs);
    if (state.comboIndex === steps.length) {
      state.comboCompletedAt = now;
      state.comboPokemonName = telemetry.pokemonName;
      state.lastSkillCommand = { name: 'talk', parameter: move };
    }
    return { action: 'combo', emitted, targetId: creature.id, step: state.comboIndex, total: steps.length, perfect: perfectInfo };
  }

  return {
    step,
    pendingPerfectEmergency: telemetry => state.comboIndex === 0 && perfectHpEmergency(telemetry),
    healingAction,
    finishCombo,
    recordHealing(timestamp) { state.healAt.use(timestamp); },
    recordAttackDelivery,
    recordDispatch(name, parameter, timestamp) {
      if (name === 'hotkey') engine.recordDispatch(parameter, timestamp);
      if (name === 'attack') { state.attackAt.use(timestamp); state.attackDispatched = true; }
      if (name === 'talk' || name === 'combo' || name === 'hotkey') state.comboAt.use(timestamp);
      if (state.comboCompletedAt !== null && state.lastSkillCommand?.name === name
          && state.lastSkillCommand.parameter === parameter) state.comboCompletedAt = timestamp;
      /* Reforca a trava com o instante real do ACK (o `send` acima usa o
       * `now` do tick; o ACK pode chegar um pouco depois). */
      const lockMs = resolveSkillLockMs(combo, parameter);
      if (lockMs > 0 && Number.isFinite(timestamp)) {
        state.skillLockUntil = Math.max(state.skillLockUntil, timestamp + lockMs);
      }
    },
    /* Fim da janela de resolucao (Dig). 0/ausente = sem trava. Consumido pelo
     * frame-automation para nao disparar Revive/troca durante a skill. */
    skillLockUntil() { return state.skillLockUntil; },
    inspect(telemetry, { forceClear = false } = {}) {
      if (telemetry.creaturesAvailable === false) return [];
      if (forceClear) return nearbyThreats(telemetry);
      const player = { ...telemetry.position, name: telemetry.playerName };
      /* Alcance e Min Count contam a partir do POKEMON (referencePoint), igual ao
       * `tick`. Usar o treinador aqui fazia `wildCount` zerar quando os selvagens
       * estavam colados no pet mas longe do treinador (Perfect lure). */
      const origin = referencePoint(telemetry, player);
      return engine.filterCandidates(origin, wilds(telemetry), engineConfig());
    },
    clearTarget,
    restartCombo,
    reset() {
      state.attackDeadlines.clear();
      engine = new TargetEngine({}, { now: () => tickNow });
      clearTarget();
      Object.assign(state, { targetId: null, attackDispatched: false, comboIndex: 0, comboAt: new Cooldown(),
        bestTileStationarySeq: null, bestTileOrigin: null, bestTileTarget: null, bestTileOrderedSeq: null, bestTileTimedOutSeq: null, perfectLureSince: null, survivorRepeat: false,
        healAt: new Cooldown(), lureAt: new Cooldown(), attackAt: new Cooldown(), medicineAt: new Cooldown(),
        finishing: null, blocked: new Set(), skillLockUntil: 0 });
    },
    get state() { return { targetId: state.targetId, effectVerified: state.targetId !== null && state.effectVerified === true, comboIndex: state.comboIndex, comboCompletedAt: state.comboCompletedAt, comboPokemonName: state.comboPokemonName, blocked: [...state.blocked] }; },
  };
}

module.exports = { createTargetEngine, nativeComboWaitMs, ATTACK_RETRY_MS, SKILL_RETRY_MS, isShiny, effectiveFinishThreshold, findBestTile, countFreeSurrounding, countOuterFree, resolvePokestopHotkey, POKESTOP_TEXT, resolveSkillLockMs, nativeComboLockMs, DEFAULT_SKILL_LOCK_MS,
  selectCluster, clusterTargetFor, clusterConvergenceWaitMs, highestPriorityIds };
