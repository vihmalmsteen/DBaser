import { writeFile } from 'node:fs/promises';
import { t } from './i18n';
import type { Column, JsonValue } from './types';
import { quoteLiteral } from './values';
import { typeFamily } from './table';

// ---------------------------------------------------------------------------------------------------------------------
// Exportação de resultados: CSV e JSON são escritos aqui; Parquet e Excel passam pelo DuckDB embutido (o mesmo que lê
// arquivos), com os tipos das colunas preservados quando dá (números como números, datas como datas).
// ---------------------------------------------------------------------------------------------------------------------

export type ExportFormat = 'csv' | 'json' | 'xlsx' | 'parquet';

export interface ExportData {
  columns: Column[];
  rows: JsonValue[][];
}

/** O que a tela do grid mostra: a ordem das colunas (índices) e as linhas, na ordem delas (ordenação e filtros das colunas). */
export interface GridView {
  order?: number[];
  perm?: number[] | null;
  /** Os filtros das colunas escondem linhas: `perm` traz só as que estão na tela, de um total de `of` carregadas. */
  of?: number;
}

/** Índices de 0 a n-1 sem repetir: todos eles ou, com `some`, só uma parte. */
const isPermutation = (a: unknown, n: number, some = false): a is number[] => {
  if (!Array.isArray(a) || (some ? a.length > n : a.length !== n)) return false;
  const seen = new Uint8Array(n);
  for (const i of a) {
    if (!Number.isInteger(i) || i < 0 || i >= n || seen[i]) return false;
    seen[i] = 1;
  }
  return true;
};

/**
 * Exporta do jeito que se vê: colunas na ordem arrastada, linhas na ordem escolhida e só as que passam nos filtros das colunas. Quem
 * manda a visão é a webview, então qualquer coisa que não seja uma permutação exata das colunas/linhas carregadas é ignorada (sai na
 * ordem original); uma parte das linhas só vale com o total batendo (`of`), senão a visão de outro resultado comeria linhas deste.
 */
export function applyView(data: ExportData, view: unknown): ExportData {
  const v = (view && typeof view === 'object' ? view : {}) as GridView;
  let { columns, rows } = data;
  if (isPermutation(v.perm, rows.length, v.of === rows.length)) rows = v.perm.map((i) => data.rows[i]!);
  if (isPermutation(v.order, columns.length) && !v.order.every((c, i) => c === i)) {
    const order = v.order;
    columns = order.map((i) => data.columns[i]!);
    rows = rows.map((r) => order.map((i) => r[i]!));
  }
  return { columns, rows };
}

export interface ExportOptions {
  /** CSV: separador de campos (`,` por padrão; `;` e tabulação também são comuns). */
  delimiter?: string;
  /** CSV: grava a marca BOM do UTF-8 (o Excel só reconhece acentos em CSV com ela). */
  bom?: boolean;
}

export const FORMAT_EXTENSION: Record<ExportFormat, string> = { csv: 'csv', json: 'json', xlsx: 'xlsx', parquet: 'parquet' };

/** Nomes de coluna únicos (consultas podem devolver duas colunas "id"): a repetida ganha _2, _3... */
export function uniqueNames(columns: Column[]): string[] {
  const used = new Set<string>();
  return columns.map((c) => {
    let name = c.name || t('column');
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${c.name || t('column')}_${n}`;
    used.add(name.toLowerCase());
    return name;
  });
}

export const cellText = (v: JsonValue): string => (v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

/** CSV conforme a RFC 4180: campos com separador, aspas ou quebra de linha vão entre aspas; NULL fica vazio. */
export function toCsv(data: ExportData, options: ExportOptions = {}): string {
  const sep = options.delimiter && options.delimiter.length > 0 ? options.delimiter : ',';
  const needsQuotes = new RegExp(`[${sep === '\t' ? '\\t' : sep.replace(/[\\\]^-]/g, '\\$&')}"\\r\\n]`);
  const field = (text: string) => (needsQuotes.test(text) ? `"${text.replace(/"/g, '""')}"` : text);
  const lines = [uniqueNames(data.columns).map(field).join(sep)];
  for (const row of data.rows) lines.push(row.map((v) => field(cellText(v))).join(sep));
  return (options.bom ? '﻿' : '') + lines.join('\r\n') + '\r\n';
}

/** JSON: lista de objetos. Inteiros de 64 bits e decimais continuam como texto (é assim que chegam, sem perda). */
export function toJson(data: ExportData): string {
  const names = uniqueNames(data.columns);
  const out = data.rows.map((row) => {
    const o: Record<string, JsonValue> = {};
    names.forEach((n, i) => {
      o[n] = row[i] ?? null;
    });
    return o;
  });
  return JSON.stringify(out, null, 2) + '\n';
}

/** Tipo de destino no DuckDB para uma coluna, ou `null` para deixar como texto. */
export function duckType(type: string): string | null {
  const t = type.trim().toLowerCase();
  switch (typeFamily(t)) {
    case 'int':
      return /unsigned|^u(tiny|small|big)?int/.test(t) && /big/.test(t) ? 'UBIGINT' : 'BIGINT';
    case 'float':
      return 'DOUBLE';
    case 'bool':
      return 'BOOLEAN';
    case 'decimal': {
      const m = /\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)/.exec(t);
      if (/^(small)?money/.test(t)) return 'DECIMAL(19,4)';
      if (!m) return 'DOUBLE';
      const p = Math.min(Number(m[1]), 38);
      return `DECIMAL(${p},${Math.min(Number(m[2] ?? 0), p)})`;
    }
    default:
      break;
  }
  if (/^date$/.test(t)) return 'DATE';
  if (/(with time zone|timestamptz|datetimeoffset)/.test(t)) return 'TIMESTAMPTZ';
  if (/^(timestamp|datetime2?|smalldatetime)\b/.test(t)) return 'TIMESTAMP';
  return null;
}

/**
 * Carrega linhas numa tabela do DuckDB (`CREATE OR REPLACE`): tudo entra como texto e cada coluna vai para o tipo do banco de
 * origem — só se TODOS os valores couberem nele; senão fica como texto. Serve à exportação e aos nós do pipeline do notebook.
 */
export async function loadIntoDuck(conn: import('@duckdb/node-api').DuckDBConnection, table: string, data: ExportData): Promise<void> {
  const names = uniqueNames(data.columns);
  const q = (n: string) => `"${n.replace(/"/g, '""')}"`;
  const stage = `__dbaser_stage_${Math.random().toString(36).slice(2, 10)}`;
  // tabela sem colunas (o DuckDB não aceita): uma coluna vazia para o nó existir
  if (names.length === 0) {
    await conn.run(`CREATE OR REPLACE TABLE ${q(table)}(empty VARCHAR)`);
    return;
  }
  await conn.run(`CREATE TEMP TABLE ${stage}(${names.map((_, i) => `c${i} VARCHAR`).join(', ')})`);
  try {
    if (data.rows.length > 0) {
      const appender = await conn.createAppender(stage, 'main', 'temp');
      for (const row of data.rows) {
        for (let i = 0; i < names.length; i++) {
          const v = row[i] ?? null;
          if (v === null) appender.appendNull();
          else appender.appendVarchar(cellText(v));
        }
        appender.endRow();
      }
      appender.closeSync();
    }
    const select: string[] = [];
    for (const [i, name] of names.entries()) {
      const target = duckType(data.columns[i]!.type);
      let usable = target !== null;
      if (target) {
        const bad = await conn.runAndReadAll(`SELECT count(*) FROM ${stage} WHERE c${i} IS NOT NULL AND TRY_CAST(c${i} AS ${target}) IS NULL`);
        usable = Number(bad.getRowsJson()[0]![0]) === 0;
      }
      select.push(usable ? `CAST(c${i} AS ${target}) AS ${q(name)}` : `c${i} AS ${q(name)}`);
    }
    await conn.run(`CREATE OR REPLACE TABLE ${q(table)} AS SELECT ${select.join(', ')} FROM ${stage}`);
  } finally {
    await conn.run(`DROP TABLE IF EXISTS ${stage}`);
  }
}

/** Parquet e Excel: carrega as linhas num DuckDB em memória e o COPY escreve o arquivo. */
async function writeWithDuck(data: ExportData, format: 'xlsx' | 'parquet', path: string): Promise<void> {
  const duck = require('@duckdb/node-api') as typeof import('@duckdb/node-api');
  const instance = await duck.DuckDBInstance.create(':memory:');
  const conn = await instance.connect();
  try {
    await loadIntoDuck(conn, 't', data);
    const file = quoteLiteral(path.replace(/\\/g, '/'));
    if (format === 'xlsx') {
      try {
        await conn.run('INSTALL excel');
        await conn.run('LOAD excel');
      } catch (e) {
        throw new Error(t('Could not load the DuckDB "excel" extension (the first time needs internet): {0}', e instanceof Error ? e.message : e));
      }
      await conn.run(`COPY t TO ${file} (FORMAT xlsx, HEADER true)`);
    } else {
      await conn.run(`COPY t TO ${file} (FORMAT parquet)`);
    }
  } finally {
    conn.closeSync();
    instance.closeSync();
  }
}

export async function writeExport(data: ExportData, format: ExportFormat, path: string, options: ExportOptions = {}): Promise<void> {
  if (format === 'csv') await writeFile(path, toCsv(data, options), 'utf8');
  else if (format === 'json') await writeFile(path, toJson(data), 'utf8');
  else await writeWithDuck(data, format, path);
}
