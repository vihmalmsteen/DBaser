import type { Atom } from './atoms';
import { isComma, splitClauses, wordAt, type Clause } from './clauses';
import { firstAtom, isAtom, isParen, lastAtom, type CaseNode, type Node, type Paren } from './nodes';
import { fill, group, hard, indent, join, line, soft, suffix, type Doc } from './printer';
import { startsQuery } from './words';

// ---------------------------------------------------------------------------------------------------------------------
// A disposição de um comando sem blocos dentro: consultas, expressões, listas e CREATE TABLE. O que tem comandos dentro (BEGIN,
// IF, rotinas) está em script.ts.
// ---------------------------------------------------------------------------------------------------------------------

export type Case = 'upper' | 'lower' | 'preserve';
export interface CaseOptions {
  keywordCase: Case;
  functionCase: Case;
}

export const isComment = (n: Node | undefined): n is Atom & { kind: 'comment' } => isAtom(n) && n.kind === 'comment';
const isLineComment = (a: Atom): boolean => !a.text.startsWith('/*');
/** Palavras da linguagem que são um valor: o `-` depois delas é uma conta, e não um sinal. */
const VALUE_WORDS = new Set('NULL TRUE FALSE END CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP CURRENT_USER LOCALTIME LOCALTIMESTAMP DEFAULT'.split(' '));
const PREFIX_OPERATORS = new Set(['-', '+', '~', '!', '@', '|/', '||/', '@@']);
/** Operadores que cada um escreve de um jeito (`a->>'b'`, `a -> 'b'`): fica o espaço de quem escreveu. */
const AS_WRITTEN = new Set(['->', '->>', '#>', '#>>', ':', '..', '$', '\\']);
/** Palavras-chave que também se escrevem coladas no parêntese. */
const TIGHT = new Set('IDENTITY CURRENT_TIMESTAMP CURRENT_TIME LOCALTIME LOCALTIMESTAMP USER DATABASE SCHEMA PASSWORD CHARSET ROW DATA PARTITION COMMENT HASH RANGE LIST CACHE UPDATE'.split(' '));

/** Poucos valores ou nomes, que não vale a pena quebrar mesmo que a linha passe um pouco da largura: `(id)`, `(10, 2)`. */
const isShort = (nodes: Node[]): boolean => nodes.length <= 12 && nodes.every((n) => isAtom(n) && n.kind !== 'comment' && n.kind !== 'op') && nodes.reduce((sum, n) => sum + (n as Atom).text.length + 1, 0) <= 40;

/** O tamanho de uma expressão em uma linha; infinito se ela tem algo que pede mais de uma. */
function flatLength(n: Node): number {
  if (isAtom(n)) return n.kind === 'comment' || n.up === 'AND' || n.up === 'OR' || n.text.includes('\n') ? Infinity : n.text.length + 1;
  if (n.kind === 'case' || startsQuery(n.body)) return Infinity;
  return n.body.reduce((sum, x) => sum + flatLength(x), 2);
}
/** Todos os itens da lista são curtos. */
function isValueList(nodes: Node[]): boolean {
  let length = 0;
  for (const [i, n] of nodes.entries()) {
    length = isComma(nodes, i) ? 0 : length + flatLength(n);
    if (length > 32) return false;
  }
  return true;
}

export class Layout {
  constructor(protected readonly options: CaseOptions) {}

  protected text(a: Atom): string {
    if (a.body !== undefined) return a.body;
    const how = a.role === 'function' ? this.options.functionCase : a.role ? this.options.keywordCase : 'preserve';
    return how === 'upper' ? a.text.toUpperCase() : how === 'lower' ? a.text.toLowerCase() : a.text;
  }

  /** As peças em sequência, com um espaço entre as que o pedem. */
  protected seq(nodes: Node[]): Doc[] {
    const out: Doc[] = [];
    let prev: Node | undefined;
    let sign = false; // a peça anterior é um sinal: `-1`
    let glued = false; // o comentário anterior já trouxe o espaço
    for (const [i, n] of nodes.entries()) {
      if (isComment(n)) {
        const next = nodes[i + 1];
        const own = n.lines > 0 && (isLineComment(n) || !next || firstAtom(next).lines > 0);
        if (own) out.push(hard, n.text, hard);
        else if (isLineComment(n)) out.push(suffix(n.text));
        else out.push(prev ? ' ' : '', n.text, next ? ' ' : '');
        glued = !isLineComment(n) || own;
        continue;
      }
      const a = firstAtom(n);
      const nowSign = isAtom(n) && n.kind === 'op' && PREFIX_OPERATORS.has(n.up) && !this.isValue(prev);
      if (prev) {
        // 'a' 'b' em linhas separadas é um texto só no PostgreSQL; na mesma linha é um erro
        if (isAtom(prev) && prev.kind === 'string' && a.kind === 'string' && a.lines > 0) out.push(hard);
        else if (this.spaced(prev, n, sign)) out.push(glued ? '' : ' ');
      }
      out.push(this.node(n));
      prev = n;
      sign = nowSign;
      glued = false;
    }
    return out;
  }

  private isValue(n: Node | undefined): boolean {
    if (!n) return false;
    if (!isAtom(n)) return true;
    if (n.kind === 'op') return false;
    if (n.kind === 'sym') return n.up !== ',' && n.up !== ':';
    return n.role !== 'keyword' || VALUE_WORDS.has(n.up);
  }

  private spaced(prev: Node, n: Node, sign: boolean): boolean {
    const p = lastAtom(prev);
    const a = firstAtom(n);
    if (sign) return p.up === a.up && a.kind === 'op'; // `- -1` não pode virar um comentário
    if ([',', ';', ')', ']', '}', '.'].includes(a.up) || p.up === '.' || a.up === '::' || p.up === '::') return false;
    if (a.pair || (p.pair && isAtom(prev))) return !a.pair;
    if (AS_WRITTEN.has(a.up) || (AS_WRITTEN.has(p.up) && isAtom(prev))) return p.up === ':' && isAtom(prev) && !a.gap ? false : a.gap;
    // tabela.coluna%TYPE, do PL/pgSQL
    if (a.typeOf || (p.typeOf && isAtom(prev))) return false;
    if (isParen(n) && a.text === '(') {
      if (!isAtom(prev)) return true;
      if (prev.table) return true;
      if (prev.role === 'keyword') return TIGHT.has(prev.up) ? a.gap : true;
      if (prev.role || prev.call) return false;
      return prev.kind === 'op' || prev.kind === 'number' || prev.kind === 'string' || prev.kind === 'comment' ? true : a.gap;
    }
    if (isParen(n) && a.text === '[') return isAtom(prev) && (prev.kind === 'op' || prev.role === 'keyword') ? prev.up !== 'ARRAY' || a.gap : a.gap;
    // 'root'@'localhost', _utf8'texto'
    if (!a.gap && isAtom(prev) && !prev.role && ((a.kind === 'var' && a.text.startsWith('@')) || a.kind === 'string')) return prev.kind === 'op' || prev.kind === 'number';
    return true;
  }

  protected node(n: Node): Doc {
    if (isAtom(n)) return this.text(n);
    return n.kind === 'case' ? this.caseDoc(n) : this.paren(n);
  }

  private paren(p: Paren): Doc {
    if (p.body.length === 0) return p.open.text + p.close.text;
    const query = p.open.text === '(' && startsQuery(p.body);
    if (!query && isShort(p.body)) return [p.open.text, this.items(p.body).map((d, i) => (i ? [' ', d] : d)), p.close.text];
    const inner = query ? this.clauses(p.body, line) : this.list(p.body);
    return group([p.open.text, indent([soft, inner]), soft, p.close.text]);
  }

  /** O conteúdo de um parêntese: itens separados por vírgula ou uma condição. */
  private list(nodes: Node[]): Doc {
    if (!nodes.some((_, i) => isComma(nodes, i))) return join(line, this.conditions(nodes));
    const items = this.items(nodes);
    // uma lista comprida de valores curtos ocupa menos linhas com vários em cada uma
    return items.length > 3 && isValueList(nodes) ? fill(items) : join(line, items);
  }

  /** Cada item com a vírgula dele, e com o comentário que estava no fim da mesma linha. */
  protected items(nodes: Node[], render: (item: Node[]) => Doc = (item) => this.expression(item)): Doc[] {
    const parts: Node[][] = [[]];
    for (const [i, n] of nodes.entries()) {
      if (isComma(nodes, i)) parts.push([]);
      else parts[parts.length - 1]!.push(n);
    }
    const out: Doc[] = [];
    for (let i = 0; i < parts.length; i++) {
      const item = parts[i]!;
      if (item.length === 0 && i === parts.length - 1) break;
      const next = parts[i + 1];
      const trailing: Doc[] = [];
      while (next && isComment(next[0]) && next[0].lines === 0 && (isLineComment(next[0]) || !next[1] || firstAtom(next[1]).lines > 0)) trailing.push(suffix((next.shift() as Atom).text));
      out.push([render(item), next ? ',' : '', trailing]);
    }
    return out;
  }

  /** Uma expressão; se tiver AND/OR e não couber na linha, uma condição em cada. */
  protected expression(nodes: Node[]): Doc {
    const parts = this.conditions(nodes);
    return parts.length === 1 ? parts[0]! : group([parts[0]!, indent(parts.slice(1).map((p) => [line, p]))]);
  }

  /** As condições de uma expressão: a primeira, e as outras com o AND ou o OR na frente. */
  protected conditions(nodes: Node[]): Doc[] {
    const parts: Node[][] = [[]];
    let between = 0;
    for (const [i, n] of nodes.entries()) {
      const w = wordAt(nodes, i);
      if (w === 'BETWEEN') between++;
      else if (w === 'AND' && between > 0) between--;
      else if ((w === 'AND' || w === 'OR') && i > 0) {
        // o comentário em uma linha só dele é da condição que vem depois (em geral, uma que foi comentada)
        const before = parts[parts.length - 1]!;
        let from = before.length;
        while (from > 0 && isComment(before[from - 1]) && (before[from - 1] as Atom).lines > 0) from--;
        parts.push([...before.splice(from), n]);
        continue;
      }
      parts[parts.length - 1]!.push(n);
    }
    return parts.map((p) => this.seq(p));
  }

  private caseDoc(c: CaseNode): Doc {
    const branches: Doc[] = c.branches.map((b) => group([this.text(b.when), ' ', this.expression(b.condition), ...(b.then ? [indent([line, this.text(b.then), ' ', this.expression(b.value)])] : [])]));
    if (c.otherwise) branches.push([this.text(c.otherwise), ' ', this.expression(c.other)]);
    const sep = c.branches.length > 1 ? hard : line;
    return group([this.text(c.open), ...(c.head.length ? [' ', ...this.seq(c.head)] : []), indent(branches.map((b) => [sep, b])), sep, this.text(c.close)]);
  }

  // --- consultas ---------------------------------------------------------------------------------------------------

  /** As cláusulas, uma por linha (`hard`) ou todas em uma só se couberem (`line`, em uma subconsulta). */
  protected clauses(nodes: Node[], sep: Doc): Doc[] {
    const list = splitClauses(nodes);
    const out: Doc[] = [];
    for (const [i, c] of list.entries()) {
      const comments: Atom[] = [];
      while (isComment(c.body[c.body.length - 1])) comments.unshift(c.body.pop() as Atom);
      // o comentário em uma linha só dele fica dentro da cláusula se estava mais recuado que a próxima; se não, é da próxima
      const following = list[i + 1] ? firstAtom(list[i + 1]!.head[0] ?? list[i + 1]!.body[0]!) : undefined;
      const edge = following ? (following.lines > 0 ? following.column : 0) : (c.head[0] ? firstAtom(c.head[0]).column : 0);
      const same: Doc[] = [];
      const inside: Doc[] = [];
      const after: Doc[] = [];
      for (const a of comments) {
        if (a.lines === 0 && !inside.length && !after.length) same.push(suffix(a.text));
        else if (a.column > edge && !after.length) inside.push(hard, a.text);
        else after.push(hard, a.text);
      }
      if (i > 0) out.push(sep);
      out.push(this.clause(c, sep, inside), same, after);
    }
    return out;
  }

  private clause(c: Clause, sep: Doc, comments: Doc[]): Doc {
    const head = this.seq(c.head);
    const inside = comments.length ? [indent(comments)] : [];
    if (c.body.length === 0) return [head, inside];
    switch (c.type) {
      case 'lead':
        return [this.seq(c.body), inside];
      case 'list':
        return group([head, indent([line, join(line, this.items(c.body)), comments])]);
      case 'from':
        if (c.body.some((_, i) => isComma(c.body, i))) return group([head, indent([line, join(line, this.items(c.body)), comments])]);
        return [head, ' ', this.seq(c.body), inside];
      case 'condition': {
        const [first, ...rest] = this.conditions(c.body);
        return group([head, ' ', first!, indent([rest.map((p) => [line, p]), comments])]);
      }
      case 'join':
        return this.join(head, c.body, comments);
      case 'values': {
        const rows = this.items(c.body);
        if (rows.length === 1) return [head, ' ', rows, inside];
        return group([head, indent([sep, join(sep, rows), comments])]);
      }
      case 'with':
        return [head, ' ', join(hard, this.items(c.body, (item) => this.cte(item))), inside];
      case 'when':
        return [this.when(c.head), indent([hard, group(this.clauses(c.body, line)), comments])];
      case 'set':
        return [head, sep, this.seq(c.body), inside];
      case 'plain': {
        const items = this.items(c.body);
        return [head, ' ', group([items[0]!, indent([items.slice(1).map((d) => [line, d]), comments])])];
      }
    }
  }

  /** WHEN MATCHED AND condição THEN */
  private when(head: Node[]): Doc {
    const [first, ...rest] = this.conditions(head.slice(0, -1));
    return group([first!, indent(rest.map((p) => [line, p])), ' ', this.node(head[head.length - 1]!)]);
  }

  private join(head: Doc, body: Node[], comments: Doc[]): Doc {
    const at = (i: number): boolean => wordAt(body, i) === 'ON' || (wordAt(body, i) === 'USING' && isParen(body[i + 1]));
    const parts: Node[][] = [[]];
    for (const [i, n] of body.entries()) {
      if (at(i) && i > 0) parts.push([]);
      parts[parts.length - 1]!.push(n);
    }
    const conditions = parts.slice(1).flatMap((p) => this.conditions(p).map((d) => [line, d]));
    return [head, ' ', this.seq(parts[0]!), group(indent([conditions, comments]))];
  }

  /** nome [(colunas)] AS ( consulta ) */
  private cte(item: Node[]): Doc {
    const at = item.findIndex((n, i) => isParen(n) && startsQuery(n.body) && ['AS', 'MATERIALIZED'].includes(wordAt(item, i - 1)));
    if (at < 0) return this.expression(item);
    const query = item[at] as Paren;
    const rest = item.slice(at + 1);
    return [this.seq(item.slice(0, at)), ' (', indent([hard, this.clauses(query.body, hard)]), hard, ')', rest.length ? [' ', ...this.seq(rest)] : ''];
  }

  // --- definições --------------------------------------------------------------------------------------------------

  /** Um comando que não é uma consulta: em uma linha, ou com o que vem depois de cada vírgula recuado. */
  protected plain(nodes: Node[]): Doc {
    const items = this.items(nodes, (item) => this.seq(item));
    return group([items[0] ?? '', indent(items.slice(1).map((d) => [line, d]))]);
  }

  /** CREATE TABLE nome (uma coluna por linha) opções */
  protected createTable(nodes: Node[], at: number): Doc {
    const p = nodes[at] as Paren;
    const rest = nodes.slice(at + 1);
    const columns = this.items(p.body, (item) => group(this.seq(item)));
    const sep = columns.length > 1 ? hard : soft;
    return [this.seq(nodes.slice(0, at)), ' ', group(['(', indent([sep, join(columns.length > 1 ? hard : line, columns)]), sep, ')']), rest.length ? [' ', this.plain(rest)] : ''];
  }

  /** CREATE INDEX nome ON tabela (colunas) WHERE condição */
  protected createIndex(nodes: Node[]): Doc {
    const parts: Node[][] = [[]];
    for (const [i, n] of nodes.entries()) {
      if (i > 0 && ['ON', 'INCLUDE', 'WHERE', 'WITH'].includes(wordAt(nodes, i))) parts.push([]);
      parts[parts.length - 1]!.push(n);
    }
    return group([this.seq(parts[0]!), indent(parts.slice(1).map((p) => [line, this.expression(p)]))]);
  }

  /** ALTER TABLE nome, e uma ação por linha se não couberem em uma. */
  protected alterTable(nodes: Node[]): Doc {
    let i = 2;
    while (['IF', 'EXISTS', 'ONLY'].includes(wordAt(nodes, i))) i++;
    i++;
    while (isAtom(nodes[i]) && ((nodes[i] as Atom).up === '.' || (nodes[i - 1] as Atom).up === '.')) i++;
    if (i >= nodes.length) return this.plain(nodes);
    return group([this.seq(nodes.slice(0, i)), indent([line, join(line, this.items(nodes.slice(i), (item) => this.seq(item)))])]);
  }
}
