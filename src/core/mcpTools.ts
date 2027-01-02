import { tokenOptionsFor } from './completion';
import { EXPORT_EXTENSIONS, resolveExportTarget, writeResultFile } from './mcpExport';
import { transactionOpenAfter } from './readOnly';
import { splitStatements } from './sql';
import { tokenize } from './sqlContext';
import type { ConnectionConfig, Driver, DriverFactory, JsonValue, NodeKind, NodeRef, QueryResult, TableDdl } from './types';

// ---------------------------------------------------------------------------------------------------------------------
// As ferramentas que o servidor MCP oferece aos agentes (Claude Code, Codex, Copilot…), sem `vscode` nem transporte: o host diz quais
// conexões a pessoa liberou, dá a sessão do MCP de cada uma e pergunta à pessoa antes de qualquer escrita. Os textos daqui vão
// para o AGENTE (descrições, erros, resultados): ficam em inglês, sem tradução.
//
// Regra de segurança: um comando só roda sem perguntar se a fábrica do driver o reconhece como leitura (`DriverFactory.isReadOnly`)
// e, nos bancos que têm modo só leitura de sessão, com esse modo ligado. Qualquer outro comando espera a pessoa aprovar, a não ser nas
// conexões em que ela ligou o modo automático (`McpHost.autoApprove`). O modo só muda no VS Code: nenhuma ferramenta daqui o liga.
// ---------------------------------------------------------------------------------------------------------------------

export interface McpToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
}

export interface McpToolResult {
  text: string;
  isError?: boolean;
}

/** O que o servidor MCP registra de cada consulta (histórico e log). */
export interface McpRunInfo {
  connectionId: string;
  text: string;
  ok: boolean;
  durationMs: number;
  rows?: number;
  error?: string;
  /** Não era só leitura: a pessoa aprovou ou, com `auto`, rodou pelo modo automático. */
  write: boolean;
  /** Rodou sem perguntar por causa do modo automático (só quando `write`). */
  auto?: boolean;
}

export interface McpHost {
  /** As conexões que a pessoa liberou para o MCP (as de base, sem `#banco`). */
  shared(): readonly ConnectionConfig[];
  /** Conexão pelo id, inclusive a derivada de um banco (`base#banco`). */
  get(id: string): ConnectionConfig | undefined;
  factoryFor(kind: string): DriverFactory | undefined;
  /** A conexão tem sessão aberta no DBaser (só informativo). */
  connected(id: string): boolean;
  /** Usa a sessão do MCP desta conexão: abre na primeira vez; uma operação por vez. */
  session<T>(id: string, fn: (driver: Driver) => Promise<T>): Promise<T>;
  /**
   * Pergunta à pessoa se estes comandos podem rodar (não são só leitura, ou há uma transação do agente aberta na sessão: ver
   * `openTransactions`). `true` = executar.
   */
  confirm(connection: ConnectionConfig, statements: string[], context?: { openTransaction?: boolean }): Promise<boolean>;
  /** A conexão (ou `base#banco`) está no modo automático: o que pediria `confirm` roda direto. Ausente: sempre pergunta. */
  autoApprove?(id: string): boolean;
  /** Teto de linhas por comando: o `max_rows` pedido pelo agente não passa disto. */
  maxRows(): number;
  /** Gravar resultados em arquivo (export_query). Ausente: a ferramenta responde que não está disponível. */
  export?: {
    /** Pastas abertas no VS Code: um caminho relativo parte da primeira; gravar fora delas pergunta à pessoa. */
    roots(): string[];
    /** Teto de linhas de uma exportação (`dbaser.exportMaxRows`). */
    maxRows(): number;
    /** Pergunta à pessoa se o agente pode gravar este arquivo fora do workspace (`exists`: vai substituir um que já existe). */
    confirmOutside(path: string, exists: boolean): Promise<boolean>;
  };
  onRun?(info: McpRunInfo): void;
}

/** Erro que vai para o agente como resultado com `isError` (o servidor não cai). */
export class McpToolError extends Error {}

const DEFAULT_ROWS = 100;
/** Linhas de amostra na resposta do export_query: o padrão e o máximo (0 = nenhuma: nada dos dados passa pelo agente). */
const PREVIEW_ROWS = 3;
const MAX_PREVIEW_ROWS = 10;
/**
 * Sessões (drivers) do MCP com uma transação aberta por um script que a pessoa aprovou (`BEGIN; UPDATE…` sem COMMIT). O modo só
 * leitura de sessão não vale para uma transação que já começou, então enquanto ela estiver aberta TUDO pede confirmação. Ligado ao
 * driver: se a sessão cai ou é reaberta, a transação acabou junto e a marca some.
 */
const openTransactions = new WeakSet<Driver>();
/** Há uma transação aberta nesta sessão? O que o servidor diz, quando o driver sabe, ou o que se leu dos scripts aprovados. */
const hasTransaction = (driver: Driver) => openTransactions.has(driver) || driver.inTransaction?.() === true;
const isSql = (factory: DriverFactory) => (factory.language ?? 'sql') === 'sql';
/** Palavras que, no começo do comando, seriam opções do `EXPLAIN` que o driver põe na frente (ver `explain`). */
const EXPLAIN_OPTIONS = new Set(['EXPLAIN', 'ANALYZE', 'ANALYSE', 'VERBOSE', 'FORMAT', 'EXTENDED', 'CODEGEN', 'COST', 'FORMATTED', 'QUERY', 'PLAN', 'BUFFERS', 'SETTINGS', 'WAL', 'COSTS', 'TIMING', 'SUMMARY', 'GENERIC_PLAN', 'MEMORY', 'SERIALIZE']);
/** Texto de célula maior que isto é cortado (o agente pode pedir o pedaço que quer com SQL). */
const MAX_CELL_CHARS = 4000;
/** Resposta maior que isto perde linhas do fim (e avisa). */
const MAX_RESPONSE_CHARS = 200_000;

const connectionProp = { type: 'string', description: 'Connection id or name, from list_connections.' };
const pathProp = { type: 'array', items: { type: 'string' }, description: 'The object path exactly as list_objects returned it.' };

export const MCP_TOOLS: McpToolDef[] = [
  {
    name: 'list_connections',
    title: 'List connections',
    description:
      'List the database connections the user shared with this server: id, name, database type and the language run_query expects ' +
      '(SQL, Redis commands or MongoDB shell), and `approval`: "ask" (commands that may write wait for the user) or "auto" (the user ' +
      'turned on auto mode: everything runs right away). Call this first.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'list_objects',
    title: 'List database objects',
    description:
      'List what is inside a connection or inside one of its objects (databases, schemas, tables, views, columns, collections, keys). ' +
      'Without `parent` it lists the top level; pass an item\'s `kind` and `path` as `parent` to go one level down. An item that has ' +
      '`connection` opens in a session of its own: call list_objects with that connection and no parent.',
    inputSchema: {
      type: 'object',
      properties: {
        connection: connectionProp,
        parent: {
          type: 'object',
          description: 'An item returned by a previous list_objects call.',
          properties: { kind: { type: 'string' }, path: pathProp },
          required: ['kind', 'path'],
        },
      },
      required: ['connection'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'describe_table',
    title: 'Describe a table',
    description:
      'Columns (type, nullable, primary key, default/identity, allowed values), primary key and foreign keys in both directions of a ' +
      'table or view. With `ddl: true` also the CREATE statement as the database stores it.',
    inputSchema: {
      type: 'object',
      properties: {
        connection: connectionProp,
        path: pathProp,
        kind: { type: 'string', enum: ['table', 'view', 'collection'], description: 'Default: table.' },
        ddl: { type: 'boolean', description: 'Include the CREATE statement.' },
      },
      required: ['connection', 'path'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'run_query',
    title: 'Run a query',
    description:
      'Run a query or a script on a connection, in its language (SQL; Redis: one command per line; MongoDB: shell code such as ' +
      'db.orders.find({ status: "open" }).limit(10)). Commands that only read run right away. Anything that may change data or ' +
      'schema waits for the user to approve it in VS Code, and they may refuse; on a connection whose `approval` is "auto" ' +
      '(list_connections) it runs right away, with nobody checking it first. Returns at most `max_rows` rows per command.',
    inputSchema: {
      type: 'object',
      properties: {
        connection: connectionProp,
        query: { type: 'string', description: 'The query or script.' },
        max_rows: { type: 'integer', minimum: 1, description: `Rows to return per command (default ${DEFAULT_ROWS}; the user sets the maximum).` },
      },
      required: ['connection', 'query'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    name: 'export_query',
    title: 'Export a query to a file',
    description:
      'Run a query and save its WHOLE result to a file on the user\'s machine, without sending the rows back: returns only the path, ' +
      'row count, columns and a short preview (preview_rows). Use it when the result is too big to read here (run_query cuts at max_rows) or when ' +
      'the user wants a file, then work with the file. Formats by extension: ' + EXPORT_EXTENSIONS.join(', ') + ' (.xlsx and .parquet keep ' +
      'column types; text stays text, so leading zeros survive). A relative path is relative to the VS Code workspace folder; a path ' +
      'outside it asks the user. An existing file is only replaced with overwrite: true. Same rules as run_query: reads run, ' +
      'anything that may write asks the user first, unless the connection is in auto mode.',
    inputSchema: {
      type: 'object',
      properties: {
        connection: connectionProp,
        query: { type: 'string', description: 'The query. With several commands, the last one that returns a table is exported.' },
        path: { type: 'string', description: 'Destination file, e.g. reports/sales.csv (relative to the workspace folder) or an absolute path.' },
        overwrite: { type: 'boolean', description: 'Replace the file if it exists (default false).' },
        delimiter: { type: 'string', description: 'CSV only: field separator, one of "," (default), ";", "|" or "\\t" (tab; a .tsv path does the same).' },
        max_rows: { type: 'integer', minimum: 1, description: 'Rows to write at most (default and maximum: the user\'s export limit).' },
        preview_rows: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_PREVIEW_ROWS,
          description: `Rows to show in the answer (default ${PREVIEW_ROWS}). Use 0 when the data is personal or sensitive (names, documents, e-mails, tokens): then no row values come back, only the columns.`,
        },
      },
      required: ['connection', 'query', 'path'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    name: 'explain',
    title: 'Explain a query',
    description: 'Estimated execution plan of ONE SQL command, given without the EXPLAIN keyword or its options. The command is not executed; one that is not a read needs the user\'s approval first, unless the connection is in auto mode.',
    inputSchema: {
      type: 'object',
      properties: { connection: connectionProp, query: { type: 'string', description: 'A single SQL command.' } },
      required: ['connection', 'query'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

export const MCP_INSTRUCTIONS =
  'DBaser gives access to the database connections the user chose to share from VS Code. Start with list_connections, explore ' +
  'with list_objects and describe_table, then query with run_query, or save big results to a file with export_query instead of ' +
  'reading them here. Reads run immediately; every command that may write asks the ' +
  'user in VS Code first, so send writes only when the user asked for them and explain what they do. On a connection whose ' +
  '`approval` is "auto" (list_connections) the user turned that question off and writes run right away: there, follow the rules ' +
  'the user gave you about databases (CLAUDE.md, .claude/rules, AGENTS.md, Copilot instructions or similar); where they say ' +
  'nothing, write only what the task needs, and tell the user what you changed. Only the user can change the mode, in VS Code.';

// ---- conexões ---------------------------------------------------------------------------------------------------------------

const baseOf = (id: string) => (id.includes('#') ? id.slice(0, id.indexOf('#')) : id);

/** A conexão que o agente pediu (id, `id#banco` ou nome), se a pessoa a liberou. */
function resolve(host: McpHost, ref: unknown): { config: ConnectionConfig; factory: DriverFactory } {
  if (typeof ref !== 'string' || ref.trim() === '') throw new McpToolError('Missing `connection`: pass an id or name from list_connections.');
  const wanted = ref.trim();
  const shared = host.shared();
  const byName = shared.filter((c) => c.name === wanted || c.name.toLowerCase() === wanted.toLowerCase());
  if (byName.length > 1) throw new McpToolError(`More than one connection is named "${wanted}": use the id (${byName.map((c) => c.id).join(', ')}).`);
  const base = byName[0] ?? shared.find((c) => c.id === baseOf(wanted));
  if (!base) throw new McpToolError(`Unknown or not shared connection "${wanted}". Call list_connections to see the ones you can use.`);
  const id = byName[0] ? base.id : wanted;
  const config = host.get(id);
  const factory = config && host.factoryFor(config.kind);
  if (!config || !factory) throw new McpToolError(`Connection "${wanted}" is not available.`);
  return { config, factory };
}

const languageOf = (factory: DriverFactory) =>
  factory.language === 'javascript' ? 'MongoDB shell (JavaScript)' : factory.language === 'dbaser-redis' ? 'Redis commands, one per line' : 'SQL';

// ---- formatação ------------------------------------------------------------------------------------------------------------

function cell(value: JsonValue): JsonValue {
  if (typeof value === 'string') return value.length > MAX_CELL_CHARS ? `${value.slice(0, MAX_CELL_CHARS)}…[+${value.length - MAX_CELL_CHARS} chars]` : value;
  if (value !== null && typeof value === 'object') {
    const text = JSON.stringify(value);
    return text.length > MAX_CELL_CHARS ? `${text.slice(0, MAX_CELL_CHARS)}…[+${text.length - MAX_CELL_CHARS} chars]` : value;
  }
  return value;
}

interface ResultOut {
  columns?: Array<{ name: string; type: string }>;
  rows?: JsonValue[][];
  rowCount?: number;
  truncated?: boolean;
  message?: string;
  affected?: number;
  durationMs: number;
}

function resultOut(r: QueryResult): ResultOut {
  if (r.columns.length === 0) return { ...(r.message ? { message: r.message } : {}), ...(r.affected !== undefined ? { affected: r.affected } : {}), durationMs: r.durationMs };
  return { columns: r.columns.map((c) => ({ name: c.name, type: c.type })), rows: r.rows.map((row) => row.map(cell)), rowCount: r.rowCount, truncated: r.truncated, durationMs: r.durationMs };
}

/** JSON da resposta; se passar do tamanho, tira linhas do fim de cada resultado (e avisa) até caber. */
export function fitResponse(payload: { results: ResultOut[] } & Record<string, unknown>, limit = MAX_RESPONSE_CHARS): string {
  let text = JSON.stringify(payload);
  if (text.length <= limit) return text;
  const total = payload.results.reduce((n, r) => n + (r.rows?.length ?? 0), 0);
  let keep = Math.max(0, Math.floor(total * (limit / text.length) * 0.9));
  for (;;) {
    let left = keep;
    const results = payload.results.map((r) => {
      if (!r.rows) return r;
      const rows = r.rows.slice(0, left);
      left -= rows.length;
      return rows.length < r.rows.length ? { ...r, rows, rowCount: rows.length, truncated: true } : r;
    });
    text = JSON.stringify({ ...payload, results, note: `Output cut to ${keep} rows to fit the response; ask for fewer columns or rows.` });
    if (text.length <= limit || keep === 0) return text;
    keep = Math.floor(keep / 2);
  }
}

function ddlText(part: TableDdl, kind: string): string {
  const end = kind === 'mssql' ? '\nGO' : ';';
  const stmt = (s: string) => `${s.replace(/;\s*$/, '')}${end}`;
  const statements = [...(part.before ?? []), ...(part.context ? [part.context] : []), part.create, ...(part.partitions ?? []), ...(part.after ?? []), ...(part.triggers ?? []), ...(part.permissions ?? [])];
  return [...(part.notes ?? []).map((n) => `-- ${n}`), ...statements.map(stmt)].join('\n\n');
}

// ---- ferramentas -----------------------------------------------------------------------------------------------------------

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const stringList = (v: unknown): string[] | undefined => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : undefined);

function canceled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new McpToolError('Canceled by the client.');
}

/** Executa uma ferramenta. Erros esperados (conexão não liberada, recusa da pessoa, erro do banco) voltam com `isError`. */
export async function callMcpTool(host: McpHost, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpToolResult> {
  try {
    switch (name) {
      case 'list_connections':
        return { text: JSON.stringify(listConnections(host)) };
      case 'list_objects':
        return { text: JSON.stringify(await listObjects(host, args)) };
      case 'describe_table':
        return { text: JSON.stringify(await describeTable(host, args)) };
      case 'run_query':
        return { text: await runQuery(host, args, signal) };
      case 'export_query':
        return { text: await exportQuery(host, args, signal) };
      case 'explain':
        return { text: await explain(host, args) };
      default:
        return { text: `Unknown tool "${name}".`, isError: true };
    }
  } catch (e) {
    return { text: errorText(e), isError: true };
  }
}

function listConnections(host: McpHost) {
  const connections = host.shared().flatMap((c) => {
    const factory = host.factoryFor(c.kind);
    return factory ? [{ id: c.id, name: c.name, type: factory.label, language: languageOf(factory), connected: host.connected(c.id), approval: host.autoApprove?.(c.id) ? 'auto' : 'ask' }] : [];
  });
  return connections.length > 0
    ? { connections }
    : { connections, note: 'The user has not shared any connection yet. Ask them to choose connections in VS Code (DBaser: Choose MCP Connections).' };
}

async function listObjects(host: McpHost, args: Record<string, unknown>) {
  const { config } = resolve(host, args.connection);
  let parent: NodeRef | undefined;
  if (args.parent !== undefined) {
    const p = args.parent as { kind?: unknown; path?: unknown };
    const path = stringList(p?.path);
    if (typeof p?.kind !== 'string' || !path) throw new McpToolError('`parent` must be { kind, path } as list_objects returned it.');
    parent = { kind: p.kind as NodeKind, path };
  }
  const nodes = await host.session(config.id, (driver) => driver.children(parent));
  return {
    items: nodes.map((n) => ({
      kind: n.ref.kind,
      path: n.ref.path,
      name: n.label,
      ...(n.description ? { detail: n.description } : {}),
      hasChildren: n.hasChildren,
      ...(n.scope ? { connection: `${baseOf(config.id)}#${n.scope}` } : {}),
    })),
  };
}

async function describeTable(host: McpHost, args: Record<string, unknown>) {
  const { config } = resolve(host, args.connection);
  const path = stringList(args.path);
  if (!path || path.length === 0) throw new McpToolError('`path` must be the object path from list_objects.');
  const kind = (typeof args.kind === 'string' ? args.kind : 'table') as NodeKind;
  const ref: NodeRef = { kind, path };
  return host.session(config.id, async (driver) => {
    if (!driver.tableInfo) {
      const children = await driver.children(ref);
      return { path, fields: children.map((c) => ({ name: c.label, ...(c.description ? { detail: c.description } : {}) })) };
    }
    const info = await driver.tableInfo(ref);
    const out: Record<string, unknown> = {
      path: info.path,
      columns: info.columns.map((c) => ({
        name: c.name,
        type: c.type,
        nullable: c.nullable,
        ...(c.primaryKey ? { primaryKey: true } : {}),
        ...(c.auto ? { hasDefault: true } : {}),
        ...(c.generated ? { generated: true } : {}),
        ...(c.values ? { allowedValues: c.values } : {}),
      })),
      primaryKey: info.primaryKey,
      foreignKeys: info.foreignKeys.map((f) => ({ name: f.name, columns: f.columns, references: { path: f.refPath, columns: f.refColumns } })),
      referencedBy: info.incoming.map((f) => ({ name: f.name, path: f.path, columns: f.columns, referencedColumns: f.refColumns })),
    };
    if (args.ddl === true) out.ddl = driver.ddl ? ddlText(await driver.ddl(ref), config.kind) : 'This database type does not provide DDL here.';
    return out;
  });
}

/**
 * Executa um script do agente na sessão do MCP com as regras de sempre: o que não é leitura (ou roda dentro de uma transação que o
 * agente deixou aberta) espera a pessoa aprovar, ou roda direto no modo automático (`auto`); leituras rodam no modo só leitura do banco
 * (de transação ou de sessão), também no automático; tudo vai para o histórico.
 */
async function executeScript(host: McpHost, config: ConnectionConfig, factory: DriverFactory, query: string, maxRows: number, signal?: AbortSignal): Promise<{ reads: boolean; auto: boolean; results: QueryResult[] }> {
  canceled(signal);
  return host.session(config.id, async (driver) => {
    const statements = splitStatements(query, driver.splitOptions).map((s) => s.text);
    if (statements.length === 0) throw new McpToolError('There is no command to run.');
    const inTransaction = hasTransaction(driver);
    const reads = !inTransaction && !!factory.isReadOnly && statements.every((s) => factory.isReadOnly!(s));
    // conferido aqui, na vez do comando: se a pessoa desligou o modo enquanto ele esperava a sessão, ele volta a pedir aprovação
    const auto = !reads && host.autoApprove?.(config.id) === true;
    if (!reads && !auto) {
      const ok = await host.confirm(config, statements, inTransaction ? { openTransaction: true } : undefined);
      if (!ok) throw new McpToolError(`The user did not approve running this on "${config.name}". Nothing was executed.`);
      canceled(signal);
    }
    const guard = factory.readOnlySession;
    const started = Date.now();
    const results: QueryResult[] = [];
    let attempted = 0;
    const record = (ok: boolean, error?: string) => {
      const last = results[results.length - 1];
      host.onRun?.({ connectionId: config.id, text: query, ok, durationMs: Date.now() - started, write: !reads, ...(auto ? { auto } : {}), ...(last && last.columns.length > 0 ? { rows: last.rowCount } : {}), ...(error ? { error } : {}) });
    };
    const run = async () => {
      for (const [i, statement] of statements.entries()) {
        canceled(signal);
        attempted = i + 1;
        let stopping: Promise<unknown> | undefined;
        const stop = () => void (stopping = driver.cancel?.().catch(() => undefined));
        signal?.addEventListener('abort', stop);
        try {
          results.push(await driver.execute(statement, { maxRows }));
        } catch (e) {
          throw new McpToolError(statements.length > 1 ? `Command ${i + 1} of ${statements.length}: ${errorText(e)}` : errorText(e));
        } finally {
          signal?.removeEventListener('abort', stop);
          await stopping; // ele pode ir por outra conexão: sem esperar, cancelaria o comando seguinte desta sessão
        }
      }
    };
    try {
      if (guard) await driver.execute(reads ? guard.on : guard.off);
      await (reads && driver.readOnlyTransaction ? driver.readOnlyTransaction(run) : run());
    } catch (e) {
      record(false, errorText(e));
      throw e;
    } finally {
      // depois de uma escrita aprovada a sessão volta a só ler (se falhar aqui, a próxima leitura liga de novo antes de rodar)
      if (guard && !reads) await driver.execute(guard.on).catch(() => undefined);
      // o script aprovado deixou uma transação aberta (ou fechou a que havia)? Conta só o que chegou a rodar.
      if (!reads && isSql(factory)) {
        if (transactionOpenAfter(config.kind, statements.slice(0, attempted), inTransaction)) openTransactions.add(driver);
        else openTransactions.delete(driver);
      }
    }
    record(true);
    return { reads, auto, results };
  });
}

/** Como um comando que não é só leitura pôde rodar (vai na resposta). */
const approvalOut = (run: { reads: boolean; auto: boolean }) => (run.reads ? {} : run.auto ? { autoMode: true } : { approvedByUser: true });

const intArg = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : undefined);

async function runQuery(host: McpHost, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
  const { config, factory } = resolve(host, args.connection);
  if (typeof args.query !== 'string' || args.query.trim() === '') throw new McpToolError('Missing `query`.');
  const ceiling = Math.max(1, host.maxRows());
  const maxRows = Math.min(Math.max(1, intArg(args.max_rows) ?? DEFAULT_ROWS), ceiling);
  const { results, ...run } = await executeScript(host, config, factory, args.query, maxRows, signal);
  const cut = results.some((r) => r.truncated);
  return fitResponse({
    ...approvalOut(run),
    results: results.map(resultOut),
    ...(cut && host.export ? { hint: 'A result was cut at max_rows. To get every row without reading it here, save it with export_query and work with the file.' } : {}),
  });
}

async function exportQuery(host: McpHost, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
  const files = host.export;
  if (!files) throw new McpToolError('Exporting to files is not available here.');
  const { config, factory } = resolve(host, args.connection);
  if (typeof args.query !== 'string' || args.query.trim() === '') throw new McpToolError('Missing `query`.');
  if (typeof args.path !== 'string') throw new McpToolError('Missing `path`.');
  const delimiter = args.delimiter === undefined ? ',' : args.delimiter === '\\t' ? '\t' : args.delimiter;
  if (typeof delimiter !== 'string' || ![',', ';', '|', '\t'].includes(delimiter)) throw new McpToolError('`delimiter` must be one of , ; | \\t');
  // valor inválido é recusado, e não trocado pelo padrão: quem mandou "0" queria esconder os dados, não ver 3 linhas
  const previewRows = args.preview_rows === undefined ? PREVIEW_ROWS : intArg(args.preview_rows);
  if (previewRows === undefined || previewRows < 0) throw new McpToolError(`\`preview_rows\` must be an integer from 0 to ${MAX_PREVIEW_ROWS}. Nothing was executed.`);
  let target;
  try {
    target = resolveExportTarget(args.path, files.roots());
  } catch (e) {
    throw new McpToolError(errorText(e));
  }
  if (target.exists && args.overwrite !== true) throw new McpToolError(`${target.path} already exists. Pass overwrite: true to replace it, or choose another path.`);
  // fora do workspace a pessoa confirma antes de a consulta rodar
  if (!target.inside && !(await files.confirmOutside(target.path, target.exists))) {
    throw new McpToolError(`The user did not approve saving ${target.path} (outside the workspace). Nothing was executed.`);
  }
  const ceiling = Math.max(1, files.maxRows());
  const maxRows = Math.min(Math.max(1, intArg(args.max_rows) ?? ceiling), ceiling);
  const started = Date.now();
  const { results, ...run } = await executeScript(host, config, factory, args.query, maxRows, signal);
  const table = [...results].reverse().find((r) => r.columns.length > 0);
  if (!table) throw new McpToolError('The query returned no table to export.');
  canceled(signal);
  let bytes: number;
  try {
    bytes = await writeResultFile({ columns: table.columns, rows: table.rows }, target.format, target.path, { delimiter });
  } catch (e) {
    throw new McpToolError(`Could not write ${target.path}: ${errorText(e)}`);
  }
  return JSON.stringify({
    ...approvalOut(run),
    path: target.path,
    format: target.format,
    ...(target.format === 'csv' ? { delimiter } : {}),
    rows: table.rowCount,
    truncated: table.truncated,
    ...(table.truncated ? { note: `The query has more than ${maxRows} rows; only the first ${maxRows} were written (max_rows, or the user's limit dbaser.exportMaxRows).` } : {}),
    columns: table.columns.map((c) => ({ name: c.name, type: c.type })),
    ...(previewRows > 0 ? { preview: table.rows.slice(0, Math.min(previewRows, MAX_PREVIEW_ROWS)).map((row) => row.map(cell)) } : {}),
    bytes,
    durationMs: Date.now() - started,
  });
}

async function explain(host: McpHost, args: Record<string, unknown>): Promise<string> {
  const { config, factory } = resolve(host, args.connection);
  if (typeof args.query !== 'string' || args.query.trim() === '') throw new McpToolError('Missing `query`.');
  const query = args.query;
  return host.session(config.id, async (driver) => {
    if (!driver.explain) throw new McpToolError(`${factory.label} has no execution plan.`);
    const statements = splitStatements(query, driver.splitOptions);
    if (statements.length !== 1) throw new McpToolError('Send exactly one command.');
    const statement = statements[0]!.text;
    // os drivers montam `EXPLAIN <comando>`: um comando que comece com opções do EXPLAIN (`ANALYZE DELETE…`, `(ANALYZE) …`) viraria
    // um EXPLAIN ANALYZE, que EXECUTA (no DuckDB, sem modo só leitura de sessão, apagaria de verdade)
    const first = tokenize(statement, tokenOptionsFor(config.kind)).find((t) => t.kind !== 'comment');
    if (!first || first.value === '(' || (first.kind === 'word' && EXPLAIN_OPTIONS.has(first.value.toUpperCase()))) {
      throw new McpToolError('Send the bare command, without EXPLAIN or its options: the plan is always estimated, nothing runs.');
    }
    // mesma regra do run_query: o que não é leitura (ou roda dentro de uma transação do agente) pede a pessoa antes, fora do modo automático
    const inTransaction = hasTransaction(driver);
    if ((inTransaction || !factory.isReadOnly?.(statement)) && !host.autoApprove?.(config.id) && !(await host.confirm(config, [statement], inTransaction ? { openTransaction: true } : undefined))) {
      throw new McpToolError(`The user did not approve explaining this on "${config.name}".`);
    }
    if (factory.readOnlySession) await driver.execute(factory.readOnlySession.on);
    const plan = () => driver.explain!(statement, { analyze: false });
    return driver.readOnlyTransaction ? driver.readOnlyTransaction(plan) : plan();
  });
}
