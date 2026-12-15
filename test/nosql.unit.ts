// Partes puras dos drivers Redis e MongoDB (sem servidor): tokenização de comandos, formato das respostas, valores BSON.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { splitStatements, statementAt } from '../src/core/sql';
import { prepareScript } from '../src/drivers/mongoShell';
import { docsToResult, toDisplay, typeOfValue, valueToResult } from '../src/drivers/mongoValues';
import { escapeGlob, formatTtl, parseKeyspace, previewCommand, quoteArg, shapeReply, splitArgs } from '../src/drivers/redisCommands';

describe('splitStatements: modos lines e blocks', () => {
  it('lines: um comando por linha; # e // são comentários; linhas em branco somem', () => {
    const t = '# comentário\nGET a\n\n  SET b "x y"  \r\n// outro\nDEL c';
    assert.deepEqual(splitStatements(t, { mode: 'lines' }).map((s) => s.text), ['GET a', 'SET b "x y"', 'DEL c']);
  });
  it('blocks: linhas seguidas formam um comando; linha em branco separa; bloco só de comentário some', () => {
    const t = 'db.a.find({\n  x: 1\n})\n.limit(5)\n\n// só comentário\n\n\ndb.b.find()';
    assert.deepEqual(splitStatements(t, { mode: 'blocks' }).map((s) => s.text), ['db.a.find({\n  x: 1\n})\n.limit(5)', 'db.b.find()']);
  });
  it('statementAt acha o bloco/linha sob o cursor', () => {
    const t = 'db.a.find()\n\ndb.b.find({\n  y: 2\n})';
    assert.equal(statementAt(splitStatements(t, { mode: 'blocks' }), t.indexOf('y: 2'))?.text, 'db.b.find({\n  y: 2\n})');
    const l = 'GET a\nGET b\nGET c';
    assert.equal(statementAt(splitStatements(l, { mode: 'lines' }), l.indexOf('b'))?.text, 'GET b');
  });
});

describe('Redis: splitArgs / quoteArg', () => {
  it('separa por espaços e respeita aspas e escapes', () => {
    assert.deepEqual(splitArgs('SET "my key" \'val ue\''), ['SET', 'my key', 'val ue']);
    assert.deepEqual(splitArgs('  GET   k  '), ['GET', 'k']);
    assert.deepEqual(splitArgs('SET k "a\\nb\\x41\\"q\\\\"'), ['SET', 'k', 'a\nbA"q\\']);
    assert.deepEqual(splitArgs("SET k 'it\\'s'"), ['SET', 'k', "it's"]);
    assert.deepEqual(splitArgs('SET k ""'), ['SET', 'k', '']);
    assert.deepEqual(splitArgs(''), []);
  });
  it('recusa aspas abertas e texto colado às aspas', () => {
    assert.throws(() => splitArgs('SET k "aberta'), /Unclosed double quotes/);
    assert.throws(() => splitArgs("SET k 'aberta"), /Unclosed single quotes/);
    assert.throws(() => splitArgs('SET k "a"b'), /space/);
  });
  it('quoteArg é o inverso de splitArgs, para qualquer texto', () => {
    for (const s of ['simples', 'user:1:name', 'com espaço', 'aspas"duplas', "aspas'simples", 'barra\\invertida', 'linha\nnova', 'tab\taqui', '', 'ç ã é', '\x01\x02', '{json: "x"}']) {
      assert.deepEqual(splitArgs(`GET ${quoteArg(s)}`), ['GET', s], `falhou para ${JSON.stringify(s)}`);
    }
    assert.equal(quoteArg('user:1'), 'user:1'); // sem aspas quando não precisa
  });
  it('escapeGlob protege os curingas do MATCH', () => {
    assert.equal(escapeGlob('a*b?c[d]\\'), 'a\\*b\\?c\\[d\\]\\\\');
  });
  it('formatTtl e parseKeyspace', () => {
    assert.deepEqual([-1, 45_000, 600_000, 7_200_000, 259_200_000].map(formatTtl), ['', '45s', '10min', '2h', '3d']);
    assert.deepEqual(parseKeyspace('# Keyspace\r\ndb0:keys=10,expires=1,avg_ttl=0\r\ndb3:keys=2,expires=0,avg_ttl=0\r\n'), [{ db: 0, keys: 10 }, { db: 3, keys: 2 }]);
    assert.deepEqual(parseKeyspace('# Keyspace\r\n'), []);
  });
  it('previewCommand escolhe o comando pelo tipo da chave', () => {
    assert.equal(previewCommand('string', 'a b', 10), 'GET "a b"');
    assert.equal(previewCommand('hash', 'h', 10), 'HSCAN h 0 COUNT 10');
    assert.equal(previewCommand('list', 'l', 10), 'LRANGE l 0 9');
    assert.equal(previewCommand('zset', 'z', 5), 'ZRANGE z 0 4 WITHSCORES');
    assert.equal(previewCommand('stream', 's', 5), 'XRANGE s - + COUNT 5');
    assert.throws(() => previewCommand('none', 'k', 1), /no longer exists/);
    assert.throws(() => previewCommand('bloom', 'k', 1), /bloom/);
  });
});

describe('Redis: shapeReply', () => {
  const shape = (cmd: string, args: string[], reply: unknown, max = 100) => shapeReply(cmd, args, reply, max);
  it('status OK vira mensagem — exceto quando OK é o valor lido (GET)', () => {
    assert.equal(shape('SET', ['k', 'v'], 'OK').message, 'OK');
    assert.deepEqual(shape('GET', ['k'], 'OK').rows, [['OK']]);
  });
  it('nil, inteiro e texto', () => {
    assert.deepEqual(shape('GET', ['k'], null).rows, [[null]]);
    assert.deepEqual(shape('INCR', ['k'], 5), { columns: [{ name: 'value', type: 'integer' }], rows: [[5]], rowCount: 1, truncated: false });
    assert.deepEqual(shape('GET', ['k'], 'olá').columns, [{ name: 'value', type: 'string' }]);
  });
  it('HGETALL e CONFIG GET viram campo/valor', () => {
    assert.deepEqual(shape('HGETALL', ['h'], ['a', '1', 'b', '2']).rows, [['a', '1'], ['b', '2']]);
    assert.deepEqual(shape('config', ['get', 'maxmemory*'], ['maxmemory', '0']).columns.map((c) => c.name), ['field', 'value']);
  });
  it('ZRANGE ... WITHSCORES vira membro/score', () => {
    const r = shape('ZRANGE', ['z', '0', '-1', 'withscores'], ['ana', '10', 'bruno', '20']);
    assert.deepEqual(r.columns.map((c) => c.name), ['member', 'score']);
    assert.deepEqual(r.rows, [['ana', '10'], ['bruno', '20']]);
  });
  it('lista simples vira #/value; lista de inteiros tem tipo integer', () => {
    assert.deepEqual(shape('LRANGE', ['l', '0', '-1'], ['a', 'b']).rows, [[1, 'a'], [2, 'b']]);
    assert.equal(shape('LRANGE', ['l', '0', '-1'], [1, 2]).columns[1]!.type, 'integer');
    assert.deepEqual(shape('MGET', ['a', 'b'], ['x', null]).rows, [[1, 'x'], [2, null]]);
  });
  it('SCAN/HSCAN/SSCAN: itens + nota com o cursor', () => {
    const done = shape('SCAN', ['0'], ['0', ['k1', 'k2']]);
    assert.deepEqual(done.rows, [['k1'], ['k2']]);
    assert.match(done.message!, /complete/);
    const more = shape('HSCAN', ['h', '0'], ['17', ['f', 'v']]);
    assert.deepEqual(more.columns.map((c) => c.name), ['field', 'value']);
    assert.match(more.message!, /cursor 17/);
  });
  it('INFO vira seção/chave/valor', () => {
    const r = shape('INFO', [], '# Server\r\nredis_version:7.4.1\r\n\r\n# Clients\r\nconnected_clients:3\r\n');
    assert.deepEqual(r.rows, [['Server', 'redis_version', '7.4.1'], ['Clients', 'connected_clients', '3']]);
  });
  it('estruturas aninhadas viram JSON na célula; limite de linhas marca truncado', () => {
    const r = shape('XRANGE', ['s', '-', '+'], [['1-0', ['msg', 'oi']]]);
    assert.deepEqual(r.rows, [[1, ['1-0', ['msg', 'oi']]]]);
    const big = shape('KEYS', ['*'], Array.from({ length: 10 }, (_, i) => `k${i}`), 3);
    assert.deepEqual([big.rowCount, big.truncated], [3, true]);
    const exact = shape('KEYS', ['*'], ['a', 'b', 'c'], 3);
    assert.deepEqual([exact.rowCount, exact.truncated], [3, false]);
  });
});

describe('Mongo: prepareScript', () => {
  it('devolve o valor da última expressão', () => {
    assert.match(prepareScript('db.a.find()'), /return \(db\.a\.find\(\)\n\);/);
    assert.match(prepareScript('const x = 1;\nx + 1;'), /const x = 1;\nreturn \(x \+ 1\n\);/);
    assert.match(prepareScript('const ana = await db.a.findOne();\ndb.b.find({ x: ana.x })'), /return \(db\.b\.find\(\{ x: ana\.x \}\)\n\)/);
  });
  it('última expressão entre parênteses (regressão: o ")" era cortado) e com ponto e vírgula', () => {
    const code = prepareScript('const a = 1;\n({ a, b: 2 });');
    assert.match(code, /return \(\(\{ a, b: 2 \}\)\n\);/);
    new vm.Script(code); // só compila (não executa): tem que ser JavaScript válido
    new vm.Script(prepareScript('({ x: 1 })'));
  });
  it('declaração no fim: não devolve nada', () => {
    assert.doesNotMatch(prepareScript('const x = 1;'), /return/);
  });
  it('traduz use / show dbs / show collections', () => {
    assert.match(prepareScript('use meu-banco\ndb.getName()'), /db = db\.getSiblingDB\("meu-banco"\);/);
    assert.match(prepareScript('show collections'), /return \(__showCollections\(\);?\n\)|__showCollections\(\)/);
    assert.match(prepareScript('show dbs'), /__showDbs\(\)/);
  });
  it('erro de sintaxe em português, com a posição', () => {
    assert.throws(() => prepareScript('db.a.find({'), /^Error: Syntax error: .*\(1:11\)/);
  });
  it('tudo roda dentro de uma função assíncrona (await funciona)', () => {
    assert.match(prepareScript('await 1'), /^\(async \(\) => \{/);
  });
});

describe('Mongo: valores BSON', async () => {
  const m = await import('mongodb');
  it('toDisplay: ObjectId/Date/Long/Decimal128/Binary/UUID/Timestamp/regex', () => {
    const oid = new m.ObjectId('65f000000000000000000001');
    assert.equal(toDisplay(oid), '65f000000000000000000001');
    assert.equal(toDisplay(new Date('2024-02-29T12:00:00Z')), '2024-02-29T12:00:00.000Z');
    assert.equal(toDisplay(new Date('x')), null);
    assert.equal(toDisplay(m.Long.fromString('9007199254740993')), '9007199254740993'); // além de 2^53: texto, sem perda
    assert.equal(toDisplay(m.Long.fromNumber(42)), 42);
    assert.equal(toDisplay(m.Decimal128.fromString('10.50')), '10.50');
    assert.equal(toDisplay(new m.Int32(7)), 7);
    assert.equal(toDisplay(new m.Double(1.5)), 1.5);
    assert.equal(toDisplay(new m.Binary(Buffer.from([0xde, 0xad]))), '0xdead');
    const uuid = new m.UUID('11111111-2222-4333-8444-555555555555');
    assert.equal(toDisplay(uuid), '11111111-2222-4333-8444-555555555555');
    assert.equal(toDisplay(new m.Timestamp({ t: 5, i: 2 })), 'Timestamp(5, 2)');
    assert.equal(toDisplay(/ab+c/i), '/ab+c/i');
    assert.equal(toDisplay(new m.BSONRegExp('x', 'i')), '/x/i');
    assert.equal(toDisplay(undefined), null);
    assert.equal(toDisplay(NaN), 'NaN');
  });
  it('toDisplay: aninhado; JSON.stringify funciona', () => {
    const out = toDisplay({ a: [new m.ObjectId('65f000000000000000000001'), { d: new Date(0) }], b: new Map([['k', 1n]]) });
    assert.deepEqual(out, { a: ['65f000000000000000000001', { d: '1970-01-01T00:00:00.000Z' }], b: { k: 1 } });
    JSON.stringify(out);
  });
  it('objetos internos do driver não são percorridos (regressão: estourava a memória)', () => {
    class Collection {
      client = (() => {
        const client: Record<string, unknown> = { pools: [] };
        client.self = client; // ciclo, como o cliente do driver
        for (let i = 0; i < 12; i++) client.pools = [client.pools, client, { client }];
        return client;
      })();
    }
    assert.equal(toDisplay(new Collection()), '[Collection]');
    assert.deepEqual(toDisplay({ ok: 1, dentro: new Collection() }), { ok: 1, dentro: '[Collection]' });
    assert.deepEqual(valueToResult(new Collection(), 10).rows, [['[Collection]']]);
    // mesmo um objeto "simples" cíclico termina (orçamento de nós / profundidade)
    const ciclo: Record<string, unknown> = { a: 1 };
    ciclo.eu = ciclo;
    JSON.stringify(toDisplay(ciclo));
    assert.equal(toDisplay(new TypeError('x')), 'TypeError: x');
  });
  it('typeOfValue', () => {
    const t = [1, 1.5, 'x', true, null, 1n, new Date(), [1], { a: 1 }, new m.ObjectId(), m.Long.fromNumber(1), m.Decimal128.fromString('1'), new m.Binary(Buffer.from('a')), new m.UUID(), /x/].map(typeOfValue);
    assert.deepEqual(t, ['int', 'double', 'string', 'bool', 'null', 'long', 'date', 'array', 'object', 'objectid', 'long', 'decimal', 'binary', 'uuid', 'regex']);
  });
  it('docsToResult: colunas = união dos campos (_id primeiro), ausente = NULL, tipos', () => {
    const r = docsToResult(
      [{ nome: 'Ana', idade: 30, _id: new m.ObjectId('65f000000000000000000001') }, { nome: 'Bruno', idade: 25.5, ativo: true }, { nome: 5 }],
      100,
      false,
    );
    assert.deepEqual(r.columns.map((c) => c.name), ['_id', 'nome', 'idade', 'ativo']);
    assert.deepEqual(r.columns.map((c) => c.type), ['objectid', 'mixed', 'number', 'bool']); // int+double = number; string+int = mixed
    assert.deepEqual(r.rows[1], [null, 'Bruno', 25.5, true]);
    assert.deepEqual([r.rowCount, r.truncated], [3, false]);
  });
  it('docsToResult: limite de linhas', () => {
    const docs = Array.from({ length: 5 }, (_, i) => ({ i }));
    assert.deepEqual([docsToResult(docs, 3, false).rowCount, docsToResult(docs, 3, false).truncated], [3, true]);
    assert.equal(docsToResult(docs.slice(0, 3), 3, true).truncated, true); // o cursor já avisou que havia mais
  });
  it('valueToResult: escalar, lista, objeto de resposta e nada', () => {
    assert.deepEqual(valueToResult(42, 10).rows, [[42]]);
    assert.deepEqual(valueToResult(['a', 'b'], 10).rows, [[1, 'a'], [2, 'b']]);
    assert.deepEqual(valueToResult({ acknowledged: true, deletedCount: 2 }, 10).columns.map((c) => c.name), ['acknowledged', 'deletedCount']);
    assert.deepEqual(valueToResult([{ a: 1 }, { a: 2 }], 10).rows, [[1], [2]]);
    assert.equal(valueToResult(undefined, 10).message, 'Executed.');
    assert.deepEqual(valueToResult(new m.ObjectId('65f000000000000000000001'), 10).rows, [['65f000000000000000000001']]);
  });
});
