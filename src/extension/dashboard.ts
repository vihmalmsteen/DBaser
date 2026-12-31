import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path';
import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connections';
import { emptyDashboard, MIN_REFRESH, optionsOf, parseChoices, parseDashboard, parseFilter, parseInterval, serializeDashboard, waitsForItself, withNotebook, type DashboardCard, type DashboardFile } from '../core/dashboard';
import { emptyCards, exportHtml, exportState, librariesFor, themeCss, themeNames, type LiveCard, type LiveCell, type LiveDashboard } from '../core/dashboardExport';
import { approvalOf } from '../core/dashboardPlan';
import { num, t, tn } from '../core/i18n';
import { parseNotebook, serializeNotebook, type NotebookCell, type NotebookFile } from '../core/notebook';
import type { JsonValue, QueryResult } from '../core/types';
import * as Layout from '../../media/dashlogic.js';
import { cellId, DashboardLanes, DashboardRun, notebookUri } from './dashboardRun';
import { dashboardHtml } from './dashboardHtml';
import type { Exporter, ResultSurface } from './exporter';
import { GRID_PREF_KEYS, gridPrefs, parseRowsRequest, setGridPref, type FileFormat } from './gridMessages';
import { MAP_PREF_KEYS, mapPrefs, type MapStreets } from './mapTiles';
import { NOTEBOOK_TYPE, type NotebookSupport } from './notebook';
import { askLimit, saveSetting } from './rowLimit';
import type { QueryRunner } from './runner';
import { setState } from './state';

const APPROVED_KEY = 'dbaser.dashboard.approved';
const MAX_APPROVED = 1000;
/** Código maior que isto não cabe no diálogo de autorização: fica o começo, e o botão que abre o notebook. */
const CODE_SHOWN = 900;
/** Com mais células que isto no diálogo, só o nome e o motivo de cada uma; e até quantas ele cita. */
const CODES_SHOWN = 6;
const ASKS_SHOWN = 20;
const ALWAYS = 'dashboard.allowWithoutAsking';
const SETTLE_MS = 300;
/** Quanto se espera a página dizer as cores dela, ao exportar. */
const LOOK_MS = 10_000;

export interface DashboardDeps {
  context: vscode.ExtensionContext;
  manager: ConnectionManager;
  runner: QueryRunner;
  notebooks: NotebookSupport;
  exporter: Exporter;
  streets: MapStreets;
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const newId = (used: Iterable<string>): string => {
  const taken = new Set(used);
  for (;;) {
    const id = randomUUID().slice(0, 8);
    if (!taken.has(id)) return id;
  }
};

/** O caminho de um notebook como ele vai para o arquivo do painel: relativo à pasta dele, com `/`. */
export function pathFrom(dashboard: vscode.Uri, notebook: vscode.Uri): string {
  const rel = relative(dirname(dashboard.fsPath), notebook.fsPath);
  return (rel === '' || isAbsolute(rel) ? notebook.fsPath : rel).replaceAll('\\', '/');
}

/** Uma célula que espera a pessoa permitir. */
type Ask = ReturnType<DashboardRun['toApprove']>[number];

/** Uma coisa que uma célula pode pôr num painel. */
interface Piece {
  show: DashboardCard['show'];
  chart?: string;
  type?: string;
  label: string;
  detail: string;
}

function piecesOf(cell: NotebookCell): Piece[] {
  if (cell.type === 'markdown') {
    const line = cell.source.split('\n').map((l) => l.replace(/^[#>*\s-]+/, '').trim()).find(Boolean);
    return line ? [{ show: 'text', label: `$(markdown) ${line.slice(0, 80)}`, detail: t('Text') }] : [];
  }
  if (cell.language === 'dbaser-write' || cell.source.trim() === '') return [];
  const name = cell.name ?? cell.source.replace(/\s+/g, ' ').trim().slice(0, 60);
  return [
    ...(cell.charts ?? []).map((c): Piece => ({ show: 'chart', chart: c.id, type: c.type, label: `$(graph) ${c.title || CHART_NAMES()[c.type] || c.type}`, detail: name })),
    { show: 'table', label: `$(table) ${name}`, detail: t('Table with the result') },
  ];
}

const CHART_NAMES = (): Record<string, string> => ({
  bar: t('Bars'), line: t('Line'), scatter: t('Scatter'), kpi: t('KPI'), donut: t('Donut'), histogram: t('Histogram'), sankey: t('Sankey'), mapPoints: t('Point map'), mapRegions: t('Region map'), pivot: t('Pivot table'),
});

/** Como chamar um cartão numa lista: o título que ele tem na tela. */
const titleOf = (c: LiveCard): string =>
  c.title || c.config?.title || c.name || (c.config && CHART_NAMES()[c.config.type]) || (c.show === 'text' ? t('Text') : c.show === 'chart' ? t('Chart') : t('Table'));

/** Põe cartões no painel, cada um num lugar livre. */
function withCards(file: DashboardFile, notebook: string, pieces: readonly (Piece & { cell: string })[]): DashboardFile {
  const cards = [...file.cards];
  for (const p of pieces) {
    const place = Layout.spotFor(cards, Layout.sizeFor(p.show, p.type));
    cards.push({ id: newId(cards.map((c) => c.id)), show: p.show, notebook, cell: p.cell, ...(p.chart ? { chart: p.chart } : {}), ...place });
  }
  return { ...file, cards };
}

/**
 * Painéis (`.dbdash`): gráficos, tabelas e textos de células de notebooks numa tela só, com filtros no topo e atualização automática. O arquivo
 * é editado como texto por baixo (desfazer, salvar, comparar no Git funcionam sozinhos); quem executa as células é `DashboardRun`.
 */
export class Dashboards implements vscode.CustomTextEditorProvider, vscode.Disposable {
  static readonly viewType = 'dbaser.dashboard';
  readonly lanes: DashboardLanes;
  private readonly open = new Set<DashboardPanel>();
  private readonly subscriptions: vscode.Disposable[] = [];

  constructor(readonly deps: DashboardDeps) {
    this.lanes = new DashboardLanes(deps.manager, deps.runner);
    const cmd = (id: string, fn: (...args: never[]) => unknown) => vscode.commands.registerCommand(id, fn);
    this.subscriptions.push(
      vscode.window.registerCustomEditorProvider(Dashboards.viewType, this, { supportsMultipleEditorsPerDocument: true }),
      cmd('dbaser.dashboard.new', () => this.create()),
      cmd('dbaser.dashboard.addCell', (cell?: vscode.NotebookCell) => this.addCell(cell)),
      cmd('dbaser.dashboard.openAsText', (uri?: vscode.Uri) => this.openAsText(uri)),
      cmd('dbaser.dashboard.export', () => [...this.open].find((p) => p.panel.active)?.receive({ type: 'export' })),
      vscode.workspace.onDidChangeConfiguration((e) => {
        for (const p of this.open) p.configured(e);
      }),
      deps.manager.onDidChange(() => {
        for (const p of this.open) void p.run.reread();
      }),
    );
  }

  /** Os painéis abertos (testes). */
  list(): DashboardPanel[] {
    return [...this.open];
  }

  dispose(): void {
    this.subscriptions.forEach((s) => s.dispose());
    for (const p of [...this.open]) p.dispose();
  }

  async resolveCustomTextEditor(document: vscode.TextDocument, panel: vscode.WebviewPanel): Promise<void> {
    const one = new DashboardPanel(this, document, panel);
    this.open.add(one);
    panel.onDidDispose(() => {
      this.open.delete(one);
      one.dispose();
      if (this.open.size === 0) void this.lanes.close();
    });
    await one.start();
  }

  // ---- autorizações ----

  /** A pessoa já permitiu esta célula, ou permitiu tudo (só vale na configuração dela: um projeto não consegue ligar). */
  approved = (hash: string): boolean =>
    vscode.workspace.getConfiguration('dbaser').get<boolean>(ALWAYS, false) || this.deps.context.globalState.get<string[]>(APPROVED_KEY, []).includes(hash);

  async approve(hashes: string[]): Promise<void> {
    const now = this.deps.context.globalState.get<string[]>(APPROVED_KEY, []).filter((h) => !hashes.includes(h));
    await setState(this.deps.context.globalState, APPROVED_KEY, [...now, ...hashes].slice(-MAX_APPROVED));
    for (const p of this.open) p.run.retry();
  }

  // ---- criar e acrescentar ----

  private async create(): Promise<void> {
    const uri = await this.askFile(vscode.window.activeNotebookEditor?.notebook.uri);
    if (uri) await vscode.commands.executeCommand('vscode.openWith', uri, Dashboards.viewType);
  }

  /** Pergunta onde criar um painel e grava o arquivo vazio. */
  private async askFile(near?: vscode.Uri): Promise<vscode.Uri | undefined> {
    const folder = near?.scheme === 'file' ? vscode.Uri.joinPath(near, '..') : vscode.workspace.workspaceFolders?.[0]?.uri;
    const name = near?.scheme === 'file' ? basename(near.fsPath, extname(near.fsPath)) : t('dashboard');
    const uri = await vscode.window.showSaveDialog({
      title: t('New dashboard'), saveLabel: t('Create'), filters: { [t('DBaser dashboard')]: ['dbdash'] },
      ...(folder ? { defaultUri: vscode.Uri.joinPath(folder, `${name}.dbdash`) } : {}),
    });
    if (!uri) return undefined;
    await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(serializeDashboard(emptyDashboard())));
    return uri;
  }

  private openAsText(uri?: vscode.Uri): Thenable<unknown> | undefined {
    const target = uri ?? [...this.open].find((p) => p.panel.active)?.document.uri;
    return target ? vscode.commands.executeCommand('vscode.openWith', target, 'default') : undefined;
  }

  /** Os arquivos de painel conhecidos: os abertos e os das pastas abertas. */
  private async files(pattern: string, first: readonly vscode.Uri[]): Promise<vscode.Uri[]> {
    const found = await vscode.workspace.findFiles(pattern, '**/node_modules/**', 200);
    const all = new Map([...first, ...found.sort((a, b) => a.path.localeCompare(b.path))].map((u) => [u.toString(), u]));
    return [...all.values()];
  }

  /** Uma célula do notebook aberto vai para um painel (o botão dela). */
  async addCell(cell?: vscode.NotebookCell): Promise<void> {
    const editor = vscode.window.activeNotebookEditor;
    const target = cell ?? (editor && editor.notebook.notebookType === NOTEBOOK_TYPE && editor.notebook.cellCount > 0 ? editor.notebook.cellAt(editor.selection.start) : undefined);
    if (!target) return;
    const nb = target.notebook;
    if (nb.isUntitled) {
      void vscode.window.showInformationMessage(t('Save the notebook first: the dashboard points to its file.'));
      return;
    }
    const pieces = piecesOf(this.deps.notebooks.fileOf(nb).cells[target.index]!);
    if (pieces.length === 0) {
      void vscode.window.showInformationMessage(t('There is nothing in this cell to put on a dashboard.'));
      return;
    }
    let chosen = pieces;
    if (pieces.length > 1) {
      const pick = await vscode.window.showQuickPick(pieces.map((p, i) => ({ label: p.label, description: p.detail, picked: i === 0, piece: p })), { title: t('What goes on the dashboard?'), canPickMany: true });
      if (!pick || pick.length === 0) return;
      chosen = pick.map((p) => p.piece);
    }
    type Item = vscode.QuickPickItem & { uri?: vscode.Uri };
    const known = await this.files('**/*.dbdash', [...this.open].map((p) => p.document.uri));
    let uri: vscode.Uri | undefined;
    if (known.length > 0) {
      const items: Item[] = [
        ...known.map((u) => ({ label: `$(dashboard) ${basename(u.fsPath)}`, description: vscode.workspace.asRelativePath(vscode.Uri.joinPath(u, '..')), uri: u })),
        { label: '', kind: vscode.QuickPickItemKind.Separator },
        { label: `$(add) ${t('New dashboard…')}` },
      ];
      const pick = await vscode.window.showQuickPick(items, { title: t('Which dashboard?') });
      if (!pick) return;
      uri = pick.uri;
    }
    const isNew = !uri;
    uri ??= await this.askFile(nb.uri);
    if (!uri) return;
    const id = await this.idOf(nb.uri, target.index);
    try {
      await this.put(uri, nb.uri, chosen.map((p) => ({ ...p, cell: id })));
    } catch (e) {
      void vscode.window.showErrorMessage(errorText(e));
      return;
    }
    const show = () => vscode.commands.executeCommand('vscode.openWith', uri, Dashboards.viewType, vscode.ViewColumn.Beside);
    if (isNew) {
      await show();
      return;
    }
    const open = t('Open Dashboard');
    if ((await vscode.window.showInformationMessage(tn('{0} card added to {1}.', '{0} cards added to {1}.', chosen.length, basename(uri.fsPath)), open)) === open) await show();
  }

  /** Acrescenta os cartões ao arquivo do painel: se ele não tinha mudanças por salvar, já sai salvo. */
  async put(dashboard: vscode.Uri, notebook: vscode.Uri, pieces: readonly (Piece & { cell: string })[]): Promise<void> {
    const document = await vscode.workspace.openTextDocument(dashboard);
    const wasDirty = document.isDirty;
    await writeDashboard(document, withCards(parseDashboard(document.getText()), pathFrom(dashboard, notebook), pieces));
    if (!wasDirty) await document.save();
  }

  /** O id de uma célula, no notebook aberto ou no arquivo (ganha um se não tinha, e o notebook é salvo se não havia mudanças por salvar). */
  async idOf(notebook: vscode.Uri, index: number): Promise<string> {
    const open = this.deps.notebooks.openDocument(notebook);
    if (open) {
      const wasDirty = open.isDirty;
      const id = await this.deps.notebooks.cellId(open.cellAt(index));
      if (!wasDirty && open.isDirty) await open.save();
      return id;
    }
    const file = await this.readNotebook(notebook);
    const cell = file.cells[index];
    if (!cell) throw new Error(t('This cell is no longer in the notebook {0}.', basename(notebook.fsPath)));
    if (cell.id) return cell.id;
    cell.id = newId(file.cells.flatMap((c) => (c.id ? [c.id] : [])));
    await vscode.workspace.fs.writeFile(notebook, new TextEncoder().encode(serializeNotebook(file)));
    return cell.id;
  }

  async readNotebook(uri: vscode.Uri): Promise<NotebookFile> {
    const open = this.deps.notebooks.openDocument(uri);
    return open ? this.deps.notebooks.fileOf(open) : parseNotebook(new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)));
  }

  /** Os notebooks conhecidos: os de `first`, os abertos e os das pastas abertas. */
  private notebooks(first: readonly vscode.Uri[] = []): Promise<vscode.Uri[]> {
    const open = vscode.workspace.notebookDocuments.filter((n) => n.notebookType === NOTEBOOK_TYPE && !n.isUntitled && !n.isClosed).map((n) => n.uri);
    return this.files('**/*.dbnb', [...first, ...open]);
  }

  /** Pergunta qual notebook: um de `known`, ou outro arquivo. */
  private async askNotebook(title: string, dashboard: vscode.Uri, known: readonly vscode.Uri[], where: (u: vscode.Uri) => string): Promise<vscode.Uri | undefined> {
    if (known.length > 0) {
      type Item = vscode.QuickPickItem & { uri?: vscode.Uri };
      const items: Item[] = [
        ...known.map((u) => ({ label: `$(notebook) ${basename(u.fsPath)}`, description: where(u), uri: u })),
        { label: '', kind: vscode.QuickPickItemKind.Separator },
        { label: `$(folder-opened) ${t('Another file…')}` },
      ];
      const pick = await vscode.window.showQuickPick(items, { title, matchOnDescription: true });
      if (!pick || pick.uri) return pick?.uri;
    }
    return (await vscode.window.showOpenDialog({ title, filters: { [t('DBaser notebook')]: ['dbnb'] }, defaultUri: vscode.Uri.joinPath(dashboard, '..') }))?.[0];
  }

  /** Qual arquivo passa a ser o notebook `old` de um painel: os de mesmo nome primeiro (ele mudou de pasta). */
  async replacement(dashboard: vscode.Uri, old: vscode.Uri): Promise<vscode.Uri | undefined> {
    const name = basename(old.path);
    const same = (u: vscode.Uri) => Number(basename(u.path).toLowerCase() === name.toLowerCase());
    const known = (await this.notebooks()).filter((u) => u.toString() !== old.toString()).sort((a, b) => same(b) - same(a));
    return this.askNotebook(t('Which file takes the place of {0}?', name), dashboard, known, (u) => pathFrom(dashboard, u));
  }

  /** O botão "Adicionar" do painel: um notebook, e o que dele vai para o painel. */
  async pick(dashboard: vscode.Uri, file: DashboardFile): Promise<{ notebook: vscode.Uri; pieces: (Piece & { cell: string })[] } | undefined> {
    const known = await this.notebooks([...new Set(file.cards.map((c) => c.notebook))].map((p) => notebookUri(dashboard, p)));
    const notebook = known.length === 1 ? known[0] : await this.askNotebook(t('Add from which notebook?'), dashboard, known, (u) => vscode.workspace.asRelativePath(vscode.Uri.joinPath(u, '..')));
    if (!notebook) return undefined;
    const path = pathFrom(dashboard, notebook);
    const cells = (await this.readNotebook(notebook)).cells;
    const items = cells.flatMap((cell, index) =>
      piecesOf(cell).map((piece) => {
        const there = file.cards.some((c) => c.notebook === path && c.cell === cell.id && c.show === piece.show && c.chart === piece.chart);
        return { label: piece.label, description: there ? `${piece.detail} · ${t('already on the dashboard')}` : piece.detail, piece, index };
      }),
    );
    if (items.length === 0) {
      void vscode.window.showInformationMessage(t('{0} has no cells to add yet.', basename(notebook.fsPath)));
      return undefined;
    }
    const picks = await vscode.window.showQuickPick(items, { title: basename(notebook.fsPath), placeHolder: t('Charts, tables and texts to add'), canPickMany: true, matchOnDescription: true });
    if (!picks || picks.length === 0) return undefined;
    const pieces: (Piece & { cell: string })[] = [];
    for (const p of picks) pieces.push({ ...p.piece, cell: await this.idOf(notebook, p.index) });
    return { notebook, pieces };
  }
}

/** Troca o texto do arquivo do painel pelo de `file` (um passo só do desfazer). */
async function writeDashboard(document: vscode.TextDocument, file: DashboardFile): Promise<void> {
  const text = serializeDashboard(file);
  if (text === document.getText().replaceAll('\r\n', '\n')) return;
  const edit = new vscode.WorkspaceEdit();
  edit.replace(document.uri, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), text);
  if (!(await vscode.workspace.applyEdit(edit))) throw new Error(t('The dashboard file could not be changed.'));
}

/** Um painel aberto numa aba. */
export class DashboardPanel implements vscode.Disposable {
  readonly run: DashboardRun;
  file: DashboardFile = emptyDashboard();
  private problem?: string;
  /** O que está escolhido em cada filtro (pelo nome em minúsculas). */
  private selected = new Map<string, JsonValue[]>();
  /** Os filtros que a pessoa mexeu nesta aba: os outros seguem o valor padrão do arquivo. */
  private readonly touched = new Set<string>();
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly watchers = new Map<string, vscode.Disposable>();
  private readonly surfaces = new Map<string, ResultSurface>();
  /** O resultado que a página já tem de cada célula. */
  private readonly sent = new Map<string, string>();
  private readonly html = new Map<string, string>();
  private ready = false;
  private disposed = false;
  private started = false;
  private edits: Promise<void> = Promise.resolve();
  private timer?: ReturnType<typeof setTimeout>;
  private pushTimer?: ReturnType<typeof setTimeout>;
  private pushes: Promise<void> = Promise.resolve();
  /** Quando terminou a última atualização completa, e quando parou a última (a próxima automática conta daqui). */
  private updatedAt = 0;
  private endedAt = 0;
  private refreshing = false;
  /** O que esperava permissão da última vez que se olhou, por célula: durante uma atualização, o aviso não some e volta. */
  private waitingBefore: ReadonlyMap<string, Ask> = new Map();
  /** Só os testes de integração usam: vê tudo o que seria mandado à página. */
  onSend?: (message: Record<string, unknown>) => void;

  constructor(private readonly owner: Dashboards, readonly document: vscode.TextDocument, readonly panel: vscode.WebviewPanel) {
    const { deps } = owner;
    this.run = new DashboardRun(document.uri, { manager: deps.manager, runner: deps.runner, notebooks: deps.notebooks, lanes: owner.lanes, extensionPath: deps.context.extensionPath, approved: owner.approved });
    this.run.onChange = () => this.push();
    this.run.onIdle = () => this.finished();
  }

  /** Um painel de outra versão do arquivo (a comparação do Git): só o texto dele faz sentido. */
  private get isFile(): boolean {
    return this.document.uri.scheme === 'file' || this.document.uri.scheme === 'vscode-remote';
  }

  async start(): Promise<void> {
    const { webview } = this.panel;
    const root = this.owner.deps.context.extensionUri;
    webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(root, 'media'), vscode.Uri.joinPath(root, 'out')] };
    this.subscriptions.push(
      webview.onDidReceiveMessage((m: Record<string, unknown>) => void this.receive(m)),
      this.panel.onDidChangeViewState(() => this.schedule()),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.document === this.document && e.contentChanges.length > 0) void this.changed();
      }),
      vscode.workspace.onDidChangeNotebookDocument((e) => {
        if (this.run.follow(e.notebook)) this.push();
      }),
      vscode.workspace.onDidSaveNotebookDocument((nb) => {
        if (this.run.uses(nb.uri)) void this.run.reread(nb.uri).then(() => this.push());
      }),
      vscode.workspace.onDidCloseNotebookDocument((nb) => {
        // fechado sem salvar: volta a valer o que está no arquivo
        if (this.run.uses(nb.uri)) void this.run.reread(nb.uri).then(() => this.push());
      }),
    );
    webview.html = dashboardHtml(webview, (f) => webview.asWebviewUri(vscode.Uri.joinPath(root, 'media', f)), webview.asWebviewUri(vscode.Uri.joinPath(root, 'out', 'dashboard.js')));
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.timer);
    clearTimeout(this.pushTimer);
    this.run.dispose();
    this.subscriptions.forEach((s) => s.dispose());
    this.watchers.forEach((w) => w.dispose());
  }

  // ---- o arquivo ----

  private parse(): void {
    if (!this.isFile) {
      this.problem = t('A dashboard only runs from its file, not from another version of it (from Git, for example).');
      this.file = emptyDashboard();
      return;
    }
    try {
      this.file = parseDashboard(this.document.getText());
      this.problem = undefined;
    } catch (e) {
      this.problem = errorText(e); // editado como texto e ainda pela metade: os cartões de antes voltam quando ele estiver certo
    }
  }

  /** Lê o arquivo e executa o que falta (na primeira vez, tudo). */
  private async changed(): Promise<void> {
    const before = this.file;
    this.parse();
    const known = new Set(this.file.filters.map((f) => f.name.toLowerCase()));
    for (const name of [...this.selected.keys()]) if (!known.has(name)) this.selected.delete(name);
    const altered: string[] = [];
    for (const f of this.file.filters) {
      const name = f.name.toLowerCase();
      const old = before.filters.find((x) => x.name.toLowerCase() === name);
      const was = JSON.stringify(this.selected.get(name) ?? []);
      if (!this.touched.has(name)) this.selected.set(name, f.default ?? []);
      else if (f.type !== 'list' || !f.multiple) this.selected.set(name, (this.selected.get(name) ?? []).slice(0, 1));
      const now = this.selected.get(name) ?? [];
      // sem nada escolhido, passar a ser obrigatório (ou deixar de ser) muda o que roda
      if (!old || was !== JSON.stringify(now) || (now.length === 0 && !!old.required !== !!f.required)) altered.push(name);
    }
    for (const f of before.filters) if (!known.has(f.name.toLowerCase())) altered.push(f.name.toLowerCase());
    await this.run.use(this.file, this.selected);
    if (this.disposed) return;
    this.watch();
    if (this.started) {
      if (altered.length > 0) this.run.filtered(altered, this.selected);
      this.run.missing();
      // filtros novos podem passar a valer em células que os exigiam
      if (altered.length > 0) this.run.retry();
    }
    this.push();
    this.schedule();
  }

  /** Muda o arquivo (uma mudança de cada vez, sempre sobre o que está nele). */
  private edit(change: (file: DashboardFile) => DashboardFile): Promise<void> {
    const work = async () => {
      if (this.problem) return;
      await writeDashboard(this.document, change(parseDashboard(this.document.getText())));
    };
    return (this.edits = this.edits.then(work, work).catch((e: unknown) => void vscode.window.showErrorMessage(errorText(e))));
  }

  /** Vigia os notebooks no disco (um `git pull`, outra janela): os abertos avisam pelo editor. */
  private watch(): void {
    const uris = new Map(this.run.uris().map((u) => [u.toString(), u]));
    for (const [key, w] of this.watchers) {
      if (uris.has(key)) continue;
      w.dispose();
      this.watchers.delete(key);
    }
    for (const [key, uri] of uris) {
      if (this.watchers.has(key)) continue;
      // o nome pode ter caracteres de padrão ([1], {x}): vigia a pasta e compara
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.joinPath(uri, '..'), '*.dbnb'));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const same = (u: vscode.Uri) => (process.platform === 'win32' ? u.fsPath.toLowerCase() === uri.fsPath.toLowerCase() : u.fsPath === uri.fsPath);
      const hit = (u: vscode.Uri) => {
        if (!same(u) || this.owner.deps.notebooks.openDocument(uri)) return;
        clearTimeout(timer);
        timer = setTimeout(() => void this.run.reread(uri).then(() => this.push()), SETTLE_MS);
      };
      watcher.onDidChange(hit);
      watcher.onDidCreate(hit);
      watcher.onDidDelete(hit);
      this.watchers.set(key, { dispose: () => { clearTimeout(timer); watcher.dispose(); } });
    }
  }

  // ---- atualização ----

  async refresh(): Promise<void> {
    this.refreshing = true;
    clearTimeout(this.timer);
    await this.run.refresh();
    this.push();
    if (!this.run.busy) this.finished();
  }

  private finished(): void {
    if (this.refreshing) {
      this.refreshing = false;
      this.updatedAt = this.endedAt = Date.now();
    }
    this.schedule();
    this.push();
  }

  /** A próxima atualização automática: só com o painel à vista, e contada do fim da anterior. */
  private schedule(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const every = this.file.refresh;
    if (this.disposed || !this.started || !every || !this.panel.visible || this.run.busy || this.file.cards.length === 0) return;
    this.timer = setTimeout(() => void this.refresh(), Math.max(0, this.endedAt + every * 1000 - Date.now()));
  }

  /** Alguma configuração do VS Code mudou. */
  configured(e: vscode.ConfigurationChangeEvent): void {
    if (e.affectsConfiguration('dbaser.maxRows') || e.affectsConfiguration('dbaser.allRowsLimit')) {
      if (this.started && this.updatedAt > 0) void this.refresh();
    }
    if (e.affectsConfiguration(`dbaser.${ALWAYS}`) && this.started) this.run.retry();
    if ([...GRID_PREF_KEYS, ...MAP_PREF_KEYS].some((k) => e.affectsConfiguration(k))) this.send({ type: 'prefs', ...gridPrefs(), map: mapPrefs() });
  }

  // ---- a página ----

  private send(message: Record<string, unknown>): void {
    this.onSend?.(message);
    if (!this.disposed && this.ready) void this.panel.webview.postMessage(message);
  }

  /** Manda o que mudou, juntando as mudanças que chegam seguidas. */
  private push(): void {
    if (this.pushTimer || this.disposed) return;
    this.pushTimer = setTimeout(() => {
      this.pushTimer = undefined;
      this.pushes = this.pushes.then(() => this.pushNow()).catch(() => undefined);
    }, 30);
  }

  /** Os cartões como a página os desenha: a célula de cada um, com o gráfico, o texto ou o problema dela. */
  private async cards() {
    const cards = [];
    for (const c of this.file.cards) {
      const info = this.run.info(c.notebook, c.cell);
      const chart = c.show === 'chart' ? info.charts?.find((x) => x.id === c.chart) : undefined;
      const problem = info.problem ?? (c.show === 'chart' && info.charts && !chart ? t('This chart is no longer in the notebook {0}.', info.notebook) : undefined);
      cards.push({
        ...c, source: cellId(c.notebook, c.cell), file: info.notebook, ...(info.name ? { name: info.name } : {}), filters: info.filters,
        ...(problem ? { problem } : {}), ...(info.absent ? { absent: true } : {}), ...(chart ? { config: chart } : {}), ...(c.show !== 'text' ? { charts: info.charts ?? [] } : {}), ...(info.text !== undefined ? { text: info.text, html: await this.markdown(info.text) } : {}),
      });
    }
    return cards;
  }

  private filters() {
    return this.file.filters.map((f) => ({ ...f, selected: this.selected.get(f.name.toLowerCase()) ?? [], uses: f.from ? this.run.info(f.from.notebook, f.from.cell).filters : [], options: f.type === 'list' ? this.run.options(f.name) : undefined }));
  }

  private async pushNow(): Promise<void> {
    if (this.disposed || !this.ready) return;
    const cards = await this.cards();
    if (this.disposed) return;
    const filters = this.filters();
    const ids = new Set(this.file.cards.filter((c) => c.show !== 'text').map((c) => cellId(c.notebook, c.cell)));
    const cells: Record<string, unknown> = {};
    for (const c of this.file.cards) {
      if (c.show === 'text') continue;
      const id = cellId(c.notebook, c.cell);
      const { state, message, at, ms, shown, outdated } = this.run.cell(c.notebook, c.cell);
      cells[id] = { state, message, at, ms, outdated, has: !!shown, truncated: shown?.result.truncated === true, rows: shown?.result.rowCount };
      if (!shown) this.sent.delete(id);
      else if (this.sent.get(id) !== shown.digest) {
        this.sent.set(id, shown.digest);
        this.send({ type: 'data', source: id, result: shown.result, limit: shown.limit });
      }
    }
    for (const id of [...this.sent.keys()]) if (!ids.has(id)) this.sent.delete(id);
    this.send({
      type: 'dashboard', problem: this.problem, asText: !this.isFile, name: basename(this.document.uri.path, '.dbdash'), refresh: this.file.refresh ?? 0, cards, filters, cells,
      cited: this.run.cited(), busy: this.run.busy, updatedAt: this.updatedAt, waiting: this.waiting().size,
    });
  }

  /** O texto de uma célula markdown em HTML (a página ainda confere cada elemento). */
  private async markdown(text: string): Promise<string | undefined> {
    const known = this.html.get(text);
    if (known !== undefined) return known;
    try {
      const html = await vscode.commands.executeCommand<string>('markdown.api.render', text);
      if (typeof html !== 'string') return undefined;
      if (this.html.size > 200) this.html.clear();
      this.html.set(text, html);
      return html;
    } catch {
      return undefined; // sem a extensão de markdown do VS Code: a página mostra o texto como está
    }
  }

  /** Trata uma mensagem da página (os testes de integração chamam direto). */
  async receive(m: Record<string, unknown>): Promise<void> {
    try {
      switch (m.type) {
        case 'ready':
          return await this.opened(m.selected);
        case 'refresh':
          return await this.refresh();
        case 'stop':
          this.refreshing = false;
          this.endedAt = Date.now();
          return this.run.stop();
        case 'filter':
          return this.choose(m.name, m.values);
        case 'layout':
          return await this.layout(m.cards);
        case 'remove':
          return await this.edit((f) => ({ ...f, cards: f.cards.filter((c) => c.id !== m.id) }));
        case 'title':
          return await this.rename(m.id);
        case 'show':
          return await this.swap(m.id, m.chart);
        case 'interval':
          return await this.interval(m.seconds);
        case 'add':
          return await this.add();
        case 'notebook':
          return await this.relink(m.path);
        case 'allow':
          return await this.allow(m.id);
        case 'allowAll':
          return await this.allow();
        case 'open':
          return await this.openCell(m.id);
        case 'asText':
          await vscode.commands.executeCommand('vscode.openWith', this.document.uri, 'default');
          return;
        case 'limit': {
          const rows = await askLimit('maxRows', m.value ?? 'ask');
          if (rows !== undefined) await saveSetting('maxRows', rows); // a mudança da configuração repete as consultas
          return;
        }
        case 'export':
          return await this.export();
        case 'exported':
          return this.looked?.(m);
        case 'filter:cells':
          return this.send({ type: 'filter:cells', cells: this.run.choices() });
        case 'filter:options':
          return await this.offer(m);
        case 'filter:probe':
          return await this.probe(m);
        case 'filter:save':
          return await this.saveFilter(m);
        case 'filter:remove':
          return await this.edit((f) => ({ ...f, filters: f.filters.filter((x) => x.name !== m.name) }));
        case 'filter:default':
          return await this.edit((f) => ({ ...f, filters: f.filters.map((x) => ({ ...x, default: this.selected.get(x.name.toLowerCase()) ?? [] })).map(({ default: d, ...x }) => (d.length > 0 ? { ...x, default: d } : x)) }));
        case 'filter:order':
          return await this.edit((f) => ({ ...f, filters: moved(f.filters, String(m.name), m.by === -1 ? -1 : 1) }));
        case 'copyText':
          if (typeof m.text === 'string') await vscode.env.clipboard.writeText(m.text);
          return;
        case 'card':
          return await this.fromCard(m);
      }
    } catch (e) {
      void vscode.window.showErrorMessage(errorText(e));
    }
  }

  /** A página abriu (ou voltou: o VS Code a descarta quando a aba fica escondida). Os resultados que já se tem vão de novo. */
  private async opened(selected: unknown): Promise<void> {
    this.ready = true;
    this.sent.clear();
    this.send({ type: 'prefs', ...gridPrefs(), map: mapPrefs() });
    if (this.started) return this.push();
    for (const [name, values] of Object.entries(selected && typeof selected === 'object' ? selected : {})) {
      this.touched.add(name.toLowerCase());
      this.selected.set(name.toLowerCase(), parseChoices(values));
    }
    await this.changed();
    this.started = true;
    if (vscode.workspace.getConfiguration('dbaser').get<boolean>('dashboard.refreshOnOpen', true)) await this.refresh();
    this.schedule();
  }

  private choose(name: unknown, values: unknown): void {
    const filter = this.file.filters.find((f) => f.name === name);
    if (!filter) return;
    const key = filter.name.toLowerCase();
    const next = parseChoices(values).slice(0, filter.type === 'list' && filter.multiple ? undefined : 1);
    this.touched.add(key);
    if (JSON.stringify(next) === JSON.stringify(this.selected.get(key) ?? [])) return;
    this.selected.set(key, next);
    this.run.filtered([key], this.selected);
    this.push();
  }

  private async layout(raw: unknown): Promise<void> {
    if (!Array.isArray(raw)) return;
    const at = new Map(raw.filter((c): c is DashboardCard => !!c && typeof c === 'object').map((c) => [c.id, c]));
    await this.edit((f) => {
      const cards = f.cards.map((c) => ({ ...c, ...(at.has(c.id) ? { x: at.get(c.id)!.x, y: at.get(c.id)!.y, w: at.get(c.id)!.w, h: at.get(c.id)!.h } : {}) }));
      return parseDashboard(serializeDashboard({ ...f, cards })); // os números da página passam pelos mesmos limites do arquivo
    });
  }

  private async rename(id: unknown): Promise<void> {
    const card = this.file.cards.find((c) => c.id === id);
    if (!card) return;
    const title = await vscode.window.showInputBox({ title: t('Title of the card'), prompt: t('Empty: the title comes from the notebook.'), value: card.title ?? '' });
    if (title === undefined) return;
    await this.edit((f) => ({ ...f, cards: f.cards.map(({ title: old, ...c }) => (c.id === id ? (title.trim() ? { ...c, title: title.trim() } : c) : { ...c, ...(old ? { title: old } : {}) })) }));
  }

  /** O cartão passa a mostrar a tabela, ou um gráfico da mesma célula. */
  private async swap(id: unknown, chart: unknown): Promise<void> {
    await this.edit((f) => ({ ...f, cards: f.cards.map(({ chart: old, ...c }) => (c.id === id ? { ...c, show: typeof chart === 'string' ? 'chart' as const : 'table' as const, ...(typeof chart === 'string' ? { chart } : {}) } : { ...c, ...(old ? { chart: old } : {}) })) }));
  }

  private async interval(seconds: unknown): Promise<void> {
    let every: number | undefined = typeof seconds === 'number' ? seconds : undefined;
    if (seconds === 'ask') {
      const typed = await vscode.window.showInputBox({
        title: t('Refresh every…'), prompt: t('Examples: 90, 45s, 2m, 1h. The minimum is {0} seconds.', MIN_REFRESH), value: this.file.refresh ? `${this.file.refresh}s` : '',
        validateInput: (v) => (parseInterval(v) === undefined ? t('Type an interval such as 90, 45s, 2m or 1h (minimum {0} seconds).', MIN_REFRESH) : undefined),
      });
      if (typed === undefined) return this.push(); // a lista da página volta para o que está valendo
      every = parseInterval(typed);
    }
    await this.edit(({ refresh: _old, ...f }) => (every ? { ...f, refresh: Math.max(MIN_REFRESH, every) } : f));
    this.push();
  }

  private async add(): Promise<void> {
    if (!this.isFile || this.problem) return;
    const picked = await this.owner.pick(this.document.uri, this.file);
    if (picked) await this.edit((f) => withCards(f, pathFrom(this.document.uri, picked.notebook), picked.pieces));
  }

  /** Um notebook do painel mudou de lugar ou de nome, ou é outro agora: os cartões e os filtros dele passam a apontar para o arquivo escolhido. */
  private async relink(path: unknown): Promise<void> {
    if (!this.isFile || this.problem) return;
    const here = this.document.uri;
    const key = (p: string) => notebookUri(here, p).toString();
    const used = new Map<string, { path: string; cards: number; filters: number }>();
    const count = (p: string, what: 'cards' | 'filters') => {
      const one = used.get(key(p)) ?? { path: p, cards: 0, filters: 0 };
      one[what]++;
      used.set(key(p), one);
    };
    for (const c of this.file.cards) count(c.notebook, 'cards');
    for (const f of this.file.filters) if (f.from) count(f.from.notebook, 'filters');
    let old = typeof path === 'string' ? used.get(key(path)) : used.size === 1 ? [...used.values()][0] : undefined;
    if (!old && used.size > 0) {
      const items = [...used.values()].map((u) => {
        const absent = this.run.info(u.path, '').absent;
        const parts = [...(u.cards > 0 ? [tn('{0} card', '{0} cards', u.cards)] : []), ...(u.filters > 0 ? [tn('{0} filter', '{0} filters', u.filters)] : []), ...(absent ? [t('file not found')] : [])];
        return { label: `$(${absent ? 'warning' : 'notebook'}) ${basename(u.path)}`, description: u.path, detail: parts.join(' · '), used: u };
      });
      old = (await vscode.window.showQuickPick(items, { title: t('Change the path of which notebook?'), matchOnDescription: true }))?.used;
    }
    if (!old) return;
    const from = key(old.path);
    const target = await this.owner.replacement(here, notebookUri(here, old.path));
    if (!target || target.toString() === from) return;
    // as células são achadas pelo id: o mesmo arquivo em outra pasta (ou uma cópia) tem todas; um notebook diferente, nenhuma
    const cells = new Map((await this.owner.readNotebook(target)).cells.flatMap((c) => (c.id ? [[c.id, c] as const] : [])));
    const lost = [
      ...(await this.cards()).filter((c) => key(c.notebook) === from && (!cells.has(c.cell) || (c.show === 'chart' && !cells.get(c.cell)!.charts?.some((x) => x.id === c.chart)))).map(titleOf),
      ...this.file.filters.filter((f) => f.from && key(f.from.notebook) === from && !cells.has(f.from.cell)).map((f) => t('Filter {0}', f.label ?? f.name)),
    ];
    const to = pathFrom(here, target);
    if (lost.length > 0) {
      const change = t('Change Anyway');
      const detail = [
        [...lost.slice(0, ASKS_SHOWN).map((name) => `• ${name}`), ...(lost.length > ASKS_SHOWN ? [tn('and {0} more', 'and {0} more', lost.length - ASKS_SHOWN)] : [])].join('\n'),
        t('A dashboard finds each cell by an id that is kept when the notebook is moved, renamed or copied. A notebook written separately does not have them.'),
      ].join('\n\n');
      if ((await vscode.window.showWarningMessage(t('{0} does not have the cells of these items, which would stop working:', to), { modal: true, detail }, change)) !== change) return;
    }
    await this.edit((f) => withNotebook(f, (p) => key(p) === from, to));
    vscode.window.setStatusBarMessage(t('The dashboard now uses {0}.', to), 6000);
  }

  /** Tudo o que espera a pessoa permitir, uma vez cada célula (a mesma pode estar em vários cartões). */
  private waiting(): ReadonlyMap<string, Ask> {
    const now = new Map<string, Ask>();
    for (const ref of [...this.file.cards.filter((c) => c.show !== 'text'), ...this.file.filters.flatMap((f) => (f.from ? [f.from] : []))]) {
      for (const ask of this.run.toApprove(ref.notebook, ref.cell)) now.set(cellId(ref.notebook, ask.cell.key), ask);
    }
    if (this.run.busy) for (const [id, ask] of this.waitingBefore) if (!now.has(id) && !this.owner.approved(approvalOf(ask.cell))) now.set(id, ask);
    return (this.waitingBefore = now);
  }

  /** Só os testes de integração usam: responde no lugar da pergunta (o texto de um dos botões). */
  onAsk?: (detail: string, buttons: string[]) => string | undefined;

  /** Pergunta se a célula de um cartão ou filtro (e as de que ela depende) pode rodar em painéis; sem `id`, todas as que esperam. */
  private async allow(id?: unknown): Promise<void> {
    const all = [...this.waiting().values()];
    const ref = this.file.cards.find((c) => c.id === id) ?? this.file.filters.find((f) => f.name === id)?.from;
    const list = id === undefined ? all : ref ? this.run.toApprove(ref.notebook, ref.cell) : [];
    if (list.length === 0) return this.run.retry();
    const every = list.length >= all.length;
    const room = Math.floor(CODE_SHOWN / list.length);
    const code = (s: string) => (list.length > CODES_SHOWN ? '' : `\n${s.length > room ? `${s.slice(0, room)}…` : s}`);
    const asks = list.slice(0, ASKS_SHOWN).map(({ cell, why }) => `${cell.name ?? `#${cell.index + 1}`} — ${why}${code(cell.source.trim())}`);
    if (list.length > asks.length) asks.push(tn('and {0} more', 'and {0} more', list.length - asks.length));
    const detail = [
      t('A dashboard runs its cells by itself, also when it refreshes. DBaser asks once for each cell that does more than reading a database, and again if its code changes.'),
      asks.join(list.length > CODES_SHOWN ? '\n' : '\n\n'),
      ...(every ? [t('"Always Allow" stops asking on this computer, for every dashboard, including the ones that come from other people: open only those you trust. You can turn it off in the settings (dbaser.dashboard.allowWithoutAsking). Commands that write still never run.')] : []),
    ].join('\n\n');
    const allow = every && list.length > 1 ? t('Allow All') : t('Allow');
    const more = every ? t('Always Allow') : t('Allow All ({0})…', all.length);
    const open = t('Open Notebook');
    const buttons = [allow, more, ...(id === undefined ? [] : [open])];
    const answer = this.onAsk ? this.onAsk(detail, buttons) : await vscode.window.showWarningMessage(tn('Allow this cell to run in dashboards?', 'Allow these {0} cells to run in dashboards?', list.length), { modal: true, detail }, ...buttons);
    if (answer === allow) await this.owner.approve(list.map(({ cell }) => approvalOf(cell)));
    else if (answer === more) await (every ? vscode.workspace.getConfiguration('dbaser').update(ALWAYS, true, vscode.ConfigurationTarget.Global) : this.allow());
    else if (answer === open) await this.openCell(id);
  }

  // ---- exportar ----

  /** Chega quando a página responde com as cores dela. */
  private looked?: (m: Record<string, unknown>) => void;

  /** As cores do tema, que só a página sabe, e se algum mapa precisa dos municípios. */
  private look(names: readonly string[]): Promise<{ theme: Record<string, unknown>; dark: boolean; cities: boolean }> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(t('The dashboard did not answer: open its tab and try again.'))), LOOK_MS);
      this.looked = (m) => {
        clearTimeout(timer);
        this.looked = undefined;
        resolve({ theme: m.theme && typeof m.theme === 'object' ? (m.theme as Record<string, unknown>) : {}, dark: m.dark !== false, cities: m.cities !== false });
      };
      this.send({ type: 'export', names });
    });
  }

  /** Espera as consultas que estão rodando: o que se vê enquanto isso é o resultado de antes, que pode ser o de outra escolha nos filtros. */
  private async settle(): Promise<boolean> {
    if (!this.run.busy) return true;
    return await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('Waiting for the queries to finish…'), cancellable: true }, async (_progress, token) => {
      while (this.run.busy && !this.disposed && !token.isCancellationRequested) await new Promise((r) => setTimeout(r, 100));
      return !this.disposed && !token.isCancellationRequested;
    });
  }

  private exporting = false;

  private async export(): Promise<void> {
    if (this.exporting || !this.isFile || this.problem) return;
    this.exporting = true;
    const done = await this.writeHtml().finally(() => { this.exporting = false; });
    if (!done) return;
    const open = t('Open in the Browser');
    const show = t('Show in folder');
    const size = num(done.bytes / 1024 / 1024, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    const answer = await vscode.window.showInformationMessage(t('Dashboard exported to {0} ({1} MB). Whoever has the file sees the data in it.', basename(done.target.fsPath), size), ...(vscode.env.remoteName ? [] : [open]), show);
    if (answer === open) await vscode.env.openExternal(done.target);
    else if (answer === show) await vscode.commands.executeCommand('revealFileInOS', done.target);
  }

  /** Grava o painel como está na tela num arquivo HTML que abre em qualquer navegador (`undefined`: a pessoa desistiu, ou não há o que gravar). */
  private async writeHtml(): Promise<{ target: vscode.Uri; bytes: number } | undefined> {
    let cards: LiveCard[];
    do {
      if (!(await this.settle())) return undefined;
      cards = await this.cards();
    } while (this.run.busy); // recomeçou (atualização automática, um filtro) enquanto se liam os cartões
    const live = this.live(cards); // daqui em diante, nada do que for executado muda o que sai
    const empty = emptyCards(live);
    if (empty.length === live.cards.length) {
      void vscode.window.showInformationMessage(t('There is nothing to export yet: no card has a result.'));
      return undefined;
    }
    if (empty.length > 0) {
      const go = t('Export Without Them');
      const names = empty.map((c) => `• ${titleOf(c)}`);
      const detail = [names.slice(0, ASKS_SHOWN).join('\n'), ...(names.length > ASKS_SHOWN ? [tn('and {0} more', 'and {0} more', names.length - ASKS_SHOWN)] : [])].join('\n');
      if ((await vscode.window.showWarningMessage(tn('{0} card has no result to export.', '{0} cards have no result to export.', empty.length), { modal: true, detail }, go)) !== go) return undefined;
    }
    const root = this.owner.deps.context.extensionPath;
    const [css, script] = await Promise.all([readFile(join(root, 'media', 'dashboard.css'), 'utf8'), readFile(join(root, 'out', 'dashboard.js'), 'utf8')]);
    const { theme, dark, cities } = await this.look(themeNames(css, script));
    const target = await vscode.window.showSaveDialog({
      title: t('Export dashboard'), saveLabel: t('Export'), filters: { HTML: ['html'] }, defaultUri: vscode.Uri.joinPath(this.document.uri, '..', `${live.name}.html`),
    });
    if (!target) return undefined;
    const state = exportState(live);
    const needed = librariesFor(state, cities);
    const [notices, ...libraries] = await Promise.all([readFile(join(root, 'out', 'vendor', 'notices.json'), 'utf8'), ...needed.map((name) => readFile(join(root, 'out', 'vendor', `${name}.js`), 'utf8'))]);
    const licenses = JSON.parse(notices!) as Record<string, string[]>;
    const html = Buffer.from(exportHtml({ state, theme: themeCss(theme, dark), dark, css, script, libraries, notices: [...new Set(needed.flatMap((name) => licenses[name] ?? []))] }), 'utf8');
    await writeFile(target.fsPath, html);
    return { target, bytes: html.length };
  }

  private live(cards: LiveCard[]): LiveDashboard {
    const cells: Record<string, LiveCell> = {};
    const results = new Map<string, QueryResult>();
    for (const c of this.file.cards) {
      if (c.show === 'text') continue;
      const id = cellId(c.notebook, c.cell);
      const { state, at, shown } = this.run.cell(c.notebook, c.cell);
      cells[id] = { state, at, truncated: shown?.result.truncated === true };
      if (shown) results.set(id, shown.result);
    }
    return { name: basename(this.document.uri.path, '.dbdash'), cards, filters: this.filters(), cells, results };
  }

  /** Abre o notebook na célula do cartão. */
  private async openCell(id: unknown): Promise<void> {
    const ref = this.file.cards.find((c) => c.id === id) ?? this.file.filters.find((f) => f.name === id)?.from;
    if (!ref) return;
    const nb = await vscode.workspace.openNotebookDocument(notebookUri(this.document.uri, ref.notebook));
    const editor = await vscode.window.showNotebookDocument(nb);
    const index = nb.getCells().findIndex((c) => (c.metadata as { id?: string }).id === ref.cell);
    if (index < 0) return;
    editor.selection = new vscode.NotebookRange(index, index + 1);
    editor.revealRange(editor.selection, vscode.NotebookEditorRevealType.InCenterIfOutsideViewport);
  }

  // ---- filtros ----

  /** A pessoa escolheu no formulário a célula de um filtro: diz as colunas do resultado dela. */
  private async probe(m: Record<string, unknown>): Promise<void> {
    if (typeof m.notebook !== 'string' || typeof m.index !== 'number') return;
    const cell = this.run.choices().find((c) => c.notebook === m.notebook && c.index === m.index);
    const got = await this.run.probe(m.notebook, m.index);
    this.send({ type: 'filter:columns', notebook: m.notebook, index: m.index, ...(cell?.cell ? { cell: cell.cell } : {}), ...('problem' in got ? got : { columns: got.columns.map(({ name, type }) => ({ name, type })) }) });
  }

  /** As opções que o filtro teria com a célula e as colunas que estão no formulário, para escolher o valor padrão. */
  private async offer(m: Record<string, unknown>): Promise<void> {
    if (typeof m.notebook !== 'string' || typeof m.index !== 'number' || typeof m.value !== 'string') return;
    const rows = await this.run.probe(m.notebook, m.index);
    const got = 'problem' in rows ? rows : optionsOf({ value: m.value, ...(typeof m.text === 'string' && m.text ? { text: m.text } : {}) }, rows);
    this.send({ type: 'filter:options', notebook: m.notebook, index: m.index, value: m.value, text: m.text, ...('problem' in got ? { items: [], problem: got.problem } : { items: got.items }) });
  }

  private async saveFilter(m: Record<string, unknown>): Promise<void> {
    const raw = m.filter && typeof m.filter === 'object' ? { ...(m.filter as Record<string, unknown>) } : {};
    // a célula escolhida pode ainda não ter id: ganha um agora
    const from = raw.from as { notebook?: unknown; index?: unknown; cell?: unknown } | undefined;
    if (from && typeof from.notebook === 'string' && typeof from.index === 'number' && typeof from.cell !== 'string') {
      raw.from = { notebook: from.notebook, cell: await this.owner.idOf(notebookUri(this.document.uri, from.notebook), from.index) };
      await this.run.reread(notebookUri(this.document.uri, from.notebook));
    }
    const filter = parseFilter(raw);
    const old = typeof m.original === 'string' ? m.original : undefined;
    const others = this.file.filters.filter((f) => f.name !== old);
    const refuse = (message: string) => this.send({ type: 'filter:problem', message });
    if ('problem' in filter) return refuse(filter.problem);
    if (others.some((f) => f.name.toLowerCase() === filter.name.toLowerCase())) return refuse(t('There is already a filter named {0}.', filter.name));
    if (waitsForItself(filter, others, (ref) => this.run.info(ref.notebook, ref.cell).filters)) {
      return refuse(t('The query with the options of {0} also uses {0}: as a required filter, it would wait for itself. Choose another cell for the options, or turn off "Required".', filter.name));
    }
    // o valor padrão mudou: já vale, para a pessoa ver o painel como ele vai abrir
    const was = this.file.filters.find((f) => f.name === old)?.default ?? [];
    const reset = JSON.stringify(was) !== JSON.stringify(filter.default ?? []);
    if (reset) this.touched.delete(filter.name.toLowerCase());
    await this.edit((f) => ({ ...f, filters: f.filters.some((x) => x.name === old) ? f.filters.map((x) => (x.name === old ? filter : x)) : [...f.filters, filter] }));
    this.send({ type: 'filter:saved', ...(reset ? { reset: filter.name } : {}) });
  }

  // ---- o que a grade e os gráficos de um cartão pedem ----

  private surface(card: DashboardCard): ResultSurface {
    const { shown } = this.run.cell(card.notebook, card.cell);
    const info = this.run.info(card.notebook, card.cell);
    const surface = this.surfaces.get(card.id) ?? {};
    this.surfaces.set(card.id, surface);
    const title = card.title ?? info.charts?.find((c) => c.id === card.chart)?.title ?? info.name ?? basename(card.notebook, '.dbnb');
    surface.last = shown ? { type: 'result', title, result: shown.result, limit: shown.limit } : undefined;
    surface.source = shown?.source.sql ? shown.source : undefined;
    return surface;
  }

  private async fromCard(m: Record<string, unknown>): Promise<void> {
    const card = this.file.cards.find((c) => c.id === m.id);
    const inner = m.message as Record<string, unknown> | undefined;
    if (!card || !inner) return;
    const reply = (message: Record<string, unknown>) => this.send({ type: 'card', id: card.id, message });
    switch (inner.type) {
      case 'copy':
        if (typeof inner.text === 'string') await vscode.env.clipboard.writeText(inner.text);
        return reply({ type: 'copied' });
      case 'rows': {
        const request = parseRowsRequest(inner);
        if (request && (await this.owner.deps.exporter.panelRows(request, this.surface(card)))) reply({ type: 'copied' });
        return;
      }
      case 'export':
        return this.owner.deps.exporter.exportPanel(inner.view, typeof inner.format === 'string' ? (inner.format as FileFormat) : undefined, this.surface(card));
      case 'pref':
        setGridPref(inner as { key?: unknown; value?: unknown });
        return;
      case 'allRows':
        this.run.loadAll(card.notebook, card.cell);
        return;
      case 'streets':
        if (await this.owner.deps.streets.ask()) reply({ type: 'map', ...mapPrefs() });
        return;
      case 'tile':
        return reply({ type: 'tile', id: inner.id, ...(await this.owner.deps.streets.tile(inner)) });
    }
  }
}

/** Troca um item de lugar com o vizinho. */
function moved<T extends { name: string }>(list: readonly T[], name: string, by: number): T[] {
  const out = [...list];
  const i = out.findIndex((x) => x.name === name);
  const j = i + by;
  if (i < 0 || j < 0 || j >= out.length) return out;
  [out[i], out[j]] = [out[j]!, out[i]!];
  return out;
}
