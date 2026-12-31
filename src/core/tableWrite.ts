import { duckdbDialect, mssqlDialect, mysqlDialect, postgresDialect, sqliteDialect } from './dialects';
import { t } from './i18n';
import { NODE_NAME } from './notebook';
import { tokenize } from './sqlContext';
import { typeFamily } from './table';
import { fileFormatOf, type FileFormat } from './fileWrite';
import type { Column, Driver, JsonValue, SqlDialect } from './types';

// ---------------------------------------------------------------------------------------------------------------------
// Gravação de um nó do pipeline numa tabela de uma conexão (a etapa de "carga"): a célula de gravação (texto `chave: valor`), o
// tipo de cada coluna no banco de destino, o CREATE TABLE e os INSERT em lotes, tudo numa transação. Só usa a interface `Driver`:
// roda igual na extensão e nos testes contra os bancos de verdade.
// ---------------------------------------------------------------------------------------------------------------------

export type WriteMode = 'append' | 'overwrite' | 'create';
export const WRITE_MODES: readonly WriteMode[] = ['append', 'overwrite', 'create'];
export const WRITE_KEYS = ['from', 'table', 'file', 'mode', 'delimiter', 'header', 'sheet'] as const;

export interface WriteSpec {
  /** O nó lido (linha `from:`), com a posição do valor no texto (renomear o nó troca ali). */
  from?: { value: string; start: number; end: number };
  /** A tabela de destino: as partes sem aspas (`esquema`, `tabela`), como foi escrita e onde está o valor no texto. */
  table?: { parts: string[]; text: string; start: number; end: number };
  /** Ou um arquivo (`file:`): o caminho como foi escrito (sem aspas), relativo à pasta do notebook ou `${workspaceFolder}/...`, e onde está no texto. */
  file?: { text: string; start: number; end: number; format: FileFormat };
  /** Padrão: `append` numa tabela, `overwrite` num arquivo. */
  mode: WriteMode;
  /** Opções do arquivo: separador e cabeçalho do CSV, planilha do Excel. */
  delimiter?: string;
  header?: boolean;
  sheet?: string;
  errors: string[];
}

const unquote = (v: string) => (/^(['"]).*\1$/.test(v) ? v.slice(1, -1) : v);

/** Onde começa um comentário `#` na linha (fora de aspas), ou o fim da linha. */
function commentStart(line: string): number {
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      if (c === quote) quote = undefined;
    } else if (c === '"' || c === '`' || c === "'") quote = c;
    else if (c === '[') quote = ']';
    else if (c === '#') return i;
  }
  return line.length;
}

/** `esquema.tabela`, `"Meu Esquema"."Tabela"`, `[dbo].[t]`, `` `db`.`t` ``: as partes sem aspas, ou `undefined` se não é um nome. */
export function parseTableName(text: string): string[] | undefined {
  const toks = tokenize(text, { brackets: true });
  const parts: string[] = [];
  for (let i = 0; i < toks.length; i++) {
    const tk = toks[i]!;
    if (i % 2 === 0) {
      if ((tk.kind !== 'word' && tk.kind !== 'quoted') || tk.open || tk.value === '') return undefined;
      parts.push(tk.value);
    } else if (tk.kind !== 'symbol' || tk.value !== '.') return undefined;
  }
  return parts.length >= 1 && parts.length <= 3 && toks.length % 2 === 1 ? parts : undefined;
}

/**
 * Lê a célula de gravação: uma chave por linha (`from: nó`, `table: esquema.tabela`, `mode: append`), `#` comenta. Nunca falha:
 * o que está errado vai em `errors`, com o motivo.
 */
export function parseWriteCell(text: string): WriteSpec {
  const spec: WriteSpec = { mode: 'append', errors: [] };
  let mode: WriteMode | undefined;
  const seen = new Set<string>();
  let offset = 0;
  for (const raw of text.split('\n')) {
    const lineStart = offset;
    offset += raw.length + 1;
    const line = raw.replace(/\r$/, '').slice(0, commentStart(raw.replace(/\r$/, '')));
    if (line.trim() === '') continue;
    const colon = line.indexOf(':');
    if (colon < 0) {
      spec.errors.push(t('Line "{0}": use key: value (from, table or file, mode).', line.trim()));
      continue;
    }
    const key = line.slice(0, colon).trim().toLowerCase();
    const rawValue = line.slice(colon + 1);
    const value = rawValue.trim();
    const valueStart = lineStart + colon + 1 + (rawValue.length - rawValue.trimStart().length);
    if (!(WRITE_KEYS as readonly string[]).includes(key)) {
      spec.errors.push(t('Unknown key "{0}" (use from, table or file, mode, and for files delimiter, header, sheet).', key));
      continue;
    }
    if (seen.has(key)) {
      spec.errors.push(t('The key "{0}" appears twice.', key));
      continue;
    }
    seen.add(key);
    if (key === 'from') {
      if (NODE_NAME.test(value)) spec.from = { value, start: valueStart, end: valueStart + value.length };
      else spec.errors.push(t('"from" must be the name of a node of this notebook: {0}', value || '?'));
    } else if (key === 'table') {
      const parts = parseTableName(value);
      if (parts) spec.table = { parts, text: value, start: valueStart, end: valueStart + value.length };
      else spec.errors.push(t('"table" must be a table name, like schema.table: {0}', value || '?'));
    } else if (key === 'file') {
      const path = unquote(value);
      const format = fileFormatOf(path);
      const inner = value.length - path.length > 0 ? 1 : 0;
      if (path && format) spec.file = { text: path, start: valueStart + inner, end: valueStart + inner + path.length, format };
      else spec.errors.push(t('"file" must be a .csv, .tsv, .parquet, .xlsx, .json or .jsonl file: {0}', value || '?'));
    } else if (key === 'delimiter') {
      const d = unquote(value);
      const delim = /^(tab|\\t)$/i.test(d) ? '\t' : d;
      if (delim.length === 1) spec.delimiter = delim;
      else spec.errors.push(t('"delimiter" must be one character (or tab): {0}', value || '?'));
    } else if (key === 'header') {
      const h = value.toLowerCase();
      if (['true', 'yes', 'sim'].includes(h)) spec.header = true;
      else if (['false', 'no', 'não', 'nao'].includes(h)) spec.header = false;
      else spec.errors.push(t('"header" must be true or false: {0}', value || '?'));
    } else if (key === 'sheet') {
      const sheet = unquote(value);
      if (sheet) spec.sheet = sheet;
      else spec.errors.push(t('"sheet" needs the sheet name.'));
    } else {
      const m = value.toLowerCase() as WriteMode;
      if (WRITE_MODES.includes(m)) mode = m;
      else spec.errors.push(t('"mode" must be append, overwrite or create: {0}', value || '?'));
    }
  }
  if (!seen.has('from')) spec.errors.push(t('Missing "from: <node>" (which result to write).'));
  if (seen.has('table') && seen.has('file')) spec.errors.push(t('Use "table:" (a table of the cell\'s connection) or "file:" (a file), not both.'));
  else if (!seen.has('table') && !seen.has('file')) spec.errors.push(t('Missing "table: <name>" or "file: <path>" (where to write).'));
  const format = spec.file?.format;
  if ((spec.delimiter !== undefined || spec.header !== undefined) && format !== undefined && format !== 'csv') spec.errors.push(t('"delimiter" and "header" only apply to CSV files.'));
  if ((spec.delimiter !== undefined || spec.header !== undefined || spec.sheet !== undefined) && seen.has('table') && !seen.has('file')) {
    spec.errors.push(t('"delimiter", "header" and "sheet" only apply to "file:".'));
  }
  if (spec.sheet !== undefined && format !== undefined && format !== 'xlsx') spec.errors.push(t('"sheet" only applies to Excel files (.xlsx).'));
  spec.mode = mode ?? (seen.has('file') ? 'overwrite' : 'append');
  return spec;
}

/** Como escrever no banco de destino: nomes, literais, transação e quantas linhas por INSERT. */
export interface WriteTarget {
  quote(name: string): string;
  literal(value: JsonValue, type: string): string;
  begin?: string;
  commit?: string;
  rollback?: string;
  /** Linhas por INSERT (SQL Server aceita até 1000 numa lista VALUES; SQLite, 500 numa consulta composta). */
  batch: number;
}

const fromDialect = (d: SqlDialect, batch: number): WriteTarget => ({ quote: d.quote, literal: d.literal, begin: d.begin, commit: d.commit, rollback: d.rollback, batch });

/** Databricks (Spark SQL): crases nos nomes; a barra invertida escapa nas strings; sem transação de vários comandos. */
const databricksTarget: WriteTarget = {
  quote: (name) => `\`${name.replace(/`/g, '``')}\``,
  literal: (value, type) => {
    if (value === null) return 'NULL';
    if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
    const family = typeFamily(type);
    if (family === 'int' && /^[+-]?\d+$/.test(text)) return text;
    if ((family === 'decimal' || family === 'float') && /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(text)) return text;
    return `'${text.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  },
  batch: 500,
};

export function writeTargetFor(kind: string): WriteTarget | undefined {
  switch (kind) {
    case 'postgres':
      return fromDialect(postgresDialect, 500);
    case 'mysql':
      return fromDialect(mysqlDialect, 500);
    case 'mssql':
      return fromDialect(mssqlDialect, 500);
    case 'sqlite':
      return fromDialect(sqliteDialect, 200);
    case 'duckdb':
      return fromDialect(duckdbDialect, 1000);
    case 'databricks':
      return databricksTarget;
    default:
      return undefined;
  }
}

type TypeKey = 'int' | 'big' | 'float' | 'decimal' | 'bool' | 'date' | 'time' | 'timestamp' | 'timestamptz' | 'text';
const TYPES: Record<string, Record<TypeKey, string>> = {
  postgres: { int: 'BIGINT', big: 'NUMERIC(38,0)', float: 'DOUBLE PRECISION', decimal: 'NUMERIC', bool: 'BOOLEAN', date: 'DATE', time: 'TIME', timestamp: 'TIMESTAMP', timestamptz: 'TIMESTAMPTZ', text: 'TEXT' },
  mysql: { int: 'BIGINT', big: 'DECIMAL(38,0)', float: 'DOUBLE', decimal: 'DECIMAL(38,10)', bool: 'BOOLEAN', date: 'DATE', time: 'TIME(6)', timestamp: 'DATETIME(6)', timestamptz: 'DATETIME(6)', text: 'LONGTEXT' },
  mssql: { int: 'BIGINT', big: 'DECIMAL(38,0)', float: 'FLOAT', decimal: 'DECIMAL(38,10)', bool: 'BIT', date: 'DATE', time: 'TIME', timestamp: 'DATETIME2', timestamptz: 'DATETIMEOFFSET', text: 'NVARCHAR(MAX)' },
  sqlite: { int: 'INTEGER', big: 'NUMERIC', float: 'REAL', decimal: 'NUMERIC', bool: 'INTEGER', date: 'TEXT', time: 'TEXT', timestamp: 'TEXT', timestamptz: 'TEXT', text: 'TEXT' },
  duckdb: { int: 'BIGINT', big: 'HUGEINT', float: 'DOUBLE', decimal: 'DECIMAL(38,10)', bool: 'BOOLEAN', date: 'DATE', time: 'TIME', timestamp: 'TIMESTAMP', timestamptz: 'TIMESTAMPTZ', text: 'VARCHAR' },
  databricks: { int: 'BIGINT', big: 'DECIMAL(38,0)', float: 'DOUBLE', decimal: 'DECIMAL(38,10)', bool: 'BOOLEAN', date: 'DATE', time: 'STRING', timestamp: 'TIMESTAMP', timestamptz: 'TIMESTAMP', text: 'STRING' },
};

function typeKey(type: string): TypeKey {
  const low = type.trim().toLowerCase();
  const family = typeFamily(low);
  if (family === 'int') return /hugeint|ubigint|uhugeint/.test(low) ? 'big' : 'int';
  if (family === 'float') return 'float';
  if (family === 'decimal') return 'decimal';
  if (family === 'bool') return 'bool';
  if (low === 'date') return 'date';
  if (/with time zone|timestamptz|datetimeoffset/.test(low)) return /^time(tz| with time zone)/.test(low) ? 'time' : 'timestamptz';
  if (/^(timestamp|datetime2?|smalldatetime)\b/.test(low)) return 'timestamp';
  if (/^time\b/.test(low)) return 'time';
  return 'text';
}

/** O tipo da coluna no banco de destino, a partir do tipo de origem (o do DuckDB do notebook). Decimal mantém precisão e escala. */
export function targetColumnType(kind: string, sourceType: string): string {
  const table = TYPES[kind] ?? TYPES.duckdb!;
  const key = typeKey(sourceType);
  if (key === 'decimal' && kind !== 'sqlite') {
    const m = /\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)/.exec(sourceType);
    if (m) {
      const p = Math.min(Number(m[1]), 38);
      return `${kind === 'postgres' ? 'NUMERIC' : 'DECIMAL'}(${p},${Math.min(Number(m[2] ?? 0), p)})`;
    }
  }
  return table[key];
}

export function createTableSql(kind: string, target: WriteTarget, table: string, columns: readonly Column[]): string {
  return `CREATE TABLE ${table} (\n${columns.map((c) => `  ${target.quote(c.name)} ${targetColumnType(kind, c.type)}`).join(',\n')}\n)`;
}

/** Data/hora com fuso: o DuckDB escreve `+00`; SQL Server e MySQL querem `+00:00`. */
const fixOffset = (value: JsonValue, type: string): JsonValue =>
  typeof value === 'string' && typeKey(type) === 'timestamptz' ? value.replace(/([+-]\d\d)$/, '$1:00') : value;

/** Os INSERT, `batch` linhas por vez. `columns`: os nomes no destino, na ordem; `pick[i]`: a coluna da linha que vai em `columns[i]`. */
export function* insertStatements(
  target: WriteTarget,
  table: string,
  columns: readonly string[],
  source: readonly Column[],
  pick: readonly number[],
  rows: readonly JsonValue[][],
): Generator<{ sql: string; rows: number }> {
  const head = `INSERT INTO ${table} (${columns.map(target.quote).join(', ')}) VALUES\n`;
  for (let i = 0; i < rows.length; i += target.batch) {
    const chunk = rows.slice(i, i + target.batch);
    const values = chunk.map((row) => `(${pick.map((k) => target.literal(fixOffset(row[k] ?? null, source[k]!.type), source[k]!.type)).join(', ')})`);
    yield { sql: head + values.join(',\n'), rows: chunk.length };
  }
}

/**
 * As colunas do nó que entram numa tabela que já existe (pelo nome, sem diferenciar maiúsculas). Coluna do nó que a tabela não tem é
 * erro (gravar sem ela perderia dado em silêncio); coluna da tabela que o nó não tem fica com o padrão do banco.
 */
export function matchColumns(source: readonly Column[], existing: readonly Column[]): { columns: string[]; pick: number[]; missing: string[] } {
  const byLower = new Map(existing.map((c) => [c.name.toLowerCase(), c.name]));
  const columns: string[] = [];
  const pick: number[] = [];
  const missing: string[] = [];
  source.forEach((c, i) => {
    const hit = byLower.get(c.name.toLowerCase());
    if (hit) {
      columns.push(hit);
      pick.push(i);
    } else missing.push(c.name);
  });
  return { columns, pick, missing };
}

export interface WriteRequest {
  table: string[];
  mode: WriteMode;
  data: { columns: Column[]; rows: JsonValue[][] };
}

export interface WriteOutcome {
  table: string;
  rows: number;
  action: 'created' | 'appended' | 'overwritten';
}

/**
 * Grava as linhas na tabela: cria se não existe (no modo `create`, existir é erro), apaga o que havia (`overwrite`) e insere em lotes,
 * numa transação; se algo falhar, desfaz — e a tabela que esta gravação criou é removida. `progress` recebe as linhas já gravadas.
 */
export async function writeTable(
  driver: Driver,
  kind: string,
  request: WriteRequest,
  hooks: { progress?(done: number, total: number): void; cancelled?(): boolean } = {},
): Promise<WriteOutcome> {
  const target = writeTargetFor(kind);
  if (!target) throw new Error(t('Writing to this connection type is not supported (PostgreSQL, MySQL, SQL Server, SQLite, DuckDB and Databricks are).'));
  const { columns, rows } = request.data;
  if (columns.length === 0) throw new Error(t('The node has no columns to write.'));
  const table = request.table.map(target.quote).join('.');
  let existing: Column[] | undefined;
  try {
    existing = (await driver.execute(`SELECT * FROM ${table} WHERE 1 = 0`, { maxRows: 1 })).columns;
  } catch {
    existing = undefined; // não existe (ou não dá para ler): o CREATE diz o motivo se for outro
  }
  if (existing && request.mode === 'create') throw new Error(t('Table {0} already exists (mode create). Use append or overwrite.', table));
  let insert = { columns: columns.map((c) => c.name), pick: columns.map((_, i) => i) };
  if (existing) {
    const matched = matchColumns(columns, existing);
    if (matched.missing.length > 0) throw new Error(t('Table {0} has no column {1}: add it to the table or leave it out of the node.', table, matched.missing.join(', ')));
    insert = matched;
  }
  // DDL antes da transação: no MySQL ele confirmaria a transação no meio
  const created = !existing;
  if (created) await driver.execute(createTableSql(kind, target, table, columns));
  let open = false;
  try {
    if (target.begin) {
      await driver.execute(target.begin);
      open = true;
    }
    if (existing && request.mode === 'overwrite') await driver.execute(`DELETE FROM ${table}`);
    let done = 0;
    hooks.progress?.(0, rows.length);
    for (const batch of insertStatements(target, table, insert.columns, columns, insert.pick, rows)) {
      if (hooks.cancelled?.()) throw new Error(t('Write canceled: nothing was saved.'));
      await driver.execute(batch.sql);
      done += batch.rows;
      hooks.progress?.(done, rows.length);
    }
    if (open) await driver.execute(target.commit!);
    open = false;
  } catch (e) {
    if (open) await driver.execute(target.rollback!).catch(() => undefined);
    if (created) await driver.execute(`DROP TABLE ${table}`).catch(() => undefined);
    throw e;
  }
  return { table, rows: rows.length, action: created ? 'created' : request.mode === 'overwrite' ? 'overwritten' : 'appended' };
}

/** O nome qualificado da tabela, com as aspas do banco. */
export function qualifiedTable(target: WriteTarget, parts: readonly string[]): string {
  return parts.map(target.quote).join('.');
}

export function dropTableSql(target: WriteTarget, parts: readonly string[]): string {
  return `DROP TABLE ${qualifiedTable(target, parts)}`;
}

/**
 * Renomeia a tabela sem mudar de esquema/banco. Cada banco tem o seu jeito: `sp_rename` no SQL Server (o nome novo vai sem esquema),
 * `RENAME TABLE` no MySQL (o nome novo qualificado com o mesmo banco), `ALTER TABLE ... RENAME TO` nos outros (PostgreSQL e SQLite
 * querem o nome novo sem esquema; Databricks e DuckDB aceitam o mesmo prefixo).
 */
export function renameTableSql(kind: string, target: WriteTarget, parts: readonly string[], newName: string): string {
  const from = qualifiedTable(target, parts);
  const prefix = parts.slice(0, -1);
  switch (kind) {
    case 'mssql':
      return `EXEC sp_rename ${target.literal(from, 'text')}, ${target.literal(newName, 'text')}`;
    case 'mysql':
      return `RENAME TABLE ${from} TO ${qualifiedTable(target, [...prefix, newName])}`;
    case 'databricks':
      return `ALTER TABLE ${from} RENAME TO ${qualifiedTable(target, [...prefix, newName])}`;
    default:
      return `ALTER TABLE ${from} RENAME TO ${target.quote(newName)}`;
  }
}

/** O texto de `table:` com o último nome trocado (o prefixo fica como a pessoa escreveu). */
export function renamedTableText(text: string, newName: string, quote: (name: string) => string = (n) => n): string {
  const toks = tokenize(text, { brackets: true });
  const last = toks[toks.length - 1];
  if (!last) return newName;
  const name = /^[A-Za-z_][A-Za-z0-9_]*$/.test(newName) ? newName : quote(newName);
  return text.slice(0, last.start) + name + text.slice(last.end);
}
