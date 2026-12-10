import * as vscode from 'vscode';
import { t } from '../core/i18n';
import type { ResultEdit, ResultRelations } from '../core/resultEdit';
import type { QueryResult } from '../core/types';
import { gridHtml } from './gridHtml';
import { gridPrefs, parseRowsRequest, setGridPref, type FileFormat, type RowsRequest } from './gridMessages';

export type PanelMessage =
  /**
   * A consulta está rodando: a grade mostra o placeholder com o tempo decorrido desde `startedAt` (ms de época), o comando (`sql`) e,
   * num script de vários comandos, qual deles é (`step` de `of`).
   */
  | { type: 'running'; title: string; startedAt?: number; sql?: string; step?: number; of?: number }
  /**
   * `limit`: com quantas linhas no máximo o resultado foi pedido (a webview mostra no botão "Limite" e marca o que está valendo).
   * `edit`: o resultado é de uma tabela só e traz a chave primária: a grade edita, insere e apaga (ver `core/resultEdit.ts`);
   * `editNote`: é de uma tabela só mas não dá para editar (o motivo). `keepScroll`/`notice`: a consulta foi repetida depois de gravar.
   */
  | {
      type: 'result';
      title: string;
      result: QueryResult;
      limit?: { rows: number; all: boolean };
      edit?: ResultEdit;
      editNote?: string;
      /** As chaves estrangeiras das linhas (resultado de uma tabela só): ícone de relacionamento, espiar o registro, ir até ele. */
      relations?: ResultRelations;
      /** O comando executado: vai junto de um resultado sem tabela (INSERT, UPDATE, DELETE, DDL...) para a grade mostrá-lo embaixo da mensagem. */
      sql?: string;
      keepScroll?: boolean;
      notice?: string;
      noticeLevel?: 'info' | 'warn';
    }
  | { type: 'error'; title: string; message: string };

/** Mensagens da grade sobre chaves estrangeiras. */
const RELATION_MESSAGES: ReadonlySet<string> = new Set(['peek', 'peekOpen', 'peek:close', 'goto', 'incoming']);

/**
 * Grid de resultados no painel inferior (embaixo do editor). Guarda sempre a última mensagem:
 * se a webview for recriada (painel fechado e reaberto), ela é reenviada assim que a webview avisa que está pronta.
 */
export class ResultsView implements vscode.WebviewViewProvider {
  static readonly viewId = 'dbaser.results';

  /** Última mensagem enviada (útil para testes e para repor o estado). */
  last?: PanelMessage;
  onCancel?: () => void;
  /** Pedido de exportação vindo do botão "Exportar…" da webview. */
  onExport?: (view?: unknown, format?: FileFormat) => void;
  /** Copiar/exportar linhas escolhidas na grade (seleção, linhas inteiras ou tudo), no formato pedido. */
  onRows?: (request: RowsRequest) => void;
  /** O botão "Limite": um número, `'all'` ou `'ask'`; `dirty`: a grade tem alterações pendentes (ainda não gravadas). */
  onLimit?: (value: unknown, dirty: boolean) => void;
  /** O botão "Salvar" da grade editável: as alterações (`ChangeSet` com nomes de coluna do resultado). */
  onCommit?: (changes: unknown) => void;
  /** Espiar o registro referenciado, ir até ele, registros que referenciam (`GridRelations` trata). */
  onRelation?: (message: Record<string, unknown>) => void;
  /** De onde veio o resultado mostrado (conexão e comando): o SQL INSERT precisa do banco e da tabela. */
  source?: { connectionId: string; sql: string };
  /** O que a grade pode editar no resultado mostrado (a gravação precisa dele para traduzir os nomes das colunas). */
  edit?: ResultEdit;
  /** As chaves estrangeiras das linhas mostradas (na ordem em que a grade as recebeu). */
  relations?: ResultRelations;
  /** Ordem das colunas e das linhas que a webview mostra agora (para exportar do jeito que se vê); vale para o resultado atual. */
  gridView?: unknown;
  /** Último estado enviado pelos ganchos de teste da webview (só sob os testes de integração). */
  testState?: Record<string, any>;
  /** Quantos estados de teste já chegaram (cada gancho espera o seu). */
  testSeq = 0;
  /** Confirmação enviada pela webview depois de desenhar (diagnóstico e testes de integração). */
  rendered?: { mode: 'grid' | 'note' | 'error'; visibleRows: number; columns: number };

  private view?: vscode.WebviewView;
  private ready = false;

  constructor(private readonly extensionUri: vscode.Uri) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.ready = false;
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    view.webview.onDidReceiveMessage((m: { type: string; text?: string; view?: unknown; format?: unknown; value?: unknown; dirty?: unknown; changes?: unknown } & NonNullable<ResultsView['rendered']>) => {
      if (m.type === 'rendered') {
        this.rendered = { mode: m.mode, visibleRows: m.visibleRows, columns: m.columns };
      } else if (m.type === 'ready') {
        this.ready = true;
        this.pushPrefs();
        if (this.last) void view.webview.postMessage(this.last);
      } else if (m.type === 'copy' && typeof m.text === 'string') {
        void vscode.env.clipboard.writeText(m.text);
      } else if (m.type === 'cancel') {
        this.onCancel?.();
      } else if (m.type === 'view') {
        this.gridView = m.view;
      } else if (m.type === 'rows') {
        const request = parseRowsRequest(m as Record<string, unknown>);
        if (request) this.onRows?.(request);
      } else if (m.type === 'limit') {
        this.onLimit?.(m.value, m.dirty === true);
      } else if (m.type === 'commit') {
        this.onCommit?.(m.changes);
      } else if (RELATION_MESSAGES.has(m.type)) {
        this.onRelation?.(m as Record<string, unknown>);
      } else if (m.type === 'pref') {
        setGridPref(m as { key?: unknown; value?: unknown });
      } else if (m.type === 'export') {
        this.onExport?.(m.view, typeof m.format === 'string' ? (m.format as FileFormat) : undefined);
      } else if (m.type === 'test:state') {
        this.testState = m;
        this.testSeq++;
      }
    });
    view.onDidDispose(() => {
      if (this.view === view) {
        this.view = undefined;
        this.ready = false;
      }
    });
  }

  /** Manda as preferências da grade (linhas zebradas...) à webview. */
  pushPrefs(): void {
    if (this.view && this.ready) void this.view.webview.postMessage({ type: 'prefs', ...gridPrefs() });
  }

  async post(message: PanelMessage, source?: { connectionId: string; sql: string }): Promise<void> {
    this.last = message;
    this.source = message.type === 'result' ? source : undefined;
    this.edit = message.type === 'result' ? message.edit : undefined;
    this.relations = message.type === 'result' ? message.relations : undefined;
    this.rendered = undefined;
    this.gridView = undefined;
    if (this.view) {
      this.view.show(true); // true = não rouba o foco do editor
      if (this.ready) void this.view.webview.postMessage(message);
      return;
    }
    // Primeira vez: a view só existe depois de aberta. Abre e devolve o foco ao editor.
    await vscode.commands.executeCommand(`${ResultsView.viewId}.focus`);
    await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
  }

  /** Manda uma mensagem avulsa à webview (aviso de erro ao gravar...), sem guardá-la como o resultado mostrado. */
  notify(message: Record<string, unknown>): void {
    if (this.view && this.ready) void this.view.webview.postMessage(message);
  }

  /** Gancho de teste: manda um comando à webview do painel e espera o estado que ela devolve. */
  async test(op: Record<string, unknown>, snapshots = 1, timeoutMs = 10_000): Promise<Record<string, any>> {
    if (!this.view || !this.ready) throw new Error(t('The results panel is not ready.'));
    const target = this.testSeq + snapshots;
    void this.view.webview.postMessage({ type: '__test', ...op });
    const until = Date.now() + timeoutMs;
    while (this.testSeq < target && Date.now() < until) await new Promise((r) => setTimeout(r, 15));
    if (this.testSeq < target || !this.testState) throw new Error(t('The webview did not answer the test hook "{0}".', String(op.op)));
    return this.testState;
  }

  private html(webview: vscode.Webview, media: vscode.Uri): string {
    return gridHtml(webview, media, (file) => webview.asWebviewUri(vscode.Uri.joinPath(media, file)));
  }
}
