# Changelog

All notable changes to DBaser are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [semantic versioning](https://semver.org/) (while it is `0.x`, minor versions may change behavior).

## [Unreleased]

### Added

- **MCP server for AI agents** (off by default; **DBaser: MCP Server…**): Claude Code and GitHub Copilot can list the connections you share, browse their objects, describe tables, run queries and get execution plans. Reads run right away; a command that may change data or schema opens a dialog with the whole command and runs only if you approve. In PostgreSQL, MySQL and SQLite the agent's session is also in the database's own read-only mode for reads. The server listens only on `127.0.0.1` with a token, uses a session separate from yours, logs every call to the **DBaser MCP** output and puts what it runs in the query history marked `MCP`. Copilot finds it by itself; **Connect Claude Code to the MCP Server** runs `claude mcp add` for you. Settings: `dbaser.mcp.enabled`, `dbaser.mcp.port`, `dbaser.mcp.maxRows`.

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
