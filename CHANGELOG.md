# Changelog

All notable changes to DBaser are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [semantic versioning](https://semver.org/) (while it is `0.x`, minor versions may change behavior).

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
