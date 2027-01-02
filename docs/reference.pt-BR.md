# Referência do DBaser

[English](reference.md) · Comandos, configurações e atalhos de teclado. Esta página é **gerada** a partir do `package.json` por `npm run docs`; não edite à mão. O resto está no [guia do usuário](user-guide.pt-BR.md) e no [README](../README.pt-BR.md).

## Comandos

Todos estão na Paleta de Comandos, na categoria **DBaser**; vários também aparecem na árvore de conexões e nos menus do editor.

| Comando | ID |
|---|---|
| Nova conexão | `dbaser.addConnection` |
| Nova pasta | `dbaser.newFolder` |
| Nova conexão aqui | `dbaser.addConnectionHere` |
| Renomear pasta | `dbaser.renameFolder` |
| Excluir pasta | `dbaser.deleteFolder` |
| Mover para pasta… | `dbaser.moveToFolder` |
| Mover para cima | `dbaser.moveUp` |
| Mover para baixo | `dbaser.moveDown` |
| Atualizar | `dbaser.refresh` |
| Atualizar conexão | `dbaser.refreshConnection` |
| Editar conexão | `dbaser.editConnection` |
| Copiar string de conexão | `dbaser.copyConnectionString` |
| Descobrir conexões (arquivos .env) | `dbaser.discoverConnections` |
| Remover conexão | `dbaser.removeConnection` |
| Conectar | `dbaser.connect` |
| Desconectar | `dbaser.disconnect` |
| Nova consulta SQL | `dbaser.newQuery` |
| Escolher conexão deste editor | `dbaser.selectConnection` |
| Executar consulta | `dbaser.runQuery` |
| Explicar plano de execução | `dbaser.explainQuery` |
| Explicar com ANALYZE (executa a consulta) | `dbaser.explainAnalyze` |
| Cancelar consulta | `dbaser.cancelQuery` |
| Abrir dados | `dbaser.openTable` |
| Prévia no painel | `dbaser.previewTable` |
| Ver definição | `dbaser.showDefinition` |
| Copiar nome | `dbaser.copyName` |
| Exportar resultado | `dbaser.exportResults` |
| Histórico de consultas | `dbaser.showHistory` |
| Esquecer servidores SSH confiáveis | `dbaser.forgetSshHosts` |
| Selecionar para comparar dados | `dbaser.compareSelect` |
| Comparar dados com a selecionada | `dbaser.compareWith` |
| Limpar a tabela escolhida para comparar | `dbaser.compareClear` |
| Novo notebook | `dbaser.newNotebook` |
| Renomear nó do notebook | `dbaser.notebook.renameNode` |
| Escolher o nó da célula do notebook | `dbaser.notebook.pickNode` |
| Escolher onde a célula do notebook roda | `dbaser.notebook.setCellConnection` |
| Selecionar interpretador Python | `dbaser.notebook.selectPython` |
| Reiniciar o Python do notebook | `dbaser.notebook.restartPython` |
| Adicionar célula de gravação (tabela ou arquivo) | `dbaser.notebook.addWriteCell` |
| Novo painel… | `dbaser.dashboard.new` |
| Adicionar a célula a um painel… | `dbaser.dashboard.addCell` |
| Exportar painel para HTML… | `dbaser.dashboard.export` |
| Abrir painel como texto | `dbaser.dashboard.openAsText` |
| Atualizar objetos do pipeline | `dbaser.pipelineObjects.refresh` |
| Apagar tabelas sem célula | `dbaser.pipelineObjects.dropOrphans` |
| Abrir | `dbaser.pipelineObjects.open` |
| Renomear | `dbaser.pipelineObjects.rename` |
| Apagar | `dbaser.pipelineObjects.delete` |
| Ir até a célula | `dbaser.pipelineObjects.goToCell` |
| Copiar nome | `dbaser.pipelineObjects.copyName` |
| Mostrar o grafo do pipeline do notebook | `dbaser.notebook.showPipeline` |
| Abrir com o DBaser | `dbaser.openFile` |
| Escolher planilha… | `dbaser.chooseSheet` |
| Diagrama ER | `dbaser.openDiagram` |
| Fazer dump do banco… | `dbaser.dump` |
| Apagar histórico de consultas | `dbaser.clearHistory` |
| Servidor MCP… | `dbaser.mcp.menu` |
| Ligar o servidor MCP | `dbaser.mcp.turnOn` |
| Desligar o servidor MCP | `dbaser.mcp.turnOff` |
| Escolher conexões do MCP | `dbaser.mcp.chooseConnections` |
| Ligar o modo automático (roda sem perguntar) | `dbaser.mcp.autoOn` |
| Desligar o modo automático (perguntar antes de escrever) | `dbaser.mcp.autoOff` |
| Copiar o endereço do servidor MCP | `dbaser.mcp.copyAddress` |
| Conectar o Claude Code ao servidor MCP | `dbaser.mcp.setupClaudeCode` |
| Conectar o Codex ao servidor MCP | `dbaser.mcp.setupCodex` |
| Gerar novo token do MCP | `dbaser.mcp.rotateToken` |
| Mostrar log do MCP | `dbaser.mcp.showLog` |

## Configurações

Em **Configurações → Extensões → DBaser**, ou no `settings.json`.

| Configuração | Padrão | O que faz |
|---|---|---|
| `dbaser.connections` | `[]` | As suas conexões, como a visão do DBaser as mostra (é ela que grava esta lista; dá para editar aqui também). Só valem as configurações do usuário, nunca as de um workspace. As senhas **não** ficam aqui: `secretStorage` só diz o nome das que estão no cofre de segredos do VS Code, que não sai do computador. Com o Settings Sync as conexões chegam aos seus outros computadores, e cada um pede a senha na primeira vez. Para deixá-las fora da sincronização, ponha `dbaser.connections` em `settingsSync.ignoredSettings`. |
| `dbaser.connectionFolders` | `[]` | As pastas da árvore de conexões. Só valem as configurações do usuário. |
| `dbaser.maxRows` | `200` | Limite de linhas trazidas por consulta (o resto é descartado e o resultado marcado como cortado, "200+"). 0 = todas as linhas, até dbaser.allRowsLimit. O botão "Limite" da grade muda este valor e repete a consulta. |
| `dbaser.previewRows` | `200` | Linhas por página na aba de dados e na prévia de tabelas. 0 = todas as linhas numa página só, até dbaser.allRowsLimit. O botão "Por página" da aba muda este valor. |
| `dbaser.allRowsLimit` | `100000000` | Teto de linhas quando se escolhe "Todas as linhas" (consulta ou aba de dados): todas ficam na memória do VS Code e da grade, então uma tabela enorme não pode vir inteira sem querer. |
| `dbaser.notebookRows` | `200` | Linhas nas cópias em texto e em HTML da saída de uma célula de notebook (a grade interativa mostra todas as linhas lidas, até o limite dbaser.maxRows). |
| `dbaser.notebookPageSize` | `10` | Linhas por página na grade de resultado das saídas de notebook (0 = sem páginas, com rolagem). As páginas correm sobre as linhas já lidas (o botão Limite diz quantas); ordenar e buscar valem para todas. Também muda pelo botão de tamanho da página na grade. |
| `dbaser.pipeline.maxRows` | `1000000` | Notebooks como pipeline: o máximo de linhas que um nó guarda para as outras células (consulta numa conexão que outra célula usa, dbaser.sql() no Python, tabela lida pelo Python sem pyarrow). Um resultado cortado é avisado na saída da célula. |
| `dbaser.pipeline.showStandaloneNodes` | `true` | Grafo do pipeline: desenhar também as células que não usam nenhuma outra e que nenhuma outra usa (DDL, consultas avulsas). Também liga e desliga pela caixa "Nós avulsos" do grafo. |
| `dbaser.python.path` | `""` | Interpretador Python das células Python dos notebooks. O botão Selecionar interpretador Python do notebook a preenche. Vazio: o escolhido na extensão Python, depois py/python (Windows) ou python3/python do PATH. Com pandas instalado, as tabelas chegam como DataFrame; com pyarrow também, trafegam em Parquet (mais rápido, tipos exatos). |
| `dbaser.ddl.triggers` | `true` | DDL do diagrama ER: inclui os triggers das tabelas (no PostgreSQL, também as funções que eles chamam). |
| `dbaser.ddl.permissions` | `true` | DDL do diagrama ER: inclui dono, GRANT/DENY e políticas de segurança por linha, numa seção no fim que dá para remover (o script para se o usuário/papel não existir no destino). |
| `dbaser.erdMaxTables` | `300` | Máximo de tabelas no diagrama ER (ficam as mais ligadas por relações; o resto é cortado com um aviso). |
| `dbaser.compareMaxRows` | `200000` | Máximo de linhas lidas de cada lado ao comparar dados de duas tabelas (as duas são carregadas na memória). |
| `dbaser.exportMaxRows` | `1000000` | Máximo de linhas ao exportar "todas as linhas" de uma tabela (o resto é descartado e o aviso aparece). |
| `dbaser.csv.delimiter` | `","` | Separador de campos ao exportar CSV. Valores: `,` vírgula · `;` ponto e vírgula (o Excel em português abre direto) · `\t` tabulação. |
| `dbaser.csv.bom` | `true` | Marca o CSV exportado como UTF-8 (BOM), para o Excel mostrar os acentos certos. Desligue se outro programa não aceitar a marca. |
| `dbaser.dashboard.refreshOnOpen` | `true` | Executa as consultas de um painel quando ele é aberto. Desligado, ele abre vazio e espera o botão Atualizar. |
| `dbaser.dashboard.allowWithoutAsking` | `false` | Executa sem perguntar as células dos painéis que precisam de permissão (Python, arquivos deste computador, endereços da internet, funções que podem gravar). Vale para todo painel que você abrir, inclusive os que vierem de outras pessoas: ligue só se confiar em todos eles. Comandos que gravam num banco ou num arquivo continuam sem executar em painéis. |
| `dbaser.map.streets` | `false` | Permite um fundo de ruas nos mapas dos notebooks e painéis. As imagens vêm do servidor em `dbaser.map.tileServer`, que vê a área que você está olhando e o seu endereço de rede, e nunca os seus dados. Enquanto isto está desligado, os mapas usam só os contornos que vêm com o DBaser e nada é pedido à internet. |
| `dbaser.map.tileServer` | `"https://tile.openstreetmap.org/{z}/{x}/{y}.png"` | Endereço do servidor das imagens de ruas, com `{z}`, `{x}` e `{y}`. O padrão é o servidor público do OpenStreetMap, feito para uso leve: para uso intenso, informe um servidor próprio ou contratado. |
| `dbaser.map.tileAttribution` | `"© OpenStreetMap contributors"` | Crédito mostrado nos mapas com fundo de ruas. Os servidores de mapas exigem: mude junto com `dbaser.map.tileServer`. |
| `dbaser.keepUnsavedQueries` | `true` | Guarda uma cópia das consultas sem nome (ainda não salvas num arquivo) e as recupera depois de recarregar a janela ou reabrir o VS Code, mesmo onde o VS Code não guarda arquivos não salvos (a janela de desenvolvimento de extensão, ou com files.hotExit desligado). A cópia some quando a aba é fechada ou a consulta é salva. |
| `dbaser.autocomplete.enabled` | `true` | Autocomplete em arquivos SQL, nas células de notebook e nos editores do MongoDB e do Redis (ao digitar e com `Ctrl+Espaço`): nomes do banco, funções, palavras-chave e tipos, com a documentação de cada um. Nas células Python: o que as outras células importaram e definiram. |
| `dbaser.parameterInfo.enabled` | `true` | Parameter Info em arquivos SQL e nas células de notebook (ao digitar `(` ou `,` e com `Ctrl+Shift+Espaço`): a assinatura da função em volta do cursor, com o parâmetro atual destacado. |
| `dbaser.format.enabled` | `true` | Formatador de SQL para arquivos SQL e células de notebook: **Formatar Documento** (`Shift+Alt+F`), **Formatar Seleção** e, com `editor.formatOnSave` ligado, ao salvar. Só muda espaços, quebras de linha e a caixa das palavras-chave; o recuo é o do editor. |
| `dbaser.format.keywordCase` | `"upper"` | Como o formatador escreve palavras-chave e tipos de dados (`SELECT`, `VARCHAR`). Os nomes de tabelas, colunas e apelidos ficam como você escreveu. Valores: `upper` Maiúsculas · `lower` Minúsculas · `preserve` Como foi escrito. |
| `dbaser.format.functionCase` | `"preserve"` | Como o formatador escreve os nomes das funções do banco (`COUNT`, `COALESCE`). Valores: `upper` Maiúsculas · `lower` Minúsculas · `preserve` Como foi escrito. |
| `dbaser.format.lineWidth` | `80` | A largura que o formatador tenta manter: o que cabe nela fica em uma linha; o que não cabe é quebrado em um item por linha. |
| `dbaser.historyLimit` | `500` | Quantas consultas o histórico guarda (as mais antigas são descartadas). |
| `dbaser.mcp.enabled` | `false` | Liga o servidor MCP do DBaser (só em 127.0.0.1, com token), para agentes de IA como o Claude Code, o Codex e o Copilot usarem as conexões que você liberar em "DBaser: Escolher conexões do MCP". Leituras rodam na hora; o que pode escrever espera a sua aprovação, menos onde você ligar o modo automático. |
| `dbaser.mcp.port` | `47317` | Porta do servidor MCP (em 127.0.0.1). Depois de mudar, conecte de novo o Claude Code e o Codex ("DBaser: Servidor MCP…"); o Copilot se ajusta sozinho. |
| `dbaser.mcp.maxRows` | `500` | Máximo de linhas que o servidor MCP devolve por comando a um agente de IA (o agente pode pedir menos). |

## Atalhos de teclado

O atalho do editor é uma associação de teclas do VS Code que você pode mudar; os atalhos da grade e do diagrama vivem dentro das páginas deles.

**Editores de consulta**

| Teclas | O que faz |
|---|---|
| Ctrl+Enter (Cmd+Enter) | Executa a seleção, ou o comando sob o cursor. Numa célula de notebook executa a célula, e a grade abre embaixo dela |

**Grade — edição**

| Teclas | O que faz |
|---|---|
| Duplo clique · Enter · F2 · só digitar | Edita a célula selecionada (o duplo clique põe o cursor onde você clicou) |
| Enter / Tab · Esc | Confirma · cancela a edição |
| Shift+Enter | Quebra de linha dentro de um valor em edição |
| Delete | Põe NULL na célula (ou em todo o intervalo selecionado) |
| Ctrl+S | Salva as alterações pendentes (aba de dados e resultados editáveis) |

**Grade — selecionar, copiar e buscar**

| Teclas | O que faz |
|---|---|
| Shift+clique · Shift+setas · Ctrl+A | Estende a seleção · seleciona tudo |
| Ctrl+C | Copia a seleção como texto separado por tabulação (cola numa planilha) |
| Ctrl+F | Busca nas células carregadas (Enter / Shift+Enter: próxima / anterior, Esc: fecha) |
| Alt+Enter | Abre o painel de valor (a linha inteira; a célula selecionada completa, JSON formatado) |
| Clique no cabeçalho · Shift+clique | Ordena · acrescenta uma coluna à ordenação |

**Grade — chaves estrangeiras**

| Teclas | O que faz |
|---|---|
| Alt+F12 | Espia o registro para o qual a chave estrangeira aponta |
| Ctrl+clique no ícone | Abre a tabela referenciada, filtrada nesse registro, numa aba |
| Esc | Fecha o painel de registro mais interno |

**Diagrama ER**

| Teclas | O que faz |
|---|---|
| Roda do mouse · arrastar o fundo | Zoom · mover |
| Clique · Ctrl/Shift+clique · Esc | Destaca o que está ligado · acrescenta à seleção · limpa |
| Duplo clique numa tabela | Abre a aba de dados dela |
| F | Foca na vizinhança da seleção |

## Tipos de arquivo

| Extensão | O que é |
|---|---|
| `.dbnb` | Notebook do DBaser: células SQL (ou JavaScript do Mongo / comandos Redis) e células Markdown. Guarda o código e a configuração dos gráficos, não as saídas |
| `.redis` | Comandos Redis: uma linha = um comando (id da linguagem `dbaser-redis`) |
