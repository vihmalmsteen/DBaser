import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, relative as relativePath, resolve as resolvePath } from 'node:path';
import * as vscode from 'vscode';
import type { ChartConfig } from '../core/charts';
import type { ConnectionManager } from '../core/connections';
import { fileFormatOf, writeFileFromDuck } from '../core/fileWrite';
import { onlyReformatted } from '../core/format';
import { num, t, tn } from '../core/i18n';
import { NODE_NAME, parseNotebook, resultToHtml, resultToText, serializeNotebook, type CellConnection, type NotebookCell, type NotebookFile } from '../core/notebook';
import {
  createdTables,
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
import { parseTableName, parseWriteCell, renamedTableText, type WriteSpec, WRITE_KEYS, WRITE_MODES, writeTable, type WriteMode, type WriteOutcome as WriteOutcomeOf, type WriteRequest as WriteRequestOf } from '../core/tableWrite';

type WriteHooks = Parameters<typeof writeTable>[3];
import type { CellHandlers, PythonKernel, TablePayload } from '../core/pythonKernel';
import { filtersIn, renderTemplate } from '../core/queryTemplate';
import { splitStatements } from '../core/sql';
import type { Driver, QueryResult } from '../core/types';
import { quoteIdent } from '../core/values';
import { isPipelineEngine } from '../drivers/duckdb';
import type { NotebookOutputs } from './notebookOutputs';
import { PipelineSession, pipelineMaxRows, toPayload, writtenKey, type LocalTable, type PythonHeld, type WrittenTable } from './pipeline';
import { describeEdit } from './resultEdit';
import type { QueryRunner } from './runner';
import { limitOf } from './rowLimit';

export const NOTEBOOK_TYPE = 'dbaser-notebook';
const CONTROLLER_PREFIX = 'dbaser-nb-';
/** O kernel "Local": as células sem conexão própria rodam no DuckDB do notebook. */
const LOCAL_CONTROLLER = 'dbaser-nb-local';
/** A célula de gravação: `from: nó`, `table: esquema.tabela`, `mode: append` — grava o nó numa tabela da conexão da célula. */
export const WRITE_LANGUAGE = 'dbaser-write';
/** O "id de conexão" das gravações em arquivo (o arquivo vai em `parts`, caminho absoluto). */
export const FILE_TARGET = 'file';
/** Linguagens que uma célula pode ter (a do kernel vem primeiro: é a das células novas). */
const ALL_LANGUAGES = ['sql', 'python', WRITE_LANGUAGE, 'javascript', 'dbaser-redis'];

interface Meta {
  connection?: CellConnection;
}

interface CellMeta {
  name?: string;
  connection?: CellConnection;
  /** O nome foi dado automaticamente (não vai para o arquivo; um `df_N` sem esta marca também conta como automático). */
  auto?: boolean;
  /** O que identifica a célula no arquivo (a que tem gráfico ou está num painel). */
  id?: string;
  /** Os gráficos feitos com o resultado dela. */
  charts?: ChartConfig[];
}

/** O kernel escolhido: o id de uma conexão ou `local`. */
type DefaultConnection = string | 'local' | undefined;

/** Onde uma célula roda. */
type Target =
  | { engine: 'python' }
  | { engine: 'local' }
  | { engine: 'remote'; connectionId: string }
  | { engine: 'write'; connectionId: string | 'local'; file?: string }
  | { engine: 'missing'; name: string };

/** A última execução de uma célula (o grafo mostra). */
interface RunInfo {
  state: RunState;
  seq?: number;
  /** O texto da célula quando rodou (mudou = editada desde então). */
  source?: string;
  rows?: number;
  more?: boolean;
}

/** Uma tabela do DuckDB do notebook, e de quem ela é. */
export interface LocalObject extends LocalTable {
  /**
   * `node`: resultado de uma célula; `object`: outro objeto que uma célula criou (CREATE numa Local, tabela do Python copiada para cá);
   * `saved`: de `dbaser.save`; `orphan`: nenhuma célula o produz (apagada, renomeada, SQL solto).
   */
  kind: 'node' | 'object' | 'saved' | 'orphan';
  cell?: vscode.NotebookCell;
  engine?: Engine;
  stale?: boolean;
  /** É a cópia de uma tabela que mora no Python. */
  fromPython?: boolean;
}

/** Uma tabela que mora numa variável do Python. */
export interface PythonObject extends PythonHeld {
  /** A célula que a criou ou alterou por último. */
  cellRef?: vscode.NotebookCell;
  /** É o nó dessa célula. */
  node: boolean;
  /** Há uma cópia atual no DuckDB do notebook. */
  copied: boolean;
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
  python: PythonObject[];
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

/** Um id que nenhuma célula do notebook usa. */
const newCellId = (nb: vscode.NotebookDocument): string => {
  const used = new Set(nb.getCells().map((c) => cellMeta(c).id));
  for (;;) {
    const id = randomUUID().slice(0, 8);
    if (!used.has(id)) return id;
  }
};

/** Uma célula como ela fica no arquivo. */
function cellOf(kind: vscode.NotebookCellKind, language: string, source: string, m: CellMeta): NotebookCell {
  const id = m.id ? { id: m.id } : {};
  if (kind === vscode.NotebookCellKind.Markup) return { type: 'markdown', language: 'markdown', ...id, source };
  return { type: 'code', language, ...id, source, ...(m.name ? { name: m.name } : {}), ...(m.connection ? { connection: m.connection } : {}), ...(m.charts?.length ? { charts: m.charts } : {}) };
}
const fileCell = (c: vscode.NotebookCell): NotebookCell => cellOf(c.kind, c.document.languageId, c.document.getText(), cellMeta(c));

const asList = (v: string | string[] | undefined): string[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

/** O nome do nó foi dado automaticamente (`df_N`) e a pessoa não o escolheu: a célula pode adotar o nome do objeto que criou. */
const isAutoName = (cell: vscode.NotebookCell): boolean => {
  const m = cellMeta(cell);
  return m.auto === true || (m.auto !== false && /^df_\d+$/.test(m.name ?? ''));
};

class DbnbSerializer implements vscode.NotebookSerializer {
  deserializeNotebook(content: Uint8Array): vscode.NotebookData {
    const file = parseNotebook(new TextDecoder().decode(content));
    const data = new vscode.NotebookData(
      file.cells.map((c) => {
        const cell = new vscode.NotebookCellData(c.type === 'markdown' ? vscode.NotebookCellKind.Markup : vscode.NotebookCellKind.Code, c.source, c.language);
        const meta: CellMeta = { ...(c.name ? { name: c.name } : {}), ...(c.connection ? { connection: c.connection } : {}), ...(c.id ? { id: c.id } : {}), ...(c.charts ? { charts: c.charts } : {}) };
        if (Object.keys(meta).length > 0) cell.metadata = meta;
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
      cells: data.cells.map((c) => cellOf(c.kind, c.languageId, c.value, (c.metadata ?? {}) as CellMeta)),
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
  /** Arquivos que uma célula de gravação (ou `dbaser.write`) acabou de gravar: as conexões de arquivos que os listam são relidas. */
  onFilesWritten?: (paths: string[]) => void;
  /** O grafo do pipeline de um notebook mudou (célula executou, foi editada, nó guardado...). */
  readonly onDidChangeGraph = this.graphChanged.event;
  /** Última execução de cada célula (pela uri do documento da célula). */
  private readonly runs = new Map<string, RunInfo>();
  private runSeq = 0;
  /** Os objetos que cada célula criou na última execução (pela uri do documento da célula): tabelas do Python, CREATE de uma célula Local. */
  private readonly cellObjects = new Map<string, string[]>();
  /** Células que, na última execução, criaram vários objetos e nenhum é o nó (a barra de status pede para escolher). */
  private readonly nodeless = new Map<string, boolean>();
  /** O número da tabela de trabalho de cada célula Python (o que ela mostra). */
  private readonly views = new Map<string, number>();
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
        // gráfico criado, mudado, desfeito...: a saída da célula acompanha
        if (e.notebook.notebookType === NOTEBOOK_TYPE) for (const c of e.cellChanges) if (c.metadata) outputs.sendCharts(c.cell.document.uri.toString(), cellMeta(c.cell).charts ?? []);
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
      vscode.commands.registerCommand('dbaser.notebook.pickNode', (arg?: vscode.Uri | vscode.NotebookCell) => this.pickNode(arg)),
      vscode.commands.registerCommand('dbaser.notebook.setCellConnection', (uri?: vscode.Uri) => this.setCellConnection(uri)),
      vscode.commands.registerCommand('dbaser.notebook.restartPython', (arg?: unknown) => this.restartPython(arg)),
    );
    outputs.onCharts = (cellUri, charts, applying) => this.saveCharts(cellUri, charts, applying);
    outputs.onSave = async (cellUri) => {
      await this.savingCharts.catch(() => undefined);
      await this.cellByUri(cellUri)?.notebook.save();
    };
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

  /** A tabela de trabalho onde fica o que a célula Python mostra (uma por célula, substituída a cada execução). */
  private viewTable(cell: vscode.NotebookCell): string {
    const key = cell.document.uri.toString();
    let n = this.views.get(key);
    if (n === undefined) {
      n = this.views.size + 1;
      this.views.set(key, n);
    }
    return `__dbaser_view_${n}`;
  }

  /** Os objetos que a célula criou na última execução (os do Python, só os que ainda existem lá: apagado ou Python reiniciado some). */
  objectsOfCell(cell: vscode.NotebookCell): string[] {
    const list = this.cellObjects.get(cell.document.uri.toString()) ?? [];
    if (cell.document.languageId !== 'python') return list;
    const session = this.sessions.get(cell.notebook.uri.toString());
    return session ? list.filter((o) => session.pythonObject(o)) : [];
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
  resolveSaved(saved: { id: string; name: string }): string | undefined {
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
      // gravar num arquivo não usa conexão: sai do DuckDB do notebook
      const file = parseWriteCell(cell.document.getText()).file;
      if (file) return { engine: 'write', connectionId: 'local', file: file.text };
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
        return { cell, target, name: cellMeta(cell).name, source: cell.document.getText(), engine, objects: this.objectsOfCell(cell) };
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

  private savingCharts: Promise<void> = Promise.resolve();
  /** Guarda os gráficos na célula, um pedido de cada vez. A célula ganha o id dela com o primeiro gráfico, e fica com ele: um painel pode apontar para ela. */
  private saveCharts(cellUri: string, charts: ChartConfig[], applying: () => void): Promise<void> {
    const save = async () => {
      applying();
      const cell = this.cellByUri(cellUri);
      if (!cell) return;
      const meta = cellMeta(cell);
      if (JSON.stringify(meta.charts ?? []) === JSON.stringify(charts)) return;
      await this.setCellMeta(cell, charts.length > 0 ? { charts, id: meta.id ?? newCellId(cell.notebook) } : { charts: undefined });
    };
    return (this.savingCharts = this.savingCharts.then(save, save));
  }

  /** O id da célula, para um painel apontar para ela (ganha um se ainda não tem). */
  async cellId(cell: vscode.NotebookCell): Promise<string> {
    await this.savingCharts.catch(() => undefined);
    const current = cellMeta(cell).id;
    if (current) return current;
    const id = newCellId(cell.notebook);
    await this.setCellMeta(cell, { id });
    return id;
  }

  /** O notebook deste arquivo, se estiver aberto. */
  openDocument(uri: vscode.Uri): vscode.NotebookDocument | undefined {
    return vscode.workspace.notebookDocuments.find((n) => n.notebookType === NOTEBOOK_TYPE && !n.isClosed && n.uri.toString() === uri.toString());
  }

  /** O notebook aberto como ele iria para o arquivo (com o que ainda não foi gravado). */
  fileOf(nb: vscode.NotebookDocument): NotebookFile {
    const connection = (nb.metadata as Meta | undefined)?.connection;
    return { ...(connection ? { connection } : {}), cells: nb.getCells().map(fileCell) };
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
    const session = this.sessions.get(nb.uri.toString());
    const tables = fixes.length > 0 ? [...(await this.localTableNames(nb)), ...(session?.pythonObjects().map((o) => o.name) ?? [])] : [];
    for (const fix of fixes) {
      fix[1] = nextNodeName([...taken, ...tables]);
      taken.push(fix[1]);
    }
    if (fixes.length > 0) {
      const edit = new vscode.WorkspaceEdit();
      edit.set(nb.uri, fixes.map(([c, name]) => vscode.NotebookEdit.updateCellMetadata(c.index, { ...c.metadata, name, auto: true })));
      await vscode.workspace.applyEdit(edit);
    }
    return fixes.find(([c]) => c === cell)?.[1] ?? cellMeta(cell).name;
  }

  /** Célula colada/duplicada traz o nome da original: perde o nome (ganha outro ao executar). O id é trocado por um novo; os gráficos ficam. */
  private async dropCopiedNames(e: vscode.NotebookDocumentChangeEvent): Promise<void> {
    if (e.notebook.notebookType !== NOTEBOOK_TYPE) return;
    const added = new Set(e.contentChanges.flatMap((c) => c.addedCells));
    if (added.size === 0) return;
    for (const cell of added) {
      const { name, id } = cellMeta(cell);
      const others = e.notebook.getCells().filter((c) => c !== cell && !added.has(c)).map(cellMeta);
      const patch: Partial<CellMeta> = {};
      if (name && others.some((m) => m.name?.toLowerCase() === name.toLowerCase())) patch.name = undefined;
      if (id && others.some((m) => m.id === id)) patch.id = newCellId(e.notebook);
      if (Object.keys(patch).length > 0) await this.setCellMeta(cell, patch);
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
    // um objeto da própria célula: é escolher ele como nó
    if (this.objectsOfCell(cell).some((o) => o.toLowerCase() === next.toLowerCase())) return undefined;
    const clash = (await this.localTableNames(cell.notebook)).find((n) => n.toLowerCase() === next.toLowerCase() && n.toLowerCase() !== current?.toLowerCase());
    if (clash) return t('There is already a table named "{0}" in the pipeline (Pipeline panel, Objects): delete or rename it first.', clash);
    const held = this.sessions.get(cell.notebook.uri.toString())?.pythonObject(next);
    return held && held.name.toLowerCase() !== current?.toLowerCase() ? t('There is already a Python table named "{0}" (Pipeline panel, Objects): delete or rename it first.', held.name) : undefined;
  }

  /**
   * Qual objeto da célula é o nó (barra de status): os que ela criou na última execução, com linhas × colunas, ou dar outro nome.
   * Sem objetos, vai direto para renomear.
   */
  async pickNode(arg?: vscode.Uri | vscode.NotebookCell): Promise<void> {
    const cell = this.cellFrom(arg);
    if (!cell) return;
    const objects = this.objectsOfCell(cell);
    if (objects.length === 0) return this.renameNode(cell);
    const session = this.sessions.get(cell.notebook.uri.toString());
    const current = cellMeta(cell).name?.toLowerCase();
    type Item = vscode.QuickPickItem & { value?: string };
    const tables = session ? await session.tables().catch(() => []) : [];
    const describe = (o: string): string => {
      const held = session?.pythonObject(o);
      const local = tables.find((tb) => tb.name.toLowerCase() === o.toLowerCase());
      const rows = held?.rows ?? local?.rows;
      const cols = held?.columns.length ?? local?.columns.length;
      return [held ? `Python ${held.kind}` : 'DuckDB', rows !== undefined ? tn('{1} row', '{1} rows', rows, num(rows)) : '', cols !== undefined ? tn('{0} column', '{0} columns', cols) : '']
        .filter(Boolean)
        .join(' · ');
    };
    const items: Item[] = [
      ...objects.map((o) => ({ label: `$(${o.toLowerCase() === current ? 'check' : 'symbol-variable'}) ${o}`, description: describe(o), value: o })),
      { label: '', kind: vscode.QuickPickItemKind.Separator },
      { label: `$(edit) ${t('Rename the node…')}` },
    ];
    const pick = await vscode.window.showQuickPick(items, { title: t('Which object of this cell enters the pipeline?') });
    if (!pick) return;
    if (pick.value === undefined) return this.renameNode(cell);
    if (pick.value.toLowerCase() === current) return;
    const others = this.otherNames(cell);
    const problem = nodeNameProblem(pick.value, others);
    if (problem) {
      void vscode.window.showWarningMessage(problem);
      return;
    }
    await this.adoptNode(cell, pick.value);
    this.statusChanged.fire();
    this.graphChanged.fire(cell.notebook);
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
    const next = name.trim();
    if (this.objectsOfCell(cell).some((o) => o.toLowerCase() === next.toLowerCase())) await this.adoptNode(cell, next);
    else await this.renameNodeTo(cell, next);
  }

  /** Renomeia o nó: o resultado guardado, o nome da célula e as citações nas outras células. */
  async renameNodeTo(cell: vscode.NotebookCell, next: string): Promise<void> {
    const current = cellMeta(cell).name;
    const session = this.sessions.get(cell.notebook.uri.toString());
    // o dado vai junto: a variável do Python (e a cópia no DuckDB) ou a tabela do DuckDB
    if (current && session?.pythonObject(current)) await session.renamePython(current, next);
    else if (current) await session?.rename(current, next);
    await this.renameReferences(cell, next);
  }

  /**
   * A célula passa a ter `next` como nó, que já existe (um objeto que ela criou): o dado não muda de nome, só a escolha. Na escolha de quem
   * olha (barra de status) e quando um nome automático adota o único objeto da célula.
   */
  async adoptNode(cell: vscode.NotebookCell, next: string): Promise<void> {
    const session = this.sessions.get(cell.notebook.uri.toString());
    const old = cellMeta(cell).name;
    // a cópia do nó antigo no DuckDB (de uma execução anterior) não é de mais ninguém: não fica sendo lida por engano
    if (old && old.toLowerCase() !== next.toLowerCase() && session?.has(old) && !session.pythonObject(old)) await session.drop(old);
    // um objeto de célula Local já está no DuckDB: passa a contar como nó guardado
    if (session && !session.pythonObject(next) && !session.has(next)) {
      const rows = await session.count(next);
      if (rows !== undefined) session.markStored(next, rows);
    }
    await this.renameReferences(cell, next);
    this.nodeless.delete(cell.document.uri.toString());
  }

  /** O nome do nó na célula (escolhido: deixa de ser automático) e, nas outras células, as citações do nome antigo, numa edição só. */
  private async renameReferences(cell: vscode.NotebookCell, next: string): Promise<void> {
    const current = cellMeta(cell).name;
    // o nome novo e, nas outras células, as citações do nome antigo (como "renomear símbolo"), numa edição só (um desfazer)
    const edit = new vscode.WorkspaceEdit();
    edit.set(cell.notebook.uri, [vscode.NotebookEdit.updateCellMetadata(cell.index, { ...cell.metadata, name: next, auto: false })]);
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

    const stored = meta.name && session?.available(meta.name);
    // notebook que não usa o pipeline: só o ícone (sem ruído), que explica e deixa dar um nome
    const pipeline = this.pipelineMode(nb, fallback);
    const objects = this.objectsOfCell(cell);
    const others = objects.filter((o) => o.toLowerCase() !== meta.name?.toLowerCase()).length;
    const choose = this.nodeless.get(cell.document.uri.toString()) === true;
    const name = new vscode.NotebookCellStatusBarItem(
      choose
        ? `$(question) ${tn('{0} object: choose the node', '{0} objects: choose the node', objects.length)}`
        : meta.name
          ? `$(symbol-variable) ${meta.name}${others > 0 ? ` +${others}` : ''}`
          : pipeline
            ? `$(symbol-variable) ${t('unnamed')}`
            : '$(symbol-variable)',
      vscode.NotebookCellStatusBarAlignment.Left,
    );
    name.command = { command: 'dbaser.notebook.pickNode', title: t('Node of the cell'), arguments: [cell.document.uri] };
    name.tooltip = meta.name
      ? `${t('Node {0}: the other cells use its result by this name.', meta.name)}${stored ? `\n${t('Result kept in the pipeline.')}` : ''}${
          others > 0 ? `\n${t('Other objects of this cell: {0}', objects.filter((o) => o.toLowerCase() !== meta.name?.toLowerCase()).join(', '))}` : ''
        }\n${t('Click to choose the node or rename it.')}`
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
              ? target.file
                ? `$(file) ${basename(target.file)}`
                : `$(cloud-upload) ${target.connectionId === 'local' ? t('Local') : (this.manager.get(target.connectionId)?.name ?? target.connectionId)}`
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
    const kind = target.engine === 'local' ? 'duckdb' : target.engine === 'remote' ? this.manager.get(target.connectionId)?.kind : undefined;
    const filters = kind ? filtersIn(cell.document.getText(), kind) : undefined;
    if (filters && filters.names.length > 0) {
      const item = new vscode.NotebookCellStatusBarItem(`$(filter) ${filters.names.join(', ')}`, vscode.NotebookCellStatusBarAlignment.Left);
      item.tooltip = `${t('Dashboard filters used in this query: {0}', filters.names.join(', '))}\n${t('Here in the notebook nothing is chosen: the parts between [[ and ]] are left out.')}`;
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
    const source = cell.document.getText();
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
    this.setRun(cell, { state: outcome.ok ? 'ok' : 'error', seq: ++this.runSeq, source, rows: outcome.rows, more: outcome.more });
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
      // uma tabela que mora no Python: a célula Python já a enxerga; a Local e a de gravação recebem uma cópia no DuckDB (se mudou)
      if (session.pythonObject(dep)) {
        if (me.engine !== 'python') await session.pull(dep);
        continue;
      }
      if (session.has(dep)) continue;
      const up = all.find((n) => n.name?.toLowerCase() === dep.toLowerCase());
      const runFirst = () => new Error(t('This cell uses {0}, which has no result yet: run that cell first (or Run All).', dep));
      if (!up || up.target.engine !== 'remote') throw runFirst();
      const connectionId = up.target.connectionId;
      // os filtros de painel que ela citar ficam de fora, como ao executá-la no notebook
      const source = renderTemplate(up.source, { kind: this.manager.get(connectionId)?.kind ?? '' });
      if (!this.runner.canRepeat(connectionId, source)) throw runFirst();
      const result = await this.runner.exclusive(connectionId, async (driver) => {
        const statements = splitStatements(source, driver.splitOptions);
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
    // célula Local: o nó pode ser uma tabela que ela cria (CREATE TABLE), em vez do último SELECT
    let created: string[] = [];
    let nodeTable: string | undefined;
    let adopt = false;
    let lastShown: QueryResult | undefined;
    try {
      // no notebook ninguém escolhe filtro de painel: os trechos `[[ ]]` saem, e a célula roda inteira
      const source = renderTemplate(cell.document.getText(), { kind: local ? 'duckdb' : (config?.kind ?? '') });
      if (local) outputs.push(...(await this.loadDependencies(cell, all, session!)));
      await this.runner.exclusive(connectionId, async (driver) => {
        const statements = splitStatements(source, driver.splitOptions);
        if (statements.length === 0) throw new Error(t('The cell is empty.'));
        if (local && isPipelineEngine(driver)) await session!.configure(driver);
        if (local) {
          created = createdTables(statements.map((st) => st.text));
          nodeTable = created.find((c) => c.toLowerCase() === name?.toLowerCase());
          if (!nodeTable && isAutoName(cell) && created.length === 1) {
            nodeTable = created[0];
            adopt = true;
          }
        }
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
              if (local && name && !nodeTable && last && isMaterializable(text)) {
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
            // os gráficos são do resultado da célula: o do último comando
            const charts = last ? (cellMeta(cell).charts ?? []) : undefined;
            const grid = this.outputs.create({ cell, connectionId, title, sql: shownSql, result: shown, limit, edit, editNote, relations, charts });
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
      } else if (nodeTable) {
        session!.markStored(nodeTable, await session!.count(nodeTable));
      } else if (name && session?.has(name)) {
        await session.drop(name); // a célula não devolveu tabela desta vez (ou não é mais usada): o resultado antigo não vale
      }
    } catch (e) {
      ok = false;
      outputs.push(errorOutput(e));
    }
    if (local && ok) {
      const key = cell.document.uri.toString();
      this.cellObjects.set(key, created);
      this.nodeless.set(key, !nodeTable && !materialized && created.length > 1);
      if (adopt && nodeTable) await this.adoptNode(cell, nodeTable);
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
    const limit = limitOf('maxRows');
    const key = cell.document.uri.toString();
    let result;
    try {
      result = await kernel.execute({ code: cell.document.getText(), name, auto: isAutoName(cell), preview: limit.rows, taken: this.otherNames(cell), nodes: session.versions(name) }, handlers);
    } finally {
      interrupt.dispose();
    }
    await queue;
    // os objetos da célula (tabelas que ela criou ou alterou) moram no Python: só vão para o DuckDB quando outra célula precisar
    if (result.objects) {
      session.setPythonObjects(key, result.objects);
      this.cellObjects.set(key, result.objects.map((o) => o.name));
    }
    const node = result.node?.name;
    // nome automático e uma tabela só: o nó passa a se chamar como ela (e as citações do nome antigo nas outras células também)
    if (result.node?.adopted && node && node !== name && !nodeNameProblem(node, this.otherNames(cell))) await this.adoptNode(cell, node);
    // a célula não produziu o nó desta vez: uma cópia antiga dele no DuckDB não pode ser lida como se fosse atual
    if (!node && session.has(name) && !session.pythonObject(name)) await session.drop(name);
    this.nodeless.set(key, !node && (result.objects?.length ?? 0) > 1);
    if (result.preview) {
      // o que a célula mostra (amostra da última expressão): numa tabela de trabalho, para a grade ter páginas, ordenar e exportar
      try {
        const view = this.viewTable(cell);
        await session.storeView(view, result.preview);
        const read = await session.read(view, limit.rows);
        const total = result.previewTotal ?? read.rowCount;
        const shown: QueryResult = { ...read, truncated: total > read.rowCount };
        const sql = `SELECT * FROM ${quoteIdent(view)}`;
        const maxRows = vscode.workspace.getConfiguration('dbaser').get<number>('notebookRows', 200);
        const grid = this.outputs.create({ cell, connectionId: session.localId, title: `Python · ${node ?? name}`, sql, result: shown, limit, charts: cellMeta(cell).charts ?? [] });
        await exec.appendOutput(
          new vscode.NotebookCellOutput([
            grid,
            vscode.NotebookCellOutputItem.text(resultToHtml(shown, { maxRows }), 'text/html'),
            vscode.NotebookCellOutputItem.text(resultToText(shown, maxRows), 'text/plain'),
          ]),
        );
      } catch (e) {
        await exec.appendOutput(errorOutput(e));
        return { ok: false };
      }
    }
    if (!result.ok && result.error) {
      await exec.appendOutput(new vscode.NotebookCellOutput([vscode.NotebookCellOutputItem.error({ name: result.error.name, message: result.error.message, stack: result.error.traceback })]));
    }
    return { ok: result.ok, rows: node ? session.pythonObject(node)?.rows : undefined };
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
    if (spec.file) return this.writeFileCell(cell, session, spec, notes, exec);
    const connectionId = to === 'local' ? session.localId : to;
    // uma conexão de arquivos: `table:` é um dos arquivos que ela lista
    if (this.manager.get(connectionId)?.kind === 'files') {
      const text = spec.table!.parts.join('.');
      return this.writeFileCell(cell, session, spec, notes, exec, { path: this.filesConnectionPath(connectionId, text), text });
    }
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

  /** Numa conexão de arquivos como destino, `table:` é um dos arquivos que ela lista (pelo nome, com ou sem extensão). */
  filesConnectionPath(connectionId: string, name: string): string {
    const config = this.manager.get(connectionId);
    const files = config ? asList(config.options.files) : [];
    const want = name.toLowerCase();
    const hit = files.find((f) => basename(f).toLowerCase() === want || basename(f, extname(f)).toLowerCase() === want);
    if (!hit) {
      throw new Error(
        t('Connection {0} lists {1}: in "table:" use one of these files (or "file:" for another file).', config?.name ?? connectionId, files.map((f) => basename(f)).join(', ') || '—'),
      );
    }
    return hit;
  }

  /** Um arquivo foi renomeado (aba Objetos): as conexões de arquivos que o listavam passam a listar o nome novo. */
  async renameInFilesConnections(oldPath: string, newPath: string): Promise<void> {
    const same = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
    for (const c of this.manager.list()) {
      if (c.kind !== 'files') continue;
      const files = asList(c.options.files);
      if (!files.some((f) => same(f, oldPath))) continue;
      await this.manager.update(c.id, { options: { ...c.options, files: files.map((f) => (same(f, oldPath) ? newPath : f)) } });
    }
  }

  /** Caminho do arquivo de uma célula de gravação: relativo à pasta do notebook (sem pasta — notebook não salvo — só absoluto). */
  private filePath(session: PipelineSession, text: string): string {
    if (isAbsolute(text)) return text;
    const base = session.baseDir;
    if (!base) throw new Error(t('Save the notebook first, or use an absolute path: a relative path is relative to the notebook folder ({0}).', text));
    return resolvePath(base, text);
  }

  /** O nó vai para um arquivo (CSV, Parquet, Excel, JSON), saindo do DuckDB do notebook. */
  private async writeFileCell(
    cell: vscode.NotebookCell,
    session: PipelineSession,
    spec: WriteSpec,
    notes: vscode.NotebookCellOutput[],
    exec: vscode.NotebookCellExecution,
    target?: { path: string; text: string },
  ): Promise<CellOutcome> {
    const from = spec.from!.value;
    if (!session.has(from)) throw new Error(t('There is no result named "{0}" in the pipeline: run that cell first.', from));
    const path = target?.path ?? this.filePath(session, spec.file!.text);
    const text = target?.text ?? spec.file!.text;
    const started = Date.now();
    const title = `${from} → ${text}`;
    await exec.replaceOutput([...notes, new vscode.NotebookCellOutput([this.outputs.running({ cell, title, startedAt: started, sql: `COPY ${quoteIdent(from)} TO '${text}'` })])]);
    const out = await session.withEngine((e) =>
      writeFileFromDuck(e, { source: from, path, mode: spec.mode, ...(spec.delimiter !== undefined ? { delimiter: spec.delimiter } : {}), ...(spec.header !== undefined ? { header: spec.header } : {}), ...(spec.sheet ? { sheet: spec.sheet } : {}) }),
    );
    session.recordWrite({ connectionId: FILE_TARGET, parts: [path], text, rows: out.rows, action: out.action, at: Date.now(), from });
    this.onFilesWritten?.([path]);
    this.outputs.stopRunning(cell);
    const rows = tn('{1} row', '{1} rows', out.rows, num(out.rows));
    const action = out.action === 'created' ? t('file created') : out.action === 'overwritten' ? t('file overwritten') : t('rows appended');
    await exec.replaceOutput([...notes, textOutput(t('{0} written to {1}: {2} ({3}, {4} ms).', from, text, rows, action, Date.now() - started))]);
    return { ok: true, rows: out.rows };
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
    // para onde: um arquivo, ou uma tabela de uma conexão
    type Item = vscode.QuickPickItem & { value: 'file' | { id: string; name: string } };
    const items: Item[] = [
      { label: `$(file) ${t('File')}`, description: 'CSV, Parquet, Excel, JSON', detail: t('Relative to the notebook folder; a Files connection that lists it shows it when written.'), value: 'file' },
      { label: '', kind: vscode.QuickPickItemKind.Separator, value: 'file' },
      ...this.manager.list().map((c) => ({ label: `$(database) ${c.name}`, description: this.manager.factoryFor(c.kind)?.label ?? c.kind, value: { id: c.id, name: c.name } }) satisfies Item),
    ];
    const pick = await vscode.window.showQuickPick(items, { title: t('Write {0} where?', from) });
    if (!pick) return;
    let lines: string[];
    let metadata: CellMeta | undefined;
    if (pick.value === 'file') {
      const base = nb.uri.scheme === 'file' ? dirname(nb.uri.fsPath) : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      const uri = await vscode.window.showSaveDialog({
        title: t('File to write {0} to', from),
        ...(base ? { defaultUri: vscode.Uri.file(resolvePath(base, `${from}.parquet`)) } : {}),
        filters: { Parquet: ['parquet'], CSV: ['csv', 'tsv'], Excel: ['xlsx'], JSON: ['json', 'jsonl'] },
        saveLabel: t('Choose'),
      });
      if (!uri) return;
      // dentro da pasta do notebook: caminho relativo (o notebook leva o pipeline junto para outra máquina)
      const rel = base ? relativePath(base, uri.fsPath) : '';
      const text = base && rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel.replace(/\\/g, '/') : uri.fsPath;
      const format = fileFormatOf(uri.fsPath);
      lines = [
        `# ${t('Writes a node into a file (relative to the notebook folder).')}`,
        `from: ${from}`,
        `file: ${/[#\s'"]/.test(text) ? `"${text}"` : text}`,
        'mode: overwrite  # overwrite | append | create',
        ...(format === 'csv' ? ['# delimiter: ;', '# header: true'] : format === 'xlsx' ? ['# sheet: Dados'] : []),
      ];
    } else {
      lines = [`# ${t("Writes a node into a table of this cell's connection (status bar).")}`, `from: ${from}`, `table: ${t('new_table')}`, 'mode: append  # append | overwrite | create'];
      metadata = { connection: pick.value };
    }
    const data = new vscode.NotebookCellData(vscode.NotebookCellKind.Code, [...lines, ''].join('\n'), WRITE_LANGUAGE);
    if (metadata) data.metadata = metadata;
    const edit = new vscode.WorkspaceEdit();
    edit.set(nb.uri, [vscode.NotebookEdit.insertCells(index, [data])]);
    await vscode.workspace.applyEdit(edit);
    if (editor?.notebook === nb) {
      editor.selection = new vscode.NotebookRange(index, index + 1);
      editor.revealRange(editor.selection, vscode.NotebookEditorRevealType.InCenterIfOutsideViewport);
    }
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
            : n.target.engine === 'write' && n.target.file
              ? t('file')
              : n.target.engine === 'remote' || n.target.engine === 'write'
              ? n.target.connectionId === 'local'
                ? t('Local')
                : (this.manager.get(n.target.connectionId)?.name ?? n.target.connectionId)
              : t('no connection');
      const stored = n.name !== undefined && session?.available(n.name) === true;
      const rows = (n.name !== undefined ? (session?.pythonObject(n.name)?.rows ?? session?.rowsOf(n.name)) : undefined) ?? run?.rows;
      return {
        id: n.cell.document.uri.toString(),
        index: n.cell.index,
        ...(n.name ? { name: n.name } : {}),
        engine: n.engine,
        source: n.source,
        objects: n.objects ?? [],
        where,
        state: run?.state ?? 'idle',
        ...(run?.seq !== undefined ? { seq: run.seq } : {}),
        edited: run?.source !== undefined && !this.sameCode(n.cell, n.target, run.source),
        ...(rows !== undefined ? { rows } : {}),
        ...(run?.more && !stored ? { more: true } : {}),
        stored,
      };
    });
    return buildGraph(cells);
  }

  /** A célula ainda é a que rodou? Formatar o SQL não muda o que ela faz, então não a deixa desatualizada. */
  private sameCode(cell: vscode.NotebookCell, target: Target, ran: string): boolean {
    const now = cell.document.getText();
    if (now === ran || cell.document.languageId !== 'sql') return now === ran;
    return onlyReformatted(ran, now, (target.engine === 'remote' && this.manager.get(target.connectionId)?.kind) || 'duckdb');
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
    const cellOf = (uri: string) => nodes.find((n) => n.cell.document.uri.toString() === uri)?.cell;
    for (const tb of session ? await session.tables().catch(() => []) : []) {
      const lower = tb.name.toLowerCase();
      const owner = nodes.find((n) => n.name?.toLowerCase() === lower && n.engine !== 'write');
      const node = owner ? graph.nodes.find((g) => g.id === owner.cell.document.uri.toString()) : undefined;
      const held = session!.pythonObject(tb.name);
      // de quem é: o nó de uma célula; um objeto que uma célula criou (CREATE numa Local; uma tabela do Python copiada para cá)
      const creator = owner ? undefined : held ? cellOf(held.cell) : nodes.find((n) => n.objects?.some((o) => o.toLowerCase() === lower))?.cell;
      local.push({
        ...tb,
        kind: owner ? 'node' : creator ? 'object' : session!.isSaved(tb.name) ? 'saved' : 'orphan',
        ...(owner ? { cell: owner.cell, engine: owner.engine, stale: node?.stale === true } : creator ? { cell: creator } : {}),
        ...(held ? { fromPython: true } : {}),
      });
    }
    const python: PythonObject[] = (session?.pythonObjects() ?? []).map((o) => {
      // de quem é: da célula cujo nó tem esse nome (mesmo que outra célula o tenha alterado depois); senão, de quem mexeu por último
      const nodeCell = nodes.find((n) => n.name?.toLowerCase() === o.name.toLowerCase() && n.engine === 'python')?.cell;
      const cell = nodeCell ?? cellOf(o.cell);
      return { ...o, ...(cell ? { cellRef: cell } : {}), node: !!nodeCell, copied: o.pulled === o.version && session!.has(o.name) };
    });
    const written = new Map<string, WrittenObject>();
    for (const n of nodes) {
      if (n.target.engine === 'write' && n.target.file && session) {
        // célula de gravação num arquivo: o arquivo (caminho absoluto) é o "objeto gravado"
        let path: string | undefined;
        try {
          path = this.filePath(session, n.target.file);
        } catch {
          path = undefined;
        }
        if (!path) continue;
        const spec = parseWriteCell(n.source);
        written.set(writtenKey(FILE_TARGET, [path]), {
          connectionId: FILE_TARGET,
          connectionName: t('file'),
          kind: FILE_TARGET,
          parts: [path],
          text: n.target.file,
          cell: n.cell,
          ...(spec.from ? { from: spec.from.value } : {}),
        });
        continue;
      }
      if (n.target.engine !== 'write' || n.target.connectionId === 'local') continue;
      const spec = parseWriteCell(n.source);
      if (!spec.table) continue;
      const connectionId = n.target.connectionId;
      if (this.manager.get(connectionId)?.kind === 'files') {
        // conexão de arquivos: o objeto gravado é o arquivo dela
        let path: string | undefined;
        try {
          path = this.filesConnectionPath(connectionId, spec.table.parts.join('.'));
        } catch {
          path = undefined;
        }
        if (path) {
          written.set(writtenKey(FILE_TARGET, [path]), {
            connectionId: FILE_TARGET,
            connectionName: t('file'),
            kind: FILE_TARGET,
            parts: [path],
            text: spec.table.text,
            cell: n.cell,
            ...(spec.from ? { from: spec.from.value } : {}),
          });
        }
        continue;
      }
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
        connectionName: w.connectionId === FILE_TARGET ? t('file') : (this.manager.get(w.connectionId)?.name ?? w.connectionId),
        kind: w.connectionId === FILE_TARGET ? FILE_TARGET : (this.manager.get(w.connectionId)?.kind ?? ''),
        ...(known?.cell ? { cell: known.cell, text: known.text } : {}),
      });
    }
    return { notebook: nb, localId: session?.localId, local, python, written: [...written.values()] };
  }

  /** Depois de renomear um arquivo gravado: as células de gravação que apontavam para ele passam a apontar para o nome novo. */
  async retargetWriteFiles(nb: vscode.NotebookDocument, oldPath: string, newName: string): Promise<number> {
    const session = this.sessions.get(nb.uri.toString());
    if (!session) return 0;
    const same = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
    const edit = new vscode.WorkspaceEdit();
    let changed = 0;
    for (const n of this.nodes(nb, this.defaultOf(nb))) {
      if (n.target.engine !== 'write') continue;
      if (!n.target.file && this.manager.get(n.target.connectionId)?.kind === 'files') {
        // `table:` numa conexão de arquivos: o nome novo (com extensão se estava com extensão)
        const spec = parseWriteCell(n.source);
        const name = spec.table?.parts.join('.') ?? '';
        let path: string;
        try {
          path = this.filesConnectionPath(n.target.connectionId, name);
        } catch {
          continue;
        }
        if (!same(path, oldPath) || !spec.table) continue;
        const withExt = extname(name) !== '';
        const value = withExt ? newName : basename(newName, extname(newName));
        const doc = n.cell.document;
        edit.replace(doc.uri, new vscode.Range(doc.positionAt(spec.table.start), doc.positionAt(spec.table.end)), /^[\w.]+$/.test(value) ? value : `"${value}"`);
        changed++;
        continue;
      }
      if (!n.target.file) continue;
      let path: string;
      try {
        path = this.filePath(session, n.target.file);
      } catch {
        continue;
      }
      if (!same(path, oldPath)) continue;
      const spec = parseWriteCell(n.source);
      const slash = Math.max(spec.file!.text.lastIndexOf('/'), spec.file!.text.lastIndexOf('\\'));
      const next = spec.file!.text.slice(0, slash + 1) + newName;
      const quoted = n.source[spec.file!.start - 1] === '"' || n.source[spec.file!.start - 1] === "'";
      const doc = n.cell.document;
      edit.replace(doc.uri, new vscode.Range(doc.positionAt(spec.file!.start), doc.positionAt(spec.file!.end)), !quoted && /[\s#'"]/.test(next) ? `"${next}"` : next);
      changed++;
    }
    if (changed > 0) await vscode.workspace.applyEdit(edit);
    return changed;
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
        // as tabelas do Python que a consulta cita vieram junto: vão para o DuckDB do notebook antes (menos um nome que é nó do SQL)
        const fromPython = params.tables && typeof params.tables === 'object' ? (params.tables as Record<string, TablePayload>) : {};
        const nb = vscode.workspace.notebookDocuments.find((n) => this.sessions.get(n.uri.toString()) === session);
        const sqlNodes = new Set(nb ? this.nodes(nb, this.defaultOf(nb)).filter((n) => n.engine !== 'python' && n.name).map((n) => n.name!.toLowerCase()) : []);
        for (const [table, payload] of Object.entries(fromPython)) {
          if (!NODE_NAME.test(table) || sqlNodes.has(table.toLowerCase())) continue;
          await session.storePayload(table, payload);
          const held = session.pythonObject(table);
          if (held) held.pulled = held.version;
        }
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
        if (typeof params.file === 'string') {
          const mode = String(params.mode ?? 'overwrite').toLowerCase() as WriteMode;
          if (!WRITE_MODES.includes(mode)) throw new Error(t('"mode" must be append, overwrite or create: {0}', mode));
          if (!fileFormatOf(params.file)) throw new Error(t('"file" must be a .csv, .tsv, .parquet, .xlsx, .json or .jsonl file: {0}', params.file));
          const path = this.filePath(session, params.file);
          let source = typeof params.node === 'string' ? params.node : '';
          const temp = source === '';
          if (temp) {
            source = `__dbaser_write_${Date.now()}`;
            await session.storeView(source, params.table as never);
          } else await session.pull(source);
          try {
            const out = await session.withEngine((e) => writeFileFromDuck(e, { source, path, mode }));
            session.recordWrite({ connectionId: FILE_TARGET, parts: [path], text: params.file, rows: out.rows, action: out.action, at: Date.now(), ...(temp ? {} : { from: source }) });
            this.onFilesWritten?.([path]);
            return { file: path, rows: out.rows, action: out.action };
          } finally {
            if (temp) await session.withEngine((e) => e.dropTable(source));
          }
        }
        const parts = parseTableName(String(params.target ?? ''));
        if (!parts) throw new Error(t('"table" must be a table name, like schema.table: {0}', String(params.target ?? '')));
        const mode = String(params.mode ?? 'append').toLowerCase() as WriteMode;
        if (!WRITE_MODES.includes(mode)) throw new Error(t('"mode" must be append, overwrite or create: {0}', mode));
        const wanted = String(params.connection ?? '');
        const config = this.manager.get(wanted) ?? this.manager.list().find((c) => c.name.toLowerCase() === wanted.toLowerCase());
        if (!config) throw new Error(t('Connection not found: {0}', wanted));
        if (config.kind === 'files') {
          // conexão de arquivos: grava no arquivo dela que tem esse nome
          const path = this.filesConnectionPath(config.id, parts.join('.'));
          let source = typeof params.node === 'string' ? params.node : '';
          const temp = source === '';
          if (temp) {
            source = `__dbaser_write_${Date.now()}`;
            await session.storeView(source, params.table as never);
          } else await session.pull(source);
          try {
            const out = await session.withEngine((e) => writeFileFromDuck(e, { source, path, mode }));
            session.recordWrite({ connectionId: FILE_TARGET, parts: [path], text: parts.join('.'), rows: out.rows, action: out.action, at: Date.now(), ...(temp ? {} : { from: source }) });
            this.onFilesWritten?.([path]);
            return { file: path, rows: out.rows, action: out.action };
          } finally {
            if (temp) await session.withEngine((e) => e.dropTable(source));
          }
        }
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
