import type { SortKey } from './table';
import type { NodeKind, NodeRef } from './types';

// ---------------------------------------------------------------------------------------------------------------------
// Abas de webview que voltam depois de recarregar a janela ou de fechar e abrir o VS Code (diagrama ER, aba de dados,
// formulário de conexão). A página guarda com `setState` o mínimo para reabrir a aba (a extensão manda `{type:'persist'}`);
// o VS Code devolve esse estado ao `WebviewPanelSerializer`. Ele vem da página (e de versões antigas, ou de nenhuma): aqui só
// se confere o formato. Parte pura: sem `vscode`.
// ---------------------------------------------------------------------------------------------------------------------

/** Versão do formato. Estado de outra versão (ou nenhum, de antes de existir) = a aba fecha em vez de abrir quebrada. */
export const PANEL_STATE_VERSION = 1;

export interface ErdPanelState {
  v: number;
  connectionId: string;
  /** Escopo do diagrama (banco/esquema); ausente = a conexão inteira. */
  ref?: NodeRef;
  /** Título provisório da aba, até o schema ser lido de novo. */
  label: string;
}

export interface TablePanelState {
  v: number;
  connectionId: string;
  ref: NodeRef;
  title: string;
  /** Filtro e ordenação da última página mostrada (a página volta à primeira). */
  filter: string;
  sort: SortKey[];
}

export interface FormPanelState {
  v: number;
  /** Id da conexão sendo editada; ausente = "nova conexão". */
  editing?: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown, max = 2000): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;

const KINDS: ReadonlySet<string> = new Set<NodeKind>([
  'database', 'schema', 'table', 'view', 'column', 'folder', 'collection', 'key', 'procedure', 'function', 'sequence', 'type', 'trigger', 'event', 'server',
]);

/** Um `NodeRef` como o driver o criou (o `path` pode ser vazio: o banco inteiro no PostgreSQL). */
function parseRef(v: unknown): NodeRef | undefined {
  if (!isObject(v) || typeof v.kind !== 'string' || !KINDS.has(v.kind) || !Array.isArray(v.path) || v.path.length > 16) return undefined;
  if (!v.path.every((p) => typeof p === 'string' && p.length <= 2000)) return undefined;
  const ref: NodeRef = { kind: v.kind as NodeKind, path: [...(v.path as string[])] };
  if (typeof v.copyText === 'string') ref.copyText = v.copyText;
  if (isObject(v.meta) && Object.values(v.meta).every((x) => typeof x === 'string')) ref.meta = { ...(v.meta as Record<string, string>) };
  return ref;
}

const current = (v: unknown): v is Record<string, unknown> => isObject(v) && v.v === PANEL_STATE_VERSION;

export function parseErdState(v: unknown): ErdPanelState | undefined {
  if (!current(v) || !text(v.connectionId) || !text(v.label)) return undefined;
  if (v.ref === undefined) return { v: PANEL_STATE_VERSION, connectionId: v.connectionId, label: v.label };
  const ref = parseRef(v.ref);
  return ref ? { v: PANEL_STATE_VERSION, connectionId: v.connectionId, ref, label: v.label } : undefined;
}

export function parseTableState(v: unknown): TablePanelState | undefined {
  if (!current(v) || !text(v.connectionId) || !text(v.title)) return undefined;
  const ref = parseRef(v.ref);
  if (!ref || ref.path.length === 0) return undefined;
  const filter = typeof v.filter === 'string' && v.filter.length <= 100_000 ? v.filter : '';
  const sort = Array.isArray(v.sort)
    ? v.sort.slice(0, 64).flatMap((k) => (isObject(k) && text(k.column) ? [{ column: k.column, desc: k.desc === true }] : []))
    : [];
  return { v: PANEL_STATE_VERSION, connectionId: v.connectionId, ref, title: v.title, filter, sort };
}

export function parseFormState(v: unknown): FormPanelState | undefined {
  if (!current(v)) return undefined;
  if (v.editing === undefined) return { v: PANEL_STATE_VERSION };
  return text(v.editing) ? { v: PANEL_STATE_VERSION, editing: v.editing } : undefined;
}
