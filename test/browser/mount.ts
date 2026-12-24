// A grade montável (DBaserGrid.mount) no navegador de verdade: dentro de um ShadowRoot (como no renderizador de saídas de notebook),
// várias grades no mesmo documento sem uma mexer na outra (seleção, ordenação, largura, atalhos), dispose() tirando tudo (inclusive os
// ouvintes do documento, contados pelo protocolo do DevTools), `onMenu` e menus presos dentro de um container baixo.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { available, launch, openMount, result, RC, type MountPage, type S } from './harness';

const avail = available();
if (!avail.ok) console.log(`  ↷ testes da grade montável no navegador pulados: ${avail.why}`);
const skip = avail.ok ? false : 'sem navegador/driver';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let browser: any;
before(async () => {
  if (avail.ok) browser = await launch(avail.exe);
});
after(async () => {
  await browser?.close();
});

async function withPage(fn: (p: MountPage) => Promise<void>): Promise<void> {
  const p = await openMount(browser);
  try {
    await fn(p);
    assert.deepEqual(p.errors, [], 'a página não pode ter erros de JavaScript');
  } finally {
    await p.close();
  }
}

type Box = { x: number; y: number; width: number; height: number };
/** Retângulo de um elemento da grade `name` (procurado a partir da raiz dela; atravessa o ShadowRoot). */
async function boxOf(p: MountPage, name: string, selector: string): Promise<Box> {
  for (let i = 0; i < 30; i++) {
    const b = await p.inGrid<Box | null>(name, `(() => { const e = G && G.querySelector(${JSON.stringify(selector)}); if (!e) return null; const r = e.getBoundingClientRect(); return r.width ? { x: r.x, y: r.y, width: r.width, height: r.height } : null; })()`);
    if (b) return b;
    await p.page.waitForTimeout(30);
  }
  throw new Error(`${selector} não está na grade ${name}`);
}
const cellBox = (p: MountPage, name: string, r: number, c: number) => boxOf(p, name, `.cell[data-r="${r}"][data-c="${c}"]`);
const clickCell = async (p: MountPage, name: string, r: number, c: number, button: 'left' | 'right' = 'left') => {
  const b = await cellBox(p, name, r, c);
  await p.page.mouse.click(b.x + b.width / 2, b.y + b.height / 2, { button });
};
const hostBox = async (p: MountPage, name: string): Promise<Box> => p.inGrid<Box>(name, '(() => { const r = H.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()');
const inside = (a: Box, b: Box, slack = 1) => a.x >= b.x - slack && a.y >= b.y - slack && a.x + a.width <= b.x + b.width + slack && a.y + a.height <= b.y + b.height + slack;
const openMenus = (p: MountPage, name: string) => p.inGrid<Box[]>(name, `[...G.querySelectorAll('.menu:not([hidden])')].map((m) => { const r = m.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })`);

/** Tipos de ouvintes de eventos num objeto da página (document, window), pelo protocolo do DevTools. */
async function listenerTypes(p: MountPage, expression: string): Promise<string[]> {
  const cdp = await p.page.context().newCDPSession(p.page);
  try {
    const { result: obj } = await cdp.send('Runtime.evaluate', { expression });
    const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId: obj.objectId });
    return (listeners as { type: string }[]).map((l) => l.type).sort();
  } finally {
    await cdp.detach();
  }
}

describe('grade montável dentro de um ShadowRoot', { skip }, () => {
  it('desenha, seleciona com o mouse, edita/abre o painel, busca (Ctrl+F) e rola num container de altura fixa', () =>
    withPage(async (p) => {
      await p.mount('s', { shadow: true, height: 300 });
      await p.send('s', result(60));
      await boxOf(p, 's', '.cell[data-r="3"]');
      // o CSS entrou no ShadowRoot (classe na raiz, não no body) e a altura vem do container
      const look = await p.inGrid<S>('s', `({ inShadow: G.getRootNode() !== document, h: G.getBoundingClientRect().height, bodyClass: document.body.className, display: getComputedStyle(G).display, rows: G.querySelectorAll('.row').length })`);
      assert.equal(look.inShadow, true);
      assert.equal(Math.round(look.h as number), 300);
      assert.equal(look.bodyClass, '', 'nada vai para o body');
      assert.equal(look.display, 'flex', 'results.css vale dentro do ShadowRoot');
      assert.ok((look.rows as number) < 40, `virtualizada: só as linhas visíveis (+ folga) estão no DOM (${look.rows})`);
      await clickCell(p, 's', 2, RC.name);
      let s = await p.state('s');
      assert.deepEqual(s.sel, { r: 2, col: 'name' });
      // duplo clique num resultado sem edição: painel de valor
      const b = await cellBox(p, 's', 2, RC.email);
      await p.page.mouse.dblclick(b.x + 20, b.y + 10);
      s = await p.state('s');
      assert.deepEqual([s.side.open, s.side.body, s.editor], [true, 'claudio_2@gmail.com', null]);
      // atalho com o foco dentro do ShadowRoot
      await clickCell(p, 's', 1, RC.name);
      await p.page.keyboard.press('Control+f');
      await p.page.keyboard.type('edson');
      await p.page.waitForTimeout(200);
      s = await p.state('s');
      assert.equal(s.find.open, true);
      assert.equal(s.find.hits, 30, 'edson aparece em 15 nomes e 15 e-mails');
      // rolar o container mostra as linhas de baixo
      await p.inGrid('s', `G.querySelector('#scroll').scrollTop = 24 * 50`);
      await boxOf(p, 's', '.cell[data-r="55"]');
    }));

  it('painel de valor num container baixo: pede altura para mostrar a linha, uma vez só, e devolve ao fechar; clicar numa coluna dele seleciona', () =>
    withPage(async (p) => {
      await p.mount('s', { shadow: true, height: 130, grow: true });
      await p.send('s', result(2));
      await clickCell(p, 's', 1, RC.name);
      await p.page.keyboard.press('Alt+Enter');
      let s = await p.state('s');
      assert.deepEqual([s.side.title, s.side.cur, s.side.row.length], ['Row 2', 'name', 5]);
      const calls = await p.menus('s');
      assert.ok(calls.length === 1 && calls[0]![0] && calls[0]![1] > 250 && calls[0]![1] < 420, JSON.stringify(calls));
      const last = await boxOf(p, 's', '.sf:last-child');
      assert.ok(inside(last, await hostBox(p, 's')), 'a última coluna cabe');
      await p.page.mouse.click(last.x + 20, last.y + 10);
      s = await p.state('s');
      assert.deepEqual([s.sel, s.side.cur], [{ r: 1, col: 'extra' }, 'extra']);
      await p.page.keyboard.press('Alt+Enter');
      assert.deepEqual((await p.menus('s')).at(-1), [false, 0]);
    }));

  it('menu de contexto e submenu ficam dentro do container; clicar fora (no documento) fecha', () =>
    withPage(async (p) => {
      await p.mount('s', { shadow: true, height: 220 });
      await p.send('s', result(20));
      await clickCell(p, 's', 4, RC.email, 'right');
      const host = await hostBox(p, 's');
      let boxes = await openMenus(p, 's');
      assert.equal(boxes.length, 1);
      assert.ok(inside(boxes[0]!, host), `menu ${JSON.stringify(boxes[0])} dentro de ${JSON.stringify(host)}`);
      // passar em "Copiar como" (dentro do ShadowRoot): o submenu abre e também fica dentro
      const copyAs = await p.inGrid<Box>('s', `(() => { const it = [...G.querySelectorAll('#menu .item')].find((i) => i.textContent === 'Copy as'); const r = it.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);
      await p.page.mouse.move(copyAs.x + 20, copyAs.y + copyAs.height / 2);
      await p.page.waitForTimeout(60);
      boxes = await openMenus(p, 's');
      assert.equal(boxes.length, 2, 'o submenu abriu (mousedown/mouseenter dentro do ShadowRoot não fecham o menu)');
      for (const m of boxes) assert.ok(inside(m, host), `caixa ${JSON.stringify(m)} dentro de ${JSON.stringify(host)}`);
      await p.page.mouse.click(5, 5); // fora da grade
      assert.deepEqual(await openMenus(p, 's'), []);
    }));
});

describe('duas grades no mesmo documento', { skip }, () => {
  it('seleção, ordenação, largura de coluna de uma não mexem na outra', () =>
    withPage(async (p) => {
      await p.mount('a', { height: 280 });
      await p.mount('b', { shadow: true, height: 280 });
      await p.send('a', result(30));
      await p.send('b', result(30));
      await boxOf(p, 'a', '.cell[data-r="2"]');
      await boxOf(p, 'b', '.cell[data-r="2"]');
      const b0 = await p.state('b');
      // seleção
      await clickCell(p, 'a', 3, RC.email);
      assert.deepEqual((await p.state('a')).sel, { r: 3, col: 'email' });
      assert.equal((await p.state('b')).sel, null);
      // ordenação pelo cabeçalho
      const h = await boxOf(p, 'a', `.hcell[data-c="${RC.preco}"]`);
      await p.page.mouse.click(h.x + 30, h.y + 12);
      assert.deepEqual((await p.state('a')).csort, [{ column: 'preco', desc: false }]);
      assert.deepEqual((await p.state('b')).csort, []);
      // largura: arrastar a alça de verdade (o arraste usa ouvintes do documento só enquanto dura)
      const grip = await boxOf(p, 'a', `.rsz[data-c="${RC.name}"]`);
      await p.page.mouse.move(grip.x + 4, grip.y + 10);
      await p.page.mouse.down();
      await p.page.mouse.move(grip.x + 84, grip.y + 10, { steps: 6 });
      await p.page.mouse.up();
      const a1 = await p.state('a'), b1 = await p.state('b');
      const w = (s: S, col: string) => (s.widths as [string, number][]).find(([n]) => n === col)![1];
      assert.ok(w(a1, 'name') >= w(b0, 'name') + 70, `a coluna da grade A cresceu (${w(b0, 'name')} → ${w(a1, 'name')})`);
      assert.equal(w(b1, 'name'), w(b0, 'name'), 'a grade B não mudou');
      assert.deepEqual(b1.custom, []);
    }));

  it('atalhos de teclado valem só na grade com o foco; sem foco (body) vão para a do último clique', () =>
    withPage(async (p) => {
      await p.mount('a', { height: 260 });
      await p.mount('b', { shadow: true, height: 260 });
      await p.send('a', result(30));
      await p.send('b', result(30));
      await boxOf(p, 'b', '.cell[data-r="2"]');
      await clickCell(p, 'a', 1, RC.name);
      await p.page.keyboard.press('ArrowDown');
      await p.page.keyboard.press('Control+f');
      let a = await p.state('a'), b = await p.state('b');
      assert.deepEqual(a.sel, { r: 2, col: 'name' });
      assert.equal(a.find.open, true);
      assert.deepEqual([b.sel, b.find.open], [null, false], 'a outra grade não reage');
      await p.page.keyboard.press('Escape'); // fecha a busca da A
      await clickCell(p, 'b', 4, RC.email);
      await p.page.keyboard.press('Alt+Enter');
      await p.page.keyboard.press('Control+a');
      a = await p.state('a');
      b = await p.state('b');
      assert.equal(b.side.open, true, 'Alt+Enter abriu o painel da B');
      assert.ok(b.rng, 'Ctrl+A selecionou tudo na B');
      assert.equal(a.side.open, false);
      assert.equal(a.rng, null);
      // foco em lugar nenhum: o atalho vai para a grade do último clique (B)
      await p.page.evaluate('document.activeElement && document.activeElement.blur(); document.querySelector("#host-b") && document.body.focus()');
      await p.page.keyboard.press('Control+f');
      assert.deepEqual([(await p.state('a')).find.open, (await p.state('b')).find.open], [false, true]);
    }));
});

describe('dispose()', { skip }, () => {
  it('tira a grade, os ouvintes do documento e da janela, e mensagens depois não fazem nada', () =>
    withPage(async (p) => {
      const baseDoc = await listenerTypes(p, 'document');
      const baseWin = await listenerTypes(p, 'window');
      await p.mount('a', { height: 240 });
      await p.mount('b', { shadow: true, height: 240 });
      await p.send('a', result(20));
      await p.send('b', result(20));
      await boxOf(p, 'a', '.cell[data-r="2"]');
      // montada: no documento só o atalho do "foco em lugar nenhum" (um por grade); nada na janela (tamanho = ResizeObserver)
      assert.deepEqual(await listenerTypes(p, 'document'), [...baseDoc, 'keydown', 'keydown'].sort());
      assert.deepEqual(await listenerTypes(p, 'window'), baseWin);
      // durante um arraste e com um menu aberto, os ouvintes aparecem; depois somem
      const grip = await boxOf(p, 'a', `.rsz[data-c="${RC.name}"]`);
      await p.page.mouse.move(grip.x + 4, grip.y + 10);
      await p.page.mouse.down();
      await p.page.mouse.move(grip.x + 40, grip.y + 10, { steps: 3 });
      assert.deepEqual(await listenerTypes(p, 'document'), [...baseDoc, 'keydown', 'keydown', 'mousemove', 'mouseup'].sort(), 'durante o arraste');
      await p.page.mouse.up();
      assert.deepEqual(await listenerTypes(p, 'document'), [...baseDoc, 'keydown', 'keydown'].sort(), 'depois do arraste');
      await clickCell(p, 'a', 2, RC.name, 'right');
      assert.deepEqual(await listenerTypes(p, 'document'), [...baseDoc, 'keydown', 'keydown', 'mousedown'].sort(), 'menu aberto');
      // dispose com o menu aberto
      await p.dispose('a');
      assert.equal(await p.inGrid('a', 'G'), null, 'a raiz saiu do container');
      assert.equal(await p.inGrid('a', 'H.childElementCount'), 0, 'nada sobrou (menu, fantasma, editor)');
      assert.deepEqual(await listenerTypes(p, 'document'), [...baseDoc, 'keydown'].sort(), 'só o da grade B');
      assert.equal(await p.page.evaluate(`window.__grids.a.listeners.size`), 0, 'desligou do host');
      // a B continua funcionando
      await clickCell(p, 'b', 3, RC.email);
      assert.deepEqual((await p.state('b')).sel, { r: 3, col: 'email' });
      await p.dispose('b');
      assert.deepEqual(await listenerTypes(p, 'document'), baseDoc);
      assert.deepEqual(await listenerTypes(p, 'window'), baseWin);
      const before = (await p.sent('b')).length;
      await p.page.keyboard.press('Control+f');
      await p.page.mouse.move(100, 100);
      await p.page.waitForTimeout(100);
      assert.equal((await p.sent('b')).length, before, 'nada mais é mandado depois do dispose');
    }));
});

describe('onMenu e container baixo', { skip }, () => {
  it('container baixo: o menu cabe nele (rola) e onMenu pede a altura que ele precisa; fechar avisa', () =>
    withPage(async (p) => {
      await p.mount('s', { shadow: true, height: 100 });
      await p.send('s', result(3));
      await boxOf(p, 's', '.cell[data-r="0"]');
      await clickCell(p, 's', 0, RC.name, 'right');
      const host = await hostBox(p, 's');
      const [box] = await openMenus(p, 's');
      assert.ok(inside(box!, host), `menu ${JSON.stringify(box)} dentro de ${JSON.stringify(host)}`);
      const scrolls = await p.inGrid<boolean>('s', `G.querySelector('#menu').scrollHeight > G.querySelector('#menu').clientHeight`);
      assert.equal(scrolls, true, 'num container de 100 px o menu rola');
      const calls = await p.menus('s');
      assert.equal(calls.length, 1);
      const [open, need] = calls[0]!;
      const full = await p.inGrid<number>('s', `G.querySelector('#menu').scrollHeight`);
      const clickY = (await cellBox(p, 's', 0, RC.name)).y + 12 - host.y;
      assert.equal(open, true);
      assert.ok(need > 100 && Math.abs(need - (clickY + full + 4)) <= 4, `altura pedida ${need} ≈ ${clickY} (clique) + ${full} (menu) + 4`);
      await p.page.keyboard.press('Escape');
      assert.deepEqual((await p.menus('s')).at(-1), [false, 0]);
      assert.deepEqual(await openMenus(p, 's'), []);
    }));

  it('quando o dono aumenta o container (como o renderizador fará), o menu se reposiciona inteiro e continua aberto', () =>
    withPage(async (p) => {
      await p.mount('s', { shadow: true, height: 150, grow: true });
      await p.send('s', result(3));
      await boxOf(p, 's', '.cell[data-r="2"]');
      await clickCell(p, 's', 2, RC.name, 'right');
      await p.page.waitForFunction(`window.__grids.s.hostEl.clientHeight > 150`);
      await p.page.waitForTimeout(100); // o ResizeObserver recoloca as caixas
      const host = await hostBox(p, 's');
      const [box] = await openMenus(p, 's');
      assert.ok(inside(box!, host), `menu ${JSON.stringify(box)} dentro de ${JSON.stringify(host)}`);
      const scrolls = await p.inGrid<boolean>('s', `G.querySelector('#menu').scrollHeight > G.querySelector('#menu').clientHeight`);
      assert.equal(scrolls, false, 'com o container maior o menu inteiro aparece');
      const top = box!.y - host.y;
      const clickY = (await cellBox(p, 's', 2, RC.name)).y + 12 - host.y;
      assert.ok(Math.abs(top - clickY) <= 2, `o menu voltou a abrir no ponto do clique (${top} vs ${clickY})`);
      // escolher um item fecha e avisa
      await p.inGrid('s', `[...G.querySelectorAll('#menu .item')].find((i) => i.textContent === 'Copy cell').click()`);
      assert.deepEqual((await p.menus('s')).at(-1), [false, 0]);
      assert.equal((await p.sent('s', 'copy')).at(-1)!.text, 'claudio');
    }));

  it('o menu do Limite e os controles que o dono desliga (features)', () =>
    withPage(async (p) => {
      await p.mount('n', { shadow: true, height: 160, features: { limit: false, cancel: false, export: false } });
      await p.mount('s', { shadow: true, height: 160 });
      for (const name of ['n', 's']) await p.send(name, { ...result(3, { truncated: true }), limit: { rows: 3, all: false } });
      await boxOf(p, 's', '.cell[data-r="2"]');
      const vis = (name: string) => p.inGrid<S>(name, `({ limit: !G.querySelector('#limit').hidden, exp: !G.querySelector('#export').hidden, copy: !G.querySelector('#copy').hidden, find: !G.querySelector('#findbtn').hidden })`);
      assert.deepEqual(await vis('n'), { limit: false, exp: false, copy: true, find: true });
      assert.deepEqual(await vis('s'), { limit: true, exp: true, copy: true, find: true });
      // sem "limit", o contador "3+" não abre menu
      await (await p.page.locator('#host-n #stats')).click();
      assert.deepEqual(await openMenus(p, 'n'), []);
      // sem "export", o menu de contexto não oferece Exportar
      await clickCell(p, 'n', 1, RC.name, 'right');
      const items = await p.inGrid<string[]>('n', `[...G.querySelectorAll('#menu .item')].map((i) => i.textContent)`);
      assert.ok(items.includes('Copy as') && !items.includes('Export'), items.join(' | '));
      await p.page.keyboard.press('Escape');
      // o menu do Limite da outra grade: preso dentro dela, e onMenu avisa
      await (await p.page.locator('#host-s #limit')).click();
      const host = await hostBox(p, 's');
      const [box] = await openMenus(p, 's');
      assert.ok(inside(box!, host));
      assert.equal((await p.menus('s')).at(-1)![0], true);
    }));
});
