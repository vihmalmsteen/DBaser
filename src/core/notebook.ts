import { ELEMENT_ID, parseCharts, type ChartConfig } from './charts';
import type { JsonValue, QueryResult } from './types';
import { t, tn } from './i18n';
import { typeFamily } from './table';

// ---------------------------------------------------------------------------------------------------------------------
// Notebooks: arquivo `.dbnb` (JSON) com células SQL e de texto (markdown), e a renderização do resultado de uma célula.
// Sem `vscode`: o formato e o HTML são testados em Node puro; a ponte com a API de notebooks do VS Code fica na extensão.
// ---------------------------------------------------------------------------------------------------------------------

export type CellType = 'code' | 'markdown';

/** Uma conexão salva (o id vale nesta máquina; o nome ajuda a achá-la em outra). */
export interface SavedConnection {
  id: string;
  name: string;
}

/** Onde uma célula SQL roda: uma conexão salva ou `local` (o DuckDB em memória do notebook, onde os nós do pipeline viram tabelas). */
export type CellConnection = SavedConnection | 'local';

export interface NotebookCell {
  type: CellType;
  /**
   * Identifica a célula mesmo que ela mude de lugar, de nome ou de texto (é para ele que um painel aponta). Só existe em célula que
   * precisa: a que tem (ou teve) gráfico e a que foi posta num painel.
   */
  id?: string;
  /** Linguagem da célula de código: `sql` (padrão), `javascript` (MongoDB), `dbaser-redis`, `python` ou `dbaser-write` (gravação). */
  language: string;
  source: string;
  /** Nome do nó no pipeline: o resultado da célula fica disponível por ele nas células `local` e Python seguintes. */
  name?: string;
  /** Conexão desta célula; ausente = a do notebook. Não vale para células Python. */
  connection?: CellConnection;
  /** Os gráficos feitos com o resultado da célula. */
  charts?: ChartConfig[];
}

export interface NotebookFile {
  /** Conexão padrão das células (o "kernel" escolhido); `local` = o DuckDB do notebook. */
  connection?: CellConnection;
  cells: NotebookCell[];
}

/**
 * Versão 2: nomes de nó, conexão por célula, células Python e o kernel `local`. Um arquivo que não usa nada disso continua sendo
 * gravado como versão 1, para as versões antigas do DBaser seguirem abrindo; um que usa sai como 2, e elas recusam ("atualize o
 * DBaser") em vez de transformar a célula Python em SQL e perder a conexão de cada célula ao salvar.
 * Versão 3: gráficos (e o id da célula). Pelo mesmo motivo, só sai como 3 o arquivo que tem algum.
 */
const VERSION = 3;
const LANGUAGES = new Set(['sql', 'javascript', 'dbaser-redis', 'python', 'dbaser-write']);

/** Nome de nó aceito: identificador simples, que serve sem aspas no SQL e como variável no Python. */
export const NODE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

function parseConnection(raw: unknown): CellConnection | undefined {
  if (raw === 'local') return 'local';
  if (typeof raw !== 'object' || raw === null) return undefined;
  const c = raw as { id?: unknown; name?: unknown };
  return typeof c.id === 'string' ? { id: c.id, name: typeof c.name === 'string' ? c.name : '' } : undefined;
}

/** O arquivo usa algo que só a versão 2 entende? */
export function needsV2(file: NotebookFile): boolean {
  return file.connection === 'local' || file.cells.some((c) => c.language === 'python' || c.language === 'dbaser-write' || c.name !== undefined || c.connection !== undefined);
}

/** O arquivo usa algo que só a versão 3 entende? */
export function needsV3(file: NotebookFile): boolean {
  return file.cells.some((c) => c.id !== undefined || (c.charts?.length ?? 0) > 0);
}

export const emptyNotebook = (): NotebookFile => ({ cells: [{ type: 'code', language: 'sql', source: '' }] });

/** Lê o conteúdo de um `.dbnb`. Arquivo vazio vira um notebook novo; JSON inválido ou de outro formato é erro com explicação. */
export function parseNotebook(text: string): NotebookFile {
  if (text.trim() === '') return emptyNotebook();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(t('The notebook file is not valid JSON ({0}).', e instanceof Error ? e.message : e));
  }
  if (typeof raw !== 'object' || raw === null || (raw as { dbaser?: unknown }).dbaser === undefined) {
    throw new Error(t('This file is not a DBaser notebook (the "dbaser" field is missing).'));
  }
  const obj = raw as { dbaser: unknown; connection?: unknown; cells?: unknown };
  if (typeof obj.dbaser !== 'number' || obj.dbaser > VERSION) throw new Error(t('Unsupported notebook version ({0}): update DBaser.', String(obj.dbaser)));
  const cells: NotebookCell[] = [];
  const names = new Set<string>();
  const ids = new Set<string>();
  for (const [i, c] of (Array.isArray(obj.cells) ? obj.cells : []).entries()) {
    if (typeof c !== 'object' || c === null) throw new Error(t('Cell {0} is invalid.', i + 1));
    const cell = c as { type?: unknown; id?: unknown; language?: unknown; source?: unknown; name?: unknown; connection?: unknown; charts?: unknown };
    const source = Array.isArray(cell.source) ? cell.source.join('') : typeof cell.source === 'string' ? cell.source : '';
    // id inválido ou repetido (célula copiada à mão no arquivo) some
    const id = typeof cell.id === 'string' && ELEMENT_ID.test(cell.id) && !ids.has(cell.id) ? cell.id : undefined;
    if (id) ids.add(id);
    if (cell.type === 'markdown') {
      cells.push({ type: 'markdown', language: 'markdown', ...(id ? { id } : {}), source });
      continue;
    }
    const language = typeof cell.language === 'string' && LANGUAGES.has(cell.language) ? cell.language : 'sql';
    // nome inválido ou repetido (arquivo editado à mão) some: a célula ganha um nome novo quando executar
    const name = typeof cell.name === 'string' && NODE_NAME.test(cell.name) && !names.has(cell.name.toLowerCase()) ? cell.name : undefined;
    if (name) names.add(name.toLowerCase());
    const connection = language === 'python' ? undefined : parseConnection(cell.connection);
    const charts = parseCharts(cell.charts);
    cells.push({ type: 'code', language, ...(id ? { id } : {}), source, ...(name ? { name } : {}), ...(connection ? { connection } : {}), ...(charts.length > 0 ? { charts } : {}) });
  }
  const connection = parseConnection(obj.connection);
  return { ...(connection ? { connection } : {}), cells: cells.length > 0 ? cells : emptyNotebook().cells };
}

/** Texto do arquivo: JSON legível (uma célula por bloco), sem saídas (os resultados são refeitos ao executar). */
export function serializeNotebook(file: NotebookFile): string {
  return (
    JSON.stringify(
      {
        dbaser: needsV3(file) ? VERSION : needsV2(file) ? 2 : 1,
        ...(file.connection ? { connection: file.connection } : {}),
        cells: file.cells.map((c) =>
          c.type === 'markdown'
            ? { type: 'markdown', ...(c.id ? { id: c.id } : {}), source: c.source }
            : {
                type: 'code',
                ...(c.id ? { id: c.id } : {}),
                language: c.language,
                ...(c.name ? { name: c.name } : {}),
                ...(c.connection && c.language !== 'python' ? { connection: c.connection } : {}),
                source: c.source,
                ...(c.charts && c.charts.length > 0 ? { charts: c.charts } : {}),
              },
        ),
      },
      null,
      2,
    ) + '\n'
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Saída de uma célula
// ---------------------------------------------------------------------------------------------------------------------

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const CELL_MAX = 500;

function cellHtml(v: JsonValue, numeric: boolean): string {
  if (v === null) return '<td style="color:var(--vscode-disabledForeground);font-style:italic">NULL</td>';
  const text = typeof v === 'object' ? JSON.stringify(v) : String(v);
  const shown = text.length > CELL_MAX ? `${text.slice(0, CELL_MAX)}…` : text;
  const style = numeric ? ' style="text-align:right;font-variant-numeric:tabular-nums"' : '';
  return `<td${style}${shown !== text ? ` title="${escapeHtml(text.slice(0, 2000))}"` : ''}>${escapeHtml(shown)}</td>`;
}

const TABLE_STYLE =
  'border-collapse:collapse;font-family:var(--vscode-editor-font-family);font-size:var(--vscode-editor-font-size,12px)';
const CSS = `<style>
.dbaser-nb th,.dbaser-nb td{border:1px solid var(--vscode-panel-border,#8884);padding:2px 8px;white-space:pre;max-width:480px;overflow:hidden;text-overflow:ellipsis}
.dbaser-nb th{position:sticky;top:0;background:var(--vscode-editorWidget-background,#8882);text-align:left}
.dbaser-nb tr:nth-child(even) td{background:var(--vscode-list-hoverBackground,#8881)}
.dbaser-nb .foot{opacity:.75;margin-top:4px;font-family:var(--vscode-font-family)}
</style>`;

/** O resultado de um comando como tabela HTML (até `maxRows` linhas) com rodapé de contagem e tempo. */
export function resultToHtml(result: QueryResult, options: { maxRows?: number } = {}): string {
  const maxRows = options.maxRows ?? 200;
  const foot = (extra: string) => `<div class="foot">${escapeHtml(extra)}</div>`;
  if (result.columns.length === 0) return `${CSS}<div class="dbaser-nb">${foot(`${result.message ?? t('Command executed.')} · ${result.durationMs} ms`)}</div>`;
  const numeric = result.columns.map((c) => ['int', 'decimal', 'float'].includes(typeFamily(c.type)));
  const head = result.columns.map((c, i) => `<th title="${escapeHtml(c.type)}"${numeric[i] ? ' style="text-align:right"' : ''}>${escapeHtml(c.name)}</th>`).join('');
  const shown = result.rows.slice(0, maxRows);
  const body = shown.map((r) => `<tr>${result.columns.map((_, i) => cellHtml(r[i] ?? null, numeric[i]!)).join('')}</tr>`).join('');
  const more = result.rows.length > shown.length ? ` · ${t('showing {0} of {1}', shown.length, result.rows.length)}` : '';
  const cut = result.truncated ? ` · ${t('result cut at the connection row limit (dbaser.maxRows)')}` : '';
  return `${CSS}<div class="dbaser-nb"><table style="${TABLE_STYLE}"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>${foot(`${tn('{0} row', '{0} rows', result.rowCount)} · ${result.durationMs} ms${more}${cut}`)}</div>`;
}

/** Versão em texto (a saída "alternativa" de uma célula, para copiar): colunas separadas por tabulação. */
export function resultToText(result: QueryResult, maxRows = 200): string {
  if (result.columns.length === 0) return result.message ?? t('Command executed.');
  const cell = (v: JsonValue | undefined) => (v === null || v === undefined ? 'NULL' : typeof v === 'object' ? JSON.stringify(v) : String(v)).replace(/[\t\r\n]+/g, ' ');
  return [result.columns.map((c) => c.name).join('\t'), ...result.rows.slice(0, maxRows).map((r) => result.columns.map((_, i) => cell(r[i])).join('\t'))].join('\n');
}
