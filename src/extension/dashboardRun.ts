import { createHash } from 'node:crypto';
import { basename, isAbsolute } from 'node:path';
import * as vscode from 'vscode';
import type { ChartConfig } from '../core/charts';
import type { ConnectionManager } from '../core/connections';
import { MAX_OPTIONS, optionsOf, type DashboardFile, type FilterOption } from '../core/dashboard';
import { accessOf, approvalOf, choosesSchema, neutralText, NotebookPlan, type Access, type CellPlace, type Denied, type PlanCell } from '../core/dashboardPlan';
import { databricksLiteral } from '../core/dialects';
import { t } from '../core/i18n';
import { NODE_NAME, parseNotebook, type NotebookCell, type NotebookFile } from '../core/notebook';
import { createdTables, expandWorkspace, firstRows, isMaterializable, materializeSql, producerOf, sourcesOf } from '../core/pipeline';
import type { PythonKernel, TablePayload } from '../core/pythonKernel';
import { filtersIn, renderTemplate, type FilterValue, type FilterValues } from '../core/queryTemplate';
import type { RowLimit } from '../core/rowLimit';
import { splitStatements } from '../core/sql';
import type { Driver, JsonValue, QueryResult } from '../core/types';
import { quoteIdent } from '../core/values';
import type { NotebookSupport } from './notebook';
import { PipelineSession, pipelineMaxRows, toPayload } from './pipeline';
import { cellLimit } from './rowLimit';
import type { QueryRunner } from './runner';

/** Sessões paralelas por conexão: as consultas de um painel não esperam umas às outras, nem ocupam a sessão que a pessoa usa. */
const LANES = 3;
const lane = (n: number) => `dashboard-${n}`;
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** As sessões paralelas dos painéis: até `LANES` por conexão, uma consulta por vez em cada, divididas entre todos os painéis abertos. */
export class DashboardLanes {
  private readonly busy = new Map<string, Set<number>>();
  private readonly waiting = new Map<string, (() => void)[]>();
  /** O modo só leitura de cada sessão, nos bancos em que ele é da sessão, para não repetir o comando a cada consulta. */
  private readonly readOnly = new WeakMap<Driver, boolean>();

  constructor(private readonly manager: ConnectionManager, private readonly runner: QueryRunner) {}

  async use<T>(connectionId: string, readOnly: boolean, fn: (driver: Driver, spoil: () => void) => Promise<T>): Promise<T> {
    // o DuckDB não abre o arquivo duas vezes: usa a sessão do editor, na vez dela
    if (this.manager.singleSession(connectionId)) return this.runner.exclusiveWhenFree(connectionId, (d) => fn(d, () => undefined));
    const busy = this.busy.get(connectionId) ?? new Set<number>();
    this.busy.set(connectionId, busy);
    while (busy.size >= LANES) await new Promise<void>((go) => this.waiting.set(connectionId, [...(this.waiting.get(connectionId) ?? []), go]));
    const n = Array.from({ length: LANES }, (_, i) => i + 1).find((i) => !busy.has(i))!;
    busy.add(n);
    let spoiled = false;
    try {
      const driver = await this.manager.driver(connectionId, lane(n));
      const guard = this.manager.factoryFor(this.manager.get(connectionId)?.kind ?? '')?.readOnlySession;
      if (guard && this.readOnly.get(driver) !== readOnly) {
        await driver.execute(readOnly ? guard.on : guard.off);
        this.readOnly.set(driver, readOnly);
      }
      const run = () => fn(driver, () => (spoiled = true));
      return await (readOnly && driver.readOnlyTransaction ? driver.readOnlyTransaction(run) : run());
    } finally {
      // a sessão mudou de banco ou de esquema: a próxima consulta começa numa nova
      if (spoiled) await this.manager.closeLane(lane(n), connectionId).catch(() => undefined);
      busy.delete(n);
      this.waiting.get(connectionId)?.shift()?.();
    }
  }

  /** Fecha todas (não há mais painel aberto). */
  async close(): Promise<void> {
    await Promise.all(Array.from({ length: LANES }, (_, i) => this.manager.closeLane(lane(i + 1))));
  }
}

export type CellState =
  | 'idle' | 'queued' | 'running' | 'ok' | 'error'
  /** Espera a pessoa autorizar (Python, arquivos do computador...). */
  | 'ask'
  /** O painel não executa (grava alguma coisa). */
  | 'refused'
  /** Um filtro que a consulta exige, ou que é obrigatório no painel, ainda não tem valor. */
  | 'waiting';

/** O resultado que está na tela de quem mostra a célula. */
export interface Shown {
  result: QueryResult;
  /** De onde ele veio, para exportar tudo de novo sem o corte de linhas. */
  source: { connectionId: string; sql: string };
  limit: RowLimit;
  digest: string;
}

export interface CellRun {
  state: CellState;
  message?: string;
  /** Quando terminou, e quanto levou (ms). */
  at?: number;
  ms?: number;
  shown?: Shown;
  /** O que está na tela é de outra escolha dos filtros. */
  outdated?: boolean;
  /** Linhas para as opções de um filtro (podem ser mais que as da tela). */
  full?: Pick<QueryResult, 'columns' | 'rows'>;
}

/** As linhas de onde saem as opções de um filtro: as guardadas para isso ou, se nada foi cortado, as da tela. */
const optionRows = (run: CellRun | undefined): Pick<QueryResult, 'columns' | 'rows'> | undefined => run?.full ?? (run?.shown && !run.shown.result.truncated ? run.shown.result : undefined);

interface Task {
  cancelled: boolean;
  cancel?: () => unknown;
}

/** Um notebook que o painel usa. */
interface Book {
  readonly path: string;
  readonly uri: vscode.Uri;
  /** Por que não dá para ler, e se é porque o arquivo não está lá. */
  problem?: string;
  absent?: boolean;
  /** O que é executado: muda quando o notebook é salvo ou a pessoa atualiza o painel, e não a cada tecla. */
  file?: NotebookFile;
  plan?: NotebookPlan;
  /** O que é mostrado (gráficos, textos, nomes): acompanha o notebook aberto. */
  live?: NotebookFile;
  session?: PipelineSession;
  /** O DuckDB e o Python do notebook fazem uma coisa por vez. */
  turn: Promise<unknown>;
  readonly cells: Map<string, CellRun>;
}

export interface CellInfo {
  problem?: string;
  /** O arquivo do notebook não está onde o painel diz. */
  absent?: boolean;
  /** `Vendas.dbnb`. */
  notebook: string;
  name?: string;
  language?: string;
  charts?: ChartConfig[];
  /** Células de texto. */
  text?: string;
  /** Os filtros que mudam o resultado dela. */
  filters: string[];
}

export interface RunDeps {
  manager: ConnectionManager;
  runner: QueryRunner;
  notebooks: NotebookSupport;
  lanes: DashboardLanes;
  extensionPath: string;
  approved(hash: string): boolean;
}

const SEP = '\u0000';
export const cellId = (notebook: string, cell: string): string => `${notebook}${SEP}${cell}`;
const splitId = (id: string): [string, string] => id.split(SEP) as [string, string];

/** O endereço de um notebook citado num painel (relativo à pasta dele). */
export function notebookUri(dashboard: vscode.Uri, path: string): vscode.Uri {
  return isAbsolute(path) || /^[A-Za-z]:\//.test(path) ? vscode.Uri.file(path) : vscode.Uri.joinPath(dashboard, '..', path);
}

/**
 * Executa as células que um painel mostra, sem precisar do notebook aberto: cada notebook tem aqui o seu DuckDB e o seu Python, separados dos
 * da pessoa. Cada célula roda uma vez por atualização, mesmo que vários cartões a usem; as que não dependem umas das outras, ao mesmo tempo.
 */
export class DashboardRun implements vscode.Disposable {
  private readonly books = new Map<string, Book>();
  /** As que faltam executar, e as que estão executando. */
  private readonly due = new Set<string>();
  private readonly running = new Map<string, Task>();
  /** Células que rodam só para o formulário de filtros saber as colunas delas, e quem espera por cada uma. */
  private readonly probing = new Set<string>();
  private readonly probes = new Map<string, () => void>();
  /** Células de que alguém pediu todas as linhas num cartão (tabela dinâmica): vale enquanto o painel está aberto. */
  private readonly whole = new Set<string>();
  /** As células autorizadas que rodam fora do modo só leitura (`approvalOf`). */
  private readonly writable = new Set<string>();
  private disposed = false;
  private idle: (() => void)[] = [];
  private dash: DashboardFile = { cards: [], filters: [] };
  private selected: ReadonlyMap<string, readonly JsonValue[]> = new Map();
  /** Uma célula mudou de estado ou de resultado. */
  onChange?: (id: string) => void;
  /** Não falta mais nada para executar. */
  onIdle?: () => void;

  constructor(private readonly dashboard: vscode.Uri, private readonly deps: RunDeps) {}

  get busy(): boolean {
    return this.due.size > 0 || this.running.size > 0;
  }

  /** Quando terminar o que está na fila (testes). */
  settled(): Promise<void> {
    return this.busy ? new Promise((resolve) => this.idle.push(resolve)) : Promise.resolve();
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.probes.forEach((done) => done());
    for (const b of this.books.values()) void b.session?.dispose();
    this.books.clear();
  }

  // ---- os notebooks ----

  private async read({ uri, path }: Book): Promise<{ file: NotebookFile } | { problem: string; absent?: boolean }> {
    const open = this.deps.notebooks.openDocument(uri);
    if (open) return { file: this.deps.notebooks.fileOf(open) };
    try {
      return { file: parseNotebook(new TextDecoder().decode(await vscode.workspace.fs.readFile(uri))) };
    } catch (e) {
      if (e instanceof vscode.FileSystemError) return { problem: t('The notebook {0} was not found.', path), absent: true };
      return { problem: `${basename(uri.path)}: ${errorText(e)}` };
    }
  }

  private place(cell: NotebookCell, file: NotebookFile): CellPlace {
    if (cell.language === 'python') return { engine: 'python', kind: 'python' };
    if (cell.language === 'dbaser-write') return { engine: 'write', kind: '' };
    const to = cell.connection ?? file.connection;
    if (to === 'local') return { engine: 'local', kind: 'duckdb' };
    const id = to && this.deps.notebooks.resolveSaved(to);
    const config = id ? this.deps.manager.get(id) : undefined;
    return config ? { engine: 'remote', kind: config.kind, connectionId: config.id } : { engine: 'remote', kind: '', missing: to?.name ?? '' };
  }

  /** Passa a usar o arquivo do painel como está agora (cartões, filtros, escolhas), lendo os notebooks que ele ainda não usava. */
  async use(dash: DashboardFile, selected: ReadonlyMap<string, readonly JsonValue[]>): Promise<void> {
    this.dash = dash;
    this.selected = selected;
    const wanted = new Set([...dash.cards.map((c) => c.notebook), ...dash.filters.flatMap((f) => (f.from ? [f.from.notebook] : []))]);
    for (const [path, b] of this.books) {
      if (wanted.has(path)) continue;
      this.books.delete(path);
      this.forget((id) => splitId(id)[0] === path);
      void b.session?.dispose();
    }
    await Promise.all([...wanted].filter((p) => !this.books.has(p)).map((p) => this.book(p)));
  }

  private async book(path: string): Promise<Book> {
    const known = this.books.get(path);
    if (known) return known;
    const book: Book = { path, uri: notebookUri(this.dashboard, path), cells: new Map(), turn: Promise.resolve() };
    this.books.set(path, book);
    await this.load(book);
    return book;
  }

  private async load(book: Book): Promise<void> {
    const got = await this.read(book);
    book.absent = 'problem' in got && got.absent;
    if ('problem' in got) {
      book.problem = got.problem;
      book.file = book.plan = book.live = undefined;
      return;
    }
    book.problem = undefined;
    book.file = book.live = got.file;
    book.plan = new NotebookPlan(got.file, (c) => this.place(c, got.file));
  }

  uris(): vscode.Uri[] {
    return [...this.books.values()].map((b) => b.uri);
  }

  uses(uri: vscode.Uri): boolean {
    return this.books.size > 0 && this.uris().some((u) => u.toString() === uri.toString());
  }

  /** O notebook aberto mudou (sem salvar): os textos e os gráficos do painel acompanham; as consultas esperam ele ser salvo. */
  follow(nb: vscode.NotebookDocument): boolean {
    const book = [...this.books.values()].find((b) => b.uri.toString() === nb.uri.toString());
    if (!book) return false;
    book.live = this.deps.notebooks.fileOf(nb);
    if (!book.plan) void this.reread(nb.uri);
    return true;
  }

  /** O notebook foi salvo (ou mudou no disco), ou as conexões mudaram: executa de novo só o que ficou diferente. */
  async reread(uri?: vscode.Uri): Promise<void> {
    const books = [...this.books.values()].filter((b) => !uri || b.uri.toString() === uri.toString());
    await Promise.all(
      books.map(async (book) => {
        const before = new Map(book.plan?.cells.map((c) => [c.key, this.mark(c)]));
        await this.load(book);
        if (this.disposed || this.books.get(book.path) !== book) return;
        const changed = book.plan?.cells.filter((c) => before.get(c.key) !== this.mark(c)).map((c) => c.key) ?? [];
        this.request(book, book.plan?.again(changed) ?? []);
      }),
    );
    this.missing();
  }

  private readonly mark = (c: PlanCell): string => [c.name ?? '', c.missing ?? '', approvalOf(c)].join(SEP);

  // ---- o que mostrar ----

  /** O que o painel sabe de uma célula, pelo que está no notebook agora. */
  info(notebook: string, cell: string): CellInfo {
    const book = this.books.get(notebook);
    const name = basename(notebook);
    if (!book || (!book.live && !book.problem)) return { notebook: name, filters: [] };
    if (book.problem) return { notebook: name, problem: book.problem, ...(book.absent ? { absent: true } : {}), filters: [] };
    const found = book.live!.cells.find((c) => c.id === cell);
    if (!found) return { notebook: name, problem: t('This cell is no longer in the notebook {0}.', name), filters: [] };
    if (found.type === 'markdown') return { notebook: name, text: found.source, filters: [] };
    return { notebook: name, language: found.language, ...(found.name ? { name: found.name } : {}), charts: found.charts ?? [], filters: book.plan?.filtersOf(cell, this.filterNames()) ?? [] };
  }

  cell(notebook: string, cell: string): CellRun {
    return this.books.get(notebook)?.cells.get(cell) ?? { state: 'idle' };
  }

  /** As células de código dos notebooks do painel, para escolher de onde vêm as opções de um filtro. */
  choices(): { notebook: string; index: number; cell?: string; label: string; text: string }[] {
    return [...this.books.values()].flatMap((b) =>
      (b.plan?.cells ?? [])
        .filter((c) => c.engine !== 'write' && c.source.trim() !== '')
        .map((c) => ({ notebook: b.path, index: c.index, ...(c.cell.id ? { cell: c.cell.id } : {}), label: c.name ?? '', text: c.source.replace(/\s+/g, ' ').trim().slice(0, 80) })),
    );
  }

  /** Os filtros citados nas consultas do painel que ele ainda não tem. */
  cited(): string[] {
    const known = this.filterNames();
    const names = [...this.books.values()].flatMap((b) => this.needed(b).flatMap((k) => b.plan!.ownFilters(k)));
    return [...new Set(names)].filter((n) => !known.has(n));
  }

  private filterNames(): Set<string> {
    return new Set(this.dash.filters.map((f) => f.name.toLowerCase()));
  }

  /** As opções de um filtro de lista, pelo último resultado da célula dele. */
  options(name: string): { items: FilterOption[]; type?: string; problem?: string; state: CellState } {
    const filter = this.dash.filters.find((f) => f.name.toLowerCase() === name.toLowerCase());
    if (!filter?.from) return { items: [], state: 'ok' };
    const run = this.cell(filter.from.notebook, filter.from.cell);
    const info = this.info(filter.from.notebook, filter.from.cell);
    if (info.problem) return { items: [], problem: info.problem, state: 'error' };
    const rows = optionRows(run);
    if (!rows) return { items: [], state: run.state, ...(run.message ? { problem: run.message } : {}) };
    const got = optionsOf(filter, rows);
    if ('problem' in got) return { items: [], problem: got.problem, state: 'error' };
    return { items: got.items, type: got.type, state: run.state, ...(run.state !== 'ok' && run.message ? { problem: run.message } : {}) };
  }

  private values(): FilterValues {
    return new Map(
      this.dash.filters.map((f): [string, FilterValue] => {
        const type = f.type === 'list' ? this.options(f.name).type : undefined;
        return [f.name.toLowerCase(), { values: this.selected.get(f.name.toLowerCase()) ?? [], ...(type ? { type } : {}) }];
      }),
    );
  }

  // ---- o que executar ----

  /** As células que os cartões e os filtros usam, e tudo de que elas dependem. */
  private needed(book: Book): string[] {
    if (!book.plan) return [];
    const refs = [...this.dash.cards.filter((c) => c.show !== 'text'), ...this.dash.filters.flatMap((f) => (f.from ? [f.from] : []))];
    const probed = [...this.probing].map(splitId).filter(([path]) => path === book.path).map(([, key]) => key);
    return book.plan.withUpstream([...refs.filter((r) => r.notebook === book.path).map((r) => r.cell), ...probed]);
  }

  /** As opções de um filtro saem desta célula, ou o formulário de filtros quer saber quais seriam: vêm até `MAX_OPTIONS` linhas dela. */
  private givesOptions(book: Book, key: string): boolean {
    return this.probing.has(cellId(book.path, key)) || this.dash.filters.some((f) => f.from?.notebook === book.path && f.from.cell === key);
  }

  /** O resultado de uma célula qualquer dos notebooks do painel, para o formulário de filtros (executa a célula, se ainda não rodou ou se faltam linhas). */
  async probe(notebook: string, index: number): Promise<Pick<QueryResult, 'columns' | 'rows'> | { problem: string }> {
    const book = this.books.get(notebook);
    const cell = book?.plan?.cells.find((c) => c.index === index);
    if (!book || !cell) return { problem: t('This cell is no longer in the notebook {0}.', basename(notebook)) };
    const id = cellId(notebook, cell.key);
    this.probing.add(id);
    try {
      const known = book.cells.get(cell.key);
      if (known?.state !== 'ok' || !optionRows(known)) {
        const done = new Promise<void>((resolve) => this.probes.set(id, resolve));
        this.request(book, [cell.key]);
        this.pump();
        await done;
      }
      const run = book.cells.get(cell.key);
      const rows = run?.state === 'ok' ? optionRows(run) : undefined;
      return rows && rows.columns.length > 0 ? rows : { problem: run?.message || t('The cell of this filter returns no table.') };
    } finally {
      this.probing.delete(id);
      this.probes.delete(id);
    }
  }

  /** Relê os notebooks e executa tudo. */
  async refresh(): Promise<void> {
    await Promise.all([...this.books.values()].map((b) => this.load(b)));
    if (this.disposed) return;
    for (const b of this.books.values()) this.request(b, b.plan?.cells.map((c) => c.key) ?? []);
    this.pump();
  }

  /** Executa o que ainda não rodou (um cartão novo, por exemplo), ou que rodou com menos linhas do que as opções de um filtro novo pedem. */
  missing(): void {
    const lacks = (b: Book, k: string) => {
      const run = b.cells.get(k);
      const cut = run?.shown?.result.truncated && !run.shown.limit.all; // um gráfico passou a pedir todas as linhas
      return !run || run.state === 'idle' || (run.state === 'ok' && cut && this.limitFor(b, k).all) || (run.state === 'ok' && this.givesOptions(b, k) && !optionRows(run));
    };
    for (const b of this.books.values()) this.request(b, this.needed(b).filter((k) => lacks(b, k)));
    this.pump();
  }

  /** Traz todas as linhas de uma célula, para uma tabela dinâmica somar todas. */
  loadAll(notebook: string, cell: string): void {
    this.whole.add(cellId(notebook, cell));
    const book = this.books.get(notebook);
    if (book) this.request(book, [cell]);
    this.pump();
  }

  /** O limite de linhas de uma célula: todas, se alguém pediu ou se um gráfico que está no painel pede. */
  private limitFor(book: Book, key: string): RowLimit {
    const shown = new Set(this.dash.cards.filter((c) => c.show === 'chart' && c.notebook === book.path && c.cell === key).map((c) => c.chart));
    const charts = book.live?.cells.find((c) => c.id === key)?.charts?.filter((c) => shown.has(c.id));
    return cellLimit(this.whole.has(cellId(book.path, key)) ? [{ id: '', type: 'pivot', fields: {}, options: { allRows: true } }] : charts);
  }

  /** Tenta de novo o que não rodou (a pessoa autorizou uma célula, por exemplo). */
  retry(): void {
    for (const b of this.books.values()) this.request(b, this.needed(b).filter((k) => b.cells.get(k)?.state !== 'ok'));
    this.pump();
  }

  /** A escolha de alguns filtros mudou: executa só o que depende deles. */
  filtered(names: readonly string[], selected: ReadonlyMap<string, readonly JsonValue[]>): void {
    this.selected = selected;
    const known = this.filterNames();
    for (const b of this.books.values()) {
      const hit = b.plan?.cells.filter((c) => b.plan!.ownFilters(c.key, known).some((n) => names.includes(n))).map((c) => c.key) ?? [];
      const again = b.plan?.again(hit) ?? [];
      for (const k of again) {
        const run = b.cells.get(k);
        if (run) run.outdated = true;
      }
      this.request(b, again);
    }
    this.pump();
  }

  private request(book: Book, keys: readonly string[]): void {
    const needed = new Set(this.needed(book));
    const add = new Set(keys.filter((k) => needed.has(k)));
    // de quem ele depende precisa ter um resultado guardado para ser usado
    for (const k of [...add]) for (const up of book.plan!.withUpstream([k])) if (book.cells.get(up)?.state !== 'ok') add.add(up);
    for (const k of add) {
      const id = cellId(book.path, k);
      const task = this.running.get(id);
      if (task) {
        task.cancelled = true;
        task.cancel?.();
      }
      this.due.add(id);
      this.set(book, k, { state: 'queued', message: undefined });
    }
    this.forget((id) => splitId(id)[0] === book.path && !needed.has(splitId(id)[1]));
  }

  private forget(match: (id: string) => boolean): void {
    for (const id of [...this.due]) if (match(id)) this.due.delete(id);
    for (const [id, task] of this.running) {
      if (!match(id)) continue;
      task.cancelled = true;
      task.cancel?.();
    }
  }

  /** Interrompe o que está rodando e esquece o que falta; o que já estava na tela fica. */
  stop(): void {
    const ids = [...this.due, ...this.running.keys()];
    this.forget(() => true);
    for (const id of ids) {
      const [path, key] = splitId(id);
      const book = this.books.get(path);
      if (book) this.set(book, key, { state: 'error', message: t('Stopped.') });
    }
    this.finish();
  }

  private set(book: Book, key: string, patch: Partial<CellRun>): void {
    book.cells.set(key, { ...(book.cells.get(key) ?? { state: 'idle' }), ...patch });
    if (this.disposed) return;
    const { state } = book.cells.get(key)!;
    if (state !== 'queued' && state !== 'running') this.probes.get(cellId(book.path, key))?.();
    this.onChange?.(cellId(book.path, key));
  }

  private pump(): void {
    if (this.disposed) return;
    for (const id of [...this.due]) {
      const [path, key] = splitId(id);
      const book = this.books.get(path);
      if (!book?.plan?.get(key)) {
        this.due.delete(id);
        continue;
      }
      if (this.running.has(id)) continue; // a execução anterior ainda está sendo cancelada
      const uses = book.plan.uses(key).map((k) => cellId(path, k));
      if (uses.some((u) => this.due.has(u) || this.running.has(u))) continue;
      this.due.delete(id);
      const task: Task = { cancelled: false };
      this.running.set(id, task);
      void this.start(book, key, task).finally(() => {
        this.running.delete(id);
        this.pump();
      });
    }
    this.finish();
  }

  private finish(): void {
    if (this.busy) return;
    const done = this.idle;
    this.idle = [];
    done.forEach((f) => f());
    if (!this.disposed) this.onIdle?.();
  }

  private async start(book: Book, key: string, task: Task): Promise<void> {
    const plan = book.plan!;
    const cell = plan.get(key)!;
    const began = Date.now();
    try {
      // o que ela usa não rodou: diz por quê, e não tenta com dado velho
      for (const up of plan.uses(key)) {
        const run = book.cells.get(up);
        if (run && run.state !== 'ok') {
          const name = plan.get(up)?.name ?? `#${(plan.get(up)?.index ?? 0) + 1}`;
          this.fail(book, key, run.state === 'idle' ? 'error' : run.state, run.state === 'error' ? t('It uses {0}, which failed: {1}', name, run.message ?? '') : (run.message ?? ''));
          return;
        }
      }
      if (cell.missing !== undefined) throw new Error(cell.missing ? t('The connection "{0}" of this cell was not found on this computer.', cell.missing) : t('This cell has no connection: choose one in the notebook.'));
      const filters = this.values();
      if (cell.engine !== 'python' && cell.engine !== 'write') {
        const { names, required } = filtersIn(cell.source, cell.kind, filters);
        const must = (name: string) => required.includes(name) || this.dash.filters.some((f) => f.required && f.name.toLowerCase() === name);
        const empty = names.filter((n) => filters.get(n)?.values.length === 0 && must(n));
        if (empty.length > 0) {
          this.fail(book, key, 'waiting', t('Choose a value for {0} at the top of the dashboard.', empty.map((n) => this.labelOf(n)).join(', ')));
          return;
        }
      }
      const used = plan.isUsed(key, new Set(this.needed(book)));
      const run = cell.engine === 'remote' ? this.remote(book, cell, task, filters, used) : this.inBook(book, () => (cell.engine === 'python' ? this.python(book, cell, task) : this.local(book, cell, task, filters)));
      const shown = await run;
      if (task.cancelled) return;
      if ('level' in shown) {
        this.fail(book, key, shown.level === 'ask' ? 'ask' : 'refused', shown.why);
        return;
      }
      const limit = this.limitFor(book, key);
      const result = firstRows(shown.result, limit.rows);
      const digest = createHash('sha1').update(JSON.stringify([result.columns, result.rows, result.truncated])).digest('hex');
      this.set(book, key, {
        state: 'ok', message: undefined, at: Date.now(), ms: Date.now() - began, outdated: false, shown: { result, source: shown.source, limit, digest },
        full: this.givesOptions(book, key) ? { columns: shown.result.columns, rows: shown.result.rows.slice(0, MAX_OPTIONS) } : undefined,
      });
    } catch (e) {
      if (!task.cancelled) this.fail(book, key, 'error', errorText(e));
    }
  }

  private labelOf(name: string): string {
    const f = this.dash.filters.find((x) => x.name.toLowerCase() === name);
    return f?.label ?? f?.name ?? name;
  }

  private fail(book: Book, key: string, state: CellState, message: string): void {
    const run = book.cells.get(key);
    // o que está na tela é de outra escolha dos filtros (ou a célula não pode rodar): não fica passando pelo resultado de agora
    const keep = state === 'error' && !run?.outdated;
    this.set(book, key, { state, message, at: Date.now(), outdated: false, ...(keep ? {} : { shown: undefined }) });
  }

  private inBook<T>(book: Book, fn: () => Promise<T>): Promise<T> {
    const run = book.turn.then(fn, fn);
    book.turn = run.catch(() => undefined);
    return run;
  }

  /** A sessão do painel para este notebook: o DuckDB e o Python dele, que não são os do notebook aberto. */
  private session(book: Book): PipelineSession {
    return (book.session ??= new PipelineSession({ uri: book.uri }, this.deps.manager, this.deps.runner, this.deps.extensionPath));
  }

  private allowed(cell: PlanCell, access: Access): Denied | undefined {
    if (access.level === 'read' || (access.level === 'ask' && this.deps.approved(approvalOf(cell)))) return undefined;
    return access;
  }

  /** O que falta autorizar para `cell` rodar: ela e as de que depende. */
  toApprove(notebook: string, cell: string): { cell: PlanCell; why: string }[] {
    const book = this.books.get(notebook);
    if (!book?.plan) return [];
    return book.plan.withUpstream([cell]).flatMap((k) => {
      const c = book.plan!.get(k)!;
      const run = book.cells.get(k);
      const access = c.engine === 'remote' ? undefined : this.staticAccess(c);
      if (access) return access.level === 'ask' && !this.deps.approved(approvalOf(c)) ? [{ cell: c, why: access.why }] : [];
      const blocked = book.plan!.uses(k).some((u) => book.cells.get(u)?.state === 'ask');
      return run?.state === 'ask' && !blocked ? [{ cell: c, why: run.message ?? '' }] : [];
    });
  }

  private staticAccess(cell: PlanCell): Access {
    return accessOf(cell, cell.engine === 'local' ? splitStatements(neutralText(cell.source, 'duckdb'), { escapeStrings: true }).map((s) => s.text) : []);
  }

  /** Confere os comandos e devolve os que vão para o banco, com os valores dos filtros. */
  private statements(cell: PlanCell, driver: Driver, filters: FilterValues, isReadOnly?: (s: string) => boolean): { list: string[]; asked: boolean } | Denied {
    const literal = driver.dialect ? driver.dialect.literal.bind(driver.dialect) : cell.kind === 'databricks' ? databricksLiteral : undefined;
    const neutral = splitStatements(neutralText(cell.source, cell.kind), driver.splitOptions).map((s) => s.text);
    const access = accessOf(cell, neutral, isReadOnly);
    const denied = this.allowed(cell, access);
    if (denied) return denied;
    const list = splitStatements(renderTemplate(cell.source, { kind: cell.kind, ...(literal ? { literal } : {}) }, filters), driver.splitOptions).map((s) => s.text);
    if (list.length === 0) throw new Error(t('The cell is empty.'));
    // sem os trechos opcionais o comando pode ser outro (`[[SELECT ... --]] DELETE ...`): o que vai para o banco também é conferido
    const real = accessOf(cell, list, isReadOnly);
    const now = this.allowed(cell, real);
    if (now) return now;
    // os valores não podem virar comandos: se o texto passou a ter mais comandos do que tinha, nada roda
    if (list.length > neutral.length) throw new Error(t('The value of a filter changed the commands of this cell: it was not run.'));
    return { list, asked: access.level === 'ask' || real.level === 'ask' };
  }

  private async remote(book: Book, cell: PlanCell, task: Task, filters: FilterValues, used: boolean): Promise<Outcome> {
    const { manager, lanes } = this.deps;
    const factory = manager.factoryFor(cell.kind);
    const mark = approvalOf(cell);
    const forFilter = this.givesOptions(book, cell.key);
    // toda consulta vai numa sessão só leitura; só a que a pessoa autorizou a chamar uma função que pode gravar precisa de outra
    const attempt = (readOnly: boolean) => lanes.use(cell.connectionId!, readOnly, async (driver, spoil): Promise<Outcome | 'writable'> => {
      if (task.cancelled) throw new Error(t('Stopped.'));
      this.set(book, cell.key, { state: 'running' });
      const ready = this.statements(cell, driver, filters, factory?.isReadOnly);
      if ('level' in ready) return ready;
      if (readOnly && ready.asked) return 'writable';
      let stopping: Promise<unknown> | undefined;
      task.cancel = () => (stopping = driver.cancel?.().catch(() => undefined));
      const rows = used ? pipelineMaxRows() : Math.max(this.limitFor(book, cell.key).rows, forFilter ? MAX_OPTIONS : 0);
      let result: QueryResult | undefined;
      let sql = '';
      try {
        for (const [i, text] of ready.list.entries()) {
          if (task.cancelled) throw new Error(t('Stopped.'));
          if (choosesSchema(text, cell.kind)) spoil();
          sql = text;
          result = await driver.execute(text, { maxRows: i === ready.list.length - 1 ? rows : 1 });
        }
      } finally {
        task.cancel = undefined;
        await stopping; // em alguns bancos ele vai por outra conexão: a sessão só fica livre depois, senão ele cancelaria a consulta seguinte
      }
      return { result: result!, source: { connectionId: cell.connectionId!, sql } };
    });
    let out = await attempt(!this.writable.has(mark));
    if (out === 'writable') {
      this.writable.add(mark);
      out = (await attempt(false)) as Outcome;
    }
    if (!('level' in out) && used && cell.name && out.result.columns.length > 0 && !task.cancelled) await this.inBook(book, () => this.session(book).storeResult(cell.name!, out.result));
    return out;
  }

  private async local(book: Book, cell: PlanCell, task: Task, filters: FilterValues): Promise<Outcome> {
    const denied = this.allowed(cell, this.staticAccess(cell));
    if (denied) return denied;
    if (task.cancelled) throw new Error(t('Stopped.'));
    this.set(book, cell.key, { state: 'running' });
    const session = this.session(book);
    // as tabelas que moram no Python vêm para o DuckDB antes
    const used = sourcesOf(cell, book.plan!.cells);
    for (const { name, from } of used) await (from.engine === 'python' ? session.pull(name) : session.restore(name));
    const limit = Math.max(this.limitFor(book, cell.key).rows, this.givesOptions(book, cell.key) ? MAX_OPTIONS : 0);
    const made: string[] = [];
    const out = await session.withEngine(async (engine): Promise<Outcome> => {
      const ready = this.statements(cell, engine, filters);
      if ('level' in ready) return ready;
      const list = ready.list.map((text) => expandWorkspace(text, session.workspaceDir));
      const created = createdTables(list);
      // a cada atualização a célula começa do zero: o que ela criou da outra vez sai antes (este DuckDB é só do painel)
      for (const name of created) if (!used.some((u) => u.name.toLowerCase() === name.toLowerCase())) await engine.dropTable(name).catch(() => engine.execute(`DROP VIEW IF EXISTS ${quoteIdent(name)}`));
      made.push(...created);
      task.cancel = () => void engine.cancel?.();
      let result: QueryResult | undefined;
      let sql = '';
      try {
        for (const [i, text] of list.entries()) {
          if (task.cancelled) throw new Error(t('Stopped.'));
          const last = i === list.length - 1;
          sql = text;
          if (last && cell.name && !created.some((c) => c.toLowerCase() === cell.name!.toLowerCase()) && isMaterializable(text)) {
            await engine.execute(materializeSql(cell.name, text));
            made.push(cell.name);
            sql = `SELECT * FROM ${quoteIdent(cell.name)}`;
          }
          result = await engine.execute(sql, { maxRows: limit });
        }
      } finally {
        task.cancel = undefined;
      }
      return { result: result!, source: { connectionId: session.localId, sql } };
    });
    for (const name of new Set(made)) await session.markStored(name, await session.count(name));
    return out;
  }

  private async python(book: Book, cell: PlanCell, task: Task): Promise<Outcome> {
    const denied = this.allowed(cell, this.staticAccess(cell));
    if (denied) return denied;
    if (task.cancelled) throw new Error(t('Stopped.'));
    this.set(book, cell.key, { state: 'running' });
    const session = this.session(book);
    const kernel = await session.kernel();
    task.cancel = () => void kernel.interrupt();
    const limit = this.limitFor(book, cell.key).rows;
    const name = cell.name ?? `cell_${cell.index + 1}`;
    try {
      const done = await kernel.execute(
        { code: cell.source, name, auto: false, preview: limit, taken: [], ...session.inputs(cell, book.plan!.cells, (c) => c.key) },
        { stream: () => undefined, display: () => undefined, rpc: (method, params) => this.pythonRequest(session, kernel, method, params, (n) => producerOf(n, cell, book.plan!.cells)) },
      );
      session.markRan(cell.key, done.ok);
      session.injected(done.injected ?? []);
      if (!done.ok) throw new Error(done.error ? `${done.error.name}: ${done.error.message}` : t('The cell failed.'));
      if (done.objects) session.setPythonObjects(cell.key, done.objects);
      if (!done.preview) return { result: { columns: [], rows: [], rowCount: 0, truncated: false, durationMs: 0 }, source: { connectionId: session.localId, sql: '' } };
      const view = `__dbaser_view_${cell.index}`;
      await session.storeView(view, done.preview);
      const read = await session.read(view, limit);
      const total = done.previewTotal ?? read.rowCount;
      return { result: { ...read, truncated: total > read.rowCount }, source: { connectionId: session.localId, sql: `SELECT * FROM ${quoteIdent(view)}` } };
    } finally {
      task.cancel = undefined;
    }
  }

  /** O que o Python de um painel pode pedir à extensão: ler. Gravar numa conexão ou num arquivo por ela, não. */
  private async pythonRequest(session: PipelineSession, kernel: PythonKernel, method: string, params: Record<string, unknown>, producer: (name: string) => PlanCell | undefined): Promise<unknown> {
    const { manager, lanes } = this.deps;
    switch (method) {
      case 'table': {
        const name = String(params.name ?? '');
        const missing = t('There is no result named "{0}" in the pipeline: run that cell first.', name);
        const where = session.sourceFor(name, producer(name));
        if (where === 'variable') return { format: 'variable', missing };
        if (!NODE_NAME.test(name) || !session.has(name)) throw new Error(missing);
        return session.tablePayload(name, kernel.info.pandas && kernel.info.pyarrow, where === 'own');
      }
      case 'sql': {
        const query = String(params.query ?? '');
        const tables = params.tables && typeof params.tables === 'object' ? (params.tables as Record<string, TablePayload>) : {};
        for (const [table, payload] of Object.entries(tables)) {
          if (!NODE_NAME.test(table)) continue;
          const from = producer(table);
          if (from && from.engine !== 'python') await session.restore(table);
          else await session.storeCopy(table, payload);
        }
        const wanted = params.connection;
        if (wanted === null || wanted === undefined || wanted === 'local') return toPayload(await session.withEngine((e) => e.execute(expandWorkspace(query, session.workspaceDir), { maxRows: pipelineMaxRows() })));
        const key = String(wanted);
        const config = manager.get(key) ?? manager.list().find((c) => c.name.toLowerCase() === key.toLowerCase());
        if (!config) throw new Error(t('Connection not found: {0}', key));
        const isReadOnly = manager.factoryFor(config.kind)?.isReadOnly;
        return toPayload(
          await lanes.use(config.id, true, async (driver) => {
            const list = splitStatements(query, driver.splitOptions).map((s) => s.text);
            if (list.length !== 1 || !isReadOnly?.(list[0]!)) throw new Error(t('A dashboard only runs queries that read: {0}', query.replace(/\s+/g, ' ').trim().slice(0, 80)));
            return driver.execute(list[0]!, { maxRows: pipelineMaxRows() });
          }),
        );
      }
      case 'save': {
        const name = String(params.name ?? '');
        if (!NODE_NAME.test(name)) throw new Error(t('Invalid table name: {0}', name));
        await session.storePayload(name, params.table as never);
        return null;
      }
      case 'connections':
        return manager.list().map((c) => ({ name: c.name, kind: c.kind }));
      case 'write':
        throw new Error(t('A dashboard does not write: run this cell in the notebook.'));
      default:
        throw new Error(t('Unknown request: {0}', method));
    }
  }
}

/** O resultado de uma célula, ou por que o painel não a executou. */
type Outcome = { result: QueryResult; source: { connectionId: string; sql: string } } | Denied;
