// O painel lateral do diagrama ER no navegador de verdade (HTML de erdHtml + media/erd.js|css): a divisória arrastada com o mouse e os
// nomes compridos, que quebram dentro do painel em vez de sair cortados ou por cima da linha de baixo. O resto do diagrama (seleção,
// hover, foco, exportação) é testado na integração, com o schema lido de um banco.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildErdModel, tableKey } from '../../src/core/erd';
import { available, launch, openErd, type S } from './harness';

const avail = available();
if (!avail.ok) console.log(`  ↷ testes do diagrama ER no navegador pulados: ${avail.why}`);
const skip = avail.ok ? false : 'sem navegador/driver';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let browser: any;
before(async () => {
  if (avail.ok) browser = await launch(avail.exe);
});
after(async () => {
  await browser?.close();
});

const LONG = 'checkoutorderofficialitempartialcancel';
const col = (name: string, type: string, primaryKey = false, nullable = false) => ({ name, type, primaryKey, nullable });
const model = buildErdModel('loja', [
  { path: ['checkoutorderofficialitem'], kind: 'table', columns: [
    col('id', 'int', true), col('sessionId', 'varchar(255)', false, true), col('createdAt', 'timestamp without time zone', false, true),
    col('officialItemPartialCancellationReasonDescription', 'varchar(255)', false, true),
    col('status', "enum('pending','waiting_payment','paid','partially_cancelled','cancelled','refunded')"), col('orderId', 'int'),
  ] },
  { path: ['checkoutorder'], kind: 'table', columns: [col('id', 'int', true)] },
  { path: [LONG], kind: 'table', columns: [col('id', 'int', true), col('officialItemIdOfThePartiallyCancelledOrder', 'int')] },
], [
  { name: `fk_${LONG}_officialItemIdOfThePartiallyCancelledOrder`, from: [LONG], columns: ['officialItemIdOfThePartiallyCancelledOrder'], to: ['checkoutorderofficialitem'], refColumns: ['id'] },
  { name: 'fk_order', from: ['checkoutorderofficialitem'], columns: ['orderId'], to: ['checkoutorder'], refColumns: ['id'] },
]);
const ITEM = tableKey(['checkoutorderofficialitem']);
const indexes = [{ name: `idx_${LONG}_officialItemIdOfThePartiallyCancelledOrder`, unique: true, primary: false, method: 'btree', columns: ['officialItemIdOfThePartiallyCancelledOrder'], definition: '' }];

type Erd = Awaited<ReturnType<typeof openErd>>;
async function withErd(fn: (e: Erd) => Promise<void>, opts: { sideWidth?: number; size?: { width: number; height: number } } = {}): Promise<void> {
  const e = await openErd(browser, opts.size);
  try {
    await e.page.waitForFunction('window.__sent.length > 0');
    await e.send({ type: 'persist', state: {}, sideWidth: opts.sideWidth });
    await e.send({ type: 'model', model, saved: { positions: {} } });
    await e.state({ op: 'select', name: 'checkoutorderofficialitem' });
    await e.send({ type: 'details', key: ITEM, columns: [{ name: 'id', auto: true }], indexes });
    await e.page.waitForSelector('#side .ix');
    await fn(e);
    assert.deepEqual(e.errors, [], 'a página não pode ter erros de JavaScript');
  } finally {
    await e.close();
  }
}

/** O que está fora do lugar no painel: texto além da borda, texto fora da própria linha e linhas umas por cima das outras. */
const problems = (e: Erd): Promise<string[]> => e.page.evaluate(`(() => {
  const side = document.getElementById('side'), out = [];
  const edge = side.getBoundingClientRect().left + side.clientLeft + side.clientWidth - parseFloat(getComputedStyle(side).paddingRight);
  if (side.scrollWidth > side.clientWidth) out.push('rola para o lado: ' + side.scrollWidth + ' > ' + side.clientWidth);
  const walk = document.createTreeWalker(side, NodeFilter.SHOW_TEXT);
  for (let n; (n = walk.nextNode()); ) {
    const range = document.createRange(); range.selectNodeContents(n);
    const row = n.parentElement.closest('.crow, .csub, .rrow, .ix, header, h3, .actions, .muted').getBoundingClientRect();
    for (const r of range.getClientRects()) {
      if (r.right > edge + 1) out.push('passa da borda: ' + n.textContent);
      if (r.top < row.top - 2 || r.bottom > row.bottom + 2) out.push('fora da linha: ' + n.textContent);
    }
  }
  const rows = [...side.querySelectorAll('.crow, .csub, .rrow, .ix')].map((el) => [el.textContent, el.getBoundingClientRect()]);
  rows.slice(1).forEach(([text, r], i) => { if (r.top < rows[i][1].bottom - 1) out.push('por cima da linha anterior: ' + text); });
  return out;
})()`);
/** Em quantas linhas de texto sai o conteúdo do elemento. */
const lines = (e: Erd, sel: string, text: string): Promise<number> => e.page.evaluate(`(() => {
  const el = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.textContent === ${JSON.stringify(text)});
  const range = document.createRange(); range.selectNodeContents(el);
  return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
})()`);

async function drag(e: Erd, dx: number): Promise<S> {
  const b = await e.page.locator('#sidesplit').boundingBox();
  const x = b.x + b.width / 2;
  const y = b.y + b.height / 2;
  await e.page.mouse.move(x, y);
  await e.page.mouse.down();
  await e.page.mouse.move(x + dx / 2, y, { steps: 4 });
  await e.page.mouse.move(x + dx, y, { steps: 4 });
  await e.page.mouse.up();
  return e.state();
}

describe('diagrama ER: painel lateral', { skip }, () => {
  it('nomes compridos quebram dentro do painel, em qualquer largura, sem invadir a linha de baixo', () =>
    withErd(async (e) => {
      const ref = `${LONG}.officialItemIdOfThePartiallyCancelledOrder`;
      for (const dx of [0, 100, -230]) {
        const w = dx === 0 ? 320 : (await drag(e, dx)).side.width;
        assert.deepEqual(await problems(e), [], `com ${w}px`);
        for (const n of ['id', 'sessionId', 'createdAt', 'status']) assert.equal(await lines(e, '.cn', n), 1, `com ${w}px, o nome "${n}" cabe e fica inteiro`);
        assert.ok(await lines(e, '.csub .link', ref) > 1, `com ${w}px a referência não cabe numa linha`);
      }
      // quebra depois do ponto: o nome da tabela numa linha, o da coluna na outra
      await e.page.locator('#sidesplit').dblclick();
      assert.equal(await lines(e, '.csub .link', ref), 2);
      assert.equal(await e.page.evaluate(`(() => { const parts = [...document.querySelector('.csub .link').childNodes].filter((n) => n.nodeType === 3); return parts.map((n) => { const r = document.createRange(); r.selectNodeContents(n); return r.getClientRects().length; }).join(); })()`), '1,1');
      await drag(e, -350);
      assert.equal(await lines(e, '.csub .link', ref), 1, 'com o painel largo, a referência sai numa linha só');
      // relação selecionada e várias tabelas selecionadas usam o mesmo painel
      await e.page.locator('#sidesplit').dblclick();
      for (const op of [{ op: 'select-rel', index: 0 }, { op: 'select', name: LONG }]) {
        await e.state(op);
        assert.deepEqual(await problems(e), [], JSON.stringify(op));
      }
      await e.state({ op: 'select', name: 'checkoutorder', add: true });
      assert.deepEqual(await problems(e), [], 'várias tabelas');
    }));

  it('arrastar a divisória muda a largura (com limites) e avisa a extensão ao soltar; duplo clique volta ao padrão', () =>
    withErd(async (e) => {
      assert.equal((await e.state()).side.width, 320);
      const stage = async () => (await e.page.locator('#stage').boundingBox()).width;
      const before = await stage();
      assert.equal((await drag(e, -200)).side.width, 520);
      assert.equal(await stage(), before - 200, 'o diagrama cede o espaço');
      assert.deepEqual((await e.sent('side-width')).map((m) => m.width), [520], 'uma vez só, ao soltar');
      assert.equal((await drag(e, 700)).side.width, 220, 'mínimo');
      assert.equal((await drag(e, -1000)).side.width, 825, 'máximo: 75% da aba');
      await e.page.locator('#sidesplit').click();
      assert.deepEqual((await e.sent('side-width')).map((m) => m.width), [520, 220, 825], 'só clicar não grava nada');
      await e.page.locator('#sidesplit').dblclick();
      assert.equal((await e.state()).side.width, 320);
      assert.equal((await e.sent('side-width')).at(-1)!.width, undefined, 'sem largura: volta ao padrão também na extensão');
    }));

  it('abre com a largura guardada; a janela estreita encolhe o painel sem esquecer a escolha; sem painel não há divisória', () =>
    withErd(async (e) => {
      assert.equal((await e.state()).side.width, 600);
      await e.page.setViewportSize({ width: 600, height: 700 });
      await e.page.waitForFunction('document.getElementById("side").offsetWidth === 450');
      await e.page.setViewportSize({ width: 1100, height: 700 });
      await e.page.waitForFunction('document.getElementById("side").offsetWidth === 600');
      assert.deepEqual(await e.sent('side-width'), []);
      assert.equal(await e.page.locator('#sidesplit').isVisible(), true);
      await e.state({ op: 'select' });
      assert.equal(await e.page.locator('#sidesplit').isVisible(), false);
      const st = await e.state({ op: 'select', name: LONG });
      assert.equal(st.side.width, 600, 'outra tabela: a mesma largura');
    }, { sideWidth: 600 }));
});
