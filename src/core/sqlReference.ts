import { t } from './i18n';
import { LETTERS, type Param, type Signature, type SqlDoc } from './reference/entry';
import { functionDocs } from './reference/functions';
import { keywordDocs } from './reference/keywords';
import { typeDocs } from './reference/types';
import type { RoutineInfo } from './types';

// ---------------------------------------------------------------------------------------------------------------------
// A referência de SQL consultada pelo autocomplete e pelo Parameter Info: o que cada banco tem (funções, palavras reservadas,
// tipos), e as funções e os procedimentos lidos do banco no mesmo formato. O texto do painel é feito em docPanel.ts. Sem `vscode`.
// ---------------------------------------------------------------------------------------------------------------------

export type { Param, Signature, SqlDoc } from './reference/entry';

/** O "tipo de conexão" de quando não há conexão: vale o SQL de todos os bancos, e cada item diz de quais é. */
export const ANY_KIND = 'any';

let cache: { functions: SqlDoc[]; keywords: SqlDoc[]; types: SqlDoc[] } | undefined;
const all = () => (cache ??= { functions: functionDocs(), keywords: keywordDocs(), types: typeDocs() });

/** A letra do banco nas listas; arquivos (CSV, Parquet...) são lidos pelo DuckDB. Sem letra: vale tudo. */
const letterOf = (kind: string): string | undefined => LETTERS[kind === 'files' ? 'duckdb' : kind];

/** As entradas que valem para este tipo de conexão. */
export function docsFor(what: 'functions' | 'keywords' | 'types', kind: string): SqlDoc[] {
  const letter = letterOf(kind);
  const docs = all()[what];
  return letter ? docs.filter((d) => d.kinds.includes(letter)) : docs;
}

/** Junta por nome: uma sugestão por nome, com todas as formas de escrever (sobrecargas, bancos). */
export function byName(docs: SqlDoc[]): Map<string, SqlDoc[]> {
  const out = new Map<string, SqlDoc[]>();
  for (const d of docs) {
    const list = out.get(d.name);
    if (list) list.push(d);
    else out.set(d.name, [d]);
  }
  return out;
}

const NAMES: Record<string, string> = { p: 'PostgreSQL', m: 'MySQL', s: 'SQL Server', l: 'SQLite', d: 'DuckDB', b: 'Databricks' };

/** "PostgreSQL, MySQL" (ou "todos os bancos"). */
export function databasesOf(docs: SqlDoc[]): string {
  const letters = new Set(docs.flatMap((d) => [...d.kinds]));
  if (letters.size === Object.keys(NAMES).length) return t('all databases');
  return Object.keys(NAMES).filter((l) => letters.has(l)).map((l) => NAMES[l]).join(', ');
}

/** Uma função ou um procedimento lido do banco, no formato da referência. */
export function routineDoc(r: RoutineInfo, kind: string): SqlDoc {
  // no SQL Server um procedimento é chamado sem parênteses: EXEC dbo.nome @a = 1, @b = 2
  const bare = kind === 'mssql' && r.kind === 'procedure';
  let label = `${r.schema && !r.builtin && !r.visible ? `${r.schema}.` : ''}${r.name}${bare ? ' ' : '('}`;
  const params: Param[] = [];
  for (const [i, p] of r.params.entries()) {
    const mode = !p.mode || p.mode === 'in' ? '' : bare ? 'OUTPUT' : p.mode.toUpperCase();
    const text = [bare ? '' : mode, p.name ?? '', p.type ?? '', bare ? mode : ''].filter(Boolean).join(' ') || '?';
    const written = p.default !== undefined ? `${text} = ${p.default}` : text;
    label += i === 0 ? (p.optional ? '[' : '') : p.optional ? ' [, ' : ', ';
    const start = label.length;
    label += p.variadic ? `${written}, ...` : written;
    params.push({ label: label.slice(start), start, end: label.length, ...(p.optional ? { optional: true } : {}), ...(p.variadic ? { variadic: true } : {}) });
    if (p.optional) label += ']';
  }
  label = bare ? label.trimEnd() : `${label})`;
  const returns = r.returns?.trim();
  if (returns && r.kind !== 'procedure') label += ` → ${returns}`;
  const signature: Signature = { label, params, ...(returns ? { returns } : {}) };
  return {
    name: r.name,
    what: r.kind === 'procedure' ? 'procedure' : 'function',
    kinds: letterOf(kind) ?? '',
    code: label,
    text: r.doc?.trim() ?? '',
    ...(r.example ? { example: r.example } : {}),
    signature,
    ...(r.kind === 'table' ? { table: true } : {}),
    fromDatabase: true,
  };
}
