# Reconstrução Oficial

- Esta pasta é a única cópia de trabalho oficial. O nome anterior era RE_PKA.
- Trabalhe nesta árvore, não nas versões arquivadas.
- Consulte ../Extracted_Source para contratos originais. Preserve essa referência.
- Preserve ../Shiba_Bots_App: tools/build_app.cjs verifica o ASAR original.
- Preserve local-data, perfis, rotas, fixtures, dumps e evidências referenciadas.
- Use caminhos relativos à raiz do projeto; nomes com espaços e acentos são válidos.
- Não invente telemetria, autenticação nativa nem resultados de testes no jogo.
- Validação geral: node tools/validate.cjs. Testes de UI simulados não comprovam ações no jogo.
- VERIFICACAO_UI_REAL.md registra as limitações da última auditoria real.

---

## 🛡️ Diretrizes Multi-Agente (Coexistência sem Conflito)

Existem três frentes de trabalho ativas. Cada agente opera estritamente dentro
da sua fronteira.

### 1. Frente Bot Próprio (`botfinal/`)
- **Propósito**: motores próprios (walker, combat, healer, lure), árbitro de estado e runtime.
- **Motores**: `botfinal/engines/walker-engine.cjs` (com `pendingStep`/`_reconcile`),
  `combat-engine.cjs`, `healer-engine.cjs`, `dynamic-lure.cjs`.
- **Canal**: atua como **servidor** do Named Pipe `\\.\pipe\pka-runtime-2-<pid>`.
- **Regra**: NUNCA altere arquivos de `research/shiba_tap/` ou `tools/tap_*.cjs`.

### 2. Frente Interface / Clone do Shiba (`reconstruction/app/` e `reconstruction/engines/`)
- **Propósito**: interface principal do projeto, clone da UI do Shiba.
- **Motores próprios** em `reconstruction/engines/` — **diferentes** dos de `botfinal/`.
  Ver "Dois motores de walker" abaixo.
- **Canal**: `reconstruction/native-adapter.cjs` sobre `reconstruction/transport.cjs`.
  Alterna entre teclado e canal nativo por `PKA_CHANNEL_KEY_FILE`.
- **Regra**: preservar os seis tipos de waypoint (`walk`, `safespot`, `box`,
  `stairs`, `wait`, `say`), gravação de rotas e perfis `.lua`.

### 3. Frente Binários Nativos (`native/`)
- `native/pka_native.c`, `pka_native.dll`, `pka_host.exe` — DLL do bot próprio.
- `native/pka_tap.c`, `pka_tap.dll` — sniffer passivo do Shiba (frente 4).
- `tools/build_native.cjs` e `native/pka_inject.exe` são compartilhados e devem
  compilar bot e tap sem que um quebre o outro.

### 4. Frente Shiba Sniffer & Tap (`research/shiba_tap/`)
- **Propósito**: captura passiva e decodificação do protocolo oficial.
- **Regra**: NUNCA altere `botfinal/`, `reconstruction/` ou `native/pka_native.c`.

### 5. Ferramenta de referência (`tools/rota/`)
- Interface alternativa mantida como **referência de comportamento** — foi onde
  as correções de combo, lure e foco foram descobertas primeiro.
- Não é a interface principal. Não portar features novas para cá sem motivo.
- `tools/rota/diagnostico_app.cjs` continua útil para diagnosticar o Electron.

### 6. Regra de Execução no Processo do Jogo (`PokeAlliance_dx.exe`)
- **NÃO injete as duas DLLs juntas no mesmo processo**.
- Testando nosso bot → `pka_native.dll`. Espionando o Shiba → `pka_tap.dll`.

---

## ✅ Respostas validadas (não reverter sem nova medição)

Cada item abaixo foi medido ou provado por captura/teste. Ao mudar qualquer um,
atualize esta seção com a nova evidência.

### Protocolo — validado byte a byte contra captura

`reconstruction/protocol.cjs` é conferido contra vetores capturados do
fornecedor (`protocol_vectors.json`). Alterar formatos de comando quebra o
teste *"independent implementation matches every captured vector"*.

| comando | formato aceito | evidência |
| :--- | :--- | :--- |
| `potion` (12) | **número** 1..65535 (slot). Texto é rejeitado | vetores capturados |
| `revive` (13) | **sempre rejeitado** pelo protocolo | vetores 1273..1304 |
| `talk`/`combo` (6/7) | texto; `attackTargetId`/`expectedUuid` só em `talk` | protocol.cjs:121 |

Tentar abrir `potion`/`revive` para texto quebrou 52 vetores. Não repetir.

### Combo — o interpretador é `exe+0x67fbf0`, não o chat

O consumidor `TEXT_FN_RVA = 0x785050` é o **chat genérico**. Ele NÃO interpreta
comandos. Mandar `!autocombo` por ali apenas fala no chat — sintoma: "usa só a
primeira habilidade".

O interpretador real:

```
0x67fbf0  void interpretador(std::string *msg)     // só rcx
    +0x72  cmp r8, 10        ; EXIGE len == 10
    +0x76  jne sair          ; qualquer sufixo é descartado
    +0x7b  lea rdx, "!autocombo"
    +0x82  call strncmp
    +0x87  jne sair
```

Consequências:
- Mandar **exatamente** `"!autocombo"` (10 bytes), sem sequência.
- A sequência de skills vem da config do runtime (`combo.sequenceText`).
- Quem chama de verdade é `0x4439b4`, chamado pelo handler de chat.

### Attack — recusa silenciosa em `[rt+0x2548]`

`exe+0x784be0` compara a criatura recebida contra dois slots:

```
+0x81  mov rax,[rdi]            ; criatura pedida
+0x84  cmp rax,rdx              ; rdx = [rt+0x2528] = LocalPlayer
+0x87  je   sair
+0x96  cmp rax,[rbx+0x2548]     ; ALVO ATUAL DO JOGO
+0x9d  jne  ataca
```

Medido com 4 ataques a 1 tile: `rc == 4` = **recusado** (era o alvo atual);
`rc == 11/13` = atacou e o HP caiu. No mesmo teste o HP foi
`100 → 79 → 56 → 8 → 4`.

Portanto:
- `status 0` do ACK significa "comando entregue", **nunca** "acertou".
- Único critério de efeito é o HP do alvo cair.
- Consumidores devem tentar outro alvo quando não houver dano.

### Foco — `hotkey`/`potion` funcionam em segundo plano

`tap_key_with_mods` usa `PostMessageA`, que entrega sem foco. O gate
`require_foreground()` fazia `potion` e `revive` devolverem sempre `status 5`
com o jogo atrás — inutilizando o autoRevive do Shiba (`autoRevive.hotkey: "f"`).

Correto: postar primeiro; `PKA_EXECUTOR_MODE=background` continua sendo recusa
**explícita** para auditoria.

Medido de novo em 2026-11-20 com o jogo **minimizado** e outra janela em
primeiro plano: `PostMessageA` move o personagem (3 de 3 passos), `attack`
executa (handler rc=11) e `combo` entrega o texto (status 0). O gate de foco
para `walk` e para o fallback de chat foi removido — foco deixou de ser
pré-requisito. `PKA_EXECUTOR_MODE=background` continua recusando por desenho.

### Minimizar o jogo quebrava o envio — corrigido 2026-11-30

Sintoma relatado: "se eu minimizar o jogo o bot para; antes funcionava sem a
janela em foco".

Causa raiz: `tools/walker_input.py::find_window` filtrava por
`IsWindowVisible(hwnd)`, e `window_details` exigia `GetClientRect` > 0. Numa
janela **minimizada** o Win32 deixa `IsIconic = true`, `IsWindowVisible = false`
e o client rect em `0x0`. Resultado medido com o jogo minimizado: nem o
`find_window` nem o fallback `loose` achavam o cliente — todo `--direction`
falhava antes de postar. Não era regressão do gate de foco; era a **busca de
janela**.

Correção:
- `window_details` aceita `0x0` quando `IsIconic` é verdadeiro (mantém a
  checagem de dimensão quando a janela está restaurada).
- `find_window` ganha um terceiro passe que localiza a janela do PID pelo
  título (`pokealliance`) mesmo oculta/minimizada, ignorando janelas filhas.

Medido no cliente real com o jogo minimizado (PID 8052, build `d38da24c`):
**4 de 4 direções moveram** (`2969,2310 → 2970,2310` etc.), telemetria por
cadeia confirmando o passo. Testes: `tests/background_input_transport.test.cjs`.

### Guarda de direção anti-zigzag (2026-11-30)

Portada de `mCodex/nExBot` (`utils/path_strategy.lua::smoothDirection`), que
roda **dentro** do OTClient. O algoritmo é puro e porta direto:
`reconstruction/engines/direction-guard.cjs`.

Regra (adaptada ao nosso regime): ring das 3 últimas direções aceitas,
direção **oposta** rejeitada dentro de `1,5 × passo`, amortecimento após 3
trocas duras. Os limiares do nExBot (150/200 ms) valem para um passo de
`~180 ms`; no chain o passo é `stepIntervalMs` (400 ms no perfil default,
650–1100 no cliente lento), então 150 ms nunca disparava — medido: **0
rejeições em 333 comandos**. Escalado para `1,5 × pisoCadencia`, a guarda
passa a atuar.

**Limite importante:** no cenário ideal do `walk-audit` a guarda **não tem o
que corrigir** — 1 inversão de 180° em 320 comandos, porque o mundo obedece a
projeção. Ela atua no cliente real (mundo desacoplado, amostra a 0,2 Hz):
medido em simulação latente, **3 opostas rejeitadas, 28 trocas rápidas
detectadas**.

Reset por waypoint: uma volta em U (`ida e volta`) é rota legítima, não
oscilação. A guarda reseta quando `state.index` muda; sem isso ela segurava a
direção antiga e quebrava `rota de ida e volta` em `chain_locomotion`.

**Segurança:** a guarda nunca pode devolver direção que o mapa rejeita ou que
passe por tile ocupada — `stepChain` valida com `canStepKnown` e, se a direção
retida não serve, segue o plano. Teste: `tests/direction_guard.test.cjs`
(inclui o caso de mapa que remove a direção retida).

**Não medido no cliente:** se a guarda melhora a fluidez visual. O defeito
dominante medido no monitor (`confirmedAbs` congelado, `plausibleRange`
resetando a cada amostra, 0 passos de 1 SQM entre amostras) é de
**reconciliação**, não de direção — a guarda é higiene, não a cura.


### Perfect lure — os campos são de `target`, não de `hoenn`

`botfinal/engines/dynamic-lure.cjs` lia `config.luring` (topo), mas a config
real aninha em `target.luring`/`target.combo`. Resultado: `enabled: false`
sempre, e o lure nunca ligava.

| conceito | campo correto | valor real |
| :--- | :--- | :--- |
| min count | `target.monsters[].minCount` / `hoenn.minWildsToEngage` | 8 |
| range (raio do lure) | `target.combo.perfectingLureRange` | **3** |
| HP de emergência | `target.combo.perfectingLureHpPercent` | 30 |
| timeout | `hoenn.perfectLureTimeoutMs` | 10000 |

`hoenn.bestTileRange` (4) é raio para escolher a **melhor tile** — outro
conceito. Usá-lo no lure fazia esperar 4 tiles quando o configurado era 3.

### Telemetria — `runtimeReady` sozinho não basta

Dois falsos positivos medidos no mesmo cliente:

| estado | `runtimeReady` | `position` | quem detecta |
| :--- | :--- | :--- | :--- |
| no menu | `false` | válida (vtable-scan) | só o gate |
| em transição | **`true`** | `(0,0,0)` ou `(65535,65535,255)` | só a posição |

Regra: exigir **os dois**. Sentinelas `(0,0,0)` e `(65535,65535,255)` não são
coordenadas.

`refresh_creature_stats` atualiza `g_creatures[]`; deve espelhar em
`g_ownSummon` no mesmo laço — o Pokémon executa o golpe e ficava com até 8 s
de defasagem (medido 26 tiles de erro).

### Hook — thread dedicada e persistente

O hook `WH_CALLWNDPROC` na thread da sessão do pipe morria a cada conexão
(medido: 80 TIDs distintos, 72 reinstalações de órfão). Correção: thread
própria em `GetMessage`/`DispatchMessage`, encerrada por
`PostThreadMessageW(WM_QUIT)` no shutdown.

### Electron — `ELECTRON_RUN_AS_NODE` quebra a janela

Com essa variável o `electron.exe` roda como Node puro e morre com
*"Cannot find module 'electron'"*. É herdada de T3 Code / Codex / VS Code.

- Sempre abrir por `ABRIR_RECONSTRUCAO.bat` (limpa a variável).
- `node tools/diagnostico_app.cjs` diz qual é o bloqueio, sem abrir janela.
- `ABRIR_RECONSTRUCAO_LIMPAR.bat` limpa só o cache do Chromium.
- `0x80000003` (`STATUS_BREAKPOINT`) = `CHECK()` do Chromium na inicialização:
  perfil corrompido, GPU incompatível ou sessão sem desktop.

### Dual interface — preservar as duas

`reconstruction/app` é a interface principal. `tools/rota` é referência.
Não apagar nenhuma das duas; não duplicar features sem decisão explícita.

---

## ⚠️ Dois motores de walker (armadilha)

```
botfinal/engines/walker-engine.cjs        ~13 KB  → pendingStep + _reconcile
reconstruction/engines/walker-engine.cjs  ~25 KB  → o clone usa ESTE
```

`~6 KB` era o tamanho do motor do clone em outubro/2026; ele cresceu com
reconciliação por tick, piso de cadência, guarda de órbita, chegada tolerada
para `box`/`safespot` (`arrived-adjacent`, 2026-11-18) e **pathfinding A\***
sobre o mapa OTMM (`reconstruction/pathfinder.cjs`, ligado por
`EngineRuntime.mapProvider`). Sem mapa o passo volta a ser guloso e a guarda de
órbita mede distância em reta; com mapa, mede custo de caminho. Conferir o
arquivo, não o número lembrado.

`reconstruction/automation.cjs:4` importa `./engines/walker-engine.cjs`. Um
teste em `botfinal/tests` **não** prova nada sobre o clone. Validar sempre pelo
ponto de entrada do clone:

```
node tools/smoke_app.cjs
node tools/ui_audit.cjs
```

### Auditoria da rota no mapa real (`tools/walk-audit.cjs`)

Roda o Walker de produção (`EngineRuntime` + `chain-adapter`, `--interval-ms
5000`, `--no-scan`) sobre o mapa real
(`%APPDATA%\PokeAlliance\PokeAllianceV3\minimap854.otmm`) e as rotas reais
`%LOCALAPPDATA%\OTPbot\wk_*.lua`, conferindo **cada comando emitido**:

```
node tools/walk-audit.cjs                    # todas as rotas
node tools/walk-audit.cjs --rota wk_teste.lua
node tools/walk-audit.cjs --rota wk_xatu.lua --json
node tools/walk-audit.cjs --mapa outro.otmm --rotas C:\caminho
```

O cliente é **ideal** neste ensaio (o mundo anda exatamente o que o walker
projetou) — ele julga a DECISÃO, não a física. Critérios, todos verificados no
resultado:

| critério | o que significa |
| :--- | :--- |
| `cobertura` | todo waypoint `walk` visitado (tile ou vizinho de 1 SQM) |
| `saltos` | descontinuidade **sem caminho legal** de ≤ 2 SQM no OTMM. Critério de falha: **0** |
| `reancoragens` | gap de 1–2 SQM **com** caminho legal: o motor reancorou na posição observada. Informativo, não falha |
| `ilegais` | destino walkable no OTMM e diagonal não corta quina bloqueada |
| `buracos` | o próximo comando chega **depois** de o `holdMs` vencer, sem cruzar uma amostra de 5 s. Critério de falha |
| `buracosJanela` | a seta subiu porque a amostra de 5 s ainda não chegou. Desenho do modo chain, não falha |
| `waypoint` | ponto da ROTA cai em tile walkable conhecida |

**Régua corrigida em 2026-12-01** (antes de mexer no motor). As métricas antigas
somavam duas coisas diferentes e produziam número que não media defeito:

- `saltos` contava **toda** origem de comando diferente do destino anterior. Mas
  quando a amostra de 5 s não casa com um nó do corredor, o motor reconstrói o
  corredor a partir da posição **observada** (`plausibleRange` volta a `[0,0]`) e
  a origem fica 1–2 SQM à frente do `expected` anterior. Medido: **137 gaps, e
  em 137/137 havia caminho legal de ≤ 2 SQM no OTMM** — reancoragem correta, não
  teleporte. Só o que não tem caminho legal agora conta como `saltos`.
- `buracos` contava a espera pela próxima amostra. Medido: **221 de 297 gaps
  cruzavam uma borda de janela de 5 s** (mediana 1148 ms) e só **76 aconteciam
  dentro da janela** (mediana 180 ms). Só os 76 são `buracos`; os 221 são
  `buracosJanela`.

Baseline 2026-12-01 (27 rotas, 7649 comandos, `wk_magmar`/`wk_girafarig`/
`wk_ELECTABUZZ FIXED` já corrigidas — ver Pendência #4):

```
saltosIlegais=0 · reancoragens=137 · ilegais=0 · cobertura 27/27
buracos=76 (janela=221) · waypointsInvalidos=0 · problemas=0
```

Medido em 2026-11-28 com 27 rotas reais (1718 waypoints, 6453 comandos):
**0 saltos, 0 comandos ilegais, cobertura 100% em todas**. Achado real de
rota: waypoints sobre tile **não-walkable** do mapa prendem o motor em
`map-unconfirmed` (`wk_magmar` #35 `(416,1362)` flags 3 custava 10 s;
também `wk_girafarig` #0, `wk_manectric PRIMAL` ×6, `wk_ELECTABUZZ *`).
Isso é defeito da ROTA, não do walker.

**Pendência #4 fechada parcialmente em 2026-12-01:** os 3 waypoints com vizinho
walkable óbvio foram movidos **em `%LOCALAPPDATA%\OTPbot\` (fora do repo)**,
com backup `.bak` ao lado:

| rota | antes | depois |
| :--- | :--- | :--- |
| `wk_magmar` #35 | `(416,1362,7)` flags 3 | `(416,1361,7)` — 11650 ms → 280 ms |
| `wk_girafarig` #0 | `(661,4477,8)` flags 3 | `(661,4476,8)` — 0 buracos |
| `wk_ELECTABUZZ FIXED` #27 | `(3094,2201,6)` flags 7 | `(3094,2200,6)` |

Os **7 restantes** (`wk_ELECTABUZZ PRIMAL` #11 + 6 de `wk_manectric PRIMAL`)
ficaram **intocados por decisão**: estão em `flags 5`, que é área não explorada
no `minimap854.otmm`, não parede comprovada — e a extração automática não achou
vizinho walkable.

Buracos de hold em simulação: ~3,4% dos comandos (220/6453), mediana ~150 ms
e pior caso ~350 ms fora a virada de janela — o maior caso isolado foi
atraso de percurso em `map-unconfirmed`, não tap. **Não medido no cliente**:
a taxa de auto-repeat que o OTClient aceita e a fluidez visual.


## ✅ Resolvido — amostras atrasadas e fora de ordem

A guarda antiga comparava `telemetry.tick === state.lastMoveTick` (IGUALDADE) e
barrava só a amostra repetida. Medido em 2026-11-14 com o motor do clone:

| caso | antes | agora |
| :--- | :--- | :--- |
| amostra repetida (10,10,10) | 1 ✅ | 1 ✅ |
| amostra atrasada (10, 9, 9) | 2 ❌ | 1 ✅ |
| fora de ordem (10, 12, 11) | 3 ❌ | 1 ✅ |
| sem `tick` (undefined ×3) | 3 ❌ | 3 ✅ (por desenho, ver abaixo) |

A regra agora é de ORDEM, não de igualdade: só amostra com tick
**estritamente maior** que o do despacho confirma ou nega o passo
(`reconcile`, `reconstruction/engines/walker-engine.cjs`). Complementos, todos
cobertos por `tests/walker_sample_ordering.test.cjs`:

- queda de tick ≥ `TICK_RESET_MIN` (1000) = telemetria reiniciou: o pendente é
  descartado na hora em vez de a rota andar no ritmo do prazo;
- `playerId` divergente = entidade trocada (respawn/reconexão): aborta;
- aborto (andar, entidade, deslocamento) **despacha o passo recalculado no
  mesmo tick**, em vez de gastar um tick parado;
- sem `tick` não há ordem para comparar, e os dois chamadores reais já deduzem
  amostra repetida (`walker-input-runtime` descarta `generatedAt` igual;
  `automation` exige `tick`), então ali vale 1 passo por amostra com o
  travamento detectado por tentativas (`STUCK_LIMIT`/`STALL_LIMIT`).

Tudo acima é simulação. O intervalo entre passos e a fluidez no jogo com
telemetria real continuam sem medição — ver "Fronteiras de evidência".

### Walker chain auto-calibrado

O clone inicia o sampler de produção com `--interval-ms 5000 --no-scan`.
O Walker ajusta a duração cardinal e diagonal a partir do prefixo confirmado
pelas amostras. Progresso parcial ajusta o tempo. Um bloqueio temporário exige
imobilidade após tentativas com tempo para efetivar ou uma parada repetida
antes da mesma tile. O A* temporal usa o byte de velocidade do OTMM, com 10
como referência observada no mapa da rota local.

Os testes de replay com passos de 650 ms e diagonais de 1.100 ms verificam
o ajuste em até duas amostras e intervalos de envio de até 1.200 ms em percurso
contínuo. No replay dos dez pontos do perfil local com o OTMM instalado e
essas duas durações simuladas, o maior intervalo de envio foi de 1.100 ms.
O estado do runtime expõe as últimas oito janelas em `walker.trace`.
O transporte mantém um processo Python por sessão para as setas e usa
`execFile` se o worker ficar indisponível. A resposta do worker confirma a
postagem das teclas. A posição da próxima amostra confirma o movimento.

### Seta contínua entre SQMs — não soltar a tecla na troca (medido 2026-11-27)

Sintoma: o personagem hesitava ou dava micro-paradas entre SQMs em vez de
deslizar, mesmo com `continuousInput` ligado.

**Causa raiz (medida em simulação, motor anterior):** o `holdMs` só era
enviado quando a MESMA direção seguia por várias tiles. Bastava curva,
diagonal, desvio de criatura, `passosObservados` ou proximidade da borda da
janela de 5 s para cair no `send_tap` (`WM_KEYDOWN` + `sleep` + `WM_KEYUP`).
Num replay da rota real de 10 pontos, **41 de 58 comandos saíram sem hold** e
só 15 tiles foram percorridos em 30 s, com intervalos de **800 a 4800 ms**.
O `input-sink` ainda encurtava o hold para `0` na borda da janela
(`now + holdMs + 25 > holdUntil`), gerando outro tap.

**Regra nova:**
- `walker_input.py::HeldArrow` mantém as setas afundadas com auto-repeat de
  `WM_KEYDOWN` a cada `~45 ms` (flag `0x40000000`, como teclado físico) e
  suporta diagonal (duas setas). Numa troca de direção solta **só** a tecla que
  não continua. `hold_ms` aceita até `6500 ms`.
- `walker-engine.cjs::stepChain` emite hold sempre que a rota CONTINUA
  (`walk` no mesmo andar), inclusive diagonais. O teto é a tile onde a direção
  muda / a rota acaba / há obstáculo; reta longa estende até a virada de janela
  com `CHAIN_WINDOW_GRACE_MS` (900 ms). `CHAIN_HOLD_OVERLAP_MS` (400 ms) garante
  que o próximo comando chegue antes de a seta subir.
- Parada REAL (`box`/`safespot`/`stairs`/`wait`/`say`/fim de rota) usa o tempo
  de chegada **sem** sobrepaso, para não andar um SQM além. Combate/lure
  continuam chamando `releaseWalk()` antes da ação.
- `walker.keyRepeatMs` (0..200) ajusta o auto-repeat sem editar código.

**Medido depois (mesma simulação):** 0 comandos sem hold, 0 buracos entre
comandos, gaps entre movimentos fixos no tempo real do cliente (650 ms ou
1100 ms) em reta, curva em L, diagonal, rota real de 10 pontos em loop e
virada de janela de 5 s. Testes: `tests/chain_locomotion.test.cjs`
("caminhada contínua: ...").

**Não medido no cliente real:** a taxa de auto-repeat que o OTClient aceita
sem enfileirar (o padrão de 45 ms é a do teclado Windows, não uma medida do
jogo) e a fluidez visual. Validar ao vivo antes de afirmar equivalência ao
Shiba.
A latência do worker e a fluidez no jogo seguem sem medição direta.

### Retomada do cursor de rota no modo chain

Em replay de integração, uma observação em x=116 após uma reta com cinco
waypoints intermediários fazia o motor mandar oeste. O mesmo acontecia em
x=110 depois de uma amostra expirada, com o waypoint x=104 já atravessado.
Os dois cenários agora mandam leste. A expiração suspende o despacho e
preserva o histórico para confrontá-lo com a próxima posição da mesma sessão.
Uma terceira regressão cobre a curva em que o personagem alcança a transversal
do waypoint e avança dois tiles no sentido do próximo trecho. Testes em
`tests/chain_locomotion.test.cjs`. Estas observações são de replay.

---

## ✅ Fechado em 2026-11-16 — combate e lure

Quatro lacunas do combate foram fechadas, cada uma com teste que **discrimina**
(provado por mutação: reverter a correção faz o teste falhar).

| regra | onde | evidência |
| :--- | :--- | :--- |
| Revive timeout = `hoenn.pokeReadyTimeoutMs` (3000) | `rpm-combat-runtime.cjs:567` | evento `Revive sem confirmação em 3 s` × 4.431 |
| Best Tile com teto `bestTileMaxWaitMs` (2500) | `target-engine.cjs` `BEST_TILE_*` | evento `Best Tile: limite de ajuste atingido` × 20.706 |
| Pokémon ausente no combo → pausa e retoma o MESMO índice | `target-engine.cjs` | evento × 267.265 |
| Walker retoma no tick seguinte após a lure segurar | `automation.cjs` `notifySkipped()` | 568 transições `Dynamic↔Walker` |

### O diagnóstico do T4 estava errado — e a correção certa era outra

Eu propus criar um campo `holdMovement` para "deixar a lure rodar em paralelo
ao walker". **A política estava certa**: `holding` e `holding-front` devem
segurar o walker mesmo — o nome diz isso.

O bug real era a **retomada**: quando o `automation` segurava o walker, o passo
pendente sobrevivia e o primeiro tick seguinte devolvia
`hold: await-position-sample` por até 2,5 s. Correção: `walker.notifySkipped()`
no ponto em que o `automation` decide não rodar o walker — mesma solução que
`RPM skipWalker` já aplicava no caminho do combate.

Lição registrada: antes de inventar campo novo, verificar se o problema é
política (o quê fazer) ou ciclo de vida (o que sobrevive entre ticks).

---

## ✅ Medido em 2026-11-21 — leitura externa e antiban

Conta nova, um cliente, personagem parado; nada de scan quando o teste diz
"cadeia". Resultado (o ban aparece no título da janela, ~minutos depois):

| exposição | tempo | resultado |
| :--- | :--- | :--- |
| nada rodando | 15 min | safe |
| handle aberto, **0 leitura** | 10 min | safe |
| 4 bytes na base do módulo @ 0,2 Hz | 10 min | safe |
| cadeia + nome + pos + hp @ 0,2 Hz | 15 min | safe |
| 2 passos por `PostMessageW` + cadeia @ 0,2 Hz | 10 min | safe |
| runtime completo em `telemetry.mode:'chain'` (leitura 2 s + passo) | 12 s + 1 tile real | safe |
| posição a 300 ms (3,3 Hz) | 10 min | **ban** |
| varredura de toda a memória (105 MB) | minutos | **ban** |
| crawl de containers 1×/s | 3,5 min | **ban** |

Regra prática: **o gatilho é a varredura**, não o `ReadProcessMemory` em si.
Telemetria por cadeia de ponteiros em taxa baixa (≤ 0,5 Hz) sobrevive; qualquer
varredura de espaço de endereço tomba a conta.

Cadeia por build (o RVA muda a cada build — reescanear quando atualizar):

```
build 21/11 (sha 0ec61b0e...): rva 0x39F8E08 -> player direto (ponteiro em .data)
build 22/11 (sha 14cad596...): rva 0x3A03598 (+0x3A035A0 alias) -> player direto
layout: pos 0x20 | id 0x4C | name 0x70 | hp 0xB0 | canAttack 0xB4 | type 0x176
```

Descoberta do build 22/11: varredura SÓ de `.data`/`.rdata` (4 MB) no PID 28604,
validada por nome/pos/id e por passo real (`PostMessageW` moveu x 2970→2971).
O launcher do PokeAlliance reescreve `PokeAlliance_dx.exe` a cada abertura e
apaga backups; rollback para build antigo não é estável — o perfil por hash é
o caminho.

`name` em 0x70 é `std::string`: nomes ≤ 15 bytes ficam inline (SSO); maiores
guardam ponteiro em +0x0 e tamanho em +0x8. `pka_live_session._resolve_name_field`
trata os dois casos.

### Custo de leitura (build 23/11) — reduzir RPM, não só a taxa

Varredura de descoberta custa as seções inteiras (`.rdata` 8,2 MB + `.data`
23,7 MB). Fazer UMA vez por build e cachear:

- `tools/creature_chain_discover.py` grava `local-data/creature-chain.json`
  com `sha`, `rva` e `candidatos`. Na próxima execução com o mesmo sha ele
  reaproveita os candidatos e **não varre nada**; `--fresh` força.
  Há guarda de 30 min contra varredura repetida (`chain-scan-guard.json`).
- `tools/chain_sampler.py` lê **um bloco de 0x180 por entidade** (pos, id,
  name SSO/ponteiro, hp, canAttack, type) e o player no mesmo esquema:
  1 leitura por amostra em vez de ~6. Intervalo padrão 5 s.
- Cadeia de criaturas do build 23/11: `0x39FB498` (vector begin/end/cap).
  O vetor tem slots vazios/fantasmas; estabilidade entre amostras é o critério.
- HP de criatura em +0xB0 é **byte** (uint8 0..100); ler 4 bytes devolve lixo
  (ex.: 16711780). `healthPercent` só é publicado quando o byte ≤ 100.

O Shiba é **100% externo**: com o walker ativo o cliente mantém 98 módulos (todos
do jogo/sistema) e 73 threads todas dentro de módulos; nenhum PE ou thread
injetada. Os pipes `pka-*` só existem enquanto o Shiba roda, e o jogo **não**
conecta neles (servidor nosso no ar desde antes do login, zero `connect`).

---

## Fronteiras de evidência

Sustentado por captura ou medição:

- vocabulário do `kind 11` (`start`/`stop`/`monitor`/`togglePause`), com
  `hoenn` apenas em `stop`
- combo pelo interpretador `0x67fbf0` (len 10, literal exato)
- recusa de attack em `[rt+0x2548]` (`rc == 4`)
- fases e durações do Dynamic Lure (travel 3672 ms, arc 32 ms, stationary
  234 ms, wait 1406 ms) a partir de 6.616 frames de captura
- `potion` numérico / `revive` rejeitado no protocolo

**Não** sustentado por evidência (não afirmar como equivalente ao Shiba):

- distância mantida entre Pokémon e monstro — **e não há como obter por captura
  passiva**: o `kind5` do fornecedor esconde `type 1` de propósito. Confirmado
  em 2026-11-16 com ele caçando (`lure.count: 6/8`) e ainda assim 0 selvagens em
  554 frames. O payload está completo (publica 203 `tiles` e 271 `items` no
  mesmo frame) — ele simplesmente omite a criatura. Ver `RACIOCINIO.md` H3.
- box medida em tiles (só o count textual, ex. "8/9 monstros na área")
- movimento do Pokémon durante a lure
- fluidez de caminhada no jogo e tempo entre passos com telemetria real
- contorno de paredes / navegação por pathfinding
- parada física durante a lure — `analysis/lure-stop-rule/RELATORIO-VALIDACAO.md`
  registra ausência de vídeo sincronizado
- qualquer comportamento observado apenas em simulação
