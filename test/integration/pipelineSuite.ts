// Notebook como pipeline, DENTRO do host de extensões do VS Code (npm run test:pipeline): uma célula por conexão (SQLite e DuckDB),
// junção no motor Local, Python lendo e gravando nós, COPY para a pasta do notebook, leitura sob demanda, erros, interrupção,
// barra de status, renomear e trocar a conexão da célula. Lançar uma exceção = teste falhou.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import pkg from '../../package.json';
import type { DbaserApi } from '../../src/extension/extension';
import type { ObjectItem } from '../../src/extension/pipelineObjects';

const step = (msg: string) => console.log(`  ✔ ${msg}`);

async function waitFor<T>(what: string, probe: () => T | undefined | false, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = probe();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timeout esperando: ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const RESULT_MIME = 'application/x-dbaser-result';
const ERROR_MIME = 'application/vnd.code.notebook.error';
const STDOUT_MIME = 'application/vnd.code.notebook.stdout';
const decode = (data: Uint8Array) => new TextDecoder().decode(data);
const items = (cell: vscode.NotebookCell) => cell.outputs.flatMap((o) => o.items);
const stdout = (cell: vscode.NotebookCell) => items(cell).filter((i) => i.mime === STDOUT_MIME).map((i) => decode(i.data)).join('');
const plain = (cell: vscode.NotebookCell) => items(cell).filter((i) => i.mime === 'text/plain').map((i) => decode(i.data)).join('\n');
const errorOf = (cell: vscode.NotebookCell) => {
  const item = items(cell).find((i) => i.mime === ERROR_MIME);
  return item ? (JSON.parse(decode(item.data)) as { name: string; message: string; stack?: string }) : undefined;
};
/** As linhas da grade de uma saída (a última, por padrão). */
const grid = (cell: vscode.NotebookCell, index = -1) => {
  const outs = cell.outputs.filter((o) => o.items.some((i) => i.mime === RESULT_MIME));
  const out = outs.at(index);
  if (!out) throw new Error(`sem grade na célula ${cell.index}: ${items(cell).map((i) => i.mime).join(', ')} ${JSON.stringify(errorOf(cell))}`);
  const m = JSON.parse(decode(out.items.find((i) => i.mime === RESULT_MIME)!.data)) as { message: { result: { columns: { name: string }[]; rows: unknown[][] } } };
  return m.message.result;
};

/** Executa as células [start, end) e espera cada uma terminar (sucesso ou erro). */
async function runCells(nb: vscode.NotebookDocument, start: number, end: number, ms = 60_000): Promise<void> {
  const before = Date.now();
  await vscode.commands.executeCommand('notebook.cell.execute', { ranges: [{ start, end }], document: nb.uri });
  for (let i = start; i < end; i++) {
    const cell = nb.cellAt(i);
    if (cell.kind !== vscode.NotebookCellKind.Code) continue;
    await waitFor(`célula ${i} terminar`, () => cell.executionSummary?.success !== undefined && (cell.executionSummary.timing?.endTime ?? 0) >= before, ms).catch((e: Error) => {
      // quem falhou antes (a execução para no primeiro erro): diz qual e por quê
      const failed = nb.getCells().filter((c) => c.executionSummary?.success === false).map((c) => `célula ${c.index}: ${JSON.stringify(errorOf(c))}`);
      throw new Error(`${e.message}${failed.length ? ` — ${failed.join(' | ')}` : ''}`);
    });
  }
}

async function addCells(nb: vscode.NotebookDocument, cells: vscode.NotebookCellData[]): Promise<void> {
  const edit = new vscode.WorkspaceEdit();
  edit.set(nb.uri, [vscode.NotebookEdit.insertCells(nb.cellCount, cells)]);
  assert.ok(await vscode.workspace.applyEdit(edit));
}

const code = (source: string, language: string, metadata?: Record<string, unknown>) => {
  const c = new vscode.NotebookCellData(vscode.NotebookCellKind.Code, source, language);
  if (metadata) c.metadata = metadata;
  return c;
};

export async function run(): Promise<void> {
  const id = `${pkg.publisher}.${pkg.name}`;
  const api = (await vscode.extensions.getExtension(id)!.activate()) as DbaserApi;
  const dir = mkdtempSync(join(tmpdir(), 'dbaser-pipeline-'));
  const python = process.env.DBASER_TEST_PYTHON;
  if (python) await vscode.workspace.getConfiguration('dbaser').update('python.path', python, vscode.ConfigurationTarget.Global);
  step(`ativou; Python: ${python ?? 'o do PATH'}`);

  // duas fontes diferentes: clientes num SQLite, pedidos num DuckDB
  const loja = await api.manager.add({ name: 'loja', kind: 'sqlite', options: { path: join(dir, 'loja.sqlite') } });
  await api.runSql(loja.id, "CREATE TABLE cliente(id INTEGER PRIMARY KEY, nome TEXT); INSERT INTO cliente VALUES (1, 'Ana'), (2, 'Bia');");
  const vendas = await api.manager.add({ name: 'vendas', kind: 'duckdb', options: { path: join(dir, 'vendas.duckdb') } });
  await api.runSql(vendas.id, 'CREATE TABLE pedidos(cliente_id INTEGER, total DECIMAL(10,2)); INSERT INTO pedidos VALUES (1, 10.50), (1, 5.00), (2, 2.00);');

  // ---------------------------------------------------------------------------------------------------------------
  // 0. Notebook comum (v1: só SQL numa conexão): executar não dá nome às células, não muda o arquivo nem a versão
  // ---------------------------------------------------------------------------------------------------------------
  const plainFile = join(dir, 'comum.dbnb');
  writeFileSync(plainFile, JSON.stringify({ dbaser: 1, connection: { id: loja.id, name: 'loja' }, cells: [{ type: 'code', language: 'sql', source: 'SELECT count(*) AS n FROM cliente' }] }));
  const plain0 = await vscode.workspace.openNotebookDocument(vscode.Uri.file(plainFile));
  await vscode.window.showNotebookDocument(plain0);
  await waitFor('kernel da conexão escolhido', () => api.notebooks.selectedFor(plain0) === loja.id);
  await runCells(plain0, 0, 1);
  assert.equal(plain0.cellAt(0).executionSummary?.success, true, JSON.stringify(errorOf(plain0.cellAt(0))));
  assert.equal(plain0.cellAt(0).metadata.name, undefined);
  assert.equal(plain0.isDirty, false, 'executar um notebook comum não o deixa modificado');
  await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  assert.equal(JSON.parse(readFileSync(plainFile, 'utf8')).dbaser, 1);
  step('notebook comum (v1): executar não dá nome às células nem muda o arquivo');

  // ---------------------------------------------------------------------------------------------------------------
  // 1. Pipeline completo a partir de um arquivo .dbnb v2, kernel Local
  // ---------------------------------------------------------------------------------------------------------------
  const file = join(dir, 'relatorio.dbnb');
  writeFileSync(
    file,
    JSON.stringify({
      dbaser: 2,
      connection: 'local',
      cells: [
        { type: 'markdown', source: '# Vendas por cliente' },
        { type: 'code', language: 'sql', name: 'clientes', connection: { id: loja.id, name: 'loja' }, source: 'SELECT id, nome FROM cliente' },
        { type: 'code', language: 'sql', name: 'pedidos', connection: { id: 'outra-maquina', name: 'vendas' }, source: 'SELECT * FROM pedidos' },
        {
          type: 'code',
          language: 'sql',
          name: 'por_cliente',
          source: 'SELECT c.nome, sum(p.total) AS total FROM clientes c JOIN pedidos p ON p.cliente_id = c.id GROUP BY ALL ORDER BY c.nome',
        },
        {
          type: 'code',
          language: 'python',
          name: 'enriquecido',
          source: [
            'print("linhas", len(por_cliente))',
            'try:',
            '    import pandas as pd',
            '    saida = por_cliente.assign(dobro=por_cliente["total"].astype(float) * 2)',
            'except ImportError:',
            '    saida = [dict(r, dobro=float(r["total"]) * 2) for r in por_cliente]',
            'saida',
          ].join('\n'),
        },
        { type: 'code', language: 'sql', source: "COPY enriquecido TO 'saida/final.csv' (HEADER)" },
        { type: 'code', language: 'python', source: 'dbaser.sql("SELECT count(*) AS n FROM cliente", connection="loja")' },
      ],
    }),
  );
  const nb = await vscode.workspace.openNotebookDocument(vscode.Uri.file(file));
  await vscode.window.showNotebookDocument(nb);
  await vscode.commands.executeCommand('notebook.selectKernel', { id: api.notebooks.controllerId('local'), extension: id });
  await waitFor('kernel Local escolhido', () => api.notebooks.selectedFor(nb) === 'local');
  await runCells(nb, 1, nb.cellCount, 120_000);

  const [, clientes, pedidos, porCliente, enriquecido, exportar, contagem] = nb.getCells();
  for (const c of [clientes, pedidos, porCliente, enriquecido, exportar, contagem]) assert.equal(c!.executionSummary?.success, true, `célula ${c!.index}: ${JSON.stringify(errorOf(c!))}`);
  const session = api.notebooks.session(nb);
  assert.ok(session.has('clientes') && session.has('pedidos'), 'nós de outras conexões que outra célula usa ficam no pipeline');
  assert.deepEqual(grid(clientes!).rows, [[1, 'Ana'], [2, 'Bia']]);
  step('célula numa conexão salva (SQLite) e numa achada pelo nome (DuckDB, id de outra máquina); ambas guardadas no pipeline');

  assert.deepEqual(grid(porCliente!).rows, [['Ana', '15.50'], ['Bia', '2.00']]);
  assert.ok(session.has('por_cliente'));
  step('célula Local junta as duas fontes com SQL e vira o nó por_cliente');

  // autocomplete e Parameter Info em cada célula, com o SQL e os nomes da conexão DELA (há duas conexões SQL salvas e o motor Local)
  const suggest = async (cell: vscode.NotebookCell, after: string) => {
    const at = cell.document.positionAt(cell.document.getText().indexOf(after) + after.length);
    const list = await vscode.commands.executeCommand<vscode.CompletionList>('vscode.executeCompletionItemProvider', cell.document.uri, at, undefined, 2000);
    return list.items.map((i) => ({ label: typeof i.label === 'string' ? i.label : i.label.label, doc: i.documentation instanceof vscode.MarkdownString ? i.documentation.value : '' }));
  };
  const inSqlite = await suggest(clientes!, 'SELECT ');
  assert.ok(inSqlite.some((i) => i.label === 'nome'), 'coluna da tabela do SQLite');
  assert.match(inSqlite.find((i) => i.label === 'STRFTIME')!.doc, /STRFTIME\(\s*format,\s*date/);
  const inDuck = await suggest(pedidos!, 'SELECT * FROM ');
  assert.ok(inDuck.some((i) => i.label === 'pedidos') && inDuck.some((i) => i.label === 'READ_PARQUET'), inDuck.map((i) => i.label).join(', '));
  const inLocal = await suggest(porCliente!, ' FROM ');
  assert.ok(inLocal.some((i) => i.label === 'clientes') && inLocal.some((i) => i.label === 'por_cliente'), 'os nós do pipeline são as tabelas do motor Local');
  const sum = porCliente!.document.positionAt(porCliente!.document.getText().indexOf('sum(') + 4);
  const help = await vscode.commands.executeCommand<vscode.SignatureHelp>('vscode.executeSignatureHelpProvider', porCliente!.document.uri, sum);
  assert.equal(help.signatures[0]!.label, 'SUM([DISTINCT] number) → number');
  step('autocomplete e Parameter Info nas células: nomes e funções da conexão de cada uma, e os nós no motor Local');

  assert.equal(stdout(enriquecido!), 'linhas 2\n');
  const enr = grid(enriquecido!);
  assert.deepEqual(enr.columns.map((c) => c.name), ['nome', 'total', 'dobro']);
  assert.deepEqual(enr.rows.map((r) => [r[0], Number(r[2])]), [['Ana', 31], ['Bia', 4]]);
  step(`célula Python recebe o nó como ${session.has('enriquecido') ? 'tabela' : '?'}, imprime e devolve outra tabela (nó enriquecido)`);

  const csv = readFileSync(join(dir, 'saida', 'final.csv'), 'utf8').trim().split(/\r?\n/);
  assert.equal(csv[0], 'nome,total,dobro');
  assert.equal(csv.length, 3);
  step('COPY nó TO caminho relativo grava na pasta do notebook (criando a subpasta)');

  assert.deepEqual(grid(contagem!).rows.map((r) => Number(r[0])), [2]);
  step('dbaser.sql() no Python consulta uma conexão salva pelo nome');

  // a conexão da célula 2 foi achada pelo nome: o arquivo continua com a referência; os nomes novos (df_N) entram no arquivo ao salvar
  assert.match(String(exportar!.metadata.name), /^df_\d+$/);
  await nb.save();
  const saved = JSON.parse(readFileSync(file, 'utf8')) as { dbaser: number; connection: unknown; cells: { name?: string; connection?: unknown; language?: string }[] };
  assert.equal(saved.dbaser, 2);
  assert.equal(saved.connection, 'local');
  assert.deepEqual(saved.cells.filter((c) => c.language).map((c) => c.name), ['clientes', 'pedidos', 'por_cliente', 'enriquecido', exportar!.metadata.name, contagem!.metadata.name]);
  assert.deepEqual(saved.cells[1]!.connection, { id: loja.id, name: 'loja' });
  step('salvo como versão 2, com nome de cada nó, conexão de cada célula e kernel Local');

  // barra de status: nome do nó, onde roda, de quem depende
  const status = async (cell: vscode.NotebookCell) =>
    ((await (api.notebooks as unknown as { statusItems(c: vscode.NotebookCell): Promise<vscode.NotebookCellStatusBarItem[]> }).statusItems(cell)) ?? []).map((i) => i.text);
  assert.deepEqual(await status(clientes!), ['$(symbol-variable) clientes', '$(database) loja']);
  assert.deepEqual(await status(porCliente!), ['$(symbol-variable) por_cliente', '$(layers) Local', '$(arrow-left) clientes, pedidos']);
  const py = await status(enriquecido!);
  assert.match(py[1]!, /^\$\(symbol-namespace\) Python 3\.\d+/);
  assert.equal(py[2], '$(arrow-left) por_cliente');
  step('barra de status da célula: nó, conexão (ou Python com a versão) e dependências');

  // ---------------------------------------------------------------------------------------------------------------
  // 2. Leitura sob demanda, erros, renomear, trocar conexão, interromper
  // ---------------------------------------------------------------------------------------------------------------
  const nb2 = await api.notebooks.create(loja.id);
  const edit = new vscode.WorkspaceEdit();
  edit.set(nb2.uri, [vscode.NotebookEdit.replaceCells(new vscode.NotebookRange(0, 1), [code('SELECT * FROM cliente ORDER BY id', 'sql')])]);
  await vscode.workspace.applyEdit(edit);
  await runCells(nb2, 0, 1);
  assert.equal(nb2.cellAt(0).metadata.name, undefined, 'só SQL numa conexão: ainda não é pipeline');

  // a primeira célula Python liga o modo pipeline: todas as células ganham nome, em ordem (df_1 é a consulta)
  await addCells(nb2, [code('print(len(df_1))', 'python')]);
  await runCells(nb2, 1, 2);
  assert.equal(nb2.cellAt(0).metadata.name, 'df_1');
  assert.equal(nb2.cellAt(1).metadata.name, 'df_2');
  const s2 = api.notebooks.session(nb2);
  assert.equal(nb2.cellAt(1).executionSummary?.success, true, JSON.stringify(errorOf(nb2.cellAt(1))));
  assert.match(plain(nb2.cellAt(1)), /df_1 loaded from loja: 2 rows\./);
  assert.equal(stdout(nb2.cellAt(1)), '2\n');
  step('nó que é uma consulta só de leitura é lido sob demanda quando outra célula precisa dele (e a saída avisa)');

  await addCells(nb2, [code('x = 1', 'python', { name: 'nunca_rodou' }), code('SELECT * FROM nunca_rodou', 'sql', { connection: 'local' })]);
  await runCells(nb2, 3, 4);
  assert.equal(nb2.cellAt(3).executionSummary?.success, false);
  assert.match(errorOf(nb2.cellAt(3))!.message, /uses nunca_rodou, which has no result yet/);
  step('nó Python que nunca rodou: a célula que depende dele diz para executá-lo antes');

  await addCells(nb2, [code('1 / 0', 'python')]);
  await runCells(nb2, 4, 5);
  const err = errorOf(nb2.cellAt(4))!;
  assert.equal(err.name, 'ZeroDivisionError');
  assert.match(err.stack ?? '', /File "<df_\d+>", line 1/);
  step('erro no Python vira saída de erro com o traceback da célula');

  // renomear: a pessoa digita o nome novo; o resultado guardado acompanha
  const win = vscode.window as unknown as Record<string, unknown>;
  const original = { input: win.showInputBox, pick: win.showQuickPick };
  try {
    win.showInputBox = async (o: vscode.InputBoxOptions) => {
      assert.equal(o.value, 'df_1');
      assert.match(String(await o.validateInput?.('2x')), /letters, digits/);
      return 'clientes_loja';
    };
    await vscode.commands.executeCommand('dbaser.notebook.renameNode', nb2.cellAt(0).document.uri);
    await waitFor('nome novo', () => nb2.cellAt(0).metadata.name === 'clientes_loja');
    assert.ok(s2.has('clientes_loja') && !s2.has('df_1'));
    // trocar a conexão da célula: a lista oferece o padrão, o Local e as conexões
    win.showQuickPick = async (list: (vscode.QuickPickItem & { value: unknown })[]) => {
      assert.ok(list.some((i) => i.label.includes('vendas')));
      return list.find((i) => i.value === 'local');
    };
    await vscode.commands.executeCommand('dbaser.notebook.setCellConnection', nb2.cellAt(2).document.uri);
  } finally {
    win.showInputBox = original.input;
    win.showQuickPick = original.pick;
  }
  assert.equal(nb2.cellAt(2).metadata.connection, undefined, 'célula Python não tem conexão');
  await addCells(nb2, [code('SELECT count(*) AS n FROM clientes_loja', 'sql')]);
  win.showQuickPick = async (list: (vscode.QuickPickItem & { value: unknown })[]) => list.find((i) => i.value === 'local');
  try {
    await vscode.commands.executeCommand('dbaser.notebook.setCellConnection', nb2.cellAt(5).document.uri);
  } finally {
    win.showQuickPick = original.pick;
  }
  await waitFor('conexão Local na célula', () => nb2.cellAt(5).metadata.connection === 'local');
  await runCells(nb2, 5, 6);
  assert.deepEqual(grid(nb2.cellAt(5)).rows, [['2']]);
  step('renomear o nó leva o resultado junto; trocar a conexão da célula para Local');

  // interromper um laço Python: KeyboardInterrupt, e as variáveis continuam
  await addCells(nb2, [code('n = 0\nwhile True:\n    n += 1', 'python'), code('print(n > 0, len(clientes_loja))', 'python')]);
  const loop = nb2.cellAt(6);
  const started = Date.now();
  void vscode.commands.executeCommand('notebook.cell.execute', { ranges: [{ start: 6, end: 7 }], document: nb2.uri });
  await waitFor('laço rodando', () => loop.executionSummary === undefined || (loop.executionSummary.timing?.startTime ?? 0) >= started || undefined, 10_000).catch(() => undefined);
  await new Promise((r) => setTimeout(r, 1500));
  await vscode.commands.executeCommand('notebook.cell.cancelExecution', { ranges: [{ start: 6, end: 7 }], document: nb2.uri });
  await waitFor('laço interrompido', () => loop.executionSummary?.success === false, 15_000);
  assert.equal(errorOf(loop)?.name, 'KeyboardInterrupt');
  await runCells(nb2, 7, 8);
  assert.equal(stdout(nb2.cellAt(7)), 'True 2\n');
  step('interromper uma célula Python: KeyboardInterrupt e as variáveis continuam');

  // fechar o notebook descarta o DuckDB do notebook e o Python
  const localId = s2.localId;
  await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
  await waitFor('sessão descartada', () => !api.manager.isEphemeral(localId) || undefined, 10_000);
  step('fechar o notebook descarta o DuckDB local e o processo Python');

  // ---------------------------------------------------------------------------------------------------------------
  // 3. Grafo no painel, desatualizados, executar com o que vem antes, gravar em tabela, renomear com referências, parar no erro
  // ---------------------------------------------------------------------------------------------------------------
  await vscode.window.showNotebookDocument(nb);
  await waitFor('o grafo segue o notebook ativo', () => api.pipelineView.current === nb || undefined);
  await vscode.commands.executeCommand('dbaser.notebook.showPipeline');
  const idOf = (cell: vscode.NotebookCell) => cell.document.uri.toString();
  const graph = () => api.pipelineView.post();
  const nodeOf = (cell: vscode.NotebookCell) => graph().nodes.find((n) => n.id === idOf(cell))!;
  const g0 = graph();
  assert.equal(g0.notebook?.title, 'relatorio.dbnb');
  assert.equal(g0.nodes.length, 6);
  assert.deepEqual(
    g0.edges.map((e) => `${nb.getCells().find((c) => idOf(c) === e.from)!.metadata.name}>${nb.getCells().find((c) => idOf(c) === e.to)!.metadata.name}`).sort(),
    ['clientes>por_cliente', 'pedidos>por_cliente', 'por_cliente>enriquecido', `enriquecido>${exportar!.metadata.name}`].sort(),
  );
  assert.deepEqual(nodeOf(exportar!).outputs, ['saida/final.csv']);
  assert.ok(g0.nodes.every((n) => n.state === 'ok' && !n.stale));
  assert.equal(nodeOf(clientes!).rows, 2);
  await waitFor('a vista desenhou o grafo', () => api.pipelineView.drawn?.nodes === 6 || undefined, 20_000);
  assert.equal(api.pipelineView.drawn!.edges, 4);
  step('vista Pipeline no painel: nós, arestas, saídas, linhas; a webview desenhou');

  // nós avulsos: a escolha da caixa vai para a configuração, e mudar a configuração muda o grafo
  const standalone = () => vscode.workspace.getConfiguration('dbaser').inspect<boolean>('pipeline.showStandaloneNodes');
  await api.pipelineView.onMessage({ type: 'pref', key: 'showStandalone', value: false });
  assert.equal(standalone()?.globalValue, false);
  await waitFor('sem o nó avulso (contagem)', () => api.pipelineView.drawn?.nodes === 5 || undefined);
  assert.equal(api.pipelineView.drawn!.edges, 4);
  assert.equal(graph().nodes.length, 6, 'o grafo continua inteiro: "executar tudo" roda também os escondidos');
  await vscode.workspace.getConfiguration('dbaser').update('pipeline.showStandaloneNodes', undefined, vscode.ConfigurationTarget.Global);
  await waitFor('todos de volta', () => api.pipelineView.drawn?.nodes === 6 || undefined);
  step('nós avulsos: esconder e mostrar, guardado na configuração');

  // formatar as células: cada uma com o SQL da conexão dela; o comando é o mesmo, então nada fica desatualizado
  const unformatted = porCliente!.document.getText();
  await vscode.commands.executeCommand('notebook.format');
  await waitFor('células formatadas', () => porCliente!.document.getText() !== unformatted || undefined);
  assert.deepEqual(porCliente!.document.getText().split(/\r?\n/), ['SELECT c.nome, sum(p.total) AS total', 'FROM clientes c', 'JOIN pedidos p ON p.cliente_id = c.id', 'GROUP BY ALL', 'ORDER BY c.nome']);
  assert.ok(graph().nodes.every((n) => !n.stale), 'formatar não desatualiza os nós');
  step('formatar o notebook: as células SQL são formatadas e os nós continuam em dia');

  // editar por_cliente: ele e tudo depois dele ficam desatualizados; "com o que vem antes" no enriquecido roda a cadeia
  const ed = new vscode.WorkspaceEdit();
  ed.insert(porCliente!.document.uri, new vscode.Position(0, 0), '-- ajuste\n');
  await vscode.workspace.applyEdit(ed);
  await waitFor('desatualizados', () => nodeOf(porCliente!).stale && nodeOf(enriquecido!).stale && nodeOf(exportar!).stale && !nodeOf(clientes!).stale);
  const before3 = Date.now();
  await api.pipelineView.onMessage({ type: 'run', id: idOf(enriquecido!), scope: 'upstream' });
  for (const c of [clientes!, pedidos!, porCliente!, enriquecido!]) {
    await waitFor(`${String(c.metadata.name)} rodou de novo`, () => (c.executionSummary?.timing?.endTime ?? 0) >= before3 || undefined, 60_000);
  }
  await waitFor('cadeia atualizada', () => !nodeOf(porCliente!).stale && !nodeOf(enriquecido!).stale || undefined);
  assert.equal(nodeOf(exportar!).stale, true, 'o COPY depende do enriquecido, que rodou depois dele');
  assert.ok((contagem!.executionSummary?.timing?.endTime ?? 0) < before3, 'o que não está antes do nó não roda');
  step('editar uma célula marca ela e o que depende dela como desatualizados; "com o que vem antes" roda a cadeia, em ordem');

  // célula de gravação: grava o nó numa tabela da conexão da célula; autocomplete das chaves, nós e modos
  await addCells(nb, [code('from: enriquecido\ntable: resumo\nmode: overwrite\n', 'dbaser-write', { connection: { id: loja.id, name: 'loja' } })]);
  const grava = nb.cellAt(nb.cellCount - 1);
  const items = (await vscode.commands.executeCommand<vscode.CompletionList>('vscode.executeCompletionItemProvider', grava.document.uri, new vscode.Position(0, 6))).items.map((i) => String(typeof i.label === 'string' ? i.label : i.label.label));
  assert.ok(items.includes('por_cliente') && items.includes('clientes'), items.join(','));
  const modes = (await vscode.commands.executeCommand<vscode.CompletionList>('vscode.executeCompletionItemProvider', grava.document.uri, new vscode.Position(2, 6))).items.map((i) => String(typeof i.label === 'string' ? i.label : i.label.label));
  assert.ok(['append', 'overwrite', 'create'].every((m) => modes.includes(m)), modes.join(','));
  await runCells(nb, grava.index, grava.index + 1);
  assert.equal(grava.executionSummary?.success, true, JSON.stringify(errorOf(grava)));
  assert.match(plain(grava), /enriquecido written to "resumo" on loja: 2 rows \(table created/);
  const gravado = await api.runSql(loja.id, 'SELECT nome, dobro FROM resumo ORDER BY nome');
  assert.deepEqual(gravado!.rows.map((r) => [r[0], Number(r[1])]), [['Ana', 31], ['Bia', 4]]);
  await runCells(nb, grava.index, grava.index + 1);
  assert.match(plain(grava), /table overwritten/);
  assert.deepEqual(nodeOf(grava).outputs, ['resumo']);
  assert.ok(graph().edges.some((e) => e.to === idOf(grava) && e.from === idOf(enriquecido!)));
  step('célula de gravação: cria a tabela na conexão da célula e sobrescreve; autocomplete de chaves, nós e modos; aresta no grafo');

  // o botão da barra da célula manda a própria célula: a célula de gravação nasce logo abaixo dela, lendo o nó dela; com o kernel Local,
  // pergunta já para onde gravar
  const win4 = vscode.window as unknown as Record<string, unknown>;
  const pick4 = win4.showQuickPick;
  win4.showQuickPick = async (list: (vscode.QuickPickItem & { value: unknown })[]) => list.find((i) => typeof i.value === 'object' && (i.value as { id?: string }).id === loja.id);
  const countBefore = nb.cellCount;
  try {
    await vscode.commands.executeCommand('dbaser.notebook.addWriteCell', pedidos!);
  } finally {
    win4.showQuickPick = pick4;
  }
  await waitFor('célula de gravação inserida', () => nb.cellCount === countBefore + 1 || undefined);
  const nova = nb.cellAt(pedidos!.index + 1);
  assert.equal(nova.document.languageId, 'dbaser-write');
  assert.match(nova.document.getText(), /^from: pedidos$/m);
  await waitFor('destino escolhido', () => (nova.metadata.connection as { id?: string } | undefined)?.id === loja.id || undefined);
  const del = new vscode.WorkspaceEdit();
  del.set(nb.uri, [vscode.NotebookEdit.deleteCells(new vscode.NotebookRange(nova.index, nova.index + 1))]);
  await vscode.workspace.applyEdit(del);
  step('o botão da célula insere a gravação logo abaixo dela, lendo o nó dela, e pergunta o destino');

  // Python grava um nó ou um DataFrame/lista com dbaser.write
  await addCells(nb, [code('r = dbaser.write("por_cliente", "copia", connection="loja", mode="overwrite")\nprint(r["rows"], r["action"])\nprint(dbaser.write([{"a": 1}, {"a": 2}], "lista", connection="loja", mode="overwrite")["rows"])', 'python')]);
  const pyWrite = nb.cellAt(nb.cellCount - 1);
  await runCells(nb, pyWrite.index, pyWrite.index + 1);
  assert.equal(pyWrite.executionSummary?.success, true, JSON.stringify(errorOf(pyWrite)));
  assert.equal(stdout(pyWrite), '2 created\n2\n');
  step('dbaser.write() no Python grava um nó ou uma tabela do Python numa conexão');

  // renomear um nó troca as citações nas outras células (Local, Python, gravação) e o resultado guardado acompanha
  const win3 = vscode.window as unknown as Record<string, unknown>;
  const input3 = win3.showInputBox;
  win3.showInputBox = async () => 'vendas_cliente';
  try {
    await vscode.commands.executeCommand('dbaser.notebook.renameNode', porCliente!.document.uri);
  } finally {
    win3.showInputBox = input3;
  }
  await waitFor('referências trocadas', () => enriquecido!.document.getText().includes('vendas_cliente') || undefined);
  assert.ok(!enriquecido!.document.getText().includes('por_cliente'));
  assert.match(pyWrite.document.getText(), /dbaser\.write\("vendas_cliente"/);
  assert.ok(session.has('vendas_cliente') && !session.has('por_cliente'));
  await runCells(nb, enriquecido!.index, enriquecido!.index + 1);
  assert.equal(enriquecido!.executionSummary?.success, true, JSON.stringify(errorOf(enriquecido!)));
  step('renomear um nó troca o nome nas células que o usam (Python e strings), e o resultado guardado vai junto');

  // num pipeline, a execução para na primeira célula que falha (o que vem depois dependeria dela)
  await addCells(nb, [code('raise ValueError("pare aqui")', 'python'), code('print("não devia rodar")', 'python')]);
  const falha = nb.cellAt(nb.cellCount - 2);
  const depois = nb.cellAt(nb.cellCount - 1);
  await vscode.commands.executeCommand('notebook.cell.execute', { ranges: [{ start: falha.index, end: depois.index + 1 }], document: nb.uri });
  await waitFor('falhou', () => falha.executionSummary?.success === false || undefined, 30_000);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(depois.executionSummary?.success, undefined, 'a célula depois da que falhou não roda');
  assert.equal(nodeOf(falha).state, 'error');
  assert.equal(nodeOf(depois).state, 'idle');
  step('num pipeline, executar várias células para na primeira que falha');

  // ---------------------------------------------------------------------------------------------------------------
  // 4. Aba Pipeline, vista Objetos: tabelas do notebook (de célula, dbaser.save, sem célula) e as gravadas em conexões
  // ---------------------------------------------------------------------------------------------------------------
  await vscode.commands.executeCommand('dbaser.pipelineObjects.focus');
  const tree = api.pipelineObjects;
  const sections = async () => {
    const roots = await tree.getChildren();
    const of = (section: string) => roots.find((r) => r.type === 'section' && r.section === section);
    const kids = async (section: string) => (of(section) ? tree.getChildren(of(section)) : []);
    return { local: await kids('local'), python: await kids('python'), written: await kids('written') };
  };
  const localItem = async (name: string) => (await sections()).local.find((i) => i.type === 'local' && i.obj.name === name) as Extract<ObjectItem, { type: 'local' }> | undefined;
  const writtenItem = async (text: string) => (await sections()).written.find((i) => i.type === 'written' && i.obj.text === text) as Extract<ObjectItem, { type: 'written' }> | undefined;
  const s4 = await sections();
  const localNames = s4.local.map((i) => (i.type === 'local' ? `${i.obj.name}:${i.obj.kind}` : ''));
  for (const n of ['clientes:node', 'pedidos:node', 'vendas_cliente:node', 'enriquecido:node']) assert.ok(localNames.includes(n), localNames.join(', '));
  assert.deepEqual(
    s4.written.map((i) => (i.type === 'written' ? `${i.obj.connectionName}:${i.obj.text}` : '')).sort(),
    ['loja:copia', 'loja:lista', 'loja:resumo'],
  );
  assert.equal((await localItem('clientes'))!.obj.rows, 2);
  assert.match(String(tree.getTreeItem((await localItem('clientes'))!).description), /2 rows · cell 2/);
  step('aba Pipeline, vista Objetos: as tabelas de cada nó (com linhas e célula) e as gravadas em conexões');

  // apagar a célula pedidos: a tabela fica sem célula (e ainda seria lida por uma célula Local que citasse "pedidos")
  const delPed = new vscode.WorkspaceEdit();
  delPed.set(nb.uri, [vscode.NotebookEdit.deleteCells(new vscode.NotebookRange(pedidos!.index, pedidos!.index + 1))]);
  await vscode.workspace.applyEdit(delPed);
  assert.equal((await localItem('pedidos'))!.obj.kind, 'orphan');
  assert.match(String((tree.getTreeItem((await localItem('pedidos'))!).iconPath as vscode.ThemeIcon).id), /warning/);
  // uma tabela criada por SQL com o nome que o próximo nó receberia: o nó novo pula esse nome
  const cellNames = nb.getCells().map((c) => c.metadata.name).filter((n): n is string => typeof n === 'string');
  let nextFree = 1;
  while (cellNames.some((n) => n.toLowerCase() === `df_${nextFree}`)) nextFree++;
  const taken = `df_${nextFree}`;
  await addCells(nb, [code(`dbaser.sql("CREATE TABLE ${taken} AS SELECT 1 AS x")`, 'python', { name: 'cria_tabela' })]);
  const cria = nb.cellAt(nb.cellCount - 1);
  await runCells(nb, cria.index, cria.index + 1);
  await addCells(nb, [code('SELECT 42 AS resposta', 'sql', { connection: 'local' })]);
  const novaLocal = nb.cellAt(nb.cellCount - 1);
  await runCells(nb, novaLocal.index, novaLocal.index + 1);
  assert.equal(novaLocal.executionSummary?.success, true, JSON.stringify(errorOf(novaLocal)));
  assert.notEqual(String(novaLocal.metadata.name).toLowerCase(), taken, 'o nome de uma tabela que já existe não é dado a um nó novo');
  assert.equal((await localItem(taken))!.obj.kind, 'orphan');
  // renomear um nó para o nome de uma tabela que existe é recusado
  assert.match(String(await api.notebooks.nodeRenameProblem(novaLocal, taken)), /already a table named/);
  step('célula apagada: a tabela fica "sem célula" (aviso); nomes novos e renomear não usam o nome de uma tabela que existe');

  const win5 = vscode.window as unknown as Record<string, unknown>;
  const saved5 = { warn: win5.showWarningMessage, input: win5.showInputBox };
  const confirm = (button: string) => (win5.showWarningMessage = async (_m: string, _o: unknown, ...items: string[]) => items.find((i) => i === button));
  try {
    // apagar as órfãs (pergunta antes)
    confirm('Delete');
    await vscode.commands.executeCommand('dbaser.pipelineObjects.dropOrphans');
    assert.equal(await localItem('pedidos'), undefined);
    assert.equal(await localItem(taken), undefined);
    // apagar o resultado de um nó (volta ao executar a célula): sem perguntar
    win5.showWarningMessage = async () => assert.fail('apagar o resultado de um nó não pergunta');
    await vscode.commands.executeCommand('dbaser.pipelineObjects.delete', await localItem('clientes'));
    assert.equal(session.has('clientes'), false);
    assert.equal(await localItem('clientes'), undefined);
    // dbaser.save: renomear e abrir na aba de dados
    await addCells(nb, [code('dbaser.save("guardado", [{"a": 1}, {"a": 2}])', 'python', { name: 'salva' })]);
    await runCells(nb, nb.cellCount - 1, nb.cellCount);
    assert.equal((await localItem('guardado'))!.obj.kind, 'saved');
    win5.showInputBox = async (o: vscode.InputBoxOptions) => {
      assert.match(String(await o.validateInput?.('salva')), /uses this name/);
      return 'guardado2';
    };
    await vscode.commands.executeCommand('dbaser.pipelineObjects.rename', await localItem('guardado'));
    assert.equal((await localItem('guardado2'))!.obj.kind, 'saved');
    await vscode.commands.executeCommand('dbaser.pipelineObjects.open', await localItem('guardado2'));
    await waitFor('aba de dados da tabela', () => api.tableTabs.list().some((tab) => tab.ref.path.join('.') === 'main.guardado2') || undefined);
    step('apagar as órfãs (pergunta), apagar o resultado de um nó (não pergunta), renomear e abrir uma tabela do dbaser.save');

    // tabela gravada numa conexão: renomear (a célula de gravação passa a apontar para o nome novo) e apagar (pergunta)
    win5.showInputBox = async () => 'resumo_final';
    await vscode.commands.executeCommand('dbaser.pipelineObjects.rename', await writtenItem('resumo'));
    await waitFor('célula de gravação atualizada', () => /^table: resumo_final$/m.test(grava.document.getText()) || undefined);
    assert.equal((await api.runSql(loja.id, 'SELECT count(*) AS n FROM resumo_final'))!.rows[0]![0], 2);
    assert.ok(await writtenItem('resumo_final'));
    const cols = await tree.getChildren(await writtenItem('resumo_final'));
    assert.deepEqual(cols.map((c) => (c.type === 'column' ? c.name : c.type)), ['nome', 'total', 'dobro']);
    confirm('Drop table');
    await vscode.commands.executeCommand('dbaser.pipelineObjects.delete', await writtenItem('lista'));
    assert.equal(await writtenItem('lista'), undefined);
    assert.equal(await api.runSql(loja.id, 'SELECT * FROM lista'), undefined, 'a tabela foi apagada no banco');
  } finally {
    win5.showWarningMessage = saved5.warn;
    win5.showInputBox = saved5.input;
  }
  step('tabela gravada numa conexão: colunas lidas do banco, renomear atualiza a célula de gravação, apagar pergunta e apaga no banco');

  // ---------------------------------------------------------------------------------------------------------------
  // 5. O nó é um objeto com nome: capturado sem renderizar, escolhido entre vários, puxado do Python só quando alguém usa
  // ---------------------------------------------------------------------------------------------------------------
  const nb5 = await api.notebooks.create('local');
  const s5 = api.notebooks.session(nb5);
  const status5 = async (cell: vscode.NotebookCell) =>
    ((await (api.notebooks as unknown as { statusItems(c: vscode.NotebookCell): Promise<vscode.NotebookCellStatusBarItem[]> }).statusItems(cell)) ?? []).map((i) => i.text);
  const set5 = new vscode.WorkspaceEdit();
  set5.set(nb5.uri, [
    vscode.NotebookEdit.replaceCells(new vscode.NotebookRange(0, 1), [
      code('clientes = [{"id": 1, "nome": "Ana"}, {"id": 2, "nome": "Bia"}]\npedidos = [{"cliente": 1, "v": 10}, {"cliente": 1, "v": 5}]', 'python'),
    ]),
  ]);
  await vscode.workspace.applyEdit(set5);
  const explora = nb5.cellAt(0);
  await runCells(nb5, 0, 1);
  assert.equal(explora.executionSummary?.success, true, JSON.stringify(errorOf(explora)));
  assert.equal(explora.outputs.length, 0, 'sem última expressão: nada para mostrar');
  assert.deepEqual(api.notebooks.objectsOfCell(explora).sort(), ['clientes', 'pedidos']);
  assert.equal(s5.has('clientes'), false, 'explorar não copia nada para o DuckDB');
  assert.match((await status5(explora))[0]!, /2 objects: choose the node/);
  step('célula Python com dois DataFrames/tabelas e sem renderizar: os dois viram objetos dela, nada é copiado, a barra pede para escolher o nó');

  // uma célula Local usa as variáveis do Python pelo nome: elas vêm para o DuckDB na hora
  await addCells(nb5, [code('SELECT c.nome, sum(p.v) AS total FROM clientes c JOIN pedidos p ON p.cliente = c.id GROUP BY ALL', 'sql')]);
  const junta5 = nb5.cellAt(1);
  await runCells(nb5, 1, 2);
  assert.equal(junta5.executionSummary?.success, true, JSON.stringify(errorOf(junta5)));
  assert.deepEqual(grid(junta5).rows.map((r) => [r[0], Number(r[1])]), [['Ana', 15]]);
  assert.ok(s5.has('clientes') && s5.has('pedidos'));
  const g5 = api.notebooks.graphOf(nb5);
  assert.ok(g5.edges.some((e) => e.from === explora.document.uri.toString() && e.to === junta5.document.uri.toString()));
  step('célula Local cita as variáveis do Python pelo nome: elas vêm para o DuckDB na hora; o grafo liga as duas células');

  // escolher o nó pela barra de status (lista os objetos da célula)
  const win6 = vscode.window as unknown as Record<string, unknown>;
  const pick6 = win6.showQuickPick;
  win6.showQuickPick = async (list: (vscode.QuickPickItem & { value?: string })[]) => {
    assert.ok(list.some((i) => i.value === 'pedidos' && /2 rows/.test(String(i.description))), list.map((i) => `${i.label} ${i.description}`).join(' | '));
    return list.find((i) => i.value === 'clientes');
  };
  try {
    await vscode.commands.executeCommand('dbaser.notebook.pickNode', explora.document.uri);
  } finally {
    win6.showQuickPick = pick6;
  }
  await waitFor('nó escolhido', () => explora.metadata.name === 'clientes' || undefined);
  assert.deepEqual((await status5(explora))[0], '$(symbol-variable) clientes +1');
  assert.equal(api.notebooks.graphOf(nb5).nodes[0]!.name, 'clientes');
  step('a barra de status lista os objetos da célula (linhas × colunas) e a pessoa escolhe qual é o nó');

  // nome automático + uma tabela só: o nó adota o nome dela (Python e CREATE TABLE numa célula Local); alteração no lugar atualiza a cópia
  await addCells(nb5, [
    code('vendas = [{"x": 1}, {"x": 2}, {"x": 3}]', 'python'),
    code('CREATE OR REPLACE TABLE resumo AS SELECT sum(x) AS total FROM vendas;\nSELECT * FROM resumo', 'sql'),
  ]);
  const vendas5 = nb5.cellAt(2);
  const resumo5 = nb5.cellAt(3);
  await runCells(nb5, 2, 4);
  assert.equal(resumo5.executionSummary?.success, true, JSON.stringify(errorOf(resumo5)));
  assert.equal(vendas5.metadata.name, 'vendas', 'o nó adotou o nome da variável');
  assert.equal(resumo5.metadata.name, 'resumo', 'o nó adotou o nome da tabela criada');
  assert.deepEqual(grid(resumo5).rows.map((r) => Number(r[0])), [6]);
  await addCells(nb5, [code('vendas[0]["x"] = 100', 'python')]);
  await runCells(nb5, 4, 5);
  assert.match(String(nb5.cellAt(4).metadata.name), /^df_\d+$/, 'quem só altera o nó de outra célula não vira dono dele (não adota o nome)');
  await runCells(nb5, 3, 4);
  assert.deepEqual(grid(resumo5).rows.map((r) => Number(r[0])), [105], 'a alteração no lugar chegou à cópia no DuckDB');
  step('nome automático adota o objeto único (variável Python, CREATE TABLE); alterar a variável no lugar atualiza a cópia que a célula Local lê');

  // a última expressão continua sendo mostrada (com páginas de 10) e vira o nó, numa variável com o nome dele
  await addCells(nb5, [code('[{"n": i} for i in range(25)]', 'python')]);
  const mostra = nb5.cellAt(5);
  await runCells(nb5, 5, 6);
  const out5 = JSON.parse(decode(mostra.outputs[0]!.items.find((i) => i.mime === RESULT_MIME)!.data)) as { pageSize: number; message: { result: { rows: unknown[] } } };
  assert.equal(out5.pageSize, 10, 'a saída do notebook vem com páginas de 10 linhas');
  assert.equal(out5.message.result.rows.length, 25);
  const nodeName = String(mostra.metadata.name);
  assert.match(nodeName, /^df_\d+$/);
  await addCells(nb5, [code(`print(len(${nodeName}))`, 'python')]);
  await runCells(nb5, 6, 7);
  assert.equal(stdout(nb5.cellAt(6)), '25\n');
  step('a última expressão é mostrada (saída com páginas de 10) e vira o nó numa variável com o nome dele, sem cópia');

  // Objetos: as tabelas do Python (com a célula e se é nó); apagar uma apaga a variável no Python
  await vscode.window.showNotebookDocument(nb5);
  await waitFor('o painel segue o notebook novo', () => api.pipelineView.current === nb5 || undefined);
  const roots5 = await api.pipelineObjects.getChildren();
  const pySection = roots5.find((r) => r.type === 'section' && r.section === 'python');
  assert.ok(pySection, 'seção do Python');
  const pyItems = (await api.pipelineObjects.getChildren(pySection)).filter((i) => i.type === 'python') as Extract<ObjectItem, { type: 'python' }>[];
  assert.deepEqual(
    pyItems.map((i) => `${i.obj.name}:${i.obj.node ? 'nó' : 'objeto'}`).sort(),
    ['clientes:nó', `${nodeName}:nó`, 'pedidos:objeto', 'vendas:nó'].sort(),
  );
  const localItems5 = (await api.pipelineObjects.getChildren(roots5.find((r) => r.type === 'section' && r.section === 'local'))) as Extract<ObjectItem, { type: 'local' }>[];
  assert.deepEqual(localItems5.find((i) => i.obj.name === 'pedidos')?.obj.kind, 'object');
  assert.equal(localItems5.find((i) => i.obj.name === 'pedidos')?.obj.fromPython, true);
  const warn6 = win6.showWarningMessage;
  win6.showWarningMessage = async (_m: string, _o: unknown, ...items: string[]) => items[0];
  try {
    await vscode.commands.executeCommand('dbaser.pipelineObjects.delete', pyItems.find((i) => i.obj.name === 'pedidos'));
  } finally {
    win6.showWarningMessage = warn6;
  }
  assert.equal(s5.pythonObject('pedidos'), undefined);
  assert.equal(s5.has('pedidos'), false, 'a cópia no DuckDB também sai');
  await addCells(nb5, [code('print("pedidos" in globals())', 'python')]);
  await runCells(nb5, 7, 8);
  assert.equal(stdout(nb5.cellAt(7)), 'False\n');
  step('vista Objetos: tabelas do Python (nó ou objeto, cópia no DuckDB); apagar uma apaga a variável no Python e a cópia');
  await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');

  // ---------------------------------------------------------------------------------------------------------------
  // 6. Gravar em arquivo (CSV, Parquet, Excel, JSON); conexão de arquivos com arquivo que ainda não existe
  // ---------------------------------------------------------------------------------------------------------------
  // a conexão de arquivos aponta para um Parquet que o pipeline ainda vai gravar: conecta mesmo assim e mostra "ainda não existe"
  const futuro = join(dir, 'saida6', 'clientes.parquet');
  const arquivos = await api.manager.add({ name: 'saídas', kind: 'files', options: { files: [futuro] } });
  const arqEl = api.tree.connectionElement(arquivos.id)!;
  const before6 = (await api.tree.getChildren(arqEl)).map((e) => (e.type === 'node' ? `${e.node.label}|${e.node.description ?? ''}` : e.type));
  assert.deepEqual(before6, ['clientes.parquet|not created yet']);
  const file6 = join(dir, 'arquivos.dbnb');
  writeFileSync(
    file6,
    JSON.stringify({
      dbaser: 2,
      connection: 'local',
      cells: [
        { type: 'code', language: 'python', name: 'clientes', source: 'clientes = [{"id": 1, "nome": "Ana", "v": 1.5}, {"id": 2, "nome": "Bia", "v": 2.5}]' },
        { type: 'code', language: 'dbaser-write', source: 'from: clientes\nfile: saida6/clientes.parquet\n' },
        { type: 'code', language: 'dbaser-write', source: 'from: clientes\nfile: "saida6/log diario.csv"\nmode: append\ndelimiter: ;\n' },
        { type: 'code', language: 'dbaser-write', source: 'from: clientes\nfile: saida6/clientes.xlsx\nsheet: Clientes\n' },
        { type: 'code', language: 'python', source: 'print(dbaser.write(clientes, file="saida6/py.json")["rows"])' },
      ],
    }),
  );
  const nb6 = await vscode.workspace.openNotebookDocument(vscode.Uri.file(file6));
  await vscode.window.showNotebookDocument(nb6);
  await vscode.commands.executeCommand('notebook.selectKernel', { id: api.notebooks.controllerId('local'), extension: id });
  await waitFor('kernel Local no notebook 6', () => api.notebooks.selectedFor(nb6) === 'local');
  await runCells(nb6, 0, nb6.cellCount, 120_000);
  for (const c of nb6.getCells()) assert.equal(c.executionSummary?.success, true, `célula ${c.index}: ${JSON.stringify(errorOf(c))}`);
  assert.match(plain(nb6.cellAt(1)), /clientes written to saida6\/clientes\.parquet: 2 rows \(file created/);
  for (const f of ['clientes.parquet', 'log diario.csv', 'clientes.xlsx', 'py.json']) assert.ok(existsSync(join(dir, 'saida6', f)), f);
  assert.equal(stdout(nb6.cellAt(4)), '2\n');
  assert.match(readFileSync(join(dir, 'saida6', 'log diario.csv'), 'utf8'), /^id;nome;v\r?\n1;Ana;1\.5/);
  assert.deepEqual((await status(nb6.cellAt(1)))[1], '$(file) clientes.parquet');
  assert.deepEqual(api.notebooks.graphOf(nb6).nodes[1]!.outputs, ['saida6/clientes.parquet']);
  step('célula de gravação com file: grava Parquet, CSV (com separador), Excel (com aba) e, pelo Python, JSON — relativo à pasta do notebook');

  // a conexão de arquivos que listava o Parquet foi relida: agora ele é uma tabela dela
  let kids6: string[] = [];
  for (let i = 0; i < 50; i++) {
    kids6 = (await api.tree.getChildren(arqEl)).map((e) => (e.type === 'node' ? `${e.node.label}|${e.node.description ?? ''}` : e.type));
    if (kids6.length === 1 && !kids6[0]!.includes('not created')) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.deepEqual(kids6.map((k) => k.split('|')[0]), ['clientes']);
  const lidas = await api.runSql(arquivos.id, 'SELECT count(*) AS n FROM clientes');
  assert.equal(Number(lidas!.rows[0]![0]), 2);
  step('conexão de arquivos com um arquivo que ainda não existia: mostra "ainda não existe" e, depois que o pipeline grava, o arquivo vira tabela dela');

  // append no CSV acrescenta as linhas no fim
  await runCells(nb6, 2, 3);
  assert.equal(readFileSync(join(dir, 'saida6', 'log diario.csv'), 'utf8').trim().split(/\r?\n/).length, 5, 'cabeçalho + 2 + 2');
  assert.match(plain(nb6.cellAt(2)), /rows appended/);
  step('mode: append no CSV acrescenta as linhas no fim do arquivo');

  // Objetos: o arquivo gravado (colunas lidas do arquivo), renomear (a célula acompanha) e apagar
  await vscode.commands.executeCommand('dbaser.pipelineObjects.focus');
  await waitFor('o painel segue o notebook 6', () => api.pipelineView.current === nb6 || undefined);
  const roots6 = await api.pipelineObjects.getChildren();
  const written6 = (await api.pipelineObjects.getChildren(roots6.find((r) => r.type === 'section' && r.section === 'written'))) as Extract<ObjectItem, { type: 'written' }>[];
  assert.deepEqual(written6.map((w) => w.obj.text).sort(), ['saida6/clientes.parquet', 'saida6/clientes.xlsx', 'saida6/log diario.csv', 'saida6/py.json']);
  const xlsxItem = written6.find((w) => w.obj.text === 'saida6/clientes.xlsx')!;
  assert.deepEqual((await api.pipelineObjects.getChildren(written6.find((w) => w.obj.text === 'saida6/clientes.parquet'))).map((c) => (c.type === 'column' ? c.name : c.type)), ['id', 'nome', 'v']);
  const win7 = vscode.window as unknown as Record<string, unknown>;
  const saved7 = { input: win7.showInputBox, warn: win7.showWarningMessage, pick: win7.showQuickPick, save: win7.showSaveDialog };
  try {
    win7.showInputBox = async (o: vscode.InputBoxOptions) => {
      assert.match(String(await o.validateInput?.('outro.csv')), /Keep the \.xlsx extension/);
      return 'clientes final.xlsx';
    };
    await vscode.commands.executeCommand('dbaser.pipelineObjects.rename', xlsxItem);
    assert.ok(existsSync(join(dir, 'saida6', 'clientes final.xlsx')) && !existsSync(join(dir, 'saida6', 'clientes.xlsx')));
    await waitFor('célula de gravação aponta para o nome novo', () => /^file: "saida6\/clientes final\.xlsx"$/m.test(nb6.cellAt(3).document.getText()) || undefined);
    win7.showWarningMessage = async (_m: string, _o: unknown, ...items: string[]) => items[0];
    const json6 = written6.find((w) => w.obj.text === 'saida6/py.json')!;
    await vscode.commands.executeCommand('dbaser.pipelineObjects.delete', json6);
    assert.equal(existsSync(join(dir, 'saida6', 'py.json')), false);
    step('vista Objetos: arquivos gravados (colunas lidas do arquivo), renomear mantendo a extensão (a célula acompanha) e apagar');

    // o botão "gravar" oferece Arquivo: escolhe o caminho e a célula nasce com file: relativo à pasta do notebook
    win7.showQuickPick = async (list: (vscode.QuickPickItem & { value: unknown })[]) => list.find((i) => i.value === 'file');
    win7.showSaveDialog = async () => vscode.Uri.file(join(dir, 'saida6', 'novo.csv'));
    const n6 = nb6.cellCount;
    await vscode.commands.executeCommand('dbaser.notebook.addWriteCell', nb6.cellAt(0));
    await waitFor('célula de arquivo inserida', () => nb6.cellCount === n6 + 1 || undefined);
    assert.match(nb6.cellAt(1).document.getText(), /^from: clientes\nfile: saida6\/novo\.csv\nmode: overwrite/m);
    assert.equal(nb6.cellAt(1).document.languageId, 'dbaser-write');
  } finally {
    Object.assign(win7, { showInputBox: saved7.input, showWarningMessage: saved7.warn, showQuickPick: saved7.pick, showSaveDialog: saved7.save });
  }
  step('o botão de gravação oferece Arquivo: a célula nasce com file: relativo à pasta do notebook');
  await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
  await api.manager.remove(arquivos.id);

  // ---------------------------------------------------------------------------------------------------------------
  // 7. O cenário relatado: conexão de arquivos com um Parquet vazio (0 bytes) como destino da célula de gravação (`table:`)
  // ---------------------------------------------------------------------------------------------------------------
  const vazio = join(dir, 'clientes.parquet');
  writeFileSync(vazio, '');
  const conn7 = await api.manager.add({ name: 'clientes.parquet', kind: 'files', options: { files: [vazio] } });
  const el7 = api.tree.connectionElement(conn7.id)!;
  assert.deepEqual((await api.tree.getChildren(el7)).map((e) => (e.type === 'node' ? `${e.node.label}|${e.node.description ?? ''}` : e.type)), ['clientes.parquet|not created yet']);
  const file7 = join(dir, 'relato.dbnb');
  writeFileSync(
    file7,
    JSON.stringify({
      dbaser: 2,
      connection: 'local',
      cells: [
        {
          type: 'code',
          language: 'python',
          source: [
            'users = [{"user_name": "John", "regionid": 1}, {"user_name": "Mike", "regionid": 3}]',
            'region = [{"id": 1, "region_name": "North"}, {"id": 3, "region_name": "Central-West"}]',
            'users_regions = [dict(user_name=u["user_name"], region_name=r["region_name"]) for u in users for r in region if r["id"] == u["regionid"]]',
          ].join('\n'),
        },
        {
          type: 'code',
          language: 'dbaser-write',
          connection: { id: conn7.id, name: 'clientes.parquet' },
          source: '# Records a node in a connection table for this cell (status bar).\nfrom: users_regions\ntable: clientes.parquet # .csv .tsv .parquet .xlsx .json .jsonl\nmode: append  # append | overwrite | create\n',
        },
      ],
    }),
  );
  const nb7 = await vscode.workspace.openNotebookDocument(vscode.Uri.file(file7));
  await vscode.window.showNotebookDocument(nb7);
  await vscode.commands.executeCommand('notebook.selectKernel', { id: api.notebooks.controllerId('local'), extension: id });
  await waitFor('kernel Local no notebook 7', () => api.notebooks.selectedFor(nb7) === 'local');
  await runCells(nb7, 0, 2, 60_000);
  assert.equal(nb7.cellAt(1).executionSummary?.success, true, JSON.stringify(errorOf(nb7.cellAt(1))));
  assert.match(plain(nb7.cellAt(1)), /users_regions written to clientes\.parquet: 2 rows \(file created/);
  let kids7: string[] = [];
  for (let i = 0; i < 50; i++) {
    kids7 = (await api.tree.getChildren(el7)).map((e) => (e.type === 'node' ? e.node.label : e.type));
    if (kids7.includes('clientes')) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.deepEqual(kids7, ['clientes']);
  assert.deepEqual((await api.runSql(conn7.id, 'SELECT user_name, region_name FROM clientes ORDER BY 1'))!.rows, [['John', 'North'], ['Mike', 'Central-West']]);
  await runCells(nb7, 1, 2);
  assert.match(plain(nb7.cellAt(1)), /rows appended/);
  assert.equal(Number((await api.runSql(conn7.id, 'SELECT count(*) FROM clientes'))!.rows[0]![0]), 4, 'append num Parquet: lê, junta e regrava');
  step('conexão de arquivos com Parquet vazio como destino (table: clientes.parquet, mode: append): grava, a conexão relê e mostra; append regrava juntando');

  // renomear pelos Objetos: o arquivo, a conexão de arquivos e a célula de gravação acompanham
  await vscode.commands.executeCommand('dbaser.pipelineObjects.focus');
  await waitFor('o painel segue o notebook 7', () => api.pipelineView.current === nb7 || undefined);
  const roots7 = await api.pipelineObjects.getChildren();
  const w7 = (await api.pipelineObjects.getChildren(roots7.find((r) => r.type === 'section' && r.section === 'written'))) as Extract<ObjectItem, { type: 'written' }>[];
  assert.deepEqual(w7.map((w) => [w.obj.kind, w.obj.text]), [['file', 'clientes.parquet']]);
  const win8 = vscode.window as unknown as Record<string, unknown>;
  const input8 = win8.showInputBox;
  win8.showInputBox = async () => 'clientes_final.parquet';
  try {
    await vscode.commands.executeCommand('dbaser.pipelineObjects.rename', w7[0]);
  } finally {
    win8.showInputBox = input8;
  }
  assert.ok(existsSync(join(dir, 'clientes_final.parquet')));
  await waitFor('conexão lista o nome novo', () => (api.manager.get(conn7.id)?.options.files as string[] | undefined)?.some((f) => f.endsWith('clientes_final.parquet')) || undefined);
  await waitFor('célula aponta para o nome novo', () => /^table: clientes_final\.parquet/m.test(nb7.cellAt(1).document.getText()) || undefined);
  await runCells(nb7, 1, 2);
  assert.equal(nb7.cellAt(1).executionSummary?.success, true, JSON.stringify(errorOf(nb7.cellAt(1))));
  step('renomear o arquivo pelos Objetos: a conexão de arquivos e a célula de gravação passam a usar o nome novo');
  await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
  await api.manager.remove(conn7.id);

  // ---------------------------------------------------------------------------------------------------------------
  // Gráficos: a configuração vem da saída da célula, fica na célula (com um id) e no arquivo; desfazer, copiar e executar de novo
  // ---------------------------------------------------------------------------------------------------------------
  {
    const file8 = join(dir, 'graficos.dbnb');
    writeFileSync(
      file8,
      JSON.stringify({
        dbaser: 2,
        connection: 'local',
        cells: [
          { type: 'code', language: 'sql', name: 'meses', source: "SELECT 1 AS um; SELECT * FROM (VALUES ('jan', 10), ('fev', 20)) t(mes, total)" },
          { type: 'code', language: 'python', name: 'dobro', source: 'dobro = [{"mes": "jan", "total": 20}, {"mes": "fev", "total": 40}]\ndobro' },
        ],
      }),
    );
    const nb8 = await vscode.workspace.openNotebookDocument(vscode.Uri.file(file8));
    await vscode.window.showNotebookDocument(nb8);
    await vscode.commands.executeCommand('notebook.selectKernel', { id: api.notebooks.controllerId('local'), extension: id });
    await waitFor('kernel Local no notebook dos gráficos', () => api.notebooks.selectedFor(nb8) === 'local');
    await runCells(nb8, 0, 2, 60_000);
    type Payload = { key: string; charts?: { id: string }[]; chartView?: string };
    const payloads = (cell: vscode.NotebookCell) => cell.outputs.flatMap((o) => o.items).filter((i) => i.mime === RESULT_MIME).map((i) => JSON.parse(decode(i.data)) as Payload);
    const metaOf = (index: number) => nb8.cellAt(index).metadata as { id?: string; name?: string; charts?: { id: string; type: string }[] };
    const charts8 = [{ id: 'g1', type: 'bar', title: 'Por mês', fields: { x: 'mes', y: ['total'] }, options: { stacked: true } }];

    // só o último resultado da célula vira gráfico (é ele que tem o nome da célula); o Python também
    assert.deepEqual(payloads(nb8.cellAt(0)).map((p) => p.charts), [undefined, []]);
    assert.deepEqual(payloads(nb8.cellAt(1)).map((p) => p.charts), [[]]);
    assert.equal(nb8.isDirty, false);

    const sent: [string, Record<string, any>][] = [];
    api.notebookOutputs.onSend = (key, message) => void sent.push([key, message]);
    const answers = (key: string) => sent.filter(([k, m]) => k === key && m.type === 'charts').map(([, m]) => m);
    try {
      const [first, last] = payloads(nb8.cellAt(0)) as [Payload, Payload];
      // o primeiro comando da célula não guarda gráficos; o que não tem a forma certa também não
      await api.notebookOutputs.dispatch(undefined, { key: first.key, type: 'charts', charts: charts8, rev: 1 });
      await api.notebookOutputs.dispatch(undefined, { key: last.key, type: 'charts', charts: [{ id: '../x', type: 'bar' }, 'lixo'], rev: 1 });
      assert.equal(metaOf(0).charts, undefined);
      assert.equal(nb8.isDirty, false);

      // duas mudanças seguidas: cada resposta sai com o número da mudança dela
      const renamed = [{ ...charts8[0]!, title: 'Total por mês' }];
      await Promise.all([
        api.notebookOutputs.dispatch(undefined, { key: last.key, type: 'charts', charts: charts8, rev: 2 }),
        api.notebookOutputs.dispatch(undefined, { key: last.key, type: 'charts', charts: renamed, rev: 3 }),
      ]);
      await waitFor('as duas respostas dos gráficos', () => answers(last.key).length >= 2);
      assert.deepEqual(answers(last.key).map((m) => [m.rev, m.charts[0].title]), [[2, 'Por mês'], [3, 'Total por mês']]);
      assert.deepEqual(metaOf(0).charts, renamed);
      const cellId = metaOf(0).id!;
      assert.match(cellId, /^[A-Za-z0-9_-]{1,64}$/);
      assert.equal(metaOf(0).name, 'meses');
      assert.equal(metaOf(1).id, undefined, 'só a célula com gráfico tem id');

      // no arquivo: versão 3, a configuração junto da consulta. Ctrl+S no gráfico grava com a mudança que ainda estava a caminho
      renamed[0]!.title = 'Total mensal';
      await Promise.all([
        api.notebookOutputs.dispatch(undefined, { key: last.key, type: 'charts', charts: renamed, rev: 4 }),
        api.notebookOutputs.dispatch(undefined, { key: last.key, type: 'save' }),
      ]);
      assert.equal(nb8.isDirty, false);
      const saved = JSON.parse(readFileSync(file8, 'utf8')) as { dbaser: number; cells: Record<string, unknown>[] };
      assert.equal(saved.dbaser, 3);
      assert.equal(saved.cells[0]!.id, cellId);
      assert.deepEqual(saved.cells[0]!.charts, renamed);
      assert.equal(saved.cells[1]!.charts, undefined);

      // uma mudança que não veio da saída (desfazer no notebook, outra extensão) chega a ela. (O comando `undo` não serve no teste: o
      // VS Code só o aplica ao notebook se a janela tiver o foco.)
      sent.length = 0;
      const outside = async (title: string) => {
        const change = new vscode.WorkspaceEdit();
        change.set(nb8.uri, [vscode.NotebookEdit.updateCellMetadata(0, { ...nb8.cellAt(0).metadata, charts: [{ ...renamed[0]!, title }] })]);
        assert.ok(await vscode.workspace.applyEdit(change));
        await waitFor(`a saída recebe "${title}"`, () => answers(last.key).at(-1)?.charts[0]?.title === title);
      };
      await outside('Outro');
      await outside('Total mensal');

      // executar de novo: os gráficos continuam, e a aba que estava aberta também
      await api.notebookOutputs.dispatch(undefined, { key: last.key, type: 'chartView', view: 'g1' });
      await runCells(nb8, 0, 1);
      const again = payloads(nb8.cellAt(0)).at(-1)!;
      assert.notEqual(again.key, last.key);
      assert.deepEqual(again.charts, renamed);
      assert.equal(again.chartView, 'g1');

      // cópia da célula: leva os gráficos, com id próprio (e nome novo)
      const copy = code(nb8.cellAt(0).document.getText(), 'sql', { ...nb8.cellAt(0).metadata });
      await addCells(nb8, [copy]);
      await waitFor('a cópia ganha um id só dela', () => metaOf(2).id !== undefined && metaOf(2).id !== cellId);
      assert.deepEqual(metaOf(2).charts, renamed);
      assert.equal(metaOf(0).id, cellId);

      // o último gráfico apagado leva o id junto: o arquivo volta à versão de antes
      await api.notebookOutputs.dispatch(undefined, { key: again.key, type: 'charts', charts: [], rev: 1 });
      assert.deepEqual([metaOf(0).charts, metaOf(0).id, metaOf(0).name], [undefined, undefined, 'meses']);
      const edit = new vscode.WorkspaceEdit();
      edit.set(nb8.uri, [vscode.NotebookEdit.deleteCells(new vscode.NotebookRange(2, 3))]);
      assert.ok(await vscode.workspace.applyEdit(edit));
      assert.ok(await nb8.save());
      assert.equal((JSON.parse(readFileSync(file8, 'utf8')) as { dbaser: number }).dbaser, 2);

      // mapas: o fundo de ruas (num servidor daqui) só é pedido depois que a pessoa libera, e a resposta volta para a saída que pediu
      const config = () => vscode.workspace.getConfiguration('dbaser');
      const asked: { url?: string; agent?: string; referer?: string }[] = [];
      const server = createServer((req, res) => {
        asked.push({ url: req.url, agent: req.headers['user-agent'], referer: req.headers.referer });
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(Buffer.from('89504e47', 'hex'));
      });
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      const streets = api.notebookOutputs.streets!;
      const got = (type: string) => sent.filter(([k, m]) => k === again.key && m.type === type).map(([, m]) => m);
      try {
        await config().update('map.tileServer', `http://127.0.0.1:${(server.address() as AddressInfo).port}/{z}/{x}/{y}.png`, vscode.ConfigurationTarget.Global);
        const tile = (n: number) => api.notebookOutputs.dispatch(undefined, { key: again.key, type: 'tile', id: n, z: 3, x: 2, y: 4 });
        await api.notebookOutputs.dispatch(undefined, { key: again.key, type: 'ready' });
        assert.equal(got('prefs').at(-1)!.map.streets, false, 'vem desligado');
        await tile(1);
        streets.onAsk = () => false;
        await api.notebookOutputs.dispatch(undefined, { key: again.key, type: 'streets', chart: 'm1' });
        assert.deepEqual([got('tile').map((m) => [m.id, m.url, !!m.error]), got('map'), asked], [[[1, undefined, true]], [], []]);
        streets.onAsk = () => true;
        await api.notebookOutputs.dispatch(undefined, { key: again.key, type: 'streets', chart: 'm1' });
        assert.deepEqual(got('map').map((m) => [m.streets, m.chart, m.attribution, m.link, m.invert]), [[true, 'm1', '© OpenStreetMap contributors', '', false]]);
        assert.equal(config().inspect('map.streets')?.globalValue, true);
        await tile(2);
        assert.deepEqual(got('tile').at(-1), { type: 'tile', id: 2, url: 'data:image/png;base64,iVBORw==' });
        assert.deepEqual(asked, [{ url: '/3/2/4.png', agent: `DBaser/${pkg.version} (VS Code extension)`, referer: undefined }]);
      } finally {
        streets.onAsk = undefined;
        for (const key of ['map.streets', 'map.tileServer']) await config().update(key, undefined, vscode.ConfigurationTarget.Global);
        server.close();
        server.closeAllConnections();
      }
    } finally {
      api.notebookOutputs.onSend = undefined;
    }
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    step('gráficos: guardados na célula e no arquivo (versão 3), mudança de fora chega à saída, executar de novo mantém a aba, cópia com id próprio, apagar volta ao que era; mapas: ruas só depois de liberadas');
  }

  // o primeiro notebook (arquivo): o Python dele rodava na pasta do notebook; fechar também encerra
  const firstLocal = session.localId;
  await vscode.window.showNotebookDocument(nb);
  await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
  // o documento continua aberto por minutos depois da aba (é o VS Code): a sessão vai embora com a aba
  await waitFor('sessão do notebook de arquivo descartada', () => !api.manager.isEphemeral(firstLocal) || undefined, 10_000);
  assert.equal(nb.isClosed, false);

  if (python) await vscode.workspace.getConfiguration('dbaser').update('python.path', undefined, vscode.ConfigurationTarget.Global);
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await api.manager.remove(loja.id);
  await api.manager.remove(vendas.id);
  assert.ok(existsSync(dir));
  // nada do DBaser segura arquivos na pasta (Python, SQLite, DuckDB): apaga na primeira ou em poucas tentativas
  await waitFor('pasta liberada', () => {
    try {
      rmSync(dir, { recursive: true, force: true });
      return true;
    } catch {
      return undefined;
    }
  }, 10_000);
  step('pasta do notebook liberada (Python e bancos fechados)');
  console.log('Pipeline OK');
}
