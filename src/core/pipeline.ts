import { isAbsolute, resolve } from 'node:path';
import { t } from './i18n';
import { NODE_NAME } from './notebook';
import { tokenize, type Token } from './sqlContext';
import { parseWriteCell } from './tableWrite';
import type { QueryResult } from './types';
import { quoteIdent, quoteLiteral } from './values';

// ---------------------------------------------------------------------------------------------------------------------
// Notebook como pipeline: cada célula de código é um nó com nome; o resultado dela vira uma tabela no DuckDB em memória do
// notebook (o motor `local`), onde as células SQL `local` juntam fontes diferentes e as células Python leem e gravam. Aqui fica
// a parte pura: nomes, quem usa quem (dependências) e o que muda no texto antes de executar. Sem `vscode`, sem banco.
// ---------------------------------------------------------------------------------------------------------------------

/** Palavras que não podem ser nome de nó: reservadas do Python e o módulo que a célula Python já tem (`dbaser`). */
const RESERVED = new Set(
  (
    'False None True and as assert async await break class continue def del elif else except finally for from global if import in is ' +
    'lambda nonlocal not or pass raise return try while with yield dbaser display'
  ).split(' '),
);

/** Por que `name` não serve como nome de nó (ou `undefined` se serve). `others`: os nomes das outras células. */
export function nodeNameProblem(name: string, others: Iterable<string>): string | undefined {
  if (!NODE_NAME.test(name)) return t('Use letters, digits and _ (not starting with a digit), up to 63 characters.');
  if (RESERVED.has(name)) return t('"{0}" is a reserved word.', name);
  const lower = name.toLowerCase();
  for (const o of others) if (o.toLowerCase() === lower) return t('Another cell is already named "{0}".', o);
  return undefined;
}

/** O próximo nome livre (`df_1`, `df_2`...), sem diferenciar maiúsculas (o DuckDB não diferencia). */
export function nextNodeName(existing: Iterable<string>): string {
  const used = new Set([...existing].map((n) => n.toLowerCase()));
  for (let i = 1; ; i++) if (!used.has(`df_${i}`)) return `df_${i}`;
}

/** Um nome citado num texto: onde está (o nome sem aspas está em [start, end)) e como foi escrito. */
export interface NameSpan {
  name: string;
  start: number;
  end: number;
  /** SQL: entre aspas duplas (`"vendas"`); Python: dentro de uma string (`dbaser.table("vendas")`). */
  quoted: boolean;
}

/** Onde um texto SQL cita os nós de `names`: palavra ou identificador entre aspas, não precedido de `.` (aí é de outro esquema). */
export function sqlSpans(sql: string, names: Iterable<string>): NameSpan[] {
  const byLower = new Map([...names].map((n) => [n.toLowerCase(), n]));
  const out: NameSpan[] = [];
  const toks = tokenize(sql).filter((tk) => tk.kind !== 'comment');
  toks.forEach((tk, i) => {
    if (tk.kind !== 'word' && tk.kind !== 'quoted') return;
    if (toks[i - 1]?.kind === 'symbol' && toks[i - 1]!.value === '.') return;
    if (toks[i - 1]?.value === '{' && toks[i - 2]?.value === '{') return; // `{{nome}}` é um filtro do painel, não um nó
    const hit = byLower.get(tk.value.toLowerCase());
    if (hit) out.push({ name: hit, start: tk.start, end: tk.end, quoted: tk.kind === 'quoted' });
  });
  return out;
}

/** Os nós (de `names`) que um texto SQL cita. */
export function sqlReferences(sql: string, names: Iterable<string>): string[] {
  return [...new Set(sqlSpans(sql, names).map((s) => s.name))];
}

const PY_WORD = /[\p{L}_][\p{L}\p{N}_]*/uy;
const PY_STRING_PREFIX = /^(?:[rRbBuUfF]|[rR][bBfF]|[bBfF][rR])$/;

/**
 * Onde um código Python cita os nomes de `names`: um nome solto (não `algo.nome`) ou uma string com exatamente o nome
 * (`dbaser.table("vendas")`; o intervalo é o do texto, sem as aspas). Comentários e o texto das strings não contam, a não ser as
 * expressões entre chaves das f-strings.
 */
export function pythonSpans(code: string, names: Iterable<string>, offset = 0): NameSpan[] {
  const set = names instanceof Set ? (names as Set<string>) : new Set(names);
  const out: NameSpan[] = [];
  const n = code.length;
  let i = 0;
  let prev = '';
  while (i < n) {
    const c = code[i]!;
    if (c === '#') {
      while (i < n && code[i] !== '\n') i++;
      continue;
    }
    PY_WORD.lastIndex = i;
    const m = PY_WORD.exec(code);
    let prefix = '';
    if (m) {
      const after = code[i + m[0].length];
      if ((after === '"' || after === "'") && PY_STRING_PREFIX.test(m[0])) {
        prefix = m[0].toLowerCase();
        i += m[0].length;
      } else {
        if (prev !== '.' && set.has(m[0])) out.push({ name: m[0], start: offset + i, end: offset + i + m[0].length, quoted: false });
        prev = 'w';
        i += m[0].length;
        continue;
      }
    }
    const q = code[i]!;
    if (q === '"' || q === "'") {
      const triple = code.startsWith(q.repeat(3), i);
      const close = triple ? q.repeat(3) : q;
      const from = i + close.length;
      let j = from;
      while (j < n) {
        if (code[j] === '\\') {
          j += 2; // até numa string r'' a barra impede que a aspa feche
          continue;
        }
        if (code.startsWith(close, j)) break;
        if (!triple && code[j] === '\n') break;
        j++;
      }
      const content = code.slice(from, Math.min(j, n));
      i = Math.min(n, j + close.length);
      if (prefix.includes('f')) {
        // f-string: o que está entre chaves é código
        for (const expr of content.matchAll(/\{([^{}]*)\}/g)) out.push(...pythonSpans(expr[1]!, set, offset + from + expr.index! + 1));
      } else if (set.has(content)) out.push({ name: content, start: offset + from, end: offset + from + content.length, quoted: true });
      prev = 's';
      continue;
    }
    prev = /\s/.test(c) ? prev : c;
    i++;
  }
  return out;
}

/** Os nomes (de `names`) que um código Python cita. */
export function pythonReferences(code: string, names: Iterable<string>): string[] {
  return [...new Set(pythonSpans(code, names).map((s) => s.name))];
}

/**
 * Os nomes que uma célula Python define no nível de cima (atribuição, `def`, `class`, `import`, `for`, `with ... as`): outra célula
 * Python que os use depende desta (as variáveis vivem no mesmo processo). É uma leitura do texto, não do Python: serve ao grafo e a
 * "executar com o que vem antes".
 */
export function pythonDefinitions(code: string): string[] {
  const names = new Set<string>();
  const add = (list: string) => {
    for (const part of list.split(',')) {
      const name = part.trim().replace(/^\*/, '').replace(/[()[\]]/g, '').trim();
      if (/^[\p{L}_][\p{L}\p{N}_]*$/u.test(name)) names.add(name);
    }
  };
  let inString: string | undefined;
  for (const line of code.split(/\r?\n/)) {
    // linhas dentro de uma string de várias linhas não definem nada
    const triples = line.match(/"""|'''/g) ?? [];
    if (inString) {
      if (triples.includes(inString as never)) inString = undefined;
      continue;
    }
    if (triples.length % 2 === 1) inString = triples[0];
    if (/^\s/.test(line) || line.startsWith('#')) continue; // só o nível de cima
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^(?:async\s+)?(?:def|class)\s+([\p{L}_][\p{L}\p{N}_]*)/u))) names.add(m[1]!);
    else if ((m = line.match(/^import\s+(.+)$/))) for (const part of m[1]!.split(',')) add(part.includes(' as ') ? part.split(' as ')[1]! : part.split('.')[0]!);
    else if ((m = line.match(/^from\s+\S+\s+import\s+\(?(.+?)\)?\s*$/)))
      for (const part of m[1]!.split(',')) add(part.includes(' as ') ? part.split(' as ')[1]! : part);
    else if ((m = line.match(/^for\s+(.+?)\s+in\s/))) add(m[1]!);
    else if ((m = line.match(/^with\s.*\sas\s+([\p{L}_][\p{L}\p{N}_]*)\s*:/u))) names.add(m[1]!);
    else if ((m = line.match(/^([\p{L}_][\p{L}\p{N}_ ,()[\]*]*?)\s*(?::[^=]+)?(?:[-+*/%&|^@]|\/\/|\*\*|>>|<<)?=(?!=)/u))) add(m[1]!);
  }
  return [...names];
}

const QUERY_START = new Set(['SELECT', 'WITH', 'FROM', 'VALUES', 'TABLE', 'PIVOT', 'UNPIVOT']);
const WRITES = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'DROP', 'CREATE', 'ALTER', 'TRUNCATE', 'COPY', 'ATTACH', 'DETACH', 'INTO', 'EXPORT', 'IMPORT', 'INSTALL', 'LOAD', 'SET', 'PRAGMA', 'CALL']);

/**
 * O comando é uma consulta que dá para guardar como tabela (`CREATE OR REPLACE TABLE nó AS <comando>`) no DuckDB? Só leitura,
 * começando por SELECT/WITH/FROM/VALUES/TABLE/PIVOT ou por parêntese. O resto (COPY, DDL, SET, DESCRIBE...) roda como está.
 */
export function isMaterializable(statement: string): boolean {
  const toks = tokenize(statement).filter((tk) => tk.kind !== 'comment');
  const first = toks[0];
  if (!first) return false;
  const starts = (first.kind === 'symbol' && first.value === '(') || (first.kind === 'word' && QUERY_START.has(first.value.toUpperCase()));
  return starts && !toks.some((tk) => tk.kind === 'word' && WRITES.has(tk.value.toUpperCase()));
}

/** `CREATE OR REPLACE TABLE "nó" AS <consulta>` (o `;` do fim, se houver, sai). */
export function materializeSql(name: string, statement: string): string {
  return `CREATE OR REPLACE TABLE ${quoteIdent(name)} AS ${statement.trim().replace(/;\s*$/, '')}`;
}

/** Caminho que não é deste computador (s3://, https://...) ou que já é absoluto: fica como está. */
const isRemoteOrAbsolute = (p: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(p) || isAbsolute(p);

/** O literal de destino de um `COPY ... TO 'arquivo'` (a ficha de texto), ou `undefined` se o comando não é isso. */
function copyTargetToken(sql: string): Token | undefined {
  const toks: Token[] = tokenize(sql).filter((tk) => tk.kind !== 'comment');
  if (toks[0]?.kind !== 'word' || toks[0].value.toUpperCase() !== 'COPY') return undefined;
  let depth = 0;
  for (let i = 1; i < toks.length; i++) {
    const tk = toks[i]!;
    if (tk.kind === 'symbol' && tk.value === '(') depth++;
    else if (tk.kind === 'symbol' && tk.value === ')') depth--;
    else if (depth === 0 && tk.kind === 'word' && tk.value.toUpperCase() === 'TO') {
      const target = toks[i + 1];
      return target?.kind === 'string' && !target.open ? target : undefined;
    }
  }
  return undefined;
}

/** Os arquivos que os `COPY ... TO` de um texto SQL gravam, como escritos (o grafo mostra a saída do pipeline). */
export function copyTargets(statements: readonly string[]): string[] {
  return statements.map((s) => copyTargetToken(s)?.value).filter((v): v is string => !!v);
}

/**
 * `COPY ... TO 'saida.csv'` com caminho relativo: no DuckDB seria relativo à pasta do processo do VS Code. Aqui vira relativo à pasta
 * do notebook (`baseDir`). Devolve o SQL e os arquivos de destino (a extensão cria as pastas que faltam antes de executar).
 */
export function resolveCopyTargets(sql: string, baseDir: string | undefined): { sql: string; targets: string[] } {
  const target = copyTargetToken(sql);
  if (!target) return { sql, targets: [] };
  if (isRemoteOrAbsolute(target.value)) return { sql, targets: isAbsolute(target.value) ? [target.value] : [] };
  if (!baseDir) return { sql, targets: [] };
  const full = resolve(baseDir, target.value);
  return { sql: sql.slice(0, target.start) + quoteLiteral(full.replace(/\\/g, '/')) + sql.slice(target.end), targets: [full] };
}

/** As primeiras `rows` linhas de um resultado, para mostrar (o nó guarda tudo; a grade mostra o limite de linhas). */
export function firstRows(result: QueryResult, rows: number): QueryResult {
  if (result.rows.length <= rows) return result;
  return { ...result, rows: result.rows.slice(0, rows), rowCount: rows, truncated: true };
}

/** Onde uma célula de código roda, como o pipeline a enxerga. */
export type Engine = 'python' | 'local' | 'remote' | 'write';

/** Uma célula de código do notebook, como o pipeline a enxerga. */
export interface PipelineCell {
  /** O nome do nó: o objeto da célula que entra no pipeline. */
  name?: string;
  /** `python`, `local` (SQL no DuckDB do notebook), `remote` (SQL/comandos numa conexão) ou `write` (grava um nó numa tabela). */
  engine: Engine;
  source: string;
  /**
   * Os outros objetos que a célula criou na última execução (variáveis tabulares do Python, tabelas/views de um CREATE numa célula
   * Local): as outras células também os usam pelo nome.
   */
  objects?: string[];
}

/** Todos os nomes que uma célula oferece às outras: o nó e os objetos dela. */
export const namesOf = (cell: PipelineCell): string[] => [...(cell.name ? [cell.name] : []), ...(cell.objects ?? []).filter((o) => o.toLowerCase() !== cell.name?.toLowerCase())];

const CREATE_KINDS = new Set(['TABLE', 'VIEW']);
const CREATE_SKIP = new Set(['OR', 'REPLACE', 'TEMP', 'TEMPORARY', 'MATERIALIZED']);

/**
 * As tabelas e views que comandos SQL criam (`CREATE [OR REPLACE] [TEMP] TABLE|VIEW [IF NOT EXISTS] [main.]nome`): numa célula Local,
 * são os objetos da célula. Nome com outro esquema que não `main` fica de fora (não é um nome solto que outra célula cite).
 */
export function createdTables(statements: readonly string[]): string[] {
  const out: string[] = [];
  for (const sql of statements) {
    const toks = tokenize(sql).filter((tk) => tk.kind !== 'comment');
    if (toks[0]?.kind !== 'word' || toks[0].value.toUpperCase() !== 'CREATE') continue;
    let i = 1;
    while (toks[i]?.kind === 'word' && CREATE_SKIP.has(toks[i]!.value.toUpperCase())) i++;
    if (toks[i]?.kind !== 'word' || !CREATE_KINDS.has(toks[i]!.value.toUpperCase())) continue;
    i++;
    if (toks[i]?.value.toUpperCase() === 'IF' && toks[i + 1]?.value.toUpperCase() === 'NOT' && toks[i + 2]?.value.toUpperCase() === 'EXISTS') i += 3;
    const parts: string[] = [];
    while (toks[i] && (toks[i]!.kind === 'word' || toks[i]!.kind === 'quoted')) {
      parts.push(toks[i]!.value);
      if (toks[i + 1]?.kind === 'symbol' && toks[i + 1]!.value === '.') i += 2;
      else break;
    }
    const name = parts[parts.length - 1];
    if (name && (parts.length === 1 || parts[parts.length - 2]!.toLowerCase() === 'main') && !out.some((o) => o.toLowerCase() === name.toLowerCase())) out.push(name);
  }
  return out;
}

/** O nó que uma célula de gravação lê (a linha `from:`), se for um nome válido. */
function writeSource(source: string): { name: string; start: number; end: number } | undefined {
  const spec = parseWriteCell(source);
  return spec.from ? { name: spec.from.value, start: spec.from.start, end: spec.from.end } : undefined;
}

/** Os nomes (nós e objetos de outras células) que uma célula usa (células numa conexão não enxergam os outros; ela mesma não conta). */
export function dependenciesOf(cell: PipelineCell, all: readonly PipelineCell[]): string[] {
  if (cell.engine === 'remote') return [];
  const own = new Set(namesOf(cell).map((n) => n.toLowerCase()));
  const seen = new Set<string>();
  const names = all.flatMap((c) => (c === cell ? [] : namesOf(c))).filter((n) => {
    const k = n.toLowerCase();
    if (own.has(k) || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  if (cell.engine === 'write') {
    const from = writeSource(cell.source)?.name.toLowerCase();
    return names.filter((n) => n.toLowerCase() === from);
  }
  return cell.engine === 'python' ? pythonReferences(cell.source, names) : sqlReferences(cell.source, names);
}

/** Alguma outra célula usa o nó `name`? (decide se uma consulta numa conexão já traz tudo para o pipeline ao executar) */
export function isUsedDownstream(name: string, all: readonly PipelineCell[]): boolean {
  return all.some((c) => c.name?.toLowerCase() !== name.toLowerCase() && dependenciesOf(c, all).some((d) => d.toLowerCase() === name.toLowerCase()));
}

/** Uma troca de texto numa célula: [start, end) vira `text`. */
export interface TextChange {
  start: number;
  end: number;
  text: string;
}

/**
 * O que muda no texto de uma célula quando o nó `from` passa a se chamar `to` (`to` já validado: identificador simples). SQL: o nome
 * solto ou entre aspas; Python: o nome solto ou a string exata; gravação: a linha `from:`. Células numa conexão não citam nós.
 */
export function renameChanges(cell: PipelineCell, from: string, to: string): TextChange[] {
  if (cell.engine === 'remote') return [];
  if (cell.engine === 'write') {
    const src = writeSource(cell.source);
    return src && src.name.toLowerCase() === from.toLowerCase() ? [{ start: src.start, end: src.end, text: to }] : [];
  }
  if (cell.engine === 'python') return pythonSpans(cell.source, [from]).map((s) => ({ start: s.start, end: s.end, text: to }));
  return sqlSpans(cell.source, [from]).map((s) => ({ start: s.start, end: s.end, text: s.quoted ? quoteIdent(to) : to }));
}

/** Aplica trocas (que não se sobrepõem) a um texto. */
export function applyChanges(text: string, changes: readonly TextChange[]): string {
  let out = text;
  for (const c of [...changes].sort((a, b) => b.start - a.start)) out = out.slice(0, c.start) + c.text + out.slice(c.end);
  return out;
}
