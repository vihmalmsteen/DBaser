// Redis e MongoDB reais (npm run test:db sobe os contêineres). Pulado se não estiverem de pé.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { hintsFor, SchemaCatalog } from '../src/core/catalog';
import { analyzeMongo, suggestMongo } from '../src/core/completionNosql';
import { ConnectionManager } from '../src/core/connections';
import { splitStatements } from '../src/core/sql';
import type { Driver, QueryResult, TreeNode } from '../src/core/types';
import { builtinFactories } from '../src/drivers';
import { MemoryStore, reachable } from './helpers';

const REDIS_PORT = Number(process.env.DBASER_TEST_REDIS_PORT ?? 56379);
const MONGO_PORT = Number(process.env.DBASER_TEST_MONGO_PORT ?? 57017);

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const names = (nodes: TreeNode[]) => nodes.map((n) => n.label);

/** Executa o texto como o editor faria: divide pelo modo do driver e roda em sequência; devolve o último resultado. */
async function script(d: Driver, text: string, maxRows?: number): Promise<QueryResult> {
  let last: QueryResult | undefined;
  for (const s of splitStatements(text, d.splitOptions)) last = await d.execute(s.text, { maxRows });
  assert.ok(last, 'nada executado');
  return last;
}

describe('Redis (contrato do driver)', async () => {
  if (!(await reachable(REDIS_PORT))) {
    it(`pulado: Redis não responde na porta ${REDIS_PORT} (rode "npm run test:db")`, { skip: true }, () => undefined);
    return;
  }
  const options = { host: '127.0.0.1', port: String(REDIS_PORT), ssl: 'disable' };
  const mgr = new ConnectionManager(new MemoryStore(), builtinFactories);
  let id = '';
  let d!: Driver;
  const run = (cmd: string, max?: number) => d.execute(cmd, { maxRows: max });

  before(async () => {
    id = (await mgr.add({ name: 'redis', kind: 'redis', options, secrets: { password: 'dbaser' } })).id;
    d = await mgr.driver(id);
    await run('FLUSHALL');
    for (const c of [
      'SET user:1:name Ana', 'SET user:2:name "Bruno da Silva"', 'HSET user:1 nome Ana idade 30', 'RPUSH fila a b c', 'SADD tags x y z',
      'ZADD rank 10 ana 20 bruno', 'XADD log 1-1 msg oi', 'SET solto 1', 'EXPIRE solto 3600', 'SET ok_valor OK',
      'SET "we*ird:1" a', 'SET weXird:2 b', 'SET :vazio x',
    ]) await run(c);
  });
  after(async () => {
    try {
      await run('FLUSHALL');
    } finally {
      await mgr.disposeAll();
    }
  });

  it('comandos: status, texto, nil, inteiro, hash, zset com scores, lista, INFO', async () => {
    assert.equal((await run('SET a 1')).message, 'OK');
    assert.deepEqual((await run('GET user:1:name')).rows, [['Ana']]);
    assert.deepEqual((await run('GET ok_valor')).rows, [['OK']]); // "OK" como valor não vira status
    assert.deepEqual((await run('GET nao_existe')).rows, [[null]]);
    assert.deepEqual((await run('INCR contador')).rows, [[1]]);
    assert.deepEqual((await run('HGETALL user:1')).rows, [['nome', 'Ana'], ['idade', '30']]);
    assert.deepEqual((await run('ZRANGE rank 0 -1 WITHSCORES')).columns.map((c) => c.name), ['member', 'score']);
    assert.deepEqual((await run('LRANGE fila 0 -1')).rows, [[1, 'a'], [2, 'b'], [3, 'c']]);
    assert.deepEqual((await run('MGET user:1:name nope')).rows, [[1, 'Ana'], [2, null]]);
    const info = await run('INFO server');
    assert.ok(info.rows.some((r) => r[1] === 'redis_version'));
  });

  it('aspas, escapes e erros do servidor', async () => {
    await run('SET "chave com espaço" "linha1\\nlinha2"');
    assert.deepEqual((await run('GET "chave com espaço"')).rows, [['linha1\nlinha2']]);
    await assert.rejects(run('FOO bar'), /unknown command/i);
    await assert.rejects(run('GET'), /wrong number of arguments/i);
    await assert.rejects(run('SET k "aberta'), /Unclosed double quotes/);
    await assert.rejects(run('SUBSCRIBE canal'), /not supported/);
    await assert.rejects(run(''), /Empty command/);
  });

  it('limite de linhas', async () => {
    await run('DEL grande');
    await d.execute('EVAL "for i=1,5000 do redis.call(\'RPUSH\', KEYS[1], i) end" 1 grande');
    const r = await run('LRANGE grande 0 -1', 100);
    assert.deepEqual([r.rowCount, r.truncated], [100, true]);
    assert.deepEqual([(await run('LRANGE grande 0 99', 100)).truncated], [false]);
  });

  it('árvore: bancos, pastas por ":" e chaves com tipo e TTL', async () => {
    const root = await d.children();
    assert.deepEqual(root.map((n) => [n.label, n.ref.kind]), [['db0', 'database']]);
    assert.match(root[0]!.description!, /^\d+ keys?$/);
    const level1 = await d.children(root[0]!.ref);
    const folders = level1.filter((n) => n.ref.kind === 'folder');
    assert.deepEqual(names(folders), ['(empty)', 'user', 'we*ird', 'weXird']);
    const leaves = level1.filter((n) => n.ref.kind === 'key');
    const byLabel = Object.fromEntries(leaves.map((n) => [n.label, n]));
    assert.equal(byLabel.fila!.description, 'list');
    assert.equal(byLabel.rank!.description, 'zset');
    assert.equal(byLabel.log!.description, 'stream');
    assert.match(byLabel.solto!.description!, /^string · (60min|59min|1h)$/); // tem TTL de 1h
    assert.equal(byLabel.fila!.ref.copyText, 'fila');
    // pasta → chaves dentro
    const user = await d.children(folders.find((f) => f.label === 'user')!.ref);
    assert.deepEqual(user.map((n) => [n.label, n.ref.kind]), [['1', 'folder'], ['2', 'folder'], ['1', 'key']]);
    const hash = user.find((n) => n.ref.kind === 'key')!;
    assert.equal(hash.ref.copyText, 'user:1');
    assert.equal(hash.description, 'hash');
  });

  it('curingas no nome da chave não vazam na expansão (glob escapado)', async () => {
    const root = await d.children();
    const level1 = await d.children(root[0]!.ref);
    const weird = await d.children(level1.find((n) => n.label === 'we*ird')!.ref);
    assert.deepEqual(names(weird), ['1']); // só we*ird:1, não weXird:2
    assert.equal(weird[0]!.ref.copyText, 'we*ird:1');
  });

  it('prévia de cada tipo de chave roda e devolve dados', async () => {
    const root = await d.children();
    const level1 = await d.children(root[0]!.ref);
    for (const [key, expectCols] of [['rank', ['member', 'score']], ['fila', ['#', 'value']], ['log', ['#', 'value']], ['solto', ['value']]] as const) {
      const node = level1.find((n) => n.label === key)!;
      const sql = await d.previewQuery!(node.ref, 10);
      assert.match(sql, /^SELECT 0\n/);
      const r = await script(d, sql);
      assert.deepEqual(r.columns.map((c) => c.name), expectCols, key);
      assert.ok(r.rowCount >= 1, key);
    }
    // sem o tipo no nó (muitas chaves na pasta), o tipo é consultado na hora
    const hash = await d.previewQuery!({ kind: 'key', path: ['0', 'user:1'] }, 10);
    assert.equal(hash, 'SELECT 0\nHSCAN user:1 0 COUNT 10');
    assert.deepEqual((await script(d, hash)).rows, [['nome', 'Ana'], ['idade', '30']]);
  });

  it('SELECT na conexão de consultas não bagunça a árvore, e a prévia leva o SELECT do banco do nó', async () => {
    await run('SELECT 2');
    await run('SET so_no_db2 1');
    const root = await d.children(); // a árvore usa conexões próprias
    assert.deepEqual(names(root), ['db0', 'db2']);
    const db2 = await d.children(root[1]!.ref);
    assert.deepEqual(names(db2), ['so_no_db2']);
    assert.deepEqual((await script(d, await d.previewQuery!(db2[0]!.ref, 10))).rows, [['1']]);
    await run('SELECT 0'); // a prévia acima tinha trocado para o db2: volta
    await run('SELECT 2');
    await run('DEL so_no_db2');
    await run('SELECT 0');
  });

  it('pasta com mais de 10.000 chaves: lê o teto e avisa', async () => {
    await d.execute('EVAL "for i=1,12000 do redis.call(\'SET\', \'bulk:\' .. i, i) end" 0');
    const root = await d.children();
    const bulk = (await d.children(root[0]!.ref)).find((n) => n.label === 'bulk')!;
    const kids = await d.children(bulk.ref);
    assert.ok(kids.length >= 10_000 && kids.length <= 11_100, `filhos: ${kids.length}`);
    assert.match(kids[kids.length - 1]!.label, /^…/);
    assert.equal(kids[0]!.description, undefined); // acima de 300 folhas não busca tipo/TTL (custaria 2 comandos por chave)
  });

  it('cancelar derruba um BLPOP bloqueado; o gerenciador reconecta sozinho', async () => {
    const long = run('BLPOP fila_vazia 30');
    const t0 = Date.now();
    setTimeout(() => void d.cancel?.(), 400);
    await assert.rejects(long, /Query canceled\./);
    assert.ok(Date.now() - t0 < 5000);
    assert.equal(d.isAlive?.(), false);
    const again = await mgr.driver(id);
    assert.notEqual(again, d);
    d = again;
    assert.deepEqual((await run('GET user:1:name')).rows, [['Ana']]);
  });

  it('reconecta quando o servidor mata a conexão (CLIENT KILL)', async () => {
    const myId = String((await run('CLIENT ID')).rows[0]![0]);
    const admin = builtinFactories.find((f) => f.kind === 'redis')!.create({ id: 'a', name: 'a', kind: 'redis', options }, { password: 'dbaser' });
    await admin.connect();
    await admin.execute(`CLIENT KILL ID ${myId}`);
    await admin.disconnect();
    const deadline = Date.now() + 5000;
    while (d.isAlive?.() && Date.now() < deadline) await wait(50);
    assert.equal(d.isAlive?.(), false);
    d = await mgr.driver(id);
    assert.equal(Number((await run('DBSIZE')).rows[0]![0]) > 0, true);
  });

  it('autenticação: senha errada e sem senha falham com a mensagem do servidor', async () => {
    const bad = await mgr.add({ name: 'ruim', kind: 'redis', options, secrets: { password: 'errada' } });
    await assert.rejects(mgr.driver(bad.id), /WRONGPASS|invalid username-password/i);
    const none = await mgr.add({ name: 'sem', kind: 'redis', options, secrets: {} });
    await assert.rejects(mgr.driver(none.id), /NOAUTH|Authentication required/i);
  });

  it('servidor inalcançável falha rápido', async () => {
    const off = await mgr.add({ name: 'fora', kind: 'redis', options: { ...options, port: '1' }, secrets: {} });
    const t0 = Date.now();
    await assert.rejects(mgr.driver(off.id), /./);
    assert.ok(Date.now() - t0 < 15_000);
  });
});

describe('MongoDB (contrato do driver)', async () => {
  if (!(await reachable(MONGO_PORT))) {
    it(`pulado: MongoDB não responde na porta ${MONGO_PORT} (rode "npm run test:db")`, { skip: true }, () => undefined);
    return;
  }
  const uri = `mongodb://root:dbaser@127.0.0.1:${MONGO_PORT}/?authSource=admin&directConnection=true`;
  const mgr = new ConnectionManager(new MemoryStore(), builtinFactories);
  let id = '';
  let d!: Driver;
  const run = (code: string, max?: number) => d.execute(code, { maxRows: max });
  const col = (r: QueryResult, name: string, row = 0) => r.rows[row]![r.columns.findIndex((c) => c.name === name)];

  before(async () => {
    id = (await mgr.add({ name: 'mongo', kind: 'mongodb', options: { database: 'dbaser_t' }, secrets: { uri } })).id;
    d = await mgr.driver(id);
    await run('db.dropDatabase()');
    await run(`db.cliente.insertMany([
      { _id: ObjectId('65f000000000000000000001'), nome: 'Ana', idade: 30, nasc: ISODate('1994-05-17T00:00:00Z'), tags: ['a', 'b'], end: { cidade: 'SP', cep: '01000' }, saldo: NumberDecimal('10.50'), grande: NumberLong('9007199254740993') },
      { _id: ObjectId('65f000000000000000000002'), nome: 'Bruno', idade: 25.5, ativo: true },
      { _id: ObjectId('65f000000000000000000003'), nome: 'Carla', idade: 41 },
    ])`);
    await run('db.pedido.insertMany([{ cliente: "Ana", total: 50 }, { cliente: "Ana", total: 500 }, { cliente: "Bruno", total: 20 }])');
    await run('db.createCollection("grandes", { viewOn: "pedido", pipeline: [{ $match: { total: { $gt: 100 } } }] })');
  });
  after(async () => {
    try {
      await run('db.dropDatabase()');
    } finally {
      await mgr.disposeAll();
    }
  });

  it('árvore: bancos → coleções/views → campos amostrados com tipos', async () => {
    const root = await d.children();
    assert.ok(names(root).includes('dbaser_t'));
    assert.ok(!names(root).some((n) => ['admin', 'local', 'config'].includes(n)));
    const db = root.find((n) => n.label === 'dbaser_t')!;
    const cols = await d.children(db.ref);
    assert.deepEqual(cols.map((c) => [c.label, c.ref.kind]), [['cliente', 'collection'], ['grandes', 'view'], ['pedido', 'collection']]); // sem system.views
    const fields = await d.children(cols[0]!.ref);
    assert.deepEqual(names(fields)[0], '_id');
    const byName = Object.fromEntries(fields.map((f) => [f.label, f.description]));
    assert.equal(byName._id, 'objectid');
    assert.equal(byName.nome, 'string');
    assert.match(byName.idade!, /int.*double|double.*int/);
    assert.equal(byName.nasc, 'date');
    assert.equal(byName.grande, 'long');
    assert.equal(byName.saldo, 'decimal');
  });

  it('árvore em detalhe: bancos do sistema (admin, config, local) e coleções system.* no fim, marcados; o catálogo plano continua sem eles; só leitura na grade', async () => {
    const root = await d.browse!();
    const system = root.filter((n) => n.description === 'system');
    assert.ok(system.length >= 2 && system.every((n) => ['admin', 'config', 'local'].includes(n.label)), JSON.stringify(names(root)));
    assert.deepEqual(names(root).slice(-system.length), names(system), 'no fim');
    assert.deepEqual(names(root).slice(0, -system.length), names(await d.children()), 'o resto é o catálogo plano');
    const admin = await d.browse!(root.find((n) => n.label === 'admin')!.ref);
    const version = admin.find((n) => n.label === 'system.version');
    assert.ok(version, JSON.stringify(names(admin)));
    assert.equal(version!.description, 'system');
    const mine = await d.browse!(root.find((n) => n.label === 'dbaser_t')!.ref);
    assert.deepEqual(mine.map((c) => [c.label, c.description ?? '']), [['cliente', ''], ['grandes', ''], ['pedido', ''], ['system.views', 'system']]);
    const page = await d.records!.read(version!.ref, { filter: '', sort: [], page: 0, pageSize: 10 });
    assert.match(page.readOnlyReason!, /System objects are read-only/);
    await assert.rejects(d.records!.write(version!.ref, { updates: [], inserts: [{ x: '1' }], deletes: [] }), /System objects are read-only/);
    assert.equal((await d.records!.read(mine[0]!.ref, { filter: '', sort: [], page: 0, pageSize: 10 })).readOnlyReason, undefined);
  });

  it('find com sort/limit/projeção, findOne, count, distinct, aggregate', async () => {
    const r = await run('db.cliente.find({}).sort({ nome: -1 }).limit(2)');
    assert.deepEqual(r.rows.map((row) => row[r.columns.findIndex((c) => c.name === 'nome')]), ['Carla', 'Bruno']);
    assert.deepEqual((await run('db.cliente.find({ idade: { $gt: 26 } }, { nome: 1, _id: 0 }).sort({ nome: 1 })')).rows, [['Ana'], ['Carla']]);
    assert.equal(col(await run('db.cliente.findOne({ nome: "Ana" })'), 'idade'), 30);
    assert.deepEqual((await run('db.cliente.countDocuments({})')).rows, [[3]]);
    assert.deepEqual((await run('db.cliente.distinct("nome")')).rows, [[1, 'Ana'], [2, 'Bruno'], [3, 'Carla']]);
    const agg = await run('db.pedido.aggregate([{ $group: { _id: "$cliente", total: { $sum: "$total" } } }, { $sort: { _id: 1 } }])');
    assert.deepEqual(agg.rows, [['Ana', 550], ['Bruno', 20]]);
    assert.deepEqual((await run('db.grandes.find({}, { _id: 0, total: 1 })')).rows, [[500]]); // a view
  });

  it('tipos BSON: ObjectId/Date/Long/Decimal128 legíveis e sem perda, aninhados como JSON', async () => {
    const r = await run('db.cliente.findOne({ nome: "Ana" })');
    assert.equal(col(r, '_id'), '65f000000000000000000001');
    assert.equal(col(r, 'nasc'), '1994-05-17T00:00:00.000Z');
    assert.equal(col(r, 'saldo'), '10.50');
    assert.equal(col(r, 'grande'), '9007199254740993');
    assert.deepEqual(col(r, 'end'), { cidade: 'SP', cep: '01000' });
    assert.deepEqual(col(r, 'tags'), ['a', 'b']);
    JSON.stringify(r);
  });

  it('filtros com ObjectId(), ISODate() e regex funcionam (valores criados dentro do contexto isolado)', async () => {
    assert.equal(col(await run('db.cliente.find({ _id: ObjectId("65f000000000000000000002") })'), 'nome'), 'Bruno');
    assert.deepEqual((await run('db.cliente.find({ nasc: { $lt: ISODate("2000-01-01") } }, { nome: 1, _id: 0 })')).rows, [['Ana']]);
    assert.deepEqual((await run('db.cliente.find({ nome: /^b/i }, { nome: 1, _id: 0 })')).rows, [['Bruno']]);
    assert.deepEqual((await run('db.cliente.find({ _id: { $in: [ObjectId("65f000000000000000000001"), ObjectId("65f000000000000000000003")] } }, { nome: 1, _id: 0 }).sort({ nome: 1 })')).rows, [['Ana'], ['Carla']]);
  });

  it('escrita: insert, update, delete devolvem as contagens', async () => {
    const ins = await run('db.tmp.insertOne({ x: 1 })');
    assert.equal(col(ins, 'acknowledged'), true);
    assert.equal(col(await run('db.tmp.updateMany({}, { $set: { x: 2 } })'), 'modifiedCount'), 1);
    assert.equal(col(await run('db.tmp.deleteMany({})'), 'deletedCount'), 1);
    await run('db.tmp.drop()');
  });

  it('script com vários comandos: await no meio, valor da última expressão', async () => {
    const r = await run('const ana = await db.cliente.findOne({ nome: "Ana" });\nconst total = await db.pedido.countDocuments({ cliente: ana.nome });\n({ nome: ana.nome, pedidos: total })');
    assert.deepEqual([col(r, 'nome'), col(r, 'pedidos')], ['Ana', 2]);
    const cur = await run('const min = 26;\ndb.cliente.find({ idade: { $gte: min } }, { nome: 1, _id: 0 }).sort({ nome: 1 })');
    assert.deepEqual(cur.rows, [['Ana'], ['Carla']]);
  });

  it('use / show collections / show dbs / getSiblingDB', async () => {
    assert.deepEqual((await run('show collections')).rows.map((r) => r[1]), ['cliente', 'grandes', 'pedido', 'system.views']);
    assert.ok((await run('show dbs')).rows.some((r) => r[0] === 'dbaser_t'));
    assert.deepEqual((await run('use dbaser_t\ndb.getName()')).rows, [['dbaser_t']]);
    assert.deepEqual((await run('db.getSiblingDB("dbaser_t").cliente.countDocuments({})')).rows, [[3]]);
    assert.deepEqual((await run('db["cliente"].countDocuments({})')).rows, [[3]]);
  });

  it('erros: sintaxe, operador inválido, método inexistente', async () => {
    await assert.rejects(run('db.cliente.find({'), /Syntax error/);
    await assert.rejects(run('db.cliente.find({ $bad: 1 })'), /unknown top level operator/);
    await assert.rejects(run('db.cliente.find().foo()'), /foo is not a function/);
    await assert.rejects(run('db.cliente.finnd()'), /not a function/);
  });

  // Atenção: eval/new Function abaixo são TEXTO enviado ao shell para provar que ele os bloqueia — não executam no host.
  // É proteção contra acidentes, NÃO barreira de segurança (ver mongoShell.ts): scripts de origem desconhecida não devem rodar.
  it('proteção contra acidentes: sem process, require nem eval', async () => {
    await assert.rejects(run('process.exit(1)'), /process is not defined/);
    await assert.rejects(run('require("fs")'), /require is not defined/);
    await assert.rejects(run('eval("1+1")'), /Code generation from strings disallowed/);
    await assert.rejects(run('new Function("return 1")()'), /Code generation from strings disallowed/);
  });

  it('limite de linhas: o cursor lê max+1 e para; toArray() do usuário tem teto de segurança', async () => {
    await run('db.big.insertMany(Array.from({ length: 30000 }, (_, i) => ({ i })))');
    const t0 = Date.now();
    const a = await run('db.big.find({}).sort({ i: 1 })', 100);
    assert.deepEqual([a.rowCount, a.truncated], [100, true]);
    assert.ok(Date.now() - t0 < 5000);
    const b = await run('db.big.find({}).limit(100)', 100);
    assert.deepEqual([b.rowCount, b.truncated], [100, false]);
    const c = await run('db.big.find({}).toArray()', 100); // toArray explícito: lê tudo (até o teto) e depois limita a exibição
    assert.deepEqual([c.rowCount, c.truncated], [100, true]);
    await run('db.big.insertMany(Array.from({ length: 80000 }, (_, i) => ({ i })))');
    await assert.rejects(run('db.big.find({}).toArray()'), /toArray\(\) went over 100,000 documents/);
    await run('db.big.drop()');
  });

  it('cancelar interrompe a operação no servidor e a conexão segue utilizável', async () => {
    const long = run('db.cliente.find({ $where: "sleep(20000) || true" })');
    const t0 = Date.now();
    setTimeout(() => void d.cancel?.(), 500);
    await assert.rejects(long, /Query canceled\./);
    assert.ok(Date.now() - t0 < 6000, `demorou ${Date.now() - t0} ms`);
    assert.deepEqual((await run('db.cliente.countDocuments({})')).rows, [[3]]);
  });

  it('prévia da coleção executa pelo fluxo do editor (blocos)', async () => {
    const root = await d.children();
    const cols = await d.children(root.find((n) => n.label === 'dbaser_t')!.ref);
    const sql = d.previewQuery!(cols[0]!.ref, 2) as string;
    assert.equal(sql, 'db.getSiblingDB("dbaser_t").getCollection("cliente").find({}).limit(2)');
    assert.equal((await script(d, sql)).rowCount, 2);
    // duas consultas separadas por linha em branco: cada bloco é independente
    const parts = splitStatements('db.cliente.countDocuments({})\n\ndb.pedido.countDocuments({})', d.splitOptions);
    assert.equal(parts.length, 2);
  });

  it('autocomplete: coleções do banco padrão e campos amostrados, também de outro banco', async () => {
    const catalog = new SchemaCatalog(d, { hints: hintsFor(mgr.get(id)!) });
    const at = (text: string) => analyzeMongo(text.replace('|', ''), text.indexOf('|'));
    const labels = async (text: string) => (await suggestMongo(at(text), catalog)).map((i) => i.label);
    const collections = await labels('db.|');
    assert.deepEqual(collections.slice(0, 3), ['cliente', 'grandes', 'pedido']);
    const fields = await labels('db.cliente.find({ | })');
    for (const f of ['_id', 'nome', 'idade', 'tags', 'end', '$gt']) assert.ok(fields.includes(f), 'faltou ' + f);
    assert.deepEqual((await labels('db.pedido.aggregate([ { $match: { | } } ])')).slice(0, 2), ['_id', 'cliente']);
    assert.deepEqual((await labels('db.getSiblingDB("dbaser_t").pedido.find({ | })')).slice(0, 2), ['_id', 'cliente']);
    assert.deepEqual((await labels('db.getSiblingDB("dbaser_t").|')).slice(0, 3), ['cliente', 'grandes', 'pedido']);
    assert.deepEqual(await labels('db.coleção_que_nao_existe.find({ | })'), (await labels('db.x.find({ | })')).filter((l) => l.startsWith('$')));
  });

  it('autenticação: senha errada falha ao conectar; sem string de conexão também', async () => {
    const bad = await mgr.add({ name: 'ruim', kind: 'mongodb', options: {}, secrets: { uri: uri.replace('root:dbaser', 'root:errada') } });
    await assert.rejects(mgr.driver(bad.id), /Authentication failed|auth/i);
    const none = await mgr.add({ name: 'vazia', kind: 'mongodb', options: {}, secrets: {} });
    await assert.rejects(mgr.driver(none.id), /connection string/);
  });
});
