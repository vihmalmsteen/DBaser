// Aba de dados de tabela dentro do VS Code real: abre pelo comando, ordena, filtra, pagina, edita, insere, exclui, salva
// (e desfaz quando o banco recusa) e navega por chave estrangeira nos dois sentidos. A webview responde aos ganchos de
// teste (DBASER_TEST_HOOKS=1) com um retrato do que está na tela.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import type { DbaserApi } from '../../src/extension/extension';
import type { TableTab } from '../../src/extension/tableView';
import type { TreeElement } from '../../src/extension/tree';

type S = Record<string, any>;

export interface TabSpec {
  title: string;
  connectionId: string;
  path(t: string): string[];
  seed: string[];
  cleanup: string[];
}

const step = (msg: string) => console.log(`  ✔ ${msg}`);

export async function tableTabTests(api: DbaserApi, spec: TabSpec): Promise<void> {
  const { connectionId } = spec;
  const sql = (q: string) => api.runSql(connectionId, q);
  const count = async (t: string, where = '1=1') => {
    const dialect = (await api.manager.driver(connectionId)).dialect!;
    return Number((await sql(`SELECT count(*) AS n FROM ${dialect.table(spec.path(t))} WHERE ${where}`))!.rows[0]![0]);
  };
  const cfg = vscode.workspace.getConfiguration('dbaser');
  const win = vscode.window as unknown as Record<string, unknown>;
  const originalWarn = win.showWarningMessage;
  const originalDialogs = { pick: win.showQuickPick, save: win.showSaveDialog, info: win.showInformationMessage, input: win.showInputBox };
  const answer = (value: string | undefined) => {
    win.showWarningMessage = async () => value;
  };

  try {
    for (const q of spec.seed) assert.ok(await sql(q), `falhou ao preparar: ${q}`);
    const el = (t: string): TreeElement => ({ type: 'node', connectionId, node: { ref: { kind: 'table', path: spec.path(t) }, label: t, hasChildren: true } });
    const open = async (t: string): Promise<{ tab: TableTab; s: S }> => {
      await vscode.commands.executeCommand('dbaser.openTable', el(t));
      const tab = api.tableTabs.list().at(-1)!;
      return { tab, s: await tab.settled() };
    };

    // --- abrir, ler ---
    const { tab, s: first } = await open('filho');
    assert.equal(first.mode, 'table');
    assert.equal(first.rows, 5);
    assert.deepEqual(first.columns, ['id', 'pai_id', 'texto', 'valor']);
    assert.match(first.headers[0], /^PK.*id/);
    assert.equal(first.shown[0][2], 'a');
    assert.equal(tab.lastMessage!.table.editable, true);
    assert.deepEqual(tab.lastMessage!.table.primaryKey, ['id']);
    assert.equal(api.tableTabs.list().length, 1);
    await vscode.commands.executeCommand('dbaser.openTable', el('filho'));
    assert.equal(api.tableTabs.list().length, 1, 'abrir a mesma tabela traz a aba existente em vez de duplicar');
    step(`${spec.title}: abre a tabela numa aba (5 linhas, PK marcada, comando reaproveita a aba)`);

    // --- ordenar no servidor ---
    let s = await tab.test({ op: 'sort', col: 'texto' }, 'reply');
    assert.deepEqual(s.sort, [{ column: 'texto', desc: false }]);
    assert.match(s.headers[2], /texto ▲/);
    s = await tab.test({ op: 'sort', col: 'texto' }, 'reply');
    assert.deepEqual(s.sort, [{ column: 'texto', desc: true }]);
    assert.equal(s.shown[0][2], 'e');
    s = await tab.test({ op: 'sort', col: 'valor', shift: true }, 'reply');
    assert.deepEqual(s.sort.map((k: any) => k.column), ['texto', 'valor'], 'Shift soma uma segunda coluna');
    assert.match(s.headers[2], /texto ▼1/);
    s = await tab.test({ op: 'sort', col: 'texto' }, 'reply'); // sem Shift, numa coluna que já está em desc: limpa a ordem
    assert.deepEqual(s.sort, [], 'sem Shift, o terceiro passo do ciclo limpa a ordem');
    s = await tab.test({ op: 'sort', col: 'texto' }, 'reply');
    assert.deepEqual(s.sort, [{ column: 'texto', desc: false }], 'e recomeça em asc');
    s = await tab.test({ op: 'sort', col: 'texto' }, 'reply');
    s = await tab.test({ op: 'sort', col: 'texto' }, 'reply');
    assert.deepEqual(s.sort, []);
    step(`${spec.title}: ordenação no servidor (asc/desc/várias colunas/limpar)`);

    // --- filtrar ---
    s = await tab.test({ op: 'filter', text: 'valor > 20' }, 'reply');
    assert.equal(s.rows, 3);
    s = await tab.test({ op: 'filter', text: 'coluna_que_nao_existe = 1' }, 'reply');
    assert.equal(s.noteClass, 'error');
    assert.equal(s.rows, 3, 'o erro do filtro não apaga a grade que estava na tela');
    s = await tab.test({ op: 'filter', text: '' }, 'reply');
    assert.equal(s.rows, 5);
    step(`${spec.title}: filtro no servidor (e erro do banco aparece sem derrubar a grade)`);

    // --- paginar ---
    await cfg.update('previewRows', 2, vscode.ConfigurationTarget.Global);
    s = await tab.test({ op: 'filter', text: '' }, 'reply');
    assert.equal(s.rows, 2);
    assert.equal(tab.lastMessage!.table.hasNext, true);
    s = await tab.test({ op: 'page', delta: 1 }, 'reply');
    assert.equal(s.page, 1);
    s = await tab.test({ op: 'page', delta: 1 }, 'reply');
    assert.equal(s.rows, 1);
    assert.equal(tab.lastMessage!.table.hasNext, false);
    await cfg.update('previewRows', undefined, vscode.ConfigurationTarget.Global);
    s = await tab.test({ op: 'filter', text: '' }, 'reply');
    assert.equal(s.page, 0, 'mudar o filtro volta à primeira página');
    step(`${spec.title}: paginação (2 por página: 2 + 2 + 1)`);

    // --- redimensionar colunas ---
    const W = (st: S): Record<string, number> => Object.fromEntries(st.widths as [string, number][]);
    s = await tab.test({ op: 'widths' });
    const auto = W(s);
    const autoTotal = s.totalW as number;
    assert.deepEqual(s.custom, [], 'sem arrastar nada, as larguras são as automáticas');
    s = await tab.test({ op: 'resize', col: 'texto', dx: 120 });
    assert.equal(W(s).texto, auto.texto! + 120, 'arrastar a borda soma o deslocamento do mouse');
    assert.equal(W(s).id, auto.id, 'as outras colunas não mexem');
    assert.equal(s.totalW, autoTotal + 120);
    const seq = tab.seq;
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(tab.seq, seq, 'soltar a alça não dispara um clique de ordenação (nenhuma página foi recarregada)');
    assert.deepEqual(s.sort, []);
    s = await tab.test({ op: 'resize', col: 'valor', dx: -5000 });
    assert.equal(W(s).valor, 48, 'não passa do mínimo');
    s = await tab.test({ op: 'resize', col: 'valor', dx: 99999 });
    assert.equal(W(s).valor, 2400, 'nem do máximo');
    // as larguras escolhidas sobrevivem a ordenar, filtrar e recarregar a página (mesmas colunas)
    s = await tab.test({ op: 'resize', col: 'valor', dx: 0 });
    const dragged = W(s);
    s = await tab.test({ op: 'sort', col: 'texto' }, 'reply');
    assert.deepEqual(W(s), dragged, 'ordenar não desfaz as larguras');
    s = await tab.test({ op: 'filter', text: 'valor > 10' }, 'reply');
    assert.deepEqual(W(s), dragged, 'filtrar também não');
    s = await tab.test({ op: 'sort', col: 'texto' }, 'reply');
    s = await tab.test({ op: 'sort', col: 'texto' }, 'reply');
    s = await tab.test({ op: 'filter', text: '' }, 'reply');
    assert.deepEqual(W(s), dragged);
    // duplo clique ajusta ao conteúdo; menu do cabeçalho
    s = await tab.test({ op: 'fitDbl', col: 'valor' });
    assert.ok(W(s).valor! > 48 && W(s).valor! < 150, `ajuste de uma coluna de números curtos: ${W(s).valor}`);
    assert.equal(W(s).texto, dragged.texto, 'ajustar uma coluna não mexe nas outras');
    s = await tab.test({ op: 'headerMenu', col: 'texto' });
    assert.deepEqual(s.menu, [
      'Sort ascending', 'Sort descending', 'Remove sorting from this column (off)',
      'Filter this column…', 'Clear the filter of this column (off)',
      'Fit this column to content', 'Fit all columns to content', 'Restore automatic widths', 'Restore column order (off)',
      'Copy column name',
    ]);
    s = await tab.test({ op: 'menuClick', text: 'Fit all columns to content' });
    assert.ok(W(s).texto! < dragged.texto!, 'a coluna que estava larga (arrastada) encolhe até o conteúdo');
    s = await tab.test({ op: 'headerMenu', col: 'texto' });
    s = await tab.test({ op: 'menuClick', text: 'Restore automatic widths' });
    assert.deepEqual(W(s), auto, 'restaurar volta às larguras automáticas');
    assert.deepEqual(s.custom, []);
    s = await tab.test({ op: 'headerMenu', col: 'texto' });
    assert.ok(s.menu.includes('Restore automatic widths (off)'), 'sem larguras escolhidas, restaurar fica desabilitado');
    await tab.test({ op: 'closeMenu' });
    step(`${spec.title}: redimensionar colunas (arrastar, limites 48–2400, sem ordenar ao soltar, sobrevive a ordenar/filtrar, ajustar, restaurar)`);

    // --- editar ---
    s = await tab.test({ op: 'edit', r: 0, col: 'texto', text: "ed'itado" });
    assert.deepEqual(s.edits, [[0, [['texto', "ed'itado"]]]]);
    assert.equal(s.save, 'Save (1)');
    s = await tab.test({ op: 'edit', r: 0, col: 'pai_id', text: 'abc' });
    assert.match(s.lastError, /whole number/);
    assert.equal(s.edits.length, 1, 'valor inválido não entra nas alterações');
    s = await tab.test({ op: 'edit', r: 0, col: 'texto', text: 'a' }); // voltou ao original: some das pendências
    assert.equal(s.edits.length, 0);
    assert.equal(s.saveDisabled, true);
    await tab.test({ op: 'edit', r: 0, col: 'texto', text: "ed'itado" });
    await tab.test({ op: 'setNull', r: 0, col: 'valor' });
    s = await tab.test({ op: 'save' }, 'reply');
    assert.match(s.note, /saved/);
    assert.equal(s.edits.length, 0);
    assert.equal(s.shown[0][2], "ed'itado");
    assert.equal(s.shown[0][3], 'NULL');
    assert.equal(await count('filho', `texto = 'ed''itado' AND valor IS NULL`), 1);
    step(`${spec.title}: editar células (validação, desfazer ao voltar ao original, NULL) e salvar`);

    // --- inserir / excluir ---
    s = await tab.test({ op: 'addRow' });
    assert.equal(s.inserts, 1);
    const newRow = s.rows; // a linha nova fica depois das carregadas
    s = await tab.test({ op: 'edit', r: newRow, col: 'pai_id', text: '2' });
    s = await tab.test({ op: 'edit', r: newRow, col: 'texto', text: 'inserida' });
    s = await tab.test({ op: 'save' }, 'reply');
    assert.equal(s.rows, 6);
    assert.equal(await count('filho', `texto = 'inserida' AND pai_id = 2`), 1);
    s = await tab.test({ op: 'delete', r: 5 });
    assert.deepEqual(s.deletes, [5]);
    s = await tab.test({ op: 'save' }, 'reply');
    assert.equal(s.rows, 5);
    assert.equal(await count('filho', `texto = 'inserida'`), 0);
    s = await tab.test({ op: 'addRow' });
    s = await tab.test({ op: 'delete', r: 5 }); // excluir linha ainda não salva só a remove
    assert.equal(s.inserts, 0);
    step(`${spec.title}: inserir e excluir linhas (inclusive remover uma linha nova antes de salvar)`);

    // --- o banco recusa: nada é gravado e o que foi digitado continua na tela ---
    await tab.test({ op: 'edit', r: 1, col: 'pai_id', text: '999' }); // pai inexistente (viola a FK)
    s = await tab.test({ op: 'save' }, 'reply');
    assert.equal(s.noteClass, 'error');
    assert.equal(s.save, 'Save (1)', 'a alteração segue pendente para o usuário corrigir');
    assert.equal(await count('filho', 'pai_id = 999'), 0);
    s = await tab.test({ op: 'discard' });
    assert.equal(s.edits.length, 0);
    step(`${spec.title}: violação de FK desfaz tudo e mantém as alterações pendentes na tela`);

    // --- não perder alterações sem querer ---
    await tab.test({ op: 'edit', r: 1, col: 'texto', text: 'pendente' });
    answer(undefined);
    s = await tab.test({ op: 'sort', col: 'id' }, 'reply');
    assert.equal(s.edits.length, 1, 'recusou descartar: a edição continua');
    assert.match(s.note, /kept/);
    answer('Discard');
    s = await tab.test({ op: 'sort', col: 'id' }, 'reply');
    assert.equal(s.edits.length, 0, 'aceitou descartar: tela recarregada');
    step(`${spec.title}: recarregar com alterações pendentes pergunta antes de descartar`);

    // --- menu de contexto e navegação por chave estrangeira (ida) ---
    s = await tab.test({ op: 'menu', r: 0, col: 'pai_id' });
    assert.ok(s.menu.some((m: string) => /^Go to the referenced record: .*pai/.test(m)), JSON.stringify(s.menu));
    assert.ok(s.menu.includes('Edit cell'));
    await tab.test({ op: 'closeMenu' });
    const before = api.tableTabs.list().length;
    await tab.test({ op: 'goto', r: 0, index: 0 }); // primeira linha do filho → seu pai
    const paiTab = (await waitForTab(api, before + 1)).tab;
    const ps = await paiTab.settled();
    assert.equal(ps.rows, 1, 'só o registro referenciado');
    assert.match(ps.filter, /id/);
    assert.equal(ps.shown[0][1], 'Ana', JSON.stringify(ps.shown));
    step(`${spec.title}: FK → abre a tabela referenciada já filtrada no registro`);

    // --- ... e de volta (quem referencia) ---
    const before2 = api.tableTabs.list().length;
    await paiTab.test({ op: 'incoming', r: 0, index: 0 });
    const filhosTab = (await waitForTab(api, before2 + 1)).tab;
    const fs = await filhosTab.settled();
    assert.equal(fs.rows, 2, 'os dois filhos da Ana (ids 1 e 2)');
    assert.deepEqual(fs.shown.map((r: string[]) => r[1]), ['1', '1']);
    step(`${spec.title}: "registros que referenciam" abre a tabela filha filtrada`);

    // --- espiar o registro referenciado: um painel na própria grade lê a linha do outro lado da chave estrangeira (sem abrir aba) ---
    {
      const { tab: lt, s: ls } = await open('p_linha');
      assert.equal(ls.mode, 'table');
      assert.deepEqual(ls.fkIcons.map((i: any[]) => [i[0], i[1]]), [[0, 'item_id'], [1, 'item_id']], 'um ícone por célula de chave estrangeira com valor');
      assert.match(ls.fkIcons[0][2], /^Relationship: select \* from (\w+\.)?p_item where id = 1\nClick to peek at the record$/);
      const peekReady = async (t: TableTab, n: number): Promise<S> => {
        for (let i = 0; i < 100; i++) {
          const st = await t.test({ op: 'noop' });
          if (st.peeks.length === n && st.peeks.every((p: S) => p.status !== 'loading')) return st;
          await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error('o painel do registro referenciado não chegou');
      };
      const tabsBefore = api.tableTabs.list().length;
      await lt.test({ op: 'peek', r: 0, col: 'item_id' }, 'reply');
      let ps = await peekReady(lt, 1);
      const first = ps.peeks[0];
      assert.match(first.title, /^(\w+\.)?p_item$/);
      assert.match(first.filter, /^id = 1$/);
      assert.deepEqual(first.columns, ['id', 'cat_id', 'nome']);
      assert.deepEqual(first.rows, [['1', '1', 'Caneta']]);
      assert.equal(first.icons.length, 1, 'cat_id aponta para p_cat: o registro também tem o ícone');
      assert.equal(api.tableTabs.list().length, tabsBefore, 'espiar não abre aba');
      step(`${spec.title}: espiar registro lê a linha referenciada e a mostra num painel da grade (sem abrir outra aba)`);

      // dentro do painel: a chave estrangeira do registro abre outro (p_linha → p_item → p_cat)
      await lt.test({ op: 'peekIn', id: first.id, row: 0, cell: 1 }, 'reply');
      ps = await peekReady(lt, 2);
      const second = ps.peeks[1];
      assert.deepEqual([second.from, second.depth], [first.id, 1]);
      assert.match(second.title, /^(\w+\.)?p_cat$/);
      assert.deepEqual(second.rows, [['1', 'Papelaria']]);
      assert.equal(second.icons.length, 0);
      step(`${spec.title}: espiar dentro do painel segue a cadeia de chaves (p_linha → p_item → p_cat)`);

      // fechar o de origem leva o de dentro, e a extensão esquece os dois
      await lt.test({ op: 'peekClose', id: first.id });
      for (let i = 0; i < 100 && lt.openPeeks > 0; i++) await new Promise((r) => setTimeout(r, 30));
      assert.equal((await lt.test({ op: 'noop' })).peeks.length, 0);
      assert.equal(lt.openPeeks, 0, 'a extensão soltou os painéis fechados');

      // valor digitado e ainda não salvo que não existe no banco: o painel avisa em vez de calar
      await lt.test({ op: 'edit', r: 0, col: 'item_id', text: '999' });
      await lt.test({ op: 'peek', r: 0, col: 'item_id' }, 'reply');
      ps = await peekReady(lt, 1);
      assert.deepEqual(ps.peeks[0].rows, []);
      assert.match(ps.peeks[0].body, /No record in .*p_item with id = 999/);
      await lt.test({ op: 'discard' });
      await lt.test({ op: 'sort', col: 'id' }, 'reply'); // página nova: o painel da página anterior sai
      assert.equal((await lt.test({ op: 'noop' })).peeks.length, 0);

      // "Abrir na aba": a tabela referenciada, já filtrada nesse registro
      await lt.test({ op: 'peek', r: 1, col: 'item_id' }, 'reply');
      ps = await peekReady(lt, 1);
      const beforeTab = api.tableTabs.list().length;
      await lt.test({ op: 'peekOpenTab', id: ps.peeks[0].id });
      const itemTab = (await waitForTab(api, beforeTab + 1)).tab;
      const its = await itemTab.settled();
      assert.equal(its.rows, 1);
      assert.equal(its.shown[0][2], 'Romance');
      await lt.test({ op: 'peekClose', id: ps.peeks[0].id });
      step(`${spec.title}: valor pendente inexistente avisa no painel; "Abrir na aba" abre a tabela filtrada; página nova fecha o painel`);

      // o mesmo ícone abre e fecha: o segundo clique fecha o painel e a extensão solta o registro
      await lt.test({ op: 'peek', r: 0, col: 'item_id' }, 'reply');
      ps = await peekReady(lt, 1);
      assert.match(ps.fkIcons.find((i: any[]) => i[0] === 0)[2], /\nClick to close the record panel$/);
      await lt.test({ op: 'peek', r: 0, col: 'item_id' });
      for (let i = 0; i < 100 && lt.openPeeks > 0; i++) await new Promise((r) => setTimeout(r, 30));
      assert.equal((await lt.test({ op: 'noop' })).peeks.length, 0, 'o segundo clique no ícone fechou o painel');
      assert.equal(lt.openPeeks, 0);
      step(`${spec.title}: clicar de novo no ícone do relacionamento fecha o painel do registro`);
    }

    // --- valores permitidos (CHECK em lista): a coluna chega à página com a lista; o duplo clique abre a lista e a escolha é gravada ---
    {
      const { tab: at, s: as } = await open('av');
      assert.equal(as.mode, 'table');
      const status = at.lastMessage!.table.columns.find((c) => c.name === 'status')!;
      assert.deepEqual(status.values, ['novo', 'pago', 'enviado']);
      let st = await at.test({ op: 'dbl', r: 0, col: 'status' });
      assert.deepEqual(st.editor?.pick?.shown, ['novo', 'pago', 'enviado'], 'NOT NULL: sem a opção NULL');
      assert.equal(st.editor.pick.shown[st.editor.pick.hi], 'novo');
      st = await at.test({ op: 'pick', text: 'enviado' });
      assert.equal(st.editor, null);
      assert.deepEqual(st.edits, [[0, [['status', 'enviado']]]]);
      await at.test({ op: 'save' }, 'reply');
      assert.equal(await count('av', "status = 'enviado'"), 1, 'gravado no banco');
      step(`${spec.title}: coluna com CHECK em lista: o duplo clique abre a lista de valores e a escolha é gravada`);

      // no painel de resultados: SELECT da tabela traz a lista na edição do resultado
      const dialect = (await api.manager.driver(connectionId)).dialect!;
      await sql(`SELECT * FROM ${dialect.table(spec.path('av'))} ORDER BY id`);
      const msg = api.lastPanelMessage();
      const edCol = msg?.type === 'result' ? msg.edit?.columns.find((c) => c.name === 'status') : undefined;
      assert.deepEqual(edCol?.values, ['novo', 'pago', 'enviado'], JSON.stringify(msg?.type === 'result' ? msg.edit : msg));
      let rs = await api.resultsTest({ op: 'noop' });
      for (let i = 0; i < 100 && rs.rows !== 2; i++) rs = await api.resultsTest({ op: 'noop' });
      rs = await api.resultsTest({ op: 'dbl', r: 1, col: 'status' });
      assert.deepEqual(rs.editor?.pick?.shown, ['novo', 'pago', 'enviado']);
      rs = await api.resultsTest({ op: 'key', key: 'Escape' });
      assert.equal(rs.editor, null);
      step(`${spec.title}: painel de resultados: a mesma lista de valores na edição do resultado`);
    }

    // --- o mesmo no painel de resultados: SELECT de uma tabela só traz as chaves estrangeiras junto (espiar, ir ao registro, quem referencia) ---
    {
      const dialect = (await api.manager.driver(connectionId)).dialect!;
      await sql(`SELECT * FROM ${dialect.table(spec.path('p_linha'))} ORDER BY id`);
      const msg = api.lastPanelMessage();
      assert.equal(msg?.type, 'result');
      const rel = msg?.type === 'result' ? msg.relations : undefined;
      assert.deepEqual(rel?.fks.map((f) => [f.columns, f.refColumns, f.refPath.at(-1)]), [[['item_id'], ['id'], 'p_item']], JSON.stringify(rel));
      let rs = await api.resultsTest({ op: 'noop' });
      for (let i = 0; i < 100 && rs.fkIcons?.length !== 2; i++) rs = await api.resultsTest({ op: 'noop' });
      assert.deepEqual(rs.fkIcons.map((i: any[]) => [i[0], i[1]]), [[0, 'item_id'], [1, 'item_id']], 'o ícone no painel de resultados');
      const resultPeek = async (n: number): Promise<S> => {
        for (let i = 0; i < 100; i++) {
          const st = await api.resultsTest({ op: 'noop' });
          if (st.peeks.length === n && st.peeks.every((p: S) => p.status !== 'loading')) return st;
          await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error('o painel do registro referenciado não chegou ao painel de resultados');
      };
      await api.resultsTest({ op: 'peek', r: 0, col: 'item_id' }, 'reply');
      let ps = await resultPeek(1);
      assert.match(ps.peeks[0].title, /^(\w+\.)?p_item$/);
      assert.deepEqual(ps.peeks[0].rows, [['1', '1', 'Caneta']]);
      // dentro do painel: p_item → p_cat (a tabela do painel é lida pela extensão, não vem do resultado)
      await api.resultsTest({ op: 'peekIn', id: ps.peeks[0].id, row: 0, cell: 1 }, 'reply');
      ps = await resultPeek(2);
      assert.deepEqual(ps.peeks[1].rows, [['1', 'Papelaria']]);
      step(`${spec.title}: painel de resultados: SELECT de uma tabela espia o registro referenciado (e o de dentro do painel)`);
      // "Abrir na aba" e "ir ao registro": abrem a aba de dados filtrada
      let before = api.tableTabs.list().length;
      await api.resultsTest({ op: 'peekOpenTab', id: ps.peeks[0].id });
      let opened = (await waitForTab(api, before + 1)).tab;
      let os = await opened.settled();
      assert.deepEqual([os.rows, os.shown[0][2]], [1, 'Caneta']);
      await api.resultsTest({ op: 'peekClose', id: ps.peeks[0].id });
      before = api.tableTabs.list().length;
      await api.resultsTest({ op: 'goto', r: 1, index: 0 });
      opened = (await waitForTab(api, before + 1)).tab;
      os = await opened.settled();
      assert.deepEqual([os.rows, os.shown[0][2]], [1, 'Romance']);
      step(`${spec.title}: painel de resultados: "Abrir na aba" e "ir ao registro" abrem a tabela referenciada filtrada`);
    }

    // --- reabrir a janela com a aba aberta (WebviewPanelSerializer → TableTabs.restore): a tabela volta com o filtro e a ordenação ---
    {
      const recreate = () => vscode.window.createWebviewPanel('dbaser.table', '…', vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
      const restored = api.tableTabs.restore(recreate(), { v: 1, connectionId, ref: { kind: 'table', path: spec.path('p_linha') }, title: 'p_linha', filter: 'id >= 1', sort: [{ column: 'id', desc: true }] })!;
      assert.ok(api.tableTabs.list().includes(restored));
      const rs = await restored.settled();
      assert.deepEqual([rs.mode, rs.filter, rs.sort, rs.rows, rs.shown.map((r: string[]) => r[0])], ['table', 'id >= 1', [{ column: 'id', desc: true }], 2, ['2', '1']]);
      assert.equal(restored.panel.title, 'p_linha');
      // a página guarda o estado novo a cada leitura (filtro trocado): é ele que volta na próxima vez
      const st = await restored.test({ op: 'filter', text: 'id = 1' }, 'reply');
      assert.deepEqual([st.filter, st.rows], ['id = 1', 1]);
      restored.dispose();
      let closed = false;
      const raw = recreate();
      raw.onDidDispose(() => (closed = true));
      assert.equal(api.tableTabs.restore(raw, { v: 1, connectionId, title: 'x' }), undefined);
      assert.ok(closed, 'estado sem a tabela: a aba fecha em vez de ficar vazia');
      step(`${spec.title}: reabrir a janela devolve a aba de dados com filtro e ordenação; estado estragado fecha a aba`);
    }

    // --- exportar (botão "Exportar…" da aba): todas as linhas, em CSV ---
    const out = join(tmpdir(), `dbaser-tab-export-${Date.now()}.csv`);
    const picks: ((items: any[]) => unknown)[] = [(items) => items.find((i) => i.all === true), (items) => items.find((i) => i.format === 'csv')];
    win.showQuickPick = async (items: any[]) => picks.shift()!(items);
    win.showSaveDialog = async () => vscode.Uri.file(out);
    win.showInformationMessage = async () => undefined;
    await tab.test({ op: 'export' });
    for (let i = 0; i < 200 && !existsSync(out); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(existsSync(out), 'o arquivo exportado não apareceu');
    const csv = readFileSync(out, 'utf8').trimEnd().split(/\r?\n/);
    assert.equal(csv[0], '\ufeffid,pai_id,texto,valor', 'marcado como UTF-8 (BOM), para o Excel');
    assert.equal(csv.length, 6, 'cabeçalho + as 5 linhas da tabela (não só a página)');
    assert.match(csv[1]!, /^1,1,ed'itado,/);
    rmSync(out, { force: true });
    step(`${spec.title}: exportar a tabela inteira para CSV pelo botão da aba`);

    // --- filtro por coluna: esconde linhas da página, sem ir ao banco; "página atual" o segue, "todas as linhas" só segue o filtro de cima ---
    {
      const infos: string[] = [], asked: string[] = [];
      win.showInformationMessage = async (m: string) => { infos.push(m); return undefined; };
      const exportTab = async (all: boolean): Promise<string[]> => {
        const answers: ((items: any[]) => unknown)[] = [
          (items) => { asked.push(...items.map((i) => i.description)); return items.find((i) => i.all === all); },
          (items) => items.find((i) => i.format === 'csv'),
        ];
        win.showQuickPick = async (items: any[]) => answers.shift()!(items);
        await tab.test({ op: 'export' });
        for (let i = 0; i < 200 && !existsSync(out); i++) await new Promise((r) => setTimeout(r, 50));
        assert.ok(existsSync(out), 'o arquivo exportado não apareceu');
        const lines = readFileSync(out, 'utf8').trimEnd().split(/\r?\n/).slice(1).map((l) => l.split(',')[0]!);
        rmSync(out, { force: true });
        return lines;
      };
      await tab.test({ op: 'filter', text: 'id <= 2' }, 'reply');
      let f = await tab.test({ op: 'colFilter', col: 'id', none: true, tick: ['2'], close: true });
      assert.deepEqual([f.shown.map((r: string[]) => r[0]), f.loaded, f.filter], [['2'], 2, 'id <= 2'], 'o filtro de cima continua como estava');
      assert.deepEqual(await exportTab(false), ['2']);
      assert.match(asked.join(' | '), /^1 row, with the column filters \| .*without the column filters/);
      for (let i = 0; i < 100 && infos.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
      assert.match(infos.join(' | '), /pass the column filters were exported: 1 of 2/);
      assert.deepEqual((await exportTab(true)).sort(), ['1', '2']);
      f = await tab.test({ op: 'unfilter' });
      assert.deepEqual([f.shown.length, f.unfilter], [2, false]);
      await tab.test({ op: 'filter', text: '' }, 'reply');
      win.showInformationMessage = async () => undefined;
      step(`${spec.title}: filtro por coluna na página; exportar a página segue o filtro, todas as linhas não`);
    }

    // --- copiar como / exportar só a seleção, na aba de dados ---
    {
      const dialect = (await api.manager.driver(connectionId)).dialect!;
      const table = dialect.table(spec.path('filho'));
      const names = ['id', 'pai_id', 'texto', 'valor'].map((n) => dialect.quote(n)).join(', ');
      const sentinel = '«nada copiado»';
      const clip = async (run: () => Promise<unknown>): Promise<string> => {
        await vscode.env.clipboard.writeText(sentinel);
        await run();
        for (let i = 0; i < 200; i++) {
          const t = await vscode.env.clipboard.readText();
          if (t !== sentinel) return t;
          await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error('nada foi copiado');
      };
      await tab.test({ op: 'filter', text: 'id = 1' }, 'reply');
      await tab.test({ op: 'click', r: 0, col: 'id' });
      // a tabela já se sabe: não pergunta o nome, usa o caminho e as aspas do banco
      const insert = await clip(() => tab.test({ op: 'rows', action: 'copy', format: 'sqlInsert', scope: 'rows' }));
      const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      assert.match(insert, new RegExp(`^INSERT INTO ${esc(table)} \\(${esc(names)}\\) VALUES \\(1, 1, N?'ed''itado', .+\\);$`), insert);
      assert.equal(await clip(() => tab.test({ op: 'rows', action: 'copy', format: 'sqlIn', scope: 'cells' })), `${dialect.quote('id')} IN (1)`);
      const md = await clip(() => tab.test({ op: 'rows', action: 'copy', format: 'markdown', scope: 'all' }));
      assert.match(md.split('\n')[0]!, /^\|\s+id \| pai_id \| texto\s+\| valor\s+\|$/);
      // exportar a seleção grava o mesmo texto, sem perguntar página ou tabela (o formato vem escolhido do menu)
      const file = join(tmpdir(), `dbaser-tab-sel-${Date.now()}.sql`);
      win.showSaveDialog = async () => vscode.Uri.file(file);
      await tab.test({ op: 'rows', action: 'export', format: 'sqlInsert', scope: 'rows' });
      for (let i = 0; i < 200 && !existsSync(file); i++) await new Promise((r) => setTimeout(r, 50));
      assert.ok(existsSync(file), 'o arquivo exportado não apareceu');
      assert.equal(readFileSync(file, 'utf8'), insert + '\n');
      rmSync(file, { force: true });
      await tab.test({ op: 'filter', text: '' }, 'reply');
      step(`${spec.title}: copiar como (SQL INSERT/IN, Markdown) e exportar a seleção na aba de dados`);
    }

    // --- quantas linhas por página: o botão "Por página" grava a configuração e recarrega a página 0 ---
    {
      const current = () => vscode.workspace.getConfiguration('dbaser').get('previewRows');
      let s = await tab.test({ op: 'noop' });
      assert.equal(s.limit.label, 'Per page: 200 ▾', 'o padrão é 200 por página');
      s = await tab.test({ op: 'limit', value: 2 }, 'reply');
      assert.equal(s.rows, 2);
      assert.equal(current(), 2, 'o botão grava a configuração');
      assert.equal(s.limit.label, 'Per page: 2 ▾');
      assert.equal(tab.lastMessage!.table.hasNext, true, 'há mais páginas');
      // "Outro valor": pergunta e valida
      win.showInputBox = async () => '3';
      s = await tab.test({ op: 'limit', value: 'ask' }, 'reply');
      assert.equal(s.rows, 3);
      assert.equal(current(), 3);
      // alteração pendente: pergunta antes de descartar; "não" mantém tudo (inclusive o limite antigo)
      await tab.test({ op: 'edit', r: 0, col: 'texto', text: 'pendente' });
      answer(undefined);
      s = await tab.test({ op: 'limit', value: 1 }, 'reply');
      assert.equal(current(), 3, 'recusou descartar: o limite não mudou');
      assert.equal(s.edits.length, 1, 'a alteração pendente continua');
      answer('Discard');
      s = await tab.test({ op: 'limit', value: 1 }, 'reply');
      assert.equal(s.rows, 1);
      assert.equal(s.edits.length, 0, 'descartou a alteração');
      assert.equal(current(), 1);
      // todas: uma página só, até o teto
      s = await tab.test({ op: 'limit', value: 'all' }, 'reply');
      assert.ok(s.rows >= 5, `todas as linhas numa página (${s.rows})`);
      assert.equal(s.limit.label, 'Per page: all ▾');
      assert.equal(tab.lastMessage!.table.pageAll, true);
      assert.equal(tab.lastMessage!.table.hasNext, false);
      assert.equal(current(), 0);
      await cfg.update('previewRows', undefined, vscode.ConfigurationTarget.Global);
      s = await tab.test({ op: 'filter', text: '' }, 'reply');
      assert.equal(s.limit.label, 'Per page: 200 ▾');
      step(`${spec.title}: "Por página" (outro valor, pergunta antes de descartar alterações, todas as linhas numa página só)`);
    }

    // --- somente leitura ---
    const view = await open('v');
    assert.equal(view.tab.lastMessage!.table.editable, false);
    assert.match(view.tab.lastMessage!.table.readOnlyReason!, /Views/);
    let vs = await view.tab.test({ op: 'edit', r: 0, col: 'texto', text: 'x' });
    assert.equal(vs.edits.length, 0);
    const nopk = await open('semchave');
    assert.match(nopk.tab.lastMessage!.table.readOnlyReason!, /primary key/);
    vs = await nopk.tab.test({ op: 'addRow' });
    assert.equal(vs.inserts, 0, 'tabela sem chave primária não aceita linha nova');
    step(`${spec.title}: view e tabela sem PK abrem somente leitura, com o motivo`);
  } finally {
    win.showWarningMessage = originalWarn;
    win.showQuickPick = originalDialogs.pick;
    win.showSaveDialog = originalDialogs.save;
    win.showInformationMessage = originalDialogs.info;
    win.showInputBox = originalDialogs.input;
    await cfg.update('previewRows', undefined, vscode.ConfigurationTarget.Global);
    for (const t of api.tableTabs.list()) t.dispose();
    for (const q of spec.cleanup) await api.runSql(connectionId, q).catch(() => undefined);
  }
}

async function waitForTab(api: DbaserApi, count: number): Promise<{ tab: TableTab }> {
  const end = Date.now() + 15_000;
  while (api.tableTabs.list().length < count) {
    if (Date.now() > end) throw new Error('A aba da FK não abriu.');
    await new Promise((r) => setTimeout(r, 50));
  }
  return { tab: api.tableTabs.list().at(-1)! };
}
