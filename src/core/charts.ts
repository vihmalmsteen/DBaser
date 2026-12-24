// Gráficos de uma célula de notebook: a configuração que fica guardada no `.dbnb`, junto da consulta. Aqui só a forma (o que entra
// no arquivo e o que se aceita dele ou da tela); os tipos, os campos de cada um e o desenho ficam em media/chartlogic.js e
// renderer/chartview.mjs. Sem `vscode`.

/** O valor de uma opção (empilhado, prefixo, casas decimais...). */
export type ChartOption = string | number | boolean;

export interface ChartConfig {
  /** Não muda enquanto o gráfico existir (o painel vai apontar para célula + gráfico). Único dentro da célula. */
  id: string;
  /** `bar`, `line`, `scatter`, `kpi`, `donut`, `histogram`, `sankey`, `mapPoints`, `mapRegions`. Um tipo desconhecido (de uma versão mais nova) é preservado. */
  type: string;
  title?: string;
  /** Campo do gráfico → coluna do resultado (ou várias): `{ x: 'mes', y: ['total', 'meta'], series: 'uf' }`. */
  fields: Record<string, string | string[]>;
  options?: Record<string, ChartOption>;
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
  return { id: raw.id, type: raw.type, ...(title ? { title } : {}), fields, ...(Object.keys(options).length > 0 ? { options } : {}) };
}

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
