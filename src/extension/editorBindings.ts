import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connections';
import { t } from '../core/i18n';
import type { ConnectionConfig } from '../core/types';

const KEY = 'dbaser.bindings';

/**
 * Qual conexão cada editor de consulta usa. Persistido por arquivo; mostrado na barra de status e em CodeLens.
 * Um editor é "de consulta" se for SQL ou se tiver sido ligado a uma conexão (Redis, Mongo...): assim o Ctrl+Enter
 * não sequestra arquivos JavaScript comuns.
 */
export class EditorBindings implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly lensEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.lensEmitter.event;
  private readonly bindingEmitter = new vscode.EventEmitter<vscode.TextDocument>();
  /** A pessoa ligou um editor a uma conexão. */
  readonly onDidChangeBinding = this.bindingEmitter.event;
  private readonly status: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];
  private map: Record<string, string>;
  /** O host está sendo desligado: os documentos "fecham" junto, e isso não é a pessoa descartando o editor. */
  private shuttingDown = false;
  /** Notebooks: a conexão do notebook a que pertence um documento de célula (preenchido pelo suporte a notebooks). */
  notebookConnection: (doc: vscode.TextDocument) => string | undefined = () => undefined;

  constructor(private readonly context: vscode.ExtensionContext, private readonly manager: ConnectionManager) {
    this.map = context.workspaceState.get<Record<string, string>>(KEY, {});
    this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
    this.status.command = 'dbaser.selectConnection';
    this.disposables.push(
      this.status,
      this.lensEmitter,
      this.bindingEmitter,
      vscode.window.onDidChangeActiveTextEditor(() => this.updateStatus()),
      vscode.workspace.onDidOpenTextDocument(() => this.updateStatus()),
      vscode.workspace.onDidCloseTextDocument((doc) => this.release(doc)),
      manager.onDidChange(() => {
        this.prune();
        this.updateStatus();
        this.lensEmitter.fire();
      }),
    );
    this.updateStatus();
  }

  dispose(): void {
    this.disposables.forEach((d) => d.dispose());
  }

  /** Avisa que o host vai morrer (recarregar a janela, fechar): daqui para a frente fechar documentos não solta a ligação. */
  markShuttingDown(): void {
    this.shuttingDown = true;
  }

  /**
   * Uma consulta sem nome foi fechada: a ligação dela com a conexão acaba. O endereço (`untitled:Untitled-1`) é reaproveitado pelo
   * próximo editor sem nome, que herdaria a conexão (e viraria "consulta") sem a pessoa ter pedido. Trocar a linguagem do editor
   * fecha e reabre o documento no mesmo instante: por isso espera um pouco e só solta se ele não voltou.
   */
  private release(doc: vscode.TextDocument): void {
    if (this.shuttingDown || doc.uri.scheme !== 'untitled') return;
    const key = doc.uri.toString();
    if (!(key in this.map)) return;
    setTimeout(() => {
      if (this.shuttingDown || !(key in this.map) || vscode.workspace.textDocuments.some((d) => d.uri.toString() === key)) return;
      const { [key]: _gone, ...rest } = this.map;
      this.map = rest;
      void this.context.workspaceState.update(KEY, this.map);
      this.lensEmitter.fire();
    }, 250);
  }

  /** Linguagem dos editores desta conexão ("sql" se o driver não disser outra). */
  languageOf(config: ConnectionConfig): string {
    return this.manager.factoryFor(config.kind)?.language ?? 'sql';
  }

  isQueryDoc(doc: vscode.TextDocument): boolean {
    if (doc.languageId === 'sql') return true;
    const id = this.map[doc.uri.toString()];
    return !!id && !!this.manager.get(id);
  }

  /** Conexão ligada ao documento. Num editor SQL sem ligação, se existir uma só conexão SQL, usa essa. */
  get(doc: vscode.TextDocument): string | undefined {
    const id = this.map[doc.uri.toString()];
    if (id && this.manager.get(id)) return id;
    if (doc.languageId !== 'sql') return undefined;
    const sql = this.manager.list().filter((c) => this.languageOf(c) === 'sql');
    return sql.length === 1 ? sql[0]!.id : undefined;
  }

  /** A conexão que a pessoa ligou a este documento (sem a escolha automática da única conexão SQL de `get`). */
  explicit(doc: vscode.TextDocument): string | undefined {
    const id = this.map[doc.uri.toString()];
    return id && this.manager.get(id) ? id : undefined;
  }

  async set(doc: vscode.TextDocument, connectionId: string): Promise<void> {
    this.map = { ...this.map, [doc.uri.toString()]: connectionId };
    await this.context.workspaceState.update(KEY, this.map);
    this.updateStatus();
    this.lensEmitter.fire();
    this.bindingEmitter.fire(doc);
  }

  /** Pergunta ao usuário (só conexões compatíveis com a linguagem do editor). Devolve o id escolhido e já liga ao documento. */
  async choose(doc: vscode.TextDocument): Promise<string | undefined> {
    const compatible = this.manager.list().filter((c) => this.languageOf(c) === doc.languageId);
    if (compatible.length === 0) {
      const go = await vscode.window.showInformationMessage(
        this.manager.list().length === 0 ? t('No connections saved.') : t('No connection compatible with this editor.'),
        t('New connection'),
      );
      if (go) await vscode.commands.executeCommand('dbaser.addConnection');
      return undefined;
    }
    const current = this.get(doc);
    const picked = await vscode.window.showQuickPick(
      compatible.map((c) => ({ label: c.name, description: c.id === current ? t('(current)') : undefined, id: c.id })),
      { title: t('Connection for this editor') },
    );
    if (!picked) return undefined;
    await this.set(doc, picked.id);
    return picked.id;
  }

  provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
    if (!this.isQueryDoc(doc) || doc.uri.scheme === 'vscode-notebook-cell') return [];
    const range = new vscode.Range(0, 0, 0, 0);
    const id = this.get(doc);
    const name = id ? this.manager.get(id)?.name : undefined;
    return [
      new vscode.CodeLens(range, { title: t('▶ Run'), command: 'dbaser.runQuery' }),
      new vscode.CodeLens(range, {
        title: name ? `⛁ ${name}` : t('⛁ Choose connection'),
        command: 'dbaser.selectConnection',
      }),
    ];
  }

  private updateStatus(): void {
    const editor = vscode.window.activeTextEditor;
    const isQuery = !!editor && this.isQueryDoc(editor.document);
    void vscode.commands.executeCommand('setContext', 'dbaser.isQueryEditor', isQuery);
    if (!editor || !isQuery) {
      this.status.hide();
      return;
    }
    const id = this.get(editor.document);
    const name = id ? this.manager.get(id)?.name : undefined;
    this.status.text = `$(database) ${name ?? t('No connection')}`;
    this.status.tooltip = t('DBaser: connection of this editor (click to change)');
    this.status.show();
  }

  private prune(): void {
    const alive = Object.fromEntries(Object.entries(this.map).filter(([, id]) => this.manager.get(id)));
    if (Object.keys(alive).length !== Object.keys(this.map).length) {
      this.map = alive;
      void this.context.workspaceState.update(KEY, this.map);
    }
  }
}
