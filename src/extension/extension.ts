import './i18nSetup'; // first: plugs the translator in before the other modules run
import { resolve as resolvePath } from 'node:path';
import * as vscode from 'vscode';
import { ConnectionManager, scopedId } from '../core/connections';
import { dumpFlavor } from '../core/dump';
import { t, tn } from '../core/i18n';
import { splitStatements, statementAt } from '../core/sql';
import type { ConnectionConfig, NodeRef, QueryResult } from '../core/types';
import { tokenOptionsFor } from '../core/completion';
import { builtinFactories } from '../drivers';
import { CompletionProvider } from './completion';
import { ParameterInfoProvider } from './parameterInfo';
import { SqlFormatter } from './formatting';
import { DataCompare } from './compareView';
import { ErdPanels } from './erdView';
import { FileEditors } from './fileEditor';
import { isDatabaseFile, openDatabaseFiles } from './databaseFiles';
import { EditorBindings } from './editorBindings';
import { Exporter } from './exporter';
import { GRID_PREF_KEYS } from './gridMessages';
import { limitOf, QueryLimit } from './rowLimit';
import { UnsavedQueries } from './unsavedQueries';
import { isReadOnlyStatement } from '../core/explain';
import { QueryHistory } from '../core/history';
import { showHistory } from './historyView';
import { NotebookSupport } from './notebook';
import { MAP_PREF_KEYS, MapStreets } from './mapTiles';
import { NotebookOutputs } from './notebookOutputs';
import { Dashboards } from './dashboard';
import { configureSshHosts } from './sshHosts';
import { PlanDocs } from './planView';
import { McpSupport } from './mcp';
import { QueryRunner, type RunInfo } from './runner';
import { ResultsView, type PanelMessage } from './resultsView';
import { VsCodeConnectionStore } from './store';
import { TableTabs } from './tableView';
import { GridRelations, type FilterFn } from './relations';
import { ConnectionsTree, type TreeElement } from './tree';
import { buildConnectionString, hasPasswordInString } from '../core/connectionUrl';
import { ConnectionForms } from './connectionForm';
import { askMissingSecrets, moveToSettings } from './connectionSync';
import { dumpCommand } from './dumpCommand';
import { ResultCommit } from './resultCommit';
import { invalidateEditCache } from './resultEdit';
import { PipelineView } from './pipelineView';
import { PipelineObjects } from './pipelineObjects';

/** O que `activate` devolve: usado pelos testes de integração, não é API pública. */
export interface DbaserApi {
  manager: ConnectionManager;
  runSql(connectionId: string, sql: string): Promise<QueryResult | undefined>;
  history: QueryHistory;
  lastPanelMessage(): PanelMessage | undefined;
  panelRendered(): ResultsView['rendered'];
  tree: ConnectionsTree;
  /** A vista da árvore de conexões (para os testes expandirem nós). */
  treeView: vscode.TreeView<TreeElement>;
  tableTabs: TableTabs;
  completion: CompletionProvider;
  plans: PlanDocs;
  compare: DataCompare;
  notebooks: NotebookSupport;
  notebookOutputs: NotebookOutputs;
  /** A vista do grafo do pipeline (painel Pipeline). */
  pipelineView: PipelineView;
  /** A vista Objetos do painel Pipeline. */
  pipelineObjects: PipelineObjects;
  /** Os painéis (.dbdash) abertos. */
  dashboards: Dashboards;
  erd: ErdPanels;
  /** Último estado enviado pelos ganchos de teste do painel de resultados. */
  resultsTestState(): unknown;
  /** Gancho de teste do painel de resultados (ver ResultsView.test). */
  resultsTest(op: Record<string, unknown>, wait?: 'ack' | 'reply'): Promise<Record<string, any>>;
  /** Cópia das consultas sem nome que ainda não foram salvas (ver UnsavedQueries). */
  unsaved: UnsavedQueries;
  /** Os arquivos de dados abertos com o DBaser (Explorer). Usado pelos testes. */
  fileEditors: FileEditors;
  /** O formulário de nova/editar conexão (as abas abertas; os testes mandam mensagens a elas). */
  forms: ConnectionForms;
  /** A conexão que a pessoa ligou a um editor (só a escolha dela, sem o palpite da única conexão SQL). Usado pelos testes. */
  bindingOf(doc: vscode.TextDocument): string | undefined;
  /** O servidor MCP (estado, token, conexões liberadas, a vista da barra lateral). Usado pelos testes. */
  mcp: Pick<McpSupport, 'status' | 'currentToken' | 'share' | 'view'>;
}

let manager: ConnectionManager | undefined;
let unsavedQueries: UnsavedQueries | undefined;

export function activate(context: vscode.ExtensionContext): DbaserApi {
  const store = new VsCodeConnectionStore(context);
  const mgr = new ConnectionManager(store, builtinFactories);
  mgr.askSecrets = askMissingSecrets;
  manager = mgr;

  const results = new ResultsView(context.extensionUri);
  const runner = new QueryRunner(mgr, results);
  const bindings = new EditorBindings(context, mgr);
  const unsaved = new UnsavedQueries(context, bindings, mgr);
  unsavedQueries = unsaved;
  const completion = new CompletionProvider(mgr, bindings);
  const plans = new PlanDocs();
  const erd = new ErdPanels({ manager: mgr, runner, extensionUri: context.extensionUri, state: context.globalState, openTable: (id, ref) => tableTabs.open(id, ref),
    openText: async (id, what, content) => {
      const doc = await vscode.workspace.openTextDocument({ language: what === 'ddl' ? 'sql' : 'markdown', content: what === 'mermaid' ? '```mermaid\n' + content + '```\n' : content });
      if (what === 'ddl') await bindings.set(doc, id);
      await vscode.window.showTextDocument(doc, { preview: false });
    },
  });
  const compare = new DataCompare(mgr, runner, bindings);
  configureSshHosts(context);
  const tree = new ConnectionsTree(mgr);
  const history = new QueryHistory(
    { get: () => context.globalState.get('dbaser.history'), set: (e) => context.globalState.update('dbaser.history', e) },
    () => vscode.workspace.getConfiguration('dbaser').get<number>('historyLimit', 500),
  );
  const recordRun = (info: RunInfo & { via?: 'mcp' }) => {
    // O que mudou o schema (CREATE/ALTER/DROP...) deixa o autocomplete desatualizado.
    if (info.ok && /^\s*(create|alter|drop|rename|truncate|attach|detach|use)\b/i.test(info.text)) completion.invalidate(info.connectionId);
    const config = mgr.get(info.connectionId);
    if (config) void history.add({ at: new Date().toISOString(), connectionId: config.id, connectionName: config.name, text: info.text, ok: info.ok, durationMs: info.durationMs, rows: info.rows, error: info.error, ...(info.via ? { via: info.via } : {}) });
  };
  runner.onRun = recordRun;
  // servidor MCP (desligado até a pessoa ligar): o que os agentes executam também vai para o histórico, marcado
  const mcp = new McpSupport({ context, manager: mgr, runner, onRun: (info) => recordRun({ ...info, via: 'mcp' }) });
  const exporter = new Exporter(runner, results);
  results.onExport = (view, format) => exporter.exportPanel(view, format);
  results.onRows = (request) => exporter.panelRows(request);
  const queryLimit = new QueryLimit(runner, results);
  results.onLimit = (value, dirty) => queryLimit.change(value, dirty);
  const resultCommit = new ResultCommit(runner, results);
  results.onCommit = (changes) => resultCommit.commit(changes);
  // chaves estrangeiras do resultado (SELECT de uma tabela só): espiar o registro referenciado, ir até ele, quem referencia
  const openFiltered = (id: string, ref: NodeRef, filter: FilterFn) => tableTabs.open(id, ref, { filter });
  const resultRelations = new GridRelations(
    { runner, openTable: openFiltered },
    () => (results.relations && results.source ? { connectionId: results.source.connectionId, fks: results.relations.fks, incoming: results.relations.incoming } : undefined),
    (m) => results.notify(m),
  );
  results.onRelation = (m) => resultRelations.handle(m);
  // as saídas dos notebooks usam a mesma grade (renderizador de notebook) e o mesmo exportador/limite do painel
  const streets = new MapStreets(context);
  const notebookOutputs = new NotebookOutputs(mgr, runner, exporter, queryLimit, openFiltered, streets);
  const notebooks = new NotebookSupport(mgr, runner, notebookOutputs, context.extension.id, (id) => completion.invalidate(id), context.extensionPath);
  // painéis: gráficos, tabelas e textos de células de notebooks numa tela só
  const dashboards = new Dashboards({ context, manager: mgr, runner, notebooks, exporter, streets });
  // um arquivo que o pipeline gravou: as conexões de arquivos que o listam o mostram (relidas, sem fechar a árvore)
  notebooks.onFilesWritten = (paths) => {
    const norm = (p: string) => (process.platform === 'win32' ? resolvePath(p).toLowerCase() : resolvePath(p));
    const written = new Set(paths.map(norm));
    for (const c of mgr.list()) {
      if (c.kind !== 'files') continue;
      const files = Array.isArray(c.options.files) ? c.options.files : c.options.files ? [c.options.files] : [];
      if (files.some((f) => written.has(norm(f)))) void tree.reloadConnection(c.id);
    }
  };
  // o grafo do pipeline do notebook .dbnb em uso, numa vista do painel do DBaser
  const pipelineView = new PipelineView(context.extensionUri, notebooks);
  // as tabelas do notebook (DuckDB dele e as gravadas em conexões): abrir, renomear, apagar
  const pipelineObjects = new PipelineObjects({
    manager: mgr,
    runner,
    notebooks,
    graph: pipelineView,
    openTable: (id, ref) => tableTabs.open(id, ref),
    onSchemaChange: (id) => completion.invalidate(id),
  });
  bindings.notebookConnection = (doc) => notebooks.connectionOfCell(doc);
  completion.notebookTables = (id) => notebooks.pendingTables(id);
  const tableTabs = new TableTabs({
    manager: mgr,
    runner,
    extensionUri: context.extensionUri,
    onExport: (tab, view, format) => exporter.exportTab(tab, view, format),
    onRows: (tab, request) => exporter.tabRows(tab, request),
  });

  // arquivos de dados do Explorer abertos com o DBaser, na aba de dados
  const fileEditors = new FileEditors({ manager: mgr, runner, tabs: tableTabs });

  // arrastar e soltar organiza conexões e pastas; várias de uma vez (Ctrl/Shift+clique)
  const treeView = vscode.window.createTreeView('dbaser.connections', { treeDataProvider: tree, showCollapseAll: true, dragAndDropController: tree, canSelectMany: true });
  const liveness = setInterval(() => mgr.checkLiveness(), 5000);

  // Nova conexão / editar: um formulário numa aba do editor (não fecha ao trocar de janela). Ao salvar, a árvore mostra a conexão.
  const forms = new ConnectionForms({
    manager: mgr,
    extensionUri: context.extensionUri,
    onSaved: (config) => {
      setTimeout(() => {
        const el = tree.connectionElement(config.id);
        if (el) void treeView.reveal(el, { select: true, focus: false }).then(undefined, () => undefined);
      }, 300);
    },
  });

  const syncContext = () => void vscode.commands.executeCommand('setContext', 'dbaser.hasConnections', mgr.list().length > 0);
  syncContext();

  const cmd = (id: string, fn: (...args: any[]) => unknown) => vscode.commands.registerCommand(id, fn);

  /** Plano de execução do comando sob o cursor (ou da seleção), aberto num documento de texto ao lado. */
  const explain = async (analyze: boolean, uri?: vscode.Uri) => {
    // Pelos menus do editor o VS Code passa o arquivo; pela paleta/atalho vale o editor ativo.
    const editor = (uri instanceof vscode.Uri ? vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === uri.toString()) : undefined) ?? vscode.window.activeTextEditor;
    if (!editor || !bindings.isQueryDoc(editor.document)) return;
    const { document, selection } = editor;
    const id = bindings.get(document) ?? (await bindings.choose(document));
    const config = id ? mgr.get(id) : undefined;
    if (!id || !config) return;
    const work = runner
      .exclusive(id, async (driver) => {
        if (!driver.explain) throw new Error(t('{0} has no execution plan.', mgr.factoryFor(config.kind)?.label ?? config.kind));
        const picked = selection.isEmpty ? splitStatements(document.getText(), driver.splitOptions) : splitStatements(document.getText(selection), driver.splitOptions);
        const statement = selection.isEmpty ? statementAt(picked, document.offsetAt(selection.active)) : picked.length === 1 ? picked[0] : undefined;
        if (!statement) throw new Error(selection.isEmpty ? t('There is no command to explain.') : t('Select a single command (or leave the cursor inside one).'));
        if (analyze) {
          if (!isReadOnlyStatement(statement.text, tokenOptionsFor(config.kind))) {
            throw new Error(t('EXPLAIN ANALYZE really runs the command: it is only accepted for SELECT/WITH without writes. Use "Explain Execution Plan" (estimated).'));
          }
          const go = await vscode.window.showWarningMessage(t('EXPLAIN ANALYZE really runs the query (it can be slow and load the database). Continue?'), { modal: true }, t('Run'));
          if (!go) return undefined;
        }
        const text = await driver.explain(statement.text, { analyze });
        return { sql: statement.text, text };
      })
      .then(async (out) => {
        if (!out) return;
        const title = `${t('Plan - {0}', config.name)}${analyze ? ' (ANALYZE)' : ''}`;
        await plans.open(title, `${analyze ? t('-- {0}: actual plan (ANALYZE)', config.name) : t('-- {0}: estimated plan', config.name)}
${out.sql.replace(/^/gm, '-- ')}

${out.text}
`);
      })
      .catch((e) => void vscode.window.showErrorMessage(t('Execution plan: {0}', e instanceof Error ? e.message : e)));
    vscode.window.setStatusBarMessage(t('$(sync~spin) DBaser: requesting the plan…'), work);
    await work;
  };
  /**
   * O que o dump pedido na linha da conexão pega: ela mesma quando é um banco só (SQLite, DuckDB); num servidor, o banco que ela mostra,
   * ou o que a pessoa escolher entre eles.
   */
  const dumpScope = async (el: TreeElement & { type: 'connection' }): Promise<TreeElement | undefined> => {
    const { config } = el;
    const erdMode = mgr.factoryFor(config.kind)?.erd;
    if (erdMode === 'root' || erdMode === 'both' || !dumpFlavor(config.kind)) return el; // sem dump: quem avisa é o dumpCommand
    const children = await vscode.window.withProgress({ location: { viewId: 'dbaser.connections' } }, () => tree.getChildren(el));
    const failed = children.find((e) => e.type === 'error');
    if (failed?.type === 'error') {
      void vscode.window.showErrorMessage(t('Could not connect to "{0}": {1}', config.name, failed.message));
      return undefined;
    }
    // no MySQL cada banco é um "esquema"
    const databases = children.flatMap((e) => (e.type === 'node' && (e.node.ref.kind === 'database' || e.node.ref.kind === 'schema') ? [e] : []));
    if (databases.length <= 1) return databases[0] ?? el;
    const pick = await vscode.window.showQuickPick(
      databases.map((e) => ({ label: `$(database) ${e.node.label}`, description: e.node.description, el: e })),
      { title: t('Dump of {0}', config.name), placeHolder: t('Which database?') },
    );
    return pick?.el;
  };
  /** Conecta, se ainda não está conectada, e abre a conexão na árvore (se não conseguir, diz por quê). */
  const connect = async (el: TreeElement & { type: 'connection' }): Promise<void> => {
    const { id, name } = el.config;
    if (mgr.status(id) !== 'connected') {
      let ok = true;
      await vscode.window.withProgress({ location: { viewId: 'dbaser.connections' } }, async () => {
        try {
          await mgr.connect(id);
        } catch (e) {
          ok = false;
          void vscode.window.showErrorMessage(t('Could not connect to "{0}": {1}', name, e instanceof Error ? e.message : e));
        }
      });
      if (!ok) return;
    }
    await treeView.reveal(el, { expand: true, select: false, focus: false }).then(undefined, () => undefined);
  };
  /** Vai até a conexão na árvore (abrindo a barra do DBaser, se estiver em outra) e a conecta. */
  const showConnection = async (config: ConnectionConfig): Promise<void> => {
    const el = tree.connectionElement(config.id);
    if (el?.type !== 'connection') return;
    await treeView.reveal(el, { select: true, focus: true }).then(undefined, () => undefined);
    await connect(el);
  };
  const connectionIdOf = (el?: TreeElement) =>
    el?.type === 'connection' ? el.config.id : el?.type === 'node' ? (el.node.scope ? scopedId(el.connectionId, el.node.scope) : el.connectionId) : undefined;

  context.subscriptions.push(
    mcp,
    tree,
    tableTabs,
    bindings,
    unsaved,
    completion,
    plans,
    compare,
    notebooks,
    notebookOutputs,
    pipelineView,
    pipelineObjects,
    erd,
    fileEditors,
    vscode.window.registerCustomEditorProvider(FileEditors.viewType, fileEditors, { webviewOptions: { retainContextWhenHidden: true } }),
    // um arquivo de dados abre na grade; um banco (SQLite, DuckDB), na conexão dele, que é criada se ainda não existe
    cmd('dbaser.openFile', async (uri?: vscode.Uri, selected?: readonly vscode.Uri[]) => {
      const uris = selected?.length ? selected : uri ? [uri] : [];
      await fileEditors.open(uris);
      await openDatabaseFiles(uris.filter(isDatabaseFile), { manager: mgr, show: showConnection });
    }),
    cmd('dbaser.chooseSheet', (uri?: vscode.Uri) => fileEditors.chooseSheet(uri)),
    vscode.workspace.registerTextDocumentContentProvider(PlanDocs.scheme, plans),
    mgr.onDidChange(syncContext),
    // preferências da grade (limites de linhas): valem para o painel e para todas as abas de dados abertas
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (MAP_PREF_KEYS.some((k) => e.affectsConfiguration(k))) notebookOutputs.pushPrefs();
      if (!GRID_PREF_KEYS.some((k) => e.affectsConfiguration(k))) return;
      results.pushPrefs();
      tableTabs.pushPrefs();
      notebookOutputs.pushPrefs();
    }),
    treeView,
    vscode.window.registerFileDecorationProvider(tree.decorations),
    // o servidor pode derrubar uma sessão sem avisar: de tempos em tempos vê o que o driver já sabe e apaga o ponto verde
    { dispose: () => clearInterval(liveness) },
    vscode.window.registerWebviewViewProvider(ResultsView.viewId, results, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewViewProvider(PipelineView.viewId, pipelineView, { webviewOptions: { retainContextWhenHidden: true } }),
    // abas que voltam ao recarregar a janela ou fechar e abrir o VS Code (sem isso o VS Code deixava o grupo do editor vazio)
    vscode.window.registerWebviewPanelSerializer(ErdPanels.viewType, { deserializeWebviewPanel: async (panel, state) => void erd.restore(panel, state) }),
    vscode.window.registerWebviewPanelSerializer(TableTabs.viewType, { deserializeWebviewPanel: async (panel, state) => void tableTabs.restore(panel, state) }),
    vscode.window.registerWebviewPanelSerializer(ConnectionForms.viewType, { deserializeWebviewPanel: async (panel, state) => void forms.restore(panel, state) }),
    vscode.languages.registerCodeLensProvider([{ language: 'sql' }, { language: 'javascript' }, { language: 'dbaser-redis' }], bindings),
    vscode.languages.registerCompletionItemProvider({ language: 'sql' }, completion, '.', ' ', '('),
    vscode.languages.registerSignatureHelpProvider({ language: 'sql' }, new ParameterInfoProvider(completion), { triggerCharacters: ['(', ','], retriggerCharacters: [')'] }),
    new SqlFormatter(completion),
    vscode.languages.registerCompletionItemProvider({ language: 'javascript' }, completion, '.', '$', '{', ',', ' '),
    vscode.languages.registerCompletionItemProvider({ language: 'dbaser-redis' }, completion),

    forms,
    cmd('dbaser.addConnection', () => void forms.openNew()),
    // ---- organizar: pastas, mover, ordem ----
    cmd('dbaser.addConnectionHere', (el?: TreeElement) => void forms.openNew(el?.type === 'folder' ? { folder: el.folder.id } : {})),
    cmd('dbaser.newFolder', async (el?: TreeElement) => {
      const parent = el?.type === 'folder' ? el.folder.id : el?.type === 'connection' ? el.config.folder : undefined;
      const name = await vscode.window.showInputBox({
        title: parent ? t('New folder in {0}', mgr.folderPath(parent)) : t('New folder'),
        prompt: t('Folders only organize the tree: connections inside keep working the same.'),
        validateInput: (v) => mgr.folderNameProblem(v, parent),
      });
      if (name === undefined) return;
      const folder = await mgr.addFolder(name, parent);
      const created = tree.folderElement(folder.id);
      if (created) await treeView.reveal(created, { select: true, focus: true, expand: true });
    }),
    cmd('dbaser.renameFolder', async (el?: TreeElement) => {
      if (el?.type !== 'folder') return;
      const name = await vscode.window.showInputBox({
        title: t('Rename folder {0}', el.folder.name),
        value: el.folder.name,
        validateInput: (v) => (v.trim() === el.folder.name ? undefined : mgr.folderNameProblem(v, el.folder.parent, el.folder.id)),
      });
      if (name !== undefined && name.trim() !== el.folder.name) await mgr.renameFolder(el.folder.id, name);
    }),
    cmd('dbaser.deleteFolder', async (el?: TreeElement) => {
      if (el?.type !== 'folder') return;
      const inside = mgr.list().filter((c) => c.folder === el.folder.id).length + mgr.folders().filter((f) => f.parent === el.folder.id).length;
      if (inside > 0) {
        const yes = t('Delete folder');
        const where = el.folder.parent ? mgr.folderPath(el.folder.parent) : t('the top of the tree');
        const answer = await vscode.window.showWarningMessage(
          t('Delete the folder {0}?', el.folder.name),
          { modal: true, detail: t('No connection is deleted: what is inside goes to {0}.', where) },
          yes,
        );
        if (answer !== yes) return;
      }
      await mgr.removeFolder(el.folder.id);
    }),
    cmd('dbaser.moveToFolder', async (el?: TreeElement, selected?: readonly TreeElement[]) => {
      const items = (selected && selected.length > 0 ? selected : el ? [el] : []).filter((e) => e.type === 'connection' || e.type === 'folder');
      if (items.length === 0) return;
      // uma pasta não vai para dentro dela mesma nem de uma filha
      const moving = new Set(items.flatMap((e) => (e.type === 'folder' ? [e.folder.id] : [])));
      const blocked = (id: string) => {
        for (let f: string | undefined = id, guard = 0; f && guard < 50; f = mgr.folder(f)?.parent, guard++) if (moving.has(f)) return true;
        return false;
      };
      type Pick = vscode.QuickPickItem & { folder?: string; create?: boolean };
      const picks: Pick[] = [
        { label: `$(root-folder) ${t('Top of the tree')}` },
        ...mgr.folders().filter((f) => !blocked(f.id)).map((f) => ({ label: `$(folder) ${mgr.folderPath(f.id)}`, folder: f.id })),
        { label: '', kind: vscode.QuickPickItemKind.Separator },
        { label: `$(new-folder) ${t('New folder…')}`, create: true },
      ];
      const pick = await vscode.window.showQuickPick(picks, { title: tn('Move {0} item to…', 'Move {0} items to…', items.length) });
      if (!pick) return;
      let folder = pick.folder;
      if (pick.create) {
        const name = await vscode.window.showInputBox({ title: t('New folder'), validateInput: (v) => mgr.folderNameProblem(v, undefined) });
        if (name === undefined) return;
        folder = (await mgr.addFolder(name)).id;
      }
      try {
        for (const e of items) {
          if (e.type === 'connection') await mgr.moveConnection(e.config.id, { folder });
          else if (e.type === 'folder') await mgr.moveFolder(e.folder.id, { folder });
        }
      } catch (err) {
        void vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
      }
    }),
    cmd('dbaser.moveUp', (el?: TreeElement) => (el?.type === 'connection' ? mgr.shift(el.config.id, -1) : el?.type === 'folder' ? mgr.shift(el.folder.id, -1) : undefined)),
    cmd('dbaser.moveDown', (el?: TreeElement) => (el?.type === 'connection' ? mgr.shift(el.config.id, 1) : el?.type === 'folder' ? mgr.shift(el.folder.id, 1) : undefined)),
    cmd('dbaser.discoverConnections', () => void forms.openNew({ focus: 'discover' })),
    cmd('dbaser.refresh', async () => {
      // Derruba conexões vivas para que o refresh enxergue mudanças feitas fora (arquivos recriados, schema alterado).
      await tree.reload();
      completion.invalidate();
    }),
    cmd('dbaser.refreshConnection', async (el: TreeElement) => {
      if (el?.type !== 'connection') return;
      const { id, kind } = el.config;
      // a conexão de arquivos reconecta para reler os arquivos: com uma consulta rodando, isso a interromperia
      if (kind === 'files' && runner.isBusy(id)) {
        void vscode.window.showWarningMessage(t('A query is already running on this connection.'));
        return;
      }
      await tree.refreshConnection(id);
      completion.invalidate(id);
      if (mgr.status(id) === 'connected') invalidateEditCache(await mgr.driver(id));
    }),
    cmd('dbaser.editConnection', (el: TreeElement) => {
      if (el?.type === 'connection') forms.openEdit(el.config);
    }),
    cmd('dbaser.copyConnectionString', async (el: TreeElement) => {
      if (el?.type !== 'connection') return;
      const { config } = el;
      const secrets = await mgr.secretsFor(config.id);
      // a senha entra na string só se a pessoa quiser: por padrão fica de fora (a string pode ir para um chat, um documento, um código)
      let withPassword = false;
      if (hasPasswordInString(config.kind, secrets)) {
        const pick = await vscode.window.showQuickPick(
          [
            { label: t('$(eye-closed) Without the password'), description: t('recommended: it can be pasted into a chat, document or code'), value: false },
            { label: t('$(key) With the password'), description: t('the password goes to the clipboard as plain text'), value: true },
          ],
          { title: t('Copy connection string'), placeHolder: config.name },
        );
        if (!pick) return;
        withPassword = pick.value;
      }
      const text = buildConnectionString(config.kind, config.options, secrets, { password: withPassword });
      if (!text) {
        void vscode.window.showInformationMessage(t('{0} has no connection string (URL).', mgr.factoryFor(config.kind)?.label ?? config.kind));
        return;
      }
      await vscode.env.clipboard.writeText(text);
      vscode.window.setStatusBarMessage(t('$(check) DBaser: connection string of "{0}" copied{1}', config.name, hasPasswordInString(config.kind, secrets) ? ` (${withPassword ? t('with password') : t('without password')})` : ''), 5000);
    }),
    cmd('dbaser.removeConnection', async (el: TreeElement) => {
      if (el?.type !== 'connection') return;
      const ok = await vscode.window.showWarningMessage(t('Remove the connection "{0}"?', el.config.name), { modal: true }, t('Remove'));
      if (ok) await mgr.remove(el.config.id);
    }),
    cmd('dbaser.connect', async (el: TreeElement) => {
      if (el?.type === 'connection') await connect(el);
    }),
    cmd('dbaser.disconnect', async (el: TreeElement) => {
      const id = connectionIdOf(el);
      if (!id) return;
      if (runner.isBusy(id)) {
        const disconnect = t('Disconnect');
        const ok = await vscode.window.showWarningMessage(t('A query is running on this connection. Disconnecting will interrupt it.'), { modal: true }, disconnect);
        if (ok !== disconnect) return;
      }
      await mgr.disconnect(id); // a árvore se atualiza sozinha: ponto, ícone, botão, e a conexão fecha
    }),
    cmd('dbaser.newQuery', async (el?: TreeElement) => {
      const id = connectionIdOf(el);
      const config = id ? mgr.get(id) : undefined;
      const doc = await vscode.workspace.openTextDocument({ language: config ? bindings.languageOf(config) : 'sql', content: '' });
      if (id) await bindings.set(doc, id);
      await vscode.window.showTextDocument(doc);
    }),
    cmd('dbaser.selectConnection', async () => {
      const doc = vscode.window.activeTextEditor?.document;
      if (doc) await bindings.choose(doc);
    }),
    cmd('dbaser.runQuery', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || !bindings.isQueryDoc(editor.document)) return;
      // Numa célula de notebook o resultado abre dentro do próprio notebook, logo abaixo da célula (é executar a célula), e não no painel de baixo.
      // O atalho Ctrl+Enter é o mesmo nos dois lugares; sem isto ele mandava a consulta da célula para o painel e a célula ficava sem saída.
      if (editor.document.uri.scheme === 'vscode-notebook-cell') {
        await vscode.commands.executeCommand('notebook.cell.execute');
        return;
      }
      const { document, selection } = editor;
      const id = bindings.get(document) ?? (await bindings.choose(document));
      if (!id) return;
      const script = selection.isEmpty
        ? { text: document.getText(), offset: document.offsetAt(selection.active) }
        : { text: document.getText(selection) };
      await runner.run(id, script, mgr.get(id)?.name ?? t('Result'));
    }),
    cmd('dbaser.cancelQuery', () => runner.cancel()),
    cmd('dbaser.explainQuery', (uri?: vscode.Uri) => explain(false, uri)),
    cmd('dbaser.explainAnalyze', (uri?: vscode.Uri) => explain(true, uri)),
    cmd('dbaser.exportResults', () => exporter.exportPanel()),
    cmd('dbaser.showHistory', () => showHistory(history, mgr, bindings)),
    cmd('dbaser.clearHistory', async () => {
      const ok = await vscode.window.showWarningMessage(t('Delete all the query history?'), { modal: true }, t('Clear'));
      if (ok) await history.clear();
    }),
    cmd('dbaser.openTable', async (el: TreeElement) => {
      if (el?.type !== 'node') return;
      await tableTabs.open(el.connectionId, el.node.ref);
    }),
    cmd('dbaser.compareSelect', (el: TreeElement) => {
      if (el?.type === 'node') compare.select(connectionIdOf(el)!, el.node.ref);
    }),
    cmd('dbaser.compareWith', async (el: TreeElement) => {
      if (el?.type === 'node') await compare.compareWith(connectionIdOf(el)!, el.node.ref);
    }),
    cmd('dbaser.compareClear', () => compare.clear()),
    cmd('dbaser.openDiagram', (el: TreeElement) => {
      const id = connectionIdOf(el);
      if (!id) return;
      // Nó com escopo (um banco do PostgreSQL) vive numa conexão derivada: o diagrama é do banco inteiro. O nó do próprio banco
      // (`path` vazio, PostgreSQL sem "todos os bancos") também: não é um esquema.
      const whole = el.type !== 'node' || !!el.node.scope || (el.node.ref.kind === 'database' && el.node.ref.path.length === 0);
      erd.open(id, whole ? undefined : (el as { node: { ref: NodeRef } }).node.ref);
    }),
    cmd('dbaser.dump', async (clicked: TreeElement) => {
      const el = clicked?.type === 'connection' ? await dumpScope(clicked) : clicked;
      const id = connectionIdOf(el);
      if (!el || !id) return;
      // o mesmo escopo do diagrama ER: a conexão, um banco/esquema, ou o banco inteiro de uma sessão com escopo
      const whole = el.type !== 'node' || !!el.node.scope || (el.node.ref.kind === 'database' && el.node.ref.path.length === 0);
      const base = mgr.get(id)?.name ?? '';
      const name = el.type === 'node' ? `${base} › ${el.node.label}` : base;
      await dumpCommand(
        { manager: mgr, runner, state: context.globalState },
        { connectionId: id, ...(whole ? {} : { ref: (el as { node: { ref: NodeRef } }).node.ref }), ...(el.type === 'node' && el.node.scope ? { scoped: true } : {}), name },
      );
    }),
    cmd('dbaser.newNotebook', async (el?: TreeElement) => {
      await notebooks.create(el?.type === 'connection' ? el.config.id : el?.type === 'node' ? el.connectionId : undefined);
    }),
    cmd('dbaser.previewTable', async (el: TreeElement) => {
      if (el?.type !== 'node') return;
      const driver = await mgr.driver(el.connectionId).catch(() => undefined);
      const limit = limitOf('previewRows').rows;
      const sql = await driver?.previewQuery?.(el.node.ref, limit);
      if (sql) await runner.run(el.connectionId, { text: sql }, el.node.label, { record: false });
    }),
    cmd('dbaser.showDefinition', async (el: TreeElement) => {
      if (el?.type !== 'node') return;
      try {
        const driver = await mgr.driver(el.connectionId);
        if (!driver.definition) throw new Error(t('This connection type does not show definitions.'));
        const text = await driver.definition(el.node.ref);
        // um editor SQL novo, já ligado à conexão: dá para ler, copiar e rodar (recriar o objeto) de lá
        const doc = await vscode.workspace.openTextDocument({ language: 'sql', content: text });
        await bindings.set(doc, el.connectionId);
        await vscode.window.showTextDocument(doc, { preview: false });
      } catch (e) {
        void vscode.window.showErrorMessage(t('Could not read the definition of "{0}": {1}', el.node.label, e instanceof Error ? e.message : e));
      }
    }),
    cmd('dbaser.copyName', async (el: TreeElement) => {
      if (el?.type === 'node') await vscode.env.clipboard.writeText(el.node.ref.copyText ?? el.node.ref.path.join('.'));
    }),
  );

  void moveToSettings(store, mgr);
  unsaved.start(); // recupera as consultas sem nome que o VS Code não guardou (ver UnsavedQueries)

  return {
    manager: mgr,
    history,
    runSql: (connectionId, sql) => runner.run(connectionId, { text: sql }, 'API'),
    lastPanelMessage: () => results.last,
    panelRendered: () => results.rendered,
    tree,
    treeView,
    tableTabs,
    completion,
    plans,
    compare,
    notebooks,
    notebookOutputs,
    dashboards,
    pipelineView,
    pipelineObjects,
    erd,
    resultsTestState: () => results.testState,
    resultsTest: (op, wait) => results.test(op, wait),
    unsaved,
    fileEditors,
    forms,
    bindingOf: (doc) => bindings.explicit(doc),
    mcp,
  };
}

export async function deactivate(): Promise<void> {
  await unsavedQueries?.shutdown(); // por último a cópia das consultas sem nome, antes de o host morrer
  await manager?.disposeAll();
}
