import { closeSync, openSync, readSync } from 'node:fs';
import { basename, extname } from 'node:path';
import * as vscode from 'vscode';
import { suggestName } from '../core/connectionDraft';
import type { ConnectionManager } from '../core/connections';
import { connectionsTo, databaseKind, type DatabaseKind } from '../core/databaseFile';
import { t } from '../core/i18n';
import type { ConnectionConfig } from '../core/types';
import { DUCKDB_EXTENSIONS } from '../drivers/duckdb';
import { SQLITE_EXTENSIONS } from '../drivers/sqlite';

/** As extensões que "Abrir com o DBaser" trata como banco em arquivo. */
export const DATABASE_EXTENSIONS = [...new Set([...SQLITE_EXTENSIONS, ...DUCKDB_EXTENSIONS])];

export const isDatabaseFile = (uri: vscode.Uri) => DATABASE_EXTENSIONS.includes(extname(uri.path).slice(1).toLowerCase());

interface Deps {
  manager: ConnectionManager;
  /** Mostra a conexão na árvore, conectada e aberta. */
  show(config: ConnectionConfig): Promise<void>;
}

/**
 * Bancos em arquivo (SQLite, DuckDB) do Explorer abertos com o DBaser: vai para a conexão que já usa o arquivo ou, se não há nenhuma, cria
 * uma. (Os arquivos de dados, que são uma tabela só, abrem direto na grade: ver fileEditor.ts.)
 */
export async function openDatabaseFiles(uris: readonly vscode.Uri[], deps: Deps): Promise<void> {
  for (const uri of uris) {
    try {
      await deps.show(existing(uri.fsPath, deps.manager) ?? (await create(uri.fsPath, deps.manager)));
    } catch (e) {
      void vscode.window.showErrorMessage(e instanceof Error ? e.message : String(e)); // os outros escolhidos continuam
    }
  }
}

/** A conexão que já usa o arquivo; com mais de uma, a que está conectada. */
function existing(path: string, manager: ConnectionManager): ConnectionConfig | undefined {
  const found = connectionsTo(path, manager.list());
  return found.find((c) => manager.status(c.id) === 'connected') ?? found[0];
}

async function create(path: string, manager: ConnectionManager): Promise<ConnectionConfig> {
  const kind = kindOf(path);
  const options = { path };
  const config = await manager.add({ name: suggestName(manager.factoryFor(kind)?.label ?? kind, options), kind, options });
  void vscode.window.showInformationMessage(t('Connection "{0}" created.', config.name));
  return config;
}

/** De que banco é o arquivo, pelo conteúdo. Erro = não dá para abrir (com o motivo). */
function kindOf(path: string): DatabaseKind {
  const name = basename(path);
  let header: Uint8Array;
  try {
    header = readStart(path, 16);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(t('{0} no longer exists.', name));
    // no Windows, um .duckdb aberto por outro programa não deixa nem ler: ao conectar, o DuckDB diz qual é
    if ((e as NodeJS.ErrnoException).code === 'EBUSY') return 'duckdb';
    throw e;
  }
  // arquivo de 0 byte: para o SQLite é um banco novo; o DuckDB não o aceita
  if (header.length === 0 && SQLITE_EXTENSIONS.includes(extname(path).slice(1).toLowerCase())) return 'sqlite';
  if (header.length === 0) throw new Error(t('{0} is empty.', name));
  const kind = databaseKind(header);
  if (!kind) throw new Error(t('{0} is not a SQLite or DuckDB database (or it is encrypted).', name));
  return kind;
}

function readStart(path: string, bytes: number): Uint8Array {
  const fd = openSync(path, 'r');
  try {
    const start = new Uint8Array(bytes);
    return start.subarray(0, readSync(fd, start, 0, bytes, 0));
  } finally {
    closeSync(fd);
  }
}
