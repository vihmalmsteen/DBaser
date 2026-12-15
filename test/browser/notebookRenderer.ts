// O renderizador das saídas de notebook (renderer/index.mjs) no navegador de verdade: o bundle sai do esbuild (o mesmo de
// out/notebookRenderer.js) e roda com um `ctx` de mentira no lugar do VS Code (postMessage/onDidReceiveMessage). A "extensão" é o
// teste: responde às mensagens da grade (com a `key` da saída) e confere o que sai. A grade em si (editar, ordenar, redimensionar...)
// tem os testes dela; aqui é o que é do renderizador: ShadowRoot, a conversa por saída, a altura, os menus e o descarte.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { available, launch, type S } from './harness';

const avail = available();
if (!avail.ok) console.log(`  ↷ testes do renderizador de notebook no navegador pulados: ${avail.why}`);
const skip = avail.ok ? false : 'sem navegador/driver';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const require = createRequire(import.meta.url);
const THEME = readFileSync(join(here, 'theme.css'), 'utf8');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let browser: any;
let code = '';
before(async () => {
  if (!avail.ok) return;
  const esbuild = require('esbuild');
  const built = await esbuild.build({
    entryPoints: [join(root, 'renderer', 'index.mjs')], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', loader: { '.css': 'text' }, write: false, logLevel: 'silent',
  });
  code = built.outputFiles[0].text;
  browser = await launch(avail.exe);
});
after(async () => {
  await browser?.close();
});

const COLS = [{ name: 'id', type: 'int4' }, { name: 'name', type: 'text' }];
const EDIT = {
  table: { path: ['public', 'users'], label: 'public.users' },
  primaryKey: ['id'],
  columns: [
    { name: 'id', column: 'id', type: 'integer', family: 'int', nullable: false, pk: true, auto: true, editable: false },
    { name: 'name', column: 'name', type: 'text', family: 'text', nullable: false, pk: false, auto: false, editable: true },
  ],
  canInsert: true,
  canDelete: true,
};
/** O JSON de uma saída como a extensão manda (`NotebookOutputs.create`). */
const output = (key: string, n = 5, over: S = {}, i18n: S = { locale: 'en', catalog: {} }): S => ({
  key,
  i18n,
  message: {
    type: 'result',
    title: 'PostgreSQL · localhost',
    result: { columns: COLS, rows: Array.from({ length: n }, (_, i) => [i + 1, `nome ${i + 1}`]), rowCount: n, durationMs: 3, truncated: false },
    limit: { rows: 200, all: false },
    edit: EDIT,
    ...over,
  },
});

interface Page {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  page: any;
  errors: string[];
  render(id: string, data: S, elId?: string): Promise<void>;
  /** A extensão manda uma mensagem ao renderizador. */
  recv(msg: S): Promise<void>;
  sent(type?: string): Promise<S[]>;
  close(): Promise<void>;
}

async function open(size = { width: 1000, height: 900 }): Promise<Page> {
  const ctx = await browser.newContext({ bypassCSP: true, viewport: size });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e: Error) => errors.push(String(e)));
  page.on('console', (m: { type(): string; text(): string }) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  // strings, não funções: o tsx injeta `__name` nas funções, e ele não existe na página
  await page.setContent(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><style>${THEME} body { margin: 0; background: var(--vscode-editor-background); color: var(--vscode-foreground); font-family: var(--vscode-font-family); }</style></head>
<body><div id="o1"></div><div id="o2"></div></body></html>`);
  await page.evaluate(`(async () => {
    const url = URL.createObjectURL(new Blob([${JSON.stringify(code)}], { type: 'text/javascript' }));
    const m = await import(url);
    window.__sent = [];
    window.__cbs = [];
    const r = m.activate({
      postMessage: (x) => window.__sent.push(JSON.parse(JSON.stringify(x))),
      onDidReceiveMessage: (cb) => window.__cbs.push(cb),
    });
    window.__r = r;
    window.__render = (id, data, elId) => r.renderOutputItem({ id, json: () => JSON.parse(JSON.stringify(data)) }, document.getElementById(elId), undefined);
    window.__recv = (msg) => { window.__cbs.forEach((cb) => cb(JSON.parse(JSON.stringify(msg)))); return new Promise((res) => setTimeout(res, 30)); };
  })()`);
  return {
    page,
    errors,
    render: (id, data, elId = 'o1') => page.evaluate(`window.__render(${JSON.stringify(id)}, ${JSON.stringify(data)}, ${JSON.stringify(elId)})`),
    recv: (msg) => page.evaluate(`window.__recv(${JSON.stringify(msg)})`),
    sent: async (type) => ((await page.evaluate('window.__sent')) as S[]).filter((m) => !type || m.type === type),
    close: () => ctx.close(),
  };
}

async function withPage(fn: (p: Page) => Promise<void>): Promise<void> {
  const p = await open();
  try {
    await fn(p);
    assert.deepEqual(p.errors, [], 'a página não pode ter erros de JavaScript');
  } finally {
    await p.close();
  }
}

const cell = (p: Page, el: string, r: number, c: number) => p.page.locator(`#${el} .cell[data-r="${r}"][data-c="${c}"]`);
const heightOf = (p: Page, el: string) => p.page.evaluate(`document.getElementById('${el}').firstElementChild.getBoundingClientRect().height`) as Promise<number>;

describe('renderizador das saídas de notebook', { skip }, () => {
  it('a saída vira a grade num ShadowRoot, com a altura que cabe o resultado, e avisa que está pronta com a key', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', 5));
      await p.page.waitForSelector('#o1 .cell[data-r="4"]');
      assert.equal(await p.page.evaluate("!!document.getElementById('o1').firstElementChild.shadowRoot"), true, 'o CSS da grade fica num ShadowRoot');
      assert.equal(await p.page.evaluate("document.getElementById('o1').querySelector('.cell') === null && document.getElementById('o1').firstElementChild.shadowRoot.querySelector('.cell') !== null"), true, 'as células ficam só dentro do ShadowRoot');
      const h = await heightOf(p, 'o1');
      assert.ok(h >= 150 && h <= 480, `altura entre o mínimo e o teto: ${h}`);
      assert.equal(await p.page.locator('#o1 #stats').innerText(), '5 rows · 3 ms');
      assert.deepEqual((await p.sent('ready')).map((m) => m.key), ['k1']);
      assert.equal(await cell(p, 'o1', 1, 1).innerText(), 'nome 2');
    }));

  it('o que a grade manda sai com a key da saída (copiar, ordenar, exportar...)', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1'));
      await p.render('i2', output('k2', 3), 'o2');
      await p.page.waitForSelector('#o2 .cell[data-r="2"]');
      await p.page.locator('#o2 #copy').click();
      const copies = await p.sent('copy');
      assert.equal(copies.length, 1);
      assert.equal(copies[0]!.key, 'k2');
      assert.match(String(copies[0]!.text), /^id\tname\n1\tnome 1/);
      await p.page.locator('#o1 #export').click();
      assert.equal((await p.sent('export')).at(-1)!.key, 'k1');
    }));

  it('editar e salvar: o commit leva as mudanças e a key; a resposta da extensão (só para aquela key) troca os dados e mostra o aviso', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1'));
      await p.render('i2', output('k2', 3), 'o2');
      await p.page.waitForSelector('#o1 .cell[data-r="4"]');
      await cell(p, 'o1', 1, 1).dblclick();
      await p.page.keyboard.press('Control+A');
      await p.page.keyboard.type('mudou');
      await p.page.keyboard.press('Enter');
      assert.equal(await p.page.locator('#o1 #save').innerText(), 'Save (1)');
      await p.page.locator('#o1 #save').click();
      const commits = await p.sent('commit');
      assert.equal(commits.length, 1);
      assert.equal(commits[0]!.key, 'k1');
      assert.deepEqual(commits[0]!.changes, { updates: [{ key: { id: 2 }, set: { name: 'mudou' } }], inserts: [], deletes: [] });
      // a extensão grava, repete a consulta e manda o resultado novo; a outra saída não mexe
      const next = output('k1', 5).message as S;
      next.result.rows[1][1] = 'mudou';
      await p.recv({ ...next, key: 'k1', keepScroll: true, notice: '1 change saved.', noticeLevel: 'info' });
      assert.equal(await cell(p, 'o1', 1, 1).innerText(), 'mudou');
      assert.equal(await p.page.locator('#o1 #note').innerText(), '1 change saved.');
      assert.equal(await p.page.locator('#o1 #save').innerText(), 'Save');
      assert.equal(await cell(p, 'o2', 1, 1).innerText(), 'nome 2', 'a outra saída continua como estava');
    }));

  it('mensagem com a key de outra saída (ou sem key) não chega a esta grade', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1'));
      await p.page.waitForSelector('#o1 .cell[data-r="4"]');
      const other = output('zzz', 2).message as S;
      await p.recv({ ...other, key: 'zzz' });
      await p.recv({ ...other });
      assert.equal(await p.page.locator('#o1 #stats').innerText(), '5 rows · 3 ms');
    }));

  it('o VS Code redesenha a saída com os dados antigos: vale o resultado mais recente que a extensão mandou', () =>
    withPage(async (p) => {
      const first = output('k1', 5);
      await p.render('i1', first);
      await p.page.waitForSelector('#o1 .cell[data-r="4"]');
      const next = output('k1', 2).message as S;
      await p.recv({ ...next, key: 'k1' });
      assert.equal(await p.page.locator('#o1 #stats').innerText(), '2 rows · 3 ms');
      await p.render('i1', first); // o iframe pede de novo a saída original
      await p.page.waitForSelector('#o1 .cell[data-r="1"]');
      assert.equal(await p.page.locator('#o1 #stats').innerText(), '2 rows · 3 ms');
      assert.equal(await p.page.locator('#o1 .cell[data-r="2"]').count(), 0);
    }));

  it('a alça de baixo muda a altura da saída (e ela lembra ao ser desenhada de novo)', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', 30));
      await p.page.waitForSelector('#o1 .cell[data-r="5"]');
      const before = await heightOf(p, 'o1');
      assert.ok(before <= 480, `o teto vale para o tamanho inicial: ${before}`);
      const grip = (await p.page.evaluate(`(() => { const r = document.getElementById('o1').lastElementChild.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`)) as { x: number; y: number };
      await p.page.mouse.move(grip.x, grip.y);
      await p.page.mouse.down();
      await p.page.mouse.move(grip.x, grip.y + 120, { steps: 5 });
      await p.page.mouse.up();
      const after = await heightOf(p, 'o1');
      assert.ok(after > before + 100, `a altura cresceu com a alça: ${before} → ${after}`);
      await p.render('i1', output('k1', 30));
      await p.page.waitForSelector('#o1 .cell[data-r="5"]');
      assert.equal(Math.round(await heightOf(p, 'o1')), Math.round(after), 'a altura escolhida vale ao redesenhar');
    }));

  it('o menu de contexto numa saída baixa cabe inteiro: a saída cresce enquanto o menu está aberto e volta ao fechar', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1', 2)); // 2 linhas: a saída é baixa
      await p.page.waitForSelector('#o1 .cell[data-r="1"]');
      const small = await heightOf(p, 'o1');
      const b = (await cell(p, 'o1', 0, 1).boundingBox())!;
      await p.page.mouse.click(b.x + 20, b.y + 10, { button: 'right' });
      await p.page.waitForSelector('#o1 #menu:not([hidden])');
      const grown = await heightOf(p, 'o1');
      const host = (await p.page.evaluate(`(() => { const r = document.getElementById('o1').firstElementChild.getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; })()`)) as { top: number; bottom: number };
      const menu = (await p.page.locator('#o1 #menu').boundingBox())!;
      assert.ok(menu.y + menu.height <= host.bottom + 1, `o menu cabe na saída: ${menu.y + menu.height} × ${host.bottom}`);
      assert.ok(grown >= small, `a saída não encolheu para abrir o menu: ${small} → ${grown}`);
      await p.page.keyboard.press('Escape');
      await p.page.mouse.click(5, 880);
      assert.equal(Math.round(await heightOf(p, 'o1')), Math.round(small), 'fechado o menu, a altura volta');
    }));

  it('a lista de valores permitidos (ENUM/CHECK) numa saída baixa cabe inteira: a saída cresce enquanto ela está aberta e volta ao escolher', () =>
    withPage(async (p) => {
      const values = ['novo', 'pago', 'enviado', 'cancelado', 'devolvido', 'perdido'];
      const edit = { ...EDIT, columns: EDIT.columns.map((c) => (c.name === 'name' ? { ...c, values } : c)) };
      await p.render('i1', output('k1', 1, { edit, result: { columns: COLS, rows: [[1, 'novo']], rowCount: 1, durationMs: 3, truncated: false } }));
      await p.page.waitForSelector('#o1 .cell[data-r="0"]');
      const small = await heightOf(p, 'o1');
      const b = (await cell(p, 'o1', 0, 1).boundingBox())!;
      await p.page.mouse.dblclick(b.x + 20, b.y + b.height / 2);
      await p.page.waitForSelector('#o1 .pick');
      await p.page.waitForTimeout(80); // o dono aumenta a saída e a grade recoloca a lista
      const grown = await heightOf(p, 'o1');
      const host = (await p.page.evaluate(`(() => { const r = document.getElementById('o1').firstElementChild.getBoundingClientRect(); return { bottom: r.bottom }; })()`)) as { bottom: number };
      const list = (await p.page.locator('#o1 .pick').boundingBox())!;
      assert.ok(grown > small, `a saída cresceu: ${small} → ${grown}`);
      assert.ok(list.y + list.height <= host.bottom + 1, `a lista cabe na saída: ${list.y + list.height} × ${host.bottom}`);
      assert.equal(await p.page.locator('#o1 .pick .opt').count(), values.length, 'NOT NULL: sem a opção NULL');
      const opt = (await p.page.locator('#o1 .pick .opt', { hasText: /^cancelado$/ }).boundingBox())!;
      await p.page.mouse.click(opt.x + 10, opt.y + opt.height / 2);
      assert.equal(await p.page.locator('#o1 .pick').count(), 0);
      assert.equal(await cell(p, 'o1', 0, 1).textContent(), 'cancelado');
      assert.equal(Math.round(await heightOf(p, 'o1')), Math.round(small), 'escolhido o valor, a altura volta');
    }));

  it('descartar a saída solta a grade: mensagens que chegam depois não fazem nada e os listeners saem', () =>
    withPage(async (p) => {
      await p.render('i1', output('k1'));
      await p.page.waitForSelector('#o1 .cell[data-r="4"]');
      const before = (await p.sent()).length;
      await p.page.evaluate("window.__r.disposeOutputItem('i1')");
      assert.equal(await p.page.locator('#o1 .cell').count(), 0, 'a grade saiu da página');
      await p.recv({ ...(output('k1', 1).message as S), key: 'k1' }); // chega depois de descartada: ninguém escuta
      assert.equal((await p.sent()).length, before, 'nada foi mandado depois de descartada');
      // outra saída, com outra key, segue funcionando
      await p.render('i2', output('k2', 3), 'o2');
      await p.page.waitForSelector('#o2 .cell[data-r="2"]');
      assert.equal(await p.page.locator('#o2 #stats').innerText(), '3 rows · 3 ms');
    }));

  it('consulta em execução: a saída é o placeholder (barra, tempo, comando, Cancelar), baixa, e o Cancelar manda `cancel` com a key', () =>
    withPage(async (p) => {
      await p.render('i1', { key: 'run1', i18n: { locale: 'en', catalog: {} }, message: { type: 'running', title: 'pg', startedAt: Date.now() - 4000, sql: 'select pg_sleep(30)' } });
      await p.page.waitForSelector('#o1 #run:not([hidden])');
      assert.equal(await p.page.locator('#o1 #runtext').innerText(), 'Running…');
      assert.equal(await p.page.locator('#o1 #runsql').innerText(), 'select pg_sleep(30)');
      assert.match(await p.page.locator('#o1 #runtime').innerText(), /^[4-9]\.\d s$/);
      assert.equal(await p.page.locator('#o1 #toolbar').isVisible(), false, 'sem a barra de ferramentas vazia');
      const h = await heightOf(p, 'o1');
      assert.ok(h < 150, `o placeholder é baixo: ${h}`);
      await p.page.locator('#o1 #runcancel').click();
      const cancels = await p.sent('cancel');
      assert.equal(cancels.length, 1);
      assert.equal(cancels[0]!.key, 'run1');
      // o resultado de verdade chega como outra saída (outra key) no mesmo elemento e o placeholder some
      await p.render('i2', output('k2', 3));
      await p.page.waitForSelector('#o1 .cell[data-r="2"]');
      assert.equal(await p.page.locator('#o1 #run:not([hidden])').count(), 0);
    }));

  it('comando que não devolve tabela: mensagem de sucesso e o comando embaixo, numa saída que cabe o conteúdo', () =>
    withPage(async (p) => {
      const msg = {
        type: 'result', title: 'pg', sql: 'delete from users\nwhere id > 100',
        result: { columns: [], rows: [], rowCount: 0, truncated: false, durationMs: 4, message: '3 rows affected.' },
      };
      await p.render('i1', { key: 'dml1', i18n: { locale: 'en', catalog: {} }, message: msg });
      await p.page.waitForSelector('#o1 #cmd:not([hidden])');
      assert.equal(await p.page.locator('#o1 #note').innerText(), '3 rows affected.');
      assert.equal(await p.page.locator('#o1 #cmdtext').innerText(), 'delete from users\nwhere id > 100');
      const h = await heightOf(p, 'o1');
      assert.ok(h >= 90 && h < 260, `a saída cabe a mensagem e o comando: ${h}`);
      // o comando todo está à vista (sem rolagem interna do bloco, que tem 2 linhas)
      const clipped = await p.page.evaluate("(() => { const el = document.getElementById('o1').firstElementChild.shadowRoot.querySelector('#cmdtext'); return el.scrollHeight > el.clientHeight + 1; })()");
      assert.equal(clipped, false);
    }));

  it('o idioma vem junto da saída: o catálogo traduz os textos da grade e da alça', () =>
    withPage(async (p) => {
      const web = JSON.parse(readFileSync(join(root, 'l10n', 'webview.pt-br.json'), 'utf8')) as Record<string, string>;
      await p.render('i1', output('k1', 5, { limit: { rows: 200, all: false } }, { locale: 'pt-br', catalog: web }));
      await p.page.waitForSelector('#o1 .cell[data-r="4"]');
      assert.equal(await p.page.locator('#o1 #limit').innerText(), 'Limite: 200 ▾');
      assert.equal(await p.page.locator('#o1 #stats').innerText(), '5 linhas · 3 ms');
      assert.equal(await p.page.evaluate("document.getElementById('o1').lastElementChild.title"), 'Arraste para mudar a altura');
    }));
});
