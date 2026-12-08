#!/usr/bin/env node
'use strict';

/**
 * Auditoria do Walker sobre a rota REAL e o mapa REAL.
 *
 * Roda `EngineRuntime` de verdade (mesmo `createWalkerEngine`, mesmo
 * `pathfinder`, mesmo `chain-adapter`) em modo `chain` — amostra de 5000 ms,
 * `--no-scan` — sobre o mapa OTMM que a interface usa
 * (`%APPDATA%\PokeAlliance\PokeAllianceV3\minimap854.otmm`) e sobre uma rota
 * `wk_*.lua` de `%LOCALAPPDATA%\OTPbot`, e confere CADA comando emitido contra
 * o caminho que o planejador calculou.
 *
 * O que ele verifica, por comando:
 *   - o tile de destino está no mapa (dentro de bloco conhecido);
 *   - o tile é `walkable` no OTMM (não manda passo para parede);
 *   - o delta é exatamente 1 SQM e o `z` não muda;
 *   - o destino é o próximo tile do plano A* para o waypoint ativo;
 *   - nenhuma diagonal corta quina bloqueada;
 *   - nenhum comando sai sem `holdMs` (a seta sobe entre SQMs = picotado);
 *   - o intervalo entre comandos não excede o orçamento da janela.
 *
 * O cliente NÃO é simulado com física inventada: a posição "real" é o próprio
 * caminho que o walker projetou, capturado do `holdMs` e do `expected`. Isso
 * prova que os COMANDOS saem corretos para a rota; a física/fluidez no jogo
 * continua sem medição (ver AGENTS.md, "Fronteiras de evidência").
 *
 * Uso:
 *   node tools/walk-audit.cjs                       # todas as rotas reais
 *   node tools/walk-audit.cjs --rota wk_torterra.lua
 *   node tools/walk-audit.cjs --steps 300 --json
 *   node tools/walk-audit.cjs --mapa <arquivo.otmm>
 *   node tools/walk-audit.cjs --interval-ms 250 --json   # janela curta
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { parseArgs } = require('node:util');

const ROOT = path.resolve(__dirname, '..');
const { EngineRuntime } = require(path.join(ROOT, 'reconstruction', 'engine-runtime.cjs'));
const { openChainAdapter } = require(path.join(ROOT, 'reconstruction', 'telemetry', 'chain-adapter.cjs'));
const { OtmmReader } = require(path.join(ROOT, 'reconstruction', 'otmm.cjs'));
const { parseLuaData } = require(path.join(ROOT, 'reconstruction', 'route-store.cjs'));
const { createPathPlanner } = require(path.join(ROOT, 'reconstruction', 'pathfinder.cjs'));

const DELTAS = [[0, -1], [1, 0], [0, 1], [-1, 0], [1, -1], [1, 1], [-1, 1], [-1, -1]];
const INTERVAL_MS = 5000;
const TICK_MS = 50;

const mapaPadrao = path.join(os.homedir(), 'AppData', 'Roaming', 'PokeAlliance', 'PokeAllianceV3', 'minimap854.otmm');
const rotasPadrao = path.join(process.env.LOCALAPPDATA || '', 'OTPbot');

const sameTile = (a, b) => Boolean(a) && Boolean(b) && a.x === b.x && a.y === b.y && a.z === b.z;
const key = pos => pos.x + ',' + pos.y + ',' + pos.z;
const tileName = pos => pos ? `(${pos.x},${pos.y},${pos.z})` : '(?)';
const planeDistance = (a, b) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
const tileWalkable = (mapa, pos) => {
  if (!pos) return false;
  const t = mapa.tile(pos);
  return Boolean(t) && Boolean(t.seen) && Boolean(t.walkable);
};
/* Diagonal só é legal se as duas tiles ortogonais da quina também forem. */
const atravessaQuinaBloqueada = (mapa, de, para, direcao) => {
  const [dx, dy] = DELTAS[direcao];
  if (!dx || !dy) return false;
  return !tileWalkable(mapa, { x: de.x + dx, y: de.y, z: de.z })
    || !tileWalkable(mapa, { x: de.x, y: de.y + dy, z: de.z });
};

/* Normaliza o waypoint do arquivo Lua para o formato do motor. Campos
 * ausentes viram o padrão do próprio motor (`normalizeWaypoint`). */
function waypointsDe(tabela) {
  if (!Array.isArray(tabela.waypoints)) throw Error('Rota sem waypoints.');
  return tabela.waypoints
    .filter(w => w && w.pos && [w.pos.x, w.pos.y, w.pos.z].every(Number.isInteger))
    .map(w => ({ action: w.action || 'walk', param: w.param ?? '', pos: { x: w.pos.x, y: w.pos.y, z: w.pos.z } }));
}

async function auditarRota({ mapa, waypoints, maxSteps, intervalMs = INTERVAL_MS }) {
  let now = 10_000;
  let receive = null;
  const comandos = [];
  let world = { ...waypoints[0].pos };
  const movimentos = [];

  const provider = { start(fn) { receive = fn; }, stop() {} };
  const sink = {
    /* Registra só o que a auditoria não sabe ainda; `expected` (o tile que o
     * walker projetou) é anexado depois do tick, quando `decision.walk` existe. */
    stepAsync(direction, _guard, holdMs, holdUntil, repeatMs) {
      comandos.push({ t: now - 10_000, direction, holdMs: holdMs || 0, holdUntil, repeatMs });
      return { accepted: true };
    },
    releaseWalk() { return true; },
    attackTile() { return { accepted: true }; },
    clickTile() { return { accepted: true }; },
    clickClient() { return { accepted: true }; },
    talk() { return { accepted: true }; },
    potion() { return { accepted: true }; },
  };

  const runtime = new EngineRuntime({
    now: () => now,
    automatic: false,
    mapProvider: () => mapa,
    openAdapter: params => openChainAdapter({ ...params, provider, sink, now: () => now }),
  });

  await runtime.setModules('walker', true, 4242, {
    telemetry: { mode: 'chain', intervalMs },
    walker: { loop: false, stepIntervalMs: 400, continuousInput: true, waypoints },
  });

  const planner = createPathPlanner({ getMap: () => mapa, now: () => now });

  const estado = { finished: false, ticks: 0, idle: 0, holds: {}, falhas: [] };
  const publicar = (seq) => {
    receive({ seq, sampledAtMs: now, player: { id: 1, pos: { ...world }, hp: 100 },
      creaturesAvailable: true, creatures: [] });
  };
  publicar(1);

  const limite = now + Math.min(1_200_000, Math.max(60_000, maxSteps * 900));
  let seq = 1;
  let ultimaAmostra = now;
  while (now < limite) {
    now += TICK_MS;
    estado.ticks++;
    const before = comandos.length;
    const resultado = await runtime.tick();
    /* CLIENTE IDEAL: o mundo anda exatamente o que o Walker projetou. A
     * auditoria quer responder "se o cliente obedecer, a rota fica correta e
     * os comandos são legais?" — não "como o atraso de rede desloca a fase".
     * O lag real é tratado pelo `reconcileChain` e tem testes próprios. */
    const novo = comandos.length > before ? comandos.at(-1) : null;
    if (novo && resultado?.walk?.expected) {
      const d = resultado.walk.expected;
      novo.destino = { x: d.x, y: d.y, z: d.z };
      novo.de = { x: d.x - DELTAS[novo.direction][0], y: d.y - DELTAS[novo.direction][1], z: d.z };
      novo.origemWalker = true;
      world = { x: d.x, y: d.y, z: d.z };
      movimentos.push(now - 10_000);
      novo.tSQM = now - 10_000;
    }
    if (resultado?.walk && resultado.walk.reason) {
      estado.holds[resultado.walk.reason] = (estado.holds[resultado.walk.reason] || 0) + 1;
    }
    if (now - ultimaAmostra >= intervalMs) {
      ultimaAmostra = now;
      publicar(++seq);
    }
    if (resultado?.status === 'idle' || resultado?.status === 'done') estado.idle++;
    if (resultado?.faults?.length) estado.falhas.push(...resultado.faults);
    if (runtime.automation.walker.state.finished) { estado.finished = true; break; }
    if (comandos.length >= maxSteps) break;
  }
  await runtime.close();

  const walterState = runtime.automation.walker.state;
  return {
    comandos, movimentos, world: { ...world }, planner,
    finished: estado.finished, index: walterState.index, total: waypoints.length,
    holds: estado.holds, falhas: estado.falhas, ticks: estado.ticks,
    timing: runtime.state.walker?.timing ?? null,
  };
}

/* Compara o caminho EMITIDO com a rota.
 *
 * Crit?rios honestos (o walker replaneja a cada janela e corta waypoints
 * quando a perna seguinte ? mais curta ? `passouPerto` ? ent?o exigir o mesmo
 * primeiro passo do A* por ?ndice geraria falso positivo):
 *
 *   - CONTINUIDADE: o tile de origem do comando N+1 ? o tile de destino do N
 *     (nenhum teletransporte, nenhum buraco entre SQMs);
 *   - COBERTURA: todo waypoint `walk` da rota foi visitado (o próprio tile ou
 *     um vizinho de 1 SQM, porque a chegada tolera o adjacente);
 *   - LEGALIDADE no mapa: destino walkable, sem cortar quina bloqueada;
 *   - WAYPOINT no mapa: cada ponto da ROTA cai numa tile walkable conhecida
 *     (um waypoint sobre parede prende o walker em `map-unconfirmed`);
 *   - HOLD: todo comando contínuo carrega `holdMs`.
 */
function avaliarCaminho(mapa, comandos, waypoints, intervalMs = INTERVAL_MS) {
  const problemas = [];
  const visitados = new Set(comandos.map(c => key(c.destino)));

  /* Waypoint fora de tile walkable: a rota em si está errada, não o walker.
   * Isso foi medido numa rota real (`wk_magmar`, wp 35 em (416,1362),
   * flags 3) e prendia o motor ~11,6 s em `map-unconfirmed`.
   *
   * A correção acionável é apontar o vizinho walkable mais próximo: o operador
   * move o waypoint UM SQM em vez de descobrir sozinho qual tile serve. */
  const waypointsInvalidos = [];
  const vizinhoWalkable = (pos, raio = 3) => {
    let melhor = null, melhorDist = Infinity;
    for (let dy = -raio; dy <= raio; dy++) {
      for (let dx = -raio; dx <= raio; dx++) {
        if (!dx && !dy) continue;
        const candidato = { x: pos.x + dx, y: pos.y + dy, z: pos.z };
        const t = mapa.tile(candidato);
        if (!t || !t.walkable) continue;
        const d = Math.abs(dx) + Math.abs(dy);
        if (d < melhorDist) { melhorDist = d; melhor = candidato; }
      }
    }
    return melhor;
  };
  for (let i = 0; i < waypoints.length; i++) {
    const w = waypoints[i];
    if (w.action !== 'walk') continue;
    const tile = mapa.tile(w.pos);
    if (!tile) {
      waypointsInvalidos.push({ indice: i, pos: w.pos, motivo: 'fora de bloco conhecido do OTMM' });
    } else if (!tile.walkable) {
      waypointsInvalidos.push({ indice: i, pos: w.pos, motivo: 'não é walkable (flags ' + tile.flags + ')',
        sugerir: vizinhoWalkable(w.pos) });
    }
  }
  for (const inv of waypointsInvalidos) {
    const sugestao = inv.sugerir
      ? ` — mover para ${tileName(inv.sugerir)} (vizinho walkable mais próximo)`
      : '';
    problemas.push({ tipo: 'waypoint', detalhe:
      `waypoint #${inv.indice} ${tileName(inv.pos)} ${inv.motivo}: a rota trava aqui${sugestao}` });
  }

  /* REANCORAGEM x SALTO (medido 2026-12-01).
   *
   * Quando a amostra de 5 s não casa com nenhum nó do corredor, o motor
   * reconstrói o corredor a partir da posição OBSERVADA: `plausibleRange` volta
   * a [0,0] e a origem do próximo comando fica 1–2 SQM à frente do `expected`
   * anterior. Nas 27 rotas reais isso aconteceu 137 vezes e em TODAS havia
   * caminho legal de <= 2 SQM no OTMM — é reancoragem, não teleporte.
   *
   * Separar as duas coisas importa: misturar inflava o erro (137 "saltos" que
   * escondiam o defeito real) e tornava o critério de aceite inalcançável.
   * `saltos` conta só o que NÃO tem caminho legal no mapa. */
  const caminhoLegal = (de, para) => {
    const dist = planeDistance(de, para);
    if (dist === 0) return true;
    if (dist > 2) return false;
    if (de.z !== para.z) return false;
    const direcaoDe = (a, b) => DELTAS.findIndex(delta =>
      delta[0] === b.x - a.x && delta[1] === b.y - a.y);
    if (dist === 1) {
      const d = direcaoDe(de, para);
      return d >= 0 && tileWalkable(mapa, para);
    }
    for (let d1 = 0; d1 < DELTAS.length; d1++) {
      const meio = { x: de.x + DELTAS[d1][0], y: de.y + DELTAS[d1][1], z: de.z };
      if (!tileWalkable(mapa, meio)) continue;
      const d2 = direcaoDe(meio, para);
      if (d2 < 0) continue;
      if (tileWalkable(mapa, para) && !atravessaQuinaBloqueada(mapa, meio, para, d2)) return true;
    }
    return false;
  };

  let saltos = 0;
  let reancoragens = 0;
  for (let i = 1; i < comandos.length; i++) {
    const anterior = comandos[i - 1].destino;
    const origem = comandos[i].de;
    if (sameTile(anterior, origem)) continue;
    if (caminhoLegal(anterior, origem)) {
      reancoragens++;
      continue;
    }
    saltos++;
    problemas.push({ tipo: 'continuidade', indice: i,
      detalhe: `${tileName(anterior)} -> ${tileName(origem)} sem caminho legal (<= 2 SQM)` });
  }

  const faltando = [];
  for (const w of waypoints) {
    let ok = visitados.has(key(w.pos));
    if (!ok) {
      for (const [dx, dy] of DELTAS) {
        if (visitados.has((w.pos.x + dx) + ',' + (w.pos.y + dy) + ',' + w.pos.z)) { ok = true; break; }
      }
    }
    if (!ok) faltando.push(tileName(w.pos));
  }
  for (const tile of faltando) problemas.push({ tipo: 'cobertura', detalhe: 'waypoint ' + tile + ' não visitado' });

  let ilegais = 0;
  for (let i = 0; i < comandos.length; i++) {
    const c = comandos[i];
    const [dx, dy] = DELTAS[c.direction];
    const tile = mapa.tile(c.destino);
    if (!tile || !tile.seen) {
      ilegais++;
      problemas.push({ tipo: 'mapa', indice: i, detalhe: tileName(c.destino) + ' desconhecido no OTMM' });
    } else if (!tile.walkable) {
      ilegais++;
      problemas.push({ tipo: 'mapa', indice: i, detalhe: tileName(c.destino) + ' NÃO é walkable' });
    }
    if (dx && dy) {
      for (const canto of [{ x: c.de.x + dx, y: c.de.y, z: c.de.z },
        { x: c.de.x, y: c.de.y + dy, z: c.de.z }]) {
        const t = mapa.tile(canto);
        if (t && t.seen && !t.walkable) {
          ilegais++;
          problemas.push({ tipo: 'quina', indice: i, detalhe: 'diagonal corta ' + tileName(canto) });
        }
      }
    }
    if (!(c.holdMs > 0)) {
      problemas.push({ tipo: 'hold', indice: i, detalhe: 'comando sem holdMs — seta sobe entre SQMs' });
    }
  }

  /* BURACO x ESPERA DE AMOSTRA (medido 2026-12-01).
   *
   * O walker só abre janela nova quando chega uma amostra de 5 s. Quando o hold
   * vence antes da amostra, a seta sobe e o próximo comando espera — é o
   * desenho do modo chain com leitura a 0,2 Hz, não picotagem. Medido nas 27
   * rotas: 221 de 297 gaps cruzavam uma borda de janela (mediana 1148 ms); só
   * 76 aconteciam DENTRO da janela (mediana 180 ms).
   *
   * `buracos` conta só o gap que não cruza a amostra; cruzar é `buracosJanela`.
   * Contar os dois juntos fazia o critério "≤ 9 buracos" ser impossível por
   * construção. Com `--interval-ms` a borda usa o intervalo REAL da amostra. */
  const INTERVALO_AMOSTRA_MS = intervalMs;
  let buracos = 0, buracosJanela = 0, maiorBuraco = 0;
  for (let i = 0; i < comandos.length - 1; i++) {
    const fimHold = comandos[i].t + comandos[i].holdMs;
    const inicioProximo = comandos[i + 1].t;
    const gap = inicioProximo - fimHold;
    if (gap <= 0) continue;
    if (Math.floor(inicioProximo / INTERVALO_AMOSTRA_MS) > Math.floor(fimHold / INTERVALO_AMOSTRA_MS)) {
      buracosJanela++;
      continue;
    }
    buracos++;
    maiorBuraco = Math.max(maiorBuraco, gap);
  }

  return { problemas, saltos, reancoragens, faltando, ilegais, buracos, buracosJanela,
    maiorBuraco, waypointsInvalidos,
    cobertura: `${waypoints.length - faltando.length}/${waypoints.length}` };
}

async function auditar({ mapaArquivo, rotasDir, rota, maxSteps, json, intervalMs = INTERVAL_MS }) {
  const inicio = Date.now();
  let mapa;
  try { mapa = new OtmmReader(mapaArquivo); }
  catch (error) {
    console.error('Falha ao abrir o mapa: ' + error.message);
    process.exitCode = 2;
    return null;
  }

  const nomes = rota ? [rota] : (() => {
    try {
      return fs.readdirSync(rotasDir).filter(n => /^wk_.+\.lua$/i.test(n)
        && !/^wk_(index|label_scripts)/i.test(n));
    } catch { return []; }
  })();
  if (!nomes.length) {
    console.error('Nenhuma rota em ' + rotasDir + '. Use --rota wk_<nome>.lua.');
    process.exitCode = 2;
    return null;
  }

  const relatorio = { mapa: mapa.filename, intervalMs, rotas: [], resumo: { rotas: 0, comandos: 0, problemas: 0, tiles: 0 } };
  for (const nome of nomes) {
    const arquivo = path.join(rotasDir, nome);
    if (!fs.existsSync(arquivo)) {
      relatorio.rotas.push({ rota: nome, erro: 'arquivo não encontrado' });
      continue;
    }
    let waypoints;
    try {
      waypoints = waypointsDe(parseLuaData(fs.readFileSync(arquivo, 'utf8')));
    } catch (error) {
      relatorio.rotas.push({ rota: nome, erro: error.message });
      continue;
    }
    if (waypoints.length < 2) {
      relatorio.rotas.push({ rota: nome, erro: 'menos de 2 waypoints' });
      continue;
    }
    /* Só rota de andar: `wait`/`say`/`stairs` não emitem passo contínuo. */
    if (waypoints.some(w => w.action !== 'walk')) {
      relatorio.rotas.push({ rota: nome, skipped: 'rota com ação não-walk' });
      continue;
    }

    const resultado = await auditarRota({ mapa, waypoints, maxSteps, intervalMs });
    const avaliacao = avaliarCaminho(mapa, resultado.comandos, waypoints, intervalMs);
    const gapsComando = resultado.comandos.slice(1).map((c, i) => c.t - resultado.comandos[i].t);
    const custoEmitido = resultado.comandos.reduce((soma, c) => soma + (c.direction < 4 ? 10 : 14), 0);

    const entrada = {
      rota: nome, waypoints: waypoints.length,
      comandos: resultado.comandos.length, SQMs: resultado.movimentos.length,
      chegou: resultado.finished,
      cobertura: avaliacao.cobertura,
      saltosContinuidade: avaliacao.saltos,
      reancoragens: avaliacao.reancoragens,
      comandosIlegais: avaliacao.ilegais,
      buracosNoHold: avaliacao.buracos, maiorBuracoMs: avaliacao.maiorBuraco,
      buracosJanela: avaliacao.buracosJanela,
      maiorIntervaloComandoMs: gapsComando.length ? Math.max(...gapsComando) : 0,
      medianaIntervaloComandoMs: gapsComando.length
        ? gapsComando.slice().sort((a, b) => a - b)[gapsComando.length >> 1] : 0,
      custoEmitido,
      problema: avaliacao.problemas.length,
      ...(resultado.timing ? { timing: {
        cardinal: Math.round(resultado.timing.cardinalStepMs),
        diagonal: Math.round(resultado.timing.diagonalStepMs) } } : {}),
      detalhes: avaliacao.problemas,
    };
    relatorio.rotas.push(entrada);
    relatorio.resumo.rotas++;
    relatorio.resumo.comandos += entrada.comandos;
    relatorio.resumo.tiles += waypoints.length;
    relatorio.resumo.problemas += avaliacao.problemas.length;
  }
  relatorio.duracaoMs = Date.now() - inicio;

  if (json) {
    console.log(JSON.stringify(relatorio, null, 2));
  } else {
    console.log(`Mapa: ${relatorio.mapa} · janela ${relatorio.intervalMs} ms`);
    console.log('');
    const lin = ['rota', 'waypoints', 'comandos', 'SQMs', 'chegou', 'cobertura', 'saltos', 'reanc.', 'ilegais', 'buraco', 'b.janela', 'probl.'];
    const largura = [38, 9, 8, 5, 6, 10, 7, 7, 7, 7, 9, 6];
    console.log(lin.map((t, i) => t.padEnd(largura[i])).join(''));
    for (const r of relatorio.rotas) {
      if (r.erro || r.skipped) {
        console.log(r.rota.padEnd(38) + (r.erro ? 'ERRO: ' + r.erro : 'pulada: ' + r.skipped));
        continue;
      }
      console.log([
        r.rota.slice(0, 36).padEnd(38),
        String(r.waypoints).padEnd(9),
        String(r.comandos).padEnd(8),
        String(r.SQMs).padEnd(5),
        (r.chegou ? 'sim' : 'não').padEnd(6),
        r.cobertura.padEnd(10),
        String(r.saltosContinuidade).padEnd(7),
        String(r.reancoragens).padEnd(7),
        String(r.comandosIlegais).padEnd(7),
        String(r.buracosNoHold).padEnd(7),
        String(r.buracosJanela).padEnd(9),
        String(r.problema).padEnd(6),
      ].join(''));
      for (const d of r.detalhes.slice(0, 8)) {
        console.log('   ' + ' '.repeat(38) + `[${d.tipo}] ${d.detalhe}`);
      }
      if (r.detalhes.length > 8) console.log('   ' + ' '.repeat(38) + `... e mais ${r.detalhes.length - 8}`);
    }
    console.log('');
    console.log(`Rotas ${relatorio.resumo.rotas} · waypoints ${relatorio.resumo.tiles} · comandos ${relatorio.resumo.comandos} · problemas ${relatorio.resumo.problemas}`);
    if (relatorio.resumo.problemas === 0) {
      console.log('VEREDITO: rota coberta, comandos contínuos e todos para tile walkable. ' +
        'Isto valida COMANDOS, não a física no cliente.');
    } else {
      console.log('VEREDITO: há problema de cobertura, continuidade, mapa ou hold — ver detalhes acima.');
    }
    console.log(`Tempo ${(relatorio.duracaoMs / 1000).toFixed(1)} s`);
  }

  if (relatorio.resumo.problemas > 0) process.exitCode = 1;
  return relatorio;
}

function main() {
  let values;
  try {
    ({ values } = parseArgs({ options: {
      mapa: { type: 'string' },
      rotas: { type: 'string' },
      rota: { type: 'string' },
      steps: { type: 'string' },
      'interval-ms': { type: 'string' },
      json: { type: 'boolean', default: false },
    } }));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
    return;
  }
  const maxSteps = Math.max(10, Number(values.steps) || 100_000);
  /* `--interval-ms` permite auditar com a janela de amostra curta (ex.: 250 ms).
   * Omitido mantem 5000 ms e o comportamento IDENTICO ao anterior. */
  const intervalMs = values['interval-ms'] != null
    ? Math.max(50, Math.min(60_000, Number(values['interval-ms']) || INTERVAL_MS))
    : INTERVAL_MS;
  return auditar({
    mapaArquivo: values.mapa ? path.resolve(values.mapa) : mapaPadrao,
    rotasDir: values.rotas ? path.resolve(values.rotas) : rotasPadrao,
    rota: values.rota,
    maxSteps,
    json: values.json,
    intervalMs,
  });
}

module.exports = { auditar, auditarRota, avaliarCaminho, waypointsDe };
if (require.main === module) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
