# Auditoria funcional da interface principal, exceto Hoenn

**25 de novembro de 2026 · revisão `68d535d` · Electron 44.7.2**

**Resultado parcial.** Há falhas reproduzíveis em compartilhamento de configurações, importação de perfil Lua, início de captura e persistência de ajustes. Também houve uma exceção de interface ao excluir a última regra de alerta. O botão X encerrou o processo com uma sessão simulada online, embora a ajuda prometa esconder o menu.

A auditoria existente passou nos seus 12 critérios. A bateria complementar de 46 cenários teve 36 aprovados, oito falhos, um parcial e um indisponível. Dois cenários falhos exercitam a mesma perda do slot e da tecla da ball. Esses totais contam ensaios, e cada ensaio pode incluir vários controles. As provas de fechamento da janela, persistência de campos e configuração do som foram registradas à parte. [Evidências por cenário, campo e controle](./evidencias.json)

## Resultado por área

| Área | O que foi observado | Falhas e limites |
| --- | --- | --- |
| **Perfis** | Criar, selecionar, excluir, salvar automaticamente, recarregar o renderer e exportar/importar um JSON funcionaram. O valor alterado no arquivo importado apareceu no perfil ativo. | Em **Copiar configs**, gerar o texto exibiu `e.exportSharedProfile is not a function`. Em **Colar configs**, até um texto válido produzido pelo codificador da aplicação exibiu `e.inspectSharedProfile is not a function`. O preload também omite `importSharedProfile`. **Importar arquivo** anuncia tabela Lua, mas abre um seletor JSON e chama `JSON.parse`. A tabela de teste foi rejeitada. |
| **Scripts** | Criar com nome, intervalo e código, salvar, limpar o formulário, abrir uma entrada, atualizar e excluir funcionaram. | A própria tela informa que a execução Lua foi descontinuada. O fluxo verificado é a biblioteca de scripts. |
| **Targeting** | Adicionar monstros, priorizar, filtrar, editar alcance, excluir, alternar os três modos de combo e editar a máscara de habilidade funcionaram. A hotkey nativa persistiu. O motor selecionou um alvo simulado. | O validador descartou `target.humanize`. Abate, dano e conclusão de combo no jogo seguem sem medição nesta auditoria. |
| **Healer** | Limiar de HP, slot da skill, slot de reset, nomes e setas da pokébar alteraram o perfil. Na auditoria existente, o renderer iniciou a cura, o simulador registrou `m1` e a troca de volta ao Pokémon configurado foi observada. | O simulador não modela a recuperação de HP pela skill. Também não se mediu o consumo físico de um reset. |
| **Walker** | Criar rota nomeada, gravar posição, recarregar o arquivo `.lua`, adicionar os seis tipos de ponto, alterar ação, reordenar, excluir e limpar funcionaram. Os parâmetros de escada, espera e fala persistiram. Iniciar, pausa global, continuar e parar mudaram o estado do motor. Loop e ponto inicial mais próximo persistiram. | **Pegar daily** ficou disponível, mas o simulador recusou `guildDaily`. O adaptador chain examinado também não anuncia o comando. O validador omitiu cinco campos do esquema de Walker, listados abaixo. O deslocamento exercitado nesta rodada foi virtual. |
| **Minimapa** | Importar um OTMM de teste, mudar de andar, centralizar, atingir o zoom máximo, reduzir, expandir, recolher e restaurar o mapa padrão funcionaram. Um waypoint foi inserido no canvas e arrastado de (3322, 2265, 9) para (3325, 2265, 9). | O mapa de teste continha tiles conhecidos. O ensaio não mede navegação do personagem no cenário do jogo. |
| **Capture** | Cadastrar e editar o corpo, configurar as balls por ID e excluir a entrada funcionaram. Os modos contínuo, após combate e aleatório alteraram as flags esperadas. Intervalo e alcance persistiram. O popup de look mostrou o ID sintético 12345, copiou o número e fechou. | **Iniciar captura** tentou ativar `looting` e recebeu `Modulo sem motor implementado: looting`. Slot 2 e tecla F6 da ball desapareceram após recarregar o perfil. O Shift + clique dentro do jogo e a captura de um corpo real permanecem sem verificação. |
| **Alertas** | Criar e editar regra, iniciar e pausar o monitor funcionaram. O evento de HP chegou ao renderer com `hp.mp3`. Na prévia, o Chromium emitiu o evento `playing` para esse arquivo. | Excluir a última regra a removeu do perfil, mas gerou `Cannot read properties of undefined (reading 'type')`. No teste do monitor, tanto a regra silenciosa quanto a configurada para beep emitiram `hp.mp3`. O motor marca cinco tipos como sem suporte. A reprodução física no alto-falante, o foco e a notificação do sistema não foram confirmados. |
| **Tools** | Os quatro consumíveis salvaram hotkey e intervalo. O Windows confirmou o registro dos atalhos de menu e pausa. Os três modos de telemetria persistiram e os campos de sessão e cooldown chegaram ao perfil. | **Iniciar busca** de instância ficou desabilitado. O runtime principal só aceita os módulos `target`, `walker` e `healer`. O ensaio verificou a configuração dos consumíveis e dos modos de telemetria. Não houve consumo de item nem abertura de provider de jogo. |
| **Conexão e janela** | As oito setas moveram a posição simulada na direção correspondente. Focar, atacar e cancelar chegaram ao simulador. O painel mostrou a sessão 777 e HP 100%. O botão de desempenho minimizou a janela. No botão de encerrar, cancelar preservou a janela e confirmar encerrou o processo. | **Seguir** foi recusado pelo simulador. O adaptador chain também não declara `follow`, `focus` ou `guildDaily`. O X acionou `before-quit` e `will-quit` com o cliente simulado online. O movimento de janelas e o alvo no cliente real não foram medidos. |

## Configurações que se perdem

O esquema das sete abas declara **152 campos escalares**, contando subcampos de listas e objetos. Para cada campo, foi fornecido um valor de teste ao validador de perfis usado pelo app. **144 foram preservados e oito omitidos.** A lista inclui campos declarados no esquema que não aparecem como controles independentes no formulário atual.

| Grupo | Campos omitidos |
| --- | --- |
| Target | `target.humanize` |
| Walker | `walker.humanize`, `walker.timerEnabled`, `walker.timerMinutes`, `walker.guildDailyRenewEnabled`, `walker.guildDailyRenewLimit` |
| Capture | `looting.ballSlot`, `looting.ballKey` |

O caso da ball foi confirmado também pelo fluxo visual de salvar e recarregar. Os campos de telemetria e a hotkey nativa têm tratamento próprio no validador e sobreviveram. [Validação de perfis](../../reconstruction/settings.cjs)

## Evidência no código

- **Compartilhamento.** O diálogo chama três métodos que o preload não expõe, embora existam handlers no processo principal. [Diálogos](../../reconstruction/app/ui/config-sharing.js) · [API do renderer](../../reconstruction/renderer-api.cjs) · [Controller](../../reconstruction/controller.cjs)
- **Importação.** O importador geral de perfil restringe o diálogo a JSON e lê o conteúdo com `JSON.parse`. O seletor de rotas do Walker possui seu próprio carregador Lua, que passou no teste. [Importador do app](../../reconstruction/app/main.cjs) · [Armazenamento de rotas](../../reconstruction/route-store.cjs)
- **Capture e instância.** `EngineRuntime.setModules` rejeita identificadores ausentes em `MODULES`. A falha reproduzida é a partida pelo botão da aba Capture. A captura automática acoplada a outros fluxos tem outro ponto de entrada. [Runtime](../../reconstruction/engine-runtime.cjs) · [Tela Capture](../../reconstruction/app/ui/looting.js) · [Capacidades chain](../../reconstruction/telemetry/chain-adapter.cjs)
- **Alertas.** A exclusão chama a atualização da tela entre remover a regra e reconstruir o editor. O monitor seleciona o áudio a partir de uma tabela fixa por tipo. O motor declara sem suporte `player`, `gm_arrow`, `gm_message`, `camera_viewers` e `pokemon_capture`. O seletor tem 11 tipos de regra. A troca programática entre eles verificou o formulário, sem produzir esses 11 eventos. [Editor](../../reconstruction/app/ui/alerts.js) · [Monitor](../../reconstruction/monitor-runtime.cjs) · [Motor de alertas](../../reconstruction/engines/alerts-engine.cjs)
- **Fechamento.** A ajuda do botão promete esconder a janela pelo X. O listener de fechamento avisa o renderer, cujo callback de `onClosing` chama `api.quit()` após tentar salvar. [Texto da ajuda](../../reconstruction/app/ui/index.html) · [Callback do renderer](../../reconstruction/app/ui/app.js)

## Como foi verificado

Foi usada uma instância separada do Electron com os arquivos da revisão indicada, perfis e rotas descartáveis, IPC do aplicativo e cliente de simulação. O teste selecionou arquivos temporários nos diálogos, isolou a área de transferência e desativou a limpeza de leitores de outras sessões. Os botões foram acionados no renderer. Os efeitos foram verificados conforme o caso no perfil salvo, no disco, no estado do simulador ou nos eventos da janela. A aba Hoenn não foi aberta.

Além dos fluxos de interface, nove arquivos de teste cobriram contratos do renderer, Target, rotas, captura, alertas e Healer. No Node foram 83 aprovados e um pulado. Sob Electron os 84 passaram. O código de produção permaneceu sem edições nesta auditoria.
