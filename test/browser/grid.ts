// Grid no navegador de verdade: duplo clique para editar, intervalo de células com soma/média, reordenar colunas arrastando,
// ordenar o resultado, buscar nas células, o painel de valor (texto longo e JSON), copiar/exportar por recorte e formato, linhas zebradas e o limite de linhas. Mouse e teclado reais (ver harness.ts).
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { available, launch, openGrid, result, table, RC, TC, type Grid, type S } from './harness';

const avail = available();
if (!avail.ok) console.log(`  ↷ testes do grid no navegador pulados: ${avail.why}`);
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
const ready = async (g: Grid, msg: unknown, r = 3) => {
  await g.send(msg);
  await g.page.waitForSelector(`.cell[data-r="${r}"]`);
};
const hbox = async (g: Grid, c: number) => (await g.page.locator(`.hcell[data-c="${c}"]`).boundingBox())!;
/** Faz `fn` com as teclas modificadoras seguradas (o mouse.click do Playwright não tem a opção `modifiers`). */
const held = async (g: Grid, mods: string[] | undefined, fn: () => Promise<void>) => {
  for (const m of mods ?? []) await g.page.keyboard.down(m);
  try {
    await fn();
  } finally {
    for (const m of [...(mods ?? [])].reverse()) await g.page.keyboard.up(m);
  }
};
const click = async (g: Grid, r: number, c: number, opts: { modifiers?: string[]; button?: 'left' | 'right' } = {}) => {
  const b = await g.box(r, c);
  await held(g, opts.modifiers, () => g.page.mouse.click(b.x + b.width / 2, b.y + b.height / 2, { button: opts.button }));
};
const drag = async (g: Grid, from: { x: number; y: number }, to: { x: number; y: number }, steps = 8) => {
  await g.page.mouse.move(from.x, from.y);
  await g.page.mouse.down();
  await g.page.mouse.move(to.x, to.y, { steps });
  await g.page.mouse.up();
};
const rowTexts = (g: Grid, r: number): Promise<string[]> => g.page.evaluate(`[...document.querySelectorAll('.cell[data-r="${r}"]')].map((e) => e.textContent)`);
const count = (g: Grid, sel: string) => g.page.locator(sel).count();
const lastCopy = async (g: Grid) => ((await g.sent('copy')).at(-1) as S | undefined)?.text as string;

describe('edição: duplo clique abre o valor que já está na célula', { skip }, () => {
  it('cursor no ponto clicado, digitar insere ali (não reescreve), Enter confirma e desce', () =>
    withGrid(async (g) => {
      await ready(g, table());
      const orig = 'edson_jairo3@gmail.com';
      const b = await g.box(3, TC.email);
      await g.page.mouse.dblclick(b.x + 8 + 40, b.y + 12);
      let s = await g.state();
      assert.equal(s.editor.tag, 'TEXTAREA');
      assert.equal(s.editor.value, orig, 'o editor abre com o valor atual, inteiro');
      assert.equal(s.editor.start, s.editor.end, 'nada selecionado: digitar não apaga o que já está lá');
      assert.ok(s.editor.start > 1 && s.editor.start < 12, `cursor perto de onde se clicou (${s.editor.start})`);
      const at = s.editor.start as number;
      await g.page.keyboard.type('XYZ');
      await g.page.keyboard.press('Enter');
      s = await g.state();
      assert.deepEqual(s.edits, [[3, [['email', orig.slice(0, at) + 'XYZ' + orig.slice(at)]]]]);
      assert.equal(s.save, 'Save (1)');
      assert.deepEqual(s.sel, { r: 4, col: 'email' }, 'Enter confirma e desce uma linha');
      assert.equal(s.editor, null);
    }));

  it('clicar depois do fim do texto põe o cursor no fim; no começo, no começo', () =>
    withGrid(async (g) => {
      await ready(g, table());
      const b = await g.box(3, TC.email);
      await g.page.mouse.dblclick(b.x + b.width - 4, b.y + 12);
      assert.equal((await g.state()).editor.start, 22, 'no fim do texto');
      await g.page.keyboard.press('Escape');
      await g.page.mouse.dblclick(b.x + 2, b.y + 12);
      assert.equal((await g.state()).editor.start, 0, 'no começo');
    }));

  it('Esc cancela; clicar em outra célula confirma', () =>
    withGrid(async (g) => {
      await ready(g, table());
      let b = await g.box(3, TC.email);
      await g.page.mouse.dblclick(b.x + 30, b.y + 12);
      await g.page.keyboard.type('QQ');
      await g.page.keyboard.press('Escape');
      let s = await g.state();
      assert.deepEqual([s.edits, s.editor], [[], null], 'Esc descarta o que foi digitado');
      b = await g.box(3, TC.email);
      await g.page.mouse.dblclick(b.x + 30, b.y + 12);
      await g.page.keyboard.type('QQ');
      await click(g, 6, TC.name);
      s = await g.state();
      assert.equal(s.edits.length, 1, 'o clique em outra célula confirmou, uma vez só');
      assert.match(s.edits[0][1][0][1], /QQ/);
      assert.equal(s.editor, null);
      assert.deepEqual(s.sel, { r: 6, col: 'name' });
    }));

  it('F2 e Enter abrem com o cursor no fim (ajuste pontual); digitar direto substitui', () =>
    withGrid(async (g) => {
      await ready(g, table());
      await click(g, 3, TC.email);
      await g.page.keyboard.press('F2');
      let s = await g.state();
      assert.deepEqual([s.editor.value, s.editor.start, s.editor.end], ['edson_jairo3@gmail.com', 22, 22]);
      await g.page.keyboard.press('Escape');
      await g.page.keyboard.press('Enter');
      s = await g.state();
      assert.deepEqual([s.editor.start, s.editor.end], [22, 22]);
      await g.page.keyboard.press('Escape');
      await g.page.keyboard.press('q');
      assert.equal((await g.state()).editor.value, 'q', 'digitar uma tecla com a célula selecionada começa um valor novo');
    }));

  it('valor com quebras de linha abre inteiro e confirmar sem mexer NÃO altera nada', () =>
    withGrid(async (g) => {
      await ready(g, table());
      const b = await g.box(1, TC.bio);
      await g.page.mouse.dblclick(b.x + 20, b.y + 12);
      let s = await g.state();
      assert.equal(s.editor.value, 'primeira linha\nsegunda linha\nterceira', 'as quebras de linha continuam lá');
      const h = await g.page.evaluate("getComputedStyle(document.querySelector('textarea.editor')).height");
      assert.equal(h, '68px', 'o editor cresce para mostrar as 3 linhas');
      await g.page.keyboard.press('Enter');
      s = await g.state();
      assert.deepEqual(s.edits, [], 'sem mexer, nenhuma alteração (antes, o campo de uma linha engolia as quebras)');
      await g.page.keyboard.press('Enter'); // a seleção desceu: volta para a linha 1 pelo teclado
      await click(g, 1, TC.bio);
      await g.page.keyboard.press('F2');
      await g.page.keyboard.press('Shift+Enter');
      await g.page.keyboard.type('quarta');
      await g.page.keyboard.press('Enter');
      s = await g.state();
      assert.deepEqual(s.edits, [[1, [['bio', 'primeira linha\nsegunda linha\nterceira\nquarta']]]], 'Shift+Enter põe uma quebra de linha dentro da célula');
    }));

  it('célula que não se edita (chave primária) abre o painel de valor em vez do editor', () =>
    withGrid(async (g) => {
      await ready(g, table());
      const b = await g.box(2, TC.id);
      await g.page.mouse.dblclick(b.x + 20, b.y + 12);
      const s = await g.state();
      assert.equal(s.editor, null);
      assert.equal(s.side.open, true);
      assert.equal(s.side.body, '4');
    }));

  it('valor inválido para a coluna fica no editor, com a mensagem; Esc desiste', () =>
    withGrid(async (g) => {
      await ready(g, table());
      const b = await g.box(0, TC.qty);
      await g.page.mouse.dblclick(b.x + b.width - 4, b.y + 12);
      await g.page.keyboard.type('abc');
      await g.page.keyboard.press('Enter');
      let s = await g.state();
      assert.ok(s.editor, 'continua no editor');
      assert.match(s.note, /whole number/);
      assert.equal(await count(g, 'textarea.editor.invalid'), 1);
      await g.page.keyboard.press('Escape');
      s = await g.state();
      assert.deepEqual([s.editor, s.edits], [null, []]);
    }));

  it('o botão de expandir leva o que foi digitado para o painel, onde se aplica com Ctrl+Enter', () =>
    withGrid(async (g) => {
      await ready(g, table());
      const b = await g.box(3, TC.email);
      await g.page.mouse.dblclick(b.x + b.width - 4, b.y + 12);
      await g.page.keyboard.type('+1');
      await g.page.locator('button.editor-expand').click();
      let s = await g.state();
      assert.deepEqual([s.editor, s.side.open, s.side.editing, s.side.text], [null, true, true, 'edson_jairo3@gmail.com+1']);
      await g.page.keyboard.type('+2');
      await g.page.keyboard.press('Control+Enter');
      s = await g.state();
      assert.deepEqual(s.edits, [[3, [['email', 'edson_jairo3@gmail.com+1+2']]]]);
      assert.equal(s.side.editing, false);
      assert.equal(s.side.body, 'edson_jairo3@gmail.com+1+2');
    }));

  it('JSON na célula abre compacto e, sem mexer, não vira alteração', () =>
    withGrid(async (g) => {
      await ready(g, table());
      const b = await g.box(0, TC.meta);
      await g.page.mouse.dblclick(b.x + 10, b.y + 12);
      assert.equal((await g.state()).editor.value, '{"plano":"pro","n":0}');
      await g.page.keyboard.press('Enter');
      assert.deepEqual((await g.state()).edits, []);
    }));
});

describe('seleção de intervalo, contagem e soma', { skip }, () => {
  it('arrastar o mouse seleciona; a barra mostra contagem, soma, média, mínimo e máximo; Ctrl+C copia como planilha', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      const a = await g.box(1, RC.id), z = await g.box(5, RC.preco);
      await drag(g, { x: a.x + 10, y: a.y + 10 }, { x: z.x + 20, y: z.y + 10 });
      const s = await g.state();
      assert.deepEqual([s.sel, s.rng], [{ r: 1, col: 'id' }, { r: 5, col: 'preco' }]);
      assert.deepEqual(
        { cells: s.selbar.stats.cells, rows: s.selbar.stats.rows, cols: s.selbar.stats.cols, numbers: s.selbar.stats.numbers, sum: s.selbar.stats.sum, avg: s.selbar.stats.avg, min: s.selbar.stats.min, max: s.selbar.stats.max },
        { cells: 20, rows: 5, cols: 4, numbers: 10, sum: '132.75', avg: '13.275', min: '2', max: '37.25' },
        'só entram os números (id e preco); nome e e-mail contam como células',
      );
      assert.match(s.selbar.text, /Sum132\.75/, 'na tela, no padrão brasileiro');
      assert.equal(await count(g, '.cell.inr'), 20);
      assert.deepEqual([await count(g, '.cell.et'), await count(g, '.cell.eb'), await count(g, '.cell.el'), await count(g, '.cell.er')], [4, 4, 5, 5], 'contorno só nas bordas');
      await g.page.keyboard.press('Control+c');
      const lines = (await lastCopy(g)).split('\n');
      assert.equal(lines.length, 5);
      assert.equal(lines[0], '2\tbeto\tbeto_1@gmail.com\t7.85');
    }));

  it('Shift+clique e Shift+setas estendem; seta sozinha volta a uma célula; clique solto limpa a barra', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await click(g, 2, RC.name);
      await click(g, 4, RC.email, { modifiers: ['Shift'] });
      let s = await g.state();
      assert.deepEqual([s.sel, s.rng, s.selbar.stats.cells], [{ r: 2, col: 'name' }, { r: 4, col: 'email' }, 6]);
      await g.page.keyboard.press('Shift+ArrowDown');
      s = await g.state();
      assert.deepEqual([s.rng, s.selbar.stats.cells], [{ r: 5, col: 'email' }, 8]);
      await g.page.keyboard.press('Shift+ArrowUp');
      await g.page.keyboard.press('Shift+ArrowUp');
      assert.equal((await g.state()).selbar.stats.cells, 4);
      await g.page.keyboard.press('ArrowDown');
      s = await g.state();
      assert.deepEqual([s.rng, s.selbar, s.sel], [null, null, { r: 3, col: 'name' }]);
      await click(g, 2, RC.name);
      await click(g, 3, RC.name, { modifiers: ['Shift'] });
      await click(g, 1, RC.id);
      assert.equal((await g.state()).selbar, null);
    }));

  it('Ctrl+A seleciona tudo: contagem e soma da grade inteira', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await click(g, 0, RC.id);
      await g.page.keyboard.press('Control+a');
      const s = await g.state();
      assert.deepEqual([s.sel, s.rng], [{ r: 0, col: 'id' }, { r: 39, col: 'extra' }]);
      assert.equal(s.selbar.stats.cells, 200);
      assert.equal(s.selbar.stats.nulls, 14);
      assert.equal(s.selbar.stats.sum, '6573', '820 (ids) + 5753 (preços), sem 0.1+0.2');
    }));

  it('a soma é exata: inteiros de 64 bits e decimais que o double erra', () =>
    withGrid(async (g) => {
      await ready(g, {
        type: 'result', title: 'x',
        result: { columns: [{ name: 'a', type: 'bigint' }, { name: 'b', type: 'numeric' }], rows: [['9223372036854775807', '0.1'], ['1', '0.2']], rowCount: 2, durationMs: 1, truncated: false },
      }, 1);
      await g.page.keyboard.press('Escape');
      await click(g, 0, 0);
      await click(g, 1, 1, { modifiers: ['Shift'] });
      const s = await g.state();
      assert.equal(s.selbar.stats.sum, '9223372036854775808.3');
      assert.equal(s.selbar.stats.max, '9223372036854775807');
    }));

  it('Delete em um intervalo põe NULL nas células editáveis que aceitam NULL', () =>
    withGrid(async (g) => {
      await ready(g, table());
      await click(g, 0, TC.name);
      await click(g, 1, TC.password, { modifiers: ['Shift'] });
      await g.page.keyboard.press('Delete');
      const s = await g.state();
      assert.deepEqual(s.edits, [
        [0, [['email', null], ['password', null]]],
        [1, [['email', null], ['password', null]]],
      ], 'name não aceita NULL: fica como está');
    }));

  it('botão direito dentro do intervalo mantém o intervalo e oferece copiar a seleção', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await click(g, 1, RC.id);
      await click(g, 3, RC.name, { modifiers: ['Shift'] });
      const b = await g.box(2, RC.name);
      await g.page.mouse.click(b.x + 20, b.y + 10, { button: 'right' });
      const s = await g.state();
      assert.deepEqual(s.rng, { r: 3, col: 'name' });
      assert.ok(s.menu.includes('Copy selection') && s.menu.includes('Copy selection with headers'), s.menu.join(' | '));
      await g.page.getByText('Copy selection with headers').click();
      assert.equal((await lastCopy(g)).split('\n')[0], 'id\tname');
    }));
});

describe('reordenar colunas arrastando o cabeçalho', { skip }, () => {
  const dragHeader = async (g: Grid, from: number, toRightOf: number) => {
    const a = await hbox(g, from), b = await hbox(g, toRightOf);
    await drag(g, { x: a.x + 30, y: a.y + 12 }, { x: b.x + b.width - 6, y: b.y + 14 }, 10);
  };

  it('a coluna vai para onde foi solta, os dados acompanham, a seleção continua na mesma coluna e não ordena', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await click(g, 2, RC.name);
      await dragHeader(g, RC.name, RC.email);
      const s = await g.state();
      assert.deepEqual(s.order, ['id', 'email', 'name', 'preco', 'extra']);
      assert.deepEqual(s.headers, ['id', 'email', 'name', 'preco', 'extra']);
      assert.deepEqual((await rowTexts(g, 0)).slice(0, 3), ['1', 'ana_0@gmail.com', 'ana'], 'as células seguem a ordem do cabeçalho');
      assert.deepEqual(s.sel, { r: 2, col: 'name' });
      assert.deepEqual(s.csort, [], 'terminar o arraste não é um clique de ordenação');
      assert.equal(await count(g, '.hghost, #dropmark'), 0, 'fantasma e marcador somem');
    }));

  it('na aba de dados mover a coluna também não pede ordenação ao servidor; clicar pede', () =>
    withGrid(async (g) => {
      await ready(g, table());
      await dragHeader(g, TC.name, TC.password);
      assert.equal((await g.sent('load')).length, 0);
      assert.deepEqual((await g.state()).order, ['id', 'email', 'password', 'name', 'bio', 'qty', 'meta']);
      const h = await hbox(g, TC.email);
      await g.page.mouse.click(h.x + 30, h.y + 12);
      const loads = await g.sent('load');
      assert.equal(loads.length, 1);
      assert.deepEqual(loads[0]!.sort, [{ column: 'email', desc: false }]);
    }));

  it('mexer menos de 5 px é um clique (ordena); soltar no mesmo lugar não muda nada', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      const h = await hbox(g, RC.preco);
      await drag(g, { x: h.x + 30, y: h.y + 12 }, { x: h.x + 33, y: h.y + 12 }, 2);
      assert.deepEqual((await g.state()).csort, [{ column: 'preco', desc: false }]);
      const a = await hbox(g, RC.email);
      await drag(g, { x: a.x + 30, y: a.y + 12 }, { x: a.x + 60, y: a.y + 12 }, 5);
      const s = await g.state();
      assert.deepEqual(s.order, ['id', 'name', 'email', 'preco', 'extra']);
      assert.deepEqual(s.csort, [{ column: 'preco', desc: false }], 'arrastar sem sair do lugar não é clique');
    }));

  it('a ordem escolhida vale para a mesma consulta rodando de novo e recomeça com outras colunas', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await dragHeader(g, RC.id, RC.preco);
      assert.deepEqual((await g.state()).order, ['name', 'email', 'preco', 'id', 'extra']);
      await g.send(result(30));
      await g.page.waitForSelector('.cell[data-r="3"]');
      assert.deepEqual((await g.state()).order, ['name', 'email', 'preco', 'id', 'extra'], 'mesmas colunas, outra execução');
      const other = result(10);
      other.result.columns.pop();
      other.result.rows = other.result.rows.map((r) => r.slice(0, 4));
      await g.send(other);
      await g.page.waitForSelector('.cell[data-r="3"]');
      assert.deepEqual((await g.state()).order, ['id', 'name', 'email', 'preco'], 'outras colunas: ordem original');
    }));

  it('o menu do cabeçalho restaura a ordem; copiar um intervalo segue a ordem da tela; redimensionar continua funcionando', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await dragHeader(g, RC.name, RC.email);
      await click(g, 0, RC.id);
      await click(g, 0, RC.name, { modifiers: ['Shift'] });
      await g.page.keyboard.press('Control+c');
      assert.equal(await lastCopy(g), '1\tana_0@gmail.com\tana', 'id, email, name (a ordem que se vê)');
      // redimensionar a 2ª coluna da tela (email)
      const h = await hbox(g, RC.email);
      const before = h.width;
      await drag(g, { x: h.x + h.width - 3, y: h.y + 12 }, { x: h.x + h.width + 47, y: h.y + 12 }, 5);
      assert.equal((await hbox(g, RC.email)).width, before + 50);
      const hh = await hbox(g, RC.preco);
      await g.page.mouse.click(hh.x + 5, hh.y + 12, { button: 'right' });
      assert.ok((await g.state()).menu.includes('Restore column order'));
      await g.page.getByText('Restore column order').click();
      assert.deepEqual((await g.state()).order, ['id', 'name', 'email', 'preco', 'extra']);
    }));
});

describe('ordenar o resultado da consulta', { skip }, () => {
  const headerClick = async (g: Grid, c: number, mods: string[] = []) => {
    const h = await hbox(g, c);
    await held(g, mods, () => g.page.mouse.click(h.x + 30, h.y + 12));
  };
  const col = (s: S, name: string) => (s.shown as string[][]).map((r) => r[s.columns.indexOf(name)]);

  it('clique alterna crescente → decrescente → original, com seta no cabeçalho', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await headerClick(g, RC.preco);
      let s = await g.state();
      assert.deepEqual(s.csort, [{ column: 'preco', desc: false }]);
      assert.equal(s.headers[RC.preco], 'preco ▲');
      await headerClick(g, RC.preco);
      s = await g.state();
      assert.equal(s.headers[RC.preco], 'preco ▼');
      assert.deepEqual(col(s, 'preco').slice(0, 3), ['287.15', '279.80', '272.45']);
      await headerClick(g, RC.preco);
      s = await g.state();
      assert.deepEqual([s.csort, col(s, 'id').slice(0, 3), s.perm], [[], ['1', '2', '3'], null]);
    }));

  it('números pelo valor ("9" antes de "10"), texto na ordem natural, NULL sempre no fim nos dois sentidos', () =>
    withGrid(async (g) => {
      await ready(g, {
        type: 'result', title: 'x',
        result: {
          columns: [{ name: 'n', type: 'numeric' }, { name: 't', type: 'text' }],
          rows: [['10', 'item 10'], ['9', 'item 9'], [null, null], ['100.5', 'Item 2'], ['-3', 'item 1']], rowCount: 5, durationMs: 1, truncated: false,
        },
      }, 4);
      await headerClick(g, 0);
      assert.deepEqual(col(await g.state(), 'n'), ['-3', '9', '10', '100.5', 'NULL']);
      await headerClick(g, 0);
      assert.deepEqual(col(await g.state(), 'n'), ['100.5', '10', '9', '-3', 'NULL'], 'NULL continua no fim em ordem decrescente');
      await headerClick(g, 0);
      await headerClick(g, 1);
      assert.deepEqual(col(await g.state(), 't'), ['item 1', 'Item 2', 'item 9', 'item 10', 'NULL']);
    }));

  it('Shift+clique soma colunas (a 2ª desempata a 1ª)', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await headerClick(g, RC.name);
      await headerClick(g, RC.preco, ['Shift']);
      await headerClick(g, RC.preco, ['Shift']);
      const s = await g.state();
      assert.deepEqual(s.csort, [{ column: 'name', desc: false }, { column: 'preco', desc: true }]);
      assert.deepEqual([s.headers[RC.name], s.headers[RC.preco]], ['name ▲1', 'preco ▼2']);
      assert.deepEqual(col(s, 'name').slice(0, 2), ['ana', 'ana']);
      assert.deepEqual(col(s, 'preco').slice(0, 2), ['265.10', '235.70'], 'dentro de "ana", o preço maior primeiro');
    }));

  it('rodar a mesma consulta de novo mantém a ordenação; outras colunas recomeçam; o aviso de resultado cortado a menciona', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await headerClick(g, RC.preco);
      await headerClick(g, RC.preco);
      await g.send(result(40, { truncated: true, rowCount: 40 }));
      await g.page.waitForSelector('.cell[data-r="3"]');
      const s = await g.state();
      assert.deepEqual(s.csort, [{ column: 'preco', desc: true }]);
      assert.equal(col(s, 'preco')[0], '287.15');
      assert.match(s.note, /limited to 40 rows.*The sort applies only to these rows/);
      const other = result(10);
      other.result.columns[0]!.name = 'codigo';
      await g.send(other);
      await g.page.waitForSelector('.cell[data-r="3"]');
      assert.deepEqual((await g.state()).csort, []);
    }));

  it('o menu do cabeçalho ordena e tira a ordenação', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      const h = await hbox(g, RC.preco);
      await g.page.mouse.click(h.x + 5, h.y + 12, { button: 'right' });
      let s = await g.state();
      assert.ok(s.menu.includes('Remove sorting from this column (off)'), 'sem ordenação, não há o que tirar');
      await g.page.getByText('Sort descending').click();
      assert.equal(col(await g.state(), 'preco')[0], '287.15');
      await g.page.mouse.click(h.x + 5, h.y + 12, { button: 'right' });
      await g.page.getByText('Remove sorting from this column').click();
      s = await g.state();
      assert.deepEqual(s.csort, []);
    }));

  it('Exportar leva a ordem das colunas e das linhas que estão na tela', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await headerClick(g, RC.preco);
      await headerClick(g, RC.preco);
      const a = await hbox(g, RC.id), b = await hbox(g, RC.preco);
      await drag(g, { x: a.x + 30, y: a.y + 12 }, { x: b.x + b.width - 6, y: b.y + 14 }, 8);
      await g.page.getByRole('button', { name: 'Export…' }).click();
      const ex = (await g.sent('export')).at(-1)!;
      assert.deepEqual(ex.view.order, [1, 2, 3, 0, 4]);
      assert.equal(ex.view.perm[0], 39, 'o maior preço (última linha) vai primeiro');
      assert.equal(ex.view.perm.length, 40);
    }));

  it('na aba de dados o clique pede a ordenação ao servidor (e não reordena aqui)', () =>
    withGrid(async (g) => {
      await ready(g, table());
      const h = await hbox(g, TC.name);
      await g.page.mouse.click(h.x + 30, h.y + 12);
      const loads = await g.sent('load');
      assert.equal(loads.length, 1);
      assert.deepEqual([loads[0]!.sort, loads[0]!.page], [[{ column: 'name', desc: false }], 0]);
      const s = await g.state();
      assert.deepEqual([s.csort, s.perm], [[], null]);
    }));
});

describe('buscar nas células', { skip }, () => {
  it('Ctrl+F abre a busca; destaca os achados, conta e navega com Enter / Shift+Enter (dando a volta)', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await click(g, 0, RC.name);
      await g.page.keyboard.press('Control+f');
      await g.page.keyboard.type('beto_1');
      await g.page.waitForTimeout(260);
      let s = await g.state();
      assert.deepEqual([s.find.open, s.find.hits, s.find.count], [true, 3, '1 of 3']);
      assert.equal(await count(g, '.cell.hit, .cell.hitcur'), 3);
      assert.equal(await count(g, '.cell.hitcur'), 1);
      await g.page.keyboard.press('Enter');
      s = await g.state();
      assert.deepEqual([s.find.cur, s.sel], [1, { r: 13, col: 'email' }], 'Enter vai para o achado seguinte e seleciona a célula');
      await g.page.keyboard.press('Enter');
      await g.page.keyboard.press('Enter');
      assert.equal((await g.state()).find.cur, 0, 'depois do último volta ao primeiro');
      await g.page.keyboard.press('Shift+Enter');
      s = await g.state();
      assert.deepEqual([s.find.cur, s.find.count], [2, '3 of 3']);
    }));

  it('começa pelo primeiro achado a partir da célula ativa, na ordem de leitura', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await click(g, 13, RC.id);
      await g.page.keyboard.press('Control+f');
      await g.page.keyboard.type('beto_1');
      await g.page.waitForTimeout(260);
      assert.equal((await g.state()).find.cur, 1, 'beto_13 está na mesma linha da célula ativa, à direita');
      await g.page.keyboard.press('Escape');
      await click(g, 14, RC.id);
      await g.page.keyboard.press('Control+f');
      await g.page.locator('#findq').fill('beto_1 ');
      await g.page.locator('#findq').fill('beto_1');
      await g.page.waitForTimeout(260);
      assert.equal((await g.state()).find.cur, 2, 'uma linha abaixo, o próximo é beto_17');
    }));

  it('maiúsculas e expressão regular são opções; regex inválida avisa sem quebrar', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await g.page.keyboard.press('Control+f');
      await g.page.keyboard.type('BETO');
      await g.page.waitForTimeout(260);
      assert.equal((await g.state()).find.hits, 20, 'nomes e e-mails, sem diferenciar maiúsculas');
      await g.page.getByRole('button', { name: 'Aa' }).click();
      let s = await g.state();
      assert.deepEqual([s.find.hits, s.find.count, s.find.cs], [0, 'Nothing found', true]);
      await g.page.getByRole('button', { name: 'Aa' }).click();
      await g.page.getByRole('button', { name: '.*' }).click();
      await g.page.locator('#findq').fill('^beto_\\d+@');
      await g.page.waitForTimeout(260);
      assert.equal((await g.state()).find.hits, 10, 'só os e-mails');
      await g.page.locator('#findq').fill('(');
      await g.page.waitForTimeout(260);
      s = await g.state();
      assert.deepEqual([s.find.count, s.find.hits], ['Invalid expression', 0]);
      assert.equal(await count(g, '#findq.bad'), 1);
    }));

  it('Esc fecha e tira os destaques; a busca acompanha a ordenação e as edições', () =>
    withGrid(async (g) => {
      await ready(g, table());
      await g.page.keyboard.press('Control+f');
      await g.page.keyboard.type('NULL');
      await g.page.waitForTimeout(260);
      assert.equal((await g.state()).find.hits, 8, '2 qty + 6 meta sem valor');
      await g.page.keyboard.press('Escape');
      const s = await g.state();
      assert.deepEqual([s.find.open, await count(g, '.cell.hit, .cell.hitcur'), await count(g, '#find:visible')], [false, 0, 0]);
      // edição entra na busca
      const b = await g.box(2, TC.name);
      await g.page.mouse.dblclick(b.x + b.width - 4, b.y + 12);
      await g.page.keyboard.type('ZZTOP');
      await g.page.keyboard.press('Enter');
      await g.page.keyboard.press('Control+f');
      await g.page.keyboard.type('zztop');
      await g.page.waitForTimeout(260);
      assert.equal((await g.state()).find.hits, 1);
    }));

  it('a faixa de busca não cobre linhas nem o painel de valor', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await click(g, 1, RC.extra);
      await g.page.keyboard.press('Alt+Enter');
      await g.page.keyboard.press('Control+f');
      const find = (await g.page.locator('#find').boundingBox())!;
      const grid = (await g.page.locator('#scroll').boundingBox())!;
      const side = (await g.page.locator('#side').boundingBox())!;
      assert.ok(find.y + find.height <= grid.y + 1, 'acima da grade, não por cima');
      assert.ok(find.x + find.width <= side.x + 1, 'só na largura da grade');
    }));
});

describe('painel de valor: texto longo e JSON', { skip }, () => {
  it('Alt+Enter abre e fecha; acompanha a seleção; JSON vem formatado e colorido; NULL aparece como NULL', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await click(g, 1, RC.extra);
      await g.page.keyboard.press('Alt+Enter');
      let s = await g.state();
      assert.equal(s.side.open, true);
      assert.equal(s.side.meta, 'JSON · 45 characters');
      assert.equal(s.side.body, '{\n  "k": 1,\n  "tags": [\n    "a",\n    "b"\n  ],\n  "nested": {\n    "ok": true\n  }\n}');
      assert.ok(s.side.colored > 20, 'o JSON é colorido por tipo');
      await g.page.keyboard.press('ArrowUp'); // linha 0: NULL
      s = await g.state();
      assert.deepEqual([s.side.meta, s.side.body], ['NULL', 'NULL']);
      await g.page.keyboard.press('ArrowLeft');
      s = await g.state();
      assert.deepEqual([s.side.title, s.side.cur, s.side.body], ['Row 1', 'preco', '0.50']);
      await g.page.keyboard.press('Alt+Enter');
      assert.equal((await g.state()).side.open, false);
    }));

  it('mostra a linha inteira: clicar no número da linha ou numa célula traz todas as colunas, na ordem da grade', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await g.page.getByRole('button', { name: 'Value', exact: true }).click();
      let s = await g.state();
      assert.deepEqual([s.side.row, /Select a row or a cell/.test(s.side.body)], [[], true], 'nada selecionado: diz o que fazer');
      // pelo número da linha
      await g.page.locator('.cell.rn[data-rn="1"]').click();
      s = await g.state();
      const row1 = [['id', '2'], ['name', 'beto'], ['email', 'beto_1@gmail.com'], ['preco', '7.85'], ['extra', '{"k":1,"tags":["a","b"],"nested":{"ok":true}}']];
      assert.deepEqual([s.side.title, s.side.cur, s.side.row], ['Row 2', 'id', row1]);
      // por uma célula: a coluna dela vem destacada e completa (aqui, o JSON formatado), as outras continuam lá
      await click(g, 1, RC.name);
      s = await g.state();
      assert.deepEqual([s.side.cur, s.side.meta, s.side.row], ['name', 'Text · 4 characters', row1]);
      await g.page.keyboard.press('ArrowUp'); // outra linha: o painel acompanha
      s = await g.state();
      assert.deepEqual([s.side.title, s.side.row.at(-1)], ['Row 1', ['extra', 'NULL']]);
      assert.equal(await count(g, '.sfv.isnull'), 1);
      // colunas reordenadas na grade: o painel segue a ordem
      const from = await hbox(g, RC.email);
      const to = await hbox(g, RC.id);
      await drag(g, { x: from.x + 30, y: from.y + 10 }, { x: to.x + 3, y: to.y + 10 });
      s = await g.state();
      await click(g, 2, RC.name);
      s = await g.state();
      assert.deepEqual([s.order[0], s.side.row.map((f: string[]) => f[0])], ['email', s.order]);
    }));

  it('clicar numa coluna do painel leva a seleção da grade para ela e mostra o valor completo; marcar um trecho do texto não', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await click(g, 1, RC.name);
      await g.page.keyboard.press('Alt+Enter');
      const field = (name: string) => g.page.locator('.sf', { has: g.page.locator('.sfn', { hasText: new RegExp('^' + name + '$') }) });
      await field('extra').click();
      let s = await g.state();
      assert.deepEqual([s.sel, s.side.cur, s.side.meta], [{ r: 1, col: 'extra' }, 'extra', 'JSON · 45 characters']);
      assert.match(s.side.body, /^\{\n {2}"k": 1/);
      await g.page.locator('#sidecopy').click();
      assert.equal(await lastCopy(g), '{"k":1,"tags":["a","b"],"nested":{"ok":true}}', '"Copiar valor" leva o da coluna selecionada');
      // o foco voltou para a grade: as setas continuam andando
      await field('email').click();
      await g.page.keyboard.press('ArrowLeft');
      assert.deepEqual((await g.state()).sel, { r: 1, col: 'name' });
      const b = (await field('email').locator('.sfv').boundingBox())!;
      await drag(g, { x: b.x + 2, y: b.y + 8 }, { x: b.x + 60, y: b.y + 8 });
      s = await g.state();
      assert.ok(String(await g.page.evaluate('getSelection().toString()')).startsWith('beto'), 'o trecho ficou marcado');
      assert.equal(s.side.cur, 'name', 'e a seleção da grade não mudou');
    }));

  it('muitas colunas: a selecionada fica à vista; valores compridos das outras são resumidos e não passam da largura do painel', () =>
    withGrid(async (g) => {
      const n = 60;
      const long = 'palavra '.repeat(200) + 'x'.repeat(3000);
      await ready(g, {
        type: 'result', title: 'x',
        result: { columns: Array.from({ length: n }, (_, i) => ({ name: 'coluna_' + i, type: 'text' })), rows: [0, 1].map((r) => Array.from({ length: n }, (_, c) => (c === 30 ? long : `v${r}.${c}`))), rowCount: 2, durationMs: 1, truncated: false },
      }, 1);
      await click(g, 0, 0);
      await g.page.keyboard.press('Alt+Enter');
      const view = () => g.page.evaluate(`(() => {
        const box = document.getElementById('sidefields'), b = box.getBoundingClientRect(), c = box.querySelector('.sf.cur').getBoundingClientRect();
        return { top: c.top - b.top, below: c.bottom - b.bottom, over: box.scrollWidth - box.clientWidth, long: box.children[30].getBoundingClientRect().height };
      })()`) as Promise<{ top: number; below: number; over: number; long: number }>;
      await g.page.keyboard.press('End');
      let v = await view();
      assert.ok(v.top >= -1 && v.below <= 1, `a última coluna está à vista: ${JSON.stringify(v)}`);
      assert.ok(v.over <= 0 && v.long < 130, `resumo de 4 linhas, sem rolar para o lado: ${JSON.stringify(v)}`);
      await g.state({ op: 'select', r: 0, col: 'coluna_30' }); // não cabe inteira: começa pelo nome dela
      v = await view();
      assert.ok(Math.abs(v.top) <= 1 && v.long > 500, `inteira, a partir do nome: ${JSON.stringify(v)}`);
      assert.equal(await g.page.evaluate("document.getElementById('sidebody').textContent.length"), long.length);
    }));

  it('texto com quebras de linha aparece com elas, "Copiar" leva o valor como está; não há mais "Quebrar"', () =>
    withGrid(async (g) => {
      await ready(g, table());
      await click(g, 1, TC.bio);
      await g.page.keyboard.press('Alt+Enter');
      const s = await g.state();
      assert.equal(s.side.meta, 'Text · 37 characters · 3 lines');
      assert.equal(s.side.body, 'primeira linha\nsegunda linha\nterceira');
      assert.deepEqual(await g.page.locator('#sidehead button').allTextContents(), ['JSON', '✕']);
      await g.page.locator('#sidecopy').click();
      assert.equal(await lastCopy(g), 'primeira linha\nsegunda linha\nterceira');
    }));

  it('"JSON" mostra a linha inteira como um objeto, colorido, com a coluna selecionada destacada; acompanha a seleção e copia tudo', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await click(g, 1, RC.name);
      await g.page.keyboard.press('Alt+Enter');
      const toggle = g.page.getByRole('button', { name: 'JSON', exact: true });
      assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
      await toggle.click();
      const row1 = { id: 2, name: 'beto', email: 'beto_1@gmail.com', preco: '7.85', extra: { k: 1, tags: ['a', 'b'], nested: { ok: true } } };
      let s = await g.state();
      assert.deepEqual([s.side.json, s.side.title, s.side.doc], [true, 'Row 2', JSON.stringify(row1, null, 2)]);
      assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
      assert.equal((await g.page.locator('.jf.cur').innerText()).trim(), '"name": "beto",');
      assert.ok((await count(g, '#sidejsondoc .j-key')) >= 8 && (await count(g, '#sidejsondoc .j-num')) >= 2, 'colorido por tipo');
      assert.deepEqual([await g.page.locator('#sidecopy').innerText(), await g.page.locator('#sidecopyfmt').isVisible(), await g.page.locator('#sideedit').isVisible()], ['Copy JSON', false, false]);
      await g.page.locator('#sidecopy').click();
      assert.equal(await lastCopy(g), JSON.stringify(row1, null, 2));
      // clicar num pedaço leva a seleção para a coluna; as setas trocam de linha e o documento acompanha
      await g.page.locator('.jf', { hasText: '"preco"' }).click();
      await g.page.keyboard.press('ArrowUp');
      s = await g.state();
      assert.deepEqual([s.sel, s.side.title, JSON.parse(s.side.doc).extra], [{ r: 0, col: 'preco' }, 'Row 1', null]);
      await toggle.click();
      s = await g.state();
      assert.deepEqual([s.side.json, s.side.cur, await g.page.locator('#sidecopy').innerText()], [false, 'preco', 'Copy value']);
    }));

  it('JSON: segue a ordem das colunas na tela, mostra a alteração ainda não salva e volta depois de editar no painel', () =>
    withGrid(async (g) => {
      await ready(g, table());
      await g.state({ op: 'moveCol', col: 'email', to: 0 });
      await g.state({ op: 'edit', r: 0, col: 'name', text: 'ana maria' });
      await click(g, 0, TC.name);
      await g.page.keyboard.press('Alt+Enter');
      await g.page.locator('#sidejson').click();
      let s = await g.state();
      assert.deepEqual(Object.keys(JSON.parse(s.side.doc)).slice(0, 3), ['email', 'id', 'name']);
      assert.equal(JSON.parse(s.side.doc).name, 'ana maria');
      await g.state({ op: 'sideEdit' });
      assert.equal(await g.page.locator('#sidejson').isVisible(), false, 'editando, o painel é do editor');
      await g.page.keyboard.type('!');
      await g.page.keyboard.press('Control+Enter');
      s = await g.state();
      assert.deepEqual([s.side.json, JSON.parse(s.side.doc).name], [true, 'ana maria!']);
    }));

  it('JSON de uma linha enorme: mostra o começo com aviso, e "Copiar JSON" leva tudo; sem linha escolhida diz o que fazer', () =>
    withGrid(async (g) => {
      await ready(g, { type: 'result', title: 'x', result: { columns: [{ name: 'a', type: 'text' }, { name: 'b', type: 'text' }], rows: [['x'.repeat(250_000), 'fim']], rowCount: 1, durationMs: 1, truncated: false } }, 0);
      await g.page.getByRole('button', { name: 'Value', exact: true }).click();
      await g.page.locator('#sidejson').click();
      assert.match((await g.state()).side.body, /Select a row or a cell/);
      await click(g, 0, 0);
      const s = await g.state();
      assert.match(s.side.doc, /showing the first 200,000 characters; "Copy JSON" takes all of it/);
      assert.ok(s.side.doc.length < 201_000);
      await g.page.locator('#sidecopy').click();
      assert.deepEqual(JSON.parse(await lastCopy(g)), { a: 'x'.repeat(250_000), b: 'fim' });
    }));

  it('texto que é um documento JSON mostra os números exatamente como estão; "Copiar formatado" também', () =>
    withGrid(async (g) => {
      await ready(g, {
        type: 'result', title: 'x',
        result: { columns: [{ name: 'doc', type: 'text' }], rows: [['{"id":12345678901234567890,"preco":1.50,"lista":[1,2]}']], rowCount: 1, durationMs: 1, truncated: false },
      }, 0);
      await click(g, 0, 0);
      await g.page.keyboard.press('Alt+Enter');
      const s = await g.state();
      assert.match(s.side.meta, /^Text with JSON/);
      assert.match(s.side.body, /"id": 12345678901234567890,\n {2}"preco": 1\.50,/);
      await g.page.locator('#sidecopyfmt').click();
      assert.match(await lastCopy(g), /12345678901234567890/);
      await g.page.locator('#sidecopy').click();
      assert.equal(await lastCopy(g), '{"id":12345678901234567890,"preco":1.50,"lista":[1,2]}', 'o valor original não é tocado');
    }));

  it('duplo clique numa célula de resultado (somente leitura) abre o painel', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      const b = await g.box(1, RC.email);
      await g.page.mouse.dblclick(b.x + 20, b.y + 12);
      const s = await g.state();
      assert.deepEqual([s.side.open, s.side.body, s.editor], [true, 'beto_1@gmail.com', null]);
    }));

  it('editar no painel: aplica com Ctrl+Enter, valida pelo tipo da coluna, Esc desiste', () =>
    withGrid(async (g) => {
      await ready(g, table());
      await click(g, 0, TC.name);
      await g.page.keyboard.press('Alt+Enter');
      await g.page.getByRole('button', { name: 'Edit' }).click();
      let s = await g.state();
      assert.deepEqual([s.side.editing, s.side.text, s.side.title], [true, 'ana', 'nametext']);
      assert.equal(await g.page.locator('#sidefields').isVisible(), false, 'editando, o painel é todo do editor');
      await g.page.keyboard.type('!');
      await g.page.keyboard.press('Control+Enter');
      s = await g.state();
      assert.deepEqual([s.edits, s.side.editing, s.side.body], [[[0, [['name', 'ana!']]]], false, 'ana!']);
      assert.deepEqual([s.side.title, s.side.row.length, await count(g, '.sf.cur.dirty')], ['Row 1', 7, 1], 'volta para a linha inteira, com a coluna alterada marcada');
      // coluna inteira: texto inválido fica no painel com a mensagem
      await g.state({ op: 'select', r: 0, col: 'qty' }); // com o painel aberto a coluna fica atrás dele: seleciona pelo gancho
      await g.page.getByRole('button', { name: 'Edit' }).click();
      await g.page.keyboard.type('x');
      await g.page.keyboard.press('Control+Enter');
      s = await g.state();
      assert.deepEqual([s.side.editing, /whole number/.test(s.side.error)], [true, true]);
      await g.page.keyboard.press('Escape');
      s = await g.state();
      assert.deepEqual([s.side.editing, s.edits.length], [false, 1]);
    }));

  it('JSON na aba de dados: edita formatado, valida e grava compacto; sem mexer não altera', () =>
    withGrid(async (g) => {
      await ready(g, table());
      await g.state({ op: 'select', r: 0, col: 'meta' }); // a última coluna passa da largura da janela
      await g.page.locator('#sidetoggle').click();
      await g.page.getByRole('button', { name: 'Edit' }).click();
      let s = await g.state();
      assert.equal(s.side.text, '{\n  "plano": "pro",\n  "n": 0\n}');
      await g.page.keyboard.press('Control+Enter');
      assert.deepEqual((await g.state()).edits, [], 'aplicar sem mudar o texto não vira alteração');
      await g.page.getByRole('button', { name: 'Edit' }).click();
      await g.page.keyboard.press('Control+a');
      await g.page.keyboard.type('{oops');
      await g.page.keyboard.press('Control+Enter');
      s = await g.state();
      assert.match(s.side.error, /Invalid JSON/);
      await g.page.keyboard.press('Control+a');
      await g.page.keyboard.type('{ "plano": "max", "n": 0 }');
      await g.page.keyboard.press('Control+Enter');
      s = await g.state();
      assert.deepEqual(s.edits, [[0, [['meta', '{"plano":"max","n":0}']]]]);
    }));

  it('texto gigante: o painel mostra o começo com aviso, e "Copiar" leva tudo', () =>
    withGrid(async (g) => {
      const big = 'x'.repeat(300_000);
      await ready(g, { type: 'result', title: 'x', result: { columns: [{ name: 't', type: 'text' }], rows: [[big]], rowCount: 1, durationMs: 1, truncated: false } }, 0);
      await click(g, 0, 0);
      await g.page.keyboard.press('Alt+Enter');
      const shown = (await g.page.evaluate("document.getElementById('sidebody').textContent.length")) as number;
      assert.ok(shown > 200_000 && shown < 200_300, `cortado em 200 mil (${shown})`);
      assert.match((await g.state()).side.meta, /300,000 characters/);
      await g.page.locator('#sidecopy').click();
      assert.equal((await lastCopy(g)).length, 300_000);
    }));

  it('a divisória arrasta e muda a largura do painel', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await click(g, 1, RC.extra);
      await g.page.keyboard.press('Alt+Enter');
      const w0 = (await g.page.locator('#side').boundingBox())!.width;
      const sp = (await g.page.locator('#split').boundingBox())!;
      await drag(g, { x: sp.x + 2, y: sp.y + 100 }, { x: sp.x - 98, y: sp.y + 100 }, 5);
      const w1 = (await g.page.locator('#side').boundingBox())!.width;
      assert.ok(Math.abs(w1 - (w0 + 100)) <= 2, `largura ${w0} → ${w1}`);
    }));
});

describe('cabeçalho', { skip }, () => {
  it('a célula do canto continua fixa ao rolar para o lado', () =>
    withGrid(async (g) => {
      const wide = result(20);
      wide.result.columns = Array.from({ length: 30 }, (_, i) => ({ name: 'coluna_' + i, type: 'text' }));
      wide.result.rows = Array.from({ length: 20 }, (_, r) => Array.from({ length: 30 }, (_, c) => `valor ${r}.${c}`));
      await ready(g, wide);
      await g.page.evaluate("document.getElementById('scroll').scrollLeft = 900");
      await g.page.waitForTimeout(100);
      const rn = (await g.page.locator('.hcell.rn').boundingBox())!;
      const scroll = (await g.page.locator('#scroll').boundingBox())!;
      assert.ok(Math.abs(rn.x - scroll.x) <= 1, `canto em ${rn.x}, grade em ${scroll.x}`);
    }));

  it('clicar no canto seleciona tudo, como Ctrl+A: contagem, cópia inteira, e as linhas escolhidas pelo número saem', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await g.page.locator('.cell.rn[data-rn="2"]').click();
      const corner = g.page.locator('.hcell.rn');
      assert.equal(await corner.getAttribute('title'), 'Select all (Ctrl+A)');
      await corner.click();
      let s = await g.state();
      assert.deepEqual([s.sel, s.rng, s.csort], [{ r: 0, col: 'id' }, { r: 39, col: 'extra' }, []]);
      assert.match(s.selbar.text, /^200 cells \(40 × 5\)/);
      assert.equal(await count(g, '.row.rsel'), 0);
      await g.page.keyboard.press('Control+c'); // o foco foi para a grade
      assert.equal((await lastCopy(g)).split('\n').length, 40);
      const byMouse = [s.sel, s.rng];
      await g.page.keyboard.press('Escape');
      await g.page.keyboard.press('Control+a');
      s = await g.state();
      assert.deepEqual([s.sel, s.rng], byMouse);
    }));

  it('o canto fica por cima do que passa por baixo dele ao rolar, e recebe o clique', () =>
    withGrid(async (g) => {
      await ready(g, table());
      for (const left of [60, 75, 90, 120, 145]) { // alças e funis de colunas diferentes embaixo do canto
        await g.page.evaluate(`document.getElementById('scroll').scrollLeft = ${left}`);
        const b = (await g.page.locator('.hcell.rn').boundingBox())!;
        const hits = await g.page.evaluate(`[[4, 6], [26, 17], [48, 17], [40, 30]].every(([x, y]) => document.elementFromPoint(${b.x} + x, ${b.y} + y).closest('.hcell.rn'))`);
        assert.equal(hits, true, `rolado ${left}px`);
      }
      await g.page.locator('.hcell.rn').click();
      assert.deepEqual((await g.state()).rng, { r: 11, col: 'meta' });
    }));

  it('com o mouse na linha, o número dela não deixa ver a coluna que passa por baixo', () =>
    withGrid(async (g) => {
      await ready(g, table());
      await g.page.addStyleTag({ content: ':root, body { --vscode-list-hoverBackground: rgba(255, 255, 255, .06); }' });
      await g.page.evaluate("document.getElementById('scroll').scrollLeft = 90");
      await g.page.waitForTimeout(80); // a rolagem redesenha as linhas
      const at = (await g.page.locator('.cell.rn[data-rn="3"]').boundingBox())!;
      await g.page.mouse.move(at.x + 10, at.y + 10);
      const bg = await g.page.evaluate(`getComputedStyle(document.querySelector('.cell.rn[data-rn="3"]')).backgroundColor`);
      assert.match(bg, /^rgb\(/, `fundo opaco, e não ${bg}`);
    }));

  it('duplo clique na borda ajusta a coluna e não ordena (nem duas vezes)', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      const h = await hbox(g, RC.email);
      await g.page.mouse.dblclick(h.x + h.width - 3, h.y + 12);
      const s = await g.state();
      assert.deepEqual(s.csort, []);
      const w = Object.fromEntries(s.widths as [string, number][]);
      assert.ok(w.email! >= 150 && w.email! <= 260, `largura ajustada ${w.email}`);
    }));
});

// ---- menu "Copiar como" / "Exportar" e linhas zebradas ---------------------------------------------------------------------

const FORMATS_COPY = ['Text, without headers', 'Text, with headers', 'Comma-separated list', 'CSV', 'JSON', 'Compact JSON', 'Markdown', 'HTML', 'Styled HTML', 'XML', 'SQL INSERT', 'SQL IN'];
const FORMATS_EXPORT = ['CSV', 'Excel', 'Parquet', 'JSON', 'Compact JSON', 'Markdown', 'HTML', 'Styled HTML', 'XML', 'SQL INSERT', 'SQL IN'];
/** Caixa de menu aberta no nível `level` (0 = o menu principal, 1 = submenu, 2 = o do formato). */
const menuBox = (g: Grid, level: number) => g.page.locator('.menu:not([hidden])').nth(level);
const entries = (g: Grid, level: number): Promise<string[]> => menuBox(g, level).locator('.item').allTextContents();
const rowsMsg = async (g: Grid) => (await g.sent('rows')).at(-1) as S;
const headerClick = async (g: Grid, c: number) => {
  const h = await hbox(g, c);
  await g.page.mouse.click(h.x + 30, h.y + 12);
};

describe('copiar como e exportar: recorte × formato', { skip }, () => {
  it('botão direito: "Copiar como" abre os recortes (com a contagem) e cada um abre os formatos, na ordem do DBCode', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await click(g, 2, RC.name, { button: 'right' });
      const main = await entries(g, 0);
      assert.ok(main.includes('Copy as') && main.includes('Export'), main.join(' | '));
      await menuBox(g, 0).getByText('Copy as', { exact: true }).hover();
      assert.deepEqual(await entries(g, 1), ['Selected cells (1)', 'Selected rows (1)', 'All rows (40)']);
      await menuBox(g, 1).getByText('Selected rows (1)', { exact: true }).hover();
      assert.deepEqual(await entries(g, 2), FORMATS_COPY);
      assert.equal(await count(g, '.menu.sub'), 2);
      // passar para "Exportar" troca os submenus
      await menuBox(g, 0).getByText('Export', { exact: true }).hover();
      await g.page.waitForFunction("document.querySelectorAll('.menu.sub').length === 1");
      assert.deepEqual(await entries(g, 1), ['Selected cells (1)', 'Selected rows (1)', 'All rows (40)']);
      await menuBox(g, 1).getByText('All rows (40)', { exact: true }).hover();
      assert.deepEqual(await entries(g, 2), FORMATS_EXPORT);
    }));

  it('intervalo de células: "Células" manda só as colunas marcadas, "Linhas" manda as linhas inteiras; os dois na ordem da tela', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await click(g, 1, RC.name);
      await click(g, 3, RC.email, { modifiers: ['Shift'] });
      await click(g, 2, RC.name, { button: 'right' });
      await menuBox(g, 0).getByText('Copy as', { exact: true }).hover();
      assert.deepEqual(await entries(g, 1), ['Selected cells (6)', 'Selected rows (3)', 'All rows (40)']);
      await menuBox(g, 1).getByText('Selected cells (6)', { exact: true }).hover();
      await menuBox(g, 2).getByText('Markdown', { exact: true }).click();
      let m = await rowsMsg(g);
      assert.deepEqual({ action: m.action, format: m.format, scope: m.scope }, { action: 'copy', format: 'markdown', scope: 'cells' });
      assert.deepEqual(m.data.columns, [{ name: 'name', type: 'text' }, { name: 'email', type: 'text' }]);
      assert.deepEqual(m.data.rows, [['beto', 'beto_1@gmail.com'], ['claudio', 'claudio_2@gmail.com'], ['edson', 'edson_3@gmail.com']]);
      assert.equal(await count(g, '.menu.sub'), 0, 'escolher um formato fecha o menu todo');
      assert.equal((await g.state()).lastRows.rows, 3);

      // outra coluna na frente: o recorte segue a ordem da tela
      const a = await hbox(g, RC.email), b = await hbox(g, RC.name);
      await drag(g, { x: a.x + 30, y: a.y + 12 }, { x: b.x + 6, y: b.y + 14 }, 8);
      await click(g, 1, RC.email);
      await click(g, 3, RC.name, { modifiers: ['Shift'] });
      await click(g, 2, RC.name, { button: 'right' });
      await menuBox(g, 0).getByText('Copy as', { exact: true }).hover();
      await menuBox(g, 1).getByText('Selected rows (3)', { exact: true }).hover();
      await menuBox(g, 2).getByText('SQL INSERT', { exact: true }).click();
      m = await rowsMsg(g);
      assert.equal(m.scope, 'rows');
      assert.deepEqual(m.data.columns.map((c: S) => c.name), ['id', 'email', 'name', 'preco', 'extra']);
      assert.equal(m.data.rows.length, 3);
      assert.deepEqual(m.data.rows[0], [2, 'beto_1@gmail.com', 'beto', '7.85', { k: 1, tags: ['a', 'b'], nested: { ok: true } }]);
    }));

  it('linhas escolhidas pelo número (até salteadas) valem inteiras nos dois recortes', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await g.page.locator('.cell[data-rn="1"]').click();
      await held(g, ['Control'], () => g.page.locator('.cell[data-rn="4"]').click());
      await click(g, 4, RC.name, { button: 'right' });
      await menuBox(g, 0).getByText('Copy as', { exact: true }).hover();
      assert.deepEqual(await entries(g, 1), ['Selected cells (10)', 'Selected rows (2)', 'All rows (40)']);
      await menuBox(g, 1).getByText('Selected cells (10)', { exact: true }).hover();
      await menuBox(g, 2).getByText('CSV', { exact: true }).click();
      const m = await rowsMsg(g);
      assert.deepEqual(m.data.rows.map((r: S) => r[0]), [2, 5], 'só as linhas 2 e 5 (índices 1 e 4)');
      assert.equal(m.data.columns.length, 5);
    }));

  it('"Todas as linhas" leva a ordem da tela (resultado ordenado aqui) e todas as colunas', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await headerClick(g, RC.preco);
      await headerClick(g, RC.preco); // decrescente
      await click(g, 5, RC.id, { button: 'right' });
      await menuBox(g, 0).getByText('Copy as', { exact: true }).hover();
      await menuBox(g, 1).getByText('All rows (40)', { exact: true }).hover();
      await menuBox(g, 2).getByText('JSON', { exact: true }).click();
      const m = await rowsMsg(g);
      assert.equal(m.scope, 'all');
      assert.equal(m.data.rows.length, 40);
      assert.equal(m.data.rows[0][0], 40, 'o maior preço (última linha) vem primeiro');
      assert.equal(m.data.rows[39][0], 1);
    }));

  it('exportar: recorte parcial vai com os dados da tela; "Todas as linhas" só avisa o formato e a ordem (a extensão já tem o resultado)', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await click(g, 1, RC.id);
      await click(g, 2, RC.name, { modifiers: ['Shift'] });
      await click(g, 1, RC.id, { button: 'right' });
      await menuBox(g, 0).getByText('Export', { exact: true }).hover();
      await menuBox(g, 1).getByText('Selected rows (2)', { exact: true }).hover();
      await menuBox(g, 2).getByText('Excel', { exact: true }).click();
      const m = await rowsMsg(g);
      assert.deepEqual({ action: m.action, format: m.format, scope: m.scope, rows: m.data.rows.length }, { action: 'export', format: 'xlsx', scope: 'rows', rows: 2 });

      await click(g, 1, RC.id, { button: 'right' });
      await menuBox(g, 0).getByText('Export', { exact: true }).hover();
      await menuBox(g, 1).getByText('All rows (40)', { exact: true }).hover();
      await menuBox(g, 2).getByText('Parquet', { exact: true }).click();
      const ex = (await g.sent('export')).at(-1)!;
      assert.equal(ex.format, 'parquet');
      assert.deepEqual(ex.view.order, [0, 1, 2, 3, 4]);
      assert.equal((await g.sent('rows')).length, 1, 'exportar tudo não manda as linhas pela webview');
    }));

  it('aba de dados: leva o que está na tela, com a edição ainda não salva; linha nova (DEFAULT) vai como NULL; "tudo" pergunta página ou tabela', () =>
    withGrid(async (g) => {
      await ready(g, table(), 3);
      await g.state({ op: 'edit', r: 1, col: 'name', text: 'ZELDA' });
      await g.state({ op: 'addRow' });
      await click(g, 1, TC.name, { button: 'right' });
      await menuBox(g, 0).getByText('Copy as', { exact: true }).hover();
      const sub = await entries(g, 1);
      assert.deepEqual(sub, ['Selected cells (1)', 'Selected rows (1)', 'All rows on the page (13)']);
      await menuBox(g, 1).getByText('All rows on the page (13)', { exact: true }).hover();
      await menuBox(g, 2).getByText('SQL IN', { exact: true }).click();
      const m = await rowsMsg(g);
      assert.equal(m.data.rows.length, 13);
      assert.equal(m.data.rows[1][TC.name], 'ZELDA', 'a alteração pendente entra');
      assert.deepEqual(m.data.rows[12], [null, null, null, null, null, null, null], 'a linha nova ainda não tem valores');
      await click(g, 1, TC.name, { button: 'right' });
      await menuBox(g, 0).getByText('Export', { exact: true }).hover();
      assert.ok((await entries(g, 1)).includes('Current page or whole table…'));
    }));

  it('os submenus ficam dentro da janela: abrem para a esquerda no canto direito e rolam se a janela é baixa', () =>
    withGrid(
      async (g) => {
        await ready(g, result(40));
        // menu aberto bem à direita (janela estreita, colunas passam da borda): o submenu não cabe do lado direito e abre para a esquerda
        await g.page.mouse.click(540, 100, { button: 'right' });
        await menuBox(g, 0).getByText('Copy as', { exact: true }).hover();
        const p = (await menuBox(g, 0).boundingBox())!, s = (await menuBox(g, 1).boundingBox())!;
        assert.ok(s.x + s.width <= 560 && s.x >= 0, `submenu em ${s.x}..${s.x + s.width}`);
        assert.ok(s.x + s.width <= p.x + 4, 'abriu à esquerda do menu principal');
        await menuBox(g, 1).getByText('Selected rows (1)', { exact: true }).hover();
        const f = (await menuBox(g, 2).boundingBox())!;
        assert.ok(f.y >= 0 && f.y + f.height <= 300, `lista de formatos em ${f.y}..${f.y + f.height} (janela de 300)`);
        // 12 formatos não cabem em 300 px: a caixa rola e o último item continua alcançável
        const last = menuBox(g, 2).getByText('SQL IN', { exact: true });
        await last.scrollIntoViewIfNeeded();
        await last.click();
        assert.equal((await rowsMsg(g)).format, 'sqlIn');
      },
      { width: 560, height: 300 },
    ));

  it('Esc, clique fora e rolar fecham o menu inteiro, submenus incluídos', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      for (const how of ['escape', 'outside', 'scroll'] as const) {
        await click(g, 2, RC.name, { button: 'right' });
        await menuBox(g, 0).getByText('Copy as', { exact: true }).hover();
        await menuBox(g, 1).getByText('Selected rows (1)', { exact: true }).hover();
        assert.equal(await count(g, '.menu.sub'), 2);
        if (how === 'escape') { await g.page.locator('#scroll').focus(); await g.page.keyboard.press('Escape'); }
        else if (how === 'outside') await g.page.mouse.click(600, 20); // na barra de ferramentas
        else { await g.page.mouse.move(24, 500); await g.page.mouse.wheel(0, 200); } // a roda sobre o próprio menu não rola a grade
        await g.page.waitForFunction("document.querySelectorAll('.menu:not([hidden])').length === 0");
        assert.equal(await count(g, '.menu.sub'), 0, how);
      }
    }));
});

describe('linhas zebradas', { skip }, () => {
  const bg = (g: Grid, r: number, c = 1) => g.page.evaluate(`getComputedStyle(document.querySelector('.cell[data-r="${r}"][data-c="${c}"]')).backgroundColor`) as Promise<string>;
  const clear = 'rgba(0, 0, 0, 0)';

  it('sempre ligadas, sem botão nem opção: só as linhas ímpares ganham fundo', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await g.page.mouse.move(600, 20);
      assert.deepEqual(await Promise.all([0, 1, 2, 3].map((r) => bg(g, r).then((c) => c !== clear))), [false, true, false, true]);
      assert.equal(await g.page.getByRole('button', { name: 'Striped' }).count(), 0);
      await ready(g, table(12)); // na aba de dados também
      await g.page.mouse.move(600, 20);
      assert.deepEqual(await Promise.all([0, 1].map((r) => bg(g, r).then((c) => c !== clear))), [false, true]);
    }));

  it('a alternância segue o número da linha, não a posição no DOM (rolando), e a seleção/busca/alteração ficam por cima', () =>
    withGrid(async (g) => {
      await ready(g, table(120), 3);
      await g.page.evaluate("document.getElementById('scroll').scrollTop = 24 * 53 + 7");
      await g.page.waitForSelector('.cell[data-r="60"]');
      const bad = await g.page.evaluate(`[...document.querySelectorAll('.row')].filter((r) => r.classList.contains('alt') !== (Number(r.querySelector('.rn').dataset.rn) % 2 === 1)).length`);
      assert.equal(bad, 0, 'toda linha ímpar (pelo número) tem a marca, e só ela');
      await g.page.evaluate("document.getElementById('scroll').scrollTop = 0");
      await g.page.waitForSelector('.cell[data-r="1"]');
      await g.page.mouse.move(600, 20);
      const plainOdd = await bg(g, 1, TC.email);
      // alteração pendente numa linha ímpar e numa par: mesmo fundo (a marca de alterada não é escondida pelo zebrado)
      await g.state({ op: 'edit', r: 1, col: 'email', text: 'a@b.c' });
      await g.state({ op: 'edit', r: 2, col: 'email', text: 'd@e.f' });
      await g.page.mouse.move(600, 20);
      assert.equal(await bg(g, 1, TC.email), await bg(g, 2, TC.email));
      assert.notEqual(await bg(g, 1, TC.email), plainOdd);
      // a célula selecionada numa linha ímpar tem a cor da seleção, igual à de uma linha par
      await click(g, 3, TC.name);
      const selOdd = await bg(g, 3, TC.name);
      await click(g, 4, TC.name);
      assert.equal(await bg(g, 4, TC.name), selOdd);
      // achado da busca numa linha ímpar
      await g.state({ op: 'find', q: 'claudio_jairo' });
      await g.page.mouse.move(600, 20);
      const hit = await g.page.evaluate(`getComputedStyle(document.querySelector('.cell.hit, .cell.hitcur')).backgroundColor`);
      assert.notEqual(hit, clear);
    }));
});

// ---- sinal de cópia: as células copiadas acendem e apagam ----------------------------------------------------------------------

describe('sinal de que a cópia foi feita', { skip }, () => {
  /** As camadas acesas, como [primeira linha, linhas, primeira coluna, colunas] (o que elas cobrem na tela). */
  const lit = (g: Grid) => g.page.evaluate(`[...document.querySelectorAll('#sizer > .flash')].map((f) => {
    const b = f.getBoundingClientRect(), mid = (x) => x.left + x.width / 2, on = [...document.querySelectorAll('.cell[data-r]')].filter((c) => { const r = c.getBoundingClientRect(); return mid(r) > b.left && mid(r) < b.right && r.top + 12 > b.top && r.top + 12 < b.bottom; });
    const rs = [...new Set(on.map((c) => Number(c.dataset.r)))], cs = [...new Set(on.map((c) => c.dataset.c))];
    return [Math.min(...rs), rs.length, Number(cs[0]), cs.length];
  })`) as Promise<number[][]>;
  const copied = (g: Grid) => g.send({ type: 'copied' }); // a extensão avisa depois de gravar na área de transferência

  it('Ctrl+C numa célula, num intervalo e nas linhas escolhidas pelo número: acende o que foi copiado, só depois de copiado, e apaga', () =>
    withGrid(async (g) => {
      await ready(g, result(40));
      await click(g, 2, RC.email);
      await g.page.keyboard.press('Control+c');
      assert.equal(await lastCopy(g), 'claudio_2@gmail.com');
      assert.deepEqual(await lit(g), [], 'ainda não: a extensão não confirmou');
      await copied(g);
      await g.page.waitForSelector('.flash', { state: 'attached' });
      assert.deepEqual(await lit(g), [[2, 1, RC.email, 1]]);
      const peak = Number(await g.page.evaluate(`(() => { const a = document.querySelector('.flash').getAnimations()[0]; a.pause(); a.currentTime = 250; const o = getComputedStyle(document.querySelector('.flash')).opacity; a.play(); return o; })()`));
      assert.ok(peak > 0.4, `cor de destaque no meio da transição (${peak})`);
      await g.page.waitForSelector('.flash', { state: 'detached', timeout: 3000 });
      // intervalo
      await click(g, 4, RC.preco, { modifiers: ['Shift'] });
      await g.page.keyboard.press('Control+c');
      await copied(g);
      await g.page.waitForSelector('.flash', { state: 'attached' });
      assert.deepEqual(await lit(g), [[2, 3, RC.email, 2]]);
      // linhas pelo número (Ctrl soma): vão inteiras, e cada bloco de linhas seguidas acende
      await g.page.locator('.cell.rn[data-rn="1"]').click();
      await g.page.locator('.cell.rn[data-rn="2"]').click({ modifiers: ['Control'] });
      await g.page.locator('.cell.rn[data-rn="5"]').click({ modifiers: ['Control'] });
      await g.page.keyboard.press('Control+c');
      assert.deepEqual((await lastCopy(g)).split('\n').map((l) => l.split('\t').slice(0, 3)), [['2', 'beto', 'beto_1@gmail.com'], ['3', 'claudio', 'claudio_2@gmail.com'], ['6', 'beto', 'beto_5@gmail.com']]);
      await copied(g);
      await g.page.waitForFunction('document.querySelectorAll("#sizer > .flash").length === 2');
      assert.deepEqual(await lit(g), [[1, 2, 0, 5], [5, 1, 0, 5]]);
      // copiar algo que não é da tabela não acende nada, nem reaproveita o recorte anterior
      await g.page.waitForSelector('.flash', { state: 'detached', timeout: 3000 });
      await copied(g);
      await g.page.waitForTimeout(80);
      assert.equal(await count(g, '.flash'), 0);
    }));

  it('"Copiar tudo", "Copiar como" e "Copiar valor" do painel também; com muitas linhas só a parte à vista, sem cobrir os números', () =>
    withGrid(async (g) => {
      await ready(g, result(5000));
      await g.page.evaluate("document.getElementById('scroll').scrollTop = 24 * 1000");
      await g.page.waitForSelector('.cell[data-r="1005"]');
      await g.page.getByRole('button', { name: 'Copy all' }).click();
      await copied(g);
      await g.page.waitForSelector('.flash', { state: 'attached' });
      const all = await lit(g);
      assert.ok(all.length === 1 && all[0]![0]! >= 999 && all[0]![1]! < 40, JSON.stringify(all));
      const edge = (await g.page.evaluate(`document.querySelector('.flash').getBoundingClientRect().left - document.querySelector('.cell.rn').getBoundingClientRect().right`)) as number;
      assert.ok(Math.abs(edge) < 1, `começa depois da coluna dos números (${edge})`);
      await g.page.evaluate("document.getElementById('scroll').scrollTop = 0");
      await g.page.waitForSelector('.cell[data-r="1"]');
      await g.state({ op: 'select', r: 1, col: 'name' });
      await g.state({ op: 'rows', action: 'copy', format: 'json', scope: 'rows' });
      await copied(g);
      await g.page.waitForFunction('document.querySelectorAll("#sizer > .flash").length === 1');
      assert.deepEqual(await lit(g), [[1, 1, 0, 5]]);
      await g.page.getByRole('button', { name: 'Value', exact: true }).click();
      await g.page.locator('#sidecopy').click();
      await copied(g);
      await g.page.waitForSelector('.sf.cur > .flash', { state: 'attached' });
      assert.deepEqual(await lit(g), [[1, 1, RC.name, 1]], 'a célula, na tabela e no painel');
      assert.equal((await g.state()).side.row[1][1], 'beto');
    }));
});

// ---- limite de linhas: botão, contador "200+" e menu ---------------------------------------------------------------------------

describe('limite de linhas', { skip }, () => {
  const cut = (n = 200, limit: S = { rows: 200, all: false }) => ({ ...result(n, { truncated: true }), limit });
  const lim = async (g: Grid) => (await g.state()).limit as S;
  const limits = (g: Grid) => g.sent('limit');
  const openMenu = async (g: Grid) => { await g.page.locator('#limit').click(); await g.page.waitForSelector('#menu:not([hidden])'); };

  it('resultado cortado: o contador vira "200+ linhas", chama atenção e o botão mostra o limite', () =>
    withGrid(async (g) => {
      await ready(g, cut());
      let l = await lim(g);
      assert.equal(l.stats, '200+ rows · 3 ms');
      assert.equal(l.more, true);
      assert.equal(l.label, 'Limit: 200 ▾');
      assert.match((await g.state()).note, /limited to 200 rows.*more in the database.*"Limit" button/);
      assert.equal(await g.page.locator('#stats.more').count(), 1);
      // resultado inteiro: contador comum, sem destaque, e clicar nele não faz nada
      await ready(g, { ...result(40), limit: { rows: 200, all: false } });
      l = await lim(g);
      assert.equal(l.stats, '40 rows · 3 ms');
      assert.equal(l.more, false);
      await g.page.locator('#stats').click();
      assert.equal(await count(g, '.menu:not([hidden])'), 0);
      // 1 linha, no singular
      await ready(g, { ...result(1), limit: { rows: 200, all: false } }, 0);
      assert.equal((await lim(g)).stats, '1 row · 3 ms');
    }));

  it('o menu: predefinidos, o valor atual marcado, "Outro valor…" e "Todas as linhas" com o teto', () =>
    withGrid(async (g) => {
      await ready(g, cut());
      await openMenu(g);
      assert.deepEqual((await g.state()).menu, ['100', '200 (on)', '500', '1,000', '5,000', '10,000', '50,000', 'Other value…', 'All rows (up to 100,000,000)']); // teto padrão = o máximo do "outro valor…"
      // o ✓ aparece de verdade (CSS), só no item atual
      const marks = await g.page.evaluate(`[...document.querySelectorAll('#menu .item')].map((i) => getComputedStyle(i, '::before').content)`);
      assert.deepEqual((marks as string[]).map((c) => c !== 'none' && c !== 'normal'), [false, true, false, false, false, false, false, false, false]);
      await g.page.keyboard.press('Escape');
    }));

  it('clicar no contador "200+" abre o mesmo menu; escolher manda o pedido à extensão', () =>
    withGrid(async (g) => {
      await ready(g, cut());
      await g.page.locator('#stats').click();
      await g.page.waitForSelector('#menu:not([hidden])');
      await g.page.locator('#menu .item', { hasText: /^500$/ }).click();
      assert.deepEqual((await limits(g)).at(-1), { type: 'limit', value: 500, dirty: false });
      assert.equal(await count(g, '.menu:not([hidden])'), 0, 'escolher fecha o menu');
      await openMenu(g);
      await g.page.getByText('Other value…', { exact: true }).click();
      assert.equal((await limits(g)).at(-1)!.value, 'ask');
      await openMenu(g);
      await g.page.getByText(/^All rows/).click();
      assert.equal((await limits(g)).at(-1)!.value, 'all');
      assert.equal((await limits(g)).length, 3);
    }));

  it('limite digitado (300) entra na lista, ordenado e marcado; "todas" marca o último item e o botão diz "todas"', () =>
    withGrid(async (g) => {
      await ready(g, cut(300, { rows: 300, all: false }));
      assert.equal((await lim(g)).label, 'Limit: 300 ▾');
      await openMenu(g);
      assert.deepEqual((await g.state()).menu.slice(0, 5), ['100', '200', '300 (on)', '500', '1,000']);
      await g.page.keyboard.press('Escape');
      await ready(g, cut(1000, { rows: 1000, all: true }));
      const l = await lim(g);
      assert.equal(l.label, 'Limit: all ▾');
      assert.match((await g.state()).note, /the "all rows" ceiling.*allRowsLimit/);
      await openMenu(g);
      const menu = (await g.state()).menu as string[];
      assert.ok(menu.at(-1)!.endsWith('(on)') && menu.at(-1)!.startsWith('All rows'), menu.join(' | '));
      assert.ok(!menu.some((m, i) => i < menu.length - 1 && m.endsWith('(on)')), 'nenhum número marcado quando é "todas"');
    }));

  it('sem o limite no resultado vale o da configuração (que a extensão manda); com ele, o do resultado manda', () =>
    withGrid(async (g) => {
      await g.send({ type: 'prefs', maxRows: { rows: 1000, all: false }, previewRows: { rows: 50, all: false }, allRowsLimit: 250000 });
      await ready(g, result(40));
      assert.equal((await lim(g)).label, 'Limit: 1,000 ▾');
      await openMenu(g);
      const menu = (await g.state()).menu as string[];
      assert.ok(menu.includes('1,000 (on)') && menu.at(-1) === 'All rows (up to 250,000)', menu.join(' | '));
      await g.page.keyboard.press('Escape');
      // um resultado lido com 200 continua dizendo 200, mesmo que a configuração mude depois
      await ready(g, { ...result(40), limit: { rows: 200, all: false } });
      await g.send({ type: 'prefs', maxRows: { rows: 5000, all: false }, previewRows: { rows: 50, all: false }, allRowsLimit: 250000 });
      assert.equal((await lim(g)).label, 'Limit: 200 ▾');
    }));

  it('só aparece quando há dados (comando sem linhas, erro e "executando" não têm o botão)', () =>
    withGrid(async (g) => {
      await g.send({ type: 'result', title: 'INSERT', result: { columns: [], rows: [], rowCount: 0, truncated: false, durationMs: 4, message: '1 row affected.' } });
      await g.page.waitForSelector('#note:not(:empty)');
      assert.equal((await lim(g)).hidden, true);
      await ready(g, cut());
      assert.equal((await lim(g)).hidden, false);
      await g.send({ type: 'error', title: 'x', message: 'failed' });
      assert.equal((await lim(g)).hidden, true);
    }));

  it('aba de dados: o botão é "Por página", usa o tamanho da página, e avisa se há alterações pendentes', () =>
    withGrid(async (g) => {
      await ready(g, table(12, { pageSize: 500, pageAll: false }), 3);
      assert.equal((await lim(g)).label, 'Per page: 500 ▾');
      await openMenu(g);
      assert.deepEqual((await g.state()).menu.slice(0, 4), ['100', '200', '500 (on)', '1,000']);
      await g.page.locator('#menu .item', { hasText: /^1,000$/ }).click();
      assert.deepEqual((await limits(g)).at(-1), { type: 'limit', value: 1000, dirty: false });
      // com uma alteração pendente a extensão precisa saber (ela pergunta antes de descartar)
      await g.state({ op: 'edit', r: 1, col: 'name', text: 'ZELDA' });
      await openMenu(g);
      await g.page.locator('#menu .item', { hasText: /^100$/ }).click();
      assert.deepEqual((await limits(g)).at(-1), { type: 'limit', value: 100, dirty: true });
      // todas as linhas numa página só
      await ready(g, table(12, { pageSize: 1000000, pageAll: true }), 3);
      assert.equal((await lim(g)).label, 'Per page: all ▾');
    }));

  it('o menu abre colado ao botão, dentro da janela', () =>
    withGrid(
      async (g) => {
        await ready(g, cut());
        await openMenu(g);
        const b = (await g.page.locator('#limit').boundingBox())!;
        const m = (await g.page.locator('#menu').boundingBox())!;
        assert.ok(Math.abs(m.x - b.x) <= 2 && m.y >= b.y + b.height - 1 && m.y <= b.y + b.height + 6, `menu em ${m.x},${m.y}; botão em ${b.x},${b.y + b.height}`);
        assert.ok(m.y + m.height <= 280, 'cabe na janela baixa (ou rola)');
      },
      { width: 900, height: 280 },
    ));
});

describe('dados de MongoDB e Redis na mesma grade: filtro, inserir e excluir', { skip }, () => {
  const placeholder = (g: Grid) => g.page.evaluate("document.getElementById('filter').placeholder") as Promise<string>;
  const hidden = (g: Grid, id: string) => g.page.evaluate(`document.getElementById('${id}').hidden`) as Promise<boolean>;

  it('a dica do filtro vem da extensão (cada banco tem a sua sintaxe) e volta ao padrão numa tabela SQL', () =>
    withGrid(async (g) => {
      await ready(g, table(12));
      assert.match(await placeholder(g), /WHERE condition/);
      await ready(g, table(12, { placeholder: 'MongoDB filter: { field: value } — Enter applies' }));
      assert.equal(await placeholder(g), 'MongoDB filter: { field: value } — Enter applies');
      await ready(g, table(12));
      assert.match(await placeholder(g), /WHERE condition/, 'a aba seguinte não herda a dica');
    }));

  it('chave string do Redis: sem "+ Linha" nem "Excluir" (uma linha só), e o menu não oferece inserir/excluir; editar a célula segue valendo', () =>
    withGrid(async (g) => {
      await ready(g, table(12, { canInsert: false, canDelete: false }));
      assert.equal(await hidden(g, 'add'), true);
      assert.equal(await hidden(g, 'del'), true);
      assert.equal(await hidden(g, 'save'), false);
      const s = await g.state({ op: 'menu', r: 1, col: 'name' });
      assert.ok(s.menu.includes('Edit cell'), JSON.stringify(s.menu));
      assert.ok(!s.menu.some((m: string) => /Insert row|Delete row/.test(m)), JSON.stringify(s.menu));
      await g.state({ op: 'closeMenu' });
      await g.state({ op: 'addRow' });
      assert.equal((await g.state()).inserts, 0, 'mesmo por atalho/gancho, a linha não é inserida');
      await g.state({ op: 'edit', r: 1, col: 'name', text: 'novo' });
      assert.equal((await g.state()).save, 'Save (1)');
      await ready(g, table(12));
      assert.equal(await hidden(g, 'add'), false, 'numa tabela SQL os botões voltam');
      assert.equal(await hidden(g, 'del'), false);
    }));
});
