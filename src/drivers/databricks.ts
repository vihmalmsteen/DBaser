import { lookup } from 'node:dns/promises';
import type {
  Column,
  ConnectionConfig,
  Driver,
  DriverFactory,
  ExecuteOptions,
  JsonValue,
  NodeRef,
  QueryResult,
  Secrets,
  TreeNode,
} from '../core/types';
import { planText } from '../core/explain';
import { t } from '../core/i18n';
import { toJsonValue } from '../core/values';
import { describeError } from './serverFields';
import { sqlReadOnly } from '../core/readOnly';

const DEFAULT_MAX_ROWS = 10_000;
/** Linhas pedidas por lote ao servidor. */
const FETCH_BATCH = 10_000;
const TREE_MAX_ROWS = 50_000;
/**
 * Tempo máximo para conectar. O SDK repete requisições por até 15 minutos (padrão dele), então um token ou host errados
 * pareceriam um travamento. Um warehouse desligado pode demorar mais que isto para iniciar: nesse caso a mensagem
 * orienta a tentar de novo (ele continua iniciando).
 */
const CONNECT_TIMEOUT_MS = 60_000;

/** Pontos de injeção (testes): o SDK, a checagem de DNS e o limite de tempo da conexão. */
export interface DatabricksDeps {
  loadSdk: () => DatabricksSdk;
  resolveHost: (host: string) => Promise<unknown>;
  connectTimeoutMs: number;
}

// ---------------------------------------------------------------------------------------------------------------------
// O que o driver usa do SDK `@databricks/sql`. Declarado aqui (e não importado) para o SDK poder ser trocado por um de
// mentira nos testes, e para o SDK (grande) só carregar na primeira conexão Databricks.
// ---------------------------------------------------------------------------------------------------------------------
export interface SdkColumn {
  columnName: string;
  typeDesc?: { types?: Array<{ primitiveEntry?: { type?: number; typeQualifiers?: { qualifiers?: Record<string, { i32Value?: number }> } } }> };
}
export interface SdkOperation {
  fetchChunk(options?: { maxRows?: number }): Promise<Array<Record<string, unknown>>>;
  hasMoreRows(): Promise<boolean>;
  getSchema(): Promise<{ columns?: SdkColumn[] } | null>;
  cancel(): Promise<unknown>;
  close(): Promise<unknown>;
}
export interface SdkSession {
  executeStatement(statement: string, options?: Record<string, unknown>): Promise<SdkOperation>;
  close(): Promise<unknown>;
}
export interface SdkClient {
  connect(options: Record<string, unknown>): Promise<unknown>;
  openSession(options?: Record<string, unknown>): Promise<SdkSession>;
  close(): Promise<unknown>;
  on(event: string, listener: (error: unknown) => void): unknown;
}
export interface DatabricksSdk {
  DBSQLClient: new () => SdkClient;
}

const defaultSdk = (): DatabricksSdk => require('@databricks/sql') as DatabricksSdk;

/** TTypeId do protocolo Thrift → nome SQL. */
const TYPE_NAMES: Record<number, string> = {
  0: 'boolean', 1: 'tinyint', 2: 'smallint', 3: 'int', 4: 'bigint', 5: 'float', 6: 'double', 7: 'string', 8: 'timestamp',
  9: 'binary', 10: 'array', 11: 'map', 12: 'struct', 13: 'union', 14: 'user_defined', 15: 'decimal', 16: 'void', 17: 'date',
  18: 'varchar', 19: 'char', 20: 'interval year to month', 21: 'interval day to second',
};

function typeName(c: SdkColumn): string {
  const entry = c.typeDesc?.types?.[0]?.primitiveEntry;
  const name = TYPE_NAMES[entry?.type ?? -1] ?? '';
  if (name === 'decimal') {
    const q = entry?.typeQualifiers?.qualifiers;
    const precision = q?.precision?.i32Value;
    const scale = q?.scale?.i32Value;
    if (precision !== undefined) return `decimal(${precision},${scale ?? 0})`;
  }
  return name;
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** Valor do SDK → JSON. Datas são instantes: mostradas em UTC, como o servidor guarda. */
function convert(v: unknown, type: string): JsonValue {
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return null;
    const date = `${pad(v.getUTCFullYear(), 4)}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}`;
    if (type === 'date') return date;
    const ms = v.getUTCMilliseconds();
    return `${date} ${pad(v.getUTCHours())}:${pad(v.getUTCMinutes())}:${pad(v.getUTCSeconds())}${ms ? `.${pad(ms, 3)}` : ''}`;
  }
  // Int64 do node-int64 (caminho antigo do SDK): o toJsonValue não saberia lê-lo.
  if (v !== null && typeof v === 'object' && (v as { constructor?: { name?: string } }).constructor?.name === 'Int64') return String(v);
  return toJsonValue(v);
}

const ident = (name: string) => `\`${name.replace(/`/g, '``')}\``;
/** O catálogo das tabelas de sistema do Unity Catalog e o esquema de metadados de cada catálogo: na árvore, no fim e marcados "sistema". */
const SYSTEM_CATALOG = 'system';
const SYSTEM_SCHEMA = 'information_schema';
const literal = (text: string) => `'${text.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/** Aceita o host puro ou colado como URL (https://adb-….azuredatabricks.net/?o=123). */
export function normalizeHost(raw: string): string {
  const text = raw.trim();
  if (!text.includes('://')) return text.replace(/\/.*$/, '');
  try {
    return new URL(text).hostname;
  } catch {
    return text;
  }
}

/** Estado de uma execução: permite cancelar mesmo antes de o SDK devolver a operação (ele pode estar em retentativas). */
interface Run {
  cancelled: boolean;
  op?: SdkOperation;
  abort?: () => void;
}

interface Fetched {
  columns: Column[];
  rows: JsonValue[][];
  truncated: boolean;
}

export class DatabricksDriver implements Driver {
  readonly kind = 'databricks';
  /** O Spark SQL aceita \' dentro de string. */
  readonly splitOptions = { backslashEscapes: true };
  private client?: SdkClient;
  private session?: SdkSession;
  private alive = false;
  /** Execução em andamento (para cancelar). */
  private run?: Run;

  private readonly deps: DatabricksDeps;

  constructor(private readonly config: ConnectionConfig, private readonly secrets: Secrets, deps: Partial<DatabricksDeps> = {}) {
    this.deps = { loadSdk: defaultSdk, resolveHost: (h) => lookup(h), connectTimeoutMs: CONNECT_TIMEOUT_MS, ...deps };
  }

  private opt(key: string): string | undefined {
    const v = this.config.options[key];
    return typeof v === 'string' && v.trim() ? v.trim() : undefined;
  }

  async connect(): Promise<void> {
    const host = this.opt('host');
    const httpPath = this.opt('httpPath');
    if (!host || !httpPath) throw new Error(t('The server (host) and the HTTP path of the SQL warehouse are missing.'));
    const auth = this.authOptions();

    const hostname = normalizeHost(host);
    await this.checkHost(hostname);

    const client = new (this.deps.loadSdk().DBSQLClient)();
    client.on('error', () => {
      this.alive = false;
    });
    // O login pelo navegador depende de uma pessoa: espera bem mais.
    const timeoutMs = auth.interactive ? this.deps.connectTimeoutMs * 5 : this.deps.connectTimeoutMs;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              auth.interactive
                ? t('The browser sign-in was not completed within {0} s. Try connecting again and finish the sign-in in the browser window that opens.', Math.round(timeoutMs / 1000))
                : t(
                    'No response from Databricks within {0}. Check the server, the HTTP path and the credentials; if the SQL warehouse was off, it is starting — try again in a few moments.',
                    timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)} s` : `${timeoutMs} ms`,
                  ),
            ),
          ),
        timeoutMs,
      );
    });
    try {
      const opening = (async () => {
        await client.connect({
          host: hostname,
          path: httpPath.startsWith('/') ? httpPath : `/${httpPath}`,
          ...auth.options,
          userAgentEntry: 'DBaser',
          // BIGINT como bigint e DECIMAL como texto exato, em vez de arredondar para número JS.
          preserveBigNumericPrecision: true,
        });
        return client.openSession({ initialCatalog: this.opt('catalog'), initialSchema: this.opt('schema') });
      })();
      opening.catch(() => undefined); // se o limite de tempo vencer, a falha tardia não pode virar rejeição não tratada
      this.session = await Promise.race([opening, timeout]);
    } catch (e) {
      await client.close().catch(() => undefined);
      throw new Error(databricksMessage(e));
    } finally {
      clearTimeout(timer);
    }
    this.client = client;
    this.alive = true;
  }

  /**
   * Como autenticar: token pessoal (padrão, e o de conexões antigas), login OAuth pelo navegador (usuário) ou OAuth de
   * máquina (service principal: client ID + secret).
   */
  private authOptions(): { options: Record<string, unknown>; interactive: boolean } {
    const mode = this.opt('authType');
    if (mode === 'oauth-u2m') return { options: { authType: 'databricks-oauth' }, interactive: true };
    if (mode === 'oauth-m2m') {
      const clientId = this.opt('oauthClientId');
      const clientSecret = this.secrets.oauthClientSecret;
      if (!clientId || !clientSecret) throw new Error(t('The client ID and client secret of the service principal (machine OAuth) are missing.'));
      return { options: { authType: 'databricks-oauth', oauthClientId: clientId, oauthClientSecret: clientSecret }, interactive: false };
    }
    const token = this.secrets.token;
    if (!token) throw new Error(t('The personal access token is missing.'));
    return { options: { token }, interactive: false };
  }

  /** Host digitado errado falha na hora (o SDK levaria ~30 s de retentativas). Atrás de proxy não dá para saber: pula. */
  private async checkHost(hostname: string): Promise<void> {
    if (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy) return;
    try {
      await this.deps.resolveHost(hostname);
    } catch {
      throw new Error(t('Could not find the server "{0}". Check the "Server hostname" of the SQL warehouse (e.g. adb-1234567890.1.azuredatabricks.net).', hostname));
    }
  }

  isAlive(): boolean {
    return this.alive;
  }

  async disconnect(): Promise<void> {
    this.alive = false;
    const { session, client } = this;
    this.session = undefined;
    this.client = undefined;
    await session?.close().catch(() => undefined);
    await client?.close().catch(() => undefined);
  }

  /** Roda um comando e lê até `max` linhas (+1 para saber se houve mais), cancelando o resto no servidor. */
  private async fetch(sql: string, max: number, run?: Run): Promise<Fetched> {
    const session = this.session;
    if (!session) throw new Error(t('Connection closed.'));
    const op = await session.executeStatement(sql, { runAsync: true });
    if (run) {
      run.op = op;
      if (run.cancelled) {
        // Cancelado enquanto o SDK ainda enviava o comando: desfaz agora que ele existe.
        await op.cancel().catch(() => undefined);
        await op.close().catch(() => undefined);
        throw new Error(t('Query canceled.'));
      }
    }
    let truncated = false;
    try {
      const schema = await op.getSchema(); // espera o comando terminar de planejar/executar
      const columns = (schema?.columns ?? []).map((c) => ({ name: c.columnName, type: typeName(c) }));
      const rows: JsonValue[][] = [];
      if (columns.length > 0) {
        for (;;) {
          const chunk = await op.fetchChunk({ maxRows: Math.min(FETCH_BATCH, max + 1 - rows.length) });
          for (const record of chunk) {
            if (rows.length >= max) {
              truncated = true;
              break;
            }
            rows.push(columns.map((c) => convert(record[c.name], c.type)));
          }
          if (truncated || !(await op.hasMoreRows())) break;
        }
      }
      return { columns, rows, truncated };
    } finally {
      if (run && run.op === op) run.op = undefined;
      if (truncated) await op.cancel().catch(() => undefined);
      await op.close().catch(() => undefined);
    }
  }

  /** Consulta de metadados: linhas como arrays (por posição, para não depender dos nomes das colunas). */
  private async rows(sql: string): Promise<unknown[][]> {
    try {
      return (await this.fetch(sql, TREE_MAX_ROWS)).rows;
    } catch (e) {
      throw this.wrap(e);
    }
  }

  /**
   * A árvore: a lista do `children` (que o autocomplete usa) com o que é do sistema no fim e marcado "sistema": o catálogo `system` (tabelas
   * de sistema do Unity Catalog) e o `information_schema` de cada catálogo.
   */
  async browse(parent?: NodeRef): Promise<TreeNode[]> {
    const path = parent?.path ?? [];
    if (path.length === 1) {
      const names = await this.schemaNames(path[0]!);
      const node = (name: string): TreeNode => ({ ref: { kind: 'schema', path: [path[0]!, name] }, label: name, hasChildren: true });
      return [
        ...names.filter((n) => n !== SYSTEM_SCHEMA).map(node),
        ...names.filter((n) => n === SYSTEM_SCHEMA).map((n) => ({ ...node(n), description: t('system') })),
      ];
    }
    const nodes = await this.children(parent);
    if (path.length > 0) return nodes;
    return [...nodes.filter((n) => n.label !== SYSTEM_CATALOG), ...nodes.filter((n) => n.label === SYSTEM_CATALOG).map((n) => ({ ...n, description: t('system') }))];
  }

  /** Os esquemas de um catálogo, em ordem (com o information_schema). */
  private async schemaNames(catalog: string): Promise<string[]> {
    return (await this.rows(`SHOW SCHEMAS IN ${ident(catalog)}`)).map((r) => String(r[0])).sort(byName);
  }

  async children(parent?: NodeRef): Promise<TreeNode[]> {
    const path = parent?.path ?? [];
    if (path.length === 0) {
      const rows = await this.rows('SHOW CATALOGS');
      return rows
        .map((r) => String(r[0]))
        .filter((n) => !n.startsWith('__'))
        .sort(byName)
        .map((name) => ({ ref: { kind: 'database', path: [name] }, label: name, hasChildren: true }));
    }
    if (path.length === 1) {
      return (await this.schemaNames(path[0]!))
        .filter((n) => n !== SYSTEM_SCHEMA)
        .map((name) => ({ ref: { kind: 'schema', path: [path[0]!, name] }, label: name, hasChildren: true }));
    }
    if (path.length === 2) return this.listTables(path[0]!, path[1]!);
    return this.listColumns(path[0]!, path[1]!, path[2]!);
  }

  private async listTables(catalog: string, schema: string): Promise<TreeNode[]> {
    let tables: Array<{ name: string; view: boolean; note?: string }>;
    try {
      // Unity Catalog: information_schema
      const rows = await this.rows(
        `SELECT table_name, table_type FROM ${ident(catalog)}.information_schema.tables WHERE table_schema = ${literal(schema)} ORDER BY table_name`,
      );
      // as views do próprio information_schema podem não se listar nele: aí vale o SHOW TABLES
      if (rows.length === 0 && schema === SYSTEM_SCHEMA) throw new Error('empty'); // (interno: cai no catch)
      tables = rows.map((r) => ({ name: String(r[0]), view: /VIEW/i.test(String(r[1])), note: /^(MANAGED|BASE TABLE)$/i.test(String(r[1])) ? undefined : String(r[1]).toLowerCase() }));
    } catch {
      // hive_metastore e afins não têm information_schema
      const rows = await this.rows(`SHOW TABLES IN ${ident(catalog)}.${ident(schema)}`);
      tables = rows.map((r) => ({ name: String(r[1]), view: schema === SYSTEM_SCHEMA })).sort((a, b) => byName(a.name, b.name));
    }
    return tables.map((t) => ({
      ref: { kind: t.view ? 'view' : 'table', path: [catalog, schema, t.name] },
      label: t.name,
      description: t.note,
      hasChildren: true,
    }));
  }

  private async listColumns(catalog: string, schema: string, table: string): Promise<TreeNode[]> {
    let cols: Array<{ name: string; type: string; notNull: boolean }>;
    try {
      const rows = await this.rows(
        `SELECT column_name, full_data_type, is_nullable FROM ${ident(catalog)}.information_schema.columns
         WHERE table_schema = ${literal(schema)} AND table_name = ${literal(table)} ORDER BY ordinal_position`,
      );
      if (rows.length === 0) throw new Error('empty'); // views do sistema: o DESCRIBE conhece
      cols = rows.map((r) => ({ name: String(r[0]), type: String(r[1]), notNull: String(r[2]).toUpperCase() === 'NO' }));
    } catch {
      const rows = await this.rows(`DESCRIBE TABLE ${ident(catalog)}.${ident(schema)}.${ident(table)}`);
      const end = rows.findIndex((r) => !r[0] || String(r[0]).startsWith('#')); // depois disso vêm as partições
      cols = (end === -1 ? rows : rows.slice(0, end)).map((r) => ({ name: String(r[0]), type: String(r[1]), notNull: false }));
    }
    return cols.map((c) => ({
      ref: { kind: 'column', path: [catalog, schema, table, c.name] },
      label: c.name,
      description: [c.type, c.notNull ? 'NOT NULL' : ''].filter(Boolean).join(' · '),
      hasChildren: false,
    }));
  }

  previewQuery(ref: NodeRef, limit: number): string {
    return `SELECT * FROM ${ref.path.slice(0, 3).map(ident).join('.')} LIMIT ${limit}`;
  }

  async explain(statement: string, options: { analyze: boolean }): Promise<string> {
    if (options.analyze) throw new Error(t('Databricks only shows the estimated plan (EXPLAIN FORMATTED), without running it.'));
    return planText(await this.execute(`EXPLAIN FORMATTED ${statement}`, { maxRows: 5000 }));
  }

  async execute(text: string, options: ExecuteOptions = {}): Promise<QueryResult> {
    const started = performance.now();
    const run: Run = { cancelled: false };
    this.run = run;
    const cancelled = new Promise<never>((_, reject) => {
      run.abort = () => reject(new Error(t('Query canceled.')));
    });
    const work = this.fetch(text, options.maxRows ?? DEFAULT_MAX_ROWS, run);
    work.catch(() => undefined); // se o cancelamento vencer a corrida, a falha tardia não pode virar rejeição não tratada
    try {
      const { columns, rows, truncated } = await Promise.race([work, cancelled]);
      const durationMs = Math.round(performance.now() - started);
      if (columns.length === 0) return { columns, rows: [], rowCount: 0, truncated: false, durationMs, message: t('Command executed.') };
      // O SDK devolve cada linha como objeto: colunas de mesmo nome (SELECT a.id, b.id) se fundem num valor só.
      const names = columns.map((c) => c.name);
      const dup = names.filter((n, i) => names.indexOf(n) !== i);
      const message = dup.length > 0 ? t('Warning: the Databricks driver merges columns with the same name ({0}); give them aliases with AS.', [...new Set(dup)].join(', ')) : undefined;
      return { columns, rows, rowCount: rows.length, truncated, durationMs, ...(message ? { message } : {}) };
    } catch (e) {
      throw this.wrap(e, run);
    } finally {
      if (this.run === run) this.run = undefined;
    }
  }

  async cancel(): Promise<void> {
    const run = this.run;
    if (!run) return;
    run.cancelled = true;
    run.abort?.(); // libera quem espera já, sem aguardar o SDK
    await run.op?.cancel().catch(() => undefined);
  }

  /**
   * Padroniza o erro. Só uma sessão perdida de verdade (rede, token recusado, handle de sessão inválido) marca a conexão como caída para
   * o gerenciador reconectar; um erro de SQL não — a mensagem do Databricks traz o rastro Java do servidor, que sempre cita `SparkSession`.
   */
  private wrap(e: unknown, run?: Run): Error {
    if (run?.cancelled) return new Error(t('Query canceled.'));
    if (isSessionLost(e)) this.alive = false;
    return new Error(databricksMessage(e));
  }
}

const NETWORK_CODES = /^(ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|UND_ERR_SOCKET|ERR_SOCKET_CONNECTION_TIMEOUT)$/;

/** O texto de um erro do SDK. O `StatusError` dele não é um `Error`: é um objeto com `message` (a mensagem do servidor). */
function rawMessage(e: unknown): string {
  if (e instanceof Error) return describeError(e);
  if (e && typeof e === 'object' && typeof (e as { message?: unknown }).message === 'string') return (e as { message: string }).message;
  return String(e);
}

/**
 * A mensagem de erro do Databricks sem o que só atrapalha: o prefixo da exceção Java (`org.apache.hive.service.cli.HiveSQLException:
 * Error running query: org.apache.spark.sql.AnalysisException:`) e o rastro (`\tat org.apache.spark...`). Fica o `[CÓDIGO] texto` do erro.
 */
export function databricksMessage(e: unknown): string {
  let m = rawMessage(e);
  for (let i = 0; i < 4; i++) {
    const next = m.replace(/^\s*(?:[\w$]+\.)+[\w$]*(?:Exception|Error):\s*/, '').replace(/^\s*Error running query:\s*/i, '');
    if (next === m) break;
    m = next;
  }
  const trace = m.search(/\r?\n\s*at [\w$.<>]+\(/);
  if (trace > 0) m = m.slice(0, trace);
  return m.trim() || rawMessage(e).trim();
}

/**
 * A sessão com o Databricks se perdeu (e a conexão tem que ser refeita)? Só por sinais claros: código de erro de rede (no erro ou na
 * causa), HTTP 401/403 (token recusado ou expirado) ou, na PRIMEIRA linha da mensagem, um handle de sessão inválido/expirado.
 */
export function isSessionLost(e: unknown): boolean {
  const chain: Record<string, unknown>[] = [];
  let cur: unknown = e;
  for (let i = 0; i < 4 && cur && typeof cur === 'object'; i++) {
    chain.push(cur as Record<string, unknown>);
    cur = (cur as { cause?: unknown }).cause;
  }
  for (const x of chain) {
    if (typeof x.code === 'string' && NETWORK_CODES.test(x.code)) return true;
    if (typeof x.errno === 'string' && NETWORK_CODES.test(x.errno)) return true;
    if (x.statusCode === 401 || x.statusCode === 403) return true;
  }
  const first = rawMessage(e).split(/\r?\n/)[0] ?? '';
  return /INVALID_HANDLE\.SESSION_|invalid session ?handle|session ?handle .*(?:not found|invalid|closed|expired)|^session (?:is )?(?:closed|expired|not found|invalid)|socket hang up|ECONNRESET/i.test(first);
}

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base' });

export const databricksFactory: DriverFactory = {
  kind: 'databricks',
  isReadOnly: sqlReadOnly('databricks'),
  label: 'Databricks',
  icon: 'cloud',
  fields: [
    { key: 'host', label: t('Server (Server hostname, e.g. adb-1234567890.1.azuredatabricks.net)'), type: 'text', required: true },
    { key: 'httpPath', label: t('SQL warehouse HTTP path (e.g. /sql/1.0/warehouses/abc123)'), type: 'text', required: true },
    {
      key: 'authType',
      label: t('How to authenticate'),
      type: 'choice',
      choices: [
        { value: 'token', label: t('Personal access token (PAT)') },
        { value: 'oauth-u2m', label: t('Browser sign-in (OAuth, user)') },
        { value: 'oauth-m2m', label: t('Machine OAuth (service principal: client ID + secret)') },
      ],
      default: 'token',
    },
    { key: 'token', label: t('Personal access token'), type: 'password', secret: true, required: true, when: { key: 'authType', equals: 'token' } },
    { key: 'oauthClientId', label: t('Service principal client ID'), type: 'text', required: true, when: { key: 'authType', equals: 'oauth-m2m' } },
    { key: 'oauthClientSecret', label: t('Service principal client secret'), type: 'password', secret: true, required: true, when: { key: 'authType', equals: 'oauth-m2m' } },
    { key: 'catalog', label: t('Default catalog'), type: 'text' },
    { key: 'schema', label: t('Default schema'), type: 'text' },
  ],
  create: (config, secrets) => new DatabricksDriver(config, secrets),
};
