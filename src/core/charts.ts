// Gráficos de uma célula de notebook: a configuração que fica guardada no `.dbnb`, junto da consulta. Aqui só a forma (o que entra
// no arquivo e o que se aceita dele ou da tela); os tipos, os campos de cada um e o desenho ficam em media/chartlogic.js e
// renderer/chartview.mjs. Sem `vscode`.
import * as Pivot from '../../media/pivotlogic.js';

/** O valor de uma opção (empilhado, prefixo, casas decimais...). */
export type ChartOption = string | number | boolean;

/** Como um valor de uma tabela dinâmica é calculado, escrito e destacado. O que falta é o padrão (soma, sem destaque). */
export interface PivotMeasure {
  column: string;
  calc?: 'sum' | 'avg' | 'count' | 'min' | 'max';
  prefix?: string;
  suffix?: string;
  decimals?: number;
  /** Degradê: a escala é a série toda do valor, ou a de cada linha ou coluna. */
  scale?: 'all' | 'row' | 'column';
  /** Regras de cor: vale a primeira que servir. `top` e `bottom`: os `a` maiores ou menores. */
  rules?: { op: 'gt' | 'lt' | 'between' | 'top' | 'bottom'; a?: number; b?: number; color: string }[];
}

export interface ChartConfig {
  /** Não muda enquanto o gráfico existir (o painel vai apontar para célula + gráfico). Único dentro da célula. */
  id: string;
  /** `bar`, `line`, `scatter`, `kpi`, `donut`, `histogram`, `sankey`, `mapPoints`, `mapRegions`, `pivot`. Um tipo desconhecido (de uma versão mais nova) é preservado. */
  type: string;
  title?: string;
  /** Campo do gráfico → coluna do resultado (ou várias): `{ x: 'mes', y: ['total', 'meta'], series: 'uf' }`. */
  fields: Record<string, string | string[]>;
  options?: Record<string, ChartOption>;
  /** Tabela dinâmica: o ajuste de cada coluna de `fields.values`, na mesma ordem. */
  measures?: PivotMeasure[];
}

/** Um id de célula ou de gráfico. */
export const ELEMENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const KEY = /^[A-Za-z][A-Za-z0-9]{0,31}$/;
const MAX_CHARTS = 50;
const MAX_TEXT = 500;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function parseChart(raw: unknown): ChartConfig | undefined {
  if (!isRecord(raw) || typeof raw.id !== 'string' || !ELEMENT_ID.test(raw.id) || typeof raw.type !== 'string' || !KEY.test(raw.type)) return undefined;
  const fields: ChartConfig['fields'] = {};
  for (const [k, v] of Object.entries(isRecord(raw.fields) ? raw.fields : {})) {
    if (!KEY.test(k)) continue;
    if (typeof v === 'string' && v !== '') fields[k] = v;
    else if (Array.isArray(v)) {
      const names = v.filter((n): n is string => typeof n === 'string' && n !== '');
      if (names.length > 0) fields[k] = names;
    }
  }
  const options: Record<string, ChartOption> = {};
  for (const [k, v] of Object.entries(isRecord(raw.options) ? raw.options : {})) {
    if (!KEY.test(k)) continue;
    // o que está desligado ou vazio é o padrão: não ocupa lugar no arquivo
    if (v === true || (typeof v === 'number' && Number.isFinite(v))) options[k] = v;
    else if (typeof v === 'string' && v !== '') options[k] = v.slice(0, MAX_TEXT);
  }
  const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, MAX_TEXT) : '';
  const measures = Pivot.parseMeasures(raw.measures);
  return { id: raw.id, type: raw.type, ...(title ? { title } : {}), fields, ...(Object.keys(options).length > 0 ? { options } : {}), ...(measures ? { measures } : {}) };
}

/** Algum gráfico precisa de todas as linhas da consulta (uma tabela dinâmica soma o que recebe): o limite de linhas não vale para a célula. */
export const wantsAllRows = (charts: readonly ChartConfig[] | undefined): boolean => charts?.some((c) => c.options?.allRows === true) ?? false;

/** Os gráficos de uma célula, vindos do arquivo ou da tela: o que não tem a forma certa (ou repete um id) fica de fora. */
export function parseCharts(raw: unknown): ChartConfig[] {
  if (!Array.isArray(raw)) return [];
  const out: ChartConfig[] = [];
  for (const item of raw) {
    const chart = parseChart(item);
    if (chart && !out.some((c) => c.id === chart.id)) out.push(chart);
    if (out.length >= MAX_CHARTS) break;
  }
  return out;
}
