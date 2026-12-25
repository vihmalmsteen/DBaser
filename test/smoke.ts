import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { DuckDBInstance } from '@duckdb/node-api';
import { ConnectionManager } from '../src/core/connections';
import { connectionsTo, databaseKind } from '../src/core/databaseFile';
import { splitStatements, statementAt } from '../src/core/sql';
import type { ConnectionConfig, Secrets } from '../src/core/types';
import { toJsonValue } from '../src/core/values';
import { builtinFactories } from '../src/drivers';
import { SqliteEngine } from '../src/drivers/sqliteEngine';
import { MemoryStore } from './helpers';

const dir = mkdtempSync(join(tmpdir(), 'dbaser-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const p = (name: string) => join(dir, name);

/** Cria os arquivos de exemplo usando o próprio DuckDB. Devolve se o Excel foi possível (precisa de internet na 1ª vez). */
async function makeFixtures(): Promise<{ xlsx: boolean }> {
  writeFileSync(p('meu arquivo.csv'), 'id,nome,nascimento,saldo\n1,Ana,1990-05-17,10.50\n2,Bruno,,7\n3,"Carla, a Grande",2001-12-31,-3.25\n');
  const inst = await DuckDBInstance.create(':memory:');
  const c = await inst.connect();
  await c.run(`COPY (SELECT i AS id, 'item ' || i AS nome FROM range(1, 51) t(i)) TO '${p('itens.parquet').replace(/\\/g, '/')}' (FORMAT parquet)`);
  let xlsx = true;
  try {
    await c.run('INSTALL excel');
    await c.run('LOAD excel');
    await c.run(`COPY (SELECT 1 AS a, 'x' AS b UNION ALL SELECT 2, 'y') TO '${p('planilha.xlsx').replace(/\\/g, '/')}' (FORMAT xlsx, HEADER true)`);
  } catch {
    xlsx = false;
  }
  c.closeSync();
  inst.closeSync();
  return { xlsx };
}

describe('splitStatements', () => {
  it('divide por ; ignorando vazios e comentários soltos', () => {
    const s = splitStatements('select 1;; -- só comentário\n select 2 ;\n/* x */');
    assert.equal(s.length, 2); // o ';;' vazio e o comentário final não viram comandos
    assert.equal(s[0]!.text, 'select 1');
    assert.match(s[1]!.text, /select 2$/); // comentário que antecede o comando fica junto (inofensivo)
  });
  it('respeita strings, identificadores, comentários e $$', () => {
    const sql = `select 'a;b', "c;d"; select 1 -- ; fim\n; do $f$ begin; end $f$; select /* ; */ 3`;
    assert.equal(splitStatements(sql).length, 4);
  });
  it('barra invertida só escapa quando a opção está ligada (MySQL)', () => {
    const sql = `select 'it\\'s; ok'; select 2`;
    assert.equal(splitStatements(sql, { backslashEscapes: true }).length, 2);
    assert.equal(splitStatements(`select 'C:\\'; select 2`).length, 2); // Postgres: \ é literal
  });
  it('statementAt acha o comando sob o cursor', () => {
    const sql = 'select 1;\nselect 2;\nselect 3';
    const s = splitStatements(sql);
    assert.equal(statementAt(s, sql.indexOf('2'))?.text, 'select 2');
    assert.equal(statementAt(s, 0)?.text, 'select 1');
    assert.equal(statementAt(s, sql.length)?.text, 'select 3');
  });
});

describe('toJsonValue', () => {
  it('converte tipos que o JSON não conhece', () => {
    assert.equal(toJsonValue(10n), 10);
    assert.equal(toJsonValue(2n ** 70n), (2n ** 70n).toString());
    assert.equal(toJsonValue(new Date('2020-01-02T03:04:05Z')), '2020-01-02T03:04:05.000Z');
    assert.equal(toJsonValue(new Uint8Array([1, 255])), '0x01ff');
    assert.equal(toJsonValue(NaN), 'NaN');
    assert.deepEqual(toJsonValue({ a: [1n, undefined] }), { a: [1, null] });
  });
});

describe('driver de arquivos (DuckDB)', async () => {
  const { xlsx } = await makeFixtures();
  const store = new MemoryStore();
  const mgr = new ConnectionManager(store, builtinFactories);
  const files = [p('meu arquivo.csv'), p('itens.parquet'), ...(xlsx ? [p('planilha.xlsx')] : [])];
  const conn = await mgr.add({ name: 'arquivos', kind: 'files', options: { files } });

  it('lista um "table" por arquivo, com nome saneado', async () => {
    const d = await mgr.driver(conn.id);
    const root = await d.children();
    assert.deepEqual(root.map((n) => n.label), ['itens', 'meu_arquivo', ...(xlsx ? ['planilha'] : [])]);
    assert.ok(root.every((n) => n.ref.kind === 'table' && n.hasChildren));
  });

  it('lista colunas com tipos inferidos', async () => {
    const d = await mgr.driver(conn.id);
    const cols = await d.children({ kind: 'table', path: ['meu_arquivo'] });
    assert.deepEqual(cols.map((c) => c.label), ['id', 'nome', 'nascimento', 'saldo']);
    assert.match(cols[0]!.description!, /BIGINT/);
    assert.match(cols[2]!.description!, /DATE/);
  });

  it('executa SQL no CSV: vírgula entre aspas, NULL e decimais', async () => {
    const d = await mgr.driver(conn.id);
    const r = await d.execute('SELECT * FROM meu_arquivo ORDER BY id');
    assert.equal(r.rowCount, 3);
    assert.equal(r.rows[2]![1], 'Carla, a Grande');
    assert.equal(r.rows[1]![2], null);
    assert.equal(r.rows[0]![2], '1990-05-17');
    JSON.stringify(r); // tem que ser serializável
  });

  it('lê Parquet e faz agregação', async () => {
    const d = await mgr.driver(conn.id);
    const r = await d.execute('SELECT count(*) AS n, max(id) AS m FROM itens');
    // Inteiros de 64 bits chegam como texto (sem perda de precisão); o grid alinha número pelo TIPO da coluna.
    assert.deepEqual(r.rows, [['50', '50']]);
    assert.match(r.columns[0]!.type, /BIGINT/);
  });

  it('lê Excel', { skip: !xlsx && 'extensão excel indisponível (sem internet?)' }, async () => {
    const d = await mgr.driver(conn.id);
    const r = await d.execute('SELECT * FROM planilha ORDER BY a');
    assert.equal(r.rowCount, 2);
  });

  it('serializa tipos exóticos', async () => {
    const d = await mgr.driver(conn.id);
    const r = await d.execute(
      `SELECT 9007199254740993::BIGINT AS grande, 12.345::DECIMAL(10,3) AS dec, TIMESTAMP '2024-02-29 12:00:00' AS ts,
              {'a': 1, 'b': 'x'} AS st, [1,2,3] AS ls, '\\xDE\\xAD'::BLOB AS bl, 1e400::DOUBLE AS inf`,
    );
    const back = JSON.parse(JSON.stringify(r.rows[0]));
    assert.equal(back[0], '9007199254740993');
    assert.ok(back[1] === 12.345 || back[1] === '12.345');
    assert.deepEqual(back[3], { a: 1, b: 'x' });
    assert.deepEqual(back[4], [1, 2, 3]);
  });

  it('respeita maxRows e marca truncado só quando há mais linhas', async () => {
    const d = await mgr.driver(conn.id);
    const a = await d.execute('SELECT * FROM range(5000)', { maxRows: 100 });
    assert.equal(a.rowCount, 100);
    assert.equal(a.truncated, true);
    const b = await d.execute('SELECT * FROM range(100)', { maxRows: 100 });
    assert.equal(b.rowCount, 100);
    assert.equal(b.truncated, false);
  });

  it('comando sem result set devolve mensagem; erro de SQL rejeita', async () => {
    const d = await mgr.driver(conn.id);
    const ok = await d.execute('CREATE TEMP TABLE t(x INT)');
    assert.equal(ok.message, 'Command executed.');
    assert.equal(ok.columns.length, 0);
    assert.equal((await d.execute('INSERT INTO t VALUES (1),(2)')).message, '2 rows affected.');
    assert.equal((await d.execute('UPDATE t SET x = 9 WHERE x = 1')).message, '1 row affected.');
    await assert.rejects(d.execute('SELEC 1'), /syntax error/i);
  });

  it('cancela consulta longa', async () => {
    const d = await mgr.driver(conn.id);
    const run = d.execute('SELECT count(*) FROM range(100000000000) a, range(1000) b');
    setTimeout(() => void d.cancel?.(), 300);
    await assert.rejects(run, /interrupt/i);
    assert.equal((await d.execute('SELECT 1')).rowCount, 1); // continua utilizável
  });

  it('gerenciador reaproveita driver e dedup conexões simultâneas', async () => {
    const [a, b] = await Promise.all([mgr.driver(conn.id), mgr.driver(conn.id)]);
    assert.equal(a, b);
    await mgr.remove(conn.id);
    assert.equal(mgr.list().length, 0);
    await assert.rejects(mgr.driver(conn.id), /not found/);
  });
});

describe('ConnectionManager.update', () => {
  it('troca nome/opções, mescla segredos e derruba a conexão antiga', async () => {
    const store = new MemoryStore();
    const mgr = new ConnectionManager(store, builtinFactories);
    const c = await mgr.add({ name: 'a', kind: 'duckdb', options: { path: ':memory:' }, secrets: { password: 'p1' } });
    const before = await mgr.driver(c.id);
    let changes = 0;
    mgr.onDidChange(() => changes++);

    await mgr.update(c.id, { name: 'b', secrets: { token: 't1' } });
    assert.equal(mgr.get(c.id)!.name, 'b');
    assert.deepEqual(mgr.get(c.id)!.options, { path: ':memory:' }); // o que não veio não muda
    assert.deepEqual(await store.getSecrets(c.id), { password: 'p1', token: 't1' }); // segredos se mesclam
    assert.equal(changes, 1);
    assert.notEqual(await mgr.driver(c.id), before, 'conexão nova depois da edição');

    await mgr.update(c.id, { options: { path: p('outro.duckdb') }, secrets: {} });
    assert.deepEqual(await store.getSecrets(c.id), { password: 'p1', token: 't1' }); // {} não apaga nada
    assert.equal(mgr.get(c.id)!.options.path, p('outro.duckdb'));
    await assert.rejects(mgr.update('inexistente', { name: 'x' }), /not found/);
    await mgr.disposeAll();
  });
});

describe('driver .duckdb', () => {
  it('schemas → tabelas/views → colunas, e preview', async () => {
    const path = p('banco.duckdb');
    const seed = await DuckDBInstance.create(path);
    const sc = await seed.connect();
    await sc.run('CREATE SCHEMA vendas; CREATE TABLE vendas.pedido(id INTEGER NOT NULL, total DECIMAL(10,2)); CREATE VIEW vendas.grandes AS SELECT * FROM vendas.pedido WHERE total > 100; INSERT INTO vendas.pedido VALUES (1, 50), (2, 500)');
    sc.closeSync();
    seed.closeSync();

    const mgr = new ConnectionManager(new MemoryStore(), builtinFactories);
    const c = await mgr.add({ name: 'meu banco', kind: 'duckdb', options: { path } });
    const d = await mgr.driver(c.id);

    const schemas = await d.children();
    assert.deepEqual(schemas.map((s) => s.label), ['main', 'vendas']);
    const tables = await d.children({ kind: 'schema', path: ['vendas'] });
    assert.deepEqual(tables.map((t) => [t.label, t.ref.kind]), [['grandes', 'view'], ['pedido', 'table']]);
    const cols = await d.children(tables[1]!.ref);
    assert.deepEqual(cols.map((x) => x.description), ['INTEGER · NOT NULL', 'DECIMAL(10,2)']);

    const sql = d.previewQuery!(tables[1]!.ref, 10);
    assert.equal(sql, 'SELECT * FROM "vendas"."pedido" LIMIT 10');
    assert.equal((await d.execute(sql)).rowCount, 2);
    await mgr.disposeAll();
  });
});

/** Banco SQLite de exemplo, criado direto pelo node:sqlite. */
function makeSqlite(path: string): void {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE cliente(id INTEGER PRIMARY KEY AUTOINCREMENT, nome TEXT NOT NULL, saldo REAL, foto BLOB);
    CREATE TABLE pedido(id INTEGER PRIMARY KEY, cliente_id INTEGER REFERENCES cliente(id), total NUMERIC(10,2));
    CREATE VIEW grandes AS SELECT * FROM pedido WHERE total > 100;
    CREATE TABLE enorme(v INTEGER);
    INSERT INTO cliente(nome, saldo, foto) VALUES ('Ana', 10.5, x'DEAD'), ('Bruno', NULL, NULL);
    INSERT INTO pedido VALUES (1, 1, 50), (2, 1, 500), (3, 2, 20);
    INSERT INTO enorme VALUES (9223372036854775807);
  `);
  db.close();
}

describe('SqliteEngine (em processo)', () => {
  const path = p('motor.sqlite');
  makeSqlite(path);
  const e = new SqliteEngine();
  e.open(path);
  after(() => e.close());

  it('lista tabelas e views, sem as internas (sqlite_sequence)', () => {
    const root = e.children();
    assert.deepEqual(root.map((n) => [n.label, n.ref.kind]), [['cliente', 'table'], ['enorme', 'table'], ['grandes', 'view'], ['pedido', 'table']]);
  });

  it('lista colunas com tipo, PK e NOT NULL', () => {
    const cols = e.children({ kind: 'table', path: ['cliente'] });
    assert.deepEqual(cols.map((c) => [c.label, c.description]), [
      ['id', 'INTEGER · PK'], ['nome', 'TEXT · NOT NULL'], ['saldo', 'REAL'], ['foto', 'BLOB'],
    ]);
  });

  it('mantém colunas de mesmo nome (JOIN) e infere tipo de expressões', () => {
    const r = e.execute('SELECT c.id, p.id, 1 + 1 AS soma, 1.5 AS meio, \'a\' AS t, count(*) AS n FROM cliente c JOIN pedido p ON p.cliente_id = c.id GROUP BY p.id ORDER BY p.id', 100);
    assert.deepEqual(r.columns.map((c) => c.name), ['id', 'id', 'soma', 'meio', 't', 'n']);
    assert.deepEqual(r.columns.map((c) => c.type), ['INTEGER', 'INTEGER', 'INTEGER', 'REAL', 'TEXT', 'INTEGER']);
    assert.deepEqual(r.rows[1], [1, 2, 2, 1.5, 'a', 1]);
  });

  it('não perde precisão em inteiros de 64 bits; BLOB vira hex; NULL é null', () => {
    assert.deepEqual(e.execute('SELECT v FROM enorme', 10).rows, [['9223372036854775807']]);
    assert.deepEqual(e.execute('SELECT foto, saldo FROM cliente ORDER BY id', 10).rows, [['0xdead', 10.5], [null, null]]);
  });

  it('mensagens de DML/DDL e erros', () => {
    assert.equal(e.execute("INSERT INTO cliente(nome) VALUES ('Carla')", 10).message, '1 row affected.');
    assert.equal(e.execute("UPDATE cliente SET nome = 'x' WHERE id = -1", 10).message, '0 rows affected.');
    assert.equal(e.execute("DELETE FROM cliente WHERE nome = 'Carla'", 10).message, '1 row affected.');
    assert.equal(e.execute('CREATE TABLE tmp(x)', 10).message, 'Command executed.'); // não repete a contagem do DELETE anterior
    assert.equal(e.execute('-- comentário\n  /* x */ UPDATE tmp SET x = 1', 10).message, '0 rows affected.');
    assert.throws(() => e.execute('SELECT * FROM nao_existe', 10), /no such table/);
  });

  it('respeita maxRows e marca truncado só quando há mais', () => {
    const q = (n: number) => `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${n}) SELECT x FROM c`;
    const a = e.execute(q(5000), 100);
    assert.deepEqual([a.rowCount, a.truncated], [100, true]);
    const b = e.execute(q(100), 100);
    assert.deepEqual([b.rowCount, b.truncated], [100, false]);
  });

  it('recusa arquivo que não é SQLite logo ao abrir', () => {
    writeFileSync(p('lixo.db'), 'isto não é um banco de dados SQLite, é só texto '.repeat(50));
    assert.throws(() => new SqliteEngine().open(p('lixo.db')), /not a database/i);
  });

  it('de que banco é o arquivo: pelo conteúdo, não pela extensão', async () => {
    const start = (file: string) => readFileSync(file).subarray(0, 16);
    assert.equal(databaseKind(start(path)), 'sqlite');
    (await DuckDBInstance.create(p('duck.db'))).closeSync();
    assert.equal(databaseKind(start(p('duck.db'))), 'duckdb');
    assert.equal(databaseKind(start(p('lixo.db'))), undefined);
    assert.equal(databaseKind(new Uint8Array()), undefined);
  });

  it('acha as conexões que já usam um arquivo (no Windows, sem ligar para maiúsculas nem para a barra)', () => {
    const c = (id: string, kind: string, path?: string): ConnectionConfig => ({ id, name: id, kind, options: path === undefined ? {} : { path } });
    const list = [c('a', 'sqlite', p('Loja.db')), c('b', 'duckdb', p('loja.db')), c('c', 'sqlite', p('outra.db')), c('d', 'postgres', p('loja.db')), c('e', 'sqlite'), c('f', 'sqlite', ':memory:')];
    const ids = (path: string, platform: NodeJS.Platform) => connectionsTo(path, list, platform).map((one) => one.id);
    assert.deepEqual(ids(p('loja.db'), 'win32'), ['a', 'b']);
    assert.deepEqual(ids(p('loja.db'), 'linux'), ['b']);
    assert.deepEqual(ids(`${dir}/x/../loja.db`, 'win32'), ['a', 'b']);
    assert.deepEqual(ids(p('nova.db'), 'win32'), []);
  });
});

describe('driver SQLite (processo filho)', () => {
  const path = p('driver.sqlite');
  makeSqlite(path);
  const mgr = new ConnectionManager(new MemoryStore(), builtinFactories);
  after(() => mgr.disposeAll());

  it('lista, consulta e faz preview pelo processo filho', async () => {
    const c = await mgr.add({ name: 'sqlite', kind: 'sqlite', options: { path } });
    const d = await mgr.driver(c.id);
    const root = await d.children();
    assert.deepEqual(root.map((n) => n.label), ['cliente', 'enorme', 'grandes', 'pedido']);
    const sql = d.previewQuery!(root[3]!.ref, 2);
    assert.equal(sql, 'SELECT * FROM "pedido" LIMIT 2');
    assert.equal((await d.execute(sql)).rowCount, 2);
    await assert.rejects(d.execute('SELEC 1'), /syntax error/i);
  });

  it('atende chamadas simultâneas sem misturar respostas', async () => {
    const c = mgr.list()[0]!;
    const d = await mgr.driver(c.id);
    const rs = await Promise.all([1, 2, 3, 4, 5].map((n) => d.execute(`SELECT ${n} AS n`)));
    assert.deepEqual(rs.map((r) => r.rows[0]![0]), [1, 2, 3, 4, 5]);
  });

  it('cancela no meio de um único passo nativo (processo é morto) e se recupera', async () => {
    const d = await mgr.driver(mgr.list()[0]!.id);
    // Sem linhas até o fim: um iterador não teria onde checar cancelamento. Só matar o processo resolve.
    const run = d.execute('WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 4000000000) SELECT count(*) FROM c');
    const started = Date.now();
    setTimeout(() => void d.cancel?.(), 300);
    await assert.rejects(run, /Query canceled\./);
    assert.ok(Date.now() - started < 5000, 'cancelamento demorou');
    // Reabre sozinho e os dados do arquivo continuam lá.
    assert.equal((await d.execute('SELECT count(*) FROM cliente')).rows[0]![0], 2);
  });

  it('dados gravados persistem entre conexões', async () => {
    const d = await mgr.driver(mgr.list()[0]!.id);
    await d.execute("INSERT INTO cliente(nome) VALUES ('Persistido')");
    await mgr.disconnect(mgr.list()[0]!.id);
    const again = await mgr.driver(mgr.list()[0]!.id);
    assert.deepEqual((await again.execute("SELECT nome FROM cliente WHERE nome = 'Persistido'")).rows, [['Persistido']]);
  });

  it('a consulta que vem logo depois de um cancelamento não é cancelada junto', async () => {
    const d = await mgr.driver(mgr.list()[0]!.id);
    const long = assert.rejects(d.execute('WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 4000000000) SELECT count(*) FROM c'), /Query canceled\./);
    await new Promise((r) => setTimeout(r, 50));
    void d.cancel?.(); // ninguém espera: o processo ainda está saindo quando a próxima chega
    assert.deepEqual((await d.execute('SELECT 2')).rows, [[2]]);
    await long;
  });

  it('banco em memória avisa que cancelar descarta o conteúdo', async () => {
    const m = await mgr.add({ name: 'mem', kind: 'sqlite', options: { path: ':memory:' } });
    const d = await mgr.driver(m.id);
    await d.execute('CREATE TABLE t(x)');
    const run = d.execute('WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 4000000000) SELECT count(*) FROM c');
    setTimeout(() => void d.cancel?.(), 200);
    await assert.rejects(run, /in-memory database.*discarded/);
  });

  it('arquivo inválido falha ao conectar, com mensagem útil', async () => {
    const bad = await mgr.add({ name: 'lixo', kind: 'sqlite', options: { path: p('lixo.db') } });
    await assert.rejects(mgr.driver(bad.id), /not a database/i);
  });
});
