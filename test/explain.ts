// EXPLAIN contra bancos reais: o plano vem em texto, o comando explicado NÃO executa, e quem não tem ANALYZE recusa.
// PostgreSQL, MySQL e SQL Server precisam dos contêineres (npm run test:db); SQLite e DuckDB rodam em processo.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { ConnectionManager } from '../src/core/connections';
import type { Secrets } from '../src/core/types';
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
  table: string;
  /** O plano estimado de `SELECT * FROM t WHERE id = 1` deve casar com isto. */
  plan: RegExp;
  /** O plano com ANALYZE (se suportado) deve casar com isto. */
  analyze?: RegExp;
}

const tmp = mkdtempSync(join(tmpdir(), 'dbaser-explain-'));

const SPECS: Spec[] = [
  {
    title: 'PostgreSQL',
    kind: 'postgres',
    port: Number(process.env.DBASER_TEST_PG_PORT ?? 55432),
    options: () => ({ host: '127.0.0.1', port: process.env.DBASER_TEST_PG_PORT ?? '55432', user: 'postgres', database: 'dbaser', ssl: 'prefer' }),
    secrets: { password: 'dbaser' },
    setup: ['DROP SCHEMA IF EXISTS dbaser_x CASCADE', 'CREATE SCHEMA dbaser_x', 'CREATE TABLE dbaser_x.t(id int PRIMARY KEY, v text)', "INSERT INTO dbaser_x.t VALUES (1, 'a'), (2, 'b'), (3, 'c')"],
    teardown: ['DROP SCHEMA IF EXISTS dbaser_x CASCADE'],
    table: 'dbaser_x.t',
    plan: /(Seq Scan|Index Scan|Bitmap)/,
    analyze: /Execution Time/,
  },
  {
    title: 'MySQL',
    kind: 'mysql',
    port: Number(process.env.DBASER_TEST_MYSQL_PORT ?? 53306),
    options: () => ({ host: '127.0.0.1', port: process.env.DBASER_TEST_MYSQL_PORT ?? '53306', user: 'root', ssl: 'prefer' }),
    secrets: { password: 'dbaser' },
    setup: ['DROP DATABASE IF EXISTS dbaser_x', 'CREATE DATABASE dbaser_x', 'CREATE TABLE dbaser_x.t(id INT PRIMARY KEY, v TEXT)', "INSERT INTO dbaser_x.t VALUES (1, 'a'), (2, 'b'), (3, 'c')"],
    teardown: ['DROP DATABASE IF EXISTS dbaser_x'],
    table: 'dbaser_x.t',
    plan: /(Rows fetched|Single-row|Table scan|index|const)/i,
    analyze: /actual time/i,
  },
  {
    title: 'SQL Server',
    kind: 'mssql',
    port: Number(process.env.DBASER_TEST_MSSQL_PORT ?? 51433),
    options: () => ({ host: '127.0.0.1', port: process.env.DBASER_TEST_MSSQL_PORT ?? '51433', user: 'sa', ssl: 'prefer' }),
    secrets: { password: 'Dbaser#2026pw' },
    setup: [
      "IF DB_ID('dbaser_x') IS NOT NULL BEGIN ALTER DATABASE dbaser_x SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE dbaser_x END",
      'CREATE DATABASE dbaser_x',
      'USE dbaser_x',
      'CREATE TABLE dbo.t(id INT PRIMARY KEY, v NVARCHAR(10))',
      "INSERT INTO dbo.t VALUES (1, 'a'), (2, 'b'), (3, 'c')",
    ],
    teardown: ['USE master', "IF DB_ID('dbaser_x') IS NOT NULL BEGIN ALTER DATABASE dbaser_x SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE dbaser_x END"],
    table: 'dbo.t',
    plan: /(Clustered Index (Seek|Scan)|Table Scan|Index Seek)/i,
  },
  {
    title: 'SQLite',
    kind: 'sqlite',
    options: () => ({ path: join(tmp, 'x.sqlite') }),
    setup: ['CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)', "INSERT INTO t VALUES (1, 'a'), (2, 'b'), (3, 'c')"],
    teardown: [],
    table: 't',
    plan: /^QUERY PLAN\n[|`]--SEARCH t USING INTEGER PRIMARY KEY/,
  },
  {
    title: 'DuckDB',
    kind: 'duckdb',
    options: () => ({ path: join(tmp, 'x.duckdb') }),
    setup: ['CREATE TABLE t(id INTEGER PRIMARY KEY, v VARCHAR)', "INSERT INTO t VALUES (1, 'a'), (2, 'b'), (3, 'c')"],
    teardown: [],
    table: 't',
    plan: /(Seq Scan|SEQ_SCAN)/i,
    analyze: /(Total Time|SEQ_SCAN)/,
  },
];

for (const spec of SPECS) {
  describe(`${spec.title}: plano de execução`, async () => {
    if (spec.port && !(await reachable(spec.port))) {
      it(`pulado: ${spec.title} não responde na porta ${spec.port} (rode "npm run test:db")`, { skip: true }, () => undefined);
      return;
    }
    const mgr = new ConnectionManager(new MemoryStore(), builtinFactories);
    const id = (await mgr.add({ name: spec.title, kind: spec.kind, options: spec.options(), ...(spec.secrets ? { secrets: spec.secrets } : {}) })).id;
    const driver = await mgr.driver(id);
    for (const sql of spec.setup) await driver.execute(sql);
    after(async () => {
      try {
        for (const sql of spec.teardown) await driver.execute(sql);
      } finally {
        await mgr.disposeAll();
      }
    });
    const count = async () => Number((await driver.execute(`SELECT count(*) AS n FROM ${spec.table}`)).rows[0]![0]);

    it('plano estimado em texto', async () => {
      const text = await driver.explain!(`SELECT * FROM ${spec.table} WHERE id = 1`, { analyze: false });
      assert.match(text, spec.plan, text);
      assert.ok(text.length > 10);
    });

    it('explicar um DELETE NÃO executa o comando', async () => {
      const before = await count();
      const text = await driver.explain!(`DELETE FROM ${spec.table} WHERE id = 1`, { analyze: false });
      assert.ok(text.length > 5);
      assert.equal(await count(), before);
    });

    it('a sessão volta ao normal depois do plano (SQL Server liga SHOWPLAN só durante o pedido)', async () => {
      await driver.explain!(`SELECT * FROM ${spec.table}`, { analyze: false });
      const r = await driver.execute(`SELECT id FROM ${spec.table} ORDER BY id`);
      assert.deepEqual(r.rows.map((x) => Number(x[0])), [1, 2, 3]);
    });

    it('comando inválido: o erro do banco chega', async () => {
      await assert.rejects(driver.explain!('SELEC nada FRM x', { analyze: false }));
      await driver.execute(`SELECT 1`); // e a sessão continua utilizável (inclusive o SHOWPLAN desligado)
      assert.equal(await count(), 3);
    });

    if (spec.analyze) {
      it('ANALYZE traz os tempos reais', async () => {
        const text = await driver.explain!(`SELECT * FROM ${spec.table} WHERE id = 1`, { analyze: true });
        assert.match(text, spec.analyze!, text);
      });
    } else {
      it('ANALYZE não suportado: recusa com mensagem clara', async () => {
        await assert.rejects(driver.explain!(`SELECT * FROM ${spec.table}`, { analyze: true }), /only shows the estimated plan/);
      });
    }
  });
}
