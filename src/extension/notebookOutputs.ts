import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { tn, webviewI18nData } from '../core/i18n';
import { parseCharts, type ChartConfig } from '../core/charts';
import type { ResultEdit, ResultRelations } from '../core/resultEdit';
import type { RowLimit } from '../core/rowLimit';
import type { NodeRef, QueryResult } from '../core/types';
import type { ConnectionManager } from '../core/connections';
import type { Exporter, ResultSurface } from './exporter';
import { gridPrefs, notebookPageSize, parseRowsRequest, setGridPref, type FileFormat } from './gridMessages';
import { mapPrefs, type MapStreets } from './mapTiles';
import { applyResultChanges, describeEdit } from './resultEdit';
import type { PanelMessage } from './resultsView';
import { GridRelations, type FilterFn } from './relations';
import { limitOf, type LimitTarget, type QueryLimit } from './rowLimit';
import type { QueryRunner } from './runner';

/** O tipo MIME da saída de resultado de uma célula (o renderizador de `out/notebookRenderer.js` desenha a grade). */
export const RESULT_MIME = 'application/x-dbaser-result';
/** O id do renderizador em `package.json` (contributes.notebookRenderer). */
export const RENDERER_ID = 'dbaser-result-renderer';

type ResultMessage = Extract<PanelMessage, { type: 'result' }>;

/**
 * Uma saída de resultado que está num notebook: de onde veio (conexão e comando) e o que a grade mostra, para copiar/exportar do jeito
 * que se vê, gravar as edições e repetir o comando. Faz o papel do painel de resultados (`ResultsView`) para o `Exporter` e o `QueryLimit`.
 */
class OutputSession implements ResultSurface, LimitTarget {
  last?: ResultMessage;
  gridView?: unknown;
  edit?: ResultEdit;
  relations?: ResultRelations;
  /** Espiar o registro referenciado / ir até ele / quem referencia, a partir das chaves estrangeiras das linhas desta saída. */
  readonly navigation: GridRelations;
  /** O editor de notebook onde a saída está (aprendido da primeira mensagem dela): as respostas vão só para ele. */
  editor?: vscode.NotebookEditor;
  /** É o último resultado da célula: a saída que mostra os gráficos dela. */
  chartable = false;
  /** O número da última mudança de gráfico que veio desta saída (volta na resposta, para ela ignorar respostas antigas). */
  chartRev = 0;
  /** Células Python: quantas linhas a tabela tem. A saída só alcança a amostra que veio dela, e repetir a leitura não traz o resto. */
  total?: number;

  constructor(
    readonly key: string,
    readonly source: { connectionId: string; sql: string },
    readonly cellUri: string,
    private readonly outputs: NotebookOutputs,
    openTable: (connectionId: string, ref: NodeRef, filter: FilterFn) => Promise<unknown>,
  ) {
    this.navigation = new GridRelations(
      { runner: outputs.runner, openTable },
      () => (this.relations ? { connectionId: source.connectionId, fks: this.relations.fks, incoming: this.relations.incoming } : undefined),
      (m) => this.notify(m),
    );
  }

  notify(message: Record<string, unknown>): void {
    this.outputs.send(this, message);
  }

  rerun(): Promise<void> {
    return this.outputs.refresh(this, {});
  }
}

/**
 * As saídas de resultado dos notebooks `.dbnb`: cada uma é a mesma grade do painel de resultados (renderizador de notebook), com
 * redimensionar/reordenar colunas, ordenar, buscar, copiar, exportar e editar. A conversa com cada grade vai pelo canal de mensagens do
 * renderizador e leva a `key` da saída; aqui moram o que o painel faz por conta própria (exportar, limite, gravar edições).
 */
export class NotebookOutputs implements vscode.Disposable {
  private readonly messaging = vscode.notebooks.createRendererMessaging(RENDERER_ID);
  private readonly sessions = new Map<string, OutputSession>();
  /** Os placeholders de "executando" que estão na tela: key → endereço da célula (o botão Cancelar da grade manda `cancel` com a key). */
  private readonly runningKeys = new Map<string, string>();
  private readonly disposables: vscode.Disposable[] = [];
  /** A aba aberta (`table` ou o id de um gráfico) em cada célula: vale enquanto o notebook está aberto, também ao executar de novo. */
  private readonly chartViews = new Map<string, string>();
  /** Guarda os gráficos na célula (quem tem a célula é o notebook); a mudança volta por `sendCharts`. */
  onCharts?: (cellUri: string, charts: ChartConfig[], applying: () => void) => Promise<void>;
  /** Ctrl+S dentro de um gráfico: grava o notebook, com as mudanças que ainda estavam a caminho. */
  onSave?: (cellUri: string) => Promise<void>;
  /** O limite de linhas da célula, depois de guardar o que estava a caminho (um gráfico dela pode pedir todas). */
  onLimit?: (cellUri: string) => Promise<RowLimit>;
  /** A célula precisa rodar de novo para trazer todas as linhas: a pessoa decide. */
  onRunAgain?: (cellUri: string) => Promise<void>;

  constructor(
    private readonly manager: ConnectionManager,
    readonly runner: QueryRunner,
    private readonly exporter: Exporter,
    private readonly queryLimit: QueryLimit,
    /** Abre a aba de dados de uma tabela já filtrada ("ir ao registro referenciado", "Abrir na aba" do painel de registro). */
    private readonly openTable: (connectionId: string, ref: NodeRef, filter: FilterFn) => Promise<unknown> = async () => undefined,
    /** O fundo de ruas dos mapas (desligado até a pessoa liberar). */
    readonly streets?: MapStreets,
  ) {
    this.disposables.push(
      this.messaging.onDidReceiveMessage(({ editor, message }) => void this.dispatch(editor, message as Record<string, unknown>)),
      vscode.workspace.onDidCloseNotebookDocument((nb) => {
        this.forgetWhere((s) => s.cellUri.startsWith(nb.uri.toString()));
        for (const cell of nb.getCells()) this.chartViews.delete(cell.document.uri.toString());
      }),
    );
  }

  dispose(): void {
    this.disposables.forEach((d) => d.dispose());
    this.sessions.clear();
  }

  /** Quantas saídas de resultado estão vivas (os testes de integração conferem). */
  get size(): number {
    return this.sessions.size;
  }

  /** A sessão de uma saída (os testes de integração leem o que a grade dela mostra). */
  session(key: string): (ResultSurface & { edit?: ResultEdit }) | undefined {
    return this.sessions.get(key);
  }

  /** A célula vai ser executada de novo (ou apagada): as saídas antigas dela deixam de valer. */
  forgetCell(cell: vscode.NotebookCell): void {
    const uri = cell.document.uri.toString();
    this.forgetWhere((s) => s.cellUri === uri);
    this.stopRunning(cell);
  }

  /** A execução da célula terminou: o placeholder dela já saiu da tela. */
  stopRunning(cell: vscode.NotebookCell): void {
    const uri = cell.document.uri.toString();
    for (const [key, cellUri] of this.runningKeys) if (cellUri === uri) this.runningKeys.delete(key);
  }

  /**
   * O placeholder de `running` (barra animada, tempo decorrido, o comando e o botão Cancelar): a saída da célula enquanto ela executa, para
   * saber que uma consulta longa está rodando. O resultado de verdade o substitui.
   */
  running(args: { cell: vscode.NotebookCell; title: string; startedAt: number; sql?: string; step?: number; of?: number }): vscode.NotebookCellOutputItem {
    const key = randomUUID();
    this.runningKeys.set(key, args.cell.document.uri.toString());
    const message: PanelMessage = {
      type: 'running',
      title: args.title,
      startedAt: args.startedAt,
      ...(args.sql ? { sql: args.sql } : {}),
      ...(args.of && args.of > 1 ? { step: args.step, of: args.of } : {}),
    };
    return vscode.NotebookCellOutputItem.json({ key, i18n: webviewI18nData(), message, pageSize: notebookPageSize() }, RESULT_MIME);
  }

  private forgetWhere(match: (s: OutputSession) => boolean): void {
    for (const [key, s] of this.sessions) if (match(s)) this.sessions.delete(key);
  }

  /**
   * O item de saída (JSON para o renderizador) de um resultado. `edit`/`editNote` vêm de `describeEdit` (consulta de uma tabela só com a
   * chave primária). O idioma e os textos traduzidos vão junto: o renderizador não tem página nem acesso ao catálogo.
   */
  create(args: { cell: vscode.NotebookCell; connectionId: string; title: string; sql: string; result: QueryResult; limit: RowLimit; edit?: ResultEdit; editNote?: string; charts?: readonly ChartConfig[]; relations?: ResultRelations; total?: number }): vscode.NotebookCellOutputItem {
    const key = randomUUID();
    const message: ResultMessage = {
      type: 'result',
      title: args.title,
      result: args.result,
      limit: args.limit,
      ...(args.edit ? { edit: args.edit } : {}),
      ...(args.editNote ? { editNote: args.editNote } : {}),
      ...(args.relations ? { relations: args.relations } : {}),
      // comando que não devolve tabela: a grade mostra a mensagem de sucesso e, embaixo, o comando executado
      ...(args.result.columns.length === 0 ? { sql: args.sql } : {}),
    };
    const session = new OutputSession(key, { connectionId: args.connectionId, sql: args.sql }, args.cell.document.uri.toString(), this, this.openTable);
    session.last = message;
    session.edit = args.edit;
    session.relations = args.relations;
    session.total = args.total;
    this.sessions.set(key, session);
    session.chartable = args.charts !== undefined && args.result.columns.length > 0;
    const view = this.chartViews.get(session.cellUri);
    const charts = session.chartable ? { charts: args.charts, ...(view ? { chartView: view } : {}) } : {};
    return vscode.NotebookCellOutputItem.json({ key, i18n: webviewI18nData(), message, pageSize: notebookPageSize(), ...charts }, RESULT_MIME);
  }

  /** Os gráficos da célula mudaram (na tela, ao desfazer, no arquivo): a saída dela mostra o que ficou. */
  sendCharts(cellUri: string, charts: readonly ChartConfig[]): void {
    for (const s of this.sessions.values()) if (s.chartable && s.cellUri === cellUri) this.send(s, { type: 'charts', charts, rev: s.chartRev });
  }

  /** As preferências da grade (limites de linhas) ou do fundo dos mapas mudaram na configuração: todas as saídas abertas recebem de novo. */
  pushPrefs(): void {
    for (const s of this.sessions.values()) if (s.editor) this.send(s, { type: 'prefs', ...gridPrefs(), map: mapPrefs() });
  }

  /** Só os testes de integração usam: vê tudo o que seria mandado às grades. */
  onSend?: (key: string, message: Record<string, unknown>) => void;

  send(session: OutputSession, message: Record<string, unknown>): void {
    this.onSend?.(session.key, message);
    void this.messaging.postMessage({ ...message, key: session.key }, session.editor);
  }

  /** Trata uma mensagem que a grade de uma saída mandou (os testes de integração chamam direto, sem renderizador). */
  async dispatch(editor: vscode.NotebookEditor | undefined, m: Record<string, unknown>): Promise<void> {
    // o botão Cancelar do placeholder de "executando" (ainda não há resultado nem sessão)
    if (m.type === 'cancel' && typeof m.key === 'string' && this.runningKeys.has(m.key)) {
      await this.runner.cancel();
      return;
    }
    const session = typeof m.key === 'string' ? this.sessions.get(m.key) : undefined;
    if (!session) return;
    if (editor) session.editor = editor;
    try {
      if (await session.navigation.handle(m)) return; // peek, peekOpen, peek:close, goto, incoming
      switch (m.type) {
        case 'ready':
          this.send(session, { type: 'prefs', ...gridPrefs(), map: mapPrefs() });
          break;
        case 'copy':
          if (typeof m.text === 'string') await vscode.env.clipboard.writeText(m.text);
          this.send(session, { type: 'copied' });
          break;
        case 'view':
          session.gridView = m.view;
          break;
        case 'rows': {
          const request = parseRowsRequest(m);
          if (request && (await this.exporter.panelRows(request, session))) this.send(session, { type: 'copied' });
          break;
        }
        case 'export':
          await this.exporter.exportPanel(m.view, typeof m.format === 'string' ? (m.format as FileFormat) : undefined, session);
          break;
        case 'pref':
          setGridPref(m as { key?: unknown; value?: unknown });
          break;
        case 'limit':
          await this.queryLimit.change(m.value, m.dirty === true, session);
          break;
        case 'allRows':
          await this.loadAll(session, m.dirty === true);
          break;
        case 'commit':
          await this.commit(session, m.changes);
          break;
        case 'charts':
          if (!session.chartable) break;
          // o número só vale na vez desta mudança: a resposta da anterior, ainda na fila, não pode sair com ele
          await this.onCharts?.(session.cellUri, parseCharts(m.charts), () => (session.chartRev = typeof m.rev === 'number' ? m.rev : 0));
          break;
        case 'save':
          await this.onSave?.(session.cellUri);
          break;
        case 'streets': // a pessoa quer o fundo de ruas num mapa e ele ainda não foi liberado
          if (await this.streets?.ask()) this.send(session, { type: 'map', ...mapPrefs(), chart: m.chart });
          break;
        case 'tile':
          this.send(session, { type: 'tile', id: m.id, ...(await this.streets?.tile(m)) });
          break;
        case 'chartView':
          if (session.chartable && typeof m.view === 'string') this.chartViews.set(session.cellUri, m.view);
          break;
      }
    } catch (e) {
      this.send(session, { type: 'table:status', level: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  }

  /** Um gráfico da célula precisa de todas as linhas (a escolha já está guardada nele): repete a consulta com elas. */
  private async loadAll(session: OutputSession, dirty: boolean): Promise<void> {
    if (!session.chartable) return;
    const { connectionId, sql } = session.source;
    let message: string | undefined;
    try {
      if (session.total !== undefined || !this.runner.canRepeat(connectionId, sql)) {
        await this.onLimit?.(session.cellUri); // a célula roda com o que está guardado nela
        await this.onRunAgain?.(session.cellUri);
      } else if (!dirty || (await this.queryLimit.confirmDiscard(session))) await this.refresh(session, {});
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    this.send(session, { type: 'allRows', ...(message ? { message } : {}) });
  }

  /** Grava as edições da grade (como no painel: uma transação) e repete o comando para mostrar o que ficou no banco. */
  private async commit(session: OutputSession, changes: unknown): Promise<void> {
    const edit = session.edit;
    if (!edit) return;
    try {
      const { statements } = await this.runner.exclusive(session.source.connectionId, (driver) => applyResultChanges(driver, edit, undefined, changes));
      await this.refresh(session, { notice: tn('{0} change saved.', '{0} changes saved.', statements) });
    } catch (e) {
      // a transação foi desfeita: o que foi digitado fica na grade para corrigir
      this.send(session, { type: 'table:status', level: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  }

  /**
   * Repete o comando da saída (com o limite de linhas atual) e manda o resultado novo à grade, no lugar. Não passa pelo histórico.
   * Com `notice`, a grade mantém a rolagem e mostra o aviso (gravou N alterações).
   */
  async refresh(session: OutputSession, options: { notice?: string }): Promise<void> {
    const { connectionId, sql } = session.source;
    const limit = (await this.onLimit?.(session.cellUri)) ?? limitOf('maxRows');
    const kind = this.manager.get(connectionId)?.kind;
    const done = await this.runner.exclusive(connectionId, async (driver) => {
      const result = await driver.execute(sql, { maxRows: limit.rows });
      if (session.total !== undefined && session.total > result.rowCount) result.truncated = true;
      return { result, ...(await describeEdit(driver, kind ?? driver.kind, sql, result)) };
    });
    const message: ResultMessage = {
      type: 'result',
      title: session.last?.title ?? '',
      result: done.result,
      limit,
      ...(done.edit ? { edit: done.edit } : {}),
      ...(done.editNote ? { editNote: done.editNote } : {}),
      ...(done.relations ? { relations: done.relations } : {}),
      ...(options.notice ? { keepScroll: true, notice: options.notice, noticeLevel: 'info' as const } : {}),
    };
    session.last = message;
    session.edit = done.edit;
    session.relations = done.relations;
    this.send(session, message);
  }
}
