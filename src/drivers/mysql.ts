import type { ConnectionOptions, FieldPacket } from 'mysql2';
import type { Connection as PromiseConnection } from 'mysql2/promise';
import { t, tn } from '../core/i18n';
import { affectedMessage, isDml } from '../core/sql';
import type {
  ConnectionConfig,
  DdlOptions,
  Driver,
  DriverFactory,
  ExecuteOptions,
  IndexInfo,
  NodeRef,
  QueryResult,
  RoutineInfo,
  Secrets,
  TableDdl,
  TableInfo,
  TreeNode,
} from '../core/types';
import { buildErdModel, type ErdModel, type RawFk, type RawTable } from '../core/erd';
import { checksValues, enumTypeValues, withAllowedValues } from '../core/allowedValues';
import { planText } from '../core/explain';
import { mysqlDialect } from '../core/dialects';
import { toJsonValue } from '../core/values';
import { describeError, serverFields, serverSettings, sortNames, TunnelSlot } from './serverFields';
import { browse as mysqlBrowse, definition as mysqlDefinition } from './mysqlBrowse';
import { mysqlRoutines } from './routines';
import { READ_ONLY_SESSION, sqlReadOnly } from '../core/readOnly';

const DEFAULT_MAX_ROWS = 10_000;

// Carregada só na primeira conexão MySQL (poupa ~45 ms de ativação a quem não usa).
const mysqlPromise = () => require('mysql2/promise') as typeof import('mysql2/promise');
const SYSTEM_SCHEMAS = ['information_schema', 'mysql', 'performance_schema', 'sys'];
const ER_QUERY_INTERRUPTED = 1317;

const q = (name: string) => `\`${name.replace(/`/g, '``')}\``;

/** Código de tipo do protocolo MySQL → nome SQL. BLOB depende do charset: 63 = binário (BLOB), senão TEXT. */
const TYPE_BY_CODE: Record<number, string> = {
  0: 'decimal', 1: 'tinyint', 2: 'smallint', 3: 'int', 4: 'float', 5: 'double', 6: 'null', 7: 'timestamp', 8: 'bigint',
  9: 'mediumint', 10: 'date', 11: 'time', 12: 'datetime', 13: 'year', 15: 'varchar', 16: 'bit', 245: 'json',
  246: 'decimal', 247: 'enum', 248: 'set', 253: 'varchar', 254: 'char', 255: 'geometry',
};
const BLOB_BY_CODE: Record<number, [text: string, binary: string]> = {
  249: ['tinytext', 'tinyblob'], 250: ['mediumtext', 'mediumblob'], 251: ['longtext', 'longblob'], 252: ['text', 'blob'],
};
const UNSIGNED_FLAG = 32;

function typeName(f: FieldPacket): string {
  const x = f as FieldPacket & { columnType?: number; characterSet?: number; flags?: number | string[] };
  const code = x.columnType ?? (typeof x.type === 'number' ? x.type : undefined);
  if (code === undefined) return '';
  const blob = BLOB_BY_CODE[code];
  if (blob) return x.characterSet === 63 ? blob[1] : blob[0];
  // Strings com charset 63 (binary) são BINARY/VARBINARY, não CHAR/VARCHAR.
  if (x.characterSet === 63 && (code === 15 || code === 253)) return 'varbinary';
  if (x.characterSet === 63 && code === 254) return 'binary';
  const base = TYPE_BY_CODE[code] ?? String(code);
  const unsigned = typeof x.flags === 'number' && (x.flags & UNSIGNED_FLAG) !== 0 && /int$/.test(base);
  return unsigned ? `${base} unsigned` : base;
}

interface Running {
  threadId: number;
}

class MySqlDriver implements Driver {
  readonly kind = 'mysql';
  readonly dialect = mysqlDialect;
  /** MySQL aceita \' dentro de string. */
  readonly splitOptions = { backslashEscapes: true, hashComments: true, compoundBlocks: true };
  private conn?: PromiseConnection;
  private alive = false;
  private cancelRequested = false;
  private running?: Running;
  private useTls = false;
  private readonly slot = new TunnelSlot();

  constructor(private readonly config: ConnectionConfig, private readonly secrets: Secrets) {}

  private options(useTls = this.useTls): ConnectionOptions {
    const s = this.slot.settings(this.config, this.secrets, 3306);
    return {
      host: s.host,
      port: s.port,
      user: s.user,
      password: s.password,
      database: s.database,
      // Com túnel o host é 127.0.0.1: o certificado é conferido contra o nome verdadeiro do servidor.
      ssl: useTls ? { rejectUnauthorized: s.ssl === 'verify', ...(this.slot.active ? { servername: s.serverName } : {}) } : undefined,
      charset: 'utf8mb4',
      // Datas como texto e inteiros/decimais grandes como texto: nada é deslocado de fuso nem perde precisão.
      dateStrings: true,
      supportBigNumbers: true,
      bigNumberStrings: true,
      rowsAsArray: true,
      connectTimeout: 10_000,
      enableKeepAlive: true,
    };
  }

  async connect(): Promise<void> {
    try {
      await this.slot.open(this.config, this.secrets, 3306);
      await this.connectDirect();
    } catch (e) {
      await this.slot.close();
      throw e;
    }
  }

  private async connectDirect(): Promise<void> {
    const mode = serverSettings(this.config, this.secrets, 3306).ssl;
    this.useTls = mode !== 'disable';
    let conn: PromiseConnection;
    try {
      conn = await this.open();
    } catch (e) {
      // prefer: servidor sem TLS → tenta de novo em texto simples (como o cliente mysql).
      if (mode === 'prefer' && (e as { code?: string }).code === 'HANDSHAKE_NO_SSL_SUPPORT') {
        this.useTls = false;
        conn = await this.open();
      } else {
        throw e;
      }
    }
    // Sem handler, uma conexão derrubada pelo servidor viraria exceção não tratada no host de extensões.
    conn.on('error', () => {
      this.alive = false;
    });
    conn.on('end', () => {
      this.alive = false;
    });
    this.conn = conn;
    this.alive = true;
  }

  private async open(): Promise<PromiseConnection> {
    try {
      return await mysqlPromise().createConnection(this.options());
    } catch (e) {
      // O mysql2 não busca a chave RSA do servidor em conexão sem TLS (o login caching_sha2 precisa dela quando a
      // credencial não está em cache no servidor). Em vez de aceitar o risco, orienta o usuário.
      if (/caching_sha2_password/.test(describeError(e)) && /RSA public key/.test(describeError(e))) {
        throw Object.assign(
          new Error(
            t('MySQL 8 requires a secure connection on the first login (caching_sha2_password authentication). Edit the connection and use "Use SSL if the server offers it" or "SSL, without validating the certificate".'),
          ),
          { code: 'DBASER_NEEDS_TLS' },
        );
      }
      const err = new Error(describeError(e)) as Error & { code?: string };
      err.code = (e as { code?: string }).code;
      throw err;
    }
  }

  isAlive(): boolean {
    return this.alive;
  }

  async serverVersion(): Promise<string | undefined> {
    const v = (await this.rows('SELECT VERSION()'))[0]?.[0];
    return typeof v === 'string' ? v : undefined;
  }

  async disconnect(): Promise<void> {
    this.alive = false;
    const conn = this.conn;
    this.conn = undefined;
    await conn?.end().catch(() => undefined);
    await this.slot.close();
  }

  private pconn(): PromiseConnection {
    if (!this.conn) throw new Error(t('Connection closed.'));
    return this.conn;
  }

  private async rows(sql: string, values: unknown[] = []): Promise<unknown[][]> {
    try {
      const [rows] = await this.pconn().query({ sql, values, rowsAsArray: true });
      return rows as unknown as unknown[][];
    } catch (e) {
      throw new Error(describeError(e));
    }
  }

  /** Funções e procedimentos do banco, para o autocomplete e o Parameter Info (ver routines.ts). */
  routines(): Promise<RoutineInfo[]> {
    return mysqlRoutines((sql) => this.rows(sql));
  }

  /** A árvore em detalhe (ver mysqlBrowse.ts); as colunas de tabelas e views seguem sendo as de `children`. */
  async browse(parent?: NodeRef): Promise<TreeNode[]> {
    if (parent?.kind === 'table' || parent?.kind === 'view') return this.children(parent);
    return mysqlBrowse((sql, values) => this.rows(sql, values), parent, {
      systemSchemas: SYSTEM_SCHEMAS,
      defaultDb: serverSettings(this.config, this.secrets, 3306).database ?? '',
    });
  }

  definition(ref: NodeRef): Promise<string> {
    return mysqlDefinition((sql, values) => this.rows(sql, values), ref);
  }

  async children(parent?: NodeRef): Promise<TreeNode[]> {
    const path = parent?.path ?? [];
    if (path.length === 0) {
      const rows = await this.rows(
        `SELECT schema_name FROM information_schema.schemata WHERE schema_name NOT IN (${SYSTEM_SCHEMAS.map(() => '?').join(', ')})`,
        SYSTEM_SCHEMAS,
      );
      return sortNames(rows.map((r) => String(r[0]))).map((name) => ({
        ref: { kind: 'schema', path: [name] },
        label: name,
        hasChildren: true,
      }));
    }
    if (path.length === 1) {
      const rows = await this.rows(
        'SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name',
        [path[0]],
      );
      return rows.map(([name, type]) => ({
        ref: { kind: String(type) === 'VIEW' ? 'view' : 'table', path: [path[0]!, String(name)] },
        label: String(name),
        hasChildren: true,
      }));
    }
    const rows = await this.rows(
      `SELECT column_name, column_type, is_nullable, column_key FROM information_schema.columns
       WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position`,
      [path[0], path[1]],
    );
    return rows.map(([name, type, nullable, key]) => ({
      ref: { kind: 'column', path: [path[0]!, path[1]!, String(name)] },
      label: String(name),
      description: [String(type), key === 'PRI' ? 'PK' : '', nullable === 'NO' ? 'NOT NULL' : ''].filter(Boolean).join(' · '),
      hasChildren: false,
    }));
  }

  previewQuery(ref: NodeRef, limit: number): string {
    return `SELECT * FROM ${ref.path.slice(0, 2).map(q).join('.')} LIMIT ${limit}`;
  }

  /**
   * SHOW CREATE TABLE/VIEW: o MySQL já devolve o DDL completo (defaults, auto_increment, índices, chaves estrangeiras com ações,
   * e as partições, que vêm dentro do CREATE TABLE). Triggers (SHOW CREATE TRIGGER) e permissões (table_privileges e
   * column_privileges) são lidos à parte.
   */
  async ddl(ref: NodeRef, options: DdlOptions = {}): Promise<TableDdl> {
    const [schema, table] = ref.path;
    if (!schema || !table) throw new Error(t('Invalid table.'));
    const target = `${q(schema)}.${q(table)}`;
    const view = ref.kind === 'view';
    const rows = await this.rows(`SHOW CREATE ${view ? 'VIEW' : 'TABLE'} ${target}`);
    let create = String(rows[0]?.[1] ?? '');
    if (!create) throw new Error(t('Could not read the DDL of {0}.{1}', schema, table));
    const noDefiner = (s: string) => s.replace(/ DEFINER=`[^`]*`@`[^`]*`/, ''); // o definidor é da máquina de origem
    create = noDefiner(create.replace(/ AUTO_INCREMENT=\d+/, '')); // o contador atual não é parte da definição
    const notes: string[] = [];
    const triggers: string[] = [];
    const permissions: string[] = [];

    const trg = await this.rows(
      'SELECT trigger_name FROM information_schema.triggers WHERE event_object_schema = ? AND event_object_table = ? ORDER BY action_timing, event_manipulation, action_order, trigger_name',
      [schema, table],
    );
    if (trg.length > 0 && options.triggers === false) notes.push(tn('{0} trigger omitted (option off)', '{0} triggers omitted (option off)', trg.length));
    else {
      for (const [name] of trg) {
        const r = await this.rows(`SHOW CREATE TRIGGER ${q(schema)}.${q(String(name))}`);
        const text = String(r[0]?.[2] ?? '');
        if (text) triggers.push(noDefiner(text));
      }
    }

    if (options.permissions !== false) {
      const grants = new Map<string, { to: string; grantable: boolean; privs: string[] }>();
      for (const [to, priv, grantable] of await this.rows(
        'SELECT grantee, privilege_type, is_grantable FROM information_schema.table_privileges WHERE table_schema = ? AND table_name = ? ORDER BY grantee, privilege_type',
        [schema, table],
      )) {
        const k = `${String(to)}|${grantable === 'YES'}`;
        const g = grants.get(k) ?? { to: String(to), grantable: grantable === 'YES', privs: [] };
        g.privs.push(String(priv));
        grants.set(k, g);
      }
      for (const g of grants.values()) permissions.push(`GRANT ${g.privs.join(', ')} ON ${target} TO ${g.to}${g.grantable ? ' WITH GRANT OPTION' : ''}`);
      const cols = new Map<string, { to: string; grantable: boolean; priv: string; cols: string[] }>();
      for (const [to, col, priv, grantable] of await this.rows(
        'SELECT grantee, column_name, privilege_type, is_grantable FROM information_schema.column_privileges WHERE table_schema = ? AND table_name = ? ORDER BY grantee, privilege_type, column_name',
        [schema, table],
      )) {
        const k = `${String(to)}|${String(priv)}|${grantable === 'YES'}`;
        const g = cols.get(k) ?? { to: String(to), grantable: grantable === 'YES', priv: String(priv), cols: [] };
        g.cols.push(q(String(col)));
        cols.set(k, g);
      }
      for (const g of cols.values()) permissions.push(`GRANT ${g.priv} (${g.cols.join(', ')}) ON ${target} TO ${g.to}${g.grantable ? ' WITH GRANT OPTION' : ''}`);
    }
    // o SHOW CREATE sai sem o nome do banco: o USE dá o contexto (as chaves estrangeiras para a mesma base ficam sem prefixo)
    return { context: `USE ${q(schema)}`, create, triggers, permissions, notes };
  }

  async indexes(ref: NodeRef): Promise<IndexInfo[]> {
    const [schema, table] = ref.path;
    if (!schema || !table) throw new Error(t('Invalid table.'));
    const rows = await this.rows(
      `SELECT index_name, non_unique, index_type, column_name, expression
       FROM information_schema.statistics WHERE table_schema = ? AND table_name = ? ORDER BY index_name, seq_in_index`,
      [schema, table],
    ).catch(async () =>
      // MySQL antes do 8.0.13 não tem a coluna "expression"
      (await this.rows(`SELECT index_name, non_unique, index_type, column_name, NULL FROM information_schema.statistics WHERE table_schema = ? AND table_name = ? ORDER BY index_name, seq_in_index`, [schema, table])),
    );
    const map = new Map<string, IndexInfo>();
    for (const [name, nonUnique, type, col, expr] of rows) {
      const n = String(name);
      const ix = map.get(n) ?? { name: n, columns: [], unique: Number(nonUnique) === 0, primary: n === 'PRIMARY', method: String(type) };
      if (col !== null && col !== undefined) ix.columns.push(String(col));
      else if (expr) ix.definition = [ix.definition, String(expr)].filter(Boolean).join(', ');
      map.set(n, ix);
    }
    return [...map.values()].sort((a, b) => Number(b.primary) - Number(a.primary) || a.name.localeCompare(b.name));
  }

  async erd(ref: NodeRef | undefined, options: { maxTables?: number } = {}): Promise<ErdModel> {
    const schema = ref?.path[0];
    const where = schema ? '= ?' : `NOT IN (${SYSTEM_SCHEMAS.map(() => '?').join(', ')})`;
    const params = schema ? [schema] : SYSTEM_SCHEMAS;
    const cols = await this.rows(
      `SELECT c.table_schema, c.table_name, t.table_type, c.column_name, c.column_type, c.is_nullable, c.column_key
       FROM information_schema.columns c
       JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
       WHERE c.table_schema ${where} ORDER BY c.table_schema, c.table_name, c.ordinal_position`,
      params,
    );
    const usage = await this.rows(
      `SELECT constraint_name, table_schema, table_name, column_name, referenced_table_schema, referenced_table_name, referenced_column_name
       FROM information_schema.key_column_usage
       WHERE referenced_table_name IS NOT NULL AND table_schema ${where}
       ORDER BY table_schema, table_name, constraint_name, ordinal_position`,
      params,
    );
    const tables = new Map<string, RawTable>();
    for (const [s, t, kind, name, type, nullable, key] of cols) {
      const k = `${String(s)}\u0000${String(t)}`;
      const table = tables.get(k) ?? { path: [String(s), String(t)], kind: String(kind) === 'VIEW' ? 'view' : 'table', columns: [] };
      table.columns.push({ name: String(name), type: String(type), nullable: nullable === 'YES', primaryKey: key === 'PRI' });
      tables.set(k, table);
    }
    // key_column_usage traz uma linha por coluna: junta as de cada restrição.
    const fks = new Map<string, RawFk>();
    for (const [name, s, t, col, rs, rt, rcol] of usage) {
      const k = `${String(s)}\u0000${String(t)}\u0000${String(name)}`;
      const fk = fks.get(k) ?? { name: String(name), from: [String(s), String(t)], columns: [], to: [String(rs), String(rt)], refColumns: [] };
      fk.columns.push(String(col));
      fk.refColumns.push(String(rcol));
      fks.set(k, fk);
    }
    return buildErdModel(schema ? t('Database {0}', schema) : t('All databases'), [...tables.values()], [...fks.values()], options);
  }

  async explain(statement: string, options: { analyze: boolean }): Promise<string> {
    if (options.analyze) return planText(await this.execute(`EXPLAIN ANALYZE ${statement}`, { maxRows: 5000 }));
    try {
      return planText(await this.execute(`EXPLAIN FORMAT=TREE ${statement}`, { maxRows: 5000 }));
    } catch {
      // MySQL anterior à 8.0.16 e MariaDB não têm FORMAT=TREE: cai no plano em tabela.
      return planText(await this.execute(`EXPLAIN ${statement}`, { maxRows: 5000 }));
    }
  }

  async tableInfo(ref: NodeRef): Promise<TableInfo> {
    const [schema, table] = ref.path;
    if (!schema || !table) throw new Error(t('Invalid table.'));
    const cols = await this.rows(
      `SELECT column_name, column_type, is_nullable, column_key, extra, column_default FROM information_schema.columns
       WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position`,
      [schema, table],
    );
    if (cols.length === 0) throw new Error(t('Table not found: {0}.{1}', schema, table));
    const kind = await this.rows('SELECT table_type FROM information_schema.tables WHERE table_schema = ? AND table_name = ?', [schema, table]);
    const usage = `SELECT constraint_name, table_schema, table_name, column_name, referenced_table_schema, referenced_table_name, referenced_column_name
                   FROM information_schema.key_column_usage`;
    const out = await this.rows(`${usage} WHERE table_schema = ? AND table_name = ? AND referenced_table_name IS NOT NULL ORDER BY constraint_name, ordinal_position`, [schema, table]);
    const inc = await this.rows(`${usage} WHERE referenced_table_schema = ? AND referenced_table_name = ? ORDER BY table_schema, table_name, constraint_name, ordinal_position`, [schema, table]);
    const checks = await this.checkClauses(schema, table);

    // Junta as linhas (uma por coluna) de cada restrição.
    const group = (rows: unknown[][], side: 'out' | 'in') => {
      const map = new Map<string, { name: string; path: string[]; columns: string[]; refColumns: string[] }>();
      for (const [name, s, t, col, rs, rt, rcol] of rows) {
        const path = side === 'out' ? [String(rs), String(rt)] : [String(s), String(t)];
        const key = `${path.join('.')}|${String(name)}`;
        const g = map.get(key) ?? { name: String(name), path, columns: [], refColumns: [] };
        g.columns.push(String(col));
        g.refColumns.push(String(rcol));
        map.set(key, g);
      }
      return [...map.values()];
    };
    const columns = cols.map(([name, type, nullable, key, extra, dflt]) => {
      const values = enumTypeValues(String(type), { backslash: true });
      return {
        name: String(name),
        type: String(type),
        nullable: nullable === 'YES',
        primaryKey: key === 'PRI',
        auto: /auto_increment|DEFAULT_GENERATED/i.test(String(extra)) || (dflt !== null && dflt !== undefined),
        generated: /(VIRTUAL|STORED) GENERATED/i.test(String(extra)),
        ...(values ? { values } : {}),
      };
    });
    return {
      path: [schema, table],
      columns: withAllowedValues(columns, checksValues(checks, { backslash: true })),
      primaryKey: cols.filter((c) => c[3] === 'PRI').map((c) => String(c[0])),
      foreignKeys: group(out, 'out').map((g) => ({ name: g.name, columns: g.columns, refPath: g.path, refColumns: g.refColumns })),
      // No sentido "entrada", `columns` são as da tabela que referencia e `refColumns` as daqui (já vêm assim do key_column_usage).
      incoming: group(inc, 'in').map((g) => ({ name: g.name, path: g.path, columns: g.columns, refColumns: g.refColumns })),
      ...(SYSTEM_SCHEMAS.includes(schema.toLowerCase())
        ? { readOnlyReason: t('System objects are read-only here: change them through the query editor.') }
        : String(kind[0]?.[0]) === 'VIEW'
          ? { readOnlyReason: t('Views are not editable.') }
          : {}),
    };
  }

  /**
   * Texto dos CHECK da tabela (os que valem: no MySQL 8.0.16+ o NOT ENFORCED fica de fora). MariaDB tem `table_name` na própria
   * check_constraints e não tem `enforced`; MySQL antigo não tem CHECK (nem a tabela): lista vazia.
   */
  private async checkClauses(schema: string, table: string): Promise<string[]> {
    const attempts = [
      `SELECT cc.check_clause FROM information_schema.table_constraints tc
       JOIN information_schema.check_constraints cc ON cc.constraint_schema = tc.constraint_schema AND cc.constraint_name = tc.constraint_name
       WHERE tc.table_schema = ? AND tc.table_name = ? AND tc.constraint_type = 'CHECK' AND tc.enforced = 'YES'`,
      'SELECT check_clause FROM information_schema.check_constraints WHERE constraint_schema = ? AND table_name = ?',
    ];
    for (const sql of attempts) {
      try {
        return (await this.rows(sql, [schema, table])).map((r) => String(r[0]));
      } catch {
        // próxima forma (MariaDB) ou banco sem CHECK
      }
    }
    return [];
  }

  execute(text: string, options: ExecuteOptions = {}): Promise<QueryResult> {
    const max = options.maxRows ?? DEFAULT_MAX_ROWS;
    // A API de promessas não expõe o stream de linhas; o `connection` por baixo dela expõe.
    const core = (this.pconn() as unknown as { connection: unknown }).connection as {
      threadId: number;
      query(opts: { sql: string; rowsAsArray: boolean }): NodeJS.EventEmitter;
    };
    const started = performance.now();
    this.cancelRequested = false;
    this.running = { threadId: core.threadId };

    return new Promise<QueryResult>((resolve, reject) => {
      let fields: FieldPacket[] | undefined;
      let rows: unknown[][] = [];
      let truncated = false;
      let affected = 0;
      let done = false;

      const finish = (err?: Error) => {
        if (done) return;
        done = true;
        this.running = undefined;
        if (this.cancelRequested) return reject(new Error(t('Query canceled.')));
        if (err) return reject(new Error(describeError(err)));
        const durationMs = Math.round(performance.now() - started);
        if (!fields || fields.length === 0) {
          const message = isDml(text) || affected > 0 ? affectedMessage(affected) : t('Command executed.');
          return resolve({ columns: [], rows: [], rowCount: 0, truncated: false, durationMs, message, affected });
        }
        resolve({
          columns: fields.map((f) => ({ name: f.name, type: typeName(f) })),
          rows: rows.map((r) => r.map(toJsonValue)),
          rowCount: rows.length,
          truncated,
          durationMs,
        });
      };

      core
        .query({ sql: text, rowsAsArray: true })
        .on('fields', (f: FieldPacket[]) => {
          fields = f; // CALL pode devolver vários result sets: vale o último
          rows = [];
          truncated = false;
        })
        .on('result', (row: unknown) => {
          if (!Array.isArray(row)) {
            affected = Number((row as { affectedRows?: number }).affectedRows ?? 0);
            return;
          }
          if (rows.length < max) {
            rows.push(row);
          } else if (!truncated) {
            // Já temos o que cabe: interrompe no servidor em vez de baixar o resto (pode ser milhões de linhas).
            truncated = true;
            void this.kill();
          }
        })
        .on('error', (err: Error & { errno?: number }) => {
          // A interrupção que nós mesmos pedimos ao truncar não é erro.
          if (truncated && !this.cancelRequested && err.errno === ER_QUERY_INTERRUPTED) finish();
          else finish(err);
        })
        .on('end', () => finish());
    });
  }

  async cancel(): Promise<void> {
    if (!this.running) return;
    this.cancelRequested = true;
    await this.kill();
  }

  /** KILL QUERY por uma conexão auxiliar (a principal está ocupada com a consulta). */
  private async kill(): Promise<void> {
    const target = this.running;
    if (!target) return;
    let side: PromiseConnection | undefined;
    try {
      side = await mysqlPromise().createConnection({ ...this.options(), connectTimeout: 5000, database: undefined });
      side.on('error', () => undefined);
      if (this.running === target) await side.query(`KILL QUERY ${Number(target.threadId)}`);
    } catch {
      /* se não deu para matar, a consulta termina sozinha */
    } finally {
      await side?.end().catch(() => undefined);
    }
  }
}

export const mysqlFactory: DriverFactory = {
  kind: 'mysql',
  isReadOnly: sqlReadOnly('mysql'),
  readOnlySession: READ_ONLY_SESSION.mysql,
  dataTab: true,
  erd: 'nodes',
  label: 'MySQL',
  icon: 'server',
  fields: serverFields({ port: '3306', user: 'root', databaseLabel: t('Default database (optional)') }),
  create: (config, secrets) => new MySqlDriver(config, secrets),
};
