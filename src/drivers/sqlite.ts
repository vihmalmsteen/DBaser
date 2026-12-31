import { fork, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { sqliteDialect } from '../core/dialects';
import { locale, t, tn } from '../core/i18n';
import type { ConnectionConfig, Driver, DriverFactory, DdlOptions, ExecuteOptions, IndexInfo, NodeRef, QueryResult, TableDdl, TableInfo, TreeNode } from '../core/types';
import type { ErdModel } from '../core/erd';
import { sqlitePlanText } from '../core/explain';
import { erdFromTree } from './erdFromTree';
import { quoteIdent, quoteLiteral } from '../core/values';
import { READ_ONLY_SESSION, sqlReadOnly } from '../core/readOnly';

const DEFAULT_MAX_ROWS = 10_000;

export const SQLITE_EXTENSIONS = ['sqlite', 'sqlite3', 'db', 'db3', 's3db'];

/** Onde está o worker: ao lado do bundle (extensão instalada) ou em out/ (rodando os testes direto dos fontes). */
function workerPath(): string {
  const found = [join(__dirname, 'sqliteWorker.js'), join(__dirname, '..', '..', 'out', 'sqliteWorker.js')].find(existsSync);
  if (!found) throw new Error(t('sqliteWorker.js not found. Run "npm run build".'));
  return found;
}

interface Pending {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
}

/**
 * SQLite via processo filho. Motivo: `node:sqlite` é síncrono — no host de extensões uma consulta longa travaria o
 * VS Code inteiro e não haveria como cancelar. No filho, o host fica livre e cancelar = matar o processo, o que
 * funciona até no meio de um único passo nativo (um count(*) gigante, por exemplo). A próxima chamada reabre o banco.
 */
class SqliteDriver implements Driver {
  readonly kind = 'sqlite';
  /** CREATE TRIGGER ... BEGIN ...; ...; END: o `;` do corpo não termina o comando. */
  readonly splitOptions = { compoundBlocks: true };
  readonly dialect = sqliteDialect;
  private child?: ChildProcess;
  private starting?: Promise<void>;
  private seq = 0;
  private readonly pending = new Map<number, Pending>();
  private cancelling = false;
  /** O processo cancelado ainda está saindo: resolve quando ele sair. */
  private leaving?: Promise<void>;
  private left?: () => void;

  constructor(private readonly config: ConnectionConfig) {}

  private get path(): string {
    return String(this.config.options.path ?? ':memory:');
  }

  async connect(): Promise<void> {
    await this.ensureChild();
  }

  async serverVersion(): Promise<string | undefined> {
    const v = (await this.execute('SELECT sqlite_version()', { maxRows: 1 })).rows[0]?.[0];
    return typeof v === 'string' ? v : undefined;
  }

  async disconnect(): Promise<void> {
    const child = this.child;
    if (!child) return;
    try {
      // Fecha o banco com gentileza (checkpoint do WAL); se travar, o kill resolve.
      await Promise.race([this.call('close', []), new Promise((r) => setTimeout(r, 1000))]);
    } catch {
      /* já caiu */
    }
    child.kill();
  }

  async children(parent?: NodeRef): Promise<TreeNode[]> {
    await this.ensureChild();
    return this.call('children', [parent ?? null]);
  }

  async browse(parent?: NodeRef): Promise<TreeNode[]> {
    await this.ensureChild();
    return this.call('browse', [parent ?? null]);
  }

  async definition(ref: NodeRef): Promise<string> {
    await this.ensureChild();
    return this.call('definition', [ref]);
  }

  async tableInfo(ref: NodeRef): Promise<TableInfo> {
    await this.ensureChild();
    return this.call('tableInfo', [ref]);
  }

  async execute(text: string, options: ExecuteOptions = {}): Promise<QueryResult> {
    await this.ensureChild();
    return this.call('execute', [text, options.maxRows ?? DEFAULT_MAX_ROWS]);
  }

  /** Termina quando o processo saiu, para o cancelamento nunca atingir a consulta seguinte. */
  async cancel(): Promise<void> {
    if (!this.cancelling) {
      if (!this.child || this.pending.size === 0) return;
      this.cancelling = true;
      this.leaving = new Promise((done) => (this.left = done));
      this.child.kill();
    }
    await this.leaving;
  }

  previewQuery(ref: NodeRef, limit: number): string {
    return `SELECT * FROM ${quoteIdent(ref.path[0] ?? '')} LIMIT ${limit}`;
  }

  /** O SQLite guarda o texto do CREATE como foi escrito (sqlite_master): é o DDL exato, com defaults, checks, chaves e triggers. */
  async ddl(ref: NodeRef, options: DdlOptions = {}): Promise<TableDdl> {
    const name = ref.path[0];
    if (!name) throw new Error(t('Invalid table.'));
    const own = await this.execute(`SELECT sql FROM sqlite_master WHERE name = ${quoteLiteral(name)} AND type IN ('table', 'view')`);
    const create = own.rows[0]?.[0];
    if (typeof create !== 'string') throw new Error(t('Could not read the DDL of {0}', name));
    const idx = await this.execute(`SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ${quoteLiteral(name)} AND sql IS NOT NULL ORDER BY name`);
    const trg = await this.execute(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ${quoteLiteral(name)} AND sql IS NOT NULL ORDER BY name`);
    const notes: string[] = [];
    if (trg.rows.length > 0 && options.triggers === false) notes.push(tn('{0} trigger omitted (option off)', '{0} triggers omitted (option off)', trg.rows.length));
    return {
      create,
      after: idx.rows.map((r) => String(r[0])),
      ...(options.triggers === false ? {} : { triggers: trg.rows.map((r) => String(r[0])) }),
      notes,
    };
  }

  async indexes(ref: NodeRef): Promise<IndexInfo[]> {
    const table = ref.path[0];
    if (!table) throw new Error(t('Invalid table.'));
    const r = await this.execute(
      `SELECT l.name, l."unique", l.origin, l.partial,
              (SELECT group_concat(name, char(31)) FROM (SELECT name FROM pragma_index_info(l.name) ORDER BY seqno))
       FROM pragma_index_list(${quoteLiteral(table)}) l ORDER BY l.seq`,
    );
    const out: IndexInfo[] = r.rows.map(([name, unique, origin, partial, cols]) => ({
      name: String(name),
      columns: cols === null ? [] : String(cols).split('\u001f'),
      unique: Number(unique) === 1,
      primary: origin === 'pk',
      ...(Number(partial) === 1 ? { definition: t('partial index') } : {}),
    }));
    // A chave primária de uma tabela com rowid (INTEGER PRIMARY KEY) é a própria tabela: não aparece como índice.
    if (!out.some((i) => i.primary)) {
      const info = await this.tableInfo(ref);
      if (info.primaryKey.length > 0) out.unshift({ name: 'PRIMARY KEY', columns: info.primaryKey, unique: true, primary: true, method: 'rowid' });
    }
    return out;
  }

  erd(ref: NodeRef | undefined, options: { maxTables?: number } = {}): Promise<ErdModel> {
    return erdFromTree(this, t('SQLite database'), ref, options.maxTables);
  }

  async explain(statement: string, options: { analyze: boolean }): Promise<string> {
    if (options.analyze) throw new Error(t('SQLite only shows the estimated plan (EXPLAIN QUERY PLAN), without running it.'));
    return sqlitePlanText(await this.execute(`EXPLAIN QUERY PLAN ${statement}`, { maxRows: 5000 }));
  }

  /** Garante um filho vivo com o banco aberto (cria de novo depois de cancelamento ou queda). */
  private async ensureChild(): Promise<void> {
    if (this.cancelling) await this.leaving; // o processo que está saindo ainda aceita mensagens, e a consulta nova morreria com ele
    if (this.child?.connected) return;
    this.starting ??= this.spawn().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async spawn(): Promise<void> {
    const child = fork(workerPath(), [], {
      // No host do VS Code, process.execPath é o Code.exe: sem esta variável ele abriria outra janela em vez de rodar o script.
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ...(locale() === 'en' ? {} : { DBASER_LANG: locale() }) }, // o filho fala o idioma da interface (ver sqliteWorker.ts)
      execArgv: [], // não herda --inspect & cia. do host
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    let stderr = '';
    child.stderr?.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-2000);
    });
    child.on('message', (m: { id: number; result?: unknown; error?: string }) => {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.error !== undefined) p.reject(new Error(m.error));
      else p.resolve(m.result);
    });
    const died = (why: string) => {
      if (this.child !== child) return;
      this.child = undefined;
      const cancelled = this.cancelling;
      this.cancelling = false;
      this.left?.();
      const error = new Error(
        cancelled
          ? `${t('Query canceled.')}${this.path === ':memory:' ? ` ${t('(In an in-memory database, the contents are discarded on cancel.)')}` : ''}`
          : stderr
            ? t('The SQLite process exited ({0}): {1}', why, stderr.trim())
            : t('The SQLite process exited ({0}).', why),
      );
      for (const p of this.pending.values()) p.reject(error);
      this.pending.clear();
    };
    child.on('exit', (code, signal) => died(signal ?? t('code {0}', code)));
    child.on('error', (e) => died(e.message));

    this.child = child;
    try {
      await this.call('open', [this.path, false]);
    } catch (e) {
      child.kill();
      this.child = undefined;
      throw e;
    }
  }

  private call<T>(method: string, args: unknown[]): Promise<T> {
    const child = this.child;
    if (!child?.connected) return Promise.reject(new Error(t('Connection closed.')));
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      child.send({ id, method, args }, (err) => {
        if (err) {
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }
}

export const sqliteFactory: DriverFactory = {
  kind: 'sqlite',
  isReadOnly: sqlReadOnly('sqlite'),
  readOnlySession: READ_ONLY_SESSION.sqlite,
  dataTab: true,
  erd: 'root',
  label: t('SQLite (.db/.sqlite file)'),
  icon: 'archive',
  fields: [
    {
      key: 'path',
      label: t('SQLite file (choose or create)'),
      type: 'file',
      required: true,
      allowNew: true,
      filters: { SQLite: SQLITE_EXTENSIONS },
    },
  ],
  create: (config) => new SqliteDriver(config),
};
