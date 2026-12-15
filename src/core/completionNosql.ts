import { isRelation, type SchemaCatalog } from './catalog';
import type { Suggestion } from './completion';

// ---------------------------------------------------------------------------------------------------------------------
// Autocomplete do shell do MongoDB (`db.colecao.find({ campo })`) e dos comandos do Redis. Sem `vscode`.
// ---------------------------------------------------------------------------------------------------------------------

export type MongoContext =
  | { kind: 'none' }
  /** `db.|` — coleções e métodos do banco. */
  | { kind: 'db'; prefix: string; from: number; to: number; database?: string }
  /** `db.colecao.|` — métodos da coleção. */
  | { kind: 'collection'; prefix: string; from: number; to: number; database?: string; collection: string }
  /** Dentro dos argumentos de uma chamada da coleção — campos e operadores. */
  | { kind: 'fields'; prefix: string; from: number; to: number; database?: string; collection: string; inString: boolean };

interface Frame {
  ch: string;
  pos: number;
}

const WORD_AFTER = /^[\p{L}\p{N}_$]*/u;
const SIBLING = String.raw`getSiblingDB\(\s*(["'\x60])([^"'\x60]+)\1\s*\)`;
const COLL_CHAIN = new RegExp(String.raw`(?:^|[^\p{L}\p{N}_$.])db\s*\.\s*(?:${SIBLING}\s*\.\s*)?(?:getCollection\(\s*(["'\x60])([^"'\x60]+)\3\s*\)|([\p{L}_$][\p{L}\p{N}_$]*))\s*\.`, 'gu');

/** Última coleção citada em `trecho` (`db.users.find(...).sort(` → users). */
function lastCollection(segment: string): { database?: string; collection: string } | undefined {
  let found: { database?: string; collection: string } | undefined;
  for (const m of segment.matchAll(COLL_CHAIN)) {
    const collection = m[4] ?? m[5];
    if (collection) found = { ...(m[2] ? { database: m[2] } : {}), collection };
  }
  return found;
}

/** Onde o cursor está num script JavaScript do shell do Mongo. */
export function analyzeMongo(text: string, offset: number): MongoContext {
  // O script atual: do último "bloco" (linha em branco) até o cursor.
  const blockStart = Math.max(0, text.lastIndexOf('\n\n', offset - 1) + 1);
  const stack: Frame[] = [];
  let string: { quote: string; pos: number } | undefined;
  let i = blockStart;
  while (i < offset) {
    const c = text[i]!;
    if (string) {
      if (c === '\\') i++;
      else if (c === string.quote) string = undefined;
    } else if (c === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i);
      if (nl < 0 || nl >= offset) return { kind: 'none' };
      i = nl;
    } else if (c === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close < 0 || close + 2 > offset) return { kind: 'none' };
      i = close + 1;
    } else if (c === '"' || c === "'" || c === '`') string = { quote: c, pos: i };
    else if (c === '(' || c === '[' || c === '{') stack.push({ ch: c, pos: i });
    else if (c === ')' || c === ']' || c === '}') stack.pop();
    else if (c === ';') stack.length = 0;
    i++;
  }

  const head = text.slice(blockStart, offset);
  const word = /[\p{L}\p{N}_$]*$/u.exec(head)![0];
  const from = offset - word.length;
  const to = offset + WORD_AFTER.exec(text.slice(offset))![0].length;

  if (!string) {
    const before = text.slice(blockStart, from);
    const dbLevel = new RegExp(String.raw`(?:^|[^\w$.])db\s*\.\s*(?:${SIBLING}\s*\.\s*)?$`, 'u').exec(before);
    if (dbLevel) return { kind: 'db', prefix: word, from, to, ...(dbLevel[2] ? { database: dbLevel[2] } : {}) };
    const chain = /\.\s*$/.test(before) ? lastCollection(before + 'x') : undefined;
    // `db.users.` termina exatamente na coleção; `db.users.find({}).` (chamada encadeada) também aceita métodos do cursor.
    if (chain && /(?:^|[^\w$.])db\s*\.\s*(?:getSiblingDB\([^)]*\)\s*\.\s*)?(?:getCollection\([^)]*\)|[\p{L}_$][\p{L}\p{N}_$]*)\s*\.\s*$/u.test(before)) {
      return { kind: 'collection', prefix: word, from, to, ...chain };
    }
  } else {
    // Dentro de uma string só interessa um nome de campo: chave de objeto ("campo": ...) ou referência "$campo".
    const lead = text.slice(string.pos + 1, offset);
    const isKey = /[{,]\s*$/.test(text.slice(blockStart, string.pos));
    if (!isKey && !lead.startsWith('$')) return { kind: 'none' };
  }

  // Dentro dos parênteses de uma chamada de coleção: do mais interno para fora, o primeiro que pertence a `db.colecao...`.
  for (let k = stack.length - 1; k >= 0; k--) {
    const frame = stack[k]!;
    if (frame.ch !== '(') continue;
    const beforeParen = text.slice(blockStart, frame.pos);
    if (!/[\p{L}\p{N}_$)]\s*$/u.test(beforeParen)) continue;
    const owner = lastCollection(beforeParen + '.');
    if (owner) {
      if (string) {
        const lead = text.slice(string.pos + 1, offset);
        const ref = lead.startsWith('$');
        const prefix = ref ? lead.slice(1) : lead;
        return { kind: 'fields', prefix, from: offset - prefix.length, to: Math.max(offset, offset), ...owner, inString: true };
      }
      return { kind: 'fields', prefix: word, from, to, ...owner, inString: false };
    }
  }
  return { kind: 'none' };
}

const DB_METHODS: Array<[string, string]> = [
  ['getCollection', 'getCollection("$0")'], ['getCollectionNames', 'getCollectionNames()'], ['getSiblingDB', 'getSiblingDB("$0")'], ['createCollection', 'createCollection("$0")'],
  ['runCommand', 'runCommand({ $0 })'], ['dropDatabase', 'dropDatabase()'], ['stats', 'stats()'], ['getName', 'getName()'], ['listCollections', 'listCollections()'],
  ['adminCommand', 'adminCommand({ $0 })'], ['aggregate', 'aggregate([$0])'],
];
const COLLECTION_METHODS: Array<[string, string]> = [
  ['find', 'find({ $0 })'], ['findOne', 'findOne({ $0 })'], ['aggregate', 'aggregate([\n  { $0 }\n])'], ['countDocuments', 'countDocuments({ $0 })'], ['estimatedDocumentCount', 'estimatedDocumentCount()'],
  ['distinct', 'distinct("$0")'], ['insertOne', 'insertOne({ $0 })'], ['insertMany', 'insertMany([$0])'], ['updateOne', 'updateOne({ $0 }, { $$set: {} })'], ['updateMany', 'updateMany({ $0 }, { $$set: {} })'],
  ['replaceOne', 'replaceOne({ $0 }, {})'], ['deleteOne', 'deleteOne({ $0 })'], ['deleteMany', 'deleteMany({ $0 })'], ['findOneAndUpdate', 'findOneAndUpdate({ $0 }, { $$set: {} })'],
  ['findOneAndDelete', 'findOneAndDelete({ $0 })'], ['createIndex', 'createIndex({ $0 })'], ['getIndexes', 'getIndexes()'], ['dropIndex', 'dropIndex("$0")'], ['drop', 'drop()'],
  ['renameCollection', 'renameCollection("$0")'], ['stats', 'stats()'],
  ['sort', 'sort({ $0 })'], ['limit', 'limit($0)'], ['skip', 'skip($0)'], ['project', 'project({ $0 })'], ['count', 'count()'], ['toArray', 'toArray()'],
];
const OPERATORS = [
  '$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$in', '$nin', '$exists', '$type', '$regex', '$options', '$and', '$or', '$nor', '$not', '$all', '$elemMatch', '$size', '$expr', '$text', '$mod',
  '$set', '$unset', '$inc', '$mul', '$min', '$max', '$push', '$pull', '$addToSet', '$pop', '$rename', '$currentDate', '$setOnInsert',
  '$match', '$group', '$project', '$sort', '$limit', '$skip', '$unwind', '$lookup', '$addFields', '$count', '$facet', '$bucket', '$sample', '$replaceRoot', '$out', '$merge',
  '$sum', '$avg', '$first', '$last', '$cond', '$ifNull', '$concat', '$toString', '$dateToString', '$map', '$filter', '$reduce', '$arrayElemAt', '$size',
];

const snip = (s: string) => s.replace(/\$\$/g, '$');

export async function suggestMongo(ctx: MongoContext, catalog: SchemaCatalog): Promise<Suggestion[]> {
  const out: Suggestion[] = [];
  if (ctx.kind === 'none') return out;
  if (ctx.kind === 'db') {
    const parent = ctx.database ? await catalog.resolve([ctx.database]) : undefined;
    const scopeRef = parent?.ref ?? (await catalog.defaultScope().then((c) => c[c.length - 1]));
    for (const n of (await catalog.list(scopeRef)).filter(isRelation)) out.push({ label: n.label, insert: /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(n.label) ? n.label : 'getCollection("' + n.label + '")', kind: 'collection', rank: 0 });
    for (const [name, text] of DB_METHODS) out.push({ label: name, insert: snip(text), kind: 'method', snippet: true, rank: 1 });
    return out;
  }
  if (ctx.kind === 'collection') {
    for (const [name, text] of COLLECTION_METHODS) out.push({ label: name, insert: snip(text), kind: 'method', snippet: true, rank: 0 });
    return out;
  }
  // fields
  const node = await catalog.resolve(ctx.database ? [ctx.database, ctx.collection] : [ctx.collection]);
  const fields = node && isRelation(node) ? await catalog.columns(node.ref) : [];
  const dollarOnly = ctx.prefix.startsWith('$');
  if (!dollarOnly) {
    for (const f of fields) out.push({ label: f.label, insert: f.label, kind: 'field', ...(f.description ? { detail: f.description } : {}), rank: 0 });
  }
  if (!ctx.inString) for (const op of OPERATORS) out.push({ label: op, insert: op, kind: 'operator', rank: 1 });
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Redis
// ---------------------------------------------------------------------------------------------------------------------

const REDIS_COMMANDS = `
GET key|SET key value [EX seconds] [PX ms] [NX/XX]|GETSET key value|GETDEL key|GETEX key [EX seconds]|MGET key [key ...]|MSET key value [key value ...]|APPEND key value|STRLEN key|INCR key|INCRBY key n|INCRBYFLOAT key n|DECR key|DECRBY key n|SETEX key seconds value|SETNX key value|GETRANGE key start end|SETRANGE key offset value
DEL key [key ...]|UNLINK key [key ...]|EXISTS key [key ...]|EXPIRE key seconds|PEXPIRE key ms|EXPIREAT key timestamp|TTL key|PTTL key|PERSIST key|TYPE key|RENAME key newkey|RENAMENX key newkey|KEYS pattern|SCAN cursor [MATCH pattern] [COUNT n] [TYPE type]|RANDOMKEY|COPY source destination|DUMP key|OBJECT ENCODING key|TOUCH key [key ...]
HGET key field|HSET key field value [field value ...]|HGETALL key|HDEL key field [field ...]|HEXISTS key field|HKEYS key|HVALS key|HLEN key|HMGET key field [field ...]|HMSET key field value [field value ...]|HINCRBY key field n|HSCAN key cursor [MATCH pattern] [COUNT n]|HSETNX key field value
LPUSH key element [element ...]|RPUSH key element [element ...]|LPOP key [count]|RPOP key [count]|LLEN key|LRANGE key start stop|LINDEX key index|LSET key index element|LREM key count element|LTRIM key start stop|LINSERT key BEFORE/AFTER pivot element|BLPOP key [key ...] timeout|BRPOP key [key ...] timeout|LMOVE source destination LEFT/RIGHT LEFT/RIGHT
SADD key member [member ...]|SREM key member [member ...]|SMEMBERS key|SISMEMBER key member|SCARD key|SPOP key [count]|SRANDMEMBER key [count]|SUNION key [key ...]|SINTER key [key ...]|SDIFF key [key ...]|SMOVE source destination member|SSCAN key cursor [MATCH pattern] [COUNT n]
ZADD key [NX/XX] score member [score member ...]|ZREM key member [member ...]|ZRANGE key start stop [WITHSCORES]|ZREVRANGE key start stop [WITHSCORES]|ZRANGEBYSCORE key min max [WITHSCORES] [LIMIT offset count]|ZSCORE key member|ZRANK key member|ZREVRANK key member|ZCARD key|ZCOUNT key min max|ZINCRBY key increment member|ZREMRANGEBYSCORE key min max|ZPOPMIN key [count]|ZPOPMAX key [count]|ZSCAN key cursor [MATCH pattern] [COUNT n]
XADD key ID field value [field value ...]|XRANGE key start end [COUNT n]|XREVRANGE key end start [COUNT n]|XLEN key|XREAD [COUNT n] STREAMS key [key ...] id [id ...]|XDEL key ID [ID ...]|XTRIM key MAXLEN [~] count|XINFO STREAM key|XGROUP CREATE key group id|XREADGROUP GROUP group consumer [COUNT n] STREAMS key id|XACK key group ID [ID ...]
PUBLISH channel message|SUBSCRIBE channel [channel ...]|PUBSUB CHANNELS [pattern]|PFADD key element [element ...]|PFCOUNT key [key ...]|GEOADD key longitude latitude member|GEODIST key member1 member2 [unit]|GEOSEARCH key FROMMEMBER member/FROMLONLAT lon lat BYRADIUS radius unit|SETBIT key offset value|GETBIT key offset|BITCOUNT key [start end]
SELECT index|DBSIZE|FLUSHDB|FLUSHALL|INFO [section]|PING [message]|ECHO message|TIME|CONFIG GET parameter|CONFIG SET parameter value|CLIENT LIST|CLIENT KILL|CLIENT SETNAME name|MEMORY USAGE key|SLOWLOG GET [count]|COMMAND COUNT|MONITOR|LASTSAVE|BGSAVE|SAVE|ROLE|WAIT numreplicas timeout|EVAL script numkeys [key ...] [arg ...]|EVALSHA sha1 numkeys [key ...] [arg ...]|SCRIPT LOAD script|MULTI|EXEC|DISCARD|WATCH key [key ...]|UNWATCH|AUTH [username] password
JSON.GET key [path]|JSON.SET key path value|FT.SEARCH index query|FT.INFO index|TS.ADD key timestamp value|TS.RANGE key from to
`;

export interface RedisCommand {
  name: string;
  syntax: string;
}

export const REDIS_COMMAND_LIST: RedisCommand[] = REDIS_COMMANDS.split(/[|\n]/)
  .map((s) => s.trim())
  .filter(Boolean)
  .map((syntax) => ({ name: syntax.split(/\s+/)[0]!.toUpperCase(), syntax }))
  // `CONFIG GET` e `CONFIG SET` etc.: o nome é só a primeira palavra; fica uma entrada por nome, com as sintaxes juntas.
  .reduce<RedisCommand[]>((acc, c) => {
    const hit = acc.find((x) => x.name === c.name);
    if (hit) hit.syntax += `\n${c.syntax}`;
    else acc.push({ ...c });
    return acc;
  }, []);

/** Em `dbaser-redis` só o primeiro termo da linha é comando: a sugestão vale só ali. */
export function suggestRedis(text: string, offset: number): { prefix: string; from: number; to: number; items: Suggestion[] } | undefined {
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
  const head = text.slice(lineStart, offset);
  if (/^\s*[#]/.test(head) || /^\s*\S+\s/.test(head)) return undefined;
  const prefix = head.trim();
  const from = lineStart + head.length - prefix.length;
  const to = offset + (/^\S*/.exec(text.slice(offset))![0]?.length ?? 0);
  return {
    prefix,
    from,
    to,
    items: REDIS_COMMAND_LIST.map((c) => ({ label: c.name, insert: c.name, kind: 'keyword' as const, detail: c.syntax.split('\n')[0]!, rank: 0 })),
  };
}
