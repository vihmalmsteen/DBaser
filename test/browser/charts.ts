// Gráficos nas saídas de notebook, no navegador de verdade: o mesmo pacote do renderizador e da biblioteca (out/vendor/echarts.js),
// servidos por endereço, com o teste no papel da extensão. A lógica sem tela está em test/charts.unit.ts; aqui: criar, configurar com
// mouse e teclado, alternar com a tabela, o que é mandado para guardar, as respostas da extensão, o desenho e o balão, a altura e o descarte.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { available, buildRenderer, launch, openRenderer, type RendererPage, type S } from './harness';

const avail = available();
if (!avail.ok) console.log(`  ↷ testes dos gráficos no navegador pulados: ${avail.why}`);
const skip = avail.ok ? false : 'sem navegador/driver';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let browser: any;
let files: Record<string, string>;
before(async () => {
  if (!avail.ok) return;
  [browser, files] = await Promise.all([launch(avail.exe), buildRenderer()]);
});
after(async () => { await browser?.close(); });

const COLS = [{ name: 'mes', type: 'text' }, { name: 'uf', type: 'text' }, { name: 'total', type: 'numeric(10,2)' }, { name: 'meta', type: 'integer' }];
const ROWS = ['2026-01', '2026-02', '2026-03'].flatMap((m, i) => [[m, 'SP', String(100 + i * 10) + '.50', 90], [m, 'RJ', String(60 + i * 5) + '.00', 70]]);
const CHART = { id: 'g1', type: 'bar', title: 'Vendas', fields: { x: 'mes', y: ['total'], series: 'uf' } };
const message = (over: S = {}, rows: unknown[][] = ROWS, columns = COLS): S => ({ type: 'result', title: 'x', result: { columns, rows, rowCount: rows.length, durationMs: 3, truncated: false, ...over }, limit: { rows: 200, all: false } });
/** O JSON de uma saída que pode ter gráficos. */
const output = (key: string, charts: S[] = [], over: S = {}): S => ({ key, i18n: { locale: 'en', catalog: {} }, message: message(), charts, ...over });

async function withPage(fn: (p: RendererPage) => Promise<void>, options: Parameters<typeof openRenderer>[2] = {}): Promise<void> {
  const p = await openRenderer(browser, files, options);
  try {
    await fn(p);
    assert.deepEqual(p.errors, [], 'a página não pode ter erros de JavaScript');
  } finally {
    await p.close();
  }
}

const shadow = (el = 'o1') => `document.getElementById('${el}').firstElementChild.shadowRoot`;
/** O que está desenhado: o modelo e a opção que foi para o ECharts. */
const drawn = async (p: RendererPage, el = 'o1'): Promise<S> => {
  for (let i = 0; i < 100; i++) {
    const s = (await p.page.evaluate(`(() => { const c = ${shadow(el)}.querySelector('#cbox').__chart; return c && { ok: c.model.ok, kind: c.model.kind, message: c.model.message, notices: c.model.notices, types: c.option ? c.option.series.map((s) => s.type + ':' + (s.name ?? '')) : null, drawn: !!c.instance }; })()`)) as S | null;
    if (s && (s.drawn || !s.ok || s.kind === 'kpi')) return s;
    await p.page.waitForTimeout(20);
  }
  throw new Error('o gráfico não foi desenhado');
};
/** O canvas tem pixels pintados? (não basta existir) */
const painted = (p: RendererPage, el = 'o1') => p.page.evaluate(`(() => { const c = ${shadow(el)}.querySelector('#ccanvas canvas'); if (!c) return 0; const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i]) n++; return n; })()`) as Promise<number>;
const tabs = (p: RendererPage, el = 'o1') => p.page.locator(`#${el} #ctabs button`).allInnerTexts();
const heightOf = (p: RendererPage, el = 'o1') => p.page.evaluate(`document.getElementById('${el}').firstElementChild.getBoundingClientRect().height`) as Promise<number>;
const saved = async (p: RendererPage) => { await p.page.waitForTimeout(30); return (await p.sent('charts')).at(-1)!; };
const field = (p: RendererPage, id: string) => p.page.locator(`#o1 [data-field="${id}"] select`);

describe('gráficos no renderizador de notebook', { skip }, () => {
  it('sem gráficos: só o botão "Create chart", e a biblioteca nem é carregada; saída que não é o último resultado não oferece', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1'));
      await p.render('i2', { ...output('k2'), charts: undefined }, 'o2');
      await p.page.waitForSelector('#o1 .cell[data-r="2"]');
      assert.equal(await p.page.locator('#o1 #cnew').isVisible(), true);
      assert.equal(await p.page.locator('#o1 #ctabs').isVisible(), false);
      assert.equal(await p.page.locator('#o2 #cnew').count(), 0);
      await p.page.waitForTimeout(100);
      assert.equal(p.requests.includes('/out/vendor/echarts.js'), false);
    }));

  it('criar: já nasce com a sugestão desenhada, o painel aberto e a configuração mandada para guardar', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1'));
      await p.page.locator('#o1 #cnew').click();
      const d = await drawn(p);
      assert.deepEqual([d.kind, d.types], ['xy', ['line:SP', 'line:RJ']]);
      assert.ok((await painted(p)) > 500, 'há desenho no canvas');
      assert.deepEqual(await tabs(p), ['Table', 'Line', '+']);
      assert.equal(await p.page.locator('#o1 #cpanel').isVisible(), true);
      assert.equal(await p.page.locator('#o1 .cell').first().isVisible(), false, 'a tabela sai de cena');
      assert.deepEqual([await p.page.locator('#o1 #findbtn').isVisible(), await p.page.locator('#o1 #limit').isVisible()], [false, true], 'os botões da grade também; o limite fica');
      const m = await saved(p);
      assert.deepEqual([m.key, m.rev, m.charts.length, m.charts[0].type, m.charts[0].fields], ['k1', 1, 1, 'line', { x: 'mes', y: ['total'], series: 'uf' }]);
      assert.equal((await p.sent('chartView')).at(-1)!.view, m.charts[0].id);
      assert.equal(p.requests.filter((r) => r === '/out/vendor/echarts.js').length, 1);
    }));

  it('configurar: tipo, colunas (várias no Y), opções e formatação mudam o desenho na hora', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', [CHART]));
      assert.deepEqual((await drawn(p)).types, ['bar:SP', 'bar:RJ']);
      await p.page.locator('#o1 #cedit').click();
      // tirar a legenda e acrescentar outra coluna no Y
      await field(p, 'series').selectOption('');
      await field(p, 'y').last().selectOption('meta');
      assert.deepEqual((await drawn(p)).types, ['bar:total', 'bar:meta']);
      assert.deepEqual((await saved(p)).charts[0], { id: 'g1', type: 'bar', title: 'Vendas', fields: { x: 'mes', y: ['total', 'meta'] } });
      await p.page.locator('#o1 [data-field="y"] .many button').first().click();
      assert.deepEqual((await saved(p)).charts[0].fields.y, ['meta']);
      // o campo de número só oferece colunas de números
      assert.deepEqual(await field(p, 'y').first().locator('option').allInnerTexts(), ['Choose a column', 'meta', 'total']);
      await p.page.locator('#o1 [data-option="horizontal"]').check();
      await p.page.locator('#o1 [data-option="prefix"]').fill('R$ ');
      await p.page.locator('#o1 [data-option="decimals"]').selectOption('2');
      assert.deepEqual((await saved(p)).charts[0].options, { horizontal: true, prefix: 'R$ ', decimals: 2 });
      await p.page.locator('#o1 [data-option="horizontal"]').uncheck();
      assert.deepEqual((await saved(p)).charts[0].options, { prefix: 'R$ ', decimals: 2 }, 'o que está desligado não vai para o arquivo');
      // trocar de tipo leva os campos equivalentes
      await p.page.locator('#o1 [data-type="donut"]').click();
      assert.equal((await drawn(p)).kind, 'donut');
      assert.deepEqual((await saved(p)).charts[0].fields, { category: 'mes', value: 'meta' });
    }));

  it('os sete tipos desenham', () =>
    withPage(async (p) => {
      const cols = [{ name: 'de', type: 'text' }, { name: 'para', type: 'text' }, { name: 'a', type: 'integer' }, { name: 'b', type: 'integer' }];
      const rows = [['x', 'y', 3, 10], ['x', 'z', 5, 20], ['w', 'z', 8, 15]];
      const fields: Record<string, S> = {
        bar: { x: 'de', y: ['a'], series: 'para' }, line: { x: 'a', y: ['b'] }, scatter: { x: 'a', y: 'b' }, kpi: { value: 'a', compare: 'b' }, donut: { category: 'para', value: 'a' },
        histogram: { column: 'b' }, sankey: { source: 'de', target: 'para', value: 'a' },
      };
      for (const [type, f] of Object.entries(fields)) {
        await p.render('i-' + type, { ...output('k-' + type, [{ id: 'g', type, fields: f }]), message: message({}, rows, cols) });
        const d = await drawn(p);
        assert.equal(d.ok, true, type + ': ' + d.message);
        if (type === 'kpi') assert.match(await p.page.locator('#o1 #ckpi').innerText(), /^a\n3\n▼ -70%\s*b: 10$/);
        else assert.ok((await painted(p)) > 300, type + ' pintou o canvas');
      }
    }));

  it('título: aparece na aba enquanto se digita, sem perder o foco, e é guardado quando a pessoa para (ou sai do campo)', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', [{ ...CHART, title: undefined }]));
      await p.page.locator('#o1 #cedit').click();
      await p.page.locator('#o1 [data-k="title"]').click();
      await p.page.keyboard.type('Vendas por mês', { delay: 5 });
      assert.deepEqual(await tabs(p), ['Table', 'Vendas por mês', '+']);
      assert.equal((await p.sent('charts')).length, 0, 'ainda digitando');
      await p.page.keyboard.press('Tab');
      assert.equal((await saved(p)).charts[0].title, 'Vendas por mês');
      assert.equal((await p.sent('charts')).length, 1, 'uma vez só');
    }));

  it('alternar entre a tabela e os gráficos: cada um com a sua altura, e a tabela volta desenhada', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', [CHART, { id: 'g2', type: 'kpi', fields: { value: 'total' } }]));
      await drawn(p);
      const bars = await heightOf(p);
      assert.deepEqual(await tabs(p), ['Table', 'Vendas', 'KPI', '+'], 'abre no primeiro gráfico');
      await p.page.locator('#o1 #ctabs button', { hasText: 'KPI' }).click();
      assert.ok((await heightOf(p)) < bars, 'o KPI é mais baixo');
      await p.page.locator('#o1 #ctabs button', { hasText: 'Table' }).click();
      await p.page.waitForSelector('#o1 .cell[data-r="5"]');
      assert.equal(await p.page.locator('#o1 .cell[data-r="5"]').first().isVisible(), true);
      assert.equal(await p.page.locator('#o1 #cedit').isVisible(), false);
      assert.deepEqual((await p.sent('chartView')).map((m) => m.view), ['g2', 'table']);
      assert.equal((await p.sent('charts')).length, 0, 'trocar de aba não mexe no arquivo');
    }));

  it('a aba aberta vem da extensão (a célula foi executada de novo)', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', [CHART], { chartView: 'table' }));
      await p.page.waitForSelector('#o1 .cell[data-r="2"]');
      assert.equal(await p.page.locator('#o1 #cmain').isVisible(), false);
      await p.render('i2', output('k2', [CHART, { id: 'g2', type: 'kpi', fields: { value: 'total' } }], { chartView: 'g2' }), 'o2');
      assert.equal((await drawn(p, 'o2')).kind, 'kpi');
    }));

  it('excluir: volta para o que sobrou, e sem nenhum volta o botão de criar', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', [CHART, { id: 'g2', type: 'kpi', fields: { value: 'total' } }]));
      await p.page.locator('#o1 #cedit').click();
      await p.page.locator('#o1 #cdelete').click();
      assert.deepEqual((await saved(p)).charts.map((c: S) => c.id), ['g2']);
      assert.equal((await drawn(p)).kind, 'kpi');
      await p.page.locator('#o1 #cedit').click();
      await p.page.locator('#o1 #cdelete').click();
      assert.deepEqual((await saved(p)).charts, []);
      assert.equal(await p.page.locator('#o1 #cnew').isVisible(), true);
      assert.equal(await p.page.locator('#o1 .cell[data-r="0"]').first().isVisible(), true);
    }));

  it('respostas da extensão: a de uma mudança antiga não desfaz a nova; a de um "desfazer" vale; gráfico que sumiu volta para a tabela', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', [CHART]));
      await drawn(p);
      await p.page.locator('#o1 #cedit').click();
      await p.page.locator('#o1 [data-type="line"]').click();
      await p.page.locator('#o1 [data-type="donut"]').click();
      const rev = (await saved(p)).rev;
      await p.recv({ type: 'charts', key: 'k1', charts: [{ ...CHART, type: 'line' }], rev: rev - 1 });
      assert.equal((await drawn(p)).kind, 'donut', 'resposta antiga');
      await p.recv({ type: 'charts', key: 'k1', charts: [CHART], rev });
      assert.deepEqual((await drawn(p)).types, ['bar:SP', 'bar:RJ'], 'Ctrl+Z no notebook');
      assert.equal(await p.page.locator('#o1 [data-type="bar"]').getAttribute('aria-pressed'), 'true', 'o painel acompanha');
      await p.recv({ type: 'charts', key: 'k1', charts: [], rev });
      assert.equal(await p.page.locator('#o1 #cmain').isVisible(), false);
      assert.equal(await p.page.locator('#o1 #cnew').isVisible(), true);
    }));

  it('o resultado mudou no lugar (limite, salvar): o gráfico é refeito; parcial avisa; coluna que saiu diz qual', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', [CHART], { message: message({ truncated: true }) }));
      assert.match((await drawn(p)).notices[0], /^Partial chart/);
      assert.match(await p.page.locator('#o1 #cnotes').innerText(), /Partial chart: only the first 6 rows/);
      await p.recv({ ...message(), key: 'k1' });
      assert.deepEqual((await drawn(p)).notices, []);
      assert.equal(await p.page.locator('#o1 #cnotes').isVisible(), false);
      await p.recv({ ...message({}, [['a', 1]], [{ name: 'mes', type: 'text' }, { name: 'soma', type: 'integer' }]), key: 'k1' });
      assert.equal(await p.page.locator('#o1 #cempty').innerText(), 'The result no longer has the columns total, uf.\nEdit chart');
      await p.page.locator('#o1 #cempty button').click();
      assert.match(await field(p, 'y').first().locator('option:checked').innerText(), /total \(not in the result\)/);
      await field(p, 'y').first().selectOption('soma');
      await field(p, 'series').selectOption('');
      assert.equal((await drawn(p)).ok, true);
    }));

  it('o VS Code redesenha a saída (rolar para fora e voltar) com os dados antigos: o gráfico e a aba continuam como estavam', () =>
    withPage(async (p) => {
      const data = output('k1');
      await p.render('i1', data);
      await p.page.locator('#o1 #cnew').click();
      await drawn(p);
      const chart = (await saved(p)).charts[0];
      await p.page.evaluate("window.__r.disposeOutputItem('i1')");
      await p.render('i1', data);
      assert.equal((await drawn(p)).kind, 'xy');
      assert.deepEqual(await tabs(p), ['Table', 'Line', '+']);
      // e o que mudou enquanto a saída estava fora da tela também vale
      await p.page.evaluate("window.__r.disposeOutputItem('i1')");
      await p.recv({ type: 'charts', key: 'k1', charts: [{ ...chart, title: 'Outro' }], rev: 9 });
      await p.render('i1', data);
      assert.deepEqual(await tabs(p), ['Table', 'Outro', '+']);
    }));

  it('linha: uma coluna no eixo secundário, com o formato dele; ela fica num eixo só, e o principal nunca fica vazio', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', [{ id: 'g1', type: 'line', fields: { x: 'mes', y: ['total', 'meta'] } }], { message: message({}, ROWS.filter((r) => r[1] === 'SP')) }));
      await drawn(p);
      const sides = () => p.page.evaluate(`${shadow()}.querySelector('#cbox').__chart.option.series.map((s) => s.name + ':' + (s.yAxisIndex ?? 0))`) as Promise<string[]>;
      await p.page.locator('#o1 #cedit').click();
      assert.equal(await p.page.locator('#o1 [data-option="suffix2"]').count(), 0, 'sem coluna no eixo, sem o formato dele');
      assert.deepEqual(await field(p, 'y2').first().locator('option').allInnerTexts(), ['None', 'total', 'meta']);
      await field(p, 'y2').selectOption('meta');
      assert.deepEqual((await saved(p)).charts[0].fields, { x: 'mes', y: ['total'], y2: ['meta'] }, 'saiu do eixo principal');
      await drawn(p);
      assert.deepEqual(await sides(), ['total:0', 'meta:1']);
      assert.deepEqual(await field(p, 'y2').last().locator('option').allInnerTexts(), ['None', 'meta'], 'a única coluna do eixo principal não é oferecida');
      assert.deepEqual(await p.page.locator('#o1 .chead').allInnerTexts(), ['Y axis', 'Secondary Y axis']);
      await p.page.locator('#o1 [data-option="suffix2"]').fill(' un');
      await p.page.locator('#o1 [data-option="decimals2"]').selectOption('0');
      assert.deepEqual((await saved(p)).charts[0].options, { suffix2: ' un', decimals2: 0 });
      const b = await p.page.locator('#o1 #ccanvas canvas').boundingBox();
      await p.page.mouse.move(b.x + b.width * 0.5, b.y + b.height * 0.5);
      await p.page.mouse.move(b.x + b.width * 0.5 + 2, b.y + b.height * 0.5);
      await p.page.waitForSelector('#o1 .ctip');
      assert.deepEqual(await p.page.locator('#o1 .ctip .tv').allInnerTexts(), ['110.50', '90 un']);
      // de volta ao principal: sai do secundário, que some
      await field(p, 'y').last().selectOption('meta');
      assert.deepEqual((await saved(p)).charts[0].fields, { x: 'mes', y: ['total', 'meta'] });
      await drawn(p);
      assert.deepEqual(await sides(), ['total:0', 'meta:0']);
    }));

  it('balão ao passar o mouse, com o texto do banco como texto (nunca HTML)', () =>
    withPage(async (p) => {
      const evil = '<img src=x onerror="window.__hacked=1">';
      await p.render('i1', { ...output('k1', [{ id: 'g', type: 'bar', fields: { x: 'nome', y: ['v'] } }]), message: message({}, [[evil, '10.50'], ['b', '4']], [{ name: 'nome', type: 'text' }, { name: 'v', type: 'numeric' }]) });
      await drawn(p);
      const b = await p.page.locator('#o1 #ccanvas canvas').boundingBox();
      await p.page.mouse.move(b.x + b.width * 0.3, b.y + b.height * 0.6);
      await p.page.mouse.move(b.x + b.width * 0.3 + 2, b.y + b.height * 0.6);
      await p.page.waitForSelector('#o1 .ctip');
      assert.equal(await p.page.locator('#o1 .ctip .tt').innerText(), evil);
      assert.equal(await p.page.locator('#o1 .ctip .tv').innerText(), '10.50');
      assert.equal(await p.page.evaluate('window.__hacked'), undefined);
    }));

  it('a roda do mouse sem Ctrl rola a página (o gráfico não a prende); com Ctrl dá zoom', () =>
    withPage(async (p) => {
      const days = Array.from({ length: 200 }, (_, i) => [new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10), i % 17]);
      await p.render('i1', { ...output('k1', [{ id: 'g', type: 'line', fields: { x: 'dia', y: ['v'] } }]), message: message({}, days, [{ name: 'dia', type: 'date' }, { name: 'v', type: 'integer' }]) });
      await drawn(p);
      const b = await p.page.locator('#o1 #ccanvas canvas').boundingBox();
      await p.page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
      await p.page.mouse.wheel(0, 200);
      await p.page.waitForTimeout(150);
      const y = (await p.page.evaluate('window.scrollY')) as number;
      assert.ok(y > 0);
      // com Ctrl: dá zoom no gráfico e a página fica onde está; o eixo de datas ganha marcas para o trecho
      const state = () => p.page.evaluate(`(() => { const o = ${shadow()}.querySelector('#cbox').__chart.instance.getOption(); const z = o.dataZoom[0]; return { span: z.end - z.start, ticks: o.xAxis[0].axisLabel.customValues }; })()`) as Promise<S>;
      const full = await state();
      await p.page.evaluate('window.scrollTo(0, 0)');
      await p.page.keyboard.down('Control');
      for (let i = 0; i < 4; i++) await p.page.mouse.wheel(0, -100);
      await p.page.waitForTimeout(150);
      await p.page.keyboard.up('Control');
      const near = await state();
      assert.ok(near.span < 60, `o trecho diminuiu: ${near.span}`);
      assert.notDeepEqual(near.ticks, full.ticks);
      assert.equal(await p.page.evaluate('window.scrollY'), 0);
    }, { css: 'body { height: 3000px; }' }));

  it('altura: arrastar a alça vale para o gráfico sem mexer na da tabela, e o desenho acompanha', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', [CHART]));
      await drawn(p);
      const before = await heightOf(p);
      const grip = await p.page.locator('#o1 > div').last().boundingBox();
      await p.page.mouse.move(grip.x + grip.width / 2, grip.y + 3);
      await p.page.mouse.down();
      await p.page.mouse.move(grip.x + grip.width / 2, grip.y + 123, { steps: 4 });
      await p.page.mouse.up();
      assert.equal(Math.round(await heightOf(p)), Math.round(before + 120));
      await p.page.waitForTimeout(100);
      const [box, canvas] = (await p.page.evaluate(`(() => { const s = ${shadow()}; return [s.querySelector('#cbox').clientHeight, s.querySelector('#ccanvas canvas').clientHeight]; })()`)) as number[];
      assert.equal(canvas, box);
      await p.page.locator('#o1 #ctabs button').first().click();
      assert.ok((await heightOf(p)) < before, 'a tabela segue com a dela');
    }));

  it('o tema muda com o gráfico na tela: as cores acompanham', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', [CHART]));
      await drawn(p);
      const color = () => p.page.evaluate(`${shadow()}.querySelector('#cbox').__chart.option.series[0].itemStyle.color`) as Promise<string>;
      const dark = await color();
      await p.page.evaluate("document.documentElement.style.setProperty('--vscode-editor-background', '#ffffff')");
      await p.page.waitForTimeout(100);
      assert.notEqual(await color(), dark);
    }));

  it('teclas no painel não são atalhos da grade; Esc fecha o painel; Ctrl+F não abre a busca com o gráfico na tela', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', [CHART]));
      await p.page.locator('#o1 #cedit').click();
      await p.page.locator('#o1 [data-k="title"]').click();
      await p.page.keyboard.press('Control+f');
      await p.page.keyboard.press('Escape');
      assert.equal(await p.page.locator('#o1 #cpanel').isVisible(), false);
      await p.page.locator('#o1 #cedit').focus();
      await p.page.keyboard.press('Control+f');
      await p.page.locator('#o1 #ctabs button').first().click();
      assert.equal(await p.page.locator('#o1 #find').isVisible(), false);
    }));

  it('os atalhos do VS Code seguem para ele (executar, paleta); letras e a edição de texto ficam no painel; Ctrl+S grava já com o título', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', [CHART]));
      await p.page.locator('#o1 #cedit').click();
      await p.page.evaluate("window.__teclas = []; window.addEventListener('keydown', (e) => { if (!/^(Control|Shift|Alt)$/.test(e.key)) window.__teclas.push(e.key); })");
      const outside = async (keys: string[]) => {
        await p.page.evaluate('window.__teclas.length = 0');
        for (const k of keys) await p.page.keyboard.press(k);
        return p.page.evaluate('window.__teclas.slice()');
      };
      await p.page.locator('#o1 [data-type="line"]').click(); // num botão: "a" e "d" criariam e apagariam células
      assert.deepEqual(await outside(['a', 'd', 'd', 'Control+c', 'Control+z', 'Shift+Enter', 'F1']), ['Enter', 'F1']);
      await p.page.locator('#o1 [data-k="title"]').click();
      assert.deepEqual(await outside(['x', 'Control+z', 'Control+a', 'Control+v', 'Control+Shift+P', 'Control+Enter']), ['P', 'Enter']);

      await p.page.locator('#o1 [data-k="title"]').fill('Novo');
      const before = (await p.sent('charts')).length;
      assert.deepEqual(await outside(['Control+s']), []);
      assert.equal((await p.sent('charts')).length, before + 1);
      assert.equal((await p.sent('charts')).at(-1)!.charts[0].title, 'Novo');
      assert.equal((await p.sent('save')).length, 1);
      assert.deepEqual((await p.sent()).slice(-2).map((m) => m.type), ['charts', 'save'], 'primeiro o título, depois a gravação');
    }));

  it('Ctrl+Z e Ctrl+Y desfazem e refazem os gráficos: trocas, um título inteiro de uma vez, a exclusão e a criação', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1'));
      await p.page.locator('#o1 #cnew').click();
      await drawn(p);
      const type = () => p.page.locator('#o1 #ctypes [aria-pressed="true"]').getAttribute('data-type');
      const first = await type();
      await p.page.locator('#o1 [data-type="donut"]').click();
      await p.page.locator('#o1 [data-k="title"]').click();
      await p.page.keyboard.type('Vendas', { delay: 5 });
      await p.page.locator('#o1 [data-type="kpi"]').click();
      assert.deepEqual([await type(), await tabs(p)], ['kpi', ['Table', 'Vendas', '+']]);

      await p.page.keyboard.press('Control+z');
      assert.deepEqual([await type(), await tabs(p)], ['donut', ['Table', 'Vendas', '+']]);
      await p.page.keyboard.press('Control+z');
      assert.deepEqual([await type(), await tabs(p)], ['donut', ['Table', 'Donut', '+']], 'o título inteiro é um passo');
      await p.page.keyboard.press('Control+z');
      assert.equal(await type(), first);
      await p.page.keyboard.press('Control+z');
      assert.equal(await p.page.locator('#o1 #cnew').isVisible(), true, 'a criação também');
      assert.equal((await saved(p)).charts.length, 0);
      for (let i = 0; i < 4; i++) await p.page.keyboard.press(i % 2 ? 'Control+Shift+Z' : 'Control+y');
      await p.page.keyboard.press('Control+y'); // nada mais a refazer
      assert.deepEqual([(await saved(p)).charts[0].type, (await saved(p)).charts[0].title], ['kpi', 'Vendas']);

      // excluir: o foco vai para as abas, e o Ctrl+Z traz o gráfico de volta à tela
      if (!(await p.page.locator('#o1 #cpanel').isVisible())) await p.page.locator('#o1 #cedit').click();
      await p.page.locator('#o1 #cdelete').click();
      assert.equal(await p.page.locator('#o1 #cnew').isVisible(), true);
      await p.page.keyboard.press('Control+z');
      assert.deepEqual([await tabs(p), await p.page.locator('#o1 #ctabs [aria-selected="true"]').innerText()], [['Table', 'Vendas', '+'], 'Vendas']);
      assert.equal((await saved(p)).charts.length, 1);
    }));

  it('Sankey com muitos itens: a saída cresce até todos caberem com o nome; numa altura menor eles encolhem, sem passar do fim', () =>
    withPage(async (p) => {
      const rows = Array.from({ length: 56 }, (_, i) => ['Evento ' + (i % 4), 'Item ' + i, i % 9 === 0 ? 100000 : 50 + i]);
      const columns = [{ name: 'de', type: 'text' }, { name: 'para', type: 'text' }, { name: 'n', type: 'integer' }];
      await p.render('i1', output('k1', [{ id: 's1', type: 'sankey', fields: { source: 'de', target: 'para', value: 'n' } }, { ...CHART, id: 'b1', fields: { x: 'para', y: ['n'] } }], { message: message({}, rows, columns) }));
      assert.equal((await drawn(p)).kind, 'sankey');
      /** Onde o último item termina, e a altura do canvas. */
      const bottom = async () => {
        await p.page.waitForTimeout(400);
        return p.page.evaluate(`(() => { const box = ${shadow()}.querySelector('#cbox'); const data = box.__chart.instance.getModel().getSeriesByIndex(0).getData(); let end = 0, n = 0; data.each((i) => { const l = data.getItemLayout(i); end = Math.max(end, l.y + l.dy); n++; }); return { end, n, height: box.clientHeight }; })()`) as Promise<{ end: number; n: number; height: number }>;
      };
      const full = await bottom();
      assert.equal(full.n, 60);
      assert.ok(full.height > 55 * 16 && full.end <= full.height, JSON.stringify(full));
      assert.ok((await heightOf(p)) > 900);

      // com o painel aberto o gráfico continua do mesmo tamanho, e o botão "Done" fica no alto, à vista
      await p.page.locator('#o1 #cedit').click();
      assert.ok((await bottom()).height >= full.height - 1);
      const done = (await p.page.locator('#o1 #cdone').boundingBox())!;
      assert.ok(done.y + done.height < 560, `o botão está em ${done.y}`); // o painel tem no máximo 510 px, abaixo das abas
      await p.page.locator('#o1 #cdone').click();

      // outro gráfico da mesma célula volta à altura comum
      await p.page.locator('#o1 #ctabs button').nth(2).click();
      assert.equal(await heightOf(p), 360);
      await p.page.locator('#o1 #ctabs button').nth(1).click();
      assert.ok((await heightOf(p)) > 900);

      // a pessoa escolhe uma altura menor: nada passa do fim
      const grip = p.page.locator('#o1 > div').last();
      await grip.scrollIntoViewIfNeeded();
      const g = (await grip.boundingBox())!;
      await p.page.mouse.move(g.x + 100, g.y + 3);
      await p.page.mouse.down();
      await p.page.mouse.move(g.x + 100, g.y + 3 - 700, { steps: 3 });
      await p.page.mouse.up();
      const small = await bottom();
      assert.ok(small.height < full.height - 600 && small.end <= small.height, JSON.stringify(small));
    }));

  it('saída estreita: o painel vai para baixo do gráfico', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', [CHART]));
      await p.page.locator('#o1 #cedit').click();
      await drawn(p);
      const [box, panel] = [await p.page.locator('#o1 #cbox').boundingBox(), await p.page.locator('#o1 #cpanel').boundingBox()];
      assert.ok(panel.y >= box.y + box.height - 1 && panel.width > 380);
      assert.ok(box.height > 80);
    }, { width: 420 }));

  it('sem a biblioteca (arquivo que não carrega) o erro aparece no lugar do gráfico, e a tabela continua acessível', async () => {
    const p = await openRenderer(browser, { '/out/notebookRenderer.js': files['/out/notebookRenderer.js']! });
    try {
      await p.render('i1', output('k1', [CHART]));
      await p.page.waitForSelector('#o1 #cempty:not([hidden])');
      assert.match(await p.page.locator('#o1 #cempty').innerText(), /could not be loaded/);
      await p.page.locator('#o1 #ctabs button').first().click();
      assert.equal(await p.page.locator('#o1 .cell[data-r="0"]').first().isVisible(), true);
    } finally {
      await p.close();
    }
  });
});
