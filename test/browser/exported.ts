// Um painel exportado (src/core/dashboardExport.ts) aberto do disco num navegador de verdade, sem rede: o arquivo é o que uma pessoa recebe por
// e-mail e abre com dois cliques. Os gráficos continuam respondendo ao mouse, e nada é pedido a ninguém.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { LiveDashboard } from '../../src/core/dashboardExport';
import { available, buildRenderer, launch, openExported, type ExportedPage, type S } from './harness';

const avail = available();
if (!avail.ok) console.log(`  ↷ testes do painel exportado no navegador pulados: ${avail.why}`);
const skip = avail.ok ? false : 'sem navegador/driver';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let browser: any;
let files: Record<string, string>;
before(async () => {
  if (!avail.ok) return;
  [browser, files] = await Promise.all([launch(avail.exe), buildRenderer()]);
});
after(async () => { await browser?.close(); });

const res = (columns: [string, string][], rows: unknown[][]) => ({ columns: columns.map(([name, type]) => ({ name, type })), rows, rowCount: rows.length, truncated: false, durationMs: 1 });
const at = Date.UTC(2026, 11, 24, 15, 30);
const BAR = { id: 'g1', type: 'bar', title: 'Por mês', fields: { x: 'mes', y: ['total'], series: 'produto' } };
const vendas = res([['mes', 'text'], ['produto', 'text'], ['total', 'int']], [['jan', 'café', 10], ['jan', 'pão', 30], ['fev', 'café', 20], ['fev', 'pão', 5]]);
const live = (over: S = {}): LiveDashboard => ({
  name: 'Vendas <2026>',
  cards: [
    { id: 'a', show: 'chart', source: 's1', x: 0, y: 0, w: 6, h: 8, config: BAR }, { id: 'b', show: 'table', source: 's1', name: 'vendas', x: 6, y: 0, w: 6, h: 8 },
    { id: 'c', show: 'text', source: '', x: 0, y: 8, w: 6, h: 3, text: '#', html: '<h1>Oi</h1><script>window.furo = 1</script><a href="https://a.b/">ok</a>' },
    { id: 'd', show: 'chart', source: 's2', x: 6, y: 8, w: 3, h: 4, config: { id: 'g2', type: 'kpi', title: 'Receita', fields: { value: 'soma' } } },
  ],
  filters: [{ name: 'produto', label: 'Produto', type: 'list', selected: ['café', 'pão', 'leite', 'suco'], options: { items: [] } }, { name: 'uf', type: 'list', selected: [] }, { name: 'ano', type: 'number', required: true, selected: [] }, { name: 'desde', label: 'Desde', type: 'date', selected: ['2026-01-02'] }],
  cells: { s1: { state: 'ok', at, truncated: true }, s2: { state: 'error', at } },
  results: new Map([['s1', vendas], ['s2', res([['soma', 'int']], [[65]])]]) as never,
  ...over,
});
async function withFile(fn: (p: ExportedPage) => Promise<void>, over: S = {}, options: Parameters<typeof openExported>[3] = {}): Promise<void> {
  const p = await openExported(browser, files, live(over), options);
  try {
    await fn(p);
    assert.deepEqual(p.errors, [], 'a página não pode ter erros de JavaScript nem nada barrado pela política de segurança');
    assert.deepEqual(p.requests, [], 'tudo o que ela usa está no arquivo');
  } finally {
    await p.close();
  }
}
/** A biblioteca de gráficos (1 MB) foi no arquivo? */
const hasEcharts = (p: ExportedPage): boolean => p.html.includes(files['/out/vendor/echarts.js']!.slice(0, 300));
const text = (p: ExportedPage, selector: string): Promise<string> => p.page.locator(selector).innerText();
const drawn = async (p: ExportedPage, id = 'a') => { await p.page.locator(`.card[data-id="${id}"] #ccanvas canvas`).first().waitFor({ timeout: 5000 }); await p.page.waitForTimeout(150); };
/** O que a página copiou, colado num campo à parte. A cópia do navegador termina um pouco depois do clique (mais ainda no CI): cola até vir o esperado. */
async function assertPasted(p: ExportedPage, expected: string): Promise<void> {
  await p.page.evaluate("(() => { const i = document.createElement('textarea'); i.id = 'cola'; document.body.append(i); i.focus(); })()");
  const field = p.page.locator('#cola');
  const until = Date.now() + 5000;
  let got = '';
  do {
    await field.fill('');
    await p.page.keyboard.press('Control+V');
    got = await field.inputValue();
    if (got !== expected) await p.page.waitForTimeout(50);
  } while (got !== expected && Date.now() < until);
  assert.equal(got, expected);
}
const boxOf = async (p: ExportedPage, selector: string) => (await p.page.locator(selector).first().boundingBox()) as { x: number; y: number; width: number; height: number };

describe('um painel exportado', { skip }, () => {
  it('abre do disco com os cartões, o nome, os filtros escolhidos e a data dos dados; sem nada que dependa do VS Code', () =>
    withFile(async (p) => {
      await drawn(p);
      assert.equal(hasEcharts(p), true);
      assert.equal(await p.page.title(), 'Vendas <2026>');
      assert.equal(await text(p, '#name'), 'Vendas <2026>');
      assert.deepEqual(await p.page.locator('.filter').allInnerTexts().then((all: string[]) => all.map((x) => x.replace(/\s+/g, ' '))), ['Produto café, pão, leite +1', 'uf All', 'ano —', 'Desde 1/2/2026']);
      assert.equal(await p.page.locator('.filter .fv').first().getAttribute('title'), 'Produto\ncafé\npão\nleite\nsuco');
      assert.match(await text(p, '#updated'), /^Data from 12\/2[45]\/26, \d/);
      assert.deepEqual(await p.page.locator('.card .title').allInnerTexts(), ['Por mês', 'vendas', 'Text', 'Receita']);
      assert.equal(await text(p, '.card[data-id="d"] #ckpi .kv'), '65');
      assert.match(await text(p, '.card[data-id="d"] .strip'), /last update failed/);
      assert.equal(await text(p, '.card[data-id="a"] .cut'), 'first 4 rows');
      assert.equal(await p.page.locator('#bar button, #bar select, #bar input').count(), 0);
      assert.deepEqual(await p.page.evaluate("[document.documentElement.scrollHeight <= innerHeight, window.furo, getComputedStyle(document.body).backgroundColor, getComputedStyle(document.documentElement).colorScheme]"), [true, null, 'rgb(31, 31, 31)', 'dark'].map((v) => v ?? undefined));
      // um link abre noutra aba, sem tirar a pessoa do painel
      assert.deepEqual(await p.page.locator('.md a').evaluate((a: S) => [a.href, a.target, a.rel]), ['https://a.b/', '_blank', 'noopener noreferrer']);
    }));

  it('o gráfico responde ao mouse: balão com os valores, e a legenda liga e desliga', () =>
    withFile(async (p) => {
      await drawn(p);
      const c = await boxOf(p, '.card[data-id="a"] #ccanvas');
      await p.page.mouse.move(c.x + c.width * 0.3, c.y + c.height * 0.6);
      const tip = p.page.locator('.card[data-id="a"] .ctip');
      await tip.waitFor({ timeout: 3000 });
      assert.deepEqual((await tip.innerText()).split(/\s+/), ['jan', 'café', '10', 'pão', '30']);
      const instance = (js: string) => p.page.evaluate(`(() => { const c = document.querySelector('.card[data-id="a"] .host').shadowRoot.querySelector('#cbox').__chart; return ${js}; })()`);
      assert.deepEqual(await instance('c.instance.getOption().legend[0].selected'), {});
      await p.page.mouse.click(c.x + 30, c.y + 12);
      await p.page.waitForTimeout(150);
      assert.deepEqual(await instance('c.instance.getOption().legend[0].selected.café'), false);
    }));

  it('tabela dinâmica: vai sem a biblioteca de gráficos, ordena e copia; de um resultado cortado, só dá para mostrar assim mesmo', () => {
    const config = { id: 'g1', type: 'pivot', title: 'Resumo', fields: { rows: ['produto'], columns: 'mes', values: ['total'] }, measures: [{ column: 'total', scale: 'all', prefix: 'R$ ' }] };
    const over = (truncated: boolean) => ({ cards: [{ id: 'a', show: 'chart', source: 's1', x: 0, y: 0, w: 6, h: 8, config }], cells: { s1: { state: 'ok', at, truncated } } });
    const cells = (p: ExportedPage) => p.page.locator('.card[data-id="a"] #cpivot tbody tr').evaluateAll((rows: S[]) => rows.map((r) => [...r.cells].map((c: S) => c.textContent).join('|'))) as Promise<string[]>;
    return withFile(async (p) => {
      assert.equal(hasEcharts(p), false);
      assert.deepEqual(await cells(p), ['café|R$ 10|R$ 20|R$ 30', 'pão|R$ 30|R$ 5|R$ 35']);
      await p.page.locator('.card[data-id="a"] thead button', { hasText: 'fev' }).click();
      await p.page.locator('.card[data-id="a"] thead button', { hasText: 'fev' }).click();
      assert.deepEqual(await cells(p), ['pão|R$ 30|R$ 5|R$ 35', 'café|R$ 10|R$ 20|R$ 30']);
      await p.page.locator('.card[data-id="a"] .pcopy').click();
      await assertPasted(p, 'produto\tjan\tfev\tTotal\npão\t30\t5\t35\ncafé\t10\t20\t30\nTotal\t40\t25\t65');
    }, over(false), { clipboard: true }).then(() => withFile(async (p) => {
      assert.deepEqual(await p.page.locator('.card[data-id="a"] #cempty button').allInnerTexts(), ['Show anyway']);
      await p.page.locator('.card[data-id="a"] #cempty button').click();
      assert.equal((await cells(p)).length, 2);
      assert.match(await text(p, '.card[data-id="a"] #cnotes'), /^Partial table: only the first 4 rows were added up\.$/);
    }, over(true)));
  });

  it('o botão do cartão troca o gráfico pelos dados dele, e volta', () =>
    withFile(async (p) => {
      await drawn(p);
      const button = p.page.locator('.card[data-id="a"] .more');
      assert.equal(await button.getAttribute('title'), 'Show data');
      await button.click();
      assert.deepEqual(await p.page.locator('.card[data-id="a"] #rows .cell:not(.rn)').allInnerTexts().then((all: string[]) => all.slice(0, 3)), ['jan', 'café', '10']);
      assert.equal(await button.getAttribute('title'), 'Show chart');
      await button.click();
      assert.equal(await p.page.locator('.card[data-id="a"] #ccanvas canvas').first().isVisible(), true);
      assert.equal(await p.page.locator('.card[data-id="b"] .more').isVisible(), false, 'uma tabela não tem o que trocar');
    }));

  it('a tabela ordena, busca, mostra o valor e copia; o que precisa da extensão não aparece no menu', () =>
    withFile(async (p) => {
      const cells = () => p.page.locator('.card[data-id="b"] #rows .cell:not(.rn)').allInnerTexts() as Promise<string[]>;
      await p.page.locator('.card[data-id="b"] .hcell.sortable').last().click({ position: { x: 45, y: 10 } }); // à direita do funil
      await p.page.waitForTimeout(100);
      assert.deepEqual((await cells()).filter((_, i) => i % 3 === 2), ['5', '10', '20', '30']);
      const first = p.page.locator('.card[data-id="b"] #rows .cell:not(.rn)').nth(1);
      await first.click();
      await p.page.keyboard.press('Control+C');
      await p.page.locator('.card[data-id="b"] .flash').waitFor({ state: 'attached', timeout: 2000 });
      await assertPasted(p, 'pão');
      await first.click({ button: 'right' });
      const menu = await p.page.locator('.card[data-id="b"] #menu, .card[data-id="b"] .menu').first().innerText();
      assert.match(menu, /Copy cell/);
      assert.doesNotMatch(menu, /Copy as|Export/);
      await p.page.keyboard.press('Escape');
      await first.click();
      await p.page.keyboard.press('Control+F');
      await p.page.keyboard.type('café');
      await p.page.waitForTimeout(400);
      assert.match(await text(p, '.card[data-id="b"] #findcount'), /2/);
    }));

  it('a tabela filtra por coluna e uma faixa embaixo diz quantas linhas aparecem e tira o filtro (o cartão não tem a barra da grade)', () =>
    withFile(async (p) => {
      const card = p.page.locator('.card[data-id="b"]');
      const rows = () => card.locator('#rows .cell.rn').count() as Promise<number>;
      assert.deepEqual([await rows(), await card.locator('#filterbar').isVisible()], [4, false]);
      await card.locator('.funnel').nth(1).click();
      await p.page.keyboard.type('caf');
      await p.page.waitForTimeout(250);
      assert.deepEqual([await rows(), await card.locator('#filtercount').innerText()], [2, '2 of 4 rows']);
      await p.page.keyboard.press('Enter');
      assert.equal(await card.locator('.colfilter').count(), 0);
      await card.locator('#filterclear').click();
      assert.deepEqual([await rows(), await card.locator('#filterbar').isVisible()], [4, false]);
      await card.locator('.hcell.rn').click();
      assert.match(await card.locator('#selbar').innerText(), /^12 cells/);
    }));

  it('mapa: os contornos vão no arquivo, com o balão; sem os municípios, chegar perto não procura por eles', () => {
    const map = { id: 'g3', type: 'mapPoints', title: 'Lojas', fields: { lat: 'lat', lon: 'lon', label: 'loja' }, options: { streets: true } };
    return withFile(async (p) => {
      await p.page.locator('.card[data-id="m"] #cmap canvas').first().waitFor({ timeout: 5000 });
      await p.page.waitForTimeout(300);
      const at = await p.page.evaluate(`(() => { const host = document.querySelector('.card[data-id="m"] .host').shadowRoot; const map = host.querySelector('#cbox').__chart.instance; const q = map.latLngToContainerPoint([-23.5, -46.6]); const r = host.querySelector('#cmapin').getBoundingClientRect(); return [r.x + q.x, r.y + q.y]; })()`);
      await p.page.mouse.move(at[0], at[1]);
      const tip = p.page.locator('.card[data-id="m"] #cmaptip');
      await tip.waitFor({ timeout: 3000 });
      assert.match(await tip.innerText(), /Centro/);
      for (let i = 0; i < 6; i++) await p.page.locator('.card[data-id="m"] #cmapplus').click();
      await p.page.waitForTimeout(400);
      assert.equal(await p.page.locator('.card[data-id="m"] #cnotes li').count(), 0, 'nem aviso sobre o fundo de ruas');
      assert.ok(p.html.length < 2_000_000, `${p.html.length}: nem o ECharts nem os municípios`);
    }, { cards: [{ id: 'm', show: 'chart', source: 'm', x: 0, y: 0, w: 12, h: 14, config: map }], results: new Map([['m', res([['loja', 'text'], ['lat', 'float'], ['lon', 'float']], [['Centro', -23.5, -46.6], ['Porto', -30, -51.2]])]]), cells: { m: { state: 'ok', at } } });
  });

  it('mapa de municípios: os contornos deles vão no arquivo', () =>
    withFile(async (p) => {
      await p.page.locator('.card[data-id="m"] #cmap canvas').first().waitFor({ timeout: 8000 });
      const shown = await p.page.evaluate(`(() => { const c = document.querySelector('.card[data-id="m"] .host').shadowRoot.querySelector('#cbox').__chart; return [c.model.level, c.model.regions.map((r) => r.name)]; })()`);
      assert.equal(shown[0], 'city');
      assert.match(shown[1].join(), /Campinas.*Santos/);
    }, {
      cards: [{ id: 'm', show: 'chart', source: 'm', x: 0, y: 0, w: 12, h: 14, config: { id: 'g4', type: 'mapRegions', fields: { region: 'cidade', state: 'uf', value: 'v' } } }],
      results: new Map([['m', res([['cidade', 'text'], ['uf', 'text'], ['v', 'int']], [['Campinas', 'SP', 1], ['Santos', 'SP', 2]])]]), cells: { m: { state: 'ok', at } },
    }, { cities: true }));

  it('no celular os cartões ficam um embaixo do outro; no tema claro, o arquivo sai claro', async () => {
    await withFile(async (p) => {
      await drawn(p);
      const [a, b] = [await boxOf(p, '.card[data-id="a"]'), await boxOf(p, '.card[data-id="b"]')];
      assert.ok(b.y >= a.y + a.height && Math.abs(a.width - b.width) < 1 && a.width > 340 && a.width < 390);
    }, {}, { width: 390, height: 800, touch: true });
    await withFile(async (p) => {
      await drawn(p);
      assert.deepEqual(await p.page.evaluate('[getComputedStyle(document.body).backgroundColor, getComputedStyle(document.documentElement).colorScheme]'), ['rgb(255, 255, 255)', 'light']);
    }, {}, { light: true });
  });

  it('impresso (ou salvo em PDF), sai o painel inteiro, e não só o que cabe na janela', () =>
    withFile(async (p) => {
      await p.page.emulateMedia({ media: 'print' });
      assert.ok(await p.page.evaluate('document.documentElement.scrollHeight') > 800);
    }, { cards: [0, 1, 2, 3].map((i) => ({ id: 't' + i, show: 'table', source: 's1', x: 0, y: i * 8, w: 12, h: 8 })) }));
});
