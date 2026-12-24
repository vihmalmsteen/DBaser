// ---------------------------------------------------------------------------------------------------------------------
// Como a referência de SQL do autocomplete é escrita: cada entrada diz em que bancos vale, a assinatura (ou a sintaxe), uma
// descrição e um exemplo. Os textos passam por `t()`, então as listas são funções: só são montadas depois do idioma definido.
// ---------------------------------------------------------------------------------------------------------------------

/** Um parâmetro dentro do texto da assinatura (`start`/`end` são posições em `Signature.label`, para o editor destacá-lo). */
export interface Param {
  /** O texto do parâmetro, como aparece: `length`, `[DISTINCT] expression`, `price numeric`. */
  label: string;
  start: number;
  end: number;
  optional?: boolean;
  /** `...`: vale para todos os argumentos daqui em diante. */
  variadic?: boolean;
}

export interface Signature {
  label: string;
  params: Param[];
  /** Escreve-se sem parênteses (CURRENT_DATE). */
  bare?: boolean;
  /** O que vem depois dos parênteses e faz parte da escrita: `OVER (...)`, `WITHIN GROUP (ORDER BY expression)`. */
  suffix?: string;
  returns?: string;
}

export type DocKind = 'function' | 'procedure' | 'keyword' | 'type';

export interface SqlDoc {
  /** LPAD, CREATE TABLE, VARCHAR. */
  name: string;
  what: DocKind;
  /** Os bancos em que vale, uma letra para cada (ver `LETTERS`). */
  kinds: string;
  /** O que aparece no bloco de código: a assinatura, a sintaxe ou o tipo. */
  code: string;
  text: string;
  /** Uma expressão ou um comando inteiro. */
  example?: string;
  /** O que o exemplo devolve. */
  result?: string;
  signature?: Signature;
  /** Função usada no FROM, no lugar de uma tabela. */
  table?: boolean;
  /** Lido do banco da conexão (o texto é de quem criou a função), não da referência do DBaser. */
  fromDatabase?: boolean;
  /** Palavra que começa um comando. */
  starts?: boolean;
}

/** As letras que as listas usam para dizer em que bancos uma entrada vale; `*` são todos. */
export const LETTERS: Record<string, string> = { postgres: 'p', mysql: 'm', mssql: 's', sqlite: 'l', duckdb: 'd', databricks: 'b' };
const ALL = Object.values(LETTERS).join('');
const kindsOf = (k: string): string => (k.startsWith('*') ? ALL : k.replace('!', ''));

/** Tira de um pedaço da assinatura os colchetes que abrem ou fecham fora dele: `length [` e `fill]` → `length` e `fill`. */
function trimBrackets(label: string, from: number, to: number): { start: number; end: number; opensNext: boolean } {
  let start = from;
  let end = to;
  let opensNext = false;
  const spaces = (): void => {
    while (start < end && label[start] === ' ') start++;
    while (end > start && label[end - 1] === ' ') end--;
  };
  const balance = (): number => {
    let n = 0;
    for (let i = start; i < end; i++) n += label[i] === '[' ? 1 : label[i] === ']' ? -1 : 0;
    return n;
  };
  spaces();
  while (end > start && label[end - 1] === '[') {
    opensNext = true;
    end--;
    spaces();
  }
  while (end > start && label[end - 1] === ']' && balance() < 0) {
    end--;
    spaces();
  }
  while (end > start && label[start] === ']' && balance() < 0) {
    start++;
    spaces();
  }
  while (end > start && label[start] === '[' && balance() > 0) {
    start++;
    spaces();
  }
  return { start, end, opensNext };
}

/**
 * Lê `LPAD(text, length [, fill]) → text`: nome, parâmetros com a posição de cada um no texto, o que vem depois dos
 * parênteses e o tipo devolvido. Colchetes marcam o que é opcional; `...` repete o anterior.
 */
export function parseSignature(label: string): { name: string; signature: Signature } {
  const arrow = label.indexOf(' → ');
  const head = arrow < 0 ? label : label.slice(0, arrow);
  const returns = arrow < 0 ? undefined : label.slice(arrow + 3);
  const open = head.indexOf('(');
  if (open < 0) return { name: head.trim(), signature: { label, params: [], bare: true, ...(returns ? { returns } : {}) } };
  let depth = 0;
  let close = head.length;
  const cuts: number[] = [open];
  for (let i = open; i < head.length; i++) {
    if (head[i] === '(') depth++;
    else if (head[i] === ')' && --depth === 0) {
      close = i;
      break;
    } else if (head[i] === ',' && depth === 1) cuts.push(i);
  }
  cuts.push(close);
  const params: Param[] = [];
  let optional = false;
  for (let i = 0; i + 1 < cuts.length; i++) {
    const { start, end, opensNext } = trimBrackets(label, cuts[i]! + 1, cuts[i + 1]!);
    if (end > start) {
      // `[seed]` inteiro entre colchetes: o parâmetro é opcional e o nome é o de dentro
      const whole = label[start] === '[' && label.indexOf(']', start) === end - 1;
      const [s, e] = whole ? [start + 1, end - 1] : [start, end];
      const text = label.slice(s, e);
      params.push({ label: text, start: s, end: e, ...(optional || whole || label[start - 1] === '[' ? { optional: true } : {}), ...(text === '...' ? { variadic: true } : {}) });
    }
    optional = opensNext;
  }
  const suffix = head.slice(close + 1).trim();
  return { name: head.slice(0, open).trim(), signature: { label, params, ...(suffix ? { suffix } : {}), ...(returns ? { returns } : {}) } };
}

/** Assinaturas até este tamanho cabem em uma linha do painel; as maiores saem com um parâmetro por linha. */
const ONE_LINE = 48;

/** A assinatura para o painel de documentação: um parâmetro por linha quando ela é comprida. */
export function signatureCode(s: Signature): string {
  if (s.bare || s.params.length < 2 || s.label.length <= ONE_LINE) return s.label;
  const open = s.label.indexOf('(');
  const lines = s.params.map((p, i) => {
    const next = s.params[i + 1];
    const text = p.optional ? `[${i > 0 ? ', ' : ''}${p.label}]` : p.label;
    return `  ${text}${next && !next.optional ? ',' : ''}`;
  });
  return `${s.label.slice(0, open + 1)}\n${lines.join('\n')}\n)${s.suffix ? ` ${s.suffix}` : ''}${s.returns ? ` → ${s.returns}` : ''}`;
}

export function fn(kinds: string, label: string, text: string, example?: string, result?: string): SqlDoc {
  const { name, signature } = parseSignature(label);
  return {
    name,
    what: 'function',
    kinds: kindsOf(kinds),
    code: signatureCode(signature),
    text,
    ...(example ? { example } : {}),
    ...(result !== undefined ? { result } : {}),
    signature,
    ...(signature.returns === 'table' ? { table: true } : {}),
  };
}

/** `kinds` terminado em `!`: a palavra começa um comando. */
export function kw(kinds: string, name: string, syntax: string | string[], text: string, example?: string): SqlDoc {
  return { name, what: 'keyword', kinds: kindsOf(kinds), code: typeof syntax === 'string' ? syntax : syntax.join('\n'), text, ...(example ? { example } : {}), ...(kinds.endsWith('!') ? { starts: true } : {}) };
}

/** `code` é o tipo como se escreve: `DECIMAL(precision, scale)`. */
export function ty(kinds: string, code: string, text: string): SqlDoc {
  return { name: code.replace(/\(.*$/, ''), what: 'type', kinds: kindsOf(kinds), code, text };
}
