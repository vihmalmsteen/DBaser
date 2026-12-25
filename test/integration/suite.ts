// Roda DENTRO do host de extensões do VS Code. Lançar uma exceção = teste falhou.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import type { DbaserApi } from '../../src/extension/extension';
import pkg from '../../package.json';
import { ConnectionManager } from '../../src/core/connections';
import { splitStatements } from '../../src/core/sql';
import { builtinFactories } from '../../src/drivers';
import { gunzipSync } from 'node:zlib';
import { ConnectionsTree, type TreeElement } from '../../src/extension/tree';
import { reachable } from '../helpers';
import { mcpTests } from './mcp';
import { resultEditTests } from './resultEdit';
import { tableTabTests } from './tableTab';

/** Desce pela árvore seguindo nomes: a árvore em detalhe tem pastas (Tabelas, Esquemas...) entre o banco e as tabelas. */
async function dig(api: DbaserApi, from: TreeElement, ...names: string[]): Promise<TreeElement> {
  let current = from;
  for (const name of names) {
    const kids = await api.tree.getChildren(current);
    const next = kids.find((k) => k.type === 'node' && k.node.label === name);
    if (!next) throw new Error(`Não achei "${name}" na árvore. Tem: ${kids.map((k) => (k.type === 'node' ? k.node.label : k.type)).join(', ')}`);
    current = next;
  }
  return current;
}

async function waitFor<T>(what: string, probe: () => T | undefined | false, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = probe();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timeout esperando: ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const step = (msg: string) => console.log(`  ✔ ${msg}`);

/**
 * Os segredos guardados de uma conexão são o que se espera. O cofre do VS Code (SecretStorage) guarda todas as chaves da extensão num só
 * bloco, e uma leitura logo depois de uma gravação já devolveu o valor anterior numa execução; por isso espera até 3 s antes de reclamar.
 */
async function secretsAre(api: DbaserApi, id: string, expected: Record<string, string>, message?: string): Promise<void> {
  let got = await api.manager.secretsFor(id);
  for (let i = 0; i < 30 && JSON.stringify(got) !== JSON.stringify(expected); i++) {
    await new Promise((r) => setTimeout(r, 100));
    got = await api.manager.secretsFor(id);
  }
  assert.deepEqual(got, expected, message);
}

/** Roda `fn` com showQuickPick/showInputBox simulados (o assistente é gerado dos campos do driver). */
async function withDialogs(
  handlers: { pick: (items: any[]) => unknown; input: (o: vscode.InputBoxOptions) => string | undefined },
  fn: () => PromiseLike<unknown>,
): Promise<void> {
  const win = vscode.window as unknown as Record<string, unknown>;
  const original = { quick: win.showQuickPick, input: win.showInputBox };
  win.showQuickPick = async (items: any[]) => handlers.pick(items);
  win.showInputBox = async (o: vscode.InputBoxOptions) => handlers.input(o);
  try {
    await fn();
  } finally {
    win.showQuickPick = original.quick;
    win.showInputBox = original.input;
  }
}

export async function run(): Promise<void> {
  const id = `${pkg.publisher}.${pkg.name}`; // o id da extensão vem do package.json (muda quando o publisher mudar)
  const ext = vscode.extensions.getExtension(id);
  assert.ok(ext, `extensão ${id} não encontrada`);
  const api = (await ext.activate()) as DbaserApi;
  step('ativou (DuckDB nativo carregou no host Electron)');

  const commands = await vscode.commands.getCommands(true);
  for (const c of ['addConnection', 'editConnection', 'refresh', 'newQuery', 'runQuery', 'previewTable', 'selectConnection', 'cancelQuery']) {
    assert.ok(commands.includes(`dbaser.${c}`), `comando dbaser.${c} não registrado`);
  }
  step('comandos registrados');

  const dir = mkdtempSync(join(tmpdir(), 'dbaser-int-'));
  const norm = (p: string) => p.replace(/\\/g, '/');
  const parquet = join(dir, 'itens.parquet');
  const csv = join(dir, 'clientes.csv');
  writeFileSync(csv, 'id,nome\n1,Ana\n2,"Bruno, o Grande"\n');

  // 1. DuckDB em memória gera um Parquet
  const mem = await api.manager.add({ name: 'memória', kind: 'duckdb', options: { path: ':memory:' } });
  const made = await api.runSql(mem.id, `COPY (SELECT i AS id, 'item ' || i AS nome FROM range(1, 31) t(i)) TO '${norm(parquet)}' (FORMAT parquet)`);
  assert.equal(made?.message, '30 rows affected.');
  step('conexão DuckDB em memória executa DDL/COPY');

  // 2. Conexão de arquivos (CSV + Parquet)
  const files = await api.manager.add({ name: 'arquivos', kind: 'files', options: { files: [csv, parquet] } });

  // 3. Árvore: conexões → tabelas → colunas
  const roots = await api.tree.getChildren();
  assert.deepEqual(roots.map((e) => e.type === 'connection' && e.config.name), ['memória', 'arquivos']);
  const filesEl = roots[1]!;
  const tables = await api.tree.getChildren(filesEl);
  assert.deepEqual(tables.map((e) => e.type === 'node' && e.node.label), ['clientes', 'itens']);
  const cols = await api.tree.getChildren(tables[1]!);
  assert.deepEqual(cols.map((e) => e.type === 'node' && e.node.label), ['id', 'nome']);
  const item = api.tree.getTreeItem(tables[1]!);
  assert.equal(item.contextValue, 'table.data');
  step('árvore: conexões → tabelas → colunas');

  // 4. Preview pelo comando de contexto + webview desenha o grid
  await vscode.commands.executeCommand('dbaser.previewTable', tables[1]!);
  const shown = await waitFor('resultado do preview', () => api.lastPanelMessage()?.type === 'result' && api.lastPanelMessage());
  assert.equal(shown.type === 'result' && shown.result.rowCount, 30);
  const drawn = await waitFor('webview confirmar o desenho do grid', () => api.panelRendered());
  assert.equal(drawn.mode, 'grid');
  assert.equal(drawn.columns, 2);
  assert.ok(drawn.visibleRows > 0 && drawn.visibleRows <= 30, `linhas visíveis: ${drawn.visibleRows}`);
  step(`preview → webview desenhou o grid (${drawn.visibleRows} linhas visíveis de 30, virtualizado)`);

  // 5. Fluxo do editor: nova consulta ligada à conexão, cursor no 2º comando, Ctrl+Enter
  await vscode.commands.executeCommand('dbaser.newQuery', filesEl);
  const editor = vscode.window.activeTextEditor;
  assert.ok(editor);
  assert.equal(editor.document.languageId, 'sql');
  await editor.edit((b) => b.insert(new vscode.Position(0, 0), "SELECT 1 AS primeiro;\nSELECT nome FROM clientes WHERE id = 2;\nSELECT 3 AS terceiro"));
  editor.selection = new vscode.Selection(1, 5, 1, 5);
  await vscode.commands.executeCommand('dbaser.runQuery');
  const ran = await waitFor('resultado do runQuery', () => {
    const m = api.lastPanelMessage();
    return m?.type === 'result' && m.title === 'arquivos' && m.result.columns[0]?.name === 'nome' && m;
  });
  assert.deepEqual(ran.type === 'result' && ran.result.rows, [['Bruno, o Grande']]);
  step('Ctrl+Enter executa só o comando sob o cursor, na conexão ligada ao editor');

  // 6. Seleção com vários comandos: roda em sequência e mostra o último
  editor.selection = new vscode.Selection(0, 0, 2, 100);
  await vscode.commands.executeCommand('dbaser.runQuery');
  const multi = await waitFor('resultado da seleção', () => {
    const m = api.lastPanelMessage();
    return m?.type === 'result' && m.result.columns[0]?.name === 'terceiro' && m;
  });
  assert.deepEqual(multi.type === 'result' && multi.result.rows, [[3]]);
  step('seleção com 3 comandos executa em sequência e mostra o último');

  // 7. Erro de SQL aparece no painel, e o painel continua utilizável
  const bad = await api.runSql(files.id, 'SELEC 1');
  assert.equal(bad, undefined);
  const err = await waitFor('mensagem de erro', () => api.lastPanelMessage()?.type === 'error' && api.lastPanelMessage());
  assert.match(err.type === 'error' ? err.message : '', /syntax error/i);
  // espera o desenho do ERRO (o estado anterior, do grid, ainda pode estar lá nesse instante)
  const errDrawn = await waitFor('webview mostrar o erro', () => {
    const r = api.panelRendered();
    return r?.mode === 'error' && r;
  });
  assert.equal(errDrawn.mode, 'error');
  step('erro de SQL chega ao painel');
  const after = await api.runSql(files.id, 'SELECT count(*) AS n FROM itens');
  assert.equal(after?.rowCount, 1);
  step('painel segue funcionando depois do erro');

  // 8. SQLite: roda num processo filho (no host, process.execPath é o Code.exe → precisa de ELECTRON_RUN_AS_NODE)
  const sqlitePath = join(dir, 'app.sqlite');
  const sq = await api.manager.add({ name: 'sqlite', kind: 'sqlite', options: { path: sqlitePath } });
  const made2 = await api.runSql(sq.id, "CREATE TABLE cliente(id INTEGER PRIMARY KEY, nome TEXT NOT NULL); INSERT INTO cliente(nome) VALUES ('Ana'), ('Bruno')");
  assert.equal(made2?.message, '2 rows affected.');
  step('SQLite: processo filho sobe dentro do host e executa DDL + DML');

  const sqEl = (await api.tree.getChildren()).find((e) => e.type === 'connection' && e.config.id === sq.id)!;
  // a árvore em detalhe: pastas por tipo de objeto, com a contagem (Tabelas 1, Visualizações e Triggers vazias)
  const sqGroups = await api.tree.getChildren(sqEl);
  assert.deepEqual(sqGroups.map((e) => e.type === 'node' && [e.node.label, e.node.description]), [['Tables', '1'], ['Database views', undefined], ['Triggers', undefined], ['System tables', '1']]);
  assert.equal(api.tree.getTreeItem(sqGroups[0]!).contextValue, 'folder');
  assert.equal((api.tree.getTreeItem(sqGroups[0]!).iconPath as vscode.ThemeIcon).id, 'table');
  assert.equal(api.tree.getTreeItem(sqGroups[1]!).collapsibleState, vscode.TreeItemCollapsibleState.None, 'pasta vazia não tem seta');
  const sqTables = await api.tree.getChildren(sqGroups[0]!);
  assert.deepEqual(sqTables.map((e) => e.type === 'node' && e.node.label), ['cliente']);
  const sqCols = await api.tree.getChildren(sqTables[0]!);
  assert.deepEqual(sqCols.map((e) => e.type === 'node' && e.node.description), ['INTEGER · PK', 'TEXT · NOT NULL']);
  await vscode.commands.executeCommand('dbaser.previewTable', sqTables[0]!);
  const sqShown = await waitFor('preview do SQLite', () => {
    const m = api.lastPanelMessage();
    return m?.type === 'result' && m.title === 'cliente' && m;
  });
  assert.deepEqual(sqShown.type === 'result' && sqShown.result.rows, [[1, 'Ana'], [2, 'Bruno']]);
  step('SQLite: árvore (pastas por tipo, contagem, tabelas/colunas) e preview');

  // Botão de conectar/desconectar na linha da conexão: o estado aparece no ícone, no ponto, na descrição e no botão
  {
    const win = vscode.window as unknown as Record<string, unknown>;
    const saved = { error: win.showErrorMessage, warn: win.showWarningMessage };
    const errors: string[] = [];
    win.showErrorMessage = async (m: string) => { errors.push(m); return undefined; };
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const el = (id: string) => api.tree.getChildren().then((all) => all.find((e) => e.type === 'connection' && e.config.id === id)!);
    const item = async (id: string) => api.tree.getTreeItem(await el(id));
    const green = (i: vscode.TreeItem) => (i.iconPath as vscode.ThemeIcon).color?.id;
    const badge = (i: vscode.TreeItem) => api.tree.decorations.provideFileDecoration(i.resourceUri!)?.badge;
    try {
      // conectada (o SQLite já foi usado acima): ícone verde, ponto, "Desconectar" no menu, versão do servidor na descrição
      assert.equal(api.manager.status(sq.id), 'connected');
      let i = await item(sq.id);
      assert.equal(i.contextValue, 'connection.dump.erd.on');
      assert.equal(green(i), 'charts.green');
      assert.equal(badge(i), '●');
      await waitFor('a versão do servidor aparecer na linha', () => /^SQLite \d+\.\d+/.test(String((api.tree.getTreeItem(sqEl) as vscode.TreeItem).description)));
      const idConnected = i.id;
      // desconectar: o estado volta, o ponto some, o item é desenhado de novo (fechado) e a descrição passa a dizer onde está a conexão
      await vscode.commands.executeCommand('dbaser.disconnect', sqEl);
      assert.equal(api.manager.status(sq.id), 'disconnected');
      i = await item(sq.id);
      assert.equal(i.contextValue, 'connection.dump.erd.off');
      assert.equal(green(i), undefined);
      assert.equal(badge(i), undefined);
      assert.notEqual(i.id, idConnected, 'o id muda: o VS Code fecha o item e esquece os filhos');
      assert.match(String(i.description), /^SQLite · app\.sqlite$/);
      assert.equal(i.collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
      // conectar de novo pelo botão
      await vscode.commands.executeCommand('dbaser.connect', await el(sq.id));
      assert.equal(api.manager.status(sq.id), 'connected');
      i = await item(sq.id);
      assert.equal(i.contextValue, 'connection.dump.erd.on');
      assert.equal(badge(i), '●');
      // desconectado, expandir conecta sozinho (como sempre foi): o estado acompanha
      await vscode.commands.executeCommand('dbaser.disconnect', sqEl);
      assert.equal(api.manager.status(sq.id), 'disconnected');
      assert.deepEqual((await api.tree.getChildren(await el(sq.id))).map((e) => e.type === 'node' && e.node.label), ['Tables', 'Database views', 'Triggers', 'System tables']);
      assert.equal(api.manager.status(sq.id), 'connected', 'ler a árvore reconectou');

      // falha ao conectar: mensagem, fica desconectada, "!" vermelho com o motivo; consertar e conectar tira o "!"
      const bad = await api.manager.add({ name: 'inalcançável', kind: 'postgres', options: { host: '127.0.0.1', port: '1', user: 'x', database: 'x', ssl: 'disable' }, secrets: { password: 'x' } });
      try {
        await vscode.commands.executeCommand('dbaser.connect', await el(bad.id));
        assert.equal(api.manager.status(bad.id), 'disconnected');
        assert.ok(errors.some((m) => m.includes('"inalcançável"') && /Could not connect/.test(m)), errors.join(' | '));
        const bi = await item(bad.id);
        assert.equal(bi.contextValue, 'connection.dump.off');
        const dec = api.tree.decorations.provideFileDecoration(bi.resourceUri!);
        assert.equal(dec?.badge, '!');
        assert.match(String(dec?.tooltip), /Failed to connect/);
        assert.match(String(bi.description), /^PostgreSQL · 127\.0\.0\.1:1$/);
        assert.match((bi.tooltip as vscode.MarkdownString).value, /Failed to connect/);
      } finally {
        await api.manager.remove(bad.id);
      }

      // desconectar com uma consulta rodando pergunta antes; "não" mantém tudo
      const long = api.runSql(sq.id, 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 4000000000) SELECT count(*) FROM c');
      await sleep(600);
      let asked = 0;
      win.showWarningMessage = async () => { asked++; return undefined; };
      await vscode.commands.executeCommand('dbaser.disconnect', sqEl);
      assert.equal(asked, 1, 'perguntou');
      assert.equal(api.manager.status(sq.id), 'connected', 'recusou: continua conectada');
      await vscode.commands.executeCommand('dbaser.cancelQuery');
      assert.equal(await long, undefined);
      step('conexões: botão conectar/desconectar (ícone verde e ponto, versão, falha com "!", pergunta se há consulta rodando)');
    } finally {
      win.showErrorMessage = saved.error;
      win.showWarningMessage = saved.warn;
    }
  }

  // "Atualizar" desconecta tudo e relê, mas NÃO fecha a árvore (testado com uma árvore e um gerenciador só deste teste: o
  // comando de verdade derrubaria as conexões em memória dos outros testes)
  {
    const mine = new ConnectionManager(
      { load: () => [], save: async () => undefined, getSecrets: async () => ({}), setSecrets: async () => undefined, deleteSecrets: async () => undefined },
      builtinFactories,
    );
    const tree = new ConnectionsTree(mine);
    try {
      const c = await mine.add({ name: 'só deste teste', kind: 'duckdb', options: { path: ':memory:' } });
      const [conn] = await tree.getChildren();
      await tree.getChildren(conn!); // expandir conecta
      assert.equal(mine.status(c.id), 'connected');
      const before = tree.getTreeItem(conn!).id;
      await tree.reload();
      assert.equal(mine.status(c.id), 'disconnected', 'a sessão foi fechada para reler');
      assert.equal(tree.getTreeItem((await tree.getChildren())[0]!).id, before, 'o id do item não mudou: o VS Code mantém a conexão aberta e relê os filhos');
      // já desconectar de verdade (o botão) muda o id
      await tree.getChildren((await tree.getChildren())[0]!);
      assert.equal(mine.status(c.id), 'connected');
      await mine.disconnect(c.id);
      assert.notEqual(tree.getTreeItem((await tree.getChildren())[0]!).id, before, 'desconectar pelo botão fecha o item');
    } finally {
      tree.dispose();
      await mine.disposeAll();
    }
    step('árvore: "Atualizar" relê sem fechar a conexão aberta; "Desconectar" fecha');
  }

  // Ver definição (do banco, em um editor SQL ligado à conexão): view e trigger do SQLite
  {
    await api.runSql(sq.id, 'CREATE VIEW vw_cliente AS SELECT id, nome FROM cliente; CREATE TRIGGER trg_cliente AFTER INSERT ON cliente BEGIN SELECT 1; END');
    api.tree.refresh();
    const sqNow = (await api.tree.getChildren()).find((e) => e.type === 'connection' && e.config.id === sq.id)!;
    const groups = await api.tree.getChildren(sqNow);
    assert.deepEqual(groups.map((e) => e.type === 'node' && [e.node.label, e.node.description]), [['Tables', '1'], ['Database views', '1'], ['Triggers', '1'], ['System tables', '1']]);
    const trg = (await api.tree.getChildren(groups[2]!))[0]!;
    assert.equal(api.tree.getTreeItem(trg).contextValue, 'trigger');
    assert.equal((api.tree.getTreeItem(trg).iconPath as vscode.ThemeIcon).id, 'zap');
    await vscode.commands.executeCommand('dbaser.showDefinition', trg);
    const doc = vscode.window.activeTextEditor!.document;
    assert.equal(doc.languageId, 'sql');
    assert.match(doc.getText(), /^CREATE TRIGGER trg_cliente AFTER INSERT ON cliente BEGIN SELECT 1; END;/);
    assert.equal(api.bindingOf(doc), sq.id, 'o editor já vem ligado à conexão');
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    const view = (await api.tree.getChildren(groups[1]!))[0]!;
    assert.equal(api.tree.getTreeItem(view).contextValue, 'view.data', 'a view continua abrindo na aba de dados');
    await vscode.commands.executeCommand('dbaser.showDefinition', view);
    assert.match(vscode.window.activeTextEditor!.document.getText(), /^CREATE VIEW vw_cliente AS SELECT id, nome FROM cliente;/);
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    await api.runSql(sq.id, 'DROP VIEW vw_cliente; DROP TRIGGER trg_cliente');
    api.tree.refresh();
    step('árvore: Ver definição de view e trigger abre um editor SQL ligado à conexão');
  }

  // Redimensionar colunas no painel de resultados (consulta, não aba de tabela)
  {
    const wide = "SELECT id, nome, replace(hex(zeroblob(150)), '00', 'ab') AS longo FROM cliente";
    const W = (st: Record<string, any>): Record<string, number> => Object.fromEntries(st.widths as [string, number][]);
    await api.runSql(sq.id, wide);
    await waitFor('painel desenhar a consulta larga', () => api.panelRendered());
    let st = await api.resultsTest({ op: 'widths' });
    assert.equal(st.mode, 'grid');
    const auto = W(st);
    assert.equal(auto.longo, 400, 'o automático para em 400 px');
    st = await api.resultsTest({ op: 'resize', col: 'nome', dx: 120 });
    assert.equal(W(st).nome, auto.nome! + 120);
    st = await api.resultsTest({ op: 'resize', col: 'id', dx: -9999 });
    assert.equal(W(st).id, 48);
    st = await api.resultsTest({ op: 'fitDbl', col: 'longo' });
    assert.equal(W(st).longo, 1000, 'ajustar ao conteúdo de um texto de 300 caracteres para no teto de 1000 px');
    assert.equal(W(st).nome, auto.nome! + 120, 'as outras colunas não mexem');
    assert.equal(st.totalW, 52 + W(st).id! + W(st).nome! + W(st).longo!, 'a largura total acompanha');
    assert.equal(st.sort, null, 'resultado de consulta não ordena no servidor, e soltar a alça também não faz nada');

    // mesma consulta de novo: as larguras escolhidas ficam
    const custom = W(st);
    await api.runSql(sq.id, wide);
    await waitFor('painel redesenhar a mesma consulta', () => api.panelRendered());
    st = await api.resultsTest({ op: 'widths' });
    assert.deepEqual(W(st), custom, 'rodar a mesma consulta de novo mantém as larguras');

    // outras colunas: recomeça no automático
    await api.runSql(sq.id, 'SELECT id, nome FROM cliente');
    await waitFor('painel desenhar outra consulta', () => api.panelRendered());
    st = await api.resultsTest({ op: 'widths' });
    assert.deepEqual(st.custom, [], 'outra consulta recomeça no automático');
    assert.ok(W(st).id! > 48 && W(st).nome! < 200);

    // menu do cabeçalho
    st = await api.resultsTest({ op: 'resize', col: 'nome', dx: 200 });
    const widened = W(st).nome!;
    st = await api.resultsTest({ op: 'headerMenu', col: 'nome' });
    assert.ok(st.menu.includes('Restore automatic widths'), st.menu.join(' | ')); // sem "(off)": há larguras escolhidas
    st = await api.resultsTest({ op: 'menuClick', text: 'Restore automatic widths' });
    assert.ok(W(st).nome! < widened);
    assert.deepEqual(st.custom, []);
    step('painel de resultados: redimensionar colunas (arrastar, limites, ajustar, mantém ao rodar de novo, recomeça noutra consulta, menu)');
  }

  // Ordenar o resultado, mover coluna e exportar do jeito que está na tela (painel de resultados)
  {
    const win = vscode.window as unknown as Record<string, unknown>;
    const saved = { pick: win.showQuickPick, save: win.showSaveDialog, info: win.showInformationMessage };
    const out = join(dir, 'tela.csv');
    win.showQuickPick = async (items: { format?: string }[]) => items.find((i) => i.format === 'csv');
    win.showSaveDialog = async () => vscode.Uri.file(out);
    win.showInformationMessage = async () => undefined;
    const exported = async (run: () => Thenable<unknown> | unknown): Promise<string[]> => {
      rmSync(out, { force: true });
      await run();
      for (let i = 0; i < 200 && !existsSync(out); i++) await new Promise((r) => setTimeout(r, 50));
      assert.ok(existsSync(out), 'o arquivo exportado não apareceu');
      const text = readFileSync(out, 'utf8');
      assert.equal(text[0], '\ufeff', 'marcado como UTF-8 por padrão: sem isso o Excel lê os acentos em Latin-1');
      return text.slice(1).trimEnd().split(/\r?\n/);
    };
    try {
      await api.runSql(sq.id, "SELECT 3 AS n, 'c' AS t UNION ALL SELECT 1, 'a' UNION ALL SELECT 2, 'b'");
      await waitFor('painel desenhar a consulta de 3 linhas', () => api.panelRendered());
      let st = await api.resultsTest({ op: 'headerClick', col: 'n' });
      assert.deepEqual(st.csort, [{ column: 'n', desc: false }]);
      assert.deepEqual(st.shown.map((r: string[]) => r[0]), ['1', '2', '3'], 'ordenou no painel, sem ir ao banco');
      assert.equal(st.headers[0], 'n ▲');
      st = await api.resultsTest({ op: 'headerClick', col: 'n' });
      assert.deepEqual(st.shown.map((r: string[]) => r[0]), ['3', '2', '1']);
      st = await api.resultsTest({ op: 'moveCol', col: 'n', to: 2 });
      assert.deepEqual(st.order, ['t', 'n'], 'mover a coluna n para o fim');
      assert.deepEqual(st.csort, [{ column: 'n', desc: true }], 'mover não mexe na ordenação');
      assert.deepEqual(st.shown[0], ['3', 'c'], '`shown` segue a ordem dos dados; a da tela está em `order`');

      // o comando "Exportar resultado" (sem passar pela webview) já sabe a ordem da tela
      let csv = await exported(() => vscode.commands.executeCommand('dbaser.exportResults'));
      assert.deepEqual(csv, ['t,n', 'c,3', 'b,2', 'a,1']);
      // o botão da webview manda a visão junto
      st = await api.resultsTest({ op: 'headerClick', col: 'n' }); // volta à ordem original
      csv = await exported(() => api.resultsTest({ op: 'export' }));
      assert.deepEqual(csv, ['t,n', 'c,3', 'a,1', 'b,2'], 'sem ordenação as linhas voltam à ordem em que vieram; a das colunas fica');
      // rodar a mesma consulta de novo mantém a ordem das colunas
      await api.runSql(sq.id, "SELECT 3 AS n, 'c' AS t UNION ALL SELECT 1, 'a' UNION ALL SELECT 2, 'b'");
      await waitFor('painel redesenhar', () => api.panelRendered());
      st = await api.resultsTest({ op: 'headerMenu', col: 'n' });
      assert.ok(st.menu.includes('Restore column order'), st.menu.join(' | '));
      st = await api.resultsTest({ op: 'menuClick', text: 'Restore column order' });
      assert.deepEqual(st.order, ['n', 't']);
      step('painel de resultados: ordenar no cliente, mover coluna e exportar do jeito que está na tela');

      // filtros das colunas: a exportação (pelo comando e pelo botão) leva só o que está na tela e o aviso diz quantas ficaram
      const infos: string[] = [];
      win.showInformationMessage = async (m: string) => { infos.push(m); return undefined; };
      const SQL = "SELECT 3 AS n, 'c' AS t UNION ALL SELECT 1, 'a' UNION ALL SELECT 2, 'b'";
      const ns = (s: Record<string, any>) => s.shown.map((r: string[]) => r[0]);
      st = await api.resultsTest({ op: 'colFilter', col: 't', q: 'a|c', close: true });
      assert.deepEqual(ns(st), ['3', '1']);
      csv = await exported(() => vscode.commands.executeCommand('dbaser.exportResults'));
      assert.deepEqual(csv, ['n,t', '3,c', '1,a']);
      await api.resultsTest({ op: 'headerClick', col: 'n' }); // junto com a ordenação
      csv = await exported(() => api.resultsTest({ op: 'export' }));
      assert.deepEqual(csv, ['n,t', '1,a', '3,c']);
      await waitFor('o aviso de que só saíram as linhas filtradas', () => infos.some((m) => /pass the column filters were exported: 2 of 3/.test(m)));
      // a mesma consulta de novo mantém o filtro; outra, mesmo com as mesmas colunas, começa sem ele
      await api.runSql(sq.id, SQL);
      await waitFor('painel redesenhar a mesma consulta', () => api.panelRendered());
      assert.deepEqual(ns(await api.resultsTest({ op: 'noop' })), ['1', '3']);
      await api.runSql(sq.id, "SELECT 7 AS n, 'x' AS t UNION ALL SELECT 8, 'a'");
      await waitFor('painel desenhar a outra consulta', () => api.panelRendered());
      st = await api.resultsTest({ op: 'noop' });
      assert.deepEqual([ns(st), st.unfilter], [['7', '8'], false], 'um filtro antigo não esconde linhas de outra consulta');
      step('painel de resultados: filtro por coluna, exportar segue o filtro, a mesma consulta o mantém e outra começa sem ele');
    } finally {
      win.showQuickPick = saved.pick;
      win.showSaveDialog = saved.save;
      win.showInformationMessage = saved.info;
      rmSync(out, { force: true });
    }
  }

  // Copiar como / exportar só a seleção (painel de resultados)
  {
    const win = vscode.window as unknown as Record<string, unknown>;
    const saved = { save: win.showSaveDialog, info: win.showInformationMessage, input: win.showInputBox };
    const sentinel = '«nada copiado»';
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    /** Roda `run` e devolve o que foi parar na área de transferência (a webview manda à extensão, que formata e copia). */
    const clip = async (run: () => Promise<unknown>): Promise<string> => {
      await vscode.env.clipboard.writeText(sentinel);
      await run();
      for (let i = 0; i < 200; i++) {
        const t = await vscode.env.clipboard.readText();
        if (t !== sentinel) return t;
        await sleep(50);
      }
      throw new Error('nada foi copiado');
    };
    const exportedTo = async (file: string, run: () => Promise<unknown>): Promise<string> => {
      rmSync(file, { force: true });
      await run();
      for (let i = 0; i < 200 && !existsSync(file); i++) await sleep(50);
      assert.ok(existsSync(file), 'o arquivo exportado não apareceu');
      return readFileSync(file, 'utf8');
    };
    const out = join(dir, 'selecao.md');
    const out2 = join(dir, 'tela.json');
    win.showInformationMessage = async () => undefined;
    try {
      await api.runSql(sq.id, 'SELECT id, nome FROM cliente ORDER BY id');
      await waitFor('painel desenhar a consulta da tabela cliente', () => api.panelRendered());
      // SQL INSERT: a tabela vem do próprio SELECT (uma tabela só) e as aspas do dialeto do banco
      await api.resultsTest({ op: 'click', r: 0, col: 'id' });
      await api.resultsTest({ op: 'click', r: 1, col: 'nome', shift: true });
      let text = await clip(() => api.resultsTest({ op: 'rows', action: 'copy', format: 'sqlInsert', scope: 'cells' }));
      assert.equal(text, `INSERT INTO "cliente" ("id", "nome") VALUES (1, 'Ana');\nINSERT INTO "cliente" ("id", "nome") VALUES (2, 'Bruno');`);
      // SQL IN: só a coluna id
      await api.resultsTest({ op: 'click', r: 0, col: 'id' });
      await api.resultsTest({ op: 'click', r: 1, col: 'id', shift: true });
      text = await clip(() => api.resultsTest({ op: 'rows', action: 'copy', format: 'sqlIn', scope: 'cells' }));
      assert.equal(text, '"id" IN (1, 2)');
      // "Linhas" leva as linhas inteiras mesmo com só uma coluna marcada
      text = await clip(() => api.resultsTest({ op: 'rows', action: 'copy', format: 'csv', scope: 'rows' }));
      assert.equal(text, 'id,nome\r\n1,Ana\r\n2,Bruno');
      const md = await clip(() => api.resultsTest({ op: 'rows', action: 'copy', format: 'markdown', scope: 'rows' }));
      assert.equal(md.split('\n').length, 4);
      assert.ok(md.includes('| Bruno |') && /^\|\s+id \| nome\s+\|$/.test(md.split('\n')[0]!), md);

      // exportar a seleção: o arquivo tem o mesmo texto que "copiar", com quebra de linha no fim
      win.showSaveDialog = async () => vscode.Uri.file(out);
      assert.equal(await exportedTo(out, () => api.resultsTest({ op: 'rows', action: 'export', format: 'markdown', scope: 'rows' })), md + '\n');
      // exportar tudo, com a coluna que foi arrastada: o formato já vem escolhido do menu (sem lista) e a ordem é a da tela
      await api.resultsTest({ op: 'moveCol', col: 'id', to: 2 });
      win.showSaveDialog = async () => vscode.Uri.file(out2);
      assert.equal(await exportedTo(out2, () => api.resultsTest({ op: 'rows', action: 'export', format: 'jsonCompact', scope: 'all' })), '[{"nome":"Ana","id":1},{"nome":"Bruno","id":2}]\n');

      // sem uma tabela só (nenhum FROM): pergunta o nome; cancelar não copia nada
      await api.runSql(sq.id, "SELECT 1 AS a, 'x' AS b");
      await waitFor('painel desenhar a consulta sem tabela', () => api.panelRendered());
      win.showInputBox = async () => 'main.minha_tab';
      text = await clip(() => api.resultsTest({ op: 'rows', action: 'copy', format: 'sqlInsert', scope: 'all' }));
      assert.equal(text, `INSERT INTO "main"."minha_tab" ("a", "b") VALUES (1, 'x');`);
      // a grade acende o que foi copiado, quando a extensão confirma (aqui e no Ctrl+C)
      const flashes = async (): Promise<number> => (await api.resultsTest({ op: 'noop' })).flashed;
      let lit = 0;
      for (let i = 0; i < 40 && lit === 0; i++) { lit = await flashes(); if (!lit) await sleep(50); }
      assert.ok(lit > 0, 'copiar como acende as células');
      await api.resultsTest({ op: 'click', r: 0, col: 'b' });
      assert.equal(await clip(() => api.resultsTest({ op: 'key', key: 'c', ctrl: true })), 'x');
      for (let i = 0; i < 40 && (await flashes()) === lit; i++) await sleep(50);
      assert.equal(await flashes(), lit + 1, 'Ctrl+C também, uma vez');
      win.showInputBox = async () => undefined;
      await vscode.env.clipboard.writeText(sentinel);
      await api.resultsTest({ op: 'rows', action: 'copy', format: 'sqlInsert', scope: 'all' });
      await sleep(600);
      assert.equal(await vscode.env.clipboard.readText(), sentinel, 'desistir do nome da tabela não copia nada');
      assert.equal(await flashes(), lit + 1, 'e não acende nada');

      step('painel de resultados: copiar como (SQL INSERT/IN, CSV, Markdown), exportar a seleção e a tela, nome da tabela');
    } finally {
      win.showSaveDialog = saved.save;
      win.showInformationMessage = saved.info;
      win.showInputBox = saved.input;
      rmSync(out, { force: true });
      rmSync(out2, { force: true });
    }
  }

  // Limite de linhas: 200 por padrão; o botão grava a configuração e repete a consulta só quando precisa (e só se ela apenas lê)
  {
    const win = vscode.window as unknown as Record<string, unknown>;
    const saved = { input: win.showInputBox, info: win.showInformationMessage };
    const cfg = () => vscode.workspace.getConfiguration('dbaser');
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const notes: string[] = [];
    win.showInformationMessage = async (m: string) => { notes.push(m); return undefined; };
    type Shown = { rowCount: number; truncated: boolean; limit?: { rows: number; all: boolean } };
    const shown = (): Shown | undefined => {
      const m = api.lastPanelMessage();
      return m?.type === 'result' ? { rowCount: m.result.rowCount, truncated: m.result.truncated, limit: m.limit } : undefined;
    };
    const until = async (what: string, ok: (s: Shown) => boolean): Promise<Shown> => waitFor(what, () => { const s = shown(); return s && ok(s) && s; });
    const rows500 = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 500) SELECT x FROM c';
    try {
      assert.equal(cfg().inspect('maxRows')?.defaultValue, 200, 'o padrão é 200');
      assert.equal(cfg().get('maxRows'), 200);
      await api.runSql(sq.id, rows500);
      let s = await until('resultado cortado em 200', (r) => r.rowCount === 200);
      assert.deepEqual([s.truncated, s.limit], [true, { rows: 200, all: false }]);
      let st = await api.resultsTest({ op: 'noop' });
      assert.match(st.limit.stats, /^200\+ rows · /, '200+ no contador');
      assert.equal(st.limit.label, 'Limit: 200 ▾');

      // 300: grava a configuração e repete a consulta (o resultado estava cortado)
      await api.resultsTest({ op: 'limit', value: 300 });
      s = await until('repetir com 300', (r) => r.rowCount === 300);
      assert.deepEqual([s.truncated, s.limit], [true, { rows: 300, all: false }]);
      assert.equal(cfg().get('maxRows'), 300, 'o botão grava a configuração');
      // todas: vem tudo (500), sem corte, e a configuração fica 0
      await api.resultsTest({ op: 'limit', value: 'all' });
      s = await until('repetir com todas', (r) => r.rowCount === 500);
      assert.deepEqual([s.truncated, s.limit], [false, { rows: 100_000_000, all: true }]);
      assert.equal(cfg().get('maxRows'), 0);
      st = await api.resultsTest({ op: 'noop' });
      assert.equal(st.limit.label, 'Limit: all ▾');
      assert.match(st.limit.stats, /^500 rows · /);

      // veio tudo e o limite novo cabe: grava e NÃO repete a consulta (o mesmo resultado continua na tela)
      const before = api.lastPanelMessage();
      win.showInputBox = async () => '1.000';
      await api.resultsTest({ op: 'limit', value: 'ask' }, 'reply');
      assert.equal(cfg().get('maxRows'), 1000, '"Outro valor" aceita 1.000');
      assert.equal(api.lastPanelMessage(), before, 'não repetiu: já tinha vindo tudo');
      // lixo digitado ou cancelar: nada muda
      win.showInputBox = async () => 'muitas';
      await api.resultsTest({ op: 'limit', value: 'ask' }, 'reply');
      win.showInputBox = async () => undefined;
      await api.resultsTest({ op: 'limit', value: 'ask' }, 'reply');
      await api.resultsTest({ op: 'limit', value: -5 }, 'reply');
      assert.equal(cfg().get('maxRows'), 1000);
      assert.equal(api.lastPanelMessage(), before);
      // menor que o que está na tela: repete para mostrar menos, marcando como cortado
      await api.resultsTest({ op: 'limit', value: 50 });
      s = await until('repetir com 50', (r) => r.rowCount === 50);
      assert.deepEqual([s.truncated, s.limit], [true, { rows: 50, all: false }]);

      // comando que ESCREVE (INSERT ... RETURNING) nunca é repetido: o limite é gravado e o aviso diz por quê
      await cfg().update('maxRows', 200, vscode.ConfigurationTarget.Global);
      await api.runSql(sq.id, 'CREATE TABLE lim_tmp(x INTEGER)');
      await api.runSql(sq.id, 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 300) INSERT INTO lim_tmp SELECT x FROM c RETURNING x');
      s = await until('INSERT ... RETURNING cortado em 200', (r) => r.rowCount === 200);
      assert.equal(s.truncated, true);
      const written = api.lastPanelMessage();
      await api.resultsTest({ op: 'limit', value: 500 }, 'reply');
      assert.equal(cfg().get('maxRows'), 500, 'o limite é gravado');
      assert.equal(api.lastPanelMessage(), written, 'o INSERT não foi repetido');
      assert.ok(notes.some((n) => /was not repeated because it may write/.test(n)), notes.join(' | '));
      const counted = await api.runSql(sq.id, 'SELECT count(*) FROM lim_tmp');
      assert.equal(Number(counted!.rows[0]![0]), 300, 'a tabela tem as 300 linhas de UMA execução, não 600');
      await api.runSql(sq.id, 'DROP TABLE lim_tmp');
      step('limite de linhas: 200 por padrão, "200+", botão grava e repete só quando precisa (300, todas, outro valor, menos), não repete o que escreve');
    } finally {
      win.showInputBox = saved.input;
      win.showInformationMessage = saved.info;
      await cfg().update('maxRows', undefined, vscode.ConfigurationTarget.Global);
      await api.runSql(sq.id, 'DROP TABLE IF EXISTS lim_tmp').catch(() => undefined);
    }
  }

  // Exportar um resultado cortado no limite (padrão 200): oferece repetir a consulta para levar tudo
  {
    const win = vscode.window as unknown as Record<string, unknown>;
    const saved = { pick: win.showQuickPick, save: win.showSaveDialog, info: win.showInformationMessage };
    const out = join(dir, 'cortado.csv');
    const infos: string[] = [];
    const asked: string[][] = [];
    let wantAll = true;
    win.showQuickPick = async (items: { all?: boolean; format?: string; label?: string }[]) => {
      asked.push(items.map((i) => i.label ?? ''));
      return items.find((i) => i.all === wantAll) ?? items.find((i) => i.format === 'csv');
    };
    win.showSaveDialog = async () => vscode.Uri.file(out);
    win.showInformationMessage = async (m: string) => { infos.push(m); return undefined; };
    const exported = async (): Promise<string[]> => {
      rmSync(out, { force: true });
      await vscode.commands.executeCommand('dbaser.exportResults');
      for (let i = 0; i < 200 && !existsSync(out); i++) await new Promise((r) => setTimeout(r, 50));
      assert.ok(existsSync(out), 'o arquivo exportado não apareceu');
      return readFileSync(out, 'utf8').trimEnd().split(/\r?\n/);
    };
    try {
      await api.runSql(sq.id, 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 500) SELECT x FROM c ORDER BY x');
      await waitFor('painel desenhar o resultado cortado', () => api.panelRendered());
      assert.equal((api.lastPanelMessage() as { result: { rowCount: number } }).result.rowCount, 200);
      // "todas": repete a consulta sem o corte (até dbaser.exportMaxRows) e leva as 500
      let csv = await exported();
      assert.equal(csv.length, 501, 'cabeçalho + as 500 linhas, não só as 200 carregadas');
      assert.deepEqual([csv[1], csv[500]], ['1', '500']);
      assert.deepEqual(asked[0], ['Only the loaded rows', 'All rows'], 'a pergunta só aparece porque o resultado foi cortado');
      assert.ok(!infos.some((m) => /limited/.test(m)), 'sem aviso de corte quando saiu tudo');
      // "só as carregadas": as 200, e o aviso diz que foi cortado
      wantAll = false;
      infos.length = 0;
      csv = await exported();
      assert.equal(csv.length, 201);
      assert.ok(infos.some((m) => /limited to 200 rows.*dbaser\.maxRows/.test(m)), infos.join(' | '));
      step('exportar resultado cortado no limite: pergunta "só as carregadas" ou "todas" (repete a consulta), e avisa do corte');
    } finally {
      win.showQuickPick = saved.pick;
      win.showSaveDialog = saved.save;
      win.showInformationMessage = saved.info;
      rmSync(out, { force: true });
    }
  }

  // Consultas sem nome: o DBaser guarda uma cópia e a recupera (o VS Code não faz backup na janela de desenvolvimento).
  // A recarga de verdade da janela é o teste `npm run test:reload`; aqui os casos de borda, dentro do host.
  {
    const win = vscode.window as unknown as Record<string, unknown>;
    const savedInfo = win.showInformationMessage;
    win.showInformationMessage = async () => undefined;
    const u = api.unsaved;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const keep = () => vscode.workspace.getConfiguration('dbaser');
    const onDisk = (): { scopes: Record<string, Record<string, { text: string; connectionId?: string }>> } => JSON.parse(readFileSync(u.file.fsPath, 'utf8'));
    const mine = () => onDisk().scopes[u.scope] ?? {};
    const closeAll = async () => {
      for (let i = 0; i < 12 && vscode.window.tabGroups.all.some((g) => g.tabs.some((t) => t.input instanceof vscode.TabInputText && t.input.uri.scheme === 'untitled')); i++) {
        await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
        await sleep(60);
      }
      await sleep(400); // a ligação do editor fechado é solta depois de 250 ms (o próximo sem nome reaproveita o endereço)
    };
    const newDoc = async (text: string, language = 'sql'): Promise<vscode.TextDocument> => {
      const doc = await vscode.workspace.openTextDocument({ language, content: text });
      await vscode.window.showTextDocument(doc, { preview: false });
      return doc;
    };
    const waitStored = async (uri: string, ok: (e: { text: string; connectionId?: string } | undefined) => boolean, what: string) => {
      for (let i = 0; i < 80; i++) {
        let e: { text: string; connectionId?: string } | undefined;
        try { e = mine()[uri]; } catch { e = undefined; }
        if (ok(e)) return e;
        await sleep(50);
      }
      throw new Error(`Timeout esperando: ${what}`);
    };
    try {
      await closeAll();
      for (const k of Object.keys(u.snapshot())) await u.put(k, { text: '', languageId: 'sql', at: 0 }); // limpa o que sobrou de outros testes
      // 1) digitou numa consulta nova ligada a uma conexão: a cópia vai para o disco logo (texto exato, conexão, só deste lugar)
      await vscode.commands.executeCommand('dbaser.newQuery', { type: 'connection', config: sq });
      const doc = vscode.window.activeTextEditor!.document;
      const uri = doc.uri.toString();
      await vscode.window.activeTextEditor!.edit((b) => b.insert(new vscode.Position(0, 0), "select 'José'\n-- rascunho"));
      let entry = await waitStored(uri, (e) => !!e && e.text.includes('José'), 'a cópia ir para o disco');
      assert.equal(entry!.text.replace(/\r\n/g, '\n'), "select 'José'\n-- rascunho");
      assert.equal(entry!.connectionId, sq.id, 'a conexão ligada ao editor vai junto');
      // 2) mudou: a cópia acompanha; apagou tudo: o rascunho some (um editor em branco não é rascunho)
      await vscode.window.activeTextEditor!.edit((b) => b.insert(new vscode.Position(0, 0), 'explain '));
      await waitStored(uri, (e) => !!e && e.text.startsWith('explain select'), 'a cópia acompanhar a edição');
      await vscode.window.activeTextEditor!.edit((b) => b.delete(new vscode.Range(0, 0, doc.lineCount, 0)));
      await waitStored(uri, (e) => e === undefined, 'o rascunho sumir quando o texto fica em branco');
      // 3) fechar a aba (descartar) apaga o rascunho
      await vscode.window.activeTextEditor!.edit((b) => b.insert(new vscode.Position(0, 0), 'select 3'));
      await waitStored(uri, (e) => !!e, 'a cópia de novo');
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
      await waitStored(uri, (e) => e === undefined, 'o rascunho sumir ao fechar a aba');
      await sleep(450);
      assert.equal(api.bindingOf(doc), undefined, 'fechar o editor sem nome solta a conexão ligada a ele (o endereço é reaproveitado)');
      // 4) texto puro (não é consulta) e editor de arquivo salvo não entram
      const plain = await newDoc('anotação solta', 'plaintext');
      await sleep(700);
      assert.equal(mine()[plain.uri.toString()], undefined, 'texto puro sem conexão não é consulta');
      await closeAll();
      // 5) configuração desligada: nada é guardado
      await keep().update('keepUnsavedQueries', false, vscode.ConfigurationTarget.Global);
      const off = await newDoc('select 5');
      await sleep(900);
      assert.equal(mine()[off.uri.toString()], undefined, 'com dbaser.keepUnsavedQueries desligado não guarda');
      await keep().update('keepUnsavedQueries', undefined, vscode.ConfigurationTarget.Global);
      await closeAll();

      // ---- recuperar (o que um host anterior deixou no disco) ----
      const at = Date.now();
      // 6) aba que existe e está VAZIA (o VS Code restaurou a aba, mas não o texto): recebe o texto e a conexão de volta
      const empty = await newDoc('');
      await u.put(empty.uri.toString(), { text: "select 42 -- de volta\nfrom t", languageId: 'sql', connectionId: sq.id, at });
      let r = await u.restore();
      assert.deepEqual(r, { filled: 1, reopened: 0 });
      assert.equal(empty.getText().replace(/\r\n/g, '\n'), "select 42 -- de volta\nfrom t");
      assert.equal(api.bindingOf(empty), sq.id, 'a conexão volta ligada');
      await closeAll();
      // 7) aba que o VS Code já restaurou COM texto (janela normal, hot exit): fica como está
      const kept = await newDoc('texto que o VS Code restaurou');
      await u.put(kept.uri.toString(), { text: 'versão antiga da cópia', languageId: 'sql', at });
      r = await u.restore();
      assert.deepEqual(r, { filled: 0, reopened: 0 });
      assert.equal(kept.getText(), 'texto que o VS Code restaurou');
      // 8) o mesmo texto já está aberto sob outro nome: não duplica
      await u.put('untitled:Untitled-77', { text: 'texto que o VS Code restaurou', languageId: 'sql', at });
      const before = vscode.workspace.textDocuments.filter((d) => d.uri.scheme === 'untitled').length;
      r = await u.restore();
      assert.deepEqual(r, { filled: 0, reopened: 0 });
      assert.equal(vscode.workspace.textDocuments.filter((d) => d.uri.scheme === 'untitled').length, before);
      assert.equal(u.snapshot()['untitled:Untitled-77'], undefined, 'o rascunho repetido é descartado');
      await closeAll();
      // 9) rascunho sem aba (VS Code fechado e aberto de novo): reabre numa aba nova, com a conexão, e o rascunho passa a ser dela
      await u.put('untitled:Untitled-88', { text: 'select 88 from reaberta', languageId: 'sql', connectionId: sq.id, at });
      r = await u.restore();
      assert.deepEqual(r, { filled: 0, reopened: 1 });
      const reopened = vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'untitled' && d.getText() === 'select 88 from reaberta')!;
      assert.ok(reopened, 'a consulta reaberta apareceu');
      assert.equal(reopened.languageId, 'sql');
      assert.equal(api.bindingOf(reopened), sq.id);
      await waitStored(reopened.uri.toString(), (e) => !!e, 'o rascunho trocar de endereço');
      assert.equal(mine()['untitled:Untitled-88'], undefined, 'o endereço antigo saiu');
      // 10) rodar de novo não duplica (o texto já está aberto)
      r = await u.restore();
      assert.deepEqual(r, { filled: 0, reopened: 0 });
      await closeAll();

      // ---- o arquivo ----
      // 11) rascunhos de OUTRO lugar (outra pasta, outra janela) no mesmo arquivo não são pisados
      const foreign = { text: 'de outra pasta', languageId: 'sql', at };
      const raw = onDisk();
      raw.scopes['file:///outra/pasta'] = { 'untitled:Untitled-1': foreign };
      writeFileSync(u.file.fsPath, JSON.stringify({ version: 1, scopes: raw.scopes }));
      const doc2 = await newDoc('select 11');
      await waitStored(doc2.uri.toString(), (e) => !!e, 'gravar de novo');
      assert.deepEqual(onDisk().scopes['file:///outra/pasta'], { 'untitled:Untitled-1': foreign }, 'o outro lugar continua igual');
      await closeAll();
      // 12) arquivo estragado (queda de energia no meio da escrita): vira vazio e é regravado inteiro, sem derrubar nada
      writeFileSync(u.file.fsPath, '{"version":1,"scopes":{"x":{"untitled:Untitled-1":{"te');
      const doc3 = await newDoc('select 12');
      await waitStored(doc3.uri.toString(), (e) => !!e && e.text === 'select 12', 'regravar o arquivo estragado');
      assert.ok(!existsSync(u.file.fsPath + '.tmp'), 'sem arquivo temporário sobrando');
      await closeAll();
      step('consultas sem nome: cópia no disco (texto, conexão), some ao esvaziar/fechar, só consulta, configuração; recuperar (aba vazia, aba já restaurada, texto repetido, aba nova); arquivo com outros lugares e estragado');
    } finally {
      win.showInformationMessage = savedInfo;
      await keep().update('keepUnsavedQueries', undefined, vscode.ConfigurationTarget.Global);
      await closeAll();
    }
  }

  // Cancelamento pelo comando, no meio de uma consulta de passo único (sem linhas até o fim)
  const long = api.runSql(sq.id, 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 4000000000) SELECT count(*) FROM c');
  await new Promise((r) => setTimeout(r, 800));
  const t0 = Date.now();
  await vscode.commands.executeCommand('dbaser.cancelQuery');
  assert.equal(await long, undefined);
  assert.ok(Date.now() - t0 < 5000, 'cancelamento demorou');
  const cancelled = api.lastPanelMessage();
  assert.match(cancelled?.type === 'error' ? cancelled.message : '', /canceled/i);
  const recovered = await api.runSql(sq.id, 'SELECT count(*) AS n FROM cliente');
  assert.deepEqual(recovered?.rows, [[2]]);
  step(`SQLite: cancelar mata a consulta em ${Date.now() - t0} ms e a conexão se recupera sozinha`);

  // 9. Bancos de servidor, pelo bundle real. Só roda se os contêineres de teste estiverem de pé (npm run test:db).
  const servers: Array<{ title: string; kind: string; port: number; options: Record<string, string>; secrets: Record<string, string> }> = [
    { title: 'PostgreSQL', kind: 'postgres', port: 55432, options: { host: '127.0.0.1', port: '55432', user: 'postgres', database: 'dbaser', ssl: 'prefer' }, secrets: { password: 'dbaser' } },
    { title: 'MySQL', kind: 'mysql', port: 53306, options: { host: '127.0.0.1', port: '53306', user: 'root', database: 'dbaser', ssl: 'prefer' }, secrets: { password: 'dbaser' } },
    { title: 'SQL Server', kind: 'mssql', port: 51433, options: { host: '127.0.0.1', port: '51433', user: 'sa', ssl: 'prefer' }, secrets: { password: 'Dbaser#2026pw' } },
  ];
  const created: string[] = [];
  for (const srv of servers) {
    if (!(await reachable(srv.port))) {
      console.log(`  - ${srv.title}: contêiner não está de pé, pulado (npm run test:db sobe)`);
      continue;
    }
    const c = await api.manager.add({ name: srv.title, kind: srv.kind, options: srv.options, secrets: srv.secrets });
    created.push(c.id);
    const r = await api.runSql(c.id, 'SELECT 1 AS n');
    assert.equal(Number(r?.rows[0]?.[0]), 1, `${srv.title}: SELECT 1`);
    const grid = await waitFor(`${srv.title}: webview desenhar`, () => api.panelRendered());
    assert.deepEqual([grid.mode, grid.columns], ['grid', 1]);
    const el = (await api.tree.getChildren()).find((e) => e.type === 'connection' && e.config.id === c.id)!;
    const kids = await api.tree.getChildren(el);
    assert.ok(kids.every((k) => k.type === 'node'), `${srv.title}: árvore devolveu erro: ${JSON.stringify(kids)}`);
    step(`${srv.title}: conecta pelo bundle, executa, grid desenhou, árvore expande (${kids.length} itens na raiz)`);
  }

  // Formulário de nova conexão (uma aba do editor). A página de verdade roda no VS Code de teste; o clique em "Salvar" é simulado com a
  // mesma mensagem que ela manda, então o que é conferido aqui é a lógica da extensão (validação, cofre de segredos, edição).
  if (await reachable(55432)) {
    const panel = api.forms.openNew();
    const init = await waitFor('formulário: página pronta', () => panel.sent.find((m) => m.type === 'init'));
    assert.equal(init.mode, 'new');
    const kinds = init.kinds as Array<{ kind: string; fields: Array<{ key: string; type: string }> }>;
    assert.ok(kinds.some((k) => k.kind === 'postgres') && kinds.some((k) => k.kind === 'mongodb'), 'a lista de tipos vem dos drivers');
    assert.equal(kinds.find((k) => k.kind === 'mongodb')!.fields.find((f) => f.key === 'uri')!.type, 'password', 'a string do Mongo pode ter senha: a página a mascara');
    assert.equal(api.forms.openNew(), panel, '"Nova conexão" de novo reaproveita a aba aberta, com o que já foi digitado');

    await panel.handle({ type: 'save', kind: 'postgres', name: 'pg-form', values: { host: '', port: 'abc', user: 'postgres' } });
    const bad = panel.sent.filter((m) => m.type === 'errors').at(-1)!.errors as Record<string, string>;
    assert.deepEqual([bad.host, bad.port], ['Required.', 'Enter a whole number.']);
    assert.equal(api.manager.list().some((c) => c.name === 'pg-form'), false, 'com erro nada é gravado');

    await panel.handle({ type: 'test', kind: 'postgres', values: { host: '127.0.0.1', port: '55432', user: 'postgres', password: 'errada', database: 'dbaser' } });
    const tBad = await waitFor('Testar com senha errada', () => panel.sent.find((m) => m.type === 'testResult'));
    assert.equal(tBad.ok, false);
    assert.match(String(tBad.message), /password|senha|authentication/i);
    panel.sent.length = 0;
    await panel.handle({ type: 'test', kind: 'postgres', values: { host: '127.0.0.1', port: '55432', user: 'postgres', password: 'dbaser', database: 'dbaser' } });
    const tOk = panel.sent.find((m) => m.type === 'testResult')!;
    assert.deepEqual([tOk.ok, /^Connected/.test(String(tOk.message))], [true, true], String(tOk.message));
    assert.equal(api.manager.list().some((c) => c.name === 'pg-form'), false, 'Testar não grava nada');

    await panel.handle({ type: 'save', kind: 'postgres', name: 'pg-form', values: { host: '127.0.0.1', port: '55432', user: 'postgres', password: 'dbaser', database: 'dbaser', ssl: 'prefer' } });
    const wiz = api.manager.list().find((c) => c.name === 'pg-form');
    assert.ok(wiz, 'o formulário deveria ter criado a conexão');
    created.push(wiz.id);
    await waitFor('a aba fecha ao salvar', () => api.forms.list().length === 0);
    assert.deepEqual(wiz.options, { host: '127.0.0.1', port: '55432', user: 'postgres', database: 'dbaser', allDatabases: 'false', ssl: 'prefer', ssh: 'false' });
    assert.equal('password' in wiz.options, false, 'a senha não pode ficar na configuração');
    const who = await api.runSql(wiz.id, 'SELECT current_user AS u');
    assert.deepEqual(who?.rows, [['postgres']]); // só autentica se a senha foi para o cofre de segredos e voltou
    step('formulário: valida, testa sem gravar, cria a conexão Postgres, senha vai para o cofre (não para a configuração) e autentica');

    // Editar: a página recebe os valores atuais, mas nunca a senha (só "há uma guardada"); senha em branco mantém; opcional em branco limpa.
    const editPanel = api.forms.openEdit(wiz);
    assert.equal(api.forms.openEdit(wiz), editPanel, 'editar a mesma conexão reaproveita a aba');
    const editInit = await waitFor('formulário de edição pronto', () => editPanel.sent.find((m) => m.type === 'init'));
    assert.deepEqual([editInit.mode, editInit.kind, editInit.name], ['edit', 'postgres', 'pg-form']);
    assert.deepEqual(editInit.secretsSet, { password: true });
    const current = editInit.values as Record<string, string>;
    assert.deepEqual([current.host, current.port, current.user, current.database], ['127.0.0.1', '55432', 'postgres', 'dbaser']);
    assert.equal(current.password, undefined, 'a senha atual não pode ir para a página');
    assert.equal(JSON.stringify(editInit).includes('"dbaser"'), true); // o banco se chama dbaser, a senha também: só o banco aparece (em "database")
    assert.equal(/"password":"/.test(JSON.stringify(editInit)), false);
    await editPanel.handle({ type: 'save', kind: 'postgres', name: 'pg-editada', values: { ...current, password: '', database: '' } });
    const edited = api.manager.get(wiz.id)!;
    assert.equal(edited.name, 'pg-editada');
    assert.equal('database' in edited.options, false, 'campo opcional em branco deve ser removido');
    const db = await api.runSql(wiz.id, 'SELECT current_database() AS d, current_user AS u');
    assert.deepEqual(db?.rows, [['postgres', 'postgres']]); // sem banco → padrão do usuário; senha mantida, senão não autenticaria
    step('editar conexão: valores atuais pré-preenchidos (sem a senha), senha mantida, campo opcional limpo, reconecta com os novos dados');

    // "Todos os bancos do servidor": a árvore lista os bancos; cada um abre na sua sessão (conexão derivada)
    await api.manager.update(wiz.id, { options: { ...edited.options, allDatabases: 'true', database: 'dbaser' } });
    const connEl = (await api.tree.getChildren()).find((e) => e.type === 'connection' && e.config.id === wiz.id)!;
    const dbs = await api.tree.getChildren(connEl);
    const dbNodes = dbs.filter((e) => e.type === 'node');
    assert.deepEqual(dbNodes.map((e) => e.type === 'node' && e.node.label).slice(0, 1), ['dbaser']);
    assert.ok(dbNodes.some((e) => e.type === 'node' && e.node.label === 'postgres'));
    assert.equal(api.tree.getTreeItem(dbNodes[0]!).contextValue, 'database.scope.erd');
    const inside = await api.tree.getChildren(dbNodes[0]!);
    assert.deepEqual(inside.map((e) => e.type === 'node' && e.node.label), ['Schemas', 'Foreign servers'], 'dentro do banco: Esquemas e Servidores Externos');
    assert.ok(inside.every((e) => e.type === 'node' && e.node.ref.kind === 'folder' && e.connectionId === `${wiz.id}#dbaser`));
    const insideSchemas = await api.tree.getChildren(inside[0]!);
    assert.ok(insideSchemas.every((e) => e.type === 'node' && e.node.ref.kind === 'schema' && e.connectionId === `${wiz.id}#dbaser`));
    assert.ok(insideSchemas.some((e) => e.type === 'node' && e.node.label === 'public' && e.node.description === 'Default'));
    const other = dbNodes.find((e) => e.type === 'node' && e.node.label === 'postgres')!;
    const otherDb = await api.runSql(other.type === 'node' && other.node.scope ? `${wiz.id}#${other.node.scope}` : '', 'SELECT current_database() AS d');
    assert.deepEqual(otherDb?.rows, [['postgres']]);
    await api.manager.update(wiz.id, { options: { ...edited.options } });
    step('PostgreSQL "todos os bancos": a árvore lista os bancos, cada um numa sessão própria');
  }

  // SQL Server: GO separa lotes pelo fluxo real do editor (selecionar tudo + executar)
  const mssql = api.manager.list().find((c) => c.kind === 'mssql');
  if (mssql) {
    await vscode.commands.executeCommand('dbaser.newQuery', { type: 'connection', config: mssql });
    const ed = vscode.window.activeTextEditor!;
    await ed.edit((b) => b.insert(new vscode.Position(0, 0), 'SELECT 1 AS a\nGO\nSELECT 2 AS b\nGO\n'));
    ed.selection = new vscode.Selection(0, 0, ed.document.lineCount, 0);
    await vscode.commands.executeCommand('dbaser.runQuery');
    const last = await waitFor('resultado do script com GO', () => {
      const m = api.lastPanelMessage();
      return m?.type === 'result' && m.result.columns[0]?.name === 'b' && m;
    });
    assert.deepEqual(last.type === 'result' && last.result.rows, [[2]]);
    step('SQL Server: script com GO executa em lotes, pelo editor');
  }

  // 10. Redis, MongoDB e Databricks. Redis/Mongo só rodam se os contêineres de teste estiverem de pé (npm run test:db).
  if (await reachable(56379)) {
    const redis = await api.manager.add({ name: 'redis', kind: 'redis', options: { host: '127.0.0.1', port: '56379', ssl: 'disable' }, secrets: { password: 'dbaser' } });
    created.push(redis.id);
    await api.runSql(redis.id, 'FLUSHALL\nSET k 1\nSET user:1:name Ana\nHSET user:1 nome Ana idade 30\nRPUSH fila a b c');
    // árvore: db0 → pasta "user" → chave "1" (hash) → prévia pelo comando de contexto
    const rEl = (await api.tree.getChildren()).find((e) => e.type === 'connection' && e.config.id === redis.id)!;
    const dbs = await api.tree.getChildren(rEl);
    const level1 = await api.tree.getChildren(dbs[0]!);
    const userFolder = level1.find((e) => e.type === 'node' && e.node.label === 'user')!;
    assert.equal(api.tree.getTreeItem(userFolder).contextValue, 'folder');
    const hashKey = (await api.tree.getChildren(userFolder)).find((e) => e.type === 'node' && e.node.ref.kind === 'key')!;
    assert.equal(api.tree.getTreeItem(hashKey).contextValue, 'key.data');
    await vscode.commands.executeCommand('dbaser.previewTable', hashKey);
    const prev = await waitFor('prévia da chave Redis', () => {
      const m = api.lastPanelMessage();
      return m?.type === 'result' && m.result.columns[0]?.name === 'field' && m;
    });
    assert.deepEqual(prev.type === 'result' && prev.result.rows, [['nome', 'Ana'], ['idade', '30']]);
    step('Redis: árvore (pasta → chave com tipo) e "Ver dados" da chave (SELECT + HSCAN)');

    // editor próprio do Redis: linguagem dbaser-redis, um comando por linha
    await vscode.commands.executeCommand('dbaser.newQuery', rEl);
    const ed = vscode.window.activeTextEditor!;
    assert.equal(ed.document.languageId, 'dbaser-redis');
    await ed.edit((b) => b.insert(new vscode.Position(0, 0), '# comentário\nSET k 1\nGET k\nPING'));
    ed.selection = new vscode.Selection(2, 1, 2, 1); // linha "GET k"
    await vscode.commands.executeCommand('dbaser.runQuery');
    const got = await waitFor('GET pelo editor Redis', () => {
      const m = api.lastPanelMessage();
      return m?.type === 'result' && m.title === 'redis' && m.result.rows[0]?.[0] === '1' && m;
    });
    assert.deepEqual(got.type === 'result' && got.result.columns.map((c) => c.name), ['value']);
    ed.selection = new vscode.Selection(0, 0, 3, 4); // seleção: roda as linhas em sequência
    await vscode.commands.executeCommand('dbaser.runQuery');
    await waitFor('PING', () => {
      const m = api.lastPanelMessage();
      return m?.type === 'result' && m.result.rows[0]?.[0] === 'PONG' && m;
    });
    step('Redis: editor com linguagem própria; Ctrl+Enter roda a linha do cursor, e a seleção roda em sequência');

    // aba de dados editável de uma chave (hash): a mesma grade dos bancos relacionais (duplo clique, Salvar...)
    {
      await api.runSql(redis.id, 'DEL edit:hash');
      await api.runSql(redis.id, 'HSET edit:hash nome Ana idade 30 cidade Recife');
      const el = { type: 'node', connectionId: redis.id, node: { ref: { kind: 'key', path: ['0', 'edit', 'hash'], copyText: 'edit:hash', meta: { type: 'hash' } }, label: 'hash', hasChildren: false } } as TreeElement;
      await vscode.commands.executeCommand('dbaser.openTable', el);
      const rtab = api.tableTabs.list().at(-1)!;
      let rs = await rtab.settled();
      assert.deepEqual(rs.columns, ['field', 'value']);
      assert.deepEqual(rs.shown.slice(0, 3), [['cidade', 'Recife'], ['idade', '30'], ['nome', 'Ana']]);
      assert.match(rs.note, /^hash · 3 elements · no TTL/);
      assert.equal(rtab.lastMessage!.table.editable, true);
      assert.match(rs.filter === '' ? 'ok' : 'x', /ok/);
      // editar um valor, inserir uma linha, excluir outra e salvar
      await rtab.test({ op: 'edit', r: 1, col: 'value', text: '31' });
      await rtab.test({ op: 'addRow' });
      await rtab.test({ op: 'edit', r: 3, col: 'field', text: 'pais' });
      await rtab.test({ op: 'edit', r: 3, col: 'value', text: 'BR' });
      await rtab.test({ op: 'delete', r: 0 });
      rs = await rtab.test({ op: 'save' }, 'reply');
      assert.match(rs.note, /3 changes saved/);
      assert.deepEqual(rs.shown.slice(0, 3), [['idade', '31'], ['nome', 'Ana'], ['pais', 'BR']]);
      assert.deepEqual((await api.runSql(redis.id, 'HGETALL edit:hash'))?.rows.sort(), [['idade', '31'], ['nome', 'Ana'], ['pais', 'BR']]);
      // outra sessão mexe no campo depois da leitura: a gravação é recusada, e o que foi digitado continua na tela
      await api.runSql(redis.id, 'HSET edit:hash idade 99');
      await rtab.test({ op: 'edit', r: 0, col: 'value', text: '1' });
      rs = await rtab.test({ op: 'save' }, 'reply'); // a resposta imediata ("Saving…") e a tela redesenhada com o erro
      assert.equal(rs.noteClass, 'error');
      assert.match(rs.note, /"idade" was changed/);
      assert.equal(rs.save, 'Save (1)', 'a alteração segue pendente');
      assert.deepEqual((await api.runSql(redis.id, 'HGET edit:hash idade'))?.rows, [['99']]);
      await rtab.test({ op: 'discard' });
      // chave string: uma linha só, sem inserir nem excluir, e o TTL fica
      await api.runSql(redis.id, 'SET edit:str antigo');
      await api.runSql(redis.id, 'EXPIRE edit:str 3600');
      const sel = { type: 'node', connectionId: redis.id, node: { ref: { kind: 'key', path: ['0', 'edit', 'str'], copyText: 'edit:str', meta: { type: 'string' } }, label: 'str', hasChildren: false } } as TreeElement;
      await vscode.commands.executeCommand('dbaser.openTable', sel);
      const stab = api.tableTabs.list().at(-1)!;
      await stab.settled();
      assert.deepEqual([stab.lastMessage!.table.canInsert, stab.lastMessage!.table.canDelete], [false, false]);
      await stab.test({ op: 'edit', r: 0, col: 'value', text: 'novo' });
      await stab.test({ op: 'save' }, 'reply');
      assert.deepEqual((await api.runSql(redis.id, 'GET edit:str'))?.rows, [['novo']]);
      assert.ok(Number((await api.runSql(redis.id, 'TTL edit:str'))?.rows[0]?.[0]) > 3000, 'o TTL foi mantido');
      stab.dispose();
      rtab.dispose();
      await api.runSql(redis.id, 'DEL edit:hash edit:str');
      step('Redis: aba de dados editável — editar célula, inserir, excluir e salvar; recusa se a chave mudou por fora; string mantém o TTL');
    }

    // um arquivo JavaScript comum NÃO é editor de consulta: o Ctrl+Enter não faz nada
    const plain = await vscode.workspace.openTextDocument({ language: 'javascript', content: 'db.x.find()' });
    await vscode.window.showTextDocument(plain);
    const before = api.lastPanelMessage();
    await vscode.commands.executeCommand('dbaser.runQuery');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(api.lastPanelMessage(), before, 'um JS comum não pode disparar consulta');
    step('arquivo JavaScript comum não é tratado como editor de consulta');

    // formulário: usuário e banco são opcionais (em branco = não gravados); senha vai para o cofre
    await api.forms.openNew().handle({ type: 'save', kind: 'redis', name: 'redis-form', values: { host: '127.0.0.1', port: '56379', user: '', password: 'dbaser', database: '', ssl: 'disable' } });
    const rw = api.manager.list().find((c) => c.name === 'redis-form')!;
    created.push(rw.id);
    assert.deepEqual(rw.options, { host: '127.0.0.1', port: '56379', ssl: 'disable', ssh: 'false' });
    assert.deepEqual((await api.runSql(rw.id, 'PING'))?.rows, [['PONG']]);
    step('formulário Redis: campos opcionais em branco não são gravados; senha no cofre; autentica');
  } else {
    console.log('  - Redis: contêiner não está de pé, pulado (npm run test:db sobe)');
  }

  if (await reachable(57017)) {
    const uri = 'mongodb://root:dbaser@127.0.0.1:57017/?authSource=admin&directConnection=true';
    const mongo = await api.manager.add({ name: 'mongo', kind: 'mongodb', options: { database: 'dbaser_t' }, secrets: { uri } });
    created.push(mongo.id);
    await api.runSql(mongo.id, 'db.itens.deleteMany({})\n\ndb.itens.insertMany([{ n: 1 }, { n: 2 }, { n: 3 }])');
    // árvore: bancos → coleção → "Ver dados"
    const mEl = (await api.tree.getChildren()).find((e) => e.type === 'connection' && e.config.id === mongo.id)!;
    const mdb = (await api.tree.getChildren(mEl)).find((e) => e.type === 'node' && e.node.label === 'dbaser_t')!;
    const itens = (await api.tree.getChildren(mdb)).find((e) => e.type === 'node' && e.node.label === 'itens')!;
    assert.equal(api.tree.getTreeItem(itens).contextValue, 'collection.data');
    await vscode.commands.executeCommand('dbaser.previewTable', itens);
    const mprev = await waitFor('prévia da coleção', () => {
      const m = api.lastPanelMessage();
      return m?.type === 'result' && m.title === 'itens' && m;
    });
    assert.equal(mprev.type === 'result' && mprev.result.rowCount, 3);
    const grid2 = await waitFor('grid do Mongo desenhado', () => api.panelRendered());
    assert.deepEqual([grid2.mode, grid2.columns], ['grid', 2]); // _id, n
    step('Mongo: árvore (banco → coleção) e "Ver dados" desenham o grid');

    // aba de dados editável da coleção: documentos como linhas, o tipo do campo é mantido, filtro com a sintaxe do shell
    {
      await api.runSql(mongo.id, 'db.edit_tab.drop()').catch(() => undefined);
      await api.runSql(mongo.id, 'db.edit_tab.insertMany([{ nome: "Ana", idade: 30, quando: ISODate("2024-03-01T10:00:00Z"), dono: ObjectId("507f1f77bcf86cd799439011") }, { nome: "Bruno", idade: 41 }])');
      const el = { type: 'node', connectionId: mongo.id, node: { ref: { kind: 'collection', path: ['dbaser_t', 'edit_tab'] }, label: 'edit_tab', hasChildren: true } } as TreeElement;
      await vscode.commands.executeCommand('dbaser.openTable', el);
      const mt = api.tableTabs.list().at(-1)!;
      let ms = await mt.settled();
      assert.deepEqual(ms.columns, ['_id', 'nome', 'idade', 'quando', 'dono']);
      assert.equal(ms.rows, 2);
      assert.match(ms.headers[0], /^PK.*_id/);
      const n = async (filter: string) => Number((await api.runSql(mongo.id, `db.edit_tab.countDocuments(${filter})`))?.rows[0]?.[0]);
      ms = await mt.test({ op: 'edit', r: 0, col: '_id', text: 'x' });
      assert.equal(ms.lastError, 'not editable', 'o _id não se edita');
      // editar célula (int, data, texto), inserir e salvar
      await mt.test({ op: 'edit', r: 0, col: 'idade', text: '31' });
      await mt.test({ op: 'edit', r: 0, col: 'quando', text: '2025-01-02T03:04:05Z' });
      await mt.test({ op: 'edit', r: 1, col: 'nome', text: 'Bruno S.' });
      await mt.test({ op: 'addRow' });
      await mt.test({ op: 'edit', r: 2, col: 'nome', text: 'Novo' });
      await mt.test({ op: 'edit', r: 2, col: 'idade', text: '5' });
      ms = await mt.test({ op: 'save' }, 'reply');
      assert.match(ms.note, /3 changes saved/); // 2 linhas editadas + 1 inserida
      assert.equal(ms.rows, 3);
      assert.equal(await n('{ nome: "Ana", idade: 31, quando: { $type: "date" }, dono: { $type: "objectId" } }'), 1, 'idade continua int, a data continua data, o ObjectId não foi tocado');
      assert.equal(await n('{ nome: "Bruno S." }'), 1);
      assert.equal(await n('{ nome: "Novo", idade: 5 }'), 1);
      // filtro (sintaxe do shell), erro de filtro e excluir
      ms = await mt.test({ op: 'filter', text: '{ idade: { $gt: 35 } }' }, 'reply');
      assert.equal(ms.rows, 1);
      ms = await mt.test({ op: 'filter', text: '{ idade: ' }, 'reply');
      assert.equal(ms.noteClass, 'error');
      assert.match(ms.note, /Invalid filter/);
      ms = await mt.test({ op: 'filter', text: '' }, 'reply');
      await mt.test({ op: 'delete', r: 2 });
      ms = await mt.test({ op: 'save' }, 'reply');
      assert.equal(await n('{}'), 2);
      mt.dispose();
      await api.runSql(mongo.id, 'db.edit_tab.drop()');
      step('Mongo: aba de dados editável — editar célula (tipo mantido), inserir, excluir, filtro com a sintaxe do shell');
    }

    // editor JavaScript ligado à conexão: blocos separados por linha em branco
    await vscode.commands.executeCommand('dbaser.newQuery', mEl);
    const med = vscode.window.activeTextEditor!;
    assert.equal(med.document.languageId, 'javascript');
    await med.edit((b) => b.insert(new vscode.Position(0, 0), 'db.itens.find({}).sort({ n: -1 })\n\nconst c = await db.itens.countDocuments({});\n({ total: c })'));
    med.selection = new vscode.Selection(3, 2, 3, 2); // dentro do 2º bloco
    await vscode.commands.executeCommand('dbaser.runQuery');
    const total = await waitFor('2º bloco do Mongo', () => {
      const m = api.lastPanelMessage();
      return m?.type === 'result' && m.result.columns[0]?.name === 'total' && m;
    });
    assert.deepEqual(total.type === 'result' && total.result.rows, [[3]]);
    med.selection = new vscode.Selection(0, 3, 0, 3); // dentro do 1º bloco
    await vscode.commands.executeCommand('dbaser.runQuery');
    const first = await waitFor('1º bloco do Mongo', () => {
      const m = api.lastPanelMessage();
      return m?.type === 'result' && m.result.columns.some((c) => c.name === 'n') && m;
    });
    assert.deepEqual(first.type === 'result' && first.result.rows.map((r) => r[1]), [3, 2, 1]);
    step('Mongo: editor JavaScript; Ctrl+Enter roda o bloco do cursor (com await e última expressão)');

    // formulário: a string de conexão (com senha) vai inteira para o cofre
    await api.forms.openNew().handle({ type: 'save', kind: 'mongodb', name: 'mongo-form', values: { uri, database: 'dbaser_t' } });
    const mw = api.manager.list().find((c) => c.name === 'mongo-form')!;
    created.push(mw.id);
    assert.deepEqual(mw.options, { database: 'dbaser_t', ssh: 'false' });
    assert.equal(JSON.stringify(mw).includes('dbaser:'), false, 'a senha não pode aparecer na configuração');
    assert.deepEqual((await api.runSql(mw.id, 'db.itens.countDocuments({})'))?.rows, [[3]]);
    await api.runSql(mongo.id, 'db.itens.drop()');
    step('formulário Mongo: string de conexão guardada só no cofre; autentica');
  } else {
    console.log('  - MongoDB: contêiner não está de pé, pulado (npm run test:db sobe)');
  }

  // Túnel SSH: os campos do SSH só valem quando o túnel é ligado (e a credencial depende do modo); o que não vale é descartado
  {
    const sshPanel = api.forms.openNew();
    await sshPanel.handle({
      type: 'save',
      kind: 'redis',
      name: 'redis-ssh-form',
      values: { host: 'redis.interno', port: '6379', ssl: 'disable', ssh: 'true', sshHost: 'bastion.exemplo.com', sshPort: '2222', sshUser: 'ana', sshAuth: 'password', sshPassword: 'senha-do-ssh', sshKey: 'C:/chave', sshPassphrase: 'frase-da-chave' },
    });
    const sw = api.manager.list().find((c) => c.name === 'redis-ssh-form')!;
    created.push(sw.id);
    assert.deepEqual(sw.options, { host: 'redis.interno', port: '6379', ssl: 'disable', ssh: 'true', sshHost: 'bastion.exemplo.com', sshPort: '2222', sshUser: 'ana', sshAuth: 'password' });
    await secretsAre(api, sw.id, { sshPassword: 'senha-do-ssh' }, 'só a credencial do modo escolhido é guardada (a da chave foi descartada)');
    assert.equal(JSON.stringify(sw).includes('senha-do-ssh'), false, 'a senha do SSH não pode ficar na configuração');
    assert.equal((await api.manager.driver(sw.id).catch((e) => String(e))).toString().length > 0, true); // sem servidor SSH: falha com mensagem, não pendura
    step('formulário com túnel SSH: campos condicionais (modo senha), campos de outro modo descartados, senha do SSH fora da configuração');
  }

  // Colar uma string de conexão: preenche o formulário; a senha da string fica na extensão (nunca vai à página) e é gravada no cofre
  {
    const p = api.forms.openNew();
    await p.handle({ type: 'parse', text: 'postgres://ana:s3gr%40do@db.exemplo.com:6432/loja?sslmode=require' });
    const pre = p.sent.filter((m) => m.type === 'prefill').at(-1)!;
    assert.equal(pre.kind, 'postgres');
    assert.deepEqual(pre.values, { host: 'db.exemplo.com', port: '6432', user: 'ana', database: 'loja', ssl: 'require' });
    assert.deepEqual(pre.secretsSet, { password: true });
    assert.equal(JSON.stringify(p.sent).includes('s3gr'), false, 'a senha da string não vai para a página');
    await p.handle({ type: 'parse', text: 'isto não é uma string de conexão' });
    assert.equal(p.sent.at(-1)!.type, 'parseFailed');
    await p.handle({ type: 'save', kind: 'postgres', name: 'pg-colada', values: pre.values as Record<string, string> });
    const col = api.manager.list().find((c) => c.name === 'pg-colada')!;
    created.push(col.id);
    await secretsAre(api, col.id, { password: 's3gr@do' });
    assert.equal(JSON.stringify(col).includes('s3gr'), false);
    step('colar string de conexão: preenche o formulário, senha decodificada vai só para o cofre, texto sem sentido é recusado');

    // editar uma conexão com a string de outro tipo é recusado; da mesma conexão, atualiza
    const e = api.forms.openEdit(col);
    await e.handle({ type: 'parse', text: 'mysql://root@localhost/x' });
    assert.match(String(e.sent.filter((m) => m.type === 'failed').at(-1)?.message), /MySQL|is for/);
    await e.handle({ type: 'parse', text: 'postgres://ana:nova@db.exemplo.com:6432/outro' });
    assert.equal(e.sent.filter((m) => m.type === 'prefill').at(-1)!.keepKind, true);
    await e.handle({ type: 'save', kind: 'postgres', name: 'pg-colada', values: { host: 'db.exemplo.com', port: '6432', user: 'ana', database: 'outro', password: '' } });
    await secretsAre(api, col.id, { password: 'nova' });
    assert.equal(api.manager.get(col.id)!.options.database, 'outro');

    // "Remover a que está guardada": limpa a senha
    const e2 = api.forms.openEdit(api.manager.get(col.id)!);
    await e2.handle({ type: 'save', kind: 'postgres', name: 'pg-colada', values: { host: 'db.exemplo.com', port: '6432', user: 'ana', database: 'outro', password: '' }, clear: ['password'] });
    await secretsAre(api, col.id, {});
    step('editar: string de outro tipo é recusada, a mesma atualiza a senha, "remover a guardada" limpa o cofre');
  }

  // Copiar string de conexão: pelo formulário (o que está digitado) e pelo menu da conexão (o que está salvo; a senha só se a pessoa quiser)
  {
    const p = api.forms.openNew();
    const values = { host: 'h.exemplo.com', port: '5432', user: 'ana', password: 'seg', database: 'loja', ssl: 'require' };
    await p.handle({ type: 'copy', kind: 'postgres', values, includePassword: false });
    assert.equal(await vscode.env.clipboard.readText(), 'postgresql://ana@h.exemplo.com:5432/loja?sslmode=require');
    await p.handle({ type: 'copy', kind: 'postgres', values, includePassword: true });
    assert.equal(await vscode.env.clipboard.readText(), 'postgresql://ana:seg@h.exemplo.com:5432/loja?sslmode=require');
    // (a descoberta de .env pode mandar outra mensagem à página logo depois: o aviso não é necessariamente o último)
    assert.ok(p.sent.some((m) => /with password/.test(String(m.message))), 'o aviso diz que a string foi copiada com a senha');
    p.panel.dispose();

    const saved = await api.manager.add({ name: 'pg-copia', kind: 'postgres', options: { host: 'h.exemplo.com', port: '5432', user: 'ana', database: 'loja' }, secrets: { password: 'p@ss' } });
    created.push(saved.id);
    const asked: string[] = [];
    for (const withPassword of [false, true]) {
      await withDialogs(
        { pick: (items) => { asked.push(items.map((i: { label: string }) => i.label).join(' | ')); return items.find((i: { value: boolean }) => i.value === withPassword); }, input: () => undefined },
        () => vscode.commands.executeCommand('dbaser.copyConnectionString', { type: 'connection', config: saved }),
      );
      assert.equal(await vscode.env.clipboard.readText(), withPassword ? 'postgresql://ana:p%40ss@h.exemplo.com:5432/loja' : 'postgresql://ana@h.exemplo.com:5432/loja');
    }
    assert.match(asked[0]!, /Without the password/); // o padrão (primeira opção) é sem a senha
    // sem senha guardada não pergunta nada
    const semSenha = await api.manager.add({ name: 'pg-copia-2', kind: 'postgres', options: { host: 'h2', port: '5432', user: 'ana' } });
    created.push(semSenha.id);
    await withDialogs({ pick: () => { throw new Error('não deveria perguntar'); }, input: () => undefined }, () => vscode.commands.executeCommand('dbaser.copyConnectionString', { type: 'connection', config: semSenha }));
    assert.equal(await vscode.env.clipboard.readText(), 'postgresql://ana@h2:5432');
    step('copiar string de conexão: pelo formulário e pelo menu; senha só se pedida (sem senha guardada nem pergunta)');
  }

  // Descobrir conexões nos arquivos .env do projeto (o .env.example não conta; as senhas ficam na extensão, não vão à página)
  {
    const root = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    const files = ['.env', '.env.example', '.gitignore'].map((n) => join(root, n));
    writeFileSync(files[0]!, ['DATABASE_URL=postgres://dev:s3nha-env@localhost:55432/app_dev', 'DB_CONNECTION=mysql', 'DB_HOST=127.0.0.1', 'DB_PORT=3307', 'DB_DATABASE=laravel', 'DB_USERNAME=root', 'DB_PASSWORD=segredo-laravel', ''].join('\n'));
    writeFileSync(files[1]!, 'DATABASE_URL=postgres://exemplo:troque@exemplo.invalid:5432/exemplo\n');
    writeFileSync(files[2]!, '.env*\n'); // um .env quase sempre está no .gitignore: a busca tem que achá-lo mesmo assim
    try {
      const p = api.forms.openNew();
      await p.handle({ type: 'discover' });
      const found = p.sent.filter((m) => m.type === 'discovered').at(-1)! as { items: Array<{ id: string; kind: string; detail: string; hasPassword: boolean; sources: string[] }>; reason?: string };
      assert.equal(found.reason, undefined, found.reason);
      assert.deepEqual(found.items.map((i) => [i.kind, i.detail]).sort(), [['mysql', '127.0.0.1:3307/laravel · user root'], ['postgres', 'localhost:55432/app_dev · user dev']]);
      assert.ok(found.items.every((i) => i.hasPassword && i.sources.length === 1 && i.sources[0]!.startsWith('.env (')), JSON.stringify(found.items));
      const everything = JSON.stringify(p.sent);
      assert.equal(everything.includes('s3nha-env') || everything.includes('segredo-laravel') || everything.includes('exemplo.invalid'), false, 'senhas não vão à página; o .env.example é ignorado');

      // "Revisar": preenche o formulário, com a senha só na extensão; salvar sem digitar a senha grava a do .env
      const pg = found.items.find((i) => i.kind === 'postgres')!;
      await p.handle({ type: 'useCandidate', id: pg.id });
      const pre = p.sent.filter((m) => m.type === 'prefill').at(-1)!;
      assert.deepEqual(pre.values, { host: 'localhost', port: '55432', user: 'dev', database: 'app_dev' });
      assert.deepEqual(pre.secretsSet, { password: true });
      await p.handle({ type: 'save', kind: 'postgres', name: 'pg-do-env', values: pre.values as Record<string, string> });
      const pgc = api.manager.list().find((c) => c.name === 'pg-do-env')!;
      created.push(pgc.id);
      await secretsAre(api, pgc.id, { password: 's3nha-env' });

      // "Adicionar": cria direto, sem passar pelo formulário
      const p2 = api.forms.openNew();
      await p2.handle({ type: 'discover' });
      const my = (p2.sent.filter((m) => m.type === 'discovered').at(-1)! as { items: Array<{ id: string; kind: string }> }).items.find((i) => i.kind === 'mysql')!;
      await p2.handle({ type: 'addCandidate', id: my.id });
      const myc = api.manager.list().find((c) => c.kind === 'mysql' && c.options.database === 'laravel')!;
      assert.ok(myc, 'a conexão deveria ter sido criada');
      created.push(myc.id);
      assert.deepEqual(myc.options.host, '127.0.0.1');
      await secretsAre(api, myc.id, { password: 'segredo-laravel' });
      assert.equal(JSON.stringify(myc).includes('segredo-laravel'), false);
      p2.panel.dispose();
      step('descobrir conexões: acha DATABASE_URL e DB_* (Laravel) mesmo com .env no .gitignore, ignora .env.example, senhas só no cofre; Revisar e Adicionar');
    } finally {
      for (const f of files) rmSync(f, { force: true });
    }
    // sem .env: avisa o motivo, em vez de uma lista vazia sem explicação
    const none = api.forms.openNew();
    await none.handle({ type: 'discover' });
    assert.match(String((none.sent.filter((m) => m.type === 'discovered').at(-1) as { reason?: string }).reason), /No \.env file found/);
    none.panel.dispose();
  }

  // Databricks: o SDK (out/vendor/databricks-sql.js, fora do bundle principal) carrega no host do VS Code, e host inexistente
  // falha na hora (checagem de DNS)
  const sdk = require('@databricks/sql') as { DBSQLClient: new () => object };
  assert.equal(typeof sdk.DBSQLClient, 'function');
  assert.ok(new sdk.DBSQLClient());
  assert.ok(api.manager.allFactories().some((f) => f.kind === 'databricks'));
  const dbx = await api.manager.add({
    name: 'dbx',
    kind: 'databricks',
    options: { host: 'nao-existe-dbaser.invalid', httpPath: '/sql/1.0/warehouses/x' },
    secrets: { token: 'dapi-falso' },
  });
  created.push(dbx.id);
  const t1 = Date.now();
  await assert.rejects(api.manager.driver(dbx.id), /Could not find the server "nao-existe-dbaser\.invalid"/);
  assert.ok(Date.now() - t1 < 10_000, `demorou ${Date.now() - t1} ms`);
  step(`Databricks: SDK carrega no host; host inexistente falha em ${Date.now() - t1} ms com mensagem clara`);

  // Aba de dados de tabela (editor de verdade do VS Code): SQLite em processo e, se o contêiner estiver de pé, PostgreSQL
  const rowsSeed = (q: (t: string) => string) => [
    `INSERT INTO ${q('pai')}(id, nome) VALUES (1, 'Ana'), (2, 'Bruno'), (3, 'Carla')`,
    `INSERT INTO ${q('filho')}(pai_id, texto, valor) VALUES (1, 'a', 10), (1, 'b', 20), (2, 'c', 30), (2, 'd', 40), (3, 'e', 50)`,
    `INSERT INTO ${q('semchave')} VALUES (1)`,
    `INSERT INTO ${q('p_cat')}(id, nome) VALUES (1, 'Papelaria'), (2, 'Livros')`,
    `INSERT INTO ${q('p_item')}(id, cat_id, nome) VALUES (1, 1, 'Caneta'), (2, 2, 'Romance')`,
    `INSERT INTO ${q('p_linha')}(id, item_id, qtd) VALUES (1, 1, 3), (2, 2, 5)`,
  ];
  const tabsLite = await api.manager.add({ name: 'abas-sqlite', kind: 'sqlite', options: { path: join(dir, 'abas.sqlite') } });
  created.push(tabsLite.id);
  await tableTabTests(api, {
    title: 'SQLite',
    connectionId: tabsLite.id,
    path: (t) => [t],
    seed: [
      'PRAGMA foreign_keys = ON',
      'CREATE TABLE pai(id INTEGER PRIMARY KEY, nome TEXT NOT NULL)',
      'CREATE TABLE filho(id INTEGER PRIMARY KEY, pai_id INTEGER REFERENCES pai(id), texto TEXT, valor INTEGER)',
      'CREATE TABLE semchave(x INTEGER)',
      'CREATE TABLE p_cat(id INTEGER PRIMARY KEY, nome TEXT)',
      'CREATE TABLE p_item(id INTEGER PRIMARY KEY, cat_id INTEGER REFERENCES p_cat(id), nome TEXT)',
      'CREATE TABLE p_linha(id INTEGER PRIMARY KEY, item_id INTEGER REFERENCES p_item(id), qtd INTEGER)',
      'CREATE VIEW v AS SELECT * FROM filho',
      "CREATE TABLE av(id INTEGER PRIMARY KEY, status TEXT NOT NULL CHECK (status IN ('novo', 'pago', 'enviado')))",
      "INSERT INTO av(id, status) VALUES (1, 'novo'), (2, 'pago')",
      ...rowsSeed((t) => t),
    ],
    cleanup: [],
  });

  // Resultado de consulta editável (SQLite): a consulta de uma tabela só com a chave primária vira uma grade que edita, insere, exclui e salva
  {
    const reLite = await api.manager.add({ name: 'resultado-sqlite', kind: 'sqlite', options: { path: join(dir, 'resultado.sqlite') } });
    created.push(reLite.id);
    await resultEditTests(api, {
      title: 'SQLite',
      connectionId: reLite.id,
      ref: (t) => t,
      path: (t) => [t],
      seed: [
        'CREATE TABLE re_pessoa(id INTEGER PRIMARY KEY, nome TEXT NOT NULL, idade INTEGER)',
        'CREATE TABLE re_outra(id INTEGER PRIMARY KEY, pessoa_id INTEGER)',
        'CREATE TABLE re_sem(x INTEGER)',
        "INSERT INTO re_pessoa(nome, idade) VALUES ('Ana', 30), ('Bruno', 25), ('Carla', 41)",
        'INSERT INTO re_outra(pessoa_id) VALUES (1), (2)',
        'INSERT INTO re_sem VALUES (1)',
      ],
      cleanup: [],
    });
  }

  // Dump pelo comando da árvore: pergunta o que incluir, quais tabelas e extras, onde salvar; grava um script que restaura noutro banco
  {
    const out = join(dir, 'dump-integ.sql');
    const outGz = join(dir, 'dump-integ.sql.gz');
    const asked: string[] = [];
    const messages: string[] = [];
    let target = out;
    let extras = ['programmable', 'triggers'];
    const win = vscode.window as unknown as Record<string, unknown>;
    const original = { quick: win.showQuickPick, save: win.showSaveDialog, info: win.showInformationMessage };
    win.showQuickPick = async (items: Array<{ value?: any; label: string; kind?: number }>, o: { title?: string; canPickMany?: boolean }) => {
      asked.push(o.title ?? '');
      const real = items.filter((i) => i.kind !== vscode.QuickPickItemKind.Separator);
      if (!o.canPickMany) return real.find((i) => i.value === 'both');
      if (real.some((i) => i.value?.key)) return real.filter((i) => /\b(pai|filho)$/.test(i.label)); // as tabelas: só pai e filho
      return real.filter((i) => extras.includes(i.value)); // os extras
    };
    win.showSaveDialog = async () => vscode.Uri.file(target);
    win.showInformationMessage = async (m: string) => {
      messages.push(m);
      return undefined;
    };
    try {
      await vscode.commands.executeCommand('dbaser.dump', { type: 'connection', config: api.manager.get(tabsLite.id)! });
      assert.equal(asked.length, 3, 'perguntou o que incluir, as tabelas e os extras: ' + asked.join(' | '));
      assert.ok(existsSync(out), 'o arquivo do dump não apareceu');
      const script = readFileSync(out, 'utf8');
      assert.match(script, /^-- DBaser: SQL dump/);
      assert.match(script, /CREATE TABLE "?pai"?/i);
      assert.match(script, /INSERT INTO "filho"/);
      assert.ok(!/semchave|p_linha|CREATE VIEW/i.test(script), 'só as tabelas escolhidas');
      assert.ok(messages.some((m) => /^Dump ready: 2 tables · \d+ rows · \d+ KB — dump-integ\.sql\./.test(m)), messages.join(' | '));

      // restaurar num banco novo (como o editor faz: divide em comandos e executa) e conferir
      const copy = await api.manager.add({ name: 'dump-copia', kind: 'sqlite', options: { path: join(dir, 'dump-copia.sqlite') } });
      created.push(copy.id);
      for (const st of splitStatements(script, { compoundBlocks: true })) if (st.text.trim() && !/^(--[^\n]*\n?)+$/.test(st.text.trim())) await api.runSql(copy.id, st.text);
      for (const t of ['pai', 'filho']) {
        const a = await api.runSql(tabsLite.id, `SELECT count(*) FROM ${t}`);
        const b = await api.runSql(copy.id, `SELECT count(*) FROM ${t}`);
        assert.deepEqual(b?.rows, a?.rows, `linhas de ${t} na cópia`);
      }
      step('dump pelo comando: pergunta o que incluir/tabelas/extras/arquivo, grava o script (só as tabelas escolhidas) e ele restaura num banco novo com as mesmas linhas');

      // compactado: o arquivo é um gzip válido com o mesmo script
      asked.length = 0;
      messages.length = 0;
      target = outGz;
      extras = ['programmable', 'gzip'];
      await vscode.commands.executeCommand('dbaser.dump', { type: 'connection', config: api.manager.get(tabsLite.id)! });
      const bytes = readFileSync(outGz);
      assert.deepEqual([bytes[0], bytes[1]], [0x1f, 0x8b], 'cabeçalho gzip');
      assert.match(gunzipSync(bytes).toString('utf8'), /^-- DBaser: SQL dump/);
      assert.ok(messages.some((m) => /dump-integ\.sql\.gz/.test(m)), messages.join(' | '));
      step('dump compactado (.sql.gz): gzip válido com o mesmo script');

      // tipo sem dump (Redis): avisa, sem perguntar nada nem tentar conectar
      asked.length = 0;
      messages.length = 0;
      const redisCfg = await api.manager.add({ name: 'redis-sem-dump', kind: 'redis', options: { host: '127.0.0.1', port: '1', ssl: 'disable', ssh: 'false' } });
      created.push(redisCfg.id);
      await vscode.commands.executeCommand('dbaser.dump', { type: 'connection', config: redisCfg });
      assert.equal(asked.length, 0);
      assert.ok(messages.some((m) => /Dump is only available for/.test(m)), messages.join(' | '));
      step('dump: tipo sem suporte (Redis) avisa e não pergunta nada');
    } finally {
      win.showQuickPick = original.quick;
      win.showSaveDialog = original.save;
      win.showInformationMessage = original.info;
    }
  }

  if (await reachable(55432)) {
    const pgTabs = await api.manager.add({
      name: 'abas-pg', kind: 'postgres',
      options: { host: '127.0.0.1', port: '55432', user: 'postgres', database: 'dbaser', ssl: 'prefer' },
      secrets: { password: 'dbaser' },
    });
    created.push(pgTabs.id);
    await tableTabTests(api, {
      title: 'PostgreSQL',
      connectionId: pgTabs.id,
      path: (t) => ['dbaser_ti', t],
      seed: [
        'DROP SCHEMA IF EXISTS dbaser_ti CASCADE',
        'CREATE SCHEMA dbaser_ti',
        'CREATE TABLE dbaser_ti.pai(id bigint PRIMARY KEY, nome text NOT NULL)',
        'CREATE TABLE dbaser_ti.filho(id serial PRIMARY KEY, pai_id bigint REFERENCES dbaser_ti.pai(id), texto text, valor numeric(10,2))',
        'CREATE TABLE dbaser_ti.semchave(x int)',
        'CREATE TABLE dbaser_ti.p_cat(id bigint PRIMARY KEY, nome text)',
        'CREATE TABLE dbaser_ti.p_item(id bigint PRIMARY KEY, cat_id bigint REFERENCES dbaser_ti.p_cat(id), nome text)',
        'CREATE TABLE dbaser_ti.p_linha(id bigint PRIMARY KEY, item_id bigint REFERENCES dbaser_ti.p_item(id), qtd int)',
        'CREATE VIEW dbaser_ti.v AS SELECT * FROM dbaser_ti.filho',
        "CREATE TABLE dbaser_ti.av(id bigint PRIMARY KEY, status text NOT NULL CHECK (status IN ('novo', 'pago', 'enviado')))",
        "INSERT INTO dbaser_ti.av(id, status) VALUES (1, 'novo'), (2, 'pago')",
        ...rowsSeed((t) => `dbaser_ti.${t}`),
      ],
      cleanup: ['DROP SCHEMA IF EXISTS dbaser_ti CASCADE'],
    });

    const pgResult = await api.manager.add({
      name: 'resultado-pg', kind: 'postgres',
      options: { host: '127.0.0.1', port: '55432', user: 'postgres', database: 'dbaser', ssl: 'prefer' },
      secrets: { password: 'dbaser' },
    });
    created.push(pgResult.id);
    await resultEditTests(api, {
      title: 'PostgreSQL',
      connectionId: pgResult.id,
      ref: (t) => `dbaser_ri.${t}`,
      path: (t) => ['dbaser_ri', t],
      seed: [
        'DROP SCHEMA IF EXISTS dbaser_ri CASCADE',
        'CREATE SCHEMA dbaser_ri',
        'CREATE TABLE dbaser_ri.re_pessoa(id serial PRIMARY KEY, nome text NOT NULL, idade int)',
        'CREATE TABLE dbaser_ri.re_outra(id serial PRIMARY KEY, pessoa_id int)',
        'CREATE TABLE dbaser_ri.re_sem(x int)',
        "INSERT INTO dbaser_ri.re_pessoa(nome, idade) VALUES ('Ana', 30), ('Bruno', 25), ('Carla', 41)",
        'INSERT INTO dbaser_ri.re_outra(pessoa_id) VALUES (1), (2)',
        'INSERT INTO dbaser_ri.re_sem VALUES (1)',
      ],
      cleanup: ['DROP SCHEMA IF EXISTS dbaser_ri CASCADE'],
    });
  }

  // Histórico: execuções entram (com sucesso ou erro), prévias de tabela não, e repetir o mesmo texto não duplica
  await api.runSql(mem.id, 'SELECT 4242 AS n');
  await api.runSql(mem.id, 'SELEC 1');
  const hist = await waitFor('histórico gravado', () => api.history.list().find((e) => e.text === 'SELEC 1'));
  assert.equal(hist.ok, false);
  assert.match(hist.error ?? '', /syntax|Parser|SELEC/i);
  assert.equal(hist.connectionName, 'memória');
  const okEntry = api.history.list().find((e) => e.text === 'SELECT 4242 AS n')!;
  assert.deepEqual([okEntry.ok, okEntry.rows], [true, 1]);
  const sizeBefore = api.history.list().length;
  await vscode.commands.executeCommand('dbaser.previewTable', tables[1]!);
  await api.runSql(mem.id, 'SELECT 4242 AS n');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(api.history.list().length, sizeBefore, 'prévia não entra e repetição não duplica');
  assert.equal(api.history.list()[0]!.text, 'SELECT 4242 AS n', 'a repetida sobe para o topo');
  assert.equal(api.history.list()[0]!.runs, 2, 'a repetição conta como mais uma execução da mesma entrada');
  assert.equal(api.history.list().find((e) => e.text === 'SELEC 1')!.runs, undefined, 'o que rodou uma vez só não traz contador');
  await vscode.commands.executeCommand('dbaser.showHistory');
  await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
  step('histórico: grava sucesso e erro, ignora prévias, não duplica (conta as execuções); o seletor abre');

  // Autocomplete: o provedor do VS Code responde com tabelas/colunas do banco ligado ao editor
  const complete = async (el: Awaited<ReturnType<typeof api.tree.getChildren>>[number], textWithCursor: string, language?: string) => {
    await vscode.commands.executeCommand('dbaser.newQuery', el);
    const editor = vscode.window.activeTextEditor!;
    if (language && editor.document.languageId !== language) throw new Error(`editor em ${editor.document.languageId}`);
    const cursor = textWithCursor.indexOf('|');
    await editor.edit((b) => b.insert(new vscode.Position(0, 0), textWithCursor.replace('|', '')));
    const list = await vscode.commands.executeCommand<vscode.CompletionList>('vscode.executeCompletionItemProvider', editor.document.uri, editor.document.positionAt(cursor));
    return list.items.map((i) => (typeof i.label === 'string' ? i.label : i.label.label));
  };
  const cliLabels = await complete(sqEl, 'SELECT c.| FROM cliente c');
  assert.deepEqual(cliLabels.filter((l) => l === 'id' || l === 'nome'), ['id', 'nome']);
  assert.ok((await complete(sqEl, 'SELECT * FROM |')).includes('cliente'), 'tabela do SQLite não sugerida');
  // DDL executado pelo DBaser invalida o catálogo: a tabela nova aparece sem "Atualizar"
  await api.runSql(sq.id, 'CREATE TABLE produto_novo(sku TEXT, preco REAL)');
  assert.ok((await complete(sqEl, 'SELECT * FROM |')).includes('produto_novo'), 'catálogo não foi invalidado pelo DDL');
  assert.deepEqual((await complete(sqEl, 'SELECT produto_novo.| FROM produto_novo')).filter((l) => l === 'sku' || l === 'preco'), ['sku', 'preco']);
  // documentação ao lado da lista (só do item selecionado: aqui pede a de todos) e Parameter Info
  const labelOf = (i: vscode.CompletionItem) => (typeof i.label === 'string' ? i.label : i.label.label);
  const write = async (el: Awaited<ReturnType<typeof api.tree.getChildren>>[number] | undefined, textWithCursor: string) => {
    if (el) await vscode.commands.executeCommand('dbaser.newQuery', el);
    else await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'sql', content: '' }));
    const { document } = vscode.window.activeTextEditor!;
    await vscode.window.activeTextEditor!.edit((b) => b.insert(new vscode.Position(0, 0), textWithCursor.replace('|', '')));
    return { document, at: document.positionAt(textWithCursor.indexOf('|')) };
  };
  const suggestions = async (el: Parameters<typeof write>[0], textWithCursor: string) => {
    const { document, at } = await write(el, textWithCursor);
    return (await vscode.commands.executeCommand<vscode.CompletionList>('vscode.executeCompletionItemProvider', document.uri, at, undefined, 5000)).items;
  };
  const signature = async (el: Parameters<typeof write>[0], textWithCursor: string) => {
    const { document, at } = await write(el, textWithCursor);
    return vscode.commands.executeCommand<vscode.SignatureHelp | undefined>('vscode.executeSignatureHelpProvider', document.uri, at);
  };
  const docOf = (list: vscode.CompletionItem[], label: string) => {
    const item = list.find((i) => labelOf(i) === label);
    return item?.documentation instanceof vscode.MarkdownString ? item.documentation.value : undefined;
  };
  const fnItems = await suggestions(sqEl, 'SELECT |');
  assert.match(docOf(fnItems, 'SUBSTR')!, /^```sql\nSUBSTR\(text, start \[, length\]\)\s+→ text\n```[\s\S]*---[\s\S]*\*\*Example\*\*/);
  // o painel não quebra código: o que passa da largura some, então as linhas seguem o tamanho da fonte do editor
  const widest = (list: vscode.CompletionItem[]) => Math.max(...list.flatMap((i) => (i.documentation instanceof vscode.MarkdownString ? [...i.documentation.value.matchAll(/```sql\n([\s\S]*?)\n```/g)].flatMap((m) => m[1]!.split('\n').map((l) => l.length)) : [])));
  assert.equal(widest(fnItems), 36);
  await vscode.workspace.getConfiguration('editor').update('fontSize', 18, vscode.ConfigurationTarget.Global);
  assert.equal(widest(await suggestions(sqEl, 'SELECT |')), 28);
  await vscode.workspace.getConfiguration('editor').update('fontSize', undefined, vscode.ConfigurationTarget.Global);
  assert.equal(fnItems.find((i) => labelOf(i) === 'SUBSTR')!.command?.command, 'editor.action.triggerParameterHints');
  assert.match(docOf(await suggestions(sqEl, '|'), 'CREATE TABLE')!, /CREATE TABLE \[IF NOT EXISTS\] name/);
  const sqHelp = await signature(sqEl, "SELECT SUBSTR('abc', |)");
  assert.equal(sqHelp!.signatures[0]!.label, 'SUBSTR(text, start [, length]) → text');
  assert.equal(sqHelp!.activeParameter, 1);
  assert.deepEqual(sqHelp!.signatures[0]!.parameters[1]!.label, [13, 18]);
  assert.equal(await signature(sqEl, 'SELECT 1 + |'), undefined);
  step('documentação das funções e dos comandos no autocomplete e Parameter Info com o parâmetro atual');
  // sem conexão ligada ao editor (há várias salvas): o SQL de todos os bancos, dizendo de quais é cada item
  const anyItems = await suggestions(undefined, '|');
  assert.equal(anyItems.find((i) => labelOf(i) === 'DELIMITER')!.detail, 'MySQL');
  assert.match(docOf(anyItems, 'DELIMITER')!, /DELIMITER \$\$[\s\S]*mysql/);
  assert.match((await signature(undefined, 'SELECT DATEADD(|'))!.signatures[0]!.label, /^DATEADD\(unit, number, date\)/);
  // desligar cada recurso vale na hora, sem recarregar
  const settings = vscode.workspace.getConfiguration('dbaser');
  await settings.update('autocomplete.enabled', false, vscode.ConfigurationTarget.Global);
  const off = await write(sqEl, 'SELECT |');
  const ask = () => api.completion.provideCompletionItems(off.document, off.at, new vscode.CancellationTokenSource().token, { triggerKind: vscode.CompletionTriggerKind.Invoke, triggerCharacter: undefined });
  assert.equal(await ask(), undefined, 'autocomplete desligado');
  assert.ok(await signature(sqEl, 'SELECT SUBSTR(|'), 'o Parameter Info não depende do autocomplete');
  await settings.update('autocomplete.enabled', undefined, vscode.ConfigurationTarget.Global);
  await settings.update('parameterInfo.enabled', false, vscode.ConfigurationTarget.Global);
  assert.equal(await signature(sqEl, 'SELECT SUBSTR(|'), undefined, 'Parameter Info desligado');
  assert.equal((await ask())!.items.find((i) => labelOf(i) === 'SUBSTR')!.command, undefined, 'aceitar uma função não abre os parâmetros');
  await settings.update('parameterInfo.enabled', undefined, vscode.ConfigurationTarget.Global);
  assert.ok((await ask())!.items.length > 0);
  step('sem conexão, o autocomplete mostra o SQL de todos os bancos; cada recurso liga e desliga nas configurações');
  // formatador: pelo comando do VS Code (documento e seleção), com o SQL da conexão, o recuo do editor e as opções
  // (as edições são pedidas e aplicadas aqui: com outro VS Code de teste aberto ao lado, os comandos `editor.action.*` às vezes não fazem nada)
  const formatWith = async (el: Parameters<typeof write>[0], sql: string, select?: string) => {
    const { document } = await write(el, sql);
    const editor = { tabSize: 4, insertSpaces: true };
    const range = select && new vscode.Range(document.positionAt(sql.indexOf(select)), document.positionAt(sql.indexOf(select) + select.length));
    const edits = range
      ? await vscode.commands.executeCommand<vscode.TextEdit[] | undefined>('vscode.executeFormatRangeProvider', document.uri, range, editor)
      : await vscode.commands.executeCommand<vscode.TextEdit[] | undefined>('vscode.executeFormatDocumentProvider', document.uri, editor);
    const change = new vscode.WorkspaceEdit();
    change.set(document.uri, edits ?? []);
    await vscode.workspace.applyEdit(change);
    return document.getText().replace(/\r\n/g, '\n');
  };
  /** As edições que o formatador faria; `undefined` quando não há formatador ou nada a mudar. */
  const formatEdits = async (el: Parameters<typeof write>[0], sql: string) => {
    const { document } = await write(el, sql);
    return vscode.commands.executeCommand<vscode.TextEdit[] | undefined>('vscode.executeFormatDocumentProvider', document.uri, { tabSize: 4, insertSpaces: true });
  };
  const messy = "select id,nome,(select count(*) from pedido p where p.cliente_id=c.id) as pedidos from cliente c where nome like 'A%' and id>1 order by nome";
  const tidy = ['SELECT', '    id,', '    nome,', '    (SELECT count(*) FROM pedido p WHERE p.cliente_id = c.id) AS pedidos', 'FROM cliente c', "WHERE nome LIKE 'A%' AND id > 1", 'ORDER BY nome'].join('\n');
  assert.equal(await formatWith(sqEl, messy), tidy);
  assert.ok((await formatEdits(sqEl, messy))?.length);
  assert.ok(!(await formatEdits(sqEl, tidy))?.length, 'já formatado: o arquivo não fica modificado');
  assert.equal(await formatWith(sqEl, 'select 1 as a;\nselect 2 as b;\nselect 3 as c;', '2 as'), 'select 1 as a;\nSELECT 2 AS b;\nselect 3 as c;');
  // sem conexão, o jeito de ler sai do texto: a crase e o DELIMITER são do MySQL
  assert.equal(await formatWith(undefined, 'DELIMITER $$\ncreate procedure p() begin select `Nome` from t; end$$\nDELIMITER ;'), 'DELIMITER $$\nCREATE PROCEDURE p()\nBEGIN\n    SELECT `Nome`\n    FROM t;\nEND$$\nDELIMITER ;');
  await settings.update('format.keywordCase', 'lower', vscode.ConfigurationTarget.Global);
  await settings.update('format.functionCase', 'upper', vscode.ConfigurationTarget.Global);
  await settings.update('format.lineWidth', 30, vscode.ConfigurationTarget.Global);
  assert.equal(await formatWith(sqEl, 'SELECT Max(id) AS Maior FROM cliente WHERE id > 1'), 'select MAX(id) as Maior\nfrom cliente\nwhere id > 1');
  for (const key of ['keywordCase', 'functionCase', 'lineWidth']) await settings.update(`format.${key}`, undefined, vscode.ConfigurationTarget.Global);
  await settings.update('format.enabled', false, vscode.ConfigurationTarget.Global);
  assert.equal(await formatEdits(sqEl, messy), undefined, 'formatador desligado');
  await settings.update('format.enabled', undefined, vscode.ConfigurationTarget.Global);
  assert.equal(await formatWith(sqEl, messy), tidy, 'ligado de novo, sem recarregar');
  // ao salvar, com a opção do próprio VS Code
  const onSave = vscode.Uri.file(join(dir, 'ao salvar.sql'));
  writeFileSync(onSave.fsPath, '');
  await vscode.workspace.getConfiguration('editor').update('formatOnSave', true, vscode.ConfigurationTarget.Global);
  const saved = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(onSave));
  await saved.edit((b) => b.insert(new vscode.Position(0, 0), 'select 1 as a'));
  await saved.document.save();
  assert.equal(readFileSync(onSave.fsPath, 'utf8'), 'SELECT 1 AS a');
  await vscode.workspace.getConfiguration('editor').update('formatOnSave', undefined, vscode.ConfigurationTarget.Global);
  step('formatador: documento, seleção e ao salvar; caixa, largura e recuo pelas opções; desligar vale na hora');
  // (o VS Code junta palavras de outros editores às sugestões: aqui pergunta direto ao provedor do DBaser)
  await complete(sqEl, "SELECT 'cli|'");
  const strEditor = vscode.window.activeTextEditor!;
  const inString = await api.completion.provideCompletionItems(strEditor.document, strEditor.document.positionAt(11), new vscode.CancellationTokenSource().token, { triggerKind: vscode.CompletionTriggerKind.Invoke, triggerCharacter: undefined });
  assert.equal(inString?.items.length ?? 0, 0, 'dentro de string não sugere nada');
  step('autocomplete (SQLite): colunas por alias, tabelas, invalidação por DDL, nada dentro de string');
  if (await reachable(55432)) {
    const pgComp = await api.manager.add({ name: 'comp-pg', kind: 'postgres', options: { host: '127.0.0.1', port: '55432', user: 'postgres', database: 'dbaser', ssl: 'prefer' }, secrets: { password: 'dbaser' } });
    created.push(pgComp.id);
    await api.runSql(pgComp.id, 'DROP SCHEMA IF EXISTS dbaser_comp CASCADE; CREATE SCHEMA dbaser_comp; CREATE TABLE dbaser_comp."Pedidos"(id int, "Total" numeric); CREATE TABLE dbaser_comp.itens(pedido_id int, sku text)');
    const pgEl = (await api.tree.getChildren()).find((e) => e.type === 'connection' && e.config.id === pgComp.id)!;
    const schemas = await complete(pgEl, 'SELECT * FROM |');
    assert.ok(schemas.includes('dbaser_comp'), 'esquema não sugerido');
    assert.deepEqual((await complete(pgEl, 'SELECT * FROM dbaser_comp.|')).filter((l) => l === 'itens' || l === 'Pedidos').sort(), ['Pedidos', 'itens']);
    const cols = await complete(pgEl, 'SELECT p.| FROM dbaser_comp."Pedidos" p');
    assert.deepEqual(cols, ['id', 'Total']);
    await api.runSql(pgComp.id, "CREATE FUNCTION dbaser_comp.add_tax(price numeric, rate numeric DEFAULT 0.1) RETURNS numeric LANGUAGE sql AS 'SELECT price * (1 + rate)'; COMMENT ON FUNCTION dbaser_comp.add_tax(numeric, numeric) IS 'Price with tax'");
    const own = (await suggestions(pgEl, 'SELECT |')).find((i) => labelOf(i) === 'add_tax' && i.detail === 'dbaser_comp')!;
    assert.equal((own.insertText as vscode.SnippetString).value, 'dbaser_comp.add_tax($0)');
    assert.match((own.documentation as vscode.MarkdownString).value, /add_tax\(\s*price numeric\s*\[, rate numeric\]\s*\) → numeric[\s\S]*Price with tax/);
    const ownHelp = await signature(pgEl, 'SELECT dbaser_comp.add_tax(10, |)');
    assert.equal(ownHelp!.signatures[0]!.label, 'dbaser_comp.add_tax(price numeric [, rate numeric]) → numeric');
    assert.equal(ownHelp!.activeParameter, 1);
    await api.runSql(pgComp.id, 'DROP SCHEMA dbaser_comp CASCADE');
    step('autocomplete (PostgreSQL): esquema., alias. com tabela entre aspas; função criada no banco, com comentário e parâmetros');
  }
  // EXPLAIN: o comando sob o cursor vira um documento de texto com o plano; o comando explicado não executa
  await vscode.commands.executeCommand('dbaser.newQuery', sqEl);
  const planEditor = vscode.window.activeTextEditor!;
  await planEditor.edit((b) => b.insert(new vscode.Position(0, 0), 'DELETE FROM cliente WHERE id = 1;\n\nSELECT * FROM cliente WHERE id = 2'));
  planEditor.selection = new vscode.Selection(2, 5, 2, 5);
  await vscode.commands.executeCommand('dbaser.explainQuery');
  const plan = await waitFor('plano de execução', () => api.plans.last?.text.includes('SEARCH') && api.plans.last);
  assert.match(plan.title, /^Plan - sqlite/);
  assert.match(plan.text, /^-- sqlite: estimated plan\n-- SELECT \* FROM cliente WHERE id = 2\n\nQUERY PLAN\n/);
  // o plano abriu ao lado e tomou o foco; pelos menus do editor o VS Code passa o arquivo, e é isso que o comando usa
  planEditor.selection = new vscode.Selection(0, 3, 0, 3);
  await vscode.commands.executeCommand('dbaser.explainQuery', planEditor.document.uri);
  await waitFor('plano do DELETE', () => api.plans.last?.text.includes('DELETE FROM cliente') && api.plans.last);
  assert.deepEqual((await api.runSql(sq.id, 'SELECT count(*) FROM cliente'))?.rows, [[2]], 'explicar não pode executar o DELETE');
  step('EXPLAIN: plano estimado abre ao lado (SELECT sob o cursor e DELETE sem executá-lo)');
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');

  // Comparar dados entre dois bancos diferentes (SQLite × DuckDB): diferenças, script de sincronização, e depois igual
  await api.runSql(sq.id, "CREATE TABLE pessoa(id INTEGER PRIMARY KEY, nome TEXT, saldo NUMERIC); INSERT INTO pessoa VALUES (1, 'Ana', 10.5), (2, 'Bruno', 20), (3, 'Carla', 30)");
  await api.runSql(mem.id, "CREATE TABLE pessoa(id BIGINT PRIMARY KEY, nome VARCHAR, saldo DECIMAL(10,2)); INSERT INTO pessoa VALUES (1, 'Ana', 10.50), (2, 'Bruna', 20.00), (4, 'Dora', 40.00)");
  const memEl = (await api.tree.getChildren()).find((e) => e.type === 'connection' && e.config.id === mem.id)!;
  const memMain = (await api.tree.getChildren(memEl)).find((e) => e.type === 'node' && e.node.ref.kind === 'schema' && e.node.label === 'main')!;
  const pessoaLite = await dig(api, sqEl, 'Tables', 'pessoa');
  const pessoaMem = await dig(api, memMain, 'Tables', 'pessoa');
  await vscode.commands.executeCommand('dbaser.compareSelect', pessoaLite);
  let asked: any[] = [];
  await withDialogs(
    { pick: (items) => ((asked = items), items.filter((i) => i.label === 'id')), input: () => undefined },
    () => vscode.commands.executeCommand('dbaser.compareWith', pessoaMem),
  );
  assert.deepEqual(asked.map((i) => [i.label, i.picked]), [['id', true], ['nome', false], ['saldo', false]], 'a chave primária já vem marcada');
  const cmp = api.compare.last!;
  assert.deepEqual([cmp.result.same, cmp.result.onlyA.length, cmp.result.onlyB.length, cmp.result.changed.map((c) => c.diffs)], [1, 1, 1, [['nome']]]);
  const diffTab = vscode.window.tabGroups.all.flatMap((g) => g.tabs).find((t) => t.input instanceof vscode.TabInputTextDiff && /only in A/.test(t.label));
  assert.ok(diffTab, 'o editor de diferenças não abriu');
  const diffInput = diffTab.input as vscode.TabInputTextDiff;
  assert.equal((await vscode.workspace.openTextDocument(diffInput.original)).getText(), 'id=2 | nome="Bruno" | saldo=20\nid=3 | nome="Carla" | saldo=30\n');
  assert.equal((await vscode.workspace.openTextDocument(diffInput.modified)).getText(), 'id=2 | nome="Bruna" | saldo=20\nid=4 | nome="Dora" | saldo=40\n');
  // script: deixa o DuckDB (B) igual ao SQLite (A); executado, as duas tabelas passam a ser iguais
  const syncB = cmp.script('b');
  assert.match(syncB, /DELETE FROM "main"\."pessoa" WHERE "id" = 4;/);
  const doc = await api.compare.openScript('b', cmp.a, cmp.b, cmp.script);
  assert.equal(doc.languageId, 'sql');
  assert.equal(api.manager.get(cmp.b.connectionId)?.name, 'memória');
  await api.runSql(mem.id, syncB);
  await withDialogs({ pick: (items) => items.filter((i) => i.label === 'id'), input: () => undefined }, () => vscode.commands.executeCommand('dbaser.compareWith', pessoaMem));
  const again = api.compare.last!.result;
  assert.deepEqual([again.same, again.changed.length + again.onlyA.length + again.onlyB.length], [3, 0]);
  step('comparar dados SQLite × DuckDB: chave sugerida pela PK, editor de diff nativo, script executado deixa os dois iguais');
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');

  // Notebook: cada conexão é um "kernel"; célula SQL com vários comandos dá uma saída por comando; erro vira saída de erro;
  // o arquivo .dbnb guarda a conexão; o autocomplete funciona dentro das células
  {
    const finished = (cell: vscode.NotebookCell) => cell.executionSummary?.success !== undefined;
    const nbText = (cell: vscode.NotebookCell, mime: string, index = 0) => new TextDecoder().decode(cell.outputs[index]?.items.find((i) => i.mime === mime)?.data ?? new Uint8Array());
    const nb = await api.notebooks.create(sq.id);
    assert.equal(nb.notebookType, 'dbaser-notebook');
    assert.equal((nb.metadata as { connection?: { id: string } }).connection?.id, sq.id);
    const put = new vscode.WorkspaceEdit();
    put.set(nb.uri, [
      vscode.NotebookEdit.replaceCells(new vscode.NotebookRange(0, 1), [
        new vscode.NotebookCellData(vscode.NotebookCellKind.Code, 'SELECT id, nome FROM cliente ORDER BY id;\nSELECT count(*) AS n FROM cliente', 'sql'),
        new vscode.NotebookCellData(vscode.NotebookCellKind.Markup, '# Anotações', 'markdown'),
        new vscode.NotebookCellData(vscode.NotebookCellKind.Code, 'SELEC 1', 'sql'),
        new vscode.NotebookCellData(vscode.NotebookCellKind.Code, 'SELECT c.id, c. FROM cliente c', 'sql'),
      ]),
    ]);
    assert.ok(await vscode.workspace.applyEdit(put));
    await vscode.commands.executeCommand('notebook.cell.execute', { ranges: [{ start: 0, end: 1 }], document: nb.uri });
    const first = await waitFor('saída da célula 1', () => nb.cellAt(0).outputs.length === 2 && finished(nb.cellAt(0)) && nb.cellAt(0));
    assert.match(nbText(first, 'text/html', 0), /<td[^>]*>Ana<\/td>/);
    assert.match(nbText(first, 'text/html', 0), /2 rows/);
    assert.equal(nbText(first, 'text/plain', 1), 'n\n2');
    assert.equal(first.executionSummary?.success, true);
    // erro: uma saída de erro, célula marcada como falha, e a célula de texto não executa
    await vscode.commands.executeCommand('notebook.cell.execute', { ranges: [{ start: 1, end: 3 }], document: nb.uri });
    const bad = await waitFor('saída de erro', () => nb.cellAt(2).outputs.length === 1 && nb.cellAt(2).outputs[0]!.items[0]!.mime === 'application/vnd.code.notebook.error' && nb.cellAt(2));
    assert.equal(bad.outputs[0]!.items[0]!.mime, 'application/vnd.code.notebook.error');
    assert.equal(bad.executionSummary?.success, false);
    assert.equal(nb.cellAt(1).outputs.length, 0);
    // o autocomplete conhece o notebook (e portanto a conexão) pela célula
    const cell = nb.cellAt(3);
    const col = cell.document.getText().indexOf('c. FROM') + 2;
    const comp = await vscode.commands.executeCommand<vscode.CompletionList>('vscode.executeCompletionItemProvider', cell.document.uri, new vscode.Position(0, col));
    const compLabels = comp.items.map((i) => (typeof i.label === 'string' ? i.label : i.label.label));
    assert.ok(compLabels.includes('nome') && compLabels.includes('id'), `autocomplete na célula: ${compLabels.slice(0, 8)}`);
    step('notebook: kernel = conexão, uma saída por comando, erro vira saída de erro, autocomplete dentro da célula');

    // A saída de cada comando é a grade (renderizador de notebook): um item JSON com a key da saída, o idioma e o resultado, antes das cópias
    // em HTML/texto. Consulta de uma tabela só com a chave primária é editável; a extensão trata o que a grade manda (preferências, salvar, copiar, limite).
    {
      const MIME = 'application/x-dbaser-result';
      const grid = (cell: vscode.NotebookCell, index: number) => {
        const item = cell.outputs[index]!.items.find((i) => i.mime === MIME);
        assert.ok(item, `a grade vem na saída ${index} da célula`);
        assert.equal(cell.outputs[index]!.items[0]!.mime, MIME, 'a grade vem primeiro; HTML e texto são as alternativas');
        return JSON.parse(new TextDecoder().decode(item.data)) as { key: string; i18n: { locale: string }; message: Record<string, any> };
      };
      const one = grid(first, 0);
      assert.equal(one.message.type, 'result');
      assert.deepEqual(one.message.result.columns.map((c: { name: string }) => c.name), ['id', 'nome']);
      assert.deepEqual(one.message.edit.primaryKey, ['id']);
      assert.equal(one.message.edit.table.path.at(-1), 'cliente');
      assert.equal(one.i18n.locale, 'en');
      const two = grid(first, 1);
      assert.equal(two.message.edit, undefined, 'count(*) não é edição de linhas');
      assert.equal(two.message.editNote, undefined);
      assert.notEqual(one.key, two.key);
      assert.ok(api.notebookOutputs.size >= 2);

      const sent: [string, Record<string, any>][] = [];
      api.notebookOutputs.onSend = (key, message) => void sent.push([key, message]);
      const key = one.key;
      const reply = (type: string) => waitFor(`resposta ${type} da saída`, () => sent.find(([k, m]) => k === key && m.type === type)?.[1]);
      const send = (message: Record<string, unknown>) => api.notebookOutputs.dispatch(undefined, { key, ...message });
      try {
        // a grade avisa que está pronta: chegam as preferências (limites)
        await send({ type: 'ready' });
        const prefs = await reply('prefs');
        assert.equal(prefs.maxRows.rows, 200);

        // salvar edição: UPDATE pela chave primária, a consulta é repetida só nessa saída e a grade recebe o resultado com o aviso
        sent.length = 0;
        await send({ type: 'commit', changes: { updates: [{ key: { id: 1 }, set: { nome: 'Ana Maria' } }], inserts: [], deletes: [] } });
        const saved = await reply('result');
        assert.equal(saved.notice, '1 change saved.');
        assert.equal(saved.keepScroll, true);
        assert.deepEqual(saved.result.rows[0], [1, 'Ana Maria']);
        assert.ok(saved.edit, 'o resultado novo continua editável');
        assert.deepEqual((await api.runSql(sq.id, 'SELECT nome FROM cliente WHERE id = 1'))?.rows, [['Ana Maria']]);

        // o banco recusa (chave duplicada): nada é gravado e o erro vai para a grade
        sent.length = 0;
        await send({ type: 'commit', changes: { updates: [], inserts: [{ id: 1, nome: 'repetido' }], deletes: [] } });
        const refused = await reply('table:status');
        assert.equal(refused.level, 'error');
        assert.deepEqual((await api.runSql(sq.id, 'SELECT count(*) FROM cliente'))?.rows, [[2]]);

        // copiar linhas escolhidas na grade: o Exporter lê a saída como se fosse o painel
        await send({ type: 'rows', action: 'copy', format: 'markdown', scope: 'all', data: { columns: [{ name: 'id', type: 'integer' }, { name: 'nome', type: 'text' }], rows: [[1, 'Ana Maria']] } });
        for (let i = 0; i < 100 && !(await vscode.env.clipboard.readText()).includes('Ana Maria'); i++) await new Promise((r) => setTimeout(r, 50));
        assert.match(await vscode.env.clipboard.readText(), /\|\s+id \| nome\s+\|\n\|[-: ]+\|[-: ]+\|\n\|\s+1 \| Ana Maria\s+\|/);

        // limite: o botão da grade repete só o comando dessa saída com o limite novo
        sent.length = 0;
        await send({ type: 'limit', value: 1, dirty: false });
        const cut = await reply('result');
        assert.equal(cut.result.rows.length, 1);
        assert.equal(cut.result.truncated, true);
        assert.equal(cut.limit.rows, 1);
      } finally {
        api.notebookOutputs.onSend = undefined;
        await vscode.workspace.getConfiguration('dbaser').update('maxRows', undefined, vscode.ConfigurationTarget.Global);
        await api.runSql(sq.id, "UPDATE cliente SET nome = 'Ana' WHERE id = 1");
      }
      // executar a célula de novo troca as saídas: as sessões antigas deixam de valer
      await vscode.commands.executeCommand('notebook.cell.execute', { ranges: [{ start: 0, end: 1 }], document: nb.uri });
      await waitFor('célula 1 executada de novo', () => nb.cellAt(0).outputs.length === 2 && finished(nb.cellAt(0)) && grid(nb.cellAt(0), 0).key !== key);
      await api.notebookOutputs.dispatch(undefined, { key, type: 'commit', changes: { updates: [], inserts: [], deletes: [] } }); // key antiga: ignorada, sem erro
      step('notebook: a saída é a grade (item JSON antes do HTML), edita e salva, copia, muda o limite e descarta ao reexecutar');
    }

    // Ctrl+Enter (dbaser.runQuery) dentro de uma célula executa a célula: o resultado abre logo abaixo dela, no notebook, e não no painel de baixo
    {
      const nb2 = await api.notebooks.create(sq.id);
      const edit = new vscode.WorkspaceEdit();
      edit.set(nb2.uri, [vscode.NotebookEdit.replaceCells(new vscode.NotebookRange(0, 1), [new vscode.NotebookCellData(vscode.NotebookCellKind.Code, 'SELECT 7 AS sete', 'sql')])]);
      assert.ok(await vscode.workspace.applyEdit(edit));
      const editor = await vscode.window.showNotebookDocument(nb2);
      editor.selection = new vscode.NotebookRange(0, 1);
      await vscode.commands.executeCommand('notebook.cell.edit');
      await waitFor('o editor da célula com o foco', () => vscode.window.activeTextEditor?.document.uri.scheme === 'vscode-notebook-cell' || undefined);
      const panelBefore = api.lastPanelMessage();
      await vscode.commands.executeCommand('dbaser.runQuery');
      const cell = await waitFor('saída da célula executada pelo atalho', () => nb2.cellAt(0).outputs.length === 1 && finished(nb2.cellAt(0)) && nb2.cellAt(0));
      assert.ok(cell.outputs[0]!.items.some((i) => i.mime === 'application/x-dbaser-result'), 'a grade abre dentro do notebook');
      assert.equal(api.lastPanelMessage(), panelBefore, 'o painel de resultados de baixo não recebe nada');
      step('notebook: Ctrl+Enter na célula executa a célula (o resultado abre abaixo dela, não no painel)');
    }

    // Consulta longa: a saída da célula é o placeholder de "executando" (com o comando e o relógio) até o resultado chegar, e o botão Cancelar
    // do placeholder interrompe. Comando que não devolve tabela: a mensagem de sucesso e o comando executado.
    {
      const MIME = 'application/x-dbaser-result';
      const message = (cell: vscode.NotebookCell, index: number) => {
        const item = cell.outputs[index]?.items.find((i) => i.mime === MIME);
        return item ? (JSON.parse(new TextDecoder().decode(item.data)) as { key: string; message: Record<string, any> }) : undefined;
      };
      const SLOW = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 6000000) SELECT count(*) AS n FROM c';
      const nb3 = await api.notebooks.create(sq.id);
      const put3 = new vscode.WorkspaceEdit();
      put3.set(nb3.uri, [
        vscode.NotebookEdit.replaceCells(new vscode.NotebookRange(0, 1), [
          new vscode.NotebookCellData(vscode.NotebookCellKind.Code, SLOW, 'sql'),
          new vscode.NotebookCellData(vscode.NotebookCellKind.Code, "INSERT INTO cliente(nome) VALUES ('Zé');\nDELETE FROM cliente WHERE nome = 'Zé'", 'sql'),
          new vscode.NotebookCellData(vscode.NotebookCellKind.Code, 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 900000000) SELECT count(*) AS n FROM c', 'sql'),
        ]),
      ]);
      assert.ok(await vscode.workspace.applyEdit(put3));
      await vscode.window.showNotebookDocument(nb3);

      // 1) o placeholder aparece enquanto roda
      void vscode.commands.executeCommand('notebook.cell.execute', { ranges: [{ start: 0, end: 1 }], document: nb3.uri });
      const running = await waitFor('placeholder de execução na saída', () => {
        const m = message(nb3.cellAt(0), 0);
        return m?.message.type === 'running' ? m : undefined;
      });
      assert.equal(running.message.sql, SLOW);
      assert.ok(typeof running.message.startedAt === 'number' && Date.now() - running.message.startedAt < 60_000);
      const done = await waitFor('resultado no lugar do placeholder', () => {
        const cell = nb3.cellAt(0);
        const m = message(cell, 0);
        return cell.executionSummary?.success && m?.message.type === 'result' ? m : undefined;
      }, 60_000);
      assert.deepEqual(done.message.result.rows, [[6000000]]);
      assert.notEqual(done.key, running.key, 'o resultado é outra saída: o placeholder saiu');

      // 2) comandos sem tabela: uma saída por comando, cada uma com a mensagem e o comando
      await vscode.commands.executeCommand('notebook.cell.execute', { ranges: [{ start: 1, end: 2 }], document: nb3.uri });
      const dml = await waitFor('saídas dos comandos sem tabela', () => {
        const cell = nb3.cellAt(1);
        return cell.executionSummary?.success && cell.outputs.length === 2 ? cell : undefined;
      });
      const first = message(dml, 0)!.message;
      const second = message(dml, 1)!.message;
      assert.equal(first.result.columns.length, 0);
      assert.equal(first.sql, "INSERT INTO cliente(nome) VALUES ('Zé')");
      assert.equal(first.result.message, '1 row affected.');
      assert.equal(second.sql, "DELETE FROM cliente WHERE nome = 'Zé'");
      assert.equal(second.edit, undefined);

      // 3) o botão Cancelar do placeholder interrompe a consulta (a célula falha e a conexão se recupera)
      void vscode.commands.executeCommand('notebook.cell.execute', { ranges: [{ start: 2, end: 3 }], document: nb3.uri });
      const slow = await waitFor('placeholder da consulta que vai ser cancelada', () => {
        const m = message(nb3.cellAt(2), 0);
        return m?.message.type === 'running' ? m : undefined;
      });
      const t0 = Date.now();
      await api.notebookOutputs.dispatch(undefined, { key: slow.key, type: 'cancel' });
      const failed = await waitFor('célula cancelada', () => {
        const cell = nb3.cellAt(2);
        return cell.executionSummary?.success === false ? cell : undefined;
      }, 20_000);
      assert.equal(failed.outputs[0]!.items[0]!.mime, 'application/vnd.code.notebook.error');
      assert.ok(Date.now() - t0 < 10_000, 'cancelar interrompeu a consulta');
      assert.deepEqual((await api.runSql(sq.id, 'SELECT count(*) FROM cliente'))?.rows, [[2]], 'a conexão continua boa depois de cancelar');
      step('notebook: placeholder de execução (comando e relógio), resultado no lugar dele, comandos sem tabela com a mensagem e o comando, Cancelar interrompe');
    }

    // O painel de resultados: o placeholder de "executando" (com o comando) enquanto roda e, num comando sem tabela, o comando junto da mensagem
    {
      const slow = api.runSql(sq.id, 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 6000000) SELECT count(*) AS n FROM c');
      const msg = await waitFor('placeholder no painel', () => {
        const m = api.lastPanelMessage();
        return m?.type === 'running' && m.sql ? m : undefined;
      });
      assert.ok(msg.sql!.includes('WITH RECURSIVE') && typeof msg.startedAt === 'number');
      await slow;
      assert.equal(api.lastPanelMessage()?.type, 'result');
      await api.runSql(sq.id, "UPDATE cliente SET nome = nome WHERE id = 1");
      const note = api.lastPanelMessage();
      assert.equal(note?.type, 'result');
      if (note?.type === 'result') {
        assert.equal(note.result.columns.length, 0);
        assert.equal(note.sql, 'UPDATE cliente SET nome = nome WHERE id = 1');
      }
      await api.runSql(sq.id, 'SELECT 1 AS um');
      const table = api.lastPanelMessage();
      assert.ok(table?.type === 'result' && table.sql === undefined, 'resultado com tabela não leva o comando');
      step('painel: placeholder de execução com o comando; comando sem tabela leva o comando junto da mensagem');
    }

    // arquivo .dbnb em disco: abre com as células e a conexão gravada, e o kernel já vem escolhido
    const file = join(dir, 'relatorio.dbnb');
    const { writeFileSync } = require('node:fs') as typeof import('node:fs');
    writeFileSync(file, JSON.stringify({ dbaser: 1, connection: { id: 'id-de-outra-maquina', name: 'sqlite' }, cells: [{ type: 'markdown', source: '# Relatório' }, { type: 'code', language: 'sql', source: 'SELECT nome FROM cliente WHERE id = 1' }] }));
    const opened = await vscode.workspace.openNotebookDocument(vscode.Uri.file(file));
    assert.deepEqual(opened.getCells().map((c) => [c.kind, c.document.languageId]), [[vscode.NotebookCellKind.Markup, 'markdown'], [vscode.NotebookCellKind.Code, 'sql']]);
    await vscode.window.showNotebookDocument(opened);
    // a conexão gravada tem id de "outra máquina": é achada pelo nome e o kernel já vem escolhido, sem o usuário escolher
    await waitFor('kernel escolhido sozinho pelo nome da conexão gravada', () => api.notebooks.selectedFor(opened) === sq.id);
    await vscode.commands.executeCommand('notebook.cell.execute', { ranges: [{ start: 1, end: 2 }], document: opened.uri });
    const ran = await waitFor('célula do arquivo sem escolher kernel', () => opened.cellAt(1).outputs.length === 1 && finished(opened.cellAt(1)) && opened.cellAt(1));
    assert.match(nbText(ran, 'text/html'), /<td[^>]*>Ana<\/td>/);
    // salvar de volta: o conteúdo é o JSON do formato, sem saídas
    const rewrite = new vscode.WorkspaceEdit();
    rewrite.set(opened.uri, [vscode.NotebookEdit.replaceCells(new vscode.NotebookRange(1, 2), [new vscode.NotebookCellData(vscode.NotebookCellKind.Code, 'SELECT 2', 'sql')])]);
    await vscode.workspace.applyEdit(rewrite);
    assert.ok(await opened.save());
    const saved = JSON.parse((require('node:fs') as typeof import('node:fs')).readFileSync(file, 'utf8'));
    assert.equal(saved.dbaser, 1);
    assert.equal(saved.cells[1].source, 'SELECT 2');
    assert.equal(saved.cells[0].type, 'markdown');
    assert.ok(!JSON.stringify(saved).includes('outputs'));
    step('notebook: arquivo .dbnb abre com células e linguagens, acha a conexão pelo nome e salva de volta sem saídas');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  }

  // Diagrama ER: abre a partir da árvore, desenha tabelas e relações, seleciona, busca, arrasta (e lembra), muda de modo,
  // abre a tabela por duplo clique e exporta SVG/PNG
  {
    const erdOut = process.env.DBASER_ERD_OUT; // opcional: copia as imagens para um lugar onde dê para olhar
    const copyOut = (file: string, name: string) => {
      if (erdOut) require('node:fs').copyFileSync(file, join(erdOut, name));
    };
    const lite = await api.manager.add({ name: 'erd-sqlite', kind: 'sqlite', options: { path: join(dir, 'erd.sqlite') } });
    created.push(lite.id);
    for (const sql of [
      'CREATE TABLE cliente(id INTEGER PRIMARY KEY, nome TEXT NOT NULL, email TEXT)',
      'CREATE TABLE produto(id INTEGER PRIMARY KEY, nome TEXT NOT NULL, preco NUMERIC)',
      'CREATE TABLE pedido(id INTEGER PRIMARY KEY, cliente_id INTEGER NOT NULL REFERENCES cliente(id), total NUMERIC, criado TEXT)',
      'CREATE TABLE item(pedido_id INTEGER NOT NULL REFERENCES pedido(id), linha INTEGER NOT NULL, produto_id INTEGER REFERENCES produto(id), qtd INTEGER, PRIMARY KEY (pedido_id, linha))',
      'CREATE TABLE categoria(id INTEGER PRIMARY KEY, pai_id INTEGER REFERENCES categoria(id), nome TEXT)',
      'CREATE TABLE linha_nota(a INTEGER, b INTEGER, PRIMARY KEY (a, b))',
      'CREATE TABLE detalhe(a INTEGER, b INTEGER, x TEXT, FOREIGN KEY (a, b) REFERENCES linha_nota(a, b))',
      'CREATE TABLE config(chave TEXT PRIMARY KEY, valor TEXT)',
      'CREATE VIEW vw_pedidos AS SELECT id, total FROM pedido',
    ]) await api.runSql(lite.id, sql);
    const liteEl = (await api.tree.getChildren()).find((e) => e.type === 'connection' && e.config.id === lite.id)!;
    assert.equal(api.tree.getTreeItem(liteEl).contextValue, 'connection.dump.erd.on', 'SQLite oferece o diagrama na conexão (e ela está conectada: já foi usada)');

    await vscode.commands.executeCommand('dbaser.openDiagram', liteEl);
    const panel = api.erd.list().find((p) => p.connectionId === lite.id)!;
    assert.ok(panel, 'o painel do diagrama não abriu');
    let st = await panel.settled();
    assert.deepEqual([st.tables.length, st.relations, st.drawnTables, st.drawnEdges], [9, 5, 9, 5], JSON.stringify(st.info));
    const box = (name: string) => st.tables.find((t: any) => t.name === name);
    const overlap = (a: any, b: any) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
    for (const [i, a] of st.tables.entries()) for (const b of st.tables.slice(i + 1)) assert.ok(!overlap(a, b), `${a.name} sobrepõe ${b.name}`);
    assert.ok(box('cliente').x < box('pedido').x && box('pedido').x < box('item').x && box('produto').x < box('item').x, 'pais à esquerda dos filhos');
    assert.equal(box('vw_pedidos').kind, 'view');
    assert.match(st.info, /9 tables · 5 relationships/);

    // selecionar destaca a vizinhança (relações do pedido: com cliente e com item) e apaga o resto
    st = await panel.test({ op: 'select', name: 'pedido' });
    assert.deepEqual(st.highlighted.length, 2);
    assert.deepEqual(st.tables.filter((t: any) => !t.dim).map((t: any) => t.name).sort(), ['cliente', 'item', 'pedido']);
    assert.ok(box('pedido').selected);
    st = await panel.test({ op: 'select' });
    assert.ok(st.tables.every((t: any) => !t.dim) && st.highlighted.length === 0);
    // busca: o que casa fica aceso, o resto apagado; Enter leva até lá
    st = await panel.test({ op: 'search', text: 'DET' });
    assert.deepEqual(st.tables.filter((t: any) => t.match).map((t: any) => t.name), ['detalhe']);
    assert.ok(st.tables.filter((t: any) => !t.match).every((t: any) => t.dim));
    st = await panel.test({ op: 'search', text: 'DET', next: true }); // Enter: seleciona o achado (e a vizinhança fica acesa)
    assert.deepEqual(st.tables.filter((t: any) => !t.dim).map((t: any) => t.name).sort(), ['detalhe', 'linha_nota']);
    st = await panel.test({ op: 'search', text: '' });
    st = await panel.test({ op: 'select' });

    // painel lateral: colunas, referências e (lidos do servidor ao selecionar) os índices
    const until = async (probe: (s: any) => boolean, what: string) => {
      let s = await panel.test({ op: 'state' });
      for (let i = 0; i < 60 && !probe(s); i++) {
        await new Promise((r) => setTimeout(r, 100));
        s = await panel.test({ op: 'state' });
      }
      assert.ok(probe(s), `${what}: ${JSON.stringify(s.side)}`);
      return s;
    };
    st = await panel.test({ op: 'select', name: 'pedido' });
    assert.equal(st.side.visible, true);
    assert.equal(st.side.title, 'pedido');
    assert.deepEqual(st.side.columns, ['id', 'cliente_id', 'total', 'criado']);
    assert.ok(st.side.refs.includes('→ cliente.id') && st.side.refs.includes('← item.pedido_id'), JSON.stringify(st.side.refs));
    assert.deepEqual(st.side.sections.slice(0, 2), ['Columns (4)', 'References (1)']);
    assert.deepEqual(st.side.actions, ['Open data', 'Focus', 'Mermaid', 'DDL']);
    st = await until((s) => s.side.indexNames.length > 0, 'índices do pedido');
    assert.ok(st.side.indexNames.includes('PRIMARY KEY'), JSON.stringify(st.side.indexNames));
    st = await panel.test({ op: 'select', name: 'item' });
    st = await until((s) => s.side.indexNames.length > 0, 'índices do item');
    assert.ok(st.side.indexes.some((t: string) => t.includes('PRIMARY') && t.includes('(pedido_id, linha)')), JSON.stringify(st.side.indexes));
    // fechar e reabrir o painel
    st = await panel.test({ op: 'toolbar', id: 'details' });
    assert.deepEqual([st.side.open, st.side.visible], [false, false]);
    st = await panel.test({ op: 'toolbar', id: 'details' });
    assert.equal(st.side.visible, true);
    // relação selecionada
    st = await panel.test({ op: 'select-rel', index: 0 });
    assert.equal(st.side.title, 'Relationship');
    assert.ok(st.side.muted.some((m: string) => /Required|Optional/.test(m)));
    // seleção múltipla (Ctrl+clique): vizinhança somada, painel de conjunto, Mermaid/DDL só dessas tabelas
    await panel.test({ op: 'select', name: 'pedido' });
    st = await panel.test({ op: 'select', name: 'cliente', add: true });
    assert.deepEqual(st.selected.sort(), ['cliente', 'pedido']);
    assert.equal(st.side.title, '2 tables selected');
    assert.deepEqual(st.side.actions, ['Focus', 'Mermaid', 'DDL', 'Clear']);
    await panel.test({ op: 'side-click', text: 'Mermaid' });
    const mer = await waitFor('Mermaid gerado', () => panel.lastText?.what === 'mermaid' && panel.lastText);
    assert.equal(mer.keys.length, 2);
    assert.ok(mer.text.includes('pedido {') && mer.text.includes('cliente {') && !mer.text.includes('item {'), mer.text);
    assert.ok(mer.text.includes('cliente ||..o{ pedido'), mer.text);
    assert.equal(await vscode.env.clipboard.readText(), mer.text, 'foi para a área de transferência');
    await panel.test({ op: 'toolbar', id: 'ddl' });
    const ddl = await waitFor('DDL gerado', () => panel.lastText?.what === 'ddl' && panel.lastText);
    // DDL completo: no SQLite é o texto original do CREATE guardado no banco; referenciada antes de quem referencia
    assert.ok(ddl.text.indexOf('CREATE TABLE cliente') >= 0 && ddl.text.indexOf('CREATE TABLE cliente') < ddl.text.indexOf('CREATE TABLE pedido'), ddl.text);
    assert.ok(ddl.text.includes('REFERENCES cliente(id)') && !ddl.text.includes('item'), ddl.text);
    assert.match(ddl.text, /^-- DDL generated from the database \(sqlite\)/);
    // Ctrl+clique de novo tira a tabela do conjunto; sem seleção, Mermaid/DDL são do diagrama todo
    st = await panel.test({ op: 'select', name: 'cliente', add: true });
    assert.deepEqual(st.selected, ['pedido']);
    await panel.test({ op: 'select' });
    st = await panel.test({ op: 'state' });
    assert.equal(st.side.visible, false, 'sem seleção o painel some');
    await panel.test({ op: 'toolbar', id: 'mermaid' });
    const all = await waitFor('Mermaid do diagrama todo', () => panel.lastText?.what === 'mermaid' && panel.lastText.keys.length === 0 && panel.lastText);
    assert.ok(all.text.includes('vw_pedidos {') && all.text.includes('detalhe {'));

    // hover: coluna com relação acende a relação e as colunas das duas pontas; o resto esmaece; sem relação não acende nada
    st = await panel.test({ op: 'hover-col', name: 'cliente', col: 'id' });
    assert.deepEqual(st.hot.cols, ['cliente.id', 'pedido.cliente_id']);
    assert.equal(st.hot.rels.length, 1);
    assert.equal(st.hot.faded, st.relations - 1);
    assert.equal(st.hot.tip, 'pedido.cliente_id → cliente.id');
    st = await panel.test({ op: 'hover-col', name: 'pedido', col: 'id' });
    assert.deepEqual(st.hot.cols, ['item.pedido_id', 'pedido.id']);
    st = await panel.test({ op: 'hover-col', name: 'cliente', col: 'nome' });
    assert.deepEqual([st.hot.cols.length, st.hot.rels.length, st.hot.faded, st.hot.tip], [0, 0, 0, ''], 'coluna sem relação não acende nada');
    st = await panel.test({ op: 'hover-rel', index: 0 });
    assert.equal(st.hot.rels.length, 1);
    assert.ok(st.hot.cols.length >= 2 && st.hot.tip.includes('→'));
    st = await panel.test({ op: 'hover-clear' });
    assert.deepEqual([st.hot.cols.length, st.hot.rels.length, st.hot.faded], [0, 0, 0]);
    // o mesmo com eventos de mouse de verdade (passando pelos ouvintes da tela): coluna, relação, corpo da tabela, sair do desenho
    st = await panel.test({ op: 'dom-hover-col', name: 'pedido', col: 'cliente_id' });
    assert.deepEqual(st.hot.cols, ['cliente.id', 'pedido.cliente_id']);
    st = await panel.test({ op: 'dom-hover-rel', index: 0 });
    assert.equal(st.hot.rels.length, 1);
    st = await panel.test({ op: 'dom-hover-none' });
    assert.deepEqual([st.hot.cols.length, st.hot.rels.length], [0, 0], 'o mouse na tabela, fora das colunas com relação, apaga o destaque');
    st = await panel.test({ op: 'dom-hover-col', name: 'item', col: 'produto_id' });
    assert.equal(st.hot.cols.length, 2);
    st = await panel.test({ op: 'dom-leave' });
    assert.equal(st.hot.cols.length, 0, 'sair do desenho apaga o destaque');
    // arrastar uma tabela move ela e as relações, e a posição é lembrada na próxima vez que o diagrama abre
    const before = { ...st.tables.find((t: any) => t.name === 'config') };
    st = await panel.test({ op: 'drag', name: 'config', dx: 333, dy: -17 });
    assert.deepEqual([st.tables.find((t: any) => t.name === 'config').x, st.tables.find((t: any) => t.name === 'config').y], [before.x + 333, before.y - 17]);
    // a página espera ~350 ms antes de mandar a disposição (mais, com a máquina ocupada): fechar antes disso perderia a posição
    await waitFor('disposição do diagrama guardada', () => Object.values(api.erd.layouts()[panel.key]?.positions ?? {}).some(([x, y]) => x === before.x + 333 && y === before.y - 17));
    panel.dispose();
    await vscode.commands.executeCommand('dbaser.openDiagram', liteEl);
    const again = api.erd.list().find((p) => p.connectionId === lite.id)!;
    st = await again.settled();
    assert.deepEqual([st.tables.find((t: any) => t.name === 'config').x, st.tables.find((t: any) => t.name === 'config').y], [before.x + 333, before.y - 17], 'a posição arrumada não foi lembrada');

    // modos: só chaves (menos colunas), sem views (menos tabelas); Reorganizar descarta a posição arrumada
    const allCols = st.tables.find((t: any) => t.name === 'pedido').columns;
    st = await again.test({ op: 'mode', value: 'keys' });
    assert.ok(st.tables.find((t: any) => t.name === 'pedido').columns < allCols, 'só chaves deveria ter menos colunas');
    assert.equal(st.mode, 'keys');
    st = await again.test({ op: 'views', on: false });
    assert.deepEqual([st.tables.length, st.showViews], [8, false]);
    st = await again.test({ op: 'views', on: true });
    st = await again.test({ op: 'mode', value: 'all' });
    assert.equal(st.tables.length, 9);
    assert.notEqual(st.tables.find((t: any) => t.name === 'config').x, before.x + 333, 'Reorganizar deveria descartar a posição arrumada');

    // duplo clique abre a tabela na aba de dados
    await again.test({ op: 'dblclick', name: 'pedido' });
    await waitFor('aba de dados aberta pelo diagrama', () => api.tableTabs.list().find((t) => t.connectionId === lite.id && t.ref.path.join('.') === 'pedido'));

    // exporta: SVG autossuficiente e PNG de verdade
    const svgFile = join(dir, 'diagrama.svg');
    const pngFile = join(dir, 'diagrama.png');
    await again.export('svg', svgFile);
    await again.export('png', pngFile);
    const { readFileSync, statSync } = require('node:fs') as typeof import('node:fs');
    const svg = readFileSync(svgFile, 'utf8');
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.equal((svg.match(/class="tbl/g) ?? []).length, 9);
    assert.equal((svg.match(/class="rel"/g) ?? []).length, 5);
    assert.ok(svg.includes('detalhe') && svg.includes('linha_nota'));
    const png = readFileSync(pngFile);
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'não é um PNG');
    assert.ok(statSync(pngFile).size > 5_000, `PNG pequeno demais (${statSync(pngFile).size} bytes)`);
    copyOut(svgFile, 'erd-sqlite.svg');
    copyOut(pngFile, 'erd-sqlite.png');
    step('diagrama ER (SQLite): desenha, seleciona, busca, arrasta e lembra, modos, duplo clique abre a tabela, exporta SVG e PNG');
    again.dispose();

    // Reabrir a janela (ou fechar e abrir o VS Code) com o diagrama aberto: o VS Code recria a aba e entrega ao serializer o estado que a
    // página guardou. Aqui o painel é criado como o VS Code faria e vai direto ao ErdPanels.restore (o caminho real é o test:reload).
    {
      const recreate = () => vscode.window.createWebviewPanel('dbaser.erd', '…', vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
      const saved = { v: 1, connectionId: lite.id, label: 'erd-lite' };
      const restored = api.erd.restore(recreate(), saved);
      assert.ok(restored && api.erd.list().includes(restored), 'o diagrama restaurado entra na lista (o comando reaproveita a aba)');
      const rs = await restored.settled();
      assert.deepEqual([rs.tables.length, rs.relations], [9, 5], 'volta desenhado, lendo o schema de novo');
      assert.match(restored.panel.title, /^ER · /);
      await vscode.commands.executeCommand('dbaser.openDiagram', liteEl);
      assert.equal(api.erd.list().filter((p) => p.connectionId === lite.id).length, 1, 'abrir o diagrama de novo traz o restaurado');
      // a mesma aba duas vezes, estado de antes desta versão (nenhum) ou estragado: a aba fecha em vez de ficar vazia
      for (const bad of [saved, undefined, { v: 1, label: 'x' }, { v: 99, connectionId: lite.id, label: 'x' }]) {
        const raw = recreate();
        let closed = false;
        raw.onDidDispose(() => (closed = true));
        assert.equal(api.erd.restore(raw, bad), undefined, JSON.stringify(bad));
        assert.ok(closed, `fechou: ${JSON.stringify(bad)}`);
      }
      // a largura do painel lateral vale para os próximos diagramas, até a pessoa voltar ao padrão
      assert.equal((await restored.test({ op: 'select', name: 'pedido' })).side.width, 320);
      assert.equal((await restored.test({ op: 'side-width', width: 360 })).side.width, 360);
      restored.dispose();
      for (const width of [360, 320]) {
        const next = api.erd.open(lite.id, undefined);
        await next.settled();
        assert.equal((await next.test({ op: 'select', name: 'pedido' })).side.width, width);
        await next.test({ op: 'side-width' }); // sem largura: o padrão
        next.dispose();
      }
      // diagrama e aba de dados da MESMA conexão reabrem juntos e disputam a conexão: os dois carregam (antes a aba mostrava "ocupada")
      const erdBoth = api.erd.restore(recreate(), saved)!;
      const tabRaw = vscode.window.createWebviewPanel('dbaser.table', '…', vscode.ViewColumn.Beside, { enableScripts: true, retainContextWhenHidden: true });
      const tabBoth = api.tableTabs.restore(tabRaw, { v: 1, connectionId: lite.id, ref: { kind: 'table', path: ['pedido'] }, title: 'pedido', filter: '', sort: [] })!;
      const [eb, tb] = await Promise.all([erdBoth.settled(), tabBoth.settled()]);
      assert.deepEqual([eb.tables.length, eb.note ?? '', tb.mode, tb.columns], [9, '', 'table', ['id', 'cliente_id', 'total', 'criado']]);
      erdBoth.dispose();
      tabBoth.dispose();
      // conexão que foi removida depois: a aba volta com o aviso (e o botão Atualizar), não vazia
      const orphan = api.erd.restore(recreate(), { v: 1, connectionId: 'nao-existe', label: 'antiga' })!;
      const os = await orphan.settled();
      assert.match(os.note, /no longer exists/);
      orphan.dispose();
      step('diagrama ER: reabrir a janela devolve o diagrama desenhado; estado antigo/duplicado fecha a aba; conexão removida avisa');
    }

    // Reabrir a janela com o formulário aberto (WebviewPanelSerializer → ConnectionForms.restore): volta o mesmo formulário, com o que está
    // gravado (não o que tinha sido digitado); conexão que não existe mais, um formulário igual já aberto ou estado antigo: a aba fecha.
    {
      for (const p of api.forms.list()) p.panel.dispose();
      await waitFor('formulários fechados', () => api.forms.list().length === 0);
      const recreate = () => vscode.window.createWebviewPanel('dbaser.connection', '…', vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
      const editing = api.forms.restore(recreate(), { v: 1, editing: lite.id })!;
      const init = await waitFor('formulário de edição restaurado', () => editing.sent.find((m) => m.type === 'init'));
      assert.deepEqual([init.mode, init.name, editing.panel.title], ['edit', 'erd-sqlite', 'Edit: erd-sqlite']);
      assert.equal(JSON.stringify(init).includes('"password":"'), false, 'a senha continua sem ir à página');
      const fresh = api.forms.restore(recreate(), { v: 1 })!;
      const init2 = await waitFor('formulário novo restaurado', () => fresh.sent.find((m) => m.type === 'init'));
      assert.deepEqual([init2.mode, fresh.panel.title], ['new', 'New connection']);
      for (const bad of [{ v: 1, editing: 'nao-existe' }, { v: 1 }, { v: 1, editing: lite.id }, undefined, { v: 99 }]) {
        const raw = recreate();
        let closed = false;
        raw.onDidDispose(() => (closed = true));
        assert.equal(api.forms.restore(raw, bad), undefined, JSON.stringify(bad));
        assert.ok(closed, `fechou: ${JSON.stringify(bad)}`);
      }
      editing.panel.dispose();
      fresh.panel.dispose();
      await waitFor('formulários restaurados fechados', () => api.forms.list().length === 0);
      step('formulário de conexão: reabrir a janela devolve o formulário (novo ou editando, sem a senha); conexão removida/duplicado/estado antigo fecha');
    }

    // Schema maior (≈25 tabelas, cadeias e relações que pulam camadas): nada se sobrepõe e o desenho exporta
    {
      const big = await api.manager.add({ name: 'erd-grande', kind: 'sqlite', options: { path: join(dir, 'erd-grande.sqlite') } });
      created.push(big.id);
      const ddl = [
        'CREATE TABLE pais(id INTEGER PRIMARY KEY, nome TEXT, sigla TEXT)',
        'CREATE TABLE estado(id INTEGER PRIMARY KEY, pais_id INTEGER NOT NULL REFERENCES pais(id), nome TEXT, uf TEXT)',
        'CREATE TABLE cidade(id INTEGER PRIMARY KEY, estado_id INTEGER NOT NULL REFERENCES estado(id), nome TEXT)',
        'CREATE TABLE endereco(id INTEGER PRIMARY KEY, cidade_id INTEGER NOT NULL REFERENCES cidade(id), rua TEXT, numero TEXT, cep TEXT)',
        'CREATE TABLE cargo(id INTEGER PRIMARY KEY, nome TEXT, salario_base NUMERIC)',
        'CREATE TABLE departamento(id INTEGER PRIMARY KEY, nome TEXT, gerente_id INTEGER)',
        'CREATE TABLE funcionario(id INTEGER PRIMARY KEY, nome TEXT NOT NULL, cargo_id INTEGER NOT NULL REFERENCES cargo(id), departamento_id INTEGER REFERENCES departamento(id), chefe_id INTEGER REFERENCES funcionario(id), endereco_id INTEGER REFERENCES endereco(id))',
        'CREATE TABLE cliente(id INTEGER PRIMARY KEY, nome TEXT NOT NULL, email TEXT, endereco_id INTEGER REFERENCES endereco(id), vendedor_id INTEGER REFERENCES funcionario(id))',
        'CREATE TABLE fornecedor(id INTEGER PRIMARY KEY, razao_social TEXT, endereco_id INTEGER REFERENCES endereco(id))',
        'CREATE TABLE categoria(id INTEGER PRIMARY KEY, nome TEXT, pai_id INTEGER REFERENCES categoria(id))',
        'CREATE TABLE produto(id INTEGER PRIMARY KEY, nome TEXT NOT NULL, preco NUMERIC, categoria_id INTEGER NOT NULL REFERENCES categoria(id))',
        'CREATE TABLE produto_fornecedor(produto_id INTEGER NOT NULL REFERENCES produto(id), fornecedor_id INTEGER NOT NULL REFERENCES fornecedor(id), custo NUMERIC, PRIMARY KEY (produto_id, fornecedor_id))',
        'CREATE TABLE estoque(produto_id INTEGER PRIMARY KEY REFERENCES produto(id), quantidade INTEGER, local TEXT)',
        'CREATE TABLE forma_pagamento(id INTEGER PRIMARY KEY, nome TEXT)',
        'CREATE TABLE cupom(id INTEGER PRIMARY KEY, codigo TEXT, desconto NUMERIC)',
        'CREATE TABLE pedido(id INTEGER PRIMARY KEY, cliente_id INTEGER NOT NULL REFERENCES cliente(id), vendedor_id INTEGER REFERENCES funcionario(id), endereco_entrega_id INTEGER REFERENCES endereco(id), total NUMERIC, criado TEXT)',
        'CREATE TABLE item_pedido(pedido_id INTEGER NOT NULL REFERENCES pedido(id), linha INTEGER NOT NULL, produto_id INTEGER NOT NULL REFERENCES produto(id), quantidade INTEGER, preco NUMERIC, PRIMARY KEY (pedido_id, linha))',
        'CREATE TABLE pedido_cupom(pedido_id INTEGER NOT NULL REFERENCES pedido(id), cupom_id INTEGER NOT NULL REFERENCES cupom(id), PRIMARY KEY (pedido_id, cupom_id))',
        'CREATE TABLE pagamento(id INTEGER PRIMARY KEY, pedido_id INTEGER NOT NULL REFERENCES pedido(id), forma_id INTEGER NOT NULL REFERENCES forma_pagamento(id), valor NUMERIC, pago_em TEXT)',
        'CREATE TABLE transportadora(id INTEGER PRIMARY KEY, nome TEXT, endereco_id INTEGER REFERENCES endereco(id))',
        'CREATE TABLE entrega(id INTEGER PRIMARY KEY, pedido_id INTEGER NOT NULL REFERENCES pedido(id), transportadora_id INTEGER REFERENCES transportadora(id), endereco_id INTEGER REFERENCES endereco(id), status TEXT)',
        'CREATE TABLE nota_fiscal(id INTEGER PRIMARY KEY, pedido_id INTEGER NOT NULL REFERENCES pedido(id), numero TEXT, emitida_em TEXT)',
        'CREATE TABLE item_nota(nota_id INTEGER NOT NULL REFERENCES nota_fiscal(id), linha INTEGER NOT NULL, produto_id INTEGER REFERENCES produto(id), PRIMARY KEY (nota_id, linha))',
        'CREATE TABLE avaliacao(id INTEGER PRIMARY KEY, produto_id INTEGER NOT NULL REFERENCES produto(id), cliente_id INTEGER NOT NULL REFERENCES cliente(id), nota INTEGER, texto TEXT)',
        'CREATE TABLE log_evento(id INTEGER PRIMARY KEY, quando TEXT, mensagem TEXT)',
        'CREATE TABLE parametro(chave TEXT PRIMARY KEY, valor TEXT)',
      ];
      for (const sql of ddl) await api.runSql(big.id, sql);
      const expectRel = Number((await api.runSql(big.id, "SELECT count(*) FROM sqlite_master m, pragma_foreign_key_list(m.name) f WHERE m.type = 'table'"))?.rows[0]?.[0]);
      const bigEl = (await api.tree.getChildren()).find((e) => e.type === 'connection' && e.config.id === big.id)!;
      await vscode.commands.executeCommand('dbaser.openDiagram', bigEl);
      const bigPanel = api.erd.list().find((p) => p.connectionId === big.id)!;
      const bs = await bigPanel.settled();
      assert.deepEqual([bs.tables.length, bs.relations, bs.drawnEdges], [ddl.length, expectRel, expectRel]);
      for (const [i, a] of bs.tables.entries()) for (const b of bs.tables.slice(i + 1)) assert.ok(!overlap(a, b), `${a.name} sobrepõe ${b.name}`);
      // foco na vizinhança de uma tabela: níveis, sentido, sair do foco; Mermaid/DDL sem seleção valem para o que está na tela
      const bigNames = (s: any) => s.tables.map((t: any) => t.name).sort();
      let fs2 = await bigPanel.test({ op: 'focus', names: ['pedido'], depth: 1, dir: 'both' });
      assert.deepEqual(bigNames(fs2), ['cliente', 'endereco', 'entrega', 'funcionario', 'item_pedido', 'nota_fiscal', 'pagamento', 'pedido', 'pedido_cupom']);
      assert.deepEqual([fs2.focus.seeds, fs2.focus.depth, fs2.focus.shown, fs2.focus.total], [['pedido'], 1, 9, ddl.length]);
      assert.equal(fs2.unfocusVisible, true);
      assert.match(fs2.info, /focus: 1 table, 1 level/);
      fs2 = await bigPanel.test({ op: 'refocus', depth: 1, dir: 'out' });
      assert.deepEqual(bigNames(fs2), ['cliente', 'endereco', 'funcionario', 'pedido'], 'só o que o pedido referencia');
      fs2 = await bigPanel.test({ op: 'refocus', depth: 1, dir: 'in' });
      assert.deepEqual(bigNames(fs2), ['entrega', 'item_pedido', 'nota_fiscal', 'pagamento', 'pedido', 'pedido_cupom']);
      fs2 = await bigPanel.test({ op: 'refocus', depth: 2, dir: 'out' });
      assert.deepEqual(bigNames(fs2), ['cargo', 'cidade', 'cliente', 'departamento', 'endereco', 'funcionario', 'pedido'], 'ancestrais até 2 níveis');
      for (const [i, a] of fs2.tables.entries()) for (const b of fs2.tables.slice(i + 1)) assert.ok(!overlap(a, b), `${a.name} sobrepõe ${b.name} no foco`);
      // Mermaid sem seleção, em foco: só as tabelas visíveis
      await bigPanel.test({ op: 'select' });
      await bigPanel.test({ op: 'toolbar', id: 'mermaid' });
      const focused = await waitFor('Mermaid do foco', () => bigPanel.lastText?.what === 'mermaid' && bigPanel.lastText.keys.length === 7 && bigPanel.lastText);
      assert.ok(focused.text.includes('cidade {') && !focused.text.includes('pais {'), 'só o que está no foco');
      fs2 = await bigPanel.test({ op: 'unfocus' });
      assert.deepEqual([fs2.tables.length, fs2.focus, fs2.unfocusVisible], [ddl.length, null, false]);
      step('diagrama ER (foco): vizinhança por níveis e sentido, Mermaid do que está na tela, sair do foco');
      const bigPng = join(dir, 'erd-grande.png');
      await bigPanel.export('png', bigPng);
      assert.ok(require('node:fs').statSync(bigPng).size > 10_000);
      copyOut(bigPng, 'erd-grande.png');
      bigPanel.dispose();
      step(`diagrama ER (schema maior): ${ddl.length} tabelas e ${expectRel} relações, sem sobreposição, PNG exportado`);
    }

    if (await reachable(55432)) {
      const pgErd = await api.manager.add({ name: 'erd-pg', kind: 'postgres', options: { host: '127.0.0.1', port: '55432', user: 'postgres', database: 'dbaser', ssl: 'prefer' }, secrets: { password: 'dbaser' } });
      created.push(pgErd.id);
      for (const sql of [
        'DROP SCHEMA IF EXISTS dbaser_erdi CASCADE; DROP SCHEMA IF EXISTS dbaser_erdi2 CASCADE; CREATE SCHEMA dbaser_erdi; CREATE SCHEMA dbaser_erdi2',
        'CREATE TABLE dbaser_erdi2.regiao(codigo text PRIMARY KEY)',
        'CREATE TABLE dbaser_erdi.cliente(id serial PRIMARY KEY, regiao text REFERENCES dbaser_erdi2.regiao(codigo))',
        'CREATE TABLE dbaser_erdi.pedido(id serial PRIMARY KEY, cliente_id int NOT NULL REFERENCES dbaser_erdi.cliente(id))',
      ]) await api.runSql(pgErd.id, sql);
      const pgEl = (await api.tree.getChildren()).find((e) => e.type === 'connection' && e.config.id === pgErd.id)!;
      assert.match(api.tree.getTreeItem(pgEl).contextValue!, /^connection\.dump\.(on|off)$/, 'no PostgreSQL o diagrama é dos esquemas, não da conexão (sem .erd)');
      const schemaEl = await dig(api, pgEl, 'dbaser', 'Schemas', 'dbaser_erdi');
      assert.equal(api.tree.getTreeItem(schemaEl).contextValue, 'schema.erd');
      await vscode.commands.executeCommand('dbaser.openDiagram', schemaEl);
      const pgPanel = api.erd.list().find((p) => p.connectionId === pgErd.id)!;
      const ps = await pgPanel.settled();
      assert.deepEqual(ps.tables.map((t: any) => [t.name, t.external]).sort(), [['cliente', false], ['pedido', false], ['regiao', true]]);
      assert.equal(ps.relations, 2);
      // tabela externa: painel avisa que é de fora e não oferece "Abrir dados"; tabela do escopo traz os índices do PostgreSQL
      let pst = await pgPanel.test({ op: 'select', name: 'regiao' });
      assert.ok(pst.side.sub.includes('out of scope'), pst.side.sub);
      assert.deepEqual(pst.side.actions, ['Focus', 'Mermaid']);
      pst = await pgPanel.test({ op: 'select', name: 'cliente' });
      for (let i = 0; i < 60 && pst.side.indexNames.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 100));
        pst = await pgPanel.test({ op: 'state' });
      }
      assert.ok(pst.side.indexNames.includes('cliente_pkey'), JSON.stringify(pst.side));
      assert.ok(pst.side.indexes.some((t: string) => t.includes('PRIMARY') && t.includes('btree')));
      // DDL completo pelo botão do painel: lido do catálogo do PostgreSQL (serial, chave estrangeira em ALTER TABLE)
      await pgPanel.test({ op: 'side-click', text: 'DDL' });
      const pgDdl = await waitFor('DDL do PostgreSQL', () => pgPanel.lastText?.what === 'ddl' && pgPanel.lastText);
      assert.ok(pgDdl.text.includes('CREATE TABLE "dbaser_erdi"."cliente"') && pgDdl.text.includes('"id" serial NOT NULL'), pgDdl.text);
      assert.match(pgDdl.text, /ALTER TABLE "dbaser_erdi"\."cliente" ADD CONSTRAINT \S+ FOREIGN KEY \("regiao"\) REFERENCES "dbaser_erdi2"\."regiao" \("codigo"\)/);
      assert.match(pgDdl.text, /PRIMARY KEY \(id\)/);
      pgPanel.dispose();
      await api.runSql(pgErd.id, 'DROP SCHEMA dbaser_erdi CASCADE; DROP SCHEMA dbaser_erdi2 CASCADE');
      step('diagrama ER (PostgreSQL): aberto pelo nó do esquema, com a tabela externa de outro esquema');

      // vários esquemas: caixas por esquema, relação entre esquemas, e o agrupamento liga/desliga (a posição arrastada acompanha a caixa)
      for (const sql of [
        'DROP SCHEMA IF EXISTS dbaser_gv CASCADE; DROP SCHEMA IF EXISTS dbaser_ge CASCADE; DROP SCHEMA IF EXISTS dbaser_gr CASCADE; CREATE SCHEMA dbaser_gv; CREATE SCHEMA dbaser_ge; CREATE SCHEMA dbaser_gr',
        'CREATE TABLE dbaser_gr.cargo(id serial PRIMARY KEY, nome text)',
        'CREATE TABLE dbaser_gr.departamento(id serial PRIMARY KEY, nome text)',
        'CREATE TABLE dbaser_gr.funcionario(id serial PRIMARY KEY, nome text, cargo_id int REFERENCES dbaser_gr.cargo(id), departamento_id int REFERENCES dbaser_gr.departamento(id))',
        'CREATE TABLE dbaser_ge.categoria(id serial PRIMARY KEY, nome text)',
        'CREATE TABLE dbaser_ge.produto(id serial PRIMARY KEY, nome text, preco numeric(10,2), categoria_id int REFERENCES dbaser_ge.categoria(id))',
        'CREATE TABLE dbaser_ge.deposito(id serial PRIMARY KEY, produto_id int NOT NULL REFERENCES dbaser_ge.produto(id), quantidade int)',
        'CREATE TABLE dbaser_gv.cliente(id serial PRIMARY KEY, nome text, email text)',
        'CREATE TABLE dbaser_gv.pedido(id serial PRIMARY KEY, cliente_id int NOT NULL REFERENCES dbaser_gv.cliente(id), vendedor_id int REFERENCES dbaser_gr.funcionario(id), total numeric(10,2))',
        'CREATE TABLE dbaser_gv.item(pedido_id int NOT NULL REFERENCES dbaser_gv.pedido(id), linha int NOT NULL, produto_id int REFERENCES dbaser_ge.produto(id), qtd int, PRIMARY KEY (pedido_id, linha))',
      ]) await api.runSql(pgErd.id, sql);
      const multi = api.erd.open(pgErd.id, undefined);
      let gs = await multi.settled();
      const mine = (s: any) => s.groups.filter((g: any) => g.schema.startsWith('dbaser_g'));
      assert.deepEqual(mine(gs).map((g: any) => g.schema).sort(), ['dbaser_ge', 'dbaser_gr', 'dbaser_gv']);
      assert.equal(gs.grouped, true);
      assert.match(gs.groupButton, /Group: by schema/);
      const gv = gs.groups.find((g: any) => g.schema === 'dbaser_gv');
      assert.deepEqual(gv.tables.sort(), ['cliente', 'item', 'pedido']);
      // as caixas não se sobrepõem e as tabelas de cada esquema ficam dentro da própria caixa
      for (const [i, a] of gs.groups.entries()) for (const b of gs.groups.slice(i + 1)) assert.ok(!overlap(a.rect, b.rect), `${a.schema} sobrepõe ${b.schema}`);
      for (const g of gs.groups) for (const name of g.tables) {
        const t = gs.tables.find((x: any) => x.name === name && g.tables.includes(x.name));
        assert.ok(t.x >= g.rect.x && t.x + t.w <= g.rect.x + g.rect.w, `${name} fora da caixa de ${g.schema}`);
      }
      assert.ok(gs.relations >= 8, `relações: ${gs.relations}`); // 2 + 2 + 4 dentro e entre os três esquemas
      // arrastar uma tabela leva a caixa junto
      const before = gv.rect;
      gs = await multi.test({ op: 'drag', name: 'cliente', dx: 0, dy: 400 });
      assert.notDeepEqual(gs.groups.find((g: any) => g.schema === 'dbaser_gv').rect, before, 'a caixa deveria crescer/acompanhar a tabela arrastada');
      // desligar o agrupamento: sem caixas, nomes com esquema; ligar de novo volta ao agrupado
      gs = await multi.test({ op: 'group', on: false });
      assert.deepEqual([gs.groups.length, gs.grouped], [0, false]);
      assert.ok(gs.groupButton.includes('Group: no'));
      gs = await multi.test({ op: 'group', on: true });
      assert.ok(gs.groups.length >= 3);
      const groupPng = join(dir, 'erd-esquemas.png');
      await multi.export('png', groupPng);
      copyOut(groupPng, 'erd-esquemas.png');
      multi.dispose();
      await api.runSql(pgErd.id, 'DROP SCHEMA dbaser_gv CASCADE; DROP SCHEMA dbaser_ge CASCADE; DROP SCHEMA dbaser_gr CASCADE');
      step('diagrama ER (vários esquemas): uma caixa por esquema, relação entre esquemas, arrastar leva a caixa, liga/desliga');
    }
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  }

  // 10. Servidor MCP (liga, atende as conexões liberadas, pede aprovação para escrever, desliga)
  await mcpTests(api, dir);

  // 10. Remover conexão limpa tudo (e encerra o processo filho do SQLite e as conexões de rede)
  for (const id of created) await api.manager.remove(id);

  // 10. Remover conexão limpa tudo (e encerra o processo filho do SQLite)
  await api.manager.remove(mem.id);
  await api.manager.remove(files.id);
  await api.manager.remove(sq.id);
  assert.equal(api.manager.list().length, 0);
  step('remoção de conexões');
}
