import type { AnyBulkWriteOperation, Collection, Document, MongoClient } from 'mongodb';
import type { RecordColumn, RecordPage, RecordRequest, RecordStore } from '../core/records';
import type { ChangeSet } from '../core/table';
import { t, tn } from '../core/i18n';
import type { JsonValue, NodeRef } from '../core/types';
import { runShell } from './mongoShell';
import { docsToResult, isPlainObject, toDisplay, typeOfValue } from './mongoValues';
import { describeError } from './serverFields';
import { mongoValidatorValues, withAllowedValues } from '../core/allowedValues';

// ---------------------------------------------------------------------------------------------------------------------
// Dados do MongoDB na aba de dados: uma página de documentos (campos de primeiro nível viram colunas) e as alterações da grade
// (editar célula, inserir, excluir) viram updateOne/insertOne/deleteOne. O que se digita vira o TIPO que o campo já tem (ObjectId,
// data, Long, Decimal128, UUID...) e os trechos de um objeto/array que não foram mexidos voltam com o tipo original.
// ---------------------------------------------------------------------------------------------------------------------

// Carregada só quando precisa.
const mongodb = () => require('mongodb') as typeof import('mongodb');

type Family = RecordColumn['family'];
const FAMILY: Record<string, Family> = { int: 'int', long: 'int', double: 'float', number: 'float', decimal: 'decimal', bool: 'bool' };
/** Tipos que a grade mostra como texto mas que não dá para escrever de volta com segurança. */
const NOT_EDITABLE = new Set(['binary', 'regex', 'timestamp', 'minkey', 'maxkey', 'code', 'dbref', 'symbol']);
/** Linhas lidas para deduzir as colunas quando a página (ou o filtro) não traz documento nenhum. */
const SAMPLE = 50;

export interface MongoEnv {
  client(): MongoClient;
  defaultDb(): string;
}

const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;
const INTEGER = /^[+-]?\d+$/;
const BOOLS: Record<string, boolean> = { true: true, t: true, '1': true, yes: true, y: true, sim: true, s: true, false: false, f: false, '0': false, no: false, n: false, nao: false, 'não': false };
const HEX24 = /^[0-9a-f]{24}$/i;
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------------------------------------------------
// Valores: do que se digita para o tipo BSON do campo (puro; testado sem servidor)
// ---------------------------------------------------------------------------------------------------------------------

/** Texto → o tipo `type` (nomes de `typeOfValue`). `cur` é o valor que o campo já tem, para objetos e listas manterem os tipos do que não mudou. */
export function coerceByType(type: string, v: JsonValue | undefined, field: string, cur?: unknown): unknown {
  if (v === null || v === undefined) return null;
  const m = mongodb();
  const bad = (what: string) => new Error(t('Field "{0}": {1}', field, what));
  const text = typeof v === 'string' ? v.trim() : String(v);
  switch (type) {
    case 'objectid':
      if (HEX24.test(text)) return new m.ObjectId(text);
      throw bad(t('invalid ObjectId (it has 24 hexadecimal characters).'));
    case 'date': {
      const d = new Date(text);
      if (Number.isNaN(d.getTime())) throw bad(t('invalid date (use the ISO format, for example 2024-03-01T10:20:30Z).'));
      return d;
    }
    case 'long':
      if (!INTEGER.test(text)) throw bad(t('enter a whole number.'));
      return m.Long.fromString(text.replace(/^\+/, ''));
    case 'int': {
      if (!INTEGER.test(text)) throw bad(t('enter a whole number.'));
      const n = Number(text);
      return Math.abs(n) <= 2_147_483_647 ? n : m.Long.fromString(text.replace(/^\+/, '')); // não cabe em 32 bits: vira Long, não perde precisão
    }
    case 'double':
    case 'number': {
      if (!NUMBER.test(text)) throw bad(t('enter a number (use a dot as the decimal separator).'));
      const n = Number(text);
      return type === 'double' && Number.isInteger(n) ? new m.Double(n) : n; // o campo é double: 5 continua double
    }
    case 'decimal':
      if (!NUMBER.test(text)) throw bad(t('enter a number (use a dot as the decimal separator).'));
      return m.Decimal128.fromString(text.replace(/^\+/, ''));
    case 'bool': {
      if (typeof v === 'boolean') return v;
      const b = BOOLS[text.toLowerCase()];
      if (b === undefined) throw bad(t('enter true or false.'));
      return b;
    }
    case 'uuid':
      if (!UUID_TEXT.test(text)) throw bad(t('invalid UUID.'));
      return new m.UUID(text);
    case 'string':
      return typeof v === 'string' ? v : String(v); // texto fica como foi digitado (sem tirar espaços)
    case 'object':
    case 'array': {
      if (typeof v !== 'string') return reconcile(cur, v);
      let parsed: unknown;
      try {
        parsed = JSON.parse(v);
      } catch (e) {
        throw bad(t('invalid JSON ({0}).', e instanceof Error ? e.message : String(e)));
      }
      if (parsed === null || typeof parsed !== 'object') throw bad(type === 'array' ? t('the field is a list: enter JSON ({…} or […]).') : t('the field is an object: enter JSON ({…} or […]).'));
      return reconcile(cur, parsed);
    }
    default:
      if (NOT_EDITABLE.has(type)) throw bad(t('fields of type {0} cannot be edited in the grid.', type));
      return v; // sem tipo definido (campo novo, só null, misturado): vale o que foi digitado
  }
}

/** O valor novo de um campo, no tipo que o campo já tem; `hint` (o tipo da coluna) vale quando o campo está ausente ou é null. */
export function coerceValue(cur: unknown, v: JsonValue | undefined, hint: string | undefined, field: string): unknown {
  const type = cur === undefined || cur === null ? hint ?? 'mixed' : typeOfValue(cur);
  return coerceByType(type, v, field, cur);
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(toDisplay(a)) === JSON.stringify(b);

/**
 * Objeto ou lista que a pessoa editou como JSON: o que não mudou volta com o tipo original (ObjectId, data, Long... dentro do
 * objeto aparecem como texto/número no JSON), e o que mudou e era desses tipos é convertido de volta pelo tipo antigo.
 */
export function reconcile(cur: unknown, next: unknown): unknown {
  if (Array.isArray(next)) {
    const c = Array.isArray(cur) ? cur : [];
    return next.map((x, i) => reconcile(c[i], x));
  }
  if (next !== null && typeof next === 'object') {
    const c = isPlainObject(cur) ? (cur as Record<string, unknown>) : {};
    return Object.fromEntries(Object.entries(next as Record<string, unknown>).map(([k, x]) => [k, reconcile(c[k], x)]));
  }
  if (cur === undefined || cur === null) return next;
  if (same(cur, next)) return cur; // não mexeu: o original, com o tipo
  const type = typeOfValue(cur);
  if ((type === 'objectid' || type === 'date' || type === 'long' || type === 'decimal' || type === 'uuid') && (typeof next === 'string' || typeof next === 'number')) {
    return coerceByType(type, next as JsonValue, t('(inside the object)'), cur);
  }
  return next;
}

/** Os `_id` que o texto da grade pode representar, do mais provável ao menos (o tipo da coluna `_id` vem primeiro). */
export function idCandidates(display: JsonValue | undefined, idType?: string): unknown[] {
  const m = mongodb();
  if (display === null || display === undefined) return [];
  const text = String(display).trim();
  const byType: Record<string, unknown[]> = {
    objectid: HEX24.test(text) ? [new m.ObjectId(text)] : [],
    uuid: UUID_TEXT.test(text) ? [new m.UUID(text)] : [],
    number: [],
    string: [typeof display === 'string' ? display : String(display)],
  };
  if (INTEGER.test(text)) {
    const n = Number(text);
    byType.number!.push(...(Number.isSafeInteger(n) ? [n] : [m.Long.fromString(text.replace(/^\+/, ''))]));
  } else if (NUMBER.test(text)) byType.number!.push(Number(text));
  const order = [idType === 'long' || idType === 'int' || idType === 'double' || idType === 'decimal' ? 'number' : idType, 'objectid', 'uuid', 'number', 'string'];
  const out: unknown[] = [];
  for (const k of order) for (const c of byType[k ?? ''] ?? []) if (!out.some((o) => String(o) === String(c) && typeof o === typeof c)) out.push(c);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Leitura
// ---------------------------------------------------------------------------------------------------------------------

/** O filtro digitado (`{ nome: "ana", idade: { $gt: 18 } }`, com `ObjectId("…")`, `ISODate("…")`, /regex/) como objeto. */
async function evalFilter(env: MongoEnv, text: string): Promise<Document> {
  const source = text.trim();
  if (!source) return {};
  let out;
  try {
    out = await runShell(`(${source})`, { client: env.client(), defaultDb: env.defaultDb(), maxRows: 1, signal: new AbortController().signal });
  } catch (e) {
    throw new Error(t('Invalid filter: {0}', e instanceof Error ? e.message : String(e)));
  }
  if (out.kind !== 'value' || !isPlainObject(out.value)) throw new Error(t('The filter is a MongoDB object: { field: value }, for example { name: "alice" } or { age: { $gt: 18 } }.'));
  return out.value as Document;
}

const nameOf = (ref: NodeRef): [string, string] => [ref.path[0]!, ref.path[1]!];

function columnOf(name: string, type: string, readOnly: boolean): RecordColumn {
  const id = name === '_id';
  return {
    name,
    type,
    family: FAMILY[type] ?? 'text',
    nullable: !id,
    pk: id,
    auto: id,
    editable: !readOnly && !id && !name.includes('.') && !name.startsWith('$') && !NOT_EDITABLE.has(type),
  };
}

const typesOf = (cols: Array<{ name: string; type: string }>) => new Map(cols.map((c) => [c.name, c.type]));

/** Tipos das colunas vistos na última leitura de cada coleção (o que se insere e se edita usa o tipo da coluna). */
const knownTypes = new Map<string, Map<string, string>>();
const keyOfRef = (ref: NodeRef) => ref.path.slice(0, 2).join('\u0000');

/** Bancos do próprio MongoDB (usuários e papéis em admin, oplog em local, sessões e shards em config). */
export const SYSTEM_DATABASES: ReadonlySet<string> = new Set(['admin', 'local', 'config']);
/** Banco do sistema ou coleção `system.*` (views, perfil, buckets de série temporal...): a grade só lê; para mudar, use o shell. */
export const isSystemCollection = (db: string, coll: string): boolean => SYSTEM_DATABASES.has(db) || coll.startsWith('system.');

/** As listas de valores do validador da coleção (`$jsonSchema` com enum, `$in`): sem permissão ou sem validador, nenhuma. */
async function validatorValues(env: MongoEnv, dbName: string, collName: string): Promise<Map<string, string[]>> {
  try {
    const [info] = await env.client().db(dbName).listCollections({ name: collName }).toArray();
    const options = (info as { options?: { validator?: unknown } } | undefined)?.options;
    return mongoValidatorValues(options?.validator);
  } catch {
    return new Map();
  }
}

async function sampleColumns(coll: Collection): Promise<Array<{ name: string; type: string }>> {
  const docs = await coll.find({}, { limit: SAMPLE, promoteValues: false }).toArray();
  return docsToResult(docs, SAMPLE, false).columns;
}

export async function readDocuments(env: MongoEnv, ref: NodeRef, req: RecordRequest): Promise<RecordPage> {
  const started = performance.now();
  const [dbName, collName] = nameOf(ref);
  const coll = env.client().db(dbName).collection(collName);
  const filter = await evalFilter(env, req.filter);
  // a ordem desempata por _id, senão páginas com valores repetidos pulam ou repetem documentos
  const sort: Array<[string, 1 | -1]> = req.sort.map((s) => [s.column, s.desc ? -1 : 1]);
  if (!sort.some(([f]) => f === '_id')) sort.push(['_id', 1]);
  let docs: Document[];
  try {
    // promoteValues: false → Int32, Long e Double chegam como são (senão um Long pequeno parece int e um double inteiro parece int)
    docs = await coll.find(filter, { sort, skip: req.page * req.pageSize, limit: req.pageSize + 1, promoteValues: false }).toArray();
  } catch (e) {
    throw new Error(describeError(e));
  }
  const hasNext = docs.length > req.pageSize;
  const shaped = docsToResult(hasNext ? docs.slice(0, req.pageSize) : docs, req.pageSize, false);
  let columns = shaped.columns;
  if (columns.length === 0) columns = await sampleColumns(coll);
  if (columns.length === 0) columns = [{ name: '_id', type: 'objectid' }];
  knownTypes.set(keyOfRef(ref), typesOf(columns));
  const readOnlyReason = isSystemCollection(dbName, collName)
    ? t('System objects are read-only here: change them through the query editor.')
    : ref.kind === 'view'
      ? t('MongoDB views are read-only.')
      : undefined;
  // as colunas da amostra podem ser mais que as do resultado: completa as linhas com null na ordem das colunas finais
  const index = new Map(shaped.columns.map((c, i) => [c.name, i]));
  const rows = shaped.rows.map((r) => columns.map((c) => (index.has(c.name) ? r[index.get(c.name)!]! : null)));
  const allowed = readOnlyReason ? new Map<string, string[]>() : await validatorValues(env, dbName, collName);
  return {
    columns: withAllowedValues(columns.map((c) => columnOf(c.name, c.type, !!readOnlyReason)), allowed),
    rows,
    primaryKey: ['_id'],
    hasNext,
    ...(readOnlyReason ? { readOnlyReason } : {}),
    placeholder: t('MongoDB filter: { field: value }, e.g. { name: "alice" } or { age: { $gt: 18 } } — Enter applies'),
    durationMs: Math.round(performance.now() - started),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Escrita
// ---------------------------------------------------------------------------------------------------------------------

async function resolveDocument(coll: Collection, display: JsonValue | undefined, idType: string | undefined): Promise<{ id: unknown; doc: Document }> {
  for (const candidate of idCandidates(display, idType)) {
    const doc = await coll.findOne({ _id: candidate as never }, { promoteValues: false });
    if (doc) return { id: doc._id, doc };
  }
  throw new Error(t('The document with _id {0} no longer exists (did another session change or delete it?). Nothing was written.', String(display)));
}

function assertEditableField(name: string): void {
  if (name === '_id') throw new Error(t("A document's _id cannot be changed."));
  if (name.includes('.') || name.startsWith('$')) throw new Error(t('The field "{0}" has a name the grid cannot write (a dot or $).', name));
}

export async function writeDocuments(env: MongoEnv, ref: NodeRef, changes: ChangeSet): Promise<{ changes: number }> {
  if (ref.kind === 'view') throw new Error(t('MongoDB views are read-only.'));
  const [dbName, collName] = nameOf(ref);
  if (isSystemCollection(dbName, collName)) throw new Error(t('System objects are read-only here: change them through the query editor.'));
  const coll = env.client().db(dbName).collection(collName);
  const types = knownTypes.get(keyOfRef(ref)) ?? typesOf(await sampleColumns(coll));
  const ops: Array<AnyBulkWriteOperation<Document>> = [];
  let matched = 0;
  let deleted = 0;
  let inserted = 0;
  // tudo é resolvido e convertido ANTES de gravar: um valor inválido ou um documento que sumiu não deixa metade aplicada
  for (const d of changes.deletes) {
    const { id } = await resolveDocument(coll, d.key._id, types.get('_id'));
    ops.push({ deleteOne: { filter: { _id: id as never } } });
    deleted++;
  }
  for (const u of changes.updates) {
    const { id, doc } = await resolveDocument(coll, u.key._id, types.get('_id'));
    const $set: Record<string, unknown> = {};
    for (const [field, v] of Object.entries(u.set)) {
      assertEditableField(field);
      $set[field] = coerceValue(doc[field], v, types.get(field), field);
    }
    if (Object.keys($set).length === 0) continue;
    ops.push({ updateOne: { filter: { _id: id as never }, update: { $set } } });
    matched++;
  }
  for (const row of changes.inserts) {
    const document: Document = {};
    for (const [field, v] of Object.entries(row)) {
      if (v === undefined) continue;
      if (field === '_id') {
        if (v === null || v === '') continue; // em branco: o servidor gera
        document._id = coerceByType(types.get('_id') ?? 'mixed', v, '_id');
        continue;
      }
      assertEditableField(field);
      document[field] = coerceByType(types.get(field) ?? 'mixed', v, field);
    }
    ops.push({ insertOne: { document } });
    inserted++;
  }
  if (ops.length === 0) return { changes: 0 };
  let result;
  try {
    result = await coll.bulkWrite(ops, { ordered: true });
  } catch (e) {
    const done = (e as { result?: { insertedCount?: number; modifiedCount?: number; deletedCount?: number; matchedCount?: number } }).result;
    const count = done ? (done.insertedCount ?? 0) + (done.matchedCount ?? 0) + (done.deletedCount ?? 0) : 0;
    throw new Error(`${describeError(e)}${count > 0 ? ' ' + tn('({0} change was written before the error: the MongoDB of this connection does not roll back)', '({0} changes were written before the error: the MongoDB of this connection does not roll back)', count) : ''}`);
  }
  if (result.deletedCount !== deleted || result.matchedCount !== matched || result.insertedCount !== inserted) {
    throw new Error(t('MongoDB confirmed {0} insert(s), {1} update(s) and {2} delete(s), but {3}, {4} and {5} were expected: check the collection (the write is not rolled back).', result.insertedCount, result.matchedCount, result.deletedCount, inserted, matched, deleted));
  }
  return { changes: ops.length };
}

export function mongoRecords(env: MongoEnv): RecordStore {
  return {
    read: (ref, req) => readDocuments(env, ref, req),
    write: (ref, changes) => writeDocuments(env, ref, changes),
    title: (ref) => ref.path.slice(0, 2).join('.'),
  };
}
