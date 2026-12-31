// Gravar um nó do pipeline numa tabela (core/tableWrite.ts) contra os bancos de verdade: SQLite e DuckDB sempre; PostgreSQL, MySQL e
// SQL Server quando os contêineres de `npm run test:db` estão de pé (senão, pulam). Databricks não tem como testar aqui.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { dropTableSql, qualifiedTable, renameTableSql, writeTable, writeTargetFor, type WriteRequest } from '../src/core/tableWrite';
import type { Driver, Secrets } from '../src/core/types';
import { builtinFactories } from '../src/drivers';
import { reachable } from './helpers';

const dir = mkdtempSync(join(tmpdir(), 'dbaser-write-'));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

interface Target {
  title: string;
  kind: string;
  port?: number;
  options: Record<string, string>;
  secrets?: Secrets;
  /** Nome da tabela de teste, como a pessoa escreveria (partes). */
  table: string[];
  /** SELECT que devolve id, valor (como texto exato), quando (como texto), ok (como 0/1) e nome, ordenado. */
  check: string;
  drop: string;
}

const TARGETS: Target[] = [
  {
    title: 'SQLite',
    kind: 'sqlite',
    options: { path: join(dir, 'w.sqlite') },
    table: ['resumo'],
    // SQLite: decimal vira REAL (afinidade NUMERIC) e data/hora fica como texto
    check: 'SELECT id, CAST(valor AS TEXT), substr(quando, 1, 19), ok, nome FROM resumo ORDER BY id',
    drop: 'DROP TABLE IF EXISTS resumo',
  },
  {
    title: 'DuckDB',
    kind: 'duckdb',
    options: { path: join(dir, 'w.duckdb') },
    table: ['main', 'resumo'],
    check: "SELECT id, CAST(valor AS VARCHAR), strftime(quando AT TIME ZONE 'UTC', '%Y-%m-%d %H:%M:%S'), CAST(ok AS INT), nome FROM main.resumo ORDER BY id",
    drop: 'DROP TABLE IF EXISTS main.resumo',
  },
  {
    title: 'PostgreSQL',
    kind: 'postgres',
    port: 55432,
    options: { host: '127.0.0.1', port: '55432', user: 'postgres', database: 'dbaser', ssl: 'prefer' },
    secrets: { password: 'dbaser' },
    table: ['public', 'Resumo Vendas'],
    check: `SELECT id, valor::text, to_char(quando AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'), ok::int, nome FROM public."Resumo Vendas" ORDER BY id`,
    drop: 'DROP TABLE IF EXISTS public."Resumo Vendas"',
  },
  {
    title: 'MySQL',
    kind: 'mysql',
    port: 53306,
    options: { host: '127.0.0.1', port: '53306', user: 'root', database: 'dbaser', ssl: 'prefer' },
    secrets: { password: 'dbaser' },
    table: ['dbaser', 'resumo'],
    check: "SELECT id, CAST(valor AS CHAR), DATE_FORMAT(CONVERT_TZ(quando, @@session.time_zone, '+00:00'), '%Y-%m-%d %H:%i:%s'), ok, nome FROM dbaser.resumo ORDER BY id",
    drop: 'DROP TABLE IF EXISTS dbaser.resumo',
  },
  {
    title: 'SQL Server',
    kind: 'mssql',
    port: 51433,
    options: { host: '127.0.0.1', port: '51433', user: 'sa', ssl: 'prefer' },
    secrets: { password: 'Dbaser#2026pw' },
    table: ['dbo', 'resumo'],
    check: "SELECT id, CAST(valor AS NVARCHAR(40)), CONVERT(VARCHAR(19), SWITCHOFFSET(quando, '+00:00'), 120), CAST(ok AS INT), nome FROM dbo.resumo ORDER BY id",
    drop: "IF OBJECT_ID('dbo.resumo') IS NOT NULL DROP TABLE dbo.resumo",
  },
];

/** O nó como sai do DuckDB do notebook: 64 bits e decimal como texto, data com fuso, booleano, texto com aspas e barra. */
const NODE: WriteRequest['data'] = {
  columns: [
    { name: 'id', type: 'BIGINT' },
    { name: 'valor', type: 'DECIMAL(18,2)' },
    { name: 'quando', type: 'TIMESTAMP WITH TIME ZONE' },
    { name: 'ok', type: 'BOOLEAN' },
    { name: 'nome', type: 'VARCHAR' },
  ],
  rows: [
    ['9007199254740993', '12345678901.78', '2024-02-29 12:30:00+00', true, "O'Neil \\ \"aspas\" ção"],
    ['2', '-0.50', null, false, null],
  ],
};
const EXPECTED = [
  ['2', '-0.5', null, 0, null],
  ['9007199254740993', '12345678901.78', '2024-02-29 12:30:00', 1, "O'Neil \\ \"aspas\" ção"],
];
/** Normaliza o que cada banco devolve (número/texto; decimal sem zeros à direita) para comparar. */
const dec = (v: unknown) => String(v).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
const norm = (rows: unknown[][]) => rows.map((r) => [String(r[0]), dec(r[1]), r[2] === null ? null : String(r[2]), Number(r[3]), r[4] ?? null]);

for (const target of TARGETS) {
  describe(`gravar nó em tabela: ${target.title}`, async () => {
    const up = target.port === undefined || (await reachable(target.port));
    const skip = up ? false : `sem ${target.title} (npm run test:db sobe os contêineres)`;
    let driver: Driver;
    if (up) {
      const factory = builtinFactories.find((f) => f.kind === target.kind)!;
      driver = factory.create({ id: 'w', name: 'w', kind: target.kind, options: target.options }, target.secrets ?? {});
      await driver.connect();
      await driver.execute(target.drop);
    }
    after(async () => {
      if (!up) return;
      await driver.execute(target.drop).catch(() => undefined);
      await driver.disconnect();
    });
    const read = async () => norm((await driver.execute(target.check)).rows);

    it('não existe: cria com os tipos do destino e grava (64 bits, decimal, fuso, booleano e texto exatos)', { skip }, async () => {
      const progress: number[] = [];
      const out = await writeTable(driver, target.kind, { table: target.table, mode: 'append', data: NODE }, { progress: (d) => progress.push(d) });
      assert.equal(out.action, 'created');
      assert.equal(out.rows, 2);
      assert.deepEqual(await read(), EXPECTED);
      assert.deepEqual(progress, [0, 2]);
    });
    it('append acrescenta; colunas casadas pelo nome em qualquer ordem e caixa', { skip }, async () => {
      const shuffled = { columns: [NODE.columns[4]!, { ...NODE.columns[0]!, name: 'ID' }], rows: [['novo', '3']] };
      const out = await writeTable(driver, target.kind, { table: target.table, mode: 'append', data: shuffled });
      assert.equal(out.action, 'appended');
      assert.deepEqual((await read()).map((r) => [r[0], r[4]]), [['2', null], ['3', 'novo'], ['9007199254740993', "O'Neil \\ \"aspas\" ção"]].sort((a, b) => Number(a[0]) - Number(b[0])));
    });
    it('create com a tabela já existente é recusado; coluna que a tabela não tem é recusada', { skip }, async () => {
      await assert.rejects(writeTable(driver, target.kind, { table: target.table, mode: 'create', data: NODE }), /already exists/);
      const extra = { columns: [...NODE.columns, { name: 'sobrando', type: 'VARCHAR' }], rows: [] };
      await assert.rejects(writeTable(driver, target.kind, { table: target.table, mode: 'append', data: extra }), /has no column sobrando/);
    });
    it('overwrite apaga o que havia e grava; falha no meio desfaz tudo (transação)', { skip }, async () => {
      const out = await writeTable(driver, target.kind, { table: target.table, mode: 'overwrite', data: NODE });
      assert.equal(out.action, 'overwritten');
      assert.deepEqual(await read(), EXPECTED);
      // a 2ª linha não cabe (texto num BIGINT): nada pode ficar gravado, nem o DELETE do overwrite
      const before = await read();
      if (target.kind !== 'sqlite') {
        // o SQLite aceita texto num INTEGER (tipagem dinâmica): nele a falha vem do cancelamento, abaixo
        const bad = { columns: NODE.columns.slice(0, 1), rows: [['10'], ['não é número']] };
        await assert.rejects(writeTable(driver, target.kind, { table: target.table, mode: 'overwrite', data: bad }));
        assert.deepEqual(await read(), before);
      }
      // cancelar depois do 1º lote: o DELETE e o lote já gravado são desfeitos
      const many = { columns: NODE.columns.slice(0, 1), rows: Array.from({ length: 2500 }, (_, i) => [String(i + 1000)]) };
      let done = 0;
      await assert.rejects(
        writeTable(driver, target.kind, { table: target.table, mode: 'overwrite', data: many }, { progress: (d) => (done = d), cancelled: () => done > 0 }),
        /Write canceled/,
      );
      assert.ok(done > 0 && done < 2500);
      assert.deepEqual(await read(), before);
    });
    it('tabela nova que falha no meio é removida', { skip }, async () => {
      const other = [...target.table.slice(0, -1), 'resumo_falha'];
      const bad = { columns: NODE.columns.slice(0, 1), rows: [['10'], ['x']] };
      if (target.kind === 'sqlite') return; // aceita o texto
      await assert.rejects(writeTable(driver, target.kind, { table: other, mode: 'append', data: bad }));
      const probe = `SELECT * FROM ${other.map((p) => (target.kind === 'mysql' ? `\`${p}\`` : target.kind === 'mssql' ? `[${p}]` : `"${p}"`)).join('.')}`;
      await assert.rejects(driver.execute(probe), Error, 'a tabela criada por esta gravação não fica para trás');
    });
    it('renomear (no mesmo esquema/banco) e apagar a tabela gravada (aba Objetos do pipeline)', { skip }, async () => {
      const target_ = writeTargetFor(target.kind)!;
      const renamed = [...target.table.slice(0, -1), 'resumo renomeado'];
      await driver.execute(renameTableSql(target.kind, target_, target.table, 'resumo renomeado'));
      await assert.rejects(driver.execute(`SELECT * FROM ${qualifiedTable(target_, target.table)}`));
      assert.equal((await driver.execute(`SELECT * FROM ${qualifiedTable(target_, renamed)}`)).rows.length, 2);
      await driver.execute(renameTableSql(target.kind, target_, renamed, target.table[target.table.length - 1]!));
      assert.deepEqual(await read(), EXPECTED);
      await driver.execute(dropTableSql(target_, target.table));
      await assert.rejects(driver.execute(`SELECT * FROM ${qualifiedTable(target_, target.table)}`));
      await writeTable(driver, target.kind, { table: target.table, mode: 'create', data: NODE });
    });
    it('muitas linhas: vários lotes', { skip }, async () => {
      const many = { columns: NODE.columns.slice(0, 2), rows: Array.from({ length: 1234 }, (_, i) => [String(i + 100), `${i}.25`]) };
      await writeTable(driver, target.kind, { table: target.table, mode: 'overwrite', data: many });
      const n = (await driver.execute(target.check)).rows.length;
      assert.equal(n, 1234);
    });
  });
}
