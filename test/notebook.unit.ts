import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { emptyNotebook, escapeHtml, parseNotebook, resultToHtml, resultToText, serializeNotebook, type NotebookFile } from '../src/core/notebook';
import type { QueryResult } from '../src/core/types';

const result = (over: Partial<QueryResult> = {}): QueryResult => ({
  columns: [{ name: 'id', type: 'integer' }, { name: 'nome', type: 'text' }],
  rows: [[1, 'Ana'], [2, null]],
  rowCount: 2,
  truncated: false,
  durationMs: 7,
  ...over,
});

describe('arquivo de notebook', () => {
  it('serializa e lê de volta (células de código com linguagem, markdown, conexão), sem saídas', () => {
    const file: NotebookFile = {
      connection: { id: 'abc', name: 'Meu PG' },
      cells: [
        { type: 'markdown', language: 'markdown', source: '# Relatório\nTexto' },
        { type: 'code', language: 'sql', source: 'SELECT 1;\nSELECT 2' },
        { type: 'code', language: 'javascript', source: 'db.x.find({})' },
      ],
    };
    const text = serializeNotebook(file);
    assert.ok(text.endsWith('\n'));
    assert.equal(JSON.parse(text).dbaser, 1);
    assert.deepEqual(parseNotebook(text), file);
  });
  it('arquivo vazio vira um notebook novo com uma célula SQL; sem células também', () => {
    assert.deepEqual(parseNotebook(''), emptyNotebook());
    assert.deepEqual(parseNotebook('  \n'), emptyNotebook());
    assert.deepEqual(parseNotebook('{"dbaser":1,"cells":[]}').cells, emptyNotebook().cells);
  });
  it('tolera source em lista de linhas, linguagem desconhecida (vira sql) e célula sem tipo (vira código)', () => {
    const f = parseNotebook(JSON.stringify({ dbaser: 1, cells: [{ type: 'code', language: 'cobol', source: ['SELECT ', '1'] }, { source: 'x' }, { type: 'markdown', source: 'm' }] }));
    assert.deepEqual(f.cells, [
      { type: 'code', language: 'sql', source: 'SELECT 1' },
      { type: 'code', language: 'sql', source: 'x' },
      { type: 'markdown', language: 'markdown', source: 'm' },
    ]);
  });
  it('erros claros: JSON quebrado, outro formato, versão futura', () => {
    assert.throws(() => parseNotebook('{nao json'), /not valid JSON/);
    assert.throws(() => parseNotebook('{"cells":[]}'), /not a DBaser notebook/);
    assert.throws(() => parseNotebook('[1,2]'), /not a DBaser notebook/);
    assert.throws(() => parseNotebook('{"dbaser":99,"cells":[]}'), /Unsupported notebook version/);
    assert.throws(() => parseNotebook('{"dbaser":1,"cells":[null]}'), /Cell 1 is invalid/);
  });
});

describe('arquivo de notebook, versão 2 (pipeline)', () => {
  it('sem nada novo continua gravando a versão 1 (versões antigas do DBaser abrem)', () => {
    const text = serializeNotebook({ connection: { id: 'a', name: 'PG' }, cells: [{ type: 'code', language: 'sql', source: 'SELECT 1' }] });
    assert.equal(JSON.parse(text).dbaser, 1);
  });
  it('nome de nó, conexão por célula, célula Python e kernel local: versão 2, e voltam iguais', () => {
    const file: NotebookFile = {
      connection: 'local',
      cells: [
        { type: 'code', language: 'sql', source: 'SELECT * FROM users', name: 'users', connection: { id: 'pg', name: 'PG prod' } },
        { type: 'code', language: 'sql', source: 'SELECT * FROM orders', name: 'orders', connection: { id: 'my', name: 'MySQL' } },
        { type: 'code', language: 'sql', source: 'SELECT * FROM users JOIN orders USING (id)', name: 'joined', connection: 'local' },
        { type: 'code', language: 'python', source: 'joined.head()', name: 'clean' },
        { type: 'markdown', language: 'markdown', source: '# fim' },
      ],
    };
    const text = serializeNotebook(file);
    assert.equal(JSON.parse(text).dbaser, 2);
    assert.deepEqual(parseNotebook(text), file);
    // só o nome já pede a versão 2 (uma versão antiga perderia os nomes ao salvar)
    assert.equal(JSON.parse(serializeNotebook({ cells: [{ type: 'code', language: 'sql', source: '', name: 'df_1' }] })).dbaser, 2);
  });
  it('versão 1 com célula de linguagem desconhecida continua virando SQL; python e a célula de gravação são aceitos', () => {
    const f = parseNotebook(JSON.stringify({ dbaser: 2, cells: [{ type: 'code', language: 'python', source: 'x = 1' }, { type: 'code', language: 'dbaser-write', source: 'from: a\nfile: x.csv' }] }));
    assert.deepEqual(f.cells.map((c) => c.language), ['python', 'dbaser-write']);
    // uma célula de gravação sozinha já pede a versão 2 (uma versão antiga a transformaria em SQL)
    const text = serializeNotebook({ cells: [{ type: 'code', language: 'dbaser-write', source: 'from: a\nfile: x.csv' }] });
    assert.equal(JSON.parse(text).dbaser, 2);
    assert.equal(parseNotebook(text).cells[0]!.language, 'dbaser-write');
  });
  it('nome inválido ou repetido (arquivo editado à mão) é descartado; célula Python não tem conexão', () => {
    const f = parseNotebook(
      JSON.stringify({
        dbaser: 2,
        cells: [
          { type: 'code', language: 'sql', name: '1abc', source: '' },
          { type: 'code', language: 'sql', name: 'Vendas', source: '' },
          { type: 'code', language: 'sql', name: 'vendas', source: '' },
          { type: 'code', language: 'python', name: 'p', connection: { id: 'x', name: 'X' }, source: '' },
          { type: 'code', language: 'sql', connection: { name: 'sem id' }, source: '' },
        ],
      }),
    );
    assert.deepEqual(
      f.cells.map((c) => [c.name, c.connection]),
      [[undefined, undefined], ['Vendas', undefined], [undefined, undefined], ['p', undefined], [undefined, undefined]],
    );
  });
});

describe('saída de uma célula', () => {
  it('tabela HTML: cabeçalho com tipo no title, números à direita, NULL destacado, tudo escapado', () => {
    const html = resultToHtml(result({ rows: [[1, '<b>"x"</b> & \'y\''], [2, null]] }));
    assert.match(html, /<th title="integer" style="text-align:right">id<\/th>/);
    assert.match(html, /<th title="text">nome<\/th>/);
    assert.match(html, /<td style="text-align:right;font-variant-numeric:tabular-nums">1<\/td>/);
    assert.ok(html.includes('&lt;b&gt;&quot;x&quot;&lt;/b&gt; &amp; &#39;y&#39;'));
    assert.ok(!html.includes('<b>'), 'HTML do dado não pode vazar para a página');
    assert.match(html, /font-style:italic">NULL<\/td>/);
    assert.match(html, /2 rows · 7 ms/);
  });
  it('corta no limite de linhas e avisa; cortes do driver também', () => {
    const rows = Array.from({ length: 5 }, (_, i) => [i, 'x']);
    const html = resultToHtml(result({ rows, rowCount: 5 }), { maxRows: 3 });
    assert.equal((html.match(/<tr>/g) ?? []).length, 1 + 3);
    assert.match(html, /showing 3 of 5/);
    assert.match(resultToHtml(result({ truncated: true })), /dbaser\.maxRows/);
    assert.match(resultToHtml(result({ rows: [[1, 'a']], rowCount: 1 })), /1 row · /);
  });
  it('texto muito longo é cortado na célula e fica inteiro (até 2000) no title', () => {
    const long = 'a'.repeat(900);
    const html = resultToHtml(result({ rows: [[1, long]], rowCount: 1 }));
    assert.ok(html.includes('a'.repeat(500) + '…'));
    assert.ok(html.includes(`title="${'a'.repeat(900)}"`));
  });
  it('comando sem result set mostra a mensagem; objetos viram JSON', () => {
    assert.match(resultToHtml({ columns: [], rows: [], rowCount: 0, truncated: false, durationMs: 3, message: '2 linhas afetadas.' }), /2 linhas afetadas\. · 3 ms/);
    assert.ok(resultToHtml(result({ rows: [[1, { a: [1, 2] }]], rowCount: 1 })).includes('{&quot;a&quot;:[1,2]}'));
  });
  it('versão em texto: tabulação entre colunas, NULL, quebras de linha achatadas', () => {
    assert.equal(resultToText(result({ rows: [[1, 'a\tb\nc'], [2, null]] })), 'id\tnome\n1\ta b c\n2\tNULL');
    assert.equal(resultToText({ columns: [], rows: [], rowCount: 0, truncated: false, durationMs: 0 }), 'Command executed.');
  });
  it('escapeHtml', () => {
    assert.equal(escapeHtml(`<a href="x">'&'</a>`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
  });
});
