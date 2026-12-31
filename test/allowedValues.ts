// Lista de valores permitidos (ENUM e CHECK em lista) lida de bancos reais: `tableInfo().columns[].values` e, no MongoDB, as
// colunas da aba de dados (`records.read`). Além de conferir a lista, grava CADA valor listado (o banco tem de aceitar todos)
// e um valor de fora (o banco tem de recusar): a lista mostrada é a que o banco valida. PostgreSQL, MySQL, SQL Server e
// MongoDB precisam dos contêineres (npm run test:db); SQLite e DuckDB rodam em processo.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ConnectionManager } from '../src/core/connections';
import { applyChanges } from '../src/core/table';
import type { Driver, NodeRef, Secrets, TableInfo } from '../src/core/types';
import { builtinFactories } from '../src/drivers';
import { MemoryStore, reachable } from './helpers';

interface Spec {
  title: string;
  kind: string;
  port?: number;
  options: () => Record<string, string>;
  secrets?: Secrets;
  setup: string[];
  teardown: string[];
  path: string[];
  /** coluna → lista esperada (undefined = sem lista: texto livre). */
  expected: Record<string, string[] | undefined>;
  /** Uma coluna com CHECK em lista e um valor de fora dela (o banco recusa). */
  reject: [string, string];
}

const tmp = mkdtempSync(join(tmpdir(), 'dbaser-allowed-'));

const SPECS: Spec[] = [
  {
    title: 'PostgreSQL',
    kind: 'postgres',
    port: Number(process.env.DBASER_TEST_PG_PORT ?? 55432),
    options: () => ({ host: '127.0.0.1', port: process.env.DBASER_TEST_PG_PORT ?? '55432', user: 'postgres', database: 'dbaser', ssl: 'prefer' }),
    secrets: { password: 'dbaser' },
    setup: [
      'DROP SCHEMA IF EXISTS dbaser_av CASCADE',
      'CREATE SCHEMA dbaser_av',
      "CREATE TYPE dbaser_av.humor AS ENUM ('triste', 'ok', 'it''s')",
      "CREATE DOMAIN dbaser_av.nivel AS text CHECK (VALUE IN ('baixo', 'alto'))",
      "CREATE DOMAIN dbaser_av.humor_bom AS dbaser_av.humor CHECK (VALUE <> 'triste')",
      `CREATE TABLE dbaser_av.t (id int PRIMARY KEY, humor dbaser_av.humor, nivel dbaser_av.nivel, bom dbaser_av.humor_bom,
        status varchar(10) NOT NULL DEFAULT 'novo' CHECK (status IN ('novo', 'pago', 'enviado')), prio int CHECK (prio IN (1, 2, 3)),
        x text CHECK (x = 'q' OR x = 'r' OR x IS NULL), y text, livre text CHECK (length(livre) < 50),
        CONSTRAINT ck_y CHECK (y IN ('k', 'j', 'w') AND id > 0), CONSTRAINT ck_y2 CHECK (y IN ('k', 'j', 'z')))`,
      "INSERT INTO dbaser_av.t (id, status) VALUES (1, 'novo')",
    ],
    teardown: ['DROP SCHEMA IF EXISTS dbaser_av CASCADE'],
    path: ['dbaser_av', 't'],
    expected: {
      id: undefined, humor: ['triste', 'ok', "it's"], nivel: ['baixo', 'alto'],
      bom: ['triste', 'ok', "it's"], // o CHECK do domínio (<>) não é lista: fica a do enum (o banco recusa 'triste' na gravação)
      status: ['novo', 'pago', 'enviado'], prio: ['1', '2', '3'], x: ['q', 'r'], y: ['k', 'j'] /* interseção dos dois CHECK */, livre: undefined,
    },
    reject: ['status', 'zzz'],
  },
  {
    title: 'MySQL',
    kind: 'mysql',
    port: Number(process.env.DBASER_TEST_MYSQL_PORT ?? 53306),
    options: () => ({ host: '127.0.0.1', port: process.env.DBASER_TEST_MYSQL_PORT ?? '53306', user: 'root', ssl: 'prefer' }),
    secrets: { password: 'dbaser' },
    setup: [
      'DROP DATABASE IF EXISTS dbaser_av',
      'CREATE DATABASE dbaser_av',
      `CREATE TABLE dbaser_av.t (id INT PRIMARY KEY, humor ENUM('triste', 'ok', 'it''s', 'a\\\\b'),
        status VARCHAR(10) NOT NULL DEFAULT 'novo' CHECK (status IN ('novo', 'pago', 'enviado')), prio INT CHECK (prio IN (1, 2, 3)),
        x VARCHAR(5), CONSTRAINT ck_x CHECK (x = 'q' OR x = 'r'), solto VARCHAR(5) CHECK (solto IN ('z')) NOT ENFORCED,
        livre VARCHAR(50) CHECK (CHAR_LENGTH(livre) < 50), grupo SET('a', 'b'), nome VARCHAR(10) CHECK (nome IN ('it''s', 'b')))`,
      "INSERT INTO dbaser_av.t (id, status) VALUES (1, 'novo')",
    ],
    teardown: ['DROP DATABASE IF EXISTS dbaser_av'],
    path: ['dbaser_av', 't'],
    expected: {
      id: undefined, humor: ['triste', 'ok', "it's", 'a\\b'], status: ['novo', 'pago', 'enviado'], prio: ['1', '2', '3'], x: ['q', 'r'],
      solto: undefined, livre: undefined, grupo: undefined, nome: ["it's", 'b'],
    },
    reject: ['status', 'zzz'],
  },
  {
    title: 'SQL Server',
    kind: 'mssql',
    port: Number(process.env.DBASER_TEST_MSSQL_PORT ?? 51433),
    options: () => ({ host: '127.0.0.1', port: process.env.DBASER_TEST_MSSQL_PORT ?? '51433', user: 'sa', ssl: 'prefer' }),
    secrets: { password: 'Dbaser#2026pw' },
    setup: [
      "IF DB_ID('dbaser_av') IS NOT NULL BEGIN ALTER DATABASE dbaser_av SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE dbaser_av END",
      'CREATE DATABASE dbaser_av',
      'USE dbaser_av',
      `CREATE TABLE dbo.t (id INT PRIMARY KEY, status VARCHAR(10) NOT NULL CHECK (status IN ('novo', 'pago', 'enviado')),
        prio INT CHECK (prio IN (1, 2, 3)), nome NVARCHAR(10) CHECK (nome IN (N'it''s', N'b')), y VARCHAR(5),
        CONSTRAINT ck_y CHECK (y IN ('k', 'j') AND id > 0), desl VARCHAR(5) CONSTRAINT ck_desl CHECK (desl IN ('z')), livre VARCHAR(50) CHECK (LEN(livre) < 50))`,
      'ALTER TABLE dbo.t NOCHECK CONSTRAINT ck_desl',
      "INSERT INTO dbo.t (id, status) VALUES (1, 'novo')",
    ],
    teardown: ['USE master', "IF DB_ID('dbaser_av') IS NOT NULL BEGIN ALTER DATABASE dbaser_av SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE dbaser_av END"],
    path: ['dbaser_av', 'dbo', 't'],
    // o SQL Server guarda IN (...) invertido: a lista volta à ordem escrita
    expected: { id: undefined, status: ['novo', 'pago', 'enviado'], prio: ['1', '2', '3'], nome: ["it's", 'b'], y: ['k', 'j'], desl: undefined, livre: undefined },
    reject: ['status', 'zzz'],
  },
  {
    title: 'SQLite',
    kind: 'sqlite',
    options: () => ({ path: join(tmp, 'av.sqlite') }),
    setup: [
      `CREATE TABLE t (id INTEGER PRIMARY KEY, status TEXT NOT NULL DEFAULT 'novo' CHECK (status IN ('novo', 'pago', 'enviado')),
        "Prio" INTEGER CHECK ("Prio" IN (1, 2, 3)), [tipo] TEXT, livre TEXT CHECK (length(livre) < 50),
        CONSTRAINT ck_tipo CHECK (tipo = 'a' OR tipo = 'b' OR tipo IS NULL))`,
      "INSERT INTO t (id, status) VALUES (1, 'novo')",
    ],
    teardown: [],
    path: ['t'],
    expected: { id: undefined, status: ['novo', 'pago', 'enviado'], Prio: ['1', '2', '3'], tipo: ['a', 'b'], livre: undefined },
    reject: ['status', 'zzz'],
  },
  {
    title: 'DuckDB',
    kind: 'duckdb',
    options: () => ({ path: join(tmp, 'av.duckdb') }),
    setup: [
      "CREATE TYPE humor AS ENUM ('triste', 'ok', 'it''s')",
      `CREATE TABLE main.t (id INTEGER PRIMARY KEY, humor humor, cor ENUM('azul', 'verde'), status VARCHAR CHECK (status IN ('novo', 'pago')),
        prio INTEGER CHECK (prio = 1 OR prio = 2), livre VARCHAR CHECK (length(livre) < 50))`,
      "INSERT INTO main.t (id, status) VALUES (1, 'novo')",
    ],
    teardown: [],
    path: ['main', 't'],
    expected: { id: undefined, humor: ['triste', 'ok', "it's"], cor: ['azul', 'verde'], status: ['novo', 'pago'], prio: ['1', '2'], livre: undefined },
    reject: ['status', 'zzz'],
  },
];

for (const spec of SPECS) {
  describe(`${spec.title}: valores permitidos das colunas`, async () => {
    if (spec.port !== undefined && !(await reachable(spec.port))) {
      it(`pulado: ${spec.title} não responde na porta ${spec.port} (rode "npm run test:db")`, { skip: true }, () => undefined);
      return;
    }
    const mgr = new ConnectionManager(new MemoryStore(), builtinFactories);
    let driver!: Driver;
    let info!: TableInfo;

    before(async () => {
      const c = await mgr.add({ name: spec.title, kind: spec.kind, options: spec.options(), secrets: spec.secrets });
      driver = await mgr.driver(c.id);
      for (const sql of spec.setup) await driver.execute(sql);
      info = await driver.tableInfo!({ kind: 'table', path: spec.path });
    });
    after(async () => {
      try {
        for (const sql of spec.teardown) await driver.execute(sql);
      } finally {
        await mgr.disposeAll();
      }
    });

    it('tableInfo: a lista de cada coluna (ENUM, CHECK em lista; nada para o resto)', () => {
      const got = Object.fromEntries(info.columns.map((c) => [c.name, c.values]));
      assert.deepEqual(got, spec.expected);
    });

    it('o banco aceita cada valor da lista', async () => {
      for (const [column, values] of Object.entries(spec.expected)) {
        for (const v of values ?? []) {
          if (spec.kind === 'postgres' && column === 'bom' && v === 'triste') continue; // o CHECK do domínio (não é lista) recusa
          await applyChanges(driver, info, { updates: [{ key: { id: 1 }, set: { [column]: v } }], inserts: [], deletes: [] }).catch((e: Error) => {
            throw new Error(`${column} = ${JSON.stringify(v)}: ${e.message}`);
          });
        }
      }
    });

    it('e recusa um valor de fora (a restrição existe de verdade)', async () => {
      const [column, bad] = spec.reject;
      await assert.rejects(applyChanges(driver, info, { updates: [{ key: { id: 1 }, set: { [column]: bad } }], inserts: [], deletes: [] }));
    });
  });
}

const MONGO_PORT = Number(process.env.DBASER_TEST_MONGO_PORT ?? 57017);
describe('MongoDB: valores permitidos pelo validador da coleção', async () => {
  if (!(await reachable(MONGO_PORT))) {
    it(`pulado: MongoDB não responde na porta ${MONGO_PORT} (rode "npm run test:db")`, { skip: true }, () => undefined);
    return;
  }
  const mgr = new ConnectionManager(new MemoryStore(), builtinFactories);
  let d!: Driver;
  const uri = `mongodb://root:dbaser@127.0.0.1:${MONGO_PORT}/?authSource=admin&directConnection=true`;
  const coll: NodeRef = { kind: 'collection', path: ['dbaser_av', 'pedidos'] };
  const livre: NodeRef = { kind: 'collection', path: ['dbaser_av', 'livre'] };

  before(async () => {
    const id = (await mgr.add({ name: 'mongo', kind: 'mongodb', options: { database: 'dbaser_av' }, secrets: { uri } })).id;
    d = await mgr.driver(id);
    await d.execute('db.getSiblingDB("dbaser_av").dropDatabase()');
    await d.execute(`db.getSiblingDB("dbaser_av").createCollection("pedidos", { validator: {
      $jsonSchema: { bsonType: "object", properties: { status: { bsonType: "string", enum: ["novo", "pago", "enviado"] }, nivel: { enum: [1, 2] } } },
      $and: [{ canal: { $in: ["web", "loja"] } }]
    } })`);
    await d.execute('db.getSiblingDB("dbaser_av").pedidos.insertOne({ status: "novo", nivel: 1, canal: "web", nota: "x" })');
    await d.execute('db.getSiblingDB("dbaser_av").livre.insertOne({ status: "qualquer" })');
  });
  after(async () => {
    try {
      await d.execute('db.getSiblingDB("dbaser_av").dropDatabase()');
    } finally {
      await mgr.disposeAll();
    }
  });

  it('as colunas da aba de dados trazem a lista ($jsonSchema enum e $in); sem validador, nenhuma', async () => {
    const page = await d.records!.read(coll, { filter: '', sort: [], page: 0, pageSize: 50 });
    assert.deepEqual(Object.fromEntries(page.columns.map((c) => [c.name, c.values])), {
      _id: undefined, status: ['novo', 'pago', 'enviado'], nivel: ['1', '2'], canal: ['web', 'loja'], nota: undefined,
    });
    const free = await d.records!.read(livre, { filter: '', sort: [], page: 0, pageSize: 50 });
    assert.equal(free.columns.find((c) => c.name === 'status')!.values, undefined);
  });
});

process.on('exit', () => rmSync(tmp, { recursive: true, force: true }));
