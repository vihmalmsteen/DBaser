import { describeRelation, folder, formatBytes, groupOf, joinDescription } from '../core/browse';
import { mysqlDialect } from '../core/dialects';
import { t } from '../core/i18n';
import type { NodeKind, NodeRef, TreeNode } from '../core/types';
import { sortNames } from './serverFields';

// ---------------------------------------------------------------------------------------------------------------------
// MySQL em detalhe (`Driver.browse` / `Driver.definition`): banco → Tabelas, Visualizações, Procedimentos Armazenados, Funções,
// Triggers e Eventos, com contagens, linhas (estimadas pelo InnoDB) e tamanho. Só information_schema e SHOW CREATE.
// ---------------------------------------------------------------------------------------------------------------------

export type Rows = (sql: string, values?: unknown[]) => Promise<unknown[][]>;

const num = (v: unknown): number => Number(v ?? 0);
const quote = mysqlDialect.quote;

/**
 * Os bancos com o tamanho (dados + índices) e "Padrão" no que a conexão abre por padrão. Os do sistema (information_schema, mysql,
 * performance_schema, sys) vêm depois dos do usuário, marcados "sistema" (como os esquemas de sistema do PostgreSQL).
 */
async function schemaNodes(q: Rows, system: string[], defaultDb: string): Promise<TreeNode[]> {
  const rows = await q(
    `SELECT s.schema_name, COALESCE(SUM(t.data_length + t.index_length), 0)
     FROM information_schema.schemata s LEFT JOIN information_schema.tables t ON t.table_schema = s.schema_name
     GROUP BY s.schema_name`,
  );
  const size = new Map(rows.map((r) => [String(r[0]), num(r[1])]));
  const isSystem = (name: string) => system.includes(name.toLowerCase());
  const names = [...size.keys()];
  const user = sortNames(names.filter((n) => !isSystem(n)), defaultDb || undefined);
  const sys = names.filter(isSystem).sort();
  return [...user, ...sys].map((name) => {
    const description = joinDescription(
      size.get(name) ? formatBytes(size.get(name)) : undefined,
      name.toLowerCase() === defaultDb.toLowerCase() ? t('Default') : isSystem(name) ? t('system') : undefined,
    );
    return {
      ref: { kind: 'schema', path: [name] },
      label: name,
      ...(description ? { description } : {}),
      hasChildren: true,
    } satisfies TreeNode;
  });
}

/** Views do banco: as do usuário e as do sistema (as do information_schema são "SYSTEM VIEW" e não aparecem em information_schema.views). */
const VIEW_TYPES = `table_type IN ('VIEW', 'SYSTEM VIEW')`;

async function schemaGroups(q: Rows, schema: string): Promise<TreeNode[]> {
  const [tables, views, procedures, functions, triggers, events] =
    (
      await q(
        `SELECT (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = ? AND table_type = 'BASE TABLE'),
                (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = ? AND ${VIEW_TYPES}),
                (SELECT COUNT(*) FROM information_schema.routines WHERE routine_schema = ? AND routine_type = 'PROCEDURE'),
                (SELECT COUNT(*) FROM information_schema.routines WHERE routine_schema = ? AND routine_type = 'FUNCTION'),
                (SELECT COUNT(*) FROM information_schema.triggers WHERE trigger_schema = ?),
                (SELECT COUNT(*) FROM information_schema.events WHERE event_schema = ?)`,
        [schema, schema, schema, schema, schema, schema],
      )
    )[0] ?? [];
  return [
    folder('tables', [schema], num(tables)),
    folder('views', [schema], num(views)),
    folder('procedures', [schema], num(procedures)),
    folder('functions', [schema], num(functions)),
    folder('triggers', [schema], num(triggers)),
    folder('events', [schema], num(events)),
  ];
}

async function groupItems(q: Rows, ref: NodeRef): Promise<TreeNode[]> {
  const schema = ref.path[0] ?? '';
  const group = groupOf(ref);
  switch (group) {
    case 'tables':
      // as estatísticas do information_schema ficam em cache por 24 h por padrão; sem isto a contagem de uma tabela recém-carregada sai velha
      await q('SET SESSION information_schema_stats_expiry = 0').catch(() => undefined);
      return (
        await q(
          `SELECT table_name, table_rows, data_length + index_length FROM information_schema.tables
           WHERE table_schema = ? AND table_type = 'BASE TABLE' ORDER BY table_name`,
          [schema],
        )
      ).map(([name, rows, bytes]) => {
        const description = describeRelation({ rows: num(rows), bytes: num(bytes), estimate: true });
        return {
          ref: { kind: 'table', path: [schema, String(name)] },
          label: String(name),
          ...(description ? { description } : {}),
          tooltip: t('Rows: InnoDB estimate (information_schema.tables). Size: data + indexes.'),
          hasChildren: true,
        } satisfies TreeNode;
      });
    case 'views':
      return (await q(`SELECT table_name FROM information_schema.tables WHERE table_schema = ? AND ${VIEW_TYPES} ORDER BY table_name`, [schema])).map(([name]) => ({
        ref: { kind: 'view', path: [schema, String(name)] },
        label: String(name),
        hasChildren: true,
      }));
    case 'procedures':
    case 'functions': {
      const type = group === 'procedures' ? 'PROCEDURE' : 'FUNCTION';
      const routines = await q('SELECT routine_name, dtd_identifier FROM information_schema.routines WHERE routine_schema = ? AND routine_type = ? ORDER BY routine_name', [schema, type]);
      const params = new Map(
        (
          await q(
            `SELECT specific_name, GROUP_CONCAT(TRIM(CONCAT_WS(' ', CASE WHEN parameter_mode = 'IN' THEN NULL ELSE parameter_mode END, parameter_name, dtd_identifier)) ORDER BY ordinal_position SEPARATOR ', ')
             FROM information_schema.parameters WHERE specific_schema = ? AND routine_type = ? AND ordinal_position > 0 GROUP BY specific_name`,
            [schema, type],
          )
        ).map((r) => [String(r[0]), String(r[1] ?? '')]),
      );
      return routines.map(([name, returns]) => ({
        ref: { kind: (group === 'procedures' ? 'procedure' : 'function') satisfies NodeKind, path: [schema, String(name)] },
        label: `${String(name)}(${params.get(String(name)) ?? ''})`,
        ...(group === 'functions' && returns ? { description: `→ ${String(returns)}` } : {}),
        hasChildren: false,
      }));
    }
    case 'triggers':
      return (
        await q('SELECT trigger_name, action_timing, event_manipulation, event_object_table FROM information_schema.triggers WHERE trigger_schema = ? ORDER BY trigger_name', [schema])
      ).map(([name, timing, event, table]) => ({
        ref: { kind: 'trigger', path: [schema, String(name)] },
        label: String(name),
        description: t('{0} {1} on {2}', String(timing), String(event), String(table)).toLowerCase().replace(/^./, (c) => c.toUpperCase()),
        hasChildren: false,
      }));
    case 'events':
      return (await q('SELECT event_name, status, event_type, interval_value, interval_field FROM information_schema.events WHERE event_schema = ? ORDER BY event_name', [schema])).map(
        ([name, status, type, value, field]) => ({
          ref: { kind: 'event', path: [schema, String(name)] },
          label: String(name),
          description: joinDescription(String(type) === 'RECURRING' ? t('every {0} {1}', String(value), String(field).toLowerCase()) : t('once'), String(status).toLowerCase()),
          hasChildren: false,
        }),
      );
    default:
      return [];
  }
}

/** `Driver.browse` do MySQL (tabelas e views seguem com as colunas de `children`, tratadas pelo driver). */
export async function browse(q: Rows, parent: NodeRef | undefined, options: { systemSchemas: string[]; defaultDb: string }): Promise<TreeNode[]> {
  if (!parent) return schemaNodes(q, options.systemSchemas, options.defaultDb);
  if (parent.kind === 'schema') return schemaGroups(q, parent.path[0] ?? '');
  if (parent.kind === 'folder') return groupItems(q, parent);
  return [];
}

/** O texto que o MySQL guarda do objeto (`SHOW CREATE ...`). */
export async function definition(q: Rows, ref: NodeRef): Promise<string> {
  const [schema = '', name = ''] = ref.path;
  const target = `${quote(schema)}.${quote(name)}`;
  const [what, column]: [string, number] =
    ref.kind === 'procedure' ? ['PROCEDURE', 2] : ref.kind === 'function' ? ['FUNCTION', 2] : ref.kind === 'trigger' ? ['TRIGGER', 2] : ref.kind === 'event' ? ['EVENT', 3] : ref.kind === 'view' ? ['VIEW', 1] : ['', 0];
  if (!what) throw new Error(t('This object type has no definition.'));
  const text = (await q(`SHOW CREATE ${what} ${target}`))[0]?.[column];
  if (typeof text !== 'string' || text === '') throw new Error(t('Could not read the definition of {0} (missing permission?).', target));
  const create = `${text.trim().replace(/;+$/, '')};\n`;
  // o MySQL só qualifica os nomes com o banco quando a sessão não tem banco padrão (rotina, trigger e evento nunca): sem o `USE` o texto
  // depende da sessão e pode não rodar em outra (o mysqldump faz o mesmo)
  return `USE ${quote(schema)};\n${create}`;
}
