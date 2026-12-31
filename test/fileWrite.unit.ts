// Célula de gravação num arquivo (core/fileWrite.ts + `file:` em core/tableWrite.ts) com o DuckDB de verdade: cada formato, os modos
// (overwrite, create, append — no CSV acrescentando no fim, nos outros lendo, juntando pelo nome e regravando), opções do CSV e do Excel,
// e que uma falha não deixa arquivo pela metade nem arquivo temporário para trás.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { writeExport } from '../src/core/exportFile';
import { fileFormatOf, fileQuery, writeFileFromDuck } from '../src/core/fileWrite';
import { parseWriteCell } from '../src/core/tableWrite';
import type { ConnectionConfig, Driver } from '../src/core/types';
import { duckdbFactory, filesFactory } from '../src/drivers/duckdb';

describe('célula de gravação com file:', () => {
  it('lê file (com ou sem aspas), o formato pelo final do nome, as opções e o modo padrão (overwrite)', () => {
    const text = 'from: resumo\nfile: "saida/resumo final.csv"  # comentário\ndelimiter: ;\nheader: false\n';
    const spec = parseWriteCell(text);
    assert.deepEqual(spec.errors, []);
    assert.equal(spec.file!.text, 'saida/resumo final.csv');
    assert.equal(text.slice(spec.file!.start, spec.file!.end), 'saida/resumo final.csv');
    assert.deepEqual([spec.file!.format, spec.mode, spec.delimiter, spec.header], ['csv', 'overwrite', ';', false]);
    assert.equal(parseWriteCell('from: a\nfile: x.tsv\ndelimiter: tab').delimiter, '\t');
    assert.deepEqual([parseWriteCell('from: a\nfile: x.xlsx\nsheet: Resumo').sheet, parseWriteCell('from: a\ntable: t').mode], ['Resumo', 'append']);
    assert.deepEqual(['x.json', 'x.ndjson', 'x.pq'].map(fileFormatOf), ['json', 'jsonl', 'parquet']);
  });
  it('erros: table e file juntos, nenhum dos dois, extensão desconhecida, opção que não é do formato', () => {
    assert.match(parseWriteCell('from: a\ntable: t\nfile: x.csv').errors.join(' | '), /not both/);
    assert.match(parseWriteCell('from: a').errors.join(' | '), /Missing "table: <name>" or "file: <path>"/);
    assert.match(parseWriteCell('from: a\nfile: x.doc').errors.join(' | '), /must be a \.csv/);
    assert.match(parseWriteCell('from: a\nfile: x.parquet\ndelimiter: ;').errors.join(' | '), /only apply to CSV/);
    assert.match(parseWriteCell('from: a\nfile: x.csv\nsheet: s').errors.join(' | '), /only applies to Excel/);
    assert.match(parseWriteCell('from: a\ntable: t\nheader: true').errors.join(' | '), /only apply to "file:"/);
    assert.match(parseWriteCell('from: a\nfile: x.csv\ndelimiter: ;;').errors.join(' | '), /one character/);
  });
});

describe('gravar um nó num arquivo (DuckDB do notebook)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dbaser-file-'));
  const config: ConnectionConfig = { id: 'local', name: 'Local', kind: 'duckdb', options: { path: ':memory:' } };
  const driver: Driver = duckdbFactory.create(config, {});
  await driver.connect();
  await driver.execute("CREATE TABLE resumo AS SELECT * FROM (VALUES (1, 'Ana', 10.50::DECIMAL(10,2), DATE '2024-01-02'), (2, 'Bia', 3.25, DATE '2024-02-03')) v(id, nome, total, dia)");
  await driver.execute("CREATE TABLE mais AS SELECT 3 AS id, 'Cid' AS nome, 7.00::DECIMAL(10,2) AS total");
  await driver.execute("CREATE TABLE novo AS SELECT 4 AS id, 'Dé' AS nome, 'x' AS extra");
  after(async () => {
    await driver.disconnect();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const read = async (path: string, opts = {}) => {
    let rows: unknown[][] = [];
    let columns: string[] = [];
    for (const st of fileQuery(path, opts).split(';\n')) {
      const r = await driver.execute(st);
      rows = r.rows;
      columns = r.columns.map((c) => c.name);
    }
    return { columns, rows };
  };
  const leftovers = () => readdirSync(dir, { recursive: true }).map(String).filter((f) => f.includes('.dbaser-'));

  it('cada formato grava e lê de volta (pastas criadas; tipos onde o formato tem tipo)', async () => {
    for (const ext of ['csv', 'tsv', 'parquet', 'xlsx', 'json', 'jsonl']) {
      const path = join(dir, 'saida', `resumo.${ext}`);
      const out = await writeFileFromDuck(driver, { source: 'resumo', path, mode: 'overwrite' });
      assert.deepEqual([out.rows, out.action], [2, 'created'], ext);
      const back = await read(path);
      assert.deepEqual(back.columns, ['id', 'nome', 'total', 'dia'], ext);
      assert.deepEqual(back.rows.map((r) => [Number(r[0]), r[1], Number(r[2])]), [[1, 'Ana', 10.5], [2, 'Bia', 3.25]], ext);
    }
    const parquet = await driver.execute(`SELECT typeof(total), typeof(dia) FROM read_parquet('${join(dir, 'saida', 'resumo.parquet').replace(/\\/g, '/')}') LIMIT 1`);
    assert.deepEqual(parquet.rows[0], ['DECIMAL(10,2)', 'DATE']);
    assert.match(readFileSync(join(dir, 'saida', 'resumo.json'), 'utf8').trim(), /^\[/, '.json é uma lista');
    assert.equal(readFileSync(join(dir, 'saida', 'resumo.jsonl'), 'utf8').trim().split('\n').length, 2, '.jsonl é um objeto por linha');
    assert.match(readFileSync(join(dir, 'saida', 'resumo.tsv'), 'utf8'), /^id\tnome/);
    assert.deepEqual(leftovers(), []);
  });

  it('overwrite substitui; create recusa um arquivo que já existe', async () => {
    const path = join(dir, 'ow.parquet');
    await writeFileFromDuck(driver, { source: 'resumo', path, mode: 'overwrite' });
    const out = await writeFileFromDuck(driver, { source: 'mais', path, mode: 'overwrite' });
    assert.equal(out.action, 'overwritten');
    assert.equal((await read(path)).rows.length, 1);
    await assert.rejects(writeFileFromDuck(driver, { source: 'resumo', path, mode: 'create' }), /already exists/);
    assert.equal((await read(path)).rows.length, 1, 'create recusado não mexe no arquivo');
  });

  it('CSV com separador e sem cabeçalho; append acrescenta no fim, na ordem das colunas do arquivo, sem reescrever o que havia', async () => {
    const path = join(dir, 'ap.csv');
    await writeFileFromDuck(driver, { source: 'resumo', path, mode: 'overwrite', delimiter: ';' });
    const before = readFileSync(path, 'utf8');
    assert.match(before, /^id;nome;total;dia\r?\n1;Ana;10\.50;2024-01-02/);
    const out = await writeFileFromDuck(driver, { source: 'mais', path, mode: 'append', delimiter: ';' });
    assert.deepEqual([out.rows, out.action], [1, 'appended']);
    const after = readFileSync(path, 'utf8');
    assert.ok(after.startsWith(before), 'o que havia fica como estava');
    assert.match(after.slice(before.length), /^3;Cid;7\.00;\r?\n?$/, 'coluna que o nó não tem fica vazia');
    await assert.rejects(writeFileFromDuck(driver, { source: 'novo', path, mode: 'append', delimiter: ';' }), /has no column extra/);
    assert.equal(readFileSync(path, 'utf8'), after, 'falha não mexe no arquivo');
    const noHeader = join(dir, 'nh.csv');
    await writeFileFromDuck(driver, { source: 'mais', path: noHeader, mode: 'overwrite', header: false });
    assert.match(readFileSync(noHeader, 'utf8'), /^3,Cid,7\.00\r?\n$/);
    assert.deepEqual(leftovers(), []);
  });

  it('append em Parquet, Excel e JSON: lê, junta pelo nome das colunas (coluna nova entra) e regrava', async () => {
    for (const ext of ['parquet', 'xlsx', 'json']) {
      const path = join(dir, `junta.${ext}`);
      await writeFileFromDuck(driver, { source: 'resumo', path, mode: 'overwrite', ...(ext === 'xlsx' ? { sheet: 'Dados' } : {}) });
      const out = await writeFileFromDuck(driver, { source: 'novo', path, mode: 'append', ...(ext === 'xlsx' ? { sheet: 'Dados' } : {}) });
      assert.deepEqual([out.rows, out.action], [1, 'appended'], ext);
      const back = await read(path, ext === 'xlsx' ? { sheet: 'Dados' } : {});
      assert.deepEqual(back.columns, ['id', 'nome', 'total', 'dia', 'extra'], ext);
      assert.deepEqual(back.rows.map((r) => [Number(r[0]), r[1], r[4]]), [[1, 'Ana', null], [2, 'Bia', null], [4, 'Dé', 'x']], ext);
    }
    assert.deepEqual(leftovers(), []);
  });

  it('erros claros: tipo desconhecido, destino que é pasta; sem temporário para trás', async () => {
    await assert.rejects(writeFileFromDuck(driver, { source: 'resumo', path: join(dir, 'x.doc'), mode: 'overwrite' }), /Unknown file type/);
    const folder = join(dir, 'pasta.csv');
    writeFileSync(join(dir, 'ignore.txt'), '');
    rmSync(join(dir, 'ignore.txt'));
    await import('node:fs/promises').then((fs) => fs.mkdir(folder));
    await assert.rejects(writeFileFromDuck(driver, { source: 'resumo', path: folder, mode: 'overwrite' }), /is a folder/);
    await assert.rejects(writeFileFromDuck(driver, { source: 'nao_existe', path: join(dir, 'y.csv'), mode: 'overwrite' }));
    assert.equal(existsSync(join(dir, 'y.csv')), false);
    assert.deepEqual(leftovers(), []);
  });
});

describe('conexão de arquivos com arquivo vazio, ilegível ou que ainda não existe', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dbaser-files-'));
  after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const good = join(dir, 'bom.csv');
  const empty = join(dir, 'clientes.parquet');
  const broken = join(dir, 'quebrado.parquet');
  const future = join(dir, 'futuro.json');
  writeFileSync(good, 'id,nome\n1,Ana\n');
  writeFileSync(empty, '');
  writeFileSync(broken, 'isto não é parquet');
  const open = async (files: string[]) => {
    const d = filesFactory.create({ id: 'f', name: 'f', kind: 'files', options: { files } }, {});
    await d.connect();
    return d;
  };

  it('vazio (0 bytes) e inexistente = "ainda não existe"; ilegível aparece com o motivo; o arquivo bom continua consultável', async () => {
    const d = await open([good, empty, broken, future]);
    try {
      const kids = (await d.children()).map((n) => `${n.label}|${n.description ?? ''}`);
      assert.deepEqual(kids, ['bom|', 'clientes.parquet|not created yet', 'futuro.json|not created yet', 'quebrado.parquet|could not be read']);
      const tip = (await d.children()).find((n) => n.label === 'quebrado.parquet')!.tooltip!;
      assert.match(tip, /quebrado\.parquet/);
      assert.deepEqual((await d.execute('SELECT nome FROM bom')).rows, [['Ana']]);
    } finally {
      await d.disconnect();
    }
  });
  it('CSV exportado com a marca de UTF-8 (o padrão, para o Excel): relido sem ela no nome da primeira coluna, e o append do notebook continua valendo', async () => {
    const path = join(dir, 'exportado.csv');
    await writeExport({ columns: ['país', 'cidade'].map((name) => ({ name, type: 'text' })), rows: [['Brasil', 'Acrelândia']] }, 'csv', path, { bom: true });
    assert.deepEqual([...readFileSync(path).subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    const local = duckdbFactory.create({ id: 'l', name: 'l', kind: 'duckdb', options: { path: ':memory:' } }, {});
    await local.connect();
    try {
      await local.execute("CREATE TABLE mais AS SELECT 'Água' AS cidade, 'Japão' AS \"país\" UNION ALL SELECT 'duas' || chr(10) || 'linhas \"x\"', 'Peru'");
      await writeFileFromDuck(local, { source: 'mais', path, mode: 'append' });
    } finally {
      await local.disconnect();
    }
    const d = await open([path]);
    try {
      const all = await d.execute('SELECT * FROM exportado');
      assert.deepEqual(all.columns.map((c) => c.name), ['país', 'cidade']);
      assert.deepEqual((await d.execute('SELECT "país", cidade FROM exportado')).rows, [['Brasil', 'Acrelândia'], ['Japão', 'Água'], ['Peru', 'duas\nlinhas "x"']]);
      // o append segue o fim de linha do arquivo (CRLF); a quebra de dentro do valor não muda
      assert.equal(readFileSync(path, 'utf8'), '\ufeffpaís,cidade\r\nBrasil,Acrelândia\r\nJapão,Água\r\nPeru,"duas\nlinhas ""x"""\r\n');
    } finally {
      await d.disconnect();
    }
  });
  it('só um arquivo e ele é ilegível: a conexão falha com o motivo (o "Testar" do formulário avisa)', async () => {
    await assert.rejects(open([broken]), /Failed to open quebrado\.parquet/);
  });
  it('gravar num arquivo vazio (mesmo com append) é criá-lo', async () => {
    const config: ConnectionConfig = { id: 'l', name: 'l', kind: 'duckdb', options: { path: ':memory:' } };
    const local = duckdbFactory.create(config, {});
    await local.connect();
    try {
      await local.execute("CREATE TABLE n AS SELECT 1 AS id, 'Ana' AS nome");
      const out = await writeFileFromDuck(local, { source: 'n', path: empty, mode: 'append' });
      assert.equal(out.action, 'created');
      const d = await open([empty]);
      try {
        assert.deepEqual((await d.execute('SELECT nome FROM clientes')).rows, [['Ana']]);
      } finally {
        await d.disconnect();
      }
    } finally {
      await local.disconnect();
    }
  });
});
