import { randomBytes } from 'node:crypto';
import * as Layout from '../../media/dashlogic.js';
import type { ChartConfig } from './charts';
import type { CardKind, DashboardFilter, FilterOption } from './dashboard';
import { escapeHtml, locale, safeJson, t, webviewI18nData } from './i18n';
import type { Column, JsonValue, QueryResult } from './types';

/**
 * Um painel como um arquivo HTML só, que abre em qualquer navegador, sem servidor nem internet: a mesma página do VS Code (renderer/dashboard.mjs)
 * com os resultados, as cores do tema e as bibliotecas de que ela precisa dentro dela. Não há banco do outro lado: os filtros aparecem com o que
 * estava escolhido, e nada se atualiza.
 *
 * O arquivo é feito para ser mandado a outras pessoas: leva só o que os cartões mostram. Ficam de fora as consultas, as conexões, os caminhos e nomes
 * dos arquivos, as opções dos filtros e as colunas que nenhum gráfico usa. Sem `vscode`.
 */

/** Um cartão, como a extensão o manda à página. */
export interface LiveCard {
  id: string;
  show: CardKind;
  x: number;
  y: number;
  w: number;
  h: number;
  /** O resultado que ele mostra (chave de `cells` e de `results`). */
  source: string;
  title?: string;
  /** O nome da célula: o título de uma tabela que não tem outro. */
  name?: string;
  config?: ChartConfig;
  problem?: string;
  text?: string;
  html?: string;
}

export interface LiveCell {
  state: string;
  at?: number;
  truncated?: boolean;
}

/** O painel como está na tela. */
export interface LiveDashboard {
  name: string;
  cards: readonly LiveCard[];
  filters: readonly (Pick<DashboardFilter, 'name' | 'label' | 'type' | 'required'> & { selected: readonly JsonValue[]; options?: { items: readonly FilterOption[] } })[];
  cells: Readonly<Record<string, LiveCell>>;
  results: ReadonlyMap<string, QueryResult>;
}

/** O que vai dentro do arquivo: as mensagens que a página receberia da extensão. */
export interface ExportState {
  dashboard: {
    type: 'dashboard';
    name: string;
    cards: (Omit<LiveCard, 'problem'> & { charts: []; filters: [] })[];
    /** `required`: sem nada escolhido não quer dizer "todos", e sim que as consultas dele não rodaram. */
    filters: { label: string; type: string; required?: true; values: string[] }[];
    cells: Record<string, LiveCell & { has: true }>;
    cited: [];
    busy: false;
    updatedAt: number;
  };
  data: { type: 'data'; source: string; result: QueryResult }[];
}

/** O cartão tem o que mostrar num arquivo (texto, ou um resultado com colunas). */
const hasContent = (d: LiveDashboard, c: LiveCard): boolean => !c.problem && (c.show === 'text' || (d.results.get(c.source)?.columns.length ?? 0) > 0);

/** Os cartões que não têm o que mostrar: falharam, esperam permissão ou um filtro, apontam para uma célula que não existe... */
export const emptyCards = (d: LiveDashboard): LiveCard[] => d.cards.filter((c) => !hasContent(d, c));

/** A posição de cada coluna que um gráfico usa (a mesma procura do desenho, em media/chartlogic.js). */
function columnsOf(chart: ChartConfig, columns: readonly Column[]): number[] {
  return Object.values(chart.fields).flat().map((name) => {
    const exact = columns.findIndex((c) => c.name === name);
    return exact >= 0 ? exact : columns.findIndex((c) => c.name.toLowerCase() === name.toLowerCase());
  }).filter((i) => i >= 0);
}

/** Só o que os cartões mostram de um resultado: tudo, se algum é uma tabela; senão, as colunas dos gráficos (e, para um KPI, a primeira linha). */
function shownPart(result: QueryResult, cards: readonly LiveCard[]): QueryResult {
  const charts = cards.flatMap((c) => (c.show === 'chart' && c.config ? [c.config] : []));
  const whole = charts.length < cards.length;
  const keep = whole ? result.columns.map((_, i) => i) : [...new Set(charts.flatMap((c) => columnsOf(c, result.columns)))].sort((a, b) => a - b);
  const rows = !whole && charts.every((c) => c.type === 'kpi') ? result.rows.slice(0, 1) : result.rows;
  return {
    columns: keep.map((i) => ({ name: result.columns[i]!.name, type: result.columns[i]!.type })),
    rows: whole ? rows : rows.map((r) => keep.map((i) => r[i] ?? null)),
    rowCount: rows.length, truncated: false, durationMs: 0,
  };
}

/** Sem o fundo de ruas: as imagens dele vêm da internet, e o arquivo não pede nada a ninguém. */
function withoutStreets({ options, ...chart }: ChartConfig): ChartConfig {
  const { streets: _streets, ...rest } = options ?? {};
  return { ...chart, ...(Object.keys(rest).length > 0 ? { options: rest } : {}) };
}

/** Um comentário num texto não aparece no painel: pode ser um recado do autor para ele mesmo. */
const COMMENTS = /<!--[\s\S]*?(?:-->|$)/g;

export function exportState(d: LiveDashboard): ExportState {
  const cards = d.cards.filter((c) => hasContent(d, c));
  const sources = [...new Set(cards.filter((c) => c.show !== 'text').map((c) => c.source))];
  const nameOf = new Map(sources.map((s, i) => [s, `r${i + 1}`])); // a chave de verdade tem o caminho do notebook
  const cells: ExportState['dashboard']['cells'] = {};
  const data = sources.map((source) => {
    const cell = d.cells[source];
    const all = d.results.get(source)!;
    const result = shownPart(all, cards.filter((c) => c.source === source));
    cells[nameOf.get(source)!] = { state: cell?.state === 'error' ? 'error' : 'ok', has: true, ...(cell?.at ? { at: cell.at } : {}), ...(cell?.truncated && result.rows.length === all.rows.length ? { truncated: true } : {}) };
    return { type: 'data' as const, source: nameOf.get(source)!, result };
  });
  const times = Object.values(cells).flatMap((c) => (c.state === 'ok' && c.at ? [c.at] : []));
  return {
    dashboard: {
      type: 'dashboard', name: d.name, cited: [], busy: false, cells,
      updatedAt: times.length > 0 ? Math.min(...times) : 0, // o mais antigo: tudo no arquivo é pelo menos tão novo quanto a data que ele mostra
      cards: (cards.length < d.cards.length ? Layout.compact(cards) : cards).map((c) => ({
        id: c.id, show: c.show, x: c.x, y: c.y, w: c.w, h: c.h, source: nameOf.get(c.source) ?? '', charts: [], filters: [],
        ...(c.title ? { title: c.title } : c.show === 'table' && c.name ? { title: c.name } : {}), ...(c.show === 'chart' && c.config ? { config: withoutStreets(c.config) } : {}),
        ...(c.show !== 'text' ? {} : c.html === undefined ? { text: c.text ?? '' } : { html: c.html.replace(COMMENTS, '') }),
      })),
      filters: d.filters.map((f) => ({ label: f.label || f.name, type: f.type, ...(f.required ? { required: true } : {}), values: f.selected.map((v) => f.options?.items.find((o) => Layout.same(o.value, v))?.label ?? String(v)) })),
    },
    data,
  };
}

/** As bibliotecas de que o arquivo precisa, na ordem de carregar. `cities`: algum mapa mostra (ou pode mostrar, de perto) os municípios. */
export function librariesFor(state: ExportState, cities: boolean): string[] {
  const types = state.dashboard.cards.flatMap((c) => (c.config ? [c.config.type] : []));
  const map = types.some((type) => type.startsWith('map'));
  return [...(types.some((type) => type !== 'kpi' && type !== 'pivot' && !type.startsWith('map')) ? ['echarts'] : []), ...(map ? ['leaflet', 'atlas', ...(cities ? ['cities'] : [])] : [])];
}

/** As variáveis de cor e letra do VS Code que a página usa. */
export const themeNames = (...sources: string[]): string[] => [...new Set(sources.flatMap((s) => s.match(/--vscode-[A-Za-z0-9-]*[A-Za-z0-9]/g) ?? []))].sort();

/** O tema como regra de estilo. Os valores vêm da página: o que não tem cara de cor, tamanho ou nome de letra fica de fora. */
export function themeCss(theme: Readonly<Record<string, unknown>>, dark: boolean): string {
  const vars = Object.entries(theme).flatMap(([name, value]) => (/^--vscode-[A-Za-z0-9-]+$/.test(name) && typeof value === 'string' && /^[\w\s#%.,()'"/+-]{1,500}$/.test(value.trim()) ? [`${name}:${value.trim()}`] : []));
  return `:root{color-scheme:${dark ? 'dark' : 'light'};${vars.join(';')}}`;
}

/** Um script ou uma folha de estilo dentro da página: o texto não pode fechar o elemento em que está (dentro de um texto ou regex, `\x3c` é `<`). */
const inScript = (code: string): string => code.replace(/<(?=\/script|!--)/gi, '\\x3c');
const inStyle = (css: string): string => css.replace(/<(?=\/style)/gi, '\\3c ');

export interface ExportParts {
  state: ExportState;
  /** O resultado de `themeCss`. */
  theme: string;
  dark: boolean;
  /** media/dashboard.css e out/dashboard.js. */
  css: string;
  script: string;
  /** Os arquivos de out/vendor de `librariesFor`, na ordem, e os avisos de licença deles. */
  libraries: readonly string[];
  notices: readonly string[];
}

export function exportHtml({ state, theme, dark, css, script, libraries, notices }: ExportParts): string {
  const nonce = randomBytes(16).toString('base64');
  const run = (code: string, type = '') => `<script${type} nonce="${nonce}">${inScript(code)}</script>`;
  return `<!DOCTYPE html>
<html lang="${locale()}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src data: blob:; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="DBaser">
<title>${escapeHtml(state.dashboard.name)}</title>
<style>${inStyle(theme)}</style>
<style>${inStyle(css)}</style>
</head>
<body class="exported ${dark ? 'vscode-dark' : 'vscode-light'}">
<noscript>${escapeHtml(t('This dashboard needs JavaScript. If you are seeing a preview, download the file and open it in a browser.'))}</noscript>
<div id="app"></div>
<script type="application/json" id="exported">${safeJson(state)}</script>
${run(`window.__I18N=${safeJson(webviewI18nData())};window.dbaserVendor={only:true};`)}
${libraries.map((code) => run(code)).join('\n')}
${run(script, ' type="module"')}
<script type="text/plain" id="notices">${inScript(notices.join('\n\n----\n\n'))}</script>
</body>
</html>
`;
}
