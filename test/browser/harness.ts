// Abre o grid de verdade (o HTML de gridHtml + media/*.js/css) num navegador Chromium (Edge/Chrome) e dirige com mouse e
// teclado REAIS. Os testes de integração do VS Code só conseguem mandar eventos sintéticos (um `dblclick` sintético passa
// mesmo quando o duplo clique de verdade não funciona), então o que depende do comportamento do navegador é testado aqui.
//
// Precisa do pacote `playwright-core` (só o driver; usa o navegador que já está instalado). Sem ele, ou sem navegador, os
// testes avisam e saem com sucesso: `npm i -D playwright-core` para ligá-los. DBASER_BROWSER=<caminho> escolhe o executável.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { LiveDashboard } from '../../src/core/dashboardExport';

export type S = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Page = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type Browser = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const here = resolve(import.meta.dirname);
const media = resolve(here, '../../media');

const CANDIDATES = [
  process.env.DBASER_BROWSER,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];

/** O navegador e o driver estão disponíveis? Se não, diz por quê (e o teste é pulado). */
export function available(): { ok: true; exe: string } | { ok: false; why: string } {
  try {
    createRequire(import.meta.url)('playwright-core');
  } catch {
    return { ok: false, why: 'pacote playwright-core não instalado (npm i -D playwright-core)' };
  }
  const exe = CANDIDATES.find((p) => p && existsSync(p));
  return exe ? { ok: true, exe } : { ok: false, why: 'nenhum Edge/Chrome encontrado (defina DBASER_BROWSER)' };
}

export async function launch(exe: string): Promise<Browser> {
  const { chromium } = createRequire(import.meta.url)('playwright-core');
  return chromium.launch({ executablePath: exe, headless: true });
}

/** Tema escuro parecido com o do VS Code (as variáveis que o CSS do grid usa). */
const THEME = readFileSync(join(here, 'theme.css'), 'utf8');

async function gridIndex(): Promise<string> {
  process.env.DBASER_TEST_HOOKS = '1';
  const { gridHtml } = await import('../../src/extension/gridHtml');
  return gridHtml({ cspSource: 'file:' } as never, {} as never, (f: string) => pathToFileURL(join(media, f)).href as never);
}

function writeIndex(html: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'dbaser-grid-'));
  const file = join(dir, 'index.html');
  writeFileSync(file, html);
  return file;
}

export interface Grid {
  page: Page;
  errors: string[];
  send(msg: unknown): Promise<void>;
  /** Mensagens que a webview mandou à "extensão" (copy, export, load, commit...). */
  sent(type?: string): Promise<S[]>;
  /** Pede um retrato do estado da webview (ganchos de teste) e espera ele chegar. */
  state(op?: S): Promise<S>;
  box(r: number, c: number): Promise<{ x: number; y: number; width: number; height: number }>;
  close(): Promise<void>;
}

export async function openGrid(browser: Browser, size = { width: 1100, height: 560 }): Promise<Grid> {
  return openPage(browser, await gridIndex(), size);
}

async function openPage(browser: Browser, html: string, size: { width: number; height: number }): Promise<Grid> {
  const index = writeIndex(html);
  const ctx = await browser.newContext({ bypassCSP: true, viewport: size });
  const page: Page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e: Error) => errors.push(String(e)));
  page.on('console', (m: { type(): string; text(): string }) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  // Scripts do navegador vão como TEXTO: o tsx injeta helpers (__name) em funções, e eles não existem na página.
  await page.addInitScript({ content: 'window.__sent = []; window.acquireVsCodeApi = () => ({ postMessage: (m) => window.__sent.push(m), getState() {}, setState() {} });' });
  await page.addInitScript({ content: `document.addEventListener('DOMContentLoaded',()=>{const s=document.createElement('style');s.textContent=${JSON.stringify(THEME)};document.head.appendChild(s)})` });
  await page.goto(pathToFileURL(index).href);
  const sent = async (type?: string) => ((await page.evaluate('window.__sent')) as S[]).filter((m) => !type || m.type === type);
  const grid: Grid = {
    page,
    errors,
    send: async (msg) => { await page.evaluate(`window.postMessage(${JSON.stringify(msg)}, '*')`); },
    sent,
    async state(op = { op: 'noop' }) {
      const before = (await sent('test:state')).length;
      await page.evaluate(`window.postMessage(${JSON.stringify({ type: '__test', ...op })}, '*')`);
      for (let i = 0; i < 100; i++) {
        const all = await sent('test:state');
        if (all.length > before) return all[all.length - 1]!;
        await page.waitForTimeout(20);
      }
      throw new Error('a webview não respondeu ao gancho de teste ' + String(op.op));
    },
    async box(r, c) {
      // a grade se redesenha (rAF) depois de abrir/fechar a busca ou o painel: tenta de novo se o nó foi trocado agora
      for (let i = 0; i < 20; i++) {
        const b = await page.locator(`.cell[data-r="${r}"][data-c="${c}"]`).boundingBox({ timeout: 500 }).catch(() => null);
        if (b) return b;
        await page.waitForTimeout(30);
      }
      throw new Error(`célula ${r},${c} não está na tela`);
    },
    close: () => ctx.close(),
  };
  return grid;
}

// ---- diagrama ER ------------------------------------------------------------------------------------------------------------------

/** A página do diagrama ER (HTML de erdHtml + media/erd.js|css). O teste faz o papel da extensão: manda `persist`, `model`, `details`. */
export async function openErd(browser: Browser, size = { width: 1100, height: 700 }): Promise<Pick<Grid, 'page' | 'errors' | 'send' | 'sent' | 'state' | 'close'>> {
  process.env.DBASER_TEST_HOOKS = '1';
  const { erdHtml } = await import('../../src/extension/erdHtml');
  return openPage(browser, erdHtml({ cspSource: 'file:' } as never, (f: string) => pathToFileURL(join(media, f)).href as never), size);
}

// ---- grades montadas à mão (DBaserGrid.mount): várias por página, dentro de ShadowRoot, container de altura fixa ----------------

export interface MountOpts {
  /** Dentro de um ShadowRoot (o CSS entra por um <link> dentro dele, como faria o renderizador de notebook). */
  shadow?: boolean;
  /** Altura do container em px (padrão 260). */
  height?: number;
  features?: S;
  /** O `onMenu` aumenta o container para a altura que o menu pede (como faria o renderizador). */
  grow?: boolean;
}

export interface MountPage {
  page: Page;
  errors: string[];
  /** Monta uma grade chamada `name` num container novo no fim da página. */
  mount(name: string, opts?: MountOpts): Promise<void>;
  send(name: string, msg: unknown): Promise<void>;
  sent(name: string, type?: string): Promise<S[]>;
  state(name: string, op?: S): Promise<S>;
  /** Chamadas do `onMenu`: [aberto, altura]. */
  menus(name: string): Promise<[boolean, number][]>;
  /** Avalia uma expressão com `G` = a raiz `.dbgrid` da grade (ou null) e `H` = o elemento hospedeiro. */
  inGrid<T = unknown>(name: string, expr: string): Promise<T>;
  dispose(name: string): Promise<void>;
  close(): Promise<void>;
}

/** Página vazia com os scripts da grade (sem gridpage.js): o teste monta quantas grades quiser, com um "host" de mentira cada. */
export async function openMount(browser: Browser, size = { width: 1000, height: 760 }): Promise<MountPage> {
  const src = (f: string) => pathToFileURL(join(media, f)).href;
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><link rel="stylesheet" href="${src('results.css')}">
<style>${THEME} html, body { height: auto; overflow: auto; } .gridhost { margin: 0 0 12px 0; border: 1px solid #444; }</style></head>
<body><div id="top" tabindex="-1" style="height:20px">topo</div>
<script src="${src('i18n.js')}"></script><script src="${src('gridlogic.js')}"></script><script src="${src('peek.js')}"></script><script src="${src('results.js')}"></script>
<script>
window.__grids = {};
window.__mk = (name, opts) => new Promise((resolve) => {
  const sent = [], listeners = new Set(), menus = [];
  const hostEl = document.createElement('div');
  hostEl.id = 'host-' + name; hostEl.className = 'gridhost';
  hostEl.style.height = (opts.height || 260) + 'px';
  document.body.appendChild(hostEl);
  let container = hostEl, ready = Promise.resolve();
  if (opts.shadow) {
    const sr = hostEl.attachShadow({ mode: 'open' });
    const link = document.createElement('link');
    link.rel = 'stylesheet'; link.href = ${JSON.stringify(src('results.css'))};
    ready = new Promise((r) => { link.onload = r; link.onerror = r; });
    sr.appendChild(link);
    container = document.createElement('div');
    container.style.height = '100%';
    sr.appendChild(container);
  }
  ready.then(() => {
    const handle = DBaserGrid.mount({
      container, test: true, features: opts.features,
      host: { post: (m) => sent.push(JSON.parse(JSON.stringify(m))), onMessage: (cb) => { listeners.add(cb); return () => listeners.delete(cb); } },
      onMenu: (open, h) => { menus.push([open, h]); if (opts.grow && open && h > hostEl.clientHeight) hostEl.style.height = h + 'px'; },
    });
    window.__grids[name] = { sent, listeners, menus, handle, hostEl, container };
    resolve();
  });
});
window.__send = (name, msg) => { for (const cb of [...window.__grids[name].listeners]) cb(msg); };
</script></body></html>`;
  const dir = mkdtempSync(join(tmpdir(), 'dbaser-mount-'));
  const file = join(dir, 'index.html');
  writeFileSync(file, html);
  const ctx = await browser.newContext({ bypassCSP: true, viewport: size });
  const page: Page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e: Error) => errors.push(String(e)));
  page.on('console', (m: { type(): string; text(): string }) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await page.goto(pathToFileURL(file).href);
  const sent = async (name: string, type?: string) => ((await page.evaluate(`window.__grids[${JSON.stringify(name)}].sent`)) as S[]).filter((m) => !type || m.type === type);
  return {
    page,
    errors,
    mount: async (name, opts = {}) => { await page.evaluate(`window.__mk(${JSON.stringify(name)}, ${JSON.stringify(opts)})`); },
    send: async (name, msg) => { await page.evaluate(`window.__send(${JSON.stringify(name)}, ${JSON.stringify(msg)})`); },
    sent,
    async state(name, op = { op: 'noop' }) {
      const before = (await sent(name, 'test:state')).length;
      await page.evaluate(`window.__send(${JSON.stringify(name)}, ${JSON.stringify({ type: '__test', ...op })})`);
      const all = await sent(name, 'test:state');
      if (all.length > before) return all[all.length - 1]!;
      throw new Error('a grade ' + name + ' não respondeu ao gancho de teste ' + String(op.op));
    },
    menus: async (name) => (await page.evaluate(`window.__grids[${JSON.stringify(name)}].menus`)) as [boolean, number][],
    inGrid: async (name, expr) => page.evaluate(`(() => { const g = window.__grids[${JSON.stringify(name)}]; const H = g.hostEl; const G = g.container.querySelector('.dbgrid'); return (${expr}); })()`),
    dispose: async (name) => { await page.evaluate(`window.__grids[${JSON.stringify(name)}].handle.dispose()`); },
    close: () => ctx.close(),
  };
}

// ---- dados de exemplo ------------------------------------------------------------------------------------------------------

/** Resultado de consulta: id, name, email, preco (numeric), extra (jsonb; NULL a cada 3 linhas). */
export const result = (n = 40, over: S = {}) => ({
  type: 'result',
  title: 'query',
  result: {
    columns: [{ name: 'id', type: 'integer' }, { name: 'name', type: 'text' }, { name: 'email', type: 'text' }, { name: 'preco', type: 'numeric(10,2)' }, { name: 'extra', type: 'jsonb' }],
    rows: Array.from({ length: n }, (_, i) => [
      i + 1, ['ana', 'beto', 'claudio', 'edson'][i % 4], `${['ana', 'beto', 'claudio', 'edson'][i % 4]}_${i}@gmail.com`, (i * 7.35 + 0.5).toFixed(2),
      i % 3 === 0 ? null : { k: i, tags: ['a', 'b'], nested: { ok: true } },
    ]),
    rowCount: n, durationMs: 3, truncated: false, ...over,
  },
});

/** Aba de dados editável: id (PK), name, email, password, bio (texto longo; a 2ª linha tem quebras), qty (inteiro), meta (JSON). */
export const table = (n = 12, over: S = {}) => ({
  type: 'table',
  title: 'users',
  result: {
    columns: [
      { name: 'id', type: 'integer' }, { name: 'name', type: 'text' }, { name: 'email', type: 'text' }, { name: 'password', type: 'text' },
      { name: 'bio', type: 'text' }, { name: 'qty', type: 'integer' }, { name: 'meta', type: 'jsonb' },
    ],
    rows: Array.from({ length: n }, (_, i) => [
      i + 2, ['ana', 'beto', 'claudio', 'edson'][i % 4], `${['ana', 'beto', 'claudio', 'edson'][i % 4]}_jairo${i}@gmail.com`, 'mN$77XKZ#yb' + i,
      i === 1 ? 'primeira linha\nsegunda linha\nterceira' : 'texto bem comprido para ajustar pontualmente no meio da frase ' + i,
      i % 5 === 4 ? null : i * 10, i % 2 === 0 ? { plano: 'pro', n: i } : null,
    ]),
    rowCount: n, durationMs: 3, truncated: false,
  },
  table: {
    filter: '', sort: [], page: 0, pageSize: 200, hasNext: false, editable: true, primaryKey: ['id'],
    columns: [
      { name: 'id', type: 'integer', family: 'int', nullable: false, pk: true, auto: true, editable: false },
      { name: 'name', type: 'text', family: 'text', nullable: false, pk: false, auto: false, editable: true },
      { name: 'email', type: 'text', family: 'text', nullable: true, pk: false, auto: false, editable: true },
      { name: 'password', type: 'text', family: 'text', nullable: true, pk: false, auto: false, editable: true },
      { name: 'bio', type: 'text', family: 'text', nullable: true, pk: false, auto: false, editable: true },
      { name: 'qty', type: 'integer', family: 'int', nullable: true, pk: false, auto: false, editable: true },
      { name: 'meta', type: 'jsonb', family: 'json', nullable: true, pk: false, auto: false, editable: true },
    ],
    fks: [], incoming: [], ...over,
  },
});

/** Índices (na ordem em que os dados chegam) das colunas dos exemplos acima. */
export const RC = { id: 0, name: 1, email: 2, preco: 3, extra: 4 } as const;
export const TC = { id: 0, name: 1, email: 2, password: 3, bio: 4, qty: 5, meta: 6 } as const;

// ---- formulário de conexão -------------------------------------------------------------------------------------------------

export interface Form {
  page: Page;
  errors: string[];
  /** Manda uma mensagem da "extensão" para a página. */
  send(msg: unknown): Promise<void>;
  /** O que a página mandou à extensão (ready, test, save, parse...). */
  sent(type?: string): Promise<S[]>;
  close(): Promise<void>;
}

async function writeFormIndex(): Promise<string> {
  const { connectionHtml } = await import('../../src/extension/connectionHtml');
  const html = connectionHtml({ cspSource: 'file:' } as never, (f: string) => pathToFileURL(join(media, f)).href as never);
  const dir = mkdtempSync(join(tmpdir(), 'dbaser-form-'));
  const file = join(dir, 'index.html');
  writeFileSync(file, html);
  return file;
}

/** Abre a página do formulário de conexão; quem manda o `init` (e o resto) é o teste, no lugar da extensão. */
export async function openForm(browser: Browser, size = { width: 900, height: 700 }): Promise<Form> {
  const index = await writeFormIndex();
  const ctx = await browser.newContext({ bypassCSP: true, viewport: size });
  const page: Page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e: Error) => errors.push(String(e)));
  page.on('console', (m: { type(): string; text(): string }) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await page.addInitScript({ content: 'window.__sent = []; window.acquireVsCodeApi = () => ({ postMessage: (m) => window.__sent.push(JSON.parse(JSON.stringify(m))), getState() {}, setState() {} });' });
  await page.addInitScript({ content: `document.addEventListener('DOMContentLoaded',()=>{const s=document.createElement('style');s.textContent=${JSON.stringify(THEME)};document.head.appendChild(s)})` });
  await page.goto(pathToFileURL(index).href);
  return {
    page,
    errors,
    // a mensagem chega como tarefa do navegador: espera ela ser tratada antes de devolver
    send: async (msg) => { await page.evaluate(`window.postMessage(${JSON.stringify(msg)}, '*'); new Promise((r) => setTimeout(r, 25))`); },
    sent: async (type) => ((await page.evaluate('window.__sent')) as S[]).filter((m) => !type || m.type === type),
    close: () => ctx.close(),
  };
}

// ---- renderizador de notebook com os gráficos ---------------------------------------------------------------------------------

export interface RendererPage {
  page: Page;
  errors: string[];
  /** Os endereços pedidos (para conferir o que foi carregado e quando). */
  requests: string[];
  /** Desenha uma saída, com o JSON que a extensão mandaria (`NotebookOutputs.create`). */
  render(id: string, data: S, elId?: string): Promise<void>;
  /** A extensão manda uma mensagem ao renderizador. */
  recv(msg: S): Promise<void>;
  sent(type?: string): Promise<S[]>;
  close(): Promise<void>;
}

/** Os dois arquivos do renderizador, como o esbuild.mjs os gera (out/notebookRenderer.js e out/vendor/echarts.js), sem gravar nada. */
export async function buildRenderer(): Promise<Record<string, string>> {
  const esbuild = createRequire(import.meta.url)('esbuild');
  const root = resolve(here, '../..');
  const { WEB_VENDOR: vendor, webVendor } = (await import(pathToFileURL(join(root, 'scripts/webVendor.mjs')).href)) as { WEB_VENDOR: string[]; webVendor(name: string): S };
  const build = async (options: S) => (await esbuild.build({ ...options, absWorkingDir: root, write: false, logLevel: 'silent' })).outputFiles[0].text as string;
  const page = (entry: string) => build({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', loader: { '.css': 'text' } });
  const [renderer, dashboard, ...parts] = await Promise.all([page('renderer/index.mjs'), page('renderer/dashboard.mjs'), ...vendor.map((v) => build(webVendor(v)))]);
  return { '/out/notebookRenderer.js': renderer!, '/out/dashboard.js': dashboard!, ...Object.fromEntries(vendor.map((v, i) => [`/out/vendor/${v}.js`, parts[i]!])) };
}

const LIGHT = ':root{--vscode-foreground:#3b3b3b;--vscode-editor-background:#ffffff;--vscode-panel-border:#e5e5e5;--vscode-descriptionForeground:#616161;--vscode-input-background:#ffffff;--vscode-input-foreground:#3b3b3b;--vscode-input-border:#cecece;--vscode-button-secondaryBackground:#e5e5e5;--vscode-button-secondaryForeground:#3b3b3b;--vscode-editorWidget-background:#f8f8f8;--vscode-editorGroupHeader-tabsBackground:#f8f8f8;--vscode-list-hoverBackground:#f2f2f2}';

/** O renderizador numa página servida por endereço (e não por blob): o `import()` da biblioteca de gráficos é relativo ao arquivo dele. */
export async function openRenderer(browser: Browser, files: Record<string, string>, options: { width?: number; height?: number; light?: boolean; css?: string } = {}): Promise<RendererPage> {
  const ctx = await browser.newContext({ viewport: { width: options.width ?? 1000, height: options.height ?? 900 }, reducedMotion: 'reduce' });
  const page: Page = await ctx.newPage();
  const errors: string[] = [];
  const requests: string[] = [];
  page.on('pageerror', (e: Error) => errors.push(String(e)));
  page.on('console', (m: { type(): string; text(): string }) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><style>${THEME}${options.light ? LIGHT : ''} body { margin: 0; background: var(--vscode-editor-background); color: var(--vscode-foreground); } ${options.css ?? ''}</style></head><body><div id="o1"></div><div id="o2"></div></body></html>`;
  await page.route('**/*', (route: { request(): { url(): string }; fulfill(o: S): Promise<void> }) => {
    const path = new URL(route.request().url()).pathname;
    requests.push(path);
    const body = path === '/' ? html : files[path];
    return route.fulfill(body === undefined ? { status: 404, body: '' } : { contentType: path === '/' ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8', body });
  });
  await page.goto('http://dbaser.test/');
  await page.evaluate(`(async () => {
    const m = await import('/out/notebookRenderer.js');
    window.__sent = [];
    window.__cbs = [];
    window.__r = m.activate({ postMessage: (x) => window.__sent.push(JSON.parse(JSON.stringify(x))), onDidReceiveMessage: (cb) => window.__cbs.push(cb) });
    window.__render = (id, data, elId) => window.__r.renderOutputItem({ id, json: () => JSON.parse(JSON.stringify(data)) }, document.getElementById(elId), undefined);
    window.__recv = (msg) => { window.__cbs.forEach((cb) => cb(JSON.parse(JSON.stringify(msg)))); return new Promise((res) => setTimeout(res, 30)); };
  })()`);
  return {
    page,
    errors,
    requests,
    render: (id, data, elId = 'o1') => page.evaluate(`window.__render(${JSON.stringify(id)}, ${JSON.stringify(data)}, ${JSON.stringify(elId)})`),
    recv: (msg) => page.evaluate(`window.__recv(${JSON.stringify(msg)})`),
    sent: async (type) => ((await page.evaluate('window.__sent')) as S[]).filter((m) => !type || m.type === type),
    close: () => ctx.close(),
  };
}

// ---- painel (.dbdash) ---------------------------------------------------------------------------------------------------------

export interface DashboardPage {
  page: Page;
  errors: string[];
  requests: string[];
  /** A extensão manda uma mensagem à página. */
  send(msg: S): Promise<void>;
  /** O que a página pediu à extensão. */
  sent(type?: string): Promise<S[]>;
  /** O que está na tela (o mesmo gancho dos testes de integração). */
  state(): Promise<S>;
  close(): Promise<void>;
}

/** A página de um painel, com a política de segurança (CSP) de verdade: o que ela proibisse apareceria nos erros. */
export async function openDashboard(browser: Browser, files: Record<string, string>, options: { width?: number; height?: number; light?: boolean; saved?: S; locale?: string } = {}): Promise<DashboardPage> {
  const { dashboardHtml } = await import('../../src/extension/dashboardHtml');
  const origin = 'http://dbaser.test';
  const html = dashboardHtml({ cspSource: origin }, (f) => `${origin}/media/${f}`, `${origin}/out/dashboard.js`)
    .replace('</head>', `<style>${THEME}${options.light ? LIGHT : ''}</style></head>`);
  const ctx = await browser.newContext({ viewport: { width: options.width ?? 1200, height: options.height ?? 800 }, reducedMotion: 'reduce', locale: options.locale });
  const page: Page = await ctx.newPage();
  const errors: string[] = [];
  const requests: string[] = [];
  page.on('pageerror', (e: Error) => errors.push(String(e)));
  page.on('console', (m: { type(): string; text(): string }) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await page.addInitScript({ content: `window.__sent = []; window.__state = ${JSON.stringify(options.saved ?? {})}; window.acquireVsCodeApi = () => ({ postMessage: (m) => window.__sent.push(JSON.parse(JSON.stringify(m))), getState: () => window.__state, setState: (s) => { window.__state = s; } });` });
  await page.route('**/*', (route: { request(): { url(): string }; fulfill(o: S): Promise<void> }) => {
    const path = new URL(route.request().url()).pathname;
    requests.push(path);
    const body = path === '/' ? html : path.startsWith('/media/') ? readFileSync(join(media, path.slice('/media/'.length)), 'utf8') : files[path];
    const type = path === '/' ? 'text/html' : path.endsWith('.css') ? 'text/css' : 'text/javascript';
    return route.fulfill(body === undefined ? { status: 404, body: '' } : { contentType: `${type}; charset=utf-8`, body });
  });
  await page.goto(`${origin}/`);
  const sent = async (type?: string) => ((await page.evaluate('window.__sent')) as S[]).filter((m) => !type || m.type === type);
  const send = async (msg: S) => { await page.evaluate(`window.postMessage(${JSON.stringify(msg)}, '*'); new Promise((go) => setTimeout(go, 30))`); };
  return {
    page, errors, requests, sent, send,
    async state() {
      const before = (await sent('test:state')).length;
      await send({ type: '__test' });
      for (let i = 0; i < 100; i++) {
        const all = await sent('test:state');
        if (all.length > before) return all.at(-1)!;
        await page.waitForTimeout(20);
      }
      throw new Error('o painel não respondeu ao gancho de teste');
    },
    close: () => ctx.close(),
  };
}

// ---- painel exportado (um arquivo HTML) -----------------------------------------------------------------------------------------

export interface ExportedPage {
  page: Page;
  errors: string[];
  /** Tudo o que a página tentou buscar fora do próprio arquivo: tem de ficar vazio. */
  requests: string[];
  /** O HTML gravado. */
  html: string;
  close(): Promise<void>;
}

const varsOf = (css: string): Record<string, string> => Object.fromEntries([...css.matchAll(/(--vscode-[\w-]+)\s*:\s*([^;}]+)/g)].map((m) => [m[1]!, m[2]!.trim()]));

/** Grava o arquivo como a extensão grava e abre do disco (`file://`), sem rede. `theme`: variáveis a mais do tema. */
export async function openExported(browser: Browser, files: Record<string, string>, live: LiveDashboard, options: { width?: number; height?: number; light?: boolean; cities?: boolean; clipboard?: boolean; touch?: boolean; notices?: string[] } = {}): Promise<ExportedPage> {
  const { exportHtml, exportState, librariesFor, themeCss, themeNames } = await import('../../src/core/dashboardExport');
  const css = readFileSync(join(media, 'dashboard.css'), 'utf8');
  const script = files['/out/dashboard.js']!;
  const state = exportState(live);
  const all: Record<string, string> = { ...varsOf(THEME), ...(options.light ? varsOf(LIGHT) : {}) };
  const theme = Object.fromEntries(themeNames(css, script).flatMap((n) => (all[n] ? [[n, all[n]]] : [])));
  const html = exportHtml({ state, theme: themeCss(theme, !options.light), dark: !options.light, css, script, libraries: librariesFor(state, options.cities ?? false).map((n) => files[`/out/vendor/${n}.js`]!), notices: options.notices ?? [] });
  const dir = mkdtempSync(join(tmpdir(), 'dbaser-export-'));
  const file = join(dir, 'painel de março #1.html');
  writeFileSync(file, html);
  const ctx = await browser.newContext({ viewport: { width: options.width ?? 1200, height: options.height ?? 800 }, reducedMotion: 'reduce', offline: true, ...(options.touch ? { hasTouch: true, isMobile: true } : {}) });
  const page: Page = await ctx.newPage();
  const errors: string[] = [];
  const requests: string[] = [];
  page.on('pageerror', (e: Error) => errors.push(String(e)));
  page.on('console', (m: { type(): string; text(): string }) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('request', (r: { url(): string }) => { if (r.url() !== pathToFileURL(file).href && !/^(data|blob):/.test(r.url())) requests.push(r.url()); });
  await page.goto(pathToFileURL(file).href);
  return { page, errors, requests, html, close: async () => { await ctx.close(); rmSync(dir, { recursive: true, force: true }); } };
}
