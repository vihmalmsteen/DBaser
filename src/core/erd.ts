import type { TableInfo } from './types';

// ---------------------------------------------------------------------------------------------------------------------
// Diagrama ER: o modelo (tabelas, colunas, relações) que os drivers montam e a webview desenha. Sem `vscode`.
// ---------------------------------------------------------------------------------------------------------------------

export interface ErdColumn {
  name: string;
  type: string;
  nullable: boolean;
  primaryKey: boolean;
  /** Faz parte de alguma chave estrangeira (calculado pelo `buildErdModel`). */
  foreignKey: boolean;
}

export interface ErdTable {
  /** Caminho no formato do driver (ex.: [esquema, tabela]). */
  path: string[];
  /** Chave única da tabela no modelo. */
  key: string;
  name: string;
  /** Esquema (ou banco) a que pertence, quando o caminho tem um. */
  schema?: string;
  kind: 'table' | 'view';
  columns: ErdColumn[];
  /** Fora do escopo do diagrama: só aparece porque uma relação aponta para ela (mostra só as colunas referenciadas). */
  external?: boolean;
}

export interface ErdRelation {
  name: string;
  /** Tabela que referencia (o lado "muitos") e as colunas dela. */
  from: string;
  fromColumns: string[];
  /** Tabela referenciada (o lado "um") e as colunas dela. */
  to: string;
  toColumns: string[];
}

export interface ErdModel {
  title: string;
  tables: ErdTable[];
  relations: ErdRelation[];
  /** O escopo tinha mais tabelas que o limite: só `shown` entraram. */
  truncated?: { total: number; shown: number };
}

/** Separador visível e que não aparece em nomes de tabela: a chave também vai parar em atributos do SVG. */
export const tableKey = (path: string[]): string => path.join('␟');

export interface RawColumn {
  name: string;
  type: string;
  nullable: boolean;
  primaryKey: boolean;
}

export interface RawTable {
  path: string[];
  kind: 'table' | 'view';
  columns: RawColumn[];
}

export interface RawFk {
  name: string;
  /** Tabela que referencia. */
  from: string[];
  columns: string[];
  /** Tabela referenciada. */
  to: string[];
  refColumns: string[];
}

export interface BuildOptions {
  /** Máximo de tabelas (as mais ligadas por relações vêm primeiro). */
  maxTables?: number;
}

const lower = (s: string) => s.toLowerCase();

/**
 * Monta o modelo a partir de tabelas e chaves estrangeiras "cruas". Relações cuja tabela de origem está fora da lista são
 * descartadas; as que apontam para fora do escopo criam uma tabela `external` só com as colunas referenciadas.
 */
export function buildErdModel(title: string, rawTables: RawTable[], rawFks: RawFk[], options: BuildOptions = {}): ErdModel {
  const byKey = new Map<string, RawTable>();
  for (const t of rawTables) byKey.set(tableKey(t.path), t);

  // Relações válidas (origem conhecida), sem repetição.
  const fks: RawFk[] = [];
  const seen = new Set<string>();
  for (const fk of rawFks) {
    const from = tableKey(fk.from);
    if (!byKey.has(from) || fk.columns.length === 0) continue;
    const id = `${from}|${tableKey(fk.to)}|${fk.name}|${fk.columns.join(',')}`;
    if (seen.has(id)) continue;
    seen.add(id);
    fks.push(fk);
  }

  // Limite de tabelas: as mais ligadas primeiro (em empate, ordem alfabética).
  let kept = [...byKey.values()].sort((a, b) => tableKey(a.path).localeCompare(tableKey(b.path), undefined, { sensitivity: 'base' }));
  let truncated: ErdModel['truncated'];
  const max = options.maxTables;
  if (max !== undefined && kept.length > max) {
    const degree = new Map<string, number>();
    for (const fk of fks) {
      degree.set(tableKey(fk.from), (degree.get(tableKey(fk.from)) ?? 0) + 1);
      degree.set(tableKey(fk.to), (degree.get(tableKey(fk.to)) ?? 0) + 1);
    }
    const total = kept.length;
    kept = [...kept].sort((a, b) => (degree.get(tableKey(b.path)) ?? 0) - (degree.get(tableKey(a.path)) ?? 0)).slice(0, Math.max(1, max));
    kept.sort((a, b) => tableKey(a.path).localeCompare(tableKey(b.path), undefined, { sensitivity: 'base' }));
    truncated = { total, shown: kept.length };
  }
  const inScope = new Set(kept.map((t) => tableKey(t.path)));

  // Colunas que participam de chaves estrangeiras.
  const fkCols = new Map<string, Set<string>>();
  const mark = (key: string, cols: string[]) => {
    const set = fkCols.get(key) ?? new Set<string>();
    cols.forEach((c) => set.add(lower(c)));
    fkCols.set(key, set);
  };

  const tables: ErdTable[] = kept.map((t) => ({
    path: t.path,
    key: tableKey(t.path),
    name: t.path[t.path.length - 1] ?? '',
    ...(t.path.length > 1 ? { schema: t.path.slice(0, -1).join('.') } : {}),
    kind: t.kind,
    columns: t.columns.map((c) => ({ ...c, foreignKey: false })),
  }));
  const index = new Map(tables.map((t) => [t.key, t]));

  const relations: ErdRelation[] = [];
  for (const fk of fks) {
    const from = tableKey(fk.from);
    if (!inScope.has(from)) continue;
    const to = tableKey(fk.to);
    if (!inScope.has(to)) {
      // Alvo fora do escopo (outro esquema ou cortado pelo limite): mostra como "externa" só com o que é referenciado.
      let ext = index.get(to);
      if (!ext) {
        ext = {
          path: fk.to,
          key: to,
          name: fk.to[fk.to.length - 1] ?? '',
          ...(fk.to.length > 1 ? { schema: fk.to.slice(0, -1).join('.') } : {}),
          kind: 'table',
          columns: [],
          external: true,
        };
        tables.push(ext);
        index.set(to, ext);
      }
      const known = byKey.get(to);
      for (const rc of fk.refColumns) {
        if (ext.columns.some((c) => lower(c.name) === lower(rc))) continue;
        const real = known?.columns.find((c) => lower(c.name) === lower(rc));
        ext.columns.push({ name: rc, type: real?.type ?? '', nullable: real?.nullable ?? false, primaryKey: real?.primaryKey ?? false, foreignKey: false });
      }
    }
    mark(from, fk.columns);
    relations.push({ name: fk.name, from, fromColumns: fk.columns, to, toColumns: fk.refColumns });
  }
  for (const t of tables) {
    const set = fkCols.get(t.key);
    if (set) for (const c of t.columns) c.foreignKey = set.has(lower(c.name));
  }
  return { title, tables, relations, ...(truncated ? { truncated } : {}) };
}

/** Para os drivers que já têm `tableInfo` (SQLite, DuckDB): monta o modelo a partir de uma lista de `TableInfo`. */
export function modelFromInfos(title: string, infos: Array<{ info: TableInfo; kind: 'table' | 'view' }>, options: BuildOptions = {}): ErdModel {
  return buildErdModel(
    title,
    infos.map(({ info, kind }) => ({
      path: info.path,
      kind,
      columns: info.columns.map((c) => ({ name: c.name, type: c.type, nullable: c.nullable, primaryKey: c.primaryKey })),
    })),
    infos.flatMap(({ info }) => info.foreignKeys.map((fk) => ({ name: fk.name, from: info.path, columns: fk.columns, to: fk.refPath, refColumns: fk.refColumns }))),
    options,
  );
}
