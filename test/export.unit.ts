// Exportação: CSV/JSON (texto) e Parquet/Excel (DuckDB), com volta pelo próprio DuckDB para conferir tipos e valores.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { applyView, duckType, toCsv, toJson, uniqueNames, writeExport, type ExportData } from '../src/core/exportFile';

const data: ExportData = {
  columns: [
    { name: 'id', type: 'bigint' },
    { name: 'nome', type: 'text' },
    { name: 'saldo', type: 'numeric(10,2)' },
    { name: 'ativo', type: 'boolean' },
    { name: 'nasc', type: 'date' },
    { name: 'criado', type: 'timestamp' },
    { name: 'dados', type: 'jsonb' },
  ],
  rows: [
    ['9007199254740993', 'Ana, "a Grande"', '10.50', true, '1990-05-17', '2024-02-29 12:00:00', { a: [1, 2] }],
    [2, 'linha\ncom quebra', null, false, null, null, null],
    [3, '  espaços  ', '-0.05', null, '2000-01-01', '2000-01-01 00:00:01.5', null],
  ],
};

const dir = mkdtempSync(join(tmpdir(), 'dbaser-export-'));
after(() => rmSync(dir, { recursive: true, force: true }));

describe('CSV', () => {
  it('RFC 4180: aspas dobradas, campo com vírgula/quebra entre aspas, NULL vazio, JSON como texto', () => {
    const csv = toCsv(data);
    const lines = csv.split('\r\n');
    assert.equal(lines[0], 'id,nome,saldo,ativo,nasc,criado,dados');
    assert.equal(lines[1], '9007199254740993,"Ana, ""a Grande""",10.50,true,1990-05-17,2024-02-29 12:00:00,"{""a"":[1,2]}"');
    assert.ok(csv.includes('2,"linha\ncom quebra",,false,,,\r\n'));
    assert.ok(csv.includes('3,  espaços  ,-0.05,,2000-01-01,2000-01-01 00:00:01.5,\r\n'));
    assert.ok(csv.endsWith('\r\n'));
  });
  it('separador e BOM configuráveis', () => {
    const semi = toCsv({ columns: [{ name: 'a', type: 'text' }, { name: 'b', type: 'text' }], rows: [['x;y', 'p,q']] }, { delimiter: ';', bom: true });
    assert.equal(semi, '﻿a;b\r\n"x;y";p,q\r\n');
    const tab = toCsv({ columns: [{ name: 'a', type: 'text' }], rows: [['x\ty'], ['z']] }, { delimiter: '\t' });
    assert.equal(tab, 'a\r\n"x\ty"\r\nz\r\n');
  });
  it('colunas repetidas ganham sufixo', () => {
    assert.deepEqual(uniqueNames([{ name: 'id', type: '' }, { name: 'ID', type: '' }, { name: 'id', type: '' }, { name: '', type: '' }]), ['id', 'ID_2', 'id_3', 'column']);
  });
});

describe('JSON', () => {
  it('lista de objetos; 64 bits continuam texto; JSON aninhado fica aninhado', () => {
    const out = JSON.parse(toJson(data));
    assert.equal(out.length, 3);
    assert.equal(out[0].id, '9007199254740993');
    assert.deepEqual(out[0].dados, { a: [1, 2] });
    assert.equal(out[1].saldo, null);
    assert.equal(out[1].nome, 'linha\ncom quebra');
  });
});

describe('duckType', () => {
  const cases: [string, string | null][] = [
    ['bigint', 'BIGINT'], ['integer', 'BIGINT'], ['bigint unsigned', 'UBIGINT'], ['numeric(10,2)', 'DECIMAL(10,2)'], ['decimal(50,5)', 'DECIMAL(38,5)'],
    ['numeric', 'DOUBLE'], ['double precision', 'DOUBLE'], ['money', 'DECIMAL(19,4)'], ['boolean', 'BOOLEAN'], ['date', 'DATE'],
    ['timestamp', 'TIMESTAMP'], ['timestamp without time zone', 'TIMESTAMP'], ['timestamptz', 'TIMESTAMPTZ'], ['datetime2', 'TIMESTAMP'],
    ['datetimeoffset', 'TIMESTAMPTZ'], ['text', null], ['jsonb', null], ['uuid', null], ['varchar(20)', null],
  ];
  for (const [t, d] of cases) it(`${t} → ${d}`, () => assert.equal(duckType(t), d));
});

describe('Parquet e Excel (DuckDB)', () => {
  const duck = () => require('@duckdb/node-api') as typeof import('@duckdb/node-api');
  const readBack = async (sql: string, setup?: string) => {
    const inst = await duck().DuckDBInstance.create(':memory:');
    const c = await inst.connect();
    try {
      if (setup) await c.run(setup);
      const types = (await c.runAndReadAll(`DESCRIBE ${sql}`)).getRowsJson().map((r) => [String(r[0]), String(r[1])]);
      const rows = (await c.runAndReadAll(sql)).getRowsJson();
      return { types: Object.fromEntries(types), rows };
    } finally {
      c.closeSync();
      inst.closeSync();
    }
  };

  it('Parquet mantém os tipos (inteiro de 64 bits, decimal, booleano, data, timestamp) e os valores', async () => {
    const path = join(dir, 'x.parquet');
    await writeExport(data, 'parquet', path);
    const { types, rows } = await readBack(`SELECT * FROM read_parquet('${path.replace(/\\/g, '/')}')`);
    assert.equal(types.id, 'BIGINT');
    assert.equal(types.saldo, 'DECIMAL(10,2)');
    assert.equal(types.ativo, 'BOOLEAN');
    assert.equal(types.nasc, 'DATE');
    assert.equal(types.criado, 'TIMESTAMP');
    assert.equal(types.nome, 'VARCHAR');
    assert.equal(String(rows[0]![0]), '9007199254740993', 'sem perder o último dígito');
    assert.equal(rows[0]![1], 'Ana, "a Grande"');
    assert.equal(String(rows[0]![2]), '10.50');
    assert.equal(rows[0]![3], true);
    assert.equal(rows[1]![2], null);
    assert.equal(rows[2]![1], '  espaços  ');
    assert.equal(rows[0]![6], '{"a":[1,2]}');
  });

  it('coluna que não cabe no tipo declarado (lixo numa coluna "inteira") cai para texto em vez de virar NULL', async () => {
    const path = join(dir, 'lixo.parquet');
    await writeExport({ columns: [{ name: 'n', type: 'integer' }], rows: [['1'], ['dois'], [null]] }, 'parquet', path);
    const { types, rows } = await readBack(`SELECT * FROM read_parquet('${path.replace(/\\/g, '/')}')`);
    assert.equal(types.n, 'VARCHAR');
    assert.deepEqual(rows.map((r) => r[0]), ['1', 'dois', null]);
  });

  it('Parquet vazio (zero linhas) e nome de coluna com aspas', async () => {
    const path = join(dir, 'vazio.parquet');
    await writeExport({ columns: [{ name: 'a"b', type: 'text' }, { name: 'a"b', type: 'text' }], rows: [] }, 'parquet', path);
    const { types, rows } = await readBack(`SELECT * FROM read_parquet('${path.replace(/\\/g, '/')}')`);
    assert.deepEqual(Object.keys(types), ['a"b', 'a"b_2']);
    assert.equal(rows.length, 0);
  });

  it('Excel: abre de volta com números como números e datas como datas', async () => {
    const path = join(dir, 'x.xlsx');
    await writeExport(data, 'xlsx', path);
    const { rows } = await readBack(`SELECT * FROM read_xlsx('${path.replace(/\\/g, '/')}')`, 'INSTALL excel; LOAD excel');
    assert.equal(rows.length, 3);
    assert.equal(rows[0]![1], 'Ana, "a Grande"');
    assert.equal(Number(rows[0]![2]), 10.5);
    assert.equal(rows[1]![2], null);
    assert.match(String(rows[0]![4]), /^1990-05-17/);
  });

  it('CSV e JSON em arquivo (UTF-8)', async () => {
    await writeExport(data, 'csv', join(dir, 'x.csv'), { bom: true });
    assert.ok(readFileSync(join(dir, 'x.csv'), 'utf8').startsWith('﻿id,nome'));
    await writeExport(data, 'json', join(dir, 'x.json'));
    assert.equal(JSON.parse(readFileSync(join(dir, 'x.json'), 'utf8'))[2].nome, '  espaços  ');
  });
});

describe('exportar do jeito que está na tela (applyView)', () => {
  const small: ExportData = {
    columns: [{ name: 'a', type: 'int' }, { name: 'b', type: 'text' }, { name: 'c', type: 'text' }],
    rows: [[1, 'x', 'p'], [2, 'y', 'q'], [3, 'z', 'r']],
  };

  it('ordem das colunas e das linhas da tela', () => {
    const out = applyView(small, { order: [2, 0, 1], perm: [2, 0, 1] });
    assert.deepEqual(out.columns.map((c) => c.name), ['c', 'a', 'b']);
    assert.deepEqual(out.rows, [['r', 3, 'z'], ['p', 1, 'x'], ['q', 2, 'y']]);
  });

  it('só colunas, só linhas, ou nada: o resto fica como veio, e a entrada não é alterada', () => {
    assert.deepEqual(applyView(small, { order: [1, 0, 2] }).rows[0], ['x', 1, 'p']);
    assert.deepEqual(applyView(small, { perm: [2, 1, 0] }).rows.map((r) => r[0]), [3, 2, 1]);
    assert.deepEqual(applyView(small, { order: [0, 1, 2], perm: null }), small);
    assert.deepEqual(applyView(small, undefined), small);
    assert.deepEqual(small.rows[0], [1, 'x', 'p']);
  });

  it('com filtros nas colunas só saem as linhas da tela, se o total de linhas for o deste resultado', () => {
    assert.deepEqual(applyView(small, { perm: [2, 0], of: 3 }).rows.map((r) => r[0]), [3, 1]);
    assert.deepEqual(applyView(small, { order: [1, 0, 2], perm: [1], of: 3 }).rows.length, 1);
    assert.deepEqual(applyView(small, { perm: [], of: 3 }).rows, [], 'nenhuma passou');
    for (const view of [{ perm: [2, 0] }, { perm: [2, 0], of: 2 }, { perm: [2, 2], of: 3 }, { perm: [0, 3], of: 3 }, { perm: [0, 1, 2, 0], of: 3 }]) {
      assert.deepEqual(applyView(small, view).rows, small.rows, JSON.stringify(view) + ': visão de outro resultado, ou inválida, não come linhas');
    }
  });

  it('o que a webview manda é validado: qualquer coisa que não seja uma permutação exata é ignorada', () => {
    for (const bad of [{ order: [0, 1] }, { order: [0, 0, 1] }, { order: [0, 1, 5] }, { order: [0.5, 1, 2] }, { order: 'x' }, { perm: [0, 1] }, { perm: [0, 1, 1] }, { perm: [-1, 0, 1] }, 42, 'texto', []]) {
      assert.deepEqual(applyView(small, bad), small, JSON.stringify(bad));
    }
  });

  it('resultado vazio e coluna única', () => {
    assert.deepEqual(applyView({ columns: small.columns, rows: [] }, { order: [1, 0, 2], perm: [] }).rows, []);
    assert.deepEqual(applyView({ columns: [{ name: 'a', type: 'int' }], rows: [[1], [2]] }, { order: [0], perm: [1, 0] }).rows, [[2], [1]]);
  });
});
