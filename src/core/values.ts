import type { JsonValue } from './types';

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/** Converte qualquer valor devolvido por um driver para algo que sobrevive ao `JSON.stringify`/postMessage. */
export function toJsonValue(v: unknown): JsonValue {
  if (v === null || v === undefined) return null;
  switch (typeof v) {
    case 'string':
    case 'boolean':
      return v;
    case 'number':
      return Number.isFinite(v) ? v : String(v); // NaN/Infinity não existem em JSON
    case 'bigint':
      return v <= MAX_SAFE && v >= -MAX_SAFE ? Number(v) : v.toString();
    case 'object':
      break;
    default:
      return String(v);
  }
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (v instanceof Uint8Array) return bytesToHex(v);
  if (Array.isArray(v)) return v.map(toJsonValue);
  if (v instanceof Map) return Object.fromEntries([...v].map(([k, val]) => [String(k), toJsonValue(val)]));
  const obj: { [key: string]: JsonValue } = {};
  for (const [k, val] of Object.entries(v as object)) obj[k] = toJsonValue(val);
  return obj;
}

export function bytesToHex(bytes: Uint8Array, limit = 64): string {
  const head = Buffer.from(bytes.subarray(0, limit)).toString('hex');
  return `0x${head}${bytes.length > limit ? `… (${bytes.length} bytes)` : ''}`;
}

/** Aspas de identificador SQL padrão ("nome"). */
export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Literal de string SQL padrão ('texto'). */
export function quoteLiteral(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}
