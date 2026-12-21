import vm from 'node:vm';
import type { MongoClient } from 'mongodb';
import { num, t } from '../core/i18n';

// ---------------------------------------------------------------------------------------------------------------------
// Shell estilo mongosh. O usuário escreve JavaScript (`db.users.find({ age: { $gt: 18 } }).limit(5)`); aqui ele roda
// num contexto do `vm` que só enxerga `db` e os auxiliares do Mongo (ObjectId, ISODate…), sem process/require/eval.
//
// ATENÇÃO: isto protege contra ACIDENTES (um `process.exit()` ou `require` digitado sem querer), NÃO é uma barreira de
// segurança. As funções do host entregues ao script expõem o `Function` do host por `.constructor`
// (`db.getName.constructor("return process")()` escapa), exatamente como o próprio mongosh, que roda JavaScript
// arbitrário. Não execute scripts de origem desconhecida.
// ---------------------------------------------------------------------------------------------------------------------

/** Quantos documentos um `toArray()` explícito do usuário pode ler antes de recusar (evita estourar a memória). */
const SCRIPT_MAX_DOCS = 100_000;
const SYNC_TIMEOUT_MS = 15_000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const mongo = () => require('mongodb') as typeof import('mongodb');
const acorn = () => require('acorn') as typeof import('acorn');

export interface ShellEnv {
  client: MongoClient;
  /** Banco que `db` representa no início do script. */
  defaultDb: string;
  maxRows: number;
  /** Aborta a operação em andamento (cancelar). */
  signal: AbortSignal;
}

export type ShellResult =
  | { kind: 'docs'; docs: unknown[]; truncated: boolean }
  | { kind: 'value'; value: unknown };

/** Cursor do shell: encadeável como no mongosh, e lido com limite quando é o resultado final. */
class ShellCursor {
  constructor(private readonly cursor: Any, private readonly env: ShellEnv) {}

  private chain(method: string, ...args: unknown[]): this {
    if (typeof this.cursor[method] !== 'function') throw new Error(t('{0}() does not exist on this type of cursor.', method));
    this.cursor[method](...args);
    return this;
  }
  sort(spec: unknown, direction?: unknown) {
    return direction === undefined ? this.chain('sort', spec) : this.chain('sort', spec, direction);
  }
  limit(n: number) {
    return this.chain('limit', n);
  }
  skip(n: number) {
    return this.chain('skip', n);
  }
  project(spec: unknown) {
    return this.chain('project', spec);
  }
  hint(spec: unknown) {
    return this.chain('hint', spec);
  }
  batchSize(n: number) {
    return this.chain('batchSize', n);
  }
  maxTimeMS(ms: number) {
    return this.chain('maxTimeMS', ms);
  }
  collation(spec: unknown) {
    return this.chain('collation', spec);
  }
  explain(verbosity?: string) {
    return this.cursor.explain(verbosity);
  }

  async toArray(): Promise<unknown[]> {
    const out: unknown[] = [];
    for await (const doc of this.cursor) {
      out.push(doc);
      if (out.length > SCRIPT_MAX_DOCS) {
        throw new Error(t('toArray() went over {0} documents; use limit() or filter more.', num(SCRIPT_MAX_DOCS)));
      }
    }
    return out;
  }
  async itcount(): Promise<number> {
    let n = 0;
    for await (const doc of this.cursor) {
      void doc;
      n++;
    }
    return n;
  }
  async forEach(fn: (doc: unknown) => void): Promise<void> {
    for await (const doc of this.cursor) fn(doc);
  }
  next() {
    return this.cursor.next();
  }
  hasNext() {
    return this.cursor.hasNext();
  }

  /** Lê até `max` documentos e diz se havia mais (o cursor é fechado ao sair do loop). */
  async read(max = this.env.maxRows): Promise<{ docs: unknown[]; truncated: boolean }> {
    const docs: unknown[] = [];
    let truncated = false;
    for await (const doc of this.cursor) {
      if (docs.length >= max) {
        truncated = true;
        break;
      }
      docs.push(doc);
    }
    return { docs, truncated };
  }
}

// Posição do parâmetro `options` em cada método da coleção (para injetar o `signal` do cancelamento).
const OPTIONS_AT: Record<string, number> = {
  insertOne: 1, insertMany: 1, updateOne: 2, updateMany: 2, replaceOne: 2, deleteOne: 1, deleteMany: 1,
  findOneAndUpdate: 2, findOneAndReplace: 2, findOneAndDelete: 1, countDocuments: 1, estimatedDocumentCount: 0,
  distinct: 2, createIndex: 1, dropIndex: 1, drop: 0, bulkWrite: 1, rename: 1,
};

function withSignal(env: ShellEnv, args: unknown[], at: number): unknown[] {
  const a = [...args];
  while (a.length < at) a.push(undefined);
  a[at] = { ...((a[at] as object | undefined) ?? {}), signal: env.signal };
  return a;
}

function makeCollection(env: ShellEnv, dbName: string, name: string): Any {
  const coll = () => env.client.db(dbName).collection(name);
  const api: Record<string, unknown> = {
    getName: () => name,
    getFullName: () => `${dbName}.${name}`,
    find: (filter: unknown = {}, projection?: unknown) =>
      new ShellCursor(coll().find(filter as object, { projection: projection as object, signal: env.signal }), env),
    findOne: (filter: unknown = {}, projection?: unknown) =>
      coll().findOne(filter as object, { projection: projection as object, signal: env.signal }),
    aggregate: (pipeline: unknown[] = [], options?: object) =>
      new ShellCursor(coll().aggregate(pipeline as object[], { ...options, signal: env.signal }), env),
    count: (filter: unknown = {}) => coll().countDocuments(filter as object, { signal: env.signal }),
    getIndexes: () => coll().indexes(),
  };
  for (const [method, at] of Object.entries(OPTIONS_AT)) {
    api[method] = (...args: unknown[]) => (coll() as Any)[method](...withSignal(env, args, at));
  }
  // O driver devolve objetos internos (Collection, BulkWriteResult) que não cabem numa tabela: respostas legíveis, como no mongosh.
  api.rename = api.renameCollection = async (to: string, options?: object) => {
    await coll().rename(to, options as object);
    return { ok: 1 };
  };
  api.bulkWrite = async (operations: unknown[], options?: object) => {
    const r = (await coll().bulkWrite(operations as Any[], options as Any)) as Any;
    return {
      acknowledged: true,
      insertedCount: r.insertedCount, matchedCount: r.matchedCount, modifiedCount: r.modifiedCount,
      deletedCount: r.deletedCount, upsertedCount: r.upsertedCount, insertedIds: r.insertedIds, upsertedIds: r.upsertedIds,
    };
  };
  return new Proxy(api, {
    get(target, prop) {
      if (typeof prop !== 'string' || prop in target) return Reflect.get(target, prop);
      if (prop === 'then') return undefined; // não pode parecer uma Promise (senão `await db.x` travaria)
      return makeCollection(env, dbName, `${name}.${prop}`); // db.system.users
    },
  });
}

function makeDb(env: ShellEnv, name: string): Any {
  const db = () => env.client.db(name);
  const api: Record<string, unknown> = {
    getName: () => name,
    getSiblingDB: (other: string) => makeDb(env, other),
    getCollection: (coll: string) => makeCollection(env, name, coll),
    getCollectionNames: async () => (await db().listCollections({}, { nameOnly: true, signal: env.signal }).toArray()).map((c) => c.name).sort(),
    runCommand: (cmd: object) => db().command(cmd, { signal: env.signal }),
    adminCommand: (cmd: object) => env.client.db('admin').command(cmd, { signal: env.signal }),
    // sem `signal`: nesta operação o driver repassaria o campo ao servidor, que o recusa ("create.signal is an unknown field")
    createCollection: async (coll: string, options?: object) => {
      await db().createCollection(coll, options as object);
      return { ok: 1 };
    },
    dropDatabase: () => db().dropDatabase({ signal: env.signal } as object),
    stats: () => db().command({ dbStats: 1 }, { signal: env.signal }),
  };
  return new Proxy(api, {
    get(target, prop) {
      if (typeof prop !== 'string' || prop in target) return Reflect.get(target, prop);
      if (prop === 'then') return undefined;
      return makeCollection(env, name, prop);
    },
  });
}

/** Construtores do shell (`ObjectId("…")`, `ISODate()`…): chamáveis com ou sem `new`. */
function helpers(): Record<string, unknown> {
  const m = mongo();
  const callable = (Cls: new (...a: Any[]) => unknown) => {
    const f = function (...args: unknown[]) {
      return new Cls(...args);
    };
    f.prototype = Cls.prototype;
    return f;
  };
  return {
    ObjectId: callable(m.ObjectId),
    UUID: callable(m.UUID),
    ISODate: (s?: string | number) => (s === undefined ? new Date() : new Date(s)),
    NumberLong: (v: string | number) => (typeof v === 'number' ? m.Long.fromNumber(v) : m.Long.fromString(String(v))),
    NumberInt: (v: string | number) => new m.Int32(Number(v)),
    NumberDecimal: (v: string | number) => m.Decimal128.fromString(String(v)),
    Timestamp: (t: number, i: number) => new m.Timestamp({ t, i }),
    MinKey: () => new m.MinKey(),
    MaxKey: () => new m.MaxKey(),
    BinData: (subtype: number, base64: string) => new m.Binary(Buffer.from(base64, 'base64'), subtype),
  };
}

/** `use x` / `show dbs` / `show collections` (que não são JavaScript) viram as chamadas equivalentes. */
export function translateShellCommands(script: string): string {
  return script
    .replace(/^[ \t]*use[ \t]+([A-Za-z0-9_.-]+)[ \t]*;?[ \t]*$/gm, (_m, name: string) => `db = db.getSiblingDB(${JSON.stringify(name)});`)
    .replace(/^[ \t]*show[ \t]+(?:dbs|databases)[ \t]*;?[ \t]*$/gim, '__showDbs();')
    .replace(/^[ \t]*show[ \t]+(?:collections|tables)[ \t]*;?[ \t]*$/gim, '__showCollections();');
}

/** Árvore sintática do script já traduzido (como ele roda: `await` e `return` valem no nível de cima). Lança em erro de sintaxe. */
export function parseShell(code: string): import('acorn').Program {
  return acorn().parse(code, { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true });
}

/** Os construtores que o shell oferece (`ObjectId("…")`…), além de `Date`. */
export const SHELL_HELPERS: ReadonlySet<string> = new Set(['ObjectId', 'UUID', 'ISODate', 'NumberLong', 'NumberInt', 'NumberDecimal', 'Timestamp', 'MinKey', 'MaxKey', 'BinData', 'Date']);

/**
 * Prepara o script: traduz `use x` / `show dbs` / `show collections` (que não são JavaScript) e faz o valor da ÚLTIMA
 * expressão ser o resultado, como no mongosh. Tudo roda dentro de uma função assíncrona, então `await` funciona.
 */
export function prepareScript(script: string): string {
  const code = translateShellCommands(script);
  let ast: import('acorn').Program;
  try {
    ast = parseShell(code);
  } catch (e) {
    throw new Error(t('Syntax error: {0}', e instanceof Error ? e.message : String(e)));
  }
  const last = ast.body[ast.body.length - 1];
  // Usa o intervalo do COMANDO (não de `expression`): numa expressão entre parênteses, `({ a: 1 })`, o fim da expressão
  // vem antes do ")" e cortaria o parêntese de fechamento.
  const body =
    last?.type === 'ExpressionStatement'
      ? `${code.slice(0, last.start)}return (${code.slice(last.start, last.end).replace(/;\s*$/, '')}\n);${code.slice(last.end)}`
      : code;
  return `(async () => {\n${body}\n})()`;
}

/** Executa um script e devolve o resultado cru (documentos BSON ou um valor). */
export async function runShell(script: string, env: ShellEnv): Promise<ShellResult> {
  const code = prepareScript(script);
  const sandbox: Record<string, unknown> = {
    ...helpers(),
    db: makeDb(env, env.defaultDb),
    __showDbs: async () => (await env.client.db('admin').admin().listDatabases({ authorizedDatabases: true })).databases,
    __showCollections: () => (sandbox.db as Any).getCollectionNames(),
  };
  const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
  const value: unknown = await vm.runInContext(code, context, { timeout: SYNC_TIMEOUT_MS });
  if (value instanceof ShellCursor) {
    const { docs, truncated } = await value.read(env.maxRows);
    return { kind: 'docs', docs, truncated };
  }
  return { kind: 'value', value };
}
