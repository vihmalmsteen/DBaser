// Resultado de consulta editável contra bancos reais: resolve a tabela de um SELECT (nome sem esquema, qualificado, entre aspas,
// com apelido, TOP/LIMIT), acha a chave primária, devolve a nota quando não dá para editar e grava pelo resultado.
// PostgreSQL, MySQL e SQL Server precisam dos contêineres (npm run test:db); SQLite e DuckDB rodam em processo.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ConnectionManager } from '../src/core/connections';
import type { Driver, JsonValue, QueryResult, Secrets } from '../src/core/types';
import { builtinFactories } from '../src/drivers';
import { applyResultChanges, describeEdit } from '../src/extension/resultEdit';
import { MemoryStore, reachable } from './helpers';

interface Spec {
  title: string;
  kind: string;
  port?: number;
  options: () => Record<string, string>;
  secrets?: Secrets;
  setup: string[];
  /** Escolhe o esquema/banco padrão da sessão (para os nomes sem qualificador). */
  defaults: string[];
  teardown: string[];
  /** Como a tabela é escrita com qualificador. */
  ref(t: string): string;
  /** O caminho que o driver usa para ela. */
  path(t: string): string[];
  /** `SELECT <cols> FROM <from> <tail>` limitado a n linhas, na sintaxe do banco. */
  top(n: number, cols: string, from: string): string;
  /** O banco aceita o nome da tabela com outras maiúsculas (o MySQL do Linux não). */
  caseless: boolean;
  quote(name: string): string;
}

const tmp = mkdtempSync(join(tmpdir(), 'dbaser-resultedit-'));

/** Tabelas iguais nos cinco bancos (só muda a sintaxe): pessoa (PK simples, coluna binária), composta (PK dupla), semchave, "Pedido" (maiúsculas) e a view vw. */
const tables = (p: string, q: (n: string) => string, t: { serial: string; text: string; blob: string; dec: string; ins: string }): string[] => [
  `CREATE TABLE ${p}pessoa(id ${t.serial}, nome ${t.text} NOT NULL, idade INTEGER, foto ${t.blob})`,
  `CREATE TABLE ${p}composta(a INTEGER NOT NULL, b VARCHAR(20) NOT NULL, v ${t.text}, PRIMARY KEY (a, b))`,
  `CREATE TABLE ${p}semchave(x INTEGER)`,
  `CREATE TABLE ${p}${q('Pedido')}(${q('Id')} INTEGER PRIMARY KEY, ${q('Valor')} ${t.dec})`,
  `CREATE VIEW ${p}vw AS SELECT id, nome FROM ${p}pessoa`,
  t.ins.replace(/\{p\}/g, p),
];

const SPECS: Spec[] = [
  {
    title: 'PostgreSQL',
    kind: 'postgres',
    port: Number(process.env.DBASER_TEST_PG_PORT ?? 55432),
    options: () => ({ host: '127.0.0.1', port: process.env.DBASER_TEST_PG_PORT ?? '55432', user: 'postgres', database: 'dbaser', ssl: 'prefer' }),
    secrets: { password: 'dbaser' },
    setup: [
      'DROP SCHEMA IF EXISTS dbaser_re CASCADE',
      'CREATE SCHEMA dbaser_re',
      ...tables('dbaser_re.', (n) => `"${n}"`, { serial: 'serial PRIMARY KEY', text: 'text', blob: 'bytea', dec: 'numeric(10,2)', ins: "INSERT INTO {p}pessoa(nome, idade) VALUES ('Ana', 30), ('Bruno', 25), ('Carla', 41)" }),
    ],
    defaults: ['SET search_path TO dbaser_re, public'],
    teardown: ['RESET search_path', 'DROP SCHEMA IF EXISTS dbaser_re CASCADE'],
    ref: (t) => `dbaser_re.${t}`,
    path: (t) => ['dbaser_re', t],
    top: (n, cols, from) => `SELECT ${cols} FROM ${from} LIMIT ${n}`,
    caseless: true,
    quote: (n) => `"${n}"`,
  },
  {
    title: 'MySQL',
    kind: 'mysql',
    port: Number(process.env.DBASER_TEST_MYSQL_PORT ?? 53306),
    options: () => ({ host: '127.0.0.1', port: process.env.DBASER_TEST_MYSQL_PORT ?? '53306', user: 'root', ssl: 'prefer' }),
    secrets: { password: 'dbaser' },
    setup: [
      'DROP DATABASE IF EXISTS dbaser_re',
      'CREATE DATABASE dbaser_re',
      ...tables('dbaser_re.', (n) => `\`${n}\``, { serial: 'INT AUTO_INCREMENT PRIMARY KEY', text: 'VARCHAR(100)', blob: 'BLOB', dec: 'DECIMAL(10,2)', ins: "INSERT INTO {p}pessoa(nome, idade) VALUES ('Ana', 30), ('Bruno', 25), ('Carla', 41)" }),
    ],
    defaults: ['USE dbaser_re'],
    teardown: ['USE mysql', 'DROP DATABASE IF EXISTS dbaser_re'],
    ref: (t) => `dbaser_re.${t}`,
    path: (t) => ['dbaser_re', t],
    top: (n, cols, from) => `SELECT ${cols} FROM ${from} LIMIT ${n}`,
    caseless: false,
    quote: (n) => `\`${n}\``,
  },
  {
    title: 'SQL Server',
    kind: 'mssql',
    port: Number(process.env.DBASER_TEST_MSSQL_PORT ?? 51433),
    options: () => ({ host: '127.0.0.1', port: process.env.DBASER_TEST_MSSQL_PORT ?? '51433', user: 'sa', ssl: 'prefer' }),
    secrets: { password: 'Dbaser#2026pw' },
    setup: [
      "IF DB_ID('dbaser_re') IS NOT NULL BEGIN ALTER DATABASE dbaser_re SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE dbaser_re END",
      'CREATE DATABASE dbaser_re',
      'USE dbaser_re',
      ...tables('dbo.', (n) => `[${n}]`, { serial: 'INT IDENTITY PRIMARY KEY', text: 'NVARCHAR(100)', blob: 'VARBINARY(MAX)', dec: 'DECIMAL(10,2)', ins: "INSERT INTO {p}pessoa(nome, idade) VALUES (N'Ana', 30), (N'Bruno', 25), (N'Carla', 41)" }),
    ],
    defaults: ['USE dbaser_re'],
    teardown: ['USE master', "IF DB_ID('dbaser_re') IS NOT NULL BEGIN ALTER DATABASE dbaser_re SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE dbaser_re END"],
    ref: (t) => `dbaser_re.dbo.${t}`,
    path: (t) => ['dbaser_re', 'dbo', t],
    top: (n, cols, from) => `SELECT TOP ${n} ${cols} FROM ${from}`,
    caseless: true,
    quote: (n) => `[${n}]`,
  },
  {
    title: 'SQLite',
    kind: 'sqlite',
    options: () => ({ path: join(tmp, 're.sqlite') }),
    setup: tables('', (n) => `"${n}"`, { serial: 'INTEGER PRIMARY KEY', text: 'TEXT', blob: 'BLOB', dec: 'DECIMAL(10,2)', ins: "INSERT INTO {p}pessoa(nome, idade) VALUES ('Ana', 30), ('Bruno', 25), ('Carla', 41)" }),
    defaults: [],
    teardown: [],
    ref: (t) => `main.${t}`,
    path: (t) => [t],
    top: (n, cols, from) => `SELECT ${cols} FROM ${from} LIMIT ${n}`,
    caseless: true,
    quote: (n) => `"${n}"`,
  },
  {
    title: 'DuckDB',
    kind: 'duckdb',
    options: () => ({ path: join(tmp, 're.duckdb') }),
    setup: [
      "CREATE SEQUENCE seq_pessoa",
      ...tables('', (n) => `"${n}"`, { serial: "INTEGER PRIMARY KEY DEFAULT nextval('seq_pessoa')", text: 'VARCHAR', blob: 'BLOB', dec: 'DECIMAL(10,2)', ins: "INSERT INTO {p}pessoa(nome, idade) VALUES ('Ana', 30), ('Bruno', 25), ('Carla', 41)" }),
      'CREATE SCHEMA e',
      'CREATE TABLE e.alt(id INTEGER PRIMARY KEY, txt VARCHAR)',
    ],
    defaults: [],
    teardown: [],
    ref: (t) => `main.${t}`,
    path: (t) => ['main', t],
    top: (n, cols, from) => `SELECT ${cols} FROM ${from} LIMIT ${n}`,
    caseless: true,
    quote: (n) => `"${n}"`,
  },
];

const num = (v: JsonValue | undefined): number => Number(v);

for (const spec of SPECS) {
  describe(`${spec.title}: resultado editável`, async () => {
    if (spec.port !== undefined && !(await reachable(spec.port))) {
      it(`pulado: ${spec.title} não responde na porta ${spec.port} (rode "npm run test:db")`, { skip: true }, () => undefined);
      return;
    }

    const mgr = new ConnectionManager(new MemoryStore(), builtinFactories);
    let driver!: Driver;
    /** Consultas e leituras de tabela que o driver recebeu desde o último `watch()`. */
    const seen = { execute: 0, tableInfo: 0 };

    /** Roda a consulta como o painel faz e pergunta ao `describeEdit`. */
    const go = async (sql: string) => {
      const result: QueryResult = await driver.execute(sql, { maxRows: 100 });
      return { result, ...(await describeEdit(driver, spec.kind, sql, result)) };
    };
    const names = (r: QueryResult) => r.columns.map((c) => c.name);
    const rowsOf = async (sql: string) => (await driver.execute(sql)).rows;

    before(async () => {
      const c = await mgr.add({ name: spec.title, kind: spec.kind, options: spec.options(), secrets: spec.secrets });
      driver = await mgr.driver(c.id);
      for (const sql of spec.setup) await driver.execute(sql);
      for (const sql of spec.defaults) await driver.execute(sql);
      // conta o que o driver recebe (para provar o cache)
      const exec = driver.execute.bind(driver);
      driver.execute = (...args: Parameters<Driver['execute']>) => (seen.execute++, exec(...args));
      const info = driver.tableInfo!.bind(driver);
      driver.tableInfo = (...args: Parameters<NonNullable<Driver['tableInfo']>>) => (seen.tableInfo++, info(...args));
    });
    after(async () => {
      try {
        for (const sql of spec.teardown) await driver.execute(sql);
      } finally {
        await mgr.disposeAll();
        if (spec.kind === 'duckdb') rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('nome sem esquema: vale o esquema/banco padrão da sessão', async () => {
      const r = await go('select * from pessoa');
      assert.ok(r.edit, `sem edição (nota: ${r.editNote})`);
      assert.deepEqual(r.edit.table.path, spec.path('pessoa'));
      assert.deepEqual(r.edit.primaryKey, ['id']);
      assert.equal(r.edit.canDelete, true);
      assert.equal(r.edit.columns.length, 4);
      const byName = Object.fromEntries(r.edit.columns.map((c) => [c.name, c]));
      assert.equal(byName.id!.pk, true);
      assert.equal(byName.id!.auto, true);
      assert.equal(byName.nome!.nullable, false);
      assert.equal(byName.nome!.editable, true);
      assert.equal(byName.foto!.editable, false, 'coluna binária não edita');
      assert.equal(byName.foto!.family, 'binary');
      assert.equal(r.edit.canInsert, true, 'nome é NOT NULL e veio no SELECT');
    });

    it('com qualificador e com nomes entre aspas (maiúsculas preservadas)', async () => {
      const q = await go(`select * from ${spec.ref('pessoa')}`);
      assert.deepEqual(q.edit?.table.path, spec.path('pessoa'));
      const quoted = await go(`select * from ${spec.ref(spec.quote('Pedido'))}`);
      assert.deepEqual(quoted.edit?.table.path, spec.path('Pedido'), quoted.editNote);
      assert.deepEqual(quoted.edit?.primaryKey, ['Id']);
      assert.deepEqual(quoted.edit?.columns.map((c) => c.column), ['Id', 'Valor']);
      const bare = await go(`select * from ${spec.quote('Pedido')}`);
      assert.deepEqual(bare.edit?.table.path, spec.path('Pedido'), 'entre aspas e sem esquema');
    });

    it('maiúsculas diferentes no nome sem aspas (onde o banco aceita)', async () => {
      if (!spec.caseless) return;
      const r = await go('select ID, NOME from PESSOA');
      assert.ok(r.edit, `sem edição (nota: ${r.editNote})`);
      assert.deepEqual(r.edit.table.path.at(-1), spec.path('pessoa').at(-1), 'o caminho usa o nome real da tabela');
      assert.deepEqual(r.edit.primaryKey, [names(r.result)[0]!], 'a chave tem o nome que veio no resultado');
      assert.deepEqual(r.edit.columns.map((c) => c.column), ['id', 'nome']);
    });

    it('colunas escolhidas: com a chave edita; sem ela diz o que fazer', async () => {
      const ok = await go('select id, nome from pessoa');
      assert.deepEqual(ok.edit?.columns.map((c) => [c.name, c.editable]), [['id', true], ['nome', true]]);
      assert.equal(ok.edit?.canInsert, true);
      const partial = await go('select id, idade from pessoa');
      assert.equal(partial.edit?.canInsert, false, 'nome (NOT NULL) ficou de fora: linha nova não teria como entrar');
      const none = await go('select nome, idade from pessoa');
      assert.equal(none.edit, undefined);
      assert.equal(none.editNote, 'To edit these rows, include the primary key column(s) (id) in the SELECT.');
      const comp = await go('select a, v from composta');
      assert.equal(comp.edit, undefined);
      assert.match(comp.editNote!, /\(a, b\)/);
      const full = await go('select v, b, a from composta');
      assert.deepEqual(full.edit?.primaryKey, ['a', 'b']);
    });

    it('apelido da tabela (com e sem AS) e colunas renomeadas ou calculadas', async () => {
      const a = await go('select p.id, p.nome from pessoa p where p.id > 0');
      assert.deepEqual(a.edit?.columns.map((c) => c.column), ['id', 'nome']);
      const b = await go('select x.* from pessoa as x');
      assert.equal(b.edit?.columns.length, 4);
      const c = await go('select id, nome as quem, idade + 1 as depois, upper(nome) as nome from pessoa');
      assert.deepEqual(c.edit?.columns.map((x) => [x.name, x.column, x.editable]), [['id', 'id', true], ['quem', undefined, false], ['depois', undefined, false], ['nome', undefined, false]]);
      const d = await go('select id as codigo, nome from pessoa');
      assert.equal(d.edit, undefined);
      assert.match(d.editNote!, /primary key/);
    });

    it('TOP / LIMIT / OFFSET / ORDER BY / WHERE', async () => {
      const top = await go(spec.top(2, 'id, nome', 'pessoa'));
      assert.equal(top.result.rowCount, 2);
      assert.deepEqual(top.edit?.columns.map((c) => c.column), ['id', 'nome']);
      const star = await go(spec.top(2, '*', 'pessoa'));
      assert.equal(star.edit?.columns.length, 4);
      const where = await go("select * from pessoa where nome like 'A%' or idade > 40 order by id");
      assert.ok(where.edit);
      assert.equal(where.result.rowCount, 2);
    });

    it('o que não é de uma tabela só: nada (nem edição nem nota)', async () => {
      const cases = [
        'select count(*) as n from pessoa',
        'select nome, count(*) as n from pessoa group by nome',
        'select max(id) as m from pessoa',
        'select p.id, c.a from pessoa p join composta c on c.a = p.id',
        'select id from pessoa union select a from composta',
        'select * from (select id, nome from pessoa) t',
        'with t as (select id, nome from pessoa) select * from t',
        'select distinct nome from pessoa',
        'select 1 as um',
      ];
      for (const sql of cases) assert.deepEqual({ edit: (await go(sql)).edit, note: (await go(sql)).editNote }, { edit: undefined, note: undefined }, sql);
    });

    it('view, tabela sem chave primária: nota com o motivo', async () => {
      const v = await go('select * from vw');
      assert.equal(v.edit, undefined);
      assert.match(v.editNote!, /Views are not editable/);
      const s = await go('select * from semchave');
      assert.equal(s.edit, undefined);
      assert.match(s.editNote!, /no primary key/);
    });

    it('tabela que não existe: nada, sem erro', async () => {
      const result: QueryResult = { columns: [{ name: 'id', type: 'int' }], rows: [], rowCount: 0, truncated: false, durationMs: 0 };
      assert.deepEqual(await describeEdit(driver, spec.kind, 'select id from nao_existe_mesmo', result), {});
    });

    it('cache: repetir a consulta não volta ao catálogo; no máximo uma leitura de tabela por consulta nova', async () => {
      const sql = 'select id, nome from pessoa';
      const result = await driver.execute(sql);
      await describeEdit(driver, spec.kind, sql, result); // aquece
      const before = { ...seen };
      for (let i = 0; i < 3; i++) await describeEdit(driver, spec.kind, 'select id, nome from pessoa order by id', result);
      assert.deepEqual(seen, before, 'nenhuma consulta ao catálogo');
    });

    it('gravar pelo resultado: editar, inserir e excluir com os nomes do resultado', async () => {
      const sql = 'select id as "x", nome from pessoa'.replace('"x"', spec.quote('x'));
      assert.equal((await go(sql)).edit, undefined, 'a chave renomeada não permite gravar');

      const { edit } = await go('select nome, id, idade from pessoa order by id');
      assert.ok(edit);
      const before = await rowsOf('select id, nome, idade from pessoa order by id');
      const ana = num(before[0]![0]);
      const carla = num(before[2]![0]);
      const done = await applyResultChanges(driver, edit, undefined, {
        updates: [{ key: { id: ana }, set: { nome: "Ana d'Arc", idade: null } }],
        inserts: [{ nome: 'Diego', idade: 19 }],
        deletes: [{ key: { id: carla } }],
      });
      assert.equal(done.statements, 3);
      const after = await rowsOf('select id, nome, idade from pessoa order by id');
      assert.deepEqual(after.map((r) => r[1]), ["Ana d'Arc", 'Bruno', 'Diego']);
      assert.equal(after[0]![2], null);
      assert.equal(num(after[2]![2]), 19);

      // coluna que não é do resultado, binária ou calculada: recusa antes de tocar no banco
      await assert.rejects(() => applyResultChanges(driver, edit, undefined, { updates: [{ key: { id: ana }, set: { foto: 'x' } }], inserts: [], deletes: [] }), /Unknown column: foto/);
      // a linha sumiu por outro lado: erro e nada gravado
      await assert.rejects(() => applyResultChanges(driver, edit, undefined, { updates: [{ key: { id: 424242 }, set: { nome: 'fantasma' } }], inserts: [], deletes: [] }), /no longer exists/);
      assert.deepEqual((await rowsOf('select nome from pessoa order by id')).map((r) => r[0]), ["Ana d'Arc", 'Bruno', 'Diego']);

      // a consulta repetida mostra o que ficou, ainda editável (o cache foi esquecido sem prejuízo)
      const again = await go('select nome, id, idade from pessoa order by id');
      assert.ok(again.edit);
      assert.equal(again.result.rowCount, 3);
    });

    it('chave primária composta: gravar pelo resultado', async () => {
      const { edit } = await go('select a, b, v from composta');
      assert.ok(edit);
      await applyResultChanges(driver, edit, undefined, { updates: [], inserts: [{ a: 1, b: 'x', v: 'um' }, { a: 1, b: 'y', v: 'dois' }], deletes: [] });
      await applyResultChanges(driver, edit, undefined, { updates: [{ key: { a: 1, b: 'x' }, set: { v: 'UM' } }], inserts: [], deletes: [{ key: { a: 1, b: 'y' } }] });
      assert.deepEqual(await rowsOf('select a, b, v from composta'), [[1, 'x', 'UM']]);
    });
  });
}

describe('DuckDB: arquivos (CSV) e outro esquema', async () => {
  const mgr = new ConnectionManager(new MemoryStore(), builtinFactories);
  const dir = mkdtempSync(join(tmpdir(), 'dbaser-resultedit-files-'));
  const csv = join(dir, 'clientes.csv');
  writeFileSync(csv, 'id,nome\n1,Ana\n2,Bruno\n');
  let files!: Driver;
  let duck!: Driver;
  before(async () => {
    files = await mgr.driver((await mgr.add({ name: 'arquivos', kind: 'files', options: { files: [csv] } })).id);
    duck = await mgr.driver((await mgr.add({ name: 'duck', kind: 'duckdb', options: { path: ':memory:' } })).id);
    for (const sql of ['CREATE SCHEMA e', 'CREATE TABLE e.alt(id INTEGER PRIMARY KEY, txt VARCHAR)', "INSERT INTO e.alt VALUES (1, 'a')", 'CREATE TABLE principal(id INTEGER PRIMARY KEY)']) await duck.execute(sql);
  });
  after(async () => {
    await mgr.disposeAll();
    rmSync(dir, { recursive: true, force: true });
  });

  it('arquivo CSV: somente leitura, com a nota', async () => {
    const sql = 'select * from clientes';
    const result = await files.execute(sql);
    assert.deepEqual(await describeEdit(files, 'files', sql, result), { editNote: 'Files are read-only.' });
  });

  it('outro esquema: com o qualificador acha, sem ele usa o `main`', async () => {
    const q = await duck.execute('select * from e.alt');
    const r = await describeEdit(duck, 'duckdb', 'select * from e.alt', q);
    assert.deepEqual(r.edit?.table.path, ['e', 'alt']);
    assert.equal(r.edit?.table.label, 'e.alt');
    const full = await duck.execute('select * from memory.e.alt');
    assert.deepEqual((await describeEdit(duck, 'duckdb', 'select * from memory.e.alt', full)).edit?.table.path, ['e', 'alt'], 'catálogo.esquema.tabela');
    const main = await duck.execute('select * from principal');
    assert.deepEqual((await describeEdit(duck, 'duckdb', 'select * from principal', main)).edit?.table.path, ['main', 'principal']);
    // `SET schema` muda o padrão: o cache só é esquecido quando o executor avisa (ver changesSchema); aqui basta o nome qualificado
  });
});
