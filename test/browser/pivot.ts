// A tabela dinâmica numa saída de notebook, no navegador de verdade (renderer/pivotview.mjs, com o teste no papel da extensão): configurar com o
// mouse, as cores e a legenda, o que fica preso ao rolar, ordenar, copiar, e o resultado cortado. As contas estão em test/pivot.unit.ts.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { available, buildRenderer, launch, openRenderer, type RendererPage, type S } from './harness';

const avail = available();
if (!avail.ok) console.log(`  ↷ testes da tabela dinâmica no navegador pulados: ${avail.why}`);
const skip = avail.ok ? false : 'sem navegador/driver';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let browser: any;
let files: Record<string, string>;
before(async () => {
  if (!avail.ok) return;
  [browser, files] = await Promise.all([launch(avail.exe), buildRenderer()]);
});
after(async () => { await browser?.close(); });

const COLS = [{ name: 'uf', type: 'text' }, { name: 'mes', type: 'text' }, { name: 'total', type: 'numeric(10,2)' }, { name: 'qtd', type: 'integer' }];
const ROWS: unknown[][] = [['SP', 'jan', '100.50', 1], ['SP', 'fev', '1200.00', 2], ['SP', 'fev', '300.00', 3], ['RJ', 'jan', '900.00', 4], ['RJ', 'mar', '50.00', 5]];
const PIVOT = { id: 'g1', type: 'pivot', fields: { rows: ['uf'], columns: 'mes', values: ['total'] } };
const message = (rows = ROWS, columns = COLS, over: S = {}, limit: S = { rows: 200, all: false }): S => ({ type: 'result', title: 'x', result: { columns, rows, rowCount: rows.length, durationMs: 3, truncated: false, ...over }, limit });
const output = (key: string, charts: S[], over: S = {}): S => ({ key, i18n: { locale: 'en', catalog: {} }, message: message(), charts, ...over });
/** 60 lojas em 60 dias: 3600 linhas. */
const WIDE = [{ name: 'loja', type: 'text' }, { name: 'dia', type: 'date' }, { name: 'v', type: 'integer' }];
const MANY = Array.from({ length: 3600 }, (_, i) => ['loja ' + (Math.floor(i / 60) + 1), new Date(Date.UTC(2026, 0, 1 + (i % 60))).toISOString().slice(0, 10), i]);

async function withPage(fn: (p: RendererPage) => Promise<void>, options: Parameters<typeof openRenderer>[2] = {}): Promise<void> {
  const p = await openRenderer(browser, files, options);
  try {
    await fn(p);
    assert.deepEqual(p.errors, [], 'a página não pode ter erros de JavaScript');
  } finally {
    await p.close();
  }
}
const at = (p: RendererPage, selector: string) => p.page.locator('#o1 ' + selector);
/** As linhas de uma parte da tabela, como se leem. */
const lines = (p: RendererPage, part = 'tbody') => at(p, `#cpivot ${part} tr`).evaluateAll((rows: S[]) => rows.map((r) => [...r.cells].map((c: S) => c.textContent).join('|'))) as Promise<string[]>;
const colors = (p: RendererPage) => at(p, '#cpivot tbody td').evaluateAll((cells: S[]) => cells.map((c) => c.style.background)) as Promise<string[]>;
const saved = async (p: RendererPage) => { await p.page.waitForTimeout(30); return (await p.sent('charts')).at(-1)!.charts[0] as S; };
const pick = (p: RendererPage, key: string, value: string) => at(p, `[data-k="${key}"]`).selectOption(value);
const heightOf = (p: RendererPage) => p.page.evaluate("document.getElementById('o1').firstElementChild.getBoundingClientRect().height") as Promise<number>;

describe('tabela dinâmica', { skip }, () => {
  it('cria pelo painel: o tipo já vem com campos, e colunas, valores e cálculo mudam na hora e são guardados', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', []));
      await at(p, '#cnew').click();
      await at(p, '[data-type="pivot"]').click();
      assert.deepEqual((await saved(p)).fields, { rows: ['uf'], columns: 'mes', values: ['total'] }, 'os campos do gráfico de antes');
      await at(p, '[data-field="columns"] select').selectOption('');
      assert.deepEqual([await lines(p, 'thead'), await lines(p)], [['uf|total'], ['SP|1,600.50', 'RJ|950.00']]);
      await at(p, '[data-field="columns"] select').selectOption('mes');
      assert.deepEqual(await lines(p, 'thead'), ['uf|mes · total', 'jan|fev|mar|Total']);
      assert.deepEqual(await lines(p), ['SP|100.50|1,500.00||1,600.50', 'RJ|900.00||50.00|950.00']);
      assert.deepEqual(await lines(p, 'tfoot'), ['Total|1,000.50|1,500.00|50.00|2,550.50']);
      // a mesma coluna de novo, com outro cálculo e outro formato
      await at(p, '[data-k="f-values+"]').selectOption('total');
      await pick(p, 'v1-calc', 'avg');
      await at(p, '[data-k="v1-prefix"]').fill('R$ ');
      await at(p, '[data-k="v1-decimals"]').selectOption('0');
      const chart = await saved(p);
      assert.deepEqual([chart.fields.values, chart.measures], [['total', 'total'], [{ column: 'total' }, { column: 'total', calc: 'avg', prefix: 'R$ ', decimals: 0 }]]);
      assert.deepEqual((await lines(p, 'thead'))[2]!.split('|').slice(0, 2), ['total', 'total (average)']);
      assert.equal((await lines(p))[0], 'SP|100.50|R$ 101|1,500.00|R$ 750|||1,600.50|R$ 534');
      // os totais: ligados é o padrão, e o que fica guardado é que foram desligados
      for (const id of ['noRowTotals', 'noColumnTotals']) { assert.equal(await at(p, `[data-option="${id}"]`).isChecked(), true); await at(p, `[data-option="${id}"]`).click(); }
      assert.deepEqual((await saved(p)).options, { noRowTotals: true, noColumnTotals: true });
      assert.deepEqual([(await lines(p))[1], await lines(p, 'tfoot')], ['RJ|900.00|R$ 900|||50.00|R$ 50', []]);
      // tirar o primeiro valor leva só o ajuste dele
      await at(p, '[data-value="0"] .many button').click();
      assert.deepEqual((await saved(p)).measures, [{ column: 'total', calc: 'avg', prefix: 'R$ ', decimals: 0 }]);
      assert.equal(p.requests.filter((r) => r.includes('echarts')).length, 1, 'só o gráfico de antes pediu a biblioteca');
    }));

  it('degradê: a cor segue o valor dentro da tabela, da linha ou da coluna; os totais ficam sem cor; a legenda diz a escala', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', [PIVOT]));
      assert.deepEqual((await colors(p)).filter(Boolean), [], 'sem destaque, sem cor');
      await at(p, '#cedit').click();
      await pick(p, 'v0-mode', 'scale');
      assert.deepEqual((await saved(p)).measures, [{ column: 'total', scale: 'all' }]);
      const all = await colors(p);
      assert.deepEqual(all.map(Boolean), [true, true, false, false, true, false, true, false], 'SP: jan, fev, (mar vazio), total; RJ: jan, (fev vazio), mar, total');
      assert.equal(new Set(all.filter(Boolean)).size, 4);
      assert.equal((await at(p, '#cpivot .pl').innerText()).replace(/\s+/g, ' '), 'total 50.00 1,500.00');
      await pick(p, 'v0-scale', 'row');
      const row = await colors(p);
      assert.deepEqual([row[0], row[1]], [row[6], row[4]], 'o menor e o maior de cada linha têm as mesmas cores');
      assert.match((await at(p, '#cpivot .pl').innerText()).replace(/\s+/g, ' '), /^total smallest largest in each row$/);
      // sem Colunas não há o que comparar na linha
      await at(p, '[data-field="columns"] select').selectOption('');
      assert.equal(await at(p, '[data-k="v0-scale"]').count(), 0);
    }));

  it('regras: a cor, a ordem (vale a primeira) e a legenda; digitar o número não perde o foco', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', [PIVOT]));
      await at(p, '#cedit').click();
      await pick(p, 'v0-mode', 'rules');
      await at(p, '[data-k="v0-r0a"]').click();
      await p.page.keyboard.type('800', { delay: 5 });
      assert.equal(await p.page.evaluate("document.getElementById('o1').firstElementChild.shadowRoot.activeElement.dataset.k"), 'v0-r0a');
      assert.deepEqual((await colors(p)).map(Boolean), [false, true, false, false, true, false, false, false]);
      await at(p, '[data-k="v0-add"]').click(); // logo depois de digitar: o número não pode se perder
      await pick(p, 'v0-op1', 'top');
      await at(p, '[data-k="v0-r1a"]').fill('3');
      await pick(p, 'v0-color1', 'blue');
      assert.deepEqual((await saved(p)).measures, [{ column: 'total', rules: [{ op: 'gt', a: 800, color: 'green' }, { op: 'top', a: 3, color: 'blue' }] }]);
      const now = await colors(p);
      assert.deepEqual([now[1] === now[4], !!now[0], now[0] !== now[1], now[6]], [true, true, true, ''], '1.500 e 900 na primeira regra; 100,50 só na segunda');
      assert.equal((await at(p, '#cpivot .pl').innerText()).replace(/\s+/g, ' '), 'total > 800.00 3 largest');
      await at(p, '.rule > button').first().click();
      assert.deepEqual((await saved(p)).measures[0].rules, [{ op: 'top', a: 3, color: 'blue' }]);
      await at(p, '.rule > button').first().click();
      assert.equal((await saved(p)).measures, undefined, 'sem regras, sem ajuste');
    }));

  it('60 linhas por 60 colunas: todas estão lá, e títulos, rótulos e totais ficam presos ao rolar', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', [{ id: 'g', type: 'pivot', fields: { rows: ['loja'], columns: 'dia', values: ['v'] } }], { message: message(MANY, WIDE) }));
      assert.equal(await heightOf(p), 520, 'daí em diante ela rola por dentro');
      const all = await lines(p);
      assert.deepEqual([all.length, all[0]!.split('|').length, all[59]!.split('|')[0]], [60, 62, 'loja 60']);
      const where = (x: number, y: number) => p.page.evaluate(`(() => {
        const s = document.getElementById('o1').firstElementChild.shadowRoot, e = s.querySelector('#cpivot .ps'), base = e.getBoundingClientRect();
        [e.scrollLeft, e.scrollTop] = [${x}, ${y}];
        const text = (px, py) => s.elementFromPoint(base.left + px, base.top + py)?.closest('th, td')?.textContent;
        return { corner: text(5, 35), label: text(5, 100), foot: text(5, e.clientHeight - 8), scrolled: [e.scrollLeft > 0, e.scrollTop > 0] };
      })()`) as Promise<S>;
      assert.deepEqual(await where(0, 0), { corner: 'loja', label: 'loja 3', foot: 'Total', scrolled: [false, false] });
      const far = await where(1500, 700);
      assert.deepEqual([far.corner, far.foot, far.scrolled], ['loja', 'Total', [true, true]]);
      assert.match(far.label, /^loja (2|3)\d$/);
    }));

  it('muitas linhas: entram conforme se rola, sem cortar nenhuma; trocar a ordem recomeça do alto', () =>
    withPage(async (p) => {
      const rows = Array.from({ length: 5000 }, (_, i) => ['c' + String(i).padStart(4, '0'), '2026-01-01', i]);
      await p.render('i1', output('k1', [{ id: 'g', type: 'pivot', fields: { rows: ['loja'], values: ['v'] } }], { message: message(rows, WIDE) }));
      const count = () => at(p, '#cpivot tbody tr').count() as Promise<number>;
      assert.ok((await count()) < 5000);
      for (let i = 0; i < 40 && (await count()) < 5000; i++) { await at(p, '#cpivot .ps').evaluate((e: S) => { e.scrollTop = e.scrollHeight; }); await p.page.waitForTimeout(30); }
      assert.equal(await count(), 5000);
      assert.equal((await lines(p)).at(-1), 'c4999|4,999');
      await at(p, 'thead button').last().click();
      assert.deepEqual([(await lines(p))[0], await at(p, '#cpivot .ps').evaluate((e: S) => e.scrollTop)], ['c4999|4,999', 0]);
    }));

  it('ordenar com um clique: maior, menor e de volta; nada disso vai para o arquivo; o resultado novo mantém a ordem', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', [PIVOT]));
      const head = (name: string) => at(p, 'thead button').filter({ hasText: name });
      const names = async () => (await lines(p)).map((l) => l.split('|')[0]);
      await head('jan').click();
      assert.deepEqual([await names(), await at(p, 'thead th[aria-sort="descending"]').innerText()], [['RJ', 'SP'], 'jan\n▼']);
      await head('jan').press('Enter');
      assert.deepEqual(await names(), ['SP', 'RJ'], 'pelo teclado, com o foco que ficou no título');
      await head('mar').click();
      assert.deepEqual(await names(), ['RJ', 'SP']);
      await p.recv({ ...message([...ROWS, ['MG', 'mar', '70.00', 1]]), key: 'k1' });
      assert.deepEqual(await names(), ['MG', 'RJ', 'SP']);
      await head('mar').click();
      await head('mar').click();
      assert.deepEqual(await names(), ['SP', 'RJ', 'MG']);
      assert.equal((await p.sent('charts')).length, 0);
      await at(p, '#cedit').click();
      await at(p, '[data-option="order"]').selectOption('asc');
      assert.deepEqual([await names(), (await saved(p)).options], [['MG', 'RJ', 'SP'], { order: 'asc' }]);
    }));

  it('dois campos nas linhas: os dois presos à esquerda, o que repete o de cima fica apagado, e o balão diz de onde saiu o número', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', [{ id: 'g', type: 'pivot', fields: { rows: ['uf', 'mes'], values: ['total', 'qtd'] } }]));
      assert.deepEqual(await lines(p, 'thead'), ['uf|mes|total|qtd']);
      assert.deepEqual(await at(p, 'tbody th').evaluateAll((all: S[]) => all.map((e) => e.textContent + (e.classList.contains('rep') ? '*' : ''))), ['SP', 'jan', 'SP*', 'fev', 'RJ', 'jan', 'RJ*', 'mar']);
      const [first, second] = (await p.page.evaluate("[...document.getElementById('o1').firstElementChild.shadowRoot.querySelectorAll('#cpivot tbody tr:first-child th')].map((e) => [getComputedStyle(e).left, e.offsetWidth])")) as [string, number][];
      assert.deepEqual([first![0], second![0]], ['0px', first![1] + 'px']);
      await at(p, 'tbody tr').nth(1).locator('td').first().hover();
      assert.equal(await at(p, 'tbody tr').nth(1).locator('td').first().getAttribute('title'), 'uf: SP\nmes: fev\ntotal: 1,500.00\nSum · 2 values');
      await at(p, 'tfoot td').last().hover();
      assert.equal(await at(p, 'tfoot td').last().getAttribute('title'), 'qtd: 15\nSum · 5 values');
    }));

  it('copiar: a tabela inteira na ordem da tela, com tabulações', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', [PIVOT]));
      await at(p, 'thead button').filter({ hasText: 'jan' }).click();
      await at(p, '.pcopy').click();
      assert.deepEqual((await p.sent('copy')).at(-1), { type: 'copy', key: 'k1', text: 'uf\tjan\tfev\tmar\tTotal\nRJ\t900\t\t50\t950\nSP\t100.5\t1500\t\t1600.5\nTotal\t1000.5\t1500\t50\t2550.5' });
      assert.equal(await at(p, '.pcopy').innerText(), 'Copied');
    }));

  it('resultado cortado: no lugar dos totais errados, o motivo; "Load all" guarda a escolha e pede as linhas; se falhar, diz por quê', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', [PIVOT], { message: message(ROWS, COLS, { truncated: true }) }));
      const empty = () => at(p, '#cempty').innerText() as Promise<string>;
      assert.equal(await empty(), 'The query has more rows than the 5 that were read, so the totals would be wrong.\nLoad all\nShow anyway');
      assert.equal(await at(p, '#cpivot').isVisible(), false);
      await at(p, '#cempty button').first().click();
      assert.deepEqual((await saved(p)).options, { allRows: true });
      assert.deepEqual([(await p.sent('allRows')).map((m) => m.dirty), await empty()], [[false], 'Loading all the rows…']);
      assert.ok((await p.sent()).findIndex((m) => m.type === 'charts') < (await p.sent()).findIndex((m) => m.type === 'allRows'), 'a escolha chega antes do pedido');
      await p.recv({ type: 'allRows', key: 'k1', message: 'connection lost' });
      assert.match(await empty(), /^The query has more rows[^]*connection lost\nLoad all\nShow anyway$/);
      await at(p, '#cempty button').first().click();
      assert.equal((await p.sent('allRows')).length, 2);
      await p.recv({ ...message([...ROWS, ['MG', 'jan', '1.00', 1]], COLS, {}, { rows: 1e8, all: true }), key: 'k1' });
      await p.recv({ type: 'allRows', key: 'k1' });
      assert.equal((await lines(p)).length, 3);
      assert.equal(await at(p, '#cnotes').isVisible(), false);
      // cortado até com o máximo: não adianta pedir de novo
      await p.recv({ ...message(ROWS, COLS, { truncated: true }, { rows: 5, all: true }), key: 'k1' });
      assert.match(await empty(), /DBaser reads at most[^]*\nShow anyway$/);
      assert.doesNotMatch(await empty(), /Load all/);
    }));

  it('"Show anyway": a tabela com o aviso de que é parcial e o botão de carregar; a escolha dura enquanto a saída existir', () =>
    withPage(async (p) => {
      const data = output('k1', [PIVOT], { message: message(ROWS, COLS, { truncated: true }) });
      await p.render('i1', data);
      await at(p, '#cempty button').last().click();
      assert.equal((await lines(p)).length, 2);
      assert.equal(await at(p, '#cnotes').innerText(), 'Partial table: only the first 5 rows were added up.\nLoad all');
      assert.equal((await p.sent('charts')).length, 0);
      await p.page.evaluate("window.__r.disposeOutputItem('i1')");
      await p.render('i1', data);
      assert.equal((await lines(p)).length, 2, 'o VS Code redesenhou a saída');
      await at(p, '#cnotes button').click();
      assert.equal((await p.sent('allRows')).length, 1);
    }));

  it('a caixa do painel carrega tudo só se falta alguma coisa, e desmarcar volta ao limite', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', [PIVOT]));
      await at(p, '#cedit').click();
      await at(p, '[data-option="allRows"]').click();
      assert.deepEqual([(await saved(p)).options, (await p.sent('allRows')).length], [{ allRows: true }, 0]);
      await at(p, '[data-option="allRows"]').click();
      assert.equal((await saved(p)).options, undefined);
    }));

  it('altura: a da tabela, sem sobra; estreita, cabe com o painel embaixo; trocar para barras e voltar', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', [PIVOT]));
      const need = (await at(p, '#cpivot .ps').evaluate((e: S) => [e.clientHeight, e.querySelector('table').offsetHeight])) as [number, number];
      assert.ok(need[0] >= need[1] && need[0] - need[1] < 40, String(need));
      await at(p, '#cedit').click();
      await at(p, '[data-type="bar"]').click();
      await at(p, '#ccanvas canvas').first().waitFor();
      assert.equal(await at(p, '#cpivot').isVisible(), false);
      await at(p, '[data-type="pivot"]').click();
      assert.deepEqual([await at(p, '#ccanvas').isVisible(), (await lines(p)).length], [false, 2]);
    }, { width: 480 }));

  it('texto do banco nunca vira HTML', () =>
    withPage(async (p) => {
      const evil = '<img src=x onerror="window.__hacked=1">';
      await p.render('i1', output('k1', [PIVOT], { message: message([[evil, evil, '1', 1]]) }));
      assert.deepEqual([(await lines(p))[0], await p.page.evaluate('window.__hacked')], [evil + '|1|1', undefined]);
    }));
});
