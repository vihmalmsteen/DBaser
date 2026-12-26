// Um painel como arquivo HTML (src/core/dashboardExport.ts), sem navegador: o que vai dentro do arquivo e, principalmente, o que não vai.
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { ChartConfig } from '../src/core/charts';
import { emptyCards, exportHtml, exportState, librariesFor, themeCss, themeNames, type LiveCard, type LiveDashboard } from '../src/core/dashboardExport';
import { resetTranslator, setTranslator } from '../src/core/i18n';
import type { QueryResult } from '../src/core/types';

const col = (name: string, type = 'text') => ({ name, type });
const res = (names: string[], rows: QueryResult['rows'], extra: Partial<QueryResult> = {}): QueryResult => ({ columns: names.map((n) => col(n)), rows, rowCount: rows.length, truncated: false, durationMs: 7, ...extra });
const chart = (type: string, fields: ChartConfig['fields'], extra: Partial<ChartConfig> = {}): ChartConfig => ({ id: 'g1', type, fields, ...extra });
const src = 'C:/clientes/secreto/vendas.dbnb\u0000c1';
const card = (id: string, extra: Partial<LiveCard> = {}): LiveCard => ({ id, show: 'table', x: 0, y: 0, w: 6, h: 8, source: src, ...extra });
const live = (cards: LiveCard[], extra: Partial<LiveDashboard> = {}): LiveDashboard => ({
  name: 'vendas', cards, filters: [], cells: { [src]: { state: 'ok', at: 1000 } },
  results: new Map([[src, res(['mes', 'total', 'cpf', 'Meta'], [['jan', 10, '111', 1], ['fev', 20, '222', 2]])]]), ...extra,
});
const parts = (over: Partial<Parameters<typeof exportHtml>[0]> = {}) => ({ state: exportState(live([card('a')])), theme: themeCss({}, true), dark: true, css: '', script: '', libraries: [], notices: [], ...over });

describe('o que vai no arquivo', () => {
  afterEach(() => resetTranslator());

  it('só as colunas que os gráficos usam; de um KPI, só a primeira linha; uma tabela leva tudo', () => {
    const bar = card('a', { show: 'chart', config: chart('bar', { x: 'mes', y: ['total', 'META'] }) });
    const one = exportState(live([bar])).data[0]!.result;
    assert.deepEqual([one.columns.map((c) => c.name), one.rows], [['mes', 'total', 'Meta'], [['jan', 10, 1], ['fev', 20, 2]]]);
    const kpi = card('b', { show: 'chart', config: chart('kpi', { value: 'total' }) });
    assert.deepEqual(exportState(live([kpi])).data[0]!.result.rows, [[10]]);
    const both = exportState(live([bar, kpi])).data;
    assert.equal(both.length, 1, 'a mesma célula vai uma vez só');
    assert.equal(both[0]!.result.rows.length, 2);
    assert.deepEqual(exportState(live([bar, card('c')])).data[0]!.result.columns.length, 4);
    const right = exportState(live([card('a', { show: 'chart', config: chart('line', { x: 'mes', y: ['total'], y2: ['Meta'] }, { options: { suffix2: '%' } }) })]));
    assert.deepEqual([right.data[0]!.result.columns.map((c) => c.name), right.dashboard.cards[0]!.config!.options], [['mes', 'total', 'Meta'], { suffix2: '%' }], 'as do eixo secundário também');
    assert.deepEqual(exportState(live([card('d', { show: 'chart', config: chart('bar', { x: 'sumiu' }) })])).data[0]!.result, { columns: [], rows: [[], []], rowCount: 2, truncated: false, durationMs: 0 });
  });

  it('nada do que é só do autor: caminho e nome do notebook, id da célula, mensagem de erro, opções do filtro', () => {
    const cards = [card('a', { name: 'por_mes' }), card('b', { show: 'chart', name: 'consulta_interna', config: chart('bar', { x: 'mes', y: ['total'] }) }), card('t', { show: 'text', source: 'x\u0000m', text: 'oi <!-- recado -->', html: '<p>oi</p><!-- recado\npara mim --><p>tchau</p><!-- aberto' })]
      // o que a extensão manda à página a mais
      .map((c) => ({ ...c, notebook: 'secreto/vendas.dbnb', cell: 'c1', file: 'vendas.dbnb', charts: [chart('bar', { x: 'cpf' }, { title: 'outro gráfico' })], filters: ['cliente'] }));
    const s = exportState(live(cards, {
      cells: { [src]: { state: 'error', at: 1000, message: 'senha errada em db.interno' } as never },
      filters: [{ name: 'cliente', type: 'list', from: { notebook: 'secreto/vendas.dbnb', cell: 'f1' }, selected: [2], options: { items: [{ value: 1, label: 'Ana' }, { value: 2, label: 'Bia' }] } } as never],
    }));
    const text = JSON.stringify(s);
    for (const secret of ['secreto', 'dbnb', 'c1', 'f1', 'db.interno', 'Ana', 'outro gráfico', 'consulta_interna', 'recado', 'aberto', '\\u0000']) assert.ok(!text.includes(secret), secret);
    assert.deepEqual(s.dashboard.filters, [{ label: 'cliente', type: 'list', values: ['Bia'] }]);
    assert.deepEqual(s.dashboard.cards.map((c) => [c.title, c.source]), [['por_mes', 'r1'], [undefined, 'r1'], [undefined, '']]);
    assert.deepEqual(s.dashboard.cells, { r1: { state: 'error', has: true, at: 1000 } });
    assert.deepEqual([s.dashboard.cards[2]!.html, s.dashboard.cards[2]!.text], ['<p>oi</p><p>tchau</p>', undefined]);
    assert.equal(exportState(live([card('t', { show: 'text', text: 'cru' })])).dashboard.cards[0]!.text, 'cru');
  });

  it('filtros: o texto das opções escolhidas, o valor quando não há texto, e o nome quando não há rótulo', () => {
    const s = exportState(live([card('a')], { filters: [
      { name: 'ano', type: 'number', required: true, selected: [] },
      { name: 'uf', label: 'UF', type: 'list', selected: ['1', 9], options: { items: [{ value: 1, label: 'SP' }] } }, { name: 'desde', type: 'date', selected: ['2026-01-02'] }, { name: 'busca', type: 'text', selected: [] },
    ] }));
    assert.deepEqual(s.dashboard.filters, [{ label: 'ano', type: 'number', required: true, values: [] }, { label: 'UF', type: 'list', values: ['SP', '9'] }, { label: 'desde', type: 'date', values: ['2026-01-02'] }, { label: 'busca', type: 'text', values: [] }]);
  });

  it('cartões sem resultado ficam de fora, e os de baixo sobem', () => {
    const cards = [card('a', { problem: 'a célula não existe' }), card('b', { y: 8, source: 'outra' }), card('c', { y: 16 }), card('t', { show: 'text', source: '', y: 24, text: 'oi' }), card('v', { y: 26, source: 'vazia' })];
    const d = live(cards, { results: new Map([[src, res(['a'], [[1]])], ['vazia', res([], [])]]) });
    assert.deepEqual(emptyCards(d).map((c) => c.id), ['a', 'b', 'v']);
    assert.deepEqual(exportState(d).dashboard.cards.map((c) => [c.id, c.y]), [['c', 0], ['t', 8]]);
    assert.deepEqual(exportState(live([card('c', { y: 3 })])).dashboard.cards[0]!.y, 3, 'sem nada de fora, a disposição é a do painel');
  });

  it('a data é a do resultado mais antigo que não falhou; o corte só aparece se as linhas vão', () => {
    const cells = { [src]: { state: 'ok', at: 5000, truncated: true }, b: { state: 'ok', at: 3000 }, c: { state: 'error', at: 1000 } };
    const results = new Map([src, 'b', 'c'].map((s) => [s, res(['total'], [[1], [2]])]));
    const s = exportState(live([card('a'), card('b', { source: 'b' }), card('c', { source: 'c' })], { cells, results }));
    assert.equal(s.dashboard.updatedAt, 3000);
    assert.deepEqual(Object.values(s.dashboard.cells).map((c) => [c.state, c.truncated]), [['ok', true], ['ok', undefined], ['error', undefined]]);
    assert.equal(exportState(live([card('a', { show: 'chart', config: chart('kpi', { value: 'total' }) })], { cells, results })).dashboard.cells.r1!.truncated, undefined);
    assert.equal(exportState(live([card('t', { show: 'text', text: 'oi' })])).dashboard.updatedAt, 0);
  });

  it('só as bibliotecas de que os cartões precisam; um mapa vai sem o fundo de ruas', () => {
    const of = (cities: boolean, ...types: string[]) => librariesFor(exportState(live(types.map((type, i) => card('c' + i, { show: 'chart', config: chart(type, { value: 'total' }) })))), cities);
    assert.deepEqual(of(true, 'kpi', 'pivot'), []);
    assert.deepEqual(librariesFor(exportState(live([card('a')])), true), []);
    assert.deepEqual(of(true, 'kpi', 'bar'), ['echarts']);
    assert.deepEqual(of(false, 'mapRegions'), ['leaflet', 'atlas']);
    assert.deepEqual(of(true, 'mapPoints', 'sankey'), ['echarts', 'leaflet', 'atlas', 'cities']);
    const map = (options?: ChartConfig['options']) => exportState(live([card('m', { show: 'chart', config: chart('mapPoints', { lat: 'total' }, options && { options }) })])).dashboard.cards[0]!.config;
    assert.deepEqual([map({ streets: true, labels: true }), map({ streets: true }), map()].map((c) => c!.options), [{ labels: true }, undefined, undefined]);
  });
});

describe('o arquivo', () => {
  afterEach(() => resetTranslator());

  it('os dados não saem do lugar deles: nada do banco vira HTML nem script', () => {
    const evil = '</script><script>alert(1)</script><!-- <img src=x onerror=alert(1)>';
    const state = exportState(live([card('a', { title: evil })], { name: evil, results: new Map([[src, res([evil], [[evil]])]]) }));
    const html = exportHtml(parts({ state, script: 'const a = "</script>", b = "<!--";', css: 'a::after { content: "</style>"; }', libraries: ['var x = "</SCRIPT>";'], notices: ['aviso </script>'] }));
    assert.equal(html.match(/<script/g)!.length, html.match(/<\/script>/gi)!.length);
    assert.equal(html.match(/<script/g)!.length, 5);
    assert.equal(html.match(/<\/style>/g)!.length, 2);
    assert.ok(!html.includes('<img') && !html.includes('<!--'));
    const json = html.match(/id="exported">([\s\S]*?)<\/script>/)![1]!;
    assert.deepEqual(JSON.parse(json), JSON.parse(JSON.stringify(state)));
    assert.ok(html.includes('const a = "\\x3c/script>", b = "\\x3c!--";'));
  });

  it('a política de segurança não deixa a página falar com ninguém, e só roda os scripts dela', () => {
    const html = exportHtml(parts({ libraries: ['1', '2'] }));
    const [, nonce] = html.match(/script-src 'nonce-([^']+)'/)!;
    assert.match(html, /default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-[^']+'; img-src data: blob:; base-uri 'none'; form-action 'none'/);
    assert.equal(html.split(`nonce="${nonce}"`).length - 1, 4, 'idioma, duas bibliotecas e a página');
    assert.ok(!/ (src|href)=/.test(html));
    assert.notEqual(nonce, exportHtml(parts()).match(/script-src 'nonce-([^']+)'/)![1]);
  });

  it('o tema: só variáveis e valores com cara de tema', () => {
    assert.deepEqual(themeNames('a { color: var(--vscode-foreground, var(--vscode-editor-background)); }', "css('--vscode-foreground') + '--vscode-'"), ['--vscode-editor-background', '--vscode-foreground']);
    const css = themeCss({ '--vscode-foreground': ' #ccc ', '--vscode-font-family': '"Segoe WPC", \'Segoe UI\', sans-serif', '--vscode-a': 'rgba(0, 0, 0, 0.5)', '--vscode-b': 'red;} body{display:none', '--vscode-c': '</style><script>', '--outra': 'red', '--vscode-d': 5, '--vscode-e': '' }, true);
    assert.equal(css, ':root{color-scheme:dark;--vscode-foreground:#ccc;--vscode-font-family:"Segoe WPC", \'Segoe UI\', sans-serif;--vscode-a:rgba(0, 0, 0, 0.5)}');
    assert.match(themeCss({}, false), /color-scheme:light/);
  });

  it('no idioma de quem exportou', () => {
    setTranslator((m) => (m.startsWith('This dashboard needs') ? 'Precisa de JavaScript.' : m), 'pt-br', { Table: 'Tabela' });
    const html = exportHtml(parts());
    assert.match(html, /<html lang="pt-br">/);
    assert.match(html, /<noscript>Precisa de JavaScript\.<\/noscript>/);
    assert.match(html, /"catalog":\{"Table":"Tabela"\}/);
  });
});
