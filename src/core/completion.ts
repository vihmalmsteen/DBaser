import { isContainer, isRelation, type SchemaCatalog } from './catalog';
import { t } from './i18n';
import { RESERVED, type SqlContext, type TableRef } from './sqlContext';
import type { TreeNode } from './types';

// ---------------------------------------------------------------------------------------------------------------------
// Sugestões de autocomplete para SQL: junta o contexto do cursor (`sqlContext`) com o catálogo de schema. Sem `vscode`:
// a extensão só converte as sugestões em itens do editor.
// ---------------------------------------------------------------------------------------------------------------------

export type SuggestionKind = 'table' | 'view' | 'schema' | 'database' | 'column' | 'alias' | 'keyword' | 'function' | 'collection' | 'field' | 'operator' | 'method';

export interface Suggestion {
  label: string;
  /** Texto inserido no lugar do trecho (já com aspas se o nome precisar). */
  insert: string;
  kind: SuggestionKind;
  detail?: string;
  /** `function`/`method`: o texto é um snippet com `$0` onde fica o cursor. */
  snippet?: boolean;
  /** Ordem: valores menores primeiro. */
  rank: number;
}

/** Como um banco escreve nomes: aspas e se mistura de maiúsculas/minúsculas exige aspas. */
export interface Flavor {
  kind: string;
  quote(name: string): string;
  /** PostgreSQL (e Snowflake...) passa nomes sem aspas para minúsculas: `Pedidos` precisa de aspas. */
  foldsToLower: boolean;
}

const SIMPLE = /^[A-Za-z_][A-Za-z0-9_$]*$/;

/** Nome pronto para entrar no SQL: sem aspas quando dá; `openQuote` é o que o usuário já digitou (`"`, `` ` ``, `[`). */
export function identifier(name: string, flavor: Flavor, openQuote?: string): string {
  if (openQuote) {
    const close = openQuote === '[' ? ']' : openQuote;
    return openQuote + name.split(close).join(close + close) + close;
  }
  const needs = !SIMPLE.test(name) || RESERVED.has(name.toUpperCase()) || (flavor.foldsToLower && /[A-Z]/.test(name));
  return needs ? flavor.quote(name) : name;
}

// ---------------------------------------------------------------------------------------------------------------------
// Palavras-chave e funções
// ---------------------------------------------------------------------------------------------------------------------

const STARTERS = 'SELECT INSERT UPDATE DELETE WITH CREATE ALTER DROP TRUNCATE EXPLAIN BEGIN COMMIT ROLLBACK SHOW DESCRIBE USE SET PRAGMA GRANT REVOKE MERGE CALL VALUES'.split(' ');
const KEYWORDS =
  'SELECT DISTINCT FROM WHERE AND OR NOT IN EXISTS BETWEEN LIKE ILIKE IS NULL TRUE FALSE AS ON JOIN INNER LEFT RIGHT FULL OUTER CROSS NATURAL USING GROUP BY HAVING ORDER ASC DESC LIMIT OFFSET FETCH UNION ALL INTERSECT EXCEPT CASE WHEN THEN ELSE END INSERT INTO VALUES UPDATE SET DELETE CREATE TABLE VIEW INDEX ALTER ADD COLUMN DROP PRIMARY KEY FOREIGN REFERENCES CONSTRAINT DEFAULT UNIQUE CHECK WITH RETURNING OVER PARTITION ANY SOME'.split(' ');

const COMMON_FUNCTIONS = [
  'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'COALESCE', 'NULLIF', 'CAST', 'LOWER', 'UPPER', 'LENGTH', 'SUBSTRING', 'TRIM', 'REPLACE', 'ROUND', 'ABS', 'CONCAT',
  'ROW_NUMBER', 'RANK', 'DENSE_RANK', 'LAG', 'LEAD', 'FIRST_VALUE', 'LAST_VALUE',
];
const FUNCTIONS: Record<string, string[]> = {
  postgres: ['NOW', 'CURRENT_DATE', 'CURRENT_TIMESTAMP', 'DATE_TRUNC', 'EXTRACT', 'TO_CHAR', 'TO_DATE', 'STRING_AGG', 'ARRAY_AGG', 'JSONB_AGG', 'JSONB_BUILD_OBJECT', 'JSONB_EXTRACT_PATH_TEXT', 'GENERATE_SERIES', 'UNNEST', 'AGE', 'REGEXP_REPLACE', 'SPLIT_PART', 'GREATEST', 'LEAST', 'LEFT', 'RIGHT', 'POSITION', 'RANDOM'],
  mysql: ['NOW', 'CURDATE', 'CURRENT_TIMESTAMP', 'DATE_FORMAT', 'STR_TO_DATE', 'DATEDIFF', 'DATE_ADD', 'DATE_SUB', 'IFNULL', 'IF', 'GROUP_CONCAT', 'CONCAT_WS', 'JSON_EXTRACT', 'JSON_OBJECT', 'LEFT', 'RIGHT', 'LOCATE', 'FIND_IN_SET', 'UUID', 'RAND', 'GREATEST', 'LEAST'],
  mssql: ['GETDATE', 'SYSDATETIME', 'DATEADD', 'DATEDIFF', 'DATEPART', 'FORMAT', 'ISNULL', 'LEN', 'CHARINDEX', 'STRING_AGG', 'STRING_SPLIT', 'TRY_CAST', 'TRY_CONVERT', 'CONVERT', 'IIF', 'NEWID', 'OBJECT_ID', 'LEFT', 'RIGHT', 'EOMONTH', 'OPENJSON', 'JSON_VALUE'],
  sqlite: ['DATE', 'TIME', 'DATETIME', 'STRFTIME', 'JULIANDAY', 'IFNULL', 'IIF', 'GROUP_CONCAT', 'INSTR', 'SUBSTR', 'TYPEOF', 'JSON_EXTRACT', 'RANDOM', 'LAST_INSERT_ROWID', 'TOTAL'],
  duckdb: ['NOW', 'CURRENT_DATE', 'DATE_TRUNC', 'DATE_DIFF', 'STRFTIME', 'STRPTIME', 'STRING_AGG', 'LIST', 'UNNEST', 'READ_CSV', 'READ_PARQUET', 'READ_JSON', 'REGEXP_MATCHES', 'REGEXP_REPLACE', 'SPLIT_PART', 'EPOCH', 'TRY_CAST', 'ARG_MAX', 'ARG_MIN', 'QUANTILE_CONT'],
  databricks: ['CURRENT_DATE', 'CURRENT_TIMESTAMP', 'DATE_FORMAT', 'DATE_ADD', 'DATEDIFF', 'TO_DATE', 'TO_TIMESTAMP', 'COLLECT_LIST', 'COLLECT_SET', 'EXPLODE', 'ARRAY_CONTAINS', 'IFNULL', 'NVL', 'SPLIT', 'REGEXP_REPLACE', 'GET_JSON_OBJECT', 'FROM_JSON', 'TO_JSON', 'STRUCT', 'MAP'],
};

const matchCase = (word: string, prefix: string): string => (prefix !== '' && prefix === prefix.toLowerCase() ? word.toLowerCase() : word);

function keywordSuggestions(words: string[], prefix: string, rank: number): Suggestion[] {
  return words.map((w) => ({ label: matchCase(w, prefix), insert: matchCase(w, prefix), kind: 'keyword', rank }));
}

function functionSuggestions(kind: string, prefix: string, rank: number): Suggestion[] {
  const names = [...new Set([...COMMON_FUNCTIONS, ...(FUNCTIONS[kind] ?? [])])];
  return names.map((n) => ({ label: matchCase(n, prefix), insert: `${matchCase(n, prefix)}($0)`, kind: 'function', snippet: true, rank }));
}

// ---------------------------------------------------------------------------------------------------------------------
// Sugestões
// ---------------------------------------------------------------------------------------------------------------------

const KIND_OF: Record<string, SuggestionKind> = { table: 'table', view: 'view', schema: 'schema', database: 'database', folder: 'schema', collection: 'collection' };

function relationItem(n: TreeNode, flavor: Flavor, ctx: SqlContext, rank: number): Suggestion {
  return { label: n.label, insert: identifier(n.label, flavor, ctx.quote), kind: KIND_OF[n.ref.kind] ?? 'table', detail: n.ref.kind === 'view' ? 'view' : n.description, rank };
}

/** A tabela (do catálogo) a que cada referência do comando se refere; as que não existem ficam de fora. */
async function resolveTables(refs: TableRef[], catalog: SchemaCatalog): Promise<Array<{ ref: TableRef; node: TreeNode }>> {
  const out: Array<{ ref: TableRef; node: TreeNode }> = [];
  for (const ref of refs) {
    const node = await catalog.resolve(ref.parts);
    if (node && isRelation(node)) out.push({ ref, node });
  }
  return out;
}

const label = (r: TableRef): string => r.alias ?? r.parts[r.parts.length - 1] ?? '';

export interface SuggestEnv {
  catalog: SchemaCatalog;
  flavor: Flavor;
}

/** Sugestões para o contexto. A lista não vem filtrada pelo que foi digitado: o editor filtra. */
export async function suggestSql(ctx: SqlContext, env: SuggestEnv): Promise<Suggestion[]> {
  const { catalog, flavor } = env;
  const out: Suggestion[] = [];
  switch (ctx.kind) {
    case 'none':
      return [];
    case 'start':
      return keywordSuggestions(STARTERS, ctx.prefix, 0);
    case 'keyword':
      return keywordSuggestions(KEYWORDS, ctx.prefix, 0);
    case 'table': {
      const { relations, containers } = await catalog.relations();
      for (const n of relations) out.push(relationItem(n, flavor, ctx, 0));
      for (const n of containers) out.push(relationItem(n, flavor, ctx, 1));
      return out;
    }
    case 'member': {
      // `alias.` / `tabela.` → colunas; `esquema.` → tabelas.
      const last = ctx.qualifier[ctx.qualifier.length - 1]!.toLowerCase();
      const byAlias = ctx.qualifier.length === 1 ? ctx.tables.find((t) => t.alias?.toLowerCase() === last) : undefined;
      const byName =
        !byAlias && ctx.qualifier.length === 1
          ? ctx.tables.find((t) => !t.alias && t.parts.length === 1 && t.parts[0]!.toLowerCase() === last)
          : undefined;
      const table = byAlias ?? byName;
      const parts = table ? table.parts : ctx.qualifier;
      const { node, children } = await catalog.members(parts);
      if (!node) return [];
      for (const c of children) {
        if (c.ref.kind === 'column') out.push({ label: c.label, insert: identifier(c.label, flavor, ctx.quote), kind: 'column', ...(c.description ? { detail: c.description } : {}), rank: 0 });
        else if (isRelation(c) || isContainer(c)) out.push(relationItem(c, flavor, ctx, isRelation(c) ? 0 : 1));
      }
      return out;
    }
    case 'column': {
      const refs = ctx.intoTable ? [ctx.intoTable] : ctx.tables;
      const resolved = await resolveTables(refs, catalog);
      const several = resolved.length > 1;
      const seen = new Map<string, number>();
      for (const { ref, node } of resolved) {
        for (const c of await catalog.columns(node.ref)) {
          seen.set(c.label.toLowerCase(), (seen.get(c.label.toLowerCase()) ?? 0) + 1);
          const detail = [c.description, several ? label(ref) : ''].filter(Boolean).join(' · ');
          out.push({ label: c.label, insert: identifier(c.label, flavor, ctx.quote), kind: 'column', ...(detail ? { detail } : {}), rank: 0 });
        }
      }
      if (ctx.intoTable) return out;
      // Com várias tabelas, uma coluna de mesmo nome em duas é ambígua: oferece também `alias.coluna`.
      if (several) {
        for (const { ref, node } of resolved) {
          for (const c of await catalog.columns(node.ref)) {
            if ((seen.get(c.label.toLowerCase()) ?? 0) > 1) {
              const text = `${identifier(label(ref), flavor, ctx.quote)}.${identifier(c.label, flavor, ctx.quote)}`;
              out.push({ label: `${label(ref)}.${c.label}`, insert: text, kind: 'column', ...(c.description ? { detail: c.description } : {}), rank: 0 });
            }
          }
        }
      }
      for (const { ref } of resolved) out.push({ label: label(ref), insert: identifier(label(ref), flavor, ctx.quote), kind: 'alias', detail: ref.alias ? ref.parts.join('.') : t('table'), rank: 1 });
      out.push(...functionSuggestions(flavor.kind, ctx.prefix, 2), ...keywordSuggestions(['CASE', 'NOT', 'EXISTS', 'NULL', 'TRUE', 'FALSE', 'DISTINCT'], ctx.prefix, 3));
      return out;
    }
  }
}

const BACKTICK = (n: string) => '`' + n.split('`').join('``') + '`';
const DOUBLE = (n: string) => `"${n.split('"').join('""')}"`;
const BRACKET = (n: string) => `[${n.split(']').join(']]')}]`;

/** Aspas e dobra de maiúsculas de cada tipo de conexão SQL (sem precisar do driver conectado). */
export function flavorFor(kind: string): Flavor {
  switch (kind) {
    case 'mysql':
    case 'databricks':
      return { kind, quote: BACKTICK, foldsToLower: false };
    case 'mssql':
      return { kind, quote: BRACKET, foldsToLower: false };
    case 'postgres':
      return { kind, quote: DOUBLE, foldsToLower: true };
    default:
      return { kind, quote: DOUBLE, foldsToLower: false };
  }
}

/** Como as fichas SQL deste tipo de conexão são escritas. */
export function tokenOptionsFor(kind: string): { brackets?: boolean; backslashEscapes?: boolean } {
  return { ...(kind === 'mssql' ? { brackets: true } : {}), ...(kind === 'mysql' || kind === 'databricks' ? { backslashEscapes: true } : {}) };
}
