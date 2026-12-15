// Diagrama ER contra bancos reais: tabelas, views, colunas (PK/FK/NULL), relações (inclusive chave composta e auto-relação)
// e tabelas "externas" (relação para outro esquema). PostgreSQL, MySQL e SQL Server precisam dos contêineres
// (npm run test:db); SQLite e DuckDB rodam em processo.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { ConnectionManager } from '../src/core/connections';
import { flavorFor } from '../src/core/completion';
import type { ErdModel } from '../src/core/erd';
import { toDdl, toMermaid } from '../src/core/erdExport';
import { splitStatements } from '../src/core/sql';
import type { NodeRef, Secrets } from '../src/core/types';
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
  /** O escopo do diagrama (esquema/banco). */
  ref: NodeRef | undefined;
  /** Para o teste de ida e volta do DDL: onde recriar a estrutura. `qualifier` = esquema/banco de origem e de destino. */
  copy: { from?: string; to?: string; prepare: string[]; ref: NodeRef | undefined; newConnection?: Record<string, string> };
  /** Caminho de uma tabela no formato do driver. */
  path(t: string): string[];
  /** Esquema (como o modelo o escreve) e nome da tabela "externa" esperada, se o motor tem esquemas. */
  external?: { schema: string; name: string; column: string };
  /** O esquema/banco inteiro (sem ficar só num esquema), quando o motor distingue. */
  wide?: NodeRef | undefined;
}

const tmp = mkdtempSync(join(tmpdir(), 'dbaser-erd-'));

const SPECS: Spec[] = [
  {
    title: 'PostgreSQL',
    kind: 'postgres',
    port: Number(process.env.DBASER_TEST_PG_PORT ?? 55432),
    options: () => ({ host: '127.0.0.1', port: process.env.DBASER_TEST_PG_PORT ?? '55432', user: 'postgres', database: 'dbaser', ssl: 'prefer' }),
    secrets: { password: 'dbaser' },
    setup: [
      'DROP SCHEMA IF EXISTS dbaser_erd CASCADE',
      'DROP SCHEMA IF EXISTS dbaser_erd2 CASCADE',
      'CREATE SCHEMA dbaser_erd',
      'CREATE SCHEMA dbaser_erd2',
      'CREATE TABLE dbaser_erd2.regiao(codigo text PRIMARY KEY, nome text)',
      'CREATE TABLE dbaser_erd.cliente(id serial PRIMARY KEY, nome text NOT NULL, regiao text REFERENCES dbaser_erd2.regiao(codigo))',
      'CREATE TABLE dbaser_erd.pedido(id serial PRIMARY KEY, cliente_id int NOT NULL REFERENCES dbaser_erd.cliente(id), total numeric(10,2))',
      'CREATE TABLE dbaser_erd.item(pedido_id int NOT NULL REFERENCES dbaser_erd.pedido(id), linha int NOT NULL, produto text, PRIMARY KEY (pedido_id, linha))',
      'CREATE TABLE dbaser_erd.categoria(id int PRIMARY KEY, pai_id int REFERENCES dbaser_erd.categoria(id))',
      'CREATE TABLE dbaser_erd.linha_nota(a int, b int, PRIMARY KEY (a, b))',
      'CREATE TABLE dbaser_erd.detalhe(a int, b int, x text, FOREIGN KEY (a, b) REFERENCES dbaser_erd.linha_nota(a, b))',
      'CREATE VIEW dbaser_erd.vw_pedidos AS SELECT id, total FROM dbaser_erd.pedido',
      'CREATE INDEX ix_cliente_nome ON dbaser_erd.cliente(nome)',
      'CREATE UNIQUE INDEX ux_pedido ON dbaser_erd.pedido(cliente_id, total)',
    ],
    teardown: ['DROP SCHEMA IF EXISTS dbaser_erd CASCADE', 'DROP SCHEMA IF EXISTS dbaser_erd2 CASCADE', 'DROP SCHEMA IF EXISTS dbaser_erd_copy CASCADE'],
    copy: { from: 'dbaser_erd', to: 'dbaser_erd_copy', prepare: ['DROP SCHEMA IF EXISTS dbaser_erd_copy CASCADE', 'CREATE SCHEMA dbaser_erd_copy'], ref: { kind: 'schema', path: ['dbaser_erd_copy'] } },
    path: (t) => ['dbaser_erd', t],
    ref: { kind: 'schema', path: ['dbaser_erd'] },
    external: { schema: 'dbaser_erd2', name: 'regiao', column: 'codigo' },
    wide: undefined,
  },
  {
    title: 'MySQL',
    kind: 'mysql',
    port: Number(process.env.DBASER_TEST_MYSQL_PORT ?? 53306),
    options: () => ({ host: '127.0.0.1', port: process.env.DBASER_TEST_MYSQL_PORT ?? '53306', user: 'root', ssl: 'prefer' }),
    secrets: { password: 'dbaser' },
    setup: [
      'DROP DATABASE IF EXISTS dbaser_erd',
      'DROP DATABASE IF EXISTS dbaser_erd2',
      'CREATE DATABASE dbaser_erd',
      'CREATE DATABASE dbaser_erd2',
      'CREATE TABLE dbaser_erd2.regiao(codigo VARCHAR(10) PRIMARY KEY, nome TEXT)',
      'CREATE TABLE dbaser_erd.cliente(id INT AUTO_INCREMENT PRIMARY KEY, nome VARCHAR(50) NOT NULL, regiao VARCHAR(10), FOREIGN KEY (regiao) REFERENCES dbaser_erd2.regiao(codigo))',
      'CREATE TABLE dbaser_erd.pedido(id INT AUTO_INCREMENT PRIMARY KEY, cliente_id INT NOT NULL, total DECIMAL(10,2), FOREIGN KEY (cliente_id) REFERENCES dbaser_erd.cliente(id))',
      'CREATE TABLE dbaser_erd.item(pedido_id INT NOT NULL, linha INT NOT NULL, produto TEXT, PRIMARY KEY (pedido_id, linha), FOREIGN KEY (pedido_id) REFERENCES dbaser_erd.pedido(id))',
      'CREATE TABLE dbaser_erd.categoria(id INT PRIMARY KEY, pai_id INT, FOREIGN KEY (pai_id) REFERENCES dbaser_erd.categoria(id))',
      'CREATE TABLE dbaser_erd.linha_nota(a INT, b INT, PRIMARY KEY (a, b))',
      'CREATE TABLE dbaser_erd.detalhe(a INT, b INT, x TEXT, FOREIGN KEY (a, b) REFERENCES dbaser_erd.linha_nota(a, b))',
      'CREATE VIEW dbaser_erd.vw_pedidos AS SELECT id, total FROM dbaser_erd.pedido',
      'CREATE INDEX ix_cliente_nome ON dbaser_erd.cliente(nome)',
      'CREATE UNIQUE INDEX ux_pedido ON dbaser_erd.pedido(cliente_id, total)',
    ],
    teardown: ['DROP DATABASE IF EXISTS dbaser_erd', 'DROP DATABASE IF EXISTS dbaser_erd2', 'DROP DATABASE IF EXISTS dbaser_erd_copy'],
    copy: { from: 'dbaser_erd', to: 'dbaser_erd_copy', prepare: ['DROP DATABASE IF EXISTS dbaser_erd_copy', 'CREATE DATABASE dbaser_erd_copy'], ref: { kind: 'schema', path: ['dbaser_erd_copy'] } },
    path: (t) => ['dbaser_erd', t],
    ref: { kind: 'schema', path: ['dbaser_erd'] },
    external: { schema: 'dbaser_erd2', name: 'regiao', column: 'codigo' },
  },
  {
    title: 'SQL Server',
    kind: 'mssql',
    port: Number(process.env.DBASER_TEST_MSSQL_PORT ?? 51433),
    options: () => ({ host: '127.0.0.1', port: process.env.DBASER_TEST_MSSQL_PORT ?? '51433', user: 'sa', ssl: 'prefer' }),
    secrets: { password: 'Dbaser#2026pw' },
    setup: [
      "IF DB_ID('dbaser_erd') IS NOT NULL BEGIN ALTER DATABASE dbaser_erd SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE dbaser_erd END",
      'CREATE DATABASE dbaser_erd',
      'USE dbaser_erd',
      'CREATE SCHEMA s2',
      'CREATE TABLE s2.regiao(codigo VARCHAR(10) PRIMARY KEY, nome NVARCHAR(50))',
      'CREATE TABLE dbo.cliente(id INT IDENTITY PRIMARY KEY, nome NVARCHAR(50) NOT NULL, regiao VARCHAR(10) NULL REFERENCES s2.regiao(codigo))',
      'CREATE TABLE dbo.pedido(id INT IDENTITY PRIMARY KEY, cliente_id INT NOT NULL REFERENCES dbo.cliente(id), total DECIMAL(10,2))',
      'CREATE TABLE dbo.item(pedido_id INT NOT NULL REFERENCES dbo.pedido(id), linha INT NOT NULL, produto NVARCHAR(MAX), PRIMARY KEY (pedido_id, linha))',
      'CREATE TABLE dbo.categoria(id INT PRIMARY KEY, pai_id INT REFERENCES dbo.categoria(id))',
      'CREATE TABLE dbo.linha_nota(a INT, b INT, PRIMARY KEY (a, b))',
      'CREATE TABLE dbo.detalhe(a INT, b INT, x NVARCHAR(50), FOREIGN KEY (a, b) REFERENCES dbo.linha_nota(a, b))',
      'CREATE VIEW dbo.vw_pedidos AS SELECT id, total FROM dbo.pedido',
      'CREATE INDEX ix_cliente_nome ON dbo.cliente(nome) INCLUDE (regiao)',
      'CREATE UNIQUE INDEX ux_pedido ON dbo.pedido(cliente_id, total)',
    ],
    teardown: ['USE master', "IF DB_ID('dbaser_erd') IS NOT NULL BEGIN ALTER DATABASE dbaser_erd SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE dbaser_erd END"],
    copy: { from: 'dbo', to: 'copy_s', prepare: ['CREATE SCHEMA copy_s'], ref: { kind: 'schema', path: ['dbaser_erd', 'copy_s'] } },
    path: (t) => ['dbaser_erd', 'dbo', t],
    ref: { kind: 'schema', path: ['dbaser_erd', 'dbo'] },
    external: { schema: 'dbaser_erd.s2', name: 'regiao', column: 'codigo' },
    wide: { kind: 'database', path: ['dbaser_erd'] },
  },
  {
    title: 'SQLite',
    kind: 'sqlite',
    options: () => ({ path: join(tmp, 'erd.sqlite') }),
    setup: [
      'PRAGMA foreign_keys = ON',
      'CREATE TABLE cliente(id INTEGER PRIMARY KEY, nome TEXT NOT NULL)',
      'CREATE TABLE pedido(id INTEGER PRIMARY KEY, cliente_id INTEGER NOT NULL REFERENCES cliente(id), total NUMERIC)',
      'CREATE TABLE item(pedido_id INTEGER NOT NULL REFERENCES pedido(id), linha INTEGER NOT NULL, produto TEXT, PRIMARY KEY (pedido_id, linha))',
      'CREATE TABLE categoria(id INTEGER PRIMARY KEY, pai_id INTEGER REFERENCES categoria(id))',
      'CREATE TABLE linha_nota(a INTEGER, b INTEGER, PRIMARY KEY (a, b))',
      'CREATE TABLE detalhe(a INTEGER, b INTEGER, x TEXT, FOREIGN KEY (a, b) REFERENCES linha_nota(a, b))',
      'CREATE VIEW vw_pedidos AS SELECT id, total FROM pedido',
      'CREATE INDEX ix_cliente_nome ON cliente(nome)',
      'CREATE UNIQUE INDEX ux_pedido ON pedido(cliente_id, total)',
    ],
    teardown: [],
    copy: { prepare: [], ref: undefined, newConnection: { path: join(tmp, 'erd-copia.sqlite') } },
    path: (t) => [t],
    ref: undefined,
  },
  {
    title: 'DuckDB',
    kind: 'duckdb',
    options: () => ({ path: join(tmp, 'erd.duckdb') }),
    setup: [
      'CREATE SCHEMA e',
      'CREATE TABLE e.cliente(id INTEGER PRIMARY KEY, nome VARCHAR NOT NULL)',
      'CREATE TABLE e.pedido(id INTEGER PRIMARY KEY, cliente_id INTEGER NOT NULL REFERENCES e.cliente(id), total DECIMAL(10,2))',
      'CREATE TABLE e.item(pedido_id INTEGER NOT NULL REFERENCES e.pedido(id), linha INTEGER NOT NULL, produto VARCHAR, PRIMARY KEY (pedido_id, linha))',
      'CREATE TABLE e.categoria(id INTEGER PRIMARY KEY, pai_id INTEGER REFERENCES e.categoria(id))',
      'CREATE TABLE e.linha_nota(a INTEGER, b INTEGER, PRIMARY KEY (a, b))',
      'CREATE TABLE e.detalhe(a INTEGER, b INTEGER, x VARCHAR, FOREIGN KEY (a, b) REFERENCES e.linha_nota(a, b))',
      'CREATE VIEW e.vw_pedidos AS SELECT id, total FROM e.pedido',
      'CREATE INDEX ix_cliente_nome ON e.cliente(nome)',
      'CREATE UNIQUE INDEX ux_pedido ON e.pedido(cliente_id, total)',
    ],
    teardown: [],
    copy: { from: 'e', to: 'e2', prepare: ['CREATE SCHEMA e2'], ref: { kind: 'schema', path: ['e2'] } },
    path: (t) => ['e', t],
    ref: { kind: 'schema', path: ['e'] },
    wide: undefined,
  },
];

for (const spec of SPECS) {
  describe(`${spec.title}: diagrama ER`, async () => {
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

    const table = (m: ErdModel, name: string) => {
      const t = m.tables.find((x) => x.name === name && !x.external);
      assert.ok(t, `tabela ${name} não está no modelo: ${m.tables.map((x) => x.name).join(', ')}`);
      return t;
    };
    const rel = (m: ErdModel, from: string, to: string) => m.relations.find((r) => r.from === table(m, from).key && (r.to === table(m, to).key));

    it('tabelas, view e colunas com PK, FK e NULL', async () => {
      const m = await driver.erd!(spec.ref);
      assert.deepEqual(m.tables.filter((t) => !t.external).map((t) => t.name).sort(), ['categoria', 'cliente', 'detalhe', 'item', 'linha_nota', 'pedido', 'vw_pedidos']);
      assert.equal(table(m, 'vw_pedidos').kind, 'view');
      assert.equal(table(m, 'pedido').kind, 'table');
      const pedido = table(m, 'pedido');
      assert.deepEqual(pedido.columns.map((c) => c.name), ['id', 'cliente_id', 'total']);
      assert.deepEqual(pedido.columns.map((c) => [c.primaryKey, c.foreignKey]), [[true, false], [false, true], [false, false]]);
      assert.equal(pedido.columns[1]!.nullable, false);
      assert.ok(pedido.columns.every((c) => c.type !== ''), 'toda coluna tem tipo');
      assert.deepEqual(table(m, 'item').columns.filter((c) => c.primaryKey).map((c) => c.name), ['pedido_id', 'linha']);
      assert.equal(table(m, 'categoria').columns.find((c) => c.name === 'pai_id')!.nullable, true);
    });

    it('relações: simples, chave composta (na ordem das colunas) e auto-relação', async () => {
      const m = await driver.erd!(spec.ref);
      const pc = rel(m, 'pedido', 'cliente')!;
      assert.deepEqual([pc.fromColumns, pc.toColumns], [['cliente_id'], ['id']]);
      assert.ok(rel(m, 'item', 'pedido'));
      const self = rel(m, 'categoria', 'categoria')!;
      assert.deepEqual([self.fromColumns, self.toColumns], [['pai_id'], ['id']]);
      const comp = rel(m, 'detalhe', 'linha_nota')!;
      assert.deepEqual([comp.fromColumns, comp.toColumns], [['a', 'b'], ['a', 'b']]);
      assert.ok(table(m, 'detalhe').columns.filter((c) => c.foreignKey).map((c) => c.name).join() === 'a,b');
      assert.equal(m.relations.filter((r) => !r.to.includes('regiao') && !r.from.includes('regiao')).length, 4);
    });

    if (spec.external) {
      const ext = spec.external;
      it('relação para outro esquema vira tabela "externa" só com a coluna referenciada', async () => {
        const m = await driver.erd!(spec.ref);
        const e = m.tables.find((t) => t.external);
        assert.ok(e, 'faltou a tabela externa');
        assert.deepEqual([e.schema, e.name, e.columns.map((c) => c.name)], [ext.schema, ext.name, [ext.column]]);
        assert.ok(m.relations.some((r) => r.to === e.key && r.from === table(m, 'cliente').key));
        assert.equal(table(m, 'cliente').columns.find((c) => c.name === 'regiao')!.foreignKey, true);
      });
    }

    if (spec.wide) {
      it('escopo mais largo (banco inteiro) inclui os outros esquemas, sem "externas"', async () => {
        const m = await driver.erd!(spec.wide);
        assert.ok(m.tables.some((t) => t.name === 'regiao' && !t.external));
        assert.equal(m.tables.filter((t) => t.external).length, 0);
      });
    }

    it('índices: chave primária (simples e composta), único composto e comum, com colunas na ordem', async () => {
      const has = (ix: { columns: string[]; definition?: string }, col: string) => ix.columns.includes(col) || (ix.definition ?? '').includes(col);
      const pedido = await driver.indexes!({ kind: 'table', path: spec.path('pedido') });
      const pk = pedido.find((i) => i.primary)!;
      assert.ok(pk, `sem chave primária: ${JSON.stringify(pedido)}`);
      assert.deepEqual([pk.columns, pk.unique], [['id'], true]);
      const ux = pedido.find((i) => i.name === 'ux_pedido')!;
      assert.ok(ux, `faltou ux_pedido: ${JSON.stringify(pedido)}`);
      assert.deepEqual([ux.unique, ux.primary], [true, false]);
      if (spec.kind !== 'duckdb') assert.deepEqual(ux.columns, ['cliente_id', 'total']);
      else assert.ok(has(ux, 'cliente_id') && has(ux, 'total'));
      const cli = await driver.indexes!({ kind: 'table', path: spec.path('cliente') });
      const ix = cli.find((i) => i.name === 'ix_cliente_nome')!;
      assert.ok(ix && has(ix, 'nome'), JSON.stringify(cli));
      assert.deepEqual([ix.unique, ix.primary], [false, false]);
      if (spec.kind === 'mssql') assert.match(ix.definition ?? '', /INCLUDE \(regiao\)/);
      if (spec.kind === 'postgres') assert.match(ix.definition ?? '', /CREATE INDEX ix_cliente_nome ON/);
      const item = await driver.indexes!({ kind: 'table', path: spec.path('item') });
      assert.deepEqual(item.find((i) => i.primary)!.columns, ['pedido_id', 'linha']);
    });

    it('o DDL gerado recria a estrutura (colunas, tipos, chaves) num esquema novo, e o Mermaid cobre as mesmas tabelas', async () => {
      const m1 = await driver.erd!(spec.ref);
      const q = flavorFor(spec.kind).quote;
      const ddl = toDdl(m1, undefined, q);
      const c = spec.copy;
      let target = driver;
      let text = ddl;
      if (c.newConnection) {
        const id2 = (await mgr.add({ name: `${spec.title}-copia`, kind: spec.kind, options: c.newConnection })).id;
        target = await mgr.driver(id2);
      } else {
        text = ddl.split(`${q(c.from!)}.`).join(`${q(c.to!)}.`);
      }
      for (const sql of c.prepare) await target.execute(sql);
      for (const s of splitStatements(text, target.splitOptions)) await target.execute(s.text);
      const m2 = await target.erd!(c.ref);
      const tablesOf = (m: ErdModel) => new Map(m.tables.filter((t) => t.kind === 'table' && !t.external).map((t) => [t.name, t]));
      const [a, b] = [tablesOf(m1), tablesOf(m2)];
      assert.deepEqual([...b.keys()].sort(), [...a.keys()].sort(), 'mesmas tabelas');
      for (const [name, t] of a) {
        const copy = b.get(name)!;
        assert.deepEqual(
          copy.columns.map((x) => [x.name, x.type, x.nullable, x.primaryKey]),
          t.columns.map((x) => [x.name, x.type, x.nullable, x.primaryKey]),
          `colunas de ${name}`,
        );
      }
      const relsOf = (m: ErdModel) =>
        m.relations
          .filter((r) => !m.tables.find((t) => t.key === r.to)!.external)
          .map((r) => `${m.tables.find((t) => t.key === r.from)!.name}(${r.fromColumns})→${m.tables.find((t) => t.key === r.to)!.name}(${r.toColumns})`)
          .sort();
      assert.deepEqual(relsOf(m2), relsOf(m1), 'mesmas relações');
      assert.ok(relsOf(m1).length >= 4);
      // Mermaid: uma entidade por tabela e uma linha por relação
      const mer = toMermaid(m1);
      assert.equal((mer.match(/ \{$/gm) ?? []).length, m1.tables.length);
      assert.equal((mer.match(/o\{ /g) ?? []).length, m1.relations.length);
    });

    it('limite de tabelas: corta e avisa, mantendo as mais ligadas', async () => {
      const m = await driver.erd!(spec.ref, { maxTables: 3 });
      assert.equal(m.tables.filter((t) => !t.external).length, 3);
      assert.ok(m.truncated && m.truncated.shown === 3 && m.truncated.total >= 7);
      // pedido, cliente, item (as com mais relações) ficam
      assert.ok(m.tables.some((t) => t.name === 'pedido' && !t.external));
    });
  });
}
