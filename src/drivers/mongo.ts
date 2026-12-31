import type { MongoClient } from 'mongodb';
import type {
  ConnectionConfig,
  Driver,
  DriverFactory,
  ExecuteOptions,
  NodeRef,
  QueryResult,
  Secrets,
  TreeNode,
} from '../core/types';
import { t } from '../core/i18n';
import { rewriteUri, tunnelTarget } from '../core/mongoUri';
import { describeError, sshFields, sshSettings, TunnelSlot } from './serverFields';
import type { RecordStore } from '../core/records';
import { runShell } from './mongoShell';
import { isSystemCollection, mongoRecords, SYSTEM_DATABASES } from './mongoRecords';
import { docsToResult, typeOfValue, valueToResult } from './mongoValues';
import { mongoOnlyReads } from './mongoReadOnly';

const DEFAULT_MAX_ROWS = 10_000;
/** Documentos lidos para deduzir os campos de uma coleção (o Mongo não tem schema). */
const SAMPLE_SIZE = 50;

// Carregada só na primeira conexão Mongo.
const mongodb = () => require('mongodb') as typeof import('mongodb');

class MongoDriver implements Driver {
  readonly kind = 'mongodb';
  /** Linhas em branco separam consultas (cada bloco é um script, como num arquivo do mongosh). */
  readonly splitOptions = { mode: 'blocks' as const };
  private client?: MongoClient;
  private alive = false;
  private abort?: AbortController;
  private cancelRequested = false;
  private readonly slot = new TunnelSlot();
  private recordStore?: RecordStore;

  constructor(private readonly config: ConnectionConfig, private readonly secrets: Secrets) {}

  /** Os documentos de uma coleção na aba de dados: ler, editar célula, inserir e excluir (ver mongoRecords.ts). */
  get records(): RecordStore {
    return (this.recordStore ??= mongoRecords({ client: () => this.mongo(), defaultDb: () => this.defaultDb() }));
  }

  private defaultDb(): string {
    const db = this.config.options.database;
    return typeof db === 'string' && db.trim() ? db.trim() : (this.client?.options.dbName ?? 'test');
  }

  async connect(): Promise<void> {
    const original = (this.secrets.uri ?? '').trim();
    if (!original) throw new Error(t('The connection string is missing (mongodb://… or mongodb+srv://…).'));
    let uri = original;
    const ssh = sshSettings(this.config, this.secrets);
    if (ssh) {
      const target = tunnelTarget(original);
      uri = rewriteUri(original, await this.slot.openTo(ssh, target));
    }
    const client = new (mongodb().MongoClient)(uri, {
      appName: 'DBaser',
      serverSelectionTimeoutMS: 10_000,
      connectTimeoutMS: 10_000,
    });
    client.on('close', () => {
      this.alive = false;
    });
    try {
      await client.connect();
      await client.db('admin').command({ ping: 1 }); // connect() não autentica sozinho: o ping confirma usuário e senha
    } catch (e) {
      await client.close().catch(() => undefined);
      await this.slot.close();
      throw new Error(describeError(e));
    }
    this.client = client;
    this.alive = true;
  }

  isAlive(): boolean {
    return this.alive;
  }

  async disconnect(): Promise<void> {
    this.alive = false;
    const client = this.client;
    this.client = undefined;
    await client?.close().catch(() => undefined);
    await this.slot.close();
  }

  private mongo(): MongoClient {
    if (!this.client) throw new Error(t('Connection closed.'));
    return this.client;
  }

  /**
   * A árvore: a mesma lista do `children` (que o autocomplete usa) e, no fim, marcados "sistema", os bancos do próprio MongoDB (admin, config,
   * local) e as coleções `system.*` de cada banco. Os bancos do sistema só aparecem se o usuário pode vê-los (`authorizedDatabases`).
   */
  async browse(parent?: NodeRef): Promise<TreeNode[]> {
    const nodes = await this.children(parent);
    const path = parent?.path ?? [];
    try {
      if (path.length === 0) {
        const res = await this.mongo().db('admin').admin().listDatabases({ nameOnly: true, authorizedDatabases: true });
        const system = res.databases.map((d) => d.name).filter((n) => SYSTEM_DATABASES.has(n)).sort();
        return [...nodes, ...system.map((name): TreeNode => ({ ref: { kind: 'database', path: [name] }, label: name, description: t('system'), hasChildren: true }))];
      }
      if (path.length === 1 && parent?.kind === 'database') {
        const db = path[0]!;
        const system = (await this.mongo().db(db).listCollections({}, { nameOnly: false }).toArray())
          .filter((c) => isSystemCollection('', c.name))
          .sort((a, b) => a.name.localeCompare(b.name));
        return [
          ...nodes,
          ...system.map((c): TreeNode => ({ ref: { kind: c.type === 'view' ? 'view' : 'collection', path: [db, c.name] }, label: c.name, description: t('system'), hasChildren: true })),
        ];
      }
    } catch (e) {
      throw new Error(describeError(e));
    }
    return nodes;
  }

  async children(parent?: NodeRef): Promise<TreeNode[]> {
    const client = this.mongo();
    const path = parent?.path ?? [];
    try {
      if (path.length === 0) {
        const res = await client.db('admin').admin().listDatabases({ nameOnly: true, authorizedDatabases: true });
        const names = new Set(res.databases.map((d) => d.name).filter((n) => !SYSTEM_DATABASES.has(n)));
        names.add(this.defaultDb()); // o banco da conexão aparece mesmo vazio (o Mongo só "cria" ao gravar)
        return [...names]
          .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
          .map((name) => ({ ref: { kind: 'database', path: [name] }, label: name, hasChildren: true }));
      }
      if (path.length === 1) {
        const cols = await client.db(path[0]).listCollections({}, { nameOnly: false }).toArray();
        return cols
          .filter((c) => !c.name.startsWith('system.'))
          .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
          .map((c) => ({
            ref: { kind: c.type === 'view' ? 'view' : 'collection', path: [path[0]!, c.name] },
            label: c.name,
            description: c.type === 'timeseries' ? t('time series') : undefined,
            hasChildren: true,
          }));
      }
      return await this.sampleFields(path[0]!, path[1]!);
    } catch (e) {
      throw new Error(describeError(e));
    }
  }

  /** Mongo não tem schema: os "campos" vêm de uma amostra dos primeiros documentos. */
  private async sampleFields(db: string, collection: string): Promise<TreeNode[]> {
    const docs = await this.mongo().db(db).collection(collection).find({}, { limit: SAMPLE_SIZE }).toArray();
    const types = new Map<string, Set<string>>();
    for (const doc of docs) {
      for (const [k, v] of Object.entries(doc)) {
        if (!types.has(k)) types.set(k, new Set());
        types.get(k)!.add(typeOfValue(v));
      }
    }
    const names = [...types.keys()];
    if (names.includes('_id')) names.splice(0, names.length, '_id', ...names.filter((n) => n !== '_id'));
    return names.map((name) => ({
      ref: { kind: 'column', path: [db, collection, name] },
      label: name,
      description: [...types.get(name)!].join(' | '),
      hasChildren: false,
    }));
  }

  previewQuery(ref: NodeRef, limit: number): string {
    const [db, collection] = ref.path;
    return `db.getSiblingDB(${JSON.stringify(db)}).getCollection(${JSON.stringify(collection)}).find({}).limit(${limit})`;
  }

  async execute(text: string, options: ExecuteOptions = {}): Promise<QueryResult> {
    const client = this.mongo();
    const max = options.maxRows ?? DEFAULT_MAX_ROWS;
    const started = performance.now();
    const abort = new AbortController();
    this.abort = abort;
    this.cancelRequested = false;
    try {
      const out = await runShell(text, { client, defaultDb: this.defaultDb(), maxRows: max, signal: abort.signal });
      const shaped = out.kind === 'docs' ? docsToResult(out.docs, max, out.truncated) : valueToResult(out.value, max);
      return { ...shaped, durationMs: Math.round(performance.now() - started) };
    } catch (e) {
      if (this.cancelRequested) throw new Error(t('Query canceled.'));
      throw new Error(describeError(e));
    } finally {
      if (this.abort === abort) this.abort = undefined;
    }
  }

  async cancel(): Promise<void> {
    if (!this.abort) return;
    this.cancelRequested = true;
    this.abort.abort();
  }
}

export const mongoFactory: DriverFactory = {
  kind: 'mongodb',
  isReadOnly: mongoOnlyReads,
  label: 'MongoDB',
  icon: 'database',
  language: 'javascript',
  dataTab: true,
  fields: [
    {
      key: 'uri',
      label: t('Connection string (mongodb://… or mongodb+srv://…; may contain user and password)'),
      type: 'password',
      secret: true,
      required: true,
      placeholder: t('mongodb://user:password@localhost:27017/?authSource=admin'),
    },
    { key: 'database', label: t('Default database for `db` in queries (blank = the one in the connection string)'), type: 'text' },
    ...sshFields(),
  ],
  create: (config, secrets) => new MongoDriver(config, secrets),
};
