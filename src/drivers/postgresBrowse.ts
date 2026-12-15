import { describeRelation, folder, formatBytes, groupOf, joinDescription } from '../core/browse';
import type { NodeKind, NodeRef, TreeNode } from '../core/types';
import { t, tn } from '../core/i18n';
import { quoteIdent, quoteLiteral } from '../core/values';
import { sortNames } from './serverFields';

// ---------------------------------------------------------------------------------------------------------------------
// PostgreSQL em detalhe (`Driver.browse` / `Driver.definition`): banco → Esquemas / Servidores Externos; esquema → Tabelas, Tabelas
// externas, Visualizações, Visões materializadas, Procedimentos, Funções, Sequências, Tipos; com contagens, linhas e tamanhos.
// Só catálogos (pg_class, pg_proc, pg_type...): nada que mude o banco.
// ---------------------------------------------------------------------------------------------------------------------

/** Consulta de linhas como arrays (a conexão do driver). */
export type Rows = (sql: string, values?: unknown[]) => Promise<unknown[][]>;

const num = (v: unknown): number => Number(v ?? 0);
/** O objeto veio de uma extensão (pgcrypto põe uma centena de funções em `public`)? Fica de fora: não é "do usuário". */
const notFromExtension = (alias: string, catalog: 'pg_proc' | 'pg_type' | 'pg_class') =>
  `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = '${catalog}'::regclass AND d.objid = ${alias}.oid AND d.deptype = 'e')`;
const TYPE_FILTER = `(t.typtype IN ('e', 'd', 'r', 'm') OR (t.typtype = 'c' AND EXISTS (SELECT 1 FROM pg_class k WHERE k.oid = t.typrelid AND k.relkind = 'c')))`;
const SYSTEM = new Set(['pg_catalog', 'information_schema']);

/** O banco da sessão como um nó: tamanho e o comentário que ele tem (`postgres 8MB, default administrative connection database`). */
export async function databaseNode(q: Rows): Promise<TreeNode> {
  const [name, size, comment] = (
    await q(`SELECT current_database(), pg_database_size(current_database()), shobj_description(d.oid, 'pg_database')
             FROM pg_database d WHERE d.datname = current_database()`)
  )[0] ?? [];
  const description = joinDescription(formatBytes(num(size)), typeof comment === 'string' ? comment : undefined);
  return {
    // `path` vazio: este nó é a raiz do banco (o diagrama ER sem esquema), não um esquema de nome igual ao do banco
    ref: { kind: 'database', path: [], meta: { name: String(name) } },
    label: String(name),
    ...(description ? { description } : {}),
    hasChildren: true,
  };
}

/** Os bancos do servidor (conexão com "todos os bancos"): cada um vira uma sessão própria, e mostra o tamanho. */
export async function databaseNodes(q: Rows, current: string): Promise<TreeNode[]> {
  const rows = await q(
    `SELECT datname, pg_database_size(datname) FROM pg_database
     WHERE datallowconn AND NOT datistemplate AND has_database_privilege(datname, 'CONNECT')`,
  );
  const size = new Map(rows.map((r) => [String(r[0]), num(r[1])]));
  return sortNames([...size.keys()], current).map((name) => ({
    ref: { kind: 'database', path: [name] },
    label: name,
    ...(formatBytes(size.get(name)) ? { description: formatBytes(size.get(name))! } : {}),
    hasChildren: true,
    scope: name,
  }));
}

/** O que há dentro do banco: Esquemas e Servidores Externos. */
export async function databaseContent(q: Rows): Promise<TreeNode[]> {
  const [schemas, servers] = (
    await q(`SELECT (SELECT count(*) FROM pg_namespace WHERE nspname !~ '^pg_(toast|temp)'), (SELECT count(*) FROM pg_foreign_server)`)
  )[0] ?? [0, 0];
  return [folder('schemas', [], num(schemas)), folder('servers', [], num(servers))];
}

async function schemaNodes(q: Rows): Promise<TreeNode[]> {
  const names = (await q(`SELECT nspname FROM pg_namespace WHERE nspname !~ '^pg_(toast|temp)'`)).map((r) => String(r[0]));
  const current = String((await q('SELECT current_schema()'))[0]?.[0] ?? '');
  const user = sortNames(
    names.filter((n) => !SYSTEM.has(n)),
    current || 'public',
  );
  const system = names.filter((n) => SYSTEM.has(n)).sort();
  return [...user, ...system].map((name) => ({
    ref: { kind: 'schema', path: [name] },
    label: name,
    ...(name === current ? { description: t('Default') } : SYSTEM.has(name) ? { description: t('system') } : {}),
    hasChildren: true,
  }));
}

/** As pastas de um esquema, com a contagem de cada uma (uma consulta só para as relações, uma para funções e uma para tipos). */
async function schemaGroups(q: Rows, schema: string): Promise<TreeNode[]> {
  const [tables, foreign, views, matviews, sequences] =
    (
      await q(
        `SELECT count(*) FILTER (WHERE c.relkind IN ('r', 'p')), count(*) FILTER (WHERE c.relkind = 'f'), count(*) FILTER (WHERE c.relkind = 'v'),
                count(*) FILTER (WHERE c.relkind = 'm'), count(*) FILTER (WHERE c.relkind = 'S')
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1`,
        [schema],
      )
    )[0] ?? [];
  const [procedures, functions] =
    (
      await q(
        `SELECT count(*) FILTER (WHERE p.prokind = 'p'), count(*) FILTER (WHERE p.prokind IN ('f', 'w'))
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND ${notFromExtension('p', 'pg_proc')}`,
        [schema],
      )
    )[0] ?? [];
  const types = num(
    (
      await q(
        `SELECT count(*) FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
         WHERE n.nspname = $1 AND ${TYPE_FILTER} AND ${notFromExtension('t', 'pg_type')}`,
        [schema],
      )
    )[0]?.[0],
  );
  return [
    folder('tables', [schema], num(tables)),
    folder('foreignTables', [schema], num(foreign)),
    folder('views', [schema], num(views)),
    folder('matviews', [schema], num(matviews)),
    folder('procedures', [schema], num(procedures)),
    folder('functions', [schema], num(functions)),
    folder('sequences', [schema], num(sequences)),
    folder('types', [schema], types),
  ];
}

const TYPE_KIND: Record<string, string> = { e: 'enum', d: t('domain'), c: t('composite'), r: t('range'), m: t('multirange') };

/** O conteúdo de uma pasta. */
async function groupItems(q: Rows, ref: NodeRef): Promise<TreeNode[]> {
  const schema = ref.path[0] ?? '';
  switch (groupOf(ref)) {
    case 'schemas':
      return schemaNodes(q);
    case 'servers':
      return (await q(`SELECT s.srvname, w.fdwname FROM pg_foreign_server s JOIN pg_foreign_data_wrapper w ON w.oid = s.srvfdw ORDER BY s.srvname`)).map(([name, wrapper]) => ({
        ref: { kind: 'server', path: [String(name)] },
        label: String(name),
        description: String(wrapper),
        hasChildren: false,
      }));
    case 'tables':
    case 'foreignTables':
    case 'views':
    case 'matviews': {
      const group = groupOf(ref)!;
      const kinds = group === 'tables' ? `'r', 'p'` : group === 'foreignTables' ? `'f'` : group === 'views' ? `'v'` : `'m'`;
      const rows = await q(
        `SELECT c.relname, c.relkind, c.reltuples::bigint, pg_total_relation_size(c.oid), fs.srvname
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_foreign_table ft ON ft.ftrelid = c.oid LEFT JOIN pg_foreign_server fs ON fs.oid = ft.ftserver
         WHERE n.nspname = $1 AND c.relkind IN (${kinds}) ORDER BY c.relname`,
        [schema],
      );
      return rows.map(([name, relkind, tuples, bytes, server]) => {
        const k = String(relkind);
        const kind: NodeKind = k === 'v' || k === 'm' ? 'view' : 'table';
        const description =
          k === 'v'
            ? undefined
            : describeRelation({
                note: k === 'p' ? t('partitioned') : k === 'm' ? t('materialized') : k === 'f' ? (server ? t('foreign ({0})', String(server)) : t('foreign')) : undefined,
                rows: k === 'f' ? undefined : num(tuples),
                bytes: k === 'f' ? undefined : num(bytes),
                estimate: true,
              });
        return {
          ref: { kind, path: [schema, String(name)] },
          label: String(name),
          ...(description ? { description } : {}),
          ...(k !== 'v' && k !== 'f' ? { tooltip: t('Rows: server estimate (pg_class.reltuples, updated by ANALYZE/VACUUM). Size: table + indexes + TOAST.') } : {}),
          hasChildren: true,
        } satisfies TreeNode;
      });
    }
    case 'procedures':
    case 'functions': {
      const procedures = groupOf(ref) === 'procedures';
      const rows = await q(
        `SELECT p.oid, p.proname, pg_get_function_identity_arguments(p.oid), pg_get_function_result(p.oid)
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = $1 AND p.prokind IN (${procedures ? `'p'` : `'f', 'w'`}) AND ${notFromExtension('p', 'pg_proc')}
         ORDER BY p.proname, 3`,
        [schema],
      );
      return rows.map(([oid, name, args, result]) => ({
        ref: { kind: procedures ? 'procedure' : 'function', path: [schema, String(name)], meta: { oid: String(oid) } },
        label: `${String(name)}(${String(args)})`,
        ...(!procedures && result ? { description: `→ ${String(result)}` } : {}),
        hasChildren: false,
      }));
    }
    case 'sequences':
      return (
        await q(`SELECT sequencename, data_type::text, last_value FROM pg_sequences WHERE schemaname = $1 ORDER BY sequencename`, [schema])
      ).map(([name, type, last]) => ({
        ref: { kind: 'sequence', path: [schema, String(name)] },
        label: String(name),
        description: joinDescription(String(type), last === null || last === undefined ? t('unused') : t('last {0}', String(last))),
        hasChildren: false,
      }));
    case 'types':
      return (
        await q(
          `SELECT t.oid, t.typname, t.typtype, (SELECT count(*) FROM pg_enum e WHERE e.enumtypid = t.oid)
           FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
           WHERE n.nspname = $1 AND ${TYPE_FILTER} AND ${notFromExtension('t', 'pg_type')} ORDER BY t.typname`,
          [schema],
        )
      ).map(([oid, name, kind, values]) => ({
        ref: { kind: 'type', path: [schema, String(name)], meta: { oid: String(oid), typtype: String(kind) } },
        label: String(name),
        description: String(kind) === 'e' ? tn('enum ({0} value)', 'enum ({0} values)', num(values)) : TYPE_KIND[String(kind)] ?? '',
        hasChildren: false,
      }));
    default:
      return [];
  }
}

/** `Driver.browse` do PostgreSQL (tabelas e views seguem com as colunas de `children`, tratadas pelo driver). */
export async function browse(q: Rows, parent: NodeRef | undefined, mode: { allDatabases: boolean; scoped: boolean; current: string }): Promise<TreeNode[]> {
  if (!parent) {
    if (mode.allDatabases && !mode.scoped) return databaseNodes(q, mode.current);
    return mode.scoped ? databaseContent(q) : [await databaseNode(q)];
  }
  if (parent.kind === 'database') return databaseContent(q);
  if (parent.kind === 'schema') return schemaGroups(q, parent.path[0] ?? '');
  if (parent.kind === 'folder') return groupItems(q, parent);
  return [];
}

const stripSemicolon = (t: string): string => t.trim().replace(/;+$/, '');

/** O SQL que cria o objeto, como o PostgreSQL o guarda (`pg_get_functiondef`, `pg_get_viewdef`...), montado dos catálogos. */
export async function definition(q: Rows, ref: NodeRef): Promise<string> {
  const [schema = '', name = ''] = ref.path;
  const qualified = `${quoteIdent(schema)}.${quoteIdent(name)}`;
  const oid = ref.meta?.oid;
  switch (ref.kind) {
    case 'function':
    case 'procedure': {
      const text = (await q('SELECT pg_get_functiondef($1::oid)', [oid]))[0]?.[0];
      if (typeof text !== 'string') throw new Error(t('Could not find the definition of {0}.', qualified));
      return `${stripSemicolon(text)};\n`;
    }
    case 'view': {
      const row = (await q(`SELECT c.relkind, pg_get_viewdef(c.oid, true) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2`, [schema, name]))[0];
      if (!row) throw new Error(t('Could not find the view {0}.', qualified));
      const body = stripSemicolon(String(row[1]));
      return row[0] === 'm' ? `CREATE MATERIALIZED VIEW ${qualified} AS\n${body}\nWITH DATA;\n` : `CREATE OR REPLACE VIEW ${qualified} AS\n${body};\n`;
    }
    case 'sequence': {
      const r = (await q(`SELECT data_type::text, start_value, min_value, max_value, increment_by, cycle, cache_size FROM pg_sequences WHERE schemaname = $1 AND sequencename = $2`, [schema, name]))[0];
      if (!r) throw new Error(t('Could not find the sequence {0}.', qualified));
      return `CREATE SEQUENCE ${qualified}\n  AS ${String(r[0])}\n  INCREMENT BY ${String(r[4])}\n  MINVALUE ${String(r[2])}\n  MAXVALUE ${String(r[3])}\n  START WITH ${String(r[1])}\n  CACHE ${String(r[6])}\n  ${r[5] ? '' : 'NO '}CYCLE;\n`;
    }
    case 'type': {
      const kind = ref.meta?.typtype;
      if (kind === 'e') {
        const labels = (await q('SELECT enumlabel FROM pg_enum WHERE enumtypid = $1::oid ORDER BY enumsortorder', [oid])).map((r) => quoteLiteral(String(r[0])));
        return `CREATE TYPE ${qualified} AS ENUM (${labels.join(', ')});\n`;
      }
      if (kind === 'd') {
        const r = (await q(`SELECT format_type(typbasetype, typtypmod), typnotnull, pg_get_expr(typdefaultbin, 0) FROM pg_type WHERE oid = $1::oid`, [oid]))[0];
        const checks = (await q(`SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE contypid = $1::oid AND contype = 'c' ORDER BY conname`, [oid])).map((c) => `  CONSTRAINT ${quoteIdent(String(c[0]))} ${String(c[1])}`);
        return [`CREATE DOMAIN ${qualified} AS ${String(r?.[0])}`, r?.[2] ? `  DEFAULT ${String(r[2])}` : '', r?.[1] ? '  NOT NULL' : '', ...checks].filter(Boolean).join('\n') + ';\n';
      }
      if (kind === 'c') {
        const cols = (
          await q(`SELECT a.attname, format_type(a.atttypid, a.atttypmod) FROM pg_attribute a JOIN pg_type t ON t.typrelid = a.attrelid WHERE t.oid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [oid])
        ).map((c) => `  ${quoteIdent(String(c[0]))} ${String(c[1])}`);
        return `CREATE TYPE ${qualified} AS (\n${cols.join(',\n')}\n);\n`;
      }
      const sub = (await q(`SELECT format_type(rngsubtype, NULL) FROM pg_range WHERE rngtypid = $1::oid OR rngmultitypid = $1::oid`, [oid]))[0]?.[0];
      return `CREATE TYPE ${qualified} AS RANGE (SUBTYPE = ${String(sub)});\n`;
    }
    case 'server': {
      const r = (await q(`SELECT w.fdwname, s.srvtype, s.srvversion, s.srvoptions FROM pg_foreign_server s JOIN pg_foreign_data_wrapper w ON w.oid = s.srvfdw WHERE s.srvname = $1`, [ref.path[0]]))[0];
      if (!r) throw new Error(t('Foreign server not found.'));
      const options = Array.isArray(r[3]) ? (r[3] as string[]).map((o) => { const i = o.indexOf('='); return `${o.slice(0, i)} ${quoteLiteral(o.slice(i + 1))}`; }) : [];
      return `CREATE SERVER ${quoteIdent(String(ref.path[0]))}\n  FOREIGN DATA WRAPPER ${quoteIdent(String(r[0]))}${options.length ? `\n  OPTIONS (${options.join(', ')})` : ''};\n`;
    }
    default:
      throw new Error(t('This object type has no definition.'));
  }
}
