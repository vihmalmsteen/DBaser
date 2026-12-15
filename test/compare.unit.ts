import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { canon, commonColumns, compareSides, diffText, differenceCount, sameValue, syncScript, syncStatements, type CompareSide } from '../src/core/compare';
import { mysqlDialect, postgresDialect, mssqlDialect } from '../src/core/dialects';
import type { JsonValue } from '../src/core/types';

const side = (cols: string[], rows: JsonValue[][]): CompareSide => ({ columns: cols.map((name) => ({ name, type: 'text' })), rows });

describe('valores iguais em significado', () => {
  it('números (10.50 = 10.5 = "10.5"), booleanos (true = 1), datas (T/espaço, fração zero, Z) e NULL', () => {
    assert.ok(sameValue('10.50', 10.5));
    assert.ok(sameValue('10.0', 10));
    assert.ok(sameValue('+5', 5));
    assert.ok(sameValue(true, 1));
    assert.ok(sameValue(false, '0'));
    assert.ok(sameValue('2024-05-01T10:20:30.000Z', '2024-05-01 10:20:30'));
    assert.ok(sameValue('2024-05-01', '2024-05-01'));
    assert.ok(sameValue(null, null));
    assert.ok(!sameValue(null, ''));
    assert.ok(!sameValue(null, 0));
    assert.ok(!sameValue('abc', 'ABC'));
    assert.ok(!sameValue('2024-05-01 10:20:30', '2024-05-01 10:20:31'));
    assert.ok(!sameValue('9007199254740993', '9007199254740992'), 'inteiros grandes não perdem precisão');
    assert.equal(canon('-0'), '0');
    assert.equal(canon('007'), '007', 'zeros à esquerda de texto não são mexidos');
  });
});

describe('compareSides', () => {
  const a = side(['id', 'nome', 'saldo'], [[1, 'Ana', '10.50'], [2, 'Bruno', '20.00'], [3, 'Carla', '30.00'], [5, 'Eva', '50.00']]);
  const b = side(['ID', 'NOME', 'SALDO', 'extra'], [[1, 'Ana', 10.5, 'x'], [2, 'Bruno Silva', '20', 'y'], [4, 'Dora', '40.00', 'z'], [5, 'Eva', '55.00', 'w']]);

  it('casa colunas sem diferenciar maiúsculas, ignora as que só existem de um lado e acha só-A / só-B / diferentes', () => {
    assert.deepEqual(commonColumns(a.columns, b.columns), ['id', 'nome', 'saldo']);
    const r = compareSides(a, b, ['id']);
    assert.deepEqual(r.compared, ['id', 'nome', 'saldo']);
    assert.deepEqual(r.skippedB, ['extra']);
    assert.deepEqual(r.skippedA, []);
    assert.deepEqual(r.onlyA, [[3, 'Carla', '30.00']]);
    assert.deepEqual(r.onlyB, [[4, 'Dora', '40.00']]);
    assert.deepEqual(r.changed.map((c) => [c.key, c.diffs]), [[[2], ['nome']], [[5], ['saldo']]]);
    assert.equal(r.same, 1, 'a linha 1 só difere na forma (10.50 × 10.5)');
    assert.equal(differenceCount(r), 4);
    assert.deepEqual([r.rowsA, r.rowsB], [4, 4]);
  });

  it('chave composta; a ordem das linhas não importa; a lista sai ordenada pela chave (números como números)', () => {
    const x = side(['a', 'b', 'v'], [[10, 'z', 1], [2, 'z', 1], [2, 'y', 1]]);
    const y = side(['a', 'b', 'v'], [[2, 'y', 1], [2, 'z', 2]]);
    const r = compareSides(x, y, ['a', 'b']);
    assert.deepEqual(r.onlyA, [[10, 'z', 1]]);
    assert.deepEqual(r.changed.map((c) => c.key), [[2, 'z']]);
    assert.equal(r.same, 1);
    const many = compareSides(side(['id'], [[100], [9], [20]]), side(['id'], []), ['id']);
    assert.deepEqual(many.onlyA, [[9], [20], [100]]);
  });

  it('chave repetida num lado é erro claro; chave inexistente também; sem chave também', () => {
    assert.throws(() => compareSides(side(['id'], [[1], [1]]), side(['id'], [[1]]), ['id']), /A has rows with the same key \(id=1\)/);
    assert.throws(() => compareSides(side(['id'], [[1]]), side(['id'], [[1], [1]]), ['id']), /B has rows with the same key/);
    assert.throws(() => compareSides(a, b, ['nao_existe']), /does not exist on both sides/);
    assert.throws(() => compareSides(a, b, []), /at least one column/);
  });

  it('comparar só algumas colunas', () => {
    const r = compareSides(a, b, ['id'], ['id', 'saldo']);
    assert.deepEqual(r.changed.map((c) => c.diffs), [['saldo']]);
  });

  it('NULL é um valor: NULL × NULL igual, NULL × texto diferente', () => {
    const r = compareSides(side(['id', 'v'], [[1, null], [2, null]]), side(['id', 'v'], [[1, null], [2, 'x']]), ['id']);
    assert.equal(r.same, 1);
    assert.deepEqual(r.changed.map((c) => c.key), [[2]]);
  });
});

describe('texto para o editor de diferenças', () => {
  it('só as linhas que diferem, ordenadas pela chave, nos dois lados alinhadas', () => {
    const r = compareSides(side(['id', 'nome'], [[1, 'Ana'], [2, 'Bruno'], [3, 'Carla']]), side(['id', 'nome'], [[1, 'Ana'], [2, 'Bruna'], [4, null]]), ['id']);
    assert.equal(diffText(r, 'a'), 'id=2 | nome="Bruno"\nid=3 | nome="Carla"\n');
    assert.equal(diffText(r, 'b'), 'id=2 | nome="Bruna"\nid=4 | nome=NULL\n');
    assert.equal(diffText(compareSides(side(['id'], [[1]]), side(['id'], [[1]]), ['id']), 'a'), '');
  });
});

describe('script de sincronização', () => {
  const r = compareSides(
    side(['id', 'nome', 'saldo'], [[1, "O'Brien", '10.00'], [2, 'Bruno', '20.00'], [3, 'Carla', '30.00']]),
    side(['id', 'nome', 'saldo'], [[2, 'Bruna', '20.00'], [3, 'Carla', '31.00'], [9, 'Zé', '9.00']]),
    ['id'],
  );
  const types = { id: 'integer', nome: 'text', saldo: 'numeric(10,2)' };

  it('deixa B igual a A: DELETE do que só B tem, UPDATE só das colunas que diferem, INSERT do que só A tem (PostgreSQL)', () => {
    const sql = syncStatements(r, 'b', { dialect: postgresDialect, path: ['public', 'cliente'], types, skip: new Set() });
    assert.deepEqual(sql, [
      'DELETE FROM "public"."cliente" WHERE "id" = 9',
      `UPDATE "public"."cliente" SET "nome" = 'Bruno' WHERE "id" = 2`,
      `UPDATE "public"."cliente" SET "saldo" = 30.00 WHERE "id" = 3`,
      `INSERT INTO "public"."cliente" ("id", "nome", "saldo") VALUES (1, 'O''Brien', 10.00)`,
    ]);
  });

  it('deixa A igual a B (sentido contrário)', () => {
    const sql = syncStatements(r, 'a', { dialect: mysqlDialect, path: ['loja', 'cliente'], types, skip: new Set() });
    assert.deepEqual(sql, [
      'DELETE FROM `loja`.`cliente` WHERE `id` = 1',
      "UPDATE `loja`.`cliente` SET `nome` = 'Bruna' WHERE `id` = 2",
      'UPDATE `loja`.`cliente` SET `saldo` = 31.00 WHERE `id` = 3',
      "INSERT INTO `loja`.`cliente` (`id`, `nome`, `saldo`) VALUES (9, 'Zé', 9.00)",
    ]);
  });

  it('colunas que o destino não grava ficam de fora; nome do destino com outra grafia; chave NULL vira IS NULL', () => {
    const sql = syncStatements(r, 'b', { dialect: mssqlDialect, path: ['db', 'dbo', 'Cliente'], types, skip: new Set(['saldo']), names: { id: 'ID', nome: 'Nome' } });
    assert.deepEqual(sql, [
      '',
    ].slice(1).concat([
      'DELETE FROM [db].[dbo].[Cliente] WHERE [ID] = 9',
      "UPDATE [db].[dbo].[Cliente] SET [Nome] = N'Bruno' WHERE [ID] = 2",
      "INSERT INTO [db].[dbo].[Cliente] ([ID], [Nome]) VALUES (1, N'O''Brien')",
    ]));
    const nulls = compareSides(side(['k', 'v'], [[null, 1]]), side(['k', 'v'], []), ['k']);
    assert.deepEqual(syncStatements(nulls, 'a', { dialect: postgresDialect, path: ['t'], types: {}, skip: new Set() }), ['DELETE FROM "t" WHERE "k" IS NULL']);
  });

  it('o script traz cabeçalho, transação e ponto e vírgula; sem diferenças avisa que não há o que fazer', () => {
    const script = syncScript(r, 'b', { dialect: postgresDialect, path: ['public', 'cliente'], types, skip: new Set() }, { source: 'A (pg)', target: 'B (sqlite)' });
    assert.match(script, /^-- Makes B \(sqlite\) equal to A \(pg\)/);
    assert.match(script, /-- 1 insert\(s\), 2 update\(s\), 1 delete\(s\)\./);
    assert.match(script, /\nBEGIN;\nDELETE FROM/);
    assert.match(script, /;\nCOMMIT;\n$/);
    const none = compareSides(side(['id'], [[1]]), side(['id'], [[1]]), ['id']);
    assert.match(syncScript(none, 'b', { dialect: postgresDialect, path: ['t'], types: {}, skip: new Set() }, { source: 'A', target: 'B' }), /Nothing to do/);
  });
});
