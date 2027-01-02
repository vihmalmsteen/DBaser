import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connections';
import { t, tn } from '../core/i18n';
import type { ConnectionConfig } from '../core/types';
import type { McpAccessControl } from './mcpAccess';

// ---------------------------------------------------------------------------------------------------------------------
// A vista MCP, abaixo das conexões na barra lateral: o servidor (estado, endereço, token), os agentes a conectar e as conexões que eles
// podem usar, cada uma com a sua caixa. Com o servidor desligado a vista fica vazia e o VS Code mostra no lugar a explicação e o botão de
// ligar (`viewsWelcome` no package.json).
// ---------------------------------------------------------------------------------------------------------------------

type Group = 'server' | 'agents' | 'connections';
/** Uma linha que faz algo ao ser clicada (`command`), ou só informa. */
interface Row {
  type: 'row';
  id: string;
  label: string;
  description?: string;
  /** O que não cabe na linha (a barra lateral é estreita) fica na dica. */
  hint?: string;
  icon: string;
  command?: string;
}
export type McpItem = { type: 'group'; group: Group } | Row | { type: 'connection'; config: ConnectionConfig };

/** O estado do servidor como a linha dele o mostra. */
export interface McpServerLook {
  icon: vscode.ThemeIcon;
  /** Curto ("ligado"), ao lado do nome. */
  short: string;
  /** Inteiro, na dica. */
  full: string;
}

export interface McpViewDeps {
  manager: ConnectionManager;
  access: McpAccessControl;
  enabled(): boolean;
  url(): string;
  look(): McpServerLook;
}

export class McpView implements vscode.TreeDataProvider<McpItem>, vscode.Disposable {
  static readonly viewId = 'dbaser.mcp';
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly view: vscode.TreeView<McpItem>;
  private readonly subscriptions: vscode.Disposable[];

  constructor(private readonly deps: McpViewDeps) {
    this.view = vscode.window.createTreeView(McpView.viewId, { treeDataProvider: this, manageCheckboxStateManually: true });
    this.subscriptions = [
      this.view,
      this.emitter,
      this.view.onDidChangeCheckboxState((e) => void this.check(e.items)),
      // outra janela pode ter mudado o acesso: o globalState acompanha, mas não avisa
      this.view.onDidChangeVisibility((e) => e.visible && this.refresh()),
    ];
  }

  dispose(): void {
    this.subscriptions.forEach((s) => s.dispose());
  }

  refresh(): void {
    this.view.description = this.deps.enabled() ? this.deps.look().short : undefined;
    this.emitter.fire();
  }

  /** As caixas marcadas ou desmarcadas: liberar entra perguntando antes de escrever; o modo automático é sempre um passo à parte. */
  async check(items: ReadonlyArray<[McpItem, vscode.TreeItemCheckboxState]>): Promise<void> {
    try {
      await Promise.all(items.map(([el, state]) => (el.type === 'connection' ? this.deps.access.set(el.config.id, state === vscode.TreeItemCheckboxState.Checked ? 'ask' : undefined) : undefined)));
    } catch (e) {
      this.refresh(); // a caixa volta ao que vale de verdade
      void vscode.window.showErrorMessage(e instanceof Error ? e.message : String(e));
    }
  }

  getChildren(el?: McpItem): McpItem[] {
    if (!this.deps.enabled()) return [];
    if (!el) return (['server', 'agents', 'connections'] as const).map((group) => ({ type: 'group', group }));
    if (el.type !== 'group') return [];
    switch (el.group) {
      case 'server':
        return [
          { type: 'row', id: 'address', label: t('Copy the server address'), hint: this.deps.url(), icon: 'copy', command: 'dbaser.mcp.copyAddress' },
          { type: 'row', id: 'token', label: t('Generate a new token'), hint: t('clients set up with the old one stop connecting'), icon: 'key', command: 'dbaser.mcp.rotateToken' },
          { type: 'row', id: 'log', label: t('Show the log'), icon: 'output', command: 'dbaser.mcp.showLog' },
        ];
      case 'agents':
        return [
          { type: 'row', id: 'claude', label: t('Connect Claude Code'), hint: t('adds DBaser to Claude Code (user scope)'), icon: 'plug', command: 'dbaser.mcp.setupClaudeCode' },
          { type: 'row', id: 'codex', label: t('Connect Codex'), hint: t('adds DBaser to Codex (app, extension and terminal)'), icon: 'plug', command: 'dbaser.mcp.setupCodex' },
          { type: 'row', id: 'copilot', label: 'GitHub Copilot', description: t('connects by itself'), icon: 'check' },
        ];
      case 'connections': {
        const connections = this.deps.access.connections();
        if (connections.length === 0) return [{ type: 'row', id: 'add', label: t('New connection'), description: t('there are none yet'), icon: 'add', command: 'dbaser.addConnection' }];
        return connections.map((config) => ({ type: 'connection', config }));
      }
    }
  }

  getTreeItem(el: McpItem): vscode.TreeItem {
    if (el.type === 'row') return this.rowItem(el);
    return el.type === 'group' ? this.groupItem(el.group) : this.connectionItem(el.config);
  }

  private rowItem(row: Row): vscode.TreeItem {
    const item = new vscode.TreeItem(row.label);
    item.id = `mcp:${row.id}`;
    item.description = row.description;
    item.tooltip = [row.label, row.hint ?? row.description].filter(Boolean).join('\n');
    item.iconPath = new vscode.ThemeIcon(row.icon);
    if (row.command) item.command = { command: row.command, title: row.label };
    return item;
  }

  private groupItem(group: Group): vscode.TreeItem {
    const label = { server: t('Server'), agents: t('Agents'), connections: t('Connections') }[group];
    const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.Expanded);
    item.id = `mcp:${group}`;
    item.contextValue = `mcp.${group}`;
    if (group === 'server') {
      const look = this.deps.look();
      item.iconPath = look.icon;
      item.description = look.short;
      item.tooltip = look.full;
    } else if (group === 'agents') {
      item.iconPath = new vscode.ThemeIcon('hubot');
      item.tooltip = t('Each agent is connected once. To connect again, for example after a new token, click it again.');
    } else {
      const total = this.deps.manager.list().length;
      item.iconPath = new vscode.ThemeIcon('database');
      item.description = tn('{1} of {0} shared', '{1} of {0} shared', total, this.deps.access.shared().length);
      item.tooltip = t('AI agents only see the connections you check. Reads run right away; anything else asks you first.');
    }
    return item;
  }

  private connectionItem(config: ConnectionConfig): vscode.TreeItem {
    const { access, manager } = this.deps;
    const mode = access.of(config.id);
    const item = new vscode.TreeItem(config.name);
    item.id = `mcp:connection:${config.id}`;
    item.contextValue = `mcp.connection.${mode ?? 'off'}`;
    item.checkboxState = {
      state: mode ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked,
      tooltip: mode ? t('AI agents can use it. Uncheck to hide it from them.') : t('AI agents do not see it. Check to let them use it.'),
    };
    // o modo vem antes, para não ser cortado; a pasta aparece porque duas podem ter conexões de mesmo nome
    const short = mode === 'auto' ? t('auto mode') : mode === 'ask' ? t('asks first') : '';
    item.description = [short, manager.folderPath(config.folder)].filter(Boolean).join(' · ');
    if (mode === 'auto') item.iconPath = new vscode.ThemeIcon('zap', new vscode.ThemeColor('list.warningForeground'));
    const full =
      mode === 'auto'
        ? t('Auto mode: everything runs without asking you, including commands that change or delete data.')
        : mode === 'ask'
          ? t('Reads run right away; anything else waits for your approval.')
          : t('AI agents do not see it. Check to let them use it.');
    item.tooltip = `${access.nameOf(config)} (${manager.factoryFor(config.kind)?.label ?? config.kind})\n${full}`;
    return item;
  }
}
