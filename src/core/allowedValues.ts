import type { TableColumn } from './types';

// ---------------------------------------------------------------------------------------------------------------------
// Valores permitidos de uma coluna: os de um tipo ENUM, ou os de uma restrição CHECK que só deixa a coluna ser um de uma
// lista (`status IN ('a','b')`, `status = 'a' OR status = 'b'`, `status = ANY (ARRAY['a','b'])`). Ao editar a célula, a
// grade oferece esses valores numa lista. Puro e CONSERVADOR: expressão fora desses formatos é ignorada (a coluna segue
// aceitando texto livre e quem valida é o banco). Os formatos são os que os bancos devolvem de verdade (conferidos nos
// contêineres de teste): PostgreSQL reescreve `IN` como `= ANY (ARRAY[...])` com conversões (`'a'::text`); SQL Server, como
// cadeia de `OR` com `[col]` e números entre parênteses; MySQL põe introdutor de charset (`_utf8mb4'a'`) e, no
// information_schema, ainda escapa as aspas mais uma vez (`\'a\'`).
// ---------------------------------------------------------------------------------------------------------------------

type Tok =
  | { k: 'str'; v: string }
  | { k: 'num'; v: string }
  | { k: 'id'; v: string; quoted: boolean }
  | { k: 'op'; v: string };

export interface ParseOptions {
  /** Barra invertida escapa dentro de '...' (MySQL/MariaDB). Nos outros, só as aspas dobradas. */
  backslash?: boolean;
}

const KEYWORDS = new Set(['and', 'or', 'not', 'in', 'is', 'null', 'any', 'some', 'array', 'check', 'constraint', 'collate']);
const isWord = (t: Tok | undefined, w: string): boolean => !!t && t.k === 'id' && !t.quoted && t.v.toLowerCase() === w;
const isOp = (t: Tok | undefined, o: string): boolean => !!t && t.k === 'op' && t.v === o;

/** Lê uma string entre aspas simples a partir de `i` (na aspa). Devolve o valor e onde ela termina. */
function readString(src: string, i: number, backslash: boolean): { v: string; end: number } {
  let out = '';
  let j = i + 1;
  while (j < src.length) {
    const ch = src[j]!;
    if (ch === "'") {
      if (src[j + 1] === "'") { out += "'"; j += 2; continue; }
      return { v: out, end: j + 1 };
    }
    if (ch === '\\' && backslash && j + 1 < src.length) {
      const n = src[j + 1]!;
      out += n === 'n' ? '\n' : n === 't' ? '\t' : n === 'r' ? '\r' : n === '0' ? '\0' : n;
      j += 2;
      continue;
    }
    out += ch;
    j++;
  }
  throw new Error('unterminated string');
}

function tokenize(src: string, opts: ParseOptions = {}): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '-' && src[i + 1] === '-') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (ch === '/' && src[i + 1] === '*') { const end = src.indexOf('*/', i + 2); i = end < 0 ? src.length : end + 2; continue; }
    if (ch === "'") {
      const s = readString(src, i, !!opts.backslash);
      out.push({ k: 'str', v: s.v });
      i = s.end;
      continue;
    }
    if (ch === '"' || ch === '`') {
      let v = '';
      let j = i + 1;
      for (;;) {
        if (j >= src.length) throw new Error('unterminated identifier');
        if (src[j] === ch) { if (src[j + 1] === ch) { v += ch; j += 2; continue; } break; }
        v += src[j++];
      }
      out.push({ k: 'id', v, quoted: true });
      i = j + 1;
      continue;
    }
    if (ch === '[') {
      // [coluna] do SQL Server; mas ARRAY[...] e text[] (PostgreSQL) são colchetes de verdade
      const close = src.indexOf(']', i + 1);
      const inner = close < 0 ? '' : src.slice(i + 1, close);
      if (!isWord(out[out.length - 1], 'array') && inner.length > 0 && !/['"\[]/.test(inner) && !/^[\d\s,.+-]*$/.test(inner)) {
        out.push({ k: 'id', v: inner, quoted: true });
        i = close + 1;
        continue;
      }
      out.push({ k: 'op', v: '[' });
      i++;
      continue;
    }
    const num = /^(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i, i + 64));
    if (num) { out.push({ k: 'num', v: num[0] }); i += num[0].length; continue; }
    const word = /^[A-Za-z_\u0080-￿][\w$\u0080-￿]*/.exec(src.slice(i, i + 256));
    if (word) {
      const w = word[0];
      const next = src[i + w.length];
      // N'...' (SQL Server), E'...' (PostgreSQL, com barra invertida) e _utf8mb4'...' (introdutor de charset do MySQL)
      if (next === "'" && (/^[nN]$/.test(w) || /^_\w+$/.test(w))) {
        const s = readString(src, i + w.length, !!opts.backslash);
        out.push({ k: 'str', v: s.v });
        i = s.end;
        continue;
      }
      if (next === "'" && /^[eE]$/.test(w)) {
        const s = readString(src, i + w.length, true);
        out.push({ k: 'str', v: s.v });
        i = s.end;
        continue;
      }
      out.push({ k: 'id', v: w, quoted: false });
      i += w.length;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === '::' || two === '<>' || two === '!=' || two === '<=' || two === '>=') { out.push({ k: 'op', v: two }); i += 2; continue; }
    out.push({ k: 'op', v: ch });
    i++;
  }
  return out;
}

/** Índice do parêntese que fecha o que abre em `i` (ou -1). */
function closing(toks: Tok[], i: number): number {
  let depth = 0;
  for (let j = i; j < toks.length; j++) {
    const t = toks[j]!;
    if (t.k !== 'op') continue;
    if (t.v === '(' || t.v === '[') depth++;
    else if (t.v === ')' || t.v === ']') {
      depth--;
      if (depth === 0) return j;
    }
  }
  return -1;
}

/** Tira os parênteses que envolvem a expressão inteira. */
function unwrap(toks: Tok[]): Tok[] {
  let cur = toks;
  while (cur.length >= 2 && isOp(cur[0], '(') && closing(cur, 0) === cur.length - 1) cur = cur.slice(1, -1);
  return cur;
}

/** Parte nos AND/OR (palavra `w`) que estão fora de parênteses. */
function splitTop(toks: Tok[], w: 'and' | 'or'): Tok[][] {
  const parts: Tok[][] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (isOp(t, '(') || isOp(t, '[')) depth++;
    else if (isOp(t, ')') || isOp(t, ']')) depth--;
    else if (depth === 0 && isWord(t, w)) {
      parts.push(toks.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(toks.slice(start));
  return parts;
}

/** Leitor de uma faixa de tokens: cada `read*` devolve o que leu e avança, ou devolve undefined sem avançar. */
class Cursor {
  constructor(readonly toks: Tok[], public i = 0) {}
  get done(): boolean {
    return this.i >= this.toks.length;
  }
  peek(o = 0): Tok | undefined {
    return this.toks[this.i + o];
  }
  /** `::tipo` (PostgreSQL): palavras do nome (`character varying`), `(n)` e `[]`. Também COLLATE x. */
  skipCasts(): void {
    for (;;) {
      if (isOp(this.peek(), '::')) {
        this.i++;
        while (this.peek()?.k === 'id' && !KEYWORDS.has(this.peek()!.v.toLowerCase())) this.i++;
        if (isOp(this.peek(), '(')) { const c = closing(this.toks, this.i); if (c < 0) return; this.i = c + 1; }
        while (isOp(this.peek(), '[') && isOp(this.peek(1), ']')) this.i += 2;
        continue;
      }
      if (isWord(this.peek(), 'collate') && this.peek(1)?.k === 'id') { this.i += 2; continue; }
      return;
    }
  }
  /** Uma coluna: `(x)`, `"x"`, `[x]`, `t.x`, com conversões. Função (`lower(x)`) não conta. */
  readColumn(): string | undefined {
    const start = this.i;
    const t = this.peek();
    if (isOp(t, '(')) {
      const c = closing(this.toks, this.i);
      if (c < 0) return undefined;
      const inner = new Cursor(this.toks.slice(this.i + 1, c));
      const name = inner.readColumn();
      if (name === undefined || !inner.done) return undefined;
      this.i = c + 1;
      this.skipCasts();
      return name;
    }
    if (!t || t.k !== 'id' || (!t.quoted && KEYWORDS.has(t.v.toLowerCase()))) return undefined;
    let name = t.v;
    this.i++;
    while (isOp(this.peek(), '.') && this.peek(1)?.k === 'id') { name = (this.peek(1) as { v: string }).v; this.i += 2; }
    if (isOp(this.peek(), '(')) { this.i = start; return undefined; }
    this.skipCasts();
    return name;
  }
  /** Um literal: '...', número (com sinal), entre parênteses, com conversões. NULL devolve null. */
  readLiteral(): string | null | undefined {
    const start = this.i;
    const t = this.peek();
    let v: string | null | undefined;
    if (isOp(t, '(')) {
      const c = closing(this.toks, this.i);
      if (c < 0) return undefined;
      const inner = new Cursor(this.toks.slice(this.i + 1, c));
      v = inner.readLiteral();
      if (v === undefined || !inner.done) { this.i = start; return undefined; }
      this.i = c + 1;
    } else if (t?.k === 'str') {
      v = t.v;
      this.i++;
    } else if (t?.k === 'num') {
      v = t.v;
      this.i++;
    } else if ((isOp(t, '-') || isOp(t, '+')) && this.peek(1)?.k === 'num') {
      v = (t!.v === '-' ? '-' : '') + (this.peek(1) as { v: string }).v;
      this.i += 2;
    } else if (isWord(t, 'null')) {
      v = null;
      this.i++;
    } else return undefined;
    this.skipCasts();
    return v;
  }
  /** `lit, lit, ...` até `end` (')' ou ']'). */
  readList(end: string): (string | null)[] | undefined {
    const out: (string | null)[] = [];
    for (;;) {
      const v = this.readLiteral();
      if (v === undefined) return undefined;
      out.push(v);
      if (isOp(this.peek(), ',')) { this.i++; continue; }
      if (isOp(this.peek(), end)) { this.i++; return out; }
      return undefined;
    }
  }
  /** `ARRAY[...]`, `(ARRAY[...])::text[]`. */
  readArray(): (string | null)[] | undefined {
    const start = this.i;
    if (isOp(this.peek(), '(')) {
      const c = closing(this.toks, this.i);
      if (c < 0) return undefined;
      const inner = new Cursor(this.toks.slice(this.i + 1, c));
      const list = inner.readArray();
      if (!list || !inner.done) { this.i = start; return undefined; }
      this.i = c + 1;
      this.skipCasts();
      return list;
    }
    if (!isWord(this.peek(), 'array') || !isOp(this.peek(1), '[')) return undefined;
    this.i += 2;
    const list = this.readList(']');
    if (!list) { this.i = start; return undefined; }
    this.skipCasts();
    return list;
  }
}

/** Uma comparação só: `col IN (...)`, `col = lit`, `lit = col`, `col = ANY (ARRAY[...])`, `col IS NULL`. */
function predicate(toks: Tok[]): { column: string; values: string[] } | undefined {
  const c = new Cursor(unwrap(toks));
  const column = c.readColumn();
  if (column !== undefined) {
    const at = c.i;
    if (isWord(c.peek(), 'is') && isWord(c.peek(1), 'null') && c.i + 2 === c.toks.length) return { column, values: [] };
    if (isWord(c.peek(), 'in') && isOp(c.peek(1), '(')) {
      c.i += 2;
      const list = c.readList(')');
      if (list && c.done) return { column, values: list.filter((v): v is string => v !== null) };
      return undefined;
    }
    if (isOp(c.peek(), '=')) {
      c.i++;
      if ((isWord(c.peek(), 'any') || isWord(c.peek(), 'some')) && isOp(c.peek(1), '(')) {
        const close = closing(c.toks, c.i + 1);
        if (close !== c.toks.length - 1) return undefined;
        const inner = new Cursor(c.toks.slice(c.i + 2, close));
        const list = inner.readArray();
        if (list && inner.done) return { column, values: list.filter((v): v is string => v !== null) };
        return undefined;
      }
      const v = c.readLiteral();
      if (typeof v === 'string' && c.done) return { column, values: [v] };
      return undefined;
    }
    c.i = at;
  }
  // literal = coluna
  const l = new Cursor(unwrap(toks));
  const v = l.readLiteral();
  if (typeof v === 'string' && isOp(l.peek(), '=')) {
    l.i++;
    const col = l.readColumn();
    if (col !== undefined && l.done) return { column: col, values: [v] };
  }
  return undefined;
}

/** Uma alternativa (OR) de comparações da MESMA coluna: os valores de todas juntas. */
function disjunction(toks: Tok[]): { column: string; values: string[] } | undefined {
  const parts = splitTop(unwrap(toks), 'or');
  let column: string | undefined;
  const values: string[] = [];
  for (const part of parts) {
    // um OR dentro de parênteses: ((a = 1 OR a = 2) OR a IS NULL)
    const inner = unwrap(part);
    const p = splitTop(inner, 'or').length > 1 ? disjunction(inner) : predicate(inner);
    if (!p) return undefined;
    if (column === undefined) column = p.column;
    else if (p.column !== column) return undefined;
    for (const v of p.values) if (!values.includes(v)) values.push(v);
  }
  if (column === undefined || values.length === 0) return undefined;
  return { column, values };
}

/** Junta (interseção) o que vale para a mesma coluna em `into`. */
function restrict(into: Map<string, string[]>, column: string, values: string[]): void {
  const prev = into.get(column);
  into.set(column, prev ? prev.filter((v) => values.includes(v)) : values);
}

function analyze(toks: Tok[], into: Map<string, string[]>): void {
  for (const conj of splitTop(unwrap(toks), 'and')) {
    const inner = unwrap(conj);
    if (inner.length === 0) continue;
    // um AND dentro de parênteses: ((a IN (...)) AND (b IN (...)))
    if (splitTop(inner, 'and').length > 1) { analyze(inner, into); continue; }
    const d = disjunction(inner);
    if (d) restrict(into, d.column, d.values);
  }
}

/** O MySQL devolve o CHECK do information_schema com as aspas escapadas mais uma vez (`_latin1\'a\'`): desfaz um nível. */
function unescapeMysqlClause(src: string): string {
  if (!/\\'/.test(src) || /(^|[^\\])'/.test(src.replace(/\\\\/g, ''))) return src;
  return src.replace(/\\(.)/g, '$1');
}

/**
 * Colunas que uma expressão de CHECK restringe a uma lista: nome como escrito na expressão → valores (em texto, na ordem
 * escrita). Aceita o `CHECK` na frente e o que vier depois do parêntese (`NOT VALID`). Partes que não são uma lista são
 * ignoradas; `a IN (...) AND b = 'x'` restringe as duas; `a = 'x' OR b = 'y'` não restringe nenhuma.
 */
export function checkConstraintValues(expr: string, opts: ParseOptions = {}): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let toks: Tok[];
  try {
    toks = tokenize(opts.backslash ? unescapeMysqlClause(expr) : expr, opts);
  } catch {
    return out;
  }
  let start = 0;
  if (isWord(toks[0], 'check')) start = 1;
  if (start === 1 || isOp(toks[0], '(')) {
    if (!isOp(toks[start], '(')) return out;
    const end = closing(toks, start);
    if (end < 0) return out;
    toks = toks.slice(start, end + 1);
  }
  analyze(toks, out);
  for (const [k, v] of out) if (v.length === 0) out.delete(k);
  return out;
}

/** Junta as listas de vários CHECK da mesma tabela (a mesma coluna em dois CHECK: interseção). */
export function checksValues(defs: Iterable<string>, opts: ParseOptions = {}): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const def of defs) for (const [k, v] of checkConstraintValues(def, opts)) restrict(out, k, v);
  return out;
}

/** As listas de valores dos CHECK de um `CREATE TABLE` (SQLite guarda o texto como foi escrito, com os CHECK dentro). */
export function createTableCheckValues(createSql: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let toks: Tok[];
  try {
    toks = tokenize(createSql);
  } catch {
    return out;
  }
  for (let i = 0; i < toks.length; i++) {
    if (!isWord(toks[i], 'check') || !isOp(toks[i + 1], '(')) continue;
    const end = closing(toks, i + 1);
    if (end < 0) break;
    const one = new Map<string, string[]>();
    analyze(toks.slice(i + 1, end + 1), one);
    for (const [k, v] of one) restrict(out, k, v);
    i = end;
  }
  for (const [k, v] of out) if (v.length === 0) out.delete(k);
  return out;
}

/** Os valores de um tipo `enum('a','b')` (MySQL, com aspas dobradas e barra invertida) ou `ENUM('a', 'b')` (DuckDB). */
export function enumTypeValues(type: string, opts: ParseOptions = {}): string[] | undefined {
  const m = /^\s*enum\s*\(([\s\S]*)\)\s*$/i.exec(type);
  if (!m) return undefined;
  try {
    const c = new Cursor(tokenize(m[1]! + ')', opts));
    const list = c.readList(')');
    if (!list || !c.done || list.some((v) => v === null)) return undefined;
    return list as string[];
  } catch {
    return undefined;
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/** Valores de um enum do MongoDB que a grade sabe mostrar e gravar como texto (texto e número; o resto desiste da lista). */
function scalarList(list: unknown): string[] | undefined {
  if (!Array.isArray(list)) return undefined;
  const out: string[] = [];
  for (const v of list) {
    if (v === null) continue;
    if (typeof v === 'string') out.push(v);
    else if (typeof v === 'number' && Number.isFinite(v)) out.push(String(v));
    else return undefined;
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Listas de valores do validador de uma coleção do MongoDB: `$jsonSchema` (`properties.campo.enum`) e o formato de consulta
 * (`{ campo: { $in: [...] } }`, `{ campo: 'x' }` dentro de `$and`). Só campos do primeiro nível.
 */
export function mongoValidatorValues(validator: unknown): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const walk = (v: unknown): void => {
    if (!isObj(v)) return;
    for (const [key, val] of Object.entries(v)) {
      if (key === '$jsonSchema' && isObj(val) && isObj(val.properties)) {
        for (const [field, spec] of Object.entries(val.properties)) {
          const list = isObj(spec) ? scalarList(spec.enum) : undefined;
          if (list) restrict(out, field, list);
        }
      } else if (key === '$and' && Array.isArray(val)) {
        for (const part of val) walk(part);
      } else if (!key.startsWith('$') && !key.includes('.')) {
        const list = isObj(val) ? scalarList(val.$in) : typeof val === 'string' ? [val] : undefined;
        if (list) restrict(out, key, list);
      }
    }
  };
  walk(validator);
  for (const [k, v] of out) if (v.length === 0) out.delete(k);
  return out;
}

/**
 * Põe as listas nas colunas: pelo nome exato ou, se nenhum bate, sem diferenciar maiúsculas (desde que só uma coluna case).
 * Se a coluna já tem lista (o ENUM), fica a interseção. `reverse` inverte a ordem (o SQL Server grava `IN (a, b, c)` como
 * `c OR b OR a`).
 */
export function withAllowedValues<C extends Pick<TableColumn, 'name' | 'values'>>(columns: C[], found: Map<string, string[]>, reverse = false): C[] {
  if (found.size === 0) return columns;
  const byLower = new Map<string, C[]>();
  for (const c of columns) byLower.set(c.name.toLowerCase(), [...(byLower.get(c.name.toLowerCase()) ?? []), c]);
  const extra = new Map<C, string[]>();
  for (const [name, list] of found) {
    const values = reverse ? [...list].reverse() : list;
    const exact = columns.find((c) => c.name === name);
    const loose = byLower.get(name.toLowerCase());
    const col = exact ?? (loose && loose.length === 1 ? loose[0] : undefined);
    if (!col) continue;
    const prev = extra.get(col);
    extra.set(col, prev ? prev.filter((v) => values.includes(v)) : values);
  }
  return columns.map((c) => {
    const add = extra.get(c);
    if (!add) return c;
    const values = c.values ? c.values.filter((v) => add.includes(v)) : add;
    return values.length > 0 ? { ...c, values } : c;
  });
}
