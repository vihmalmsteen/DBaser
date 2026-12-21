import type { default as IORedis, RedisOptions } from 'ioredis';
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
import { num, t, tn } from '../core/i18n';
import { describeError, serverFields, serverSettings, TunnelSlot } from './serverFields';
import type { RecordStore } from '../core/records';
import { escapeGlob, formatTtl, parseKeyspace, previewCommand, shapeReply, splitArgs } from './redisCommands';
import { redisRecords } from './redisRecords';
import { redisOnlyReads } from '../core/readOnly';

const DEFAULT_MAX_ROWS = 10_000;
/** Teto de chaves lidas por expansão da árvore (o resto é indicado com um aviso: refine por prefixo). */
const MAX_SCANNED_KEYS = 10_000;
/** Só busca tipo e TTL de até tantas chaves-folha por expansão (cada uma custa 2 comandos). */
const MAX_DETAILED_KEYS = 300;
/** Comandos que deixam a conexão em modo especial e não cabem num cliente de consulta. */
const UNSUPPORTED = new Set(['SUBSCRIBE', 'PSUBSCRIBE', 'SSUBSCRIBE', 'MONITOR', 'SYNC', 'PSYNC']);

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

// Carregada só na primeira conexão Redis.
const ioredis = () => {
  const mod = require('ioredis') as { default?: typeof IORedis } & typeof IORedis;
  return (mod.default ?? mod) as typeof IORedis;
};

class RedisDriver implements Driver {
  readonly kind = 'redis';
  /** Um comando por linha (como num arquivo de redis-cli). */
  readonly splitOptions = { mode: 'lines' as const };
  private main?: IORedis;
  private readonly browsers = new Map<number, Promise<IORedis>>();
  private running = false;
  private cancelRequested = false;

  private readonly slot = new TunnelSlot();
  private recordStore?: RecordStore;

  constructor(private readonly config: ConnectionConfig, private readonly secrets: Secrets) {}

  /** O conteúdo de uma chave na aba de dados: ler, editar célula, inserir e excluir (ver redisRecords.ts). */
  get records(): RecordStore {
    return (this.recordStore ??= redisRecords({ reader: (db) => this.browser(db), writer: (db) => this.open(db) }));
  }

  private settings() {
    return this.slot.settings(this.config, this.secrets, 6379);
  }

  private defaultDb(): number {
    const n = Number(this.settings().database ?? 0);
    return Number.isInteger(n) && n >= 0 ? n : 0;
  }

  private redisOptions(db: number): RedisOptions {
    const s = this.settings();
    return {
      host: s.host,
      port: s.port,
      username: s.user || undefined,
      password: s.password,
      db,
      connectionName: 'DBaser',
      lazyConnect: true,
      connectTimeout: 10_000,
      // Sem reconexão automática nem fila offline: se cair, falha na hora e o ConnectionManager reconecta (isAlive).
      retryStrategy: () => null,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      tls: s.ssl === 'disable' ? undefined : { rejectUnauthorized: s.ssl === 'verify', ...(this.slot.active ? { servername: s.serverName } : {}) },
    };
  }

  private async open(db: number): Promise<IORedis> {
    const client = new (ioredis())(this.redisOptions(db));
    // Sem handler o Node derrubaria o host. Guarda o 1º erro: numa senha errada o connect() só diz "Connection is closed";
    // o motivo de verdade (WRONGPASS, NOAUTH…) sai por este evento.
    let firstError: unknown;
    client.on('error', (e) => {
      firstError ??= e;
    });
    try {
      await client.connect();
    } catch (e) {
      client.disconnect();
      throw new Error(describeError(firstError ?? e));
    }
    return client;
  }

  async connect(): Promise<void> {
    try {
      await this.slot.open(this.config, this.secrets, 6379);
      this.main = await this.open(this.defaultDb());
    } catch (e) {
      await this.slot.close();
      throw e;
    }
  }

  isAlive(): boolean {
    return this.main?.status === 'ready';
  }

  async disconnect(): Promise<void> {
    const all = [this.main, ...(await Promise.all([...this.browsers.values()].map((p) => p.catch(() => undefined))))];
    this.main = undefined;
    this.browsers.clear();
    for (const c of all) c?.disconnect();
    await this.slot.close();
  }

  /** Conexão só para navegar na árvore, uma por banco numérico: não mexe no `SELECT` da conexão de consultas. */
  private browser(db: number): Promise<IORedis> {
    let p = this.browsers.get(db);
    if (!p) {
      p = this.open(db);
      this.browsers.set(db, p);
      p.catch(() => this.browsers.delete(db));
    }
    return p;
  }

  async children(parent?: NodeRef): Promise<TreeNode[]> {
    const path = parent?.path ?? [];
    if (path.length === 0) {
      const dbs = parseKeyspace(await (await this.browser(this.defaultDb())).info('keyspace'));
      if (!dbs.some((d) => d.db === this.defaultDb())) dbs.push({ db: this.defaultDb(), keys: 0 });
      return dbs
        .sort((a, b) => a.db - b.db)
        .map(({ db, keys }) => ({
          ref: { kind: 'database', path: [String(db)] },
          label: `db${db}`,
          description: tn('{0} key', '{0} keys', keys),
          hasChildren: keys > 0,
        }));
    }
    return this.listKeys(Number(path[0]), path.slice(1));
  }

  /** Chaves sob um prefixo, agrupadas pelo próximo segmento separado por ":" (pastas e folhas). */
  private async listKeys(db: number, segments: string[]): Promise<TreeNode[]> {
    const conn = await this.browser(db);
    const prefix = segments.map((s) => `${s}:`).join('');
    const pattern = `${escapeGlob(prefix)}*`;
    const found = new Set<string>();
    let cursor = '0';
    do {
      const [next, keys] = await conn.scan(cursor, 'MATCH', pattern, 'COUNT', 1000);
      cursor = next;
      for (const k of keys) found.add(k);
    } while (cursor !== '0' && found.size < MAX_SCANNED_KEYS);

    const folders = new Map<string, number>();
    const leaves: string[] = [];
    for (const key of found) {
      const rest = key.slice(prefix.length);
      const at = rest.indexOf(':');
      if (at === -1) leaves.push(rest);
      else folders.set(rest.slice(0, at), (folders.get(rest.slice(0, at)) ?? 0) + 1);
    }

    const nodes: TreeNode[] = [...folders.entries()]
      .sort((a, b) => collator.compare(a[0], b[0]))
      .map(([name, count]) => ({
        ref: { kind: 'folder', path: [String(db), ...segments, name] },
        label: name === '' ? t('(empty)') : name,
        description: count >= MAX_SCANNED_KEYS ? t('{0}+ keys', count) : tn('{0} key', '{0} keys', count),
        hasChildren: true,
      }));

    leaves.sort(collator.compare);
    const detailed = leaves.length <= MAX_DETAILED_KEYS ? await this.describeKeys(conn, leaves.map((l) => prefix + l)) : undefined;
    leaves.forEach((leaf, i) => {
      const info = detailed?.[i];
      nodes.push({
        ref: {
          kind: 'key',
          path: [String(db), ...segments, leaf],
          copyText: prefix + leaf,
          ...(info ? { meta: { type: info.type } } : {}),
        },
        label: leaf,
        description: info ? [info.type, info.ttl].filter(Boolean).join(' · ') : undefined,
        hasChildren: false,
      });
    });

    if (found.size >= MAX_SCANNED_KEYS) {
      nodes.push({
        ref: { kind: 'folder', path: [String(db), ...segments, '\u0000mais'] },
        label: t('… ({0} keys read; use prefixes to see the rest)', num(MAX_SCANNED_KEYS)),
        hasChildren: false,
      });
    }
    return nodes;
  }

  private async describeKeys(conn: IORedis, keys: string[]): Promise<Array<{ type: string; ttl: string }>> {
    if (keys.length === 0) return [];
    const pipe = conn.pipeline();
    for (const k of keys) pipe.type(k).pttl(k);
    const res = (await pipe.exec()) ?? [];
    return keys.map((_, i) => ({
      type: String(res[i * 2]?.[1] ?? '?'),
      ttl: formatTtl(Number(res[i * 2 + 1]?.[1] ?? -1)),
    }));
  }

  /** Mostra a chave com o comando certo para o tipo; o `SELECT` garante o banco numérico do nó. */
  async previewQuery(ref: NodeRef, limit: number): Promise<string> {
    const db = Number(ref.path[0]);
    const key = ref.copyText ?? ref.path.slice(1).join(':');
    const type = ref.meta?.type ?? String(await (await this.browser(db)).type(key));
    return `SELECT ${db}\n${previewCommand(type, key, limit)}`;
  }

  async execute(text: string, options: ExecuteOptions = {}): Promise<QueryResult> {
    const redis = this.main;
    if (!redis) throw new Error(t('Connection closed.'));
    const args = splitArgs(text);
    if (args.length === 0) throw new Error(t('Empty command.'));
    const name = args[0]!.toUpperCase();
    if (UNSUPPORTED.has(name)) {
      throw new Error(t('{0} puts the connection in subscription/streaming mode and is not supported here.', name));
    }
    const started = performance.now();
    this.cancelRequested = false;
    this.running = true;
    try {
      const reply = await redis.call(args[0]!, ...args.slice(1));
      return { ...shapeReply(args[0]!, args.slice(1), reply, options.maxRows ?? DEFAULT_MAX_ROWS), durationMs: Math.round(performance.now() - started) };
    } catch (e) {
      if (this.cancelRequested) throw new Error(t('Query canceled.'));
      throw new Error(describeError(e));
    } finally {
      this.running = false;
    }
  }

  /** O Redis não tem "cancelar comando": derruba a conexão (inclusive de um BLPOP bloqueado). O gerenciador reabre na próxima ação. */
  async cancel(): Promise<void> {
    if (!this.running || !this.main) return;
    this.cancelRequested = true;
    this.main.disconnect();
  }
}

export const redisFactory: DriverFactory = {
  kind: 'redis',
  isReadOnly: (line) => redisOnlyReads(splitArgs(line)),
  label: 'Redis',
  icon: 'database',
  language: 'dbaser-redis',
  dataTab: true,
  fields: serverFields({
    port: '6379',
    user: '',
    userOptional: true,
    databaseLabel: t('Numeric database (0 to 15; blank = 0)'),
    databaseIsNumber: true,
    sslModes: ['disable', 'require', 'verify'],
    ssl: 'disable',
  }).map((f) => (f.key === 'user' ? { ...f, label: t('User (ACL; blank = default)') } : f)),
  create: (config, secrets) => new RedisDriver(config, secrets),
};
