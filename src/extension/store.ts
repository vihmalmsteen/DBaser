import * as vscode from 'vscode';
import type { ConnectionStore } from '../core/connections';
import { mergeById, readConnections, readFolders, type ReadList } from '../core/connectionSettings';
import { t } from '../core/i18n';
import type { ConnectionConfig, ConnectionFolder, Secrets } from '../core/types';
import { setState } from './state';

/** As configurações (sem o prefixo `dbaser.`) e a chave do globalState em que cada lista ficava até a 0.1.8. */
const CONNECTIONS = { setting: 'connections', legacy: 'dbaser.connections' } as const;
const FOLDERS = { setting: 'connectionFolders', legacy: 'dbaser.connectionFolders' } as const;
type List = typeof CONNECTIONS | typeof FOLDERS;

const secretKey = (id: string) => `dbaser.secrets.${id}`;
const movedKey = (list: List) => `${list.legacy}.inSettings`;

/**
 * Conexões e pastas no settings.json do perfil do usuário (`dbaser.connections`, `dbaser.connectionFolders`): vão junto com o Settings
 * Sync e dá para editar à mão. Senhas e afins no SecretStorage do VS Code (cofre do sistema), que não sai desta máquina.
 *
 * Só vale o valor do usuário: um repositório aberto não pode trazer conexões no `.vscode/settings.json` dele.
 */
export class VsCodeConnectionStore implements ConnectionStore {
  /** As listas que esta janela já levou para o settings.json (além da marca no globalState, que o VS Code demora a confirmar). */
  private readonly moved = new Set<List>();

  constructor(private readonly context: vscode.ExtensionContext) {}

  onDidChange(listener: () => void): vscode.Disposable {
    return vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(`dbaser.${CONNECTIONS.setting}`) || e.affectsConfiguration(`dbaser.${FOLDERS.setting}`)) listener();
    });
  }

  load(): ConnectionConfig[] {
    return this.read(CONNECTIONS, readConnections).items;
  }

  async save(configs: ConnectionConfig[]): Promise<void> {
    await this.write(CONNECTIONS, configs, readConnections);
  }

  loadFolders(): ConnectionFolder[] {
    return this.read(FOLDERS, readFolders).items;
  }

  async saveFolders(folders: ConnectionFolder[]): Promise<void> {
    await this.write(FOLDERS, folders, readFolders);
  }

  /**
   * O VS Code desta janela já conhece as configurações das conexões? Quando a extensão é atualizada com a janela aberta ("Reiniciar
   * Extensões"), ele só registra as configurações novas do package.json ao recarregar a janela, e até lá recusa gravar nelas. Uma
   * configuração que ele não conhece não tem valor padrão.
   */
  settingsReady(): boolean {
    return vscode.workspace.getConfiguration('dbaser').inspect(CONNECTIONS.setting)?.defaultValue !== undefined;
  }

  /** As conexões e pastas de uma versão anterior que ainda não foram para o settings.json (já aparecem em `load`), ou `undefined`. */
  pendingMove(): { connections: string[]; folders: string[] } | undefined {
    const connections = this.legacy(CONNECTIONS, readConnections).map((c) => c.id);
    const folders = this.legacy(FOLDERS, readFolders).map((f) => f.id);
    return connections.length > 0 || folders.length > 0 ? { connections, folders } : undefined;
  }

  private read<T extends { id: string }>(list: List, parse: (value: unknown) => ReadList<T>): ReadList<T> {
    const { items, rejected } = parse(vscode.workspace.getConfiguration('dbaser').inspect(list.setting)?.globalValue);
    return { items: mergeById(items, this.legacy(list, parse)), rejected };
  }

  /** O que a versão anterior guardou e ainda não foi gravado no settings.json. A cópia antiga fica onde está (voltar de versão funciona). */
  private legacy<T>(list: List, parse: (value: unknown) => ReadList<T>): T[] {
    return this.hasMoved(list) ? [] : parse(this.context.globalState.get(list.legacy)).items;
  }

  private async write<T extends { id: string }>(list: List, items: T[], parse: (value: unknown) => ReadList<T>): Promise<void> {
    if (!this.settingsReady()) {
      throw new Error(t('DBaser was updated with this window open, and VS Code only lets it save connections after the window is reloaded. Run "Developer: Reload Window" and try again.'));
    }
    const { rejected } = this.read(list, parse);
    await vscode.workspace.getConfiguration('dbaser').update(list.setting, [...items, ...rejected], vscode.ConfigurationTarget.Global);
    if (this.hasMoved(list)) return;
    this.moved.add(list);
    await setState(this.context.globalState, movedKey(list), true);
  }

  private hasMoved(list: List): boolean {
    return this.moved.has(list) || this.context.globalState.get(movedKey(list)) === true;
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
