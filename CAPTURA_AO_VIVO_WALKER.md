# Captura ao vivo do Walker — 2 a 3 minutos

Objetivo: decidir a frente do walker **com dado do cliente real**, não com o
simulador. O `tools/walk-audit.cjs` usa cliente **ideal** (o mundo obedece exatamente
a projeção) — por isso ele não vê jitter de `ageMs`, buraco de tecla na virada de
5 s nem o tempo real por tile. Este roteiro captura esses sinais **sem tocar no
motor e sem mudar a taxa de leitura de 5000 ms**.

O log já existe e é gravado pela própria interface: `local-data/walker-live-monitor.jsonl`
(1 linha/s). O `tools/live-reconcile-log.cjs` só **lê** esse arquivo.

## Antes de começar

1. Feche qualquer captura anterior não relacionada (o log rotaciona por sessão,
   mantendo as 3 últimas).
2. Abra a interface com `ABRIR_RECONSTRUCAO.bat` (limpa `ELECTRON_RUN_AS_NODE`).
3. Confirme que a leitura está no perfil de produção:
   `--interval-ms 5000 --no-scan` (anti-ban). **Não baixe a taxa** — o objetivo é
   medir o comportamento exatamente nessa taxa.
4. Carregue uma rota real (`wk_*.lua` de `%LOCALAPPDATA%\OTPbot`) com pelo menos
   uma reta longa e uma curva em L.

## Captura (2–3 minutos)

1. Ligue o módulo **Walker** com a rota carregada.
2. Deixe rodar **2 a 3 minutos** (aprox. 24 a 36 amostras de 5 s). Não pause, não
   minimize, não mexa no jogo.
3. Se der, faça uma curva e uma reta longa dentro da janela.
4. Desligue o Walker.

Não é preciso abrir nenhuma ferramenta extra durante a captura: o monitor grava
sozinho.

## Leitura (offline, depois)

```powershell
node tools/live-reconcile-log.cjs
# ou um arquivo específico:
node tools/live-reconcile-log.cjs --file local-data/walker-live-monitor.jsonl
# saída crua:
node tools/live-reconcile-log.cjs --json
```

## Os quatro números e o que eles decidem

| campo | o que mede | decisão |
| :--- | :--- | :--- |
| **ageMs atrasado** | amostra que chega > 1200 ms depois do esperado | se alto: o gargalo é o **§2b** (hold encurtando e soltando a tecla antes do próximo despacho), não a reconciliação |
| **resets / diverged** | `plausibleRange` virou `[0,0]` e motivo `diverged` ao vivo | fecha se o desvio real no OTClient é só transiente ou tem padrão que o harness não simulou |
| **shortfall (proxy de buraco)** | passo despachado que a amostra seguinte não confirmou | se alto: há buraco físico na virada de janela. **Limite:** é proxy — o gap KEYUP→KEYDOWN exato vive no worker Python (`inputLog`) e não é exposto no log |
| **tempo por tile** | `cardinalStepMs` medido vs 400 ms projetados | se muito acima de 400 e crescendo: o auto-repeat (45 ms) está enfileirando ou o cliente está lento |

## Veredito esperado

- **ageMs baixo + resets ~0 + shortfall ~0 + tempo/tile ~400** → o walker está
  saudável no cliente; o resto é limite físico dos 5 s do anti-ban. Fecha a frente.
- **ageMs alto ou shortfall alto na virada de 5 s** → o próximo patch é o **§2b**
  (hold/tecla), não o `reconcileChain`.
- **resets/diverged frequentes com padrão** que o harness não reproduziu → aí sim
  o Item 1 (blend do `reconcileChain`) volta à mesa, agora com contra-exemplo real.

## Limites desta captura

- Não prova luring, combate, nem que o mapa do Shiba se comporta igual.
- O `shortfall` é proxy; o gap físico exato não está no log.
- Uma sessão de 2–3 min é amostra pequena: tire a conclusão do **padrão** repetido
  em várias janelas, não de um pico isolado.
