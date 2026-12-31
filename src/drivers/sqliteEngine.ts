import { DatabaseSync } from 'node:sqlite';
import { t } from '../core/i18n';
import { affectedMessage, isDml } from '../core/sql';
import type { ForeignKey, IncomingKey, JsonValue, NodeRef, QueryResult, TableInfo, TreeNode } from '../core/types';
import { toJsonValue } from '../core/values';
import { createTableCheckValues, withAllowedValues } from '../core/allowedValues';
import { browse as browseTree, definition as definitionOf } from './sqliteBrowse';

/**
 * SQLite síncrono sobre `node:sqlite` (embutido no Node; sem módulo nativo).
 * Por ser síncrono, NÃO roda no host de extensões: `SqliteDriver` o executa num processo filho (ver sqliteWorker.ts).
 * Fica separado para ser testável direto, em processo.
 */
export class SqliteEngine {
  private db?: DatabaseSync;

  open(path: string, readOnly = false): void {
    this.close();
    const db = new DatabaseSync(path, { readOnly, timeout: 5000 });
    try {
      // O SQLite abre qualquer arquivo "de graça" e só reclama na primeira leitura: força agora para falhar cedo.
      db.prepare('SELECT count(*) FROM sqlite_master').get();
    } catch (e) {
      db.close();
      throw e;
    }
    this.db = db;
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
  }

  private conn(): DatabaseSync {
    if (!this.db) throw new Error(t('Connection closed.'));
    return this.db;
  }

  children(parent?: NodeRef): TreeNode[] {
    const db = this.conn();
    const table = parent?.path[0];
    if (table === undefined) {
      const rows = db
        .prepare(
          `SELECT name, type FROM sqlite_master
           WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
           ORDER BY name COLLATE NOCASE`,
        )
        .all();
      return rows.map((r) => ({
        ref: { kind: r.type === 'view' ? 'view' : 'table', path: [String(r.name)] },
        label: String(r.name),
        hasChildren: true,
      }));
    }
    const cols = db
      .prepare(`SELECT name, type, "notnull" AS nn, pk, hidden FROM pragma_table_xinfo(?) WHERE hidden <> 1 ORDER BY cid`)
      .all(table);
    return cols.map((c) => ({
      ref: { kind: 'column', path: [table, String(c.name)] },
      label: String(c.name),
      description: [String(c.type) || 'ANY', Number(c.pk) > 0 ? 'PK' : '', Number(c.nn) ? 'NOT NULL' : '']
        .filter(Boolean)
        .join(' · '),
      hasChildren: false,
    }));
  }

  /** A árvore em detalhe (Tabelas, Visualizações, Triggers); as colunas seguem sendo as de `children`. */
  browse(parent?: NodeRef): TreeNode[] {
    return browseTree(this.conn(), parent, (ref) => this.children(ref));
  }

  definition(ref: NodeRef): string {
    return definitionOf(this.conn(), ref);
  }

  tableInfo(ref: NodeRef): TableInfo {
    const db = this.conn();
    const table = ref.path[0];
    if (!table) throw new Error(t('Invalid table.'));
    // sqlite_schema (e o apelido sqlite_master) não aparece nele mesmo: as tabelas internas do SQLite valem se o pragma as conhece
    const system = /^sqlite_/i.test(table);
    const master =
      db.prepare(`SELECT type, sql FROM sqlite_master WHERE name = ? COLLATE NOCASE AND type IN ('table', 'view')`).get(table) ??
      (system && db.prepare('SELECT 1 AS ok FROM pragma_table_xinfo(?) LIMIT 1').get(table) ? { type: 'table' } : undefined);
    if (!master) throw new Error(t('Table not found: {0}', table));
    const cols = db
      .prepare(`SELECT name, type, "notnull" AS nn, dflt_value AS dflt, pk, hidden FROM pragma_table_xinfo(?) WHERE hidden <> 1 ORDER BY cid`)
      .all(table);
    const pkCols = cols.filter((c) => Number(c.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk));
    const rowidAlias = pkCols.length === 1 && /^integer$/i.test(String(pkCols[0]!.type)); // INTEGER PRIMARY KEY: o SQLite numera sozinho

    // Chave estrangeira sem coluna de destino ("REFERENCES outra") aponta para a chave primária da outra tabela.
    const primaryOf = (t: string): string[] =>
      db.prepare('SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk').all(t).map((r) => String(r.name));
    const group = (rows: Record<string, unknown>[], side: 'out' | 'in') => {
      const map = new Map<string, { name: string; table: string; columns: string[]; refColumns: string[] }>();
      for (const r of rows) {
        const owner = side === 'out' ? String(r.ref_table) : String(r.owner);
        const key = `${owner}|${Number(r.id)}`;
        const g = map.get(key) ?? { name: `fk_${owner}_${Number(r.id)}`, table: owner, columns: [], refColumns: [] };
        g.columns.push(String(r.from_col));
        g.refColumns.push(r.to_col === null ? '' : String(r.to_col));
        map.set(key, g);
      }
      for (const g of map.values()) {
        if (g.refColumns.some((c) => c === '')) {
          const target = side === 'out' ? g.table : table;
          const pk = primaryOf(target);
          g.refColumns = g.refColumns.map((c, i) => c || pk[i] || '');
        }
      }
      return [...map.values()];
    };
    const outRows = db
      .prepare('SELECT id, seq, "table" AS ref_table, "from" AS from_col, "to" AS to_col FROM pragma_foreign_key_list(?) ORDER BY id, seq')
      .all(table);
    const inRows = db
      .prepare(
        `SELECT m.name AS owner, f.id AS id, f.seq AS seq, f."from" AS from_col, f."to" AS to_col
         FROM sqlite_master m, pragma_foreign_key_list(m.name) f
         WHERE m.type = 'table' AND f."table" = ? COLLATE NOCASE ORDER BY m.name, f.id, f.seq`,
      )
      .all(table);
    const foreignKeys: ForeignKey[] = group(outRows, 'out').map((g) => ({ name: g.name, columns: g.columns, refPath: [g.table], refColumns: g.refColumns }));
    const incoming: IncomingKey[] = group(inRows, 'in').map((g) => ({ name: g.name, path: [g.table], columns: g.columns, refColumns: g.refColumns }));
    // O SQLite não tem ENUM: a lista vem dos CHECK (x IN (...)) do CREATE TABLE, que ele guarda como foi escrito
    const allowed = master.type === 'table' && typeof master.sql === 'string' ? createTableCheckValues(master.sql) : new Map<string, string[]>();
    return {
      path: [table],
      columns: withAllowedValues(cols.map((c) => ({
        name: String(c.name),
        type: String(c.type) || 'ANY',
        nullable: !Number(c.nn) && !(Number(c.pk) > 0 && rowidAlias),
        primaryKey: Number(c.pk) > 0,
        auto: c.dflt !== null || (rowidAlias && Number(c.pk) > 0),
        generated: Number(c.hidden) >= 2, // colunas geradas (virtual/armazenada)
      })), allowed),
      primaryKey: pkCols.map((c) => String(c.name)),
      foreignKeys,
      incoming,
      ...(system
        ? { readOnlyReason: t('System objects are read-only here: change them through the query editor.') }
        : master.type === 'view'
          ? { readOnlyReason: t('Views are not editable.') }
          : {}),
    };
  }

  execute(sql: string, maxRows: number): QueryResult {
    const db = this.conn();
    const started = performance.now();
    const stmt = db.prepare(sql);
    const meta = stmt.columns();

    if (meta.length === 0) {
      const before = this.totalChanges();
      stmt.run();
      const changed = this.totalChanges() - before;
      const durationMs = Math.round(performance.now() - started);
      const message = isDml(sql) || changed > 0 ? affectedMessage(changed) : t('Command executed.');
      return { columns: [], rows: [], rowCount: 0, truncated: false, durationMs, message, affected: changed };
    }

    // Linhas como arrays (objetos colapsariam colunas de mesmo nome: SELECT a.id, b.id) e inteiros como bigint (sem perda).
    stmt.setReturnArrays(true);
    stmt.setReadBigInts(true);
    const types = meta.map((m) => m.type || '');
    const rows: JsonValue[][] = [];
    let truncated = false;
    for (const row of stmt.iterate() as Iterable<unknown[]>) {
      if (rows.length >= maxRows) {
        truncated = true;
        break; // encerra o iterador: o statement é resetado sem ler o resto
      }
      row.forEach((v, i) => {
        // Expressões (a+1, count(*), literais) não têm tipo declarado: deduz do primeiro valor não nulo.
        if (!types[i] && v !== null) types[i] = typeof v === 'bigint' ? 'INTEGER' : typeof v === 'number' ? 'REAL' : v instanceof Uint8Array ? 'BLOB' : 'TEXT';
      });
      rows.push(row.map(toJsonValue));
    }
    return {
      columns: meta.map((m, i) => ({ name: m.name, type: types[i] ?? '' })),
      rows,
      rowCount: rows.length,
      truncated,
      durationMs: Math.round(performance.now() - started),
    };
  }

  private totalChanges(): number {
    return Number(this.conn().prepare('SELECT total_changes() AS n').get()?.n ?? 0);
  }
}
