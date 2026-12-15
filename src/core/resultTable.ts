import { t } from './i18n';
import type { ResultEdit, ResultEditColumn, ResultRelations } from './resultEdit';
import { editableColumn, readOnlyReason, typeFamily, type ChangeSet, type RowChange } from './table';
import type { Column, JsonValue, SqlDialect, TableColumn, TableInfo } from './types';

// ---------------------------------------------------------------------------------------------------------------------
// Resultado de consulta editável (parte pura): como achar a tabela de um SELECT no banco, como montar o `ResultEdit` que a grade
// recebe e como traduzir as alterações da grade (nomes de colunas do RESULTADO) para a tabela. A extensão só junta com o driver
// (`extension/resultEdit.ts`).
// ---------------------------------------------------------------------------------------------------------------------

/** Tipos de conexão em que o resultado pode ser editável (os que têm `tableInfo` e dialeto). `files` é o DuckDB sobre CSV/Parquet/Excel. */
export const EDITABLE_KINDS: ReadonlySet<string> = new Set(['postgres', 'mysql', 'mssql', 'sqlite', 'duckdb', 'files']);

const quoteDouble = (name: string): string => `"${name.replace(/"/g, '""')}"`;
const quoteBracket = (name: string): string => `[${name.replace(/]/g, ']]')}]`;

/** Como achar o caminho (no formato do driver) de uma tabela escrita no SELECT: consultas ao catálogo, da mais exata para a mais tolerante (vale a primeira que devolver linhas). */
export interface ResolutionPlan {
  queries: string[];
  toPath(rows: JsonValue[][]): string[] | undefined;
}

const text = (v: JsonValue | undefined): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/**
 * Plano para resolver `table` (partes como foram escritas; `quoted` diz quais vieram entre aspas) no catálogo do banco. Nome sem
 * esquema usa o padrão da sessão (search_path no PostgreSQL, banco atual no MySQL, esquema padrão do usuário no SQL Server, `main` no
 * SQLite e no DuckDB). `undefined` = não dá para editar tabela deste jeito (outro banco anexado, mais de 3 partes...).
 */
export function resolutionPlan(kind: string, table: string[], quoted: boolean[], dialect: SqlDialect): ResolutionPlan | undefined {
  const lit = (s: string): string => dialect.literal(s, 'text');
  const name = table[table.length - 1];
  if (!name || table.length > 3) return undefined;
  switch (kind) {
    case 'sqlite': {
      // só o banco principal (um anexado não passa por `tableInfo`); o nome vem com as maiúsculas de como a tabela foi criada
      if (table.length > 2 || (table.length === 2 && table[0]!.toLowerCase() !== 'main')) return undefined;
      return {
        queries: [`SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND lower(name) = lower(${lit(name)}) LIMIT 5`],
        toPath: (rows) => (rows.length === 1 && text(rows[0]![0]) ? [text(rows[0]![0])!] : undefined),
      };
    }
    case 'postgres': {
      // to_regclass segue o search_path e dobra o nome sem aspas como o servidor faz
      const ident = table.map((p, i) => quoteDouble(quoted[i] ? p : p.toLowerCase())).join('.');
      return {
        queries: [
          `SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = to_regclass(${lit(ident)}) AND c.relkind IN ('r', 'p', 'v', 'm', 'f')`,
        ],
        toPath: (rows) => (rows.length === 1 && text(rows[0]![0]) && text(rows[0]![1]) ? [text(rows[0]![0])!, text(rows[0]![1])!] : undefined),
      };
    }
    case 'mysql': {
      if (table.length > 2) return undefined;
      const schema = table.length === 2 ? lit(table[0]!) : 'DATABASE()';
      const from = 'SELECT table_schema, table_name FROM information_schema.tables WHERE';
      return {
        queries: [
          `${from} table_schema = ${schema} AND table_name = ${lit(name)} LIMIT 5`,
          `${from} LOWER(table_schema) = LOWER(${schema}) AND LOWER(table_name) = LOWER(${lit(name)}) LIMIT 5`,
        ],
        toPath: (rows) => (rows.length === 1 && text(rows[0]![0]) && text(rows[0]![1]) ? [text(rows[0]![0])!, text(rows[0]![1])!] : undefined),
      };
    }
    case 'mssql': {
      // OBJECT_ID resolve como o servidor (esquema padrão do usuário, depois dbo) e ignora maiúsculas conforme o collation do banco
      const ident = table.map(quoteBracket).join('.');
      const three = table.length === 3;
      const db = three ? quoteBracket(table[0]!) + '.' : '';
      return {
        queries: [
          `SELECT ${three ? `DB_NAME(DB_ID(${lit(table[0]!)}))` : 'DB_NAME()'}, s.name, o.name FROM ${db}sys.objects o JOIN ${db}sys.schemas s ON s.schema_id = o.schema_id WHERE o.object_id = OBJECT_ID(${lit(ident)}) AND o.type IN ('U', 'V')`,
        ],
        toPath: (rows) =>
          rows.length === 1 && text(rows[0]![0]) && text(rows[0]![1]) && text(rows[0]![2]) ? [text(rows[0]![0])!, text(rows[0]![1])!, text(rows[0]![2])!] : undefined,
      };
    }
    case 'duckdb':
    case 'files': {
      // `files`: cada arquivo é uma view em `main`, e o caminho do driver é só o nome dela
      const schemaCond =
        table.length === 1
          ? 'table_schema = current_schema()'
          : `lower(table_schema) = lower(${lit(table[table.length - 2]!)})${table.length === 3 ? ` AND lower(current_database()) = lower(${lit(table[0]!)})` : ''}`;
      return {
        queries: [
          `SELECT table_schema, table_name FROM information_schema.tables WHERE table_catalog = current_database() AND ${schemaCond} AND lower(table_name) = lower(${lit(name)}) LIMIT 5`,
        ],
        toPath: (rows) => {
          if (rows.length !== 1 || !text(rows[0]![0]) || !text(rows[0]![1])) return undefined;
          return kind === 'files' ? [text(rows[0]![1])!] : [text(rows[0]![0])!, text(rows[0]![1])!];
        },
      };
    }
    default:
      return undefined;
  }
}

/** A coluna da tabela com este nome: o exato; senão o único que difere só em maiúsculas (PostgreSQL dobra o nome sem aspas). */
export function findColumn(columns: TableColumn[], written: string): TableColumn | undefined {
  const exact = columns.find((c) => c.name === written);
  if (exact) return exact;
  const lower = written.toLowerCase();
  const loose = columns.filter((c) => c.name.toLowerCase() === lower);
  return loose.length === 1 ? loose[0] : undefined;
}

export interface EditDescription {
  edit?: ResultEdit;
  /** O resultado é de uma tabela só mas não dá para editar: por quê (para a barra da grade). */
  editNote?: string;
  /** As chaves estrangeiras das linhas (espiar o registro referenciado), editáveis ou não. */
  relations?: ResultRelations;
}

const tableLabel = (path: string[]): string => path.slice(-2).join('.');

/**
 * As chaves estrangeiras (de ida e de volta) que dá para seguir a partir das linhas do resultado: as que têm todas as colunas no resultado.
 * `resolved[i]` é a coluna da tabela que a coluna i do resultado mostra (ou nada, se é calculada/renomeada/repetida).
 */
export function describeRelations(info: TableInfo, resolved: (TableColumn | undefined)[], names: string[]): ResultRelations | undefined {
  const shownAs = (column: string): string | undefined => {
    const i = resolved.findIndex((c) => c?.name === column);
    return i < 0 ? undefined : names[i];
  };
  const all = (columns: string[]): string[] | undefined => {
    const out = columns.map(shownAs);
    return out.length > 0 && out.every((n) => n !== undefined) ? (out as string[]) : undefined;
  };
  const fks = info.foreignKeys.flatMap((f) => {
    const columns = all(f.columns);
    return columns ? [{ columns, label: `${tableLabel(f.refPath)}(${f.refColumns.join(', ')})`, refTable: tableLabel(f.refPath), refColumns: f.refColumns, refPath: f.refPath }] : [];
  });
  const incoming = info.incoming.flatMap((f) => {
    const refColumns = all(f.refColumns);
    return refColumns ? [{ refColumns, label: `${tableLabel(f.path)}(${f.columns.join(', ')})`, path: f.path, columns: f.columns }] : [];
  });
  if (fks.length === 0 && incoming.length === 0) return undefined;
  return { table: { path: info.path, label: tableLabel(info.path) }, fks, incoming };
}

/**
 * Monta o que a grade recebe junto do resultado. `mapping[i]` é a coluna da tabela (como foi escrita no SELECT) a que a coluna i do
 * resultado corresponde, ou `undefined` (ver `mapSelectColumns`). Editável só se a tabela tem chave primária e TODAS as colunas dela
 * aparecem sem renomear; senão devolve a nota que explica (ou nada, quando o resultado nem tem como ser lido como linhas da tabela).
 */
export function describeResultEdit(info: TableInfo, mapping: (string | undefined)[], result: Column[]): EditDescription {
  const names = result.map((c) => c.name);
  // a webview acha a coluna pelo nome: nomes repetidos no resultado deixam a edição ambígua
  if (new Set(names).size !== names.length) return {};

  // cada coluna da tabela vale para uma coluna do resultado só (`select id, id`: a segunda fica só leitura)
  const used = new Set<TableColumn>();
  const resolved: (TableColumn | undefined)[] = mapping.map((written) => {
    const col = written === undefined ? undefined : findColumn(info.columns, written);
    if (!col || used.has(col)) return undefined;
    used.add(col);
    return col;
  });

  const relations = describeRelations(info, resolved, names);
  const rel = relations ? { relations } : {};
  const reason = readOnlyReason(info);
  if (reason) return { editNote: reason, ...rel };
  const pkNames = info.primaryKey.map((pk) => {
    const i = resolved.findIndex((c) => c?.name === pk);
    return i < 0 ? undefined : names[i]!;
  });
  if (pkNames.some((n) => n === undefined)) {
    return { editNote: t('To edit these rows, include the primary key column(s) ({0}) in the SELECT.', info.primaryKey.join(', ')), ...rel };
  }

  const columns: ResultEditColumn[] = result.map((c, i) => {
    const col = resolved[i];
    if (!col) return { name: c.name, type: c.type, family: typeFamily(c.type), nullable: true, pk: false, auto: false, editable: false };
    return {
      name: c.name,
      column: col.name,
      type: col.type,
      family: typeFamily(col.type),
      nullable: col.nullable,
      pk: info.primaryKey.includes(col.name),
      auto: col.auto,
      editable: editableColumn(col),
      ...(col.values ? { values: col.values } : {}),
    };
  });
  // uma linha nova precisa trazer as colunas obrigatórias (NOT NULL sem valor padrão): se o SELECT deixou alguma de fora, o INSERT sempre falharia
  const canInsert = info.columns.every((c) => c.nullable || c.auto || c.generated || columns.some((x) => x.column === c.name && x.editable));
  return {
    edit: {
      table: { path: info.path, label: info.path.slice(-2).join('.') },
      primaryKey: pkNames as string[],
      columns,
      canInsert,
      canDelete: true,
    },
    ...rel,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Alterações vindas da grade
// ---------------------------------------------------------------------------------------------------------------------

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** O valor de uma célula que trafega na webview: JSON (nada de funções, undefined...). */
function isJsonValue(v: unknown, depth = 0): v is JsonValue {
  if (depth > 20) return false;
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (Array.isArray(v)) return v.every((x) => isJsonValue(x, depth + 1));
  return isObject(v) && Object.values(v).every((x) => isJsonValue(x, depth + 1));
}

const isRecord = (v: unknown): v is Record<string, JsonValue> => isObject(v) && Object.values(v).every((x) => isJsonValue(x));

/** Confere o formato do que a webview mandou (`{updates, inserts, deletes}`): a webview não é confiável o bastante para ir direto ao SQL. */
export function parseChangeSet(value: unknown): ChangeSet {
  if (!isObject(value) || !Array.isArray(value.updates) || !Array.isArray(value.inserts) || !Array.isArray(value.deletes)) throw new Error(t('Invalid changes.'));
  const updates: RowChange[] = value.updates.map((u: unknown) => {
    if (!isObject(u) || !isRecord(u.key) || !isRecord(u.set)) throw new Error(t('Invalid changes.'));
    return { key: u.key, set: u.set };
  });
  const inserts = value.inserts.map((row: unknown) => {
    if (!isRecord(row)) throw new Error(t('Invalid changes.'));
    return row;
  });
  const deletes = value.deletes.map((d: unknown) => {
    if (!isObject(d) || !isRecord(d.key)) throw new Error(t('Invalid changes.'));
    return { key: d.key };
  });
  return { updates, inserts, deletes };
}

/**
 * Passa as alterações dos nomes de coluna do RESULTADO para os da TABELA. Recusa coluna que não existe no resultado, que é calculada
 * ou renomeada, ou que não aceita edição (a chave que identifica a linha só precisa estar mapeada).
 */
export function remapChanges(edit: ResultEdit, changes: ChangeSet): ChangeSet {
  const byName = new Map(edit.columns.map((c) => [c.name, c]));
  const target = (name: string, mustEdit: boolean): string => {
    const c = byName.get(name);
    if (!c || c.column === undefined) throw new Error(t('Unknown column: {0}', name));
    if (mustEdit && !c.editable) throw new Error(t('Column "{0}" cannot be edited.', name));
    return c.column;
  };
  const rename = (row: Record<string, JsonValue>, mustEdit: boolean): Record<string, JsonValue> => {
    const out: Record<string, JsonValue> = {};
    for (const [name, v] of Object.entries(row)) out[target(name, mustEdit)] = v;
    return out;
  };
  if (changes.inserts.length > 0 && !edit.canInsert) throw new Error(t('This result does not accept new rows.'));
  if (changes.deletes.length > 0 && !edit.canDelete) throw new Error(t('This result does not allow deleting rows.'));
  return {
    updates: changes.updates.map((u) => ({ key: rename(u.key, false), set: rename(u.set, true) })),
    inserts: changes.inserts.map((row) => rename(row, true)),
    deletes: changes.deletes.map((d) => ({ key: rename(d.key, false) })),
  };
}
