import { optionalParts } from '../queryTemplate';
import { tokenize, type Token, type TokenizeOptions } from '../sqlContext';

// ---------------------------------------------------------------------------------------------------------------------
// As peças que o formatador move de lugar. Parte das fichas do autocomplete e junta o que não pode ser separado por um espaço:
// operadores (`>=`, `->>`), variáveis (`@id`, `:id`, `$1`), prefixos de texto (`N'...'`) e linhas que são do programa cliente e
// não do banco (`DELIMITER $$`, `GO`, `\d`). O texto de cada peça é sempre o que a pessoa escreveu.
// ---------------------------------------------------------------------------------------------------------------------

export type AtomKind = 'word' | 'quoted' | 'string' | 'number' | 'var' | 'op' | 'sym' | 'comment' | 'raw' | 'delimiter';

export interface Atom {
  kind: AtomKind;
  text: string;
  /** `word`: em maiúsculas; `op` e `sym`: o próprio texto; as outras: vazio. */
  up: string;
  start: number;
  end: number;
  /** Quebras de linha entre a peça anterior e esta. */
  lines: number;
  /** Havia espaço (ou quebra) antes. */
  gap: boolean;
  /** Coluna em que começa no texto original. */
  column: number;
  /** Parte de um nome com ponto (`u.user`): nunca é palavra-chave. */
  dotted?: boolean;
  /** Como a caixa da palavra é tratada; sem isto, fica como foi escrita. */
  role?: 'keyword' | 'type' | 'function';
  /** Nome de tabela: o parêntese que vem depois dele é separado por um espaço. */
  table?: boolean;
  /** Nome de função que não está na referência: fica colado no parêntese. */
  call?: boolean;
  /** O `:` entre a chave e o valor de `{'a': 1}`. */
  pair?: boolean;
  /** O `%` de `tabela.coluna%TYPE` e o de `10%`. */
  typeOf?: boolean;
  /** Corpo de função (`$$ ... $$`) já formatado. */
  body?: string;
}

/** Operadores de mais de um caractere. Uma sequência que não está aqui é um operador criado no banco: não é separada. */
const OPERATORS = new Set(
  '<= >= <> != !< !> || && << >> <=> => == ** // -> ->> #> #>> #- @> <@ @? @@ ?| ?& ~* !~ !~* ~~ !~~ ~~* !~~* <-> <#> <+> |/ ||/ += -= *= /= %= &= |= ^= ^@ |> := ::'.split(' '),
);
const OPERATOR_CHAR = /[+\-*/<>=~!@#%^&|?]/;
/** O que pode vir colado no fim de um operador e pertence ao valor seguinte: `a=-1`, `a=?`. */
const PREFIX_TAIL = /^(?:[-+~!?*]|@@?)$/;

/** Corta uma sequência de símbolos colados em operadores: `=-` → `=` e `-`; `->>` fica inteiro. */
function cutOperators(run: string): string[] {
  const out: string[] = [];
  let rest = run;
  while (rest.length > 1 && !OPERATORS.has(rest)) {
    const tail = PREFIX_TAIL.test(rest.slice(-1)) ? rest.slice(-1) : '';
    const head = rest.slice(0, -1);
    // com ~ ! @ # ou ? no meio, pode ser um operador criado no PostgreSQL (`@-@`)
    if (!tail || !(OPERATORS.has(head) || /^[-+*/<>=%|&^]+$/.test(head))) break;
    out.unshift(tail);
    rest = head;
  }
  return [rest, ...out];
}

const STRING_PREFIX = /^(?:n|e|b|x|r|f|u&|_\w+)$/i;

export interface AtomOptions extends TokenizeOptions {
  /** `@nome` é sempre uma variável (SQL Server, MySQL); nos outros, `<@` e `@>` são operadores. */
  atVariables?: boolean;
}

/**
 * As peças do texto. Quando um texto, comentário ou nome entre aspas não fecha, o comando em que ele está vira uma peça `raw`
 * só (até o fim): o formatador não mexe no que não consegue ler.
 */
export function atomsOf(text: string, options: AtomOptions = {}): Atom[] {
  // um trecho opcional do painel (`[[AND x IN ({{x}})]]`) é uma peça só, lida como um comentário numa linha dele
  const optional = optionalParts(text, options);
  let readable = text;
  for (const p of optional) readable = `${readable.slice(0, p.start)}/*${'-'.repeat(p.end - p.start - 4)}*/${readable.slice(p.end)}`;
  let toks = tokenize(readable, options);
  let unread: number | undefined;
  const open = toks.findIndex((t) => t.open);
  if (open >= 0) {
    let from = open;
    while (from > 0 && toks[from - 1]!.text !== ';') from--;
    unread = toks[from]!.start;
    toks = toks.slice(0, from);
  }

  const out: Atom[] = [];
  let i = 0;
  let delimiter = '';
  const adjacent = (k: number): boolean => k + 1 < toks.length && toks[k + 1]!.start === toks[k]!.end;
  // as posições só andam para a frente: guardar a linha atual evita procurá-la de novo em um arquivo de uma linha só
  let lineStart = 0;
  let nextBreak = text.indexOf('\n');
  const lineOf = (at: number): number => {
    while (nextBreak >= 0 && nextBreak < at) {
      lineStart = nextBreak + 1;
      nextBreak = text.indexOf('\n', lineStart);
    }
    return lineStart;
  };
  const push = (kind: AtomKind, start: number, end: number): void => {
    const before = out.length ? out[out.length - 1]!.end : 0;
    const between = text.slice(before, start);
    // toda peça sai do texto e nada fica de fora: se não for assim, é melhor não formatar
    if (start < before || between.trim() !== '') throw new Error('unreadable SQL');
    const value = text.slice(start, end).trimEnd();
    out.push({
      kind,
      text: value,
      up: kind === 'word' ? value.toUpperCase() : kind === 'op' || kind === 'sym' ? value : '',
      start,
      end: start + value.length,
      lines: between.split('\n').length - 1,
      gap: between !== '',
      column: start - lineOf(start),
    });
  };
  /** Junta as fichas de `i` até a que termina em `end` em uma peça só. */
  const take = (kind: AtomKind, end: number): void => {
    push(kind, toks[i]!.start, end);
    while (i < toks.length && toks[i]!.start < end) i++;
  };
  const lineEnd = (from: number): number => {
    const nl = text.indexOf('\n', from);
    return nl < 0 ? text.length : nl;
  };
  const firstOnLine = (t: Token): boolean => i === 0 || toks[i - 1]!.end <= lineOf(t.start);
  /** Entre um comando e outro: o único lugar em que cabe um comando do programa cliente. */
  const between = (): boolean => {
    let k = out.length - 1;
    while (out[k]?.kind === 'comment') k--;
    const last = out[k];
    return !last || last.up === ';' || last.kind === 'raw' || last.kind === 'delimiter';
  };
  /** A linha inteira, quando nenhuma ficha passa dela. */
  const wholeLine = (t: Token): number | undefined => {
    const end = lineEnd(t.start);
    return toks.some((x) => x.start < end && x.end > end && x.start >= t.start) ? undefined : end;
  };

  while (i < toks.length) {
    const t = toks[i]!;
    const c = t.text;
    const next = adjacent(i) ? toks[i + 1]! : undefined;

    if (firstOnLine(t)) {
      if (t.kind === 'word' && /^go$/i.test(c) && /^go[ \t]*\d*[ \t]*(?:--.*)?\r?$/i.test(text.slice(t.start, lineEnd(t.start)))) {
        const count = toks[i + 1]?.kind === 'number' && toks[i + 1]!.end <= lineEnd(t.start) ? toks[i + 1]!.end : t.end;
        take('raw', count);
        continue;
      }
      const client = (t.kind === 'word' && /^delimiter$/i.test(c) && !next) || c === '\\' || ((c === '.' || c === '%') && next?.kind === 'word');
      if (client && between()) {
        const end = wholeLine(t);
        if (end !== undefined) {
          if (t.kind === 'word') delimiter = text.slice(t.end, end).trim();
          if (delimiter === ';') delimiter = '';
          take('raw', end);
          continue;
        }
      }
    }
    if (delimiter && t.kind !== 'comment' && t.kind !== 'string' && t.kind !== 'quoted') {
      if (text.startsWith(delimiter, t.start)) {
        take('delimiter', t.start + delimiter.length);
        continue;
      }
      // `END$$`: o $ também faz parte de nomes, então a ficha traz os dois
      if (t.kind === 'word' && c.endsWith(delimiter)) {
        push('word', t.start, t.end - delimiter.length);
        push('delimiter', t.end - delimiter.length, t.end);
        i++;
        continue;
      }
    }

    if (t.kind === 'comment') {
      take('comment', t.end);
      if (optional.some((p) => p.start === t.start) && out.length > 1) out[out.length - 1]!.lines ||= 1;
    } else if (t.kind === 'word') {
      if (next && STRING_PREFIX.test(c) && next.kind === 'string') take('string', next.end);
      else if (/^u$/i.test(c) && next?.text === '&' && adjacent(i + 1) && /^(?:string|quoted)$/.test(toks[i + 2]!.kind)) take('string', toks[i + 2]!.end);
      else take('word', t.end);
    } else if (t.kind === 'number') {
      let k = i;
      // 0x1F, 1.
      while (adjacent(k) && (toks[k + 1]!.kind === 'word' || toks[k + 1]!.kind === 'number')) k++;
      if (k === i && next?.text === '.' && !(adjacent(i + 1) && /^(?:word|quoted)$/.test(toks[i + 2]!.kind)) && toks[i + 2]?.text !== '.') k++;
      take('number', toks[k]!.end);
    } else if (t.kind !== 'symbol') {
      take(t.kind, t.end);
    } else if (c === '@' || c === '#' || c === ':' || c === '$') {
      const twice = next?.text === c && (c === '@' || c === '#');
      const name = twice ? (adjacent(i + 1) ? toks[i + 2] : undefined) : next;
      const named = name && (name.kind === 'word' || (c === '@' && (name.kind === 'quoted' || name.kind === 'string')) || ((c === '$' || c === '#') && name.kind === 'number'));
      const glued = i > 0 && toks[i - 1]!.end === t.start && /[\p{L}\p{N}_)\]"'`]/u.test(text[t.start - 1]!);
      if (c === '$' && next?.text === '{') {
        const close = text.indexOf('}', t.start);
        take(close < 0 ? 'sym' : 'var', close < 0 ? t.end : close + 1);
      } else if (named && !(c === ':' && glued) && !(c === '#' && glued && !options.atVariables)) take('var', name.end);
      else if (c === ':' && (next?.text === ':' || next?.text === '=')) take('op', next.end);
      else if (c === ':' || c === '$') take('sym', t.end);
      else operators();
    } else if (c === '.') {
      const glued = i > 0 && toks[i - 1]!.end === t.start;
      // `SELECT ... FROM t`: um rascunho; as reticências ficam no lugar de uma lista
      if (text.startsWith('...', t.start)) take('var', t.start + 3);
      else if (next?.text === '.') take('op', next.end);
      else if (next?.kind === 'number' && !(glued && /[\p{L}\p{N}_)\]"`]/u.test(text[t.start - 1]!))) take('number', next.end);
      else take('sym', t.end);
    } else if (c === '{' && next && /^[{%#]$/.test(next.text)) {
      const mark = next.text === '{' ? '}}' : `${next.text}}`;
      const close = text.indexOf(mark, t.end);
      take(close < 0 ? 'sym' : 'var', close < 0 ? t.end : close + 2);
    } else if (c === '%' && /^%(?:s\b|\(\w+\)s)/.test(text.slice(t.start, t.start + 80)) && !(i > 0 && toks[i - 1]!.end === t.start && /[\p{L}\p{N}_)\]]/u.test(text[t.start - 1]!))) {
      take('var', t.start + /^%(?:s\b|\(\w+\)s)/.exec(text.slice(t.start, t.start + 80))![0].length);
    } else if (OPERATOR_CHAR.test(c)) {
      operators();
    } else {
      take('sym', t.end);
    }
  }
  if (unread !== undefined) push('raw', unread, text.length);

  function operators(): void {
    let k = i;
    while (adjacent(k) && toks[k + 1]!.kind === 'symbol' && OPERATOR_CHAR.test(toks[k + 1]!.text)) {
      // `id=@id`: a arroba é do nome que vem depois
      if (toks[k + 1]!.text === '@' && options.atVariables) break;
      k++;
    }
    let at = toks[i]!.start;
    for (const op of cutOperators(text.slice(at, toks[k]!.end))) {
      push('op', at, at + op.length);
      at += op.length;
    }
    i = k + 1;
  }

  for (const [k, a] of out.entries()) {
    if (a.up === '%' && !a.gap && /^(?:(?:ROW)?TYPE|[,;)]|)$/.test(out[k + 1]?.up ?? '')) a.typeOf = !/^(?:string|quoted|number|var)$/.test(out[k + 1]?.kind ?? '');
    if (a.kind === 'word' && (out[k + 1]?.up === '.' || out[k - 1]?.up === '.')) a.dotted = true;
  }
  return out;
}

const DOLLAR = /^(\$[^$]*\$)([\s\S]*)\1$/;

/** As duas metades de um texto entre `$$`: a marca e o conteúdo. */
export function dollarBody(text: string): { tag: string; body: string } | undefined {
  const m = DOLLAR.exec(text);
  return m ? { tag: m[1]!, body: m[2]! } : undefined;
}

/**
 * Os dois textos dizem a mesma coisa: as mesmas peças, na mesma ordem, a não ser por espaços e pela caixa das palavras que não
 * estão entre aspas. Os comentários são comparados à parte: um que termina a linha pode passar para depois da vírgula.
 */
export function sameSql(before: string, after: string, options: AtomOptions): boolean {
  const split = (text: string) => {
    const atoms = atomsOf(text, options);
    return { code: atoms.filter((a) => a.kind !== 'comment'), comments: atoms.filter((a) => a.kind === 'comment').map((a) => a.text) };
  };
  const a = split(before);
  const b = split(after);
  if (a.code.length !== b.code.length || a.comments.join('\n') !== b.comments.join('\n')) return false;
  return a.code.every((x, i) => {
    const y = b.code[i]!;
    if (x.kind !== y.kind) return false;
    if (x.kind === 'word') return x.up === y.up;
    if (x.text === y.text) return true;
    const p = dollarBody(x.text);
    const q = dollarBody(y.text);
    return !!p && !!q && p.tag === q.tag && sameSql(p.body, q.body, { ...options, dollarQuotes: true });
  });
}
