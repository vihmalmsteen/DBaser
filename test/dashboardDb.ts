// Os filtros dos painéis nos bancos de verdade (npm run test:db): o que a pessoa escolhe chega ao banco como VALOR, com o tipo da coluna de
// onde veio, qualquer que seja o texto (aspas, barras, %, comentários), e nunca como comando. SQLite e DuckDB rodam sempre; banco fora do
// ar = teste pulado.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ConnectionManager } from '../src/core/connections';
import { optionsOf } from '../src/core/dashboard';
import { renderTemplate, type FilterValue } from '../src/core/queryTemplate';
import { splitStatements } from '../src/core/sql';
import type { Driver, JsonValue, QueryResult, Secrets } from '../src/core/types';
import { builtinFactories } from '../src/drivers';
import { MemoryStore, reachable } from './helpers';


/** Textos que quebrariam uma consulta montada por colagem. */
const HARD = ["pão d'água", '10\\', "\\' OR 1=1 -- ", '100% "puro"', "'; DROP TABLE x; --", '/* x */ {{nome}}', 'ação 😀', '$$a$$', '[[b]]'];

interface Spec {
  title: string;
  kind: string;
  port?: number;
  options: Record<string, string>;
  secrets?: Secrets;
  /** Tipos de: texto, decimal, data, data com hora, inteiro grande. */
  types: [string, string, string, string, string];
  temp: string;
}
const SPECS: Spec[] = [
  { title: 'SQLite', kind: 'sqlite', options: { path: ':memory:' }, types: ['TEXT', 'NUMERIC', 'TEXT', 'TEXT', 'INTEGER'], temp: 'CREATE TEMP TABLE filtro' },
  { title: 'DuckDB', kind: 'duckdb', options: { path: ':memory:' }, types: ['VARCHAR', 'DECIMAL(12,2)', 'DATE', 'TIMESTAMP', 'BIGINT'], temp: 'CREATE TEMP TABLE filtro' },
  { title: 'PostgreSQL', kind: 'postgres', port: 55432, options: { host: '127.0.0.1', port: '55432', user: 'postgres', database: 'dbaser', ssl: 'prefer' }, secrets: { password: 'dbaser' }, types: ['text', 'numeric(12,2)', 'date', 'timestamp', 'bigint'], temp: 'CREATE TEMP TABLE filtro' },
  { title: 'MySQL', kind: 'mysql', port: 53306, options: { host: '127.0.0.1', port: '53306', user: 'root', database: 'dbaser', ssl: 'prefer' }, secrets: { password: 'dbaser' }, types: ['VARCHAR(50) CHARACTER SET utf8mb4', 'DECIMAL(12,2)', 'DATE', 'DATETIME', 'BIGINT'], temp: 'CREATE TEMPORARY TABLE filtro' },
  { title: 'SQL Server', kind: 'mssql', port: 51433, options: { host: '127.0.0.1', port: '51433', user: 'sa', ssl: 'prefer' }, secrets: { password: 'Dbaser#2026pw' }, types: ['NVARCHAR(50)', 'DECIMAL(12,2)', 'DATE', 'DATETIME2(0)', 'BIGINT'], temp: 'CREATE TABLE #filtro' },
];

for (const spec of SPECS) {
  describe(`filtros · ${spec.title}`, async () => {
    if (spec.port && !(await reachable(spec.port))) {
      it(`pulado: ${spec.title} não responde na porta ${spec.port} (rode "npm run test:db")`, { skip: true }, () => undefined);
      return;
    }
    const manager = new ConnectionManager(new MemoryStore(), builtinFactories);
    const table = spec.temp.split(' ').at(-1)!;
    let driver: Driver;
    const literal = (v: JsonValue, type: string) => driver.dialect!.literal(v, type);
    /** Executa como o painel: os trechos com as escolhas, um comando só. */
    const run = async (sql: string, filters: Record<string, FilterValue | JsonValue[]>): Promise<QueryResult> => {
      const text = renderTemplate(sql, { kind: spec.kind, literal }, new Map(Object.entries(filters).map(([k, v]) => [k, Array.isArray(v) ? { values: v } : v])));
      const list = splitStatements(text, driver.splitOptions);
      assert.equal(list.length, 1, `um comando continua um comando: ${text}`);
      return driver.execute(list[0]!.text);
    };
    const ids = async (sql: string, filters: Record<string, FilterValue | JsonValue[]>) => (await run(sql, filters)).rows.map((r) => Number(r[0]));

    before(async () => {
      const c = await manager.add({ name: spec.title, kind: spec.kind, options: spec.options, secrets: spec.secrets ?? {} });
      driver = await manager.driver(c.id);
      const [text, dec, date, stamp, big] = spec.types;
      await driver.execute(`${spec.temp}(id INT, nome ${text}, preco ${dec}, dia ${date}, quando ${stamp}, codigo ${big})`);
      for (const [i, nome] of HARD.entries()) {
        await driver.execute(`INSERT INTO ${table} VALUES (${i + 1}, ${literal(nome, text!)}, ${i + 1}.50, '2026-01-0${i + 1}', '2026-01-0${i + 1} 10:20:30', ${9007199254740990n + BigInt(i + 1)})`);
      }
    });
    after(() => manager.disposeAll());

    it('lista: cada opção que a consulta devolve acha a linha dela, uma ou várias de uma vez', async () => {
      const got = optionsOf({ value: 'nome' }, await driver.execute(`SELECT nome FROM ${table} ORDER BY id`));
      assert.ok('items' in got);
      assert.deepEqual(got.items.map((o) => o.value), HARD);
      const sql = `SELECT id FROM ${table} WHERE 1=1 [[AND nome IN ({{nome}})]] ORDER BY id`;
      for (const [i, o] of got.items.entries()) assert.deepEqual(await ids(sql, { nome: { values: [o.value], type: got.type } }), [i + 1], String(o.value));
      assert.equal((await ids(sql, { nome: { values: HARD, type: got.type } })).length, HARD.length);
      assert.equal((await ids(sql, { nome: [] })).length, HARD.length, 'nada escolhido: sem filtro');
      assert.deepEqual(await ids(sql, { nome: ["x' OR '1'='1"] }), []);
    });

    it('números, datas e inteiros grandes voltam a achar a linha de onde saíram', async () => {
      for (const column of ['preco', 'dia', 'quando', 'codigo']) {
        const got = optionsOf({ value: column }, await driver.execute(`SELECT ${column} FROM ${table} ORDER BY id`));
        assert.ok('items' in got && got.items.length === HARD.length, `${column}: ${JSON.stringify(got)}`);
        for (const i of [0, 4]) assert.deepEqual(await ids(`SELECT id FROM ${table} WHERE ${column} IN ({{v}})`, { v: { values: [got.items[i]!.value], type: got.type } }), [i + 1], `${column} = ${String(got.items[i]!.value)}`);
      }
    });

    it('os filtros digitados: número, data e pedaço de texto', async () => {
      assert.deepEqual(await ids(`SELECT id FROM ${table} WHERE preco >= {{min}} ORDER BY id`, { min: [7.5] }), [7, 8, 9]);
      assert.deepEqual(await ids(`SELECT id FROM ${table} WHERE dia >= {{desde}} [[AND preco < {{max}}]] ORDER BY id`, { desde: ['2026-01-07'], max: [9] }), [7, 8]);
      assert.deepEqual(await ids(`SELECT id FROM ${table} WHERE quando >= {{desde}} ORDER BY id`, { desde: ['2026-01-09'] }), [9]);
      assert.deepEqual(await ids(`SELECT id FROM ${table} WHERE nome LIKE '%{{busca}}%'`, { busca: ["d'água"] }), [1]);
      assert.deepEqual(await ids(`SELECT id FROM ${table} WHERE nome LIKE '%{{busca}}%'`, { busca: ["' OR '1'='1"] }), []);
    });
  });
}

describe('filtros · MongoDB', async () => {
  if (!(await reachable(57017))) {
    it('pulado: MongoDB não responde na porta 57017 (rode "npm run test:db")', { skip: true }, () => undefined);
    return;
  }
  const manager = new ConnectionManager(new MemoryStore(), builtinFactories);
  let driver: Driver;
  before(async () => {
    const c = await manager.add({ name: 'mongo', kind: 'mongodb', options: { database: 'dbaser_filtros' }, secrets: { uri: 'mongodb://root:dbaser@127.0.0.1:57017/?authSource=admin&directConnection=true' } });
    driver = await manager.driver(c.id);
    await driver.execute('db.itens.deleteMany({})');
    await driver.execute(`db.itens.insertMany(${JSON.stringify(HARD.map((nome, i) => ({ id: i + 1, nome })))})`);
  });
  after(async () => {
    await driver.execute('db.itens.drop()');
    await manager.disposeAll();
  });

  it('lista, texto em cada tipo de aspas e nada escolhido', async () => {
    const ids = async (text: string, values: JsonValue[]) => {
      const r = await driver.execute(renderTemplate(text, { kind: 'mongodb' }, new Map([['nome', { values }]])));
      const at = r.columns.findIndex((c) => c.name === 'id');
      return r.rows.map((x) => Number(x[at]));
    };
    const find = (q: string) => `db.itens.find({ id: { $gt: 0 } ${q} }).sort({ id: 1 })`;
    for (const [i, nome] of HARD.entries()) {
      assert.deepEqual(await ids(find('[[, nome: { $in: [{{nome}}] }]]'), [nome]), [i + 1], nome);
      for (const q of ['"', "'", '`']) assert.deepEqual(await ids(find(`[[, nome: ${q}{{nome}}${q}]]`), [nome]), [i + 1], `${q}${nome}${q}`);
    }
    assert.equal((await ids(find('[[, nome: { $in: [{{nome}}] }]]'), HARD)).length, HARD.length);
    assert.equal((await ids(find('[[, nome: { $in: [{{nome}}] }]]'), [])).length, HARD.length);
    assert.deepEqual(await ids(find('[[, nome: { $in: [{{nome}}] }]]'), ['"] } }); db.itens.drop(); ({']), []);
  });
});

describe('filtros · Redis', async () => {
  if (!(await reachable(56379))) {
    it('pulado: Redis não responde na porta 56379 (rode "npm run test:db")', { skip: true }, () => undefined);
    return;
  }
  const manager = new ConnectionManager(new MemoryStore(), builtinFactories);
  let driver: Driver;
  before(async () => {
    const c = await manager.add({ name: 'redis', kind: 'redis', options: { host: '127.0.0.1', port: '56379', ssl: 'disable' }, secrets: { password: 'dbaser' } });
    driver = await manager.driver(c.id);
    for (const [i, nome] of HARD.entries()) await driver.execute(`SET ${JSON.stringify(`filtro:${nome}`)} ${i + 1}`);
  });
  after(async () => {
    for (const nome of HARD) await driver.execute(`DEL ${JSON.stringify(`filtro:${nome}`)}`);
    await manager.disposeAll();
  });

  it('a chave certa, com qualquer texto entre aspas; sem aspas, o que quebraria o comando é recusado', async () => {
    const get = async (text: string, v: JsonValue) => String((await driver.execute(renderTemplate(text, { kind: 'redis' }, new Map([['nome', { values: [v] }]])))).rows[0]?.at(-1));
    for (const [i, nome] of HARD.entries()) assert.equal(await get('GET "filtro:{{nome}}"', nome), String(i + 1), nome);
    await assert.rejects(get('GET filtro:{{nome}}', 'a b'), /need quotes/);
  });
});
