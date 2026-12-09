// Planilhas do Excel: lista os nomes direto do ZIP e o driver de arquivos monta uma tabela por planilha.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync, crc32 } from 'node:zlib';
import { after, describe, it } from 'node:test';
import { ConnectionManager } from '../src/core/connections';
import { listSheets } from '../src/core/xlsx';
import { builtinFactories } from '../src/drivers';
import { MemoryStore } from './helpers';

/** ZIP mínimo (uma entrada sem compressão, as demais comprimidas) — o suficiente para montar um .xlsx de teste. */
function zip(entries: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  let i = 0;
  for (const [name, text] of Object.entries(entries)) {
    const raw = Buffer.from(text, 'utf8');
    const stored = i++ === 0; // a primeira fica sem compressão: cobre os dois métodos
    const data = stored ? raw : deflateRawSync(raw);
    const nameBuf = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(stored ? 0 : 8, 10);
    central.writeUInt32LE(crc32(raw), 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const sheetXml = (rows: (string | number)[][], strings: string[]) =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="${NS}"><sheetData>${rows
    .map(
      (row, r) =>
        `<row r="${r + 1}">${row
          .map((v, c) => {
            const ref = `${String.fromCharCode(65 + c)}${r + 1}`;
            if (typeof v === 'number') return `<c r="${ref}"><v>${v}</v></c>`;
            let k = strings.indexOf(v);
            if (k < 0) k = strings.push(v) - 1;
            return `<c r="${ref}" t="s"><v>${k}</v></c>`;
          })
          .join('')}</row>`,
    )
    .join('')}</sheetData></worksheet>`;

function workbook(sheets: { name: string; state?: string; rows: (string | number)[][] }[]): Buffer {
  const strings: string[] = [];
  const parts: Record<string, string> = {
    '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${sheets
      .map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)
      .join('')}<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>`,
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="${NS}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets
      .map((s, i) => `<sheet name="${s.name.replace(/&/g, '&amp;')}"${s.state ? ` state="${s.state}"` : ''} sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
      .join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets
      .map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`)
      .join('')}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
  };
  sheets.forEach((s, i) => {
    parts[`xl/worksheets/sheet${i + 1}.xml`] = sheetXml(s.rows, strings);
  });
  parts['xl/sharedStrings.xml'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="${NS}" count="${strings.length}" uniqueCount="${strings.length}">${strings
    .map((t) => `<si><t>${t.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</t></si>`)
    .join('')}</sst>`;
  // workbook.xml primeiro: cai na entrada "sem compressão" (a primeira do arquivo)
  const ordered: Record<string, string> = { 'xl/workbook.xml': parts['xl/workbook.xml']! };
  for (const [k, v] of Object.entries(parts)) ordered[k] = v;
  return zip(ordered);
}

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
