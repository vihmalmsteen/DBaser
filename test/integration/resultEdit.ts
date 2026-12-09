// Resultado de consulta editável dentro do VS Code real: o que a extensão manda junto do resultado (`edit` / `editNote`) e, dirigindo a
// webview do painel pelos ganchos de teste, editar células, inserir, excluir e salvar: o banco muda, a consulta é repetida e a grade mostra o aviso.
// Os passos que dirigem a grade (marcados) dependem da webview do painel entender `edit` (media/results.js).
import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import type { DbaserApi } from '../../src/extension/extension';

type S = Record<string, any>;

export interface ResultEditSpec {
  title: string;
  connectionId: string;
  /** Como a tabela é escrita no SELECT (com o esquema, se precisar). */
  ref(table: string): string;
  /** O caminho que o driver usa para ela. */
  path(table: string): string[];
  seed: string[];
  cleanup: string[];
}

const step = (msg: string) => console.log(`  ✔ ${msg}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(what: string, probe: () => T | undefined | false, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = probe();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timeout esperando: ${what}`);
    await sleep(50);
  }
}

export async function resultEditTests(api: DbaserApi, spec: ResultEditSpec): Promise<void> {
  const { connectionId } = spec;
  // (uma WorkspaceConfiguration é um retrato: depois de gravar, precisa pedir de novo)
  const cfg = () => vscode.workspace.getConfiguration('dbaser');
  const win = vscode.window as unknown as Record<string, unknown>;
  const originalWarn = win.showWarningMessage;
  const answer = (value: string | undefined) => {
    win.showWarningMessage = async () => value;
  };
  const pessoa = spec.ref('re_pessoa');
  /** Lê do banco por fora do painel (api.runSql mudaria o que está na grade). */
  const db = async (sql: string) => (await (await api.manager.driver(connectionId)).execute(sql)).rows;
  const count = async (where = '1=1') => Number((await db(`SELECT count(*) FROM ${pessoa} WHERE ${where}`))[0]![0]);

  /** Roda a consulta como o Ctrl+Enter e devolve a mensagem que foi para o painel. */
  const run = async (sql: string) => {
    await api.runSql(connectionId, sql);
    const m = api.lastPanelMessage();
    assert.equal(m?.type, 'result', `a consulta falhou: ${sql} ${JSON.stringify(m)}`);
    return m as Extract<NonNullable<typeof m>, { type: 'result' }>;
  };
  /** Espera a grade desenhar e devolve um retrato dela. */
  const grid = async (): Promise<S> => {
    await waitFor('o painel desenhar', () => api.panelRendered());
    return api.resultsTest({ op: 'noop' });
  };
  /** Salva e espera o resultado repetido chegar (e a grade desenhá-lo). */
  const save = async (): Promise<S> => {
    const before = api.lastPanelMessage();
    await api.resultsTest({ op: 'save' });
    await waitFor('a consulta repetida depois de salvar', () => {
      const m = api.lastPanelMessage();
      return m !== before && m?.type === 'result' && m;
    });
    return grid();
  };
  /** Salva e espera o erro aparecer na grade (a consulta NÃO é repetida). */
  const saveFails = async (): Promise<S> => {
    const before = api.lastPanelMessage();
    await api.resultsTest({ op: 'save' });
    let s: S = {};
    for (let i = 0; i < 100 && s.noteClass !== 'error'; i++) {
      await sleep(50);
      s = await api.resultsTest({ op: 'noop' });
    }
    assert.equal(s.noteClass, 'error', 'o erro de gravação não chegou à grade');
    assert.equal(api.lastPanelMessage(), before, 'depois de um erro a consulta não é repetida');
    return s;
  };

  try {
    for (const q of spec.seed) assert.ok(await api.runSql(connectionId, q), `falhou ao preparar: ${q}`);

    // --- o que a extensão manda junto do resultado ---
    let m = await run(`select * from ${pessoa} order by id`);
    assert.equal(m.editNote, undefined);
    assert.ok(m.edit, 'SELECT * de uma tabela com chave primária é editável');
    assert.deepEqual(m.edit.table.path, spec.path('re_pessoa'));
    assert.deepEqual(m.edit.primaryKey, ['id']);
    assert.deepEqual(m.edit.columns.map((c) => [c.name, c.column, c.editable, c.pk]), [['id', 'id', true, true], ['nome', 'nome', true, false], ['idade', 'idade', true, false]]);
    assert.deepEqual([m.edit.canInsert, m.edit.canDelete], [true, true]);
    assert.equal(m.edit.columns[1]!.nullable, false, 'nome é NOT NULL');
    assert.equal(m.notice, undefined, 'consulta comum não leva aviso');
    assert.equal(m.keepScroll, undefined);
    step(`${spec.title}: SELECT * de uma tabela traz o ResultEdit (caminho, chave, colunas, canInsert/canDelete)`);

    m = await run(`select id, nome from ${pessoa}`);
    assert.deepEqual(m.edit?.columns.map((c) => c.name), ['id', 'nome']);
    assert.equal(m.edit?.canInsert, true);
    m = await run(`select id, idade from ${pessoa}`);
    assert.equal(m.edit?.canInsert, false, 'nome (NOT NULL) ficou de fora: linha nova não entraria');
    step(`${spec.title}: colunas escolhidas; sem as obrigatórias, a grade não oferece linha nova`);

    m = await run(`select nome, idade from ${pessoa}`);
    assert.equal(m.edit, undefined);
    assert.equal(m.editNote, 'To edit these rows, include the primary key column(s) (id) in the SELECT.');
    let s = await grid();
    assert.equal(s.editable, false);
    assert.match(s.editNote, /include the primary key column\(s\) \(id\)/, 'a grade recebeu o motivo');
    step(`${spec.title}: sem a chave primária no SELECT: sem edição e com a nota (que chega à grade)`);

    for (const sql of [
      `select count(*) as n from ${pessoa}`,
      `select p.id, o.id as oid from ${pessoa} p join ${spec.ref('re_outra')} o on o.pessoa_id = p.id`,
      `select nome, count(*) as n from ${pessoa} group by nome`,
      `select id from ${pessoa} union select id from ${spec.ref('re_outra')}`,
      `with t as (select id, nome from ${pessoa}) select * from t`,
    ]) {
      m = await run(sql);
      assert.deepEqual([m.edit, m.editNote], [undefined, undefined], sql);
    }
    m = await run(`select * from ${spec.ref('re_sem')}`);
    assert.equal(m.edit, undefined);
    assert.match(m.editNote!, /no primary key/);
    step(`${spec.title}: agregação, junção, UNION, CTE: nem edição nem nota; tabela sem chave: nota com o motivo`);

    m = await run(`select id, nome as quem, upper(nome) as nome from ${pessoa}`);
    assert.deepEqual(m.edit?.columns.map((c) => [c.name, c.column, c.editable]), [['id', 'id', true], ['quem', undefined, false], ['nome', undefined, false]]);
    m = await run(`select id as codigo, nome from ${pessoa}`);
    assert.equal(m.edit, undefined);
    assert.match(m.editNote!, /primary key/);
    step(`${spec.title}: coluna renomeada ou calculada fica só leitura; chave renomeada tira a edição`);

    // --- dirigindo a grade (depende da webview do painel) ---
    await run(`select * from ${pessoa} order by id`);
    s = await grid();
    assert.equal(s.mode, 'grid');
    assert.equal(s.editable, true, 'a grade do painel tem que aceitar `edit`');
    assert.equal(s.rows, 3);

    await sleep(300);
    const selectEntry = () => api.history.list().find((e) => e.text === `select * from ${pessoa} order by id`);
    const runsBefore = selectEntry()?.runs ?? 1;
    const historyBefore = api.history.list().length;

    s = await api.resultsTest({ op: 'edit', r: 0, col: 'nome', text: "Ed'it" });
    assert.deepEqual(s.edits, [[0, [['nome', "Ed'it"]]]]);
    s = await api.resultsTest({ op: 'setNull', r: 0, col: 'idade' });
    assert.equal(s.save, 'Save (1)');
    s = await save();
    assert.match(s.note, /1 change saved\./);
    assert.equal(s.edits.length, 0);
    assert.equal(s.shown[0][1], "Ed'it");
    assert.equal(s.shown[0][2], 'NULL');
    assert.equal(await count(`nome = 'Ed''it' AND idade IS NULL`), 1);
    const again = api.lastPanelMessage() as Extract<ReturnType<DbaserApi['lastPanelMessage']>, { type: 'result' }>;
    assert.equal(again.keepScroll, true);
    assert.equal(again.notice, '1 change saved.');
    assert.equal(again.noticeLevel, 'info');
    assert.ok(again.edit, 'a consulta repetida continua editável');
    assert.equal(api.history.list().length, historyBefore, 'nem a gravação nem a repetição entram no histórico');
    await sleep(300);
    assert.equal(api.history.list().length, historyBefore);
    assert.equal(selectEntry()?.runs ?? 1, runsBefore, 'a repetição não conta como mais uma execução');
    step(`${spec.title}: editar células (texto com apóstrofo, NULL) e salvar grava, repete a consulta com aviso e fora do histórico`);

    s = await api.resultsTest({ op: 'addRow' });
    assert.equal(s.inserts, 1);
    const fresh = s.rows;
    await api.resultsTest({ op: 'edit', r: fresh, col: 'nome', text: 'Nova' });
    await api.resultsTest({ op: 'edit', r: fresh, col: 'idade', text: '19' });
    s = await save();
    assert.equal(s.rows, 4);
    assert.match(s.note, /1 change saved\./);
    assert.equal(await count(`nome = 'Nova' AND idade = 19`), 1);
    s = await api.resultsTest({ op: 'delete', r: 3 });
    assert.deepEqual(s.deletes, [3]);
    s = await save();
    assert.equal(s.rows, 3);
    assert.equal(await count(`nome = 'Nova'`), 0);
    step(`${spec.title}: linha nova (+Row) e Excluir pelo resultado`);

    // o banco recusa (chave repetida): nada é gravado, o que foi digitado continua na grade e a consulta não é repetida
    await api.resultsTest({ op: 'addRow' });
    s = await api.resultsTest({ op: 'edit', r: 3, col: 'id', text: '1' });
    await api.resultsTest({ op: 'edit', r: 3, col: 'nome', text: 'duplicada' });
    s = await saveFails();
    assert.equal(s.inserts, 1, 'a linha nova segue pendente');
    assert.equal(await count(`nome = 'duplicada'`), 0);
    s = await api.resultsTest({ op: 'discard' });
    assert.equal(s.inserts, 0);
    step(`${spec.title}: o banco recusa a gravação (chave repetida): nada entra, a grade mantém o que foi digitado`);

    // limite de linhas com alterações pendentes: pergunta antes de repetir a consulta (que troca a tela)
    await cfg().update('maxRows', 2, vscode.ConfigurationTarget.Global);
    m = await run(`select * from ${pessoa} order by id`);
    assert.deepEqual([m.result.rowCount, m.result.truncated, m.limit], [2, true, { rows: 2, all: false }]);
    await grid();
    await api.resultsTest({ op: 'edit', r: 0, col: 'nome', text: 'pendente' });
    answer(undefined);
    await api.resultsTest({ op: 'limit', value: 100 });
    await sleep(600);
    assert.equal(cfg().get('maxRows'), 2, 'recusou descartar: o limite não mudou');
    s = await api.resultsTest({ op: 'noop' });
    assert.equal(s.edits.length, 1, 'a alteração pendente continua');
    assert.match(s.note, /kept/);
    answer('Discard');
    const before = api.lastPanelMessage();
    await api.resultsTest({ op: 'limit', value: 100 });
    await waitFor('a consulta repetida com o limite novo', () => {
      const x = api.lastPanelMessage();
      return x !== before && x?.type === 'result' && x.result.rowCount === 3 && x;
    });
    s = await grid();
    assert.equal(s.edits.length, 0, 'aceitou descartar: a grade foi recarregada');
    assert.equal(cfg().get('maxRows'), 100);
    assert.equal(await count(`nome = 'pendente'`), 0);
    step(`${spec.title}: mudar o limite com alterações pendentes pergunta antes de descartar (recusar mantém tudo, inclusive o limite)`);
  } finally {
    win.showWarningMessage = originalWarn;
    await cfg().update('maxRows', undefined, vscode.ConfigurationTarget.Global);
    for (const q of spec.cleanup) await api.runSql(connectionId, q).catch(() => undefined);
  }
}
