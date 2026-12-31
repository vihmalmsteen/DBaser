// As conexões no settings.json do usuário e os botões da linha da conexão, DENTRO do VS Code (npm run test:connections): o que é gravado
// (sem senhas), mudanças feitas por fora, valor de workspace ignorado, settings.json que não dá para gravar, conexões de uma versão anterior
// levadas para lá, senha que ficou noutra máquina, atualizar uma conexão só e dump pela linha da conexão. Exceção lançada = teste falhou.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import pkg from '../../package.json';
import { ConnectionManager } from '../../src/core/connections';
import type { ConnectionConfig } from '../../src/core/types';
import { builtinFactories } from '../../src/drivers';
import { moveToSettings } from '../../src/extension/connectionSync';
import type { DbaserApi } from '../../src/extension/extension';
import { VsCodeConnectionStore } from '../../src/extension/store';
import type { TreeElement } from '../../src/extension/tree';
import { reachable } from '../helpers';

const step = (msg: string) => console.log(`  ✔ ${msg}`);

async function waitFor(what: string, probe: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!probe()) {
    if (Date.now() > end) throw new Error(`Timeout esperando: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const inSettings = (key = 'connections') => (vscode.workspace.getConfiguration('dbaser').inspect<any[]>(key)?.globalValue ?? []) as any[];
const write = (value: unknown, target = vscode.ConfigurationTarget.Global) => vscode.workspace.getConfiguration('dbaser').update('connections', value, target);

/** O globalState e o cofre de uma extensão, de mentira: para o armazenamento encontrar as conexões de uma versão anterior. */
function oldContext(state: Record<string, unknown>, secrets: Record<string, string>) {
  return {
    state,
    context: {
      globalState: { get: (k: string) => state[k], update: async (k: string, v: unknown) => void (state[k] = v) },
      secrets: { get: async (k: string) => secrets[k], store: async (k: string, v: string) => void (secrets[k] = v), delete: async (k: string) => void delete secrets[k] },
    } as unknown as vscode.ExtensionContext,
  };
}

export async function run(): Promise<void> {
  const api = (await vscode.extensions.getExtension(`${pkg.publisher}.${pkg.name}`)!.activate()) as DbaserApi;
  const { manager, tree } = api;
  const dir = mkdtempSync(join(tmpdir(), 'dbaser-connections-'));
  const names = () => manager.list().map((c) => c.name);
  const label = (e: TreeElement) => (e.type === 'node' ? e.node.label : e.type === 'connection' ? e.config.name : e.type);
  const child = async (parent: TreeElement, name: string) => {
    const kids = await tree.getChildren(parent);
    const hit = kids.find((k) => label(k) === name);
    assert.ok(hit, `"${name}" não está em: ${kids.map(label).join(', ')}`);
    return hit;
  };

  const win = vscode.window as unknown as Record<string, unknown>;
  const saved = { input: win.showInputBox, pick: win.showQuickPick, warn: win.showWarningMessage, error: win.showErrorMessage, info: win.showInformationMessage };
  const errors: string[] = [];
  win.showErrorMessage = async (m: string) => void errors.push(m);
  try {
    // ---- o que fica no settings.json ----
    const pg = await manager.add({ name: 'pg', kind: 'postgres', options: { host: '127.0.0.1', port: '1', user: 'u', ssl: 'disable' }, secrets: { password: 's3gredo' } });
    const folder = await manager.addFolder('Produção');
    await manager.moveConnection(pg.id, { folder: folder.id });
    assert.deepEqual(inSettings(), [{ id: pg.id, name: 'pg', kind: 'postgres', options: pg.options, folder: folder.id, secretStorage: ['password'] }]);
    assert.deepEqual(inSettings('connectionFolders'), [{ id: folder.id, name: 'Produção' }]);
    await vscode.commands.executeCommand('workbench.action.openSettingsJson');
    const file = vscode.window.activeTextEditor!;
    assert.match(file.document.fileName, /settings\.json$/);
    assert.ok(file.document.getText().includes(pg.id), 'está no arquivo do usuário');
    assert.equal(file.document.getText().includes('s3gredo'), false, 'a senha não vai para o arquivo');
    assert.deepEqual(await manager.secretsFor(pg.id), { password: 's3gredo' });
    step('settings.json do usuário: conexão e pasta gravadas, a senha só anotada (secretStorage)');

    // ---- settings.json com alterações não salvas: não grava, e nada muda ----
    await file.edit((e) => e.insert(new vscode.Position(0, 0), '// rascunho\n'));
    assert.equal(file.document.isDirty, true);
    const attempt = await manager.add({ name: 'não coube', kind: 'duckdb', options: { path: ':memory:' } }).then(() => undefined, (e: Error) => e);
    if (attempt) {
      assert.deepEqual(names(), ['pg'], attempt.message);
      step(`settings.json não salvo: recusa e nada muda ("${attempt.message.slice(0, 60)}…")`);
    } else {
      assert.deepEqual(inSettings().map((c) => c.name), names());
      await manager.remove(manager.list().find((c) => c.name === 'não coube')!.id);
      step('settings.json não salvo: o VS Code gravou assim mesmo, e a lista bate com o arquivo');
    }
    await vscode.window.showTextDocument(file.document);
    await vscode.commands.executeCommand('workbench.action.files.revert');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');

    // ---- mudanças feitas por fora: outra janela, à mão, Settings Sync ----
    const noise = { nome: 'entrada que não dá para entender' };
    await write([{ ...inSettings()[0], name: 'pg renomeada' }, { name: 'à mão', kind: 'duckdb', options: { path: ':memory:' } }, noise]);
    await waitFor('a árvore ver as mudanças', () => names().join() === 'pg renomeada,à mão');
    assert.deepEqual((await tree.getChildren()).map(label), ['folder', 'à mão']);
    const byHand = manager.list()[1]!;
    await manager.update(byHand.id, { name: 'à mão 2' });
    assert.deepEqual(inSettings().map((c) => c.name ?? c.nome), ['pg renomeada', 'à mão 2', noise.nome], 'gravar não apaga o que a pessoa escreveu');
    assert.equal(inSettings()[1].id, byHand.id);
    step('mudanças por fora aparecem na árvore; conexão escrita à mão funciona; entrada desconhecida é preservada');

    // ---- um repositório não traz conexões ----
    await write([{ name: 'do repositório', kind: 'sqlite', options: { path: 'x' } }], vscode.ConfigurationTarget.Workspace);
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(names(), ['pg renomeada', 'à mão 2']);
    await write(undefined, vscode.ConfigurationTarget.Workspace);
    step('o valor do workspace é ignorado');

    // ---- conexões guardadas por uma versão anterior ----
    const old: ConnectionConfig = { id: 'antiga', name: 'antiga', kind: 'mysql', options: { host: 'h' } };
    const { context, state } = oldContext({ 'dbaser.connections': [old], 'dbaser.connectionFolders': [{ id: 'fa', name: 'Antiga' }] }, { 'dbaser.secrets.antiga': '{"password":"velha"}' });
    const store = new VsCodeConnectionStore(context);
    const second = new ConnectionManager(store, builtinFactories);
    assert.ok(second.get('antiga'), 'já aparece antes de ser levada');
    const notices: string[] = [];
    win.showInformationMessage = async (m: string) => void notices.push(m);
    // extensão atualizada com a janela aberta: o VS Code ainda não registrou as configurações novas (aqui, de mentira)
    const ready = store.settingsReady.bind(store);
    assert.equal(ready(), true);
    assert.equal(vscode.workspace.getConfiguration('dbaser').inspect('naoExiste')?.defaultValue, undefined, 'é assim que se reconhece uma que ele não conhece');
    const beforeMove = inSettings();
    const warnings: string[][] = [];
    win.showWarningMessage = async (...a: string[]) => void warnings.push(a);
    store.settingsReady = () => false;
    await moveToSettings(store, second);
    assert.match(warnings[0]![0]!, /Reload the window to finish updating DBaser/);
    assert.equal(warnings[0]![1], 'Reload Window');
    await assert.rejects(second.add({ name: 'cedo demais', kind: 'sqlite', options: { path: 'x' } }), /Developer: Reload Window/);
    assert.deepEqual([second.list().some((c) => c.name === 'cedo demais'), !!second.get('antiga')], [false, true], 'as antigas continuam valendo');
    assert.deepEqual(inSettings(), beforeMove);
    assert.equal(notices.length, 0);
    store.settingsReady = ready;
    win.showWarningMessage = saved.warn;
    step('extensão atualizada com a janela aberta: pede para recarregar, não grava nada e as conexões continuam lá');
    await moveToSettings(store, second);
    assert.match(notices.join(), /now in your user settings/);
    assert.deepEqual(inSettings().find((c) => c.id === 'antiga'), { ...old, secretStorage: ['password'] });
    assert.deepEqual(inSettings('connectionFolders').map((f) => f.name), ['Produção', 'Antiga']);
    assert.equal(inSettings().length, 4, 'as que já estavam lá continuam');
    assert.deepEqual(state['dbaser.connections'], [old], 'a cópia antiga fica');
    await moveToSettings(store, second);
    assert.equal(notices.length, 1, 'uma vez só');
    await waitFor('a outra janela ver a conexão levada', () => names().includes('antiga'));
    await manager.remove('antiga');
    await waitFor('a remoção valer para as duas', () => !second.get('antiga'));
    assert.equal(new VsCodeConnectionStore(context).load().some((c) => c.id === 'antiga'), false, 'removida não volta da cópia antiga');
    await second.disposeAll();
    step('conexões e pastas de uma versão anterior vão para o settings.json uma vez, com aviso, e a removida não volta');

    // ---- a senha ficou noutra máquina ----
    await write([...inSettings(), { id: 'veio', name: 'veio do sync', kind: 'postgres', options: pg.options, secretStorage: ['password'] }]);
    await waitFor('a conexão chegar', () => !!manager.get('veio'));
    const boxes: vscode.InputBoxOptions[] = [];
    win.showInputBox = async (o: vscode.InputBoxOptions) => (boxes.push(o), undefined);
    await vscode.commands.executeCommand('dbaser.connect', tree.connectionElement('veio'));
    assert.deepEqual(boxes.map((o) => [o.title, o.password]), [['veio do sync · Password', true]]);
    assert.match(errors.at(-1) ?? '', /saved on another computer/);
    win.showInputBox = async (o: vscode.InputBoxOptions) => (boxes.push(o), 'digitada');
    await vscode.commands.executeCommand('dbaser.connect', tree.connectionElement('veio'));
    assert.equal(boxes.length, 2);
    assert.match(errors.at(-1) ?? '', /Could not connect to "veio do sync"/);
    assert.deepEqual(await manager.secretsFor('veio'), {}, 'não conectou: a senha digitada não fica guardada');
    step('senha que ficou noutra máquina: pede ao conectar (campo de senha); desistir ou falhar não guarda nada');

    // ---- atualizar uma conexão só, sem fechar a sessão ----
    const duck = manager.list().find((c) => c.name === 'à mão 2')!;
    const lite = await manager.add({ name: 'lite', kind: 'sqlite', options: { path: join(dir, 'a.sqlite') } });
    const run = (sql: string) => api.runSql(duck.id, sql);
    await run('CREATE TABLE t1(a int); CREATE TEMP TABLE rascunho AS SELECT 7 AS n');
    await run('CREATE VIEW v1 AS SELECT a FROM t1');
    await api.runSql(lite.id, 'CREATE TABLE x(a)');
    const duckEl = tree.connectionElement(duck.id)!;
    const liteEl = tree.connectionElement(lite.id)!;
    const main = await child(duckEl, 'main');
    const tables = (await tree.getChildren(main))[0]!;
    assert.deepEqual((await tree.getChildren(tables)).map(label), ['t1']);
    const liteBefore = await tree.getChildren(liteEl);
    await run('CREATE TABLE t2(a int)');
    assert.deepEqual((await tree.getChildren(tables)).map(label), ['t1'], 'a árvore guarda o que leu');
    const id = tree.getTreeItem(duckEl).id;
    const redrawn: unknown[] = [];
    const sub = tree.onDidChangeTreeData((e) => redrawn.push(e));
    await vscode.commands.executeCommand('dbaser.refreshConnection', duckEl);
    sub.dispose();
    assert.deepEqual(redrawn, [duckEl], 'só a linha dela é refeita');
    assert.deepEqual((await tree.getChildren(tables)).map(label), ['t1', 't2'], 'relê também o que está dentro');
    assert.equal(tree.getTreeItem(duckEl).id, id, 'continua aberta');
    assert.equal(manager.status(duck.id), 'connected');
    assert.deepEqual((await run('SELECT n FROM rascunho'))?.rows, [[7]], 'a sessão é a mesma: a tabela temporária continua');
    assert.equal(await tree.getChildren(liteEl), liteBefore, 'as outras conexões não são relidas');
    step('atualizar uma conexão: relê só ela, em todos os níveis, sem fechar a sessão nem a árvore');

    // a de arquivos reconecta (é ao abrir que ela lê os arquivos), e as colunas de uma tabela já aberta também são relidas
    const csv = join(dir, 'dados.csv');
    writeFileSync(csv, 'a\n1\n');
    const files = await manager.add({ name: 'arquivos', kind: 'files', options: { files: [csv] } });
    const filesEl = tree.connectionElement(files.id)!;
    const columns = async () => (await tree.getChildren(await child(filesEl, 'dados'))).map(label);
    assert.deepEqual(await columns(), ['a']);
    writeFileSync(csv, 'a,b\n1,2\n');
    await vscode.commands.executeCommand('dbaser.refreshConnection', filesEl);
    assert.deepEqual(await columns(), ['a', 'b']);
    step('atualizar uma conexão de arquivos: o arquivo mudado aparece, com as colunas novas');

    // ---- botões: o contextValue de cada linha é o que os `when` do package.json esperam ----
    const context2 = (e: TreeElement) => tree.getTreeItem(e).contextValue;
    assert.deepEqual([context2(duckEl), context2(liteEl), context2(tree.connectionElement(pg.id)!)], ['connection.dump.erd.on', 'connection.dump.erd.on', 'connection.dump.off']);
    const views = (await tree.getChildren(main)).find((e) => e.type === 'node' && e.node.ref.meta?.group === 'views')!;
    const view = await child(views, 'v1');
    assert.equal(context2(view), 'view.data');
    await vscode.commands.executeCommand('dbaser.showDefinition', view);
    assert.match(vscode.window.activeTextEditor!.document.getText(), /CREATE VIEW.*v1/is);
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    step('botões: contexto da conexão (dump/diagrama) e da view; ver definição da view');

    // ---- dump pela linha da conexão ----
    const picks: { title?: string; placeHolder?: string; labels: string[] }[] = [];
    win.showQuickPick = async (items: vscode.QuickPickItem[], o: vscode.QuickPickOptions) => {
      picks.push({ title: o.title, placeHolder: o.placeHolder, labels: items.map((i) => i.label) });
      return o.placeHolder === 'Which database?' ? items[1] : undefined;
    };
    await vscode.commands.executeCommand('dbaser.dump', liteEl);
    assert.deepEqual(picks.map((p) => [p.title, p.placeHolder]), [['Dump of lite', 'What to include in the dump?']], 'SQLite: a conexão é o banco, direto');
    // num servidor, pergunta qual banco (a lista é a da árvore; aqui sem servidor, então ela é de mentira)
    picks.length = 0;
    errors.length = 0;
    const real = tree.getChildren.bind(tree);
    const db = (name: string): TreeElement => ({ type: 'node', connectionId: pg.id, node: { ref: { kind: 'database', path: [name] }, label: name, hasChildren: true, scope: name } });
    try {
      tree.getChildren = async () => [db('loja'), db('rh')];
      await vscode.commands.executeCommand('dbaser.dump', tree.connectionElement(pg.id));
    } finally {
      tree.getChildren = real;
    }
    assert.deepEqual(picks[0], { title: 'Dump of pg renomeada', placeHolder: 'Which database?', labels: ['$(database) loja', '$(database) rh'] });
    assert.match(errors.join(), /Could not read the tables/, 'segue para o banco escolhido (que aqui não existe)');
    // servidor fora do ar: diz por que
    errors.length = 0;
    await vscode.commands.executeCommand('dbaser.dump', tree.connectionElement(pg.id));
    assert.match(errors.join(), /Could not connect to "pg renomeada"/);
    step('dump pela conexão: direto no banco do arquivo; num servidor, escolhe o banco; fora do ar, diz por que');

    // ---- com servidores de verdade (npm run test:db os sobe; sem eles, esta parte é pulada) ----
    const servers = [
      { kind: 'postgres', port: 55432, user: 'postgres', password: 'dbaser', extra: { database: 'dbaser' }, asks: false },
      { kind: 'postgres', port: 55432, user: 'postgres', password: 'dbaser', extra: { database: 'dbaser', allDatabases: 'true' }, asks: true },
      { kind: 'mysql', port: 53306, user: 'root', password: 'dbaser', extra: { database: 'dbaser' }, asks: true },
      { kind: 'mssql', port: 51433, user: 'sa', password: 'Dbaser#2026pw', extra: {}, asks: true },
    ];
    for (const [i, s] of servers.entries()) {
      const name = `${s.kind}${'allDatabases' in s.extra ? ' (todos os bancos)' : ''}`;
      if (!(await reachable(s.port))) {
        console.log(`  ↷ ${name}: servidor fora do ar, pulado`);
        continue;
      }
      // veio do sync, sem a senha: digitada certa, conecta e fica no cofre daqui
      const sid = `srv${i}`;
      await write([...inSettings(), { id: sid, name, kind: s.kind, options: { host: '127.0.0.1', port: s.port, user: s.user, ssl: 'prefer', ...s.extra }, secretStorage: ['password'] }]);
      await waitFor('a conexão chegar', () => !!manager.get(sid));
      boxes.length = 0;
      win.showInputBox = async (o: vscode.InputBoxOptions) => (boxes.push(o), s.password);
      picks.length = 0;
      errors.length = 0;
      const target = s.kind === 'mysql' ? 'dbaser' : s.kind === 'mssql' ? 'master' : 'dbaser';
      win.showQuickPick = async (items: vscode.QuickPickItem[], o: vscode.QuickPickOptions) => {
        picks.push({ title: o.title, placeHolder: o.placeHolder, labels: items.map((x) => x.label) });
        return o.placeHolder === 'Which database?' ? items.find((x) => x.label === `$(database) ${target}`) : undefined;
      };
      // uma tabela, para o dump ter o que mostrar
      await api.runSql(sid, s.kind === 'mssql' ? "IF OBJECT_ID('dbo.dbaser_conn') IS NULL CREATE TABLE dbo.dbaser_conn(id int PRIMARY KEY)" : 'CREATE TABLE IF NOT EXISTS dbaser_conn(id int PRIMARY KEY)');
      try {
        await waitFor('a senha ir para o cofre', () => manager.status(sid) === 'connected');
        await vscode.commands.executeCommand('dbaser.dump', tree.connectionElement(sid));
        assert.equal(boxes.length, 1, 'pediu a senha uma vez só');
        assert.deepEqual(await manager.secretsFor(sid), { password: s.password });
        assert.deepEqual(errors, []);
        assert.equal(picks[0]?.placeHolder === 'Which database?', s.asks, JSON.stringify(picks));
        assert.equal(picks.at(-1)?.placeHolder, 'What to include in the dump?', JSON.stringify(picks));
        assert.ok(picks.at(-1)!.title!.endsWith(` › ${target}`), picks.at(-1)!.title);
      } finally {
        await api.runSql(sid, s.kind === 'mssql' ? 'DROP TABLE dbo.dbaser_conn' : 'DROP TABLE dbaser_conn');
      }
      step(`${name}: a senha digitada fica no cofre; dump pela conexão ${s.asks ? 'pergunta o banco' : 'vai direto ao banco dela'}`);
    }
  } finally {
    Object.assign(win, { showInputBox: saved.input, showQuickPick: saved.pick, showWarningMessage: saved.warn, showErrorMessage: saved.error, showInformationMessage: saved.info });
    for (const c of [...manager.list()]) await manager.remove(c.id);
    for (const f of [...manager.folders()]) await manager.removeFolder(f.id);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  console.log('Conexões OK');
}
