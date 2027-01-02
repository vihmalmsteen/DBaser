import type { ClientConfig, FieldDef } from 'pg';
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
  TableColumn,
  TableDdl,
  TableInfo,
  TreeNode,
} from '../core/types';
import { checksValues, withAllowedValues } from '../core/allowedValues';
import { buildErdModel, type ErdModel, type RawFk, type RawTable } from '../core/erd';
import { planText } from '../core/explain';
import { postgresDialect } from '../core/dialects';
import { quoteIdent, quoteLiteral, toJsonValue } from '../core/values';
import { describeError, serverFields, serverSettings, sortNames, TunnelSlot } from './serverFields';
import { browse as pgBrowse, definition as pgDefinition } from './postgresBrowse';
import { postgresRoutines } from './routines';
import { sqlReadOnly } from '../core/readOnly';

const DEFAULT_MAX_ROWS = 10_000;

// Bibliotecas carregadas só na primeira conexão Postgres (poupa ~30 ms de ativação a quem não usa).
type Client = import('pg').Client;
const pg = () => require('pg') as typeof import('pg');
const cursorLib = () => require('pg-cursor') as typeof import('pg-cursor');

/** Nomes amigáveis dos tipos mais comuns; os demais (enums, extensões, arrays) vêm do pg_type sob demanda. */
const TYPE_NAMES: Record<number, string> = {
  16: 'boolean', 17: 'bytea', 18: 'char', 19: 'name', 20: 'bigint', 21: 'smallint', 23: 'integer', 25: 'text', 26: 'oid',
  114: 'json', 142: 'xml', 650: 'cidr', 700: 'real', 701: 'double precision', 790: 'money', 829: 'macaddr', 869: 'inet',
  1042: 'char', 1043: 'varchar', 1082: 'date', 1083: 'time', 1114: 'timestamp', 1184: 'timestamptz', 1186: 'interval',
  1266: 'timetz', 1560: 'bit', 1562: 'varbit', 1700: 'numeric', 2205: 'regclass', 2950: 'uuid', 3614: 'tsvector',
  3615: 'tsquery', 3802: 'jsonb',
};

// Datas/horas/intervalos chegam como texto do servidor, sem virar Date (evita deslocar fuso e perder precisão).
const RAW_TEXT_OIDS = new Set([1082, 1083, 1114, 1184, 1186, 1266]);
const RAW_TEXT_ARRAY_OIDS = new Set([1182, 1183, 1115, 1185, 1187, 1270]);
const TEXT_ARRAY_OID = 1009;

// As definições do pg só aceitam o enum TypeId; na prática o OID é um número qualquer (enums, extensões...).
const baseParser = (oid: number, format?: string) =>
  (pg().types.getTypeParser as unknown as (oid: number, format?: string) => (value: string) => unknown)(oid, format);

const typeParsers = {
  getTypeParser(oid: number, format?: string) {
    if (RAW_TEXT_OIDS.has(oid)) return (v: string) => v;
    if (RAW_TEXT_ARRAY_OIDS.has(oid)) return baseParser(TEXT_ARRAY_OID, 'text');
    return baseParser(oid, format ?? 'text');
  },
} as unknown as ClientConfig['types'];

class PostgresDriver implements Driver {
  readonly kind = 'postgres';
  readonly dialect = postgresDialect;
  /** E'...' aceita \' dentro do texto. */
  readonly splitOptions = { escapeStrings: true };
  private client?: Client;
  private alive = false;
  private cancelRequested = false;
  private running = false;
  private readonly extraTypes = new Map<number, string>();
  private useTls = false;
  /** Enquanto `ddl` lê dentro da transação dele, as outras consultas desta sessão (a árvore, por exemplo) esperam aqui. */
  private reserved?: Promise<void>;
  private readonly slot = new TunnelSlot();

  constructor(private readonly config: ConnectionConfig, private readonly secrets: Secrets) {}

  /** `useTls` = como a conexão foi (ou será) aberta; `prefer` decide entre TLS e texto simples em connect(). */
  private clientConfig(useTls = this.useTls): ClientConfig {
    const s = this.slot.settings(this.config, this.secrets, 5432);
    return {
      host: s.host,
      port: s.port,
      user: s.user,
      password: s.password,
      database: s.database,
      // Com túnel o host é 127.0.0.1: o certificado é conferido contra o nome verdadeiro do servidor.
      ssl: !useTls ? false : s.ssl === 'verify' ? (this.slot.active ? { rejectUnauthorized: true, servername: s.serverName } : true) : { rejectUnauthorized: false },
      application_name: 'DBaser',
      connectionTimeoutMillis: 10_000,
      keepAlive: true,
      types: typeParsers,
    };
  }

  async connect(): Promise<void> {
    try {
      await this.slot.open(this.config, this.secrets, 5432);
      await this.connectDirect();
    } catch (e) {
      await this.slot.close();
      throw e;
    }
  }

  private async connectDirect(): Promise<void> {
    const mode = serverSettings(this.config, this.secrets, 5432).ssl;
    this.useTls = mode !== 'disable';
    try {
      await this.open();
    } catch (e) {
      // prefer: servidor sem TLS → tenta de novo em texto simples (como o psql).
      if (mode !== 'prefer' || !/does not support SSL/i.test(describeError(e))) throw e;
      this.useTls = false;
      await this.open();
    }
  }

  private async open(): Promise<void> {
    const client = new (pg().Client)(this.clientConfig());
    // Sem estes handlers, uma conexão derrubada pelo servidor viraria exceção não tratada no host de extensões.
    client.on('error', () => {
      this.alive = false;
    });
    client.on('end', () => {
      this.alive = false;
    });
    try {
      await client.connect();
    } catch (e) {
      throw new Error(describeError(e));
    }
    this.client = client;
    this.alive = true;
  }

  isAlive(): boolean {
    return this.alive;
  }

  async serverVersion(): Promise<string | undefined> {
    const v = (await this.rows('SHOW server_version'))[0]?.[0];
    return typeof v === 'string' ? v.split(' ')[0] : undefined; // "17.2 (Debian 17.2-1)" -> "17.2"
  }

  async disconnect(): Promise<void> {
    this.alive = false;
    const client = this.client;
    this.client = undefined;
    await client?.end().catch(() => undefined);
    await this.slot.close();
  }

  private pg(): Client {
    if (!this.client) throw new Error(t('Connection closed.'));
    return this.client;
  }

  /** O que o servidor disse no fim do último comando: 'T' = numa transação, 'E' = numa que falhou, 'I' = em nenhuma. */
  inTransaction(): boolean {
    const status = this.client?.getTransactionStatus();
    return status === 'T' || status === 'E';
  }

  /**
   * Termina em ROLLBACK, e não em COMMIT: assim um `SET search_path` que a leitura tenha feito também é desfeito. O começo e o fim vão pelo
   * protocolo simples (uma ida e volta cada); por `execute`, que abre um cursor, seriam três.
   */
  async readOnlyTransaction<T>(read: () => Promise<T>): Promise<T> {
    if (this.inTransaction()) return read();
    await this.rows('BEGIN READ ONLY');
    try {
      return await read();
    } finally {
      // um cancelamento que chega atrasado pode derrubar o próprio ROLLBACK, e a sessão ficaria presa na transação: tenta mais uma vez
      await this.rows('ROLLBACK')
        .catch(() => this.rows('ROLLBACK'))
        .catch(() => undefined);
    }
  }

  private async rows(text: string, values: unknown[] = []): Promise<unknown[][]> {
    while (this.reserved) await this.reserved;
    return this.query(text, values);
  }

  /** Consulta na hora, sem esperar a vez: só para quem está com a sessão reservada (ver `ddl`). */
  private async query(text: string, values: unknown[] = []): Promise<unknown[][]> {
    try {
      const r = await this.pg().query({ text, values, rowMode: 'array' });
      return r.rows as unknown[][];
    } catch (e) {
      throw new Error(describeError(e));
    }
  }

  /** Funções e procedimentos do banco, para o autocomplete e o Parameter Info (ver routines.ts). */
  routines(): Promise<RoutineInfo[]> {
    return postgresRoutines((sql) => this.rows(sql));
  }

  async children(parent?: NodeRef): Promise<TreeNode[]> {
    const path = parent?.path ?? [];
    if (path.length === 0 && this.config.options.allDatabases === 'true') {
      // Cada banco é uma sessão própria (o PostgreSQL não troca de banco dentro da sessão): o gerenciador abre a derivada.
      const rows = await this.rows(
        `SELECT datname FROM pg_database WHERE datallowconn AND NOT datistemplate AND has_database_privilege(datname, 'CONNECT')`,
      );
      const current = serverSettings(this.config, this.secrets, 5432).database;
      return sortNames(rows.map((r) => String(r[0])), current).map((name) => ({
        ref: { kind: 'database', path: [name] },
        label: name,
        hasChildren: true,
        scope: name,
      }));
    }
    if (path.length === 0) {
      const rows = await this.rows(
        `SELECT nspname FROM pg_namespace
         WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema'`,
      );
      return sortNames(rows.map((r) => String(r[0])), 'public').map((name) => ({
        ref: { kind: 'schema', path: [name] },
        label: name,
        hasChildren: true,
      }));
    }
    if (path.length === 1) {
      const rows = await this.rows(
        `SELECT c.relname, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') ORDER BY c.relname`,
        [path[0]],
      );
      const note: Record<string, string> = { m: t('materialized'), p: t('partitioned'), f: t('foreign') };
      return rows.map(([name, kind]) => ({
        ref: { kind: kind === 'v' || kind === 'm' ? 'view' : 'table', path: [path[0]!, String(name)] },
        label: String(name),
        description: note[String(kind)],
        hasChildren: true,
      }));
    }
    const rows = await this.rows(
      `SELECT a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull,
              EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY (i.indkey))
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
       ORDER BY a.attnum`,
      [path[0], path[1]],
    );
    return rows.map(([name, type, notNull, pk]) => ({
      ref: { kind: 'column', path: [path[0]!, path[1]!, String(name)] },
      label: String(name),
      description: [String(type), pk ? 'PK' : '', notNull ? 'NOT NULL' : ''].filter(Boolean).join(' · '),
      hasChildren: false,
    }));
  }

  /** A árvore em detalhe (ver postgresBrowse.ts); as colunas de tabelas e views seguem sendo as de `children`. */
  async browse(parent?: NodeRef, context: { scoped?: boolean } = {}): Promise<TreeNode[]> {
    if (parent?.kind === 'table' || parent?.kind === 'view') return this.children(parent);
    return pgBrowse((text, values) => this.rows(text, values), parent, {
      allDatabases: this.config.options.allDatabases === 'true',
      scoped: context.scoped === true,
      current: serverSettings(this.config, this.secrets, 5432).database ?? '',
    });
  }

  definition(ref: NodeRef): Promise<string> {
    return pgDefinition((text, values) => this.rows(text, values), ref);
  }

  previewQuery(ref: NodeRef, limit: number): string {
    return `SELECT * FROM ${ref.path.slice(0, 2).map(quoteIdent).join('.')} LIMIT ${limit}`;
  }

  /**
   * DDL de uma tabela/view como o PostgreSQL a guarda, montado dos catálogos (o PostgreSQL não tem um SHOW CREATE TABLE):
   * colunas com default/identity/serial/gerada/collation, PK/UNIQUE/CHECK/EXCLUDE dentro do CREATE TABLE, chaves estrangeiras
   * (com ações e deferimento), índices e comentários em comandos à parte; partições (PARTITION BY e PARTITION OF, até
   * sub-partições), herança, triggers (com as funções que eles chamam), dono, GRANT de tabela e de coluna, segurança por linha e
   * políticas. Durante a leitura o search_path vira pg_catalog, para os nomes saírem sempre qualificados com o esquema.
   *
   * O search_path só vale dentro de uma transação, e nunca fica na sessão: num pooler em modo transação (PgBouncer, Neon, Supabase) ela é
   * dividida com outros clientes, que deixariam de achar as próprias tabelas. Com uma transação da pessoa já aberta, lê dentro dela.
   */
  async ddl(ref: NodeRef, options: DdlOptions = {}): Promise<TableDdl> {
    const [schema, table] = ref.path;
    if (!schema || !table) throw new Error(t('Invalid table.'));
    while (this.reserved) await this.reserved;
    let release!: () => void;
    this.reserved = new Promise((done) => (release = done));
    try {
      // vem depois do que ainda corria na sessão: só então se sabe se há uma transação aberta
      const previous = String((await this.query('SHOW search_path'))[0]?.[0] ?? '');
      const own = !this.inTransaction();
      if (own) await this.query('BEGIN READ ONLY');
      try {
        await this.query("SELECT set_config('search_path', 'pg_catalog', true)");
        return await this.ddlOf(schema, table, options);
      } finally {
        await (own ? this.query('ROLLBACK') : this.query("SELECT set_config('search_path', $1, true)", [previous])).catch(() => undefined);
      }
    } finally {
      this.reserved = undefined;
      release();
    }
  }

  private async ddlOf(schema: string, table: string, options: DdlOptions): Promise<TableDdl> {
    const q = quoteIdent;
    const full = `${q(schema)}.${q(table)}`;
    const rel = await this.query(
      `SELECT c.oid, c.relkind, c.relpersistence, c.relispartition, obj_description(c.oid, 'pg_class'), pg_get_partkeydef(c.oid),
              c.relrowsecurity, c.relforcerowsecurity, quote_ident(o.rolname)
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_roles o ON o.oid = c.relowner
       WHERE n.nspname = $1 AND c.relname = $2`,
      [schema, table],
    );
    if (rel.length === 0) throw new Error(t('Table not found: {0}.{1}', schema, table));
    const [oid, kind, persistence, , comment, partKey, rowSecurity, forceRowSecurity, owner] = rel[0]!;
    const notes: string[] = [];
    const before: string[] = [];
    const partitions: string[] = [];
    const after: string[] = [];
    const triggers: string[] = [];
    const permissions: string[] = [];
    const commentOn = (target: string, text: unknown) => (text === null || text === undefined ? [] : [`COMMENT ON ${target} IS ${quoteLiteral(String(text))}`]);
    if (kind === 'f') notes.push(t('foreign table: the remote server options were not included'));
    const relWord = kind === 'm' ? 'MATERIALIZED VIEW' : 'TABLE';

    // índices que não nascem de uma restrição (as restrições já vão dentro do CREATE TABLE); os de uma tabela particionada
    // saem sem o ONLY, para o PostgreSQL criar também os das partições
    const indexes = (
      await this.query(
        `SELECT pg_get_indexdef(i.indexrelid) FROM pg_index i
         WHERE i.indrelid = $1 AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid AND k.contype IN ('p', 'u', 'x'))
         ORDER BY (SELECT relname FROM pg_class WHERE oid = i.indexrelid)`,
        [oid],
      )
    ).map((r) => String(r[0]).replace(/ ON ONLY /, ' ON '));

    // triggers: o texto de cada um e a função que ele chama (para o script rodar num banco que não a tem)
    const version = Number((await this.query("SELECT current_setting('server_version_num')"))[0]?.[0] ?? 0);
    const trg = await this.query(
      `SELECT t.tgname, pg_get_triggerdef(t.oid, true), t.tgenabled, t.tgfoid FROM pg_trigger t
       WHERE t.tgrelid = $1 AND NOT t.tgisinternal${version >= 130000 ? ' AND t.tgparentid = 0' : ''} ORDER BY t.tgname`,
      [oid],
    );
    if (trg.length > 0 && options.triggers === false) notes.push(tn('{0} trigger omitted (option off)', '{0} triggers omitted (option off)', trg.length));
    else {
      for (const [name, def, enabled, fn] of trg) {
        for (const f of await this.query(
          `SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE p.oid = $1 AND n.nspname NOT IN ('pg_catalog', 'information_schema')
             AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')`,
          [fn],
        )) {
          const text = String(f[0]).trim();
          if (!before.includes(text)) before.push(text);
        }
        triggers.push(String(def));
        if (enabled === 'D') triggers.push(`ALTER ${relWord} ${full} DISABLE TRIGGER ${q(String(name))}`);
        else if (enabled === 'R') triggers.push(`ALTER ${relWord} ${full} ENABLE REPLICA TRIGGER ${q(String(name))}`);
        else if (enabled === 'A') triggers.push(`ALTER ${relWord} ${full} ENABLE ALWAYS TRIGGER ${q(String(name))}`);
      }
    }

    // permissões: dono, GRANT (tabela e coluna), segurança por linha e políticas
    if (options.permissions !== false) {
      permissions.push(`ALTER ${relWord} ${full} OWNER TO ${String(owner)}`);
      const grants = new Map<string, { to: string; grantable: boolean; privs: string[] }>();
      for (const [to, priv, grantable, isOwner] of await this.query(
        `SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(r.rolname) END, a.privilege_type, a.is_grantable, a.grantee = c.relowner
         FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a LEFT JOIN pg_roles r ON r.oid = a.grantee
         WHERE c.oid = $1 ORDER BY 1, 2`,
        [oid],
      )) {
        if (isOwner === true) continue; // o dono tem tudo por padrão
        const k = `${String(to)}|${grantable === true}`;
        const g = grants.get(k) ?? { to: String(to), grantable: grantable === true, privs: [] };
        g.privs.push(String(priv));
        grants.set(k, g);
      }
      for (const g of grants.values()) permissions.push(`GRANT ${g.privs.join(', ')} ON TABLE ${full} TO ${g.to}${g.grantable ? ' WITH GRANT OPTION' : ''}`);
      const colGrants = new Map<string, { col: string; to: string; grantable: boolean; privs: string[] }>();
      for (const [col, to, priv, grantable] of await this.query(
        `SELECT quote_ident(a.attname), CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(r.rolname) END, x.privilege_type, x.is_grantable
         FROM pg_attribute a CROSS JOIN LATERAL aclexplode(a.attacl) x LEFT JOIN pg_roles r ON r.oid = x.grantee
         WHERE a.attrelid = $1 AND a.attacl IS NOT NULL AND NOT a.attisdropped ORDER BY a.attnum, 2, 3`,
        [oid],
      )) {
        const k = `${String(col)}|${String(to)}|${grantable === true}`;
        const g = colGrants.get(k) ?? { col: String(col), to: String(to), grantable: grantable === true, privs: [] };
        g.privs.push(String(priv));
        colGrants.set(k, g);
      }
      for (const g of colGrants.values()) permissions.push(`GRANT ${g.privs.map((p) => `${p} (${g.col})`).join(', ')} ON TABLE ${full} TO ${g.to}${g.grantable ? ' WITH GRANT OPTION' : ''}`);
      if (rowSecurity === true) permissions.push(`ALTER TABLE ${full} ENABLE ROW LEVEL SECURITY`);
      if (forceRowSecurity === true) permissions.push(`ALTER TABLE ${full} FORCE ROW LEVEL SECURITY`);
      const roleList = (v: unknown) => (Array.isArray(v) ? v.map(String) : String(v ?? '').replace(/^\{|\}$/g, '').split(',').filter(Boolean));
      for (const [name, permissive, roles, cmd, using, check] of await this.query(
        'SELECT policyname, permissive, roles, cmd, qual, with_check FROM pg_policies WHERE schemaname = $1 AND tablename = $2 ORDER BY policyname',
        [schema, table],
      )) {
        const to = roleList(roles).map((r) => (r.toLowerCase() === 'public' ? 'PUBLIC' : q(r))).join(', ');
        permissions.push(
          `CREATE POLICY ${q(String(name))} ON ${full} AS ${String(permissive)} FOR ${String(cmd)}${to ? ` TO ${to}` : ''}${using ? ` USING (${String(using)})` : ''}${check ? ` WITH CHECK (${String(check)})` : ''}`,
        );
      }
    }

    if (kind === 'v' || kind === 'm') {
      const def = String((await this.query('SELECT pg_get_viewdef($1::oid, true)', [oid]))[0]?.[0] ?? '').trim().replace(/;$/, '');
      after.push(...indexes, ...commentOn(`${kind === 'm' ? 'MATERIALIZED VIEW' : 'VIEW'} ${full}`, comment));
      return {
        ...(before.length > 0 ? { before } : {}),
        create: kind === 'm' ? `CREATE MATERIALIZED VIEW ${full} AS\n${def}\nWITH DATA` : `CREATE OR REPLACE VIEW ${full} AS\n${def}`,
        after,
        triggers,
        permissions,
        notes,
      };
    }

    const cols = await this.query(
      `SELECT a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid), a.attidentity, a.attgenerated,
              CASE WHEN a.attcollation <> 0 AND a.attcollation <> t.typcollation
                   THEN (SELECT quote_ident(cn.nspname) || '.' || quote_ident(co.collname) FROM pg_collation co JOIN pg_namespace cn ON cn.oid = co.collnamespace WHERE co.oid = a.attcollation) END,
              col_description(a.attrelid, a.attnum)
       FROM pg_attribute a
       JOIN pg_type t ON t.oid = a.atttypid
       LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
      [oid],
    );
    const seqs = new Map<string, { identity: boolean; start: number; step: number }>();
    for (const [name, type, start, step] of await this.query(
      `SELECT a.attname, dep.deptype, s.seqstart, s.seqincrement
       FROM pg_depend dep
       JOIN pg_class sc ON sc.oid = dep.objid AND sc.relkind = 'S'
       JOIN pg_sequence s ON s.seqrelid = sc.oid
       JOIN pg_attribute a ON a.attrelid = dep.refobjid AND a.attnum = dep.refobjsubid
       WHERE dep.refobjid = $1 AND dep.deptype IN ('a', 'i')`,
      [oid],
    )) {
      seqs.set(String(name), { identity: type === 'i', start: Number(start), step: Number(step) });
    }
    const SERIAL: Record<string, string> = { integer: 'serial', bigint: 'bigserial', smallint: 'smallserial' };
    const lines: string[] = [];
    for (const [name, type, notNull, def, identity, generated, collation, colComment] of cols) {
      const n = String(name);
      let t = String(type);
      const parts: string[] = [];
      const seq = seqs.get(n);
      if (collation) parts.push(`COLLATE ${String(collation)}`);
      if (generated === 's') parts.push(`GENERATED ALWAYS AS (${String(def)}) STORED`);
      else if (identity === 'a' || identity === 'd') {
        const opt = seq && (seq.start !== 1 || seq.step !== 1) ? ` (START WITH ${seq.start} INCREMENT BY ${seq.step})` : '';
        parts.push(`GENERATED ${identity === 'a' ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY${opt}`);
      } else if (seq && !seq.identity && SERIAL[t] && /^nextval\(/.test(String(def ?? ''))) {
        t = SERIAL[t]!; // a sequência pertence à coluna: serial recria os dois
      } else if (def !== null && def !== undefined) parts.push(`DEFAULT ${String(def)}`);
      if (notNull === true) parts.push('NOT NULL');
      lines.push(`${q(n)} ${t}${parts.length > 0 ? ` ${parts.join(' ')}` : ''}`);
      after.push(...commentOn(`COLUMN ${full}.${q(n)}`, colComment));
    }
    for (const [name, def] of await this.query(
      `SELECT conname, pg_get_constraintdef(oid, true) FROM pg_constraint
       WHERE conrelid = $1 AND contype IN ('p', 'u', 'c', 'x') ORDER BY (contype = 'p') DESC, contype, conname`,
      [oid],
    )) {
      lines.push(`CONSTRAINT ${q(String(name))} ${String(def)}`);
    }

    // herança tradicional (INHERITS): a tabela pai precisa existir antes
    const parents = (
      await this.query(
        `SELECT quote_ident(n.nspname) || '.' || quote_ident(c.relname) FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhparent
         JOIN pg_namespace n ON n.oid = c.relnamespace WHERE i.inhrelid = $1 ORDER BY i.inhseqno`,
        [oid],
      )
    ).map((r) => String(r[0]));
    const inherits = parents.length > 0 && !rel[0]![3] ? ` INHERITS (${parents.join(', ')})` : '';
    if (inherits) notes.push(t('inherits from {0}: create the parent table first', parents.join(', ')));

    // partições: PARTITION BY na tabela e um CREATE TABLE ... PARTITION OF por partição (recursivo)
    const MAX_PARTITIONS = 2000;
    let count = 0;
    const walk = async (parentOid: unknown, parentFull: string, depth: number): Promise<void> => {
      const kids = await this.query(
        `SELECT c.oid, n.nspname, c.relname, c.relkind, pg_get_expr(c.relpartbound, c.oid), pg_get_partkeydef(c.oid), c.relpersistence
         FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE i.inhparent = $1 ORDER BY c.relname`,
        [parentOid],
      );
      for (const [childOid, ns, name, childKind, bound, key, persist] of kids) {
        if (++count > MAX_PARTITIONS) {
          if (count === MAX_PARTITIONS + 1) notes.push(t('more than {0} partitions: the rest were omitted', MAX_PARTITIONS));
          return;
        }
        const childFull = `${q(String(ns))}.${q(String(name))}`;
        partitions.push(`CREATE ${persist === 'u' ? 'UNLOGGED ' : ''}TABLE ${childFull} PARTITION OF ${parentFull} ${String(bound)}${childKind === 'p' ? ` PARTITION BY ${String(key)}` : ''}`);
        // índices só da partição (os herdados do pai nascem sozinhos)
        for (const r of await this.query(
          `SELECT pg_get_indexdef(i.indexrelid) FROM pg_index i
           WHERE i.indrelid = $1 AND NOT EXISTS (SELECT 1 FROM pg_inherits h WHERE h.inhrelid = i.indexrelid)
             AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid AND k.contype IN ('p', 'u', 'x'))`,
          [childOid],
        )) {
          after.push(String(r[0]));
        }
        if (childKind === 'p' && depth < 8) await walk(childOid, childFull, depth + 1);
      }
    };
    if (kind === 'p') await walk(oid, full, 0);

    // chaves estrangeiras à parte (ALTER TABLE): a ordem de criação das tabelas deixa de importar
    const names = (keys: string, relation: string) =>
      `(SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(${keys}) WITH ORDINALITY k(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = ${relation} AND a.attnum = k.attnum)`;
    const ACTION: Record<string, string> = { r: 'RESTRICT', c: 'CASCADE', n: 'SET NULL', d: 'SET DEFAULT' };
    const fks = await this.query(
      `SELECT con.conname, ${names('con.conkey', 'con.conrelid')}, n2.nspname, c2.relname, ${names('con.confkey', 'con.confrelid')},
              con.confupdtype, con.confdeltype, con.confmatchtype, con.condeferrable, con.condeferred
       FROM pg_constraint con JOIN pg_class c2 ON c2.oid = con.confrelid JOIN pg_namespace n2 ON n2.oid = c2.relnamespace
       WHERE con.contype = 'f' AND con.conrelid = $1 AND con.conparentid = 0 ORDER BY con.conname`,
      [oid],
    );
    const list = (v: unknown) => (Array.isArray(v) ? v.map((x) => q(String(x))).join(', ') : '');
    const fkLines = fks.map(([name, cols2, rs, rt, rcols, upd, del, match, deferrable, deferred]) => {
      const tail = [
        match === 'f' ? 'MATCH FULL' : '',
        ACTION[String(upd)] ? `ON UPDATE ${ACTION[String(upd)]}` : '',
        ACTION[String(del)] ? `ON DELETE ${ACTION[String(del)]}` : '',
        deferrable === true ? `DEFERRABLE${deferred === true ? ' INITIALLY DEFERRED' : ''}` : '',
      ].filter(Boolean);
      return `ALTER TABLE ${full} ADD CONSTRAINT ${q(String(name))} FOREIGN KEY (${list(cols2)}) REFERENCES ${q(String(rs))}.${q(String(rt))} (${list(rcols)})${tail.length > 0 ? ` ${tail.join(' ')}` : ''}`;
    });
    after.unshift(...indexes, ...fkLines);
    after.push(...commentOn(`TABLE ${full}`, comment));
    return {
      ...(before.length > 0 ? { before } : {}),
      create: `CREATE ${persistence === 'u' ? 'UNLOGGED ' : ''}TABLE ${full} (\n  ${lines.join(',\n  ')}\n)${kind === 'p' && partKey ? ` PARTITION BY ${String(partKey)}` : ''}${inherits}`,
      partitions,
      after,
      triggers,
      permissions,
      notes,
    };
  }

  async indexes(ref: NodeRef): Promise<IndexInfo[]> {
    const [schema, table] = ref.path;
    if (!schema || !table) throw new Error(t('Invalid table.'));
    const rows = await this.rows(
      `SELECT i.relname, ix.indisunique, ix.indisprimary, am.amname, pg_get_indexdef(ix.indexrelid),
              (SELECT array_agg(a.attname::text ORDER BY k.ord)
               FROM unnest(ix.indkey::int2[]) WITH ORDINALITY k(attnum, ord)
               JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = k.attnum WHERE k.attnum > 0)
       FROM pg_index ix
       JOIN pg_class t ON t.oid = ix.indrelid
       JOIN pg_class i ON i.oid = ix.indexrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       JOIN pg_am am ON am.oid = i.relam
       WHERE n.nspname = $1 AND t.relname = $2
       ORDER BY ix.indisprimary DESC, i.relname`,
      [schema, table],
    );
    return rows.map(([name, unique, primary, method, def, cols]) => ({
      name: String(name),
      columns: Array.isArray(cols) ? cols.map(String) : [],
      unique: unique === true,
      primary: primary === true,
      method: String(method),
      definition: String(def),
    }));
  }

  async erd(ref: NodeRef | undefined, options: { maxTables?: number } = {}): Promise<ErdModel> {
    // Um esquema: só ele. Sem esquema (o banco inteiro): todos, menos os do sistema.
    const schema = ref?.kind === 'schema' ? ref.path[0] : undefined;
    const params = schema ? [schema] : [];
    const user = `n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'${schema ? ' AND n.nspname = $1' : ''}`;
    const cols = await this.rows(
      `SELECT n.nspname, c.relname, c.relkind, a.attname, format_type(a.atttypid, a.atttypmod), NOT a.attnotnull,
              EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY (i.indkey))
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT c.relispartition AND a.attnum > 0 AND NOT a.attisdropped AND ${user}
       ORDER BY n.nspname, c.relname, a.attnum`,
      params,
    );
    const names = (keys: string, rel: string) =>
      `(SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(${keys}) WITH ORDINALITY k(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = ${rel} AND a.attnum = k.attnum)`;
    const fks = await this.rows(
      `SELECT con.conname, n.nspname, c1.relname, n2.nspname, c2.relname, ${names('con.conkey', 'con.conrelid')}, ${names('con.confkey', 'con.confrelid')}
       FROM pg_constraint con
       JOIN pg_class c1 ON c1.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c1.relnamespace
       JOIN pg_class c2 ON c2.oid = con.confrelid
       JOIN pg_namespace n2 ON n2.oid = c2.relnamespace
       WHERE con.contype = 'f' AND con.conparentid = 0 AND ${user}
       ORDER BY con.conname`,
      params,
    );
    const tables = new Map<string, RawTable>();
    for (const [s, t, kind, name, type, nullable, pk] of cols) {
      const key = `${String(s)}\u0000${String(t)}`;
      const table = tables.get(key) ?? { path: [String(s), String(t)], kind: kind === 'v' || kind === 'm' ? 'view' : 'table', columns: [] };
      table.columns.push({ name: String(name), type: String(type), nullable: nullable === true, primaryKey: pk === true });
      tables.set(key, table);
    }
    const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
    const raw: RawFk[] = fks.map(([name, s, t, rs, rt, cs, rcs]) => ({ name: String(name), from: [String(s), String(t)], columns: list(cs), to: [String(rs), String(rt)], refColumns: list(rcs) }));
    return buildErdModel(schema ? t('Schema {0}', schema) : t('All schemas'), [...tables.values()], raw, options);
  }

  async explain(statement: string, options: { analyze: boolean }): Promise<string> {
    const r = await this.execute(`EXPLAIN ${options.analyze ? '(ANALYZE, BUFFERS, VERBOSE) ' : ''}${statement}`, { maxRows: 5000 });
    return planText(r);
  }

  async tableInfo(ref: NodeRef): Promise<TableInfo> {
    const [schema, table] = ref.path;
    if (!schema || !table) throw new Error(t('Invalid table.'));
    const cols = await this.rows(
      `SELECT a.attname, format_type(a.atttypid, a.atttypmod), NOT a.attnotnull,
              (a.atthasdef OR a.attidentity <> '') AS auto, a.attgenerated <> '' AS generated,
              EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY (i.indkey)) AS pk,
              c.relkind,
              -- valores de um tipo enum (ou de um domínio sobre enum) e os CHECK do domínio (VALUE IN (...)): a lista ao editar
              (SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) FROM pg_enum e
                WHERE e.enumtypid = CASE WHEN ty.typtype = 'd' THEN ty.typbasetype ELSE ty.oid END) AS enum_values,
              (SELECT array_agg(pg_get_constraintdef(dc.oid)) FROM pg_constraint dc WHERE dc.contypid = ty.oid AND dc.contype = 'c') AS domain_checks
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_type ty ON ty.oid = a.atttypid
       WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
       ORDER BY a.attnum`,
      [schema, table],
    );
    if (cols.length === 0) throw new Error(t('Table not found: {0}.{1}', schema, table));
    const kind = String(cols[0]![6]);
    // Nomes das colunas de uma chave, na ordem em que foram declaradas (unnest ... WITH ORDINALITY).
    const names = (keys: string, rel: string) =>
      `(SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(${keys}) WITH ORDINALITY k(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = ${rel} AND a.attnum = k.attnum)`;
    const fkSql = (side: 'out' | 'in') => `
      SELECT con.conname, n2.nspname, c2.relname, ${names('con.conkey', 'con.conrelid')}, ${names('con.confkey', 'con.confrelid')}
      FROM pg_constraint con
      JOIN pg_class c1 ON c1.oid = ${side === 'out' ? 'con.conrelid' : 'con.confrelid'}
      JOIN pg_namespace n1 ON n1.oid = c1.relnamespace
      JOIN pg_class c2 ON c2.oid = ${side === 'out' ? 'con.confrelid' : 'con.conrelid'}
      JOIN pg_namespace n2 ON n2.oid = c2.relnamespace
      WHERE con.contype = 'f' AND n1.nspname = $1 AND c1.relname = $2
      ORDER BY con.conname`;
    const out = await this.rows(fkSql('out'), [schema, table]);
    const inc = await this.rows(fkSql('in'), [schema, table]);
    const checks = await this.rows(
      `SELECT pg_get_constraintdef(con.oid) FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE con.contype = 'c' AND n.nspname = $1 AND c.relname = $2 ORDER BY con.conname`,
      [schema, table],
    );
    const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
    const columns = cols.map(([name, type, nullable, auto, generated, pk, , enumValues, domainChecks]): TableColumn => {
      // enum: a ordem do tipo; CHECK do domínio (VALUE IN (...)): restringe mais
      let values = list(enumValues);
      for (const def of list(domainChecks)) {
        const found = [...checksValues([def])].find(([k]) => k.toLowerCase() === 'value')?.[1];
        if (found) values = values.length ? values.filter((v) => found.includes(v)) : found;
      }
      return {
        name: String(name), type: String(type), nullable: nullable === true, auto: auto === true, generated: generated === true, primaryKey: pk === true,
        ...(values.length ? { values } : {}),
      };
    });
    return {
      path: [schema, table],
      columns: withAllowedValues(columns, checksValues(checks.map((r) => String(r[0])))),
      primaryKey: cols.filter((c) => c[5] === true).map((c) => String(c[0])),
      foreignKeys: out.map(([name, s, t, cs, rs]) => ({ name: String(name), columns: list(cs), refPath: [String(s), String(t)], refColumns: list(rs) })),
      incoming: inc.map(([name, s, t, cs, rs]) => ({ name: String(name), path: [String(s), String(t)], columns: list(cs), refColumns: list(rs) })),
      ...(schema === 'pg_catalog' || schema === 'information_schema'
        ? { readOnlyReason: t('System objects are read-only here: change them through the query editor.') }
        : kind === 'v' || kind === 'm'
          ? { readOnlyReason: t('Views are not editable.') }
          : kind === 'f'
            ? { readOnlyReason: t('Foreign tables are read-only here.') }
            : {}),
    };
  }

  async execute(text: string, options: ExecuteOptions = {}): Promise<QueryResult> {
    while (this.reserved) await this.reserved;
    const max = options.maxRows ?? DEFAULT_MAX_ROWS;
    const client = this.pg();
    const started = performance.now();
    this.cancelRequested = false;
    this.running = true;
    try {
      // Cursor: lê só max+1 linhas e fecha o portal, em vez de trazer um resultado de milhões de linhas para a memória.
      const Cursor = cursorLib();
      const cursor = client.query(new Cursor(text, [], { rowMode: 'array', types: typeParsers }));
      const { rows, fields, command, rowCount } = await new Promise<{
        rows: unknown[][];
        fields: FieldDef[];
        command: string;
        rowCount: number;
      }>((resolve, reject) => {
        cursor.read(max + 1, (err, got, result) => {
          if (err) reject(err);
          else resolve({ rows: got as unknown[][], fields: result.fields ?? [], command: result.command, rowCount: result.rowCount ?? 0 });
        });
      });
      await new Promise<void>((resolve) => cursor.close(() => resolve()));
      const durationMs = Math.round(performance.now() - started);

      if (fields.length === 0) {
        const counted = isDml(text) || /^(INSERT|UPDATE|DELETE|MERGE|COPY)$/.test(command ?? '');
        const message = counted ? affectedMessage(rowCount) : t('Command executed.');
        return { columns: [], rows: [], rowCount: 0, truncated: false, durationMs, message, ...(counted ? { affected: rowCount } : {}) };
      }
      const truncated = rows.length > max;
      const kept = truncated ? rows.slice(0, max) : rows;
      const names = await this.typeNames(fields.map((f) => f.dataTypeID));
      return {
        columns: fields.map((f) => ({ name: f.name, type: names.get(f.dataTypeID) ?? String(f.dataTypeID) })),
        rows: kept.map((r) => r.map(toJsonValue)),
        rowCount: kept.length,
        truncated,
        durationMs,
      };
    } catch (e) {
      if (this.cancelRequested) throw new Error(t('Query canceled.'));
      throw new Error(describeError(e));
    } finally {
      this.running = false;
    }
  }

  /** Cancela com pg_cancel_backend, numa conexão auxiliar (a principal está ocupada com a consulta). */
  async cancel(): Promise<void> {
    const pid = (this.client as unknown as { processID?: number } | undefined)?.processID;
    if (!this.running || !pid) return;
    this.cancelRequested = true;
    const side = new (pg().Client)({ ...this.clientConfig(), connectionTimeoutMillis: 5000 });
    side.on('error', () => undefined);
    try {
      await side.connect();
      await side.query('SELECT pg_cancel_backend($1)', [pid]);
    } finally {
      await side.end().catch(() => undefined);
    }
  }

  private async typeNames(oids: number[]): Promise<Map<number, string>> {
    const unknown = [...new Set(oids)].filter((o) => !(o in TYPE_NAMES) && !this.extraTypes.has(o));
    if (unknown.length > 0) {
      try {
        const rows = await this.rows('SELECT oid::int, typname FROM pg_type WHERE oid = ANY ($1::oid[])', [unknown]);
        for (const [oid, name] of rows) {
          const n = String(name);
          this.extraTypes.set(Number(oid), n.startsWith('_') ? `${n.slice(1)}[]` : n);
        }
      } catch {
        /* sem nome amigável: cai no número do OID */
      }
    }
    return new Map(oids.map((o) => [o, TYPE_NAMES[o] ?? this.extraTypes.get(o) ?? String(o)]));
  }
}

export const postgresFactory: DriverFactory = {
  kind: 'postgres',
  isReadOnly: sqlReadOnly('postgres'),
  dataTab: true,
  erd: 'nodes',
  label: 'PostgreSQL',
  icon: 'server',
  fields: serverFields({ port: '5432', user: 'postgres', databaseLabel: t('Database (blank = the user default)'), allDatabases: true }),
  create: (config, secrets) => new PostgresDriver(config, secrets),
};
