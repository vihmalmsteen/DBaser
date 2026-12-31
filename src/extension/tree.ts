import { basename } from 'node:path';
import * as vscode from 'vscode';
import { scopedId, type ConnectionManager, type ConnectionStatus, type MoveTarget } from '../core/connections';
import { groupOf, GROUPS } from '../core/browse';
import { dumpFlavor } from '../core/dump';
import { t, tn } from '../core/i18n';
import type { ConnectionConfig, ConnectionFolder, NodeKind, TreeNode } from '../core/types';

export type TreeElement =
  | { type: 'folder'; folder: ConnectionFolder }
  | { type: 'connection'; config: ConnectionConfig }
  | { type: 'node'; connectionId: string; node: TreeNode }
  | { type: 'error'; message: string };

const NODE_ICONS: Record<NodeKind, string> = {
  database: 'database',
  schema: 'symbol-namespace',
  table: 'table',
  view: 'eye',
  column: 'symbol-field',
  folder: 'folder',
  collection: 'symbol-structure',
  key: 'key',
  procedure: 'symbol-method',
  function: 'symbol-function',
  sequence: 'list-ordered',
  type: 'symbol-class',
  trigger: 'zap',
  event: 'calendar',
  server: 'server',
};

const baseOf = (id: string): string => (id.includes('#') ? id.slice(0, id.indexOf('#')) : id);
const SCHEME = 'dbaser-connection';

/**
 * O ponto verde (e o "!" vermelho se a última tentativa falhou) no fim da linha da conexão. É uma "decoração" do VS Code: muda sem
 * refazer a árvore, então o estado aparece na hora mesmo com a conexão expandida.
 */
export class ConnectionDecorations implements vscode.FileDecorationProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri | vscode.Uri[]>();
  readonly onDidChangeFileDecorations = this.emitter.event;

  constructor(private readonly manager: ConnectionManager) {}

  static uri(id: string): vscode.Uri {
    return vscode.Uri.from({ scheme: SCHEME, path: `/${id}` });
  }

  changed(id: string): void {
    this.emitter.fire(ConnectionDecorations.uri(id));
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== SCHEME) return undefined;
    const id = uri.path.slice(1);
    const status = this.manager.status(id);
    if (status === 'connected') return { badge: '●', color: new vscode.ThemeColor('charts.green'), tooltip: t('Connected'), propagate: false };
    const error = this.manager.lastError(id);
    if (status === 'disconnected' && error) return { badge: '!', color: new vscode.ThemeColor('errorForeground'), tooltip: t('Failed to connect: {0}', error), propagate: false };
    return undefined;
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

/** Onde a conexão está (para a linha dela quando desconectada): servidor:porta, ou o nome do arquivo. */
export function targetOf(config: ConnectionConfig): string | undefined {
  const o = config.options;
  const str = (k: string): string | undefined => (typeof o[k] === 'string' && o[k] ? (o[k] as string) : undefined);
  const host = str('host');
  if (host) return str('port') ? `${host}:${str('port')}` : host;
  const file = str('path') ?? (Array.isArray(o.files) ? o.files[0] : undefined);
  if (file && file !== ':memory:') return basename(file);
  return file;
}

/** O tipo dos itens arrastados dentro da árvore de conexões (o VS Code exige `application/vnd.code.tree.<id da vista>`). */
const DRAG_MIME = 'application/vnd.code.tree.dbaser.connections';

/** O que se arrasta: conexões e pastas (pelo id). */
type Dragged = { connection: string } | { folder: string };

export class ConnectionsTree implements vscode.TreeDataProvider<TreeElement>, vscode.TreeDragAndDropController<TreeElement>, vscode.Disposable {
  readonly dragMimeTypes = [DRAG_MIME];
  readonly dropMimeTypes = [DRAG_MIME];
  /** As pastas também são sempre os mesmos objetos (para `reveal` e para atualizar uma linha só). */
  private readonly folderEls = new Map<string, TreeElement>();
  private readonly emitter = new vscode.EventEmitter<TreeElement | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  readonly decorations: ConnectionDecorations;
  private readonly subscriptions: { dispose(): void }[] = [];
  /** Os elementos de conexão são sempre os mesmos objetos: é por eles que se atualiza uma linha só (e se expande por `reveal`). */
  private readonly connections = new Map<string, TreeElement>();
  /**
   * Filhos já lidos, por nó (a promessa, para duas leituras seguidas não irem duas vezes ao banco). Atualizar a linha da conexão
   * (ícone, ponto, botão) faz o VS Code pedir os filhos de novo: sem isto cada mudança de estado refaria as consultas.
   */
  private readonly cache = new Map<string, Promise<TreeElement[]>>();
  /** De quem cada nó é filho (o VS Code precisa saber para `reveal` abrir o caminho até um nó). */
  private readonly parents = new WeakMap<object, TreeElement>();
  /** Sobe quando a conexão cai ou é desconectada: o `id` do item muda e o VS Code o desenha de novo, fechado e sem filhos. */
  private readonly epoch = new Map<string, number>();
  private readonly last = new Map<string, ConnectionStatus>();
  private readonly versions = new Map<string, string>();
  /** "Atualizar" está desconectando tudo para reler: isso não é a pessoa desconectando, a árvore não fecha. */
  private reloading = false;

  constructor(private readonly manager: ConnectionManager) {
    this.decorations = new ConnectionDecorations(manager);
    this.subscriptions.push(
      manager.onDidChange(() => this.refresh()),
      manager.onDidChangeStatus((id) => this.statusChanged(id)),
    );
  }

  /** Sem argumento, relê tudo; com um nó, relê só ele (e o que está dentro). */
  refresh(element?: TreeElement): void {
    if (!element) {
      this.connections.clear();
      this.folderEls.clear();
      this.cache.clear();
    } else {
      this.cache.delete(this.keyOf(element));
    }
    this.emitter.fire(element);
  }

  dispose(): void {
    this.subscriptions.forEach((s) => s.dispose());
    this.decorations.dispose();
    this.emitter.dispose();
  }

  /** Desconecta tudo e relê a árvore (o que mudou fora do DBaser aparece), mantendo o que estava aberto. */
  async reload(): Promise<void> {
    this.reloading = true;
    try {
      await Promise.all(this.manager.list().map((c) => this.manager.disconnect(c.id)));
    } finally {
      this.reloading = false;
    }
    this.refresh();
  }

  /** Relê uma conexão (fecha a sessão para a próxima abrir de novo) mantendo a árvore dela aberta como estava. */
  async reloadConnection(id: string): Promise<void> {
    this.reloading = true;
    try {
      await this.manager.disconnect(id);
    } finally {
      this.reloading = false;
    }
    this.reread(id);
  }

  /**
   * O botão "Atualizar" da conexão: relê a árvore dela sem fechar a sessão (uma transação aberta, tabelas temporárias e um DuckDB em
   * memória continuam). Só a conexão de arquivos reconecta: é ao abrir que ela lê os arquivos.
   */
  async refreshConnection(id: string): Promise<void> {
    if (this.manager.get(id)?.kind === 'files') await this.reloadConnection(id);
    else this.reread(id);
  }

  /** Esquece o que foi lido de uma conexão, em qualquer nível, e a desenha de novo (o que estava aberto continua aberto). */
  private reread(id: string): void {
    this.dropCache(id);
    const el = this.connectionElement(id);
    if (el) this.emitter.fire(el);
  }

  /** O elemento da conexão `id` (o mesmo objeto de sempre), se ela existe. */
  connectionElement(id: string): TreeElement | undefined {
    return this.connections.get(id) ?? this.mapConnections().find((e) => e.type === 'connection' && e.config.id === id);
  }

  /** O elemento da pasta `id` (o mesmo objeto enquanto ela não muda). */
  folderElement(id: string): TreeElement | undefined {
    const folder = this.manager.folder(id);
    if (!folder) return undefined;
    const known = this.folderEls.get(id);
    if (known?.type === 'folder' && known.folder === folder) return known;
    const el: TreeElement = { type: 'folder', folder };
    this.folderEls.set(id, el);
    return el;
  }

  /** A pasta válida de uma conexão (uma pasta que sumiu vale como raiz). */
  private folderOf(config: ConnectionConfig): string | undefined {
    return config.folder && this.manager.folder(config.folder) ? config.folder : undefined;
  }

  /** O que fica dentro de uma pasta (ou da raiz): as subpastas, na ordem delas, e depois as conexões, na ordem delas. */
  private contentsOf(folder: string | undefined): TreeElement[] {
    const known = new Set(this.manager.folders().map((f) => f.id));
    const subfolders = this.manager
      .folders()
      .filter((f) => (f.parent && known.has(f.parent) ? f.parent : undefined) === folder)
      .map((f) => this.folderElement(f.id)!);
    const connections = this.mapConnections().filter((e) => e.type === 'connection' && this.folderOf(e.config) === folder);
    return [...subfolders, ...connections];
  }

  /** Quantas conexões há dentro da pasta (em qualquer nível). */
  private countIn(folder: string): number {
    const inside = (id: string | undefined): boolean => {
      for (let f = id, guard = 0; f && guard < 50; f = this.manager.folder(f)?.parent, guard++) if (f === folder) return true;
      return false;
    };
    return this.manager.list().filter((c) => inside(this.folderOf(c))).length;
  }

  // ---- arrastar e soltar: organizar conexões e pastas ------------------------------------------------------------------------

  handleDrag(source: readonly TreeElement[], data: vscode.DataTransfer): void {
    const items: Dragged[] = source.flatMap((e): Dragged[] => (e.type === 'connection' ? [{ connection: e.config.id }] : e.type === 'folder' ? [{ folder: e.folder.id }] : []));
    if (items.length > 0) data.set(DRAG_MIME, new vscode.DataTransferItem(items));
  }

  /**
   * Soltar sobre uma pasta: vai para dentro dela. Sobre uma conexão (ou algo dentro dela): para a pasta dela, antes dela. No vazio:
   * para a raiz, no fim. Pastas vão para o fim das pastas do destino.
   */
  async handleDrop(target: TreeElement | undefined, data: vscode.DataTransfer): Promise<void> {
    const raw = data.get(DRAG_MIME)?.value as Dragged[] | string | undefined;
    const items: Dragged[] = typeof raw === 'string' ? (JSON.parse(raw) as Dragged[]) : (raw ?? []);
    if (items.length === 0) return;
    let to: MoveTarget = {};
    if (target?.type === 'folder') to = { folder: target.folder.id };
    else if (target?.type === 'connection') to = { folder: this.folderOf(target.config), before: target.config.id };
    else if (target?.type === 'node') {
      const base = this.manager.get(target.connectionId.split('#')[0]!);
      if (base) to = { folder: this.folderOf(base), before: base.id };
    }
    try {
      for (const item of items) {
        if ('connection' in item) {
          if (item.connection === to.before) continue; // soltar sobre ela mesma
          await this.manager.moveConnection(item.connection, to);
        } else if (item.folder !== to.folder) {
          await this.manager.moveFolder(item.folder, { folder: to.folder });
        }
      }
    } catch (e) {
      void vscode.window.showErrorMessage(e instanceof Error ? e.message : String(e));
    }
  }

  private mapConnections(): TreeElement[] {
    return this.manager.list().map((config) => {
      const known = this.connections.get(config.id);
      if (known?.type === 'connection' && known.config === config) return known;
      const el: TreeElement = { type: 'connection', config };
      this.connections.set(config.id, el);
      return el;
    });
  }

  private statusChanged(id: string): void {
    const base = baseOf(id);
    const status = this.manager.status(id);
    if (base !== id) {
      if (status === 'disconnected') this.dropCache(id); // um banco aberto por dentro da conexão: o que lemos nele deixou de valer
      return;
    }
    const before = this.last.get(id) ?? 'disconnected';
    this.last.set(id, status);
    if (before === 'connected' && status === 'disconnected' && !this.reloading) {
      this.epoch.set(id, (this.epoch.get(id) ?? 0) + 1);
      this.versions.delete(id);
      this.dropCache(id);
    }
    if (status === 'connected') void this.readVersion(id);
    this.decorations.changed(id);
    const el = this.connections.get(id);
    if (el) this.emitter.fire(el);
  }

  private dropCache(id: string): void {
    for (const key of [...this.cache.keys()]) if (key.startsWith(`${id}\u0001`) || key.startsWith(`${id}#`)) this.cache.delete(key);
  }

  /** A versão do servidor aparece na linha da conexão assim que ela conecta. */
  private async readVersion(id: string): Promise<void> {
    try {
      const version = (await (await this.manager.driver(id)).serverVersion?.())?.trim();
      if (!version || this.versions.get(id) === version) return;
      this.versions.set(id, version);
      const el = this.connections.get(id);
      if (el) this.emitter.fire(el);
    } catch {
      /* só enfeite: sem a versão, a linha mostra o tipo */
    }
  }

  private keyOf(element: TreeElement): string {
    if (element.type === 'folder') return `folder\u0001${element.folder.id}`;
    if (element.type === 'connection') return `${element.config.id}\u0001`;
    if (element.type === 'error') return '';
    const { node } = element;
    return [element.connectionId, node.ref.kind, node.ref.path.join('\u0002'), node.ref.meta ? JSON.stringify(node.ref.meta) : ''].join('\u0001');
  }

  getParent(element: TreeElement): TreeElement | undefined {
    if (element.type === 'connection') {
      const folder = this.folderOf(element.config);
      return folder ? this.folderElement(folder) : undefined;
    }
    if (element.type === 'folder') {
      const parent = element.folder.parent;
      return parent && this.manager.folder(parent) ? this.folderElement(parent) : undefined;
    }
    return this.parents.get(element);
  }

  getTreeItem(element: TreeElement): vscode.TreeItem {
    switch (element.type) {
      case 'folder': {
        const { folder } = element;
        const item = new vscode.TreeItem(folder.name, vscode.TreeItemCollapsibleState.Expanded);
        item.id = `folder:${folder.id}`;
        item.iconPath = vscode.ThemeIcon.Folder;
        item.contextValue = 'dbaserFolder';
        const n = this.countIn(folder.id);
        item.description = n > 0 ? String(n) : undefined;
        item.tooltip = `${this.manager.folderPath(folder.id)}\n${tn('{0} connection', '{0} connections', n)}`;
        return item;
      }
      case 'connection': {
        const { config } = element;
        const factory = this.manager.factoryFor(config.kind);
        const status = this.manager.status(config.id);
        const error = this.manager.lastError(config.id);
        const item = new vscode.TreeItem(config.name, vscode.TreeItemCollapsibleState.Collapsed);
        item.id = `${config.id}:${this.epoch.get(config.id) ?? 0}`;
        item.resourceUri = ConnectionDecorations.uri(config.id);
        // `.dump` liga o dump, `.erd` o diagrama ER da conexão; `.on`/`.off`/`.busy` escolhem entre "Desconectar" e "Conectar" (os `when` do package.json).
        const dump = dumpFlavor(config.kind) ? '.dump' : '';
        const erd = factory?.erd === 'root' || factory?.erd === 'both' ? '.erd' : '';
        item.contextValue = `connection${dump}${erd}.${status === 'connected' ? 'on' : status === 'connecting' ? 'busy' : 'off'}`;
        const label = factory?.label.replace(/\s*\(.*\)$/, '') ?? config.kind;
        const version = this.versions.get(config.id);
        const where = targetOf(config);
        item.description = status === 'connected' ? (version ? `${label} ${version}` : label) : status === 'connecting' ? t('connecting…') : where ? `${label} · ${where}` : label;
        item.iconPath =
          status === 'connecting'
            ? new vscode.ThemeIcon('loading~spin')
            : new vscode.ThemeIcon(factory?.icon ?? 'database', status === 'connected' ? new vscode.ThemeColor('charts.green') : undefined);
        const tooltip = new vscode.MarkdownString(undefined, true);
        tooltip.appendMarkdown(`**${config.name}**\n\n${label}${where ? ` · ${where}` : ''}\n\n`);
        tooltip.appendMarkdown(status === 'connected' ? (version ? t('$(plug) Connected · version {0}', version) : t('$(plug) Connected')) : status === 'connecting' ? t('$(loading~spin) Connecting…') : t('$(debug-disconnect) Disconnected'));
        if (error && status === 'disconnected') tooltip.appendMarkdown(`\n\n${t('$(error) Failed to connect: {0}', error)}`);
        item.tooltip = tooltip;
        return item;
      }
      case 'node': {
        const { node } = element;
        const item = new vscode.TreeItem(
          node.label,
          node.hasChildren ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
        );
        const dataTab = this.manager.factoryFor(this.manager.get(element.connectionId)?.kind ?? '')?.dataTab === true;
        const erdMode = this.manager.factoryFor(this.manager.get(element.connectionId)?.kind ?? '')?.erd;
        const erd = (erdMode === 'nodes' || erdMode === 'both') && (node.ref.kind === 'database' || node.ref.kind === 'schema') ? '.erd' : '';
        item.contextValue = (node.scope ? `${node.ref.kind}.scope` : dataTab && (node.ref.kind === 'table' || node.ref.kind === 'view' || node.ref.kind === 'collection' || node.ref.kind === 'key') ? `${node.ref.kind}.data` : node.ref.kind) + erd;
        item.description = node.description;
        if (node.tooltip) item.tooltip = node.tooltip;
        const group = groupOf(node.ref);
        item.iconPath = new vscode.ThemeIcon(group ? GROUPS[group].icon : NODE_ICONS[node.ref.kind]);
        return item;
      }
      case 'error': {
        const item = new vscode.TreeItem(element.message, vscode.TreeItemCollapsibleState.None);
        item.iconPath = new vscode.ThemeIcon('error', new vscode.ThemeColor('errorForeground'));
        item.tooltip = `${element.message}\n\n${t('Use "Refresh" to try again.')}`;
        return item;
      }
    }
  }

  async getChildren(element?: TreeElement): Promise<TreeElement[]> {
    if (!element) return this.contentsOf(undefined);
    if (element.type === 'folder') return this.contentsOf(element.folder.id);
    if (element.type === 'error') return [];
    const key = this.keyOf(element);
    let pending = this.cache.get(key);
    if (!pending) {
      pending = this.load(element);
      this.cache.set(key, pending);
      void pending.then((list) => {
        if (list.some((e) => e.type === 'error') && this.cache.get(key) === pending) this.cache.delete(key); // erro não fica guardado: tentar de novo lê de novo
      });
    }
    return pending;
  }

  private adopt(parent: TreeElement, children: TreeElement[]): TreeElement[] {
    for (const child of children) this.parents.set(child, parent);
    return children;
  }

  private async load(element: TreeElement & { type: 'connection' | 'node' }): Promise<TreeElement[]> {
    let connectionId = element.type === 'connection' ? element.config.id : element.connectionId;
    let parent = element.type === 'node' ? element.node.ref : undefined;
    // Um nó com escopo (um banco do PostgreSQL) vive numa sessão própria: a raiz dessa sessão é o conteúdo dele.
    if (element.type === 'node' && element.node.scope) {
      connectionId = scopedId(connectionId, element.node.scope);
      parent = undefined;
    }
    try {
      const driver = await this.manager.driver(connectionId);
      // a árvore em detalhe (pastas por tipo de objeto), se o driver tem; senão a lista plana
      const nodes = driver.browse ? await driver.browse(parent, { scoped: element.type === 'node' && !!element.node.scope }) : await driver.children(parent);
      return this.adopt(element, nodes.map((node): TreeElement => ({ type: 'node', connectionId, node })));
    } catch (e) {
      return this.adopt(element, [{ type: 'error', message: e instanceof Error ? e.message : String(e) }]);
    }
  }
}
