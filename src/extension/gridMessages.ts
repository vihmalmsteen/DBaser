import * as vscode from 'vscode';
import type { ExportData } from '../core/exportFile';
import { isRowFormat, type RowFormat } from '../core/rowFormats';
import type { RowLimit } from '../core/rowLimit';
import type { JsonValue } from '../core/types';
import { allRowsLimit, limitOf, saveSetting } from './rowLimit';

/** Formatos que dá para gravar em arquivo: os de texto de `rowFormats` e os dois que passam pelo DuckDB. */
export type FileFormat = RowFormat | 'xlsx' | 'parquet';
export const isFileFormat = (x: unknown): x is FileFormat => x === 'xlsx' || x === 'parquet' || isRowFormat(x);

/**
 * Pedido da webview para copiar/exportar linhas: ela manda as colunas e as linhas na ordem em que estão na tela (já com a
 * seleção, a ordenação e as alterações ainda não salvas), a extensão só formata. `scope` é o recorte, para a mensagem final.
 */
export interface RowsRequest {
  action: 'copy' | 'export';
  format: FileFormat;
  scope: 'cells' | 'rows' | 'all';
  data: ExportData;
}

/** Valida o que veio da webview (nada daqui é confiável) e devolve o pedido, ou `undefined` se a forma estiver errada. */
export function parseRowsRequest(m: Record<string, unknown>): RowsRequest | undefined {
  const { action, format, scope, data } = m as { action?: unknown; format?: unknown; scope?: unknown; data?: { columns?: unknown; rows?: unknown } };
  if (action !== 'copy' && action !== 'export') return undefined;
  if (scope !== 'cells' && scope !== 'rows' && scope !== 'all') return undefined;
  if (!isFileFormat(format) || (action === 'copy' && !isRowFormat(format))) return undefined;
  if (!data || !Array.isArray(data.columns) || !Array.isArray(data.rows) || data.columns.length === 0) return undefined;
  const columns = [];
  for (const c of data.columns as { name?: unknown; type?: unknown }[]) {
    if (!c || typeof c.name !== 'string') return undefined;
    columns.push({ name: c.name, type: typeof c.type === 'string' ? c.type : '' });
  }
  const rows: JsonValue[][] = [];
  for (const r of data.rows as unknown[]) {
    if (!Array.isArray(r) || r.length !== columns.length) return undefined;
    rows.push(r.map((v) => (v === undefined ? null : (v as JsonValue))));
  }
  return { action, format, scope, data: { columns, rows } };
}

// ---- preferências da grade (valem para o painel de resultados e para todas as abas de dados) ----

export interface GridPrefs {
  zebraRows: boolean;
  /** Limite de linhas das consultas e da página da aba de dados, e o teto das "todas as linhas". */
  maxRows: RowLimit;
  previewRows: RowLimit;
  allRowsLimit: number;
  /** Linhas por página nas saídas de notebook (0 = sem páginas). */
  notebookPageSize: number;
}

export const gridPrefs = (): GridPrefs => ({
  zebraRows: vscode.workspace.getConfiguration('dbaser').get<boolean>('zebraRows', false),
  maxRows: limitOf('maxRows'),
  previewRows: limitOf('previewRows'),
  allRowsLimit: allRowsLimit(),
  notebookPageSize: notebookPageSize(),
});

export const notebookPageSize = (): number => Math.max(0, Math.floor(vscode.workspace.getConfiguration('dbaser').get<number>('notebookPageSize', 10)));

/** As configurações que a grade mostra: se uma delas muda, todas as grades recebem as preferências de novo. */
export const GRID_PREF_KEYS = ['dbaser.zebraRows', 'dbaser.maxRows', 'dbaser.previewRows', 'dbaser.allRowsLimit', 'dbaser.notebookPageSize'];

/** A webview pediu para mudar uma preferência: grava na configuração; a mudança volta para todas as grades por `onDidChangeConfiguration`. */
export function setGridPref(m: { key?: unknown; value?: unknown }): void {
  if (m.key === 'zebraRows' && typeof m.value === 'boolean') {
    void saveSetting('zebraRows', m.value);
  } else if (m.key === 'notebookPageSize' && typeof m.value === 'number' && Number.isInteger(m.value) && m.value >= 0 && m.value <= 10_000) {
    void saveSetting('notebookPageSize', m.value);
  }
}
