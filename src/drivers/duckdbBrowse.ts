import { describeRelation, folder, groupOf } from '../core/browse';
import { t } from '../core/i18n';
import type { NodeRef, TreeNode } from '../core/types';
import { quoteIdent } from '../core/values';

// ---------------------------------------------------------------------------------------------------------------------
// DuckDB em detalhe (`Driver.browse` / `Driver.definition`): esquema → Tabelas (com linhas), Visualizações e Sequências. Só catálogos
// (`duckdb_tables()`, `duckdb_views()`, `duckdb_sequences()`), do banco atual. O modo "arquivos" não passa por aqui (não tem esquemas).
// ---------------------------------------------------------------------------------------------------------------------

export type Rows = (sql: string, params?: unknown[]) => Promise<unknown[][]>;

const num = (v: unknown): number => Number(v ?? 0);
const HERE = `database_name = current_database() AND schema_name = ?`;

/**
 * Esquemas do sistema que se consultam de qualquer banco (`information_schema.tables`, `pg_catalog.pg_class`): moram no catálogo `system`
 * e vêm depois dos do usuário, marcados "sistema" (como no PostgreSQL). As views `duckdb_*` (system.main) ficam de fora: o nome do
 * esquema colidiria com o `main` do usuário, e as funções `duckdb_tables()`... já são o jeito de usá-las.
 */
export const SYSTEM_SCHEMAS = ['information_schema', 'pg_catalog'];
const isSystem = (schema: string): boolean => SYSTEM_SCHEMAS.includes(schema);
/** Onde procurar os objetos de um esquema: o banco atual, ou o catálogo `system` (lá tudo é "internal"). */
const where = (schema: string): { here: string; user: string } =>
  isSystem(schema) ? { here: `database_name = 'system' AND schema_name = ?`, user: 'TRUE' } : { here: HERE, user: 'NOT internal' };

async function schemaGroups(q: Rows, schema: string): Promise<TreeNode[]> {
  const w = where(schema);
  const [tables, views, sequences] =
    (
      await q(
        `SELECT (SELECT count(*) FROM duckdb_tables() WHERE ${w.here} AND ${w.user}), (SELECT count(*) FROM duckdb_views() WHERE ${w.here} AND ${w.user}),
                (SELECT count(*) FROM duckdb_sequences() WHERE ${w.here})`,
        [schema, schema, schema],
      )
    )[0] ?? [];
  return [folder('tables', [schema], num(tables)), folder('views', [schema], num(views)), folder('sequences', [schema], num(sequences))];
}

async function groupItems(q: Rows, ref: NodeRef): Promise<TreeNode[]> {
  const schema = ref.path[0] ?? '';
  const w = where(schema);
  switch (groupOf(ref)) {
    case 'tables':
      return (await q(`SELECT table_name, estimated_size FROM duckdb_tables() WHERE ${w.here} AND ${w.user} ORDER BY table_name`, [schema])).map(([name, rows]) => {
        const description = describeRelation({ rows: num(rows), estimate: true });
        return {
          ref: { kind: 'table', path: [schema, String(name)] },
          label: String(name),
          ...(description ? { description } : {}),
          tooltip: t('Rows: DuckDB estimate (duckdb_tables().estimated_size).'),
          hasChildren: true,
        } satisfies TreeNode;
      });
    case 'views':
      return (await q(`SELECT view_name FROM duckdb_views() WHERE ${w.here} AND ${w.user} ORDER BY view_name`, [schema])).map(([name]) => ({
        ref: { kind: 'view', path: [schema, String(name)] },
        label: String(name),
        hasChildren: true,
      }));
    case 'sequences':
      return (await q(`SELECT sequence_name, last_value FROM duckdb_sequences() WHERE ${HERE} ORDER BY sequence_name`, [schema])).map(([name, last]) => ({
        ref: { kind: 'sequence', path: [schema, String(name)] },
        label: String(name),
        description: last === null || last === undefined ? t('unused') : t('last {0}', String(last)),
        hasChildren: false,
      }));
    default:
      return [];
  }
}

/** `Driver.browse` do DuckDB em modo banco (tabelas e views seguem com as colunas de `children`, tratadas pelo driver). */
export async function browse(q: Rows, parent: NodeRef | undefined, schemas: () => Promise<TreeNode[]>): Promise<TreeNode[]> {
  if (!parent) {
    const current = String((await q('SELECT current_schema()'))[0]?.[0] ?? '');
    const user = (await schemas()).map((n) => (n.label === current ? { ...n, description: t('Default') } : n));
    const system = SYSTEM_SCHEMAS.map((name): TreeNode => ({ ref: { kind: 'schema', path: [name] }, label: name, description: t('system'), hasChildren: true }));
    return [...user, ...system];
  }
  if (parent.kind === 'schema') return schemaGroups(q, parent.path[0] ?? '');
  if (parent.kind === 'folder') return groupItems(q, parent);
  return [];
}

/** O texto guardado da view ou da sequência (o `duckdb_sequences()` devolve o CREATE sem o esquema: qualifica). */
export async function definition(q: Rows, ref: NodeRef): Promise<string> {
  const [schema = '', name = ''] = ref.path;
  if (ref.kind === 'view') {
    const w = where(schema);
    const text = (await q(`SELECT sql FROM duckdb_views() WHERE ${w.here} AND view_name = ? AND ${w.user}`, [schema, name]))[0]?.[0];
    if (typeof text !== 'string') throw new Error(t('Could not find the view {0}.', `${schema}.${name}`));
    return `${text.trim().replace(/;+$/, '')};\n`;
  }
  if (ref.kind === 'sequence') {
    const text = (await q(`SELECT sql FROM duckdb_sequences() WHERE ${HERE} AND sequence_name = ?`, [schema, name]))[0]?.[0];
    if (typeof text !== 'string') throw new Error(t('Could not find the sequence {0}.', `${schema}.${name}`));
    return `${text.trim().replace(/^CREATE SEQUENCE (?:IF NOT EXISTS )?([^\s.(]+)/, (_all, n: string) => `CREATE SEQUENCE ${quoteIdent(schema)}.${n}`).replace(/;+$/, '')};\n`;
  }
  throw new Error(t('This object type has no definition.'));
}
