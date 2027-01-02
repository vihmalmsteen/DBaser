# Desenvolvendo o DBaser

[English](development.md) · Como compilar, rodar e testar o DBaser a partir do código, como o código está organizado e por que algumas coisas são do jeito que são. Visão geral e funcionalidades: [README](../README.pt-BR.md).

## Rodar a partir do código

```bash
npm install
npm run build          # gera out/extension.js, out/sqliteWorker.js e out/notebookRenderer.js
```

Abra a pasta no VS Code e aperte **F5** (a configuração "Run Extension"): uma segunda janela do VS Code abre com o DBaser carregado. Use `npm run watch` para recompilar a cada mudança e *Developer: Reload Window* nessa janela para pegar a mudança.

- **Requisitos:** Node.js 20 ou mais novo (o bundle mira o Node 20) e VS Code 1.143 ou mais novo (o driver do SQLite usa o módulo `node:sqlite` que vem no Node do próprio VS Code; o DBaser foi desenvolvido no VS Code 1.149 e é testado a partir do 1.143, todos com o Node 24). O Docker só é preciso para os testes dos bancos.
- **Versão mínima do VS Code:** `engines.vscode` no `package.json`. Ela fica na versão do VSCodium mais recente, que sai algum tempo depois do VS Code; uma maior impede a instalação do DBaser nele. O `@types/vscode` não pode ser mais novo que ela (o `vsce` se recusa a empacotar), e assim o typecheck acusa uma API que a versão mínima não tem. O job `integration-linux` do CI roda na versão mínima e na estável.
- Arquivos Excel usam a extensão `excel` do DuckDB, que é baixada na primeira vez (precisa de internet essa vez).
- Os textos da interface ficam em catálogos de tradução gerados a partir de `l10n/fragments/`; `npm run build` e `npm test` os regeneram. Veja [`l10n/README.md`](../l10n/README.md) para as regras e para adicionar um idioma.
- Os comentários do código e os nomes dos testes estão em português (pt-BR); identificadores e tudo o que o usuário vê estão em inglês.

## Empacotar como VSIX

`npm run package:win32-x64` gera `dbaser-win32-x64-<versão>.vsix`; o script `vscode:prepublish` regenera antes os catálogos de tradução e o bundle. `npm run package:check` lista o que vai dentro.

**Linux, a partir do Windows (Docker).** `npm run package:linux-x64` gera `dbaser-linux-x64-<versão>.vsix` num contêiner Linux (`scripts/linux/Dockerfile`): o `npm ci` lá dentro instala os binários de Linux, os testes unitários rodam no Linux (com Python, pandas e pyarrow) e o pacote sai na raiz do projeto. `npm run test:linux` roda também as suítes de integração, pipeline e pastas num VS Code para Linux de verdade (baixado, numa tela virtual) contra o pacote descompactado. Os dois instalam sem os scripts de instalação (`--ignore-scripts`), como o npm faz aqui no Windows: o `ssh2` usa o próprio JavaScript e o pacote não leva as partes opcionais compiladas dele.

**Por que um pacote por plataforma.** O DuckDB traz um binário nativo para cada plataforma (`@duckdb/node-bindings-<so>-<cpu>`) e o `npm install` baixa só o da máquina em que roda. Um pacote feito no Windows, portanto, tem só o binário do Windows e é publicado com `--target win32-x64`. Para acrescentar uma plataforma, instale as dependências dela (na própria máquina, ou com `npm install --os=<so> --cpu=<cpu>`) e empacote com o `--target` correspondente. O Windows x64 e o Linux x64 (glibc) são gerados e testados; macOS, ARM e musl, não.

**O que vai no pacote.** O bundle (`out/`), `media/`, `l10n/`, o manifesto e os arquivos Markdown, mais o `node_modules` só do que não pode ser embutido (são as `dependencies`): o binário do DuckDB (`@duckdb/node-bindings` e o pacote da plataforma), o `lz4-napi` (nativo; o SDK do Databricks o usa para descomprimir resultados) e o `ssh2`. O esbuild gera:

- `out/extension.js`, com pg, mysql2, tedious, ioredis, mongodb, pg-cursor e acorn embutidos;
- `out/vendor/duckdb-node-api.js` e `out/vendor/databricks-sql.js`, a API do DuckDB e o SDK do Databricks, cada um num arquivo próprio carregado só na 1ª conexão do tipo. O `require('@duckdb/node-api')` e o `require('@databricks/sql')` do código apontam para eles, e os dois pacotes ficam em `devDependencies`. Ao atualizar a `@duckdb/node-api`, atualize junto a `@duckdb/node-bindings` na versão exata que ela pede (o `test/bundle.unit.ts` confere);
- `out/vendor/mcp-sdk.js`, os três módulos do `@modelcontextprotocol/sdk` que o servidor MCP usa (servidor, transporte Streamable HTTP, esquemas), carregado só quando o servidor sobe;
- `out/vendor/echarts.js`, as partes do ECharts que os gráficos do notebook usam (`renderer/echarts.mjs` tem a lista), que o renderizador das saídas só importa quando há um gráfico para desenhar. Ele e os arquivos dos mapas são scripts comuns que se registram em `globalThis.dbaserVendor` (`scripts/webVendor.mjs`, `renderer/vendor.mjs`): o mesmo arquivo também funciona dentro de um painel exportado;
- `out/vendor/leaflet.js`, `atlas.js` e `cities.js`, o mesmo para os mapas: o Leaflet, os contornos dos países e das UFs com todos os nomes de lugares, e os contornos dos municípios (o maior, importado só quando um mapa mostra municípios);
- `out/dashboard.js`, a página dos painéis (`renderer/dashboard.mjs`): a mesma grade e os mesmos gráficos da saída de notebook, que importam os mesmos arquivos de `out/vendor/`. **Exportar para HTML** (`src/core/dashboardExport.ts`) põe num arquivo só essa página, as bibliotecas de que ela precisa, as cores do tema e os dados, e ali ela roda sem a extensão;
- `out/third-party-notices.txt`, com os avisos de licença dos pacotes embutidos (os que ficam em `node_modules` levam os próprios), e `out/vendor/notices.json`, com os que um painel exportado tem de levar.

O "kernel" nativo do SDK do Databricks não vai no pacote: o SDK só o carrega com a opção interna `useKernel`, que o DBaser não usa. O `.vscodeignore` também tira documentação e testes de dentro do `node_modules` (os arquivos de licença ficam). O pacote do Windows tem uns 23 MB e 140 arquivos, o do Linux uns 31 MB e 225, quase tudo o binário do DuckDB. Acima de 100 arquivos `.js` o `vsce` avisa "you should bundle your extension"; o `test/bundle.unit.ts` falha antes disso.

**Testar o pacote como ele é instalado.** `DBASER_EXTENSION_PATH=<pasta> npm run test:integration` roda a suíte de integração contra a pasta `extension/` de um `.vsix` descompactado (sem as `devDependencies` em `node_modules`), como faz o job `integration` do CI. Rode depois de mudar dependências ou o `esbuild.mjs`.

## Publicar no Marketplace

O manifesto está pronto: o `publisher` é `vitor-malmsteen` (o id da extensão é `vitor-malmsteen.dbaser`), `repository`, `bugs` e `homepage` apontam para o repositório no GitHub, o `LICENSE.txt` é MIT, a versão fica no `package.json` e `"preview": true` mostra o selo *Preview*. O repositório precisa ser público e conter `media/icon.png`, `assets/` e `docs/`: o `vsce` reescreve as imagens e os links relativos do README para URLs `raw/HEAD` e `blob/HEAD` desse repositório.

**Automático: empurrar uma tag de versão.** O `.github/workflows/publish.yml` roda quando uma tag `v*` é enviada: confere se a tag bate com a `version` do `package.json`, roda o typecheck e os testes unitários e de navegador, gera o `dbaser-win32-x64-<versão>.vsix` no Windows e o `dbaser-linux-x64-<versão>.vsix` no Ubuntu (com os testes unitários em cada um), **espera a aprovação** no environment `production`, publica os dois com `vsce publish --oidc` e cria a GitHub Release com os dois `.vsix` e as notas daquela versão no `CHANGELOG.md`. **Não há token**: a política de *Trusted Publishing* do publisher `vitor-malmsteen` (página de gerenciamento do Marketplace) confia nesse arquivo de workflow (`publish.yml`) de `vihmalmsteen/DBaser` rodando no environment `production`, que só aceita tags `v*` e exige um revisor. Renomear o arquivo ou o environment quebra a política.

1. Numa branch: aumente a `version` do `package.json` acima da publicada, passe as entradas de `[Unreleased]` do `CHANGELOG.md` para `## [<versão>] - <data>`, rode `npm run docs:check`, abra um pull request (o check `build` do CI precisa passar) e faça o merge.
2. Crie a tag `v<versão>` na `main` atualizada, de um destes dois jeitos (o `v` é obrigatório: uma tag sem ele, como `0.1.2`, não dispara o workflow):
   - `git tag v<versão>` e `git push origin v<versão>`: o workflow cria a release no GitHub com o `.vsix` e as notas da versão no CHANGELOG;
   - ou *Releases → Draft a new release* com uma tag nova `v<versão>` na `main`: publicar a release cria a tag, que dispara o workflow; ele anexa o `.vsix` e mantém o seu título e as suas notas.
3. Na aba *Actions*, abra a execução *Publish* e aprove o deploy em `production`. A mesma aprovação publica no [Open VSX](#open-vsx).

**À mão (plano B): enviar o arquivo.** Gere com `npm run package:win32-x64` e `npm run package:linux-x64`, e na [página de gerenciamento do Marketplace](https://marketplace.visualstudio.com/manage) escolha *New extension → Visual Studio Code* (ou *Update* numa já existente) e arraste cada `.vsix` para a janela (um por plataforma, mesma versão). Ela valida o manifesto e o publisher; uma versão nova precisa ter `version` maior que a publicada.

Publicar com token pessoal (`vsce login` / `vsce publish -p`) deixou de ser opção: o Azure DevOps aposentou os PATs globais, o tipo que o Marketplace exigia, em 1º de dezembro de 2026. O canal de pré-lançamento é `vsce publish --pre-release` (convenção: versão menor ímpar para pré-lançamentos); o workflow ainda não o usa.

**Integração contínua** (`.github/workflows/ci.yml`, a cada pull request e push na `main`): `build` roda o typecheck, a checagem das traduções, os testes unitários e de navegador e o `docs:check`, e guarda o `.vsix` como artefato; é o check obrigatório do ruleset da `main`. `integration` dirige a extensão num VS Code baixado pelo `@vscode/test-electron` (as partes de banco são puladas: os runners Windows não têm contêineres Linux). `build (linux)` e `integration (VS Code, linux)` fazem o mesmo no Ubuntu com o pacote Linux (o segundo numa tela virtual, `xvfb-run`). Os rulesets do repositório (`main` só por pull request com o `build` verde; tags `v*` não podem ser movidas nem apagadas) ficam versionados em `.github/rulesets/` e se importam em *Settings → Rules → Rulesets → New ruleset → Import a ruleset*.

**Mudar o publisher muda o id da extensão**, e o VS Code guarda os dados da extensão por id: conexões, histórico, segredos e rascunhos de consultas sem nome salvos enquanto o id era `local.dbaser` não passam para `vitor-malmsteen.dbaser`.

### Open VSX

O [Open VSX](https://open-vsx.org) é o registro que o VSCodium e outros editores baseados no VS Code leem. O job `open-vsx` do `publish.yml` publica lá os mesmos dois `.vsix` que vão para o Marketplace, no namespace `vitor-malmsteen`, com `ovsx publish --trusted-publishing`: aqui também **não há token guardado**. É um job separado, então uma falha num registro não impede o outro; *Re-run failed jobs* repete só o que falhou.

**Configurar uma vez.** O Open VSX só aceita um trusted publisher para uma extensão que já existe, então a primeira versão é publicada à mão:

1. Em [open-vsx.org](https://open-vsx.org/user-settings/profile), entre com o GitHub, conecte a conta da Eclipse e aceite o *Publisher Agreement*.
2. Crie um token em [*Access Tokens*](https://open-vsx.org/user-settings/tokens) e publique os `.vsix` de uma GitHub Release, um de cada vez:

   ```bash
   gh release download v<versão> --pattern "*.vsix"
   npx ovsx publish dbaser-win32-x64-<versão>.vsix -p <token>
   npx ovsx publish dbaser-linux-x64-<versão>.vsix -p <token>
   ```

3. Em [*Trusted Publishers*](https://open-vsx.org/user-settings/trusted-publishers), registre para o `dbaser`: provedor GitHub Actions, usuário `vihmalmsteen`, repositório `DBaser`, workflow `publish.yml`, environment `production`.
4. Apague o token: da próxima versão em diante o workflow não usa nenhum.

Um registro não pode ser editado: se o repositório, o arquivo ou o environment mudar de nome, apague-o e crie outro. Ele também para de funcionar se todas as versões da extensão forem apagadas do Open VSX.

## Testes

```bash
npm run typecheck
npm test                  # núcleo, aba de dados (dialetos/edição), lógica do grid (larguras, ordem, soma exata, ordenação, busca, JSON), exportação e formatos de cópia (Markdown, HTML, XML, SQL INSERT/IN), histórico, Excel, autocomplete, referência de SQL, EXPLAIN, comparar dados, notebooks, túnel SSH (partes puras), SQLite, DuckDB/arquivos, Redis/Mongo (partes puras), Databricks (SDK de mentira) — sem Docker
npm run test:db           # sobe PostgreSQL, MySQL, SQL Server, Redis e MongoDB em Docker: contrato dos drivers, aba de dados (tableInfo + edição transacional nos 5 SQL), conexões derivadas, EXPLAIN e diagrama ER nos 5 SQL, os exemplos da referência de SQL, túnel SSH (servidor SSH de teste montado com `ssh2`) na frente dos bancos, PostgreSQL atrás de um pooler em modo transação (PgBouncer), Redis/Mongo (e autocomplete de campos do Mongo)
npm run test:db:down      # derruba esses contêineres
npm run test:integration  # abre um VS Code isolado (perfil temporário) e dirige a extensão de ponta a ponta
npm run test:dashboard    # o mesmo para os painéis: página de verdade, filtros, atualização automática, permissão, desfazer. `test:pipeline`, `test:pipeline-data`, `test:folders`, `test:connections` e `test:files` dirigem as outras áreas
npm run test:reload       # abre uma janela de DESENVOLVIMENTO do VS Code (a do F5), digita em consultas sem nome, manda *Reload Window* e depois mata e reabre o VS Code: o texto e a conexão têm que voltar (ver "Consultas sem nome não se perdem"). Pula com aviso se o VS Code não for achado (`VSCODE_EXE`)
npm run test:browser      # a grade (também montada num ShadowRoot, várias por página), os resultados editáveis, o renderizador das saídas de notebook, os painéis de "espiar registro", o painel de detalhes do diagrama ER e a página do formulário de conexão num Edge/Chrome de verdade, com mouse e teclado reais (duplo clique, arrastar, atalhos, menus em cascata). Usa `playwright-core` (só o driver, já nas dependências de desenvolvimento) e o navegador que já está instalado; sem um deles os testes avisam e saem com sucesso. `DBASER_BROWSER=<caminho>` escolhe o executável
```

- `test:db` usa contêineres próprios (`dbaser-test-*`; portas 55432 Postgres, 53306 MySQL, 51433 SQL Server, 56379 Redis, 57017 Mongo, 56432 PgBouncer), sem tocar em outros que você tenha.
  As imagens do SQL Server (~1,5 GB) e do Mongo são grandes. Se os bancos não estiverem de pé, os testes deles são **pulados**, não falham.
- `test:integration` usa o VS Code instalado (`%LOCALAPPDATA%\Programs\Microsoft VS Code\Code.exe`, ou a variável `VSCODE_EXE`; sem nenhum dos dois, baixa o estável para `.vscode-test/`, como no CI). `DBASER_VSCODE_VERSION=<versão>` baixa e usa essa versão no lugar (`minimum`: a do `engines.vscode`);
  se os contêineres estiverem de pé, também exercita os bancos pelo bundle real, o formulário de conexão (criar, editar, colar string, testar, copiar string, descobrir em `.env` com um arquivo de verdade no projeto de teste) e os editores de cada linguagem. A **aba de dados** é dirigida de verdade (SQLite e PostgreSQL): a webview responde a "ganchos de teste" (ligados só por `DBASER_TEST_HOOKS=1`) com um retrato da tela, e os testes ordenam, filtram, paginam, editam, salvam, forçam violação de FK, navegam por FK nos dois sentidos e exportam. O que **não** dá para testar assim é a aparência (CSS/layout): isso é olho humano.

## Arquitetura

```
src/core        sem `vscode` — roda em Node puro (testes, o servidor MCP, uma futura CLI)
  dump.ts · dumper.ts  dump em SQL: as regras de cada banco para ler os dados de volta idênticos (dump.ts, puro) e o orquestrador sobre o `Driver` (dumper.ts)
  types.ts        Driver, DriverFactory, QueryResult, FieldSpec, NodeRef, TableInfo, SqlDialect…
  browse.ts       a árvore em detalhe: pastas por tipo de objeto, tamanhos e contagens como `~246 linhas, 80KB` (cada driver tem o seu `*Browse.ts` com as consultas de catálogo)
  connections.ts  ConnectionManager (conexão preguiçosa, dedupe, reconexão, estado conectada/conectando/desconectada com avisos, conexões derivadas "base#banco", sessões paralelas ("lanes", as do MCP), armazenamento plugável)
  sql.ts          divisor de scripts (SQL por ';', GO, linhas, blocos); isDml
  values.ts       valores → JSON seguro; quoteIdent/quoteLiteral
  dialects.ts     dialeto de cada banco SQL: aspas, literais por tipo, paginação, transação
  table.ts        aba de dados: SELECT paginado/filtrado/ordenado, UPDATE/INSERT/DELETE pela PK, applyChanges (transação)
  exportFile.ts   CSV/JSON; Parquet e Excel pelo DuckDB, com os tipos preservados
  history.ts      histórico de consultas · xlsx.ts: nomes das planilhas direto do ZIP
  sqlContext.ts   onde está o cursor num SQL (tokenizador, tabelas citadas, contexto) · catalog.ts: schema lido da árvore, com validade
  completion.ts · completionNosql.ts   sugestões de SQL, de campos do Mongo e de comandos Redis · signatureHelp.ts: em que chamada o cursor está (Parameter Info)
  sqlReference.ts · reference/   o que o SQL de cada banco tem (funções, palavras-chave, tipos), com assinatura, descrição e exemplo · docPanel.ts: o texto do painel de documentação, com o código já quebrado na largura dele
  format/         formatador de SQL: atoms.ts (as peças do texto, e a conferência de que só mudaram espaços e caixa) · nodes.ts (parênteses e CASE) · words.ts (o que é palavra-chave e o que é nome) · clauses.ts · layout.ts (consultas e definições) · script.ts (comandos, blocos, rotinas) · printer.ts (faz caber na largura)
  explain.ts      texto do plano de execução, "só lê?" para o ANALYZE
  readOnly.ts     "este comando só lê?" para SQL e Redis, e o modo só leitura de cada banco, de transação ou de sessão (usados pelo servidor MCP e pelos dashboards)
  mcpAccess.ts    o que os agentes de IA podem fazer em cada conexão (não liberada, perguntar, automático)
  mcpTools.ts · mcpServer.ts   ferramentas do MCP sobre uma interface de host (conexões liberadas, sessão do MCP, aprovação) e o servidor HTTP (127.0.0.1, token, checagem do Host)
  codexConfig.ts  o DBaser no config.toml do Codex: reescreve só a parte dele, e só grava se o resto continuar dizendo o mesmo
  mcpExport.ts    export_query: onde um arquivo pode ser gravado (dentro do workspace, só extensões de dados) e a gravação atômica em cada formato
  compare.ts      comparar dados entre bancos, texto de diferenças, script de sincronização
  tunnel.ts       túnel SSH (ssh2): chave do servidor, sonda do destino, porta local · mongoUri.ts · fields.ts (campos condicionais)
  connectionSettings.ts  ler as conexões e pastas do settings.json (escritas à mão, ou vindas de outro computador)
  connectionDraft.ts  o formulário em lógica pura: valida, separa configuração e segredos, sugere o nome · connectionUrl.ts: ler e montar strings de conexão · envDiscovery.ts: achar conexões em variáveis de ambiente (.env)
  notebook.ts     arquivo .dbnb e saídas HTML/texto das células (as alternativas à grade) · charts.ts: a forma da configuração de um gráfico no arquivo · mapTiles.ts: as imagens do fundo de ruas opcional dos mapas (download, cache em disco, limites)
  dashboard.ts     arquivo .dbdash: cartões, filtros, opções · dashboardPlan.ts: que células de um notebook executar, e o que um painel pode executar · dashboardExport.ts: o painel num arquivo HTML · queryTemplate.ts: `{{filtro}}` e `[[ ]]` nas consultas
  selectSource.ts · resultTable.ts · resultEdit.ts   resultado de consulta editável: de que tabela um SELECT lê e como cada coluna do resultado corresponde a ela (puro), como achar a tabela no catálogo de cada banco e as alterações traduzidas para as colunas da tabela, o formato enviado à grade
  erd.ts          modelo do diagrama ER (tabelas, colunas, relações, tabelas externas, limite) montado pelos drivers · erdExport.ts: Mermaid, DDL estrutural (esqueleto/fallback) e a montagem do DDL completo (`composeDdl`) a partir de `Driver.ddl`
src/drivers     um arquivo por banco; `index.ts` registra as fábricas
  serverFields.ts campos comuns dos bancos de servidor (host, porta, usuário, senha, banco, SSL), erros
  postgres.ts · mysql.ts · mssql.ts            clientes SQL de rede (pg, mysql2, tedious)
  duckdb.ts · sqlite*.ts                       DuckDB (+arquivos) e SQLite (processo filho)
  redis.ts · redisCommands.ts                  ioredis; tokenizador, formato das respostas (puro)
  mongo.ts · mongoShell.ts · mongoValues.ts    driver; shell estilo mongosh; valores BSON → grid
  mongoReadOnly.ts                             o conjunto fechado de scripts do shell que o MCP executa sem perguntar (árvore conferida com o acorn)
  databricks.ts                                SDK injetável (para os testes)
src/extension   cola com o VS Code: árvore, dump (dumpCommand.ts), formulário de conexão (connectionForm.ts + connectionHtml.ts; criar/editar/descobrir/copiar string), executor, vínculo editor↔conexão, painel de resultados,
                abas de dados (tableView.ts), arquivos de dados abertos pelo Explorer (fileEditor.ts: um editor personalizado que põe uma aba de dados no painel que o VS Code dá; os do SQLite e do DuckDB vão para uma conexão: databaseFiles.ts), exportação, histórico, autocomplete, plano (planView.ts), comparação (compareView.ts),
                notebooks (notebook.ts; a grade da saída em notebookOutputs.ts), painéis (dashboard.ts = arquivo, comandos e mensagens da página; dashboardRun.ts = a execução das células), resultados editáveis (resultEdit.ts, resultCommit.ts), chaves de servidor SSH (sshHosts.ts), diagrama ER (erdView.ts; a página dele em erdHtml.ts),
                servidor MCP (mcp.ts: liga/desliga, token, provedor do Copilot, `claude mcp add`, Codex, diálogo de aprovação; mcpAccess.ts: conexões liberadas, modo automático; mcpView.ts: a vista Servidor MCP)
renderer        o renderizador das saídas de notebook (index.mjs): empacotado pelo esbuild em out/notebookRenderer.js, monta a mesma grade (media/results.js) num ShadowRoot por saída; chartview.mjs = as abas, o painel e o desenho dos gráficos por cima da grade, echarts.mjs = as partes do ECharts que vão para out/vendor/echarts.js; pivotview.mjs = a tabela dinâmica, legend.mjs = a legenda de cores que ela divide com os mapas; mapview.mjs = os mapas (Leaflet), maps/*.json = os contornos e nomes, gerados por scripts/maps.mjs; dashboard.mjs = a página dos painéis
media           formulário de conexão (connection.js/css: só desenha os `fields` e conversa com a extensão), webview do grid (JS puro, virtualizado; gridlogic.js é a lógica sem DOM, testada em Node; chartlogic.js = o mesmo para os gráficos do notebook: tipos, campos, conferências, eixo de datas e a opção do ECharts; pivotlogic.js = agrupar, ordenar, destacar e copiar uma tabela dinâmica; maplogic.js = o reconhecimento de lugares e a escala de cores dos mapas; peek.js = os painéis do registro apontado por uma chave estrangeira), webview do diagrama ER
                (erd.js = DOM, gestos, painel lateral; erdlogic.js = disposição em camadas/grupos, rotas, hover, geometria das relações e SVG, sem DOM, testado em Node), ícone, linguagem Redis, filters.tmLanguage.json = as cores de `[[ ]]` e `{{filtro}}`, injetadas na gramática SQL do VS Code (que lê `[[` como um nome que nunca fecha)
test/docker     compose dos bancos de teste
```

**Adicionar um banco** = implementar `Driver` + uma `DriverFactory` com seus `fields` (e `language`, se não for SQL) e registrar em `drivers/index.ts`.
O formulário de "Nova conexão"/"Editar conexão" é gerado dos `fields`, então a UI não muda.

### Decisões

- **Uma conexão = uma sessão.** Transações abertas em execuções separadas, tabelas temporárias, `SET`/`SELECT n` persistem entre execuções, como num terminal.
- **Limite de linhas** (`dbaser.maxRows`, padrão 200; 0 = todas, até `dbaser.allRowsLimit`) sem baixar o resultado inteiro: Postgres lê `max+1` por cursor; MySQL interrompe com `KILL QUERY`; SQL Server cancela a requisição; Mongo fecha o cursor; Databricks cancela a operação; SQLite/DuckDB leem `max+1`.
- **Cancelar** funciona em todos: `pg_cancel_backend`, `KILL QUERY`, atenção TDS, `AbortSignal` no Mongo, `cancel` da operação no Databricks, `interrupt` no DuckDB; no Redis a conexão é derrubada (serve até para um `BLPOP` bloqueado) e no SQLite o processo filho é encerrado. Depois de cancelar, a conexão volta a funcionar sozinha.
- **Reconexão automática.** Se o servidor derrubar a conexão, o gerenciador percebe (`isAlive`) e reconecta na próxima ação.
- **SSL.** Padrão "Usar SSL se o servidor oferecer" (tenta TLS sem validar o certificado e cai para texto simples se o servidor não tiver TLS, como `psql`/`mysql`); também "Sem SSL", "SSL sem validar" e "SSL validando o certificado". O MySQL 8 exige conexão segura no primeiro login (`caching_sha2_password`): com "Sem SSL" a mensagem explica o que fazer, em vez de aceitar o risco de buscar a chave pública sem TLS. O Redis oferece "Sem SSL / sem validar / validando" (padrão: sem SSL).
- **Árvore do Redis com conexões próprias**, uma por banco numérico: navegar não mexe no `SELECT` da conexão de consultas. A prévia de uma chave leva um `SELECT n` junto (e portanto muda o banco da sessão, como no `redis-cli`).
- **Arquivos via DuckDB embutido.** CSV, Parquet, Excel e JSON viram uma *view* por arquivo num DuckDB em memória: SQL completo (joins entre arquivos, agregações) sem parsers separados.
- **Números e datas sem perda.** Inteiros de 64 bits e decimais chegam à UI como texto; datas e horas chegam como o servidor as escreve (sem deslocar fuso). O grid alinha à direita pelo *tipo* da coluna.
- **SQLite em processo filho.** `node:sqlite` (embutido no Node do VS Code, sem módulo nativo) é síncrono: no host de extensões, uma consulta longa travaria o VS Code todo e não teria como cancelar. Cancelar = matar o processo. Exige VS Code recente (testado a partir do 1.143, Node 24): o `StatementSync.setReturnArrays` não existe no Node dos mais antigos, como o 1.101.
- **Carregamento preguiçoso.** Cada biblioteca de banco só é carregada na primeira conexão daquele tipo (o `tedious` sozinho leva ~160 ms): importar a extensão leva ~40 ms e não carrega nenhuma. O SDK do Databricks e a API do DuckDB ficam fora do bundle principal, em `out/vendor/`.
- **Senhas e strings de conexão** vão para o `SecretStorage` do VS Code; a configuração (sem segredos) fica no `settings.json` do usuário (`dbaser.connections`, `dbaser.connectionFolders`), e o Settings Sync a leva. Cada conexão anota os **nomes** dos segredos que tem (`secretStorage`): é assim que outro computador sabe que precisa perguntar. O arquivo muda por fora (outra janela, à mão, a sincronização): o `ConnectionManager.reload` adota o que mudou e só fecha as sessões cujo endereço mudou; uma gravação que falha é desfeita. Só o valor do usuário é lido, então um repositório não traz conexões.
- **O `globalState` pode perder uma gravação**: o VS Code guarda todas as chaves da extensão num bloco só e devolve cada gravação, e o eco de uma anterior (o histórico grava a cada consulta) desfaz uma posterior. O que não pode sumir passa pelo `setState` (`src/extension/state.ts`), que confere e grava de novo.
- **Tarefas do VS Code** (`.vscode/tasks.json`) são do tipo `process`, sem shell: um perfil de terminal com `-NoExit -Command …` quebra tarefas `npm`/shell.
- **Resultados no painel inferior** (WebviewView), como num cliente SQL; **dados de tabela em abas** (WebviewPanel), porque ali há edição pendente que não pode sumir quando outra consulta roda no painel.
- **Edição por literais, não parâmetros.** `Driver.execute` recebe só texto; os valores viram literais do dialeto, com o tipo da coluna decidindo o que sai sem aspas (e só se casar com um formato numérico estrito).
- **Uma conexão = uma sessão também na aba de dados**: leituras e gravações passam pelo mesmo `QueryRunner` das consultas e **não rodam ao mesmo tempo** na mesma conexão ("Já há uma consulta em execução").
- **Conexões derivadas** (`base#banco`) herdam as credenciais da base e não aparecem na lista; é assim que o PostgreSQL mostra vários bancos.
- **Os gráficos ficam na célula** (`charts` e `id` no `.dbnb`, versão 3 do formato), não numa pasta à parte: a consulta e o gráfico que depende das colunas dela mudam no mesmo commit, e copiar ou mover o notebook leva os dois. A célula ganha o `id` fixo dela com o primeiro gráfico, para que algo de fora do notebook possa apontar para uma célula e um gráfico. O desenho é do ECharts, num canvas; as conferências, as marcas de data e a opção passada a ele ficam em `media/chartlogic.js`, testado sem navegador. Nada é agregado na tela: um X repetido é avisado, não somado. A tabela dinâmica é a exceção, e por isso recusa um resultado cortado pelo limite até a pessoa carregar todas as linhas (`allRows` nas opções do gráfico, lido por `cellLimit`) ou aceitar uma tabela parcial.
- **Os mapas funcionam sem internet.** Os contornos vão no pacote: países do Natural Earth (domínio público), UFs e municípios do IBGE (CC BY 4.0, com crédito no mapa e em `out/third-party-notices.txt`). `npm run maps` baixa as fontes de novo e regera `renderer/maps/`; rode quando um município for criado, e o `test/maps.unit.ts` confere o resultado. Não há geocodificação: transformar endereços ou CEPs em coordenadas mandaria dados para fora. O fundo de ruas é a única coisa que usa a rede, e quem busca é a extensão, não a saída: a [política de uso](https://operations.osmfoundation.org/policies/tiles/) do OpenStreetMap pede um `User-Agent` que identifique o programa, pelo menos 7 dias de cache e nada de download em massa, o que um `<img>` numa webview não consegue cumprir. A configuração que o libera tem escopo `application`: nem um notebook nem uma pasta conseguem ligá-la. Os testes usam um servidor local, nunca o público.
- **Um painel é um arquivo de texto que aponta para células** (`CustomTextEditorProvider`): desfazer, salvar e comparar são os do VS Code, e as consultas ficam num lugar só, o notebook. A página só desenha e pede; quem executa as células é o `DashboardRun`, com sessões próprias (três por conexão, no modo só leitura do banco quando ele tem um) e com um DuckDB e um Python por notebook, separados dos do notebook. O texto de uma célula é conferido duas vezes, com todos os trechos `[[ ]]` e como vai para o banco, pelas mesmas regras do servidor MCP, e a permissão é guardada como um hash do código, neste computador. Os valores dos filtros entram como literais do dialeto do banco, nunca como texto cru, e uma célula que passe a ter mais comandos por causa deles não é executada.
- **Diagrama ER em SVG próprio**, sem biblioteca de grafos: a disposição (camadas + nós virtuais para relações longas + média dos vizinhos) e o SVG de cada peça ficam em `media/erdlogic.js`, o mesmo código que a tela usa para desenhar e para exportar. O teste de integração exporta o PNG pelo próprio renderizador do VS Code, dá para olhar o resultado.
- **Autocomplete genérico**: só usa `children()` e as espécies de nó (recipiente/relação/coluna), então vale para qualquer driver; o esquema padrão sai das dicas da conexão (banco/esquema/catálogo) e de `public`/`dbo`/`main`. As funções e os procedimentos vêm do `routines()` do driver, que é opcional (drivers/routines.ts).
- **Referência de SQL** (core/reference): uma linha por forma de escrever, com letras que dizem em que bancos ela vale e os parâmetros lidos do próprio texto da assinatura. Todo exemplo precisa rodar nos bancos que cita e devolver o resultado escrito ao lado: `test/sqlReference.ts` (parte do `npm run test:db`) confere, então acrescente o exemplo junto com a entrada.
- **O formatador é nosso**, sobre o tokenizador do autocomplete: a biblioteca que testamos quebrava `DELIMITER`, procedimentos e `AS tipo`, e recusava `::` e crases em um arquivo sem conexão. Ele só pode mudar espaços e a caixa das palavras da linguagem, e o `sameSql` confere isso em cada comando; o que não passa na conferência sai como entrou, então um erro de layout deixa o SQL feio, nunca diferente. O `test/format.unit.ts` formata todos os exemplos da referência de SQL, e o `test/sqlReference.ts` os executa formatados nos bancos de verdade.
- **Diferenças no editor de diff do VS Code**, não numa tela própria: ele já alinha, destaca e navega. Os dois lados são lidos para a memória (limite configurável).
- **Túnel SSH em `ssh2`** (externo ao bundle, em `node_modules`, como o binário do DuckDB): cada conexão abre o próprio túnel; o driver só enxerga `127.0.0.1:porta-local`.
- **Histórico em memória primeiro**: a lista fica no `QueryHistory` e o `globalState` só a guarda — o eco da gravação anterior perdia entradas em execuções em sequência rápida.
- **Servidor MCP dentro do extension host**, por HTTP em 127.0.0.1 com token, e não um processo stdio à parte: as senhas ficam no `SecretStorage` do VS Code, que só a extensão lê, e assim o servidor reaproveita drivers, túneis e catálogo. Cada conexão liberada ganha uma sessão própria (`manager.driver(id, 'mcp')`), então o agente nunca roda dentro de uma transação que a pessoa deixou aberta, e o modo só leitura do banco pode ser ligado sem mexer na sessão dela (o DuckDB, que não abre um arquivo duas vezes, divide a sessão pelo `QueryRunner`). O que roda sem perguntar é o que `DriverFactory.isReadOnly` aceita; todo o resto espera um diálogo modal, a não ser onde a pessoa ligou o modo automático. Quais conexões estão liberadas, e como, fica no `globalState`, e não no `settings.json` nem num arquivo do projeto, para um agente que edita arquivos não conseguir dar permissão a si mesmo. O acesso nunca vem de uma pasta: uma conexão posta nela por engano ficaria aberta aos agentes sem ninguém ter escolhido.

## Documentação

- `README.md` e `README.pt-BR.md` são as páginas de rosto; `docs/user-guide*.md` e `docs/development*.md` são escritos à mão, em inglês e em português: mantenha os dois idiomas em dia quando mudar um.
- `docs/reference*.md` (comandos, configurações, atalhos) é **gerado** a partir do `package.json` e dos `package.nls*.json`: rode `npm run docs` depois de mudar um comando ou uma configuração.
- `npm run docs:check` falha se a referência estiver desatualizada ou se um link relativo, uma âncora ou uma imagem dos arquivos Markdown apontar para o nada.
- As capturas de tela e as demonstrações ficam em `assets/`.
