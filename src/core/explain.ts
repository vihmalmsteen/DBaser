import { tokenize, type Token, type TokenizeOptions } from './sqlContext';
import type { JsonValue, QueryResult } from './types';

// ---------------------------------------------------------------------------------------------------------------------
// Plano de execução (EXPLAIN): cada driver pede o plano ao banco do jeito dele; aqui ficam as partes comuns — transformar
// o que o banco devolveu em texto e saber se um comando pode ser executado de verdade pelo EXPLAIN ANALYZE.
// ---------------------------------------------------------------------------------------------------------------------

export interface ExplainOptions {
  /** Executa o comando de verdade e traz tempos e linhas reais (EXPLAIN ANALYZE), em vez de só estimar. */
  analyze: boolean;
}

const cell = (v: JsonValue | undefined): string => (v === null || v === undefined ? 'NULL' : typeof v === 'object' ? JSON.stringify(v) : String(v));

/** Tabela em texto, colunas alinhadas (planos tabulares como o EXPLAIN clássico do MySQL). */
export function tableText(result: QueryResult): string {
  const names = result.columns.map((c) => c.name);
  const rows = result.rows.map((r) => names.map((_, i) => cell(r[i]).replace(/\s*\r?\n\s*/g, ' ')));
  const widths = names.map((n, i) => Math.max(n.length, ...rows.map((r) => r[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join(' | ').trimEnd();
  return [line(names), widths.map((w) => '-'.repeat(w)).join('-+-'), ...rows.map(line)].join('\n');
}

/** O que o banco devolveu como plano: uma coluna de texto vira linhas; `chave/valor` (DuckDB) usa só o valor; o resto, tabela. */
export function planText(result: QueryResult): string {
  if (result.columns.length === 1) return result.rows.map((r) => cell(r[0])).join('\n');
  const [first, second] = result.columns;
  if (result.columns.length === 2 && first && second && /^explain_key$/i.test(first.name) && /^explain_value$/i.test(second.name)) {
    return result.rows.map((r) => cell(r[1])).join('\n');
  }
  return tableText(result);
}

/** `EXPLAIN QUERY PLAN` do SQLite devolve (id, parent, notused, detail): monta a árvore como o `sqlite3` mostra. */
export function sqlitePlanText(result: QueryResult): string {
  const idx = (name: string) => result.columns.findIndex((c) => c.name === name);
  const [iId, iParent, iDetail] = [idx('id'), idx('parent'), idx('detail')];
  if (iId < 0 || iParent < 0 || iDetail < 0) return planText(result);
  const kids = new Map<string, Array<{ id: string; detail: string }>>();
  for (const r of result.rows) {
    const parent = cell(r[iParent]);
    if (!kids.has(parent)) kids.set(parent, []);
    kids.get(parent)!.push({ id: cell(r[iId]), detail: cell(r[iDetail]) });
  }
  const out = ['QUERY PLAN'];
  const walk = (parent: string, prefix: string) => {
    const list = kids.get(parent) ?? [];
    list.forEach((n, i) => {
      const last = i === list.length - 1;
      out.push(`${prefix}${last ? '`--' : '|--'}${n.detail}`);
      walk(n.id, prefix + (last ? '   ' : '|  '));
    });
  };
  walk('0', '');
  return out.join('\n');
}

/** Palavras que, em qualquer ponto do comando, mostram que ele escreve (ou trava) dados ou o schema. */
const WRITES = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'DROP', 'CREATE', 'ALTER', 'TRUNCATE', 'GRANT', 'REVOKE', 'REPLACE', 'COPY', 'CALL', 'EXEC', 'EXECUTE', 'INTO', 'LOCK', 'VACUUM', 'REINDEX', 'ATTACH', 'DETACH']);

/** Também são funções de texto e de número (`replace(nome, 'a', 'b')`, `truncate(x, 2)`): seguidas de parêntese, nunca começam uma escrita. */
const ALSO_FUNCTIONS = new Set(['REPLACE', 'TRUNCATE']);

/** As palavras de um comando (sem comentários, textos e nomes entre aspas), em maiúsculas; sem as que ali são só uma função. */
export function statementWords(tokens: readonly Token[]): string[] {
  const code = tokens.filter((t) => t.kind !== 'comment');
  return code.filter((t, i) => t.kind === 'word' && !(i > 0 && code[i + 1]?.value === '(' && ALSO_FUNCTIONS.has(t.value.toUpperCase()))).map((t) => t.value.toUpperCase());
}

/**
 * O comando só lê? O EXPLAIN ANALYZE executa de verdade, então só é oferecido para SELECT/WITH sem escrita.
 * É uma checagem de texto: uma função que escreve (`select nextval(...)`) passa, por isso a extensão ainda confirma.
 */
export function isReadOnlyStatement(sql: string, options: TokenizeOptions = {}): boolean {
  const words = statementWords(tokenize(sql, options));
  if (words.length === 0) return false;
  // FROM, PIVOT, UNPIVOT e SUMMARIZE no começo: consultas do DuckDB (`FROM vendas SELECT ano`)
  if (!['SELECT', 'WITH', 'VALUES', 'TABLE', 'FROM', 'PIVOT', 'UNPIVOT', 'SUMMARIZE'].includes(words[0]!)) return false;
  return !words.some((w) => WRITES.has(w));
}
