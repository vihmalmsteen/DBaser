import { basename } from 'node:path';
import * as vscode from 'vscode';
import { downstreamOf, upstreamOf, type PipelineGraph } from '../core/pipelineGraph';
import { NOTEBOOK_TYPE, type NotebookSupport } from './notebook';
import { pipelineHtml } from './pipelineHtml';
import { saveSetting } from './rowLimit';

/** O que a webview recebe: o notebook mostrado (ou nenhum) e o grafo dele. */
export interface GraphMessage extends PipelineGraph {
  type: 'graph';
  notebook: { uri: string; title: string } | null;
  /** Desenhar também os nós que não se ligam a nenhum outro (a caixa da barra; configuração `dbaser.pipeline.showStandaloneNodes`). */
  showStandalone: boolean;
}

const STANDALONE = 'pipeline.showStandaloneNodes';
const showStandaloneNodes = () => vscode.workspace.getConfiguration('dbaser').get<boolean>(STANDALONE, true);

/** Contexto que mostra a vista "Pipeline" no painel do DBaser (há um notebook .dbnb aberto). */
const CONTEXT = 'dbaser.pipelineNotebook';

/**
 * O grafo do pipeline do notebook `.dbnb` em uso, numa vista do painel do DBaser (ao lado dos resultados). Segue o último notebook
 * DBaser que esteve ativo enquanto a aba dele estiver aberta; redesenha quando uma célula roda, muda ou um nó é guardado.
 */
export class PipelineView implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewId = 'dbaser.pipeline';
  private view?: vscode.WebviewView;
  private ready = false;
  private notebook?: vscode.NotebookDocument;
  private timer?: ReturnType<typeof setTimeout>;
  private showStandalone = showStandaloneNodes();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly currentChanged = new vscode.EventEmitter<vscode.NotebookDocument | undefined>();
  /** O notebook mostrado mudou (a vista Objetos acompanha). */
  readonly onDidChangeCurrent = this.currentChanged.event;
  /** Última mensagem enviada (os testes de integração leem). */
  last?: GraphMessage;
  /** Só os testes: o que a webview disse que desenhou. */
  drawn?: { nodes: number; edges: number; selected: string | null };

  constructor(private readonly extensionUri: vscode.Uri, private readonly notebooks: NotebookSupport) {
    this.disposables.push(
      vscode.window.onDidChangeActiveNotebookEditor((editor) => this.follow(editor?.notebook)),
      notebooks.onDidChangeGraph((nb) => {
        if (nb === this.notebook) this.schedule();
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration(`dbaser.${STANDALONE}`)) return;
        this.showStandalone = showStandaloneNodes();
        this.post();
      }),
      vscode.window.tabGroups.onDidChangeTabs(() => {
        if (this.notebook && !this.hasTab(this.notebook)) this.follow(vscode.window.activeNotebookEditor?.notebook, true);
      }),
      vscode.commands.registerCommand('dbaser.notebook.showPipeline', async () => {
        this.follow(vscode.window.activeNotebookEditor?.notebook);
        await vscode.commands.executeCommand(`${PipelineView.viewId}.focus`);
      }),
    );
    this.follow(vscode.window.activeNotebookEditor?.notebook);
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.disposables.forEach((d) => d.dispose());
    this.currentChanged.dispose();
  }

  /** O notebook mostrado agora (testes). */
  get current(): vscode.NotebookDocument | undefined {
    return this.notebook;
  }

  private hasTab(nb: vscode.NotebookDocument): boolean {
    const key = nb.uri.toString();
    return vscode.window.tabGroups.all.some((g) => g.tabs.some((tab) => tab.input instanceof vscode.TabInputNotebook && tab.input.uri.toString() === key));
  }

  /** Passa a mostrar `nb` se for um notebook DBaser; outro editor qualquer não tira o grafo da tela (só fechar a aba tira). */
  private follow(nb: vscode.NotebookDocument | undefined, closed = false): void {
    const before = this.notebook;
    if (nb && nb.notebookType === NOTEBOOK_TYPE) this.notebook = nb;
    else if (closed) this.notebook = undefined;
    if (before !== this.notebook) this.currentChanged.fire(this.notebook);
    void vscode.commands.executeCommand('setContext', CONTEXT, this.notebook !== undefined);
    this.schedule();
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.ready = false;
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = pipelineHtml(view.webview, (f) => view.webview.asWebviewUri(vscode.Uri.joinPath(media, f)));
    view.webview.onDidReceiveMessage((m: Record<string, unknown>) => void this.onMessage(m));
    view.onDidChangeVisibility(() => this.schedule());
    view.onDidDispose(() => {
      if (this.view === view) {
        this.view = undefined;
        this.ready = false;
      }
    });
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.post(), 120);
  }

  /** Monta e manda o grafo agora (os testes chamam para não esperar o atraso). */
  post(): GraphMessage {
    const nb = this.notebook;
    const { showStandalone } = this;
    const message: GraphMessage = nb
      ? { type: 'graph', notebook: { uri: nb.uri.toString(), title: basename(nb.uri.path) || nb.uri.toString() }, showStandalone, ...this.notebooks.graphOf(nb) }
      : { type: 'graph', notebook: null, showStandalone, nodes: [], edges: [] };
    this.last = message;
    if (this.view && this.ready) void this.view.webview.postMessage(message);
    return message;
  }

  /** Trata uma mensagem da webview (os testes chamam direto). */
  async onMessage(m: Record<string, unknown>): Promise<void> {
    const nb = this.notebook;
    switch (m.type) {
      case 'ready':
        this.ready = true;
        this.post();
        break;
      case 'test:drawn':
        this.drawn = { nodes: Number(m.nodes), edges: Number(m.edges), selected: (m.selected as string | null) ?? null };
        break;
      case 'reveal': {
        const cell = typeof m.id === 'string' ? this.notebooks.cellByUri(m.id) : undefined;
        if (!cell) break;
        const range = new vscode.NotebookRange(cell.index, cell.index + 1);
        // o foco fica no grafo (Enter executa o nó escolhido); o notebook só rola até a célula
        const editor = await vscode.window.showNotebookDocument(cell.notebook, { selections: [range], preserveFocus: true });
        editor.revealRange(range, vscode.NotebookEditorRevealType.InCenterIfOutsideViewport);
        break;
      }
      case 'run': {
        if (!nb || typeof m.id !== 'string') break;
        const graph = this.notebooks.graphOf(nb);
        const scope = m.scope === 'upstream' ? upstreamOf(graph, m.id) : m.scope === 'downstream' ? downstreamOf(graph, m.id) : [];
        await this.run(nb, [m.id, ...scope]);
        break;
      }
      case 'pref':
        if (m.key !== 'showStandalone' || typeof m.value !== 'boolean') break;
        this.showStandalone = m.value; // já vale para o próximo grafo, mesmo se a configuração não puder ser gravada
        await saveSetting(STANDALONE, m.value).catch((e) => void vscode.window.showErrorMessage(e instanceof Error ? e.message : String(e)));
        break;
      case 'runAll':
        if (nb) await this.run(nb, this.notebooks.graphOf(nb).nodes.map((n) => n.id));
        break;
    }
  }

  /** Executa as células (pelo id do documento), na ordem do notebook, com o kernel escolhido nele. */
  private async run(nb: vscode.NotebookDocument, ids: string[]): Promise<void> {
    const wanted = new Set(ids);
    const indexes = nb
      .getCells()
      .filter((c) => wanted.has(c.document.uri.toString()))
      .map((c) => c.index)
      .sort((a, b) => a - b);
    if (indexes.length === 0) return;
    await vscode.commands.executeCommand('notebook.cell.execute', { ranges: indexes.map((i) => ({ start: i, end: i + 1 })), document: nb.uri });
  }
}
