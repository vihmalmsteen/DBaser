// Pastas e ordem da árvore de conexões (ConnectionManager): criar, renomear, apagar (o conteúdo sobe), mover conexões e pastas com a
// ordem entre irmãs, subir/descer, recusar pasta dentro dela mesma e nome repetido, e o que fica gravado.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConnectionManager } from '../src/core/connections';
import { builtinFactories } from '../src/drivers';
import { MemoryStore } from './helpers';

async function setup() {
  const store = new MemoryStore();
  const mgr = new ConnectionManager(store, builtinFactories);
  const mk = (name: string, folder?: string) => mgr.add({ name, kind: 'duckdb', options: { path: ':memory:' }, ...(folder ? { folder } : {}) });
  return { store, mgr, mk };
}
/** Os nomes das conexões de uma pasta (ou da raiz), na ordem. */
const inFolder = (mgr: ConnectionManager, folder?: string) => mgr.list().filter((c) => c.folder === folder).map((c) => c.name);
const subfolders = (mgr: ConnectionManager, parent?: string) => mgr.folders().filter((f) => f.parent === parent).map((f) => f.name);

describe('pastas da árvore de conexões', () => {
  it('criar (na raiz e dentro de outra), caminho, nome vazio ou repetido entre irmãs é recusado; nova conexão já numa pasta', async () => {
    const { store, mgr, mk } = await setup();
    const prod = await mgr.addFolder('Produção');
    const cli = await mgr.addFolder('Clientes', prod.id);
    await mgr.addFolder('Clientes'); // mesmo nome noutra pasta: pode
    await assert.rejects(mgr.addFolder(' clientes ', prod.id), /already a folder named "clientes"/);
    await assert.rejects(mgr.addFolder('  '), /folder name/);
    assert.equal(mgr.folderPath(cli.id), 'Produção / Clientes');
    const pg = await mk('pg', cli.id);
    assert.equal(pg.folder, cli.id);
    assert.equal((await mk('solta', 'nao-existe')).folder, undefined, 'pasta que não existe: vai para a raiz');
    assert.deepEqual(store.folders.map((f) => f.name), ['Produção', 'Clientes', 'Clientes']);
    // relendo do armazenamento: tudo volta igual
    const again = new ConnectionManager(store, builtinFactories);
    assert.equal(again.folderPath(again.get(pg.id)!.folder), 'Produção / Clientes');
  });

  it('mover conexões: para dentro de uma pasta, antes de outra conexão, para a raiz; a ordem entre irmãs é a da lista', async () => {
    const { mgr, mk } = await setup();
    const a = await mk('a');
    const b = await mk('b');
    const c = await mk('c');
    const f = await mgr.addFolder('F');
    await mgr.moveConnection(c.id, { before: a.id });
    assert.deepEqual(inFolder(mgr), ['c', 'a', 'b']);
    await mgr.moveConnection(a.id, { folder: f.id });
    await mgr.moveConnection(b.id, { folder: f.id, before: a.id });
    assert.deepEqual([inFolder(mgr), inFolder(mgr, f.id)], [['c'], ['b', 'a']]);
    await mgr.moveConnection(b.id, {});
    assert.deepEqual([inFolder(mgr), inFolder(mgr, f.id)], [['c', 'b'], ['a']]);
    // `before` que não é irmã (está noutra pasta): vai para o fim da pasta de destino
    await mgr.moveConnection(c.id, { folder: f.id, before: b.id });
    assert.deepEqual(inFolder(mgr, f.id), ['a', 'c']);
  });

  it('subir e descer entre irmãs (conexões e pastas); nas pontas não faz nada', async () => {
    const { mgr, mk } = await setup();
    await mk('a');
    const b = await mk('b');
    await mk('c');
    await mgr.shift(b.id, -1);
    assert.deepEqual(inFolder(mgr), ['b', 'a', 'c']);
    await mgr.shift(b.id, -1);
    assert.deepEqual(inFolder(mgr), ['b', 'a', 'c']);
    await mgr.shift(b.id, 1);
    await mgr.shift(b.id, 1);
    assert.deepEqual(inFolder(mgr), ['a', 'c', 'b']);
    const x = await mgr.addFolder('X');
    await mgr.addFolder('Y');
    await mgr.shift(x.id, 1);
    assert.deepEqual(subfolders(mgr), ['Y', 'X']);
  });

  it('mover pastas: para dentro de outra e entre irmãs; nunca para dentro dela mesma (nem de uma filha); nome repetido no destino', async () => {
    const { mgr } = await setup();
    const a = await mgr.addFolder('A');
    const b = await mgr.addFolder('B');
    const a1 = await mgr.addFolder('A1', a.id);
    await mgr.moveFolder(b.id, { folder: a.id });
    assert.deepEqual(subfolders(mgr, a.id), ['A1', 'B']);
    await mgr.moveFolder(b.id, { folder: a.id, before: a1.id });
    assert.deepEqual(subfolders(mgr, a.id), ['B', 'A1']);
    await assert.rejects(mgr.moveFolder(a.id, { folder: a1.id }), /cannot go inside itself/);
    await assert.rejects(mgr.moveFolder(a.id, { folder: a.id }), /cannot go inside itself/);
    const dup = await mgr.addFolder('B');
    await assert.rejects(mgr.moveFolder(dup.id, { folder: a.id }), /already a folder named "B" there/);
  });

  it('renomear; apagar sobe subpastas e conexões para a pasta de cima (nenhuma conexão é apagada)', async () => {
    const { mgr, mk } = await setup();
    const top = await mgr.addFolder('Top');
    const mid = await mgr.addFolder('Mid', top.id);
    await mgr.addFolder('Low', mid.id);
    const c = await mk('c', mid.id);
    await mgr.renameFolder(mid.id, 'Meio');
    assert.equal(mgr.folderPath(mid.id), 'Top / Meio');
    await mgr.removeFolder(mid.id);
    assert.deepEqual(subfolders(mgr, top.id), ['Low']);
    assert.equal(mgr.get(c.id)!.folder, top.id);
    assert.equal(mgr.list().length, 1);
    await mgr.removeFolder(top.id);
    assert.deepEqual(subfolders(mgr), ['Low']);
    assert.equal(mgr.get(c.id)!.folder, undefined);
  });

  it('editar a conexão mantém a pasta', async () => {
    const { mgr, mk } = await setup();
    const f = await mgr.addFolder('F');
    const c = await mk('c', f.id);
    const changed = await mgr.update(c.id, { name: 'c2' });
    assert.equal(changed.folder, f.id);
  });
});
