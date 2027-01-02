<p align="center">
  <img src="media/icon.png" alt="DBaser" width="96" height="96">
</p>

<h1 align="center">DBaser</h1>

<p align="center">
  <b>Databases, data pipelines and dashboards, inside VS Code.</b><br>
  Query and edit your databases, combine data from many sources with SQL and Python, and turn the results into dashboards.<br>
  Works with PostgreSQL, MySQL, SQL Server, SQLite, DuckDB, Redis, MongoDB, Databricks and plain files.
</p>

<p align="center">
  <img alt="VS Code 1.143+" src="https://img.shields.io/badge/VS%20Code-1.143%2B-007ACC?logo=visualstudiocode&logoColor=white">
  <img alt="Interface languages: English, Portuguese" src="https://img.shields.io/badge/UI-English%20%C2%B7%20pt--BR-5c6bc0">
  <img alt="MIT license" src="https://img.shields.io/badge/license-MIT-2e7d32">
  <img alt="No telemetry" src="https://img.shields.io/badge/no-telemetry-607d8b">
</p>

<p align="center">
  <a href="README.pt-BR.md">Português</a> ·
  <a href="docs/user-guide.md">User guide</a> ·
  <a href="docs/reference.md">Commands &amp; settings</a> ·
  <a href="docs/development.md">Development</a>
</p>

## What is DBaser

DBaser is a data workspace that lives inside VS Code. It follows the data from the database to the report, in three parts that work together:

- **Database client**, to work on your databases. A connection tree, query editors that know your schema, a results grid you can **edit in place**, an ER diagram, SQL dump and data comparison.
- **Data pipelines**, to prepare data from many sources. In a notebook, each cell reads from a database or a file, or uses the result of other cells, in SQL or in Python. A graph shows the whole path, and the result goes to a table or a file.
- **Dashboards**, to explore, monitor and report. Charts, pivot tables and maps from your notebooks on one screen, with filters and automatic refresh, and an HTML file to send to anyone.

Each part also works on its own: if you only need a database client, use only that.

What to expect from all of them:

- **Built for the way you already work.** Everything runs on your computer, inside VS Code, with no external app and no `pg_dump`, `mysqldump` or `redis-cli` to install. DBaser talks to each database over its own network protocol. Only Python cells need something else: a Python of yours.
- **Careful with your data.** Edits are applied in a single transaction (all or nothing), rows are identified by primary key, and a write that does not hit exactly one row is rolled back. Passwords and connection strings go to VS Code's secret storage, never to settings files.
- **AI through MCP.** An MCP server, off by default, opens the connections you choose to the agent you already use, such as Claude Code, Codex or GitHub Copilot.
- **No telemetry.** DBaser only connects to the databases you configure, and to a map server if you turn on the street background of maps.

## Highlights

**Database client**

- **One client, many sources.** PostgreSQL, MySQL / MariaDB, SQL Server, SQLite, DuckDB, Redis, MongoDB, Databricks, and CSV, Excel, Parquet and JSON files (through an embedded DuckDB, so you can join files with plain SQL). **Open with DBaser** in the Explorer shows a data file in the grid, without creating a connection, and takes a SQLite or DuckDB file to its connection (creating it the first time).
- **A tree that tells you what is where.** Folders by object type (tables, views, functions, types, triggers…) with counts, sizes and estimated rows, a green dot and the server version when connected, and a one-click connect/disconnect.
- **Query editors per language.** SQL, a `mongosh`-style shell for MongoDB and `redis-cli`-style commands for Redis; `Ctrl+Enter` runs the statement under the cursor; autocomplete reads your live schema; `EXPLAIN` opens the plan beside the editor; history and unsaved queries survive a restart.
- **A results grid that gets out of the way.** Virtualized (tens of thousands of rows are fine), resizable and reorderable columns, sorting, `Ctrl+F` search, a value panel for long text and JSON, exact sums over selections, copy as 12 formats and export to CSV, Excel, Parquet, JSON, Markdown, HTML, XML and SQL.
- **Edit data where you see it.** In a table tab (including MongoDB documents and Redis keys) and straight in a query result when it is a plain read of one table with its primary key. Peek at the row a foreign key points to without leaving the grid.
- **ER diagram.** Automatic layout, hover that lights up both ends of a relation, neighborhood focus, and export to Mermaid, full DDL, SVG or PNG.
- **Move data around.** SQL dump and restore without external tools, and a cross-database data comparison that produces a script to make one side match the other.
- **Connect your way.** Paste a connection string, discover connections from `.env` files, go through an SSH tunnel.

**Data pipelines**

- **Notebooks.** `.dbnb` files with SQL cells: the result opens as the same interactive grid right below the cell, editable, with a live timer and a Cancel button for long queries. Turn a result into a **chart**, a **pivot table** or a **map** and switch between it and the table.
- **Pipelines.** In a notebook, a cell can use the result of another one, in SQL or in Python (pandas). Read from several databases and files, join everything with SQL, write the result to a table or a file, and follow it all in a graph.

**Dashboards**

- **Everything on one screen.** Charts, tables and text from your notebooks, with filters fed by queries and automatic refresh, in a file you can version.
- **One file to share.** Export a dashboard to HTML: it opens in any browser, offline, with the charts still interactive.

**In all of them**

- **AI agents on your terms.** An optional MCP server lets Claude Code, Codex and Copilot explore and query the connections you share; reads run, anything that may write shows you the command and waits for your approval, unless you turn on auto mode for that connection.
- **English and Portuguese (pt-BR)** interface, following VS Code's display language.

## Screenshots

**Edit a table's data in place** — double-click a cell, add and delete rows, save everything in one transaction:

![Editing a table's data: change a cell, insert a row and save](assets/dbaser_crud_on_grid_demo.gif)

**Notebooks** — the grid opens right below the cell you ran, and the value panel shows the selected row as JSON:

![A notebook: a SQL cell on a Databricks connection, with its interactive grid below it and the selected row as JSON in the value panel](assets/dbaser_notebook_grid.png)

**Charts** — turn the result of a cell into a chart, a pivot table or a map, and go back to the table whenever you want:

![Results of notebook cells as a bar chart, a pivot table with highlighted values and a map of cities](assets/dbaser_charts_demo.gif)

**Pipelines** — run a notebook and follow it in the graph; after a change, run again only the cells that depend on it:

![Running a notebook with the pipeline graph open, then changing a filter and updating only the cells that depend on it](assets/dbaser_pipeline_demo.gif)

**Dashboards** — the charts of a notebook on one screen, with filters:

![Choosing a seller in the filter of a dashboard, and the charts updating](assets/dbaser_dashboard_demo.gif)

The notebooks and the dashboard of these three are in the [`demos`](demos/README.md) folder: clone the repository and open it in VS Code to try them.

**ER diagram** — automatic layout, a details panel with indexes and neighborhood focus:

![The ER diagram of a PostgreSQL schema with the details panel open](assets/dbaser_erd_demo.gif)

## Supported databases

|                                            | Browse and query | Data tab (edit) | Edit query results | ER diagram | Dump  | Compare data |  EXPLAIN  | SSH tunnel |
| ------------------------------------------ | :--------------: | :-------------: | :----------------: | :--------: | :---: | :----------: | :-------: | :--------: |
| **PostgreSQL**                             |        ✔         |        ✔        |         ✔          |     ✔      |   ✔   |      ✔       |     ✔     |     ✔      |
| **MySQL** / MariaDB¹                       |        ✔         |        ✔        |         ✔          |     ✔      |   ✔   |      ✔       |     ✔     |     ✔      |
| **SQL Server**                             |        ✔         |        ✔        |         ✔          |     ✔      |   ✔   |      ✔       | estimated |     ✔      |
| **SQLite**                                 |        ✔         |        ✔        |         ✔          |     ✔      |   ✔   |      ✔       | estimated |     —      |
| **DuckDB**                                 |        ✔         |        ✔        |         ✔          |     ✔      |   ✔   |      ✔       |     ✔     |     —      |
| **CSV, Excel, Parquet, JSON** (via DuckDB) |        ✔         |    read-only    |         —          |     —      |   —   |      ✔       |     ✔     |     —      |
| **Redis**                                  |        ✔         |        ✔        |         —          |     —      |   —   |      —       |     —     |     ✔      |
| **MongoDB**                                |        ✔         |        ✔        |         —          |     —      |   —   |      —       |     —     |     ✔      |
| **Databricks**²                            |        ✔         |        —        |         —          |     —      |   —   |      —       | estimated |     —      |

¹ MariaDB uses the same protocol and should work, but was not tested. ² Token connection confirmed on a real workspace; both OAuth modes (browser login and machine-to-machine) were only tested against a fake SDK.

PostgreSQL, MySQL, SQL Server, Redis and MongoDB are tested against real servers (Docker); SQLite, DuckDB and the file formats are tested in-process.

## Installation

**From the Marketplace:** open the Extensions view in VS Code (`Ctrl+Shift+X`), search for **DBaser** and install it. VS Code 1.143 or newer is required.

**From Open VSX:** in VSCodium and other editors based on VS Code that use this registry, search for **DBaser** in the Extensions view in the same way, or open [its page on Open VSX](https://open-vsx.org/extension/vitor-malmsteen/dbaser). The editor must be based on VS Code 1.143 or newer.

> Packages are built for **Windows x64** and **Linux x64** (glibc; DuckDB ships a native binary per platform). macOS will follow once it has been tested.

**From a `.vsix` file:** `Extensions: Install from VSIX…` in the Command Palette, or `code --install-extension dbaser-win32-x64-<version>.vsix` (on Linux, `dbaser-linux-x64-<version>.vsix`).

**From source** (to hack on it; Node.js 20+ is also needed):

```bash
npm install
npm run build
```

Open the folder in VS Code and press **F5**: a second window opens with DBaser loaded. [Development](docs/development.md) also covers [packaging](docs/development.md#package-as-a-vsix) and [publishing](docs/development.md#publish-to-the-marketplace).

## Quick start

1. **Add a connection.** Open the **DBaser** view in the activity bar and click **+**. Pick the database type, or paste a connection string (`postgresql://user:pass@host/db`, `mongodb+srv://…`, `redis://…`) and press Enter. **Test** checks it without saving anything. DBaser can also find connections in your project's `.env` files (**Discover Connections**).
2. **Explore.** Expand the connection to see schemas, tables, views, functions and more. A table's button opens **Open Data**: an editable tab with filter, sort and paging. Right-click a schema for **ER Diagram** or **Dump Database…**.
3. **Query.** Use the new-query button on the connection, type some SQL and press **Ctrl+Enter** (it runs the selection, or the statement under the cursor). Results appear in the **DBaser** panel. If the query reads one table and includes its primary key, you can edit the cells right there.
4. **Notebook.** Use the **New Notebook** button on the connection, write a query in a cell and run it: the grid opens below the cell. **Create chart**, in the bar of the result, draws it.
5. **Pipeline and dashboard.** In a cell that runs on **Local** (choose it in the cell's status bar), use the name of another cell as a table to continue from its result. The **Pipeline** tab shows the graph. **Add Cell to a Dashboard…**, in the toolbar of a cell, puts its chart or table on a dashboard.

## Features

Short descriptions; the [user guide](docs/user-guide.md) has the details of each one.

### Connect

- A **form in an editor tab** (it does not close when you switch windows, so you can copy long values from elsewhere), with fields that appear only when they apply (SSH, key or password, SSL).
- **Paste a connection string** for any type, **copy it back** (with or without the password), and **discover connections** from `.env` files (URLs, `DB_*`, `POSTGRES_*`, `PG*`, Laravel and Docker variables).
- **SSH tunnel** with key, password or SSH agent, with the host key confirmed on first use.
- Connections live in your **user settings**, so Settings Sync takes them to your other computers. Passwords, tokens and Mongo URIs stay in VS Code's **secret storage**: a new computer asks for them the first time.
- See [Creating and editing connections](docs/user-guide.md#creating-and-editing-connections) and [SSH tunnel](docs/user-guide.md#ssh-tunnel).

### Explore

- Folders by object type with **counts, sizes and row estimates**, schemas ordered with your own first, **Show Definition** for views, routines, triggers, sequences and types.
- Connection **state at a glance** (connected, connecting, failed), automatic reconnection when the server drops a session, and PostgreSQL's **all databases on the server** mode.
- See [The connection tree](docs/user-guide.md#the-connection-tree).

### Query

- Editors per language with **schema-aware autocomplete** (tables, columns of the tables you named, aliases, Mongo fields, Redis commands), with the **documentation** of functions, keywords and types beside the list, and **Parameter Info** for functions and procedures, including your own. In SQL files and notebook cells; each one can be turned off.
- A **SQL formatter** (`Shift+Alt+F`, a selection or on save) that knows each database's SQL, procedures and triggers included, and never changes what the command does.
- **Per-connection session**: transactions, temp tables and `SET` persist between runs, as in a terminal. **Cancel** works on every database.
- A **placeholder with elapsed time, the running command and a Cancel button** while a query runs; commands that return no table (INSERT, UPDATE, DDL…) show the success message **and the command that was executed**.
- **Query history** (with how many times each ran) and **unsaved queries that come back** after a reload or restart.
- **Execution plans** with `EXPLAIN` / `EXPLAIN ANALYZE`.
- See [What to write in each editor](docs/user-guide.md#what-to-write-in-each-editor), [Autocomplete and Parameter Info](docs/user-guide.md#autocomplete-and-parameter-info), [SQL formatter](docs/user-guide.md#sql-formatter) and [Query history](docs/user-guide.md#query-history).

### The grid

- **Columns:** drag to resize (double-click to fit) and to reorder; the layout survives re-running the query.
- **Sort and search:** multi-column sort (numbers by value, text in natural order, NULL last), `Ctrl+F` with case and regex options.
- **Selection:** count, sum, average, min and max with **exact** arithmetic (64-bit integers and decimals never go through floating point).
- **Value panel:** the whole row beside the grid, with the selected cell in full and JSON formatted and colored without rereading the numbers.
- **Row limit:** a **Limit** button (200 by default, up to all rows), exact truncation hint (`200+ rows`), and a safe cap.
- **Copy and export:** *Selected cells*, *selected rows* or *all rows*, as text, comma list, CSV, JSON, Markdown, HTML, XML, SQL `INSERT` or SQL `IN`; **Excel and Parquet** keep the column types.
- See [The grid](docs/user-guide.md#the-grid-columns-selection-search-and-value-panel) and [Export](docs/user-guide.md#export).

### Edit

- **Table tabs:** filter (`WHERE`), server-side sort and paging, edit cells (with type-aware validation), insert and delete rows, **Save in one transaction**. Tables without a primary key, views and files open read-only, with the reason.
- **Foreign keys:** peek at the referenced record in a floating panel (up to five levels deep), jump to the referenced table, or follow the relation backwards.
- **MongoDB and Redis** open in the same grid: documents are rows, and every Redis key type (string, hash, list, set, sorted set) becomes an editable table; writes are verified before they are applied.
- **Query results:** a plain `SELECT` of one table that includes its whole primary key is editable (see [Known limitations](#known-limitations)).
- See [Table data tab](docs/user-guide.md#table-data-tab) and [Editing a query result](docs/user-guide.md#editing-a-query-result).

### Analyze and move data

- **ER diagram** for PostgreSQL, MySQL, SQL Server, SQLite and DuckDB: layout, hover, details with indexes, neighborhood focus, group by schema, and export to Mermaid, **full DDL** (including triggers, partitions and permissions), SVG and PNG.
- **Dump Database…** writes a SQL script (structure and data) without external tools, in pages, so tables larger than memory are fine; sequences and identities are fixed up for restoring.
- **Compare data** between any two tables, even across databases, and get a script to make one side match the other (nothing runs on its own).
- See [ER diagram](docs/user-guide.md#er-diagram), [Database dump](docs/user-guide.md#database-dump) and [Compare data](docs/user-guide.md#compare-data).

### Notebooks

- `.dbnb` files with SQL (or Mongo JavaScript / Redis command), Python and Markdown cells. Each **connection is a kernel**, remembered in the file.
- Each statement's output is the **same grid** as the results panel, opened **right below the cell**: resize, sort, search, copy, export and edit.
- Several statements in a cell give one output each, and the finished outputs stay on screen while the next one runs.
- **Charts** from a cell's result: bars, line, scatter, KPI, donut, histogram, Sankey, **pivot tables** (with color scales and rules to highlight values) and **maps** (points by latitude and longitude, or countries, Brazilian states and cities colored by a value, with outlines that work offline). Choose the columns and switch between table and chart; the configuration is saved in the notebook file.
- See [Notebooks](docs/user-guide.md#notebooks).

### Pipelines

- Each code cell has a **name**, and the cells below use its result by that name: as a table in SQL, as a **pandas** DataFrame in Python.
- Each cell runs **where you choose**: on any of your connections, on **Local** (a DuckDB inside the notebook, which joins the results of the others and reads CSV, JSON and Parquet files) or in **Python**, with the interpreter of your project.
- The **graph** shows what depends on what, how many rows each cell returned and what is **outdated**. Run one cell, everything before it or everything after it. A run stops at the first cell that fails.
- **Write cells** save a result to a table, in one transaction, or to a CSV, Parquet, Excel or JSON file.
- See [Notebooks as pipelines](docs/user-guide.md#notebooks-as-pipelines).

### Dashboards

- `.dbdash` files that show charts, tables and text from notebook cells. The dashboard runs the queries by itself, without opening the notebook.
- **Filters** at the top: a list with values returned by a query, text, number or date. In the SQL, write `[[AND product IN ({{product}})]]`; the part between `[[ ]]` is left out when nothing is chosen.
- **Automatic refresh** from every 5 seconds. A dashboard only runs what reads; Python and other code runs after you allow it.
- **Export to HTML**: one file that opens in any browser, offline, with the look of your theme and the charts still interactive.
- See [Dashboards](docs/user-guide.md#dashboards).

### AI agents (MCP)

- **Optional MCP server**, off by default, for **Claude Code**, **Codex** and **GitHub Copilot**: list connections and objects, describe tables, run queries and get plans, only on the connections you share. Big results go **straight to a file** (CSV, Excel, Parquet…) instead of through the agent's context.
- **Reads run, writes ask**: a command that may change data or schema opens a dialog with the whole command and runs only if you approve. PostgreSQL, MySQL and SQLite also enforce read-only mode in the database itself.
- **Everything in one view**, below the connections: turn the server on, connect the agents and check the connections they can use. An optional **auto mode**, connection by connection, runs everything without asking, for data that is not critical.
- Listens only on `127.0.0.1`, with a token, in a session separate from yours; every call is logged and goes into the query history.
- See [MCP server](docs/user-guide.md#mcp-server-ai-agents).

## Settings

A few of the most useful ones; the full list, every command and the keyboard shortcuts are in the [reference](docs/reference.md).

| Setting                     | Default   | What it does                                                |
| --------------------------- | --------- | ----------------------------------------------------------- |
| `dbaser.maxRows`            | `200`     | Rows a query returns (0 = all, up to `dbaser.allRowsLimit`) |
| `dbaser.previewRows`        | `200`     | Rows per page in a table tab                                |
| `dbaser.exportMaxRows`      | `1000000` | Rows an "export all" reads at most                          |
| `dbaser.csv.delimiter`      | `","`     | CSV separator: `,` `;` or tab                               |
| `dbaser.keepUnsavedQueries` | `true`    | Keep untitled queries across reloads                        |
| `dbaser.mcp.enabled`        | `false`   | Run the MCP server for AI agents                            |

## Known limitations

These are the things worth knowing before you rely on it; the complete list, by area, is in the [user guide](docs/user-guide.md#known-limitations).

**Scope**
- Developed on **Windows** with VS Code 1.149. **Linux** x64 runs the same unit tests and the integration, pipeline and folder suites in a real VS Code, in a container (no desktop session), and the same suites passed there in VSCodium 1.143; macOS has not been tried. The interface was checked visually with dark themes, on Windows.
- Packages are built for **Windows x64** and **Linux x64** (glibc) only (DuckDB ships a native binary per platform); macOS, ARM and Alpine (musl) packages have to be built and tested on those systems (see [Installation](#installation)).
- Pipelines and dashboards run on your computer, while VS Code is open: there is no server, cluster or scheduler.
- AI comes only through the MCP server: DBaser has no chat of its own and does not write SQL for you. The server decides what an agent may run without asking by reading the command (plus the database's read-only mode in PostgreSQL, MySQL and SQLite); only Claude Code, Codex and Copilot are set up for you.

**Editing**
- Data tabs need a **primary key**: tables without one, views and files are read-only.
- **Query results** are editable only for a plain `SELECT` of **one table** with its **whole primary key**: no joins, grouping, `DISTINCT`, window functions or CTEs, and not for MongoDB or Redis results. Their foreign keys can be peeked and followed when every column of the key is in the result (the primary key is not needed for that); renamed or computed columns and joins do not carry the relation.
- No cell-by-cell undo (use **Discard**). Closing a tab discards pending changes without asking.
- MongoDB edits are not transactional, and the grid does not create new fields; Redis tabs read the first 10,000 elements of a key and do not edit streams, JSON keys or TTLs.

**Databases**
- A connection is **one session**: while a query runs on it, other operations on the same connection wait.
- **Databricks:** OAuth was not exercised on a real workspace; columns with the same name merge (use `AS`). No data tab.
- **SQL Server:** `decimal`/`numeric`/`money` beyond ~15 digits lose precision on the way in, `datetime2` loses sub-millisecond precision.
- **MySQL:** rollback of an edit only applies to InnoDB tables, and scripts with the `DELIMITER` command are not understood.
- **Redis:** no Cluster or Sentinel; **MongoDB:** the shell covers the common operations but is not a full `mongosh`, and its script sandbox is a guard against accidents, **not a security barrier**: do not run scripts from unknown sources.
- **SSH tunnel:** tested against an SSH server built for the tests, not a real OpenSSH; no `ProxyJump` or `~/.ssh/config`.

**Tools**
- **Autocomplete** does not know CTEs or subquery columns.
- **Dump** is a logical SQL dump, not a physical backup: no large objects, roles or extensions; it reads in pages, not in one snapshot, so dump an idle database; it does not dump Redis, MongoDB, Databricks or files.
- **Compare data** reads both sides into memory (200,000 rows each by default) and works on SQL databases and files only.
- **ER diagram** shows declared foreign keys only and builds DDL for the **same engine** (it does not translate types between databases).

## Contributing

Run `npm run typecheck`, `npm test` and `npm run i18n` before sending a change; `npm run test:db` (Docker) and `npm run test:integration` cover the real databases and a real VS Code. [Development](docs/development.md) explains how to build and test, how the code is organized, and why some things are the way they are; adding a database means implementing a `Driver` and a `DriverFactory`. Translations live in `l10n/` (see [`l10n/README.md`](l10n/README.md)).

## License

DBaser is released under the [MIT License](LICENSE.txt).
