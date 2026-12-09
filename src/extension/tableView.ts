import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connections';
import { t, tn } from '../core/i18n';
import {
  applyChanges,
  buildSelect,
  editableColumn,
  equalsFilter,
  readOnlyReason,
  typeFamily,
  type ChangeSet,
  type SortKey,
} from '../core/table';
import type { NodeRef, QueryResult, SqlDialect, TableInfo } from '../core/types';
import { gridHtml } from './gridHtml';
import { gridPrefs, parseRowsRequest, setGridPref, type FileFormat, type RowsRequest } from './gridMessages';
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
    columns: { name: string; type: string; family: string; nullable: boolean; pk: boolean; auto: boolean; editable: boolean }[];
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
}

interface Deps {
  manager: ConnectionManager;
  runner: QueryRunner;
  extensionUri: vscode.Uri;
  /** Exporta o conteúdo da aba (formato e destino são perguntados ao usuário). */
  onExport(tab: TableTab, view?: unknown, format?: FileFormat): Promise<void>;
  /** Copiar/exportar linhas escolhidas na grade (seleção, linhas inteiras ou tudo), no formato pedido. */
  onRows(tab: TableTab, request: RowsRequest): Promise<void>;
}

const label = (path: string[]) => path.slice(-2).join('.');

/** Linhas que o painel "espiar registro" traz: uma chave estrangeira aponta para uma linha só (a chave é única), o resto é folga para referências sem unicidade. */
const PEEK_ROWS = 20;

/** O que a extensão guarda de cada painel aberto na grade: a tabela que ele mostra (para as chaves estrangeiras de dentro dele) e como reabri-lo numa aba. */
interface PeekEntry {
  info: TableInfo;
  open: () => Promise<void>;
}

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
  /** Painéis de registro referenciado abertos na grade (id da webview → tabela e como abrir na aba). */
  private readonly peeks = new Map<number, PeekEntry>();
  /** `tableInfo` das tabelas já espiadas: a mesma tabela aparece em vários painéis. */
  private readonly peekInfos = new Map<string, TableInfo>();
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

  constructor(
    private readonly deps: Deps,
    private readonly tabs: TableTabs,
    readonly connectionId: string,
    readonly ref: NodeRef,
    readonly title: string,
    options: OpenOptions,
  ) {
    this.initialFilter = options.filter ?? '';
    this.filtered = options.filter !== undefined && options.filter !== '';
    this.firstLoad = new Promise<void>((resolve) => {
      this.resolveFirst = resolve;
    });
    const media = vscode.Uri.joinPath(deps.extensionUri, 'media');
    this.panel = vscode.window.createWebviewPanel('dbaser.table', title, vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true, // alterações pendentes sobrevivem a trocar de aba
      localResourceRoots: [media],
    });
    this.panel.iconPath = vscode.Uri.joinPath(media, 'icon.svg');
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

  /** Manda as preferências da grade (linhas zebradas...) à webview. */
  pushPrefs(): void {
    this.post({ type: 'prefs', ...gridPrefs() });
  }

  private post(message: unknown): void {
    if (!this.disposed && this.ready) void this.panel.webview.postMessage(message);
  }

  /**
   * Gancho de teste: manda um comando à webview e espera `snapshots` estados de volta (1 = só a resposta imediata;
   * 2 = também a tela redesenhada depois de uma ação que recarrega a página: ordenar, filtrar, paginar, salvar).
   */
  async test(op: Record<string, unknown>, snapshots = 1, timeoutMs = 10_000): Promise<Record<string, any>> {
    const target = this.seq + snapshots;
    this.post({ type: '__test', ...op });
    const until = Date.now() + timeoutMs;
    while (this.seq < target && Date.now() < until) await new Promise((r) => setTimeout(r, 15));
    if (this.seq < target || !this.testState) throw new Error(t('The webview did not respond to the test hook "{0}".', String(op.op)));
    return this.testState;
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
      switch (m.type) {
        case 'ready':
          this.ready = true;
          this.pushPrefs();
          if (this.lastMessage) this.post(this.lastMessage);
          else await this.load();
          break;
        case 'rendered':
          this.rendered = { mode: String(m.mode), visibleRows: Number(m.visibleRows), columns: Number(m.columns) };
          break;
        case 'test:state':
          this.testState = m;
          this.seq++;
          break;
        case 'copy':
          if (typeof m.text === 'string') await vscode.env.clipboard.writeText(m.text);
          break;
        case 'load':
          await this.onLoad(m);
          break;
        case 'commit':
          await this.onCommit(m.changes as ChangeSet);
          break;
        case 'goto':
          await this.onGoto(Number(m.index), m.values);
          break;
        case 'incoming':
          await this.onIncoming(Number(m.index), m.values);
          break;
        case 'peek':
          await this.onPeek(m);
          break;
        case 'peekOpen': {
          const entry = this.peeks.get(Number(m.id));
          if (entry) await entry.open();
          break;
        }
        case 'peek:close':
          if (Array.isArray(m.ids)) for (const id of m.ids) this.peeks.delete(Number(id));
          break;
        case 'export':
          await this.deps.onExport(this, m.view, typeof m.format === 'string' ? (m.format as FileFormat) : undefined);
          break;
        case 'rows': {
          const request = parseRowsRequest(m);
          if (request) await this.deps.onRows(this, request);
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

  /** Lê a página atual do servidor e a entrega à webview. */
  async load(extra: { keepScroll?: boolean; notice?: string; noticeLevel?: 'info' | 'warn' } = {}): Promise<void> {
    const { runner, manager } = this.deps;
    try {
      if ((await manager.driver(this.connectionId)).records) {
        await this.loadRecords(extra);
        return;
      }
      if (!this.info) {
        this.info = await runner.exclusive(this.connectionId, async (d) => {
          if (!d.tableInfo || !d.dialect) throw new Error(t('This connection type has no table data tab.'));
          this.dialect = d.dialect;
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
      const raw = await runner.exclusive(this.connectionId, (d) => d.execute(sql, { maxRows: pageSize + 1 }));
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
          })),
          fks: info.foreignKeys.map((f) => ({ columns: f.columns, label: `${label(f.refPath)}(${f.refColumns.join(', ')})`, refTable: label(f.refPath), refColumns: f.refColumns })),
          incoming: info.incoming.map((f) => ({ refColumns: f.refColumns, label: `${label(f.path)}(${f.columns.join(', ')})` })),
        },
      };
      this.loaded = true;
      this.lastMessage = message;
      this.rendered = undefined;
      this.post(message);
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      if (this.loaded) this.post({ type: 'table:status', level: 'error', message: text, rendered: true });
      else this.post({ type: 'error', title: this.title, message: text });
    } finally {
      this.resolveFirst();
    }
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
    const page = await runner.exclusive(this.connectionId, (d) => {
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
        columns: page.columns.map((c) => ({ name: c.name, type: c.type, family: c.family, nullable: c.nullable, pk: c.pk, auto: c.auto, editable: editable && c.editable })),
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

  private async onGoto(index: number, values: unknown): Promise<void> {
    const fk = this.info?.foreignKeys[index];
    if (!fk || !Array.isArray(values) || values.length !== fk.columns.length) return;
    await this.tabs.open(this.connectionId, { kind: 'table', path: fk.refPath }, {
      filter: (info, dialect) => equalsFilter(fk.refColumns, values, info.columns, dialect),
    });
  }

  /** A tabela de um caminho (colunas, chaves, chaves estrangeiras), lida uma vez por aba. */
  private async infoOf(path: string[]): Promise<TableInfo> {
    const key = path.join('|');
    const known = this.peekInfos.get(key);
    if (known) return known;
    const info = await this.deps.runner.exclusive(this.connectionId, async (d) => {
      if (!d.tableInfo) throw new Error(t('This connection type does not read the table schema.'));
      return d.tableInfo({ kind: 'table', path });
    });
    this.peekInfos.set(key, info);
    return info;
  }

  /**
   * "Espiar registro": lê a linha que uma chave estrangeira aponta e a entrega ao painel da grade. `from` é o painel de onde veio
   * (a chave estrangeira é a dele, não a da tabela da aba); sem `from`, é uma chave da tabela da aba.
   */
  private async onPeek(m: Record<string, unknown>): Promise<void> {
    const id = Number(m.id);
    if (!Number.isInteger(id) || id <= 0) return;
    try {
      const from = m.from === null || m.from === undefined ? undefined : Number(m.from);
      const source = from === undefined ? this.info : this.peeks.get(from)?.info;
      const fk = source?.foreignKeys[Number(m.index)];
      if (!source || !fk || !Array.isArray(m.values) || m.values.length !== fk.columns.length) throw new Error(t('Invalid relationship.'));
      const info = await this.infoOf(fk.refPath);
      const dialect = this.dialect;
      if (!dialect) throw new Error(t('The table has not been read yet.'));
      const filter = equalsFilter(fk.refColumns, m.values, info.columns, dialect);
      const sql = buildSelect(info, { filter, sort: [], page: 0, pageSize: PEEK_ROWS }, dialect);
      const raw = await this.deps.runner.exclusive(this.connectionId, (d) => d.execute(sql, { maxRows: PEEK_ROWS + 1 }));
      const more = raw.rows.length > PEEK_ROWS;
      const values = m.values;
      this.peeks.set(id, {
        info,
        open: async () => {
          await this.tabs.open(this.connectionId, { kind: 'table', path: fk.refPath }, { filter: (i, dia) => equalsFilter(fk.refColumns, values, i.columns, dia) });
        },
      });
      this.post({
        type: 'peek:result',
        id,
        title: label(info.path),
        columns: raw.columns.map((c) => {
          const meta = info.columns.find((x) => x.name === c.name);
          return { name: c.name, type: meta?.type ?? c.type, pk: meta?.primaryKey ?? false, fk: info.foreignKeys.flatMap((f, i) => (f.columns.includes(c.name) ? [i] : [])) };
        }),
        fks: info.foreignKeys.map((f) => ({ columns: f.columns, label: `${label(f.refPath)}(${f.refColumns.join(', ')})`, refTable: label(f.refPath), refColumns: f.refColumns })),
        rows: more ? raw.rows.slice(0, PEEK_ROWS) : raw.rows,
        more,
        durationMs: raw.durationMs,
      });
    } catch (e) {
      this.post({ type: 'peek:error', id, message: e instanceof Error ? e.message : String(e) });
    }
  }

  private async onIncoming(index: number, values: unknown): Promise<void> {
    const inc = this.info?.incoming[index];
    if (!inc || !Array.isArray(values) || values.length !== inc.refColumns.length) return;
    await this.tabs.open(this.connectionId, { kind: 'table', path: inc.path }, {
      filter: (info, dialect) => equalsFilter(inc.columns, values, info.columns, dialect),
    });
  }

  dispose(): void {
    this.panel.dispose();
  }
}

/** Abas de dados abertas. Abrir a mesma tabela sem filtro de novo só traz a aba existente para a frente. */
export class TableTabs implements vscode.Disposable {
  private readonly all = new Set<TableTab>();

  constructor(private readonly deps: Deps) {}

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
