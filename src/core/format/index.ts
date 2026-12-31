import { tokenOptionsFor } from '../completion';
import { ANY_KIND } from '../sqlReference';
import { atomsOf, dollarBody, sameSql, type Atom, type AtomOptions } from './atoms';
import type { CaseOptions } from './layout';
import { nest } from './nodes';
import { print } from './printer';
import { Script, type Entry } from './script';

// ---------------------------------------------------------------------------------------------------------------------
// O formatador de SQL. Só muda espaços, quebras de linha e a caixa das palavras da linguagem: cada comando formatado é lido de
// novo e comparado com o original, e se algo além disso mudou ele fica como estava. Sem `vscode`.
// ---------------------------------------------------------------------------------------------------------------------

export type { Case } from './layout';

export interface FormatOptions extends CaseOptions {
  /** O tipo da conexão, ou `ANY_KIND`: aí o banco é deduzido do texto. */
  kind: string;
  /** A largura que uma linha tenta não passar. */
  lineWidth: number;
  /** Um nível de recuo. */
  indent: string;
  tabSize: number;
  eol: string;
}

export interface TextChange {
  start: number;
  end: number;
  text: string;
}

/** Sem conexão, o jeito de ler o texto sai do que só um banco escreve. */
export function guessKind(text: string): string {
  if (/^\s*delimiter\s+\S/im.test(text) || /`|\bauto_increment\b|\bengine\s*=/i.test(text)) return 'mysql';
  if (/^\s*go\s*$/im.test(text) || /\bdbo\.|\bnvarchar\b|\bidentity\s*\(|\bselect\s+top\b|\bbegin\s+(?:try|tran)\b|\bnolock\b/i.test(text)) return 'mssql';
  if (/(?:^|[\s(=,])@\w/.test(text)) return /\bdeclare\s+@|\bexec\b/i.test(text) ? 'mssql' : 'mysql';
  if (/(?:\bfrom|\bjoin|\binto|\btable|\bselect|\bupdate|\.)\s*\[\w[^\]]*\]/i.test(text)) return 'mssql';
  return 'postgres';
}

const optionsFor = (kind: string): AtomOptions => ({ ...tokenOptionsFor(kind), ...(kind === 'mssql' || kind === 'mysql' || kind === 'databricks' ? { atVariables: true } : {}) });

/** Lê o texto do jeito do banco; sem conexão, tenta os outros jeitos se sobrar um texto ou comentário aberto. */
function read(text: string, kind: string): { kind: string; options: AtomOptions; atoms: Atom[] } {
  const kinds = kind === ANY_KIND ? [...new Set([guessKind(text), 'postgres', 'mysql', 'mssql'])] : [kind];
  const tries = kinds.map((k) => ({ kind: k, options: optionsFor(k) }));
  for (const t of tries) {
    const atoms = atomsOf(text, t.options);
    if (t === tries[tries.length - 1] || !atoms.some((a) => a.kind === 'raw' && /['"`*]/.test(a.text) && a.end >= text.trimEnd().length)) return { ...t, atoms };
  }
  return { ...tries[0]!, atoms: atomsOf(text, tries[0]!.options) };
}

/** As linguagens de função do PostgreSQL cujo corpo é SQL; um corpo em Python não pode ter os recuos trocados. */
function formatBodies(atoms: Atom[], options: FormatOptions, kind: string): void {
  let from = 0;
  for (let i = 0; i <= atoms.length; i++) {
    if (i < atoms.length && atoms[i]!.up !== ';') continue;
    const statement = atoms.slice(from, i);
    from = i + 1;
    const code = statement.filter((a) => a.kind !== 'comment');
    const language = code[code.findIndex((a) => a.up === 'LANGUAGE') + 1]?.text.replace(/'/g, '').toLowerCase();
    const isDo = code[0]?.up === 'DO';
    const named = code.some((a) => a.up === 'LANGUAGE');
    if (!isDo && !(code[0]?.up === 'CREATE' && code.some((a) => a.up === 'FUNCTION' || a.up === 'PROCEDURE'))) continue;
    if (named ? language !== 'sql' && language !== 'plpgsql' : !isDo) continue;
    for (const a of code) {
      const parts = a.kind === 'string' ? dollarBody(a.text) : undefined;
      if (!parts || !parts.body.trim()) continue;
      const body = formatText(parts.body, { ...options, kind }, { plpgsql: language !== 'sql' });
      if (body === undefined) continue;
      a.body = !parts.body.includes('\n') && !body.includes('\n') ? `${parts.tag} ${body} ${parts.tag}` : `${parts.tag}${options.eol}${body}${options.eol}${parts.tag}`;
    }
  }
}

export interface Piece extends Entry {
  text: string;
  /** Ficou como estava: formatado, não seria o mesmo comando. */
  kept?: boolean;
}

/** Os comandos do texto, cada um já formatado. */
export function pieces(text: string, options: FormatOptions, plpgsql = false): Piece[] {
  const { kind, options: atomOptions, atoms } = read(text, options.kind);
  if (atomOptions.dollarQuotes !== false) formatBodies(atoms, options, kind);
  const { keywordCase, functionCase } = options;
  const entries = new Script(nest(atoms), { keywordCase, functionCase, tsql: kind === 'mssql', plpgsql }).entries();
  return entries.map((e) => {
    const source = text.slice(e.first.start, e.last.end);
    const verbatim = ['raw', 'comment', 'delimiter'].includes(e.first.kind) && e.first === e.last;
    const printed = verbatim ? e.first.text : print(e.doc, { width: options.lineWidth, indent: options.indent, tabSize: options.tabSize, eol: options.eol });
    return sameSql(source, printed, atomOptions) ? { ...e, text: printed } : { ...e, text: source, kept: true };
  });
}

/** Junta os comandos: uma linha em branco onde havia, e entre os que estavam na mesma linha e agora ocupam várias. */
function assemble(list: Piece[], eol: string): string {
  let out = '';
  for (const [i, p] of list.entries()) {
    const before = list[i - 1];
    if (before) {
      const tall = p.text.includes('\n') || before.text.includes('\n');
      out += p.joined ? '' : p.first.lines > 1 || (p.first.lines === 0 && tall && !before.open) ? eol + eol : eol;
    }
    out += p.text;
  }
  return out;
}

function formatText(text: string, options: FormatOptions, inner: { plpgsql: boolean }): string | undefined {
  try {
    return assemble(pieces(text, options, inner.plpgsql), options.eol);
  } catch {
    return undefined;
  }
}

/**
 * O que mudar no texto para formatá-lo. Com `range`, só os comandos que ele toca (inteiros: metade de um comando não tem uma
 * forma certa). Vazio quando já está formatado, ou quando não deu para ler o texto.
 */
export function formatSql(text: string, options: FormatOptions, range?: { start: number; end: number }): TextChange[] {
  let list: Piece[];
  try {
    list = pieces(text, options);
  } catch {
    return [];
  }
  if (range) list = list.filter((p) => p.last.end >= range.start && p.first.start <= range.end);
  const [first, last] = [list[0], list[list.length - 1]];
  if (!first || !last) return [];
  const lineStart = text.lastIndexOf('\n', first.first.start - 1) + 1;
  let start = text.slice(lineStart, first.first.start).trim() === '' ? lineStart : first.first.start;
  let end = last.last.end;
  let out = assemble(list, options.eol);
  if (!range) {
    start = 0;
    end = text.length;
    if (/\n\s*$/.test(text)) out += options.eol;
  }
  return text.slice(start, end) === out ? [] : [{ start, end, text: out }];
}

/** O texto inteiro formatado. */
export function formatted(text: string, options: FormatOptions): string {
  const [change] = formatSql(text, options);
  return change ? text.slice(0, change.start) + change.text + text.slice(change.end) : text;
}

/** Os dois textos são o mesmo SQL, só arrumado de outro jeito (espaços, quebras de linha e caixa das palavras da linguagem)? */
export function onlyReformatted(before: string, after: string, kind: string): boolean {
  if (before === after) return true;
  // o formatador não acrescenta nem tira nada além de espaços: com outro tamanho, nem precisa formatar (é o caso de quem está digitando)
  const size = (s: string): number => s.replace(/\s+/g, '').length;
  if (size(before) !== size(after)) return false;
  const options: FormatOptions = { kind, keywordCase: 'upper', functionCase: 'upper', lineWidth: 80, indent: '  ', tabSize: 2, eol: '\n' };
  return formatted(before, options).trim() === formatted(after, options).trim();
}
