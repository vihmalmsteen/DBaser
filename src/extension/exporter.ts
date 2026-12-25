import { basename } from 'node:path';
import * as vscode from 'vscode';
import { sqliteDialect } from '../core/dialects';
import { applyView, writeExport, type ExportData } from '../core/exportFile';
import { num, t, tn } from '../core/i18n';
import { formatRows, isRowFormat, ROW_FORMAT_EXT, ROW_FORMAT_LABEL, singleTable, writeRowFormat, type FormatOptions } from '../core/rowFormats';
import { buildSelect } from '../core/table';
import type { Column, JsonValue, SqlDialect } from '../core/types';
import { isFileFormat, type FileFormat, type RowsRequest } from './gridMessages';
import type { QueryRunner } from './runner';
import type { PanelMessage } from './resultsView';
import type { TableTab } from './tableView';

const FORMATS: { label: string; description: string; format: FileFormat }[] = [
  { label: 'CSV', description: t('comma-separated text (separator and BOM in the settings)'), format: 'csv' },
  { label: 'Excel', description: t('.xlsx, with numbers and dates kept as such'), format: 'xlsx' },
  { label: 'Parquet', description: t('columnar, with the types preserved'), format: 'parquet' },
  { label: 'JSON', description: t('list of objects, indented'), format: 'json' },
  { label: t('Compact JSON'), description: t('list of objects on a single line'), format: 'jsonCompact' },
  { label: 'Markdown', description: t('.md table'), format: 'markdown' },
  { label: 'HTML', description: t('a <table> element'), format: 'html' },
  { label: t('Styled HTML'), description: t('with the styles inlined (pastes into email and documents)'), format: 'htmlStyled' },
  { label: 'XML', description: t('one element per column'), format: 'xml' },
  { label: 'SQL INSERT', description: t('one INSERT per row'), format: 'sqlInsert' },
  { label: 'SQL IN', description: t('the condition column IN (...)'), format: 'sqlIn' },
];

const labelOf = (f: FileFormat): string => (f === 'xlsx' ? 'Excel' : f === 'parquet' ? 'Parquet' : ROW_FORMAT_LABEL[f]);
const extOf = (f: FileFormat): string => (f === 'xlsx' || f === 'parquet' ? f : ROW_FORMAT_EXT[f]);

const onlyFiltered = (shown: number, loaded: number): string =>
  t('Only the rows that pass the column filters were exported: {0} of {1}.', num(shown), num(loaded));

/** De onde vêm as linhas: o nome para o arquivo e o que o SQL precisa (banco e tabela). */
interface Source {
  title: string;
  dialect?: SqlDialect;
  /** Tabela de origem, quando se sabe (aba de dados; consulta de uma tabela só). */
  path?: string[];
}

/**
 * De onde o Exporter lê "o resultado que está na tela": o painel de resultados (`ResultsView`) ou a saída de uma célula de notebook.
 * Só leitura: último resultado mostrado, de que conexão/comando ele veio e a ordem de colunas/linhas que a grade informou.
 */
export interface ResultSurface {
  last?: PanelMessage;
  source?: { connectionId: string; sql: string };
  gridView?: unknown;
}

/** Exporta e copia: o resultado do painel (ou de uma saída de notebook), o conteúdo de uma aba de dados, ou só as linhas que o usuário escolheu na grade. */
export class Exporter {
  /** O último nome de tabela digitado para um SQL INSERT (volta como sugestão da próxima vez). */
  private typedTable = '';

  constructor(private readonly runner: QueryRunner, private readonly results: ResultSurface) {}

  /** `view`: a ordem das colunas e das linhas na tela (quando vem do botão); sem ela usa a última que a webview informou. `format`: já escolhido no menu. */
  async exportPanel(view?: unknown, format?: FileFormat, surface: ResultSurface = this.results): Promise<void> {
    view ??= surface.gridView;
    const last = surface.last;
    if (last?.type !== 'result' || last.result.columns.length === 0) {
      void vscode.window.showInformationMessage(t('There is no result to export. Run a query that returns rows.'));
      return;
    }
    const { result } = last;
    let data = applyView({ columns: result.columns, rows: result.rows }, view); // do jeito que está na tela
    const filtered = data.rows.length < result.rows.length; // os filtros das colunas escondem linhas
    let note: string | undefined;
    const origin = surface.source;
    // Resultado cortado no limite de linhas: exportar só o que veio seria surpresa. Se o comando só lê, oferece repeti-lo sem o corte.
    if (result.truncated && origin && this.runner.canRepeat(origin.connectionId, origin.sql)) {
      const max = Math.max(1, vscode.workspace.getConfiguration('dbaser').get<number>('exportMaxRows', 1_000_000));
      const pick = await vscode.window.showQuickPick(
        [
          filtered
            ? { label: t('Only the rows on the screen'), description: tn('{1} row, with the column filters', '{1} rows, with the column filters', data.rows.length, num(data.rows.length)), all: false }
            : { label: t('Only the loaded rows'), description: t('{0} (the result limit), in screen order', num(result.rowCount)), all: false },
          {
            label: t('All rows'),
            description: filtered ? t('repeats the query, without the column filters and in the original order (up to {0})', num(max)) : t('repeats the query, in the original order (up to {0})', num(max)),
            all: true,
          },
        ],
        { title: t('Export: what?'), placeHolder: t('The result was cut at the row limit') },
      );
      if (!pick) return;
      if (pick.all) {
        const res = await this.readAll(origin.connectionId, origin.sql, max, last.title);
        if (!res) return;
        // da tela, só a ordem das colunas: a ordenação e os filtros valem para as linhas que estavam carregadas
        data = applyView({ columns: res.columns, rows: res.rows }, { order: (view as { order?: number[] } | undefined)?.order });
        if (res.truncated) note = t('The query has more than {0} rows; only the first ones were exported (setting dbaser.exportMaxRows).', num(max));
        await this.save(data, await this.panelSource(surface), note, format);
        return;
      }
    }
    if (filtered) note = onlyFiltered(data.rows.length, result.rows.length);
    else if (result.truncated) note = t('The result was limited to {0} rows (setting dbaser.maxRows); only those were exported.', num(result.rowCount));
    await this.save(data, await this.panelSource(surface), note, format);
  }

  /** Repete `sql` lendo até `max` linhas (com `truncated` se havia mais). `undefined` se falhou ou a pessoa cancelou. */
  private async readAll(connectionId: string, sql: string, max: number, title: string): Promise<{ columns: Column[]; rows: JsonValue[][]; truncated: boolean } | undefined> {
    const res = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: t('Reading {0}…', title), cancellable: true },
      async (_p, token) => {
        token.onCancellationRequested(() => void this.runner.cancel());
        return this.runner.exclusive(connectionId, (d) => d.execute(sql, { maxRows: max + 1 })).catch((e) => {
          void vscode.window.showErrorMessage(t('Could not read the rows: {0}', e instanceof Error ? e.message : e));
          return undefined;
        });
      },
    );
    if (!res) return undefined;
    const truncated = res.rows.length > max;
    return { columns: res.columns, rows: truncated ? res.rows.slice(0, max) : res.rows, truncated };
  }

  async exportTab(tab: TableTab, view?: unknown, format?: FileFormat): Promise<void> {
    const page = tab.lastMessage;
    if (!page || !tab.info || !tab.dialect) return;
    const cfg = vscode.workspace.getConfiguration('dbaser');
    const max = Math.max(1, cfg.get<number>('exportMaxRows', 1_000_000));
    let data = applyView({ columns: page.result.columns, rows: page.result.rows }, view); // a página, do jeito que está na tela
    const filtered = data.rows.length < page.result.rows.length;
    const scope = await vscode.window.showQuickPick(
      [
        {
          label: t('Current page'),
          description: filtered
            ? tn('{1} row, with the column filters', '{1} rows, with the column filters', data.rows.length, num(data.rows.length))
            : tn('{1} row', '{1} rows', page.result.rowCount, num(page.result.rowCount)),
          all: false,
        },
        {
          label: t('All rows'),
          description: filtered ? t('with the filter above the grid and the current order, without the column filters (up to {0})', num(max)) : t('with the current filter and order (up to {0})', num(max)),
          all: true,
        },
      ],
      { title: t('Export: what?'), placeHolder: tab.title },
    );
    if (!scope) return;

    let note = filtered && !scope.all ? onlyFiltered(data.rows.length, page.result.rows.length) : undefined;
    if (scope.all) {
      const sql = buildSelect(tab.info, { filter: tab.state.filter, sort: tab.state.sort, page: 0, pageSize: max }, tab.dialect);
      const res = await this.readAll(tab.connectionId, sql, max, tab.title);
      if (!res) return;
      // a aba ordena no servidor: da tela só a ordem das colunas
      data = applyView({ columns: res.columns, rows: res.rows }, { order: (view as { order?: number[] } | undefined)?.order });
      if (res.truncated) note = t('The table has more than {0} rows; only the first ones were exported (setting dbaser.exportMaxRows).', num(max));
    }
    await this.save(data, this.tabSource(tab), note, format);
  }

  /** Copiar/exportar linhas que a grade do painel de resultados mandou (já na ordem da tela). Devolve se algo foi copiado. */
  async panelRows(request: RowsRequest, surface: ResultSurface = this.results): Promise<boolean> {
    return this.rows(await this.panelSource(surface), request);
  }

  async tabRows(tab: TableTab, request: RowsRequest): Promise<boolean> {
    return this.rows(this.tabSource(tab), request);
  }

  private async rows(source: Source, request: RowsRequest): Promise<boolean> {
    if (request.action !== 'export') return this.copy(source, request);
    await this.save(request.data, source, undefined, request.format);
    return false;
  }

  private tabSource(tab: TableTab): Source {
    return { title: tab.title, ...(tab.dialect ? { dialect: tab.dialect } : {}), ...(tab.info ? { path: tab.info.path } : {}) };
  }

  private async panelSource(surface: ResultSurface): Promise<Source> {
    const title = surface.last?.title ?? t('result');
    const origin = surface.source;
    if (!origin) return { title };
    const dialect = await this.runner.dialectOf(origin.connectionId);
    const path = singleTable(origin.sql);
    return { title, ...(dialect ? { dialect } : {}), ...(path ? { path } : {}) };
  }

  /** Nome da tabela para o SQL INSERT, já citado. Sem origem conhecida pergunta ao usuário; `null` = ele desistiu. */
  private async tableName(source: Source): Promise<string | null> {
    let path = source.path;
    if (!path) {
      const typed = await vscode.window.showInputBox({
        title: t('SQL INSERT: which table?'),
        prompt: t('Could not tell which table these rows come from. Type the name (schema.table).'),
        value: this.typedTable,
        ignoreFocusOut: true,
        validateInput: (text) => (text.trim() ? undefined : t('Type the table name.')),
      });
      if (typed === undefined) return null;
      this.typedTable = typed.trim();
      path = typed.split('.').map((p) => p.trim().replace(/^["`[]|["`\]]$/g, '')).filter(Boolean);
    }
    return (source.dialect ?? sqliteDialect).table(path);
  }

  private async formatOptions(source: Source, format: FileFormat): Promise<FormatOptions | null> {
    const options: FormatOptions = { delimiter: vscode.workspace.getConfiguration('dbaser').get<string>('csv.delimiter', ',') };
    if (source.dialect) options.dialect = source.dialect;
    if (format === 'sqlInsert') {
      const table = await this.tableName(source);
      if (table === null) return null;
      options.table = table;
    }
    return options;
  }

  private async copy(source: Source, request: RowsRequest): Promise<boolean> {
    const { format, data } = request;
    if (!isRowFormat(format)) return false;
    const options = await this.formatOptions(source, format);
    if (!options) return false;
    await vscode.env.clipboard.writeText(formatRows(data, format, options));
    const what =
      request.scope === 'cells' && data.rows.length * data.columns.length === 1
        ? t('1 cell')
        : `${tn('{1} row', '{1} rows', data.rows.length, num(data.rows.length))} × ${tn('{0} column', '{0} columns', data.columns.length)}`;
    const table = format === 'sqlInsert' && options.table ? ` ${t('into {0}', options.table)}` : '';
    vscode.window.setStatusBarMessage(t('$(check) DBaser: {0} copied as {1}{2}', what, ROW_FORMAT_LABEL[format], table), 5000);
    return true;
  }

  private async save(data: ExportData, source: Source, note?: string, preset?: FileFormat): Promise<void> {
    const pick = isFileFormat(preset)
      ? FORMATS.find((f) => f.format === preset)
      : await vscode.window.showQuickPick(FORMATS, { title: tn('Export {1} row', 'Export {1} rows', data.rows.length, num(data.rows.length)), placeHolder: t('Format') });
    if (!pick) return;
    const format = pick.format;
    const options = await this.formatOptions(source, format);
    if (!options) return;
    const base = source.title.replace(/[^\p{L}\p{N}_.-]+/gu, '_').replace(/^_+|_+$/g, '') || t('result');
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(process.env.USERPROFILE ?? process.env.HOME ?? '.');
    const target = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.joinPath(folder, `${base}.${extOf(format)}`),
      filters: { [labelOf(format)]: [extOf(format)] },
      title: t('Export as {0}', labelOf(format)),
    });
    if (!target) return;
    const cfg = vscode.workspace.getConfiguration('dbaser');
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('Writing {0}…', basename(target.fsPath)) }, async () => {
        if (format === 'xlsx' || format === 'parquet' || format === 'csv') {
          await writeExport(data, format, target.fsPath, { delimiter: cfg.get<string>('csv.delimiter', ','), bom: cfg.get<boolean>('csv.bom', true) });
        } else {
          await writeRowFormat(data, format, target.fsPath, options);
        }
      });
    } catch (e) {
      void vscode.window.showErrorMessage(t('Export failed: {0}', e instanceof Error ? e.message : e));
      return;
    }
    const openLabel = t('Open');
    const showLabel = t('Show in folder');
    const open = format !== 'xlsx' && format !== 'parquet' ? openLabel : undefined;
    const choice = await vscode.window.showInformationMessage(
      `${tn('{1} row exported to {2}.', '{1} rows exported to {2}.', data.rows.length, num(data.rows.length), basename(target.fsPath))}${note ? `\n${note}` : ''}`,
      ...(open ? [open] : []),
      showLabel,
    );
    if (choice === openLabel) await vscode.commands.executeCommand('vscode.open', target);
    else if (choice === showLabel) await vscode.commands.executeCommand('revealFileInOS', target);
  }
}
