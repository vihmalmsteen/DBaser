import type { Column, JsonValue, QueryResult } from '../core/types';
import { t } from '../core/i18n';
import { toJsonValue } from '../core/values';

// ---------------------------------------------------------------------------------------------------------------------
// Parte pura do driver Redis (sem rede): linha de comando → argumentos, e resposta → tabela.
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Divide uma linha de comando como o redis-cli: espaços separam argumentos; "aspas duplas" aceitam escapes
 * (\n \r \t \b \a \xHH \" \\); 'aspas simples' só aceitam \'.
 */
export function splitArgs(line: string): string[] {
  const args: string[] = [];
  const n = line.length;
  let i = 0;
  while (i < n) {
    while (i < n && /\s/.test(line[i]!)) i++;
    if (i >= n) break;
    let cur = '';
    const quote = line[i]!;
    if (quote === '"' || quote === "'") {
      i++;
      let closed = false;
      while (i < n) {
        const ch = line[i]!;
        if (quote === '"' && ch === '\\' && i + 1 < n) {
          const next = line[i + 1]!;
          const hex = line.slice(i + 2, i + 4);
          if (next === 'x' && /^[0-9a-fA-F]{2}$/.test(hex)) {
            cur += String.fromCharCode(parseInt(hex, 16));
            i += 4;
          } else {
            cur += next === 'n' ? '\n' : next === 'r' ? '\r' : next === 't' ? '\t' : next === 'b' ? '\b' : next === 'a' ? '\x07' : next;
            i += 2;
          }
        } else if (quote === "'" && ch === '\\' && line[i + 1] === "'") {
          cur += "'";
          i += 2;
        } else if (ch === quote) {
          closed = true;
          i++;
          break;
        } else {
          cur += ch;
          i++;
        }
      }
      if (!closed) throw new Error(quote === '"' ? t('Unclosed double quotes.') : t('Unclosed single quotes.'));
      if (i < n && !/\s/.test(line[i]!)) throw new Error(t('A space must follow the closing quote.'));
    } else {
      while (i < n && !/\s/.test(line[i]!)) cur += line[i++];
    }
    args.push(cur);
  }
  return args;
}

/** Põe aspas num argumento só se for preciso (inverso de `splitArgs`). */
export function quoteArg(s: string): string {
  if (/^[A-Za-z0-9_.:/@+-]+$/.test(s)) return s;
  const body = s.replace(/[\\"\n\r\t\x00-\x1f]/g, (c) => {
    if (c === '\\') return '\\\\';
    if (c === '"') return '\\"';
    if (c === '\n') return '\\n';
    if (c === '\r') return '\\r';
    if (c === '\t') return '\\t';
    return `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`;
  });
  return `"${body}"`;
}

/** Escapa os curingas do MATCH (`* ? [ ] \`) para casar um prefixo literal. */
export function escapeGlob(s: string): string {
  return s.replace(/[\\*?[\]]/g, '\\$&');
}

export function formatTtl(ms: number): string {
  if (ms < 0) return '';
  const s = Math.round(ms / 1000);
  if (s < 90) return `${s}s`;
  if (s < 5400) return `${Math.round(s / 60)}min`;
  if (s < 129_600) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86_400)}d`;
}

/** `INFO keyspace` → [{ db: 0, keys: 12 }, …] */
export function parseKeyspace(info: string): Array<{ db: number; keys: number }> {
  const out: Array<{ db: number; keys: number }> = [];
  for (const line of info.split(/\r?\n/)) {
    const m = /^db(\d+):keys=(\d+)/.exec(line);
    if (m) out.push({ db: Number(m[1]), keys: Number(m[2]) });
  }
  return out;
}

/** Comando (uma ou mais linhas) que mostra o conteúdo de uma chave, conforme o tipo. */
export function previewCommand(type: string, key: string, limit: number): string {
  const k = quoteArg(key);
  switch (type) {
    case 'string':
      return `GET ${k}`;
    case 'hash':
      return `HSCAN ${k} 0 COUNT ${limit}`;
    case 'list':
      return `LRANGE ${k} 0 ${limit - 1}`;
    case 'set':
      return `SSCAN ${k} 0 COUNT ${limit}`;
    case 'zset':
      return `ZRANGE ${k} 0 ${limit - 1} WITHSCORES`;
    case 'stream':
      return `XRANGE ${k} - + COUNT ${limit}`;
    case 'ReJSON-RL':
      return `JSON.GET ${k}`;
    case 'none':
      throw new Error(t('The key no longer exists.'));
    default:
      throw new Error(t('Cannot show keys of type "{0}".', type));
  }
}

// Respostas "OK" são status, exceto destes comandos, em que "OK" pode ser o valor guardado.
const RETURNS_VALUES = new Set(['GET', 'GETDEL', 'GETEX', 'GETSET', 'HGET', 'LINDEX', 'LPOP', 'RPOP', 'RPOPLPUSH', 'LMOVE', 'SPOP', 'SRANDMEMBER', 'ECHO', 'JSON.GET']);
// Comandos cuja resposta (lista plana) é de pares campo/valor.
const FIELD_VALUE = new Set(['HGETALL', 'MEMORY STATS', 'CONFIG GET', 'XINFO STREAM', 'XINFO CONSUMERS', 'XINFO GROUPS']);
const SCANS = new Set(['SCAN', 'SSCAN', 'HSCAN', 'ZSCAN']);

type ShapedReply = Omit<QueryResult, 'durationMs'>;

const col = (name: string, type: string): Column => ({ name, type });
const typeOf = (values: unknown[]) => (values.length > 0 && values.every((v) => typeof v === 'number') ? 'integer' : 'string');

/** Transforma a resposta crua de um comando numa tabela, conforme o que o comando devolve. */
export function shapeReply(command: string, args: string[], reply: unknown, maxRows: number): ShapedReply {
  const cmd = command.toUpperCase();
  const sub = (args[0] ?? '').toUpperCase();
  const full = `${cmd} ${sub}`.trim();
  const finish = (columns: Column[], all: JsonValue[][], message?: string): ShapedReply => {
    const truncated = all.length > maxRows;
    const rows = truncated ? all.slice(0, maxRows) : all;
    return { columns, rows, rowCount: rows.length, truncated, ...(message ? { message } : {}) };
  };

  if (reply === null || reply === undefined) return finish([col('value', 'nil')], [[null]]);

  if (typeof reply === 'string') {
    if (reply === 'OK' && !RETURNS_VALUES.has(cmd)) return { columns: [], rows: [], rowCount: 0, truncated: false, message: 'OK' };
    if (cmd === 'INFO') return shapeInfo(reply, finish);
    if (full === 'CLIENT LIST') {
      return finish([col('client', 'string')], reply.split(/\r?\n/).filter(Boolean).map((l) => [l]));
    }
    return finish([col('value', 'string')], [[reply]]);
  }
  if (typeof reply === 'number' || typeof reply === 'bigint') return finish([col('value', 'integer')], [[toJsonValue(reply)]]);
  if (!Array.isArray(reply)) return finish([col('value', 'string')], [[toJsonValue(reply)]]);

  if (SCANS.has(cmd) && reply.length === 2 && Array.isArray(reply[1])) {
    const items = reply[1] as unknown[];
    const next = String(reply[0]);
    const note = next === '0' ? t('Scan complete (cursor 0).') : t('There are more results: repeat the command with cursor {0}.', next);
    if (cmd === 'HSCAN' || cmd === 'ZSCAN') return finish(pairColumns(cmd === 'ZSCAN'), toPairs(items), note);
    return finish([col(cmd === 'SCAN' ? 'key' : 'member', 'string')], items.map((v) => [toJsonValue(v)]), note);
  }
  if (FIELD_VALUE.has(cmd) || FIELD_VALUE.has(full)) return finish(pairColumns(false), toPairs(reply));
  const zset = cmd.startsWith('Z') && args.some((a) => a.toUpperCase() === 'WITHSCORES');
  if (zset || cmd === 'ZPOPMIN' || cmd === 'ZPOPMAX') return finish(pairColumns(true), toPairs(reply));

  const rows = reply.map((v, i) => [i + 1, toJsonValue(v)] as JsonValue[]);
  return finish([col('#', 'integer'), col('value', typeOf(reply))], rows);
}

function pairColumns(scores: boolean): Column[] {
  return scores ? [col('member', 'string'), col('score', 'double')] : [col('field', 'string'), col('value', 'string')];
}

function toPairs(flat: unknown[]): JsonValue[][] {
  const out: JsonValue[][] = [];
  for (let i = 0; i < flat.length; i += 2) out.push([toJsonValue(flat[i]), toJsonValue(flat[i + 1])]);
  return out;
}

function shapeInfo(text: string, finish: (c: Column[], r: JsonValue[][], m?: string) => ShapedReply): ShapedReply {
  const rows: JsonValue[][] = [];
  let section = '';
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith('#')) {
      section = line.slice(1).trim();
      continue;
    }
    const at = line.indexOf(':');
    if (at > 0) rows.push([section, line.slice(0, at), line.slice(at + 1)]);
  }
  return finish([col('section', 'string'), col('key', 'string'), col('value', 'string')], rows);
}
