// Páginas na grade das saídas de notebook (DBaserGrid.mount com `features.page`), no navegador de verdade: só a página atual é desenhada,
// os botões andam e param nas pontas, o tamanho da página muda (e vira preferência), ordenar volta à 1ª página, buscar e navegar com o
// teclado levam à página da linha, editar e inserir funcionam numa página que não é a primeira, e sem `page` a grade rola como sempre.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { available, launch, openMount, result, RC, type MountPage, type S } from './harness';

const avail = available();
if (!avail.ok) console.log(`  ↷ testes de páginas da grade pulados: ${avail.why}`);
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

const click = (p: MountPage, name: string, id: string) => p.inGrid(name, `G.querySelector('#${id}').click()`);
const paging = async (p: MountPage, name: string): Promise<S> => (await p.state(name)).paging;
const EDIT = {
  table: { path: ['public', 'users'], label: 'public.users' },
  primaryKey: ['id'],
  columns: [
    { name: 'id', column: 'id', type: 'integer', family: 'int', nullable: false, pk: true, auto: true, editable: false },
    { name: 'name', column: 'name', type: 'text', family: 'text', nullable: false, pk: false, auto: false, editable: true },
    { name: 'email', column: 'email', type: 'text', family: 'text', nullable: true, pk: false, auto: false, editable: true },
    { name: 'preco', column: 'preco', type: 'numeric(10,2)', family: 'decimal', nullable: true, pk: false, auto: false, editable: true },
    { name: 'extra', column: 'extra', type: 'jsonb', family: 'text', nullable: true, pk: false, auto: false, editable: true },
  ],
  canInsert: true,
  canDelete: true,
};

describe('páginas na grade das saídas de notebook', () => {
  it('10 por página: só a página é desenhada; ‹ › andam e param nas pontas; o texto diz onde está', { skip }, async () => {
    await withPage(async (p) => {
      await p.mount('g', { shadow: true, height: 340, features: { page: 10 } });
      await p.send('g', result(37));
      let pg = await paging(p, 'g');
      assert.deepEqual([pg.on, pg.page, pg.pages, pg.text], [true, 0, 4, '1–10 of 37']);
      assert.deepEqual(pg.drawn, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 'só as 10 linhas da página');
      assert.equal(await p.inGrid('g', "G.querySelector('#pgprev').disabled"), true);
      await click(p, 'g', 'pgnext');
      await click(p, 'g', 'pgnext');
      await click(p, 'g', 'pgnext');
      pg = await paging(p, 'g');
      assert.deepEqual([pg.page, pg.text, pg.drawn], [3, '31–37 of 37', [30, 31, 32, 33, 34, 35, 36]]);
      assert.equal(await p.inGrid('g', "G.querySelector('#pgnext').disabled"), true);
      // a altura da área das linhas é a de uma página (não a do resultado inteiro)
      assert.equal(await p.inGrid('g', "parseInt(G.querySelector('#sizer').style.height)"), 34 + 7 * 24);
    });
  });

  it('tamanho da página pelo menu (vira preferência); "sem páginas" volta a rolar; preferência da extensão muda também', { skip }, async () => {
    await withPage(async (p) => {
      await p.mount('g', { shadow: true, height: 340, features: { page: 10 } });
      await p.send('g', result(60));
      await click(p, 'g', 'pgnext'); // linhas 11–20
      await click(p, 'g', 'pgsize');
      const menu = (await p.state('g')).menu as string[];
      assert.ok(menu.includes('10 (on)') && menu.includes('25') && menu.some((m) => /No pages/.test(m)), menu.join(' | '));
      await p.inGrid('g', "[...G.querySelectorAll('#menu .item')].find((i) => i.textContent === '25').click()");
      let pg = await paging(p, 'g');
      assert.deepEqual([pg.pageSize, pg.page, pg.text], [25, 0, '1–25 of 60'], 'a linha que estava no topo (11) continua à vista');
      assert.deepEqual((await p.sent('g', 'pref')).at(-1), { type: 'pref', key: 'notebookPageSize', value: 25 });
      await p.send('g', { type: 'prefs', zebraRows: false, notebookPageSize: 0 });
      pg = await paging(p, 'g');
      assert.equal(pg.on, false);
      assert.equal(await p.inGrid('g', "G.querySelector('#pager').hidden"), true);
      assert.equal(await p.inGrid('g', "parseInt(G.querySelector('#sizer').style.height)"), 34 + 60 * 24);
    });
  });

  it('ordenar volta à 1ª página; buscar e Ctrl+End levam à página da linha', { skip }, async () => {
    await withPage(async (p) => {
      await p.mount('g', { shadow: true, height: 340, features: { page: 10 } });
      await p.send('g', result(37));
      await click(p, 'g', 'pgnext');
      await p.inGrid('g', `G.querySelector('.hcell[data-c="${RC.id}"] .name').click()`);
      let s = await p.state('g');
      assert.equal(s.paging.page, 0, 'ordenar volta à primeira página');
      assert.ok(s.csort.length > 0);
      // busca um e-mail que está na linha 33 (página 4)
      await p.inGrid('g', "G.querySelector('#findbtn').click()");
      await p.page.keyboard.type('_32@gmail');
      await p.page.keyboard.press('Enter');
      s = await p.state('g');
      assert.equal(s.paging.page, Math.floor(s.sel.r / 10), JSON.stringify(s.sel));
      assert.ok(s.paging.drawn.includes(s.sel.r));
      await p.page.keyboard.press('Escape');
      await p.inGrid('g', "G.querySelector('#scroll').focus()");
      await p.page.keyboard.press('Control+Home');
      assert.equal((await paging(p, 'g')).page, 0);
      await p.page.keyboard.press('Control+End');
      s = await p.state('g');
      assert.deepEqual([s.sel.r, s.paging.page], [36, 3]);
    });
  });

  it('editar numa página que não é a primeira e inserir uma linha (vai para a última página)', { skip }, async () => {
    await withPage(async (p) => {
      await p.mount('g', { shadow: true, height: 340, features: { page: 10 } });
      await p.send('g', result(25, {}));
      await p.send('g', { ...result(25), edit: EDIT });
      await click(p, 'g', 'pgnext');
      const box = await p.inGrid<{ x: number; y: number; width: number; height: number }>(
        'g',
        `(() => { const r = G.querySelector('.cell[data-r="12"][data-c="${RC.name}"]').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`,
      );
      await p.page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
      await p.page.keyboard.press('Control+A');
      await p.page.keyboard.type('trocado');
      await p.page.keyboard.press('Enter');
      let s = await p.state('g');
      assert.deepEqual(s.edits, [[12, [['name', 'trocado']]]]);
      assert.equal(s.paging.page, 1);
      await click(p, 'g', 'add');
      s = await p.state('g');
      assert.equal(s.inserts, 1);
      assert.equal(s.paging.page, 2, 'a linha nova está na última página');
      assert.ok(s.paging.drawn.includes(25));
    });
  });

  it('sem `page` (painel de resultados): a grade rola como sempre, sem barra de páginas', { skip }, async () => {
    await withPage(async (p) => {
      await p.mount('g', { shadow: true, height: 340 });
      await p.send('g', result(37));
      const pg = await paging(p, 'g');
      assert.equal(pg.on, false);
      assert.equal(await p.inGrid('g', "G.querySelector('#pager').hidden"), true);
      assert.equal(await p.inGrid('g', "parseInt(G.querySelector('#sizer').style.height)"), 34 + 37 * 24);
    });
  });
});
