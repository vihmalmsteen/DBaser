// Lista de valores permitidos ao editar uma célula (ENUM, CHECK em lista) no navegador de verdade: duplo clique, teclas e
// cliques reais (o duplo clique já enganou os testes sintéticos uma vez). A "extensão" é o teste: manda a aba de dados com
// `values` nas colunas e confere o que a página grava.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { available, launch, openGrid, type Grid, type S } from './harness';

const avail = available();
if (!avail.ok) console.log(`  ↷ testes da lista de valores no navegador pulados: ${avail.why}`);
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
  try {
    await fn(g);
    assert.deepEqual(g.errors, [], 'a página não pode ter erros de JavaScript');
  } finally {
    await g.close();
  }
}

const PAY = ['CreditCard', 'DebitCard', 'Pix', 'Boleto', 'Free', 'PayPal', 'CreditCardInternational'];
const ENUM_TYPE = `enum(${PAY.map((v) => `'${v}'`).join(',')})`;
const STATUS = ['novo', 'pago', 'enviado'];
const C = { id: 0, pay: 1, note: 2, status: 3 } as const;
const COLUMNS = [
  { name: 'id', type: 'integer', family: 'int', nullable: false, pk: true, auto: true, editable: false },
  { name: 'pay', type: ENUM_TYPE, family: 'text', nullable: true, pk: false, auto: false, editable: true, values: PAY },
  { name: 'note', type: 'text', family: 'text', nullable: true, pk: false, auto: false, editable: true },
  { name: 'status', type: 'varchar(10)', family: 'text', nullable: false, pk: false, auto: false, editable: true, values: STATUS },
];
const rowsOf = (n: number) => Array.from({ length: n }, (_, i) => [i + 1, PAY[i % PAY.length], 'nota ' + i, STATUS[i % 2]]);
/** Aba de dados: `pay` (enum, aceita NULL), `note` (texto livre) e `status` (CHECK em lista, NOT NULL). */
const tableMsg = (n = 30): S => ({
  type: 'table',
  title: 'checkoutpayment',
  result: { columns: COLUMNS.map((c) => ({ name: c.name, type: c.type })), rows: rowsOf(n), rowCount: n, durationMs: 3, truncated: false },
  table: { filter: '', sort: [], page: 0, pageSize: 200, hasNext: false, editable: true, primaryKey: ['id'], columns: COLUMNS, fks: [], incoming: [] },
});
const ready = async (g: Grid, msg: S = tableMsg()) => {
  await g.send(msg);
  await g.page.waitForSelector('.cell[data-r="3"]');
};
const center = async (g: Grid, r: number, c: number) => {
  const b = await g.box(r, c);
  return { x: b.x + 20, y: b.y + b.height / 2 };
};
const dbl = async (g: Grid, r: number, c: number) => {
  const p = await center(g, r, c);
  await g.page.mouse.dblclick(p.x, p.y);
  await g.page.waitForSelector('textarea.editor');
};
const clickCell = async (g: Grid, r: number, c: number) => {
  const p = await center(g, r, c);
  await g.page.mouse.click(p.x, p.y);
};
/** Clica na opção da lista pelo texto, com o mouse de verdade. */
const clickOption = async (g: Grid, text: string) => {
  const opt = g.page.locator('.pick .opt', { hasText: new RegExp(`^${text}$`) });
  const b = (await opt.boundingBox())!;
  await g.page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
};
const pick = async (g: Grid) => (await g.state()).editor?.pick ?? null;
const edits = async (g: Grid) => (await g.state()).edits;

describe('lista de valores permitidos: abrir', { skip }, () => {
  it('duplo clique abre o editor com a lista: todos os valores, NULL no fim, o atual destacado e marcado, logo abaixo da célula', () =>
    withGrid(async (g) => {
      await ready(g);
      await dbl(g, 2, C.pay);
      await g.page.waitForSelector('.pick');
      const p = await pick(g);
      assert.deepEqual(p.shown, [...PAY, 'NULL']);
      assert.equal(p.shown[p.hi], 'Pix', 'o valor da célula vem destacado');
      assert.deepEqual(p.cur, ['Pix']);
      assert.equal(p.up, false);
      const ed = (await g.page.locator('textarea.editor').boundingBox())!;
      const box = (await g.page.locator('.pick').boundingBox())!;
      assert.ok(Math.abs(box.y - (ed.y + ed.height)) <= 2, `a lista começa na base do editor: ${box.y} × ${ed.y + ed.height}`);
      assert.ok(Math.abs(box.x - ed.x) <= 1 && box.width >= ed.width - 1, 'alinhada ao editor e pelo menos da largura dele');
      assert.equal(await g.page.evaluate('document.activeElement && document.activeElement.className'), 'editor haspick', 'o foco fica no editor');
    }));

  it('coluna sem lista abre o editor de sempre; a dica do cabeçalho mostra os valores permitidos', () =>
    withGrid(async (g) => {
      await ready(g);
      await dbl(g, 1, C.note);
      assert.equal(await pick(g), null);
      assert.equal(await g.page.locator('.pick').count(), 0);
      const title = await g.page.locator(`.hcell[data-c="${C.pay}"]`).getAttribute('title');
      assert.ok(title!.endsWith('\nAllowed values: ' + PAY.join(', ')), title!);
      assert.ok(!(await g.page.locator(`.hcell[data-c="${C.note}"]`).getAttribute('title'))!.includes('Allowed values'));
    }));

  it('coluna NOT NULL não oferece NULL', () =>
    withGrid(async (g) => {
      await ready(g);
      await dbl(g, 1, C.status);
      const p = await pick(g);
      assert.deepEqual(p.shown, STATUS);
      assert.equal(p.shown[p.hi], 'pago');
    }));
});

describe('lista de valores permitidos: escolher', { skip }, () => {
  it('clicar numa opção grava, fecha o editor e a lista, e a célula continua selecionada (o clique não cai na linha de baixo)', () =>
    withGrid(async (g) => {
      await ready(g);
      await dbl(g, 2, C.pay);
      await clickOption(g, 'Boleto');
      const s = await g.state();
      assert.equal(s.editor, null);
      assert.equal(await g.page.locator('.pick').count(), 0);
      assert.deepEqual(s.edits, [[2, [['pay', 'Boleto']]]]);
      assert.deepEqual(s.sel, { r: 2, col: 'pay' });
      assert.equal(s.save, 'Save (1)');
    }));

  it('escolher NULL grava NULL; escolher o valor que já estava não conta como alteração', () =>
    withGrid(async (g) => {
      await ready(g);
      await dbl(g, 6, C.pay);
      await clickOption(g, 'NULL');
      assert.deepEqual(await edits(g), [[6, [['pay', null]]]]);
      await dbl(g, 3, C.pay);
      await clickOption(g, 'Boleto'); // a linha 3 já é Boleto
      assert.deepEqual(await edits(g), [[6, [['pay', null]]]]);
    }));

  it('teclado: Enter abre, setas andam, Enter escolhe e desce; F2 e Tab escolhe e vai para a direita', () =>
    withGrid(async (g) => {
      await ready(g);
      await clickCell(g, 0, C.pay);
      await g.page.keyboard.press('Enter');
      await g.page.waitForSelector('.pick');
      assert.equal((await pick(g)).hi, 0);
      await g.page.keyboard.press('ArrowDown');
      await g.page.keyboard.press('ArrowDown');
      let p = await pick(g);
      assert.equal(p.shown[p.hi], 'Pix');
      await g.page.keyboard.press('Enter');
      let s = await g.state();
      assert.deepEqual(s.edits, [[0, [['pay', 'Pix']]]]);
      assert.deepEqual(s.sel, { r: 1, col: 'pay' }, 'Enter desce, como no editor de sempre');
      await g.page.keyboard.press('F2');
      await g.page.waitForSelector('.pick');
      await g.page.keyboard.press('ArrowUp');
      p = await pick(g);
      assert.equal(p.shown[p.hi], 'CreditCard');
      await g.page.keyboard.press('Tab');
      s = await g.state();
      assert.deepEqual(s.edits, [[0, [['pay', 'Pix']]], [1, [['pay', 'CreditCard']]]]);
      assert.deepEqual(s.sel, { r: 1, col: 'note' });
    }));

  it('a lista rola até o destacado (PageDown/PageUp andam uma página)', () =>
    withGrid(async (g) => {
      const many = Array.from({ length: 40 }, (_, i) => 'v' + String(i).padStart(2, '0'));
      const cols = COLUMNS.map((c) => (c.name === 'pay' ? { ...c, values: many } : c));
      const msg = tableMsg();
      (msg.table as S).columns = cols;
      (msg.result as S).rows = (msg.result as S).rows.map((r: unknown[]) => [r[0], 'v00', r[2], r[3]]);
      await ready(g, msg);
      await dbl(g, 0, C.pay);
      await g.page.keyboard.press('PageDown');
      await g.page.keyboard.press('PageDown');
      await g.page.keyboard.press('ArrowDown');
      const p = await pick(g);
      assert.equal(p.shown[p.hi], 'v21');
      const hi = (await g.page.locator('.pick .opt.hi').boundingBox())!;
      const box = (await g.page.locator('.pick').boundingBox())!;
      assert.ok(hi.y >= box.y && hi.y + hi.height <= box.y + box.height + 1, 'a opção destacada está visível na lista');
    }));
});

describe('lista de valores permitidos: digitar filtra', { skip }, () => {
  it('começar digitando na célula selecionada já filtra; o destaque vai para o que começa com o texto; Enter pega o destacado', () =>
    withGrid(async (g) => {
      await ready(g);
      await clickCell(g, 3, C.pay);
      await g.page.keyboard.type('card');
      let p = await pick(g);
      assert.deepEqual(p.shown, ['CreditCard', 'DebitCard', 'CreditCardInternational']);
      assert.equal(p.shown[p.hi], 'CreditCard');
      await g.page.keyboard.press('ArrowDown');
      p = await pick(g);
      assert.equal(p.shown[p.hi], 'DebitCard');
      await g.page.keyboard.press('Enter');
      assert.deepEqual(await edits(g), [[3, [['pay', 'DebitCard']]]]);
    }));

  it('nada bate: aviso na lista e Enter grava o texto digitado (quem valida é o banco); apagar tudo mostra a lista inteira', () =>
    withGrid(async (g) => {
      await ready(g);
      await clickCell(g, 4, C.pay);
      await g.page.keyboard.type('xyz');
      let p = await pick(g);
      assert.deepEqual([p.shown, p.hi, p.empty], [[], -1, true]);
      assert.equal(await g.page.locator('.pick .empty').textContent(), 'No allowed value matches. Enter keeps what you typed.');
      await g.page.keyboard.press('Control+A');
      await g.page.keyboard.press('Backspace');
      p = await pick(g);
      assert.deepEqual([p.shown.length, p.hi], [PAY.length + 1, -1]);
      await g.page.keyboard.type('Livre');
      await g.page.keyboard.press('Enter');
      assert.deepEqual(await edits(g), [[4, [['pay', 'Livre']]]]);
    }));

  it('Esc cancela (nada muda, a lista some); clicar em outra célula grava o texto e fecha a lista', () =>
    withGrid(async (g) => {
      await ready(g);
      await dbl(g, 5, C.pay);
      await g.page.keyboard.press('ArrowDown');
      await g.page.keyboard.press('Escape');
      let s = await g.state();
      assert.deepEqual([s.editor, s.edits], [null, []]);
      assert.equal(await g.page.locator('.pick').count(), 0);
      await clickCell(g, 0, C.pay);
      await g.page.keyboard.type('Pix');
      await clickCell(g, 0, C.status); // longe do botão ⤢, que fica logo à direita do editor
      s = await g.state();
      assert.deepEqual(s.edits, [[0, [['pay', 'Pix']]]]);
      assert.equal(await g.page.locator('.pick').count(), 0);
    }));
});

describe('lista de valores permitidos: posição', { skip }, () => {
  it('perto do fim da janela a lista abre para cima, em vez de ficar cortada', () =>
    withGrid(async (g) => {
      await ready(g);
      const vh = 420;
      // a última linha inteira na tela
      let r = 0;
      for (let i = 0; i < 20; i++) {
        const b = await g.page.locator(`.cell[data-r="${i}"][data-c="${C.pay}"]`).boundingBox().catch(() => null);
        if (b && b.y + b.height < vh - 30) r = i;
      }
      await dbl(g, r, C.pay);
      const p = await pick(g);
      assert.equal(p.up, true);
      const ed = (await g.page.locator('textarea.editor').boundingBox())!;
      const box = (await g.page.locator('.pick').boundingBox())!;
      assert.ok(Math.abs(box.y + box.height - ed.y) <= 2, `termina no topo do editor: ${box.y + box.height} × ${ed.y}`);
      assert.ok(box.y >= 0);
    }, { width: 900, height: 420 }));

  it('rolar a grade leva a lista junto com o editor', () =>
    withGrid(async (g) => {
      await ready(g);
      await dbl(g, 2, C.pay);
      const before = { ed: (await g.page.locator('textarea.editor').boundingBox())!, box: (await g.page.locator('.pick').boundingBox())! };
      const far = await center(g, 2, C.status);
      await g.page.mouse.move(far.x + 30, far.y); // fora da lista
      await g.page.mouse.wheel(0, 48);
      await g.page.waitForTimeout(120);
      const ed = (await g.page.locator('textarea.editor').boundingBox())!;
      const box = (await g.page.locator('.pick').boundingBox())!;
      assert.ok(before.ed.y - ed.y >= 40, `a grade rolou: ${before.ed.y} → ${ed.y}`);
      assert.ok(Math.abs(box.y - (ed.y + ed.height)) <= 2, 'a lista continua presa à base do editor');
    }));
});

describe('lista de valores permitidos: resultado de consulta editável', { skip }, () => {
  it('a mesma lista no painel de resultados (edit.columns[].values)', () =>
    withGrid(async (g) => {
      await g.send({
        type: 'result',
        title: 'MySQL · prod',
        result: { columns: COLUMNS.map((c) => ({ name: c.name, type: c.type })), rows: rowsOf(8), rowCount: 8, durationMs: 2, truncated: false },
        edit: {
          table: { path: ['db', 'checkoutpayment'], label: 'db.checkoutpayment' },
          primaryKey: ['id'],
          columns: COLUMNS.map((c) => ({ ...c, column: c.name })),
          canInsert: true,
          canDelete: true,
        },
      });
      await g.page.waitForSelector('.cell[data-r="3"]');
      await dbl(g, 1, C.pay);
      assert.deepEqual((await pick(g)).shown, [...PAY, 'NULL']);
      await clickOption(g, 'PayPal');
      assert.deepEqual(await edits(g), [[1, [['pay', 'PayPal']]]]);
    }));
});

describe('lista de valores permitidos: aparência', { skip }, () => {
  it('captura da tela (lista aberta) para conferir a olho', async () => {
    const dir = process.env.DBASER_SHOT_DIR;
    if (!dir) return;
    await withGrid(async (g) => {
      await ready(g);
      await dbl(g, 2, C.pay);
      await g.page.keyboard.press('ArrowDown');
      await g.page.screenshot({ path: join(dir, 'pick-open.png') });
    });
  });
});
