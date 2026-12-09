// Núcleo da aba de dados (sem banco): famílias de tipo, literais por dialeto, SELECT paginado e comandos de edição.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { duckdbDialect, mssqlDialect, mysqlDialect, postgresDialect, sqliteDialect } from '../src/core/dialects';
import { buildSelect, buildStatements, cleanFilter, editableColumn, equalsFilter, readOnlyReason, typeFamily } from '../src/core/table';
import type { TableInfo } from '../src/core/types';

const info: TableInfo = {
  path: ['public', 'cliente'],
  columns: [
    { name: 'id', type: 'bigint', nullable: false, primaryKey: true, auto: true, generated: false },
    { name: 'nome', type: 'text', nullable: false, primaryKey: false, auto: false, generated: false },
    { name: 'saldo', type: 'numeric(10,2)', nullable: true, primaryKey: false, auto: false, generated: false },
    { name: 'ativo', type: 'boolean', nullable: true, primaryKey: false, auto: true, generated: false },
    { name: 'foto', type: 'bytea', nullable: true, primaryKey: false, auto: false, generated: false },
    { name: 'total', type: 'integer', nullable: true, primaryKey: false, auto: false, generated: true },
  ],
  primaryKey: ['id'],
  foreignKeys: [],
  incoming: [],
};

describe('typeFamily', () => {
  const cases: [string, string][] = [
    ['integer', 'int'], ['bigint', 'int'], ['int4', 'int'], ['bigint unsigned', 'int'], ['tinyint(1)', 'int'], ['serial', 'int'], ['INTEGER', 'int'],
    ['UBIGINT', 'int'], ['int identity', 'int'],
    ['numeric(10,2)', 'decimal'], ['decimal(18,4)', 'decimal'], ['money', 'decimal'],
    ['double precision', 'float'], ['real', 'float'], ['float', 'float'],
    ['boolean', 'bool'],
    ['bytea', 'binary'], ['varbinary(max)', 'binary'], ['longblob', 'binary'],
    ['integer[]', 'array'], ['text[]', 'array'], ['_int4', 'array'], ['INTEGER[]', 'array'],
    ['text', 'text'], ['varchar(20)', 'text'], ['uuid', 'text'], ['timestamptz', 'text'], ['jsonb', 'text'], ['date', 'text'], ['timestamp', 'text'],
    ['interval', 'text'], ['', 'text'],
  ];
  for (const [type, family] of cases) it(`${type || '(vazio)'} → ${family}`, () => assert.equal(typeFamily(type), family));
});

describe('literais por dialeto', () => {
  it('texto: aspas simples dobradas', () => {
    for (const d of [postgresDialect, sqliteDialect, duckdbDialect, mysqlDialect]) assert.equal(d.literal("O'Brien", 'text'), "'O''Brien'");
    assert.equal(mssqlDialect.literal("O'Brien", 'nvarchar(10)'), "N'O''Brien'");
  });
  it('barra invertida: PostgreSQL usa E, MySQL usa hexadecimal, os outros deixam como está', () => {
    assert.equal(postgresDialect.literal('a\\b', 'text'), "E'a\\\\b'");
    assert.equal(postgresDialect.literal("a\\'b", 'text'), "E'a\\\\''b'");
    assert.equal(mysqlDialect.literal('a\\b', 'text'), `CONVERT(0x${Buffer.from('a\\b').toString('hex')} USING utf8mb4)`);
    assert.equal(sqliteDialect.literal('a\\b', 'text'), "'a\\b'");
    assert.equal(duckdbDialect.literal('a\\b', 'text'), "'a\\b'");
  });
  it('número em coluna numérica sai sem aspas, inclusive 64 bits recebidos como texto', () => {
    assert.equal(postgresDialect.literal('9223372036854775807', 'bigint'), '9223372036854775807');
    assert.equal(postgresDialect.literal('-12.50', 'numeric(10,2)'), '-12.50');
    assert.equal(postgresDialect.literal('+7', 'integer'), '7');
    assert.equal(postgresDialect.literal('1e3', 'double precision'), '1e3');
    assert.equal(postgresDialect.literal(42, 'integer'), '42');
  });
  it('texto que não é número válido nunca sai sem aspas (nada de injetar SQL por coluna numérica)', () => {
    assert.equal(postgresDialect.literal('1; DROP TABLE x', 'integer'), "'1; DROP TABLE x'");
    assert.equal(mssqlDialect.literal('1 OR 1=1', 'int'), "N'1 OR 1=1'");
    assert.equal(postgresDialect.literal('12abc', 'numeric'), "'12abc'");
  });
  it('número em coluna de texto vira texto (zeros à esquerda não se perdem)', () => {
    assert.equal(postgresDialect.literal('007', 'varchar(10)'), "'007'");
  });
  it('NULL, booleano e JSON', () => {
    assert.equal(postgresDialect.literal(null, 'text'), 'NULL');
    assert.equal(postgresDialect.literal(true, 'boolean'), 'TRUE');
    assert.equal(mssqlDialect.literal(false, 'bit'), '0');
    assert.equal(sqliteDialect.literal(true, 'BOOLEAN'), '1');
    assert.equal(postgresDialect.literal({ a: [1, 2] }, 'jsonb'), `'{"a":[1,2]}'`);
  });
});

describe('SELECT paginado', () => {
  const req = { page: 2, pageSize: 50 };
  it('PostgreSQL/MySQL/SQLite/DuckDB: LIMIT/OFFSET, uma linha a mais, ordem pela chave primária', () => {
    const sql = buildSelect(info, req, postgresDialect);
    assert.match(sql, /^SELECT \* FROM "public"\."cliente"\nORDER BY "id" ASC\nLIMIT 51 OFFSET 100$/);
    assert.match(buildSelect({ ...info, path: ['db', 't'] }, req, mysqlDialect), /^SELECT \* FROM `db`\.`t`\nORDER BY `id` ASC\nLIMIT 51 OFFSET 100$/);
  });
  it('sem OFFSET na primeira página', () => {
    assert.match(buildSelect(info, { page: 0, pageSize: 10 }, postgresDialect), /LIMIT 11$/);
  });
  it('SQL Server: OFFSET/FETCH, e "(SELECT NULL)" quando não há ordem', () => {
    const sql = buildSelect({ ...info, path: ['db', 'dbo', 'cliente'] }, req, mssqlDialect);
    assert.match(sql, /^SELECT \* FROM \[db\]\.\[dbo\]\.\[cliente\]\nORDER BY \[id\] ASC\nOFFSET 100 ROWS FETCH NEXT 51 ROWS ONLY$/);
    const noOrder = buildSelect({ ...info, primaryKey: [] }, req, mssqlDialect);
    assert.match(noOrder, /ORDER BY \(SELECT NULL\)/);
  });
  it('ordem do usuário vence a da chave; coluna desconhecida é ignorada (nada vira SQL solto)', () => {
    const sql = buildSelect(info, { ...req, sort: [{ column: 'nome', desc: true }, { column: 'x"; DROP', desc: false }] }, postgresDialect);
    assert.match(sql, /ORDER BY "nome" DESC\n/);
    assert.ok(!sql.includes('DROP'));
  });
  it('filtro entre parênteses, em linhas próprias (comentário "--" no fim não engole o resto)', () => {
    const sql = buildSelect(info, { ...req, filter: "nome like 'A%' -- só as com A;" }, postgresDialect);
    assert.match(sql, /WHERE \(\nnome like 'A%' -- só as com A\n\)\nORDER BY/);
  });
  it('cleanFilter tira espaços e ";" finais', () => assert.equal(cleanFilter('  id > 1 ;; \n'), 'id > 1'));
});

describe('filtro de chave estrangeira', () => {
  it('uma coluna, composta e NULL', () => {
    assert.equal(equalsFilter(['id'], ['5'], info.columns, postgresDialect), '"id" = 5');
    assert.equal(equalsFilter(['id', 'nome'], [7, "a'b"], info.columns, postgresDialect), `"id" = 7 AND "nome" = 'a''b'`);
    assert.equal(equalsFilter(['saldo'], [null], info.columns, postgresDialect), '"saldo" IS NULL');
  });
});

describe('comandos de edição', () => {
  it('UPDATE/DELETE pela chave primária, com os valores originais', () => {
    const s = buildStatements(
      info,
      { updates: [{ key: { id: '9007199254740993' }, set: { nome: 'Ana', saldo: '10.5', ativo: true } }], inserts: [], deletes: [{ key: { id: 3 } }] },
      postgresDialect,
    );
    assert.deepEqual(
      s.map((x) => x.sql),
      [
        'DELETE FROM "public"."cliente" WHERE "id" = 3',
        `UPDATE "public"."cliente" SET "nome" = 'Ana', "saldo" = 10.5, "ativo" = TRUE WHERE "id" = 9007199254740993`,
      ],
    );
    assert.ok(s.every((x) => x.expect === 1));
  });
  it('INSERT só com as colunas informadas; sem nenhuma, usa os padrões', () => {
    const s = buildStatements(info, { updates: [], inserts: [{ nome: 'Zé', saldo: null }, {}], deletes: [] }, postgresDialect);
    assert.equal(s[0]!.sql, `INSERT INTO "public"."cliente" ("nome", "saldo") VALUES ('Zé', NULL)`);
    assert.equal(s[1]!.sql, 'INSERT INTO "public"."cliente" DEFAULT VALUES');
    assert.equal(buildStatements(info, { updates: [], inserts: [{}], deletes: [] }, mysqlDialect)[0]!.sql, 'INSERT INTO `public`.`cliente` () VALUES ()');
  });
  it('recusa coluna binária, calculada ou desconhecida', () => {
    const bad = (set: Record<string, never | string>) => () =>
      buildStatements(info, { updates: [{ key: { id: 1 }, set }], inserts: [], deletes: [] }, postgresDialect);
    assert.throws(bad({ foto: 'x' }), /cannot be edited/);
    assert.throws(bad({ total: '1' }), /cannot be edited/);
    assert.throws(bad({ nada: '1' }), /Unknown column/);
  });
  it('tabela sem chave primária ou somente leitura não gera comando', () => {
    assert.match(readOnlyReason({ ...info, primaryKey: [] })!, /primary key/);
    assert.throws(() => buildStatements({ ...info, primaryKey: [] }, { updates: [], inserts: [{}], deletes: [] }, postgresDialect), /primary key/);
    assert.throws(() => buildStatements({ ...info, readOnlyReason: 'Views não são editáveis.' }, { updates: [], inserts: [{}], deletes: [] }, postgresDialect), /Views/);
  });
  it('falta de valor da chave primária é erro (nunca um UPDATE sem WHERE)', () => {
    assert.throws(() => buildStatements(info, { updates: [{ key: {}, set: { nome: 'x' } }], inserts: [], deletes: [] }, postgresDialect), /primary key "id"/);
  });
  it('editableColumn', () => {
    assert.deepEqual(info.columns.map(editableColumn), [true, true, true, true, false, false]);
  });
});
