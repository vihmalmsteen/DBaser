import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connections';
import { t } from '../core/i18n';
import { findPython, PythonKernel, type PyObject, type TablePayload } from '../core/pythonKernel';
import { typeFamily } from '../core/table';
import type { Driver, QueryResult } from '../core/types';
import { quoteIdent } from '../core/values';
import { isPipelineEngine, type PipelineEngine } from '../drivers/duckdb';
import type { QueryRunner } from './runner';

/** Teto de linhas que um nó guarda (consulta numa conexão, `dbaser.sql`, tabela lida pelo Python sem pyarrow). */
export const pipelineMaxRows = (): number => Math.max(1, vscode.workspace.getConfiguration('dbaser').get<number>('pipeline.maxRows', 1_000_000));

/** Os Pythons a tentar, em ordem: a configuração, o interpretador escolhido na extensão Python, e o do PATH. */
async function pythonCandidates(resource: vscode.Uri): Promise<string[][]> {
  // É um executável: o valor de um .vscode/settings.json (de um repositório clonado) só vale em workspace confiável. Hoje a extensão
  // nem ativa no Modo Restrito (não declara suporte), mas isto não pode depender disso.
  const inspected = vscode.workspace.getConfiguration('dbaser', resource).inspect<string>('python.path');
  const configured = (
    (vscode.workspace.isTrusted ? (inspected?.workspaceFolderValue ?? inspected?.workspaceValue) : undefined) ??
    inspected?.globalValue ??
    ''
  ).trim();
  if (configured) return [[configured]];
  const list: string[][] = [];
  try {
    const ext = vscode.extensions.getExtension('ms-python.python');
    if (ext) {
      const api = (ext.isActive ? ext.exports : await ext.activate()) as {
        environments?: {
          getActiveEnvironmentPath(resource?: vscode.Uri): { path: string } | undefined;
          resolveEnvironment(env: { path: string }): Promise<{ executable?: { uri?: vscode.Uri } } | undefined>;
        };
      };
      const active = api.environments?.getActiveEnvironmentPath(resource);
      if (active) {
        const resolved = await api.environments!.resolveEnvironment(active);
        list.push([resolved?.executable?.uri?.fsPath ?? active.path]);
      }
    }
  } catch {
    /* extensão Python ausente ou com outra API: segue para o PATH */
  }
  list.push(...(process.platform === 'win32' ? [['py', '-3'], ['python']] : [['python3'], ['python']]));
  return list;
}

/**
 * O estado de pipeline de um notebook aberto: o DuckDB em memória (uma conexão efêmera do gerenciador, então o executor, a grade e o
 * autocomplete funcionam nele como em qualquer conexão), quais nós já têm resultado guardado nele e o processo Python.
 * Vive enquanto o notebook está aberto; fechar o notebook descarta tudo (o arquivo não guarda resultados).
 */
export class PipelineSession implements vscode.Disposable {
  readonly localId = `dbaser-local-${randomUUID()}`;
  private readonly tmp = mkdtempSync(join(tmpdir(), 'dbaser-pipeline-'));
  /** nó (minúsculas) → [nome como escrito, versão, linhas]. A versão muda a cada vez que o nó é guardado de novo. */
  private readonly stored = new Map<string, [string, number, number | undefined]>();
  /** As tabelas que moram em variáveis do Python (minúsculas → descrição): puxadas para o DuckDB só quando alguém precisa. */
  private readonly python_ = new Map<string, PythonHeld>();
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
    if (this.notebook.uri.scheme === 'file') return dirname(this.notebook.uri.fsPath);
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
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

  has(name: string): boolean {
    return this.stored.has(name.toLowerCase());
  }

  /** Os nós guardados com a versão (o Python transforma os citados em variáveis), menos `except` (a própria célula). */
  versions(except?: string): Record<string, number> {
    const out: Record<string, number> = {};
    // o que mora no Python já está lá como variável: a cópia no DuckDB (puxada para uma célula Local) não volta por cima dela
    for (const [key, [name, version]] of this.stored) if (key !== except?.toLowerCase() && !this.python_.has(key)) out[name] = version;
    return out;
  }

  // ---- tabelas que moram no processo Python ---------------------------------------------------------------------------------

  /** Anota as tabelas que uma célula Python criou ou alterou (a versão sobe: a cópia no DuckDB, se houver, deixa de valer). */
  setPythonObjects(cellUri: string, objects: readonly PyObject[]): void {
    for (const o of objects) {
      const key = o.name.toLowerCase();
      this.python_.set(key, { ...o, cell: cellUri, version: ++this.seq, pulled: undefined });
    }
    this.onDidChange?.();
  }

  pythonObject(name: string): PythonHeld | undefined {
    return this.python_.get(name.toLowerCase());
  }

  pythonObjects(): PythonHeld[] {
    return [...this.python_.values()];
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
    if (!held || (held.pulled === held.version && this.has(name))) return;
    const kernel = await this.startedKernel();
    if (!kernel?.alive) throw new Error(t('{0} lived in the Python process, which was restarted: run its cell again.', held.name));
    const payload = (await kernel.op('export', held.name)) as TablePayload;
    await this.storePayload(held.name, payload);
    held.pulled = held.version;
    this.markStored(held.name, held.rows);
  }

  /** Apaga a variável do Python (e a cópia no DuckDB, se houver). */
  async dropPython(name: string): Promise<void> {
    const held = this.python_.get(name.toLowerCase());
    if (!held) return;
    await (await this.startedKernel())?.op('del', held.name).catch(() => undefined);
    this.python_.delete(name.toLowerCase());
    if (this.has(name)) await this.dropTable(name);
    else this.onDidChange?.();
  }

  /** Renomeia a variável do Python (e a cópia no DuckDB, se houver). */
  async renamePython(from: string, to: string): Promise<void> {
    const held = this.python_.get(from.toLowerCase());
    if (!held) return;
    const kernel = await this.startedKernel();
    if (kernel?.alive) await kernel.op('rename', held.name, { to });
    this.python_.delete(from.toLowerCase());
    this.python_.set(to.toLowerCase(), { ...held, name: to });
    if (this.has(from)) await this.renameTable(from, to);
    else this.onDidChange?.();
  }

  /** O nó `name` acabou de ser gravado no DuckDB (por quem chamou), com `rows` linhas. */
  markStored(name: string, rows?: number): void {
    this.stored.set(name.toLowerCase(), [name, ++this.seq, rows]);
    this.onDidChange?.();
  }

  /** Quantas linhas o nó guardado tem (`undefined`: não está guardado). */
  rowsOf(name: string): number | undefined {
    return this.stored.get(name.toLowerCase())?.[2];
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
    this.markStored(name, result.rowCount);
  }

  async storePayload(name: string, payload: TablePayload): Promise<void> {
    if (payload.format === 'parquet') {
      try {
        await this.withEngine((e) => e.importParquet(name, payload.path));
      } finally {
        await rm(payload.path, { force: true }).catch(() => undefined);
      }
    } else {
      await this.withEngine((e) => e.importRows(name, { columns: payload.columns.map((c) => ({ name: c.name, type: c.type })), rows: payload.rows }));
    }
    this.markStored(name, await this.count(name));
  }

  /** Uma tabela de trabalho (o que uma célula Python mostra): não é nó, não aparece em Objetos (o nome começa com `__dbaser`). */
  async storeView(name: string, payload: TablePayload): Promise<void> {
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
    if (!this.has(name)) return;
    await this.dropTable(name);
  }

  /** Apaga uma tabela qualquer do DuckDB do notebook (nó, `dbaser.save` ou sem célula). */
  async dropTable(name: string): Promise<void> {
    await this.withEngine((e) => e.dropTable(name));
    this.stored.delete(name.toLowerCase());
    this.saved.delete(name.toLowerCase());
    this.onDidChange?.();
  }

  async rename(from: string, to: string): Promise<void> {
    if (!this.has(from)) return;
    await this.renameTable(from, to);
  }

  /** Renomeia uma tabela qualquer do DuckDB do notebook; o que se sabe dela (versão, linhas, `dbaser.save`) vai junto. */
  async renameTable(from: string, to: string): Promise<void> {
    await this.withEngine((e) => e.execute(`ALTER TABLE ${quoteIdent(from)} RENAME TO ${quoteIdent(to)}`));
    const entry = this.stored.get(from.toLowerCase());
    this.stored.delete(from.toLowerCase());
    if (entry) this.stored.set(to.toLowerCase(), [to, entry[1], entry[2]]);
    if (this.saved.delete(from.toLowerCase())) this.saved.add(to.toLowerCase());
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
        rows: this.rowsOf(String(name)) ?? Number(estimated),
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

  /** Um nó (ou tabela salva com `dbaser.save`) para o Python: Parquet se ele tem pandas + pyarrow, senão linhas em JSON. */
  async tablePayload(name: string, parquet: boolean): Promise<TablePayload> {
    if (parquet) {
      const path = join(this.tmp, `${randomUUID()}.parquet`);
      await this.withEngine((e) => e.exportParquet(name, path));
      return { format: 'parquet', path };
    }
    return toPayload(await this.withEngine((e) => e.execute(`SELECT * FROM ${quoteIdent(name)}`, { maxRows: pipelineMaxRows() })));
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
          this.python_.clear(); // as variáveis morreram com o processo (as cópias no DuckDB continuam)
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
    this.python_.clear();
    this.onDidChange?.();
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
  /** A versão que está copiada no DuckDB do notebook (se foi puxada). */
  pulled?: number;
}

export const writtenKey = (connectionId: string, parts: readonly string[]): string => `${connectionId}\u0000${parts.join('\u0000').toLowerCase()}`;

/** Um resultado de consulta no formato que o Python lê (com a família do tipo, para converter números e datas). */
export function toPayload(result: QueryResult): TablePayload {
  return { format: 'json', columns: result.columns.map((c) => ({ name: c.name, type: c.type, family: typeFamily(c.type) })), rows: result.rows };
}
