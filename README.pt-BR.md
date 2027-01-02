<p align="center">
  <img src="media/icon.png" alt="DBaser" width="96" height="96">
</p>

<h1 align="center">DBaser</h1>

<p align="center">
  <b>Bancos de dados, pipelines e painéis, dentro do VS Code.</b><br>
  Consulte e edite os seus bancos, combine dados de várias fontes com SQL e Python e transforme os resultados em painéis.<br>
  Funciona com PostgreSQL, MySQL, SQL Server, SQLite, DuckDB, Redis, MongoDB, Databricks e arquivos.
</p>

<p align="center">
  <img alt="VS Code 1.143+" src="https://img.shields.io/badge/VS%20Code-1.143%2B-007ACC?logo=visualstudiocode&logoColor=white">
  <img alt="Idiomas da interface: inglês e português" src="https://img.shields.io/badge/UI-English%20%C2%B7%20pt--BR-5c6bc0">
  <img alt="Licença MIT" src="https://img.shields.io/badge/licen%C3%A7a-MIT-2e7d32">
  <img alt="Sem telemetria" src="https://img.shields.io/badge/sem-telemetria-607d8b">
</p>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="docs/user-guide.pt-BR.md">Guia do usuário</a> ·
  <a href="docs/reference.pt-BR.md">Comandos e configurações</a> ·
  <a href="docs/development.pt-BR.md">Desenvolvimento</a>
</p>

## O que é o DBaser

O DBaser é um ambiente de dados que mora dentro do VS Code. Ele acompanha o dado do banco até o relatório, em três partes que trabalham juntas:

- **Cliente de banco de dados**, para operar os seus bancos. Uma árvore de conexões, editores de consulta que conhecem o seu schema, uma grade de resultados que você pode **editar no lugar**, diagrama ER, dump em SQL e comparação de dados.
- **Pipelines de dados**, para preparar dados de várias fontes. Num notebook, cada célula lê de um banco ou de um arquivo, ou usa o resultado de outras células, em SQL ou em Python. Um grafo mostra o caminho inteiro, e o resultado vai para uma tabela ou um arquivo.
- **Painéis**, para explorar, acompanhar e apresentar. Gráficos, tabelas dinâmicas e mapas dos seus notebooks numa tela só, com filtros e atualização automática, e um arquivo HTML para enviar a qualquer pessoa.

Cada parte também funciona sozinha: se você só precisa de um cliente de banco, use só ele.

O que esperar de todas elas:

- **Feito para o jeito que você já trabalha.** Tudo roda no seu computador, dentro do VS Code, sem app externo e sem instalar `pg_dump`, `mysqldump` ou `redis-cli`. O DBaser fala com cada banco pelo protocolo de rede dele. Só as células Python precisam de algo mais: um Python seu.
- **Cuidadoso com os seus dados.** As edições entram numa única transação (tudo ou nada), as linhas são identificadas pela chave primária e uma gravação que não atinge exatamente uma linha é desfeita. Senhas e strings de conexão vão para o cofre de segredos do VS Code, nunca para arquivos de configuração.
- **IA por MCP.** Um servidor MCP, desligado por padrão, abre as conexões que você escolher para o agente que você já usa, como o Claude Code, o Codex ou o GitHub Copilot.
- **Sem telemetria.** O DBaser só se conecta aos bancos que você configurou, e a um servidor de mapas se você ligar o fundo de ruas dos mapas.

## Destaques

**Cliente de banco de dados**

- **Um cliente, muitas fontes.** PostgreSQL, MySQL / MariaDB, SQL Server, SQLite, DuckDB, Redis, MongoDB, Databricks e arquivos CSV, Excel, Parquet e JSON (por um DuckDB embutido: dá para cruzar arquivos com SQL comum). **Abrir com o DBaser**, no Explorer, mostra um arquivo de dados na grade, sem criar conexão, e leva um arquivo SQLite ou DuckDB à conexão dele (criada na primeira vez).
- **Uma árvore que diz o que está onde.** Pastas por tipo de objeto (tabelas, views, funções, tipos, triggers…) com contagens, tamanhos e linhas estimadas, um ponto verde e a versão do servidor quando conectado, e conectar/desconectar com um clique.
- **Editores de consulta por linguagem.** SQL, um shell no estilo `mongosh` para o MongoDB e comandos no estilo `redis-cli` para o Redis; `Ctrl+Enter` executa o comando sob o cursor; o autocomplete lê o seu schema ao vivo; o `EXPLAIN` abre o plano ao lado; o histórico e as consultas sem nome sobrevivem a uma reinicialização.
- **Uma grade de resultados que não atrapalha.** Virtualizada (dezenas de milhares de linhas não pesam), colunas redimensionáveis e reordenáveis, ordenação, busca com `Ctrl+F`, painel de valor para texto longo e JSON, somas exatas na seleção, copiar em 12 formatos e exportar para CSV, Excel, Parquet, JSON, Markdown, HTML, XML e SQL.
- **Edite o dado onde você o vê.** Numa aba de tabela (inclusive documentos do MongoDB e chaves do Redis) e direto num resultado de consulta quando é uma leitura simples de uma tabela com a chave primária. Espie a linha para a qual uma chave estrangeira aponta sem sair da grade.
- **Diagrama ER.** Layout automático, hover que acende as duas pontas de uma relação, foco na vizinhança e exportação para Mermaid, DDL completo, SVG ou PNG.
- **Leve os dados de um lado para o outro.** Dump e restauração em SQL sem ferramentas externas, e comparação de dados entre bancos que gera um script para igualar um lado ao outro.
- **Conecte do seu jeito.** Cole uma string de conexão, descubra conexões nos arquivos `.env`, passe por um túnel SSH.

**Pipelines de dados**

- **Notebooks.** Arquivos `.dbnb` com células SQL: o resultado abre como a mesma grade interativa logo abaixo da célula, editável, com cronômetro e botão Cancelar para consultas longas. Transforme um resultado em **gráfico**, **tabela dinâmica** ou **mapa** e alterne entre ele e a tabela.
- **Pipelines.** Num notebook, uma célula pode usar o resultado de outra, em SQL ou em Python (pandas). Leia de vários bancos e arquivos, junte tudo com SQL, grave o resultado numa tabela ou num arquivo e acompanhe o caminho num grafo.

**Painéis**

- **Tudo numa tela só.** Gráficos, tabelas e textos dos seus notebooks, com filtros alimentados por consultas e atualização automática, num arquivo que dá para versionar.
- **Um arquivo para compartilhar.** Exporte um painel para HTML: ele abre em qualquer navegador, sem internet, com os gráficos ainda interativos.

**Em todas elas**

- **Agentes de IA nos seus termos.** Um servidor MCP opcional deixa o Claude Code, o Codex e o Copilot explorarem e consultarem as conexões que você liberar; leitura roda, e o que pode escrever mostra o comando e espera a sua aprovação, a não ser que você ligue o modo automático naquela conexão.
- **Interface em inglês e em português (pt-BR)**, seguindo o idioma de exibição do VS Code.

## Capturas de tela

**Edite os dados de uma tabela no lugar** — duplo clique numa célula, inclua e exclua linhas, salve tudo numa transação:

![Editando os dados de uma tabela: mudar uma célula, inserir uma linha e salvar](assets/dbaser_crud_on_grid_demo.gif)

**Notebooks** — a grade abre logo abaixo da célula que você executou; comandos que não devolvem tabela mostram a mensagem e o comando executado:

![Um notebook: uma célula SQL com a grade interativa embaixo, e um UPDATE com a mensagem de resultado e o comando executado](assets/dbaser_notebook_grid.pt-BR.png)

**Gráficos** — transforme o resultado de uma célula em gráfico, tabela dinâmica ou mapa, e volte para a tabela quando quiser:

![Resultados de células de notebook como gráfico de barras, tabela dinâmica com valores destacados e mapa de cidades](assets/dbaser_charts_demo.gif)

**Pipelines** — execute um notebook e acompanhe pelo grafo; depois de uma mudança, execute de novo só as células que dependem dela:

![Executando um notebook com o grafo do pipeline aberto e, depois de mudar um filtro, atualizando só as células que dependem dele](assets/dbaser_pipeline_demo.gif)

**Painéis** — os gráficos de um notebook numa tela só, com filtros:

![Escolhendo um vendedor no filtro de um painel, e os gráficos se atualizando](assets/dbaser_dashboard_demo.gif)

Os notebooks e o painel destes três estão na pasta [`demos`](demos/README.md) (em inglês): clone o repositório e abra no VS Code para experimentar.

**Diagrama ER** — layout automático, painel de detalhes com índices e foco na vizinhança:

![O diagrama ER de um schema PostgreSQL com o painel de detalhes aberto](assets/dbaser_erd_demo.gif)

## Bancos suportados

|                                            | Navegar e consultar | Aba de dados (edita) | Edita resultado de consulta | Diagrama ER | Dump  | Comparar dados | EXPLAIN  | Túnel SSH |
| ------------------------------------------ | :-----------------: | :------------------: | :-------------------------: | :---------: | :---: | :------------: | :------: | :-------: |
| **PostgreSQL**                             |          ✔          |          ✔           |              ✔              |      ✔      |   ✔   |       ✔        |    ✔     |     ✔     |
| **MySQL** / MariaDB¹                       |          ✔          |          ✔           |              ✔              |      ✔      |   ✔   |       ✔        |    ✔     |     ✔     |
| **SQL Server**                             |          ✔          |          ✔           |              ✔              |      ✔      |   ✔   |       ✔        | estimado |     ✔     |
| **SQLite**                                 |          ✔          |          ✔           |              ✔              |      ✔      |   ✔   |       ✔        | estimado |     —     |
| **DuckDB**                                 |          ✔          |          ✔           |              ✔              |      ✔      |   ✔   |       ✔        |    ✔     |     —     |
| **CSV, Excel, Parquet, JSON** (via DuckDB) |          ✔          |      só leitura      |              —              |      —      |   —   |       ✔        |    ✔     |     —     |
| **Redis**                                  |          ✔          |          ✔           |              —              |      —      |   —   |       —        |    —     |     ✔     |
| **MongoDB**                                |          ✔          |          ✔           |              —              |      —      |   —   |       —        |    —     |     ✔     |
| **Databricks**²                            |          ✔          |          —           |              —              |      —      |   —   |       —        | estimado |     —     |

¹ O MariaDB usa o mesmo protocolo e deve funcionar, mas não foi testado. ² Conexão por token confirmada num workspace de verdade; os dois modos OAuth (login pelo navegador e máquina-a-máquina) só foram testados contra um SDK de mentira.

PostgreSQL, MySQL, SQL Server, Redis e MongoDB são testados contra servidores de verdade (Docker); SQLite, DuckDB e os formatos de arquivo são testados em processo.

## Instalação

**Pelo Marketplace:** abra a visão de Extensões no VS Code (`Ctrl+Shift+X`), procure por **DBaser** e instale. É preciso o VS Code 1.143 ou mais novo.

**Pelo Open VSX:** no VSCodium e em outros editores baseados no VS Code que usam esse registro, procure por **DBaser** na visão de Extensões do mesmo jeito, ou abra [a página dele no Open VSX](https://open-vsx.org/extension/vitor-malmsteen/dbaser). O editor precisa ser baseado no VS Code 1.143 ou mais novo.

> Os pacotes são feitos para **Windows x64** e **Linux x64** (glibc; o DuckDB traz um binário nativo por plataforma). O macOS virá quando tiver sido testado.

**Por um arquivo `.vsix`:** `Extensões: Instalar do VSIX…` na Paleta de Comandos, ou `code --install-extension dbaser-win32-x64-<versão>.vsix` (no Linux, `dbaser-linux-x64-<versão>.vsix`).

**Pelo código** (para mexer nele; precisa também do Node.js 20+):

```bash
npm install
npm run build
```

Abra a pasta no VS Code e aperte **F5**: uma segunda janela abre com o DBaser carregado. [Desenvolvimento](docs/development.pt-BR.md) também cobre o [empacotamento](docs/development.pt-BR.md#empacotar-como-vsix) e a [publicação](docs/development.pt-BR.md#publicar-no-marketplace).

## Começando

1. **Adicione uma conexão.** Abra a visão **DBaser** na barra de atividades e clique em **+**. Escolha o tipo de banco, ou cole uma string de conexão (`postgresql://usuario:senha@host/banco`, `mongodb+srv://…`, `redis://…`) e aperte Enter. **Testar** confere sem salvar nada. O DBaser também acha conexões nos arquivos `.env` do projeto (**Descobrir conexões**).
2. **Explore.** Expanda a conexão para ver schemas, tabelas, views, funções e mais. O botão da tabela abre **Abrir dados**: uma aba editável com filtro, ordem e páginas. Clique com o botão direito num schema para **Diagrama ER** ou **Fazer dump do banco…**.
3. **Consulte.** Use o botão de nova consulta na conexão, escreva um SQL e aperte **Ctrl+Enter** (executa a seleção, ou o comando sob o cursor). Os resultados aparecem no painel **DBaser**. Se a consulta lê uma tabela e inclui a chave primária dela, você pode editar as células ali mesmo.
4. **Notebook.** Use o botão **Novo notebook** da conexão, escreva uma consulta numa célula e execute: a grade abre embaixo da célula. **Criar gráfico**, na barra do resultado, desenha um gráfico.
5. **Pipeline e painel.** Numa célula que roda no **Local** (escolha na barra de status da célula), use o nome de outra célula como tabela para continuar a partir do resultado dela. A aba **Pipeline** mostra o grafo. **Adicionar a célula a um painel…**, na barra da célula, leva o gráfico ou a tabela dela para um painel.

## Funcionalidades

Descrições curtas; o [guia do usuário](docs/user-guide.pt-BR.md) tem o detalhe de cada uma.

### Conectar

- Um **formulário numa aba do editor** (ele não fecha quando você troca de janela, então dá para copiar valores longos de outro lugar), com campos que só aparecem quando valem (SSH, chave ou senha, SSL).
- **Cole uma string de conexão** de qualquer tipo, **copie de volta** (com ou sem a senha) e **descubra conexões** nos arquivos `.env` (URLs, `DB_*`, `POSTGRES_*`, `PG*`, variáveis do Laravel e do Docker).
- **Túnel SSH** com chave, senha ou agente SSH, com a chave do servidor confirmada no primeiro uso.
- As conexões ficam nas **configurações do usuário**, e o Settings Sync as leva aos seus outros computadores. Senhas, tokens e URIs do Mongo ficam no **cofre de segredos** do VS Code: um computador novo as pede na primeira vez.
- Veja [Criar e editar conexões](docs/user-guide.pt-BR.md#criar-e-editar-conexões) e [Túnel SSH](docs/user-guide.pt-BR.md#túnel-ssh).

### Explorar

- Pastas por tipo de objeto com **contagens, tamanhos e estimativa de linhas**, schemas ordenados com os seus primeiro, **Ver definição** de views, rotinas, triggers, sequências e tipos.
- **Estado da conexão num relance** (conectada, conectando, falhou), reconexão automática quando o servidor derruba a sessão e o modo **todos os bancos do servidor** do PostgreSQL.
- Veja [A árvore de conexões](docs/user-guide.pt-BR.md#a-árvore-de-conexões).

### Consultar

- Editores por linguagem com **autocomplete que conhece o schema** (tabelas, colunas das tabelas que você citou, aliases, campos do Mongo, comandos do Redis), com a **documentação** de funções, palavras-chave e tipos ao lado da lista, e **Parameter Info** para funções e procedimentos, inclusive os seus. Nos arquivos SQL e nas células de notebook; cada recurso pode ser desligado.
- Um **formatador de SQL** (`Shift+Alt+F`, em uma seleção ou ao salvar) que conhece o SQL de cada banco, inclusive procedimentos e gatilhos, e nunca muda o que o comando faz.
- **Sessão por conexão**: transações, tabelas temporárias e `SET` persistem entre execuções, como num terminal. **Cancelar** funciona em todos os bancos.
- Um **placeholder com tempo decorrido, o comando que está rodando e um botão Cancelar** enquanto a consulta roda; comandos que não devolvem tabela (INSERT, UPDATE, DDL…) mostram a mensagem de sucesso **e o comando que foi executado**.
- **Histórico de consultas** (com quantas vezes cada uma rodou) e **consultas sem nome que voltam** depois de recarregar ou reiniciar.
- **Planos de execução** com `EXPLAIN` / `EXPLAIN ANALYZE`.
- Veja [O que escrever em cada editor](docs/user-guide.pt-BR.md#o-que-escrever-em-cada-editor), [Autocomplete e Parameter Info](docs/user-guide.pt-BR.md#autocomplete-e-parameter-info), [Formatador de SQL](docs/user-guide.pt-BR.md#formatador-de-sql) e [Histórico de consultas](docs/user-guide.pt-BR.md#histórico-de-consultas).

### A grade

- **Colunas:** arraste para redimensionar (duplo clique ajusta ao conteúdo) e para reordenar; o arranjo sobrevive a executar a consulta de novo.
- **Ordenar e buscar:** ordenação por várias colunas (números pelo valor, texto em ordem natural, NULL por último), `Ctrl+F` com opções de maiúsculas e regex.
- **Seleção:** contagem, soma, média, mínimo e máximo com aritmética **exata** (inteiros de 64 bits e decimais nunca passam por ponto flutuante).
- **Painel de valor:** a linha inteira ao lado da grade, com a célula selecionada completa e JSON formatado e colorido sem reler os números.
- **Limite de linhas:** um botão **Limite** (200 por padrão, até todas as linhas), aviso exato de corte (`200+ linhas`) e um teto de segurança.
- **Copiar e exportar:** *células selecionadas*, *linhas selecionadas* ou *todas as linhas*, como texto, lista com vírgulas, CSV, JSON, Markdown, HTML, XML, SQL `INSERT` ou SQL `IN`; **Excel e Parquet** mantêm os tipos das colunas.
- Veja [A grade](docs/user-guide.pt-BR.md#a-grade-colunas-seleção-busca-e-painel-de-valor) e [Exportar](docs/user-guide.pt-BR.md#exportar).

### Editar

- **Abas de tabela:** filtro (`WHERE`), ordem e páginas no servidor, edição de células (com validação pelo tipo), inserir e excluir linhas, **Salvar numa transação**. Tabelas sem chave primária, views e arquivos abrem só para leitura, com o motivo.
- **Chaves estrangeiras:** espie o registro referenciado num painel flutuante (até cinco níveis), vá até a tabela referenciada ou siga a relação no sentido contrário.
- **MongoDB e Redis** abrem na mesma grade: documentos são linhas, e cada tipo de chave do Redis (string, hash, lista, conjunto, conjunto ordenado) vira uma tabela editável; as gravações são conferidas antes de serem aplicadas.
- **Resultados de consulta:** um `SELECT` simples de uma tabela que inclua a chave primária inteira é editável (veja as [Limitações conhecidas](#limitações-conhecidas)).
- Veja [Aba de dados da tabela](docs/user-guide.pt-BR.md#aba-de-dados-da-tabela) e [Editar um resultado de consulta](docs/user-guide.pt-BR.md#editar-um-resultado-de-consulta).

### Analisar e mover dados

- **Diagrama ER** para PostgreSQL, MySQL, SQL Server, SQLite e DuckDB: layout, hover, detalhes com índices, foco na vizinhança, agrupar por schema e exportar para Mermaid, **DDL completo** (com triggers, partições e permissões), SVG e PNG.
- **Fazer dump do banco…** escreve um script SQL (estrutura e dados) sem ferramentas externas, em páginas, então tabelas maiores que a memória funcionam; sequências e identidades são acertadas para restaurar.
- **Comparar dados** entre duas tabelas quaisquer, mesmo entre bancos, e receber um script para igualar um lado ao outro (nada roda sozinho).
- Veja [Diagrama ER](docs/user-guide.pt-BR.md#diagrama-er), [Dump do banco](docs/user-guide.pt-BR.md#dump-do-banco) e [Comparar dados](docs/user-guide.pt-BR.md#comparar-dados).

### Notebooks

- Arquivos `.dbnb` com células SQL (ou JavaScript do Mongo / comandos Redis), Python e Markdown. Cada **conexão é um kernel**, lembrado no arquivo.
- A saída de cada comando é a **mesma grade** do painel de resultados, aberta **logo abaixo da célula**: redimensionar, ordenar, buscar, copiar, exportar e editar.
- Vários comandos numa célula dão uma saída cada, e as saídas prontas ficam na tela enquanto a próxima roda.
- **Gráficos** do resultado de uma célula: barras, linha, dispersão, KPI, rosca, histograma, Sankey, **tabelas dinâmicas** (com degradê e regras para destacar valores) e **mapas** (pontos por latitude e longitude, ou países, UFs e municípios do Brasil pintados por um valor, com contornos que funcionam sem internet). Escolha as colunas e alterne entre tabela e gráfico; a configuração fica gravada no arquivo do notebook.
- Veja [Notebooks](docs/user-guide.pt-BR.md#notebooks).

### Pipelines

- Cada célula de código tem um **nome**, e as células de baixo usam o resultado dela por esse nome: como tabela no SQL, como DataFrame do **pandas** no Python.
- Cada célula roda **onde você escolher**: em qualquer uma das suas conexões, no **Local** (um DuckDB dentro do notebook, que junta os resultados das outras e lê arquivos CSV, JSON e Parquet) ou no **Python**, com o interpretador do seu projeto.
- O **grafo** mostra o que depende do quê, quantas linhas cada célula devolveu e o que está **desatualizado**. Execute uma célula, tudo o que vem antes ou tudo o que vem depois. A execução para na primeira célula que falhar.
- **Células de gravação** salvam um resultado numa tabela, numa transação só, ou num arquivo CSV, Parquet, Excel ou JSON.
- Veja [Notebooks como pipeline](docs/user-guide.pt-BR.md#notebooks-como-pipeline).

### Painéis

- Arquivos `.dbdash` que mostram gráficos, tabelas e textos de células de notebooks. O painel executa as consultas sozinho, sem abrir o notebook.
- **Filtros** no topo: uma lista com valores que uma consulta devolve, texto, número ou data. No SQL, escreva `[[AND produto IN ({{produto}})]]`; o trecho entre `[[ ]]` sai da consulta quando nada está escolhido.
- **Atualização automática** a partir de 5 segundos. Um painel só executa o que lê; Python e outros códigos são executados depois que você permite.
- **Exportar para HTML**: um arquivo só, que abre em qualquer navegador, sem internet, com a cara do seu tema e os gráficos ainda interativos.
- Veja [Painéis](docs/user-guide.pt-BR.md#painéis).

### Agentes de IA (MCP)

- **Servidor MCP opcional**, desligado por padrão, para o **Claude Code**, o **Codex** e o **GitHub Copilot**: listar conexões e objetos, descrever tabelas, executar consultas e ver planos, só nas conexões que você liberar. Resultados grandes vão **direto para um arquivo** (CSV, Excel, Parquet…) em vez de passar pelo contexto do agente.
- **Leitura roda, escrita pergunta**: um comando que pode mudar dados ou schema abre um diálogo com o comando inteiro e só roda se você aprovar. No PostgreSQL, MySQL e SQLite o próprio banco também fica em modo só leitura.
- **Tudo numa vista só**, abaixo das conexões: ligue o servidor, conecte os agentes e marque as conexões que eles podem usar. Um **modo automático** opcional, conexão por conexão, executa tudo sem perguntar, para dados que não são críticos.
- Escuta só em `127.0.0.1`, com token, numa sessão separada da sua; cada chamada vai para o log e para o histórico de consultas.
- Veja [Servidor MCP](docs/user-guide.pt-BR.md#servidor-mcp-agentes-de-ia).

## Configurações

Algumas das mais úteis; a lista completa, todos os comandos e os atalhos de teclado estão na [referência](docs/reference.pt-BR.md).

| Configuração                | Padrão    | O que faz                                                              |
| --------------------------- | --------- | ---------------------------------------------------------------------- |
| `dbaser.maxRows`            | `200`     | Linhas que uma consulta devolve (0 = todas, até `dbaser.allRowsLimit`) |
| `dbaser.previewRows`        | `200`     | Linhas por página numa aba de tabela                                   |
| `dbaser.exportMaxRows`      | `1000000` | No máximo quantas linhas um "exportar tudo" lê                         |
| `dbaser.csv.delimiter`      | `","`     | Separador do CSV: `,` `;` ou tabulação                                 |
| `dbaser.keepUnsavedQueries` | `true`    | Guarda consultas sem nome entre recarregamentos                        |
| `dbaser.mcp.enabled`        | `false`   | Liga o servidor MCP para agentes de IA                                 |

## Limitações conhecidas

O DBaser é jovem. Estas são as coisas que vale saber antes de confiar nele; a lista completa, por área, está no [guia do usuário](docs/user-guide.pt-BR.md#limitações-conhecidas).

**Escopo**
- Desenvolvido no **Windows** com o VS Code 1.149. No **Linux** x64 rodam os mesmos testes unitários e as suítes de integração, pipeline e pastas num VS Code de verdade, dentro de um contêiner (sem sessão de desktop), e as mesmas suítes passaram ali no VSCodium 1.143; o macOS não foi experimentado. A interface foi conferida visualmente com temas escuros, no Windows.
- Só os pacotes para **Windows x64** e **Linux x64** (glibc) são gerados (o DuckDB traz um binário nativo por plataforma); os pacotes para macOS, ARM e Alpine (musl) precisam ser gerados e testados nesses sistemas (veja [Instalação](#instalação)).
- Os pipelines e os painéis rodam no seu computador, com o VS Code aberto: não há servidor, cluster nem agendador.
- A IA entra só pelo servidor MCP: o DBaser não tem um chat próprio nem escreve SQL por você. O servidor decide o que um agente pode executar sem perguntar lendo o comando (mais o modo só leitura do banco no PostgreSQL, MySQL e SQLite); só o Claude Code, o Codex e o Copilot são configurados automaticamente.

**Edição**
- As abas de dados precisam de **chave primária**: tabelas sem ela, views e arquivos são só leitura.
- **Resultados de consulta** só são editáveis para um `SELECT` simples de **uma tabela** com a **chave primária inteira**: sem junções, agrupamento, `DISTINCT`, funções de janela ou CTEs, e não para resultados do MongoDB nem do Redis. As chaves estrangeiras deles podem ser espiadas e seguidas quando todas as colunas da chave estão no resultado (a chave primária não é necessária para isso); colunas renomeadas ou calculadas e junções não levam a relação.
- Sem desfazer célula a célula (use **Descartar**). Fechar uma aba descarta as alterações pendentes sem perguntar.
- As edições do MongoDB não são transacionais, e a grade não cria campos novos; as abas do Redis leem os primeiros 10.000 elementos de uma chave e não editam streams, chaves JSON nem TTLs.

**Bancos**
- Uma conexão é **uma sessão**: enquanto uma consulta roda nela, as outras operações da mesma conexão esperam.
- **Databricks:** o OAuth não foi exercitado num workspace de verdade; colunas com o mesmo nome se fundem (use `AS`). Sem aba de dados.
- **SQL Server:** `decimal`/`numeric`/`money` além de ~15 dígitos perdem precisão na chegada, `datetime2` perde precisão abaixo de milissegundos.
- **MySQL:** o rollback de uma edição só vale para tabelas InnoDB, e scripts com o comando `DELIMITER` não são entendidos.
- **Redis:** sem Cluster nem Sentinel; **MongoDB:** o shell cobre as operações comuns mas não é um `mongosh` completo, e a caixa de areia dos scripts é uma proteção contra acidentes, **não uma barreira de segurança**: não rode scripts de origem desconhecida.
- **Túnel SSH:** testado contra um servidor SSH montado para os testes, não um OpenSSH de verdade; sem `ProxyJump` nem `~/.ssh/config`.

**Ferramentas**
- O **autocomplete** não conhece CTEs nem colunas de subconsultas.
- O **dump** é um dump lógico em SQL, não um backup físico: sem objetos grandes, papéis nem extensões; lê em páginas, não num instantâneo só, então faça o dump com o banco parado; não faz dump de Redis, MongoDB, Databricks nem arquivos.
- **Comparar dados** lê os dois lados em memória (200.000 linhas de cada por padrão) e só funciona com bancos SQL e arquivos.
- O **diagrama ER** mostra só chaves estrangeiras declaradas e monta DDL para o **mesmo motor** (não traduz tipos entre bancos).

## Contribuindo

Rode `npm run typecheck`, `npm test` e `npm run i18n` antes de mandar uma mudança; `npm run test:db` (Docker) e `npm run test:integration` cobrem os bancos de verdade e um VS Code de verdade. [Desenvolvimento](docs/development.pt-BR.md) explica como compilar e testar, como o código está organizado e por que algumas coisas são do jeito que são; adicionar um banco é implementar um `Driver` e um `DriverFactory`. As traduções ficam em `l10n/` (veja [`l10n/README.md`](l10n/README.md)).

## Licença

O DBaser é distribuído sob a [Licença MIT](LICENSE.txt).
