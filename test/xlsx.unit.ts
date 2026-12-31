// Planilhas do Excel: lista os nomes direto do ZIP e o driver de arquivos monta uma tabela por planilha.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { ConnectionManager } from '../src/core/connections';
import { listSheets } from '../src/core/xlsx';
import { builtinFactories } from '../src/drivers';
import { MemoryStore } from './helpers';
import { workbook } from './workbook';

const dir = mkdtempSync(join(tmpdir(), 'dbaser-xlsx-'));
after(() => rmSync(dir, { recursive: true, force: true }));

describe('listSheets', () => {
  it('nomes na ordem do arquivo, com entidades XML resolvidas e sem as planilhas ocultas', () => {
    const file = join(dir, 'lista.xlsx');
    writeFileSync(file, workbook([
      { name: 'Vendas & Cia', rows: [['id'], [1]] },
      { name: 'Clientes', rows: [['nome'], ['Ana']] },
      { name: 'Oculta', state: 'hidden', rows: [['a'], [1]] },
    ]));
    assert.deepEqual(listSheets(file), ['Vendas & Cia', 'Clientes']);
  });
  it('arquivo que não é ZIP dá erro claro', () => {
    const file = join(dir, 'lixo.xlsx');
    writeFileSync(file, 'isto não é um zip');
    assert.throws(() => listSheets(file), /ZIP/);
  });
});

describe('driver de arquivos com Excel', () => {
  it('uma tabela por planilha (nome do arquivo + planilha), com os dados certos', async () => {
    const file = join(dir, 'arq.xlsx');
    writeFileSync(file, workbook([
      { name: 'Vendas & Cia', rows: [['id', 'produto'], [1, 'caneta'], [2, 'lápis']] },
      { name: 'Clientes', rows: [['nome'], ['Ana'], ['Bruno'], ['Carla']] },
      { name: 'Oculta', state: 'hidden', rows: [['a'], [1]] },
    ]));
    const mgr = new ConnectionManager(new MemoryStore(), builtinFactories);
    const c = await mgr.add({ name: 'x', kind: 'files', options: { files: [file] } });
    const d = await mgr.driver(c.id);
    const tables = (await d.children()).map((n) => n.label);
    assert.deepEqual(tables, ['arq_Clientes', 'arq_Vendas_Cia']);
    const r = await d.execute('SELECT * FROM arq_Vendas_Cia ORDER BY id');
    assert.deepEqual(r.columns.map((x) => x.name), ['id', 'produto']);
    assert.deepEqual(r.rows.map((x) => x[1]), ['caneta', 'lápis']);
    assert.equal(Number((await d.execute('SELECT count(*) AS n FROM arq_Clientes')).rows[0]![0]), 3);
    await mgr.disposeAll();
  });

  it('com uma planilha só, a tabela leva o nome do arquivo (como antes)', async () => {
    const file = join(dir, 'unica.xlsx');
    writeFileSync(file, workbook([{ name: 'Plan1', rows: [['x'], [7]] }]));
    const mgr = new ConnectionManager(new MemoryStore(), builtinFactories);
    const c = await mgr.add({ name: 'x', kind: 'files', options: { files: [file] } });
    const d = await mgr.driver(c.id);
    assert.deepEqual((await d.children()).map((n) => n.label), ['unica']);
    assert.equal(Number((await d.execute('SELECT x FROM unica')).rows[0]![0]), 7);
    await mgr.disposeAll();
  });
});
