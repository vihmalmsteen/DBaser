import { routineDoc, docsFor, type Param, type SqlDoc } from './sqlReference';
import { dollarBody, tokenize, type Token, type TokenizeOptions } from './sqlContext';
import type { RoutineInfo } from './types';

// ---------------------------------------------------------------------------------------------------------------------
// Parameter Info: em que chamada de função o cursor está, em qual argumento, e que assinaturas ela tem. Sem `vscode`.
// ---------------------------------------------------------------------------------------------------------------------

export interface Call {
  /** O nome como foi escrito: ['dbo', 'calc_total']. */
  parts: string[];
  /** Posição do argumento sob o cursor, a partir de 0. */
  argument: number;
  /** O argumento foi passado pelo nome (`@city = 'x'`, `city => 'x'`, `header = true`). */
  named?: string;
  /** `EXEC nome a, b`: chamada sem parênteses (SQL Server). */
  exec?: boolean;
  /** `CALL nome(...)`. */
  call?: boolean;
}

const isName = (t: Token | undefined): t is Token => !!t && (t.kind === 'word' || t.kind === 'quoted');
const upper = (t: Token | undefined): string => (t?.kind === 'word' ? t.value.toUpperCase() : '');
const isSymbol = (t: Token | undefined, s: string): boolean => !!t && t.kind === 'symbol' && t.text === s;

/** `a.b.c` terminando em `end`: as partes e o índice da primeira ficha. */
function chainBack(toks: Token[], end: number): { parts: string[]; first: number } {
  const parts: string[] = [];
  let j = end;
  while (isName(toks[j])) {
    parts.unshift(toks[j]!.value);
    if (isSymbol(toks[j - 1], '.') && isName(toks[j - 2])) j -= 2;
    else break;
  }
  return { parts, first: j };
}

/** O nome em `nome = valor`, `nome => valor`, `nome := valor` ou `@nome = valor`, no começo de um argumento. */
function namedArgument(toks: Token[]): string | undefined {
  const at = isSymbol(toks[0], '@') ? 1 : 0;
  if (!isName(toks[at])) return undefined;
  const sign = toks[at + 1];
  return isSymbol(sign, '=') || (isSymbol(sign, ':') && isSymbol(toks[at + 2], '=')) ? toks[at]!.value : undefined;
}

/** As chamadas em volta do cursor, da mais interna para a mais externa. Vazio dentro de comentário ou fora de parênteses. */
export function callsAt(text: string, offset: number, options: TokenizeOptions = {}): Call[] {
  const all = tokenize(text, options);
  const body = dollarBody(all, offset);
  if (body) return callsAt(text.slice(body.start, body.end), offset - body.start, options);
  if (all.some((t) => t.kind === 'comment' && offset > t.start && (t.open || t.text.startsWith('--') ? offset <= t.end : offset < t.end))) return [];

  // Só o que vem antes do cursor, no comando em que ele está; dentro de um texto ('mon|') a chamada continua valendo.
  let toks = all.filter((t) => t.kind !== 'comment' && t.start < offset);
  const last = toks[toks.length - 1];
  if (last && last.kind === 'symbol' && last.end > offset) toks = toks.slice(0, -1);
  let from = toks.length;
  while (from > 0 && !isSymbol(toks[from - 1], ';')) from--;
  toks = toks.slice(from);

  const out: Call[] = [];
  let depth = 0;
  let argument = 0;
  let argStart = -1; // índice da primeira ficha do argumento do cursor
  for (let j = toks.length - 1; j >= 0; j--) {
    const t = toks[j]!;
    if (isSymbol(t, ')')) depth++;
    else if (isSymbol(t, '(')) {
      if (depth > 0) {
        depth--;
        continue;
      }
      if (isName(toks[j - 1])) {
        const { parts, first } = chainBack(toks, j - 1);
        const named = namedArgument(toks.slice(argStart < 0 ? j + 1 : argStart));
        out.push({ parts, argument, ...(named ? { named } : {}), ...(upper(toks[first - 1]) === 'CALL' ? { call: true } : {}) });
      }
      argument = 0;
      argStart = -1;
    } else if (depth === 0) {
      if (isSymbol(t, ',')) {
        if (argStart < 0) argStart = j + 1;
        argument++;
      } else if (upper(t) === 'SELECT' && toks.slice(0, j).some((x) => isSymbol(x, '('))) {
        // uma subconsulta dentro dos parênteses não é um argumento
        return out;
      } else if (options.brackets && (upper(t) === 'EXEC' || upper(t) === 'EXECUTE')) {
        // EXEC [@retorno =] nome arg, arg
        let k = j + 1;
        if (isSymbol(toks[k], '@') && isSymbol(toks[k + 2], '=')) k += 3;
        const parts: string[] = [];
        while (isName(toks[k])) {
          parts.push(toks[k]!.value);
          k++;
          if (!isSymbol(toks[k], '.')) break;
          k++;
        }
        // enquanto o nome está sendo digitado ainda não há argumento
        if (parts.length > 0 && offset > (toks[k - 1]?.end ?? offset)) {
          const named = namedArgument(toks.slice(argStart < 0 ? k : argStart));
          out.push({ parts, argument, exec: true, ...(named ? { named } : {}) });
        }
        return out;
      }
    }
  }
  return out;
}

/** As assinaturas do que é chamado: as da referência e as do banco. Uma função do banco com o mesmo nome entra junto. */
export function signaturesOf(call: Call, kind: string, routines: RoutineInfo[] = []): SqlDoc[] {
  const name = call.parts[call.parts.length - 1]!.toLowerCase();
  const schema = call.parts.length > 1 ? call.parts[call.parts.length - 2]!.toLowerCase() : undefined;
  const known = schema === undefined && !call.exec ? docsFor('functions', kind).filter((d) => d.name.toLowerCase() === name && !d.signature!.bare) : [];
  const seen = new Set<string>();
  const own = routines
    .filter((r) => r.name.toLowerCase() === name && (schema === undefined || r.schema?.toLowerCase() === schema) && !(known.length > 0 && r.builtin))
    .filter((r) => !(call.exec && r.kind !== 'procedure'))
    .map((r) => routineDoc(r, kind))
    .filter((d) => !seen.has(d.code) && seen.add(d.code));
  return [...own, ...known];
}

/** O parâmetro a destacar: pelo nome, se o argumento foi nomeado, ou pela posição (o último com `...` vale para o resto). */
export function activeParam(params: Param[], call: Call): number {
  if (call.named) {
    const wanted = call.named.toLowerCase();
    const i = params.findIndex((p) => p.label.toLowerCase().replace(/^@/, '').split(/[\s=]/)[0] === wanted);
    if (i >= 0) return i;
  }
  if (call.argument < params.length) return call.argument;
  return params[params.length - 1]?.variadic ? params.length - 1 : -1;
}

/** Entre várias assinaturas, a primeira em que o argumento atual existe. */
export function activeSignature(docs: SqlDoc[], call: Call): number {
  const fits = docs.findIndex((d) => activeParam(d.signature!.params, call) >= 0);
  return Math.max(fits, 0);
}
