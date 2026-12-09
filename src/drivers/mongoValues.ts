import { types as utilTypes } from 'node:util';
import type { Column, JsonValue, QueryResult } from '../core/types';
import { t } from '../core/i18n';
import { bytesToHex } from '../core/values';

// ---------------------------------------------------------------------------------------------------------------------
// Valores BSON → o que aparece no grid. Sem depender do driver: reconhece os tipos pelo `_bsontype`, e Date/RegExp por
// `util.types` (que funciona entre contextos do `vm`, onde `instanceof` não funciona).
// ---------------------------------------------------------------------------------------------------------------------

type Bsonish = { _bsontype?: string; [key: string]: unknown };

const MAX_DEPTH = 30;
const MAX_COLUMNS = 200;
/** Teto de nós visitados numa conversão: segunda barreira contra estruturas enormes ou cíclicas. */
const MAX_NODES = 200_000;

const isBinary = (v: unknown): v is Uint8Array => v instanceof Uint8Array || utilTypes.isUint8Array(v);

function uuidFromBytes(bytes: Uint8Array): string {
  const h = Buffer.from(bytes).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Nome do tipo de um valor, como o `typeof` do Mongo (usado na coluna e na descrição dos campos). */
export function typeOfValue(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  switch (typeof v) {
    case 'string':
      return 'string';
    case 'boolean':
      return 'bool';
    case 'number':
      return Number.isInteger(v) ? 'int' : 'double';
    case 'bigint':
      return 'long';
    default:
      break;
  }
  if (utilTypes.isDate(v)) return 'date';
  if (utilTypes.isRegExp(v)) return 'regex';
  if (Array.isArray(v)) return 'array';
  if (isBinary(v) && !(v as unknown as Bsonish)._bsontype) return 'binary';
  const b = v as Bsonish;
  switch (b._bsontype) {
    case 'ObjectId':
    case 'ObjectID':
      return 'objectid';
    case 'Long':
      return 'long';
    case 'Decimal128':
      return 'decimal';
    case 'Int32':
      return 'int';
    case 'Double':
      return 'double';
    case 'Binary':
      return (b as { sub_type?: number }).sub_type === 4 ? 'uuid' : 'binary';
    case 'UUID':
      return 'uuid';
    case 'Timestamp':
      return 'timestamp';
    case 'BSONRegExp':
      return 'regex';
    case undefined:
      return 'object';
    default:
      return String(b._bsontype).replace(/^BSON/, '').toLowerCase();
  }
}

/**
 * Objeto "de dados" (literal `{}` ou sem protótipo), inclusive o criado em outro contexto do `vm`.
 * Instâncias de classe — Collection, Db, MongoClient do driver — NÃO são: percorrê-las arrastaria o cliente inteiro.
 */
export function isPlainObject(v: unknown): boolean {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v) as { constructor?: { name?: string } } | null;
  return proto === null || proto.constructor?.name === 'Object';
}

/** Valor BSON → JSON legível (ObjectId vira o hex, Date vira ISO, Long/Decimal128 viram texto sem perda…). */
export function toDisplay(v: unknown, depth = 0, budget: { nodes: number } = { nodes: 0 }): JsonValue {
  if (++budget.nodes > MAX_NODES) return '[…]';
  if (v === null || v === undefined) return null;
  switch (typeof v) {
    case 'string':
    case 'boolean':
      return v;
    case 'number':
      return Number.isFinite(v) ? v : String(v);
    case 'bigint':
      return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString();
    case 'function':
    case 'symbol':
      return String(v);
    default:
      break;
  }
  if (depth > MAX_DEPTH) return '[…]';
  if (utilTypes.isDate(v)) return Number.isNaN((v as Date).getTime()) ? null : (v as Date).toISOString();
  if (utilTypes.isRegExp(v)) return String(v);
  if (Array.isArray(v)) return v.map((x) => toDisplay(x, depth + 1, budget));
  if (utilTypes.isNativeError(v)) return `${(v as Error).name}: ${(v as Error).message}`;
  const b = v as Bsonish;
  switch (b._bsontype) {
    case 'ObjectId':
    case 'ObjectID':
      return (b as unknown as { toHexString(): string }).toHexString();
    case 'Long': {
      const s = (b as unknown as { toString(): string }).toString();
      const n = Number(s);
      return Number.isSafeInteger(n) ? n : s;
    }
    case 'Decimal128':
      return (b as unknown as { toString(): string }).toString();
    case 'Int32':
    case 'Double':
      return (b as unknown as { valueOf(): number }).valueOf();
    case 'Binary': {
      const bin = b as unknown as { sub_type: number; buffer: Uint8Array; position?: number };
      const bytes = bin.buffer.subarray(0, bin.position ?? bin.buffer.length);
      return bin.sub_type === 4 && bytes.length === 16 ? uuidFromBytes(bytes) : bytesToHex(bytes);
    }
    case 'UUID':
      return (b as unknown as { toHexString(dashes?: boolean): string }).toHexString(true);
    case 'Timestamp': {
      const t = b as unknown as { t: number; i: number };
      return `Timestamp(${t.t}, ${t.i})`;
    }
    case 'BSONRegExp':
      return `/${b.pattern}/${b.options}`;
    case 'MinKey':
      return 'MinKey';
    case 'MaxKey':
      return 'MaxKey';
    case 'Code':
      return String(b.code ?? '');
    case 'DBRef':
      return { $ref: toDisplay(b.collection, depth + 1, budget), $id: toDisplay(b.oid, depth + 1, budget) };
    case 'BSONSymbol':
      return String(b.value ?? '');
    default:
      break;
  }
  if (isBinary(v)) return bytesToHex(v);
  if (v instanceof Map) return Object.fromEntries([...v].map(([k, x]) => [String(k), toDisplay(x, depth + 1, budget)]));
  if (!isPlainObject(v)) return `[${(Object.getPrototypeOf(v) as { constructor?: { name?: string } } | null)?.constructor?.name ?? t('object')}]`;
  const out: { [key: string]: JsonValue } = {};
  for (const [k, x] of Object.entries(v as object)) out[k] = toDisplay(x, depth + 1, budget);
  return out;
}

type Shaped = Omit<QueryResult, 'durationMs'>;
const col = (name: string, type: string): Column => ({ name, type });

const NUMERIC_TYPES = new Set(['int', 'double', 'long', 'decimal']);

/** Tipos observados num conjunto de valores: um só; só números misturados (int e double) = "number"; senão "mixed". */
function summarizeTypes(types: Iterable<string>): string {
  const real = [...new Set(types)].filter((t) => t !== 'null');
  if (real.length === 0) return 'null';
  if (real.length === 1) return real[0]!;
  return real.every((t) => NUMERIC_TYPES.has(t)) ? 'number' : 'mixed';
}

/**
 * Documentos → tabela. Colunas = campos de primeiro nível, na ordem em que aparecem (`_id` primeiro); campo ausente
 * aparece como NULL; objetos e arrays aparecem como JSON na célula.
 */
export function docsToResult(docs: unknown[], maxRows: number, truncated: boolean): Shaped {
  const names: string[] = [];
  const seen = new Map<string, Set<string>>();
  const plain: Array<Record<string, unknown>> = [];
  for (const d of docs) {
    const doc = isPlainObject(d) ? (d as Record<string, unknown>) : { value: d };
    plain.push(doc);
    for (const [k, x] of Object.entries(doc)) {
      let set = seen.get(k);
      if (!set) {
        if (seen.size >= MAX_COLUMNS) continue;
        set = new Set();
        seen.set(k, set);
        names.push(k);
      }
      set.add(typeOfValue(x));
    }
  }
  if (names.includes('_id')) names.splice(0, names.length, '_id', ...names.filter((n) => n !== '_id'));
  const shown = plain.slice(0, maxRows);
  return {
    columns: names.map((n) => col(n, summarizeTypes(seen.get(n)!))),
    rows: shown.map((doc) => names.map((n) => toDisplay(doc[n]))),
    rowCount: shown.length,
    truncated: truncated || plain.length > maxRows,
  };
}

/** Qualquer outro resultado (contagem, resposta de insertOne, lista de valores…) → tabela. */
export function valueToResult(value: unknown, maxRows: number): Shaped {
  if (value === undefined) return { columns: [], rows: [], rowCount: 0, truncated: false, message: t('Executed.') };
  if (Array.isArray(value)) {
    const allDocs = value.length > 0 && value.every((x) => isPlainObject(x) && !(x as Bsonish)._bsontype);
    if (allDocs) return docsToResult(value, maxRows, false);
    const shown = value.slice(0, maxRows);
    return {
      columns: [col('#', 'int'), col('value', summarizeTypes(value.map(typeOfValue)))],
      rows: shown.map((x, i) => [i + 1, toDisplay(x)]),
      rowCount: shown.length,
      truncated: value.length > maxRows,
    };
  }
  if (isPlainObject(value) && !(value as Bsonish)._bsontype) return docsToResult([value], maxRows, false);
  return { columns: [col('value', typeOfValue(value))], rows: [[toDisplay(value)]], rowCount: 1, truncated: false };
}
