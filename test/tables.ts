// Aba de dados contra bancos reais: tableInfo (colunas, PK, FKs de ida e de volta), leitura paginada/filtrada/ordenada e
// edição transacional (UPDATE/INSERT/DELETE pela chave primária). PostgreSQL, MySQL e SQL Server precisam dos contêineres
// (npm run test:db); SQLite e DuckDB rodam em processo.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ConnectionManager } from '../src/core/connections';
import { applyChanges, buildSelect, readOnlyReason, type ChangeSet } from '../src/core/table';
import type { Driver, JsonValue, QueryResult, Secrets, TableInfo } from '../src/core/types';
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
  /** Caminho de uma tabela no formato do driver. */
  path(t: string): string[];
  /** A tabela filho numera o id sozinha (serial/identity/auto_increment/INTEGER PRIMARY KEY). */
  autoId: boolean;
  hasJson: boolean;
}

const tmp = mkdtempSync(join(tmpdir(), 'dbaser-tables-'));

const SPECS: Spec[] = [
  {
    title: 'PostgreSQL',
    kind: 'postgres',
    port: Number(process.env.DBASER_TEST_PG_PORT ?? 55432),
    options: () => ({ host: '127.0.0.1', port: process.env.DBASER_TEST_PG_PORT ?? '55432', user: 'postgres', database: 'dbaser', ssl: 'prefer' }),
    secrets: { password: 'dbaser' },
    setup: [
      'DROP SCHEMA IF EXISTS dbaser_e CASCADE',
      'CREATE SCHEMA dbaser_e',
      'CREATE TABLE dbaser_e.pai(id bigint PRIMARY KEY, nome text NOT NULL)',
      'CREATE TABLE dbaser_e.filho(id serial PRIMARY KEY, pai_id bigint REFERENCES dbaser_e.pai(id), texto text, valor numeric(10,2), ativo boolean, quando timestamptz, dados jsonb, nasc date)',
      'CREATE TABLE dbaser_e.composta(a int, b varchar(20), v text, PRIMARY KEY (a, b))',
      'CREATE TABLE dbaser_e.semchave(x int)',
      'CREATE VIEW dbaser_e.v AS SELECT * FROM dbaser_e.filho',
    ],
    teardown: ['DROP SCHEMA IF EXISTS dbaser_e CASCADE'],
    path: (t) => ['dbaser_e', t],
    autoId: true,
    hasJson: true,
  },
  {
    title: 'MySQL',
    kind: 'mysql',
    port: Number(process.env.DBASER_TEST_MYSQL_PORT ?? 53306),
    options: () => ({ host: '127.0.0.1', port: process.env.DBASER_TEST_MYSQL_PORT ?? '53306', user: 'root', ssl: 'prefer' }),
    secrets: { password: 'dbaser' },
    setup: [
      'DROP DATABASE IF EXISTS dbaser_e',
      'CREATE DATABASE dbaser_e',
      'CREATE TABLE dbaser_e.pai(id BIGINT PRIMARY KEY, nome TEXT NOT NULL)',
      'CREATE TABLE dbaser_e.filho(id INT AUTO_INCREMENT PRIMARY KEY, pai_id BIGINT, texto TEXT, valor DECIMAL(10,2), ativo TINYINT(1), quando DATETIME, dados JSON, nasc DATE, FOREIGN KEY (pai_id) REFERENCES dbaser_e.pai(id))',
      'CREATE TABLE dbaser_e.composta(a INT, b VARCHAR(20), v TEXT, PRIMARY KEY (a, b))',
      'CREATE TABLE dbaser_e.semchave(x INT)',
      'CREATE VIEW dbaser_e.v AS SELECT * FROM dbaser_e.filho',
    ],
    teardown: ['DROP DATABASE IF EXISTS dbaser_e'],
    path: (t) => ['dbaser_e', t],
    autoId: true,
    hasJson: true,
  },
  {
    title: 'SQL Server',
    kind: 'mssql',
    port: Number(process.env.DBASER_TEST_MSSQL_PORT ?? 51433),
    options: () => ({ host: '127.0.0.1', port: process.env.DBASER_TEST_MSSQL_PORT ?? '51433', user: 'sa', ssl: 'prefer' }),
    secrets: { password: 'Dbaser#2026pw' },
    setup: [
      "IF DB_ID('dbaser_e') IS NOT NULL BEGIN ALTER DATABASE dbaser_e SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE dbaser_e END",
      'CREATE DATABASE dbaser_e',
      'USE dbaser_e',
      'CREATE TABLE dbo.pai(id BIGINT PRIMARY KEY, nome NVARCHAR(100) NOT NULL)',
      'CREATE TABLE dbo.filho(id INT IDENTITY PRIMARY KEY, pai_id BIGINT REFERENCES dbo.pai(id), texto NVARCHAR(MAX), valor DECIMAL(10,2), ativo BIT, quando DATETIME2, dados NVARCHAR(MAX), nasc DATE, versao ROWVERSION)',
      'CREATE TABLE dbo.composta(a INT, b VARCHAR(20), v NVARCHAR(100), PRIMARY KEY (a, b))',
      'CREATE TABLE dbo.semchave(x INT)',
      'CREATE VIEW dbo.v AS SELECT id, pai_id, texto FROM dbo.filho',
    ],
    teardown: ['USE master', "IF DB_ID('dbaser_e') IS NOT NULL BEGIN ALTER DATABASE dbaser_e SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE dbaser_e END"],
    path: (t) => ['dbaser_e', 'dbo', t],
    autoId: true,
    hasJson: true,
  },
  {
    title: 'SQLite',
    kind: 'sqlite',
    options: () => ({ path: join(tmp, 'e.sqlite') }),
    setup: [
      'PRAGMA foreign_keys = ON',
      'CREATE TABLE pai(id INTEGER PRIMARY KEY, nome TEXT NOT NULL)',
      'CREATE TABLE filho(id INTEGER PRIMARY KEY, pai_id INTEGER REFERENCES pai(id), texto TEXT, valor DECIMAL(10,2), ativo BOOLEAN, quando TIMESTAMP, dados TEXT, nasc DATE)',
      'CREATE TABLE composta(a INTEGER, b VARCHAR(20), v TEXT, PRIMARY KEY (a, b))',
      'CREATE TABLE semchave(x INTEGER)',
      'CREATE VIEW v AS SELECT * FROM filho',
    ],
    teardown: [],
    path: (t) => [t],
    autoId: true,
    hasJson: true,
  },
  {
    title: 'DuckDB',
    kind: 'duckdb',
    options: () => ({ path: join(tmp, 'dados.duckdb') }),
    setup: [
      'CREATE SCHEMA e',
      'CREATE TABLE e.pai(id BIGINT PRIMARY KEY, nome VARCHAR NOT NULL)',
      'CREATE SEQUENCE e.seq',
      "CREATE TABLE e.filho(id INTEGER PRIMARY KEY DEFAULT nextval('e.seq'), pai_id BIGINT REFERENCES e.pai(id), texto VARCHAR, valor DECIMAL(10,2), ativo BOOLEAN, quando TIMESTAMP, dados VARCHAR, nasc DATE)",
      'CREATE TABLE e.composta(a INTEGER, b VARCHAR, v VARCHAR, PRIMARY KEY (a, b))',
      'CREATE TABLE e.semchave(x INTEGER)',
      'CREATE VIEW e.v AS SELECT * FROM e.filho',
    ],
    teardown: [],
    path: (t) => ['e', t],
    autoId: true,
    hasJson: true,
  },
];

const colIdx = (r: QueryResult, name: string) => r.columns.findIndex((c) => c.name === name);
const cell = (r: QueryResult, row: number, name: string): JsonValue => r.rows[row]![colIdx(r, name)]!;

for (const spec of SPECS) {
  describe(`${spec.title}: aba de dados`, async () => {
    if (spec.port !== undefined && !(await reachable(spec.port))) {
      it(`pulado: ${spec.title} não responde na porta ${spec.port} (rode "npm run test:db")`, { skip: true }, () => undefined);
      return;
    }

    const mgr = new ConnectionManager(new MemoryStore(), builtinFactories);
    let driver!: Driver;
    const info = (t: string) => driver.tableInfo!({ kind: 'table', path: spec.path(t) });
    const dialect = () => driver.dialect!;
    const select = async (t: string, extra: { filter?: string; sort?: { column: string; desc: boolean }[]; page?: number; pageSize?: number } = {}) => {
      const i = await info(t);
      const sql = buildSelect(i, { page: extra.page ?? 0, pageSize: extra.pageSize ?? 50, filter: extra.filter, sort: extra.sort }, dialect());
      return driver.execute(sql, { maxRows: (extra.pageSize ?? 50) + 1 });
    };
    const apply = async (t: string, changes: Partial<ChangeSet>) =>
      applyChanges(driver, await info(t), { updates: [], inserts: [], deletes: [], ...changes });
    const count = async (t: string) => Number(cell(await driver.execute(`SELECT count(*) AS n FROM ${dialect().table(spec.path(t))}`), 0, 'n'));

    before(async () => {
      const c = await mgr.add({ name: spec.title, kind: spec.kind, options: spec.options(), secrets: spec.secrets });
      driver = await mgr.driver(c.id);
      for (const sql of spec.setup) await driver.execute(sql);
    });
    after(async () => {
      try {
        for (const sql of spec.teardown) await driver.execute(sql);
      } finally {
        await mgr.disposeAll();
        if (spec.kind === 'duckdb') rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('tableInfo: colunas, chave primária e chave estrangeira', async () => {
      const i = await info('filho');
      assert.deepEqual(i.path, spec.path('filho'));
      assert.deepEqual(i.primaryKey, ['id']);
      const names = i.columns.map((c) => c.name);
      for (const n of ['id', 'pai_id', 'texto', 'valor', 'ativo', 'quando', 'nasc']) assert.ok(names.includes(n), `coluna ${n}`);
      assert.equal(i.columns.find((c) => c.name === 'id')!.primaryKey, true);
      assert.equal(i.columns.find((c) => c.name === 'id')!.auto, true, 'id numera sozinho');
      assert.equal(i.columns.find((c) => c.name === 'texto')!.nullable, true);
      assert.equal(readOnlyReason(i), undefined);
      assert.equal(i.foreignKeys.length, 1);
      const fk = i.foreignKeys[0]!;
      assert.deepEqual(fk.columns, ['pai_id']);
      assert.deepEqual(fk.refColumns, ['id']);
      assert.equal(fk.refPath.at(-1), 'pai');
      assert.deepEqual(fk.refPath, spec.path('pai'));
    });

    it('tableInfo: chaves que apontam para a tabela (incoming)', async () => {
      const i = await info('pai');
      assert.equal(i.incoming.length, 1);
      assert.deepEqual(i.incoming[0]!.path, spec.path('filho'));
      assert.deepEqual(i.incoming[0]!.columns, ['pai_id']);
      assert.deepEqual(i.incoming[0]!.refColumns, ['id']);
      assert.equal(i.foreignKeys.length, 0);
    });

    it('tableInfo: chave primária composta, sem chave e view', async () => {
      assert.deepEqual((await info('composta')).primaryKey, ['a', 'b']);
      assert.match(readOnlyReason(await info('semchave'))!, /primary key/);
      assert.match(readOnlyReason(await info('v'))!, /Views/);
    });

    it('tableInfo: tabela inexistente dá erro claro', async () => {
      await assert.rejects(() => driver.tableInfo!({ kind: 'table', path: spec.path('nao_existe') }), /not found/i);
    });

    it('INSERT: valores de vários tipos, aspas, barra invertida e inteiro de 64 bits sem perda', async () => {
      await apply('pai', {
        inserts: [
          { id: '9007199254740993', nome: "O'Brien \\ ção 😀" },
          { id: 2, nome: 'Zé' },
        ],
      });
      const r = await select('pai');
      assert.equal(r.rowCount, 2);
      assert.equal(String(cell(r, 1, 'id')), '9007199254740993');
      assert.equal(cell(r, 1, 'nome'), "O'Brien \\ ção 😀");
    });

    it('INSERT: tipos (decimal, booleano, data, timestamp, JSON) e linha só com padrões', async () => {
      await apply('filho', {
        inserts: [
          { pai_id: '9007199254740993', texto: 'a', valor: '10.50', ativo: true, quando: '2024-02-29 12:00:00', nasc: '1990-05-17', dados: '{"a":[1,2]}' },
          { pai_id: 2, texto: null },
          {},
        ],
      });
      const r = await select('filho');
      assert.equal(r.rowCount, 3);
      assert.equal(Number(cell(r, 0, 'valor')), 10.5);
      assert.ok([true, 1, '1'].includes(cell(r, 0, 'ativo') as never), `ativo=${String(cell(r, 0, 'ativo'))}`);
      assert.match(String(cell(r, 0, 'nasc')), /^1990-05-17/);
      assert.match(String(cell(r, 0, 'quando')), /^2024-02-29/);
      assert.equal(cell(r, 1, 'texto'), null);
      assert.equal(cell(r, 2, 'pai_id'), null);
      assert.ok(cell(r, 2, 'id') !== null, 'id numerado pelo banco');
    });

    it('UPDATE: vários campos, NULL, e a chave de 64 bits no WHERE', async () => {
      const first = await select('filho');
      const id = cell(first, 0, 'id');
      await apply('filho', { updates: [{ key: { id }, set: { texto: "novo 'texto'", valor: null, ativo: false } }] });
      const r = await select('filho');
      assert.equal(cell(r, 0, 'texto'), "novo 'texto'");
      assert.equal(cell(r, 0, 'valor'), null);
      assert.ok([false, 0, '0'].includes(cell(r, 0, 'ativo') as never));
      // a linha do pai com id > 2^53: o WHERE tem que achar exatamente ela
      await apply('pai', { updates: [{ key: { id: '9007199254740993' }, set: { nome: 'Pai grande' } }] });
      const pais = await select('pai');
      assert.equal(cell(pais, 1, 'nome'), 'Pai grande');
      assert.equal(cell(pais, 0, 'nome'), 'Zé', 'o outro pai não foi tocado');
    });

    it('UPDATE com o mesmo valor que já estava não é tomado por "linha inexistente"', async () => {
      const atual = cell(await select('pai'), 0, 'nome');
      await apply('pai', { updates: [{ key: { id: 2 }, set: { nome: atual } }] });
    });

    it('UPDATE de parte da chave composta e DELETE', async () => {
      await apply('composta', { inserts: [{ a: 1, b: 'x', v: 'um' }, { a: 1, b: 'y', v: 'dois' }, { a: 2, b: 'x', v: 'tres' }] });
      await apply('composta', { updates: [{ key: { a: 1, b: 'x' }, set: { v: 'um' } }] });
      let r = await select('composta');
      assert.deepEqual(r.rows.map((x) => x[colIdx(r, 'v')]), ['um', 'dois', 'tres']);
      await apply('composta', { deletes: [{ key: { a: 1, b: 'y' } }] });
      r = await select('composta');
      assert.deepEqual(r.rows.map((x) => x[colIdx(r, 'v')]), ['um', 'tres']);
    });

    it('é atômico: um comando que falha (FK) desfaz os que vieram antes', async () => {
      const before = await count('filho');
      await assert.rejects(
        () => apply('filho', { inserts: [{ pai_id: 2, texto: 'entra?' }, { pai_id: 424242, texto: 'viola a FK' }] }),
        /Change 2 of 2/,
      );
      assert.equal(await count('filho'), before, 'a primeira inserção foi desfeita');
      // e a sessão continua utilizável (a transação não ficou aberta)
      await apply('filho', { inserts: [{ pai_id: 2, texto: 'depois' }] });
      assert.equal(await count('filho'), before + 1);
    });

    it('UPDATE/DELETE de linha que não existe mais: erro e nada é gravado', async () => {
      const before = await select('pai');
      await assert.rejects(
        () => apply('pai', { updates: [{ key: { id: 2 }, set: { nome: 'mudou' } }, { key: { id: 777 }, set: { nome: 'fantasma' } }] }),
        /no longer exists/,
      );
      await assert.rejects(() => apply('pai', { deletes: [{ key: { id: 777 } }] }), /no longer exists/);
      assert.deepEqual((await select('pai')).rows, before.rows, 'o primeiro UPDATE foi desfeito junto');
    });

    it('recusa editar tabela sem chave primária e view', async () => {
      await assert.rejects(() => apply('semchave', { inserts: [{ x: 1 }] }), /primary key/);
      await assert.rejects(() => apply('v', { inserts: [{ texto: 'x' }] }), /Views/);
    });

    it('paginação: uma linha a mais indica próxima página; ordem estável pela chave', async () => {
      await apply('composta', { inserts: [{ a: 3, b: 'x', v: 'q' }, { a: 4, b: 'x', v: 'r' }, { a: 5, b: 'x', v: 's' }] }); // total 5
      const p0 = await select('composta', { page: 0, pageSize: 2 });
      const p1 = await select('composta', { page: 1, pageSize: 2 });
      const p2 = await select('composta', { page: 2, pageSize: 2 });
      assert.deepEqual([p0.rowCount, p1.rowCount, p2.rowCount], [3, 3, 1], 'pageSize+1 enquanto há próxima');
      const vs = [p0, p1, p2].flatMap((p, n) => p.rows.slice(0, n === 2 ? 1 : 2).map((x) => x[colIdx(p, 'v')]));
      assert.deepEqual(vs, ['um', 'tres', 'q', 'r', 's']);
    });

    it('ordenar no servidor (asc/desc, mais de uma coluna) e coluna inexistente é ignorada', async () => {
      const desc = await select('composta', { sort: [{ column: 'v', desc: true }] });
      assert.deepEqual(desc.rows.map((x) => x[colIdx(desc, 'v')]), ['um', 'tres', 's', 'r', 'q']);
      const two = await select('composta', { sort: [{ column: 'b', desc: false }, { column: 'a', desc: true }] });
      assert.deepEqual(two.rows.map((x) => x[colIdx(two, 'a')]).map(Number), [5, 4, 3, 2, 1]);
      const ignored = await select('composta', { sort: [{ column: 'inexistente', desc: true }] });
      assert.deepEqual(ignored.rows.map((x) => Number(x[colIdx(ignored, 'a')])), [1, 2, 3, 4, 5], 'cai na ordem da chave');
    });

    it('filtro no servidor: condição livre, com comentário no fim, e erro do banco chega inteiro', async () => {
      const f = await select('composta', { filter: `${dialect().quote('a')} >= 3 AND ${dialect().quote('v')} <> 'r'` });
      assert.deepEqual(f.rows.map((x) => x[colIdx(f, 'v')]), ['q', 's']);
      const c = await select('composta', { filter: `${dialect().quote('a')} = 1 -- só a 1;` });
      assert.equal(c.rowCount, 1);
      await assert.rejects(() => select('composta', { filter: 'coluna_que_nao_existe = 1' }), /coluna_que_nao_existe|column|Invalid|não existe|Referenced/i);
      assert.equal((await select('composta', { filter: 'a = 999' })).rowCount, 0);
    });

    it('a sessão fica íntegra depois de tudo (consulta comum funciona)', async () => {
      assert.equal(Number(cell(await driver.execute('SELECT 1 AS um'), 0, 'um')), 1);
    });
  });
}
