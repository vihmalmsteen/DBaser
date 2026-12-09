import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isReadOnlyStatement, planText, sqlitePlanText, tableText } from '../src/core/explain';
import type { QueryResult } from '../src/core/types';

const result = (names: string[], rows: QueryResult['rows']): QueryResult => ({ columns: names.map((name) => ({ name, type: 'text' })), rows, rowCount: rows.length, truncated: false, durationMs: 0 });

describe('texto do plano', () => {
  it('uma coluna vira linhas; chave/valor do DuckDB usa só o valor; o resto vira tabela alinhada', () => {
    assert.equal(planText(result(['QUERY PLAN'], [['Seq Scan on t'], ['  Filter: (id = 1)']])), 'Seq Scan on t\n  Filter: (id = 1)');
    assert.equal(planText(result(['explain_key', 'explain_value'], [['physical_plan', '┌───┐\n│ X │\n└───┘']])), '┌───┐\n│ X │\n└───┘');
    const tabular = planText(result(['id', 'table', 'rows'], [[1, 't1', 10], [1, 'tabela_maior', null]]));
    assert.equal(tabular.split('\n')[0], 'id | table        | rows');
    assert.match(tabular, /1  \| tabela_maior \| NULL/);
  });
  it('tableText: quebras de linha dentro da célula não quebram a tabela', () => {
    assert.equal(tableText(result(['a'], [['x\ny']])).split('\n').length, 3);
  });
  it('SQLite: monta a árvore a partir de id/parent', () => {
    const r = result(['id', 'parent', 'notused', 'detail'], [
      [3, 0, 0, 'SCAN pai'],
      [7, 0, 0, 'SEARCH filho USING INDEX ix (pai_id=?)'],
      [9, 7, 0, 'USE TEMP B-TREE FOR ORDER BY'],
    ]);
    assert.equal(sqlitePlanText(r), 'QUERY PLAN\n|--SCAN pai\n`--SEARCH filho USING INDEX ix (pai_id=?)\n   `--USE TEMP B-TREE FOR ORDER BY');
    // formato inesperado: cai no texto genérico
    assert.equal(sqlitePlanText(result(['x'], [['a']])), 'a');
  });
});

describe('isReadOnlyStatement (EXPLAIN ANALYZE só para quem lê)', () => {
  it('aceita SELECT/WITH/VALUES/TABLE sem escrita', () => {
    for (const sql of ['select 1', 'SELECT * FROM t WHERE a = 1', 'with x as (select 1) select * from x', 'VALUES (1)', 'table t', '  -- c\n select 1']) {
      assert.equal(isReadOnlyStatement(sql), true, sql);
    }
  });
  it('recusa o que escreve, trava ou cria — em qualquer ponto do comando', () => {
    for (const sql of ['delete from t', 'update t set a = 1', 'insert into t values (1)', 'select * into novo from t', 'with d as (delete from t returning *) select * from d', 'select * from t for update', 'create table x(a int)', 'drop table t', 'truncate t', 'call p()', 'exec p', 'copy t to stdout', '']) {
      assert.equal(isReadOnlyStatement(sql), false, sql);
    }
  });
  it('palavras de escrita em string, comentário ou entre aspas não contam', () => {
    assert.equal(isReadOnlyStatement("select 'delete me', \"update\" from t -- insert\n"), true);
    assert.equal(isReadOnlyStatement('select [create] from t', { brackets: true }), true);
  });
});
