import assert from 'node:assert/strict';
import { SchemaCatalog } from '../src/core/catalog';
import { identifier, suggestSql, type Flavor } from '../src/core/completion';
import { REDIS_COMMAND_LIST, analyzeMongo, suggestMongo, suggestRedis } from '../src/core/completionNosql';
import { analyzeSql, extractTables, tokenize } from '../src/core/sqlContext';
import type { NodeRef, TreeNode } from '../src/core/types';
import { test as check } from 'node:test';

// ---------------------------------------------------------------------------------------------------------------------
// Autocomplete: contexto do cursor (puro), catálogo (com um "banco" de mentira) e sugestões. Sem rede.
// ---------------------------------------------------------------------------------------------------------------------

/** Tokenizar nunca perde texto: juntar as fichas com os espaços originais devolve o mesmo texto. */
check('tokenize: strings, comentários, aspas, dollar-quote', () => {
  const sql = `select 'a''b', "Col ""x""", -- nota\n 1.5e3 /* c */ $$ x; y $$ [t]`;
  const t = tokenize(sql);
  assert.deepEqual(t.map((k) => k.kind), ['word', 'string', 'symbol', 'quoted', 'symbol', 'comment', 'number', 'comment', 'string', 'symbol', 'word', 'symbol']);
  assert.equal(t[1]!.value, "a'b");
  assert.equal(t[3]!.value, 'Col "x"');
  const b = tokenize('select [meu campo] from t', { brackets: true });
  assert.equal(b[1]!.kind, 'quoted');
  assert.equal(b[1]!.value, 'meu campo');
  const open = tokenize("select 'abc");
  assert.equal(open[1]!.open, true);
  const mysql = tokenize("select 'it\\'s' x", { backslashEscapes: true });
  assert.equal(mysql[1]!.value, "it's");
  assert.equal(mysql[2]!.value, 'x');
});

check('extractTables: apelidos, esquema, vírgula, JOIN, AS, subconsulta', () => {
  const t = extractTables(tokenize('select * from public.users u join "Orders" as o on o.id = u.id, extra e2 where x in (select 1 from inner_t it)'));
  assert.deepEqual(t, [
    { parts: ['public', 'users'], alias: 'u' },
    { parts: ['Orders'], alias: 'o' },
    { parts: ['inner_t'], alias: 'it' },
  ]);
  // `FROM a, b`: a vírgula continua a lista só no FROM
  assert.deepEqual(extractTables(tokenize('select * from a, b where 1=1')), [{ parts: ['a'] }, { parts: ['b'] }]);
  assert.deepEqual(extractTables(tokenize('update t set a = 1 where b = 2')), [{ parts: ['t'] }]);
  assert.deepEqual(extractTables(tokenize('insert into s.t (a, b) values (1, 2)')), [{ parts: ['s', 't'] }]);
  assert.deepEqual(extractTables(tokenize('select * from (select 1) x join t2 on true')), [{ parts: ['t2'] }]);
});

/** `|` marca o cursor. */
function at(sqlWithCursor: string, options = {}) {
  const offset = sqlWithCursor.indexOf('|');
  assert.ok(offset >= 0, 'faltou o |');
  return analyzeSql(sqlWithCursor.replace('|', ''), offset, options);
}

check('contexto: começo de comando', () => {
  assert.equal(at('|').kind, 'start');
  assert.equal(at('sel|').kind, 'start');
  assert.equal(at('select 1; |').kind, 'start');
  assert.equal(at('select 1;\n  upd|\n; select 2').kind, 'start');
});

check('contexto: tabela depois de FROM/JOIN/INTO/UPDATE e vírgula do FROM', () => {
  for (const sql of ['select * from |', 'select * from us|', 'select * from a join |', 'insert into |', 'update |', 'delete from |', 'select * from a, |', 'drop table if exists |', 'select * from a left join |']) {
    assert.equal(at(sql).kind, 'table', sql);
  }
  assert.equal(at('select * from us|').prefix, 'us');
  assert.equal(at('select * from us|ers').prefix, 'us');
  // depois do nome da tabela cabem palavras-chave (apelido, WHERE, JOIN...)
  assert.equal(at('select * from users |').kind, 'keyword');
  assert.equal(at('select * from users u |').kind, 'keyword');
});

check('contexto: coluna depois de SELECT/WHERE/ON/AND/BY/SET', () => {
  for (const sql of ['select |', 'select a, |', 'select * from t where |', 'select * from t where a = 1 and |', 'select * from t where a = |', 'select * from t order by |', 'select * from t group by a, |', 'update t set |', 'update t set a = 1, |', 'select * from a join b on |', 'select count(|', 'select * from t where a in (|', 'select case when |']) {
    assert.equal(at(sql).kind, 'column', sql);
  }
  // depois de um valor/coluna: operador ou palavra-chave
  for (const sql of ['select a |', 'select * from t where a |', "select * from t where a = 'x' |", 'select * from t where a = 1 |', 'select * from t where (a = 1) |', 'select * from t order by a |', 'select * from t where a is null |']) {
    assert.equal(at(sql).kind, 'keyword', sql);
  }
  assert.equal(at('select a as |').kind, 'none');
  assert.equal(at('select * from t limit |').kind, 'keyword');
});

check('contexto: INSERT INTO t (| → colunas de t; CREATE TABLE t (| → nada', () => {
  const c = at('insert into s.t (a, |');
  assert.equal(c.kind, 'column');
  assert.deepEqual(c.intoTable, { parts: ['s', 't'] });
  assert.equal(at('create table t (|').kind, 'none');
  assert.equal(at('select * from a join b using (|').kind, 'column');
});

check('contexto: qualificador (alias., esquema., esquema.tabela.)', () => {
  const a = at('select u.| from users u');
  assert.equal(a.kind, 'member');
  assert.deepEqual(a.qualifier, ['u']);
  assert.deepEqual(a.tables, [{ parts: ['users'], alias: 'u' }]);
  const b = at('select * from public.|');
  assert.deepEqual(b.qualifier, ['public']);
  const c = at('select * from db1."Meu Esquema".ta|');
  assert.deepEqual(c.qualifier, ['db1', 'Meu Esquema']);
  assert.equal(c.prefix, 'ta');
  assert.equal(at('select ).|').kind, 'none');
});

check('contexto: aspas já abertas e posição de substituição', () => {
  const c = at('select * from "Us|');
  assert.equal(c.kind, 'table');
  assert.equal(c.quote, '"');
  assert.equal(c.prefix, 'Us');
  const sql = 'select * from `us';
  const k = analyzeSql(sql, sql.length);
  assert.equal(k.quote, '`');
  assert.equal(k.from, sql.indexOf('`'));
  const b = at('select [na|', { brackets: true });
  assert.equal(b.quote, '[');
  const w = at('select * from us|ers where 1=1');
  assert.equal(w.from, 'select * from '.length);
  assert.equal(w.to, 'select * from users'.length);
});

check('contexto: nada dentro de string, comentário e número', () => {
  assert.equal(at("select 'ab|c'").kind, 'none');
  assert.equal(at("select 'abc|").kind, 'none');
  assert.equal(at('select -- ola |\n 1').kind, 'none');
  assert.equal(at('select /* x | */ 1').kind, 'none');
  assert.equal(at('select * from t limit 10|').kind, 'none');
  assert.equal(at("select 'abc'|").kind, 'keyword'); // colado depois da string fechada: vale o contexto, não é mais string
  assert.equal(at("select 'abc' |").kind, 'keyword');
  assert.equal(at('select $$ a | b $$').kind, 'none');
});

check('contexto: só o comando em que o cursor está conta (tabelas de outros comandos não vazam)', () => {
  const c = at('select * from outra; select | from users u; select * from mais');
  assert.equal(c.kind, 'column');
  assert.deepEqual(c.tables, [{ parts: ['users'], alias: 'u' }]);
});

// ---------------------------------------------------------------------------------------------------------------------
// Catálogo com banco de mentira: PostgreSQL-like (esquemas) e MSSQL-like (banco → esquema → tabela).
// ---------------------------------------------------------------------------------------------------------------------

interface Fake {
  kind: NodeRef['kind'];
  name: string;
  type?: string;
  children?: Fake[];
}
const node = (parentPath: string[], f: Fake): TreeNode => ({
  ref: { kind: f.kind, path: [...parentPath, f.name] },
  label: f.name,
  ...(f.type ? { description: f.type } : {}),
  hasChildren: (f.children?.length ?? 0) > 0,
});
function fakeSource(tree: Fake[]) {
  const calls: string[] = [];
  return {
    calls,
    async children(parent?: NodeRef): Promise<TreeNode[]> {
      calls.push(parent ? parent.path.join('/') : '<raiz>');
      let level: Fake[] = tree;
      let path: string[] = [];
      for (const part of parent?.path ?? []) {
        const hit = level.find((f) => f.name === part);
        if (!hit) return [];
        level = hit.children ?? [];
        path = [...path, part];
      }
      return level.map((f) => node(path, f));
    },
  };
}
const col = (name: string, type: string): Fake => ({ kind: 'column', name, type });

const pgTree: Fake[] = [
  {
    kind: 'schema',
    name: 'public',
    children: [
      { kind: 'table', name: 'users', children: [col('id', 'integer'), col('name', 'text'), col('Email', 'text')] },
      { kind: 'table', name: 'orders', children: [col('id', 'integer'), col('user_id', 'integer'), col('total', 'numeric')] },
      { kind: 'view', name: 'Vendas', children: [col('dia', 'date')] },
    ],
  },
  { kind: 'schema', name: 'audit', children: [{ kind: 'table', name: 'log', children: [col('at', 'timestamp')] }] },
];
const msTree: Fake[] = [
  { kind: 'database', name: 'master', children: [{ kind: 'schema', name: 'dbo', children: [{ kind: 'table', name: 'sys_x', children: [col('a', 'int')] }] }] },
  {
    kind: 'database',
    name: 'loja',
    children: [
      { kind: 'schema', name: 'dbo', children: [{ kind: 'table', name: 'clientes', children: [col('id', 'int'), col('nome', 'nvarchar(50)')] }] },
      { kind: 'schema', name: 'vendas', children: [{ kind: 'table', name: 'pedidos', children: [col('id', 'int'), col('cliente_id', 'int')] }] },
    ],
  },
];
const sqliteTree: Fake[] = [{ kind: 'table', name: 't1', children: [col('a', 'INTEGER')] }, { kind: 'table', name: 't2', children: [col('b', 'TEXT')] }];

const pg: Flavor = { kind: 'postgres', quote: (n) => `"${n.replace(/"/g, '""')}"`, foldsToLower: true };
const ms: Flavor = { kind: 'mssql', quote: (n) => `[${n.replace(/]/g, ']]')}]`, foldsToLower: false };

const labels = (items: Array<{ label: string }>) => items.map((i) => i.label);

async function sugg(tree: Fake[], flavor: Flavor, sqlWithCursor: string, hints: string[] = []) {
  const catalog = new SchemaCatalog(fakeSource(tree), { hints });
  const ctx = at(sqlWithCursor, flavor.kind === 'mssql' ? { brackets: true } : {});
  return suggestSql(ctx, { catalog, flavor });
}

  check('catálogo: esquema padrão = public (PG), banco da conexão + dbo (MSSQL), raiz (SQLite)', async () => {
    const pgCat = new SchemaCatalog(fakeSource(pgTree));
    assert.deepEqual((await pgCat.defaultScope()).map((r) => r.path), [['public']]);
    const msCat = new SchemaCatalog(fakeSource(msTree), { hints: ['loja'] });
    assert.deepEqual((await msCat.defaultScope()).map((r) => r.path), [['loja'], ['loja', 'dbo']]);
    const liteCat = new SchemaCatalog(fakeSource(sqliteTree));
    assert.deepEqual(await liteCat.defaultScope(), []);
    // vários bancos e nenhuma dica: não adivinha
    const lost = new SchemaCatalog(fakeSource(msTree));
    assert.deepEqual(await lost.defaultScope(), []);
  });

  check('catálogo: resolve nomes simples, qualificados e sem diferenciar maiúsculas', async () => {
    const ms2 = new SchemaCatalog(fakeSource(msTree), { hints: ['loja'] });
    assert.deepEqual((await ms2.resolve(['clientes']))?.ref.path, ['loja', 'dbo', 'clientes']);
    assert.deepEqual((await ms2.resolve(['VENDAS', 'Pedidos']))?.ref.path, ['loja', 'vendas', 'pedidos']);
    assert.deepEqual((await ms2.resolve(['master', 'dbo', 'sys_x']))?.ref.path, ['master', 'dbo', 'sys_x']);
    assert.equal(await ms2.resolve(['nao_existe']), undefined);
    assert.equal(await ms2.resolve(['vendas', 'clientes']), undefined);
  });

  check('catálogo: guarda o que leu (1 consulta por nível), invalida, e falha vira lista vazia por pouco tempo', async () => {
    const src = fakeSource(pgTree);
    let t = 0;
    const cat = new SchemaCatalog(src, { now: () => t, ttlMs: 1000 });
    await cat.resolve(['users']);
    await cat.resolve(['users']);
    await cat.columns((await cat.resolve(['users']))!.ref);
    await cat.columns((await cat.resolve(['users']))!.ref);
    assert.deepEqual(src.calls, ['<raiz>', 'public', 'public/users']);
    t = 2000; // venceu
    await cat.resolve(['users']);
    assert.equal(src.calls.filter((c) => c === '<raiz>').length, 2);
    cat.invalidate();
    await cat.resolve(['users']);
    assert.equal(src.calls.filter((c) => c === '<raiz>').length, 3);

    let boom = true;
    const flaky = new SchemaCatalog({ children: async () => { if (boom) throw new Error('caiu'); return [node([], { kind: 'table', name: 'x' })]; } }, { now: () => t });
    assert.deepEqual(await flaky.list(), []);
    boom = false;
    assert.deepEqual(await flaky.list(), []); // ainda lembrando a falha
    t += 11_000;
    assert.equal((await flaky.list()).length, 1);
  });

  check('sugestões: FROM → tabelas e views do esquema padrão + outros esquemas', async () => {
    const items = await sugg(pgTree, pg, 'select * from |');
    assert.deepEqual(labels(items).sort(), ['Vendas', 'audit', 'orders', 'public', 'users'].sort());
    const vendas = items.find((i) => i.label === 'Vendas')!;
    assert.equal(vendas.insert, '"Vendas"'); // PG: maiúscula exige aspas
    assert.equal(vendas.kind, 'view');
    assert.equal(items.find((i) => i.label === 'users')!.insert, 'users');
    assert.equal(items.find((i) => i.label === 'audit')!.kind, 'schema');
    // SQLite: só as tabelas
    assert.deepEqual(labels(await sugg(sqliteTree, { kind: 'sqlite', quote: (n) => `"${n}"`, foldsToLower: false }, 'select * from |')), ['t1', 't2']);
  });

  check('sugestões: esquema. → tabelas do esquema; tabela. → colunas', async () => {
    assert.deepEqual(labels(await sugg(pgTree, pg, 'select * from audit.|')), ['log']);
    assert.deepEqual(labels(await sugg(pgTree, pg, 'select public.users.| from public.users')), ['id', 'name', 'Email']);
    // MSSQL: esquema de outro banco (banco.esquema.)
    assert.deepEqual(labels(await sugg(msTree, ms, 'select * from loja.vendas.|', ['loja'])), ['pedidos']);
    assert.deepEqual(labels(await sugg(msTree, ms, 'select * from vendas.|', ['loja'])), ['pedidos']);
  });

  check('sugestões: alias. → colunas da tabela do alias (e por nome de tabela sem alias)', async () => {
    const a = await sugg(pgTree, pg, 'select o.| from users u join orders o on o.user_id = u.id');
    assert.deepEqual(labels(a), ['id', 'user_id', 'total']);
    assert.equal(a[2]!.detail, 'numeric');
    const b = await sugg(pgTree, pg, 'select users.| from users');
    assert.deepEqual(labels(b), ['id', 'name', 'Email']);
    assert.equal(b[2]!.insert, '"Email"');
    assert.deepEqual(await sugg(pgTree, pg, 'select zz.| from users u'), []);
  });

  check('sugestões: coluna → colunas de todas as tabelas do comando, alias, funções; ambíguas ganham alias.', async () => {
    const items = await sugg(pgTree, pg, 'select | from users u join orders o on true');
    const names = labels(items);
    for (const n of ['name', 'total', 'user_id', 'u', 'o', 'COUNT', 'NOW', 'u.id', 'o.id']) assert.ok(names.includes(n), `faltou ${n}`);
    assert.equal(items.find((i) => i.label === 'total')!.detail, 'numeric · o');
    assert.equal(items.find((i) => i.label === 'COUNT')!.snippet, true);
    assert.equal(items.find((i) => i.label === 'u')!.kind, 'alias');
    // minúsculas digitadas → palavras-chave/funções em minúsculas
    const lower = await sugg(pgTree, pg, 'select co| from users');
    assert.ok(lower.some((i) => i.label === 'count'));
    // nenhuma tabela resolvida: só funções/palavras (sem erro)
    const none = await sugg(pgTree, pg, 'select | from naoexiste');
    assert.ok(none.every((i) => i.kind !== 'column'));
  });

  check('sugestões: INSERT INTO t (| → só as colunas de t; keywords e start', async () => {
    assert.deepEqual(labels(await sugg(pgTree, pg, 'insert into orders (|')), ['id', 'user_id', 'total']);
    const kw = await sugg(pgTree, pg, 'select * from users |');
    assert.ok(labels(kw).includes('WHERE') && labels(kw).includes('JOIN'));
    assert.ok(labels(await sugg(pgTree, pg, '|')).includes('SELECT'));
    assert.deepEqual(await sugg(pgTree, pg, "select 'x|'"), []);
  });

  check('identifier: aspas só quando precisa; respeita aspas já abertas', () => {
    assert.equal(identifier('users', pg), 'users');
    assert.equal(identifier('Users', pg), '"Users"');
    assert.equal(identifier('Users', ms), 'Users');
    assert.equal(identifier('order', pg), '"order"');
    assert.equal(identifier('meu campo', ms), '[meu campo]');
    assert.equal(identifier('a"b', pg), '"a""b"');
    assert.equal(identifier('users', pg, '"'), '"users"');
    assert.equal(identifier('x]y', ms, '['), '[x]]y]');
    assert.equal(identifier('1abc', pg), '"1abc"');
  });

  // -------------------------------------------------------------------------------------------------------------------
  // Mongo
  // -------------------------------------------------------------------------------------------------------------------

  const mongoTree: Fake[] = [
    {
      kind: 'database',
      name: 'loja',
      children: [
        { kind: 'collection', name: 'pedidos', children: [col('_id', 'ObjectId'), col('cliente', 'string'), col('itens', 'array')] },
        { kind: 'collection', name: 'com-hifen', children: [col('x', 'number')] },
      ],
    },
    { kind: 'database', name: 'outro', children: [{ kind: 'collection', name: 'c2', children: [col('k', 'string')] }] },
  ];
  const mAt = (s: string) => analyzeMongo(s.replace('|', ''), s.indexOf('|'));

  check('mongo: contexto db./coleção./campos', () => {
    assert.deepEqual(mAt('db.|'), { kind: 'db', prefix: '', from: 3, to: 3 });
    assert.equal(mAt('db.ped|').kind, 'db');
    assert.equal(mAt('db.getSiblingDB("outro").|').kind, 'db');
    assert.equal((mAt('db.getSiblingDB("outro").|') as { database?: string }).database, 'outro');
    const c = mAt('db.pedidos.fi|');
    assert.equal(c.kind, 'collection');
    assert.equal((c as { collection: string }).collection, 'pedidos');
    assert.equal(mAt('db.getCollection("com-hifen").|').kind, 'collection');
    const f = mAt('db.pedidos.find({ cli| })');
    assert.equal(f.kind, 'fields');
    assert.equal((f as { collection: string }).collection, 'pedidos');
    assert.equal(mAt('db.pedidos.find({}).sort({ | })').kind, 'fields');
    assert.equal(mAt('db.pedidos.aggregate([ { $match: { | } } ])').kind, 'fields');
    const s = mAt('db.pedidos.find({ "cli|" })');
    assert.equal(s.kind, 'fields');
    assert.equal((s as { inString: boolean }).inString, true);
    // fora de chamada de coleção, em string que não é chave, em comentário: nada
    assert.equal(mAt('var x = { | }').kind, 'none');
    assert.equal(mAt('db.pedidos.find({ a: "va|" })').kind, 'none');
    assert.equal(mAt('// db.|').kind, 'none');
    assert.equal(mAt('db.pedidos.find({}); { | }').kind, 'none');
  });

  check('mongo: sugestões', async () => {
    const cat = new SchemaCatalog(fakeSource(mongoTree), { hints: ['loja'] });
    const dbItems = await suggestMongo(mAt('db.|') as never, cat);
    assert.deepEqual(labels(dbItems).slice(0, 2), ['pedidos', 'com-hifen']);
    assert.equal(dbItems.find((i) => i.label === 'com-hifen')!.insert, 'getCollection("com-hifen")');
    assert.ok(labels(dbItems).includes('getCollection'));
    const other = await suggestMongo(mAt('db.getSiblingDB("outro").|') as never, cat);
    assert.equal(labels(other)[0], 'c2');
    const methods = await suggestMongo(mAt('db.pedidos.|') as never, cat);
    assert.ok(labels(methods).includes('find') && labels(methods).includes('updateOne'));
    assert.equal(methods.find((i) => i.label === 'updateOne')!.insert, 'updateOne({ $0 }, { $set: {} })');
    const fields = await suggestMongo(mAt('db.pedidos.find({ | })') as never, cat);
    assert.deepEqual(labels(fields).slice(0, 3), ['_id', 'cliente', 'itens']);
    assert.ok(labels(fields).includes('$gt'));
    assert.deepEqual(labels(await suggestMongo(mAt('db.getSiblingDB("outro").c2.find({ | })') as never, cat)).slice(0, 1), ['k']);
    const only = await suggestMongo(mAt('db.pedidos.find({ a: { $| } })') as never, cat);
    assert.ok(only.every((i) => i.kind === 'operator'));
    const inString = await suggestMongo(mAt('db.pedidos.find({ "|" })') as never, cat);
    assert.ok(inString.every((i) => i.kind === 'field'));
  });

  check('redis: comandos só no começo da linha', () => {
    const first = suggestRedis('', 0)!;
    assert.ok(first.items.length > 100);
    assert.ok(first.items.some((i) => i.label === 'HGETALL' && i.detail === 'HGETALL key'));
    assert.equal(suggestRedis('SET a 1\nhg', 10)!.prefix, 'hg');
    assert.equal(suggestRedis('SET a ', 6), undefined);
    assert.equal(suggestRedis('# comentario', 5), undefined);
    assert.ok(REDIS_COMMAND_LIST.every((c) => /^[A-Z.]+$/.test(c.name)), 'nomes de comando limpos');
    const set = REDIS_COMMAND_LIST.find((c) => c.name === 'SET')!;
    assert.ok(set.syntax.startsWith('SET key value'));
  });

