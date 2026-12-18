import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connections';
import { num, t, tn } from '../core/i18n';
import { NODE_NAME, parseNotebook, resultToHtml, resultToText, serializeNotebook, type CellConnection, type NotebookFile } from '../core/notebook';
import {
  dependenciesOf,
  firstRows,
  isMaterializable,
  isUsedDownstream,
  materializeSql,
  nextNodeName,
  nodeNameProblem,
  renameChanges,
  resolveCopyTargets,
  type Engine,
  type PipelineCell,
} from '../core/pipeline';
import { buildGraph, type GraphCell, type PipelineGraph, type RunState } from '../core/pipelineGraph';
import { parseTableName, parseWriteCell, renamedTableText, WRITE_KEYS, WRITE_MODES, writeTable, type WriteMode, type WriteOutcome as WriteOutcomeOf, type WriteRequest as WriteRequestOf } from '../core/tableWrite';

type WriteHooks = Parameters<typeof writeTable>[3];
import type { CellHandlers, PythonKernel } from '../core/pythonKernel';
import { splitStatements } from '../core/sql';
import type { Driver, QueryResult } from '../core/types';
import { quoteIdent } from '../core/values';
import { isPipelineEngine } from '../drivers/duckdb';
import type { NotebookOutputs } from './notebookOutputs';
import { PipelineSession, pipelineMaxRows, toPayload, writtenKey, type LocalTable, type WrittenTable } from './pipeline';
import { describeEdit } from './resultEdit';
import type { QueryRunner } from './runner';
import { limitOf } from './rowLimit';

export const NOTEBOOK_TYPE = 'dbaser-notebook';
const CONTROLLER_PREFIX = 'dbaser-nb-';
/** O kernel "Local": as células sem conexão própria rodam no DuckDB do notebook. */
const LOCAL_CONTROLLER = 'dbaser-nb-local';
/** A célula de gravação: `from: nó`, `table: esquema.tabela`, `mode: append` — grava o nó numa tabela da conexão da célula. */
export const WRITE_LANGUAGE = 'dbaser-write';
/** Linguagens que uma célula pode ter (a do kernel vem primeiro: é a das células novas). */
const ALL_LANGUAGES = ['sql', 'python', WRITE_LANGUAGE, 'javascript', 'dbaser-redis'];

interface Meta {
  connection?: CellConnection;
}

interface CellMeta {
  name?: string;
  connection?: CellConnection;
}

/** O kernel escolhido: o id de uma conexão ou `local`. */
type DefaultConnection = string | 'local' | undefined;

/** Onde uma célula roda. */
type Target =
  | { engine: 'python' }
  | { engine: 'local' }
  | { engine: 'remote'; connectionId: string }
  | { engine: 'write'; connectionId: string | 'local' }
  | { engine: 'missing'; name: string };

/** A última execução de uma célula (o grafo mostra). */
interface RunInfo {
  state: RunState;
  seq?: number;
  /** Versão do documento da célula quando rodou (mudou = editada desde então). */
  version?: number;
  rows?: number;
  more?: boolean;
}

/** Uma tabela do DuckDB do notebook, e de quem ela é. */
export interface LocalObject extends LocalTable {
  /** `node`: resultado de uma célula; `saved`: de `dbaser.save`; `orphan`: nenhuma célula tem esse nome (apagada, renomeada, SQL). */
  kind: 'node' | 'saved' | 'orphan';
  cell?: vscode.NotebookCell;
  engine?: Engine;
  stale?: boolean;
}

/** Uma tabela que o notebook grava numa conexão. */
export interface WrittenObject extends WrittenTable {
  connectionName: string;
  /** Tipo da conexão (postgres, mssql...). */
  kind: string;
  /** A célula de gravação que aponta para ela (se houver). */
  cell?: vscode.NotebookCell;
}

export interface PipelineObjects {
  notebook: vscode.NotebookDocument;
  /** O id da conexão efêmera do DuckDB do notebook (sem sessão ainda: `undefined`). */
  localId?: string;
  local: LocalObject[];
  written: WrittenObject[];
}

/** O que uma execução de célula devolve: deu certo e quantas linhas o resultado tinha. */
interface CellOutcome {
  ok: boolean;
  rows?: number;
  more?: boolean;
}

interface NotebookNode extends PipelineCell {
  cell: vscode.NotebookCell;
  target: Target;
}

const cellMeta = (cell: vscode.NotebookCell): CellMeta => (cell.metadata ?? {}) as CellMeta;

class DbnbSerializer implements vscode.NotebookSerializer {
  deserializeNotebook(content: Uint8Array): vscode.NotebookData {
    const file = parseNotebook(new TextDecoder().decode(content));
    const data = new vscode.NotebookData(
      file.cells.map((c) => {
        const cell = new vscode.NotebookCellData(c.type === 'markdown' ? vscode.NotebookCellKind.Markup : vscode.NotebookCellKind.Code, c.source, c.language);
        if (c.type === 'code' && (c.name || c.connection)) cell.metadata = { ...(c.name ? { name: c.name } : {}), ...(c.connection ? { connection: c.connection } : {}) } satisfies CellMeta;
        return cell;
      }),
    );
    data.metadata = { connection: file.connection } satisfies Meta;
    return data;
  }

  serializeNotebook(data: vscode.NotebookData): Uint8Array {
    const meta = (data.metadata ?? {}) as Meta;
    const file: NotebookFile = {
      ...(meta.connection ? { connection: meta.connection } : {}),
      cells: data.cells.map((c) => {
        if (c.kind === vscode.NotebookCellKind.Markup) return { type: 'markdown', language: 'markdown', source: c.value };
        const m = (c.metadata ?? {}) as CellMeta;
        return { type: 'code', language: c.languageId, source: c.value, ...(m.name ? { name: m.name } : {}), ...(m.connection ? { connection: m.connection } : {}) };
      }),
    };
    return new TextEncoder().encode(serializeNotebook(file));
  }
}

/**
 * Notebooks `.dbnb` como pipeline de dados: cada célula de código é um nó com nome, que roda numa conexão do DBaser, no DuckDB do
 * próprio notebook (`Local`) ou em Python. O resultado de um nó vira tabela no DuckDB do notebook: células `Local` juntam fontes
 * diferentes com SQL (e exportam com `COPY nó TO 'arquivo'`), células Python recebem os nós citados como DataFrame.
 * Cada conexão (e o `Local`) é um "kernel" na lista do VS Code: é a conexão padrão das células; cada célula pode ter a sua.
 */
export class NotebookSupport implements vscode.Disposable {
  private readonly controllers = new Map<string, vscode.NotebookController>();
  private readonly disposables: vscode.Disposable[] = [];
  /** Conexão (kernel) escolhida em cada notebook aberto; os testes de integração leem. */
  private readonly selected = new Map<string, string>();
  private readonly sessions = new Map<string, PipelineSession>();
  private readonly statusChanged = new vscode.EventEmitter<void>();
  private readonly graphChanged = new vscode.EventEmitter<vscode.NotebookDocument>();
  /** O grafo do pipeline de um notebook mudou (célula executou, foi editada, nó guardado...). */
  readonly onDidChangeGraph = this.graphChanged.event;
  /** Última execução de cada célula (pela uri do documento da célula). */
  private readonly runs = new Map<string, RunInfo>();
  private runSeq = 0;
  /** Notebooks em que a pessoa pediu para parar (a gravação confere entre um lote e outro). */
  private readonly interrupted = new Set<string>();

  constructor(
    private readonly manager: ConnectionManager,
    private readonly runner: QueryRunner,
    private readonly outputs: NotebookOutputs,
    private readonly extensionId: string,
    private readonly onSchemaChange: (connectionId: string) => void,
    private readonly extensionPath: string,
  ) {
    this.disposables.push(
      vscode.workspace.registerNotebookSerializer(NOTEBOOK_TYPE, new DbnbSerializer(), { transientOutputs: true }),
      manager.onDidChange(() => this.sync()),
      vscode.workspace.onDidOpenNotebookDocument((nb) => this.prefer(nb)),
      vscode.workspace.onDidCloseNotebookDocument((nb) => void this.closeSession(nb.uri.toString())),
      // o VS Code só fecha o documento uns minutos depois da aba: o Python e o DuckDB do notebook vão embora junto com a última aba
      vscode.window.tabGroups.onDidChangeTabs((e) => this.closedTabs(e.closed)),
      vscode.workspace.onDidChangeNotebookDocument((e) => {
        void this.dropCopiedNames(e);
        if (e.notebook.notebookType === NOTEBOOK_TYPE) this.graphChanged.fire(e.notebook);
      }),
      vscode.window.onDidChangeActiveNotebookEditor((editor) => void this.autoSelect(editor)),
      vscode.notebooks.registerNotebookCellStatusBarItemProvider(NOTEBOOK_TYPE, {
        onDidChangeCellStatusBarItems: this.statusChanged.event,
        provideCellStatusBarItems: (cell) => this.statusItems(cell),
      }),
      this.statusChanged,
      this.graphChanged,
      vscode.languages.registerCompletionItemProvider({ language: WRITE_LANGUAGE }, { provideCompletionItems: (doc, pos) => this.writeCompletions(doc, pos) }, ':', ' '),
      vscode.commands.registerCommand('dbaser.notebook.addWriteCell', (arg?: vscode.Uri | vscode.NotebookCell) => this.addWriteCell(arg)),
      vscode.commands.registerCommand('dbaser.notebook.renameNode', (arg?: vscode.Uri | vscode.NotebookCell) => this.renameNode(arg)),
      vscode.commands.registerCommand('dbaser.notebook.setCellConnection', (uri?: vscode.Uri) => this.setCellConnection(uri)),
      vscode.commands.registerCommand('dbaser.notebook.restartPython', (arg?: unknown) => this.restartPython(arg)),
    );
    this.sync();
    vscode.workspace.notebookDocuments.forEach((nb) => this.prefer(nb));
    void this.autoSelect(vscode.window.activeNotebookEditor);
  }

  dispose(): void {
    this.controllers.forEach((c) => c.dispose());
    this.controllers.clear();
    this.disposables.forEach((d) => d.dispose());
    this.sessions.forEach((s) => s.disposeSync());
    this.sessions.clear();
  }

  selectedFor(nb: vscode.NotebookDocument): string | undefined {
    return this.selected.get(nb.uri.toString());
  }

  controllerId(connectionId: string): string {
    return connectionId === 'local' ? LOCAL_CONTROLLER : CONTROLLER_PREFIX + connectionId;
  }

  /** A sessão de pipeline do notebook (criada na primeira necessidade). Os testes de integração leem. */
  session(nb: vscode.NotebookDocument): PipelineSession {
    const key = nb.uri.toString();
    let s = this.sessions.get(key);
    if (!s) {
      s = new PipelineSession(nb, this.manager, this.runner, this.extensionPath);
      s.onDidChange = () => {
        this.statusChanged.fire();
        this.graphChanged.fire(nb);
      };
      this.sessions.set(key, s);
    }
    return s;
  }

  private async closeSession(key: string): Promise<void> {
    const s = this.sessions.get(key);
    this.sessions.delete(key);
    await s?.dispose();
  }

  private closedTabs(closed: readonly vscode.Tab[]): void {
    const open = new Set(
      vscode.window.tabGroups.all.flatMap((g) => g.tabs.map((tab) => (tab.input instanceof vscode.TabInputNotebook ? tab.input.uri.toString() : undefined))),
    );
    for (const tab of closed) {
      if (!(tab.input instanceof vscode.TabInputNotebook) || tab.input.notebookType !== NOTEBOOK_TYPE) continue;
      const key = tab.input.uri.toString();
      if (!open.has(key)) void this.closeSession(key);
    }
  }

  /** A conexão em que roda a célula deste documento (para o autocomplete): a dela, a do notebook ou o DuckDB local. */
  connectionOfCell(doc: vscode.TextDocument): string | undefined {
    if (doc.uri.scheme !== 'vscode-notebook-cell') return undefined;
    const nb = vscode.workspace.notebookDocuments.find((n) => n.notebookType === NOTEBOOK_TYPE && n.getCells().some((c) => c.document === doc));
    const cell = nb?.getCells().find((c) => c.document === doc);
    if (!nb || !cell) return undefined;
    const target = this.targetOf(cell, this.defaultOf(nb));
    if (target.engine === 'local') return this.session(nb).localId;
    return target.engine === 'remote' ? target.connectionId : undefined;
  }

  /** O notebook de uma célula pelo endereço do documento dela (o grafo usa). */
  cellByUri(uri: string): vscode.NotebookCell | undefined {
    for (const nb of vscode.workspace.notebookDocuments) {
      if (nb.notebookType !== NOTEBOOK_TYPE) continue;
      const cell = nb.getCells().find((c) => c.document.uri.toString() === uri);
      if (cell) return cell;
    }
    return undefined;
  }

  /** Acha uma conexão salva: pelo id nesta máquina; em outra, pelo nome. */
  private resolveSaved(saved: { id: string; name: string }): string | undefined {
    if (this.manager.get(saved.id)) return saved.id;
    return this.manager.list().find((c) => c.name === saved.name)?.id;
  }

  /** A conexão padrão gravada no arquivo. */
  private connectionOf(nb: vscode.NotebookDocument | undefined): DefaultConnection {
    const saved = (nb?.metadata as Meta | undefined)?.connection;
    if (!saved) return undefined;
    return saved === 'local' ? 'local' : this.resolveSaved(saved);
  }

  /** O kernel escolhido agora, ou o gravado no arquivo. */
  private defaultOf(nb: vscode.NotebookDocument): DefaultConnection {
    return this.selected.get(nb.uri.toString()) ?? this.connectionOf(nb);
  }

  private targetOf(cell: vscode.NotebookCell, fallback: DefaultConnection): Target {
    if (cell.document.languageId === 'python') return { engine: 'python' };
    const own = cellMeta(cell).connection;
    if (cell.document.languageId === WRITE_LANGUAGE) {
      const to = own ?? fallback;
      if (to === 'local') return { engine: 'write', connectionId: 'local' };
      if (typeof to === 'object') {
        const id = this.resolveSaved(to);
        return id ? { engine: 'write', connectionId: id } : { engine: 'missing', name: to.name };
      }
      return to ? { engine: 'write', connectionId: to } : { engine: 'missing', name: '' };
    }
    if (own === 'local' || (own === undefined && fallback === 'local')) return { engine: 'local' };
    if (own) {
      const id = this.resolveSaved(own);
      return id ? { engine: 'remote', connectionId: id } : { engine: 'missing', name: own.name };
    }
    return fallback ? { engine: 'remote', connectionId: fallback } : { engine: 'missing', name: '' };
  }

  /** As células de código do notebook como nós do pipeline. */
  private nodes(nb: vscode.NotebookDocument, fallback: DefaultConnection): NotebookNode[] {
    return nb
      .getCells()
      .filter((c) => c.kind === vscode.NotebookCellKind.Code)
      .map((cell) => {
        const target = this.targetOf(cell, fallback);
        const engine: Engine = target.engine === 'python' || target.engine === 'local' || target.engine === 'write' ? target.engine : 'remote';
        return { cell, target, name: cellMeta(cell).name, source: cell.document.getText(), engine };
      });
  }

  /** Um controlador (kernel) por conexão, mais o `Local`; some quando a conexão é removida e muda de nome junto com ela. */
  private sync(): void {
    const live = new Map(this.manager.list().map((c) => [c.id, c]));
    for (const [id, controller] of this.controllers) {
      if (id !== 'local' && !live.has(id)) {
        controller.dispose();
        this.controllers.delete(id);
      }
    }
    if (!this.controllers.has('local')) {
      const local = this.createController('local', t('Local (pipeline)'), ALL_LANGUAGES);
      local.description = t('DuckDB in the notebook: joins the results of the other cells');
      local.detail = 'DBaser';
    }
    for (const config of live.values()) {
      const factory = this.manager.factoryFor(config.kind);
      const language = factory?.language ?? 'sql';
      const controller = this.controllers.get(config.id) ?? this.createController(config.id, config.name, [language, ...ALL_LANGUAGES.filter((l) => l !== language)]);
      controller.label = config.name;
      controller.description = factory?.label.replace(/\s*\(.*\)$/, '') ?? config.kind;
      controller.detail = 'DBaser';
    }
    vscode.workspace.notebookDocuments.forEach((nb) => this.prefer(nb));
    this.statusChanged.fire();
  }

  private createController(id: string, label: string, languages: string[]): vscode.NotebookController {
    const controller = vscode.notebooks.createNotebookController(this.controllerId(id), NOTEBOOK_TYPE, label);
    controller.supportedLanguages = languages;
    controller.supportsExecutionOrder = true;
    controller.executeHandler = (cells, _nb, ctl) => this.execute(id, cells, ctl);
    controller.interruptHandler = (nb) => {
      this.interrupted.add(nb.uri.toString());
      void this.runner.cancel();
      void this.sessions.get(nb.uri.toString())?.interrupt();
    };
    controller.onDidChangeSelectedNotebooks(({ notebook, selected }) => {
      if (selected) {
        this.selected.set(notebook.uri.toString(), id);
        void this.remember(notebook, id);
      } else if (this.selected.get(notebook.uri.toString()) === id) this.selected.delete(notebook.uri.toString());
      this.statusChanged.fire();
    });
    this.controllers.set(id, controller);
    return controller;
  }

  /** O kernel gravado no arquivo vem pré-escolhido ao abrir. */
  private prefer(nb: vscode.NotebookDocument): void {
    if (nb.notebookType !== NOTEBOOK_TYPE) return;
    const id = this.connectionOf(nb);
    if (id) this.controllers.get(id)?.updateNotebookAffinity(nb, vscode.NotebookControllerAffinity.Preferred);
  }

  /**
   * Notebook de arquivo com conexão gravada: o VS Code só pré-seleciona o kernel por afinidade quando quer; aqui escolhemos
   * de fato, para a primeira execução não cair no seletor de kernel.
   */
  private async autoSelect(editor: vscode.NotebookEditor | undefined): Promise<void> {
    const nb = editor?.notebook;
    if (!nb || nb.notebookType !== NOTEBOOK_TYPE || this.selected.has(nb.uri.toString())) return;
    const id = this.connectionOf(nb);
    if (!id || !this.controllers.has(id)) return;
    await vscode.commands.executeCommand('notebook.selectKernel', { id: this.controllerId(id), extension: this.extensionId, skipIfAlreadySelected: true });
  }

  /** Guarda no arquivo qual conexão o notebook usa. */
  private async remember(nb: vscode.NotebookDocument, connectionId: string): Promise<void> {
    if (nb.notebookType !== NOTEBOOK_TYPE) return;
    const current = (nb.metadata as Meta | undefined)?.connection;
    let next: CellConnection;
    if (connectionId === 'local') {
      if (current === 'local') return;
      next = 'local';
    } else {
      const config = this.manager.get(connectionId);
      if (!config) return;
      if (current !== 'local' && current?.id === config.id && current.name === config.name) return;
      next = { id: config.id, name: config.name };
    }
    const edit = new vscode.WorkspaceEdit();
    edit.set(nb.uri, [vscode.NotebookEdit.updateNotebookMetadata({ ...nb.metadata, connection: next })]);
    await vscode.workspace.applyEdit(edit);
  }

  /** Notebook novo (opcionalmente já ligado a uma conexão, ou ao `local`). */
  async create(connectionId?: string): Promise<vscode.NotebookDocument> {
    const config = connectionId && connectionId !== 'local' ? this.manager.get(connectionId) : undefined;
    const language = config ? (this.manager.factoryFor(config.kind)?.language ?? 'sql') : 'sql';
    const data = new vscode.NotebookData([new vscode.NotebookCellData(vscode.NotebookCellKind.Code, '', language)]);
    data.metadata = { ...(config ? { connection: { id: config.id, name: config.name } } : connectionId === 'local' ? { connection: 'local' } : {}) } satisfies Meta;
    const doc = await vscode.workspace.openNotebookDocument(NOTEBOOK_TYPE, data);
    await vscode.window.showNotebookDocument(doc);
    if (config || connectionId === 'local') await vscode.commands.executeCommand('notebook.selectKernel', { id: this.controllerId(config?.id ?? 'local'), extension: this.extensionId });
    return doc;
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Nomes dos nós
  // -------------------------------------------------------------------------------------------------------------------

  private async setCellMeta(cell: vscode.NotebookCell, patch: Partial<CellMeta>): Promise<void> {
    const next: Record<string, unknown> = { ...cell.metadata, ...patch };
    for (const k of Object.keys(patch) as (keyof CellMeta)[]) if (patch[k] === undefined) delete next[k];
    const edit = new vscode.WorkspaceEdit();
    edit.set(cell.notebook.uri, [vscode.NotebookEdit.updateCellMetadata(cell.index, next)]);
    await vscode.workspace.applyEdit(edit);
  }

  private otherNames(cell: vscode.NotebookCell): string[] {
    return cell.notebook
      .getCells()
      .filter((c) => c !== cell && c.kind === vscode.NotebookCellKind.Code)
      .map((c) => cellMeta(c).name)
      .filter((n): n is string => !!n);
  }

  /**
   * O notebook usa o pipeline? (kernel Local, alguma célula Python, com conexão própria ou com nome.) Um notebook que só tem SQL numa
   * conexão continua como antes: executar não muda o arquivo (nem o leva à versão 2 do formato).
   */
  private pipelineMode(nb: vscode.NotebookDocument, fallback: DefaultConnection): boolean {
    if (fallback === 'local') return true;
    return nb
      .getCells()
      .some(
        (c) =>
          c.kind === vscode.NotebookCellKind.Code &&
          (c.document.languageId === 'python' || c.document.languageId === WRITE_LANGUAGE || cellMeta(c).connection !== undefined || cellMeta(c).name !== undefined),
      );
  }

  /**
   * No modo pipeline, toda célula de código tem nome: as sem nome (ou com nome repetido/inválido) ganham `df_N`, em ordem, numa edição só.
   * Devolve o nome da célula `cell` (`undefined` fora do modo pipeline).
   */
  private async ensureNames(cell: vscode.NotebookCell, fallback: DefaultConnection): Promise<string | undefined> {
    const nb = cell.notebook;
    if (!this.pipelineMode(nb, fallback)) return undefined;
    const code = nb.getCells().filter((c) => c.kind === vscode.NotebookCellKind.Code);
    const taken: string[] = [];
    const fixes: [vscode.NotebookCell, string][] = [];
    for (const c of code) {
      const current = cellMeta(c).name;
      if (current && !nodeNameProblem(current, taken)) taken.push(current);
      else fixes.push([c, '']);
    }
    // um nome novo não pode ser o de uma tabela que ainda está no DuckDB do notebook (de uma célula apagada, de dbaser.save): o nó
    // novo leria ou apagaria o dado dela
    const tables = fixes.length > 0 ? await this.localTableNames(nb) : [];
    for (const fix of fixes) {
      fix[1] = nextNodeName([...taken, ...tables]);
      taken.push(fix[1]);
    }
    if (fixes.length > 0) {
      const edit = new vscode.WorkspaceEdit();
      edit.set(nb.uri, fixes.map(([c, name]) => vscode.NotebookEdit.updateCellMetadata(c.index, { ...c.metadata, name })));
      await vscode.workspace.applyEdit(edit);
    }
    return fixes.find(([c]) => c === cell)?.[1] ?? cellMeta(cell).name;
  }

  /** Célula colada/duplicada traz o nome da original: perde o nome (ganha outro ao executar). */
  private async dropCopiedNames(e: vscode.NotebookDocumentChangeEvent): Promise<void> {
    if (e.notebook.notebookType !== NOTEBOOK_TYPE) return;
    const added = new Set(e.contentChanges.flatMap((c) => c.addedCells));
    if (added.size === 0) return;
    for (const cell of added) {
      const name = cellMeta(cell).name;
      if (!name) continue;
      const clash = e.notebook.getCells().some((c) => c !== cell && !added.has(c) && cellMeta(c).name?.toLowerCase() === name.toLowerCase());
      if (clash) await this.setCellMeta(cell, { name: undefined });
    }
  }

  /** A célula de um comando: a uri do documento dela (barra de status), a própria célula (barra da célula) ou a selecionada. */
  private cellFrom(arg?: vscode.Uri | vscode.NotebookCell): vscode.NotebookCell | undefined {
    if (arg && 'document' in arg && 'notebook' in arg) return arg.notebook.notebookType === NOTEBOOK_TYPE ? arg : undefined;
    const uri = arg as vscode.Uri | undefined;
    if (uri) {
      for (const nb of vscode.workspace.notebookDocuments) {
        const cell = nb.getCells().find((c) => c.document.uri.toString() === uri.toString());
        if (cell) return cell;
      }
    }
    const editor = vscode.window.activeNotebookEditor;
    if (!editor || editor.notebook.notebookType !== NOTEBOOK_TYPE) return undefined;
    const cell = editor.notebook.cellAt(editor.selection.start);
    return cell.kind === vscode.NotebookCellKind.Code ? cell : undefined;
  }

  /** Os nomes das tabelas do DuckDB do notebook (vazio se o notebook ainda não tem sessão). */
  async localTableNames(nb: vscode.NotebookDocument): Promise<string[]> {
    const session = this.sessions.get(nb.uri.toString());
    return session ? (await session.tables().catch(() => [])).map((tb) => tb.name) : [];
  }

  /** Por que `next` não serve como nome novo do nó da célula (inclui tabela de mesmo nome no DuckDB do notebook). */
  async nodeRenameProblem(cell: vscode.NotebookCell, next: string): Promise<string | undefined> {
    const current = cellMeta(cell).name;
    if (next === current) return undefined;
    const problem = nodeNameProblem(next, this.otherNames(cell));
    if (problem) return problem;
    const clash = (await this.localTableNames(cell.notebook)).find((n) => n.toLowerCase() === next.toLowerCase() && n.toLowerCase() !== current?.toLowerCase());
    return clash ? t('There is already a table named "{0}" in the pipeline (Pipeline panel, Objects): delete or rename it first.', clash) : undefined;
  }

  /** Pergunta o nome novo do nó e renomeia (status bar da célula, aba Objetos). */
  async renameNode(arg?: vscode.Uri | vscode.NotebookCell): Promise<void> {
    const cell = this.cellFrom(arg);
    if (!cell) return;
    const current = cellMeta(cell).name;
    const name = await vscode.window.showInputBox({
      title: t('Node name'),
      prompt: t('The result of this cell is available by this name in the Local SQL cells and in the Python cells.'),
      value: current ?? nextNodeName([...this.otherNames(cell), ...(await this.localTableNames(cell.notebook))]),
      validateInput: (v) => this.nodeRenameProblem(cell, v.trim()),
    });
    if (name === undefined || name.trim() === current) return;
    await this.renameNodeTo(cell, name.trim());
  }

  /** Renomeia o nó: o resultado guardado, o nome da célula e as citações nas outras células. */
  async renameNodeTo(cell: vscode.NotebookCell, next: string): Promise<void> {
    const current = cellMeta(cell).name;
    if (current) await this.sessions.get(cell.notebook.uri.toString())?.rename(current, next);
    // o nome novo e, nas outras células, as citações do nome antigo (como "renomear símbolo"), numa edição só (um desfazer)
    const edit = new vscode.WorkspaceEdit();
    edit.set(cell.notebook.uri, [vscode.NotebookEdit.updateCellMetadata(cell.index, { ...cell.metadata, name: next })]);
    let changed = 0;
    if (current) {
      for (const node of this.nodes(cell.notebook, this.defaultOf(cell.notebook))) {
        if (node.cell === cell) continue;
        const changes = renameChanges(node, current, next);
        if (changes.length === 0) continue;
        changed++;
        const doc = node.cell.document;
        for (const c of changes) edit.replace(doc.uri, new vscode.Range(doc.positionAt(c.start), doc.positionAt(c.end)), c.text);
      }
    }
    await vscode.workspace.applyEdit(edit);
    if (changed > 0) void vscode.window.setStatusBarMessage(tn('{0} cell updated to the new name.', '{0} cells updated to the new name.', changed), 5000);
  }

  private async setCellConnection(uri?: vscode.Uri): Promise<void> {
    const cell = this.cellFrom(uri);
    if (!cell) return;
    if (cell.document.languageId === 'python') {
      void vscode.window.showInformationMessage(t('Python cells run in the notebook\'s Python process. Change the cell language to SQL to run it on a connection.'));
      return;
    }
    const fallback = this.defaultOf(cell.notebook);
    const fallbackName = fallback === 'local' ? t('Local (pipeline)') : fallback ? (this.manager.get(fallback)?.name ?? fallback) : t('none');
    type Item = vscode.QuickPickItem & { value: CellConnection | 'default' };
    const items: Item[] = [
      { label: `$(arrow-up) ${t('Notebook default')}`, description: fallbackName, value: 'default' },
      { label: `$(layers) ${t('Local (pipeline)')}`, description: t('DuckDB in the notebook: joins the results of the other cells'), value: 'local' },
      { label: '', kind: vscode.QuickPickItemKind.Separator, value: 'default' },
      ...this.manager.list().map((c) => ({ label: `$(database) ${c.name}`, description: this.manager.factoryFor(c.kind)?.label ?? c.kind, value: { id: c.id, name: c.name } }) satisfies Item),
    ];
    const pick = await vscode.window.showQuickPick(items, { title: t('Where does this cell run?') });
    if (!pick) return;
    await this.setCellMeta(cell, { connection: pick.value === 'default' ? undefined : pick.value });
    // conexão de outra linguagem (Mongo: JavaScript, Redis: comandos): a célula muda junto — menos a de gravação, que só aponta o destino
    if (cell.document.languageId === WRITE_LANGUAGE) return;
    const target = this.targetOf(cell, fallback);
    const config = target.engine === 'remote' ? this.manager.get(target.connectionId) : undefined;
    const language = target.engine === 'local' ? 'sql' : config ? (this.manager.factoryFor(config.kind)?.language ?? 'sql') : undefined;
    if (language && language !== cell.document.languageId) await vscode.languages.setTextDocumentLanguage(cell.document, language);
  }

  private async restartPython(arg?: unknown): Promise<void> {
    const nb =
      arg && typeof arg === 'object' && 'notebookEditor' in arg
        ? (arg as { notebookEditor: { notebookUri: vscode.Uri } }).notebookEditor.notebookUri
        : vscode.window.activeNotebookEditor?.notebook.uri;
    const session = nb ? this.sessions.get(nb.toString()) : undefined;
    await session?.restartPython();
    void vscode.window.showInformationMessage(t('Python restarted: the variables were cleared (the results of the nodes are kept).'));
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Barra de status de cada célula: nome do nó, onde roda e de quem depende
  // -------------------------------------------------------------------------------------------------------------------

  private async statusItems(cell: vscode.NotebookCell): Promise<vscode.NotebookCellStatusBarItem[]> {
    if (cell.kind !== vscode.NotebookCellKind.Code) return [];
    const nb = cell.notebook;
    const fallback = this.defaultOf(nb);
    const meta = cellMeta(cell);
    const session = this.sessions.get(nb.uri.toString());
    const items: vscode.NotebookCellStatusBarItem[] = [];

    const stored = meta.name && session?.has(meta.name);
    // notebook que não usa o pipeline: só o ícone (sem ruído), que explica e deixa dar um nome
    const pipeline = this.pipelineMode(nb, fallback);
    const name = new vscode.NotebookCellStatusBarItem(
      meta.name ? `$(symbol-variable) ${meta.name}` : pipeline ? `$(symbol-variable) ${t('unnamed')}` : '$(symbol-variable)',
      vscode.NotebookCellStatusBarAlignment.Left,
    );
    name.command = { command: 'dbaser.notebook.renameNode', title: t('Rename node'), arguments: [cell.document.uri] };
    name.tooltip = meta.name
      ? `${t('Node {0}: the other cells use its result by this name.', meta.name)}${stored ? `\n${t('Result kept in the pipeline.')}` : ''}\n${t('Click to rename.')}`
      : pipeline
        ? t('The cell gets a node name when it runs. Click to choose one.')
        : t('Name this cell to use its result in Local SQL cells and in Python cells (notebook as a pipeline).');
    items.push(name);

    const target = this.targetOf(cell, fallback);
    let where: vscode.NotebookCellStatusBarItem;
    if (target.engine === 'python') {
      const kernel = await session?.startedKernel();
      where = new vscode.NotebookCellStatusBarItem(`$(symbol-namespace) ${kernel ? `Python ${kernel.info.python}` : 'Python'}`, vscode.NotebookCellStatusBarAlignment.Left);
      where.tooltip = kernel ? `${kernel.info.executable}${kernel.info.pandas ? ' · pandas' : ''}${kernel.info.pyarrow ? ' · pyarrow' : ''}` : t('Python starts when the first Python cell runs (setting dbaser.python.path).');
    } else {
      const own = meta.connection !== undefined;
      const label =
        target.engine === 'local'
          ? `$(layers) ${t('Local')}`
          : target.engine === 'remote'
            ? `$(database) ${this.manager.get(target.connectionId)?.name ?? target.connectionId}`
            : target.engine === 'write'
              ? `$(cloud-upload) ${target.connectionId === 'local' ? t('Local') : (this.manager.get(target.connectionId)?.name ?? target.connectionId)}`
              : `$(warning) ${(target as { name: string }).name || t('no connection')}`;
      where = new vscode.NotebookCellStatusBarItem(label, vscode.NotebookCellStatusBarAlignment.Left);
      where.command = { command: 'dbaser.notebook.setCellConnection', title: t('Where does this cell run?'), arguments: [cell.document.uri] };
      where.tooltip =
        target.engine === 'missing'
          ? t('Connection not found: click to choose where this cell runs.')
          : `${own ? t('Connection of this cell.') : t('Notebook default connection (the kernel).')} ${t('Click to change.')}`;
    }
    items.push(where);

    const all = this.nodes(nb, fallback);
    const me = all.find((n) => n.cell === cell);
    const deps = me ? dependenciesOf(me, all) : [];
    if (deps.length > 0) {
      const item = new vscode.NotebookCellStatusBarItem(`$(arrow-left) ${deps.join(', ')}`, vscode.NotebookCellStatusBarAlignment.Left);
      item.tooltip = t('Uses the results of: {0}', deps.join(', '));
      items.push(item);
    }
    return items;
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Execução
  // -------------------------------------------------------------------------------------------------------------------

  private async execute(fallback: string, cells: vscode.NotebookCell[], controller: vscode.NotebookController): Promise<void> {
    const code = cells.filter((c) => c.kind === vscode.NotebookCellKind.Code);
    if (code[0]) this.interrupted.delete(code[0].notebook.uri.toString());
    for (const cell of code) this.setRun(cell, { ...this.runs.get(cell.document.uri.toString()), state: 'queued' });
    for (const [i, cell] of code.entries()) {
      const ok = await this.runCell(fallback, cell, controller);
      // num pipeline, o que vem depois de uma célula que falhou dependeria de dado errado ou ausente: para (como o Jupyter)
      if (!ok && this.pipelineMode(cell.notebook, fallback)) {
        for (const rest of code.slice(i + 1)) this.setRun(rest, this.lastFinished(rest));
        break;
      }
    }
  }

  private setRun(cell: vscode.NotebookCell, info: RunInfo): void {
    this.runs.set(cell.document.uri.toString(), info);
    this.graphChanged.fire(cell.notebook);
  }

  /** O estado da célula sem a marca de "na fila" (a fila foi abandonada). */
  private lastFinished(cell: vscode.NotebookCell): RunInfo {
    const run = this.runs.get(cell.document.uri.toString());
    return { ...run, state: run?.seq !== undefined ? (cell.executionSummary?.success === false ? 'error' : 'ok') : 'idle' };
  }

  private async runCell(fallback: string, cell: vscode.NotebookCell, controller: vscode.NotebookController): Promise<boolean> {
    const exec = controller.createNotebookCellExecution(cell);
    exec.executionOrder = (cell.executionSummary?.executionOrder ?? 0) + 1;
    exec.start(Date.now());
    this.outputs.forgetCell(cell);
    const version = cell.document.version;
    this.setRun(cell, { ...this.runs.get(cell.document.uri.toString()), state: 'running' });
    let outcome: CellOutcome = { ok: false };
    try {
      const target = this.targetOf(cell, fallback);
      if (target.engine === 'missing') {
        throw new Error(target.name ? t('Connection "{0}" was not found: choose where this cell runs (cell status bar).', target.name) : t('Choose a connection for the notebook (kernel) or for this cell.'));
      }
      // Python, Local e gravação sempre estão no modo pipeline: têm nome; uma célula SQL num notebook comum fica sem nome (como antes)
      const name = await this.ensureNames(cell, fallback);
      if (target.engine === 'python') outcome = await this.runPython(cell, name!, fallback, exec);
      else if (target.engine === 'write') outcome = await this.runWrite(cell, fallback, target.connectionId, exec);
      else outcome = await this.runSql(cell, name, fallback, target, exec);
    } catch (e) {
      await exec.replaceOutput([errorOutput(e)]);
    }
    this.outputs.stopRunning(cell);
    exec.end(outcome.ok, Date.now());
    this.setRun(cell, { state: outcome.ok ? 'ok' : 'error', seq: ++this.runSeq, version, rows: outcome.rows, more: outcome.more });
    return outcome.ok;
  }


  /**
   * Os nós que a célula usa e ainda não têm resultado guardado. Um nó que é UMA consulta só de leitura numa conexão é lido agora (é
   * seguro repetir); qualquer outro precisa ser executado antes (pode ter efeitos, ou depender de outros). Devolve avisos para a saída.
   */
  private async loadDependencies(cell: vscode.NotebookCell, all: NotebookNode[], session: PipelineSession): Promise<vscode.NotebookCellOutput[]> {
    const me = all.find((n) => n.cell === cell);
    if (!me) return [];
    const notes: vscode.NotebookCellOutput[] = [];
    for (const dep of dependenciesOf(me, all)) {
      if (session.has(dep)) continue;
      const up = all.find((n) => n.name?.toLowerCase() === dep.toLowerCase());
      const runFirst = () => new Error(t('This cell uses {0}, which has no result yet: run that cell first (or Run All).', dep));
      if (!up || up.target.engine !== 'remote') throw runFirst();
      const connectionId = up.target.connectionId;
      if (!this.runner.canRepeat(connectionId, up.source)) throw runFirst();
      const result = await this.runner.exclusive(connectionId, async (driver) => {
        const statements = splitStatements(up.source, driver.splitOptions);
        if (statements.length !== 1) return undefined;
        return driver.execute(statements[0]!.text, { maxRows: pipelineMaxRows() });
      });
      if (!result || result.columns.length === 0) throw runFirst();
      await session.storeResult(up.name!, result);
      const from = this.manager.get(connectionId)?.name ?? connectionId;
      notes.push(textOutput(t('{0} loaded from {1}: {2}.', up.name!, from, tn('{1} row', '{1} rows', result.rowCount, num(result.rowCount))) + truncatedNote(result)));
    }
    return notes;
  }

  private async runSql(cell: vscode.NotebookCell, name: string | undefined, fallback: string, target: Target, exec: vscode.NotebookCellExecution): Promise<CellOutcome> {
    const nb = cell.notebook;
    const local = target.engine === 'local';
    const all = this.nodes(nb, fallback);
    // um nó numa conexão que outra célula usa já traz tudo para o pipeline; o resto traz só o que a grade mostra
    const keep = !local && name !== undefined && isUsedDownstream(name, all);
    const session = local || keep || this.sessions.has(nb.uri.toString()) ? this.session(nb) : undefined;
    const connectionId = local ? session!.localId : (target as { connectionId: string }).connectionId;
    const outputs: vscode.NotebookCellOutput[] = [];
    const maxRows = vscode.workspace.getConfiguration('dbaser').get<number>('notebookRows', 200);
    const limit = limitOf('maxRows');
    const config = this.manager.get(connectionId);
    const title = local ? `${t('Local')} · ${name ?? ''}` : (config?.name ?? t('Result'));
    // O placeholder de "executando" fica na saída enquanto roda (consulta longa): o que já terminou + o que está rodando agora.
    const showRunning = (running: { startedAt: number; sql?: string; step?: number; of?: number }) =>
      exec.replaceOutput([...outputs, new vscode.NotebookCellOutput([this.outputs.running({ cell, title, ...running })])]);
    await showRunning({ startedAt: Date.now() });
    let ok = true;
    let ranSchemaChange = false;
    let kept: QueryResult | undefined;
    let materialized = false;
    let lastShown: QueryResult | undefined;
    try {
      if (local) outputs.push(...(await this.loadDependencies(cell, all, session!)));
      await this.runner.exclusive(connectionId, async (driver) => {
        const statements = splitStatements(cell.document.getText(), driver.splitOptions);
        if (statements.length === 0) throw new Error(t('The cell is empty.'));
        if (local && isPipelineEngine(driver)) await session!.configure(driver);
        const cancelling = exec.token.onCancellationRequested(() => void driver.cancel?.());
        try {
          for (const [i, statement] of statements.entries()) {
            if (exec.token.isCancellationRequested) throw new Error(t('Execution canceled.'));
            const last = i === statements.length - 1;
            let text = statement.text;
            if (local) {
              // COPY nó TO 'saida.csv': relativo à pasta do notebook, com as pastas criadas
              const copy = resolveCopyTargets(text, session!.baseDir);
              text = copy.sql;
              for (const file of copy.targets) mkdirSync(dirname(file), { recursive: true });
            }
            const started = Date.now();
            await showRunning({ startedAt: started, sql: statement.text, step: i + 1, of: statements.length });
            let result: QueryResult;
            let shownSql = statement.text;
            try {
              if (local && name && last && isMaterializable(text)) {
                // a última consulta de uma célula Local vira o nó: tabela no DuckDB, e a grade mostra as primeiras linhas dela
                await driver.execute(materializeSql(name, text));
                materialized = true;
                shownSql = `SELECT * FROM ${quoteIdent(name)}`;
                result = await driver.execute(shownSql, { maxRows: limit.rows });
              } else {
                result = await driver.execute(text, { maxRows: keep && last ? pipelineMaxRows() : limit.rows });
              }
            } catch (e) {
              const message = e instanceof Error ? e.message : String(e);
              if (!local) this.runner.onRun?.({ connectionId, text: statement.text, ok: false, durationMs: Date.now() - started, error: message });
              throw new Error(statements.length > 1 ? t('Statement {0} of {1}: {2}', i + 1, statements.length, message) : message);
            }
            if (!local) this.runner.onRun?.({ connectionId, text: statement.text, ok: true, durationMs: Date.now() - started, ...(result.columns.length > 0 ? { rows: result.rowCount } : {}) });
            if (/^\s*(create|alter|drop|rename|truncate|attach|detach|use)\b/i.test(statement.text)) ranSchemaChange = true;
            if (keep && last && result.columns.length > 0) kept = result;
            const shown = firstRows(result, limit.rows);
            if (last) lastShown = result;
            // o HTML e o texto ficam como alternativas (quem não tem o renderizador, copiar/colar): a grade vem primeiro
            const fallbacks = [
              vscode.NotebookCellOutputItem.text(resultToHtml(shown, { maxRows }), 'text/html'),
              vscode.NotebookCellOutputItem.text(resultToText(shown, maxRows), 'text/plain'),
            ];
            // comando que não devolve tabela: a mensagem de sucesso e o comando executado; consulta de uma tabela só com a chave primária: edita
            const { edit, editNote, relations } = !local && shown.columns.length > 0 ? await describeEdit(driver, config?.kind ?? driver.kind, statement.text, shown) : {};
            const grid = this.outputs.create({ cell, connectionId, title, sql: shownSql, result: shown, limit, edit, editNote, relations });
            outputs.push(new vscode.NotebookCellOutput([grid, ...fallbacks]));
          }
        } finally {
          cancelling.dispose();
        }
      });
      if (kept && name) {
        await session!.storeResult(name, kept);
        if (kept.truncated) outputs.push(textOutput(truncatedNote(kept).trim()));
      } else if (materialized && name) {
        session!.markStored(name, await session!.count(name));
      } else if (name && session?.has(name)) {
        await session.drop(name); // a célula não devolveu tabela desta vez (ou não é mais usada): o resultado antigo não vale
      }
    } catch (e) {
      ok = false;
      outputs.push(errorOutput(e));
    }
    if (ranSchemaChange || local) this.onSchemaChange(connectionId);
    this.outputs.stopRunning(cell);
    await exec.replaceOutput(outputs);
    if (!ok || !lastShown || lastShown.columns.length === 0) return { ok };
    // o nó guardado tem a contagem dele; o que não foi guardado, a do que a grade recebeu
    const stored = name ? session?.rowsOf(name) : undefined;
    return stored !== undefined ? { ok, rows: stored } : { ok, rows: lastShown.rowCount, more: lastShown.truncated };
  }

  private async runPython(cell: vscode.NotebookCell, name: string, fallback: string, exec: vscode.NotebookCellExecution): Promise<CellOutcome> {
    const nb = cell.notebook;
    const session = this.session(nb);
    await exec.clearOutput();
    for (const note of await this.loadDependencies(cell, this.nodes(nb, fallback), session)) await exec.appendOutput(note);
    let kernel: PythonKernel;
    try {
      kernel = await session.kernel();
    } catch (e) {
      await exec.appendOutput(errorOutput(e));
      return { ok: false };
    }
    let stream: { name: 'stdout' | 'stderr'; output: vscode.NotebookCellOutput } | undefined;
    // as saídas vão em ordem: cada uma espera a anterior (stdout, display e a grade se intercalam como no código)
    let queue: Thenable<void> = Promise.resolve();
    const later = (fn: () => Thenable<void>) => (queue = queue.then(fn, fn));
    const handlers: CellHandlers = {
      stream: (kind, text) => {
        const item = kind === 'stderr' ? vscode.NotebookCellOutputItem.stderr(text) : vscode.NotebookCellOutputItem.stdout(text);
        if (stream?.name === kind) {
          const output = stream.output;
          later(() => exec.appendOutputItems(item, output));
        } else {
          const output = new vscode.NotebookCellOutput([item]);
          stream = { name: kind, output };
          later(() => exec.appendOutput(output));
        }
      },
      display: (data) => {
        stream = undefined;
        const items = mimeItems(data);
        if (items.length > 0) later(() => exec.appendOutput(new vscode.NotebookCellOutput(items)));
      },
      rpc: (method, params) => this.pythonRequest(session, kernel, method, params),
    };
    const interrupt = exec.token.onCancellationRequested(() => void kernel.interrupt());
    let result;
    try {
      result = await kernel.execute({ code: cell.document.getText(), name, nodes: session.versions(name) }, handlers);
    } finally {
      interrupt.dispose();
    }
    await queue;
    if (result.table) {
      try {
        await session.storePayload(name, result.table);
        const limit = limitOf('maxRows');
        const shown = await session.read(name, limit.rows);
        const sql = `SELECT * FROM ${quoteIdent(name)}`;
        const maxRows = vscode.workspace.getConfiguration('dbaser').get<number>('notebookRows', 200);
        const grid = this.outputs.create({ cell, connectionId: session.localId, title: `Python · ${name}`, sql, result: shown, limit });
        await exec.appendOutput(
          new vscode.NotebookCellOutput([
            grid,
            vscode.NotebookCellOutputItem.text(resultToHtml(shown, { maxRows }), 'text/html'),
            vscode.NotebookCellOutputItem.text(resultToText(shown, maxRows), 'text/plain'),
          ]),
        );
        this.onSchemaChange(session.localId);
      } catch (e) {
        await exec.appendOutput(errorOutput(e));
        return { ok: false };
      }
    } else if (session.has(name)) {
      await session.drop(name);
    }
    if (!result.ok && result.error) {
      await exec.appendOutput(new vscode.NotebookCellOutput([vscode.NotebookCellOutputItem.error({ name: result.error.name, message: result.error.message, stack: result.error.traceback })]));
    }
    return { ok: result.ok, rows: session.rowsOf(name) };
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Gravação de um nó numa tabela
  // -------------------------------------------------------------------------------------------------------------------

  /** Lê um nó guardado inteiro (até `dbaser.pipeline.maxRows`) para gravar. Cortado = erro: gravar parte seria pior que não gravar. */
  private async readForWrite(session: PipelineSession, name: string): Promise<{ columns: QueryResult['columns']; rows: QueryResult['rows'] }> {
    if (!session.has(name)) throw new Error(t('There is no result named "{0}" in the pipeline: run that cell first.', name));
    const data = await session.read(name, pipelineMaxRows());
    if (data.truncated) throw new Error(t('{0} has more rows than the pipeline limit ({1}, setting dbaser.pipeline.maxRows): nothing was written.', name, num(data.rowCount)));
    return data;
  }

  /** Grava linhas numa tabela da conexão (o DuckDB do notebook, se for `localId`) e esquece o esquema lido dela (pode ter tabela nova). */
  private async writeRows(session: PipelineSession, connectionId: string, request: WriteRequestOf, hooks: WriteHooks): Promise<WriteOutcomeOf> {
    const kind = connectionId === session.localId ? 'duckdb' : this.manager.get(connectionId)?.kind;
    if (!kind) throw new Error(t('Connection not found: {0}', connectionId));
    const out = await this.runner.exclusive(connectionId, (driver) => writeTable(driver, kind, request, hooks));
    this.onSchemaChange(connectionId);
    return out;
  }

  private async runWrite(cell: vscode.NotebookCell, fallback: string, to: string, exec: vscode.NotebookCellExecution): Promise<CellOutcome> {
    const nb = cell.notebook;
    const spec = parseWriteCell(cell.document.getText());
    if (spec.errors.length > 0) throw new Error(spec.errors.join('\n'));
    const session = this.session(nb);
    const notes = await this.loadDependencies(cell, this.nodes(nb, fallback), session);
    const from = spec.from!.value;
    const connectionId = to === 'local' ? session.localId : to;
    const where = to === 'local' ? t('Local') : (this.manager.get(connectionId)?.name ?? connectionId);
    const data = await this.readForWrite(session, from);
    const started = Date.now();
    const title = `${from} → ${spec.table!.text}`;
    const summary = (done: number) => `INSERT INTO ${spec.table!.text} · ${where} · ${num(done)} / ${num(data.rows.length)}`;
    let shown = 0;
    const show = (done: number) => exec.replaceOutput([...notes, new vscode.NotebookCellOutput([this.outputs.running({ cell, title, startedAt: started, sql: summary(done) })])]);
    await show(0);
    const key = nb.uri.toString();
    this.interrupted.delete(key);
    const outcome = await this.writeRows(session, connectionId, { table: spec.table!.parts, mode: spec.mode, data }, {
      progress: (done) => {
        if (Date.now() - shown < 250 && done < data.rows.length) return;
        shown = Date.now();
        void show(done);
      },
      cancelled: () => this.interrupted.has(key),
    });
    if (to !== 'local') session.recordWrite({ connectionId, parts: spec.table!.parts, text: spec.table!.text, rows: outcome.rows, action: outcome.action, at: Date.now(), from });
    const rows = tn('{1} row', '{1} rows', outcome.rows, num(outcome.rows));
    const action = outcome.action === 'created' ? t('table created') : outcome.action === 'overwritten' ? t('table overwritten') : t('rows appended');
    this.outputs.stopRunning(cell);
    await exec.replaceOutput([...notes, textOutput(t('{0} written to {1} on {2}: {3} ({4}, {5} ms).', from, outcome.table, where, rows, action, Date.now() - started))]);
    return { ok: true, rows: outcome.rows };
  }

  /** Autocomplete da célula de gravação: as chaves, os nós do notebook depois de `from:` e os modos depois de `mode:`. */
  private writeCompletions(doc: vscode.TextDocument, pos: vscode.Position): vscode.CompletionItem[] {
    const before = doc.lineAt(pos.line).text.slice(0, pos.character);
    if (/^\s*[a-z]*$/i.test(before)) {
      return WRITE_KEYS.map((k) => Object.assign(new vscode.CompletionItem(k, vscode.CompletionItemKind.Keyword), { insertText: `${k}: ` }));
    }
    const m = /^\s*(from|mode)\s*:\s*\S*$/i.exec(before);
    if (!m) return [];
    if (m[1]!.toLowerCase() === 'mode') return WRITE_MODES.map((mode) => new vscode.CompletionItem(mode, vscode.CompletionItemKind.EnumMember));
    const cell = this.cellByUri(doc.uri.toString());
    if (!cell) return [];
    return this.otherNames(cell).map((n) => new vscode.CompletionItem(n, vscode.CompletionItemKind.Variable));
  }

  /** Insere, abaixo da célula atual, uma célula de gravação já apontando para o nó dela. */
  private async addWriteCell(arg?: vscode.Uri | vscode.NotebookCell): Promise<void> {
    const editor = vscode.window.activeNotebookEditor;
    const cell = this.cellFrom(arg);
    const nb = cell?.notebook ?? editor?.notebook;
    if (!nb || nb.notebookType !== NOTEBOOK_TYPE) return;
    const index = cell ? cell.index + 1 : nb.cellCount;
    const before = nb.getCells().slice(0, index).reverse().find((c) => c.kind === vscode.NotebookCellKind.Code && c.document.languageId !== WRITE_LANGUAGE);
    const from = (before && cellMeta(before).name) ?? 'df_1';
    const text = [
      `# ${t("Writes a node into a table of this cell's connection (status bar).")}`,
      `from: ${from}`,
      `table: ${t('new_table')}`,
      'mode: append  # append | overwrite | create',
      '',
    ].join('\n');
    const edit = new vscode.WorkspaceEdit();
    edit.set(nb.uri, [vscode.NotebookEdit.insertCells(index, [new vscode.NotebookCellData(vscode.NotebookCellKind.Code, text, WRITE_LANGUAGE)])]);
    await vscode.workspace.applyEdit(edit);
    const added = nb.cellAt(index);
    if (editor?.notebook === nb) {
      editor.selection = new vscode.NotebookRange(index, index + 1);
      editor.revealRange(editor.selection, vscode.NotebookEditorRevealType.InCenterIfOutsideViewport);
    }
    // gravar no DuckDB do notebook não leva o dado a lugar nenhum: sem conexão padrão de verdade, pergunta o destino já
    const fallback = this.defaultOf(nb);
    if (fallback === undefined || fallback === 'local') await this.setCellConnection(added.document.uri);
  }

  // -------------------------------------------------------------------------------------------------------------------
  // O grafo do pipeline (o painel "Pipeline" desenha)
  // -------------------------------------------------------------------------------------------------------------------

  graphOf(nb: vscode.NotebookDocument): PipelineGraph {
    const fallback = this.defaultOf(nb);
    const session = this.sessions.get(nb.uri.toString());
    const cells = this.nodes(nb, fallback).map((n): GraphCell => {
      const run = this.runs.get(n.cell.document.uri.toString());
      const where =
        n.target.engine === 'python'
          ? 'Python'
          : n.target.engine === 'local'
            ? t('Local')
            : n.target.engine === 'remote' || n.target.engine === 'write'
              ? n.target.connectionId === 'local'
                ? t('Local')
                : (this.manager.get(n.target.connectionId)?.name ?? n.target.connectionId)
              : t('no connection');
      const stored = n.name !== undefined && session?.has(n.name) === true;
      const rows = (n.name !== undefined ? session?.rowsOf(n.name) : undefined) ?? run?.rows;
      return {
        id: n.cell.document.uri.toString(),
        index: n.cell.index,
        ...(n.name ? { name: n.name } : {}),
        engine: n.engine,
        source: n.source,
        where,
        state: run?.state ?? 'idle',
        ...(run?.seq !== undefined ? { seq: run.seq } : {}),
        edited: run?.version !== undefined && run.version !== n.cell.document.version,
        ...(rows !== undefined ? { rows } : {}),
        ...(run?.more && !stored ? { more: true } : {}),
        stored,
      };
    });
    return buildGraph(cells);
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Objetos do pipeline (a vista "Objetos" do painel Pipeline lista, renomeia e apaga)
  // -------------------------------------------------------------------------------------------------------------------

  /**
   * As tabelas que o notebook tem: as do DuckDB do notebook (de que célula são, se vieram de `dbaser.save` ou se ficaram sem célula) e
   * as que ele grava em conexões (declaradas nas células de gravação e as gravadas nesta sessão, inclusive por `dbaser.write`).
   */
  async objectsOf(nb: vscode.NotebookDocument): Promise<PipelineObjects> {
    const fallback = this.defaultOf(nb);
    const nodes = this.nodes(nb, fallback);
    const session = this.sessions.get(nb.uri.toString());
    const graph = this.graphOf(nb);
    const local: LocalObject[] = [];
    for (const tb of session ? await session.tables().catch(() => []) : []) {
      const owner = nodes.find((n) => n.name?.toLowerCase() === tb.name.toLowerCase() && n.engine !== 'write');
      const node = owner ? graph.nodes.find((g) => g.id === owner.cell.document.uri.toString()) : undefined;
      local.push({
        ...tb,
        kind: owner ? 'node' : session!.isSaved(tb.name) ? 'saved' : 'orphan',
        ...(owner ? { cell: owner.cell, engine: owner.engine, stale: node?.stale === true } : {}),
      });
    }
    const written = new Map<string, WrittenObject>();
    for (const n of nodes) {
      if (n.target.engine !== 'write' || n.target.connectionId === 'local') continue;
      const spec = parseWriteCell(n.source);
      if (!spec.table) continue;
      const connectionId = n.target.connectionId;
      written.set(writtenKey(connectionId, spec.table.parts), {
        connectionId,
        connectionName: this.manager.get(connectionId)?.name ?? connectionId,
        kind: this.manager.get(connectionId)?.kind ?? '',
        parts: spec.table.parts,
        text: spec.table.text,
        cell: n.cell,
        ...(spec.from ? { from: spec.from.value } : {}),
      });
    }
    for (const w of session?.writtenTables() ?? []) {
      const key = writtenKey(w.connectionId, w.parts);
      const known = written.get(key);
      written.set(key, {
        ...known,
        ...w,
        connectionName: this.manager.get(w.connectionId)?.name ?? w.connectionId,
        kind: this.manager.get(w.connectionId)?.kind ?? '',
        ...(known?.cell ? { cell: known.cell, text: known.text } : {}),
      });
    }
    return { notebook: nb, localId: session?.localId, local, written: [...written.values()] };
  }

  /** Depois de renomear uma tabela gravada: as células de gravação que apontavam para ela passam a apontar para o nome novo. */
  async retargetWriteCells(nb: vscode.NotebookDocument, connectionId: string, parts: readonly string[], newName: string, quote: (n: string) => string): Promise<number> {
    const key = writtenKey(connectionId, parts);
    const edit = new vscode.WorkspaceEdit();
    let changed = 0;
    for (const n of this.nodes(nb, this.defaultOf(nb))) {
      if (n.target.engine !== 'write' || n.target.connectionId !== connectionId) continue;
      const spec = parseWriteCell(n.source);
      if (!spec.table || writtenKey(connectionId, spec.table.parts) !== key) continue;
      const doc = n.cell.document;
      edit.replace(doc.uri, new vscode.Range(doc.positionAt(spec.table.start), doc.positionAt(spec.table.end)), renamedTableText(spec.table.text, newName, quote));
      changed++;
    }
    if (changed > 0) await vscode.workspace.applyEdit(edit);
    return changed;
  }

  /** O que o código de uma célula Python pede à extensão (`dbaser.table`, `dbaser.sql`, `dbaser.save`, `dbaser.connections`). */
  private async pythonRequest(session: PipelineSession, kernel: PythonKernel, method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'table': {
        const name = String(params.name ?? '');
        if (!NODE_NAME.test(name)) throw new Error(t('Invalid node name: {0}', name));
        try {
          return await session.tablePayload(name, kernel.info.pandas && kernel.info.pyarrow);
        } catch {
          throw new Error(t('There is no result named "{0}" in the pipeline: run that cell first.', name));
        }
      }
      case 'sql': {
        const query = String(params.query ?? '');
        const wanted = params.connection;
        let connectionId = session.localId;
        if (wanted !== null && wanted !== undefined && wanted !== 'local') {
          const key = String(wanted);
          const config = this.manager.get(key) ?? this.manager.list().find((c) => c.name.toLowerCase() === key.toLowerCase());
          if (!config) throw new Error(t('Connection not found: {0}', key));
          connectionId = config.id;
        }
        const run = (driver: Driver) => driver.execute(query, { maxRows: pipelineMaxRows() });
        const result = connectionId === session.localId ? await session.withEngine(run) : await this.runner.exclusive(connectionId, run);
        if (connectionId === session.localId && /^\s*(create|drop|alter)\b/i.test(query)) this.onSchemaChange(session.localId);
        return toPayload(result);
      }
      case 'save': {
        const name = String(params.name ?? '');
        if (!NODE_NAME.test(name)) throw new Error(t('Invalid table name: {0}', name));
        await session.storePayload(name, params.table as never);
        session.markSaved(name);
        this.onSchemaChange(session.localId);
        return null;
      }
      case 'connections':
        return this.manager.list().map((c) => ({ name: c.name, kind: c.kind }));
      case 'write': {
        const parts = parseTableName(String(params.target ?? ''));
        if (!parts) throw new Error(t('"table" must be a table name, like schema.table: {0}', String(params.target ?? '')));
        const mode = String(params.mode ?? 'append').toLowerCase() as WriteMode;
        if (!WRITE_MODES.includes(mode)) throw new Error(t('"mode" must be append, overwrite or create: {0}', mode));
        const wanted = String(params.connection ?? '');
        const config = this.manager.get(wanted) ?? this.manager.list().find((c) => c.name.toLowerCase() === wanted.toLowerCase());
        if (!config) throw new Error(t('Connection not found: {0}', wanted));
        // um DataFrame vai antes para uma tabela temporária do DuckDB do notebook (dali sai com os tipos certos)
        let source = typeof params.node === 'string' ? params.node : '';
        const temp = source === '';
        if (temp) {
          source = `__dbaser_write_${Date.now()}`;
          await session.storePayload(source, params.table as never);
        }
        try {
          const data = await this.readForWrite(session, source);
          const out = await this.writeRows(session, config.id, { table: parts, mode, data }, {});
          session.recordWrite({ connectionId: config.id, parts, text: String(params.target), rows: out.rows, action: out.action, at: Date.now(), ...(temp ? {} : { from: source }) });
          return { table: out.table, rows: out.rows, action: out.action };
        } finally {
          if (temp) await session.drop(source);
        }
      }
      default:
        throw new Error(t('Unknown request: {0}', method));
    }
  }
}

function errorOutput(e: unknown): vscode.NotebookCellOutput {
  const error = e instanceof Error ? e : new Error(String(e));
  return new vscode.NotebookCellOutput([vscode.NotebookCellOutputItem.error({ name: t('Error'), message: error.message })]);
}

function textOutput(text: string): vscode.NotebookCellOutput {
  return new vscode.NotebookCellOutput([vscode.NotebookCellOutputItem.text(text, 'text/plain')]);
}

function truncatedNote(result: QueryResult): string {
  return result.truncated ? ` ${t('Cut at the pipeline row limit ({0}, setting dbaser.pipeline.maxRows).', num(result.rowCount))}` : '';
}

/** As representações que o Python mandou (`display`), da mais rica para a mais simples. */
function mimeItems(data: Record<string, string>): vscode.NotebookCellOutputItem[] {
  const items: vscode.NotebookCellOutputItem[] = [];
  for (const mime of ['text/html', 'image/svg+xml', 'image/png', 'image/jpeg', 'text/markdown', 'text/plain']) {
    const value = data[mime];
    if (typeof value !== 'string') continue;
    items.push(mime === 'image/png' || mime === 'image/jpeg' ? new vscode.NotebookCellOutputItem(Buffer.from(value, 'base64'), mime) : vscode.NotebookCellOutputItem.text(value, mime));
  }
  return items;
}
