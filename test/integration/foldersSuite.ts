// Pastas e ordem na árvore de conexões, DENTRO do VS Code (npm run test:folders): os comandos (nova pasta, renomear, excluir, mover para
// pasta, subir/descer, nova conexão aqui), arrastar e soltar (para dentro de pasta, antes de outra conexão, para a raiz; pasta para dentro
// dela mesma é recusado), várias de uma vez e `reveal` de uma conexão dentro de pasta. Lançar uma exceção = teste falhou.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import pkg from '../../package.json';
import type { DbaserApi } from '../../src/extension/extension';
import type { TreeElement } from '../../src/extension/tree';

const step = (msg: string) => console.log(`  ✔ ${msg}`);

export async function run(): Promise<void> {
  const id = `${pkg.publisher}.${pkg.name}`;
  const api = (await vscode.extensions.getExtension(id)!.activate()) as DbaserApi;
  const tree = api.tree;
  const dir = mkdtempSync(join(tmpdir(), 'dbaser-folders-'));
  const mk = (name: string) => api.manager.add({ name, kind: 'duckdb', options: { path: ':memory:' } });
  const a = await mk('a');
  const b = await mk('b');
  const c = await mk('c');
  const label = (e: TreeElement) => (e.type === 'folder' ? `[${e.folder.name}]` : e.type === 'connection' ? e.config.name : e.type);
  const root = async () => (await tree.getChildren()).map(label);
  const inside = async (folderId: string) => (await tree.getChildren(tree.folderElement(folderId))).map(label);
  const conn = (cid: string) => tree.connectionElement(cid)!;

  const win = vscode.window as unknown as Record<string, unknown>;
  const saved = { input: win.showInputBox, pick: win.showQuickPick, warn: win.showWarningMessage, error: win.showErrorMessage };
  const errors: string[] = [];
  win.showErrorMessage = async (m: string) => void errors.push(m);
  try {
    // nova pasta pelo botão da vista (raiz) e dentro de outra; nome repetido entre irmãs é recusado
    win.showInputBox = async (o: vscode.InputBoxOptions) => {
      assert.equal(await o.validateInput?.('  '), 'Type the folder name.');
      return 'Produção';
    };
    await vscode.commands.executeCommand('dbaser.newFolder');
    const prod = api.manager.folders().find((f) => f.name === 'Produção')!;
    win.showInputBox = async (o: vscode.InputBoxOptions) => {
      assert.equal(await o.validateInput?.('produção'), undefined, 'dentro de Produção, "produção" não repete nome de irmã');
      return 'Clientes';
    };
    await vscode.commands.executeCommand('dbaser.newFolder', tree.folderElement(prod.id));
    win.showInputBox = async (o: vscode.InputBoxOptions) => {
      assert.match(String(await o.validateInput?.('produção')), /already a folder/);
      return undefined; // desiste
    };
    await vscode.commands.executeCommand('dbaser.newFolder');
    const cli = api.manager.folders().find((f) => f.name === 'Clientes')!;
    assert.equal(cli.parent, prod.id);
    assert.deepEqual(await root(), ['[Produção]', 'a', 'b', 'c'], 'pastas primeiro, depois as conexões');
    assert.deepEqual(await inside(prod.id), ['[Clientes]']);
    const item = tree.getTreeItem(tree.folderElement(prod.id)!);
    assert.equal(item.contextValue, 'dbaserFolder');
    step('nova pasta pela vista e dentro de outra (pastas antes das conexões; nome repetido recusado)');

    // arrastar: para dentro de uma pasta, antes de outra conexão, para a raiz (vazio); várias de uma vez mantêm a ordem
    const drag = async (items: TreeElement[], target: TreeElement | undefined) => {
      const data = new vscode.DataTransfer();
      tree.handleDrag(items, data);
      await tree.handleDrop(target, data);
    };
    await drag([conn(a.id), conn(c.id)], tree.folderElement(cli.id));
    assert.deepEqual(await inside(cli.id), ['a', 'c']);
    assert.deepEqual(await root(), ['[Produção]', 'b']);
    await drag([conn(c.id)], conn(a.id));
    assert.deepEqual(await inside(cli.id), ['c', 'a'], 'soltar sobre uma conexão: antes dela');
    await drag([conn(b.id)], conn(c.id));
    assert.deepEqual(await inside(cli.id), ['b', 'c', 'a'], 'vem de outra pasta para antes da conexão de destino');
    await drag([conn(b.id)], undefined);
    assert.deepEqual(await root(), ['[Produção]', 'b'], 'soltar no vazio: raiz');
    assert.equal(tree.getParent(conn(a.id)), tree.folderElement(cli.id));
    assert.equal(tree.getParent(tree.folderElement(cli.id)!), tree.folderElement(prod.id));
    await api.treeView.reveal(conn(a.id), { select: true, expand: false });
    step('arrastar e soltar: para dentro da pasta, antes de outra conexão, para a raiz; várias de uma vez; reveal dentro de pasta');

    // pasta para dentro de uma filha dela: recusado, nada muda
    await drag([tree.folderElement(prod.id)!], tree.folderElement(cli.id));
    assert.match(errors.at(-1) ?? '', /cannot go inside itself/);
    assert.equal(api.manager.folder(prod.id)!.parent, undefined);
    step('pasta não vai para dentro dela mesma (aviso, nada muda)');

    // mover para pasta (menu), com várias selecionadas e criando a pasta na hora
    win.showQuickPick = async (picks: (vscode.QuickPickItem & { create?: boolean; folder?: string })[], o: vscode.QuickPickOptions) => {
      assert.match(String(o.title), /Move 2 items to/);
      return picks.find((p) => p.create);
    };
    win.showInputBox = async () => 'Homologação';
    await vscode.commands.executeCommand('dbaser.moveToFolder', conn(a.id), [conn(a.id), conn(b.id)]);
    const hml = api.manager.folders().find((f) => f.name === 'Homologação')!;
    assert.deepEqual((await inside(hml.id)).sort(), ['a', 'b']);
    // a lista de destinos não oferece a própria pasta nem as filhas dela
    win.showQuickPick = async (picks: (vscode.QuickPickItem & { folder?: string })[]) => {
      assert.ok(!picks.some((p) => p.folder === prod.id || p.folder === cli.id), picks.map((p) => p.label).join(' | '));
      return picks.find((p) => p.folder === hml.id);
    };
    await vscode.commands.executeCommand('dbaser.moveToFolder', tree.folderElement(prod.id));
    assert.equal(api.manager.folder(prod.id)!.parent, hml.id);
    step('mover para pasta: várias de uma vez, criando a pasta na hora; uma pasta não é oferecida como destino dela mesma');

    // subir/descer entre irmãs
    const connsIn = () => api.manager.list().filter((cc) => cc.folder === hml.id).map((cc) => cc.name);
    const [first, second] = connsIn();
    const idOf = (name: string) => api.manager.list().find((cc) => cc.name === name)!.id;
    await vscode.commands.executeCommand('dbaser.moveDown', conn(idOf(first!)));
    assert.deepEqual(connsIn(), [second, first]);
    await vscode.commands.executeCommand('dbaser.moveUp', conn(idOf(first!)));
    assert.deepEqual(connsIn(), [first, second]);
    await vscode.commands.executeCommand('dbaser.moveUp', conn(idOf(first!)));
    assert.deepEqual(connsIn(), [first, second], 'no topo não faz nada');
    step('mover para cima/baixo entre irmãs');

    // renomear e excluir (o conteúdo sobe para a pasta de cima; nada é apagado)
    win.showInputBox = async () => 'Prod';
    await vscode.commands.executeCommand('dbaser.renameFolder', tree.folderElement(prod.id));
    assert.equal(api.manager.folder(prod.id)!.name, 'Prod');
    win.showWarningMessage = async (_m: string, o: { detail?: string }, ...items: string[]) => {
      assert.match(String(o.detail), /No connection is deleted: what is inside goes to Homologação/);
      return items[0];
    };
    await vscode.commands.executeCommand('dbaser.deleteFolder', tree.folderElement(prod.id));
    assert.equal(api.manager.folder(prod.id), undefined);
    assert.equal(api.manager.folder(cli.id)!.parent, hml.id);
    assert.equal(api.manager.list().length >= 3, true);
    step('renomear pasta; excluir pasta sobe subpastas e conexões para a pasta de cima');

    // nova conexão aqui: o formulário nasce ligado à pasta e a conexão salva fica nela
    await vscode.commands.executeCommand('dbaser.addConnectionHere', tree.folderElement(cli.id));
    const panel = api.forms.list().find((p) => p.folder === cli.id)!;
    assert.ok(panel, 'formulário da pasta');
    await panel.handle({ type: 'save', kind: 'duckdb', name: 'nova-na-pasta', values: { path: ':memory:' } });
    const nova = api.manager.list().find((cc) => cc.name === 'nova-na-pasta')!;
    assert.equal(nova.folder, cli.id);
    step('nova conexão aqui: a conexão salva nasce dentro da pasta');
  } finally {
    Object.assign(win, { showInputBox: saved.input, showQuickPick: saved.pick, showWarningMessage: saved.warn, showErrorMessage: saved.error });
    for (const cc of [...api.manager.list()]) await api.manager.remove(cc.id);
    for (const f of [...api.manager.folders()]) await api.manager.removeFolder(f.id);
    rmSync(dir, { recursive: true, force: true });
  }
  console.log('Pastas OK');
}
