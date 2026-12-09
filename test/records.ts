// Editar dados no grid também no MongoDB e no Redis (npm run test:db sobe os contêineres): lê uma página, aplica as alterações pendentes
// (editar célula, inserir, excluir) e confere no servidor o TIPO que ficou gravado (ObjectId, data, Long, Decimal128, UUID...). Pulado se
// os contêineres não estiverem de pé.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ConnectionManager } from '../src/core/connections';
import type { RecordPage, RecordStore } from '../src/core/records';
import type { ChangeSet } from '../src/core/table';
import type { Driver, JsonValue, NodeRef } from '../src/core/types';
import { builtinFactories } from '../src/drivers';
import { MemoryStore, reachable } from './helpers';

const REDIS_PORT = Number(process.env.DBASER_TEST_REDIS_PORT ?? 56379);
const MONGO_PORT = Number(process.env.DBASER_TEST_MONGO_PORT ?? 57017);

const none: ChangeSet = { updates: [], inserts: [], deletes: [] };
const change = (c: Partial<ChangeSet>): ChangeSet => ({ ...none, ...c });
const req = (over: Partial<{ filter: string; sort: Array<{ column: string; desc: boolean }>; page: number; pageSize: number }> = {}) => ({ filter: '', sort: [], page: 0, pageSize: 50, ...over });
const col = (page: RecordPage, name: string) => page.columns.find((c) => c.name === name)!;
const cell = (page: RecordPage, row: number, name: string): JsonValue => page.rows[row]![page.columns.findIndex((c) => c.name === name)]!;

// ---------------------------------------------------------------------------------------------------------------------
// MongoDB
// ---------------------------------------------------------------------------------------------------------------------

describe('MongoDB: editar dados na grade', async () => {
  if (!(await reachable(MONGO_PORT))) {
    it(`pulado: MongoDB não responde na porta ${MONGO_PORT} (rode "npm run test:db")`, { skip: true }, () => undefined);
    return;
  }
  const mgr = new ConnectionManager(new MemoryStore(), builtinFactories);
  let d!: Driver;
  let store!: RecordStore;
  const uri = `mongodb://root:dbaser@127.0.0.1:${MONGO_PORT}/?authSource=admin&directConnection=true`;
  const pessoas: NodeRef = { kind: 'collection', path: ['dbaser_rec', 'pessoas'] };
  const idnum: NodeRef = { kind: 'collection', path: ['dbaser_rec', 'idnum'] };
  const view: NodeRef = { kind: 'view', path: ['dbaser_rec', 'v_pessoas'] };
  const q = async (js: string) => (await d.execute(js)).rows;
  const count = async (filter: string) => Number((await q(`db.getSiblingDB("dbaser_rec").pessoas.countDocuments(${filter})`))[0]![0]);
  const idOf = async (nome: string) => String((await q(`(await db.getSiblingDB("dbaser_rec").pessoas.findOne({ nome: ${JSON.stringify(nome)} }))._id`))[0]![0]);

  before(async () => {
    const id = (await mgr.add({ name: 'mongo', kind: 'mongodb', options: { database: 'dbaser_rec' }, secrets: { uri } })).id;
    d = await mgr.driver(id);
    store = d.records!;
    assert.ok(store, 'o driver do Mongo oferece a aba de dados');
    await d.execute('db.getSiblingDB("dbaser_rec").dropDatabase()');
    await d.execute(`db.getSiblingDB("dbaser_rec").pessoas.insertMany([
      { nome: "Ana", idade: 30, saldo: 10.5, ativo: true, criado: ISODate("2024-03-01T10:20:30Z"), ref: ObjectId("507f1f77bcf86cd799439011"), total: NumberLong("5"), preco: NumberDecimal("12.34"),
        tags: ["a", "b"], endereco: { rua: "X", cep: "70000", quando: ISODate("2020-01-01T00:00:00Z"), dono: ObjectId("507f1f77bcf86cd799439012") }, uid: UUID("a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11"), nada: null },
      { nome: "Bruno", idade: 41, ativo: false },
      { nome: "Carla", idade: 25, saldo: 3 }
    ])`);
    await d.execute('db.getSiblingDB("dbaser_rec").pessoas.insertMany(Array.from({ length: 120 }, (_, i) => ({ nome: "P" + String(i).padStart(3, "0"), idade: 20 + (i % 5), grupo: i % 3 })))');
    await d.execute('db.getSiblingDB("dbaser_rec").idnum.insertMany([{ _id: 1, v: "a" }, { _id: 2, v: "b" }, { _id: "x", v: "c" }])');
    await d.execute('db.getSiblingDB("dbaser_rec").createCollection("v_pessoas", { viewOn: "pessoas", pipeline: [{ $match: { idade: 30 } }] })');
  });
  after(async () => {
    try {
      await d.execute('db.getSiblingDB("dbaser_rec").dropDatabase()');
    } finally {
      await mgr.disposeAll();
    }
  });

  it('lê uma página: _id primeiro, campos de primeiro nível como colunas, tipos e famílias, objeto e lista como JSON', async () => {
    const p = await store.read(pessoas, req({ pageSize: 3 }));
    assert.equal(p.columns[0]!.name, '_id');
    assert.deepEqual(p.primaryKey, ['_id']);
    assert.deepEqual([col(p, '_id').pk, col(p, '_id').editable, col(p, '_id').auto], [true, false, true]);
    assert.deepEqual([col(p, 'nome').type, col(p, 'nome').family, col(p, 'nome').editable], ['string', 'text', true]);
    assert.deepEqual([col(p, 'idade').type, col(p, 'idade').family], ['int', 'int']);
    assert.deepEqual([col(p, 'saldo').type, col(p, 'saldo').family], ['number', 'float']); // 10.5 e 3
    assert.equal(col(p, 'ativo').family, 'bool');
    assert.deepEqual([col(p, 'total').type, col(p, 'total').family], ['long', 'int']);
    assert.deepEqual([col(p, 'preco').type, col(p, 'preco').family], ['decimal', 'decimal']);
    assert.equal(col(p, 'criado').type, 'date');
    assert.equal(col(p, 'ref').type, 'objectid');
    assert.equal(col(p, 'uid').type, 'uuid');
    assert.equal(col(p, 'tags').type, 'array');
    assert.equal(col(p, 'endereco').type, 'object');
    const ana = p.rows.findIndex((r) => r[p.columns.findIndex((c) => c.name === 'nome')] === 'Ana');
    assert.deepEqual(cell(p, ana, 'tags'), ['a', 'b']);
    assert.equal(cell(p, ana, 'criado'), '2024-03-01T10:20:30.000Z');
    assert.equal(cell(p, ana, 'ref'), '507f1f77bcf86cd799439011');
    assert.equal(cell(p, 0, 'nome'), 'Ana');
    assert.equal(cell(p, 1, 'saldo'), null, 'campo ausente aparece como NULL');
    assert.equal(p.hasNext, true);
  });

  it('páginas (50 por vez), ordenar por mais de uma coluna sem repetir nem pular documento, e filtrar com a sintaxe do shell', async () => {
    const all: string[] = [];
    for (let page = 0; ; page++) {
      const p = await store.read(pessoas, req({ page, sort: [{ column: 'idade', desc: true }] }));
      all.push(...p.rows.map((r) => String(r[p.columns.findIndex((c) => c.name === 'nome')])));
      if (!p.hasNext) break;
    }
    assert.equal(all.length, 123);
    assert.equal(new Set(all).size, 123, 'nenhum documento repetido entre as páginas');
    assert.equal(all[0], 'Bruno', 'idade 41 vem primeiro no desc');
    const f = await store.read(pessoas, req({ filter: '{ idade: { $gt: 28 } }' }));
    assert.deepEqual(f.rows.map((r) => r[f.columns.findIndex((c) => c.name === 'nome')]).sort(), ['Ana', 'Bruno']);
    const byDate = await store.read(pessoas, req({ filter: '{ criado: { $gte: ISODate("2024-01-01") } }' }));
    assert.equal(byDate.rows.length, 1);
    const byId = await store.read(pessoas, req({ filter: '{ _id: ObjectId("' + (await idOf('Ana')) + '") }' }));
    assert.equal(byId.rows.length, 1);
    const rx = await store.read(pessoas, req({ filter: '{ nome: /^Ana/ }' }));
    assert.equal(rx.rows.length, 1, 'expressão regular');
    const none = await store.read(pessoas, req({ filter: '{ nome: "ninguem" }' }));
    assert.equal(none.rows.length, 0);
    assert.ok(none.columns.some((c) => c.name === 'nome'), 'sem resultado ainda mostra as colunas (dá para inserir)');
    await assert.rejects(store.read(pessoas, req({ filter: '{ nome: ' })), /Invalid filter/);
    await assert.rejects(store.read(pessoas, req({ filter: '42' })), /MongoDB object/);
  });

  it('view é somente leitura (e lê)', async () => {
    const p = await store.read(view, req());
    assert.equal(p.rows.length, 1);
    assert.match(p.readOnlyReason ?? '', /read-only/);
    assert.ok(p.columns.every((c) => !c.editable));
    await assert.rejects(store.write(view, change({ deletes: [{ key: { _id: 'x' } }] })), /read-only/);
  });

  it('editar célula grava no TIPO que o campo já tem: texto, int, double, Long, Decimal128, bool, data, ObjectId', async () => {
    await store.read(pessoas, req({ pageSize: 3 })); // o tipo das colunas vem da última leitura
    const ana = await idOf('Ana');
    const r = await store.write(pessoas, change({
      updates: [{ key: { _id: ana }, set: { nome: 'Ana Maria', idade: '31', saldo: '11', total: '9223372036854775807', preco: '99.99', ativo: 'false', criado: '2025-01-02T03:04:05Z', ref: '507f1f77bcf86cd799439099' } }],
    }));
    assert.equal(r.changes, 1);
    assert.equal(await count('{ nome: "Ana Maria", idade: 31, ativo: false }'), 1);
    assert.equal(await count('{ _id: ObjectId("' + ana + '"), saldo: { $type: "double" }, total: { $type: "long" }, preco: { $type: "decimal" }, criado: { $type: "date" }, ref: { $type: "objectId" }, idade: { $type: "int" } }'), 1, 'tipos preservados');
    assert.equal(String((await q('(await db.getSiblingDB("dbaser_rec").pessoas.findOne({ nome: "Ana Maria" })).total'))[0]![0]), '9223372036854775807', 'Long no extremo sem perder precisão');
    assert.equal(await count('{ nome: "Ana Maria", ref: ObjectId("507f1f77bcf86cd799439099") }'), 1);
  });

  it('editar um objeto ou lista (JSON) mantém o tipo do que não mudou: ObjectId e data de dentro continuam ObjectId e data', async () => {
    const ana = await idOf('Ana Maria');
    const next = { rua: 'Y', cep: '71000', quando: '2020-01-01T00:00:00.000Z', dono: '507f1f77bcf86cd799439012' };
    await store.write(pessoas, change({ updates: [{ key: { _id: ana }, set: { endereco: JSON.stringify(next), tags: '["a","b","c"]' } }] }));
    assert.equal(await count('{ "endereco.rua": "Y", "endereco.dono": { $type: "objectId" }, "endereco.quando": { $type: "date" }, tags: { $size: 3 } }'), 1);
    // mudou o dono para outro ObjectId (como texto): continua ObjectId
    await store.write(pessoas, change({ updates: [{ key: { _id: ana }, set: { endereco: JSON.stringify({ ...next, dono: '507f1f77bcf86cd799439055' }) } }] }));
    assert.equal(await count('{ "endereco.dono": ObjectId("507f1f77bcf86cd799439055") }'), 1);
  });

  it('NULL, campo ausente que ganha valor, e UUID', async () => {
    const bruno = await idOf('Bruno');
    await store.write(pessoas, change({ updates: [{ key: { _id: bruno }, set: { idade: null, saldo: '7.25', email: 'b@x.com' } }] }));
    assert.equal(await count('{ nome: "Bruno", idade: null, saldo: 7.25, email: "b@x.com" }'), 1);
    await store.read(pessoas, req({ filter: '{ nome: "Ana Maria" }' }));
    const ana = await idOf('Ana Maria');
    await store.write(pessoas, change({ updates: [{ key: { _id: ana }, set: { uid: 'b0eebc99-9c0b-4ef8-bb6d-6bb9bd380a22' } }] }));
    assert.equal(await count('{ uid: UUID("b0eebc99-9c0b-4ef8-bb6d-6bb9bd380a22") }'), 1);
  });

  it('valor inválido ou documento que sumiu: recusa ANTES de gravar, e nada do mesmo conjunto é aplicado', async () => {
    await store.read(pessoas, req({ pageSize: 3 }));
    const ana = await idOf('Ana Maria');
    const carla = await idOf('Carla');
    for (const [set, re] of [
      [{ idade: 'abc' }, /idade.*whole number/],
      [{ criado: 'ontem' }, /criado.*invalid date/],
      [{ ref: 'xyz' }, /ref.*invalid ObjectId/],
      [{ ativo: 'talvez' }, /ativo.*true or false/],
      [{ tags: '{"nao": "lista"}' }, null],
      [{ endereco: '{quebrado' }, /endereco.*invalid JSON/],
      [{ _id: 'outro' }, /_id.*cannot be changed/],
      [{ 'a.b': 'x' }, /name the grid cannot write/],
    ] as Array<[Record<string, JsonValue>, RegExp | null]>) {
      if (re === null) continue; // objeto onde era lista é aceito (o Mongo não tem schema)
      await assert.rejects(store.write(pessoas, change({ updates: [{ key: { _id: carla }, set: { nome: 'NÃO DEVE GRAVAR' } }, { key: { _id: ana }, set }] })), re, JSON.stringify(set));
    }
    assert.equal(await count('{ nome: "NÃO DEVE GRAVAR" }'), 0, 'nada gravado');
    await assert.rejects(
      store.write(pessoas, change({ updates: [{ key: { _id: carla }, set: { nome: 'NÃO DEVE GRAVAR' } }, { key: { _id: '507f1f77bcf86cd7994390ff' }, set: { nome: 'x' } }] })),
      /no longer exists/,
    );
    assert.equal(await count('{ nome: "NÃO DEVE GRAVAR" }'), 0, 'o documento que sumiu cancela o conjunto inteiro');
  });

  it('inserir (com e sem _id) e excluir; _id repetido é recusado pelo servidor', async () => {
    await store.read(pessoas, req({ pageSize: 3 }));
    await store.write(pessoas, change({ inserts: [{ nome: 'Novo', idade: '50', ativo: 'true' }, { nome: 'Com Id', _id: '507f1f77bcf86cd7994390aa' }] }));
    assert.equal(await count('{ nome: "Novo", idade: 50, ativo: true }'), 1);
    assert.equal(await count('{ nome: "Com Id", _id: ObjectId("507f1f77bcf86cd7994390aa") }'), 1, 'o _id digitado vira ObjectId (o tipo da coluna)');
    await assert.rejects(store.write(pessoas, change({ inserts: [{ nome: 'Dup', _id: '507f1f77bcf86cd7994390aa' }] })), /duplicate key|E11000/i);
    await store.write(pessoas, change({ deletes: [{ key: { _id: await idOf('Novo') } }, { key: { _id: '507f1f77bcf86cd7994390aa' } }] }));
    assert.equal(await count('{ nome: { $in: ["Novo", "Com Id"] } }'), 0);
  });

  it('_id numérico e _id texto: o texto da grade vira o _id certo (e "1" é o número, não o texto)', async () => {
    const p = await store.read(idnum, req());
    assert.equal(col(p, '_id').type, 'mixed');
    await store.write(idnum, change({ updates: [{ key: { _id: 1 }, set: { v: 'A' } }, { key: { _id: 'x' }, set: { v: 'C' } }] }));
    assert.deepEqual((await q('(await db.getSiblingDB("dbaser_rec").idnum.find({}).sort({ _id: 1 }).toArray()).map(d => d.v)')).map((r) => r[r.length - 1]), ['A', 'b', 'C']);
    await store.write(idnum, change({ deletes: [{ key: { _id: '2' } }] }));
    assert.equal(Number((await q('db.getSiblingDB("dbaser_rec").idnum.countDocuments({})'))[0]![0]), 2);
  });

  it('o que foi gravado aparece na próxima leitura com o mesmo tipo (ida e volta)', async () => {
    const p = await store.read(pessoas, req({ filter: '{ nome: "Ana Maria" }' }));
    assert.equal(cell(p, 0, 'criado'), '2025-01-02T03:04:05.000Z');
    assert.equal(cell(p, 0, 'preco'), '99.99');
    assert.equal(col(p, 'preco').type, 'decimal');
    assert.equal(col(p, 'total').type, 'long');
    assert.equal(cell(p, 0, 'total'), '9223372036854775807');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Redis
// ---------------------------------------------------------------------------------------------------------------------

describe('Redis: editar dados na grade', async () => {
  if (!(await reachable(REDIS_PORT))) {
    it(`pulado: Redis não responde na porta ${REDIS_PORT} (rode "npm run test:db")`, { skip: true }, () => undefined);
    return;
  }
  const mgr = new ConnectionManager(new MemoryStore(), builtinFactories);
  let d!: Driver;
  let store!: RecordStore;
  const ref = (key: string): NodeRef => ({ kind: 'key', path: ['0', ...key.split(':')], copyText: key });
  const run = (cmd: string) => d.execute(cmd);
  const rows = async (cmd: string) => (await run(cmd)).rows;

  before(async () => {
    d = await mgr.driver((await mgr.add({ name: 'redis', kind: 'redis', options: { host: '127.0.0.1', port: String(REDIS_PORT), ssl: 'disable' }, secrets: { password: 'dbaser' } })).id);
    store = d.records!;
    assert.ok(store, 'o driver do Redis oferece a aba de dados');
    await run('DEL rec:str rec:hash rec:list rec:set rec:zset rec:stream rec:bin rec:big rec:nao');
    await run('SET rec:str ola');
    await run('EXPIRE rec:str 3600');
    await run('HSET rec:hash nome Ana idade 30 cidade "Sao Paulo"');
    await run('RPUSH rec:list a b c d e');
    await run('SADD rec:set x y z');
    await run('ZADD rec:zset 10 ana 20 bruno 30 carla');
    await run('XADD rec:stream 1-1 msg oi');
  });
  after(async () => {
    try {
      await run('DEL rec:str rec:hash rec:list rec:set rec:zset rec:stream rec:bin rec:big');
    } finally {
      await mgr.disposeAll();
    }
  });

  it('lê cada tipo como tabela: colunas, linhas, aviso com tipo, tamanho e TTL; stream e chave que não existe são somente leitura', async () => {
    const s = await store.read(ref('rec:str'), req());
    assert.deepEqual(s.columns.map((c) => c.name), ['value']);
    assert.deepEqual(s.rows, [['ola']]);
    assert.equal(s.canInsert, false);
    assert.equal(s.canDelete, false);
    assert.match(s.notice!, /^string · 1 element · TTL /);
    const h = await store.read(ref('rec:hash'), req());
    assert.deepEqual(h.columns.map((c) => [c.name, c.pk, c.editable]), [['field', true, true], ['value', false, true]]);
    assert.deepEqual(h.rows, [['cidade', 'Sao Paulo'], ['idade', '30'], ['nome', 'Ana']], 'ordenado pelo campo');
    assert.match(h.notice!, /^hash · 3 elements · no TTL/);
    const l = await store.read(ref('rec:list'), req());
    assert.deepEqual(l.columns.map((c) => [c.name, c.pk, c.editable, c.auto]), [['index', true, false, true], ['value', false, true, false]]);
    assert.deepEqual(l.rows, [[0, 'a'], [1, 'b'], [2, 'c'], [3, 'd'], [4, 'e']]);
    assert.deepEqual((await store.read(ref('rec:set'), req())).rows, [['x'], ['y'], ['z']]);
    const z = await store.read(ref('rec:zset'), req());
    assert.deepEqual(z.columns.map((c) => [c.name, c.family]), [['member', 'text'], ['score', 'float']]);
    assert.deepEqual(z.rows, [['ana', 10], ['bruno', 20], ['carla', 30]]);
    const st = await store.read(ref('rec:stream'), req());
    assert.match(st.readOnlyReason ?? '', /stream.*read-only/);
    assert.equal(st.canInsert, false);
    const nao = await store.read(ref('rec:nao'), req());
    assert.match(nao.readOnlyReason ?? '', /does not exist/);
  });

  it('filtro "contém", ordenar por coluna e paginar (hash com 120 campos)', async () => {
    for (let i = 0; i < 120; i += 20) await run(`HSET rec:big ${Array.from({ length: 20 }, (_, k) => `campo${String(i + k).padStart(3, '0')} v${i + k}`).join(' ')}`);
    const p0 = await store.read(ref('rec:big'), req({ pageSize: 50 }));
    assert.equal(p0.rows.length, 50);
    assert.equal(p0.hasNext, true);
    assert.equal((await store.read(ref('rec:big'), req({ pageSize: 50, page: 2 }))).rows.length, 20);
    const f = await store.read(ref('rec:big'), req({ filter: 'campo11', pageSize: 50 }));
    assert.equal(f.rows.length, 10);
    const desc = await store.read(ref('rec:big'), req({ sort: [{ column: 'field', desc: true }], pageSize: 3 }));
    assert.deepEqual(desc.rows.map((r) => r[0]), ['campo119', 'campo118', 'campo117']);
    await run('DEL rec:big');
  });

  it('chave com mais de 10 000 elementos: lê os primeiros 10 000 e avisa', async () => {
    const items = Array.from({ length: 10_500 }, (_, i) => 'm' + i);
    for (let i = 0; i < items.length; i += 1500) await run('SADD rec:enorme ' + items.slice(i, i + 1500).join(' '));
    const p = await store.read(ref('rec:enorme'), req({ pageSize: 20 }));
    assert.match(p.notice!, /10.500 elements.*only the first 10.000 were read/);
    assert.equal(p.rows.length, 20);
    assert.equal(p.hasNext, true);
    await run('DEL rec:enorme');
  });

  it('string: editar o valor mantém o TTL', async () => {
    await store.read(ref('rec:str'), req());
    await store.write(ref('rec:str'), change({ updates: [{ key: {}, set: { value: 'novo valor' } }] }));
    assert.deepEqual(await rows('GET rec:str'), [['novo valor']]);
    const ttl = Number((await rows('TTL rec:str'))[0]![0]);
    assert.ok(ttl > 3000 && ttl <= 3600, `TTL mantido (${ttl})`);
    await assert.rejects(store.write(ref('rec:str'), change({ inserts: [{ value: 'x' }] })), /single row/);
  });

  it('hash: editar valor, renomear campo, inserir e excluir', async () => {
    await store.read(ref('rec:hash'), req());
    await store.write(ref('rec:hash'), change({
      updates: [{ key: { field: 'idade' }, set: { value: '31' } }, { key: { field: 'cidade' }, set: { field: 'municipio' } }],
      inserts: [{ field: 'pais', value: 'BR' }],
      deletes: [{ key: { field: 'nome' } }],
    }));
    const h = await store.read(ref('rec:hash'), req());
    assert.deepEqual(h.rows, [['idade', '31'], ['municipio', 'Sao Paulo'], ['pais', 'BR']]);
    await store.read(ref('rec:hash'), req());
    await assert.rejects(store.write(ref('rec:hash'), change({ updates: [{ key: { field: 'idade' }, set: { field: 'pais' } }] })), /"pais" already exists/);
    await assert.rejects(store.write(ref('rec:hash'), change({ inserts: [{ field: '', value: 'x' }] })), /field name cannot be blank/);
  });

  it('lista: editar item, excluir por posição (vários de uma vez) e inserir no fim', async () => {
    await store.read(ref('rec:list'), req());
    await store.write(ref('rec:list'), change({
      updates: [{ key: { index: 1 }, set: { value: 'B' } }],
      deletes: [{ key: { index: 0 } }, { key: { index: 3 } }],
      inserts: [{ value: 'f' }],
    }));
    assert.deepEqual((await rows('LRANGE rec:list 0 -1')).map((r) => r[r.length - 1]), ['B', 'c', 'e', 'f']);
  });

  it('conjunto: renomear, inserir, excluir e recusar duplicado', async () => {
    await store.read(ref('rec:set'), req());
    await store.write(ref('rec:set'), change({ updates: [{ key: { member: 'x' }, set: { member: 'xx' } }], inserts: [{ member: 'w' }], deletes: [{ key: { member: 'z' } }] }));
    assert.deepEqual((await rows('SMEMBERS rec:set')).map((r) => r[r.length - 1]).sort(), ['w', 'xx', 'y']);
    await store.read(ref('rec:set'), req());
    await assert.rejects(store.write(ref('rec:set'), change({ inserts: [{ member: 'y' }] })), /"y" already exists/);
  });

  it('conjunto ordenado: editar pontuação, renomear mantendo a pontuação, inserir (pontuação padrão 0) e excluir', async () => {
    await store.read(ref('rec:zset'), req());
    await store.write(ref('rec:zset'), change({
      updates: [{ key: { member: 'ana' }, set: { score: '15.5' } }, { key: { member: 'bruno' }, set: { member: 'bruna' } }],
      inserts: [{ member: 'dora', score: '' }],
      deletes: [{ key: { member: 'carla' } }],
    }));
    const z = await store.read(ref('rec:zset'), req());
    assert.deepEqual(z.rows, [['dora', 0], ['ana', 15.5], ['bruna', 20]]);
    await store.read(ref('rec:zset'), req());
    await assert.rejects(store.write(ref('rec:zset'), change({ updates: [{ key: { member: 'ana' }, set: { score: 'muito' } }] })), /score must be a number/);
  });

  it('se outra sessão mexeu no item desde a leitura, a gravação é recusada e nada é aplicado', async () => {
    await run('RPUSH rec:list q');
    await store.read(ref('rec:list'), req());
    await run('LSET rec:list 0 mudou-la-fora'); // outro cliente altera o item 0
    await assert.rejects(store.write(ref('rec:list'), change({ updates: [{ key: { index: 0 }, set: { value: 'meu' } }, { key: { index: 1 }, set: { value: 'meu2' } }] })), /position 0 was changed/);
    assert.deepEqual((await rows('LRANGE rec:list 0 1')).map((r) => r[r.length - 1]), ['mudou-la-fora', 'c'], 'nada aplicado');
    await store.read(ref('rec:hash'), req());
    await run('HSET rec:hash idade 99');
    await assert.rejects(store.write(ref('rec:hash'), change({ updates: [{ key: { field: 'idade' }, set: { value: '1' } }] })), /"idade" was changed/);
    await store.read(ref('rec:hash'), req());
    await run('DEL rec:hash');
    await assert.rejects(store.write(ref('rec:hash'), change({ updates: [{ key: { field: 'idade' }, set: { value: '1' } }] })), /removed/);
  });

  it('valores binários desligam a edição (para não corromper) e a chave sem nada mostra o aviso', async () => {
    await d.execute('SET rec:bin "abc"');
    // grava bytes que não são UTF-8 direto pelo cliente
    const raw = new (require('ioredis'))({ host: '127.0.0.1', port: REDIS_PORT, password: 'dbaser' });
    await raw.set('rec:bin', Buffer.from([0xff, 0xfe, 0x00, 0x80]));
    raw.disconnect();
    const p = await store.read(ref('rec:bin'), req());
    assert.match(p.readOnlyReason ?? '', /binary/);
    assert.ok(p.columns.every((c) => !c.editable));
    await run('DEL rec:bin');
  });
});
