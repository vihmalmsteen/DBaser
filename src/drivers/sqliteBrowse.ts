import type { DatabaseSync } from 'node:sqlite';
import { describeRelation, folder, groupOf } from '../core/browse';
import { t } from '../core/i18n';
import type { NodeRef, TreeNode } from '../core/types';

// ---------------------------------------------------------------------------------------------------------------------
// SQLite em detalhe (`Driver.browse` / `Driver.definition`): Tabelas, Visualizações e Triggers, com o tamanho de cada tabela (páginas
// da tabela e dos índices, pela tabela virtual `dbstat`, quando o SQLite a tem). Não conta linhas: `count(*)` lê a tabela inteira.
// Roda no processo filho do SQLite (sqliteEngine.ts).
// ---------------------------------------------------------------------------------------------------------------------

const USER_OBJECTS = `name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`;

/**
 * As tabelas do próprio SQLite: o catálogo (`sqlite_schema`, o antigo `sqlite_master`, que não aparece nele mesmo) e as internas que existem
 * neste arquivo (`sqlite_sequence` com AUTOINCREMENT, `sqlite_stat1` depois de ANALYZE...).
 */
function systemTables(db: DatabaseSync): string[] {
  const internal = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name`)
    .all()
    .map((r) => String(r.name));
  return ['sqlite_schema', ...internal.filter((n) => n.toLowerCase() !== 'sqlite_schema')];
}

/** Bytes por tabela (tabela + índices). Sem `dbstat` (SQLite compilado sem ela), sem tamanho. */
function sizes(db: DatabaseSync): Map<string, number> {
  try {
    const rows = db
      .prepare(
        `SELECT m.tbl_name AS t, SUM(s.bytes) AS bytes FROM (SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name) s
         JOIN sqlite_master m ON m.name = s.name WHERE m.type IN ('table', 'index') GROUP BY m.tbl_name`,
      )
      .all();
    return new Map(rows.map((r) => [String(r.t), Number(r.bytes)]));
  } catch {
    return new Map();
  }
}

/** `After insert em pessoa`, lido do próprio CREATE TRIGGER. */
function describeTrigger(sql: string, table: string): string {
  const m = /\b(BEFORE|AFTER|INSTEAD\s+OF)\s+(INSERT|DELETE|UPDATE(?:\s+OF\s+[^]*?)?)\s+ON\b/i.exec(sql);
  if (!m) return t('on {0}', table);
  const when = m[1]!.replace(/\s+/g, ' ').toLowerCase();
  const event = m[2]!.replace(/\s+OF\s+[^]*$/i, '').toLowerCase();
  return t('{0} {1} on {2}', when.replace(/^./, (c) => c.toUpperCase()), event, table);
}

export function browse(db: DatabaseSync, parent: NodeRef | undefined, columns: (ref: NodeRef) => TreeNode[]): TreeNode[] {
  if (parent && (parent.kind === 'table' || parent.kind === 'view')) return columns(parent);
  if (!parent) {
    const count = (type: string) => Number(db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type = ? AND ${USER_OBJECTS}`).get(type)?.n ?? 0);
    return [
      folder('tables', [], count('table')),
      folder('views', [], count('view')),
      folder('triggers', [], count('trigger')),
      folder('systemTables', [], systemTables(db).length),
    ];
  }
  switch (groupOf(parent)) {
    case 'tables': {
      const size = sizes(db);
      return db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND ${USER_OBJECTS} ORDER BY name COLLATE NOCASE`)
        .all()
        .map((r) => {
          const name = String(r.name);
          const description = describeRelation({ bytes: size.get(name) });
          return { ref: { kind: 'table', path: [name] }, label: name, ...(description ? { description } : {}), hasChildren: true } satisfies TreeNode;
        });
    }
    case 'views':
      return db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'view' AND ${USER_OBJECTS} ORDER BY name COLLATE NOCASE`)
        .all()
        .map((r) => ({ ref: { kind: 'view', path: [String(r.name)] }, label: String(r.name), hasChildren: true }) satisfies TreeNode);
    case 'systemTables':
      return systemTables(db).map(
        (name) => ({ ref: { kind: 'table', path: [name] }, label: name, description: t('system'), hasChildren: true }) satisfies TreeNode,
      );
    case 'triggers':
      return db
        .prepare(`SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' AND ${USER_OBJECTS} ORDER BY name COLLATE NOCASE`)
        .all()
        .map(
          (r) =>
            ({
              ref: { kind: 'trigger', path: [String(r.name)] },
              label: String(r.name),
              description: describeTrigger(String(r.sql ?? ''), String(r.tbl_name)),
              hasChildren: false,
            }) satisfies TreeNode,
        );
    default:
      return [];
  }
}

/** O CREATE guardado em `sqlite_master`. */
export function definition(db: DatabaseSync, ref: NodeRef): string {
  const type = ref.kind === 'view' ? 'view' : ref.kind === 'trigger' ? 'trigger' : ref.kind === 'table' ? 'table' : '';
  if (!type) throw new Error(t('This object type has no definition.'));
  const row = db.prepare('SELECT sql FROM sqlite_master WHERE type = ? AND name = ? COLLATE NOCASE').get(type, ref.path[0] ?? '');
  if (typeof row?.sql !== 'string') throw new Error(t('Could not find the definition of {0}.', String(ref.path[0])));
  return `${row.sql.trim().replace(/;+$/, '')};\n`;
}
