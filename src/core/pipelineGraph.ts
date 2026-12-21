import { copyTargets, dependenciesOf, namesOf, pythonDefinitions, pythonReferences, type Engine, type PipelineCell } from './pipeline';
import { splitStatements } from './sql';
import { parseWriteCell } from './tableWrite';

// ---------------------------------------------------------------------------------------------------------------------
// O grafo do pipeline de um notebook: um nó por célula de código, arestas de "usa o resultado de" (nós) e de "usa uma variável
// Python de" (tracejadas), o que cada nó grava (arquivo do COPY, tabela da gravação) e o estado da última execução — inclusive
// "desatualizado": a célula foi editada, ou algo de que ela depende rodou de novo depois dela. Puro: a extensão monta a entrada.
// ---------------------------------------------------------------------------------------------------------------------

export type RunState = 'idle' | 'queued' | 'running' | 'ok' | 'error';

export interface GraphCell extends PipelineCell {
  /** Identificador estável enquanto o notebook está aberto (o endereço do documento da célula). */
  id: string;
  index: number;
  /** Onde roda, para mostrar: nome da conexão, "Local", "Python 3.14". */
  where: string;
  state: RunState;
  /** Ordem da última execução bem-sucedida (maior = mais recente). */
  seq?: number;
  /** O texto mudou desde a última execução. */
  edited?: boolean;
  /** Linhas do resultado (o que a grade recebeu); `more`: havia mais. */
  rows?: number;
  more?: boolean;
  /** O resultado está guardado no DuckDB do notebook (outras células podem usá-lo). */
  stored?: boolean;
}

export interface GraphNode {
  id: string;
  index: number;
  name?: string;
  engine: Engine;
  where: string;
  state: RunState;
  stale: boolean;
  stored: boolean;
  rows?: number;
  more?: boolean;
  /** O que o nó grava fora do notebook: arquivos (COPY ... TO) ou a tabela de uma célula de gravação. */
  outputs: string[];
}

export interface GraphEdge {
  from: string;
  to: string;
  /** `node`: usa o resultado; `variable`: usa uma variável Python definida lá. */
  via: 'node' | 'variable';
}

export interface PipelineGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

function outputsOf(cell: GraphCell): string[] {
  if (cell.engine === 'local') return copyTargets(splitStatements(cell.source).map((s) => s.text));
  if (cell.engine === 'write') {
    const spec = parseWriteCell(cell.source);
    const out = spec.table?.text ?? spec.file?.text;
    return out ? [out] : [];
  }
  return [];
}

export function buildGraph(cells: readonly GraphCell[]): PipelineGraph {
  const sorted = [...cells].sort((a, b) => a.index - b.index);
  // quem produz cada nome (o nó ou um objeto da célula); o mesmo nome em várias células (`df` reatribuído): vale a mais recente antes de quem usa
  const producers = new Map<string, GraphCell[]>();
  for (const c of sorted) for (const n of namesOf(c)) producers.set(n.toLowerCase(), [...(producers.get(n.toLowerCase()) ?? []), c]);
  const producerOf = (name: string, consumer: GraphCell): GraphCell | undefined => {
    const list = producers.get(name.toLowerCase()) ?? [];
    const named = list.find((c) => c.name?.toLowerCase() === name.toLowerCase());
    if (named) return named;
    return [...list].reverse().find((c) => c.index < consumer.index) ?? list[list.length - 1];
  };
  const edges: GraphEdge[] = [];
  const has = new Set<string>();
  const add = (from: GraphCell, to: GraphCell, via: GraphEdge['via']) => {
    const key = `${from.id}\u0000${to.id}`;
    if (from === to || has.has(key)) return;
    has.add(key);
    edges.push({ from: from.id, to: to.id, via });
  };
  for (const cell of sorted) {
    for (const dep of dependenciesOf(cell, sorted)) {
      const from = producerOf(dep, cell);
      if (from) add(from, cell, from.engine === 'python' && cell.engine === 'python' ? 'variable' : 'node');
    }
  }
  // variáveis Python: a célula que usa um nome definido numa célula Python anterior depende da mais recente que o definiu
  const defined = new Map<string, GraphCell>();
  for (const cell of sorted) {
    if (cell.engine !== 'python') continue;
    for (const name of pythonReferences(cell.source, defined.keys())) add(defined.get(name)!, cell, 'variable');
    for (const name of pythonDefinitions(cell.source)) defined.set(name, cell);
  }
  // desatualizado: editado depois de rodar, ou algo antes dele rodou depois (ou está desatualizado)
  const incoming = new Map<string, GraphCell[]>();
  const byId = new Map(sorted.map((c) => [c.id, c]));
  for (const e of edges) incoming.set(e.to, [...(incoming.get(e.to) ?? []), byId.get(e.from)!]);
  const memo = new Map<string, boolean>();
  const stale = (cell: GraphCell, path = new Set<string>()): boolean => {
    if (memo.has(cell.id)) return memo.get(cell.id)!;
    if (cell.state !== 'ok' || cell.seq === undefined) return false;
    if (path.has(cell.id)) return false; // ciclo (duas células que se citam): não propaga
    path.add(cell.id);
    const up = incoming.get(cell.id) ?? [];
    const result = cell.edited === true || up.some((u) => (u.seq ?? 0) > cell.seq! || stale(u, path));
    path.delete(cell.id);
    memo.set(cell.id, result);
    return result;
  };
  const nodes = sorted.map(
    (c): GraphNode => ({
      id: c.id,
      index: c.index,
      ...(c.name ? { name: c.name } : {}),
      engine: c.engine,
      where: c.where,
      state: c.state,
      stale: stale(c),
      stored: c.stored === true,
      ...(c.rows !== undefined ? { rows: c.rows } : {}),
      ...(c.more ? { more: true } : {}),
      outputs: outputsOf(c),
    }),
  );
  return { nodes, edges };
}

/** Tudo de que o nó depende, direta ou indiretamente (sem ele). */
export function upstreamOf(graph: PipelineGraph, id: string): string[] {
  return walk(graph, id, (e) => [e.to, e.from]);
}

/** Tudo que depende do nó, direta ou indiretamente (sem ele). */
export function downstreamOf(graph: PipelineGraph, id: string): string[] {
  return walk(graph, id, (e) => [e.from, e.to]);
}

function walk(graph: PipelineGraph, id: string, dir: (e: GraphEdge) => [string, string]): string[] {
  const seen = new Set<string>([id]);
  const queue = [id];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const e of graph.edges) {
      const [here, there] = dir(e);
      if (here === current && !seen.has(there)) {
        seen.add(there);
        queue.push(there);
      }
    }
  }
  seen.delete(id);
  return [...seen];
}
