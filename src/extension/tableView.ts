import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connections';
import { t, tn } from '../core/i18n';
import { PANEL_STATE_VERSION, parseTableState, type TablePanelState } from '../core/panelState';
import {
  applyChanges,
  buildSelect,
  editableColumn,
  readOnlyReason,
  typeFamily,
  type ChangeSet,
  type SortKey,
} from '../core/table';
import type { Driver, NodeRef, QueryResult, SqlDialect, TableInfo } from '../core/types';
import { gridHtml } from './gridHtml';
import { gridPrefs, parseRowsRequest, setGridPref, type FileFormat, type RowsRequest } from './gridMessages';
import { GridRelations } from './relations';
import type { QueryRunner } from './runner';
import { askLimit, limitOf, saveSetting } from './rowLimit';

/** Mensagem que a webview recebe com uma página de dados e tudo o que precisa para editar/navegar. */
export interface TableMessage {
  type: 'table';
  title: string;
  result: QueryResult;
  keepScroll?: boolean;
  notice?: string;
  noticeLevel?: 'info' | 'warn';
  table: {
    filter: string;
    sort: SortKey[];
    page: number;
    pageSize: number;
    /** A página foi pedida como "todas as linhas" (até o teto). */
    pageAll: boolean;
    hasNext: boolean;
    editable: boolean;
    readOnlyReason?: string;
    primaryKey: string[];
    /** `values`: o que a coluna aceita (ENUM, CHECK em lista, enum do validador do Mongo): a lista ao editar a célula. */
    columns: { name: string; type: string; family: string; nullable: boolean; pk: boolean; auto: boolean; editable: boolean; values?: string[] }[];
    fks: { columns: string[]; label: string; refTable: string; refColumns: string[] }[];
    incoming: { refColumns: string[]; label: string }[];
    /** Dica do campo de filtro (o MongoDB e o Redis têm outra sintaxe que o SQL). */
    placeholder?: string;
    /** `false`: inserir/excluir linha não faz sentido (uma chave string do Redis tem uma linha só). */
    canInsert?: boolean;
    canDelete?: boolean;
  };
}

/** Filtro inicial de uma aba: texto pronto, ou calculado depois que as colunas da tabela são conhecidas (navegação por FK). */
export type FilterSpec = string | ((info: TableInfo, dialect: SqlDialect) => string);

export interface OpenOptions {
  filter?: FilterSpec;
  /** Ordenação inicial (aba reaberta com a janela). */
  sort?: SortKey[];
  /** Qual tabela mostrar, quando só dá para saber depois de conectar (um arquivo aberto com o DBaser). */
  locate?: (driver: Driver) => Promise<Located>;
}

export interface Located {
  ref: NodeRef;
  /** Um aviso para mostrar junto com os dados. */
  notice?: string;
}

interface Deps {
  manager: ConnectionManager;
  runner: QueryRunner;
  extensionUri: vscode.Uri;
  /** Exporta o conteúdo da aba (formato e destino são perguntados ao usuário). */
  onExport(tab: TableTab, view?: unknown, format?: FileFormat): Promise<void>;
  /** Copiar/exportar linhas escolhidas na grade (seleção, linhas inteiras ou tudo), no formato pedido. */
  /** Devolve se algo foi copiado (a grade acende as células). */
  onRows(tab: TableTab, request: RowsRequest): Promise<boolean>;
}

const label = (path: string[]) => path.slice(-2).join('.');

export class TableTab {
  readonly panel: vscode.WebviewPanel;
  info?: TableInfo;
  dialect?: SqlDialect;
  state: { filter: string; sort: SortKey[]; page: number } = { filter: '', sort: [], page: 0 };
  /** Página mais recente já entregue à webview (usada para exportar "o que está na tela" e para repor após recriar a webview). */
  lastMessage?: TableMessage;
  /** Ganchos de teste: último estado enviado pela webview e quantos já chegaram. */
  testState?: Record<string, any>;
  seq = 0;
  /** Comando de teste em andamento (ver `test`): a resposta marcada dele e quantas das mensagens que ele mandou já foram tratadas. */
  private testId = 0;
  private testAck?: Record<string, any>;
  private testHandled = 0;
  /** Espiar registro, ir ao registro referenciado e registros que referenciam (as chaves estrangeiras da tabela da aba). */
  private readonly relations: GridRelations;
  rendered?: { mode: string; visibleRows: number; columns: number };
  /** Aberta com um filtro de navegação (FK): não é reaproveitada por quem abre a tabela "pura". */
  readonly filtered: boolean;
  /** Resolvida quando a primeira leitura termina (com dados ou com erro). */
  readonly firstLoad: Promise<void>;
  private resolveFirst!: () => void;
  private ready = false;
  private loaded = false;
  private disposed = false;
  private initialFilter: FilterSpec;
  /** Reaberta com a janela: a primeira leitura espera a conexão (o diagrama ER e outras abas reabertas dela carregam ao mesmo tempo). */
  private waitForConnection: boolean;
  private readonly locate?: OpenOptions['locate'];

  constructor(
    private readonly deps: Deps,
    private readonly tabs: TableTabs,
    readonly connectionId: string,
    public ref: NodeRef,
    readonly title: string,
    options: OpenOptions,
    /** O painel que o VS Code criou (ao reabrir a janela, `TableTabs.restore`; ou o editor de um arquivo, `attach`); sem ele, abre um novo. */
    existing?: vscode.WebviewPanel,
  ) {
    this.initialFilter = options.filter ?? '';
    this.filtered = options.filter !== undefined && options.filter !== '';
    if (options.sort) this.state.sort = options.sort;
    this.locate = options.locate;
    this.waitForConnection = existing !== undefined;
    this.firstLoad = new Promise<void>((resolve) => {
      this.resolveFirst = resolve;
    });
    this.relations = new GridRelations(
      { runner: deps.runner, openTable: (id, ref, filter) => tabs.open(id, ref, { filter }) },
      () => (this.info ? { connectionId, fks: this.info.foreignKeys, incoming: this.info.incoming } : undefined),
      (m) => this.post(m),
    );
    const media = vscode.Uri.joinPath(deps.extensionUri, 'media');
    const webviewOptions = { enableScripts: true, localResourceRoots: [media] };
    // retainContextWhenHidden: alterações pendentes sobrevivem a trocar de aba
    this.panel = existing ?? vscode.window.createWebviewPanel(TableTabs.viewType, title, vscode.ViewColumn.Active, { ...webviewOptions, retainContextWhenHidden: true });
    if (existing) {
      existing.webview.options = webviewOptions;
      if (!options.locate) existing.title = title; // o editor de um arquivo já tem o nome dele
    }
    if (!options.locate) this.panel.iconPath = vscode.Uri.joinPath(media, 'icon.svg'); // o de um arquivo é o do tema de ícones
    this.panel.webview.html = gridHtml(this.panel.webview, media, (f) => this.panel.webview.asWebviewUri(vscode.Uri.joinPath(media, f)));
    this.panel.webview.onDidReceiveMessage((m) => void this.onMessage(m));
    this.panel.onDidDispose(() => {
      this.disposed = true;
      tabs.forget(this);
    });
  }

  reveal(): void {
    this.panel.reveal(undefined, true);
  }

  /** Quantos painéis de "espiar registro" a extensão ainda acompanha (os testes conferem que fechar solta). */
  get openPeeks(): number {
    return this.relations.openPeeks;
  }

  /** A página guarda (setState) o que o VS Code devolve ao reabrir a janela: a tabela, o filtro e a ordenação de agora. */
  private persist(): void {
    // antes da primeira leitura o filtro pedido ainda não foi aplicado (se ela falhar, a aba reaberta continua com ele)
    const filter = !this.loaded && typeof this.initialFilter === 'string' ? this.initialFilter : this.state.filter;
    const state: TablePanelState = { v: PANEL_STATE_VERSION, connectionId: this.connectionId, ref: this.ref, title: this.title, filter, sort: this.state.sort };
    this.post({ type: 'persist', state });
  }

  /** Manda as preferências da grade (limites de linhas) à webview. */
  pushPrefs(): void {
    this.post({ type: 'prefs', ...gridPrefs() });
  }

  private post(message: unknown): void {
    if (!this.disposed && this.ready) void this.panel.webview.postMessage(message);
  }

  /**
   * Gancho de teste: manda um comando à webview e devolve o estado logo depois dele (`'ack'`), ou a tela depois de a extensão tratar o
   * que o comando pediu: ler a página (ordenar, filtrar, paginar, limite), salvar, espiar um registro (`'reply'`).
   * A resposta vem marcada com o número do pedido e as mensagens do comando também; contar estados não bastava, porque chegam estados
   * avulsos (a resposta de espiar um registro, por exemplo) que eram tomados pela resposta do comando seguinte.
   */
  async test(op: Record<string, unknown>, wait: 'ack' | 'reply' = 'ack', timeoutMs = 10_000): Promise<Record<string, any>> {
    const id = ++this.testId;
    this.testAck = undefined;
    this.testHandled = 0;
    const until = Date.now() + timeoutMs;
    const noAnswer = () => new Error(t('The webview did not respond to the test hook "{0}".', String(op.op)));
    this.post({ type: '__test', ...op, ack: id });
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

  /** Espera a primeira tela desenhada (a webview manda um estado a cada desenho quando os ganchos de teste estão ligados). */
  async settled(timeoutMs = 15_000): Promise<Record<string, any>> {
    await this.firstLoad;
    const until = Date.now() + timeoutMs;
    while (this.seq === 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 15));
    if (!this.testState) throw new Error(t('The webview did not draw the screen in time.'));
    return this.testState;
  }

  private async onMessage(m: Record<string, unknown>): Promise<void> {
    try {
      if (await this.relations.handle(m)) return; // peek, peekOpen, peek:close, goto, incoming
      switch (m.type) {
        case 'ready':
          this.ready = true;
          this.pushPrefs();
          this.persist();
          if (this.lastMessage) this.post(this.lastMessage);
          else await this.load();
          break;
        case 'rendered':
          this.rendered = { mode: String(m.mode), visibleRows: Number(m.visibleRows), columns: Number(m.columns) };
          break;
        case 'test:state':
          this.testState = m;
          this.seq++;
          if (m.ack === this.testId) this.testAck = m;
          break;
        case 'copy':
          if (typeof m.text === 'string') await vscode.env.clipboard.writeText(m.text);
          this.post({ type: 'copied' });
          break;
        case 'load':
          await this.onLoad(m);
          break;
        case 'commit':
          await this.onCommit(m.changes as ChangeSet);
          break;
        case 'export':
          await this.deps.onExport(this, m.view, typeof m.format === 'string' ? (m.format as FileFormat) : undefined);
          break;
        case 'rows': {
          const request = parseRowsRequest(m);
          if (request && (await this.deps.onRows(this, request))) this.post({ type: 'copied' });
          break;
        }
        case 'pref':
          setGridPref(m);
          break;
        case 'limit': {
          const setting = await askLimit('previewRows', m.value);
          if (setting === undefined) break;
          if (m.dirty === true && !(await this.confirmDiscard())) break;
          await saveSetting('previewRows', setting);
          this.state = { ...this.state, page: 0 };
          await this.load();
          break;
        }
        default:
          break;
      }
    } catch (e) {
      this.post({ type: 'table:status', level: 'error', message: e instanceof Error ? e.message : String(e) });
    } finally {
      if (m.testReq !== undefined && m.testReq === this.testId) this.testHandled++; // ver `test`
    }
  }

  /** Há alterações pendentes e a pessoa vai trocar a página: pergunta antes de descartá-las. `false` = ela quer mantê-las. */
  private async confirmDiscard(): Promise<boolean> {
    const discard = t('Discard');
    const ok = await vscode.window.showWarningMessage(t('There are unsaved changes. Discard them?'), { modal: true }, discard);
    if (ok === discard) return true;
    this.post({ type: 'table:status', level: 'warn', message: t('Changes kept.') });
    return false;
  }

  private async onLoad(m: Record<string, unknown>): Promise<void> {
    if (m.dirty === true && !(await this.confirmDiscard())) return;
    const sort = Array.isArray(m.sort)
      ? (m.sort as unknown[]).flatMap((s) => {
          const k = s as { column?: unknown; desc?: unknown };
          return typeof k.column === 'string' ? [{ column: k.column, desc: k.desc === true }] : [];
        })
      : [];
    const page = Number.isInteger(m.page) && Number(m.page) >= 0 ? Number(m.page) : 0;
    this.state = { filter: typeof m.filter === 'string' ? m.filter : '', sort, page };
    await this.load();
  }

  /** Usa a conexão: na primeira leitura de uma aba reaberta com a janela, espera ela ficar livre; depois, recusa na hora se estiver ocupada. */
  private exclusive<T>(fn: (driver: Driver) => Promise<T>): Promise<T> {
    return this.waitForConnection ? this.deps.runner.exclusiveWhenFree(this.connectionId, fn) : this.deps.runner.exclusive(this.connectionId, fn);
  }

  /** Lê a página atual do servidor e a entrega à webview. */
  async load(extra: { keepScroll?: boolean; notice?: string; noticeLevel?: 'info' | 'warn' } = {}): Promise<void> {
    const { runner, manager } = this.deps;
    try {
      if ((await manager.driver(this.connectionId)).records) {
        await this.loadRecords(extra);
        return;
      }
      if (!this.info) {
        this.info = await this.exclusive(async (d) => {
          if (!d.tableInfo || !d.dialect) throw new Error(t('This connection type has no table data tab.'));
          this.dialect = d.dialect;
          if (this.locate) {
            const { ref, notice } = await this.locate(d);
            this.ref = ref;
            if (notice) extra = { notice, noticeLevel: 'info', ...extra };
          }
          return d.tableInfo(this.ref);
        });
        if (typeof this.initialFilter === 'function') this.state.filter = this.initialFilter(this.info, this.dialect!);
        else if (!this.loaded) this.state.filter = this.initialFilter;
      }
      const info = this.info;
      const dialect = this.dialect ?? (await manager.driver(this.connectionId)).dialect!;
      const pageLimit = limitOf('previewRows');
      const pageSize = pageLimit.rows;
      const sql = buildSelect(info, { ...this.state, pageSize }, dialect);
      const raw = await this.exclusive((d) => d.execute(sql, { maxRows: pageSize + 1 }));
      const hasNext = raw.rows.length > pageSize;
      const result: QueryResult = hasNext ? { ...raw, rows: raw.rows.slice(0, pageSize), rowCount: pageSize, truncated: false } : { ...raw, truncated: false };

      const reason = readOnlyReason(info);
      const message: TableMessage = {
        type: 'table',
        title: `${manager.get(this.connectionId)?.name ?? ''} › ${label(info.path)}`,
        result,
        ...extra,
        table: {
          filter: this.state.filter,
          sort: this.state.sort,
          page: this.state.page,
          pageSize,
          pageAll: pageLimit.all,
          hasNext,
          editable: !reason,
          ...(reason ? { readOnlyReason: reason } : {}),
          primaryKey: info.primaryKey,
          columns: info.columns.map((c) => ({
            name: c.name, type: c.type, family: typeFamily(c.type), nullable: c.nullable, pk: c.primaryKey, auto: c.auto,
            editable: !reason && editableColumn(c),
            ...(c.values ? { values: c.values } : {}),
          })),
          fks: info.foreignKeys.map((f) => ({ columns: f.columns, label: `${label(f.refPath)}(${f.refColumns.join(', ')})`, refTable: label(f.refPath), refColumns: f.refColumns })),
          incoming: info.incoming.map((f) => ({ refColumns: f.refColumns, label: `${label(f.path)}(${f.columns.join(', ')})` })),
        },
      };
      this.loaded = true;
      this.lastMessage = message;
      this.rendered = undefined;
      this.post(message);
      this.persist();
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      if (this.loaded) this.post({ type: 'table:status', level: 'error', message: text, rendered: true });
      else this.post({ type: 'error', title: this.title, message: text });
    } finally {
      this.waitForConnection = false;
      this.resolveFirst();
    }
  }

  /** Relê tudo, inclusive as colunas: o arquivo mudou no disco, ou agora é outra planilha dele (`fresh`: sem o filtro e a ordem da anterior). */
  async reread(fresh = false): Promise<void> {
    this.info = undefined;
    this.waitForConnection = true; // ninguém pediu esta leitura agora: espera a que estiver rodando
    if (fresh) this.state = { filter: '', sort: [], page: 0 };
    await this.load({ keepScroll: !fresh });
  }

  private async onCommit(changes: ChangeSet): Promise<void> {
    if (this.records) {
      await this.commitRecords(changes);
      return;
    }
    const info = this.info;
    if (!info) return;
    if (!changes || !Array.isArray(changes.updates) || !Array.isArray(changes.inserts) || !Array.isArray(changes.deletes)) {
      throw new Error(t('Invalid changes.'));
    }
    try {
      const { statements } = await this.deps.runner.exclusive(this.connectionId, (d) => applyChanges(d, info, changes));
      await this.load({ keepScroll: true, notice: tn('{0} change saved.', '{0} changes saved.', statements), noticeLevel: 'info' });
    } catch (e) {
      // A transação foi desfeita: o que o usuário digitou continua na tela para ele corrigir.
      this.post({ type: 'table:status', level: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  }

  /** Esta aba mostra documentos do MongoDB ou uma chave do Redis (`Driver.records`), não uma tabela SQL. */
  private records = false;

  private async loadRecords(extra: { keepScroll?: boolean; notice?: string; noticeLevel?: 'info' | 'warn' }): Promise<void> {
    const { runner, manager } = this.deps;
    this.records = true;
    const pageLimit = limitOf('previewRows');
    const pageSize = pageLimit.rows;
    const page = await this.exclusive((d) => {
      if (!d.records) throw new Error(t('This connection type has no data tab.'));
      return d.records.read(this.ref, { filter: this.state.filter, sort: this.state.sort, page: this.state.page, pageSize });
    });
    const editable = !page.readOnlyReason;
    const message: TableMessage = {
      type: 'table',
      title: `${manager.get(this.connectionId)?.name ?? ''} › ${this.title}`,
      result: { columns: page.columns.map((c) => ({ name: c.name, type: c.type })), rows: page.rows, rowCount: page.rows.length, durationMs: page.durationMs, truncated: false },
      ...(page.notice && !extra.notice ? { notice: page.notice, noticeLevel: 'info' as const } : {}),
      ...extra,
      table: {
        filter: this.state.filter,
        sort: this.state.sort,
        page: this.state.page,
        pageSize,
        pageAll: pageLimit.all,
        hasNext: page.hasNext,
        editable,
        ...(page.readOnlyReason ? { readOnlyReason: page.readOnlyReason } : {}),
        primaryKey: page.primaryKey,
        columns: page.columns.map((c) => ({ name: c.name, type: c.type, family: c.family, nullable: c.nullable, pk: c.pk, auto: c.auto, editable: editable && c.editable, ...(c.values ? { values: c.values } : {}) })),
        fks: [],
        incoming: [],
        ...(page.placeholder ? { placeholder: page.placeholder } : {}),
        ...(page.canInsert === false ? { canInsert: false } : {}),
        ...(page.canDelete === false ? { canDelete: false } : {}),
      },
    };
    this.loaded = true;
    this.lastMessage = message;
    this.rendered = undefined;
    this.post(message);
    this.persist();
  }

  private async commitRecords(changes: ChangeSet): Promise<void> {
    if (!changes || !Array.isArray(changes.updates) || !Array.isArray(changes.inserts) || !Array.isArray(changes.deletes)) throw new Error(t('Invalid changes.'));
    try {
      const { changes: n } = await this.deps.runner.exclusive(this.connectionId, (d) => {
        if (!d.records) throw new Error(t('This connection type does not write data.'));
        return d.records.write(this.ref, changes);
      });
      await this.load({ keepScroll: true, notice: tn('{0} change saved.', '{0} changes saved.', n), noticeLevel: 'info' });
    } catch (e) {
      // o que o usuário digitou continua na tela para ele corrigir
      this.post({ type: 'table:status', level: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  }

  dispose(): void {
    this.panel.dispose();
  }
}

/** Abas de dados abertas. Abrir a mesma tabela sem filtro de novo só traz a aba existente para a frente. */
export class TableTabs implements vscode.Disposable {
  static readonly viewType = 'dbaser.table';
  private readonly all = new Set<TableTab>();

  constructor(private readonly deps: Deps) {}

  /**
   * O VS Code reabriu a janela com uma aba de dados aberta (`WebviewPanelSerializer`): ela volta com a tabela, o filtro e a ordenação que
   * tinha (na primeira página; alterações não salvas não sobrevivem a fechar a janela). Estado que não serve (de antes desta versão): fecha.
   */
  restore(panel: vscode.WebviewPanel, state: unknown): TableTab | undefined {
    const s = parseTableState(state);
    if (!s) {
      panel.dispose();
      return undefined;
    }
    const tab = new TableTab(this.deps, this, s.connectionId, s.ref, s.title, { filter: s.filter, sort: s.sort }, panel);
    this.all.add(tab);
    return tab;
  }

  /** Mostra num painel que o VS Code criou (o editor de um arquivo de dados) a tabela que `locate` achar. Quem chama cuida da conexão. */
  attach(panel: vscode.WebviewPanel, connectionId: string, title: string, locate: OpenOptions['locate']): TableTab {
    const tab = new TableTab(this.deps, this, connectionId, { kind: 'table', path: [title] }, title, { locate }, panel);
    this.all.add(tab);
    return tab;
  }

  list(): TableTab[] {
    return [...this.all];
  }

  pushPrefs(): void {
    for (const t of this.all) t.pushPrefs();
  }

  async open(connectionId: string, ref: NodeRef, options: OpenOptions = {}): Promise<TableTab> {
    const key = `${connectionId}|${ref.path.join('\u0000')}`;
    if (options.filter === undefined) {
      const existing = [...this.all].find((t) => `${t.connectionId}|${t.ref.path.join('\u0000')}` === key && !t.filtered);
      if (existing) {
        existing.reveal();
        return existing;
      }
    }
    const store = (await this.deps.manager.driver(connectionId).catch(() => undefined))?.records;
    const title = store?.title?.(ref) ?? label(ref.path);
    const tab = new TableTab(this.deps, this, connectionId, ref, title, options);
    this.all.add(tab);
    return tab;
  }

  forget(tab: TableTab): void {
    this.all.delete(tab);
  }

  dispose(): void {
    for (const t of [...this.all]) t.dispose();
  }
}
