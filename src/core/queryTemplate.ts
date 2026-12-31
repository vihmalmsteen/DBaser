import { tokenOptionsFor } from './completion';
import { t } from './i18n';
import { tokenize, type Token, type TokenizeOptions } from './sqlContext';
import type { JsonValue } from './types';

// ---------------------------------------------------------------------------------------------------------------------
// Os filtros do painel dentro do texto de uma célula:
//
//   SELECT * FROM vendas WHERE ano = 2026 [[AND produto IN ({{produto}})]] [[AND nome LIKE '%{{busca}}%']]
//
// `{{nome}}` vira o valor escolhido, já como literal do banco (vários = separados por vírgula); dentro de um texto entre aspas simples,
// vira o texto, com as aspas dele escapadas. O trecho entre `[[ ]]` só fica se todos os filtros dele tiverem valor. No notebook ninguém
// escolhe nada: os trechos opcionais saem e a célula roda sem filtro.
//
// O que já existia continua valendo: `[[1, 2], [3, 4]]` (listas) só é um trecho opcional se tiver um `{{nome}}` dentro, e um
// `'Olá, {{nome}}'` fora de `[[ ]]` só é trocado se o painel tiver um filtro com esse nome (no notebook, nunca). Sem `vscode`.
// ---------------------------------------------------------------------------------------------------------------------

/** O nome de um filtro, como se escreve entre `{{ }}`. */
export const FILTER_NAME = /^[\p{L}_][\p{L}\p{N}_]{0,62}$/u;
const PLACEHOLDER = /\{\{\s*([\p{L}_][\p{L}\p{N}_]{0,62})\s*\}\}/gu;
/** O fim é o último de uma sequência de `]`: em `[[AND [ano] = t.[x]]]` os três colchetes são `]` + `]]`. */
const OPTIONAL = /\[\[([\s\S]*?)\]\](?!\])/g;

/** O que está escolhido num filtro (`values` vazio = nada) e o tipo da coluna de onde os valores saíram. */
export interface FilterValue {
  values: readonly JsonValue[];
  type?: string;
}

/** Os filtros que existem, pelo nome (em minúsculas). */
export type FilterValues = ReadonlyMap<string, FilterValue>;

export interface TemplateOptions {
  /** O tipo da conexão: diz como o texto é lido (SQL de cada banco, `mongodb` = JavaScript, `redis` = comandos). */
  kind: string;
  /** Como um valor vira literal no banco (`SqlDialect.literal`). Só os bancos SQL usam. */
  literal?(value: JsonValue, type: string): string;
}

/** Onde um `{{nome}}` está no texto. */
interface Spot {
  name: string;
  start: number;
  end: number;
  /** O texto entre aspas em que ele está (ausente = no código). */
  text?: { quote: string; escapes?: boolean };
  /** Não dá para trocar aqui: por quê. */
  refuse?: string;
}

interface Section {
  start: number;
  end: number;
  innerStart: number;
  innerEnd: number;
}

/** Os textos entre aspas e os comentários de um código JavaScript (consultas do MongoDB) ou de comandos do Redis (só as aspas). */
function quotedParts(text: string, js: boolean): { kind: 'text' | 'comment'; quote: string; start: number; end: number }[] {
  const out: ReturnType<typeof quotedParts> = [];
  for (let i = 0; i < text.length; ) {
    const c = text[i]!;
    if (js && c === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      const close = text[i + 1] === '/' ? text.indexOf('\n', i) : text.indexOf('*/', i + 2);
      const end = close < 0 ? text.length : text[i + 1] === '/' ? close : close + 2;
      out.push({ kind: 'comment', quote: '', start: i, end });
      i = end;
    } else if (c === '"' || c === "'" || (js && c === '`')) {
      let j = i + 1;
      while (j < text.length && text[j] !== c && (c === '`' || text[j] !== '\n')) j += text[j] === '\\' ? 2 : 1;
      out.push({ kind: 'text', quote: c, start: i, end: Math.min(text.length, j + 1) });
      i = j + 1;
    } else i++;
  }
  return out;
}

/** Os trechos `[[ ... ]]` com algum filtro dentro. */
function sectionsOf(text: string): Section[] {
  const out: Section[] = [];
  for (const m of text.matchAll(OPTIONAL)) {
    if (m[1]!.search(PLACEHOLDER) >= 0) out.push({ start: m.index, end: m.index + m[0].length, innerStart: m.index + 2, innerEnd: m.index + m[0].length - 2 });
  }
  return out;
}

/** Uma cópia do mesmo tamanho sem as marcas: os colchetes e as chaves não confundem a leitura (no SQL Server, `[` abre um nome). */
function unmarked(text: string, sections: readonly Section[]): string {
  let plain = text.replace(PLACEHOLDER, (m) => 'x'.repeat(m.length));
  for (const s of sections) plain = `${plain.slice(0, s.start)}  ${plain.slice(s.innerStart, s.innerEnd)}  ${plain.slice(s.end)}`;
  return plain;
}

/**
 * O texto como o autocomplete e o Parameter Info devem ler: do mesmo tamanho, sem as marcas. `undefined` = `offset` está dentro de um
 * `{{nome}}`. Serve também com o trecho ainda pela metade (`[[AND ano = `, sem o filtro ou sem o `]]`): no SQL Server, um `[[` esquecido
 * abriria um nome entre colchetes e o resto da consulta sumiria.
 */
export function plainText(text: string, offset: number, kind: string): string | undefined {
  if (!text.includes('{{') && !text.includes('[[')) return text;
  if (/\{\{[ \t]*[\p{L}\p{N}_]*[ \t]*$/u.test(text.slice(Math.max(0, offset - 80), offset))) return undefined;
  // em JavaScript os colchetes contam (listas de listas): só saem os de um trecho completo
  if (kind === 'mongodb' || !text.includes('[[')) return unmarked(text, sectionsOf(text));
  const plain = unmarked(text, []);
  const first = plain.indexOf('[[');
  return plain.slice(0, first) + plain.slice(first).replace(/\[\[|\]\](?!\])/g, '  ');
}

/** Os trechos opcionais de um SQL, para o formatador: cada um é uma peça só, em que ele não mexe. */
export function optionalParts(text: string, options: TokenizeOptions): { start: number; end: number }[] {
  if (!text.includes('{{')) return [];
  const sections = sectionsOf(text);
  if (sections.length === 0) return [];
  const quoted = tokenize(unmarked(text, sections), options).filter((tk) => tk.kind === 'comment' || tk.kind === 'string' || tk.kind === 'quoted');
  return sections.filter((s) => !quoted.some((tk) => tk.start <= s.start && s.start < tk.end)).map(({ start, end }) => ({ start, end }));
}

/** Acha os `{{nome}}` que contam (os de comentários não) e os trechos opcionais. */
function scan(text: string, kind: string): { spots: Spot[]; sections: Section[] } {
  if (!text.includes('{{')) return { spots: [], sections: [] };
  const sections = sectionsOf(text);
  const plain = unmarked(text, sections);
  const spots: Spot[] = [];
  const found = [...text.matchAll(PLACEHOLDER)].map((m) => ({ name: m[1]!, start: m.index, end: m.index + m[0].length }));
  let skipped: (at: number) => boolean;
  if (kind === 'mongodb' || kind === 'redis') {
    const parts = quotedParts(plain, kind === 'mongodb');
    const partAt = (at: number) => parts.find((p) => p.start <= at && at < p.end);
    skipped = (at) => partAt(at) !== undefined;
    for (const f of found) {
      const part = partAt(f.start);
      if (part?.kind === 'comment') continue;
      spots.push({ ...f, ...(part ? { text: { quote: part.quote } } : {}) });
    }
  } else {
    const options = tokenOptionsFor(kind);
    const all = tokenize(plain, options);
    const tokens = all.filter((tk) => tk.kind === 'comment' || tk.kind === 'string' || tk.kind === 'quoted');
    const tokenAt = (at: number): Token | undefined => tokens.find((tk) => tk.start <= at && at < tk.end);
    /** `E` de `E'texto'`, `N` de `N'texto'`, `r` de `r'texto'`. */
    const prefixOf = (tk: Token) => all.find((p) => p.kind === 'word' && p.end === tk.start)?.value.toUpperCase() ?? '';
    skipped = (at) => tokenAt(at) !== undefined;
    for (const f of found) {
      const tk = tokenAt(f.start);
      if (tk?.kind === 'comment') continue;
      if (!tk) spots.push(f);
      else if (tk.kind === 'string' && tk.text.startsWith("'") && prefixOf(tk) !== 'R') spots.push({ ...f, text: { quote: "'", escapes: options.backslashEscapes === true || prefixOf(tk) === 'E' } });
      else spots.push({ ...f, refuse: t('{0} cannot be used inside this kind of quotes: only outside them or inside single quotes.', `{{${f.name}}}`) });
    }
  }
  return { spots, sections: sections.filter((s) => !skipped(s.start)) };
}

const inside = (s: Spot, sections: readonly Section[]) => sections.some((x) => x.start < s.start && s.end < x.end);

export interface TemplateUse {
  /** Os filtros citados, em minúsculas, na ordem. */
  names: string[];
  /** Os que estão fora de `[[ ]]`: a célula não roda sem eles. */
  required: string[];
}

/** Os filtros que um texto cita. Os que só aparecem num texto entre aspas fora de `[[ ]]` contam se estiverem em `known`. */
export function filtersIn(text: string, kind: string, known?: { has(name: string): boolean }): TemplateUse {
  const { spots, sections } = scan(text, kind);
  const names = new Set<string>();
  const required = new Set<string>();
  for (const s of spots) {
    const name = s.name.toLowerCase();
    const optional = inside(s, sections);
    if (!optional && (s.text || s.refuse) && !known?.has(name)) continue;
    names.add(name);
    if (!optional) required.add(name);
  }
  return { names: [...names], required: [...required] };
}

const SAFE_REDIS = /^[\p{L}\p{N}_.:@+-]+$/u;
const asText = (v: JsonValue): string => (v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

function insideText(value: JsonValue, where: { quote: string; escapes?: boolean }, kind: string, name: string): string {
  const s = asText(value);
  if (kind === 'redis') {
    // as aspas duplas do Redis aceitam escapes; as simples, não
    if (where.quote === '"' ? !/[\x00-\x07\x0b\x0c\x0e-\x1f]/.test(s) : !/[\x00-\x1f\\']/.test(s)) return where.quote === '"' ? JSON.stringify(s).slice(1, -1) : s;
    throw new Error(t('The value of {0} has characters that cannot be sent in this command.', name));
  }
  if (kind === 'mongodb') {
    const escaped = JSON.stringify(s).slice(1, -1);
    if (where.quote === '"') return escaped;
    const own = escaped.replaceAll('\\"', '"').replaceAll(where.quote, `\\${where.quote}`);
    return where.quote === '`' ? own.replaceAll('${', '\\${') : own;
  }
  // no Databricks duas aspas seguidas são dois textos colados: lá a aspa vai com barra
  if (kind === 'databricks') return s.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
  return (where.escapes ? s.replaceAll('\\', '\\\\') : s).replaceAll("'", "''");
}

function asCode(value: JsonValue, type: string, options: TemplateOptions, name: string): string {
  if (options.kind === 'mongodb') return JSON.stringify(value).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
  if (options.kind === 'redis') {
    const s = asText(value);
    if (SAFE_REDIS.test(s)) return s;
    // o valor teria que ir entre aspas, e aspas no meio de um argumento mudariam o comando
    throw new Error(t('The value of {0} has characters that need quotes: write "{1}" in the command.', name, `{{${name}}}`));
  }
  if (!options.literal) throw new Error(t('Filters do not work on this connection type.'));
  return options.literal(value, type);
}

/** Por que uma célula não roda no notebook: um filtro que ela exige. */
export const requiredInNotebook = (names: readonly string[]): string =>
  t('{0} is filled in by the filters of a dashboard. To run the cell here, put the excerpt that uses it between [[ and ]]: it is left out when nothing is chosen.', names.map((n) => `{{${n}}}`).join(', '));

/**
 * O texto que vai para o banco. `filters` = os filtros do painel com o que está escolhido; sem ele é o notebook: os trechos opcionais
 * saem. Um filtro sem valor fora de `[[ ]]`, ou que o painel não tem, é erro com explicação.
 */
export function renderTemplate(text: string, options: TemplateOptions, filters?: FilterValues): string {
  const { spots, sections } = scan(text, options.kind);
  if (spots.length === 0 && sections.length === 0) return text;
  const chosen = (s: Spot) => filters?.get(s.name.toLowerCase());
  const filled = (s: Spot) => (chosen(s)?.values.length ?? 0) > 0;
  const edits: { start: number; end: number; text: string }[] = [];
  const required: string[] = [];
  const dropped: Section[] = [];
  // o que sai deixa as quebras de linha (os erros do banco dizem a linha); no MongoDB uma linha em branco separaria a consulta em duas
  const gone = (s: string) => (options.kind === 'mongodb' ? '/**/' : s.replace(/[^\n]/g, ''));
  for (const section of sections) {
    const own = spots.filter((s) => inside(s, [section]));
    if (own.length > 0 && own.every(filled)) edits.push({ start: section.start, end: section.innerStart, text: '' }, { start: section.innerEnd, end: section.end, text: '' });
    else {
      dropped.push(section);
      edits.push({ start: section.start, end: section.end, text: gone(text.slice(section.start, section.end)) });
    }
  }
  for (const s of spots) {
    if (inside(s, dropped)) continue;
    const value = chosen(s);
    const optional = inside(s, sections);
    if (!optional && (s.text || s.refuse) && !value) continue; // um texto com chaves que não é de nenhum filtro
    if (s.refuse) throw new Error(s.refuse);
    if (!value) {
      if (filters) throw new Error(t('This dashboard has no filter named {0}.', s.name));
      required.push(s.name);
      continue;
    }
    if (value.values.length === 0) {
      required.push(s.name);
      continue;
    }
    if (s.text && value.values.length > 1) throw new Error(t('{0} has more than one value and is inside quotes: use it outside them, as in IN ({0}).', `{{${s.name}}}`));
    const parts = s.text ? [insideText(value.values[0]!, s.text, options.kind, s.name)] : value.values.map((v) => asCode(v, value.type ?? '', options, s.name));
    edits.push({ start: s.start, end: s.end, text: parts.join(options.kind === 'redis' ? ' ' : ', ') });
  }
  if (required.length > 0) {
    const names = [...new Set(required)];
    throw new Error(filters ? t('Choose a value for {0} at the top of the dashboard.', names.join(', ')) : requiredInNotebook(names));
  }
  let out = text;
  for (const e of edits.sort((a, b) => b.start - a.start || b.end - a.end)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
}
