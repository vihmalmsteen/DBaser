import { statSync } from 'node:fs';
import net from 'node:net';
import type { ConnectionStore } from '../src/core/connections';
import type { ConnectionConfig, ConnectionFolder, Secrets } from '../src/core/types';

/** Armazenamento de conexões em memória, para testes. */
export class MemoryStore implements ConnectionStore {
  configs: ConnectionConfig[] = [];
  secrets = new Map<string, Secrets>();
  load() {
    return this.configs;
  }
  async save(c: ConnectionConfig[]) {
    this.configs = c;
  }
  async getSecrets(id: string) {
    return this.secrets.get(id) ?? {};
  }
  async setSecrets(id: string, s: Secrets) {
    this.secrets.set(id, s);
  }
  async deleteSecrets(id: string) {
    this.secrets.delete(id);
  }
  folders: ConnectionFolder[] = [];
  loadFolders() {
    return this.folders;
  }
  async saveFolders(f: ConnectionFolder[]) {
    this.folders = f;
  }
}

/** A porta TCP aceita conexão? (usado para pular testes de bancos que não estão de pé) */
export function reachable(port: number, host = '127.0.0.1', timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** Espera um arquivo exportado ficar pronto: ele nasce vazio e o conteúdo vem em seguida, então existir não basta (tem de ter algo e parar de crescer). */
export async function written(path: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  for (let last = 0; ; ) {
    const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
    if (size > 0 && size === last) return;
    if (Date.now() > end) throw new Error(`o arquivo exportado não ficou pronto: ${path} (${size} bytes)`);
    last = size;
    await new Promise((r) => setTimeout(r, 50));
  }
}
