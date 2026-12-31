import { t } from './i18n';
import type { JsonValue, SqlDialect, TableColumn } from './types';
import { mssqlDialect, mysqlDialect, postgresDialect, sqliteDialect, duckdbDialect } from './dialects';

// ---------------------------------------------------------------------------------------------------------------------
// Dump de banco em SQL puro: a parte sem `vscode` nem driver. Aqui ficam as regras de CADA banco para ler os dados de um jeito que
// volta idêntico (o que se SELECIONA de cada coluna e como o valor vira literal), a paginação por chave primária e a montagem dos
// INSERTs. Quem conversa com o banco e escreve o arquivo é `dumper.ts`.
//
// A ideia central: o valor que o driver devolve (datas viram texto ISO em UTC, binário é cortado em 64 bytes...) não serve de backup.
// Então o próprio banco converte cada coluna para texto na LEITURA (`col::text`, `CAST(col AS CHAR)`, `quote(col)`...), e o texto
// volta como literal entre aspas, que o banco converte para o tipo da coluna sozinho. Números e texto comum saem como estão.
// ---------------------------------------------------------------------------------------------------------------------

/** Como o valor lido vira literal: `num` número puro, `str` texto entre aspas, `hex` binário do MySQL, `hexraw` já é `0x…`, `raw` já é literal (SQLite), `wkt` geometria do MySQL, `auto` pelo tipo (booleano, número, texto). */
export type CellMode = 'auto' | 'num' | 'str' | 'hex' | 'hexraw' | 'raw' | 'wkt';

export interface DumpColumn {
  name: string;
  type: string;
  /** O que vai no SELECT (a coluna ou uma conversão dela). */
  select: string;
  mode: CellMode;
  /** O banco não tem como ler esse tipo de volta: a coluna sai NULL e o motivo vai para o resumo. */
  warning?: string;
}

export interface DumpFlavor {
  kind: string;
  dialect: SqlDialect;
  /** Fim de comando: `;` (ou `GO` numa linha própria no SQL Server). */
  end: string;
  /** Comandos do começo do script (codificação, desligar a checagem de chaves estrangeiras...). */
  prelude: string[];
  /** Comandos do fim do script (desfazem o que o começo ligou/desligou). */
  epilogue: string[];
  /** Cria o esquema/banco antes das tabelas dele. `undefined`: não precisa (o esquema padrão já existe). */
  createSchema?(name: string): string | undefined;
  /** `DROP` de uma tabela ou view (para recriar). */
  drop(table: string, kind: 'table' | 'view'): string;
  /** `DROP` de um objeto de programação (tipo, sequência, função, procedimento, evento), ou `undefined` se não precisa (o CREATE já substitui). */
  dropObject?(group: string, path: string[]): string | undefined;
  /** A coluna não vai no INSERT (calculada pelo banco): `null`. */
  column(col: TableColumn): DumpColumn | null;
  /** Sem chave primária: coluna interna que ordena e pagina (SQLite: rowid). */
  fallbackKey?: string;
  /** Sem chave nem coluna interna: a ordem das páginas (PostgreSQL: ctid). */
  fallbackOrder?: string;
  /** SELECT de uma página: `list` já com as conversões, `where` e `orderBy` prontos (podem estar vazios). */
  page(args: { table: string; list: string; where: string; orderBy: string; limit: number; offset: number }): string;
  /** Texto entre `INSERT INTO t (cols)` e `VALUES` (PostgreSQL: OVERRIDING SYSTEM VALUE para escrever em identity). */
  insertMiddle?(columns: DumpColumn[], cols: TableColumn[]): string;
}

const bracket = (name: string) => mssqlDialect.quote(name);
const backtick = (name: string) => mysqlDialect.quote(name);
const dq = (name: string) => postgresDialect.quote(name);

const limitOffsetPage: DumpFlavor['page'] = ({ table, list, where, orderBy, limit, offset }) =>
  `SELECT ${list} FROM ${table}${where ? ` WHERE ${where}` : ''}${orderBy ? ` ORDER BY ${orderBy}` : ''} LIMIT ${limit}${offset > 0 ? ` OFFSET ${offset}` : ''}`;

// ---- PostgreSQL ------------------------------------------------------------------------------------------------------

const PG_NUMBER = /^(smallint|integer|bigint|int[248]?|oid|numeric|decimal|real|double precision|float[48]?)\b/;
const PG_TEXT = /^(character|char|varchar|text|citext|name|bpchar)\b/;

function postgresColumn(c: TableColumn): DumpColumn | null {
  if (c.generated) return null;
  const t = c.type.trim().toLowerCase();
  const q = dq(c.name);
  const base = { name: c.name, type: c.type };
  if (/\[\d*\]$/.test(t) || t.startsWith('_')) return { ...base, select: `${q}::text`, mode: 'str' };
  if (PG_NUMBER.test(t)) return { ...base, select: q, mode: 'num' };
  if (/^money\b/.test(t)) return { ...base, select: `${q}::numeric`, mode: 'num' };
  if (/^bool/.test(t)) return { ...base, select: q, mode: 'auto' };
  if (PG_TEXT.test(t)) return { ...base, select: q, mode: 'str' };
  if (/^bytea\b/.test(t)) return { ...base, select: `'\\x' || encode(${q}, 'hex')`, mode: 'str' };
  return { ...base, select: `${q}::text`, mode: 'str' }; // datas, uuid, json, enum, intervalo, geometria...: o texto que o banco devolve é o que ele aceita de volta
}

const postgres: DumpFlavor = {
  kind: 'postgres',
  dialect: postgresDialect,
  end: ';',
  prelude: ['SET statement_timeout = 0;', "SET client_encoding = 'UTF8';", 'SET standard_conforming_strings = on;', 'SET check_function_bodies = false;', 'SET client_min_messages = warning;'],
  epilogue: [],
  createSchema: (name) => (name === 'public' ? undefined : `CREATE SCHEMA IF NOT EXISTS ${dq(name)}`),
  drop: (table, kind) => `DROP ${kind === 'view' ? 'VIEW' : 'TABLE'} IF EXISTS ${table} CASCADE`,
  dropObject: (group, path) => (group === 'types' ? `DROP TYPE IF EXISTS ${postgresDialect.table(path)} CASCADE` : group === 'sequences' ? `DROP SEQUENCE IF EXISTS ${postgresDialect.table(path)}` : undefined), // funções e procedimentos saem como CREATE OR REPLACE
  column: postgresColumn,
  fallbackOrder: 'ctid',
  page: limitOffsetPage,
  insertMiddle: (_columns, cols) => (cols.some((c) => c.auto && !c.generated) ? ' OVERRIDING SYSTEM VALUE' : ''),
};

// ---- MySQL / MariaDB -------------------------------------------------------------------------------------------------

const MYSQL_GEOMETRY = /^(geometry|point|linestring|polygon|multipoint|multilinestring|multipolygon|geometrycollection)\b/;

function mysqlColumn(c: TableColumn): DumpColumn | null {
  if (c.generated) return null;
  const t = c.type.trim().toLowerCase();
  const q = backtick(c.name);
  const base = { name: c.name, type: c.type };
  if (/^(tinyint|smallint|mediumint|int|integer|bigint|float|double|real)\b/.test(t)) return { ...base, select: q, mode: 'num' };
  if (/^(decimal|numeric|dec|fixed)\b/.test(t)) return { ...base, select: `CAST(${q} AS CHAR)`, mode: 'num' };
  if (/^bit\b/.test(t)) return { ...base, select: `CAST(${q} AS UNSIGNED)`, mode: 'num' };
  if (/^(char|varchar|tinytext|text|mediumtext|longtext|enum|set)\b/.test(t)) return { ...base, select: q, mode: 'str' };
  if (/^(binary|varbinary|tinyblob|blob|mediumblob|longblob)\b/.test(t)) return { ...base, select: `HEX(${q})`, mode: 'hex' };
  if (MYSQL_GEOMETRY.test(t)) return { ...base, select: `ST_AsText(${q})`, mode: 'wkt' };
  return { ...base, select: `CAST(${q} AS CHAR)`, mode: 'str' }; // date, time, datetime, timestamp, year, json
}

const mysql: DumpFlavor = {
  kind: 'mysql',
  dialect: mysqlDialect,
  end: ';',
  prelude: [
    '/*!40101 SET NAMES utf8mb4 */;',
    '/*!40014 SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS=0 */;',
    '/*!40014 SET @OLD_UNIQUE_CHECKS=@@UNIQUE_CHECKS, UNIQUE_CHECKS=0 */;',
    "/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO,NO_ENGINE_SUBSTITUTION' */;",
  ],
  epilogue: ['/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;', '/*!40014 SET UNIQUE_CHECKS=@OLD_UNIQUE_CHECKS */;', '/*!40014 SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS */;'],
  createSchema: (name) => `CREATE DATABASE IF NOT EXISTS ${backtick(name)}`,
  drop: (table, kind) => `DROP ${kind === 'view' ? 'VIEW' : 'TABLE'} IF EXISTS ${table}`,
  dropObject: (group, path) => ({ functions: 'FUNCTION', procedures: 'PROCEDURE', events: 'EVENT' } as Record<string, string>)[group] ? `DROP ${({ functions: 'FUNCTION', procedures: 'PROCEDURE', events: 'EVENT' } as Record<string, string>)[group]} IF EXISTS ${mysqlDialect.table(path.slice(-2))}` : undefined,
  column: mysqlColumn,
  page: limitOffsetPage,
};

// ---- SQL Server ------------------------------------------------------------------------------------------------------

/** `t` is a local string inside `mssqlColumn`, so the translated text is built out here. */
const notExported = (type: string): string => t('type {0} is not exported (the column came out as NULL)', type);

function mssqlColumn(c: TableColumn): DumpColumn | null {
  if (c.generated) return null;
  const t = c.type.trim().toLowerCase();
  const q = bracket(c.name);
  const base = { name: c.name, type: c.type };
  if (/^(timestamp|rowversion)\b/.test(t)) return null; // o "timestamp" do SQL Server é um contador binário que o banco mesmo preenche
  if (/^(bigint|int|smallint|tinyint|bit|float|real)\b/.test(t)) return { ...base, select: q, mode: 'num' };
  if (/^(decimal|numeric)\b/.test(t)) return { ...base, select: `CAST(${q} AS varchar(80))`, mode: 'num' };
  if (/^(money|smallmoney)\b/.test(t)) return { ...base, select: `CONVERT(varchar(40), ${q}, 2)`, mode: 'num' };
  if (/^(char|varchar|nchar|nvarchar|text|ntext|sysname)\b/.test(t)) return { ...base, select: q, mode: 'str' };
  if (/^(datetime2|datetime|smalldatetime|date|time)\b/.test(t)) return { ...base, select: `CONVERT(varchar(40), ${q}, 126)`, mode: 'str' };
  if (/^datetimeoffset\b/.test(t)) return { ...base, select: `CAST(${q} AS varchar(40))`, mode: 'str' }; // 'aaaa-mm-dd hh:mm:ss.fff +hh:mm': guarda o deslocamento (o estilo 127 converte para UTC)
  if (/^uniqueidentifier\b/.test(t)) return { ...base, select: `CAST(${q} AS varchar(36))`, mode: 'str' };
  if (/^(binary|varbinary|image)\b/.test(t)) return { ...base, select: `CONVERT(varchar(max), ${q}, 1)`, mode: 'hexraw' };
  if (/^xml\b/.test(t)) return { ...base, select: `CAST(${q} AS nvarchar(max))`, mode: 'str' };
  if (/^hierarchyid\b/.test(t)) return { ...base, select: `${q}.ToString()`, mode: 'str' };
  return { ...base, select: 'NULL', mode: 'auto', warning: notExported(c.type) }; // geography, geometry, sql_variant...
}

const mssql: DumpFlavor = {
  kind: 'mssql',
  dialect: mssqlDialect,
  end: '\nGO',
  prelude: ['SET ANSI_NULLS ON\nGO', 'SET QUOTED_IDENTIFIER ON\nGO', 'SET NOCOUNT ON\nGO'],
  epilogue: [],
  createSchema: (name) => (name === 'dbo' ? undefined : `IF SCHEMA_ID(N'${name.replace(/'/g, "''")}') IS NULL EXEC(N'CREATE SCHEMA ${bracket(name).replace(/'/g, "''")}')`),
  drop: (table, kind) => `DROP ${kind === 'view' ? 'VIEW' : 'TABLE'} IF EXISTS ${table}`,
  dropObject: (group, path) => ({ functions: 'FUNCTION', procedures: 'PROCEDURE', sequences: 'SEQUENCE', types: 'TYPE' } as Record<string, string>)[group] ? `DROP ${({ functions: 'FUNCTION', procedures: 'PROCEDURE', sequences: 'SEQUENCE', types: 'TYPE' } as Record<string, string>)[group]} IF EXISTS ${mssqlDialect.table(path.slice(-2))}` : undefined,
  column: mssqlColumn,
  page: ({ table, list, where, orderBy, limit, offset }) =>
    `SELECT ${list} FROM ${table}${where ? ` WHERE ${where}` : ''} ORDER BY ${orderBy || '(SELECT NULL)'} OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`,
};

// ---- SQLite ----------------------------------------------------------------------------------------------------------

const sqlite: DumpFlavor = {
  kind: 'sqlite',
  dialect: sqliteDialect,
  end: ';',
  prelude: ['PRAGMA foreign_keys = OFF;', 'BEGIN TRANSACTION;'],
  epilogue: ['COMMIT;', 'PRAGMA foreign_keys = ON;'],
  drop: (table, kind) => `DROP ${kind === 'view' ? 'VIEW' : 'TABLE'} IF EXISTS ${table}`,
  // quote() devolve o literal SQL de qualquer valor (texto escapado, número, X'…' para binário, NULL): é o que o dump grava
  column: (c) => (c.generated ? null : { name: c.name, type: c.type, select: `quote(${dq(c.name)})`, mode: 'raw' }),
  fallbackKey: 'rowid',
  page: limitOffsetPage,
};

// ---- DuckDB ----------------------------------------------------------------------------------------------------------

function duckdbColumn(c: TableColumn): DumpColumn | null {
  if (c.generated) return null;
  const t = c.type.trim().toLowerCase();
  const q = dq(c.name);
  const base = { name: c.name, type: c.type };
  if (/^(bool|boolean)$/.test(t)) return { ...base, select: q, mode: 'auto' };
  if (/^(u?(tiny|small|big|huge)?int(eger)?\d*|float\d*|double|real)$/.test(t)) return { ...base, select: q, mode: 'num' };
  if (/^(decimal|numeric)\b/.test(t)) return { ...base, select: `CAST(${q} AS VARCHAR)`, mode: 'num' };
  if (/^(varchar|text|string|char|bpchar)\b/.test(t)) return { ...base, select: q, mode: 'str' };
  return { ...base, select: `CAST(${q} AS VARCHAR)`, mode: 'str' }; // datas, blob, uuid, listas, structs...: o banco converte o texto de volta
}

const duckdb: DumpFlavor = {
  kind: 'duckdb',
  dialect: duckdbDialect,
  end: ';',
  prelude: ['BEGIN TRANSACTION;'],
  epilogue: ['COMMIT;'],
  createSchema: (name) => (name === 'main' ? undefined : `CREATE SCHEMA IF NOT EXISTS ${dq(name)}`),
  drop: (table, kind) => `DROP ${kind === 'view' ? 'VIEW' : 'TABLE'} IF EXISTS ${table}`,
  column: duckdbColumn,
  page: limitOffsetPage,
};

const FLAVORS: Record<string, DumpFlavor> = { postgres, mysql, mssql, sqlite, duckdb };

/** As regras do dump de cada banco; `undefined` para os que não são SQL com aba de dados (Redis, Mongo, Databricks...). */
export const dumpFlavor = (kind: string): DumpFlavor | undefined => FLAVORS[kind];
export const dumpKinds = (): string[] => Object.keys(FLAVORS);

// ---------------------------------------------------------------------------------------------------------------------
// Valores → literais
// ---------------------------------------------------------------------------------------------------------------------

const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

/** O literal SQL de um valor lido com o `select` de `col`. */
export function cellLiteral(value: JsonValue | undefined, col: DumpColumn, flavor: DumpFlavor): string {
  if (value === null || value === undefined) return 'NULL';
  switch (col.mode) {
    case 'raw':
      return String(value);
    case 'hexraw':
      return value === '' ? '0x' : String(value); // binário vazio: o CONVERT devolve texto vazio
    case 'hex':
      return value === '' ? "''" : `0x${String(value)}`;
    case 'wkt':
      return `ST_GeomFromText(${flavor.dialect.literal(String(value), 'text')})`;
    case 'num': {
      if (typeof value === 'boolean') return value ? '1' : '0'; // bit do SQL Server
      if (typeof value === 'number') return Number.isFinite(value) ? String(value) : flavor.dialect.literal(String(value), 'text');
      const text = String(value);
      return NUMBER.test(text) ? text.replace(/^\+/, '') : flavor.dialect.literal(text, 'text'); // NaN, Infinity...: entre aspas
    }
    case 'str':
      return flavor.dialect.literal(typeof value === 'string' ? value : JSON.stringify(value), 'text');
    default:
      return flavor.dialect.literal(value, col.type);
  }
}

/** Um literal para comparar a coluna de chave com o valor lido (paginação por chave). */
export function keyLiteral(value: JsonValue, col: DumpColumn, flavor: DumpFlavor): string {
  return cellLiteral(value, col, flavor);
}

// ---------------------------------------------------------------------------------------------------------------------
// Plano de uma tabela, páginas e INSERTs
// ---------------------------------------------------------------------------------------------------------------------

export interface TablePlan {
  /** Nome da tabela como vai nos comandos do script (só esquema e tabela: o script restaura em qualquer banco). */
  table: string;
  /** Nome completo para LER a tabela (no SQL Server inclui o banco, que pode não ser o da sessão). */
  from: string;
  columns: DumpColumn[];
  /** As colunas da tabela que entram no INSERT (para o `insertMiddle`). */
  source: TableColumn[];
  /** Colunas de chave primária que ordenam a leitura (índices em `columns`); vazio: sem chave (usa `fallback`). */
  key: number[];
  /** Posição da coluna interna lida a mais (rowid), se for ela quem ordena. */
  extraKey?: number;
  warnings: string[];
}

export function planTable(flavor: DumpFlavor, path: string[], columns: TableColumn[], primaryKey: string[]): TablePlan {
  const dump: DumpColumn[] = [];
  const source: TableColumn[] = [];
  const warnings: string[] = [];
  for (const c of columns) {
    const plan = flavor.column(c);
    if (!plan) continue;
    dump.push(plan);
    source.push(c);
    if (plan.warning) warnings.push(`${path.slice(-2).join('.')}.${c.name}: ${plan.warning}`);
  }
  const key = primaryKey.map((name) => dump.findIndex((d) => d.name === name));
  const usable = key.length > 0 && key.every((i) => i >= 0);
  return { table: flavor.dialect.table(path.slice(-2)), from: flavor.dialect.table(path), columns: dump, source, key: usable ? key : [], ...(!usable && flavor.fallbackKey ? { extraKey: dump.length } : {}), warnings };
}

/** O SELECT da próxima página. `after`: os valores da chave da última linha da página anterior (ou nada, na primeira). */
export function pageQuery(flavor: DumpFlavor, plan: TablePlan, after: JsonValue[] | undefined, size: number, offset: number): string {
  const list = [...plan.columns.map((c) => c.select), ...(plan.extraKey !== undefined && flavor.fallbackKey ? [flavor.fallbackKey] : [])].join(', ');
  const q = flavor.dialect.quote;
  const keyCols = plan.key.map((i) => plan.columns[i]!);
  if (keyCols.length > 0) {
    const names = keyCols.map((c) => q(c.name));
    // (k1 > a) OR (k1 = a AND k2 > b) OR ...: percorre a chave em ordem sem OFFSET, então cada página custa o mesmo
    const where = after
      ? keyCols
          .map((_, i) => {
            const eq = keyCols.slice(0, i).map((c, j) => `${names[j]} = ${keyLiteral(after[j]!, c, flavor)}`);
            return `(${[...eq, `${names[i]} > ${keyLiteral(after[i]!, keyCols[i]!, flavor)}`].join(' AND ')})`;
          })
          .join(' OR ')
      : '';
    return flavor.page({ table: plan.from, list, where, orderBy: names.join(', '), limit: size, offset: 0 });
  }
  if (plan.extraKey !== undefined && flavor.fallbackKey) {
    const last = after?.[0];
    const where = last === undefined || last === null ? '' : `${flavor.fallbackKey} > ${String(last)}`;
    return flavor.page({ table: plan.from, list, where, orderBy: flavor.fallbackKey, limit: size, offset: 0 });
  }
  return flavor.page({ table: plan.from, list, where: '', orderBy: flavor.fallbackOrder ?? '', limit: size, offset });
}

/** Os valores da chave de uma linha lida (para a próxima página). */
export function keyOf(plan: TablePlan, row: JsonValue[]): JsonValue[] {
  if (plan.key.length > 0) return plan.key.map((i) => row[i]!);
  return plan.extraKey !== undefined ? [row[plan.extraKey]!] : [];
}

/**
 * Os INSERTs de uma página de linhas (a coluna extra de chave, se houver, é ignorada). Cada comando leva até `maxRows` linhas e passa
 * de `maxChars` caracteres só se uma linha sozinha já passa (texto enorme): os servidores têm limite de tamanho de comando.
 */
export function insertStatements(flavor: DumpFlavor, plan: TablePlan, rows: JsonValue[][], maxRows: number, maxChars: number): string[] {
  const cols = plan.columns.map((c) => flavor.dialect.quote(c.name)).join(', ');
  const middle = flavor.insertMiddle ? flavor.insertMiddle(plan.columns, plan.source) : '';
  const head = `INSERT INTO ${plan.table} (${cols})${middle} VALUES\n`;
  const out: string[] = [];
  let batch: string[] = [];
  let size = 0;
  const flush = () => {
    if (batch.length > 0) out.push(head + batch.join(',\n'));
    batch = [];
    size = 0;
  };
  for (const row of rows) {
    const values = `(${plan.columns.map((c, i) => cellLiteral(row[i], c, flavor)).join(', ')})`;
    if (batch.length > 0 && (batch.length >= maxRows || size + values.length > maxChars)) flush();
    batch.push(values);
    size += values.length + 2;
  }
  flush();
  return out;
}

/** Termina um comando com o fim do banco (`;` ou `GO`). */
export const terminate = (flavor: DumpFlavor, statement: string): string => `${statement.replace(/;\s*$/, '')}${flavor.end}`;
