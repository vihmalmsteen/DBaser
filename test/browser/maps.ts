// Mapas nas saídas de notebook, no navegador de verdade: o pacote do renderizador, o Leaflet e os contornos (out/vendor), com o teste no papel
// da extensão, inclusive para as imagens do fundo de ruas. A lógica sem tela está em test/maps.unit.ts.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { available, buildRenderer, launch, openRenderer, type RendererPage, type S } from './harness';

const avail = available();
if (!avail.ok) console.log(`  ↷ testes dos mapas no navegador pulados: ${avail.why}`);
const skip = avail.ok ? false : 'sem navegador/driver';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let browser: any;
let files: Record<string, string>;
const atlas = JSON.parse(readFileSync(new URL('../../renderer/maps/atlas.json', import.meta.url), 'utf8')) as S;
before(async () => {
  if (!avail.ok) return;
  [browser, files] = await Promise.all([launch(avail.exe), buildRenderer()]);
});
after(async () => { await browser?.close(); });

const POINT_COLS = [{ name: 'loja', type: 'text' }, { name: 'rede', type: 'text' }, { name: 'lat', type: 'float' }, { name: 'lon', type: 'float' }, { name: 'vendas', type: 'int' }];
const POINTS: unknown[][] = [['Centro', 'A', -23.55, -46.63, 400], ['Quiosque', 'B', -23.55, -46.63, 100], ['Copa', 'B', -22.97, -43.18, 250], ['Savassi', 'A', -19.94, -43.93, 90]];
const PMAP = { id: 'm1', type: 'mapPoints', title: 'Lojas', fields: { lat: 'lat', lon: 'lon', label: 'loja' } };
const UF_COLS = [{ name: 'uf', type: 'text' }, { name: 'total', type: 'int' }];
const UFS: unknown[][] = [['SP', 900], ['RJ', 300], ['MG', 100], ['Marte', 5]];
const RMAP = { id: 'r1', type: 'mapRegions', title: 'Por UF', fields: { region: 'uf', value: 'total' } };
const output = (key: string, chart: S, columns: S[], rows: unknown[][], over: S = {}): S => ({
  key, i18n: { locale: 'en', catalog: {} }, charts: [chart],
  message: { type: 'result', title: 'x', result: { columns, rows, rowCount: rows.length, durationMs: 3, truncated: false }, limit: { rows: 200, all: false } }, ...over,
});
const points = (key = 'k1', chart: S = PMAP) => output(key, chart, POINT_COLS, POINTS);
const regions = (key = 'k1', chart: S = RMAP, rows = UFS) => output(key, chart, UF_COLS, rows);

async function withPage(fn: (p: RendererPage) => Promise<void>, options: Parameters<typeof openRenderer>[2] = {}): Promise<void> {
  const p = await openRenderer(browser, files, options);
  try {
    await fn(p);
    assert.deepEqual(p.errors, [], 'a página não pode ter erros de JavaScript');
  } finally {
    await p.close();
  }
}

const shadow = `document.getElementById('o1').firstElementChild.shadowRoot`;
const chart = `${shadow}.querySelector('#cbox').__chart`;
/** Espera o mapa ficar pronto e diz o que está nele. */
const drawn = async (p: RendererPage): Promise<S> => {
  await p.page.waitForFunction(`${chart} && (${chart}.map || !${chart}.model.ok)`, undefined, { timeout: 5000 });
  await p.page.waitForTimeout(60);
  return (await p.page.evaluate(`(() => { const c = ${chart}, m = c.map; return m ? { ok: true, level: c.model.level, notices: c.model.notices, points: m.points, streets: m.streets, names: m.names, zoom: c.instance.getZoom(), center: [c.instance.getCenter().lat, c.instance.getCenter().lng], size: [c.instance.getSize().x, c.instance.getSize().y] } : { ok: false, message: c.model.message }; })()`)) as S;
};
/** Leva o mouse até uma coordenada do mapa e devolve o texto do balão. */
const hover = async (p: RendererPage, lat: number, lon: number): Promise<string> => {
  const at = (await p.page.evaluate(`(() => { const q = ${chart}.instance.latLngToContainerPoint([${lat}, ${lon}]); const b = ${shadow}.querySelector('#cmap').getBoundingClientRect(); return [b.x + q.x, b.y + q.y]; })()`)) as [number, number];
  await p.page.mouse.move(at[0] - 30, at[1] - 30);
  await p.page.mouse.move(at[0], at[1], { steps: 3 });
  await p.page.waitForTimeout(80);
  return (await p.page.locator('#o1 #cmaptip').isVisible()) ? p.page.locator('#o1 #cmaptip').innerText() : '';
};
const notes = (p: RendererPage) => p.page.locator('#o1 #cnotes').innerText();
const saved = async (p: RendererPage) => { await p.page.waitForTimeout(40); return (await p.sent('charts')).at(-1)!; };
/** A cor pintada numa coordenada (a soma das camadas do mapa). */
const colorAt = (p: RendererPage, lat: number, lon: number) => p.page.evaluate(`(() => {
  const map = ${chart}.instance, q = map.latLngToContainerPoint([${lat}, ${lon}]);
  const box = ${shadow}.querySelector('#cmapin').getBoundingClientRect(), x = box.x + q.x, y = box.y + q.y;
  const c = [...${shadow}.querySelectorAll('.leaflet-regions-pane canvas')][0], r = c.getBoundingClientRect();
  return [...c.getContext('2d').getImageData((x - r.x) * c.width / r.width, (y - r.y) * c.height / r.height, 1, 1).data].slice(0, 3).join(',');
})()`) as Promise<string>;
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const PREFS = { streets: true, attribution: '© Teste', link: 'https://example.com/', invert: true };

describe('mapas no renderizador de notebook', { skip }, () => {
  it('pontos: desenha sem pedir nada de fora, carrega o Leaflet uma vez e só busca os municípios de perto', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', PMAP, POINT_COLS, [...POINTS, ['Porto', 'A', -3.13, -60.02, 10]]));
      const d = await drawn(p);
      assert.deepEqual([d.ok, d.points, d.streets, d.notices], [true, 5, false, []]);
      assert.ok(d.names.includes('São Paulo') || d.names.includes('SP'), 'os nomes dos estados aparecem: ' + d.names);
      assert.deepEqual(p.requests.filter((r) => r.startsWith('/out/vendor/')).sort(), ['/out/vendor/atlas.js', '/out/vendor/leaflet.js'], 'nem o ECharts, nem os municípios');
      assert.deepEqual(p.requests.filter((r) => !r.startsWith('/out/') && r !== '/'), []);
      assert.match(await p.page.locator('#o1 #cmapcredit').innerText(), /IBGE \(CC BY 4\.0\) · Natural Earth/);
      assert.equal(await p.page.locator('#o1 #ccanvas').isVisible(), false);
      for (let i = 0; i < 4; i++) await p.page.locator('#o1 #cmapplus').click();
      await p.page.waitForTimeout(400);
      assert.ok(p.requests.includes('/out/vendor/cities.js'), 'de perto, os municípios');
      assert.equal((await p.sent('tile')).length, 0);
    }));

  it('balão: o rótulo e as coordenadas; pontos no mesmo lugar aparecem todos', () =>
    withPage(async (p) => {
      await p.render('i1', points('k1', { ...PMAP, fields: { ...PMAP.fields, size: 'vendas', series: 'rede' }, options: { prefix: 'R$ ' } }));
      await drawn(p);
      const copa = await hover(p, -22.97, -43.18);
      assert.match(copa, /^Copa\s+rede\s+B\s+vendas\s+R\$ 250\s+Latitude\s+-22\.97\s+Longitude\s+-43\.18$/);
      const sp = await hover(p, -23.55, -46.63);
      assert.match(sp, /^2 points in this place\s+Centro\s+R\$ 400\s+Quiosque\s+R\$ 100$/);
      await p.page.mouse.move(5, 5);
      await p.page.waitForTimeout(60);
      assert.equal(await p.page.locator('#o1 #cmaptip').isVisible(), false);
    }));

  it('texto do banco no balão e na legenda é texto, nunca HTML', () =>
    withPage(async (p) => {
      const evil = '<img src=x onerror="window.__pwned=1">';
      await p.render('i1', output('k1', { ...PMAP, fields: { ...PMAP.fields, series: 'rede' } }, POINT_COLS, [[evil, evil, -23.5, -46.6, 1], ['b', 'b', -10, -50, 1]]));
      await drawn(p);
      assert.match(await hover(p, -23.5, -46.6), /<img src=x/);
      assert.equal(await p.page.evaluate('window.__pwned'), undefined);
    }));

  it('legenda: desliga e religa um grupo, por mouse e teclado, sem mudar o trecho à vista', () =>
    withPage(async (p) => {
      await p.render('i1', points('k1', { ...PMAP, fields: { ...PMAP.fields, series: 'rede' } }));
      const first = await drawn(p);
      const items = p.page.locator('#o1 #clegend button');
      assert.deepEqual(await items.allInnerTexts(), ['A', 'B']);
      await items.nth(1).click();
      const less = await drawn(p);
      assert.deepEqual([less.points, less.zoom, await items.nth(1).getAttribute('aria-pressed')], [2, first.zoom, 'false']);
      await p.page.keyboard.press('Enter'); // o foco continua no mesmo item
      assert.equal((await drawn(p)).points, 4);
    }));

  it('mover: Ctrl+roda, botões e teclas; sem Ctrl a página rola; "mostrar tudo" volta', () =>
    withPage(async (p) => {
      await p.render('i1', points());
      const start = await drawn(p);
      const box = (await p.page.locator('#o1 #cmap').boundingBox())!;
      await p.page.mouse.move(box.x + 300, box.y + 200);
      const prevented = await p.page.evaluate(`new Promise((res) => { ${shadow}.querySelector('#cmap').addEventListener('wheel', (e) => res(e.defaultPrevented), { once: true }); ${shadow}.querySelector('#cmapin').dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true, composed: true })); })`);
      assert.equal(prevented, false);
      assert.equal((await drawn(p)).zoom, start.zoom);
      await p.page.keyboard.down('Control');
      await p.page.mouse.wheel(0, -160);
      await p.page.keyboard.up('Control');
      const near = await drawn(p);
      assert.ok(near.zoom > start.zoom);
      await p.page.mouse.click(box.x + 300, box.y + 200);
      await p.page.keyboard.press('ArrowRight');
      assert.ok((await drawn(p)).center[1] > near.center[1]);
      await p.page.keyboard.press('-');
      assert.ok((await drawn(p)).zoom < near.zoom);
      await p.page.locator('#o1 #cmapfit').click();
      const back = await drawn(p);
      assert.deepEqual([back.zoom.toFixed(3), back.center.map((c: number) => c.toFixed(2))], [start.zoom.toFixed(3), start.center.map((c: number) => c.toFixed(2))]);
      // arrastar
      await p.page.mouse.move(box.x + 300, box.y + 200);
      await p.page.mouse.down();
      await p.page.mouse.move(box.x + 200, box.y + 200, { steps: 5 });
      await p.page.mouse.up();
      assert.ok((await drawn(p)).center[1] > start.center[1]);
    }));

  it('regiões: pinta pelo valor, avisa o que não reconheceu e mostra a escala', () =>
    withPage(async (p) => {
      await p.render('i1', regions());
      const d = await drawn(p);
      assert.deepEqual([d.level, d.notices], ['state', ['1 name was not recognized and is not on the map: Marte.']]);
      assert.match(await notes(p), /Marte/);
      assert.match((await p.page.locator('#o1 #clegend').innerText()).replace(/\s+/g, ' '), /^total 100 900 No value$/);
      const [sp, mg, go] = await Promise.all([colorAt(p, -22, -49), colorAt(p, -18, -44.5), colorAt(p, -17.5, -50.5)]);
      assert.equal(new Set([sp, mg, go]).size, 3);
      assert.match(await hover(p, -22, -49), /^São Paulo \(SP\)\s+total\s+900$/);
      assert.match(await hover(p, -17.5, -50.5), /^Goiás \(GO\)\s+No row for this region$/);
      assert.ok(d.size[1] >= 430, 'o mapa usa a altura toda, mesmo com aviso e legenda: ' + d.size);
      assert.equal(p.requests.includes('/out/vendor/cities.js'), false);
    }));

  it('painel: trocar para mapa, escolher o tipo de região, cores com a mesma quantidade e mostrar valores', () =>
    withPage(async (p) => {
      await p.render('i1', regions('k1', { id: 'g', type: 'bar', fields: { x: 'uf', y: ['total'] } }));
      await p.page.locator('#o1 #cedit').click();
      await p.page.locator('#o1 [data-type="mapRegions"]').click();
      assert.equal((await drawn(p)).level, 'state');
      assert.deepEqual((await saved(p)).charts[0], { id: 'g', type: 'mapRegions', fields: { region: 'uf', value: 'total' } });
      await p.page.locator('#o1 [data-option="quantiles"]').check();
      await p.page.locator('#o1 [data-option="labels"]').check();
      const d = await drawn(p);
      assert.ok(d.names.includes('900'), 'o valor aparece no mapa: ' + d.names);
      assert.match((await p.page.locator('#o1 #clegend').innerText()).replace(/\s+/g, ' '), /^total 100 300 900 No value$/);
      await p.page.locator('#o1 [data-option="level"]').selectOption('city');
      await p.page.waitForTimeout(100);
      assert.match(await p.page.locator('#o1 #cempty').innerText(), /chosen kind of region: SP, RJ, MG, Marte/);
      assert.equal(await p.page.locator('#o1 #cmap').isVisible(), false);
      assert.equal(await p.page.locator('#o1 #clegend').isVisible(), false);
      assert.deepEqual((await saved(p)).charts[0].options, { quantiles: true, labels: true, level: 'city' });
      await p.page.locator('#o1 [data-type="bar"]').click();
      await p.page.waitForFunction(`${chart}?.option`);
      assert.equal(await p.page.locator('#o1 #ccanvas').isVisible(), true);
    }));

  it('todos os 5.571 municípios de uma vez: pinta, responde ao mouse e o aviso de nomes repetidos não aparece', () =>
    withPage(async (p) => {
      const rows = Object.values(atlas.cities as Record<string, [number, string][]>).flatMap((l, i) => l.map(([id], k) => [String(id), (i + 1) * (k + 1)]));
      await p.render('i1', regions('k1', { ...RMAP, options: { quantiles: true } }, rows));
      const d = await drawn(p);
      assert.deepEqual([d.level, d.notices], ['city', []]);
      assert.match(await hover(p, -3.0, -60.0), /^Manaus - AM/);
      assert.ok((await p.page.evaluate(`(() => { const t = performance.now(); ${chart}.instance.setZoom(${chart}.instance.getZoom() + 1, { animate: false }); return performance.now() - t; })()`) as number) < 1500);
    }));

  it('fundo de ruas: desligado nas configurações, o mapa funciona, avisa e pergunta à extensão; nenhuma imagem é pedida', () =>
    withPage(async (p) => {
      await p.render('i1', points('k1', { ...PMAP, options: { streets: true } }));
      await p.recv({ type: 'prefs', key: 'k1', map: { ...PREFS, streets: false } });
      assert.equal((await drawn(p)).streets, false);
      assert.match(await notes(p), /asks for a street background, which is turned off/);
      assert.equal((await p.sent('tile')).length, 0);
      await p.page.locator('#o1 #cnotes button').click();
      assert.deepEqual((await p.sent('streets')).map((m) => [m.key, m.chart]), [['k1', 'm1']]);
      // liberado: o aviso sai e as imagens são pedidas à extensão
      await p.recv({ type: 'map', key: 'k1', chart: 'm1', ...PREFS });
      assert.equal((await drawn(p)).streets, true);
      const asked = await p.sent('tile');
      assert.ok(asked.length > 0 && asked.every((m) => m.key === 'k1' && Number.isInteger(m.z) && Number.isInteger(m.x) && Number.isInteger(m.y)));
      for (const m of asked) await p.recv({ type: 'tile', key: 'k1', id: m.id, url: PNG });
      assert.equal(await p.page.locator('#o1 #cmap img.leaflet-tile-loaded').count(), asked.length);
      assert.equal(await p.page.locator('#o1 #cmapcredit').innerText(), '© Teste');
      assert.equal(await p.page.locator('#o1 #cnotes').isVisible(), false);
      assert.equal((await p.sent('charts')).length, 0, 'o arquivo já pedia as ruas: nada muda nele');
    }));

  it('fundo de ruas: marcar a opção só vale depois que a pessoa aceita; recusar deixa tudo como estava', () =>
    withPage(async (p) => {
      await p.render('i1', points());
      await p.recv({ type: 'prefs', key: 'k1', map: { ...PREFS, streets: false } });
      await drawn(p);
      await p.page.locator('#o1 #cedit').click();
      const box = p.page.locator('#o1 [data-option="streets"]');
      await box.click();
      assert.deepEqual([(await p.sent('streets')).length, await box.isChecked(), (await p.sent('charts')).length], [1, false, 0]);
      await p.recv({ type: 'map', key: 'k1', chart: 'm1', ...PREFS });
      assert.equal(await box.isChecked(), true);
      assert.deepEqual((await saved(p)).charts[0].options, { streets: true });
      await box.click();
      assert.equal((await saved(p)).charts[0].options, undefined);
      assert.equal((await drawn(p)).streets, false);
    }));

  it('fundo de ruas: se as imagens não vêm, o motivo aparece uma vez e os pontos continuam', () =>
    withPage(async (p) => {
      await p.render('i1', points('k1', { ...PMAP, options: { streets: true } }));
      await p.recv({ type: 'prefs', key: 'k1', map: PREFS });
      await drawn(p);
      for (const m of await p.sent('tile')) await p.recv({ type: 'tile', key: 'k1', id: m.id, error: 'mapas.test: HTTP 403' });
      assert.equal((await notes(p)).match(/HTTP 403/g)?.length, 1);
      assert.match(await hover(p, -22.97, -43.18), /^Copa/);
    }));

  it('coordenadas trocadas no Brasil: avisa, mesmo sendo números válidos', () =>
    withPage(async (p) => {
      await p.render('i1', points('k1', { ...PMAP, fields: { lat: 'lon', lon: 'lat' } }));
      assert.match((await drawn(p)).notices[0], /look swapped/);
    }));

  it('o trecho escolhido fica: ao trocar de tema, voltar da tabela e redesenhar a saída; o tamanho acompanha a janela', () =>
    withPage(async (p) => {
      await p.render('i1', regions());
      await drawn(p);
      await p.page.locator('#o1 #cmapplus').click();
      await p.page.locator('#o1 #cmapplus').click();
      const near = await drawn(p);
      const [lat, lon] = near.center as [number, number];
      const before = await colorAt(p, lat, lon);
      await p.page.evaluate(`(() => { document.documentElement.style.setProperty('--vscode-editor-background', '#ffffff'); document.documentElement.style.setProperty('--vscode-foreground', '#333333'); })()`);
      await p.page.waitForTimeout(150);
      assert.equal((await drawn(p)).zoom, near.zoom);
      assert.notEqual(await colorAt(p, lat, lon), before, 'as cores são as do tema novo');
      await p.page.locator('#o1 [data-view="table"]').click();
      assert.equal(await p.page.locator('#o1 .cell').first().isVisible(), true);
      await p.page.locator('#o1 [data-view="r1"]').click();
      assert.equal((await drawn(p)).zoom, near.zoom);
      await p.page.evaluate(`window.__r.disposeOutputItem('i1')`);
      await p.render('i1', regions());
      assert.equal((await drawn(p)).zoom, near.zoom);
      await p.page.setViewportSize({ width: 520, height: 900 });
      await p.page.waitForTimeout(150);
      const d = await drawn(p);
      assert.ok(d.size[0] <= 520 && d.size[0] > 400, String(d.size));
    }));

  it('sem os contornos (arquivo que não veio), diz o que houve em vez de ficar em branco', async () => {
    const p = await openRenderer(browser, { '/out/notebookRenderer.js': files['/out/notebookRenderer.js']!, '/out/vendor/leaflet.js': files['/out/vendor/leaflet.js']! });
    await p.render('i1', points());
    await p.page.locator('#o1 #cempty').waitFor({ state: 'visible' });
    assert.match(await p.page.locator('#o1 #cempty').innerText(), /The map could not be loaded/);
    await p.close();
  });
});
