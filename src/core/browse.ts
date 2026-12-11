import { num, t } from './i18n';
import type { NodeRef, TreeNode } from './types';

// ---------------------------------------------------------------------------------------------------------------------
// A árvore de conexões em detalhe: pastas por tipo de objeto (Tabelas, Visualizações, Procedimentos, Funções, Sequências, Tipos...)
// com a contagem, e tamanho/linhas nas tabelas. Aqui só o que é comum aos drivers (nomes das pastas, formatação); cada driver
// sabe consultar o seu catálogo (`Driver.browse`). `children()` continua sendo a lista plana que o autocomplete e o diagrama usam.
// ---------------------------------------------------------------------------------------------------------------------

export type BrowseGroup =
  | 'schemas'
  | 'tables'
  | 'foreignTables'
  | 'views'
  | 'matviews'
  | 'procedures'
  | 'functions'
  | 'sequences'
  | 'types'
  | 'triggers'
  | 'events'
  | 'servers'
  | 'systemTables';

export const GROUPS: Record<BrowseGroup, { label: string; icon: string }> = {
  schemas: { label: t('Schemas'), icon: 'library' }, // o item de um esquema usa `symbol-namespace`: a pasta tem outro ícone
  tables: { label: t('Tables'), icon: 'table' },
  foreignTables: { label: t('Foreign tables'), icon: 'link-external' },
  views: { label: t('Database views'), icon: 'eye' },
  matviews: { label: t('Materialized views'), icon: 'layers' },
  procedures: { label: t('Stored procedures'), icon: 'symbol-method' },
  functions: { label: t('Functions'), icon: 'symbol-function' },
  sequences: { label: t('Sequences'), icon: 'list-ordered' },
  types: { label: t('Types'), icon: 'symbol-class' },
  triggers: { label: t('Triggers'), icon: 'zap' },
  events: { label: t('Events'), icon: 'calendar' },
  servers: { label: t('Foreign servers'), icon: 'server' },
  // SQLite (sem nível de esquema): sqlite_schema e as tabelas internas que o banco criou (sqlite_sequence, sqlite_stat1...)
  systemTables: { label: t('System tables'), icon: 'gear' },
};

/**
 * A pasta de um grupo. `path` é o caminho do esquema/banco que a contém (o driver o recebe de volta ao expandir). Pasta sem nada
 * dentro aparece mesmo assim, sem contagem e sem seta (a pessoa vê que o banco não tem aquele tipo de objeto).
 */
export function folder(group: BrowseGroup, path: string[], count: number): TreeNode {
  return {
    ref: { kind: 'folder', path, meta: { group } },
    label: GROUPS[group].label,
    ...(count > 0 ? { description: String(count) } : {}),
    hasChildren: count > 0,
  };
}

/** De que grupo é este nó, se for uma pasta de grupo. */
export function groupOf(ref: NodeRef): BrowseGroup | undefined {
  const g = ref.kind === 'folder' ? ref.meta?.group : undefined;
  return g !== undefined && g in GROUPS ? (g as BrowseGroup) : undefined;
}

const comma = (n: number, digits: number): string => num(Number(n.toFixed(digits)), { maximumFractionDigits: digits, useGrouping: false });

/** Tamanho em disco como `8KB`, `80KB`, `248MB`, `2,8GB` (uma casa decimal abaixo de 10). `undefined` se não se sabe. */
export function formatBytes(bytes: number | null | undefined): string | undefined {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return undefined;
  if (bytes < 1024) return `${Math.round(bytes)}B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let i = 0;
  while (i < units.length - 1 && Math.round(value) >= 1024) {
    value /= 1024;
    i++;
  }
  return `${value < 10 ? comma(value, 1) : String(Math.round(value))}${units[i]}`;
}

/** Quantidade de linhas como `246`, `1 mil`, `45 mil`, `1,2 mi`. */
export function formatRowCount(rows: number): string {
  if (rows < 1000) return String(Math.round(rows));
  if (rows < 1e6) {
    const k = Math.round(rows / 1000);
    if (k < 1000) return t('{0}k', k);
  }
  if (rows < 1e9) return t('{0}M', comma(rows / 1e6, 1));
  return t('{0}B', comma(rows / 1e9, 1));
}

export interface RelationStats {
  /** Linhas (o que o servidor sabe; `undefined`/0 não aparece). */
  rows?: number | null;
  bytes?: number | null;
  /** O número de linhas é uma estimativa do servidor (vem com `~`). */
  estimate?: boolean;
  /** `particionada`, `materializada`... */
  note?: string;
}

/** A descrição de uma tabela na árvore: `~246 linhas, 80KB`. Sem nada para dizer, `undefined`. */
export function describeRelation({ rows, bytes, estimate, note }: RelationStats): string | undefined {
  const parts = [
    note,
    rows !== undefined && rows !== null && rows > 0 ? `${estimate ? '~' : ''}${rows === 1 ? t('{0} row', formatRowCount(rows)) : t('{0} rows', formatRowCount(rows))}` : undefined,
    bytes !== undefined && bytes !== null && bytes > 0 ? formatBytes(bytes) : undefined, // "0B" não diz nada
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(', ') : undefined;
}

/** Junta pedaços de descrição ignorando o que falta (`3GB, Padrão`). */
export const joinDescription = (...parts: (string | undefined | null | false)[]): string | undefined => {
  const out = parts.filter((p): p is string => typeof p === 'string' && p !== '');
  return out.length > 0 ? out.join(', ') : undefined;
};
