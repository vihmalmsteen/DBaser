# Developing DBaser

[Português](development.pt-BR.md) · How to build, run and test DBaser from source, how the code is organized and why some things are the way they are. Overview and features: [README](../README.md).

## Run from source

```bash
npm install
npm run build          # generates out/extension.js, out/sqliteWorker.js and out/notebookRenderer.js
```

Open the folder in VS Code and press **F5** (the "Run Extension" configuration): a second VS Code window opens with DBaser loaded. Use `npm run watch` to rebuild on every change and *Developer: Reload Window* in that window to pick it up.

- **Requirements:** Node.js 20 or newer (the bundle targets Node 20) and VS Code 1.143 or newer (the SQLite driver uses the `node:sqlite` module that ships with VS Code's own Node; DBaser was developed on VS Code 1.149 and is tested from 1.143 on, all with Node 24). Docker is only needed for the database tests.
- **Minimum VS Code version:** `engines.vscode` in `package.json`. It stays at the version of the latest VSCodium, which comes out some time after VS Code; a higher one keeps DBaser from being installed there. `@types/vscode` must not be newer than it (`vsce` refuses to package), so the typecheck catches an API that the minimum does not have. The CI `integration-linux` job runs on the minimum and on the stable version.
- Excel files use DuckDB's `excel` extension, which is downloaded the first time (it needs internet that one time).
- UI texts live in translation catalogs generated from `l10n/fragments/`; `npm run build` and `npm test` regenerate them. See [`l10n/README.md`](../l10n/README.md) for the rules and how to add a language.
- Code comments and test names are written in Portuguese (pt-BR); identifiers and everything the user sees are in English.

## Package as a VSIX

`npm run package:win32-x64` builds `dbaser-win32-x64-<version>.vsix`; the `vscode:prepublish` script regenerates the translation catalogs and the bundle first. `npm run package:check` lists what goes inside.

**Linux, from Windows (Docker).** `npm run package:linux-x64` builds `dbaser-linux-x64-<version>.vsix` in a Linux container (`scripts/linux/Dockerfile`): `npm ci` there installs the Linux binaries, the unit tests run on Linux (Python with pandas and pyarrow included) and the package comes out at the project root. `npm run test:linux` also runs the integration, pipeline and folder suites in a real VS Code for Linux (downloaded, on a virtual display) against the unpacked package. Both install without install scripts (`--ignore-scripts`), as npm does here on Windows: `ssh2` then runs on its own JavaScript and the package does not carry its compiled optional parts.

**Why one package per platform.** DuckDB ships a native binary for each platform (`@duckdb/node-bindings-<os>-<cpu>`) and `npm install` fetches only the one for the machine it runs on. A package built on Windows therefore holds the Windows binary only and is published with `--target win32-x64`. To add a platform, install the dependencies for it (on that machine, or with `npm install --os=<os> --cpu=<cpu>`) and package with the matching `--target`. Windows x64 and Linux x64 (glibc) are built and tested; macOS, ARM and musl are not.

**What goes in the package.** The bundle (`out/`), `media/`, `l10n/`, the manifest and the Markdown files, plus `node_modules` only for what cannot be bundled (they are the `dependencies`): the DuckDB binary (`@duckdb/node-bindings` and the platform package), `lz4-napi` (native; the Databricks SDK uses it to decompress results) and `ssh2`. esbuild generates:

- `out/extension.js`, with pg, mysql2, tedious, ioredis, mongodb, pg-cursor and acorn bundled in;
- `out/vendor/duckdb-node-api.js` and `out/vendor/databricks-sql.js`, the DuckDB API and the Databricks SDK, each in its own file loaded only on the first connection of that type. The code's `require('@duckdb/node-api')` and `require('@databricks/sql')` point to them, and both packages live in `devDependencies`. When you update `@duckdb/node-api`, update `@duckdb/node-bindings` with it, to the exact version it asks for (`test/bundle.unit.ts` checks this);
- `out/vendor/mcp-sdk.js`, the three modules of `@modelcontextprotocol/sdk` the MCP server uses (server, Streamable HTTP transport, schemas), loaded only when the server starts;
- `out/vendor/echarts.js`, the parts of ECharts the notebook charts use (`renderer/echarts.mjs` lists them), which the output renderer imports only when there is a chart to draw. It and the files of the maps are plain scripts that register themselves in `globalThis.dbaserVendor` (`scripts/webVendor.mjs`, `renderer/vendor.mjs`), so the same file also works inside an exported dashboard;
- `out/vendor/leaflet.js`, `atlas.js` and `cities.js`, the same for the maps: Leaflet, the outlines of countries and Brazilian states with every place name, and the outlines of the Brazilian cities (the biggest, imported only when a map shows cities);
- `out/dashboard.js`, the page of the dashboards (`renderer/dashboard.mjs`): the same grid and charts as the notebook output, which import the same files of `out/vendor/`. **Export to HTML** (`src/core/dashboardExport.ts`) puts this page, the libraries it needs, the theme colors and the data in one file, where the page runs without the extension;
- `out/third-party-notices.txt`, with the license notices of the bundled packages (the ones that stay in `node_modules` carry their own), and `out/vendor/notices.json`, with the ones an exported dashboard has to carry.

The Databricks SDK's native "kernel" is not packaged: the SDK only loads it with the internal `useKernel` option, which DBaser does not use. `.vscodeignore` also trims documentation and tests out of `node_modules` (license files stay). The Windows package is about 23 MB and 140 files, the Linux one about 31 MB and 225, most of it the DuckDB binary. Above 100 `.js` files `vsce` warns "you should bundle your extension"; `test/bundle.unit.ts` fails before that.

**Test the package as it is installed.** `DBASER_EXTENSION_PATH=<folder> npm run test:integration` runs the integration suite against the `extension/` folder of an unpacked `.vsix` (no `devDependencies` in `node_modules`), as the CI `integration` job does. Run it after changing dependencies or `esbuild.mjs`.

## Publish to the Marketplace

The manifest is ready: `publisher` is `vitor-malmsteen` (the extension id is `vitor-malmsteen.dbaser`), `repository`, `bugs` and `homepage` point to the GitHub repository, `LICENSE.txt` is MIT, the version is in `package.json` and `"preview": true` shows a *Preview* badge. The repository must be public and contain `media/icon.png`, `assets/` and `docs/`: `vsce` rewrites the README's relative images and links to `raw/HEAD` and `blob/HEAD` URLs of that repository.

**Automated: push a version tag.** `.github/workflows/publish.yml` runs when a `v*` tag is pushed: it checks that the tag matches `version` in `package.json`, runs the typecheck, unit and browser tests, builds `dbaser-win32-x64-<version>.vsix` on Windows and `dbaser-linux-x64-<version>.vsix` on Ubuntu (unit tests on each), **waits for approval** in the `production` environment, publishes both with `vsce publish --oidc` and creates the GitHub Release with the two `.vsix` and that version's `CHANGELOG.md` notes. **There is no token**: the *Trusted Publishing* policy of the `vitor-malmsteen` publisher (Marketplace management page) trusts that workflow file (`publish.yml`) of `vihmalmsteen/DBaser` running in the `production` environment, which only accepts `v*` tags and requires a reviewer. Renaming the file or the environment breaks the policy.

1. In a branch: raise `version` in `package.json` above the published one, move the `[Unreleased]` entries of `CHANGELOG.md` under `## [<version>] - <date>`, run `npm run docs:check`, open a pull request (the CI `build` check must pass) and merge it.
2. Create the tag `v<version>` on the updated `main`, in one of two ways (the `v` is required: a tag without it, such as `0.1.2`, does not start the workflow):
   - `git tag v<version>` and `git push origin v<version>`: the workflow creates the GitHub release with the `.vsix` and the version's CHANGELOG notes;
   - or *Releases → Draft a new release* with a new tag `v<version>` on `main`: publishing the release creates the tag, which starts the workflow; it attaches the `.vsix` and keeps your title and notes.
3. In the *Actions* tab, open the *Publish* run and approve the `production` deployment. The same approval publishes to [Open VSX](#open-vsx).

**By hand (fallback): upload the file.** Build `npm run package:win32-x64` and `npm run package:linux-x64`, then on the [Marketplace management page](https://marketplace.visualstudio.com/manage) choose *New extension → Visual Studio Code* (or *Update* on an existing one) and drag each `.vsix` into the dialog (one per platform, same version). It validates the manifest and the publisher; a new version must have a higher `version` than the published one.

Publishing with a personal access token (`vsce login` / `vsce publish -p`) is no longer an option: Azure DevOps retired global PATs, the kind the Marketplace required, on December 1, 2026. The pre-release channel is `vsce publish --pre-release` (convention: an odd minor version for pre-releases); the workflow does not use it yet.

**Continuous integration** (`.github/workflows/ci.yml`, every pull request and push to `main`): `build` runs the typecheck, the translation check, unit and browser tests and `docs:check`, and keeps the `.vsix` as an artifact; it is the required check of the `main` ruleset. `integration` drives the extension in a VS Code downloaded by `@vscode/test-electron` (the database parts skip: Windows runners have no Linux containers). `build (linux)` and `integration (VS Code, linux)` do the same on Ubuntu with the Linux package (the latter on a virtual display, `xvfb-run`). The rulesets of the repository (`main` only through pull requests with `build` green; `v*` tags cannot be moved or deleted) are versioned in `.github/rulesets/` and imported under *Settings → Rules → Rulesets → New ruleset → Import a ruleset*.

**Changing the publisher changes the extension id**, and VS Code keys the extension's stored data by id: connections, history, secrets and unsaved-query drafts saved while the id was `local.dbaser` do not carry over to `vitor-malmsteen.dbaser`.

### Open VSX

[Open VSX](https://open-vsx.org) is the registry that VSCodium and other editors based on VS Code read. The `open-vsx` job of `publish.yml` publishes there the same two `.vsix` that go to the Marketplace, in the `vitor-malmsteen` namespace, with `ovsx publish --trusted-publishing`: **no token is stored** here either. It is a separate job, so a failure in one registry does not stop the other; *Re-run failed jobs* repeats only the one that failed.

**Set up once.** Open VSX only accepts a trusted publisher for an extension that already exists, so the first version is published by hand:

1. On [open-vsx.org](https://open-vsx.org/user-settings/profile), log in with GitHub, connect the Eclipse account and accept the *Publisher Agreement*.
2. Create a token in [*Access Tokens*](https://open-vsx.org/user-settings/tokens) and publish the `.vsix` files of a GitHub Release, one at a time:

   ```bash
   gh release download v<version> --pattern "*.vsix"
   npx ovsx publish dbaser-win32-x64-<version>.vsix -p <token>
   npx ovsx publish dbaser-linux-x64-<version>.vsix -p <token>
   ```

3. In [*Trusted Publishers*](https://open-vsx.org/user-settings/trusted-publishers), register for `dbaser`: provider GitHub Actions, user `vihmalmsteen`, repository `DBaser`, workflow `publish.yml`, environment `production`.
4. Delete the token: from the next version on, the workflow does not use one.

A registration cannot be edited: if the repository, the file or the environment is renamed, delete it and create another. It also stops working if every version of the extension is deleted from Open VSX.

## Tests

```bash
npm run typecheck
npm test                  # core, data tab (dialects/editing), grid logic (widths, order, exact sum, sorting, search, JSON), export and copy formats (Markdown, HTML, XML, SQL INSERT/IN), history, Excel, autocomplete, SQL reference, EXPLAIN, compare data, notebooks, SSH tunnel (pure parts), SQLite, DuckDB/files, Redis/Mongo (pure parts), Databricks (fake SDK) — no Docker
npm run test:db           # starts PostgreSQL, MySQL, SQL Server, Redis and MongoDB in Docker: driver contract, data tab (tableInfo + transactional editing on the 5 SQL), derived connections, EXPLAIN and ER diagram on the 5 SQL, the examples of the SQL reference, SSH tunnel (a test SSH server built with `ssh2`) in front of the databases, PostgreSQL behind a transaction pooler (PgBouncer), Redis/Mongo (and Mongo field autocomplete)
npm run test:db:down      # tears those containers down
npm run test:integration  # opens an isolated VS Code (temporary profile) and drives the extension end to end
npm run test:dashboard    # the same for the dashboards: a real page, filters, automatic refresh, permission, undo. `test:pipeline`, `test:pipeline-data`, `test:folders`, `test:connections` and `test:files` drive the other areas
npm run test:reload       # opens a VS Code DEVELOPMENT window (the F5 one), types into untitled queries, sends *Reload Window* and then kills and reopens VS Code: the text and the connection must come back (see "Unsaved queries are not lost"). Skips with a warning if VS Code is not found (`VSCODE_EXE`)
npm run test:browser      # the grid (also mounted in a ShadowRoot, several per page), editable results, the notebook output renderer, the "peek record" panels, the details panel of the ER diagram and the connection form page in a real Edge/Chrome, with real mouse and keyboard (double-click, drag, shortcuts, cascading menus). Uses `playwright-core` (only the driver, already in the dev dependencies) and the browser that is already installed; without either of them the tests warn and exit successfully. `DBASER_BROWSER=<path>` chooses the executable
npm run i18n              # checks the translation catalogs (every key translated, placeholders match, package.nls complete)
node scripts/i18n.mjs residual   # lists Portuguese literals that are not yet inside t()
```

- `test:db` uses its own containers (`dbaser-test-*`; ports 55432 Postgres, 53306 MySQL, 51433 SQL Server, 56379 Redis, 57017 Mongo, 56432 PgBouncer), without touching any others you may have.
  The SQL Server (~1.5 GB) and Mongo images are large. If the databases are not up, their tests are **skipped**, they do not fail.
- `test:integration` uses the installed VS Code (`%LOCALAPPDATA%\Programs\Microsoft VS Code\Code.exe`, or the `VSCODE_EXE` variable; without either, it downloads the stable version into `.vscode-test/`, as in CI). `DBASER_VSCODE_VERSION=<version>` downloads and uses that version instead (`minimum`: the one in `engines.vscode`);
  if the containers are up, it also exercises the databases through the real bundle, the connection form (create, edit, paste string, test, copy string, discover in `.env` with a real file in the test project) and the editors of each language. The **data tab** is genuinely driven (SQLite and PostgreSQL): the webview answers "test hooks" (turned on only by `DBASER_TEST_HOOKS=1`) with a snapshot of the screen, and the tests sort, filter, page, edit, save, force an FK violation, navigate by FK in both directions and export. What **cannot** be tested this way is the appearance (CSS/layout): that is for human eyes.

## Architecture

```
src/core        no `vscode` — runs in plain Node (tests, the MCP server, a future CLI)
  dump.ts · dumper.ts  SQL dump: each database's rules for reading the data back identical (dump.ts, pure) and the orchestrator over the `Driver` (dumper.ts)
  types.ts        Driver, DriverFactory, QueryResult, FieldSpec, NodeRef, TableInfo, SqlDialect…
  browse.ts       the tree in detail: folders by object type, sizes and counts such as `~246 rows, 80KB` (each driver has its own `*Browse.ts` with the catalog queries)
  connections.ts  ConnectionManager (lazy connection, dedupe, reconnection, connected/connecting/disconnected state with notices, derived connections "base#database", parallel sessions ("lanes", the MCP's), pluggable storage)
  sql.ts          script splitter (SQL by ';', GO, lines, blocks); isDml
  values.ts       values → safe JSON; quoteIdent/quoteLiteral
  dialects.ts     each SQL database's dialect: quoting, literals by type, pagination, transaction
  table.ts        data tab: paginated/filtered/sorted SELECT, UPDATE/INSERT/DELETE by PK, applyChanges (transaction)
  exportFile.ts   CSV/JSON; Parquet and Excel through DuckDB, with the types preserved
  history.ts      query history · xlsx.ts: sheet names straight from the ZIP
  sqlContext.ts   where the cursor is in a SQL (tokenizer, named tables, context) · catalog.ts: schema read from the tree, with expiry
  completion.ts · completionNosql.ts   suggestions for SQL, Mongo fields and Redis commands · signatureHelp.ts: which call the cursor is in (Parameter Info)
  sqlReference.ts · reference/   what each database's SQL has (functions, keywords, types), with signature, description and example · docPanel.ts: the text of the documentation panel, with the code already broken to the panel's width
  format/         SQL formatter: atoms.ts (the text's pieces, and the check that nothing but spacing and case changed) · nodes.ts (parentheses and CASE) · words.ts (what is a keyword and what is a name) · clauses.ts · layout.ts (queries and definitions) · script.ts (statements, blocks, routines) · printer.ts (fits it in the width)
  explain.ts      execution plan text, "read-only?" for ANALYZE
  readOnly.ts     "does this command only read?" for SQL and Redis, and each database's read-only mode, by transaction or by session (used by the MCP server and the dashboards)
  mcpAccess.ts    what AI agents may do with each connection (not shared, ask, auto)
  mcpTools.ts · mcpServer.ts   MCP tools over a host interface (shared connections, MCP session, approval) and the HTTP server (127.0.0.1, token, Host check)
  codexConfig.ts  DBaser in Codex's config.toml: rewrites only its own part, and saves only if the rest reads the same
  mcpExport.ts    export_query: where a file may be written (inside the workspace, data extensions only) and the atomic write in each format
  compare.ts      compare data across databases, diff text, sync script
  tunnel.ts       SSH tunnel (ssh2): server key, destination probe, local port · mongoUri.ts · fields.ts (conditional fields)
  connectionSettings.ts  reading the connections and folders of settings.json (written by hand, or by another computer)
  connectionDraft.ts  the form as pure logic: validates, splits configuration from secrets, suggests the name · connectionUrl.ts: reading and building connection strings · envDiscovery.ts: finding connections in environment variables (.env)
  notebook.ts     .dbnb file and the cells' HTML/text outputs (the alternatives to the grid) · charts.ts: the shape of a chart's configuration in the file · mapTiles.ts: the images of the optional street background of maps (download, cache on disk, limits)
  dashboard.ts     .dbdash file: cards, filters, options · dashboardPlan.ts: which cells of a notebook to run, and what a dashboard may run · queryTemplate.ts: `{{filter}}` and `[[ ]]` in the queries
  selectSource.ts · resultTable.ts · resultEdit.ts   editable query results: which table a SELECT reads and how each result column maps to it (pure), how the table is found in each database's catalog and the changes remapped to table columns, the shape sent to the grid
  erd.ts          ER diagram model (tables, columns, relations, external tables, limit) built by the drivers · erdExport.ts: Mermaid, structural DDL (skeleton/fallback) and the assembly of the full DDL (`composeDdl`) from `Driver.ddl`
src/drivers     one file per database; `index.ts` registers the factories
  serverFields.ts common fields of the server databases (host, port, user, password, database, SSL), errors
  postgres.ts · mysql.ts · mssql.ts            network SQL clients (pg, mysql2, tedious)
  duckdb.ts · sqlite*.ts                       DuckDB (+files) and SQLite (child process)
  redis.ts · redisCommands.ts                  ioredis; tokenizer, reply format (pure)
  mongo.ts · mongoShell.ts · mongoValues.ts    driver; mongosh-style shell; BSON values → grid
  mongoReadOnly.ts                             the closed set of shell scripts the MCP runs without asking (AST checked with acorn)
  databricks.ts                                injectable SDK (for the tests)
src/extension   glue with VS Code: tree, dump (dumpCommand.ts), connection form (connectionForm.ts + connectionHtml.ts; create/edit/discover/copy string), executor, editor↔connection binding, results panel,
                data tabs (tableView.ts), data files opened from the Explorer (fileEditor.ts: a custom editor that puts a data tab in the panel VS Code gives it; SQLite and DuckDB files go to a connection instead: databaseFiles.ts), export, history, autocomplete, plan (planView.ts), comparison (compareView.ts),
                notebooks (notebook.ts; the output grid in notebookOutputs.ts), dashboards (dashboard.ts = file, commands and page messages; dashboardRun.ts = running the cells), editable results (resultEdit.ts, resultCommit.ts), SSH server keys (sshHosts.ts), ER diagram (erdView.ts; its page in erdHtml.ts),
                MCP server (mcp.ts: on/off, token, Copilot provider, `claude mcp add`, Codex, approval dialog; mcpAccess.ts: shared connections, auto mode; mcpView.ts: the MCP Server view)
renderer        the notebook output renderer (index.mjs): bundled by esbuild into out/notebookRenderer.js and mounts the same grid (media/results.js) in a ShadowRoot per output; chartview.mjs = the chart tabs, panel and drawing on top of the grid, echarts.mjs = the parts of ECharts that go into out/vendor/echarts.js; pivotview.mjs = the pivot table, legend.mjs = the color legend it shares with the maps; mapview.mjs = the maps (Leaflet), maps/*.json = the outlines and names, generated by scripts/maps.mjs; dashboard.mjs = the page of the dashboards
media           connection form (connection.js/css: it only draws the `fields` and talks to the extension), grid webview (plain JS, virtualized; gridlogic.js is the DOM-free logic, tested in Node; chartlogic.js = the same for the notebook charts: types, fields, checks, date axis and the ECharts option; pivotlogic.js = grouping, ordering, highlighting and copying a pivot table; maplogic.js = recognizing places and the color scale of the maps; peek.js = the panels for the record a foreign key points to), ER diagram webview
                (erd.js = DOM, gestures, side panel; erdlogic.js = layered/grouped layout, routes, hover, relation geometry and SVG, DOM-free, tested in Node), icon, Redis language, filters.tmLanguage.json = the colors of `[[ ]]` and `{{filter}}`, injected into VS Code's SQL grammar (which reads `[[` as a name that never closes)
test/docker     compose of the test databases
```

**Adding a database** = implement `Driver` + a `DriverFactory` with its `fields` (and `language`, if it is not SQL) and register it in `drivers/index.ts`.
The "New Connection"/"Edit Connection" form is generated from the `fields`, so the UI does not change.

### Decisions

- **One connection = one session.** Transactions opened in separate executions, temporary tables, `SET`/`SELECT n` persist between executions, as in a terminal.
- **Row limit** (`dbaser.maxRows`, default 200; 0 = all, up to `dbaser.allRowsLimit`) without downloading the whole result: Postgres reads `max+1` through a cursor; MySQL interrupts with `KILL QUERY`; SQL Server cancels the request; Mongo closes the cursor; Databricks cancels the operation; SQLite/DuckDB read `max+1`.
- **Cancel** works in all of them: `pg_cancel_backend`, `KILL QUERY`, TDS attention, `AbortSignal` in Mongo, the operation's `cancel` in Databricks, `interrupt` in DuckDB; in Redis the connection is dropped (it even works for a blocked `BLPOP`) and in SQLite the child process is terminated. After cancelling, the connection works again on its own.
- **Automatic reconnection.** If the server drops the connection, the manager notices (`isAlive`) and reconnects on the next action.
- **SSL.** Default "Use SSL if the server offers it (recommended)" (tries TLS without validating the certificate and falls back to plain text if the server has no TLS, like `psql`/`mysql`); also "No SSL", "SSL, without validating the certificate" and "SSL, validating the certificate". MySQL 8 requires a secure connection on the first login (`caching_sha2_password`): with "No SSL" the message explains what to do, instead of accepting the risk of fetching the public key without TLS. Redis offers "No SSL / without validating / validating" (default: no SSL).
- **Redis tree with its own connections**, one per numbered database: browsing does not touch the `SELECT` of the query connection. A key's preview carries a `SELECT n` with it (and therefore changes the session's database, as in `redis-cli`).
- **Files via embedded DuckDB.** CSV, Parquet, Excel and JSON become a *view* per file in an in-memory DuckDB: full SQL (joins between files, aggregations) without separate parsers.
- **Numbers and dates without loss.** 64-bit integers and decimals reach the UI as text; dates and times arrive as the server writes them (no time-zone shift). The grid right-aligns by the column's *type*.
- **SQLite in a child process.** `node:sqlite` (built into VS Code's Node, no native module) is synchronous: in the extension host, a long query would freeze all of VS Code and could not be cancelled. Cancelling = killing the process. It requires a recent VS Code (tested from 1.143 on, Node 24): `StatementSync.setReturnArrays` does not exist in the Node of older ones, such as 1.101.
- **Lazy loading.** Each database library is only loaded on the first connection of that type (`tedious` alone takes ~160 ms): importing the extension takes ~40 ms and loads none. The Databricks SDK and the DuckDB API stay out of the main bundle, in `out/vendor/`.
- **Passwords and connection strings** go to VS Code's `SecretStorage`; the configuration (without secrets) lives in the user's `settings.json` (`dbaser.connections`, `dbaser.connectionFolders`), so Settings Sync carries it. Each connection notes the **names** of the secrets it has (`secretStorage`), which is how another computer knows it must ask. The file changes from outside (another window, by hand, the sync): `ConnectionManager.reload` adopts what changed and only closes the sessions whose address changed; a failed write rolls back. Only the user value is read, so a repository cannot bring connections.
- **`globalState` can lose a write**: VS Code keeps all the extension's keys in one block and echoes each write back, and the echo of an earlier one (the history writes on every query) undoes a later one. What must not vanish goes through `setState` (`src/extension/state.ts`), which checks and writes again.
- **VS Code tasks** (`.vscode/tasks.json`) are of the `process` type, without a shell: a terminal profile with `-NoExit -Command …` breaks `npm`/shell tasks.
- **Results in the bottom panel** (WebviewView), as in a SQL client; **table data in tabs** (WebviewPanel), because there is pending editing there that cannot vanish when another query runs in the panel.
- **Editing by literals, not parameters.** `Driver.execute` takes only text; the values become dialect literals, with the column's type deciding what comes out without quotes (and only if it matches a strict numeric format).
- **One connection = one session in the data tab too**: reads and writes go through the same `QueryRunner` as the queries and **do not run at the same time** on the same connection ("A query is already running").
- **Derived connections** (`base#database`) inherit the base's credentials and do not appear in the list; that is how PostgreSQL shows several databases.
- **Charts live in the cell** (`charts` and `id` in the `.dbnb`, version 3 of the format), not in a separate folder: the query and the chart that depends on its columns change in the same commit, and copying or moving the notebook takes both. The cell gets its fixed `id` with its first chart, so something outside the notebook can point to a cell and a chart. They draw with ECharts on a canvas; the checks, the date ticks and the option passed to it are in `media/chartlogic.js`, tested without a browser. Nothing is aggregated on the screen: a repeated X is reported, not added up. The pivot table is the exception, so it refuses a result cut by the limit until the person loads all the rows (`allRows` in the chart's options, read by `cellLimit`) or accepts a partial table.
- **Maps work offline.** The outlines are in the package: countries from Natural Earth (public domain), Brazilian states and cities from IBGE (CC BY 4.0, credited on the map and in `out/third-party-notices.txt`). `npm run maps` downloads the sources again and regenerates `renderer/maps/`; run it when a city is created, and `test/maps.unit.ts` checks the result. There is no geocoding: turning addresses or postal codes into coordinates would send data out. The street background is the one thing that uses the network, and the extension fetches it, not the output: the OpenStreetMap [tile policy](https://operations.osmfoundation.org/policies/tiles/) asks for an identifying `User-Agent`, at least 7 days of cache and no bulk download, which an `<img>` in a webview cannot do. The setting that allows it has `application` scope, so neither a notebook nor a folder can turn it on. Tests use a local server, never the public one.
- **A dashboard is a text file that points to cells** (`CustomTextEditorProvider`): undo, save and diff are VS Code's own, and the queries stay in one place, the notebook. The page only draws and asks; `DashboardRun` runs the cells with sessions of its own (three per connection, in the database's read-only mode when it has one) and with a DuckDB and a Python per notebook, apart from the notebook's. The text of a cell is checked twice, with every `[[ ]]` part in and as it goes to the database, by the same rules as the MCP server, and permission is stored as a hash of the code, on this computer. Filter values go in as literals of the database's dialect, never as raw text, and a cell whose number of commands grows with them does not run.
- **ER diagram in its own SVG**, without a graph library: the layout (layers + virtual nodes for long relations + neighbor averaging) and each piece's SVG live in `media/erdlogic.js`, the same code the screen uses to draw and to export. The integration test exports the PNG through VS Code's own renderer, so you can look at the result.
- **Generic autocomplete**: it only uses `children()` and the node kinds (container/relation/column), so it works for any driver; the default schema comes from the connection's hints (database/schema/catalog) and from `public`/`dbo`/`main`. The functions and procedures come from the driver's optional `routines()` (drivers/routines.ts).
- **SQL reference** (core/reference): one line per form, with letters saying which databases it is valid in and the parameters read from the signature text itself. Every example has to run on the databases it names and return the result written next to it: `test/sqlReference.ts` (part of `npm run test:db`) checks it, so add the example together with the entry.
- **The formatter is ours**, over the autocomplete's tokenizer: the library we tried broke `DELIMITER`, procedures and `AS type`, and refused `::` and backticks in a file without a connection. It is only allowed to change spacing and the case of the language's words, and `sameSql` checks that for every statement; one that fails the check comes out as it went in, so a layout bug makes ugly SQL, never different SQL. `test/format.unit.ts` formats every example of the SQL reference, and `test/sqlReference.ts` runs them formatted on the real databases.
- **Differences in VS Code's diff editor**, not on a screen of its own: it already aligns, highlights and navigates. Both sides are read into memory (configurable limit).
- **SSH tunnel in `ssh2`** (outside the bundle, in `node_modules`, like the DuckDB binary): each connection opens its own tunnel; the driver only sees `127.0.0.1:local-port`.
- **History in memory first**: the list lives in `QueryHistory` and `globalState` only stores it — the echo of the previous write lost entries in quick successive executions.
- **MCP server inside the extension host**, over HTTP on 127.0.0.1 with a token, not a separate stdio process: passwords live in VS Code's `SecretStorage`, which only the extension can read, and this way the server reuses the drivers, tunnels and catalog. Each shared connection gets its own session (`manager.driver(id, 'mcp')`), so the agent never runs inside a transaction the person left open, and the database's read-only mode can be switched on without touching the person's session (DuckDB, which cannot open a file twice, shares the session through the `QueryRunner`). What runs without asking is what `DriverFactory.isReadOnly` accepts; everything else waits for a modal dialog, unless the person turned on auto mode there. Which connections are shared, and how, lives in `globalState`, not in `settings.json` or in a project file, so that an agent that edits files cannot give itself permission. Access is never inherited from a folder: a connection dropped into one by mistake would be open to the agents without anyone choosing it.

## Documentation

- `README.md` and `README.pt-BR.md` are the front pages; `docs/user-guide*.md` and `docs/development*.md` are written by hand, in English and in Portuguese: keep the two languages in step when you change one.
- `docs/reference*.md` (commands, settings, shortcuts) is **generated** from `package.json` and the `package.nls*.json` files: run `npm run docs` after changing a command or a setting.
- `npm run docs:check` fails if the reference is out of date or if a relative link, an anchor or an image in the Markdown files points to nothing.
- Screenshots and demos live in `assets/`.
