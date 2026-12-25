// Filtro por coluna (o funil do cabeçalho) no navegador de verdade: a lista de valores com caixa de texto (expressão regular), as marcas,
// "Selecionar todos"/"Limpar", o que acompanha a grade (contador, cópia, exportação, ordenação, busca, páginas), o que o filtro não pode
// fazer (perder alterações pendentes, esconder linhas de outra consulta) e onde a lista aparece. As regras puras estão em gridlogic.unit.ts.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { available, launch, openGrid, openMount, result, table, RC, TC, type Grid, type MountPage, type S } from './harness';

const avail = available();
if (!avail.ok) console.log(`  ↷ testes do filtro por coluna pulados: ${avail.why}`);
const skip = avail.ok ? false : 'sem navegador/driver';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let browser: any;
before(async () => {
  if (avail.ok) browser = await launch(avail.exe);
});
after(async () => {
  await browser?.close();
});

async function withGrid(fn: (g: Grid) => Promise<void>, size?: { width: number; height: number }): Promise<void> {
  const g = await openGrid(browser, size);
  g.page.setDefaultTimeout(5000);
  try {
    await fn(g);
    assert.deepEqual(g.errors, [], 'a página não pode ter erros de JavaScript');
  } finally {
    await g.close();
  }
}
const ready = async (g: Grid, msg: unknown) => {
  await g.send(msg);
  await g.page.waitForSelector('.cell[data-r="3"]');
};
const funnel = (g: Grid, c: number) => g.page.locator(`.funnel[data-c="${c}"]`);
const option = (g: Grid, text: string) => g.page.locator('.fopt', { has: g.page.locator('.ft', { hasText: new RegExp('^' + text.replace(/[()]/g, '\\$&') + '$') }) });
const link = (g: Grid, text: string) => g.page.locator('.colfilter button', { hasText: text });
/** Digita e espera a grade acompanhar (ela aguarda a pessoa parar de digitar). */
const type = async (g: Grid, text: string) => {
  await g.page.keyboard.type(text);
  await g.page.waitForTimeout(200);
};
const names = async (g: Grid) => (await g.state()).shown.map((r: string[]) => r[RC.name]);
const boxOf = async (g: Grid) => (await g.state()).filterBox as { col: string; q: string; count: string; shown: [string | null, number, boolean][]; hi: number } | null;

describe('filtro por coluna: a lista', { skip }, () => {
  it('o funil abre a lista com todos os valores marcados, em ordem e com a contagem; não ordena nem arrasta a coluna', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await funnel(g, RC.name).click();
      assert.deepEqual(await boxOf(g), { col: 'name', q: '', count: '4 values', shown: [['ana', 10, true], ['beto', 10, true], ['claudio', 10, true], ['edson', 10, true]], hi: -1 });
      const s = await g.state();
      assert.deepEqual([s.csort, s.rows, s.filters, s.unfilter], [[], 40, [], false], 'abrir não muda nada');
      assert.equal(await g.page.evaluate("document.activeElement.closest('.colfilter') !== null && document.activeElement.tagName"), 'INPUT', 'pronta para digitar');
      assert.deepEqual(await g.page.locator('.fopt .fn').allTextContents(), ['10', '10', '10', '10']);
      await funnel(g, RC.name).click();
      assert.equal(await boxOf(g), null, 'o mesmo funil fecha');
      await funnel(g, RC.name).click();
      await funnel(g, RC.preco).click();
      assert.deepEqual([(await boxOf(g))!.col, await g.page.locator('.colfilter').count()], ['preco', 1], 'o de outra coluna troca');
      assert.deepEqual((await boxOf(g))!.shown.slice(0, 3).map((v) => v[0]), ['0.50', '7.85', '15.20'], 'números em ordem de valor');
    }));

  it('digitar filtra a lista por expressão regular e a grade acompanha na hora; o funil e o contador mostram; "Limpar filtros" tira', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await funnel(g, RC.name).click();
      await type(g, '^a|O$');
      const b = (await boxOf(g))!;
      assert.deepEqual([b.count, b.shown.map((v) => v[0])], ['3 of 4', ['ana', 'beto', 'claudio']]);
      let s = await g.state();
      assert.deepEqual([s.rows, s.loaded, s.limit.stats], [30, 40, '30 of 40 rows · 3 ms']);
      assert.ok(!s.shown.some((r: string[]) => r[RC.name] === 'edson'));
      await g.page.keyboard.press('Enter');
      s = await g.state();
      assert.deepEqual([s.filterBox, s.filters], [null, [['name', '^a|O$', false, []]]], 'Enter fecha e o filtro fica');
      assert.equal(await funnel(g, RC.name).getAttribute('class'), 'funnel on');
      assert.equal(await funnel(g, RC.name).getAttribute('title'), 'Filtered: ^a|O$');
      assert.equal(await g.page.evaluate("document.activeElement.id"), 'scroll', 'o foco volta para a grade');
      const clear = g.page.getByRole('button', { name: 'Clear filters' });
      assert.match(await clear.getAttribute('title'), /Filtered columns: name$/);
      await clear.click();
      s = await g.state();
      assert.deepEqual([s.rows, s.filters, s.limit.stats, await clear.isVisible()], [40, [], '40 rows · 3 ms', false]);
      assert.equal(await funnel(g, RC.name).getAttribute('class'), 'funnel');
    }));

  it('como no exemplo: digita, "Limpar", marca um; depois procura outro e soma', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await funnel(g, RC.name).click();
      await type(g, 'an');
      await link(g, 'Clear').click();
      let s = await g.state();
      assert.deepEqual([s.rows, s.filterBox.q, s.filterBox.shown], [40, 'an', [['ana', 10, false]]], 'nada marcado: nada escondido, e o texto continua');
      await option(g, 'ana').click();
      s = await g.state();
      assert.deepEqual([s.rows, new Set(await names(g))], [10, new Set(['ana'])]);
      await g.page.keyboard.press('Control+a');
      await type(g, 'eds');
      s = await g.state();
      assert.deepEqual([s.rows, s.filterBox.shown], [10, [['edson', 10, false]]], 'a busca não mexe no que já está marcado');
      await option(g, 'edson').click();
      assert.deepEqual([(await g.state()).rows, new Set(await names(g))], [20, new Set(['ana', 'edson'])]);
      await g.page.mouse.click(700, 300); // fora
      s = await g.state();
      assert.deepEqual([s.filterBox, s.filters], [null, [['name', '', true, ['ana', 'edson']]]]);
      assert.equal(await funnel(g, RC.name).getAttribute('title'), 'Filtered: ana, edson');
      await funnel(g, RC.name).click();
      assert.deepEqual((await boxOf(g))!.shown, [['ana', 10, true], ['edson', 10, true], ['beto', 10, false], ['claudio', 10, false]], 'reabre com os escolhidos primeiro');
      await link(g, 'Select all').click();
      assert.deepEqual([(await g.state()).rows, (await boxOf(g))!.shown.every((v) => v[2])], [40, true]);
    }));

  it('desmarcar tira só aquele valor; desmarcar o último mostra tudo de novo', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await funnel(g, RC.extra).click();
      assert.deepEqual((await boxOf(g))!.shown.at(-1), [null, 14, true], 'NULL no fim');
      await type(g, 'null');
      await option(g, 'NULL').click(); // o único listado
      let s = await g.state();
      assert.deepEqual([s.rows, s.filterBox.shown], [40, [[null, 14, false]]]);
      await link(g, 'Select all').click();
      assert.equal((await g.state()).rows, 14, 'só os NULL');
      await g.page.keyboard.press('Control+a');
      await g.page.keyboard.press('Delete');
      await g.page.waitForTimeout(200);
      assert.equal((await g.state()).rows, 40);
      await g.state({ op: 'colFilter', col: 'extra', tick: ['NULL'], close: true });
      s = await g.state();
      assert.deepEqual([s.rows, s.filters, await funnel(g, RC.extra).getAttribute('title')], [26, [['extra', '', false, [null]]], 'Filtered: except NULL']);
    }));

  it('teclado: setas andam na lista e Enter marca; Esc fecha e mantém; depois de "Limpar", texto + Enter fica com o que a busca achou', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await funnel(g, RC.name).click();
      for (const k of ['ArrowDown', 'ArrowDown', 'Enter']) await g.page.keyboard.press(k);
      let s = await g.state();
      assert.deepEqual([s.filterBox.hi, s.filterBox.shown[1], s.rows], [1, ['beto', 10, false], 30]);
      await g.page.keyboard.press('Escape');
      s = await g.state();
      assert.deepEqual([s.filterBox, s.rows], [null, 30]);
      await funnel(g, RC.name).click();
      await link(g, 'Clear').click();
      await type(g, 'o$');
      assert.equal((await g.state()).rows, 40);
      await g.page.keyboard.press('Enter');
      s = await g.state();
      assert.deepEqual([s.filterBox, s.rows, s.filters], [null, 20, [['name', 'o$', false, []]]]);
      await funnel(g, RC.name).click();
      await g.page.keyboard.press('End');
      await g.page.keyboard.type('X'); // Enter antes de a grade acompanhar: o que foi digitado vale
      await g.page.keyboard.press('Enter');
      assert.deepEqual((await g.state()).filters, [['name', 'o$X', false, []]]);
    }));

  it('texto que não é expressão regular vale como texto; vazio tem nome próprio; nenhum valor diz isso', () =>
    withGrid(async (g) => {
      const rows = [['C++', 1], ['C', 2], ['', 3], ['São Paulo', 4], ['<b>x</b>', 5]];
      await ready(g, { type: 'result', title: 'x', result: { columns: [{ name: 'v', type: 'text' }, { name: 'n', type: 'int' }], rows, rowCount: 5, durationMs: 1, truncated: false } });
      await funnel(g, 0).click();
      assert.deepEqual(await g.page.locator('.fopt .ft').allTextContents(), ['(empty)', '<b>x</b>', 'C', 'C++', 'São Paulo']);
      await type(g, 'c++');
      assert.deepEqual((await g.state()).shown.map((r: string[]) => r[1]), ['1']);
      await g.page.keyboard.press('Control+a');
      await type(g, 'sao');
      assert.deepEqual((await g.state()).shown.map((r: string[]) => r[1]), ['4']);
      await g.page.keyboard.press('Control+a');
      await type(g, 'zzz');
      const s = await g.state();
      assert.deepEqual([await g.page.locator('.fnone').innerText(), s.rows, s.note], ['No value matches.', 0, 'No loaded row matches the column filters.']);
      assert.equal(await funnel(g, 0).isVisible(), true, 'o cabeçalho continua lá para desfazer');
    }));

  it('coluna com 50 mil valores diferentes: desenha só os que estão à vista, rola até o fim e responde rápido', () =>
    withGrid(async (g) => {
      await g.page.evaluate(`window.postMessage({ type: 'result', title: 'x', result: { columns: [{ name: 'code', type: 'text' }], rows: Array.from({ length: 50000 }, (_, i) => ['c' + String(i).padStart(5, '0')]), rowCount: 50000, durationMs: 1, truncated: false } }, '*')`);
      await g.page.waitForSelector('.cell[data-r="3"]');
      const t0 = Date.now();
      await funnel(g, 0).click();
      await g.page.waitForSelector('.fopt');
      const opened = Date.now() - t0;
      assert.ok((await g.page.locator('.fopt').count()) < 30);
      await g.page.evaluate("document.querySelector('.flist').scrollTop = 1e7");
      await option(g, 'c49999').click();
      let s = await g.state();
      assert.deepEqual([s.rows, s.filterBox.count], [49999, '50,000 values']);
      const t1 = Date.now();
      await type(g, '9{4}$');
      s = await g.state();
      assert.deepEqual([s.rows, s.filterBox.count], [4, '5 of 50,000'], 'o desmarcado continua fora');
      assert.ok(opened < 3000 && Date.now() - t1 < 3000, `abrir ${opened} ms, digitar ${Date.now() - t1} ms`);
    }));
});

describe('filtro por coluna: junto com o resto da grade', { skip }, () => {
  it('duas colunas: a segunda lista só os valores das linhas que passaram na primeira; o menu do cabeçalho abre e tira um filtro', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await g.state({ op: 'colFilter', col: 'name', q: '^ana$', close: true });
      await funnel(g, RC.id).click();
      assert.deepEqual((await boxOf(g))!.shown.slice(0, 3).map((v) => v[0]), ['1', '5', '9']);
      await type(g, '^.$');
      assert.deepEqual((await g.state()).shown.map((r: string[]) => r[0]), ['1', '5', '9']);
      await g.page.keyboard.press('Escape');
      await g.page.locator(`.hcell[data-c="${RC.name}"]`).click({ button: 'right', position: { x: 20, y: 10 } });
      const items = g.page.locator('#menu .item');
      assert.ok((await items.allTextContents()).includes('Filter this column…'));
      await items.filter({ hasText: 'Clear the filter of this column' }).click();
      let s = await g.state();
      assert.deepEqual([s.rows, s.filters.map((f: unknown[]) => f[0])], [9, ['id']]);
      await g.page.locator(`.hcell[data-c="${RC.name}"]`).click({ button: 'right', position: { x: 20, y: 10 } });
      assert.match((await items.filter({ hasText: 'Clear the filter of this column' }).getAttribute('class'))!, /disabled/);
      await items.filter({ hasText: 'Filter this column…' }).click();
      s = await g.state();
      assert.equal(s.filterBox.col, 'name');
    }));

  it('ordenar, copiar tudo, selecionar tudo, buscar e exportar valem para as linhas filtradas; a célula ativa continua na mesma linha', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await g.page.locator(`.cell[data-r="7"][data-c="${RC.name}"]`).click(); // edson, id 8
      await g.state({ op: 'colFilter', col: 'name', q: 'edson', close: true });
      let s = await g.state();
      assert.deepEqual([s.sel, s.shown[s.sel.r][0]], [{ r: 1, col: 'name' }, '8']);
      await g.state({ op: 'headerClick', col: 'id' });
      await g.state({ op: 'headerClick', col: 'id' });
      s = await g.state();
      assert.deepEqual(s.shown.slice(0, 3).map((r: string[]) => r[0]), ['40', '36', '32']);
      await g.page.locator('#copy').click();
      const copied = (await g.sent('copy')).at(-1)!.text as string;
      assert.deepEqual([copied.split('\n').length, copied.split('\n')[1]!.split('\t')[0]], [11, '40'], 'cabeçalho e as 10 linhas');
      await g.page.locator('.hcell.rn').click();
      assert.match((await g.state()).selbar.text, /^50 cells \(10 × 5\)/);
      await g.state({ op: 'find', q: '@gmail' });
      assert.equal((await g.state()).find.hits, 10);
      await g.state({ op: 'findClose' });
      await g.page.locator('#export').click();
      const view = (await g.sent('export')).at(-1)!.view;
      assert.deepEqual([view.of, view.perm], [40, [39, 35, 31, 27, 23, 19, 15, 11, 7, 3]]);
      assert.deepEqual((await g.sent('view')).at(-1)!.view.perm, view.perm, 'o comando "Exportar resultado" também sabe');
      await g.page.getByRole('button', { name: 'Clear filters' }).click();
      s = await g.state();
      assert.deepEqual([s.rows, s.csort.length, 'of' in (await g.sent('view')).at(-1)!.view], [40, 1, false], 'a ordenação fica');
    }));

  it('a mesma consulta de novo mantém o filtro (e uma lista aberta); outra consulta, mesmo com colunas iguais, começa sem ele', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await funnel(g, RC.name).click();
      await type(g, 'be');
      await g.send(result(20));
      let s = await g.state();
      assert.deepEqual([s.rows, s.loaded, s.filterBox.q, s.filterBox.shown], [5, 20, 'be', [['beto', 5, true]]], 'chegaram linhas novas: a lista fica aberta e se atualiza');
      await g.page.keyboard.press('Enter');
      await g.send({ type: 'running', title: 'query' });
      await g.send(result(40));
      assert.equal((await g.state()).rows, 10);
      await g.send({ ...result(40), fresh: true });
      s = await g.state();
      assert.deepEqual([s.rows, s.filters, s.unfilter], [40, [], false]);
      await g.state({ op: 'colFilter', col: 'name', q: 'be', close: true });
      const other = result(8);
      other.result.columns[0] = { name: 'codigo', type: 'integer' };
      await g.send(other);
      assert.deepEqual([(await g.state()).rows, (await g.state()).filters], [8, []]);
    }));

  it('trocar de resultado com a lista aberta não quebra: outras colunas, erro e comando sem tabela fecham', () =>
    withGrid(async (g) => {
      for (const next of [
        { type: 'result', title: 'x', result: { columns: [{ name: 'so_uma', type: 'text' }], rows: [['a'], ['b']], rowCount: 2, durationMs: 1, truncated: false } },
        { type: 'error', title: 'x', message: 'falhou' },
        { type: 'result', title: 'x', result: { columns: [], rows: [], rowCount: 0, durationMs: 1, truncated: false, message: 'ok' } },
      ]) {
        await ready(g, result(40));
        await funnel(g, RC.extra).click();
        await g.page.keyboard.type('k'); // ainda sem a grade ter acompanhado
        await g.send(next);
        await g.page.waitForTimeout(180);
        const s = await g.state();
        assert.deepEqual([s.filterBox, await g.page.locator('.colfilter').count()], [null, 0]);
      }
    }));

  it('resultado cortado no limite: a nota e a lista dizem que o filtro vale para as linhas carregadas', () =>
    withGrid(async (g) => {
      await ready(g, { ...result(40, { truncated: true }), limit: { rows: 40, all: false } });
      await funnel(g, RC.name).click();
      assert.equal(await g.page.locator('.fpart').innerText(), 'Filters the loaded rows. There are more in the database.');
      await type(g, 'ana');
      const s = await g.state();
      assert.match(s.note, /The column filters apply only to these rows\.$/);
      assert.deepEqual([s.limit.stats, s.limit.more], ['10 of 40+ rows · 3 ms', true]);
    }));
});

describe('filtro por coluna: aba de dados', { skip }, () => {
  it('filtra a página carregada, sem pedir nada ao servidor; vale nas outras páginas; o rodapé da lista explica', () =>
    withGrid(async (g) => {
      await ready(g, table(12, { hasNext: true }));
      const loads = (await g.sent('load')).length;
      await funnel(g, TC.name).click();
      assert.match(await g.page.locator('.fpart').innerText(), /^Filters the rows of this page\. For the whole table, use the filter above the grid\.$/);
      await type(g, 'beto');
      let s = await g.state();
      assert.deepEqual([s.rows, s.limit.stats, (await g.sent('load')).length], [3, '3 of 12 rows · 3 ms', loads]);
      assert.equal(await g.page.locator('#pageinfo').innerText(), 'rows 1–12', 'a página continua sendo a mesma');
      await g.page.keyboard.press('Enter');
      const page2 = table(12, { page: 1 });
      page2.result.rows = page2.result.rows.map((r) => [r[0], 'zeca', ...r.slice(2)]);
      await g.send(page2);
      s = await g.state();
      assert.deepEqual([s.rows, s.note], [0, 'No loaded row matches the column filters.']);
      await g.page.locator('#export').click();
      assert.deepEqual((await g.sent('export')).at(-1)!.view.of, 12);
      await g.page.getByRole('button', { name: 'Clear filters' }).click();
      s = await g.state();
      assert.deepEqual([s.rows, s.note, s.limit.stats], [12, '', '3 ms']);
    }));

  it('editar uma linha filtrada muda a linha certa; com alterações pendentes o filtro não abre nem sai (elas são guardadas pela posição)', () =>
    withGrid(async (g) => {
      await ready(g, table());
      await g.state({ op: 'colFilter', col: 'name', q: 'edson', close: true });
      const b = await g.box(1, TC.email); // a 2ª "edson": id 9
      await g.page.mouse.dblclick(b.x + 30, b.y + 12);
      await g.page.keyboard.press('Control+a');
      await g.page.keyboard.type('novo@x.com');
      await g.page.keyboard.press('Enter');
      await funnel(g, TC.id).click();
      let s = await g.state();
      assert.deepEqual([s.filterBox, s.note, s.edits.length], [null, 'Save or discard the changes before filtering.', 1]);
      await g.page.getByRole('button', { name: 'Clear filters' }).click();
      assert.equal((await g.state()).rows, 3, 'nem tirar');
      await g.page.locator('#save').click();
      assert.deepEqual((await g.sent('commit')).at(-1)!.changes.updates, [{ key: { id: 9 }, set: { email: 'novo@x.com' } }]);
      await g.send({ ...table(), keepScroll: true, notice: '1 change saved.', noticeLevel: 'info' });
      s = await g.state();
      assert.deepEqual([s.rows, s.note], [3, '1 change saved.'], 'depois de salvar o filtro continua');
      await funnel(g, TC.id).click();
      assert.equal((await boxOf(g))!.col, 'id');
    }));
});

describe('filtro por coluna: onde a lista aparece', { skip }, () => {
  const inside = async (g: Grid) => {
    const b = (await g.page.locator('.colfilter').boundingBox())!, r = (await g.page.locator('.dbgrid').boundingBox())!;
    return b.x >= r.x && b.y >= r.y && b.x + b.width <= r.x + r.width + 0.5 && b.y + b.height <= r.y + r.height + 0.5;
  };
  it('embaixo do cabeçalho da coluna; na última coluna e numa grade baixa ou estreita, dentro dela', async () => {
    for (const size of [{ width: 1100, height: 560 }, { width: 700, height: 200 }, { width: 260, height: 170 }]) {
      await withGrid(async (g) => {
        await ready(g, result(40));
        for (const col of ['id', 'extra']) {
          await g.state({ op: 'select', r: 0, col });
          await g.page.keyboard.press('Escape');
          await g.page.evaluate(`document.getElementById('scroll').scrollLeft = ${col === 'id' ? 0 : 9999}`);
          await funnel(g, RC[col as 'id' | 'extra']).click();
          assert.equal(await inside(g), true, `${col} em ${size.width}×${size.height}`);
          assert.ok((await g.page.locator('.flist').boundingBox())!.height >= 22, 'pelo menos um valor à vista');
          if (size.height > 500) {
            const h = (await g.page.locator(`.hcell[data-c="${RC[col as 'id' | 'extra']}"]`).boundingBox())!, b = (await g.page.locator('.colfilter').boundingBox())!;
            assert.ok(Math.abs(b.y - (h.y + h.height)) <= 2 && b.x <= h.x + 1, 'colada no cabeçalho');
          }
          await g.page.keyboard.press('Escape');
        }
      }, size);
    }
  });

  it('com poucos valores a lista encolhe e a caixa de texto não sai do lugar; rolar para o lado leva a lista junto', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await funnel(g, RC.email).click();
      const y = (await g.page.locator('.colfilter input').boundingBox())!.y, tall = (await g.page.locator('.colfilter').boundingBox())!.height;
      await type(g, 'ana_0');
      const after = (await g.page.locator('.colfilter').boundingBox())!;
      assert.deepEqual([(await g.page.locator('.colfilter input').boundingBox())!.y, after.height < tall - 40], [y, true]);
      await g.page.evaluate("document.getElementById('scroll').scrollLeft = 60");
      await g.page.waitForTimeout(80);
      assert.ok(Math.abs((await g.page.locator('.colfilter').boundingBox())!.x - (after.x - 60)) <= 1);
      await g.page.evaluate("document.getElementById('scroll').scrollLeft = 0");
    }, { width: 700, height: 230 }));

  it('saída de notebook baixa, com páginas: a saída cresce para a lista caber e volta ao fechar; clicar fora da saída fecha', async () => {
    const p: MountPage = await openMount(browser);
    try {
      await p.mount('g', { shadow: true, height: 150, grow: true, features: { page: 10 } });
      await p.mount('h', { shadow: true, height: 150 });
      await p.send('g', result(37));
      await p.send('h', result(5));
      await p.inGrid('g', `G.querySelector('.funnel[data-c="${RC.id}"]').click()`);
      let menus = await p.menus('g');
      assert.ok(menus.at(-1)![0] && menus.at(-1)![1] > 300, `pediu ${menus.at(-1)}`);
      assert.equal(await p.inGrid('g', "G.querySelector('.colfilter').getBoundingClientRect().bottom <= G.getBoundingClientRect().bottom"), true);
      const s: S = await p.state('g', { op: 'colFilter', col: 'name', q: 'a' });
      assert.deepEqual([s.rows, s.paging.text, s.paging.pages], [19, '1–10 of 19', 2]);
      await p.page.mouse.click(300, 5); // fora das duas grades
      assert.equal((await p.state('g')).filterBox, null);
      menus = await p.menus('g');
      assert.equal(menus.at(-1)![0], false, 'devolveu o espaço');
      assert.deepEqual([(await p.state('g')).rows, (await p.state('h')).rows], [19, 5], 'cada grade com o seu filtro');
      await p.state('g', { op: 'colFilter', col: 'name', q: 'b' });
      await p.dispose('g');
      assert.deepEqual(p.errors, [], 'desmontar com a lista aberta não deixa nada para trás');
    } finally {
      await p.close();
    }
  });
});
