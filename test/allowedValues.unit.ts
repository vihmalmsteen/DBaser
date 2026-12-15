// Valores permitidos de uma coluna (lista suspensa ao editar): ENUM e CHECK que é uma lista, nos textos que os bancos devolvem
// de verdade (copiados dos contêineres de teste: PostgreSQL 17, MySQL 8.4, SQL Server 2022, DuckDB).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkConstraintValues, createTableCheckValues, enumTypeValues, mongoValidatorValues, withAllowedValues } from '../src/core/allowedValues';

const obj = (m: Map<string, string[]>) => Object.fromEntries(m);

describe('enumTypeValues', () => {
  it('MySQL: aspas dobradas e barra invertida escapada', () => {
    assert.deepEqual(enumTypeValues("enum('Pix','it''s','a\\\\b')", { backslash: true }), ['Pix', "it's", 'a\\b']);
    assert.deepEqual(enumTypeValues("enum('CreditCard','DebitCard','Pix','Boleto','Free','PayPal','CreditCardInternational')", { backslash: true }), [
      'CreditCard', 'DebitCard', 'Pix', 'Boleto', 'Free', 'PayPal', 'CreditCardInternational',
    ]);
  });
  it('DuckDB: ENUM(...) com espaço depois da vírgula', () => {
    assert.deepEqual(enumTypeValues("ENUM('sad', 'ok', 'it''s')"), ['sad', 'ok', "it's"]);
  });
  it('o que não é enum: undefined (set, varchar, tipo com nome)', () => {
    assert.equal(enumTypeValues("set('x','y')"), undefined);
    assert.equal(enumTypeValues('varchar(10)'), undefined);
    assert.equal(enumTypeValues('mood'), undefined);
    assert.equal(enumTypeValues("enum('a'"), undefined);
  });
});

describe('checkConstraintValues: PostgreSQL (pg_get_constraintdef)', () => {
  it('IN reescrito como = ANY (ARRAY[...]) com conversões', () => {
    assert.deepEqual(
      obj(checkConstraintValues("CHECK (((s)::text = ANY ((ARRAY['a'::character varying, 'b'::character varying, 'c'::character varying])::text[])))")),
      { s: ['a', 'b', 'c'] },
    );
  });
  it('números', () => assert.deepEqual(obj(checkConstraintValues('CHECK ((n = ANY (ARRAY[1, 2, 3])))')), { n: ['1', '2', '3'] }));
  it('OR de igualdades com IS NULL', () => {
    assert.deepEqual(obj(checkConstraintValues("CHECK (((x = 'q'::text) OR (x = 'r'::text) OR (x IS NULL)))")), { x: ['q', 'r'] });
  });
  it('AND restringe as duas colunas', () => {
    assert.deepEqual(obj(checkConstraintValues("CHECK (((y = 'p'::text) AND (z = ANY (ARRAY['k'::text, 'j'::text]))))")), { y: ['p'], z: ['k', 'j'] });
  });
  it('domínio: VALUE', () => assert.deepEqual(obj(checkConstraintValues("CHECK ((VALUE = ANY (ARRAY['lo'::text, 'hi'::text])))")), { VALUE: ['lo', 'hi'] }));
  it('NOT VALID depois do parêntese não atrapalha', () => {
    assert.deepEqual(obj(checkConstraintValues("CHECK ((s = ANY (ARRAY['a'::text]))) NOT VALID")), { s: ['a'] });
  });
  it('E-string com barra invertida', () => assert.deepEqual(obj(checkConstraintValues("CHECK ((s = ANY (ARRAY[E'a\\\\b'::text, 'c'::text])))")), { s: ['a\\b', 'c'] }));
  it('coluna com aspas', () => assert.deepEqual(obj(checkConstraintValues('CHECK (("Status" = ANY (ARRAY[\'A\'::text, \'B\'::text])))')), { Status: ['A', 'B'] }));
});

describe('checkConstraintValues: MySQL (information_schema.check_constraints)', () => {
  it('aspas escapadas mais uma vez e introdutor de charset', () => {
    assert.deepEqual(obj(checkConstraintValues("(`s` in (_latin1\\'a\\',_latin1\\'it\\\\\\'s\\'))", { backslash: true })), { s: ['a', "it's"] });
    assert.deepEqual(obj(checkConstraintValues("((`x` = _latin1\\'q\\') or (`x` = _latin1\\'r\\'))", { backslash: true })), { x: ['q', 'r'] });
  });
  it('sem o escape extra (MariaDB / versões que devolvem o texto como foi escrito)', () => {
    assert.deepEqual(obj(checkConstraintValues("(`s` in (_utf8mb4'a',_utf8mb4'b'))", { backslash: true })), { s: ['a', 'b'] });
  });
  it('números', () => assert.deepEqual(obj(checkConstraintValues('(`n` in (1,2))', { backslash: true })), { n: ['1', '2'] }));
});

describe('checkConstraintValues: SQL Server (sys.check_constraints.definition)', () => {
  it('IN vira cadeia de OR (invertida), números entre parênteses, N\'...\'', () => {
    assert.deepEqual(obj(checkConstraintValues("([s]='c' OR [s]='b' OR [s]='a')")), { s: ['c', 'b', 'a'] });
    assert.deepEqual(obj(checkConstraintValues('([n]=(3) OR [n]=(2) OR [n]=(1))')), { n: ['3', '2', '1'] });
    assert.deepEqual(obj(checkConstraintValues("([u]=N'b' OR [u]=N'it''s')")), { u: ['b', "it's"] });
  });
  it('lista dentro de um AND com outra condição', () => {
    assert.deepEqual(obj(checkConstraintValues("(([y]='j' OR [y]='k') AND [id]>(0))")), { y: ['j', 'k'] });
  });
});

describe('checkConstraintValues: DuckDB (duckdb_constraints)', () => {
  it('IN e OR', () => {
    assert.deepEqual(obj(checkConstraintValues("CHECK((s IN ('a', 'b')))")), { s: ['a', 'b'] });
    assert.deepEqual(obj(checkConstraintValues('CHECK(((n = 1) OR (n = 2)))')), { n: ['1', '2'] });
  });
});

describe('checkConstraintValues: o que NÃO é lista fica de fora', () => {
  const none = (e: string) => assert.deepEqual(obj(checkConstraintValues(e)), {}, e);
  it('comparações, funções, NOT IN, colunas diferentes no OR', () => {
    none("CHECK((s != 'zz'))");
    none('CHECK ((n > 0))');
    none("CHECK ((lower(s) IN ('a', 'b')))");
    none("CHECK ((s NOT IN ('a', 'b')))");
    none("CHECK (NOT (s IN ('a')))");
    none("CHECK (((a = 'x') OR (b = 'y')))");
    none('CHECK ((n BETWEEN 1 AND 3))');
    none("CHECK ((s IN ('a', upper('b'))))");
    none('CHECK ((s IS NULL))');
    none("CHECK ((s = 'a'");
    none('');
  });
  it('AND da mesma coluna: interseção', () => {
    assert.deepEqual(obj(checkConstraintValues("CHECK (s IN ('a','b','c') AND s IN ('b','c','d'))")), { s: ['b', 'c'] });
  });
  it('literal = coluna', () => assert.deepEqual(obj(checkConstraintValues("CHECK ('a' = s OR 'b' = s)")), { s: ['a', 'b'] }));
});

describe('createTableCheckValues (SQLite)', () => {
  it('CHECK de coluna e de tabela, com nome, aspas e colchetes', () => {
    const sql = `CREATE TABLE pedido (
      id INTEGER PRIMARY KEY,
      status TEXT NOT NULL CHECK (status IN ('novo', 'pago', 'enviado')) DEFAULT 'novo',
      "Prio" INTEGER CHECK ("Prio" IN (1, 2, 3)),
      [tipo] TEXT,
      nota TEXT CHECK (length(nota) < 200),
      CONSTRAINT ck_tipo CHECK ([tipo] = 'a' OR [tipo] = 'b' OR [tipo] IS NULL),
      CHECK (id > 0)
    )`;
    assert.deepEqual(obj(createTableCheckValues(sql)), { status: ['novo', 'pago', 'enviado'], Prio: ['1', '2', '3'], tipo: ['a', 'b'] });
  });
  it('texto que não fecha: nada', () => assert.deepEqual(obj(createTableCheckValues("CREATE TABLE t (s TEXT CHECK (s IN ('a'")), {}));
});

describe('mongoValidatorValues', () => {
  it('$jsonSchema enum, $in e igualdade dentro de $and', () => {
    const v = {
      $jsonSchema: { bsonType: 'object', properties: { status: { bsonType: 'string', enum: ['A', 'B', null] }, n: { enum: [1, 2] }, x: { enum: [{ a: 1 }] } } },
      $and: [{ kind: { $in: ['p', 'q'] } }, { mode: 'fixo' }, { 'a.b': { $in: ['z'] } }],
    };
    assert.deepEqual(obj(mongoValidatorValues(v)), { status: ['A', 'B'], n: ['1', '2'], kind: ['p', 'q'], mode: ['fixo'] });
  });
  it('sem validador: vazio', () => {
    assert.deepEqual(obj(mongoValidatorValues(undefined)), {});
    assert.deepEqual(obj(mongoValidatorValues({ $or: [{ a: 'x' }] })), {});
  });
});

describe('withAllowedValues', () => {
  const cols = [{ name: 'status' }, { name: 'Tipo' }, { name: 'e', values: ['x', 'y', 'z'] }];
  it('nome exato, sem diferenciar maiúsculas, interseção com o ENUM', () => {
    const out = withAllowedValues(cols, new Map([['status', ['a', 'b']], ['tipo', ['p']], ['e', ['y', 'z', 'w']], ['nada', ['q']]]));
    assert.deepEqual(out, [{ name: 'status', values: ['a', 'b'] }, { name: 'Tipo', values: ['p'] }, { name: 'e', values: ['y', 'z'] }]);
  });
  it('inverte (SQL Server) e não mexe em quem não tem lista', () => {
    const out = withAllowedValues(cols, new Map([['status', ['c', 'b', 'a']]]), true);
    assert.deepEqual(out[0], { name: 'status', values: ['a', 'b', 'c'] });
    assert.equal(out[1], cols[1]);
  });
  it('dois nomes que só diferem em maiúsculas: não adivinha', () => {
    const out = withAllowedValues([{ name: 'a' }, { name: 'A' }], new Map([['A', ['x']], ['a ', ['y']]]));
    assert.deepEqual(out, [{ name: 'a' }, { name: 'A', values: ['x'] }]);
  });
});
