// De que célula vem cada dado, quando várias deixam o mesmo nome, e onde ficam os arquivos (`${workspaceFolder}`), DENTRO do VS Code
// (npm run test:pipeline-data). O caso relatado: uma célula Python lê o nó `pessoas`, acrescenta linhas e guarda em `pessoas`; o grafo não a
// ligava ao nó, e cada execução acrescentava as linhas de novo. Lançar uma exceção = teste falhou.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';
import pkg from '../../package.json';
import type { DbaserApi } from '../../src/extension/extension';

const step = (msg: string) => console.log(`  ✔ ${msg}`);

async function waitFor<T>(what: string, probe: () => T | undefined | false, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = probe();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timeout esperando: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const decode = (data: Uint8Array) => new TextDecoder().decode(data);
const items = (cell: vscode.NotebookCell) => cell.outputs.flatMap((o) => o.items);
const textOf = (cell: vscode.NotebookCell, mime: string) => items(cell).filter((i) => i.mime === mime).map((i) => decode(i.data)).join('\n');
const plain = (cell: vscode.NotebookCell) => textOf(cell, 'text/plain');
const stdout = (cell: vscode.NotebookCell) => textOf(cell, 'application/vnd.code.notebook.stdout').trim();
const errorOf = (cell: vscode.NotebookCell) => textOf(cell, 'application/vnd.code.notebook.error');
/** O primeiro valor da grade da célula. */
const first = (cell: vscode.NotebookCell) => {
  const grid = items(cell).find((i) => i.mime === 'application/x-dbaser-result');
  if (!grid) throw new Error(`sem grade na célula ${cell.index}: ${errorOf(cell)}`);
  return Number((JSON.parse(decode(grid.data)) as { message: { result: { rows: unknown[][] } } }).message.result.rows[0]![0]);
};

/** Com ou sem pandas: junta linhas (dicts) a uma tabela. */
const HELPER = `try:
    import pandas as pd
    def junta(tabela, linhas):
        return pd.concat([tabela, pd.DataFrame(linhas)], ignore_index=True)
except ImportError:
    def junta(tabela, linhas):
        return list(tabela) + linhas
novos = [{"id": 5, "nome": "Maria"}, {"id": 6, "nome": "Aiden"}]
`;

export async function run(): Promise<void> {
  const id = `${pkg.publisher}.${pkg.name}`;
  const api = (await vscode.extensions.getExtension(id)!.activate()) as DbaserApi;
  const root = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
  const dir = join(root, 'analises', 'notebooks');
  mkdirSync(dir, { recursive: true });
  const python = process.env.DBASER_TEST_PYTHON;
  if (python) await vscode.workspace.getConfiguration('dbaser').update('python.path', python, vscode.ConfigurationTarget.Global);

  const rh = await api.manager.add({ name: 'rh', kind: 'sqlite', options: { path: join(root, 'rh.sqlite') } });
  await api.runSql(rh.id, "CREATE TABLE pessoa(id INTEGER PRIMARY KEY, nome TEXT); INSERT INTO pessoa VALUES (1, 'Kristi'), (2, 'Sophia'), (3, 'Peter'), (4, 'Zebi');");
  const PESSOAS = { type: 'code', language: 'sql', name: 'pessoas', connection: { id: rh.id, name: 'rh' }, source: 'SELECT id, nome FROM pessoa' };
  const sql = (name: string, source: string) => ({ type: 'code', language: 'sql', name, source });
  const py = (name: string, source: string) => ({ type: 'code', language: 'python', name, source });
  const write = (name: string, source: string) => ({ type: 'code', language: 'dbaser-write', name, source });

  const open = async (name: string, cells: object[]) => {
    const file = join(dir, `${name}.dbnb`);
    writeFileSync(file, JSON.stringify({ dbaser: 2, connection: 'local', cells }));
    const nb = await vscode.workspace.openNotebookDocument(vscode.Uri.file(file));
    await vscode.window.showNotebookDocument(nb);
    await vscode.commands.executeCommand('notebook.selectKernel', { id: api.notebooks.controllerId('local'), extension: id });
    await waitFor('kernel Local escolhido', () => api.notebooks.selectedFor(nb) === 'local');
    return nb;
  };
  const close = () => vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
  /** Executa as células [start, end) e espera; por padrão todas têm que dar certo. */
  const runCells = async (nb: vscode.NotebookDocument, start = 0, end = nb.cellCount, ok = true) => {
    const before = Date.now();
    await vscode.commands.executeCommand('notebook.cell.execute', { ranges: [{ start, end }], document: nb.uri });
    for (const cell of nb.getCells().slice(start, end)) {
      await waitFor(`célula ${cell.index} terminar`, () => (cell.executionSummary?.timing?.endTime ?? 0) >= before || nb.getCells().some((c) => c.executionSummary?.success === false && (c.executionSummary.timing?.endTime ?? 0) >= before));
      if (ok) assert.equal(cell.executionSummary?.success, true, `célula ${cell.index}: ${nb.getCells().map(errorOf).filter(Boolean).join(' | ')}`);
    }
  };
  const edges = (nb: vscode.NotebookDocument) => {
    const g = api.notebooks.graphOf(nb);
    const index = (node: string) => g.nodes.find((n) => n.id === node)!.index;
    return g.edges.map((e) => `${index(e.from)}>${index(e.to)}`).sort();
  };
  const rowsIn = (nb: vscode.NotebookDocument) => api.notebooks.graphOf(nb).nodes.map((n) => n.rows);
  const replace = async (cell: vscode.NotebookCell, text: string) => {
    const edit = new vscode.WorkspaceEdit();
    edit.replace(cell.document.uri, new vscode.Range(0, 0, cell.document.lineCount, 0), text);
    assert.ok(await vscode.workspace.applyEdit(edit));
  };

  // ---------------------------------------------------------------------------------------------------------------
  // 1. Uma célula Python lê um nó e guarda o resultado com o mesmo nome
  // ---------------------------------------------------------------------------------------------------------------
  {
    const nb = await open('mesmo-nome', [
      PESSOAS,
      sql('antes', 'SELECT count(*) AS n FROM pessoas'),
      py('acrescenta', `${HELPER}pessoas = junta(pessoas, novos)\npessoas`),
      sql('depois', 'SELECT count(*) AS n FROM pessoas'),
      py('conta', 'print(len(pessoas), len(dbaser.table("pessoas")), int(dbaser.sql("SELECT count(*) AS n FROM pessoas")["n"][0]))'),
      write('exporta', 'from: pessoas\nfile: ${workspaceFolder}/saida/pessoas.csv'),
    ]);
    const saved = join(root, 'saida', 'pessoas.csv');
    const lines = () => readFileSync(saved, 'utf8').trim().split(/\r?\n/).length - 1;
    // quem lê `pessoas` antes da célula que o muda recebe o da consulta; quem lê depois, o mudado
    const EDGES = ['0>1', '0>2', '2>3', '2>4', '2>5'];
    assert.deepEqual(edges(nb), EDGES, 'o grafo já liga as células antes de executar');
    const [, antes, acrescenta, depois, conta, exporta] = nb.getCells() as vscode.NotebookCell[];
    for (const time of [1, 2, 3]) {
      await runCells(nb);
      assert.deepEqual([first(antes!), first(depois!), stdout(conta!), lines()], [4, 6, '6 6 6', 6], `execução ${time}`);
      assert.deepEqual(edges(nb), EDGES);
      assert.deepEqual(rowsIn(nb), [4, 1, 6, 1, undefined, 6], 'cada nó mostra as linhas dele');
    }
    assert.ok(api.notebooks.graphOf(nb).nodes.every((n) => !n.stale));
    step('célula Python que lê um nó e reatribui o mesmo nome: ligada no grafo, e repetir a execução dá o mesmo resultado');

    // uma célula de cada vez, fora de ordem: cada uma continua lendo o que vem antes dela
    await runCells(nb, 2, 3);
    await runCells(nb, 1, 2);
    await runCells(nb, 4, 5);
    await runCells(nb, 5, 6);
    await runCells(nb, 3, 4);
    await runCells(nb, 1, 2);
    assert.deepEqual([first(antes!), first(depois!), stdout(conta!), lines()], [4, 6, '6 6 6', 6]);
    step('executar uma célula sozinha, fora de ordem: a de antes lê o original e a de depois, o mudado');

    // o resultado gravado diz onde o arquivo ficou; o grafo e a barra de status mostram o arquivo
    assert.match(plain(exporta!), /^pessoas written to \$\{workspaceFolder\}\/saida\/pessoas\.csv: 6 rows \(file overwritten, \d+ ms\)\.\n/);
    assert.equal(plain(exporta!).split('\n')[1]!.toLowerCase(), saved.toLowerCase());
    const bar = await (api.notebooks as unknown as { statusItems(c: vscode.NotebookCell): Promise<vscode.NotebookCellStatusBarItem[]> }).statusItems(exporta!);
    const target = bar.find((i) => i.text === '$(file) pessoas.csv');
    assert.equal(String(target?.tooltip).toLowerCase(), saved.toLowerCase());
    step('célula de gravação com ${workspaceFolder}: grava na pasta do projeto e a saída diz o caminho inteiro');

    // mudar no lugar (sem reatribuir) também parte sempre do nó
    await replace(acrescenta!, 'try:\n    pessoas["dobro"] = pessoas["id"] * 2\n    print(int(pessoas["dobro"].sum()))\n    pessoas["id"] = pessoas["id"] * 2\nexcept TypeError:\n    print(20)');
    await runCells(nb, 2, 3);
    const once = stdout(acrescenta!);
    await runCells(nb, 2, 3);
    await runCells(nb, 2, 3);
    assert.deepEqual([once, stdout(acrescenta!)], ['20', '20']);
    step('célula Python que muda o nó no lugar: repetir não acumula');

    // o processo reiniciado leva o que ela tinha mudado: a de depois usa o que sobrou e diz isso
    await replace(acrescenta!, `${HELPER}pessoas = junta(pessoas, novos)\npessoas`);
    await runCells(nb, 0, 3);
    await api.notebooks.session(nb).restartPython();
    await runCells(nb, 3, 4);
    assert.equal(first(depois!), 4);
    assert.match(plain(depois!), /pessoas is used without the changes of cell 3: run that cell first to include them\./);
    await runCells(nb, 2, 4);
    assert.equal(first(depois!), 6);
    assert.doesNotMatch(plain(depois!), /without the changes/);
    step('Python reiniciado: a célula de depois avisa que usa o nó sem as mudanças; executar de novo as inclui');

    // renomear o nó acompanha nas duas pontas
    await api.notebooks.renameNodeTo(nb.cellAt(0), 'gente');
    assert.match(acrescenta!.document.getText(), /gente = junta\(gente, novos\)/);
    assert.match(exporta!.document.getText(), /^from: gente$/m);
    assert.deepEqual(edges(nb), EDGES);
    await replace(conta!, 'print(len(gente), len(dbaser.table("gente")))'); // o SQL dentro de uma string não acompanha
    await runCells(nb, 1, 2);
    await runCells(nb, 3, 6);
    assert.deepEqual([first(antes!), first(depois!), stdout(conta!), lines()], [4, 6, '6 6', 6]);
    await runCells(nb);
    assert.deepEqual([first(antes!), first(depois!), stdout(conta!), lines()], [4, 6, '6 6', 6]);
    step('renomear o nó: o original e a versão mudada passam a usar o nome novo');
    await close();
  }

  // ---------------------------------------------------------------------------------------------------------------
  // 2. Com outro nome (o do notebook relatado), e o que uma célula lê pelo nome sem ninguém ter copiado para o DuckDB
  // ---------------------------------------------------------------------------------------------------------------
  {
    const nb = await open('outro-nome', [
      PESSOAS,
      py('acrescenta', `${HELPER}todas = junta(pessoas, novos)\ntodas`),
      py('le', 'print(len(dbaser.table("todas")), len(dbaser.table("pessoas")), dbaser.write("todas", file="${workspaceFolder}/saida/todas.json")["rows"])'),
      sql('duas', 'CREATE OR REPLACE TABLE jovens AS SELECT * FROM pessoas WHERE id < 3; CREATE OR REPLACE TABLE velhas AS SELECT * FROM pessoas WHERE id >= 3;'),
      sql('usa', 'SELECT (SELECT count(*) FROM jovens) * 10 + (SELECT count(*) FROM velhas) AS n'),
    ]);
    for (const time of [1, 2]) {
      await runCells(nb);
      assert.equal(stdout(nb.cellAt(2)), '6 4 6', `execução ${time}`);
      assert.equal(first(nb.cellAt(4)), 22);
    }
    assert.ok(existsSync(join(root, 'saida', 'todas.json')));
    assert.deepEqual(edges(nb), ['0>1', '0>2', '0>3', '1>2', '3>4']);
    step('dbaser.table() e dbaser.write() leem uma tabela que só existe no Python; as várias tabelas de uma célula Local servem às outras');
    await close();
  }

  // o nó volta a ser o da consulta para uma célula Python de antes, e a que o muda ainda não rodou de novo
  {
    const nb = await open('voltou', [
      PESSOAS,
      py('espia', 'print(len(pessoas))'),
      py('acrescenta', `${HELPER}pessoas = junta(pessoas, novos)`),
      sql('depois', 'SELECT count(*) AS n FROM pessoas'),
    ]);
    for (const time of [1, 2]) {
      await runCells(nb);
      assert.deepEqual([stdout(nb.cellAt(1)), first(nb.cellAt(3))], ['4', 6], `execução ${time}`);
    }
    await runCells(nb, 0, 2);
    assert.deepEqual(edges(nb), ['0>1', '0>2', '2>3'], 'a ligação não some');
    assert.equal(api.notebooks.graphOf(nb).nodes[3]!.stale, true);
    await runCells(nb, 3, 4);
    assert.equal(first(nb.cellAt(3)), 4);
    assert.match(plain(nb.cellAt(3)), /without the changes of cell 3/);
    await runCells(nb, 2, 4);
    assert.equal(first(nb.cellAt(3)), 6);
    step('repetir só as primeiras células: a célula Python de antes lê o original, e a de depois avisa até a que muda rodar de novo');
    await close();
  }

  // ---------------------------------------------------------------------------------------------------------------
  // 3. Os caminhos: COPY, leitura, dbaser.sql, a célula de gravação nova e o autocomplete de `file:`
  // ---------------------------------------------------------------------------------------------------------------
  {
    mkdirSync(join(root, 'dados'), { recursive: true });
    writeFileSync(join(root, 'dados', 'cidades.csv'), 'cidade\nNatal\nRecife\n');
    writeFileSync(join(root, 'dados', 'leia.md'), '');
    writeFileSync(join(dir, 'local.csv'), 'cidade\nOlinda\n');
    const nb = await open('caminhos', [
      sql('cidades', "SELECT * FROM read_csv('${workspaceFolder}/dados/cidades.csv')"),
      sql('perto', "SELECT count(*) AS n FROM read_csv('local.csv')"),
      sql('copia', "COPY cidades TO '${workspaceFolder}/saida/novas/cidades.parquet' (FORMAT parquet)"),
      py('volta', 'print(int(dbaser.sql("SELECT count(*) AS n FROM \'${workspaceFolder}/saida/novas/cidades.parquet\'")["n"][0]))'),
    ]);
    await runCells(nb);
    assert.equal(first(nb.cellAt(1)), 1, 'caminho relativo continua partindo da pasta do notebook');
    assert.equal(stdout(nb.cellAt(3)), '2');
    assert.ok(existsSync(join(root, 'saida', 'novas', 'cidades.parquet')));
    step('${workspaceFolder} em read_csv, COPY ... TO e dbaser.sql(); o relativo continua sendo da pasta do notebook');

    const win = vscode.window as unknown as Record<string, unknown>;
    const { showQuickPick, showSaveDialog } = win;
    /** O texto da célula de gravação que nasce quando a pessoa escolhe este arquivo. */
    const created = async (file: string) => {
      win.showQuickPick = async (list: (vscode.QuickPickItem & { value: unknown })[]) => list.find((i) => i.value === 'file');
      win.showSaveDialog = async () => vscode.Uri.file(file);
      const before = nb.cellCount;
      await vscode.commands.executeCommand('dbaser.notebook.addWriteCell', nb.cellAt(0));
      await waitFor('célula de gravação inserida', () => nb.cellCount === before + 1);
      return nb.cellAt(1).document.getText();
    };
    try {
      assert.match(await created(join(root, 'saida', 'cidades.csv')), /^# .*\$\{workspaceFolder\} is the project folder.*\nfrom: cidades\nfile: \$\{workspaceFolder\}\/saida\/cidades\.csv\nmode: overwrite/);
      assert.match(await created(join(dir, 'com espaço.csv')), /^file: "\$\{workspaceFolder\}\/analises\/notebooks\/com espaço\.csv"$/m, 'também na pasta do notebook');
      const outside = join(root, '..', 'fora.csv');
      assert.ok((await created(outside)).toLowerCase().includes(`file: ${outside.toLowerCase()}\n`), 'fora do projeto: o caminho inteiro');
    } finally {
      Object.assign(win, { showQuickPick, showSaveDialog });
    }
    await runCells(nb, 2, 4);
    assert.ok(existsSync(join(root, 'saida', 'cidades.csv')) && existsSync(join(dir, 'com espaço.csv')));
    step('a célula de gravação nasce com ${workspaceFolder}/... quando o arquivo fica no projeto, e com o caminho inteiro fora dele');

    const cell = nb.cellAt(1);
    /** O que o DBaser sugere no fim de `file: <typed>`, e como a linha fica ao aceitar a primeira sugestão. */
    const offered = async (typed: string) => {
      await replace(cell, `from: cidades\nfile: ${typed}`);
      const end = new vscode.Position(1, `file: ${typed}`.length);
      const list = await vscode.commands.executeCommand<vscode.CompletionList>('vscode.executeCompletionItemProvider', cell.document.uri, end);
      const mine = list.items.filter((i) => i.kind === vscode.CompletionItemKind.Folder || i.kind === vscode.CompletionItemKind.File).sort((a, b) => (a.sortText ?? '').localeCompare(b.sortText ?? ''));
      const label = (i: vscode.CompletionItem) => (typeof i.label === 'string' ? i.label : i.label.label);
      const range = mine[0]?.range as vscode.Range | undefined;
      return { labels: mine.map(label), accepted: mine[0] ? `file: ${typed}`.slice(0, range!.start.character) + label(mine[0]) : undefined };
    };
    assert.deepEqual((await offered('')).labels, ['${workspaceFolder}/', 'com espaço.csv', 'local.csv']);
    assert.equal((await offered('${wo')).accepted, 'file: ${workspaceFolder}/');
    assert.deepEqual((await offered('${workspaceFolder}/')).labels, ['analises/', 'dados/', 'saida/']);
    assert.deepEqual((await offered('"${workspaceFolder}/dados/')).labels, ['cidades.csv'], 'só os arquivos que dá para gravar');
    assert.equal((await offered('${workspaceFolder}/sai')).accepted, 'file: ${workspaceFolder}/analises/', 'troca só o último trecho');
    assert.deepEqual((await offered('nao-existe/')).labels, []);
    step('autocomplete de file:: a pasta do projeto, as pastas e os arquivos que dá para gravar');
    await close();
  }

  if (python) await vscode.workspace.getConfiguration('dbaser').update('python.path', undefined, vscode.ConfigurationTarget.Global);
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await api.manager.remove(rh.id);
  rmSync(join(root, 'saida'), { recursive: true, force: true });
  console.log('Dados do pipeline OK');
}
