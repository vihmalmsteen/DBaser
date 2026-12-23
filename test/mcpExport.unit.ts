// export_query do servidor MCP: para onde gravar (dentro/fora do workspace, extensões aceitas), cada formato (Excel e Parquet relidos
// pelo DuckDB, conferindo tipos e zeros à esquerda) e a ferramenta de ponta a ponta contra um SQLite (precisa de out/sqliteWorker.js).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { DuckDBInstance } from '@duckdb/node-api';
import { ConnectionManager } from '../src/core/connections';
import { resolveExportTarget, writeResultFile } from '../src/core/mcpExport';
import { callMcpTool, type McpHost } from '../src/core/mcpTools';
import type { ConnectionConfig, Driver } from '../src/core/types';
import { builtinFactories } from '../src/drivers';
import { MemoryStore } from './helpers';

const dir = mkdtempSync(join(tmpdir(), 'dbaser-export-'));
const workspace = join(dir, 'ws');
const outside = join(dir, 'fora');
mkdirSync(workspace);
mkdirSync(outside);
after(() => rmSync(dir, { recursive: true, force: true }));

describe('resolveExportTarget', () => {
  it('relativo parte da primeira pasta do workspace; dentro dela não pergunta', () => {
    const t = resolveExportTarget('saida/vendas.csv', [workspace]);
    assert.equal(t.path, join(workspace, 'saida', 'vendas.csv'));
    assert.deepEqual([t.format, t.inside, t.exists], ['csv', true, false]);
  });
  it('absoluto fora do workspace e "../" que escapa contam como fora', () => {
    assert.equal(resolveExportTarget(join(outside, 'x.parquet'), [workspace]).inside, false);
    assert.equal(resolveExportTarget('../fora/x.xlsx', [workspace]).inside, false);
    assert.equal(resolveExportTarget('a/../b.json', [workspace]).inside, true);
  });
  it('formato pela extensão; só extensões de dados', () => {
    assert.equal(resolveExportTarget('x.TSV', [workspace]).format, 'tsv');
    assert.equal(resolveExportTarget('x.ndjson', [workspace]).format, 'jsonl');
    for (const bad of ['package.json.bak', 'src/extension.ts', '.env', 'notas', 'x.sql']) assert.throws(() => resolveExportTarget(bad, [workspace]), /Unsupported file type/, bad);
  });
  it('sem pasta aberta, caminho relativo não tem base; uma pasta com nome de arquivo é recusada', () => {
    assert.throws(() => resolveExportTarget('x.csv', []), /absolute path/);
    mkdirSync(join(workspace, 'pasta.csv'));
    assert.throws(() => resolveExportTarget('pasta.csv', [workspace]), /not a file/);
  });
  it('diz se o arquivo já existe', () => {
    writeFileSync(join(workspace, 'existe.csv'), 'a\n');
    assert.equal(resolveExportTarget('existe.csv', [workspace]).exists, true);
  });
});

describe('writeResultFile', () => {
  const data = {
    columns: [
      { name: 'cep', type: 'varchar(9)' },
      { name: 'nome', type: 'text' },
      { name: 'qtd', type: 'integer' },
      { name: 'preco', type: 'numeric(10,2)' },
    ],
    rows: [
      ['01234-567', 'Ana, a "Grande"', 3, '10.50'],
      ['00012-000', null, 7, '2.00'],
    ],
  };
  const read = async (sql: string) => {
    const inst = await DuckDBInstance.create(':memory:');
    const conn = await inst.connect();
    try {
      return (await conn.runAndReadAll(sql)).getRowsJson();
    } finally {
      conn.closeSync();
      inst.closeSync();
    }
  };
  const path = (name: string) => join(workspace, 'fmt', name);

  it('CSV (RFC 4180, separador escolhido) e TSV; texto continua texto', async () => {
    const bytes = await writeResultFile(data, 'csv', path('a.csv'), { delimiter: ';' });
    const csv = readFileSync(path('a.csv'), 'utf8');
    assert.equal(csv, 'cep;nome;qtd;preco\r\n01234-567;"Ana, a ""Grande""";3;10.50\r\n00012-000;;7;2.00\r\n');
    assert.equal(bytes, Buffer.byteLength(csv));
    await writeResultFile(data, 'tsv', path('a.tsv'));
    assert.match(readFileSync(path('a.tsv'), 'utf8'), /^cep\tnome\tqtd\tpreco\r\n01234-567\t/);
  });
  it('JSON (lista) e JSONL (um objeto por linha)', async () => {
    await writeResultFile(data, 'json', path('a.json'));
    assert.deepEqual((JSON.parse(readFileSync(path('a.json'), 'utf8')) as unknown[])[1], { cep: '00012-000', nome: null, qtd: 7, preco: '2.00' });
    await writeResultFile(data, 'jsonl', path('a.jsonl'));
    const lines = readFileSync(path('a.jsonl'), 'utf8').trimEnd().split('\n');
    assert.equal(lines.length, 2);
    assert.equal((JSON.parse(lines[0]!) as { cep: string }).cep, '01234-567');
  });
  it('Parquet com os tipos: número é número, CEP com zero à esquerda continua texto', async () => {
    await writeResultFile(data, 'parquet', path('a.parquet'));
    const rows = await read(`SELECT cep, qtd, preco, typeof(qtd) AS t FROM '${path('a.parquet').replace(/\\/g, '/')}' ORDER BY qtd`);
    assert.deepEqual(rows[1]!.slice(0, 1), ['00012-000']);
    assert.match(String(rows[0]![3]), /INT/); // número continua número (o DuckDB grava integer como BIGINT)
  });
  it('Excel (precisa baixar a extensão do DuckDB na 1ª vez; sem internet, pula)', async (t) => {
    try {
      await writeResultFile(data, 'xlsx', path('a.xlsx'));
    } catch (e) {
      if (/excel/i.test(String(e))) return t.skip('extensão excel do DuckDB indisponível');
      throw e;
    }
    const rows = await read(`INSTALL excel; LOAD excel; SELECT cep FROM read_xlsx('${path('a.xlsx').replace(/\\/g, '/')}')`);
    assert.deepEqual(rows.map((r) => r[0]), ['01234-567', '00012-000']);
  });
  it('grava num temporário e troca no fim: sobra só o arquivo, e substituir funciona', async () => {
    await writeResultFile(data, 'csv', path('b.csv'));
    await writeResultFile({ ...data, rows: data.rows.slice(0, 1) }, 'csv', path('b.csv'));
    assert.equal(readFileSync(path('b.csv'), 'utf8').trimEnd().split('\r\n').length, 2);
    assert.deepEqual(readdirSync(join(workspace, 'fmt')).filter((f) => f.endsWith('.tmp')), []);
  });
});

describe('export_query', () => {
  const store = new MemoryStore();
  const manager = new ConnectionManager(store, builtinFactories);
  let shop: ConnectionConfig;
  let answer = false;
  let outsideAnswer = false;
  const asked: string[][] = [];
  const outsideAsked: string[] = [];
  const locks = new Map<string, Promise<unknown>>();
  const host: McpHost = {
    shared: () => [shop],
    get: (id) => manager.get(id),
    factoryFor: (kind) => manager.factoryFor(kind),
    connected: () => true,
    session<T>(id: string, fn: (driver: Driver) => Promise<T>) {
      const run = (locks.get(id) ?? Promise.resolve()).catch(() => undefined).then(async () => fn(await manager.driver(id, 'mcp')));
      locks.set(id, run.catch(() => undefined));
      return run;
    },
    async confirm(_c, statements) {
      asked.push(statements);
      return answer;
    },
    maxRows: () => 2,
    export: {
      roots: () => [workspace],
      maxRows: () => 5000,
      async confirmOutside(path) {
        outsideAsked.push(path);
        return outsideAnswer;
      },
    },
  };
  const call = async (args: Record<string, unknown>, tool = 'export_query') => {
    const r = await callMcpTool(host, tool, { connection: 'Loja', ...args });
    return { ...r, out: r.isError ? undefined : (JSON.parse(r.text) as Record<string, any>) };
  };

  before(async () => {
    shop = await manager.add({ name: 'Loja', kind: 'sqlite', options: { path: join(dir, 'loja.db') } });
    const d = await manager.driver(shop.id);
    await d.execute("create table clientes (id integer primary key, cpf text, nome text)");
    await d.execute("with recursive n(i) as (select 1 union all select i + 1 from n where i < 1000) insert into clientes (cpf, nome) select printf('%011d', i), 'cliente ' || i from n");
  });
  after(() => manager.disposeAll());

  it('grava o resultado inteiro no arquivo e devolve só o resumo', async () => {
    asked.length = 0;
    const r = await call({ query: 'select cpf, nome from clientes order by id', path: 'saida/clientes.csv' });
    assert.equal(r.isError, undefined, r.text);
    assert.equal(r.out!.rows, 1000);
    assert.equal(r.out!.truncated, false);
    assert.deepEqual(r.out!.columns.map((c: { name: string }) => c.name), ['cpf', 'nome']);
    assert.deepEqual(r.out!.preview[0], ['00000000001', 'cliente 1']);
    assert.ok(r.text.length < 1000, 'a resposta não traz as linhas'); // o que passa pelo contexto do agente
    const lines = readFileSync(join(workspace, 'saida', 'clientes.csv'), 'utf8').trimEnd().split('\r\n');
    assert.deepEqual([lines.length, lines[1]], [1001, '00000000001,cliente 1']);
    assert.deepEqual(asked, []); // leitura: não pergunta
  });

  it('preview_rows: 0 não devolve nenhum valor das linhas, só as colunas', async () => {
    const r = await call({ query: 'select cpf, nome from clientes order by id', path: 'saida/sem-amostra.csv', preview_rows: 0 });
    assert.equal(r.isError, undefined, r.text);
    assert.equal('preview' in r.out!, false);
    assert.doesNotMatch(r.text, /cliente 1|00000000001/);
    assert.deepEqual([r.out!.rows, r.out!.columns.length], [1000, 2]);
    assert.equal(readFileSync(join(workspace, 'saida', 'sem-amostra.csv'), 'utf8').trimEnd().split('\r\n').length, 1001); // o arquivo sai inteiro
  });

  it('preview_rows: 3 por padrão, o pedido até 10; valor inválido é recusado antes de rodar', async () => {
    const rows = async (preview_rows?: unknown) => (await call({ query: 'select id from clientes', path: 'saida/amostra.csv', overwrite: true, preview_rows })).out!.preview.length;
    assert.deepEqual([await rows(), await rows(5), await rows(99)], [3, 5, 10]);
    for (const bad of ['0', -1, null, false]) {
      const r = await call({ query: 'select cpf from clientes', path: 'saida/invalido.csv', preview_rows: bad });
      assert.ok(r.isError && /preview_rows/.test(r.text), `${JSON.stringify(bad)}: ${r.text}`);
    }
    assert.equal(existsSync(join(workspace, 'saida', 'invalido.csv')), false);
  });

  it('o limite de linhas corta e avisa', async () => {
    const r = await call({ query: 'select id from clientes', path: 'saida/poucos.parquet', max_rows: 10 });
    assert.deepEqual([r.out!.rows, r.out!.truncated], [10, true]);
    assert.match(r.out!.note, /more than 10 rows/);
  });

  it('arquivo existente só é substituído com overwrite: true', async () => {
    const again = await call({ query: 'select 1 as a', path: 'saida/clientes.csv' });
    assert.ok(again.isError && /already exists/.test(again.text), again.text);
    assert.equal(readFileSync(join(workspace, 'saida', 'clientes.csv'), 'utf8').split('\r\n').length, 1002); // intacto
    const replaced = await call({ query: 'select 1 as a', path: 'saida/clientes.csv', overwrite: true });
    assert.equal(replaced.isError, undefined, replaced.text);
    assert.equal(readFileSync(join(workspace, 'saida', 'clientes.csv'), 'utf8'), 'a\r\n1\r\n');
  });

  it('fora do workspace pergunta antes de rodar; recusado, nada é gravado', async () => {
    const target = join(outside, 'clientes.jsonl');
    outsideAnswer = false;
    const refused = await call({ query: 'select * from clientes', path: target });
    assert.ok(refused.isError && /outside the workspace/.test(refused.text), refused.text);
    assert.deepEqual(outsideAsked, [target]);
    assert.equal(existsSync(target), false);
    outsideAnswer = true;
    const approved = await call({ query: 'select * from clientes', path: target });
    assert.equal(approved.isError, undefined, approved.text);
    assert.equal(readFileSync(target, 'utf8').trimEnd().split('\n').length, 1000);
  });

  it('extensão que não é de dados é recusada antes de rodar', async () => {
    const r = await call({ query: 'select 1', path: 'src/x.ts' });
    assert.ok(r.isError && /Unsupported file type/.test(r.text), r.text);
  });

  it('mesma regra do run_query: comando que escreve pergunta; recusado, nada roda nem é gravado', async () => {
    asked.length = 0;
    answer = false;
    const r = await call({ query: "insert into clientes (cpf, nome) values ('x', 'y'); select count(*) as n from clientes", path: 'saida/conta.csv' });
    assert.ok(r.isError && /did not approve/.test(r.text), r.text);
    assert.equal(asked.length, 1);
    assert.equal(existsSync(join(workspace, 'saida', 'conta.csv')), false);
  });

  it('com vários comandos exporta o último que devolve tabela; sem tabela, erro', async () => {
    const r = await call({ query: 'select 1 as a; select 2 as b', path: 'saida/ultimo.json' });
    assert.deepEqual(JSON.parse(readFileSync(join(workspace, 'saida', 'ultimo.json'), 'utf8')), [{ b: 2 }]);
    assert.equal(r.out!.format, 'json');
    answer = true;
    const none = await call({ query: 'create table vazia (a int)', path: 'saida/nada.csv' });
    assert.ok(none.isError && /no table/.test(none.text), none.text);
    answer = false;
  });

  it('run_query cortado sugere o export_query', async () => {
    const r = await callMcpTool(host, 'run_query', { connection: 'Loja', query: 'select id from clientes' });
    assert.match((JSON.parse(r.text) as { hint: string }).hint, /export_query/);
  });
});
