# Changelog

All notable changes to DBaser are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [semantic versioning](https://semver.org/) (while it is `0.x`, minor versions may change behavior).

## [Unreleased]

### Fixed

- **PostgreSQL behind a transaction pooler** (PgBouncer, Neon, Supabase): DBaser could leave its own settings on the connection that the pooler shares with other applications, and break them. After reading a table's DDL (dump, ER diagram, MCP) they could stop finding their tables (`relation does not exist`), and after an MCP or dashboard read, on PgBouncer before 1.26, they could not write (`cannot execute INSERT in a read-only transaction`). Reads now run in a read-only transaction of their own, and nothing stays on the connection. This also keeps the database's own protection against writes working there.

## [1.0.2] - 2027-01-01

### Added

- **MCP Server view** in the DBaser side bar, below the connections: turn the server on and off, connect Claude Code and Codex, generate a new token, and check, one by one, the connections that AI agents can use. While the server is off, the view explains what it is for.
- **Auto mode for the MCP server** (off by default), connection by connection: agents run everything without asking you, including commands that change or delete data, for simple work on data that is not critical. The lightning bolt on a shared connection turns it on, after a confirmation, and agents are told to follow your rules files (`CLAUDE.md`, `.claude/rules`, `AGENTS.md`…) there. Saving a file outside the open folders still asks.

### Changed

- **DBaser: Choose MCP Connections** lists the connections in the order of the tree and shows the folder of each one.

## [1.0.1] - 2026-12-30

### Changed

- DBaser now installs on VS Code 1.143 or newer (before, 1.149), which includes the current VSCodium.

### Fixed

- With several VS Code windows open, saving the copy of the unnamed queries in two of them at the same moment could damage the file and lose the copies of other projects. The windows now take turns, and a file that cannot be read for a moment is no longer taken for an empty one.

## [1.0.0] - 2026-12-26

### Added

- **Connections in the user settings** (`dbaser.connections` and `dbaser.connectionFolders` in `settings.json`), so Settings Sync takes them to your other computers. Passwords stay in each computer's secret storage: the connection only lists which ones it has (`secretStorage`), and a computer without one asks for it when connecting. The list can be edited by hand and changes show up in the tree right away; connections in a workspace's settings are ignored. Existing connections are moved the first time, with a notice; if you update with VS Code open, DBaser first asks you to reload the window, because until then VS Code refuses to save them. To keep them out of the sync, add `dbaser.connections` to `settingsSync.ignoredSettings`.
- **More buttons on the connection's row**: New Notebook, Refresh Connection, Dump Database… and Edit Connection, beside Connect/Disconnect and New SQL Query.
- **Refresh Connection**: rereads one connection's tree without closing its session (open transactions and temporary tables stay).
- **Dump Database… on the connection of a server** (PostgreSQL, MySQL, SQL Server), not only on its databases and schemas: it asks which database when there are several.
- **Show Definition button on views**, as on procedures and triggers.
- **Open with DBaser** in the Explorer's context menu, for Parquet, CSV, TSV, Excel and JSON files: the file opens in the data tab (read-only, with filter, sort and export) without creating a connection, and rereads itself when it changes on disk. **Choose Sheet…** switches sheets in Excel files. DBaser is also in *Open With…*, where it can be made the default editor of a file type.
- **Open with DBaser** on a SQLite (`.sqlite`, `.db`…) or DuckDB (`.duckdb`, `.db`…) file goes to the connection that already uses it, or creates one.
- **Documentation in the autocomplete** (`Ctrl+Space`), in SQL files and notebook cells: functions, keywords and types show how they are written, what they do and an example, for the database of the connection (or for all of them, without a connection). It also suggests the functions and procedures of your database, types and constraints in `CREATE TABLE`, and works inside the body of PostgreSQL and MySQL routines.
- **Parameter Info** (`Ctrl+Shift+Space`, or when typing `(` and `,`): the signature of the function or procedure around the cursor, with the current parameter highlighted.
- `dbaser.autocomplete.enabled` and `dbaser.parameterInfo.enabled` turn each one on and off.
- **SQL formatter** for SQL files and notebook cells, through VS Code's own commands: Format Document (`Shift+Alt+F`), Format Selection, Format Notebook and format on save. It reads the SQL of the connection's database, including procedures, triggers, `DELIMITER` and `GO`, and changes only spacing, line breaks and the case of keywords. Settings: `dbaser.format.enabled`, `dbaser.format.keywordCase`, `dbaser.format.functionCase` and `dbaser.format.lineWidth`.
- **Standalone nodes** checkbox in the pipeline graph: hides the cells that use no other cell and that no other cell uses, such as DDL and one-off queries (`dbaser.pipeline.showStandaloneNodes`).
- **The value panel shows the whole row**: every column of the selected row with its type and value, not only the selected cell, in query results, data tabs and notebooks. The selected column comes in full; click another one in the panel to select it. The **JSON** button shows the whole row as a JSON object, ready to copy.
- **Column filters** in every grid (query results, data tabs, notebooks and dashboard tables): the funnel in a column's header lists its values with their row counts. Type text or a regular expression to narrow the list and the grid, or tick the values you want. They apply to the loaded rows, without another query, and copy and export follow them.
- **Click the top-left corner of a grid to select everything**, as `Ctrl+A` does.
- **Copied cells light up for a moment** when a copy is done: `Ctrl+C`, Copy all, Copy as and the value panel. `Ctrl+C` with rows chosen by their number now copies the whole rows, not only the active cell.
- **Resizable details panel in the ER diagram**: drag its left edge (double-click: default width). The width is kept for the next diagrams.
- **Charts in notebooks**: **Create chart** in a cell's result draws it as bars, line, scatter, KPI, donut, histogram or Sankey. You choose the columns, a cell can have several charts, and tabs switch between the table and each chart. A line chart can have a **secondary Y axis**, with its own scale, prefix, suffix and decimals. The configuration is saved in the `.dbnb` file with the query; notebooks with charts use version 3 of the format, which older DBaser versions refuse to open.
- **Pivot tables**, one more chart type, in notebooks, dashboards and exported files: choose the rows, the columns and one or more values (sum, average, count, minimum or maximum), with totals, sorting by a click and copying to a spreadsheet. Each value can be **highlighted** with a color scale (over the whole table, each row or each column) or with rules (greater than, less than, between, N largest, N smallest). It only adds up complete results: when the limit cuts the query, **Load all** fetches the rest for that cell alone.
- **Maps in notebooks**, two more chart types. **Point map**: one point per row by latitude and longitude, with size, legend and label. **Region map**: countries, Brazilian states or Brazilian cities colored by a value, recognized by name, abbreviation or code (ISO, IBGE). The outlines come with the extension and work offline. A street background is optional and off by default: it asks before downloading anything (`dbaser.map.streets`), and the server can be changed (`dbaser.map.tileServer`, `dbaser.map.tileAttribution`).
- **Dashboards** (`.dbdash` files): charts, tables and text from notebook cells on one screen. Add them with the button on each cell or with **New Dashboard…**, then drag and resize the cards. The dashboard runs the queries by itself, without opening the notebook, and can refresh every few seconds. It only runs what reads: Python and cells that read files directly ask once, one by one or all together, and commands that write never run. `dbaser.dashboard.refreshOnOpen` chooses whether it runs when opened, and `dbaser.dashboard.allowWithoutAsking` (off by default) stops the questions. When a notebook is moved or renamed, **Change notebook path…** points all its cards and filters to the new file.
- **Export a dashboard to HTML**: one file that opens in any browser, without VS Code or an internet connection, with the layout and colors of your theme. Tooltips, legends, map zoom and table sorting still work. The filters show what was chosen, and the file carries only the data that the cards show.
- **Dashboard filters**: a list with values returned by a query, text, number or date. In the cell, write `[[AND product IN ({{product}})]]`: DBaser puts the chosen values there, quoted for the database, and leaves out the part between `[[ ]]` when nothing is chosen, as when the cell runs in the notebook. A **required** filter makes the queries that use it wait until a value is chosen, so a dashboard never loads everything by accident. A **default value** is already chosen when the dashboard opens, so the first run is filtered.
- **Select Python Interpreter** at the top of the notebook, and with a click on *Python* in a cell's status bar: lists the project's virtual environments and the Pythons of the computer, with their version and whether they have pandas and pyarrow. The choice is kept in the project's settings (`dbaser.python.path`).
- **Autocomplete between Python cells**: what the other cells imported and defined, such as `pd.` after another cell ran `import pandas as pd`, plus variables, functions, objects' attributes and node names.
- **Paths from the project folder** in notebooks: `${workspaceFolder}/output/x.csv` works in the `file:` of a write cell, in `COPY ... TO`, in the files that Local cells read and in `dbaser.write()`. New write cells use it when the file is inside the project, `file:` has autocomplete for folders and files, and the output tells the full path of the file that was written.
- **Codex on the MCP server**: **DBaser: Connect Codex to the MCP Server** adds DBaser to the configuration shared by OpenAI's Codex app, its editor extension and the terminal. The rest of the file stays as it was.

### Changed

- Striped rows are now the standard look of every grid; the Striped button and the `dbaser.zebraRows` setting are gone.
- The Wrap button of the value panel is gone: long text always wraps, and the panel can be made wider.
- Exported CSV files are marked as UTF-8 (`dbaser.csv.bom` is now on by default), so Excel shows accented characters correctly.
- The language list of a notebook cell only shows JavaScript and Redis in notebooks that use a MongoDB or Redis connection, the ones those languages are for.

### Fixed

- With the grid scrolled sideways, the text of the columns showed through the row number of the row under the mouse.
- Long table, column and type names were cut off in the details panel of the ER diagram; they now continue on the next line.
- The connections shared with the MCP server could be forgotten when they were chosen right after running queries. The same could happen to the tables arranged by hand in the ER diagram.
- Autocomplete in notebook cells only worked when there was a single SQL connection; it now uses the connection of each cell.
- Autocomplete in the Local cells of a notebook did not show the tables created in Python cells until a query used them, and could take up to 5 minutes to show the result of another cell or a changed column. They now show up as soon as the cell runs, with columns and types.
- Autocomplete wrote `CURRENT_DATE()` and `CURRENT_TIMESTAMP()`, with parentheses that PostgreSQL refuses.
- Scripts were split in the wrong place at a `;` after an escaped quote in a MySQL or Databricks `"text"` or a PostgreSQL or DuckDB `E'text'`, and after a quote or a `;` in a MySQL `#` comment.
- A notebook cell edited and then put back as it was is no longer marked as outdated in the pipeline.
- Appending from a notebook to a CSV saved by Excel or exported by DBaser left it with mixed line endings, and DBaser could no longer read it; the new lines now end like the ones already in the file.
- Queries that use `replace()` or `truncate()`, or that start with `FROM`, `PIVOT` or `SUMMARIZE` in DuckDB, were taken for writes: the MCP server asked before running them and EXPLAIN ANALYZE refused them.
- On DuckDB and Files connections, the MCP server asked before running a query just because a column name or a text had a `/`, as in `"Ticket/Product"` or `'%m/%Y'`. It now asks only when a path is in the place of a table.
- A Files connection reread after a notebook writes one of its files now also shows the new columns of tables that were already expanded.
- A Python cell could refuse to run, saying that another cell "has no result yet", when it created the variable itself or when that cell had already run and left something other than a table, such as an import or a number.
- A Python cell that read the result of another cell and kept it under the same name (`sales = pd.concat([sales, new])`) added the same rows again on every run, also in dashboards. It now always starts from the original result, and the pipeline graph shows the arrow that was missing.
- `dbaser.table()` and `dbaser.write()` with the name of a table that was only in Python failed, and so did using a table from a Local cell that creates more than one.
- The basedpyright extension flagged as undefined the names that a Python cell got from another cell of a `.dbnb` notebook. Its problems are now off in these notebooks (`basedpyright.analysis.ignore`).

## [0.1.8] - 2026-12-23

### Added

- **MCP `export_query`**: an agent can save a query's whole result to a file (CSV, TSV, JSON, JSONL, Excel, Parquet) and get back only the path, row count, columns and a short preview, so big results no longer have to pass through its context. Up to `dbaser.exportMaxRows` rows; data extensions only; a relative path starts at the open folder, a path outside it asks you, and an existing file is only replaced on request. `run_query` points to it when a result is cut. `preview_rows` sets the preview (3 rows by default, up to 10); with `0` no row values reach the agent, for tables with personal data.

## [0.1.7] - 2026-12-21

### Added

- **Linux x64 package** (`dbaser-linux-x64-<version>.vsix`, glibc): built and tested on Linux (unit tests, and the integration, pipeline and folder suites in a real VS Code for Linux), published alongside the Windows one. `npm run package:linux-x64` builds it from Windows through Docker.
- **MCP server for AI agents** (off by default; **DBaser: MCP Server…**): Claude Code and GitHub Copilot can list the connections you share, browse their objects, describe tables, run queries and get execution plans. Reads run right away; a command that may change data or schema opens a dialog with the whole command and runs only if you approve. In PostgreSQL, MySQL and SQLite the agent's session is also in the database's own read-only mode for reads. The server listens only on `127.0.0.1` with a token, uses a session separate from yours, logs every call to the **DBaser MCP** output and puts what it runs in the query history marked `MCP`. Copilot finds it by itself; **Connect Claude Code to the MCP Server** runs `claude mcp add` for you. Settings: `dbaser.mcp.enabled`, `dbaser.mcp.port`, `dbaser.mcp.maxRows`.

### Fixed

- The package no longer picks up local files from the project folder (a Python `.venv`, personal notes, manual test outputs, older `.vsix` files).

## [0.1.6] - 2026-12-18

### Added

- **Folders and order in the connection tree**: group connections in folders (nested), reorder them by dragging (onto a folder: inside it; onto a connection: before it; empty space: top level) or with *Move to Folder…* / *Move Up* / *Move Down*; *New Connection Here* on a folder; deleting a folder never deletes connections (they move up).
- **Notebooks as pipelines** (prototype): each code cell is a named node; a cell can run on its own connection, on **Local** (a DuckDB inside the notebook where every node's result is a table, so one SQL query joins sources) or in **Python** (nodes arrive as pandas DataFrames, or `dbaser.Table` without pandas; a table as the last expression becomes the node; `dbaser.sql()` queries any saved connection). `COPY node TO 'file'` exports relative to the notebook's folder. Cell status bar shows the node name, where it runs and what it uses. New settings `dbaser.python.path` and `dbaser.pipeline.maxRows`. Notebooks that use this are saved as version 2 of the `.dbnb` format; plain SQL notebooks stay version 1.
- **Pipeline graph** in its own *Pipeline* tab of the panel (*Graph* view): one node per cell, arrows for "uses the result of" (dashed for Python variables), where each node runs, rows, state and *outdated* nodes; click goes to the cell, double-click runs it, and the bar runs a cell with everything upstream or downstream of it. Running several cells stops at the first failure.
- **Write a node to a table**: a write cell (`from:`, `table:`, `mode: append | overwrite | create`) loads a node into a table of the cell's connection — PostgreSQL, MySQL, SQL Server, SQLite, DuckDB, Databricks — creating it with types from the node, in one transaction that is undone on failure. Also `dbaser.write()` in Python.
- Renaming a node also renames it in the cells that use it.
- **The node is a named object**: each run notes the tables a cell created or changed (Python variables, `CREATE TABLE/VIEW` in a Local cell); the node is the one named like it, so nothing has to be displayed to enter the pipeline. An automatic name adopts a cell's single table; with several, the status bar lists them to pick from. Python tables reach the notebook's DuckDB only when a Local or write cell names them.
- **Write a node to a file**: `file:` in a write cell (CSV/TSV, Parquet, Excel, JSON/JSONL by extension, relative to the notebook folder), with `overwrite`, `create` and `append` (CSV appends at the end; Parquet, Excel and JSON are read, joined by column name and written again), CSV delimiter/header and Excel sheet options, written atomically. Also `dbaser.write(..., file=...)`.
- **Files connections can list a file that does not exist yet, or is empty** ("New file…"): shown as *not created yet*, and read again when the pipeline writes it; an unreadable file is shown with the reason instead of failing the whole connection. A write cell whose connection is a Files connection writes one of its files (`table: name`).
- **Pages in notebook outputs**: 10 rows per page by default (`dbaser.notebookPageSize`), over the rows already fetched.
- Restarting or force-stopping Python now kills the whole process tree (a venv's `python.exe` on Windows is a launcher that left the real interpreter running).
- **Pipeline objects** (*Objects* view of the Pipeline tab): the tables of the notebook's DuckDB — a cell's node, `dbaser.save`, or left without a cell — and the tables it writes to connections; open, rename and delete them, or delete every table without a cell. New node names skip the names of existing tables.

### Fixed

- **Databricks**: a failing query no longer closes the connection. Any error whose text mentioned "session" (the server's Java trace always does, `SparkSession`) or "expired" was taken for a lost session; now only network errors, HTTP 401/403 and invalid/expired session handles reconnect. Error messages also come without the Java exception prefix and stack trace.


## [0.1.5] - 2026-12-17

### Added

- **Notebooks as pipelines** (prototype): each code cell is a named node; a cell can run on its own connection, on **Local** (a DuckDB inside the notebook where every node's result is a table, so one SQL query joins sources) or in **Python** (nodes arrive as pandas DataFrames, or `dbaser.Table` without pandas; a table as the last expression becomes the node; `dbaser.sql()` queries any saved connection). `COPY node TO 'file'` exports relative to the notebook's folder. Cell status bar shows the node name, where it runs and what it uses. New settings `dbaser.python.path` and `dbaser.pipeline.maxRows`. Notebooks that use this are saved as version 2 of the `.dbnb` format; plain SQL notebooks stay version 1.
- **Pipeline graph** in its own *Pipeline* tab of the panel (*Graph* view): one node per cell, arrows for "uses the result of" (dashed for Python variables), where each node runs, rows, state and *outdated* nodes; click goes to the cell, double-click runs it, and the bar runs a cell with everything upstream or downstream of it. Running several cells stops at the first failure.
- **Write a node to a table**: a write cell (`from:`, `table:`, `mode: append | overwrite | create`) loads a node into a table of the cell's connection — PostgreSQL, MySQL, SQL Server, SQLite, DuckDB, Databricks — creating it with types from the node, in one transaction that is undone on failure. Also `dbaser.write()` in Python.
- Renaming a node also renames it in the cells that use it.
- **The node is a named object**: each run notes the tables a cell created or changed (Python variables, `CREATE TABLE/VIEW` in a Local cell); the node is the one named like it, so nothing has to be displayed to enter the pipeline. An automatic name adopts a cell's single table; with several, the status bar lists them to pick from. Python tables reach the notebook's DuckDB only when a Local or write cell names them.
- **Write a node to a file**: `file:` in a write cell (CSV/TSV, Parquet, Excel, JSON/JSONL by extension, relative to the notebook folder), with `overwrite`, `create` and `append` (CSV appends at the end; Parquet, Excel and JSON are read, joined by column name and written again), CSV delimiter/header and Excel sheet options, written atomically. Also `dbaser.write(..., file=...)`.
- **Files connections can list a file that does not exist yet, or is empty** ("New file…"): shown as *not created yet*, and read again when the pipeline writes it; an unreadable file is shown with the reason instead of failing the whole connection. A write cell whose connection is a Files connection writes one of its files (`table: name`).
- **Pages in notebook outputs**: 10 rows per page by default (`dbaser.notebookPageSize`), over the rows already fetched.
- Restarting or force-stopping Python now kills the whole process tree (a venv's `python.exe` on Windows is a launcher that left the real interpreter running).
- **Pipeline objects** (*Objects* view of the Pipeline tab): the tables of the notebook's DuckDB — a cell's node, `dbaser.save`, or left without a cell — and the tables it writes to connections; open, rename and delete them, or delete every table without a cell. New node names skip the names of existing tables.

## [0.1.4] - 2026-12-15

### Added

- **Allowed values when editing a cell**: a column that only accepts the values of a list opens that list below the cell editor (current value highlighted, NULL last when allowed; arrows, Enter, Tab or click choose; typing filters). The list comes from MySQL/DuckDB `ENUM`, PostgreSQL enum types and domains, `CHECK (col IN (...))`-style constraints in MySQL, PostgreSQL, SQL Server, SQLite and DuckDB, and MongoDB collection validators (`$jsonSchema` `enum`, `$in`). Works in the data tab, editable query results and notebook outputs.

### Changed

- **Foreign-key peek**: clicking the relationship icon (or Alt+F12) again closes the record panel it opened; while open, the icon stays highlighted.

## [0.1.3] - 2026-12-11

### Changed

- **Smaller package**: about 23 MB and 132 files (was about 36 MB and 3,300 files). The DuckDB API and the Databricks SDK are now bundled into their own files, still loaded only on the first connection of their type, and the Databricks SDK's native kernel, which DBaser does not use, is no longer shipped. The license notices of the bundled libraries are in `out/third-party-notices.txt`.

## [0.1.2] - 2026-12-11

### Added

- **System objects in the connection tree**, after the user's and marked *system*: MySQL `information_schema`, `mysql`, `performance_schema` and `sys`; SQL Server `master`, `model`, `msdb`, `tempdb` and the `sys` / `INFORMATION_SCHEMA` schemas; SQLite *System tables* (`sqlite_schema`, `sqlite_sequence`…); DuckDB `information_schema` and `pg_catalog`; MongoDB `admin`, `config`, `local` and `system.*` collections; Databricks `system` catalog and `information_schema`. Their data tab and editable results are read-only.
- **Foreign-key peek in query results** (bottom panel and notebook outputs): a `SELECT` of one table shows the relationship icon on foreign-key cells, peeks at the referenced record in the same floating panel as the data tab, and offers *Go to the referenced record* / *Referencing records* (also Ctrl+click). Works when every column of the key is in the result, even without the primary key.

### Changed

- **"All rows"** now goes up to 100,000,000 rows by default (`dbaser.allRowsLimit`), the same maximum accepted by "Other value…" (it was 1,000,000).

### Fixed

- An **ER diagram** left open when VS Code was closed came back as an empty editor group. ER diagrams, data tabs (table, filter and sort) and the connection form now come back after closing and reopening VS Code or reloading the window.

## [0.1.0] - Preview

First public preview.

### Added

- **Connections** to PostgreSQL, MySQL / MariaDB, SQL Server, SQLite, DuckDB, Redis, MongoDB and Databricks, and to CSV, Excel, Parquet and JSON files (through an embedded DuckDB). A form in an editor tab, connection-string import and copy, discovery from `.env` files, an SSH tunnel, and secrets kept in VS Code's secret storage.
- **Connection tree** with folders by object type, counts, sizes, row estimates, server version and a connect/disconnect button; **Show Definition** for views, routines, triggers, sequences and types.
- **Query editors** per language (SQL, `mongosh`-style shell, Redis commands) with schema-aware autocomplete, `EXPLAIN`, cancel on every database, query history and unsaved queries that survive a reload.
- **Results grid** with resizable and reorderable columns, sorting, search, a value panel, exact selection totals, copy in 12 formats and export to CSV, Excel, Parquet, JSON, Markdown, HTML, XML and SQL; a row-limit control; a placeholder with elapsed time, the running command and a Cancel button; and the executed command shown under the message of commands that return no table.
- **Data editing** in table tabs (transactional, by primary key, with foreign-key peek, also for MongoDB documents and Redis keys) and **directly in query results** that read one table with its primary key.
- **Notebooks** (`.dbnb`) whose outputs are the same interactive, editable grid, opened right below the cell.
- **ER diagram** with automatic layout, neighborhood focus and export to Mermaid, full DDL, SVG and PNG.
- **Database dump** to a SQL script without external tools, and **data comparison** across databases with a sync script.
- English and Portuguese (pt-BR) interface.

### Known limitations

See the "Known limitations" section of the README. Tested on Windows with VS Code 1.149 only.
