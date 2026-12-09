// "Copiar como" / "Exportar" a seleção: cada formato de texto, com os casos difíceis (NULL, aspas, quebras de linha, tipos).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { mssqlDialect, mysqlDialect, postgresDialect } from '../src/core/dialects';
import type { ExportData } from '../src/core/exportFile';
import { formatRows, isRowFormat, ROW_FORMATS, ROW_FORMAT_EXT, ROW_FORMAT_LABEL, singleTable, writeRowFormat, xmlName, type RowFormat } from '../src/core/rowFormats';

const data: ExportData = {
  columns: [
    { name: 'id', type: 'bigint' },
    { name: 'nome', type: 'text' },
    { name: 'saldo', type: 'numeric(10,2)' },
  ],
  rows: [
    [1, "O'Brien", '10.50'],
    [2, 'linha\ncom quebra\te tab', null],
    ['9007199254740993', 'a|b', '-0.05'],
  ],
};
const one: ExportData = { columns: [{ name: 'id', type: 'int' }], rows: [[3], [1], [3], [2]] };

describe('texto (planilha)', () => {
  it('sem cabeçalhos: tabulação entre colunas, quebra de linha entre linhas; tab e quebra dentro do valor viram espaço; NULL vazio', () => {
    assert.equal(formatRows(data, 'tsv'), "1\tO'Brien\t10.50\n2\tlinha com quebra e tab\t\n9007199254740993\ta|b\t-0.05");
  });
  it('com cabeçalhos', () => {
    assert.equal(formatRows(data, 'tsvHeaders').split('\n')[0], 'id\tnome\tsaldo');
    assert.equal(formatRows(data, 'tsvHeaders').split('\n').length, 4);
  });
  it('lista separada por vírgulas: todos os valores, linha por linha, sem aspas; NULL some', () => {
    assert.equal(formatRows(one, 'commaList'), '3, 1, 3, 2');
    assert.equal(formatRows(data, 'commaList'), "1, O'Brien, 10.50, 2, linha\ncom quebra\te tab, 9007199254740993, a|b, -0.05");
  });
  it('sem linhas: texto vazio, sem quebrar', () => {
    const empty: ExportData = { columns: data.columns, rows: [] };
    assert.equal(formatRows(empty, 'tsv'), '');
    assert.equal(formatRows(empty, 'commaList'), '');
    assert.equal(formatRows(empty, 'tsvHeaders'), 'id\tnome\tsaldo');
  });
});

describe('CSV e JSON', () => {
  it('CSV usa o separador pedido, aspas dobradas, e não deixa linha em branco no fim', () => {
    const csv = formatRows(data, 'csv', { delimiter: ';' });
    assert.equal(csv.split('\r\n')[0], 'id;nome;saldo');
    assert.ok(!csv.endsWith('\n'));
    assert.ok(csv.includes('"linha\ncom quebra\te tab"'));
  });
  it('JSON formatado: lista de objetos, inteiro de 64 bits e decimal continuam texto', () => {
    const out = JSON.parse(formatRows(data, 'json'));
    assert.equal(out.length, 3);
    assert.deepEqual(out[2], { id: '9007199254740993', nome: 'a|b', saldo: '-0.05' });
    assert.equal(out[1].saldo, null);
    assert.ok(formatRows(data, 'json').includes('\n  '), 'indentado');
    assert.ok(!formatRows(data, 'json').endsWith('\n'));
  });
  it('JSON compacto: uma linha só, mesmo conteúdo; colunas repetidas ganham sufixo', () => {
    const c = formatRows(data, 'jsonCompact');
    assert.ok(!c.includes('\n'));
    assert.deepEqual(JSON.parse(c), JSON.parse(formatRows(data, 'json')));
    const dup: ExportData = { columns: [{ name: 'id', type: 'int' }, { name: 'id', type: 'int' }], rows: [[1, 2]] };
    assert.equal(formatRows(dup, 'jsonCompact'), '[{"id":1,"id_2":2}]');
  });
});

describe('Markdown', () => {
  it('tabela GFM alinhada: números à direita, "|" escapado, quebra de linha vira <br>, NULL escrito', () => {
    const md = formatRows(data, 'markdown').split('\n');
    assert.equal(md.length, 5);
    assert.match(md[0]!, /^\| +id \| nome +\| +saldo \|$/);
    assert.match(md[1]!, /^\| -+: \| -+ \| -+: \|$/); // id e saldo à direita
    assert.ok(md[3]!.includes('linha<br>com quebra\te tab'));
    assert.ok(md[3]!.includes('NULL'));
    assert.ok(md[4]!.includes('a\\|b'));
    // todas as linhas com o mesmo número de colunas (7 barras sem contar a escapada)
    for (const l of md) assert.equal((l.replace(/\\\|/g, '').match(/\|/g) ?? []).length, 4);
  });
  it('coluna comprida não estica a tabela sem fim', () => {
    const wide: ExportData = { columns: [{ name: 'a', type: 'text' }], rows: [['x'.repeat(500)]] };
    const md = formatRows(wide, 'markdown').split('\n');
    assert.equal(md[1], `| ${'-'.repeat(60)} |`);
    assert.equal(md[2], `| ${'x'.repeat(500)} |`);
  });
});

describe('HTML', () => {
  const html = formatRows(data, 'html');
  it('escapa <, >, & e aspas; NULL escrito; cabeçalho e corpo', () => {
    const h = formatRows({ columns: [{ name: 'a<b', type: 'text' }], rows: [['<i>"x" & y</i>'], [null]] }, 'html');
    assert.ok(h.includes('<th>a&lt;b</th>'));
    assert.ok(h.includes('<td>&lt;i&gt;&quot;x&quot; &amp; y&lt;/i&gt;</td>'));
    assert.ok(h.includes('<td>NULL</td>'));
    assert.ok(html.startsWith('<table>') && html.endsWith('</table>'));
    assert.ok(html.includes('<thead>') && html.includes('<tbody>'));
  });
  it('estilizado: estilos embutidos (cola em e-mail/documento), números à direita, linhas alternadas', () => {
    const s = formatRows(data, 'htmlStyled');
    assert.ok(s.startsWith('<table style="border-collapse:collapse'));
    assert.match(s, /<th style="[^"]*text-align:right">id<\/th>/);
    assert.match(s, /<th style="[^"]*text-align:left">nome<\/th>/);
    assert.equal((s.match(/background:#f7f8fa/g) ?? []).length, 3, 'a 2ª linha tem fundo (3 colunas)');
  });
});

describe('XML', () => {
  it('um elemento por coluna; NULL vira null="true"; texto escapado; caracteres de controle somem', () => {
    const x = formatRows({ columns: [{ name: 'id', type: 'int' }, { name: 'obs', type: 'text' }], rows: [[1, 'a<b&c\u0001d'], [2, null]] }, 'xml');
    assert.equal(
      x,
      ['<?xml version="1.0" encoding="UTF-8"?>', '<resultset>', '  <row>', '    <id>1</id>', '    <obs>a&lt;b&amp;cd</obs>', '  </row>', '  <row>', '    <id>2</id>', '    <obs null="true"/>', '  </row>', '</resultset>'].join('\n'),
    );
  });
  it('nome de coluna que não é nome de elemento vira um válido e guarda o original', () => {
    assert.equal(xmlName('total geral'), 'total_geral');
    assert.equal(xmlName('1a'), '_1a');
    assert.equal(xmlName('-x'), '_-x');
    assert.equal(xmlName('ação'), 'ação');
    const x = formatRows({ columns: [{ name: 'count(*)', type: 'int' }], rows: [[5]] }, 'xml');
    assert.ok(x.includes('<count___ name="count(*)">5</count___>'));
  });
});

describe('SQL INSERT', () => {
  const opt = (d: typeof postgresDialect, table: string) => ({ dialect: d, table });
  it('um INSERT por linha, números sem aspas pelo tipo da coluna, NULL, apóstrofo dobrado', () => {
    // a quebra de linha DENTRO do texto é válida num literal SQL: só separa um INSERT do outro a quebra que antecede "INSERT"
    const sql = formatRows(data, 'sqlInsert', opt(postgresDialect, '"public"."clientes"')).split(/\n(?=INSERT )/);
    assert.equal(sql.length, 3);
    assert.equal(sql[0], `INSERT INTO "public"."clientes" ("id", "nome", "saldo") VALUES (1, 'O''Brien', 10.50);`);
    assert.equal(sql[1], `INSERT INTO "public"."clientes" ("id", "nome", "saldo") VALUES (2, 'linha\ncom quebra\te tab', NULL);`);
    assert.ok(sql[2]!.includes('VALUES (9007199254740993, '), 'bigint como texto continua número exato');
  });
  it('as aspas e os literais seguem o banco: crase no MySQL, colchetes e N\'...\' no SQL Server', () => {
    const my = formatRows({ columns: [{ name: 'a b', type: 'varchar' }, { name: 'ok', type: 'boolean' }], rows: [['x', true]] }, 'sqlInsert', opt(mysqlDialect, '`t`'));
    assert.equal(my, "INSERT INTO `t` (`a b`, `ok`) VALUES ('x', TRUE);");
    const ms = formatRows({ columns: [{ name: 'a', type: 'nvarchar' }, { name: 'ok', type: 'bit' }], rows: [['x', false]] }, 'sqlInsert', opt(mssqlDialect, '[dbo].[t]'));
    assert.equal(ms, "INSERT INTO [dbo].[t] ([a], [ok]) VALUES (N'x', 0);");
  });
  it('texto que parece número em coluna de texto continua entre aspas; objeto vai como JSON em texto', () => {
    const sql = formatRows({ columns: [{ name: 'cod', type: 'varchar' }, { name: 'j', type: 'jsonb' }], rows: [['007', { a: 1 }]] }, 'sqlInsert', opt(postgresDialect, '"t"'));
    assert.equal(sql, `INSERT INTO "t" ("cod", "j") VALUES ('007', '{"a":1}');`);
  });
  it('texto que tenta escapar do literal não escapa', () => {
    const sql = formatRows({ columns: [{ name: 'a', type: 'text' }, { name: 'n', type: 'int' }], rows: [["x'); DROP TABLE t;--", '1; DROP']] }, 'sqlInsert', opt(postgresDialect, '"t"'));
    assert.equal(sql, `INSERT INTO "t" ("a", "n") VALUES ('x''); DROP TABLE t;--', '1; DROP');`);
  });
  it('sem dialeto nem nome: SQL padrão e tabela "tabela"', () => {
    assert.equal(formatRows(one, 'sqlInsert').split('\n')[0], 'INSERT INTO "table" ("id") VALUES (3);');
  });
});

describe('SQL IN', () => {
  it('uma coluna: valores sem repetir, na ordem em que aparecem', () => {
    assert.equal(formatRows(one, 'sqlIn', { dialect: postgresDialect }), '"id" IN (3, 1, 2)');
  });
  it('texto entre aspas conforme o banco', () => {
    const t: ExportData = { columns: [{ name: 'nome', type: 'text' }], rows: [["O'Brien"], ['Ana']] };
    assert.equal(formatRows(t, 'sqlIn', { dialect: postgresDialect }), `"nome" IN ('O''Brien', 'Ana')`);
    assert.equal(formatRows(t, 'sqlIn', { dialect: mysqlDialect }), "`nome` IN ('O''Brien', 'Ana')");
    assert.equal(formatRows(t, 'sqlIn', { dialect: mssqlDialect }), "[nome] IN (N'O''Brien', N'Ana')");
  });
  it('NULL nunca casa com IN: acrescenta IS NULL; só NULL vira IS NULL; nenhuma linha não casa com nada', () => {
    const n: ExportData = { columns: [{ name: 'id', type: 'int' }], rows: [[1], [null], [2]] };
    assert.equal(formatRows(n, 'sqlIn', { dialect: postgresDialect }), '("id" IN (1, 2) OR "id" IS NULL)');
    assert.equal(formatRows({ columns: n.columns, rows: [[null]] }, 'sqlIn', { dialect: postgresDialect }), '"id" IS NULL');
    assert.equal(formatRows({ columns: n.columns, rows: [] }, 'sqlIn', { dialect: postgresDialect }), '"id" IN (NULL)');
  });
  it('várias colunas: uma combinação por linha ligadas por OR (vale em qualquer banco, inclusive com NULL)', () => {
    const two: ExportData = { columns: [{ name: 'a', type: 'int' }, { name: 'b', type: 'text' }], rows: [[1, 'x'], [2, null], [1, 'x']] };
    assert.equal(formatRows(two, 'sqlIn', { dialect: postgresDialect }), `(\n  ("a" = 1 AND "b" = 'x')\n  OR ("a" = 2 AND "b" IS NULL)\n)`);
    assert.equal(formatRows({ columns: two.columns, rows: [[1, 'x']] }, 'sqlIn', { dialect: postgresDialect }), `("a" = 1 AND "b" = 'x')`);
  });
  it('o resultado se cola depois de AND sem mudar o sentido (sempre entre parênteses quando tem OR)', () => {
    for (const f of [one, { columns: one.columns, rows: [[1], [null]] }, data]) {
      const s = formatRows(f as ExportData, 'sqlIn', { dialect: postgresDialect });
      if (/\bOR\b/.test(s)) assert.ok(s.startsWith('(') && s.endsWith(')'), s);
    }
  });
});

describe('singleTable', () => {
  const cases: [string, string[] | undefined][] = [
    ['SELECT * FROM clientes', ['clientes']],
    ['select id, nome from public.clientes c where c.id > 3 order by 1', ['public', 'clientes']],
    ['SELECT * FROM "Meu Esquema"."Clientes"', ['Meu Esquema', 'Clientes']],
    ['SELECT * FROM `db`.`t` LIMIT 5', ['db', 't']],
    ['SELECT TOP 5 * FROM [dbo].[Clientes]', ['dbo', 'Clientes']],
    ['-- comentário\nSELECT * FROM t /* x */ WHERE a = 1', ['t']],
    ['UPDATE t SET a = 1 RETURNING *', ['t']],
    ['SELECT * FROM a JOIN b ON a.id = b.id', undefined],
    ['SELECT * FROM a, b', undefined],
    ['SELECT * FROM a WHERE id IN (SELECT id FROM b)', undefined],
    ['SELECT 1', undefined],
    ['', undefined],
  ];
  for (const [sql, expected] of cases) it(JSON.stringify(sql), () => assert.deepEqual(singleTable(sql), expected));
});

describe('arquivo e lista de formatos', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dbaser-rows-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  it('grava em UTF-8 com quebra de linha no fim', async () => {
    const f = join(dir, 'a.md');
    await writeRowFormat({ columns: [{ name: 'nome', type: 'text' }], rows: [['José']] }, 'markdown', f);
    assert.equal(readFileSync(f, 'utf8'), '| nome |\n| ---- |\n| José |\n');
  });
  it('todo formato tem nome, extensão e é reconhecido; o que não é formato é recusado', () => {
    for (const f of ROW_FORMATS) {
      assert.ok(ROW_FORMAT_LABEL[f] && ROW_FORMAT_EXT[f] && isRowFormat(f), f);
      assert.equal(typeof formatRows(data, f, { dialect: postgresDialect, table: '"t"' }), 'string');
    }
    for (const bad of ['', 'xlsx', 'TSV', null, 3, undefined, {}]) assert.equal(isRowFormat(bad), false);
  });
});

describe('menu da grade × núcleo', () => {
  // A webview não importa o núcleo: ela tem a própria lista (media/gridlogic.js). Aqui as duas não podem divergir.
  const G = createRequire(import.meta.url)('../media/gridlogic.js') as { COPY_FORMATS: [string, string][]; EXPORT_FORMATS: [string, string][]; SCOPES: string[] };
  it('"Copiar como" oferece exatamente os formatos de texto, com os nomes do núcleo, na ordem de ROW_FORMATS', () => {
    assert.deepEqual(G.COPY_FORMATS.map(([id]) => id), [...ROW_FORMATS]);
    for (const [id, label] of G.COPY_FORMATS) assert.equal(label, ROW_FORMAT_LABEL[id as RowFormat], id);
  });
  it('"Exportar" oferece os de texto (menos os de colar em planilha) mais Excel e Parquet', () => {
    assert.deepEqual(
      G.EXPORT_FORMATS.map(([id]) => id),
      ['csv', 'xlsx', 'parquet', 'json', 'jsonCompact', 'markdown', 'html', 'htmlStyled', 'xml', 'sqlInsert', 'sqlIn'],
    );
    for (const [id] of G.EXPORT_FORMATS) {
      if (id !== 'xlsx' && id !== 'parquet') assert.ok(isRowFormat(id) && !['tsv', 'tsvHeaders', 'commaList'].includes(id), id);
    }
    for (const [id, label] of G.EXPORT_FORMATS) {
      if (id === 'xlsx') assert.equal(label, 'Excel');
      else if (id === 'parquet') assert.equal(label, 'Parquet');
      else assert.equal(label, ROW_FORMAT_LABEL[id as RowFormat], id);
    }
    assert.ok(G.EXPORT_FORMATS.some(([id]) => id === 'xlsx') && G.EXPORT_FORMATS.some(([id]) => id === 'parquet'));
  });
  it('os recortes são os três que a extensão entende', () => {
    assert.deepEqual(G.SCOPES, ['cells', 'rows', 'all']);
  });
});
