import type { default as IORedis } from 'ioredis';
import type { Column, JsonValue, NodeRef } from '../core/types';
import type { RecordColumn, RecordPage, RecordRequest, RecordStore } from '../core/records';
import { num, t, tn } from '../core/i18n';
import { textOf } from '../core/records';
import type { ChangeSet } from '../core/table';
import { describeError } from './serverFields';
import { formatTtl, previewCommand, shapeReply } from './redisCommands';

// ---------------------------------------------------------------------------------------------------------------------
// Chaves do Redis na aba de dados: cada tipo vira uma tabela (hash: campo/valor; lista: posição/valor; conjunto: membro; conjunto
// ordenado: membro/pontuação; string: uma linha) e as alterações da grade viram comandos. A gravação confere o que está no servidor
// contra o que foi lido (o item da lista na posição X ainda é o mesmo? o campo ainda existe?) e roda tudo num MULTI/EXEC com WATCH:
// se outra sessão mexeu na chave, nada é gravado.
// ---------------------------------------------------------------------------------------------------------------------

/** Elementos lidos de uma chave (o resto fica de fora, com aviso). */
export const MAX_ELEMENTS = 10_000;

export interface RedisEnv {
  /** Conexão de navegação do banco numérico (só leitura). */
  reader(db: number): Promise<IORedis>;
  /** Conexão nova, só para gravar (o WATCH é por conexão): quem chama a fecha. */
  writer(db: number): Promise<IORedis>;
}

type Cmd = [string, ...Array<string | number>];

/** O que foi lido da chave: a base da conferência na hora de gravar. */
export interface Snapshot {
  type: string;
  /** Todas as linhas lidas, sem filtro nem ordem (lista: [posição, valor]; hash: [campo, valor]; conjunto: [membro]; zset: [membro, pontuação]; string: [valor]). */
  rows: JsonValue[][];
}

const snapshots = new Map<string, Snapshot>();
const keyOfRef = (ref: NodeRef) => `${ref.path[0]}\u0000${ref.copyText ?? ref.path.slice(1).join(':')}`;
const parts = (ref: NodeRef) => ({ db: Number(ref.path[0]), key: ref.copyText ?? ref.path.slice(1).join(':') });

/** Texto UTF-8 de um valor do Redis; `valid` é falso se os bytes não são texto (binário): editar o corromperia. */
export function decode(b: unknown): { text: string; valid: boolean } {
  const buf = Buffer.isBuffer(b) ? b : Buffer.from(String(b ?? ''), 'utf8');
  const text = buf.toString('utf8');
  return { text, valid: Buffer.from(text, 'utf8').equals(buf) };
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

const col = (name: string, type: string, family: RecordColumn['family'], o: Partial<RecordColumn> = {}): RecordColumn => ({ name, type, family, nullable: false, pk: false, auto: false, editable: true, ...o });

/** As colunas de cada tipo de chave. */
export function columnsFor(type: string, editable: boolean): RecordColumn[] {
  const e = { editable };
  switch (type) {
    case 'string':
      return [col('value', 'string', 'text', e)];
    case 'hash':
      return [col('field', 'string', 'text', { pk: true, ...e }), col('value', 'string', 'text', e)];
    case 'list':
      return [col('index', 'integer', 'int', { pk: true, auto: true, editable: false }), col('value', 'string', 'text', e)];
    case 'set':
      return [col('member', 'string', 'text', { pk: true, ...e })];
    case 'zset':
      return [col('member', 'string', 'text', { pk: true, ...e }), col('score', 'double', 'float', { auto: true, ...e })];
    default:
      return [];
  }
}

const score = (text: string): JsonValue => (NUMBER.test(text) ? Number(text) : text);

// ---------------------------------------------------------------------------------------------------------------------
// Leitura
// ---------------------------------------------------------------------------------------------------------------------

async function scanAll(conn: IORedis, command: 'HSCAN' | 'SSCAN', key: string): Promise<Buffer[]> {
  const out: Buffer[] = [];
  let cursor = '0';
  do {
    const reply = (await conn.callBuffer(command, key, cursor, 'COUNT', 1000)) as unknown as [Buffer, Buffer[]];
    cursor = String(reply[0]);
    out.push(...reply[1]);
  } while (cursor !== '0' && out.length < MAX_ELEMENTS * (command === 'HSCAN' ? 2 : 1));
  return out;
}

export async function readKey(env: RedisEnv, ref: NodeRef, req: RecordRequest): Promise<RecordPage> {
  const started = performance.now();
  const { db, key } = parts(ref);
  const conn = await env.reader(db);
  const type = String(await conn.type(key));
  const pttl = Number(await conn.pttl(key));
  const ttl = pttl >= 0 ? `TTL ${formatTtl(pttl)}` : t('no TTL');
  const done = (page: Omit<RecordPage, 'durationMs'>): RecordPage => ({ ...page, durationMs: Math.round(performance.now() - started) });

  if (type === 'none') {
    snapshots.delete(keyOfRef(ref));
    return done({ columns: [col('value', 'string', 'text', { editable: false })], rows: [], primaryKey: [], hasNext: false, readOnlyReason: t('The key does not exist (anymore).'), canInsert: false, canDelete: false, notice: t('{0}: the key no longer exists (all the elements were removed or it expired).', key) });
  }
  if (!['string', 'hash', 'list', 'set', 'zset'].includes(type)) {
    // stream, ReJSON...: só leitura, pelo mesmo comando que a prévia usa
    const reply = await conn.call(...(previewCommand(type, key, req.pageSize).split(' ') as [string, ...string[]]));
    const shaped = shapeReply(previewCommand(type, key, req.pageSize).split(' ')[0]!, [], reply, req.pageSize);
    return done({
      columns: shaped.columns.map((c: Column) => col(c.name, c.type, 'text', { editable: false })),
      rows: shaped.rows,
      primaryKey: [],
      hasNext: false,
      readOnlyReason: t('Keys of type {0} are read-only here.', type),
      canInsert: false,
      canDelete: false,
      notice: `${type} · ${ttl}`,
    });
  }

  // ---- lê os elementos (até MAX_ELEMENTS) ----
  let rows: JsonValue[][] = [];
  let binary = false;
  let total = 0;
  const text = (b: unknown): string => {
    const d = decode(b);
    if (!d.valid) binary = true;
    return d.text;
  };
  if (type === 'string') {
    const raw = (await conn.getBuffer(key)) as Buffer | null;
    rows = [[text(raw ?? '')]];
    total = 1;
  } else if (type === 'hash') {
    total = Number(await conn.hlen(key));
    const flat = await scanAll(conn, 'HSCAN', key);
    for (let i = 0; i + 1 < flat.length; i += 2) rows.push([text(flat[i]), text(flat[i + 1])]);
    rows.sort((a, b) => collator.compare(String(a[0]), String(b[0])));
  } else if (type === 'list') {
    total = Number(await conn.llen(key));
    const items = (await conn.callBuffer('LRANGE', key, 0, MAX_ELEMENTS - 1)) as unknown as Buffer[];
    rows = items.map((b, i) => [i, text(b)]);
  } else if (type === 'set') {
    total = Number(await conn.scard(key));
    rows = (await scanAll(conn, 'SSCAN', key)).map((b) => [text(b)]);
    rows.sort((a, b) => collator.compare(String(a[0]), String(b[0])));
  } else {
    total = Number(await conn.zcard(key));
    const flat = (await conn.callBuffer('ZRANGE', key, 0, MAX_ELEMENTS - 1, 'WITHSCORES')) as unknown as Buffer[];
    for (let i = 0; i + 1 < flat.length; i += 2) rows.push([text(flat[i]), score(text(flat[i + 1]))]);
  }
  snapshots.set(keyOfRef(ref), { type, rows: rows.map((r) => [...r]) });

  // ---- filtro, ordem e página (na memória: são no máximo MAX_ELEMENTS) ----
  const filter = req.filter.trim().toLowerCase();
  const columns = columnsFor(type, !binary);
  let shown = filter ? rows.filter((r) => r.some((v) => textOf(v).toLowerCase().includes(filter))) : rows;
  const keys = req.sort.map((s) => ({ i: columns.findIndex((c) => c.name === s.column), desc: s.desc })).filter((k) => k.i >= 0);
  if (keys.length > 0) {
    shown = [...shown].sort((a, b) => {
      for (const k of keys) {
        const x = a[k.i]!;
        const y = b[k.i]!;
        const c = typeof x === 'number' && typeof y === 'number' ? x - y : collator.compare(textOf(x), textOf(y));
        if (c !== 0) return k.desc ? -c : c;
      }
      return 0;
    });
  }
  const from = req.page * req.pageSize;
  const page = shown.slice(from, from + req.pageSize);
  const note = [`${type}`, tn('{0} element', '{1} elements', total, num(total)), ttl, total > MAX_ELEMENTS ? t('only the first {0} were read', num(MAX_ELEMENTS)) : ''].filter(Boolean).join(' · ');
  return done({
    columns,
    rows: page,
    primaryKey: columns.filter((c) => c.pk).map((c) => c.name),
    hasNext: shown.length > from + page.length,
    ...(binary ? { readOnlyReason: t('The key has binary values (not text): editing is turned off so they are not corrupted.') } : {}),
    canInsert: type !== 'string',
    canDelete: type !== 'string',
    placeholder: t('Filter: text that the field, the value or the member contains — Enter applies'),
    notice: note,
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Escrita: plano puro (comandos + conferências), testado sem servidor
// ---------------------------------------------------------------------------------------------------------------------

export interface Check {
  cmd: Cmd;
  /** O que o servidor deve responder (texto, número ou `null` para "não existe"). */
  expect: string | number | null;
  numeric?: boolean;
  message: string;
}

export interface Plan {
  commands: Cmd[];
  checks: Check[];
  /** Quantas alterações da grade o plano aplica. */
  count: number;
}

const str = (v: JsonValue | undefined): string => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
const nonEmpty = (v: JsonValue | undefined, what: string): string => {
  const s = str(v);
  if (s === '') throw new Error(t('{0} cannot be blank.', what));
  return s;
};

/** Transforma as alterações da grade nos comandos do tipo da chave, com as conferências contra o que foi lido. */
export function planWrites(type: string, key: string, changes: ChangeSet, snap: Snapshot, pttl = -1): Plan {
  const plan: Plan = { commands: [], checks: [], count: 0 };
  const exists = (cmd: Cmd, message: string): void => void plan.checks.push({ cmd, expect: 1, message });
  const absent = (cmd: Cmd, message: string): void => void plan.checks.push({ cmd, expect: 0, message });
  const same = (cmd: Cmd, expect: string | number | null, message: string, numeric = false): void => void plan.checks.push({ cmd, expect, numeric, message });
  const gone = (what: string) => t('{0} was changed or removed by another session since the key was read. Nothing was written: reload and try again.', what);
  const total = changes.updates.length + changes.inserts.length + changes.deletes.length;

  if (type === 'string') {
    if (changes.deletes.length > 0 || changes.inserts.length > 0) throw new Error(t('A string key has a single row: edit the value.'));
    for (const u of changes.updates) {
      if (!('value' in u.set)) continue;
      same(['GET', key], str(snap.rows[0]?.[0]), gone(t('The value')));
      // o SET apaga o TTL: refaz com o tempo que faltava
      plan.commands.push(pttl > 0 ? ['SET', key, str(u.set.value), 'PX', pttl] : ['SET', key, str(u.set.value)]);
      plan.count++;
    }
    return plan;
  }

  if (type === 'hash') {
    const fields = new Map(snap.rows.map((r) => [str(r[0]), str(r[1])]));
    for (const d of changes.deletes) {
      const f = str(d.key.field);
      if (!fields.has(f)) throw new Error(t('The field "{0}" does not exist.', f));
      same(['HGET', key, f], fields.get(f)!, gone(t('The field "{0}"', f)));
      plan.commands.push(['HDEL', key, f]);
      fields.delete(f);
      plan.count++;
    }
    for (const u of changes.updates) {
      const old = str(u.key.field);
      if (!fields.has(old)) throw new Error(t('The field "{0}" does not exist.', old));
      const next = 'field' in u.set ? nonEmpty(u.set.field, t('The field name')) : old;
      const value = 'value' in u.set ? str(u.set.value) : fields.get(old)!;
      same(['HGET', key, old], fields.get(old)!, gone(t('The field "{0}"', old)));
      if (next !== old) {
        if (fields.has(next)) throw new Error(t('The field "{0}" already exists in the hash.', next));
        absent(['HEXISTS', key, next], t('The field "{0}" already exists in the hash.', next));
        plan.commands.push(['HDEL', key, old]);
        fields.delete(old);
      }
      plan.commands.push(['HSET', key, next, value]);
      fields.set(next, value);
      plan.count++;
    }
    for (const row of changes.inserts) {
      const f = nonEmpty(row.field, t('The field name'));
      if (fields.has(f)) throw new Error(t('The field "{0}" already exists in the hash.', f));
      absent(['HEXISTS', key, f], t('The field "{0}" already exists in the hash.', f));
      plan.commands.push(['HSET', key, f, str(row.value)]);
      fields.set(f, str(row.value));
      plan.count++;
    }
    return plan;
  }

  if (type === 'list') {
    const at = (k: Record<string, JsonValue>): number => {
      const i = Number(k.index);
      if (!Number.isInteger(i) || i < 0 || i >= snap.rows.length) throw new Error(t('Position {0} does not exist in the list that was read.', str(k.index)));
      return i;
    };
    const token = `\u0000dbaser-del-${Math.random().toString(36).slice(2)}`;
    for (const u of changes.updates) {
      if (!('value' in u.set)) continue;
      const i = at(u.key);
      same(['LINDEX', key, i], str(snap.rows[i]![1]), gone(t('The item at position {0}', i)));
      plan.commands.push(['LSET', key, i, str(u.set.value)]);
      plan.count++;
    }
    // excluir por posição: marca os itens e remove as marcas (a posição dos outros não muda até o LREM)
    for (const d of changes.deletes) {
      const i = at(d.key);
      same(['LINDEX', key, i], str(snap.rows[i]![1]), gone(t('The item at position {0}', i)));
      plan.commands.push(['LSET', key, i, token]);
      plan.count++;
    }
    if (changes.deletes.length > 0) plan.commands.push(['LREM', key, 0, token]);
    for (const row of changes.inserts) {
      plan.commands.push(['RPUSH', key, str(row.value)]); // entra no fim
      plan.count++;
    }
    return plan;
  }

  if (type === 'set') {
    const members = new Set(snap.rows.map((r) => str(r[0])));
    for (const d of changes.deletes) {
      const m = str(d.key.member);
      if (!members.has(m)) throw new Error(t('The member "{0}" does not exist.', m));
      exists(['SISMEMBER', key, m], gone(t('The member "{0}"', m)));
      plan.commands.push(['SREM', key, m]);
      members.delete(m);
      plan.count++;
    }
    for (const u of changes.updates) {
      const old = str(u.key.member);
      if (!members.has(old)) throw new Error(t('The member "{0}" does not exist.', old));
      const next = nonEmpty(u.set.member, t('The member'));
      if (next === old) continue;
      if (members.has(next)) throw new Error(t('The member "{0}" already exists in the set.', next));
      exists(['SISMEMBER', key, old], gone(t('The member "{0}"', old)));
      absent(['SISMEMBER', key, next], t('The member "{0}" already exists in the set.', next));
      plan.commands.push(['SREM', key, old], ['SADD', key, next]);
      members.delete(old);
      members.add(next);
      plan.count++;
    }
    for (const row of changes.inserts) {
      const m = nonEmpty(row.member, t('The member'));
      if (members.has(m)) throw new Error(t('The member "{0}" already exists in the set.', m));
      absent(['SISMEMBER', key, m], t('The member "{0}" already exists in the set.', m));
      plan.commands.push(['SADD', key, m]);
      members.add(m);
      plan.count++;
    }
    return plan;
  }

  if (type === 'zset') {
    const scores = new Map<string, JsonValue>(snap.rows.map((r) => [str(r[0]), r[1] ?? null]));
    const scoreText = (v: JsonValue | undefined, what: string): string => {
      const s = str(v).trim();
      if (!NUMBER.test(s) && !/^[+-]?inf$/i.test(s)) throw new Error(t('{0} must be a number.', what));
      return s;
    };
    for (const d of changes.deletes) {
      const m = str(d.key.member);
      if (!scores.has(m)) throw new Error(t('The member "{0}" does not exist.', m));
      same(['ZSCORE', key, m], str(scores.get(m)), gone(t('The member "{0}"', m)), true);
      plan.commands.push(['ZREM', key, m]);
      scores.delete(m);
      plan.count++;
    }
    for (const u of changes.updates) {
      const old = str(u.key.member);
      if (!scores.has(old)) throw new Error(t('The member "{0}" does not exist.', old));
      const next = 'member' in u.set ? nonEmpty(u.set.member, t('The member')) : old;
      const sc = 'score' in u.set ? scoreText(u.set.score, t('The score')) : str(scores.get(old));
      same(['ZSCORE', key, old], str(scores.get(old)), gone(t('The member "{0}"', old)), true);
      if (next !== old) {
        if (scores.has(next)) throw new Error(t('The member "{0}" already exists in the sorted set.', next));
        same(['ZSCORE', key, next], null, t('The member "{0}" already exists in the sorted set.', next));
        plan.commands.push(['ZREM', key, old]);
        scores.delete(old);
      }
      plan.commands.push(['ZADD', key, sc, next]);
      scores.set(next, score(sc));
      plan.count++;
    }
    for (const row of changes.inserts) {
      const m = nonEmpty(row.member, t('The member'));
      if (scores.has(m)) throw new Error(t('The member "{0}" already exists in the sorted set.', m));
      const sc = str(row.score).trim() === '' ? '0' : scoreText(row.score, t('The score'));
      same(['ZSCORE', key, m], null, t('The member "{0}" already exists in the sorted set.', m));
      plan.commands.push(['ZADD', key, sc, m]);
      scores.set(m, score(sc));
      plan.count++;
    }
    return plan;
  }

  void total;
  throw new Error(t('Keys of type {0} cannot be edited.', type));
}

// ---------------------------------------------------------------------------------------------------------------------

const asText = (reply: unknown): string | number | null => (reply === null || reply === undefined ? null : Buffer.isBuffer(reply) ? reply.toString('utf8') : typeof reply === 'number' ? reply : String(reply));

export async function writeKey(env: RedisEnv, ref: NodeRef, changes: ChangeSet): Promise<{ changes: number }> {
  const { db, key } = parts(ref);
  const snap = snapshots.get(keyOfRef(ref));
  if (!snap) throw new Error(t('Reload the key before writing.'));
  const conn = await env.writer(db);
  try {
    await conn.watch(key); // se outra sessão mexer na chave daqui até o EXEC, o EXEC não grava nada
    const typeNow = String(await conn.type(key));
    if (typeNow !== snap.type) throw new Error(typeNow === 'none' ? t('The key was removed by another session. Nothing was written.') : t('The key changed type ({0} → {1}). Nothing was written.', snap.type, typeNow));
    const pttl = snap.type === 'string' ? Number(await conn.pttl(key)) : -1;
    const plan = planWrites(snap.type, key, changes, snap, pttl);
    if (plan.commands.length === 0) return { changes: 0 };
    for (const c of plan.checks) {
      const got = asText(await conn.callBuffer(...c.cmd));
      const ok = c.numeric && got !== null && c.expect !== null ? Number(got) === Number(c.expect) : got === c.expect || (typeof c.expect === 'number' && Number(got) === c.expect);
      if (!ok) throw new Error(c.message);
    }
    const multi = conn.multi();
    for (const [name, ...args] of plan.commands) multi.call(name, ...args);
    const results = await multi.exec();
    if (results === null) throw new Error(t('Another session changed the key during the write. Nothing was written: reload and try again.'));
    const failed = results.find(([err]) => err);
    if (failed) throw new Error(describeError(failed[0]));
    return { changes: plan.count };
  } finally {
    await conn.unwatch().catch(() => undefined);
    conn.disconnect();
  }
}

export function redisRecords(env: RedisEnv): RecordStore {
  return {
    read: (ref, req) => readKey(env, ref, req),
    write: (ref, changes) => writeKey(env, ref, changes),
    title: (ref) => ref.copyText ?? ref.path.slice(1).join(':'),
  };
}
