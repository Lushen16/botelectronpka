'use strict';

const { createTargetEngine, isShiny, effectiveFinishThreshold, selectCluster, clusterTargetFor, highestPriorityIds } = require('./target-engine.cjs');
const { createHealerEngine, createSafeHealerCycle } = require('./healer-engine.cjs');
const { createFrameCapture } = require('./capture-engine.cjs');
const { createAlertsEngine } = require('./alerts-engine.cjs');
const { normalizeLuring, pickLureOrderTile, HOLD_TIMEOUT_MS, RELEASE_MS } = require('./lure-engine.cjs');
const { realPosition, distance, sameTile } = require('./shared.cjs');

const DYNAMIC_REGROUP_ORDER_MS = 450;
const DYNAMIC_REGROUP_RETRY_MS = 600;
const DYNAMIC_REGROUP_SECOND_MS = 2500;
const DYNAMIC_FOLLOW_ORDER_MS = 450;

/* FRENTE 2/3 — GUARDAS TEMPORAIS PARA JANELAS CURTAS.
 * Com telemetria de 5 s, contar AMOSTRAS e' equivalente a contar tempo
 * (2 amostras = 10 s). A 250 ms a equivalencia quebra: 2 amostras = 0,5 s
 * (mais rapido que a troca de Pokemon de ~550 ms) e 3 amostras = 0,75 s,
 * o que dispara desconexao falsa num mini-soluco. Quando `intervalMs` e'
 * conhecido e menor que 2000 ms, os disjuntores passam a exigir uma janela
 * MINIMA DE RELOGIO alem da contagem de amostras. Com `intervalMs >= 2000`
 * ou ausente, o comportamento e' 100% o anterior. */
const SHORT_INTERVAL_THRESHOLD_MS = 2000;
const EMERGENCY_NEAR_MIN_MS = 1000;
const EMERGENCY_STREAK_MIN_MS = 2000;
const MISSING_OUTAGE_MIN_MS = 6000;
const PLAYER_DOWN_MIN_MS = 2000;
const NORMAL_REVIVE_SUPPRESS_MS = 1000;
const POST_REVIVE_MIN_MS = 1000;

function isShortInterval(raw) {
  return Number.isFinite(raw?.intervalMs) && raw.intervalMs < SHORT_INTERVAL_THRESHOLD_MS;
}

function perception(raw) {
  const available = raw?.creaturesAvailable === true && Array.isArray(raw.creatures);
  const creatures = available ? raw.creatures.filter(Boolean).map(creature => {
    const family = creature.id >>> 28;
    const isOwnPokemon = family === 8 || creature.ownPokemon === true || creature.isOwnPokemon === true
      || creature.type === 3 || creature.creatureType === 3;
    const isPlayer = creature.is_player === true || family === 1 || creature.id === raw.player?.id || creature.type === 0;
    const healthPercent = creature.healthPercent === undefined ? creature.hp : creature.healthPercent;
    return { ...creature, creatureType: creature.type, healthPercent, healthUnknown: healthPercent === null,
      isOwnPokemon, is_player: isPlayer, canAttack: creature.type === 1 && !isPlayer && !isOwnPokemon && creature.canAttack !== false };
  }) : [];
  const own = raw?.ownPokemon ?? creatures.find(creature => creature.isOwnPokemon);
  return { ...raw, creatures, creaturesAvailable: available, playerId: raw?.player?.id,
    playerName: raw?.player?.name, position: raw?.player?.pos ?? raw?.position,
    ownPokemon: own && { ...own, healthPercent: own.healthPercent === undefined ? own.hp : own.healthPercent },
    pokemonName: own?.name ?? raw?.pokemonName };
}

function createFrameAutomation(config = {}, modulos, options = {}) {
  const somenteWalker = modulos?.length === 1 && modulos[0] === 'walker';
  const combateAtivo = !modulos || modulos.includes('target');
  const healerActive = !modulos || modulos.includes('healer');
  const target = createTargetEngine(config, { mapProvider: options.mapProvider });
  const healer = createHealerEngine({ ...config, healer: healerActive ? config.healer : {},
    hoenn: { ...config.hoenn, potionHpPercent: 0 } }, { switchBeforeHeal: true });
  const safeHealer = createSafeHealerCycle(healerActive ? config : {});
  const capture = createFrameCapture(config, { random: options.random });
  const alerts = createAlertsEngine(config);
  const hoenn = config.hoenn ?? {}, settings = config.target ?? {};
  const luring = normalizeLuring(config);
  let identity, lastSeq, lastNow = -Infinity, fighting, emptySince, revive, potionAt, finished;
  /* Bootstrap do AutoCombo na ATIVACAO da sessao de combate (sem spam por
   * alvo). `autocomboBootstrapped` trava por sessao; `autocomboPending` agenda
   * disparos extras (2x, ~500 ms). Ver `combatBootstrap()`. */
  let autocomboBootstrapped = false;
  let autocomboPending = 0;
  let autocomboNextAt = 0;
  let availability, missingFrames = 0, missingSeq = null;
  /* FRENTE 2/3: relogio da primeira amostra ausente. So' usado quando a
   * telemetria e' curta (< 2000 ms), para exigir 6 s reais antes de declarar
   * desconexao. Persiste atraves do reset interno por interrupcao (a cada
   * amostra ausente o tick volta `interrupted`); so' zera quando a telemetria
   * volta ou no reset publico. */
  let missingSinceMs = null;
  let postReviveSeq = null, postBestTileSeq = null;
  /* FRENTE 2/3: instante em que `postReviveSeq`/`postBestTileSeq` foi armado.
   * Em janela curta a espera pos-Revive/Best Tile nao pode durar 1 frame de
   * 250 ms; exigimos uma janela minima de relogio antes de limpar. */
  let postReviveSinceMs = null;
  let postBestTileSinceMs = null;
  /* PLAYER-DOWN em 2 ZEROS: o 1º `healthPercent === 0` do TREINADOR pode ser
   * leitura espuria (amostra em transicao / perda de pacote). No 1º zero so'
   * SEGURA (pauseWalker) sem resetar combate/Healer; so' no 2º zero em amostras
   * consecutivas da MESMA identidade confirma `player-down` e reseta. Voltar HP
   * > 0 na amostra seguinte retoma normalmente. */
  let playerDownSeq = null;
  let playerDownPendingPos = null;
  let defensivePending = false;
  /* FRENTE 2/3: relogio do primeiro zero de HP do treinador e do primeiro
   * frame ausente do summon. So' usados em janela curta. */
  let playerDownSinceMs = null;
  let emergencyNullSinceMs = null;
  /* FALSO-POSITIVO POS-REVIVE NORMAL: logo apos um Revive normal (ACK positivo
   * com summon vivo), a amostra N+1 costuma vir com hp/pos null durante a
   * animacao de recolher/re-invocar. Sem saber disso, a regra de proximidade
   * disparava `emergency-revive` (86 casos na maratona). Guarda o `seq` do ACK
   * do Revive normal; suprime SO' o atalho de proximidade em N+1 (uso unico). */
  let normalReviveAckSeq = null;
  /* FRENTE 2/3: instante do ACK do Revive normal. Em janela curta a supressao
   * pode durar apenas 250 ms; guardamos o instante para exigir a janela
   * minima NORMAL_REVIVE_SUPPRESS_MS (sem travar se o summon voltar vivo). */
  let normalReviveSuppressUntilMs = null;
  /* EMERGENCY REVIVE (summon morreu durante a hunt). Estado:
   *   - emergencyAttempts: disparos de Revive ja feitos sem o summon voltar;
   *   - emergencySentSeq: ultimo `seq` em que disparamos (no maximo 1/amostra);
   *   - emergencyNullStreak: amostras consecutivas (seq distintos) sem summon;
   *   - emergencyLastNear: o summon estava perto (<= EMERGENCY_NEAR_SQM) na
   *     amostra anterior -> dispensa a 2a amostra no fallback por ausencia.
   * Disjuntor: EMERGENCY_MAX_ATTEMPTS disparos; depois entra em
   * `emergency-revive-exhausted` sem spamar. Reseta quando o summon reaparece. */
  const EMERGENCY_MAX_ATTEMPTS = 3;
  const EMERGENCY_NEAR_SQM = 5;
  let emergencyAttempts = 0;
  let emergencySentSeq = null;
  let emergencyNullStreak = 0;
  let emergencyLastNear = false;
  /* So' consideramos "summon morreu/sumiu" se ele JA' foi visto vivo antes.
   * Sem isso, configuracoes/testes sem summon no frame (combate puro, ou
   * perfil que nunca trouxe ownPokemon) disparariam Revive a toa. HP<=0
   * explicito continua disparando mesmo na 1a amostra. */
  let summonSeenAlive = false;
  /* Ultimo `seq` em que um `attack` foi despachado. Em modo chain (amostras a
   * cada ~5 s), ticks de relogio dentro da MESMA janela avancam passos
   * temporizados (combo/medicine/revive) sem nova amostra, mas NAO re-atacam o
   * mesmo frame — o alvo ja' foi golpeado neste `seq`. */
  let lastAttackSeq = null;
  /* Acompanhamento do Pokemon (luring). Ver `pokemonFollow`. */
  let luringHold = false;
  let luringHoldSince = null;
  let luringReleaseUntil = 0;
  let dynamicRegrouping = false;
  let leashHolding = false;
  let lastFollowOrderAt = -Infinity;
  /* Deduplicacao de `order`: guarda destino + amostra do ultimo order emitido.
   * Sem isso, em hold/lure-pace sem nova leitura o follow reenvia o MESMO
   * destino a cada ~450 ms (medido: 9-10 cliques por janela de 5 s, o "Dugtrio,
   * move!" empilhado). */
  let lastOrderTileKey = null;
  let lastOrderSeq = null;
  /* `sampleSeq` do ultimo order de follow/regroup emitido. Em modo chain a
   * projecao avanca por tick dentro da MESMA amostra e o destino recalculado
   * muda, furando o dedupe por destino. Travar por seq garante 1 `order` por
   * amostra de telemetria (o log 2cf89f8 media 9-11/janela). */
  let lastFollowOrderSeq = null;
  let lastRegroupOrderSeq = null;
  let lastRegroupOrderAt = -Infinity;
  let regroupOrdersInSeq = 0;
  let lastLeashDist = null;
  let freshPausedWalker = false;
  let lastPokemonFollow = null;
  function recordComboDispatched(dispatchedAt, commandName, parameter) {
    if (!Number.isFinite(dispatchedAt)) return;
    const mapped = commandName === 'potion' ? 'hotkey' : commandName;
    if (mapped === 'hotkey' || mapped === 'talk' || mapped === 'combo') {
      target.recordDispatch(mapped, parameter, dispatchedAt);
    }
    if (revive && revive.sent === null) {
      let nextDue = dispatchedAt + (revive.interval ?? Math.max(0, settings.autoRevive?.interval ?? 1500));
      /* Skill de dois tempos (Dig): nao deixa o Revive disparar antes do dano
       * resolver. `target.skillLockUntil()` ja' foi atualizado pelo
       * `recordDispatch` acima. */
      const lockUntil = typeof target.skillLockUntil === 'function' ? target.skillLockUntil() : 0;
      if (Number.isFinite(lockUntil) && lockUntil > nextDue) nextDue = lockUntil;
      if (nextDue > revive.due) revive.due = nextDue;
    }
  }
  const isBoxTile = frame => hoenn.forceBox === true
    && Boolean(config.walker?.waypoints?.some(point => point.action === 'box' && sameTile(frame.position, point.pos)));
  const postReviveObservation = (curSeq, curRevive) =>
    !Number.isInteger(curSeq) || !Number.isInteger(curRevive?.sentSeq) || curSeq > curRevive.sentSeq;
  /* `due` do Revive = agora + intervalo, mas nunca antes do fim da janela de
   * resolucao de uma skill de dois tempos (Dig). Sem trava configurada,
   * `skillLockUntil()` e 0 e o comportamento e' identico ao anterior. */
  function reviveDue(now, interval) {
    const lockUntil = typeof target.skillLockUntil === 'function' ? target.skillLockUntil() : 0;
    const base = now + interval;
    return Number.isFinite(lockUntil) && lockUntil > base ? lockUntil : base;
  }
  function resetFight() {
    target.reset(); fighting = false; emptySince = null; revive = null;
    postReviveSeq = null; postBestTileSeq = null; finished = new Set();
    postReviveSinceMs = null; postBestTileSinceMs = null;
  }
  function queueDefensiveMode(frame, orders) {
    if (combateAtivo && fighting
        && (settings.combatStanceAuto?.enabled === true || hoenn.autoStance === true)) {
      defensivePending = !(frame.ownPokemon?.healthPercent > 0);
      if (!defensivePending) orders.push({ name: 'talk', parameter: '#s defensive' });
    }
  }
  /* Bootstrap do AutoCombo: dispara `!autocombo` 1x (ou 2x com ~500 ms) na
   * ATIVACAO da sessao de combate — nao a cada alvo. So' vale no combo nativo
   * (`useNativeSequence`). Padrao 1: `!autocombo` pode ser TOGGLE no servidor;
   * 2 so' e' seguro se o servidor nao tratar como liga/desliga. */
  const AUTOCOMBO_BOOTSTRAP_GAP_MS = 500;
  function bootstrapCount() {
    const raw = settings.combo?.autocomboBootstrap;
    const n = Number.isInteger(raw) ? raw : 1;
    return Math.max(0, Math.min(2, n));
  }
  function bootstrapEnabled() {
    const combo = settings.combo || {};
    /* Bootstrap = "armar" o AutoCombo do jogo UMA vez na ativacao. So' faz
     * sentido quando cada combo usa a TECLA do AutoCombo (`nativeHotkey`): ai'
     * o jogo precisa do `!autocombo` inicial para entrar no modo automatico.
     * No modo texto (sem nativeHotkey) o proprio combo ja' manda `!autocombo`
     * a cada alvo — repetir na ativacao seria duplicar. */
    const nativeHotkey = (typeof combo.nativeHotkey === 'string' && combo.nativeHotkey.trim())
      || (typeof combo.hotkey === 'string' && combo.hotkey.trim());
    return combo.enabled === true && combo.useNativeSequence === true
      && Boolean(nativeHotkey) && bootstrapCount() > 0;
  }
  function combatBootstrap(output, orders) {
    const count = bootstrapCount();
    if (!bootstrapEnabled()) return;
    if (!autocomboBootstrapped) {
      autocomboBootstrapped = true;
      output.command('combo', '!autocombo');
      const hotkeyIndex = orders.findIndex(order => order.name === 'potion' && order.parameter ===
        (settings.combo.nativeHotkey || settings.combo.hotkey).trim());
      if (hotkeyIndex >= 0) orders.splice(hotkeyIndex, 0, orders.pop());
      autocomboPending = count - 1;
      autocomboNextAt = lastNow + AUTOCOMBO_BOOTSTRAP_GAP_MS;
      return;
    }
    if (autocomboPending > 0 && lastNow >= autocomboNextAt) {
      output.command('combo', '!autocombo');
      autocomboPending -= 1;
      autocomboNextAt = lastNow + AUTOCOMBO_BOOTSTRAP_GAP_MS;
    }
  }
  function interrupt({ preserveHealing = false } = {}) {
    defensivePending = false;
    resetFight();
    healer.reset();
    if (!preserveHealing) safeHealer.reset();
    capture.reset();
    potionAt = -Infinity;
    luringHold = false;
    luringHoldSince = null;
    luringReleaseUntil = 0;
    dynamicRegrouping = false;
    leashHolding = false;
    lastFollowOrderAt = -Infinity;
    lastRegroupOrderAt = -Infinity;
    lastOrderTileKey = null;
    lastOrderSeq = null;
    lastFollowOrderSeq = null;
    lastRegroupOrderSeq = null;
    regroupOrdersInSeq = 0;
    lastLeashDist = null;
    freshPausedWalker = false;
  }
  function reset() {
    interrupt();
    identity = null; lastSeq = null; availability = null;
    lastAttackSeq = null;
    autocomboBootstrapped = false; autocomboPending = 0; autocomboNextAt = 0;
    emergencyAttempts = 0; emergencySentSeq = null; emergencyNullStreak = 0; emergencyLastNear = false;
    summonSeenAlive = false;
    playerDownSeq = null;
    playerDownSinceMs = null;
    playerDownPendingPos = null;
    emergencyNullSinceMs = null;
    normalReviveAckSeq = null;
    normalReviveSuppressUntilMs = null;
    /* NOTA: `missingSinceMs` NAO zera aqui. Cada amostra ausente cai no ramo
     * `interrupted`, que chama `reset()`; zerar apagaria o inicio da janela de
     * 6 s a cada frame. Ele e' zerado quando a telemetria volta e no reset
     * publico. */
  }
  /* Acompanhamento do Pokemon (luring). Usa `target.luring` (ver lure-engine):
   *   - modo `distance` (`enabled`): segura o Walker se o Pokemon/player se
   *     afastar alem de `maxDistance` ate' reagrupar.
   *   - modo `dynamic` (`frontEnabled`): segura o Walker quando o Pokemon fica
   *     para tras durante a lure (frontRegroupMargin/Steps).
   * Sem criaturas (`creaturesAvailable:false`) o status e' honesto `Blind`.
   * O controle e' por POSICAO (nao emite `chase`, que a DLL nao implementa). */
  /* O Pokemon esta' ADIANTE do player na direcao do corredor? Se sim, andar
   * em frente APROXIMA o summon — entao NAO pausar (a pausa era o defeito:
   * mandar o Pokemon pra frente travava o Walker). Usa so' a lista de tiles
   * `corridorAhead` (proximos 3 do Walker), ja' lida na amostra normal. Sem
   * corredor (Walker parado/desligado) devolve false -> mantem o comportamento
   * de segurar por distancia das versoes anteriores. */
  function petAheadOfCorridor(player, pet, corridorAhead) {
    if (!Array.isArray(corridorAhead) || !corridorAhead.length) return false;
    if (!realPosition(player) || !realPosition(pet)) return false;
    const ahead = corridorAhead.filter(p => realPosition(p) && p.z === player.z);
    if (!ahead.length) return false;
    // O summon esta' "a frente" se esta' tao perto (ou mais) do proximo tile do
    // corredor quanto o player: caminhar ate' esse tile aproxima o summon.
    const lead = ahead[ahead.length - 1];
    const playerToLead = distance(player, lead);
    return distance(pet, lead) <= playerToLead;
  }
  function computePokemonFollow(frame, now, { updateTimers = true, corridorAhead = null } = {}) {
    const base = { mode: luring.mode, status: 'off', distance: null, pos: null,
      holdWalker: false, waitingPokemon: false, reason: null };
    if (luring.mode === 'off') {
      if (updateTimers) { luringHoldSince = null; luringReleaseUntil = 0; dynamicRegrouping = false; leashHolding = false; lastLeashDist = null; }
      return base;
    }
    if (frame.creaturesAvailable !== true) {
      if (updateTimers) { luringHoldSince = null; luringReleaseUntil = 0; dynamicRegrouping = false; leashHolding = false; lastLeashDist = null; }
      return { ...base, status: 'Blind', waitingPokemon: true, reason: 'creatures-unavailable' };
    }
    const pet = frame.ownPokemon && realPosition(frame.ownPokemon.pos) ? frame.ownPokemon.pos : null;
    if (!pet) {
      if (updateTimers) { luringHoldSince = null; luringReleaseUntil = 0; dynamicRegrouping = false; leashHolding = false; lastLeashDist = null; }
      return { ...base, status: 'no-pokemon', waitingPokemon: true, reason: 'no-pokemon' };
    }
    const anchor = realPosition(frame.position) ? frame.position : pet;
    const range = distance(anchor, pet);
    /* Se o summon esta' a frente, no sentido do corredor, caminhar FECHA o
     * distanciamento: nunca segurar por causa dele. */
    const petAhead = petAheadOfCorridor(anchor, pet, corridorAhead);
    const follow = { ...base, pos: { ...pet }, distance: range, petAhead };
    const holdOrRelease = (status, reason) => {
      if (!updateTimers) return { ...follow, status, holdWalker: true, waitingPokemon: true, reason };
      if (now < luringReleaseUntil) return { ...follow, status: 'release', holdWalker: false, reason: 'release' };
      if (luringHoldSince === null) luringHoldSince = now;
      if (now - luringHoldSince >= HOLD_TIMEOUT_MS) {
        luringHoldSince = null;
        lastLeashDist = null;
        luringReleaseUntil = now + RELEASE_MS;
        return { ...follow, status: 'release', holdWalker: false, reason: 'release' };
      }
      return { ...follow, status, holdWalker: true, waitingPokemon: true, reason };
    };
    /* Coleira explicita (quando `leashMaxSqm`/`leashResumeSqm` configurados):
     * comanda o "segurar por distancia" em QUALQUER modo, com histerese. So'
     * segura quando o summon esta' ATRAS alem de `leashMaxSqm` (petAhead nunca
     * segura) e solta em `<= leashResumeSqm`. */
    if (luring.leashExplicit && luring.mode === 'distance') {
      const maxS = luring.leashMaxSqm;
      const resumeS = luring.leashResumeSqm;
      if (leashHolding) {
        if (range <= resumeS || petAhead) {
          if (updateTimers) { leashHolding = false; luringHoldSince = null; lastLeashDist = null; }
          return { ...follow, status: 'in-range', reason: 'leash-release' };
        }
        if (updateTimers) {
          if (lastLeashDist !== null && range < lastLeashDist) luringHoldSince = now;
          lastLeashDist = range;
        }
        const held = holdOrRelease('leash', 'leash');
        return held;
      }
      if (range > maxS && !petAhead) {
        if (updateTimers) { leashHolding = true; lastLeashDist = range; }
        const held = holdOrRelease('leash', 'leash');
        return held;
      }
      if (updateTimers) { leashHolding = false; lastLeashDist = null; }
      return { ...follow, status: 'in-range', reason: petAhead ? 'pet-ahead' : undefined };
    }
    if (luring.mode === 'distance') {
      if (range <= luring.maxDistance) {
        if (updateTimers) luringHoldSince = null;
        return { ...follow, status: 'in-range' };
      }
      /* Summon a frente (no corredor): continuar andando aproxima -> nao segura. */
      if (petAhead) return { ...follow, status: 'in-range', reason: 'pet-ahead' };
      return holdOrRelease('holding', 'distance');
    }
    if (luring.mode === 'dynamic') {
      /* DYNAMIC LURE = o personagem NAO para para "recuperar" o Pokemon. Ele
       * segue andando e o bot manda `order` (follow) para o summon ir A FRENTE
       * acompanhar. So' pausa pela COLEIRA (pet ficou para TRAS alem de
       * `leashMaxSqm`), com histerese em `leashResumeSqm`.
       *
       * `releaseDist`/`recoverDist` abaixo continuam alimentando a ESCOLHA do
       * tile de follow (empurrar 1 SQM vs 3 SQM a frente), NAO a pausa. */
      const releaseDist = Math.min(luring.frontRegroupSteps, luring.frontRegroupMargin - 1);
      const dynFollow = { ...follow, recoverDist: luring.frontRegroupMargin, releaseDist };
      const maxS = luring.leashMaxSqm;
      const resumeS = luring.leashResumeSqm;
      if (leashHolding) {
        if (range <= resumeS || petAhead) {
          if (updateTimers) { leashHolding = false; luringHoldSince = null; lastLeashDist = null; }
          return { ...dynFollow, status: 'in-range', reason: 'leash-release' };
        }
        if (updateTimers) {
          if (lastLeashDist !== null && range < lastLeashDist) luringHoldSince = now;
          lastLeashDist = range;
        }
        return { ...holdOrRelease('leash', 'leash'), recoverDist: luring.frontRegroupMargin, releaseDist };
      }
      if (range > maxS && !petAhead) {
        if (updateTimers) { leashHolding = true; lastLeashDist = range; }
        return { ...holdOrRelease('leash', 'leash'), recoverDist: luring.frontRegroupMargin, releaseDist };
      }
      if (updateTimers) { leashHolding = false; lastLeashDist = null; }
      return { ...dynFollow, status: 'in-range', reason: petAhead ? 'pet-ahead' : undefined };
    }
    // random: nao segura por acompanhamento
    return { ...follow, status: 'random' };
  }
  reset();
  /* Passo TEMPORIZADO dentro da mesma janela (amostra repetida no chain).
   * Avanca SOMENTE o que e' disparado por relogio `now`, nunca por nova
   * observacao de frame:
   *   - autoRevive: a espera (`revive-delay`), o envio do potion e o
   *     `await-pokemon` (1500/3000 ms) progridem por `now`;
   *   - combo: o timer `comboAt` (stepDelay) libera o proximo `talk`;
   *   - medicine tem seu proprio cooldown dentro do healer.
   * `attack` NUNCA e' re-despachado no mesmo `seq` (lastAttackSeq).
   * Retorna `null` quando nao ha' nada temporizado a fazer (o chamador decide
   * manter `await-frame`). */
  function runTimedStep(frame, seq, now, buildResult) {
    if (frame.healthPercent === 0) return null;
    const orders = [];
    const output = { command(name, parameter, extra) {
      if (name === 'order') return; // nunca re-ordena BestTile no mesmo frame
      if (name === 'attack') {
        if (lastAttackSeq === seq || !extra?.pos) return;
        orders.push({ name: 'attack', parameter: { x: extra.pos.x, y: extra.pos.y } });
        return;
      }
      orders.push({ name: name === 'combo' ? 'talk' : name === 'hotkey' ? 'potion' : name, parameter });
    } };
    /* autoRevive temporizado (waitForPokemon: 1500/3000 ms por now). */
    if (revive) {
      const rule = settings.autoRevive;
      if (now < revive.due) return buildResult('revive-delay', true, orders);
      if (revive.sent === null) {
        output.command('potion', rule.hotkey); revive.sent = now;
        revive.sentSeq = Number.isInteger(seq) ? seq : null;
        return buildResult('revive', true, orders);
      }
      const confirmed = postReviveObservation(seq, revive)
        && frame.ownPokemon?.healthPercent > 0 && frame.ownPokemon?.name === revive.name;
      if (rule.waitForPokemon && !confirmed && now - revive.sent < (hoenn.pokeReadyTimeoutMs ?? 3000)) {
        return buildResult('await-pokemon', true, orders);
      }
      const sentSeq = revive.sentSeq;
      const comboSeq = revive.comboSeq;
      revive = null;
      const comboFinished = target.finishCombo(frame, { forceClear: safeHealer.clearing });
      const freshPostCombo = !Number.isInteger(comboSeq) || (Number.isInteger(seq) && seq > comboSeq);
      if (comboFinished && freshPostCombo) {
        queueDefensiveMode(frame, orders);
        fighting = false;
        emptySince = null;
        postReviveSeq = null;
        finished = new Set(target.inspect(frame).map(creature => creature.id));
        return buildResult('revive-finished', false, orders, { pokemonObserved: Boolean(confirmed), finishedCombat: true });
      }
      if (Number.isInteger(sentSeq) && (!Number.isInteger(seq) || seq <= sentSeq)) {
        postReviveSeq = sentSeq;
        postReviveSinceMs = now;
      }
      return buildResult('revive-finished', postReviveSeq !== null, orders, { pokemonObserved: Boolean(confirmed) });
    }
    if (postReviveSeq !== null && (!Number.isInteger(seq) || seq <= postReviveSeq
        || (shortInterval && postReviveSinceMs !== null && now - postReviveSinceMs < POST_REVIVE_MIN_MS))) {
      return buildResult('await-post-revive', true, orders);
    }
    /* NAO bloquear o passo temporizado inteiro so' porque enviamos um `order`
     * de Best Tile nesta amostra. O `target.step` abaixo roda com
     * `suppressOrder: true`, entao NAO reenvia `order` duplicado, mas o
     * timeout de Best Tile (2500 ms) e a convergencia do cluster podem
     * progredir DENTRO da mesma `sampleSeq` (sem tratar ETA/ACK como chegada
     * confirmada — so' a posicao observada/fisica do summon conta). */
    /* Combo temporizado: reusa o motor de alvo, que so' libera a proxima skill
     * quando `now` passa do stepDelay. `attack` nao e' despachado nem contado
     * como tentativa em passo temporizado (`suppressAttack: true`). */
    if ((combateAtivo || safeHealer.clearing) && frame.creaturesAvailable && fighting) {
      const fight = target.step(frame, output, now, { frameCommands: true, inCombat: true,
        forceClear: safeHealer.clearing,
        boxMode: isBoxTile(frame), suppressAttack: lastAttackSeq === seq, suppressOrder: true,
        allowPerfectLureTimeout: !isBoxTile(frame), map: options.mapProvider?.() });
      // O primeiro combo pode começar entre amostras após a espera do Perfect ou PokeStop.
      if (fight.action === 'combo' || (autocomboBootstrapped && autocomboPending > 0)) combatBootstrap(output, orders);
      if (orders.some(order => order.name === 'attack')) {
        lastAttackSeq = seq;
        target.recordAttackDelivery(target.state.targetId, frame, now, true);
      }
      if (orders.length) {
        fighting = fight.action !== 'idle' && fight.action !== 'luring';
        if (target.state.comboCompletedAt === now && settings.autoRevive?.enabled && settings.autoRevive.hotkey) {
          const interval = Math.max(0, settings.autoRevive.interval ?? 1500);
          revive = { due: reviveDue(now, interval), interval, name: frame.pokemonName, sent: null, comboSeq: Number.isInteger(seq) ? seq : null };
        } else if (fight.reason === 'combo-done') target.finishCombo(frame, { forceClear: safeHealer.clearing });
        return buildResult(fight.reason ?? fight.action, true, orders, { perfect: fight.perfect || null });
      }
      fighting = fight.action !== 'idle' && fight.action !== 'luring';
      if (['waiting-perfect-lure', 'best-tile-wait', 'best-tile-order'].includes(fight.reason)) {
        return buildResult(fight.reason, true, orders, { perfect: fight.perfect || null });
      }
    }
    return null;
  }
  /* EMERGENCY REVIVE — avalia se o summon do jogador morreu/sumiu e precisa de
   * Revive. Retorna:
   *   { fire: true }   -> dispara Revive agora (hold walker, 1 por seq);
   *   { exhausted: true } -> disjuntor estourou (nao dispara, sinaliza);
   *   null             -> nada a fazer.
   *
   * Regras (ver cabeçalho de estado):
   *  1. so' com autoRevive habilitado + hotkey valida (mesmo canal do combo);
   *  2. HP do summon <= 0 na amostra -> dispara na hora (fora de ciclo de revive);
   *  3. fallback ownPos ausente: NUNCA durante skillLockUntil (Dig), NUNCA em
   *     ciclo revive-delay/revive/revive-finished/await-post-revive; se o summon
   *     estava perto em combate/parado -> 1a amostra; se o jogador se deslocava
   *     rapido (off-screen transitorio, seq 166) -> exige 2 seqs consecutivos. */
  function evaluateEmergencyRevive(frame, seq, now, shortInterval = false) {
    const rule = settings.autoRevive;
    if (!rule || rule.enabled !== true || typeof rule.hotkey !== 'string' || !rule.hotkey.trim()) return null;
    // Nunca durante um ciclo de revive do combo.
    if (revive || postReviveSeq !== null) return null;
    /* Amostra logo apos um Revive NORMAL (ACK). Uso unico: N+1 suprime o atalho
     * de proximidade; consome o marcador na primeira amostra mais nova. Em
     * janela curta, a supressao por proximidade vale ate' NORMAL_REVIVE_SUPPRESS_MS
     * desde o ACK (1 frame de 250 ms nao cobre a animacao de re-invocar). */
    let immediatePostNormalRevive = false;
    if (normalReviveAckSeq !== null && (!Number.isInteger(seq) || seq > normalReviveAckSeq)) {
      immediatePostNormalRevive = Number.isInteger(seq) && seq === normalReviveAckSeq + 1;
      normalReviveAckSeq = null;
    }
    /* FRENTE 2/3: em janela curta, N+1 pode chegar 250 ms depois do ACK e a
     * animacao de re-invocar dura mais. Mantem a supressao por proximidade ate'
     * NORMAL_REVIVE_SUPPRESS_MS desde o ACK, cobrindo N+1 e N+2. Se o summon
     * ja' voltou vivo, o ramo abaixo reseta tudo (nao trava a hunt). */
    if (normalReviveSuppressUntilMs !== null) {
      if (shortInterval && now < normalReviveSuppressUntilMs) immediatePostNormalRevive = true;
      else normalReviveSuppressUntilMs = null;
    }
    const summon = frame.ownPokemon;
    const summonHp = summon && Number.isFinite(summon.healthPercent) ? summon.healthPercent : null;
    const hasHp = summonHp !== null;
    const summonPos = summon && realPosition(summon.pos) ? summon.pos : null;
    const absent = !summonPos;

    if (!absent && hasHp && summonHp > 0) {
      // Summon vivo e visivel: reseta tudo.
      summonSeenAlive = true;
      emergencyAttempts = 0; emergencySentSeq = null; emergencyNullStreak = 0;
      emergencyLastNear = false;
      normalReviveAckSeq = null;
      normalReviveSuppressUntilMs = null;
      emergencyNullSinceMs = null;
      return null;
    }

    // Disjuntor: nao spamma depois de N tentativas sem retorno.
    if (emergencyAttempts >= EMERGENCY_MAX_ATTEMPTS) {
      return { exhausted: true };
    }
    // No maximo 1 disparo por amostra (seq) — evita spam no mesmo frame.
    if (Number.isInteger(seq) && seq === emergencySentSeq) return null;

    // HP <= 0 explicito: dispara sem guardas de off-screen.
    if (hasHp && summonHp <= 0) {
      return { fire: true };
    }

    // Fallback por ausencia (sem posicao e sem HP conhecido).
    if (!absent) { emergencyNullSinceMs = null; return null; }
    // Sem summon JA' visto vivo, nao ha' como saber se morreu — nao dispara
    // (evita falso positivo em config/teste sem summon no frame).
    if (!summonSeenAlive) return null;
    // Dig / skill de dois tempos pode esconder o summon: nao dispara.
    const lockUntil = typeof target.skillLockUntil === 'function' ? target.skillLockUntil() : 0;
    if (Number.isFinite(lockUntil) && now < lockUntil) return null;

    /* FRENTE 2/3: relogio desde a 1a amostra ausente. Em janela curta uma
     * troca de Pokemon (~550 ms) cabe em 2 frames de 250 ms; exigir tempo
     * real evita o falso Revive. Registra no 1o ausente (null). */
    if (emergencyNullSinceMs === null) emergencyNullSinceMs = now;
    const nullAgeMs = now - emergencyNullSinceMs;

    // Off-screen transitorio: conta amostras consecutivas (seq distintos).
    emergencyNullStreak += 1;
    const lastPos = lastKnownPlayerPos;
    const moved = lastPos && realPosition(frame.position)
      ? distance(lastPos, frame.position) : 0;
    const movingFast = moved > 3;
    // Perto em combate/parado na amostra anterior -> libera na 1a. EXCETO na
    // amostra N+1 de um Revive normal (summon em animacao recolher/re-invocar)
    // e EXCETO em janela curta antes de EMERGENCY_NEAR_MIN_MS.
    if (emergencyLastNear && !movingFast && !immediatePostNormalRevive) {
      if (!shortInterval || nullAgeMs >= EMERGENCY_NEAR_MIN_MS) return { fire: true };
    }
    // Caso contrario exige 2 amostras consecutivas (e, em janela curta, 2 s).
    if (emergencyNullStreak >= 2) {
      if (!shortInterval || nullAgeMs >= EMERGENCY_STREAK_MIN_MS) return { fire: true };
    }
    return null;
  }
  let lastKnownPlayerPos = null;
  /* PLAYER-DOWN em 2 ZEROS. Retorna `{ confirm }`:
   *   - 1º zero (ou SEQ repetido do mesmo zero): `confirm:false` (so' segura);
   *   - 2º zero em SEQ distinto: `confirm:true` (reset + `player-down`).
   * `seq` ausente (simulacao sem tick): trata cada chamada como amostra nova,
   * entao confirma no 2º zero — comportamento deterministico.
   * FRENTE 2/3: em janela curta, exige tambem PLAYER_DOWN_MIN_MS reais desde o
   * 1º zero, para nao confirmar com 2 frames de 250 ms (0,5 s). */
  function playerDownState(seq, now, shortInterval, position) {
    if (playerDownSeq === null) playerDownPendingPos = { ...position };
    const distinctSample = !Number.isInteger(seq) || !Number.isInteger(playerDownSeq) || seq > playerDownSeq;
    if (playerDownSinceMs === null) playerDownSinceMs = now;
    if (playerDownSeq === null || distinctSample) {
      if (playerDownSeq !== null && distinctSample) {
        if (shortInterval && now - playerDownSinceMs < PLAYER_DOWN_MIN_MS) return { confirm: false };
        return { confirm: true };
      }
      playerDownSeq = Number.isInteger(seq) ? seq : null;
      /* Sem seq, `playerDownSeq` fica null; usa um marcador -1 para lembrar o
       * 1º zero e confirmar no proximo tick. */
      if (!Number.isInteger(seq)) playerDownSeq = -1;
      return { confirm: false };
    }
    return { confirm: false };
  }
  function tick(snapshot, now, context = {}) {
    if (!Number.isFinite(now) || now < lastNow) throw RangeError('Expected a monotonic clock');
    lastNow = now;
    const raw = snapshot?.telemetry;
    const frame = perception(raw);
    const orders = [];
    const seq = raw?.seq ?? raw?.tick;
    const shortInterval = isShortInterval(raw);
    const missing = !raw?.player;
    const session = missing ? null : JSON.stringify([snapshot.pid, frame.playerId, raw.mapId, frame.position?.z]);
    let monitor = { actions: [], states: alerts.states };
    if (missing) {
      if (missingSinceMs === null) missingSinceMs = now;
      if (!Number.isInteger(seq) || (seq > (missingSeq ?? -Infinity) && seq > (lastSeq ?? -Infinity))) {
        missingFrames++; missingSeq = seq ?? null;
      }
      /* Em janela curta, 3 amostras a 250 ms = 0,75 s: um mini-soluco viraria
       * desconexao falsa. Exige tambem 6 s reais desde a 1a amostra ausente. */
      const outageWindowMet = !isShortInterval(raw) || (missingSinceMs !== null
        && now - missingSinceMs >= MISSING_OUTAGE_MIN_MS);
      if (missingFrames >= 3 && outageWindowMet) {
        monitor = alerts.step({ online: false, confirmedOutage: true }, { creaturesAvailable: false }, now);
      }
    } else if (!Number.isInteger(seq) || lastSeq === null || seq > lastSeq || identity !== session) {
      missingFrames = 0; missingSeq = null; missingSinceMs = null;
      monitor = alerts.step(snapshot, frame, now);
    }
    const maybeEmitLureOrder = (pokemonFollow, repeated) => {
      if (luring.mode !== 'dynamic' && luring.mode !== 'distance') return;
      if (options.canOrder === false || frame.creaturesAvailable !== true) return;
      if (!realPosition(frame.position) || !frame.ownPokemon || !realPosition(frame.ownPokemon.pos)) return;
      if (frame.ownPokemon.pos.z !== frame.position.z) return;
      if (fighting || revive || postReviveSeq !== null || postBestTileSeq !== null) return;
      const map = options.mapProvider?.() || null;
      const wilds = frame.creatures.filter(c => c && c.canAttack === true && c.healthPercent !== 0);
      if (pokemonFollow.holdWalker === true) {
        const minGap = repeated ? DYNAMIC_REGROUP_RETRY_MS : DYNAMIC_REGROUP_ORDER_MS;
        /* 1 regroup `order` por amostra + no maximo 1 reforco apos 2500 ms se a
         * coleira continuar presa na mesma janela de 5 s. */
        if (seq !== null && seq === lastRegroupOrderSeq) {
          if (regroupOrdersInSeq >= 2 || now - lastRegroupOrderAt < DYNAMIC_REGROUP_SECOND_MS) return;
        } else if (now - lastRegroupOrderAt < minGap) {
          return;
        }
        const chosen = pickLureOrderTile(map, frame.position, frame.ownPokemon.pos, { mode: 'regroup', wilds });
        if (chosen) {
          orders.push({
            name: 'order',
            parameter: { pos: chosen.pos, dx: chosen.dx, dy: chosen.dy },
            extra: { source: 'lure-regroup' },
          });
          if (seq !== null && seq === lastRegroupOrderSeq) regroupOrdersInSeq += 1;
          else { lastRegroupOrderSeq = seq; regroupOrdersInSeq = 1; }
          lastRegroupOrderAt = now;
        }
        return;
      }
      lastRegroupOrderAt = -Infinity;
      regroupOrdersInSeq = 0;
      if (luring.mode === 'dynamic' && pokemonFollow.holdWalker === false && context.walkerActive === true) {
        if (now - lastFollowOrderAt < DYNAMIC_FOLLOW_ORDER_MS) return;
        const anchor = (repeated && realPosition(context.projectedPos) && context.projectedPos.z === frame.position.z)
          ? context.projectedPos : frame.position;
        const observedRange = repeated
          ? (Number.isFinite(pokemonFollow.distance) ? pokemonFollow.distance : distance(frame.position, frame.ownPokemon.pos))
          : distance(anchor, frame.ownPokemon.pos);
        /* Dedup ANTES de escolher o tile: em modo chain a projecao (`proj`)
         * avanca a cada tick dentro da MESMA amostra (~480 ms), entao o
         * `pickLureOrderTile` devolve um destino diferente por tick e o dedupe
         * por destino nunca casa. A regra correta e' 1 follow `order` por
         * `sampleSeq` (amostra de telemetria). Nova amostra libera; `seq`
         * ausente (sem identidade de amostra) cai no intervalo de tempo. */
        if (seq !== null && seq === lastFollowOrderSeq) return;
        if (seq === null && now - lastFollowOrderAt < DYNAMIC_FOLLOW_ORDER_MS) return;
        /* FRENTE 2: quando o cluster esta' formado/adiantado, ancora o summon
         * no tile ABERTO do centroide (1 order limpo por seq) em vez de
         * empurra-lo para ALEM do grupo. Opt-in por `clusterLureEnabled`. */
        const clusterOn = settings.combo?.clusterLureEnabled !== false && hoenn.clusterLureEnabled !== false;
        let chosen = null;
        if (clusterOn) {
          const rules = Array.isArray(settings.monsters) ? settings.monsters : [];
          const explicitMins = rules.filter(r => Number.isInteger(r?.minCount) && r.minCount > 1).map(r => r.minCount);
          const effectiveMinCount = explicitMins.length
            ? Math.max(...explicitMins)
            : Math.max(1, Number(hoenn.minWildsToEngage) || 1);
          const minClusterToAnchor = Math.max(2, Math.floor(clusterTargetFor(effectiveMinCount) * 0.6));
          const maxAnchorDist = Math.min(luring.frontRegroupMargin, Math.max(2, (luring.leashMaxSqm ?? 6) - 2));
          if (wilds.length >= effectiveMinCount) {
            const aoeRadius = Number.isInteger(settings.combo?.perfectingLureRange)
              && settings.combo.perfectingLureRange >= 1 ? settings.combo.perfectingLureRange : 2;
            const priorityIds = highestPriorityIds(wilds, rules);
            const cluster = selectCluster(wilds, aoeRadius, { priorityIds });
            if (cluster && cluster.inAoE.length >= minClusterToAnchor
                && distance(anchor, cluster.centroid) <= maxAnchorDist) {
              chosen = pickLureOrderTile(map, frame.position, frame.ownPokemon.pos, {
                mode: 'anchor',
                centroid: cluster.centroid,
                wilds,
                aoeRadius,
                releaseDist: pokemonFollow.releaseDist ?? luring.frontRegroupSteps,
              });
            }
          }
        }
        if (!chosen) {
          chosen = pickLureOrderTile(map, anchor, frame.ownPokemon.pos, {
            mode: 'follow',
            corridorAhead: context.corridorAhead || [],
            wilds,
            range: observedRange,
            releaseDist: pokemonFollow.releaseDist ?? luring.frontRegroupSteps,
            maxAhead: 3,
            repeated,
          });
        }
        if (chosen) {
          orders.push({
            name: 'order',
            parameter: { pos: chosen.pos, dx: chosen.dx, dy: chosen.dy },
            extra: { keepWalk: true, source: chosen.mode === 'anchor' ? 'cluster-anchor' : 'dynamic-lure-follow' },
          });
          lastFollowOrderSeq = seq;
          lastOrderTileKey = chosen.pos.x + ',' + chosen.pos.y + ',' + chosen.pos.z;
          lastOrderSeq = seq;
          lastFollowOrderAt = now;
        }
      }
    };
    const result = (phase, pauseWalker, extra = {}) => {
      if (fighting) defensivePending = false;
      if (defensivePending && frame.healthPercent > 0 && frame.ownPokemon?.healthPercent > 0) {
        orders.push({ name: 'talk', parameter: '#s defensive' });
        defensivePending = false;
      }
      if (safeHealer.clearing) {
        extra = { ...extra, reason: 'healer-clearing', healerPhase: 'healer-clearing', combatPhase: phase };
        phase = 'healer-clearing';
        pauseWalker = true;
      }
      const activeSample = phase !== 'interrupted' && phase !== 'session-changed';
      if (!activeSample) freshPausedWalker = false;
      else if (phase !== 'await-frame') freshPausedWalker = Boolean(pauseWalker);
      const pokemonFollow = computePokemonFollow(frame, now, { updateTimers: activeSample,
        corridorAhead: context.corridorAhead });
      /* Acompanhamento do Pokemon segura o Walker de forma LIMPA: enquanto
       * `holdWalker` for verdadeiro o runtime pausa o walker; ao soltar, o
       * proximo tick retoma imediatamente (nao ha' estado preso). */
      luringHold = pokemonFollow.holdWalker === true;
      lastPokemonFollow = pokemonFollow;
      const allowAwaitFollow = phase === 'await-frame' && context.walkerActive === true
        && !freshPausedWalker && !fighting && !revive && postReviveSeq === null && postBestTileSeq === null
        && emptySince === null && frame.healthPercent !== 0;
      if (activeSample && ['walker', 'luring', 'await-frame'].includes(phase)
          && (!pauseWalker || pokemonFollow.holdWalker === true || allowAwaitFollow)) {
        maybeEmitLureOrder(pokemonFollow, phase === 'await-frame');
      }
      const hold = phase !== 'healer-finished' && (pauseWalker || luringHold);
      return { phase, pauseWalker: hold, allowMovement: !hold, orders, monitor,
        creaturesAvailable: frame.creaturesAvailable, targetId: target.state.targetId,
        effectVerified: target.state.effectVerified, pokemonFollow,
        hpTrainer: Number.isFinite(frame.healthPercent) ? frame.healthPercent : null,
        hpSummon: Number.isFinite(frame.ownPokemon?.healthPercent) ? frame.ownPokemon.healthPercent : null,
        ...extra };
    };
    if (missing && !snapshot?.paused && Number.isInteger(seq) && lastSeq !== null && seq <= lastSeq) {
      return result('await-frame', true);
    }
    if (!raw?.player || !Number.isInteger(frame.playerId) || !realPosition(frame.position)
        || snapshot.paused || snapshot.runtimeReady === false || snapshot.online === false || snapshot.stale || snapshot.authExpired || snapshot.error) {
      const previousSeq = lastSeq, previousIdentity = identity;
      reset(); identity = previousIdentity;
      lastSeq = Math.max(previousSeq ?? -Infinity, seq ?? -Infinity);
      return result('interrupted', true);
    }
    if (playerDownSeq !== null && (identity !== session || (frame.healthPercent > 0
        && (!Number.isInteger(seq) || seq > playerDownSeq) && distance(frame.position, playerDownPendingPos) > 50))) {
      reset(); identity = session; lastSeq = seq;
      return result('player-down', true, { respawnDetected: true });
    }
    if (identity !== null && identity !== session) {
      reset(); identity = session; lastSeq = raw.seq ?? raw.tick; return result('session-changed', true);
    }
    identity = session;
    /* Amostra repetida/atrasada na MESMA janela (chain ~5 s): NAO re-ataca o
     * mesmo frame, mas permite que passos TEMPORIZADOS por relogio `now`
     * (combo `stepDelay`/`lureDelay`, medicine, autoRevive 1500/3000 ms)
     * avancem pelos ticks intermediarios sem esperar a proxima amostra. Sem
     * isso o combo travava: so' um passo por janela de 5 s. */
    frame.tick = seq;
    const repeatedFrame = Number.isInteger(seq) && lastSeq !== null && seq <= lastSeq;
    const canSwitchByName = context.canSwitchPokemon !== false;
    const tickHealer = fresh => {
      if ((!fresh && safeHealer.phase === 'idle') || frame.healthPercent === 0
          || (safeHealer.phase === 'idle' && !safeHealer.enabled(canSwitchByName, frame))) return null;
      const count = frame.creaturesAvailable ? target.inspect(frame, { forceClear: true }).length : null;
      const progress = safeHealer.step(frame, now, {
        seq, fresh, count, canSwitchByName,
        canStart: !revive && postReviveSeq === null && now >= target.skillLockUntil(),
      });
      if (!progress) return null;
      if (progress.phase === 'healer-clearing') {
        return !revive && now < target.skillLockUntil()
          ? result('await-skill-lock', true, { wildCount: count }) : null;
      }
      if (progress.command) {
        const { name, parameter } = progress.command;
        orders.push({ name: name === 'hotkey' ? 'potion' : name, parameter, extra: { healerStage: progress.phase } });
      }
      if (progress.phase === 'healer-aborted' || progress.phase === 'healer-finished') {
        if (now >= target.skillLockUntil() && !revive) resetFight();
        return result(progress.phase, false, { wildCount: count });
      }
      return result('healer', true, { reason: 'healer', healerPhase: progress.phase, wildCount: count });
    };
    if (repeatedFrame) {
      const healing = seq === lastSeq ? tickHealer(false) : null;
      if (healing) return healing;
      const buildResult = (phase, pauseWalker, timedOrders, extra = {}) => {
        for (const order of timedOrders || []) orders.push(order);
        const holdWalker = extra.finishedCombat === true ? Boolean(pauseWalker) : true;
        return result(phase, holdWalker, extra);
      };
      const timed = runTimedStep(frame, seq, now, buildResult);
      if (timed) return timed;
      return result('await-frame', true);
    }
    lastSeq = seq ?? null;
    frame.tick = seq;
    /* FRENTE 2/3: em janela curta, uma nova amostra chega em 250 ms; limpar a
     * espera pos-Revive/Best Tile no primeiro frame novo deixa a guarda com
     * 250 ms apenas. Exige POST_REVIVE_MIN_MS de relogio, mas NUNCA prende:
     * passada a janela (ou em 5 s, comportamento antigo) limpa normalmente. */
    const postReviveWindowMet = !shortInterval || postReviveSinceMs === null
      || now - postReviveSinceMs >= POST_REVIVE_MIN_MS;
    const postBestTileWindowMet = !shortInterval || postBestTileSinceMs === null
      || now - postBestTileSinceMs >= POST_REVIVE_MIN_MS;
    if (postReviveSeq !== null && (!Number.isInteger(seq) || seq > postReviveSeq) && postReviveWindowMet) {
      postReviveSeq = null; postReviveSinceMs = null;
    }
    if (postBestTileSeq !== null && (!Number.isInteger(seq) || seq > postBestTileSeq) && postBestTileWindowMet) {
      postBestTileSeq = null; postBestTileSinceMs = null;
    }
    if (somenteWalker) {
      if (frame.healthPercent === 0) {
        const pd = playerDownState(seq, now, shortInterval, frame.position);
        if (pd.confirm) return result('player-down', true);
        return result('player-down-pending', true, { wildCount: null });
      }
      playerDownSeq = null; playerDownSinceMs = null; playerDownPendingPos = null;
      return result(frame.creaturesAvailable ? 'walker' : 'blind', false, { wildCount: null });
    }
    if (availability === true && !frame.creaturesAvailable && safeHealer.phase === 'idle') {
      resetFight(); healer.reset(); capture.reset(); potionAt = -Infinity;
      availability = false;
      return result('blind', true, { wildCount: null });
    }
    availability = frame.creaturesAvailable;
    if (frame.healthPercent === 0) {
      const pd = playerDownState(seq, now, shortInterval, frame.position);
      if (!pd.confirm) {
        /* 1º zero: NAO reseta combate/Healer, so' segura movimento e cura ate a
         * proxima amostra confirmar (ou o HP voltar). */
        return result('player-down-pending', true, { wildCount: null });
      }
      resetFight(); safeHealer.reset();
      return result('player-down', true);
    }
    playerDownSeq = null; playerDownSinceMs = null; playerDownPendingPos = null;
    const safeHealing = tickHealer(true);
    if (safeHealing) return safeHealing;
    const output = { command(name, parameter, extra) {
      if (name === 'attack') {
        const pos = extra.pos;
        orders.push({ name, parameter: { x: pos.x, y: pos.y } });
      } else if (name === 'order') {
        orders.push({ name: 'order', parameter: { pos: { x: parameter.x, y: parameter.y, z: parameter.z } } });
      } else orders.push({ name: name === 'combo' ? 'talk' : name === 'hotkey' ? 'potion' : name, parameter });
    } };
    /* EMERGENCY REVIVE: summon morto/sumido durante a hunt. Roda antes do
     * combo/combate para segurar o Walker e reanimar sem congelar. So' avalia em
     * amostra NOVA (seq distinto); ticks repetidos so' mantem a espera. */
    const emergency = repeatedFrame ? null : evaluateEmergencyRevive(frame, seq, now, shortInterval);
    if (emergency?.fire) {
      interrupt({ preserveHealing: safeHealer.clearing });
      output.command('potion', settings.autoRevive.hotkey.trim());
      emergencyAttempts += 1;
      emergencySentSeq = Number.isInteger(seq) ? seq : null;
      fighting = false; emptySince = null;
      return result('emergency-revive', true, { emergencyAttempts });
    }
    if (emergency?.exhausted) {
      return result('emergency-revive-exhausted', true, { emergencyAttempts });
    }
    // Mantem a referencia usada pelo gatilho de off-screen na proxima amostra.
    if (!repeatedFrame) {
      emergencyLastNear = Boolean(frame.ownPokemon && realPosition(frame.ownPokemon.pos)
        && realPosition(frame.position) && distance(frame.position, frame.ownPokemon.pos) <= EMERGENCY_NEAR_SQM);
      lastKnownPlayerPos = realPosition(frame.position) ? { ...frame.position } : lastKnownPlayerPos;
    }
    if (revive) {
      const rule = settings.autoRevive;
      if (now < revive.due) return result('revive-delay', true);
      if (revive.sent === null) {
        output.command('potion', rule.hotkey); revive.sent = now;
        revive.sentSeq = Number.isInteger(seq) ? seq : null;
        return result('revive', true);
      }
      const confirmed = postReviveObservation(seq, revive)
        && frame.ownPokemon?.healthPercent > 0 && frame.ownPokemon?.name === revive.name;
      if (rule.waitForPokemon && !confirmed && now - revive.sent < (hoenn.pokeReadyTimeoutMs ?? 3000)) {
        return result('await-pokemon', true);
      }
      const sentSeq = revive.sentSeq;
      const comboSeq = revive.comboSeq;
      revive = null;
      const comboFinished = target.finishCombo(frame, { forceClear: safeHealer.clearing });
      const freshPostCombo = !Number.isInteger(comboSeq) || (Number.isInteger(seq) && seq > comboSeq);
      if (comboFinished && freshPostCombo) {
        queueDefensiveMode(frame, orders);
        fighting = false;
        emptySince = null;
        postReviveSeq = null;
        finished = new Set(target.inspect(frame).map(creature => creature.id));
        return result('revive-finished', false, { pokemonObserved: Boolean(confirmed), finishedCombat: true });
      }
      if (Number.isInteger(sentSeq) && (!Number.isInteger(seq) || seq <= sentSeq)) {
        postReviveSeq = sentSeq;
        postReviveSinceMs = now;
      }
      return result('revive-finished', postReviveSeq !== null, { pokemonObserved: Boolean(confirmed) });
    }
    const pokeHp = frame.ownPokemon?.healthPercent;
    const candidates = target.inspect(frame, { forceClear: safeHealer.clearing });
    const wildCount = frame.creaturesAvailable ? candidates.length : null;
    const urgentCombo = combateAtivo && target.pendingPerfectEmergency(frame)
      && candidates.some(creature => !finished.has(creature.id));
    const lowPokeHp = healerActive && !frame.isSwitching && !frame.switchPending
      && Number(hoenn.potionHpPercent) > 0
      && Number.isFinite(pokeHp) && pokeHp > 0 && pokeHp <= 100 && pokeHp < hoenn.potionHpPercent;
    function emergencyCare() {
      const previousOrders = orders.length;
      if (lowPokeHp && hoenn.potionHotkey && now - potionAt >= (hoenn.potionCooldownMs ?? 1500)) {
        potionAt = now; output.command('potion', hoenn.potionHotkey);
        return result('pokemon-potion', true);
      }
      if (safeHealer.phase === 'idle' && !safeHealer.enabled(canSwitchByName, frame)
          && (canSwitchByName || !config.healer?.returnPokemonName?.trim())
          && (!config.healer?.onlyOutsideCombat || (wildCount === 0 && !fighting))) {
        const healing = healer.step(frame, output, now);
        if (orders.length > previousOrders || healing.waiting) return result('healing', true);
      }
    }
    if (!urgentCombo) {
      const care = emergencyCare();
      if (care) return care;
    }
    if (!frame.creaturesAvailable) return result('blind', false, { wildCount });
    if ((fighting || emptySince !== null) && !wildCount) {
      target.clearTarget();
      emptySince ??= now;
      if (now - emptySince < (settings.endCombatDelayMs ?? 0)) return result('await-combat-end', true);
      queueDefensiveMode(frame, orders);
      resetFight();
    } else if (wildCount) emptySince = null;
    const finishPolicy = effectiveFinishThreshold(settings.combo);
    if (!safeHealer.clearing && fighting && wildCount && finishPolicy.count > 0 && wildCount <= finishPolicy.count
        && (finishPolicy.ignoreShiny === true || !candidates.some(isShiny))) {
      queueDefensiveMode(frame, orders);
      resetFight(); finished = new Set(candidates.map(creature => creature.id));
    }
    const engage = wildCount > 0 && (safeHealer.clearing || (combateAtivo && !candidates.every(creature => finished.has(creature.id))));
    if (!engage) {
      if (urgentCombo) {
        const care = emergencyCare();
        if (care) return care;
      }
      const loot = capture.step(frame, now, wildCount > 0);
      if (loot) {
        if (loot.order) orders.push(loot.order);
        return result(loot.phase, loot.pauseWalker, { wildCount });
      }
      if (!wildCount) finished.clear();
      return result('walker', false, { wildCount });
    }
    finished.clear();
    if (!urgentCombo && !safeHealer.clearing && !fighting && hoenn.forceBox && wildCount >= Math.max(1, hoenn.minWildsToEngage ?? 1)) {
      const box = config.walker?.waypoints?.find(point => point.action === 'box' && distance(frame.position, point.pos) < Infinity);
      if (box && !sameTile(frame.position, box.pos)) return result('force-box', false, { waypoint: box, wildCount });
    }
    const fight = target.step(frame, output, now, { frameCommands: true, inCombat: fighting,
      forceClear: safeHealer.clearing,
      boxMode: isBoxTile(frame), map: options.mapProvider?.(), canOrder: options.canOrder !== false });
    /* Bootstrap do AutoCombo: 1x (ou 2x) por sessao, no PRIMEIRO combo real —
     * nunca durante posicionamento/PokeStop (que retornam `combat`), nem a
     * cada alvo. Dispara junto do primeiro `combo`, quando o AutoCombo do jogo
     * precisa ser armado. */
    if (fight.action === 'combo') combatBootstrap(output, orders);
    if (orders.some(order => order.name === 'order')) {
      postBestTileSeq = Number.isInteger(seq) ? seq : null;
      postBestTileSinceMs = now;
    }
    if (orders.some(order => order.name === 'attack')) {
      lastAttackSeq = seq;
      target.recordAttackDelivery(target.state.targetId, frame, now, true);
    }
    fighting = fight.action !== 'idle' && fight.action !== 'luring';
    if (urgentCombo && fight.action !== 'combo') {
      const care = emergencyCare();
      if (care) return care;
    }
    if (target.state.comboCompletedAt === now && settings.autoRevive?.enabled && settings.autoRevive.hotkey) {
      const interval = Math.max(0, settings.autoRevive.interval ?? 1500);
      revive = { due: reviveDue(now, interval), interval, name: frame.pokemonName, sent: null, comboSeq: Number.isInteger(seq) ? seq : null };
    } else if (fight.reason === 'combo-done') target.finishCombo(frame, { forceClear: safeHealer.clearing });
    return result(fight.reason ?? fight.action, fighting, { wildCount,
      perfect: fight.perfect || null });
  }
  return { tick, recordComboDispatched, recordHealerDispatch: safeHealer.recordDispatch,
    rejectHealerCommand: safeHealer.reject, interrupt,
    /* Marca o `seq` do ACK positivo do Revive NORMAL (summon vivo). Protege a
     * amostra N+1 contra o falso `emergency-revive` da regra de proximidade.
     * Em janela curta guarda tambem o instante do ACK para exigir a janela
     * minima NORMAL_REVIVE_SUPPRESS_MS (nao apenas 1 frame de 250 ms). */
    recordNormalReviveDispatched(seq) {
      normalReviveAckSeq = Number.isInteger(seq) ? seq : null;
      normalReviveSuppressUntilMs = Number.isFinite(lastNow) ? lastNow + NORMAL_REVIVE_SUPPRESS_MS : null;
    },
    reset() { reset(); alerts.reset(); lastNow = -Infinity; missingSeq = null; missingFrames = 0; missingSinceMs = null; },
    get state() { return { fighting, target: target.state, healer: { ...healer.state, phase: safeHealer.phase }, revive: revive && { ...revive },
      awaitingPostRevive: postReviveSeq !== null, awaitingBestTile: postBestTileSeq !== null,
      alerts: alerts.states, pokemonFollow: lastPokemonFollow }; } };
}

module.exports = { createFrameAutomation };
