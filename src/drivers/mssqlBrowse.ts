import { describeRelation, folder, formatBytes, groupOf, joinDescription } from '../core/browse';
import { mssqlDialect } from '../core/dialects';
import { t } from '../core/i18n';
import type { NodeRef, TreeNode } from '../core/types';
import { sortNames } from './serverFields';

// ---------------------------------------------------------------------------------------------------------------------
// SQL Server em detalhe (`Driver.browse` / `Driver.definition`): banco → esquemas → Tabelas, Visualizações, Procedimentos Armazenados,
// Funções, Sequências, Tipos e Triggers, com contagens, linhas e tamanho. Só as views de catálogo `sys.*` DO BANCO escolhido
// (`[banco].sys.objects`): as funções que leem o catálogo da sessão (`TYPE_NAME`, `OBJECT_NAME`) olhariam outro banco, por isso os JOINs.
// ---------------------------------------------------------------------------------------------------------------------

export type Rows = (sql: string, params?: Record<string, string>) => Promise<unknown[][]>;

const br = mssqlDialect.quote;
const num = (v: unknown): number => Number(v ?? 0);
/** Tipo como se declara (`varchar(20)`, `decimal(10,2)`); quem chama diz como (o driver já tem essa regra). */
export type Declared = (name: string, maxLength: number, precision: number, scale: number) => string;

/** Bancos do sistema (database_id 1 a 4): vêm depois dos do usuário, marcados "sistema". */
export const SYSTEM_DATABASES = ['master', 'tempdb', 'model', 'msdb'];
/** Esquemas do sistema em todo banco (as views de catálogo `sys.*` e as do padrão `INFORMATION_SCHEMA`). */
export const SYSTEM_SCHEMAS = ['sys', 'INFORMATION_SCHEMA'];

const isSystemDb = (database: string): boolean => SYSTEM_DATABASES.includes(database.toLowerCase());
const isSystemSchema = (schema: string): boolean => SYSTEM_SCHEMAS.some((s) => s.toLowerCase() === schema.toLowerCase());
/**
 * Objetos do sistema contam aqui? Num esquema do sistema (`sys`, `INFORMATION_SCHEMA`) eles são tudo; num banco do sistema (msdb.dbo.sysjobs...)
 * as tabelas vêm "ms_shipped". Nos bancos e esquemas do usuário continuam de fora (o SQL Server põe alguns ali: sysdiagrams...).
 */
export const showsSystemObjects = (database: string, schema: string): boolean => isSystemDb(database) || isSystemSchema(schema);

/** Os bancos com o tamanho (arquivos de dados e de log): os do usuário e, depois, os do sistema. */
async function databaseNodes(q: Rows, defaultDb: string): Promise<TreeNode[]> {
  const rows = await q(
    `SELECT d.name, (SELECT SUM(CAST(f.size AS bigint)) * 8192 FROM sys.master_files f WHERE f.database_id = d.database_id), CASE WHEN d.database_id <= 4 THEN 1 ELSE 0 END
     FROM sys.databases d WHERE d.state = 0 AND HAS_DBACCESS(d.name) = 1`,
  );
  const size = new Map(rows.map((r) => [String(r[0]), num(r[1])]));
  const system = new Set(rows.filter((r) => num(r[2]) === 1).map((r) => String(r[0])));
  const user = sortNames([...size.keys()].filter((n) => !system.has(n)), defaultDb || undefined);
  const sys = [...system].sort((a, b) => a.localeCompare(b));
  return [...user, ...sys].map((name) => {
    const description = joinDescription(
      formatBytes(size.get(name)),
      name.toLowerCase() === defaultDb.toLowerCase() ? t('Default') : system.has(name) ? t('system') : undefined,
    );
    return { ref: { kind: 'database', path: [name] }, label: name, ...(description ? { description } : {}), hasChildren: true } satisfies TreeNode;
  });
}

async function schemaNodes(q: Rows, database: string): Promise<TreeNode[]> {
  const rows = await q(`SELECT name FROM ${br(database)}.sys.schemas WHERE schema_id < 16384 AND name <> 'guest'`);
  const names = rows.map((r) => String(r[0]));
  const user = sortNames(names.filter((n) => !isSystemSchema(n)), 'dbo');
  const sys = names.filter(isSystemSchema).sort((a, b) => a.localeCompare(b));
  return [...user, ...sys].map((name) => ({
    ref: { kind: 'schema', path: [database, name] },
    label: name,
    ...(name === 'dbo' ? { description: t('Default') } : isSystemSchema(name) ? { description: t('system') } : {}),
    hasChildren: true,
  }));
}

/** De onde vêm os objetos e o filtro do que é do usuário: `sys.all_objects` inclui os do sistema, `sys.objects` não. */
function catalog(database: string, schema: string): { objects: string; views: string; shipped: (alias: string) => string } {
  const db = br(database);
  return showsSystemObjects(database, schema)
    ? { objects: `${db}.sys.all_objects`, views: `${db}.sys.all_views`, shipped: () => '1 = 1' }
    : { objects: `${db}.sys.objects`, views: `${db}.sys.views`, shipped: (alias) => `${alias}.is_ms_shipped = 0` };
}

async function schemaGroups(q: Rows, database: string, schema: string): Promise<TreeNode[]> {
  const db = br(database);
  const c = catalog(database, schema);
  const [tables, views, procedures, functions, sequences, triggers] =
    (
      await q(
        `SELECT SUM(CASE WHEN o.type = 'U' THEN 1 ELSE 0 END), SUM(CASE WHEN o.type = 'V' THEN 1 ELSE 0 END),
                SUM(CASE WHEN o.type IN ('P', 'PC', 'X') THEN 1 ELSE 0 END), SUM(CASE WHEN o.type IN ('FN', 'IF', 'TF', 'FS', 'FT') THEN 1 ELSE 0 END),
                SUM(CASE WHEN o.type = 'SO' THEN 1 ELSE 0 END), SUM(CASE WHEN o.type IN ('TR', 'TA') THEN 1 ELSE 0 END)
         FROM ${c.objects} o JOIN ${db}.sys.schemas s ON s.schema_id = o.schema_id WHERE s.name = @s AND ${c.shipped('o')}`,
        { s: schema },
      )
    )[0] ?? [];
  const types = num((await q(`SELECT COUNT(*) FROM ${db}.sys.types t JOIN ${db}.sys.schemas s ON s.schema_id = t.schema_id WHERE s.name = @s AND t.is_user_defined = 1`, { s: schema }))[0]?.[0]);
  const path = [database, schema];
  return [
    folder('tables', path, num(tables)),
    folder('views', path, num(views)),
    folder('procedures', path, num(procedures)),
    folder('functions', path, num(functions)),
    folder('sequences', path, num(sequences)),
    folder('types', path, types),
    folder('triggers', path, num(triggers)),
  ];
}

/** `(@a int, @b varchar(20))`: os parâmetros de um procedimento ou função, lidos do banco certo. */
const PARAMS = (db: string) => `STUFF((SELECT ', ' + pa.name + ' ' + ty.name + CASE WHEN ty.name IN ('char','varchar','binary','varbinary') THEN '(' + CASE WHEN pa.max_length = -1 THEN 'max' ELSE CAST(pa.max_length AS varchar(10)) END + ')'
    WHEN ty.name IN ('nchar','nvarchar') THEN '(' + CASE WHEN pa.max_length = -1 THEN 'max' ELSE CAST(pa.max_length / 2 AS varchar(10)) END + ')'
    WHEN ty.name IN ('decimal','numeric') THEN '(' + CAST(pa.precision AS varchar(10)) + ',' + CAST(pa.scale AS varchar(10)) + ')' ELSE '' END
    + CASE WHEN pa.is_output = 1 THEN ' OUTPUT' ELSE '' END
  FROM ${db}.sys.all_parameters pa JOIN ${db}.sys.types ty ON ty.user_type_id = pa.user_type_id
  WHERE pa.object_id = o.object_id AND pa.parameter_id > 0 ORDER BY pa.parameter_id FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 2, '')`;

async function groupItems(q: Rows, ref: NodeRef, declared: Declared): Promise<TreeNode[]> {
  const [database = '', schema = ''] = ref.path;
  const db = br(database);
  const group = groupOf(ref);
  const p = { s: schema };
  const c = catalog(database, schema);
  switch (group) {
    case 'tables':
      return (
        await q(
          `SELECT t.name,
                  (SELECT SUM(pt.rows) FROM ${db}.sys.partitions pt WHERE pt.object_id = t.object_id AND pt.index_id IN (0, 1)),
                  (SELECT SUM(CAST(a.total_pages AS bigint)) FROM ${db}.sys.partitions pt JOIN ${db}.sys.allocation_units a
                     ON (a.type IN (1, 3) AND a.container_id = pt.hobt_id) OR (a.type = 2 AND a.container_id = pt.partition_id)
                   WHERE pt.object_id = t.object_id) * 8192
           FROM ${db}.sys.tables t JOIN ${db}.sys.schemas s ON s.schema_id = t.schema_id
           WHERE s.name = @s AND ${c.shipped('t')} ORDER BY t.name`,
          p,
        )
      ).map(([name, rows, bytes]) => {
        const description = describeRelation({ rows: num(rows), bytes: num(bytes) });
        return {
          ref: { kind: 'table', path: [database, schema, String(name)] },
          label: String(name),
          ...(description ? { description } : {}),
          tooltip: t('Rows: sys.partitions. Size: allocated pages (data, indexes and LOB).'),
          hasChildren: true,
        } satisfies TreeNode;
      });
    case 'views':
      return (await q(`SELECT v.name FROM ${c.views} v JOIN ${db}.sys.schemas s ON s.schema_id = v.schema_id WHERE s.name = @s AND ${c.shipped('v')} ORDER BY v.name`, p)).map(([name]) => ({
        ref: { kind: 'view', path: [database, schema, String(name)] },
        label: String(name),
        hasChildren: true,
      }));
    case 'procedures':
      return (
        await q(
          `SELECT o.name, ${PARAMS(db)} FROM ${c.objects} o JOIN ${db}.sys.schemas s ON s.schema_id = o.schema_id
           WHERE s.name = @s AND o.type IN ('P', 'PC', 'X') AND ${c.shipped('o')} ORDER BY o.name`,
          p,
        )
      ).map(([name, params]) => ({
        ref: { kind: 'procedure', path: [database, schema, String(name)] },
        label: `${String(name)}(${params ? String(params) : ''})`,
        hasChildren: false,
      }));
    case 'functions':
      return (
        await q(
          `SELECT o.name, o.type, ${PARAMS(db)},
                  (SELECT ty.name + CASE WHEN ty.name IN ('char','varchar','binary','varbinary') THEN '(' + CASE WHEN pa.max_length = -1 THEN 'max' ELSE CAST(pa.max_length AS varchar(10)) END + ')'
                     WHEN ty.name IN ('nchar','nvarchar') THEN '(' + CASE WHEN pa.max_length = -1 THEN 'max' ELSE CAST(pa.max_length / 2 AS varchar(10)) END + ')'
                     WHEN ty.name IN ('decimal','numeric') THEN '(' + CAST(pa.precision AS varchar(10)) + ',' + CAST(pa.scale AS varchar(10)) + ')' ELSE '' END
                   FROM ${db}.sys.all_parameters pa JOIN ${db}.sys.types ty ON ty.user_type_id = pa.user_type_id WHERE pa.object_id = o.object_id AND pa.parameter_id = 0)
           FROM ${c.objects} o JOIN ${db}.sys.schemas s ON s.schema_id = o.schema_id
           WHERE s.name = @s AND o.type IN ('FN', 'IF', 'TF', 'FS', 'FT') AND ${c.shipped('o')} ORDER BY o.name`,
          p,
        )
      ).map(([name, type, params, returns]) => ({
        ref: { kind: 'function', path: [database, schema, String(name)] },
        label: `${String(name)}(${params ? String(params) : ''})`,
        description: returns ? `→ ${String(returns)}` : t('→ table'),
        ...(String(type).trim() === 'IF' || String(type).trim() === 'TF' ? { tooltip: t('Function that returns a table.') } : {}),
        hasChildren: false,
      }));
    case 'sequences':
      return (
        await q(
          `SELECT q.name, ty.name, CAST(q.current_value AS nvarchar(40)) FROM ${db}.sys.sequences q JOIN ${db}.sys.schemas s ON s.schema_id = q.schema_id
           JOIN ${db}.sys.types ty ON ty.user_type_id = q.user_type_id WHERE s.name = @s ORDER BY q.name`,
          p,
        )
      ).map(([name, type, current]) => ({
        ref: { kind: 'sequence', path: [database, schema, String(name)] },
        label: String(name),
        description: joinDescription(String(type), t('current {0}', String(current))),
        hasChildren: false,
      }));
    case 'types':
      return (
        await q(
          `SELECT t.name, t.is_table_type, bt.name, t.max_length, t.precision, t.scale
           FROM ${db}.sys.types t JOIN ${db}.sys.schemas s ON s.schema_id = t.schema_id
           LEFT JOIN ${db}.sys.types bt ON bt.user_type_id = t.system_type_id AND bt.is_user_defined = 0 AND bt.user_type_id = bt.system_type_id
           WHERE s.name = @s AND t.is_user_defined = 1 ORDER BY t.name`,
          p,
        )
      ).map(([name, table, base, len, precision, scale]) => ({
        ref: { kind: 'type', path: [database, schema, String(name)], meta: { table: table ? '1' : '0' } },
        label: String(name),
        description: table ? t('table type') : base ? declared(String(base), num(len), num(precision), num(scale)) : undefined,
        hasChildren: false,
      }));
    case 'triggers':
      return (
        await q(
          `SELECT tr.name, parent.name, tr.is_disabled, tr.is_instead_of_trigger,
                  STUFF((SELECT ', ' + LOWER(e.type_desc) FROM ${db}.sys.trigger_events e WHERE e.object_id = tr.object_id FOR XML PATH('')), 1, 2, '')
           FROM ${db}.sys.triggers tr JOIN ${db}.sys.objects parent ON parent.object_id = tr.parent_id JOIN ${db}.sys.schemas s ON s.schema_id = parent.schema_id
           WHERE tr.parent_class = 1 AND s.name = @s AND ${c.shipped('tr')} ORDER BY tr.name`,
          p,
        )
      ).map(([name, table, disabled, instead, events]) => ({
        ref: { kind: 'trigger', path: [database, schema, String(name)] },
        label: String(name),
        description: joinDescription(instead ? t('Instead of {0} on {1}', String(events ?? ''), String(table)) : t('After {0} on {1}', String(events ?? ''), String(table)), disabled ? t('disabled') : undefined),
        hasChildren: false,
      }));
    default:
      return [];
  }
}

/** `Driver.browse` do SQL Server (tabelas e views seguem com as colunas de `children`, tratadas pelo driver). */
export async function browse(q: Rows, parent: NodeRef | undefined, options: { defaultDb: string; declared: Declared }): Promise<TreeNode[]> {
  if (!parent) return databaseNodes(q, options.defaultDb);
  if (parent.kind === 'database') return schemaNodes(q, parent.path[0] ?? '');
  if (parent.kind === 'schema') return schemaGroups(q, parent.path[0] ?? '', parent.path[1] ?? '');
  if (parent.kind === 'folder') return groupItems(q, parent, options.declared);
  return [];
}

/** O texto guardado do objeto (`sys.all_sql_modules`: também o das rotinas e views do sistema); sequências e tipos são montados do catálogo. */
export async function definition(q: Rows, ref: NodeRef, declared: Declared): Promise<string> {
  const [database = '', schema = '', name = ''] = ref.path;
  const db = br(database);
  const full = `${br(schema)}.${br(name)}`;
  const p = { s: schema, n: name };
  switch (ref.kind) {
    case 'view':
    case 'procedure':
    case 'function':
    case 'trigger': {
      const text = (
        await q(
          `SELECT m.definition FROM ${db}.sys.all_sql_modules m JOIN ${db}.sys.all_objects o ON o.object_id = m.object_id JOIN ${db}.sys.schemas s ON s.schema_id = o.schema_id
           WHERE s.name = @s AND o.name = @n`,
          p,
        )
      )[0]?.[0];
      if (typeof text !== 'string') throw new Error(t('Could not find the text of {0} (encrypted object or no permission?).', full));
      return `${text.trim().replace(/\r\n/g, '\n')}\nGO\n`;
    }
    case 'sequence': {
      const r = (
        await q(
          `SELECT ty.name, CAST(q.start_value AS nvarchar(40)), CAST(q.increment AS nvarchar(40)), CAST(q.minimum_value AS nvarchar(40)), CAST(q.maximum_value AS nvarchar(40)),
                  q.is_cycling, q.is_cached, q.cache_size
           FROM ${db}.sys.sequences q JOIN ${db}.sys.schemas s ON s.schema_id = q.schema_id JOIN ${db}.sys.types ty ON ty.user_type_id = q.user_type_id WHERE s.name = @s AND q.name = @n`,
          p,
        )
      )[0];
      if (!r) throw new Error(t('Could not find the sequence {0}.', full));
      return `CREATE SEQUENCE ${full}\n  AS ${String(r[0])}\n  START WITH ${String(r[1])}\n  INCREMENT BY ${String(r[2])}\n  MINVALUE ${String(r[3])}\n  MAXVALUE ${String(r[4])}\n  ${r[5] ? 'CYCLE' : 'NO CYCLE'}\n  ${r[6] ? (r[7] ? `CACHE ${String(r[7])}` : 'CACHE') : 'NO CACHE'};\n`;
    }
    case 'type': {
      if (ref.meta?.table === '1') {
        const cols = await q(
          `SELECT c.name, ty.name, c.max_length, c.precision, c.scale, c.is_nullable
           FROM ${db}.sys.table_types tt JOIN ${db}.sys.schemas s ON s.schema_id = tt.schema_id
           JOIN ${db}.sys.columns c ON c.object_id = tt.type_table_object_id JOIN ${db}.sys.types ty ON ty.user_type_id = c.user_type_id
           WHERE s.name = @s AND tt.name = @n ORDER BY c.column_id`,
          p,
        );
        return `CREATE TYPE ${full} AS TABLE (\n${cols.map((c) => `  ${br(String(c[0]))} ${declared(String(c[1]), num(c[2]), num(c[3]), num(c[4]))} ${c[5] ? 'NULL' : 'NOT NULL'}`).join(',\n')}\n);\n`;
      }
      const r = (
        await q(
          `SELECT bt.name, t.max_length, t.precision, t.scale, t.is_nullable
           FROM ${db}.sys.types t JOIN ${db}.sys.schemas s ON s.schema_id = t.schema_id
           JOIN ${db}.sys.types bt ON bt.user_type_id = t.system_type_id AND bt.user_type_id = bt.system_type_id WHERE s.name = @s AND t.name = @n`,
          p,
        )
      )[0];
      if (!r) throw new Error(t('Could not find the type {0}.', full));
      return `CREATE TYPE ${full} FROM ${declared(String(r[0]), num(r[1]), num(r[2]), num(r[3]))} ${r[4] ? 'NULL' : 'NOT NULL'};\n`;
    }
    default:
      throw new Error(t('This object type has no definition.'));
  }
}
