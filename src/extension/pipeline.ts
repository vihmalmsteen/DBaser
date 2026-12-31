import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connections';
import { t } from '../core/i18n';
import { onlyMakes, producerOf, remakes, type PipelineCell } from '../core/pipeline';
import { findPython, PythonKernel, type PyObject, type TablePayload } from '../core/pythonKernel';
import { typeFamily } from '../core/table';
import type { Driver, QueryResult } from '../core/types';
import { quoteIdent } from '../core/values';
import { isPipelineEngine, type PipelineEngine } from '../drivers/duckdb';
import { pythonCandidates } from './notebookPython';
import type { QueryRunner } from './runner';

/** A pasta de que partem os caminhos relativos de um notebook: a dele ou, se ele ainda não foi salvo, a primeira aberta. */
export const baseDirOf = (uri: vscode.Uri): string | undefined => (uri.scheme === 'file' ? dirname(uri.fsPath) : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);

/** A pasta do projeto de um notebook, que `${workspaceFolder}` representa: a que o contém ou, fora de todas, a primeira aberta. */
export const workspaceDirOf = (uri: vscode.Uri): string | undefined => (vscode.workspace.getWorkspaceFolder(uri) ?? vscode.workspace.workspaceFolders?.[0])?.uri.fsPath;

/** Teto de linhas que um nó guarda (consulta numa conexão, `dbaser.sql`, tabela lida pelo Python sem pyarrow). */
export const pipelineMaxRows = (): number => Math.max(1, vscode.workspace.getConfiguration('dbaser').get<number>('pipeline.maxRows', 1_000_000));

/**
 * O estado de pipeline de um notebook aberto: o DuckDB em memória (uma conexão efêmera do gerenciador, então o executor, a grade e o
 * autocomplete funcionam nele como em qualquer conexão), quais nós já têm resultado guardado nele e o processo Python.
 * Vive enquanto o notebook está aberto; fechar o notebook descarta tudo (o arquivo não guarda resultados).
 */
export class PipelineSession implements vscode.Disposable {
  readonly localId = `dbaser-local-${randomUUID()}`;
  private readonly tmp = mkdtempSync(join(tmpdir(), 'dbaser-pipeline-'));
  /**
   * O que as células SQL (e `dbaser.save`) guardaram no DuckDB, por nome em minúsculas. A versão muda a cada vez que é guardado de novo.
   * `parked`: a tabela com esse nome agora é a cópia de uma variável do Python, e o original espera em outra (`parkedName`).
   */
  private readonly own = new Map<string, StoredTable & { parked?: boolean }>();
  /**
   * As tabelas do DuckDB que são cópias de variáveis do Python: a versão e a célula de que vieram. `outdated`: a variável mudou depois da
   * cópia e não existe mais, então ninguém deve ler a cópia.
   */
  private readonly copies = new Map<string, StoredTable & { cell?: string; outdated?: boolean }>();
  /** As tabelas que moram em variáveis do Python (minúsculas → descrição): puxadas para o DuckDB só quando alguém precisa. */
  private readonly python_ = new Map<string, PythonHeld>();
  /** Variáveis do Python que voltaram a ser o nó original: o que a célula que as mudava deixou não existe mais. */
  private readonly undone = new Set<string>();
  /** As células que rodaram até o fim no processo Python de agora: o que elas deixaram (módulos, funções, valores) ainda está lá. */
  private readonly ran = new Set<string>();
  /** Tabelas guardadas por `dbaser.save` (minúsculas): não são de nenhuma célula, mas não estão "perdidas". */
  private readonly saved = new Set<string>();
  /** Tabelas gravadas em conexões nesta sessão (célula de gravação ou `dbaser.write`), pela conexão + nome. */
  private readonly written = new Map<string, WrittenTable>();
  private seq = 0;
  private python?: Promise<PythonKernel>;
  private configured?: Driver;
  /** Avisa que os nós guardados mudaram (a barra de status das células mostra). */
  onDidChange?: () => void;

  constructor(
    /** O notebook aberto, ou só o endereço dele (um painel executa sem abri-lo). */
    private readonly notebook: { readonly uri: vscode.Uri },
    private readonly manager: ConnectionManager,
    private readonly runner: QueryRunner,
    private readonly extensionPath: string,
  ) {
    manager.addEphemeral({ id: this.localId, name: t('Local (pipeline)'), kind: 'duckdb', options: { path: ':memory:' } });
  }

  /** Pasta do notebook (caminhos relativos de COPY/read_csv/Python partem dela); notebook sem arquivo: a primeira pasta aberta. */
  get baseDir(): string | undefined {
    return baseDirOf(this.notebook.uri);
  }

  get workspaceDir(): string | undefined {
    return workspaceDirOf(this.notebook.uri);
  }

  async dispose(): Promise<void> {
    const python = this.python;
    this.python = undefined;
    await (await python?.catch(() => undefined))?.kill();
    await this.manager.removeEphemeral(this.localId);
    await rm(this.tmp, { recursive: true, force: true }).catch(() => undefined);
  }

  /** Usa o DuckDB do notebook com exclusividade (espera se outra célula/grade o está usando). */
  withEngine<T>(fn: (engine: Driver & PipelineEngine) => Promise<T>): Promise<T> {
    return this.runner.exclusiveWhenFree(this.localId, async (driver) => {
      if (!isPipelineEngine(driver)) throw new Error(t('The local engine is not available.'));
      await this.configure(driver);
      return fn(driver);
    });
  }

  /** Primeira vez com este driver: caminhos relativos de leitura (`read_csv('dados.csv')`) partem da pasta do notebook. */
  async configure(driver: Driver & PipelineEngine): Promise<void> {
    if (this.configured === driver) return;
    const dir = this.baseDir;
    if (dir) await driver.setBaseDir(dir);
    this.configured = driver;
  }

  /** Há uma tabela com este nome no DuckDB do notebook. */
  has(name: string): boolean {
    return this.hasOwn(name) || this.hasCopy(name);
  }

  /** Uma célula SQL (ou `dbaser.save`) guardou um resultado com este nome. */
  hasOwn(name: string): boolean {
    return this.own.has(name.toLowerCase());
  }

  /** A tabela com este nome é a cópia de uma variável do Python. */
  hasCopy(name: string): boolean {
    const copy = this.copies.get(name.toLowerCase());
    return copy !== undefined && !copy.outdated;
  }

  /** A célula Python de que veio a cópia que está no DuckDB com este nome. */
  copiedFrom(name: string): string | undefined {
    return this.copies.get(name.toLowerCase())?.cell;
  }

  /**
   * O que o Python recebe do DuckDB para rodar uma célula: os nós (com a versão) que viram variáveis se o código os citar e, em `fresh`,
   * os que ela muda ou refaz com o mesmo nome. O que uma célula Python anterior deixou já está lá, e o DuckDB não passa por cima.
   * `id`: como a sessão conhece a célula.
   */
  inputs<C extends PipelineCell>(cell: C, all: readonly C[], id: (c: C) => string): { nodes: Record<string, number>; fresh: string[] } {
    const nodes: Record<string, number> = {};
    const fresh: string[] = [];
    for (const key of new Set([...this.own.keys(), ...this.copies.keys()])) {
      const own = this.own.get(key);
      const from = producerOf(key, cell, all);
      if (own && from && from.engine !== 'python') {
        if (onlyMakes(cell, own.name)) continue; // ela cria o nome sem olhar o que havia: não precisa trazer
        nodes[own.name] = own.version;
        if (remakes(cell, own.name)) fresh.push(own.name);
        continue;
      }
      if (cell.name?.toLowerCase() === key || this.python_.has(key)) continue;
      if (from && this.hasRun(id(from)) && !this.undone.has(key)) continue; // o que ela deixou não é uma tabela, mas está no Python
      const table = this.hasCopy(key) ? this.copies.get(key) : own;
      if (table) nodes[table.name] = table.version;
    }
    return { nodes, fresh };
  }

  /** Nós que viraram variáveis agora: o que o Python tinha com esses nomes (de outra célula, ou desta mesma, da outra vez) se foi. */
  injected(names: readonly string[]): void {
    for (const name of names) {
      const key = name.toLowerCase();
      if (!this.python_.has(key)) continue;
      this.forgetVariable(key);
      this.undone.add(key);
    }
  }

  /** A variável não existe mais no Python. A cópia dela no DuckDB continua valendo se era a de agora. */
  private forgetVariable(key: string): void {
    const held = this.python_.get(key);
    const copy = this.copies.get(key);
    if (held && copy && copy.version !== held.version) copy.outdated = true;
    this.python_.delete(key);
  }

  // ---- tabelas que moram no processo Python ---------------------------------------------------------------------------------

  /** Anota as tabelas que uma célula Python criou ou alterou (a versão sobe: a cópia no DuckDB, se houver, deixa de valer). */
  setPythonObjects(cellUri: string, objects: readonly PyObject[]): void {
    for (const o of objects) {
      const key = o.name.toLowerCase();
      this.python_.set(key, { ...o, cell: cellUri, version: ++this.seq });
      this.undone.delete(key);
    }
    this.onDidChange?.();
  }

  /** A célula rodou no Python (`ok`: até o fim). */
  markRan(cellUri: string, ok: boolean): void {
    if (ok) this.ran.add(cellUri);
    else this.ran.delete(cellUri);
  }

  /** A célula já rodou, até o fim, no processo Python de agora. */
  hasRun(cellUri: string): boolean {
    return this.ran.has(cellUri);
  }

  /** A variável com este nome voltou a ser o nó original depois que uma célula Python a mudou. */
  wasUndone(name: string): boolean {
    return this.undone.has(name.toLowerCase());
  }

  pythonObject(name: string): PythonHeld | undefined {
    return this.python_.get(name.toLowerCase());
  }

  pythonObjects(): PythonHeld[] {
    return [...this.python_.values()];
  }

  /** A cópia no DuckDB é a de agora. */
  isPulled(held: PythonHeld): boolean {
    return this.copies.get(held.name.toLowerCase())?.version === held.version;
  }

  /** As tabelas do Python que o DuckDB ainda não tem, ou tem numa versão antiga (quem as citar as traz: `pull`). */
  pendingTables(): PythonHeld[] {
    return this.pythonObjects().filter((o) => !this.isPulled(o));
  }

  /** Disponível para outra célula: guardado no DuckDB do notebook ou numa variável do Python. */
  available(name: string): boolean {
    return this.has(name) || this.python_.has(name.toLowerCase());
  }

  /**
   * Traz uma tabela do Python para o DuckDB do notebook (para uma célula Local, uma gravação, abrir na aba de dados), se ainda não veio
   * ou mudou desde a última vez. Com o Python reiniciado, diz qual célula executar.
   */
  async pull(name: string): Promise<void> {
    const held = this.python_.get(name.toLowerCase());
    if (!held || this.isPulled(held)) return;
    const kernel = await this.startedKernel();
    if (!kernel?.alive) throw new Error(t('{0} lived in the Python process, which was restarted: run its cell again.', held.name));
    const payload = (await kernel.op('export', held.name)) as TablePayload;
    await this.storeCopy(held.name, payload);
  }

  /** Guarda no DuckDB uma tabela que mora no Python. O resultado de uma célula SQL com o mesmo nome não se perde: espera à parte. */
  async storeCopy(name: string, payload: TablePayload): Promise<void> {
    const key = name.toLowerCase();
    const own = this.own.get(key);
    if (own && !own.parked) {
      try {
        await this.moveTable(own.name, parkedName(own.name));
        own.parked = true;
      } catch {
        this.own.delete(key); // apagada por um DROP numa célula: não há o que guardar
      }
    }
    this.copies.delete(key);
    await this.load(name, payload);
    const held = this.python_.get(key);
    // sem versão: a variável é da célula que está rodando agora, e ainda pode mudar
    this.copies.set(key, { name, version: held?.version ?? 0, rows: held?.rows ?? (await this.count(name)), ...(held ? { cell: held.cell } : {}) });
    this.onDidChange?.();
  }

  /**
   * De onde vem o que uma célula Python pede pelo nome (`dbaser.table("x")`, `dbaser.write("x", ...)`): do que uma célula SQL guardou
   * (`own`), da tabela que está no DuckDB com esse nome (`table`) ou de uma variável do próprio Python, que só ele consegue ler enquanto a
   * célula roda (`variable`). `from`: a célula de que ela recebe esse nome.
   */
  sourceFor(name: string, from: PipelineCell | undefined): 'own' | 'table' | 'variable' {
    if (from ? from.engine !== 'python' : this.hasOwn(name)) return 'own';
    if (this.pythonObject(name)) return 'variable';
    if (this.hasCopy(name)) return 'table';
    return this.hasOwn(name) ? 'own' : 'variable';
  }

  /** Põe de volta o resultado da célula SQL no lugar da cópia do Python com o mesmo nome. */
  async restore(name: string): Promise<void> {
    const key = name.toLowerCase();
    const own = this.own.get(key);
    if (!own?.parked) return;
    await this.withEngine((e) => e.dropTable(name));
    this.copies.delete(key);
    await this.moveTable(parkedName(own.name), own.name);
    own.parked = false;
    this.onDidChange?.();
  }

  /** Uma tabela do DuckDB passa a ter outro nome (a que tem um índice, e a view, o DuckDB não renomeia: vão por cópia). */
  private async moveTable(from: string, to: string): Promise<void> {
    if (from.toLowerCase() === to.toLowerCase()) {
      if (from === to) return;
      // só maiúsculas e minúsculas: para o DuckDB é o mesmo nome
      await this.moveTable(from, '__dbaser_moving');
      return this.moveTable('__dbaser_moving', to);
    }
    await this.withEngine(async (e) => {
      await e.dropTable(to);
      try {
        await e.execute(`ALTER TABLE ${quoteIdent(from)} RENAME TO ${quoteIdent(to)}`);
      } catch {
        await e.execute(`CREATE TABLE ${quoteIdent(to)} AS SELECT * FROM ${quoteIdent(from)}`);
        await e.dropTable(from).catch(() => e.execute(`DROP VIEW IF EXISTS ${quoteIdent(from)}`));
      }
    });
  }

  /** Apaga a variável do Python (e a cópia no DuckDB, se houver). */
  async dropPython(name: string): Promise<void> {
    const held = this.python_.get(name.toLowerCase());
    if (!held) return;
    await (await this.startedKernel())?.op('del', held.name).catch(() => undefined);
    this.python_.delete(name.toLowerCase());
    await this.dropCopy(name);
    this.onDidChange?.();
  }

  /** Renomeia a variável do Python (e a cópia no DuckDB, se houver). */
  async renamePython(from: string, to: string): Promise<void> {
    const held = this.python_.get(from.toLowerCase());
    if (!held) return;
    const kernel = await this.startedKernel();
    if (kernel?.alive) await kernel.op('rename', held.name, { to });
    this.python_.delete(from.toLowerCase());
    this.python_.set(to.toLowerCase(), { ...held, name: to });
    if (this.copies.has(from.toLowerCase())) await this.renameCopy(from, to);
    this.onDidChange?.();
  }

  private async renameCopy(from: string, to: string): Promise<void> {
    await this.moveTable(from, to);
    const copy = this.copies.get(from.toLowerCase())!;
    this.copies.delete(from.toLowerCase());
    this.copies.set(to.toLowerCase(), { ...copy, name: to });
    const own = this.own.get(from.toLowerCase());
    if (!own?.parked) return;
    await this.moveTable(parkedName(own.name), own.name);
    own.parked = false;
  }

  /** O nó `name` acabou de ser gravado no DuckDB (por quem chamou), com `rows` linhas: não há mais cópia do Python com esse nome. */
  async markStored(name: string, rows?: number): Promise<void> {
    const before = this.own.get(name.toLowerCase());
    if (before?.parked) await this.withEngine((e) => e.dropTable(parkedName(before.name)));
    this.copies.delete(name.toLowerCase());
    this.own.set(name.toLowerCase(), { name, version: ++this.seq, rows });
    this.onDidChange?.();
  }

  /** Quantas linhas o resultado que uma célula SQL guardou tem (`undefined`: não está guardado). */
  rowsOf(name: string): number | undefined {
    return this.own.get(name.toLowerCase())?.rows;
  }

  /** Conta as linhas de uma tabela do DuckDB do notebook. */
  async count(name: string): Promise<number | undefined> {
    try {
      const r = await this.withEngine((e) => e.execute(`SELECT count(*) FROM ${quoteIdent(name)}`, { maxRows: 1 }));
      return Number(r.rows[0]?.[0]);
    } catch {
      return undefined;
    }
  }

  async storeResult(name: string, result: QueryResult): Promise<void> {
    await this.withEngine((e) => e.importRows(name, { columns: result.columns, rows: result.rows }));
    await this.markStored(name, result.rowCount);
  }

  async storePayload(name: string, payload: TablePayload): Promise<void> {
    await this.load(name, payload);
    await this.markStored(name, await this.count(name));
  }

  /** Uma tabela de trabalho (o que uma célula Python mostra): não é nó, não aparece em Objetos (o nome começa com `__dbaser`). */
  storeView(name: string, payload: TablePayload): Promise<void> {
    return this.load(name, payload);
  }

  private async load(name: string, payload: TablePayload): Promise<void> {
    if (payload.format === 'parquet') {
      try {
        await this.withEngine((e) => e.importParquet(name, payload.path));
      } finally {
        await rm(payload.path, { force: true }).catch(() => undefined);
      }
    } else {
      await this.withEngine((e) => e.importRows(name, { columns: payload.columns.map((c) => ({ name: c.name, type: c.type })), rows: payload.rows }));
    }
  }

  /** O nó deixou de ter resultado (a célula rodou e não devolveu tabela): some do DuckDB, para ninguém ler dado velho. */
  async drop(name: string): Promise<void> {
    await this.dropCopy(name);
    await this.dropOwn(name);
  }

  /** Só o que uma célula SQL guardou: a cópia de uma variável do Python com o mesmo nome fica. */
  async dropOwn(name: string): Promise<void> {
    const own = this.own.get(name.toLowerCase());
    if (!own) return;
    await this.withEngine((e) => e.dropTable(own.parked ? parkedName(own.name) : own.name));
    this.own.delete(name.toLowerCase());
    this.saved.delete(name.toLowerCase());
    this.onDidChange?.();
  }

  /** Só a cópia de uma variável do Python: o resultado da célula SQL com o mesmo nome volta para o lugar. */
  private async dropCopy(name: string): Promise<void> {
    if (!this.copies.has(name.toLowerCase())) return;
    if (this.own.get(name.toLowerCase())?.parked) return this.restore(name);
    await this.withEngine((e) => e.dropTable(name));
    this.copies.delete(name.toLowerCase());
    this.onDidChange?.();
  }

  /** Apaga uma tabela qualquer do DuckDB do notebook (nó, cópia do Python, `dbaser.save` ou sem célula). */
  async dropTable(name: string): Promise<void> {
    if (this.copies.has(name.toLowerCase())) return this.dropCopy(name);
    if (this.hasOwn(name)) return this.dropOwn(name);
    await this.withEngine((e) => e.dropTable(name));
    this.onDidChange?.();
  }

  /** Renomeia tudo o que o DuckDB guarda com este nome (a cópia do Python e o resultado da célula SQL); o que se sabe deles vai junto. */
  async rename(from: string, to: string): Promise<void> {
    if (this.copies.has(from.toLowerCase())) await this.renameCopy(from, to);
    if (this.own.has(from.toLowerCase())) await this.renameOwn(from, to);
    if (this.undone.delete(from.toLowerCase())) this.undone.add(to.toLowerCase());
    this.onDidChange?.();
  }

  private async renameOwn(from: string, to: string): Promise<void> {
    const own = this.own.get(from.toLowerCase())!;
    const parked = this.copies.has(to.toLowerCase());
    await this.moveTable(own.parked ? parkedName(own.name) : own.name, parked ? parkedName(to) : to);
    this.own.delete(from.toLowerCase());
    this.own.set(to.toLowerCase(), { ...own, name: to, parked });
    if (this.saved.delete(from.toLowerCase())) this.saved.add(to.toLowerCase());
  }

  /** Renomeia a tabela que está à vista no DuckDB do notebook com este nome, de quem quer que seja. */
  async renameTable(from: string, to: string): Promise<void> {
    if (this.copies.has(from.toLowerCase())) await this.renameCopy(from, to);
    else if (this.own.has(from.toLowerCase())) await this.renameOwn(from, to);
    else await this.moveTable(from, to);
    this.onDidChange?.();
  }

  markSaved(name: string): void {
    this.saved.add(name.toLowerCase());
  }

  isSaved(name: string): boolean {
    return this.saved.has(name.toLowerCase());
  }

  /** As tabelas do DuckDB do notebook (menos as de trabalho), com linhas e colunas. */
  async tables(): Promise<LocalTable[]> {
    return this.withEngine(async (e) => {
      const list = await e.execute(
        `SELECT table_name, estimated_size FROM duckdb_tables() WHERE database_name = current_database() AND schema_name = 'main' AND NOT temporary AND NOT starts_with(table_name, '__dbaser') ORDER BY lower(table_name)`,
        { maxRows: 10_000 },
      );
      const cols = await e.execute(
        `SELECT table_name, column_name, data_type FROM duckdb_columns() WHERE database_name = current_database() AND schema_name = 'main' AND NOT internal ORDER BY table_name, column_index`,
        { maxRows: 100_000 },
      );
      const byTable = new Map<string, { name: string; type: string }[]>();
      for (const [table, name, type] of cols.rows) byTable.set(String(table), [...(byTable.get(String(table)) ?? []), { name: String(name), type: String(type) }]);
      return list.rows.map(([name, estimated]) => ({
        name: String(name),
        rows: (this.copies.get(String(name).toLowerCase()) ?? this.own.get(String(name).toLowerCase()))?.rows ?? Number(estimated),
        columns: byTable.get(String(name)) ?? [],
      }));
    });
  }

  /** Anota uma gravação numa conexão (a aba Objetos lista). */
  recordWrite(entry: WrittenTable): void {
    this.written.set(writtenKey(entry.connectionId, entry.parts), entry);
    this.onDidChange?.();
  }

  forgetWrite(connectionId: string, parts: readonly string[]): void {
    if (this.written.delete(writtenKey(connectionId, parts))) this.onDidChange?.();
  }

  writtenTables(): WrittenTable[] {
    return [...this.written.values()];
  }

  /** As primeiras linhas de um nó guardado, para mostrar na grade. */
  read(name: string, rows: number): Promise<QueryResult> {
    return this.withEngine((e) => e.execute(`SELECT * FROM ${quoteIdent(name)}`, { maxRows: rows }));
  }

  /**
   * Um nó (ou tabela salva com `dbaser.save`) para o Python: Parquet se ele tem pandas + pyarrow, senão linhas em JSON. `original`: o que a
   * célula SQL guardou, mesmo que no lugar dele esteja agora a cópia de uma variável do Python.
   */
  async tablePayload(name: string, parquet: boolean, original = false): Promise<TablePayload> {
    const own = this.own.get(name.toLowerCase());
    const table = original && own?.parked ? parkedName(own.name) : name;
    if (parquet) {
      const path = join(this.tmp, `${randomUUID()}.parquet`);
      await this.withEngine((e) => e.exportParquet(table, path));
      return { format: 'parquet', path };
    }
    return toPayload(await this.withEngine((e) => e.execute(`SELECT * FROM ${quoteIdent(table)}`, { maxRows: pipelineMaxRows() })));
  }

  /** O Python deste notebook (começa na primeira célula Python; se o processo morreu, a próxima chamada começa outro). */
  kernel(): Promise<PythonKernel> {
    if (!this.python) {
      const starting = (async () => {
        const { command } = await findPython(await pythonCandidates(this.notebook.uri));
        const kernel = await PythonKernel.start({
          command,
          script: join(this.extensionPath, 'python', 'dbaser_kernel.py'),
          cwd: this.baseDir ?? this.tmp,
          tmpDir: this.tmp,
        });
        kernel.onExit = () => {
          if (this.python === starting) this.python = undefined;
          this.forgetPython(); // as variáveis morreram com o processo (as cópias no DuckDB continuam)
          this.onDidChange?.();
        };
        this.onDidChange?.();
        return kernel;
      })();
      this.python = starting;
      starting.catch(() => {
        if (this.python === starting) this.python = undefined;
      });
    }
    return this.python;
  }

  /** O Python já iniciado (para mostrar a versão na célula), sem iniciar um. */
  async startedKernel(): Promise<PythonKernel | undefined> {
    return this.python?.catch(() => undefined);
  }

  async restartPython(): Promise<void> {
    const python = this.python;
    this.python = undefined;
    await (await python?.catch(() => undefined))?.kill();
    this.forgetPython();
    this.onDidChange?.();
  }

  private forgetPython(): void {
    for (const key of [...this.python_.keys()]) this.forgetVariable(key);
    this.undone.clear();
    this.ran.clear();
  }

  async interrupt(): Promise<void> {
    await (await this.startedKernel())?.interrupt();
  }

  /** Remove a pasta temporária de forma síncrona (desativação da extensão). */
  disposeSync(): void {
    void this.python?.then((k) => k.kill(), () => undefined);
    rmSync(this.tmp, { recursive: true, force: true });
  }
}

/** O que se sabe de uma tabela guardada no DuckDB do notebook. */
interface StoredTable {
  /** Como foi escrito. */
  name: string;
  version: number;
  rows?: number;
}

/** Onde espera o resultado de uma célula SQL enquanto a cópia de uma variável do Python ocupa o nome dele. */
const parkedName = (name: string): string => `__dbaser_own_${name}`;

/** Uma tabela do DuckDB do notebook. */
export interface LocalTable {
  name: string;
  rows: number;
  columns: { name: string; type: string }[];
}

/** Uma tabela gravada numa conexão por este notebook. */
export interface WrittenTable {
  connectionId: string;
  parts: string[];
  /** Como a pessoa escreveu (`public.resumo`). */
  text: string;
  rows?: number;
  action?: 'created' | 'appended' | 'overwritten';
  /** Quando foi gravada (ms). */
  at?: number;
  /** De qual nó veio. */
  from?: string;
}

/** Uma tabela que mora numa variável do processo Python. */
export interface PythonHeld extends PyObject {
  /** A célula que a criou ou alterou por último. */
  cell: string;
  version: number;
}

export const writtenKey = (connectionId: string, parts: readonly string[]): string => `${connectionId}\u0000${parts.join('\u0000').toLowerCase()}`;

/** Um resultado de consulta no formato que o Python lê (com a família do tipo, para converter números e datas). */
export function toPayload(result: QueryResult): TablePayload {
  return { format: 'json', columns: result.columns.map((c) => ({ name: c.name, type: c.type, family: typeFamily(c.type) })), rows: result.rows };
}
