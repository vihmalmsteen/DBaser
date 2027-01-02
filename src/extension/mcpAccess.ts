import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connections';
import { t } from '../core/i18n';
import { inTreeOrder, readAccess, shareOnly, storeAccess, withAccess, type McpAccess, type McpAccessMap } from '../core/mcpAccess';
import type { ConnectionConfig } from '../core/types';
import { setState } from './state';

// ---------------------------------------------------------------------------------------------------------------------
// As conexões que os agentes de IA (MCP) podem usar, e em quais o modo automático está ligado. Fica no globalState, e não no
// settings.json nem num arquivo do projeto: é deste computador, e um agente que edita arquivos (ou um repositório clonado) não consegue
// dar permissão a si mesmo.
// ---------------------------------------------------------------------------------------------------------------------

const ACCESS_KEY = 'dbaser.mcp.access';
/** A lista das versões que só tinham "liberada ou não" (ver `readAccess`). */
const LEGACY_KEY = 'dbaser.mcp.connections';
/** Bancos que rodam dentro do VS Code e leem e gravam arquivos do computador por SQL. */
const LOCAL_KINDS = new Set(['duckdb', 'files']);

export interface McpAccessDeps {
  state: vscode.Memento;
  manager: ConnectionManager;
  log: vscode.LogOutputChannel;
  /** Os agentes deixaram de ver estas conexões: fechar as sessões deles. */
  onLost(ids: string[]): Promise<void>;
  /** O acesso mudou. */
  onChange(): void;
}

export class McpAccessControl {
  /**
   * O que vale enquanto a gravação não termina. Ela confere e pode repetir (ver `setState`): duas caixas marcadas em seguida, cada uma
   * gravando por conta própria, desfariam uma à outra. Assim a segunda parte da primeira e as gravações vão em fila.
   */
  private pending?: McpAccessMap;
  private writing: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: McpAccessDeps) {}

  /** As conexões que a pessoa pode liberar, na ordem da árvore. */
  connections(): ConnectionConfig[] {
    return inTreeOrder(this.deps.manager.list(), this.deps.manager.folders());
  }

  /** As conexões que os agentes veem. */
  shared(): ConnectionConfig[] {
    const access = this.current();
    return this.connections().filter((c) => access.has(c.id));
  }

  /** O acesso da conexão (ou `base#banco`); `undefined` = os agentes não a veem. */
  of(id: string): McpAccess | undefined {
    return this.current().get(id.split('#')[0]!);
  }

  /** Libera só estas conexões (as que já estavam liberadas continuam no modo em que estavam) e fecha as sessões do MCP das que saíram. */
  share(ids: readonly string[]): Promise<void> {
    return this.save(shareOnly(this.current(), ids));
  }

  /** Muda uma conexão, sem perguntar; `undefined` = os agentes deixam de vê-la. */
  set(id: string, access: McpAccess | undefined): Promise<void> {
    return this.save(withAccess(this.current(), id, access));
  }

  /** Liga o modo automático numa conexão, se a pessoa confirmar. */
  async turnOnAuto(id: string): Promise<void> {
    const config = this.deps.manager.get(id);
    if (!config) return;
    const turnOn = t('Turn on auto mode');
    const choice = await vscode.window.showWarningMessage(
      t('Turn on auto mode on "{0}"? AI agents (MCP) will run anything there without asking you, including commands that change or delete data.', this.nameOf(config)),
      { modal: true, ...(LOCAL_KINDS.has(config.kind) ? { detail: t('On this type of connection they can also read and write files on this computer.') } : {}) },
      turnOn,
    );
    if (choice === turnOn) await this.set(id, 'auto');
  }

  /** A pessoa marca na lista as conexões que os agentes podem usar. Devolve `false` se desistiu. */
  async choose(): Promise<boolean> {
    const connections = this.connections();
    if (connections.length === 0) {
      void vscode.window.showInformationMessage(t('There are no connections yet: add one in the DBaser view first.'));
      return false;
    }
    const picked = await vscode.window.showQuickPick(
      connections.map((c) => {
        const access = this.of(c.id);
        const about = [this.deps.manager.folderPath(c.folder), this.deps.manager.factoryFor(c.kind)?.label ?? c.kind, access === 'auto' ? t('auto mode') : ''];
        return { label: c.name, description: about.filter(Boolean).join(' · '), picked: access !== undefined, id: c.id };
      }),
      {
        canPickMany: true,
        matchOnDescription: true,
        title: t('Connections the MCP server can use'),
        placeHolder: t('AI agents only see the connections you check. Reads run right away; anything else asks you first.'),
      },
    );
    if (!picked) return false;
    await this.share(picked.map((p) => p.id));
    return true;
  }

  /** O nome da conexão com a pasta dela: duas pastas podem ter conexões de mesmo nome. */
  nameOf(config: ConnectionConfig): string {
    const folder = this.deps.manager.folderPath(config.folder);
    return folder ? `${folder} / ${config.name}` : config.name;
  }

  private current(): McpAccessMap {
    return this.pending ?? readAccess(this.deps.state.get(ACCESS_KEY), this.deps.state.get(LEGACY_KEY));
  }

  private async save(wanted: McpAccessMap): Promise<void> {
    const { log, manager, state } = this.deps;
    const before = this.current();
    // uma conexão que não existe mais perde o acesso: outra criada com o mesmo id não o herda
    const exists = new Set(manager.list().map((c) => c.id));
    const next: McpAccessMap = new Map([...wanted].filter(([id]) => exists.has(id)));
    this.pending = next;
    this.deps.onChange();
    const names = (value: McpAccess) => [...next].flatMap(([id, a]) => (a === value ? [manager.get(id)?.name ?? id] : [])).join(', ') || '(none)';
    log.info(`Shared connections: ${names('ask')} · auto mode: ${names('auto')}`);
    const write = this.writing.then(async () => {
      if (this.pending !== next) return; // mudou de novo antes da vez desta: a próxima grava tudo
      try {
        await setState(state, ACCESS_KEY, storeAccess(next));
        if (state.get(LEGACY_KEY) !== undefined) await setState(state, LEGACY_KEY, undefined);
      } finally {
        if (this.pending === next) this.pending = undefined;
      }
    });
    this.writing = write.catch(() => undefined);
    const lost = [...before.keys()].filter((id) => !next.has(id));
    if (lost.length > 0) await this.deps.onLost(lost);
    await write;
  }
}
