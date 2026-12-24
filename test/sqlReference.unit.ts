import assert from 'node:assert/strict';
import { test as check } from 'node:test';
import { tokenOptionsFor } from '../src/core/completion';
import { parseSignature, signatureCode } from '../src/core/reference/entry';
import { activeParam, activeSignature, callsAt, signaturesOf } from '../src/core/signatureHelp';
import { ANY_KIND, databasesOf, docMarkdown, docsFor, exampleCode, routineDoc } from '../src/core/sqlReference';
import type { RoutineInfo } from '../src/core/types';

// ---------------------------------------------------------------------------------------------------------------------
// A referência de SQL (assinaturas, textos do painel) e o Parameter Info (que chamada, que argumento). Sem banco: os exemplos
// da referência são conferidos nos bancos de verdade em test/sqlReference.ts.
// ---------------------------------------------------------------------------------------------------------------------

check('assinatura: nome, parâmetros com a posição no texto, opcionais, repetição e o que vem depois', () => {
  const read = (label: string) => {
    const { name, signature } = parseSignature(label);
    // a posição de cada parâmetro é mesmo a dele no texto
    for (const p of signature.params) assert.equal(label.slice(p.start, p.end), p.label);
    return { name, params: signature.params.map((p) => `${p.label}${p.optional ? '?' : ''}${p.variadic ? '*' : ''}`), returns: signature.returns, suffix: signature.suffix, bare: signature.bare };
  };
  assert.deepEqual(read('LPAD(text, length [, fill]) → text'), { name: 'LPAD', params: ['text', 'length', 'fill?'], returns: 'text', suffix: undefined, bare: undefined });
  assert.deepEqual(read('REGEXP_REPLACE(text, pattern [, position] [, flags]) → text').params, ['text', 'pattern', 'position?', 'flags?']);
  assert.deepEqual(read('CONCAT(value, value, ...) → text').params, ['value', 'value', '...*']);
  assert.deepEqual(read('RAND([seed]) → number').params, ['seed?']);
  assert.deepEqual(read('COUNT(* | [DISTINCT] expression) → integer').params, ['* | [DISTINCT] expression']);
  assert.deepEqual(read('STRING_AGG(text, separator [ORDER BY expression]) → text').params, ['text', 'separator [ORDER BY expression]']);
  assert.deepEqual(read('CAST(expression AS type) → type').params, ['expression AS type']);
  assert.deepEqual(read('NOW() → timestamp').params, []);
  assert.deepEqual(read('CURRENT_DATE → date'), { name: 'CURRENT_DATE', params: [], returns: 'date', suffix: undefined, bare: true });
  assert.equal(read('ROW_NUMBER() OVER (...) → integer').suffix, 'OVER (...)');
  assert.deepEqual(read('JSON_TABLE(json, path COLUMNS (...)) → table').params, ['json', 'path COLUMNS (...)']);
});

check('assinatura comprida no painel: um parâmetro por linha', () => {
  const code = (label: string) => signatureCode(parseSignature(label).signature);
  assert.equal(code('LPAD(text, length [, fill]) → text'), 'LPAD(text, length [, fill]) → text');
  assert.equal(code('REGEXP_REPLACE(text, pattern, replacement [, flags]) → text'), 'REGEXP_REPLACE(\n  text,\n  pattern,\n  replacement\n  [, flags]\n) → text');
});

check('referência: todas as entradas têm texto, as assinaturas são lidas e os nomes não se repetem no mesmo banco', () => {
  for (const kind of ['postgres', 'mysql', 'mssql', 'sqlite', 'duckdb', 'databricks']) {
    for (const what of ['functions', 'keywords', 'types'] as const) {
      const docs = docsFor(what, kind);
      assert.ok(docs.length >= (what === 'types' ? 5 : 70), `${kind}: ${docs.length} ${what}`);
      const seen = new Set<string>();
      for (const d of docs) {
        assert.ok(d.text.length > 5 && d.text.endsWith('.') && d.code.length > 0, `${kind}: ${d.name}`);
        const key = what === 'functions' ? d.code : d.name;
        assert.ok(!seen.has(key), `${kind}: ${key} repetido`);
        seen.add(key);
        assert.ok(what !== 'functions' || d.signature!.bare || d.code.includes('('), d.name);
      }
    }
  }
  assert.deepEqual(docsFor('functions', 'files'), docsFor('functions', 'duckdb'));
  assert.equal(databasesOf(docsFor('functions', ANY_KIND).filter((d) => d.name === 'CURDATE')), 'MySQL, Databricks');
});

check('painel: assinatura em SQL, traço, descrição e exemplo; formas de vários bancos dizem de quais são', () => {
  const lpad = docsFor('functions', 'postgres').filter((d) => d.name === 'LPAD');
  assert.equal(
    docMarkdown(lpad),
    "```sql\nLPAD(text, length [, fill]) → text\n```\n\n---\n\nCompletes the text on the left until it has that length, with spaces when the fill is omitted. A longer text is cut.\n\n**Example**\n```sql\nLPAD('7', 3, '0')  -- 007\n```",
  );
  // no Parameter Info a assinatura já está à mostra
  assert.ok(docMarkdown(lpad, { code: false }).startsWith('Completes the text'));
  const diff = docMarkdown(docsFor('functions', ANY_KIND).filter((d) => d.name === 'DATEDIFF'), { databases: true });
  assert.equal(diff.match(/DATEDIFF\(end, start\)/g)!.length, 1, 'a mesma forma em dois bancos aparece uma vez');
  assert.ok(diff.includes('*MySQL, Databricks*') && diff.includes('*SQL Server*'));
  assert.ok(docMarkdown(docsFor('functions', 'mysql').filter((d) => d.name === 'GROUP_CONCAT')).includes('group\\_concat\\_max\\_len'));
});

check('painel: exemplo comprido sai em várias linhas, sem mudar o comando', () => {
  assert.equal(exampleCode('SELECT MIN(total) FROM orders'), 'SELECT MIN(total) FROM orders');
  assert.equal(
    exampleCode('SELECT customer, SUM(total) OVER (PARTITION BY city ORDER BY id) FROM orders WHERE total > 0'),
    'SELECT customer, SUM(total) OVER (PARTITION BY city ORDER BY id)\nFROM orders\nWHERE total > 0',
  );
  assert.equal(exampleCode('SELECT a.id, b.id FROM orders a LEFT JOIN orders b ON b.id = a.id'), 'SELECT a.id, b.id\nFROM orders a\nLEFT JOIN orders b ON b.id = a.id');
  assert.equal(exampleCode("SELECT CASE WHEN total > 100 THEN 'big' ELSE 'small' END FROM orders"), "SELECT CASE WHEN total > 100 THEN 'big' ELSE 'small' END\nFROM orders");
  assert.equal(exampleCode('CREATE TABLE items (id INTEGER PRIMARY KEY, price DECIMAL(10, 2) NOT NULL)'), 'CREATE TABLE items (\n  id INTEGER PRIMARY KEY,\n  price DECIMAL(10, 2) NOT NULL\n)');
  assert.equal(exampleCode('CREATE PROCEDURE clear_orders() BEGIN DELETE FROM orders; END'), 'CREATE PROCEDURE clear_orders()\nBEGIN\n  DELETE FROM orders;\nEND');
  for (const d of [...docsFor('functions', ANY_KIND), ...docsFor('keywords', ANY_KIND)]) if (d.example) assert.equal(exampleCode(d.example).replace(/\s+/g, ''), d.example.replace(/\s+/g, ''));
});

check('painel: o comentário de uma função do banco entra como texto, sem virar formatação, link nem HTML', () => {
  const doc = routineDoc({ name: 'f', schema: 'public', kind: 'function', params: [{ name: 'a', type: 'int' }], doc: '[x](command:evil) <img src=x> *b* ```' }, 'postgres');
  const md = docMarkdown([doc]);
  assert.ok(md.includes('\\[x\\]\\(command:evil\\) \\<img src\\=x\\> \\*b\\*') || md.includes('\\[x\\]\\(command:evil\\) \\<img src=x\\> \\*b\\*'), md);
  // e um nome com ``` não fecha o bloco de código
  const odd = routineDoc({ name: 'a```b', kind: 'function', params: [] }, 'postgres');
  assert.equal(docMarkdown([odd]).match(/```/g)!.length, 2);
  const many = Array.from({ length: 9 }, (_, i) => routineDoc({ name: 'g', kind: 'function', params: [{ type: `t${i}` }] }, 'postgres'));
  assert.ok(docMarkdown(many).endsWith('And 3 more forms.'));
});

/** `|` marca o cursor. */
const callAt = (sql: string, kind = 'postgres') => callsAt(sql.replace('|', ''), sql.indexOf('|'), tokenOptionsFor(kind));

check('chamada em volta do cursor: função e argumento, com aninhadas, textos e parênteses soltos', () => {
  assert.deepEqual(callAt('select lpad(|'), [{ parts: ['lpad'], argument: 0 }]);
  assert.deepEqual(callAt("select lpad('7', 3, '0|'"), [{ parts: ['lpad'], argument: 2 }]);
  assert.deepEqual(callAt("select lpad('a,b', |"), [{ parts: ['lpad'], argument: 1 }]);
  assert.deepEqual(callAt('select substring(a, length(b, 1), |)'), [{ parts: ['substring'], argument: 2 }]);
  assert.deepEqual(callAt('select substring(a, length(|'), [{ parts: ['length'], argument: 0 }, { parts: ['substring'], argument: 1 }]);
  assert.deepEqual(callAt('select round((a + b|'), [{ parts: ['round'], argument: 0 }]);
  assert.deepEqual(callAt('select public.f(1, |'), [{ parts: ['public', 'f'], argument: 1 }]);
  assert.deepEqual(callAt('call p(1, |'), [{ parts: ['p'], argument: 1, call: true }]);
  // o cursor no meio de um texto já escrito
  assert.deepEqual(callAt('select lpad(a|, 3) from t'), [{ parts: ['lpad'], argument: 0 }]);
});

check('chamada: nada fora dos parênteses, em comentário, em outro comando ou em uma subconsulta', () => {
  for (const sql of ['select now()|', 'select |', '-- lpad(|', '/* lpad( | */', 'select lpad(a; select |', 'select coalesce((select a, |']) assert.deepEqual(callAt(sql), [], sql);
});

check('chamada: argumento pelo nome, corpo entre $$ e EXEC sem parênteses', () => {
  assert.equal(callAt("select * from read_csv('a.csv', header = |", 'duckdb')[0]!.named, 'header');
  assert.equal(callAt('select f(1, rate => |')[0]!.named, 'rate');
  assert.deepEqual(callAt('do $$ begin perform lpad(a, |'), [{ parts: ['lpad'], argument: 1 }]);
  assert.deepEqual(callAt('exec dbo.p @a = 1, @b = |', 'mssql'), [{ parts: ['dbo', 'p'], argument: 1, exec: true, named: 'b' }]);
  assert.deepEqual(callAt('exec @r = dbo.p 1, |', 'mssql'), [{ parts: ['dbo', 'p'], argument: 1, exec: true }]);
  assert.deepEqual(callAt('exec dbo.p|', 'mssql'), [], 'o nome ainda está sendo digitado');
  assert.deepEqual(callAt('exec dbo.p 1, |', 'postgres'), [], 'só o SQL Server tem EXEC');
});

check('assinaturas: a da referência, a do banco com o mesmo nome e a que serve ao argumento atual', () => {
  const routines: RoutineInfo[] = [
    { name: 'add_tax', schema: 'public', kind: 'function', visible: true, params: [{ name: 'price', type: 'numeric' }, { name: 'rate', type: 'numeric', optional: true }], returns: 'numeric' },
    { name: 'lpad', schema: 'pg_catalog', kind: 'function', builtin: true, params: [{ type: 'text' }] },
    { name: 'lpad', schema: 'mine', kind: 'function', params: [{ name: 'x', type: 'int' }] },
    { name: 'clean', schema: 'dbo', kind: 'procedure', params: [{ name: '@older_than', type: 'int' }, { name: '@removed', type: 'int', mode: 'out' }] },
  ];
  const of = (sql: string, kind = 'postgres') => {
    const call = callAt(sql, kind)[0]!;
    const docs = signaturesOf(call, kind, routines);
    const i = activeSignature(docs, call);
    return { labels: docs.map((d) => d.signature!.label), active: i, param: docs[i]?.signature!.params[activeParam(docs[i]!.signature!.params, call)]?.label };
  };
  assert.deepEqual(of('select add_tax(10, |'), { labels: ['add_tax(price numeric [, rate numeric]) → numeric'], active: 0, param: 'rate numeric' });
  assert.equal(of('select add_tax(rate => 1, price => |').param, 'price numeric');
  assert.deepEqual(of('select lpad(|').labels, ['mine.lpad(x int)', 'LPAD(text, length [, fill]) → text']);
  assert.deepEqual(of('select mine.lpad(|').labels, ['mine.lpad(x int)']);
  assert.deepEqual(of('exec dbo.clean @removed = |', 'mssql'), { labels: ['dbo.clean @older_than int, @removed int OUTPUT'], active: 0, param: '@removed int OUTPUT' });
  // com dois argumentos, a forma de dois argumentos
  assert.deepEqual(of('select log(2, |'), { labels: ['LOG(number) → number', 'LOG(base, number) → number'], active: 1, param: 'number' });
  assert.equal(of("select concat('a', 'b', 'c', 'd', |").param, '...');
  // argumento a mais: nenhum parâmetro destacado
  assert.equal(of('select lower(a, |').param, undefined);
  assert.deepEqual(of('select nada(|').labels, []);
});
