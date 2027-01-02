// Servidor MCP contra os bancos reais do Docker (npm run test:db): leitura roda sem perguntar, escrita recusada não roda, escrita
// aprovada roda e a leitura seguinte volta a só ler; no PostgreSQL e no MySQL o próprio banco barra a escrita que a checagem de texto deixasse
// passar, e a sessão do MCP não enxerga nem desfaz a transação aberta no editor. Banco fora do ar = teste pulado.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ConnectionManager } from '../src/core/connections';
import { callMcpTool, type McpHost } from '../src/core/mcpTools';
import type { ConnectionConfig, Driver, DriverFactory, Secrets } from '../src/core/types';
import { builtinFactories } from '../src/drivers';
import { MemoryStore, reachable } from './helpers';

const leakyOf = (f: DriverFactory): DriverFactory => ({ ...f, kind: `${f.kind}-leaky`, isReadOnly: () => true });
const factories = [...builtinFactories, ...builtinFactories.map(leakyOf)];

/** Gerenciador + host do MCP com todas as conexões liberadas; `answer` é a resposta da pessoa ao diálogo. */
function harness() {
  const manager = new ConnectionManager(new MemoryStore(), factories);
  const state = { answer: false, asked: [] as string[][] };
  const locks = new Map<string, Promise<unknown>>();
  const host: McpHost = {
    shared: () => manager.list(),
    get: (id) => manager.get(id),
    factoryFor: (kind) => manager.factoryFor(kind),
    connected: (id) => manager.status(id) === 'connected',
    session<T>(id: string, fn: (driver: Driver) => Promise<T>) {
      const run = (locks.get(id) ?? Promise.resolve()).catch(() => undefined).then(async () => fn(await manager.driver(id, 'mcp')));
      locks.set(id, run.catch(() => undefined));
      return run;
    },
    async confirm(_c, statements) {
      state.asked.push(statements);
      return state.answer;
    },
    maxRows: () => 100,
  };
  const call = async (connection: ConnectionConfig, query: string) => {
    const r = await callMcpTool(host, 'run_query', { connection: connection.id, query });
    return { ...r, rows: r.isError ? undefined : (JSON.parse(r.text) as { results: Array<{ rows?: unknown[][] }> }).results.at(-1)?.rows };
  };
  const explain = (connection: ConnectionConfig, query: string) => callMcpTool(host, 'explain', { connection: connection.id, query });
  return { manager, state, call, explain };
}

interface SqlSpec {
  title: string;
  kind: string;
  port: number;
  options: Record<string, string>;
  secrets: Secrets;
  setup: string[];
  teardown: string[];
  table: string;
  /** Erro do banco ao escrever com a sessão em modo só leitura (ausente: o banco não tem esse modo). */
  readOnlyError?: RegExp;
  /** Consulta que diz se uma leitura do MCP roda em modo só leitura (devolve 'on'/1). */
  readOnlyProbe?: string;
  begin: string;
  rollback: string;
}

const SQL: SqlSpec[] = [
  {
    title: 'PostgreSQL',
    kind: 'postgres',
    port: 55432,
    options: { host: '127.0.0.1', port: '55432', user: 'postgres', database: 'dbaser', ssl: 'prefer' },
    secrets: { password: 'dbaser' },
    setup: ['DROP SCHEMA IF EXISTS dbaser_mcp CASCADE', 'CREATE SCHEMA dbaser_mcp', 'CREATE TABLE dbaser_mcp.itens(id serial PRIMARY KEY, nome text)', "INSERT INTO dbaser_mcp.itens(nome) VALUES ('a'), ('b')", 'CREATE SEQUENCE dbaser_mcp.seq'],
    teardown: ['DROP SCHEMA IF EXISTS dbaser_mcp CASCADE'],
    table: 'dbaser_mcp.itens',
    readOnlyError: /read-only transaction/i,
    readOnlyProbe: 'SHOW transaction_read_only',
    begin: 'BEGIN',
    rollback: 'ROLLBACK',
  },
  {
    title: 'MySQL',
    kind: 'mysql',
    port: 53306,
    options: { host: '127.0.0.1', port: '53306', user: 'root', database: 'dbaser', ssl: 'prefer' },
    secrets: { password: 'dbaser' },
    setup: ['DROP DATABASE IF EXISTS dbaser_mcp', 'CREATE DATABASE dbaser_mcp', 'CREATE TABLE dbaser_mcp.itens(id INT AUTO_INCREMENT PRIMARY KEY, nome VARCHAR(20))', "INSERT INTO dbaser_mcp.itens(nome) VALUES ('a'), ('b')"],
    teardown: ['DROP DATABASE IF EXISTS dbaser_mcp'],
    table: 'dbaser_mcp.itens',
    readOnlyError: /READ ONLY transaction/i,
    readOnlyProbe: 'SELECT @@session.transaction_read_only',
    begin: 'START TRANSACTION',
    rollback: 'ROLLBACK',
  },
  {
    title: 'SQL Server',
    kind: 'mssql',
    port: 51433,
    options: { host: '127.0.0.1', port: '51433', user: 'sa', ssl: 'prefer' },
    secrets: { password: 'Dbaser#2026pw' },
    setup: ["IF DB_ID('dbaser_mcp') IS NOT NULL DROP DATABASE dbaser_mcp", 'CREATE DATABASE dbaser_mcp', 'CREATE TABLE dbaser_mcp.dbo.itens(id INT IDENTITY PRIMARY KEY, nome NVARCHAR(20))', "INSERT INTO dbaser_mcp.dbo.itens(nome) VALUES ('a'), ('b')"],
    teardown: ["IF DB_ID('dbaser_mcp') IS NOT NULL DROP DATABASE dbaser_mcp"],
    table: 'dbaser_mcp.dbo.itens',
    begin: 'BEGIN TRANSACTION',
    rollback: 'ROLLBACK',
  },
];

for (const spec of SQL) {
  describe(`MCP · ${spec.title}`, async () => {
    if (!(await reachable(spec.port))) {
      it(`pulado: ${spec.title} não responde na porta ${spec.port} (rode "npm run test:db")`, { skip: true }, () => undefined);
      return;
    }
    const { manager, state, call, explain } = harness();
    let conn: ConnectionConfig;
    let leaky: ConnectionConfig;
    const count = async () => Number((await (await manager.driver(conn.id)).execute(`SELECT count(*) FROM ${spec.table}`)).rows[0]![0]);

    before(async () => {
      conn = await manager.add({ name: spec.title, kind: spec.kind, options: spec.options, secrets: spec.secrets });
      leaky = await manager.add({ name: `${spec.title} (vazada)`, kind: `${spec.kind}-leaky`, options: spec.options, secrets: spec.secrets });
      const d = await manager.driver(conn.id);
      for (const sql of spec.setup) await d.execute(sql);
    });
    after(async () => {
      const d = await manager.driver(conn.id);
      for (const sql of spec.teardown) await d.execute(sql).catch(() => undefined);
      await manager.disposeAll();
    });

    it('leitura roda sem perguntar', async () => {
      state.asked = [];
      const r = await call(conn, `SELECT nome FROM ${spec.table} ORDER BY id`);
      assert.equal(r.isError, undefined, r.text);
      assert.deepEqual(r.rows, [['a'], ['b']]);
      assert.deepEqual(state.asked, []);
    });

    it('escrita pergunta; recusada, nada roda', async () => {
      state.answer = false;
      const r = await call(conn, `INSERT INTO ${spec.table}(nome) VALUES ('c')`);
      assert.ok(r.isError && /did not approve/.test(r.text), r.text);
      assert.equal(state.asked.length, 1);
      assert.equal(await count(), 2);
    });

    it('escrita aprovada roda (e a leitura seguinte volta a só ler)', async () => {
      state.answer = true;
      const r = await call(conn, `INSERT INTO ${spec.table}(nome) VALUES ('c')`);
      assert.equal(r.isError, undefined, r.text);
      assert.equal(await count(), 3);
      if (spec.readOnlyProbe) {
        const probe = await call(conn, spec.readOnlyProbe);
        assert.match(String(probe.rows?.[0]?.[0]), /^(on|1)$/, probe.text);
      }
      if (spec.kind === 'postgres') {
        // o modo só leitura é da transação de cada leitura: na sessão não fica nada (ver test/pooler.ts)
        const lane = await manager.driver(conn.id, 'mcp');
        assert.deepEqual([lane.inTransaction!(), (await lane.execute('SHOW default_transaction_read_only')).rows], [false, [['off']]]);
      }
      state.answer = false;
    });

    if (spec.readOnlyError) {
      it('se a checagem de texto falhar, o modo só leitura do banco recusa INSERT e DDL', async () => {
        state.asked = [];
        const insert = await call(leaky, `INSERT INTO ${spec.table}(nome) VALUES ('vazou')`);
        assert.ok(insert.isError && spec.readOnlyError!.test(insert.text), insert.text);
        const ddl = await call(leaky, `CREATE TABLE ${spec.table}_vazou(a int)`);
        assert.ok(ddl.isError && spec.readOnlyError!.test(ddl.text), ddl.text);
        if (spec.kind === 'postgres') {
          const seq = await call(leaky, "SELECT nextval('dbaser_mcp.seq')");
          assert.ok(seq.isError && spec.readOnlyError!.test(seq.text), seq.text);
        }
        assert.deepEqual(state.asked, []);
        assert.equal(await count(), 3);
      });
    }

    it('transação aberta pelo agente: até leitura pergunta, até COMMIT/ROLLBACK', async () => {
      state.answer = true;
      const open = await call(conn, `${spec.begin}; INSERT INTO ${spec.table}(nome) VALUES ('pendente')`);
      assert.equal(open.isError, undefined, open.text);
      state.asked = [];
      state.answer = false;
      const read = await call(conn, `SELECT count(*) FROM ${spec.table}`);
      assert.ok(read.isError && /did not approve/.test(read.text), read.text);
      assert.equal(state.asked.length, 1);
      state.answer = true;
      // ler ou pedir o plano dentro dela não a encerra: a linha pendente continua lá
      const plan = await explain(conn, `SELECT * FROM ${spec.table}`);
      assert.equal(plan.isError, undefined, plan.text);
      const inside = await call(conn, `SELECT count(*) FROM ${spec.table}`);
      assert.equal(Number(inside.rows?.[0]?.[0]), 4, inside.text);
      const end = await call(conn, spec.rollback);
      assert.equal(end.isError, undefined, end.text);
      state.asked = [];
      state.answer = false;
      const again = await call(conn, `SELECT count(*) FROM ${spec.table}`);
      assert.equal(again.isError, undefined, again.text);
      assert.equal(Number(again.rows![0]![0]), 3); // o INSERT pendente foi desfeito
      assert.deepEqual(state.asked, []);
    });

    if (spec.kind === 'postgres') {
      it('COMMIT AND CHAIN abre outra transação: a leitura seguinte ainda pergunta, e não a encerra', async () => {
        state.answer = true;
        const chain = await call(conn, 'BEGIN; COMMIT AND CHAIN');
        assert.equal(chain.isError, undefined, chain.text);
        state.asked = [];
        assert.equal((await call(conn, 'SELECT 1')).isError, undefined);
        assert.equal(state.asked.length, 1);
        assert.equal((await manager.driver(conn.id, 'mcp')).inTransaction!(), true);
        await call(conn, 'ROLLBACK');
        state.answer = false;
      });
    }

    if (spec.kind === 'mssql') {
      it('lote T-SQL sem ";" (SELECT 1 WAITFOR…) não passa por leitura', async () => {
        state.asked = [];
        state.answer = false;
        const r = await call(conn, "SELECT 1 WAITFOR DELAY '00:00:05'");
        assert.ok(r.isError && /did not approve/.test(r.text), r.text);
        assert.equal(state.asked.length, 1);
      });
    }

    it('a sessão do MCP é outra: não vê nem desfaz a transação aberta no editor', async () => {
      const main = await manager.driver(conn.id);
      await main.execute(spec.begin);
      await main.execute(`INSERT INTO ${spec.table}(nome) VALUES ('pendente')`);
      // no SQL Server a leitura do MCP esperaria a trava da linha nova: lê sem travar só para conferir a contagem
      const hint = spec.kind === 'mssql' ? ' WITH (READPAST)' : '';
      const r = await call(conn, `SELECT count(*) FROM ${spec.table}${hint}`);
      assert.equal(r.isError, undefined, r.text);
      assert.equal(Number(r.rows![0]![0]), 3); // o INSERT pendente não aparece para o MCP
      assert.equal(Number((await main.execute(`SELECT count(*) FROM ${spec.table}`)).rows[0]![0]), 4); // e continua pendente no editor
      await main.execute(spec.rollback);
      assert.equal(await count(), 3);
    });
  });
}

describe('MCP · Redis', async () => {
  if (!(await reachable(56379))) {
    it('pulado: Redis não responde na porta 56379 (rode "npm run test:db")', { skip: true }, () => undefined);
    return;
  }
  const { manager, state, call } = harness();
  let conn: ConnectionConfig;
  before(async () => {
    conn = await manager.add({ name: 'redis', kind: 'redis', options: { host: '127.0.0.1', port: '56379', ssl: 'disable' }, secrets: { password: 'dbaser' } });
    await (await manager.driver(conn.id)).execute('SET dbaser:mcp:k v1');
  });
  after(async () => {
    await (await manager.driver(conn.id)).execute('DEL dbaser:mcp:k').catch(() => undefined);
    await manager.disposeAll();
  });
  it('GET roda sem perguntar; SET pergunta e, recusado, não muda nada', async () => {
    state.asked = [];
    const get = await call(conn, 'GET dbaser:mcp:k');
    assert.equal(get.isError, undefined, get.text);
    assert.match(get.text, /v1/);
    assert.deepEqual(state.asked, []);
    state.answer = false;
    const set = await call(conn, 'SET dbaser:mcp:k v2');
    assert.ok(set.isError && /did not approve/.test(set.text), set.text);
    assert.deepEqual(state.asked, [['SET dbaser:mcp:k v2']]);
    assert.match((await call(conn, 'GET dbaser:mcp:k')).text, /v1/);
  });
});

describe('MCP · MongoDB', async () => {
  if (!(await reachable(57017))) {
    it('pulado: MongoDB não responde na porta 57017 (rode "npm run test:db")', { skip: true }, () => undefined);
    return;
  }
  const { manager, state, call } = harness();
  let conn: ConnectionConfig;
  const uri = 'mongodb://root:dbaser@127.0.0.1:57017/?authSource=admin&directConnection=true';
  before(async () => {
    conn = await manager.add({ name: 'mongo', kind: 'mongodb', options: { database: 'dbaser_mcp' }, secrets: { uri } });
    await (await manager.driver(conn.id)).execute('db.itens.drop(); db.itens.insertMany([{ nome: "a" }, { nome: "b" }])').catch(async () => {
      await (await manager.driver(conn.id)).execute('db.itens.insertMany([{ nome: "a" }, { nome: "b" }])');
    });
  });
  after(async () => {
    await (await manager.driver(conn.id)).execute('db.dropDatabase()').catch(() => undefined);
    await manager.disposeAll();
  });
  it('find roda sem perguntar; insertOne pergunta e, recusado, não grava', async () => {
    state.asked = [];
    const find = await call(conn, 'db.itens.find({}, { _id: 0 }).sort({ nome: 1 })');
    assert.equal(find.isError, undefined, find.text);
    assert.match(find.text, /"a"[\s\S]*"b"/);
    assert.deepEqual(state.asked, []);
    state.answer = false;
    const insert = await call(conn, 'db.itens.insertOne({ nome: "c" })');
    assert.ok(insert.isError && /did not approve/.test(insert.text), insert.text);
    const n = await call(conn, 'db.itens.countDocuments({})');
    assert.match(n.text, /2/);
  });
});
