import { writeFile } from 'node:fs/promises';
import * as vscode from 'vscode';
import { flavorFor } from '../core/completion';
import type { ConnectionManager } from '../core/connections';
import type { ErdModel } from '../core/erd';
import { t, tn } from '../core/i18n';
import { composeDdl, toMermaid } from '../core/erdExport';
import { PANEL_STATE_VERSION, parseErdState, type ErdPanelState } from '../core/panelState';
import type { Driver, NodeRef, TableDdl } from '../core/types';
import { erdHtml } from './erdHtml';
import type { QueryRunner } from './runner';
import { setState } from './state';

interface SavedLayout {
  positions: Record<string, [number, number]>;
  mode?: 'all' | 'keys';
  showViews?: boolean;
  group?: boolean;
}

interface Deps {
  manager: ConnectionManager;
  runner: QueryRunner;
  extensionUri: vscode.Uri;
  state: vscode.Memento;
  /** Abre a aba de dados de uma tabela/view do diagrama (duplo clique). */
  openTable(connectionId: string, ref: NodeRef): Promise<unknown>;
  /** Abre o texto gerado (DDL num editor SQL ligado à conexão; Mermaid num documento Markdown). */
  openText(connectionId: string, what: 'mermaid' | 'ddl', content: string): Promise<unknown>;
}

const LAYOUTS = 'dbaser.erdLayouts';
/** Largura do painel lateral escolhida pela pessoa: vale para todos os diagramas. */
const SIDE_WIDTH = 'dbaser.erdSideWidth';

export class ErdPanel {
  readonly panel: vscode.WebviewPanel;
  model?: ErdModel;
  /** Ganchos de teste: último estado enviado pela webview e o pedido que espera a resposta marcada (ver `test`). */
  testState?: Record<string, any>;
  private testId = 0;
  private pendingTest?: { id: number; resolve(state: Record<string, any>): void };
  /** Último Mermaid/DDL gerado (copiado para a área de transferência). */
  lastText?: { what: 'mermaid' | 'ddl'; keys: string[]; text: string };
  private ready = false;
  private disposed = false;
  private queued?: unknown;
  private pendingExport?: { format: string; resolve(data: string): void; reject(e: Error): void };
  private loading?: Promise<void>;
  /** Reaberto com a janela: a primeira leitura espera a conexão (as outras abas reabertas dela carregam ao mesmo tempo). */
  private waitForConnection: boolean;

  constructor(
    private readonly deps: Deps,
    private readonly panels: ErdPanels,
    readonly connectionId: string,
    readonly ref: NodeRef | undefined,
    readonly label: string,
    /** O painel que o VS Code recriou ao reabrir a janela (`ErdPanels.restore`); sem ele, abre um novo. */
    existing?: vscode.WebviewPanel,
  ) {
    const media = vscode.Uri.joinPath(deps.extensionUri, 'media');
    this.waitForConnection = existing !== undefined;
    const options = { enableScripts: true, localResourceRoots: [media] };
    this.panel = existing ?? vscode.window.createWebviewPanel(ErdPanels.viewType, t('ER · {0}', label), vscode.ViewColumn.Active, { ...options, retainContextWhenHidden: true });
    if (existing) {
      existing.webview.options = options;
      existing.title = t('ER · {0}', label);
    }
    this.panel.iconPath = vscode.Uri.joinPath(media, 'icon.svg');
    this.panel.webview.html = erdHtml(this.panel.webview, (f) => this.panel.webview.asWebviewUri(vscode.Uri.joinPath(media, f)));
    this.panel.webview.onDidReceiveMessage((m) => void this.onMessage(m));
    this.panel.onDidDispose(() => {
      this.disposed = true;
      this.pendingExport?.reject(new Error(t('The diagram was closed.')));
      panels.forget(this);
    });
  }

  get key(): string {
    return `${this.connectionId}|${this.ref ? this.ref.path.join('␟') : ''}`;
  }

  reveal(): void {
    this.panel.reveal(undefined, true);
  }

  private send(message: unknown): void {
    if (this.disposed) return;
    if (this.ready) void this.panel.webview.postMessage(message);
    else this.queued = message; // antes de a webview ficar pronta só interessa a última
  }

  /** A página guarda (setState) o que o VS Code devolve ao reabrir a janela: sem isso a aba voltava vazia. Vai junto a largura do painel lateral. */
  private persist(): void {
    const state: ErdPanelState = { v: PANEL_STATE_VERSION, connectionId: this.connectionId, ...(this.ref ? { ref: this.ref } : {}), label: this.label };
    if (!this.disposed) this.panel.webview.postMessage({ type: 'persist', state, sideWidth: this.panels.sideWidth }).then(undefined, () => undefined);
  }

  private async onMessage(m: Record<string, unknown>): Promise<void> {
    try {
      switch (m.type) {
        case 'ready':
          this.ready = true;
          this.persist();
          if (this.queued) {
            const q = this.queued;
            this.queued = undefined;
            this.send(q);
          } else await this.load();
          break;
        case 'reload':
          await this.load();
          break;
        case 'layout':
          await this.saveLayout(m);
          break;
        case 'side-width': // sem número: a pessoa voltou à largura padrão
          await this.panels.setSideWidth(Number.isFinite(m.width) ? Math.round(Number(m.width)) : undefined);
          break;
        case 'open': {
          const path = Array.isArray(m.path) ? m.path.map(String) : [];
          if (path.length > 0) await this.deps.openTable(this.connectionId, { kind: m.kind === 'view' ? 'view' : 'table', path });
          break;
        }
        case 'details':
          await this.sendDetails(String(m.key));
          break;
        case 'export-text':
          await this.exportText(m.what === 'ddl' ? 'ddl' : 'mermaid', Array.isArray(m.keys) ? m.keys.map(String) : []);
          break;
        case 'export-click':
          await this.exportDialog(m.format === 'png' ? 'png' : 'svg');
          break;
        case 'exported': {
          const p = this.pendingExport;
          this.pendingExport = undefined;
          if (p && typeof m.error === 'string') p.reject(new Error(m.error));
          else if (p && typeof m.data === 'string') p.resolve(m.data);
          break;
        }
        case 'test:state':
          this.testState = m;
          if (this.pendingTest && m.ack === this.pendingTest.id) this.pendingTest.resolve(m);
          break;
        default:
          break;
      }
    } catch (e) {
      void vscode.window.showErrorMessage(t('ER diagram: {0}', e instanceof Error ? e.message : e));
    }
  }

  /** Lê o schema do servidor (de uma vez) e entrega o modelo, com a disposição que o usuário tinha arrumado. */
  load(): Promise<void> {
    this.loading = (async () => {
      this.send({ type: 'loading' });
      try {
        // diagrama reaberto com a janela, de uma conexão que já foi removida
        if (!this.deps.manager.get(this.connectionId)) throw new Error(t('The connection of this diagram no longer exists.'));
        const max = vscode.workspace.getConfiguration('dbaser').get<number>('erdMaxTables', 300);
        const read = async (driver: Driver): Promise<ErdModel> => {
          if (!driver.erd) throw new Error(t('This connection type has no ER diagram.'));
          return driver.erd(this.ref, { maxTables: max });
        };
        const wait = this.waitForConnection;
        this.waitForConnection = false; // o Atualizar da pessoa recusa na hora, como sempre
        const model = await (wait ? this.deps.runner.exclusiveWhenFree(this.connectionId, read) : this.deps.runner.exclusive(this.connectionId, read));
        this.model = model;
        this.panel.title = t('ER · {0} · {1}', model.title, this.deps.manager.get(this.connectionId)?.name ?? '');
        this.send({ type: 'model', model, saved: this.panels.layouts()[this.key] ?? { positions: {} } });
      } catch (e) {
        this.send({ type: 'error', message: e instanceof Error ? e.message : String(e) });
      }
    })();
    return this.loading;
  }

  private async saveLayout(m: Record<string, unknown>): Promise<void> {
    const positions: SavedLayout['positions'] = {};
    const raw = m.positions && typeof m.positions === 'object' ? (m.positions as Record<string, unknown>) : {};
    for (const [k, v] of Object.entries(raw).slice(0, 5000)) {
      if (Array.isArray(v) && Number.isFinite(v[0]) && Number.isFinite(v[1])) positions[k] = [Number(v[0]), Number(v[1])];
    }
    await this.panels.setLayout(this.key, { positions, mode: m.mode === 'keys' ? 'keys' : 'all', showViews: m.showViews !== false, group: m.group !== false });
  }

  /** Colunas extras (auto, gerada) e índices de uma tabela do diagrama, lidos do servidor sob demanda. */
  private async sendDetails(key: string): Promise<void> {
    const table = this.model?.tables.find((t) => t.key === key);
    if (!table || table.external) return;
    const ref: NodeRef = { kind: table.kind, path: table.path };
    try {
      const out = await this.deps.runner.exclusive(this.connectionId, async (driver) => {
        const info = driver.tableInfo ? await driver.tableInfo(ref) : undefined;
        const indexes = driver.indexes ? await driver.indexes(ref) : [];
        return { info, indexes };
      });
      this.send({ type: 'details', key, columns: out.info?.columns.map((c) => ({ name: c.name, auto: c.auto, generated: c.generated })) ?? [], indexes: out.indexes });
    } catch (e) {
      this.send({ type: 'details', key, error: e instanceof Error ? e.message : String(e) });
    }
  }

  /**
   * DDL completo das tabelas, lido do banco (defaults, identity, checks, índices, chaves estrangeiras com ações). Quem não deu
   * para ler (conexão ocupada, motor sem suporte, erro) sai como esqueleto estrutural, com o motivo num comentário.
   */
  private async readDdl(model: ErdModel, sel: string[], kind: string): Promise<string> {
    const wanted = model.tables.filter((t) => !t.external && (sel.length === 0 || sel.includes(t.key)));
    const parts = new Map<string, TableDdl>();
    const failed = new Map<string, string>();
    const config = vscode.workspace.getConfiguration('dbaser');
    const options = { triggers: config.get<boolean>('ddl.triggers', true), permissions: config.get<boolean>('ddl.permissions', true) };
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('Reading the DDL from the database…') }, (progress) =>
        this.deps.runner.exclusive(this.connectionId, async (driver) => {
          if (!driver.ddl) throw new Error(t('this connection type does not read the DDL from the database'));
          for (const [i, tb] of wanted.entries()) {
            progress.report({ message: t('{0} ({1} of {2})', tb.name, i + 1, wanted.length) });
            try {
              parts.set(tb.key, await driver.ddl({ kind: tb.kind, path: tb.path }, options));
            } catch (e) {
              failed.set(tb.key, e instanceof Error ? e.message : String(e));
            }
          }
        }),
      );
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      for (const t of wanted) if (!parts.has(t.key)) failed.set(t.key, why);
    }
    return composeDdl(model, sel, parts, { kind, quote: flavorFor(kind).quote, failed });
  }

  /** Copia o Mermaid ou o DDL das tabelas (sem seleção, de todas) e oferece abrir num editor. */
  async exportText(what: 'mermaid' | 'ddl', keys: string[]): Promise<string | undefined> {
    const model = this.model;
    if (!model) return undefined;
    const known = new Set(model.tables.map((t) => t.key));
    const sel = keys.filter((k) => known.has(k));
    const kind = this.deps.manager.get(this.connectionId)?.kind ?? '';
    const text = what === 'ddl' ? await this.readDdl(model, sel, kind) : toMermaid(model, sel);
    await vscode.env.clipboard.writeText(text);
    this.lastText = { what, keys: sel, text };
    const n = sel.length || model.tables.length;
    void vscode.window
      .showInformationMessage(tn('Copied {1} for {0} table.', 'Copied {1} for {0} tables.', n, what === 'ddl' ? 'DDL' : 'Mermaid'), t('Open in editor'))
      .then((pick) => (pick ? this.deps.openText(this.connectionId, what, text) : undefined));
    return text;
  }

  /** Pede a imagem à webview (que tem o desenho) e grava em `path`, ou pergunta onde gravar. */
  async export(format: 'svg' | 'png', path?: string): Promise<string | undefined> {
    const data = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(t('The webview did not respond to the export request.'))), 30_000);
      this.pendingExport = {
        format,
        resolve: (d) => (clearTimeout(timer), resolve(d)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      };
      this.send({ type: 'export-request', format });
    });
    let target = path;
    if (!target) {
      const home = vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(process.env.USERPROFILE ?? process.env.HOME ?? '.');
      const name = t('diagram-{0}.{1}', (this.model?.title ?? 'er').replace(/[^\p{L}\p{N}_-]+/gu, '-'), format);
      const uri = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.joinPath(home, name), filters: format === 'png' ? { PNG: ['png'] } : { SVG: ['svg'] }, saveLabel: t('Save') });
      if (!uri) return undefined;
      target = uri.fsPath;
    }
    if (format === 'png') await writeFile(target, Buffer.from(data, 'base64'));
    else await writeFile(target, data, 'utf8');
    return target;
  }

  private async exportDialog(format: 'svg' | 'png'): Promise<void> {
    const saved = await this.export(format);
    if (saved) void vscode.window.showInformationMessage(t('Diagram saved to {0}', saved));
  }

  /**
   * Gancho de teste: manda um comando à webview e devolve o estado logo depois dele. A resposta vem marcada com o número do pedido:
   * contar estados não basta, porque chegam estados avulsos (os detalhes da tabela selecionada, lidos do servidor) a qualquer momento,
   * e um deles era tomado pela resposta do comando seguinte.
   */
  async test(op: Record<string, unknown>, timeoutMs = 10_000): Promise<Record<string, any>> {
    const id = ++this.testId;
    const state = await new Promise<Record<string, any> | undefined>((resolve) => {
      const timer = setTimeout(() => resolve(undefined), timeoutMs);
      this.pendingTest = { id, resolve: (s) => (clearTimeout(timer), resolve(s)) };
      this.send({ type: '__test', ...op, ack: id }); // não `id`: é campo de operação (toolbar)
    });
    if (this.pendingTest?.id === id) this.pendingTest = undefined;
    if (!state) throw new Error(t('The webview did not respond to the test hook "{0}".', String(op.op)));
    if (state.testError) throw new Error(`${String(op.op)}: ${state.testError}`);
    return state;
  }

  /** Espera o diagrama estar desenhado (ou ter mostrado um erro). */
  async settled(timeoutMs = 20_000): Promise<Record<string, any>> {
    await this.loading;
    const until = Date.now() + timeoutMs;
    while (Date.now() < until && !(this.testState?.loaded === true || (this.testState && this.testState.note))) await new Promise((r) => setTimeout(r, 20));
    if (!this.testState) throw new Error(t('The webview did not draw the diagram in time.'));
    return this.testState;
  }

  dispose(): void {
    this.panel.dispose();
  }
}

/** Diagramas abertos. Pedir o mesmo escopo de novo só traz o painel existente para a frente. */
export class ErdPanels implements vscode.Disposable {
  static readonly viewType = 'dbaser.erd';
  private readonly all = new Set<ErdPanel>();
  /**
   * O que a pessoa mudou nesta janela vale na hora, sem depender de a gravação já ter terminado. Das disposições, só as mexidas aqui:
   * as dos outros diagramas continuam vindo do globalState, onde outra janela pode ter gravado. Largura sem valor: a padrão.
   */
  private readonly arranged: Record<string, SavedLayout> = {};
  private width: number | undefined;
  private saving: Promise<void> = Promise.resolve();

  constructor(private readonly deps: Deps) {
    this.width = deps.state.get<number>(SIDE_WIDTH);
  }

  get sideWidth(): number | undefined {
    return this.width;
  }

  setSideWidth(width: number | undefined): Promise<void> {
    this.width = width;
    return this.save(SIDE_WIDTH, () => this.width);
  }

  layouts(): Record<string, SavedLayout> {
    return { ...this.deps.state.get<Record<string, SavedLayout>>(LAYOUTS), ...this.arranged };
  }

  setLayout(key: string, layout: SavedLayout): Promise<void> {
    this.arranged[key] = layout;
    return this.save(LAYOUTS, () => this.layouts());
  }

  /** Uma gravação de cada vez: `setState` confere e regrava, e duas juntas desfariam uma à outra. */
  private save(key: string, value: () => unknown): Promise<void> {
    const done = this.saving.then(() => setState(this.deps.state, key, value()));
    this.saving = done.catch(() => undefined);
    return done;
  }

  /**
   * O VS Code reabriu a janela com um diagrama aberto (`WebviewPanelSerializer`): o painel volta com o estado que a página guardou e lê o
   * schema de novo. Estado que não serve (de antes desta versão) ou um diagrama do mesmo escopo já aberto: a aba fecha, em vez de ficar vazia.
   */
  restore(panel: vscode.WebviewPanel, state: unknown): ErdPanel | undefined {
    const s = parseErdState(state);
    const key = s ? `${s.connectionId}|${s.ref ? s.ref.path.join('␟') : ''}` : '';
    if (!s || [...this.all].some((p) => p.key === key)) {
      panel.dispose();
      return undefined;
    }
    const restored = new ErdPanel(this.deps, this, s.connectionId, s.ref, s.label, panel);
    this.all.add(restored);
    return restored;
  }

  list(): ErdPanel[] {
    return [...this.all];
  }

  open(connectionId: string, ref: NodeRef | undefined): ErdPanel {
    const key = `${connectionId}|${ref ? ref.path.join('␟') : ''}`;
    const existing = [...this.all].find((p) => p.key === key);
    if (existing) {
      existing.reveal();
      return existing;
    }
    const name = this.deps.manager.get(connectionId)?.name ?? '?';
    const panel = new ErdPanel(this.deps, this, connectionId, ref, ref ? `${ref.path.join('.')} (${name})` : name);
    this.all.add(panel);
    return panel;
  }

  forget(panel: ErdPanel): void {
    this.all.delete(panel);
  }

  dispose(): void {
    for (const p of [...this.all]) p.dispose();
  }
}

