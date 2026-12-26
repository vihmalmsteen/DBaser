// ---------------------------------------------------------------------------------------------------------------------
// O texto de uma célula Python: o que ela define no nível de cima e o que ela usa de fora. É uma leitura do texto, não do Python
// (que pode nem estar iniciado): serve às dependências, ao grafo e ao autocomplete.
// ---------------------------------------------------------------------------------------------------------------------

/** O que fica no lugar de cada caractere de uma string (comentário vira espaço). */
const IN_STRING = '\u0001';
const WORD = /[\p{L}\p{N}_]/u;
const NAME = '[\\p{L}_][\\p{L}\\p{N}_]*';

/** O código com o mesmo tamanho, sem o que há dentro das strings (nem as quebras de linha delas) e dos comentários. */
export function maskPython(code: string): string {
  const out = code.split('');
  const n = code.length;
  for (let i = 0; i < n; ) {
    const c = code[i]!;
    if (c === '#') {
      while (i < n && code[i] !== '\n') out[i++] = ' ';
      continue;
    }
    if (c !== '"' && c !== "'") {
      i++;
      continue;
    }
    const triple = code.startsWith(c.repeat(3), i);
    const close = triple ? c.repeat(3) : c;
    let j = i + close.length;
    while (j < n && !code.startsWith(close, j) && (triple || code[j] !== '\n')) j += code[j] === '\\' ? 2 : 1;
    const end = Math.min(n, j < n && code[j] === '\n' && !triple ? j : j + close.length);
    // o prefixo (r, b, f...) faz parte da string
    let from = i;
    while (from > 0 && i - from < 2 && /[rbuf]/i.test(code[from - 1]!)) from--;
    if (from > 0 && WORD.test(code[from - 1]!)) from = i;
    for (let k = from; k < end; k++) out[k] = IN_STRING;
    i = end;
  }
  return out.join('');
}

/** Um comando do nível de cima que dá nome a alguma coisa. */
interface Binding {
  start: number;
  end: number;
  names: string[];
  /** Os trechos do comando em que os nomes estão sendo definidos, e não lidos. */
  targets: [number, number][];
}

/** Os comandos do nível de cima (sem recuo), cada um com as linhas de continuação dele. */
function topStatements(masked: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  let depth = 0;
  let start = 0;
  let indented = /^[ \t]/.test(masked);
  const push = (end: number) => {
    if (!indented && masked.slice(start, end).trim() !== '') out.push({ start, end });
  };
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i]!;
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && c === ';') {
      push(i);
      start = i + 1;
    } else if (c === '\n' && depth === 0 && !/\\\r?$/.test(masked.slice(Math.max(0, i - 2), i))) {
      push(i);
      start = i + 1;
      indented = /[ \t]/.test(masked[start] ?? '');
    }
  }
  push(masked.length);
  return out;
}

/** `a`, `a, b`, `(a, *b)`: os nomes, ou `undefined` se o trecho não é só isso (`df["x"]`, `obj.campo`). */
function targetNames(text: string): string[] | undefined {
  const names = text.replace(/[()[\]*]/g, ' ').split(',').map((s) => s.trim()).filter(Boolean);
  const name = new RegExp(`^${NAME}$`, 'u');
  return names.length > 0 && names.every((s) => name.test(s)) && !/[\p{L}\p{N}_\])]\s*[[(]/u.test(text) ? names : undefined;
}

function bindingOf(masked: string, { start, end }: { start: number; end: number }): Binding | undefined {
  const lead = masked.slice(start, end).match(/^\s*/)![0].length;
  const from = start + lead;
  const text = masked.slice(from, end);
  const make = (names: string[], targets: [number, number][]): Binding | undefined => (names.length > 0 ? { start: from, end, names, targets: targets.map(([a, b]) => [from + a, from + b]) } : undefined);
  let m: RegExpMatchArray | null;
  if ((m = text.match(new RegExp(`^((?:async\\s+)?(?:def|class)\\s+)(${NAME})`, 'u')))) return make([m[2]!], [[m[1]!.length, m[0].length]]);
  if ((m = text.match(/^(?:import|from\s+[^\s]+\s+import)\s+\(?([\s\S]+?)\)?\s*$/))) {
    const plain = text.startsWith('import');
    const names = m[1]!.split(',').flatMap((part) => {
      const [what = '', as] = part.replace(/\\/g, ' ').trim().split(/\s+as\s+/);
      const name = (as ?? (plain ? what.split('.')[0]! : what)).trim();
      return new RegExp(`^${NAME}$`, 'u').test(name) ? [name] : [];
    });
    return make(names, [[0, text.length]]);
  }
  if ((m = text.match(/^((?:async\s+)?for\s+)([\s\S]+?)\sin\s/))) return make(targetNames(m[2]!) ?? [], [[m[1]!.length, m[1]!.length + m[2]!.length]]);
  if (/^(?:async\s+)?with\s/.test(text)) {
    const found = [...text.matchAll(new RegExp(`\\sas\\s+(${NAME})`, 'gu'))];
    return make(found.map((f) => f[1]!), found.map((f) => [f.index!, f.index! + f[0].length]));
  }
  // atribuição: `a = b = valor`, `a, b = ...`, `a: Tipo = valor`, `a += 1` (que também lê)
  const names: string[] = [];
  const targets: [number, number][] = [];
  let depth = 0;
  let segment = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    if (c !== '=' || depth !== 0) continue;
    if (text[i + 1] === '=') {
      i++;
      continue;
    }
    const op = /(?:[-+%&|^@]|\*\*?|\/\/?|<<|>>)$/.exec(text.slice(segment, i));
    if (!op && /[<>!:]/.test(text[i - 1] ?? '')) continue;
    const target = text.slice(segment, op ? i - op[0].length : i).replace(/:[\s\S]*$/, '');
    const found = targetNames(target);
    if (found) {
      names.push(...found);
      if (!op) targets.push([segment, segment + target.length]);
    }
    segment = i + 1;
  }
  return make(names, targets);
}

/** Os comandos do nível de cima que definem nomes, na ordem. */
export function pythonBindings(code: string): Binding[] {
  const masked = maskPython(code);
  return topStatements(masked).flatMap((s) => bindingOf(masked, s) ?? []);
}

/**
 * Os nomes que uma célula Python define no nível de cima (atribuição, `def`, `class`, `import`, `for`, `with ... as`): outra célula
 * Python que os use depende desta (as variáveis vivem no mesmo processo).
 */
export function pythonDefinitions(code: string): string[] {
  return [...new Set(pythonBindings(code).flatMap((b) => b.names))];
}

/**
 * O que está sendo escrito em `offset`: os nomes antes do ponto (`['pd', 'io']` em `pd.io.|`; vazio num nome solto). Nada dentro de uma
 * string ou de um comentário, depois do resultado de uma expressão (`f().|`) e onde se escreve um nome novo ou um módulo.
 */
export function pythonPathAt(code: string, offset: number): string[] | undefined {
  const masked = maskPython(code);
  if (offset > 0 && masked[offset - 1] !== code[offset - 1]) return undefined;
  const before = masked.slice(0, offset);
  if (/(?:^|\n)[ \t]*(?:import|from|def|class)\s[^\n(]*$/.test(before)) return undefined;
  const m = new RegExp(`((?:${NAME}\\.)*)([\\p{L}\\p{N}_]*)$`, 'u').exec(before)!;
  if (before[m.index - 1] === '.' || /^\p{N}/u.test(m[2]!)) return undefined;
  return m[1]!.split('.').filter(Boolean);
}
