// Arquivos de dados abertos com o DBaser a partir do Explorer, DENTRO do VS Code (npm run test:files): o editor mostra o arquivo sem criar
// conexão, filtra e ordena, relê quando o arquivo muda no disco, troca de planilha no Excel, explica arquivo vazio, ilegível ou apagado, e
// solta tudo ao fechar. Um banco (SQLite, DuckDB) vai para a conexão dele, criada se não existe. Exceção lançada = teste falhou.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as vscode from 'vscode';
import pkg from '../../package.json';
import { writeExport } from '../../src/core/exportFile';
import { duckdbFactory, FILE_EXTENSIONS } from '../../src/drivers/duckdb';
import { DATABASE_EXTENSIONS } from '../../src/extension/databaseFiles';
import type { DbaserApi } from '../../src/extension/extension';
import { FileEditors } from '../../src/extension/fileEditor';
import { workbook } from '../workbook';

const step = (msg: string) => console.log(`  ✔ ${msg}`);

async function waitFor(what: string, probe: () => unknown, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await probe())) {
    if (Date.now() > end) throw new Error(`Timeout esperando: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

export async function run(): Promise<void> {
  const api = (await vscode.extensions.getExtension(`${pkg.publisher}.${pkg.name}`)!.activate()) as DbaserApi;
  const { manager, fileEditors } = api;
  const dir = mkdtempSync(join(tmpdir(), 'dbaser-files-'));
  const uri = (name: string) => vscode.Uri.file(join(dir, name));
  const parquet = (name: string, columns: string[], rows: (string | number)[][]) =>
    writeExport({ columns: columns.map((c, i) => ({ name: c, type: typeof rows[0]![i] === 'number' ? 'INTEGER' : 'VARCHAR' })), rows }, 'parquet', join(dir, name));
  const fileOf = (name: string) => fileEditors.list().find((f) => f.uri.fsPath.toLowerCase() === uri(name).fsPath.toLowerCase());
  const open = async (name: string) => {
    await vscode.commands.executeCommand('dbaser.openFile', uri(name));
    await waitFor(`${name} abrir`, () => fileOf(name));
    const file = fileOf(name)!;
    return { file, tab: file.tab, state: await file.tab.settled() };
  };
  /** O texto da tela de erro de um arquivo que não abriu. */
  const refused = async (probe: () => ReturnType<typeof fileOf>) => {
    await waitFor('abrir com erro', () => probe()?.tab.rendered?.mode === 'error');
    return String((await probe()!.tab.test({ op: 'state' })).note);
  };
  const win = vscode.window as unknown as Record<string, unknown>;
  const { showQuickPick: pick, showErrorMessage: showError } = win;
  try {
    // ---- o manifesto cobre o que o driver lê ----
    const { customEditors, menus } = pkg.contributes;
    assert.equal(customEditors[0]!.viewType, FileEditors.viewType);
    assert.deepEqual(customEditors[0]!.selector.map((s) => s.filenamePattern).sort(), FILE_EXTENSIONS.map((e) => `*.${e}`).sort());
    const when = /=~ \/(.+)\/i/.exec(menus['explorer/context'][0]!.when)![1]!;
    assert.deepEqual([...FILE_EXTENSIONS, ...DATABASE_EXTENSIONS].filter((e) => !new RegExp(when, 'i').test(`.${e}`)), ['txt'], 'um .txt quase nunca é uma tabela: só no "Abrir Com…"');
    step('"Abrir com o DBaser" e "Abrir Com…" cobrem os formatos que o DBaser lê');

    // ---- Parquet: abre num editor do arquivo, só leitura, sem criar conexão ----
    await parquet('df_1.parquet', ['id', 'produto'], [[1, 'tv'], [2, 'pc'], [3, 'webcam']]);
    const first = await open('df_1.parquet');
    assert.deepEqual([first.state.columns, first.state.rows, first.state.shown[0]], [['id', 'produto'], 3, ['1', 'tv']]);
    assert.equal(first.state.editable, false);
    const active = vscode.window.tabGroups.activeTabGroup.activeTab!;
    assert.ok(active.input instanceof vscode.TabInputCustom && active.input.viewType === FileEditors.viewType, 'é um editor do arquivo');
    assert.equal(active.label, 'df_1.parquet');
    assert.equal(manager.list().length, 0, 'nenhuma conexão nova na lista');
    assert.equal(manager.isEphemeral(first.file.connectionId), true);
    let s = await first.tab.test({ op: 'filter', text: 'id > 1' }, 'reply');
    assert.equal(s.rows, 2);
    s = await first.tab.test({ op: 'sort', col: 'produto' }, 'reply');
    assert.deepEqual(s.shown.map((r: string[]) => r[1]), ['pc', 'webcam']);
    await vscode.commands.executeCommand('dbaser.openFile', uri('df_1.parquet'));
    assert.equal(fileEditors.list().length, 1, 'abrir de novo traz a mesma aba');
    step('Parquet: abre num editor do arquivo, com filtro e ordem, só leitura e sem criar conexão');

    // ---- o arquivo mudou no disco (o notebook gravou de novo), com uma coluna a mais ----
    await parquet('df_1.parquet', ['id', 'produto', 'preco'], [[1, 'tv', 120], [2, 'pc', 230], [3, 'webcam', 25], [4, 'mouse', 9]]);
    await waitFor('a aba reler', () => first.tab.lastMessage?.result.columns.length === 3);
    s = await first.tab.test({ op: 'state' });
    assert.deepEqual(s.columns, ['id', 'produto', 'preco']);
    assert.deepEqual(s.shown.map((r: string[]) => r[1]), ['mouse', 'pc', 'webcam'], 'o filtro e a ordem continuam');
    assert.equal(s.filter, 'id > 1');
    step('o arquivo mudou no disco: a aba relê (inclusive colunas novas), com o mesmo filtro e a mesma ordem');

    // ---- apagado e gravado de novo ----
    rmSync(join(dir, 'df_1.parquet'));
    await waitFor('avisar que sumiu', async () => /no longer exists/.test((await first.tab.test({ op: 'state' })).note));
    await parquet('df_1.parquet', ['id', 'produto'], [[7, 'cabo']]);
    await waitFor('voltar', () => first.tab.lastMessage?.result.rows.length === 1);
    step('arquivo apagado: diz que não existe mais; quando volta, a aba volta');

    // ---- nome com caracteres de glob; vários de uma vez, com um que não é de dados no meio ----
    writeFileSync(join(dir, 'vendas [1] {x}.csv'), 'dia;total\n2026-01-02;10\n');
    writeFileSync(join(dir, 'log.jsonl'), '{"a":1}\n{"a":2}\n');
    writeFileSync(join(dir, 'leia.md'), '# nada');
    await vscode.commands.executeCommand('dbaser.openFile', uri('log.jsonl'), [uri('log.jsonl'), uri('leia.md'), uri('vendas [1] {x}.csv')]);
    await waitFor('os dois abrirem', () => fileOf('log.jsonl') && fileOf('vendas [1] {x}.csv'));
    assert.equal(fileEditors.list().length, 3);
    const csv = fileOf('vendas [1] {x}.csv')!;
    assert.deepEqual((await csv.tab.settled()).columns, ['dia', 'total']);
    writeFileSync(join(dir, 'vendas [1] {x}.csv'), 'dia;total\n2026-01-02;10\n2026-01-03;20\n');
    await waitFor('reler o CSV', () => csv.tab.lastMessage?.result.rows.length === 2);
    step('vários arquivos de uma vez (o que não é de dados fica de fora); nome com [ ] { } também é vigiado');

    // ---- vazio e ilegível: explica ----
    writeFileSync(join(dir, 'vazio.csv'), '');
    await vscode.commands.executeCommand('dbaser.openFile', uri('vazio.csv'));
    assert.match(await refused(() => fileOf('vazio.csv')), /vazio\.csv is empty/);
    writeFileSync(join(dir, 'ruim.parquet'), 'isto não é parquet');
    await vscode.commands.executeCommand('dbaser.openFile', uri('ruim.parquet'));
    assert.match(await refused(() => fileOf('ruim.parquet')), /Failed to open ruim\.parquet/);
    await parquet('ruim.parquet', ['id'], [[1]]);
    await waitFor('abrir depois de consertado', () => fileOf('ruim.parquet')!.tab.lastMessage?.result.rows.length === 1);
    step('arquivo vazio ou ilegível: a aba diz por que, e abre sozinha quando ele é gravado direito');

    // ---- a versão do Git de um arquivo não é o arquivo do disco ----
    const other = vscode.workspace.registerFileSystemProvider('outro', {
      onDidChangeFile: new vscode.EventEmitter<vscode.FileChangeEvent[]>().event,
      watch: () => ({ dispose: () => undefined }),
      stat: () => ({ type: vscode.FileType.File, ctime: 0, mtime: 0, size: 3 }),
      readDirectory: () => [],
      createDirectory: () => undefined,
      readFile: () => new Uint8Array([1, 2, 3]),
      writeFile: () => undefined,
      delete: () => undefined,
      rename: () => undefined,
    });
    const old = uri('df_1.parquet').with({ scheme: 'outro' });
    await vscode.commands.executeCommand('vscode.openWith', old, FileEditors.viewType);
    await waitFor('abrir a outra versão', () => fileEditors.list().some((f) => f.uri.scheme === 'outro'));
    assert.match(await refused(() => fileEditors.list().find((f) => f.uri.scheme === 'outro')), /not other versions of them/);
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    other.dispose();
    step('outra versão do arquivo (Git): recusa, em vez de mostrar a do disco no lugar dela');

    // ---- Excel com várias planilhas ----
    writeFileSync(join(dir, 'Vendas 2026.xlsx'), workbook([
      { name: 'Resumo', rows: [['mes', 'total'], ['jan', 10], ['fev', 20]] },
      { name: 'Abril', rows: [['cliente'], ['Ana']] },
    ]));
    const book = await open('Vendas 2026.xlsx');
    if (/excel/i.test(book.state.note) && book.file.sheets.length === 0) {
      console.log(`  ↷ Excel pulado: ${book.state.note}`); // a extensão "excel" do DuckDB é baixada na primeira vez
    } else {
      assert.deepEqual(book.state.columns, ['mes', 'total'], 'a primeira da pasta de trabalho, não a primeira em ordem alfabética');
      assert.match(book.state.note, /Sheet 1 of 2/);
      let offered: { label: string; description?: string }[] = [];
      win.showQuickPick = async (items: { label: string; description?: string }[]) => ((offered = items), items[1]);
      await book.tab.test({ op: 'filter', text: "mes = 'jan'" }, 'reply');
      await vscode.commands.executeCommand('dbaser.chooseSheet', uri('Vendas 2026.xlsx'));
      assert.deepEqual(offered.map((o) => [o.label, o.description]), [['Resumo', 'open now'], ['Abril', undefined]]);
      s = await book.tab.test({ op: 'state' });
      assert.deepEqual([s.columns, s.shown, s.filter], [['cliente'], [['Ana']], ''], 'outra planilha: sem o filtro da anterior');
      step('Excel: abre na primeira planilha e troca pelo botão');
    }

    // ---- fechar solta a conexão e o arquivo ----
    const ids = fileEditors.list().map((f) => f.connectionId);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await waitFor('soltar as conexões', () => fileEditors.list().length === 0 && ids.every((id) => !manager.isEphemeral(id)));
    for (const f of readdirSync(dir)) rmSync(join(dir, f)); // no Windows, um arquivo ainda aberto daria erro aqui
    step('fechar a aba solta a conexão temporária e o arquivo');

    // ---- bancos: vão para a conexão ----
    const errors: string[] = [];
    win.showErrorMessage = async (message: string) => void errors.push(message);
    const openFiles = (...names: string[]) => vscode.commands.executeCommand('dbaser.openFile', uri(names[0]!), names.map(uri));
    const names = () => manager.list().map((c) => `${c.kind}:${c.name}`);
    const selected = () => api.treeView.selection.map((el) => (el.type === 'connection' ? el.config.name : el.type));
    const db = new DatabaseSync(join(dir, 'loja.db'));
    db.exec("CREATE TABLE cliente(id INTEGER PRIMARY KEY, nome TEXT); INSERT INTO cliente VALUES (1, 'Ana')");
    db.close();
    await openFiles('loja.db');
    assert.deepEqual([names(), errors], [['sqlite:loja.db'], []]);
    const loja = manager.list()[0]!;
    assert.deepEqual(loja.options, { path: uri('loja.db').fsPath });
    assert.equal(manager.status(loja.id), 'connected');
    await waitFor('selecionar na árvore', () => selected().join() === 'loja.db');
    assert.equal(api.treeView.visible, true, 'a barra do DBaser abre');
    assert.deepEqual((await api.runSql(loja.id, 'SELECT nome FROM cliente'))?.rows, [['Ana']]);
    assert.equal(fileEditors.list().length, 0, 'não abre na grade');
    step('SQLite: cria a conexão com o nome do arquivo, conecta e a mostra na árvore');

    writeFileSync(join(dir, 'novo.sqlite'), '');
    await openFiles('novo.sqlite');
    await waitFor('selecionar a nova', () => selected().join() === 'novo.sqlite');
    await manager.update(loja.id, { name: 'Minha loja' }); // também desconecta
    await vscode.commands.executeCommand('workbench.view.explorer');
    await waitFor('esconder a árvore', () => !api.treeView.visible);
    await openFiles('loja.db');
    assert.deepEqual(names(), ['sqlite:Minha loja', 'sqlite:novo.sqlite'], 'não cria outra');
    assert.equal(manager.status(loja.id), 'connected');
    await waitFor('selecionar a que já existe', () => selected().join() === 'Minha loja' && api.treeView.visible);
    step('já existe conexão com o arquivo: vai para ela (com o Explorer na frente) e conecta, sem criar outra');

    const duck = duckdbFactory.create({ id: 'x', name: 'x', kind: 'duckdb', options: { path: join(dir, 'vendas.db') } }, {});
    await duck.connect();
    await duck.execute('CREATE TABLE fato AS SELECT 1 AS n');
    await duck.disconnect();
    writeFileSync(join(dir, 'vazio.duckdb'), '');
    writeFileSync(join(dir, 'Thumbs.db'), 'não é um banco de dados');
    await parquet('df_1.parquet', ['id'], [[1]]);
    await openFiles('Thumbs.db', 'vendas.db', 'vazio.duckdb', 'df_1.parquet', 'novo.sqlite', 'sumiu.db');
    assert.deepEqual(names(), ['sqlite:Minha loja', 'sqlite:novo.sqlite', 'duckdb:vendas.db']);
    assert.deepEqual(errors, ['Thumbs.db is not a SQLite or DuckDB database (or it is encrypted).', 'vazio.duckdb is empty.', 'sumiu.db no longer exists.']);
    assert.ok(manager.list().every((c) => manager.status(c.id) === 'connected'));
    await waitFor('o Parquet abrir na grade', () => fileOf('df_1.parquet'));
    await openFiles('vendas.db'); // o DuckDB não abre duas vezes o mesmo arquivo: com a conexão aberta, nem o começo dele se lê
    assert.deepEqual([manager.list().length, errors.length], [3, 3]);
    step('DuckDB num .db pelo conteúdo; vários de uma vez, com o que não é banco explicado e o arquivo de dados na grade');

    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await waitFor('fechar o Parquet', () => fileEditors.list().length === 0);
  } finally {
    Object.assign(win, { showQuickPick: pick, showErrorMessage: showError });
    for (const c of manager.list()) await manager.remove(c.id); // um banco ainda aberto não deixaria apagar a pasta, e esconderia o erro do teste
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  console.log('Arquivos OK');
}
