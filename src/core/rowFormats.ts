import { writeFile } from 'node:fs/promises';
import { t } from './i18n';
import type { JsonValue, SqlDialect } from './types';
import { cellText, toCsv, toJson, uniqueNames, type ExportData } from './exportFile';
import { sqliteDialect } from './dialects';
import { extractTables, tokenize } from './sqlContext';
import { typeFamily } from './table';

// ---------------------------------------------------------------------------------------------------------------------
// Linhas como texto: o que "Copiar como" e "Exportar" fazem com uma seleção (ou com o resultado todo) da grade.
// Tudo puro: recebe colunas + linhas já na ordem da tela e devolve o texto. Quem muda de acordo com o banco (aspas dos nomes,
// literais) vem do `SqlDialect`; sem dialeto vale o SQL padrão (aspas duplas, texto entre apóstrofos).
// ---------------------------------------------------------------------------------------------------------------------

export const ROW_FORMATS = ['tsv', 'tsvHeaders', 'commaList', 'csv', 'json', 'jsonCompact', 'markdown', 'html', 'htmlStyled', 'xml', 'sqlInsert', 'sqlIn'] as const;
export type RowFormat = (typeof ROW_FORMATS)[number];

export const isRowFormat = (x: unknown): x is RowFormat => typeof x === 'string' && (ROW_FORMATS as readonly string[]).includes(x);

export const ROW_FORMAT_LABEL: Record<RowFormat, string> = {
  tsv: t('Text, without headers'),
  tsvHeaders: t('Text, with headers'),
  commaList: t('Comma-separated list'),
  csv: 'CSV',
  json: 'JSON',
  jsonCompact: t('Compact JSON'),
  markdown: 'Markdown',
  html: 'HTML',
  htmlStyled: t('Styled HTML'),
  xml: 'XML',
  sqlInsert: 'SQL INSERT',
  sqlIn: 'SQL IN',
};

/** Extensão do arquivo quando o formato é gravado em disco. */
export const ROW_FORMAT_EXT: Record<RowFormat, string> = {
  tsv: 'txt',
  tsvHeaders: 'tsv',
  commaList: 'txt',
  csv: 'csv',
  json: 'json',
  jsonCompact: 'json',
  markdown: 'md',
  html: 'html',
  htmlStyled: 'html',
  xml: 'xml',
  sqlInsert: 'sql',
  sqlIn: 'sql',
};

export interface FormatOptions {
  dialect?: SqlDialect;
  /** Nome da tabela já qualificado e citado (`"public"."users"`): usado pelo SQL INSERT. */
  table?: string;
  /** CSV: separador de campos. */
  delimiter?: string;
}

const val = (v: JsonValue | undefined): JsonValue => (v === undefined ? null : v);
const numeric = (type: string): boolean => {
  const f = typeFamily(type);
  return f === 'int' || f === 'decimal' || f === 'float';
};

/** Texto da linha e da coluna para planilha: tabulação e quebras de linha viram espaço (senão quebrariam a tabela ao colar). */
const flat = (t: string): string => t.replace(/[\t\r\n]+/g, ' ');

function toTsv(data: ExportData, headers: boolean): string {
  const lines: string[] = [];
  if (headers) lines.push(data.columns.map((c) => flat(c.name)).join('\t'));
  for (const row of data.rows) lines.push(data.columns.map((_, i) => flat(cellText(val(row[i])))).join('\t'));
  return lines.join('\n');
}

/** Todos os valores (linha por linha) separados por vírgula, sem aspas; NULL some. Serve para colar numa lista escrita à mão. */
function toCommaList(data: ExportData): string {
  const out: string[] = [];
  for (const row of data.rows) {
    for (let i = 0; i < data.columns.length; i++) {
      const v = val(row[i]);
      if (v !== null) out.push(cellText(v));
    }
  }
  return out.join(', ');
}

const htmlEscape = (t: string): string => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** Texto de uma célula para HTML/Markdown, onde NULL aparece escrito (num documento se quer ver a diferença para vazio). */
const shown = (v: JsonValue | undefined): string => (val(v) === null ? 'NULL' : cellText(val(v)));

function toHtml(data: ExportData, styled: boolean): string {
  const names = data.columns.map((c) => c.name);
  const border = '1px solid #c8ccd0';
  const th = (i: number) =>
    `<th${styled ? ` style="border:${border};padding:4px 10px;background:#eef0f3;text-align:${numeric(data.columns[i]!.type) ? 'right' : 'left'}"` : ''}>${htmlEscape(names[i]!)}</th>`;
  const td = (v: JsonValue | undefined, i: number, zebra: boolean) =>
    `<td${styled ? ` style="border:${border};padding:4px 10px;${numeric(data.columns[i]!.type) ? 'text-align:right;' : ''}${zebra ? 'background:#f7f8fa;' : ''}"` : ''}>${htmlEscape(shown(v))}</td>`;
  const lines = [styled ? `<table style="border-collapse:collapse;font-family:Segoe UI,Arial,sans-serif;font-size:13px">` : '<table>'];
  lines.push('  <thead>', `    <tr>${names.map((_, i) => th(i)).join('')}</tr>`, '  </thead>', '  <tbody>');
  data.rows.forEach((row, r) => lines.push(`    <tr>${data.columns.map((_, i) => td(row[i], i, r % 2 === 1)).join('')}</tr>`));
  lines.push('  </tbody>', '</table>');
  return lines.join('\n');
}

function toMarkdown(data: ExportData): string {
  const esc = (t: string) => t.replace(/\r?\n|\r/g, '<br>').replace(/\|/g, '\\|');
  const head = data.columns.map((c) => esc(c.name));
  const body = data.rows.map((row) => data.columns.map((_, i) => esc(shown(row[i]))));
  const right = data.columns.map((c) => numeric(c.type));
  // Colunas alinhadas (legível no texto cru); acima de 60 caracteres a coluna não cresce mais, o valor só passa da largura.
  const width = head.map((h, i) => Math.min(60, Math.max(3, h.length, ...body.map((r) => r[i]!.length))));
  const pad = (t: string, i: number) => (right[i] ? t.padStart(width[i]!) : t.padEnd(width[i]!));
  const line = (cells: string[]) => `| ${cells.map(pad).join(' | ')} |`;
  const sep = width.map((w, i) => (right[i] ? `${'-'.repeat(w - 1)}:` : '-'.repeat(w)));
  return [line(head), `| ${sep.join(' | ')} |`, ...body.map(line)].join('\n');
}

/** Nome de elemento XML: o que não é letra, dígito, `_`, `.` ou `-` vira `_`; não pode começar com dígito, `-` ou `.`. */
export function xmlName(name: string): string {
  let n = name.replace(/[^\p{L}\p{N}_.-]/gu, '_');
  if (n === '' || !/^[\p{L}_]/u.test(n)) n = `_${n}`;
  return n;
}
// eslint-disable-next-line no-control-regex
const xmlText = (t: string): string => t.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function toXml(data: ExportData): string {
  const names = uniqueNames(data.columns);
  const tags = names.map((n) => ({ tag: xmlName(n), renamed: xmlName(n) !== n, name: n }));
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<resultset>'];
  for (const row of data.rows) {
    lines.push('  <row>');
    tags.forEach((t, i) => {
      const attr = t.renamed ? ` name="${htmlEscape(xmlText(t.name))}"` : '';
      const v = val(row[i]);
      lines.push(v === null ? `    <${t.tag}${attr} null="true"/>` : `    <${t.tag}${attr}>${xmlText(cellText(v))}</${t.tag}>`);
    });
    lines.push('  </row>');
  }
  lines.push('</resultset>');
  return lines.join('\n');
}

function toJsonText(data: ExportData, pretty: boolean): string {
  if (pretty) return toJson(data).replace(/\n$/, '');
  const names = uniqueNames(data.columns);
  return JSON.stringify(data.rows.map((row) => Object.fromEntries(names.map((n, i) => [n, val(row[i])]))));
}

/**
 * `col IN (...)` com os valores da seleção (sem repetidos, na ordem em que aparecem). NULL nunca casa com IN, então vira `OR col IS NULL`.
 * Com mais de uma coluna não existe um IN que valha em todos os bancos: sai uma linha `(a = 1 AND b = 'x')` por combinação, ligadas por OR.
 */
function toSqlIn(data: ExportData, dialect: SqlDialect): string {
  const cols = data.columns;
  if (cols.length === 0) return '';
  if (cols.length === 1) {
    const name = dialect.quote(cols[0]!.name);
    const seen = new Set<string>();
    const literals: string[] = [];
    let hasNull = false;
    for (const row of data.rows) {
      const v = val(row[0]);
      if (v === null) hasNull = true;
      else {
        const lit = dialect.literal(v, cols[0]!.type);
        if (!seen.has(lit)) {
          seen.add(lit);
          literals.push(lit);
        }
      }
    }
    if (literals.length === 0) return hasNull ? `${name} IS NULL` : `${name} IN (NULL)`; // IN (NULL) é válido e não casa com nada
    const list = `${name} IN (${literals.join(', ')})`;
    return hasNull ? `(${list} OR ${name} IS NULL)` : list;
  }
  const seen = new Set<string>();
  const groups: string[] = [];
  for (const row of data.rows) {
    const g = `(${cols
      .map((c, i) => {
        const v = val(row[i]);
        return v === null ? `${dialect.quote(c.name)} IS NULL` : `${dialect.quote(c.name)} = ${dialect.literal(v, c.type)}`;
      })
      .join(' AND ')})`;
    if (!seen.has(g)) {
      seen.add(g);
      groups.push(g);
    }
  }
  if (groups.length === 0) return `${dialect.quote(cols[0]!.name)} IN (NULL)`;
  return groups.length === 1 ? groups[0]! : `(\n  ${groups.join('\n  OR ')}\n)`;
}

/** Um `INSERT` por linha (vale em qualquer banco; `VALUES (...), (...)` tem limite de linhas no SQL Server). */
function toSqlInsert(data: ExportData, dialect: SqlDialect, table: string): string {
  const names = data.columns.map((c) => dialect.quote(c.name)).join(', ');
  return data.rows
    .map((row) => `INSERT INTO ${table} (${names}) VALUES (${data.columns.map((c, i) => dialect.literal(val(row[i]), c.type)).join(', ')});`)
    .join('\n');
}

/** As linhas no formato pedido, sem quebra de linha no fim. */
export function formatRows(data: ExportData, format: RowFormat, options: FormatOptions = {}): string {
  const dialect = options.dialect ?? sqliteDialect;
  switch (format) {
    case 'tsv':
      return toTsv(data, false);
    case 'tsvHeaders':
      return toTsv(data, true);
    case 'commaList':
      return toCommaList(data);
    case 'csv':
      return toCsv(data, { delimiter: options.delimiter }).replace(/\r\n$/, '');
    case 'json':
      return toJsonText(data, true);
    case 'jsonCompact':
      return toJsonText(data, false);
    case 'markdown':
      return toMarkdown(data);
    case 'html':
      return toHtml(data, false);
    case 'htmlStyled':
      return toHtml(data, true);
    case 'xml':
      return toXml(data);
    case 'sqlIn':
      return toSqlIn(data, dialect);
    case 'sqlInsert':
      return toSqlInsert(data, dialect, options.table ?? dialect.quote(t('table')));
  }
}

/** Grava as linhas num arquivo de texto (UTF-8, com quebra de linha no fim). */
export async function writeRowFormat(data: ExportData, format: RowFormat, path: string, options: FormatOptions = {}): Promise<void> {
  await writeFile(path, formatRows(data, format, options) + '\n', 'utf8');
}

/**
 * De qual tabela vêm as linhas de uma consulta, quando é uma só (`SELECT ... FROM esquema.tabela WHERE ...`).
 * Com junção, várias tabelas, subconsulta em outra tabela ou nenhuma, não dá para dizer: `undefined`.
 */
export function singleTable(sql: string): string[] | undefined {
  const toks = tokenize(sql, { brackets: true }).filter((t) => t.kind !== 'comment');
  const tables = extractTables(toks);
  return tables.length === 1 ? tables[0]!.parts : undefined;
}
