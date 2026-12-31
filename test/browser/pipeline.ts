// A vista "Pipeline" (pipelineHtml + media/pipeline*.js/css) num navegador de verdade: desenha o grafo que a extensão manda, clique vai
// até a célula, duplo clique e os botões executam, texto perigoso não vira HTML. DBASER_PIPELINE_OUT=<pasta> grava um PNG para olhar.
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { available, launch, type S } from './harness';

const avail = available();
if (!avail.ok) console.log(`  ↷ testes do grafo do pipeline no navegador pulados: ${avail.why}`);
const skip = avail.ok ? false : 'sem navegador/driver';

const here = resolve(import.meta.dirname);
const media = resolve(here, '../../media');
const THEME = readFileSync(join(here, 'theme.css'), 'utf8');

const GRAPH: S = {
  type: 'graph',
  notebook: { uri: 'file:///x/relatorio.dbnb', title: 'relatorio.dbnb' },
  nodes: [
    { id: 'c1', index: 1, name: 'clientes', engine: 'remote', where: 'PG prod', state: 'ok', stale: false, stored: true, rows: 1532, outputs: [] },
    { id: 'c2', index: 2, name: 'pedidos', engine: 'remote', where: 'MySQL vendas', state: 'ok', stale: false, stored: true, rows: 48211, outputs: [] },
    { id: 'c3', index: 3, name: 'por_cliente', engine: 'local', where: 'Local', state: 'ok', stale: true, stored: true, rows: 1532, outputs: ['saida/por_cliente.parquet'] },
    { id: 'c4', index: 4, name: 'prep', engine: 'python', where: 'Python', state: 'ok', stale: false, stored: false, outputs: [] },
    { id: 'c5', index: 5, name: 'enriquecido', engine: 'python', where: 'Python', state: 'running', stale: false, stored: false, outputs: [] },
    { id: 'c6', index: 6, name: 'grava', engine: 'write', where: 'PG prod', state: 'queued', stale: false, stored: false, outputs: ['public.resumo'] },
    { id: 'c7', index: 7, name: '<img src=x onerror=alert(1)>', engine: 'remote', where: 'Databricks', state: 'error', stale: false, stored: false, outputs: [] },
  ],
  edges: [
    { from: 'c1', to: 'c3', via: 'node' },
    { from: 'c2', to: 'c3', via: 'node' },
    { from: 'c3', to: 'c5', via: 'node' },
    { from: 'c4', to: 'c5', via: 'variable' },
    { from: 'c5', to: 'c6', via: 'node' },
  ],
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let browser: any;
let index = '';
before(async () => {
  if (!avail.ok) return;
  process.env.DBASER_TEST_HOOKS = '1';
  const { pipelineHtml } = await import('../../src/extension/pipelineHtml');
  const html = pipelineHtml({ cspSource: 'file:' }, (f: string) => pathToFileURL(join(media, f)).href);
  const dir = mkdtempSync(join(tmpdir(), 'dbaser-pipeline-'));
  index = join(dir, 'index.html');
  writeFileSync(index, html);
  browser = await launch(avail.exe);
});
after(async () => {
  await browser?.close();
});

describe('grafo do pipeline no navegador', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let page: any;
  const errors: string[] = [];
  const sent = async (type?: string): Promise<S[]> => ((await page.evaluate('window.__sent')) as S[]).filter((m) => !type || m.type === type);
  before(async () => {
    if (!avail.ok) return;
    const ctx = await browser.newContext({ bypassCSP: true, viewport: { width: 1500, height: 330 } });
    page = await ctx.newPage();
    page.on('pageerror', (e: Error) => errors.push(String(e)));
    page.on('dialog', (d: { dismiss(): Promise<void> }) => {
      errors.push('dialog: o texto virou HTML');
      void d.dismiss();
    });
    await page.addInitScript({ content: 'window.__sent = []; window.acquireVsCodeApi = () => ({ postMessage: (m) => window.__sent.push(m), getState() {}, setState() {} });' });
    await page.addInitScript({ content: `document.addEventListener('DOMContentLoaded',()=>{const s=document.createElement('style');s.textContent=${JSON.stringify(THEME)};document.head.appendChild(s)})` });
    await page.goto(pathToFileURL(index).href);
  });

  it('sem notebook: mostra como começar; pronta, pede o grafo', { skip }, async () => {
    assert.equal((await sent('ready')).length, 1);
    await page.evaluate(`window.postMessage(${JSON.stringify({ type: 'graph', notebook: null, nodes: [], edges: [] })}, '*')`);
    assert.match(await page.locator('#empty').innerText(), /Open a DBaser notebook/);
  });

  it('desenha nós e arestas (tracejada para variável), estado, linhas, desatualizado e saída; texto não vira HTML', { skip }, async () => {
    await page.evaluate(`window.postMessage(${JSON.stringify(GRAPH)}, '*')`);
    await page.waitForFunction('document.querySelectorAll("#nodes .node").length === 7');
    assert.equal(await page.locator('#edges .edge').count(), 5);
    assert.equal(await page.locator('#edges .edge.via-variable').count(), 1);
    assert.equal(await page.locator('#empty').isHidden(), true);
    assert.match(await page.locator('.node[data-id="c2"] .status').textContent(), /48,211 rows/);
    assert.match(await page.locator('.node[data-id="c3"] .status').textContent(), /outdated/);
    assert.equal(await page.locator('.node[data-id="c3"] .output').textContent(), '→ por_cliente.parquet');
    assert.equal(await page.locator('.node[data-id="c6"] .output').textContent(), '→ public.resumo');
    assert.equal(await page.locator('.node.state-running').count(), 1);
    assert.equal(await page.locator('#nodes img').count(), 0, 'nome de nó com HTML é texto');
    assert.match(await page.locator('#info').innerText(), /7 nodes · 1 outdated · 1 with error/);
    // quem usa fica à direita de quem é usado
    const x = async (id: string) => (await page.locator(`.node[data-id="${id}"]`).boundingBox()).x;
    assert.ok((await x('c1')) < (await x('c3')) && (await x('c3')) < (await x('c5')) && (await x('c5')) < (await x('c6')));
    if (process.env.DBASER_PIPELINE_OUT) {
      const file = join(mkdtempSync(join(tmpdir(), 'dbaser-shot-')), 'pipeline.png');
      await page.screenshot({ path: file });
      copyFileSync(file, join(process.env.DBASER_PIPELINE_OUT, 'pipeline.png'));
    }
  });

  it('clique seleciona e vai até a célula; duplo clique e os botões executam (célula, antes, depois, tudo)', { skip }, async () => {
    assert.equal(await page.locator('#run').isDisabled(), true);
    await page.locator('.node[data-id="c3"]').click();
    assert.deepEqual((await sent('reveal')).at(-1), { type: 'reveal', id: 'c3' });
    assert.equal(await page.locator('.node.selected').getAttribute('data-id'), 'c3');
    assert.equal(await page.locator('#edges .edge.selected').count(), 3, 'as arestas do nó escolhido acendem');
    await page.locator('#up').click();
    await page.locator('#down').click();
    await page.locator('#run').click();
    await page.locator('.node[data-id="c6"]').dblclick();
    await page.locator('#all').click();
    assert.deepEqual(
      (await sent('run')).map((m) => [m.id, m.scope]),
      [['c3', 'upstream'], ['c3', 'downstream'], ['c3', 'cell'], ['c6', 'cell']],
    );
    assert.equal((await sent('runAll')).length, 1);
    await page.keyboard.press('Shift+Enter');
    assert.deepEqual((await sent('run')).at(-1), { type: 'run', id: 'c6', scope: 'upstream' });
  });

  it('atualização do grafo (célula terminou) mantém seleção e o zoom de quem está olhando; arrastar move a vista', { skip }, async () => {
    const before = await page.locator('#viewport').getAttribute('transform');
    const box = await page.locator('#canvas').boundingBox();
    await page.mouse.move(box.x + 30, box.y + box.height - 20);
    await page.mouse.down();
    await page.mouse.move(box.x + 130, box.y + box.height - 10, { steps: 4 });
    await page.mouse.up();
    const panned = await page.locator('#viewport').getAttribute('transform');
    assert.notEqual(panned, before);
    const next = { ...GRAPH, nodes: GRAPH.nodes.map((n: S) => (n.id === 'c5' ? { ...n, state: 'ok', rows: 1532 } : n)) };
    await page.evaluate(`window.postMessage(${JSON.stringify(next)}, '*')`);
    await page.waitForFunction('document.querySelectorAll(".node.state-running").length === 0');
    assert.equal(await page.locator('#viewport').getAttribute('transform'), panned);
    assert.equal(await page.locator('.node.selected').getAttribute('data-id'), 'c6');
    assert.deepEqual(errors, []);
  });

  it('caixa "Standalone nodes": esconde os nós sem ligação, avisa quantos e guarda a escolha; "Run all" continua rodando tudo', { skip }, async () => {
    const ids = () => page.locator('#nodes .node').evaluateAll((els: S[]) => els.map((e) => e.dataset.id));
    assert.equal(await page.locator('#alone').isChecked(), true, 'por padrão aparecem todos');
    await page.locator('.node[data-id="c7"]').click();
    await page.locator('.check').click();
    assert.deepEqual(await ids(), ['c1', 'c2', 'c3', 'c4', 'c5', 'c6']);
    assert.equal(await page.locator('#edges .edge').count(), 5);
    assert.equal(await page.locator('#run').isDisabled(), true, 'o nó escolhido foi escondido: não há o que executar');
    assert.match(await page.locator('#info').innerText(), /^7 nodes · 1 outdated · 1 with error · 1 node hidden$/);
    assert.deepEqual((await sent('pref')).at(-1), { type: 'pref', key: 'showStandalone', value: false });
    // um grafo novo (uma célula rodou) respeita o que a extensão guardou
    await page.evaluate(`window.postMessage(${JSON.stringify({ ...GRAPH, showStandalone: false })}, '*')`);
    await page.waitForFunction('document.querySelectorAll(".node.state-running").length === 1');
    assert.equal((await ids()).length, 6);
    // só nós avulsos: diz por que o grafo está vazio
    await page.evaluate(`window.postMessage(${JSON.stringify({ ...GRAPH, edges: [], showStandalone: false })}, '*')`);
    await page.waitForFunction('document.querySelectorAll("#nodes .node").length === 0');
    assert.match(await page.locator('#empty').innerText(), /standalone nodes are hidden/);
    await page.locator('.check').click();
    assert.equal((await ids()).length, 7);
    assert.equal(await page.locator('#empty').isHidden(), true);
    assert.deepEqual((await sent('pref')).at(-1), { type: 'pref', key: 'showStandalone', value: true });
    assert.deepEqual(errors, []);
  });
});
