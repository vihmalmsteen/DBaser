import { existsSync, statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import type { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import type {
  ConnectionConfig,
  Driver,
  DriverFactory,
  ExecuteOptions,
  IndexInfo,
  NodeRef,
  QueryResult,
  RoutineInfo,
  TableDdl,
  TableInfo,
  TreeNode,
} from '../core/types';
import type { ErdModel } from '../core/erd';
import { checksValues, enumTypeValues, withAllowedValues } from '../core/allowedValues';
import { t, tn } from '../core/i18n';
import { planText } from '../core/explain';
import { browse as duckBrowse, definition as duckDefinition, SYSTEM_SCHEMAS } from './duckdbBrowse';
import { erdFromTree } from './erdFromTree';
import { duckdbRoutines } from './routines';
import { duckdbDialect } from '../core/dialects';
import { listSheets } from '../core/xlsx';
import { quoteIdent, quoteLiteral } from '../core/values';
import { loadIntoDuck, type ExportData } from '../core/exportFile';
import { sqlReadOnly } from '../core/readOnly';

const DEFAULT_MAX_ROWS = 10_000;

// Módulo nativo: só é carregado na primeira conexão DuckDB/arquivos.
const duck = () => require('@duckdb/node-api') as typeof import('@duckdb/node-api');

/** Função de leitura do DuckDB para cada extensão de arquivo suportada. */
const FILE_READERS: Record<string, string> = {
  '.csv': 'read_csv',
  '.tsv': 'read_csv',
  '.txt': 'read_csv',
  '.parquet': 'read_parquet',
  '.pq': 'read_parquet',
  '.xlsx': 'read_xlsx',
  '.json': 'read_json',
  '.jsonl': 'read_json',
  '.ndjson': 'read_json',
};

export const FILE_EXTENSIONS = Object.keys(FILE_READERS).map((e) => e.slice(1));

export const DUCKDB_EXTENSIONS = ['duckdb', 'db', 'ddb'];

type Mode = 'database' | 'files';

/**
 * O que o DuckDB em memória de um notebook (o motor `local` do pipeline) faz além de um driver comum: guardar o resultado de cada nó
 * como tabela (vindo de outra conexão, em linhas; ou do Python, em Parquet) e entregar uma tabela em Parquet ao Python.
 */
export interface PipelineEngine {
  importRows(table: string, data: ExportData): Promise<void>;
  importParquet(table: string, file: string): Promise<void>;
  exportParquet(table: string, file: string): Promise<void>;
  dropTable(table: string): Promise<void>;
  /** Pasta onde `read_csv('x.csv')` e afins procuram caminhos relativos (a do notebook). */
  setBaseDir(dir: string): Promise<void>;
}

export const isPipelineEngine = (d: Driver): d is Driver & PipelineEngine => typeof (d as Partial<PipelineEngine>).importRows === 'function';

/**
 * Um mesmo driver para dois usos:
 *  - `database`: arquivo .duckdb (ou memória);
 *  - `files`: memória + uma view por arquivo CSV/Parquet/Excel/JSON, para consultar arquivos com SQL.
 */
class DuckDbDriver implements Driver, PipelineEngine {
  readonly kind: string;
  readonly dialect = duckdbDialect;
  /** E'...' aceita \' dentro do texto, como no PostgreSQL. */
  readonly splitOptions = { escapeStrings: true };
  private instance?: DuckDBInstance;
  private conn?: DuckDBConnection;
  /** Modo arquivos: os que ainda não existem (o pipeline de um notebook vai gravá-los); aparecem na árvore como "ainda não existe". */
  private missing: string[] = [];
  /** Modo arquivos: os que existem mas não puderam ser lidos (com o motivo); os outros continuam. */
  private broken: { file: string; error: string }[] = [];

  constructor(private readonly config: ConnectionConfig, private readonly mode: Mode) {
    this.kind = config.kind;
  }

  async connect(): Promise<void> {
    const path = this.mode === 'files' ? ':memory:' : String(this.config.options.path ?? ':memory:');
    const readOnly = this.mode === 'database' && this.config.options.readOnly === 'true';
    this.instance = await duck().DuckDBInstance.create(path, readOnly ? { access_mode: 'READ_ONLY' } : undefined);
    this.conn = await this.instance.connect();
    if (this.mode === 'files') await this.mountFiles(asList(this.config.options.files));
  }

  async serverVersion(): Promise<string | undefined> {
    const v = (await this.execute('SELECT version()', { maxRows: 1 })).rows[0]?.[0];
    return typeof v === 'string' ? v.replace(/^v/, '') : undefined;
  }

  async disconnect(): Promise<void> {
    this.conn?.closeSync();
    this.instance?.closeSync();
    this.conn = undefined;
    this.instance = undefined;
  }

  private connection(): DuckDBConnection {
    if (!this.conn) throw new Error(t('Connection closed.'));
    return this.conn;
  }

  /**
   * Uma view por arquivo (por planilha, no Excel com várias). Arquivo que não existe ou está vazio (0 bytes) é um que o pipeline de um
   * notebook ainda vai gravar: aparece na árvore como "ainda não existe". Arquivo ilegível aparece com o motivo e não derruba os outros;
   * só quando nenhum arquivo existente pôde ser lido a conexão falha (com o motivo do primeiro).
   */
  private async mountFiles(files: string[]): Promise<void> {
    const conn = this.connection();
    const used = new Set<string>();
    this.missing = [];
    this.broken = [];
    const present = files.filter((f) => existsSync(f) && statSync(f).size > 0);
    for (const f of files) if (!present.includes(f)) this.missing.push(f);
    if (present.some((f) => extname(f).toLowerCase() === '.xlsx')) {
      try {
        await conn.run('INSTALL excel');
        await conn.run('LOAD excel');
      } catch (e) {
        throw new Error(t('Could not load the DuckDB "excel" extension (the first time it needs internet): {0}', errMsg(e)));
      }
    }
    const mountOne = async (file: string): Promise<void> => {
      const ext = extname(file).toLowerCase();
      const reader = FILE_READERS[ext];
      if (!reader) throw new Error(t('Unsupported format: {0}', basename(file)));
      const stem = basename(file, extname(file));
      // Excel: uma view por planilha (arquivo.Planilha); com uma só, a view leva o nome do arquivo.
      if (ext === '.xlsx') {
        let sheets: string[] = [];
        try {
          sheets = listSheets(file);
        } catch {
          /* não deu para ler a lista: cai no comportamento padrão (primeira planilha) */
        }
        if (sheets.length > 1) {
          let mounted = 0;
          for (const sheet of sheets) {
            const name = uniqueName(viewName(`${stem}.${sheet}`), used);
            try {
              await conn.run(`CREATE VIEW ${quoteIdent(name)} AS SELECT * FROM read_xlsx(${quoteLiteral(file)}, sheet = ${quoteLiteral(sheet)})`);
              mounted++;
            } catch {
              used.delete(name.toLowerCase()); // planilha vazia ou ilegível: fica de fora, as outras continuam
            }
          }
          if (mounted === 0) throw new Error(t('Failed to open {0}: no sheet with data.', basename(file)));
          return;
        }
        if (sheets.length === 1) {
          const name = uniqueName(viewName(stem), used);
          try {
            await conn.run(`CREATE VIEW ${quoteIdent(name)} AS SELECT * FROM read_xlsx(${quoteLiteral(file)}, sheet = ${quoteLiteral(sheets[0]!)})`);
          } catch (e) {
            used.delete(name.toLowerCase());
            throw new Error(t('Failed to open {0}: {1}', basename(file), errMsg(e)));
          }
          return;
        }
      }
      const name = uniqueName(viewName(stem), used);
      try {
        await conn.run(`CREATE VIEW ${quoteIdent(name)} AS SELECT * FROM ${reader}(${quoteLiteral(file)})`);
      } catch (e) {
        used.delete(name.toLowerCase());
        throw new Error(t('Failed to open {0}: {1}', basename(file), errMsg(e)));
      }
    };
    for (const file of present) {
      try {
        await mountOne(file);
      } catch (e) {
        this.broken.push({ file, error: errMsg(e) });
      }
    }
    if (present.length > 0 && this.broken.length === present.length) throw new Error(this.broken[0]!.error);
  }


  private async rows(sql: string, params?: unknown[]): Promise<unknown[][]> {
    return (await this.connection().runAndReadAll(sql, params as never)).getRowsJson() as unknown[][];
  }

  /** Funções e procedimentos do banco, para o autocomplete e o Parameter Info (ver routines.ts). */
  routines(): Promise<RoutineInfo[]> {
    return duckdbRoutines((sql) => this.rows(sql));
  }

  /** A árvore em detalhe (ver duckdbBrowse.ts). Arquivos (CSV, Parquet...) não têm esquemas nem objetos: seguem a lista plana. */
  async browse(parent?: NodeRef): Promise<TreeNode[]> {
    if (this.mode === 'files' || parent?.kind === 'table' || parent?.kind === 'view') return this.children(parent);
    return duckBrowse((sql, params) => this.rows(sql, params), parent, () => this.children());
  }

  definition(ref: NodeRef): Promise<string> {
    return duckDefinition((sql, params) => this.rows(sql, params), ref);
  }

  async children(parent?: NodeRef): Promise<TreeNode[]> {
    const conn = this.connection();
    const path = parent?.path ?? [];

    // Modo arquivos: não há schemas; a raiz já são as "tabelas" (um arquivo cada).
    if (this.mode === 'files') {
      if (path.length === 0) {
        const waiting: TreeNode[] = this.missing.map((file) => ({
          ref: { kind: 'folder', path: [`\u0000${file}`] },
          label: basename(file),
          description: t('not created yet'),
          tooltip: t('{0} does not exist yet: it shows up here when it is created (a notebook pipeline that writes it refreshes this connection).', file),
          hasChildren: false,
        }));
        const unreadable: TreeNode[] = this.broken.map(({ file, error }) => ({
          ref: { kind: 'folder', path: [`\u0001${file}`] },
          label: basename(file),
          description: t('could not be read'),
          tooltip: error,
          hasChildren: false,
        }));
        return [...(await this.listTables('main')), ...waiting, ...unreadable];
      }
      return this.listColumns('main', path[0]!);
    }

    if (path.length === 0) {
      const r = await conn.runAndReadAll(
        `SELECT schema_name FROM information_schema.schemata
         WHERE catalog_name = current_database() AND schema_name NOT IN (${SYSTEM_SCHEMAS.map(quoteLiteral).join(', ')})
         ORDER BY schema_name`,
      );
      return r.getRowsJson().map(([name]) => ({
        ref: { kind: 'schema', path: [String(name)] },
        label: String(name),
        hasChildren: true,
      }));
    }
    if (path.length === 1) return this.listTables(path[0]!);
    return this.listColumns(path[0]!, path[1]!);
  }

  private async listTables(schema: string): Promise<TreeNode[]> {
    const r = await this.connection().runAndReadAll(
      `SELECT table_name, table_type FROM information_schema.tables
       WHERE table_catalog = current_database() AND table_schema = ? ORDER BY table_name`,
      [schema],
    );
    const files = this.mode === 'files';
    return r.getRowsJson().map(([name, type]) => {
      const n = String(name);
      const isView = String(type) === 'VIEW' && !files; // no modo arquivos tudo é "tabela"
      return {
        ref: { kind: isView ? 'view' : 'table', path: files ? [n] : [schema, n] },
        label: n,
        hasChildren: true,
      } satisfies TreeNode;
    });
  }

  /**
   * Colunas de uma tabela/view: nome, tipo, 'YES'/'NO' (anulável) e o valor padrão. As views do sistema (information_schema, pg_catalog) não
   * aparecem no information_schema.columns do banco atual: vêm do `duckdb_columns()` do catálogo `system`.
   */
  private async columnRows(schema: string, table: string): Promise<unknown[][]> {
    const sql = SYSTEM_SCHEMAS.includes(schema)
      ? `SELECT column_name, data_type, CASE WHEN is_nullable THEN 'YES' ELSE 'NO' END, column_default FROM duckdb_columns()
         WHERE database_name = 'system' AND schema_name = ? AND table_name = ? ORDER BY column_index`
      : `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
         WHERE table_catalog = current_database() AND table_schema = ? AND table_name = ? ORDER BY ordinal_position`;
    return (await this.connection().runAndReadAll(sql, [schema, table])).getRowsJson() as unknown[][];
  }

  private async listColumns(schema: string, table: string): Promise<TreeNode[]> {
    return (await this.columnRows(schema, table)).map(([name, type, nullable]) => ({
      ref: { kind: 'column', path: this.mode === 'files' ? [table, String(name)] : [schema, table, String(name)] },
      label: String(name),
      description: `${String(type)}${nullable === 'NO' ? ' · NOT NULL' : ''}`,
      hasChildren: false,
    }));
  }

  previewQuery(ref: NodeRef, limit: number): string {
    const target = ref.path.slice(0, this.mode === 'files' ? 1 : 2).map(quoteIdent).join('.');
    return `SELECT * FROM ${target} LIMIT ${limit}`;
  }

  /** DDL guardado pelo DuckDB (duckdb_tables/duckdb_views/duckdb_indexes), com as sequências que os defaults usam. */
  async ddl(ref: NodeRef): Promise<TableDdl> {
    if (this.mode === 'files') throw new Error(t('Files have no DDL: they are read through a view.'));
    const [schema, table] = ref.path;
    if (!schema || !table) throw new Error(t('Invalid table.'));
    const conn = this.connection();
    const view = ref.kind === 'view';
    const own = (
      await conn.runAndReadAll(
        view
          ? 'SELECT sql FROM duckdb_views() WHERE database_name = current_database() AND schema_name = ? AND view_name = ? AND NOT internal'
          : 'SELECT sql FROM duckdb_tables() WHERE database_name = current_database() AND schema_name = ? AND table_name = ?',
        [schema, table],
      )
    ).getRowsJson();
    const create = own[0]?.[0];
    if (typeof create !== 'string') throw new Error(t('Could not read the DDL of {0}.{1}', schema, table));
    const idx = (
      await conn.runAndReadAll('SELECT sql FROM duckdb_indexes() WHERE database_name = current_database() AND schema_name = ? AND table_name = ? ORDER BY index_name', [schema, table])
    ).getRowsJson();
    // sequências usadas em defaults (nextval('e.seq')): sem elas o CREATE TABLE não roda
    const before: string[] = [];
    for (const m of create.matchAll(/nextval\('([^']+)'\)/g)) {
      const [a = schema, b = m[1]!] = m[1]!.includes('.') ? m[1]!.split('.') : [schema, m[1]!];
      const s = (
        await conn.runAndReadAll('SELECT sql FROM duckdb_sequences() WHERE database_name = current_database() AND schema_name = ? AND sequence_name = ?', [a, b])
      ).getRowsJson();
      // o duckdb_sequences() devolve o CREATE SEQUENCE sem o esquema: qualifica (senão a sequência nasceria no esquema padrão)
      const text = typeof s[0]?.[0] === 'string' ? s[0][0].replace(/^CREATE SEQUENCE (?:IF NOT EXISTS )?([^\s.(]+)/, (_all, n: string) => `CREATE SEQUENCE ${quoteIdent(a)}.${n}`) : undefined;
      if (text && !before.includes(text)) before.push(text);
    }
    return { ...(before.length > 0 ? { before } : {}), create, after: idx.map((r) => String(r[0])).filter((s) => s !== 'null') };
  }

  async indexes(ref: NodeRef): Promise<IndexInfo[]> {
    const files = this.mode === 'files';
    if (files) return [];
    const [schema, table] = ref.path;
    if (!schema || !table) throw new Error(t('Invalid table.'));
    const conn = this.connection();
    const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
    const cons = (
      await conn.runAndReadAll(
        `SELECT constraint_type, constraint_column_names, constraint_name FROM duckdb_constraints()
         WHERE database_name = current_database() AND schema_name = ? AND table_name = ? AND constraint_type IN ('PRIMARY KEY', 'UNIQUE')`,
        [schema, table],
      )
    ).getRowsJson();
    const idx = (
      await conn.runAndReadAll(
        `SELECT index_name, is_unique, sql FROM duckdb_indexes() WHERE database_name = current_database() AND schema_name = ? AND table_name = ?`,
        [schema, table],
      )
    ).getRowsJson();
    const out: IndexInfo[] = cons.map(([type, cols, name], i) => ({
      name: String(name ?? `${table}_${String(type).toLowerCase().replace(' ', '_')}_${i}`),
      columns: list(cols),
      unique: true,
      primary: type === 'PRIMARY KEY',
      method: 'ART',
    }));
    for (const [name, unique, sql] of idx) out.push({ name: String(name), columns: [], unique: unique === true || unique === 'true', primary: false, method: 'ART', ...(sql ? { definition: String(sql) } : {}) });
    return out.sort((a, b) => Number(b.primary) - Number(a.primary) || a.name.localeCompare(b.name));
  }

  erd(ref: NodeRef | undefined, options: { maxTables?: number } = {}): Promise<ErdModel> {
    return erdFromTree(this, ref ? t('Schema {0}', ref.path[0]) : t('All schemas'), ref, options.maxTables);
  }

  async explain(statement: string, options: { analyze: boolean }): Promise<string> {
    return planText(await this.execute(`EXPLAIN ${options.analyze ? 'ANALYZE ' : ''}${statement}`, { maxRows: 5000 }));
  }

  async tableInfo(ref: NodeRef): Promise<TableInfo> {
    const files = this.mode === 'files';
    const schema = files ? 'main' : ref.path[0];
    const table = files ? ref.path[0] : ref.path[1];
    if (!schema || !table) throw new Error(t('Invalid table.'));
    const conn = this.connection();
    const cols = await this.columnRows(schema, table);
    if (cols.length === 0) throw new Error(t('Table not found: {0}', table));
    if (!files && SYSTEM_SCHEMAS.includes(schema)) {
      // view do sistema: só leitura, sem chaves
      return {
        path: [schema, table],
        columns: cols.map(([name, type, nullable]) => ({ name: String(name), type: String(type), nullable: nullable === 'YES', primaryKey: false, auto: false, generated: false })),
        primaryKey: [],
        foreignKeys: [],
        incoming: [],
        readOnlyReason: t('System objects are read-only here: change them through the query editor.'),
      };
    }
    const kind = (
      await conn.runAndReadAll('SELECT table_type FROM information_schema.tables WHERE table_catalog = current_database() AND table_schema = ? AND table_name = ?', [schema, table])
    ).getRowsJson();
    const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
    const where = (extra: string) => `database_name = current_database() AND ${extra}`;
    const cons = (
      await conn.runAndReadAll(
        `SELECT constraint_type, constraint_column_names, referenced_table, referenced_column_names, constraint_name, constraint_text
         FROM duckdb_constraints() WHERE ${where('schema_name = ? AND table_name = ?')}`,
        [schema, table],
      )
    ).getRowsJson();
    const inc = (
      await conn.runAndReadAll(
        `SELECT table_name, constraint_column_names, referenced_column_names, constraint_name
         FROM duckdb_constraints() WHERE ${where("schema_name = ? AND constraint_type = 'FOREIGN KEY' AND referenced_table = ?")}`,
        [schema, table],
      )
    ).getRowsJson();
    const pk = new Set(cons.filter((c) => c[0] === 'PRIMARY KEY').flatMap((c) => list(c[1])));
    const mk = (p: string) => (files ? [p] : [schema, p]);
    return {
      path: files ? [table] : [schema, table],
      // ENUM('a', 'b') vem no próprio tipo (inclusive o de CREATE TYPE ... AS ENUM); CHECK (x IN (...)) restringe mais
      columns: withAllowedValues(
        cols.map(([name, type, nullable, dflt]) => {
          const values = enumTypeValues(String(type));
          return {
            name: String(name), type: String(type), nullable: nullable === 'YES', primaryKey: pk.has(String(name)), auto: dflt !== null && dflt !== undefined, generated: false,
            ...(values ? { values } : {}),
          };
        }),
        checksValues(cons.filter((c) => c[0] === 'CHECK').map((c) => String(c[5]))),
      ),
      primaryKey: cols.map((c) => String(c[0])).filter((n) => pk.has(n)),
      foreignKeys: cons
        .filter((c) => c[0] === 'FOREIGN KEY')
        .map((c) => ({ name: String(c[4]), columns: list(c[1]), refPath: mk(String(c[2])), refColumns: list(c[3]) })),
      incoming: inc.map((c) => ({ name: String(c[3]), path: mk(String(c[0])), columns: list(c[1]), refColumns: list(c[2]) })),
      ...(files ? { readOnlyReason: t('Files are read-only.') } : String(kind[0]?.[0]) === 'VIEW' ? { readOnlyReason: t('Views are not editable.') } : {}),
    };
  }

  async execute(text: string, options: ExecuteOptions = {}): Promise<QueryResult> {
    const max = options.maxRows ?? DEFAULT_MAX_ROWS;
    const started = performance.now();
    // Lê max+1 linhas: a linha extra diz se havia mais (truncado) sem carregar o resultado inteiro.
    const reader = await this.connection().runAndReadUntil(text, max + 1);
    const durationMs = Math.round(performance.now() - started);
    // O DuckDB devolve uma coluna "Count" até para DDL; é o returnType que diz se há result set de verdade.
    if (reader.returnType === duck().ResultReturnType.CHANGED_ROWS) {
      const n = reader.rowsChanged;
      return { columns: [], rows: [], rowCount: 0, truncated: false, durationMs, message: tn('{0} row affected.', '{0} rows affected.', n), affected: Number(n) };
    }
    if (reader.returnType === duck().ResultReturnType.NOTHING) {
      return { columns: [], rows: [], rowCount: 0, truncated: false, durationMs, message: t('Command executed.') };
    }
    const columns = reader.columnNames().map((name, i) => ({ name, type: reader.columnType(i).toString() }));
    const all = reader.getRowsJson();
    const truncated = all.length > max;
    const rows = truncated ? all.slice(0, max) : all;
    return { columns, rows, rowCount: rows.length, truncated, durationMs };
  }

  async cancel(): Promise<void> {
    this.conn?.interrupt();
  }

  importRows(table: string, data: ExportData): Promise<void> {
    return loadIntoDuck(this.connection(), table, data);
  }

  async importParquet(table: string, file: string): Promise<void> {
    await this.connection().run(`CREATE OR REPLACE TABLE ${quoteIdent(table)} AS SELECT * FROM read_parquet(${quoteLiteral(file.replace(/\\/g, '/'))})`);
  }

  async exportParquet(table: string, file: string): Promise<void> {
    await this.connection().run(`COPY ${quoteIdent(table)} TO ${quoteLiteral(file.replace(/\\/g, '/'))} (FORMAT parquet)`);
  }

  async dropTable(table: string): Promise<void> {
    await this.connection().run(`DROP TABLE IF EXISTS ${quoteIdent(table)}`);
  }

  async setBaseDir(dir: string): Promise<void> {
    await this.connection().run(`SET file_search_path = ${quoteLiteral(dir.replace(/\\/g, '/'))}`);
  }
}

function asList(v: string | string[] | undefined): string[] {
  return v === undefined ? [] : Array.isArray(v) ? v : [v];
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** O nome da view de um arquivo (ou de `arquivo.Planilha`). */
export function viewName(base: string): string {
  return base.replace(/[^\p{L}\p{N}_]+/gu, '_').replace(/^_+|_+$/g, '') || 'arquivo';
}

function uniqueName(name: string, used: Set<string>): string {
  let candidate = name;
  for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${name}_${n}`;
  used.add(candidate.toLowerCase());
  return candidate;
}

export const duckdbFactory: DriverFactory = {
  kind: 'duckdb',
  isReadOnly: sqlReadOnly('duckdb'),
  singleSession: true,
  dataTab: true,
  erd: 'both',
  label: t('DuckDB (.duckdb file)'),
  icon: 'database',
  fields: [
    {
      key: 'path',
      label: t('DuckDB file (choose or create a .duckdb)'),
      type: 'file',
      required: true,
      allowNew: true,
      filters: { DuckDB: DUCKDB_EXTENSIONS },
    },
  ],
  create: (config) => new DuckDbDriver(config, 'database'),
};

export const filesFactory: DriverFactory = {
  kind: 'files',
  isReadOnly: sqlReadOnly('files'),
  singleSession: true,
  dataTab: true,
  label: t('Files (CSV, Parquet, Excel, JSON)'),
  icon: 'file-code',
  fields: [
    {
      key: 'files',
      label: t('Files to query'),
      type: 'files',
      required: true,
      allowNew: true,
      filters: { 'CSV, Parquet, Excel, JSON': FILE_EXTENSIONS },
    },
  ],
  create: (config) => new DuckDbDriver(config, 'files'),
};
