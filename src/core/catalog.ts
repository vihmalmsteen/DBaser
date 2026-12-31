import type { ConnectionConfig, NodeRef, RoutineInfo, TreeNode } from './types';

// ---------------------------------------------------------------------------------------------------------------------
// Catálogo de schema para o autocomplete: lê a árvore do driver (a mesma que a árvore de conexões mostra), guarda o que
// leu por um tempo e resolve nomes (`users`, `public.users`, `db.dbo.users`) em nós. Genérico: serve para qualquer
// driver, porque só usa `children()` e as espécies de nó (database/schema/folder = recipiente; table/view/collection
// = relação; column = coluna).
// ---------------------------------------------------------------------------------------------------------------------

export interface CatalogSource {
  children(parent?: NodeRef): Promise<TreeNode[]>;
  /** Funções e procedimentos do banco (nem todo driver tem). */
  routines?(): Promise<RoutineInfo[]>;
}

/** Uma tabela que a consulta vai encontrar, mas que o banco ainda não tem (ou tem numa versão antiga). */
export interface PendingTable {
  name: string;
  columns: { name: string; type?: string }[];
}

export interface CatalogOptions {
  /** Tempo de validade do que foi lido. */
  ttlMs?: number;
  /** Nomes que indicam o banco/esquema padrão (config da conexão); `public`, `dbo`, `main` já entram no fim. */
  hints?: string[];
  now?: () => number;
}

export const isContainer = (n: TreeNode): boolean => (n.ref.kind === 'database' || n.ref.kind === 'schema' || n.ref.kind === 'folder') && !n.scope;
export const isRelation = (n: TreeNode): boolean => n.ref.kind === 'table' || n.ref.kind === 'view' || n.ref.kind === 'collection';

const keyOf = (ref?: NodeRef): string => (ref ? `${ref.kind}\u0001${ref.path.join('\u0002')}` : '');
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Dicas do banco/esquema padrão tiradas da configuração da conexão. */
export function hintsFor(config: ConnectionConfig): string[] {
  const out: string[] = [];
  for (const key of ['database', 'schema', 'catalog', 'db']) {
    const v = config.options[key];
    if (typeof v === 'string' && v.trim()) out.push(v.trim());
  }
  const uri = config.options.uri;
  if (typeof uri === 'string') {
    const m = /^mongodb(?:\+srv)?:\/\/[^/]*\/([^?]+)/i.exec(uri);
    if (m?.[1]) out.push(decodeURIComponent(m[1]));
  }
  return out;
}

/** O esquema do DuckDB em que ficam as tabelas de um notebook. */
const NOTEBOOK_SCHEMA = 'main';

/**
 * O DuckDB de um notebook como as células Local o enxergam: as tabelas dele, menos as de trabalho (`__dbaser...`), mais as `pending`, que
 * moram no Python e só são copiadas quando uma célula que as cita executa. Um nome nos dois é da `pending`: a cópia ficou para trás.
 */
export function notebookSource(source: CatalogSource, pending: () => readonly PendingTable[]): CatalogSource {
  return {
    routines: async () => (await source.routines?.()) ?? [],
    async children(parent) {
      const [schema, table] = parent?.path ?? [];
      if (schema !== NOTEBOOK_SCHEMA) return source.children(parent);
      const added = pending(); // antes de perguntar ao DuckDB: a que for copiada enquanto ele responde continua na lista
      if (table !== undefined) {
        const own = added.find((p) => same(p.name, table));
        if (!own) return source.children(parent);
        return own.columns.map((c) => ({ ref: { kind: 'column', path: [schema, own.name, c.name] }, label: c.name, ...(c.type ? { description: c.type } : {}), hasChildren: false }));
      }
      const stored = (await source.children(parent)).filter((n) => !n.label.startsWith('__dbaser') && !added.some((p) => same(p.name, n.label)));
      const extra = added.map((p): TreeNode => ({ ref: { kind: 'table', path: [schema, p.name] }, label: p.name, hasChildren: true }));
      return [...stored, ...extra].sort((a, b) => a.label.localeCompare(b.label));
    },
  };
}

export class SchemaCatalog {
  private readonly ttl: number;
  private readonly now: () => number;
  private readonly hints: string[];
  private cache = new Map<string, { at: number; value: Promise<TreeNode[]>; failed?: boolean }>();
  private scope?: { at: number; value: Promise<NodeRef[]> };
  private routineList?: { at: number; value: Promise<RoutineInfo[]>; failed?: boolean };

  constructor(private readonly source: CatalogSource, options: CatalogOptions = {}) {
    this.ttl = options.ttlMs ?? 5 * 60_000;
    this.now = options.now ?? Date.now;
    this.hints = [...(options.hints ?? []), 'public', 'dbo', 'main'].map((h) => h.toLowerCase());
  }

  /** Esquece tudo (o schema mudou ou o usuário pediu para atualizar). */
  invalidate(): void {
    this.cache = new Map();
    this.scope = undefined;
    this.routineList = undefined;
  }

  /** Filhos de um nó (a raiz se omitido). Erros viram lista vazia e são lembrados só por alguns segundos. */
  list(parent?: NodeRef): Promise<TreeNode[]> {
    const key = keyOf(parent);
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < (hit.failed ? 10_000 : this.ttl)) return hit.value;
    const entry: { at: number; value: Promise<TreeNode[]>; failed?: boolean } = {
      at: this.now(),
      value: this.source.children(parent).catch(() => {
        entry.failed = true;
        return [];
      }),
    };
    this.cache.set(key, entry);
    return entry.value;
  }

  /** Funções e procedimentos do banco, lidos uma vez e guardados como o resto. */
  routines(): Promise<RoutineInfo[]> {
    const hit = this.routineList;
    if (hit && this.now() - hit.at < (hit.failed ? 10_000 : this.ttl)) return hit.value;
    const entry: { at: number; value: Promise<RoutineInfo[]>; failed?: boolean } = {
      at: this.now(),
      value: (async () => (await this.source.routines?.()) ?? [])().catch(() => {
        entry.failed = true;
        return [];
      }),
    };
    this.routineList = entry;
    return entry.value;
  }

  /** O que já está em memória, sem ir ao servidor (para responder logo e deixar o resto carregar). */
  peek(parent?: NodeRef): Promise<TreeNode[]> | undefined {
    const hit = this.cache.get(keyOf(parent));
    return hit && this.now() - hit.at < this.ttl ? hit.value : undefined;
  }

  /**
   * Caminho até o esquema/banco padrão: desce a partir da raiz escolhendo, em cada nível, o recipiente apontado pelas
   * dicas (banco da conexão, `public`, `dbo`, `main`) ou o único que existe; para onde houver relações.
   * Lista vazia = a própria raiz (SQLite, arquivos).
   */
  defaultScope(): Promise<NodeRef[]> {
    if (this.scope && this.now() - this.scope.at >= this.ttl) this.scope = undefined;
    this.scope ??= { at: this.now(), value: (async () => {
      const chain: NodeRef[] = [];
      for (let depth = 0; depth < 4; depth++) {
        const nodes = await this.list(chain[chain.length - 1]);
        if (nodes.some(isRelation)) break;
        const containers = nodes.filter(isContainer);
        let pick: TreeNode | undefined;
        for (const h of this.hints) {
          pick = containers.find((c) => c.label.toLowerCase() === h);
          if (pick) break;
        }
        if (!pick && containers.length === 1) pick = containers[0];
        if (!pick) break;
        chain.push(pick.ref);
      }
      return chain;
    })() };
    return this.scope.value;
  }

  /**
   * Acha o nó a que `parts` se refere. Um nome só é procurado no esquema padrão; `esquema.tabela` e `banco.esquema.tabela`
   * também a partir dos níveis acima dele e da raiz.
   */
  async resolve(parts: string[]): Promise<TreeNode | undefined> {
    if (parts.length === 0) return undefined;
    const chain = await this.defaultScope();
    for (let depth = chain.length; depth >= 0; depth--) {
      let current: NodeRef | undefined = depth > 0 ? chain[depth - 1] : undefined;
      let found: TreeNode | undefined;
      for (const [i, part] of parts.entries()) {
        const nodes = await this.list(current);
        found = nodes.find((n) => n.label === part) ?? nodes.find((n) => same(n.label, part));
        if (!found) break;
        if (i < parts.length - 1) {
          if (!isContainer(found) && !isRelation(found)) {
            found = undefined;
            break;
          }
          current = found.ref;
        }
      }
      if (found) return found;
    }
    return undefined;
  }

  /** Colunas (ou campos) de uma tabela. */
  async columns(table: NodeRef): Promise<TreeNode[]> {
    return (await this.list(table)).filter((n) => n.ref.kind === 'column');
  }

  /**
   * Tabelas e views do esquema padrão, mais os recipientes que se pode digitar à frente (outros esquemas e bancos).
   * Na raiz de um SQLite, por exemplo, é só a lista de tabelas.
   */
  async relations(): Promise<{ relations: TreeNode[]; containers: TreeNode[] }> {
    const chain = await this.defaultScope();
    const relations = (await this.list(chain[chain.length - 1])).filter(isRelation);
    const containers: TreeNode[] = [];
    for (let depth = chain.length; depth >= 1 && containers.length < 200; depth--) {
      const siblings = await this.list(depth > 1 ? chain[depth - 2] : undefined);
      containers.push(...siblings.filter(isContainer));
    }
    return { relations, containers };
  }

  /** Para `qualificador.|`: o que há dentro de `parts` (colunas de uma tabela, tabelas de um esquema...). */
  async members(parts: string[]): Promise<{ node?: TreeNode; children: TreeNode[] }> {
    const node = await this.resolve(parts);
    if (!node) return { children: [] };
    if (isRelation(node) || isContainer(node)) return { node, children: await this.list(node.ref) };
    return { node, children: [] };
  }
}
