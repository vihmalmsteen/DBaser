// "Espiar registro": o ícone de relacionamento nas células de chave estrangeira e os painéis flutuantes com a linha apontada, no navegador de
// verdade (mouse e teclado reais). A "extensão" é o teste: ele responde `peek` com `peek:result` e confere o que a página mandou.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { available, launch, openGrid, table, TC, type Grid, type S } from './harness';

const avail = available();
if (!avail.ok) console.log(`  ↷ testes de "espiar registro" no navegador pulados: ${avail.why}`);
const skip = avail.ok ? false : 'sem navegador/driver';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let browser: any;
before(async () => {
  if (avail.ok) browser = await launch(avail.exe);
});
after(async () => {
  await browser?.close();
});

type Size = { width: number; height: number };
async function withGrid(fn: (g: Grid) => Promise<void>, size?: Size): Promise<void> {
  const g = await openGrid(browser, size);
  try {
    await fn(g);
    assert.deepEqual(g.errors, [], 'a página não pode ter erros de JavaScript');
  } finally {
    await g.close();
  }
}

/** A aba de dados de `users` com `qty` apontando para `public.itens(id)` (uma chave estrangeira simples). */
const FK = { columns: ['qty'], label: 'public.itens(id)', refTable: 'public.itens', refColumns: ['id'] };
const ready = async (g: Grid, over: S = {}, n = 12) => {
  await g.send(table(n, { fks: [FK], ...over }));
  await g.page.waitForSelector('.cell[data-r="3"]');
};
const cell = (g: Grid, r: number, c: number) => g.page.locator(`.cell[data-r="${r}"][data-c="${c}"]`);
const icon = (g: Grid, r: number, c: number) => g.page.locator(`.cell[data-r="${r}"][data-c="${c}"] .fkgo`);
const hover = async (g: Grid, r: number, c: number) => {
  // depois de ajustar a coluna a página redesenha: a célula pode sumir entre achá-la e medi-la, então repete até medir
  let b: { x: number; y: number; width: number; height: number } | null = null;
  for (let i = 0; i < 40 && !b; i++) {
    await cell(g, r, c).waitFor({ state: 'visible' });
    b = await cell(g, r, c).boundingBox();
    if (!b) await g.page.waitForTimeout(25);
  }
  assert.ok(b, 'a célula está na tela');
  await g.page.mouse.move(b.x + 12, b.y + b.height / 2);
};
/** Passa o mouse na célula e clica no ícone dela. */
const clickIcon = async (g: Grid, r: number, c: number) => {
  await hover(g, r, c);
  await icon(g, r, c).waitFor({ state: 'visible' }); // o ícone aparece quando o navegador processa o hover (com a máquina ocupada demora)
  const b = (await icon(g, r, c).boundingBox())!;
  await g.page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
};
const peekMsgs = async (g: Grid) => g.sent('peek');

/** A resposta da extensão: o registro de `itens` (que tem uma chave estrangeira para `categorias`). */
const result = (id: number, over: S = {}): S => ({
  type: 'peek:result', id, title: 'public.itens',
  columns: [{ name: 'id', type: 'integer', pk: true, fk: [] }, { name: 'nome', type: 'text', pk: false, fk: [] }, { name: 'categoria_id', type: 'integer', pk: false, fk: [0] }, { name: 'preco', type: 'numeric(10,2)', pk: false, fk: [] }],
  fks: [{ columns: ['categoria_id'], label: 'public.categorias(id)', refTable: 'public.categorias', refColumns: ['id'] }],
  rows: [[10, 'Caneta azul', 7, '3.50']], more: false, durationMs: 4, ...over,
});
const panel = (g: Grid, id: number) => g.page.locator(`.pk[data-id="${id}"]`);

describe('espiar registro: o ícone da chave estrangeira', { skip }, () => {
  it('só aparece em célula de chave estrangeira com valor, e só com o mouse em cima ou a célula selecionada', () =>
    withGrid(async (g) => {
      await ready(g);
      // 12 linhas: qty é NULL na linha 4 e na 9; as outras têm valor
      assert.equal(await g.page.locator('.cell .fkgo').count(), 10, 'um ícone por célula FK com valor (nenhum nas NULL nem em outras colunas)');
      assert.equal(await icon(g, 4, TC.qty).count(), 0, 'sem valor, sem ícone');
      assert.equal(await icon(g, 1, TC.name).count(), 0, 'coluna que não é chave estrangeira não tem');
      assert.equal(await icon(g, 1, TC.qty).isVisible(), false, 'escondido enquanto o mouse não está na célula');
      await hover(g, 1, TC.qty);
      assert.equal(await icon(g, 1, TC.qty).isVisible(), true, 'aparece com o mouse na célula');
      assert.equal(await icon(g, 2, TC.qty).isVisible(), false);
      await g.page.mouse.move(5, 5);
      assert.equal(await icon(g, 1, TC.qty).isVisible(), false);
      await cell(g, 2, TC.qty).click();
      await g.page.mouse.move(5, 5);
      assert.equal(await icon(g, 2, TC.qty).isVisible(), true, 'a célula selecionada mostra o ícone mesmo sem o mouse');
    }));

  it('a dica do ícone é a consulta equivalente (números sem aspas, texto com aspas escapadas)', () =>
    withGrid(async (g) => {
      await ready(g);
      assert.equal(await icon(g, 1, TC.qty).getAttribute('title'), 'Relationship: select * from public.itens where id = 10\nClick to peek at the record');
      const s = await g.state();
      assert.deepEqual(s.fkIcons.slice(0, 2), [[0, 'qty', 'Relationship: select * from public.itens where id = 0\nClick to peek at the record'], [1, 'qty', 'Relationship: select * from public.itens where id = 10\nClick to peek at the record']]);
    }));

  it('o ícone nunca cobre o valor (coluna numérica alinhada à direita, mesmo ajustada ao conteúdo) e não muda a largura nem o texto da célula', () =>
    withGrid(async (g) => {
      await ready(g, { fks: [FK] });
      assert.equal(await cell(g, 1, TC.qty).innerText(), '10', 'o texto da célula continua só o valor');
      const w = (await cell(g, 1, TC.qty).boundingBox())!.width;
      /** Onde o texto da célula realmente está (o retângulo do trecho de texto, sem o preenchimento). */
      const textRight = (r: number) => g.page.evaluate(`(() => { const el = document.querySelector('.cell[data-r="${r}"][data-c="${TC.qty}"]'); const range = document.createRange(); range.selectNodeContents(el.firstChild); return range.getBoundingClientRect().right; })()`) as Promise<number>;
      const check = async (what: string) => {
        for (const r of [0, 1, 2, 3]) {
          await hover(g, r, TC.qty);
          await icon(g, r, TC.qty).waitFor({ state: 'visible' });
          const ic = (await icon(g, r, TC.qty).boundingBox())!;
          assert.ok((await textRight(r)) <= ic.x, `${what}: o valor da linha ${r} termina antes do ícone (${await textRight(r)} × ${ic.x})`);
        }
      };
      await check('largura automática');
      assert.equal((await cell(g, 1, TC.qty).boundingBox())!.width, w, 'passar o mouse não mexe na largura');
      // ajustar ao conteúdo (duplo clique na alça do cabeçalho) também conta com o espaço do ícone
      await g.state({ op: 'fitDbl', col: 'qty' });
      await check('ajustada ao conteúdo');
      // célula NULL da mesma coluna: o texto fica alinhado com os valores (mesmo recuo à direita)
      const nullRight = await g.page.evaluate(`(() => { const el = document.querySelector('.cell[data-r="4"][data-c="${TC.qty}"]'); const range = document.createRange(); range.selectNodeContents(el.firstChild); return Math.round(el.getBoundingClientRect().right - range.getBoundingClientRect().right); })()`);
      const valueRight = await g.page.evaluate(`(() => { const el = document.querySelector('.cell[data-r="3"][data-c="${TC.qty}"]'); const range = document.createRange(); range.selectNodeContents(el.firstChild); return Math.round(el.getBoundingClientRect().right - range.getBoundingClientRect().right); })()`);
      assert.equal(nullRight, valueRight, 'NULL e valor terminam no mesmo ponto');
    }));
});

describe('espiar registro: abrir, ler e fechar o painel', { skip }, () => {
  it('clicar no ícone seleciona a célula, pede o registro e mostra "Carregando…" logo abaixo da linha', () =>
    withGrid(async (g) => {
      await ready(g);
      await clickIcon(g, 1, TC.qty);
      assert.deepEqual((await g.state()).sel, { r: 1, col: 'qty' }, 'a célula também fica selecionada');
      assert.deepEqual((await peekMsgs(g)).map((m) => [m.from, m.index, m.values]), [[null, 0, [10]]]);
      const id = (await peekMsgs(g))[0]!.id as number;
      await panel(g, id).waitFor();
      assert.equal(await panel(g, id).locator('.pk-msg').innerText(), 'Loading…');
      assert.equal(await panel(g, id).locator('.pk-title').innerText(), 'public.itens');
      assert.equal(await panel(g, id).locator('.pk-filter').innerText(), 'id = 10');
      const row = (await cell(g, 1, TC.qty).boundingBox())!;
      const box = (await panel(g, id).boundingBox())!;
      assert.ok(Math.abs(box.y - (row.y + row.height)) <= 2, `o painel começa na base da linha (${box.y} × ${row.y + row.height})`);
    }));

  it('a resposta preenche o painel: colunas com tipo, o registro, rodapé; "Abrir na aba" e ✕ avisam a extensão', () =>
    withGrid(async (g) => {
      await ready(g);
      await clickIcon(g, 1, TC.qty);
      const id = (await peekMsgs(g))[0]!.id as number;
      await g.send(result(id));
      const p = (await g.state()).peeks[0];
      assert.deepEqual([p.status, p.title, p.filter], ['ready', 'public.itens', 'id = 10']);
      assert.deepEqual(p.columns, ['id', 'nome', 'categoria_id', 'preco']);
      assert.deepEqual(p.rows, [['10', 'Caneta azul', '7', '3.50']]);
      assert.equal(p.foot, '1 row · 4 ms');
      assert.equal(await panel(g, id).locator('th').nth(3).getAttribute('class'), 'num', 'coluna numérica alinhada à direita');
      assert.match((await panel(g, id).locator('th').nth(0).getAttribute('title')) ?? '', /integer · primary key/);
      await panel(g, id).locator('.pk-open').click();
      assert.deepEqual((await g.sent('peekOpen')).map((m) => m.id), [id]);
      await panel(g, id).locator('.pk-x').click();
      assert.equal(await panel(g, id).count(), 0);
      assert.deepEqual((await g.sent('peek:close')).map((m) => m.ids), [[id]]);
    }));

  it('registro que não existe (chave aponta para o nada) e erro de leitura viram aviso no painel', () =>
    withGrid(async (g) => {
      await ready(g);
      await clickIcon(g, 1, TC.qty);
      const id = (await peekMsgs(g))[0]!.id as number;
      await g.send(result(id, { rows: [] }));
      assert.match(await panel(g, id).locator('.pk-msg.warn').innerText(), /No record in public\.itens with id = 10\. The key points to a row that does not exist/);
      await clickIcon(g, 0, TC.qty); // uma linha acima do painel (o painel cobre as de baixo)
      const id2 = (await peekMsgs(g))[1]!.id as number;
      assert.equal(await panel(g, id).count(), 0, 'abrir outro da grade substitui o anterior');
      await g.send({ type: 'peek:error', id: id2, message: 'permission denied for table itens' });
      assert.equal(await panel(g, id2).locator('.pk-msg.err').innerText(), 'permission denied for table itens');
    }));

  it('uma resposta que chega depois de o painel ser fechado é ignorada', () =>
    withGrid(async (g) => {
      await ready(g);
      await clickIcon(g, 1, TC.qty);
      const id = (await peekMsgs(g))[0]!.id as number;
      await panel(g, id).locator('.pk-x').click();
      await g.send(result(id));
      assert.equal((await g.state()).peeks.length, 0);
    }));

  it('Esc fecha o painel (antes de qualquer outra coisa); Alt+F12 abre o da célula selecionada, e só se ela for chave estrangeira', () =>
    withGrid(async (g) => {
      await ready(g);
      await cell(g, 3, TC.name).click();
      await g.page.keyboard.press('Alt+F12');
      assert.equal((await peekMsgs(g)).length, 0, 'célula que não é chave estrangeira: nada');
      await cell(g, 3, TC.qty).click();
      await g.page.keyboard.press('Alt+F12');
      const [m] = await peekMsgs(g);
      assert.deepEqual([m!.from, m!.values], [null, [30]]);
      await g.send(result(m!.id as number));
      await g.page.keyboard.press('Escape');
      assert.equal((await g.state()).peeks.length, 0);
      assert.deepEqual((await g.state()).sel, { r: 3, col: 'qty' }, 'o Esc não desfez a seleção: só fechou o painel');
    }));

  it('o menu de contexto oferece "Espiar o registro referenciado" (desligado quando o valor é NULL)', () =>
    withGrid(async (g) => {
      await ready(g);
      let s = await g.state({ op: 'menu', r: 1, col: 'qty' });
      assert.ok(s.menu.includes('Peek at the referenced record: public.itens(id)'), JSON.stringify(s.menu));
      assert.ok(s.menu.indexOf('Peek at the referenced record: public.itens(id)') < s.menu.indexOf('Go to the referenced record: public.itens(id)'));
      await g.state({ op: 'menuClick', text: 'Peek at the referenced record: public.itens(id)' });
      assert.deepEqual((await peekMsgs(g)).map((m) => m.values), [[10]]);
      s = await g.state({ op: 'menu', r: 4, col: 'qty' });
      assert.ok(s.menu.includes('Peek at the referenced record: public.itens(id) (off)'), JSON.stringify(s.menu));
    }));
});

describe('espiar registro: o mesmo ícone abre e fecha', { skip }, () => {
  const OPEN_TIP = 'Relationship: select * from public.itens where id = 10\nClick to close the record panel';
  const CLOSED_TIP = 'Relationship: select * from public.itens where id = 10\nClick to peek at the record';

  it('clicar de novo no ícone fecha o painel; enquanto ele está aberto o ícone fica marcado e a dica diz que fecha', () =>
    withGrid(async (g) => {
      await ready(g);
      await clickIcon(g, 1, TC.qty);
      const id = (await peekMsgs(g))[0]!.id as number;
      await g.send(result(id));
      assert.equal(await icon(g, 1, TC.qty).getAttribute('class'), 'fkgo on');
      assert.equal(await icon(g, 1, TC.qty).getAttribute('title'), OPEN_TIP);
      await g.page.mouse.move(5, 5);
      assert.equal(await icon(g, 1, TC.qty).isVisible(), true, 'marcado, ele fica à vista mesmo sem o mouse em cima');
      await clickIcon(g, 1, TC.qty);
      const s = await g.state();
      assert.equal(s.peeks.length, 0, 'o segundo clique fechou');
      assert.deepEqual((await g.sent('peek:close')).map((m) => m.ids), [[id]], 'a extensão é avisada');
      assert.equal((await peekMsgs(g)).length, 1, 'não pediu o registro de novo');
      assert.equal(await icon(g, 1, TC.qty).getAttribute('class'), 'fkgo');
      assert.equal(await icon(g, 1, TC.qty).getAttribute('title'), CLOSED_TIP);
      await clickIcon(g, 1, TC.qty);
      assert.equal((await g.state()).peeks.length, 1, 'e um terceiro abre de novo');
      assert.equal((await peekMsgs(g)).length, 2);
    }));

  it('o ícone de outra linha troca o painel (não fecha); o da linha anterior deixa de estar marcado', () =>
    withGrid(async (g) => {
      await ready(g);
      await clickIcon(g, 1, TC.qty);
      const id = (await peekMsgs(g))[0]!.id as number;
      await g.send(result(id));
      await clickIcon(g, 0, TC.qty); // a linha de cima (a de baixo está coberta pelo painel)
      const s = await g.state();
      assert.equal(s.peeks.length, 1);
      assert.deepEqual([s.peeks[0].key, (await peekMsgs(g))[1]!.values], ['0:0', [0]]);
      assert.equal(await icon(g, 0, TC.qty).getAttribute('class'), 'fkgo on');
      assert.equal(await icon(g, 1, TC.qty).getAttribute('class'), 'fkgo');
    }));

  it('Alt+F12 também alterna; o menu de contexto só abre (não fecha o que já está aberto)', () =>
    withGrid(async (g) => {
      await ready(g);
      await cell(g, 3, TC.qty).click();
      await g.page.keyboard.press('Alt+F12');
      assert.equal((await g.state()).peeks.length, 1);
      await g.page.keyboard.press('Alt+F12');
      assert.equal((await g.state()).peeks.length, 0);
      await g.state({ op: 'menu', r: 3, col: 'qty' });
      await g.state({ op: 'menuClick', text: 'Peek at the referenced record: public.itens(id)' });
      await g.state({ op: 'menu', r: 3, col: 'qty' });
      await g.state({ op: 'menuClick', text: 'Peek at the referenced record: public.itens(id)' });
      assert.equal((await g.state()).peeks.length, 1, 'pelo menu, abre de novo (substitui)');
    }));

  it('dentro de um painel: o mesmo ícone abre e fecha o painel de dentro, sem mexer no de fora', () =>
    withGrid(async (g) => {
      await ready(g);
      await clickIcon(g, 1, TC.qty);
      const id = (await peekMsgs(g))[0]!.id as number;
      await g.send(result(id));
      const td = panel(g, id).locator('tbody td').nth(2);
      await td.hover();
      await td.locator('.fkgo').click();
      const id2 = (await peekMsgs(g))[1]!.id as number;
      await g.send(result(id2, { title: 'public.categorias', columns: [{ name: 'id', type: 'integer', pk: true, fk: [] }], fks: [], rows: [[7]] }));
      let s = await g.state();
      assert.deepEqual(s.peeks.map((p: S) => p.id), [id, id2]);
      assert.deepEqual(s.peeks[0].iconsOn, ['0:0'], 'o ícone do painel de fora fica marcado');
      assert.equal(s.peeks[0].icons[0], 'Relationship: select * from public.categorias where id = 7\nClick to close the record panel');
      await td.hover();
      await td.locator('.fkgo').click();
      s = await g.state();
      assert.deepEqual(s.peeks.map((p: S) => p.id), [id], 'fechou só o de dentro');
      assert.deepEqual(s.peeks[0].iconsOn, []);
      assert.deepEqual((await g.sent('peek:close')).map((m) => m.ids), [[id2]]);
    }));
});

describe('espiar registro: painéis dentro de painéis', { skip }, () => {
  it('a chave estrangeira do registro tem o mesmo ícone e abre outro painel, logo abaixo da linha dele e recuado', () =>
    withGrid(async (g) => {
      await ready(g);
      await clickIcon(g, 1, TC.qty);
      const id = (await peekMsgs(g))[0]!.id as number;
      await g.send(result(id));
      assert.deepEqual((await g.state()).peeks[0].icons, ['Relationship: select * from public.categorias where id = 7\nClick to peek at the record']);
      const td = panel(g, id).locator('tbody td').nth(2);
      await td.hover();
      assert.equal(await td.locator('.fkgo').isVisible(), true);
      await td.locator('.fkgo').click();
      const nested = (await peekMsgs(g))[1]!;
      assert.deepEqual([nested.from, nested.index, nested.values], [id, 0, [7]]);
      const id2 = nested.id as number;
      await g.send(result(id2, { title: 'public.categorias', columns: [{ name: 'id', type: 'integer', pk: true, fk: [] }, { name: 'nome', type: 'text', pk: false, fk: [] }], fks: [], rows: [[7, 'Papelaria']] }));
      const parentRow = (await panel(g, id).locator('tbody tr').boundingBox())!;
      const a = (await panel(g, id).boundingBox())!;
      const b = (await panel(g, id2).boundingBox())!;
      assert.ok(Math.abs(b.y - (parentRow.y + parentRow.height)) <= 2, 'começa na base da linha do painel de origem');
      assert.ok(b.x > a.x + 8 && b.x + b.width < a.x + a.width - 8, 'recuado dentro do painel de origem');
      const s = await g.state();
      assert.deepEqual(s.peeks.map((p: S) => [p.id, p.from, p.depth, p.title]), [[id, null, 0, 'public.itens'], [id2, id, 1, 'public.categorias']]);
      assert.deepEqual(s.peeks[1].rows, [['7', 'Papelaria']]);
      assert.equal(s.peeks[1].icons.length, 0, 'categorias não aponta para ninguém');
    }));

  it('Esc fecha o mais fundo primeiro; ✕ do painel de origem leva os de dentro junto', () =>
    withGrid(async (g) => {
      await ready(g);
      await clickIcon(g, 1, TC.qty);
      const id = (await peekMsgs(g))[0]!.id as number;
      await g.send(result(id));
      await panel(g, id).locator('tbody td').nth(2).hover();
      await panel(g, id).locator('tbody td').nth(2).locator('.fkgo').click();
      const id2 = (await peekMsgs(g))[1]!.id as number;
      await g.send(result(id2, { fks: [], columns: [{ name: 'id', type: 'integer', pk: true, fk: [] }], rows: [[7]] }));
      await g.page.keyboard.press('Escape');
      assert.deepEqual((await g.state()).peeks.map((p: S) => p.id), [id]);
      assert.deepEqual((await g.sent('peek:close')).map((m) => m.ids), [[id2]]);
      await panel(g, id).locator('tbody td').nth(2).hover();
      await panel(g, id).locator('tbody td').nth(2).locator('.fkgo').click();
      const id3 = (await peekMsgs(g))[2]!.id as number;
      assert.equal((await g.state()).peeks.length, 2);
      await panel(g, id).locator('.pk-x').click();
      assert.equal((await g.state()).peeks.length, 0);
      assert.deepEqual((await g.sent('peek:close')).at(-1)!.ids, [id, id3], 'a extensão é avisada dos dois');
    }));

  it('há um limite de níveis (o último painel não oferece mais o ícone), para a pilha não crescer sem fim', () =>
    withGrid(async (g) => {
      await ready(g);
      await clickIcon(g, 1, TC.qty);
      let id = (await peekMsgs(g))[0]!.id as number;
      for (let depth = 0; depth < 4; depth++) {
        await g.send(result(id));
        const td = panel(g, id).locator('tbody td').nth(2);
        await td.hover();
        await td.locator('.fkgo').click();
        id = (await peekMsgs(g))[depth + 1]!.id as number;
      }
      await g.send(result(id));
      const s = await g.state();
      assert.equal(s.peeks.length, 5);
      assert.equal(s.peeks[4].icons.length, 0, 'o quinto nível não abre outro');
    }));
});

describe('espiar registro: o painel acompanha a grade', { skip }, () => {
  it('rolar a grade leva o painel junto com a linha e o esconde quando ela sai da tela', () =>
    withGrid(async (g) => {
      await g.send(table(60, { fks: [FK] }));
      await g.page.waitForSelector('.cell[data-r="3"]');
      await clickIcon(g, 2, TC.qty);
      const id = (await peekMsgs(g))[0]!.id as number;
      await g.send(result(id));
      const y0 = (await panel(g, id).boundingBox())!.y;
      await g.page.evaluate("document.getElementById('scroll').scrollTop = 24");
      await g.page.waitForFunction(`Math.abs(document.querySelector('.pk').getBoundingClientRect().top - ${y0 - 24}) < 3`);
      await g.page.evaluate("document.getElementById('scroll').scrollTop = 700");
      await g.page.waitForFunction("getComputedStyle(document.querySelector('.pk')).visibility === 'hidden'");
      await g.page.evaluate("document.getElementById('scroll').scrollTop = 0");
      await g.page.waitForFunction("getComputedStyle(document.querySelector('.pk')).visibility !== 'hidden'");
    }));

  it('perto do fim da janela o painel abre para cima, em vez de ficar cortado', () =>
    withGrid(async (g) => {
      await g.send(table(12, { fks: [FK] }));
      await g.page.waitForSelector('.cell[data-r="3"]');
      await g.page.evaluate("document.getElementById('scroll').scrollTop = 1000");
      await g.page.waitForTimeout(100);
      const rows = await g.page.locator('.cell.rn').count();
      assert.ok(rows > 0);
      await clickIcon(g, 6, TC.qty);
      const id = (await peekMsgs(g))[0]!.id as number;
      await g.send(result(id));
      const wrap = (await g.page.locator('#gridwrap').boundingBox())!;
      const box = (await panel(g, id).boundingBox())!;
      const row = (await cell(g, 6, TC.qty).boundingBox())!;
      assert.ok(box.y + box.height <= wrap.y + wrap.height + 1, 'cabe dentro da grade');
      assert.ok(box.y + box.height <= row.y + 2 || box.y >= row.y + row.height - 2, 'não cobre a linha que o abriu');
    }, { width: 1100, height: 330 }));

  it('uma página nova (ordenar, filtrar, recarregar) fecha os painéis e avisa a extensão', () =>
    withGrid(async (g) => {
      await ready(g);
      await clickIcon(g, 1, TC.qty);
      const id = (await peekMsgs(g))[0]!.id as number;
      await g.send(result(id));
      await g.send(table(12, { fks: [FK] }));
      await g.page.waitForSelector('.cell[data-r="3"]');
      assert.equal((await g.state()).peeks.length, 0);
      assert.deepEqual((await g.sent('peek:close')).at(-1)!.ids, [id]);
    }));

  it('o painel não atrapalha a grade: dá para selecionar e editar outras células, e o menu abre por cima', () =>
    withGrid(async (g) => {
      await ready(g);
      await clickIcon(g, 6, TC.qty);
      const id = (await peekMsgs(g))[0]!.id as number;
      await g.send(result(id));
      const b = (await cell(g, 1, TC.name).boundingBox())!;
      await g.page.mouse.dblclick(b.x + 20, b.y + 12);
      const s = await g.state();
      assert.equal(s.editor?.tag, 'TEXTAREA', 'duplo clique na linha de cima edita');
      await g.page.keyboard.press('Escape');
      assert.equal((await g.state()).peeks.length, 1, 'o painel continua aberto');
    }));
});

describe('espiar registro: chave composta e várias chaves na mesma coluna', { skip }, () => {
  it('chave composta: o ícone aparece nas duas colunas, leva os dois valores e a condição mostra os dois', () =>
    withGrid(async (g) => {
      const composite = { columns: ['id', 'name'], label: 'public.pessoas(codigo, nome)', refTable: 'public.pessoas', refColumns: ['codigo', 'nome'] };
      await g.send(table(12, { fks: [composite] }));
      await g.page.waitForSelector('.cell[data-r="3"]');
      assert.equal(await icon(g, 1, TC.id).count(), 1);
      assert.equal(await icon(g, 1, TC.name).count(), 1);
      await clickIcon(g, 1, TC.name);
      const [m] = await peekMsgs(g);
      assert.deepEqual(m!.values, [3, 'beto']);
      assert.equal(await panel(g, m!.id as number).locator('.pk-filter').innerText(), "codigo = 3 and nome = 'beto'");
    }));

  it('duas chaves na mesma coluna: o ícone usa a primeira com valores; o menu lista as duas', () =>
    withGrid(async (g) => {
      const a = { columns: ['qty'], label: 'public.itens(id)', refTable: 'public.itens', refColumns: ['id'] };
      const b = { columns: ['qty'], label: 'public.estoque(qtd)', refTable: 'public.estoque', refColumns: ['qtd'] };
      await g.send(table(12, { fks: [a, b] }));
      await g.page.waitForSelector('.cell[data-r="3"]');
      const s = await g.state({ op: 'menu', r: 1, col: 'qty' });
      assert.ok(s.menu.includes('Peek at the referenced record: public.itens(id)') && s.menu.includes('Peek at the referenced record: public.estoque(qtd)'), JSON.stringify(s.menu));
      await g.state({ op: 'menuClick', text: 'Peek at the referenced record: public.estoque(qtd)' });
      assert.deepEqual((await peekMsgs(g)).map((m) => [m.index, m.values]), [[1, [10]]]);
    }));

  it('um valor de texto com aspas aparece escapado na dica; valor pendente (ainda não salvo) também pode ser espiado', () =>
    withGrid(async (g) => {
      const text = { columns: ['name'], label: 'public.pessoas(nome)', refTable: 'public.pessoas', refColumns: ['nome'] };
      await g.send(table(12, { fks: [text] }));
      await g.page.waitForSelector('.cell[data-r="3"]');
      await g.state({ op: 'edit', r: 1, col: 'name', text: "d'Ávila" });
      await g.page.waitForSelector('.cell[data-r="1"].dirty');
      assert.equal(await icon(g, 1, TC.name).getAttribute('title'), "Relationship: select * from public.pessoas where nome = 'd''Ávila'\nClick to peek at the record");
      await clickIcon(g, 1, TC.name);
      assert.deepEqual((await peekMsgs(g)).map((m) => m.values), [["d'Ávila"]], 'serve para conferir se o que se digitou existe antes de salvar');
    }));
});

describe('espiar registro: aparência', { skip }, () => {
  it('captura da tela (painel dentro de painel) para conferir a olho', async () => {
    await withGrid(async (g) => {
      await ready(g);
      await clickIcon(g, 1, TC.qty);
      const id = (await peekMsgs(g))[0]!.id as number;
      await g.send(result(id));
      await panel(g, id).locator('tbody td').nth(2).hover();
      await panel(g, id).locator('tbody td').nth(2).locator('.fkgo').click();
      const id2 = (await peekMsgs(g))[1]!.id as number;
      await g.send(result(id2, { title: 'public.categorias', columns: [{ name: 'id', type: 'integer', pk: true, fk: [] }, { name: 'nome', type: 'text', pk: false, fk: [] }, { name: 'ativa', type: 'boolean', pk: false, fk: [] }], fks: [], rows: [[7, 'Papelaria', true]] }));
      if (process.env.DBASER_SHOTS) await g.page.screenshot({ path: `${process.env.DBASER_SHOTS}/peek.png` });
    });
  });
});

// ---- resultado de consulta (painel inferior / saída de notebook) ----------------------------------------------------------------
// A extensão manda `relations` junto de um resultado de uma tabela só (as chaves estrangeiras cujas colunas estão todas no resultado, com os
// nomes do RESULTADO); a grade usa o mesmo ícone, painel e menu da aba de dados.

/** `select * from pedidos`: `cliente_id` aponta para public.clientes(id); public.pedidos_itens(pedido_id) aponta para `id`. */
const RFK = { columns: ['cliente_id'], label: 'public.clientes(id)', refTable: 'public.clientes', refColumns: ['id'], refPath: ['public', 'clientes'] };
const RINC = { refColumns: ['id'], label: 'public.pedidos_itens(pedido_id)', path: ['public', 'pedidos_itens'], columns: ['pedido_id'] };
const RCOL = { id: 0, cliente_id: 1, obs: 2 } as const;
/** `cliente_id` é NULL nas linhas 3, 7 e 11 (i % 4 === 3). */
const pedidos = (n = 12, over: S = {}): S => ({
  type: 'result',
  title: 'select * from pedidos',
  result: {
    columns: [{ name: 'id', type: 'int4' }, { name: 'cliente_id', type: 'int4' }, { name: 'obs', type: 'text' }],
    rows: Array.from({ length: n }, (_, i) => [i + 1, i % 4 === 3 ? null : 100 + i, 'obs ' + i]),
    rowCount: n, durationMs: 2, truncated: false,
  },
  limit: { rows: 200, all: false },
  relations: { table: { path: ['public', 'pedidos'], label: 'public.pedidos' }, fks: [RFK], incoming: [RINC] },
  ...over,
});
const readyResult = async (g: Grid, msg: S = pedidos()) => {
  await g.send(msg);
  await g.page.waitForSelector('.cell[data-r="3"]');
};
const clientes = (id: number, cliente: number): S => ({
  type: 'peek:result', id, title: 'public.clientes',
  columns: [{ name: 'id', type: 'integer', pk: true, fk: [] }, { name: 'nome', type: 'text', pk: false, fk: [] }],
  fks: [], rows: [[cliente, 'Cliente ' + cliente]], more: false, durationMs: 1,
});

describe('espiar registro: resultado de consulta (painel de resultados)', { skip }, () => {
  it('com relations: o ícone aparece nas células da chave estrangeira com valor, e clicar espia o registro num painel', () =>
    withGrid(async (g) => {
      await readyResult(g);
      const s = await g.state();
      assert.equal(s.mode, 'grid', 'é o modo resultado (não a aba de dados)');
      assert.equal(await g.page.locator('.cell .fkgo').count(), 9, 'um ícone por célula de cliente_id com valor (3 são NULL)');
      assert.equal(await icon(g, 3, RCOL.cliente_id).count(), 0);
      assert.equal(await icon(g, 1, RCOL.obs).count(), 0);
      assert.equal(await icon(g, 1, RCOL.cliente_id).getAttribute('title'), 'Relationship: select * from public.clientes where id = 101\nClick to peek at the record');
      await clickIcon(g, 1, RCOL.cliente_id);
      assert.deepEqual((await peekMsgs(g)).map((m) => [m.from, m.index, m.values]), [[null, 0, [101]]]);
      const id = (await peekMsgs(g))[0]!.id as number;
      await g.send(clientes(id, 101));
      const p = (await g.state()).peeks[0];
      assert.deepEqual([p.status, p.title, p.filter], ['ready', 'public.clientes', 'id = 101']);
      assert.deepEqual(p.rows, [['101', 'Cliente 101']]);
      const row = (await cell(g, 1, RCOL.cliente_id).boundingBox())!;
      const box = (await panel(g, id).boundingBox())!;
      assert.ok(Math.abs(box.y - (row.y + row.height)) <= 2, `o painel começa na base da linha (${box.y} × ${row.y + row.height})`);
      if (process.env.DBASER_SHOTS) await g.page.screenshot({ path: `${process.env.DBASER_SHOTS}/peek-result.png` });
    }));

  it('menu de contexto: espiar e ir ao registro na chave estrangeira; "registros que referenciam" na coluna referenciada', () =>
    withGrid(async (g) => {
      await readyResult(g);
      let s = await g.state({ op: 'menu', r: 1, col: 'cliente_id' });
      assert.ok(s.menu.includes('Peek at the referenced record: public.clientes(id)'), JSON.stringify(s.menu));
      assert.ok(s.menu.includes('Go to the referenced record: public.clientes(id)'), JSON.stringify(s.menu));
      await g.state({ op: 'menuClick', text: 'Go to the referenced record: public.clientes(id)' });
      assert.deepEqual((await g.sent('goto')).map((m) => [m.index, m.values]), [[0, [101]]]);
      s = await g.state({ op: 'menu', r: 2, col: 'id' });
      assert.ok(s.menu.includes('Records that reference: public.pedidos_itens(pedido_id)'), JSON.stringify(s.menu));
      await g.state({ op: 'menuClick', text: 'Records that reference: public.pedidos_itens(pedido_id)' });
      assert.deepEqual((await g.sent('incoming')).map((m) => [m.index, m.values]), [[0, [3]]]);
      s = await g.state({ op: 'menu', r: 3, col: 'cliente_id' });
      assert.ok(s.menu.includes('Peek at the referenced record: public.clientes(id) (off)'), 'NULL: desligado');
    }));

  it('ordenado na tela (a ordenação do resultado é local): o valor espiado é o da linha que se vê', () =>
    withGrid(async (g) => {
      await readyResult(g);
      await g.state({ op: 'sort', col: 'cliente_id' }); // asc
      await g.state({ op: 'sort', col: 'cliente_id' }); // desc: 110 em cima
      assert.equal(await cell(g, 0, RCOL.cliente_id).innerText(), '110');
      await clickIcon(g, 0, RCOL.cliente_id);
      assert.deepEqual((await peekMsgs(g)).map((m) => m.values), [[110]]);
    }));

  it('Ctrl+clique na célula da chave estrangeira vai ao registro (abre a aba filtrada)', () =>
    withGrid(async (g) => {
      await readyResult(g);
      const b = await g.box(2, RCOL.cliente_id);
      await g.page.keyboard.down('Control');
      await g.page.mouse.click(b.x + 10, b.y + b.height / 2);
      await g.page.keyboard.up('Control');
      assert.deepEqual((await g.sent('goto')).map((m) => [m.index, m.values]), [[0, [102]]]);
    }));

  it('resultado editável com relations: edição e espiar convivem (o valor ainda não salvo também se espia)', () =>
    withGrid(async (g) => {
      const meta = (name: string, over: S = {}) => ({ name, column: name, type: 'integer', family: 'int', nullable: true, pk: false, auto: false, editable: true, ...over });
      const edit = { table: { path: ['public', 'pedidos'], label: 'public.pedidos' }, primaryKey: ['id'], columns: [meta('id', { pk: true, nullable: false, editable: false }), meta('cliente_id'), meta('obs', { type: 'text', family: 'text' })], canInsert: true, canDelete: true };
      await readyResult(g, pedidos(12, { edit }));
      assert.equal((await g.state()).editable, true);
      await g.state({ op: 'edit', r: 1, col: 'cliente_id', text: '7' });
      await g.page.waitForSelector(`.cell[data-r="1"][data-c="${RCOL.cliente_id}"].dirty`);
      await clickIcon(g, 1, RCOL.cliente_id);
      assert.deepEqual((await peekMsgs(g)).map((m) => m.values), [['7']], 'o que se digitou, antes de salvar');
    }));

  it('sem relations (consulta com junção, outra coisa) ou um resultado novo: nenhum ícone, e os painéis abertos fecham', () =>
    withGrid(async (g) => {
      await readyResult(g);
      await clickIcon(g, 1, RCOL.cliente_id);
      const id = (await peekMsgs(g))[0]!.id as number;
      await g.send(clientes(id, 101));
      await readyResult(g, pedidos(12, { relations: undefined }));
      assert.equal((await g.state()).peeks.length, 0);
      assert.deepEqual((await g.sent('peek:close')).at(-1)!.ids, [id], 'a extensão é avisada');
      assert.equal(await g.page.locator('.cell .fkgo').count(), 0);
      const s = await g.state({ op: 'menu', r: 1, col: 'cliente_id' });
      assert.ok(!s.menu.some((m: string) => /referenced record|Records that reference/.test(m)), JSON.stringify(s.menu));
    }));
});
