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
      /** Outro comando que não o do último resultado: a grade tira os filtros das colunas (esconderiam linhas dele). `ResultsView.post` diz. */
      fresh?: boolean;
      notice?: string;
      noticeLevel?: 'info' | 'warn';
    }
  | { type: 'error'; title: string; message: string };

/** O que a grade do painel manda (`testReq`: a mensagem saiu durante um comando de teste com esse número). */
type GridMessage = { type: string; text?: string; view?: unknown; format?: unknown; value?: unknown; dirty?: unknown; changes?: unknown; ack?: unknown; testReq?: unknown } & NonNullable<ResultsView['rendered']>;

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
  // Os tratadores abaixo devolvem a promessa do trabalho (ler, gravar, repetir a consulta): o gancho de teste espera por ela (ver `test`).
  /** Pedido de exportação vindo do botão "Exportar…" da webview. */
  onExport?: (view?: unknown, format?: FileFormat) => Promise<unknown>;
  /** Copiar/exportar linhas escolhidas na grade (seleção, linhas inteiras ou tudo), no formato pedido. */
  onRows?: (request: RowsRequest) => Promise<unknown>;
  /** O botão "Limite": um número, `'all'` ou `'ask'`; `dirty`: a grade tem alterações pendentes (ainda não gravadas). */
  onLimit?: (value: unknown, dirty: boolean) => Promise<unknown>;
  /** O botão "Salvar" da grade editável: as alterações (`ChangeSet` com nomes de coluna do resultado). */
  onCommit?: (changes: unknown) => Promise<unknown>;
  /** Espiar o registro referenciado, ir até ele, registros que referenciam (`GridRelations` trata). */
  onRelation?: (message: Record<string, unknown>) => Promise<unknown>;
  /** De onde veio o resultado mostrado (conexão e comando): o SQL INSERT precisa do banco e da tabela. */
  source?: { connectionId: string; sql: string };
  /** A origem do último resultado, mesmo depois de "executando" ou de um erro (`source` só vale com um resultado na tela). */
  private lastSource?: { connectionId: string; sql: string };
  /** O que a grade pode editar no resultado mostrado (a gravação precisa dele para traduzir os nomes das colunas). */
  edit?: ResultEdit;
  /** As chaves estrangeiras das linhas mostradas (na ordem em que a grade as recebeu). */
  relations?: ResultRelations;
  /** Ordem das colunas e das linhas que a webview mostra agora (para exportar do jeito que se vê); vale para o resultado atual. */
  gridView?: unknown;
  /** Último estado enviado pelos ganchos de teste da webview (só sob os testes de integração). */
  testState?: Record<string, any>;
  /** Comando de teste em andamento (ver `test`): a resposta marcada dele e quantas das mensagens que ele mandou já foram tratadas. */
  private testId = 0;
  private testAck?: Record<string, any>;
  private testHandled = 0;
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
    view.webview.onDidReceiveMessage((m: GridMessage) => void this.onMessage(m, view));
    view.onDidDispose(() => {
      if (this.view === view) {
        this.view = undefined;
        this.ready = false;
      }
    });
  }

  private async onMessage(m: GridMessage, view: vscode.WebviewView): Promise<void> {
    try {
      if (m.type === 'rendered') {
        this.rendered = { mode: m.mode, visibleRows: m.visibleRows, columns: m.columns };
      } else if (m.type === 'ready') {
        this.ready = true;
        this.pushPrefs();
        if (this.last) void view.webview.postMessage(this.last);
      } else if (m.type === 'copy' && typeof m.text === 'string') {
        await vscode.env.clipboard.writeText(m.text);
        void view.webview.postMessage({ type: 'copied' }); // a grade acende o que foi copiado
      } else if (m.type === 'cancel') {
        this.onCancel?.();
      } else if (m.type === 'view') {
        this.gridView = m.view;
      } else if (m.type === 'rows') {
        const request = parseRowsRequest(m as Record<string, unknown>);
        if (request && (await this.onRows?.(request))) void view.webview.postMessage({ type: 'copied' });
      } else if (m.type === 'limit') {
        await this.onLimit?.(m.value, m.dirty === true);
      } else if (m.type === 'commit') {
        await this.onCommit?.(m.changes);
      } else if (RELATION_MESSAGES.has(m.type)) {
        await this.onRelation?.(m as Record<string, unknown>);
      } else if (m.type === 'pref') {
        setGridPref(m as { key?: unknown; value?: unknown });
      } else if (m.type === 'export') {
        await this.onExport?.(m.view, typeof m.format === 'string' ? (m.format as FileFormat) : undefined);
      } else if (m.type === 'test:state') {
        this.testState = m;
        if (m.ack === this.testId) this.testAck = m;
      }
    } finally {
      if (m.testReq !== undefined && m.testReq === this.testId) this.testHandled++; // ver `test`
    }
  }

  /** Manda as preferências da grade (limites de linhas) à webview. */
  pushPrefs(): void {
    if (this.view && this.ready) void this.view.webview.postMessage({ type: 'prefs', ...gridPrefs() });
  }

  async post(message: PanelMessage, source?: { connectionId: string; sql: string }): Promise<void> {
    if (message.type === 'result') {
      const same = source !== undefined && this.lastSource?.connectionId === source.connectionId && this.lastSource.sql === source.sql;
      if (!same) message = { ...message, fresh: true };
      this.lastSource = source;
    }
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

  /**
   * Gancho de teste: manda um comando à webview do painel e devolve o estado logo depois dele (`'ack'`), ou a tela depois de a extensão
   * tratar o que o comando pediu: salvar e repetir a consulta, o limite, espiar um registro, exportar (`'reply'`).
   * A resposta vem marcada com o número do pedido e as mensagens do comando também (como na aba de dados, `TableTab.test`).
   */
  async test(op: Record<string, unknown>, wait: 'ack' | 'reply' = 'ack', timeoutMs = 10_000): Promise<Record<string, any>> {
    if (!this.view || !this.ready) throw new Error(t('The results panel is not ready.'));
    const id = ++this.testId;
    this.testAck = undefined;
    this.testHandled = 0;
    const until = Date.now() + timeoutMs;
    const noAnswer = () => new Error(t('The webview did not answer the test hook "{0}".', String(op.op)));
    void this.view.webview.postMessage({ type: '__test', ...op, ack: id });
    while (!this.testAck && Date.now() < until) await new Promise((r) => setTimeout(r, 15));
    const ack = this.testAck as Record<string, any> | undefined; // chega pela mensagem, durante o laço
    if (!ack) throw noAnswer();
    if (wait === 'ack') return ack;
    const requests = Number(ack.requests) || 0;
    if (requests === 0) throw new Error(`${String(op.op)}: the command sent nothing to the extension`);
    while (this.testHandled < requests && Date.now() < until) await new Promise((r) => setTimeout(r, 15));
    if (this.testHandled < requests) throw noAnswer();
    // a resposta já foi postada à webview, e as mensagens chegam em ordem: o estado pedido agora inclui a tela nova
    return this.test({ op: 'state' }, 'ack', Math.max(1_000, until - Date.now()));
  }

  private html(webview: vscode.Webview, media: vscode.Uri): string {
    return gridHtml(webview, media, (file) => webview.asWebviewUri(vscode.Uri.joinPath(media, file)));
  }
}
