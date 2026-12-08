'use strict';

const { EventEmitter } = require('node:events');
const { createAutomation, createRecorder, gateReason } = require('./automation.cjs');
const { encodeCommand } = require('./protocol.cjs');
const capabilities = require('./capabilities.cjs');
const { mergeCreatureSnapshot } = require('../tools/creature_bridge.cjs');
const nativeAdapter = require('./native-adapter.cjs');
const chainAdapter = require('./telemetry/chain-adapter.cjs');
const { MIN_INTERVAL_MS, PROD_MIN_INTERVAL_MS } = require('./telemetry/chain-provider.cjs');
const replayAdapter = require('./telemetry/replay-adapter.cjs');
const { createSeededRandom } = require('./engines/seeded-random.cjs');
const { createFrameAutomation } = require('./engines/frame-automation.cjs');
const { CaptureRuntime } = require('./capture-runtime.cjs');
const { createTargetEngine } = require('./engines/target-engine.cjs');
const { createPathPlanner } = require('./pathfinder.cjs');
const { realPosition } = require('./engines/shared.cjs');

const HUNT_MODULES = Object.freeze(['target', 'walker']);
const CORE_MODULES = Object.freeze([...HUNT_MODULES, 'healer']);
const MODULES = Object.freeze(['target', 'walker', 'healer', 'looting']);
/* Teto de passos por janela de lure dinamico. O walker-engine ja' limita a
 * CHAIN_MAX_STEPS (20); aqui evitamos pedir mais do que a janela cabe. */
const CHAIN_WINDOW_STEPS_MAX = 16;
const SUPERSEDED_WALK = Symbol('passo cancelado antes do envio');

function isPositiveAck(ack) {
  return ack === true || (Boolean(ack) && typeof ack === 'object' && ack.delivered === true && ack.status === 0);
}

function chainFrameValido(snapshot) {
  const { telemetry } = snapshot;
  return snapshot.online === true && !snapshot.paused && !snapshot.error
    && !snapshot.authExpired && snapshot.runtimeReady !== false
    && Number.isInteger(telemetry?.seq) && Number.isInteger(telemetry.player?.id)
    && realPosition(telemetry.player.pos) && telemetry.healthPercent !== 0;
}

function chainFrameReady(snapshot) {
  return !snapshot.stale && chainFrameValido(snapshot);
}

function frameConfigFor(config, modules) {
  const active = new Set(modules || []);
  const next = structuredClone(config || {});
  if (!active.has('target')) {
    next.target = { ...(next.target || {}), monsters: [] };
  }
  if (!active.has('healer')) {
    next.healer = {};
    next.hoenn = { ...(next.hoenn || {}), potionHpPercent: 0 };
  }
  if (!active.has('looting')) {
    next.looting = { ...(next.looting || {}), captureEnabled: false };
  }
  return next;
}

function normalizeOrders(orders = []) {
  return orders.map((order) => {
    if (order.name === 'attack' && order.parameter && !order.parameter.pos) {
      return { name: 'attack', parameter: { pos: order.parameter } };
    }
    if (order.name === 'capture' && order.parameter?.pos) {
      const { pos, ballKey, ballSlot } = order.parameter;
      return { name: 'capture', parameter: { x: pos.x, y: pos.y, ball: ballKey ?? ballSlot } };
    }
    return order;
  });
}

class EngineRuntime extends EventEmitter {
  static replay(config = {}, samples = [], options = {}) {
    const frameEngine = createFrameAutomation(config, undefined, { mapProvider: options.mapProvider });
    const walkerEngine = createAutomation(config, { now: () => 0 }).walker;
    const outputs = [];
    for (const { now, snapshot } of samples) {
      const decision = frameEngine.tick(structuredClone(snapshot), now);
      decision.orders = normalizeOrders(decision.orders);
      if (decision.pauseWalker) {
        if (decision.phase !== 'await-frame') walkerEngine.notifySkipped();
      } else {
        const telemetry = snapshot.telemetry || {};
        decision.walk = walkerEngine.step({
          ...telemetry,
          position: telemetry.player?.pos ?? telemetry.position,
          playerId: telemetry.player?.id,
          tick: telemetry.seq,
        }, { command(name, parameter) { decision.orders.push({ name, parameter }); } }, now);
      }
      outputs.push(decision);
    }
    return outputs;
  }

  constructor(options = {}) {
    super();
    this.now = options.now || Date.now;
    this.adapterFactory = options.openAdapter || null;
    this.openAdapter = this.adapterFactory || chainAdapter.open;
    this.frameAutomation = null;
    this.creatureSource = options.creatureSource;
    /* Mapa OTMM para o walker. Quem chama decide a fonte (aba do mapa, mapa
     * padrao); sem provider o motor segue guloso. */
    this.mapProvider = typeof options.mapProvider === 'function' ? options.mapProvider : null;
    this.stepPlanner = null;
    this.intervalMs = options.intervalMs ?? 50;
    this.timeoutMs = options.timeoutMs ?? 1500;
    this.automatic = options.automatic !== false;
    this.modules = [];
    this.paused = true;
    this.pid = null;
    this.adapter = null;
    this.automation = null;
    this.configSignature = null;
    this.timer = null;
    this.chainTimer = null;
    this.inFlight = null;
    this.epoch = 0;
    this.readerIntent = 0;
    this.replacingReader = false;
    this.uncertainInputSeq = null;
    this.lastHotkeyAt = null;
    this.last = null;
    this.moving = false;
    this.engaged = false;
    this.capture = new CaptureRuntime();
    this.config = null;
    this.capabilityBlock = null;
    this.interruptState = null;
    this.interruption = null;
    this.stopOutcome = null;
    this.stopPromise = null;
    this.stopPromiseEpoch = null;
    /* Episodio de parada: renovado em cada retomada explicita (R3). */
    this.stopEpoch = 0;
  }

  get sessions() {
    const session = this.adapter?.getSnapshot();
    return session ? [session] : [];
  }

  /* Planejador reaproveitado entre automacoes: o cache dele vale por alguns
   * ticks e recriar a cada connect perderia a serie. */
  plannerFor() {
    if (!this.mapProvider) return undefined;
    this.stepPlanner ??= createPathPlanner({ getMap: this.mapProvider, now: this.now });
    return this.stepPlanner;
  }

  /* Declaracao do servidor. SOMENTE `adapter.capabilities()` conta.
   *
   * `supportedCommands` NAO vira declaracao implicita (R1): ele existe apenas
   * para o gate por comando, e no fluxo de producao vem da propria declaracao.
   * Um adaptador que so' exponha a lista — fixture antiga — nao recebe
   * validade: e' tratado como "sem declaracao", que nao habilita nada. */
  declaration() {
    if (typeof this.adapter?.capabilities === 'function') {
      const parsed = this.adapter.capabilities();
      return parsed || capabilities.parseDeclaration(undefined);
    }
    return capabilities.parseDeclaration(undefined);
  }

  /* Capacidades do servidor conectado + o que os modulos ativos exigem.
   * Sem declaracao reconhecida, `missing` lista tudo (nao presumimos nada). */
  compatibility(modules = this.modules, config = this.config) {
    const declaration = this.declaration();
    const { requirements } = capabilities.requirementsFor(modules, config || {});
    const result = capabilities.evaluate(requirements, declaration);
    return { declaration, requirements, ...result };
  }

  /* Decisao de partida. NAO remove modulo silenciosamente:
   *
   *   - todos compativeis      -> sobe o conjunto pedido;
   *   - algum incompativel     -> RECUSA a solicitacao inteira, com a lista do
   *                               que falta. Partida conjunta nao vira
   *                               execucao parcial por conta propria.
   *
   * Reativação de um modulo isolado compativel continua funcionando, porque a
   * solicitacao e' so' aquele modulo. */
  resolveModules(requested, config) {
    const compatibility = this.compatibility(requested, config);
    if (compatibility.ok) return { modules: [...requested], compatibility, blocked: [], refused: false };
    const blocked = [...new Set(compatibility.missing.map(entry => entry.module))];
    return { modules: [], compatibility, blocked, refused: true };
  }

  get state() {
    const phase = this.last?.status === 'error' ? this.last.error
      : this.paused ? 'Pausado' : !this.last ? 'Aguardando o jogo'
        : this.last.status === 'blocked' ? (this.last.reason === 'capability-missing'
          ? this.last.error : 'Aguardando: ' + this.last.reason) : this.last.status;
    const fstate = this.frameAutomation ? this.frameAutomation.state : null;
    const phases = {};
    if (fstate && !this.paused) {
      const st = this.last?.status;
      if (this.modules.includes('walker')) {
        const follow = fstate.pokemonFollow;
        const waypoints = this.config?.walker?.waypoints || [];
        const total = waypoints.length;
        const idx = this.automation?.walker?.state?.index ?? 0;
        const wpNum = Math.min(idx + 1, Math.max(total, 1));
        const waitingRevive = ['revive-delay', 'revive', 'await-pokemon', 'await-post-revive', 'revive-finished'].includes(st)
          || Boolean(fstate.revive) || fstate.awaitingPostRevive === true;
        const inTargetCombat = fstate.fighting === true || fstate.awaitingBestTile === true
          || ['combat', 'combo', 'attack', 'combo-done', 'best-tile-order', 'best-tile-wait',
            'waiting-perfect-lure', 'medicine-sent', 'medicine-wait', 'pokestop', 'pokestop-wait'].includes(st);
        if (follow?.holdWalker === true) {
          phases.walker = follow.mode === 'dynamic'
            ? 'Dynamic Lure: aguardando Pokémon'
            : 'Lure de Acompanhamento: aguardando Pokémon';
        } else if (waitingRevive) {
          phases.walker = `Walker: aguardando revive · WP ${wpNum}`;
        } else if (st === 'healing' || st === 'pokemon-potion') {
          phases.walker = `Walker: aguardando cura · WP ${wpNum}`;
        } else if (st === 'capture' || st === 'await-capture') {
          phases.walker = `Walker: aguardando captura · WP ${wpNum}`;
        } else if (inTargetCombat) {
          phases.walker = `Walker: aguardando combate do Target · WP ${wpNum}`;
        } else if (['interrupted', 'player-down', 'session-changed'].includes(st)) {
          phases.walker = `Walker: aguardando leitura · WP ${wpNum}`;
        } else {
          const wpAction = waypoints[idx]?.action || 'walk';
          phases.walker = total > 0 ? `Walker · WP ${wpNum}/${total} · ${wpAction}` : 'Walker: aguardando rota';
        }
      }
      if (this.modules.includes('target')) {
        if (['revive-delay', 'revive', 'await-pokemon'].includes(st) || fstate.revive) {
          phases.target = 'Target: Revive em andamento';
        } else if (['await-post-revive', 'revive-finished'].includes(st) || fstate.awaitingPostRevive) {
          phases.target = 'Target: retomando após revive';
        } else if (this.last?.creaturesAvailable === false || st === 'blind') {
          phases.target = 'Target: aguardando leitura de criaturas (Blind)';
        } else if (['best-tile-order', 'best-tile-wait'].includes(st) || fstate.awaitingBestTile) {
          phases.target = 'Posicionando Pokémon no Best Tile';
        } else if (st === 'waiting-perfect-lure') {
          phases.target = 'Target: aguardando Perfect Lure';
        } else if (st === 'medicine-sent' || st === 'medicine-wait') {
          phases.target = 'Target: preparando Medicine';
        } else if (fstate.fighting || ['combo', 'attack', 'combat', 'combo-done'].includes(st)) {
          phases.target = 'Combo em andamento';
        } else {
          phases.target = 'Target: aguardando alvos';
        }
      }
      if (this.modules.includes('healer')) {
        phases.healer = ({
          'healer-clearing': 'Limpando as ameaças para curar',
          'swap-to-healer': 'Trocando para o Pokémon de cura',
          'cast-heal': 'Usando a skill de cura',
          'revive-healer': 'Recuperando o Pokémon de cura',
          'swap-to-hunter': 'Voltando ao Pokémon de caça',
          'revive-hunter': 'Recuperando o Pokémon de caça',
          'recover-hunter': 'Recuperando a formação de caça',
        })[this.last?.healerPhase] || (st === 'pokemon-potion'
          ? 'Healer: usando potion no Pokémon'
          : (st === 'healing' || st === 'healer'
            ? 'Healer: curando o treinador' : 'Healer: aguardando necessidade de cura'));
      }
      if (this.modules.includes('looting')) {
        const snapItems = this.adapter?.getSnapshot?.()?.telemetry?.itemsAvailable;
        phases.looting = (st === 'capture' || st === 'await-capture')
          ? 'Captura: lançando Pokébola'
          : (snapItems === false ? 'Captura: leitura de chão indisponível' : 'Captura: aguardando corpo');
      }
    }
    return { modules: [...this.modules], pausedModules: this.paused ? [...this.modules] : [], pid: this.pid, paused: this.paused, phase,
      phases, status: this.last?.status || 'idle', reason: this.last?.reason || null,
      error: this.last?.error || null, missing: this.last?.missing || null,
      targetId: this.last?.targetId ?? null,
      wildCount: this.last?.wildCount ?? null,
      creaturesAvailable: this.last?.creaturesAvailable ?? null,
      pokemonFollow: fstate?.pokemonFollow ?? null,
      interrupt: this.interruptState,
      /* Registro separado do motivo original: pausa local, ACK do stop e
       * efeito observado sao coisas diferentes. */
      interruption: this.interruption || null,
      ...(this.frameAutomation && this.modules.includes('walker') ? {
        walkerIndex: this.automation.walker.state.index,
        walker: this.automation.walker.chainDiagnostics,
      } : {}),
      capture: { ...this.capture.last } };
  }

  async bounded(operation, label, timeoutMs = this.timeoutMs) {
    let timer;
    try {
      return await Promise.race([Promise.resolve().then(operation), new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(Error('Timeout em ' + label + '; resultado incerto, execucao interrompida.')), timeoutMs);
      })]);
    } finally {
      clearTimeout(timer);
    }
  }

  fault(error) {
    this.uncertainInputSeq = null;
    if (this.frameAutomation) {
      const walker = this.automation?.walker;
      if (walker?.chainStepPending) {
        walker.settleChainStep(false, {
          error: error?.message,
          ...(typeof error?.minimized === 'boolean' ? { minimized: error.minimized } : {}),
          ...(typeof error?.focused === 'boolean' ? { focused: error.focused } : {}),
          ...(typeof error?.windowState === 'string' ? { windowState: error.windowState } : {}),
          ...(typeof error?.windowStateChanged === 'boolean' ? { windowStateChanged: error.windowStateChanged } : {}),
        });
      }
      walker?.notifySkipped();
    }
    this.paused = true;
    this.epoch++;
    this.stopTimer();
    this.last = { status: 'error', error: error.message, emitted: [],
      /* Preserva o resultado da parada, quando houve tentativa. */
      interruption: this.interruption || null };
    const adapter = this.adapter;
    this.adapter = null;
    Promise.resolve().then(() => adapter?.close()).catch(() => {});
    this.emit('change', this.state);
  }

  async setModules(module, enabled, pid, config, recovery = null) {
    if (!MODULES.includes(module) && module !== 'all' && module !== 'hunt') throw Error('Modulo sem motor implementado: ' + module);
    if (typeof enabled !== 'boolean') throw Error('Estado do modulo invalido.');
    if (recovery && !recovery.canRestore()) throw Error('Retomada do leitor cancelada.');
    if (!recovery) this.readerIntent++;
    if (this.replacingReader) throw Error('Aguarde a reconexão do leitor.');
    /* `prevHadWalker`: o motor WAS ativo antes desta chamada? Usado para
     * re-selecionar o waypoint mais proximo quando o modulo `walker` acabou de
     * ser reativado com a mesma config (automacao reaproveitada). */
    const prevHadWalker = this.modules.includes('walker');
    const wasPaused = this.paused;
    const selected = module === 'hunt' ? HUNT_MODULES : [module];
    const next = recovery ? recovery.modules : module === 'all' ? (enabled ? [...CORE_MODULES] : []) : enabled
      ? [...new Set([...this.modules, ...selected])] : this.modules.filter(value => !selected.includes(value));
    if (!next.length) {
      await this.pause();
      this.modules = [];
      return this.state;
    }
    if (!Number.isInteger(pid) || pid <= 0) throw Error('Selecione uma sessao com PID valido.');
    const signature = JSON.stringify(config);
    const newRoute = pid !== this.pid || JSON.stringify(config?.walker?.waypoints)
      !== JSON.stringify(this.config?.walker?.waypoints);
    const changed = signature !== this.configSignature || pid !== this.pid;
    const telemetryChanged = JSON.stringify(this.config?.telemetry || null)
      !== JSON.stringify(config?.telemetry || null);
    const desiredRadiusFor = cfg => (Number.isFinite(Number(cfg?.looting?.maxCaptureDist))
      ? Math.max(2, Math.min(7, Math.floor(Number(cfg.looting.maxCaptureDist))))
      : 5);
    const itemsEnabledWanted = cfg => cfg?.telemetry?.items !== false;
    const currentObservedRadius = this.adapter?.getSnapshot?.()?.telemetry?.itemsRadius;
    const itemsChanged = config?.telemetry?.mode === 'chain'
      && (itemsEnabledWanted(this.config) !== itemsEnabledWanted(config)
        || (itemsEnabledWanted(config) && Number.isInteger(currentObservedRadius)
          && desiredRadiusFor(config) > currentObservedRadius));
    // Uma confirmação repetida do mesmo estado não deve interromper a caça.
    if (!recovery && enabled && !this.paused && !changed && !itemsChanged
        && this.adapter && !this.adapter.closed && this.adapter.providerRunning !== false
        && next.length === this.modules.length && next.every(name => this.modules.includes(name))
        && this.compatibility(next, config).ok) return this.state;
    await this.pause();
    if (recovery && !recovery.canRestore()) throw Error('Retomada do leitor cancelada.');
    if (this.adapter && (this.adapter.closed || this.adapter.providerRunning === false
        || pid !== this.pid || telemetryChanged || itemsChanged)) {
      if (recovery) throw Error('Sessao mudou durante a retomada do leitor.');
      await this.detachAdapter();
    }
    if (pid !== this.pid) this.capture.reset();
    this.pid = pid;
    if (changed || !this.automation) {
      this.config = structuredClone(config);
      this.automation = createAutomation(structuredClone(config), { now: this.now,
        routeProgress: prevHadWalker && next.includes('walker') && !newRoute
          ? (this.automation?.walker?.progressSnapshot?.(this.now())
            ?? this.automation?.walker?.routeProgress) : null,
        isEnabled: name => this.modules.includes(name),
        stepPlanner: this.plannerFor(),
        hotkeysBlocked: () => this.lastHotkeyAt !== null && this.now() - this.lastHotkeyAt < 250,
        random: config?.walker?.seed != null ? createSeededRandom(config.walker.seed) : undefined });
      this.configSignature = signature;
      this.frameAutomation = config?.telemetry?.mode === 'chain'
        ? createFrameAutomation(frameConfigFor(this.config, next), next, { mapProvider: this.mapProvider }) : null;
    } else if (config?.telemetry?.mode === 'chain') {
      this.frameAutomation = createFrameAutomation(frameConfigFor(this.config, next), next, { mapProvider: this.mapProvider });
    }
    /* Mesma config, automacao reaproveitada: se o `walker` acabou de ser
     * reativado, re-seleciona o waypoint mais proximo (o usuario pode ter
     * andado manualmente com o modulo desligado). Fora do ramo `chain` para
     * valer em QUALQUER modo de telemetria que use `EngineRuntime`. */
    if (!changed && this.automation && next.includes('walker') && !prevHadWalker
        && this.config?.walker?.startNearestWaypoint === true) {
      this.automation?.walker?.reselectNearest?.();
    }
    /* Rota FINITA ja' concluida (`loop:false`, `startNearestWaypoint:false`,
     * `finished:true`): reativar o Walker com a mesma config reiniciaria o
     * cursor travado em `finished`. Reinicia a rota preservando timing e
     * obstaculos validos. Nao age quando `startNearestWaypoint` ja' re-selecionou. */
    if (!changed && this.automation && next.includes('walker') && !prevHadWalker
        && this.config?.walker?.startNearestWaypoint !== true
        && this.automation?.walker?.state?.finished === true) {
      this.automation?.walker?.restartRoute?.();
    }
    if (!this.adapter) {
      this.connection = new AbortController();
      try {
        this.adapter = await this.adapterFor(config)({ pid, config, signal: this.connection.signal });
        if (!this.adapter || typeof this.adapter.getSnapshot !== 'function'
            || typeof this.adapter.command !== 'function' || typeof this.adapter.close !== 'function'
            || typeof this.adapter.pauseWalker !== 'function' || !Array.isArray(this.adapter.supportedCommands)) {
          throw Error('Adapter de execucao incompleto.');
        }
        const adapter = this.adapter;
        adapter.on?.('fault', error => { if (this.adapter === adapter) this.fault(error); });
        adapter.on?.('reader-exit', info => {
          if (this.adapter !== adapter) return;
          this.emit('reader-exit', { ...(info || {}), pid: this.pid, seq: this.last?.seq ?? null });
        });
      } catch (error) {
        this.connection.abort();
        this.fault(error);
        throw error;
      }
    }
    const resolved = this.resolveModules(next, config);
    if (resolved.refused) {
      /* Solicitacao recusada por inteiro: nada sobe, nenhum timer, nenhum
       * comando de automacao. A config do usuario nao e' tocada. */
      this.modules = [];
      this.paused = true;
      this.capabilityBlock = {
        at: this.now(),
        blocked: resolved.blocked,
        missing: resolved.compatibility.missing,
        declaration: resolved.compatibility.declaration,
      };
      this.last = { status: 'blocked', reason: 'capability-missing', emitted: [],
        error: 'Ativacao recusada: capacidade ausente no servidor conectado. '
          + capabilities.describeMissing(resolved.compatibility.missing),
        missing: resolved.compatibility.missing };
      this.emit('change', this.state);
      return this.state;
    }
    /* Nova automacao autorizada explicitamente: abre um episodio de parada
     * novo. Nao e' retomada automatica — e' uma solicitacao. */
    this.capabilityBlock = null;
    this.beginStopEpisode();
    this.modules = resolved.modules;
    const routeActive = this.modules.includes('walker') && config?.walker?.waypoints?.length > 0;
    const autoStance = config?.target?.combatStanceAuto?.enabled === true || config?.hoenn?.autoStance === true;
    this.routeDefensivePending = Boolean(routeActive && autoStance &&
      (this.routeDefensivePending || !prevHadWalker || wasPaused || newRoute));
    this.paused = !enabled && wasPaused;
    this.last = null;
    if (this.automatic && !this.paused) {
      this.timer = setInterval(() => { void this.tick(); }, this.intervalMs);
      this.timer.unref?.();
    }
    this.emit('change', this.state);
    return this.state;
  }

  stopTimer() {
    clearInterval(this.timer);
    this.timer = null;
    clearTimeout(this.chainTimer);
    this.chainTimer = null;
  }

  scheduleChainStep() {
    clearTimeout(this.chainTimer);
    this.chainTimer = null;
    if (!this.automatic || this.paused || !this.frameAutomation) return;
    const due = this.automation?.walker?.nextChainWakeAt();
    const now = this.now();
    if (!Number.isFinite(due) || due <= now) return;
    this.chainTimer = setTimeout(() => { void this.tick(); }, due - now);
    this.chainTimer.unref?.();
  }

  /* Ha `stop` declarado? Sem ele, nao podemos afirmar parada confirmada. */
  canInterrupt() {
    return this.declaration().commands.includes(capabilities.INTERRUPT_COMMAND);
  }

  /* Abre um EPISODIO de parada novo.
   *
   * Um episodio comeca quando a automacao e' autorizada: `setModules` com
   * sucesso ou `togglePause` aceito. Enquanto ele dura, `pause`, o catch do
   * `runTick` e `close` compartilham UMA tentativa de `stop`.
   *
   * BUG CORRIGIDO (R3): `togglePause` nao renovava o episodio. Depois de
   * pausar -> retomar -> novas acoes, a segunda pausa encontrava
   * `stopOutcome` do episodio anterior e reutilizava o ACK antigo SEM enviar
   * `stop`. O `stopEpoch` invalida qualquer promessa antiga em voo, para que
   * ela nao sobrescreva o registro do episodio novo. */
  beginStopEpisode() {
    this.stopEpoch = (this.stopEpoch || 0) + 1;
    this.stopOutcome = null;
    this.interruption = null;
    this.interruptState = null;
    return this.stopEpoch;
  }

  /* Uma UNICA tentativa de parada por episodio.
   *
   * Single-flight: `tick` (retirada de capacidade), `pause`, o catch do
   * `runTick` e `close` podem pedir parada no mesmo instante. Todos
   * compartilham a mesma promessa em vez de mandarem dois `stop` — desde que
   * pertencam ao MESMO episodio. Uma promessa de episodio antigo nunca e'
   * reaproveitada para interromper acoes novas. */
  requestStop(reason) {
    if (!this.adapter) return Promise.resolve(this.stopOutcome || null);
    if (this.stopPromise && this.stopPromiseEpoch === this.stopEpoch) return this.stopPromise;
    if (this.stopOutcome) return Promise.resolve(this.stopOutcome);
    const epoch = this.stopEpoch;
    const promise = this.performStop(reason, epoch)
      .finally(() => {
        if (this.stopPromise === promise) {
          this.stopPromise = null;
          this.stopPromiseEpoch = null;
        }
      });
    this.stopPromise = promise;
    this.stopPromiseEpoch = epoch;
    return promise;
  }

  /* Executa a tentativa. Nunca lanca: o resultado vai para o registro, que
   * separa quatro coisas distintas:
   *
   *   localPaused     - os despachos locais pararam (sempre true aqui);
   *   stop === 'acked'- o ACK do `stop` voltou positivo. NAO e' prova de
   *                     parada fisica no jogo: e' "comando entregue";
   *   stop === 'no-stop' / 'absent-before-send'
   *                   - nao havia `stop` para enviar: nao confirmado;
   *   stop === 'rejected' / 'timeout'
   *                   - tentamos e falhou: nao confirmado, com a causa.
   */
  async performStop(reason, epoch = this.stopEpoch) {
    const record = {
      reason,
      epoch,
      attemptedAt: this.now(),
      localPaused: this.paused === true,
      stop: 'not-attempted',
      stopAckAt: null,
      stopError: null,
      /* ACK de `stop` diz "entregue ao executor", nunca "parou no jogo". */
      physicalProof: false,
    };
    const finish = (state, error) => {
      record.stopError = error || null;
      this.moving = false;
      this.engaged = false;
      /* Guarda de epoca: a promessa de um episodio anterior nao escreve no
       * registro do episodio atual. */
      if (epoch === this.stopEpoch) {
        this.interruptState = state;
        this.stopOutcome = record;
        this.interruption = record;
      }
      return record;
    };

    if (!this.canInterrupt()) {
      return finish('unconfirmed-no-stop',
        'Capacidade `stop` nao declarada; parada nao confirmada.');
    }
    /* Rechecagem imediatamente antes do envio: a declaracao pode ter mudado
     * entre a decisao e este ponto. */
    if (!this.canInterrupt()) {
      return finish('unconfirmed-no-stop',
        'Capacidade `stop` desapareceu antes do envio; parada nao confirmada.');
    }
    try {
      /* Uma unica tentativa, com prazo limitado por `bounded`. */
      const ack = await this.bounded(
        () => this.adapter.pauseWalker(true, { pid: this.pid }), 'stop', this.adapter.walkTimeoutMs);
      if (ack !== true) throw Error('stop sem ACK positivo.');
      record.stop = 'acked';
      record.stopAckAt = this.now();
      return finish('confirmed', null);
    } catch (error) {
      record.stop = /Timeout/.test(error.message) ? 'timeout' : 'rejected';
      return finish('unconfirmed-error', error.message);
    }
  }

  /* Interrupcao por retirada de capacidade. Marca o bloqueio, INVALIDA o ciclo
   * em curso (epoch++ faz o laco de despacho do `runTick` parar na proxima
   * verificacao), tenta a parada e PRESERVA o motivo original. */
  async handleCapabilityLoss(missing) {
    if (this.frameAutomation) this.automation?.walker?.notifySkipped();
    this.paused = true;
    this.epoch++;
    this.stopTimer();
    this.capabilityBlock = { at: this.now(), missing, declaration: this.declaration() };
    /* Motivo original fixado ANTES da tentativa de parada: o resultado do
     * `stop` nunca o substitui. */
    this.last = { status: 'blocked', reason: 'capability-lost', emitted: [],
      error: 'Execucao interrompida: capacidade retirada durante a sessao. '
        + capabilities.describeMissing(missing),
      missing };
    this.emit('change', this.state);
    const interruption = await this.requestStop('capability-lost');
    this.last.interruption = interruption;
    this.emit('change', this.state);
    return this.last;
  }

  async pause({ operator = false } = {}) {
    if (operator) this.readerIntent++;
    /* `wasActive` sozinho pulava a parada quando algo ja tinha marcado
     * `paused` (ex.: o ramo capability-lost). `pending` cobre esse caso: se
     * havia movimento/combate entregue, ainda precisamos interromper. */
    const wasActive = !this.paused;
    const pending = this.moving || this.engaged;
    if (this.frameAutomation) {
      this.automation?.walker?.notifySkipped();
      this.frameAutomation.interrupt?.();
    }
    this.automation?.interruptHealer?.();
    this.paused = true;
    this.epoch++;
    this.stopTimer();
    if (wasActive) this.emit('change', this.state);
    if (this.inFlight && this.adapter?.releaseWalk && (wasActive || pending)) {
      void this.adapter.releaseWalk().catch(() => {});
    }
    await this.inFlight;
    if (this.adapter && (wasActive || pending)) {
      const record = await this.requestStop('pause');
      if (record && record.stop !== 'acked' && record.stop !== 'no-stop'
          && record.stop !== 'absent-before-send' && record.stop !== 'not-attempted') {
        /* Erro/timeout na pausa explicita: mantem o contrato anterior —
         * diagnostico preservado, execucao encerrada. */
        const error = Error('Pausa sem confirmacao do runtime: ' + record.stopError);
        this.fault(error);
        throw error;
      }
    }
    this.emit('change', this.state);
    return this.state;
  }

  cancelReaderRestore() {
    this.readerIntent++;
  }

  async togglePause() {
    this.cancelReaderRestore();
    if (!this.paused) return this.pause();
    if (!this.modules.length || !this.adapter) throw Error('Ative um motor conectado antes de continuar.');
    /* Nao retoma depois de uma retirada de capacidade, mesmo que ela volte:
     * exige nova solicitacao explicita de modulos, que revalida tudo. */
    if (this.capabilityBlock) {
      throw Error('Ativacao recusada por capacidade ausente; reative o modulo para revalidar.');
    }
    /* Nao retoma com uma parada ainda em voo: a acao que ela interrompe pode
     * terminar depois da retomada, e o novo movimento nasceria sem `stop`. */
    if (this.stopPromise && this.stopPromiseEpoch === this.stopEpoch) {
      throw Error('Retomada recusada: parada ainda pendente.');
    }
    /* Revalida ANTES de retomar (R3): a configuracao e as capacidades podem ter
     * mudado enquanto estava pausado. Falhar aqui deixa tudo como esta. */
    const compatibility = this.compatibility(this.modules, this.config);
    if (!compatibility.ok) {
      this.capabilityBlock = { at: this.now(), blocked: [...new Set(compatibility.missing.map(entry => entry.module))],
        missing: compatibility.missing, declaration: compatibility.declaration };
      this.last = { status: 'blocked', reason: 'capability-missing', emitted: [],
        error: 'Retomada recusada: capacidade ausente. '
          + capabilities.describeMissing(compatibility.missing),
        missing: compatibility.missing };
      this.emit('change', this.state);
      throw Error(this.last.error);
    }
    /* Retomada aceita = episodio de parada NOVO. Sem isto, a proxima pausa
     * reutilizaria o ACK do episodio anterior sem enviar `stop` (bug R3). */
    this.beginStopEpisode();
    this.paused = false;
    this.last = null;
    if (this.automatic) {
      this.timer = setInterval(() => { void this.tick(); }, this.intervalMs);
      this.timer.unref?.();
    }
    this.emit('change', this.state);
    return this.state;
  }

  snapshot() {
    let snapshot = this.adapter?.getSnapshot();
    if (!snapshot) return null;
    if (snapshot.pid !== this.pid) throw Error('PID da sessao divergente.');
    const paused = this.config?.telemetry?.mode === 'chain' && snapshot.paused === true;
    snapshot = { ...snapshot, paused, runtime: { pid: this.pid, paused, modules: [...this.modules] } };
    if (this.creatureSource && this.modules.some(name => name === 'target' || name === 'walker')) {
      snapshot = mergeCreatureSnapshot(snapshot, this.creatureSource(), this.now());
    }
    /* Superficie de estado de combate/acompanhamento do ultimo tick do motor. */
    const fstate = this.frameAutomation ? this.frameAutomation.state : null;
    const last = this.last || {};
    snapshot = { ...snapshot,
      targetId: last.targetId ?? snapshot.targetId ?? null,
      wildCount: last.wildCount ?? null,
      creaturesAvailable: last.creaturesAvailable ?? snapshot.creaturesAvailable ?? null,
      pokemonFollow: fstate?.pokemonFollow ?? null };
    return snapshot;
  }

  async tick() {
    if (this.paused || !this.adapter || this.inFlight) return null;
    /* Revalida ANTES de deixar o motor avancar estado (R1.4). Se a capacidade
     * sumiu durante a execucao, paramos aqui: `automation.tick` nao roda,
     * nenhum motor consome cooldown nem avanca `comboIndex`, e nao sai
     * comando. R2: tambem INTERROMPE uma acao ja entregue, com uma unica
     * tentativa de `stop` quando ele continua disponivel. */
    if (!this.canInterrupt() || !this.compatibility(this.modules, this.config).ok) {
      const missing = this.compatibility(this.modules, this.config).missing;
      return this.handleCapabilityLoss(missing);
    }
    const epoch = this.epoch;
    this.inFlight = this.runTick(epoch);
    try { return await this.inFlight; } finally {
      this.inFlight = null;
      this.scheduleChainStep();
    }
  }

  async manualCommand(pid, name, parameter, extra) {
    if (!this.adapter) throw Error('Nenhum motor conectado. Ative um modulo antes de enviar comandos.');
    if (Number.isInteger(pid) && this.pid && pid !== this.pid) throw Error('PID da sessao divergente.');
    if (!this.adapter.supportedCommands.includes(name)) throw Error('Comando sem suporte: ' + name);
    encodeCommand(1, name, parameter, extra);
    if (this.frameAutomation) {
      this.automation?.walker?.notifySkipped();
      if (name === 'walk' && this.inFlight) throw Error('Aguarde o envio do passo em curso.');
    }
    const command = this.bounded(() => this.adapter.command(name, parameter, { pid: this.pid, extra }), name,
      name === 'walk' ? this.adapter.walkTimeoutMs : undefined);
    if (!isPositiveAck(await command)) throw Error('Comando sem ACK positivo: ' + name);
    return true;
  }

  get connected() {
    return Boolean(this.adapter);
  }

  // Opens the transport for manual control without enabling any engine. The
  // menu's direction pad / attack / follow must work before a module is started.
  adapterFor(config) {
    if (this.adapterFactory) return this.adapterFactory;
    const mode = config?.telemetry?.mode ?? config?.tools?.telemetry?.mode;
    if (mode === 'replay') return replayAdapter.open;
    if (mode === 'native') return nativeAdapter.open;
    return chainAdapter.open;
  }

  async connect(pid, config) {
    if (this.adapter && this.pid === pid && !this.adapter.closed && this.adapter.providerRunning !== false) return this.adapter;
    if (!Number.isInteger(pid) || pid <= 0) throw Error('Selecione uma sessao com PID valido.');
    await this.pause();
    if (this.adapter) await this.detachAdapter();
    this.pid = pid;
    if (!this.automation) {
      this.config = structuredClone(config || {});
      this.automation = createAutomation(structuredClone(config || {}), { now: this.now,
        isEnabled: name => this.modules.includes(name),
        stepPlanner: this.plannerFor(),
        hotkeysBlocked: () => this.lastHotkeyAt !== null && this.now() - this.lastHotkeyAt < 250,
        random: config?.walker?.seed != null ? createSeededRandom(config.walker.seed) : undefined });
      this.configSignature = JSON.stringify(config);
      this.frameAutomation = config && config.telemetry && config.telemetry.mode === 'chain'
        ? createFrameAutomation(this.config || config || {}, undefined, { mapProvider: this.mapProvider }) : null;
    }
    if (!this.adapter) {
      this.connection = new AbortController();
      try {
        this.adapter = await this.adapterFor(config)({ pid, config, signal: this.connection.signal });
        if (!this.adapter || typeof this.adapter.getSnapshot !== 'function'
            || typeof this.adapter.command !== 'function' || typeof this.adapter.close !== 'function'
            || typeof this.adapter.pauseWalker !== 'function' || !Array.isArray(this.adapter.supportedCommands)) {
          throw Error('Adapter de execucao incompleto.');
        }
        const adapter = this.adapter;
        adapter.on?.('fault', error => { if (this.adapter === adapter) this.fault(error); });
        adapter.on?.('reader-exit', info => {
          if (this.adapter !== adapter) return;
          this.emit('reader-exit', { ...(info || {}), pid: this.pid, seq: this.last?.seq ?? null });
        });
      } catch (error) {
        this.connection.abort();
        this.fault(error);
        throw error;
      }
    }
    this.emit('change', this.state);
    return this.adapter;
  }

  async replaceReader(pid, config) {
    this.replacingReader = true;
    try {
      await this.close();
      return await this.connect(pid, config);
    } finally {
      this.replacingReader = false;
    }
  }

  async runFrameTick(snapshot, epoch) {
    const telemetry = snapshot.telemetry || {};
    if (this.uncertainInputSeq !== null && telemetry.seq <= this.uncertainInputSeq) return this.last;
    this.uncertainInputSeq = null;
    const frame = { ...snapshot, telemetry: { ...telemetry,
      seq: telemetry.seq ?? snapshot.seq ?? Math.round(this.now()),
      player: telemetry.player !== undefined ? telemetry.player : (telemetry.position
        ? { id: telemetry.playerId, pos: telemetry.position, name: telemetry.playerName } : null) } };
    const now = this.now();
    const walker = this.automation?.walker;
    const walkerActive = this.modules.includes('walker') && Boolean(walker);
    const walkerDiag = walkerActive ? walker.chainDiagnostics : null;
    const walkerCardinalMs = Number(walkerDiag?.timing?.cardinalStepMs) || null;
    const frameContext = {
      walkerActive,
      canSwitchPokemon: this.adapter.supportedCommands.includes('switchPokemon'),
      projectedPos: walkerDiag ? walkerDiag.projectedPosition : null,
      corridorAhead: walkerActive && typeof walker.peekAheadTiles === 'function' ? walker.peekAheadTiles(3) : [],
    };
    const decision = this.frameAutomation.tick(frame, now, frameContext);
    /* PAUSA DE SEGURANCA POS-MORTE: `frameAutomation` sinaliza
     * `player-down` + `respawnDetected:true` quando detecta hp=0 seguido de
     * respawn/teleporte ao Centro Pokemon. Sem isso o bot comecava a andar
     * dentro do CP (medido: `01:50:16 -> 01:50:22`). Solta a seta, pausa o
     * runtime e NAO despacha nada. Nao afeta `player-down` sem respawn. */
    if (decision.phase === 'player-down' && decision.respawnDetected === true) {
      if (this.adapter?.releaseWalk) {
        try { await this.bounded(() => this.adapter.releaseWalk(), 'soltar seta', this.adapter.walkTimeoutMs); } catch {}
      }
      this.paused = true;
      this.epoch++;
      this.stopTimer();
      this.last = { status: 'player-down', reason: 'respawn-detected', emitted: [],
        effectVerified: false, respawnDetected: true, hpTrainer: decision.hpTrainer ?? 0 };
      this.emit('change', this.state);
      return this.last;
    }
    const orders = normalizeOrders(decision.orders);
    /* `#s defensive` inicial da rota: o pedido SO' e' zerado quando o ACK do
     * `talk` for positivo. Se o comando for cancelado/superseded ou falhar, o
     * pedido continua pendente e e' re-tentado no proximo frame valido. */
    if (this.routeDefensivePending && !['interrupted', 'session-changed', 'await-frame'].includes(decision.phase)
        && decision.hpSummon > 0 && decision.hpTrainer !== 0) {
      orders.unshift({ name: 'talk', parameter: '#s defensive', extra: { routeDefensive: true } });
    }
    let chainStep = false;
    if (this.modules.includes('walker') && walker) {
      const walkerOrders = [];
      const walkerRecorder = {
        command(name, parameter, extra) { walkerOrders.push({ name, parameter, extra }); },
      };
      const sample = {
        ...telemetry,
        position: frame.telemetry.player?.pos,
        playerId: frame.telemetry.player?.id,
        tick: telemetry.seq,
      };
      const repeated = decision.phase === 'await-frame';
      const holdOnRepeat = decision.pokemonFollow?.holdWalker === true
        || this.frameAutomation?.state?.fighting === true
        || Boolean(this.frameAutomation?.state?.revive)
        || this.frameAutomation?.state?.awaitingPostRevive === true
        || this.frameAutomation?.state?.awaitingBestTile === true;
      /* BUG #2 (REVISAO_WALKER_2026-12-01): a guarda exigia
       * `intervalMs >= PROD_MIN_INTERVAL_MS` (5000) para ligar o chain. Baixar
       * o intervalo de LEITURA em teste/ajuste desligava o motor de projecao
       * e hold: medido, 12 comandos com hold a 5000 ms contra 1 comando SEM
       * hold a 2000 ms. A regra antiban de <= 0,5 Hz vale para a camada de
       * LEITURA (chain-provider.cjs + `--interval-ms 5000 --no-scan`), nao
       * como interruptor do despacho. O piso do motor e' `MIN_INTERVAL_MS`. */
      const chainIntervalMs = Number(telemetry.intervalMs);
      const limitedChain = this.mapProvider && telemetry.mode === 'chain'
        && chainIntervalMs >= Math.min(Number.isFinite(MIN_INTERVAL_MS) ? MIN_INTERVAL_MS : 50, 50)
        && Number.isInteger(telemetry.seq);
      const ready = limitedChain && chainFrameReady(snapshot);
      const reconciliation = ready && !repeated ? walker.reconcileChain(sample) : null;
      const walkInterruptingOrder = orders.some(o => ['attack', 'capture', 'useWith'].includes(o.name)
        || (o.name === 'order' && o.extra?.keepWalk !== true))
        || (decision.pauseWalker && orders.some(o => o.extra?.keepWalk !== true));
      const mayProject = ready && !decision.pauseWalker && !walkInterruptingOrder;

      const remainingWindowMs = () => {
        const ageMs = Math.max(0, snapshot.ageMs ?? now - (telemetry.sampledAtMs ?? now));
        const interval = Number.isFinite(chainIntervalMs) ? chainIntervalMs : PROD_MIN_INTERVAL_MS;
        const raw = Math.max(0, interval - ageMs);
        if (interval < 250 && !snapshot.stale && ageMs <= Math.max(250, interval * 3)) {
          return Math.max(raw, interval);
        }
        return raw;
      };
      const computeWindowOpts = () => {
        if (decision.pokemonFollow?.mode === 'dynamic' && decision.pokemonFollow.holdWalker === false
            && Number.isFinite(decision.pokemonFollow.distance)) {
          const recoverDist = decision.pokemonFollow.recoverDist ?? 5;
          const releaseDist = decision.pokemonFollow.releaseDist ?? 3;
          const d0 = decision.pokemonFollow.distance;
          /* Teto de passos por janela: antes era fixo (<=8), o que fazia o
           * Walker despachar ~6 passos (~2,4 s) e passar os ~2,6 s restantes da
           * janela de 5 s em `hold: lure-pace` — ~50% do tempo parado mesmo com
           * o Pokemon dentro da coleira/heldArrow livre (medido no log real:
           * 24/26 janelas terminaram em lure-pace com 6 passos). Agora o teto
           * e' dimensionado pela JANELA: quantos passos cabem em `remainingMs`
           * ao `cardinalStepMs` calibrado, com folga e clamp. O comprimento do
           * corredor (buildCorridor) e' 64 nos; o `deadline`/`chain-budget`
           * cortam naturalmente se nao couber. Vale so' com o Pokemon dentro do
           * leash/adiante (holdWalker false); fora do leash continua pausando. */
          const stepMs = Math.max(180, walkerCardinalMs || 400);
          const roomMs = Math.max(0, remainingWindowMs());
          const byWindow = Math.ceil(roomMs / stepMs) + 1;
          const base = d0 <= releaseDist
            ? Math.max(4, Math.min(8, recoverDist + 2))
            : Math.max(2, Math.min(5, (recoverDist - d0) + 2));
          const maxSteps = Math.min(CHAIN_WINDOW_STEPS_MAX, Math.max(base, byWindow));
          return { maxSteps };
        }
        return undefined;
      };

      if (limitedChain && snapshot.stale && !walkInterruptingOrder && chainFrameValido(snapshot)) {
        walker.suspenderPorAmostraAtrasada();
      } else if ((limitedChain && (!ready || walkInterruptingOrder || (repeated && holdOnRepeat)))
          || (decision.pauseWalker && (!repeated || holdOnRepeat))) {
        walker.notifySkipped();
      } else if (repeated && ready && !walkInterruptingOrder && !holdOnRepeat) {
        decision.walk = walker.stepChain(sample, walkerRecorder, now);
        if (!walkerOrders.length && decision.walk?.reason === 'await-position-sample'
            && decision.pokemonFollow?.status === 'release') {
          const windowMs = remainingWindowMs();
          const minWindowMs = Math.min(300, Math.max(20, Math.round((Number.isFinite(chainIntervalMs) ? chainIntervalMs : 500) * 0.5)));
          if (windowMs >= minWindowMs && walker.openChainWindow(sample, now, windowMs, null, computeWindowOpts())) {
            decision.walk = walker.stepChain(sample, walkerRecorder, now);
          }
        }
        if (walkerOrders.length) {
          decision.phase = 'walker';
          decision.pauseWalker = false;
          decision.allowMovement = true;
        }
      } else if (!decision.pauseWalker) {
        const windowMs = remainingWindowMs();
        const windowOpts = computeWindowOpts();
        if (mayProject && walker.openChainWindow(sample, now, windowMs, reconciliation, windowOpts)) {
          decision.walk = walker.stepChain(sample, walkerRecorder, now);
        } else if (walker.canWalkObserved(now)) {
          decision.walk = walker.step(sample, walkerRecorder, now);
          if (decision.walk.action === 'advance' && !walker.state.finished) {
            decision.walk = walker.step(sample, walkerRecorder, now);
          }
        }
      }
      if (reconciliation && decision.walk) decision.walk.reconciled = reconciliation.result;
      chainStep = walker.chainStepPending;
      const keepWalk = !decision.pauseWalker && !walkInterruptingOrder;
      for (const order of orders) {
        if (keepWalk && order.name !== 'walk') order.extra = { ...(order.extra || {}), keepWalk: true };
      }
      orders.push(...walkerOrders);
    }
    const faults = [];
    if (this.config?.walker?.continuousInput !== false && !orders.some(o => o.name === 'walk')
        && !['cadence', 'chain-budget'].includes(decision.walk?.reason)
        && (decision.pauseWalker || !orders.length || orders.some(o => !o.extra?.keepWalk))
        && this.adapter?.releaseWalk) {
      if (!await this.bounded(() => this.adapter.releaseWalk(), 'soltar seta', this.adapter.walkTimeoutMs)) {
        faults.push({ name: 'stop', error: 'Soltura da seta pendente' });
      }
    }
    let superseded = false;
    for (const order of orders) {
      if (this.paused || epoch !== this.epoch) {
        if (chainStep && walker?.chainStepPending) walker.settleChainStep(null);
        break;
      }
      const isChainWalk = chainStep && order.name === 'walk';
      let commandName = order.name;
      let commandParam = order.parameter;
      if (commandName === 'capture' && !this.adapter.supportedCommands.includes('capture')
          && this.adapter.supportedCommands.includes('useWith')) {
        commandName = 'useWith';
        const rawBall = order.parameter?.ball;
        let key;
        if (typeof rawBall === 'string' && rawBall.trim()) {
          key = rawBall.trim();
        } else if (Number.isInteger(rawBall) && rawBall > 0) {
          const barKey = snapshot?.telemetry?.clientHotkeys?.available === true
            ? (snapshot.telemetry.clientHotkeys.actionBar?.[rawBall]
              ?? snapshot.telemetry.clientHotkeys.actionBar?.[String(rawBall)])
            : null;
          key = typeof barKey === 'string' && barKey.trim()
            ? barKey.trim()
            : (!snapshot?.telemetry?.clientHotkeys?.available ? String(rawBall) : undefined);
        }
        commandParam = {
          x: order.parameter?.x,
          y: order.parameter?.y,
          key,
        };
      }
      if (!this.adapter.supportedCommands.includes(commandName)) {
        if (commandName === 'order') continue;
        const msg = 'Comando sem suporte: ' + order.name;
        if (isChainWalk) walker.settleChainStep(false, { error: msg });
        if (order.extra?.healerStage) this.frameAutomation.rejectHealerCommand();
        faults.push({ name: order.name, error: msg });
        continue;
      }
      try {
        const adapter = this.adapter;
        const canDispatch = () => {
          if (this.paused || epoch !== this.epoch || this.adapter !== adapter) return false;
          if (order.extra?.healerStage) {
            const current = adapter.getSnapshot();
            return Boolean(current?.online && !current.stale && !current.error
              && current.telemetry?.seq === telemetry.seq);
          }
          if (!isChainWalk) return true;
          const current = adapter.getSnapshot();
          return walker.canSendChainStep(this.now()) && !!current && chainFrameReady(current) && current.telemetry.seq === telemetry.seq;
        };
        const ack = await this.bounded(() => canDispatch()
          ? adapter.command(commandName, commandParam, { pid: this.pid, extra: order.extra, canDispatch })
          : SUPERSEDED_WALK, commandName, commandName === 'walk' ? adapter.walkTimeoutMs : undefined);
        if (ack === SUPERSEDED_WALK || ack?.cancelled) {
          if (isChainWalk) {
            walker.settleChainStep(null);
            superseded = true;
            decision.walk = { action: 'hold', emitted: [], reason: 'superseded-walk' };
          }
          if (order.extra?.healerStage && epoch === this.epoch) this.frameAutomation.rejectHealerCommand();
          continue;
        }
        if (ack?.sendUncertain === true) {
          if (isChainWalk) walker.settleChainStep(null, ack);
          else if (walker?.chainStepPending) walker.settleChainStep(null);
          if (order.extra?.healerStage && epoch === this.epoch) this.frameAutomation.rejectHealerCommand();
          this.uncertainInputSeq = Number.isInteger(telemetry.seq) ? telemetry.seq : null;
          decision.phase = 'input-uncertain';
          decision.walk = { action: 'hold', emitted: [], reason: 'await-position-sample' };
          decision.pauseWalker = true;
          decision.allowMovement = false;
          faults.push({ ...ack, name: order.name });
          break;
        }
        if (isChainWalk) walker.settleChainStep(isPositiveAck(ack), ack);
        /* `#s defensive` inicial: so' considera entregue com ACK positivo. Sem
         * isso o pedido continua pendente e e' re-tentado. */
        if (order.extra?.routeDefensive && isPositiveAck(ack) && epoch === this.epoch) {
          this.routeDefensivePending = false;
        }
        const combatPhase = decision.combatPhase ?? decision.phase;
        if (isPositiveAck(ack) && (combatPhase === 'combo' || combatPhase === 'skill')
            && (order.name === 'potion' || order.name === 'talk')) {
          this.frameAutomation?.recordComboDispatched?.(this.now(), order.name, order.parameter);
        }
        /* Revive NORMAL aceito com summon vivo: guarda o `seq` para proteger a
         * amostra N+1 contra o falso `emergency-revive` (summon em animacao). */
        if (isPositiveAck(ack) && order.name === 'potion' && decision.phase === 'revive'
            && Number.isFinite(decision.hpSummon) && decision.hpSummon > 0
            && Number.isInteger(telemetry.seq)) {
          this.frameAutomation?.recordNormalReviveDispatched?.(telemetry.seq);
        }
        if (order.extra?.healerStage && epoch === this.epoch) {
          if (isPositiveAck(ack)) this.frameAutomation.recordHealerDispatch(order.extra.healerStage, this.now());
          else this.frameAutomation.rejectHealerCommand();
        }
        if (!isPositiveAck(ack) && ack?.transient !== true && !(commandName === 'order' && ack?.unsupported === true)) {
          faults.push({ name: order.name, error: ack?.error || 'Comando sem ACK positivo' });
        }
      } catch (error) {
        if (order.extra?.healerStage && epoch === this.epoch) this.frameAutomation.rejectHealerCommand();
        if (isChainWalk) {
          walker.settleChainStep(false, {
            error: error.message,
            ...(typeof error.minimized === 'boolean' ? { minimized: error.minimized } : {}),
            ...(typeof error.focused === 'boolean' ? { focused: error.focused } : {}),
            ...(typeof error.windowState === 'string' ? { windowState: error.windowState } : {}),
            ...(typeof error.windowStateChanged === 'boolean' ? { windowStateChanged: error.windowStateChanged } : {}),
          });
        }
        faults.push({ name: order.name, error: error.message });
      }
    }
    const result = { status: decision.phase, reason: decision.reason, healerPhase: decision.healerPhase,
      emitted: superseded ? [] : orders.map(o => [o.name, o.parameter]),
      allowMovement: decision.allowMovement, monitor: decision.monitor, targetId: decision.targetId,
      effectVerified: decision.effectVerified, wildCount: decision.wildCount,
      creaturesAvailable: decision.creaturesAvailable, pokemonFollow: decision.pokemonFollow || null,
      hpTrainer: decision.hpTrainer ?? null, hpSummon: decision.hpSummon ?? null,
      perfect: decision.perfect || null,
      walk: decision.walk || null, faults };
    /* Emite `change` tambem quando a superficie de estado de combate/acompanhamento
     * mudou (nao somente quando o walker se moveu): phases/targetId/wildCount/
     * creaturesAvailable/pokemonFollow sao consumidos pela UI e pelo monitor. */
    const prev = this.last;
    const stateChanged = !prev
      || prev.status !== result.status
      || prev.allowMovement !== result.allowMovement
      || (prev.targetId ?? null) !== (result.targetId ?? null)
      || (prev.wildCount ?? null) !== (result.wildCount ?? null)
      || (prev.creaturesAvailable ?? null) !== (result.creaturesAvailable ?? null)
      || JSON.stringify(prev.pokemonFollow ?? null) !== JSON.stringify(result.pokemonFollow ?? null);
    if (epoch === this.epoch) this.last = result;
    if (epoch === this.epoch && (faults.length || stateChanged || (!superseded && (orders.length || decision.walk?.action === 'move' || decision.walk?.action === 'advance')))) {
      this.emit('change', this.state);
    }
    return result;
  }

  async runTick(epoch) {
    try {
      const snapshot = this.snapshot();
      if (!snapshot) {
        if (this.frameAutomation) this.automation?.walker?.notifySkipped();
        if (this.config?.walker?.continuousInput !== false && this.adapter?.releaseWalk) {
          await this.bounded(() => this.adapter.releaseWalk(), 'soltar seta', this.adapter.walkTimeoutMs);
        }
        this.last = { status: 'blocked', reason: 'no-telemetry', emitted: [] };
        return this.last;
      }
      const recorder = createRecorder();
      let captureCandidate = null;
      if (this.frameAutomation) {
        return await this.runFrameTick(snapshot, epoch);
      }
      const result = this.automation.tick(snapshot, recorder, (telemetry, inCombat) => {
        const canCapture = this.declaration().commands.includes('useWith')
          && this.adapter.supportedCommands.includes('useWith');
        captureCandidate = this.capture.plan(telemetry, this.config, this.now(), { inCombat, canCapture });
        if (this.lastHotkeyAt !== null && this.now() - this.lastHotkeyAt < 250) return null;
        if (captureCandidate) {
          const latest = this.snapshot();
          const reason = gateReason(latest);
          if (reason) throw Error('Sessao mudou antes da captura: ' + reason);
          const plan = this.capture.revalidate(captureCandidate, latest.telemetry, this.config);
          if (plan.state !== 'DISPATCH_PLANNED') throw Error('Corpo mudou antes da captura: ' + plan.reason);
          recorder.command(plan.command, plan.parameter);
          return { status: 'capture', emitted: [['useWith', plan.parameter]], effectVerified: false };
        }
        return null;
      });
      if (this.routeDefensivePending && !gateReason(snapshot)
          && snapshot.telemetry.ownPokemon?.healthPercent > 0 && snapshot.telemetry.healthPercent !== 0) {
        recorder.events.unshift({ name: 'talk', parameter: '#s defensive', extra: { routeDefensive: true } });
      }
      for (const event of recorder.events) {
        if (!this.adapter.supportedCommands.includes(event.name)) throw Error('Comando sem suporte: ' + event.name);
        encodeCommand(1, event.name, event.parameter, event.extra);
      }
      if ((this.moving && ['blocked', 'combat', 'heal', 'healer-clearing', 'revive', 'capture'].includes(result.status))
          || (this.engaged && result.status !== 'combat')) {
        if (await this.bounded(() => this.adapter.pauseWalker(true, { pid: this.pid }), 'stop') !== true) {
          throw Error('Walker sem confirmacao de parada.');
        }
        this.moving = false;
        this.engaged = false;
      }
      for (const event of recorder.events) {
        if (this.paused || epoch !== this.epoch) break;
        const current = this.snapshot();
        const reason = gateReason(current);
        if (reason) throw Error('Sessao mudou antes do envio: ' + reason);
        if (event.name === 'useWith' && captureCandidate) {
          if (this.config?.looting?.captureAfterCombat === true
              && createTargetEngine(this.config).inspect(current.telemetry).length > 0) {
            throw Error('Combate observado antes do envio da captura.');
          }
          const plan = this.capture.revalidate(captureCandidate, current.telemetry, this.config);
          if (plan.state !== 'DISPATCH_PLANNED') throw Error('Corpo mudou antes do envio: ' + plan.reason);
          event.parameter = plan.parameter;
        }
        if (['hotkey', 'useWith'].includes(event.name) && this.lastHotkeyAt !== null && this.now() - this.lastHotkeyAt < 250) {
          throw Error('Lote excedeu o Global Cooldown.');
        }
        const adapter = this.adapter;
        if (['hotkey', 'useWith'].includes(event.name)) this.lastHotkeyAt = this.now();
        this.automation.recordDispatch(event.name, event.parameter, this.now());
        const ack = await this.bounded(() => adapter.command(event.name, event.parameter,
          { pid: this.pid, extra: event.extra }), event.name);
        if (event.extra?.healerStage && epoch === this.epoch) {
          if (isPositiveAck(ack)) this.automation.recordHealerDispatch(event.extra.healerStage, this.now());
          else this.automation.rejectHealerCommand();
        } else if (!isPositiveAck(ack)) throw Error('Comando sem ACK positivo: ' + event.name);
        /* `#s defensive` inicial: so' limpa o pedido com ACK positivo. */
        if (event.extra?.routeDefensive && isPositiveAck(ack) && epoch === this.epoch) {
          this.routeDefensivePending = false;
        }
        if (event.name === 'attack' && epoch === this.epoch) {
          this.automation.recordAttackDelivery(event.parameter, current.telemetry, this.now());
        }
        if (event.name === 'useWith' && captureCandidate) this.capture.record(captureCandidate, this.config, this.now(), true);
        if (event.name === 'walk') this.moving = true;
        if (event.name === 'attack') this.engaged = true;
      }
      if (epoch === this.epoch) this.last = result;
      return result;
    } catch (error) {
      if ((this.moving || this.engaged) && this.adapter) {
        /* Mesmo caminho de parada: single-flight com `pause`/`tick`. */
        const record = await this.requestStop('error');
        if (record && record.stopError && record.stop !== 'acked'
            && record.stop !== 'no-stop' && record.stop !== 'absent-before-send') {
          error = Error(error.message + ' Parada pendente: ' + record.stopError);
        }
      }
      this.fault(error);
      return this.last;
    }
  }

  async close() {
    try { await this.pause(); } finally {
      /* Se a pausa pulou a parada (ja estava pausado e sem pendencia), ainda
       * tentamos uma vez antes de fechar o canal — nunca duas. */
      if (this.adapter) await this.requestStop('close');
      try { await this.detachAdapter(); } finally {
        this.pid = null;
        this.modules = [];
      }
    }
  }

  async detachAdapter() {
    const adapter = this.adapter;
    this.adapter = null;
    this.uncertainInputSeq = null;
    this.connection?.abort();
    this.connection = null;
    await adapter?.close();
  }
}

module.exports = { EngineRuntime, MODULES };
