// ---------------------------------------------------------------------------------------------------------------------
// O impressor do formatador: recebe a estrutura do comando (grupos, recuos e pontos em que a linha pode quebrar) e decide onde
// ela quebra. Um grupo fica em uma linha só quando cabe na largura; se não cabe, todas as quebras dele viram linhas novas.
// ---------------------------------------------------------------------------------------------------------------------

export type Doc =
  | string
  | Doc[]
  | { t: 'group'; c: Doc; broken?: boolean }
  | { t: 'indent'; c: Doc }
  /** `space`: espaço ou quebra; `soft`: nada ou quebra; `hard`: sempre quebra; `blank`: quebra com uma linha em branco. */
  | { t: 'line'; mode: 'space' | 'soft' | 'hard' | 'blank' }
  /** Itens separados por espaço, com quantos couberem em cada linha. */
  | { t: 'fill'; items: Doc[] }
  /** Comentário de fim de linha: espera a próxima quebra, então nunca engole o código que vem depois dele. */
  | { t: 'suffix'; text: string };

export const group = (c: Doc): Doc => ({ t: 'group', c });
export const indent = (c: Doc): Doc => ({ t: 'indent', c });
export const line: Doc = { t: 'line', mode: 'space' };
export const soft: Doc = { t: 'line', mode: 'soft' };
export const hard: Doc = { t: 'line', mode: 'hard' };
export const blank: Doc = { t: 'line', mode: 'blank' };
export const fill = (items: Doc[]): Doc => ({ t: 'fill', items });
export const suffix = (text: string): Doc => ({ t: 'suffix', text });
export const join = (sep: Doc, docs: Doc[]): Doc[] => docs.flatMap((d, i) => (i === 0 ? [d] : [sep, d]));

/** Marca os grupos que têm uma quebra obrigatória dentro: eles nunca ficam em uma linha só. */
function propagate(doc: Doc): boolean {
  if (typeof doc === 'string') return false;
  if (Array.isArray(doc)) {
    let any = false;
    for (const d of doc) if (propagate(d)) any = true;
    return any;
  }
  switch (doc.t) {
    case 'group':
      return (doc.broken = propagate(doc.c));
    case 'indent':
      return propagate(doc.c);
    case 'fill':
      return propagate(doc.items);
    case 'line':
      return doc.mode === 'hard' || doc.mode === 'blank';
    case 'suffix':
      return true;
  }
}

export interface PrintOptions {
  width: number;
  /** Um nível de recuo: espaços ou uma tabulação. */
  indent: string;
  /** Quantas colunas uma tabulação ocupa. */
  tabSize: number;
  eol: string;
}

interface Command {
  level: number;
  flat: boolean;
  doc: Doc;
  /** Continuação de um `fill`: o item seguinte. */
  next?: number;
}

export function print(doc: Doc, options: PrintOptions): string {
  propagate(doc);
  const { width, eol } = options;
  const step = options.indent.includes('\t') ? options.tabSize : options.indent.length;
  const out: string[] = [];
  const stack: Command[] = [{ level: 0, flat: false, doc }];
  let suffixes: string[] = [];
  let column = 0;
  let level = 0;
  let atStart = true;
  let afterBlank = true; // no começo do texto não entra linha em branco

  const write = (text: string): void => {
    if (text === '') return;
    if (atStart) {
      text = text.replace(/^ +/, '');
      if (text === '') return;
      out.push(options.indent.repeat(level));
      column = level * step;
      atStart = false;
      afterBlank = false;
    }
    out.push(text);
    const nl = text.lastIndexOf('\n');
    column = nl < 0 ? column + text.length : text.length - nl - 1;
  };
  const trimEnd = (): void => {
    while (out.length && /^ +$/.test(out[out.length - 1]!)) out.pop();
    if (out.length) out[out.length - 1] = out[out.length - 1]!.replace(/ +$/, '');
  };
  const flush = (): void => {
    const pending = suffixes;
    suffixes = [];
    pending.forEach((text, i) => {
      if (i > 0) breakLine(level);
      if (!atStart) {
        trimEnd();
        out.push(' ');
      }
      write(text);
    });
  };
  const breakLine = (to: number): void => {
    if (suffixes.length) flush();
    if (!atStart) {
      trimEnd();
      out.push(eol);
      atStart = true;
      column = 0;
    }
    level = to;
  };

  /** O que vem até a próxima quebra possível cabe no resto da linha? */
  const fits = (first: Command): boolean => {
    let room = width - (atStart ? first.level * step : column);
    const todo: Command[] = [first];
    let rest = stack.length;
    while (room >= 0) {
      const cmd = todo.pop() ?? (rest > 0 ? stack[--rest] : undefined);
      if (!cmd) return true;
      const d = cmd.doc;
      if (typeof d === 'string') {
        const nl = d.indexOf('\n');
        if (nl >= 0) return room - nl >= 0;
        room -= d.length;
      } else if (Array.isArray(d)) {
        for (let i = d.length - 1; i >= 0; i--) todo.push({ ...cmd, doc: d[i]! });
      } else if (d.t === 'line') {
        if (!cmd.flat || d.mode === 'hard' || d.mode === 'blank') return true;
        if (d.mode === 'space') room -= 1;
      } else if (d.t === 'group') {
        todo.push({ ...cmd, flat: cmd.flat && !d.broken, doc: d.c });
      } else if (d.t === 'indent') {
        todo.push({ ...cmd, doc: d.c });
      } else if (d.t === 'fill') {
        for (let i = d.items.length - 1; i >= (cmd.next ?? 0); i--) {
          todo.push({ level: cmd.level, flat: cmd.flat, doc: d.items[i]! });
          if (i > 0) todo.push({ level: cmd.level, flat: cmd.flat, doc: line });
        }
      }
    }
    return false;
  };

  while (stack.length) {
    const cmd = stack.pop()!;
    const d = cmd.doc;
    if (typeof d === 'string') {
      write(d);
    } else if (Array.isArray(d)) {
      for (let i = d.length - 1; i >= 0; i--) stack.push({ level: cmd.level, flat: cmd.flat, doc: d[i]! });
    } else if (d.t === 'group') {
      const flat = { level: cmd.level, flat: true, doc: d.c };
      stack.push(cmd.flat ? { ...flat, flat: !d.broken } : !d.broken && fits(flat) ? flat : { ...flat, flat: false });
    } else if (d.t === 'indent') {
      stack.push({ level: cmd.level + 1, flat: cmd.flat, doc: d.c });
    } else if (d.t === 'suffix') {
      suffixes.push(d.text);
    } else if (d.t === 'fill') {
      const i = cmd.next ?? 0;
      if (i >= d.items.length) continue;
      const item: Command = { level: cmd.level, flat: cmd.flat, doc: d.items[i]! };
      if (i > 0) {
        // o item vai na mesma linha se couber inteiro nela, com o espaço antes
        if (cmd.flat || fits({ level: cmd.level, flat: true, doc: [' ', d.items[i]!] })) write(' ');
        else breakLine(cmd.level);
      }
      stack.push({ ...cmd, next: i + 1 }, item);
    } else if (cmd.flat && (d.mode === 'space' || d.mode === 'soft')) {
      if (d.mode === 'space') write(' ');
    } else {
      breakLine(cmd.level);
      if (d.mode === 'blank' && !afterBlank) {
        out.push(eol);
        afterBlank = true;
      }
    }
  }
  if (suffixes.length) flush();
  trimEnd();
  return out.join('');
}
