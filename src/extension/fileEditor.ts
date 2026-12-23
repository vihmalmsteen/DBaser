import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connections';
import { t } from '../core/i18n';
import type { Driver } from '../core/types';
import { FILE_EXTENSIONS, viewName } from '../drivers/duckdb';
import type { QueryRunner } from './runner';
import type { Located, TableTab, TableTabs } from './tableView';

/** Contexto com os arquivos abertos que têm mais de uma planilha: neles aparece o botão de escolher (`resource in ...`). */
const CONTEXT = 'dbaser.filesWithSheets';
/** Quem grava um arquivo costuma avisar várias vezes (criou, cresceu, fechou): relê uma vez só, quando sossega. */
const SETTLE_MS = 400;

interface Deps {
  manager: ConnectionManager;
  runner: QueryRunner;
  tabs: TableTabs;
}

/** Um arquivo aberto: a aba de dados dele, numa conexão de arquivos que só existe enquanto ela está aberta. */
export interface OpenFile {
  readonly uri: vscode.Uri;
  readonly connectionId: string;
  readonly tab: TableTab;
  /** As tabelas do arquivo (uma por planilha, na ordem da pasta de trabalho) e a que está na tela. */
  sheets: string[];
  sheet?: string;
}

/**
 * Arquivos de dados (Parquet, CSV, Excel, JSON) abertos com o DBaser: um editor do VS Code ("Abrir com o DBaser" e "Abrir Com…" no
 * Explorer; dá para torná-lo o padrão de uma extensão) que mostra o arquivo na aba de dados, só leitura. Nenhuma conexão é criada na
 * lista: a daqui é efêmera. Quando o arquivo muda no disco (o pipeline de um notebook gravou de novo), a aba relê.
 */
export class FileEditors implements vscode.CustomReadonlyEditorProvider, vscode.Disposable {
  static readonly viewType = 'dbaser.file';
  private readonly files = new Set<OpenFile>();

  constructor(private readonly deps: Deps) {}

  /** Os arquivos abertos agora (testes). */
  list(): OpenFile[] {
    return [...this.files];
  }

  /** Abre os arquivos escolhidos no Explorer (os de outro tipo, numa seleção misturada, ficam de fora). */
  async open(uris: readonly vscode.Uri[]): Promise<void> {
    const known = uris.filter((u) => FILE_EXTENSIONS.includes(extname(u.path).slice(1).toLowerCase()));
    // vários de uma vez: cada um na sua aba, sem reaproveitar a de prévia
    for (const uri of known) await vscode.commands.executeCommand('vscode.openWith', uri, FileEditors.viewType, { preview: known.length === 1 });
  }

  openCustomDocument(uri: vscode.Uri): vscode.CustomDocument {
    return { uri, dispose: () => undefined };
  }

  resolveCustomEditor({ uri }: vscode.CustomDocument, panel: vscode.WebviewPanel): void {
    const path = uri.fsPath;
    const connectionId = `file:${randomUUID()}`;
    this.deps.manager.addEphemeral({ id: connectionId, name: basename(path), kind: 'files', options: { files: [path] } });
    const locate = (driver: Driver) => this.locate(file, driver);
    const file: OpenFile = { uri, connectionId, sheets: [], tab: this.deps.tabs.attach(panel, connectionId, basename(path, extname(path)), locate) };
    this.files.add(file);

    // o nome do arquivo pode ter caracteres que um padrão glob interpretaria ([1], {x}): vigia a pasta e compara o caminho
    const same = (p: string) => (process.platform === 'win32' ? resolve(p).toLowerCase() === resolve(path).toLowerCase() : resolve(p) === resolve(path));
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.joinPath(uri, '..'), '*'));
    let timer: ReturnType<typeof setTimeout> | undefined;
    let work: Promise<void> = file.tab.firstLoad;
    const changed = (u: vscode.Uri) => {
      if (!same(u.fsPath)) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => (work = work.then(() => this.reread(file)).catch(() => undefined)), SETTLE_MS);
    };
    watcher.onDidChange(changed);
    watcher.onDidCreate(changed);
    watcher.onDidDelete(changed);

    panel.onDidDispose(() => {
      if (timer) clearTimeout(timer);
      watcher.dispose();
      this.files.delete(file);
      this.syncContext();
      void this.deps.manager.removeEphemeral(connectionId);
    });
  }

  /** Escolhe outra planilha do arquivo do Excel. */
  async chooseSheet(uri?: vscode.Uri): Promise<void> {
    const file = this.list().find((f) => (uri ? f.uri.toString() === uri.toString() : f.tab.panel.active));
    if (!file || file.sheets.length < 2) return;
    const prefix = `${viewName(basename(file.uri.fsPath, extname(file.uri.fsPath)))}_`;
    const pick = await vscode.window.showQuickPick(
      file.sheets.map((sheet) => ({
        label: sheet.startsWith(prefix) ? sheet.slice(prefix.length) : sheet,
        ...(sheet === file.sheet ? { description: t('open now') } : {}),
        sheet,
      })),
      { title: basename(file.uri.fsPath), placeHolder: t('Which sheet?') },
    );
    if (!pick || pick.sheet === file.sheet) return;
    file.sheet = pick.sheet;
    await file.tab.reread(true);
  }

  /** O arquivo mudou no disco: reconecta (é ao conectar que ele é lido) e relê, com o filtro e a ordem de agora. */
  private async reread(file: OpenFile): Promise<void> {
    while (this.files.has(file) && this.deps.runner.isBusy(file.connectionId)) await new Promise((r) => setTimeout(r, 50));
    if (!this.files.has(file)) return;
    await this.deps.manager.disconnect(file.connectionId);
    await file.tab.reread();
  }

  /** A tabela a mostrar: a planilha escolhida, ou a primeira. */
  private async locate(file: OpenFile, driver: Driver): Promise<Located> {
    // o VS Code também abre por aqui a versão do Git de um arquivo (a comparação); o caminho dela é o do arquivo de agora
    if (file.uri.scheme !== 'file') throw new Error(t('DBaser only opens files that are on the disk, not other versions of them (from Git, for example).'));
    const name = basename(file.uri.fsPath);
    const views = await driver.execute('SELECT view_name FROM duckdb_views() WHERE NOT internal ORDER BY view_oid', { maxRows: 10_000 });
    file.sheets = views.rows.map((r) => String(r[0]));
    this.syncContext();
    if (file.sheets.length === 0) throw new Error(existsSync(file.uri.fsPath) ? t('{0} is empty.', name) : t('{0} no longer exists.', name));
    const sheet = file.sheet !== undefined && file.sheets.includes(file.sheet) ? file.sheet : file.sheets[0]!;
    file.sheet = sheet;
    const many = file.sheets.length > 1;
    return {
      ref: { kind: 'table', path: [sheet] },
      ...(many ? { notice: t('Sheet {0} of {1}. "Choose Sheet…", at the top of the editor, opens the others.', file.sheets.indexOf(sheet) + 1, file.sheets.length) } : {}),
    };
  }

  private syncContext(): void {
    void vscode.commands.executeCommand('setContext', CONTEXT, this.list().filter((f) => f.sheets.length > 1).map((f) => f.uri.toString()));
  }

  dispose(): void {
    this.files.clear();
  }
}
