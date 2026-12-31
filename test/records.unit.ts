// Editar dados no grid do MongoDB e do Redis: as partes puras (sem servidor). Do que se digita ao tipo BSON, ao _id certo e, no Redis,
// dos comandos que cada alteração vira (com as conferências contra o que foi lido).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ChangeSet } from '../src/core/table';
import { coerceByType, coerceValue, idCandidates, reconcile } from '../src/drivers/mongoRecords';
import { typeOfValue } from '../src/drivers/mongoValues';
import { columnsFor, decode, planWrites, type Snapshot } from '../src/drivers/redisRecords';

const none: ChangeSet = { updates: [], inserts: [], deletes: [] };
const change = (c: Partial<ChangeSet>): ChangeSet => ({ ...none, ...c });
// eslint-disable-next-line @typescript-eslint/no-require-imports
const m = require('mongodb') as typeof import('mongodb');

describe('MongoDB: do texto da grade ao tipo do campo', () => {
  it('cada tipo BSON volta no seu tipo (e o que não bate é recusado com o nome do campo)', () => {
    assert.equal(typeOfValue(coerceByType('objectid', '507f1f77bcf86cd799439011', 'ref')), 'objectid');
    assert.equal(typeOfValue(coerceByType('date', '2024-03-01T10:20:30Z', 'criado')), 'date');
    assert.equal(typeOfValue(coerceByType('long', '9223372036854775807', 'n')), 'long');
    assert.equal(String(coerceByType('long', '9223372036854775807', 'n')), '9223372036854775807');
    assert.equal(typeOfValue(coerceByType('decimal', '12.34', 'p')), 'decimal');
    assert.equal(coerceByType('int', '31', 'idade'), 31);
    assert.equal(typeOfValue(coerceByType('int', '3000000000', 'idade')), 'long', 'não cabe em 32 bits: vira Long, sem perder precisão');
    assert.equal(typeOfValue(coerceByType('double', '5', 'saldo')), 'double', 'um double continua double mesmo com valor inteiro');
    assert.equal(coerceByType('number', '5', 'saldo'), 5);
    assert.equal(coerceByType('bool', 'não', 'ok'), false);
    assert.equal(coerceByType('bool', true, 'ok'), true);
    assert.equal(typeOfValue(coerceByType('uuid', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', 'u')), 'uuid');
    assert.equal(coerceByType('string', '  com espaços ', 'nome'), '  com espaços ', 'texto fica como foi digitado');
    assert.equal(coerceByType('string', 42, 'nome'), '42');
    assert.equal(coerceByType('int', null, 'x'), null);
    assert.equal(coerceByType('mixed', 'qualquer', 'x'), 'qualquer');
    assert.throws(() => coerceByType('objectid', 'xyz', 'ref'), /Field "ref": invalid ObjectId/);
    assert.throws(() => coerceByType('date', 'ontem', 'criado'), /Field "criado": invalid date/);
    assert.throws(() => coerceByType('int', '1.5', 'idade'), /Field "idade": enter a whole number/);
    assert.throws(() => coerceByType('double', 'abc', 'saldo'), /number/);
    assert.throws(() => coerceByType('bool', 'talvez', 'ok'), /true or false/);
    assert.throws(() => coerceByType('uuid', 'nao-uuid', 'u'), /invalid UUID/);
    assert.throws(() => coerceByType('binary', 'x', 'b'), /cannot be edited/);
    assert.throws(() => coerceByType('object', '{quebrado', 'o'), /invalid JSON/);
    assert.throws(() => coerceByType('object', '42', 'o'), /enter JSON/);
  });

  it('o tipo vem do valor que o campo já tem; campo ausente ou null usa o tipo da coluna', () => {
    assert.equal(typeOfValue(coerceValue(new m.ObjectId(), '507f1f77bcf86cd799439011', undefined, 'r')), 'objectid');
    assert.equal(typeOfValue(coerceValue(m.Long.fromNumber(5), '7', 'int', 'n')), 'long', 'o valor atual (Long) vale mais que a dica da coluna');
    assert.equal(typeOfValue(coerceValue(undefined, '2024-01-01', 'date', 'd')), 'date');
    assert.equal(typeOfValue(coerceValue(null, '5', 'long', 'd')), 'long');
    assert.equal(coerceValue(undefined, 'texto', undefined, 'x'), 'texto');
    assert.equal(coerceValue('a', '5', 'int', 'x'), '5', 'campo que é texto continua texto');
  });

  it('objeto e lista editados como JSON mantêm o tipo do que não mudou e convertem o que mudou pelo tipo antigo', () => {
    const dono = new m.ObjectId('507f1f77bcf86cd799439012');
    const quando = new Date('2020-01-01T00:00:00Z');
    const cur = { rua: 'X', quando, dono, lista: [new m.ObjectId('507f1f77bcf86cd799439013'), 2], n: m.Long.fromNumber(9) };
    const same = reconcile(cur, JSON.parse(JSON.stringify({ rua: 'Y', quando: '2020-01-01T00:00:00.000Z', dono: '507f1f77bcf86cd799439012', lista: ['507f1f77bcf86cd799439013', 2], n: 9 }))) as typeof cur;
    assert.equal(same.rua, 'Y');
    assert.equal(same.quando, quando, 'não mexeu: é a própria data');
    assert.equal(same.dono, dono);
    assert.equal(typeOfValue(same.lista[0]), 'objectid');
    assert.equal(typeOfValue(same.n), 'long');
    const changed = reconcile(cur, { rua: 'X', quando: '2021-05-05T00:00:00.000Z', dono: '507f1f77bcf86cd799439099', lista: [], n: 10 }) as typeof cur;
    assert.equal(typeOfValue(changed.quando), 'date');
    assert.equal(changed.quando.toISOString(), '2021-05-05T00:00:00.000Z');
    assert.equal(String(changed.dono), '507f1f77bcf86cd799439099');
    assert.equal(typeOfValue(changed.dono), 'objectid');
    assert.equal(typeOfValue(changed.n), 'long');
    assert.deepEqual(changed.lista, []);
    assert.deepEqual(reconcile(undefined, { novo: [1, { a: 'b' }] }), { novo: [1, { a: 'b' }] }, 'campo novo: vale o que foi digitado');
  });

  it('o texto da grade vira o _id certo: ObjectId, UUID, número ou texto, o tipo da coluna primeiro', () => {
    const kinds = (v: unknown, hint?: string) => idCandidates(v as never, hint).map((c) => typeOfValue(c));
    assert.deepEqual(kinds('507f1f77bcf86cd799439011'), ['objectid', 'string']);
    assert.deepEqual(kinds('507f1f77bcf86cd799439011', 'string'), ['string', 'objectid'], 'coluna de _id texto: tenta o texto primeiro');
    assert.deepEqual(kinds('a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'), ['uuid', 'string']);
    assert.deepEqual(kinds(5, 'int'), ['int', 'string']);
    assert.deepEqual(kinds('5', 'int'), ['int', 'string']);
    assert.deepEqual(kinds('5', 'string'), ['string', 'int']);
    assert.deepEqual(kinds('x'), ['string']);
    assert.equal(String(idCandidates('9223372036854775807', 'long')[0]), '9223372036854775807', 'além de 2^53: Long, sem perder precisão');
    assert.deepEqual(idCandidates(null), []);
  });
});

describe('Redis: o que cada alteração da grade vira', () => {
  const snap = (type: string, rows: Snapshot['rows']): Snapshot => ({ type, rows });
  const cmds = (p: ReturnType<typeof planWrites>) => p.commands.map((c) => c.join(' '));

  it('colunas por tipo: chave, o que se edita e o que o servidor gera', () => {
    assert.deepEqual(columnsFor('hash', true).map((c) => [c.name, c.pk, c.editable]), [['field', true, true], ['value', false, true]]);
    assert.deepEqual(columnsFor('list', true).map((c) => [c.name, c.pk, c.editable, c.auto]), [['index', true, false, true], ['value', false, true, false]]);
    assert.deepEqual(columnsFor('zset', true).map((c) => [c.name, c.family, c.auto]), [['member', 'text', false], ['score', 'float', true]]);
    assert.ok(columnsFor('set', false).every((c) => !c.editable), 'binário desliga a edição');
    assert.deepEqual(columnsFor('stream', true), []);
  });

  it('string: SET refaz o TTL que faltava (SET sem isso apagaria)', () => {
    const s = snap('string', [['ola']]);
    const p = planWrites('string', 'k', change({ updates: [{ key: {}, set: { value: 'novo' } }] }), s, 5000);
    assert.deepEqual(cmds(p), ['SET k novo PX 5000']);
    assert.deepEqual(p.checks.map((c) => [c.cmd.join(' '), c.expect]), [['GET k', 'ola']]);
    assert.deepEqual(cmds(planWrites('string', 'k', change({ updates: [{ key: {}, set: { value: 'novo' } }] }), s, -1)), ['SET k novo']);
    assert.throws(() => planWrites('string', 'k', change({ deletes: [{ key: {} }] }), s), /single row/);
  });

  it('hash: editar valor, renomear (HDEL + HSET), inserir e excluir, com as conferências', () => {
    const s = snap('hash', [['a', '1'], ['b', '2'], ['c', '3']]);
    const p = planWrites('hash', 'h', change({
      deletes: [{ key: { field: 'c' } }],
      updates: [{ key: { field: 'a' }, set: { value: '10' } }, { key: { field: 'b' }, set: { field: 'bb' } }],
      inserts: [{ field: 'd', value: '4' }],
    }), s);
    assert.deepEqual(cmds(p), ['HDEL h c', 'HSET h a 10', 'HDEL h b', 'HSET h bb 2', 'HSET h d 4']);
    assert.equal(p.count, 4);
    assert.ok(p.checks.some((c) => c.cmd.join(' ') === 'HGET h a' && c.expect === '1'), 'confere o valor lido antes de mudar');
    assert.ok(p.checks.some((c) => c.cmd.join(' ') === 'HEXISTS h bb' && c.expect === 0), 'confere que o novo nome não existe');
    assert.throws(() => planWrites('hash', 'h', change({ updates: [{ key: { field: 'a' }, set: { field: 'b' } }] }), s), /"b" already exists/);
    assert.throws(() => planWrites('hash', 'h', change({ inserts: [{ field: 'a', value: 'x' }] }), s), /"a" already exists/);
    assert.throws(() => planWrites('hash', 'h', change({ inserts: [{ field: '', value: 'x' }] }), s), /cannot be blank/);
    assert.throws(() => planWrites('hash', 'h', change({ deletes: [{ key: { field: 'zz' } }] }), s), /does not exist/);
    // apagar b e depois usar o nome dele numa inserção do mesmo conjunto é válido
    assert.deepEqual(cmds(planWrites('hash', 'h', change({ deletes: [{ key: { field: 'b' } }], inserts: [{ field: 'b', value: 'novo' }] }), s)), ['HDEL h b', 'HSET h b novo']);
  });

  it('lista: LSET por posição, excluir marca e remove (LREM) depois das edições, inserir é RPUSH no fim', () => {
    const s = snap('list', [[0, 'a'], [1, 'b'], [2, 'c']]);
    const p = planWrites('list', 'l', change({ updates: [{ key: { index: 1 }, set: { value: 'B' } }], deletes: [{ key: { index: 0 } }, { key: { index: 2 } }], inserts: [{ value: 'z' }] }), s);
    const text = cmds(p);
    assert.equal(text[0], 'LSET l 1 B');
    assert.match(text[1]!, /^LSET l 0 \u0000dbaser-del-/);
    assert.match(text[2]!, /^LSET l 2 \u0000dbaser-del-/);
    assert.match(text[3]!, /^LREM l 0 \u0000dbaser-del-/);
    assert.equal(text[4], 'RPUSH l z');
    assert.equal(text[1]!.split(' ')[3], text[3]!.split(' ')[3], 'a mesma marca em todos');
    assert.deepEqual(p.checks.map((c) => [c.cmd.join(' '), c.expect]), [['LINDEX l 1', 'b'], ['LINDEX l 0', 'a'], ['LINDEX l 2', 'c']]);
    assert.throws(() => planWrites('list', 'l', change({ updates: [{ key: { index: 9 }, set: { value: 'x' } }] }), s), /Position 9 does not exist/);
  });

  it('conjunto: SREM + SADD para renomear, recusa duplicado', () => {
    const s = snap('set', [['x'], ['y']]);
    const p = planWrites('set', 's', change({ updates: [{ key: { member: 'x' }, set: { member: 'xx' } }], inserts: [{ member: 'w' }], deletes: [{ key: { member: 'y' } }] }), s);
    assert.deepEqual(cmds(p), ['SREM s y', 'SREM s x', 'SADD s xx', 'SADD s w']);
    assert.throws(() => planWrites('set', 's', change({ updates: [{ key: { member: 'x' }, set: { member: 'y' } }] }), s), /"y" already exists/);
    assert.deepEqual(cmds(planWrites('set', 's', change({ updates: [{ key: { member: 'x' }, set: { member: 'x' } }] }), s)), [], 'renomear para o mesmo nome não faz nada');
  });

  it('conjunto ordenado: ZADD com a pontuação nova ou a antiga; inserir sem pontuação vale 0; pontuação precisa ser número', () => {
    const s = snap('zset', [['ana', 10], ['bruno', 20]]);
    const p = planWrites('zset', 'z', change({
      updates: [{ key: { member: 'ana' }, set: { score: '15.5' } }, { key: { member: 'bruno' }, set: { member: 'bruna' } }],
      inserts: [{ member: 'dora', score: '' }, { member: 'eva', score: '-inf' }],
      deletes: [],
    }), s);
    assert.deepEqual(cmds(p), ['ZADD z 15.5 ana', 'ZREM z bruno', 'ZADD z 20 bruna', 'ZADD z 0 dora', 'ZADD z -inf eva']);
    assert.ok(p.checks.some((c) => c.cmd.join(' ') === 'ZSCORE z ana' && c.expect === '10' && c.numeric));
    assert.throws(() => planWrites('zset', 'z', change({ updates: [{ key: { member: 'ana' }, set: { score: 'muito' } }] }), s), /score must be a number/);
    assert.throws(() => planWrites('zset', 'z', change({ inserts: [{ member: 'ana', score: '1' }] }), s), /"ana" already exists/);
  });

  it('tipos que não se editam (stream) recusam; valor binário é detectado', () => {
    assert.throws(() => planWrites('stream', 'x', change({ deletes: [{ key: {} }] }), snap('stream', [])), /cannot be edited/);
    assert.deepEqual(decode(Buffer.from('açaí', 'utf8')), { text: 'açaí', valid: true });
    assert.equal(decode(Buffer.from([0xff, 0xfe])).valid, false);
    assert.equal(decode('texto').valid, true);
  });
});
