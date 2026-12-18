import type * as vscode from 'vscode';
import type { ConnectionStore } from '../core/connections';
import type { ConnectionConfig, ConnectionFolder, Secrets } from '../core/types';

const CONFIGS_KEY = 'dbaser.connections';
const FOLDERS_KEY = 'dbaser.connectionFolders';
const secretKey = (id: string) => `dbaser.secrets.${id}`;

/** Configuração em globalState (sem segredos); senhas e afins no SecretStorage do VS Code (cofre do sistema). */
export class VsCodeConnectionStore implements ConnectionStore {
  constructor(private readonly context: vscode.ExtensionContext) {}

  load(): ConnectionConfig[] {
    return this.context.globalState.get<ConnectionConfig[]>(CONFIGS_KEY, []);
  }

  async save(configs: ConnectionConfig[]): Promise<void> {
    await this.context.globalState.update(CONFIGS_KEY, configs);
  }

  loadFolders(): ConnectionFolder[] {
    return this.context.globalState.get<ConnectionFolder[]>(FOLDERS_KEY, []);
  }

  async saveFolders(folders: ConnectionFolder[]): Promise<void> {
    await this.context.globalState.update(FOLDERS_KEY, folders);
  }

  async getSecrets(id: string): Promise<Secrets> {
    const raw = await this.context.secrets.get(secretKey(id));
    return raw ? (JSON.parse(raw) as Secrets) : {};
  }

  async setSecrets(id: string, secrets: Secrets): Promise<void> {
    await this.context.secrets.store(secretKey(id), JSON.stringify(secrets));
  }

  async deleteSecrets(id: string): Promise<void> {
    await this.context.secrets.delete(secretKey(id));
  }
}
