// Dump de banco em SQL: cada motor tem um banco com tipos de dado variados (texto com aspas, barra invertida e quebra de linha, binário,
// datas com fuso e microssegundos, JSON, listas, números grandes, NULL...), chaves compostas, tabela sem chave, identity/serial, view,
// trigger e rotinas. O teste faz o dump, APAGA o original, restaura o script (dividido e executado comando a comando, como o editor do
// DBaser faz) e confere que os dados e o comportamento voltaram iguais. PostgreSQL, MySQL e SQL Server precisam dos contêineres
// (npm run test:db); SQLite e DuckDB rodam em processo.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { ConnectionManager } from '../src/core/connections';
import { dumpFlavor, insertStatements, pageQuery, planTable, cellLiteral } from '../src/core/dump';
import { runDump, DumpCancelled, type DumpOptions, type DumpSummary } from '../src/core/dumper';
import { splitStatements } from '../src/core/sql';
import type { Driver, JsonValue, NodeRef, Secrets } from '../src/core/types';
import { builtinFactories } from '../src/drivers';
import { MemoryStore, reachable } from './helpers';

const tmp = mkdtempSync(join(tmpdir(), 'dbaser-dump-'));

interface Spec {
  title: string;
  kind: string;
  port?: number;
  options: () => Record<string, string>;
  secrets?: Secrets;
  setup: string[];
  teardown: string[];
  /** Escopo do dump (esquema/banco). */
  scope: NodeRef | undefined;
  /** Apaga o que o dump recria (antes de restaurar). */
  wipe: string[];
  /** Consultas nativas (texto de cada coluna, em ordem) que têm que dar o mesmo antes e depois da restauração. */
  checks: Array<{ name: string; sql: string }>;
  /** Trechos que o script tem que conter. */
  expect: RegExp[];
  /** Nome qualificado de uma tabela nas consultas do teste. */
  n: (t: string) => string;
  /** Depois de restaurar: verificações de comportamento do motor. */
  verify?: (d: Driver, n: (t: string) => string) => Promise<void>;
  /** Tabelas (nomes simples) e linhas esperadas. */
  counts: Record<string, number>;
}

const BLOB = 'X\'00FF10AB\'';

const SPECS: Spec[] = [
  {
    title: 'SQLite',
    kind: 'sqlite',
    options: () => ({ path: join(tmp, 'dump.sqlite') }),
    setup: [
      "CREATE TABLE tipos(id INTEGER PRIMARY KEY AUTOINCREMENT, i INTEGER, r REAL, n NUMERIC, t TEXT, b BLOB, d TEXT, j TEXT)",
      `INSERT INTO tipos(i, r, n, t, b, d, j) VALUES (1, 1.5, 12345678901234567890, 'simples', ${BLOB}, '2024-03-01 10:20:30.123', '{"a":[1,2]}')`,
      "INSERT INTO tipos(i, r, n, t, b, d, j) VALUES (NULL, NULL, NULL, NULL, NULL, NULL, NULL)",
      "INSERT INTO tipos(i, r, n, t, b) VALUES (-9223372036854775807, 0.1, -0.5, 'aspas '' e \\ barra' || char(10) || 'segunda linha' || char(9) || 'tab ‘unicode’ 😀 ç', x'')",
      "INSERT INTO tipos(i, r, t) VALUES (3, 1e300, '')",
      'CREATE TABLE pai(id INTEGER PRIMARY KEY, nome TEXT NOT NULL)',
      'CREATE TABLE filho(id INTEGER PRIMARY KEY, pai_id INTEGER REFERENCES pai(id) ON DELETE CASCADE, obs TEXT)',
      "INSERT INTO pai(id, nome) VALUES (1, 'Ana'), (2, 'Bruno'), (3, 'Carla')",
      "INSERT INTO filho(pai_id, obs) VALUES (1, 'a'), (1, 'b'), (3, 'c')",
      'CREATE TABLE itens(a INTEGER, b TEXT, v INTEGER, PRIMARY KEY (a, b))',
      "WITH RECURSIVE s(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM s WHERE x < 40) INSERT INTO itens(a, b, v) SELECT x % 7, 'k' || x, x * 10 FROM s",
      'CREATE TABLE semchave(x INTEGER, y TEXT)',
      "WITH RECURSIVE s(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM s WHERE x < 25) INSERT INTO semchave(x, y) SELECT x, 'linha ' || x FROM s",
      'CREATE INDEX ix_filho_obs ON filho(obs)',
      'CREATE VIEW vw_pai AS SELECT id, nome FROM pai',
      "CREATE TRIGGER tr_filho_ai AFTER INSERT ON filho BEGIN UPDATE filho SET obs = coalesce(obs, 'auto') WHERE id = NEW.id; END",
    ],
    teardown: [],
    scope: undefined,
    wipe: ['DROP VIEW IF EXISTS vw_pai', 'DROP TABLE IF EXISTS filho', 'DROP TABLE IF EXISTS pai', 'DROP TABLE IF EXISTS tipos', 'DROP TABLE IF EXISTS itens', 'DROP TABLE IF EXISTS semchave'],
    checks: [
      { name: 'tipos', sql: 'SELECT id, quote(i), quote(r), quote(n), quote(t), quote(b), quote(d), quote(j) FROM tipos ORDER BY id' },
      { name: 'pai', sql: 'SELECT * FROM pai ORDER BY id' },
      { name: 'filho', sql: 'SELECT * FROM filho ORDER BY id' },
      { name: 'itens', sql: 'SELECT * FROM itens ORDER BY a, b' },
      { name: 'semchave', sql: 'SELECT * FROM semchave ORDER BY x' },
    ],
    expect: [/CREATE TABLE/i, /INSERT INTO "tipos"/, /X'00FF10AB'/, /CREATE VIEW/i, /CREATE TRIGGER/i, /CREATE INDEX/i],
    n: (t) => t,
    counts: { tipos: 4, pai: 3, filho: 3, itens: 40, semchave: 25 },
    verify: async (d) => {
      await d.execute("INSERT INTO filho(pai_id) VALUES (2)");
      assert.deepEqual((await d.execute("SELECT obs FROM filho WHERE pai_id = 2")).rows, [['auto']], 'o trigger voltou');
      const next = (await d.execute("INSERT INTO tipos(i) VALUES (99) RETURNING id")).rows[0]![0];
      assert.equal(Number(next), 5, 'AUTOINCREMENT continua depois do maior id');
      assert.deepEqual((await d.execute("SELECT length(b), hex(b) FROM tipos WHERE id = 1")).rows, [[4, '00FF10AB']], 'binário intacto');
      assert.deepEqual((await d.execute("SELECT length(t), instr(t, char(10)) > 0 FROM tipos WHERE id = 3")).rows[0]![1], 1, 'quebra de linha dentro do texto');
    },
  },
];


SPECS.push(
  {
    title: 'DuckDB',
    kind: 'duckdb',
    options: () => ({ path: join(tmp, 'dump.duckdb') }),
    setup: [
      'CREATE SCHEMA e',
      'CREATE TABLE e.tipos(id INTEGER PRIMARY KEY, bi BIGINT, hi HUGEINT, n DECIMAL(18,3), f DOUBLE, b BOOLEAN, t VARCHAR, d DATE, ts TIMESTAMP, tz TIMESTAMPTZ, tm TIME, u UUID, bl BLOB, l INTEGER[], s STRUCT(a INTEGER, b VARCHAR))',
      "INSERT INTO e.tipos VALUES (1, 9223372036854775807, 170141183460469231731687303715884105727, 123456789012345.678, 1.5e300, true, 'simples', DATE '2024-03-01', TIMESTAMP '2024-03-01 10:20:30.123456', TIMESTAMPTZ '2024-03-01 10:20:30+00', TIME '10:20:30.5', UUID 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', '\\x00\\xFF\\x10\\xAB'::BLOB, [1, NULL, 3], {'a': 1, 'b': 'x y'})",
      'INSERT INTO e.tipos(id) VALUES (2)',
      "INSERT INTO e.tipos(id, t, bi, n, f, l, s) VALUES (3, 'aspas '' e ' || chr(92) || ' barra' || chr(10) || 'linha2' || chr(9) || 'tab ‘uni’ 😀 ç', -9223372036854775807, -0.001, -0.5, [], {'a': NULL, 'b': ''})",
      'CREATE TABLE e.pai(id INTEGER PRIMARY KEY, nome VARCHAR NOT NULL)',
      'CREATE TABLE e.filho(id INTEGER PRIMARY KEY, pai_id INTEGER REFERENCES e.pai(id), obs VARCHAR)',
      "INSERT INTO e.pai VALUES (1, 'Ana'), (2, 'Bruno'), (3, 'Carla')",
      "INSERT INTO e.filho VALUES (1, 1, 'a'), (2, 1, 'b'), (3, 3, 'c')",
      'CREATE TABLE e.itens(a INTEGER, b VARCHAR, v INTEGER, PRIMARY KEY (a, b))',
      "INSERT INTO e.itens SELECT x % 7, 'k' || x, x * 10 FROM range(1, 41) t(x)",
      'CREATE TABLE e.semchave(x INTEGER, y VARCHAR)',
      `INSERT INTO e.semchave SELECT x, 'linha ' || x FROM range(1, 26) t(x)`,
      'CREATE VIEW e.vw_pai AS SELECT id, nome FROM e.pai',
    ],
    teardown: [],
    scope: { kind: 'schema', path: ['e'] },
    wipe: ['DROP VIEW IF EXISTS e.vw_pai', 'DROP TABLE IF EXISTS e.filho', 'DROP TABLE IF EXISTS e.pai', 'DROP TABLE IF EXISTS e.tipos', 'DROP TABLE IF EXISTS e.itens', 'DROP TABLE IF EXISTS e.semchave'],
    checks: [
      { name: 'tipos', sql: 'SELECT id, bi, CAST(hi AS VARCHAR), CAST(n AS VARCHAR), f, b, t, CAST(d AS VARCHAR), CAST(ts AS VARCHAR), CAST(tz AS VARCHAR), CAST(tm AS VARCHAR), CAST(u AS VARCHAR), CAST(bl AS VARCHAR), CAST(l AS VARCHAR), CAST(s AS VARCHAR) FROM e.tipos ORDER BY id' },
      { name: 'pai', sql: 'SELECT * FROM e.pai ORDER BY id' },
      { name: 'filho', sql: 'SELECT * FROM e.filho ORDER BY id' },
      { name: 'itens', sql: 'SELECT * FROM e.itens ORDER BY a, b' },
      { name: 'semchave', sql: 'SELECT * FROM e.semchave ORDER BY x' },
    ],
    expect: [/CREATE SCHEMA IF NOT EXISTS "e"/, /CREATE TABLE/i, /INSERT INTO "e"\."tipos"/, /CREATE VIEW/i],
    n: (t) => `e.${t}`,
    counts: { tipos: 3, pai: 3, filho: 3, itens: 40, semchave: 25 },
    verify: async (d) => {
      assert.deepEqual((await d.execute("SELECT hi::VARCHAR, octet_length(bl)::INTEGER, l FROM e.tipos WHERE id = 1")).rows, [['170141183460469231731687303715884105727', 4, [1, null, 3]]]);
      assert.equal((await d.execute("SELECT bi FROM e.tipos WHERE id = 3")).rows[0]![0], '-9223372036854775807', 'bigint no extremo sem perder precisão');
    },
  },
  {
    title: 'PostgreSQL',
    kind: 'postgres',
    port: Number(process.env.DBASER_TEST_PG_PORT ?? 55432),
    options: () => ({ host: '127.0.0.1', port: process.env.DBASER_TEST_PG_PORT ?? '55432', user: 'postgres', database: 'dbaser', ssl: 'prefer' }),
    secrets: { password: 'dbaser' },
    setup: [
      'DROP SCHEMA IF EXISTS dbaser_dump CASCADE',
      'CREATE SCHEMA dbaser_dump',
      "CREATE TYPE dbaser_dump.humor AS ENUM ('feliz', 'triste', 'com ''aspas''')",
      'CREATE SEQUENCE dbaser_dump.seq_solta START 50',
      "CREATE FUNCTION dbaser_dump.dobro(x int) RETURNS int LANGUAGE sql IMMUTABLE AS 'SELECT x * 2'",
      `CREATE TABLE dbaser_dump.tipos(id serial PRIMARY KEY, i int, bi bigint, n numeric(20,4), f double precision, r real, b boolean, t text, v varchar(30), c char(5),
         d date, ts timestamp, tz timestamptz, tm time, iv interval, u uuid, j json, jb jsonb, ba bytea, arr int[], tarr text[], h dbaser_dump.humor, ip inet, m money, bits bit(8),
         solta int DEFAULT nextval('dbaser_dump.seq_solta'))`,
      `INSERT INTO dbaser_dump.tipos(i, bi, n, f, r, b, t, v, c, d, ts, tz, tm, iv, u, j, jb, ba, arr, tarr, h, ip, m, bits) VALUES
         (1, 9223372036854775807, 1234567890123456.7890, 1.5e300, 0.1, true, 'simples', 'v', 'abc', '2024-03-01', '2024-03-01 10:20:30.123456', '2024-03-01 10:20:30.123456+05:30', '10:20:30.5',
          '1 year 2 mons 3 days 04:05:06', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', '{"a": [1, 2], "b": "xy"}', '{"k": {"z": null}}', decode('deadbeef', 'hex'), '{1,NULL,3}',
          ARRAY['a b', 'c"d', NULL, '{x}'], 'feliz', '192.168.0.1/24', '1234.56', B'10101010')`,
      'INSERT INTO dbaser_dump.tipos(i) VALUES (NULL)',
      `INSERT INTO dbaser_dump.tipos(i, bi, n, f, r, t, ts, tz, iv, u, j, jb, ba, arr, tarr, h, m, d) VALUES
         (-2147483648, -9223372036854775808, -0.0001, 'NaN', -0.5,
          'aspas '' e ' || chr(92) || ' barra' || chr(10) || 'segunda linha' || chr(9) || 'tab ‘uni’ 😀 ç', 'infinity', '1999-12-31 23:59:59.999999+00', '-1 days', gen_random_uuid(),
          '{"emoji": "😀"}', '{"a": "b\\\\c"}', ''::bytea, '{}', ARRAY['a b', 'c"d', NULL, '{x}'], 'com ''aspas''', '-0.01', 'infinity')`,
      "INSERT INTO dbaser_dump.tipos(i, d, ts) VALUES (4, '-infinity', '-infinity')",
      'CREATE TABLE dbaser_dump.pai(id int PRIMARY KEY, nome text NOT NULL)',
      'CREATE TABLE dbaser_dump.filho(id bigint GENERATED ALWAYS AS IDENTITY (START WITH 100) PRIMARY KEY, pai_id int REFERENCES dbaser_dump.pai(id) ON DELETE CASCADE, obs text)',
      "INSERT INTO dbaser_dump.pai VALUES (1, 'Ana'), (2, 'Bruno'), (3, 'Carla')",
      "INSERT INTO dbaser_dump.filho(pai_id, obs) VALUES (1, 'a'), (1, 'b'), (3, 'c')",
      'CREATE TABLE dbaser_dump.itens(a int, b text, v int, PRIMARY KEY (a, b))',
      "INSERT INTO dbaser_dump.itens SELECT g % 7, 'k' || g, g * 10 FROM generate_series(1, 40) g",
      'CREATE TABLE dbaser_dump.semchave(x int, y text)',
      "INSERT INTO dbaser_dump.semchave SELECT g, 'linha ' || g FROM generate_series(1, 25) g",
      'CREATE TABLE dbaser_dump.eventos(id int, d date NOT NULL, dados text) PARTITION BY RANGE (d)',
      "CREATE TABLE dbaser_dump.eventos_2024 PARTITION OF dbaser_dump.eventos FOR VALUES FROM ('2024-01-01') TO ('2025-01-01')",
      "CREATE TABLE dbaser_dump.eventos_2025 PARTITION OF dbaser_dump.eventos FOR VALUES FROM ('2025-01-01') TO ('2026-01-01')",
      "INSERT INTO dbaser_dump.eventos SELECT g, DATE '2024-01-01' + (g * 30), 'e' || g FROM generate_series(1, 20) g",
      'CREATE INDEX ix_filho_obs ON dbaser_dump.filho (obs)',
      'CREATE VIEW dbaser_dump.vw_pai AS SELECT id, nome FROM dbaser_dump.pai',
      "CREATE FUNCTION dbaser_dump.trg_obs() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.obs := coalesce(NEW.obs, 'auto'); RETURN NEW; END $$",
      'CREATE TRIGGER tr_filho_bi BEFORE INSERT ON dbaser_dump.filho FOR EACH ROW EXECUTE FUNCTION dbaser_dump.trg_obs()',
    ],
    teardown: ['DROP SCHEMA IF EXISTS dbaser_dump CASCADE'],
    scope: { kind: 'schema', path: ['dbaser_dump'] },
    wipe: ['DROP SCHEMA dbaser_dump CASCADE'],
    checks: [
      {
        name: 'tipos',
        sql: `SELECT id, i, bi, n::text, f::text, r::text, b, t, v, c, d::text, ts::text, tz::text, tm::text, iv::text, u::text, j::text, jb::text, encode(ba, 'hex'), arr::text, tarr::text,
                h::text, ip::text, m::text, bits::text, solta FROM dbaser_dump.tipos ORDER BY id`,
      },
      { name: 'pai', sql: 'SELECT * FROM dbaser_dump.pai ORDER BY id' },
      { name: 'filho', sql: 'SELECT * FROM dbaser_dump.filho ORDER BY id' },
      { name: 'itens', sql: 'SELECT * FROM dbaser_dump.itens ORDER BY a, b' },
      { name: 'semchave', sql: 'SELECT * FROM dbaser_dump.semchave ORDER BY x' },
      { name: 'eventos', sql: 'SELECT * FROM dbaser_dump.eventos ORDER BY id' },
    ],
    expect: [
      /CREATE SCHEMA IF NOT EXISTS "dbaser_dump"/, /CREATE TYPE "dbaser_dump"\."humor" AS ENUM/, /CREATE SEQUENCE "dbaser_dump"\."seq_solta"/, /CREATE OR REPLACE FUNCTION dbaser_dump\.dobro/,
      /OVERRIDING SYSTEM VALUE VALUES/, /setval\(pg_get_serial_sequence\('"dbaser_dump"\."tipos"', 'id'\)/, /PARTITION OF/, /CREATE TRIGGER tr_filho_bi/, /CREATE INDEX ix_filho_obs/, /E'/,
    ],
    n: (t) => `dbaser_dump.${t}`,
    counts: { tipos: 4, pai: 3, filho: 3, itens: 40, semchave: 25, eventos: 20 },
    verify: async (d) => {
      const one = async (sql: string) => (await d.execute(sql)).rows[0]!;
      assert.equal(Number((await one('SELECT dbaser_dump.dobro(21)'))[0]), 42, 'função voltou');
      assert.equal(Number((await one('INSERT INTO dbaser_dump.tipos(i) VALUES (7) RETURNING id'))[0]), 5, 'serial continua depois do maior id');
      const ident = await one('INSERT INTO dbaser_dump.filho(pai_id) VALUES (2) RETURNING id, obs');
      assert.deepEqual([Number(ident[0]), ident[1]], [103, 'auto'], JSON.stringify(ident) + ' ' + 'identity continua depois do maior id, e o trigger (que veio depois dos dados) funciona');
      assert.equal(Number((await one("SELECT nextval('dbaser_dump.seq_solta')"))[0]), 55, 'sequência solta continua do último valor (4 linhas usaram 50..53, mais a do INSERT acima = 54)');
      assert.deepEqual((await one('SELECT (SELECT count(*) FROM ONLY dbaser_dump.eventos_2024), (SELECT count(*) FROM ONLY dbaser_dump.eventos_2025), (SELECT count(*) FROM dbaser_dump.eventos)')).map(Number), [12, 8, 20], 'partições com as linhas certas e sem duplicar');
      assert.deepEqual(await one("SELECT t, h::text FROM dbaser_dump.tipos WHERE id = 3"), ["aspas ' e \\ barra\nsegunda linha\ttab ‘uni’ 😀 ç", "com 'aspas'"]);
    },
  },
);

SPECS.push(
  {
    title: 'MySQL',
    kind: 'mysql',
    port: Number(process.env.DBASER_TEST_MYSQL_PORT ?? 53306),
    options: () => ({ host: '127.0.0.1', port: process.env.DBASER_TEST_MYSQL_PORT ?? '53306', user: 'root', ssl: 'prefer' }),
    secrets: { password: 'dbaser' },
    setup: [
      'DROP DATABASE IF EXISTS dbaser_dump',
      'CREATE DATABASE dbaser_dump CHARACTER SET utf8mb4',
      `CREATE TABLE dbaser_dump.tipos(id INT AUTO_INCREMENT PRIMARY KEY, ti TINYINT, bi BIGINT UNSIGNED, n DECIMAL(20,4), f DOUBLE, fl FLOAT, b BOOLEAN, t TEXT, v VARCHAR(30), c CHAR(5),
         d DATE, dt DATETIME(6), ts TIMESTAMP NULL, tm TIME(3), y YEAR, j JSON, bl BLOB, vb VARBINARY(20), bt BIT(8), e ENUM('a', 'b c'), s SET('x', 'y'), g POINT)`,
      `INSERT INTO dbaser_dump.tipos(ti, bi, n, f, fl, b, t, v, c, d, dt, ts, tm, y, j, bl, vb, bt, e, s, g) VALUES
         (127, 18446744073709551615, 1234567890123456.7890, 1.5e300, 1.25, true, 'simples', 'v', 'abc', '2024-03-01', '2024-03-01 10:20:30.123456', '2024-03-01 10:20:30', '-12:34:56.789', 2024,
          '{"a": [1, 2], "b": "xy"}', 0x00FF10AB, x'', b'10101010', 'b c', 'x,y', ST_GeomFromText('POINT(1 2)'))`,
      'INSERT INTO dbaser_dump.tipos(ti) VALUES (NULL)',
      `INSERT INTO dbaser_dump.tipos(ti, bi, n, t, bl, j) VALUES (-128, 0, -0.0001,
         CONCAT('aspas '' e ', CHAR(92), ' barra', CHAR(10), 'segunda linha', CHAR(9), 'tab ‘uni’ 😀 ç'), x'', '[]')`,
      'CREATE TABLE dbaser_dump.pai(id INT PRIMARY KEY, nome VARCHAR(50) NOT NULL) ENGINE=InnoDB',
      `CREATE TABLE dbaser_dump.filho(id BIGINT AUTO_INCREMENT PRIMARY KEY, pai_id INT, obs VARCHAR(50), KEY ix_filho_obs (obs),
         CONSTRAINT fk_filho_pai FOREIGN KEY (pai_id) REFERENCES dbaser_dump.pai(id) ON DELETE CASCADE) ENGINE=InnoDB`,
      "INSERT INTO dbaser_dump.pai VALUES (1, 'Ana'), (2, 'Bruno'), (3, 'Carla')",
      "INSERT INTO dbaser_dump.filho(pai_id, obs) VALUES (1, 'a'), (1, 'b'), (3, 'c')",
      'CREATE TABLE dbaser_dump.itens(a INT, b VARCHAR(20), v INT, PRIMARY KEY (a, b))',
      "INSERT INTO dbaser_dump.itens(a, b, v) WITH RECURSIVE s(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM s WHERE x < 40) SELECT x % 7, CONCAT('k', x), x * 10 FROM s",
      'CREATE TABLE dbaser_dump.semchave(x INT, y VARCHAR(30))',
      "INSERT INTO dbaser_dump.semchave(x, y) WITH RECURSIVE s(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM s WHERE x < 25) SELECT x, CONCAT('linha ', x) FROM s",
      'CREATE VIEW dbaser_dump.vw_pai AS SELECT id, nome FROM dbaser_dump.pai',
      "CREATE TRIGGER dbaser_dump.tr_filho_bi BEFORE INSERT ON dbaser_dump.filho FOR EACH ROW BEGIN IF NEW.obs IS NULL THEN SET NEW.obs = 'auto'; END IF; END",
      'CREATE FUNCTION dbaser_dump.dobro(x INT) RETURNS INT DETERMINISTIC RETURN x * 2',
      'CREATE PROCEDURE dbaser_dump.p_soma(IN a INT, IN b INT) BEGIN SELECT a + b AS soma; END',
      'CREATE EVENT dbaser_dump.ev_x ON SCHEDULE EVERY 1 DAY DO SELECT 1',
    ],
    teardown: ['DROP DATABASE IF EXISTS dbaser_dump'],
    scope: { kind: 'schema', path: ['dbaser_dump'] },
    wipe: ['DROP DATABASE dbaser_dump'],
    checks: [
      {
        name: 'tipos',
        sql: `SELECT id, ti, bi, CAST(n AS CHAR), f, fl, b, t, v, c, CAST(d AS CHAR), CAST(dt AS CHAR), CAST(ts AS CHAR), CAST(tm AS CHAR), y, CAST(j AS CHAR), HEX(bl), HEX(vb),
                CAST(bt AS UNSIGNED), e, s, ST_AsText(g) FROM dbaser_dump.tipos ORDER BY id`,
      },
      { name: 'pai', sql: 'SELECT * FROM dbaser_dump.pai ORDER BY id' },
      { name: 'filho', sql: 'SELECT * FROM dbaser_dump.filho ORDER BY id' },
      { name: 'itens', sql: 'SELECT * FROM dbaser_dump.itens ORDER BY a, b' },
      { name: 'semchave', sql: 'SELECT * FROM dbaser_dump.semchave ORDER BY x' },
    ],
    expect: [/CREATE DATABASE IF NOT EXISTS `dbaser_dump`/, /FOREIGN_KEY_CHECKS=0/, /CREATE TABLE/, /INSERT INTO `dbaser_dump`\.`tipos`/, /0x00FF10AB/i, /ST_GeomFromText/, /CREATE .*FUNCTION .*dobro/s, /CREATE .*PROCEDURE .*p_soma/s, /CREATE .*EVENT .*ev_x/s, /CREATE .*TRIGGER/s],
    n: (t) => `dbaser_dump.${t}`,
    counts: { tipos: 3, pai: 3, filho: 3, itens: 40, semchave: 25 },
    verify: async (d) => {
      const one = async (sql: string) => (await d.execute(sql)).rows[0]!;
      assert.equal(Number((await one('SELECT dbaser_dump.dobro(21)'))[0]), 42, 'função voltou');
      assert.deepEqual((await d.execute("SELECT routine_name FROM information_schema.routines WHERE routine_schema = 'dbaser_dump' ORDER BY routine_name")).rows, [['dobro'], ['p_soma']], 'função e procedimento voltaram');
      assert.equal(Number((await one("SELECT count(*) FROM information_schema.events WHERE event_schema = 'dbaser_dump'"))[0]), 1, 'evento voltou');
      await d.execute('INSERT INTO dbaser_dump.tipos(ti) VALUES (1)');
      assert.equal(Number((await one('SELECT max(id) FROM dbaser_dump.tipos'))[0]), 4, 'AUTO_INCREMENT continua depois do maior id');
      await d.execute('INSERT INTO dbaser_dump.filho(pai_id) VALUES (2)');
      assert.equal((await one('SELECT obs FROM dbaser_dump.filho WHERE pai_id = 2'))[0], 'auto', 'o trigger voltou (e depois dos dados)');
      assert.equal((await one('SELECT ST_AsText(g) FROM dbaser_dump.tipos WHERE id = 1'))[0], 'POINT(1 2)');
      assert.deepEqual(await one('SELECT t FROM dbaser_dump.tipos WHERE id = 3'), ["aspas ' e \\ barra\nsegunda linha\ttab ‘uni’ 😀 ç"]);
      assert.equal(Number((await one('SELECT count(*) FROM dbaser_dump.vw_pai'))[0]), 3, 'view voltou');
    },
  },
  {
    title: 'SQL Server',
    kind: 'mssql',
    port: Number(process.env.DBASER_TEST_MSSQL_PORT ?? 51433),
    options: () => ({ host: '127.0.0.1', port: process.env.DBASER_TEST_MSSQL_PORT ?? '51433', user: 'sa', ssl: 'prefer' }),
    secrets: { password: 'Dbaser#2026pw' },
    setup: [
      "IF DB_ID('dbaser_dump') IS NOT NULL BEGIN ALTER DATABASE dbaser_dump SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE dbaser_dump END",
      'CREATE DATABASE dbaser_dump',
      'USE dbaser_dump',
      'CREATE SCHEMA vendas',
      `CREATE TABLE dbo.tipos(id INT IDENTITY(1,1) PRIMARY KEY, i INT, bi BIGINT, n DECIMAL(20,4), f FLOAT, r REAL, m MONEY, b BIT, t NVARCHAR(MAX), v VARCHAR(30), c CHAR(5),
         d DATE, dt DATETIME, dt2 DATETIME2(7), dto DATETIMEOFFSET(3), tm TIME(3), u UNIQUEIDENTIFIER, x XML, vb VARBINARY(MAX))`,
      `INSERT INTO dbo.tipos(i, bi, n, f, r, m, b, t, v, c, d, dt, dt2, dto, tm, u, x, vb) VALUES
         (1, 9223372036854775807, 1234567890123456.7890, 1.5E300, 0.1, 1234.5678, 1, N'simples', 'v', 'abc', '2024-03-01', '2024-03-01T10:20:30.123', '2024-03-01T10:20:30.1234567',
          '2024-03-01T10:20:30.123+05:30', '10:20:30.123', 'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11', N'<a x="1">t</a>', 0x00FF10AB)`,
      'INSERT INTO dbo.tipos(i) VALUES (NULL)',
      `INSERT INTO dbo.tipos(i, bi, n, t, v, vb, m) VALUES (-2147483648, -9223372036854775807, -0.0001,
         N'aspas '' e ' + NCHAR(92) + N' barra' + NCHAR(10) + N'segunda linha' + NCHAR(9) + N'tab ' + NCHAR(8216) + N'uni' + NCHAR(8217) + N' ' + NCHAR(55357) + NCHAR(56832) + N' ç', '', 0x, -0.01)`,
      'CREATE TABLE vendas.pai(id INT PRIMARY KEY, nome NVARCHAR(50) NOT NULL)',
      'CREATE TABLE vendas.filho(id BIGINT IDENTITY(100,1) PRIMARY KEY, pai_id INT NOT NULL CONSTRAINT fk_filho_pai REFERENCES vendas.pai(id) ON DELETE CASCADE, obs NVARCHAR(50) NULL)',
      "INSERT INTO vendas.pai VALUES (1, N'Ana'), (2, N'Bruno'), (3, N'Carla')",
      "INSERT INTO vendas.filho(pai_id, obs) VALUES (1, N'a'), (1, N'b'), (3, N'c')",
      'CREATE TABLE dbo.itens(a INT, b VARCHAR(20), v INT, PRIMARY KEY (a, b))',
      "WITH s(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM s WHERE x < 40) INSERT INTO dbo.itens(a, b, v) SELECT x % 7, 'k' + CAST(x AS VARCHAR(10)), x * 10 FROM s",
      'CREATE TABLE dbo.semchave(x INT, y VARCHAR(30))',
      "WITH s(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM s WHERE x < 25) INSERT INTO dbo.semchave(x, y) SELECT x, 'linha ' + CAST(x AS VARCHAR(10)) FROM s",
      'CREATE INDEX ix_filho_obs ON vendas.filho(obs)',
      'CREATE VIEW dbo.vw_pai AS SELECT id, nome FROM vendas.pai',
      "CREATE TRIGGER vendas.tr_filho_i ON vendas.filho AFTER INSERT AS BEGIN SET NOCOUNT ON; UPDATE f SET obs = N'auto' FROM vendas.filho f JOIN inserted i ON i.id = f.id WHERE f.obs IS NULL; END",
      'CREATE PROCEDURE dbo.p_soma @a INT, @b INT AS SELECT @a + @b AS soma',
      'CREATE FUNCTION dbo.dobro(@x INT) RETURNS INT AS BEGIN RETURN @x * 2 END',
    ],
    teardown: ['USE master', "IF DB_ID('dbaser_dump') IS NOT NULL BEGIN ALTER DATABASE dbaser_dump SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE dbaser_dump END"],
    scope: { kind: 'database', path: ['dbaser_dump'] },
    wipe: ['DROP VIEW dbo.vw_pai', 'DROP TABLE vendas.filho', 'DROP TABLE vendas.pai', 'DROP TABLE dbo.tipos', 'DROP TABLE dbo.itens', 'DROP TABLE dbo.semchave', 'DROP PROCEDURE dbo.p_soma', 'DROP FUNCTION dbo.dobro'],
    checks: [
      {
        name: 'tipos',
        sql: `SELECT id, i, bi, CAST(n AS varchar(40)), CONVERT(varchar(40), f, 3), CONVERT(varchar(40), r, 3), CONVERT(varchar(40), m, 2), b, t, v, c, CONVERT(varchar(30), d, 126),
                CONVERT(varchar(40), dt, 126), CONVERT(varchar(40), dt2, 126), CAST(dto AS varchar(40)), CONVERT(varchar(30), tm, 126), CAST(u AS varchar(36)), CAST(x AS nvarchar(max)),
                CONVERT(varchar(max), vb, 1) FROM dbo.tipos ORDER BY id`,
      },
      { name: 'pai', sql: 'SELECT * FROM vendas.pai ORDER BY id' },
      { name: 'filho', sql: 'SELECT * FROM vendas.filho ORDER BY id' },
      { name: 'itens', sql: 'SELECT * FROM dbo.itens ORDER BY a, b' },
      { name: 'semchave', sql: 'SELECT * FROM dbo.semchave ORDER BY x' },
    ],
    expect: [/IF SCHEMA_ID\(N'vendas'\) IS NULL EXEC/, /SET IDENTITY_INSERT \[dbo\]\.\[tipos\] ON\nGO/, /SET IDENTITY_INSERT \[vendas\]\.\[filho\] OFF/, /INSERT INTO \[vendas\]\.\[pai\]/, /\nGO\n/, /CREATE PROCEDURE/i, /CREATE FUNCTION/i, /CREATE TRIGGER/i, /0x00FF10AB/i],
    n: (t) => ({ tipos: 'dbo.tipos', pai: 'vendas.pai', filho: 'vendas.filho', itens: 'dbo.itens', semchave: 'dbo.semchave' } as Record<string, string>)[t] ?? t,
    counts: { tipos: 3, pai: 3, filho: 3, itens: 40, semchave: 25 },
    verify: async (d) => {
      const one = async (sql: string) => (await d.execute(sql)).rows[0]!;
      assert.equal(Number((await one('SELECT dbo.dobro(21)'))[0]), 42, 'função voltou');
      assert.equal(Number((await one('EXEC dbo.p_soma 1, 2'))[0]), 3, 'procedimento voltou');
      assert.equal(Number((await one('INSERT INTO dbo.tipos(i) OUTPUT inserted.id VALUES (7)'))[0]), 4, 'IDENTITY continua depois do maior id');
      await d.execute('INSERT INTO vendas.filho(pai_id) VALUES (2)');
      assert.deepEqual(await one('SELECT id, obs FROM vendas.filho WHERE pai_id = 2').then((r) => [Number(r[0]), r[1]]), [103, 'auto'], 'IDENTITY e trigger voltaram');
      assert.equal(Number((await one('SELECT count(*) FROM dbo.vw_pai'))[0]), 3, 'view voltou');
      assert.deepEqual(await one('SELECT t FROM dbo.tipos WHERE id = 3'), ["aspas ' e \\ barra\nsegunda linha\ttab ‘uni’ 😀 ç"]);
    },
  },
);

// ---------------------------------------------------------------------------------------------------------------------

async function run(driver: Driver, script: string): Promise<void> {
  for (const s of splitStatements(script, driver.splitOptions ?? {})) {
    const text = s.text.trim();
    if (!text || /^(--[^\n]*\n?)+$/.test(text)) continue;
    try {
      await driver.execute(text);
    } catch (e) {
      throw new Error(`${e instanceof Error ? e.message : String(e)}\n--- comando:\n${text.slice(0, 3000)}`);
    }
  }
}

const baseOptions: DumpOptions = { structure: true, data: true, programmable: true, drop: false, triggers: true, permissions: false, pageSize: 7, rowsPerInsert: 3 };

const only = process.env.DBASER_DUMP_ONLY?.toLowerCase();
for (const spec of SPECS) {
  if (only && !spec.title.toLowerCase().includes(only)) continue;
  describe(`${spec.title}: dump em SQL`, async () => {
    if (spec.port && !(await reachable(spec.port))) {
      it(`pulado: ${spec.title} não responde na porta ${spec.port} (rode "npm run test:db")`, { skip: true }, () => undefined);
      return;
    }
    const mgr = new ConnectionManager(new MemoryStore(), builtinFactories);
    const id = (await mgr.add({ name: spec.title, kind: spec.kind, options: spec.options(), ...(spec.secrets ? { secrets: spec.secrets } : {}) })).id;
    const driver = await mgr.driver(id);
    for (const sql of spec.setup) {
      try {
        await driver.execute(sql);
      } catch (e) {
        await mgr.disposeAll();
        throw new Error(`falhou ao preparar ${spec.title}: ${e instanceof Error ? e.message : String(e)}
${sql.slice(0, 300)}`);
      }
    }
    after(async () => {
      try {
        for (const sql of spec.teardown) await driver.execute(sql);
      } finally {
        await mgr.disposeAll();
      }
    });

    const dump = async (options: Partial<DumpOptions> = {}): Promise<{ script: string; summary: DumpSummary }> => {
      let script = '';
      const summary = await runDump(driver, spec.kind, { ...baseOptions, scope: spec.scope, ...options }, (c) => void (script += c));
      return { script, summary };
    };
    const snapshot = async () => {
      const out: Record<string, JsonValue[][]> = {};
      for (const c of spec.checks) out[c.name] = (await driver.execute(c.sql)).rows as JsonValue[][];
      return out;
    };

    it('o script tem estrutura, dados, view, trigger e índices; as páginas e os INSERTs respeitam os limites', async () => {
      const { script, summary } = await dump();
      for (const re of spec.expect) assert.match(script, re, `faltou ${re}\n${script.slice(0, 3000)}`);
      assert.equal(summary.warnings.length, 0, summary.warnings.join('\n'));
      for (const [t, n] of Object.entries(spec.counts)) assert.equal(summary.dataTables > 0 && n > 0, true, t);
      assert.equal(summary.rows, Object.values(spec.counts).reduce((a, b) => a + b, 0));
      const inserts = script.match(/INSERT INTO [^\n]*VALUES\n/g) ?? [];
      assert.ok(inserts.length > 10, 'vários INSERTs (3 linhas por comando)');
      // dados antes das chaves estrangeiras/triggers: o INSERT de dados vem antes do primeiro trigger
      const lastInsert = script.lastIndexOf('INSERT INTO');
      const trigger = script.search(/CREATE TRIGGER/i);
      if (trigger >= 0) assert.ok(lastInsert < trigger, 'triggers só depois dos dados');
    });

    it('só estrutura não leva dados; só dados não leva CREATE', async () => {
      const s = await dump({ data: false });
      assert.ok(!/INSERT INTO/.test(s.script), 'sem INSERT');
      assert.ok(/CREATE TABLE/i.test(s.script));
      assert.equal(s.summary.rows, 0);
      const d = await dump({ structure: false });
      assert.ok(!/CREATE (TABLE|VIEW|TRIGGER|INDEX)/i.test(d.script), 'sem CREATE');
      assert.ok(/INSERT INTO/.test(d.script));
    });

    it('apagar o original e restaurar o script devolve dados idênticos e o comportamento (trigger, autoincremento, binário, texto)', async () => {
      const before = await snapshot();
      const { script } = await dump({ drop: false });
      for (const sql of spec.wipe) await driver.execute(sql);
      await run(driver, script);
      const after = await snapshot();
      assert.deepEqual(after, before);
      for (const [t, n] of Object.entries(spec.counts)) {
        assert.equal(Number((await driver.execute(`SELECT count(*) FROM ${spec.n(t)}`)).rows[0]![0]), n, `linhas de ${t}`);
      }
      await spec.verify?.(driver, spec.n);
    });

    it('com DROP, restaurar por cima do que já existe também funciona (e repetir não duplica dados)', async () => {
      const before = await snapshot();
      const { script } = await dump({ drop: true });
      assert.match(script, /DROP (TABLE|VIEW)/);
      await run(driver, script);
      assert.deepEqual(await snapshot(), before);
    });

    it('escolher só algumas tabelas leva só elas; cancelar para no meio', async () => {
      const model = await driver.erd!(spec.scope);
      const pai = model.tables.find((t) => t.name === 'pai')!;
      const { script, summary } = await dump({ keys: [pai.key] });
      assert.equal(summary.tables, 1);
      assert.ok(!/INSERT INTO [^\n]*"?filho/.test(script));
      assert.match(script, /pai/);
      const ctl = new AbortController();
      let chunks = 0;
      await assert.rejects(
        runDump(driver, spec.kind, { ...baseOptions, scope: spec.scope }, () => {
          if (++chunks === 12) ctl.abort();
        }, { signal: ctl.signal }),
        DumpCancelled,
      );
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Partes puras
// ---------------------------------------------------------------------------------------------------------------------

describe('dump: planos de colunas, páginas por chave e literais (sem banco)', () => {
  const col = (name: string, type: string, extra: Partial<{ nullable: boolean; primaryKey: boolean; auto: boolean; generated: boolean }> = {}) => ({ name, type, nullable: true, primaryKey: false, auto: false, generated: false, ...extra });

  it('PostgreSQL: número e texto vão como estão; o resto o banco converte para texto; binário vira hex; gerada fica de fora', () => {
    const f = dumpFlavor('postgres')!;
    const plan = planTable(f, ['s', 't'], [col('id', 'integer', { primaryKey: true, auto: true }), col('n', 'numeric(10,2)'), col('t', 'text'), col('ts', 'timestamp with time zone'), col('b', 'bytea'), col('a', 'integer[]'), col('ok', 'boolean'), col('g', 'text', { generated: true }), col('m', 'money'), col('j', 'jsonb')], ['id']);
    assert.deepEqual(plan.columns.map((c) => [c.name, c.select, c.mode]), [
      ['id', '"id"', 'num'], ['n', '"n"', 'num'], ['t', '"t"', 'str'], ['ts', '"ts"::text', 'str'], ['b', `'\\x' || encode("b", 'hex')`, 'str'], ['a', '"a"::text', 'str'], ['ok', '"ok"', 'auto'], ['m', '"m"::numeric', 'num'], ['j', '"j"::text', 'str'],
    ]);
    assert.equal(plan.table, '"s"."t"');
    assert.deepEqual(plan.key, [0]);
  });

  it('MySQL: decimal e datas vão como texto; binário em hexadecimal; geometria por WKT; bit como número', () => {
    const f = dumpFlavor('mysql')!;
    const plan = planTable(f, ['d', 't'], [col('id', 'int', { primaryKey: true }), col('p', 'decimal(10,2)'), col('dt', 'datetime(6)'), col('b', 'blob'), col('g', 'point'), col('bt', 'bit(8)'), col('j', 'json'), col('s', 'varchar(20)')], ['id']);
    assert.deepEqual(plan.columns.map((c) => [c.select, c.mode]), [['`id`', 'num'], ['CAST(`p` AS CHAR)', 'num'], ['CAST(`dt` AS CHAR)', 'str'], ['HEX(`b`)', 'hex'], ['ST_AsText(`g`)', 'wkt'], ['CAST(`bt` AS UNSIGNED)', 'num'], ['CAST(`j` AS CHAR)', 'str'], ['`s`', 'str']]);
  });

  it('SQL Server: datas em ISO, uuid e binário convertidos; timestamp (rowversion) fora; tipo desconhecido vira NULL com aviso', () => {
    const f = dumpFlavor('mssql')!;
    const plan = planTable(f, ['dbo', 't'], [col('id', 'int', { primaryKey: true }), col('d', 'datetime2'), col('u', 'uniqueidentifier'), col('b', 'varbinary(max)'), col('rv', 'timestamp'), col('g', 'geography'), col('m', 'money')], ['id']);
    assert.deepEqual(plan.columns.map((c) => [c.name, c.select, c.mode]), [
      ['id', '[id]', 'num'], ['d', 'CONVERT(varchar(40), [d], 126)', 'str'], ['u', 'CAST([u] AS varchar(36))', 'str'], ['b', 'CONVERT(varchar(max), [b], 1)', 'hexraw'], ['g', 'NULL', 'auto'], ['m', 'CONVERT(varchar(40), [m], 2)', 'num'],
    ]);
    assert.match(plan.warnings[0]!, /dbo\.t\.g: type geography is not exported/);
  });

  it('literais: número puro só se parece número; texto com aspas, barra e quebra de linha por banco; NULL; binários', () => {
    const pg = dumpFlavor('postgres')!;
    const my = dumpFlavor('mysql')!;
    const ms = dumpFlavor('mssql')!;
    const num = { name: 'n', type: 'numeric', select: 'n', mode: 'num' as const };
    const str = { name: 's', type: 'text', select: 's', mode: 'str' as const };
    assert.equal(cellLiteral(12, num, pg), '12');
    assert.equal(cellLiteral('12345678901234567890.1234', num, pg), '12345678901234567890.1234');
    assert.equal(cellLiteral('NaN', num, pg), "'NaN'");
    assert.equal(cellLiteral('1; DROP TABLE x', num, pg), "'1; DROP TABLE x'", 'o que não é número nunca entra sem aspas');
    assert.equal(cellLiteral(null, str, pg), 'NULL');
    assert.equal(cellLiteral("d'água", str, pg), "'d''água'");
    assert.equal(cellLiteral('a\\b', str, pg), "E'a\\\\b'", 'PostgreSQL: barra invertida pede E');
    assert.match(cellLiteral('a\\b', str, my), /^CONVERT\(0x[0-9a-f]+ USING utf8mb4\)$/, 'MySQL: texto com barra vai em hexadecimal');
    assert.equal(cellLiteral('ç', str, ms), "N'ç'");
    assert.equal(cellLiteral('00ff', { name: 'b', type: 'blob', select: 'b', mode: 'hex' }, my), '0x00ff');
    assert.equal(cellLiteral('', { name: 'b', type: 'blob', select: 'b', mode: 'hex' }, my), "''");
    assert.equal(cellLiteral('0xAB', { name: 'b', type: 'varbinary', select: 'b', mode: 'hexraw' }, ms), '0xAB');
    assert.equal(cellLiteral("X'AB'", { name: 'b', type: 'blob', select: 'b', mode: 'raw' }, dumpFlavor('sqlite')!), "X'AB'");
    assert.equal(cellLiteral('POINT(1 2)', { name: 'g', type: 'point', select: 'g', mode: 'wkt' }, my), "ST_GeomFromText('POINT(1 2)')");
    assert.equal(cellLiteral(true, { name: 'b', type: 'boolean', select: 'b', mode: 'auto' }, pg), 'TRUE');
  });

  it('páginas por chave: sem OFFSET, a condição cobre chave composta; sem chave usa OFFSET, ctid (PostgreSQL) ou rowid (SQLite)', () => {
    const pg = dumpFlavor('postgres')!;
    const plan = planTable(pg, ['s', 't'], [col('a', 'integer', { primaryKey: true }), col('b', 'text', { primaryKey: true }), col('v', 'integer')], ['a', 'b']);
    assert.equal(pageQuery(pg, plan, undefined, 100, 0), 'SELECT "a", "b", "v" FROM "s"."t" ORDER BY "a", "b" LIMIT 100');
    assert.equal(pageQuery(pg, plan, [5, "x'y"], 100, 0), `SELECT "a", "b", "v" FROM "s"."t" WHERE ("a" > 5) OR ("a" = 5 AND "b" > 'x''y') ORDER BY "a", "b" LIMIT 100`);
    const free = planTable(pg, ['s', 'u'], [col('x', 'integer')], []);
    assert.equal(pageQuery(pg, free, undefined, 10, 20), 'SELECT "x" FROM "s"."u" ORDER BY ctid LIMIT 10 OFFSET 20');
    const lite = dumpFlavor('sqlite')!;
    const lp = planTable(lite, ['u'], [col('x', 'integer')], []);
    assert.equal(pageQuery(lite, lp, undefined, 10, 0), 'SELECT quote("x"), rowid FROM "u" ORDER BY rowid LIMIT 10');
    assert.equal(pageQuery(lite, lp, [41], 10, 0), 'SELECT quote("x"), rowid FROM "u" WHERE rowid > 41 ORDER BY rowid LIMIT 10');
    const ms = dumpFlavor('mssql')!;
    const mp = planTable(ms, ['dbo', 'u'], [col('x', 'int')], []);
    assert.equal(pageQuery(ms, mp, undefined, 10, 30), 'SELECT [x] FROM [dbo].[u] ORDER BY (SELECT NULL) OFFSET 30 ROWS FETCH NEXT 10 ROWS ONLY');
  });

  it('INSERTs: até N linhas por comando e um limite de tamanho; PostgreSQL escreve em identity; MSSQL tem GO como fim', () => {
    const pg = dumpFlavor('postgres')!;
    const plan = planTable(pg, ['s', 't'], [col('id', 'integer', { primaryKey: true, auto: true }), col('t', 'text')], ['id']);
    const rows: JsonValue[][] = [[1, 'a'], [2, 'b'], [3, 'c'], [4, 'd'], [5, 'e']];
    const out = insertStatements(pg, plan, rows, 2, 1000);
    assert.equal(out.length, 3);
    assert.equal(out[0], `INSERT INTO "s"."t" ("id", "t") OVERRIDING SYSTEM VALUE VALUES\n(1, 'a'),\n(2, 'b')`);
    assert.equal(insertStatements(pg, plan, rows, 100, 5).length, 5, 'o limite de tamanho parte o comando (cada linha sozinha passa de 5)');
    assert.equal(insertStatements(pg, plan, [], 10, 1000).length, 0);
    assert.equal(dumpFlavor('mssql')!.end, '\nGO');
    assert.equal(dumpFlavor('redis'), undefined);
  });
});
