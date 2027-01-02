import type { ConnectionConfig, ConnectionFolder } from './types';

// ---------------------------------------------------------------------------------------------------------------------
// O que os agentes de IA (MCP) podem fazer em cada conexão, sem `vscode`. A pessoa libera conexão por conexão: uma que não está aqui eles
// não veem. As pastas da árvore não contam, de propósito: pôr uma conexão numa pasta nunca a abre para os agentes.
// ---------------------------------------------------------------------------------------------------------------------

/** `ask`: leitura roda, o resto pergunta à pessoa. `auto` (modo automático): tudo roda sem perguntar. */
export type McpAccess = 'ask' | 'auto';

/** As conexões liberadas, pelo id. */
export type McpAccessMap = ReadonlyMap<string, McpAccess>;

/** O que está gravado; sem isso, `legacy` é a lista das versões que só tinham "liberada ou não" (todas em `ask`). */
export function readAccess(stored: unknown, legacy?: unknown): McpAccessMap {
  if (typeof stored === 'object' && stored !== null) {
    const { connections } = stored as Record<string, unknown>;
    if (typeof connections !== 'object' || connections === null || Array.isArray(connections)) return new Map();
    // um valor desconhecido (gravado por outra versão) vale como não liberada
    return new Map(Object.entries(connections).filter((e): e is [string, McpAccess] => e[1] === 'ask' || e[1] === 'auto'));
  }
  return new Map((Array.isArray(legacy) ? legacy : []).filter((id): id is string => typeof id === 'string').map((id) => [id, 'ask']));
}

export function storeAccess(access: McpAccessMap): { connections: Record<string, McpAccess> } {
  return { connections: Object.fromEntries(access) };
}

/** Libera só as conexões `ids`: as que já estavam liberadas continuam no modo em que estavam, as novas entram em `ask`. */
export function shareOnly(access: McpAccessMap, ids: readonly string[]): McpAccessMap {
  return new Map(ids.map((id) => [id, access.get(id) ?? 'ask']));
}

/** O acesso de uma conexão trocado (`undefined` = não liberada). */
export function withAccess(access: McpAccessMap, id: string, value: McpAccess | undefined): McpAccessMap {
  const next = new Map(access);
  if (value === undefined) next.delete(id);
  else next.set(id, value);
  return next;
}

/** As conexões na ordem em que a árvore as mostra: o conteúdo de cada pasta (subpastas antes) e, no fim, as que estão na raiz. */
export function inTreeOrder(connections: readonly ConnectionConfig[], folders: readonly ConnectionFolder[]): ConnectionConfig[] {
  const known = new Set(folders.map((f) => f.id));
  const parent = (id: string | undefined) => (id !== undefined && known.has(id) ? id : undefined);
  const visit = (folder: string | undefined): ConnectionConfig[] => [
    ...folders.filter((f) => parent(f.parent) === folder).flatMap((f) => visit(f.id)),
    ...connections.filter((c) => parent(c.folder) === folder),
  ];
  return visit(undefined); // as pastas em círculo já foram soltas na leitura (connectionSettings.ts): a partir da raiz não há volta
}
