// A página dos painéis (.dbdash) no navegador de verdade, com a CSP de verdade: cartões, arrastar e redimensionar com o mouse e o teclado,
// filtros, o formulário de um filtro e os estados de uma célula. O teste faz o papel da extensão (src/extension/dashboard.ts).
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { available, buildRenderer, launch, openDashboard, type DashboardPage, type S } from './harness';

const avail = available();
if (!avail.ok) console.log(`  ↷ testes dos painéis no navegador pulados: ${avail.why}`);
const skip = avail.ok ? false : 'sem navegador/driver';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let browser: any;
let files: Record<string, string>;
before(async () => {
  if (!avail.ok) return;
  [browser, files] = await Promise.all([launch(avail.exe), buildRenderer()]);
});
after(async () => { await browser?.close(); });

const src = (c: string) => `v.dbnb\u0000${c}`;
const COLS = [{ name: 'mes', type: 'text' }, { name: 'total', type: 'int' }];
const ROWS: unknown[][] = [['jan', 10], ['fev', 30], ['mar', 20]];
const res = (rows = ROWS, columns: S[] = COLS, truncated = false) => ({ columns, rows, rowCount: rows.length, durationMs: 4, truncated });
const BAR = { id: 'g1', type: 'bar', title: 'Por mês', fields: { x: 'mes', y: ['total'] } };
const KPI = { id: 'g2', type: 'kpi', title: 'Total', fields: { value: 'total' } };
const card = (id: string, show: string, cell: string, at: [number, number, number, number], over: S = {}): S => ({ id, show, notebook: 'v.dbnb', cell, source: src(cell), file: 'v.dbnb', filters: [], ...(show === 'text' ? {} : { charts: [BAR, KPI] }), x: at[0], y: at[1], w: at[2], h: at[3], ...over });
const CARDS = () => [card('a', 'chart', 'c1', [0, 0, 6, 8], { chart: 'g1', config: BAR, filters: ['mes'] }), card('b', 'table', 'c1', [6, 0, 6, 8], { name: 'vendas', filters: ['mes'] }), card('c', 'text', 'm1', [0, 8, 12, 3], { text: '# Oi', html: '<h1>Oi</h1>' })];
const list = (over: S = {}): S => ({ name: 'mes', label: 'Mês', type: 'list', multiple: true, from: { notebook: 'v.dbnb', cell: 'f1' }, selected: [], uses: [], options: { items: [{ value: 1, label: 'Janeiro' }, { value: 2, label: 'Fevereiro' }, { value: 3, label: 'Março' }], type: 'int', state: 'ok' }, ...over });
const dash = (over: S = {}): S => ({ type: 'dashboard', name: 'v', refresh: 0, cards: CARDS(), filters: [], cells: { [src('c1')]: { state: 'ok', has: true, at: 1766577600000, ms: 5 } }, cited: [], busy: false, updatedAt: 1766577600000, ...over });
const DATA = { type: 'data', source: src('c1'), result: res(), limit: { rows: 200, all: false } };

async function withPage(fn: (p: DashboardPage) => Promise<void>, options: Parameters<typeof openDashboard>[2] = {}): Promise<void> {
  const p = await openDashboard(browser, files, options);
  try {
    await p.send({ type: 'prefs', zebra: true, map: { streets: false } });
    await fn(p);
    assert.deepEqual(p.errors, [], 'a página não pode ter erros de JavaScript nem nada barrado pela CSP');
  } finally {
    await p.close();
  }
}
const show = async (p: DashboardPage, over: S = {}) => { await p.send(DATA); await p.send(dash(over)); };
const cardOf = (s: S, id: string) => (s.cards as S[]).find((c) => c.id === id)!;
const box = async (p: DashboardPage, id: string) => (await p.page.locator(`.card[data-id="${id}"]`).boundingBox()) as { x: number; y: number; width: number; height: number };
const drag = async (p: DashboardPage, from: [number, number], by: [number, number], keep = true) => {
  await p.page.mouse.move(...from);
  await p.page.mouse.down();
  await p.page.mouse.move(from[0] + by[0] / 2, from[1] + by[1] / 2, { steps: 4 });
  await p.page.mouse.move(from[0] + by[0], from[1] + by[1], { steps: 4 });
  if (!keep) await p.page.keyboard.press('Escape');
  await p.page.mouse.up();
};
/** Espera o gráfico do cartão `a` (a CSP da página não deixa o `waitForFunction` avaliar texto lá dentro). */
const painted = (p: DashboardPage) => p.page.locator('.card[data-id="a"] #ccanvas canvas').first().waitFor({ timeout: 5000 }) as Promise<void>;
const layout = async (p: DashboardPage) => Object.fromEntries(((await p.sent('layout')).at(-1)!.cards as S[]).map((c) => [c.id, [c.x, c.y, c.w, c.h]]));

describe('a página do painel', { skip }, () => {
  it('desenha gráfico, tabela e texto, e só carrega a biblioteca de que precisa', () =>
    withPage(async (p) => {
      assert.deepEqual((await p.sent('ready')).length, 1);
      await show(p);
      await painted(p);
      const s = await p.state();
      assert.deepEqual(s.cards.map((c: S) => [c.id, c.title, c.state, c.chart]), [['a', 'Por mês', 'ok', true], ['b', 'vendas', 'ok', false], ['c', 'Text', 'ok', false]]);
      assert.ok(cardOf(s, 'b').rows > 0);
      assert.equal(cardOf(s, 'c').text, '<h1>Oi</h1>');
      assert.deepEqual(s.refused, []);
      assert.deepEqual(p.requests.filter((r) => r.startsWith('/out/vendor/')), ['/out/vendor/echarts.js']);
      // cada cartão no lugar dele, sem sobrepor
      const [a, b, c] = [await box(p, 'a'), await box(p, 'b'), await box(p, 'c')];
      assert.ok(a.x + a.width < b.x && a.y === b.y && c.y > a.y + a.height && Math.abs(c.width - (b.x + b.width - a.x)) < 1);
    }));

  it('o texto só leva elementos conhecidos', () =>
    withPage(async (p) => {
      const html = '<h2 onclick="x()" style="color:red">T</h2><script>alert(1)</script><img src="http://fora/x.png"><img src="data:image/png;base64,AAAA"><a href="javascript:x()">j</a><a href="https://a.b/">ok</a><form><input type="text"><input type="checkbox" checked></form><iframe src="x"></iframe><svg><circle/></svg>';
      await p.send(dash({ cards: [card('c', 'text', 'm1', [0, 0, 12, 6], { text: 'x', html })] }));
      assert.equal(cardOf(await p.state(), 'c').text, '<h2>T</h2><img><img src="data:image/png;base64,AAAA"><a>j</a><a href="https://a.b/">ok</a><input type="checkbox" checked="" disabled="">');
      p.errors.length = 0; // a imagem de mentira não abre
      await p.send(dash({ cards: [card('c', 'text', 'm1', [0, 0, 12, 6], { text: '**cru** <b>', html: undefined })] }));
      assert.equal(cardOf(await p.state(), 'c').text, '**cru** &lt;b&gt;', 'sem o markdown do VS Code, o texto como está');
    }));

  it('fora da edição nada se arrasta; editando, arrastar troca de lugar e empurra os outros', () =>
    withPage(async (p) => {
      await show(p);
      assert.equal((await p.state()).editing, false);
      let a = await box(p, 'a');
      await drag(p, [a.x + 60, a.y + 14], [a.width + 20, 0]);
      assert.equal((await p.sent('layout')).length, 0);

      await p.page.click('#edit');
      a = await box(p, 'a');
      await drag(p, [a.x + 60, a.y + 14], [a.width + 20, 0]);
      assert.deepEqual(await layout(p), { a: [6, 0, 6, 8], b: [6, 8, 6, 8], c: [0, 16, 12, 3] });
      const moved = await box(p, 'a');
      assert.ok(Math.abs(moved.x - a.x - a.width - 8) < 2, 'o cartão fica onde foi solto');

      // um painel que saiu da extensão antes de a disposição nova ser gravada não leva o cartão de volta
      await p.send(dash());
      assert.ok(Math.abs((await box(p, 'a')).x - moved.x) < 1);
      const kept = dash();
      for (const c of kept.cards as S[]) Object.assign(c, Object.fromEntries(['x', 'y', 'w', 'h'].map((k, i) => [k, ({ a: [6, 0, 6, 8], b: [6, 8, 6, 8], c: [0, 16, 12, 3] } as Record<string, number[]>)[c.id as string]![i]])));
      await p.send(kept);
      await p.send(dash()); // agora é outra mudança (desfazer): vale o que veio
      assert.ok(Math.abs((await box(p, 'a')).x - a.x) < 1);
    }));

  it('Esc no meio de um arrasto desfaz; o painel que chegou no meio aparece depois', () =>
    withPage(async (p) => {
      await show(p);
      await p.page.click('#edit');
      const a = await box(p, 'a');
      await drag(p, [a.x + 60, a.y + 14], [300, 200], false);
      assert.equal((await p.sent('layout')).length, 0);
      assert.deepEqual(await box(p, 'a'), a);
      await p.page.mouse.move(a.x + 60, a.y + 14);
      await p.page.mouse.down();
      await p.page.mouse.move(a.x + 90, a.y + 30, { steps: 3 });
      await p.send(dash({ cards: CARDS().slice(0, 2) }));
      assert.equal(await p.page.locator('.card').count(), 3, 'nada some durante o arrasto');
      await p.page.keyboard.press('Escape');
      await p.page.mouse.up();
      assert.equal(await p.page.locator('.card').count(), 2);
    }));

  it('redimensiona pelos cantos, com um tamanho mínimo, e o gráfico acompanha', () =>
    withPage(async (p) => {
      await show(p);
      await painted(p);
      await p.page.click('#edit');
      const a = await box(p, 'a');
      await drag(p, [a.x + a.width - 4, a.y + a.height - 4], [-(a.width / 6 + 1) * 2, 80]);
      assert.deepEqual((await layout(p)).a, [0, 0, 4, 10]);
      assert.deepEqual((await layout(p)).c, [0, 10, 12, 3]);
      await p.page.waitForTimeout(200);
      const now = await box(p, 'a');
      const canvas = (await p.page.locator('.card[data-id="a"] #ccanvas canvas').first().boundingBox())!;
      assert.ok(canvas.width <= now.width && canvas.width > now.width * 0.8, `o gráfico (${canvas.width}) cabe no cartão (${now.width})`);
      await drag(p, [now.x + now.width - 3, now.y + 100], [-900, 0]);
      assert.deepEqual((await layout(p)).a, [0, 0, 2, 10]);
    }));

  it('pelo teclado: setas movem, Shift+setas redimensionam, Delete remove', () =>
    withPage(async (p) => {
      await show(p);
      await p.page.click('#edit');
      const head = p.page.locator('.card[data-id="b"] .head');
      await head.focus();
      await p.page.keyboard.press('Shift+ArrowLeft');
      assert.deepEqual((await layout(p)).b, [6, 0, 5, 8]);
      await p.page.keyboard.press('ArrowRight');
      assert.deepEqual((await layout(p)).b, [7, 0, 5, 8]);
      await p.page.keyboard.press('ArrowDown');
      const at = await layout(p);
      assert.ok(at.b![1]! > 0, 'descer passa por baixo do que está embaixo: ' + JSON.stringify(at));
      await p.page.keyboard.press('Delete');
      assert.deepEqual((await p.sent('remove')).map((m) => m.id), ['b']);
    }));

  it('numa tela estreita, um cartão embaixo do outro, e sem arrastar', () =>
    withPage(async (p) => {
      await show(p);
      const [a, b] = [await box(p, 'a'), await box(p, 'b')];
      assert.ok(b.y > a.y + a.height && a.width > 550);
      await p.page.click('#edit');
      await drag(p, [a.x + 60, a.y + 100], [0, 300]);
      assert.equal(await p.page.locator('.card[data-id="a"] .grip.se').isVisible(), false);
      assert.equal((await p.sent('layout')).length, 0);
    }, { width: 620 }));

  it('os estados de uma célula: esperando, autorizar, recusada, erro, e erro com o dado de antes', () =>
    withPage(async (p) => {
      const cards = ['c1', 'c2', 'c3', 'c4', 'c5'].map((c, i) => card(c, 'table', c, [(i % 3) * 4, Math.floor(i / 3) * 8, 4, 8], { name: c }));
      const cells = { [src('c1')]: { state: 'error', message: 'caiu', has: true }, [src('c2')]: { state: 'ask', message: 'É Python.' }, [src('c3')]: { state: 'refused', message: 'Grava.' }, [src('c4')]: { state: 'waiting', message: 'Escolha.' }, [src('c5')]: { state: 'error', message: 'não existe' } };
      await p.send(DATA);
      await p.send(dash({ cards, cells }));
      const s = await p.state();
      assert.deepEqual(s.cards.map((c: S) => c.message), [undefined, 'É Python.', 'A dashboard only runs cells that read. Grava.', 'Escolha.', 'não existe']);
      assert.ok(cardOf(s, 'c1').rows > 0, 'o dado de antes continua na tela');
      assert.equal(await p.page.locator('.card[data-id="c1"] .strip').innerText(), 'Not updated: caiu');
      await p.page.locator('.card[data-id="c2"] button.primary').click();
      assert.equal((await p.sent('allow')).at(-1)!.id, 'c2');
      // o aviso no topo: quantas esperam, e todas de uma vez
      assert.equal(await p.page.locator('#waiting').isVisible(), false);
      await p.send(dash({ cards, cells, waiting: 3 }));
      assert.equal((await p.page.locator('#waiting').innerText()).replace(/\s+/g, ' ').trim(), '3 cells are waiting for your permission to run. Allow all…');
      await p.page.click('#waiting button');
      assert.equal((await p.sent('allowAll')).length, 1);
      await p.send(dash({ cards, cells, waiting: 1 }));
      assert.equal((await p.page.locator('#waiting').innerText()).replace(/\s+/g, ' ').trim(), '1 cell is waiting for your permission to run. Allow…');
      // recarregando com o dado antigo na tela: fica apagado só se for de outra escolha dos filtros
      await p.send(dash({ cards, cells: { ...cells, [src('c1')]: { state: 'running', has: true, outdated: true } }, busy: true }));
      assert.ok(await p.page.locator('.card[data-id="c1"].working.outdated').count());
      assert.equal(await p.page.locator('#bar #refresh').innerText(), 'Stop');
      await p.page.click('#bar #refresh');
      assert.equal((await p.sent('stop')).length, 1);
    }));

  it('o corte de linhas aparece uma vez, no cabeçalho, e leva ao limite', () =>
    withPage(async (p) => {
      await p.send({ ...DATA, result: res(ROWS, COLS, true) });
      await p.send(dash({ cells: { [src('c1')]: { state: 'ok', has: true, truncated: true } } }));
      const cut = p.page.locator('.card[data-id="b"] .cut');
      assert.equal(await cut.innerText(), 'first 3 rows');
      assert.equal(await p.page.locator('.card[data-id="b"] .host').evaluate((h: S) => /Limit/.test(h.shadowRoot.querySelector('.dbgrid').innerText)), false);
      await cut.click();
      assert.equal((await p.sent('limit')).length, 1);
    }));

  it('tabela dinâmica num cartão: resultado cortado pede para carregar tudo; com todas as linhas, soma, copia e fica onde estava ao atualizar', () =>
    withPage(async (p) => {
      const config = { id: 'g1', type: 'pivot', title: 'Resumo', fields: { rows: ['mes'], values: ['total'] }, measures: [{ column: 'total', scale: 'all' }] };
      const cards = [card('a', 'chart', 'c1', [0, 0, 6, 5], { chart: 'g1', config })];
      const cells = (truncated: boolean) => ({ [src('c1')]: { state: 'ok', has: true, at: 1766577600000, ms: 5, truncated } });
      await p.send({ ...DATA, result: res(ROWS, COLS, true) });
      await p.send(dash({ cards, cells: cells(true) }));
      let a = cardOf(await p.state(), 'a');
      assert.deepEqual([a.chart, a.empty], [false, 'The query has more rows than the 3 that were read, so the totals would be wrong.Load allShow anyway']);
      await p.page.locator('.card[data-id="a"] #cempty button', { hasText: 'Load all' }).click();
      assert.deepEqual((await p.sent('card')).at(-1), { type: 'card', id: 'a', message: { type: 'allRows', dirty: false } });
      const many = Array.from({ length: 300 }, (_, i) => ['m' + String(i % 60).padStart(2, '0'), i]);
      await p.send({ ...DATA, result: res(many), limit: { rows: 1e8, all: true } });
      await p.send(dash({ cards, cells: cells(false) }));
      a = cardOf(await p.state(), 'a');
      assert.deepEqual([a.chart, a.pivot.length, a.pivot[0], a.pivot[1], a.pivot.at(-1)], [true, 62, ['mes', 'total'], ['m00', '600'], ['Total', '44,850']]);
      assert.equal(p.requests.some((r) => r.includes('echarts')), false, 'não precisa da biblioteca de gráficos');
      // a tabela rola dentro do cartão, com os títulos e os totais à vista
      const scroller = p.page.locator('.card[data-id="a"] .ps');
      await scroller.evaluate((e: S) => { e.scrollTop = 500; });
      const at = () => scroller.evaluate((e: S) => { return [e.scrollTop, Math.round(e.querySelector('thead').getBoundingClientRect().top - e.getBoundingClientRect().top), Math.round(e.getBoundingClientRect().top + e.clientHeight - e.querySelector('tfoot').getBoundingClientRect().bottom)]; });
      assert.deepEqual(await at(), [500, 0, 0]);
      await p.page.locator('.card[data-id="a"] .pcopy').click();
      const copied = (await p.sent('card')).at(-1)!.message as S;
      assert.deepEqual([copied.type, (copied.text as string).split('\n').length], ['copy', 62]);
      await p.send({ ...DATA, result: res(many.map(([m, n]) => [m, Number(n) + 1])), limit: { rows: 1e8, all: true } });
      await p.send(dash({ cards, cells: cells(false) }));
      a = cardOf(await p.state(), 'a');
      assert.deepEqual([a.pivot.at(-1), (await at())[0]], [['Total', '45,150'], 500]);
    }));

  it('o menu: ver os dados do gráfico, exportar, e (editando) trocar o gráfico', () =>
    withPage(async (p) => {
      await show(p);
      await painted(p);
      const item = async (id: string, text: string) => { await p.page.locator(`.card[data-id="${id}"] .more`).click(); await p.page.locator('.menu button', { hasText: text }).click(); };
      await item('a', 'Show data');
      assert.equal(cardOf(await p.state(), 'a').chart, false);
      assert.ok(cardOf(await p.state(), 'a').rows > 0);
      await item('a', 'Show chart');
      assert.equal(cardOf(await p.state(), 'a').chart, true);
      await item('a', 'Export…');
      assert.deepEqual((await p.sent('card')).at(-1), { type: 'card', id: 'a', message: { type: 'export' } });
      await p.page.locator('.card[data-id="a"] .more').click();
      assert.equal(await p.page.locator('.menu button', { hasText: 'Remove' }).count(), 0, 'só editando');
      await p.page.keyboard.press('Escape');
      await p.page.click('#edit');
      await item('a', 'Change to: Total');
      assert.deepEqual((await p.sent('show')).at(-1), { type: 'show', id: 'a', chart: 'g2' });
      await item('b', 'Change to: Por mês');
      assert.deepEqual((await p.sent('show')).at(-1), { type: 'show', id: 'b', chart: 'g1' });
      const next = dash();
      Object.assign((next.cards as S[])[0]!, { chart: 'g2', config: KPI });
      await p.send(next);
      assert.match(await p.page.locator('.card[data-id="a"] #ckpi').innerText(), /10/);
    }));

  it('atualizar os dados mantém o gráfico (a legenda desligada continua desligada)', () =>
    withPage(async (p) => {
      const cols = [...COLS, { name: 'loja', type: 'text' }];
      const chart = { ...BAR, fields: { ...BAR.fields, series: 'loja' } };
      const cards = [card('a', 'chart', 'c1', [0, 0, 12, 10], { chart: 'g1', config: chart })];
      const rows = (k: number) => [['jan', 10 * k, 'A'], ['jan', 20 * k, 'B']];
      await p.send({ ...DATA, result: res(rows(1), cols) });
      await p.send(dash({ cards }));
      const inst = `document.querySelector('.card[data-id="a"] .host').shadowRoot.querySelector('#cbox').__chart.instance`;
      await painted(p);
      await p.page.evaluate(`${inst}.dispatchAction({ type: 'legendUnSelect', name: 'A' }), 1`);
      await p.send({ ...DATA, result: res(rows(3), cols) });
      await p.send(dash({ cards }));
      await p.page.waitForTimeout(100);
      const o = (await p.page.evaluate(`(() => { const o = ${inst}.getOption(); return { off: o.legend[0].selected, data: o.series.map((s) => s.data.map((d) => Array.isArray(d) ? d.at(-1) : d?.value ?? d)) }; })()`)) as S;
      assert.equal(o.off.A, false);
      assert.match(JSON.stringify(o.data), /60/);
    }));
});

describe('filtros do painel', { skip }, () => {
  const fv = (p: DashboardPage) => p.page.locator('.filter[data-name="mes"] .fv').innerText();

  it('escolher vários numa lista manda uma vez só, ao fechar', () =>
    withPage(async (p) => {
      await show(p, { filters: [list()] });
      assert.equal(await fv(p), 'All');
      await p.page.click('.filter .pick');
      await p.page.locator('.opts button', { hasText: 'Janeiro' }).click();
      await p.page.locator('.opts button', { hasText: 'Março' }).click();
      assert.equal(await fv(p), 'Janeiro, Março');
      assert.equal((await p.sent('filter')).length, 0);
      await p.page.keyboard.press('Escape');
      assert.deepEqual(await p.sent('filter'), [{ type: 'filter', name: 'mes', values: [1, 3] }]);
      // a extensão confirma; a escolha fica guardada para quando a página voltar
      await p.send(dash({ filters: [list({ selected: [1, 3] })] }));
      assert.equal(await fv(p), 'Janeiro, Março');
      assert.deepEqual(((await p.page.evaluate('window.__state')) as S).selected, { mes: [1, 3] });
      await p.page.click('.filter .clear');
      assert.deepEqual((await p.sent('filter')).at(-1)!.values, []);
      assert.equal(await fv(p), 'All');
    }));

  it('uma escolha só fecha a lista; a busca ignora acentos; um valor que sumiu das opções dá para tirar', () =>
    withPage(async (p) => {
      await show(p, { filters: [list({ multiple: false, selected: [9] })] });
      assert.equal(await fv(p), '9');
      await p.page.click('.filter .pick');
      assert.equal(await p.page.locator('.opts .lost').innerText(), '9');
      await p.page.keyboard.type('marco');
      assert.deepEqual(await p.page.locator('.opts button').allInnerTexts(), ['Março']);
      await p.page.keyboard.press('ArrowDown');
      await p.page.keyboard.press('Enter');
      assert.deepEqual((await p.sent('filter')).at(-1)!.values, [3]);
      assert.equal(await p.page.locator('.popup').count(), 0);
    }));

  it('texto, número e data; o aviso num filtro que ninguém usa', () =>
    withPage(async (p) => {
      await show(p, { filters: [{ name: 'mes', type: 'text', selected: [], uses: [] }, { name: 'min', type: 'number', selected: [5], uses: [] }, { name: 'desde', type: 'date', selected: [], uses: [] }] });
      assert.equal(await p.page.locator('.filter[data-name="mes"] .unused').isVisible(), false);
      assert.equal(await p.page.locator('.filter[data-name="min"] .unused').isVisible(), true);
      assert.match(await p.page.locator('.filter[data-name="min"] .unused').getAttribute('title'), /\[\[AND column = \{\{min\}\}\]\]/);
      await p.page.fill('.filter[data-name="mes"] input', 'ja');
      await p.page.keyboard.press('Enter');
      await p.page.fill('.filter[data-name="min"] input', '7.5');
      await p.page.keyboard.press('Tab');
      await p.page.fill('.filter[data-name="desde"] input', '2026-02-01');
      await p.page.keyboard.press('Tab');
      await p.page.waitForTimeout(800);
      assert.deepEqual((await p.sent('filter')).map((m) => [m.name, m.values]), [['mes', ['ja']], ['min', [7.5]], ['desde', ['2026-02-01']]]);
    }));

  it('obrigatório: sem valor, o filtro pede um e fica marcado, em vez de dizer que mostra tudo', () =>
    withPage(async (p) => {
      const others = [{ name: 'busca', type: 'text', required: true, selected: [], uses: [] }, { name: 'min', type: 'number', required: true, selected: [5], uses: [] }, { name: 'livre', type: 'text', selected: [], uses: [] }];
      const message = 'Choose a value for Mês at the top of the dashboard.';
      const pending = () => p.page.locator('.filter').evaluateAll((all: S[]) => all.filter((f) => f.querySelector('.pending')).map((f) => f.dataset.name)) as Promise<string[]>;
      await show(p, { filters: [list({ required: true }), ...others], cells: { [src('c1')]: { state: 'waiting', message, has: false } } });
      assert.equal(cardOf(await p.state(), 'a').message, message);
      assert.equal(await fv(p), 'Choose…');
      assert.match(await p.page.locator('.filter[data-name="mes"] .pick').getAttribute('title'), /^Mês\nRequired$/);
      assert.deepEqual(await pending(), ['mes', 'busca']);
      assert.deepEqual(await p.page.locator('.filter .fl').allInnerTexts(), ['Mês *', 'busca *', 'min *', 'livre']);
      assert.deepEqual(await p.page.locator('.filter input').evaluateAll((all: S[]) => all.map((i) => [i.placeholder, i.getAttribute('aria-required')])), [['Required', 'true'], ['Required', 'true'], ['Any', null]]);
      await p.page.click('.filter .pick');
      await p.page.locator('.opts button', { hasText: 'Janeiro' }).click();
      assert.deepEqual(await pending(), ['busca'], 'na hora, sem esperar a consulta');
      await p.page.keyboard.press('Escape');
      await p.page.fill('.filter[data-name="busca"] input', 'x');
      assert.deepEqual(await pending(), []);
      await p.page.click('.filter[data-name="min"] .clear');
      assert.deepEqual(await pending(), ['min']);
      await p.page.click('.filter[data-name="mes"] .clear');
      assert.deepEqual(await pending(), ['mes', 'min']);
      assert.deepEqual((await p.sent('filter')).filter((m) => m.name === 'mes').map((m) => m.values), [[1], []]);
      // deixou de ser obrigatório: volta a dizer que mostra tudo
      await p.send(dash({ filters: [list()] }));
      assert.deepEqual([await fv(p), await pending(), await p.page.locator('.filter .fl').innerText()], ['All', [], 'Mês']);
    }));

  it('obrigatório no formulário: marcar, salvar, e o que ele explica', () =>
    withPage(async (p) => {
      await show(p, { filters: [{ name: 'mes', type: 'date', required: true, selected: [], uses: [] }] });
      await p.page.click('#edit');
      await p.page.click('#addfilter');
      assert.equal(await p.page.locator('dialog input[name=required]').isChecked(), false);
      assert.match(await p.page.locator('dialog .help').innerText(), /is left out when nothing is chosen/);
      await p.page.fill('dialog input[name=name]', 'desde');
      for (const type of ['list', 'text', 'number', 'date']) {
        await p.page.selectOption('dialog select[name=type]', type);
        assert.ok(await p.page.locator('dialog input[name=required]').isVisible(), type);
      }
      await p.page.check('dialog input[name=required]');
      assert.match(await p.page.locator('dialog .help').innerText(), /left out only in the notebook/);
      await p.page.click('dialog button[type=submit]');
      assert.deepEqual((await p.sent('filter:save')).at(-1), { type: 'filter:save', filter: { name: 'desde', label: '', type: 'date', required: true } });
      await p.send({ type: 'filter:saved' });
      await p.page.click('.filter[data-name="mes"] .config');
      assert.equal(await p.page.locator('dialog input[name=required]').isChecked(), true);
      await p.page.uncheck('dialog input[name=required]');
      await p.page.click('dialog button[type=submit]');
      assert.deepEqual((await p.sent('filter:save')).at(-1), { type: 'filter:save', filter: { name: 'mes', label: '', type: 'date' }, original: 'mes' });
    }));

  it('uma atualização no meio da digitação não apaga o que a pessoa escreve', () =>
    withPage(async (p) => {
      const filters = [{ name: 'mes', type: 'text', selected: [], uses: [] }];
      await show(p, { filters });
      await p.page.locator('.filter input').focus();
      await p.page.keyboard.type('abc');
      await p.send(dash({ filters }));
      assert.equal(await p.page.locator('.filter input').inputValue(), 'abc');
      await p.page.keyboard.type('d');
      await p.page.waitForTimeout(800);
      assert.deepEqual((await p.sent('filter')).map((m) => m.values), [['abcd']]);
    }));

  it('o formulário: célula, colunas, exemplo pronto, erro e salvar', () =>
    withPage(async (p) => {
      await show(p, { cited: ['mes'], filters: [list({ name: 'outro', label: undefined })] });
      await p.page.click('#edit');
      assert.ok(await p.page.locator('#addfilter.wanted').count(), 'as consultas usam um filtro que ainda não existe');
      await p.page.click('#addfilter');
      assert.equal(await p.page.locator('dialog input[name=name]').inputValue(), 'mes');
      assert.equal(await p.page.locator('dialog code').innerText(), '[[AND column IN ({{mes}})]]');
      assert.match(await p.page.locator('dialog .users').innerText(), /Used by: Por mês, vendas/);
      await p.send({ type: 'filter:cells', cells: [{ notebook: 'v.dbnb', index: 3, label: 'meses', text: 'SELECT ...' }] });
      await p.page.selectOption('dialog select[name=cell]', '0');
      assert.deepEqual((await p.sent('filter:probe')).at(-1), { type: 'filter:probe', notebook: 'v.dbnb', index: 3 });
      await p.send({ type: 'filter:columns', notebook: 'v.dbnb', index: 3, columns: [{ name: 'id', type: 'int' }, { name: 'nome', type: 'text' }] });
      await p.page.selectOption('dialog select[name=text]', 'nome');
      await p.page.uncheck('dialog input[name=multiple]');
      assert.equal(await p.page.locator('dialog code').innerText(), '[[AND column = {{mes}}]]');
      await p.page.click('dialog button[type=submit]');
      assert.deepEqual((await p.sent('filter:save')).at(-1), { type: 'filter:save', filter: { name: 'mes', label: '', type: 'list', from: { notebook: 'v.dbnb', index: 3 }, value: 'id', text: 'nome', multiple: false } });
      await p.send({ type: 'filter:problem', message: 'não deu' });
      assert.equal(await p.page.locator('dialog [role=alert]').innerText(), 'não deu');
      await p.send({ type: 'filter:saved' });
      assert.equal(await p.page.locator('dialog').count(), 0);
    }));

  it('valor padrão de uma lista: escolhido no formulário, entre as opções da célula; outra coluna ou outro tipo começa sem ele', () =>
    withPage(async (p) => {
      const statuses = ['Canceled', 'Paid', 'Pending'].map((v) => ({ value: v, label: v }));
      const columns = [{ name: 'status', type: 'text' }, { name: 'id', type: 'int' }];
      await show(p, { filters: [] });
      await p.page.click('#edit');
      await p.page.click('#addfilter');
      const usual = () => p.page.locator('dialog .pick .fv').innerText() as Promise<string>;
      const save = async () => { await p.page.click('dialog button[type=submit]'); return (await p.sent('filter:save')).at(-1)!.filter as S; };
      await p.page.fill('dialog input[name=name]', 'status');
      assert.equal(await usual(), 'No default');
      await p.send({ type: 'filter:cells', cells: [{ notebook: 'v.dbnb', index: 3, label: '', text: 'SELECT ...' }] });
      await p.page.selectOption('dialog select[name=cell]', '0');
      await p.send({ type: 'filter:columns', notebook: 'v.dbnb', index: 3, columns });
      assert.deepEqual((await p.sent('filter:options')).at(-1), { type: 'filter:options', notebook: 'v.dbnb', index: 3, value: 'status', text: '' });
      await p.page.click('dialog .pick');
      assert.equal(await p.page.locator('dialog .opts').innerText(), 'Loading…');
      await p.send({ type: 'filter:options', notebook: 'v.dbnb', index: 3, value: 'id', text: '', items: [{ value: 1, label: '1' }] });
      assert.equal(await p.page.locator('dialog .opts').innerText(), 'Loading…', 'a resposta de outra coluna não entra');
      await p.send({ type: 'filter:options', notebook: 'v.dbnb', index: 3, value: 'status', text: '', items: statuses });
      await p.page.keyboard.type('paid');
      await p.page.keyboard.press('Enter');
      assert.equal((await p.sent('filter:save')).length, 0, 'Enter na busca não salva o filtro');
      await p.page.keyboard.press('ArrowDown');
      await p.page.keyboard.press('Enter');
      assert.equal(await usual(), 'Paid');
      await p.page.keyboard.press('Escape');
      assert.deepEqual([await p.page.locator('dialog').count(), await p.page.locator('dialog .choices').isVisible()], [1, false], 'Esc fecha a lista, não o formulário');
      assert.deepEqual(await save(), { name: 'status', label: '', type: 'list', from: { notebook: 'v.dbnb', index: 3 }, value: 'status', text: '', multiple: true, default: ['Paid'] });
      // uma escolha só fica com um valor
      await p.page.click('dialog .pick');
      await p.page.fill('dialog .choices input', '');
      await p.page.locator('dialog .opts button', { hasText: 'Pending' }).click();
      assert.equal(await usual(), 'Paid, Pending');
      await p.page.uncheck('dialog input[name=multiple]');
      assert.equal(await usual(), 'Paid');
      assert.deepEqual((await save()).default, ['Paid']);
      // outra coluna: os valores são outros
      await p.page.selectOption('dialog select[name=value]', 'id');
      assert.equal(await usual(), 'No default');
      assert.equal((await p.sent('filter:options')).at(-1)!.value, 'id');
      assert.equal((await save()).default, undefined);
      // nos outros tipos, uma caixa do tipo
      for (const [type, typed, value] of [['number', '10.5', 10.5], ['date', '2026-01-31', '2026-01-31'], ['text', 'abc', 'abc']] as const) {
        await p.page.selectOption('dialog select[name=type]', type);
        assert.deepEqual([await p.page.locator('dialog .pick').isVisible(), await p.page.locator('dialog input[name=default]').inputValue()], [false, '']);
        await p.page.fill('dialog input[name=default]', typed);
        assert.deepEqual(await save(), { name: 'status', label: '', type, default: [value] });
      }
    }));

  it('voltar ao padrão: o botão aparece quando a escolha é outra; "Usar como padrão" só vale quando há o que guardar', () =>
    withPage(async (p) => {
      const filters = [list({ default: [1, 2], selected: [2, 1] }), { name: 'desde', type: 'date', default: ['2026-01-31'], selected: ['2026-01-31'], uses: [] }, { name: 'livre', type: 'text', selected: [], uses: [] }];
      await show(p, { filters });
      const backs = () => p.page.locator('.filter').evaluateAll((all: S[]) => all.filter((f) => !f.querySelector('.back').hidden).map((f) => f.dataset.name)) as Promise<string[]>;
      assert.deepEqual(await backs(), []);
      await p.page.click('#edit');
      assert.equal(await p.page.locator('#keep').isDisabled(), true, 'o painel já abre assim');
      await p.page.click('.filter[data-name="mes"] .clear:not(.back)');
      await p.page.fill('.filter[data-name="livre"] input', 'x');
      assert.deepEqual(await backs(), ['mes'], 'sem valor padrão, não há para onde voltar');
      assert.equal(await p.page.locator('.filter[data-name="mes"] .back').getAttribute('title'), 'Back to the default: Janeiro, Fevereiro');
      await p.send(dash({ filters: [list({ default: [1, 2], selected: [] }), ...filters.slice(1)] }));
      assert.equal(await p.page.locator('#keep').isDisabled(), false);
      await p.page.click('.filter[data-name="mes"] .back');
      assert.deepEqual((await p.sent('filter')).filter((m) => m.name === 'mes').map((m) => m.values), [[], [1, 2]]);
      assert.deepEqual([await fv(p), await backs()], ['Janeiro, Fevereiro', []]);
      await p.page.fill('.filter[data-name="desde"] input', '2026-02-15');
      assert.deepEqual(await backs(), ['desde']);
      await p.page.click('.filter[data-name="desde"] .back');
      assert.equal(await p.page.locator('.filter[data-name="desde"] input').inputValue(), '2026-01-31');
      // o valor padrão foi trocado no formulário e já vale: a escolha de antes não volta quando a página voltar
      assert.ok('mes' in ((await p.page.evaluate('window.__state')) as S).selected);
      await p.send({ type: 'filter:saved', reset: 'mes' });
      assert.equal('mes' in ((await p.page.evaluate('window.__state')) as S).selected, false);
    }));

  it('mudar e remover um filtro que já existe', () =>
    withPage(async (p) => {
      await show(p, { filters: [list({ value: 'id', text: 'nome', default: [1] })] });
      await p.page.click('#edit');
      await p.page.click('.filter .config');
      await p.send({ type: 'filter:cells', cells: [{ notebook: 'v.dbnb', index: 0, cell: 'x', label: '', text: 'a' }, { notebook: 'v.dbnb', index: 3, cell: 'f1', label: 'meses', text: 'b' }] });
      await p.send({ type: 'filter:columns', notebook: 'v.dbnb', index: 3, cell: 'f1', columns: [{ name: 'id', type: 'int' }, { name: 'nome', type: 'text' }] });
      assert.deepEqual([await p.page.locator('dialog select[name=value]').inputValue(), await p.page.locator('dialog select[name=text]').inputValue()], ['id', 'nome']);
      await p.page.fill('dialog input[name=label]', 'Período');
      await p.page.click('dialog button[type=submit]');
      const m = (await p.sent('filter:save')).at(-1)!;
      assert.deepEqual([m.original, m.filter.label, m.filter.default, m.filter.from], ['mes', 'Período', [1], { notebook: 'v.dbnb', index: 3, cell: 'f1' }]);
      await p.page.click('dialog button.danger');
      assert.deepEqual((await p.sent('filter:remove')).at(-1)!.name, 'mes');
    }));
});

describe('barra e painel vazio', { skip }, () => {
  it('vazio: explica e já abre editando; com erro no arquivo: só a mensagem, e os cartões voltam depois', () =>
    withPage(async (p) => {
      await p.send(dash({ cards: [], cells: {} }));
      assert.equal((await p.state()).editing, true);
      await p.page.click('#welcome button.primary');
      assert.equal((await p.sent('add')).length, 1);
      await show(p);
      await p.send(dash({ problem: 'O JSON está errado.' }));
      assert.match((await p.state()).problem, /O JSON está errado/);
      assert.equal(await p.page.locator('#bar').isVisible(), false);
      assert.equal(await p.page.locator('.card[data-id="b"]').isVisible(), false);
      await p.page.click('#welcome button');
      assert.equal((await p.sent('asText')).length, 1);
      await show(p);
      assert.equal(await p.page.locator('.card[data-id="b"]').isVisible(), true);
    }));

  it('caminho do notebook: o botão só ao editar, e o cartão sem notebook oferece procurar o dele', () =>
    withPage(async (p) => {
      await show(p);
      const button = p.page.locator('#notebook');
      assert.equal(await button.isVisible(), false);
      await p.page.click('#edit');
      assert.equal(await p.page.locator('#notebook.wanted').count(), 0);
      await button.click();
      assert.deepEqual(await p.sent('notebook'), [{ type: 'notebook' }]);
      const lost = { notebook: '../x/w.dbnb', problem: 'The notebook ../x/w.dbnb was not found.', absent: true };
      const cards = CARDS().map((c) => (c.id === 'b' ? { ...c, ...lost } : c.id === 'c' ? { ...c, problem: 'This cell is no longer in the notebook v.dbnb.' } : c));
      await p.send(dash({ cards }));
      assert.equal(await p.page.locator('#notebook.wanted').count(), 1);
      const buttons = (id: string) => p.page.locator(`.card[data-id="${id}"] .cover button`).allInnerTexts();
      assert.equal(await p.page.locator('.card[data-id="b"] .title').innerText(), 'vendas');
      await p.send(dash({ cards: cards.map((c) => (c.id === 'a' ? { ...c, ...lost, config: undefined } : c)) }));
      assert.equal(await p.page.locator('.card[data-id="a"] .title').innerText(), 'Chart');
      await p.send(dash({ cards }));
      assert.deepEqual([await buttons('b'), await buttons('c')], [['Locate the notebook…', 'Remove from the dashboard'], ['Remove from the dashboard']]);
      await p.page.click('#edit');
      assert.deepEqual([await button.isVisible(), await buttons('b'), await p.page.locator('.card[data-id="c"] .cover .acts').count()], [false, ['Locate the notebook…'], 0]);
      await p.page.click('.card[data-id="b"] .cover button');
      assert.deepEqual((await p.sent('notebook')).at(-1), { type: 'notebook', path: '../x/w.dbnb' });
      // um painel vazio não tem notebook para trocar; um que só tem um filtro de lista, tem
      await p.page.click('#edit');
      await p.send(dash({ cards: [] }));
      assert.equal(await button.isVisible(), false);
      await p.send(dash({ cards: [], filters: [list()] }));
      assert.equal(await button.isVisible(), true);
    }));

  it('atualização automática: escolher na lista, e um intervalo que não é da lista', () =>
    withPage(async (p) => {
      await show(p, { refresh: 90 });
      assert.deepEqual(await p.page.locator('#auto option').allInnerTexts(), ['No auto refresh', 'Every 5 s', 'Every 10 s', 'Every 20 s', 'Every 30 s', 'Every 1 min', 'Every 90 s', 'Other interval…']);
      assert.equal(await p.page.locator('#auto').inputValue(), '90');
      await p.page.selectOption('#auto', '10');
      await p.page.selectOption('#auto', 'ask');
      assert.deepEqual((await p.sent('interval')).map((m) => m.seconds), [10, 'ask']);
      assert.equal(await p.page.locator('#auto').inputValue(), '90', 'até a extensão dizer o novo');
    }));

  it('exportar: o botão pede à extensão, que pergunta as cores do tema e se algum mapa usa os municípios', () =>
    withPage(async (p) => {
      const map = (fields: S, rows: unknown[][], options: S = {}) => ({ config: { id: 'm', type: 'uf' in fields ? 'mapRegions' : 'mapPoints', fields: 'uf' in fields ? { region: 'uf', value: 'v' } : { lat: 'uf', lon: 'v' }, options }, rows });
      const ask = async () => { await p.send({ type: 'export', names: ['--vscode-foreground', '--vscode-nao-existe'] }); return (await p.sent('exported')).at(-1)!; };
      await show(p);
      await p.page.click('#export');
      assert.equal((await p.sent('export')).length, 1);
      assert.deepEqual(await ask(), { type: 'exported', theme: { '--vscode-foreground': '#cccccc' }, dark: true, cities: false });
      for (const [what, m, cities] of [
        ['estados', map({ uf: 1 }, [['SP', 1]]), false], ['municípios', map({ uf: 1 }, [['Campinas', 1]], { level: 'city' }), true],
        ['pontos fora do Brasil', map({}, [[48.8, 2.3]]), false], ['pontos no Brasil', map({}, [[-23.5, -46.6]]), true],
      ] as const) {
        await p.send({ type: 'data', source: src('m'), result: res(m.rows as unknown[][], [{ name: 'uf', type: 'text' }, { name: 'v', type: 'float' }]), limit: { rows: 200, all: false } });
        await p.send(dash({ cards: [card('k' + what.length, 'chart', 'm', [0, 0, 12, 12], { chart: 'm', config: m.config })], cells: { [src('m')]: { state: 'ok', has: true, at: 1 } } }));
        await p.page.locator('#cmap canvas').first().waitFor({ timeout: 8000 });
        await p.page.waitForTimeout(100);
        assert.equal((await ask()).cities, cities, what);
      }
      await p.page.click('#edit');
      assert.equal(await p.page.locator('#bar #export').isVisible(), false, 'editando, não');
      await p.send(dash({ cards: [] }));
      assert.equal(await p.page.locator('#bar #export').isVisible(), false, 'nem sem cartões');
    }));

  it('a página que volta conta à extensão as escolhas de antes', () =>
    withPage(async (p) => {
      assert.deepEqual((await p.sent('ready')).at(-1)!.selected, { mes: [2] });
      await show(p);
      assert.equal((await p.state()).editing, true);
    }, { saved: { selected: { mes: [2] }, editing: true } }));
});
