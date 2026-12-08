'use strict';

const { sameTile, samePlane, planeDistance, direction, isPosition, matchesName } = require('./shared.cjs');
const { createDirectionGuard } = require('./direction-guard.cjs');

const ACTIONS = Object.freeze(['walk', 'safespot', 'box', 'stairs', 'wait', 'say']);
const STAIRS_TIMEOUT_MS = 5000;
const STUCK_LIMIT = 3;
const STALL_LIMIT = 6;
/**
 * Quanto esperar por uma amostra que confirme o passo antes de considerar
 * que ele nao aconteceu. Sem isso o motor ficaria em `hold` para sempre se o
 * personagem estivesse preso numa parede.
 *
 * 2500 ms e' o mesmo valor do motor de referencia
 * (`botfinal/engines/walker-engine.cjs: DEFAULT_PROGRESS_TIMEOUT_MS`).
 */
const PROGRESS_TIMEOUT_MS = 2500;

/**
 * Queda de `tick` que caracteriza REINICIO da telemetria, nao uma amostra
 * apenas fora de ordem.
 *
 * POR QUE: a guarda de ordenacao so' aceita tick ESTRITAMENTE maior. Se o
 * cliente reiniciar (reconexao, reinjecao da DLL, troca de personagem), o
 * contador volta para perto de zero e TODA amostra nova fica abaixo do
 * `sampleTick` do passo pendente. Sem tratar isso a rota passa a andar no
 * ritmo do prazo — um passo a cada 2500 ms — ate' o fim da rota.
 *
 * Um salto de volta de 1000+ ticks nao acontece por reordenacao de rede; o
 * que acontece e' 1 a 3 ticks para tras.
 */
const TICK_RESET_MIN = 1000;

/**
 * Intervalo entre passos de caminhada, medido no cliente real.
 *
 * MEDIDO 2026-11-15, tap passivo (`native/pka_tap_572.jsonl`) com o Shiba
 * andando: 7 mudancas de tile, intervalos 407, 406, 406, 203, 407 ms —
 * mediana 406 ms por tile (~2,46 tiles/s). O renderer do Shiba consulta a
 * posicao a cada ~203 ms (mediana), ou seja, DUAS leituras por passo; o 203
 * da lista e' artefato de amostragem (duas leituras caindo dos lados da
 * mudanca), nao um passo rapido. Ferramenta: `tools/tap_walk_cadence.cjs`.
 *
 * POR QUE PACEAR: o motor e' chamado a cada 50 ms (canal nativo) e a cada
 * 100 ms com piso de 250 ms (teclado/RPM). Sem piso proprio, a rota despacha
 * mais rapido do que o jogo processa e a posicao confirmada vira amostra
 * repetida — o personagem anda aos trancos e a fila de teclas cresce. Com o
 * piso no valor medido, o passo sai no mesmo ritmo da referencia.
 *
 * Ajustavel por `walker.stepIntervalMs` (0 desliga o piso).
 */
const STEP_INTERVAL_MS = 300; /* mediana medida no Shiba: 302 ms */
const STEP_INTERVAL_MAX_MS = 2000;
const CHAIN_STEP_MS = 400;
const CHAIN_MAX_STEPS = 20;

/**
 * Walker dinamico auto-calibrado em modo `chain`.
 *
 * POR QUE: em chain a posicao chega a cada ~5000 ms. O motor antigo projetava
 * 12 passos de 400 ms e, quando a amostra mostrava menos tiles do que o
 * projetado, interpretava como OBSTACULO: marcava a tile seguinte como
 * bloqueada e cortava `chainLimit` pela metade (12 -> 6 -> 3 -> 1). Em cliente
 * mais lento (diagonal, piso lento, walk-lock) isso virava espiral de freio,
 * com pausas artificiais de 1,66 s a 5 s e `blocked` em tile livre.
 *
 * A leitura correta de "andou menos tiles que o projetado" e' CALIBRACAO DE
 * VELOCIDADE, nao obstaculo. So' e' obstaculo quando o corpo NAO SAI da origem
 * após uma janela com múltiplas tentativas, ou repete a parada no mesmo tile.
 */
const CHAIN_CARDINAL_MIN_MS = 220;
const CHAIN_CARDINAL_MAX_MS = 1200;
const CHAIN_DIAGONAL_RATIO_INIT = 1.9;
/* Teto de CRESCIMENTO por janela da diagonal auto-calibrada. Um residuo
 * temporal de UMA janela desalinhada nao pode dobrar/levar a diagonal a 2x o
 * cardinal: so' ajusta 25% por janela confirmada. Ver calibrarCorredor. */
const CHAIN_DIAG_RISE_CAP = 1.25;
const CHAIN_STEP_CLAMP_MAX_MS = 2400;
const CHAIN_CALIBRATE_ALPHA = 0.8;
/* Peso do retorno ao ritmo ideal quando a chegada confirmou TODOS os passos. */
const CHAIN_RELAX_ALPHA = 0.05;
/* Ring buffer de janelas para diagnostico (sem I/O). */
const CHAIN_TRACE_WINDOWS = 8;
const CHAIN_OBSTACLE_TTL_MS = 25000;
/* Desvio TENTATIVO: obstaculo detectado numa unica janela forte (batida seca
 * no meio do corredor / desvio lateral curto), antes da 2a janela que promove
 * a `obstaculos`. TTL curto; nao entra em `chainDiagnostics().obstacles`. */
const CHAIN_TENTATIVE_OBSTACLE_TTL_MS = 7500;
/* Limite de janelas visiveis de tolerancia apos restaurar janela minimizada
 * (throttling do DirectX saindo). Evita deadlock infinito se houver um
 * obstaculo real logo na tile de restauracao. */
const CHAIN_POST_RESTORE_GRACE_WINDOWS = 2;
/**
 * Folga do hold contínuo sobre o prazo da janela.
 *
 * POR QUE: a amostra real chega a cada ~5000 ms com atraso de rede/leitura.
 * Se a tecla fosse solta exatamente no `deadline`, o corpo pararia no último
 * tile confirmado e esperaria a leitura seguinte — a micro-parada entre SQMs
 * que este motor precisa eliminar. Segurar por até ~900 ms além do prazo
 * atravessa a virada de janela sem parada; o próximo passo renovado (ou a
 * soltura no combate/parada real) encerra o hold.
 */
const CHAIN_WINDOW_GRACE_MS = 900;
/* Teto do hold: cobre a próxima entrega + o passo dela + a folga de janela. */
const CHAIN_HOLD_MAX_MS = 3200;
/* Sobrepaso do hold antes de curva/obstáculo/parada, para o próximo comando
 * chegar antes de a seta subir. Ver o bloco de `stepChain`. */
const CHAIN_HOLD_OVERLAP_MS = 140;
/* Repetição do WM_KEYDOWN no cliente, como um teclado físico (~22 Hz). */
const CHAIN_KEY_REPEAT_MS = 45;
/* FREIO ELASTICO ANTI-TELAGEM: retangulo conservador da tela em volta do
 * treinador projetado (±7 x ±5, a mesma janela do viewport do Best Tile). */
const CHAIN_VIEW_HALF_X = 7;
const CHAIN_VIEW_HALF_Y = 5;
/* Margem de folga (SQM) da borda interna para considerar que o mob "vai sair"
 * do retangulo: ativa o freio quando o grupo atras esta' colado na borda. */
const CHAIN_BEHIND_EDGE_MARGIN = 1;
const THRESHOLD_OWN_SUMMON = 8;
const chainTileKey = ({ x, y, z }) => x + ',' + y + ',' + z;
/* Chave de bloqueios do corredor. DEVE ser identica entre `buildCorridor` (que
 * grava) e `openChainWindow` (que compara ao reutilizar): se uma inclui
 * `tentativos` e a outra nao, `"#" !== "##"` e o corredor valido e' descartado
 * em TODA janela (bug do teste 28: rebuild -> useTurnTie -> estouro de nos). */
const makeBlockedKey = (persistentes, tentativos, ocupadas) =>
  persistentes.map(chainTileKey).join('|') + '#'
  + (tentativos || []).map(chainTileKey).join('|') + '#'
  + ocupadas.map(chainTileKey).join('|');

/**
 * Amostras consecutivas SEM melhorar a distancia ao waypoint antes de declarar
 * a rota travada.
 *
 * POR QUE (M01, medido em simulacao): `attempts` zera sempre que o corpo muda
 * de tile (`state.attempts = stuck ? attempts+1 : 0`). Quando o TILE do
 * waypoint esta' ocupado por outra criatura mas os vizinhos estao livres, o
 * contorno `clockwise` faz o corpo ORBITAR: cada passo cai num tile novo, ou
 * seja, `stuck` nunca fica verdadeiro, `attempts` nunca acumula e `stuck` nunca
 * dispara. Medido com `box` a 2 tiles e (102,100) bloqueado:
 *
 *   300 comandos, 12 tiles unicos distintos, deriva de ate' 3 tiles do waypoint,
 *   `stuck` NUNCA reportado.
 *
 * A guarda correta e' de PROGRESSO, nao de tile repetido: conta amostras
 * consecutivas que nao aproximam do waypoint.
 *
 * O TEMPO ATE' O `stuck` DEPENDE DO PISO DE CADENCIA, porque a guarda e'
 * avaliada DEPOIS dele (uma amostra que cai em `cadence` nao chega ao contador).
 * Medido com `box` a 2 tiles e (102,100) bloqueado:
 *
 *   stepIntervalMs: 0    -> stuck em 1250 ms (~25 amostras de 50 ms, 13 comandos)
 *   stepIntervalMs: 406  -> stuck em 5850 ms (13 comandos, ~406 ms por passo)
 *
 * O numero util e' o de PASSOS, nao o de milissegundos: 13 comandos em ambos.
 * A versao anterior deste comentario dizia "12 amostras ~ 600 ms", que era
 * falso por ~10x no regime padrao (o piso de 406 ms domina o tempo).
 */
const ORBIT_SAMPLES = 12;

function clockwise(directionId) {
  return directionId <= 3 ? (directionId + 1) % 4 : 4 + (directionId - 4 + 1) % 4;
}

/* Direcao de saída de um waypoint `stairs` (`param`). Vazio = só pisar no tile
 * (buraco, rampa). O `param` do Shiba é a direção para usar a escada; antes ele
 * era ignorado e o motor só esperava o `z` mudar — escada direcional falhava. */
const STAIR_DIRECTIONS = Object.freeze({ north: 0, east: 1, south: 2, west: 3 });

function stairDirection(param) {
  const key = String(param ?? '').trim().toLowerCase();
  return Object.hasOwn(STAIR_DIRECTIONS, key) ? STAIR_DIRECTIONS[key] : null;
}

/* Direcao -> delta de tile, no vocabulario do protocolo (mesmo de shared). */
const STEP_DELTA = Object.freeze({
  0: [0, -1], 1: [1, 0], 2: [0, 1], 3: [-1, 0],
  4: [1, -1], 5: [1, 1], 6: [-1, 1], 7: [-1, -1],
});

/**
 * O tile do waypoint esta' ocupado por outra criatura viva?
 *
 * `box` e `safespot` sao AREA, nao tile exato (ver ARRIVAL_TOLERANCE_ACTIONS).
 * Um monstro parado no tile exato e' o caso normal numa hunt; sem esta leitura
 * a unica saida era orbitar ate' o `stuck`.
 *
 * A fonte e' a telemetria: qualquer criatura com posicao no tile, viva
 * (`healthPercent > 0`) e que nao seja o proprio jogador. Corpo morto
 * (`healthPercent === 0`) nao bloqueia; criatura sem o campo conta como viva.
 * Sem lista de criaturas a regra nao se aplica e o motor segue exigindo o tile.
 */
function tileOccupied(telemetry, pos) {
  const creatures = Array.isArray(telemetry?.creatures) ? telemetry.creatures : [];
  return creatures.some(entry => entry && entry.id !== telemetry.playerId
    && Number(entry.healthPercent) !== 0 && samePlane(entry.pos, pos));
}

/* Acoes cujo tile e' area: chegada vale no vizinho quando o tile esta' ocupado. */
const ARRIVAL_TOLERANCE_ACTIONS = Object.freeze(['box', 'safespot']);
const CHAIN_APPROACH_ACTIONS = Object.freeze(['stairs', ...ARRIVAL_TOLERANCE_ACTIONS]);
const isOwnSummon = creature => creature.ownPokemon === true || creature.isOwnPokemon === true
  || creature.family === THRESHOLD_OWN_SUMMON || (creature.id >>> 28) === THRESHOLD_OWN_SUMMON;

function normalizeWaypoint(waypoint) {
  if (!waypoint || typeof waypoint !== 'object') throw new Error('Waypoint invalido.');
  if (!ACTIONS.includes(waypoint.action)) throw new Error('Acao do waypoint invalida.');
  if (!isPosition(waypoint.pos)) throw new Error('Posicao do waypoint invalida.');
  return {
    action: waypoint.action,
    pos: { x: waypoint.pos.x, y: waypoint.pos.y, z: waypoint.pos.z },
    param: waypoint.param === undefined || waypoint.param === null ? '' : waypoint.param,
    stairCheckMonsters: waypoint.stairCheckMonsters === true,
  };
}

function createWalkerEngine(config, options = {}) {
  const walker = config?.walker || {};
  /* FRENTE 2 no walker: o corte N_frente so' liga com Perfect + Cluster ativos
   * no Target/Hoenn (mesma config lida pelo target-engine). */
  const targetCfg = config?.target || {};
  const hoennCfg = config?.hoenn || {};
  const comboW = targetCfg.combo || {};
  const dynamicLureOn = targetCfg.luring?.frontEnabled === true;
  const clusterOn = comboW.clusterLureEnabled !== false && hoennCfg.clusterLureEnabled !== false
    && (comboW.perfectingLureEnabled === true || hoennCfg.perfectLure === true);
  /* Planejador opcional (ver reconstruction/pathfinder.cjs). Sem ele, ou sem
   * resposta, o motor mantem o passo guloso de sempre. */
  const planner = options && typeof options.stepPlanner?.plan === 'function'
    ? options.stepPlanner : null;
  const waypoints = (Array.isArray(walker.waypoints) ? walker.waypoints : []).map(normalizeWaypoint);
  const loop = walker.loop !== false;
  const smart = walker.smartWalking === true;
  const startNearest = walker.startNearestWaypoint === true;
  /* Piso de cadencia: `null`/ausente = valor medido; 0 = sem piso. */
  const stepIntervalMs = Number.isFinite(Number(walker.stepIntervalMs))
    ? Math.min(STEP_INTERVAL_MAX_MS, Math.max(0, Number(walker.stepIntervalMs)))
    : STEP_INTERVAL_MS;
  /* Humanizacao: jitter na cadencia e pausas ocasionais. O servidor mede o
   * intervalo entre passos; cadencia fixa por minutos e' assinatura de bot.
   * Medido no Shiba (20/11/2026, 400 amostras): mediana 302 ms, 22% diagonais.
   * Opt-in por `walker.humanize` para nao mudar testes deterministicos. */
  const humanize = walker.humanize === true;
  /* Auto-repeat do `WM_KEYDOWN` durante o hold. Configurável por
   * `walker.keyRepeatMs` (0 ou ausente usa o padrão interno). */
  const repeatMsCfg = Number.isFinite(Number(walker.keyRepeatMs))
    ? (Math.max(0, Math.min(200, Number(walker.keyRepeatMs))) || CHAIN_KEY_REPEAT_MS) : CHAIN_KEY_REPEAT_MS;
  const rand = typeof options?.random === 'function' ? options.random : Math.random;
  const jitterDelay = base => {
    if (!humanize || base <= 0) return base;
    const value = base * (0.82 + rand() * 0.46);
    return Math.max(1, Math.round(value));
  };
  const state = { index: 0, waitingUntil: 0, lastPosition: null, lastMoveTick: null, attempts: 0, stalls: 0,
    pendingStairs: null, saidIndex: -1, finished: false, started: false, approachFrom: null,
    pendingStep: null, wasSkipped: false, tickSeq: 0, lastDispatchAt: -Infinity,
    nextStepDelay: stepIntervalMs, humanPauseUntil: 0,
    /* Guarda de orbita (ver ORBIT_SAMPLES): melhor distancia ja' vista ao
     * waypoint atual e quantas amostras seguidas nao melhoraram. */
    bestRemaining: null, orbitSamples: 0, usingPlan: false };
  const pisoCadencia = Number.isInteger(walker.chainMinStepMs)
    ? Math.max(CHAIN_CARDINAL_MIN_MS, Math.min(450, walker.chainMinStepMs)) : CHAIN_CARDINAL_MIN_MS;
  const cardinalInicial = Math.min(CHAIN_CARDINAL_MAX_MS,
    Math.max(pisoCadencia, walker.stepIntervalMs == null ? CHAIN_STEP_MS : stepIntervalMs));
  const timingInicial = { cardinalStepMs: cardinalInicial, diagonalStepMs: cardinalInicial * CHAIN_DIAGONAL_RATIO_INIT };
  const timing = { ...timingInicial };
  const boundaryKey = pos => pos.x + ',' + pos.y + ',' + pos.z;
  const boundaries = new Set(waypoints.filter(point => point.action !== 'walk').map(point => boundaryKey(point.pos)));
  const isBoundary = pos => boundaries.size > 0 && boundaries.has(boundaryKey(pos));
  const CHAIN_STATES = Object.freeze({
    FOLLOW: 'SEGUIR',
    APPROACH_CURVE: 'APROXIMAR_CURVA',
    AWAIT_OBS: 'AGUARDAR_OBSERVACAO',
    EXEC_WP: 'EXECUTAR_WAYPOINT',
    INTERRUPTED: 'INTERROMPIDO',
  });
  let chainState = CHAIN_STATES.FOLLOW;
  let absCursor = 0;
  let cursorEvent = 'init';
  let corridor = null;
  let confirmedOcc = 0;
  let plausibleRange = [0, 0];
  let inputGen = 1;
  let lastReconciledSeq = null;
  let lastObsAtMs = null;
  let sameObsPos = null;
  let sameObsSinceMs = null;
  const inputLog = [];
  let suspectEdge = null;
  const timingHistory = { cardinalStepMs: [], diagonalStepMs: [] };
  let cardinalOnlyStreak = 0;
  let confirmedCardWindows = 0;
  let windowMinimized = false;
  let windowState = null;
  /* Minimizado da janela ANTERIOR ja' reconciliada. Serve para reconhecer a
   * PRIMEIRA janela apos restaurar: a transicao minimized:true -> false nao
   * pode promover obstaculo nem calibrar enquanto o cliente ainda esta parado
   * (throttling do DirectX saindo). Ver `restorationLag` em reconcileChain. */
  let prevWindowMinimized = null;
  /* Estado de janela da reconciliacao ANTERIOR ('focused'|'background'|
   * 'minimized'). Serve para reconhecer troca de foco (background<->focused)
   * como transicao: a janela seguinte congela/infla timing e promove falso
   * obstaculo, entao e' tratada como `restorationLag`. Zerado em reset/sessao. */
  let prevWindowState = null;
  let sinkError = null;
  /* Recuperacao pos-minimizado: depois de uma janela minimizada, tolera ate'
   * CHAIN_POST_RESTORE_GRACE_WINDOWS janelas visiveis paradas (cliente ainda
   * saindo do throttle do DirectX) sem promover obstaculo nem calibrar;
   * relaxa imediatamente no primeiro movimento real. */
  let postRestoreGraceWindows = 0;
  /* Recuperacao pos-troca-de-foco (background<->focused): o throttle dura 1-2
   * janelas; protege enquanto nao houver progresso real, igual ao restore. */
  let focusGraceWindows = 0;
  /* Desvios tentativos (1 janela): nao promovem `obstaculos` (esse exige 2
   * janelas independentes), mas o corredor ja' os evita. Expira em TTL curto. */
  const tentativeObstaculos = new Map();
  let chainWindow = null;
  let chainProposal = null;
  let chainNextAt = -Infinity;
  /* Ultimo corte N aplicado (N_base/N_tras/N_frente) — so' diagnostico. */
  let lastCorridorCut = null;
  const walkTrace = [];
  /* Anti-zigzag (adaptado de nExBot `PathStrategy.smoothDirection`).
   * `isWalkable` e' relativo a direcao: a guarda so pode segurar uma direcao
   * que o passo seguinte ainda aceite; senao ela devolve null e o chamador
   * segue com o plano. Ver `direction-guard.cjs`. */
  let dispatchNow = 0;
  let directionGuardGoal = null;
  /* Limiares escalados ao passo real do perfil: o nExBot usa 150/200 ms
   * porque o passo dele e' ~180 ms. No chain o passo e' `stepIntervalMs`
   * (400 default, 650-1100 no cliente lento), entao 150 ms nunca disparava
   * (medido: 0 rejeicoes em 333 comandos). A janela util e' a duracao de
   * ~1,5 passo: inversao dentro disso e' oscilacao, nao rota. */
  const passoBase = Math.max(pisoCadencia, Math.min(1200, stepIntervalMs || 400));
  const directionGuard = createDirectionGuard({
    now: () => dispatchNow,
    config: {
      oppositeRejectMs: Math.round(passoBase * 1.5),
      rapidWindowMs: Math.round(passoBase * 1.5),
      dampenMs: Math.round(passoBase),
    },
  });
  const sequenciaLimpa = { cardinalStepMs: 0, diagonalStepMs: 0 };
  const pisoCalibrado = { cardinalStepMs: null, diagonalStepMs: null };
  /* Calibracao MULTI-JANELA para janelas curtas (< 2000 ms).
   *
   * Uma janela de 250 ms nao contem um passo inteiro de um char lento
   * (650/1100 ms), entao `calibrarCorredor` nao tem como medir nada ali e
   * `timing` ficava congelado no valor inicial. Consequencias medidas:
   *   - `pillarTrapAhead` nunca desarmava (exige `timingHistory` nao vazio)
   *     e emitia hold de `pisoCadencia` que vencia 30 ms antes do proximo
   *     comando (`wk_Arcanine` comandos #100/#123);
   *   - char 650/1100 no boot frio gerava falso obstaculo (`teveMadura`
   *     media contra 400 ms).
   *
   * Aqui mantemos uma ancora de posicao/relogio e medimos a taxa REAL entre
   * observacoes consecutivas que avançam no mesmo modo, atravessando varias
   * janelas. So' alimenta o historico quando o span cobre >= 2 tiles e
   * >= 900 ms, entao o valor e' honesto (nao uma janela isolada). Ver
   * `acumularSpanCurto`. */
  let spanCurto = null;
  const obstaculos = new Map();
  let mapaObservado = null;
  let criaturasAnteriores = new Map();
  let escapeAnterior = null;
  let tentativasSemRota = 0;

  function publicIndexFromAbs(abs) {
    if (!waypoints.length) return 0;
    return loop ? ((abs % waypoints.length) + waypoints.length) % waypoints.length
      : Math.min(waypoints.length - 1, Math.max(0, abs));
  }

  function syncAbsCursor(nextAbs, reason) {
    const prevAbs = absCursor;
    if (waypoints.length && !loop && nextAbs >= waypoints.length) {
      absCursor = waypoints.length;
      state.index = waypoints.length - 1;
      state.finished = true;
      cursorEvent = reason || 'finished';
      return;
    }
    absCursor = Math.max(0, nextAbs);
    state.index = publicIndexFromAbs(absCursor);
    if (reason) {
      cursorEvent = reason;
    } else if (loop && waypoints.length && Math.floor(absCursor / waypoints.length) > Math.floor(prevAbs / waypoints.length)) {
      cursorEvent = 'lap-completed';
    } else if (absCursor > prevAbs) {
      cursorEvent = 'advance';
    } else {
      cursorEvent = 'stay';
    }
  }

  /* Escolhe o waypoint mais proximo REAL (nao Chebyshev cego).
   *
   * BUG medido: `wp[8]=(2971,2305)` atras de pilar (Euclidiana 3.16) empatava
   * em Chebyshev 3 com `wp[9]=(2968,2301)` aberto (Euclidiana 3.00) e o `<`
   * escolhia o atras da parede. Correcao:
   *   1) so' candidatos do MESMO andar (`z`); outros andares so' se nenhum
   *      tiver `z === position.z`;
   *   2) distancia EUCLIDIANA (`Math.hypot`) para pre-selecionar;
   *   3) com mapa, avalia os ate' 12 mais proximos por CUSTO REAL de caminho
   *      (`planTimed`/`plan`) e escolhe o alcancavel mais barato; fallback
   *      Euclidiana se nenhum tiver rota.
   */
  function nearestIndex(position) {
    if (!waypoints.length) return 0;
    const euclidean = wp => Math.hypot(wp.pos.x - position.x, wp.pos.y - position.y);
    let pool = waypoints.map((wp, i) => ({ i, wp, d: euclidean(wp) }))
      .filter(entry => entry.wp.pos.z === position.z);
    if (!pool.length) pool = waypoints.map((wp, i) => ({ i, wp, d: euclidean(wp) }));
    pool.sort((a, b) => a.d - b.d || a.i - b.i);
    if (planner?.hasMap?.()) {
      const blocked = [...obstaculos.values()].map(item => item.pos);
      const custoRota = entry => {
        if (sameTile(position, entry.wp.pos)) return 0;
        try {
          const timed = planner.planTimed?.(position, entry.wp.pos, timing, blocked);
          if (timed) {
            if (Number.isFinite(timed.cost)) return timed.cost;
            if (Array.isArray(timed.directions)) {
              let cursor = { ...position };
              let sum = 0;
              for (const dir of timed.directions) {
                cursor = stepPos(cursor, dir);
                if (!cursor) {
                  sum = timed.directions.length;
                  break;
                }
                const terrain = planner.terrainFactor?.(cursor) ?? 1;
                sum += (dir < 4 ? timing.cardinalStepMs : timing.diagonalStepMs) * terrain;
              }
              return sum;
            }
            if (Number.isInteger(timed.direction) || timed.direction === null) {
              return 0;
            }
          }
          const plain = planner.plan?.(position, entry.wp.pos);
          if (plain && Number.isFinite(plain.remaining)) return plain.remaining + 1;
        } catch { /* sem rota: ignora */ }
        return null;
      };
      let melhor = null;
      for (const entry of pool.slice(0, 12)) {
        const custo = custoRota(entry);
        if (custo === null) continue;
        if (!melhor || custo < melhor.custo
            || (custo === melhor.custo && (entry.d < melhor.entry.d
              || (entry.d === melhor.entry.d && entry.i < melhor.entry.i)))) {
          melhor = { entry, custo };
        }
      }
      if (melhor) return melhor.entry.i;
    }
    return pool[0].i;
  }

  function advance() {
    state.waitingUntil = 0;
    state.saidIndex = -1;
    state.attempts = 0;
    state.stalls = 0;
    state.approachFrom = null;
    state.pendingStep = null;
    /* Zera a guarda de orbita: o proximo waypoint tem a propria metrica. */
    state.bestRemaining = null;
    state.orbitSamples = 0;
    syncAbsCursor(absCursor + 1);
    return !state.finished;
  }

  function next(emitted, reason) {
    return advance()
      ? { action: 'advance', emitted, index: state.index, ...(reason ? { reason } : {}) }
      : { action: 'done', emitted, ...(reason ? { reason } : {}) };
  }

  /**
   * Reconcilia o passo pendente contra uma amostra nova.
   *
   * POR QUE EXISTE (medido 2026-11-14): a versao anterior comparava
   * `telemetry.tick === state.lastMoveTick` (IGUALDADE). Isso barrava so' a
   * amostra repetida:
   *
   *   repetida    (10, 10, 10)  -> 1 passo   OK
   *   atrasada    (10,  9,  9)  -> 2 passos  BUG
   *   fora ordem  (10, 12, 11)  -> 3 passos  BUG
   *   sem tick    (undef x3)    -> 3 passos  BUG
   *
   * Uma amostra ATRASADA tem tick diferente do ultimo despacho, entao passava
   * pela guarda e o motor despachava outro passo com a MESMA posicao — o
   * personagem andava dois tiles para um alvo de um.
   *
   * A regra correta e' de ORDEM, nao de igualdade: so' uma amostra com tick
   * ESTRITAMENTE MAIOR que o do despacho pode confirmar ou negar o passo.
   *
   * QUANDO NAO HA TICK (telemetria antiga, fixtures sem o campo): nao existe
   * ordem para comparar, entao a discriminacao passa a ser a POSICAO. Se a
   * amostra ainda mostra o tile de origem, o passo esta' em voo. Isso mantem
   * compatibilidade com consumidores que nao publicam `tick` sem reabrir o
   * bug de despachar duas vezes para a mesma posicao.
   *
   * Devolve:
   *   { hold: motivo }        -> nao despachar nada neste tick
   *   { abort: motivo }       -> passo descartado por anomalia
   *   { confirmed: true }     -> passo chegou; o chamador SEGUE e despacha o
   *                              proximo no mesmo tick (contrato de 1 passo
   *                              por tick deste motor)
   */
  function reconcile(sample, now) {
    const pending = state.pendingStep;
    if (!pending) return { confirmed: true };

    const tick = Number.isInteger(sample.tick) ? sample.tick : null;

    /* --- 1. ordenacao --- */
    if (tick !== null && pending.sampleTick !== null) {
      if (tick <= pending.sampleTick) {
        /* Excecao a "so' tick maior vale": queda grande de tick significa que a
         * telemetria reiniciou. O `sampleTick` do pendente pertence a um
         * contador que nao existe mais, entao ele nao pode barrar nada —
         * descarta o pendente e segue com esta amostra (a posicao dela e'
         * verdade). Ver TICK_RESET_MIN. */
        if (pending.sampleTick - tick < TICK_RESET_MIN) {
          /* Amostra antiga, repetida ou fora de ordem: nao confirma e nao
           * despacha. Com tick presente, nao expira por relogio antes da
           * proxima amostra confirmar a posicao. */
          return { hold: 'await-position-sample' };
        }
        state.pendingStep = null;
        state.attempts += 1;
        state.lastPosition = null;
      }
    } else if (sameTile(sample.position, pending.from)) {
      /* Sem tick: unica evidencia de "ainda em voo" e' a posicao de origem. */
      checkTimeout(now);
      return { hold: 'await-position-sample' };
    }

    /* --- 2. entidade trocou (respawn, troca de mapa, reconexao) ---
     * Os tiles do passo pendente pertencem ao personagem anterior; comparar a
     * posicao nova com eles seria comparar mundos diferentes. */
    if (Number.isInteger(sample.playerId) && Number.isInteger(pending.playerId)
        && sample.playerId !== pending.playerId) {
      state.pendingStep = null;
      state.lastPosition = null;
      return { abort: 'entity-changed', expected: pending.playerId, observed: sample.playerId };
    }

    /* --- 3. andar mudou: interrompe, nao reinterpreta como chegada --- */
    if (sample.position.z !== pending.target.z) {
      state.pendingStep = null;
      return { abort: 'floor-changed', expectedZ: pending.target.z,
        observedZ: sample.position.z };
    }

    /* --- 4. chegou ao TILE DESTE PASSO --- */
    if (sameTile(sample.position, pending.target)) {
      state.pendingStep = null;
      state.attempts = 0;
      state.lastPosition = sample.position;
      return { confirmed: true };
    }

    /* --- 5. ainda na origem ---
     *
     * DUAS leituras possiveis desta mesma observacao, e a diferenca importa:
     *
     *   a) o passo esta' em voo — o jogo ainda nao processou;
     *   b) o passo NAO aconteceu — parede, obstaculo, cooldown.
     *
     * Distinguir exige um teto. Antes eu esperava `PROGRESS_TIMEOUT_MS`
     * (2500 ms) sempre, mas isso fazia uma rota presa ficar em `hold` para
     * sempre quando os ticks vinham rapidos: 7 ticks de 300 ms = 2100 ms,
     * abaixo do prazo, e o teste de "rota presa reporta erro" nunca via o
     * `stuck`.
     *
     * Regra: cada amostra NOVA (tick maior) mostrando a posicao de origem
     * conta como uma tentativa sem progresso. Ao atingir STUCK_LIMIT o
     * chamador ve' `attempts` alto e o contorno `clockwise` entra; em
     * STALL_LIMIT a rota reporta `stuck`. Amostra repetida (mesmo tick) nao
     * conta — essa e' a guarda de nao-duplicar, acima. */
    if (sameTile(sample.position, pending.from)) {
      pending.originSamples = (pending.originSamples || 0) + 1;
      if (pending.originSamples >= STUCK_LIMIT || now - pending.sentAt >= PROGRESS_TIMEOUT_MS) {
        state.pendingStep = null;
        state.attempts += 1;
        state.lastPosition = sample.position;
        return { confirmed: true, reason: 'no-progress', blockedTile: pending.target };
      }
      return { hold: 'await-position-sample' };
    }

    /* --- 6. nem origem nem alvo: deslocamento inesperado ---
     * Pode ser overshoot do proprio passo ou algo externo movendo o
     * personagem. Nao reinterpretar como sucesso: descarta o pendente e deixa
     * o proximo tick recalcular a rota da posicao real. */
    state.pendingStep = null;
    return { abort: 'unexpected-displacement', from: pending.from,
      target: pending.target, observed: { ...sample.position } };
  }

  /** Passo pendente passou do prazo sem confirmacao. */
  function checkTimeout(now) {
    const pending = state.pendingStep;
    if (!pending) return;
    if (now - pending.sentAt < PROGRESS_TIMEOUT_MS) return;
    state.pendingStep = null;
    /* Nao avanca indice: o passo nao aconteceu. Incrementa `attempts` para o
     * contorno `clockwise` entrar em acao no proximo despacho. */
    state.attempts += 1;
  }

  /**
   * Avisa o motor que ele NAO foi consultado neste tick.
   *
   * POR QUE: `rpm-combat-runtime.cjs` roda o walker em paralelo com o combate,
   * mas PULA o walker enquanto `last.status === 'combat'`, durante
   * capture/revive, ou quando a regra do monstro e' `movement: 'stand'`.
   * Nesses ticks `runWalkerTick` devolve `null` sem chamar `step`.
   *
   * O passo pendente daquele instante continua "em voo". Na retomada, o
   * primeiro `step` compara a amostra com esse pendente velho e devolve
   * `hold: await-position-sample` — a rota parece travada por ate'
   * PROGRESS_TIMEOUT_MS (2500 ms) mesmo com tudo em ordem.
   *
   * Medido: 4 testes de RPM falhavam com `expected 'move', actual 'hold'`
   * exatamente nessa retomada apos o combate.
   *
   * POR QUE UM METODO E NAO UM LIMIAR DE TEMPO: o motor nao sabe a cadencia
   * do chamador. Adivinhar por `now` erra quando os ticks sao irregulares
   * (RPM usa 300 ms nos testes e o runtime real varia). O chamador sabe com
   * certeza se pulou — entao ele avisa. */
  function notifySkipped() {
    state.wasSkipped = true;
    inputGen += 1;
    const nowRef = chainProposal?.enviadoEm ?? chainWindow?.openedAt ?? Date.now();
    if (inputLog.length) {
      const lastIn = inputLog[inputLog.length - 1];
      if (lastIn.releaseAtMs > nowRef) lastIn.releaseAtMs = nowRef;
    }
    if (chainWindow) traceWindow(chainWindow, null, 'interrupted');
    chainWindow = null;
    chainProposal = null;
    directionGuard.reset();
    chainState = CHAIN_STATES.INTERRUPTED;
    tentativasSemRota = 0;
    for (const modo of Object.keys(sequenciaLimpa)) {
      sequenciaLimpa[modo] = 0;
      pisoCalibrado[modo] = null;
    }
  }

  function traceWindow(window, confirmados, motivo, bloqueio = null) {
    const despachados = window.steps.length - window.herdados;
    if (walkTrace.length === CHAIN_TRACE_WINDOWS) walkTrace.shift();
    walkTrace.push({ seq: window.seq, despachados, confirmados,
      shortfall: confirmados === null ? null : despachados - confirmados,
      setasMantidas: window.steps.slice(window.herdados).filter(step => step.setaMantida).length,
      cardinalStepMs: Math.round(timing.cardinalStepMs), diagonalStepMs: Math.round(timing.diagonalStepMs),
      waypointInicial: window.waypointInicial, waypointConfirmado: state.index,
      confirmedAbs: absCursor, confirmedOcc, plausibleRange: [...plausibleRange], cursorEvent,
      motivo, parada: window.hold ?? null, bloqueio: bloqueio ? { ...bloqueio } : null });
  }

  function atualizarObstaculos(sample, now) {
    const mapa = JSON.stringify([sample.playerId, sample.mapId, sample.position.z]);
    if (mapaObservado !== mapa) {
      obstaculos.clear();
      tentativeObstaculos.clear();
      criaturasAnteriores.clear();
      suspectEdge = null;
      corridor = null;
      escapeAnterior = null;
      tentativasSemRota = 0;
      mapaObservado = mapa;
    }
    for (const [chave, item] of obstaculos) {
      if (item.venceEm <= now || sameTile(item.pos, sample.position)) {
        obstaculos.delete(chave);
        if (corridor) corridor = null;
      }
    }
    for (const [chave, item] of tentativeObstaculos) {
      if (item.venceEm <= now || sameTile(item.pos, sample.position)
          || obstaculos.has(chave)) {
        tentativeObstaculos.delete(chave);
        if (corridor) corridor = null;
      }
    }
    if (suspectEdge && sameTile(suspectEdge.to, sample.position)) suspectEdge = null;
    const criaturas = new Map();
    for (const c of sample.creatures || []) {
      if (!c || !isPosition(c.pos) || c.pos.z !== sample.position.z || (c.healthPercent ?? c.hp) === 0) continue;
      const anterior = criaturasAnteriores.get(c.id);
      if (anterior && !sameTile(anterior, c.pos)) {
        obstaculos.delete(chainTileKey(c.pos));
        tentativeObstaculos.delete(chainTileKey(c.pos));
      }
      criaturas.set(c.id, c.pos);
    }
    criaturasAnteriores = criaturas;
  }

  function medianOf(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  /* Mantem a diagonal PROPORCIONAL ao cardinal ENQUANTO ela nunca foi medida
   * (`timingHistory.diagonalStepMs` vazio). Sem isso, quando o cardinal cai
   * (400 -> ~300 num cliente rapido) a diagonal ficava congelada no valor
   * inicial (760 ms = 2.6x o cardinal), o pathfinder desligava diagonais
   * (>= 2x cardinal) e o percurso virava canto de 90 graus. SO' reduz, nunca
   * sobe: se o cardinal subir, a diagonal medida-presumida nao infla. */
  function trackUnmeasuredDiagonal() {
    if (timingHistory.diagonalStepMs.length !== 0) return;
    /* Enquanto a diagonal nunca foi medida, acompanha a proporcao inicial do
     * cardinal (so' reduz). Sem isso o cardinal cai (400 -> ~310) e a diagonal
     * congela em 760 ms (2.6x), e o pathfinder desliga diagonais. */
    const alvo = Math.round(timing.cardinalStepMs * CHAIN_DIAGONAL_RATIO_INIT);
    timing.diagonalStepMs = Math.min(timing.diagonalStepMs, alvo);
  }

  function pushTimingSample(modo, measured, minimo, maximo, highConfidence = false) {
    if (!Number.isFinite(measured) || measured <= 0) return;
    const clamped = Math.max(minimo, Math.min(maximo, measured));
    const hist = timingHistory[modo];
    hist.push(clamped);
    if (hist.length > 5) hist.shift();
    const prev = timing[modo];
    const twoAgree = hist.length >= 2 && Math.abs(hist.at(-1) - hist.at(-2)) / Math.max(hist.at(-1), hist.at(-2)) <= 0.16;
    const target = hist.length >= 3 ? medianOf(hist) : (twoAgree ? (hist.at(-1) + hist.at(-2)) / 2 : clamped);
    if (target > prev && highConfidence) {
      const alpha = twoAgree ? 0.85 : CHAIN_CALIBRATE_ALPHA;
      const nextVal = prev + (target - prev) * alpha;
      timing[modo] = Math.max(minimo, Math.min(maximo, nextVal));
    } else {
      const maxStep = target > prev ? (twoAgree ? 0.40 : 0.22) : (twoAgree ? 0.25 : 0.15);
      const boundedRatio = Math.max(1 - maxStep, Math.min(1 + maxStep, target / prev));
      timing[modo] = Math.max(minimo, Math.min(maximo, prev * boundedRatio));
    }
    timing.diagonalStepMs = Math.max(Math.round(timing.cardinalStepMs * 1.4), timing.diagonalStepMs);
    if (modo === 'cardinalStepMs') trackUnmeasuredDiagonal();
  }

  /**
   * Calibracao MULTI-JANELA para janelas curtas.
   *
   * Uma janela menor que o passo do personagem nao contem um passo inteiro,
   * entao `timing[modo]` nunca sairia do valor inicial num char lento e o
   * `pillarTrapAhead` (que exige `timingHistory` nao vazio) ficaria armado
   * para sempre, gerando hold curto e buraco de 30 ms entre comandos
   * (`wk_Arcanine` #100/#123, medido em 2026-12-07).
   *
   * Enquanto o personagem caminha LIMPO (sem minimizado/foco/restore/
   * interrupcao/ambiguidade/obstaculo), acumula uma ancora de posicao
   * (`anchorPos`, `anchorMs`) e observa. A cada amostra que avancou no
   * corredor no MESMO modo do span (`cardinalStepMs`/`diagonalStepMs`),
   * mede-se `elapsed = sampledAtMs - anchorMs` e `tiles = Chebyshev(
   * anchorPos, samplePos)`. O tempo usado e' o relogio REAL entre as duas
   * observacoes: entre elas o corpo andou exatamente `tiles` tiles, entao
   * `elapsed/tiles` e' a taxa de passo media, honesta, mesmo atravessando
   * varias janelas de 250 ms. Uma janela em que o char lento ainda nao saiu
   * do lugar apenas alonga `elapsed` — que e' o correto (ele leva esse tempo
   * mesmo). Trocar de modo reinicia a ancora (misturar cardinais e
   * diagonais invalida o denominador). AO fechar >= 2 tiles e >= 900 ms,
   * alimenta `timingHistory` pela mesma EMA de `calibrarCorredor`.
   */
  function acumularSpanCurto(win, matchedNode, samplePos, sampledAtMs) {
    if (!win || !matchedNode || !sameTile(matchedNode.pos, samplePos)) { spanCurto = null; return; }
    if (!spanCurto) {
      spanCurto = { modo: null, anchorPos: { ...samplePos }, anchorMs: sampledAtMs, prevPos: { ...samplePos } };
      return;
    }
    const sdx = samplePos.x - spanCurto.prevPos.x;
    const sdy = samplePos.y - spanCurto.prevPos.y;
    const stepDist = Math.max(Math.abs(sdx), Math.abs(sdy));
    if (stepDist === 0) return; /* ainda nao andou: alonga elapsed, mantem. */
    /* Reancoragem/teleporte: invalida o span. */
    if (stepDist > 2 || samplePos.z !== spanCurto.prevPos.z) {
      spanCurto = { modo: null, anchorPos: { ...samplePos }, anchorMs: sampledAtMs, prevPos: { ...samplePos } };
      return;
    }
    const stepModo = (sdx === 0 || sdy === 0) ? 'cardinalStepMs' : 'diagonalStepMs';
    if (spanCurto.modo !== null && stepModo !== spanCurto.modo) {
      /* Troca de modo: reancora no tile anterior (fim limpo do modo antigo). */
      spanCurto = { modo: stepModo, anchorPos: { ...spanCurto.prevPos },
        anchorMs: spanCurto.prevMs ?? sampledAtMs, prevPos: { ...samplePos }, prevMs: sampledAtMs };
      return;
    }
    if (spanCurto.modo === null) spanCurto.modo = stepModo;
    spanCurto.prevPos = { ...samplePos };
    spanCurto.prevMs = sampledAtMs;
    const tiles = Math.max(Math.abs(samplePos.x - spanCurto.anchorPos.x),
      Math.abs(samplePos.y - spanCurto.anchorPos.y));
    const elapsed = sampledAtMs - spanCurto.anchorMs;
    if (tiles >= 2 && elapsed >= 900) {
      const minimo = spanCurto.modo === 'cardinalStepMs' ? pisoCadencia : Math.round(pisoCadencia * 1.4);
      const maximo = spanCurto.modo === 'cardinalStepMs' ? CHAIN_CARDINAL_MAX_MS : CHAIN_STEP_CLAMP_MAX_MS;
      pushTimingSample(spanCurto.modo, elapsed / tiles, minimo, maximo, true);
      spanCurto = { modo: spanCurto.modo, anchorPos: { ...samplePos },
        anchorMs: sampledAtMs, prevPos: { ...samplePos }, prevMs: sampledAtMs };
    }
  }

  /**
   * Calibração empírica não-circular:
   * Só calibra um modo quando uma observação real confirma o prefixo percorrido
   * em passo de UM único modo (todo cardinal ou todo diagonal) sobre piso conhecido,
   * sem curvas mistas nem pausa antecipada no destino, descontando a latência de despacho.
   */
  function calibrarCorredor(win, matchedNode, samplePos, sampledAtMs, blockedTile, offsetDirs = []) {
    if (!win || !matchedNode || blockedTile || win.passosObservados || sameTile(win.origin, samplePos)) return;
    if (win.hold === 'sample-expired' || win.hold === 'interrupted') return;
    const nodesSlice = win.corridorSnapshot?.slice(win.originOcc + 1, matchedNode.occ + 1) || [];
    if (!nodesSlice.length) return;
    const onCorridor = sameTile(matchedNode.pos, samplePos);
    if (!onCorridor && (!offsetDirs || !offsetDirs.length)) return;

    // Identifica entradas reais efetivadas nesta janela (descontando latência até startedAtMs).
    const entradas = inputLog.filter(e => !e.cancelled && !e.uncertain
      && e.startedAtMs >= win.openedAt - 50 && e.startedAtMs < sampledAtMs);
    if (!entradas.length) return;

    const todasEntradasCardinais = entradas.every(e => e.dir < 4);
    const dxTotal = samplePos.x - win.origin.x;
    const dyTotal = samplePos.y - win.origin.y;
    const semRetornoCardinal = todasEntradasCardinais && entradas.every(e => {
      const [ex, ey] = STEP_DELTA[e.dir];
      return (dxTotal === 0 ? ex === 0 : ex === 0 || Math.sign(ex) === Math.sign(dxTotal))
        && (dyTotal === 0 ? ey === 0 : ey === 0 || Math.sign(ey) === Math.sign(dyTotal));
    });
    const usarManhattanPuro = !onCorridor && todasEntradasCardinais && semRetornoCardinal
      && nodesSlice.every(n => n.mode === 'cardinalStepMs');

    const modosUsados = new Set(nodesSlice.map(n => n.mode));
    if (!onCorridor && !usarManhattanPuro) {
      for (const d of offsetDirs) modosUsados.add(d < 4 ? 'cardinalStepMs' : 'diagonalStepMs');
    }

    const primeiroInicio = Math.max(win.openedAt, entradas[0].startedAtMs);
    const ultimoFim = entradas.reduce((m, e) => Math.max(m, e.releaseAtMs), primeiroInicio);
    const lastStep = win.steps.at(-1);
    const plannedOcc = lastStep?.occ ?? win.originOcc;
    const shortfallSteps = plannedOcc - matchedNode.occ;
    if (!onCorridor && shortfallSteps >= 6 && matchedNode.occ - win.originOcc <= 3) return;

    // Caso misto:
    // 1) Se base cardinal já foi observada e há >= 2 diagonais ou 1+ com atraso claro, calibra a diagonal.
    // 2) Se há leg predominantemente cardinal (>= 4 cardinais e <= 2 diagonais) com atraso, calibra o cardinal.
    // 3) Se não há histórico ainda e o descompasso em bloco é claro (> 32% mais lento ou mais tiles que o despachado),
    //    escala proporcionalmente mantendo a razão.
    if (modosUsados.size !== 1) {
      cardinalOnlyStreak = 0;
      const diagSlice = nodesSlice.filter(n => n.mode === 'diagonalStepMs');
      const cardUnits = nodesSlice.filter(n => n.mode === 'cardinalStepMs').reduce((s, n) => s + (n.terrainFactor || 1), 0);
      const diagUnits = diagSlice.reduce((s, n) => s + (n.terrainFactor || 1), 0);
      if (onCorridor && matchedNode.occ >= plannedOcc && shortfallSteps <= 0 && cardUnits >= 1 && win.steps.length >= 2) {
        confirmedCardWindows += 1;
      }
      const canMixedSlow = (onCorridor || offsetDirs.length <= 2) && shortfallSteps >= 2 && (diagUnits >= 1 || cardUnits >= 4);
      const canMixedLagged = onCorridor && shortfallSteps === 1;
      const canMixedFast = shortfallSteps < 0 && cardUnits + diagUnits >= 7
        && ((timing.cardinalStepMs <= 410 && timingHistory.cardinalStepMs.length <= 4)
          || timing.cardinalStepMs > 450
          || timing.diagonalStepMs > timing.cardinalStepMs * 2.25);
      if (!canMixedSlow && !canMixedLagged && !canMixedFast) return;
      const arrivedEarly = onCorridor && win.corridorBarrierOcc !== null
        && matchedNode.occ >= win.corridorBarrierOcc && ultimoFim + timing.diagonalStepMs < sampledAtMs;
      if (arrivedEarly) return;
      const ativo = ultimoFim + Math.max(timing.diagonalStepMs * 1.25, 1200) >= sampledAtMs;
      const fim = ativo ? Math.min(sampledAtMs, Math.max(ultimoFim, win.deadline)) : Math.min(sampledAtMs, ultimoFim);
      const elapsedMix = fim - primeiroInicio;
      if (canMixedFast) {
        const predictedMs = cardUnits * timing.cardinalStepMs + diagUnits * timing.diagonalStepMs;
        if (Number.isFinite(elapsedMix) && predictedMs > 0) {
          if (diagUnits >= 1 && timingHistory.cardinalStepMs.length >= 2
              && timing.diagonalStepMs > Math.max(900, timing.cardinalStepMs * 2.25)) {
            const diagFloor = Math.round(timing.cardinalStepMs * 1.85);
            const diagResidual = (elapsedMix - cardUnits * timing.cardinalStepMs) / diagUnits;
            if (Number.isFinite(diagResidual) && diagResidual > 0 && diagResidual < timing.diagonalStepMs * 0.90) {
              pushTimingSample('diagonalStepMs', Math.max(diagFloor, diagResidual),
                Math.round(pisoCadencia * 1.4), CHAIN_STEP_CLAMP_MAX_MS, false);
            }
          }
          const fastBelow400 = timingHistory.cardinalStepMs.length > 0
            && timing.cardinalStepMs < 380 && timing.cardinalStepMs > 310;
          if (elapsedMix < predictedMs * 0.88) {
            const scale = Math.max(0.65, elapsedMix / (predictedMs * 1.02));
            const diagBefore = timing.diagonalStepMs;
            pushTimingSample('cardinalStepMs', timing.cardinalStepMs * scale, pisoCadencia, CHAIN_CARDINAL_MAX_MS, false);
            timing.diagonalStepMs = Math.max(Math.round(timing.cardinalStepMs * 1.4), diagBefore);
            pushTimingSample('diagonalStepMs', diagBefore * scale,
              Math.round(timing.cardinalStepMs * 1.65), CHAIN_STEP_CLAMP_MAX_MS, false);
          } else if (fastBelow400 && shortfallSteps < 0) {
            timing.cardinalStepMs = Math.max(pisoCadencia, timing.cardinalStepMs * 0.88);
            timing.diagonalStepMs = Math.max(Math.round(timing.cardinalStepMs * 1.65), timing.diagonalStepMs * 0.88);
            trackUnmeasuredDiagonal();
          }
        }
        return;
      }
      if ((canMixedSlow || (canMixedLagged && cardUnits >= 4 && diagUnits <= 2))
          && cardUnits >= 4 && diagUnits <= 2 && timingHistory.diagonalStepMs.length >= 1
          && timing.diagonalStepMs <= 1160) {
        const cardElapsed = elapsedMix - diagUnits * timing.diagonalStepMs;
        const predictedCardMs = cardUnits * timing.cardinalStepMs;
        if (Number.isFinite(cardElapsed) && cardElapsed > predictedCardMs * 1.12) {
          const measuredCard = cardElapsed / (cardUnits + 0.55);
          if (measuredCard > timing.cardinalStepMs) {
            pushTimingSample('cardinalStepMs', measuredCard, pisoCadencia, CHAIN_CARDINAL_MAX_MS, cardUnits >= 4);
            return;
          }
        }
      }
      /* Envenenamento da diagonal: em janela `diverged` (`!onCorridor`) o
       * residuo `diagElapsed` acumula tambem o atraso de um desvio lateral que
       * NAO e' passo diagonal — jogar tudo sobre `diagUnits` poucas vezes
       * (ex.: `seq 46: 638->831`) infla a diagonal sem base. So' calibra a
       * diagonal por residuo quando ela foi OBSERVADA no corredor
       * (`onCorridor && diagUnits >= 2`) e limita o salto por janela
       * (`CHAIN_DIAG_RISE_CAP`). A escala proporcional de partida fria
       * (`cardinalStepMs.length < 2`) continua habilitada no ramo `else if`. */
      if ((canMixedSlow || (canMixedLagged && diagUnits >= 2)) && timingHistory.cardinalStepMs.length >= 2) {
        if (!onCorridor || diagUnits < 2) return;
        const diagElapsed = elapsedMix - cardUnits * timing.cardinalStepMs;
        const predictedDiagMs = diagUnits * timing.diagonalStepMs;
        const diagThresh = canMixedSlow ? 1.12 : 1.08;
        if (!Number.isFinite(diagElapsed) || diagElapsed <= predictedDiagMs * diagThresh) return;
        const diagFloor = Math.round(pisoCadencia * 1.4);
        const diagCap = Math.min(timing.diagonalStepMs * 1.5,
          timing.diagonalStepMs * CHAIN_DIAG_RISE_CAP);
        const measuredDiag = Math.min(diagCap, diagElapsed / (diagUnits + 0.55));
        if (measuredDiag > timing.diagonalStepMs) {
          pushTimingSample('diagonalStepMs', measuredDiag, diagFloor, CHAIN_STEP_CLAMP_MAX_MS, diagUnits >= 2);
        }
      } else if (timingHistory.cardinalStepMs.length < 2 && cardUnits + diagUnits >= 3) {
        const predictedMs = cardUnits * timing.cardinalStepMs + diagUnits * timing.diagonalStepMs;
        if (!Number.isFinite(elapsedMix) || predictedMs <= 0) return;
        const threshold = canMixedSlow ? 1.25 : 1.15;
        if (elapsedMix > predictedMs * threshold) {
          const scale = Math.min(1.75, elapsedMix / predictedMs);
          const cardTarget = timing.cardinalStepMs * scale;
          const diagTarget = Math.min(cardTarget * 1.85, timing.diagonalStepMs * scale);
          const diagBefore = timing.diagonalStepMs;
          pushTimingSample('cardinalStepMs', cardTarget, pisoCadencia, CHAIN_CARDINAL_MAX_MS, true);
          timing.diagonalStepMs = Math.max(Math.round(timing.cardinalStepMs * 1.4), diagBefore);
          pushTimingSample('diagonalStepMs', diagTarget, Math.round(pisoCadencia * 1.4), CHAIN_STEP_CLAMP_MAX_MS, true);
        }
      }
      return;
    }

    const modo = nodesSlice[0].mode;
    const offsetUnits = onCorridor ? 0 : offsetDirs.length;
    const unidades = usarManhattanPuro
      ? (Math.abs(dxTotal) + Math.abs(dyTotal))
      : (nodesSlice.reduce((sum, n) => sum + (n.terrainFactor || 1), 0) + offsetUnits);
    if (unidades < 2) return;

    const todasMesmaDirecao = onCorridor
      && nodesSlice.every(n => n.dir === nodesSlice[0].dir)
      && entradas.every(e => e.dir === nodesSlice[0].dir);
    const modoFloor = modo === 'cardinalStepMs' ? pisoCadencia : Math.round(pisoCadencia * 1.4);
    const modoMax = modo === 'cardinalStepMs' ? CHAIN_CARDINAL_MAX_MS : CHAIN_STEP_CLAMP_MAX_MS;

    const chegouAoFimAntes = onCorridor && win.corridorBarrierOcc !== null
      && matchedNode.occ >= win.corridorBarrierOcc && ultimoFim + timing[modo] < sampledAtMs;
    if (chegouAoFimAntes) return;
    if (!todasMesmaDirecao && modo !== 'cardinalStepMs') return;

    const ativoAteFim = ultimoFim + Math.max(timing[modo] * 1.25, 1200) >= sampledAtMs;
    const fimEfetivo = ativoAteFim
      ? Math.min(sampledAtMs, Math.max(ultimoFim, win.deadline))
      : Math.min(sampledAtMs, ultimoFim);
    const elapsed = fimEfetivo - primeiroInicio;
    if (!Number.isFinite(elapsed) || elapsed < modoFloor * unidades * 0.5) return;

    if (modo === 'cardinalStepMs' && shortfallSteps <= 0 && unidades >= 4) {
      cardinalOnlyStreak += 1;
      const unmeasuredDiagonal = timingHistory.diagonalStepMs.length === 0
        && timing.diagonalStepMs + 1 >= timing.cardinalStepMs * 2;
      if (cardinalOnlyStreak >= 3 && (unmeasuredDiagonal || timing.diagonalStepMs > timing.cardinalStepMs * 2.15)) {
        timing.diagonalStepMs = Math.max(
          Math.round(timing.cardinalStepMs * 1.92),
          Math.round(timing.diagonalStepMs * 0.84),
        );
      }
    } else {
      cardinalOnlyStreak = 0;
    }

    const confirmedAll = onCorridor && matchedNode.occ >= plannedOcc && win.steps.length >= 2;
    if (confirmedAll) {
      if (modo === 'cardinalStepMs') confirmedCardWindows += 1;
      if (shortfallSteps < 0 && elapsed < unidades * timing[modo] * 0.88) {
        const fastTarget = Math.max(modoFloor, timing[modo] * 0.94);
        timing[modo] = fastTarget;
        timing.diagonalStepMs = Math.max(Math.round(timing.cardinalStepMs * 1.4), timing.diagonalStepMs);
        if (modo === 'cardinalStepMs') trackUnmeasuredDiagonal();
        return;
      }
      sequenciaLimpa[modo] = (sequenciaLimpa[modo] || 0) + 1;
      const hist = timingHistory[modo];
      const empiricalFloor = hist.length > 0 ? Math.max(modoFloor, Math.round(medianOf(hist) * 0.96)) : modoFloor;
      const reqClean = hist.length > 0 ? 4 : 2;
      if (sequenciaLimpa[modo] >= reqClean && timing[modo] > empiricalFloor) {
        const factor = hist.length > 0 ? 0.96 : 0.88;
        const relaxed = Math.max(empiricalFloor, timing[modo] * factor);
        timing[modo] = Math.abs(relaxed - empiricalFloor) <= 5 ? empiricalFloor : relaxed;
        timing.diagonalStepMs = Math.max(Math.round(timing.cardinalStepMs * 1.4), timing.diagonalStepMs);
        if (modo === 'cardinalStepMs') trackUnmeasuredDiagonal();
      }
      return;
    }

    // Atraso de 1 único passo em pipeline (ex.: 11/12 tiles em 5000 ms a 400 ms) não prova passo mais lento.
    if (onCorridor && shortfallSteps === 1 && elapsed <= (unidades + 1.55) * timing[modo]) {
      return;
    }

    sequenciaLimpa[modo] = 0;
    const reta2Amostras = todasMesmaDirecao && lastObsAtMs !== null
      && entradas[0].startedAtMs <= win.openedAt + 10 && unidades >= 3;
    const tempoMedido = reta2Amostras ? (sampledAtMs - lastObsAtMs) : elapsed;
    const denom = (shortfallSteps >= 2 && onCorridor) ? (unidades + 0.95) : unidades;
    const duracaoPorUnidade = tempoMedido / denom;
    if (duracaoPorUnidade > timing[modo] && onCorridor && matchedNode.occ >= plannedOcc) return;
    pushTimingSample(modo, duracaoPorUnidade, modoFloor, modoMax, unidades >= 3);
  }

  function stepPos(pos, dir) {
    const d = STEP_DELTA[dir];
    return d ? { x: pos.x + d[0], y: pos.y + d[1], z: pos.z } : null;
  }

  function dotVec(a, b, c) {
    return (b.x - a.x) * (c.x - b.x) + (b.y - a.y) * (c.y - b.y);
  }

  function isUturnWaypoint(prevFrom, wpPos, nextWpPos) {
    if (!prevFrom || !wpPos || !nextWpPos) return false;
    return dotVec(prevFrom, wpPos, nextWpPos) < 0;
  }

  function podePularWalkOcupado(startPos, wpAbs, ocupadas, persistentes) {
    if (!waypoints.length) return false;
    const idx = publicIndexFromAbs(wpAbs);
    const point = waypoints[idx];
    if (!point || point.action !== 'walk') return false;
    const nextAbs = wpAbs + 1;
    if (!loop && nextAbs >= waypoints.length) return false;
    const proximo = waypoints[publicIndexFromAbs(nextAbs)];
    if (!proximo || proximo.action !== 'walk' || proximo.pos.z !== startPos.z || sameTile(point.pos, proximo.pos)) {
      return false;
    }
    const ocupadoAdjacente = planeDistance(startPos, point.pos) <= 5
      && !isBoundary(point.pos)
      && ocupadas.some(pos => sameTile(pos, point.pos))
      && Boolean(planner.planTimed(startPos, proximo.pos, timing, persistentes.concat(ocupadas)));
    const semRota = tentativasSemRota >= 2
      && planner.connectivity(startPos, proximo.pos) === 'reachable'
      && Boolean(planner.planTimed(startPos, proximo.pos, timing, persistentes.concat(ocupadas)));
    return ocupadoAdjacente || semRota;
  }

  function buildCorridor(startPos, startAbs, persistentes, ocupadas, tentativos = []) {
    /* Raio de evitacao de criaturas/jogadores ao planejar o corredor. Antes era
     * fixo em 5 tiles: uma criatura a 6..12 tiles so' congelava ao encostar
     * (`chain-occupied`). Calculado AQUI (nao congelado no valor inicial) para
     * acompanhar a calibracao dinamica de `timing.cardinalStepMs`. Clamp 10..16. */
    const creatureAvoidRadius = Math.max(10,
      Math.min(16, Math.ceil(5000 / Math.max(220, timing.cardinalStepMs))));
    /* Distancia (Chebyshev) de um ponto ao SEGMENTO startPos->goal. Usado para
     * decidir se uma criatura entra no planejamento: contar so' a distancia ao
     * `startPos` deixava uma criatura a >raio do inicio MAS em cima do caminho
     * fora do A* — o corredor era planejado ATRAVES dela e o corpo travava em
     * `chain-occupied` sem re-planejar (medido: corredor 3-largo, criatura em
     * x=25, corpo parava em x=24 e nunca desviava). */
    const distToSegment = (p, a, b) => {
      if (!isPosition(p) || !isPosition(a) || !isPosition(b)) return Infinity;
      const abx = b.x - a.x, aby = b.y - a.y;
      const apx = p.x - a.x, apy = p.y - a.y;
      const len2 = abx * abx + aby * aby;
      const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, (apx * abx + apy * aby) / len2));
      const cx = a.x + t * abx, cy = a.y + t * aby;
      return Math.max(Math.abs(p.x - cx), Math.abs(p.y - cy));
    };
    /* Criatura bloqueia o planejamento se esta' dentro do raio do INICIO ou do
     * segmento do proximo trecho (to' o waypoint alvo). */
    const avoidCreature = (p, goal) => !sameTile(p, goal)
      && (planeDistance(startPos, p) <= creatureAvoidRadius || distToSegment(p, startPos, goal) <= 2);
    let baseAbs = startAbs;
    for (let guard = 0; guard < waypoints.length; guard++) {
      if (!loop && baseAbs >= waypoints.length) break;
      const wp = waypoints[publicIndexFromAbs(baseAbs)];
      if (wp.action === 'walk' && wp.pos.z === startPos.z
          && (sameTile(startPos, wp.pos) || podePularWalkOcupado(startPos, baseAbs, ocupadas, persistentes))) {
        baseAbs += 1;
        tentativasSemRota = 0;
        continue;
      }
      break;
    }
    if (!loop && baseAbs >= waypoints.length) {
      return { startAbs: baseAbs, nodes: [], barrierOcc: null, barrierReason: 'finished', unknownBarrierOcc: null,
        uturnTips: new Set(), segments: [], blockedKey: '' };
    }

    const nodes = [{
      occ: 0, pos: { ...startPos }, dir: null, mode: null, terrainFactor: 1,
      completedAbs: baseAbs, uturnTip: false, mandatoryStop: false,
    }];
    let cursorPos = { ...startPos };
    let wpAbs = baseAbs;
    const maxNodes = 64;
    let barrierOcc = null;
    let barrierReason = null;
    let noRouteAtAbs = null;
    const uturnTips = new Set();

    for (let leg = 0; leg < waypoints.length && nodes.length < maxNodes; leg++) {
      if (!loop && wpAbs >= waypoints.length) {
        barrierOcc = nodes.length - 1;
        barrierReason = 'finished';
        break;
      }
      const wpIdx = publicIndexFromAbs(wpAbs);
      const wp = waypoints[wpIdx];
      if (wp.pos.z !== startPos.z) {
        barrierOcc = nodes.length - 1;
        barrierReason = 'floor-change';
        break;
      }
      if (wp.action !== 'walk') {
        if (!CHAIN_APPROACH_ACTIONS.includes(wp.action)) {
          barrierOcc = nodes.length - 1;
          barrierReason = 'chain-boundary';
          break;
        }
        if (planeDistance(cursorPos, wp.pos) <= 1) {
          nodes[nodes.length - 1].mandatoryStop = true;
          barrierOcc = nodes.length - 1;
          barrierReason = 'chain-boundary';
          break;
        }
      }
      if (sameTile(cursorPos, wp.pos)) {
        wpAbs += 1;
        nodes[nodes.length - 1].completedAbs = wpAbs;
        continue;
      }
      if (wp.action === 'walk' && leg > 0 && podePularWalkOcupado(cursorPos, wpAbs, ocupadas, persistentes)) {
        wpAbs += 1;
        nodes[nodes.length - 1].completedAbs = wpAbs;
        continue;
      }

      const nextAbs = wpAbs + 1;
      const nextWp = (loop || nextAbs < waypoints.length) ? waypoints[publicIndexFromAbs(nextAbs)] : null;
      const isUturn = wp.action === 'walk' && nextWp?.action === 'walk' && nextWp.pos.z === cursorPos.z
        && isUturnWaypoint(cursorPos, wp.pos, nextWp.pos);
      const isApproach = wp.action !== 'walk' && CHAIN_APPROACH_ACTIONS.includes(wp.action);
      const colinearApproach = wp.action === 'walk' && nextWp && CHAIN_APPROACH_ACTIONS.includes(nextWp.action)
        && sameTile(wp.pos, nextWp.pos);

      const criaturasNoTrecho = ocupadas.filter(p => avoidCreature(p, wp.pos));
      const grupo = criaturasNoTrecho.length >= 3;
      /* O grupo distante pode se mover antes de chegar. A busca evita suas
       * tiles por custo, enquanto a execucao revalida cada passo e hold. */
      const criaturasBloqueantes = grupo
        ? criaturasNoTrecho.filter(p => planeDistance(cursorPos, p) <= 2) : criaturasNoTrecho;
      const timingTrecho = grupo ? {
        ...timing,
        preferClearance: true,
        softOccupants: criaturasNoTrecho.filter(p => planeDistance(cursorPos, p) > 2),
      } : timing;
      const bloqueios = persistentes.concat(tentativos, criaturasBloqueantes);
      let plano = planner.planTimed(cursorPos, wp.pos, timingTrecho, bloqueios);
      if (!plano?.directions?.length && tentativos.length > 0) {
        /* Gargalo de 1 tile: se so' os TENTATIVOS bloqueiam a rota, tenta de
         * novo sem eles antes de aceitar `map-unconfirmed` (evita falso
         * travamento quando o desvio tentativo fechou o unico caminho). */
        const semTentativos = persistentes.concat(criaturasBloqueantes);
        plano = planner.planTimed(cursorPos, wp.pos, timingTrecho, semTentativos);
      }
      if (!plano?.directions?.length && !grupo && criaturasBloqueantes.length > 0) {
        /* Criaturas DISTANTES em passagem de 1 tile (ou corredor sem desvio)
         * nao podem congelar a rota: `avoidCreature` evita uma criatura a ate'
         * ~12-16 tiles de distancia, e num corredor de 1 tile nao existe
         * alternativa — o A* devolve sem rota e o corpo parava LONGE do
         * waypoint (reproduzido: 5 mobs em x=28 numa passagem 1-wide paravam o
         * body em x=15). Solucao: re-planeja mantendo os obstaculos
         * persistentes/tentativos e apenas criaturas a <= 2 tiles do cursor. O
         * corpo avanca ate' encostar; ai' `passagemOcupada`/`chain-occupied`
         * segura do lado, que e' o comportamento seguro. Se ainda nao houver
         * rota, o `map-unconfirmed` legitimo permanece. */
        const nearOnly = persistentes.concat(tentativos, ocupadas.filter(p => planeDistance(cursorPos, p) <= 2));
        plano = planner.planTimed(cursorPos, wp.pos, timing, nearOnly);
      }
      if (!plano?.directions?.length) {
        if (leg === 0 && wp.action === 'walk') noRouteAtAbs = wpIdx;
        barrierOcc = nodes.length - 1;
        barrierReason = 'map-unconfirmed';
        break;
      }

      let legReached = false;
      for (let dIdx = 0; dIdx < plano.directions.length && nodes.length < maxNodes; dIdx++) {
        const dir = plano.directions[dIdx];
        const nextPos = stepPos(cursorPos, dir);
        if (!nextPos || !planner.canStep(cursorPos, dir)) {
          barrierOcc = nodes.length - 1;
          barrierReason = 'map-unconfirmed';
          break;
        }
        // Não atravessa boundaryTile que não seja o alvo atual.
        if (nodes.length > 1 && isBoundary(nextPos) && !sameTile(wp.pos, nextPos)) {
          barrierOcc = nodes.length - 1;
          barrierReason = 'chain-boundary';
          break;
        }
        const occ = nodes.length;
        let completedAbs = wpAbs;
        let tip = false;
        let mandatoryStop = false;

        if (sameTile(nextPos, wp.pos)) {
          wpAbs += 1;
          completedAbs = wpAbs;
          legReached = true;
          if (isUturn) {
            tip = true;
            uturnTips.add(occ);
          }
          if (colinearApproach) mandatoryStop = true;
        } else if ((isApproach || colinearApproach) && planeDistance(nextPos, wp.pos) <= 1) {
          mandatoryStop = true;
          legReached = true;
        } else if (!isUturn && wp.action === 'walk' && nextWp?.action === 'walk'
            && nextWp.pos.z === startPos.z && !isBoundary(wp.pos)
            && planeDistance(nextPos, wp.pos) === 1 && dotVec(cursorPos, wp.pos, nextWp.pos) > 0
            && (sameTile(nextPos, nextWp.pos) || planner.canStepKnown(nextPos, direction(nextPos, nextWp.pos)))) {
          wpAbs += 1;
          completedAbs = wpAbs;
          legReached = true;
        }

        nodes.push({
          occ, pos: nextPos, dir,
          mode: dir < 4 ? 'cardinalStepMs' : 'diagonalStepMs',
          terrainFactor: planner.terrainFactor(nextPos),
          completedAbs, uturnTip: tip, mandatoryStop,
        });
        cursorPos = nextPos;
        if (mandatoryStop) {
          barrierOcc = occ;
          barrierReason = 'chain-boundary';
          break;
        }
        if (legReached) break;
      }
      if (barrierOcc !== null) break;
    }

    let unknownBarrierOcc = null;
    for (let occ = 1; occ < nodes.length; occ++) {
      if (!planner.canStepKnown(nodes[occ - 1].pos, nodes[occ].dir) || planner.isTileUnknown?.(nodes[occ].pos)) {
        unknownBarrierOcc = occ;
        break;
      }
    }

    const segments = [];
    for (let occ = 1; occ < nodes.length; occ++) {
      const node = nodes[occ];
      const lastSeg = segments.at(-1);
      if (lastSeg && lastSeg.dir === node.dir) {
        lastSeg.endOcc = occ;
        lastSeg.count += 1;
        lastSeg.totalUnits += node.terrainFactor;
      } else {
        segments.push({ startOcc: occ, endOcc: occ, dir: node.dir, mode: node.mode, count: 1, totalUnits: node.terrainFactor });
      }
    }

    return {
      startAbs: baseAbs,
      nodes,
      barrierOcc,
      barrierReason,
      unknownBarrierOcc,
      uturnTips,
      segments,
      noRouteAtAbs,
      blockedKey: makeBlockedKey(persistentes, tentativos, ocupadas),
    };
  }

  /**
   * BFS conhecido no OTMM com distância máxima de `maxSteps` passos (<= 2 na reconciliação,
   * <= 5 na reconexão), respeitando quinas de diagonais e bloqueios obrigatórios.
   */
  function knownPathBetween(from, to, maxSteps, extraBlocked = []) {
    if (sameTile(from, to)) return [];
    if (from.z !== to.z || planeDistance(from, to) > maxSteps) return null;
    const blockedSet = new Set(extraBlocked.map(chainTileKey));
    const queue = [{ pos: from, dirs: [] }];
    const visited = new Set([chainTileKey(from)]);
    while (queue.length) {
      const cur = queue.shift();
      if (cur.dirs.length >= maxSteps) continue;
      for (let dir = 0; dir < 8; dir++) {
        if (!planner.canStepKnown(cur.pos, dir)) continue;
        const np = stepPos(cur.pos, dir);
        const k = chainTileKey(np);
        if (blockedSet.has(k) || visited.has(k)) continue;
        if (!sameTile(np, to) && isBoundary(np)) continue;
        const nextDirs = [...cur.dirs, dir];
        if (sameTile(np, to)) return nextDirs;
        visited.add(k);
        queue.push({ pos: np, dirs: nextDirs });
      }
    }
    return null;
  }

  function hasDirectionInInput(win, targetDir, minTimeOffsetMs = 0) {
    const minT = win.openedAt + minTimeOffsetMs;
    return inputLog.some(e => !e.cancelled && !e.uncertain && e.dir === targetDir && e.releaseAtMs > minT);
  }

  function candidateDirectionPlausible(win, nodes, originOcc, candOcc, offsetDirs, activeMs) {
    if (candOcc <= originOcc) {
      if (!offsetDirs.length) return true;
      // Lateral na origem sem avanço no corredor: exige que alguma direção do desvio tenha sido postada
      // no início da janela e não contradiga um avanço forte de múltiplos passos opostos.
      const firstDir = offsetDirs[0];
      const firstSent = inputLog.find(e => !e.cancelled && !e.uncertain && e.startedAtMs >= win.openedAt - 50);
      if (firstSent && !hasDirectionInInput(win, firstDir)) {
        const [fx, fy] = STEP_DELTA[firstSent.dir];
        const [ox, oy] = STEP_DELTA[firstDir];
        if (fx * ox + fy * oy < 0 && activeMs >= timing.cardinalStepMs * 3) return false;
      }
      return true;
    }
    // Se cruza um U-turn tip entre originOcc e candOcc, exige ter postado a direção de retorno após o tempo mínimo até a ponta.
    let tipTimeMin = 0;
    for (let occ = originOcc + 1; occ <= candOcc; occ++) {
      const n = nodes[occ];
      tipTimeMin += Math.round((n.mode === 'cardinalStepMs' ? Math.max(180, timing.cardinalStepMs * 0.55)
        : Math.max(280, timing.diagonalStepMs * 0.55)) * (n.terrainFactor || 1));
      if (n.uturnTip && occ < candOcc) {
        const nextDir = nodes[occ + 1]?.dir;
        if (nextDir !== undefined && nextDir !== null && !hasDirectionInInput(win, nextDir, Math.max(0, tipTimeMin - 300))) {
          return false;
        }
      }
    }
    // Checagem temporal mínima até candOcc (não aceitar ocorrências impossivelmente distantes no futuro).
    const timeLimit = activeMs + Math.max(450, timing.cardinalStepMs);
    const totalMinMs = tipTimeMin + offsetDirs.length * 180;
    return totalMinMs <= timeLimit;
  }

  function reconcileChain(sample) {
    const win = chainWindow;
    if (!win) return null;
    if (lastReconciledSeq !== null && sample.tick <= lastReconciledSeq) return null;
    if (sample.tick <= win.seq) return null;
    chainWindow = null;
    const sampledAtMs = sample.sampledAtMs ?? win.deadline;
    lastReconciledSeq = sample.tick;

    if (sample.playerId !== win.playerId || sample.mapId !== win.mapId || sample.position.z !== win.origin.z) {
      traceWindow(win, null, 'session-changed');
      inputGen += 1;
      Object.assign(timing, timingInicial);
      timingHistory.cardinalStepMs.length = 0;
      timingHistory.diagonalStepMs.length = 0;
      confirmedCardWindows = 0;
      for (const modo of Object.keys(sequenciaLimpa)) {
        sequenciaLimpa[modo] = 0;
        pisoCalibrado[modo] = null;
      }
      corridor = null;
      suspectEdge = null;
      obstaculos.clear();
      tentativeObstaculos.clear();
      inputLog.length = 0;
      tentativasSemRota = 0;
      chainProposal = null;
      spanCurto = null;
      lastObsAtMs = sampledAtMs;
      cursorEvent = 'reanchor';
      chainState = CHAIN_STATES.FOLLOW;
      prevWindowMinimized = null;
      prevWindowState = null;
      postRestoreGraceWindows = 0;
      focusGraceWindows = 0;
      return null;
    }

    const nodes = win.corridorSnapshot;
    const lastStep = win.steps.at(-1);
    if (!lastStep || !nodes?.length) {
      traceWindow(win, 0, 'sem-passos');
      lastObsAtMs = sampledAtMs;
      return null;
    }

    const entradasValidas = inputLog.filter(e => !e.cancelled && !e.uncertain
      && e.releaseAtMs > win.openedAt && e.startedAtMs < sampledAtMs);
    let activeMs = 0;
    for (const e of entradasValidas) {
      const s = Math.max(win.openedAt, e.startedAtMs);
      const end = Math.min(sampledAtMs, e.releaseAtMs);
      if (end > s) activeMs += end - s;
    }
    const maxPlausibleTiles = Math.max(2, Math.ceil(activeMs / 180) + 2);
    const searchMinOcc = win.originOcc ?? 0;
    const searchMaxOcc = Math.min(
      nodes.length - 1,
      win.corridorBarrierOcc ?? nodes.length - 1,
      searchMinOcc + maxPlausibleTiles,
    );

    // 1. Correspondências exatas primeiro, depois conexão conhecida <= 2 passos no OTMM.
    const exactCands = [];
    const nearCands = [];
    for (let occ = searchMinOcc; occ <= searchMaxOcc; occ++) {
      const node = nodes[occ];
      if (sameTile(node.pos, sample.position)) {
        if (candidateDirectionPlausible(win, nodes, searchMinOcc, occ, [], activeMs)) {
          exactCands.push({ occ, node, stepDist: 0, offsetDirs: [] });
        }
      } else if (planeDistance(node.pos, sample.position) <= 2) {
        const dirs = knownPathBetween(node.pos, sample.position, 2);
        if (dirs && candidateDirectionPlausible(win, nodes, searchMinOcc, occ, dirs, activeMs)) {
          nearCands.push({ occ, node, stepDist: dirs.length, offsetDirs: dirs });
        }
      }
    }

    let cands = exactCands;
    if (!cands.length && nearCands.length) {
      const minStepDist = Math.min(...nearCands.map(c => c.stepDist));
      cands = nearCands.filter(c => c.stepDist === minStepDist);
    }

    const naOrigem = sameTile(win.origin, sample.position);
    let matchedNode = null;
    let matchedOffsetDirs = [];
    let motivo = 'diverged';
    let bloqueio = null;

    if (cands.length) {
      // Confirmar SOMENTE o prefixo comum aos candidatos plausíveis.
      let commonAbs = Math.min(...cands.map(c => c.node.completedAbs));
      const minOcc = Math.min(...cands.map(c => c.occ));
      const maxOcc = Math.max(...cands.map(c => c.occ));
      if (exactCands.length === 0) {
        // Sem correspondência exata (diverged):
        // 1) Se commonAbs avançou 1 além de absCursor, garante que sample chegou à transversal de waypoints[absCursor].
        if (commonAbs > absCursor) {
          const checkIdx = publicIndexFromAbs(absCursor);
          const checkWp = waypoints[checkIdx];
          const prevWp = absCursor > 0 ? waypoints[publicIndexFromAbs(absCursor - 1)]?.pos : null;
          const prevAnchor = prevWp && prevWp.z === sample.position.z && !sameTile(prevWp, checkWp?.pos) ? prevWp : win.origin;
          if (checkWp?.action === 'walk' && !sameTile(prevAnchor, checkWp.pos)
              && dotVec(prevAnchor, checkWp.pos, sample.position) < 0
              && planeDistance(sample.position, checkWp.pos) > 1) {
            commonAbs = absCursor;
          }
        }
        // 2) Se sample já cruzou a transversal do waypoint comum (inclusive por fora de curva), segue adiante.
        const wpIdx = publicIndexFromAbs(commonAbs);
        const curWp = waypoints[wpIdx];
        const nextAbs = commonAbs + 1;
        const nextWp = (loop || nextAbs < waypoints.length) ? waypoints[publicIndexFromAbs(nextAbs)] : null;
        if (curWp?.action === 'walk' && nextWp?.action === 'walk' && nextWp.pos.z === sample.position.z
            && !sameTile(curWp.pos, nextWp.pos)) {
          const prevWp = commonAbs > 0 ? waypoints[publicIndexFromAbs(commonAbs - 1)]?.pos : null;
          const prevAnchor = prevWp && prevWp.z === sample.position.z && !sameTile(prevWp, curWp.pos) ? prevWp : win.origin;
          if (!sameTile(prevAnchor, curWp.pos) && !isUturnWaypoint(prevAnchor, curWp.pos, nextWp.pos)) {
            const pastTransverse = dotVec(prevAnchor, curWp.pos, sample.position) >= 0;
            const towardNext = (nextWp.pos.x - curWp.pos.x) * (sample.position.x - curWp.pos.x)
              + (nextWp.pos.y - curWp.pos.y) * (sample.position.y - curWp.pos.y) > 0;
            const sqSample = (sample.position.x - nextWp.pos.x) ** 2 + (sample.position.y - nextWp.pos.y) ** 2;
            const sqWp = (curWp.pos.x - nextWp.pos.x) ** 2 + (curWp.pos.y - nextWp.pos.y) ** 2;
            const passedCurveOutside = planeDistance(sample.position, curWp.pos) <= 3 && !sameTile(sample.position, prevAnchor);
            if (pastTransverse && ((towardNext && sqSample < sqWp) || passedCurveOutside)) {
              commonAbs = Math.max(commonAbs, commonAbs + 1);
            }
          }
        }
      }
      if (commonAbs > absCursor) {
        syncAbsCursor(commonAbs);
      } else {
        cursorEvent = 'stay';
      }
      confirmedOcc = minOcc;
      plausibleRange = [minOcc, maxOcc];
      if (cands[0].stepDist === 0 && cands.length === 1) {
        matchedNode = cands[0].node;
        const projEndOcc = lastStep.occ ?? searchMinOcc;
        motivo = matchedNode.occ >= projEndOcc ? 'confirmed' : 'lagged';
      } else if (cands[0].stepDist === 0) {
        matchedNode = cands[0].node;
        motivo = 'lagged';
      } else {
        matchedNode = cands[0].node;
        matchedOffsetDirs = cands[0].offsetDirs || [];
        motivo = 'diverged';
      }
    } else {
      // Ausência de correspondência no corredor: tenta reconexão curta até ocorrência futura permitida.
      let bestReconn = null;
      /* `futuroLimite` PRECISA incluir `searchMaxOcc`: sem ele a reconexão
       * buscava até o fim do corredor e, no log real (`seq 11`), casou em
       * `occ=48` — uma volta inteira à frente no loop — saltando `absCursor`
       * de 11 para 21 e pulando 10 waypoints. */
      const futuroLimite = Math.min(nodes.length - 1, win.corridorBarrierOcc ?? nodes.length - 1, searchMaxOcc);
      for (let occ = searchMinOcc + 1; occ <= futuroLimite; occ++) {
        /* Em rota curta em LOOP, pular candidato que represente uma volta
         * inteira adiante (`minFutureAbs - absCursor >= waypoints.length-1`):
         * reconexão é salto curto, nunca "volta completa". */
        const candMinAbs = occ > 0 ? nodes[occ - 1].completedAbs : absCursor;
        if (loop && waypoints.length > 2 && candMinAbs - absCursor >= waypoints.length - 1) continue;
        const dirs = knownPathBetween(sample.position, nodes[occ].pos, 4);
        if (dirs && (!bestReconn || dirs.length < bestReconn.dist)) {
          bestReconn = { occ, node: nodes[occ], dist: dirs.length };
        }
      }
      if (bestReconn) {
        let minFutureAbs = bestReconn.node.occ > 0 ? nodes[bestReconn.node.occ - 1].completedAbs : absCursor;
        const curWp = waypoints[publicIndexFromAbs(minFutureAbs)];
        const nextWp = (loop || minFutureAbs + 1 < waypoints.length) ? waypoints[publicIndexFromAbs(minFutureAbs + 1)] : null;
        if (curWp?.action === 'walk' && nextWp?.action === 'walk' && nextWp.pos.z === sample.position.z
            && !sameTile(curWp.pos, nextWp.pos) && !sameTile(win.origin, curWp.pos)
            && !isUturnWaypoint(win.origin, curWp.pos, nextWp.pos)
            && dotVec(win.origin, curWp.pos, sample.position) >= 0
            && planeDistance(sample.position, curWp.pos) <= 3) {
          minFutureAbs += 1;
        }
        if (minFutureAbs > absCursor) syncAbsCursor(minFutureAbs);
        else cursorEvent = 'off-corridor';
        confirmedOcc = bestReconn.occ;
        plausibleRange = [bestReconn.occ, bestReconn.occ];
      } else {
        let nextWalkAbs = absCursor;
        const curWp = waypoints[publicIndexFromAbs(absCursor)];
        const nextWp = (loop || absCursor + 1 < waypoints.length) ? waypoints[publicIndexFromAbs(absCursor + 1)] : null;
        if (curWp?.action === 'walk' && nextWp?.action === 'walk' && nextWp.pos.z === sample.position.z
            && !sameTile(curWp.pos, nextWp.pos) && !sameTile(win.origin, curWp.pos)
            && !isUturnWaypoint(win.origin, curWp.pos, nextWp.pos)
            && dotVec(win.origin, curWp.pos, sample.position) >= 0
            && planeDistance(sample.position, curWp.pos) <= 3) {
          nextWalkAbs = absCursor + 1;
          syncAbsCursor(nextWalkAbs);
        } else {
          cursorEvent = 'off-corridor';
        }
        corridor = null;
      }
      motivo = 'diverged';
    }

    // 2. Detecção de obstáculo em 2 janelas independentes com oportunidade real de movimento.
    /* Recuperacao pos-minimizado (postRestoreGraceWindows): entrou-se numa janela
     * visivel vinda de uma janela minimizada. O cliente saiu do throttle do
     * DirectX mas pode passar 1-2 janelas ainda parado antes de o render
     * voltar a processar input. Tolera ate' CHAIN_POST_RESTORE_GRACE_WINDOWS
     * janelas sem promover `suspectEdge` a `obstacle` nem calibrar, relaxando
     * imediatamente no primeiro movimento real (evita deadlock se houver um
     * obstaculo real logo na tile de restauracao). */
    if (win.minimized) {
      postRestoreGraceWindows = 0;
    } else if (prevWindowMinimized === true) {
      postRestoreGraceWindows = CHAIN_POST_RESTORE_GRACE_WINDOWS;
    }
    if (!sameTile(win.origin, sample.position)) postRestoreGraceWindows = 0;
    const restorationLag = postRestoreGraceWindows > 0;
    if (postRestoreGraceWindows > 0) postRestoreGraceWindows -= 1;
    /* Troca de foco (background<->focused): sofre o MESMO lag de throttle que a
     * restauracao. A Janela 1 apos a troca congela (`confirmados:0`, shortfall
     * alto) e inflaria timing/obstaculo. Detecta pelo flag do ACK
     * (`win.focusChanged`) ou pela diferenca entre o estado da janela anterior
     * e o atual. Transicoes com `minimized` ficam por conta do
     * `restorationLag` (que ja cobre min->visible); aqui tratamos o caso
     * background<->focused, que antes atravessava sem protecao. */
    const hadFocusSwap = win.focusChanged === true
      || (prevWindowState !== null && windowState !== null && prevWindowState !== windowState
        && (prevWindowState === 'focused' || windowState === 'focused')
        && prevWindowState !== 'minimized' && windowState !== 'minimized');
    if (win.minimized) {
      focusGraceWindows = 0;
    } else if (hadFocusSwap && prevWindowMinimized !== true) {
      focusGraceWindows = 1;
    }
    if (!sameTile(win.origin, sample.position)) focusGraceWindows = 0;
    const focusTransition = hadFocusSwap || focusGraceWindows > 0;
    if (!hadFocusSwap && focusGraceWindows > 0) focusGraceWindows -= 1;
    const exactAmbiguous = exactCands.length > 1;
    let stalledEdge = null;
    if (naOrigem && !exactAmbiguous) {
      const primeiroPasso = win.steps[win.herdados] || win.steps[0];
      const alvo = primeiroPasso?.position;
      const janelaCurta = win.deadline - win.openedAt < 2000;
      const obsAnchorMs = sameObsPos && sameTile(sameObsPos, sample.position) && Number.isFinite(sameObsSinceMs)
        ? sameObsSinceMs : win.openedAt;
      /* Boot frio em janela curta: enquanto o modo da direcao ainda nao foi
       * calibrado (`timingHistory[modo]` vazio), `timing` pode estar no
       * inicial (400/760) e um char 650/1100 parece PARADO cedo demais —
       * falso obstaculo. Piso conservador so' antes da primeira calibracao
       * daquele modo. Depois de calibrado o detector volta ao valor real e
       * o obstaculo verdadeiro continua sendo pego (ver teste de janelas de
       * 250 ms com obstaculo em (102,100)). */
      const limiarMaduro = dirEntrada => {
        const modoMaduro = janelaCurta && dirEntrada >= 4 ? 'diagonalStepMs' : 'cardinalStepMs';
        const calibrado = timingHistory[modoMaduro].length > 0
          || (modoMaduro === 'cardinalStepMs' && confirmedCardWindows >= 1);
        const baseMadura = janelaCurta && !calibrado
          ? Math.max(timing[modoMaduro], modoMaduro === 'diagonalStepMs' ? 1150 : 700)
          : timing[modoMaduro];
        return baseMadura * (janelaCurta ? 1.15 : 0.9);
      };
      /* Janela curta (< 2000 ms): a idade por ENTRADA e' limitada ao tamanho
       * da janela (cada entrada so' vive dentro dela), entao um corpo PARADO
       * por segundos nunca "amadurece" — e o obstaculo real escapava. A
       * verdade fisica e' o tempo desde que o corpo PAROU no tile atual
       * (`obsAnchorMs`), nao a idade do ultimo input: se ele nao sai dali
       * apesar de inputs, e' parede. Na janela longa (5 s) a idade por
       * entrada ja' cobre o caso, e a logica original permanece. */
      if (janelaCurta) {
        const dirAlvo = primeiroPasso?.direcao ?? 0;
        let runStartMs = null;
        let prevStartMs = sampledAtMs;
        for (let i = inputLog.length - 1; i >= 0; i--) {
          const e = inputLog[i];
          if (e.cancelled || e.uncertain) continue;
          if (e.startedAtMs > sampledAtMs) continue;
          if (e.releaseAtMs <= obsAnchorMs) break;
          if (runStartMs !== null && e.releaseAtMs < prevStartMs - 100) break;
          if (e.dir === dirAlvo) {
            if (runStartMs === null && e.releaseAtMs <= win.openedAt) break;
            runStartMs = Math.max(obsAnchorMs, e.startedAtMs);
            prevStartMs = e.startedAtMs;
          } else if (runStartMs !== null) {
            break;
          }
        }
        const teveMaduraCurta = Number.isFinite(runStartMs)
          && sampledAtMs - runStartMs >= limiarMaduro(dirAlvo)
          && !sameTile(win.origin, alvo ?? win.origin);
        if (teveMaduraCurta && alvo && !sameTile(win.origin, alvo)) {
          stalledEdge = { from: win.origin, to: alvo };
        }
      } else {
        const teveMadura = entradasValidas.some(e => sampledAtMs - e.startedAtMs >= limiarMaduro(e.dir));
        if (teveMadura && alvo && !sameTile(win.origin, alvo)) {
          stalledEdge = { from: win.origin, to: alvo };
        }
      }
    } else if (exactCands.length === 1 && matchedNode && matchedNode.occ < (lastStep.occ ?? searchMinOcc)) {
      const proxNode = nodes[matchedNode.occ + 1];
      const stepsAtePos = matchedNode.occ - searchMinOcc;
      const passouMaduro = proxNode && win.steps.some(s => s.occ >= proxNode.occ)
        && entradasValidas.some(e => e.dir === proxNode.dir
          && sampledAtMs - Math.max(e.startedAtMs, win.openedAt + stepsAtePos * timing.cardinalStepMs * 0.65)
            >= timing[proxNode.mode] * 0.9);
      if (passouMaduro && proxNode?.pos && !sameTile(matchedNode.pos, proxNode.pos)) {
        stalledEdge = { from: matchedNode.pos, to: proxNode.pos };
      }
    } else if (!naOrigem && exactCands.length === 0) {
      /* OBSTACULO DINAMICO fora do corredor (reconciliacao `diverged`).
       *
       * Antes, `stalledEdge` so' existia em `naOrigem` ou com correspondencia
       * exata. Como ~70% das janelas reais sao `diverged` (desvio lateral curto
       * a partir de `win.origin`), um objeto dinamico no PRIMEIRO tile
       * planejado nao acumulava suspeita.
       *
       * Regra: exige desvio curto a partir da origem (`planeDistance <= 2` —
       * um salto de 15 tiles para outra regiao nao pode contar como tentativa
       * contra o tile recem-observado), desfalque grande (`shortfall >= 5`),
       * inputs MADUROS consistentes na direcao do primeiro passo planejado,
       * ausencia de avanco NESSA direcao e o alvo conhecido-walkable no OTMM.
       * Ancora na aresta realmente tentada (`win.origin -> primeiro.position`)
       * para preservar a regra de duas oportunidades independentes. */
      const primeiro = win.steps[win.herdados] || win.steps[0];
      const plannedOcc = lastStep?.occ ?? win.originOcc;
      const occAtual = matchedNode?.occ ?? searchMinOcc;
      const shortfall = plannedOcc - occAtual;
      const dirPlano = primeiro?.direcao;
      const alvoOrigem = primeiro?.position;
      if (shortfall >= 5 && dirPlano !== undefined && dirPlano !== null
          && planeDistance(win.origin, sample.position) <= 2) {
        if (alvoOrigem && !sameTile(win.origin, alvoOrigem)) {
          const delta = STEP_DELTA[dirPlano];
          const avancoNaDirecao = delta
            ? (sample.position.x - win.origin.x) * delta[0] + (sample.position.y - win.origin.y) * delta[1]
            : 0;
          const madurosNaDirecao = entradasValidas.filter(e => e.dir === dirPlano
            && sampledAtMs - e.startedAtMs >= timing.cardinalStepMs * 0.9);
          const semAvancarNaDirecao = avancoNaDirecao <= 0;
          const alvoDinamico = planner.canStepKnown(win.origin, dirPlano);
          if (madurosNaDirecao.length >= 1 && semAvancarNaDirecao && alvoDinamico) {
            stalledEdge = { from: { ...win.origin }, to: { ...alvoOrigem } };
          }
        }
      }
    }

    let tentativeTriggered = false;
    if (stalledEdge && !win.minimized && !restorationLag && !focusTransition) {
      const janelaCurtaSusp = win.deadline - win.openedAt < 2000;
      const dirSusp = direction(stalledEdge.from, stalledEdge.to);
      const modoSusp = janelaCurtaSusp && dirSusp >= 4 ? 'diagonalStepMs' : 'cardinalStepMs';
      const minGapSuspMs = janelaCurtaSusp ? Math.max(250, timing[modoSusp] * 0.9) : 0;
      const mesmoPar = suspectEdge && sameTile(suspectEdge.from, stalledEdge.from)
        && sameTile(suspectEdge.to, stalledEdge.to) && suspectEdge.windowSeq < win.seq;
      const mesmoSuspeito = mesmoPar && (!janelaCurtaSusp || !Number.isFinite(suspectEdge.atMs)
        || sampledAtMs - suspectEdge.atMs >= minGapSuspMs);
      if (mesmoSuspeito) {
        if (planner.canStepKnown(stalledEdge.from, dirSusp)) {
          const chave = chainTileKey(stalledEdge.to);
          if (obstaculos.size >= 64 && !obstaculos.has(chave)) obstaculos.delete(obstaculos.keys().next().value);
          obstaculos.set(chave, { pos: { ...stalledEdge.to }, venceEm: sampledAtMs + CHAIN_OBSTACLE_TTL_MS });
          /* Promovido: o desvio tentativo do mesmo tile deixa de existir. */
          tentativeObstaculos.delete(chave);
          bloqueio = { ...stalledEdge.to };
          motivo = 'obstacle';
        }
        suspectEdge = null;
        corridor = null;
      } else if (!mesmoPar) {
        suspectEdge = { from: { ...stalledEdge.from }, to: { ...stalledEdge.to }, windowSeq: win.seq, atMs: sampledAtMs };
        /* DESVIO TENTATIVO em 1 janela: so' quando a janela PROVOU o cliente
         * vivo e o corpo chegou a andar na direcao planejada antes de bater.
         * NAO vale em `naOrigem` (parado na origem continua exigindo 2 janelas
         * para separar lag de parede). */
        if (!naOrigem && planner.canStepKnown(stalledEdge.from, direction(stalledEdge.from, stalledEdge.to))) {
          const proxNode = matchedNode ? nodes[matchedNode.occ + 1] : null;
          const saltoAtePos = matchedNode ? (matchedNode.occ - searchMinOcc) : 0;
          const desfalqueAteFim = lastStep && matchedNode ? ((lastStep.occ ?? searchMinOcc) - matchedNode.occ) : 0;
          const shortfallAtual = (lastStep?.occ ?? win.originOcc) - (matchedNode?.occ ?? searchMinOcc);
          const dirPrimeiro = (win.steps[win.herdados] || win.steps[0])?.direcao;
          const deltaPrimeiro = dirPrimeiro !== undefined && dirPrimeiro !== null ? STEP_DELTA[dirPrimeiro] : null;
          const avancoDir = deltaPrimeiro
            ? (sample.position.x - win.origin.x) * deltaPrimeiro[0] + (sample.position.y - win.origin.y) * deltaPrimeiro[1]
            : 0;
          /* (a) BATIDA SECA — regra fisica: o modo da direcao planejada JA' foi
           * calibrado (senao um cliente a frio `400 -> 650 ms` parece obstaculo),
           * o tempo real CALIBRADO percorrido ate' a posicao casada nao explica o
           * `activeMs`, e o input da direcao estava maduro SEM avancar. */
          const modoCalibrado = Boolean(proxNode)
            && (timingHistory[proxNode.mode].length >= 1
              || (proxNode.mode === 'cardinalStepMs' && confirmedCardWindows >= 1));
          let tempoCaminhadoMs = 0;
          for (let occ = searchMinOcc + 1; occ <= (matchedNode?.occ ?? searchMinOcc) && occ < nodes.length; occ++) {
            const n = nodes[occ];
            tempoCaminhadoMs += timing[n.mode] * (n.terrainFactor || 1);
          }
          const excessoMs = activeMs - tempoCaminhadoMs * 1.15;
          const inputMaduro1_8 = proxNode && entradasValidas.some(e => e.dir === proxNode.dir
            && sampledAtMs - Math.max(e.startedAtMs, win.openedAt + tempoCaminhadoMs * 0.8)
              >= timing[proxNode.mode] * 1.8);
          const batidaSeca = modoCalibrado && !naOrigem && exactCands.length === 1 && Boolean(matchedNode)
            && Boolean(proxNode) && saltoAtePos >= 2 && desfalqueAteFim >= 3
            && excessoMs >= Math.max(1800, timing[proxNode.mode] * 3.0)
            && (activeMs / Math.max(1, saltoAtePos) >= timing[proxNode.mode] * 2.2)
            && Boolean(inputMaduro1_8);
          /* (b) DESVIO LATERAL curto com bloqueio frontal — criterio ja' validado
           * pelo ramo `diverged` (shortfall>=5, sem avanco, input maduro) MAIS
           * tempo ativo suficiente e um modo calibrado. */
          const desvioLateral = !naOrigem && exactCands.length === 0
            && planeDistance(win.origin, sample.position) <= 2
            && shortfallAtual >= 5 && avancoDir <= 0
            && activeMs >= Math.max(1800, timing.cardinalStepMs * 3.0)
            && (timingHistory.cardinalStepMs.length >= 1 || confirmedCardWindows >= 1);
          if (batidaSeca || desvioLateral) {
            const chave = chainTileKey(stalledEdge.to);
            if (tentativeObstaculos.size >= 32 && !tentativeObstaculos.has(chave)) {
              tentativeObstaculos.delete(tentativeObstaculos.keys().next().value);
            }
            tentativeObstaculos.set(chave, { pos: { ...stalledEdge.to }, venceEm: sampledAtMs + CHAIN_TENTATIVE_OBSTACLE_TTL_MS });
            tentativeTriggered = true;
            corridor = null;
          }
        }
      }
    } else if (!naOrigem || exactAmbiguous || win.minimized || restorationLag || focusTransition) {
      suspectEdge = null;
    }
    if (!sameObsPos || !sameTile(sameObsPos, sample.position) || motivo === 'obstacle') {
      sameObsPos = { ...sample.position };
      sameObsSinceMs = sampledAtMs;
    }

    // 3. Calibração honesta sobre observação posterior elegível (ignora janela minimizada, recuperacao pos-restore, troca de foco e batida tentiva).
    const janelaLonga = win.deadline - win.openedAt >= 2000;
    const elegivelCalibrar = win.hold !== 'sample-expired' && !bloqueio && !tentativeTriggered
      && !win.minimized && !restorationLag && !focusTransition && !exactAmbiguous;
    if (elegivelCalibrar && (janelaLonga || win.deadline - win.openedAt >= Math.max(timing.cardinalStepMs, timing.diagonalStepMs))) {
      calibrarCorredor(win, matchedNode, sample.position, sampledAtMs, bloqueio, matchedOffsetDirs);
    }
    /* Janela curta (< 2000 ms) nao cabe um passo inteiro de um char lento:
     * calibra atravessando janelas consecutivas (ver `acumularSpanCurto`).
     * A janela longa ja' calibra de forma honesta por `calibrarCorredor`, e
     * qualquer janela nao elegivel (minimizada/foco/restore/ambiguidade/
     * obstaculo) invalida o span — mediria tempo sujo. */
    if (janelaLonga || !elegivelCalibrar) {
      spanCurto = null;
    } else {
      acumularSpanCurto(win, matchedNode, sample.position, sampledAtMs);
    }

    // Tecla ainda em trânsito 1 tile antes do projetado na virada de curva.
    let inTransitTarget = null;
    if (exactCands.length === 1 && matchedNode && matchedNode.occ === (lastStep.occ ?? -1) - 1
        && lastStep.direcao === nodes[lastStep.occ]?.dir) {
      const holdLimit = lastStep.holdUntil ?? (lastStep.enviadoEm + lastStep.duracao + CHAIN_WINDOW_GRACE_MS);
      if (sampledAtMs <= holdLimit) {
        inTransitTarget = { ...lastStep };
      }
    }

    // Limpa janela antiga e prepara origem física da nova observação.
    const prevHold = (lastStep.setaMantida && lastStep.holdUntil && lastStep.holdUntil + 50 >= sampledAtMs)
      ? { direcao: lastStep.direcao, duracao: lastStep.duracao } : null;
    const confirmados = motivo === 'obstacle' ? 0
      : matchedNode ? Math.max(0, matchedNode.occ - searchMinOcc) : null;
    traceWindow(win, confirmados, motivo, bloqueio);
    lastObsAtMs = sampledAtMs;
    /* Registra o estado de janela desta reconciliacao para a proxima detectar
     * a transicao minimized -> visivel e as trocas de foco. `cameFromMinimized`
     * e' capturado ANTES da sobrescrita para o teste de descarte do corredor
     * logo abaixo nao ler um valor ja' atualizado (bug de ordem). */
    const cameFromMinimized = prevWindowMinimized === true;
    prevWindowMinimized = win.minimized === true;
    prevWindowState = windowState;
    /* Na troca de foco ou restauracao, se a janela nao confirmou nenhum passo,
     * joga o corredor fora: a proxima janela reancora na posicao observada
     * real (evita arrastar corredor de uma geometria que nao vale mais). */
    if ((focusTransition || restorationLag || win.minimized)
        && (confirmados === 0 || cameFromMinimized)) {
      corridor = null;
    }
    if (!corridor || !exactCands.length || !sameTile(exactCands[0]?.node?.pos, sample.position)) {
      corridor = null;
    }
    return {
      result: motivo,
      prevHold,
      inTransitTarget,
      blocked: bloqueio,
      origin: win.origin,
      plausibleRange: [...plausibleRange],
      confirmedAbs: absCursor,
      aproximacao: matchedNode ? { indice: publicIndexFromAbs(matchedNode.completedAbs), origem: win.origin } : undefined,
    };
  }

  /* ===================== FREIO ELASTICO / CORTE N =====================
   * Limite por amostra: N = min(N_base, N_tras, N_frente).
   *   - N_base: orcamento atual da janela cheia (lureStepCap) — preservado.
   *   - N_tras (anti-telagem): com >= 2 selvagens do MESMO cluster atras do
   *     primeiro vetor da rota e ao menos um colado na borda interna do
   *     retangulo conservador, corta no primeiro no' em que algum membro
   *     sairia do ±7 x ±5 centrado no treinador projetado.
   *   - N_frente (corte no cluster a frente): com Perfect+Cluster, corta no
   *     primeiro no' que deixa alcancavel uma ancora cobrindo >= M mobs a
   *     frente, sem avancar alem do cluster.
   * Tudo SO' leitura: nao muta o corredor nem marca waypoint visitado. */
  const behindGroupCut = (nodes, originOcc, sample) => {
    /* No Dynamic Lure, o treinador NAO para por mobs atras: ele segue a rota
     * enquanto o Pokemon recebe `order` para acompanhar e puxar o grupo. */
    if (dynamicLureOn) return Infinity;
    const creatures = (sample.creatures || []).filter(c => c && c.id !== sample.playerId
      && !isOwnSummon(c) && isPosition(c.pos) && c.pos.z === sample.position.z
      && (c.healthPercent ?? c.hp) !== 0);
    if (creatures.length < 2) return Infinity;
    const p0 = sample.position;
    const n1 = nodes[originOcc + 1];
    if (!n1) return Infinity;
    /* Vetor da rota: direcao do primeiro passo. */
    const ux = Math.sign(n1.pos.x - p0.x);
    const uy = Math.sign(n1.pos.y - p0.y);
    if (ux === 0 && uy === 0) return Infinity;
    /* Mob "atras": (mob - p0) . u < 0. */
    const behind = creatures.filter(c => ((c.pos.x - p0.x) * ux + (c.pos.y - p0.y) * uy) < 0);
    if (behind.length < 2) return Infinity;
    /* >= 1 colado na borda interna do retangulo conservador (±7 x ±5). */
    const nearEdge = behind.some(c => Math.abs(c.pos.x - p0.x) >= CHAIN_VIEW_HALF_X - CHAIN_BEHIND_EDGE_MARGIN
      || Math.abs(c.pos.y - p0.y) >= CHAIN_VIEW_HALF_Y - CHAIN_BEHIND_EDGE_MARGIN);
    if (!nearEdge) return Infinity;
    /* Corta no 1o no' em que qualquer membro do grupo sairia do retangulo
     * centrado no treinador PROJETADO (o no'). */
    for (let occ = originOcc + 1; occ < nodes.length; occ++) {
      const c = nodes[occ].pos;
      const out = behind.some(m => Math.abs(m.pos.x - c.x) > CHAIN_VIEW_HALF_X
        || Math.abs(m.pos.y - c.y) > CHAIN_VIEW_HALF_Y);
      if (out) return occ - originOcc;
    }
    return Infinity;
  };

  const frontGroupCut = (nodes, originOcc, sample) => {
    if (!clusterOn) return Infinity;
    const creatures = (sample.creatures || []).filter(c => c && c.id !== sample.playerId
      && !isOwnSummon(c) && isPosition(c.pos) && c.pos.z === sample.position.z
      && (c.healthPercent ?? c.hp) !== 0);
    if (creatures.length < 2) return Infinity;
    const aoe = Number.isInteger(comboW.perfectingLureRange) && comboW.perfectingLureRange >= 1
      ? comboW.perfectingLureRange : 2;
    /* `minCount` EFETIVO alinhado ao target-engine: a regra de `target.monsters[]`
     * que casa com os candidatos observados manda; `combo.minCount` e
     * `hoenn.minWildsToEngage` sao apenas fallback. Bug Power Plant: a regra
     * `minCount=8` estava em `target.monsters[]` e o walker caia em
     * `hoenn.minWildsToEngage=1`, cortando N_base=14 -> 1 com 3 mobs em luring. */
    const monsters = Array.isArray(targetCfg.monsters) ? targetCfg.monsters : [];
    let ruleMin = null;
    for (const mob of creatures) {
      for (const row of monsters) {
        if (!row || typeof row !== 'object') continue;
        const pattern = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : '*';
        if (matchesName(mob.name, pattern)
            && Number.isInteger(row.minCount) && row.minCount > 1) {
          ruleMin = ruleMin === null ? row.minCount : Math.max(ruleMin, row.minCount);
        }
      }
    }
    const fallbackMin = Number.isInteger(comboW.minCount) && comboW.minCount > 1 ? comboW.minCount
      : (Number.isInteger(hoennCfg.minWildsToEngage) && hoennCfg.minWildsToEngage > 0 ? hoennCfg.minWildsToEngage : 1);
    const minCount = ruleMin !== null ? ruleMin : fallbackMin;
    /* N_frente so' atua DEPOIS que o grupo elegivel ja' atinge o minCount
     * efetivo. Com menos que isso o Walker precisa ANDAR para juntar mobs —
     * cortar aqui travaria a rota com 3-4 mobs comuns e HP cheio. */
    if (creatures.length < minCount) return Infinity;
    const M = minCount <= 3 ? minCount : Math.ceil(minCount * 0.75);
    const chew = (a, b) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
    /* Ancora legal = tile walkable coberto por >= M mobs no raio de AoE. */
    const anchorCoversM = center => {
      let count = 0;
      for (const m of creatures) if (chew(center, m.pos) <= aoe) count += 1;
      return count >= M;
    };
    for (let occ = originOcc + 1; occ < nodes.length; occ++) {
      if (anchorCoversM(nodes[occ].pos)) return occ - originOcc;
    }
    return Infinity;
  };

  function computeThrottleN(sample, nodes, originOcc, lureStepCap) {
    const base = lureStepCap != null ? lureStepCap : Infinity;
    const back = behindGroupCut(nodes, originOcc, sample);
    const front = frontGroupCut(nodes, originOcc, sample);
    const n = Math.min(base, back, front);
    /* `limited` = true SO' quando N_tras ou N_frente reduzem o N_base. Um teto
     * `base` finito (janela cheia normal do lure-pace) NAO e' corte: o corredor
     * livre continua com a folga de janela cheia. Bug provado na Power Plant:
     * `base=14` ja' marcava cutLimited e matava a folga de 900 ms sem corte. */
    const limited = (Number.isFinite(back) && back < base)
      || (Number.isFinite(front) && front < base);
    const cut = {
      base: Number.isFinite(base) ? base : null,
      behind: Number.isFinite(back) ? back : null,
      front: Number.isFinite(front) ? front : null,
      n: Number.isFinite(n) ? Math.max(0, n) : null,
      limited,
    };
    return { n: Number.isFinite(n) ? Math.max(0, n) : Infinity, cut };
  }

  function openChainWindow(sample, now, remainingMs, reconciliation, windowOptions = {}) {
    if (!planner?.planTimed || !planner.hasMap() || state.pendingStairs || !waypoints.length) return false;
    const lureStepCap = Number.isInteger(windowOptions?.maxSteps) && windowOptions.maxSteps >= 1
      ? Math.min(CHAIN_MAX_STEPS, windowOptions.maxSteps) : null;
    if (!state.started) {
      state.started = true;
      if (startNearest) syncAbsCursor(nearestIndex(sample.position), 'init');
    }
    if (!sameObsPos || !sameTile(sameObsPos, sample.position)) {
      sameObsPos = { ...sample.position };
      sameObsSinceMs = now;
    }
    atualizarObstaculos(sample, now);
    const ocupadas = (sample.creatures || []).filter(c => c && c.id !== sample.playerId && !isOwnSummon(c)
      && isPosition(c.pos) && c.pos.z === sample.position.z && (c.healthPercent ?? c.hp) !== 0).map(c => c.pos);
    const persistentes = [...obstaculos.values()].map(item => item.pos);
    const tentativos = [...tentativeObstaculos.values()].map(item => item.pos);

    if (!loop && absCursor >= waypoints.length) {
      state.finished = true;
      return false;
    }
    const waypoint = waypoints[publicIndexFromAbs(absCursor)];
    if (waypoint.pos.z !== sample.position.z || (waypoint.action !== 'walk'
        && (!CHAIN_APPROACH_ACTIONS.includes(waypoint.action) || planeDistance(sample.position, waypoint.pos) <= 1))) {
      chainState = CHAIN_STATES.EXEC_WP;
      return false;
    }

    // Reutiliza o corredor se origem/bloqueios/z seguem compatíveis; senão reconstrói a partir da posição observada.
    const blockedKey = makeBlockedKey(persistentes, tentativos, ocupadas);
    let originOcc = 0;
    if (corridor && corridor.nodes.length && (corridor.noRouteAtAbs === null || corridor.noRouteAtAbs === undefined)
        && corridor.blockedKey === blockedKey && corridor.nodes[0].pos.z === sample.position.z) {
      const idx = corridor.nodes.findIndex((n, i) => i >= confirmedOcc && sameTile(n.pos, sample.position));
      if (idx >= 0 && corridor.nodes.length - 1 - idx >= 1
          && (corridor.nodes.length - 1 - idx >= CHAIN_MAX_STEPS || corridor.barrierOcc !== null)) {
        originOcc = idx;
      } else {
        corridor = null;
      }
    } else {
      corridor = null;
    }

    if (!corridor) {
      corridor = buildCorridor(sample.position, absCursor, persistentes, ocupadas, tentativos);
      if (corridor.startAbs > absCursor) syncAbsCursor(corridor.startAbs);
      originOcc = 0;
      confirmedOcc = 0;
      plausibleRange = [0, 0];
    }

    if (corridor.noRouteAtAbs !== null && corridor.noRouteAtAbs !== undefined) {
      tentativasSemRota = corridor.noRouteAtAbs === state.index ? tentativasSemRota + 1 : 1;
    } else {
      tentativasSemRota = 0;
    }

    state.pendingStep = null;
    if (reconciliation?.result === 'diverged') {
      state.approachFrom = null;
      state.bestRemaining = null;
      state.orbitSamples = 0;
    }

    const steps = [];
    let herdados = 0;
    const transit = reconciliation?.inTransitTarget;
    if (transit && corridor.nodes[originOcc + 1] && corridor.nodes[originOcc + 2]
        && sameTile(corridor.nodes[originOcc + 1].pos, transit.position)
        && corridor.nodes[originOcc + 2].dir !== transit.direcao) {
      steps.push({ ...transit, occ: originOcc + 1, inherited: true });
      herdados = 1;
    }
    const nextNode = corridor.nodes[originOcc + 1];
    const passoObservado = corridor.unknownBarrierOcc === originOcc + 1 && Boolean(nextNode)
      && planner.isTileUnknown?.(nextNode.pos) && planner.canStep(sample.position, nextNode.dir);

    let ambiguousStopOcc = null;
    if (corridor.barrierOcc !== null && corridor.barrierOcc > originOcc && corridor.barrierOcc < corridor.nodes.length) {
      const collidesEarlier = occ => {
        const p = corridor.nodes[occ].pos;
        const abs = corridor.nodes[occ].completedAbs;
        for (let prev = originOcc; prev < occ; prev++) {
          if (sameTile(corridor.nodes[prev].pos, p) && corridor.nodes[prev].completedAbs < abs) return true;
        }
        return false;
      };
      if (collidesEarlier(corridor.barrierOcc)) {
        let cut = corridor.barrierOcc - 1;
        while (cut > originOcc && collidesEarlier(cut)) cut -= 1;
        if (cut > originOcc) ambiguousStopOcc = cut;
      }
    }

    chainState = CHAIN_STATES.FOLLOW;
    /* FREIO ELASTICO / CORTE: N = min(N_base, N_tras, N_frente). Aplicado ANTES
     * de abrir a janela; nao muta o corredor nem marca waypoint visitado. */
    const throttle = computeThrottleN(sample, corridor.nodes, originOcc, lureStepCap);
    lastCorridorCut = throttle.cut;
    const effectiveCap = throttle.n === Infinity ? lureStepCap
      : Math.min(lureStepCap == null ? Infinity : lureStepCap, throttle.n);
    chainWindow = {
      seq: sample.tick,
      playerId: sample.playerId,
      mapId: sample.mapId,
      origin: { ...sample.position },
      originOcc,
      openedAt: now,
      deadline: now + remainingMs,
      corridorSnapshot: corridor.nodes,
      corridorBarrierOcc: corridor.barrierOcc,
      ambiguousStopOcc,
      lureStepCap: effectiveCap == null || !Number.isFinite(effectiveCap) ? null : Math.max(0, effectiveCap),
      cutLimited: throttle.cut.limited === true,
      ocupadas,
      persistentes,
      waypointInicial: state.index,
      prevHold: reconciliation?.prevHold ?? null,
      /* Janela abriu apos reconciliacao `diverged`: projecao da janela anterior
       * nao casou com a posicao observada. Usado para clampar a projecao exposta
       * no `chainDiagnostics` (que exige TAMBEM distancia real >2 SQM do no'
       * confirmado, para nao afetar diagonal/curva em U legitima). */
      diverged: reconciliation?.result === 'diverged',
      passosObservados: Boolean(passoObservado),
      steps,
      herdados,
      hold: null,
      minimized: false,
      focusChanged: false,
    };
    return true;
  }

  function stepChain(sample, sink, now) {
    dispatchNow = now;
    const window = chainWindow;
    const hold = reason => ({ action: 'hold', emitted: [], reason });
    if (!window || window.seq !== sample.tick || chainProposal || now < window.openedAt) return hold('await-position-sample');
    if (chainState === CHAIN_STATES.INTERRUPTED) return hold('interrupted');
    if (window.hold) return hold(window.hold);
    const waitForSample = reason => { window.hold = reason; chainState = CHAIN_STATES.AWAIT_OBS; return hold(reason); };
    const enviados = window.steps.length - window.herdados;
    if (window.passosObservados && enviados) return waitForSample('await-position-sample');
    if (window.steps.length >= CHAIN_MAX_STEPS || now >= window.deadline) return waitForSample('chain-budget');
    /* N = 0 (corte anti-telagem / corte no cluster a frente): segura EXPLICITAMENTE
     * sem andar. Sem isto `maxSteps=0` era descartado e o corredor andava cheio. */
    if (window.lureStepCap != null && window.lureStepCap <= 0) return waitForSample('corridor-cut');
    if (window.lureStepCap != null && window.steps.length >= window.lureStepCap) {
      return waitForSample(window.cutLimited ? 'corridor-cut' : 'lure-pace');
    }
    const lastInput = inputLog.at(-1);
    const holdExpiring = walker.continuousInput !== false
      && window.deadline - window.openedAt < 2000
      && window.steps.length === 0
      && lastInput && lastInput.gen === inputGen
      && !lastInput.cancelled && !lastInput.uncertain
      && lastInput.holdMs > 40
      && lastInput.releaseAtMs <= chainNextAt + 60
      && now >= lastInput.releaseAtMs - 60;
    if (now < chainNextAt && !holdExpiring) return hold('cadence');

    const nodes = window.corridorSnapshot;
    const estOcc = window.steps.length ? window.steps.at(-1).occ : window.originOcc;
    const curNode = nodes[estOcc];
    const position = curNode?.pos ?? window.origin;
    const curAbs = curNode?.completedAbs ?? absCursor;
    const index = publicIndexFromAbs(curAbs);
    let nextNode = nodes[estOcc + 1] ?? null;
    if (window.ambiguousStopOcc != null && estOcc >= window.ambiguousStopOcc) {
      return waitForSample('await-position-sample');
    }

    if (!nextNode) {
      if (corridor?.barrierReason === 'chain-boundary' || corridor?.barrierReason === 'floor-change') {
        chainState = CHAIN_STATES.EXEC_WP;
        return waitForSample('chain-boundary');
      }
      if (corridor?.barrierReason === 'finished') {
        return waitForSample('await-position-sample');
      }
      // Sem rota no corredor — tenta escape em área isolada se na origem.
      let move = null;
      let escape = false;
      const point = waypoints[index];
      if (!window.steps.length && point?.action === 'walk' && !planner.isTileBlocked(point.pos)) {
        const destinoDoPasso = (origem, d) => stepPos(origem, d);
        const passagemOcupada = (origem, d) => {
          const dest = destinoDoPasso(origem, d);
          return window.ocupadas.some(p => sameTile(p, dest) || (d >= 4
            && (sameTile(p, { ...origem, x: dest.x }) || sameTile(p, { ...origem, y: dest.y }))));
        };
        const segura = (origem, d) => {
          if (!planner.canStepKnown(origem, d) || passagemOcupada(origem, d)) return false;
          const dest = destinoDoPasso(origem, d);
          return !isBoundary(dest) && !window.persistentes.some(p => sameTile(p, dest));
        };
        const vizinhas = [0, 1, 2, 3].filter(d => segura(position, d))
          .map(d => {
            const p = destinoDoPasso(position, d);
            return { direcao: d, pos: p, livres: [0, 1, 2, 3].filter(dd => segura(p, dd)).length };
          })
          .filter(v => !sameTile(v.pos, escapeAnterior))
          .sort((a, b) => b.livres - a.livres || planeDistance(a.pos, point.pos) - planeDistance(b.pos, point.pos));
        if (vizinhas.length) {
          move = vizinhas[0].direcao;
          escape = true;
        }
      }
      if (move === null) return waitForSample(corridor?.barrierReason || 'map-unconfirmed');
      const target = stepPos(position, move);
      const duracao = Math.max(pisoCadencia, Math.round(timing.cardinalStepMs * planner.terrainFactor(target)));
      const continuousInput = walker.continuousInput !== false;
      const holdUntil = Math.min(window.deadline, now + duracao);
      const holdMs = continuousInput ? Math.min(CHAIN_HOLD_MAX_MS, Math.max(40, Math.round(holdUntil - now))) : undefined;
      chainProposal = {
        gen: inputGen, window, occ: estOcc, position: target, index, absIndex: curAbs,
        advances: 0, enviadoEm: now, duracao, modo: 'cardinalStepMs', direcao: move, escape: true,
        holdMs: holdMs || 0, holdUntil,
      };
      state.lastDispatchAt = now;
      state.nextStepDelay = duracao;
      chainNextAt = now + state.nextStepDelay;
    sink.command('walk', move, holdMs ? { holdMs, repeatMs: repeatMsCfg, holdUntil } : undefined);
      return { action: 'move', emitted: [['walk', move]], direction: move, index,
        projected: Boolean(window.steps.length), expected: target, reason: 'chain-escape' };
    }

    let move = nextNode.dir;
    let target = nextNode.pos;
    if (!(window.passosObservados ? planner.canStep(position, move) : planner.canStepKnown(position, move))) {
      return waitForSample('map-unconfirmed');
    }

    /* ANTI-ZIGZAG: o plano pode pedir uma direcao que contradiz a anterior
     * (ex.: north logo depois de south). Medido no cliente real, isso virava
     * corpo oscilando. A guarda devolve a direcao anterior quando a troca e'
     * uma inversao em <150ms ou quando houve 3 trocas duras seguidas.
     *
     * Seguranca: a guarda pode devolver uma direcao diferente do plano. So'
     * aceitamos se ela ainda for legal do tile atual E nao estiver ocupada.
     * Caso contrario seguimos com o plano — nunca travamos a rota pela guarda. */
    const seguraDirecao = (d) => Number.isInteger(d) && d >= 0 && d <= 7
      && (window.passosObservados ? planner.canStep(position, d) : planner.canStepKnown(position, d));
    /* Rota mudou de fato: waypoint/objetivo diferente. Uma volta em U (ida e
     * volta) e' rota legitima, nao oscilacao. Reset por objetivo impede que a
     * guarda segure a direcao antiga quando o proprio plano virou. */
    const objetivoAtual = String(state.index);
    if (objetivoAtual !== directionGuardGoal) {
      directionGuard.reset();
      directionGuardGoal = objetivoAtual;
    }
    const suavizada = directionGuard.smooth(move);
    if (suavizada !== move && seguraDirecao(suavizada)) {
      move = suavizada;
      target = stepPos(position, move);
    }

    const passagemOcupada = (origem, direcao) => {
      const dest = stepPos(origem, direcao);
      return window.ocupadas.some(pos => sameTile(pos, dest) || (direcao >= 4
        && (sameTile(pos, { ...origem, x: dest.x }) || sameTile(pos, { ...origem, y: dest.y }))));
    };
    if (passagemOcupada(position, move)) {
      /* Criatura (ou jogador) no PROXIMO tile do corredor. Antes so'
       * seguravamos a janela (`chain-occupied`) e o corredor era reusado igual
       * no proximo sample — o corpo ficava parado ao lado da criatura PARA
       * SEMPRE (medido: corredor 3-largo, criatura em x=25, corpo travado em
       * x=24). Agora registramos a tile bloqueada como obstaculo TENTATIVO (TTL
       * curto) e descartamos o corredor: a proxima janela re-planeja DESVIANDO
       * pelo caminho livre. Se nao houver alternativa (corredor de 1 tile), o
       * A* devolve sem rota e o comportamento de espera continua, mas limpo. */
      const dest = stepPos(position, move);
      if (dest) {
        const chave = chainTileKey(dest);
        if (tentativeObstaculos.size >= 32 && !tentativeObstaculos.has(chave)) {
          tentativeObstaculos.delete(tentativeObstaculos.keys().next().value);
        }
        tentativeObstaculos.set(chave, { pos: { ...dest }, venceEm: now + CHAIN_TENTATIVE_OBSTACLE_TTL_MS });
      }
      corridor = null;
      return waitForSample('chain-occupied');
    }

    // Faixa plausível ao longo dos custos por modo (cardinal/diagonal) desde a abertura da janela.
    const elapsedSinceOpen = Math.max(0, now - window.openedAt);
    let cumSlow = 0;
    let cumFast = 0;
    let slowOcc = window.originOcc;
    let fastOcc = window.originOcc;
    for (let occ = window.originOcc + 1; occ < nodes.length; occ++) {
      const n = nodes[occ];
      const base = timing[n.mode] * (n.terrainFactor || 1);
      cumSlow += base * 1.15;
      cumFast += Math.max(180, base * 0.85);
      if (cumSlow <= elapsedSinceOpen) slowOcc = occ;
      if (cumFast <= elapsedSinceOpen) fastOcc = occ;
      if (cumFast > elapsedSinceOpen && occ > estOcc) break;
    }
    const prevMove = window.steps.at(-1)?.direcao ?? window.prevHold?.direcao ?? null;
    let turnAnticipateSafe = true;
    if (prevMove !== null && prevMove !== move && window.steps.length > 0) {
      plausibleRange = [Math.min(estOcc, slowOcc), Math.max(estOcc, fastOcc)];
      for (let occ = plausibleRange[0]; occ <= plausibleRange[1]; occ++) {
        const pCand = nodes[occ]?.pos;
        if (!pCand) continue;
        if (!planner.canStepKnown(pCand, move)) { turnAnticipateSafe = false; break; }
        const npCand = stepPos(pCand, move);
        if (isBoundary(npCand) && !nextNode.mandatoryStop) {
          turnAnticipateSafe = false;
          break;
        }
      }
      // Só trava por segurança se o passo diagonal atual/boundary exigir observação real
      // (quina desconhecida/boundary obrigatório com incerteza severa de passo).
      if (!turnAnticipateSafe && move >= 4 && !planner.canStepKnown(position, move)) {
        return waitForSample('await-position-sample');
      }
      chainState = CHAIN_STATES.APPROACH_CURVE;
    } else {
      plausibleRange = [Math.min(estOcc, slowOcc), Math.max(estOcc, fastOcc)];
      chainState = CHAIN_STATES.FOLLOW;
    }

    const modo = nextNode.mode;
    const duracao = Math.max(pisoCadencia, Math.round(timing[modo] * nextNode.terrainFactor));
    const last = window.steps.at(-1);
    const continuousInput = walker.continuousInput !== false;
    const remainingMs = window.deadline - now;
    const canStartTurn = continuousInput && last && last.direcao !== move && turnAnticipateSafe
      && last.holdUntil < window.deadline && remainingMs >= duracao / 2
      && !nextNode.mandatoryStop && !nextNode.uturnTip
      && nodes.slice(plausibleRange[0], plausibleRange[1] + 1).every(node => !passagemOcupada(node.pos, move));
    const shortInitialWindow = continuousInput && !last && window.deadline - window.openedAt < duracao;
    if (!shortInitialWindow && !canStartTurn && now + duracao > window.deadline && (!last
        || window.deadline - last.enviadoEm <= Math.max(600, last.duracao + 10))) {
      return waitForSample('chain-budget');
    }

    // Calcula barreira à frente a partir de estOcc para teto absoluto do holdUntil (deadline + graceMs).
    // Quando o corredor foi CORTADO por limite/curva (N_tras/N_frente), NAO
    // adiciona a folga de 900 ms: a seta subiria alem do no' de encontro e
    // telava (overshoot do seq 48-49, WP 13->14). O teto fica no proprio prazo.
    const tetoJanela = window.cutLimited ? window.deadline : window.deadline + CHAIN_WINDOW_GRACE_MS;
    const horizonMs = Math.max(duracao, tetoJanela - now);
    const capRemaining = window.lureStepCap != null ? (window.lureStepCap - window.steps.length) : Infinity;
    let tempoAteBarreira = duracao;
    let tipoBarreira = 'livre';
    let cornerBlockedAhead = !planner.canStepKnown(target, move);
    if (capRemaining <= 1) {
      tipoBarreira = 'parada';
    } else if (nextNode.mandatoryStop || nextNode.uturnTip
        || (window.ambiguousStopOcc != null && estOcc + 1 === window.ambiguousStopOcc)
        || (!loop && nextNode.completedAbs >= waypoints.length && estOcc + 1 === nodes.length - 1)) {
      if (waypoints[publicIndexFromAbs(curAbs)]?.action !== 'walk') {
        tipoBarreira = 'approach';
      } else if (window.ambiguousStopOcc != null && estOcc + 1 === window.ambiguousStopOcc) {
        tipoBarreira = 'parada';
      } else if (nextNode.uturnTip && (loop || nextNode.completedAbs < waypoints.length)) {
        tipoBarreira = 'uturn';
      } else {
        tipoBarreira = 'parada';
      }
    } else {
      for (let occ = estOcc + 2; occ < nodes.length; occ++) {
        const n = nodes[occ];
        const prevPos = nodes[occ - 1].pos;
        // Se muda de direção, a perna de `move` termina em `occ - 1` antes de somar a nova direção.
        if (n.dir !== move) {
          cornerBlockedAhead = !planner.canStepKnown(prevPos, move);
          tipoBarreira = 'curva-segura';
          break;
        }
        if (!planner.canStepKnown(prevPos, n.dir) || planner.isTileUnknown?.(n.pos) || passagemOcupada(prevPos, n.dir)) {
          tipoBarreira = 'parada';
          break;
        }
        const dStep = Math.max(pisoCadencia, Math.round(timing[n.mode] * n.terrainFactor));
        tempoAteBarreira += dStep;
        if (occ - estOcc >= capRemaining) {
          tipoBarreira = 'parada';
          break;
        }
        if (window.ambiguousStopOcc != null && occ === window.ambiguousStopOcc) {
          tipoBarreira = 'parada';
          break;
        }
        if (n.mandatoryStop || (!loop && n.completedAbs >= waypoints.length && occ === nodes.length - 1)) {
          tipoBarreira = waypoints[publicIndexFromAbs(curAbs)]?.action !== 'walk' ? 'approach' : 'parada';
          break;
        }
        if (n.uturnTip) {
          tipoBarreira = (loop || n.completedAbs < waypoints.length) ? 'uturn' : 'parada';
          break;
        }
        if (tempoAteBarreira >= horizonMs) break;
      }
    }
    if (tipoBarreira === 'livre' && corridor?.barrierOcc !== null && tempoAteBarreira < horizonMs) {
      if (corridor.barrierReason === 'finished' || corridor.barrierReason === 'chain-boundary' || corridor.barrierReason === 'floor-change') {
        tipoBarreira = waypoints[publicIndexFromAbs(curAbs)]?.action !== 'walk' ? 'approach' : 'parada';
      }
    }

    state.lastDispatchAt = now;
    const jitterMaxMs = continuousInput && walker.stepIntervalMs == null ? 15 : 40;
    state.nextStepDelay = duracao + (humanize ? Math.round(rand() * jitterMaxMs) : 0);
    chainNextAt = now + state.nextStepDelay;

    let holdUntil = tetoJanela;
    let holdMs;
    if (continuousInput && !window.passosObservados && planner.canStepKnown(position, move)) {
      if (tipoBarreira === 'approach') {
        holdUntil = Math.min(window.deadline, now + duracao + 40);
        holdMs = duracao;
      } else if (tipoBarreira === 'parada') {
        const stopCeiling = now + Math.max(duracao, tempoAteBarreira);
        holdUntil = Math.min(tetoJanela, stopCeiling);
        holdMs = Math.max(40, Math.min(CHAIN_HOLD_MAX_MS, Math.round(holdUntil - now)));
      } else if (tipoBarreira === 'uturn') {
        const uturnCeiling = now + Math.max(state.nextStepDelay + 60, tempoAteBarreira + 80);
        holdUntil = Math.min(tetoJanela, uturnCeiling);
        holdMs = Math.max(40, Math.min(CHAIN_HOLD_MAX_MS, Math.round(holdUntil - now)));
      } else if (tipoBarreira === 'curva-segura') {
        const nextCornerNode = nodes[estOcc + 2];
        const overPos = stepPos(target, move);
        const cornerStepPos = (overPos && nextCornerNode) ? stepPos(overPos, nextCornerNode.dir) : null;
        /* Bolso de parede a frente: a curva gira para uma direcao BLOQUEADA
         * logo depois do vertice (`overPos`) ou do passo seguinte
         * (`cornerStepPos`). Empurrar o hold ate' `deadline + 200` aqui faz o
         * boneco deslizar 1-2 tiles alem do vertice e entrar no bolso
         * (`(2955,2316)`, `(2972,2314)` no log ao vivo). */
        const wallPocketAhead = Boolean(nextCornerNode && overPos
          && (!planner.canStepKnown(overPos, nextCornerNode.dir)
            || (cornerStepPos && !planner.canStepKnown(cornerStepPos, nextCornerNode.dir))));
        const pillarTrapAhead = tempoAteBarreira === duracao
          && modo === 'cardinalStepMs'
          && timingHistory.cardinalStepMs.length === 0
          && confirmedCardWindows < 2
          && wallPocketAhead;
        if (pillarTrapAhead) {
          holdUntil = Math.min(tetoJanela, now + pisoCadencia);
          holdMs = Math.max(40, Math.min(CHAIN_HOLD_MAX_MS, Math.round(holdUntil - now)));
        } else {
          /* `overlap` é a sobreposição MÍNIMA sobre a chegada do novo comando,
           * para a tecla continuar viva enquanto a troca de direção acontece.
           *
           * MEDIDO 2026-11-30 (`wk_rhyhorn`, 29 buracos): 28 deles eram no
           * MEIO da janela, gap de 180 ms, sempre `holdMs = 220`
           * (`duracao * 0.35`) seguido de um comando diagonal 400 ms depois.
           * O hold vencia antes de o novo comando chegar e a seta subia — a
           * micro-parada. `overlap` é sobreposição, NUNCA substituto do prazo:
           * o hold tem de cobrir até `nextStepDelay` + folga, senão há buraco.
           */
          const overlap = (!turnAnticipateSafe || cornerBlockedAhead)
            ? Math.min(CHAIN_HOLD_OVERLAP_MS, Math.max(60, Math.round(duracao * 0.35)))
            : CHAIN_HOLD_OVERLAP_MS;
          /* Piso absoluto: a tecla precisa sobreviver até o próximo despacho
           * + `overlap`. Não adianta antecipar a curva se a seta sobe antes
           * da nova direção chegar. */
          const ateProximo = state.nextStepDelay + overlap;
          let curveCeiling = now + Math.max(ateProximo, tempoAteBarreira + overlap);
          /* O bonus de cruzar `deadline` (+200) so' vale para curva ABERTA. Com
           * bolso de parede a frente, cruzar a janela empurra alem do vertice
           * para dentro do bolso — nesse caso o teto fica no proprio prazo. */
          if (turnAnticipateSafe && !cornerBlockedAhead && !wallPocketAhead
              && now + tempoAteBarreira >= window.deadline - duracao) {
            curveCeiling = Math.max(curveCeiling, window.deadline + 200);
          }
          if (wallPocketAhead) {
            /* Remove o excesso de `+ overlap`/`+ 200`: contem em `deadline` (ou
             * no piso `ateProximo`), mantendo o hold acima de `pisoCadencia`
             * para nao regredir pillarTrap desarmado (teste de 400 ms). */
            curveCeiling = Math.min(curveCeiling, Math.max(now + ateProximo, window.deadline));
          }
          holdUntil = Math.min(tetoJanela, curveCeiling);
          holdMs = Math.max(40, Math.min(CHAIN_HOLD_MAX_MS, Math.round(holdUntil - now)));
        }
      } else {
        holdUntil = window.lureStepCap != null
          ? Math.min(tetoJanela, now + tempoAteBarreira)
          : Math.min(tetoJanela, now + CHAIN_HOLD_MAX_MS);
        holdMs = Math.max(40, Math.min(CHAIN_HOLD_MAX_MS, Math.round(holdUntil - now)));
      }
    }

    chainProposal = {
      gen: inputGen, window, occ: estOcc + 1, position: target, index, absIndex: curAbs,
      advances: nextNode.completedAbs - window.corridorSnapshot[window.originOcc].completedAbs,
      enviadoEm: now, duracao, modo, direcao: move, escape: false,
      holdMs: holdMs || 0, holdUntil,
    };
    sink.command('walk', move, holdMs ? { holdMs, repeatMs: repeatMsCfg, holdUntil } : undefined);
    return { action: 'move', emitted: [['walk', move]], direction: move, index,
      projected: Boolean(window.steps.length), expected: target };
  }

  function settleChainStep(accepted, ack) {
    if (!chainProposal) return;
    const { gen, window, ...step } = chainProposal;
    chainProposal = null;
    if (gen !== inputGen) return; // Descarta ACK tardio de geração já invalidada.
    /* Estado da janela, defensivo para as duas gramaticas:
     *   - `ack.minimized` booleano (backend novo);
     *   - `ack.windowState` string 'minimized'|'focused'|'background' (backend
     *     antigo, sem o booleano). Aceita os dois e prioriza o booleano quando
     *     ambos vierem. Sem nenhum dos dois, o estado nao muda. */
    const ackMinimized = typeof ack?.minimized === 'boolean'
      ? ack.minimized
      : (typeof ack?.windowState === 'string' ? ack.windowState === 'minimized' : null);
    /* Estado de janela anterior ao ACK, para detectar TROCA DE FOCO. */
    const prevWs = windowState;
    if (ackMinimized !== null) {
      windowMinimized = ackMinimized;
      if (typeof ack?.windowState === 'string') windowState = ack.windowState;
      else windowState = ackMinimized ? 'minimized' : (windowState === 'minimized' ? 'background' : windowState);
      if (ackMinimized && window) window.minimized = true;
    }
    /* Troca de foco (background<->focused, ou qualquer ponta minimized) sofre
     * throttling curto: a proxima janela congela/infla timing. Marca a janela
     * para `reconcileChain` trata-la como transicao (sem calibrar/promover). */
    const ackWindowState = typeof ack?.windowState === 'string'
      ? ack.windowState
      : (ackMinimized !== null ? (ackMinimized ? 'minimized'
        : (prevWs === 'minimized' ? 'background' : prevWs)) : null);
    if (window) {
      const focusChanged = ack?.windowStateChanged === true
        || (prevWs !== null && ackWindowState !== null && ackWindowState !== prevWs
          && (prevWs === 'focused' || ackWindowState === 'focused')
          && prevWs !== 'minimized' && ackWindowState !== 'minimized');
      if (focusChanged) window.focusChanged = true;
    }
    if (accepted === null) {
      const uncertain = ack?.sendUncertain === true;
      if (uncertain) {
        sinkError = ack.error || 'Envio do passo sem confirmação';
        window.hold = 'await-position-sample';
        chainState = CHAIN_STATES.AWAIT_OBS;
      }
      inputLog.push({ gen, dir: step.direcao, startedAtMs: step.enviadoEm, requestedAtMs: step.enviadoEm,
        holdMs: step.holdMs, releaseAtMs: step.enviadoEm, cancelled: !uncertain, uncertain });
      if (inputLog.length > 64) inputLog.shift();
      return;
    }
    if (!accepted) {
      sinkError = ack?.error || 'Falha no envio do passo';
      inputLog.push({ gen, dir: step.direcao, startedAtMs: step.enviadoEm, requestedAtMs: step.enviadoEm,
        holdMs: step.holdMs, releaseAtMs: step.enviadoEm, cancelled: false, uncertain: true });
      window.hold = 'input-uncertain';
      return;
    }
    sinkError = null;
    const atraso = ack?.startedAtMs - ack?.requestedAtMs;
    if (Number.isFinite(atraso) && atraso >= 0 && atraso <= 3500) {
      step.enviadoEm += atraso;
      chainNextAt = step.enviadoEm >= chainNextAt ? step.enviadoEm + state.nextStepDelay
        : Math.max(chainNextAt, step.enviadoEm + pisoCadencia);
    }
    const effectiveHold = step.holdMs || 40;
    const startedAt = Number.isFinite(ack?.startedAtMs) ? ack.startedAtMs : step.enviadoEm;
    const releaseAt = Math.min(step.holdUntil ?? (startedAt + effectiveHold), startedAt + effectiveHold);
    if (inputLog.length) {
      const prev = inputLog.at(-1);
      if (prev.releaseAtMs > startedAt) prev.releaseAtMs = startedAt;
    }
    inputLog.push({ gen, dir: step.direcao, startedAtMs: startedAt, requestedAtMs: ack?.requestedAtMs ?? step.enviadoEm,
      holdMs: effectiveHold, releaseAtMs: releaseAt, cancelled: false, uncertain: false });
    if (inputLog.length > 64) inputLog.splice(0, inputLog.length - 64);

    step.setaMantida = ack?.heldDirection === step.direcao;
    window.steps.push(step);
    if (step.escape) {
      escapeAnterior = window.origin;
      window.hold = 'chain-escape';
    } else {
      escapeAnterior = null;
      tentativasSemRota = 0;
    }
  }

  /** Chamado no inicio de cada `step`.
   *
   * Se o tick anterior foi pulado (combate/captura/pausa), o passo pendente
   * daquele momento nao vale mais. Ver notifySkipped().
   *
   * SEGUNDO SINAL, independente do chamador: `last.status` mudou desde o
   * ultimo despacho. O runtime troca de estado (combat -> walking) entre os
   * ticks, e o pendente criado em `combat` nao pode ser reconciliado contra
   * uma amostra de `walking`. O motor detecta isso sozinho comparando o `now`
   * do despacho com o `now` atual: se passou de um tick de progresso sem
   * confirmacao, o pendente expirou. */
  function clearIfSkipped(now) {
    const skipped = state.wasSkipped;
    state.wasSkipped = false;
    const pending = state.pendingStep;
    if (!pending) return;
    /* SEM `tick` na amostra: o pendente so' vale para o instante em que foi
     * criado. Sem ordenacao por tick, nao ha como distinguir "a amostra nao
     * mudou porque o jogo ainda nao processou" de "o jogo processou e voltou
     * ao mesmo lugar". Nesse caso o motor nao espera: recalcula a cada tick.
     *
     * Isso preserva o contrato dos consumidores que nao publicam `tick`
     * (fixtures de RPM, telemetria antiga): um passo por tick, sempre
     * despachando enquanto a posicao nao chegar. Com `tick` presente, a
     * espera ordenada de `reconcile` entra em acao. */
    if (pending.sampleTick === null && state.tickSeq > 0 && pending.seq !== state.tickSeq) {
      state.pendingStep = null;
      /* NAO zera `lastPosition`: ele e' a memoria de "a posicao mudou desde o
       * ultimo despacho" e alimenta `attempts`. Zerar aqui fazia uma rota
       * presa nunca acumular tentativas — o motor ficaria em `move` para
       * sempre em vez de reportar `stuck`. */
      return;
    }
    /* Com ordenacao por tick (`sampleTick !== null`), nao expiramos por relogio
     * aqui antes de `reconcile` ler a nova amostra; apenas `notifySkipped()`
     * descarta o passo pendente em voo. */
    if (!skipped) return;
    state.pendingStep = null;
    /* `lastPosition` NAO e' zerado aqui: se o personagem nao se mexeu, o
     * contador de tentativas tem que continuar subindo (senao uma rota presa
     * alterna move/hold para sempre em vez de reportar `stuck`). Se ele se
     * mexeu, `sameTile` zera o contador no proximo despacho. */
  }

  function step(telemetry, sink, now) {
    if (!waypoints.length || state.finished) return { action: 'idle', emitted: [] };
    const tick = telemetry.tick;
    /* Amostra repetida: o MESMO tick ja' foi processado. Vale como sinal de
     * que a telemetria nao avancou, mas NAO bloqueia quando o chamador nao
     * fornece tick (simulacao/teste determinístico) nem quando o piso de
     * cadencia ja' libera o proximo passo. */
    const tickRepetido = Number.isInteger(tick) && Number.isInteger(state.observedTick)
        && tick <= state.observedTick && state.observedTick - tick < TICK_RESET_MIN;
    if (tickRepetido && state.pendingStep) {
      return { action: 'hold', emitted: [], reason: 'await-position-sample', index: state.index };
    }
    if (tickRepetido && state.pendingStairs) {
      return { action: 'hold', emitted: [], reason: 'stairs', index: state.index };
    }
    state.observedTick = tick;
    state.tickSeq += 1;
    const interrupted = state.wasSkipped;
    clearIfSkipped(now);
    const position = telemetry.position;
    if (!state.started) {
      state.started = true;
      if (startNearest) syncAbsCursor(nearestIndex(position), 'init');
    }

    if (state.pendingStairs) {
      /* Transicao de andar confirma a escada, independentemente do tile: um
       * passo direcional (ex.: escada `south`) muda x/y E z ao mesmo tempo. */
      if (position.z !== state.pendingStairs.fromZ) {
        state.pendingStairs = null;
        state.lastPosition = position;
        return next([], 'stairs');
      }
      /* `pendingStairs` so' faz sentido enquanto o corpo continua no TILE da
       * escada. Se uma pausa real levou o personagem para longe (andou
       * manualmente) SEM trocar de andar, o pendente ficou obsoleto: descarta
       * e segue o waypoint normalmente. */
      if (state.pendingStairs.pos && !samePlane(position, state.pendingStairs.pos)) {
        state.pendingStairs = null;
        state.lastPosition = position;
      } else {
        /* INTERRUPCAO MOMENTANEA (1 tick de combate / amostra atrasada) NAO
         * pode descartar `pendingStairs`: sem isso o Walker re-despacha o passo
         * de escada e reseta `STAIRS_TIMEOUT_MS` a cada interrupcao. Em vez de
         * zerar, ESTENDE o `deadline` pelo tempo em que o relogio avancou sem
         * observacao (pausa/interrupcao), preservando o tempo restante.
         * `reselectNearest()` continua limpando `pendingStairs` explicitamente. */
        const seenAt = Number.isFinite(state.pendingStairs.lastSeenAt)
          ? state.pendingStairs.lastSeenAt : now;
        const gap = Math.max(0, now - seenAt);
        if (interrupted && gap > 0) state.pendingStairs.deadline += gap;
        state.pendingStairs.lastSeenAt = now;
        if (now >= state.pendingStairs.deadline) {
          state.pendingStairs = null;
          state.lastPosition = position;
          state.finished = true;
          return { action: 'done', emitted: [], reason: 'stairs-timeout', index: state.index };
        } else {
          return { action: 'hold', emitted: [], reason: 'stairs' };
        }
      }
    }

    const waypoint = waypoints[state.index];
    if (waypoint.action === 'wait') {
      if (!state.waitingUntil) state.waitingUntil = now + Math.min(3600000, Math.max(0, Number(waypoint.param) || 0));
      if (now < state.waitingUntil) return { action: 'hold', emitted: [], reason: 'wait' };
      return next([], 'wait');
    }
    if (waypoint.action === 'say') {
      const emitted = [];
      if (state.saidIndex !== state.index) {
        const text = String(waypoint.param).trim();
        if (!text || Buffer.byteLength(text, 'utf8') > 255) return { action: 'idle', emitted, reason: 'say-invalid' };
        sink.command('talk', text);
        emitted.push(['talk', text]);
        state.saidIndex = state.index;
      }
      return next(emitted, 'say');
    }
    // Walking is plane-based: reaching (x, y) counts as arrived on any z.
    // Only a stairs waypoint verifies z, by waiting for the floor to change
    // from the floor observed when the stair tile was reached.
    if (waypoint.action === 'stairs' && samePlane(position, waypoint.pos)) {
      const direction = stairDirection(waypoint.param);
      state.pendingStairs = {
        fromZ: position.z,
        deadline: now + STAIRS_TIMEOUT_MS,
        lastSeenAt: now,
        pos: { ...position },
      };
      if (direction === null) return { action: 'hold', emitted: [], reason: 'stairs' };
      /* Passo UNICO para dentro da escada. Sem `pendingStep`: o que confirma a
       * transicao e' o `z`, nao o tile. O guarda `pendingStairs` impede repetir. */
      sink.command('walk', direction);
      state.lastDispatchAt = now;
      state.lastPosition = position;
      return { action: 'move', emitted: [['walk', direction]], direction, index: state.index, reason: 'stairs-stepping' };
    }

    /* --- box/safespot com o tile do waypoint ocupado ---
     *
     * Diferente de `walk` (que e' um ponto), `box` e `safespot` sao area: o
     * Shiba para e combate na regiao. Exigir o tile exato fazia o corpo orbitar
     * quando um monstro estava em cima do waypoint — situacao normal, nao erro
     * (ver ORBIT_SAMPLES). Aqui o vizinho livre vale como chegada.
     *
     * Fica ANTES do passo pendente: nao ha o que reconciliar, o waypoint ja'
     * foi cumprido. A condicao exige distancia 1 E o tile ocupado; waypoint
     * livre continua exigindo o tile exato, e um monstro longe nao antecipa a
     * chegada. */
    if (ARRIVAL_TOLERANCE_ACTIONS.includes(waypoint.action)
        && planeDistance(position, waypoint.pos) === 1
        && tileOccupied(telemetry, waypoint.pos)) {
      state.pendingStep = null;
      return next([], 'arrived-adjacent');
    }

    /* --- Chegada ao waypoint TEM PRECEDENCIA sobre o passo pendente ---
     * Se a amostra ja' mostra o tile do waypoint, nao ha o que reconciliar:
     * avanca. Isso cobre overshoot (o personagem andou 2 tiles) sem tratar
     * como `unexpected-displacement`. */
    if (samePlane(position, waypoint.pos)) {
      state.pendingStep = null;
      return next([], 'arrived');
    }
    // Require actual progress on this leg so dense routes cannot cycle in place.
    if (waypoint.action === 'walk' && state.approachFrom?.z === position.z
        && position.z === waypoint.pos.z && planeDistance(position, waypoint.pos) === 1
        && planeDistance(state.approachFrom, waypoint.pos) > 1) {
      state.pendingStep = null;
      return next([], 'arrived-within-one-tile');
    }

    /* --- Passo em voo: reconciliar antes de qualquer novo despacho --- */
    let reconciled = null;
    let blockedTile = null;
    if (state.pendingStep) {
      const r = reconcile(telemetry, now);
      if (r.hold) {
        return { action: 'hold', emitted: [], reason: r.hold,
          index: state.index, pending: { ...state.pendingStep } };
      }
      /* `confirmed`: segue e despacha o proximo passo neste mesmo tick.
       * `abort`: o pendente ja' foi descartado e a posicao observada e' a nova
       * verdade — tambem despacha neste tick, a partir dela, em vez de gastar
       * um tick parado. Com a rota no ritmo do chamador (100 ms) e' o que
       * separa "recalculou" de "travou por um tick". O motivo vai no payload
       * para diagnostico. */
      reconciled = r.abort || r.reason || null;
      blockedTile = r.blockedTile;
    }

    const target = smart ? smartTarget(position, waypoint) : waypoint.pos;
    if (target.x === position.x && target.y === position.y) {
      state.stalls += 1;
      if (state.stalls >= STALL_LIMIT) return next([], 'floor-mismatch');
      return { action: 'hold', emitted: [], reason: 'floor-mismatch' };
    }
    /* Tentativa sem progresso: a posicao nao mudou desde o ultimo despacho.
     *
     * Conta AQUI, fora do pendente, porque o pendente e' descartado a cada
     * tick quando a telemetria nao publica `tick` (ver clearIfSkipped). Sem
     * isso o contador zeraria junto e uma rota presa nunca atingiria
     * STALL_LIMIT — o teste "rota presa reporta erro" falhava.
     *
     * Mesma logica de antes: `sameTile(position, lastPosition)` significa que
     * o passo anterior nao surtiu efeito. */
    /* --- Piso de cadencia (ver STEP_INTERVAL_MS) ---
     *
     * Fica DEPOIS da reconciliacao de proposito: um passo confirmado nao
     * autoriza o proximo a sair no mesmo instante — o jogo ainda leva ~406 ms
     * por tile e despachar antes so' enfileira comando no cliente.
     *
     * NAO conta tentativa: esperar a cadencia nao e' passo sem progresso. Se
     * contasse, uma caminhada normal chegaria a STUCK_LIMIT e a rota sairia em
     * diagonal sem motivo. */
    if (now < state.humanPauseUntil) {
      return { action: 'hold', emitted: [], reason: 'humanize-pause', index: state.index,
        waitMs: state.humanPauseUntil - now };
    }
    if (now - state.lastDispatchAt < state.nextStepDelay) {
      return { action: 'hold', emitted: [], reason: 'cadence', index: state.index,
        waitMs: state.nextStepDelay - (now - state.lastDispatchAt) };
    }
    /* Pausas como o Shiba: ~20 % dos passos ganham um respiro curto e 0,5 %
     * vira pausa longa. Medido: 23 de 100 intervalos acima de 600 ms. */
    if (humanize) {
      const roll = rand();
      if (roll < 0.005) {
        state.humanPauseUntil = now + 1000 + Math.round(rand() * 2000);
        return { action: 'hold', emitted: [], reason: 'humanize-pause', index: state.index,
          waitMs: state.humanPauseUntil - now };
      }
      state.nextStepDelay = jitterDelay(stepIntervalMs)
        + (roll < 0.20 ? 150 + Math.round(rand() * 400) : 0);
    } else {
      state.nextStepDelay = stepIntervalMs;
    }

    /* --- Plano de passo ---
     *
     * Com planejador, `remaining` e' custo de CAMINHO, nao distancia em linha
     * reta: contornar parede pode afastar do waypoint e ainda assim progredir.
     * Sem planejador (ou sem rota), cai no guloso e a metrica volta a ser
     * euclidiana. */
    let planned = null;
    if (planner && waypoint.action !== 'stairs') {
      try { planned = planner.plan(position, waypoint.pos, blockedTile); } catch { planned = null; }
      if (planned && !Number.isInteger(planned.direction)) planned = null;
    }
    const remaining = planned ? planned.remaining : planeDistance(position, waypoint.pos);
    if (Boolean(planned) !== state.usingPlan || state.bestRemaining === null || remaining < state.bestRemaining) {
      state.usingPlan = Boolean(planned);
      state.bestRemaining = remaining;
      state.orbitSamples = 0;
    } else {
      state.orbitSamples += 1;
      if (state.orbitSamples >= ORBIT_SAMPLES) return next([], 'stuck');
    }

    const stuck = sameTile(position, state.lastPosition);
    state.attempts = stuck ? state.attempts + 1 : 0;
    let move = planned ? planned.direction : direction(position, target);
    if (blockedTile || state.attempts >= STUCK_LIMIT) {
      /* Sem plano, `clockwise` e' o unico contorno. Com plano, tenta manter a
       * rota e so' desvia se ela insistir em bater. */
      if (!planned) move = clockwise(move);
      if (state.attempts >= STALL_LIMIT) return next([], 'stuck');
    }
    if (!planned && waypoint.action !== 'stairs' && position.z === waypoint.pos.z
        && (planner?.hasMap?.() || planner?.canStep?.(position, move) === false)) {
      state.lastPosition = position;
      state.lastDispatchAt = now;
      return { action: 'hold', emitted: [], reason: 'map-blocked', index: state.index };
    }
    const stepTarget = {
      x: position.x + STEP_DELTA[move][0],
      y: position.y + STEP_DELTA[move][1],
      z: position.z,
    };
    sink.command('walk', move);
    state.lastDispatchAt = now;

    /* Registra o passo pendente. `stepTarget` e' o TILE DESTE PASSO (1 tile),
     * nao o waypoint final — e' o que permite confirmar passo a passo sem
     * pular waypoints. Vem do delta da DIRECAO, nao do sinal do waypoint: com
     * planejador um passo pode andar contra o waypoint para contornar parede. */
    state.pendingStep = {
      direction: move,
      from: { ...position },
      target: stepTarget,
      sampleTick: Number.isInteger(telemetry.tick) ? telemetry.tick : null,
      /* Identidade da amostra que originou o passo: se o personagem trocar
       * (respawn/reconexao), os tiles pendentes deixam de valer. */
      playerId: Number.isInteger(telemetry.playerId) ? telemetry.playerId : null,
      seq: state.tickSeq,
      sentAt: now,
    };
    state.approachFrom ??= { ...position };
    state.lastPosition = position;
    state.lastMoveTick = Number.isInteger(telemetry.tick) ? telemetry.tick : null;
    return { action: 'move', emitted: [['walk', move]], direction: move, index: state.index,
      ...(blockedTile ? { reason: planned ? 'obstacle-replanned' : 'obstacle-detour' } : {}),
      ...(reconciled ? { reconciled } : {}) };
  }

  function smartTarget(position, waypoint) {
    const dx = waypoint.pos.x - position.x;
    const dy = waypoint.pos.y - position.y;
    if (Math.abs(dx) >= Math.abs(dy)) return { x: position.x + Math.sign(dx), y: position.y, z: position.z };
    return { x: position.x, y: position.y + Math.sign(dy), z: position.z };
  }

  if (options.routeProgress) {
    const progress = options.routeProgress;
    state.started = true;
    syncAbsCursor(progress.absIndex, 'stay');
    state.finished = progress.finished;
    state.pendingStairs = progress.pendingStairs;
    state.waitingUntil = progress.waitingUntil;
    state.saidIndex = progress.saidIndex;
    state.wasSkipped = true;
    /* Preserva a CALIBRACAO aprendida e os obstaculos ainda validos quando a
     * rota NAO mudou (editar config de outro modulo, ex.: Target/Alerts, nao
     * pode zerar o `timing` do Walker). `obstacles` ja' vem filtrado por
     * `venceEm > now` pelo `progressSnapshot`. */
    if (progress.timing && Number.isFinite(progress.timing.cardinalStepMs)) {
      timing.cardinalStepMs = progress.timing.cardinalStepMs;
      if (Number.isFinite(progress.timing.diagonalStepMs)) timing.diagonalStepMs = progress.timing.diagonalStepMs;
    }
    if (progress.timingHistory) {
      timingHistory.cardinalStepMs.length = 0;
      timingHistory.diagonalStepMs.length = 0;
      for (const value of progress.timingHistory.cardinalStepMs || []) {
        if (Number.isFinite(value)) timingHistory.cardinalStepMs.push(value);
      }
      for (const value of progress.timingHistory.diagonalStepMs || []) {
        if (Number.isFinite(value)) timingHistory.diagonalStepMs.push(value);
      }
    }
    if (Array.isArray(progress.obstacles)) {
      obstaculos.clear();
      for (const item of progress.obstacles) {
        if (!item?.pos || !Number.isFinite(item.venceEm)) continue;
        obstaculos.set(chainTileKey(item.pos), { pos: { ...item.pos }, venceEm: item.venceEm });
      }
      /* Mantem a identidade de mapa para que `atualizarObstaculos` NAO trate a
       * primeira amostra como troca de mapa e limpe os obstaculos restaurados. */
      if (obstaculos.size && typeof progress.mapKey === 'string') mapaObservado = progress.mapKey;
    }
  }

  return {
    get routeProgress() {
      return state.started ? { absIndex: absCursor, finished: state.finished, pendingStairs: state.pendingStairs,
        waitingUntil: state.waitingUntil, saidIndex: state.saidIndex } : null;
    },
    /* Snapshot completo para recriar o Walker com a MESMA rota sem perder a
     * calibracao nem os obstaculos validos. Filtra `obstaculos` por `venceEm`.
     * Usado pelo runtime quando edita config de outro modulo (`!newRoute`). */
    progressSnapshot(now = Date.now()) {
      if (!state.started) return null;
      return {
        absIndex: absCursor, finished: state.finished, pendingStairs: state.pendingStairs,
        waitingUntil: state.waitingUntil, saidIndex: state.saidIndex,
        timing: { cardinalStepMs: timing.cardinalStepMs, diagonalStepMs: timing.diagonalStepMs },
        timingHistory: { cardinalStepMs: [...timingHistory.cardinalStepMs],
          diagonalStepMs: [...timingHistory.diagonalStepMs] },
        obstacles: [...obstaculos.values()]
          .filter(item => Number.isFinite(item.venceEm) && item.venceEm > now)
          .map(item => ({ pos: { ...item.pos }, venceEm: item.venceEm })),
        mapKey: mapaObservado,
      };
    },
    step,
    notifySkipped,
    suspenderPorAmostraAtrasada() {
      state.wasSkipped = true;
      inputGen += 1;
      chainProposal = null;
      if (chainWindow) chainWindow.hold = 'sample-expired';
      chainState = CHAIN_STATES.AWAIT_OBS;
    },
    reconcileChain, openChainWindow, stepChain, settleChainStep,
    get chainStepPending() { return chainProposal !== null; },
    canSendChainStep(now) { return !!chainProposal && chainProposal.gen === inputGen && now < chainProposal.window.deadline; },
    get chainDiagnostics() {
      /* Quando a janela esta minimizada (throttle do DirectX), a projecao de
       * `chainWindow.steps` avanca no papel mesmo com o jogo parado — vira
       * posicao fantasma 2+ tiles a frente e a UI mostra coordenada errada.
       * Nesse estado a unica posicao honesta e' a ultima observada: a origem
       * da janela atual (`chainWindow.origin`) ou null se nao houver janela. */
      const minimizedNow = windowMinimized === true || chainWindow?.minimized === true;
      let projected = minimizedNow
        ? (chainWindow ? { ...chainWindow.origin } : null)
        : (chainWindow ? (chainWindow.steps.at(-1)?.position ?? chainWindow.origin) : null);
      let projectedIndex = minimizedNow
        ? state.index
        : (chainWindow ? (chainWindow.steps.at(-1)?.index ?? state.index) : state.index);
      /* PROJECAO DIVERGIDA: a janela abriu apos divergencia (`chainWindow.diverged`)
       * E a projecao esta' mais de 2 SQM a frente do no' CONFIRMADO (corpo real
       * ficou para tras, projecao disparou rumo ao vertice seguinte — medido 4-9
       * SQM no log 22-32-26). Clampa posicao/indice para o no' confirmado. O
       * limiar de distancia evita afetar a diagonal legitima, onde a projecao
       * cola no confirmado. */
      let divergedProjection = false;
      if (!minimizedNow && chainWindow?.diverged === true && projected) {
        const nodes = chainWindow.corridorSnapshot;
        const occ = Math.min(Math.max(0, confirmedOcc), nodes.length - 1);
        const sealed = nodes[occ];
        if (sealed && planeDistance(sealed.pos, projected) > 2) divergedProjection = true;
      }
      if (divergedProjection) {
        const nodes = chainWindow.corridorSnapshot;
        const occ = Math.min(Math.max(0, confirmedOcc), nodes.length - 1);
        const sealed = nodes[occ];
        if (sealed) {
          projected = { ...sealed.pos };
          projectedIndex = Number.isInteger(sealed.completedAbs)
            ? publicIndexFromAbs(sealed.completedAbs) : projectedIndex;
        }
      }
      return {
        timing: { ...timing },
        trace: structuredClone(walkTrace),
        obstacles: structuredClone([...obstaculos.values()]),
        directionGuard: directionGuard.stats,
        projectedPosition: projected ? { ...projected } : null,
        projectedIndex,
        confirmedIndex: state.index,
        confirmedAbs: absCursor,
        confirmedOcc,
        lap: waypoints.length ? Math.floor(absCursor / waypoints.length) : 0,
        plausibleRange: [...plausibleRange],
        cursorEvent,
        executionState: chainState,
        windowMinimized,
        windowState: windowState ?? (windowMinimized ? 'minimized' : null),
        sinkError,
        corridorCut: lastCorridorCut,
      };
    },
    canWalkObserved(now) { return now >= chainNextAt; },
    /* Re-seleciona o waypoint mais proximo e reinicia o CURSOR, preservando o
     * timing calibrado e os obstaculos ainda dentro do TTL. Usado quando o
     * usuario inicia novamente o modulo `walker`
     * com a mesma config: sem isso o motor puxava o boneco para tras no indice
     * antigo. So' age quando `startNearestWaypoint` esta' ligado. */
    reselectNearest() {
      if (!startNearest) return false;
      state.started = false;
      state.finished = false;
      state.pendingStairs = null;
      state.saidIndex = -1;
      state.attempts = 0;
      state.stalls = 0;
      chainState = CHAIN_STATES.FOLLOW;
      corridor = null;
      chainWindow = null;
      chainProposal = null;
      suspectEdge = null;
      tentativeObstaculos.clear();
      inputGen += 1;
      directionGuard.reset();
      state.pendingStep = null;
      state.approachFrom = null;
      state.bestRemaining = null;
      state.orbitSamples = 0;
      state.waitingUntil = 0;
      confirmedOcc = 0;
      plausibleRange = [0, 0];
      return true;
    },
    nextChainWakeAt() {
      return chainWindow && !chainWindow.hold && chainNextAt < chainWindow.deadline ? chainNextAt : null;
    },
    /* Reinicia o CURSOR de uma rota FINITA ja' concluida (`finished:true`)
     * preservando a calibracao aprendida e os obstaculos validos. Diferente de
     * `reset()`, nao apaga `timing`/`timingHistory`/`obstaculos`: reativar o
     * Walker com a mesma config nao deve custar nova calibracao. */
    restartRoute() {
      state.started = false;
      state.finished = false;
      state.pendingStairs = null;
      state.saidIndex = -1;
      state.attempts = 0;
      state.stalls = 0;
      state.index = 0;
      absCursor = 0;
      cursorEvent = 'init';
      chainState = CHAIN_STATES.FOLLOW;
      corridor = null;
      chainWindow = null;
      chainProposal = null;
      chainNextAt = -Infinity;
      suspectEdge = null;
      tentativeObstaculos.clear();
      inputGen += 1;
      directionGuard.reset();
      state.pendingStep = null;
      state.approachFrom = null;
      state.bestRemaining = null;
      state.orbitSamples = 0;
      state.waitingUntil = 0;
      confirmedOcc = 0;
      plausibleRange = [0, 0];
      lastReconciledSeq = null;
      lastObsAtMs = null;
      sameObsPos = null;
      sameObsSinceMs = null;
      inputLog.length = 0;
      return true;
    },
    peekAheadTiles(maxAhead = 3) {
      if (!chainWindow || !Array.isArray(chainWindow.corridorSnapshot)) return [];
      const estOcc = chainWindow.steps.length ? chainWindow.steps.at(-1).occ : chainWindow.originOcc;
      return chainWindow.corridorSnapshot.slice(estOcc + 1, estOcc + 1 + maxAhead).map(n => ({ ...n.pos }));
    },
    /* `reset()` reinicia a INSTANCIA (troca de rota, reativacao do modulo).
     * Precisa zerar a guarda de orbita junto: se `bestRemaining` sobrevivesse,
     * a proxima rota herdaria a melhor distancia da ANTERIOR e dispararia
     * `stuck` cedo; se `orbitSamples` sobrevivesse, o contador comecaria
     * poluido e a rota morreria antes de tentar. */
    reset() {
      chainWindow = null; chainProposal = null; chainNextAt = -Infinity;
      directionGuard.reset();
      corridor = null; confirmedOcc = 0; plausibleRange = [0, 0];
      absCursor = 0; cursorEvent = 'init'; chainState = CHAIN_STATES.FOLLOW;
      inputGen += 1; lastReconciledSeq = null; lastObsAtMs = null;
      sameObsPos = null; sameObsSinceMs = null;
      inputLog.length = 0; suspectEdge = null;
      timingHistory.cardinalStepMs.length = 0; timingHistory.diagonalStepMs.length = 0;
      cardinalOnlyStreak = 0;
      confirmedCardWindows = 0;
      spanCurto = null;
      windowMinimized = false;
      windowState = null;
      prevWindowMinimized = null;
      prevWindowState = null;
      postRestoreGraceWindows = 0;
      focusGraceWindows = 0;
      sinkError = null;
      Object.assign(timing, timingInicial);
      obstaculos.clear();
      tentativeObstaculos.clear();
      mapaObservado = null;
      criaturasAnteriores.clear();
      escapeAnterior = null;
      tentativasSemRota = 0;
      for (const modo of Object.keys(sequenciaLimpa)) {
      sequenciaLimpa[modo] = 0;
      pisoCalibrado[modo] = null;
    }
      walkTrace.length = 0;
      Object.assign(state, { index: 0, waitingUntil: 0, lastPosition: null, lastMoveTick: null, observedTick: null, attempts: 0, stalls: 0,
      pendingStairs: null, saidIndex: -1, finished: false, started: false, approachFrom: null, pendingStep: null, wasSkipped: false, tickSeq: 0, lastDispatchAt: -Infinity,
      bestRemaining: null, orbitSamples: 0, usingPlan: false }); },
    get state() { return { index: state.index, absIndex: absCursor, pendingStairs: state.pendingStairs, finished: state.finished, total: waypoints.length,
      pendingStep: state.pendingStep ? { ...state.pendingStep } : null }; },
    waypoints: () => waypoints.map(waypoint => ({ ...waypoint, pos: { ...waypoint.pos } })),
    stepIntervalMs,
  };
}

module.exports = { createWalkerEngine, normalizeWaypoint, ACTIONS, STAIRS_TIMEOUT_MS, STUCK_LIMIT, PROGRESS_TIMEOUT_MS, TICK_RESET_MIN, STEP_INTERVAL_MS, ORBIT_SAMPLES };
