import { resolve } from 'node:path';
import type { ConnectionConfig } from './types';

// Bancos em arquivo (SQLite, DuckDB) escolhidos no Explorer: de que banco é o arquivo e que conexão já o usa.

export type DatabaseKind = 'sqlite' | 'duckdb';

const isDatabaseKind = (kind: string): kind is DatabaseKind => kind === 'sqlite' || kind === 'duckdb';

/**
 * De que banco é um arquivo, pelo começo dele (16 bytes bastam). A extensão não diz: `.db` é usado pelo SQLite, pelo DuckDB e por muita coisa
 * que não é banco. SQLite: os 16 primeiros bytes são `SQLite format 3\0`. DuckDB: `DUCK` a partir do byte 8 (antes vem uma soma de conferência).
 */
export function databaseKind(header: Uint8Array): DatabaseKind | undefined {
  const text = String.fromCharCode(...header.subarray(0, 16));
  if (text === 'SQLite format 3\u0000') return 'sqlite';
  if (text.slice(8, 12) === 'DUCK') return 'duckdb';
  return undefined;
}

/** O caminho de um arquivo numa forma que dá para comparar (no Windows, maiúsculas e o tipo da barra não importam). */
const comparable = (path: string, platform: NodeJS.Platform) => (platform === 'win32' ? resolve(path).toLowerCase() : resolve(path));

/** As conexões que já abrem este arquivo, na ordem da lista. */
export function connectionsTo(path: string, configs: readonly ConnectionConfig[], platform: NodeJS.Platform = process.platform): ConnectionConfig[] {
  const wanted = comparable(path, platform);
  return configs.filter(({ kind, options }) => isDatabaseKind(kind) && typeof options.path === 'string' && options.path !== '' && comparable(options.path, platform) === wanted);
}
