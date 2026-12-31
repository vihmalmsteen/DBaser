import { formatted } from './format';
import { t } from './i18n';
import { LETTERS, type Signature, type SqlDoc } from './reference/entry';
import { ANY_KIND, databasesOf } from './sqlReference';

// ---------------------------------------------------------------------------------------------------------------------
// O texto do painel de documentação do autocomplete e do Parameter Info, em Markdown. O painel do autocomplete tem largura fixa e
// não quebra linhas de código: o que passa dela fica escondido. Por isso todo código sai daqui já quebrado na largura. Sem `vscode`.
// ---------------------------------------------------------------------------------------------------------------------

/** Quantas letras cabem em uma linha do painel do autocomplete com a fonte padrão do editor (14). */
export const PANEL_COLUMNS = 36;

/** Palavras que continuam a de antes (ORDER BY, PRIMARY KEY, CROSS APPLY): não começam uma linha. */
const GLUED = new Set('BY KEY NULL JOIN APPLY EXISTS GROUP ROW ONLY FIRST LAST ASC DESC PRECEDING FOLLOWING IN SET'.split(' '));
/** O texto termina (ou começa) com uma palavra em maiúsculas, isto é, da linguagem. */
const endsUpper = (text: string): boolean => /(?:^|[^\w])[A-Z_]{2,}$/.test(text);
const startsUpper = (text: string): boolean => /^[A-Z_]{2,}(?:\W|$)/.test(text);

interface Break {
  /** Onde a linha termina, e onde começa a próxima. */
  at: number;
  next: number;
  cost: number;
}

/**
 * Onde dá para quebrar uma linha (nos espaços fora de textos entre aspas e, em último caso, depois de abrir parênteses), e quanto
 * custa: dentro de parênteses é pior.
 */
function breaks(line: string, from: number): Break[] {
  const out: Break[] = [];
  let quote = '';
  let depth = 0;
  for (let i = from; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === "'" || c === '"' || c === '`') quote = c;
    else if ('([{'.includes(c)) {
      depth++;
      if (c === '(' && line[i + 1] !== ')' && line[i + 1] !== undefined) out.push({ at: i + 1, next: i + 1, cost: 100 });
    } else if (')]}'.includes(c)) depth--;
    else if (c === ' ' && line[i + 1] !== ' ') {
      const before = /\S+\s*$/.exec(line.slice(0, i))?.[0].trim() ?? '';
      const after = /^\S+/.exec(line.slice(i + 1))?.[0] ?? '';
      let cost = Math.max(depth, 0) * 10;
      if (/^[-=.+*/%<>]/.test(after) || /[|=]$/.test(before) || after === '(' || GLUED.has(after.replace(/\W+$/, ''))) cost += 12;
      // DATE '2024-05-17' é uma coisa só: melhor quebrar depois do parêntese
      else if (endsUpper(before) && /^'/.test(after)) cost += 120;
      // o nome fica com a palavra que o apresenta (ON tabela); melhor antes de uma palavra da linguagem do que entre dois nomes
      else if (endsUpper(before) && before !== 'THEN' && !/^[[|→]/.test(after)) cost += after.startsWith('(') ? 2 : startsUpper(after) ? 4 : 6;
      else if ((/^[a-z@]/.test(after) && /[\w)\]]$/.test(before)) || (/\d$/.test(before) && startsUpper(after))) cost += before.endsWith(')') ? 1 : 3;
      // RANK() OVER (...): junto, se der para quebrar em outro lugar
      else if (after === 'OVER') cost += 1;
      out.push({ at: i, next: i + 1, cost });
    }
  }
  return out;
}

/** Uma linha de código em linhas de até `width` letras; as que continuam entram um nível a mais. Só mudam espaços. */
function fitLine(line: string, width: number): string[] {
  if (line.length <= width) return [line];
  const indent = /^\s*/.exec(line)![0];
  const comment = /^(\s*)--\s*(.*)$/.exec(line);
  if (comment) {
    const lines = [`${indent}--`];
    // uma palavra maior que a linha (um hash) é cortada: é um comentário, e assim aparece inteira
    const room = Math.max(width - indent.length - 3, 8);
    for (const word of comment[2]!.split(/\s+/).flatMap((w) => w.match(new RegExp(`.{1,${room}}`, 'gu')) ?? [])) {
      const last = lines[lines.length - 1]!;
      if (last.length + 1 + word.length <= width || last === `${indent}--`) lines[lines.length - 1] = `${last} ${word}`;
      else lines.push(`${indent}-- ${word}`);
    }
    return lines;
  }
  const places = breaks(line, indent.length);
  const trailing = places.find((p) => line.startsWith('--', p.next));
  if (trailing) return [...fitLine(line.slice(0, trailing.at).trimEnd(), width), ...fitLine(indent + line.slice(trailing.next), width)];
  const fit = places.filter((p) => p.at <= width);
  // entre lugares igualmente bons, o mais à direita; uma primeira linha curta demais desperdiça o painel
  const short = (at: number): number => (at - indent.length < width / 3 ? 14 : 0);
  const best = fit.length ? fit.reduce((a, b) => (b.cost + short(b.at) <= a.cost + short(a.at) ? b : a)) : places.find((p) => p.cost < 100);
  if (!best) return [line];
  const rest = line.slice(best.next);
  // uma linha que já é a continuação de opcionais (`[NOT NULL] [DEFAULT valor]`) segue no mesmo nível
  const deeper = indent && line.startsWith('[', indent.length) && rest.startsWith('[') ? indent : `${indent}  `;
  return [line.slice(0, best.at).trimEnd(), ...fitLine(deeper + rest, width).map((l, i) => (i > 0 && l.startsWith(`${deeper}  `) ? l.slice(2) : l))];
}

/** Um código qualquer (sintaxe, exemplo) na largura do painel: só mudam espaços e quebras de linha. */
export function fitCode(code: string, width: number): string {
  const out: string[] = [];
  // o recuo das linhas quebradas que abriram um parêntese: o que está dentro dele, até fechar, entra junto
  const moved: number[] = [];
  for (const line of code.split('\n')) {
    const indent = /^\s*/.exec(line)![0].length;
    const lines = fitLine('  '.repeat(moved.length) + line, width);
    out.push(...lines);
    if (moved.length > 0 && indent <= moved[moved.length - 1]!) moved.pop();
    if (lines.length > 1 && line.endsWith('(')) moved.push(indent);
  }
  return out.join('\n');
}

/** A assinatura na largura do painel: em uma linha; com o tipo devolvido embaixo; ou com um parâmetro por linha. */
export function signatureCode(s: Signature, width: number): string {
  if (s.label.length <= width) return s.label;
  const arrow = s.returns ? s.label.lastIndexOf(` → ${s.returns}`) : -1;
  const head = arrow < 0 ? s.label : s.label.slice(0, arrow);
  if (arrow > 0 && head.length <= width) return `${head}\n${fitCode(`  → ${s.returns}`, width)}`;
  if (s.bare || s.params.length < 2) return fitCode(s.label, width);
  const lines = s.params.map((p, i) => {
    const next = s.params[i + 1];
    const text = p.optional ? `[${i > 0 ? ', ' : ''}${p.label}]` : p.label;
    return `  ${text}${next && !next.optional ? ',' : ''}`;
  });
  return fitCode(`${s.label.slice(0, s.label.indexOf('(') + 1)}\n${lines.join('\n')}\n)${s.suffix ? ` ${s.suffix}` : ''}${s.returns ? ` → ${s.returns}` : ''}`, width);
}

/**
 * O exemplo na largura do painel, arrumado pelo formatador de SQL quando não cabe em uma linha. Compacto, cada cláusula ocupa o
 * mínimo de linhas em vez de abrir um item em cada.
 */
export function exampleCode(sql: string, kind: string, width: number, compact = false): string {
  if (sql.length <= width) return sql;
  return fitCode(formatted(sql, { kind, keywordCase: 'preserve', functionCase: 'preserve', lineWidth: compact ? 1000 : width, indent: '  ', tabSize: 2, eol: '\n' }), width);
}

/** O exemplo e o que ele devolve, ao lado se couber. */
function exampleWithResult(d: SqlDoc, width: number, compact?: boolean): string {
  const kind = Object.keys(LETTERS).find((k) => d.kinds.includes(LETTERS[k]!)) ?? ANY_KIND;
  const code = exampleCode(d.example!, kind, width, compact);
  if (d.result === undefined) return code;
  const side = `${code}  -- ${d.result}`;
  return !code.includes('\n') && side.length <= width ? side : `${code}\n${fitCode(`-- ${d.result}`, width)}`;
}

const fence = (code: string): string => '```sql\n' + code.split('```').join("'''") + '\n```';
/** Texto que veio do banco (comentário de uma função) entra no painel como texto, sem virar formatação nem link. */
const escape = (text: string): string => text.replace(/[\\`*_{}[\]()#+\-.!|<>~]/g, '\\$&');
/** Nas nossas descrições só `*`, `_`, `<`, `[` e `|` precisam de cuidado (`COUNT(*)`, `group_concat_max_len`). */
const escapeOwn = (text: string): string => text.replace(/[\\*_<[\]|]/g, '\\$&');

/** Quantas formas de escrever cabem no painel (o DuckDB tem funções com dezenas). */
const MAX_VARIANTS = 6;

export interface PanelOptions {
  /** Diz de que bancos é cada forma. */
  databases?: boolean;
  /** `false` deixa a assinatura de fora (o Parameter Info já a mostra). */
  code?: boolean;
  /** Quantas letras cabem em uma linha. */
  columns?: number;
  /** Exemplos em menos linhas (o Parameter Info também é baixo). */
  compact?: boolean;
}

/** O painel de documentação: a assinatura em SQL, um traço, a descrição e o exemplo. */
export function docMarkdown(docs: SqlDoc[], options: PanelOptions = {}): string {
  const width = options.columns ?? PANEL_COLUMNS;
  const shown = docs.slice(0, MAX_VARIANTS);
  const codeOf = (d: SqlDoc): string => (d.signature ? signatureCode(d.signature, width) : fitCode(d.code, width));
  const body = (d: SqlDoc): string => {
    const out: string[] = [];
    if (d.text) out.push(d.fromDatabase ? escape(d.text) : escapeOwn(d.text));
    if (d.example) out.push(`**${t('Example')}**\n${fence(exampleWithResult(d, width, options.compact))}`);
    return out.join('\n\n');
  };
  // Formas com o mesmo texto e sem exemplo próprio (sobrecargas do banco) ficam juntas em um bloco só.
  const groups: Array<{ code: string[]; doc: SqlDoc; docs: SqlDoc[] }> = [];
  for (const d of shown) {
    // com os bancos à mostra, só se junta o que se escreve igual (cada forma diz de que bancos é)
    const same = groups.find((g) => g.doc.text === d.text && (options.databases ? g.doc.code === d.code : g.doc.example === d.example));
    if (same) {
      if (!same.code.includes(codeOf(d))) same.code.push(codeOf(d));
      same.docs.push(d);
    } else groups.push({ code: [codeOf(d)], doc: d, docs: [d] });
  }
  const parts = groups.map((g) => {
    const text = body(g.doc);
    // no Parameter Info, na mesma linha da descrição: ele é baixo
    if (options.code === false) return options.databases ? `*${databasesOf(g.docs)}:* ${text}` : text;
    // com uma forma só, a lista já diz de que bancos ela é
    const where = options.databases && groups.length > 1 ? `\n\n*${databasesOf(g.docs)}*` : '';
    return `${fence(g.code.join('\n'))}${text ? '\n\n---\n\n' : ''}${text}${where}`;
  });
  if (docs.length > shown.length) parts.push(t('And {0} more forms.', docs.length - shown.length));
  return parts.join('\n\n---\n\n');
}
