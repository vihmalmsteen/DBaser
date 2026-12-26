import { isAbsolute, relative, resolve } from 'node:path';
import { t } from './i18n';
import { NODE_NAME } from './notebook';
import { pythonBindings, pythonDefinitions } from './pythonSource';
import { splitStatements } from './sql';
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
 * Os nomes (de `names`) que uma célula Python usa de fora. Um nome que ela mesma define antes de usar não conta: em
 * `df = pd.read_csv(...)` seguido de `df`, o `df` é dela, mesmo que outra célula tenha um nó com esse nome; em `df = df.dropna()` conta.
 */
export function pythonReads(code: string, names: Iterable<string>): string[] {
  const first = new Map<string, { start: number; end: number; targets: [number, number][] }>();
  for (const b of pythonBindings(code)) for (const n of b.names) if (!first.has(n)) first.set(n, b);
  const outside = (s: NameSpan): boolean => {
    const own = first.get(s.name);
    if (!own) return true;
    // `dbaser.table("vendas")` pede o nó do pipeline, qualquer que seja a variável; outra string igual ao nome (`df["vendas"]`) é só texto
    if (s.quoted) return /\btable\(\s*[rRuUbB]{0,2}["']{1,3}$/.test(code.slice(0, s.start));
    return s.start < own.end && !own.targets.some(([a, z]) => s.start >= a && s.end <= z);
  };
  return [...new Set(pythonSpans(code, names).filter(outside).map((s) => s.name))];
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

/** A pasta do projeto no começo de um caminho, como nas configurações do VS Code. */
export const WORKSPACE_FOLDER = '${workspaceFolder}';
const FROM_WORKSPACE = /^\$\{workspaceFolder\}(?=$|[\\/])/;

/**
 * O arquivo de um caminho escrito numa célula: `${workspaceFolder}/...` parte da pasta do projeto; relativo, da pasta do notebook
 * (`baseDir`). `undefined`: a pasta de que ele parte não existe (notebook não salvo, nenhuma pasta aberta).
 */
export function resolvePath(path: string, baseDir: string | undefined, workspace: string | undefined): string | undefined {
  if (FROM_WORKSPACE.test(path)) return workspace && resolve(workspace, `.${path.slice(WORKSPACE_FOLDER.length)}`);
  if (isAbsolute(path)) return path;
  return baseDir && resolve(baseDir, path);
}

/** Como escrever um arquivo numa célula, para o notebook funcionar em outro computador: a partir do projeto, da pasta do notebook, ou inteiro. */
export function portablePath(file: string, baseDir: string | undefined, workspace: string | undefined): string {
  const inside = (dir: string | undefined): string | undefined => {
    const rel = dir ? relative(dir, file) : '';
    return rel && !/^\.\.(?:$|[\\/])/.test(rel) && !isAbsolute(rel) ? rel.replace(/\\/g, '/') : undefined;
  };
  const fromWorkspace = inside(workspace);
  return fromWorkspace !== undefined ? `${WORKSPACE_FOLDER}/${fromWorkspace}` : (inside(baseDir) ?? file);
}

/** Os caminhos `'${workspaceFolder}/...'` de um comando SQL (ler ou gravar), com a pasta do projeto no lugar. */
export function expandWorkspace(sql: string, workspace: string | undefined): string {
  if (!sql.includes(WORKSPACE_FOLDER)) return sql;
  const paths = tokenize(sql).filter((tk) => (tk.kind === 'string' || tk.kind === 'quoted') && !tk.open && FROM_WORKSPACE.test(tk.text.slice(1)));
  if (paths.length > 0 && !workspace) throw new Error(t('Open the project folder in VS Code to use {0}.', WORKSPACE_FOLDER));
  let out = sql;
  for (const tk of paths.reverse()) {
    const quote = tk.text[0]!;
    const folder = workspace!.replace(/\\/g, '/').replace(/\/$/, '').replaceAll(quote, quote + quote);
    out = out.slice(0, tk.start + 1) + folder + out.slice(tk.start + 1 + WORKSPACE_FOLDER.length);
  }
  return out;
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

const has = (list: readonly string[], name: string): boolean => list.some((n) => n.toLowerCase() === name.toLowerCase());

/** As definições de um código Python, guardadas: o grafo e a barra de status perguntam de novo a cada mudança do notebook. */
const definitions = new Map<string, string[]>();
function definitionsOf(source: string): string[] {
  let found = definitions.get(source);
  if (!found) {
    if (definitions.size >= 500) definitions.clear();
    definitions.set(source, (found = pythonDefinitions(source)));
  }
  return found;
}

/**
 * A célula deixa algo com este nome para `reader`: o nó, um objeto dela ou uma variável que o código Python define. Para o SQL e a
 * gravação, a variável de uma célula que já rodou só conta se for uma tabela (um objeto).
 */
function gives(cell: PipelineCell, name: string, reader: PipelineCell): boolean {
  if (has(namesOf(cell), name)) return true;
  return cell.engine === 'python' && (reader.engine === 'python' || cell.objects === undefined) && has(definitionsOf(cell.source), name);
}

/**
 * De que célula `reader` recebe o que tem este nome. O mesmo nome pode estar em várias (uma célula Python que lê o nó `vendas` e guarda o
 * resultado em `vendas`): vale a mais recente antes de quem lê; sem nenhuma antes, a que tem o nó.
 */
export function producerOf<C extends PipelineCell>(name: string, reader: C, all: readonly C[]): C | undefined {
  const at = all.indexOf(reader);
  let before: C | undefined;
  let after: C | undefined;
  for (const [i, c] of all.entries()) {
    if (c === reader || !gives(c, name, reader)) continue;
    if (i < at) before = c;
    else if (!after || (after.name?.toLowerCase() !== name.toLowerCase() && c.name?.toLowerCase() === name.toLowerCase())) after = c;
  }
  return before ?? after;
}

/** O que uma célula Local lê dos nomes que ela mesma cria: em `CREATE TABLE t AS SELECT * FROM t`, o `t` lido é o de outra célula. */
function sqlReadsFirst(source: string, name: string): boolean {
  for (const { text } of splitStatements(source)) {
    const cited = sqlSpans(text, [name]).length;
    if (cited === 0 || /^\s*drop\b/i.test(text)) continue;
    return !has(createdTables([text]), name) || cited > 1;
  }
  return false;
}

/** O que uma célula usa das outras (células numa conexão não enxergam as outras) e de qual delas vem. */
export function sourcesOf<C extends PipelineCell>(cell: C, all: readonly C[]): { name: string; from: C }[] {
  if (cell.engine === 'remote') return [];
  // um nome que a célula também cria só vem de fora se há uma célula antes que o deixou
  const own = [...namesOf(cell), ...(cell.engine === 'python' ? definitionsOf(cell.source) : [])];
  const at = all.indexOf(cell);
  const names = new Map<string, string>();
  for (const c of all) if (c !== cell) for (const n of namesOf(c)) if (!names.has(n.toLowerCase())) names.set(n.toLowerCase(), n);
  for (const [key, n] of names) if (has(own, n) && !all.some((c, i) => i < at && gives(c, n, cell))) names.delete(key);
  const list = [...names.values()];
  let read: string[];
  if (cell.engine === 'write') {
    const from = writeSource(cell.source)?.name.toLowerCase();
    read = list.filter((n) => n.toLowerCase() === from);
  } else if (cell.engine === 'python') read = pythonReads(cell.source, list);
  else read = sqlReferences(cell.source, list).filter((n) => !has(own, n) || sqlReadsFirst(cell.source, n));
  return read.map((name) => ({ name, from: producerOf(name, cell, all)! }));
}

/** Os nomes (nós e objetos de outras células) que uma célula usa. */
export const dependenciesOf = (cell: PipelineCell, all: readonly PipelineCell[]): string[] => sourcesOf(cell, all).map((s) => s.name);

/** A célula muda ou refaz, com o mesmo nome, algo que lê de outra: tem que partir sempre do original, e não do que ela deixou da outra vez. */
export function remakes(cell: PipelineCell, name: string): boolean {
  return has(cell.objects ?? [], name) || (cell.engine === 'python' && has(definitionsOf(cell.source), name));
}

/** A célula Python cria este nome sem ler o que ele tinha antes. */
export const onlyMakes = (cell: PipelineCell, name: string): boolean => has(definitionsOf(cell.source), name) && pythonReads(cell.source, [name]).length === 0;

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
