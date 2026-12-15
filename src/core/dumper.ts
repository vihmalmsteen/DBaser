import { dumpFlavor, insertStatements, keyOf, pageQuery, planTable, terminate, type DumpFlavor } from './dump';
import type { ErdTable } from './erd';
import { composeDdl, creationSequence } from './erdExport';
import { t, tn } from './i18n';
import { typeFamily } from './table';
import type { Driver, JsonValue, NodeRef, TableDdl } from './types';

// ---------------------------------------------------------------------------------------------------------------------
// Dump de banco: lê o banco por um `Driver` e escreve um script SQL por um `sink`. Sem `vscode`: roda nos testes contra os bancos
// de verdade (o teste restaura o script num banco limpo e compara os dados).
//
// Ordem do script: cabeçalho e ajustes da sessão → esquemas → (DROP) → tipos, sequências, funções e procedimentos → tabelas e views
// → DADOS → o que depende dos dados (índices, chaves estrangeiras, triggers, permissões) → eventos → fim. Chaves estrangeiras e
// triggers vêm depois dos dados para a carga não depender da ordem das tabelas nem disparar nada.
// ---------------------------------------------------------------------------------------------------------------------

export interface DumpOptions {
  /** Esquema/banco do dump (o mesmo escopo do diagrama ER); sem ele, o que o driver considera a raiz. */
  scope?: NodeRef;
  /** Chaves (`ErdTable.key`) das tabelas e views escolhidas; sem isso, todas do escopo. */
  keys?: string[];
  /** A sessão é a de um banco aberto por dentro de uma conexão (PostgreSQL com todos os bancos): a raiz da árvore é o conteúdo do banco. */
  scoped?: boolean;
  structure: boolean;
  data: boolean;
  /** Tipos, sequências, funções, procedimentos e eventos. */
  programmable: boolean;
  /** `DROP … IF EXISTS` antes de cada CREATE. */
  drop: boolean;
  triggers: boolean;
  permissions: boolean;
  /** Linhas por INSERT (padrão 250). */
  rowsPerInsert?: number;
  /** Linhas lidas por consulta (padrão 2000). */
  pageSize?: number;
  /** Texto do cabeçalho: de onde vem o dump. */
  origin?: string;
}

export interface DumpProgress {
  phase: 'read' | 'structure' | 'data' | 'objects';
  /** O que está sendo feito agora (nome da tabela...). */
  label: string;
  tableIndex: number;
  tableCount: number;
  /** Linhas escritas no total. */
  rows: number;
}

export interface DumpHooks {
  progress?(p: DumpProgress): void;
  signal?: AbortSignal;
}

export interface DumpSummary {
  tables: number;
  views: number;
  /** Tabelas cujos dados foram escritos. */
  dataTables: number;
  rows: number;
  /** Funções, procedimentos, tipos, sequências e eventos. */
  objects: number;
  bytes: number;
  /** O que não saiu como no banco (coluna de tipo que não dá para ler de volta, DDL que falhou...). */
  warnings: string[];
}

export class DumpCancelled extends Error {
  constructor() {
    super(t('Dump cancelled.'));
    this.name = 'DumpCancelled';
  }
}

const DEFAULT_ROWS_PER_INSERT = 250;
const DEFAULT_PAGE = 2000;
const MAX_INSERT_CHARS = 512 * 1024;

type Group = 'types' | 'sequences' | 'functions' | 'procedures' | 'events';
const OBJECT_KIND: Record<string, Group> = { type: 'types', sequence: 'sequences', function: 'functions', procedure: 'procedures', event: 'events' };
/** As pastas que vale a pena abrir ao procurar objetos de programação (as de tabelas e views o diagrama já traz). */
const WALK = new Set(['schemas', 'procedures', 'functions', 'sequences', 'types', 'events']);
const TITLE: Record<Group, string> = { types: t('Types'), sequences: t('Sequences'), functions: t('Functions'), procedures: t('Procedures'), events: t('Events') };

const rowsOf = (res: { rows: unknown[][] }): unknown[][] => res.rows;
const comment = (text: string) => `-- ${text.replace(/\s*\n\s*/g, ' ')}`;

/** O comando de uma definição lida do banco, terminado como o banco pede (`;` ou `GO`). */
function terminated(flavor: DumpFlavor, text: string): string {
  const t = text.trim();
  if (/;\s*$/.test(t) || /(^|\n)GO\s*$/i.test(t)) return t;
  return terminate(flavor, t);
}

/** Procura, a partir do escopo, as sequências, tipos, funções, procedimentos e eventos (a árvore em detalhe do driver). */
async function findObjects(driver: Driver, scope: NodeRef | undefined, scoped: boolean, signal?: AbortSignal): Promise<Array<{ ref: NodeRef; group: Group }>> {
  const found: Array<{ ref: NodeRef; group: Group }> = [];
  if (!driver.browse) return found;
  const walk = async (parent: NodeRef | undefined, depth: number): Promise<void> => {
    if (signal?.aborted) throw new DumpCancelled();
    if (depth > 5) return;
    for (const node of await driver.browse!(parent, parent ? {} : { scoped })) {
      const group = OBJECT_KIND[node.ref.kind];
      if (group) found.push({ ref: node.ref, group });
      else if (node.hasChildren && (node.ref.kind === 'database' || node.ref.kind === 'schema' || (node.ref.kind === 'folder' && WALK.has(node.ref.meta?.group ?? '')))) {
        await walk(node.ref, depth + 1);
      }
    }
  };
  await walk(scope, 0);
  return found;
}

/** O que o PostgreSQL tem de especial para o dump: sequências que pertencem a uma coluna (o CREATE TABLE as cria) e tabelas sem dados próprios. */
async function postgresSpecials(driver: Driver): Promise<{ ownedSequences: Set<string>; noData: Set<string> }> {
  const owned = rowsOf(
    await driver.execute(
      `SELECT n.nspname, s.relname FROM pg_class s JOIN pg_namespace n ON n.oid = s.relnamespace
       JOIN pg_depend d ON d.objid = s.oid AND d.deptype IN ('a', 'i') WHERE s.relkind = 'S'`,
    ),
  );
  // partições (os dados vêm pela tabela mãe) e tabelas externas (os dados são de outro servidor)
  const none = rowsOf(
    await driver.execute(
      `SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relispartition OR c.relkind = 'f'`,
    ),
  );
  return {
    ownedSequences: new Set(owned.map((r) => `${String(r[0])}.${String(r[1])}`)),
    noData: new Set(none.map((r) => `${String(r[0])}.${String(r[1])}`)),
  };
}

/** Escreve um dump do escopo. Devolve o resumo; recusa com `DumpCancelled` se o sinal for acionado (o arquivo parcial é de quem chamou). */
export async function runDump(driver: Driver, kind: string, options: DumpOptions, sink: (chunk: string) => Promise<void> | void, hooks: DumpHooks = {}): Promise<DumpSummary> {
  const flavor = dumpFlavor(kind);
  if (!flavor) throw new Error(t('This connection type has no dump (only PostgreSQL, MySQL/MariaDB, SQL Server, SQLite and DuckDB).'));
  if (!driver.erd || !driver.tableInfo) throw new Error(t('This driver cannot list the database tables.'));
  const signal = hooks.signal;
  const check = () => {
    if (signal?.aborted) throw new DumpCancelled();
  };
  const summary: DumpSummary = { tables: 0, views: 0, dataTables: 0, rows: 0, objects: 0, bytes: 0, warnings: [] };
  const out = async (text: string) => {
    summary.bytes += Buffer.byteLength(text);
    await sink(text);
  };
  const stmt = (s: string) => out(`${terminate(flavor, s)}\n`);
  const perInsert = Math.max(1, options.rowsPerInsert ?? DEFAULT_ROWS_PER_INSERT);
  const pageSize = Math.max(1, options.pageSize ?? DEFAULT_PAGE);
  const report = (p: Partial<DumpProgress> & Pick<DumpProgress, 'phase' | 'label'>) => hooks.progress?.({ tableIndex: 0, tableCount: 0, rows: summary.rows, ...p });

  report({ phase: 'read', label: t('Reading the database tables…') });
  const model = await driver.erd(options.scope, { maxTables: 1_000_000 });
  check();
  const keys = options.keys && options.keys.length > 0 ? options.keys : undefined;
  const { tables, views } = creationSequence(model, keys);
  if (tables.length + views.length === 0) throw new Error(t('No table or view for the dump.'));
  summary.tables = tables.length;
  summary.views = views.length;
  const label = (t: ErdTable) => t.path.slice(-2).join('.');
  const quoteTable = (t: ErdTable) => flavor.dialect.table(t.path.slice(-2));

  const special = kind === 'postgres' ? await postgresSpecials(driver) : undefined;
  const version = await driver.serverVersion?.().catch(() => undefined);

  // ---- cabeçalho -----------------------------------------------------------------------------------------------------
  const parts = [options.structure ? t('structure') : '', options.data ? t('data') : '', options.structure && options.programmable ? t('functions, procedures, types and sequences') : ''].filter(Boolean);
  const counts = [tn('{0} table', '{0} tables', tables.length), ...(views.length > 0 ? [tn('{0} view', '{0} views', views.length)] : [])].join(', ');
  await out(
    [
      `-- ${t('DBaser: SQL dump')}`,
      `-- ${t('Generated on {0}', new Date().toISOString())}`,
      `-- ${t('Source: {0}', `${options.origin ?? kind}${version ? ` (${kind} ${version})` : ''}`)}`,
      `-- ${t('Contents: {0} · {1}', parts.join(', '), counts)}`,
      `-- ${t('To restore, run this file in a SQL editor connected to the destination database (DBaser splits it and runs it statement by statement).')}`,
      '',
    ].join('\n') + '\n',
  );
  for (const line of flavor.prelude) await out(`${line}\n`);
  if (flavor.prelude.length > 0) await out('\n');

  // ---- esquemas ------------------------------------------------------------------------------------------------------
  if (options.structure && flavor.createSchema) {
    const seen = new Set<string>();
    for (const t of [...tables, ...views]) {
      const schema = t.path.length >= 2 ? t.path[t.path.length - 2]! : undefined;
      if (!schema || seen.has(schema)) continue;
      seen.add(schema);
      const sql = flavor.createSchema(schema);
      if (sql) await stmt(sql);
    }
    if (seen.size > 0) await out('\n');
  }

  // ---- objetos de programação: lê agora (o DROP, mais abaixo, também precisa deles) -------------------------------------
  const events: string[] = [];
  const found: Array<{ group: Group; ref: NodeRef; text: string }> = [];
  /** Sequências soltas do PostgreSQL: o CREATE volta ao valor inicial, então depois dos dados elas seguem do último valor usado. */
  const standaloneSequences: Array<[string, string]> = [];
  if (options.structure && options.programmable) {
    report({ phase: 'objects', label: t('Looking for functions, procedures and types…') });
    const schemas = new Set([...tables, ...views].map((t) => t.path.slice(-2)[0] ?? ''));
    const objects = (await findObjects(driver, options.scope, options.scoped === true, signal)).filter((o) => schemas.has(o.ref.path.slice(-2)[0] ?? '') || o.ref.path.length < 2);
    for (const o of objects) {
      check();
      if (o.group === 'sequences' && special?.ownedSequences.has(`${o.ref.path[0]}.${o.ref.path[1]}`)) continue; // o CREATE TABLE (serial/identity) a cria
      if (!driver.definition) break;
      try {
        const text = await driver.definition(o.ref);
        if (kind === 'postgres' && o.group === 'sequences') standaloneSequences.push([o.ref.path[0]!, o.ref.path[1]!]);
        found.push({ group: o.group, ref: o.ref, text: terminated(flavor, text) });
        summary.objects++;
      } catch (e) {
        summary.warnings.push(t('{0}: could not read the definition ({1})', o.ref.path.join('.'), e instanceof Error ? e.message : String(e)));
      }
    }
  }

  // ---- DROP ----------------------------------------------------------------------------------------------------------
  if (options.structure && options.drop) {
    await out(`${comment(t('Removes what exists: views, tables (back to front) and then the programmable objects'))}\n`);
    for (const v of [...views].reverse()) await stmt(flavor.drop(quoteTable(v), 'view'));
    for (const t of [...tables].reverse()) await stmt(flavor.drop(quoteTable(t), 'table'));
    for (const o of [...found].reverse()) {
      const sql = flavor.dropObject?.(o.group, o.ref.path);
      if (sql) await stmt(sql);
    }
    await out('\n');
  }

  // ---- objetos de programação: antes das tabelas (tipos e sequências que elas usam, funções que os padrões chamam) ------
  for (const group of ['types', 'sequences', 'functions', 'procedures'] as Group[]) {
    const list = found.filter((o) => o.group === group);
    if (list.length === 0) continue;
    await out(`${comment(TITLE[group])}\n`);
    for (const o of list) await out(`${o.text}\n\n`);
  }
  events.push(...found.filter((o) => o.group === 'events').map((o) => o.text));

  // ---- estrutura: tabelas e views -------------------------------------------------------------------------------------
  const readDdl = options.structure
    ? await (async () => {
        const wanted = [...tables, ...views];
        const ddl = new Map<string, TableDdl>();
        const failed = new Map<string, string>();
        const ddlOptions = { triggers: options.triggers, permissions: options.permissions };
        for (const [i, tbl] of wanted.entries()) {
          check();
          report({ phase: 'structure', label: label(tbl), tableIndex: i + 1, tableCount: wanted.length });
          try {
            if (!driver.ddl) throw new Error(t('this connection type does not read the database DDL'));
            ddl.set(tbl.key, await driver.ddl({ kind: tbl.kind, path: tbl.path }, ddlOptions));
          } catch (e) {
            failed.set(tbl.key, e instanceof Error ? e.message : String(e));
          }
        }
        for (const [k, why] of failed) summary.warnings.push(t('{0}: DDL not read ({1}); only the skeleton was written', model.tables.find((tbl) => tbl.key === k)?.path.slice(-2).join('.') ?? k, why));
        return { ddl, failed };
      })()
    : undefined;
  const compose = (phase: 'pre' | 'post') => composeDdl(model, keys, readDdl!.ddl, { kind, quote: flavor.dialect.quote, failed: readDdl!.failed, phase });
  if (readDdl) await out(`${compose('pre').trimEnd()}\n\n`);

  // ---- dados ---------------------------------------------------------------------------------------------------------
  if (options.data) {
    const withData = tables.filter((t) => !special?.noData.has(`${t.path[t.path.length - 2]}.${t.path[t.path.length - 1]}`));
    for (const [i, tbl] of withData.entries()) {
      check();
      report({ phase: 'data', label: label(tbl), tableIndex: i + 1, tableCount: withData.length });
      const info = await driver.tableInfo({ kind: 'table', path: tbl.path });
      const plan = planTable(flavor, tbl.path, info.columns, info.primaryKey);
      summary.warnings.push(...plan.warnings);
      if (plan.columns.length === 0) continue;
      const identity = kind === 'mssql' ? Number(rowsOf(await driver.execute(`SELECT OBJECTPROPERTY(OBJECT_ID(N'${plan.from.replace(/'/g, "''")}'), 'TableHasIdentity')`))[0]?.[0] ?? 0) === 1 : false;
      let wrote = 0;
      let after: JsonValue[] | undefined;
      let offset = 0;
      let started = false;
      for (;;) {
        check();
        const res = await driver.execute(pageQuery(flavor, plan, after, pageSize, offset), { maxRows: pageSize + 1 });
        const rows = res.rows as JsonValue[][];
        if (rows.length === 0) break;
        if (!started) {
          started = true;
          await out(`${comment(t('Data for {0}', label(tbl)))}\n`);
          if (identity) await stmt(`SET IDENTITY_INSERT ${plan.table} ON`);
        }
        for (const text of insertStatements(flavor, plan, rows, perInsert, MAX_INSERT_CHARS)) await stmt(text);
        wrote += rows.length;
        summary.rows += rows.length;
        report({ phase: 'data', label: label(tbl), tableIndex: i + 1, tableCount: withData.length });
        if (rows.length < pageSize) break;
        after = keyOf(plan, rows[rows.length - 1]!);
        offset += rows.length;
      }
      if (started) {
        if (identity) await stmt(`SET IDENTITY_INSERT ${plan.table} OFF`);
        await out('\n');
      }
      if (wrote > 0 || started) summary.dataTables++;
      // PostgreSQL: as sequências seguem o maior valor carregado (senão o próximo INSERT sem id repetiria um)
      if (kind === 'postgres' && started) {
        const asText = plan.table.replace(/'/g, "''");
        for (const c of plan.source) {
          if (!c.auto || typeFamily(c.type) !== 'int') continue;
          const q = flavor.dialect.quote(c.name);
          await stmt(`SELECT setval(pg_get_serial_sequence('${asText}', '${c.name.replace(/'/g, "''")}'), COALESCE(MAX(${q}), 1), MAX(${q}) IS NOT NULL) FROM ${plan.table}`);
        }
      }
    }
  }

  if (options.data) {
    for (const [schema, name] of standaloneSequences) {
      const last = rowsOf(await driver.execute(`SELECT last_value FROM pg_sequences WHERE schemaname = ${flavor.dialect.literal(schema, 'text')} AND sequencename = ${flavor.dialect.literal(name, 'text')}`))[0]?.[0];
      if (last !== null && last !== undefined) await stmt(`SELECT setval(${flavor.dialect.literal(flavor.dialect.table([schema, name]), 'text')}, ${String(last)}, true)`);
    }
  }

  // ---- o que depende dos dados ---------------------------------------------------------------------------------------
  if (readDdl) {
    const post = compose('post').trim();
    if (post) await out(`${post}\n\n`);
  }
  if (events.length > 0) {
    await out(`${comment(TITLE.events)}\n`);
    for (const e of events) await out(`${e}\n\n`);
  }
  for (const line of flavor.epilogue) await out(`${line}\n`);
  if (summary.warnings.length > 0) await out(`\n${comment(t('Dump warnings:'))}\n${summary.warnings.map((w) => comment(w)).join('\n')}\n`);
  return summary;
}

