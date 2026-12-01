# Revisão do Walker — pendências e estado em 2026-12-01

**Commit da revisão:** [`8f5db9d`](https://github.com/Lushen16/botreconstruct/commit/8f5db9d0eabf8b7cc5c750ace6fb415d74eb9b9e)
**Repositório:** https://github.com/Lushen16/botreconstruct
**Branch:** `main`
**Números base:** `node 1232/1240 (8 skip)`, `electron 1240/1240`, `smoke 0`, `audit 0`

Pergunta central para quem for revisar: **o walker avança o cursor de rota de forma correta e contínua no cliente real?** A resposta medida hoje é **não em todos os casos** — há uma correção de cursor que se recusa a avançar e trava a rota. Detalhe na seção "Bug conhecido nº 1".

---

## 1. O que o Walker é hoje (mapa do código)

| Arquivo | Linhas | Papel |
| --- | ---: | --- |
| `reconstruction/engines/walker-engine.cjs` | 2102 | Motor principal: planejamento, chain, reconciliação, calibração |
| `reconstruction/engines/direction-guard.cjs` | ~120 | Guarda anti-zigzag (porte do `smoothDirection`) |
| `reconstruction/pathfinder.cjs` | 331 | A* com custo temporal sobre o OTMM |
| `reconstruction/engine-runtime.cjs` | 857 | Orquestra frame, telemetria, despacho do walker |
| `reconstruction/telemetry/chain-adapter.cjs` | — | Leitura por cadeia de ponteiros (≤ 0,5 Hz) |
| `reconstruction/telemetry/input-sink.cjs` | — | Worker de teclado (setas) e hold contínuo |

Total de `reconstruction/` em código: **14.421 linhas**. Testes: **15.669 linhas** em 17 arquivos de walker.

### Estado das peças do motor

- Planejamento: corredor (`buildCorridor`) monta até 64 nós a partir da posição atual, com `completedAbs` por nó; A* só entra quando o corredor não tem rota.
- Execução: `stepChain` despacha em lotes, com hold contínuo (seta afundada entre SQMs) e auto-repeat de ~45 ms.
- Reconciliação: `reconcileChain` compara a amostra de posição com os nós do corredor e move o cursor `absCursor`.
- Calibração: `calibrarCorredor` ajusta tempo cardinal/diagonal por EMA, separando "andou menos que o projetado" (velocidade) de obstáculo.
- Guarda de direção: rejeita oposta dentro de `1,5 × passoBase`, com amortecimento.

### Pendências conhecidas — verificadas

| # | Pendência | Onde | Referência |
| --- | --- | --- | --- |
| 1 | **Cursor trava** na reconciliação quando a amostra está adiantada e a rota faz quina | `walker-engine.cjs:1160-1192` | [L1160](https://github.com/Lushen16/botreconstruct/blob/8f5db9d0eabf8b7cc5c750ace6fb415d74eb9b9e/reconstruction/engines/walker-engine.cjs#L1160) |
| 2 | `PROD_MIN_INTERVAL_MS` fixo em 5000 no `limitedChain`: baixar intervalo **desliga** o chain | `engine-runtime.cjs:653` | [L653](https://github.com/Lushen16/botreconstruct/blob/8f5db9d0eabf8b7cc5c750ace6fb415d74eb9b9e/reconstruction/engine-runtime.cjs#L653) |
| 3 | `publicIndexFromAbs`/`syncAbsCursor` desacoplados do progresso real de nós | `walker-engine.cjs:284-310` | [L284](https://github.com/Lushen16/botreconstruct/blob/8f5db9d0eabf8b7cc5c750ace6fb415d74eb9b9e/reconstruction/engines/walker-engine.cjs#L284) |
| 4 | Waypoints de rota sobre tile não-walkable (defeito da ROTA, não do motor) | `%LOCALAPPDATA%\OTPbot\wk_*.lua` | — |
| 5 | Fluidez visual e tempo entre passos no cliente real | — | não medido |
| 6 | Sem métrica de auto-repeat aceita pelo OTClient | `tools/walker_input.py` | não medido |

---

## 2. Bug conhecido nº 1 — o que impede a rota de andar

**Sintoma (medido no cliente, `local-data/walker-live-monitor.jsonl`, 20:30–20:32):**
`idx` preso em 10, `confirmedAbs` preso em 22 durante 423 eventos, `plausibleRange` resetando para `[0,0]` 41 vezes (mediana 4,6 s), **0 passos de 1 SQM** entre 96 amostras.

**Causa raiz (reproduzida em simulação e confirmada por instrumentação):**

Em `reconcileChain`, o cursor só avança se `commonAbs > absCursor`:

```js
if (commonAbs > absCursor) {
  syncAbsCursor(commonAbs);
} else {
  cursorEvent = 'stay';
}
```

Mas antes disso, quando a amostra está **adiantada em relação ao waypoint** e a rota faz quina, este bloco **reduz o cursor**:

```js
if (checkWp?.action === 'walk' && !sameTile(prevAnchor, checkWp.pos)
    && dotVec(prevAnchor, checkWp.pos, sample.position) < 0
    && planeDistance(sample.position, checkWp.pos) > 1) {
  commonAbs = absCursor;   // <-- nunca deixa avançar
}
```

A condição quer dizer: "o corpo está atrás da transversal do waypoint, então não confirme". Só que `dotVec(prevAnchor, checkWp.pos, sample.position) < 0` com `prevAnchor` sendo o waypoint **anterior** é satisfeito com muita facilidade em quina — inclusive quando o corpo está claramente do outro lado.

Resultado reproduzido (mesmo padrão do monitor real):

```
DECIDE commonAbs=2 absCursor=2 minOcc=7 exact=0
BRANCH-1 reduz para absCursor checkWp={x:1964,y:2300,z:6}
        sample={x:1966,y:2302,z:6} prevAnchor={x:1967,y:2305,z:6}
... repete em todas as janelas ...
```

`conf: 7` (o walker **vê** o corpo 7 nós à frente) mas `idx` fica em 2. O motor sabe onde está e se recusa a avançar.

**Por que é grave:** é o defeito dominante. Não é zigzag (a guarda de direção já cobre isso). É o cursor que nunca sai do lugar → a rota inteira para.

**Como reproduzir offline:**

```powershell
# simulador com mundo físico (anda 1 SQM a cada 300 ms, respeita o mapa),
# amostra a cada 5 s
node <script de reprodução>.cjs
# esperado hoje: abs/idx congelados, motivo "diverged"
```

**Correção sugerida (não implementada):**
- o `dotVec < 0` precisa usar o **próprio `checkWp`** como âncora e não o waypoint anterior, ou aceitar avanço quando `planeDistance(sample, checkWp) > 1` **e** `dotVec(nextWp - checkWp, sample - checkWp) > 0` (já passou a transversal indo na direção do próximo);
- alternativa mais limpa: quando `exactCands.length === 0` e `conf` aponta muitos nós à frente, **preferir avançar** (o corpo é a verdade) e registrar `cursorEvent: 'recovered'` para auditoria.

O bloco de "avança se cruzou a transversal" (L1171–1190) já existe e faz o certo — o problema é que o bloco redutor de L1157–1170 roda **antes** e desfaz o avanço.

---

## 3. Bug conhecido nº 2 — intervalo de telemetria e o chain

`engine-runtime.cjs:653`:

```js
const limitedChain = this.mapProvider && telemetry.mode === 'chain'
  && telemetry.intervalMs >= PROD_MIN_INTERVAL_MS   // 5000
  && Number.isInteger(telemetry.seq);
```

`chain-provider.cjs` define `MIN_INTERVAL_MS = 2000` e `PROD_MIN_INTERVAL_MS = 5000`, mas o runtime **ignora o mínimo** e usa 5000 fixo. Efeito medido: com `intervalMs = 2000` ou `1000`, o chain **desliga** e o walker cai para 1 comando sem hold, contra 12 comandos com hold a 5000.

Isso é uma tensão de design: a regra antiban exige **≤ 0,5 Hz de leitura** (5000 ms), mas a locomoção precisa de feedback mais rápido. O código resolveu "não ler mais rápido" desligando o chain — o que piora o walker. Vale discutir uma arquitetura em que a **leitura** fique em 5 s e o **despacho/hold** seja alimentado por projeção entre amostras (o corredor já suporta isso: `openChainWindow` recebe `PROD_MIN_INTERVAL_MS - ageMs`).

---

## 4. Defeitos de ROTA (não do motor)

A auditoria `tools/walk-audit.cjs` roda o Walker real sobre o mapa real (`minimap854.otmm`) e as rotas `wk_*.lua`:

```
node tools/walk-audit.cjs                    # todas as rotas
node tools/walk-audit.cjs --rota wk_xatu.lua
node tools/walk-audit.cjs --rota wk_xatu.lua --json
```

**Resultado medido (27 rotas, 1718 waypoints, 5578 comandos):** 0 saltos, 0 comandos ilegais, cobertura 100%. 9 buracos de hold (0,16%).

**Achados de rota** (waypoint sobre tile não-walkable do mapa — prende o motor):
- `wk_magmar` #35 `(416,1362,7)` flags 3 → mover para `(416,1361,7)` (causa 11,6 s em `map-unconfirmed`);
- `wk_girafarig` #0 `(661,4477,8)` flags 3 → `(661,4476,8)`;
- também `wk_manectric PRIMAL` ×6 e `wk_ELECTABUZZ FIXED`/`PRIMAL`.

Isso é dado, não código — arrumar as rotas melhora a fluidez sem tocar no motor.

---

## 5. Qualidade / manutenibilidade

- **`walker-engine.cjs` com 2102 linhas e 99,8 KB** é o maior risco de manutenção. Funções mais longas: `stepChain` (287), `reconcileChain` (243), `step` (240), `calibrarCorredor` (196), `buildCorridor` (180). São cinco funções que concentram 1146 linhas — candidatas naturais a extração para módulos (`corridor.cjs`, `reconciliation.cjs`, `chain-executor.cjs`).
- **Sem tipos.** Tudo `cjs` puro com objetos soltos; um `// @ts-check` + JSDoc nos pontos de fronteira (`node.completedAbs`, `sample.position`, `chainWindow`) pegaria o bug nº 1 em revisão.
- **Cobertura de testes é alta** (56 testes de chain, 16 de ordenação de amostra, 18 de pathfinder), mas **nenhum teste cobre "amostra adiantada em quina"** — o caso que trava. Falta o teste de regressão que reproduz o monitor real.
- **Nenhum TODO/FIXME** no código do walker (bom sinal). A dívida está nos comentários longos explicando compensações.

---

## 6. O que NÃO está provado (fronteiras de evidência)

Estas coisas **não** devem ser afirmadas como equivalentes ao Shiba:

- distância mantida entre Pokémon e monstro (o `kind5` do fornecedor esconde `type 1` de propósito);
- box medida em tiles;
- movimento do Pokémon durante a lure;
- **fluidez de caminhada e tempo entre passos no cliente real** — tudo acima é simulação;
- contorno de paredes/pathfinding no cliente real;
- taxa de auto-repeat (45 ms) que o OTClient aceita sem enfileirar.

---

## 7. Perguntas específicas para revisão externa

1. A correção do cursor (bug nº 1) deveria **preferir o corpo** (amostra) sobre a rota, ou manter a rota como verdade e reposicionar o personagem? Qual o comportamento esperado de um cavebot de OTClient nesse caso?
2. Faz sentido desacoplar **leitura** (5 s, antiban) de **despacho** (projeção + hold) como o motor já parece preparado para fazer?
3. O `buildCorridor` com 64 nós e `completedAbs` por nó é o modelo certo, ou um modelo de "aresta de rota + progresso contínuo" seria mais robusto para reconciliação?
4. Como outros cavebots de OTClient (ex.: `mCodex/nExBot`, `BenDol/otclient-candybot`) tratam "posição do servidor não bate com a projeção local"?
5. Vale extrair `walker-engine.cjs` em módulos antes de mais correções, ou estabilizar comportamento primeiro?

---

## 8. Comandos para reproduzir / validar

```powershell
node tools/validate.cjs                        # suíte completa (verde hoje)
node tools/smoke_app.cjs                       # entrada do clone
node tools/ui_audit.cjs                        # auditoria da UI
node tools/walk-audit.cjs --json               # walker sobre rota × mapa real
node --test tests/chain_locomotion.test.cjs    # locomoção chain (56 testes)
node --test tests/direction_guard.test.cjs     # guarda anti-zigzag (10 testes)
node --test tests/walker_sample_ordering.test.cjs
```

**Regra antiban inegociável:** `PKA Tools.exe` sempre com `--interval-ms 5000 --no-scan`; nunca varredura de memória completa; leitura acima de ~0,5 Hz tomba a conta (3,3 Hz = ban medido).
