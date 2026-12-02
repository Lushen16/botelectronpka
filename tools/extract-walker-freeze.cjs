#!/usr/bin/env node
'use strict';

/**
 * Extrai do log do monitor a janela em que o cursor do Walker congelou.
 *
 *   node tools/extract-walker-freeze.cjs
 *   node tools/extract-walker-freeze.cjs --file local-data/walker-live-monitor.jsonl
 *   node tools/extract-walker-freeze.cjs --max 5 --json
 *
 * POR QUE EXISTE
 * --------------
 * O `walker-live-monitor.jsonl` e' volumoso e cheio de linhas com
 * `walkerActive:false` (app abrindo, modulo desligado). O dado do travamento
 * fica em poucas linhas consecutivas onde `idx` para de mudar. Este script so'
 * LE o arquivo: nao toca no jogo, nao abre o cliente e nao importa o
 * `walker-engine.cjs`.
 *
 * O QUE ELE ENTREGA
 * -----------------
 * A sequencia mais longa de linhas ativas com o MESMO `idx`, mais a linha
 * imediatamente anterior (a transicao para o travamento). Imprime os campos
 * que o diagnostico precisa e avisa se `obs` veio nulo (nesse caso o problema
 * e' anterior a reconciliacao: a telemetria nao entregou posicao).
 *
 * NAO julga causa nem aponta correcao. A leitura do log e' o unico objetivo.
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

const CAMPOS = ['at', 'seq', 'obs', 'proj', 'idx', 'projIdx', 'confirmedAbs',
  'confirmedOcc', 'plausibleRange', 'cursorEvent', 'walk.reason', 'phase',
  'minimized', 'sinkError'];

function parseLinhas(texto) {
  return String(texto || '')
    .split(/\r?\n/)
    .filter(linha => linha.trim())
    .map((linha, ordem) => {
      try {
        return { ordem, ...JSON.parse(linha) };
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function camposDe(entry) {
  return {
    at: entry.at ?? null,
    seq: entry.seq ?? null,
    obs: entry.obs ?? null,
    proj: entry.proj ?? null,
    idx: Number.isInteger(entry.idx) ? entry.idx : null,
    projIdx: Number.isInteger(entry.projIdx) ? entry.projIdx : null,
    confirmedAbs: Number.isInteger(entry.confirmedAbs) ? entry.confirmedAbs : null,
    confirmedOcc: Number.isInteger(entry.confirmedOcc) ? entry.confirmedOcc : null,
    plausibleRange: Array.isArray(entry.plausibleRange) ? entry.plausibleRange : null,
    cursorEvent: entry.cursorEvent ?? null,
    'walk.reason': entry.walk?.reason ?? null,
    phase: entry.phase ?? null,
    /* Log legado (antes de 2026-12-01) nao publica estes campos: expoe null,
     * nunca inventa valor. `minimized` so' e' booleano quando a linha o trouxe
     * como booleano; qualquer outra coisa vira null. */
    minimized: typeof entry.minimized === 'boolean' ? entry.minimized : null,
    sinkError: entry.sinkError ?? null,
  };
}

/**
 * @param {string} texto conteudo cru do .jsonl
 * @param {{ max?: number, minRepeticoes?: number }} [opcoes]
 */
function extrairTravamento(texto, { max = 5, minRepeticoes = 3 } = {}) {
  const todas = parseLinhas(texto);
  const ativas = todas.filter(e => e.walkerActive === true);
  const comIdx = ativas.filter(e => Number.isInteger(e.idx));

  const sequencias = [];
  let atual = null;
  for (let i = 0; i < comIdx.length; i += 1) {
    const entry = comIdx[i];
    if (atual && entry.idx === atual.idx) {
      atual.fim = i;
      atual.linhas.push(entry);
    } else {
      atual = { idx: entry.idx, inicio: i, fim: i, linhas: [entry] };
      sequencias.push(atual);
    }
  }

  let melhor = null;
  for (const seq of sequencias) {
    if (!melhor || seq.linhas.length > melhor.linhas.length
        || (seq.linhas.length === melhor.linhas.length && seq.inicio > melhor.inicio)) {
      melhor = seq;
    }
  }

  /* Classificacao: separa congelamento REAL de janela MINIMIZADA (throttling
   * esperado do DirectX) e conta linhas com `sinkError`. Uma sequencia conta
   * como minimizada quando TODAS as suas linhas publicam `minimized: true`;
   * linha legada (campo ausente = null) nunca torna a sequencia minimizada. */
  const janelasValidas = sequencias.filter(seq => seq.linhas.length >= minRepeticoes);
  const classificacao = {
    congelamentosReais: janelasValidas.filter(seq => !seq.linhas.every(e => e.minimized === true)).length,
    janelasMinimizadas: janelasValidas.filter(seq => seq.linhas.every(e => e.minimized === true)).length,
    sinkErrorNaoNulo: ativas.filter(e => e.sinkError !== null && e.sinkError !== undefined).length,
  };

  const resumo = {
    totalLinhas: todas.length,
    linhasAtivas: ativas.length,
    linhasComIdx: comIdx.length,
    travamento: null,
    classificacao,
    motivo: null,
  };

  if (!comIdx.length) {
    resumo.motivo = ativas.length
      ? 'ha linhas ativas mas nenhuma com idx inteiro (idx null)'
      : 'nenhuma linha com walkerActive:true — o Walker nao estava ligado ou o log e de outra sessao';
    return { resumo, janela: [] };
  }
  if (melhor.linhas.length < minRepeticoes) {
    resumo.motivo = `nenhuma repeticao de idx com ${minRepeticoes}+ linhas consecutivas (maior sequencia: ${melhor.linhas.length})`;
    return { resumo, janela: [] };
  }

  const primeiraOrdem = melhor.linhas[0].ordem;
  const anterior = todas.filter(e => e.ordem < primeiraOrdem && e.walkerActive === true).at(-1) || null;

  const sequencia = anterior ? [anterior, ...melhor.linhas] : melhor.linhas;
  const janela = sequencia.slice(-max).map(camposDe);

  const obsNulo = janela.every(row => row.obs === null);
  const obsPreenchido = janela.some(row => row.obs !== null);

  resumo.travamento = {
    idx: melhor.idx,
    repeticoes: melhor.linhas.length,
    de: melhor.linhas[0].at ?? null,
    ate: melhor.linhas.at(-1).at ?? null,
    /* Travamento principal e' "minimizado" quando todas as linhas da sequencia
     * publicam minimized:true (throttling esperado, nao defeito de rota). */
    minimized: melhor.linhas.every(e => e.minimized === true),
    obsPreenchido,
    obsNulo,
    confirmedAbsDistintos: [...new Set(melhor.linhas.map(e => e.confirmedAbs).filter(v => v !== null))],
    cursorEvents: [...new Set(melhor.linhas.map(e => e.cursorEvent).filter(Boolean))],
    walkReasons: [...new Set(melhor.linhas.map(e => e.walk?.reason).filter(Boolean))],
  };
  if (obsNulo) {
    resumo.motivo = 'obs veio null nas linhas do travamento: a falha e anterior a reconciliacao (telemetria nao entregou posicao)';
  }
  return { resumo, janela };
}

function formatar({ resumo, janela }) {
  const out = [];
  out.push('=== resumo ===');
  out.push(`linhas no arquivo: ${resumo.totalLinhas}`);
  out.push(`linhas walkerActive:true: ${resumo.linhasAtivas}`);
  out.push(`linhas ativas com idx inteiro: ${resumo.linhasComIdx}`);
  if (resumo.classificacao) {
    const c = resumo.classificacao;
    out.push(`congelamentos reais (minimized != true): ${c.congelamentosReais}`);
    out.push(`janelas minimizadas (throttling esperado): ${c.janelasMinimizadas}`);
    out.push(`linhas com sinkError != null: ${c.sinkErrorNaoNulo}`);
  }
  if (resumo.travamento) {
    const t = resumo.travamento;
    out.push(`travamento: idx=${t.idx} repetido em ${t.repeticoes} linhas`
      + (t.minimized ? ' (janela MINIMIZADA — throttling, nao defeito de rota)' : ''));
    out.push(`periodo: ${t.de} -> ${t.ate}`);
    out.push(`obs preenchido: ${t.obsPreenchido ? 'sim' : 'NAO (null)'}`);
    out.push(`confirmedAbs distintos: [${t.confirmedAbsDistintos.join(', ')}]`);
    out.push(`cursorEvent: [${t.cursorEvents.join(', ')}]`);
    out.push(`walk.reason: [${t.walkReasons.join(', ')}]`);
  }
  if (resumo.motivo) out.push(`motivo: ${resumo.motivo}`);
  out.push('');
  out.push('=== janela (campos do diagnostico) ===');
  if (!janela.length) {
    out.push('(vazia)');
    return out.join('\n');
  }
  const largura = {};
  for (const campo of CAMPOS) {
    largura[campo] = Math.max(campo.length, ...janela.map(row => String(formatarValor(row[campo])).length));
  }
  out.push(CAMPOS.map(c => c.padEnd(largura[c])).join(' | '));
  out.push(CAMPOS.map(c => '-'.repeat(largura[c])).join('-+-'));
  for (const row of janela) {
    out.push(CAMPOS.map(c => String(formatarValor(row[c])).padEnd(largura[c])).join(' | '));
  }
  out.push('');
  out.push('=== jsonl cru (para colar) ===');
  for (const row of janela) out.push(JSON.stringify(row));
  return out.join('\n');
}

function formatarValor(valor) {
  if (valor === null || valor === undefined) return 'null';
  if (typeof valor === 'object') return JSON.stringify(valor);
  return valor;
}

function arquivoMaisRecente(dir = path.join(ROOT, 'local-data')) {
  let nomes;
  try {
    nomes = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const candidatos = nomes
    .filter(nome => /^walker-live-monitor.*\.jsonl$/u.test(nome))
    .map(nome => ({ nome, mtime: fs.statSync(path.join(dir, nome)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  return candidatos.length ? path.join(dir, candidatos[0].nome) : null;
}

function main(argv = process.argv.slice(2)) {
  const arg = (flag, fallback = null) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : fallback;
  };
  const json = argv.includes('--json');
  const max = Math.max(3, Number(arg('--max', 5)) || 5);
  const arquivo = arg('--file') || arquivoMaisRecente();
  if (!arquivo) {
    console.error('nenhum walker-live-monitor*.jsonl em local-data/');
    return 2;
  }
  if (!fs.existsSync(arquivo)) {
    console.error('arquivo nao encontrado: ' + arquivo);
    return 2;
  }
  const texto = fs.readFileSync(arquivo, 'utf8');
  const resultado = extrairTravamento(texto, { max });
  if (json) {
    console.log(JSON.stringify({ arquivo, ...resultado }, null, 2));
  } else {
    console.log(`arquivo: ${arquivo}`);
    console.log(formatar(resultado));
  }
  return resultado.janela.length ? 0 : 1;
}

module.exports = { extrairTravamento, formatar, camposDe, parseLinhas, arquivoMaisRecente, CAMPOS };

if (require.main === module) process.exitCode = main();
