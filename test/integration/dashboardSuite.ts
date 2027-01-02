// Painéis (.dbdash) DENTRO do VS Code (npm run test:dashboard): um painel que aponta para células de um notebook fechado executa as consultas
// sozinho e desenha de verdade; filtros executam só o que depende deles; atualização automática; o que não é leitura não roda ou pergunta;
// mudar o painel é editar o arquivo (desfazer, salvar); mudar o notebook chega ao painel. Exceção lançada = teste falhou.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as vscode from 'vscode';
import pkg from '../../package.json';
import type { DashboardFile } from '../../src/core/dashboard';
import type { NotebookFile } from '../../src/core/notebook';
import { Dashboards, type DashboardPanel } from '../../src/extension/dashboard';
import type { DbaserApi } from '../../src/extension/extension';
import { reachable } from '../helpers';

const step = (msg: string) => console.log(`  ✔ ${msg}`);
type S = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function waitFor<T>(what: string, probe: () => T | undefined | false | Promise<T | undefined | false>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timeout esperando: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const VENDAS = 'SELECT mes, produto, total FROM venda WHERE total > 0 [[AND produto IN ({{produto}})]] [[AND mes >= {{desde}}]] ORDER BY id';
const BAR = { id: 'g1', type: 'bar', title: 'Vendas por mês', fields: { x: 'mes', y: ['total'], series: 'produto' } };
const KPI = { id: 'g2', type: 'kpi', title: 'Receita', fields: { value: 'soma' } };

export async function run(): Promise<void> {
  const api = (await vscode.extensions.getExtension(`${pkg.publisher}.${pkg.name}`)!.activate()) as DbaserApi;
  const { dashboards, manager } = api;
  const dir = mkdtempSync(join(tmpdir(), 'dbaser-dash-'));
  mkdirSync(join(dir, 'notebooks'));
  const python = process.env.DBASER_TEST_PYTHON;
  if (python) await vscode.workspace.getConfiguration('dbaser').update('python.path', python, vscode.ConfigurationTarget.Global);
  const win = vscode.window as unknown as Record<string, unknown>;
  const { showQuickPick, showInputBox, showSaveDialog, showOpenDialog, showErrorMessage, showInformationMessage, showWarningMessage } = win;
  const errors: string[] = [];
  win.showErrorMessage = async (message: string) => void errors.push(message);

  const sqlite = join(dir, 'loja.sqlite');
  const db = new DatabaseSync(sqlite);
  db.exec("CREATE TABLE venda(id INTEGER PRIMARY KEY, mes TEXT, produto TEXT, total INTEGER); INSERT INTO venda(mes, produto, total) VALUES ('2026-01', 'café', 10), ('2026-01', 'pão', 5), ('2026-02', 'café', 20), ('2026-02', 'pão d''água', 7)");
  const loja = await manager.add({ name: 'loja', kind: 'sqlite', options: { path: sqlite } });
  const conn = { id: loja.id, name: 'loja' };

  const notebook: NotebookFile = {
    connection: conn,
    cells: [
      { type: 'markdown', id: 'intro', language: 'markdown', source: '# Vendas\n\nDo time de **dados**.' },
      { type: 'code', id: 'vendas', language: 'sql', name: 'vendas', source: VENDAS, charts: [BAR] },
      { type: 'code', id: 'soma', language: 'sql', connection: 'local', name: 'resumo', source: 'SELECT sum(total) AS soma FROM vendas', charts: [KPI] },
      { type: 'code', id: 'produtos', language: 'sql', name: 'produtos', source: 'SELECT DISTINCT produto FROM venda ORDER BY 1' },
      { type: 'code', id: 'apaga', language: 'sql', source: 'DELETE FROM venda' },
      { type: 'code', id: 'py', language: 'python', name: 'dobro', source: 'dobro = [{"dobro": 42}]\ndobro' },
      { type: 'code', language: 'sql', name: 'sem_id', source: 'SELECT count(*) AS n FROM venda' },
    ],
  } as NotebookFile;
  const nbPath = join(dir, 'notebooks', 'vendas.dbnb');
  const saveNotebook = (nb = notebook) => writeFileSync(nbPath, JSON.stringify({ dbaser: 3, ...nb }));
  saveNotebook();
  const ref = (cell: string) => ({ notebook: 'notebooks/vendas.dbnb', cell });
  const first: DashboardFile = {
    cards: [
      { id: 'k0', show: 'text', ...ref('intro'), x: 0, y: 0, w: 12, h: 2 },
      { id: 'k1', show: 'chart', ...ref('vendas'), chart: 'g1', x: 0, y: 2, w: 6, h: 8 },
      { id: 'k2', show: 'chart', ...ref('soma'), chart: 'g2', x: 6, y: 2, w: 3, h: 4 },
      { id: 'k3', show: 'table', ...ref('vendas'), x: 6, y: 6, w: 6, h: 8 },
    ],
    filters: [{ name: 'produto', label: 'Produto', type: 'list', from: ref('produtos'), multiple: true }],
  };
  const dashPath = join(dir, 'vendas.dbdash');
  const uri = vscode.Uri.file(dashPath);
  writeFileSync(dashPath, JSON.stringify({ dashboard: 1, ...first }));
  const onDisk = () => JSON.parse(readFileSync(dashPath, 'utf8')) as DashboardFile;

  const panelOf = (u = uri) => dashboards.list().find((p) => p.document.uri.toString() === u.toString());
  /** O VS Code ainda mostra a aba deste painel. */
  const tabOf = (u: vscode.Uri) => vscode.window.tabGroups.all.some((g) => g.tabs.some(({ input }) => input instanceof vscode.TabInputCustom && input.viewType === Dashboards.viewType && input.uri.toString() === u.toString()));
  const states: S[] = [];
  const open = async (u = uri) => {
    // `panel.dispose()` avisa a extensão antes de o VS Code fechar a aba: reabrir nesse meio-tempo só mostraria a aba que está fechando
    await waitFor('a aba anterior fechar', () => panelOf(u) || !tabOf(u));
    await vscode.commands.executeCommand('vscode.openWith', u, Dashboards.viewType);
    const p = await waitFor('o painel abrir', () => panelOf(u));
    p.panel.webview.onDidReceiveMessage((m: S) => { if (m.type === 'test:state') states.push(m); });
    return p;
  };
  /** O que está desenhado na página de verdade. */
  const screen = async (p: DashboardPanel): Promise<S> => {
    const n = states.length;
    await p.panel.webview.postMessage({ type: '__test' });
    await waitFor('a página responder', () => states.length > n);
    return states.at(-1)!;
  };
  /** Espera a página chegar a um estado. */
  const until = async (p: DashboardPanel, what: string, ok: (s: S) => unknown, ms?: number): Promise<S> => {
    let last: S = {};
    return waitFor(what, async () => { last = await screen(p); return ok(last) ? last : undefined; }, ms).catch((e: Error) => { throw new Error(`${e.message}; na tela: ${JSON.stringify(last)}`); });
  };
  const cellOf = (p: DashboardPanel, id: string) => p.run.cell('notebooks/vendas.dbnb', id);
  const rows = (p: DashboardPanel, id: string) => cellOf(p, id).shown?.result.rows;
  const card = (s: S, id: string): S => (s.cards as S[]).find((c) => c.id === id) ?? {};
  /** Ctrl+Z num painel, até ele voltar ao que era. */
  const undo = async (p: DashboardPanel, undone: () => boolean) => {
    for (let i = 0; i < 5 && !undone(); i++) {
      // numa janela sem o foco do sistema (várias suítes ao mesmo tempo), ele pode estar em outra parte do VS Code
      p.panel.reveal();
      await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
      await vscode.commands.executeCommand('undo');
      await waitFor('desfazer', undone, 3000).catch(() => undefined);
    }
    assert.ok(undone(), 'Ctrl+Z desfaz');
  };

  try {
    // ---- abre e executa, com o notebook fechado ----
    const p = await open();
    let s = await until(p, 'os cartões desenhados', (x) => card(x, 'k1').chart && card(x, 'k2').chart && card(x, 'k3').rows > 0);
    assert.deepEqual(s.cards.map((c: S) => [c.id, c.title, c.state]), [['k0', 'Text', 'ok'], ['k1', 'Vendas por mês', 'ok'], ['k2', 'Receita', 'ok'], ['k3', 'vendas', 'ok']]);
    assert.match(card(s, 'k0').text, /<h1>Vendas<\/h1>/);
    assert.match(card(s, 'k0').text, /<strong>dados<\/strong>/);
    assert.deepEqual(s.refused, [], 'a política de segurança da página não barrou nada');
    assert.equal(rows(p, 'vendas')!.length, 4);
    assert.deepEqual(rows(p, 'soma'), [[42]].map((r) => r.map((v) => (typeof rows(p, 'soma')![0]![0] === 'string' ? String(v) : v))));
    assert.equal(cellOf(p, 'apaga').state, 'idle', 'só roda o que os cartões e os filtros usam');
    assert.equal(vscode.workspace.notebookDocuments.length, 0, 'sem abrir o notebook');
    assert.equal(manager.status(loja.id), 'disconnected', 'nem a sessão que a pessoa usa');
    assert.equal(p.document.isDirty, false);
    step('abre um painel de um notebook fechado: gráficos, tabela e texto desenhados, cada consulta uma vez');

    // ---- filtros: opções pela consulta, e só o que depende deles roda de novo ----
    assert.deepEqual(p.run.options('produto').items.map((o) => o.value), ['café', 'pão', "pão d'água"]);
    const before = cellOf(p, 'produtos').at;
    await p.receive({ type: 'filter', name: 'produto', values: ['café', "pão d'água"] });
    await p.run.settled();
    assert.deepEqual(rows(p, 'vendas')!.map((r) => r[1]), ['café', 'café', "pão d'água"]);
    assert.equal(Number(rows(p, 'soma')![0]![0]), 37, 'o que usa o resultado filtrado também muda');
    assert.equal(cellOf(p, 'produtos').at, before, 'a célula das opções não rodou de novo');
    assert.equal(p.document.isDirty, false, 'escolher num filtro não muda o arquivo');
    s = await until(p, 'o filtro na tela', (x) => x.filters[0]?.shown === "café, pão d'água");
    await p.receive({ type: 'filter', name: 'produto', values: ["x' OR '1'='1"] });
    await p.run.settled();
    assert.equal(rows(p, 'vendas')!.length, 0, 'um valor nunca vira comando');
    await p.receive({ type: 'filter', name: 'produto', values: [] });
    await p.run.settled();
    assert.equal(rows(p, 'vendas')!.length, 4);
    // trocar depressa: cada troca cancela a consulta anterior, e nunca a que vem depois dela
    for (let i = 0; i < 12; i++) {
      await p.receive({ type: 'filter', name: 'produto', values: i % 2 === 0 ? ['café'] : [] });
      await new Promise((r) => setTimeout(r, i));
    }
    await p.run.settled();
    assert.deepEqual([cellOf(p, 'vendas').state, cellOf(p, 'vendas').message, rows(p, 'vendas')!.length, cellOf(p, 'soma').state], ['ok', undefined, 4, 'ok']);
    step('filtro de lista: opções vindas de uma célula, vários valores, e só executa o que depende dele');

    // ---- criar um filtro pela tela, com uma célula que ainda não tem id ----
    const sent: S[] = [];
    p.onSend = (m) => sent.push(m);
    assert.deepEqual(p.run.cited(), ['desde']);
    await p.receive({ type: 'filter:cells' });
    const offered = sent.find((m) => m.type === 'filter:cells')!.cells as S[];
    assert.deepEqual(offered.map((c) => c.label), ['vendas', 'resumo', 'produtos', '', 'dobro', 'sem_id']);
    await p.receive({ type: 'filter:probe', notebook: offered[5]!.notebook, index: offered[5]!.index });
    assert.deepEqual(sent.find((m) => m.type === 'filter:columns')!.columns.map((c: S) => c.name), ['n']);
    await p.receive({ type: 'filter:save', filter: { name: 'desde', type: 'list', from: { notebook: offered[5]!.notebook, index: offered[5]!.index }, value: 'n' } });
    assert.ok(sent.some((m) => m.type === 'filter:saved'));
    const given = (JSON.parse(readFileSync(nbPath, 'utf8')) as NotebookFile).cells[6]!.id;
    assert.match(given!, /^[A-Za-z0-9_-]{1,64}$/, 'a célula ganhou um id no arquivo do notebook');
    await waitFor('o filtro no painel', () => p.file.filters.length === 2);
    assert.equal(p.file.filters[1]!.from!.cell, given);
    await p.run.settled();
    assert.deepEqual(p.run.options('desde').items.map((o) => Number(o.value)), [4], 'as opções já vêm com o filtro, sem esperar a próxima atualização');
    await p.receive({ type: 'filter:save', filter: { name: 'PRODUTO', type: 'text' } });
    assert.match(sent.filter((m) => m.type === 'filter:problem').at(-1)!.message, /already a filter named PRODUTO/);
    await p.receive({ type: 'filter:save', filter: { name: 'mes', type: 'list', from: ref('vendas'), value: 'mes' } });
    await waitFor('o filtro com as opções de um cartão', () => p.file.filters.length === 3);
    await p.run.settled();
    assert.deepEqual(p.run.options('mes').items.map((o) => o.value), ['2026-01', '2026-02'], 'a célula já tinha rodado como cartão: as opções vêm do resultado dela');
    // as opções para escolher o valor padrão, com as colunas do formulário; um resultado cortado na tela é lido de novo, inteiro
    const optionsFor = async (m: S) => { sent.length = 0; await p.receive({ type: 'filter:options', ...ref('vendas'), index: 1, ...m }); return sent.find((x) => x.type === 'filter:options')!; };
    assert.deepEqual((await optionsFor({ value: 'produto' })).items.map((o: S) => o.value), ['café', 'pão', "pão d'água"]);
    assert.match((await optionsFor({ value: 'nada' })).problem, /column nada is not in the result/);
    const maxRows = (v?: number) => vscode.workspace.getConfiguration('dbaser').update('maxRows', v, vscode.ConfigurationTarget.Global);
    await p.receive({ type: 'filter:remove', name: 'mes' });
    await waitFor('tirar o filtro', () => p.file.filters.length === 2);
    await maxRows(1);
    await p.receive({ type: 'refresh' });
    await p.run.settled();
    assert.equal(cellOf(p, 'vendas').shown!.result.truncated, true);
    assert.deepEqual((await optionsFor({ value: 'mes' })).items.map((o: S) => o.value), ['2026-01', '2026-02'], 'todas, e não só as da linha que está na tela');
    assert.equal(rows(p, 'vendas')!.length, 1, 'o cartão continua com o limite dele');
    await maxRows();
    await p.receive({ type: 'refresh' });
    await p.run.settled();
    await p.receive({ type: 'filter:save', original: 'desde', filter: { name: 'desde', label: 'Desde', type: 'text' } });
    await waitFor('o filtro mudar', () => p.file.filters[1]?.type === 'text');
    await p.receive({ type: 'filter', name: 'desde', values: ['2026-02'] });
    await p.run.settled();
    assert.equal(rows(p, 'vendas')!.length, 2);
    await p.receive({ type: 'filter:default' });
    await waitFor('o padrão', () => JSON.stringify(p.file.filters[1]!.default) === '["2026-02"]');
    assert.equal(p.document.isDirty, true);
    assert.ok(await p.document.save());
    assert.deepEqual(onDisk().filters.map((f) => [f.name, f.default]), [['produto', undefined], ['desde', ['2026-02']]]);
    step('filtro criado pela tela: colunas da célula, id gravado no notebook, nome repetido recusado, valor padrão no arquivo');

    // ---- mover é editar o arquivo: desfaz, refaz e salva como qualquer texto ----
    await p.receive({ type: 'layout', cards: [{ id: 'k2', x: 9, y: 2, w: 3, h: 400 }] });
    await waitFor('o arquivo mudar', () => p.file.cards[2]!.x === 9);
    assert.equal(p.file.cards[2]!.h, 60, 'os limites do arquivo valem para o que vem da tela');
    await undo(p, () => p.file.cards[2]!.x === 6 && p.file.cards[2]!.h === 4);
    assert.equal(p.document.isDirty, false);
    step('mover um cartão muda o arquivo, e Ctrl+Z desfaz');

    // ---- atualização automática ----
    await p.receive({ type: 'interval', seconds: 5 });
    await waitFor('o intervalo', () => p.file.refresh === 5);
    db.exec("INSERT INTO venda(mes, produto, total) VALUES ('2026-03', 'leite', 100)");
    await waitFor('o painel se atualizar sozinho', () => rows(p, 'vendas')?.length === 3, 12_000);
    assert.equal(p.run.options('produto').items.length, 4, 'as opções do filtro também');
    await p.run.settled();
    await until(p, 'a tela', (x) => !x.busy);
    // escondido, para; de volta à vista, atualiza
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content: 'x' }));
    assert.equal(p.panel.visible, false);
    db.exec("INSERT INTO venda(mes, produto, total) VALUES ('2026-03', 'suco', 1)");
    await new Promise((r) => setTimeout(r, 6500));
    assert.equal(rows(p, 'vendas')!.length, 3, 'uma aba escondida não consulta o banco');
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    await waitFor('voltar a atualizar', () => rows(p, 'vendas')!.length === 4, 12_000);
    await until(p, 'a página de volta, com os dados', (x) => card(x, 'k1').chart && card(x, 'k3').rows > 0);
    win.showInputBox = async () => '2m';
    await p.receive({ type: 'interval', seconds: 'ask' });
    await waitFor('outro intervalo', () => p.file.refresh === 120);
    await p.receive({ type: 'interval', seconds: 0 });
    await waitFor('sem intervalo', () => p.file.refresh === undefined);
    step('atualização automática: repete as consultas, para com a aba escondida e volta com ela');

    // ---- o que o painel não executa, e o que pergunta ----
    const total = () => (db.prepare('SELECT count(*) AS n FROM venda').get() as { n: number }).n;
    const count = total();
    await dashboards.put(uri, vscode.Uri.file(nbPath), [{ show: 'table', cell: 'apaga', label: '', detail: '' }, { show: 'table', cell: 'py', label: '', detail: '' }]);
    s = await until(p, 'os dois avisos', (x) => (x.cards as S[]).filter((c) => c.state === 'refused' || c.state === 'ask').length === 2);
    assert.deepEqual([cellOf(p, 'apaga').state, cellOf(p, 'py').state], ['refused', 'ask']);
    assert.equal(total(), count, 'um painel não grava');
    const pyCard = p.file.cards.find((c) => c.cell === 'py')!.id;
    let asked = '';
    let buttons: string[] = [];
    p.onAsk = (detail, all) => { asked = detail; buttons = all; return undefined; };
    await p.receive({ type: 'allow', id: pyCard });
    assert.match(asked, /dobro — It is Python code\.\ndobro = /);
    assert.deepEqual(buttons, ['Allow', 'Always Allow', 'Open Notebook']);
    assert.equal(cellOf(p, 'py').state, 'ask');
    p.onAsk = () => 'Allow';
    await p.receive({ type: 'allow', id: pyCard });
    await waitFor('o Python rodar', () => ['ok', 'error'].includes(cellOf(p, 'py').state), 60_000);
    assert.deepEqual([cellOf(p, 'py').message, rows(p, 'py')?.map((r) => r.map(Number))], [undefined, [[42]]]);
    step('o que grava não roda num painel; Python roda depois que a pessoa autoriza');

    // ---- uma célula Python que lê um nó e guarda com o mesmo nome parte sempre do nó; os caminhos da pasta do projeto ----
    {
      const file = join(vscode.workspace.workspaceFolders![0]!.uri.fsPath, 'painel.csv');
      writeFileSync(file, 'n\n1\n2\n3\n');
      const cells = [
        { type: 'code', id: 'pessoas', language: 'sql', connection: 'local', name: 'pessoas', source: 'SELECT i AS id FROM range(4) t(i)' },
        { type: 'code', id: 'antes', language: 'sql', connection: 'local', name: 'antes', source: 'SELECT count(*) AS n FROM pessoas' },
        { type: 'code', id: 'muda', language: 'python', name: 'muda', source: 'pessoas = [{"id": int(p)} for p in pessoas["id"]] + [{"id": 5}, {"id": 6}]' },
        { type: 'code', id: 'depois', language: 'sql', connection: 'local', name: 'depois', source: 'SELECT count(*) AS n FROM pessoas' },
        { type: 'code', id: 'conta', language: 'python', name: 'conta', source: 'conta = [{"n": len(dbaser.table("pessoas"))}]\nconta' },
        { type: 'code', id: 'arquivo', language: 'sql', connection: 'local', name: 'arquivo', source: "SELECT count(*) AS n FROM '${workspaceFolder}/painel.csv'" },
      ];
      writeFileSync(join(dir, 'nomes.dbnb'), JSON.stringify({ dbaser: 3, cells }));
      const shown = ['antes', 'depois', 'conta', 'arquivo'];
      const namesUri = vscode.Uri.file(join(dir, 'nomes.dbdash'));
      writeFileSync(namesUri.fsPath, JSON.stringify({ dashboard: 1, cards: shown.map((cell, i) => ({ id: cell, show: 'table', notebook: 'nomes.dbnb', cell, x: i * 3, y: 0, w: 3, h: 6 })) }));
      const q = await open(namesUri);
      const at = (id: string) => q.run.cell('nomes.dbnb', id);
      const values = () => shown.map((id) => (at(id).state === 'ok' ? Number(at(id).shown!.result.rows[0]![0]) : `${at(id).state} ${at(id).message ?? ''}`));
      q.onAsk = (_detail, all) => all.find((b) => b === 'Allow All') ?? 'Allow';
      await waitFor('pedir permissão', () => !q.run.busy && shown.some((id) => at(id).state === 'ask'));
      for (let i = 0; i < shown.length && shown.some((id) => at(id).state === 'ask'); i++) {
        await q.receive({ type: 'allow', id: shown.find((id) => at(id).state === 'ask') });
        await q.run.settled();
      }
      assert.deepEqual(values(), [4, 6, 6, 3]);
      for (const time of [1, 2]) {
        await q.receive({ type: 'refresh' });
        await q.run.settled();
        assert.deepEqual(values(), [4, 6, 6, 3], `atualização ${time}`);
      }
      q.panel.dispose();
      await waitFor('fechar o painel', () => !panelOf(namesUri));
      rmSync(file);
      step('célula Python que lê um nó e guarda com o mesmo nome: atualizar o painel não acumula; ${workspaceFolder} numa leitura');
    }

    // ---- muitas células esperando: todas de uma vez, ou nunca mais perguntar ----
    const csv = join(dir, 'extra.csv').replaceAll('\\', '/');
    writeFileSync(csv, 'n\n1\n2\n');
    const askPath = join(dir, 'pede.dbnb');
    const askCells = [
      { type: 'code', id: 'a1', language: 'sql', connection: 'local', name: 'arquivo', source: `SELECT * FROM '${csv}'` },
      { type: 'code', id: 'a2', language: 'sql', connection: 'local', name: 'soma_arquivo', source: `SELECT sum(n) AS s FROM read_csv('${csv}')` },
      { type: 'code', id: 'a3', language: 'sql', connection: 'local', name: 'usa', source: 'SELECT count(*) AS q FROM arquivo' },
      // uma barra no nome de uma coluna ou num texto não é um arquivo
      { type: 'code', id: 'barra', language: 'sql', connection: 'local', name: 'barra', source: `SELECT replace("a/b", '/', '-') AS x FROM (SELECT 'c/d' AS "a/b") WHERE "a/b" <> 'e/f.csv'` },
      { type: 'code', id: 'grava', language: 'sql', connection: 'local', name: 'grava', source: `COPY (SELECT 1) TO '${csv}'` },
    ];
    const saveAsks = () => writeFileSync(askPath, JSON.stringify({ dbaser: 3, cells: askCells }));
    saveAsks();
    const askDash = join(dir, 'pede.dbdash');
    writeFileSync(askDash, JSON.stringify({ dashboard: 1, cards: askCells.map((c, i) => ({ id: c.id, show: 'table', notebook: 'pede.dbnb', cell: c.id, x: (i % 3) * 4, y: Math.floor(i / 3) * 8, w: 4, h: 8 })) }));
    const pa = await open(vscode.Uri.file(askDash));
    const askState = () => askCells.map((c) => pa.run.cell('pede.dbnb', c.id).state);
    await until(pa, 'o aviso no topo', (x) => !x.busy && x.asking === '2 cells are waiting for your permission to run.');
    assert.deepEqual(askState(), ['ask', 'ask', 'ask', 'ok', 'refused']);
    const seen: { detail: string; buttons: string[] }[] = [];
    const answers: (string | undefined)[] = ['Allow All (2)…', undefined, 'Allow All'];
    pa.onAsk = (detail, all) => { seen.push({ detail, buttons: all }); return answers.shift(); };
    await pa.receive({ type: 'allow', id: 'a2' });
    assert.deepEqual(seen.map((x) => x.buttons), [['Allow', 'Allow All (2)…', 'Open Notebook'], ['Allow All', 'Always Allow']], 'do cartão dá para passar para todas');
    assert.ok(!seen[0]!.detail.includes('arquivo — ') || seen[0]!.detail.includes('soma_arquivo — '));
    assert.ok(seen[1]!.detail.includes("arquivo — It reads files") && seen[1]!.detail.includes('soma_arquivo — It reads files') && seen[1]!.detail.includes('SELECT sum(n)'), seen[1]!.detail);
    assert.deepEqual(askState(), ['ask', 'ask', 'ask', 'ok', 'refused'], 'desistir não permite nada');
    await pa.receive({ type: 'allowAll' });
    await waitFor('tudo rodar', () => !pa.run.busy && askState().join() === 'ok,ok,ok,ok,refused');
    await until(pa, 'o aviso sair', (x) => x.asking === undefined);
    // o código mudou: pergunta de novo, e desta vez a pessoa liga a configuração
    askCells[1]!.source += ' WHERE n > 1';
    saveAsks();
    await until(pa, 'pedir de novo', (x) => !x.busy && x.asking === '1 cell is waiting for your permission to run.');
    const always = () => vscode.workspace.getConfiguration('dbaser').inspect<boolean>('dashboard.allowWithoutAsking');
    pa.onAsk = (_detail, all) => all.find((b) => b === 'Always Allow');
    await pa.receive({ type: 'allowAll' });
    await waitFor('rodar sem perguntar', () => !pa.run.busy && askState().join() === 'ok,ok,ok,ok,refused');
    assert.deepEqual([always()?.globalValue, always()?.workspaceValue], [true, undefined]);
    const sum = () => String(pa.run.cell('pede.dbnb', 'a2').shown?.result.rows[0]?.[0]);
    assert.equal(sum(), '2');
    askCells[1]!.source = askCells[1]!.source.replace('n > 1', 'n > 0');
    saveAsks();
    await waitFor('o código novo rodar sem perguntar', () => !pa.run.busy && sum() === '3');
    await vscode.workspace.getConfiguration('dbaser').update('dashboard.allowWithoutAsking', undefined, vscode.ConfigurationTarget.Global);
    await pa.receive({ type: 'refresh' });
    await waitFor('desligada, volta a perguntar', () => !pa.run.busy && askState().join() === 'ok,ask,ok,ok,refused');
    assert.equal(readFileSync(csv, 'utf8'), 'n\n1\n2\n', 'e o que grava nunca rodou');
    pa.panel.dispose();
    await vscode.commands.executeCommand('vscode.openWith', uri, Dashboards.viewType);
    step('permissões: todas de uma vez (do aviso no topo ou de um cartão), de novo se o código muda, e a configuração que não pergunta');

    // ---- valor padrão: o painel já abre com ele, desde a primeira consulta ----
    db.exec("CREATE TABLE pedido(id INTEGER PRIMARY KEY, status TEXT, valor INTEGER); INSERT INTO pedido(status, valor) VALUES ('Paid', 10), ('Paid', 15), ('Pending', 100), ('Canceled', 1000)");
    writeFileSync(join(dir, 'pedidos.dbnb'), JSON.stringify({ dbaser: 3, connection: conn, cells: [
      { type: 'code', id: 'receita', language: 'sql', name: 'receita', source: 'SELECT sum(valor) AS total FROM pedido WHERE 1 = 1 [[AND status IN ({{status}})]]' },
      { type: 'code', id: 'opcoes', language: 'sql', name: 'opcoes', source: 'SELECT DISTINCT status FROM pedido ORDER BY 1' },
    ] }));
    const usualPath = join(dir, 'pedidos.dbdash');
    const usualUri = vscode.Uri.file(usualPath);
    // escrito à mão, com um valor só
    const statusFilter = { name: 'status', type: 'list', from: { notebook: 'pedidos.dbnb', cell: 'opcoes' }, multiple: true };
    writeFileSync(usualPath, JSON.stringify({ dashboard: 1, cards: [{ id: 'r', show: 'table', notebook: 'pedidos.dbnb', cell: 'receita', x: 0, y: 0, w: 6, h: 6 }], filters: [{ ...statusFilter, default: 'Paid' }] }));
    // cada execução da célula, para saber que a primeira já saiu filtrada
    const runs = Object.getPrototypeOf(p.run) as S;
    const start = runs.start;
    const ran: string[] = [];
    runs.start = function (this: S, book: unknown, key: string, task: unknown) { ran.push(key); return start.call(this, book, key, task); };
    try {
      const totalOf = (x: DashboardPanel) => Number(x.run.cell('pedidos.dbnb', 'receita').shown?.result.rows[0]?.[0]);
      let pd = await open(usualUri);
      await until(pd, 'o filtro com o padrão', (x) => !x.busy && x.filters[0]?.shown === 'Paid' && card(x, 'r').rows > 0);
      assert.equal(totalOf(pd), 25);
      assert.equal(ran.filter((k) => k === 'receita').length, 1, 'uma consulta só, e já com o padrão');
      assert.equal(pd.document.isDirty, false);
      // outra escolha vale só nesta vez
      await pd.receive({ type: 'filter', name: 'status', values: [] });
      await pd.run.settled();
      assert.equal(totalOf(pd), 1125);
      // um rótulo novo não mexe na escolha; um padrão novo já vale
      const save = (over: S) => pd.receive({ type: 'filter:save', original: 'status', filter: { ...statusFilter, label: 'Status', default: ['Paid'], ...over } });
      await save({});
      await waitFor('o rótulo', () => pd.file.filters[0]!.label === 'Status');
      await pd.run.settled();
      assert.equal(totalOf(pd), 1125);
      await save({ default: ['Paid', 'Pending'] });
      await until(pd, 'o padrão novo na tela', (x) => !x.busy && x.filters[0]?.shown === 'Paid, Pending');
      assert.equal(totalOf(pd), 125);
      assert.ok(await pd.document.save());
      assert.deepEqual((JSON.parse(readFileSync(usualPath, 'utf8')) as DashboardFile).filters[0]!.default, ['Paid', 'Pending']);
      // fechar e abrir de novo
      await pd.receive({ type: 'filter', name: 'status', values: ['Canceled'] });
      await pd.run.settled();
      assert.equal(totalOf(pd), 1000);
      pd.panel.reveal();
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
      await waitFor('fechar o painel', () => !panelOf(usualUri));
      ran.length = 0;
      pd = await open(usualUri);
      await until(pd, 'aberto de novo com o padrão', (x) => !x.busy && x.filters[0]?.shown === 'Paid, Pending' && card(x, 'r').rows > 0);
      assert.deepEqual([totalOf(pd), ran.filter((k) => k === 'receita').length], [125, 1]);
      pd.panel.dispose();
    } finally {
      runs.start = start;
    }
    await vscode.commands.executeCommand('vscode.openWith', uri, Dashboards.viewType);
    step('valor padrão de um filtro: a primeira consulta já sai com ele; outra escolha vale até fechar; um padrão novo vale na hora');

    // ---- escrever uma consulta com filtros: as cores e o autocomplete não param no trecho ----
    const EXCERPT = `WITH a AS (\n  SELECT * FROM venda WHERE total > 0\n  [[AND produto IN ({{produto}})]]\n)\nSELECT count(*) FROM a JOIN venda v ON v.mes = a.mes\nWHERE a.mes LIKE 'x%' [[AND v.produto LIKE '%{{busca}}%']]\nGROUP BY v.`;
    const sqlPath = join(dir, 'cores.sql');
    writeFileSync(sqlPath, `${EXCERPT}mes\nHAVING count(*) > 1;\n`);
    const tokens = await vscode.commands.executeCommand<{ c: string; t: string }[]>('_workbench.captureSyntaxTokens', vscode.Uri.file(sqlPath));
    const scopeOf = (text: string) => tokens.filter((x) => x.c.trim() === text).map((x) => x.t).join('\n');
    for (const word of ['JOIN', 'GROUP BY', 'HAVING']) assert.match(scopeOf(word), /keyword/, `${word}: ${JSON.stringify(tokens.slice(0, 40))}`);
    assert.match(scopeOf('produto'), /variable\.parameter\.dbaser-filter/);
    assert.match(scopeOf('busca'), /string.*variable\.parameter\.dbaser-filter/);
    assert.ok(!tokens.some((x) => x.t.includes('text.bracketed')));
    const typing = join(dir, 'escreve.dbnb');
    writeFileSync(typing, JSON.stringify({ dbaser: 3, connection: conn, cells: [EXCERPT, `${EXCERPT}mes, coalesce(v.mes, `].map((source) => ({ type: 'code', language: 'sql', source })) }));
    const written = await vscode.workspace.openNotebookDocument(vscode.Uri.file(typing));
    const doc = (i: number) => written.cellAt(i).document;
    const list = await vscode.commands.executeCommand<vscode.CompletionList>('vscode.executeCompletionItemProvider', doc(0).uri, doc(0).positionAt(EXCERPT.length));
    assert.deepEqual(list.items.map((i) => (typeof i.label === 'string' ? i.label : i.label.label)).slice(0, 4), ['id', 'mes', 'produto', 'total']);
    const help = await vscode.commands.executeCommand<vscode.SignatureHelp>('vscode.executeSignatureHelpProvider', doc(1).uri, doc(1).positionAt(doc(1).getText().length));
    assert.match(help.signatures[0]!.label.toLowerCase(), /coalesce/);
    assert.equal(help.activeParameter ?? help.signatures[0]!.activeParameter, 1);
    step('consulta com filtros: cores, autocomplete e parâmetros continuam depois do trecho, dentro e fora de uma CTE');

    // ---- mudar o notebook chega ao painel ----
    const nb = await vscode.workspace.openNotebookDocument(vscode.Uri.file(nbPath));
    await vscode.window.showNotebookDocument(nb, { viewColumn: vscode.ViewColumn.Beside });
    const stamp = cellOf(p, 'produtos').at;
    const edit = new vscode.WorkspaceEdit();
    edit.replace(nb.cellAt(1).document.uri, new vscode.Range(0, 0, 99, 0), VENDAS.replace('total > 0', 'total > 6'));
    edit.replace(nb.cellAt(0).document.uri, new vscode.Range(0, 0, 0, 99), '# Vendas novas');
    assert.ok(await vscode.workspace.applyEdit(edit));
    await until(p, 'o texto acompanhar', (x) => /Vendas novas/.test(card(x, 'k0').text));
    assert.equal(rows(p, 'vendas')!.length, 4, 'a consulta espera o notebook ser salvo');
    assert.ok(await nb.save());
    await waitFor('a consulta nova', () => rows(p, 'vendas')!.length === 3 && !p.run.busy);
    assert.equal(cellOf(p, 'produtos').at, stamp, 'só a célula que mudou (e quem a usa) rodou');
    step('notebook editado: textos na hora, consultas quando ele é salvo, e só as que mudaram');

    // ---- o botão da célula ----
    const titles: string[] = [];
    win.showQuickPick = async (items: S[], o: S) => {
      titles.push(o.title);
      return o.canPickMany ? items.filter((i) => i.piece.show === 'table') : items.find((i) => i.uri?.toString() === uri.toString()) ?? items[0];
    };
    win.showInformationMessage = async (message: string) => void titles.push(message);
    const cards = p.file.cards.length;
    await vscode.commands.executeCommand('dbaser.dashboard.addCell', nb.cellAt(2));
    await waitFor('o cartão novo', () => p.file.cards.length === cards + 1);
    assert.deepEqual(titles, ['What goes on the dashboard?', 'Which dashboard?', '1 card added to vendas.dbdash.']);
    assert.deepEqual([p.file.cards.at(-1)!.show, p.file.cards.at(-1)!.cell], ['table', 'soma']);
    const other = join(dir, 'notebooks', 'outro.dbdash');
    win.showQuickPick = async (items: S[], o: S) => (o.canPickMany ? [items[0]] : items.at(-1));
    win.showSaveDialog = async () => vscode.Uri.file(other);
    await vscode.commands.executeCommand('dbaser.dashboard.addCell', nb.cellAt(1));
    const p2 = await waitFor('o painel novo aberto', () => panelOf(vscode.Uri.file(other)));
    assert.deepEqual(p2.file.cards.length === 0 ? JSON.parse(readFileSync(other, 'utf8')).cards.map((c: S) => [c.show, c.chart, c.notebook]) : p2.file.cards.map((c) => [c.show, c.chart, c.notebook]), [['chart', 'g1', 'vendas.dbnb']]);
    await waitFor('o painel novo executar', () => p2.run.cell('vendas.dbnb', 'vendas').state === 'ok');
    p2.panel.dispose();
    step('o botão da célula: põe num painel que já existe, ou cria um');

    // ---- cartão: trocar de gráfico, renomear, remover; exportar ----
    await p.receive({ type: 'show', id: 'k3', chart: 'g1' });
    win.showInputBox = async () => ' Meu título ';
    await p.receive({ type: 'title', id: 'k3' });
    await p.receive({ type: 'remove', id: 'k0' });
    await waitFor('o arquivo', () => p.file.cards.every((c) => c.id !== 'k0'));
    assert.deepEqual([p.file.cards.find((c) => c.id === 'k3')!.chart, p.file.cards.find((c) => c.id === 'k3')!.title], ['g1', 'Meu título']);
    await until(p, 'o gráfico no lugar da tabela', (x) => card(x, 'k3').chart && card(x, 'k3').title === 'Meu título');
    const out = join(dir, 'saida.csv');
    win.showSaveDialog = async () => vscode.Uri.file(out);
    win.showQuickPick = async (items: S[]) => items.find((i) => /csv/i.test(JSON.stringify(i))) ?? items[0];
    await p.receive({ type: 'card', id: 'k1', message: { type: 'export', format: 'csv' } });
    await waitFor('o arquivo exportado', () => existsSync(out));
    assert.match(readFileSync(out, 'utf8'), /mes.produto.total/);
    step('cartão: trocar pelo gráfico da célula, renomear, remover e exportar');

    // ---- o painel inteiro num arquivo HTML ----
    const toExport = vscode.Uri.file(join(dir, 'para exportar.dbdash'));
    writeFileSync(toExport.fsPath, JSON.stringify({
      dashboard: 1, filters: first.filters,
      cards: [{ id: 'e0', show: 'table', ...ref('apaga'), x: 0, y: 0, w: 12, h: 4 }, { id: 'e1', show: 'chart', ...ref('vendas'), chart: 'g1', x: 0, y: 4, w: 6, h: 8 }, { id: 'e2', show: 'text', ...ref('intro'), x: 6, y: 4, w: 6, h: 3 }],
    }));
    const pe = await open(toExport);
    await until(pe, 'o painel a exportar', (x) => card(x, 'e1').chart && card(x, 'e0').state === 'refused');
    const htmlPath = join(dir, 'relatório de vendas.html');
    const dialogs: S[] = [];
    const told: string[] = [];
    win.showWarningMessage = async (message: string, o: S, ...buttons: string[]) => { dialogs.push({ message, detail: o.detail, buttons }); return dialogs.length > 1 ? buttons[0] : undefined; };
    win.showSaveDialog = async (o: S) => { dialogs.push({ suggested: basename(o.defaultUri.fsPath), filters: o.filters }); return vscode.Uri.file(htmlPath); };
    win.showInformationMessage = async (message: string) => void told.push(message);
    await vscode.commands.executeCommand('dbaser.dashboard.export');
    assert.deepEqual([dialogs.length, existsSync(htmlPath)], [1, false], 'desistir não grava nada');
    assert.deepEqual(dialogs[0], { message: '1 card has no result to export.', detail: '• Table', buttons: ['Export Without Them'] });
    // escolher num filtro e exportar em seguida: espera a consulta da escolha nova
    void pe.receive({ type: 'filter', name: 'produto', values: ["pão d'água"] });
    await pe.receive({ type: 'export' });
    assert.deepEqual(dialogs.at(-1), { suggested: 'para exportar.html', filters: { HTML: ['html'] } });
    assert.match(told[0]!, /^Dashboard exported to relatório de vendas\.html \(\d\.\d MB\)\. /);
    const html = readFileSync(htmlPath, 'utf8');
    if (process.env.DBASER_KEEP_EXPORT) writeFileSync(process.env.DBASER_KEEP_EXPORT, html);
    const inside = JSON.parse(html.match(/id="exported">([\s\S]*?)<\/script>/)![1]!) as S;
    assert.deepEqual(inside.dashboard.cards.map((c: S) => [c.id, c.y, c.w]), [['e1', 0, 6], ['e2', 0, 6]]);
    assert.deepEqual(inside.data.map((d: S) => d.result.rows.map((r: unknown[]) => r[1])), [["pão d'água"]]);
    assert.deepEqual(inside.dashboard.filters, [{ label: 'Produto', type: 'list', values: ["pão d'água"] }]);
    assert.match(html, /<title>para exportar<\/title>[\s\S]*:root\{color-scheme:(dark|light);[^}]*--vscode-editor-background:#[0-9a-f]{6}[^}]*--vscode-font-family:/i, 'com as cores do tema em uso');
    assert.match(html, /Apache License/, 'e os avisos de licença do que vai junto');
    assert.doesNotMatch(html.replace(/<script(?! type="application)[\s\S]*?<\/script>/g, ''), /dbnb|SELECT |loja\.sqlite/, 'nem consulta, nem conexão, nem caminho');
    pe.panel.dispose();
    step('exportar para HTML: espera as consultas, avisa dos cartões vazios e grava só o que se vê, com o tema');

    // ---- filtro obrigatório: nada vai ao banco enquanto ele estiver vazio ----
    mkdirSync(join(dir, 'origem'));
    mkdirSync(join(dir, 'outra pasta'));
    writeFileSync(join(dir, 'origem', 'mov.dbnb'), JSON.stringify({ dbaser: 3, ...notebook, cells: notebook.cells.slice(0, 4) }));
    const from = (cell: string) => ({ notebook: 'origem/mov.dbnb', cell });
    const must = { name: 'produto', label: 'Produto', type: 'list', required: true, from: from('produtos'), multiple: true };
    const movable = vscode.Uri.file(join(dir, 'movido.dbdash'));
    writeFileSync(movable.fsPath, JSON.stringify({
      dashboard: 1, filters: [must],
      cards: [
        { id: 'm1', show: 'chart', ...from('vendas'), chart: 'g1', x: 0, y: 0, w: 6, h: 8 }, { id: 'm2', show: 'chart', ...from('soma'), chart: 'g2', x: 6, y: 0, w: 6, h: 4 },
        { id: 'm3', show: 'table', ...from('produtos'), x: 6, y: 4, w: 6, h: 4 }, { id: 'm4', show: 'text', ...ref('intro'), x: 0, y: 8, w: 6, h: 3 },
      ],
    }));
    const proto = Object.getPrototypeOf(p.run) as { remote(...args: S[]): unknown };
    const { remote } = proto;
    let queried: string[] = []; // as consultas que foram mesmo para o banco
    proto.remote = function (...args) { if (/mov/.test(args[0]!.path)) queried.push(args[1]!.key); return remote.apply(this, args); };
    try {
      const pm = await open(movable);
      const run = (id: string, notebook = 'origem/mov.dbnb') => pm.run.cell(notebook, id);
      const filterBy = async (values: string[]) => { queried = []; await pm.receive({ type: 'filter', name: 'produto', values }); await pm.run.settled(); };
      const waits = (x: S) => ['m1', 'm2'].every((id) => card(x, id).state === 'waiting' && card(x, id).message === 'Choose a value for Produto at the top of the dashboard.' && !card(x, id).chart);
      let m = await until(pm, 'os cartões esperarem', (x) => waits(x) && card(x, 'm3').rows > 0);
      assert.equal(m.filters[0].shown, 'Choose…');
      await pm.receive({ type: 'refresh' });
      await pm.run.settled();
      assert.deepEqual([...new Set(queried)], ['produtos'], 'só as opções e o que não usa o filtro');
      await filterBy(['café']);
      await until(pm, 'os gráficos', (x) => card(x, 'm1').chart && card(x, 'm2').chart);
      assert.deepEqual([queried, run('vendas').shown!.result.rows.length, Number(run('soma').shown!.result.rows[0]![0])], [['vendas'], 2, 30]);
      await filterBy([]);
      await until(pm, 'esperar de novo, sem o dado de antes', waits);
      assert.deepEqual([queried, run('vendas').shown, run('soma').shown], [[], undefined, undefined]);
      // deixar de ser obrigatório executa sem o filtro, e voltar a ser tira o resultado da tela
      const save = (over: S) => pm.receive({ type: 'filter:save', original: 'produto', filter: { ...must, ...over } });
      await save({ required: false });
      await until(pm, 'tudo sem filtro', (x) => card(x, 'm1').chart && card(x, 'm2').chart);
      assert.equal(run('vendas').shown!.result.rows.length, (db.prepare('SELECT count(*) AS n FROM venda WHERE total > 0').get() as { n: number }).n);
      queried = [];
      await save({});
      await until(pm, 'obrigatório outra vez', waits);
      assert.deepEqual(queried, []);
      const answers: S[] = [];
      pm.onSend = (x) => answers.push(x);
      await save({ from: from('vendas') });
      assert.match(answers.find((x) => x.type === 'filter:problem')!.message, /options of produto also uses produto/, 'as opções esperariam por elas mesmas');
      pm.onSend = undefined;
      assert.equal(pm.file.filters[0]!.from!.cell, 'produtos');
      step('filtro obrigatório: sem valor, a consulta (mesmo com [[ ]]) e quem a usa esperam e nada vai ao banco; ligar, desligar e limpar valem na hora');

      // ---- o notebook mudou de pasta e de nome: apontar o painel para ele ----
      await filterBy(['pão']);
      assert.ok(await pm.document.save());
      renameSync(join(dir, 'origem', 'mov.dbnb'), join(dir, 'outra pasta', 'mov 2.dbnb'));
      await pm.receive({ type: 'refresh' });
      m = await until(pm, 'dizer qual arquivo falta', (x) => ['m1', 'm2', 'm3'].every((id) => card(x, id).message === 'The notebook origem/mov.dbnb was not found.'));
      assert.equal(card(m, 'm4').state, 'ok', 'o outro notebook continua');
      const lists: S[] = [];
      const answer: ((items: S[]) => S | undefined)[] = [];
      win.showQuickPick = async (items: S[], o: S) => { lists.push({ title: o.title, items: items.filter((i) => i.label).map((i) => [i.label, i.description, i.detail].filter(Boolean).join(' | ')) }); return answer.shift()!(items); };
      const opened: string[] = [];
      win.showOpenDialog = async (o: S) => { opened.push(o.title); return [vscode.Uri.file(join(dir, 'outra pasta', 'mov 2.dbnb'))]; };
      const paths = () => [...pm.file.cards, ...pm.file.filters.map((f) => f.from!)].map((c) => c.notebook);
      answer.push(() => undefined);
      await pm.receive({ type: 'notebook' });
      answer.push((items) => items[0], () => undefined);
      await pm.receive({ type: 'notebook' });
      assert.equal(pm.document.isDirty, false, 'desistir não muda nada');
      lists.length = 0;
      answer.push((items) => items[0], (items) => items.at(-1));
      await pm.receive({ type: 'notebook' });
      assert.deepEqual(lists[0], { title: 'Change the path of which notebook?', items: ['$(warning) mov.dbnb | origem/mov.dbnb | 3 cards · 1 filter · file not found', '$(notebook) vendas.dbnb | notebooks/vendas.dbnb | 1 card'] });
      assert.equal(lists[1]!.title, 'Which file takes the place of mov.dbnb?');
      assert.ok(lists[1]!.items.includes('$(notebook) vendas.dbnb | notebooks/vendas.dbnb'), 'os notebooks abertos, com o caminho que iria para o painel');
      assert.equal(lists[1]!.items.at(-1), '$(folder-opened) Another file…');
      assert.ok(!lists[1]!.items.some((x: string) => x.includes('origem/')), 'o que não está mais lá não é opção');
      assert.deepEqual(opened, ['Which file takes the place of mov.dbnb?']);
      const there = 'outra pasta/mov 2.dbnb';
      await until(pm, 'tudo de volta, com a escolha de antes', (x) => card(x, 'm1').chart && card(x, 'm2').chart && card(x, 'm3').rows > 0 && x.filters[0].shown === 'pão');
      assert.deepEqual(paths(), [there, there, there, 'notebooks/vendas.dbnb', there]);
      assert.deepEqual([...new Set(run('vendas', there).shown!.result.rows.map((r) => r[1]))], ['pão']);
      await undo(pm, () => paths()[0] === 'origem/mov.dbnb');
      assert.equal(pm.document.isDirty, false, 'cartões e filtro num passo só');
      // pelo botão do cartão, sem perguntar qual; um notebook sem as células avisa o que deixaria de funcionar
      writeFileSync(join(dir, 'avulso.dbnb'), JSON.stringify({ dbaser: 3, cells: [{ type: 'code', id: 'vendas', language: 'sql', source: 'SELECT 1' }] }));
      win.showOpenDialog = async () => [vscode.Uri.file(join(dir, 'avulso.dbnb'))];
      const warned: S[] = [];
      win.showWarningMessage = async (message: string, o: S, ...buttons: string[]) => { warned.push({ message, detail: o.detail, buttons }); return warned.length > 1 ? buttons[0] : undefined; };
      mkdirSync(join(dir, 'copia'));
      writeFileSync(join(dir, 'copia', 'mov.dbnb'), JSON.stringify({ dbaser: 3, cells: [] }));
      await vscode.workspace.openNotebookDocument(vscode.Uri.file(join(dir, 'copia', 'mov.dbnb')));
      lists.length = 0;
      answer.push((items) => items.at(-1), (items) => items.at(-1));
      await pm.receive({ type: 'notebook', path: 'origem/mov.dbnb' });
      assert.equal(lists[0]!.items[0], '$(notebook) mov.dbnb | copia/mov.dbnb', 'o de mesmo nome vem primeiro');
      assert.equal(pm.document.isDirty, false);
      assert.deepEqual([warned[0]!.message, warned[0]!.buttons], ['avulso.dbnb does not have the cells of these items, which would stop working:', ['Change Anyway']]);
      assert.match(warned[0]!.detail, /^• Chart\n• Chart\n• Table\n• Filter Produto\n\nA dashboard finds each cell by an id/);
      await pm.receive({ type: 'notebook', path: 'origem/mov.dbnb' });
      await until(pm, 'os avisos', (x) => /chart is no longer in the notebook avulso/.test(card(x, 'm1').message) && /cell is no longer in the notebook avulso/.test(card(x, 'm2').message));
      await undo(pm, () => paths()[0] === 'origem/mov.dbnb');
      // o arquivo que volta para o lugar volta a valer sozinho
      const back = readFileSync(join(dir, 'outra pasta', 'mov 2.dbnb'));
      for (let i = 0; i < 10 && run('vendas').state !== 'ok'; i++) { // o painel acabou de voltar a vigiar a pasta: o primeiro aviso pode se perder
        writeFileSync(join(dir, 'origem', 'mov.dbnb'), back);
        await waitFor('notar o arquivo', () => run('vendas').state === 'ok', 2000).catch(() => undefined);
      }
      await until(pm, 'o arquivo de volta', (x) => card(x, 'm1').chart && card(x, 'm2').chart);

      // ---- o botão Adicionar do painel ----
      lists.length = 0;
      answer.push((items) => items.find((i) => /vendas/.test(i.label)), (items) => [items.find((i) => i.piece.show === 'table')] as S);
      await pm.receive({ type: 'add' });
      await waitFor('o cartão adicionado', () => pm.file.cards.length === 5);
      assert.deepEqual([lists[0]!.title, pm.file.cards[4]!.notebook, pm.file.cards[4]!.show, pm.file.cards[4]!.cell], ['Add from which notebook?', 'notebooks/vendas.dbnb', 'table', 'vendas']);
      await pm.document.save();
      pm.panel.dispose();
    } finally {
      proto.remote = remote;
    }
    step('notebook movido ou renomeado: o painel diz qual falta, aponta para o arquivo escolhido num passo do desfazer, e avisa se ele não tem as células');

    // ---- o arquivo do painel mudou por fora, ou pela metade ----
    assert.ok(await p.document.save());
    const good = readFileSync(dashPath, 'utf8');
    const full = new vscode.Range(0, 0, 9999, 0);
    const half = new vscode.WorkspaceEdit();
    half.replace(uri, full, good.slice(0, good.length - 10));
    await vscode.workspace.applyEdit(half);
    await until(p, 'a explicação', (x) => /not valid JSON/.test(x.problem ?? ''));
    const at = cellOf(p, 'vendas').at;
    const fixed = new vscode.WorkspaceEdit();
    fixed.replace(uri, full, good);
    await vscode.workspace.applyEdit(fixed);
    await until(p, 'os cartões de volta', (x) => !x.problem && card(x, 'k1').chart);
    assert.equal(cellOf(p, 'vendas').at, at, 'sem executar de novo');
    step('JSON pela metade: explica, e volta sem consultar de novo');

    // ---- a célula ou o notebook sumiu ----
    await vscode.commands.executeCommand('workbench.action.focusSecondEditorGroup');
    const cut = new vscode.WorkspaceEdit();
    cut.set(nb.uri, [vscode.NotebookEdit.deleteCells(new vscode.NotebookRange(2, 3))]);
    await vscode.workspace.applyEdit(cut);
    await until(p, 'o aviso da célula', (x) => /no longer in the notebook vendas\.dbnb/.test(card(x, 'k2').message ?? ''));
    assert.ok(await nb.save());
    await vscode.commands.executeCommand('workbench.action.closeEditorsInOtherGroups').then(undefined, () => undefined);
    step('célula apagada do notebook: o cartão diz');

    // ---- num servidor (PostgreSQL do test:db, se estiver de pé): sessões paralelas e só de leitura, e interromper ----
    if (await reachable(55432)) {
      const pg = await manager.add({ name: 'pg', kind: 'postgres', options: { host: '127.0.0.1', port: '55432', user: 'postgres', database: 'dbaser', ssl: 'prefer' }, secrets: { password: 'dbaser' } });
      const cells = [
        ...[1, 2, 3].map((i) => ({ type: 'code', id: `s${i}`, language: 'sql', name: `s${i}`, source: `SELECT pg_backend_pid() AS pid, current_setting('transaction_read_only') AS so_le, current_setting('default_transaction_read_only') AS na_sessao, (SELECT count(*) FROM generate_series(1, 4000000)) AS n` })),
        { type: 'code', id: 'lenta', language: 'sql', name: 'lenta', source: 'SELECT count(*) AS n FROM generate_series(1, 100000) a, generate_series(1, 100000) b [[WHERE a.a = {{x}}]]' },
        { type: 'code', id: 'esquema', language: 'sql', name: 'esquema', source: 'SET search_path TO pg_catalog; SHOW search_path' },
        { type: 'code', id: 'depois', language: 'sql', name: 'depois', source: 'SHOW search_path' },
        { type: 'code', id: 'seq', language: 'sql', name: 'seq', source: `SELECT nextval('dbaser_dash_seq') AS n, current_setting('transaction_read_only') AS so_le` },
      ];
      writeFileSync(join(dir, 'pg.dbnb'), JSON.stringify({ dbaser: 3, connection: { id: pg.id, name: 'pg' }, cells }));
      const at = (id: string, i: number) => ({ id, show: 'table', notebook: 'pg.dbnb', cell: id, x: (i % 3) * 4, y: 0, w: 4, h: 8 });
      const pgPath = join(dir, 'pg.dbdash');
      writeFileSync(pgPath, JSON.stringify({ dashboard: 1, cards: ['s1', 's2', 's3'].map(at) }));
      const q = await open(vscode.Uri.file(pgPath));
      const run = (id: string) => q.run.cell('pg.dbnb', id);
      await waitFor('as três consultas', () => ['s1', 's2', 's3'].every((c) => run(c).state === 'ok')).catch((e: Error) => { throw new Error(`${e.message}: ${['s1', 's2', 's3'].map((c) => `${run(c).state} ${run(c).message}`).join('; ')}`); });
      const got = ['s1', 's2', 's3'].map((c) => run(c).shown!.result.rows[0]!);
      assert.equal(new Set(got.map((r) => r[0])).size, 3, 'cada uma numa sessão, ao mesmo tempo');
      assert.deepEqual(got.map((r) => r.slice(1, 3)), Array(3).fill(['on', 'off']), 'no modo só leitura do banco, que vale para a consulta e não fica na sessão');
      // atualizar por cima do que está rodando: o cancelamento vai por outra conexão e não pode chegar na consulta seguinte
      for (let i = 0; i < 10; i++) {
        await q.receive({ type: 'refresh' });
        await new Promise((r) => setTimeout(r, i * 12));
      }
      await q.run.settled();
      assert.deepEqual(['s1', 's2', 's3'].map((c) => [run(c).state, run(c).message]), Array(3).fill(['ok', undefined]));
      await dashboards.put(q.document.uri, vscode.Uri.file(join(dir, 'pg.dbnb')), [{ show: 'table', cell: 'lenta', label: '', detail: '' }]);
      await waitFor('a consulta demorada começar', () => run('lenta').state === 'running');
      await new Promise((r) => setTimeout(r, 300));
      const began = Date.now();
      await q.receive({ type: 'stop' });
      await waitFor('parar', () => !q.run.busy, 5000);
      assert.ok(Date.now() - began < 4000);
      assert.deepEqual([run('lenta').state, run('lenta').message, run('s1').state], ['error', 'Stopped.', 'ok']);
      await q.receive({ type: 'remove', id: q.file.cards.at(-1)!.id });
      for (const cell of ['esquema', 'depois']) {
        await dashboards.put(q.document.uri, vscode.Uri.file(join(dir, 'pg.dbnb')), [{ show: 'table', cell, label: '', detail: '' }]);
        await waitFor(cell, () => run(cell).state === 'ok' || run(cell).state === 'error');
      }
      assert.match(String(run('esquema').shown?.result.rows[0]![0]), /pg_catalog/, run('esquema').message);
      assert.doesNotMatch(String(run('depois').shown!.result.rows[0]![0]), /pg_catalog/, 'o esquema escolhido por uma célula não vaza para outra');
      // autorizada, uma função que grava roda fora do modo só leitura; as outras consultas continuam nele
      await api.runSql(pg.id, 'DROP SEQUENCE IF EXISTS dbaser_dash_seq; CREATE SEQUENCE dbaser_dash_seq');
      await dashboards.put(q.document.uri, vscode.Uri.file(join(dir, 'pg.dbnb')), [{ show: 'table', cell: 'seq', label: '', detail: '' }]);
      await waitFor('perguntar', () => run('seq').state === 'ask');
      q.onAsk = () => 'Allow';
      await q.receive({ type: 'allow', id: q.file.cards.at(-1)!.id });
      await waitFor('a sequência', () => !q.run.busy && run('seq').state !== 'ask');
      assert.deepEqual([run('seq').message, run('seq').shown?.result.rows[0]?.map(String)], [undefined, ['1', 'off']]);
      await q.receive({ type: 'refresh' });
      await waitFor('atualizar', () => !q.run.busy && String(run('seq').shown?.result.rows[0]?.[0]) === '2');
      assert.deepEqual(['s1', 's2', 's3'].map((c) => run(c).shown!.result.rows[0]![1]), ['on', 'on', 'on']);
      await api.runSql(pg.id, 'DROP SEQUENCE dbaser_dash_seq');
      q.panel.dispose();
      step('PostgreSQL: três consultas ao mesmo tempo em sessões só de leitura; Parar interrompe; o esquema não vaza');
    } else console.log('  ↷ PostgreSQL do test:db fora do ar: sessões paralelas não conferidas');

    // ---- tabela dinâmica: só soma com todas as linhas; "Carregar tudo" traz as que faltam ----
    {
      const pivot = (options?: S) => ({ id: 'g1', type: 'pivot', title: 'Resumo', fields: { rows: ['produto'], columns: 'mes', values: ['total'] }, ...(options ? { options } : {}), measures: [{ column: 'total', scale: 'all' }] });
      const source = "SELECT CASE WHEN i % 2 = 0 THEN 'café' ELSE 'pão' END AS produto, i % 3 + 1 AS mes, i AS total FROM range(500) t(i) ORDER BY i";
      const pivotNb = join(dir, 'pivo.dbnb');
      const pivotUri = vscode.Uri.file(join(dir, 'pivo.dbdash'));
      const cells = (options?: S) => [
        { type: 'code', id: 'muitas', language: 'sql', name: 'muitas', source, charts: [pivot(options)] },
        { type: 'code', id: 'poucas', language: 'sql', name: 'poucas', source: `${source} LIMIT 10`, charts: [pivot()] },
      ];
      writeFileSync(pivotNb, JSON.stringify({ dbaser: 3, connection: 'local', cells: cells() }));
      writeFileSync(pivotUri.fsPath, JSON.stringify({ dashboard: 1, cards: ['muitas', 'poucas'].map((cell, i) => ({ id: cell, show: 'chart', notebook: 'pivo.dbnb', cell, chart: 'g1', x: i * 6, y: 0, w: 6, h: 8 })) }));
      const table = (n: number): string[][] => {
        const sum = (ok: (i: number) => boolean) => Array.from({ length: n }, (_, i) => i).filter(ok).reduce((a, b) => a + b, 0).toLocaleString('en-US');
        const line = (label: string, ok: (i: number) => boolean) => [label, ...[0, 1, 2].map((m) => sum((i) => ok(i) && i % 3 === m)), sum(ok)];
        return [line('café', (i) => i % 2 === 0), line('pão', (i) => i % 2 === 1), line('Total', () => true)];
      };
      const body = (x: S, id: string): string[][] => (card(x, id).pivot as string[][] ?? []).slice(-3);
      const run = (q: DashboardPanel, id = 'muitas') => q.run.cell('pivo.dbnb', id);

      let q = await open(pivotUri);
      s = await until(q, 'a tabela pequena e o aviso da cortada', (x) => card(x, 'poucas').pivot?.length > 0 && card(x, 'muitas').empty);
      assert.deepEqual(body(s, 'poucas'), table(10));
      assert.match(card(s, 'muitas').empty, /Load all.*Show anyway/);
      assert.deepEqual([card(s, 'muitas').pivot, run(q).shown!.result.rows.length, run(q).shown!.result.truncated], [[], 200, true]);
      const small = run(q, 'poucas').at;
      await q.receive({ type: 'card', id: 'muitas', message: { type: 'allRows' } });
      s = await until(q, 'a tabela com todas as linhas', (x) => card(x, 'muitas').pivot?.length > 0);
      assert.deepEqual(body(s, 'muitas'), table(500));
      assert.deepEqual([run(q).shown!.result.rows.length, run(q).shown!.result.truncated, run(q, 'poucas').at], [500, false, small], 'só a célula dela roda de novo');
      await q.receive({ type: 'refresh' });
      await q.run.settled();
      assert.equal(run(q).shown!.result.rows.length, 500, 'atualizar continua trazendo todas');
      assert.equal(q.document.isDirty, false, 'nada muda no arquivo do painel');
      q.panel.dispose();
      await waitFor('fechar o painel', () => !panelOf(pivotUri));

      // aberto de novo, volta ao limite; se o gráfico guarda "todas as linhas" no notebook, o painel aberto as busca quando ele é salvo
      q = await open(pivotUri);
      await until(q, 'o aviso de novo', (x) => card(x, 'muitas').empty);
      const pnb = await vscode.workspace.openNotebookDocument(vscode.Uri.file(pivotNb));
      const keep = new vscode.WorkspaceEdit();
      keep.set(pnb.uri, [vscode.NotebookEdit.updateCellMetadata(0, { ...pnb.cellAt(0).metadata, charts: [pivot({ allRows: true })] })]);
      assert.ok(await vscode.workspace.applyEdit(keep));
      await new Promise((r) => setTimeout(r, 300));
      assert.deepEqual([q.run.busy, run(q).shown!.result.rows.length], [false, 200], 'como qualquer consulta do painel, espera o notebook ser salvo');
      assert.ok(await pnb.save());
      s = await until(q, 'a tabela inteira pela escolha guardada', (x) => card(x, 'muitas').pivot?.length > 0);
      assert.deepEqual(body(s, 'muitas'), table(500));
      assert.deepEqual((JSON.parse(readFileSync(pivotNb, 'utf8')) as S).cells[0].charts, [pivot({ allRows: true })]);
      await q.run.settled();
      q.panel.dispose();
      await waitFor('fechar o painel', () => !panelOf(pivotUri));
      q = await open(pivotUri);
      s = await until(q, 'a tabela inteira logo ao abrir', (x) => card(x, 'muitas').pivot?.length > 0);
      assert.deepEqual([body(s, 'muitas'), run(q).shown!.result.truncated], [table(500), false]);
      q.panel.dispose();
      step('tabela dinâmica: não soma um resultado cortado; Carregar tudo traz as linhas que faltam, só naquela célula, e a escolha guardada no notebook vale ao abrir');
    }

    // ---- outra versão do arquivo (Git) ----
    const provider = vscode.workspace.registerFileSystemProvider('outro', {
      onDidChangeFile: new vscode.EventEmitter<vscode.FileChangeEvent[]>().event,
      watch: () => ({ dispose: () => undefined }), stat: () => ({ type: vscode.FileType.File, ctime: 0, mtime: 0, size: good.length }), readDirectory: () => [], createDirectory: () => undefined,
      readFile: () => new TextEncoder().encode(good), writeFile: () => undefined, delete: () => undefined, rename: () => undefined,
    });
    const old = await open(uri.with({ scheme: 'outro' }));
    await until(old, 'recusar', (x) => /only runs from its file/.test(x.problem ?? ''));
    assert.equal(old.run.busy, false);
    provider.dispose();
    await vscode.commands.executeCommand('vscode.diff', uri, vscode.Uri.file(other));
    const tab = await waitFor('a comparação', () => vscode.window.tabGroups.activeTabGroup.activeTab);
    assert.ok(tab.input instanceof vscode.TabInputTextDiff, 'comparar dois painéis mostra o texto deles');
    step('outra versão do arquivo (Git): não executa nada, e a comparação é de texto');

    // ---- fechar solta as sessões ----
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await waitFor('fechar', () => dashboards.list().length === 0);
    const lanes = () => [...(manager as unknown as { live: Map<string, unknown> }).live.keys()].filter((k) => k.includes('dashboard-'));
    await waitFor(`fechar as sessões paralelas (${lanes().join(', ')})`, () => lanes().length === 0, 5000);
    db.close();
    await manager.disconnect(loja.id); // a sessão normal da conexão: quem abriu foi a exportação
    await waitFor('soltar o arquivo do banco', () => { try { rmSync(sqlite); return true; } catch { return false; } }, 5000);
    assert.deepEqual(errors, []);
    step('fechar o painel fecha as sessões dele');
  } finally {
    Object.assign(win, { showQuickPick, showInputBox, showSaveDialog, showOpenDialog, showErrorMessage, showInformationMessage, showWarningMessage });
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* o VS Code ainda segura algum arquivo */ }
  }
}
