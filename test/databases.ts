// Testes de contrato dos bancos de servidor, contra instâncias reais (npm run test:db sobe os contêineres).
// O mesmo conjunto de verificações roda em PostgreSQL, MySQL e SQL Server; cada banco entrega só os trechos de SQL do seu dialeto.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ConnectionManager } from '../src/core/connections';
import { splitStatements } from '../src/core/sql';
import type { Driver, QueryResult, Secrets } from '../src/core/types';
import { builtinFactories } from '../src/drivers';
import { MemoryStore, reachable } from './helpers';

interface Spec {
  title: string;
  kind: string;
  port: number;
  options: Record<string, string>;
  secrets: Secrets;
  badAuth: RegExp;
  /** Comandos que criam as tabelas cliente/pedido e a view grandes, com os dados de exemplo. */
  setup: string[];
  teardown: string[];
  /** Nome completo da tabela dentro do banco/esquema de teste. */
  qualify(table: string): string;
  /** Caminho do nó da árvore que contém as tabelas (esquema ou banco+esquema). */
  treePath: string[];
  /** Rótulo esperado na raiz da árvore. */
  root: string;
  series(n: number): string;
  sleep: string;
  tempTable: [create: string, insert: string, select: string];
  tx: { begin: string; rollback: string };
  pid: string;
  kill(pid: string): string;
  missingTable: RegExp;
  /** Tipos esperados das colunas da tabela cliente. */
  types: Record<string, RegExp>;
  hasJson: boolean;
  script: string;
  /** Resultado esperado de cada modo de SSL contra o contêiner de teste (certificado autoassinado, Postgres sem TLS). */
  ssl: { prefer: 'ok'; require: 'ok' | 'rejects'; verify: 'rejects' };
  /** SELECT que devolve 9223372036854775807 como bigint de verdade. */
  bigint: string;
  extra?(ctx: { driver: () => Driver }): void;
}

const col = (r: QueryResult, name: string, row = 0) => r.rows[row]![r.columns.findIndex((c) => c.name === name)];

const SPECS: Spec[] = [
  {
    title: 'PostgreSQL',
    kind: 'postgres',
    port: Number(process.env.DBASER_TEST_PG_PORT ?? 55432),
    options: { host: '127.0.0.1', port: process.env.DBASER_TEST_PG_PORT ?? '55432', user: 'postgres', database: 'dbaser', ssl: 'prefer' },
    secrets: { password: 'dbaser' },
    badAuth: /password authentication failed/i,
    setup: [
      'DROP SCHEMA IF EXISTS dbaser_t CASCADE',
      'CREATE SCHEMA dbaser_t',
      'CREATE TABLE dbaser_t.cliente(id serial PRIMARY KEY, nome text NOT NULL, saldo numeric(10,2), nasc date, criado timestamptz, ativo boolean, dados jsonb, foto bytea)',
      'CREATE TABLE dbaser_t.pedido(id serial PRIMARY KEY, cliente_id int REFERENCES dbaser_t.cliente(id), total numeric(10,2))',
      'CREATE VIEW dbaser_t.grandes AS SELECT * FROM dbaser_t.pedido WHERE total > 100',
      `INSERT INTO dbaser_t.cliente(nome, saldo, nasc, criado, ativo, dados, foto) VALUES
         ('Ana', 10.50, '1990-05-17', '2024-02-29 12:00:00+00', true, '{"a":[1,2]}', decode('dead', 'hex')),
         ('Bruno', NULL, NULL, NULL, false, NULL, NULL)`,
      'INSERT INTO dbaser_t.pedido(cliente_id, total) VALUES (1, 50), (1, 500), (2, 20)',
    ],
    teardown: ['DROP SCHEMA IF EXISTS dbaser_t CASCADE'],
    qualify: (t) => `dbaser_t.${t}`,
    treePath: ['dbaser_t'],
    root: 'dbaser_t',
    series: (n) => `SELECT g AS x FROM generate_series(1, ${n}) g`,
    sleep: 'SELECT pg_sleep(30)',
    tempTable: ['CREATE TEMP TABLE t(x int)', 'INSERT INTO t VALUES (7)', 'SELECT x FROM t'],
    tx: { begin: 'BEGIN', rollback: 'ROLLBACK' },
    pid: 'SELECT pg_backend_pid()',
    kill: (pid) => `SELECT pg_terminate_backend(${pid})`,
    missingTable: /does not exist/i,
    types: { id: /^integer$/, nome: /^text$/, saldo: /^numeric$/, nasc: /^date$/, criado: /^timestamptz$/, ativo: /^boolean$/, dados: /^jsonb$/, foto: /^bytea$/ },
    hasJson: true,
    script: 'SELECT 1 AS a; SELECT 2 AS b',
    ssl: { prefer: 'ok', require: 'rejects', verify: 'rejects' }, // a imagem padrão do Postgres não habilita TLS: prefer cai para texto simples
    bigint: 'SELECT 9223372036854775807 AS v',
    extra: ({ driver }) => {
      it('bloco $$ (dollar-quoting) executa como um comando só', async () => {
        const sql = "DO $f$ BEGIN PERFORM 1; PERFORM 2; END $f$; SELECT 'depois' AS x";
        const parts = splitStatements(sql, driver().splitOptions);
        assert.equal(parts.length, 2);
        assert.equal((await driver().execute(parts[0]!.text)).message, 'Command executed.');
      });
      it('arrays de datas chegam como texto e o tipo mostra int4[]', async () => {
        const r = await driver().execute("SELECT ARRAY[DATE '2024-01-01'] AS d, ARRAY[1,2] AS n");
        assert.deepEqual(r.rows[0], [['2024-01-01'], [1, 2]]);
        assert.deepEqual(r.columns.map((c) => c.type), ['date[]', 'int4[]']);
      });
    },
  },
  {
    title: 'MySQL',
    kind: 'mysql',
    port: Number(process.env.DBASER_TEST_MYSQL_PORT ?? 53306),
    options: { host: '127.0.0.1', port: process.env.DBASER_TEST_MYSQL_PORT ?? '53306', user: 'root', database: 'dbaser', ssl: 'prefer' },
    secrets: { password: 'dbaser' },
    badAuth: /access denied/i,
    setup: [
      'SET SESSION cte_max_recursion_depth = 100000000',
      'DROP DATABASE IF EXISTS dbaser_t',
      'CREATE DATABASE dbaser_t',
      'CREATE TABLE dbaser_t.cliente(id INT AUTO_INCREMENT PRIMARY KEY, nome VARCHAR(100) NOT NULL, saldo DECIMAL(10,2), nasc DATE, criado DATETIME, ativo BOOLEAN, dados JSON, foto BLOB)',
      'CREATE TABLE dbaser_t.pedido(id INT AUTO_INCREMENT PRIMARY KEY, cliente_id INT, total DECIMAL(10,2), FOREIGN KEY (cliente_id) REFERENCES dbaser_t.cliente(id))',
      'CREATE VIEW dbaser_t.grandes AS SELECT * FROM dbaser_t.pedido WHERE total > 100',
      `INSERT INTO dbaser_t.cliente(nome, saldo, nasc, criado, ativo, dados, foto) VALUES
         ('Ana', 10.50, '1990-05-17', '2024-02-29 12:00:00', TRUE, '{"a":[1,2]}', X'DEAD'),
         ('Bruno', NULL, NULL, NULL, FALSE, NULL, NULL)`,
      'INSERT INTO dbaser_t.pedido(cliente_id, total) VALUES (1, 50), (1, 500), (2, 20)',
    ],
    teardown: ['DROP DATABASE IF EXISTS dbaser_t'],
    qualify: (t) => `dbaser_t.${t}`,
    treePath: ['dbaser_t'],
    root: 'dbaser_t',
    series: (n) => `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${n}) SELECT x FROM c`,
    sleep: 'SELECT SLEEP(30)',
    tempTable: ['CREATE TEMPORARY TABLE t(x INT)', 'INSERT INTO t VALUES (7)', 'SELECT x FROM t'],
    tx: { begin: 'START TRANSACTION', rollback: 'ROLLBACK' },
    pid: 'SELECT CONNECTION_ID()',
    kill: (pid) => `KILL ${pid}`,
    missingTable: /doesn't exist/i,
    types: { id: /^int$/, nome: /^varchar$/, saldo: /^decimal$/, nasc: /^date$/, criado: /^datetime$/, ativo: /^tinyint$/, dados: /^json$/, foto: /^blob$/ },
    hasJson: true,
    script: 'SELECT 1 AS a; SELECT 2 AS b',
    ssl: { prefer: 'ok', require: 'ok', verify: 'rejects' },
    bigint: 'SELECT 9223372036854775807 AS v',
    extra: ({ driver }) => {
      it('\\\' dentro de string não quebra o divisor (backslashEscapes)', async () => {
        const sql = "SELECT 'it\\'s; ok' AS s; SELECT 2 AS b";
        const parts = splitStatements(sql, driver().splitOptions);
        assert.equal(parts.length, 2);
        assert.deepEqual((await driver().execute(parts[0]!.text)).rows, [["it's; ok"]]);
      });
      it('tipos: unsigned, binário e NULL', async () => {
        const r = await driver().execute("SELECT CAST(5 AS UNSIGNED) AS u, X'DEAD' AS b, NULL AS n");
        assert.deepEqual(r.columns.map((c) => c.type), ['bigint unsigned', 'varbinary', 'null']);
      });
      it('credencial fora do cache do servidor: "sem SSL" orienta o usuário; "usar SSL se oferecer" conecta', async () => {
        const factory = builtinFactories.find((f) => f.kind === 'mysql')!;
        const make = (ssl: string) => factory.create({ id: 't', name: 't', kind: 'mysql', options: { ...SPECS[1]!.options, ssl } }, { password: 'dbaser' });
        const admin = make('prefer');
        await admin.connect();
        await admin.execute('FLUSH PRIVILEGES'); // esfria o cache do caching_sha2_password, como num servidor recém-iniciado
        await admin.disconnect();
        await assert.rejects(make('disable').connect(), /requires a secure connection.*caching_sha2_password/);
        const ok = make('prefer'); // com TLS não precisa buscar a chave RSA
        await ok.connect();
        assert.equal(Number((await ok.execute('SELECT 1 AS n')).rows[0]![0]), 1);
        await ok.disconnect();
      });
    },
  },
  {
    title: 'SQL Server',
    kind: 'mssql',
    port: Number(process.env.DBASER_TEST_MSSQL_PORT ?? 51433),
    options: { host: '127.0.0.1', port: process.env.DBASER_TEST_MSSQL_PORT ?? '51433', user: 'sa', ssl: 'prefer' },
    secrets: { password: 'Dbaser#2026pw' },
    badAuth: /login failed/i,
    setup: [
      'IF DB_ID(\'dbaser_t\') IS NOT NULL BEGIN ALTER DATABASE dbaser_t SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE dbaser_t END',
      'CREATE DATABASE dbaser_t',
      'USE dbaser_t',
      'CREATE TABLE dbo.cliente(id INT IDENTITY PRIMARY KEY, nome NVARCHAR(100) NOT NULL, saldo DECIMAL(10,2), nasc DATE, criado DATETIME2, ativo BIT, foto VARBINARY(100))',
      'CREATE TABLE dbo.pedido(id INT IDENTITY PRIMARY KEY, cliente_id INT REFERENCES dbo.cliente(id), total DECIMAL(10,2))',
      'CREATE VIEW dbo.grandes AS SELECT * FROM dbo.pedido WHERE total > 100',
      `INSERT INTO dbo.cliente(nome, saldo, nasc, criado, ativo, foto) VALUES
         (N'Ana', 10.50, '1990-05-17', '2024-02-29 12:00:00', 1, 0xDEAD),
         (N'Bruno', NULL, NULL, NULL, 0, NULL)`,
      'INSERT INTO dbo.pedido(cliente_id, total) VALUES (1, 50), (1, 500), (2, 20)',
    ],
    teardown: ["USE master", "IF DB_ID('dbaser_t') IS NOT NULL BEGIN ALTER DATABASE dbaser_t SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE dbaser_t END"],
    qualify: (t) => `dbaser_t.dbo.${t}`,
    treePath: ['dbaser_t', 'dbo'],
    root: 'dbaser_t',
    series: (n) => `WITH c AS (SELECT 1 AS x UNION ALL SELECT x + 1 FROM c WHERE x < ${n}) SELECT x FROM c OPTION (MAXRECURSION 0)`,
    sleep: "WAITFOR DELAY '00:00:30'",
    tempTable: ['CREATE TABLE #t(x INT)', 'INSERT INTO #t VALUES (7)', 'SELECT x FROM #t'],
    tx: { begin: 'BEGIN TRANSACTION', rollback: 'ROLLBACK TRANSACTION' },
    pid: 'SELECT @@SPID',
    kill: (pid) => `KILL ${pid}`,
    missingTable: /invalid object name/i,
    types: { id: /^int$/, nome: /^nvarchar$/, saldo: /^decimal\(10,2\)$/, nasc: /^date$/, criado: /^datetime2$/, ativo: /^bit$/, foto: /^varbinary$/ },
    hasJson: false,
    script: 'SELECT 1 AS a\nGO\nSELECT 2 AS b',
    ssl: { prefer: 'ok', require: 'ok', verify: 'rejects' },
    // Em T-SQL o literal 9223372036854775807 é numeric(19,0), não bigint; só o bigint de verdade é exato (ver README).
    bigint: 'SELECT CAST(9223372036854775807 AS bigint) AS v',
    extra: ({ driver }) => {
      it('GO separa lotes e o último resultado é o do último lote', async () => {
        const parts = splitStatements('SELECT 1 AS a\nGO\nSELECT 2 AS b\ngo\n', driver().splitOptions);
        assert.deepEqual(parts.map((p) => p.text), ['SELECT 1 AS a', 'SELECT 2 AS b']);
      });
      it('datetimeoffset é mostrado em UTC, time sem data, e decimais viram número', async () => {
        const r = await driver().execute("SELECT CAST('2024-02-29 12:00:00.5 +03:00' AS datetimeoffset) AS o, CAST('23:59:58' AS time) AS t, CAST(0.1 AS decimal(5,2)) AS d");
        assert.deepEqual(r.rows[0], ['2024-02-29 09:00:00.500 +00:00', '23:59:58', 0.1]);
      });
    },
  },
];

for (const spec of SPECS) {
  describe(`${spec.title} (contrato do driver)`, async () => {
    if (!(await reachable(spec.port))) {
      it(`pulado: ${spec.title} não responde na porta ${spec.port} (rode "npm run test:db" para subir os contêineres)`, { skip: true }, () => undefined);
      return;
    }

    const mgr = new ConnectionManager(new MemoryStore(), builtinFactories);
    let id = '';
    const driver = () => driverRef!;
    let driverRef: Driver | undefined;
    const run = (sql: string, maxRows?: number) => driver().execute(sql, { maxRows });
    const T = (t: string) => spec.qualify(t);

    before(async () => {
      const c = await mgr.add({ name: spec.title, kind: spec.kind, options: spec.options, secrets: spec.secrets });
      id = c.id;
      driverRef = await mgr.driver(id);
      for (const sql of spec.setup) await run(sql);
    });
    after(async () => {
      try {
        for (const sql of spec.teardown) await run(sql);
      } finally {
        await mgr.disposeAll();
      }
    });

    it('árvore: raiz → tabelas/views → colunas, com PK e NOT NULL', async () => {
      const root = await driver().children();
      assert.ok(root.some((n) => n.label === spec.root), `raiz deveria conter ${spec.root}: ${root.map((n) => n.label).join(', ')}`);
      const tables = await driver().children({ kind: 'schema', path: spec.treePath });
      assert.deepEqual(tables.map((t) => [t.label, t.ref.kind]), [['cliente', 'table'], ['grandes', 'view'], ['pedido', 'table']]);
      const cols = await driver().children(tables[0]!.ref);
      const byName = Object.fromEntries(cols.map((c) => [c.label, c.description ?? '']));
      assert.deepEqual(cols.map((c) => c.label), ['id', 'nome', 'saldo', 'nasc', 'criado', 'ativo', ...(spec.hasJson ? ['dados'] : []), 'foto']);
      assert.match(byName.id!, /PK/);
      assert.match(byName.nome!, /NOT NULL/);
      assert.doesNotMatch(byName.saldo!, /PK|NOT NULL/);
    });

    it('preview da tabela devolve as linhas pedidas', async () => {
      const tables = await driver().children({ kind: 'schema', path: spec.treePath });
      const sql = await driver().previewQuery!(tables[0]!.ref, 1);
      const r = await run(sql);
      assert.equal(r.rowCount, 1);
      assert.equal(col(r, 'nome'), 'Ana');
    });

    it('valores e tipos: texto, número, data, booleano, binário e NULL', async () => {
      const r = await run(`SELECT * FROM ${T('cliente')} ORDER BY id`);
      assert.equal(r.rowCount, 2);
      assert.equal(Number(col(r, 'id')), 1);
      assert.equal(col(r, 'nome'), 'Ana');
      assert.equal(Number(col(r, 'saldo')), 10.5);
      assert.match(String(col(r, 'nasc')), /^1990-05-17/);
      assert.match(String(col(r, 'criado')), /^2024-02-29 12:00:00/);
      assert.ok(col(r, 'ativo') === true || col(r, 'ativo') === 1, `ativo = ${col(r, 'ativo')}`);
      assert.equal(col(r, 'foto'), '0xdead');
      if (spec.hasJson) assert.deepEqual(col(r, 'dados'), { a: [1, 2] });
      for (const name of ['saldo', 'nasc', 'criado', 'foto']) assert.equal(col(r, name, 1), null, `${name} do Bruno deveria ser NULL`);
      for (const [name, re] of Object.entries(spec.types)) {
        assert.match(r.columns.find((c) => c.name === name)?.type ?? '', re, `tipo de ${name}`);
      }
      JSON.stringify(r); // tem que serializar para a webview
    });

    it('inteiro de 64 bits chega sem perder precisão', async () => {
      const r = await run(spec.bigint);
      assert.equal(String(r.rows[0]![0]), '9223372036854775807');
    });

    it('JOIN mantém colunas de mesmo nome', async () => {
      const r = await run(`SELECT c.id, p.id FROM ${T('cliente')} c JOIN ${T('pedido')} p ON p.cliente_id = c.id ORDER BY p.id`);
      assert.deepEqual(r.columns.map((c) => c.name), ['id', 'id']);
      assert.deepEqual(r.rows.map((row) => row.map(Number)), [[1, 1], [1, 2], [2, 3]]);
    });

    it('maxRows: trunca só quando há mais; o limite exato não é truncado', async () => {
      const a = await run(spec.series(5000), 100);
      assert.deepEqual([a.rowCount, a.truncated], [100, true]);
      const b = await run(spec.series(100), 100);
      assert.deepEqual([b.rowCount, b.truncated], [100, false]);
      assert.equal(Number(b.rows[99]![0]), 100);
    });

    it('truncar um resultado gigante é rápido e a conexão continua utilizável', async () => {
      const t0 = Date.now();
      const r = await run(spec.series(3_000_000), 10);
      assert.deepEqual([r.rowCount, r.truncated], [10, true]);
      assert.ok(Date.now() - t0 < 15_000, `demorou ${Date.now() - t0} ms`);
      assert.equal(Number((await run('SELECT 1 AS ok')).rows[0]![0]), 1);
    });

    it('mensagens de DML e DDL', async () => {
      const t = T('pedido');
      assert.equal((await run(`INSERT INTO ${t}(cliente_id, total) VALUES (2, 1)`)).message, '1 row affected.');
      assert.equal((await run(`UPDATE ${t} SET total = 2 WHERE id = -1`)).message, '0 rows affected.');
      assert.equal((await run(`DELETE FROM ${t} WHERE total = 1`)).message, '1 row affected.');
      const ddl = await run(`CREATE TABLE ${T('tmp_ddl')}(x INT)`);
      assert.equal(ddl.message, 'Command executed.');
      assert.equal(ddl.columns.length, 0);
      await run(`DROP TABLE ${T('tmp_ddl')}`);
    });

    it('erro de SQL traz a mensagem do servidor', async () => {
      await assert.rejects(run(`SELECT * FROM ${T('nao_existe')}`), spec.missingTable);
    });

    it('a sessão persiste entre chamadas (tabela temporária)', async () => {
      const [create, insert, select] = spec.tempTable;
      await run(create);
      await run(insert);
      assert.equal(Number((await run(select)).rows[0]![0]), 7);
    });

    it('transação aberta numa chamada e desfeita em outra', async () => {
      const count = async () => Number((await run(`SELECT count(*) FROM ${T('pedido')}`)).rows[0]![0]);
      const before = await count();
      await run(spec.tx.begin);
      await run(`INSERT INTO ${T('pedido')}(cliente_id, total) VALUES (1, 999)`);
      assert.equal(await count(), before + 1);
      await run(spec.tx.rollback);
      assert.equal(await count(), before);
    });

    it('chamadas simultâneas (consultas + árvore) são atendidas em ordem', async () => {
      const [a, tree, b, c] = await Promise.all([run('SELECT 1 AS n'), driver().children(), run('SELECT 2 AS n'), run('SELECT 3 AS n')]);
      assert.deepEqual([a, b, c].map((r) => Number(r.rows[0]![0])), [1, 2, 3]);
      assert.ok(tree.length > 0);
    });

    it('script com vários comandos é dividido conforme o dialeto', async () => {
      const parts = splitStatements(spec.script, driver().splitOptions);
      assert.equal(parts.length, 2);
      let last: QueryResult | undefined;
      for (const p of parts) last = await run(p.text);
      assert.equal(Number(last!.rows[0]![0]), 2);
    });

    it('cancelar interrompe a consulta em andamento e a conexão se recupera', async () => {
      const long = run(spec.sleep);
      const t0 = Date.now();
      setTimeout(() => void driver().cancel?.(), 400);
      await assert.rejects(long, /Query canceled\./);
      assert.ok(Date.now() - t0 < 6000, `cancelamento demorou ${Date.now() - t0} ms`);
      assert.equal(Number((await run('SELECT 5 AS n')).rows[0]![0]), 5);
    });

    it('cancelar sem nada rodando não faz nada', async () => {
      await driver().cancel?.();
      assert.equal(Number((await run('SELECT 6 AS n')).rows[0]![0]), 6);
    });

    it('reconecta sozinho quando o servidor derruba a conexão', async () => {
      const pid = String((await run(spec.pid)).rows[0]![0]);
      const admin = builtinFactories.find((f) => f.kind === spec.kind)!.create({ id: 'admin', name: 'admin', kind: spec.kind, options: spec.options }, spec.secrets);
      await admin.connect();
      try {
        await admin.execute(spec.kill(pid));
      } finally {
        await admin.disconnect();
      }
      const deadline = Date.now() + 8000;
      while (driver().isAlive?.() !== false && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      assert.equal(driver().isAlive?.(), false, 'o driver deveria perceber a queda');
      const again = await mgr.driver(id);
      assert.notEqual(again, driverRef, 'deveria ser uma conexão nova');
      driverRef = again;
      assert.equal(Number((await run('SELECT 8 AS n')).rows[0]![0]), 8);
    });

    it('senha errada: falha ao conectar com a mensagem do servidor', async () => {
      const bad = await mgr.add({ name: 'ruim', kind: spec.kind, options: spec.options, secrets: { password: 'senha-errada' } });
      await assert.rejects(mgr.driver(bad.id), spec.badAuth);
    });

    it('servidor inalcançável falha rápido, sem travar', async () => {
      const off = await mgr.add({ name: 'fora', kind: spec.kind, options: { ...spec.options, port: '1' }, secrets: spec.secrets });
      const t0 = Date.now();
      await assert.rejects(mgr.driver(off.id), /./);
      assert.ok(Date.now() - t0 < 15_000);
    });

    it('SSL: "sem validar" e "validando" se comportam como o esperado', async () => {
      const as = async (ssl: string) => {
        const c = await mgr.add({ name: `ssl-${ssl}`, kind: spec.kind, options: { ...spec.options, ssl }, secrets: spec.secrets });
        return mgr.driver(c.id);
      };
      assert.equal(Number((await (await as('prefer')).execute('SELECT 1 AS n')).rows[0]![0]), 1);
      assert.equal(Number((await (await as('disable')).execute('SELECT 1 AS n')).rows[0]![0]), 1);
      if (spec.ssl.require === 'ok') assert.equal(Number((await (await as('require')).execute('SELECT 1 AS n')).rows[0]![0]), 1);
      else await assert.rejects(as('require'), /ssl|tls/i);
      // Os servidores de teste usam certificado autoassinado: validar tem que recusar.
      await assert.rejects(as('verify'), /self.signed|certificate|unable to verify|ssl|tls/i);
    });

    spec.extra?.({ driver });
  });
}
