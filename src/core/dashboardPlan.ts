import { createHash } from 'node:crypto';
import { tokenOptionsFor } from './completion';
import { isReadOnlyStatement } from './explain';
import { t } from './i18n';
import type { NotebookCell, NotebookFile } from './notebook';
import { createdTables, dependenciesOf, isMaterializable, namesOf, sqlReferences, type Engine, type PipelineCell } from './pipeline';
import { pythonDefinitions } from './pythonSource';
import { buildGraph, downstreamOf, upstreamOf, type PipelineGraph } from './pipelineGraph';
import { filtersIn, renderTemplate } from './queryTemplate';
import { readsOutside, sqlOnlyReads } from './readOnly';
import { splitStatements } from './sql';
import { tokenize } from './sqlContext';

// ---------------------------------------------------------------------------------------------------------------------
// O que um painel precisa executar de um notebook, e o que ele pode executar. O painel roda sozinho (ao abrir, de tempos em tempos),
// então só o que apenas lê vai sem perguntar; o que grava nunca vai; o que não dá para saber (Python, ler arquivos do computador)
// espera a pessoa autorizar aquela célula, com aquele texto. Sem `vscode`, sem banco.
// ---------------------------------------------------------------------------------------------------------------------

/** Onde uma célula roda, já resolvido nesta máquina. */
export interface CellPlace {
  engine: Engine;
  /** Tipo da conexão (`duckdb` para a Local). */
  kind: string;
  connectionId?: string;
  /** A conexão que o notebook pede e não existe aqui. */
  missing?: string;
}

export interface PlanCell extends PipelineCell, CellPlace {
  /** Identifica a célula no painel: o id dela, ou a posição. */
  key: string;
  index: number;
  cell: NotebookCell;
}

/** As tabelas que comandos de uma célula Local mudam no lugar (`INSERT INTO t`, `UPDATE t`, `ALTER TABLE t`...), em minúsculas. */
export function changedTables(statements: readonly string[]): string[] {
  const out = new Set<string>();
  for (const s of statements) {
    const tokens = tokenize(s).filter((x) => x.kind !== 'comment');
    if (!CHANGES.has(tokens[0]?.value.toUpperCase() ?? '')) continue;
    const name = tokens.slice(1).find((x) => (x.kind === 'word' && !CHANGES_SKIP.has(x.value.toUpperCase())) || x.kind === 'quoted');
    if (name) out.add(name.value.toLowerCase());
  }
  return [...out];
}
const CHANGES = new Set(['INSERT', 'UPDATE', 'DELETE', 'ALTER', 'TRUNCATE']);
const CHANGES_SKIP = new Set(['INTO', 'FROM', 'TABLE', 'OR', 'REPLACE', 'IGNORE', 'IF', 'EXISTS']);

export class NotebookPlan {
  readonly cells: PlanCell[];
  private readonly graph: PipelineGraph;
  /** célula → as tabelas de outras que ela muda no lugar. */
  private readonly changes = new Map<string, string[]>();

  constructor(file: NotebookFile, place: (cell: NotebookCell) => CellPlace) {
    this.cells = file.cells.flatMap((cell, index) => {
      if (cell.type !== 'code') return [];
      const where = place(cell);
      const objects = where.engine === 'python' ? pythonDefinitions(cell.source) : where.engine === 'local' ? createdTables(splitStatements(cell.source).map((s) => s.text)) : [];
      return [{ ...where, key: cell.id ?? `#${index}`, index, cell, source: cell.source, objects, ...(cell.name ? { name: cell.name } : {}) }];
    });
    this.graph = buildGraph(this.cells.map((c) => ({ ...c, id: c.key, where: '', state: 'idle' })));
    for (const c of this.cells) if (c.engine === 'local') this.changes.set(c.key, changedTables(splitStatements(c.source).map((s) => s.text)));
    // quem lê uma tabela depois de outra célula a ter mudado depende dela também, e não só de quem a criou
    for (const c of this.cells) {
      for (const table of this.changes.get(c.key) ?? []) {
        for (const later of this.cells) {
          if (later.index <= c.index || later.engine === 'python' || this.graph.edges.some((e) => e.from === c.key && e.to === later.key)) continue;
          if (sqlReferences(later.source, [table]).length > 0) this.graph.edges.push({ from: c.key, to: later.key, via: 'node' });
        }
      }
    }
  }

  get(key: string): PlanCell | undefined {
    return this.cells.find((c) => c.key === key);
  }

  /** As células de que `key` usa o resultado (ou uma variável Python), diretamente. */
  uses(key: string): string[] {
    return this.graph.edges.filter((e) => e.to === key).map((e) => e.from);
  }

  /** Alguma célula de `among` usa o resultado de `key`? */
  isUsed(key: string, among: ReadonlySet<string>): boolean {
    return this.graph.edges.some((e) => e.from === key && among.has(e.to));
  }

  /** As células e tudo de que elas dependem, na ordem do notebook. */
  withUpstream(keys: Iterable<string>): string[] {
    return this.inOrder([...keys].flatMap((k) => (this.get(k) ? [k, ...upstreamOf(this.graph, k)] : [])));
  }

  /** As células e tudo que depende delas, na ordem do notebook. */
  withDownstream(keys: Iterable<string>): string[] {
    return this.inOrder([...keys].flatMap((k) => (this.get(k) ? [k, ...downstreamOf(this.graph, k)] : [])));
  }

  /**
   * O que executar de novo quando `keys` precisam rodar: o que depende delas e, se alguma muda uma tabela no lugar (`INSERT INTO t`), quem
   * criou a tabela também, para as linhas não entrarem duas vezes.
   */
  again(keys: Iterable<string>): string[] {
    const set = new Set(this.withDownstream(keys));
    for (let size = 0; size !== set.size; ) {
      size = set.size;
      for (const k of [...set]) {
        for (const table of this.changes.get(k) ?? []) {
          const makers = this.cells.filter((c) => namesOf(c).some((n) => n.toLowerCase() === table) || this.changes.get(c.key)?.includes(table));
          for (const again of this.withDownstream(makers.map((c) => c.key))) set.add(again);
        }
      }
    }
    return this.inOrder([...set]);
  }

  /** Os nomes que `key` cita de outras células (nós, tabelas, variáveis Python). */
  names(key: string): string[] {
    const cell = this.get(key);
    return cell ? dependenciesOf(cell, this.cells) : [];
  }

  /** Os filtros que mudam o resultado de `key`: os citados nela e nas células de que ela depende. */
  filtersOf(key: string, known?: { has(name: string): boolean }): string[] {
    return [...new Set(this.withUpstream([key]).flatMap((k) => this.ownFilters(k, known)))];
  }

  ownFilters(key: string, known?: { has(name: string): boolean }): string[] {
    const cell = this.get(key);
    return cell && cell.engine !== 'python' && cell.engine !== 'write' ? filtersIn(cell.source, cell.kind, known).names : [];
  }

  private inOrder(keys: string[]): string[] {
    const wanted = new Set(keys);
    return this.cells.filter((c) => wanted.has(c.key)).map((c) => c.key);
  }
}

/** `read`: roda sem perguntar. `ask`: só com a autorização da pessoa. `never`: o painel não executa. */
export type Denied = { level: 'ask' | 'never'; why: string };
export type Access = { level: 'read' } | Denied;

const READ: Access = { level: 'read' };
const RANK = { read: 0, ask: 1, never: 2 };

/** No DuckDB do painel (em memória, só dele), criar e mudar tabelas não toca em nada de fora; gravar arquivos e abrir outros bancos, sim. */
const LOCAL_NEVER = new Set(['COPY', 'EXPORT', 'ATTACH', 'DETACH', 'IMPORT']);
const LOCAL_OWN = new Set(['CREATE', 'DROP', 'ALTER', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'DESCRIBE', 'SUMMARIZE', 'SHOW']);

function localAccess(statement: string): Access {
  const words = tokenize(statement).filter((x) => x.kind === 'word').map((x) => x.value.toUpperCase());
  const first = words[0] ?? '';
  if (LOCAL_NEVER.has(first)) return { level: 'never', why: t('{0} writes files or opens another database.', first) };
  if (sqlOnlyReads('duckdb', statement)) return READ;
  const known = isMaterializable(statement) || (LOCAL_OWN.has(first) && !words.includes('SECRET'));
  if (known && !readsOutside(statement)) return READ;
  return { level: 'ask', why: known ? t('It reads files of this computer or addresses of the network.') : t('It is not possible to tell that {0} only reads.', first || '?') };
}

/**
 * O painel pode executar esta célula? `statements`: os comandos dela, já separados. `isReadOnly`: a checagem do tipo da conexão
 * (`DriverFactory.isReadOnly`), a mesma do servidor MCP.
 */
export function accessOf(cell: Pick<PlanCell, 'engine' | 'kind'>, statements: readonly string[], isReadOnly?: (statement: string) => boolean): Access {
  if (cell.engine === 'write') return { level: 'never', why: t('It is a cell that writes.') };
  if (cell.engine === 'python') return { level: 'ask', why: t('It is Python code.') };
  let worst: Access = READ;
  for (const s of statements) {
    let access: Access;
    if (cell.engine === 'local') access = localAccess(s);
    else if (isReadOnly?.(s) || choosesSchema(s, cell.kind)) access = READ;
    else if (cell.kind !== 'mongodb' && cell.kind !== 'redis' && isReadOnlyStatement(s, tokenOptionsFor(cell.kind))) {
      access = { level: 'ask', why: cell.kind === 'duckdb' || cell.kind === 'files' ? t('It reads files of this computer or addresses of the network.') : t('It calls a function that may change something.') };
    } else access = { level: 'never', why: t('It has a command that is not only reading: {0}', s.replace(/\s+/g, ' ').trim().slice(0, 80)) };
    if (RANK[access.level] > RANK[worst.level]) worst = access;
  }
  return worst;
}

/**
 * Um comando que só escolhe o banco ou o esquema da sessão (`USE vendas`, `SET search_path TO x`): o painel usa sessões só dele e fecha a que
 * foi mexida, então pode. No arquivo do DuckDB, não: lá a sessão é a mesma do editor.
 */
export function choosesSchema(statement: string, kind: string): boolean {
  if (kind === 'duckdb' || kind === 'files' || kind === 'mongodb' || kind === 'redis') return false;
  const tokens = tokenize(statement, tokenOptionsFor(kind)).filter((x) => x.kind !== 'comment' && x.value !== ';');
  const words = tokens.map((x) => x.value.toUpperCase());
  const isName = (x: (typeof tokens)[number]) => x.kind === 'word' || x.kind === 'quoted';
  if (words[0] === 'USE') {
    const rest = tokens.slice(['CATALOG', 'SCHEMA', 'DATABASE'].includes(words[1] ?? '') && tokens.length > 2 ? 2 : 1);
    return rest.length % 2 === 1 && rest.length <= 5 && rest.every((x, i) => (i % 2 === 0 ? isName(x) : x.value === '.'));
  }
  if (words[0] !== 'SET') return false;
  const at = words[1] === 'SESSION' ? 2 : 1;
  return kind === 'postgres' && words[at] === 'SEARCH_PATH' && (words[at + 1] === 'TO' || words[at + 1] === '=') && tokens.length > at + 2 && tokens.slice(at + 2).every((x, i) => (i % 2 === 0 ? isName(x) || x.kind === 'string' : x.value === ','));
}

/** O texto da célula com um valor qualquer em cada filtro, para conferir o que ela faz: um valor não muda o que o comando é. */
export function neutralText(source: string, kind: string): string {
  const every = { has: () => true };
  const filters = new Map(filtersIn(source, kind, every).names.map((n) => [n, { values: ['x'] }]));
  return renderTemplate(source, { kind, literal: () => "'x'" }, filters);
}

/** A marca de uma autorização: vale para este texto, neste lugar. Mudou a célula, a pessoa é perguntada de novo. */
export function approvalOf(cell: Pick<PlanCell, 'engine' | 'kind' | 'connectionId' | 'source'>): string {
  return createHash('sha256').update([cell.engine, cell.kind, cell.engine === 'remote' ? (cell.connectionId ?? '') : '', cell.source].join('\u0000')).digest('hex').slice(0, 32);
}
