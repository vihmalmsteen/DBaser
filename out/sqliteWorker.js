"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __esm = (fn, res, err) => function __init() {
  if (err) throw err[0];
  try {
    return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
  } catch (e) {
    throw err = [e], e;
  }
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/core/i18n.ts
function t(message, ...args) {
  return translator(message, args);
}
function tn(one, other, n, ...args) {
  return n === 1 ? translator(one, [n, ...args]) : translator(other, [n, ...args]);
}
function localeTag(locale = currentLocale) {
  const l = locale.toLowerCase();
  if (l === "en") return "en-US";
  const [lang, region] = l.split("-");
  return region ? `${lang}-${region.toUpperCase()}` : lang;
}
function num(n, options) {
  return n.toLocaleString(localeTag(), options);
}
function setTranslator(fn, language2, catalog = {}) {
  translator = fn;
  currentLocale = language2;
  webviewCatalog = catalog;
}
function catalogTranslator(catalog) {
  return (message, args) => format(Object.prototype.hasOwnProperty.call(catalog, message) ? catalog[message] : message, args);
}
var format, translator, currentLocale, webviewCatalog;
var init_i18n = __esm({
  "src/core/i18n.ts"() {
    "use strict";
    format = (message, args) => args.length === 0 ? message : message.replace(/\{(\d+)\}/g, (all, i) => Number(i) < args.length ? String(args[Number(i)]) : all);
    translator = format;
    currentLocale = "en";
    webviewCatalog = {};
  }
});

// src/core/sql.ts
function isDml(sql) {
  return DML.test(sql);
}
function affectedMessage(n) {
  return tn("{0} row affected.", "{0} rows affected.", n);
}
var DML;
var init_sql = __esm({
  "src/core/sql.ts"() {
    "use strict";
    init_i18n();
    DML = /^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*(?:insert|update|delete|replace|merge)\b/i;
  }
});

// src/core/values.ts
function toJsonValue(v) {
  if (v === null || v === void 0) return null;
  switch (typeof v) {
    case "string":
    case "boolean":
      return v;
    case "number":
      return Number.isFinite(v) ? v : String(v);
    // NaN/Infinity não existem em JSON
    case "bigint":
      return v <= MAX_SAFE && v >= -MAX_SAFE ? Number(v) : v.toString();
    case "object":
      break;
    default:
      return String(v);
  }
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (v instanceof Uint8Array) return bytesToHex(v);
  if (Array.isArray(v)) return v.map(toJsonValue);
  if (v instanceof Map) return Object.fromEntries([...v].map(([k, val]) => [String(k), toJsonValue(val)]));
  const obj = {};
  for (const [k, val] of Object.entries(v)) obj[k] = toJsonValue(val);
  return obj;
}
function bytesToHex(bytes, limit = 64) {
  const head = Buffer.from(bytes.subarray(0, limit)).toString("hex");
  return `0x${head}${bytes.length > limit ? `\u2026 (${bytes.length} bytes)` : ""}`;
}
var MAX_SAFE;
var init_values = __esm({
  "src/core/values.ts"() {
    "use strict";
    MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
  }
});

// src/core/browse.ts
function folder(group, path, count) {
  return {
    ref: { kind: "folder", path, meta: { group } },
    label: GROUPS[group].label,
    ...count > 0 ? { description: String(count) } : {},
    hasChildren: count > 0
  };
}
function groupOf(ref) {
  const g = ref.kind === "folder" ? ref.meta?.group : void 0;
  return g !== void 0 && g in GROUPS ? g : void 0;
}
function formatBytes(bytes) {
  if (bytes === null || bytes === void 0 || !Number.isFinite(bytes) || bytes < 0) return void 0;
  if (bytes < 1024) return `${Math.round(bytes)}B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let i = 0;
  while (i < units.length - 1 && Math.round(value) >= 1024) {
    value /= 1024;
    i++;
  }
  return `${value < 10 ? comma(value, 1) : String(Math.round(value))}${units[i]}`;
}
function formatRowCount(rows) {
  if (rows < 1e3) return String(Math.round(rows));
  if (rows < 1e6) {
    const k = Math.round(rows / 1e3);
    if (k < 1e3) return t("{0}k", k);
  }
  if (rows < 1e9) return t("{0}M", comma(rows / 1e6, 1));
  return t("{0}B", comma(rows / 1e9, 1));
}
function describeRelation({ rows, bytes, estimate, note }) {
  const parts = [
    note,
    rows !== void 0 && rows !== null && rows > 0 ? `${estimate ? "~" : ""}${rows === 1 ? t("{0} row", formatRowCount(rows)) : t("{0} rows", formatRowCount(rows))}` : void 0,
    bytes !== void 0 && bytes !== null && bytes > 0 ? formatBytes(bytes) : void 0
    // "0B" não diz nada
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : void 0;
}
var GROUPS, comma;
var init_browse = __esm({
  "src/core/browse.ts"() {
    "use strict";
    init_i18n();
    GROUPS = {
      schemas: { label: t("Schemas"), icon: "library" },
      // o item de um esquema usa `symbol-namespace`: a pasta tem outro ícone
      tables: { label: t("Tables"), icon: "table" },
      foreignTables: { label: t("Foreign tables"), icon: "link-external" },
      views: { label: t("Database views"), icon: "eye" },
      matviews: { label: t("Materialized views"), icon: "layers" },
      procedures: { label: t("Stored procedures"), icon: "symbol-method" },
      functions: { label: t("Functions"), icon: "symbol-function" },
      sequences: { label: t("Sequences"), icon: "list-ordered" },
      types: { label: t("Types"), icon: "symbol-class" },
      triggers: { label: t("Triggers"), icon: "zap" },
      events: { label: t("Events"), icon: "calendar" },
      servers: { label: t("Foreign servers"), icon: "server" },
      // SQLite (sem nível de esquema): sqlite_schema e as tabelas internas que o banco criou (sqlite_sequence, sqlite_stat1...)
      systemTables: { label: t("System tables"), icon: "gear" }
    };
    comma = (n, digits) => num(Number(n.toFixed(digits)), { maximumFractionDigits: digits, useGrouping: false });
  }
});

// src/drivers/sqliteBrowse.ts
function systemTables(db) {
  const internal = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name`).all().map((r) => String(r.name));
  return ["sqlite_schema", ...internal.filter((n) => n.toLowerCase() !== "sqlite_schema")];
}
function sizes(db) {
  try {
    const rows = db.prepare(
      `SELECT m.tbl_name AS t, SUM(s.bytes) AS bytes FROM (SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name) s
         JOIN sqlite_master m ON m.name = s.name WHERE m.type IN ('table', 'index') GROUP BY m.tbl_name`
    ).all();
    return new Map(rows.map((r) => [String(r.t), Number(r.bytes)]));
  } catch {
    return /* @__PURE__ */ new Map();
  }
}
function describeTrigger(sql, table) {
  const m = /\b(BEFORE|AFTER|INSTEAD\s+OF)\s+(INSERT|DELETE|UPDATE(?:\s+OF\s+[^]*?)?)\s+ON\b/i.exec(sql);
  if (!m) return t("on {0}", table);
  const when = m[1].replace(/\s+/g, " ").toLowerCase();
  const event = m[2].replace(/\s+OF\s+[^]*$/i, "").toLowerCase();
  return t("{0} {1} on {2}", when.replace(/^./, (c) => c.toUpperCase()), event, table);
}
function browse(db, parent, columns) {
  if (parent && (parent.kind === "table" || parent.kind === "view")) return columns(parent);
  if (!parent) {
    const count = (type) => Number(db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type = ? AND ${USER_OBJECTS}`).get(type)?.n ?? 0);
    return [
      folder("tables", [], count("table")),
      folder("views", [], count("view")),
      folder("triggers", [], count("trigger")),
      folder("systemTables", [], systemTables(db).length)
    ];
  }
  switch (groupOf(parent)) {
    case "tables": {
      const size = sizes(db);
      return db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND ${USER_OBJECTS} ORDER BY name COLLATE NOCASE`).all().map((r) => {
        const name = String(r.name);
        const description = describeRelation({ bytes: size.get(name) });
        return { ref: { kind: "table", path: [name] }, label: name, ...description ? { description } : {}, hasChildren: true };
      });
    }
    case "views":
      return db.prepare(`SELECT name FROM sqlite_master WHERE type = 'view' AND ${USER_OBJECTS} ORDER BY name COLLATE NOCASE`).all().map((r) => ({ ref: { kind: "view", path: [String(r.name)] }, label: String(r.name), hasChildren: true }));
    case "systemTables":
      return systemTables(db).map(
        (name) => ({ ref: { kind: "table", path: [name] }, label: name, description: t("system"), hasChildren: true })
      );
    case "triggers":
      return db.prepare(`SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' AND ${USER_OBJECTS} ORDER BY name COLLATE NOCASE`).all().map(
        (r) => ({
          ref: { kind: "trigger", path: [String(r.name)] },
          label: String(r.name),
          description: describeTrigger(String(r.sql ?? ""), String(r.tbl_name)),
          hasChildren: false
        })
      );
    default:
      return [];
  }
}
function definition(db, ref) {
  const type = ref.kind === "view" ? "view" : ref.kind === "trigger" ? "trigger" : ref.kind === "table" ? "table" : "";
  if (!type) throw new Error(t("This object type has no definition."));
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = ? AND name = ? COLLATE NOCASE").get(type, ref.path[0] ?? "");
  if (typeof row?.sql !== "string") throw new Error(t("Could not find the definition of {0}.", String(ref.path[0])));
  return `${row.sql.trim().replace(/;+$/, "")};
`;
}
var USER_OBJECTS;
var init_sqliteBrowse = __esm({
  "src/drivers/sqliteBrowse.ts"() {
    "use strict";
    init_browse();
    init_i18n();
    USER_OBJECTS = `name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`;
  }
});

// src/drivers/sqliteEngine.ts
var sqliteEngine_exports = {};
__export(sqliteEngine_exports, {
  SqliteEngine: () => SqliteEngine
});
var import_node_sqlite, SqliteEngine;
var init_sqliteEngine = __esm({
  "src/drivers/sqliteEngine.ts"() {
    "use strict";
    import_node_sqlite = require("node:sqlite");
    init_i18n();
    init_sql();
    init_values();
    init_sqliteBrowse();
    SqliteEngine = class {
      db;
      open(path, readOnly = false) {
        this.close();
        const db = new import_node_sqlite.DatabaseSync(path, { readOnly, timeout: 5e3 });
        try {
          db.prepare("SELECT count(*) FROM sqlite_master").get();
        } catch (e) {
          db.close();
          throw e;
        }
        this.db = db;
      }
      close() {
        this.db?.close();
        this.db = void 0;
      }
      conn() {
        if (!this.db) throw new Error(t("Connection closed."));
        return this.db;
      }
      children(parent) {
        const db = this.conn();
        const table = parent?.path[0];
        if (table === void 0) {
          const rows = db.prepare(
            `SELECT name, type FROM sqlite_master
           WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
           ORDER BY name COLLATE NOCASE`
          ).all();
          return rows.map((r) => ({
            ref: { kind: r.type === "view" ? "view" : "table", path: [String(r.name)] },
            label: String(r.name),
            hasChildren: true
          }));
        }
        const cols = db.prepare(`SELECT name, type, "notnull" AS nn, pk, hidden FROM pragma_table_xinfo(?) WHERE hidden <> 1 ORDER BY cid`).all(table);
        return cols.map((c) => ({
          ref: { kind: "column", path: [table, String(c.name)] },
          label: String(c.name),
          description: [String(c.type) || "ANY", Number(c.pk) > 0 ? "PK" : "", Number(c.nn) ? "NOT NULL" : ""].filter(Boolean).join(" \xB7 "),
          hasChildren: false
        }));
      }
      /** A árvore em detalhe (Tabelas, Visualizações, Triggers); as colunas seguem sendo as de `children`. */
      browse(parent) {
        return browse(this.conn(), parent, (ref) => this.children(ref));
      }
      definition(ref) {
        return definition(this.conn(), ref);
      }
      tableInfo(ref) {
        const db = this.conn();
        const table = ref.path[0];
        if (!table) throw new Error(t("Invalid table."));
        const system = /^sqlite_/i.test(table);
        const master = db.prepare(`SELECT type FROM sqlite_master WHERE name = ? COLLATE NOCASE AND type IN ('table', 'view')`).get(table) ?? (system && db.prepare("SELECT 1 AS ok FROM pragma_table_xinfo(?) LIMIT 1").get(table) ? { type: "table" } : void 0);
        if (!master) throw new Error(t("Table not found: {0}", table));
        const cols = db.prepare(`SELECT name, type, "notnull" AS nn, dflt_value AS dflt, pk, hidden FROM pragma_table_xinfo(?) WHERE hidden <> 1 ORDER BY cid`).all(table);
        const pkCols = cols.filter((c) => Number(c.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk));
        const rowidAlias = pkCols.length === 1 && /^integer$/i.test(String(pkCols[0].type));
        const primaryOf = (t2) => db.prepare("SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk").all(t2).map((r) => String(r.name));
        const group = (rows, side) => {
          const map = /* @__PURE__ */ new Map();
          for (const r of rows) {
            const owner = side === "out" ? String(r.ref_table) : String(r.owner);
            const key = `${owner}|${Number(r.id)}`;
            const g = map.get(key) ?? { name: `fk_${owner}_${Number(r.id)}`, table: owner, columns: [], refColumns: [] };
            g.columns.push(String(r.from_col));
            g.refColumns.push(r.to_col === null ? "" : String(r.to_col));
            map.set(key, g);
          }
          for (const g of map.values()) {
            if (g.refColumns.some((c) => c === "")) {
              const target = side === "out" ? g.table : table;
              const pk = primaryOf(target);
              g.refColumns = g.refColumns.map((c, i) => c || pk[i] || "");
            }
          }
          return [...map.values()];
        };
        const outRows = db.prepare('SELECT id, seq, "table" AS ref_table, "from" AS from_col, "to" AS to_col FROM pragma_foreign_key_list(?) ORDER BY id, seq').all(table);
        const inRows = db.prepare(
          `SELECT m.name AS owner, f.id AS id, f.seq AS seq, f."from" AS from_col, f."to" AS to_col
         FROM sqlite_master m, pragma_foreign_key_list(m.name) f
         WHERE m.type = 'table' AND f."table" = ? COLLATE NOCASE ORDER BY m.name, f.id, f.seq`
        ).all(table);
        const foreignKeys = group(outRows, "out").map((g) => ({ name: g.name, columns: g.columns, refPath: [g.table], refColumns: g.refColumns }));
        const incoming = group(inRows, "in").map((g) => ({ name: g.name, path: [g.table], columns: g.columns, refColumns: g.refColumns }));
        return {
          path: [table],
          columns: cols.map((c) => ({
            name: String(c.name),
            type: String(c.type) || "ANY",
            nullable: !Number(c.nn) && !(Number(c.pk) > 0 && rowidAlias),
            primaryKey: Number(c.pk) > 0,
            auto: c.dflt !== null || rowidAlias && Number(c.pk) > 0,
            generated: Number(c.hidden) >= 2
            // colunas geradas (virtual/armazenada)
          })),
          primaryKey: pkCols.map((c) => String(c.name)),
          foreignKeys,
          incoming,
          ...system ? { readOnlyReason: t("System objects are read-only here: change them through the query editor.") } : master.type === "view" ? { readOnlyReason: t("Views are not editable.") } : {}
        };
      }
      execute(sql, maxRows) {
        const db = this.conn();
        const started = performance.now();
        const stmt = db.prepare(sql);
        const meta = stmt.columns();
        if (meta.length === 0) {
          const before = this.totalChanges();
          stmt.run();
          const changed = this.totalChanges() - before;
          const durationMs = Math.round(performance.now() - started);
          const message = isDml(sql) || changed > 0 ? affectedMessage(changed) : t("Command executed.");
          return { columns: [], rows: [], rowCount: 0, truncated: false, durationMs, message, affected: changed };
        }
        stmt.setReturnArrays(true);
        stmt.setReadBigInts(true);
        const types = meta.map((m) => m.type || "");
        const rows = [];
        let truncated = false;
        for (const row of stmt.iterate()) {
          if (rows.length >= maxRows) {
            truncated = true;
            break;
          }
          row.forEach((v, i) => {
            if (!types[i] && v !== null) types[i] = typeof v === "bigint" ? "INTEGER" : typeof v === "number" ? "REAL" : v instanceof Uint8Array ? "BLOB" : "TEXT";
          });
          rows.push(row.map(toJsonValue));
        }
        return {
          columns: meta.map((m, i) => ({ name: m.name, type: types[i] ?? "" })),
          rows,
          rowCount: rows.length,
          truncated,
          durationMs: Math.round(performance.now() - started)
        };
      }
      totalChanges() {
        return Number(this.conn().prepare("SELECT total_changes() AS n").get()?.n ?? 0);
      }
    };
  }
});

// src/drivers/sqliteWorker.ts
var import_node_fs = require("node:fs");
var import_node_path = require("node:path");
init_i18n();
var language = process.env.DBASER_LANG;
if (language) {
  for (const name of [language, language.split("-")[0] === "pt" ? "pt-br" : ""]) {
    try {
      setTranslator(catalogTranslator(JSON.parse((0, import_node_fs.readFileSync)((0, import_node_path.join)(__dirname, "..", "l10n", `bundle.l10n.${name}.json`), "utf8"))), language);
      break;
    } catch {
    }
  }
}
var { SqliteEngine: SqliteEngine2 } = (init_sqliteEngine(), __toCommonJS(sqliteEngine_exports));
var engine = new SqliteEngine2();
var METHODS = /* @__PURE__ */ new Set(["open", "close", "children", "browse", "definition", "execute", "tableInfo"]);
process.on("message", (msg) => {
  try {
    if (!METHODS.has(msg.method)) throw new Error(t("Unknown method: {0}", msg.method));
    const fn = engine[msg.method];
    process.send?.({ id: msg.id, result: fn.apply(engine, msg.args) ?? null });
  } catch (e) {
    process.send?.({ id: msg.id, error: e instanceof Error ? e.message : String(e) });
  }
});
process.on("disconnect", () => process.exit(0));
//# sourceMappingURL=sqliteWorker.js.map
