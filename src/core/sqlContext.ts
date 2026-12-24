// ---------------------------------------------------------------------------------------------------------------------
// Onde o cursor está num texto SQL: o que o usuário está digitando e que tipo de nome faz sentido ali (tabela, coluna,
// membro de `alias.`...). Parte pura (sem rede, sem `vscode`): o autocomplete monta as sugestões em cima disto.
// ---------------------------------------------------------------------------------------------------------------------

export type TokenKind = 'word' | 'quoted' | 'string' | 'comment' | 'number' | 'symbol';

export interface Token {
  kind: TokenKind;
  /** Texto original, com aspas. */
  text: string;
  /** `word`: o próprio texto; `quoted`: o nome sem as aspas; demais: o texto. */
  value: string;
  start: number;
  end: number;
  /** String, comentário ou identificador entre aspas que não fecha antes do fim do texto. */
  open?: boolean;
}

export interface TokenizeOptions {
  /** SQL Server: `[nome]` é um identificador (em outros bancos `[` é índice de array). */
  brackets?: boolean;
  /** MySQL: `\'` não encerra a string. */
  backslashEscapes?: boolean;
  /** MySQL: `#` começa um comentário até o fim da linha. */
  hashComments?: boolean;
  /** `false` onde `$$` não abre um texto: no MySQL ele costuma ser a marca de `DELIMITER $$`. */
  dollarQuotes?: boolean;
}

const WORD = /[\p{L}_][\p{L}\p{N}_$]*/uy;
const NUMBER = /\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const DOLLAR_TAG = /\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/uy;

/** Quebra o texto em fichas. Nunca falha: o que não fecha vira uma ficha `open` até o fim. */
export function tokenize(text: string, options: TokenizeOptions = {}): Token[] {
  const out: Token[] = [];
  const n = text.length;
  let i = 0;
  const push = (kind: TokenKind, start: number, end: number, value: string, open?: boolean) =>
    out.push({ kind, text: text.slice(start, end), value, start, end, ...(open ? { open: true } : {}) });

  /** Lê de `i` (na abertura) até o fechamento, tratando o fechamento dobrado como escape. Devolve [fim, conteúdo, fechou]. */
  const readUntil = (open: number, close: string, backslash: boolean): [number, string, boolean] => {
    let j = open + 1;
    let content = '';
    while (j < n) {
      const c = text[j]!;
      if (backslash && c === '\\' && j + 1 < n) {
        content += text[j + 1];
        j += 2;
      } else if (c === close) {
        if (text[j + 1] === close) {
          content += close;
          j += 2;
        } else return [j + 1, content, true];
      } else {
        content += c;
        j++;
      }
    }
    return [n, content, false];
  };

  while (i < n) {
    const c = text[i]!;
    if (/\s/.test(c)) {
      i++;
    } else if ((c === '-' && text[i + 1] === '-') || (c === '#' && options.hashComments)) {
      let j = i;
      while (j < n && text[j] !== '\n') j++;
      push('comment', i, j, text.slice(i, j));
      i = j;
    } else if (c === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      const end = close < 0 ? n : close + 2;
      push('comment', i, end, text.slice(i, end), close < 0);
      i = end;
    } else if (c === "'") {
      // E'...' (PostgreSQL) aceita `\'`; r'...' (Databricks) não
      const before = out[out.length - 1];
      const prefix = before?.kind === 'word' && before.end === i ? before.text.toLowerCase() : '';
      const [end, content, closed] = readUntil(i, "'", prefix === 'e' || (options.backslashEscapes === true && prefix !== 'r'));
      push('string', i, end, content, !closed);
      i = end;
    } else if (c === '"' || c === '`') {
      const [end, content, closed] = readUntil(i, c, c === '"' && options.backslashEscapes === true);
      push('quoted', i, end, content, !closed);
      i = end;
    } else if (c === '[' && options.brackets) {
      const [end, content, closed] = readUntil(i, ']', false);
      push('quoted', i, end, content, !closed);
      i = end;
    } else if (c === '$' && options.dollarQuotes !== false) {
      DOLLAR_TAG.lastIndex = i;
      const tag = DOLLAR_TAG.exec(text);
      if (tag) {
        const close = text.indexOf(tag[0], i + tag[0].length);
        const end = close < 0 ? n : close + tag[0].length;
        push('string', i, end, text.slice(i + tag[0].length, close < 0 ? n : close), close < 0);
        i = end;
      } else {
        push('symbol', i, i + 1, c);
        i++;
      }
    } else if (/\d/.test(c)) {
      NUMBER.lastIndex = i;
      const m = NUMBER.exec(text)!;
      push('number', i, i + m[0].length, m[0]);
      i += m[0].length;
    } else {
      WORD.lastIndex = i;
      const m = WORD.exec(text);
      if (m) {
        push('word', i, i + m[0].length, m[0]);
        i += m[0].length;
      } else {
        push('symbol', i, i + 1, c);
        i++;
      }
    }
  }
  return out;
}

/** Uma tabela citada no comando: `public.users u` → { parts: ['public','users'], alias: 'u' }. */
export interface TableRef {
  parts: string[];
  alias?: string;
}

export type ContextKind =
  /** Dentro de string/comentário, ou onde nada faz sentido (nome de alias novo, número...). */
  | 'none'
  /** Começo de um comando. */
  | 'start'
  /** Nome de tabela/view (ou esquema/banco que leva a uma). */
  | 'table'
  /** Nome de coluna (ou de uma tabela/alias do comando, para escrever `alias.coluna`). */
  | 'column'
  /** Depois de `qualificador.`. */
  | 'member'
  /** Tipo de dado: coluna de CREATE TABLE, parâmetro, CAST(x AS |, x::|. */
  | 'type'
  /** Na definição de uma tabela, onde cabe uma restrição (PRIMARY KEY, NOT NULL...). */
  | 'constraint'
  /** Procedimento, depois de CALL ou EXEC. */
  | 'procedure'
  /** Palavra-chave. */
  | 'keyword';

export interface SqlContext {
  kind: ContextKind;
  /** O que já foi digitado da palavra sob o cursor (sem aspas). */
  prefix: string;
  /** Trecho a substituir ao aceitar uma sugestão. */
  from: number;
  to: number;
  /** O usuário já abriu aspas (`"`, `` ` `` ou `[`): a sugestão entra com o par completo. */
  quote?: string;
  /** `a.b.|` → ['a','b']. */
  qualifier: string[];
  /** Tabelas citadas no comando em que está o cursor. */
  tables: TableRef[];
  /** `INSERT INTO t (|`: a lista de colunas é de `t`. */
  intoTable?: TableRef;
  /** `member`: o que se esperava ali sem o qualificador (`FROM dbo.|` é uma tabela; `EXEC dbo.|`, um procedimento). */
  expects?: 'table' | 'column' | 'procedure';
  /** As palavras logo antes do cursor (até três, em maiúsculas), para completar nomes compostos: `CREATE UNIQUE |` → INDEX. */
  lead: string[];
}

/** Palavras que, vindas antes do cursor, mostram em que parte do comando ele está. */
const TABLE_CLAUSES = new Set(['FROM', 'JOIN', 'INTO', 'UPDATE', 'TABLE', 'TRUNCATE', 'VIEW', 'REFERENCES']);
const COLUMN_CLAUSES = new Set(['SELECT', 'WHERE', 'ON', 'AND', 'OR', 'HAVING', 'BY', 'SET', 'WHEN', 'THEN', 'ELSE', 'CASE', 'RETURNING', 'USING', 'DISTINCT']);
/** Depois destas só cabem palavras-chave (ou nada). */
const KEYWORD_AFTER = new Set(['ORDER', 'GROUP', 'LIMIT', 'OFFSET', 'VALUES', 'UNION', 'ALL', 'INTERSECT', 'EXCEPT', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'OUTER', 'NATURAL', 'FETCH', 'TOP']);
/** Palavras que se comportam como valor (o que vem depois é operador/palavra-chave). */
const OPERAND_WORDS = new Set(['NULL', 'TRUE', 'FALSE', 'END', 'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'CURRENT_USER']);
/** Vindos depois do nome da tabela numa lista FROM, estes NÃO são apelido. */
export const RESERVED = new Set(
  (
    'ADD ALL ALTER AND ANY AS ASC BETWEEN BY CASE CHECK COLUMN CONSTRAINT CREATE CROSS DEFAULT DELETE DESC DISTINCT DROP ELSE END EXCEPT EXISTS FETCH FOR FOREIGN FROM FULL GROUP HAVING IN INDEX INNER INSERT INTERSECT INTO IS JOIN KEY LEFT LIKE LIMIT NATURAL NOT NULL OFFSET ON OR ORDER OUTER PRIMARY REFERENCES RETURNING RIGHT SELECT SET TABLE THEN TO TOP UNION UNIQUE UPDATE USING VALUES VIEW WHEN WHERE WINDOW WITH'
  ).split(' '),
);

const isNameToken = (t: Token | undefined): t is Token => !!t && (t.kind === 'word' || t.kind === 'quoted');
const upper = (t: Token | undefined): string => (t && t.kind === 'word' ? t.value.toUpperCase() : '');
const isSymbol = (t: Token | undefined, s: string): boolean => !!t && t.kind === 'symbol' && t.text === s;

/** Lê `a.b.c` a partir de `i` (para a frente). Devolve as partes e o índice seguinte. */
function readChain(toks: Token[], i: number): { parts: string[]; next: number } {
  const parts: string[] = [];
  let j = i;
  while (isNameToken(toks[j])) {
    parts.push(toks[j]!.value);
    j++;
    if (isSymbol(toks[j], '.') && isNameToken(toks[j + 1])) j++;
    else break;
  }
  return { parts, next: j };
}

/** Lê `a.b.c` terminando em `end` (para trás). Devolve as partes e o índice da primeira ficha da cadeia. */
function readChainBack(toks: Token[], end: number): { parts: string[]; first: number } {
  const parts: string[] = [];
  let j = end;
  while (j >= 0 && isNameToken(toks[j])) {
    parts.unshift(toks[j]!.value);
    if (j >= 2 && isSymbol(toks[j - 1], '.') && isNameToken(toks[j - 2])) j -= 2;
    else break;
  }
  return { parts, first: j };
}

/** As tabelas citadas em FROM/JOIN/UPDATE/INTO/TABLE, com apelido. */
export function extractTables(toks: Token[]): TableRef[] {
  const found: TableRef[] = [];
  for (let i = 0; i < toks.length; i++) {
    const intro = upper(toks[i]);
    if (!(intro === 'FROM' || intro === 'JOIN' || intro === 'UPDATE' || intro === 'INTO' || intro === 'TABLE')) continue;
    let j = i + 1;
    for (;;) {
      if (upper(toks[j]) === 'ONLY') j++;
      if (upper(toks[j]) === 'IF' && upper(toks[j + 1]) === 'EXISTS') j += 2;
      if (isSymbol(toks[j], '(')) {
        // subconsulta: não dá para saber as colunas; só pula até o fecho (e o apelido).
        let depth = 0;
        for (; j < toks.length; j++) {
          if (isSymbol(toks[j], '(')) depth++;
          else if (isSymbol(toks[j], ')') && --depth === 0) {
            j++;
            break;
          }
        }
      } else {
        const chain = readChain(toks, j);
        if (chain.parts.length === 0) break;
        j = chain.next;
        const ref: TableRef = { parts: chain.parts };
        if (upper(toks[j]) === 'AS' && isNameToken(toks[j + 1])) {
          ref.alias = toks[j + 1]!.value;
          j += 2;
        } else if (isNameToken(toks[j]) && !(toks[j]!.kind === 'word' && RESERVED.has(upper(toks[j])))) {
          ref.alias = toks[j]!.value;
          j++;
        }
        found.push(ref);
      }
      // `FROM a, b`: só no FROM (e UPDATE do MySQL) a vírgula continua a lista de tabelas.
      if ((intro === 'FROM' || intro === 'UPDATE') && isSymbol(toks[j], ',')) {
        j++;
        continue;
      }
      break;
    }
  }
  return found;
}

interface ClauseScan {
  clause?: string;
  /** Cursor logo depois de `(` que ainda não fechou, e o que vem antes dele. */
  open?: { owner?: Token; ownerIndex: number };
}

/** Vai do cursor para trás atrás da palavra que define o trecho do comando. */
function scanClause(before: Token[]): ClauseScan {
  let depth = 0;
  for (let j = before.length - 1; j >= 0; j--) {
    const t = before[j]!;
    if (t.kind === 'symbol') {
      if (t.text === ')') depth++;
      else if (t.text === '(') {
        if (depth > 0) depth--;
        else {
          const owner = before[j - 1];
          const u = upper(owner);
          // Parênteses de uma lista de colunas (INSERT INTO t (..., JOIN .. USING (...)) mandam no que vem dentro;
          // os de IN (...), funções, subconsultas são transparentes: vale a palavra que vem antes.
          if (u === 'USING') return { clause: 'USING' };
          if (isNameToken(owner) && !(owner.kind === 'word' && RESERVED.has(u))) {
            const chain = readChainBack(before, j - 1);
            const lead = upper(before[chain.first - 1]);
            if (lead === 'INTO' || lead === 'TABLE') return { open: { owner, ownerIndex: j - 1 } };
          }
        }
      }
      continue;
    }
    if (depth > 0 || t.kind !== 'word') continue;
    const u = t.value.toUpperCase();
    if (TABLE_CLAUSES.has(u) || COLUMN_CLAUSES.has(u)) return { clause: u };
  }
  return {};
}

const NONE: SqlContext = { kind: 'none', prefix: '', from: 0, to: 0, qualifier: [], tables: [], lead: [] };

/** O parêntese ainda aberto mais próximo do fim de `toks` (índice de `(`), ou -1. */
function openParen(toks: Token[]): number {
  let depth = 0;
  for (let j = toks.length - 1; j >= 0; j--) {
    if (isSymbol(toks[j], ')')) depth++;
    else if (isSymbol(toks[j], '(') && depth-- === 0) return j;
  }
  return -1;
}

/** O que há entre o último separador (`(` em `open`, ou uma vírgula do mesmo nível) e o cursor. */
function lastItem(toks: Token[], open: number): Token[] {
  let depth = 0;
  for (let j = toks.length - 1; j > open; j--) {
    if (isSymbol(toks[j], ')')) depth++;
    else if (isSymbol(toks[j], '(')) depth--;
    else if (depth === 0 && isSymbol(toks[j], ',')) return toks.slice(j + 1);
  }
  return toks.slice(open + 1);
}

const DOLLAR_BODY = /^\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/u;

/**
 * O corpo de uma rotina entre `$$` é, para o banco, um texto; para quem escreve, é SQL. Se `offset` está em um corpo
 * (`AS $$ ... $$`, `DO $$ ... $$`), devolve onde ele começa e termina.
 */
export function dollarBody(toks: Token[], offset: number): { start: number; end: number } | undefined {
  for (const [i, t] of toks.entries()) {
    if (t.kind !== 'string' || t.start >= offset) continue;
    const tag = DOLLAR_BODY.exec(t.text)?.[0];
    if (!tag) continue;
    const start = t.start + tag.length;
    const end = t.open ? t.end : t.end - tag.length;
    if (offset < start || offset > end) continue;
    const before = toks.slice(0, i).filter((x) => x.kind !== 'comment');
    const prev = upper(before[before.length - 1]);
    return prev === 'AS' || prev === 'DO' || upper(before[before.length - 2]) === 'LANGUAGE' ? { start, end } : undefined;
  }
  return undefined;
}

/** Palavras que, no começo de um item de CREATE TABLE (...), abrem uma restrição em vez de dar nome a uma coluna. */
const CONSTRAINT_WORDS = new Set(['CONSTRAINT', 'PRIMARY', 'FOREIGN', 'UNIQUE', 'CHECK', 'INDEX', 'KEY', 'EXCLUDE', 'LIKE']);
const ROUTINE_WORDS = new Set(['FUNCTION', 'PROCEDURE', 'PROC']);
const PARAM_MODES = new Set(['IN', 'OUT', 'INOUT', 'VARIADIC']);

type Place = { kind: ContextKind; intoTable?: TableRef };

/**
 * Lugares que se reconhecem pelo que está em volta, antes da regra geral das cláusulas: tipos, restrições, parâmetros de uma
 * rotina, procedimento depois de CALL/EXEC, começo do corpo.
 */
function specialPlace(before: Token[], options: TokenizeOptions): Place | undefined {
  const n = before.length;
  const prev = before[n - 1];
  const prevU = upper(prev);
  const first = upper(before[0]);

  if (prevU === 'CALL' || prevU === 'EXEC' || prevU === 'EXECUTE') return { kind: 'procedure' };
  if (prevU === 'RETURNS') return { kind: 'type' };
  // x::|
  if (isSymbol(prev, ':') && isSymbol(before[n - 2], ':') && before[n - 2]!.end === prev!.start) return { kind: 'type' };
  if (prevU === 'DEFAULT') return { kind: 'column' };
  // IS |  IS NOT |: NULL; CREATE OR |: REPLACE
  if ((prevU === 'OR' && first === 'CREATE' && n === 2) || prevU === 'IS' || (prevU === 'NOT' && upper(before[n - 2]) === 'IS')) return { kind: 'keyword' };
  if (prevU === 'BEGIN' || prevU === 'LOOP' || prevU === 'DO') return { kind: 'start' };
  if (prevU === 'THEN') {
    // IF ... THEN | começa um comando; CASE WHEN ... THEN | é um valor
    for (let j = n - 2; j >= 0; j--) {
      const u = upper(before[j]);
      if (u === 'CASE' || u === 'WHEN') break;
      if (u === 'IF' || u === 'ELSIF' || u === 'ELSEIF') return { kind: 'start' };
    }
  }

  const open = openParen(before);
  const owner = open > 0 ? before[open - 1] : undefined;
  const ownerU = upper(owner);
  if (prevU === 'AS') {
    if (ownerU === 'CAST' || ownerU === 'TRY_CAST') return { kind: 'type' };
    // CREATE VIEW v AS |, CREATE PROCEDURE p AS |
    if (open < 0 && (first === 'CREATE' || first === 'ALTER')) return { kind: 'start' };
    return undefined;
  }
  if (options.brackets && prev === before[open] && (ownerU === 'CONVERT' || ownerU === 'TRY_CONVERT')) return { kind: 'type' };

  // DECLARE @x |   DECLARE x |
  if (prev && isNameToken(prev)) {
    const at = isSymbol(before[n - 2], '@') ? n - 3 : n - 2;
    if (upper(before[at]) === 'DECLARE') return { kind: 'type' };
    // CREATE PROCEDURE p @a |, @b |
    if (at < n - 2 && open < 0 && (first === 'CREATE' || first === 'ALTER') && before.some((t) => ROUTINE_WORDS.has(upper(t))) && !before.some((t) => upper(t) === 'AS')) return { kind: 'type' };
  }

  // ALTER TABLE t ADD [COLUMN] c |   ALTER TABLE t DROP COLUMN |
  if (first === 'ALTER' && upper(before[1]) === 'TABLE' && open < 0) {
    const chain = readChain(before, 2);
    const verb = prevU === 'COLUMN' ? upper(before[n - 2]) : '';
    if (chain.parts.length > 0 && (verb === 'DROP' || verb === 'ALTER' || verb === 'RENAME' || verb === 'MODIFY')) return { kind: 'column', intoTable: { parts: chain.parts } };
    if (prevU === 'COLUMN') return { kind: 'none' };
    const lead = upper(before[n - 2]);
    const isNew = isNameToken(prev) && !CONSTRAINT_WORDS.has(prevU) && prevU !== 'COLUMN';
    if (isNew && n - 2 >= chain.next && (lead === 'COLUMN' || lead === 'ADD' || lead === 'MODIFY')) return { kind: 'type' };
  }

  if (open > 0) {
    if (ownerU === 'CHECK') return { kind: 'column' };
    if (ownerU === 'KEY' || ownerU === 'UNIQUE') return { kind: 'none' };
    if (isNameToken(owner)) {
      const chain = readChainBack(before, open - 1);
      let k = chain.first - 1;
      if (upper(before[k]) === 'REFERENCES') return { kind: 'column', intoTable: { parts: chain.parts } };
      if (upper(before[k]) === 'EXISTS' && upper(before[k - 1]) === 'NOT' && upper(before[k - 2]) === 'IF') k -= 3;
      const what = upper(before[k]);
      const item = lastItem(before, open);
      if (what === 'TABLE' && first === 'CREATE') {
        if (prevU === 'REFERENCES') return { kind: 'table' };
        if (upper(item[0]) === 'CONSTRAINT' && item.length < 2) return { kind: 'none' };
        return { kind: item.length === 1 && isNameToken(item[0]) && !CONSTRAINT_WORDS.has(upper(item[0])) ? 'type' : 'constraint' };
      }
      if (ROUTINE_WORDS.has(what)) {
        const words = item.filter((t) => !PARAM_MODES.has(upper(t)) && !isSymbol(t, '@'));
        return { kind: words.length === 1 && isNameToken(words[0]) ? 'type' : 'none' };
      }
    }
  }
  return undefined;
}

/**
 * Analisa o comando que contém `offset` (a posição do cursor) e diz o que sugerir.
 * Não resolve nomes: só devolve o que foi escrito (qualificador, tabelas citadas); o catálogo resolve.
 */
export function analyzeSql(text: string, offset: number, options: TokenizeOptions = {}): SqlContext {
  const all = tokenize(text, options);

  // O corpo de uma rotina entre $$ é analisado como um texto SQL à parte.
  const body = dollarBody(all, offset);
  if (body) {
    const inner = analyzeSql(text.slice(body.start, body.end), offset - body.start, options);
    return { ...inner, from: inner.from + body.start, to: inner.to + body.start };
  }

  // Dentro de string ou comentário não se sugere nada.
  for (const t of all) {
    if (t.kind !== 'string' && t.kind !== 'comment') continue;
    const lineComment = t.kind === 'comment' && t.text.startsWith('--');
    const inside = t.open ? offset > t.start : lineComment ? offset > t.start && offset <= t.end : offset > t.start && offset < t.end;
    if (inside) return { ...NONE, from: offset, to: offset };
  }

  // O comando é o trecho entre `;`.
  let lo = 0;
  let hi = all.length;
  for (let k = 0; k < all.length; k++) {
    const t = all[k]!;
    if (t.kind === 'symbol' && t.text === ';') {
      if (t.end <= offset) lo = k + 1;
      else if (t.start >= offset) {
        hi = k;
        break;
      }
    }
  }
  let toks = all.slice(lo, hi).filter((t) => t.kind !== 'comment');
  // `DELIMITER $$` ocupa a linha inteira e não faz parte do comando que vem depois.
  if (upper(toks[0]) === 'DELIMITER' && offset > toks[0]!.end) {
    const eol = text.indexOf('\n', toks[0]!.end);
    if (eol < 0 || offset <= eol) return { ...NONE, from: offset, to: offset };
    toks = toks.filter((t) => t.start > eol);
  }

  // A palavra sob o cursor (se houver): o que já foi digitado.
  let cur: Token | undefined;
  for (const t of toks) {
    if (t.kind === 'word' || t.kind === 'number') {
      if (t.start < offset && offset <= t.end) cur = t;
    } else if (t.kind === 'quoted') {
      if (t.start < offset && (t.open ? offset <= t.end : offset < t.end)) cur = t;
    }
  }
  if (cur?.kind === 'number') return { ...NONE, from: offset, to: offset };

  const curIndex = cur ? toks.indexOf(cur) : toks.findIndex((t) => t.start >= offset);
  const before = toks.slice(0, curIndex < 0 ? toks.length : curIndex);
  const prev = before[before.length - 1];

  let prefix = '';
  let from = offset;
  let to = offset;
  let quote: string | undefined;
  if (cur) {
    from = cur.start;
    to = cur.end;
    if (cur.kind === 'quoted') {
      quote = cur.text[0];
      prefix = cur.text.slice(1, offset - cur.start);
    } else prefix = cur.text.slice(0, offset - cur.start);
  }
  const lead: string[] = [];
  for (let j = before.length - 1; j >= 0 && lead.length < 3 && before[j]!.kind === 'word'; j--) lead.unshift(upper(before[j]));
  const base = { prefix, from, to, ...(quote ? { quote } : {}), qualifier: [] as string[], tables: extractTables(toks), lead };

  // `a.b.|`
  if (isSymbol(prev, '.')) {
    const chain = readChainBack(before, before.length - 2);
    if (chain.parts.length === 0) return { ...base, kind: 'none' };
    const place = placeOf(before.slice(0, chain.first), options).kind;
    return { ...base, kind: 'member', qualifier: chain.parts, expects: place === 'table' || place === 'procedure' ? place : 'column' };
  }
  return { ...base, ...placeOf(before, options) };
}

/** Que tipo de nome cabe depois de `before` (as fichas do comando até o cursor). */
function placeOf(before: Token[], options: TokenizeOptions): Place {
  if (before.length === 0) return { kind: 'start' };
  const prev = before[before.length - 1];
  const prevU = upper(prev);
  const special = specialPlace(before, options);
  if (special) return special;
  // Nome novo de apelido/coluna que se está criando: nada a sugerir.
  if (prevU === 'AS') return { kind: 'none' };

  const { clause, open } = scanClause(before);
  const prevIsOperand =
    !!prev &&
    (prev.kind === 'number' ||
      prev.kind === 'string' ||
      prev.kind === 'quoted' ||
      isSymbol(prev, ')') ||
      (prev.kind === 'word' && (OPERAND_WORDS.has(prevU) || !(RESERVED.has(prevU) || TABLE_CLAUSES.has(prevU) || COLUMN_CLAUSES.has(prevU) || KEYWORD_AFTER.has(prevU)))));

  if (open) {
    const chain = readChainBack(before, open.ownerIndex);
    // Só `INSERT INTO t (` lista colunas de `t`; `CREATE TABLE t (` define colunas novas.
    if (upper(before[chain.first - 1]) === 'INTO') {
      return { kind: 'column', intoTable: { parts: chain.parts } };
    }
    return { kind: 'none' };
  }

  if (KEYWORD_AFTER.has(prevU)) return { kind: 'keyword' };
  if (!clause) return { kind: 'keyword' };
  if (TABLE_CLAUSES.has(clause)) {
    const accepts = isSymbol(prev, ',') || TABLE_CLAUSES.has(prevU) || prevU === 'EXISTS' || prevU === 'ONLY';
    return { kind: accepts ? 'table' : 'keyword' };
  }
  return { kind: prevIsOperand ? 'keyword' : 'column' };
}
