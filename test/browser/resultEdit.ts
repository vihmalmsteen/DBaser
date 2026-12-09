// Resultado de consulta editável (a extensão manda `edit` junto do resultado de um SELECT de uma tabela só com a chave primária):
// editar, NULL, inserir, excluir, salvar (chaves e colunas com os nomes do RESULTADO), descartar, coluna calculada só leitura,
// resultado com parte das colunas, ordenar bloqueado com alterações pendentes, resultado novo depois de salvar (keepScroll/notice),
// erro ao salvar mantendo as edições, resultado só leitura com `editNote` e o resultado sem `edit` como sempre foi.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { available, launch, openGrid, result, table, RC, type Grid, type S } from './harness';

const avail = available();
if (!avail.ok) console.log(`  ↷ testes do resultado editável no navegador pulados: ${avail.why}`);
const skip = avail.ok ? false : 'sem navegador/driver';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let browser: any;
before(async () => {
  if (avail.ok) browser = await launch(avail.exe);
});
after(async () => {
  await browser?.close();
});

async function withGrid(fn: (g: Grid) => Promise<void>): Promise<void> {
  const g = await openGrid(browser);
  try {
    await fn(g);
    assert.deepEqual(g.errors, [], 'a página não pode ter erros de JavaScript');
  } finally {
    await g.close();
  }
}

const NAMES = ['ana', 'beto', 'claudio', 'edson'];
/** Colunas do resultado de `select id, name, email, upper(name) as shout from users` (shout é calculada: só leitura). */
const COLS = [{ name: 'id', type: 'int4' }, { name: 'name', type: 'text' }, { name: 'email', type: 'varchar' }, { name: 'shout', type: 'text' }];
const META: Record<string, S> = {
  id: { name: 'id', column: 'id', type: 'integer', family: 'int', nullable: false, pk: true, auto: true, editable: false },
  name: { name: 'name', column: 'name', type: 'text', family: 'text', nullable: false, pk: false, auto: false, editable: true },
  email: { name: 'email', column: 'email', type: 'varchar(120)', family: 'text', nullable: true, pk: false, auto: false, editable: true },
  shout: { name: 'shout', type: 'text', family: 'text', nullable: true, pk: false, auto: false, editable: false },
};
const C = { id: 0, name: 1, email: 2, shout: 3 } as const;

/** Resultado editável com as colunas `names` (padrão: todas) e `n` linhas; `over` entra na mensagem (edit, editNote, keepScroll...). */
function users(n = 6, over: S = {}, names: string[] = ['id', 'name', 'email', 'shout']): S {
  const cols = names.map((nm) => COLS.find((c) => c.name === nm)!);
  const value = (nm: string, i: number) => (nm === 'id' ? i + 1 : nm === 'name' ? NAMES[i % 4] : nm === 'email' ? `${NAMES[i % 4]}_${i}@mail.com` : NAMES[i % 4]!.toUpperCase());
  return {
    type: 'result',
    title: 'select * from users',
    result: { columns: cols, rows: Array.from({ length: n }, (_, i) => names.map((nm) => value(nm, i))), rowCount: n, durationMs: 4, truncated: false },
    limit: { rows: 200, all: false },
    edit: { table: { path: ['public', 'users'], label: 'public.users' }, primaryKey: ['id'], columns: names.map((nm) => META[nm]), canInsert: true, canDelete: true },
    ...over,
  };
}

const ready = async (g: Grid, msg: unknown, r = 2) => {
  await g.send(msg);
  await g.page.waitForSelector(`.cell[data-r="${r}"]`);
};
const click = async (g: Grid, r: number, c: number, button: 'left' | 'right' = 'left') => {
  const b = await g.box(r, c);
  await g.page.mouse.click(b.x + b.width / 2, b.y + b.height / 2, { button });
};
const dbl = async (g: Grid, r: number, c: number) => {
  const b = await g.box(r, c);
  await g.page.mouse.dblclick(b.x + b.width - 4, b.y + 12);
};
const visible = (g: Grid, id: string) => g.page.evaluate(`(() => { const e = document.getElementById('${id}'); return !!e && !e.hidden && !!e.offsetParent; })()`) as Promise<boolean>;
const lastCommit = async (g: Grid) => ((await g.sent('commit')).at(-1) as S | undefined)?.changes as S;
const cellClass = (g: Grid, r: number, c: number) => g.page.evaluate(`document.querySelector('.cell[data-r="${r}"][data-c="${c}"]').className`) as Promise<string>;

describe('resultado de consulta editável', { skip }, () => {
  it('barra: + Linha/Excluir/Salvar/Descartar na barra de ferramentas; sem filtro, Recarregar nem páginas; o resto continua', () =>
    withGrid(async (g) => {
      await ready(g, users());
      const s = await g.state();
      assert.equal(s.editable, true);
      assert.equal(s.editInToolbar, true, 'os botões de edição ficam na barra de ferramentas (uma linha só)');
      for (const id of ['add', 'del', 'save', 'discard', 'limit', 'copy', 'export', 'findbtn', 'sidetoggle', 'zebra']) assert.equal(await visible(g, id), true, id);
      for (const id of ['tbar', 'filter', 'refresh', 'prev', 'next', 'pageinfo']) assert.equal(await visible(g, id), false, id);
      assert.equal(s.limit.stats, '6 rows · 4 ms');
      assert.deepEqual([s.save, s.saveDisabled], ['Save', true]);
      assert.deepEqual(s.headers.slice(0, 2), ['PKid', 'name'], 'a chave primária ganha o selo PK');
      // a aba de dados (outra mensagem) leva os botões de volta para a barra dela
      await ready(g, table());
      const t = await g.state();
      assert.equal(t.editInToolbar, false);
      assert.equal(await visible(g, 'filter'), true);
      assert.equal(await visible(g, 'save'), true);
    }));

  it('duplo clique edita (Enter confirma, célula marcada, Salvar (1)); coluna calculada e chave automática abrem o painel', () =>
    withGrid(async (g) => {
      await ready(g, users());
      await dbl(g, 1, C.name);
      let s = await g.state();
      assert.equal(s.editor.value, 'beto');
      await g.page.keyboard.type('zinho');
      await g.page.keyboard.press('Enter');
      s = await g.state();
      assert.deepEqual(s.edits, [[1, [['name', 'betozinho']]]]);
      assert.deepEqual([s.save, s.saveDisabled], ['Save (1)', false]);
      assert.match(await cellClass(g, 1, C.name), /\bdirty\b/);
      await dbl(g, 2, C.shout);
      s = await g.state();
      assert.deepEqual([s.editor, s.side.open, s.side.body], [null, true, 'CLAUDIO'], 'coluna calculada: só leitura');
      await dbl(g, 3, C.id);
      s = await g.state();
      assert.equal(s.editor, null, 'chave automática: só leitura');
      // teclado: F2 e digitar direto também editam
      await click(g, 4, C.email);
      await g.page.keyboard.press('x');
      assert.equal((await g.state()).editor.value, 'x');
      await g.page.keyboard.press('Escape');
    }));

  it('NULL (Delete e menu), + Linha, Excluir e Salvar: payload com os nomes do resultado e a chave primária certa', () =>
    withGrid(async (g) => {
      await ready(g, users());
      await click(g, 2, C.email);
      await g.page.keyboard.press('Delete');
      await click(g, 3, C.name);
      await g.page.keyboard.press('Delete'); // name não aceita NULL: nada acontece
      let s = await g.state();
      assert.deepEqual(s.edits, [[2, [['email', null]]]]);
      // menu de contexto: Set to NULL, Insert row, Delete row
      await click(g, 4, C.email, 'right');
      s = await g.state();
      assert.ok(['Edit cell', 'Set to NULL', 'Insert row', 'Delete row'].every((m) => s.menu.includes(m)), s.menu.join(' | '));
      assert.ok(!s.menu.some((m: string) => /Peek|Go to the referenced/.test(m)), 'sem espiar chave estrangeira no resultado');
      await g.page.locator('#menu .item', { hasText: /^Set to NULL$/ }).click();
      // + Linha: valor novo na coluna name
      await g.page.locator('#add').click();
      s = await g.state();
      assert.deepEqual([s.inserts, s.sel], [1, { r: 6, col: 'name' }]);
      await g.page.keyboard.press('Enter');
      await g.page.keyboard.type('zelda');
      await g.page.keyboard.press('Enter');
      // excluir a 1ª linha pelo botão
      await click(g, 0, C.name);
      await g.page.locator('#del').click();
      s = await g.state();
      assert.deepEqual(s.deletes, [0]);
      assert.equal(s.save, 'Save (4)');
      await g.page.locator('#save').click();
      s = await g.state();
      assert.deepEqual([s.busy, s.saveDisabled, s.note], [true, true, 'Saving…']);
      assert.deepEqual(await lastCommit(g), {
        updates: [{ key: { id: 3 }, set: { email: null } }, { key: { id: 5 }, set: { email: null } }],
        inserts: [{ name: 'zelda' }],
        deletes: [{ key: { id: 1 } }],
      });
      // enquanto salva, não se edita
      await g.state({ op: 'edit', r: 1, col: 'name', text: 'x' });
      assert.equal((await g.state()).lastError, 'not editable');
    }));

  it('Ctrl+S salva; erro da extensão mantém as edições e libera os botões; Descartar limpa e volta a nota do resultado', () =>
    withGrid(async (g) => {
      await ready(g, users(6, { editNote: 'ignored when edit is present' }));
      await click(g, 1, C.email);
      await g.page.keyboard.press('F2');
      await g.page.keyboard.type('!');
      await g.page.keyboard.press('Enter');
      await g.page.keyboard.press('Control+s');
      assert.equal((await g.sent('commit')).length, 1);
      assert.deepEqual((await lastCommit(g)).updates, [{ key: { id: 2 }, set: { email: 'beto_1@mail.com!' } }]);
      await g.send({ type: 'table:status', level: 'error', message: 'duplicate key value violates unique constraint' });
      let s = await g.state();
      assert.deepEqual([s.busy, s.saveDisabled, s.noteClass, s.note], [false, false, 'error', 'duplicate key value violates unique constraint']);
      assert.deepEqual(s.edits, [[1, [['email', 'beto_1@mail.com!']]]], 'as edições continuam na tela');
      await g.page.locator('#discard').click();
      s = await g.state();
      assert.deepEqual([s.edits, s.save, s.note], [[], 'Save', ''], 'editNote não vale quando o resultado se edita');
    }));

  it('ordenar com alterações pendentes é bloqueado (com aviso); ordenado ANTES de editar, a chave sai da linha certa', () =>
    withGrid(async (g) => {
      await ready(g, users());
      const h = await g.page.locator(`.hcell[data-c="${C.email}"]`).boundingBox();
      await g.page.mouse.click(h!.x + 30, h!.y + 12);
      await g.page.mouse.click(h!.x + 30, h!.y + 12); // decrescente: edson_3, edson_..., claudio...
      let s = await g.state();
      assert.deepEqual(s.csort, [{ column: 'email', desc: true }]);
      assert.equal(s.shown[0][C.id], '4', 'edson_3 primeiro');
      await g.state({ op: 'edit', r: 0, col: 'name', text: 'EDSON' });
      await g.page.mouse.click(h!.x + 30, h!.y + 12);
      s = await g.state();
      assert.deepEqual(s.csort, [{ column: 'email', desc: true }], 'a ordenação não mudou');
      assert.equal(s.note, 'Save or discard the changes before sorting.');
      assert.equal(s.noteClass, 'warn');
      await g.state({ op: 'sort', col: 'id' }); // o gancho de teste também respeita
      assert.deepEqual((await g.state()).csort, [{ column: 'email', desc: true }]);
      await g.state({ op: 'save' });
      assert.deepEqual((await lastCommit(g)).updates, [{ key: { id: 4 }, set: { name: 'EDSON' } }], 'a chave é a da linha mostrada, não a da posição original');
      // depois de descartar, ordena de novo
      await g.send({ type: 'table:status', level: 'error', message: 'falhou' });
      await g.state({ op: 'discard' });
      await g.state({ op: 'sort', col: 'id' });
      assert.deepEqual((await g.state()).csort, [{ column: 'id', desc: false }]);
    }));

  it('resultado novo depois de salvar (keepScroll + notice): troca os dados, limpa as pendências, mantém rolagem e larguras', () =>
    withGrid(async (g) => {
      await ready(g, users(200));
      await g.state({ op: 'resize', col: 'email', dx: 60 });
      const w0 = ((await g.state()).widths as [string, number][]).find(([n]) => n === 'email')![1];
      await g.page.evaluate("document.getElementById('scroll').scrollTop = 24 * 100");
      await g.page.waitForSelector('.cell[data-r="105"]');
      await g.state({ op: 'edit', r: 104, col: 'name', text: 'novo' });
      await g.state({ op: 'select', r: 104, col: 'name' });
      await g.state({ op: 'save' });
      const fresh = users(200, { keepScroll: true, notice: '1 change saved.', noticeLevel: 'info' });
      (fresh.result as S).rows[104][1] = 'novo';
      await g.send(fresh);
      await g.page.waitForSelector('.cell[data-r="105"]');
      const s = await g.state();
      assert.deepEqual([s.edits, s.inserts, s.deletes, s.busy, s.save], [[], 0, [], false, 'Save']);
      assert.equal(s.note, '1 change saved.');
      assert.equal(s.noteClass, '');
      assert.deepEqual(s.sel, { r: 104, col: 'name' }, 'a célula ativa continua');
      assert.ok((await g.page.evaluate("document.getElementById('scroll').scrollTop")) as number >= 24 * 95, 'a rolagem continua');
      assert.equal(((s.widths as [string, number][]).find(([n]) => n === 'email')![1]), w0, 'a largura escolhida continua');
      assert.equal(await g.page.evaluate(`document.querySelector('.cell[data-r="104"][data-c="${C.name}"]').textContent`), 'novo');
      // sem keepScroll (consulta rodada de novo), volta ao topo
      await g.send(users(200));
      await g.page.waitForSelector('.cell[data-r="2"]');
      assert.equal(await g.page.evaluate("document.getElementById('scroll').scrollTop"), 0);
    }));

  it('limite com alterações pendentes manda dirty; resultado com parte das colunas insere só as que existem', () =>
    withGrid(async (g) => {
      await ready(g, users(5, {}, ['id', 'email']));
      await g.state({ op: 'limit', value: 500 });
      assert.deepEqual((await g.sent('limit')).at(-1), { type: 'limit', value: 500, dirty: false });
      await g.state({ op: 'addRow' });
      let s = await g.state();
      assert.deepEqual(s.sel, { r: 5, col: 'email' }, 'a linha nova começa na primeira coluna editável');
      await g.state({ op: 'edit', r: 5, col: 'email', text: 'novo@mail.com' });
      await g.state({ op: 'setNull', r: 1, col: 'email' });
      await g.state({ op: 'delete', r: 2 });
      await g.state({ op: 'limit', value: 1000 });
      assert.deepEqual((await g.sent('limit')).at(-1), { type: 'limit', value: 1000, dirty: true });
      s = await g.state({ op: 'save' });
      assert.equal(s.busy, true);
      assert.deepEqual(await lastCommit(g), {
        updates: [{ key: { id: 2 }, set: { email: null } }],
        inserts: [{ email: 'novo@mail.com' }],
        deletes: [{ key: { id: 3 } }],
      });
    }));

  it('sem inserir/excluir (canInsert/canDelete false): só editar', () =>
    withGrid(async (g) => {
      const msg = users();
      (msg.edit as S).canInsert = false;
      (msg.edit as S).canDelete = false;
      await ready(g, msg);
      assert.deepEqual([await visible(g, 'add'), await visible(g, 'del'), await visible(g, 'save')], [false, false, true]);
      const s = await g.state({ op: 'menu', r: 1, col: 'name' });
      assert.ok(s.menu.includes('Edit cell') && !s.menu.some((m: string) => /Insert row|Delete row/.test(m)), s.menu.join(' | '));
      await g.state({ op: 'closeMenu' });
      await g.state({ op: 'addRow' });
      assert.equal((await g.state()).inserts, 0);
    }));
});

describe('resultado de consulta somente leitura', { skip }, () => {
  it('com editNote: a nota explica (junto do aviso de corte), sem botões de edição, duplo clique abre o painel', () =>
    withGrid(async (g) => {
      const msg = users(5, { editNote: 'Include the primary key column (id) in the SELECT to edit the rows.' });
      delete msg.edit;
      (msg.result as S).truncated = true;
      await ready(g, msg);
      let s = await g.state();
      assert.equal(s.editable, false);
      assert.match(s.note, /^Result limited to 5 rows[^\n]*\nInclude the primary key column \(id\) in the SELECT to edit the rows\.$/);
      assert.equal(s.noteClass, 'warn');
      for (const id of ['add', 'del', 'save', 'discard', 'tbar']) assert.equal(await visible(g, id), false, id);
      await dbl(g, 1, C.name);
      s = await g.state();
      assert.deepEqual([s.editor, s.side.open], [null, true]);
      await click(g, 1, C.name);
      await g.page.keyboard.press('q');
      await g.page.keyboard.press('Delete');
      s = await g.state();
      assert.deepEqual([s.editor, s.edits], [null, []]);
      // ordenar continua valendo e a nota se mantém
      await g.state({ op: 'sort', col: 'name' });
      s = await g.state();
      assert.deepEqual(s.csort, [{ column: 'name', desc: false }]);
      assert.match(s.note, /Include the primary key/);
      // sem editNote e sem corte: nota vazia
      const plain = users(5);
      delete plain.edit;
      await ready(g, plain);
      assert.equal((await g.state()).note, '');
    }));

  it('sem `edit` o resultado é o de sempre: nada de editar, ganchos de edição recusam, Ctrl+S não manda nada', () =>
    withGrid(async (g) => {
      await ready(g, result(30));
      let s = await g.state({ op: 'edit', r: 1, col: 'name', text: 'x' });
      assert.equal(s.lastError, 'not editable');
      await g.state({ op: 'addRow' });
      await g.state({ op: 'delete', r: 1 });
      await click(g, 2, RC.name);
      await g.page.keyboard.press('Enter');
      await g.page.keyboard.press('Control+s');
      s = await g.state();
      assert.deepEqual([s.editable, s.editor, s.inserts, s.deletes, s.edits], [false, null, 0, [], []]);
      assert.equal((await g.sent('commit')).length, 0);
      assert.equal(await visible(g, 'save'), false);
      await g.state({ op: 'limit', value: 500 });
      assert.deepEqual((await g.sent('limit')).at(-1), { type: 'limit', value: 500, dirty: false });
    }));
});
