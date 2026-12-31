// Os filtros do painel dentro das consultas (src/core/queryTemplate.ts): trechos opcionais, valores como literais de cada banco, dentro
// de textos, e tudo que já existia no SQL e não pode mudar (listas do DuckDB, textos com chaves, colchetes do SQL Server).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { databricksLiteral, duckdbDialect, mssqlDialect, mysqlDialect, postgresDialect, sqliteDialect } from '../src/core/dialects';
import { formatted } from '../src/core/format';
import { dependenciesOf, type PipelineCell } from '../src/core/pipeline';
import { FILTER_NAME, filtersIn, renderTemplate, type FilterValue } from '../src/core/queryTemplate';
import type { JsonValue } from '../src/core/types';
import { splitArgs } from '../src/drivers/redisCommands';
import { splitStatements } from '../src/core/sql';
import { tokenize } from '../src/core/sqlContext';

const LITERAL: Record<string, (v: JsonValue, type: string) => string> = {
  postgres: postgresDialect.literal, mysql: mysqlDialect.literal, mssql: mssqlDialect.literal, sqlite: sqliteDialect.literal, duckdb: duckdbDialect.literal, databricks: databricksLiteral,
};
const map = (values: Record<string, JsonValue[] | FilterValue>) => new Map(Object.entries(values).map(([k, v]) => [k, Array.isArray(v) ? { values: v } : v]));
/** Como o painel mostra: filtros com valores. */
const panel = (text: string, values: Record<string, JsonValue[] | FilterValue>, kind = 'postgres') => renderTemplate(text, { kind, literal: LITERAL[kind] }, map(values));
/** Como o notebook executa: ninguém escolheu nada. */
const notebook = (text: string, kind = 'postgres') => renderTemplate(text, { kind });
const flat = (s: string) => s.replace(/\s+/g, ' ').trim();

describe('filtros nas consultas', () => {
  const sql = 'SELECT * FROM vendas WHERE ano = 2026 [[AND produto IN ({{produto}})]] ORDER BY 1';

  it('com valores, o trecho fica; sem nenhum, sai; no notebook também sai', () => {
    assert.equal(panel(sql, { produto: ['Café', "Pão d'água"] }), "SELECT * FROM vendas WHERE ano = 2026 AND produto IN ('Café', 'Pão d''água') ORDER BY 1");
    assert.equal(flat(panel(sql, { produto: [] })), 'SELECT * FROM vendas WHERE ano = 2026 ORDER BY 1');
    assert.equal(flat(notebook(sql)), 'SELECT * FROM vendas WHERE ano = 2026 ORDER BY 1');
  });

  it('números e textos: o tipo da coluna de origem decide as aspas', () => {
    assert.match(panel(sql, { produto: [10, 20] }), /IN \(10, 20\)/);
    assert.match(panel(sql, { produto: { values: ['9007199254740993'], type: 'bigint' } }), /IN \(9007199254740993\)/);
    assert.match(panel(sql, { produto: { values: ['10'], type: 'text' } }), /IN \('10'\)/);
    assert.match(panel(sql, { produto: { values: ['1 OR 1=1'], type: 'integer' } }), /IN \('1 OR 1=1'\)/, 'o que não é número vai entre aspas mesmo numa coluna numérica');
    assert.match(panel(sql, { produto: [true] }, 'mssql'), /IN \(1\)/);
  });

  it('um trecho com dois filtros só fica se os dois tiverem valor; o nome não diferencia maiúsculas', () => {
    const two = 'SELECT 1 [[WHERE d BETWEEN {{De}} AND {{ ate }}]]';
    assert.equal(panel(two, { de: ['2026-01-01'], ate: ['2026-02-01'] }), "SELECT 1 WHERE d BETWEEN '2026-01-01' AND '2026-02-01'");
    assert.equal(panel(two, { de: ['2026-01-01'], ate: [] }).trim(), 'SELECT 1');
  });

  it('fora de [[ ]] o filtro é obrigatório: no painel pede o valor, no notebook explica', () => {
    const need = 'SELECT * FROM t WHERE ano = {{ano}}';
    assert.equal(panel(need, { ano: [2026] }), 'SELECT * FROM t WHERE ano = 2026');
    assert.throws(() => panel(need, { ano: [] }), /Choose a value for ano/);
    assert.throws(() => panel(need, {}), /no filter named ano/);
    assert.throws(() => notebook(need), /\{\{ano\}\} is filled in by the filters of a dashboard.*\[\[ and \]\]/);
    assert.deepEqual(filtersIn(need, 'postgres'), { names: ['ano'], required: ['ano'] });
    assert.deepEqual(filtersIn(sql, 'postgres'), { names: ['produto'], required: [] });
  });

  it('dentro de um texto entre aspas simples: o valor entra escapado, sem aspas novas', () => {
    const like = "SELECT 1 [[WHERE nome LIKE '%{{busca}}%']]";
    assert.equal(panel(like, { busca: ["d'á"] }), "SELECT 1 WHERE nome LIKE '%d''á%'");
    assert.equal(panel(like, { busca: ['a\\b'] }, 'mysql'), "SELECT 1 WHERE nome LIKE '%a\\\\b%'");
    assert.equal(panel(like, { busca: ['a\\b'] }), "SELECT 1 WHERE nome LIKE '%a\\b%'", 'no PostgreSQL a barra é só uma barra');
    assert.equal(panel("SELECT 1 [[WHERE x = E'{{busca}}']]", { busca: ["\\'"] }), "SELECT 1 WHERE x = E'\\\\'''");
    assert.equal(panel(like, { busca: ["d'\\"] }, 'databricks'), "SELECT 1 WHERE nome LIKE '%d\\'\\\\%'");
    assert.throws(() => panel(like, { busca: ['a', 'b'] }), /more than one value/);
    for (const bad of ['SELECT 1 [[WHERE x = $${{busca}}$$]]', 'SELECT 1 [[WHERE "{{busca}}" = 1]]']) assert.throws(() => panel(bad, { busca: ['a'] }), /kind of quotes/, bad);
    assert.throws(() => panel("SELECT 1 [[WHERE x = r'{{busca}}']]", { busca: ['a'] }, 'databricks'), /kind of quotes/);
  });

  it('nenhum valor escapa do literal: o comando continua um só, com as mesmas fichas, em todos os bancos', () => {
    const evil = ["'; DROP TABLE t; --", "\\'; DROP TABLE t; --", "\\", "'", "''", '"', '`', '*/ ; x', '-- x\n; y', '$$', ']]', '{{outro}}', "a\u0000b", "x'||(select 1)||'", ';', '\n\n'];
    const text = "SELECT * FROM t WHERE a IN ({{f}}) [[AND b LIKE '%{{g}}%']] AND c = 1";
    for (const kind of Object.keys(LITERAL)) {
      const options = { ...(kind === 'mssql' ? { brackets: true } : {}), ...(kind === 'mysql' || kind === 'databricks' ? { backslashEscapes: true } : {}) };
      const shape = (s: string) => tokenize(s, options).filter((x) => x.kind !== 'comment').map((x) => (x.kind === 'string' ? 'S' : x.value)).join(' ').replace(/CONVERT \( 0 x\w+ USING utf8mb4 \)|(?:\b[NE] )?\bS\b/g, 'S');
      const good = shape(panel(text, { f: ['a'], g: ['a'] }, kind));
      for (const v of evil) {
        const out = panel(text, { f: [v], g: [v] }, kind);
        assert.equal(splitStatements(out, {}).length >= 1, true);
        assert.equal(shape(out), good, `${kind}: ${JSON.stringify(v)} → ${out}`);
      }
    }
  });

  it('o que já existia no SQL não muda', () => {
    const same = [
      'SELECT [[1, 2], [3, 4]] AS matriz',
      'SELECT ARRAY[[1,2],[3,4]], a[b[1]]',
      "INSERT INTO modelos VALUES ('Olá, {{nome}}, tudo bem?')",
      "SELECT '[[x]]', '{{a}}' -- {{b}} [[ {{c}} ]]",
      '/* [[AND x = {{y}}]] */ SELECT 1',
      "SELECT {'a': {'b': 1}} AS s",
      'SELECT [col]]umn] FROM [dbo].[t]',
    ];
    for (const s of same) {
      for (const kind of ['duckdb', 'mssql', 'postgres']) {
        assert.equal(notebook(s, kind), s);
        assert.equal(panel(s, { outro: ['x'] }, kind), s);
        assert.deepEqual(filtersIn(s, kind).names, []);
      }
    }
    // um texto com chaves fora de [[ ]] só é trocado se o painel tiver esse filtro
    assert.equal(panel("SELECT '{{nome}}'", { nome: ['Ana'] }), "SELECT 'Ana'");
    assert.deepEqual(filtersIn("SELECT '{{nome}}'", 'postgres', new Map([['nome', 1]])), { names: ['nome'], required: ['nome'] });
  });

  it('SQL Server: colchetes de nomes dentro do trecho', () => {
    assert.equal(panel('SELECT 1 FROM t [[WHERE [ano] = {{ano}} AND 1 = t.[x]]]', { ano: [2026] }, 'mssql'), 'SELECT 1 FROM t WHERE [ano] = 2026 AND 1 = t.[x]');
    assert.equal(panel('SELECT 1 FROM t [[WHERE [nome do item] = {{n}}]]', { n: ['é'] }, 'mssql'), "SELECT 1 FROM t WHERE [nome do item] = N'é'");
  });

  it('um trecho de várias linhas que sai mantém as linhas (a posição dos erros)', () => {
    const out = notebook('SELECT *\nFROM t\n[[WHERE a = {{a}}\n  AND b = 1]]\nORDER BY x');
    assert.equal(out.split('\n').length, 5);
    assert.equal(flat(out), 'SELECT * FROM t ORDER BY x');
  });

  it('MongoDB: valores como literais JavaScript; o trecho que sai não parte a consulta', () => {
    const q = 'db.vendas.find({\n  ano: 2026,\n  [[produto: { $in: [{{produto}}] }]]\n})';
    const out = panel(q, { produto: ['Café', 'a"b\n'] }, 'mongodb');
    assert.ok(out.includes('$in: ["Café", "a\\"b\\n"]'), out);
    assert.ok(!/\n\s*\n/.test(notebook(q, 'mongodb')));
    assert.equal(panel("db.t.find({ nome: /x/, d: ISODate('{{d}}') }) // {{fora}}", { d: ["2026-01-01'"] }, 'mongodb'), "db.t.find({ nome: /x/, d: ISODate('2026-01-01\\'') }) // {{fora}}");
    assert.equal(panel('db.t.find({ a: `{{x}}` })', { x: ['${1}`'] }, 'mongodb'), 'db.t.find({ a: `\\${1}\\`` })');
  });

  it('Redis: um valor simples entra direto; com espaço ou aspas, só entre aspas; nunca vira outro comando', () => {
    assert.equal(panel('GET produto:{{id}}', { id: [10] }, 'redis'), 'GET produto:10');
    assert.equal(panel('MGET {{chaves}}', { chaves: ['a:1', 'b:2'] }, 'redis'), 'MGET a:1 b:2');
    assert.throws(() => panel('GET {{id}}', { id: ['x\nFLUSHALL'] }, 'redis'), /quotes/);
    assert.deepEqual(splitArgs(panel('GET "p:{{id}}"', { id: ['a "b"\n c'] }, 'redis')), ['GET', 'p:a "b"\n c']);
    assert.throws(() => panel("GET '{{id}}'", { id: ["a'b"] }, 'redis'), /cannot be sent/);
  });

  it('o nome de um filtro não vira dependência de um nó com o mesmo nome', () => {
    const cells: PipelineCell[] = [{ name: 'produto', engine: 'remote', source: 'SELECT 1' }, { name: 'x', engine: 'local', source: 'SELECT * FROM vendas [[WHERE p IN ({{produto}})]]' }, { name: 'vendas', engine: 'remote', source: 'SELECT 1' }];
    assert.deepEqual(dependenciesOf(cells[1]!, cells), ['vendas']);
  });

  it('nomes aceitos', () => {
    for (const ok of ['produto', 'período', '_x1']) assert.ok(FILTER_NAME.test(ok));
    for (const bad of ['', '1a', 'a b', 'a-b', 'x'.repeat(64)]) assert.ok(!FILTER_NAME.test(bad));
  });

  it('formatar o SQL não mexe nas marcas', () => {
    for (const kind of ['postgres', 'mssql', 'duckdb', 'mysql', 'databricks', 'sqlite']) {
      const before = "select a, b from vendas where ano = 2026 [[and produto in ({{produto}})]] [[and nome like '%{{busca}}%']] order by a";
      const after = formatted(before, { kind, keywordCase: 'upper', functionCase: 'preserve', lineWidth: 80, indent: '  ', tabSize: 2, eol: '\n' });
      assert.ok(/WHERE ano = 2026\n\s*\[\[and produto in \(\{\{produto\}\}\)\]\]\n/.test(after) && /\nORDER BY a$/.test(after), `${kind}: ${after}`);
      for (const mark of ['[[', ']]', '{{produto}}', "'%{{busca}}%'"]) assert.ok(after.includes(mark), `${kind}: ${after}`);
      const values = { produto: ['x'], busca: ['y'] };
      assert.equal(flat(panel(after, values, kind)).toLowerCase().replace(/\s/g, ''), flat(panel(before, values, kind)).toLowerCase().replace(/\s/g, ''), kind);
    }
  });
});
