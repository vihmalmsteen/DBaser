// A referência de SQL do autocomplete contra bancos de verdade: todo exemplo roda no banco a que diz pertencer e devolve o
// resultado escrito nele, também depois de passar pelo formatador; todo tipo cria uma coluna. E as funções e os procedimentos que cada driver lê do banco. SQLite e DuckDB
// rodam em processo; PostgreSQL, MySQL e SQL Server precisam dos contêineres (npm run test:db). O Databricks não é conferido aqui.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ConnectionManager } from '../src/core/connections';
import { formatted, type FormatOptions } from '../src/core/format';
import { splitStatements } from '../src/core/sql';
import { docsFor, routineDoc } from '../src/core/sqlReference';
import type { Driver, RoutineInfo, Secrets } from '../src/core/types';
import { builtinFactories } from '../src/drivers';
import { MemoryStore, reachable } from './helpers';

interface Spec {
  title: string;
  kind: string;
  port?: number;
  options: () => Record<string, string | string[]>;
  secrets?: Secrets;
  /** Cria o banco de teste e o torna o atual (uma vez). */
  prepare?: string[];
  /** Deixa o banco de teste vazio. */
  reset: string[];
  /** Apaga o que o teste criou no servidor. */
  cleanup?: string[];
  number: string;
  text: string;
  moment: string;
  /** Funções e procedimentos criados para o teste, e a assinatura com que cada um deve aparecer. */
  routines?: { create: string[]; expected: Record<string, string>; builtin?: Record<string, string>; absent?: string[] };
}

const PG_PORT = process.env.DBASER_TEST_PG_PORT ?? '55432';
const MY_PORT = process.env.DBASER_TEST_MYSQL_PORT ?? '53306';
const MS_PORT = process.env.DBASER_TEST_MSSQL_PORT ?? '51433';
const SPECS: Spec[] = [
  { title: 'SQLite', kind: 'sqlite', options: () => ({ path: ':memory:' }), reset: [], number: 'NUMERIC', text: 'TEXT', moment: 'TEXT' },
  { title: 'DuckDB', kind: 'duckdb', options: () => ({ path: ':memory:' }), reset: ['DROP TABLE IF EXISTS orders', 'DROP SEQUENCE IF EXISTS orders_seq'], number: 'DECIMAL(10, 2)', text: 'VARCHAR', moment: 'TIMESTAMP',
    routines: {
      create: ['CREATE MACRO add_tax(price, rate) AS price * rate', 'CREATE MACRO big(minimum) AS TABLE SELECT * FROM orders WHERE total > minimum'],
      expected: { add_tax: 'add_tax(price, rate)', big: 'big(minimum) → table' },
      builtin: { levenshtein: 'levenshtein(s1 VARCHAR, s2 VARCHAR) → BIGINT' },
      absent: ['+', '~~'],
    },
  },
  {
    title: 'PostgreSQL', kind: 'postgres', port: Number(PG_PORT), secrets: { password: 'dbaser' },
    options: () => ({ host: '127.0.0.1', port: PG_PORT, user: 'postgres', database: 'dbaser', ssl: 'prefer' }),
    reset: ['DROP SCHEMA IF EXISTS dbaser_ref CASCADE', 'DROP SCHEMA IF EXISTS sales CASCADE', 'CREATE SCHEMA dbaser_ref', 'SET search_path = dbaser_ref', 'DROP TABLE IF EXISTS scratch'],
    cleanup: ['DROP SCHEMA IF EXISTS dbaser_ref CASCADE', 'DROP SCHEMA IF EXISTS sales CASCADE'],
    number: 'NUMERIC(10, 2)', text: 'TEXT', moment: 'TIMESTAMP',
    routines: {
      create: [
        'CREATE FUNCTION add_tax(price numeric, rate numeric DEFAULT 0.1) RETURNS numeric LANGUAGE sql AS $$ SELECT price * (1 + rate) $$',
        "COMMENT ON FUNCTION add_tax(numeric, numeric) IS 'Price with *tax*'",
        'CREATE FUNCTION big(minimum numeric) RETURNS TABLE (id integer, total numeric) LANGUAGE sql AS $$ SELECT o.id, o.total FROM orders o WHERE o.total > minimum $$',
        'CREATE FUNCTION together(VARIADIC parts text[]) RETURNS text LANGUAGE sql AS $$ SELECT array_to_string(parts, $1[1]) $$',
        'CREATE PROCEDURE clear_orders(older_than integer, INOUT removed integer) LANGUAGE sql AS $$ SELECT 1 $$',
        'CREATE FUNCTION on_change() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$',
      ],
      expected: {
        add_tax: 'add_tax(price numeric [, rate numeric]) → numeric',
        big: 'big(minimum numeric) → TABLE(id integer, total numeric)',
        together: 'together(parts text, ...) → text',
        clear_orders: 'clear_orders(older_than integer, INOUT removed integer)',
      },
      builtin: { cot: 'cot(double precision) → double precision', pg_table_size: 'pg_table_size(regclass) → bigint' },
      absent: ['on_change', 'int4pl', 'textin'],
    },
  },
  {
    title: 'MySQL', kind: 'mysql', port: Number(MY_PORT), secrets: { password: 'dbaser' },
    options: () => ({ host: '127.0.0.1', port: MY_PORT, user: 'root', database: 'dbaser', ssl: 'prefer' }),
    reset: ['DROP DATABASE IF EXISTS dbaser_ref', 'DROP DATABASE IF EXISTS sales', 'CREATE DATABASE dbaser_ref', 'USE dbaser_ref', 'DROP TEMPORARY TABLE IF EXISTS scratch'],
    cleanup: ['DROP DATABASE IF EXISTS dbaser_ref', 'DROP DATABASE IF EXISTS sales'],
    number: 'DECIMAL(10, 2)', text: 'VARCHAR(80)', moment: 'DATETIME',
    routines: {
      create: [
        "CREATE FUNCTION add_tax(price DECIMAL(10, 2), rate DECIMAL(4, 2)) RETURNS DECIMAL(10, 2) DETERMINISTIC COMMENT 'Price with *tax*' RETURN price * (1 + rate)",
        'CREATE PROCEDURE clear_orders(IN older_than INT, OUT removed INT) BEGIN DELETE FROM orders WHERE id < older_than; SET removed = ROW_COUNT(); END',
      ],
      expected: {
        add_tax: 'add_tax(price decimal(10,2), rate decimal(4,2)) → decimal(10,2)',
        clear_orders: 'clear_orders(older_than int, OUT removed int)',
      },
      absent: ['format_bytes'],
    },
  },
  {
    title: 'SQL Server', kind: 'mssql', port: Number(MS_PORT), secrets: { password: 'Dbaser#2026pw' },
    options: () => ({ host: '127.0.0.1', port: MS_PORT, user: 'sa', database: 'master', encrypt: 'true', trustServerCertificate: 'true' }),
    prepare: ['USE master', 'DROP DATABASE IF EXISTS dbaser_ref', 'CREATE DATABASE dbaser_ref', 'USE dbaser_ref'],
    // recriar o banco a cada exemplo levaria minutos: apaga só o que há nele
    reset: [
      `DECLARE @sql NVARCHAR(MAX) = N'';
       SELECT @sql += N'DROP ' + CASE RTRIM(type) WHEN 'U' THEN N'TABLE' WHEN 'V' THEN N'VIEW' WHEN 'P' THEN N'PROCEDURE' WHEN 'SO' THEN N'SEQUENCE' ELSE N'FUNCTION' END + N' ' + QUOTENAME(SCHEMA_NAME(schema_id)) + N'.' + QUOTENAME(name) + N';'
       FROM sys.objects WHERE type IN ('U', 'V', 'P', 'SO', 'FN', 'IF', 'TF') AND is_ms_shipped = 0;
       EXEC sp_executesql @sql`,
      'DROP TYPE IF EXISTS dbo.phone',
      'DROP SCHEMA IF EXISTS sales',
    ],
    cleanup: ['USE master', 'DROP DATABASE IF EXISTS dbaser_ref'],
    number: 'DECIMAL(10, 2)', text: 'VARCHAR(80)', moment: 'DATETIME2',
    routines: {
      create: [
        'CREATE FUNCTION dbo.add_tax(@price DECIMAL(10, 2), @note NVARCHAR(20)) RETURNS DECIMAL(10, 2) AS BEGIN RETURN @price * 1.1; END',
        "EXEC sp_addextendedproperty 'MS_Description', 'Price with *tax*', 'SCHEMA', 'dbo', 'FUNCTION', 'add_tax'",
        'CREATE FUNCTION dbo.big(@minimum INT) RETURNS TABLE AS RETURN SELECT id FROM orders WHERE total > @minimum',
        'CREATE PROCEDURE dbo.clear_orders @older_than INT, @removed INT OUTPUT AS BEGIN SET @removed = 0; END',
        'CREATE PROCEDURE dbo.no_args AS SELECT 1',
      ],
      expected: {
        add_tax: 'dbo.add_tax(@price decimal(10, 2), @note nvarchar(20)) → decimal(10, 2)',
        big: 'dbo.big(@minimum int) → table',
        clear_orders: 'dbo.clear_orders @older_than int, @removed int OUTPUT',
        no_args: 'dbo.no_args',
      },
    },
  },
];

/** Leem arquivos, ou só funcionam em uma situação que o teste não monta: a sintaxe é conferida à parte. */
const NOT_RUN = new Set(['READ_CSV', 'READ_PARQUET', 'READ_JSON', 'CURRVAL']);

const connect = async (spec: Spec): Promise<{ driver: Driver; mgr: ConnectionManager }> => {
  const mgr = new ConnectionManager(new MemoryStore(), builtinFactories);
  const { id } = await mgr.add({ name: spec.title, kind: spec.kind, options: spec.options(), ...(spec.secrets ? { secrets: spec.secrets } : {}) });
  return { driver: await mgr.driver(id), mgr };
};

const fixture = (s: Spec): string[] => [
  ...s.reset,
  `CREATE TABLE orders (id INTEGER, customer ${s.text}, city ${s.text}, total ${s.number}, created_at ${s.moment})`,
  `INSERT INTO orders (id, customer, city, total, created_at) VALUES (1, 'Ana Lima', 'Recife', 120.50, '2024-05-17 13:45:00'), (2, 'Bruno', 'Recife', 80, '2024-05-18 08:00:00'), (3, 'Carla', 'Natal', 200, '2024-05-19 09:30:00')`,
  ...(s.kind === 'postgres' || s.kind === 'duckdb' ? ['CREATE SEQUENCE orders_seq'] : []),
];

const runAll = async (d: Driver, sql: string) => {
  let last;
  for (const s of splitStatements(sql, d.splitOptions)) last = await d.execute(s.text);
  return last;
};
/** Largura curta: quebra a linha em todo lugar em que o formatador pode quebrar. */
const FORMAT: Omit<FormatOptions, 'kind'> = { keywordCase: 'lower', functionCase: 'lower', lineWidth: 20, indent: '  ', tabSize: 2, eol: '\n' };
const isStatement = (sql: string): boolean => /^(SELECT|WITH|INSERT|UPDATE|DELETE)\b/.test(sql);

/** O valor devolvido e o resultado escrito são o mesmo, sem contar como cada driver mostra números, datas e booleanos. */
const plain = (v: unknown): string => {
  if (v === null || v === undefined) return 'NULL';
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return s.replace(/^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d)(?:\.0+)?Z?$/, '$1 $2').replace(/^(\d{4}-\d\d-\d\d) 00:00:00$/, '$1').replace(/^(-?\d+)\.0+$/, '$1').replace(/^(-?\d+\.\d*?[1-9])0+$/, '$1');
};

const asType = (code: string): string =>
  code
    .replace('(precision, scale)', '(10, 2)')
    .replace('(length)', '(10)')
    .replace("('value', ...)", "('a', 'b')")
    .replace('(field type, ...)', '(a INTEGER)')
    .replace('(key, value)', '(VARCHAR, INTEGER)');

// os bancos não dependem um do outro: cada um segue no seu ritmo
describe('referência de SQL', { concurrency: true }, () => {
for (const spec of SPECS) {
  describe(spec.title, { concurrency: 1 }, async () => {
    if (spec.port && !(await reachable(spec.port))) {
      it('sem o contêiner', { skip: true }, () => undefined);
      return;
    }
    let driver: Driver;
    let mgr: ConnectionManager;
    before(async () => {
      ({ driver, mgr } = await connect(spec));
      for (const s of [...(spec.prepare ?? []), ...fixture(spec)]) await driver.execute(s);
    });
    after(async () => {
      for (const s of spec.cleanup ?? []) await driver.execute(s);
      await mgr?.disposeAll();
    });

    it('os exemplos das funções rodam e devolvem o resultado escrito', async () => {
      const problems: string[] = [];
      for (const d of docsFor('functions', spec.kind)) {
        if (NOT_RUN.has(d.name)) continue;
        assert.ok(d.example, `${d.name} sem exemplo`);
        const sql = isStatement(d.example) ? d.example : `SELECT ${d.example}`;
        for (const text of [sql, formatted(sql, { ...FORMAT, kind: spec.kind })]) {
          try {
            const r = await driver.execute(text);
            if (d.result !== undefined && plain(r.rows[0]?.[0]) !== plain(d.result)) problems.push(`${d.name}: ${text} devolveu ${plain(r.rows[0]?.[0])}, não ${d.result}`);
          } catch (e) {
            problems.push(`${d.name}: ${text} → ${e instanceof Error ? e.message : String(e)}`);
          }
        }
      }
      assert.deepEqual(problems, []);
    });

    it('os exemplos dos comandos rodam', async () => {
      const problems: string[] = [];
      for (const d of docsFor('keywords', spec.kind)) {
        if (!d.example) continue;
        // cada um em um banco limpo: um exemplo cria o que outro também cria
        for (const text of [d.example, formatted(d.example, { ...FORMAT, kind: spec.kind })]) {
          const one = spec.port ? { driver, mgr: undefined } : await connect(spec);
          try {
            for (const s of fixture(spec)) await one.driver.execute(s);
            await runAll(one.driver, text);
          } catch (e) {
            problems.push(`${d.name}: ${text} → ${e instanceof Error ? e.message : String(e)}`);
          } finally {
            await one.mgr?.disposeAll();
          }
        }
      }
      assert.deepEqual(problems, []);
    });

    it('lê do banco as funções e os procedimentos, com os parâmetros', { skip: !spec.routines }, async () => {
      const { create, expected, builtin = {}, absent = [] } = spec.routines!;
      for (const s of fixture(spec).concat(create)) await driver.execute(s);
      const all: RoutineInfo[] = (await driver.routines!()).filter((r) => r.builtin || ['dbaser_ref', 'dbo', 'main'].includes(r.schema ?? ''));
      const labelOf = (name: string, own: boolean) => all.filter((r) => r.name === name && !r.builtin === own).map((r) => routineDoc(r, spec.kind).signature!.label);
      for (const [name, label] of Object.entries(expected)) assert.deepEqual(labelOf(name, true), [label]);
      for (const [name, label] of Object.entries(builtin)) assert.ok(labelOf(name, false).includes(label), `${name}: ${labelOf(name, false).join(' | ')}`);
      for (const name of absent) assert.ok(!all.some((r) => r.name === name), `${name} não devia aparecer`);
      if (spec.kind !== 'duckdb') assert.equal(all.find((r) => r.name === 'add_tax')!.doc, 'Price with *tax*');
      // no SQL Server uma função só é chamada com o esquema na frente
      assert.equal(all.find((r) => r.name === 'add_tax')!.visible, spec.kind === 'mssql' ? undefined : true);
    });

    it('os tipos servem para uma coluna', async () => {
      const problems: string[] = [];
      for (const [i, d] of docsFor('types', spec.kind).entries()) {
        try {
          await driver.execute(`CREATE TABLE type_${i} (c ${asType(d.code)})`);
        } catch (e) {
          problems.push(`${d.code} → ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      assert.deepEqual(problems, []);
    });
  });
}
});
