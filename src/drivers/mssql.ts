import { t, tn } from '../core/i18n';
import { affectedMessage, isDml } from '../core/sql';
import type {
  ConnectionConfig,
  DdlOptions,
  Driver,
  DriverFactory,
  ExecuteOptions,
  IndexInfo,
  JsonValue,
  NodeRef,
  QueryResult,
  RoutineInfo,
  Secrets,
  TableDdl,
  TableInfo,
  TreeNode,
} from '../core/types';
import { buildErdModel, type ErdModel, type RawFk, type RawTable } from '../core/erd';
import { checksValues, withAllowedValues } from '../core/allowedValues';
import { planText } from '../core/explain';
import { mssqlDialect } from '../core/dialects';
import { toJsonValue } from '../core/values';
import { describeError, serverFields, serverSettings, sortNames, TunnelSlot } from './serverFields';
import { browse as mssqlBrowse, definition as mssqlDefinition, showsSystemObjects } from './mssqlBrowse';
import { mssqlRoutines } from './routines';
import { sqlReadOnly } from '../core/readOnly';

const DEFAULT_MAX_ROWS = 10_000;

// O tedious é grande (~160 ms para carregar): só entra na primeira conexão SQL Server.
type Connection = import('tedious').Connection;
const tedious = () => require('tedious') as typeof import('tedious');

// O tedious não exporta estes tipos pelo nome; aqui só o formato que o driver usa (compatível com o real).
interface ColumnMetaData {
  colName: string;
  type: { name: string };
  dataLength?: number;
  precision?: number;
  scale?: number;
}
interface ColumnValue {
  value: unknown;
  metadata: ColumnMetaData;
}

const br = (name: string) => `[${name.replace(/]/g, ']]')}]`;

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

/** Tipos de data/hora: o tedious devolve `Date` em UTC; aqui vira o texto do que está gravado, sem deslocar fuso. */
function formatTemporal(d: Date, type: string): string {
  const date = `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const ms = d.getUTCMilliseconds();
  const time = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}${ms ? `.${pad(ms, 3)}` : ''}`;
  switch (type) {
    case 'date':
      return date;
    case 'time':
      return time;
    case 'datetimeoffset':
      return `${date} ${time} +00:00`; // o deslocamento original não vem do protocolo: mostra em UTC
    default:
      return `${date} ${time}`;
  }
}

function convert(cell: ColumnValue): JsonValue {
  const v = cell.value as unknown;
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : formatTemporal(v, cell.metadata.type.name.toLowerCase());
  return toJsonValue(v);
}

/**
 * O protocolo manda tipos "anuláveis" (IntN, FloatN, BitN...) com o tamanho em dataLength; traduz para o nome SQL de verdade.
 * Ex.: IntN com 8 bytes → bigint; DecimalN → decimal(10,2).
 */
function sqlTypeName(m: ColumnMetaData): string {
  const name = m.type.name.toLowerCase();
  const bySize = (sizes: Record<number, string>, fallback: string) => sizes[m.dataLength ?? 0] ?? fallback;
  switch (name) {
    case 'intn':
      return bySize({ 1: 'tinyint', 2: 'smallint', 4: 'int', 8: 'bigint' }, 'int');
    case 'floatn':
      return bySize({ 4: 'real', 8: 'float' }, 'float');
    case 'moneyn':
      return bySize({ 4: 'smallmoney', 8: 'money' }, 'money');
    case 'datetimen':
      return bySize({ 4: 'smalldatetime', 8: 'datetime' }, 'datetime');
    case 'bitn':
      return 'bit';
    case 'decimaln':
    case 'decimal':
    case 'numericn':
    case 'numeric': {
      const base = name.startsWith('decimal') ? 'decimal' : 'numeric';
      return m.precision !== undefined ? `${base}(${m.precision},${m.scale ?? 0})` : base;
    }
    default:
      return name;
  }
}

const asArray = <T>(x: T[] | Record<string, T>): T[] => (Array.isArray(x) ? x : Object.values(x));

class MsSqlDriver implements Driver {
  readonly kind = 'mssql';
  readonly dialect = mssqlDialect;
  /** `GO` em linha própria separa lotes, como no SSMS. */
  readonly splitOptions = { goSeparator: true, compoundBlocks: true };
  private conn?: Connection;
  private alive = false;
  private busy = false;
  private cancelRequested = false;
  // O tedious não enfileira: uma segunda requisição durante outra falha. Aqui tudo passa por uma fila.
  private queue: Promise<unknown> = Promise.resolve();
  private readonly slot = new TunnelSlot();

  constructor(private readonly config: ConnectionConfig, private readonly secrets: Secrets) {}

  async connect(): Promise<void> {
    try {
      await this.slot.open(this.config, this.secrets, 1433);
      await this.connectDirect();
    } catch (e) {
      await this.slot.close();
      throw e;
    }
  }

  private async connectDirect(): Promise<void> {
    const s = this.slot.settings(this.config, this.secrets, 1433);
    const conn = new (tedious().Connection)({
      server: s.host,
      authentication: { type: 'default', options: { userName: s.user, password: s.password ?? '' } },
      options: {
        port: s.port,
        // Com túnel o host é 127.0.0.1: o certificado é conferido contra o nome verdadeiro do servidor.
        ...(this.slot.active ? { serverName: s.serverName } : {}),
        database: s.database,
        // prefer = require: o SQL Server sempre oferece TLS (com certificado próprio, que não validamos nesses modos).
        encrypt: s.ssl !== 'disable',
        trustServerCertificate: s.ssl !== 'verify',
        appName: 'DBaser',
        connectTimeout: 10_000,
        requestTimeout: 0, // sem limite: o usuário cancela quando quiser
        useUTC: true,
        rowCollectionOnRequestCompletion: false,
      },
    });
    conn.on('error', () => {
      this.alive = false;
    });
    conn.on('end', () => {
      this.alive = false;
    });
    await new Promise<void>((resolve, reject) => {
      conn.connect((err) => (err ? reject(new Error(describeError(err))) : resolve()));
    });
    this.conn = conn;
    this.alive = true;
  }

  async serverVersion(): Promise<string | undefined> {
    const v = (await this.rows("SELECT CAST(SERVERPROPERTY('ProductVersion') AS varchar(40))"))[0]?.[0];
    return typeof v === 'string' ? v : undefined;
  }

  isAlive(): boolean {
    return this.alive && !!this.conn && !this.conn.closed;
  }

  async disconnect(): Promise<void> {
    this.alive = false;
    const conn = this.conn;
    this.conn = undefined;
    conn?.close();
    await this.slot.close();
  }

  private tedious(): Connection {
    if (!this.conn) throw new Error(t('Connection closed.'));
    return this.conn;
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.queue.then(job, job);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Funções e procedimentos do banco, para o autocomplete e o Parameter Info (ver routines.ts). */
  routines(): Promise<RoutineInfo[]> {
    return mssqlRoutines((sql) => this.rows(sql));
  }

  /** Consulta de metadados com parâmetros; devolve linhas como arrays de valores simples. */
  private rows(sql: string, params: Record<string, string> = {}): Promise<unknown[][]> {
    return this.enqueue(
      () =>
        new Promise<unknown[][]>((resolve, reject) => {
          const out: unknown[][] = [];
          const req = new (tedious().Request)(sql, (err) => (err ? reject(new Error(describeError(err))) : resolve(out)));
          for (const [name, value] of Object.entries(params)) req.addParameter(name, tedious().TYPES.NVarChar, value);
          req.on('row', (cols: ColumnValue[] | Record<string, ColumnValue>) => out.push(asArray(cols).map((c) => c.value)));
          this.tedious().execSql(req);
        }),
    );
  }

  /** A árvore em detalhe (ver mssqlBrowse.ts); as colunas de tabelas e views seguem sendo as de `children`. */
  async browse(parent?: NodeRef): Promise<TreeNode[]> {
    if (parent?.kind === 'table' || parent?.kind === 'view') return this.children(parent);
    return mssqlBrowse((sql, params) => this.rows(sql, params), parent, {
      defaultDb: serverSettings(this.config, this.secrets, 1433).database ?? '',
      declared: declaredType,
    });
  }

  definition(ref: NodeRef): Promise<string> {
    return mssqlDefinition((sql, params) => this.rows(sql, params), ref, declaredType);
  }

  async children(parent?: NodeRef): Promise<TreeNode[]> {
    const path = parent?.path ?? [];
    if (path.length === 0) {
      const rows = await this.rows('SELECT name FROM sys.databases WHERE database_id > 4 AND state = 0 AND HAS_DBACCESS(name) = 1');
      return sortNames(rows.map((r) => String(r[0]))).map((name) => ({
        ref: { kind: 'database', path: [name] },
        label: name,
        hasChildren: true,
      }));
    }
    const db = br(path[0]!);
    if (path.length === 1) {
      const rows = await this.rows(
        `SELECT name FROM ${db}.sys.schemas WHERE schema_id < 16384 AND name NOT IN ('sys', 'INFORMATION_SCHEMA', 'guest')`,
      );
      return sortNames(rows.map((r) => String(r[0])), 'dbo').map((name) => ({
        ref: { kind: 'schema', path: [path[0]!, name] },
        label: name,
        hasChildren: true,
      }));
    }
    if (path.length === 2) {
      const rows = await this.rows(
        `SELECT o.name, o.type FROM ${db}.sys.objects o JOIN ${db}.sys.schemas s ON s.schema_id = o.schema_id
         WHERE s.name = @s AND o.type IN ('U', 'V') AND o.is_ms_shipped = 0 ORDER BY o.name`,
        { s: path[1]! },
      );
      return rows.map(([name, type]) => ({
        ref: { kind: String(type).trim() === 'V' ? 'view' : 'table', path: [path[0]!, path[1]!, String(name)] },
        label: String(name),
        hasChildren: true,
      }));
    }
    const rows = await this.rows(
      `SELECT c.name, t.name, c.max_length, c.precision, c.scale, c.is_nullable,
              CASE WHEN EXISTS (
                SELECT 1 FROM ${db}.sys.index_columns ic JOIN ${db}.sys.indexes i ON i.object_id = ic.object_id AND i.index_id = ic.index_id
                WHERE i.is_primary_key = 1 AND ic.object_id = c.object_id AND ic.column_id = c.column_id) THEN 1 ELSE 0 END
       FROM ${db}.sys.all_columns c
       JOIN ${db}.sys.types t ON t.user_type_id = c.user_type_id
       JOIN ${db}.sys.all_objects o ON o.object_id = c.object_id
       JOIN ${db}.sys.schemas s ON s.schema_id = o.schema_id
       WHERE s.name = @s AND o.name = @t ORDER BY c.column_id`,
      { s: path[1]!, t: path[2]! },
    );
    return rows.map(([name, type, len, precision, scale, nullable, pk]) => ({
      ref: { kind: 'column', path: [path[0]!, path[1]!, path[2]!, String(name)] },
      label: String(name),
      description: [declaredType(String(type), Number(len), Number(precision), Number(scale)), pk ? 'PK' : '', nullable ? '' : 'NOT NULL']
        .filter(Boolean)
        .join(' · '),
      hasChildren: false,
    }));
  }

  previewQuery(ref: NodeRef, limit: number): string {
    return `SELECT TOP (${limit}) * FROM ${ref.path.slice(0, 3).map(br).join('.')}`;
  }

  /**
   * DDL de uma tabela/view montado dos catálogos: tipos, NULL, IDENTITY, colunas calculadas, defaults nomeados, PK/UNIQUE/CHECK
   * dentro do CREATE TABLE, chaves estrangeiras (com ações) e índices (INCLUDE, filtro, DESC) à parte; função e esquema de
   * partição (com os filegroups simplificados para PRIMARY); triggers (o texto guardado) e permissões (GRANT/DENY de objeto e
   * de coluna). Views: o texto guardado.
   */
  async ddl(ref: NodeRef, options: DdlOptions = {}): Promise<TableDdl> {
    const [dbName, schema, table] = ref.path;
    if (!dbName || !schema || !table) throw new Error(t('Invalid table.'));
    const db = br(dbName);
    const full = `${br(schema)}.${br(table)}`;
    const objectId = `OBJECT_ID(@full)`;
    const params = { full: `${db}.${full}` };
    const notes: string[] = [];
    const triggers: string[] = [];
    const permissions: string[] = [];

    const kind = await this.rows(`SELECT type FROM ${db}.sys.objects WHERE object_id = ${objectId}`, params);
    if (kind.length === 0) throw new Error(t('Table not found: {0}.{1}', schema, table));

    const trg = await this.rows(
      `SELECT tr.name, OBJECT_DEFINITION(tr.object_id), tr.is_disabled, s.name
       FROM ${db}.sys.triggers tr JOIN ${db}.sys.objects o ON o.object_id = tr.object_id JOIN ${db}.sys.schemas s ON s.schema_id = o.schema_id
       WHERE tr.parent_id = ${objectId} ORDER BY tr.name`,
      params,
    );
    if (trg.length > 0 && options.triggers === false) notes.push(tn('{0} trigger omitted (option off)', '{0} triggers omitted (option off)', trg.length));
    else {
      for (const [name, def, disabled, trSchema] of trg) {
        if (typeof def !== 'string' || def.trim() === '') {
          notes.push(t('trigger {0} is encrypted and was not included', String(name)));
          continue;
        }
        triggers.push(def.trim());
        if (disabled === true || disabled === 1) triggers.push(`DISABLE TRIGGER ${br(String(trSchema))}.${br(String(name))} ON ${full}`);
      }
    }

    if (options.permissions !== false) {
      const perms = await this.rows(
        `SELECT p.state_desc, p.permission_name, pr.name, c.name
         FROM ${db}.sys.database_permissions p
         JOIN ${db}.sys.database_principals pr ON pr.principal_id = p.grantee_principal_id
         LEFT JOIN ${db}.sys.columns c ON c.object_id = p.major_id AND c.column_id = p.minor_id AND p.minor_id > 0
         WHERE p.class = 1 AND p.major_id = ${objectId} ORDER BY pr.name, p.state_desc, p.permission_name, c.name`,
        params,
      );
      const groups = new Map<string, { verb: string; grant: boolean; who: string; col?: string; privs: string[]; cols: string[] }>();
      for (const [state, perm, who, col] of perms) {
        const s = String(state);
        const verb = s === 'DENY' ? 'DENY' : 'GRANT';
        const withGrant = s === 'GRANT_WITH_GRANT_OPTION';
        // permissões de tabela se juntam por usuário; as de coluna, por usuário e permissão (com a lista de colunas)
        const k = col === null || col === undefined ? `${s}|${String(who)}` : `${s}|${String(who)}|${String(perm)}`;
        const g = groups.get(k) ?? { verb, grant: withGrant, who: String(who), privs: [], cols: [] };
        if (col === null || col === undefined) g.privs.push(String(perm));
        else {
          if (g.privs.length === 0) g.privs.push(String(perm));
          g.cols.push(br(String(col)));
        }
        groups.set(k, g);
      }
      for (const g of groups.values()) {
        const what = g.cols.length > 0 ? `${g.privs[0]} (${g.cols.join(', ')})` : g.privs.join(', ');
        permissions.push(`${g.verb} ${what} ON ${full} TO ${br(g.who)}${g.grant ? ' WITH GRANT OPTION' : ''}`);
      }
    }

    if (String(kind[0]![0]).trim() === 'V') {
      const def = await this.rows(`SELECT OBJECT_DEFINITION(${objectId})`, params);
      const text = String(def[0]?.[0] ?? '').trim();
      if (!text) throw new Error(t('The definition of view {0}.{1} is encrypted or unavailable.', schema, table));
      return { create: text, triggers, permissions, notes };
    }

    const cols = await this.rows(
      `SELECT c.name, t.name, c.max_length, c.precision, c.scale, c.is_nullable, c.is_identity, ic.seed_value, ic.increment_value,
              c.is_computed, cc.definition, cc.is_persisted, dc.name, dc.definition
       FROM ${db}.sys.columns c
       JOIN ${db}.sys.types t ON t.user_type_id = c.user_type_id
       LEFT JOIN ${db}.sys.identity_columns ic ON ic.object_id = c.object_id AND ic.column_id = c.column_id
       LEFT JOIN ${db}.sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
       LEFT JOIN ${db}.sys.default_constraints dc ON dc.parent_object_id = c.object_id AND dc.parent_column_id = c.column_id
       WHERE c.object_id = ${objectId} ORDER BY c.column_id`,
      params,
    );
    const lines: string[] = [];
    for (const [name, type, len, precision, scale, nullable, identity, seed, incr, computed, expr, persisted, dfName, dfDef] of cols) {
      if (computed === true || computed === 1) {
        lines.push(`${br(String(name))} AS ${String(expr)}${persisted === true || persisted === 1 ? ' PERSISTED' : ''}`);
        continue;
      }
      const t = String(type) === 'timestamp' ? 'rowversion' : declaredType(String(type), Number(len), Number(precision), Number(scale));
      const parts = [`${br(String(name))} ${t}`];
      if (identity === true || identity === 1) parts.push(`IDENTITY(${String(seed)},${String(incr)})`);
      if (dfName !== null && dfName !== undefined) parts.push(`CONSTRAINT ${br(String(dfName))} DEFAULT ${String(dfDef)}`);
      parts.push(nullable === true || nullable === 1 ? 'NULL' : 'NOT NULL');
      lines.push(parts.join(' '));
    }

    // chave primária e UNIQUE (com o índice por trás: clustered, DESC)
    const keys = await this.rows(
      `SELECT kc.name, kc.type, i.type_desc, c.name, ic.is_descending_key
       FROM ${db}.sys.key_constraints kc
       JOIN ${db}.sys.indexes i ON i.object_id = kc.parent_object_id AND i.index_id = kc.unique_index_id
       JOIN ${db}.sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0
       JOIN ${db}.sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
       WHERE kc.parent_object_id = ${objectId} ORDER BY CASE kc.type WHEN 'PK' THEN 0 ELSE 1 END, kc.name, ic.key_ordinal`,
      params,
    );
    const grouped = new Map<string, { type: string; kind: string; cols: string[] }>();
    for (const [name, type, kindDesc, col, desc] of keys) {
      const g = grouped.get(String(name)) ?? { type: String(type).trim(), kind: String(kindDesc), cols: [] };
      g.cols.push(`${br(String(col))}${desc === true || desc === 1 ? ' DESC' : ''}`);
      grouped.set(String(name), g);
    }
    for (const [name, g] of grouped) {
      lines.push(`CONSTRAINT ${br(name)} ${g.type === 'PK' ? 'PRIMARY KEY' : 'UNIQUE'} ${g.kind === 'CLUSTERED' ? 'CLUSTERED' : 'NONCLUSTERED'} (${g.cols.join(', ')})`);
    }
    for (const [name, def] of await this.rows(`SELECT name, definition FROM ${db}.sys.check_constraints WHERE parent_object_id = ${objectId} ORDER BY name`, params)) {
      lines.push(`CONSTRAINT ${br(String(name))} CHECK ${String(def)}`);
    }

    // partição: função e esquema (objetos do banco) vão antes; o CREATE TABLE leva ON esquema(coluna)
    const before: string[] = [];
    let onScheme = '';
    const scheme = await this.rows(
      `SELECT ps.name, pf.name, pf.boundary_value_on_right, c.name, pf.function_id
       FROM ${db}.sys.indexes i
       JOIN ${db}.sys.partition_schemes ps ON ps.data_space_id = i.data_space_id
       JOIN ${db}.sys.partition_functions pf ON pf.function_id = ps.function_id
       JOIN ${db}.sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.partition_ordinal = 1
       JOIN ${db}.sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
       WHERE i.object_id = ${objectId} AND i.index_id IN (0, 1)`,
      params,
    );
    const defineScheme = async (psName: string, pfName: string, right: boolean, functionId: unknown) => {
      const paramType = await this.rows(
        `SELECT t.name, pp.max_length, pp.precision, pp.scale FROM ${db}.sys.partition_parameters pp
         JOIN ${db}.sys.types t ON t.user_type_id = pp.user_type_id WHERE pp.function_id = @fid`,
        { fid: String(functionId) },
      );
      const [ptype, len, precision, scale] = paramType[0] ?? ['int', 4, 10, 0];
      const bounds = await this.rows(
        `SELECT CAST(SQL_VARIANT_PROPERTY(prv.value, 'BaseType') AS nvarchar(40)),
                CASE WHEN SQL_VARIANT_PROPERTY(prv.value, 'BaseType') = 'date' THEN CONVERT(nvarchar(10), CAST(prv.value AS date), 23)
                     WHEN SQL_VARIANT_PROPERTY(prv.value, 'BaseType') IN ('datetime', 'datetime2', 'smalldatetime') THEN CONVERT(nvarchar(40), CAST(prv.value AS datetime2(7)), 126)
                     ELSE CONVERT(nvarchar(4000), prv.value) END
         FROM ${db}.sys.partition_range_values prv WHERE prv.function_id = @fid ORDER BY prv.boundary_id`,
        { fid: String(functionId) },
      );
      const NUMERIC = new Set(['int', 'bigint', 'smallint', 'tinyint', 'decimal', 'numeric', 'money', 'smallmoney', 'float', 'real']);
      const values = bounds.map(([bt, v]) => (NUMERIC.has(String(bt)) ? String(v) : `N'${String(v).replace(/'/g, "''")}'`));
      before.push(`CREATE PARTITION FUNCTION ${br(pfName)} (${declaredType(String(ptype), Number(len), Number(precision), Number(scale))}) AS RANGE ${right ? 'RIGHT' : 'LEFT'} FOR VALUES (${values.join(', ')})`);
      before.push(`CREATE PARTITION SCHEME ${br(psName)} AS PARTITION ${br(pfName)} ALL TO ([PRIMARY])`);
    };
    if (scheme.length > 0) {
      const [psName, pfName, right, col, functionId] = scheme[0]!;
      await defineScheme(String(psName), String(pfName), right === true || right === 1, functionId);
      onScheme = ` ON ${br(String(psName))}(${br(String(col))})`;
      notes.push(t('partitions: the filegroups were simplified to PRIMARY'));
    }

    const after: string[] = [];
    const ACTION: Record<string, string> = { CASCADE: 'CASCADE', SET_NULL: 'SET NULL', SET_DEFAULT: 'SET DEFAULT' };
    const fkRows = await this.rows(
      `SELECT fk.name, rs.name, ro.name, sc.name, rc.name, fk.delete_referential_action_desc, fk.update_referential_action_desc
       FROM ${db}.sys.foreign_keys fk
       JOIN ${db}.sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
       JOIN ${db}.sys.objects ro ON ro.object_id = fk.referenced_object_id
       JOIN ${db}.sys.schemas rs ON rs.schema_id = ro.schema_id
       JOIN ${db}.sys.columns sc ON sc.object_id = fkc.parent_object_id AND sc.column_id = fkc.parent_column_id
       JOIN ${db}.sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
       WHERE fk.parent_object_id = ${objectId} ORDER BY fk.name, fkc.constraint_column_id`,
      params,
    );
    const fks = new Map<string, { to: string; cols: string[]; refs: string[]; del: string; upd: string }>();
    for (const [name, rs, ro, col, rcol, del, upd] of fkRows) {
      const f = fks.get(String(name)) ?? { to: `${br(String(rs))}.${br(String(ro))}`, cols: [], refs: [], del: String(del), upd: String(upd) };
      f.cols.push(br(String(col)));
      f.refs.push(br(String(rcol)));
      fks.set(String(name), f);
    }
    for (const [name, f] of fks) {
      const tail = [ACTION[f.del] ? `ON DELETE ${ACTION[f.del]}` : '', ACTION[f.upd] ? `ON UPDATE ${ACTION[f.upd]}` : ''].filter(Boolean);
      after.push(`ALTER TABLE ${full} ADD CONSTRAINT ${br(name)} FOREIGN KEY (${f.cols.join(', ')}) REFERENCES ${f.to} (${f.refs.join(', ')})${tail.length > 0 ? ` ${tail.join(' ')}` : ''}`);
    }

    const ixRows = await this.rows(
      `SELECT i.name, i.is_unique, i.type_desc, i.filter_definition, c.name, ic.is_descending_key, ic.is_included_column, ips.name,
              (SELECT c2.name FROM ${db}.sys.index_columns ic2 JOIN ${db}.sys.columns c2 ON c2.object_id = ic2.object_id AND c2.column_id = ic2.column_id
               WHERE ic2.object_id = i.object_id AND ic2.index_id = i.index_id AND ic2.partition_ordinal = 1)
       FROM ${db}.sys.indexes i
       JOIN ${db}.sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
       JOIN ${db}.sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
       LEFT JOIN ${db}.sys.partition_schemes ips ON ips.data_space_id = i.data_space_id
       WHERE i.object_id = ${objectId} AND i.is_primary_key = 0 AND i.is_unique_constraint = 0 AND i.type > 0
       ORDER BY i.index_id, ic.is_included_column, ic.key_ordinal, ic.index_column_id`,
      params,
    );
    const ixs = new Map<string, { unique: boolean; type: string; filter: unknown; keys: string[]; included: string[]; scheme?: string; partCol?: string }>();
    for (const [name, unique, type, filter, col, desc, included, ixScheme, partCol] of ixRows) {
      const ix = ixs.get(String(name)) ?? {
        unique: unique === true || unique === 1,
        type: String(type),
        filter,
        keys: [],
        included: [],
        ...(ixScheme ? { scheme: String(ixScheme), partCol: String(partCol) } : {}),
      };
      if (included === true || included === 1) ix.included.push(br(String(col)));
      else ix.keys.push(`${br(String(col))}${desc === true || desc === 1 ? ' DESC' : ''}`);
      ixs.set(String(name), ix);
    }
    for (const [name, ix] of ixs) {
      if (ix.type !== 'CLUSTERED' && ix.type !== 'NONCLUSTERED') {
        notes.push(t('index {0} of type {1} not included', name, ix.type));
        continue;
      }
      after.push(
        `CREATE ${ix.unique ? 'UNIQUE ' : ''}${ix.type} INDEX ${br(name)} ON ${full} (${ix.keys.join(', ')})${ix.included.length > 0 ? ` INCLUDE (${ix.included.join(', ')})` : ''}${ix.filter ? ` WHERE ${String(ix.filter)}` : ''}${ix.scheme ? ` ON ${br(ix.scheme)}(${br(ix.partCol ?? '')})` : ''}`,
      );
    }
    return { ...(before.length > 0 ? { before } : {}), create: `CREATE TABLE ${full} (\n  ${lines.join(',\n  ')}\n)${onScheme}`, after, triggers, permissions, notes };
  }

  async indexes(ref: NodeRef): Promise<IndexInfo[]> {
    const [dbName, schema, table] = ref.path;
    if (!dbName || !schema || !table) throw new Error(t('Invalid table.'));
    const db = br(dbName);
    const rows = await this.rows(
      `SELECT i.name, i.is_unique, i.is_primary_key, i.type_desc, c.name, ic.is_included_column, i.filter_definition
       FROM ${db}.sys.indexes i
       JOIN ${db}.sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
       JOIN ${db}.sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
       JOIN ${db}.sys.objects o ON o.object_id = i.object_id
       JOIN ${db}.sys.schemas s ON s.schema_id = o.schema_id
       WHERE s.name = @s AND o.name = @t AND i.type > 0
       ORDER BY i.index_id, ic.is_included_column, ic.key_ordinal, ic.index_column_id`,
      { s: schema, t: table },
    );
    const map = new Map<string, IndexInfo & { included: string[] }>();
    for (const [name, unique, primary, type, col, included, filter] of rows) {
      const n = String(name);
      const ix = map.get(n) ?? { name: n, columns: [], included: [], unique: unique === true || unique === 1, primary: primary === true || primary === 1, method: String(type) };
      if (included === true || included === 1) ix.included.push(String(col));
      else ix.columns.push(String(col));
      if (filter) ix.definition = `WHERE ${String(filter)}`;
      map.set(n, ix);
    }
    return [...map.values()].map(({ included, ...ix }) => ({
      ...ix,
      ...(included.length > 0 || ix.definition ? { definition: [included.length > 0 ? `INCLUDE (${included.join(', ')})` : '', ix.definition ?? ''].filter(Boolean).join(' ') } : {}),
    }));
  }

  async erd(ref: NodeRef | undefined, options: { maxTables?: number } = {}): Promise<ErdModel> {
    const dbName = ref?.path[0];
    if (!dbName) throw new Error(t('Choose a database or schema for the diagram.'));
    const schema = ref?.kind === 'schema' ? ref.path[1] : undefined;
    const db = br(dbName);
    const only = schema ? ' AND s.name = @s' : '';
    const params: Record<string, string> = schema ? { s: schema } : {};
    const cols = await this.rows(
      `SELECT s.name, o.name, o.type, c.name, t.name, c.max_length, c.precision, c.scale, c.is_nullable,
              CASE WHEN EXISTS (
                SELECT 1 FROM ${db}.sys.index_columns ic JOIN ${db}.sys.indexes i ON i.object_id = ic.object_id AND i.index_id = ic.index_id
                WHERE i.is_primary_key = 1 AND ic.object_id = c.object_id AND ic.column_id = c.column_id) THEN 1 ELSE 0 END
       FROM ${db}.sys.columns c
       JOIN ${db}.sys.types t ON t.user_type_id = c.user_type_id
       JOIN ${db}.sys.objects o ON o.object_id = c.object_id
       JOIN ${db}.sys.schemas s ON s.schema_id = o.schema_id
       WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0 AND s.name NOT IN ('sys', 'INFORMATION_SCHEMA', 'guest')${only}
       ORDER BY s.name, o.name, c.column_id`,
      params,
    );
    const usage = await this.rows(
      `SELECT fk.name, s.name, o.name, sc.name, rs.name, ro.name, rc.name
       FROM ${db}.sys.foreign_keys fk
       JOIN ${db}.sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
       JOIN ${db}.sys.objects o ON o.object_id = fk.parent_object_id
       JOIN ${db}.sys.schemas s ON s.schema_id = o.schema_id
       JOIN ${db}.sys.columns sc ON sc.object_id = fkc.parent_object_id AND sc.column_id = fkc.parent_column_id
       JOIN ${db}.sys.objects ro ON ro.object_id = fk.referenced_object_id
       JOIN ${db}.sys.schemas rs ON rs.schema_id = ro.schema_id
       JOIN ${db}.sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
       WHERE s.name NOT IN ('sys', 'INFORMATION_SCHEMA', 'guest')${only}
       ORDER BY fk.name, fkc.constraint_column_id`,
      params,
    );
    const tables = new Map<string, RawTable>();
    for (const [s, o, type, name, typeName, len, precision, scale, nullable, pk] of cols) {
      const k = `${String(s)}\u0000${String(o)}`;
      const table = tables.get(k) ?? { path: [dbName, String(s), String(o)], kind: String(type).trim() === 'V' ? 'view' : 'table', columns: [] };
      table.columns.push({
        name: String(name),
        type: declaredType(String(typeName), Number(len), Number(precision), Number(scale)),
        nullable: nullable === true || nullable === 1,
        primaryKey: Number(pk) === 1,
      });
      tables.set(k, table);
    }
    const fks = new Map<string, RawFk>();
    for (const [name, s, o, col, rs, ro, rcol] of usage) {
      const k = `${String(s)}\u0000${String(o)}\u0000${String(name)}`;
      const fk = fks.get(k) ?? { name: String(name), from: [dbName, String(s), String(o)], columns: [], to: [dbName, String(rs), String(ro)], refColumns: [] };
      fk.columns.push(String(col));
      fk.refColumns.push(String(rcol));
      fks.set(k, fk);
    }
    return buildErdModel(schema ? t('Schema {0} ({1})', schema, dbName) : t('Database {0}', dbName), [...tables.values()], [...fks.values()], options);
  }

  async explain(statement: string, options: { analyze: boolean }): Promise<string> {
    if (options.analyze) throw new Error(t('SQL Server only shows the estimated plan (without running the command).'));
    // SHOWPLAN vale para a sessão e precisa de um lote só dele: liga, pede o plano (o comando NÃO executa) e desliga.
    await this.execute('SET SHOWPLAN_TEXT ON');
    try {
      return planText(await this.execute(statement, { maxRows: 5000 }));
    } finally {
      await this.execute('SET SHOWPLAN_TEXT OFF');
    }
  }

  async tableInfo(ref: NodeRef): Promise<TableInfo> {
    const [dbName, schema, table] = ref.path;
    if (!dbName || !schema || !table) throw new Error(t('Invalid table.'));
    const db = br(dbName);
    const params = { s: schema, t: table };
    const cols = await this.rows(
      `SELECT c.name, t.name, c.max_length, c.precision, c.scale, c.is_nullable, c.is_identity, c.is_computed, c.default_object_id, o.type,
              CASE WHEN EXISTS (
                SELECT 1 FROM ${db}.sys.index_columns ic JOIN ${db}.sys.indexes i ON i.object_id = ic.object_id AND i.index_id = ic.index_id
                WHERE i.is_primary_key = 1 AND ic.object_id = c.object_id AND ic.column_id = c.column_id) THEN 1 ELSE 0 END
       FROM ${db}.sys.all_columns c
       JOIN ${db}.sys.types t ON t.user_type_id = c.user_type_id
       JOIN ${db}.sys.all_objects o ON o.object_id = c.object_id
       JOIN ${db}.sys.schemas s ON s.schema_id = o.schema_id
       WHERE s.name = @s AND o.name = @t ORDER BY c.column_id`,
      params,
    );
    if (cols.length === 0) throw new Error(t('Table not found: {0}.{1}', schema, table));
    const fkSql = (side: 'out' | 'in') => `
      SELECT fk.name, ${side === 'out' ? 'rs.name, ro.name' : 's.name, o.name'}, sc.name, rc.name
      FROM ${db}.sys.foreign_keys fk
      JOIN ${db}.sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
      JOIN ${db}.sys.objects o ON o.object_id = fk.parent_object_id
      JOIN ${db}.sys.schemas s ON s.schema_id = o.schema_id
      JOIN ${db}.sys.columns sc ON sc.object_id = fkc.parent_object_id AND sc.column_id = fkc.parent_column_id
      JOIN ${db}.sys.objects ro ON ro.object_id = fk.referenced_object_id
      JOIN ${db}.sys.schemas rs ON rs.schema_id = ro.schema_id
      JOIN ${db}.sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
      WHERE ${side === 'out' ? 's.name = @s AND o.name = @t' : 'rs.name = @s AND ro.name = @t'}
      ORDER BY fk.name, fkc.constraint_column_id`;
    const group = (rows: unknown[][]) => {
      const map = new Map<string, { name: string; path: string[]; columns: string[]; refColumns: string[] }>();
      for (const [name, s, t, col, rcol] of rows) {
        const path = [dbName, String(s), String(t)]; // referenciada (saída) ou que referencia (entrada): sempre no mesmo banco
        const key = `${path.join('.')}|${String(name)}`;
        const g = map.get(key) ?? { name: String(name), path, columns: [], refColumns: [] };
        g.columns.push(String(col));
        g.refColumns.push(String(rcol));
        map.set(key, g);
      }
      return [...map.values()];
    };
    const out = group(await this.rows(fkSql('out'), params));
    const inc = group(await this.rows(fkSql('in'), params));
    const checks = await this.rows(
      `SELECT cc.definition FROM ${db}.sys.check_constraints cc
       JOIN ${db}.sys.objects o ON o.object_id = cc.parent_object_id
       JOIN ${db}.sys.schemas s ON s.schema_id = o.schema_id
       WHERE s.name = @s AND o.name = @t AND cc.is_disabled = 0 ORDER BY cc.name`,
      params,
    );
    return {
      path: [dbName, schema, table],
      // O SQL Server grava `IN ('a', 'b', 'c')` como `[x]='c' OR [x]='b' OR [x]='a'`: a lista volta à ordem escrita
      columns: withAllowedValues(cols.map(([name, type, len, precision, scale, nullable, identity, computed, dflt, , pk]) => ({
        name: String(name),
        type: declaredType(String(type), Number(len), Number(precision), Number(scale)),
        nullable: nullable === true || nullable === 1,
        primaryKey: Number(pk) === 1,
        auto: identity === true || computed === true || Number(dflt) !== 0,
        // rowversion ("timestamp") e colunas calculadas não aceitam gravação
        generated: computed === true || String(type) === 'timestamp',
      })), checksValues(checks.map((r) => String(r[0]))), true),
      primaryKey: cols.filter((c) => Number(c[10]) === 1).map((c) => String(c[0])),
      foreignKeys: out.map((g) => ({ name: g.name, columns: g.columns, refPath: g.path, refColumns: g.refColumns })),
      incoming: inc.map((g) => ({ name: g.name, path: g.path, columns: g.columns, refColumns: g.refColumns })),
      ...(showsSystemObjects(dbName, schema)
        ? { readOnlyReason: t('System objects are read-only here: change them through the query editor.') }
        : String(cols[0]![9]).trim() === 'V'
          ? { readOnlyReason: t('Views are not editable.') }
          : {}),
    };
  }

  execute(text: string, options: ExecuteOptions = {}): Promise<QueryResult> {
    const max = options.maxRows ?? DEFAULT_MAX_ROWS;
    return this.enqueue(
      () =>
        new Promise<QueryResult>((resolve, reject) => {
          const conn = this.tedious();
          const started = performance.now();
          this.cancelRequested = false;
          this.busy = true;
          let meta: ColumnMetaData[] | undefined;
          let rows: JsonValue[][] = [];
          let truncated = false;

          const req = new (tedious().Request)(text, (err, rowCount) => {
            this.busy = false;
            if (this.cancelRequested) return reject(new Error(t('Query canceled.')));
            // Cancelamos de propósito ao passar do limite de linhas: não é erro.
            if (err && !(truncated && (err as { code?: string }).code === 'ECANCEL')) return reject(new Error(describeError(err)));
            const durationMs = Math.round(performance.now() - started);
            if (!meta || meta.length === 0) {
              const message = isDml(text) && rowCount !== undefined ? affectedMessage(rowCount) : t('Command executed.');
              return resolve({
                columns: [], rows: [], rowCount: 0, truncated: false, durationMs, message,
                ...(isDml(text) && rowCount !== undefined ? { affected: rowCount } : {}),
              });
            }
            resolve({
              columns: meta.map((m) => ({ name: m.colName, type: sqlTypeName(m) })),
              rows,
              rowCount: rows.length,
              truncated,
              durationMs,
            });
          });
          req.on('columnMetadata', (cols: ColumnMetaData[] | Record<string, ColumnMetaData>) => {
            meta = asArray(cols); // um lote pode ter vários result sets: vale o último
            rows = [];
            truncated = false;
          });
          req.on('row', (cols: ColumnValue[] | Record<string, ColumnValue>) => {
            if (truncated) return;
            if (rows.length >= max) {
              truncated = true;
              conn.cancel(); // sinal de atenção: o servidor para de produzir linhas
              return;
            }
            rows.push(asArray(cols).map(convert));
          });
          conn.execSqlBatch(req);
        }),
    );
  }

  /** Não passa pela fila: precisa agir justamente enquanto a consulta está em andamento. */
  async cancel(): Promise<void> {
    if (!this.busy || !this.conn) return;
    this.cancelRequested = true;
    this.conn.cancel();
  }
}

/** `varchar` + max_length 50 → "varchar(50)"; nvarchar guarda bytes (2 por caractere). */
function declaredType(name: string, maxLength: number, precision: number, scale: number): string {
  switch (name) {
    case 'char':
    case 'varchar':
    case 'binary':
    case 'varbinary':
      return `${name}(${maxLength === -1 ? 'max' : maxLength})`;
    case 'nchar':
    case 'nvarchar':
      return `${name}(${maxLength === -1 ? 'max' : maxLength / 2})`;
    case 'decimal':
    case 'numeric':
      return `${name}(${precision},${scale})`;
    // a precisão das frações de segundo (time(3), datetime2(4), datetimeoffset(0)): sem ela o tipo recriado volta com 7 casas
    case 'time':
    case 'datetime2':
    case 'datetimeoffset':
      return `${name}(${scale})`;
    case 'float':
      return precision === 53 ? name : `${name}(${precision})`;
    default:
      return name;
  }
}

export const mssqlFactory: DriverFactory = {
  kind: 'mssql',
  isReadOnly: sqlReadOnly('mssql'),
  dataTab: true,
  erd: 'nodes',
  label: 'SQL Server',
  icon: 'server',
  fields: serverFields({ port: '1433', user: 'sa', databaseLabel: t('Default database (optional)') }),
  create: (config, secrets) => new MsSqlDriver(config, secrets),
};
