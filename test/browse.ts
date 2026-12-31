// A árvore em detalhe (Driver.browse / Driver.definition) contra bancos de verdade: pastas por tipo de objeto, contagens, linhas e
// tamanhos, e as definições lidas do banco (conferidas RECRIANDO o objeto com o texto lido). PostgreSQL, MySQL e SQL Server precisam
// dos contêineres (npm run test:db); SQLite e DuckDB rodam em processo.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ConnectionManager } from '../src/core/connections';
import { splitStatements } from '../src/core/sql';
import type { Driver, NodeRef, Secrets, TreeNode } from '../src/core/types';
import { builtinFactories } from '../src/drivers';
import { MemoryStore, reachable } from './helpers';

const labels = (nodes: TreeNode[]) => nodes.map((n) => n.label);
const byLabel = (nodes: TreeNode[], label: string): TreeNode => {
  const n = nodes.find((x) => x.label === label);
  assert.ok(n, `não achei "${label}" entre: ${labels(nodes).join(', ')}`);
  return n;
};
/** Entra numa pasta (por nome) a partir de um nó, com o driver. */
const open = async (d: Driver, from: TreeNode, ...path: string[]): Promise<TreeNode[]> => {
  let nodes = await d.browse!(from.ref);
  for (const name of path) nodes = await d.browse!(byLabel(nodes, name).ref);
  return nodes;
};
const tmp = mkdtempSync(join(tmpdir(), 'dbaser-browse-'));
after(() => void 0);

interface Spec {
  title: string;
  kind: string;
  port?: number;
  options: () => Record<string, string | string[]>;
  secrets?: Secrets;
}

/** Abre um driver de teste (o gerenciador de conexões do próprio DBaser). */
async function connect(spec: Spec): Promise<{ driver: Driver; mgr: ConnectionManager; id: string }> {
  const mgr = new ConnectionManager(new MemoryStore(), builtinFactories);
  const id = (await mgr.add({ name: spec.title, kind: spec.kind, options: spec.options(), ...(spec.secrets ? { secrets: spec.secrets } : {}) })).id;
  return { driver: await mgr.driver(id), mgr, id };
}
const run = async (d: Driver, statements: string[]): Promise<void> => {
  for (const s of statements) await d.execute(s);
};
/** Roda um texto com vários comandos (uma definição pode começar com `USE`) do jeito que o editor do DBaser o faria. */
const runScript = async (d: Driver, text: string): Promise<void> => {
  for (const s of splitStatements(text, d.splitOptions)) await d.execute(s.text);
};

const PG: Spec = {
  title: 'PostgreSQL',
  kind: 'postgres',
  port: Number(process.env.DBASER_TEST_PG_PORT ?? 55432),
  options: () => ({ host: '127.0.0.1', port: process.env.DBASER_TEST_PG_PORT ?? '55432', user: 'postgres', database: 'dbaser', ssl: 'prefer' }),
  secrets: { password: 'dbaser' },
};

describe('PostgreSQL: árvore em detalhe', async () => {
  if (!PG.port || !(await reachable(PG.port))) {
    it('PostgreSQL de teste não está de pé (npm run test:db): pulado', { skip: true }, () => undefined);
    return;
  }
  let d: Driver;
  let mgr: ConnectionManager;
  let id: string;
  let db: TreeNode;
  let schema: TreeNode[];
  const SETUP = [
    'DROP SCHEMA IF EXISTS dbaser_browse CASCADE',
    'DROP SERVER IF EXISTS dbaser_browse_srv CASCADE',
    'DROP EXTENSION IF EXISTS file_fdw CASCADE',
    'CREATE SCHEMA dbaser_browse',
    'CREATE TABLE dbaser_browse.clientes(id serial PRIMARY KEY, nome text)',
    "INSERT INTO dbaser_browse.clientes(nome) SELECT 'c' || g FROM generate_series(1, 120) g",
    'ANALYZE dbaser_browse.clientes',
    'CREATE TABLE dbaser_browse.vazia(id int)',
    'CREATE TABLE dbaser_browse.particionada(id int, ano int) PARTITION BY RANGE (ano)',
    'CREATE VIEW dbaser_browse.vw_clientes AS SELECT id, nome FROM dbaser_browse.clientes',
    'CREATE MATERIALIZED VIEW dbaser_browse.mv_total AS SELECT count(*) AS n FROM dbaser_browse.clientes',
    "CREATE FUNCTION dbaser_browse.dobro(x integer) RETURNS integer LANGUAGE sql AS 'SELECT x * 2'",
    "CREATE FUNCTION dbaser_browse.dobro(x numeric) RETURNS numeric LANGUAGE sql AS 'SELECT x * 2'",
    'CREATE PROCEDURE dbaser_browse.zera(INOUT n integer) LANGUAGE plpgsql AS $$ BEGIN n := 0; END $$',
    'CREATE SEQUENCE dbaser_browse.seq_a START 10 INCREMENT BY 5',
    "CREATE TYPE dbaser_browse.humor AS ENUM ('feliz', 'não é triste', 'triste')",
    'CREATE DOMAIN dbaser_browse.cpf AS text NOT NULL DEFAULT \'0\' CHECK (length(VALUE) >= 1)',
    'CREATE TYPE dbaser_browse.ponto AS (x int, y int)',
    'CREATE EXTENSION file_fdw',
    'CREATE SERVER dbaser_browse_srv FOREIGN DATA WRAPPER file_fdw',
    "CREATE FOREIGN TABLE dbaser_browse.externa(a text) SERVER dbaser_browse_srv OPTIONS (filename '/etc/hostname')",
  ];

  before(async () => {
    ({ driver: d, mgr, id } = await connect(PG));
    await run(d, SETUP);
    db = (await d.browse!())[0]!;
    schema = await open(d, db, 'Schemas', 'dbaser_browse');
  });
  after(async () => {
    await run(d, ['DROP SCHEMA IF EXISTS dbaser_browse CASCADE', 'DROP SERVER IF EXISTS dbaser_browse_srv CASCADE', 'DROP EXTENSION IF EXISTS file_fdw CASCADE']).catch(() => undefined);
    await mgr.disconnect(id);
  });

  it('a raiz é o banco, com o tamanho; só tem o banco (o ER dele não é um esquema de mesmo nome)', async () => {
    const roots = await d.browse!();
    assert.equal(roots.length, 1);
    assert.equal(roots[0]!.label, 'dbaser');
    assert.match(roots[0]!.description ?? '', /^\d+(\.\d)?(KB|MB|GB)/);
    assert.deepEqual(roots[0]!.ref, { kind: 'database', path: [], meta: { name: 'dbaser' } });
    assert.equal(roots[0]!.scope, undefined);
  });

  it('o banco tem Esquemas e Servidores Externos, com contagem', async () => {
    const inside = await d.browse!(db.ref);
    assert.deepEqual(labels(inside), ['Schemas', 'Foreign servers']);
    assert.ok(Number(inside[0]!.description) >= 4, 'public, information_schema, pg_catalog e dbaser_browse');
    assert.equal(inside[1]!.description, '1');
  });

  it('esquemas: os do usuário primeiro (public marcado como padrão), os do sistema por último', async () => {
    const schemas = await open(d, db, 'Schemas');
    const names = labels(schemas);
    assert.ok(names.indexOf('dbaser_browse') < names.indexOf('information_schema'));
    assert.deepEqual(names.slice(-2), ['information_schema', 'pg_catalog']);
    assert.equal(byLabel(schemas, 'public').description, 'Default');
    assert.equal(byLabel(schemas, 'pg_catalog').description, 'system');
    assert.ok(!names.some((n) => /^pg_(toast|temp)/.test(n)), 'pg_toast e pg_temp ficam de fora');
    assert.equal(byLabel(schemas, 'dbaser_browse').ref.kind, 'schema', 'o nó do esquema continua sendo um esquema (o ER abre por ele)');
    assert.deepEqual(byLabel(schemas, 'dbaser_browse').ref.path, ['dbaser_browse']);
  });

  it('esquemas do sistema: views do information_schema e tabelas do pg_catalog por dentro; somente leitura na aba de dados', async () => {
    const schemas = await open(d, db, 'Schemas');
    const info = await d.browse!(byLabel(schemas, 'information_schema').ref);
    assert.ok(Number(byLabel(info, 'Database views').description) > 30, JSON.stringify(info.map((g) => [g.label, g.description])));
    const views = await d.browse!(byLabel(info, 'Database views').ref);
    assert.ok(labels(views).includes('tables'));
    assert.ok(labels(await d.browse!(byLabel(views, 'tables').ref)).includes('table_name'), 'colunas por dentro');
    const cat = await d.browse!(byLabel(schemas, 'pg_catalog').ref);
    assert.ok(labels(await d.browse!(byLabel(cat, 'Tables').ref)).includes('pg_class'));
    assert.match((await d.tableInfo!({ kind: 'table', path: ['pg_catalog', 'pg_class'] })).readOnlyReason!, /System objects are read-only/);
    assert.match((await d.tableInfo!({ kind: 'view', path: ['information_schema', 'tables'] })).readOnlyReason!, /System objects are read-only/);
  });

  it('o esquema tem uma pasta para cada tipo de objeto, com a contagem (zero: sem número e sem seta)', () => {
    assert.deepEqual(labels(schema), ['Tables', 'Foreign tables', 'Database views', 'Materialized views', 'Stored procedures', 'Functions', 'Sequences', 'Types']);
    const counts = Object.fromEntries(schema.map((n) => [n.label, n.description]));
    assert.deepEqual(counts, {
      Tables: '3',
      'Foreign tables': '1',
      'Database views': '1',
      'Materialized views': '1',
      'Stored procedures': '1',
      Functions: '2',
      Sequences: '2',
      Types: '3',
    });
    assert.ok(schema.every((n) => n.hasChildren && n.ref.kind === 'folder'));
  });

  it('tabelas: linhas (estimadas) e tamanho; partição e vazia; as colunas vêm de dentro da tabela', async () => {
    const tables = await open(d, db, 'Schemas', 'dbaser_browse', 'Tables');
    assert.deepEqual(labels(tables), ['clientes', 'particionada', 'vazia']);
    assert.match(byLabel(tables, 'clientes').description!, /^~120 rows, \d+KB$/);
    assert.match(byLabel(tables, 'particionada').description!, /^partitioned/);
    assert.equal(byLabel(tables, 'vazia').description, undefined, 'tabela vazia e sem índice: nada a dizer');
    assert.ok(byLabel(tables, 'clientes').tooltip?.includes('estimate'));
    const t = byLabel(tables, 'clientes');
    assert.deepEqual(t.ref, { kind: 'table', path: ['dbaser_browse', 'clientes'] }, 'mesmo endereço do `children`: a aba de dados e o ER continuam funcionando');
    assert.deepEqual(labels(await d.browse!(t.ref)), ['id', 'nome']);
    assert.deepEqual(await d.browse!(t.ref), await d.children(t.ref), 'colunas iguais às do `children`');
  });

  it('tabela externa (com o servidor), view e view materializada', async () => {
    const ext = await open(d, db, 'Schemas', 'dbaser_browse', 'Foreign tables');
    assert.deepEqual(labels(ext), ['externa']);
    assert.equal(ext[0]!.description, 'foreign (dbaser_browse_srv)');
    assert.equal(ext[0]!.ref.kind, 'table');
    const views = await open(d, db, 'Schemas', 'dbaser_browse', 'Database views');
    assert.deepEqual(views.map((v) => [v.label, v.ref.kind, v.description]), [['vw_clientes', 'view', undefined]]);
    const mv = await open(d, db, 'Schemas', 'dbaser_browse', 'Materialized views');
    assert.equal(mv[0]!.ref.kind, 'view', 'abre na aba de dados como as views');
    assert.match(mv[0]!.description!, /^materialized, /);
  });

  it('funções (com sobrecarga: cada assinatura é um item) e procedimentos', async () => {
    const fns = await open(d, db, 'Schemas', 'dbaser_browse', 'Functions');
    assert.deepEqual(fns.map((f) => [f.label, f.description, f.ref.kind]), [
      ['dobro(x integer)', '→ integer', 'function'],
      ['dobro(x numeric)', '→ numeric', 'function'],
    ]);
    assert.notEqual(fns[0]!.ref.meta?.oid, fns[1]!.ref.meta?.oid, 'o oid distingue as sobrecargas');
    assert.equal(fns[0]!.hasChildren, false);
    const procs = await open(d, db, 'Schemas', 'dbaser_browse', 'Stored procedures');
    assert.deepEqual(procs.map((p) => [p.label, p.description, p.ref.kind]), [['zera(INOUT n integer)', undefined, 'procedure']]);
  });

  it('sequências e tipos (enum, domínio, composto)', async () => {
    const seqs = await open(d, db, 'Schemas', 'dbaser_browse', 'Sequences');
    assert.deepEqual(labels(seqs), ['clientes_id_seq', 'seq_a']);
    assert.equal(byLabel(seqs, 'seq_a').description, 'bigint, unused');
    assert.match(byLabel(seqs, 'clientes_id_seq').description!, /^integer, /);
    const types = await open(d, db, 'Schemas', 'dbaser_browse', 'Types');
    assert.deepEqual(types.map((t) => [t.label, t.description]), [['cpf', 'domain'], ['humor', 'enum (3 values)'], ['ponto', 'composite']]);
    assert.ok(types.every((t) => t.ref.kind === 'type' && t.ref.meta?.oid));
  });

  it('o que veio de uma extensão (file_fdw) não vira "função do usuário" em public', async () => {
    const pub = await open(d, db, 'Schemas', 'public');
    const fns = byLabel(pub, 'Functions');
    assert.equal(fns.hasChildren, false, 'file_fdw_handler/file_fdw_validator são da extensão');
  });

  it('servidores externos', async () => {
    const servers = await open(d, db, 'Foreign servers');
    assert.deepEqual(servers.map((s) => [s.label, s.description, s.ref.kind]), [['dbaser_browse_srv', 'file_fdw', 'server']]);
  });

  it('o catálogo plano continua o mesmo (autocomplete e ER dependem dele): esquemas → tabelas/views → colunas', async () => {
    const roots = await d.children();
    assert.ok(roots.every((n) => n.ref.kind === 'schema'));
    const items = await d.children({ kind: 'schema', path: ['dbaser_browse'] });
    assert.deepEqual(items.map((n) => [n.label, n.ref.kind]), [
      ['clientes', 'table'], ['externa', 'table'], ['mv_total', 'view'], ['particionada', 'table'], ['vazia', 'table'], ['vw_clientes', 'view'],
    ]);
  });

  describe('definições (recriando o objeto com o texto lido)', () => {
    const def = async (ref: NodeRef) => d.definition!(ref);

    it('função: o texto cria de novo a mesma função', async () => {
      const fns = await open(d, db, 'Schemas', 'dbaser_browse', 'Functions');
      const text = await def(fns[0]!.ref);
      assert.match(text, /CREATE OR REPLACE FUNCTION dbaser_browse\.dobro\(x integer\)/);
      await d.execute('DROP FUNCTION dbaser_browse.dobro(integer)');
      await d.execute(text);
      assert.equal((await d.execute('SELECT dbaser_browse.dobro(21)')).rows[0]![0], 42);
    });

    it('procedimento', async () => {
      const procs = await open(d, db, 'Schemas', 'dbaser_browse', 'Stored procedures');
      const text = await def(procs[0]!.ref);
      assert.match(text, /CREATE OR REPLACE PROCEDURE dbaser_browse\.zera/);
      await d.execute('DROP PROCEDURE dbaser_browse.zera(integer)');
      await d.execute(text);
      assert.equal((await d.execute('CALL dbaser_browse.zera(7)')).rows[0]![0], 0);
    });

    it('view e view materializada', async () => {
      const view = (await open(d, db, 'Schemas', 'dbaser_browse', 'Database views'))[0]!;
      const text = await def(view.ref);
      assert.match(text, /^CREATE OR REPLACE VIEW "dbaser_browse"\."vw_clientes" AS\n/);
      await d.execute('DROP VIEW dbaser_browse.vw_clientes');
      await d.execute(text);
      assert.equal(Number((await d.execute('SELECT count(*) FROM dbaser_browse.vw_clientes')).rows[0]![0]), 120);
      const mv = (await open(d, db, 'Schemas', 'dbaser_browse', 'Materialized views'))[0]!;
      const mtext = await def(mv.ref);
      assert.match(mtext, /^CREATE MATERIALIZED VIEW "dbaser_browse"\."mv_total" AS\n[^]*WITH DATA;\n$/);
      await d.execute('DROP MATERIALIZED VIEW dbaser_browse.mv_total');
      await d.execute(mtext);
      assert.equal(Number((await d.execute('SELECT n FROM dbaser_browse.mv_total')).rows[0]![0]), 120);
    });

    it('sequência, enum (com acento e aspas), domínio e tipo composto', async () => {
      const seq = (await open(d, db, 'Schemas', 'dbaser_browse', 'Sequences')).find((s) => s.label === 'seq_a')!;
      const seqText = await def(seq.ref);
      assert.match(seqText, /START WITH 10/);
      assert.match(seqText, /INCREMENT BY 5/);
      await d.execute('DROP SEQUENCE dbaser_browse.seq_a');
      await d.execute(seqText);
      assert.equal(Number((await d.execute("SELECT nextval('dbaser_browse.seq_a')")).rows[0]![0]), 10);
      const types = await open(d, db, 'Schemas', 'dbaser_browse', 'Types');
      const enumText = await def(byLabel(types, 'humor').ref);
      assert.equal(enumText, `CREATE TYPE "dbaser_browse"."humor" AS ENUM ('feliz', 'não é triste', 'triste');\n`);
      await d.execute('DROP TYPE dbaser_browse.humor');
      await d.execute(enumText);
      assert.equal((await d.execute("SELECT 'feliz'::dbaser_browse.humor::text")).rows[0]![0], 'feliz');
      const domText = await def(byLabel(types, 'cpf').ref);
      assert.match(domText, /^CREATE DOMAIN "dbaser_browse"\."cpf" AS text\n  DEFAULT '0'::text\n  NOT NULL\n  CONSTRAINT "cpf_check" CHECK \(\(length\(VALUE\) >= 1\)\);\n$/);
      await d.execute('DROP DOMAIN dbaser_browse.cpf');
      await d.execute(domText);
      await assert.rejects(d.execute("SELECT ''::dbaser_browse.cpf"), /violates check constraint|violates not-null|cpf_check/);
      const compText = await def(byLabel(types, 'ponto').ref);
      assert.equal(compText, 'CREATE TYPE "dbaser_browse"."ponto" AS (\n  "x" integer,\n  "y" integer\n);\n');
      await d.execute('DROP TYPE dbaser_browse.ponto');
      await d.execute(compText);
      assert.equal((await d.execute("SELECT (ROW(1, 2)::dbaser_browse.ponto).y")).rows[0]![0], 2);
    });

    it('servidor externo e objeto sem definição', async () => {
      const srv = (await open(d, db, 'Foreign servers'))[0]!;
      assert.equal(await def(srv.ref), 'CREATE SERVER "dbaser_browse_srv"\n  FOREIGN DATA WRAPPER "file_fdw";\n');
      await assert.rejects(def({ kind: 'column', path: ['a', 'b', 'c'] }), /has no definition/);
    });
  });

  it('com "todos os bancos": a raiz são os bancos (cada um uma sessão, com o tamanho) e dentro de cada um vem o conteúdo, sem repetir o banco', async () => {
    const all = await connect({ ...PG, options: () => ({ ...PG.options(), allDatabases: 'true' }) });
    try {
      const roots = await all.driver.browse!();
      assert.ok(roots.every((n) => n.ref.kind === 'database' && n.scope === n.label && n.ref.path[0] === n.label));
      assert.ok(roots.some((n) => n.label === 'dbaser' && /\d(KB|MB)/.test(n.description ?? '')));
      const inside = await (await all.mgr.driver(`${all.id}#dbaser`)).browse!(undefined, { scoped: true });
      assert.deepEqual(labels(inside), ['Schemas', 'Foreign servers'], 'a sessão do banco começa no conteúdo dele');
    } finally {
      await all.mgr.disconnect(all.id);
    }
  });
});

const MYSQL: Spec = {
  title: 'MySQL',
  kind: 'mysql',
  port: Number(process.env.DBASER_TEST_MYSQL_PORT ?? 53306),
  options: () => ({ host: '127.0.0.1', port: process.env.DBASER_TEST_MYSQL_PORT ?? '53306', user: 'root', ssl: 'prefer' }),
  secrets: { password: 'dbaser' },
};

describe('MySQL: árvore em detalhe', async () => {
  if (!MYSQL.port || !(await reachable(MYSQL.port))) {
    it('MySQL de teste não está de pé (npm run test:db): pulado', { skip: true }, () => undefined);
    return;
  }
  let d: Driver;
  let mgr: ConnectionManager;
  let id: string;
  let top: TreeNode[];
  let groups: TreeNode[];
  const SETUP = [
    'DROP DATABASE IF EXISTS dbaser_browse',
    'CREATE DATABASE dbaser_browse',
    'CREATE TABLE dbaser_browse.clientes(id INT AUTO_INCREMENT PRIMARY KEY, nome VARCHAR(40)) ENGINE=InnoDB',
    "INSERT INTO dbaser_browse.clientes(nome) WITH RECURSIVE n AS (SELECT 1 AS i UNION ALL SELECT i + 1 FROM n WHERE i < 120) SELECT CONCAT('c', i) FROM n",
    'ANALYZE TABLE dbaser_browse.clientes',
    'CREATE TABLE dbaser_browse.vazia(id INT) ENGINE=InnoDB',
    'CREATE VIEW dbaser_browse.vw_clientes AS SELECT id, nome FROM dbaser_browse.clientes',
    'CREATE PROCEDURE dbaser_browse.zera(INOUT n INT, IN motivo VARCHAR(20)) BEGIN SET n = 0; END',
    'CREATE FUNCTION dbaser_browse.dobro(x INT) RETURNS INT DETERMINISTIC RETURN x * 2',
    'CREATE TRIGGER dbaser_browse.trg_clientes BEFORE INSERT ON dbaser_browse.clientes FOR EACH ROW SET NEW.nome = UPPER(NEW.nome)',
    'CREATE EVENT dbaser_browse.ev_limpa ON SCHEDULE EVERY 1 DAY DISABLE DO DELETE FROM dbaser_browse.clientes WHERE id < 0',
  ];

  before(async () => {
    ({ driver: d, mgr, id } = await connect(MYSQL));
    await run(d, SETUP);
    top = await d.browse!();
    groups = await d.browse!(byLabel(top, 'dbaser_browse').ref);
  });
  after(async () => {
    await run(d, ['DROP DATABASE IF EXISTS dbaser_browse']).catch(() => undefined);
    await mgr.disconnect(id);
  });

  it('os bancos com o tamanho; "Padrão" no que a conexão abre; os do sistema no fim, marcados "sistema"', async () => {
    const mine = byLabel(top, 'dbaser_browse');
    assert.match(mine.description!, /^\d+(\.\d)?(KB|MB)$/);
    assert.equal(mine.ref.kind, 'schema', 'em MySQL banco é esquema: o ER e a aba de dados seguem pelo mesmo endereço');
    assert.deepEqual(mine.ref.path, ['dbaser_browse']);
    const SYS = ['information_schema', 'mysql', 'performance_schema', 'sys'];
    assert.deepEqual(labels(top).slice(-4), SYS, 'os do sistema por último');
    for (const s of SYS) assert.match(byLabel(top, s).description!, /(^|, )system$/, s);
    assert.ok(labels(top).indexOf('dbaser_browse') < labels(top).indexOf('information_schema'));
    const withDefault = await connect({ ...MYSQL, options: () => ({ ...MYSQL.options(), database: 'dbaser_browse' }) });
    try {
      const again = await withDefault.driver.browse!();
      assert.match(byLabel(again, 'dbaser_browse').description!, /, Default$/);
      assert.equal(again[0]!.label, 'dbaser_browse', 'o padrão vem primeiro');
    } finally {
      await withDefault.mgr.disconnect(withDefault.id);
    }
  });

  it('bancos do sistema: views do information_schema (SYSTEM VIEW), tabelas do mysql, views e rotinas do sys; colunas por dentro; somente leitura', async () => {
    const count = (g: TreeNode[], label: string) => Number(byLabel(g, label).description ?? 0);
    const show = (g: TreeNode[]) => JSON.stringify(g.map((x) => [x.label, x.description]));
    const info = await d.browse!(byLabel(top, 'information_schema').ref);
    assert.ok(count(info, 'Database views') > 50, show(info));
    const infoViews = await d.browse!(byLabel(info, 'Database views').ref);
    const tablesView = infoViews.find((n) => n.label.toLowerCase() === 'tables')!;
    assert.ok(tablesView, 'information_schema.TABLES na lista');
    assert.equal(tablesView.ref.kind, 'view');
    assert.ok(labels(await d.browse!(tablesView.ref)).some((c) => c.toLowerCase() === 'table_name'), 'colunas por dentro');
    const mysqlDb = await d.browse!(byLabel(top, 'mysql').ref);
    assert.ok(count(mysqlDb, 'Tables') > 10, show(mysqlDb));
    assert.ok(labels(await d.browse!(byLabel(mysqlDb, 'Tables').ref)).includes('user'));
    const sys = await d.browse!(byLabel(top, 'sys').ref);
    assert.ok(count(sys, 'Database views') > 50 && count(sys, 'Stored procedures') > 5 && count(sys, 'Functions') > 5, show(sys));
    const perf = await d.browse!(byLabel(top, 'performance_schema').ref);
    assert.ok(count(perf, 'Tables') > 50, show(perf));
    // na aba de dados (e no resultado editável) o sistema é só leitura: mudar é com SQL
    assert.match((await d.tableInfo!({ kind: 'table', path: ['mysql', 'user'] })).readOnlyReason!, /System objects are read-only/);
    assert.match((await d.tableInfo!({ kind: 'view', path: ['information_schema', 'TABLES'] })).readOnlyReason!, /System objects are read-only/);
    assert.equal((await d.tableInfo!({ kind: 'table', path: ['dbaser_browse', 'clientes'] })).readOnlyReason, undefined);
    // a prévia de uma view do sistema roda
    assert.ok((await d.execute(await d.previewQuery!(tablesView.ref, 5), { maxRows: 5 })).rows.length > 0);
  });

  it('as pastas do banco, com a contagem', () => {
    assert.deepEqual(Object.fromEntries(groups.map((g) => [g.label, g.description])), {
      Tables: '2',
      'Database views': '1',
      'Stored procedures': '1',
      Functions: '1',
      Triggers: '1',
      Events: '1',
    });
    assert.deepEqual(labels(groups), ['Tables', 'Database views', 'Stored procedures', 'Functions', 'Triggers', 'Events']);
  });

  it('tabelas com linhas (estimadas) e tamanho, e as colunas por dentro', async () => {
    const tables = await d.browse!(byLabel(groups, 'Tables').ref);
    assert.deepEqual(labels(tables), ['clientes', 'vazia']);
    assert.match(byLabel(tables, 'clientes').description!, /^~\d+ rows, \d+(\.\d)?KB$/);
    assert.deepEqual(byLabel(tables, 'clientes').ref, { kind: 'table', path: ['dbaser_browse', 'clientes'] });
    assert.deepEqual(labels(await d.browse!(byLabel(tables, 'clientes').ref)), ['id', 'nome']);
  });

  it('views, procedimentos e funções (com os parâmetros no nome e o tipo de retorno)', async () => {
    const views = await d.browse!(byLabel(groups, 'Database views').ref);
    assert.deepEqual(views.map((v) => [v.label, v.ref.kind]), [['vw_clientes', 'view']]);
    const procs = await d.browse!(byLabel(groups, 'Stored procedures').ref);
    assert.deepEqual(procs.map((p) => [p.label, p.ref.kind, p.description]), [['zera(INOUT n int, motivo varchar(20))', 'procedure', undefined]]);
    const fns = await d.browse!(byLabel(groups, 'Functions').ref);
    assert.deepEqual(fns.map((f) => [f.label, f.description, f.ref.kind]), [['dobro(x int)', '→ int', 'function']]);
  });

  it('triggers e eventos', async () => {
    const trg = await d.browse!(byLabel(groups, 'Triggers').ref);
    assert.deepEqual(trg.map((t) => [t.label, t.description, t.ref.kind]), [['trg_clientes', 'Before insert on clientes', 'trigger']]);
    const ev = await d.browse!(byLabel(groups, 'Events').ref);
    assert.deepEqual(ev.map((e) => [e.label, e.description, e.ref.kind]), [['ev_limpa', 'every 1 day, disabled', 'event']]);
  });

  it('o catálogo plano continua o mesmo: bancos → tabelas/views → colunas', async () => {
    const items = await d.children({ kind: 'schema', path: ['dbaser_browse'] });
    assert.deepEqual(items.map((n) => [n.label, n.ref.kind]), [['clientes', 'table'], ['vazia', 'table'], ['vw_clientes', 'view']]);
  });

  describe('definições (recriando o objeto com o texto lido)', () => {
    const find = async (group: string) => (await d.browse!(byLabel(groups, group).ref))[0]!;

    it('procedimento e função', async () => {
      const proc = await find('Stored procedures');
      const ptext = await d.definition!(proc.ref);
      assert.match(ptext, /^USE `dbaser_browse`;\nCREATE DEFINER=.* PROCEDURE `zera`\(INOUT n int, IN motivo varchar\(20\)\)/i);
      await d.execute('DROP PROCEDURE dbaser_browse.zera');
      await runScript(d, ptext);
      await d.execute('SET @n = 5');
      await d.execute('CALL dbaser_browse.zera(@n, "x")');
      assert.equal(Number((await d.execute('SELECT @n')).rows[0]![0]), 0);
      const fn = await find('Functions');
      const ftext = await d.definition!(fn.ref);
      await d.execute('DROP FUNCTION dbaser_browse.dobro');
      await runScript(d, ftext);
      assert.equal(Number((await d.execute('SELECT dbaser_browse.dobro(21)')).rows[0]![0]), 42);
    });

    it('view, trigger e evento', async () => {
      const view = await find('Database views');
      const vtext = await d.definition!(view.ref);
      assert.match(vtext, /^USE `dbaser_browse`;\nCREATE .*VIEW (`dbaser_browse`\.)?`vw_clientes` AS select/i);
      await d.execute('DROP VIEW dbaser_browse.vw_clientes');
      await runScript(d, vtext);
      assert.equal(Number((await d.execute('SELECT count(*) FROM dbaser_browse.vw_clientes')).rows[0]![0]), 120);
      const trg = await find('Triggers');
      const ttext = await d.definition!(trg.ref);
      await d.execute('DROP TRIGGER dbaser_browse.trg_clientes');
      await runScript(d, ttext);
      await d.execute("INSERT INTO dbaser_browse.clientes(nome) VALUES ('maiusculo')");
      assert.equal((await d.execute("SELECT nome FROM dbaser_browse.clientes WHERE nome LIKE 'MAIUSC%'")).rows[0]![0], 'MAIUSCULO', 'o trigger recriado funciona');
      const ev = await find('Events');
      const etext = await d.definition!(ev.ref);
      assert.match(etext, /CREATE DEFINER=.* EVENT `ev_limpa`/);
      await d.execute('DROP EVENT dbaser_browse.ev_limpa');
      await runScript(d, etext);
      assert.equal((await d.execute("SELECT status FROM information_schema.events WHERE event_name = 'ev_limpa'")).rows[0]![0], 'DISABLED');
    });

    it('objeto sem definição recusa com mensagem', async () => {
      await assert.rejects(d.definition!({ kind: 'column', path: ['a', 'b', 'c'] }), /has no definition/);
    });
  });
});

const MSSQL: Spec = {
  title: 'SQL Server',
  kind: 'mssql',
  port: Number(process.env.DBASER_TEST_MSSQL_PORT ?? 51433),
  options: () => ({ host: '127.0.0.1', port: process.env.DBASER_TEST_MSSQL_PORT ?? '51433', user: 'sa', ssl: 'prefer' }),
  secrets: { password: 'Dbaser#2026pw' },
};

describe('SQL Server: árvore em detalhe', async () => {
  if (!MSSQL.port || !(await reachable(MSSQL.port))) {
    it('SQL Server de teste não está de pé (npm run test:db): pulado', { skip: true }, () => undefined);
    return;
  }
  let d: Driver;
  let mgr: ConnectionManager;
  let id: string;
  let dbNode: TreeNode;
  let groups: TreeNode[];
  const SETUP = [
    "IF DB_ID('dbaser_browse') IS NOT NULL BEGIN ALTER DATABASE dbaser_browse SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE dbaser_browse END",
    'CREATE DATABASE dbaser_browse',
    'USE dbaser_browse',
    'CREATE SCHEMA ap',
    'CREATE TABLE ap.clientes(id INT IDENTITY(1,1) PRIMARY KEY, nome NVARCHAR(40))',
    "INSERT INTO ap.clientes(nome) SELECT TOP (120) CONCAT('c', ROW_NUMBER() OVER (ORDER BY (SELECT NULL))) FROM sys.all_objects",
    'CREATE TABLE ap.vazia(id INT)',
    'CREATE VIEW ap.vw_clientes AS SELECT id, nome FROM ap.clientes',
    "CREATE PROCEDURE ap.zera @n INT, @motivo VARCHAR(20) = 'x', @saida DECIMAL(10,2) OUTPUT AS SELECT 0 AS zero",
    'CREATE FUNCTION ap.dobro(@x INT) RETURNS INT AS BEGIN RETURN @x * 2 END',
    'CREATE FUNCTION ap.pares() RETURNS TABLE AS RETURN SELECT 2 AS n',
    'CREATE SEQUENCE ap.seq_a AS INT START WITH 10 INCREMENT BY 5',
    'CREATE TYPE ap.cpf FROM VARCHAR(11) NOT NULL',
    'CREATE TYPE ap.lista AS TABLE (id INT NOT NULL, nome NVARCHAR(40) NULL)',
    'CREATE TRIGGER ap.trg_clientes ON ap.clientes AFTER INSERT, UPDATE AS SET NOCOUNT ON',
  ];

  before(async () => {
    ({ driver: d, mgr, id } = await connect(MSSQL));
    await run(d, SETUP);
    const dbs = await d.browse!();
    dbNode = byLabel(dbs, 'dbaser_browse');
    const schemas = await d.browse!(dbNode.ref);
    groups = await d.browse!(byLabel(schemas, 'ap').ref);
  });
  after(async () => {
    await run(d, ['USE master', "IF DB_ID('dbaser_browse') IS NOT NULL BEGIN ALTER DATABASE dbaser_browse SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE dbaser_browse END"]).catch(() => undefined);
    await mgr.disconnect(id);
  });

  it('os bancos com o tamanho (os do sistema no fim, marcados); esquemas dentro de cada um, dbo como padrão, sys e INFORMATION_SCHEMA no fim', async () => {
    assert.match(dbNode.description!, /^\d+(\.\d)?(KB|MB|GB)$/);
    assert.deepEqual(dbNode.ref, { kind: 'database', path: ['dbaser_browse'] });
    const dbs = await d.browse!();
    assert.deepEqual(labels(dbs).slice(-4), ['master', 'model', 'msdb', 'tempdb']);
    for (const s of ['master', 'model', 'msdb', 'tempdb']) assert.match(byLabel(dbs, s).description!, /(^|, )system$/, s);
    assert.ok(labels(dbs).indexOf('dbaser_browse') < labels(dbs).indexOf('master'));
    const schemas = await d.browse!(dbNode.ref);
    assert.deepEqual(labels(schemas), ['dbo', 'ap', 'INFORMATION_SCHEMA', 'sys']);
    assert.equal(byLabel(schemas, 'sys').description, 'system');
    assert.equal(byLabel(schemas, 'dbo').description, 'Default');
    assert.deepEqual(byLabel(schemas, 'ap').ref, { kind: 'schema', path: ['dbaser_browse', 'ap'] }, 'mesmo endereço do `children`');
  });

  it('as pastas do esquema, com a contagem', () => {
    assert.deepEqual(labels(groups), ['Tables', 'Database views', 'Stored procedures', 'Functions', 'Sequences', 'Types', 'Triggers']);
    assert.deepEqual(Object.fromEntries(groups.map((g) => [g.label, g.description])), {
      Tables: '2', 'Database views': '1', 'Stored procedures': '1', Functions: '2', Sequences: '1', Types: '2', Triggers: '1',
    });
  });

  it('tabelas com linhas e tamanho (sem repetir a contagem por unidade de alocação), e as colunas por dentro', async () => {
    const tables = await d.browse!(byLabel(groups, 'Tables').ref);
    assert.deepEqual(labels(tables), ['clientes', 'vazia']);
    assert.match(byLabel(tables, 'clientes').description!, /^120 rows, \d+KB$/, 'exatamente 120 (a soma por unidade de alocação inflaria o número)');
    assert.deepEqual(byLabel(tables, 'clientes').ref, { kind: 'table', path: ['dbaser_browse', 'ap', 'clientes'] });
    assert.deepEqual(labels(await d.browse!(byLabel(tables, 'clientes').ref)), ['id', 'nome']);
  });

  it('views, procedimentos e funções (parâmetros e retorno lidos do banco certo)', async () => {
    assert.deepEqual((await d.browse!(byLabel(groups, 'Database views').ref)).map((v) => [v.label, v.ref.kind]), [['vw_clientes', 'view']]);
    const procs = await d.browse!(byLabel(groups, 'Stored procedures').ref);
    assert.deepEqual(procs.map((p) => [p.label, p.ref.kind]), [['zera(@n int, @motivo varchar(20), @saida decimal(10,2) OUTPUT)', 'procedure']]);
    const fns = await d.browse!(byLabel(groups, 'Functions').ref);
    assert.deepEqual(fns.map((f) => [f.label, f.description]), [['dobro(@x int)', '→ int'], ['pares()', '→ table']]);
  });

  it('sequências, tipos (alias e de tabela) e triggers', async () => {
    const seqs = await d.browse!(byLabel(groups, 'Sequences').ref);
    assert.deepEqual(seqs.map((s) => [s.label, s.description]), [['seq_a', 'int, current 10']]);
    const types = await d.browse!(byLabel(groups, 'Types').ref);
    assert.deepEqual(types.map((t) => [t.label, t.description]), [['cpf', 'varchar(11)'], ['lista', 'table type']]);
    const trg = await d.browse!(byLabel(groups, 'Triggers').ref);
    assert.deepEqual(trg.map((t) => [t.label, t.description, t.ref.kind]), [['trg_clientes', 'After insert, update on clientes', 'trigger']]);
  });

  it('esquemas e bancos do sistema: views do sys e do INFORMATION_SCHEMA, rotinas do sistema, tabelas do msdb; colunas, texto, prévia, somente leitura', async () => {
    const count = (g: TreeNode[], label: string) => Number(byLabel(g, label).description ?? 0);
    const show = (g: TreeNode[]) => JSON.stringify(g.map((x) => [x.label, x.description]));
    const sys = await d.browse!({ kind: 'schema', path: ['dbaser_browse', 'sys'] });
    assert.ok(count(sys, 'Database views') > 100 && count(sys, 'Stored procedures') > 50 && count(sys, 'Functions') > 5, show(sys));
    const sysViews = await d.browse!(byLabel(sys, 'Database views').ref);
    assert.ok(labels(sysViews).includes('databases') && labels(sysViews).includes('tables'));
    assert.ok(labels(await d.browse!(byLabel(sysViews, 'databases').ref)).includes('name'), 'colunas de uma view do sistema (sys.all_columns)');
    const procs = await d.browse!(byLabel(sys, 'Stored procedures').ref);
    assert.ok(procs.some((p) => /^sp_who\(/.test(p.label)), 'procedimentos do sistema, com os parâmetros');
    const info = await d.browse!({ kind: 'schema', path: ['dbaser_browse', 'INFORMATION_SCHEMA'] });
    const infoViews = await d.browse!(byLabel(info, 'Database views').ref);
    assert.ok(labels(infoViews).includes('TABLES') && labels(infoViews).includes('COLUMNS'), show(infoViews));
    assert.match(await d.definition!(byLabel(infoViews, 'TABLES').ref), /CREATE\s+VIEW/i, 'o texto das views do sistema (sys.all_sql_modules)');
    const msdbDbo = await d.browse!({ kind: 'schema', path: ['msdb', 'dbo'] });
    assert.ok(count(msdbDbo, 'Tables') > 20, show(msdbDbo));
    assert.ok(labels(await d.browse!(byLabel(msdbDbo, 'Tables').ref)).includes('sysjobs'), 'as tabelas "ms_shipped" de um banco do sistema');
    // aba de dados: só leitura (mudar o sistema é com SQL); a do usuário continua editável; a prévia roda
    assert.match((await d.tableInfo!({ kind: 'view', path: ['master', 'sys', 'databases'] })).readOnlyReason!, /System objects are read-only/);
    assert.match((await d.tableInfo!({ kind: 'table', path: ['msdb', 'dbo', 'sysjobs'] })).readOnlyReason!, /System objects are read-only/);
    assert.equal((await d.tableInfo!({ kind: 'table', path: ['dbaser_browse', 'ap', 'clientes'] })).readOnlyReason, undefined);
    assert.ok((await d.execute(await d.previewQuery!({ kind: 'view', path: ['master', 'sys', 'databases'] }, 5), { maxRows: 5 })).rows.length >= 4);
    // e os objetos do usuário continuam sem os do sistema
    assert.deepEqual(labels(await d.browse!(byLabel(groups, 'Database views').ref)), ['vw_clientes']);
  });

  it('o catálogo plano continua o mesmo: bancos → esquemas → tabelas/views → colunas', async () => {
    const items = await d.children({ kind: 'schema', path: ['dbaser_browse', 'ap'] });
    assert.deepEqual(items.map((n) => [n.label, n.ref.kind]), [['clientes', 'table'], ['vazia', 'table'], ['vw_clientes', 'view']]);
  });

  describe('definições (recriando o objeto com o texto lido)', () => {
    const first = async (group: string) => (await d.browse!(byLabel(groups, group).ref))[0]!;
    const redo = async (text: string, drop: string) => {
      await d.execute(drop);
      for (const s of splitStatements(text, d.splitOptions)) await d.execute(s.text); // o GO separa os lotes, como no editor
    };

    it('view, procedimento, função e trigger: o texto guardado (com GO no fim)', async () => {
      const vtext = await d.definition!((await first('Database views')).ref);
      assert.match(vtext, /^CREATE VIEW ap\.vw_clientes AS SELECT id, nome FROM ap\.clientes\nGO\n$/);
      await redo(vtext, 'DROP VIEW ap.vw_clientes');
      assert.equal(Number((await d.execute('SELECT COUNT(*) FROM ap.vw_clientes')).rows[0]![0]), 120);
      const ptext = await d.definition!((await first('Stored procedures')).ref);
      await redo(ptext, 'DROP PROCEDURE ap.zera');
      assert.equal((await d.execute('EXEC ap.zera @n = 1, @saida = 0')).rows[0]![0], 0);
      const fn = (await d.browse!(byLabel(groups, 'Functions').ref)).find((f) => f.label.startsWith('dobro'))!;
      await redo(await d.definition!(fn.ref), 'DROP FUNCTION ap.dobro');
      assert.equal(Number((await d.execute('SELECT ap.dobro(21)')).rows[0]![0]), 42);
      const ttext = await d.definition!((await first('Triggers')).ref);
      assert.match(ttext, /CREATE TRIGGER ap\.trg_clientes ON ap\.clientes AFTER INSERT, UPDATE AS SET NOCOUNT ON/);
      await redo(ttext, 'DROP TRIGGER ap.trg_clientes');
      assert.equal(Number((await d.execute("SELECT COUNT(*) FROM sys.triggers WHERE name = 'trg_clientes'")).rows[0]![0]), 1);
    });

    it('sequência e tipos (alias e de tabela)', async () => {
      const stext = await d.definition!((await first('Sequences')).ref);
      assert.match(stext, /^CREATE SEQUENCE \[ap\]\.\[seq_a\]\n  AS int\n  START WITH 10\n  INCREMENT BY 5\n/);
      await d.execute('DROP SEQUENCE ap.seq_a');
      await d.execute(stext);
      assert.equal(Number((await d.execute('SELECT NEXT VALUE FOR ap.seq_a')).rows[0]![0]), 10);
      const types = await d.browse!(byLabel(groups, 'Types').ref);
      const alias = await d.definition!(byLabel(types, 'cpf').ref);
      assert.equal(alias, 'CREATE TYPE [ap].[cpf] FROM varchar(11) NOT NULL;\n');
      await d.execute('DROP TYPE ap.cpf');
      await d.execute(alias);
      const table = await d.definition!(byLabel(types, 'lista').ref);
      assert.equal(table, 'CREATE TYPE [ap].[lista] AS TABLE (\n  [id] int NOT NULL,\n  [nome] nvarchar(40) NULL\n);\n');
      await d.execute('DROP TYPE ap.lista');
      await d.execute(table);
    });

    it('objeto sem definição recusa com mensagem', async () => {
      await assert.rejects(d.definition!({ kind: 'column', path: ['a', 'b', 'c', 'd'] }), /has no definition/);
    });
  });
});

describe('SQLite: árvore em detalhe', () => {
  let d: Driver;
  let mgr: ConnectionManager;
  let id: string;
  before(async () => {
    ({ driver: d, mgr, id } = await connect({ title: 'SQLite', kind: 'sqlite', options: () => ({ path: join(tmp, 'browse.sqlite') }) }));
    await run(d, [
      'CREATE TABLE cliente(id INTEGER PRIMARY KEY, nome TEXT)',
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000) INSERT INTO cliente(nome) SELECT 'cliente numero ' || i FROM n",
      'CREATE INDEX ix_nome ON cliente(nome)',
      'CREATE TABLE vazia(id INTEGER)',
      'CREATE TABLE contador(id INTEGER PRIMARY KEY AUTOINCREMENT, n INTEGER)', // cria sqlite_sequence
      'CREATE VIEW vw_clientes AS SELECT id, nome FROM cliente',
      'CREATE TRIGGER trg_depois AFTER INSERT ON cliente BEGIN SELECT 1; END',
      'CREATE TRIGGER trg_antes BEFORE UPDATE OF nome ON cliente BEGIN SELECT 1; END',
    ]);
  });
  after(async () => {
    await mgr.disconnect(id);
  });

  it('a raiz são as pastas, com a contagem', async () => {
    const root = await d.browse!();
    assert.deepEqual(Object.fromEntries(root.map((g) => [g.label, g.description])), { Tables: '3', 'Database views': '1', Triggers: '2', 'System tables': '2' });
    assert.equal(root.at(-1)!.label, 'System tables', 'a pasta do sistema vem por último');
  });

  it('tabelas do sistema: sqlite_schema (que não aparece nele mesmo) e as internas do arquivo; colunas, prévia e somente leitura', async () => {
    const root = await d.browse!();
    const sys = await d.browse!(byLabel(root, 'System tables').ref);
    assert.deepEqual(sys.map((s) => [s.label, s.description, s.ref.kind]), [['sqlite_schema', 'system', 'table'], ['sqlite_sequence', 'system', 'table']]);
    assert.deepEqual(labels(await d.browse!(sys[0]!.ref)), ['type', 'name', 'tbl_name', 'rootpage', 'sql']);
    const info = await d.tableInfo!(sys[0]!.ref);
    assert.match(info.readOnlyReason!, /System objects are read-only/);
    assert.equal(info.columns.length, 5);
    assert.ok((await d.execute(await d.previewQuery!(sys[0]!.ref, 50), { maxRows: 50 })).rows.length >= 5);
    assert.equal((await d.tableInfo!({ kind: 'table', path: ['cliente'] })).readOnlyReason, undefined);
  });

  it('tabelas com o tamanho (tabela + índices); colunas por dentro; mesmo endereço do `children`', async () => {
    const tables = await d.browse!((await d.browse!())[0]!.ref);
    assert.deepEqual(labels(tables), ['cliente', 'contador', 'vazia']);
    assert.match(byLabel(tables, 'cliente').description!, /^\d+KB$/);
    assert.ok(Number(byLabel(tables, 'cliente').description!.replace('KB', '')) >= 40, 'duas mil linhas e um índice passam de 40KB');
    assert.deepEqual(byLabel(tables, 'cliente').ref, { kind: 'table', path: ['cliente'] });
    assert.deepEqual(labels(await d.browse!(byLabel(tables, 'cliente').ref)), ['id', 'nome']);
    assert.deepEqual(labels(await d.children()), ['cliente', 'contador', 'vazia', 'vw_clientes'], 'o catálogo plano continua o mesmo (sem as do sistema)');
  });

  it('views e triggers (descrição lida do CREATE TRIGGER); definições recriam os objetos', async () => {
    const root = await d.browse!();
    const views = await d.browse!(byLabel(root, 'Database views').ref);
    assert.deepEqual(views.map((v) => [v.label, v.ref.kind]), [['vw_clientes', 'view']]);
    const trg = await d.browse!(byLabel(root, 'Triggers').ref);
    assert.deepEqual(trg.map((t) => [t.label, t.description]), [['trg_antes', 'Before update on cliente'], ['trg_depois', 'After insert on cliente']]);
    const vtext = await d.definition!(views[0]!.ref);
    assert.equal(vtext, 'CREATE VIEW vw_clientes AS SELECT id, nome FROM cliente;\n');
    await d.execute('DROP VIEW vw_clientes');
    await d.execute(vtext);
    assert.equal(Number((await d.execute('SELECT count(*) FROM vw_clientes')).rows[0]![0]), 2000);
    const ttext = await d.definition!(byLabel(trg, 'trg_depois').ref);
    await d.execute('DROP TRIGGER trg_depois');
    for (const s of splitStatements(ttext, d.splitOptions)) await d.execute(s.text); // o corpo tem `;` dentro: o divisor do DBaser sabe
    assert.equal(Number((await d.execute("SELECT count(*) FROM sqlite_master WHERE name = 'trg_depois'")).rows[0]![0]), 1);
    await assert.rejects(d.definition!({ kind: 'column', path: ['a', 'b'] }), /has no definition/);
  });
});

describe('DuckDB: árvore em detalhe', () => {
  let d: Driver;
  let mgr: ConnectionManager;
  let id: string;
  before(async () => {
    ({ driver: d, mgr, id } = await connect({ title: 'DuckDB', kind: 'duckdb', options: () => ({ path: ':memory:' }) }));
    await run(d, [
      'CREATE SCHEMA extra',
      'CREATE TABLE extra.itens AS SELECT i AS id FROM range(1, 1501) t(i)',
      'CREATE TABLE extra.vazia(id INTEGER)',
      'CREATE VIEW extra.vw_itens AS SELECT id FROM extra.itens',
      'CREATE SEQUENCE extra.seq_a START 10 INCREMENT 5',
    ]);
  });
  after(async () => {
    await mgr.disconnect(id);
  });

  it('esquemas (main é o padrão) e, dentro, Tabelas, Visualizações e Sequências com contagem', async () => {
    const schemas = await d.browse!();
    assert.deepEqual(labels(schemas), ['extra', 'main', 'information_schema', 'pg_catalog'], 'os do sistema no fim');
    assert.equal(byLabel(schemas, 'pg_catalog').description, 'system');
    assert.deepEqual(labels(await d.children()), ['extra', 'main'], 'o catálogo plano continua sem eles');
    assert.equal(byLabel(schemas, 'main').description, 'Default');
    assert.equal(byLabel(schemas, 'extra').description, undefined);
    const groups = await d.browse!(byLabel(schemas, 'extra').ref);
    assert.deepEqual(Object.fromEntries(groups.map((g) => [g.label, g.description])), { Tables: '2', 'Database views': '1', Sequences: '1' });
  });

  it('tabelas com as linhas, views e sequências', async () => {
    const groups = await d.browse!(byLabel(await d.browse!(), 'extra').ref);
    const tables = await d.browse!(byLabel(groups, 'Tables').ref);
    assert.deepEqual(tables.map((t) => [t.label, t.description]), [['itens', '~2k rows'], ['vazia', undefined]]);
    assert.deepEqual(byLabel(tables, 'itens').ref, { kind: 'table', path: ['extra', 'itens'] });
    assert.deepEqual(labels(await d.browse!(byLabel(tables, 'itens').ref)), ['id']);
    const views = await d.browse!(byLabel(groups, 'Database views').ref);
    assert.deepEqual(views.map((v) => [v.label, v.ref.kind]), [['vw_itens', 'view']]);
    const seqs = await d.browse!(byLabel(groups, 'Sequences').ref);
    assert.deepEqual(seqs.map((s) => [s.label, s.description]), [['seq_a', 'unused']]);
  });

  it('esquemas do sistema (catálogo system): as views, as colunas delas, prévia, texto e somente leitura', async () => {
    const schemas = await d.browse!();
    const info = await d.browse!(byLabel(schemas, 'information_schema').ref);
    assert.equal(byLabel(info, 'Tables').description, undefined);
    assert.ok(Number(byLabel(info, 'Database views').description) >= 5);
    const views = await d.browse!(byLabel(info, 'Database views').ref);
    assert.ok(labels(views).includes('tables') && labels(views).includes('columns'), labels(views).join());
    const tablesView = byLabel(views, 'tables');
    assert.deepEqual(tablesView.ref, { kind: 'view', path: ['information_schema', 'tables'] });
    assert.ok(labels(await d.browse!(tablesView.ref)).includes('table_name'), 'colunas pelo duckdb_columns() do catálogo system');
    const prev = await d.execute(await d.previewQuery!(tablesView.ref, 50), { maxRows: 50 });
    assert.ok(prev.rows.length >= 2, 'a prévia lista as tabelas do banco');
    const ti = await d.tableInfo!(tablesView.ref);
    assert.match(ti.readOnlyReason!, /System objects are read-only/);
    assert.ok(ti.columns.some((c) => c.name === 'table_name'));
    const pg = await d.browse!(byLabel(await d.browse!(byLabel(schemas, 'pg_catalog').ref), 'Database views').ref);
    assert.ok(labels(pg).includes('pg_class'));
  });

  it('definições recriam a view e a sequência (já com o esquema)', async () => {
    const groups = await d.browse!(byLabel(await d.browse!(), 'extra').ref);
    const view = (await d.browse!(byLabel(groups, 'Database views').ref))[0]!;
    const vtext = await d.definition!(view.ref);
    assert.equal(vtext, 'CREATE VIEW extra.vw_itens AS SELECT id FROM extra.itens;\n');
    await d.execute('DROP VIEW extra.vw_itens');
    await d.execute(vtext);
    assert.equal(Number((await d.execute('SELECT count(*) FROM extra.vw_itens')).rows[0]![0]), 1500);
    const seq = (await d.browse!(byLabel(groups, 'Sequences').ref))[0]!;
    const stext = await d.definition!(seq.ref);
    assert.match(stext, /^CREATE SEQUENCE "extra"\.seq_a /);
    await d.execute('DROP SEQUENCE extra.seq_a');
    await d.execute(stext);
    assert.equal(Number((await d.execute("SELECT nextval('extra.seq_a')")).rows[0]![0]), 10);
    await assert.rejects(d.definition!({ kind: 'column', path: ['a', 'b', 'c'] }), /has no definition/);
  });

  it('arquivos (CSV, Parquet...) seguem a lista plana: não têm esquemas nem objetos', async () => {
    const csv = join(tmp, 'pessoas.csv');
    (await import('node:fs')).writeFileSync(csv, 'id,nome\n1,Ana\n2,Bruno\n');
    const files = await connect({ title: 'Arquivos', kind: 'files', options: () => ({ files: [csv] }) });
    try {
      const nodes = await files.driver.browse!();
      assert.deepEqual(nodes, await files.driver.children());
      assert.ok(nodes.every((n) => n.ref.kind === 'table'));
    } finally {
      await files.mgr.disconnect(files.id);
    }
  });
});
