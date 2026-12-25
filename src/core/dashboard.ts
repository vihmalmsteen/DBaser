import { ELEMENT_ID } from './charts';
import { t } from './i18n';
import { FILTER_NAME } from './queryTemplate';
import type { JsonValue, QueryResult } from './types';

// ---------------------------------------------------------------------------------------------------------------------
// O arquivo de um painel (`.dbdash`, JSON): cartões que apontam para células de notebooks `.dbnb`, onde cada um fica na tela, os
// filtros do topo e de quanto em quanto tempo atualizar. Nenhum dado e nenhuma consulta ficam aqui: a consulta é a da célula, no
// notebook, e o painel a executa. Sem `vscode`: a forma do arquivo é testada em Node puro.
// ---------------------------------------------------------------------------------------------------------------------

/** O que um cartão mostra: um gráfico da célula, a tabela do resultado dela, ou o texto de uma célula markdown. */
export type CardKind = 'chart' | 'table' | 'text';

/** Uma célula de um notebook. */
export interface CellRef {
  /** O caminho do `.dbnb`, relativo à pasta do painel, com `/`. */
  notebook: string;
  /** O id da célula no notebook. */
  cell: string;
}

export interface DashboardCard extends CellRef {
  id: string;
  show: CardKind;
  /** `chart`: o id do gráfico na célula. */
  chart?: string;
  /** Substitui o título que vem do notebook. */
  title?: string;
  /** Posição e tamanho na grade de `GRID_COLUMNS` colunas (linhas de altura fixa). */
  x: number;
  y: number;
  w: number;
  h: number;
}

export type FilterType = 'list' | 'text' | 'number' | 'date';
export const FILTER_TYPES: readonly FilterType[] = ['list', 'text', 'number', 'date'];

export interface DashboardFilter {
  /** Como se escreve nas consultas: `{{nome}}`. Único no painel, sem diferenciar maiúsculas. */
  name: string;
  label?: string;
  type: FilterType;
  /** As células que o usam só rodam com um valor escolhido, mesmo que a consulta funcione sem ele (`[[ ]]`). */
  required?: boolean;
  /** `list`: a célula que devolve as opções, a coluna do valor e, se for outra, a do texto que aparece. */
  from?: CellRef;
  value?: string;
  text?: string;
  /** `list`: dá para escolher mais de um. */
  multiple?: boolean;
  /** O que já vem escolhido quando o painel abre: as consultas rodam com ele desde a primeira vez. */
  default?: JsonValue[];
}

export interface DashboardFile {
  cards: DashboardCard[];
  filters: DashboardFilter[];
  /** Atualizar sozinho a cada tantos segundos (ausente = só quando a pessoa pede). */
  refresh?: number;
}

const VERSION = 1;
export const GRID_COLUMNS = 12;
const MAX_HEIGHT = 60;
const MAX_CARDS = 200;
const MAX_FILTERS = 50;
const MAX_VALUES = 10_000;
const MAX_TEXT = 500;
/** Menos que isso não dá tempo de ler nada na tela, e pesa no banco. */
export const MIN_REFRESH = 5;
export const MAX_REFRESH = 86_400;

export const emptyDashboard = (): DashboardFile => ({ cards: [], filters: [] });

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === 'string' ? v.trim().slice(0, MAX_TEXT) : '');
const whole = (v: unknown, min: number, max: number, otherwise: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : otherwise);

function parseRef(raw: Record<string, unknown>): CellRef | undefined {
  if (typeof raw.notebook !== 'string' || raw.notebook === '' || typeof raw.cell !== 'string' || !ELEMENT_ID.test(raw.cell)) return undefined;
  return { notebook: raw.notebook.replaceAll('\\', '/'), cell: raw.cell };
}

/** Um valor simples que pode ser escolhido num filtro. */
export const isFilterChoice = (v: unknown): v is JsonValue => typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));

export const parseChoices = (raw: unknown): JsonValue[] => (Array.isArray(raw) ? raw.filter(isFilterChoice).slice(0, MAX_VALUES) : []);

export function parseCard(raw: unknown): DashboardCard | undefined {
  if (!isRecord(raw) || typeof raw.id !== 'string' || !ELEMENT_ID.test(raw.id)) return undefined;
  const ref = parseRef(raw);
  const show = raw.show;
  if (!ref || (show !== 'chart' && show !== 'table' && show !== 'text')) return undefined;
  const chart = show === 'chart' && typeof raw.chart === 'string' && ELEMENT_ID.test(raw.chart) ? raw.chart : undefined;
  if (show === 'chart' && !chart) return undefined;
  const w = whole(raw.w, 1, GRID_COLUMNS, 6);
  const title = text(raw.title);
  return { id: raw.id, show, ...ref, ...(chart ? { chart } : {}), ...(title ? { title } : {}), x: whole(raw.x, 0, GRID_COLUMNS - w, 0), y: whole(raw.y, 0, 100_000, 0), w, h: whole(raw.h, 1, MAX_HEIGHT, 8) };
}

/** O valor padrão de um filtro, do jeito do tipo dele (escrito à mão no arquivo, pode vir sem a lista: `"default": "Paid"`). */
function defaultOf(raw: unknown, type: FilterType, multiple: boolean): JsonValue[] {
  const values = parseChoices(Array.isArray(raw) ? raw : [raw]).flatMap((v): JsonValue[] => {
    if (type === 'list') return [v];
    const s = String(v);
    if (s.trim() === '' || typeof v === 'boolean') return [];
    if (type === 'number') return Number.isFinite(Number(s)) ? [Number(s)] : [];
    return type === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(s) ? [] : [s];
  });
  return multiple ? values : values.slice(0, 1);
}

/** Um filtro vindo do arquivo ou da tela, ou por que ele não serve. */
export function parseFilter(raw: unknown): DashboardFilter | { problem: string } {
  if (!isRecord(raw)) return { problem: t('Invalid filter.') };
  const name = text(raw.name);
  if (!FILTER_NAME.test(name)) return { problem: t('The name goes in the queries as {0}: use letters, digits and _ (not starting with a digit).', '{{name}}') };
  const type = FILTER_TYPES.find((x) => x === raw.type);
  if (!type) return { problem: t('Invalid filter.') };
  const label = text(raw.label);
  const multiple = type === 'list' && raw.multiple === true;
  const chosen = defaultOf(raw.default, type, multiple);
  const base = { name, ...(label && label !== name ? { label } : {}), type, ...(raw.required === true ? { required: true } : {}) };
  if (type !== 'list') return { ...base, ...(chosen.length > 0 ? { default: chosen } : {}) };
  const from = isRecord(raw.from) ? parseRef(raw.from) : undefined;
  if (!from) return { problem: t('Choose the cell that returns the options of the filter {0}.', name) };
  const value = typeof raw.value === 'string' ? raw.value : '';
  const shown = typeof raw.text === 'string' ? raw.text : '';
  return { ...base, from, ...(value ? { value } : {}), ...(shown && shown !== value ? { text: shown } : {}), ...(multiple ? { multiple } : {}), ...(chosen.length > 0 ? { default: chosen } : {}) };
}

/** Lê o conteúdo de um `.dbdash`. Vazio = painel novo; o que não tem a forma certa fica de fora; outro formato é erro com explicação. */
export function parseDashboard(source: string): DashboardFile {
  if (source.trim() === '') return emptyDashboard();
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch (e) {
    throw new Error(t('The dashboard file is not valid JSON ({0}).', e instanceof Error ? e.message : e));
  }
  if (!isRecord(raw) || raw.dashboard === undefined) throw new Error(t('This file is not a DBaser dashboard (the "dashboard" field is missing).'));
  if (typeof raw.dashboard !== 'number' || raw.dashboard > VERSION) throw new Error(t('Unsupported dashboard version ({0}): update DBaser.', String(raw.dashboard)));
  const cards: DashboardCard[] = [];
  for (const item of Array.isArray(raw.cards) ? raw.cards : []) {
    const card = parseCard(item);
    if (card && !cards.some((c) => c.id === card.id)) cards.push(card);
    if (cards.length >= MAX_CARDS) break;
  }
  const filters: DashboardFilter[] = [];
  for (const item of Array.isArray(raw.filters) ? raw.filters : []) {
    const filter = parseFilter(item);
    if (!('problem' in filter) && !filters.some((f) => f.name.toLowerCase() === filter.name.toLowerCase())) filters.push(filter);
    if (filters.length >= MAX_FILTERS) break;
  }
  const refresh = typeof raw.refresh === 'number' && raw.refresh > 0 ? whole(raw.refresh, MIN_REFRESH, MAX_REFRESH, MIN_REFRESH) : undefined;
  return { cards, filters, ...(refresh ? { refresh } : {}) };
}

/** O texto do arquivo: JSON legível, sempre na mesma ordem (bom de comparar no Git). */
export function serializeDashboard(file: DashboardFile): string {
  const cards = file.cards.map((c) => ({ id: c.id, show: c.show, notebook: c.notebook, cell: c.cell, ...(c.chart ? { chart: c.chart } : {}), ...(c.title ? { title: c.title } : {}), x: c.x, y: c.y, w: c.w, h: c.h }));
  return `${JSON.stringify({ dashboard: VERSION, ...(file.refresh ? { refresh: file.refresh } : {}), ...(file.filters.length > 0 ? { filters: file.filters } : {}), cards }, null, 2)}\n`;
}

/** O painel com os cartões e os filtros de um notebook (`is`: se um caminho é o dele) apontando para outro arquivo. */
export function withNotebook(file: DashboardFile, is: (path: string) => boolean, to: string): DashboardFile {
  const moved = <T extends CellRef>(ref: T): T => (is(ref.notebook) ? { ...ref, notebook: to } : ref);
  return { ...file, cards: file.cards.map(moved), filters: file.filters.map((f) => (f.from ? { ...f, from: moved(f.from) } : f)) };
}

/**
 * As opções deste filtro obrigatório dependem de um valor dele mesmo, direto ou passando por outros obrigatórios: a lista nunca abriria.
 * `usesOf` = os filtros (em minúsculas) que mudam o resultado de uma célula.
 */
export function waitsForItself(filter: DashboardFilter, others: readonly DashboardFilter[], usesOf: (ref: CellRef) => readonly string[]): boolean {
  if (!filter.required || !filter.from) return false;
  const seen = new Set<string>();
  const next = [...usesOf(filter.from)];
  for (let name = next.pop(); name !== undefined; name = next.pop()) {
    if (name === filter.name.toLowerCase()) return true;
    if (seen.has(name)) continue;
    seen.add(name);
    const other = others.find((f) => f.name.toLowerCase() === name);
    if (other?.required && other.from) next.push(...usesOf(other.from));
  }
  return false;
}

/** Uma opção de um filtro de lista. */
export interface FilterOption {
  value: JsonValue;
  label: string;
}
export const MAX_OPTIONS = 10_000;

/** As opções de um filtro a partir do resultado da célula dele (sem repetidas nem vazias), e o tipo da coluna do valor. */
export function optionsOf(filter: Pick<DashboardFilter, 'value' | 'text'>, result: Pick<QueryResult, 'columns' | 'rows'>): { items: FilterOption[]; type: string } | { problem: string } {
  const at = (name: string | undefined, otherwise: number): number => (name === undefined ? otherwise : result.columns.findIndex((c) => c.name.toLowerCase() === name.toLowerCase()));
  if (result.columns.length === 0) return { problem: t('The cell of this filter returns no table.') };
  const value = at(filter.value, 0);
  if (value < 0) return { problem: t('The column {0} is not in the result of the cell of this filter.', filter.value!) };
  const shown = at(filter.text, value);
  if (shown < 0) return { problem: t('The column {0} is not in the result of the cell of this filter.', filter.text!) };
  const items = new Map<string, FilterOption>();
  for (const row of result.rows) {
    const v = row[value];
    if (!isFilterChoice(v)) continue;
    const key = JSON.stringify(v);
    const label = row[shown];
    if (!items.has(key)) items.set(key, { value: v, label: label === null || label === undefined || label === '' ? String(v) : typeof label === 'object' ? JSON.stringify(label) : String(label) });
    if (items.size >= MAX_OPTIONS) break;
  }
  return { items: [...items.values()], type: result.columns[value]!.type };
}

/** "90", "90s", "2m", "1h 30m" → segundos. */
export function parseInterval(typed: string): number | undefined {
  const s = typed.trim().toLowerCase();
  if (/^\d+$/.test(s)) return inRange(Number(s));
  const parts = [...s.matchAll(/(\d+)\s*(h|min|m|s)(?![a-z])/g)];
  if (parts.length === 0 || s.replace(/(\d+)\s*(h|min|m|s)(?![a-z])/g, '').trim() !== '') return undefined;
  return inRange(parts.reduce((sum, p) => sum + Number(p[1]) * (p[2] === 'h' ? 3600 : p[2] === 's' ? 1 : 60), 0));
}
const inRange = (n: number): number | undefined => (n >= MIN_REFRESH && n <= MAX_REFRESH ? n : undefined);
