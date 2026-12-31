// Conexões derivadas ("base#banco"): o PostgreSQL só troca de banco abrindo outra sessão, então a árvore lista os bancos
// e cada um vira uma conexão derivada. Parte com driver de mentira (sempre roda) e parte com o PostgreSQL de teste.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConnectionManager, scopedId } from '../src/core/connections';
import type { ConnectionConfig, Driver, DriverFactory, Secrets } from '../src/core/types';
import { builtinFactories } from '../src/drivers';
import { MemoryStore, reachable } from './helpers';

const events: string[] = [];
const fakeFactory: DriverFactory = {
  kind: 'fake',
  label: 'Fake',
  fields: [],
  create: (config: ConnectionConfig, secrets: Secrets): Driver => ({
    kind: 'fake',
    connect: async () => void events.push(`connect ${config.id} db=${String(config.options.database)} pw=${secrets.password}`),
    disconnect: async () => void events.push(`disconnect ${config.id}`),
    children: async () => [],
    execute: async () => ({ columns: [], rows: [], rowCount: 0, truncated: false, durationMs: 0 }),
  }),
};

describe('conexões derivadas (driver de mentira)', () => {
  it('get() resolve o id derivado: mesma conexão, outro banco, sem aparecer em list()', async () => {
    const mgr = new ConnectionManager(new MemoryStore(), [fakeFactory]);
    const base = await mgr.add({ name: 'Servidor', kind: 'fake', options: { database: 'padrao', allDatabases: 'true' } });
    const d = mgr.get(scopedId(base.id, 'vendas'))!;
    assert.equal(d.id, `${base.id}#vendas`);
    assert.equal(d.name, 'Servidor / vendas');
    assert.equal(d.options.database, 'vendas');
    assert.equal(d.options.allDatabases, 'false', 'o banco derivado não lista os outros de novo');
    assert.equal(mgr.get(base.id)!.options.database, 'padrao', 'a base não muda');
    assert.deepEqual(mgr.list().map((c) => c.id), [base.id]);
    assert.equal(mgr.get('inexistente#x'), undefined);
    assert.equal(mgr.get(scopedId(base.id, 'a#b'))!.options.database, 'a#b', 'nome de banco com # também funciona');
  });

  it('abre sessão própria com os segredos da base; desconectar/remover a base derruba as derivadas', async () => {
    events.length = 0;
    const store = new MemoryStore();
    const mgr = new ConnectionManager(store, [fakeFactory]);
    const base = await mgr.add({ name: 'S', kind: 'fake', options: {}, secrets: { password: 'segredo' } });
    await mgr.driver(base.id);
    const a = await mgr.driver(scopedId(base.id, 'a'));
    const a2 = await mgr.driver(scopedId(base.id, 'a'));
    await mgr.driver(scopedId(base.id, 'b'));
    assert.equal(a, a2, 'a sessão derivada é reaproveitada');
    assert.deepEqual(events.filter((e) => e.startsWith('connect')).map((e) => e.replace(base.id, 'BASE')), [
      'connect BASE db=undefined pw=segredo',
      'connect BASE#a db=a pw=segredo',
      'connect BASE#b db=b pw=segredo',
    ]);
    await mgr.disconnect(scopedId(base.id, 'a'));
    assert.deepEqual(events.filter((e) => e.startsWith('disconnect')).map((e) => e.replace(base.id, 'BASE')), ['disconnect BASE#a'], 'só a derivada pedida');
    events.length = 0;
    await mgr.driver(scopedId(base.id, 'a'));
    events.length = 0;
    await mgr.disconnect(base.id);
    assert.deepEqual(events.map((e) => e.replace(base.id, 'BASE')).sort(), ['disconnect BASE', 'disconnect BASE#a', 'disconnect BASE#b']);
    events.length = 0;
    await mgr.driver(scopedId(base.id, 'b'));
    await mgr.remove(base.id);
    assert.ok(events.some((e) => e.startsWith('disconnect') && e.endsWith('#b')), 'remover a conexão derruba as derivadas');
    assert.equal(mgr.get(scopedId(base.id, 'b')), undefined, 'e elas deixam de existir');
  });

  it('conexão simples não é confundida com prefixo de outra', async () => {
    events.length = 0;
    const mgr = new ConnectionManager(new MemoryStore(), [fakeFactory]);
    const a = await mgr.add({ name: 'A', kind: 'fake', options: {} });
    const b = await mgr.add({ name: 'B', kind: 'fake', options: {} });
    await mgr.driver(a.id);
    await mgr.driver(b.id);
    events.length = 0;
    await mgr.disconnect(a.id);
    assert.equal(events.length, 1);
    assert.ok(events[0]!.endsWith(a.id));
  });
});

const PG = Number(process.env.DBASER_TEST_PG_PORT ?? 55432);
describe('PostgreSQL: todos os bancos do servidor', async () => {
  if (!(await reachable(PG))) {
    it('pulado: PostgreSQL de teste não responde (npm run test:db)', { skip: true }, () => undefined);
    return;
  }
  it('lista os bancos, cada um abre na sua sessão e a base derruba as derivadas', async () => {
    const mgr = new ConnectionManager(new MemoryStore(), builtinFactories);
    const base = await mgr.add({
      name: 'pg', kind: 'postgres',
      options: { host: '127.0.0.1', port: String(PG), user: 'postgres', database: 'dbaser', ssl: 'prefer', allDatabases: 'true' },
      secrets: { password: 'dbaser' },
    });
    try {
      const root = await (await mgr.driver(base.id)).children();
      const names = root.map((n) => n.label);
      assert.equal(names[0], 'dbaser', 'o banco configurado vem primeiro');
      assert.ok(names.includes('postgres'));
      assert.ok(!names.some((n) => /^template/.test(n)), 'templates não aparecem');
      assert.ok(root.every((n) => n.ref.kind === 'database' && n.scope === n.label));

      // cada banco enxerga o seu conteúdo, e a sessão é de verdade outra
      const dbA = await mgr.driver(scopedId(base.id, 'dbaser'));
      const dbB = await mgr.driver(scopedId(base.id, 'postgres'));
      assert.equal((await dbA.execute('SELECT current_database() AS d')).rows[0]![0], 'dbaser');
      assert.equal((await dbB.execute('SELECT current_database() AS d')).rows[0]![0], 'postgres');
      const schemas = (await dbA.children()).map((n) => n.label);
      assert.ok(schemas.includes('public'), 'a raiz da sessão derivada são os esquemas');
      assert.ok((await dbA.children()).every((n) => n.ref.kind === 'schema' && n.scope === undefined));

      const pidA = (await dbA.execute('SELECT pg_backend_pid() AS p')).rows[0]![0];
      const pidB = (await dbB.execute('SELECT pg_backend_pid() AS p')).rows[0]![0];
      assert.notEqual(pidA, pidB);
      await mgr.disconnect(base.id);
      const again = await mgr.driver(scopedId(base.id, 'dbaser'));
      assert.notEqual((await again.execute('SELECT pg_backend_pid() AS p')).rows[0]![0], pidA, 'desconectar a base derrubou a sessão derivada');
    } finally {
      await mgr.disposeAll();
    }
  });

  it('sem a opção, a raiz continua sendo os esquemas do banco informado', async () => {
    const mgr = new ConnectionManager(new MemoryStore(), builtinFactories);
    const base = await mgr.add({
      name: 'pg', kind: 'postgres',
      options: { host: '127.0.0.1', port: String(PG), user: 'postgres', database: 'dbaser', ssl: 'prefer' },
      secrets: { password: 'dbaser' },
    });
    try {
      const root = await (await mgr.driver(base.id)).children();
      assert.ok(root.every((n) => n.ref.kind === 'schema'));
    } finally {
      await mgr.disposeAll();
    }
  });
});
