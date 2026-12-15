import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildErdModel, tableKey, type RawFk, type RawTable } from '../src/core/erd';
import { composeDdl, toDdl, toMermaid } from '../src/core/erdExport';

const col = (name: string, type = 'integer', extra: Partial<{ nullable: boolean; primaryKey: boolean }> = {}) => ({ name, type, nullable: false, primaryKey: false, ...extra });
const table = (name: string, columns = [col('id', 'integer', { primaryKey: true })], schema = 'public', kind: 'table' | 'view' = 'table'): RawTable => ({ path: [schema, name], kind, columns });
const fk = (from: string, cols: string[], to: string, refCols = ['id'], name = `fk_${from}_${to}`, schema = 'public'): RawFk => ({ name, from: [schema, from], columns: cols, to: [schema, to], refColumns: refCols });
const key = (n: string, schema = 'public') => tableKey([schema, n]);
const pgQuote = (n: string) => `"${n.replace(/"/g, '""')}"`;

const shop = () =>
  buildErdModel(
    'loja',
    [
      table('users', [col('id', 'integer', { primaryKey: true }), col('name', 'character varying(60)', { nullable: true }), col('saldo', 'numeric(10,2)')]),
      table('checkouts', [col('id', 'integer', { primaryKey: true }), col('user_id', 'integer')]),
      table('checkout_items', [col('checkout_id', 'integer', { primaryKey: true }), col('linha', 'integer', { primaryKey: true }), col('product_id', 'integer', { nullable: true })]),
      table('products', [col('id', 'integer', { primaryKey: true })]),
      table('vw_users', [col('id')], 'public', 'view'),
    ],
    [fk('checkouts', ['user_id'], 'users'), fk('checkout_items', ['checkout_id'], 'checkouts'), fk('checkout_items', ['product_id'], 'products')],
  );

describe('Mermaid', () => {
  it('entidades com tipo, nome e PK/FK; relações com cardinalidade (obrigatória/opcional) e linha cheia/pontilhada', () => {
    const text = toMermaid(shop());
    const lines = text.split('\n');
    assert.equal(lines[0], 'erDiagram');
    assert.ok(text.includes('    users {\n        integer id PK\n        character_varying(60) name\n        numeric(10_2) saldo\n    }'), text);
    assert.ok(text.includes('        integer checkout_id PK,FK'), 'PK e FK juntas');
    assert.ok(text.includes('        integer user_id FK'));
    // checkouts.user_id NOT NULL e não faz parte da PK → obrigatória, não identificadora
    assert.ok(text.includes('    users ||..o{ checkouts : "fk_checkouts_users"'), text);
    // checkout_items.checkout_id faz parte da PK → linha cheia
    assert.ok(text.includes('    checkouts ||--o{ checkout_items : "fk_checkout_items_checkouts"'));
    // product_id aceita NULL → lado "um" opcional
    assert.ok(text.includes('    products |o..o{ checkout_items : "fk_checkout_items_products"'));
    assert.ok(text.endsWith('\n'));
  });

  it('subconjunto: só as tabelas escolhidas e as relações entre elas', () => {
    const text = toMermaid(shop(), [key('users'), key('checkouts')]);
    assert.ok(text.includes('users {') && text.includes('checkouts {'));
    assert.ok(!text.includes('products') && !text.includes('checkout_items'));
    assert.equal((text.match(/o\{/g) ?? []).length, 1);
  });

  it('nomes e tipos estranhos viram identificadores válidos; esquemas misturados qualificam a entidade com apelido', () => {
    const m = buildErdModel('x', [table('Meus Dados', [col('1a coluna', 'timestamp with time zone')], 's1'), table('Meus Dados', [col('x')], 's2')], []);
    const text = toMermaid(m);
    assert.ok(text.includes('s1_Meus_Dados["s1.Meus Dados"] {'), text);
    assert.ok(text.includes('s2_Meus_Dados["s2.Meus Dados"] {'));
    assert.ok(text.includes('timestamp_with_time_zone _1a_coluna'));
    // dois nomes que viram o mesmo identificador não colidem
    const dup = buildErdModel('x', [table('a-b'), table('a b')], []);
    const ids = [...toMermaid(dup).matchAll(/^    (\S+?)(?:\[.*?\])? \{/gm)].map((x) => x[1]);
    assert.equal(new Set(ids).size, 2, ids.join());
  });

  it('auto-relação e chave composta', () => {
    const m = buildErdModel('x', [table('arvore', [col('id', 'integer', { primaryKey: true }), col('pai_id', 'integer', { nullable: true })]), table('a_', [col('a', 'int', { primaryKey: true }), col('b', 'int', { primaryKey: true })]), table('d_', [col('a'), col('b')])], [fk('arvore', ['pai_id'], 'arvore'), fk('d_', ['a', 'b'], 'a_', ['a', 'b'], '')]);
    const text = toMermaid(m);
    assert.ok(text.includes('arvore |o..o{ arvore : "fk_arvore_arvore"'));
    assert.ok(text.includes('a_ ||..o{ d_ : "a,b"'), 'sem nome de restrição, o rótulo são as colunas');
  });
});

describe('DDL estrutural', () => {
  it('CREATE TABLE com tipos, NOT NULL, PK e FK; referenciadas antes de quem referencia; views ficam de fora', () => {
    const ddl = toDdl(shop(), undefined, pgQuote);
    assert.ok(ddl.startsWith('-- Structural DDL'));
    assert.ok(ddl.includes('CREATE TABLE "public"."users" (\n  "id" integer NOT NULL,\n  "name" character varying(60),\n  "saldo" numeric(10,2) NOT NULL,\n  PRIMARY KEY ("id")\n);'), ddl);
    assert.ok(ddl.includes('CONSTRAINT "fk_checkouts_users" FOREIGN KEY ("user_id") REFERENCES "public"."users" ("id")'));
    assert.ok(ddl.includes('PRIMARY KEY ("checkout_id", "linha")'));
    const pos = (n: string) => ddl.indexOf(`CREATE TABLE "public"."${n}"`);
    assert.ok(pos('users') < pos('checkouts') && pos('checkouts') < pos('checkout_items') && pos('products') < pos('checkout_items'), 'ordem de criação');
    assert.ok(ddl.includes('-- view public.vw_users (not included)'));
    assert.ok(!ddl.includes('CREATE VIEW'));
  });

  it('subconjunto: chave estrangeira para fora do conjunto é omitida com um aviso (e não quebra o SQL)', () => {
    const ddl = toDdl(shop(), [key('checkouts')], pgQuote);
    assert.ok(ddl.includes('CREATE TABLE "public"."checkouts"'));
    assert.ok(!ddl.includes('FOREIGN KEY'), 'o alvo (users) não está no conjunto');
    assert.ok(ddl.includes('-- foreign key omitted (target outside the set): checkouts(user_id) → public.users(id)'));
  });

  it('ciclo entre tabelas: CREATE TABLE de todas e as chaves que fecham o ciclo em ALTER TABLE no fim', () => {
    const m = buildErdModel('c', [table('a_', [col('id', 'int', { primaryKey: true }), col('b_id', 'int', { nullable: true })]), table('b_', [col('id', 'int', { primaryKey: true }), col('a_id', 'int', { nullable: true })])], [fk('a_', ['b_id'], 'b_'), fk('b_', ['a_id'], 'a_')]);
    const ddl = toDdl(m, undefined, pgQuote);
    assert.equal((ddl.match(/CREATE TABLE/g) ?? []).length, 2);
    assert.equal((ddl.match(/ALTER TABLE/g) ?? []).length, 1, ddl);
    assert.ok(ddl.lastIndexOf('ALTER TABLE') > ddl.lastIndexOf('CREATE TABLE'));
    // auto-relação fica na própria tabela
    const self = buildErdModel('c', [table('arvore', [col('id', 'int', { primaryKey: true }), col('pai_id', 'int', { nullable: true })])], [fk('arvore', ['pai_id'], 'arvore')]);
    const d2 = toDdl(self, undefined, pgQuote);
    assert.ok(d2.includes('REFERENCES "public"."arvore" ("id")') && !d2.includes('ALTER TABLE'));
  });

  it('usa só esquema.tabela (o banco do SQL Server sai) e a regra de aspas do banco', () => {
    const m = buildErdModel('x', [{ path: ['loja', 'dbo', 'cliente'], kind: 'table', columns: [col('id', 'int', { primaryKey: true })] }], []);
    const ddl = toDdl(m, undefined, (n) => `[${n}]`);
    assert.ok(ddl.includes('CREATE TABLE [dbo].[cliente] (\n  [id] int NOT NULL,\n  PRIMARY KEY ([id])\n);'), ddl);
    assert.ok(toDdl(m, undefined, (n) => '`' + n + '`').includes('`dbo`.`cliente`'));
  });

  it('tabela externa não vira CREATE; conjunto vazio avisa', () => {
    const m = buildErdModel('x', [table('pedido', [col('id', 'int', { primaryKey: true }), col('c', 'int')])], [{ name: 'f', from: ['public', 'pedido'], columns: ['c'], to: ['outro', 'cliente'], refColumns: ['id'] }]);
    const ddl = toDdl(m, undefined, pgQuote);
    assert.ok(ddl.includes('-- table from another schema outro.cliente (not included)'));
    assert.ok(ddl.includes('-- foreign key omitted'));
    assert.ok(toDdl(m, [key('nada')], pgQuote).includes('-- No tables in the set.'));
  });
});

describe('DDL completo: montagem do script', () => {
  type Part = import('../src/core/types').TableDdl;
  const parts = (entries: Array<[string, Part]>) => new Map(entries.map(([n, p]) => [key(n), p]));
  const opts = (kind = 'postgres', failed?: Map<string, string>) => ({ kind, quote: pgQuote, ...(failed ? { failed } : {}) });

  it('tabelas referenciadas antes de quem referencia, views depois das tabelas, "depois" (índices/FKs) no fim, terminador ;', () => {
    const text = composeDdl(
      shop(),
      undefined,
      parts([
        ['users', { create: 'CREATE TABLE "public"."users" (id int)', after: ['CREATE INDEX ix_users ON users (name)'] }],
        ['checkouts', { create: 'CREATE TABLE "public"."checkouts" (id int)', after: ['ALTER TABLE "public"."checkouts" ADD CONSTRAINT fk FOREIGN KEY (user_id) REFERENCES "public"."users" (id)'] }],
        ['checkout_items', { create: 'CREATE TABLE "public"."checkout_items" (id int)' }],
        ['products', { create: 'CREATE TABLE "public"."products" (id int)' }],
        ['vw_users', { create: 'CREATE VIEW "public"."vw_users" AS SELECT 1' }],
      ]),
      opts(),
    );
    const at = (s: string) => text.indexOf(s);
    assert.ok(at('"users" (id int);') < at('"checkouts" (id int);') && at('"checkouts" (id int);') < at('"checkout_items" (id int);'), 'ordem de criação');
    assert.ok(at('"products" (id int);') < at('"checkout_items" (id int);'));
    assert.ok(at('"checkout_items" (id int);') < at('CREATE VIEW'), 'views depois das tabelas');
    assert.ok(at('CREATE VIEW') < at('-- Indexes, foreign keys and comments'), 'o "depois" vem por último');
    assert.ok(at('CREATE INDEX ix_users ON users (name);') > at('-- Indexes, foreign keys'));
    assert.ok(text.endsWith(';\n'));
    assert.ok(text.startsWith('-- DDL generated from the database (postgres)'));
  });

  it('SQL Server separa os comandos com GO (CREATE VIEW precisa de lote próprio)', () => {
    const text = composeDdl(shop(), [key('users'), key('vw_users')], parts([['users', { create: 'CREATE TABLE [dbo].[users] (id int)' }], ['vw_users', { create: 'CREATE VIEW [dbo].[vw_users] AS SELECT 1' }]]), opts('mssql'));
    assert.ok(text.includes('CREATE TABLE [dbo].[users] (id int)\nGO\n'), text);
    assert.ok(text.includes('CREATE VIEW [dbo].[vw_users] AS SELECT 1\nGO'));
    assert.ok(!text.includes(';\n'), 'sem ponto e vírgula no SQL Server');
  });

  it('contexto (USE do MySQL) só repete quando muda; sequências/tipos de "antes" saem uma vez no topo', () => {
    const ctx = (db: string) => `USE \`${db}\``;
    const text = composeDdl(
      shop(),
      [key('users'), key('products'), key('checkouts')],
      parts([
        ['users', { context: ctx('loja'), before: ['CREATE SEQUENCE s1'], create: 'CREATE TABLE users (id int)' }],
        ['products', { context: ctx('loja'), before: ['CREATE SEQUENCE s1', 'CREATE SEQUENCE s2'], create: 'CREATE TABLE products (id int)' }],
        ['checkouts', { context: ctx('outra'), create: 'CREATE TABLE checkouts (id int)' }],
      ]),
      opts('mysql'),
    );
    assert.equal((text.match(/USE `loja`/g) ?? []).length, 1);
    assert.equal((text.match(/USE `outra`/g) ?? []).length, 1);
    assert.equal((text.match(/CREATE SEQUENCE s1/g) ?? []).length, 1);
    assert.ok(text.indexOf('CREATE SEQUENCE s2') < text.indexOf('USE `loja`'), 'sequências antes de tudo');
  });

  it('avisos do que o banco tem e o DDL não reproduz ficam no topo, com a tabela', () => {
    const text = composeDdl(shop(), [key('users')], parts([['users', { create: 'CREATE TABLE users (id int)', notes: ['2 triggers não incluídos'] }]]), opts());
    assert.ok(text.includes('-- Warning (public.users): 2 triggers não incluídos'));
    assert.ok(text.indexOf('-- Warning') < text.indexOf('CREATE TABLE'));
  });

  it('tabela que não deu para ler vira esqueleto estrutural, com o motivo no aviso; o resto sai normal', () => {
    const failed = new Map([[key('checkouts'), 'Já há uma consulta em execução']]);
    const text = composeDdl(shop(), [key('users'), key('checkouts')], parts([['users', { create: 'CREATE TABLE users (id int)' }]]), opts('postgres', failed));
    assert.ok(text.includes('-- Warning (public.checkouts): could not read it from the database (Já há uma consulta em execução); only the structural skeleton was produced.'));
    assert.ok(text.includes('CREATE TABLE "public"."checkouts"') && text.includes('PRIMARY KEY ("id")'));
    assert.ok(text.includes('CREATE TABLE users (id int);'));
    assert.ok(!text.includes('-- Structural DDL generated'), 'os cabeçalhos do esqueleto não se repetem no meio do script');
  });

  it('subconjunto e externas: só as tabelas pedidas; conjunto vazio avisa', () => {
    const m = buildErdModel('x', [table('pedido', [col('id', 'int', { primaryKey: true }), col('c', 'int')])], [{ name: 'f', from: ['public', 'pedido'], columns: ['c'], to: ['outro', 'cliente'], refColumns: ['id'] }]);
    const text = composeDdl(m, undefined, parts([['pedido', { create: 'CREATE TABLE pedido (id int)' }]]), opts());
    assert.ok(text.includes('CREATE TABLE pedido (id int);') && !text.includes('cliente'), 'a externa não vira CREATE');
    assert.ok(composeDdl(m, [key('nada')], new Map(), opts()).includes('No tables or views in the set.'));
  });

  it('ciclos entre tabelas não travam a ordenação', () => {
    const m = buildErdModel('c', [table('a_', [col('id', 'int', { primaryKey: true }), col('b_id', 'int', { nullable: true })]), table('b_', [col('id', 'int', { primaryKey: true }), col('a_id', 'int', { nullable: true })])], [fk('a_', ['b_id'], 'b_'), fk('b_', ['a_id'], 'a_')]);
    const text = composeDdl(m, undefined, parts([['a_', { create: 'CREATE TABLE a_ (id int)' }], ['b_', { create: 'CREATE TABLE b_ (id int)' }]]), opts());
    assert.equal((text.match(/CREATE TABLE/g) ?? []).length, 2);
  });
});

describe('DDL completo: partições, triggers e permissões na montagem', () => {
  type Part = import('../src/core/types').TableDdl;
  const parts = (entries: Array<[string, Part]>) => new Map(entries.map(([n, p]) => [key(n), p]));

  it('ordem das seções: tabelas, partições, índices/FKs/comentários, triggers e, por último, permissões', () => {
    const text = composeDdl(
      shop(),
      [key('users')],
      parts([
        [
          'users',
          {
            before: ['CREATE FUNCTION f() RETURNS trigger'],
            create: 'CREATE TABLE users (id int) PARTITION BY RANGE (id)',
            permissions: ['GRANT SELECT ON users TO leitor'],
            triggers: ['CREATE TRIGGER t BEFORE INSERT ON users EXECUTE FUNCTION f()'],
            after: ['CREATE INDEX ix ON users (id)'],
            partitions: ['CREATE TABLE users_1 PARTITION OF users FOR VALUES FROM (1) TO (9)'],
          },
        ],
      ]),
      { kind: 'postgres', quote: pgQuote },
    );
    const at = (s: string) => text.indexOf(s);
    assert.ok(at('CREATE FUNCTION f()') < at('CREATE TABLE users (id int)'), 'funções antes das tabelas');
    assert.ok(at('CREATE TABLE users (id int)') < at('-- Partitions') && at('-- Partitions') < at('CREATE TABLE users_1'));
    assert.ok(at('CREATE TABLE users_1') < at('-- Indexes, foreign keys and comments') && at('-- Indexes') < at('-- Triggers'));
    assert.ok(at('-- Triggers') < at('-- Permissions') && at('-- Permissions') < at('GRANT SELECT ON users TO leitor'));
    assert.ok(text.includes('-- Permissions (remove this section if the users/roles do not exist at the destination)'));
    assert.ok(text.endsWith('GRANT SELECT ON users TO leitor;\n'), 'as permissões são a última coisa do script');
  });

  it('sem triggers/partições/permissões nenhuma dessas seções aparece', () => {
    const text = composeDdl(shop(), [key('users')], parts([['users', { create: 'CREATE TABLE users (id int)' }]]), { kind: 'postgres', quote: pgQuote });
    for (const s of ['-- Partitions', '-- Triggers', '-- Permissions', '-- Indexes']) assert.ok(!text.includes(s), s);
  });

  it('MySQL: cada tabela volta ao próprio USE antes dos triggers e permissões (o contexto da última tabela não vale para todas)', () => {
    const text = composeDdl(
      shop(),
      [key('users'), key('products')],
      parts([
        ['users', { context: 'USE `a`', create: 'CREATE TABLE users (id int)', triggers: ['CREATE TRIGGER ta BEFORE INSERT ON users FOR EACH ROW SET NEW.id = 1'], permissions: ["GRANT SELECT ON `a`.`users` TO 'u'@'%'"] }],
        ['products', { context: 'USE `b`', create: 'CREATE TABLE products (id int)', triggers: ['CREATE TRIGGER tb BEFORE INSERT ON products FOR EACH ROW SET NEW.id = 1'], permissions: ["GRANT SELECT ON `b`.`products` TO 'u'@'%'"] }],
      ]),
      { kind: 'mysql', quote: pgQuote },
    );
    // as tabelas saem em ordem alfabética (products em b, depois users em a): cada seção volta ao contexto de cada tabela
    const trig = text.slice(text.indexOf('-- Triggers'), text.indexOf('-- Permissions'));
    assert.ok(trig.indexOf('USE `b`') < trig.indexOf('CREATE TRIGGER tb'), 'tb roda em b');
    assert.ok(trig.indexOf('USE `a`') > trig.indexOf('CREATE TRIGGER tb') && trig.indexOf('USE `a`') < trig.indexOf('CREATE TRIGGER ta'), 'ta roda em a');
    // depois do último trigger (em a), as permissões da primeira tabela (em b) precisam voltar a b
    const perm = text.slice(text.indexOf('-- Permissions'));
    assert.ok(perm.indexOf('USE `b`') >= 0 && perm.indexOf('USE `b`') < perm.indexOf('GRANT SELECT ON `b`'));
    assert.ok(perm.indexOf('USE `a`') > perm.indexOf('GRANT SELECT ON `b`') && perm.indexOf('USE `a`') < perm.indexOf('GRANT SELECT ON `a`'));
  });

  it('SQL Server: trigger e permissões saem em lotes próprios (GO), e CREATE TRIGGER fica sozinho no lote', () => {
    const text = composeDdl(
      shop(),
      [key('users')],
      parts([['users', { create: 'CREATE TABLE [dbo].[users] (id int)', triggers: ['CREATE TRIGGER dbo.t ON dbo.users AFTER INSERT AS BEGIN SELECT 1; END'], permissions: ['GRANT SELECT ON [dbo].[users] TO [leitor]'] }]]),
      { kind: 'mssql', quote: pgQuote },
    );
    assert.ok(text.includes('CREATE TRIGGER dbo.t ON dbo.users AFTER INSERT AS BEGIN SELECT 1; END\nGO\n'), text);
    assert.ok(text.includes('GRANT SELECT ON [dbo].[users] TO [leitor]\nGO'));
  });
});
