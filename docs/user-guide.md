# DBaser user guide

[Português](user-guide.pt-BR.md) · Everything DBaser does, in detail. For an overview, start with the [README](../README.md); the list of commands and settings is in the [reference](reference.md).

**Contents**

- [Creating and editing connections](#creating-and-editing-connections)
- [The connection tree](#the-connection-tree)
- [What to write in each editor](#what-to-write-in-each-editor)
- [Table data tab](#table-data-tab)
- [The grid: columns, selection, search and value panel](#the-grid-columns-selection-search-and-value-panel)
- [Export](#export)
- [Database dump](#database-dump)
- [Unsaved queries are not lost](#unsaved-queries-are-not-lost)
- [Query history](#query-history)
- [Excel: one table per sheet](#excel-one-table-per-sheet)
- [PostgreSQL: all databases on the server](#postgresql-all-databases-on-the-server)
- [Autocomplete and Parameter Info](#autocomplete-and-parameter-info)
- [SQL formatter](#sql-formatter)
- [Execution plan (EXPLAIN)](#execution-plan-explain)
- [SSH tunnel](#ssh-tunnel)
- [Compare data](#compare-data)
- [Notebooks](#notebooks)
- [Dashboards](#dashboards)
- [ER diagram](#er-diagram)
- [MCP server (AI agents)](#mcp-server-ai-agents)
- [Known limitations](#known-limitations)

## Creating and editing connections

**+** (New Connection) and **Edit Connection** open a **form in an editor tab**, no longer a sequence of input boxes at the top of the window. The tab **does not close when you switch windows** or when you go look for a value somewhere else: you can calmly copy and paste long usernames, passwords, database names and hosts, and what you typed stays there until you save or cancel. The same tab lets you see everything at once (name, server, port, user, password, database, SSL, SSH tunnel), and conditional fields appear and disappear on their own (the SSH tunnel ones only when the tunnel is on, the SSH key or password depending on the mode).

- **Choosing the type**: a card for each database and a search box. Pasting a **connection string** into the box and pressing Enter already opens the form filled in.
- **Import connection string** (at the foot of the form, and it also works when editing): `postgresql://user:password@host:5432/database?sslmode=require`, `mysql://`, `mariadb://`, `sqlserver://` / `mssql://` (URL, JDBC `sqlserver://host:1433;databaseName=x` and ADO `Server=…;Database=…;User Id=…;Password=…`), `redis://` / `rediss://`, `mongodb://` / `mongodb+srv://`, `sqlite:` and `duckdb:`. User names and passwords with special characters (`@ / : # %`) are decoded correctly.
- **Test** opens a real connection with what is in the form (without saving anything) and shows below it `Connected · PostgreSQL 17.2` or the server's error; it has a 30 s limit.
- **Name**: suggested from the fields (`PostgreSQL · server/database`, the file name for SQLite) until you write your own.
- **Edit Connection**: opens with the current values. The **stored password is never shown** (nor sent to the page): the field says "saved: type to replace"; blank **keeps** it, and there is a **Remove the saved one** checkbox. An optional field left blank is removed from the connection. Editing the same connection again brings up the tab that is already open.
- Passwords, tokens and the Mongo string still go **only to VS Code's secret store** (SecretStorage), never to the settings; the tests check this.

### Where connections are kept
Connections and folders live in the **user settings** of your VS Code profile (`settings.json`), under `dbaser.connections` and `dbaser.connectionFolders`. With **Settings Sync** on, they reach your other computers.

```jsonc
"dbaser.connections": [
  {
    "id": "0b6f…",
    "name": "Store (production)",
    "kind": "postgres",
    "options": { "host": "db.example.com", "port": "5432", "user": "app", "database": "store", "ssl": "prefer" },
    "secretStorage": ["password"] // which credentials are in the secret storage: the names, never the values
  }
]
```

- **Passwords do not travel.** They stay in each computer's secret storage; `secretStorage` only says which ones the connection has. On a computer that does not have one yet, DBaser **asks when you connect** and keeps it there once the server accepts it. Autocomplete never opens that question, and an AI agent (MCP) gets an error saying what is missing.
- **MongoDB**: the whole connection string is a secret (it may carry the password), so on the other computer you paste the string again.
- **Editing by hand** works, and shows up in the tree as soon as you save the file. A new entry only needs `name`, `kind` and `options` (leave `id` out). Changing the address closes that connection's session; renaming it or moving it to another folder does not.
- With `settings.json` open and **not saved**, VS Code refuses the write: DBaser shows the error and changes nothing.
- Only the **user** settings count: connections in a project's `.vscode/settings.json` are ignored.
- Server, user and database names are in that file. To keep them out of the sync, add `dbaser.connections` to `settingsSync.ignoredSettings`.
- Connections from version 0.1.8 or earlier are moved there the first time this version opens, with a notice. If you updated with VS Code open and used **Restart Extensions**, reload the window first (DBaser shows a button for it): until then VS Code refuses to save connections, and the existing ones keep working.

### Copy the connection string
- On the connection row (right-click): **Copy Connection String**. If a password is stored, it asks **Without the password** (first option, recommended: safe to paste into a chat, document or code) or **With the password** (goes to the clipboard as plain text, and the status bar says which of the two was copied). With no stored password, it copies straight away.
- In the form: **Copy string**, with the **with password** box off by default; it copies what is typed, even before saving.
- The string comes out in the format of the type (`postgresql://…`, `mysql://…`, `mssql://…`, `redis://…`, `mongodb://…`, `sqlite:///…`, Databricks JDBC); the password, when included, is percent-encoded. In the Mongo string, without the password, the password is taken out of it (the rest — hosts, `authSource`, options — stays the same).

### Discovering connections in .env files
When you open **New Connection**, DBaser reads the `.env` files of the open project and shows what it found under **Found in this project**, with the origin of each one (`.env (DATABASE_URL)`). Each card has **Review** (opens the form filled in, so you can check, test and save) and **Add** (creates it right away, with the suggested name). The **Discover Connections (.env files)** button (magnifier, in the panel's toolbar) opens the same screen already scrolled to that part, and **Search again** rereads the files.

What is recognized (in `.env`, `.env.local`, `.env.development`, `.env.production`, `.env.test`…; `.env.example`/`.sample`/`.template` are left out):

| Pattern | Example |
|---|---|
| A variable with a **URL**, of any name | `DATABASE_URL=postgres://app:pw@db:5432/loja`, `REDIS_URL`, `MONGODB_URI`, `SQLALCHEMY_DATABASE_URI`, `DATABASE_URL=file:./dev.db` (Prisma/SQLite, relative to the .env folder) |
| **Loose prefixed** variables | `DB_HOST` `DB_PORT` `DB_USER`/`DB_USERNAME` `DB_PASSWORD`/`DB_PASS` `DB_NAME`/`DB_DATABASE`; `POSTGRES_*`, `MYSQL_*`, `MSSQL_*`, `REDIS_*`, `MONGO_*`; `PGHOST`/`PGUSER`/`PGPASSWORD`/`PGDATABASE`; Laravel (`DB_CONNECTION=mysql`) |
| **Docker .env** with no server | `POSTGRES_USER` + `POSTGRES_PASSWORD` + `POSTGRES_DB`, `MYSQL_ROOT_PASSWORD` → `localhost` and the default port, with a warning on the card |

The type comes from the URL scheme, the prefix, `DB_CONNECTION`/`DB_TYPE`/`DB_DRIVER` or the port. References `${OTHER}` and `${OTHER:-default}`, `export`, quotes and comments are understood. **Example values** (`<host>`, `your-host`, `changeme`, `${DB_HOST}` with no value) are ignored, and the same connection in several files becomes **one** entry, with the several origins. **Passwords read from the .env stay only in the extension**: they do not go to the page (the cards show `user dev`, never the password) and, when saving, they go straight to the secret store.

It does **not** read `docker-compose.yml`, `appsettings.json`, `application.properties` or `config/database.yml`; only `.env*` files (up to 40 per project, up to 256 KB each, outside `node_modules`, `.git`, `dist`, `vendor`, etc.). A `.env` that is in `.gitignore` is read all the same.

## The connection tree

### Connecting and disconnecting
Each connection's row tells you what state it is in:

| State | How it looks |
|---|---|
| **Connected** | icon and name in **green**, a **●** dot on the right and the **server version** in the description (`PostgreSQL 17.2`); the tooltip says `Connected · version 17.2` |
| **Connecting** | spinning icon and `connecting…` |
| **Disconnected** | normal icon, and the description says **where** it is (`MySQL · 127.0.0.1:3306`, `SQLite · app.sqlite`) |
| **Failed to connect** | red **!**; the tooltip gives the reason (it goes away once it connects) |

- **The first row button** (appears on mouse hover) toggles: **Connect** (plug) when it is disconnected and **Disconnect** (unplugged plug) when it is connected. **Connect** opens the session and expands the connection; **Disconnect** closes the session and **collapses the item**, forgetting what it had read. They are also in the context menu.
- Expanding a disconnected connection still **connects on its own**, and so does a query that needs the connection. Disconnecting while a query is running **asks first**.
- The other buttons of the row: **New SQL Query**, **New Notebook**, **Refresh Connection** (only when connected), **Dump Database…** (PostgreSQL, MySQL, SQL Server, SQLite and DuckDB) and **Edit Connection**. The context menu has these and the rest (copy connection string, remove, move…).
- **Refresh Connection** rereads that connection's tree at every level and **keeps the session**: an open transaction, temporary tables and an in-memory DuckDB stay. A Files connection is the exception: it reconnects, because that is when it reads the files.
- If the **server drops** the session, the dot disappears within 5 s and the next action reconnects on its own. **Refresh** (panel toolbar) disconnects everything and rereads, keeping the tree open.

### What the tree shows
Each SQL database gets **folders by object type**, with the **count** in the description; an empty folder looks the same, with no number and no arrow. Tables show **rows and size**:

| Database | What is inside |
|---|---|
| **PostgreSQL** | the database (size and the comment it has) → **Schemas** *n* (yours first, `public` marked **Default**, `information_schema` and `pg_catalog` last, as **system**) and **Foreign Servers** → in the schema: **Tables**, **Foreign Tables**, **Views**, **Materialized Views**, **Stored Procedures**, **Functions** (with the signature: `dobro(x integer)` `→ integer`; each overload is an item), **Sequences** and **Types** (enum, domain, composite, range) |
| **MySQL** | the database (size; **Default** on the one the connection opens; `information_schema`, `mysql`, `performance_schema` and `sys` last, as **system**) → **Tables**, **Views**, **Stored Procedures**, **Functions**, **Triggers** (`Before insert on clientes`) and **Events** (`every 1 day, enabled`) |
| **SQL Server** | the database (size; `master`, `model`, `msdb` and `tempdb` last, as **system**) → schema (`dbo` **Default**; `INFORMATION_SCHEMA` and `sys` last, as **system**) → **Tables**, **Views**, **Stored Procedures**, **Functions**, **Sequences**, **Types** (alias and table) and **Triggers** (`After insert, update on clientes`); procedures and functions with the parameters in the name |
| **SQLite** | **Tables** (table size + indexes), **Views**, **Triggers** and **System tables** (`sqlite_schema` and the internal ones the file has: `sqlite_sequence`, `sqlite_stat1`…) |
| **DuckDB** | schema (`main` **Default**; `information_schema` and `pg_catalog` last, as **system**) → **Tables** (`~2k rows`), **Views** and **Sequences** |
| **MongoDB** | databases → collections and views (fields sampled from the documents); `admin`, `config` and `local` and the `system.*` collections last, as **system** |
| **Databricks** | catalogs → schemas → tables and views; the `system` catalog and each catalog's `information_schema` last, as **system** |
| Redis, files (CSV/Parquet/Excel) | as before: they do not have these objects |

- A **`~`** in front of the row count means a **server estimate** (`pg_class.reltuples` in PostgreSQL, InnoDB in MySQL, DuckDB); the exact count is a `SELECT count(*)`. In SQL Server it comes from `sys.partitions` (no `~`) and in SQLite there are **no rows**: `count(*)` would read the whole table. The table's tooltip says where the number comes from. Size: table + indexes (+ TOAST/LOB where they exist).
- In PostgreSQL, what came from an **extension** (`pgcrypto` puts a hundred functions in `public`) does not appear in Functions or Types, and the types are the ones you created (enum, domain, composite, range — not the tables' row types or arrays).
- **System objects** (databases, schemas and tables of the engine itself) come **after yours**, marked **system**, so you can browse `information_schema.tables` or `mysql.user` without them getting in the way. They open as usual (columns, preview, data tab, definition of system views and routines), but the **data tab and editable results are read-only** for them: change the system through the query editor. Autocomplete and the ER diagram keep ignoring them.
- **Autocomplete and the ER diagram** still read the flat list (tables directly under the schema/database): the folders exist only in the sidebar. Open data, preview, compare data and the diagram work through the same table nodes as always.

### Organizing: folders and order

Connections can be grouped in **folders** (and folders inside folders) and put in the order you want — the order is also the one of the connection lists (notebook kernels, the editor's connection picker). **New Folder** is in the view's title bar (and in a folder's context menu, for a subfolder); **drag** connections or folders (several at once with Ctrl/Shift+click): dropped on a folder they go inside it, dropped on a connection they go right before it (in its folder), dropped on empty space they go to the top level. The context menu also has *Move to Folder…* (can create the folder on the spot), *Move Up* / *Move Down*, and, on a folder, *New Connection Here* (the connection is born inside it), *Rename Folder* and *Delete Folder* — which deletes no connection: what was inside goes to the folder above. A folder shows how many connections it holds; folders come before connections.

### Show Definition
**Show Definition** (row button or context menu) on a **view, procedure, function, trigger, sequence, type, event and foreign server** opens a **new SQL editor, already bound to the connection**, with the SQL that the database stores for the object: `pg_get_functiondef`/`pg_get_viewdef` in PostgreSQL (and the `CREATE` assembled for sequence, enum, domain and composite type), `SHOW CREATE` in MySQL (with `USE database;` in front, otherwise the text depends on the session), `sys.sql_modules` in SQL Server (with `GO` at the end) and `sqlite_master`/`duckdb_views()` in SQLite and DuckDB. Just edit and run it to recreate the object, and the tests do exactly that: they **recreate the object with the text that was read** and check that it works. Tables have no "Show Definition" (the full DDL is in the ER diagram); encrypted SQL Server objects have no text to show.

## What to write in each editor

| Connection | Editor language | How the query is split |
|---|---|---|
| SQL (Postgres, MySQL, SQL Server, SQLite, DuckDB, files, Databricks) | SQL | by `;` (SQL Server also by `GO`) |
| Redis | `Redis (DBaser)` | **one line = one command**; `#` or `//` start a comment |
| MongoDB | JavaScript | **blocks separated by a blank line**; `//` is a comment |

**Ctrl+Enter** only applies in SQL editors, in editors created by "New SQL Query" on a connection, or in files you linked to a connection from the status bar: a regular JavaScript file is never hijacked.

### Redis

Commands as in `redis-cli`, with quotes and escapes (`SET "minha chave" 'valor com espaço'`, `\n`, `\xHH`). The reply becomes a table depending on the command: `HGETALL` → field/value, `ZRANGE … WITHSCORES` → member/score, lists → `#`/value, `INFO` → section/key/value; `SCAN`/`HSCAN` show the next cursor. An `OK` reply is shown as a status, except in `GET` and friends, where `OK` may be the stored value.

Tree: numbered databases (with how many keys) → **folders by the `:` separator** → keys with type and TTL. Viewing a key's data uses the right command for its type (`GET`, `HSCAN`, `LRANGE`, `SSCAN`, `ZRANGE`, `XRANGE`).
`SUBSCRIBE`, `PSUBSCRIBE` and `MONITOR` are not supported.

### MongoDB

A `mongosh`-style shell, in JavaScript:

```js
db.cliente.find({ idade: { $gt: 18 } }, { nome: 1 }).sort({ nome: 1 }).limit(20)

use outro_banco
show collections

const ana = await db.cliente.findOne({ nome: "Ana" });
const pedidos = await db.pedido.countDocuments({ cliente: ana.nome });
({ nome: ana.nome, pedidos })          // the value of the LAST expression is the result
```

- Helpers: `ObjectId()`, `ISODate()`, `NumberLong()`, `NumberInt()`, `NumberDecimal()`, `UUID()`, `Timestamp()`, `BinData()`, `MinKey()`/`MaxKey()`; also `db.getSiblingDB()`, `db.getCollection()`, `db["name-with-hyphen"]`, `use`, `show dbs`, `show collections`.
- Cursors (`find`, `aggregate`) accept `sort`, `limit`, `skip`, `project`, `hint`, `batchSize`, `maxTimeMS`, `collation`, `explain`, `toArray`, `itcount`, `forEach`.
- Results become a table: columns = top-level fields (`_id` first), `ObjectId` as hex text, dates in ISO, `Long`/`Decimal128` as lossless text, objects and arrays as JSON in the cell.
- The connection string (`mongodb://user:password@…` or `mongodb+srv://…`) goes **entirely to the secret store**.
- Each block runs in its own script: variables do not pass from one block to another, and `use` only applies inside the block.
- A `toArray()` that you write reads up to 100,000 documents (above that, an error explains why); the final result is always limited by `dbaser.maxRows`.

> **Security.** The script runs in a `vm` context without `process`, `require` or `eval`: this protects against **accidents**, it is not a security barrier. A malicious script can escape (for example, `db.getName.constructor("return process")()`), exactly as in `mongosh` itself, which runs arbitrary JavaScript. **Do not run scripts from unknown sources.**

### Databricks

Connection by **personal access token**, **OAuth login through the browser** or **machine OAuth** (service principal): server (*Server hostname*), the SQL warehouse's HTTP path, credential, and optional default catalog/schema. Tree: catalogs → schemas → tables/views → columns (Unity Catalog through `information_schema`; `hive_metastore` through `SHOW TABLES`/`DESCRIBE TABLE`).

**Actual status:** the user connected with a token on a real workspace; the **automated tests** still run without a workspace. What they verify:
- the driver logic (types, exact `BIGINT`/`DECIMAL`, row limit, cancellation, tree, errors) against a fake SDK that imitates `@databricks/sql`;
- that the real SDK loads inside the VS Code host and that a nonexistent host fails immediately with a clear message;
- in the real SDK: a nonexistent host takes ~30 s to fail (which is why there is a DNS check beforehand) and there are retries for up to 15 minutes with a wrong host/token (which is why there is a 60 s limit to connect).

No automated coverage: the exact format of each returned type, the behavior of a stopped warehouse and `hive_metastore`. If something comes back strange (dates/timestamps, decimals, long queries), that is where to look.
**OAuth:** both modes are only tested with the fake SDK (options passed to the SDK, validations, wait time); the browser login and the machine OAuth **were not exercised on a real workspace**. The browser-login token stays only in memory: a new login every VS Code session.
Known limitations: the SDK returns each row as an object, so **columns with the same name merge** (the driver warns; use `AS`).

### Databricks: authentication methods

`How to authenticate`: **personal token** (default), **browser login** (user OAuth: opens the browser and waits up to 5 min) or **machine OAuth** (service principal: client ID + secret).

## Table data tab

In PostgreSQL, MySQL, SQL Server, SQLite, DuckDB and files, **Open Data** (the table's button in the tree) opens the table **in an editor tab**, with server-side filter, sort and paging, editing and foreign-key navigation. (**Preview in Panel** still exists: a quick, read-only `SELECT` in the bottom panel. Databricks only has the preview; MongoDB and Redis also open in the data tab: see [MongoDB and Redis in the data tab](#mongodb-and-redis-in-the-data-tab).)

| Action | How |
|---|---|
| **Filter** | field at the top: the `WHERE` condition (`id > 10 AND nome LIKE 'A%'`), **Enter** applies it. A database error shows below, without clearing the grid |
| **Sort** | click the header: ascending → descending → none; **Shift+click** adds columns. With no sort chosen, it reads by primary key (stable pages) |
| **Paging** | ◀ ▶; size = `dbaser.previewRows` (200), which the **Per page** button changes on the spot (another value or all) — see [How many rows to fetch](#how-many-rows-to-fetch) |
| **Edit** | **double-click** opens the value that is already in the cell, with the cursor **where you clicked** (a spot adjustment: nothing is selected, so typing does not erase the rest); **Enter** or **F2** open it with the cursor at the end; **typing** with the cell selected starts a new value; **Delete** sets NULL (with a range selected, on all its cells at once); **Enter/Tab** confirm, **Esc** cancels. A value with line breaks opens whole (the cell grows up to 10 lines; **Shift+Enter** adds a new line break). The **⤢** button next to the editor takes the text to the [value panel](#value-panel-the-whole-row-long-text-and-json). A column with a **list of allowed values** opens it together with the editor — see [Allowed values](#allowed-values-enum-and-check-lists) |
| **Insert / delete** | **+ Row**; **Delete** (the cell's row, or the ones selected by row number; Ctrl/Shift extend). A new row can be removed before saving |
| **Save** | button or **Ctrl+S**: everything in one **transaction** — if any command fails (FK, UNIQUE, a row that disappeared), **nothing is written** and what you typed stays on screen. **Discard** clears the pending changes |
| **Foreign key** | the **relationship icon** in the cell (or **Alt+F12**) **peeks** at the referenced record in a panel over the grid itself — see [Peeking at a foreign-key record](#peeking-at-a-foreign-key-record); **Ctrl+click** opens the referenced table already filtered to that record, in a tab; right-click → *Peek referenced record* / *Go to referenced record* / *Referencing records* (the way back, from PK to the child tables) |
| **Context menu** | edit, NULL, view value, copy cell/selection/row (JSON), [**Copy as** and **Export**](#copy-as-and-export-only-what-you-choose) (scope × format), FK, insert, delete |

#### Allowed values (ENUM and CHECK lists)
A column that only accepts the values of a list shows that list **below the cell editor** (or above it, near the bottom of the window), the way an ENUM is picked in other clients: the current value is highlighted and marked with ✓, and **NULL** comes last when the column accepts it. **↑/↓** (and PageUp/PageDown) move, **Enter**, **Tab** or a **click** choose, **Esc** cancels. **Typing filters** the list (contains, case-insensitive; typing with the cell selected already filters); when nothing matches, **Enter keeps what you typed** — the database still validates. The header tooltip lists the values. It works in the data tab, in editable query results and in notebook outputs (where the output grows while the list is open).

Where the list comes from:
- **MySQL/MariaDB**: `ENUM(...)` columns, and `CHECK` constraints (`NOT ENFORCED` ones are ignored). `SET` columns (several values at once) keep free text.
- **PostgreSQL**: enum types (also a domain over an enum), domains with `CHECK (VALUE IN (...))` and the table's `CHECK` constraints.
- **SQL Server**: enabled `CHECK` constraints. SQL Server stores `IN ('a', 'b', 'c')` as `c OR b OR a`; the list is shown back in the written order.
- **SQLite**: the `CHECK` constraints of the `CREATE TABLE` (SQLite has no ENUM).
- **DuckDB**: `ENUM` types and `CHECK` constraints.
- **MongoDB**: the collection validator — `$jsonSchema` `enum` and `{ field: { $in: [...] } }` (top-level fields, text and numbers).

A `CHECK` becomes a list only when it is exactly that: `col IN (...)`, `col = 'a' OR col = 'b'` (with `OR col IS NULL`), `col = ANY (ARRAY[...])`; two lists for the same column keep the values allowed by both. Anything else (`lower(col) IN (...)`, `NOT IN`, comparisons, two columns in one `OR`) leaves the column as free text.

Editing safety rules:
- Rows are identified by the **primary key** (the *original* values, even if you edited the key itself). **A table without a PK, a view and files open read-only**, with the reason.
- Each `UPDATE`/`DELETE`/`INSERT` must affect **exactly 1 row**; otherwise the transaction is rolled back (it warns "the row no longer exists" if another session changed or deleted it).
- Binary, computed (GENERATED/computed/rowversion) and array columns are not editable. Numbers are sent as numbers (64-bit integers without loss); the rest, as a text literal escaped by the database's dialect (`E'…'` in Postgres, hexadecimal in MySQL when there is a backslash, `N'…'` in SQL Server).
- Reloading/sorting/paging with pending changes **asks before discarding**. Closing the tab discards pending changes without asking.
- Empty values: in a text column, empty is empty text; in number/date/UUID/JSON, empty is NULL (and an error in a NOT NULL column). Decimals use a dot.

### MongoDB and Redis in the data tab
**Open Data** on a MongoDB **collection** or a Redis **key** opens the same tab and the same grid (double-click to edit, **+ Row**, **Delete**, **Save**, **Discard**, filter, sort and paging). **Preview in Panel** remains read-only.

**MongoDB** — each document is a row and the top-level fields are the columns (`_id` first and fixed; object and list appear as JSON; a missing field appears as NULL).
- **Editing a cell** writes an `updateOne({ _id }, { $set })`. What you type becomes the **type the field already has**: ObjectId, date (ISO), Long, Decimal128, UUID, int, double (a double stays a double even with an integer value), bool and text. A number that does not fit in 32 bits becomes a Long, without losing precision. An invalid value (a malformed ObjectId, a date that does not exist, `abc` in an int) is refused **before writing**, with the field name, and nothing from the set is applied.
- **Object and list**: edit the JSON in the cell (or in the value panel). What you **did not touch goes back with the original type** (an ObjectId or a date inside the object stay an ObjectId and a date); what you changed and was one of those types is converted back by the old type.
- **+ Row** does an `insertOne` (a blank `_id` is generated by the server; if typed, it follows the column's type); **Delete** does a `deleteOne`. **Set to NULL** writes `null` (it does not remove the field).
- **Filter** is a MongoDB object in shell syntax: `{ idade: { $gt: 18 } }`, `{ _id: ObjectId("…") }`, `{ criado: { $gte: ISODate("2024-01-01") } }`, `/regex/`. Sorting breaks ties by `_id`, so pages do not repeat or skip documents.
- These are **read-only**: views, the `_id`, binary/regex/timestamp fields, and field names with a dot or `$`. The document is found by `_id` even when it is a number or text.

**Redis** — each key type becomes a table:

| Type | Columns | Edit | Insert | Delete |
|---|---|---|---|---|
| **string** | `value` | the value (**the TTL is kept**) | — | — |
| **hash** | `field`, `value` | the value; the field name (renames) | `HSET` | `HDEL` |
| **list** | `index`, `value` | the item (`LSET`) | `RPUSH` (at the end) | by position (several at once) |
| **set** | `member` | the member (renames) | `SADD` | `SREM` |
| **sorted set** | `member`, `score` | the score; the member (keeps the score) | `ZADD` (blank score = 0) | `ZREM` |
| stream, JSON | — | read-only | | |

- **The write is checked**: before applying, DBaser checks on the server that the item is still what was read (the item at list position 3, the field's value, the member) and runs everything in a `MULTI`/`EXEC` with `WATCH`. If another session touched the key, **nothing is written** and what you typed stays on screen.
- The notice under the bar says the key's type, number of elements and **TTL**. The **filter** is a text that the field, value or member contains.
- It reads up to **10,000 elements** per key (the notice says when there are more; sorting and filtering apply to those). A key with **binary** values (that are not UTF-8 text) is read-only, so that editing does not corrupt them.

### Peeking at a foreign-key record
In a data tab — and in the result of a query that reads **one table**, in the bottom panel and in notebook outputs (see the last item) — a **foreign-key** cell **with a value** shows a **relationship icon** (three connected nodes) when the mouse is over it or when it is selected. The icon's tooltip is the equivalent query (`Relationship: select * from clientes where id = 4`). **Clicking the icon** (or **Alt+F12** on the cell, or *Peek referenced record* on right-click) opens a **floating panel right below the row**, with the record from the other table — columns with type and the record — **without opening another tab or losing your place in the grid**. While the panel is open its icon stays **highlighted**, and **clicking it again** (or Alt+F12 again) **closes** it — the same inside a panel, for the panel below it.

- **Inside the panel**, columns that are also foreign keys have the same icon and open **another panel** below (up to 5 levels: *order item → order → customer → …*). **Esc** closes the deepest one; **✕** closes the panel and the ones inside it; **Open in tab** opens that table in a data tab, already filtered to the record.
- The panel **follows the row** when the grid scrolls (and disappears when it leaves the screen), opens **upward** if there is no room below, and the grid stays usable: you can select and edit the rows above while it is open. A new page (sort, filter, paging, reload) closes the panels.
- It works with a **composite key** (the icon appears on every column of the key and the panel shows the whole condition), and with a **not yet saved** value: typed an id and want to know if it exists before writing? Peek. If the row does not exist, the panel says *No record in … with id = …* instead of staying silent.
- If the column is in **more than one** foreign key, the icon uses the first one with values and right-click lists them all.
- The panel is **read-only** (to edit, *Open in tab*), brings up to 20 rows and reads with one query per record (the same one as *Go to the referenced record*); the target table is read once and reused for a few seconds. It applies where there is a data tab (PostgreSQL, MySQL, SQL Server, SQLite, DuckDB).
- **In query results** (bottom panel and notebook outputs) the same icon, panel and right-click menu (*Go to the referenced record*, *Referencing records*, **Ctrl+click**) appear when the query is a plain `SELECT` of **one table** — the same analysis as [editing a query result](#editing-a-query-result) — and **every column of the key is in the result**. The primary key is not needed for this: `select cliente_id from pedidos` already peeks at the customer. The table preview in the panel has it too. Columns renamed with `AS` or computed, joins, `UNION` and grouping do not carry the relation.

### Opening a data file from the Explorer

Right-click a Parquet, CSV, TSV, Excel or JSON (`.json`, `.jsonl`, `.ndjson`) file in VS Code's Explorer → **Open with DBaser**. The file opens in this same tab, read-only: filter, sort, paging, copy and export. Several selected files open one tab each. **No connection is added to the tree**: the file is read by a temporary in-memory DuckDB that goes away with the tab.

- When the file changes on disk (a notebook wrote it again), the tab **rereads it**, keeping the filter and the sort.
- An Excel file opens on its first sheet; with more than one, the **Choose Sheet…** button at the top of the editor opens the others.
- To open a type with DBaser **by default** when you click it: right-click → **Open With…** → *Configure default editor*. That list also has DBaser for `.txt`.
- To write SQL over files, or join them, create a **Files** connection ([Creating and editing connections](#creating-and-editing-connections)).

A **database in a file** opens in its connection instead: SQLite (`.sqlite`, `.sqlite3`, `.db`, `.db3`, `.s3db`) and DuckDB (`.duckdb`, `.ddb`, `.db`). If a connection already uses the file, **Open with DBaser** goes to it in the tree and connects; if not, it creates one with the file's name. A `.db` can be either type: DBaser looks at the content, and says so when it is neither.

## The grid: columns, selection, search and value panel

Everything below applies to the results panel, to the data tab **and** to notebook outputs.

### Column widths and order
- **Drag the right edge of the header** to resize the column (from 48 to 2400 px). The guide line lights up on hover; releasing the handle **does not sort** the column.
- **Double-click on the edge** fits the column to its content: the largest value among the loaded rows (up to 3000), the name (with the PK mark) and the type, up to 1000 px.
- **Drag the header** to move the column: a ghost follows the mouse and a bar shows where it will land (the grid scrolls on its own near the edges). Less than 5 px is just a click (sorts).
- **Right-click on the header**: *Sort ascending/descending*, *Remove sorting from this column*, *Filter this column…*, *Clear the filter of this column*, *Fit this column / all columns to content*, *Restore automatic widths*, *Restore column order* and *Copy column name*.
- Widths and order **stay as long as the columns are the same** (same names and types, in the same order): running the query again, sorting, filtering, paging and reloading the tab do not undo them; another query starts again on automatic. They only apply to what is open (they are not saved). **Copy all**, copying a selection and **Export** follow the column order shown on screen.

### Sorting a query result
Click the header: ascending → descending → original; **Shift+click** adds columns (the second breaks ties of the first). In a query result the sorting is **done here, on the loaded rows** (the database is not queried again); if the result was cut off by `dbaser.maxRows`, the notice reminds you that the order only applies to those rows. Numbers compare by **value** (`9` before `10`, exact decimals and 64-bit integers), text in natural order (`item 2` before `item 10`) and **NULL is always last**, in both directions. Running the same query again keeps the sorting. **Export** takes the rows in the order shown on screen. (In the data tab, sorting remains on the server.)

### Filtering by column
Click the **funnel** in a column's header (or right-click the header → **Filter this column…**). A list opens with the different values of the column, how many rows have each one, and a box to type in.
- **Type** to narrow the list and the grid at the same time. The text can be a regular expression (`sao|bel`, `^2024-07`, `\d{5}`) or plain text; it ignores upper and lower case, and `sao` also finds `São`.
- **Untick** a value to hide its rows.
- **Clear** unticks everything, and then only what you tick stays. The text now just searches the list, so you can tick values found in different searches. With nothing ticked, all the rows are shown. **Select all** ticks what is in the list.
- **Keyboard**: the arrows move in the list and **Enter** ticks the highlighted value; with none highlighted, **Enter** closes the list. **Esc** closes it too. The filter stays on.
- `NULL` and empty text are in the list like any other value.

Filters on several columns add up, and each list only shows the values left by the others. The filtered columns have their funnel filled, the counter shows `12 of 200 rows`, and **Clear filters** removes them all.

The filter applies to the rows that are **loaded**: the database is not queried again. If the result was cut off by the limit, a notice says so. In the data tab it filters the current page; for the whole table, use the filter above the grid. Copy, search, the selection totals and **Export** follow it. Running the same query again keeps the filters; another query starts without them. With unsaved changes, save or discard them before filtering.

### Selecting multiple cells
**Drag** the mouse, **Shift+click** or **Shift+arrows**. To select everything, click the **top-left corner** of the grid or press **Ctrl+A**. The bar below shows the **count** (and how many are null) and, if there are numbers, the **sum, average, minimum and maximum** — with **exact** arithmetic (64-bit integers and `numeric` do not go through floating point: `0.1 + 0.2` gives `0.3`). Only real numbers (numeric columns) go into the calculation; the rest counts as a cell. Click a number in the bar to copy it. **Ctrl+C** copies the selection as a spreadsheet (tab-separated), in the format that pastes straight into Excel; rows chosen by their **number** go whole. The copied cells **light up for a moment** when the copy is done, also with **Copy all**, **Copy as** and the value panel. The context menu also copies **with headers**. In the data tab, **Delete** with a range sets NULL on all the editable cells that accept NULL.

### Searching cells
**Ctrl+F** (or the **Find** button) opens a search strip above the grid: it highlights all the matches, shows `3 of 12`, **Enter** / **Shift+Enter** go to the next/previous (selecting the cell), **Aa** matches case, **.\*** uses a regular expression (an invalid one warns without breaking), **Esc** closes. It searches the **text that appears** in the loaded rows (in the data tab, the current page — for the rest use the server filter); it includes changes not yet saved and finds `NULL` by the text "NULL". It follows sorting and edits.

### Value panel: the whole row, long text and JSON
**Alt+Enter**, the **Value** button, the context menu, or **double-click** on a cell that cannot be edited (query result, read-only) open a side panel with **all the columns of the selected row** (name, type and value, in the grid's order), and it follows the selection: click a cell, or the row's number. The selected column is highlighted and shows its **whole** value; the others show up to 4 lines. **Click a column in the panel** to select it. Text comes with line breaks and a character/line/byte count; **JSON** (an object/array from the database, or text that is a JSON document) comes **formatted and colored** — and JSON text is reindented **without rereading the numbers**, so `12345678901234567890` and `1.50` stay as they are. **Copy value** takes the selected column's value as it is and **Copy formatted** the indented JSON. Above 200 thousand characters the panel shows the beginning with a warning (Copy value takes everything). In a notebook, a short output grows while the panel is open. The divider between the grid and the panel can be dragged.

The **JSON** button shows the whole row as one JSON object, with the columns in the grid's order and the selected one highlighted; **Copy JSON** takes it. The panel keeps showing JSON as you move to other rows, until you click the button again.

In the data tab, columns with unsaved changes have a dot, and **Edit** turns the panel into a multi-line editor for the selected column: **Ctrl+Enter** applies, **Esc** gives up; the value is validated by the column's type (invalid integer, invalid JSON: the message appears in the panel and the text stays). JSON from a `json/jsonb` column opens formatted and is written compact; if you do not touch the text, nothing becomes a change.

### How many rows to fetch
The **Limit: 200 ▾** button (next to the counter, in the grid's bar) chooses how many rows the query brings. The default is **200** (`dbaser.maxRows`), which also applies to notebooks.
- **Menu**: 100, 200, 500, 1,000, 5,000, 10,000, 50,000, **Other value…** (asks for the number; accepts `500`, `1,000` or `all`) and **All rows**. The current value comes with ✓; a typed value (300, for example) goes into the list, in the right place.
- **Truncated result**: when the query has more rows than the limit, the counter shows **`200+ rows`** highlighted and the notice below says there is more in the database; clicking the `200+` opens the same menu. It is exact: the database returns one extra row just to know whether there is more, so a result of exactly 200 rows is **not** marked as truncated.
- **Choosing a limit saves the setting and reruns the query right away**, only when needed: if the result already came whole and the new limit fits, the database is not even queried. The query is only rerun if it **only reads** (`SELECT`/`WITH` without writes, in SQL databases). `INSERT … RETURNING`, DDL, Redis and MongoDB are **never rerun**: the limit is saved, a notice explains, and it applies on the next execution. The rerun does not go into the history.
- **All rows** goes up to `dbaser.allRowsLimit` (100,000,000): the same maximum as "Other value…". They all stay in the memory of VS Code and of the grid, so on very large tables the real limit is the available memory: lower the setting if a `SELECT *` without `WHERE` might run into that. If it goes past the cap, the notice says it was the cap and how to change it. In the settings, `dbaser.maxRows` = `0` means "all".
- In the **data tab** the button becomes **Per page: 200 ▾** and changes the page size (`dbaser.previewRows`), reloading page 0 (and asking before discarding pending changes). "All" = everything on a single page, up to the cap.
- **Exporting** a truncated result asks whether to take **only the loaded rows** or **all** (it reruns the query, in the original order and without the column filters, up to `dbaser.exportMaxRows`).
- If the project (`.vscode/settings.json`) already defines the value, the button writes there: the project setting beats the user's, and writing to the user's would change nothing.

### Copy as and export only what you choose
**Right-click** a cell → **Copy as** or **Export**. Both first open the **scope** and then the **format**:

| Scope | What it takes |
|---|---|
| **Selected cells (n)** | only the marked rectangle, with the columns you marked |
| **Selected rows (n)** | the **whole** rows where there are marked cells — or the ones you chose by row number (Ctrl/Shift), even if non-contiguous |
| **All rows (n)** | everything that is loaded and passes the column filters (in the data tab, the current page; when **exporting**, the usual question: page or whole table) |

It comes out **the way it is on screen**: columns in the order you dragged them, result in the chosen order and, in the data tab, with the changes not yet saved. **Copy as** puts the text on the clipboard and reports it in the status bar (`3 rows × 2 columns copied as Markdown`); **Export** writes the same text to a file, only asking where.

| Format | Copy | Export | What comes out |
|---|:-:|:-:|---|
| Text, without / with headers | ✔ | | tab between columns: pastes straight into a spreadsheet |
| Comma-separated list | ✔ | | all values, row by row, without quotes, NULL disappears: `4712, 1345, 5432` |
| CSV | ✔ | ✔ | RFC 4180, separator from `dbaser.csv.delimiter` |
| JSON / compact JSON | ✔ | ✔ | list of objects, indented or on a single line |
| Markdown | ✔ | ✔ | GFM table with aligned columns, numbers on the right, `\|` escaped, a line break becomes `<br>` |
| HTML / styled HTML | ✔ | ✔ | `<table>`; the styled one carries inline styles (border, header, alternating rows) and pastes well into e-mail and documents |
| XML | ✔ | ✔ | one `<row>` per row and one element per column (a name that is not an element name becomes a valid one, with the original in `name="…"`); NULL becomes `null="true"` |
| SQL INSERT | ✔ | ✔ | one `INSERT` per row (see below) |
| SQL IN | ✔ | ✔ | the `column IN (...)` condition (see below) |
| Excel, Parquet | | ✔ | same as the **Export…** button (types preserved) |

- **NULL**: in CSV and text it is empty (spreadsheet standard); in Markdown and HTML it is written out as `NULL`, so it is not confused with empty text.
- **SQL INSERT** uses the quoting and literals **of the connection's database** (backtick in MySQL, `[brackets]` and `N'…'` in SQL Server, `E'…'` in PostgreSQL when there is a backslash); a number comes out without quotes by the column's type, and text with an apostrophe or an attempt to escape from the literal comes out escaped. The table is the data tab's or, in a query result, the one in the `FROM` when it is **only one** (no join or subquery on another table); otherwise DBaser **asks for the name** (`schema.table`, remembering the last answer) and the status bar says which table was used. Only the scope's columns go in.
- **SQL IN** with one column: `"id" IN (3, 1, 2)`, without duplicates, in the order they appear; NULL never matches `IN`, so it becomes `("id" IN (1, 2) OR "id" IS NULL)`. With **several columns** there is no `IN` that works in all databases: one combination per row comes out, joined by `OR` (`("a" = 1 AND "b" = 'x') OR (…)`), also with `IS NULL` wherever there is a NULL. The result already comes in parentheses when it has `OR`, so it pastes after an `AND` without changing the meaning.

### While a query runs, and commands that return no table

While a query runs — in the results panel **and** in a notebook output — the grid shows a **placeholder**: an animated bar, the **elapsed time** (`3.2 s`, `42 s`, `1 min 05 s`), the **command** being run (and *Running command 2 of 3…* in a script) and a **Cancel** button. So a long query is never a blank panel. In a notebook the finished outputs of the cell stay on screen while the next command runs.

A command that returns no table (INSERT, UPDATE, DELETE, DDL…) shows the success message (`3 rows affected.`) **and the command that was executed**, below it, in a box that keeps the line breaks (with *Copy command*). It is the same in the panel and in notebook outputs, which helps when a script has several commands and only the last result is shown.

### Editing a query result

A query result is **editable** when the query reads **one table** and brings the table's **whole primary key**: `select * from users`, `select id, name from users where age > 30 order by name`, `select u.id, u.name from users u`. The grid then works like the data tab: double-click (or Enter/F2/just typing), **NULL**/**DEFAULT**, **+ Row**, **Delete**, **Save** (one transaction, all or nothing; each UPDATE/INSERT/DELETE must affect exactly one row) and **Discard**. After saving, the query **runs again** (same row limit; not recorded in the history) and the grid keeps the scroll, the column widths and the order.

- Only columns that come straight from the table are editable; a computed or renamed column (`upper(name)`, `name AS nome`) stays read-only. A new row only fills the columns of the SELECT (the others take their defaults), and **+ Row** is off if a NOT NULL column without a default is missing from the SELECT.
- **Not editable**, silently, because it is not a plain read of one table: joins, `UNION`, `GROUP BY`/`HAVING`/`DISTINCT`, aggregates, window functions, a subquery or CTE as the source, and anything that is not a `SELECT`. When it **is** a plain read of one table but cannot be edited, the grid says why: *To edit these rows, include the primary key column(s) (id) in the SELECT*, a table with no primary key, a view, a file.
- With unsaved changes, **sorting is blocked** (save or discard first) and changing the row limit asks before discarding them.
- PostgreSQL, MySQL/MariaDB, SQL Server, SQLite and DuckDB, in the results panel **and in notebook outputs**. MongoDB and Redis results are not edited (use the data tab). A table name without a schema is resolved as the database does (search_path, current database, default schema); the table's description is read from the catalog once and kept for ~20 s per connection.

## Export

The **Export…** button (results panel and data tabs) or the **DBaser: Export Result** command: **CSV**, **Excel (.xlsx)**, **Parquet**, **JSON** (indented or compact), **Markdown**, **HTML** (plain or styled), **XML**, **SQL INSERT** and **SQL IN**. To export only a part (selected cells or rows) or choose the format directly, use the context menu: [Copy as and export only what you choose](#copy-as-and-export-only-what-you-choose).
- In the data tab you choose **the current page** or **all rows** (with the current filter and order, up to `dbaser.exportMaxRows` = 1,000,000, with a warning if it cuts off). In the panel, it exports the rows that are there; if the result was cut at the limit (`dbaser.maxRows`) and the command only reads, it asks whether to take **only the loaded ones** or **all** (it reruns the query, up to `dbaser.exportMaxRows`), and the final notice says when it came out truncated. It comes out **the way it is on screen**: columns in the order you dragged them and, in the panel, the rows in the chosen order. With [column filters](#filtering-by-column), only the rows that pass them go to the file and the final notice says how many; **all rows** ignores these filters.
- **CSV**: RFC 4180 (doubled quotes, line breaks preserved, empty NULL); marked as UTF-8 (BOM) so that Excel shows accents correctly (`dbaser.csv.bom` turns the mark off); separator in `dbaser.csv.delimiter` (`,` `;` or tab). Excel splits the columns by the separator of the Windows region: with a comma as the decimal mark (Portuguese, German…) that is `;`, and a CSV with `,` opens in a single column.
- **Parquet and Excel** go through the embedded DuckDB and **keep the types** (64-bit integer, exact decimal, boolean, date, timestamp). If a column has a value that does not fit the declared type, only that column falls back to text — it never silently becomes NULL. Excel needs DuckDB's `excel` extension (downloaded the first time).
- **JSON**: list of objects; 64-bit integers and decimals remain as text (that is how they arrive, without loss). Repeated columns get `_2`, `_3`.

## Database dump

**Dump Database…** (the button on the connection's row, or right-click on the connection, a database or a schema) writes a **SQL script** with the structure and the data, without depending on `pg_dump`, `mysqldump` or any installed program, and it uses the connection as it is (including the SSH tunnel). It works for **PostgreSQL, MySQL/MariaDB, SQL Server, SQLite and DuckDB**.

On the row of a connection to a server with several databases (MySQL, SQL Server, PostgreSQL with all databases), it first asks **which database**.

Questions, in this order (the dialogs **do not close when focus changes**):
1. **What to include**: structure and data (default), structure only, or data only (INSERTs for tables that already exist).
2. **Which tables and views** (all checked; the search box filters). Views go in with the structure only.
3. **Extras**: functions, procedures, types and sequences · triggers · permissions (GRANT/DENY and owner; off by default, because it fails when restoring on a server without those users) · DROP what already exists before creating · compress into `.sql.gz`.
4. **Where to save** (DBaser remembers the last folder).

A progress bar shows the table and the total rows and has **Cancel** (the partial file is deleted). At the end: *Open* or *Show in folder*. **While the dump runs, the connection is busy** (other queries on it wait). It reads 300,000 rows (24 MB of script) in under 1 s against the local test databases, in pages by primary key (no `OFFSET`) and with constant memory use: you can dump a table larger than memory.

**The script's order** (restoring does not depend on the order of the tables): session settings → schemas → (DROP) → types, sequences, functions, procedures → tables, views and partitions → **data** → indexes, foreign keys, triggers and permissions → events. Foreign keys and triggers come after the data, so loading does not fire triggers or complain about order. After the load: PostgreSQL fixes the sequences (`setval` on serial/identity columns and on standalone sequences) so the next INSERT does not repeat an id; SQL Server turns on `IDENTITY_INSERT` for tables with an identity; MySQL turns off key checking during the load.

**How the data comes back identical.** The value the driver delivers (date in ISO and UTC, binary cut at 64 bytes...) is no good as a backup, so the dump asks the database itself for each column's text (`col::text`, `CAST(col AS CHAR)`, `HEX(col)`, `quote(col)`, `CONVERT(…)`) and returns it as a quoted literal, which the database converts to the column's type. Numbers and plain text come out as they are; NULL, quotes, backslash, line break, emoji, binary, dates with time zone and microseconds, JSON, lists, uuid, enum, `bigint` and `numeric` at the extremes, `NaN`/`infinity` were tested.

**To restore**: open the `.sql` in a SQL editor **bound to the target database** and run it (DBaser splits it into commands, respecting `BEGIN … END`, `$$ … $$` and `GO`). The `.sql.gz` has to be decompressed first. In SQL Server the script is for the database that is selected in the target's session.

**Limitations** (the dump's own; the general ones are at the end):
- It is a **logical SQL dump**, not a physical backup: no `pg_dump -Fc`/parallel `pg_restore`, no PostgreSQL *large objects*, no server users and roles, no extensions (the script does not do `CREATE EXTENSION`), no storage options (tablespace, filegroup — they become `PRIMARY`).
- The table is read **in pages, not in a single snapshot**: if another session changes the table during the dump, it can come out inconsistent across tables (and, in a table **without a primary key**, repeat or skip rows — there the read uses `ctid`/`rowid`/`OFFSET`). Do it with the database idle or without writes.
- Columns that the database **computes** (generated, SQL Server's `timestamp`/`rowversion`) are left out of the INSERT. Types the dump does not know how to read back (SQL Server's `geography`/`geometry`, `sql_variant`) come out **NULL**, with a warning at the end of the file; MySQL stores geometry as WKT (the SRID is lost).
- SQL Server and DuckDB sequences restart from the start value (PostgreSQL and MySQL continue from the last value used).
- MySQL routines' `DEFINER` and PostgreSQL's owner/`GRANT` go as they are: when restoring with another user, remove those lines.
- It does not dump Redis, MongoDB, Databricks or files (CSV/Parquet).
- **Verified working** against the test databases (PostgreSQL 17, MySQL 8.4, SQL Server 2022, SQLite and DuckDB in-process): the test does the dump, **deletes the original, restores the script** and compares the data and behavior (trigger, autoincrement, identity, function, partitions). It was not compared with the output of `pg_dump`/`mysqldump` and was not tested with large production databases.

## Unsaved queries are not lost

A query you typed in an **untitled** file (`Untitled-1`, the usual Ctrl+N) and have not saved yet **comes back after reloading the window** (*Developer: Reload Window*) **or after closing and reopening VS Code**: the text, the language and the connection bound to the editor.

**Why.** VS Code keeps the text of unsaved files on its own (*hot exit*), but **not in the extension development window** (the one F5 opens — it does not register a backup folder for it) nor with `files.hotExit` turned off: there the tab comes back, with the connection bound, but **empty**. That is why DBaser keeps its own copy.

- **When it saves**: at every 300 ms pause in typing (and one last time on reload/close), only for untitled queries: SQL, or the editor you bound to a connection (Mongo, Redis). Plain text without a connection and files that already have a name are not included (a saved file with pending changes keeps relying on VS Code's *hot exit*).
- **When it deletes**: when you **close the tab** (you discarded it) or **save to a file**, and when the editor becomes blank. It keeps up to 50 per folder, for 30 days, up to 2 million characters each.
- **On return**: a tab that VS Code restored **empty** gets the text back; a draft **without a tab** (VS Code was closed) is reopened in a new tab, already bound to the connection, and a notice says how many were recovered. A tab that VS Code already restored **with** text (normal window) stays as it is, and the same text is not opened twice.
- **Where it lives**: `unsaved-queries.json` in the extension's global storage folder (in your VS Code profile), **in plain text** — like VS Code's own backups, so do not type a password into an untitled query thinking it goes away. Each open folder (and the window without a folder) has its own drafts.
- **Turning it off**: `dbaser.keepUnsavedQueries` (on by default).
- **Limits**: two windows open at the same time **on the same folder** (or two windows **without a folder**) share the drafts, and the second may reopen what the first is already showing. The **result** that was in the panel does not come back (only the query; just run it again). That is why DBaser now starts together with VS Code (`onStartupFinished`), and not only when a SQL file is opened.

## Query history

Each execution (success or error, with time and row count) is stored, most recent first; repeating the same text on the same connection moves the entry up instead of duplicating it, and the entry shows how many times it ran (`ran 3 times`; the time, rows and result shown are the last run's). The **DBaser: Query History** command (clock icon in the tree and editor toolbars): search by text/connection/error, **Enter** opens it in an editor already bound to the connection, buttons to copy and remove. **Clear Query History** empties everything. Limit in `dbaser.historyLimit` (500). Table previews and the tree are not included.

## Excel: one table per sheet

In an `.xlsx` file with several visible sheets, each one becomes a table `file_Sheet` (hidden or empty sheets are left out); with just one, the table takes the file's name.

## PostgreSQL: all databases on the server

On the connection, **Databases shown in the tree → All databases on the server** (default: only the given one). The root of the tree starts listing the databases (template ones and the ones without connect permission are left out); each opens in **its own session** (PostgreSQL does not switch databases inside a session), so new query, open data and preview on a database run on it. Disconnecting the connection drops all the sessions.

## Autocomplete and Parameter Info

Suggestions appear while you type and with `Ctrl+Space`, in SQL files and in notebook cells. The names come from the **database schema** (read through the same tree as the sidebar and kept for 5 min):

- **SQL** — after `FROM`/`JOIN`/`INTO`/`UPDATE`: tables, views and schemas (the connection's default schema/database, and the others so you can type `schema.`). After `SELECT`/`WHERE`/`ON`/`BY`/`SET`: columns of the tables **named in the command** (with type; columns of the same name in two tables also appear as `alias.column`), aliases, functions and keywords. `alias.` and `schema.table.` list columns; `INSERT INTO t (` lists the columns of `t`. Names that need quotes come with them (`"Pedidos"` in PostgreSQL, `[meu campo]` in SQL Server, backticks in MySQL).
- **MongoDB** — `db.` → collections and methods; `db.collection.` → the collection's methods; inside `find({ … })`/`aggregate([…])`/`updateOne(…)`: **fields** (sampled from the first documents) and `$…` operators; also `db.getSiblingDB("other").…` and `"$field"` in pipelines.
- **Redis** — command names at the start of the line (with the syntax alongside).
- **Notebooks** — inside the cells, with the connection of each cell: its own, the notebook's, or the Local engine (whose tables are the notebook's nodes).

### Documentation of functions, keywords and types

The selected suggestion shows its **documentation beside the list**: how it is written, what it does and an example with the result (if the panel is closed, press `Ctrl+Space` again). It covers:

- **Commands and keywords** — `CREATE TABLE`, `MERGE INTO`, `ON CONFLICT`, `DELIMITER`, `PARTITION BY`…, with the syntax. After a word that starts a longer name, the rest comes first: `CREATE ` → `TABLE`, `VIEW`, `INDEX`…
- **Functions** — with the parameters and what they return. Accepting one leaves the cursor in the first parameter.
- **Data types** — in `CREATE TABLE`, `ALTER TABLE … ADD`, `CAST(x AS …)`, `x::…`, `DECLARE` and routine parameters.
- **The functions and procedures of your database**, with their parameters and the comment stored in the database: in expressions, after `FROM` (the ones that return rows), and after `CALL`/`EXEC`. In PostgreSQL and DuckDB, the ones that come with the server too.

Each database shows **its own** SQL: `DATEDIFF` has the MySQL form in MySQL and the SQL Server form in SQL Server. In an editor **without a connection**, the list has the SQL of all databases and each item says which ones have it.

### Parameter Info

`Ctrl+Shift+Space` inside the parentheses of a function shows its signature with the **current parameter highlighted**; it also opens by itself when you type `(` or `,`. With several forms, the arrows of the box switch between them. It works for the functions above, your own functions and procedures, and for `EXEC procedure @a = 1, …` in SQL Server.

### Turning them on and off

Each one has its setting, on by default, and changes take effect right away: **`dbaser.autocomplete.enabled`** (also covers the MongoDB and Redis editors) and **`dbaser.parameterInfo.enabled`**. To keep them but open only with the shortcuts, use VS Code's own `editor.quickSuggestions`, `editor.suggestOnTriggerCharacters` and `editor.parameterHints.enabled`.

### When the schema changes

`CREATE`/`ALTER`/`DROP` run by DBaser and the **Refresh** button forget what was read. If the server takes longer than 3 s, only what does not depend on it is offered (keywords, functions, types) and the rest appears on the next keystroke.

## SQL formatter

DBaser is a formatter for VS Code's own commands, in SQL files and in the SQL cells of notebooks:

| To format | Command |
| --- | --- |
| the file, or the cell you are writing in | **Format Document** / **Format Cell**: `Shift+Alt+F` (`Ctrl+Shift+I` on Linux) |
| part of it | select it and **Format Selection**: `Ctrl+K Ctrl+F` |
| every cell of a notebook | **Format Notebook**, in the Command Palette, or the same shortcut with the cursor outside the cells' text (`Esc` leaves it) |
| when saving | turn on VS Code's `editor.formatOnSave` (files) or `notebook.formatOnSave.enabled` (notebooks) |

```sql
-- before
select c.name,count(*) as orders,sum(case when o.status='paid' then o.total else 0 end) as paid from customers c left join orders o on o.customer_id=c.id where c.active and o.status<>'canceled' group by c.name order by paid desc limit 10;

-- after
SELECT
    c.name,
    count(*) AS orders,
    sum(CASE WHEN o.status = 'paid' THEN o.total ELSE 0 END) AS paid
FROM customers c
LEFT JOIN orders o ON o.customer_id = c.id
WHERE c.active AND o.status <> 'canceled'
GROUP BY c.name
ORDER BY paid DESC
LIMIT 10;
```

One clause per line; what fits in the line width stays together, and what does not is broken into one item (or one condition) per line. The SQL is read the way the **database of the connection** writes it, including the bodies of procedures, functions and triggers, `DELIMITER`, `GO`, and PostgreSQL's `$$ … $$` when the language is SQL or PL/pgSQL. Without a connection, the database is guessed from the text. A selection formats the **whole commands** it touches, and leaves the others alone.

### It never changes the command

Only spaces, line breaks and the case of keywords change. The names of tables, columns and aliases, texts, quoted names and comments stay as you wrote them. Each formatted command is read again and compared with the original; if anything else would change, that command is left as it was. So is one with a quote, a comment or a `$$` that was never closed, and everything after it.

One detail: MySQL and SQLite name a column without an alias after its text, so `SELECT a+b` returns a column called `a+b` before formatting and `a + b` after. Give it an alias (`AS total`) if something depends on that name.

### Formatter settings

| Setting | Default | What it does |
| --- | --- | --- |
| `dbaser.format.enabled` | on | Turns the formatter on and off, right away |
| `dbaser.format.keywordCase` | `upper` | Keywords and data types: `upper`, `lower` or `preserve` (as written) |
| `dbaser.format.functionCase` | `preserve` | Built-in functions: `upper`, `lower` or `preserve` |
| `dbaser.format.lineWidth` | `80` | The width it tries to keep |

The indentation is the editor's (`editor.tabSize` and `editor.insertSpaces`, or what the status bar shows). If another extension also formats SQL, VS Code asks which one to use; to choose again, **Format Document With…** → **Configure Default Formatter…**, or in `settings.json`: `"[sql]": { "editor.defaultFormatter": "vitor-malmsteen.dbaser" }`.

## Execution plan (EXPLAIN)

Right-click in the editor (or the icon in the editor toolbar) → **Explain Execution Plan**: the plan of the command under the cursor (or of the selection) opens in a text document beside it. It is the **estimated** plan: the command does not run (explaining a `DELETE` deletes nothing). **Explain with ANALYZE** actually runs it and brings real times and rows — only for `SELECT`/`WITH` without writes, and with confirmation. PostgreSQL (`EXPLAIN`/`ANALYZE, BUFFERS`), MySQL (`FORMAT=TREE`, `ANALYZE`), SQL Server (`SHOWPLAN_TEXT`, estimated only), SQLite (`QUERY PLAN` as a tree), DuckDB, Databricks (`FORMATTED`).

## SSH tunnel

On PostgreSQL, MySQL, SQL Server, Redis and MongoDB connections: **SSH tunnel → Connect through an SSH server**, and then the SSH server/port/user and **private key** (with or without a passphrase), **password** or **SSH agent**. The database's server and port now apply **from the SSH server** (`localhost` = the bastion itself). Passwords and passphrases go to the secret store.

- The **SSH server's key** is confirmed the first time (it shows the `SHA256:…` fingerprint) and stored; if it changes, DBaser warns and only proceeds if you trust it again. **DBaser: Forget Trusted SSH Servers** clears the list.
- Before connecting the database, the tunnel tests whether the SSH can reach the destination, and the errors come out in the display language (login refused, SSH down, `AllowTcpForwarding` off, destination unreachable).
- If the SSH drops, the next action reconnects on its own (opening another tunnel). Disconnecting closes the tunnel.
- MongoDB: the connection string must have **one** server (`mongodb://host:port`); `mongodb+srv://` and server lists are refused; DBaser adds `directConnection=true`.
- With SSL validating the certificate, the name checked is the real server's (not `127.0.0.1`).

## Compare data

On table (or view) A: **Select to Compare Data**; on B: **Compare Data with the Selected One**. It works **across different databases** (PostgreSQL × SQLite × a CSV…). You mark the key columns (the primary key comes already marked) and DBaser reads both tables (up to `dbaser.compareMaxRows`, 200,000, from each side), matches the rows by the key and shows **only the ones that differ** in VS Code's diff editor (rows only in A / only in B / with different fields). Values are compared by what they mean (`10.50` = `10.5`, `true` = `1`, `2024-05-01T10:20:30Z` = `2024-05-01 10:20:30`). Afterwards, **Script to make B match A** (or A match B) opens in a SQL editor bound to the target database with `DELETE`/`UPDATE` (only the columns that differ)/`INSERT` inside a transaction — **nothing is executed on its own**.

## Notebooks

**New Notebook** (the button on the connection's row, or right-click on it): a `.dbnb` file with SQL cells (or Mongo JavaScript / Redis commands, depending on the connection) and text cells (markdown). Each **connection is a "kernel"** in VS Code's list; the chosen one is saved in the file and picked again on open (by id, or by name if the file came from another machine). A cell with several commands shows **one output per command**, and each output is **the same grid as the results panel**: resize and reorder columns, sort, filter by column, search (Ctrl+F), value panel, selection totals, **Copy all** / copy as…, **Export…**, the **Limit** button and, when the query reads one table with its primary key, **editing and Save** (see [Editing a query result](#editing-a-query-result)). The output opens **right below the cell you just ran**, as tall as its rows (up to a ceiling), and a handle under it changes the height. **Ctrl+Enter** (and the cell's run button, **Shift+Enter**, *Run All*) all do the same thing: run the cell and show the grid under it, never in the bottom panel. A plain HTML table and a text copy (up to `dbaser.notebookRows` rows) stay in the output as alternatives for viewers without the grid (*Change presentation*). An error becomes an error output; executions go into the history. The file stores only the code (no outputs).

### Charts

**Create chart**, in the bar of a cell's result, draws the result as a chart. DBaser suggests a type and the columns; the panel beside the chart changes them, and the chart follows each change. The result then has tabs: **Table**, one for each chart and **+** to add another. **Edit chart** opens the panel again, and **Delete chart** is in it. When a cell runs several commands, the charts belong to the last result.

| Type | Columns | Options |
|---|---|---|
| **Bars** | X axis, Y axis (one or more), Legend | Stacked, Horizontal, Show values |
| **Line** | X axis, Y axis (one or more), Secondary Y axis (one or more), Legend | Show values |
| **Scatter** | X axis, Y axis, Legend, Size | |
| **KPI** | Value, Compare with (shows the difference in %) | Lower is better |
| **Donut** | Category, Value | |
| **Histogram** | Column | Number of bins |
| **Sankey** | Source, Target, Value (one row per flow) | |
| **Point map** | Latitude, Longitude, Size, Legend, Label | Street background |
| **Region map** | Region, State (for cities), Value | Kind of region, Same number of regions per color, Show values, Street background |
| **Pivot table** | Rows (one or more), Columns, Values (one or more) | Total of each row, Total of each column, Order of the rows, Load all the rows of the query; per value: Calculation and Highlight |

Every type also takes a title, and a prefix, a suffix and the number of decimals for the values (in a pivot table, each value has its own).

**Two scales in one line chart.** Put a column in **Secondary Y axis** when its values are much smaller or larger than the others, or in another unit, such as a rate in % next to revenue. Its line is read on the right side, with its own scale, prefix, suffix and decimals, and the legend marks it with *(right)*. Each column stays on one axis: choosing it for one takes it off the other. Where the two lines cross depends only on the scales, so it means nothing by itself.

**The query does the work.** The chart draws the rows as they came: sort, group and add up in the SQL (`GROUP BY`, `ORDER BY`). Nothing is added up for you, except in a **Pivot table**, the counts of a histogram and the *Others* slice of a donut with more than 8 categories. For one series per region, for example, return one row per month and region and choose the region as the **Legend**.

A note under the bar says when the chart does not show everything:

- More than 60 legend values: the chart draws the first 60, each with its own color.
- **Partial chart**: the query returned more rows than the **Limit**; raise it in the same bar.
- Rows left out because they repeat the same X and legend, or because the value is not a number.
- Dates or numbers out of order in a line: add an `ORDER BY`.
- A column the query no longer returns: the chart asks for another one.

Hover to see the values, click a legend entry to hide a series, and use **Ctrl+wheel** to zoom in on a chart with axes (the wheel alone scrolls the notebook). The handle under the chart changes its height; a Sankey starts as tall as it needs to show every name.

**Pivot table.** It groups the rows of the result: one line per value of **Rows**, one column per value of **Columns**, and the numbers of **Values** calculated where they meet. Leave **Columns** empty to get a summarized table. Each value has its own **Calculation** (sum, average, count, minimum or maximum), and the same column can be there twice, with its sum and its average for example. The totals are calculated from the rows of the query, so the total of an average is the average of the rows, not of the averages.

**Highlight**, in the settings of each value, colors its cells:

- **Color scale**: the larger the number, the stronger the color. The scale compares the cells of **the whole table**, of **the same row** or of **the same column**. With negative numbers it uses two colors, and zero has none. The totals stay out of the scale.
- **Rules**: greater than, less than, between two numbers, or the N largest or smallest values, each with its color. When a cell fits more than one, the first rule wins.

Click a header to sort by it. Numbers, dates and month names (`Jan`, `February`, `03/2026`) start in their own order, and other text keeps the order of the query when it has one; **Order of the rows** can put the largest or smallest total first. The header and the row labels stay in view while you scroll, and **Copy** takes the table to a spreadsheet, with plain numbers.

A pivot table only adds up a complete result, because a part of the rows would give wrong totals. When the query has more rows than the **Limit**, choose:

- **Load all**: fetches the remaining rows. The choice is saved in the chart, so that cell comes complete from then on, up to `dbaser.allRowsLimit`; the limit of the other queries does not change. A Python cell needs to run again, and DBaser asks first. In a dashboard, the choice lasts while the dashboard is open.
- **Show anyway**: adds up only the rows that were read, with a note saying so.

For very large tables, group in the SQL and let the pivot table arrange the result. That is also how to group dates by month: return the month as a column of the query.

**Maps.** The **Point map** puts one point per row at its latitude and longitude, in degrees (`-23.55`; a decimal comma also works). The **Region map** colors countries, Brazilian states or Brazilian cities by a value, and recognizes them by name or code:

- **Countries**: name in English, Portuguese or Spanish, or ISO code (`BR`, `BRA`, `076`).
- **Brazilian states**: abbreviation, name or IBGE code (`SP`, `São Paulo`, `35`).
- **Brazilian cities**: IBGE code with 7 or 6 digits, or name. Many names exist in more than one state: choose the **State** column too, or write `Bom Jesus - RS`.

Accents and capital letters make no difference. DBaser finds out which kind of region the column has; **Kind of region** sets it. When a few regions are worth far more than the rest, **Same number of regions per color** makes the differences among the others visible. Neighborhoods and postal codes have no outlines of their own: bring their latitude and longitude in the query and use the **Point map**. From a geometry column, that is `ST_Y(geom)` and `ST_X(geom)` in PostGIS.

The notes under the bar also say which names were not recognized, which rows had no valid position and when latitude and longitude look swapped. Drag to move the map; **+**, **−** and **Ctrl+wheel** zoom, and **⤢** shows everything again.

The outlines come with DBaser, so a map asks nothing of the internet. **Street background** is the exception, and it is off: the first time you check it, DBaser asks if it may download the images. The map server ([OpenStreetMap](https://www.openstreetmap.org/) by default) then sees the area you look at and your network address, never your data. The answer is kept in your user settings (`dbaser.map.streets`), so opening somebody else's notebook does not turn it on. `dbaser.map.tileServer` and `dbaser.map.tileAttribution` choose another server.

**Where charts are kept.** The configuration is saved in the `.dbnb` file, next to the cell's query, so it goes to version control with it. **Ctrl+Z** and **Ctrl+Y** in the chart panel undo and redo your changes, deleting a chart included. The data is not saved: after opening a notebook, run the cell to see its charts. A notebook with charts uses version 3 of the format, which older DBaser versions refuse to open; without charts, the file stays as it was.

### Notebooks as pipelines

Each code cell is a **node** with a **name** (`df_1`, `df_2`… on its first run; click the name in the cell's status bar to rename it). The cell's status bar also shows **where it runs** — click it to choose — and which nodes it **uses**:

- **A connection** — any saved connection, one per cell if you want: a PostgreSQL cell, a MySQL cell, a Databricks cell in the same notebook. Without a connection of its own, the cell uses the notebook's (the kernel).
- **Local** — a DuckDB that lives in the notebook. Every node's result is a **table there, under the node's name**, so a Local cell joins sources with plain SQL: `SELECT … FROM clientes c JOIN pedidos p ON …`. The last query of a Local cell becomes its node. **Local (pipeline)** is also a kernel: pick it to make Local the default of the cells.
- **Python** — change the cell's language to Python. The SQL nodes the code names arrive as variables (a pandas **DataFrame** when pandas is installed; otherwise a `dbaser.Table`). Imports, functions and variables live on between cells, like Jupyter; `print`, errors with traceback and rich values (`_repr_html_`, images) show in the output. The `dbaser` module has `table(name)`, `sql(query, connection=None)` (no connection = Local; with a connection name, runs there with the saved credentials, SSH tunnel included), `save(name, df)` and `connections()`.

**The node is a named object.** Each run notes the tables the cell **created or changed** — in Python, the variables holding a DataFrame, Series, `dbaser.Table` or list of dicts that the cell assigned or changed in place (`df["x"] = …`, `inplace=True`); in a Local cell, the tables and views of its `CREATE TABLE/VIEW` — and the node is the one **named like the node**. So `clientes = pd.read_csv(…)` is enough: nothing has to be displayed. When the name is automatic (`df_N`) and the cell created a single table, the node takes its name (`clientes`, and the cells that cited `df_N` follow); when the cell made several and none has the node's name, the status bar shows *N objects: choose the node* — click it for the list (rows × columns) and pick one, or rename. With no object of that name, the last expression, if it is a table, is the node (in Python it stays in a variable named like the node). Only one node per cell — split the cell to have two — but every object is reachable by name: a Local cell (or a write cell) that names a Python table gets a copy in the notebook's DuckDB right when it runs, and only then: just exploring copies nothing. A Python cell that only changes another cell's node does not take its name. `dbaser.sql()` in Python also takes along the Python tables its query names.

**The same name in more than one cell.** A Python cell can read a node and keep the result under the same name (`sales = sales.dropna()`). The graph links it to the cell it read from. It starts from that cell's result every time it runs, so running it again does not add the same rows twice. The cells after it use the changed version, and the cells before it (Local, write) keep using the original. If the changing cell has not run since the original was loaded again (or Python was restarted), the cells after it use the original and their output says so. Between Python cells the variable is one and the same, as in Jupyter: a Python cell above that only reads `sales` sees the changed version until the original node runs again.

The grid of a notebook output shows **10 rows per page** (`‹ 1–10 of 37 ›`; the size button offers 10/25/50/100 or no pages, and becomes the `dbaser.notebookPageSize` setting). Pages go over the rows already fetched (the Limit button still says how many); sorting, finding (it jumps to the page) and editing work over all of them.

To **export**, a Local cell: `COPY node TO 'output/result.parquet' (FORMAT parquet)` — a relative path is relative to the notebook's folder (missing folders are created), and `read_csv('data.csv')` reads relative to it too. To start from the **project folder** instead, write `${workspaceFolder}` at the start of the path: `COPY node TO '${workspaceFolder}/output/result.parquet'`, `read_csv('${workspaceFolder}/data/sales.csv')`, also inside `dbaser.sql()`. It is the folder open in VS Code that contains the notebook. In Python, the working folder is also the notebook's.

How results travel: a node on a connection that another cell uses brings **all rows** (up to `dbaser.pipeline.maxRows`, 1,000,000; a cut is flagged in the output); one that nobody uses brings only what the grid shows. If a cell needs a node that was not kept, a node that is **one read-only query** is read again on the spot (the output says *loaded from…*); anything else (Python, Local, a command that writes) has to be run first — *Run All* runs everything in order. Results live while the notebook tab is open and are not saved in the file; closing the last tab ends the notebook's Python and DuckDB.

**Which Python.** *Select Python Interpreter*, at the top of the notebook (or a click on *Python* in a cell's status bar), lists the project's virtual environments and the Pythons of the computer, with their version and whether they have pandas and pyarrow. **Browse…** points to another one. The choice is kept in the project's settings (`dbaser.python.path`); **Automatic** goes back to the one picked in the Python extension, or to `py`/`python` on the PATH (3.8+). Changing it with Python already running restarts it: run the cells with the imports again.

**While you type** in a Python cell, the autocomplete offers what the other cells left: modules (`pd.` after another cell ran `import pandas as pd`), variables, functions, objects' attributes and the nodes. What is inside a module or object shows up once the cell that creates it has run. The basedpyright extension reads each `.dbnb` cell as a separate file and would flag every name that comes from another cell, so its problems are off in these notebooks; errors show up when the cell runs. To turn them back on, set `basedpyright.analysis.ignore` to `[]`.

In a **Local** cell, the autocomplete offers the nodes and the tables that the Python cells left, with their columns and types, as soon as the cell that creates them has run. Offering them does not copy the data: it goes to the notebook's DuckDB only when a query uses the table.

With **pyarrow** too, tables travel as Parquet (faster, exact types). Stop (■) interrupts a running Python cell with `KeyboardInterrupt`; if it does not stop in 3 s (a native call), the process is restarted and its variables are lost. *Restart Notebook Python* (notebook toolbar) clears the variables; the nodes' results stay. A notebook that uses any of this is saved as version 2 of the format (older DBaser versions refuse to open it instead of losing the Python cells).

**Graph.** The **Pipeline** tab of the panel (it appears while a `.dbnb` is open; *Show Notebook Pipeline Graph* in the notebook toolbar opens it) has two views. **Graph** draws the open notebook: one node per code cell, an arrow from a node to each cell that uses its result (dashed when what is used is a Python variable), the stripe color says where it runs (connection, Local, Python, write), plus the rows, the state (not run, queued, running, error), the file or table the node writes, and **outdated** (dashed outline) when the cell was edited or something it uses ran again after it. Click goes to the cell; double-click (or Enter) runs it; the bar runs the selected cell **with upstream** (everything it depends on, in notebook order — Shift+Enter), **with downstream**, or everything. Uncheck **Standalone nodes** to hide the cells that use no other cell and that no other cell uses (DDL, one-off queries); **Run all** still runs them, and the choice is kept in `dbaser.pipeline.showStandaloneNodes`. Running several cells stops at the first one that fails, since what comes after would use missing or wrong data. Renaming a node also renames it in the cells that use it (Local SQL, Python names and strings, write cells), in one undo step.

**Objects.** The other view of the Pipeline tab lists the notebook's tables. *Local · DuckDB of the notebook*: every table there, with rows, columns and whose it is — a cell's node, `dbaser.save`, or **no cell** (warning icon: the cell was deleted or renamed, or SQL created it). A table without a cell still answers to its name, so a Local cell that names it reads old data; new node names skip the names of existing tables, and renaming a node to one of them is refused. *Python · variables*: the tables that live in the Python process, whose node or object each one is, and whether a copy is in DuckDB (opening one brings it there). *Written to connections*: the tables the write cells point to and the ones written in this session (`dbaser.write` included), with the columns read from the database when expanded. Each table can be **opened** (local ones in the data tab; written ones as a query in Results), **renamed** (a node's table renames the node, with its references; a written table is renamed in the database, in the same schema, and the write cells follow) and **deleted** (a node's result goes without asking — running the cell brings it back; `dbaser.save` and no-cell tables ask first; a written table is dropped in the database after a confirmation). *Delete Tables Without a Cell* (view toolbar) clears them all.

**Writing a node to a table.** *Add Cell to Write a Node to a Table* (notebook toolbar, or the cell's toolbar) adds a cell like:

```
from: enriched
table: public.sales_summary
mode: append        # append | overwrite | create
```

It writes into the **cell's connection** (status bar; with Local as the default it asks right away). `append` inserts, creating the table when it does not exist — with column types taken from the node: 64-bit integers, decimals with their precision, dates with time zone, booleans; `overwrite` deletes the existing rows first; `create` refuses an existing table. Columns are matched by name (any order or case); a node column the table does not have is an error rather than silently dropped. It all runs in **one transaction**: if anything fails — or you stop it — nothing stays written, and a table this write created is dropped. Works with PostgreSQL, MySQL, SQL Server, SQLite, DuckDB and Databricks (Databricks has no multi-statement transaction, and was not tested against a real workspace). In Python: `dbaser.write(df_or_node_name, "schema.table", connection="prod", mode="append")`. Rows go as batched `INSERT`s: fine up to hundreds of thousands of rows, slow for millions.

**Writing a node to a file.** In a write cell, `file:` instead of `table:` writes the node into a file — the format comes from the extension: `.csv`/`.tsv`, `.parquet`, `.xlsx`, `.json` (a list of objects) or `.jsonl` (one per line). The path starts from the project folder with `${workspaceFolder}/output/x.csv`, or from the notebook's folder with just `output/x.csv` (missing folders are created), and `Ctrl+Space` after `file:` lists the folders and files. The output tells the full path of the file that was written. No connection is involved. `mode:` is `overwrite` by default; `create` refuses an existing file; `append` adds the rows at the end of a CSV (its columns, matched by name, must exist in the file's header) and, in Parquet, Excel and JSON — which cannot be appended to — reads the file, joins the node by column name (new columns are added) and writes it again. Options: `delimiter:` and `header:` for CSV (`delimiter: tab` too), `sheet:` for Excel (the whole workbook is written: one sheet per file). The file is written to a temporary file next to it and swapped in at the end, so a failure never leaves half a file. The write button asks *File* or a connection; with File it opens a save dialog, and the new cell gets `${workspaceFolder}/…` when the file is inside the project (the full path when it is outside). In Python: `dbaser.write(df_or_node_name, file="output/x.parquet", mode="overwrite")`. A write cell whose connection is a **Files connection** also works: `table:` then names one of the files it lists (`table: clientes.parquet` or `table: clientes`). A **Files connection** can now list a file that does not exist yet, or is empty (*New file…* in the form): the tree shows it as *not created yet* (an unreadable file shows *could not be read*, with the reason, without taking the other files down), and when a write cell (or `dbaser.write`) writes it, the connection is read again and the file becomes one of its tables. In *Objects*, written files can be opened (a query in Results), renamed (same folder and extension; the write cells follow) and deleted.

## Dashboards

A dashboard (`.dbdash`) puts charts, tables and text from your notebooks on one screen, with filters at the top and automatic refresh. Each card points to a cell of a notebook, and the dashboard runs that cell's query by itself: the notebook does not need to be open. One dashboard can use several notebooks.

**Create one** with **Add Cell to a Dashboard…** (the button on each notebook cell, which asks which dashboard, or creates one) or with **DBaser: New Dashboard…** in the Command Palette.

### Arrange the cards

**Edit** turns on editing, and **Done** turns it off:

- **Add** brings charts, tables and markdown cells from a notebook.
- Drag a card by its title to move it, and by its edges or corner to resize it. The others make room.
- With the keyboard, select the title of a card: arrows move it, **Shift+arrows** resize it, **Delete** removes it.
- The `⋯` menu of a card renames it, changes it to another chart or to the table of the same cell, or removes it.
- **Change notebook path…** points the dashboard to a notebook that was [moved, renamed or copied](#the-file).

These changes are edits to the file: **Ctrl+Z** undoes them and **Ctrl+S** saves them. In a narrow window the cards go one below the other.

Outside editing, the `⋯` menu shows the data behind a chart, exports it, and opens the cell in its notebook.

### Refresh

**Refresh** runs the queries again. The list beside it does that by itself every 5, 10, 20, 30 or 60 seconds, or at another interval (at least 5 seconds). The next refresh only starts counting when the previous one ends, and a dashboard in a hidden tab does not query the database.

A cell used by several cards runs once per refresh. The cells it depends on in the [pipeline](#notebooks-as-pipelines) run too. The dashboard has its own sessions and its own Local DuckDB and Python, so it does not get in the way of your editors and notebooks. Each query brings up to `dbaser.maxRows` rows, and the card says when there were more.

When you edit a notebook, its texts and chart settings change on the dashboard right away. A changed query runs when the notebook is saved.

With `dbaser.dashboard.refreshOnOpen` turned off, a dashboard opens empty and waits for **Refresh**.

### Filters

In editing, **Add filter** creates a filter with a **name** and one of these types:

| Type | What appears at the top | In the query of each cell |
|---|---|---|
| **List of values** | A list with the options returned by a cell you choose, such as `SELECT DISTINCT product FROM sales` | `[[AND product IN ({{product}})]]` |
| **Text** | A text box | `[[AND name LIKE '%{{search}}%']]` |
| **Number** | A number box | `[[AND total >= {{minimum}}]]` |
| **Date** | A date box | `[[AND day >= {{since}}]]` |

In the cell's query, `{{name}}` is where the value goes, and the part between `[[` and `]]` is left out when nothing is chosen:

```sql
SELECT month, sum(total) AS total
FROM sales
WHERE total > 0
  [[AND product IN ({{product}})]]
GROUP BY month
ORDER BY month
```

- DBaser writes the value the way the database expects it, with quotes when needed. Do not put quotes around `{{name}}`, except to build a text, as in `'%{{search}}%'`.
- Choosing a value runs only the cells that use that filter, and the ones that depend on them.
- **Required**, in the settings of the filter, makes every query that uses it wait until a value is chosen, also when it is inside `[[ ]]`. Use it when the query without the filter would bring too much data. The filter gets a `*`, and the queries that do not use it run as usual.
- A `{{name}}` outside `[[ ]]` makes only that query wait, even if the filter is not required.
- A part with two filters stays only when both have a value. For a period, write one part for each date: `[[AND day >= {{since}}]] [[AND day <= {{until}}]]`.
- Keep the `WHERE` outside the parts, so that any combination of filters makes a valid query. If the query has no other condition, start with `WHERE 1 = 1`.
- For a list, you can show one column and filter by another, such as the name and the id. With one choice only, use `= {{product}}`.
- **Default value**, in the settings of the filter, is already chosen when the dashboard opens. With `Paid` as the default of a status filter, the first run already brings only the paid sales. The query still needs its part, such as `[[AND status IN ({{status}})]]`. Without a default, the filter opens empty.
- Whoever opens the dashboard can choose another value, or clear the filter to see everything. The **↩** button on the filter goes back to the default. These choices are not saved in the file: the next time the dashboard is opened, the default is back.
- **Use as default**, in editing, takes what is chosen now in all the filters and makes it their default at once.
- In the notebook nothing is chosen, so the cell runs without the `[[ ]]` parts. The status bar of the cell shows the filters it uses.
- Filters also work in MongoDB (`[[, product: { $in: [{{product}}] }]]`) and Redis cells. Python code does not read them, but it can use the result of a SQL cell that does.

### What a dashboard runs

A dashboard runs by itself, so it only runs what reads:

| Cell | On a dashboard |
|---|---|
| Queries that only read, and Local cells that create or change tables in the dashboard's own DuckDB | Run |
| Python, cells that read files or web addresses directly (`FROM 'x.csv'`), and queries that call a function that may write | Run after you allow them, once per cell. If the code changes, DBaser asks again |
| Commands that write to a database or to a file, and write cells | Never run |

When cells are waiting, a notice at the top says how many. **Allow all…** shows every one of them, with the reason, and allows them together. **Allow…** on a card shows only the cells that card needs.

What you allow is remembered on this computer only: a dashboard that came from someone else asks again.

To never be asked, choose **Always Allow** in the same dialog, or turn on `dbaser.dashboard.allowWithoutAsking`. It applies to every dashboard you open, including the ones that come from other people, and their Python would run as soon as they open: turn it on only if you trust all of them. It works only in your user settings, so a project cannot turn it on. Commands that write still never run.

### Export to HTML

**Export…**, at the top of the dashboard (or **DBaser: Export Dashboard to HTML…** in the Command Palette), saves the dashboard as it is on the screen in one HTML file. It opens in any browser, on a computer or a phone, without VS Code, a server or an internet connection.

- The layout and the colors are the ones of your VS Code theme: with a dark theme, the file is dark.
- Charts still respond to the mouse, legends turn series on and off, and maps zoom and move. In tables, pivot tables included, you can sort and copy; in the others you can also filter by column and search (**Ctrl+F**). The button at the top of a chart shows its data.
- There is no database behind the file. The filters appear with the values that were chosen, without changing them, and nothing refreshes: the top shows when the data was read. To send another choice, choose it and export again.
- If queries are running, the export waits for them. Cards without a result are listed and left out if you agree.
- Maps use the built-in outlines, without the street background, whose images come from the internet.

Whoever has the file sees the data in it, including rows that do not fit on the screen. It carries what the cards show: whole results for tables, and only the columns used for charts. Of a pivot table, those are the rows that were added up, not only the totals. Queries, connections, file names and the other options of the filters are not included.

### The file

The `.dbdash` file is readable JSON, made for version control. It has the cards, their positions, the filters and the interval, and no data and no queries. **Open Dashboard as Text**, in the `⋯` menu of the editor, shows the JSON.

The path to each notebook is relative to the dashboard's folder, so nothing changes when you move them together. If only one of them moves, the cards say which file was not found. **Locate the notebook…**, on the card, or **Change notebook path…**, in editing, asks for the file and updates every card and filter of that notebook at once.

The cells are found by their `id`, which is kept when a notebook is moved, renamed or copied. If the file you choose does not have some of them, DBaser lists what would stop working before changing anything.

A cell gets a fixed `id` in its notebook when it goes to a dashboard. That uses version 3 of the notebook format, which older DBaser versions refuse to open.

## ER diagram

The **ER Diagram** button (icon next to the name, or right-click) on the **schema** (PostgreSQL), on the **database** (MySQL; SQL Server: the whole database or one schema) and on the **connection** (SQLite; DuckDB also on the schemas). It opens in a tab:

- Each table shows its columns with type and the **PK** / **FK** marks; views appear dashed. Relations use "crow's foot" notation (many) / bar (one), with a circle when the foreign key accepts NULL; hover to see the constraint name. Composite keys and self-relations work.
- The layout is automatic: referenced tables to the left of those that reference them, ordered to cross as little as possible, relations that skip columns route around the tables in between, tables with no relations in a grid at the bottom.
- **Drag** a table (the relations follow; the position is saved per connection/schema) · dragging the background pans, the **mouse wheel** zooms · **click** on a table or relation highlights what is connected to it (Esc clears) · **Ctrl/Shift+click** adds or removes a table from the selection · **double-click** opens the table in the data tab.
- **Hovering** over a relation, or over a column that has a relation (foreign key or the referenced column), lights up the relation and the **columns at both ends** (a composite key lights up all of them) and fades the others; a balloon shows `pedido.cliente_id → cliente.id`.
- **Side panel** (**Details** button): selecting a table shows columns (type, null, auto, generated) with `→ table.column` / `← who uses it`, the incoming and outgoing relations (clickable) and the **indexes** (name, unique/primary, method, columns, definition), read from the server on the spot. With a relation selected it shows the columns and whether it is mandatory or optional; with several tables, the set. **Drag its left edge** to change its width (double-click: back to the default); DBaser remembers it for the next diagrams. Names that do not fit continue on the next line.
- **Neighborhood focus** (**Focus**, shortcut **F**, or the button in the side panel): redraws only the selection and the tables within up to **N levels** of relation (1 to 4, or all), following **parents and children**, **parents only** (what the table references, and what that references…) or **children only** (who references it…). With several tables selected, it adds up the neighborhoods. The bar shows "focus: …" and **Exit focus** goes back to the whole diagram; the focus layout is temporary (it does not overwrite the one you arranged). Mermaid, DDL and the images of what is on screen apply to the focus.
- **Mermaid** and **DDL** (buttons in the bar and in the panel): copy to the clipboard, **of the selected tables** (with no selection, of all of them — or only of the focus), the `erDiagram` diagram (cardinality, solid/dotted line) and the **full DDL read from the database**, and offer to open it in an editor (the DDL already bound to the connection).
  - **Full DDL**: defaults, identity/serial, generated columns, CHECK, UNIQUE, primary keys, **foreign keys with ON DELETE/ON UPDATE**, indexes (partial, DESC, INCLUDE) and, in PostgreSQL, comments and collation; views with their definition. PostgreSQL and SQL Server are assembled from the catalogs; MySQL uses `SHOW CREATE`; SQLite and DuckDB return the stored text (DuckDB with the sequences that the defaults use). Tables come out referenced-first (where the keys go inside the `CREATE`) or with the keys/indexes in commands at the end; in SQL Server the commands are separated by `GO`.
  - **Triggers**: the text of each one, in the **Triggers** section (a disabled trigger comes out with the corresponding `DISABLE TRIGGER`). In PostgreSQL, the **functions** they call come along, before the tables (those from extensions and the system are left out). DBaser runs this script because the command splitter now understands `BEGIN … END` bodies (see below).
  - **Partitions**: PostgreSQL (`PARTITION BY` on the parent, one `CREATE TABLE … PARTITION OF` per partition with the exact bound or `DEFAULT`, sub-partitions, the parent's indexes without `ONLY` so they are born on the partitions; up to 2000 partitions, with a warning if exceeded); MySQL (they already come inside `SHOW CREATE TABLE`); SQL Server (`CREATE PARTITION FUNCTION` and `SCHEME` before the tables and `ON schema(column)` on the table and indexes; filegroups become `[PRIMARY]`, with a warning). Traditional PostgreSQL inheritance (`INHERITS`) comes out with an ordering warning.
  - **Permissions** (the **Permissions** section, always the last, so it can be cut off): PostgreSQL — owner (`OWNER TO`), table and column `GRANT` (with `WITH GRANT OPTION`), row-level security (`ENABLE/FORCE ROW LEVEL SECURITY`) and `CREATE POLICY`; MySQL — table and column `GRANT`; SQL Server — object and column `GRANT`/`DENY`. **The script stops if the user/role does not exist at the destination**: create them beforehand or delete the section. SQLite and DuckDB have no permissions.
  - **Options**: `dbaser.ddl.triggers` and `dbaser.ddl.permissions` (default: on); when off, the section disappears and a notice remains with the number of triggers omitted.
  - **Not included**: standalone routines and types (only the functions called by triggers in PostgreSQL), events, storage/tablespace options. What could not be read from the database (busy connection, error) comes out as a structural skeleton, with the reason in a comment.
  - A test recreates the DDL read into a new schema **in all 5 databases** and checks the structure, indexes and **behavior** (auto id, defaults, generated column, CHECK, UNIQUE, ON DELETE CASCADE/SET NULL, view, the trigger firing and the disabled one staying disabled, each row landing in the right partition, the GRANTs, the row policy).
- **Group: by schema** (appears when the diagram mixes schemas, on by default): a dashed box with the name around each schema's tables, the most referenced first; relations between schemas that would pass behind a table detour through a lane above or below the diagram.
- **Find table** (Enter goes to the next one), **Columns: all / keys only**, **Views** toggles, **Rearrange** (discards the arranged positions), **Fit** to the window, **Refresh** (rereads the schema).
- The diagram **comes back** when the window is reloaded or VS Code is closed and opened again: it reads the schema again and keeps the positions you arranged. Data tabs come back too (the table, filter and sort; unsaved changes do not survive) and so does the connection form (as saved, not what had been typed). A diagram of a connection that was removed meanwhile comes back with a notice.
- **SVG** (vector, self-contained) and **PNG** (2× resolution) with fixed light-background colors, good for documentation.
- A relation that points to another schema shows the table over there as **external** (faded, with only the referenced columns). The schema is read **at once** (2 queries in PostgreSQL/MySQL/SQL Server). Above `dbaser.erdMaxTables` (300) the ones most connected by relations stay, with a warning.

## MCP server (AI agents)

DBaser can share the connections you choose with AI agents you already use, **Claude Code**, OpenAI's **Codex** and **GitHub Copilot** (VS Code's chat in agent mode), through the [Model Context Protocol](https://modelcontextprotocol.io). The server is **off by default**, and it only answers what the agent asks: DBaser has no chat of its own.

**Turning it on.** In the DBaser side bar, **MCP Server** view → *Turn On the MCP Server* (or **DBaser: MCP Server…** in the Command Palette). The first time it asks which connections to share; agents see only those. An item in the status bar (`MCP 2`) shows the state and how many connections are shared, and opens the same menu.

- **Copilot** finds the server by itself: it appears among the MCP servers of VS Code's chat, already with the token.
- **Claude Code**: **DBaser: Connect Claude Code to the MCP Server** runs `claude mcp add` in the user scope, so it works in every project and in the Claude Code extension. Start a new Claude Code session afterwards. If the `claude` command is not found, DBaser offers to copy the command to run it in a terminal.
- **Codex**: **DBaser: Connect Codex to the MCP Server** adds DBaser to `~/.codex/config.toml` (or to the folder in `CODEX_HOME`), the file that the Codex app, its editor extension and the terminal share. Only the DBaser part of the file changes. Restart Codex afterwards, or start a new session in the terminal. Codex may also ask for its own approval before it runs a query. If DBaser cannot change the file, it changes nothing and offers to copy the part for you to paste.

**What the agent can do.**

| Tool | What it does |
|---|---|
| `list_connections` | The shared connections, their type and the language `run_query` expects |
| `list_objects` | Databases, schemas, tables, views, columns, collections and keys, one level at a time |
| `describe_table` | Columns, primary key, foreign keys in both directions and, on request, the DDL |
| `run_query` | Runs SQL, Redis commands or MongoDB shell code; up to `dbaser.mcp.maxRows` rows per command (500) |
| `export_query` | Runs a query and saves the **whole result to a file** (CSV, TSV, JSON, JSONL, Excel, Parquet); the agent gets only the path, row count, columns and a short preview (3 rows, or none) |
| `explain` | Estimated plan of one SQL command (it is not executed; one that is not a read asks first, except in auto mode) |

**The MCP Server view**, below the connections in the DBaser side bar, has everything in one place:

- **Server**: whether it is on, its address, a new token and the log.
- **Agents**: connect Claude Code and Codex with a click; Copilot connects by itself.
- **Connections**: one checkbox for each. Check it and the agents can use that connection; uncheck it and they no longer see it.

A connection is shared only when you check it, one by one. Folders do not count: putting a connection in a folder, or moving it, never opens it to the agents. **DBaser: Choose MCP Connections** shows the same list with a search box.

| Connection | What agents can do |
|---|---|
| Unchecked | They do not see it (the default) |
| Checked: *asks first* | Reads run right away; anything else waits for you |
| Checked, with the lightning bolt: *auto mode* | Everything runs without asking, including commands that change or delete data |

**Auto mode** is for simple work on data that is not critical, such as a local or test database. Turn it on with the lightning bolt that appears on a checked connection when you point at it, and confirm; the shield in the same place turns it off. While any connection is in this mode, the status bar item also shows a lightning bolt. Unchecking a connection turns its auto mode off too.

- It removes only the question about queries. Saving a file outside the open folders still asks, reads still run in the database's read-only mode, and everything still goes to the log and the history.
- On DuckDB and Files connections it also lets the agent read and write files on your computer through SQL.
- The agent's own permissions are separate. Claude Code, for example, asks before using a tool until you allow it: `"permissions": { "allow": ["mcp__dbaser__run_query"] }` in `.claude/settings.json`.
- **Rules files** (`CLAUDE.md`, `.claude/rules/`, `AGENTS.md`, Copilot instructions) are where you tell the agent how to behave in this mode, and the server tells agents to follow them. For example, in `.claude/rules/database.md`:

  ```markdown
  # Databases (DBaser)
  - In "dev-shop" you may create, change and delete rows and tables without asking me.
  - Never run DROP DATABASE, TRUNCATE, or an UPDATE or DELETE without WHERE.
  - After writing, say which tables changed and how many rows.
  ```

  They are instructions to the agent, not a lock: DBaser does not read them, and an agent may fail to follow one. Access itself changes only in VS Code and stays on this computer, so neither an agent that edits files nor a cloned repository can turn auto mode on. Where a mistake would be costly, leave auto mode off, or use a database user with fewer permissions.

**Reads run, everything else asks you** (except in auto mode).

- A command runs right away only when DBaser recognizes it as a read. SQL: `SELECT`, `WITH`, `VALUES`, `SHOW`, `DESCRIBE` and `EXPLAIN` with no writes, no `EXPLAIN ANALYZE` and no functions with side effects (`nextval`, `set_config`, `pg_terminate_backend`, `dblink`, `GET_LOCK`…). Redis: read commands (`GET`, `HGETALL`, `SCAN`…). MongoDB: `find`, `findOne`, `aggregate`, `countDocuments`, `distinct` and the like, with arguments that are plain data (no JavaScript functions, no `$where`, `$function`, `$accumulator`, `$out` or `$merge`). DuckDB and file connections run inside VS Code, with access to your disk and network, so reading a file, a URL or another database directly (`read_csv('…')`, `FROM 'x.csv'`, `glob`, `getenv`, `postgres_scan`…) also asks; the agent queries the connection's tables and views by name.
- **Anything else waits for you**: a modal dialog in VS Code shows the whole command (a long script opens in an editor beside it) with **Run** and **Cancel**. If you cancel, nothing runs and the agent is told so. A script with any write in it asks once, for the whole script. If a script you approved leaves a transaction open (`BEGIN` without `COMMIT`), every command asks, reads included, until the transaction is committed or rolled back.
- In **PostgreSQL, MySQL/MariaDB and SQLite** every read also runs in the database's own read-only mode (a `BEGIN READ ONLY` transaction in PostgreSQL, `SET SESSION TRANSACTION READ ONLY` and `PRAGMA query_only` on the MCP session in the others), so a write that slipped past the check is refused by the database itself. SQL Server, DuckDB, Databricks, MongoDB and Redis rely on the check alone.

**Big results go to a file, not through the agent.** `run_query` returns at most `dbaser.mcp.maxRows` rows per command and, when it cuts, suggests `export_query`. That tool writes up to `dbaser.exportMaxRows` rows (1,000,000) straight to disk, so ten thousand rows cost the agent a few lines of context instead of the whole table. The format comes from the extension (`.csv`, `.tsv`, `.json`, `.jsonl`, `.xlsx`, `.parquet`; nothing else is accepted, so an agent cannot overwrite code or settings this way); Excel and Parquet keep the column types, and text stays text, so leading zeros of zip codes and IDs survive. A relative path starts at the first folder open in VS Code; **a path outside the open folders asks you** (dialog with the path); an existing file is replaced only when the agent passes `overwrite: true`. The file is written to a temporary name beside it and renamed at the end, so a failure never leaves half a file. The query follows the same rules as `run_query`. The answer shows the first 3 rows by default (up to 10); with `preview_rows: 0` no row values reach the agent at all, only the column names and types: ask for that when the table holds personal data.

**A session of its own.** The MCP uses a separate session of each connection, opened on first use: it never runs inside a transaction you left open in an editor, and your `SET`s and temporary tables do not affect it. DuckDB cannot open the same file twice, so there the MCP shares your session and waits for its turn.

**Security.** The server listens only on `127.0.0.1` (`dbaser.mcp.port`, 47317 by default), requires a token (created once and kept in VS Code's secret storage) and refuses requests whose `Host` is not `127.0.0.1` or `localhost`, so a web page cannot reach it through DNS rebinding. **DBaser: Generate a New MCP Token** replaces the token: connect Claude Code and Codex again afterwards (Copilot follows by itself). Connecting them saves the token in their own configuration files, as plain text. Every tool call is written to the **DBaser MCP** output channel (**DBaser: Show MCP Log**), and what the agent runs goes into the query history marked `MCP`.

**Several VS Code windows.** One window serves the port; the others show `MCP` with a warning icon and take over when that window closes. Approval dialogs appear in the window that serves.

## Known limitations

The complete list, by area. The short version is in the [README](../README.md#known-limitations).


- **PostgreSQL**: by default one connection = one database; to see them all, choose "All databases on the server" on the connection.
- **Data tab**: it does not edit Databricks (no tab yet); in **MongoDB** it is not transactional (the changes in a Save are checked beforehand, but if the server fails midway the earlier ones stay written; the notice says how many), it does not create new fields through the grid (use the editor) nor remove a field (NULL writes `null`), and the columns come from the page's documents (a field that only exists on other pages does not appear); in **Redis** it reads only the first 10,000 elements of each key and does not edit stream, JSON or TTL; it does not edit binary, computed or array columns; no cell-by-cell undo (Ctrl+Z) (use **Discard**); closing the tab discards pending changes without asking; the filter is the `WHERE` condition as text (no visual builder); the result of a query typed in the editor is editable only when it is a plain read of one table with its primary key (see [Editing a query result](#editing-a-query-result)), and its sorting only applies to the loaded rows (the data tab sorts on the server).
- **Autocomplete**: it does not know CTEs or subquery columns (`FROM (SELECT …) x`); with PostgreSQL on "all databases" it only completes inside a database opened through the tree (the root connection has no default schema); the catalog is valid for 5 min (DDL done outside DBaser only shows up later, or with **Refresh**). The documentation of the functions is a selection of the most used ones; in MySQL, SQL Server, SQLite and Databricks, the server's other functions are not listed. The examples are checked against each database, except Databricks. Python cells use the autocomplete of the Python extension.
- **EXPLAIN**: Mongo and Redis do not have it; in SQL Server and SQLite only the estimated plan.
- **SSH tunnel**: tested with an SSH server built by the test itself (`ssh2`) and **not with a real OpenSSH**; no `ProxyJump`/multiple hops, no `~/.ssh/config`; the key's passphrase only by field (it does not ask on the spot).
- **Compare data**: only tables/views from SQL databases and files (not Redis/Mongo/Databricks); both tables go into memory; dates with a time zone other than UTC are not normalized (they appear as different); the script does not handle dependencies between tables (FKs).
- **ER diagram**: the full DDL does not include standalone routines, events or storage options; the filegroup of SQL Server partitions becomes `PRIMARY`; a partitioned heap in SQL Server is not read; a GRANT to a user that does not exist at the destination makes the script stop; it reads one table at a time (in huge schemas it takes a few seconds) and is written for the **same engine** (it does not translate types between databases); in PostgreSQL a partitioned table comes out without the `PARTITION BY` clause; the side panel reads the indexes of one table at a time (there is no "see all the schema's indexes"); grouping by schema only exists when the scope mixes schemas; relations between schemas that detour go through a lane outside the diagram (with many relations this becomes a bundle of parallel lines); SQL databases only (Redis/Mongo/Databricks do not have it); relations coming from **other** schemas into the scope do not appear (only the ones leaving it); the automatic layout is not optimal in schemas with hundreds of relations (use **Columns: keys only**, drag and save the layout); relations are the ones **declared** in the database (real foreign keys — it does not guess from column names); the on-screen appearance with the VS Code theme (colors) has no automated test (the export has fixed colors).
- **Notebooks**: the file does not store outputs, so a chart only shows after its cell runs; charts draw the rows that were fetched (see the **Limit** button) and cannot be exported as an image yet. Editing an output saves to the database and repeats the command in that output; a cell run again replaces its outputs.
- **Dashboards**: they are read inside VS Code, with your own connections: there is no web page to share. A filter's options come from a cell, up to 10,000. Python code does not read the filters.
- **Editing query results**: only a plain SELECT of one table with its whole primary key (no joins, grouping, DISTINCT, window functions or CTEs); only the main database of SQLite/DuckDB (not attached ones or temporary tables); not MongoDB/Redis. If the query is repeated after a successful Save and fails, the changes are saved and the grid shows the error.
- **PostgreSQL behind a transaction pooler** (PgBouncer, Neon's `-pooler` host, Supabase's port 6543): DBaser leaves no setting of its own on the shared connection, but what you run yourself does stay there, for whoever uses it next. For a `SET` or a temporary table, use the direct connection.
- **MySQL**: edit rollback only applies to InnoDB tables (MyISAM ones write each command immediately).
- **SQL Server**: `decimal`/`numeric`/`money` arrive as a JS number (>~15 digits lose precision; `bigint` is exact, but in T-SQL the literal `9223372036854775807` is `numeric`). `datetime2` loses precision below milliseconds; `datetimeoffset` is shown in UTC.
- **MySQL**: scripts with the `DELIMITER` command are not understood; **triggers and routines with `BEGIN … END` work** (the splitter treats them as a single command, in MySQL, SQLite and SQL Server — in the query editor too). MariaDB should work (same protocol), but was not tested.
- **Redis**: binary (non-UTF-8) replies may arrive altered; the tree reads up to 10,000 keys per folder and only fetches type/TTL for up to 300 keys per folder; no Cluster/Sentinel.
- **MongoDB**: the shell covers the common operations (CRUD, aggregation, indexes, `runCommand`); it is not a full `mongosh` (no `sh.*`, `rs.*`, `print`, `load`). `mongodb+srv` not tested (the string is passed on to the driver).
- A batch with several result sets shows the last one.
- Excel: hidden and empty sheets are left out; the header is detected by DuckDB (first row).
- **Connection form**: the type icons are **initials in a circle**, not logos; discovery only reads `.env*` files (not `docker-compose.yml`, `appsettings.json`, `database.yml`…) and only from the open project; **Test** has a 30 s limit and opens a separate connection (it does not use the tree's); connection strings for types with no known URL format (Databricks, files) are not read, only copied (Databricks); the appearance with your VS Code theme has no automated test (the colors come from the theme variables; it was checked in a screenshot of the page only, with a dark test theme).
- SQLite: no read-only option in the form; foreign keys stay **on**.
- **MCP server**: what runs without asking is decided by reading the text of the command (plus the database's read-only mode in PostgreSQL, MySQL and SQLite), so a function with side effects that DBaser does not know, in SQL Server, DuckDB or Databricks, could run as a read; only Claude Code, Codex and Copilot are set up for you; ChatGPT in the browser or on the phone cannot reach it, because the server only answers on your computer; it only works while VS Code is open; the approval dialog cannot be answered from the agent's side, only in VS Code; each read result is cut at `dbaser.mcp.maxRows` rows and about 200,000 characters.
- Only the Windows x64 and Linux x64 (glibc) packages are built: DuckDB ships a native binary per platform, so macOS, ARM and Alpine (musl) packages must be built (and tested) on those systems. On Linux, the suites ran in a container with a virtual display, not in a desktop session.
