import { t } from './i18n';
import type { Driver, ForeignKey, IncomingKey, JsonValue, SqlDialect, TableColumn, TableInfo } from './types';

// ---------------------------------------------------------------------------------------------------------------------
// Aba de dados de uma tabela: monta o SELECT (filtro, ordem, página) e os comandos de edição (UPDATE/INSERT/DELETE
// pela chave primária). Tudo puro: roda em Node sem banco, e o que depende do dialeto vem do `SqlDialect`.
// ---------------------------------------------------------------------------------------------------------------------

export type TypeFamily = 'int' | 'decimal' | 'float' | 'bool' | 'binary' | 'array' | 'text';

/** Classifica o tipo declarado de uma coluna (PostgreSQL, MySQL, SQL Server, SQLite e DuckDB). */
export function typeFamily(type: string): TypeFamily {
  const t = type.trim().toLowerCase();
  if (/\[\d*\]$/.test(t) || /^_/.test(t) || /^(array|list|struct|map|union)\b/.test(t)) return 'array';
  if (/^(bool|boolean)$/.test(t)) return 'bool';
  if (/^(u?(tiny|small|medium|big|huge)?int(eger)?\d*|serial\d*|bigserial|smallserial|oid|long)\b/.test(t)) return 'int';
  if (/^(decimal|numeric|number|money|smallmoney)\b/.test(t)) return 'decimal';
  if (/^(float\d*|double|real)\b/.test(t)) return 'float';
  // O "timestamp" do SQL Server é um rowversion binário, mas nos outros bancos é data/hora: o driver o marca como "generated".
  if (/^(bytea|blob|tinyblob|mediumblob|longblob|binary|varbinary|image|rowversion)\b/.test(t)) return 'binary';
  return 'text';
}

export interface SortKey {
  column: string;
  desc: boolean;
}

export interface PageRequest {
  /** Condição digitada pelo usuário (o que viria depois do WHERE); vazio = sem filtro. */
  filter?: string;
  sort?: SortKey[];
  /** Página, a partir de 0. */
  page: number;
  pageSize: number;
}

/** Tira espaços e o ";" final, que quebraria a condição entre parênteses. */
export function cleanFilter(filter: string | undefined): string {
  return (filter ?? '').trim().replace(/;+\s*$/, '').trim();
}

/** Ordem em que a tabela é lida: a escolhida pelo usuário ou, na falta dela, pela chave primária (paginação estável). */
export function orderFor(info: Pick<TableInfo, 'columns' | 'primaryKey'>, sort: SortKey[] | undefined, dialect: SqlDialect): string {
  const known = new Set(info.columns.map((c) => c.name));
  const chosen = (sort ?? []).filter((s) => known.has(s.column));
  const keys = chosen.length > 0 ? chosen : info.primaryKey.map((column) => ({ column, desc: false }));
  return keys.map((s) => `${dialect.quote(s.column)}${s.desc ? ' DESC' : ' ASC'}`).join(', ');
}

/** SELECT de uma página. Pede uma linha a mais que o tamanho da página: se ela vier, existe próxima página. */
export function buildSelect(info: Pick<TableInfo, 'path' | 'columns' | 'primaryKey'>, req: PageRequest, dialect: SqlDialect): string {
  return dialect.select({
    from: dialect.table(info.path),
    where: cleanFilter(req.filter),
    orderBy: orderFor(info, req.sort, dialect),
    limit: req.pageSize + 1,
    offset: req.page * req.pageSize,
  });
}

/** Filtro "colunas = valores" (navegação por chave estrangeira). Os tipos vêm das colunas de `columnsInfo`. */
export function equalsFilter(
  columnNames: string[],
  values: JsonValue[],
  columnsInfo: Pick<TableColumn, 'name' | 'type'>[],
  dialect: SqlDialect,
): string {
  return columnNames
    .map((name, i) => {
      const type = columnsInfo.find((c) => c.name === name)?.type ?? '';
      const v = values[i] ?? null;
      return v === null ? `${dialect.quote(name)} IS NULL` : `${dialect.quote(name)} = ${dialect.literal(v, type)}`;
    })
    .join(' AND ');
}

export interface RowChange {
  /** Valores originais da chave primária da linha. */
  key: Record<string, JsonValue>;
  set: Record<string, JsonValue>;
}

export interface ChangeSet {
  updates: RowChange[];
  inserts: Record<string, JsonValue>[];
  deletes: { key: Record<string, JsonValue> }[];
}

export interface Statement {
  sql: string;
  kind: 'update' | 'insert' | 'delete';
  /** Quantas linhas o comando deve afetar (null = não conferir). */
  expect: number | null;
}

/** Por que a tabela não pode ser editada (ou `undefined` se pode). */
export function readOnlyReason(info: Pick<TableInfo, 'primaryKey' | 'readOnlyReason'>): string | undefined {
  if (info.readOnlyReason) return info.readOnlyReason;
  if (info.primaryKey.length === 0) return t('The table has no primary key, so the rows cannot be identified safely.');
  return undefined;
}

/** Colunas que o usuário pode editar na grade. */
export function editableColumn(c: TableColumn): boolean {
  if (c.generated) return false;
  const f = typeFamily(c.type);
  return f !== 'binary' && f !== 'array';
}

const where = (info: TableInfo, key: Record<string, JsonValue>, dialect: SqlDialect): string => {
  if (info.primaryKey.length === 0) throw new Error(t('Table without a primary key.'));
  return info.primaryKey
    .map((name) => {
      if (!(name in key)) throw new Error(t('Missing the value of primary key "{0}".', name));
      const v = key[name]!;
      const col = info.columns.find((c) => c.name === name);
      return v === null ? `${dialect.quote(name)} IS NULL` : `${dialect.quote(name)} = ${dialect.literal(v, col?.type ?? '')}`;
    })
    .join(' AND ');
};

/** Comandos que aplicam as alterações pendentes: apagar, atualizar e inserir (nessa ordem, para não esbarrar em chaves únicas). */
export function buildStatements(info: TableInfo, changes: ChangeSet, dialect: SqlDialect): Statement[] {
  const reason = readOnlyReason(info);
  if (reason) throw new Error(reason);
  const byName = new Map(info.columns.map((c) => [c.name, c]));
  const table = dialect.table(info.path);
  const out: Statement[] = [];

  const known = (name: string): TableColumn => {
    const c = byName.get(name);
    if (!c) throw new Error(t('Unknown column: {0}', name));
    if (!editableColumn(c)) throw new Error(t('Column "{0}" cannot be edited.', name));
    return c;
  };

  for (const d of changes.deletes) {
    out.push({ kind: 'delete', expect: 1, sql: `DELETE FROM ${table} WHERE ${where(info, d.key, dialect)}` });
  }
  for (const u of changes.updates) {
    const sets = Object.entries(u.set).map(([name, v]) => `${dialect.quote(name)} = ${dialect.literal(v, known(name).type)}`);
    if (sets.length === 0) continue;
    out.push({ kind: 'update', expect: 1, sql: `UPDATE ${table} SET ${sets.join(', ')} WHERE ${where(info, u.key, dialect)}` });
  }
  for (const row of changes.inserts) {
    const entries = Object.entries(row);
    if (entries.length === 0) {
      out.push({ kind: 'insert', expect: 1, sql: dialect.insertDefaults(table) });
      continue;
    }
    const names = entries.map(([name]) => dialect.quote(known(name).name));
    const values = entries.map(([name, v]) => dialect.literal(v, byName.get(name)!.type));
    out.push({ kind: 'insert', expect: 1, sql: `INSERT INTO ${table} (${names.join(', ')}) VALUES (${values.join(', ')})` });
  }
  return out;
}

/** "esquema.tabela" para mostrar ao usuário. */
export function pathLabel(path: string[]): string {
  return path.join('.');
}

export type { ForeignKey, IncomingKey };

/**
 * Aplica as alterações numa transação só: ou entra tudo ou nada. Cada UPDATE/DELETE/INSERT precisa afetar exatamente
 * uma linha (se não, é sinal de que a linha mudou ou sumiu por outro lado: desfaz e avisa).
 */
export async function applyChanges(driver: Driver, info: TableInfo, changes: ChangeSet): Promise<{ statements: number }> {
  const dialect = driver.dialect;
  if (!dialect) throw new Error(t('This connection type does not support editing data.'));
  const statements = buildStatements(info, changes, dialect);
  if (statements.length === 0) return { statements: 0 };
  await driver.execute(dialect.begin);
  try {
    for (const [i, s] of statements.entries()) {
      let affected: number | undefined;
      try {
        affected = (await driver.execute(s.sql)).affected;
      } catch (e) {
        throw new Error(`${statements.length > 1 ? t('Change {0} of {1}: ', i + 1, statements.length) : ''}${e instanceof Error ? e.message : String(e)}`);
      }
      if (s.expect !== null && affected !== undefined && affected !== s.expect) {
        const what = s.kind === 'insert' ? t('insert the row') : s.kind === 'update' ? t('update the row') : t('delete the row');
        throw new Error(
          affected === 0
            ? t('Could not {0}: it no longer exists (did another session change or delete it?). Nothing was saved.', what)
            : t('Could not {0}: the command would affect {1} rows. Nothing was saved.', what, affected),
        );
      }
    }
    await driver.execute(dialect.commit);
  } catch (e) {
    await driver.execute(dialect.rollback).catch(() => undefined);
    throw e;
  }
  return { statements: statements.length };
}
