// Servidor MCP dentro do VS Code real: liga pela configuração, atende só as conexões liberadas, leitura roda direto, escrita passa
// pelo diálogo modal (simulado aqui: recusar e aprovar), o que o agente executa entra no histórico marcado, a vista da barra lateral (caixas,
// modo automático) e desligar fecha a porta.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import type { DbaserApi } from '../../src/extension/extension';

const step = (msg: string) => console.log(`  ✔ ${msg}`);
const PORT = 47399;

async function waitFor<T>(what: string, probe: () => T | undefined | false, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = probe();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timeout esperando: ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

export async function mcpTests(api: DbaserApi, dir: string): Promise<void> {
  const shop = await api.manager.add({ name: 'mcp-loja', kind: 'sqlite', options: { path: join(dir, 'mcp-loja.db') } });
  const other = await api.manager.add({ name: 'mcp-fora', kind: 'sqlite', options: { path: join(dir, 'mcp-fora.db') } });
  await api.runSql(shop.id, 'create table itens (id integer primary key, nome text)');
  await api.runSql(shop.id, "insert into itens (nome) values ('a'), ('b')");

  const config = vscode.workspace.getConfiguration('dbaser.mcp');
  const win = vscode.window as unknown as Record<string, unknown>;
  const originalWarning = win.showWarningMessage;
  let answer: string | undefined;
  const dialogs: string[] = [];
  // o diálogo de aprovação é modal: simulado, guardando o que ele mostraria
  win.showWarningMessage = async (message: string, options: { modal?: boolean; detail?: string }) => {
    dialogs.push(`${message}\n${options?.detail ?? ''}`);
    return answer;
  };
  try {
    await api.mcp.share([shop.id]);
    await config.update('port', PORT, vscode.ConfigurationTarget.Global);
    await config.update('enabled', true, vscode.ConfigurationTarget.Global);
    const url = await waitFor('o servidor MCP subir', () => api.mcp.status.kind === 'on' && api.mcp.status.url);
    assert.equal(url, `http://127.0.0.1:${PORT}/mcp`);
    const token = await api.mcp.currentToken();

    let id = 0;
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
      return { text: body.result.content[0]!.text, isError: body.result.isError === true };
    };
    step('MCP: liga pela configuração, na porta escolhida');

    const list = JSON.parse((await call('list_connections', {})).text) as { connections: Array<{ name: string }> };
    assert.deepEqual(list.connections.map((c) => c.name), ['mcp-loja']);
    const denied = await call('run_query', { connection: other.id, query: 'select 1' });
    assert.ok(denied.isError && /not shared/.test(denied.text), denied.text);
    step('MCP: só as conexões liberadas');

    const read = await call('run_query', { connection: 'mcp-loja', query: 'select nome from itens order by id' });
    assert.equal(read.isError, false, read.text);
    assert.deepEqual((JSON.parse(read.text) as { results: Array<{ rows: unknown[][] }> }).results[0]!.rows, [['a'], ['b']]);
    assert.deepEqual(dialogs, []);
    const entry = api.history.list()[0]!;
    assert.deepEqual([entry.via, entry.connectionName, entry.text], ['mcp', 'mcp-loja', 'select nome from itens order by id']);
    step('MCP: leitura roda sem perguntar e vai para o histórico marcada');

    answer = undefined; // a pessoa fecha o diálogo
    const refused = await call('run_query', { connection: 'mcp-loja', query: "insert into itens (nome) values ('c')" });
    assert.ok(refused.isError && /did not approve/.test(refused.text), refused.text);
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0]!, /mcp-loja[\s\S]*insert into itens/);
    answer = 'Run';
    const approved = await call('run_query', { connection: 'mcp-loja', query: "insert into itens (nome) values ('c')" });
    assert.equal(approved.isError, false, approved.text);
    const count = await api.runSql(shop.id, 'select count(*) from itens');
    assert.deepEqual(count?.rows, [[3]]);
    step('MCP: escrita espera o diálogo; recusada não roda, aprovada roda');

    // export_query: dentro da pasta aberta grava direto; fora dela passa pelo diálogo (simulado)
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    assert.ok(folder, 'o VS Code de teste abre com uma pasta');
    dialogs.length = 0;
    const exported = await call('export_query', { connection: 'mcp-loja', query: 'select nome from itens order by id', path: 'mcp/itens.csv' });
    assert.equal(exported.isError, false, exported.text);
    assert.equal(readFileSync(join(folder, 'mcp', 'itens.csv'), 'utf8'), 'nome\r\na\r\nb\r\nc\r\n');
    assert.deepEqual(dialogs, []);
    const outsidePath = join(tmpdir(), `dbaser-mcp-fora-${Date.now()}.json`);
    answer = undefined;
    const refusedOutside = await call('export_query', { connection: 'mcp-loja', query: 'select nome from itens', path: outsidePath });
    assert.ok(refusedOutside.isError && /outside the workspace/.test(refusedOutside.text), refusedOutside.text);
    assert.match(dialogs[0] ?? '', /outside the workspace/);
    assert.equal(existsSync(outsidePath), false);
    answer = 'Save';
    const saved = await call('export_query', { connection: 'mcp-loja', query: 'select nome from itens', path: outsidePath });
    assert.equal(saved.isError, false, saved.text);
    assert.equal((JSON.parse(readFileSync(outsidePath, 'utf8')) as unknown[]).length, 3);
    rmSync(outsidePath, { force: true });
    rmSync(join(folder, 'mcp'), { recursive: true, force: true });
    step('MCP: export_query grava na pasta aberta; fora dela, só com a aprovação');

    // Codex: o comando grava no config.toml da pasta dele (aqui, uma de teste) só o trecho do DBaser; o que não dá para gravar vai para a área de transferência
    const codex = join(dir, 'codex');
    const toml = join(codex, 'config.toml');
    const originalInfo = win.showInformationMessage;
    const codexBefore = process.env.CODEX_HOME;
    const notices: string[] = [];
    const clipboard = await vscode.env.clipboard.readText(); // é a do computador: volta ao que era
    win.showInformationMessage = async (message: string) => void notices.push(message);
    process.env.CODEX_HOME = codex;
    try {
      const own = `[mcp_servers.dbaser]\nurl = "${url}"\ntool_timeout_sec = 600\n\n[mcp_servers.dbaser.http_headers]\nAuthorization = "Bearer ${token}"\n`;
      dialogs.length = 0;
      answer = 'Copy the configuration';
      await vscode.commands.executeCommand('dbaser.mcp.setupCodex');
      assert.match(dialogs[0] ?? '', /Codex was not found/);
      assert.equal(await vscode.env.clipboard.readText(), own);
      assert.equal(existsSync(codex), false);
      mkdirSync(codex);
      writeFileSync(toml, '# meu\nmodel = "x"\n');
      await vscode.commands.executeCommand('dbaser.mcp.setupCodex');
      assert.equal(readFileSync(toml, 'utf8'), `# meu\nmodel = "x"\n\n${own}`);
      assert.match(notices[0] ?? '', /Codex is set up/);
      writeFileSync(toml, 'model = "x\n');
      answer = undefined;
      await vscode.commands.executeCommand('dbaser.mcp.setupCodex');
      assert.match(dialogs[1] ?? '', /error at line 1.*Nothing was changed/);
      assert.equal(readFileSync(toml, 'utf8'), 'model = "x\n');
      assert.ok(![...dialogs, ...notices].some((m) => m.includes(token)), 'o token não aparece nos avisos');
    } finally {
      win.showInformationMessage = originalInfo;
      await vscode.env.clipboard.writeText(clipboard);
      if (codexBefore === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = codexBefore;
    }
    step('MCP: conectar o Codex muda só o trecho do DBaser no config.toml dele');

    // a vista MCP: o que ela mostra, liberar pelas caixas, o modo automático (o diálogo é o simulado) e a lista de escolha
    const view = api.mcp.view;
    type Item = Parameters<typeof view.getTreeItem>[0];
    const group = (name: string) => view.getChildren(view.getChildren().find((g) => g.type === 'group' && g.group === name));
    const row = (name: string): Item => {
      const found = group('connections').find((i) => i.type === 'connection' && i.config.name === name);
      assert.ok(found, name);
      return found;
    };
    const shown = (name: string) => {
      const item = view.getTreeItem(row(name));
      return [(item.checkboxState as { state: vscode.TreeItemCheckboxState }).state === vscode.TreeItemCheckboxState.Checked, item.contextValue, item.description];
    };
    const { Checked, Unchecked } = vscode.TreeItemCheckboxState;
    const names = async () => (JSON.parse((await call('list_connections', {})).text) as { connections: Array<{ name: string; approval: string }> }).connections.map((c) => [c.name, c.approval]);
    const create = (connection: string) => call('run_query', { connection, query: 'create table if not exists auto_t (a int)' });
    const originalPick = win.showQuickPick;
    const pasta = await api.manager.addFolder('mcp-pasta');
    try {
      assert.deepEqual(view.getChildren().map((g) => view.getTreeItem(g).contextValue), ['mcp.server', 'mcp.agents', 'mcp.connections']);
      assert.equal(view.getTreeItem(view.getChildren()[0]!).description, 'on');
      // toda linha que se clica chama um comando que existe
      const known = new Set(await vscode.commands.getCommands(true));
      const clicks = [...group('server'), ...group('agents')].flatMap((i) => view.getTreeItem(i).command?.command ?? []);
      assert.deepEqual(clicks, ['dbaser.mcp.copyAddress', 'dbaser.mcp.rotateToken', 'dbaser.mcp.showLog', 'dbaser.mcp.setupClaudeCode', 'dbaser.mcp.setupCodex']);
      assert.ok(clicks.every((c) => known.has(c)));
      step('MCP: a vista mostra o servidor, os agentes e as conexões');

      assert.deepEqual([shown('mcp-loja'), shown('mcp-fora')], [[true, 'mcp.connection.ask', 'asks first'], [false, 'mcp.connection.off', '']]);
      // três mudanças seguidas, sem esperar: nenhuma desfaz a outra, nem na tela nem no que fica gravado
      const quick = [view.check([[row('mcp-fora'), Checked]]), view.check([[row('mcp-loja'), Unchecked]]), view.check([[row('mcp-loja'), Checked]])];
      assert.deepEqual([shown('mcp-loja')[0], shown('mcp-fora')[0]], [true, true], 'a caixa muda na hora');
      await Promise.all(quick);
      assert.deepEqual(Object.fromEntries(await names()), { 'mcp-loja': 'ask', 'mcp-fora': 'ask' });
      step('MCP: marcar as caixas libera a conexão, perguntando antes de escrever');

      // mover para uma pasta não muda o acesso de ninguém; a linha diz a pasta
      await view.check([[row('mcp-loja'), Unchecked]]);
      await api.manager.moveConnection(other.id, { folder: pasta.id });
      await api.manager.moveConnection(shop.id, { folder: pasta.id });
      assert.deepEqual([shown('mcp-loja'), shown('mcp-fora')], [[false, 'mcp.connection.off', 'mcp-pasta'], [true, 'mcp.connection.ask', 'asks first · mcp-pasta']]);
      assert.deepEqual(await names(), [['mcp-fora', 'ask']]);
      await view.check([[row('mcp-loja'), Checked]]);

      dialogs.length = 0;
      answer = undefined; // desiste: nada muda
      await vscode.commands.executeCommand('dbaser.mcp.autoOn', row('mcp-fora'));
      assert.match(dialogs[0] ?? '', /Turn on auto mode on "mcp-pasta \/ mcp-fora"\?/);
      assert.equal(shown('mcp-fora')[1], 'mcp.connection.ask');
      answer = 'Turn on auto mode';
      await vscode.commands.executeCommand('dbaser.mcp.autoOn', row('mcp-fora'));
      assert.deepEqual(shown('mcp-fora'), [true, 'mcp.connection.auto', 'auto mode · mcp-pasta']);
      dialogs.length = 0;
      answer = undefined;
      const auto = await create('mcp-fora');
      assert.equal(auto.isError, false, auto.text);
      assert.deepEqual(dialogs, []);
      assert.ok((await create('mcp-loja')).isError, 'na outra conexão continua perguntando');
      assert.equal(dialogs.length, 1);
      step('MCP: o modo automático confirma ao ligar e só vale naquela conexão');

      // a lista de escolha vem com as liberadas marcadas; confirmar sem mexer não tira o modo automático
      let offered: Array<{ label: string; picked?: boolean }> = [];
      win.showQuickPick = async (items: typeof offered) => (offered = items).filter((i) => i.picked);
      await vscode.commands.executeCommand('dbaser.mcp.chooseConnections');
      assert.deepEqual(offered.filter((i) => i.picked).map((i) => i.label).sort(), ['mcp-fora', 'mcp-loja']);
      assert.deepEqual(Object.fromEntries(await names()), { 'mcp-loja': 'ask', 'mcp-fora': 'auto' });
      await vscode.commands.executeCommand('dbaser.mcp.autoOff', row('mcp-fora'));
      assert.equal(shown('mcp-fora')[1], 'mcp.connection.ask');
      // desmarcar e marcar de novo volta a perguntar: o automático não fica escondido
      await api.mcp.share([]);
      assert.deepEqual(await names(), []);
      step('MCP: a lista de escolha mantém o modo de cada conexão');
    } finally {
      win.showQuickPick = originalPick;
      await api.manager.moveConnection(shop.id, {});
      await api.manager.moveConnection(other.id, {});
      await api.manager.removeFolder(pasta.id);
    }

    await config.update('enabled', false, vscode.ConfigurationTarget.Global);
    await waitFor('o servidor MCP desligar', () => api.mcp.status.kind === 'off');
    await assert.rejects(fetch(url, { method: 'POST', body: '{}' }));
    assert.deepEqual(api.mcp.view.getChildren(), []); // vazia: o VS Code mostra a explicação com o botão de ligar
    step('MCP: desligar fecha a porta');
  } finally {
    win.showWarningMessage = originalWarning;
    await config.update('enabled', undefined, vscode.ConfigurationTarget.Global);
    await config.update('port', undefined, vscode.ConfigurationTarget.Global);
    await api.mcp.share([]);
    await api.manager.remove(shop.id);
    await api.manager.remove(other.id);
  }
}
