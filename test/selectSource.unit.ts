// De onde vêm as linhas de um SELECT: tabela única, itens da lista de colunas e o mapeamento posição → coluna da tabela.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { tokenOptionsFor } from '../src/core/completion';
import { analyzeSelect, mapSelectColumns, type SelectAnalysis, type SelectItem, type SelectRejection } from '../src/core/selectSource';

const pg = tokenOptionsFor('postgres');
const my = tokenOptionsFor('mysql');
const ms = tokenOptionsFor('mssql');

/** A análise precisa ter dado certo. */
const ok = (sql: string, options = pg): Extract<SelectAnalysis, { ok: true }> => {
  const a = analyzeSelect(sql, options);
  assert.ok(a.ok, `devia ser editável: ${sql} (recusou: ${a.ok ? '' : a.reason})`);
  return a;
};
/** A análise precisa recusar, pelo motivo dado. */
const no = (sql: string, reason: SelectRejection, options = pg): void => {
  const a = analyzeSelect(sql, options);
  assert.equal(a.ok ? 'ok' : a.reason, reason, sql);
};

const col = (name: string, extra: Partial<Extract<SelectItem, { kind: 'column' }>> = {}): SelectItem => ({ kind: 'column', name, quoted: false, ...extra });

describe('analyzeSelect: tabela única', () => {
  it('SELECT simples, com e sem esquema, até três partes', () => {
    assert.deepEqual(ok('select * from users').table, ['users']);
    assert.deepEqual(ok('SELECT * FROM public.users').table, ['public', 'users']);
    assert.deepEqual(ok('select * from db.dbo.users', ms).table, ['db', 'dbo', 'users']);
    assert.deepEqual(ok('select * from users;').table, ['users']);
    assert.deepEqual(ok('select * from users ;;  ').table, ['users']);
  });

  it('nomes entre aspas de cada dialeto, com a marca de "citado" por parte', () => {
    const a = ok('select * from "Public"."Users"');
    assert.deepEqual([a.table, a.quoted], [['Public', 'Users'], [true, true]]);
    const b = ok('select * from `meu banco`.`t`', my);
    assert.deepEqual([b.table, b.quoted], [['meu banco', 't'], [true, true]]);
    const c = ok('select * from [dbo].[Meus Dados]', ms);
    assert.deepEqual([c.table, c.quoted], [['dbo', 'Meus Dados'], [true, true]]);
    const d = ok('select * from public."Users"');
    assert.deepEqual([d.table, d.quoted], [['public', 'Users'], [false, true]]);
    assert.deepEqual(ok('select * from "a""b"').table, ['a"b'], 'aspas dobradas dentro do nome');
    assert.deepEqual(ok('select * from [a]]b]', ms).table, ['a]b']);
  });

  it('apelido com e sem AS, entre aspas', () => {
    assert.equal(ok('select * from users u').alias, 'u');
    assert.equal(ok('select * from users as u').alias, 'u');
    assert.equal(ok('select u.id from users AS "U"').alias, 'U');
    assert.equal(ok('select * from users `x`', my).alias, 'x');
    assert.equal(ok('select * from users where id = 1').alias, undefined, 'WHERE não é apelido');
    assert.equal(ok('select * from users order by id').alias, undefined);
    assert.equal(ok('select * from users limit 5').alias, undefined);
    assert.equal(ok('select * from users u where u.id = 1').alias, 'u');
  });

  it('WHERE, ORDER BY, LIMIT, OFFSET, TOP, FETCH e FOR UPDATE não atrapalham', () => {
    for (const sql of [
      'select * from t where a = 1 and b in (1, 2, 3) order by a desc, b limit 10 offset 5',
      "select * from t where name like '%x;y%' limit 10",
      'select * from t limit 10, 20',
      'select * from t offset 5 rows fetch first 10 rows only',
      'select * from t order by id fetch first 3 rows with ties',
      'select * from t where id = 1 for update',
      'select * from t where id = 1 for update of t skip locked',
      'select * from t for share',
      'select * from t for no key update nowait',
      'select * from t where id = 1 lock in share mode',
      'select * from t where exists (select 1 from o where o.t = t.id)',
      'select * from t where id in (select id from o union select id from p)',
      'select * from t where id = (select max(id) from o)',
      'select * from t where a is not distinct from b',
      'select * from t where (a, b) in ((1, 2), (3, 4))',
      'select * from only t',
      "select * from t where j->>'k' = 'v'",
      'select * from t where d >= now() - interval \'1 day\'',
      'select * from t order by random()',
      'select * from t where left(name, 1) = \'a\'',
      'select * from t where right(name, 1) = \'a\'',
    ]) ok(sql);
    ok('select top 10 * from t', ms);
    ok('select top (10) * from t order by id', ms);
    ok('select top 10 percent * from t', ms);
    ok('select top 5 with ties * from t order by id', ms);
    ok('select top @n * from t', ms);
    ok('select * from t option (recompile)', ms);
    ok('select all * from t');
    ok('select sql_calc_found_rows * from t limit 3', my);
    ok('select high_priority sql_no_cache * from t', my);
  });

  it('dicas de tabela que não mudam as linhas', () => {
    ok('select * from t with (nolock)', ms);
    ok('select * from t as a with (nolock, index(ix)) where a.id = 1', ms);
    ok('select * from t use index (ix) where id = 1', my);
    ok('select * from t force index for order by (ix) order by id', my);
    ok('select * from t ignore key (ix)', my);
    ok('select * from t indexed by ix where a = 1');
    ok('select * from t not indexed');
  });

  it('comentários, quebras de linha e maiúsculas/minúsculas não enganam', () => {
    const a = ok('-- cabeçalho\nSELECT /* x, from y */ id, -- from z\n  nome\nFROM /* join */ users -- fim\n WHERE id = 1 /* group by 1 */');
    assert.deepEqual(a.table, ['users']);
    assert.equal(a.items.length, 2);
    ok('SeLeCt * FrOm Users');
  });

  it('strings com palavras do SQL dentro não enganam', () => {
    ok("select * from t where a = 'from x join y union select group by having'");
    ok("select 'a, b' as x, 'from' from t");
    ok('select * from t where a = $$ union select $$');
    ok("select * from t where a = 'it''s a join'");
    ok("select * from t where a = 'barra \\' join'", my);
    // sem a opção de barra invertida a string fecha na barra: o que vem depois é lido como SQL (e recusado)
    no("select * from t where a = 'x\\' union select 1 --'", 'set-operation');
  });

  it('comentário # do MySQL', () => {
    ok('select * from t # junta tudo from outra join\nwhere id = 1', my);
    ok("select '#' as x, id from t where a = '#' # comentário", my);
    no('select * from a join b # x', 'join', my);
  });
});

describe('analyzeSelect: o que não é editável', () => {
  it('junções, explícitas ou por vírgula', () => {
    no('select * from a join b on a.id = b.id', 'join');
    no('select * from a inner join b on a.id = b.id', 'join');
    no('select * from a left join b using (id)', 'join');
    no('select * from a left outer join b on 1=1', 'join');
    no('select * from a full join b on 1=1', 'join');
    no('select * from a cross join b', 'join');
    no('select * from a natural join b', 'join');
    no('select * from a, b', 'join');
    no('select * from a x, b y where x.id = y.id', 'join');
    no('select * from a, lateral (select 1) z', 'join');
    no('select * from a cross apply f(a.id)', 'join', ms);
    no('select * from a straight_join b', 'join', my);
  });

  it('UNION, INTERSECT, EXCEPT, MINUS', () => {
    no('select id from a union select id from b', 'set-operation');
    no('select id from a union all select id from b', 'set-operation');
    no('select id from a intersect select id from b', 'set-operation');
    no('select id from a except select id from b', 'set-operation');
    no('select id from a where x = 1 minus select id from b', 'set-operation');
    no('select 1 union select id from b', 'set-operation');
  });

  it('GROUP BY, HAVING, DISTINCT, agregações e funções de janela', () => {
    no('select a, count(*) from t group by a', 'group');
    no('select a from t group by a having count(*) > 1', 'group');
    no('select a from t having a > 1', 'group');
    no('select distinct a from t', 'distinct');
    no('select distinct on (a) a, b from t', 'distinct');
    no('select distinctrow a from t', 'distinct', my);
    no('select top 5 distinct a from t', 'distinct', ms);
    no('select count(*) from t', 'aggregate');
    no('select max(id) from t', 'aggregate');
    no('select id, sum(v) from t', 'aggregate');
    no('select coalesce(max(id), 0) from t', 'aggregate');
    no('select count(distinct a) from t', 'aggregate');
    no("select string_agg(name, ',') from t", 'aggregate');
    no('select group_concat(name) from t', 'aggregate', my);
    no('select json_agg(t) from t', 'aggregate');
    no('select id, row_number() over (order by id) from t', 'window');
    no('select id, sum(v) over (partition by a) from t', 'window');
    no('select id, rank() over w from t window w as (order by id)', 'window');
    no('select * from t qualify row_number() over (order by id) = 1', 'window');
    no('select max (id) from t', 'aggregate'); // espaço entre o nome e o parêntese
  });

  it('funções que devolvem várias linhas por linha', () => {
    no('select id, unnest(tags) from t', 'set-returning');
    no('select generate_series(1, 3) from t', 'set-returning');
    no('select jsonb_array_elements(j) from t', 'set-returning');
  });

  it('subconsulta ou função como fonte, e SELECT sem FROM', () => {
    no('select * from (select * from t) x', 'subquery-source');
    no('select * from (t)', 'subquery-source');
    no('select * from lateral (select 1) x', 'subquery-source');
    no('select * from generate_series(1, 3)', 'function-source');
    no("select * from read_csv('a.csv')", 'function-source');
    no("select * from 'a.csv'", 'unsupported');
    no('select * from t as x(a, b)', 'unsupported');
    no('select 1', 'no-from');
    no("select 'from' as x", 'no-from');
    no('select now()', 'no-from');
    no('select (select 1 from t)', 'no-from');
  });

  it('o que não é SELECT', () => {
    no('with x as (select 1) select * from x', 'cte');
    no('with recursive c(x) as (select 1 union all select x + 1 from c where x < 5) select x from c', 'cte');
    no('explain select * from t', 'not-select');
    no('explain analyze select * from t', 'not-select');
    no('show tables', 'not-select', my);
    no('pragma table_info(t)', 'not-select');
    no('insert into t (a) values (1) returning *', 'not-select');
    no('update t set a = 1 returning *', 'not-select');
    no('delete from t returning id', 'not-select');
    no('values (1), (2)', 'not-select');
    no('table t', 'not-select');
    no('describe t', 'not-select', my);
    no('(select * from t)', 'not-select');
    no('from t select a', 'not-select'); // DuckDB: FROM primeiro
    no('create table x as select * from t', 'not-select');
    no('call f()', 'not-select');
    no('', 'empty');
    no('   -- só comentário\n  ', 'empty');
    no(';', 'empty');
  });

  it('mais de um comando', () => {
    no('select * from a; select * from b', 'multiple-statements');
    no('select * from a; drop table a', 'multiple-statements');
  });

  it('SELECT INTO, FOR XML/JSON, TABLESAMPLE, PIVOT e variações recusadas', () => {
    no('select * into novo from t', 'select-into');
    no('select a into tmp from t where x = 1', 'select-into');
    no('select * from t for xml auto', 'unsupported', ms);
    no('select * from t for json path', 'unsupported', ms);
    no('select * from t tablesample (10 percent)', 'unsupported');
    no('select * from t pivot (sum(v) for k in (a, b)) p', 'unsupported');
    no('select * from t for system_time all', 'unsupported', ms);
    no('select * from db..t', 'unsupported', ms);
    no('select * from a.b.c.d', 'unsupported', ms);
    no('select * from t using sample 5', 'unsupported');
    no('select * exclude (a) from t', 'unsupported');
    no('select * replace (a + 1 as a) from t', 'unsupported');
    no('select t.* exclude (a) from t', 'unsupported');
    no('select columns(*) from t', 'unsupported');
    no('select a, from t', 'unsupported');
    no('select from t', 'unsupported');
    no('select * from t where (a = 1', 'unsupported');
  });

  it('palavras que parecem recusáveis mas são nomes ou parte de expressões', () => {
    // colunas chamadas group_id, join_date etc. não são GROUP/JOIN
    ok('select group_id, join_date, union_all, having_x from t where group_id = 1 order by join_date');
    ok('select * from t where "group" = 1 and "union" = 2', pg);
    // palavras dentro de funções
    ok("select extract(year from d), substring(s from 1 for 2), trim(both 'x' from s) from t");
    ok('select a is distinct from b as x, id from t');
    ok('select a is not distinct from b, id from t where a is distinct from b');
    // subconsulta escalar na lista: o que há dentro (inclusive agregação) não conta
    ok('select id, (select count(*) from o where o.t = t.id) as n from t');
    ok("select id, (select string_agg(x, ',') from o) as xs from t");
    // CASE
    ok("select id, case when a > 1 then 'x' else 'y' end as c from t");
  });
});

describe('analyzeSelect: itens da lista de colunas', () => {
  it('estrela, estrela qualificada e colunas puras', () => {
    assert.deepEqual(ok('select * from t').items, [{ kind: 'star' }]);
    assert.deepEqual(ok('select t.* from t').items, [{ kind: 'star', qualifier: ['t'] }]);
    assert.deepEqual(ok('select x.* from t x').items, [{ kind: 'star', qualifier: ['x'] }]);
    assert.deepEqual(ok('select public.t.* from public.t').items, [{ kind: 'star', qualifier: ['public', 't'] }]);
    assert.deepEqual(ok('select id, nome from t').items, [col('id'), col('nome')]);
    assert.deepEqual(ok('select t.id, "Nome" from t').items, [col('id', { qualifier: ['t'] }), col('Nome', { quoted: true })]);
    assert.deepEqual(ok('select [Id], t.[Nome] from t', ms).items, [col('Id', { quoted: true }), col('Nome', { quoted: true, qualifier: ['t'] })]);
    assert.deepEqual(ok('select `id` from t', my).items, [col('id', { quoted: true })]);
  });

  it('apelidos: AS, implícito, entre aspas', () => {
    assert.deepEqual(ok('select nome as n from t').items, [col('nome', { alias: 'n' })]);
    assert.deepEqual(ok('select nome n from t').items, [col('nome', { alias: 'n' })]);
    assert.deepEqual(ok('select nome as "Nome Completo" from t').items, [col('nome', { alias: 'Nome Completo' })]);
    assert.deepEqual(ok("select nome as 'x' from t", my).items, [col('nome', { alias: 'x' })]);
    assert.deepEqual(ok('select t.nome as nome from t').items, [col('nome', { alias: 'nome', qualifier: ['t'] })]);
  });

  it('expressões, funções, literais, subconsultas e valores especiais são "expr"', () => {
    const exprs = [
      'upper(nome)', 'upper(nome) as nome', 'a + b', 'a * 2', 'a || b', '1', "'x'", 'null', 'true', 'current_date', 'user', 'now()', 'id::text',
      '(select 1)', '(a)', 'case when a then 1 end', 'cast(a as int)', 'coalesce(a, b)', 'a is null', 'nome collate "C"', '-a', 'date \'2020-01-01\'',
      'a[1]', "j->>'k'", 'not a', 'f(a).b',
    ];
    for (const e of exprs) {
      const a = analyzeSelect(`select ${e} from t`, pg);
      assert.ok(a.ok, e);
      assert.deepEqual(a.items.length === 1 && a.items[0]!.kind === 'expr' ? 'expr' : a.items, 'expr', e);
    }
    // entre aspas, `user` e `current_date` são colunas
    assert.deepEqual(ok('select "user", "current_date" from t').items, [col('user', { quoted: true }), col('current_date', { quoted: true })]);
  });

  it('vírgulas dentro de parênteses, colchetes e strings não separam itens', () => {
    const a = ok("select id, coalesce(a, b, 'x,y') as c, (select 1, 2) as d, nome from t");
    assert.deepEqual(a.items, [col('id'), { kind: 'expr' }, { kind: 'expr' }, col('nome')]);
    assert.equal(ok('select a, [b,c] from t', ms).items.length, 2);
    assert.equal(ok('select a, "b,c" from t').items.length, 2);
  });

  it('mistura de estrela com colunas e expressões', () => {
    assert.deepEqual(ok('select id, * from t').items, [col('id'), { kind: 'star' }]);
    assert.deepEqual(ok('select *, upper(a) as u from t').items, [{ kind: 'star' }, { kind: 'expr' }]);
    assert.deepEqual(ok('select a.*, 1 from t a').items, [{ kind: 'star', qualifier: ['a'] }, { kind: 'expr' }]);
  });

  it('modificadores depois do SELECT não viram item', () => {
    assert.deepEqual(ok('select top 10 id, nome from t', ms).items, [col('id'), col('nome')]);
    assert.deepEqual(ok('select all id from t').items, [col('id')]);
    assert.deepEqual(ok('select sql_no_cache id from t', my).items, [col('id')]);
    // `top` como nome de coluna
    assert.deepEqual(ok('select top, name from t').items, [col('top'), col('name')]);
  });
});

describe('mapSelectColumns: posição e nome', () => {
  const map = (sql: string, names: string[], options = pg) => mapSelectColumns(ok(sql, options).items, names);

  it('colunas puras: o nome do resultado tem que ser o escrito (sem diferenciar maiúsculas)', () => {
    assert.deepEqual(map('select id, nome from t', ['id', 'nome']), ['id', 'nome']);
    assert.deepEqual(map('select ID, Nome from t', ['id', 'nome']), ['ID', 'Nome'], 'PostgreSQL devolve em minúsculas');
    assert.deepEqual(map('select t.id, t.nome from t', ['id', 'nome']), ['id', 'nome']);
    assert.deepEqual(map('select "Id" from t', ['Id']), ['Id']);
    assert.deepEqual(map('select id, nome from t', ['id', 'outra']), ['id', undefined], 'o nome não bate: não mapeia');
  });

  it('coluna renomeada ou calculada não é a coluna da tabela', () => {
    assert.deepEqual(map('select id, nome as apelido from t', ['id', 'apelido']), ['id', undefined]);
    assert.deepEqual(map('select upper(nome) as nome, id from t', ['nome', 'id']), [undefined, 'id'], 'upper(nome) AS nome NUNCA é a coluna real');
    assert.deepEqual(map('select upper(nome), id from t', ['upper', 'id']), [undefined, 'id']);
    assert.deepEqual(map('select a + b, id from t', ['?column?', 'id']), [undefined, 'id']);
    assert.deepEqual(map('select id as codigo from t', ['codigo']), [undefined]);
    assert.deepEqual(map('select nome as nome from t', ['nome']), ['nome'], 'apelido igual ao nome é a própria coluna');
    assert.deepEqual(map('select id, id from t', ['id', 'id']), ['id', 'id'], 'quem tem a tabela decide o que fazer com repetidas');
    assert.deepEqual(map('select user, id from t', ['user', 'id']), [undefined, 'id'], 'USER é o usuário do banco, não a coluna');
  });

  it('um * ocupa a largura que sobrar', () => {
    assert.deepEqual(map('select * from t', ['a', 'b', 'c']), ['a', 'b', 'c']);
    assert.deepEqual(map('select t.* from t', ['a', 'b']), ['a', 'b']);
    assert.deepEqual(map('select id, * from t', ['id', 'id', 'a', 'b']), ['id', 'id', 'a', 'b']);
    assert.deepEqual(map('select *, upper(a) as u from t', ['id', 'a', 'u']), ['id', 'a', undefined]);
    assert.deepEqual(map('select upper(x), *, id as k from t', ['up', 'a', 'b', 'c', 'k']), [undefined, 'a', 'b', 'c', undefined]);
    assert.deepEqual(map('select a, * , b from t', ['a', 'x', 'y', 'b']), ['a', 'x', 'y', 'b']);
  });

  it('largura que não bate: nada é mapeado', () => {
    assert.equal(map('select a, b from t', ['a']), undefined);
    assert.equal(map('select a from t', ['a', 'b']), undefined);
    assert.equal(map('select *, * from t', ['a', 'b']), undefined, 'duas estrelas');
    assert.equal(map('select a, b, * from t', ['a']), undefined, 'mais itens que colunas');
  });

  it('estrela sem colunas sobrando (tabela sem colunas visíveis)', () => {
    assert.deepEqual(map('select a, * from t', ['a']), ['a']);
  });

  it('TOP e DISTINCT-less: itens depois dos modificadores', () => {
    assert.deepEqual(map('select top 5 id, nome from t', ['id', 'nome'], ms), ['id', 'nome']);
  });
});
