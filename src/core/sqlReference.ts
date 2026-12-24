import { t } from './i18n';
import { LETTERS, signatureCode, type Param, type Signature, type SqlDoc } from './reference/entry';
import { functionDocs } from './reference/functions';
import { keywordDocs } from './reference/keywords';
import { typeDocs } from './reference/types';
import { tokenize } from './sqlContext';
import type { RoutineInfo } from './types';

// ---------------------------------------------------------------------------------------------------------------------
// A referência de SQL consultada pelo autocomplete e pelo Parameter Info: o que cada banco tem (funções, palavras reservadas,
// tipos), as funções e os procedimentos lidos do banco no mesmo formato, e o texto do painel de documentação. Sem `vscode`.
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
    code: bare ? label : signatureCode(signature),
    text: r.doc?.trim() ?? '',
    ...(r.example ? { example: r.example } : {}),
    signature,
    ...(r.kind === 'table' ? { table: true } : {}),
    fromDatabase: true,
  };
}

const fence = (code: string): string => '```sql\n' + code.split('```').join("'''") + '\n```';
/** Texto que veio do banco (comentário de uma função) entra no painel como texto, sem virar formatação nem link. */
const escape = (text: string): string => text.replace(/[\\`*_{}[\]()#+\-.!|<>~]/g, '\\$&');

/** Um exemplo até este tamanho cabe em uma linha do painel. */
const ONE_LINE = 46;
/** Onde quebrar um exemplo comprido: antes destas palavras, fora de parênteses. */
const BREAKS = new Set('SELECT FROM WHERE GROUP HAVING ORDER LIMIT OFFSET UNION INTERSECT EXCEPT VALUES SET RETURNING RETURNS LANGUAGE OUTPUT QUALIFY BEGIN END INSERT UPDATE DELETE RETURN JOIN'.split(' '));
const JOIN_WORDS = new Set(['INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS']);

/** O exemplo em várias linhas quando ele é comprido (o painel não quebra código: cortaria o fim). */
export function exampleCode(sql: string): string {
  if (sql.length <= ONE_LINE) return sql;
  const words = tokenize(sql).filter((t) => t.kind !== 'comment');
  const table = /^CREATE TABLE\b/i.test(sql); // aqui, uma coluna por linha
  let depth = 0;
  let cases = 0;
  let block = 0; // dentro de BEGIN ... END
  let out = '';
  let from = 0;
  const breakAt = (at: number, indent: number): void => {
    out += `${sql.slice(from, at).trimEnd()}\n${'  '.repeat(indent)}`;
    from = at + (/^\s*/.exec(sql.slice(at))?.[0].length ?? 0);
  };
  for (const [i, t] of words.entries()) {
    if (t.text === '(') depth++;
    else if (t.text === ')') depth--;
    if (table && depth === 1 && (t.text === '(' || t.text === ',')) breakAt(t.end, 1);
    else if (table && depth === 0 && t.text === ')') breakAt(t.start, 0);
    if (t.kind !== 'word' || depth > 0) continue;
    const w = t.value.toUpperCase();
    const next = words[i + 1]?.value.toUpperCase() ?? '';
    const before = words[i - 1]?.value.toUpperCase() ?? '';
    if (w === 'CASE') cases++;
    const closesCase = w === 'END' && cases > 0;
    if (closesCase) cases--;
    const joins = JOIN_WORDS.has(w) && (next === 'JOIN' || next === 'APPLY');
    const breaks = joins || (BREAKS.has(w) && !closesCase && !(w === 'JOIN' && JOIN_WORDS.has(before)) && !['AFTER', 'BEFORE', 'NOT', 'DO', 'KEY'].includes(before) && !(w === 'FROM' && before === 'DELETE'));
    if (w === 'END' && !closesCase) block--;
    if (i > 0 && breaks) breakAt(t.start, Math.max(block, 0));
    if (w === 'BEGIN') block++;
  }
  return out + sql.slice(from);
}

/** Quantas formas de escrever cabem no painel (o DuckDB tem funções com dezenas). */
const MAX_VARIANTS = 6;

/**
 * O painel de documentação, em Markdown: a assinatura em SQL, um traço, a descrição e o exemplo. `databases` diz de que bancos
 * é cada forma; `code: false` deixa a assinatura de fora (o Parameter Info já a mostra).
 */
export function docMarkdown(docs: SqlDoc[], options: { databases?: boolean; code?: boolean } = {}): string {
  const shown = docs.slice(0, MAX_VARIANTS);
  const body = (d: SqlDoc): string => {
    const out: string[] = [];
    if (d.text) out.push(d.fromDatabase ? escape(d.text) : escapeOwn(d.text));
    if (d.example) out.push(`**${t('Example')}**\n${fence(d.result === undefined ? exampleCode(d.example) : `${d.example}${d.example.length + d.result.length > ONE_LINE ? '\n' : '  '}-- ${d.result}`)}`);
    return out.join('\n\n');
  };
  // Formas com o mesmo texto e sem exemplo próprio (sobrecargas do banco) ficam juntas em um bloco só.
  const groups: Array<{ code: string[]; doc: SqlDoc; docs: SqlDoc[] }> = [];
  for (const d of shown) {
    // com os bancos à mostra, só se junta o que se escreve igual (cada forma diz de que bancos é)
    const same = groups.find((g) => g.doc.text === d.text && (options.databases ? g.doc.code === d.code : g.doc.example === d.example));
    if (same) {
      if (!same.code.includes(d.code)) same.code.push(d.code);
      same.docs.push(d);
    } else groups.push({ code: [d.code], doc: d, docs: [d] });
  }
  const parts = groups.map((g) => {
    const text = body(g.doc);
    // com uma forma só, a lista já diz de que bancos ela é (o Parameter Info, não)
    const where = options.databases && (groups.length > 1 || options.code === false) ? `\n\n*${databasesOf(g.docs)}*` : '';
    const code = options.code === false ? '' : `${fence(g.code.join('\n'))}${text ? '\n\n---\n\n' : ''}`;
    return `${code}${text}${where}`;
  });
  if (docs.length > shown.length) parts.push(t('And {0} more forms.', docs.length - shown.length));
  return parts.join('\n\n---\n\n');
}

/** Nas nossas descrições só `*`, `_`, `<`, `[` e `|` precisam de cuidado (`COUNT(*)`, `group_concat_max_len`). */
function escapeOwn(text: string): string {
  return text.replace(/[\\*_<[\]|]/g, '\\$&');
}
