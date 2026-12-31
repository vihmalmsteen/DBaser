// Resultado de consulta editável, sem banco: describeEdit com um driver de mentira (resolução da tabela por dialeto, chave primária,
// colunas calculadas/renomeadas, notas), o cache de tabelas e a tradução das alterações da grade (nomes do resultado → da tabela).
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { duckdbDialect, mssqlDialect, mysqlDialect, postgresDialect, sqliteDialect } from '../src/core/dialects';
import type { ResultEdit } from '../src/core/resultEdit';
import { parseChangeSet, remapChanges, resolutionPlan } from '../src/core/resultTable';
import type { Driver, JsonValue, QueryResult, SqlDialect, TableColumn, TableInfo } from '../src/core/types';
import { applyResultChanges, changesSchema, describeEdit, editCache, invalidateEditCache } from '../src/extension/resultEdit';

const col = (name: string, type: string, extra: Partial<TableColumn> = {}): TableColumn => ({ name, type, nullable: true, primaryKey: false, auto: false, generated: false, ...extra });

const CLIENTE: TableInfo = {
  path: ['cliente'],
  columns: [
    col('id', 'INTEGER', { primaryKey: true, auto: true, nullable: false }),
    col('nome', 'TEXT', { nullable: false }),
    col('saldo', 'DECIMAL(10,2)'),
    col('foto', 'BLOB'),
    col('total', 'INTEGER', { generated: true }),
  ],
  primaryKey: ['id'],
  foreignKeys: [],
  incoming: [],
};
const SEMCHAVE: TableInfo = { path: ['log'], columns: [col('msg', 'TEXT')], primaryKey: [], foreignKeys: [], incoming: [] };
const VISAO: TableInfo = { path: ['vw'], columns: [col('id', 'INTEGER', { primaryKey: true })], primaryKey: ['id'], foreignKeys: [], incoming: [], readOnlyReason: 'Views are not editable.' };
const COMPOSTA: TableInfo = {
  path: ['composta'],
  columns: [col('a', 'INTEGER', { primaryKey: true, nullable: false }), col('b', 'VARCHAR(20)', { primaryKey: true, nullable: false }), col('v', 'TEXT')],
  primaryKey: ['a', 'b'],
  foreignKeys: [],
  incoming: [],
};

interface Fake {
  driver: Driver;
  /** SQL que o driver executou (catálogo e gravações). */
  sql: string[];
  /** Caminhos pedidos a `tableInfo`. */
  infoCalls: string[][];
}

/** Driver de mentira: `tableInfo` devolve o que está em `infos` (pelo nome da tabela no fim do caminho); `execute` responde `rows(sql)`. */
function fake(dialect: SqlDialect, infos: TableInfo[], rows: (sql: string) => JsonValue[][] = () => [], kind = 'sqlite'): Fake {
  const f: Fake = { driver: undefined as unknown as Driver, sql: [], infoCalls: [] };
  f.driver = {
    kind,
    dialect,
    async tableInfo(ref: { path: string[] }) {
      f.infoCalls.push(ref.path);
      const found = infos.find((i) => i.path[i.path.length - 1] === ref.path[ref.path.length - 1]);
      if (!found) throw new Error('Table not found: ' + ref.path.join('.'));
      return { ...found, path: ref.path };
    },
    async execute(sql: string): Promise<QueryResult> {
      f.sql.push(sql);
      const r = rows(sql);
      return { columns: [], rows: r, rowCount: r.length, truncated: false, durationMs: 0, affected: 1 };
    },
  } as unknown as Driver;
  return f;
}

const result = (...names: string[]): QueryResult => ({ columns: names.map((name) => ({ name, type: 'text' })), rows: [], rowCount: 0, truncated: false, durationMs: 0 });

/** SQLite: a resolução devolve o nome com as maiúsculas de como a tabela existe (ou nada, se não existe). */
const sqlite = (...infos: TableInfo[]) =>
  fake(sqliteDialect, infos, (sql) => {
    const wanted = /lower\('((?:[^']|'')*)'\)/.exec(sql)?.[1]?.replace(/''/g, "'").toLowerCase();
    const found = infos.find((i) => i.path[i.path.length - 1]!.toLowerCase() === wanted);
    return found ? [[found.path[found.path.length - 1]!]] : [];
  });
const describe1 = (f: Fake, sql: string, ...names: string[]) => describeEdit(f.driver, 'sqlite', sql, result(...names));

beforeEach(() => {
  editCache.ttlMs = 20_000;
  editCache.timeoutMs = 10_000;
  editCache.now = () => Date.now();
});
afterEach(() => {
  editCache.now = () => Date.now();
});

describe('describeEdit: tabela simples (SQLite)', () => {
  it('SELECT * traz o ResultEdit completo', async () => {
    const f = sqlite(CLIENTE);
    const { edit, editNote } = await describe1(f, 'select * from cliente', 'id', 'nome', 'saldo', 'foto', 'total');
    assert.equal(editNote, undefined);
    assert.ok(edit);
    assert.deepEqual(edit.table, { path: ['cliente'], label: 'cliente' });
    assert.deepEqual(edit.primaryKey, ['id']);
    assert.deepEqual(edit.columns.map((c) => [c.name, c.column, c.editable, c.pk, c.auto]), [
      ['id', 'id', true, true, true],
      ['nome', 'nome', true, false, false],
      ['saldo', 'saldo', true, false, false],
      ['foto', 'foto', false, false, false], // binário
      ['total', 'total', false, false, false], // calculada
    ]);
    assert.deepEqual(edit.columns.map((c) => c.family), ['int', 'text', 'decimal', 'binary', 'int']);
    assert.equal(edit.columns[1]!.nullable, false);
    assert.equal(edit.canInsert, true);
    assert.equal(edit.canDelete, true);
  });

  it('valores permitidos (ENUM, CHECK em lista) vão para a coluna do resultado mapeada; renomeada/calculada não leva', async () => {
    const PEDIDO: TableInfo = {
      path: ['pedido'],
      columns: [col('id', 'INTEGER', { primaryKey: true, nullable: false }), col('status', 'TEXT', { values: ['novo', 'pago'] })],
      primaryKey: ['id'],
      foreignKeys: [],
      incoming: [],
    };
    const { edit } = await describe1(sqlite(PEDIDO), 'select id, status, status as s2, upper(status) as u from pedido', 'id', 'status', 's2', 'u');
    assert.deepEqual(edit?.columns.map((c) => [c.name, c.values]), [['id', undefined], ['status', ['novo', 'pago']], ['s2', undefined], ['u', undefined]]);
  });

  it('o caminho usa o nome real da tabela, mesmo escrito com outras maiúsculas', async () => {
    const f = sqlite(CLIENTE);
    const { edit } = await describe1(f, 'select * from CLIENTE', 'id', 'nome', 'saldo', 'foto', 'total');
    assert.deepEqual(edit?.table, { path: ['cliente'], label: 'cliente' });
    assert.deepEqual(f.infoCalls, [['cliente']]);
  });

  it('colunas escolhidas, com apelido da tabela, aspas e maiúsculas diferentes', async () => {
    const f = sqlite(CLIENTE);
    const { edit } = await describe1(f, 'select c.ID, "nome" from cliente as c where c.id > 1 order by 1 limit 5', 'ID', 'nome');
    assert.ok(edit);
    assert.deepEqual(edit.primaryKey, ['ID'], 'a chave tem o nome que tem no resultado');
    assert.deepEqual(edit.columns.map((c) => [c.name, c.column]), [['ID', 'id'], ['nome', 'nome']]);
  });

  it('chave primária composta: todas as colunas precisam estar no resultado', async () => {
    const f = sqlite(COMPOSTA);
    const full = await describe1(f, 'select b, v, a from composta', 'b', 'v', 'a');
    assert.deepEqual(full.edit?.primaryKey, ['a', 'b'], 'na ordem da chave da tabela');
    const half = await describe1(f, 'select a, v from composta', 'a', 'v');
    assert.equal(half.edit, undefined);
    assert.match(half.editNote!, /include the primary key column\(s\) \(a, b\) in the SELECT/);
  });

  it('SELECT sem a chave primária: sem edição e com a nota que diz o que fazer', async () => {
    const f = sqlite(CLIENTE);
    const r = await describe1(f, 'select nome, saldo from cliente', 'nome', 'saldo');
    assert.equal(r.edit, undefined);
    assert.equal(r.editNote, 'To edit these rows, include the primary key column(s) (id) in the SELECT.');
  });

  it('coluna renomeada ou calculada nunca é a coluna da tabela', async () => {
    const f = sqlite(CLIENTE);
    const renamed = await describe1(f, 'select id, nome as apelido, saldo from cliente', 'id', 'apelido', 'saldo');
    assert.deepEqual(renamed.edit!.columns.map((c) => [c.name, c.column, c.editable]), [['id', 'id', true], ['apelido', undefined, false], ['saldo', 'saldo', true]]);
    // upper(nome) AS nome: o nome do resultado é o da coluna da tabela, mas é um cálculo
    const calc = await describe1(f, 'select id, upper(nome) as nome from cliente', 'id', 'nome');
    assert.deepEqual(calc.edit!.columns.map((c) => [c.name, c.column, c.editable]), [['id', 'id', true], ['nome', undefined, false]]);
    // a chave renomeada não vale
    const pk = await describe1(f, 'select id as codigo, nome from cliente', 'codigo', 'nome');
    assert.equal(pk.edit, undefined);
    assert.match(pk.editNote!, /primary key/);
    // chave calculada também
    const pk2 = await describe1(f, 'select id + 0 as id, nome from cliente', 'id', 'nome');
    assert.equal(pk2.edit, undefined);
    assert.ok(pk2.editNote);
  });

  it('estrela junto de colunas calculadas', async () => {
    const f = sqlite(CLIENTE);
    const r = await describe1(f, 'select *, saldo * 2 as dobro from cliente', 'id', 'nome', 'saldo', 'foto', 'total', 'dobro');
    assert.deepEqual(r.edit!.columns.map((c) => c.column), ['id', 'nome', 'saldo', 'foto', 'total', undefined]);
    const front = await describe1(f, 'select 1 as um, t.* from cliente t', 'um', 'id', 'nome', 'saldo', 'foto', 'total');
    assert.deepEqual(front.edit!.columns.map((c) => c.column), [undefined, 'id', 'nome', 'saldo', 'foto', 'total']);
  });

  it('a mesma coluna duas vezes: só a primeira é editável; nomes repetidos no resultado desligam a edição', async () => {
    const f = sqlite(CLIENTE);
    const dup = await describe1(f, 'select id, nome, nome as nome2 from cliente', 'id', 'nome', 'nome2');
    assert.deepEqual(dup.edit!.columns.map((c) => c.column), ['id', 'nome', undefined]);
    const same = await describe1(f, 'select id, id from cliente', 'id', 'id');
    assert.deepEqual(same, {}, 'duas colunas com o mesmo nome: a webview não saberia qual é qual');
  });

  it('canInsert: o SELECT precisa trazer as colunas NOT NULL sem valor padrão', async () => {
    const f = sqlite(CLIENTE);
    assert.equal((await describe1(f, 'select id, nome from cliente', 'id', 'nome')).edit!.canInsert, true);
    assert.equal((await describe1(f, 'select id, saldo from cliente', 'id', 'saldo')).edit!.canInsert, false, 'nome é NOT NULL e ficou de fora');
    // coluna obrigatória que veio, mas calculada/renomeada, também não serve
    assert.equal((await describe1(f, 'select id, upper(nome) as nome from cliente', 'id', 'nome')).edit!.canInsert, false);
  });

  it('tabela sem chave primária e view: nota com o motivo', async () => {
    const f = sqlite(SEMCHAVE, VISAO);
    const a = await describe1(f, 'select * from log', 'msg');
    assert.equal(a.edit, undefined);
    assert.match(a.editNote!, /no primary key/);
    const b = await describe1(f, 'select * from vw', 'id');
    assert.equal(b.edit, undefined);
    assert.equal(b.editNote, 'Views are not editable.');
  });
});

/** Pedido: uma FK simples (cliente), uma composta (filial) e uma tabela que aponta para ele (item). */
const PEDIDO: TableInfo = {
  path: ['pedido'],
  columns: [col('id', 'INTEGER', { primaryKey: true, nullable: false }), col('cliente_id', 'INTEGER'), col('loja', 'INTEGER'), col('filial', 'INTEGER'), col('obs', 'TEXT')],
  primaryKey: ['id'],
  foreignKeys: [
    { name: 'fk_cli', columns: ['cliente_id'], refPath: ['main', 'cliente'], refColumns: ['id'] },
    { name: 'fk_filial', columns: ['loja', 'filial'], refPath: ['main', 'filial'], refColumns: ['loja', 'num'] },
  ],
  incoming: [{ name: 'fk_item', path: ['main', 'item'], columns: ['pedido_id'], refColumns: ['id'] }],
};
/** Sem chave primária (não se edita), mas com chave estrangeira: o relacionamento continua valendo. */
const EVENTO: TableInfo = {
  path: ['evento'],
  columns: [col('pedido_id', 'INTEGER'), col('msg', 'TEXT')],
  primaryKey: [],
  foreignKeys: [{ name: 'fk_ped', columns: ['pedido_id'], refPath: ['main', 'pedido'], refColumns: ['id'] }],
  incoming: [],
};

describe('describeEdit: chaves estrangeiras do resultado (espiar o registro no painel de resultados)', () => {
  const CLI = { columns: ['cliente_id'], label: 'main.cliente(id)', refTable: 'main.cliente', refColumns: ['id'], refPath: ['main', 'cliente'] };
  const FILIAL = { columns: ['loja', 'filial'], label: 'main.filial(loja, num)', refTable: 'main.filial', refColumns: ['loja', 'num'], refPath: ['main', 'filial'] };
  const ITEM = { refColumns: ['id'], label: 'main.item(pedido_id)', path: ['main', 'item'], columns: ['pedido_id'] };

  it('SELECT *: as de ida e as de volta, junto da edição, na ordem da tabela', async () => {
    const r = await describe1(sqlite(PEDIDO), 'select * from pedido', 'id', 'cliente_id', 'loja', 'filial', 'obs');
    assert.ok(r.edit);
    assert.deepEqual(r.relations, { table: { path: ['pedido'], label: 'pedido' }, fks: [CLI, FILIAL], incoming: [ITEM] });
  });

  it('só entra a chave com todas as colunas no resultado (a composta pela metade fica de fora; sem a PK, nada chega nelas)', async () => {
    const r = await describe1(sqlite(PEDIDO), 'select cliente_id, loja, obs from pedido', 'cliente_id', 'loja', 'obs');
    assert.equal(r.edit, undefined, 'sem a chave primária não edita…');
    assert.match(r.editNote!, /primary key/);
    assert.deepEqual(r.relations?.fks, [CLI], '…mas a chave estrangeira continua espiável');
    assert.deepEqual(r.relations?.incoming, []);
  });

  it('os nomes das colunas são os do RESULTADO (maiúsculas como vieram); coluna renomeada ou calculada não carrega a chave', async () => {
    const r = await describe1(sqlite(PEDIDO), 'select ID, LOJA, FILIAL from pedido', 'ID', 'LOJA', 'FILIAL');
    assert.deepEqual(r.relations?.fks, [{ ...FILIAL, columns: ['LOJA', 'FILIAL'] }]);
    assert.deepEqual(r.relations?.incoming, [{ ...ITEM, refColumns: ['ID'] }]);
    const renamed = await describe1(sqlite(PEDIDO), 'select obs, cliente_id as cli, cliente_id + 0 as cliente_id from pedido', 'obs', 'cli', 'cliente_id');
    assert.equal(renamed.relations, undefined);
  });

  it('tabela que não se edita (sem chave primária) com chave estrangeira: nota + relacionamento', async () => {
    const r = await describe1(sqlite(EVENTO), 'select * from evento', 'pedido_id', 'msg');
    assert.equal(r.edit, undefined);
    assert.match(r.editNote!, /no primary key/);
    assert.deepEqual(r.relations?.fks, [{ columns: ['pedido_id'], label: 'main.pedido(id)', refTable: 'main.pedido', refColumns: ['id'], refPath: ['main', 'pedido'] }]);
  });

  it('sem chave estrangeira, ou com nomes repetidos no resultado: sem relations', async () => {
    assert.equal((await describe1(sqlite(CLIENTE), 'select * from cliente', 'id', 'nome', 'saldo', 'foto', 'total')).relations, undefined);
    assert.deepEqual(await describe1(sqlite(PEDIDO), 'select cliente_id, cliente_id from pedido', 'cliente_id', 'cliente_id'), {});
  });
});

describe('describeEdit: o que não é um SELECT simples não ganha edição nem nota', () => {
  const cases: [string, string[]][] = [
    ['select count(*) from cliente', ['count']],
    ['select max(id), min(id) from cliente', ['max', 'min']],
    ['select nome, count(*) from cliente group by nome', ['nome', 'count']],
    ['select distinct nome from cliente', ['nome']],
    ['select c.id, o.id from cliente c join cliente o on o.id = c.id', ['id', 'id']],
    ['select * from cliente, cliente x', ['id']],
    ['select id from cliente union select id from cliente', ['id']],
    ['with x as (select * from cliente) select * from x', ['id']],
    ['select * from (select * from cliente) t', ['id']],
    ['select 1 as um', ['um']],
    ['explain select * from cliente', ['detail']],
    ['pragma table_info(cliente)', ['name']],
    ['insert into cliente (nome) values (\'x\') returning *', ['id', 'nome']],
    ['select id, row_number() over (order by id) from cliente', ['id', 'row_number']],
  ];
  for (const [sql, names] of cases) {
    it(sql, async () => {
      const f = sqlite(CLIENTE);
      assert.deepEqual(await describe1(f, sql, ...names), {});
      assert.deepEqual([f.infoCalls.length, f.sql.length], [0, 0], 'nem chegou a perguntar ao banco');
    });
  }

  it('tabela que não existe, sem permissão ou driver que falha: nada, e nunca lança', async () => {
    const f = sqlite(CLIENTE);
    assert.deepEqual(await describe1(f, 'select * from fantasma', 'id'), {});
    const broken = { kind: 'sqlite', dialect: sqliteDialect, tableInfo: () => { throw new Error('permission denied'); }, execute: () => { throw new Error('boom'); } } as unknown as Driver;
    assert.deepEqual(await describeEdit(broken, 'sqlite', 'select * from cliente', result('id')), {});
    const pg = { ...broken, kind: 'postgres' } as unknown as Driver;
    assert.deepEqual(await describeEdit(pg, 'postgres', 'select * from cliente', result('id')), {});
  });

  it('a largura do resultado não bate com a lista de colunas: nada', async () => {
    const f = sqlite(CLIENTE);
    assert.deepEqual(await describe1(f, 'select id, nome from cliente', 'id'), {});
    assert.deepEqual(await describe1(f, 'select *, * from cliente', 'id', 'nome'), {});
  });

  it('resultado sem colunas (comando sem result set)', async () => {
    const f = sqlite(CLIENTE);
    assert.deepEqual(await describeEdit(f.driver, 'sqlite', 'select * from cliente', result()), {});
  });

  it('bancos que não são SQL com tabela (Mongo, Redis, Databricks) e drivers sem tableInfo são ignorados', async () => {
    const f = sqlite(CLIENTE);
    for (const kind of ['mongo', 'redis', 'databricks', 'outro']) assert.deepEqual(await describeEdit(f.driver, kind, 'select * from cliente', result('id')), {}, kind);
    const bare = { kind: 'sqlite', dialect: sqliteDialect } as unknown as Driver;
    assert.deepEqual(await describeEdit(bare, 'sqlite', 'select * from cliente', result('id')), {});
    const noDialect = { kind: 'sqlite', tableInfo: async () => CLIENTE } as unknown as Driver;
    assert.deepEqual(await describeEdit(noDialect, 'sqlite', 'select * from cliente', result('id')), {});
  });

  it('o catálogo não segura o resultado: passou do tempo, mostra sem edição', async () => {
    editCache.timeoutMs = 30;
    const slow = { kind: 'sqlite', dialect: sqliteDialect, tableInfo: () => new Promise(() => undefined), execute: () => new Promise(() => undefined) } as unknown as Driver;
    const started = Date.now();
    assert.deepEqual(await describeEdit(slow, 'sqlite', 'select * from cliente', result('id')), {});
    assert.ok(Date.now() - started < 1000);
  });
});

describe('describeEdit: cache da tabela', () => {
  it('a mesma tabela não volta ao banco dentro do prazo; depois do prazo volta', async () => {
    let now = 1_000;
    editCache.now = () => now;
    const f = sqlite(CLIENTE);
    await describe1(f, 'select * from cliente', 'id', 'nome', 'saldo', 'foto', 'total');
    await describe1(f, 'select id from cliente where id = 1', 'id');
    await describe1(f, 'SELECT nome FROM cliente', 'nome'); // outra consulta, mesma tabela
    assert.deepEqual([f.sql.length, f.infoCalls.length], [1, 1], 'uma resolução e uma leitura da tabela');
    now += 19_000;
    await describe1(f, 'select id from cliente', 'id');
    assert.deepEqual([f.sql.length, f.infoCalls.length], [1, 1]);
    now += 2_000; // 21 s depois
    await describe1(f, 'select id from cliente', 'id');
    assert.deepEqual([f.sql.length, f.infoCalls.length], [2, 2]);
  });

  it('tabela inexistente também fica no cache (não pergunta de novo a cada execução)', async () => {
    const f = sqlite(CLIENTE);
    await describe1(f, 'select * from fantasma', 'id');
    await describe1(f, 'select * from fantasma', 'id');
    assert.equal(f.sql.length, 1, 'uma consulta ao catálogo só');
  });

  it('cada driver (sessão) tem o seu', async () => {
    const a = sqlite(CLIENTE);
    const b = sqlite(CLIENTE);
    await describe1(a, 'select id from cliente', 'id');
    await describe1(b, 'select id from cliente', 'id');
    assert.deepEqual([a.infoCalls.length, b.infoCalls.length], [1, 1]);
  });

  it('invalidar força a leitura de novo', async () => {
    const f = sqlite(CLIENTE);
    await describe1(f, 'select id from cliente', 'id');
    invalidateEditCache(f.driver);
    await describe1(f, 'select id from cliente', 'id');
    assert.equal(f.infoCalls.length, 2);
  });

  it('o que muda o schema ou o esquema padrão', () => {
    for (const sql of ['CREATE TABLE x(a int)', 'alter table x add b int', 'drop table x', 'USE meubanco', 'SET search_path TO a, b', 'truncate x', 'attach database \'x\' as y', ' -- c\n drop view v', '/* c */ create index i on t(a)', 'exec sp_rename \'a\', \'b\'', 'pragma foreign_keys = on', 'comment on table x is \'y\'']) {
      assert.equal(changesSchema(sql), true, sql);
    }
    for (const sql of ['select * from x', 'insert into x values (1)', 'update x set a = 1', 'delete from x', 'with a as (select 1) select * from a', 'explain select 1', 'values (1)', 'select \'drop\' from x', 'begin', 'commit']) {
      assert.equal(changesSchema(sql), false, sql);
    }
  });
});

describe('resolutionPlan: onde cada banco procura a tabela', () => {
  const plan = (kind: string, dialect: SqlDialect, table: string[], quoted = table.map(() => false)) => resolutionPlan(kind, table, quoted, dialect);

  it('SQLite: o nome real vem do sqlite_master; esquema só main', () => {
    const p = plan('sqlite', sqliteDialect, ['T']) as { queries: string[]; toPath(rows: JsonValue[][]): string[] | undefined };
    assert.match(p.queries[0]!, /FROM sqlite_master WHERE type IN \('table', 'view'\) AND lower\(name\) = lower\('T'\)/);
    assert.deepEqual(p.toPath([['t']]), ['t']);
    assert.equal(p.toPath([]), undefined);
    assert.ok(plan('sqlite', sqliteDialect, ['MAIN', 't']));
    assert.equal(plan('sqlite', sqliteDialect, ['outro', 't']), undefined, 'banco anexado');
    assert.equal(plan('sqlite', sqliteDialect, ['a', 'b', 'c']), undefined);
  });

  it('PostgreSQL: to_regclass com o nome como o servidor o dobra (minúsculas sem aspas; exato com aspas)', () => {
    const p = plan('postgres', postgresDialect, ['Public', 'Users'], [false, false]) as { queries: string[] };
    assert.match(p.queries[0]!, /to_regclass\('"public"\."users"'\)/);
    const q = plan('postgres', postgresDialect, ['Public', 'Users'], [false, true]) as { queries: string[] };
    assert.match(q.queries[0]!, /to_regclass\('"public"\."Users"'\)/);
    const one = plan('postgres', postgresDialect, ['users']) as { queries: string[]; toPath(rows: JsonValue[][]): string[] | undefined };
    assert.match(one.queries[0]!, /to_regclass\('"users"'\)/);
    assert.deepEqual(one.toPath([['meu_esquema', 'users']]), ['meu_esquema', 'users']);
    assert.equal(one.toPath([]), undefined);
    const odd = plan('postgres', postgresDialect, ["O'Brien"], [true]) as { queries: string[] };
    assert.match(odd.queries[0]!, /to_regclass\('"O''Brien"'\)/, 'apóstrofo escapado no literal');
  });

  it('MySQL: banco atual quando não há qualificador; exato primeiro, sem diferenciar maiúsculas depois', () => {
    const p = plan('mysql', mysqlDialect, ['Pedidos']) as { queries: string[]; toPath(rows: JsonValue[][]): string[] | undefined };
    assert.equal(p.queries.length, 2);
    assert.match(p.queries[0]!, /table_schema = DATABASE\(\) AND table_name = 'Pedidos'/);
    assert.match(p.queries[1]!, /LOWER\(table_schema\) = LOWER\(DATABASE\(\)\) AND LOWER\(table_name\) = LOWER\('Pedidos'\)/);
    assert.deepEqual(p.toPath([['loja', 'pedidos']]), ['loja', 'pedidos']);
    const q = plan('mysql', mysqlDialect, ['loja', 'pedidos']) as { queries: string[] };
    assert.match(q.queries[0]!, /table_schema = 'loja'/);
    assert.equal(plan('mysql', mysqlDialect, ['a', 'b', 'c']), undefined);
  });

  it('SQL Server: OBJECT_ID resolve o esquema padrão; com banco no nome consulta o catálogo dele', () => {
    const p = plan('mssql', mssqlDialect, ['Clientes']) as { queries: string[]; toPath(rows: JsonValue[][]): string[] | undefined };
    assert.match(p.queries[0]!, /^SELECT DB_NAME\(\), s\.name, o\.name FROM sys\.objects o JOIN sys\.schemas s .* OBJECT_ID\(N'\[Clientes\]'\) AND o\.type IN \('U', 'V'\)$/);
    assert.deepEqual(p.toPath([['loja', 'dbo', 'Clientes']]), ['loja', 'dbo', 'Clientes']);
    assert.equal(p.toPath([[null, 'dbo', 'x']]), undefined);
    const q = plan('mssql', mssqlDialect, ['vendas', 'dbo', 'Clientes']) as { queries: string[] };
    assert.match(q.queries[0]!, /DB_NAME\(DB_ID\(N'vendas'\)\).* FROM \[vendas\]\.sys\.objects o JOIN \[vendas\]\.sys\.schemas s .* OBJECT_ID\(N'\[vendas\]\.\[dbo\]\.\[Clientes\]'\)/);
  });

  it('DuckDB e arquivos: esquema atual quando não há qualificador; arquivo é só o nome', () => {
    const p = plan('duckdb', duckdbDialect, ['t']) as { queries: string[]; toPath(rows: JsonValue[][]): string[] | undefined };
    assert.match(p.queries[0]!, /table_schema = current_schema\(\) AND lower\(table_name\) = lower\('t'\)/);
    assert.deepEqual(p.toPath([['main', 'T']]), ['main', 'T']);
    const f = plan('files', duckdbDialect, ['clientes']) as { toPath(rows: JsonValue[][]): string[] | undefined };
    assert.deepEqual(f.toPath([['main', 'clientes']]), ['clientes']);
    const three = plan('duckdb', duckdbDialect, ['memory', 'e', 't']) as { queries: string[] };
    assert.match(three.queries[0]!, /lower\(table_schema\) = lower\('e'\) AND lower\(current_database\(\)\) = lower\('memory'\)/);
  });

  it('tipos de conexão que não são SQL de tabela: sem plano', () => {
    assert.equal(plan('mongo', sqliteDialect, ['x']), undefined);
  });
});

describe('describeEdit: resolução por banco (consultas ao catálogo)', () => {
  it('PostgreSQL: o caminho vem do catálogo, a tabela é lida por ele e a nota/edição seguem', async () => {
    const f = fake(postgresDialect, [{ ...CLIENTE, path: ['vendas', 'cliente'] }], (sql) => (/to_regclass/.test(sql) ? [['vendas', 'cliente']] : []), 'postgres');
    const r = await describeEdit(f.driver, 'postgres', 'select id, nome from Cliente', result('id', 'nome'));
    assert.deepEqual(r.edit?.table, { path: ['vendas', 'cliente'], label: 'vendas.cliente' });
    assert.equal(f.sql.length, 1);
    assert.match(f.sql[0]!, /to_regclass\('"cliente"'\)/);
    assert.deepEqual(f.infoCalls, [['vendas', 'cliente']]);
  });

  it('MySQL: sem acerto exato cai na busca sem diferenciar maiúsculas, e só uma vez', async () => {
    let n = 0;
    const f = fake(mysqlDialect, [CLIENTE], (sql) => (/LOWER\(table_name\)/.test(sql) ? [['loja', 'cliente']] : (n++, [])), 'mysql');
    const r = await describeEdit(f.driver, 'mysql', 'select * from CLIENTE', result('id', 'nome', 'saldo', 'foto', 'total'));
    assert.deepEqual(r.edit?.table.path, ['loja', 'cliente']);
    assert.equal(f.sql.length, 2);
    assert.equal(n, 1);
    await describeEdit(f.driver, 'mysql', 'select * from CLIENTE', result('id', 'nome', 'saldo', 'foto', 'total'));
    assert.equal(f.sql.length, 2, 'o cache vale também para a resolução');
  });

  it('MySQL: tabela inexistente = nada', async () => {
    const f = fake(mysqlDialect, [CLIENTE], () => [], 'mysql');
    assert.deepEqual(await describeEdit(f.driver, 'mysql', 'select * from fantasma', result('id')), {});
    assert.equal(f.infoCalls.length, 0);
  });

  it('SQL Server: TOP e colchetes', async () => {
    const f = fake(mssqlDialect, [CLIENTE], (sql) => (/OBJECT_ID/.test(sql) ? [['loja', 'dbo', 'cliente']] : []), 'mssql');
    const r = await describeEdit(f.driver, 'mssql', 'SELECT TOP 10 [id], [nome] FROM [dbo].[Cliente] WHERE [id] > 1', result('id', 'nome'));
    assert.deepEqual(r.edit?.table.path, ['loja', 'dbo', 'cliente']);
    assert.equal(r.edit?.table.label, 'dbo.cliente');
    assert.match(f.sql[0]!, /OBJECT_ID\(N'\[dbo\]\.\[Cliente\]'\)/);
  });

  it('DuckDB e arquivos: caminho com esquema; arquivo só o nome (somente leitura, com nota)', async () => {
    const f = fake(duckdbDialect, [CLIENTE], () => [['main', 'cliente']], 'duckdb');
    const r = await describeEdit(f.driver, 'duckdb', 'select * from cliente', result('id', 'nome', 'saldo', 'foto', 'total'));
    assert.deepEqual(r.edit?.table.path, ['main', 'cliente']);
    const file = fake(duckdbDialect, [{ ...CLIENTE, readOnlyReason: 'Files are read-only.' }], () => [['main', 'cliente']], 'duckdb');
    const r2 = await describeEdit(file.driver, 'files', 'select * from cliente', result('id', 'nome', 'saldo', 'foto', 'total'));
    assert.deepEqual(r2, { editNote: 'Files are read-only.' });
    assert.deepEqual(file.infoCalls, [['cliente']]);
  });
});

describe('alterações da grade: nomes do resultado → da tabela', () => {
  const EDIT: ResultEdit = {
    table: { path: ['cliente'], label: 'cliente' },
    primaryKey: ['codigo'],
    columns: [
      { name: 'codigo', column: 'id', type: 'INTEGER', family: 'int', nullable: false, pk: true, auto: true, editable: true },
      { name: 'nome', column: 'nome', type: 'TEXT', family: 'text', nullable: false, pk: false, auto: false, editable: true },
      { name: 'dobro', type: 'text', family: 'text', nullable: true, pk: false, auto: false, editable: false },
      { name: 'foto', column: 'foto', type: 'BLOB', family: 'binary', nullable: true, pk: false, auto: false, editable: false },
    ],
    canInsert: true,
    canDelete: true,
  };
  const changes = (c: Record<string, unknown>) => ({ updates: [], inserts: [], deletes: [], ...c });

  it('chave e valores são renomeados', () => {
    const out = remapChanges(EDIT, parseChangeSet(changes({
      updates: [{ key: { codigo: 7 }, set: { nome: 'Ana' } }],
      inserts: [{ nome: 'Bia' }],
      deletes: [{ key: { codigo: '9007199254740993' } }],
    })));
    assert.deepEqual(out, {
      updates: [{ key: { id: 7 }, set: { nome: 'Ana' } }],
      inserts: [{ nome: 'Bia' }],
      deletes: [{ key: { id: '9007199254740993' } }],
    });
  });

  it('recusa coluna desconhecida, calculada/renomeada e que não aceita edição', () => {
    const go = (c: Record<string, unknown>) => () => remapChanges(EDIT, parseChangeSet(changes(c)));
    assert.throws(go({ updates: [{ key: { codigo: 1 }, set: { fantasma: 1 } }] }), /Unknown column: fantasma/);
    assert.throws(go({ updates: [{ key: { codigo: 1 }, set: { dobro: 1 } }] }), /Unknown column: dobro/);
    assert.throws(go({ updates: [{ key: { codigo: 1 }, set: { foto: 'x' } }] }), /Column "foto" cannot be edited/);
    assert.throws(go({ inserts: [{ foto: 'x' }] }), /cannot be edited/);
    assert.throws(go({ inserts: [{ id: 1 }] }), /Unknown column: id/, 'o nome da tabela não vale: só o do resultado');
    assert.throws(go({ deletes: [{ key: { id: 1 } }] }), /Unknown column: id/);
  });

  it('canInsert/canDelete falsos recusam', () => {
    assert.throws(() => remapChanges({ ...EDIT, canInsert: false }, parseChangeSet(changes({ inserts: [{ nome: 'x' }] }))), /does not accept new rows/);
    assert.throws(() => remapChanges({ ...EDIT, canDelete: false }, parseChangeSet(changes({ deletes: [{ key: { codigo: 1 } }] }))), /does not allow deleting rows/);
  });

  it('formato inválido', () => {
    for (const bad of [undefined, null, 5, 'x', [], {}, { updates: [], inserts: [] }, { updates: {}, inserts: [], deletes: [] }, changes({ updates: [{ key: { a: 1 } }] }), changes({ updates: [{ key: 1, set: {} }] }),
      changes({ inserts: ['x'] }), changes({ inserts: [[1]] }), changes({ deletes: [{}] }), changes({ deletes: [null] }), changes({ inserts: [{ a: undefined }] }), changes({ inserts: [{ a: () => 1 }] }),
      changes({ inserts: [{ a: NaN }] }), changes({ updates: [{ key: { a: 1 }, set: { b: Symbol('x') } }] })]) {
      assert.throws(() => parseChangeSet(bad), /Invalid changes/, JSON.stringify(bad));
    }
    // valores JSON de todo tipo passam
    assert.doesNotThrow(() => parseChangeSet(changes({ inserts: [{ a: null, b: true, c: 1.5, d: 'x', e: [1, { f: null }], g: { h: [] } }] })));
  });

  it('applyResultChanges grava pelo mesmo caminho da aba de dados (transação, 1 linha por comando) e esquece o cache', async () => {
    const f = sqlite(CLIENTE);
    await describe1(f, 'select id, nome from cliente', 'id', 'nome'); // põe a tabela no cache
    const calls = f.infoCalls.length;
    const { edit } = await describe1(f, 'select id as codigo, nome from cliente', 'codigo', 'nome');
    assert.equal(edit, undefined);
    const ok = (await describe1(f, 'select id, nome, saldo from cliente', 'id', 'nome', 'saldo')).edit!;
    const done = await applyResultChanges(f.driver, ok, undefined, changes({
      updates: [{ key: { id: 1 }, set: { nome: "O'Brien", saldo: '10.50' } }],
      inserts: [{ nome: 'Nova' }],
      deletes: [{ key: { id: 2 } }],
    }));
    assert.equal(done.statements, 3);
    assert.deepEqual(f.sql.slice(-5), [
      'BEGIN',
      'DELETE FROM "cliente" WHERE "id" = 2',
      `UPDATE "cliente" SET "nome" = 'O''Brien', "saldo" = 10.50 WHERE "id" = 1`,
      `INSERT INTO "cliente" ("nome") VALUES ('Nova')`,
      'COMMIT',
    ]);
    assert.equal(f.infoCalls.length, calls + 1, 'leu a tabela na hora de gravar (não usou o cache)');
    await describe1(f, 'select id from cliente', 'id');
    assert.equal(f.infoCalls.length, calls + 2, 'e o cache foi esquecido depois da gravação');
  });

  it('applyResultChanges: um comando que não afeta 1 linha desfaz tudo', async () => {
    const f = sqlite(CLIENTE);
    const original = f.driver.execute.bind(f.driver);
    // o UPDATE não acha a linha (outra sessão a apagou)
    f.driver.execute = async (sql: string) => {
      const r = await original(sql);
      return /^UPDATE/.test(sql) ? { ...r, affected: 0 } : r;
    };
    const { edit } = await describe1(f, 'select id, nome from cliente', 'id', 'nome');
    await assert.rejects(() => applyResultChanges(f.driver, edit!, undefined, changes({ updates: [{ key: { id: 1 }, set: { nome: 'x' } }] })), /no longer exists/);
    assert.equal(f.sql.at(-1), 'ROLLBACK');
  });

  it('applyResultChanges: sem tableInfo no driver, e coluna que sumiu da tabela', async () => {
    const f = sqlite(CLIENTE);
    const { edit } = await describe1(f, 'select id, nome from cliente', 'id', 'nome');
    const bare = { dialect: sqliteDialect } as unknown as Driver;
    await assert.rejects(() => applyResultChanges(bare, edit!, undefined, changes({})), /does not support editing data/);
    // a tabela mudou desde a consulta: a coluna não existe mais
    const changed = fake(sqliteDialect, [{ ...CLIENTE, columns: CLIENTE.columns.filter((c) => c.name !== 'nome') }]);
    await assert.rejects(() => applyResultChanges(changed.driver, edit!, undefined, changes({ updates: [{ key: { id: 1 }, set: { nome: 'x' } }] })), /Unknown column: nome/);
    assert.deepEqual(changed.sql, [], 'nada foi enviado ao banco');
  });
});

describe('ResultCommit: gravar as edições do painel e repetir a consulta', () => {
  const SQL = 'select id, nome from cliente order by id';

  async function fixture(options: { busy?: boolean } = {}) {
    const f = sqlite(CLIENTE);
    const { edit } = await describe1(f, SQL, 'id', 'nome');
    const calls: string[] = [];
    const runs: { connectionId: string; script: { text: string }; title: string; options: Record<string, unknown> }[] = [];
    const notified: Record<string, unknown>[] = [];
    let busy = options.busy ?? false;
    const runner = {
      async exclusive<T>(connectionId: string, fn: (d: Driver) => Promise<T>): Promise<T> {
        if (busy) throw new Error('A query is already running on this connection.');
        busy = true;
        calls.push(`exclusive:${connectionId}`);
        try {
          return await fn(f.driver);
        } finally {
          busy = false;
        }
      },
      async run(connectionId: string, script: { text: string }, title: string, runOptions: Record<string, unknown>) {
        calls.push('run');
        runs.push({ connectionId, script, title, options: runOptions });
        return undefined;
      },
    };
    const results = {
      edit,
      source: { connectionId: 'c1', sql: SQL },
      last: { type: 'result', title: 'Minha conexão', result: result('id', 'nome'), limit: { rows: 50, all: false } },
      notify: (m: Record<string, unknown>) => void notified.push(m),
    };
    const { ResultCommit } = await import('../src/extension/resultCommit');
    return { f, calls, runs, notified, results, commit: new ResultCommit(runner as never, results as never) };
  }

  it('grava numa operação exclusiva e repete a MESMA consulta, com o mesmo limite, sem histórico e mantendo a rolagem', async () => {
    const x = await fixture();
    await x.commit.commit({ updates: [{ key: { id: 1 }, set: { nome: 'Ana' } }], inserts: [{ nome: 'Bia' }], deletes: [] });
    assert.deepEqual(x.calls, ['exclusive:c1', 'run']);
    assert.deepEqual(x.f.sql.slice(-4), ['BEGIN', `UPDATE "cliente" SET "nome" = 'Ana' WHERE "id" = 1`, `INSERT INTO "cliente" ("nome") VALUES ('Bia')`, 'COMMIT']);
    assert.deepEqual(x.runs, [{
      connectionId: 'c1',
      script: { text: SQL },
      title: 'Minha conexão',
      options: { record: false, keepScroll: true, notice: '2 changes saved.', noticeLevel: 'info', limit: { rows: 50, all: false } },
    }]);
    assert.deepEqual(x.notified, []);
  });

  it('uma alteração só: aviso no singular', async () => {
    const x = await fixture();
    await x.commit.commit({ updates: [], inserts: [], deletes: [{ key: { id: 3 } }] });
    assert.equal(x.runs[0]!.options.notice, '1 change saved.');
  });

  it('o banco recusa: a grade recebe o erro, a consulta não é repetida e nada fica pela metade', async () => {
    const x = await fixture();
    const original = x.f.driver.execute.bind(x.f.driver);
    x.f.driver.execute = async (sql: string) => {
      if (/^INSERT/.test(sql)) throw new Error('UNIQUE constraint failed');
      return original(sql);
    };
    await x.commit.commit({ updates: [], inserts: [{ nome: 'a' }, { nome: 'b' }], deletes: [] });
    assert.deepEqual(x.runs, []);
    assert.equal(x.f.sql.at(-1), 'ROLLBACK');
    assert.deepEqual(x.notified.map((m) => [m.type, m.level, m.message]), [['table:status', 'error', 'Change 1 of 2: UNIQUE constraint failed']]);
  });

  it('coluna inválida ou formato inválido: erro na grade, nada enviado ao banco', async () => {
    const x = await fixture();
    await x.commit.commit({ updates: [{ key: { id: 1 }, set: { fantasma: 1 } }], inserts: [], deletes: [] });
    await x.commit.commit('lixo');
    assert.deepEqual(x.notified.map((m) => m.message), ['Unknown column: fantasma', 'Invalid changes.']);
    assert.deepEqual(x.f.sql.filter((s) => !/sqlite_master/.test(s)), []);
    assert.deepEqual(x.runs, []);
  });

  it('conexão ocupada com outra consulta: recusa (a operação é uma por conexão) e avisa a grade', async () => {
    const x = await fixture({ busy: true });
    await x.commit.commit({ updates: [{ key: { id: 1 }, set: { nome: 'Ana' } }], inserts: [], deletes: [] });
    assert.deepEqual(x.notified.map((m) => [m.level, m.message]), [['error', 'A query is already running on this connection.']]);
    assert.deepEqual(x.runs, []);
  });

  it('a grade já mostra outra coisa (sem edição, erro, nada): ignora', async () => {
    const x = await fixture();
    const changes = { updates: [{ key: { id: 1 }, set: { nome: 'Ana' } }], inserts: [], deletes: [] };
    const results = x.results as Record<string, unknown>;
    results.edit = undefined;
    await x.commit.commit(changes);
    results.edit = (await describe1(x.f, SQL, 'id', 'nome')).edit;
    results.last = { type: 'error', title: 'T', message: 'x' };
    await x.commit.commit(changes);
    results.last = undefined;
    await x.commit.commit(changes);
    assert.deepEqual([x.calls, x.runs, x.notified], [[], [], []]);
  });
});
