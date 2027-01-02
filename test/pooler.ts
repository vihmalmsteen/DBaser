// PostgreSQL atrás de um pooler em modo transação (o PgBouncer de test/docker; npm run test:db): a conexão com o servidor é dividida entre
// clientes, então nada do que o DBaser faz pode ficar nela. Um `SET` esquecido derrubava a aplicação de outra pessoa: "cannot execute
// INSERT in a read-only transaction" (leituras do MCP e dos dashboards) e "relation does not exist" (leitura de DDL).
// A "aplicação" aqui é um cliente pg comum, que não sabe que o DBaser existe. Contêiner fora do ar = teste pulado.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { Client } from 'pg';
import { ConnectionManager } from '../src/core/connections';
import { callMcpTool, type McpHost } from '../src/core/mcpTools';
import type { ConnectionConfig, DriverFactory, NodeRef } from '../src/core/types';
import { postgresFactory } from '../src/drivers/postgres';
import { MemoryStore, reachable } from './helpers';

const PORT = 56432;
const TABLE: NodeRef = { kind: 'table', path: ['public', 'dbaser_pooler'] };
/** A checagem de texto deixa tudo passar: o que barra a escrita é só o banco. */
const leaky: DriverFactory = { ...postgresFactory, kind: 'postgres-leaky', isReadOnly: () => true };

async function client(database: string): Promise<Client> {
  const c = new Client({ host: '127.0.0.1', port: PORT, user: 'postgres', password: 'dbaser', database, connectionTimeoutMillis: 8000, query_timeout: 8000 });
  c.on('error', () => undefined);
  await c.connect();
  return c;
}

describe('PostgreSQL atrás de um pooler em modo transação', async () => {
  if (!(await reachable(PORT))) {
    it(`pulado: o PgBouncer não responde na porta ${PORT} (rode "npm run test:db")`, { skip: true }, () => undefined);
    return;
  }
  const manager = new ConnectionManager(new MemoryStore(), [postgresFactory, leaky]);
  const host: McpHost = {
    shared: () => manager.list(),
    get: (id) => manager.get(id),
    factoryFor: (kind) => manager.factoryFor(kind),
    connected: () => true,
    session: async (id, fn) => fn(await manager.driver(id, 'mcp')),
    confirm: async () => true, // a pessoa aprova
    maxRows: () => 100,
  };
  const mcp = async (c: ConnectionConfig, query: string) => callMcpTool(host, 'run_query', { connection: c.id, query });
  const add = (kind: string, database: string) =>
    manager.add({ name: `${kind} ${database}`, kind, options: { host: '127.0.0.1', port: String(PORT), user: 'postgres', database, ssl: 'disable' }, secrets: { password: 'dbaser' } });
  let one: ConnectionConfig;
  let many: ConnectionConfig;
  let leakyMany: ConnectionConfig;
  let app: Client;

  /** O que um cliente novo encontra na conexão do servidor; a aplicação também tem de conseguir gravar. */
  const clean = async (when: string) => {
    const r = await app.query("SELECT current_setting('default_transaction_read_only') AS ro, current_setting('search_path') AS path");
    assert.deepEqual(r.rows[0], { ro: 'off', path: '"$user", public' }, when);
    await app.query("INSERT INTO dbaser_pooler(nome) VALUES ('da aplicação')");
  };

  before(async () => {
    one = await add('postgres', 'one');
    many = await add('postgres', 'many');
    leakyMany = await add('postgres-leaky', 'many');
  });
  beforeEach(async () => {
    // conexões novas com o servidor: o que uma rodada que falhou deixou nelas não conta nesta
    await app?.end().catch(() => undefined);
    for (const c of manager.list()) await manager.disconnect(c.id);
    const admin = await client('pgbouncer');
    for (const db of ['one', 'many']) for (const command of ['KILL', 'RESUME']) await admin.query(`${command} ${db}`).catch(() => undefined);
    await admin.end();
    app = await client('one');
    await app.query('DROP TABLE IF EXISTS dbaser_pooler');
    await app.query('CREATE TABLE dbaser_pooler(id serial PRIMARY KEY, nome text)');
    await clean('antes do DBaser');
  });
  after(async () => {
    await app.query('DROP TABLE IF EXISTS dbaser_pooler').catch(() => undefined);
    await app.end();
    await manager.disposeAll();
  });

  it('leitura do MCP não deixa o modo só leitura para a aplicação', async () => {
    const r = await mcp(one, 'SELECT count(*) FROM dbaser_pooler');
    assert.equal(r.isError, undefined, r.text);
    await clean('depois da leitura');
    const failed = await mcp(one, 'SELECT nada FROM dbaser_pooler');
    assert.ok(failed.isError && /nada/.test(failed.text), failed.text);
    await clean('depois de uma leitura com erro');
    const plan = await callMcpTool(host, 'explain', { connection: one.id, query: 'SELECT * FROM dbaser_pooler' });
    assert.equal(plan.isError, undefined, plan.text);
    await clean('depois do plano');
  });

  it('escrita aprovada do MCP grava e não deixa nada', async () => {
    const r = await mcp(one, "INSERT INTO dbaser_pooler(nome) VALUES ('do agente')");
    assert.equal(r.isError, undefined, r.text);
    await clean('depois da escrita');
    assert.equal((await app.query("SELECT 1 FROM dbaser_pooler WHERE nome = 'do agente'")).rowCount, 1);
  });

  it('o esquema que uma célula de dashboard escolhe não fica para a aplicação', async () => {
    const driver = await manager.driver(one.id, 'dashboard-1');
    const seen = await driver.readOnlyTransaction!(async () => {
      await driver.execute('SET search_path TO pg_catalog');
      return (await driver.execute("SELECT current_setting('search_path'), current_setting('transaction_read_only')")).rows[0];
    });
    assert.deepEqual(seen, ['pg_catalog', 'on']);
    await clean('depois da célula');
  });

  for (const database of ['one', 'many'])
    it(`ler DDL não atrapalha a aplicação que consulta ao mesmo tempo (pool "${database}")`, async () => {
      const driver = await manager.driver((database === 'one' ? one : many).id);
      const errors = new Map<string, number>();
      let ok = 0;
      let stop = false;
      const traffic = Array.from({ length: 4 }, async () => {
        const c = await client(database);
        while (!stop) await c.query('SELECT count(*) FROM dbaser_pooler').then(() => ok++, (e: Error) => errors.set(e.message, (errors.get(e.message) ?? 0) + 1));
        await c.end();
      });
      const texts = new Set<string>();
      try {
        for (let i = 0; i < 30; i++) texts.add(JSON.stringify(await driver.ddl!(TABLE)));
      } finally {
        stop = true;
        await Promise.all(traffic);
      }
      assert.deepEqual([...errors], [], 'a aplicação não recebe erro nenhum');
      assert.ok(ok > 30, `a aplicação trabalhou ao mesmo tempo (${ok} consultas)`);
      assert.equal(texts.size, 1, 'e o DDL lido é sempre o mesmo');
      assert.match([...texts][0]!, /public\.dbaser_pooler|\\"public\\"\.\\"dbaser_pooler\\"/);
      await clean('depois de ler o DDL');
    });

  it('com outros clientes no pool, o banco continua recusando a escrita que escapou da checagem de texto', async () => {
    let stop = false;
    const traffic = Array.from({ length: 6 }, async () => {
      const c = await client('many');
      while (!stop) await c.query('SELECT pg_sleep(0.001)');
      await c.end();
    });
    let passed = 0;
    try {
      for (let i = 0; i < 200; i++) {
        const r = await mcp(leakyMany, "INSERT INTO dbaser_pooler(nome) VALUES ('escapou')");
        if (!r.isError) passed++;
        else assert.match(r.text, /read-only transaction/);
      }
    } finally {
      stop = true;
      await Promise.all(traffic);
    }
    assert.equal(passed, 0);
    assert.equal((await app.query("SELECT 1 FROM dbaser_pooler WHERE nome = 'escapou'")).rowCount, 0);
  });
});
