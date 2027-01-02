// Servidor MCP: o que conta como leitura (SQL, Redis, Mongo), as sessões paralelas do gerenciador de conexões e o servidor HTTP de
// ponta a ponta com o cliente oficial do SDK contra um SQLite em arquivo (precisa de out/sqliteWorker.js: rode depois do build).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ConnectionManager } from '../src/core/connections';
import { startMcpHttpServer, type RunningMcpServer } from '../src/core/mcpServer';
import { callMcpTool, fitResponse, MCP_INSTRUCTIONS, MCP_TOOLS, type McpHost, type McpRunInfo } from '../src/core/mcpTools';
import { redisOnlyReads, sqlOnlyReads, transactionOpenAfter } from '../src/core/readOnly';
import type { ConnectionConfig, Driver, DriverFactory } from '../src/core/types';
import { builtinFactories } from '../src/drivers';
import { mongoOnlyReads } from '../src/drivers/mongoReadOnly';
import { splitArgs } from '../src/drivers/redisCommands';
import { sqliteFactory } from '../src/drivers/sqlite';
import { MemoryStore } from './helpers';

describe('MCP num banco com transação só leitura (PostgreSQL)', () => {
  const log: string[] = [];
  const asks: string[][] = [];
  let open = false;
  const result = { columns: [], rows: [], rowCount: 0, truncated: false, durationMs: 0 };
  const driver = {
    kind: 'postgres',
    execute: async (text: string) => {
      log.push(text);
      if (text === 'SELECT erro') throw new Error('falhou');
      if (text === 'BEGIN') open = true;
      if (text === 'ROLLBACK') open = false;
      return result;
    },
    explain: async (text: string) => (log.push(`plano de ${text}`), 'plano'),
    inTransaction: () => open,
    readOnlyTransaction: async <T>(read: () => Promise<T>) => {
      log.push('[');
      try {
        return await read();
      } finally {
        log.push(']');
      }
    },
  } as unknown as Driver;
  const config: ConnectionConfig = { id: 'pg', name: 'pg', kind: 'postgres', options: {} };
  const host: McpHost = {
    shared: () => [config],
    get: () => config,
    factoryFor: () => builtinFactories.find((f) => f.kind === 'postgres'),
    connected: () => true,
    session: (_id, fn) => fn(driver),
    confirm: async (_c, statements) => (asks.push(statements), true),
    maxRows: () => 100,
  };
  const call = async (tool: string, query: string) => {
    log.length = asks.length = 0;
    const r = await callMcpTool(host, tool, { connection: 'pg', query });
    return { log: [...log], asks: asks.length, isError: r.isError === true };
  };

  it('leituras e planos rodam dentro dela, e nenhum SET vai para a sessão', async () => {
    assert.deepEqual(await call('run_query', 'SELECT 1; SELECT 2'), { log: ['[', 'SELECT 1', 'SELECT 2', ']'], asks: 0, isError: false });
    assert.deepEqual(await call('run_query', 'SELECT erro; SELECT 2'), { log: ['[', 'SELECT erro', ']'], asks: 0, isError: true });
    assert.deepEqual(await call('explain', 'SELECT 1'), { log: ['[', 'plano de SELECT 1', ']'], asks: 0, isError: false });
  });
  it('escrita aprovada roda fora dela', async () => {
    assert.deepEqual(await call('run_query', 'DELETE FROM t'), { log: ['DELETE FROM t'], asks: 1, isError: false });
  });
  it('a transação que o servidor diz estar aberta faz até leitura perguntar, e não é encerrada', async () => {
    open = true; // sem nenhum BEGIN que o texto dos scripts tenha mostrado
    assert.deepEqual(await call('run_query', 'SELECT 1'), { log: ['SELECT 1'], asks: 1, isError: false });
    assert.equal(open, true);
    assert.deepEqual((await call('run_query', 'ROLLBACK')).asks, 1);
    assert.equal((await call('run_query', 'SELECT 1')).asks, 0);
  });
});

describe('sqlOnlyReads', () => {
  const reads = (sql: string, kind = 'postgres') => sqlOnlyReads(kind, sql);
  it('SELECT/WITH/VALUES/SHOW/DESCRIBE/EXPLAIN sem escrita são leitura', () => {
    for (const sql of ['select * from t', 'WITH x AS (SELECT 1) SELECT * FROM x', 'values (1)', 'show tables', 'DESCRIBE users', 'explain select 1', 'select 1 -- delete'])
      assert.ok(reads(sql), sql);
  });
  it('escrita, DDL, EXPLAIN ANALYZE e SELECT INTO não são', () => {
    for (const sql of ['delete from t', 'update t set a = 1', 'create table x (a int)', 'explain analyze select 1', 'EXPLAIN (ANALYZE) SELECT 1', 'select * into novo from t', 'with d as (delete from t returning *) select * from d', 'select * from t for update', 'pragma query_only = off', 'set search_path = x', 'begin', 'commit', 'grant select on t to x', 'call p()', 'exec sp_who'])
      assert.ok(!reads(sql), sql);
  });
  it('SELECT que chama função com efeito colateral não é leitura', () => {
    for (const sql of ["select nextval('s')", "select set_config('default_transaction_read_only', 'off', false)", 'select pg_terminate_backend(123)', "select dblink_exec('x', 'drop table t')", "SELECT GET_LOCK('a', 10)", 'select sleep(10)'])
      assert.ok(!reads(sql), sql);
  });
  it('função com efeito colateral chamada pelo nome entre aspas também não é leitura', () => {
    for (const sql of [`select "set_config"('default_transaction_read_only', 'off', false)`, `select pg_catalog."nextval"('s')`, 'select nextval /* x */ (\'s\')'])
      assert.ok(!reads(sql), sql);
    for (const [kind, sql] of [['sqlite', "select load_extension('x')"], ['mssql', "select * from openrowset('SQLNCLI', 'x', 'select 1')"], ['databricks', "select http_request('https://x')"]] as const)
      assert.ok(!reads(sql, kind), `${kind}: ${sql}`);
  });
  it('nome de coluna igual a uma função perigosa (sem chamar) continua leitura', () => {
    assert.ok(reads('select query, sleep from pg_stat_activity'));
  });
  it('DuckDB e arquivos: ler arquivo, URL, variável de ambiente ou outro banco pede confirmação', () => {
    for (const kind of ['duckdb', 'files']) {
      for (const sql of [
        "select * from read_text('C:/Users/x/.ssh/id_rsa')",
        "SELECT content FROM read_blob('~/.aws/credentials')",
        "select * from 'segredo.csv'",
        'select * from "dados.parquet"',
        "select * from read_csv('https://exemplo.com/x.csv')",
        "select * from 'https://exemplo.com/x'",
        "select getenv('HOME')",
        "select * from glob('*')",
        "select * from query('select 1')",
        "select * from postgres_scan('host=x', 'public', 't')",
        "describe 'x.csv'",
        "select * from t join 'outro.json.gz' using (id)",
      ])
        assert.ok(!reads(sql, kind), `${kind}: ${sql}`);
      for (const sql of ["select * from clientes where nome = 'Ana'", 'select count(*) from itens', 'select * from duckdb_tables()', "select 'a' || 'b'"]) assert.ok(reads(sql, kind), `${kind}: ${sql}`);
    }
    // fora do DuckDB, nomes como "query" e textos com barra não mudam nada
    assert.ok(reads("select * from t where path = 'a/b.csv'", 'postgres'));
  });
  it('DuckDB e arquivos: um nome ou texto com barra só é um arquivo no lugar de uma tabela', () => {
    for (const sql of [
      `SELECT "Ingresso/Produto", strftime("Data de Compra", '%m/%Y') FROM vendas WHERE "Ingresso/Produto" IN ('a/b', 'c.csv') GROUP BY 1, "Ingresso/Produto" ORDER BY 2, "Ingresso/Produto"`,
      `WITH a AS (SELECT * FROM t WHERE x = 'a/b'), b AS (FROM u) SELECT replace(a.y, '/', '-') FROM a JOIN b ON a.k = 'x/y' AND b.k <> 'z/w'`,
      `SELECT * FROM t JOIN u USING ("a/b") WHERE "a/b" IS NOT DISTINCT FROM 'c/d'`,
      `SELECT * FROM (VALUES ('a/b', 1), ('c/d', 2)) v(x, y)`,
      `SELECT * EXCLUDE ("a/b"), CASE WHEN url LIKE 'https://%' THEN 'web' END AS "x/y" FROM t QUALIFY row_number() OVER (PARTITION BY "a/b" ORDER BY "c/d") = 1`,
      `FROM t SELECT DISTINCT ON ("a/b") "a/b", 'c/d'`,
    ])
      assert.ok(reads(sql, 'files'), sql);
    for (const sql of [
      `SELECT "a/b" FROM t, 'x.csv'`,
      `SELECT 'a/b' FROM t JOIN u ON t.a = u.a, "x.csv"`,
      `SELECT 'a/b' FROM t JOIN u USING (a), 'x.csv'`,
      `SELECT * FROM t WHERE a = 'k' AND b IN (SELECT a FROM 'x.csv')`,
      `SELECT * FROM t WHERE EXISTS (FROM 'x.csv')`,
      `SELECT 1 UNION ALL FROM 'x.csv'`,
      `SELECT 1 UNION ALL TABLE "x.csv"`,
      `SELECT * FROM (PIVOT 'x.csv' ON a USING sum(b))`,
      `SELECT * FROM t WHERE a IN (SELECT a FROM (DESC 'x.csv'))`,
      // nomes que parecem palavras do SQL não escondem a tabela seguinte
      `SELECT * FROM t set, 'x.csv'`,
      `SELECT * FROM t values, 'x.csv'`,
      `SELECT * FROM main.select, 'x.csv'`,
      `SELECT 1.FROM 'x.csv'`,
      `SELECT * FROM apelido: 'x.csv'`,
      // uma função que não é do DuckDB (uma macro, uma extensão) pode abrir o que recebe
      `SELECT minha_macro('/etc/passwd')`,
      `SELECT "minha macro"(concat('/etc/', 'passwd'))`,
      `SELECT '/etc/passwd'.minha_macro()`,
      `SELECT * FROM json_execute_serialized_sql('{}')`,
    ])
      assert.ok(!reads(sql, 'files'), sql);
  });
  it('replace() e truncate() como função são leitura', () => {
    for (const kind of ['postgres', 'mysql', 'sqlite', 'mssql', 'duckdb', 'databricks']) assert.ok(reads("SELECT replace(a, 'x', 'y') FROM t", kind), kind);
    assert.ok(reads('SELECT truncate(1.234, 2)', 'mysql'));
    for (const [kind, sql] of [['sqlite', 'WITH a AS (SELECT 1) REPLACE INTO t SELECT * FROM a'], ['mssql', 'SELECT 1 TRUNCATE TABLE t'], ['mysql', 'REPLACE (a) VALUES (1)'], ['postgres', "EXPLAIN ANALYZE SELECT replace(a, 'x', 'y') FROM t"]] as const) assert.ok(!reads(sql, kind), sql);
  });
  it('SQL Server: comando T-SQL colado num SELECT sem ";" não é leitura', () => {
    for (const sql of ['SELECT 1 KILL 52', 'select 1 shutdown', "select 1 backup database x to disk = 'c:\\x.bak'", "SELECT 1 WAITFOR DELAY '00:01:00'", 'select 1 use master', 'select 1 dbcc freeproccache', 'select 1 deny select on t to x', 'select 1 begin tran', 'select 1 set implicit_transactions on'])
      assert.ok(!reads(sql, 'mssql'), sql);
    for (const sql of ['select [open], [close], [set] from precos', 'select * from t order by id offset 0 rows fetch next 5 rows only', "select case when a = 1 then 'x' else 'y' end from t", 'with c as (select 1 as n) select n from c'])
      assert.ok(reads(sql, 'mssql'), sql);
  });
  it('palavra de escrita dentro de texto ou identificador entre aspas não conta', () => {
    assert.ok(reads(`select 'delete from t' as "update"`));
    assert.ok(reads('select [delete] from t', 'mssql'));
  });
  it('vazio não é leitura', () => assert.ok(!reads('  -- nada  ')));
});

describe('transactionOpenAfter', () => {
  const after = (kind: string, statements: string[], open = false) => transactionOpenAfter(kind, statements, open);
  it('abre e fecha pelos comandos de transação de cada banco', () => {
    assert.equal(after('postgres', ['BEGIN', 'update t set a = 1']), true);
    assert.equal(after('postgres', ['begin', 'update t set a = 1', 'commit']), false);
    assert.equal(after('postgres', ['update t set a = 1'], true), true);
    assert.equal(after('postgres', ['END'], true), false);
    assert.equal(after('postgres', ['ROLLBACK TO SAVEPOINT s'], true), true);
    assert.equal(after('postgres', ['rollback'], true), false);
    assert.equal(after('mysql', ['START TRANSACTION', 'delete from t']), true);
    assert.equal(after('mysql', ['SET autocommit = 0']), true);
    assert.equal(after('mysql', ['set autocommit=1'], true), false);
    assert.equal(after('mssql', ['BEGIN TRAN', 'delete from t']), true);
    assert.equal(after('mssql', ['BEGIN TRANSACTION', 'delete from t', 'COMMIT']), false);
    assert.equal(after('mssql', ['BEGIN TRAN delete from t COMMIT']), false); // um lote só, sem ;
    assert.equal(after('mssql', ['BEGIN TRAN SAVE TRAN p delete from t ROLLBACK TRAN p']), true); // volta ao ponto: continua aberta
    assert.equal(after('mssql', ['ROLLBACK TRANSACTION'], true), false);
    assert.equal(after('mssql', ['BEGIN print 1 END']), false); // bloco T-SQL, não transação
    assert.equal(after('mssql', ['SET IMPLICIT_TRANSACTIONS ON']), true);
    assert.equal(after('sqlite', ['begin immediate', 'insert into t values (1)']), true);
  });
});

describe('redisOnlyReads', () => {
  const reads = (line: string) => redisOnlyReads(splitArgs(line));
  it('comandos de leitura', () => {
    for (const line of ['GET a', 'hgetall user:1', 'SCAN 0 MATCH x* COUNT 10', 'ZRANGE z 0 -1 WITHSCORES', 'OBJECT ENCODING k', 'memory usage k', 'TTL k']) assert.ok(reads(line), line);
  });
  it('escrita, administração e comandos que bloqueiam', () => {
    for (const line of ['SET a 1', 'DEL a', 'FLUSHALL', 'CONFIG GET requirepass', 'EVAL "return 1" 0', 'OBJECT FREQX k', 'BLPOP l 0', 'XREAD BLOCK 0 STREAMS s $', 'SORT l STORE x', 'MEMORY PURGE', '']) assert.ok(!reads(line), line);
  });
});

describe('mongoOnlyReads', () => {
  it('consultas no formato aceito', () => {
    for (const s of [
      'db.users.find({ age: { $gt: 18 } }).sort({ name: 1 }).limit(10)',
      'db.getCollection("weird name").findOne({ _id: ObjectId("64b7f0f0f0f0f0f0f0f0f0f0") })',
      'db.orders.aggregate([{ $match: { status: "open" } }, { $group: { _id: "$customer", n: { $sum: 1 } } }]).toArray()',
      'use shop\ndb.orders.countDocuments({ at: { $gte: ISODate("2026-01-01") } })',
      'show collections',
      'show dbs',
      'db.getSiblingDB("admin").getCollectionNames()',
      'db.system.users.find({}, { user: 1 })',
      'await db.users.distinct("city", { active: true })',
      'db.users.find({ name: /^an/i, score: -1.5, tags: ["a", null], n: NumberLong("9") })',
    ])
      assert.ok(mongoOnlyReads(s), s);
  });
  it('escrita, JavaScript livre e operadores que executam código ou gravam', () => {
    for (const s of [
      'db.users.insertOne({ a: 1 })',
      'db.users.deleteMany({})',
      'db.users.drop()',
      'db.dropDatabase()',
      'db.runCommand({ ping: 1 })',
      'db.orders.aggregate([{ $out: "copy" }])',
      'db.orders.aggregate([{ $lookup: { from: "x", pipeline: [{ $merge: "y" }], as: "z" } }])',
      'db.users.find({ $where: "this.a > 1" })',
      'db.users.find({ "$where": "1" })',
      'db.users.find({ $expr: { $function: { body: "function(){}", args: [], lang: "js" } } })',
      'db.getName.constructor("return process")()',
      'db.constructor.find()',
      'db.users.find().forEach(d => d)',
      'const x = 1; db.users.find()',
      'db.users.find(x)',
      'db["users"].find()',
      'db.users.find({ [k]: 1 })',
      'db.users.find({ a: (() => 1)() })',
      'db.users.find().map(String)',
      'db.users?.find()',
      'db.users.find({}).toArray().then(console.log)',
      'process.exit()',
      'db.users.find(',
      '',
    ])
      assert.ok(!mongoOnlyReads(s), s);
  });
});

describe('fitResponse', () => {
  it('corta linhas do fim quando a resposta passa do tamanho', () => {
    const rows = Array.from({ length: 1000 }, (_, i) => [i, 'x'.repeat(50)]);
    const text = fitResponse({ results: [{ columns: [{ name: 'a', type: 'int' }], rows, rowCount: 1000, truncated: false, durationMs: 1 }] }, 10_000);
    assert.ok(text.length <= 10_000);
    const out = JSON.parse(text) as { results: Array<{ rows: unknown[]; truncated: boolean }>; note: string };
    assert.ok(out.results[0]!.rows.length > 0 && out.results[0]!.rows.length < 1000);
    assert.equal(out.results[0]!.truncated, true);
    assert.match(out.note, /cut/);
  });
});

// ---- de ponta a ponta: gerenciador + ferramentas + HTTP + cliente do SDK ---------------------------------------------------

const dir = mkdtempSync(join(tmpdir(), 'dbaser-mcp-'));
const dbFile = join(dir, 'loja.db');
const store = new MemoryStore();
/** SQLite cuja checagem de texto deixa passar tudo: prova que o modo só leitura da sessão (PRAGMA query_only) barra a escrita. */
const leaky: DriverFactory = { ...sqliteFactory, kind: 'sqlite-leaky', isReadOnly: () => true };
const manager = new ConnectionManager(store, [...builtinFactories, leaky]);
let shop: ConnectionConfig;
let hidden: ConnectionConfig;
let leakyConn: ConnectionConfig;
let duck: ConnectionConfig;
const runs: McpRunInfo[] = [];
let answer = false;
const asked: string[][] = [];
/** As conexões no modo automático. */
const autoIds = new Set<string>();
const locks = new Map<string, Promise<unknown>>();

const host: McpHost = {
  shared: () => [shop, leakyConn, duck],
  get: (id) => manager.get(id),
  factoryFor: (kind) => manager.factoryFor(kind),
  connected: (id) => manager.status(id) === 'connected',
  session<T>(id: string, fn: (driver: Driver) => Promise<T>) {
    // como na extensão: o DuckDB (sessão única) usa a sessão principal
    const run = (locks.get(id) ?? Promise.resolve()).catch(() => undefined).then(async () => fn(await manager.driver(id, manager.singleSession(id) ? undefined : 'mcp')));
    locks.set(id, run.catch(() => undefined));
    return run;
  },
  async confirm(_c, statements) {
    asked.push(statements);
    return answer;
  },
  autoApprove: (id) => autoIds.has(id.split('#')[0]!),
  maxRows: () => 50,
  onRun: (info) => runs.push(info),
};

let server: RunningMcpServer;
const TOKEN = 'token-de-teste-123';

before(async () => {
  shop = await manager.add({ name: 'Loja', kind: 'sqlite', options: { path: dbFile } });
  hidden = await manager.add({ name: 'Secreta', kind: 'sqlite', options: { path: join(dir, 'secreta.db') } });
  leakyConn = await manager.add({ name: 'Vazada', kind: 'sqlite-leaky', options: { path: dbFile } });
  duck = await manager.add({ name: 'Pato', kind: 'duckdb', options: { path: ':memory:' } });
  const dd = await manager.driver(duck.id);
  await dd.execute('create table t (id int)');
  await dd.execute('insert into t values (1), (2)');
  const d = await manager.driver(shop.id);
  await d.execute('create table produtos (id integer primary key, nome text not null, preco real)');
  await d.execute("insert into produtos (nome, preco) values ('caneta', 2.5), ('caderno', 12)");
  server = await startMcpHttpServer({
    port: 0,
    token: TOKEN,
    info: { name: 'dbaser-test', version: '0.0.0' },
    instructions: MCP_INSTRUCTIONS,
    tools: () => MCP_TOOLS,
    call: (name, args, signal) => callMcpTool(host, name, args, signal),
  });
});
after(async () => {
  await server?.close();
  await manager.disposeAll();
  rmSync(dir, { recursive: true, force: true });
});

async function connectClient(token = TOKEN): Promise<Client> {
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}
const textOf = (r: Awaited<ReturnType<Client['callTool']>>) => (r.content as Array<{ type: string; text: string }>)[0]!.text;

describe('ConnectionManager: sessões paralelas', () => {
  it('a sessão do MCP é outra, não muda o status da conexão e fecha junto com ela', async () => {
    const statuses: string[] = [];
    const sub = manager.onDidChangeStatus((id) => statuses.push(id));
    const main = await manager.driver(shop.id);
    const lane = await manager.driver(shop.id, 'mcp');
    assert.notEqual(main, lane);
    assert.equal(await manager.driver(shop.id, 'mcp'), lane);
    assert.deepEqual(statuses, []); // a principal já estava aberta; a paralela não avisa
    await manager.disconnect(shop.id);
    assert.equal(manager.status(shop.id), 'disconnected');
    assert.notEqual(await manager.driver(shop.id, 'mcp'), lane); // a paralela fechou junto: reabre
    sub.dispose();
  });
  it('DuckDB é sessão única', () => {
    const duck = { id: 'x', name: 'd', kind: 'duckdb', options: {} };
    store.configs.push(duck);
    const m = new ConnectionManager(store, builtinFactories);
    assert.equal(m.singleSession('x'), true);
    assert.equal(m.singleSession(shop.id), false);
    store.configs.pop();
  });
});

describe('servidor HTTP', () => {
  it('sem token, token errado, Host estranho, GET e outro caminho são recusados', async () => {
    const post = (headers: Record<string, string>, path = '/mcp', method = 'POST') =>
      fetch(`http://127.0.0.1:${server.port}${path}`, { method, headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers }, ...(method === 'POST' ? { body: '{}' } : {}) });
    assert.equal((await post({})).status, 401);
    assert.equal((await post({ Authorization: 'Bearer outro' })).status, 401);
    // o fetch não deixa trocar o Host: pedido cru, como o navegador faria com um domínio apontado para 127.0.0.1
    const rebound = await new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: server.port, path: '/mcp', method: 'POST', headers: { Host: `evil.example:${server.port}`, Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end('{}');
    });
    assert.equal(rebound, 403);
    assert.equal((await post({ Authorization: `Bearer ${TOKEN}` }, '/mcp', 'GET')).status, 405);
    assert.equal((await post({ Authorization: `Bearer ${TOKEN}` }, '/outro')).status, 404);
    await assert.rejects(connectClient('errado'));
  });

  it('lista as ferramentas e as instruções', async () => {
    const client = await connectClient();
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ['describe_table', 'explain', 'export_query', 'list_connections', 'list_objects', 'run_query']);
    assert.match(client.getInstructions() ?? '', /list_connections/);
    await client.close();
  });

  it('list_connections mostra só as conexões liberadas', async () => {
    const client = await connectClient();
    const out = JSON.parse(textOf(await client.callTool({ name: 'list_connections', arguments: {} }))) as { connections: Array<{ name: string; language: string }> };
    assert.deepEqual(out.connections.map((c) => c.name), ['Loja', 'Vazada', 'Pato']);
    assert.equal(out.connections[0]!.language, 'SQL');
    const denied = await client.callTool({ name: 'run_query', arguments: { connection: hidden.id, query: 'select 1' } });
    assert.equal(denied.isError, true);
    assert.match(textOf(denied), /not shared/);
    await client.close();
  });

  it('list_objects e describe_table', async () => {
    const client = await connectClient();
    const objects = JSON.parse(textOf(await client.callTool({ name: 'list_objects', arguments: { connection: 'loja' } }))) as { items: Array<{ name: string; kind: string; path: string[] }> };
    const table = objects.items.find((i) => i.name === 'produtos');
    assert.ok(table, JSON.stringify(objects));
    const described = JSON.parse(textOf(await client.callTool({ name: 'describe_table', arguments: { connection: shop.id, path: table.path, ddl: true } }))) as {
      columns: Array<{ name: string; primaryKey?: boolean; nullable: boolean }>;
      ddl: string;
    };
    assert.deepEqual(described.columns.map((c) => c.name), ['id', 'nome', 'preco']);
    assert.equal(described.columns[0]!.primaryKey, true);
    assert.equal(described.columns[1]!.nullable, false);
    assert.match(described.ddl, /CREATE TABLE/i);
    await client.close();
  });

  it('leitura roda sem perguntar, com o teto de linhas', async () => {
    asked.length = 0;
    const client = await connectClient();
    const r = await client.callTool({ name: 'run_query', arguments: { connection: 'Loja', query: 'select nome, preco from produtos order by id; select count(*) as n from produtos', max_rows: 1 } });
    assert.equal(r.isError, undefined, textOf(r));
    const out = JSON.parse(textOf(r)) as { results: Array<{ rows: unknown[][]; truncated: boolean }> };
    assert.deepEqual(out.results[0]!.rows, [['caneta', 2.5]]);
    assert.equal(out.results[0]!.truncated, true);
    assert.deepEqual(out.results[1]!.rows, [[2]]);
    assert.deepEqual(asked, []);
    assert.equal(runs.at(-1)?.write, false);
    await client.close();
  });

  it('escrita pergunta; recusada, nada roda', async () => {
    asked.length = 0;
    answer = false;
    const client = await connectClient();
    const r = await client.callTool({ name: 'run_query', arguments: { connection: 'Loja', query: "select 1; insert into produtos (nome) values ('borracha')" } });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /did not approve/);
    assert.deepEqual(asked, [['select 1', "insert into produtos (nome) values ('borracha')"]]);
    const count = await manager.driver(shop.id).then((d) => d.execute('select count(*) from produtos'));
    assert.deepEqual(count.rows, [[2]]);
    await client.close();
  });

  it('escrita aprovada roda, e depois a sessão volta a só ler', async () => {
    answer = true;
    const client = await connectClient();
    const r = await client.callTool({ name: 'run_query', arguments: { connection: 'Loja', query: "insert into produtos (nome) values ('borracha')" } });
    assert.equal(r.isError, undefined, textOf(r));
    assert.equal((JSON.parse(textOf(r)) as { approvedByUser: boolean }).approvedByUser, true);
    assert.equal(runs.at(-1)?.write, true);
    const lane = await manager.driver(shop.id, 'mcp');
    assert.deepEqual((await lane.execute('pragma query_only')).rows, [[1]]);
    answer = false;
    await client.close();
  });

  it('se a checagem de texto falhar, o modo só leitura do banco barra a escrita', async () => {
    asked.length = 0;
    const client = await connectClient();
    const r = await client.callTool({ name: 'run_query', arguments: { connection: 'Vazada', query: "insert into produtos (nome) values ('vazou')" } });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /readonly|read-only|query_only/i);
    assert.deepEqual(asked, []);
    const count = await manager.driver(shop.id).then((d) => d.execute("select count(*) from produtos where nome = 'vazou'"));
    assert.deepEqual(count.rows, [[0]]);
    await client.close();
  });

  it('explain aceita um comando só', async () => {
    const client = await connectClient();
    const ok = await client.callTool({ name: 'explain', arguments: { connection: 'Loja', query: 'select * from produtos where id = 1' } });
    assert.equal(ok.isError, undefined, textOf(ok));
    const two = await client.callTool({ name: 'explain', arguments: { connection: 'Loja', query: 'select 1; select 2' } });
    assert.equal(two.isError, true);
    await client.close();
  });

  it('com uma transação do agente aberta, até leitura pergunta, até ela terminar', async () => {
    const client = await connectClient();
    const q = (query: string) => client.callTool({ name: 'run_query', arguments: { connection: 'Loja', query } });
    asked.length = 0;
    answer = true;
    const begin = await q("begin; insert into produtos (nome) values ('pendente')");
    assert.equal(begin.isError, undefined, textOf(begin));
    asked.length = 0;
    answer = false;
    const read = await q('select count(*) from produtos');
    assert.ok(read.isError && /did not approve/.test(textOf(read)), textOf(read));
    assert.deepEqual(asked, [['select count(*) from produtos']]);
    answer = true;
    const rollback = await q('rollback');
    assert.equal(rollback.isError, undefined, textOf(rollback));
    asked.length = 0;
    const after = await q("select count(*) from produtos where nome = 'pendente'");
    assert.equal(after.isError, undefined, textOf(after));
    assert.deepEqual((JSON.parse(textOf(after)) as { results: Array<{ rows: unknown[][] }> }).results[0]!.rows, [[0]]);
    assert.deepEqual(asked, []); // fechada a transação, leitura volta a rodar sem perguntar
    answer = false;
    await client.close();
  });

  it('explain não vira EXPLAIN ANALYZE (que executa) e, para o que não é leitura, pergunta', async () => {
    asked.length = 0;
    answer = false;
    const client = await connectClient();
    const count = async () => (await manager.driver(duck.id)).execute('select count(*) from t').then((r) => Number(r.rows[0]![0]));
    // no DuckDB não há modo só leitura de sessão: sem a recusa, "EXPLAIN ANALYZE DELETE" apagaria as linhas
    for (const query of ['analyze delete from t', '/* x */ ANALYZE delete from t', '(analyze) delete from t', 'explain analyze delete from t']) {
      const r = await client.callTool({ name: 'explain', arguments: { connection: 'Pato', query } });
      assert.ok(r.isError && /without EXPLAIN/.test(textOf(r)), `${query}: ${textOf(r)}`);
    }
    assert.equal(await count(), 2);
    assert.deepEqual(asked, []);
    const write = await client.callTool({ name: 'explain', arguments: { connection: 'Pato', query: 'delete from t' } });
    assert.ok(write.isError && /did not approve/.test(textOf(write)), textOf(write));
    assert.deepEqual(asked, [['delete from t']]);
    const read = await client.callTool({ name: 'explain', arguments: { connection: 'Pato', query: 'select * from t where id = 1' } });
    assert.equal(read.isError, undefined, textOf(read));
    assert.equal(await count(), 2);
    await client.close();
  });

  it('modo automático: escrita roda sem perguntar só naquela conexão, e desligado volta a perguntar', async () => {
    const client = await connectClient();
    const run = (connection: string, query: string) => client.callTool({ name: 'run_query', arguments: { connection, query } });
    const approvals = async () => (JSON.parse(textOf(await client.callTool({ name: 'list_connections', arguments: {} }))) as { connections: Array<{ name: string; approval: string }> }).connections.map((c) => [c.name, c.approval]);
    asked.length = 0;
    answer = false; // se perguntasse, seria recusado
    assert.deepEqual(await approvals(), [['Loja', 'ask'], ['Vazada', 'ask'], ['Pato', 'ask']]);
    autoIds.add(shop.id);
    try {
      assert.deepEqual(await approvals(), [['Loja', 'auto'], ['Vazada', 'ask'], ['Pato', 'ask']]);
      const write = await run('Loja', "insert into produtos (nome) values ('automática'); select count(*) from produtos where nome = 'automática'");
      assert.equal(write.isError, undefined, textOf(write));
      const out = JSON.parse(textOf(write)) as { autoMode?: boolean; approvedByUser?: boolean; results: Array<{ rows?: unknown[][] }> };
      assert.deepEqual([out.autoMode, out.approvedByUser, out.results[1]!.rows], [true, undefined, [[1]]]);
      assert.deepEqual([runs.at(-1)?.write, runs.at(-1)?.auto], [true, true]);
      // depois da escrita a sessão volta a só ler, e uma leitura não conta como automática
      assert.deepEqual((await (await manager.driver(shop.id, 'mcp')).execute('pragma query_only')).rows, [[1]]);
      const read = await run('Loja', 'select 1');
      assert.equal((JSON.parse(textOf(read)) as { autoMode?: boolean }).autoMode, undefined);
      assert.deepEqual([runs.at(-1)?.write, runs.at(-1)?.auto], [false, undefined]);
      // transação deixada aberta: nada pergunta, e ela continua aberta entre os comandos
      for (const query of ["begin; delete from produtos where nome = 'automática'", 'select count(*) from produtos', 'rollback']) {
        const r = await run('Loja', query);
        assert.equal(r.isError, undefined, `${query}: ${textOf(r)}`);
      }
      const plan = await client.callTool({ name: 'explain', arguments: { connection: 'Loja', query: 'delete from produtos' } });
      assert.equal(plan.isError, undefined, textOf(plan));
      assert.deepEqual(asked, []);
      const other = await run('Pato', 'delete from t');
      assert.ok(other.isError && /did not approve/.test(textOf(other)), textOf(other));
      assert.deepEqual(asked, [['delete from t']]);
    } finally {
      autoIds.clear();
    }
    const after = await run('Loja', "delete from produtos where nome = 'automática'");
    assert.ok(after.isError && /did not approve/.test(textOf(after)), textOf(after));
    const left = await manager.driver(shop.id).then((d) => d.execute("select count(*) from produtos where nome = 'automática'"));
    assert.deepEqual(left.rows, [[1]]); // o rollback desfez o delete, e o de agora foi recusado
    await client.close();
  });

  it('modo automático desligado enquanto o comando esperava a vez: ele volta a pedir aprovação', async () => {
    asked.length = 0;
    answer = false;
    autoIds.add(shop.id);
    let free!: () => void;
    const busy = host.session(shop.id, () => new Promise<void>((resolve) => (free = resolve)));
    const waiting = callMcpTool(host, 'run_query', { connection: 'Loja', query: 'delete from produtos' });
    await new Promise((r) => setTimeout(r, 50));
    autoIds.clear();
    free();
    await busy;
    const r = await waiting;
    assert.ok(r.isError && /did not approve/.test(r.text), r.text);
    assert.deepEqual(asked, [['delete from produtos']]);
  });

  it('ferramenta desconhecida e argumentos faltando viram erro, não derrubam o servidor', async () => {
    const r = await callMcpTool(host, 'nao_existe', {});
    assert.equal(r.isError, true);
    const client = await connectClient();
    const missing = await client.callTool({ name: 'run_query', arguments: { connection: 'Loja' } });
    assert.equal(missing.isError, true);
    await client.close();
  });
});
