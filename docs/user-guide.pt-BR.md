# Guia do usuário do DBaser

[English](user-guide.md) · Tudo o que o DBaser faz, em detalhe. Para uma visão geral, comece pelo [README](../README.pt-BR.md); a lista de comandos e configurações está na [referência](reference.pt-BR.md).

**Conteúdo**

- [Criar e editar conexões](#criar-e-editar-conexões)
- [A árvore de conexões](#a-árvore-de-conexões)
- [O que escrever em cada editor](#o-que-escrever-em-cada-editor)
- [Aba de dados da tabela](#aba-de-dados-da-tabela)
- [A grade: colunas, seleção, busca e painel de valor](#a-grade-colunas-seleção-busca-e-painel-de-valor)
- [Exportar](#exportar)
- [Dump do banco](#dump-do-banco)
- [Consultas sem nome não se perdem](#consultas-sem-nome-não-se-perdem)
- [Histórico de consultas](#histórico-de-consultas)
- [Excel: uma tabela por planilha](#excel-uma-tabela-por-planilha)
- [PostgreSQL: todos os bancos do servidor](#postgresql-todos-os-bancos-do-servidor)
- [Autocomplete e Parameter Info](#autocomplete-e-parameter-info)
- [Formatador de SQL](#formatador-de-sql)
- [Plano de execução (EXPLAIN)](#plano-de-execução-explain)
- [Túnel SSH](#túnel-ssh)
- [Comparar dados](#comparar-dados)
- [Notebooks](#notebooks)
- [Painéis](#painéis)
- [Diagrama ER](#diagrama-er)
- [Servidor MCP (agentes de IA)](#servidor-mcp-agentes-de-ia)
- [Limitações conhecidas](#limitações-conhecidas)

## Criar e editar conexões

**+** (Nova conexão) e **Editar** abrem um **formulário numa aba do editor**, não mais uma sequência de caixas no topo da janela. A aba **não fecha ao trocar de janela** nem ao ir buscar um valor em outro lugar: dá para copiar e colar usuário, senha, nome de banco e host longos com calma, e o que foi digitado fica lá até você salvar ou cancelar. A mesma aba serve para ver tudo de uma vez (nome, servidor, porta, usuário, senha, banco, SSL, túnel SSH) e os campos condicionais aparecem e somem sozinhos (os do túnel SSH só com o túnel ligado, a chave ou a senha do SSH conforme o modo).

- **Escolher o tipo**: cartões de cada banco e uma caixa de pesquisa. Colar uma **string de conexão** na caixa e apertar Enter já abre o formulário preenchido.
- **Importar string de conexão** (no pé do formulário, e vale também ao editar): `postgresql://usuario:senha@host:5432/banco?sslmode=require`, `mysql://`, `mariadb://`, `sqlserver://` / `mssql://` (URL, JDBC `sqlserver://host:1433;databaseName=x` e ADO `Server=…;Database=…;User Id=…;Password=…`), `redis://` / `rediss://`, `mongodb://` / `mongodb+srv://`, `sqlite:` e `duckdb:`. Usuário e senha com caracteres especiais (`@ / : # %`) são decodificados do jeito certo.
- **Testar** abre uma conexão de verdade com o que está no formulário (sem gravar nada) e mostra embaixo `Conectado · PostgreSQL 17.2` ou o erro do servidor; tem limite de 30 s.
- **Nome**: sugerido a partir dos campos (`PostgreSQL · servidor/banco`, o nome do arquivo no SQLite) até você escrever o seu.
- **Editar**: abre com os valores atuais. A **senha guardada nunca é mostrada** (nem enviada à página): o campo diz "guardada: digite para trocar"; em branco **mantém**, e há a caixa **Remover a que está guardada**. Campo opcional deixado em branco é removido da conexão. Editar de novo a mesma conexão traz a aba que já está aberta.
- Senhas, tokens e a string do Mongo continuam indo **só para o cofre de segredos do VS Code** (SecretStorage), nunca para as configurações; os testes conferem isso.

### Onde as conexões ficam
As conexões e as pastas ficam nas **configurações do usuário** do seu perfil do VS Code (`settings.json`), em `dbaser.connections` e `dbaser.connectionFolders`. Com o **Settings Sync** ligado, elas chegam aos seus outros computadores.

```jsonc
"dbaser.connections": [
  {
    "id": "0b6f…",
    "name": "Loja (produção)",
    "kind": "postgres",
    "options": { "host": "db.exemplo.com", "port": "5432", "user": "app", "database": "loja", "ssl": "prefer" },
    "secretStorage": ["password"] // quais credenciais estão no cofre: os nomes, nunca os valores
  }
]
```

- **As senhas não viajam.** Ficam no cofre de segredos de cada computador; `secretStorage` só diz quais a conexão tem. No computador que ainda não tem uma delas, o DBaser **pergunta ao conectar** e a guarda ali depois que o servidor aceitar. O autocomplete nunca abre essa pergunta, e um agente de IA (MCP) recebe um erro dizendo o que falta.
- **MongoDB**: a string de conexão inteira é um segredo (ela pode levar a senha), então no outro computador você cola a string de novo.
- **Editar à mão** funciona, e aparece na árvore assim que você salva o arquivo. Uma entrada nova só precisa de `name`, `kind` e `options` (deixe o `id` de fora). Mudar o endereço fecha a sessão daquela conexão; renomear ou mudar de pasta, não.
- Com o `settings.json` aberto e **não salvo**, o VS Code recusa a gravação: o DBaser mostra o erro e não muda nada.
- Só valem as configurações do **usuário**: conexões no `.vscode/settings.json` de um projeto são ignoradas.
- Servidor, usuário e nome do banco estão nesse arquivo. Para deixá-los fora da sincronização, ponha `dbaser.connections` em `settingsSync.ignoredSettings`.
- As conexões da versão 0.1.8 ou anterior são levadas para lá na primeira vez que esta versão abre, com um aviso. Se você atualizou com o VS Code aberto e usou **Reiniciar Extensões**, recarregue a janela antes (o DBaser mostra um botão para isso): até lá o VS Code recusa gravar conexões, e as que já existem continuam funcionando.

### Copiar a string de conexão
- Na linha da conexão (botão direito): **Copiar string de conexão**. Se há senha guardada, pergunta **Sem a senha** (primeira opção, recomendada: dá para colar em chat, documento ou código) ou **Com a senha** (vai em texto puro para a área de transferência, e a barra de status avisa qual das duas foi copiada). Sem senha guardada, copia direto.
- No formulário: **Copiar string**, com a caixa **com a senha** desligada por padrão; copia o que está digitado, mesmo antes de salvar.
- A string sai no formato do tipo (`postgresql://…`, `mysql://…`, `mssql://…`, `redis://…`, `mongodb://…`, `sqlite:///…`, JDBC do Databricks); a senha, quando entra, vai codificada em porcentagem. A string do Mongo, sem a senha, tem a senha tirada de dentro dela (o resto — hosts, `authSource`, opções — fica igual).

### Descobrir conexões nos arquivos .env
Ao abrir **Nova conexão**, o DBaser lê os arquivos `.env` do projeto aberto e mostra o que achou em **Encontradas neste projeto**, com a origem de cada uma (`.env (DATABASE_URL)`). Cada cartão tem **Revisar** (abre o formulário preenchido, para conferir, testar e salvar) e **Adicionar** (cria na hora, com o nome sugerido). O botão **Descobrir conexões** (lupa, na barra do painel) abre a mesma tela já nessa parte, e **Procurar de novo** relê os arquivos.

O que é reconhecido (em `.env`, `.env.local`, `.env.development`, `.env.production`, `.env.test`…; `.env.example`/`.sample`/`.template` ficam de fora):

| Padrão | Exemplo |
|---|---|
| Variável com **URL** de qualquer nome | `DATABASE_URL=postgres://app:pw@db:5432/loja`, `REDIS_URL`, `MONGODB_URI`, `SQLALCHEMY_DATABASE_URI`, `DATABASE_URL=file:./dev.db` (Prisma/SQLite, relativo à pasta do .env) |
| Variáveis **soltas com prefixo** | `DB_HOST` `DB_PORT` `DB_USER`/`DB_USERNAME` `DB_PASSWORD`/`DB_PASS` `DB_NAME`/`DB_DATABASE`; `POSTGRES_*`, `MYSQL_*`, `MSSQL_*`, `REDIS_*`, `MONGO_*`; `PGHOST`/`PGUSER`/`PGPASSWORD`/`PGDATABASE`; Laravel (`DB_CONNECTION=mysql`) |
| **.env de Docker** sem servidor | `POSTGRES_USER` + `POSTGRES_PASSWORD` + `POSTGRES_DB`, `MYSQL_ROOT_PASSWORD` → `localhost` e porta padrão, com um aviso no cartão |

O tipo vem do esquema da URL, do prefixo, de `DB_CONNECTION`/`DB_TYPE`/`DB_DRIVER` ou da porta. Referências `${OUTRA}` e `${OUTRA:-padrão}`, `export`, aspas e comentários são entendidos. **Valores de exemplo** (`<host>`, `your-host`, `changeme`, `${DB_HOST}` sem valor) são ignorados, e a mesma conexão em vários arquivos vira **uma** entrada, com as várias origens. As **senhas lidas do .env ficam só na extensão**: não vão à página (os cartões mostram `usuário dev`, nunca a senha) e, ao salvar, vão direto para o cofre de segredos.

**Não** lê `docker-compose.yml`, `appsettings.json`, `application.properties` nem `config/database.yml`; só arquivos `.env*` (até 40 por projeto, de até 256 KB cada, fora de `node_modules`, `.git`, `dist`, `vendor` etc.). O `.env` que está no `.gitignore` é lido do mesmo jeito.

## A árvore de conexões

### Conectar e desconectar
A linha de cada conexão diz em que estado ela está:

| Estado | Como aparece |
|---|---|
| **Conectada** | ícone e nome em **verde**, ponto **●** à direita e a **versão do servidor** na descrição (`PostgreSQL 17.2`); o tooltip diz `Conectado · versão 17.2` |
| **Conectando** | ícone girando e `conectando…` |
| **Desconectada** | ícone normal e a descrição diz **onde** ela está (`MySQL · 127.0.0.1:3306`, `SQLite · app.sqlite`) |
| **Falhou ao conectar** | **!** vermelho; o tooltip traz o motivo (some quando conectar) |

- **O primeiro botão da linha** (aparece ao passar o mouse) alterna: **Conectar** (plugue) quando está desconectada e **Desconectar** (plugue solto) quando está conectada. **Conectar** abre a sessão e expande a conexão; **Desconectar** fecha a sessão e **fecha o item**, esquecendo o que ele tinha lido. Também estão no menu de contexto.
- Expandir uma conexão desconectada continua **conectando sozinha**, e uma consulta que precise da conexão também. Desconectar com uma consulta rodando **pergunta antes**.
- Os outros botões da linha: **Nova consulta SQL**, **Novo notebook**, **Atualizar conexão** (só conectada), **Fazer dump do banco…** (PostgreSQL, MySQL, SQL Server, SQLite e DuckDB) e **Editar conexão**. O menu de contexto tem esses e o resto (copiar string de conexão, remover, mover…).
- **Atualizar conexão** relê a árvore daquela conexão em todos os níveis e **mantém a sessão**: uma transação aberta, tabelas temporárias e um DuckDB em memória continuam. A conexão de arquivos é a exceção: ela reconecta, porque é aí que lê os arquivos.
- Se o **servidor derrubar** a sessão, o ponto some em até 5 s e a próxima ação reconecta sozinha. **Atualizar** (barra do painel) desconecta tudo e relê, mantendo a árvore aberta.

### O que a árvore mostra
Cada banco SQL ganha **pastas por tipo de objeto**, com a **contagem** na descrição; pasta sem nada aparece igual, sem número e sem seta. Tabelas mostram **linhas e tamanho**:

| Banco | O que há dentro |
|---|---|
| **PostgreSQL** | o banco (tamanho e o comentário que ele tem) → **Esquemas** *n* (os seus primeiro, `public` marcado **Padrão**, `information_schema` e `pg_catalog` por último, como **sistema**) e **Servidores Externos** → no esquema: **Tabelas**, **Tabelas externas**, **Visualizações**, **Visões materializadas**, **Procedimentos Armazenados**, **Funções** (com a assinatura: `dobro(x integer)` `→ integer`; cada sobrecarga é um item), **Sequências** e **Tipos** (enum, domínio, composto, intervalo) |
| **MySQL** | o banco (tamanho; **Padrão** no que a conexão abre; `information_schema`, `mysql`, `performance_schema` e `sys` por último, como **sistema**) → **Tabelas**, **Visualizações**, **Procedimentos Armazenados**, **Funções**, **Triggers** (`Before insert em clientes`) e **Eventos** (`a cada 1 day, enabled`) |
| **SQL Server** | o banco (tamanho; `master`, `model`, `msdb` e `tempdb` por último, como **sistema**) → esquema (`dbo` **Padrão**; `INFORMATION_SCHEMA` e `sys` por último, como **sistema**) → **Tabelas**, **Visualizações**, **Procedimentos Armazenados**, **Funções**, **Sequências**, **Tipos** (alias e de tabela) e **Triggers** (`After insert, update em clientes`); procedimentos e funções com os parâmetros no nome |
| **SQLite** | **Tabelas** (tamanho da tabela + índices), **Visualizações**, **Triggers** e **Tabelas do sistema** (`sqlite_schema` e as internas que o arquivo tiver: `sqlite_sequence`, `sqlite_stat1`…) |
| **DuckDB** | esquema (`main` **Padrão**; `information_schema` e `pg_catalog` por último, como **sistema**) → **Tabelas** (`~2 mil linhas`), **Visualizações** e **Sequências** |
| **MongoDB** | bancos → coleções e views (campos amostrados dos documentos); `admin`, `config` e `local` e as coleções `system.*` por último, como **sistema** |
| **Databricks** | catálogos → esquemas → tabelas e views; o catálogo `system` e o `information_schema` de cada catálogo por último, como **sistema** |
| Redis, arquivos (CSV/Parquet/Excel) | como antes: não têm esses objetos |

- **`~`** na frente do número de linhas é **estimativa do servidor** (`pg_class.reltuples` no PostgreSQL, InnoDB no MySQL, DuckDB); a contagem exata é um `SELECT count(*)`. No SQL Server vem de `sys.partitions` (sem `~`) e no SQLite **não há linhas**: `count(*)` leria a tabela inteira. O tooltip da tabela diz de onde vem o número. Tamanho: tabela + índices (+ TOAST/LOB onde existem).
- No PostgreSQL, o que veio de uma **extensão** (`pgcrypto` põe uma centena de funções em `public`) não entra em Funções nem em Tipos, e os tipos são os que você criou (enum, domínio, composto, intervalo — não os tipos de linha das tabelas nem os arrays).
- **Objetos do sistema** (bancos, esquemas e tabelas do próprio motor) vêm **depois dos seus**, marcados **sistema**, para dar para navegar em `information_schema.tables` ou `mysql.user` sem que eles atrapalhem. Abrem como os outros (colunas, prévia, aba de dados, definição de views e rotinas do sistema), mas a **aba de dados e o resultado editável ficam somente leitura** neles: altere o sistema pelo editor de consultas. O autocomplete e o diagrama ER continuam ignorando-os.
- O **autocomplete e o diagrama ER** continuam lendo a lista plana (tabelas direto sob o esquema/banco): as pastas são só da barra lateral. Abrir dados, prévia, comparar dados e o diagrama funcionam pelos mesmos nós de tabela de sempre.

### Organizar: pastas e ordem

As conexões podem ser agrupadas em **pastas** (e pastas dentro de pastas) e postas na ordem que você quiser — a ordem vale também nas listas de conexão (kernels dos notebooks, o seletor de conexão do editor). **Nova pasta** fica na barra de título da vista (e no menu de uma pasta, para uma subpasta); **arraste** conexões ou pastas (várias de uma vez com Ctrl/Shift+clique): soltas sobre uma pasta vão para dentro dela, sobre uma conexão ficam logo antes dela (na pasta dela), no espaço vazio vão para o topo. O menu de contexto também tem *Mover para pasta…* (pode criar a pasta na hora), *Mover para cima* / *Mover para baixo* e, numa pasta, *Nova conexão aqui* (a conexão nasce dentro dela), *Renomear pasta* e *Excluir pasta* — que não apaga nenhuma conexão: o que estava dentro vai para a pasta de cima. A pasta mostra quantas conexões tem; as pastas vêm antes das conexões.

### Ver definição
**Ver definição** (botão da linha ou menu de contexto) em **view, procedimento, função, trigger, sequência, tipo, evento e servidor externo** abre um **editor SQL novo, já ligado à conexão**, com o SQL que o banco guarda do objeto: `pg_get_functiondef`/`pg_get_viewdef` no PostgreSQL (e o `CREATE` montado para sequência, enum, domínio e tipo composto), `SHOW CREATE` no MySQL (com `USE banco;` na frente, senão o texto depende da sessão), `sys.sql_modules` no SQL Server (com `GO` no fim) e `sqlite_master`/`duckdb_views()` no SQLite e no DuckDB. É só editar e rodar para recriar o objeto, e os testes fazem exatamente isso: **recriam o objeto com o texto lido** e conferem que funciona. Tabelas não têm "Ver definição" (o DDL completo está no diagrama ER); objetos criptografados do SQL Server não têm texto para mostrar.

## O que escrever em cada editor

| Conexão | Linguagem do editor | Como a consulta é dividida |
|---|---|---|
| SQL (Postgres, MySQL, SQL Server, SQLite, DuckDB, arquivos, Databricks) | SQL | por `;` (SQL Server também por `GO`) |
| Redis | `Redis (DBaser)` | **uma linha = um comando**; `#` ou `//` começam comentário |
| MongoDB | JavaScript | **blocos separados por linha em branco**; `//` é comentário |

O **Ctrl+Enter** só vale em editores SQL, em editores criados por "Nova consulta" numa conexão, ou em arquivos que você ligou a uma conexão pela barra de status: um arquivo JavaScript comum nunca é sequestrado.

### Redis

Comandos como no `redis-cli`, com aspas e escapes (`SET "minha chave" 'valor com espaço'`, `\n`, `\xHH`). A resposta vira tabela conforme o comando: `HGETALL` → campo/valor, `ZRANGE … WITHSCORES` → membro/score, listas → `#`/valor, `INFO` → seção/chave/valor; `SCAN`/`HSCAN` mostram o próximo cursor. Uma resposta `OK` é mostrada como status, exceto em `GET` & cia, onde `OK` pode ser o valor guardado.

Árvore: bancos numéricos (com quantas chaves) → **pastas pelo separador `:`** → chaves com tipo e TTL. "Ver dados" numa chave usa o comando certo para o tipo (`GET`, `HSCAN`, `LRANGE`, `SSCAN`, `ZRANGE`, `XRANGE`).
`SUBSCRIBE`, `PSUBSCRIBE` e `MONITOR` não são suportados.

### MongoDB

Um shell no estilo `mongosh`, em JavaScript:

```js
db.cliente.find({ idade: { $gt: 18 } }, { nome: 1 }).sort({ nome: 1 }).limit(20)

use outro_banco
show collections

const ana = await db.cliente.findOne({ nome: "Ana" });
const pedidos = await db.pedido.countDocuments({ cliente: ana.nome });
({ nome: ana.nome, pedidos })          // o valor da ÚLTIMA expressão é o resultado
```

- Auxiliares: `ObjectId()`, `ISODate()`, `NumberLong()`, `NumberInt()`, `NumberDecimal()`, `UUID()`, `Timestamp()`, `BinData()`, `MinKey()`/`MaxKey()`; também `db.getSiblingDB()`, `db.getCollection()`, `db["nome-com-hífen"]`, `use`, `show dbs`, `show collections`.
- Cursores (`find`, `aggregate`) aceitam `sort`, `limit`, `skip`, `project`, `hint`, `batchSize`, `maxTimeMS`, `collation`, `explain`, `toArray`, `itcount`, `forEach`.
- Resultados viram tabela: colunas = campos de primeiro nível (`_id` primeiro), `ObjectId` como texto hex, datas em ISO, `Long`/`Decimal128` como texto sem perda, objetos e arrays como JSON na célula.
- A string de conexão (`mongodb://usuario:senha@…` ou `mongodb+srv://…`) vai **inteira para o cofre de segredos**.
- Cada bloco roda num script próprio: variáveis não passam de um bloco para o outro, e `use` vale só dentro do bloco.
- `toArray()` escrito por você lê até 100 000 documentos (acima disso, erro explicando); o resultado final é sempre limitado por `dbaser.maxRows`.

> **Segurança.** O script roda num contexto do `vm` sem `process`, `require` nem `eval`: isso protege contra **acidentes**, não é uma barreira de segurança. Um script malicioso consegue escapar (por exemplo, `db.getName.constructor("return process")()`), exatamente como no próprio `mongosh`, que executa JavaScript arbitrário. **Não execute scripts de origem desconhecida.**

### Databricks

Conexão por **token de acesso pessoal**, **login OAuth pelo navegador** ou **OAuth de máquina** (service principal): servidor (*Server hostname*), HTTP path do SQL warehouse, credencial, e catálogo/schema padrão opcionais. Árvore: catálogos → schemas → tabelas/views → colunas (Unity Catalog via `information_schema`; `hive_metastore` via `SHOW TABLES`/`DESCRIBE TABLE`).

**Estado real:** o usuário conectou com token num workspace real; os **testes automáticos** continuam sem workspace. O que eles verificam:
- a lógica do driver (tipos, `BIGINT`/`DECIMAL` exatos, limite de linhas, cancelamento, árvore, erros) contra um SDK de mentira que imita o `@databricks/sql`;
- que o SDK real carrega dentro do host do VS Code e que host inexistente falha na hora com mensagem clara;
- no SDK real: host inexistente leva ~30 s para falhar (por isso há checagem de DNS antes) e há retentativas por até 15 minutos com host/token errados (por isso há um limite de 60 s para conectar).

Sem cobertura automática: o formato exato de cada tipo devolvido, o comportamento de um warehouse desligado e o `hive_metastore`. Se algo vier estranho (datas/timestamps, decimais, consultas longas), é aí que olhar.
**OAuth:** os dois modos só têm teste com o SDK de mentira (opções passadas ao SDK, validações, tempo de espera); o login pelo navegador e o OAuth de máquina **não foram exercitados num workspace real**. O token do login pelo navegador fica só em memória: novo login a cada sessão do VS Code.
Limitações conhecidas: o SDK devolve cada linha como objeto, então **colunas de mesmo nome se fundem** (o driver avisa; use `AS`).

### Databricks: formas de autenticar

`Como autenticar`: **token pessoal** (padrão), **login pelo navegador** (OAuth do usuário: abre o navegador e espera até 5 min) ou **OAuth de máquina** (service principal: client ID + secret).

## Aba de dados da tabela

Em PostgreSQL, MySQL, SQL Server, SQLite, DuckDB e arquivos, **Abrir dados** (botão da tabela na árvore) abre a tabela **numa aba do editor**, com filtro, ordem e páginas no servidor, edição e navegação por chave estrangeira. (**Prévia no painel** continua existindo: um `SELECT` rápido, só leitura, no painel inferior. O Databricks só tem a prévia; o MongoDB e o Redis também abrem na aba de dados: veja [MongoDB e Redis na aba de dados](#mongodb-e-redis-na-aba-de-dados).)

| Ação | Como |
|---|---|
| **Filtrar** | campo no topo: a condição do `WHERE` (`id > 10 AND nome LIKE 'A%'`), **Enter** aplica. Erro do banco aparece embaixo, sem apagar a grade |
| **Ordenar** | clique no cabeçalho: crescente → decrescente → nada; **Shift+clique** soma colunas. Sem ordem escolhida, lê pela chave primária (páginas estáveis) |
| **Paginar** | ◀ ▶; tamanho = `dbaser.previewRows` (200), que o botão **Por página** muda na hora (outro valor ou todas) — ver [Quantas linhas trazer](#quantas-linhas-trazer) |
| **Editar** | **duplo clique** abre o valor que já está na célula, com o cursor **onde você clicou** (ajuste pontual: nada fica selecionado, então digitar não apaga o resto); **Enter** ou **F2** abrem com o cursor no fim; **digitar** com a célula selecionada começa um valor novo; **Delete** põe NULL (com um intervalo selecionado, em todas as células dele de uma vez); **Enter/Tab** confirmam, **Esc** cancela. Valor com quebras de linha abre inteiro (a célula cresce até 10 linhas; **Shift+Enter** põe uma quebra nova). O botão **⤢** ao lado do editor leva o texto para o [painel de valor](#painel-de-valor-a-linha-inteira-texto-longo-e-json). Coluna com **lista de valores permitidos** abre a lista junto do editor — ver [Valores permitidos](#valores-permitidos-enum-e-check-em-lista) |
| **Inserir / excluir** | **+ Linha**; **Excluir** (linha da célula, ou as selecionadas pelo número da linha; Ctrl/Shift estendem). Linha nova pode ser removida antes de salvar |
| **Salvar** | botão ou **Ctrl+S**: tudo numa **transação** — se qualquer comando falhar (FK, UNIQUE, linha que sumiu), **nada é gravado** e o que você digitou continua na tela. **Descartar** limpa as pendências |
| **Chave estrangeira** | o **ícone de relacionamento** na célula (ou **Alt+F12**) **espia** o registro apontado num painel sobre a própria grade — ver [Espiar o registro de uma chave estrangeira](#espiar-o-registro-de-uma-chave-estrangeira); **Ctrl+clique** abre a tabela referenciada já filtrada naquele registro, numa aba; botão direito → *Espiar o registro referenciado* / *Ir para o registro referenciado* / *Registros que referenciam* (o caminho de volta, de PK para as tabelas filhas) |
| **Menu de contexto** | editar, NULL, ver valor, copiar célula/seleção/linha (JSON), [**Copiar como** e **Exportar**](#copiar-como-e-exportar-só-o-que-você-escolheu) (recorte × formato), FK, inserir, excluir |

#### Valores permitidos (ENUM e CHECK em lista)
Uma coluna que só aceita os valores de uma lista mostra essa lista **logo abaixo do editor da célula** (ou acima, perto do fim da janela), como se escolhe um ENUM em outros clientes: o valor atual vem destacado e marcado com ✓, e **NULL** vem por último quando a coluna aceita. **↑/↓** (e PageUp/PageDown) andam, **Enter**, **Tab** ou um **clique** escolhem, **Esc** cancela. **Digitar filtra** a lista ("contém", sem diferenciar maiúsculas; digitar com a célula selecionada já filtra); se nada bate, **Enter grava o que foi digitado** — quem valida continua sendo o banco. A dica do cabeçalho lista os valores. Vale na aba de dados, no resultado de consulta editável e nas saídas de notebook (onde a saída cresce enquanto a lista está aberta).

De onde a lista vem:
- **MySQL/MariaDB**: colunas `ENUM(...)` e restrições `CHECK` (as `NOT ENFORCED` ficam de fora). Colunas `SET` (vários valores de uma vez) continuam texto livre.
- **PostgreSQL**: tipos enum (também domínio sobre enum), domínios com `CHECK (VALUE IN (...))` e os `CHECK` da tabela.
- **SQL Server**: restrições `CHECK` ativas. O SQL Server guarda `IN ('a', 'b', 'c')` como `c OR b OR a`; a lista volta à ordem escrita.
- **SQLite**: os `CHECK` do `CREATE TABLE` (o SQLite não tem ENUM).
- **DuckDB**: tipos `ENUM` e restrições `CHECK`.
- **MongoDB**: o validador da coleção — `enum` do `$jsonSchema` e `{ campo: { $in: [...] } }` (campos do primeiro nível, texto e números).

Um `CHECK` vira lista só quando é exatamente isso: `col IN (...)`, `col = 'a' OR col = 'b'` (com `OR col IS NULL`), `col = ANY (ARRAY[...])`; duas listas da mesma coluna ficam com os valores que as duas aceitam. O resto (`lower(col) IN (...)`, `NOT IN`, comparações, duas colunas no mesmo `OR`) deixa a coluna como texto livre.

Regras de segurança da edição:
- As linhas são identificadas pela **chave primária** (os valores *originais*, mesmo que você tenha editado a própria chave). **Tabela sem PK, view e arquivos abrem somente leitura**, com o motivo.
- Cada `UPDATE`/`DELETE`/`INSERT` precisa afetar **exatamente 1 linha**; senão a transação é desfeita (avisa "a linha não existe mais" se outra sessão a mudou ou apagou).
- Colunas binárias, calculadas (GENERATED/computed/rowversion) e arrays não são editáveis. Números são enviados como números (inteiros de 64 bits sem perda); o resto, como literal de texto escapado pelo dialeto do banco (`E'…'` no Postgres, hexadecimal no MySQL quando há barra invertida, `N'…'` no SQL Server).
- Recarregar/ordenar/paginar com alterações pendentes **pergunta antes de descartar**. Fechar a aba descarta as pendências sem perguntar.
- Valores vazios: em coluna de texto, vazio é texto vazio; em número/data/UUID/JSON, vazio é NULL (e é erro em coluna NOT NULL). Decimais usam ponto.

### MongoDB e Redis na aba de dados
**Abrir dados** numa **coleção** do MongoDB ou numa **chave** do Redis abre a mesma aba e a mesma grade (duplo clique para editar, **+ Linha**, **Excluir**, **Salvar**, **Descartar**, filtro, ordem e páginas). A **Prévia no painel** continua só leitura.

**MongoDB** — cada documento é uma linha e os campos de primeiro nível são as colunas (`_id` primeiro e fixo; objeto e lista aparecem como JSON; campo ausente aparece como NULL).
- **Editar célula** grava um `updateOne({ _id }, { $set })`. O que você digita vira o **tipo que o campo já tem**: ObjectId, data (ISO), Long, Decimal128, UUID, int, double (um double continua double mesmo com valor inteiro), bool e texto. Um número que não cabe em 32 bits vira Long, sem perder precisão. Valor inválido (ObjectId malformado, data que não existe, `abc` num int) é recusado **antes de gravar**, com o nome do campo, e nada do conjunto é aplicado.
- **Objeto e lista**: edite o JSON na célula (ou no painel de valor). O que você **não mexeu volta com o tipo original** (um ObjectId ou uma data dentro do objeto continuam ObjectId e data); o que você trocou e era desses tipos é convertido de volta pelo tipo antigo.
- **+ Linha** faz `insertOne` (o `_id` em branco é gerado pelo servidor; digitado, segue o tipo da coluna); **Excluir** faz `deleteOne`. **Definir como NULL** grava `null` (não remove o campo).
- **Filtro** é um objeto do MongoDB com a sintaxe do shell: `{ idade: { $gt: 18 } }`, `{ _id: ObjectId("…") }`, `{ criado: { $gte: ISODate("2024-01-01") } }`, `/regex/`. A ordem desempata por `_id`, então as páginas não repetem nem pulam documentos.
- Ficam **somente leitura**: views, o `_id`, campos binários/regex/timestamp, e nomes de campo com ponto ou `$`. O documento é achado pelo `_id` mesmo quando ele é número ou texto.

**Redis** — cada tipo de chave vira uma tabela:

| Tipo | Colunas | Editar | Inserir | Excluir |
|---|---|---|---|---|
| **string** | `value` | o valor (**o TTL é mantido**) | — | — |
| **hash** | `field`, `value` | o valor; o nome do campo (renomeia) | `HSET` | `HDEL` |
| **lista** | `index`, `value` | o item (`LSET`) | `RPUSH` (no fim) | por posição (vários de uma vez) |
| **conjunto** | `member` | o membro (renomeia) | `SADD` | `SREM` |
| **conjunto ordenado** | `member`, `score` | a pontuação; o membro (mantém a pontuação) | `ZADD` (pontuação em branco = 0) | `ZREM` |
| stream, JSON | — | somente leitura | | |

- **A gravação é conferida**: antes de aplicar, o DBaser confere no servidor que o item ainda é o que foi lido (o item da posição 3 da lista, o valor do campo, o membro) e roda tudo num `MULTI`/`EXEC` com `WATCH`. Se outra sessão mexeu na chave, **nada é gravado** e o que você digitou continua na tela.
- O aviso sob a barra diz o tipo, o número de elementos e o **TTL** da chave. O **filtro** é um texto que o campo, o valor ou o membro contém.
- Lê até **10 000 elementos** por chave (o aviso diz quando há mais; a ordenação e o filtro valem para esses). Chave com valores **binários** (que não são texto UTF-8) fica somente leitura, para a edição não corrompê-los.

### Espiar o registro de uma chave estrangeira
Numa aba de dados — e no resultado de uma consulta que lê **uma tabela só**, no painel inferior e nas saídas de notebook (ver o último item) — uma célula de **chave estrangeira com valor** mostra um **ícone de relacionamento** (três nós ligados) quando o mouse está nela ou quando ela está selecionada. A dica do ícone é a consulta equivalente (`Relacionamento: select * from clientes where id = 4`). **Clicar no ícone** (ou **Alt+F12** na célula, ou *Espiar o registro referenciado* no botão direito) abre um **painel flutuante logo abaixo da linha**, com o registro da outra tabela — colunas com tipo e o registro — **sem abrir outra aba nem perder o lugar na grade**. Enquanto o painel está aberto o ícone dele fica **destacado**, e **clicar nele de novo** (ou Alt+F12 de novo) **fecha** o painel — o mesmo dentro de um painel, para o painel de baixo.

- **Dentro do painel**, as colunas que também são chave estrangeira têm o mesmo ícone e abrem **outro painel** embaixo (até 5 níveis: *item de pedido → pedido → cliente → …*). **Esc** fecha o mais fundo; **✕** fecha o painel e os de dentro; **Abrir na aba** abre aquela tabela numa aba de dados, já filtrada no registro.
- O painel **acompanha a linha** quando a grade rola (e some quando ela sai da tela), abre **para cima** se embaixo não couber, e a grade segue usável: dá para selecionar e editar as linhas de cima enquanto ele está aberto. Uma página nova (ordenar, filtrar, paginar, recarregar) fecha os painéis.
- Funciona com **chave composta** (o ícone aparece em todas as colunas da chave e o painel mostra a condição inteira), e com valor **ainda não salvo**: digitou um id e quer saber se ele existe antes de gravar? Espie. Se a linha não existir, o painel diz *Nenhum registro em … com id = …* em vez de ficar calado.
- Se a coluna está em **mais de uma** chave estrangeira, o ícone usa a primeira com valores e o botão direito lista todas.
- O painel é **somente leitura** (para editar, *Abrir na aba*), traz até 20 linhas e lê com uma consulta por registro (a mesma de *Ir para o registro referenciado*); a tabela de destino é lida uma vez e reaproveitada por alguns segundos. Vale onde há aba de dados (PostgreSQL, MySQL, SQL Server, SQLite, DuckDB).
- **Em resultados de consulta** (painel inferior e saídas de notebook) aparecem o mesmo ícone, painel e menu do botão direito (*Ir para o registro referenciado*, *Registros que referenciam*, **Ctrl+clique**) quando a consulta é um `SELECT` simples de **uma tabela** — a mesma análise de [editar um resultado de consulta](#editar-um-resultado-de-consulta) — e **todas as colunas da chave estão no resultado**. A chave primária não é necessária para isso: `select cliente_id from pedidos` já espia o cliente. A prévia da tabela no painel também tem. Colunas renomeadas com `AS` ou calculadas, junções, `UNION` e agrupamento não levam a relação.

### Abrir um arquivo de dados pelo Explorer

Botão direito num arquivo Parquet, CSV, TSV, Excel ou JSON (`.json`, `.jsonl`, `.ndjson`) no Explorer do VS Code → **Abrir com o DBaser**. O arquivo abre nesta mesma aba, só leitura: filtro, ordem, páginas, copiar e exportar. Vários arquivos selecionados abrem um em cada aba. **Nenhuma conexão entra na árvore**: quem lê o arquivo é um DuckDB temporário, em memória, que vai embora com a aba.

- Quando o arquivo muda no disco (um notebook gravou de novo), a aba **relê**, com o mesmo filtro e a mesma ordem.
- Um arquivo do Excel abre na primeira planilha; com mais de uma, o botão **Escolher planilha…**, no alto do editor, abre as outras.
- Para um tipo abrir com o DBaser **por padrão** ao clicar nele: botão direito → **Abrir Com…** → *Configurar editor padrão*. Essa lista tem o DBaser também para `.txt`.
- Para escrever SQL sobre arquivos, ou cruzá-los, crie uma conexão de **Arquivos** ([Criar e editar conexões](#criar-e-editar-conexões)).

Um **banco em arquivo** abre na conexão dele: SQLite (`.sqlite`, `.sqlite3`, `.db`, `.db3`, `.s3db`) e DuckDB (`.duckdb`, `.ddb`, `.db`). Se já existe uma conexão com o arquivo, **Abrir com o DBaser** vai até ela na árvore e conecta; se não existe, cria uma com o nome do arquivo. Um `.db` pode ser dos dois tipos: o DBaser olha o conteúdo, e avisa quando não é nenhum.

## A grade: colunas, seleção, busca e painel de valor

Tudo abaixo vale para o painel de resultados, para a aba de dados **e** para as saídas de notebook.

### Larguras e ordem das colunas
- **Arraste a borda direita do cabeçalho** para redimensionar a coluna (de 48 a 2400 px). A linha-guia acende ao passar o mouse; soltar a alça **não ordena** a coluna.
- **Duplo clique na borda** ajusta a coluna ao conteúdo: o maior valor entre as linhas carregadas (até 3000), o nome (com a marca PK) e o tipo, até 1000 px.
- **Arraste o cabeçalho** para mover a coluna: um fantasma segue o mouse e uma barra mostra onde ela vai cair (a grade rola sozinha perto das bordas). Menos de 5 px é só um clique (ordena).
- **Botão direito no cabeçalho**: *Ordenar crescente/decrescente*, *Tirar a ordenação desta coluna*, *Filtrar esta coluna…*, *Limpar o filtro desta coluna*, *Ajustar esta coluna / todas ao conteúdo*, *Restaurar larguras automáticas*, *Restaurar a ordem das colunas* e *Copiar nome da coluna*.
- Larguras e ordem **ficam enquanto as colunas forem as mesmas** (mesmos nomes e tipos, na mesma ordem): rodar a consulta de novo, ordenar, filtrar, paginar e recarregar a aba não as desfazem; outra consulta recomeça no automático. Valem só para o que está aberto (não ficam gravadas). **Copiar tudo**, copiar uma seleção e **Exportar** seguem a ordem das colunas que está na tela.

### Ordenar o resultado de uma consulta
Clique no cabeçalho: crescente → decrescente → original; **Shift+clique** soma colunas (a segunda desempata a primeira). No resultado de uma consulta a ordenação é **feita aqui, nas linhas carregadas** (o banco não é consultado de novo); se o resultado foi cortado por `dbaser.maxRows`, o aviso lembra que a ordem vale só para essas linhas. Números comparam pelo **valor** (`9` antes de `10`, decimais e inteiros de 64 bits exatos), texto na ordem natural (`item 2` antes de `item 10`) e **NULL fica sempre no fim**, nos dois sentidos. Rodar a mesma consulta de novo mantém a ordenação. **Exportar** leva as linhas na ordem que está na tela. (Na aba de dados a ordenação continua no servidor.)

### Filtrar por coluna
Clique no **funil** no cabeçalho da coluna (ou botão direito no cabeçalho → **Filtrar esta coluna…**). Abre uma lista com os valores diferentes da coluna, quantas linhas têm cada um, e uma caixa para digitar.
- **Digite** para reduzir a lista e a grade ao mesmo tempo. O texto pode ser uma expressão regular (`sao|bel`, `^2024-07`, `\d{5}`) ou texto simples; não diferencia maiúsculas, e `sao` também acha `São`.
- **Desmarque** um valor para esconder as linhas dele.
- **Limpar** desmarca tudo, e aí fica só o que você marcar. O texto passa a apenas procurar na lista, então dá para marcar valores achados em buscas diferentes. Sem nada marcado, aparecem todas as linhas. **Selecionar todos** marca o que está na lista.
- **Teclado**: as setas andam na lista e **Enter** marca o valor destacado; sem nenhum destacado, **Enter** fecha a lista. **Esc** também fecha. O filtro continua valendo.
- `NULL` e texto vazio aparecem na lista como qualquer outro valor.

Filtros em várias colunas se somam, e cada lista só mostra os valores que sobraram dos outros. As colunas filtradas ficam com o funil preenchido, o contador mostra `12 de 200 linhas`, e **Limpar filtros** tira todos.

O filtro vale para as linhas **carregadas**: o banco não é consultado de novo. Se o resultado foi cortado pelo limite, um aviso diz isso. Na aba de dados ele filtra a página atual; para a tabela toda, use o filtro acima da grade. Copiar, buscar, os totais da seleção e **Exportar** seguem o filtro. Rodar a mesma consulta de novo mantém os filtros; outra consulta começa sem eles. Com alterações não salvas, salve ou descarte antes de filtrar.

### Selecionar várias células
**Arraste** o mouse, **Shift+clique** ou **Shift+setas**. Para selecionar tudo, clique no **canto superior esquerdo** da grade ou use **Ctrl+A**. A barra embaixo mostra a **contagem** (e quantas são nulas) e, se houver números, a **soma, média, mínimo e máximo** — com aritmética **exata** (inteiros de 64 bits e `numeric` não passam por ponto flutuante: `0.1 + 0.2` dá `0.3`). Só entram na conta números de verdade (colunas numéricas); o resto conta como célula. Clique num número da barra para copiá-lo. **Ctrl+C** copia a seleção como planilha (tabulação), no padrão que cola direto no Excel; as linhas escolhidas pelo **número** vão inteiras. As células copiadas **acendem por um instante** quando a cópia foi feita, também com **Copiar tudo**, **Copiar como** e no painel de valor. O menu de contexto também copia **com cabeçalhos**. Na aba de dados, **Delete** com um intervalo põe NULL em todas as células editáveis que aceitam NULL.

### Buscar nas células
**Ctrl+F** (ou o botão **Buscar**) abre uma faixa de busca acima da grade: destaca todos os achados, mostra `3 de 12`, **Enter** / **Shift+Enter** vão para o seguinte/anterior (selecionando a célula), **Aa** diferencia maiúsculas, **.\*** usa expressão regular (inválida avisa sem quebrar), **Esc** fecha. Procura no **texto que aparece** nas linhas carregadas (na aba de dados, a página atual — para o resto use o filtro do servidor); inclui as alterações ainda não salvas e acha `NULL` pelo texto "NULL". Acompanha a ordenação e as edições.

### Painel de valor: a linha inteira, texto longo e JSON
**Alt+Enter**, o botão **Valor**, o menu de contexto, ou **duplo clique** numa célula que não se edita (resultado de consulta, somente leitura) abrem um painel ao lado com **todas as colunas da linha selecionada** (nome, tipo e valor, na ordem da grade), que acompanha a seleção: clique numa célula ou no número da linha. A coluna selecionada fica destacada e mostra o valor **inteiro**; as outras, até 4 linhas. **Clique numa coluna do painel** para selecioná-la. Texto vem com quebras de linha e contagem de caracteres/linhas/bytes; **JSON** (objeto/array do banco, ou texto que é um documento JSON) vem **formatado e colorido** — e um texto JSON é reindentado **sem reler os números**, então `12345678901234567890` e `1.50` ficam como estão. **Copiar valor** leva o da coluna selecionada como está e **Copiar formatado** o JSON indentado. Acima de 200 mil caracteres o painel mostra o começo com aviso (Copiar valor leva tudo). Num notebook, uma saída baixa cresce enquanto o painel está aberto. A divisória entre a grade e o painel arrasta.

O botão **JSON** mostra a linha inteira como um objeto JSON, com as colunas na ordem da grade e a selecionada destacada; **Copiar JSON** leva esse texto. O painel continua em JSON quando você muda de linha, até clicar no botão de novo.

Na aba de dados, as colunas com alteração não salva têm um ponto, e **Editar** transforma o painel num editor de várias linhas para a coluna selecionada: **Ctrl+Enter** aplica, **Esc** desiste; o valor é validado pelo tipo da coluna (inteiro inválido, JSON inválido: a mensagem aparece no painel e o texto fica). JSON de coluna `json/jsonb` abre formatado e é gravado compacto; sem mexer no texto nada vira alteração.

### Quantas linhas trazer
O botão **Limite: 200 ▾** (ao lado do contador, na barra da grade) escolhe quantas linhas a consulta traz. O padrão é **200** (`dbaser.maxRows`), que vale também para os notebooks.
- **Menu**: 100, 200, 500, 1.000, 5.000, 10.000, 50.000, **Outro valor…** (pede o número; aceita `500`, `1.000` ou `todas`) e **Todas as linhas**. O valor atual vem com ✓; um valor digitado (300, por exemplo) entra na lista, no lugar certo.
- **Resultado cortado**: quando a consulta tem mais linhas que o limite, o contador mostra **`200+ linhas`** em destaque e o aviso embaixo diz que há mais no banco; clicar no `200+` abre o mesmo menu. É exato: o banco devolve uma linha a mais só para saber se existe mais, então um resultado de exatamente 200 linhas **não** é marcado como cortado.
- **Escolher um limite grava a configuração e repete a consulta na hora**, só quando precisa: se o resultado já veio inteiro e o limite novo cabe, o banco nem é consultado. A consulta só é repetida se **apenas lê** (`SELECT`/`WITH` sem escrita, em bancos SQL). `INSERT … RETURNING`, DDL, Redis e MongoDB **nunca são repetidos**: o limite é gravado, um aviso explica, e ele vale na próxima execução. A repetição não entra no histórico.
- **Todas as linhas** vai até `dbaser.allRowsLimit` (100 000 000): o mesmo máximo do "Outro valor…". Todas ficam na memória do VS Code e da grade, então em tabelas muito grandes o limite real é a memória disponível: diminua a configuração se um `SELECT *` sem `WHERE` puder esbarrar nisso. Se passar dele, o aviso diz que foi o teto e como mudar. Nas configurações, `dbaser.maxRows` = `0` significa "todas".
- Na **aba de dados** o botão vira **Por página: 200 ▾** e muda o tamanho da página (`dbaser.previewRows`), recarregando a página 0 (e perguntando antes de descartar alterações pendentes). "Todas" = tudo numa página só, até o teto.
- **Exportar** um resultado cortado pergunta se leva **só as linhas carregadas** ou **todas** (repete a consulta, na ordem original e sem os filtros das colunas, até `dbaser.exportMaxRows`).
- Se o projeto (`.vscode/settings.json`) já define o valor, o botão grava lá: a configuração do projeto vence a do usuário, e gravar no usuário não mudaria nada.

### Copiar como e exportar só o que você escolheu
**Botão direito** numa célula → **Copiar como** ou **Exportar**. Os dois abrem primeiro o **recorte** e depois o **formato**:

| Recorte | O que leva |
|---|---|
| **Células selecionadas (n)** | só o retângulo marcado, com as colunas que você marcou |
| **Linhas selecionadas (n)** | as linhas **inteiras** onde há células marcadas — ou as que você escolheu pelo número da linha (Ctrl/Shift), mesmo salteadas |
| **Todas as linhas (n)** | tudo o que está carregado e passa nos filtros das colunas (na aba de dados, a página atual; ao **exportar**, a pergunta de sempre: página ou tabela inteira) |

Sai **do jeito que está na tela**: colunas na ordem em que você as arrastou, resultado na ordem escolhida e, na aba de dados, com as alterações ainda não salvas. **Copiar como** põe o texto na área de transferência e avisa na barra de status (`3 linhas × 2 colunas copiadas como Markdown`); **Exportar** grava o mesmo texto num arquivo, só perguntando onde.

| Formato | Copiar | Exportar | O que sai |
|---|:-:|:-:|---|
| Texto, sem / com cabeçalhos | ✔ | | tabulação entre colunas: cola direto numa planilha |
| Lista separada por vírgulas | ✔ | | todos os valores, linha por linha, sem aspas, NULL some: `4712, 1345, 5432` |
| CSV | ✔ | ✔ | RFC 4180, separador de `dbaser.csv.delimiter` |
| JSON / JSON compacto | ✔ | ✔ | lista de objetos, indentada ou numa linha só |
| Markdown | ✔ | ✔ | tabela GFM com as colunas alinhadas, números à direita, `\|` escapado, quebra de linha vira `<br>` |
| HTML / HTML estilizado | ✔ | ✔ | `<table>`; o estilizado leva os estilos embutidos (borda, cabeçalho, linhas alternadas) e cola bem em e-mail e documentos |
| XML | ✔ | ✔ | um `<row>` por linha e um elemento por coluna (nome que não é um nome de elemento vira um válido, com o original em `name="…"`); NULL vira `null="true"` |
| SQL INSERT | ✔ | ✔ | um `INSERT` por linha (ver abaixo) |
| SQL IN | ✔ | ✔ | a condição `coluna IN (...)` (ver abaixo) |
| Excel, Parquet | | ✔ | iguais aos do botão **Exportar…** (tipos preservados) |

- **NULL**: em CSV e texto fica vazio (padrão de planilha); em Markdown e HTML aparece escrito `NULL`, para não se confundir com texto vazio.
- **SQL INSERT** usa as aspas e os literais **do banco da conexão** (crase no MySQL, `[colchetes]` e `N'…'` no SQL Server, `E'…'` no PostgreSQL quando há barra invertida); número sai sem aspas pelo tipo da coluna, e texto com apóstrofo ou tentativa de escapar do literal sai escapado. A tabela é a da aba de dados ou, num resultado de consulta, a do `FROM` quando é **uma só** (sem junção nem subconsulta em outra tabela); senão o DBaser **pergunta o nome** (`esquema.tabela`, lembrando a última resposta) e a barra de status diz em qual tabela foi. Só as colunas do recorte entram.
- **SQL IN** com uma coluna: `"id" IN (3, 1, 2)`, sem repetidos, na ordem em que aparecem; NULL nunca casa com `IN`, então vira `("id" IN (1, 2) OR "id" IS NULL)`. Com **várias colunas** não existe um `IN` que valha em todos os bancos: sai uma combinação por linha, ligadas por `OR` (`("a" = 1 AND "b" = 'x') OR (…)`), também com `IS NULL` onde houver NULL. O resultado já vem entre parênteses quando tem `OR`, então cola depois de um `AND` sem mudar o sentido.

### Enquanto a consulta roda, e comandos que não devolvem tabela

Enquanto uma consulta roda — no painel de resultados **e** numa saída de notebook — a grade mostra um **placeholder**: uma barra animada, o **tempo decorrido** (`3.2 s`, `42 s`, `1 min 05 s`), o **comando** que está rodando (e *Executando o comando 2 de 3…* num script) e um botão **Cancelar**. Assim uma consulta longa nunca é um painel em branco. No notebook, as saídas já prontas da célula continuam na tela enquanto o comando seguinte roda.

Um comando que não devolve tabela (INSERT, UPDATE, DELETE, DDL…) mostra a mensagem de sucesso (`3 rows affected.`) **e o comando que foi executado**, embaixo dela, numa caixa que mantém as quebras de linha (com *Copiar o comando*). É igual no painel e nas saídas de notebook, o que ajuda quando um script tem vários comandos e só o último resultado aparece.

### Editar um resultado de consulta

Um resultado de consulta é **editável** quando a consulta lê **uma tabela só** e traz a **chave primária inteira** da tabela: `select * from users`, `select id, name from users where age > 30 order by name`, `select u.id, u.name from users u`. A grade passa a funcionar como a aba de dados: duplo clique (ou Enter/F2/digitar direto), **NULL**/**DEFAULT**, **+ Linha**, **Excluir**, **Salvar** (uma transação, tudo ou nada; cada UPDATE/INSERT/DELETE precisa afetar exatamente uma linha) e **Descartar**. Depois de salvar, a consulta **roda de novo** (mesmo limite de linhas; não vai para o histórico) e a grade mantém a rolagem, as larguras e a ordem das colunas.

- Só as colunas que vêm direto da tabela são editáveis; uma coluna calculada ou renomeada (`upper(name)`, `name AS nome`) fica só leitura. A linha nova só preenche as colunas do SELECT (as outras recebem o padrão), e **+ Linha** fica desligado se faltar no SELECT uma coluna NOT NULL sem padrão.
- **Não edita**, sem avisar, porque não é uma leitura simples de uma tabela: junções, `UNION`, `GROUP BY`/`HAVING`/`DISTINCT`, agregações, funções de janela, subconsulta ou CTE como origem, e o que não é `SELECT`. Quando **é** uma leitura simples de uma tabela mas não dá para editar, a grade diz o motivo: *Para editar estas linhas, inclua no SELECT a(s) coluna(s) da chave primária (id)*, tabela sem chave primária, uma view, um arquivo.
- Com alterações pendentes, **ordenar fica bloqueado** (salve ou descarte antes) e mudar o limite de linhas pergunta antes de descartá-las.
- PostgreSQL, MySQL/MariaDB, SQL Server, SQLite e DuckDB, no painel de resultados **e nas saídas de notebook**. Resultados de MongoDB e Redis não editam (use a aba de dados). Um nome de tabela sem esquema é resolvido como o banco faz (search_path, banco atual, esquema padrão); a descrição da tabela é lida do catálogo uma vez e guardada por ~20 s por conexão.

## Exportar

Botão **Exportar…** (painel de resultados e abas de dados) ou o comando **DBaser: Exportar resultado**: **CSV**, **Excel (.xlsx)**, **Parquet**, **JSON** (indentado ou compacto), **Markdown**, **HTML** (simples ou estilizado), **XML**, **SQL INSERT** e **SQL IN**. Para exportar só uma parte (células ou linhas selecionadas) ou escolher o formato direto, use o menu de contexto: [Copiar como e exportar só o que você escolheu](#copiar-como-e-exportar-só-o-que-você-escolheu).
- Na aba de dados você escolhe **a página atual** ou **todas as linhas** (com o filtro e a ordem atuais, até `dbaser.exportMaxRows` = 1 000 000, com aviso se cortar). No painel, exporta as linhas que estão lá; se o resultado foi cortado no limite (`dbaser.maxRows`) e o comando só lê, pergunta se leva **só as carregadas** ou **todas** (repete a consulta, até `dbaser.exportMaxRows`), e o aviso final diz quando saiu cortado. Sai **do jeito que está na tela**: colunas na ordem em que você as arrastou e, no painel, as linhas na ordem escolhida. Com [filtros nas colunas](#filtrar-por-coluna), só as linhas que passam neles vão para o arquivo e o aviso final diz quantas; **todas as linhas** ignora esses filtros.
- **CSV**: RFC 4180 (aspas dobradas, quebras de linha preservadas, NULL vazio); marcado como UTF-8 (BOM) para o Excel mostrar os acentos certos (`dbaser.csv.bom` desliga a marca); separador em `dbaser.csv.delimiter` (`,` `;` ou tabulação). O Excel separa as colunas pelo separador da região do Windows: com vírgula decimal (português, alemão…) é o `;`, e um CSV com `,` abre numa coluna só.
- **Parquet e Excel** passam pelo DuckDB embutido e **mantêm os tipos** (inteiro de 64 bits, decimal exato, booleano, data, timestamp). Se alguma coluna tiver um valor que não cabe no tipo declarado, só ela cai para texto — nunca vira NULL em silêncio. Excel precisa da extensão `excel` do DuckDB (baixada na primeira vez).
- **JSON**: lista de objetos; inteiros de 64 bits e decimais continuam como texto (é como chegam, sem perda). Colunas repetidas ganham `_2`, `_3`.

## Dump do banco

**Fazer dump do banco…** (o botão na linha da conexão, ou botão direito na conexão, num banco ou num esquema) grava um **script SQL** com a estrutura e os dados, sem depender de `pg_dump`, `mysqldump` ou qualquer programa instalado, e usa a conexão como ela é (inclusive o túnel SSH). Vale para **PostgreSQL, MySQL/MariaDB, SQL Server, SQLite e DuckDB**.

Na linha de uma conexão com um servidor de vários bancos (MySQL, SQL Server, PostgreSQL com todos os bancos), pergunta antes **qual banco**.

Perguntas, nesta ordem (as janelas **não fecham ao trocar de foco**):
1. **O que incluir**: estrutura e dados (padrão), só a estrutura, ou só os dados (INSERTs para tabelas que já existem).
2. **Quais tabelas e views** (todas marcadas; a caixa de pesquisa filtra). Views entram só com a estrutura.
3. **Extras**: funções, procedimentos, tipos e sequências · triggers · permissões (GRANT/DENY e dono; desligado por padrão, porque dá erro ao restaurar num servidor sem esses usuários) · apagar (DROP) o que já existe antes de criar · compactar em `.sql.gz`.
4. **Onde salvar** (o DBaser lembra a última pasta).

Uma barra de progresso mostra a tabela e o total de linhas e tem **Cancelar** (o arquivo parcial é apagado). No fim: *Abrir* ou *Mostrar na pasta*. **Enquanto o dump roda, a conexão fica ocupada** (outras consultas nela esperam). Lê 300 mil linhas (24 MB de script) em menos de 1 s contra os bancos locais de teste, em páginas por chave primária (sem `OFFSET`) e com uso de memória constante: dá para fazer dump de uma tabela maior que a memória.

**A ordem do script** (a restauração não depende da ordem das tabelas): ajustes da sessão → esquemas → (DROP) → tipos, sequências, funções, procedimentos → tabelas, views e partições → **dados** → índices, chaves estrangeiras, triggers e permissões → eventos. Chaves estrangeiras e triggers vêm depois dos dados, então a carga não dispara trigger nem reclama de ordem. Depois da carga: PostgreSQL acerta as sequências (`setval` das colunas serial/identity e das sequências soltas) para o próximo INSERT não repetir um id; SQL Server liga o `IDENTITY_INSERT` das tabelas com identity; MySQL desliga a checagem de chaves durante a carga.

**Como os dados voltam idênticos.** O valor que o driver entrega (data em ISO e UTC, binário cortado em 64 bytes...) não serve de backup, então o dump pede ao próprio banco o texto de cada coluna (`col::text`, `CAST(col AS CHAR)`, `HEX(col)`, `quote(col)`, `CONVERT(…)`) e o devolve como literal entre aspas, que o banco converte para o tipo da coluna. Número e texto comum saem como estão; NULL, aspas, barra invertida, quebra de linha, emoji, binário, datas com fuso e microssegundos, JSON, listas, uuid, enum, `bigint` e `numeric` nos extremos, `NaN`/`infinity` foram testados.

**Para restaurar**: abra o `.sql` num editor SQL **ligado ao banco de destino** e execute (o DBaser divide em comandos, respeita `BEGIN … END`, `$$ … $$` e `GO`). O `.sql.gz` precisa ser descompactado antes. No SQL Server o script é do banco que está selecionado na sessão do destino.

**Limitações** (as do dump; as gerais estão no fim):
- É um **dump lógico em SQL**, não um backup físico: sem `pg_dump -Fc`/`pg_restore` paralelo, sem *large objects* do PostgreSQL, sem usuários e papéis do servidor, sem extensões (o script não faz `CREATE EXTENSION`), sem opções de armazenamento (tablespace, filegroup — viram `PRIMARY`).
- A tabela é lida **em páginas, não num instantâneo único**: se outra sessão alterar a tabela durante o dump, ele pode sair inconsistente entre tabelas (e, numa tabela **sem chave primária**, repetir ou pular linhas — nela a leitura usa `ctid`/`rowid`/`OFFSET`). Faça com o banco parado ou sem escrita.
- Colunas que o banco **calcula** (geradas, `timestamp`/`rowversion` do SQL Server) ficam de fora do INSERT. Tipos que o dump não sabe ler de volta (`geography`/`geometry` do SQL Server, `sql_variant`) saem **NULL**, com um aviso no fim do arquivo; o MySQL guarda geometria como WKT (o SRID se perde).
- Sequências do SQL Server e do DuckDB recomeçam do valor inicial (o PostgreSQL e o MySQL seguem do último valor usado).
- `DEFINER` de rotinas do MySQL e dono/`GRANT` do PostgreSQL vão como estão: ao restaurar com outro usuário, tire essas linhas.
- Não faz dump de Redis, MongoDB, Databricks nem de arquivos (CSV/Parquet).
- **Visto funcionando** contra os bancos de teste (PostgreSQL 17, MySQL 8.4, SQL Server 2022, SQLite e DuckDB em processo): o teste faz o dump, **apaga o original, restaura o script** e compara os dados e o comportamento (trigger, autoincremento, identity, função, partições). Não foi comparado com a saída do `pg_dump`/`mysqldump` e não foi testado com bancos de produção grandes.

## Consultas sem nome não se perdem

Uma consulta que você digitou num arquivo **sem nome** (`Untitled-1`, o Ctrl+N de sempre) e ainda não salvou **volta depois de recarregar a janela** (*Developer: Reload Window*) **ou de fechar e abrir o VS Code de novo**: o texto, a linguagem e a conexão ligada ao editor.

**Por quê.** O VS Code guarda sozinho o texto de arquivos não salvos (o *hot exit*), mas **não na janela de desenvolvimento de extensão** (a que o F5 abre — ele não registra uma pasta de backup para ela) nem com `files.hotExit` desligado: lá a aba volta, com a conexão ligada, mas **vazia**. Por isso o DBaser guarda uma cópia própria.

- **Quando guarda**: a cada pausa de 300 ms na digitação (e uma última vez ao recarregar/fechar), só de consultas sem nome: SQL, ou o editor que você ligou a uma conexão (Mongo, Redis). Texto puro sem conexão e arquivos que já têm nome não entram (arquivo salvo com alterações pendentes continua com o *hot exit* do VS Code).
- **Quando apaga**: ao **fechar a aba** (você descartou) ou **salvar num arquivo**, e quando o editor fica em branco. Guarda até 50 por pasta, por 30 dias, de até 2 milhões de caracteres cada.
- **Na volta**: aba que o VS Code restaurou **vazia** recebe o texto de volta; rascunho **sem aba** (o VS Code foi fechado) é reaberto numa aba nova, já ligada à conexão, e um aviso conta quantas foram recuperadas. Aba que o VS Code já restaurou **com** texto (janela normal) fica como está, e o mesmo texto não é aberto duas vezes.
- **Onde fica**: `unsaved-queries.json` na pasta de armazenamento global da extensão (no seu perfil do VS Code), **em texto puro** — como os backups do próprio VS Code, então não digite senha numa consulta sem nome achando que ela some. Cada pasta aberta (e a janela sem pasta) tem os seus rascunhos.
- **Desligar**: `dbaser.keepUnsavedQueries` (ligado por padrão).
- **Limites**: duas janelas abertas ao mesmo tempo **na mesma pasta** (ou duas janelas **sem pasta**) dividem os rascunhos, e a segunda pode reabrir o que a primeira já mostra. O **resultado** que estava no painel não volta (só a consulta; é só executar de novo). Por isso o DBaser agora liga junto com o VS Code (`onStartupFinished`), e não só quando se abre um arquivo SQL.

## Histórico de consultas

Cada execução (sucesso ou erro, com tempo e nº de linhas) é guardada, a mais recente primeiro; repetir o mesmo texto na mesma conexão sobe a entrada em vez de duplicar, e a entrada mostra quantas vezes rodou (`executada 3 vezes`; tempo, linhas e resultado são os da última execução). Comando **DBaser: Histórico de consultas** (ícone de relógio na barra da árvore e do editor): busca por texto/conexão/erro, **Enter** abre num editor já ligado à conexão, botões para copiar e remover. **Apagar histórico** esvazia tudo. Limite em `dbaser.historyLimit` (500). Prévias de tabela e a árvore não entram.

## Excel: uma tabela por planilha

Num arquivo `.xlsx` com várias planilhas visíveis, cada uma vira uma tabela `arquivo_Planilha` (planilhas ocultas ou vazias ficam de fora); com uma só, a tabela leva o nome do arquivo.

## PostgreSQL: todos os bancos do servidor

Na conexão, **Bancos mostrados na árvore → Todos os bancos do servidor** (padrão: só o informado). A raiz da árvore passa a listar os bancos (os de template e os sem permissão de conexão ficam de fora); cada um abre numa **sessão própria** (o PostgreSQL não troca de banco dentro da sessão), então nova consulta, abrir dados e preview num banco rodam nele. Desconectar a conexão derruba todas as sessões.

## Autocomplete e Parameter Info

As sugestões aparecem ao digitar e com `Ctrl+Espaço`, nos arquivos SQL e nas células de notebook. Os nomes vêm do **schema do banco** (lido pela mesma árvore da barra lateral e guardado por 5 min):

- **SQL** — depois de `FROM`/`JOIN`/`INTO`/`UPDATE`: tabelas, views e esquemas (o esquema/banco padrão da conexão, e os outros para digitar `esquema.`). Depois de `SELECT`/`WHERE`/`ON`/`BY`/`SET`: colunas das tabelas **citadas no comando** (com tipo; colunas de mesmo nome em duas tabelas também aparecem como `alias.coluna`), apelidos, funções e palavras-chave. `alias.` e `esquema.tabela.` listam colunas; `INSERT INTO t (` lista as colunas de `t`. Nomes que precisam de aspas entram com elas (`"Pedidos"` no PostgreSQL, `[meu campo]` no SQL Server, crases no MySQL).
- **MongoDB** — `db.` → coleções e métodos; `db.colecao.` → métodos da coleção; dentro de `find({ … })`/`aggregate([…])`/`updateOne(…)`: **campos** (amostrados dos primeiros documentos) e operadores `$…`; também `db.getSiblingDB("outro").…` e `"$campo"` em pipelines.
- **Redis** — nomes de comando no começo da linha (com a sintaxe ao lado).
- **Notebooks** — dentro das células, com a conexão de cada uma: a dela, a do notebook ou o motor Local (em que as tabelas são os nós do notebook).

### Documentação de funções, palavras-chave e tipos

A sugestão selecionada mostra a **documentação ao lado da lista**: como se escreve, o que faz e um exemplo com o resultado (se o painel estiver fechado, aperte `Ctrl+Espaço` de novo). Ela cobre:

- **Comandos e palavras-chave** — `CREATE TABLE`, `MERGE INTO`, `ON CONFLICT`, `DELIMITER`, `PARTITION BY`…, com a sintaxe. Depois de uma palavra que começa um nome maior, o resto vem primeiro: `CREATE ` → `TABLE`, `VIEW`, `INDEX`…
- **Funções** — com os parâmetros e o que devolvem. Aceitar uma deixa o cursor no primeiro parâmetro.
- **Tipos de dados** — em `CREATE TABLE`, `ALTER TABLE … ADD`, `CAST(x AS …)`, `x::…`, `DECLARE` e parâmetros de rotinas.
- **As funções e os procedimentos do seu banco**, com os parâmetros e o comentário guardado no banco: em expressões, depois de `FROM` (as que devolvem linhas) e depois de `CALL`/`EXEC`. No PostgreSQL e no DuckDB, também as que vêm com o servidor.

Cada banco mostra o **SQL dele**: `DATEDIFF` tem a forma do MySQL no MySQL e a do SQL Server no SQL Server. Em um editor **sem conexão**, a lista tem o SQL de todos os bancos e cada item diz em quais existe.

### Parameter Info

`Ctrl+Shift+Espaço` dentro dos parênteses de uma função mostra a assinatura dela com o **parâmetro atual destacado**; também abre sozinho ao digitar `(` ou `,`. Quando há várias formas, as setas da caixa trocam entre elas. Vale para as funções acima, para as suas funções e procedimentos, e para `EXEC procedimento @a = 1, …` no SQL Server.

### Ligar e desligar

Cada recurso tem a sua configuração, ligada por padrão, e a mudança vale na hora: **`dbaser.autocomplete.enabled`** (vale também para os editores do MongoDB e do Redis) e **`dbaser.parameterInfo.enabled`**. Para mantê-los, mas abrir só com os atalhos, use as configurações do próprio VS Code: `editor.quickSuggestions`, `editor.suggestOnTriggerCharacters` e `editor.parameterHints.enabled`.

### Quando o schema muda

`CREATE`/`ALTER`/`DROP` executados pelo DBaser e o botão **Atualizar** esquecem o que foi lido. Se o servidor demorar mais de 3 s, entra só o que não depende dele (palavras-chave, funções, tipos) e o resto aparece na tecla seguinte.

## Formatador de SQL

O DBaser é um formatador para os comandos do próprio VS Code, nos arquivos SQL e nas células SQL dos notebooks:

| Para formatar | Comando |
| --- | --- |
| o arquivo, ou a célula em que você está escrevendo | **Formatar Documento** / **Formatar Célula**: `Shift+Alt+F` (`Ctrl+Shift+I` no Linux) |
| uma parte | selecione e use **Formatar Seleção**: `Ctrl+K Ctrl+F` |
| todas as células de um notebook | **Formatar o Notebook**, na Paleta de Comandos, ou o mesmo atalho com o cursor fora do texto das células (`Esc` sai dele) |
| ao salvar | ligue no VS Code `editor.formatOnSave` (arquivos) ou `notebook.formatOnSave.enabled` (notebooks) |

```sql
-- antes
select c.nome,count(*) as pedidos,sum(case when p.status='pago' then p.total else 0 end) as pago from clientes c left join pedidos p on p.cliente_id=c.id where c.ativo and p.status<>'cancelado' group by c.nome order by pago desc limit 10;

-- depois
SELECT
    c.nome,
    count(*) AS pedidos,
    sum(CASE WHEN p.status = 'pago' THEN p.total ELSE 0 END) AS pago
FROM clientes c
LEFT JOIN pedidos p ON p.cliente_id = c.id
WHERE c.ativo AND p.status <> 'cancelado'
GROUP BY c.nome
ORDER BY pago DESC
LIMIT 10;
```

Uma cláusula por linha; o que cabe na largura da linha fica junto, e o que não cabe é quebrado em um item (ou uma condição) por linha. O SQL é lido do jeito do **banco da conexão**, inclusive o corpo de procedimentos, funções e gatilhos, o `DELIMITER`, o `GO` e o `$$ … $$` do PostgreSQL quando a linguagem é SQL ou PL/pgSQL. Sem conexão, o banco é deduzido do texto. Uma seleção formata os **comandos inteiros** que ela toca e não mexe nos outros.

### Ele nunca muda o comando

Só mudam os espaços, as quebras de linha e a caixa das palavras-chave. Nomes de tabelas, colunas e apelidos, textos, nomes entre aspas e comentários ficam como você escreveu. Cada comando formatado é lido de novo e comparado com o original; se mais alguma coisa fosse mudar, ele fica como estava. O mesmo vale para um comando com aspas, comentário ou `$$` que não foi fechado, e para tudo o que vem depois dele.

Um detalhe: o MySQL e o SQLite dão a uma coluna sem apelido o nome do próprio texto, então `SELECT a+b` devolve uma coluna chamada `a+b` antes de formatar e `a + b` depois. Dê um apelido (`AS total`) se algo depender desse nome.

### Configurações do formatador

| Configuração | Padrão | O que faz |
| --- | --- | --- |
| `dbaser.format.enabled` | ligado | Liga e desliga o formatador, na hora |
| `dbaser.format.keywordCase` | `upper` | Palavras-chave e tipos de dados: `upper` (maiúsculas), `lower` (minúsculas) ou `preserve` (como foi escrito) |
| `dbaser.format.functionCase` | `preserve` | Funções do banco: `upper`, `lower` ou `preserve` |
| `dbaser.format.lineWidth` | `80` | A largura que ele tenta manter |

O recuo é o do editor (`editor.tabSize` e `editor.insertSpaces`, ou o que a barra de status mostra). Se outra extensão também formata SQL, o VS Code pergunta qual usar; para escolher de novo, **Formatar Documento Com…** → **Configurar Formatador Padrão…**, ou no `settings.json`: `"[sql]": { "editor.defaultFormatter": "vitor-malmsteen.dbaser" }`.

## Plano de execução (EXPLAIN)

Botão direito no editor (ou ícone na barra do editor) → **Explicar plano de execução**: o plano do comando sob o cursor (ou da seleção) abre num documento de texto ao lado. É o plano **estimado**: o comando não executa (explicar um `DELETE` não apaga nada). **Explicar com ANALYZE** executa de verdade e traz tempos e linhas reais — só para `SELECT`/`WITH` sem escrita, e com confirmação. PostgreSQL (`EXPLAIN`/`ANALYZE, BUFFERS`), MySQL (`FORMAT=TREE`, `ANALYZE`), SQL Server (`SHOWPLAN_TEXT`, só estimado), SQLite (`QUERY PLAN` em árvore), DuckDB, Databricks (`FORMATTED`).

## Túnel SSH

Nas conexões PostgreSQL, MySQL, SQL Server, Redis e MongoDB: **Túnel SSH → Conectar através de um servidor SSH**, e então servidor/porta/usuário do SSH e **chave privada** (com ou sem frase), **senha** ou **agente SSH**. O servidor e a porta do banco passam a valer **a partir do servidor SSH** (`localhost` = o próprio bastion). Senhas e frases vão para o cofre.

- A **chave do servidor SSH** é confirmada na primeira vez (mostra a impressão digital `SHA256:…`) e guardada; se mudar, o DBaser avisa e só segue se você confiar de novo. **DBaser: Esquecer servidores SSH confiáveis** limpa a lista.
- Antes de conectar o banco, o túnel testa se o SSH alcança o destino, e os erros saem no idioma de exibição do VS Code (login recusado, SSH fora do ar, `AllowTcpForwarding` desligado, destino inalcançável).
- Se o SSH cair, a próxima ação reconecta sozinha (abrindo outro túnel). Desconectar fecha o túnel.
- MongoDB: a string de conexão precisa ter **um** servidor (`mongodb://host:porta`); `mongodb+srv://` e listas de servidores são recusados; o DBaser acrescenta `directConnection=true`.
- Com SSL validando o certificado, o nome conferido é o do servidor verdadeiro (não `127.0.0.1`).

## Comparar dados

Na tabela (ou view) A: **Selecionar para comparar dados**; na B: **Comparar dados com a selecionada**. Funciona **entre bancos diferentes** (PostgreSQL × SQLite × um CSV…). Você marca as colunas-chave (a chave primária já vem marcada) e o DBaser lê as duas tabelas (até `dbaser.compareMaxRows`, 200 000, de cada lado), casa as linhas pela chave e mostra **só as que diferem** no editor de diferenças do VS Code (linhas só em A / só em B / com campos diferentes). Valores são comparados pelo que significam (`10.50` = `10.5`, `true` = `1`, `2024-05-01T10:20:30Z` = `2024-05-01 10:20:30`). Depois, **Script para igualar B a A** (ou A a B) abre num editor SQL ligado ao banco de destino com `DELETE`/`UPDATE` (só as colunas que diferem)/`INSERT` dentro de uma transação — **nada é executado sozinho**.

## Notebooks

**Novo notebook** (o botão na linha da conexão, ou botão direito nela): arquivo `.dbnb` com células SQL (ou JavaScript do Mongo / comandos Redis, conforme a conexão) e de texto (markdown). Cada **conexão é um "kernel"** na lista do VS Code; a escolhida fica gravada no arquivo e é reescolhida ao abrir (por id, ou pelo nome se o arquivo veio de outra máquina). Uma célula com vários comandos mostra **uma saída por comando**, e cada saída é **a mesma grade do painel de resultados**: redimensionar e reordenar colunas, ordenar, filtrar por coluna, buscar (Ctrl+F), painel de valor, totais da seleção, **Copiar tudo** / copiar como…, **Exportar…**, o botão **Limite** e, quando a consulta lê uma tabela com a chave primária, **edição e Salvar** (veja [Editar um resultado de consulta](#editar-um-resultado-de-consulta)). A saída abre **logo abaixo da célula que você acabou de executar**, com a altura das linhas (até um teto), e uma alça embaixo muda a altura. **Ctrl+Enter** (e o botão de executar da célula, **Shift+Enter**, *Executar tudo*) fazem a mesma coisa: executam a célula e mostram a grade embaixo dela, nunca no painel de baixo. Uma tabela HTML simples e uma cópia em texto (até `dbaser.notebookRows` linhas) ficam na saída como alternativas para quem não tem a grade (*Mudar a apresentação*). Erro vira saída de erro; as execuções entram no histórico. O arquivo guarda só o código (sem saídas).

### Gráficos

**Criar gráfico**, na barra do resultado de uma célula, desenha o resultado como gráfico. O DBaser sugere um tipo e as colunas; o painel ao lado troca tudo isso, e o gráfico acompanha cada mudança. O resultado passa a ter abas: **Tabela**, uma para cada gráfico e **+** para acrescentar outro. **Editar gráfico** abre o painel de novo, e é nele que fica **Excluir gráfico**. Quando a célula executa vários comandos, os gráficos são do último resultado.

| Tipo | Colunas | Opções |
|---|---|---|
| **Barras** | Eixo X, Eixo Y (uma ou mais), Legenda | Empilhadas, Horizontais, Mostrar valores |
| **Linha** | Eixo X, Eixo Y (uma ou mais), Eixo Y secundário (uma ou mais), Legenda | Mostrar valores |
| **Dispersão** | Eixo X, Eixo Y, Legenda, Tamanho | |
| **KPI** | Valor, Comparar com (mostra a diferença em %) | Quanto menor, melhor |
| **Rosca** | Categoria, Valor | |
| **Histograma** | Coluna | Número de faixas |
| **Sankey** | Origem, Destino, Valor (uma linha por fluxo) | |
| **Mapa de pontos** | Latitude, Longitude, Tamanho, Legenda, Rótulo | Fundo de ruas |
| **Mapa de regiões** | Localidade, UF (para municípios), Valor | Tipo de localidade, Mesma quantidade em cada cor, Mostrar valores, Fundo de ruas |
| **Tabela dinâmica** | Linhas (uma ou mais), Colunas, Valores (um ou mais) | Total de cada linha, Total de cada coluna, Ordem das linhas, Carregar todas as linhas da consulta; por valor: Cálculo e Destaque |

Todos os tipos também aceitam um título e, para os valores, prefixo, sufixo e número de casas decimais (na tabela dinâmica, cada valor tem os seus).

**Duas escalas num gráfico de linha.** Ponha uma coluna no **Eixo Y secundário** quando os valores dela são muito menores ou maiores que os das outras, ou estão em outra unidade, como uma taxa em % ao lado da receita. A linha dela é lida do lado direito, com escala, prefixo, sufixo e casas decimais próprios, e a legenda a marca com *(direita)*. Cada coluna fica num eixo só: escolher num tira do outro. O ponto em que as duas linhas se cruzam depende só das escalas, então ele não quer dizer nada por si.

**Quem trabalha é a consulta.** O gráfico desenha as linhas como vieram: ordene, agrupe e some no SQL (`GROUP BY`, `ORDER BY`). Nada é somado por você, a não ser na **Tabela dinâmica**, nas contagens do histograma e na fatia *Outros* de uma rosca com mais de 8 categorias. Para ter uma série por região, por exemplo, devolva uma linha por mês e região e escolha a região como **Legenda**.

Uma nota embaixo da barra avisa quando o gráfico não mostra tudo:

- Mais de 60 valores na legenda: o gráfico desenha os 60 primeiros, cada um com a sua cor.
- **Gráfico parcial**: a consulta devolveu mais linhas do que o **Limite**; aumente-o na mesma barra.
- Linhas que ficaram de fora por repetirem o mesmo X e legenda, ou porque o valor não é número.
- Datas ou números fora de ordem numa linha: acrescente um `ORDER BY`.
- Uma coluna que a consulta não devolve mais: o gráfico pede outra.

Passe o mouse para ver os valores, clique num item da legenda para esconder uma série e use **Ctrl+roda** para aproximar um gráfico com eixos (a roda sozinha rola o notebook). A alça embaixo do gráfico muda a altura; um Sankey já nasce com a altura de que precisa para mostrar todos os nomes.

**Tabela dinâmica.** Ela agrupa as linhas do resultado: uma linha para cada valor de **Linhas**, uma coluna para cada valor de **Colunas**, e os números de **Valores** calculados onde as duas se cruzam. Deixe **Colunas** vazio para ter uma tabela resumida. Cada valor tem o seu **Cálculo** (soma, média, contagem, mínimo ou máximo), e a mesma coluna pode entrar duas vezes, com a soma e a média, por exemplo. Os totais são calculados com as linhas da consulta: o total de uma média é a média das linhas, e não a média das médias.

O **Destaque**, nas configurações de cada valor, pinta as células dele:

- **Degradê**: quanto maior o número, mais forte a cor. A escala pode comparar **a tabela toda**, só **a mesma linha** ou só **a mesma coluna**. Com números negativos são duas cores, e o zero fica sem cor. Os totais não entram na escala.
- **Regras**: maior que, menor que, entre dois números, ou os N maiores ou menores valores, cada uma com a sua cor. Quando uma célula atende a mais de uma, vale a primeira.

Clique num cabeçalho para ordenar por ele. Números, datas e nomes de meses (`jan`, `fevereiro`, `03/2026`) já começam na ordem deles, e outros textos seguem a ordem da consulta, quando ela tem uma; **Ordem das linhas** pode pôr primeiro o maior ou o menor total. O cabeçalho e os nomes das linhas continuam à vista quando você rola, e **Copiar** leva a tabela para uma planilha, com os números sem formatação.

A tabela dinâmica só soma um resultado completo, porque uma parte das linhas daria totais errados. Quando a consulta tem mais linhas do que o **Limite**, escolha:

- **Carregar tudo**: busca as linhas que faltam. A escolha fica guardada no gráfico, e aquela célula passa a vir completa, até `dbaser.allRowsLimit`; o limite das outras consultas não muda. Uma célula Python precisa ser executada de novo, e o DBaser pergunta antes. Num painel, a escolha vale enquanto ele está aberto.
- **Mostrar assim mesmo**: soma só as linhas que foram lidas, com uma nota que diz isso.

Com tabelas muito grandes, agrupe no SQL e deixe a tabela dinâmica arrumar o resultado. É assim também que se agrupam datas por mês: devolva o mês como uma coluna da consulta.

**Mapas.** O **Mapa de pontos** põe um ponto por linha na latitude e longitude dela, em graus (`-23.55`; vírgula decimal também serve). O **Mapa de regiões** pinta países, UFs ou municípios do Brasil conforme um valor, e os reconhece pelo nome ou pelo código:

- **Países**: nome em português, inglês ou espanhol, ou código ISO (`BR`, `BRA`, `076`).
- **UFs do Brasil**: sigla, nome ou código do IBGE (`SP`, `São Paulo`, `35`).
- **Municípios do Brasil**: código do IBGE com 7 ou 6 dígitos, ou nome. Muitos nomes existem em mais de uma UF: escolha também a coluna **UF**, ou escreva `Bom Jesus - RS`.

Acentos e maiúsculas não fazem diferença. O DBaser descobre que tipo de localidade a coluna tem; **Tipo de localidade** define qual é. Quando poucas localidades valem muito mais que as outras, **Mesma quantidade em cada cor** deixa ver as diferenças entre as demais. Bairros e CEPs não têm contorno próprio: traga a latitude e a longitude deles na consulta e use o **Mapa de pontos**. De uma coluna de geometria, são `ST_Y(geom)` e `ST_X(geom)` no PostGIS.

As notas embaixo da barra também dizem quais nomes não foram reconhecidos, que linhas não tinham posição válida e quando latitude e longitude parecem trocadas. Arraste para mover o mapa; **+**, **−** e **Ctrl+roda** aproximam e afastam, e **⤢** volta a mostrar tudo.

Os contornos vêm com o DBaser: um mapa não pede nada à internet. O **Fundo de ruas** é a exceção, e vem desligado: na primeira vez que você o marca, o DBaser pergunta se pode baixar as imagens. O servidor de mapas (por padrão, o [OpenStreetMap](https://www.openstreetmap.org/)) passa a ver a área que você está olhando e o seu endereço de rede, nunca os seus dados. A resposta fica nas suas configurações de usuário (`dbaser.map.streets`), então abrir o notebook de outra pessoa não liga nada. `dbaser.map.tileServer` e `dbaser.map.tileAttribution` escolhem outro servidor.

**Onde os gráficos ficam.** A configuração é gravada no arquivo `.dbnb`, junto da consulta da célula: vai para o controle de versão com ela. **Ctrl+Z** e **Ctrl+Y** no painel do gráfico desfazem e refazem as suas mudanças, inclusive a exclusão de um gráfico. Os dados não são gravados: depois de abrir um notebook, execute a célula para ver os gráficos dela. Um notebook com gráficos usa a versão 3 do formato, que versões antigas do DBaser se recusam a abrir; sem gráficos, o arquivo continua como era.

### Notebooks como pipeline

Cada célula de código é um **nó** com **nome** (`df_1`, `df_2`… na primeira execução; clique no nome na barra de status da célula para renomear). A barra de status da célula também mostra **onde ela roda** — clique para escolher — e quais nós ela **usa**:

- **Uma conexão** — qualquer conexão salva, uma por célula se quiser: uma célula no PostgreSQL, outra no MySQL, outra no Databricks no mesmo notebook. Sem conexão própria, a célula usa a do notebook (o kernel).
- **Local** — um DuckDB que mora no notebook. O resultado de cada nó é uma **tabela ali, com o nome do nó**, então uma célula Local junta fontes com SQL comum: `SELECT … FROM clientes c JOIN pedidos p ON …`. A última consulta de uma célula Local vira o nó dela. **Local (pipeline)** também é um kernel: escolha-o para que Local seja o padrão das células.
- **Python** — mude a linguagem da célula para Python. Os nós SQL que o código cita chegam como variáveis (um **DataFrame** do pandas quando ele está instalado; senão um `dbaser.Table`). Imports, funções e variáveis continuam de uma célula para outra, como no Jupyter; `print`, erros com traceback e valores ricos (`_repr_html_`, imagens) aparecem na saída. O módulo `dbaser` tem `table(nome)`, `sql(consulta, connection=None)` (sem conexão = Local; com o nome de uma conexão, roda nela com as credenciais salvas, túnel SSH incluso), `save(nome, df)` e `connections()`.

**O nó é um objeto com nome.** Cada execução anota as tabelas que a célula **criou ou alterou** — no Python, as variáveis com um DataFrame, Series, `dbaser.Table` ou lista de dicts que a célula atribuiu ou alterou no lugar (`df["x"] = …`, `inplace=True`); numa célula Local, as tabelas e views dos `CREATE TABLE/VIEW` dela — e o nó é a que **tem o nome do nó**. Então `clientes = pd.read_csv(…)` basta: nada precisa ser exibido. Com nome automático (`df_N`) e uma tabela só criada, o nó adota o nome dela (`clientes`, e as células que citavam `df_N` acompanham); quando a célula criou várias e nenhuma tem o nome do nó, a barra de status mostra *N objetos: escolha o nó* — clique para ver a lista (linhas × colunas) e escolher, ou renomear. Sem objeto com esse nome, a última expressão, se for tabela, é o nó (no Python ela fica numa variável com o nome do nó). Um nó por célula — divida a célula para ter dois — mas todo objeto é acessível pelo nome: uma célula Local (ou de gravação) que cita uma tabela do Python recebe uma cópia no DuckDB do notebook na hora de rodar, e só então: só explorar não copia nada. Uma célula Python que só altera o nó de outra célula não adota o nome dele. O `dbaser.sql()` no Python também leva junto as tabelas do Python que a consulta cita.

**O mesmo nome em mais de uma célula.** Uma célula Python pode ler um nó e guardar o resultado com o mesmo nome (`vendas = vendas.dropna()`). O grafo a liga à célula de onde ela leu. Cada execução parte do resultado daquela célula, então executar de novo não acrescenta as mesmas linhas outra vez. As células seguintes usam a versão mudada, e as anteriores (Local, gravação) continuam usando a original. Se a célula que muda não rodou desde que o original foi carregado de novo (ou o Python foi reiniciado), as seguintes usam o original e a saída avisa. Entre células Python a variável é uma só, como no Jupyter: uma célula Python acima que só lê `vendas` vê a versão mudada até o nó original rodar de novo.

A grade de uma saída de notebook mostra **10 linhas por página** (`‹ 1–10 de 37 ›`; o botão de tamanho oferece 10/25/50/100 ou sem páginas, e vira a configuração `dbaser.notebookPageSize`). As páginas correm sobre as linhas já lidas (o botão Limite continua dizendo quantas); ordenar, buscar (pula para a página) e editar valem para todas.

Para **exportar**, uma célula Local: `COPY nó TO 'saida/resultado.parquet' (FORMAT parquet)` — caminho relativo é relativo à pasta do notebook (as pastas que faltam são criadas), e `read_csv('dados.csv')` lê relativo a ela também. Para partir da **pasta do projeto**, escreva `${workspaceFolder}` no começo do caminho: `COPY nó TO '${workspaceFolder}/saida/resultado.parquet'`, `read_csv('${workspaceFolder}/dados/vendas.csv')`, também dentro do `dbaser.sql()`. É a pasta aberta no VS Code que contém o notebook. No Python, a pasta de trabalho também é a do notebook.

Como os resultados trafegam: um nó numa conexão que outra célula usa traz **todas as linhas** (até `dbaser.pipeline.maxRows`, 1.000.000; o corte é avisado na saída); um que ninguém usa traz só o que a grade mostra. Se uma célula precisa de um nó que não foi guardado, um nó que é **uma consulta só de leitura** é lido de novo na hora (a saída diz *carregado de…*); o resto (Python, Local, comando que grava) precisa ser executado antes — *Executar Tudo* roda tudo em ordem. Os resultados vivem enquanto a aba do notebook está aberta e não vão para o arquivo; fechar a última aba encerra o Python e o DuckDB do notebook.

**Qual Python.** *Selecionar interpretador Python*, no topo do notebook (ou um clique em *Python* na barra de status de uma célula), lista os ambientes virtuais do projeto e os Pythons do computador, com a versão e se têm pandas e pyarrow. **Procurar…** aponta outro. A escolha fica nas configurações do projeto (`dbaser.python.path`); **Automático** volta ao escolhido na extensão Python, ou ao `py`/`python` do PATH (3.8+). Trocar com o Python já rodando o reinicia: execute de novo as células com os imports.

**Ao digitar** numa célula Python, o autocomplete oferece o que as outras células deixaram: módulos (`pd.` depois que outra célula executou `import pandas as pd`), variáveis, funções, atributos dos objetos e os nós. O que há dentro de um módulo ou objeto aparece depois que a célula que o cria executou. A extensão basedpyright lê cada célula de um `.dbnb` como um arquivo separado e marcaria todo nome que vem de outra célula, então os problemas dela ficam desligados nesses notebooks; os erros aparecem ao executar a célula. Para ligá-los de novo, defina `basedpyright.analysis.ignore` como `[]`.

Numa célula **Local**, o autocomplete oferece os nós e as tabelas que as células Python deixaram, com as colunas e os tipos, assim que a célula que os cria executa. Oferecer não copia os dados: eles só vão para o DuckDB do notebook quando uma consulta usa a tabela.

Com **pyarrow** também, as tabelas trafegam em Parquet (mais rápido, tipos exatos). Parar (■) interrompe uma célula Python com `KeyboardInterrupt`; se ela não parar em 3 s (uma chamada nativa), o processo é reiniciado e as variáveis se perdem. *Reiniciar o Python do notebook* (barra do notebook) apaga as variáveis; os resultados dos nós continuam. Um notebook que usa algo disso é gravado na versão 2 do formato (versões antigas do DBaser recusam abri-lo em vez de perder as células Python).

**Grafo.** A aba **Pipeline** do painel (aparece enquanto há um `.dbnb` aberto; *Mostrar o grafo do pipeline do notebook*, na barra do notebook, abre) tem duas vistas. **Grafo** desenha o notebook aberto: um nó por célula de código, uma seta de um nó para cada célula que usa o resultado dele (tracejada quando o que é usado é uma variável Python), a cor da faixa diz onde roda (conexão, Local, Python, gravação), e ainda as linhas, o estado (não executado, na fila, executando, erro), o arquivo ou a tabela que o nó grava e **desatualizado** (contorno tracejado) quando a célula foi editada ou algo que ela usa rodou de novo depois dela. Clique vai até a célula; duplo clique (ou Enter) executa; a barra executa a célula escolhida **com o que vem antes** (tudo de que ela depende, na ordem do notebook — Shift+Enter), **com o que vem depois**, ou tudo. Desmarque **Nós avulsos** para esconder as células que não usam nenhuma outra e que nenhuma outra usa (DDL, consultas avulsas); o **Executar tudo** continua rodando essas células, e a escolha fica em `dbaser.pipeline.showStandaloneNodes`. Executar várias células para na primeira que falha, porque o que vem depois usaria dado ausente ou errado. Renomear um nó também troca o nome nas células que o usam (SQL Local, nomes e strings no Python, células de gravação), num desfazer só.

**Objetos.** A outra vista da aba Pipeline lista as tabelas do notebook. *Local · DuckDB do notebook*: todas as tabelas ali, com linhas, colunas e de quem é cada uma — o nó de uma célula, `dbaser.save`, ou **sem célula** (ícone de aviso: a célula foi apagada ou renomeada, ou um SQL a criou). Uma tabela sem célula continua respondendo pelo nome, então uma célula Local que a cite lê dado velho; nomes novos de nó pulam os nomes de tabelas que existem, e renomear um nó para um deles é recusado. *Python · variáveis*: as tabelas que moram no processo Python, de qual nó ou objeto cada uma é, e se há uma cópia no DuckDB (abrir uma a traz para lá). *Gravadas em conexões*: as tabelas para onde as células de gravação apontam e as gravadas nesta sessão (`dbaser.write` incluso), com as colunas lidas do banco ao expandir. Cada tabela pode ser **aberta** (as locais na aba de dados; as gravadas como consulta nos Resultados), **renomeada** (a de um nó renomeia o nó, com as citações; a gravada é renomeada no banco, no mesmo esquema, e as células de gravação acompanham) e **apagada** (o resultado de um nó sai sem perguntar — executar a célula traz de volta; `dbaser.save` e sem célula perguntam antes; a gravada é apagada no banco depois de confirmar). *Apagar tabelas sem célula* (barra da vista) limpa todas.

**Gravar um nó numa tabela.** *Adicionar célula que grava um nó numa tabela* (barra do notebook, ou a barra da célula) cria uma célula assim:

```
from: enriquecido
table: public.resumo_vendas
mode: append        # append | overwrite | create
```

Ela grava na **conexão da célula** (barra de status; com Local como padrão, pergunta na hora). `append` insere, criando a tabela se ela não existe — com os tipos vindos do nó: inteiros de 64 bits, decimais com a precisão, datas com fuso, booleanos; `overwrite` apaga as linhas que havia antes; `create` recusa uma tabela que já existe. As colunas casam pelo nome (em qualquer ordem e caixa); uma coluna do nó que a tabela não tem é erro, em vez de sumir em silêncio. Tudo roda numa **transação**: se algo falhar — ou você parar — nada fica gravado, e a tabela que esta gravação criou é removida. Funciona com PostgreSQL, MySQL, SQL Server, SQLite, DuckDB e Databricks (o Databricks não tem transação de vários comandos, e não foi testado contra um workspace de verdade). No Python: `dbaser.write(df_ou_nome_do_nó, "esquema.tabela", connection="prod", mode="append")`. As linhas vão em `INSERT`s em lotes: bom até centenas de milhares de linhas, lento para milhões.

**Gravar um nó num arquivo.** Numa célula de gravação, `file:` no lugar de `table:` grava o nó num arquivo — o formato vem da extensão: `.csv`/`.tsv`, `.parquet`, `.xlsx`, `.json` (lista de objetos) ou `.jsonl` (um por linha). O caminho parte da pasta do projeto com `${workspaceFolder}/saida/x.csv`, ou da pasta do notebook só com `saida/x.csv` (as pastas que faltam são criadas), e `Ctrl+Space` depois de `file:` lista as pastas e os arquivos. A saída diz o caminho inteiro do arquivo gravado. Nenhuma conexão entra. `mode:` é `overwrite` por padrão; `create` recusa um arquivo que já existe; `append` acrescenta as linhas no fim de um CSV (as colunas dele, casadas pelo nome, têm que existir no cabeçalho do arquivo) e, em Parquet, Excel e JSON — que não aceitam acrescentar —, lê o arquivo, junta o nó pelo nome das colunas (colunas novas entram) e regrava. Opções: `delimiter:` e `header:` no CSV (`delimiter: tab` também), `sheet:` no Excel (o arquivo inteiro é gravado: uma planilha por arquivo). A gravação vai para um arquivo temporário ao lado e só no fim substitui o destino, então uma falha nunca deixa arquivo pela metade. O botão de gravação pergunta *Arquivo* ou uma conexão; com Arquivo, abre o diálogo de salvar, e a célula nova recebe `${workspaceFolder}/…` quando o arquivo fica dentro do projeto (o caminho inteiro quando fica fora). No Python: `dbaser.write(df_ou_nome_do_nó, file="saida/x.parquet", mode="overwrite")`. Uma célula de gravação cuja conexão é uma **conexão de arquivos** também funciona: `table:` então aponta um dos arquivos que ela lista (`table: clientes.parquet` ou `table: clientes`). Uma **conexão de arquivos** agora pode listar um arquivo que ainda não existe, ou está vazio (*Novo arquivo…* no formulário): a árvore o mostra como *ainda não existe* (um arquivo ilegível aparece como *não pôde ser lido*, com o motivo, sem derrubar os outros) e, quando uma célula de gravação (ou `dbaser.write`) o grava, a conexão é relida e o arquivo vira uma tabela dela. Em *Objetos*, os arquivos gravados podem ser abertos (uma consulta nos Resultados), renomeados (mesma pasta e extensão; as células de gravação acompanham) e apagados.

## Painéis

Um painel (`.dbdash`) junta gráficos, tabelas e textos dos seus notebooks numa tela só, com filtros no topo e atualização automática. Cada cartão aponta para uma célula de um notebook, e o painel executa a consulta dela sozinho: o notebook não precisa estar aberto. Um painel pode usar vários notebooks.

**Para criar**, use **Adicionar a célula a um painel…** (o botão de cada célula do notebook, que pergunta em qual painel ou cria um) ou **DBaser: Novo painel…** na Paleta de Comandos.

### Arrumar os cartões

**Editar** liga a edição, e **Pronto** desliga:

- **Adicionar** traz gráficos, tabelas e células de texto (markdown) de um notebook.
- Arraste um cartão pelo título para mover, e pelas bordas ou pelo canto para mudar o tamanho. Os outros abrem espaço.
- No teclado, selecione o título de um cartão: as setas movem, **Shift+setas** mudam o tamanho e **Delete** remove.
- O menu `⋯` de um cartão renomeia, troca por outro gráfico ou pela tabela da mesma célula, ou remove.
- **Alterar caminho do notebook…** aponta o painel para um notebook que foi [movido, renomeado ou copiado](#o-arquivo).

Essas mudanças são edições do arquivo: **Ctrl+Z** desfaz e **Ctrl+S** salva. Numa janela estreita, os cartões ficam um embaixo do outro.

Fora da edição, o menu `⋯` mostra os dados de um gráfico, exporta e abre a célula no notebook dela.

### Atualização

**Atualizar** executa as consultas de novo. A lista ao lado faz isso sozinha a cada 5, 10, 20, 30 ou 60 segundos, ou em outro intervalo (no mínimo 5 segundos). A próxima atualização só começa a contar quando a anterior termina, e um painel numa aba escondida não consulta o banco.

Uma célula usada por vários cartões é executada uma vez por atualização. As células de que ela depende no [pipeline](#notebooks-como-pipeline) também são executadas. O painel tem sessões próprias, e o DuckDB Local e o Python dele também são só dele: não atrapalha os seus editores e notebooks. Cada consulta traz até `dbaser.maxRows` linhas, e o cartão avisa quando havia mais.

Ao editar um notebook, os textos e as configurações dos gráficos mudam no painel na hora. Uma consulta alterada é executada quando o notebook é salvo.

Com `dbaser.dashboard.refreshOnOpen` desligado, o painel abre vazio e espera o **Atualizar**.

### Filtros

Na edição, **Adicionar filtro** cria um filtro com um **nome** e um destes tipos:

| Tipo | O que aparece no topo | Na consulta de cada célula |
|---|---|---|
| **Lista de valores** | Uma lista com as opções que uma célula escolhida devolve, como `SELECT DISTINCT produto FROM vendas` | `[[AND produto IN ({{produto}})]]` |
| **Texto** | Uma caixa de texto | `[[AND nome LIKE '%{{busca}}%']]` |
| **Número** | Uma caixa de número | `[[AND total >= {{minimo}}]]` |
| **Data** | Uma caixa de data | `[[AND dia >= {{desde}}]]` |

Na consulta da célula, `{{nome}}` é onde o valor entra, e o trecho entre `[[` e `]]` sai da consulta quando nada está escolhido:

```sql
SELECT mes, sum(total) AS total
FROM vendas
WHERE total > 0
  [[AND produto IN ({{produto}})]]
GROUP BY mes
ORDER BY mes
```

- O DBaser escreve o valor do jeito que o banco espera, com aspas quando precisa. Não ponha aspas em volta de `{{nome}}`, a não ser para montar um texto, como em `'%{{busca}}%'`.
- Escolher um valor executa só as células que usam aquele filtro e as que dependem delas.
- **Obrigatório**, na configuração do filtro, faz toda consulta que o usa esperar até um valor ser escolhido, mesmo que ele esteja dentro de `[[ ]]`. Use quando a consulta sem o filtro traria dados demais. O filtro ganha um `*`, e as consultas que não o usam são executadas normalmente.
- Um `{{nome}}` fora de `[[ ]]` faz só aquela consulta esperar, mesmo que o filtro não seja obrigatório.
- Um trecho com dois filtros só fica quando os dois têm valor. Para um período, escreva um trecho para cada data: `[[AND dia >= {{desde}}]] [[AND dia <= {{ate}}]]`.
- Deixe o `WHERE` fora dos trechos, para que qualquer combinação de filtros forme uma consulta válida. Se a consulta não tem outra condição, comece com `WHERE 1 = 1`.
- Numa lista, dá para mostrar uma coluna e filtrar por outra, como o nome e o id. Com uma escolha só, use `= {{produto}}`.
- **Valor padrão**, na configuração do filtro, já vem escolhido quando o painel abre. Com `Paid` como padrão de um filtro de status, a primeira execução já traz só as vendas pagas. A consulta continua precisando do trecho dela, como `[[AND status IN ({{status}})]]`. Sem valor padrão, o filtro abre vazio.
- Quem abre o painel pode escolher outro valor, ou limpar o filtro para ver tudo. O botão **↩** do filtro volta ao padrão. Essas escolhas não vão para o arquivo: na próxima vez que o painel for aberto, vale o padrão de novo.
- **Usar como padrão**, na edição, pega o que está escolhido agora em todos os filtros e faz disso o padrão deles, de uma vez.
- No notebook nada está escolhido, então a célula é executada sem os trechos `[[ ]]`. A barra de status da célula mostra os filtros que ela usa.
- Os filtros também funcionam em células do MongoDB (`[[, produto: { $in: [{{produto}}] }]]`) e do Redis. O código Python não lê os filtros, mas pode usar o resultado de uma célula SQL que lê.

### O que um painel executa

Um painel executa as consultas sozinho, então só executa o que lê:

| Célula | Num painel |
|---|---|
| Consultas que só leem, e células Locais que criam ou mudam tabelas no DuckDB do próprio painel | Executa |
| Python, células que leem arquivos ou endereços da internet diretamente (`FROM 'x.csv'`), e consultas que chamam uma função que pode gravar | Executa depois que você permite, uma vez por célula. Se o código mudar, o DBaser pergunta de novo |
| Comandos que gravam num banco ou num arquivo, e células de gravação | Nunca executa |

Quando há células esperando, um aviso no topo diz quantas são. **Permitir todas…** mostra cada uma delas, com o motivo, e permite todas juntas. **Permitir…**, num cartão, mostra só as células de que aquele cartão precisa.

O que você permite vale só neste computador: um painel que veio de outra pessoa pergunta de novo.

Para nunca mais ser perguntado, escolha **Permitir sempre** no mesmo diálogo, ou ligue `dbaser.dashboard.allowWithoutAsking`. Vale para todo painel que você abrir, inclusive os que vierem de outras pessoas, e o Python deles seria executado assim que abrissem: ligue só se confiar em todos. A opção só funciona nas suas configurações de usuário, então um projeto não consegue ligá-la. Comandos que gravam continuam sem executar.

### Exportar para HTML

**Exportar…**, no topo do painel (ou **DBaser: Exportar painel para HTML…** na Paleta de Comandos), salva o painel como está na tela num arquivo HTML só. Ele abre em qualquer navegador, no computador ou no celular, sem VS Code, servidor nem internet.

- A disposição e as cores são as do seu tema do VS Code: com um tema escuro, o arquivo sai escuro.
- Os gráficos continuam respondendo ao mouse, as legendas ligam e desligam as séries, e os mapas aproximam e se movem. Nas tabelas, inclusive nas dinâmicas, dá para ordenar e copiar; nas outras, também filtrar por coluna e buscar (**Ctrl+F**). O botão no topo de um gráfico mostra os dados dele.
- Não há banco por trás do arquivo. Os filtros aparecem com os valores que estavam escolhidos, sem dar para trocar, e nada se atualiza: o topo mostra quando os dados foram lidos. Para mandar outra escolha, escolha e exporte de novo.
- Se há consultas rodando, a exportação espera por elas. Os cartões sem resultado são listados e ficam de fora, se você concordar.
- Os mapas usam os contornos embutidos, sem o fundo de ruas, que vem da internet.

Quem tiver o arquivo vê os dados que estão nele, inclusive as linhas que não cabem na tela. Ele leva o que os cartões mostram: das tabelas, o resultado inteiro; dos gráficos, só as colunas usadas. De uma tabela dinâmica, são as linhas que foram somadas, e não só os totais. Consultas, conexões, nomes de arquivos e as outras opções dos filtros não vão.

### O arquivo

O `.dbdash` é um JSON legível, feito para o controle de versão. Tem os cartões, as posições, os filtros e o intervalo, e nenhum dado nem consulta. **Abrir painel como texto**, no menu `⋯` do editor, mostra o JSON.

O caminho de cada notebook é relativo à pasta do painel, então nada muda se você mover os dois juntos. Se só um deles mudar de lugar, os cartões dizem qual arquivo não foi encontrado. **Localizar o notebook…**, no cartão, ou **Alterar caminho do notebook…**, na edição, pergunta qual é o arquivo e atualiza de uma vez todos os cartões e filtros daquele notebook.

As células são achadas pelo `id`, que continua o mesmo quando um notebook é movido, renomeado ou copiado. Se o arquivo escolhido não tiver alguma delas, o DBaser lista o que deixaria de funcionar antes de mudar qualquer coisa.

Uma célula ganha um `id` fixo no notebook quando vai para um painel. Isso usa a versão 3 do formato do notebook, que versões antigas do DBaser se recusam a abrir.

## Diagrama ER

Botão **Diagrama ER** (ícone ao lado do nome, ou botão direito) no **esquema** (PostgreSQL), no **banco** (MySQL; SQL Server: banco inteiro ou um esquema) e na **conexão** (SQLite; DuckDB também nos esquemas). Abre numa aba:

- Cada tabela mostra as colunas com tipo e as marcas **PK** / **FK**; views aparecem tracejadas. As relações têm a notação "pé de galinha" (muitos) / barra (um), com círculo quando a chave estrangeira aceita NULL; passe o mouse para ver o nome da restrição. Chave composta e auto-relação funcionam.
- A disposição é automática: tabelas referenciadas à esquerda de quem as referencia, ordenadas para cruzar pouco, relações que pulam colunas contornam as tabelas no meio, tabelas sem relação numa grade embaixo.
- **Arrastar** uma tabela (as relações a seguem; a posição fica gravada por conexão/esquema) · arrastar o fundo move, **roda do mouse** dá zoom · **clique** numa tabela ou relação destaca o que está ligado (Esc limpa) · **Ctrl/Shift+clique** soma ou tira uma tabela da seleção · **duplo clique** abre a tabela na aba de dados.
- **Passar o mouse** sobre uma relação, ou sobre uma coluna que tenha relação (chave estrangeira ou a coluna referenciada), acende a relação e as **colunas das duas pontas** (chave composta acende todas) e esmaece as outras; um balão mostra `pedido.cliente_id → cliente.id`.
- **Painel lateral** (botão **Detalhes**): ao selecionar uma tabela mostra colunas (tipo, null, auto, gerada) com `→ tabela.coluna` / `← quem a usa`, as relações de entrada e de saída (clicáveis) e os **índices** (nome, único/primário, método, colunas, definição), lidos do servidor na hora. Com uma relação selecionada mostra as colunas e se é obrigatória ou opcional; com várias tabelas, o conjunto. **Arraste a borda esquerda** para mudar a largura (duplo clique: volta ao padrão); o DBaser lembra dela nos próximos diagramas. Nomes que não cabem continuam na linha de baixo.
- **Foco na vizinhança** (**Focar**, atalho **F**, ou o botão no painel lateral): redesenha só a seleção e as tabelas a até **N níveis** de relação (1 a 4, ou todos), seguindo **pais e filhos**, **só pais** (o que a tabela referencia, e o que isso referencia…) ou **só filhos** (quem a referencia…). Com várias tabelas selecionadas, soma as vizinhanças. A barra mostra "foco: …" e **Sair do foco** volta ao diagrama inteiro; a disposição do foco é temporária (não sobrescreve a que você arrumou). Mermaid, DDL e as imagens do que está na tela valem para o foco.
- **Mermaid** e **DDL** (botões da barra e do painel): copiam para a área de transferência, **das tabelas selecionadas** (sem seleção, de todas — ou só do foco), o diagrama `erDiagram` (cardinalidade, linha cheia/pontilhada) e o **DDL completo lido do banco**, e oferecem abrir num editor (o DDL já ligado à conexão).
  - **DDL completo**: defaults, identity/serial, colunas geradas, CHECK, UNIQUE, chaves primárias, **chaves estrangeiras com ON DELETE/ON UPDATE**, índices (parciais, DESC, INCLUDE) e, no PostgreSQL, comentários e collation; views com a definição. PostgreSQL e SQL Server são montados dos catálogos; MySQL usa `SHOW CREATE`; SQLite e DuckDB devolvem o texto guardado (o DuckDB com as sequências que os defaults usam). As tabelas saem referenciadas-antes (onde as chaves vão dentro do `CREATE`) ou com as chaves/índices em comandos no fim; no SQL Server os comandos vêm separados por `GO`.
  - **Triggers**: o texto de cada um, na seção **Triggers** (um trigger desabilitado sai com o `DISABLE TRIGGER` correspondente). No PostgreSQL vêm junto, antes das tabelas, as **funções** que eles chamam (as de extensões e do sistema ficam de fora). O DBaser executa esse script porque o divisor de comandos passou a entender corpos `BEGIN … END` (veja abaixo).
  - **Partições**: PostgreSQL (`PARTITION BY` no pai, um `CREATE TABLE … PARTITION OF` por partição com o limite exato ou `DEFAULT`, sub-partições, índices do pai sem o `ONLY` para nascerem nas partições; até 2000 partições, com aviso se passar); MySQL (já vêm dentro do `SHOW CREATE TABLE`); SQL Server (`CREATE PARTITION FUNCTION` e `SCHEME` antes das tabelas e `ON esquema(coluna)` na tabela e nos índices; os filegroups viram `[PRIMARY]`, com aviso). Herança tradicional do PostgreSQL (`INHERITS`) sai com um aviso de ordem.
  - **Permissões** (seção **Permissões**, sempre a última, para dar para cortá-la): PostgreSQL — dono (`OWNER TO`), `GRANT` de tabela e de coluna (com `WITH GRANT OPTION`), segurança por linha (`ENABLE/FORCE ROW LEVEL SECURITY`) e `CREATE POLICY`; MySQL — `GRANT` de tabela e de coluna; SQL Server — `GRANT`/`DENY` de objeto e de coluna. **O script para se o usuário/papel não existir no destino**: crie-os antes ou apague a seção. SQLite e DuckDB não têm permissões.
  - **Opções**: `dbaser.ddl.triggers` e `dbaser.ddl.permissions` (padrão: ligadas); desligadas, a seção some e fica um aviso com a quantidade de triggers omitidos.
  - **Não inclui**: rotinas e tipos soltos (só as funções chamadas por triggers no PostgreSQL), eventos, opções de armazenamento/tablespace. O que não deu para ler do banco (conexão ocupada, erro) sai como esqueleto estrutural, com o motivo num comentário.
  - Um teste recria o DDL lido num esquema novo **nos 5 bancos** e confere estrutura, índices e **comportamento** (id automático, defaults, coluna gerada, CHECK, UNIQUE, ON DELETE CASCADE/SET NULL, view, o trigger disparando e o desabilitado continuando desabilitado, cada linha caindo na partição certa, os GRANTs, a política de linha).
- **Agrupar: por esquema** (aparece quando o diagrama mistura esquemas, ligado por padrão): uma caixa tracejada com o nome em volta das tabelas de cada esquema, os mais referenciados primeiro; relações entre esquemas que passariam por trás de uma tabela desviam por uma pista acima ou abaixo do diagrama.
- **Buscar tabela** (Enter vai para a próxima), **Colunas: todas / só chaves**, **Views** liga/desliga, **Reorganizar** (descarta as posições arrumadas), **Ajustar** à janela, **Atualizar** (relê o schema).
- O diagrama **volta** ao recarregar a janela ou fechar e abrir o VS Code: lê o schema de novo e mantém as posições que você arrumou. As abas de dados também voltam (a tabela, o filtro e a ordenação; alterações não salvas não sobrevivem) e o formulário de conexão também (como está gravado, não o que tinha sido digitado). Diagrama de uma conexão que foi removida nesse meio-tempo volta com um aviso.
- **SVG** (vetorial, autossuficiente) e **PNG** (2× de resolução) com cores fixas de fundo claro, boas para documentação.
- Uma relação que aponta para outro esquema mostra a tabela de lá como **externa** (esmaecida, só com as colunas referenciadas). O schema é lido **de uma vez** (2 consultas no PostgreSQL/MySQL/SQL Server). Acima de `dbaser.erdMaxTables` (300) ficam as mais ligadas por relações, com aviso.

## Servidor MCP (agentes de IA)

O DBaser pode liberar as conexões que você escolher para agentes de IA que você já usa, o **Claude Code**, o **Codex** da OpenAI e o **GitHub Copilot** (o chat do VS Code no modo agente), pelo [Model Context Protocol](https://modelcontextprotocol.io). O servidor vem **desligado** e só responde ao que o agente pede: o DBaser não tem um chat próprio.

**Ligar.** Na barra lateral do DBaser, vista **Servidor MCP** → *Ligar o servidor MCP* (ou **DBaser: Servidor MCP…** na paleta de comandos). Na primeira vez ele pergunta quais conexões liberar; os agentes só enxergam essas. Um item na barra de status (`MCP 2`) mostra o estado e quantas conexões estão liberadas, e abre o mesmo menu.

- O **Copilot** encontra o servidor sozinho: ele aparece entre os servidores MCP do chat do VS Code, já com o token.
- **Claude Code**: **DBaser: Conectar o Claude Code ao servidor MCP** roda `claude mcp add` no escopo do usuário, então vale em todos os projetos e na extensão do Claude Code. Abra uma nova sessão do Claude Code depois. Se o comando `claude` não for encontrado, o DBaser oferece copiar o comando para você rodar num terminal.
- **Codex**: **DBaser: Conectar o Codex ao servidor MCP** acrescenta o DBaser ao `~/.codex/config.toml` (ou à pasta do `CODEX_HOME`), o arquivo que o aplicativo do Codex, a extensão dele e o terminal dividem. Só a parte do DBaser muda no arquivo. Reinicie o Codex depois, ou abra uma nova sessão no terminal. O Codex também pode pedir a aprovação dele antes de executar uma consulta. Se o DBaser não conseguir mudar o arquivo, ele não altera nada e oferece copiar o trecho para você colar.

**O que o agente pode fazer.**

| Ferramenta | O que faz |
|---|---|
| `list_connections` | As conexões liberadas, o tipo e a linguagem que o `run_query` espera |
| `list_objects` | Bancos, schemas, tabelas, views, colunas, coleções e chaves, um nível por vez |
| `describe_table` | Colunas, chave primária, chaves estrangeiras nos dois sentidos e, se pedido, o DDL |
| `run_query` | Executa SQL, comandos do Redis ou código do shell do MongoDB; até `dbaser.mcp.maxRows` linhas por comando (500) |
| `export_query` | Executa uma consulta e salva o **resultado inteiro num arquivo** (CSV, TSV, JSON, JSONL, Excel, Parquet); o agente recebe só o caminho, o número de linhas, as colunas e uma prévia curta (3 linhas, ou nenhuma) |
| `explain` | Plano estimado de um comando SQL (ele não é executado; o que não é leitura pergunta antes, menos no modo automático) |

**A vista Servidor MCP**, abaixo das conexões na barra lateral do DBaser, reúne tudo num lugar só:

- **Servidor**: se está ligado, o endereço, um novo token e o log.
- **Agentes**: conecte o Claude Code e o Codex com um clique; o Copilot conecta sozinho.
- **Conexões**: uma caixa para cada uma. Marque, e os agentes podem usar aquela conexão; desmarque, e eles deixam de vê-la.

Uma conexão só é liberada quando você a marca, uma por uma. As pastas não contam: pôr uma conexão numa pasta, ou movê-la, nunca a abre para os agentes. **DBaser: Escolher conexões do MCP** mostra a mesma lista com um campo de busca.

| Conexão | O que os agentes podem fazer |
|---|---|
| Desmarcada | Não a veem (o padrão) |
| Marcada: *pergunta antes* | Leituras rodam na hora; o resto espera você |
| Marcada, com o raio: *modo automático* | Tudo roda sem perguntar, inclusive comandos que alteram ou apagam dados |

**O modo automático** é para tarefas simples com dados que não são críticos, como um banco local ou de testes. Ligue no raio que aparece numa conexão marcada quando você aponta para ela, e confirme; o escudo, no mesmo lugar, desliga. Enquanto houver alguma conexão nesse modo, o item da barra de status também mostra um raio. Desmarcar uma conexão também desliga o modo automático dela.

- Ele tira só a pergunta sobre consultas. Salvar um arquivo fora das pastas abertas continua perguntando, as leituras continuam no modo só leitura do banco, e tudo continua indo para o log e para o histórico.
- Nas conexões DuckDB e de arquivos, ele também deixa o agente ler e gravar arquivos do seu computador por SQL.
- As permissões do próprio agente são à parte. O Claude Code, por exemplo, pergunta antes de usar uma ferramenta até você permitir: `"permissions": { "allow": ["mcp__dbaser__run_query"] }` no `.claude/settings.json`.
- **Arquivos de regras** (`CLAUDE.md`, `.claude/rules/`, `AGENTS.md`, instruções do Copilot) são o lugar de dizer ao agente como se comportar nesse modo, e o servidor orienta os agentes a segui-los. Por exemplo, em `.claude/rules/banco.md`:

  ```markdown
  # Bancos de dados (DBaser)
  - Em "loja-dev" você pode criar, alterar e apagar linhas e tabelas sem me perguntar.
  - Nunca rode DROP DATABASE, TRUNCATE, nem UPDATE ou DELETE sem WHERE.
  - Depois de escrever, diga quais tabelas mudaram e quantas linhas.
  ```

  São instruções para o agente, não uma trava: o DBaser não lê esses arquivos, e um agente pode deixar de seguir uma regra. O acesso em si só muda no VS Code e fica neste computador, então nem um agente que edita arquivos nem um repositório clonado conseguem ligar o modo automático. Onde um erro custaria caro, deixe o modo automático desligado, ou use um usuário do banco com menos permissões.

**Leitura roda; o resto pergunta a você** (menos no modo automático).

- Um comando roda na hora só quando o DBaser o reconhece como leitura. SQL: `SELECT`, `WITH`, `VALUES`, `SHOW`, `DESCRIBE` e `EXPLAIN` sem escrita, sem `EXPLAIN ANALYZE` e sem funções com efeito colateral (`nextval`, `set_config`, `pg_terminate_backend`, `dblink`, `GET_LOCK`…). Redis: comandos de leitura (`GET`, `HGETALL`, `SCAN`…). MongoDB: `find`, `findOne`, `aggregate`, `countDocuments`, `distinct` e afins, com argumentos que são só dados (sem funções JavaScript, sem `$where`, `$function`, `$accumulator`, `$out` ou `$merge`). As conexões DuckDB e de arquivos rodam dentro do VS Code, com acesso ao seu disco e à rede, então ler direto um arquivo, uma URL ou outro banco (`read_csv('…')`, `FROM 'x.csv'`, `glob`, `getenv`, `postgres_scan`…) também pergunta; o agente consulta as tabelas e views da conexão pelo nome.
- **Todo o resto espera você**: um diálogo modal no VS Code mostra o comando inteiro (um script longo abre num editor ao lado) com **Executar** e **Cancelar**. Se você cancelar, nada roda e o agente fica sabendo. Um script com qualquer escrita pergunta uma vez, pelo script inteiro. Se um script que você aprovou deixar uma transação aberta (`BEGIN` sem `COMMIT`), todo comando pergunta, inclusive leitura, até a transação ser confirmada ou desfeita.
- No **PostgreSQL, MySQL/MariaDB e SQLite** cada leitura também roda no modo só leitura do próprio banco (uma transação `BEGIN READ ONLY` no PostgreSQL; `SET SESSION TRANSACTION READ ONLY` e `PRAGMA query_only` na sessão do MCP, nos outros): uma escrita que escapasse da checagem é recusada pelo banco. SQL Server, DuckDB, Databricks, MongoDB e Redis dependem só da checagem.

**Resultado grande vai para um arquivo, não passa pelo agente.** O `run_query` devolve no máximo `dbaser.mcp.maxRows` linhas por comando e, quando corta, sugere o `export_query`. Essa ferramenta grava até `dbaser.exportMaxRows` linhas (1.000.000) direto no disco, então dez mil linhas custam ao agente algumas linhas de contexto em vez da tabela inteira. O formato vem da extensão (`.csv`, `.tsv`, `.json`, `.jsonl`, `.xlsx`, `.parquet`; nada além disso é aceito, então um agente não sobrescreve código nem configuração por aqui); Excel e Parquet preservam os tipos das colunas, e texto continua texto, então zeros à esquerda de CEP e CPF ficam. Um caminho relativo parte da primeira pasta aberta no VS Code; **um caminho fora das pastas abertas pergunta a você** (diálogo com o caminho); um arquivo existente só é substituído quando o agente passa `overwrite: true`. O arquivo é gravado com um nome temporário ao lado e renomeado no fim, então uma falha nunca deixa meio arquivo. A consulta segue as mesmas regras do `run_query`. A resposta mostra as 3 primeiras linhas por padrão (até 10); com `preview_rows: 0` nenhum valor das linhas chega ao agente, só os nomes e tipos das colunas: peça isso quando a tabela tiver dados pessoais.

**Uma sessão só dele.** O MCP usa uma sessão separada de cada conexão, aberta no primeiro uso: ele nunca roda dentro de uma transação que você deixou aberta num editor, e os seus `SET` e tabelas temporárias não o afetam. O DuckDB não abre o mesmo arquivo duas vezes, então lá o MCP divide a sua sessão e espera a vez.

**Segurança.** O servidor só escuta em `127.0.0.1` (`dbaser.mcp.port`, 47317 por padrão), exige um token (criado uma vez e guardado no cofre de segredos do VS Code) e recusa pedidos cujo `Host` não seja `127.0.0.1` ou `localhost`, então uma página web não o alcança por DNS rebinding. **DBaser: Gerar novo token do MCP** troca o token: conecte de novo o Claude Code e o Codex depois (o Copilot acompanha sozinho). Conectar os dois grava o token nos arquivos de configuração deles, em texto puro. Cada chamada de ferramenta vai para o canal de saída **DBaser MCP** (**DBaser: Mostrar log do MCP**), e o que o agente executa entra no histórico de consultas marcado `MCP`.

**Várias janelas do VS Code.** Uma janela atende a porta; as outras mostram `MCP` com um ícone de aviso e assumem quando aquela janela fecha. Os diálogos de aprovação aparecem na janela que atende.

## Limitações conhecidas

A lista completa, por área. A versão curta está no [README](../README.pt-BR.md#limitações-conhecidas).


- **PostgreSQL**: por padrão uma conexão = um banco; para ver todos, escolha "Todos os bancos do servidor" na conexão.
- **Aba de dados**: não edita Databricks (sem aba ainda); no **MongoDB** não é transacional (as alterações de um Salvar são conferidas antes, mas se o servidor falhar no meio as anteriores ficam gravadas; o aviso diz quantas), não cria campos novos pela grade (use o editor) nem remove um campo (NULL grava `null`), e as colunas vêm dos documentos da página (um campo que só existe em outras páginas não aparece); no **Redis** lê só os primeiros 10 000 elementos de cada chave e não edita stream, JSON nem TTL; não edita colunas binárias, calculadas nem arrays; sem desfazer (Ctrl+Z) célula a célula (use **Descartar**); fechar a aba descarta alterações pendentes sem perguntar; filtro é a condição do `WHERE` em texto (sem construtor visual); o resultado de uma consulta digitada no editor só é editável quando é uma leitura simples de uma tabela com a chave primária (veja [Editar um resultado de consulta](#editar-um-resultado-de-consulta)), e a ordenação dele vale só para as linhas carregadas (a aba de dados ordena no servidor).
- **Autocomplete**: não conhece CTEs nem colunas de subconsultas (`FROM (SELECT …) x`); com o PostgreSQL em "todos os bancos" só completa dentro de um banco aberto pela árvore (a conexão da raiz não tem esquema padrão); o catálogo vale 5 min (DDL feito fora do DBaser só aparece depois, ou com **Atualizar**). A documentação das funções é uma seleção das mais usadas; no MySQL, no SQL Server, no SQLite e no Databricks, as outras funções do servidor não são listadas. Os exemplos são conferidos em cada banco, menos no Databricks. As células Python usam o autocomplete da extensão do Python.
- **EXPLAIN**: Mongo e Redis não têm; no SQL Server e no SQLite só o plano estimado.
- **Túnel SSH**: testado com um servidor SSH montado pelo próprio teste (`ssh2`) e **não com um OpenSSH real**; sem `ProxyJump`/vários saltos, sem `~/.ssh/config`; frase da chave só por campo (não pergunta na hora).
- **Comparar dados**: só tabelas/views de bancos SQL e arquivos (não Redis/Mongo/Databricks); as duas tabelas vão para a memória; datas com fuso diferente de UTC não são normalizadas (aparecem como diferentes); o script não trata dependências entre tabelas (FKs).
- **Diagrama ER**: o DDL completo não inclui rotinas soltas, eventos nem opções de armazenamento; o filegroup das partições do SQL Server vira `PRIMARY`; heap particionado no SQL Server não é lido; GRANT a usuário que não existe no destino faz o script parar; lê uma tabela por vez (em esquemas enormes leva alguns segundos) e é escrito para o **mesmo motor** (não traduz tipos entre bancos); no PostgreSQL uma tabela particionada sai sem a cláusula `PARTITION BY`; o painel lateral lê índices de uma tabela por vez (não há "ver todos os índices do esquema"); o agrupamento por esquema só existe quando o escopo mistura esquemas; relações entre esquemas que desviam passam por uma pista fora do diagrama (em muitas relações isso vira um feixe de linhas paralelas); só bancos SQL (Redis/Mongo/Databricks não têm); relações vindas de **outros** esquemas para o escopo não aparecem (só as que saem dele); a disposição automática não é ótima em esquemas com centenas de relações (use **Colunas: só chaves**, arraste e grave a disposição); relações são as **declaradas** no banco (chaves estrangeiras de verdade — não adivinha pelo nome das colunas); a aparência na tela com o tema do VS Code (cores) não tem teste automático (a exportação tem cores fixas).
- **Notebooks**: o arquivo não guarda saídas, então um gráfico só aparece depois que a célula dele é executada; os gráficos desenham as linhas buscadas (veja o botão **Limite**) e ainda não são exportados como imagem. Editar numa saída grava no banco e repete o comando daquela saída; executar a célula de novo troca as saídas.
- **Painéis**: são vistos dentro do VS Code, com as suas próprias conexões: não há uma página web para compartilhar. As opções de um filtro vêm de uma célula, até 10.000. O código Python não lê os filtros.
- **Edição de resultados de consulta**: só um SELECT simples de uma tabela com a chave primária inteira (sem junção, agrupamento, DISTINCT, função de janela ou CTE); só o banco principal do SQLite/DuckDB (não anexados nem tabelas temporárias); não em MongoDB/Redis. Se a consulta repetida depois de um Salvar bem-sucedido falhar, as alterações ficam gravadas e a grade mostra o erro.
- **PostgreSQL atrás de um pooler em modo transação** (PgBouncer, o host `-pooler` do Neon, a porta 6543 do Supabase): o DBaser não deixa nenhuma configuração dele na conexão dividida, mas o que você mesmo executa fica lá, para quem a usar depois. Para um `SET` ou uma tabela temporária, use a conexão direta.
- **MySQL**: o rollback da edição só vale em tabelas InnoDB (as de MyISAM gravam cada comando na hora).
- **SQL Server**: `decimal`/`numeric`/`money` chegam como número JS (>~15 dígitos perdem precisão; o `bigint` é exato, mas em T-SQL o literal `9223372036854775807` é `numeric`). `datetime2` perde a precisão abaixo de milissegundos; `datetimeoffset` é mostrado em UTC.
- **MySQL**: scripts com o comando `DELIMITER` não são entendidos; **triggers e rotinas com `BEGIN … END` funcionam** (o divisor os trata como um comando só, em MySQL, SQLite e SQL Server — também no editor de consultas). MariaDB deve funcionar (mesmo protocolo), mas não foi testado.
- **Redis**: respostas binárias (não UTF-8) podem chegar alteradas; a árvore lê até 10 000 chaves por pasta e só busca tipo/TTL de até 300 chaves por pasta; sem Cluster/Sentinel.
- **MongoDB**: o shell cobre as operações comuns (CRUD, agregação, índices, `runCommand`); não é um `mongosh` completo (sem `sh.*`, `rs.*`, `print`, `load`). Sem `mongodb+srv` testado (a string é repassada ao driver).
- Um lote com vários result sets mostra o último.
- Excel: planilhas ocultas e vazias ficam de fora; o cabeçalho é detectado pelo DuckDB (primeira linha).
- **Formulário de conexão**: os ícones dos tipos são **iniciais num círculo**, não logotipos; a descoberta lê só arquivos `.env*` (não `docker-compose.yml`, `appsettings.json`, `database.yml`…) e só do projeto aberto; o **Testar** vale 30 s e abre uma conexão à parte (não usa a da árvore); strings de conexão de tipos sem formato de URL conhecido (Databricks, arquivos) não são lidas, só copiadas (Databricks); a aparência com o seu tema do VS Code não tem teste automático (as cores vêm das variáveis do tema; foi conferida em captura só da página, com um tema escuro de teste).
- SQLite: sem opção de somente leitura no formulário; chaves estrangeiras ficam **ligadas**.
- **Servidor MCP**: o que roda sem perguntar é decidido lendo o texto do comando (mais o modo só leitura do banco no PostgreSQL, MySQL e SQLite), então uma função com efeito colateral que o DBaser não conhece, no SQL Server, DuckDB ou Databricks, poderia rodar como leitura; só o Claude Code, o Codex e o Copilot são configurados automaticamente; o ChatGPT no navegador ou no celular não alcança o servidor, porque ele só responde no seu computador; só funciona com o VS Code aberto; o diálogo de aprovação só se responde no VS Code, não pelo agente; cada resultado de leitura é cortado em `dbaser.mcp.maxRows` linhas e cerca de 200.000 caracteres.
- Só os pacotes para Windows x64 e Linux x64 (glibc) são gerados: o DuckDB traz um binário nativo por plataforma, então os pacotes para macOS, ARM e Alpine (musl) precisam ser gerados (e testados) nesses sistemas. No Linux, as suítes rodaram num contêiner com tela virtual, não numa sessão de desktop.
