import { exec } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as vscode from 'vscode';
import { codexHome, codexSnippet, connectCodex } from '../core/codexConfig';
import type { ConnectionManager } from '../core/connections';
import { t, tn } from '../core/i18n';
import { mcpUrl, startMcpHttpServer, type RunningMcpServer } from '../core/mcpServer';
import { callMcpTool, MCP_INSTRUCTIONS, MCP_TOOLS, type McpHost, type McpRunInfo } from '../core/mcpTools';
import type { ConnectionConfig, Driver } from '../core/types';
import { McpAccessControl } from './mcpAccess';
import { McpView, type McpItem, type McpServerLook } from './mcpView';
import type { QueryRunner } from './runner';

// ---------------------------------------------------------------------------------------------------------------------
// Servidor MCP do DBaser no VS Code: liga/desliga pela configuração `dbaser.mcp.enabled`, guarda o token no cofre do VS Code,
// registra o servidor para o Copilot (chat do VS Code) e configura o Claude Code (`claude mcp add`, escopo do usuário) e o Codex (o
// `config.toml` dele, ver core/codexConfig.ts).
//
// Cada conexão liberada usa uma sessão PRÓPRIA do MCP (`lane`), separada da do editor: as transações e o modo só leitura dele não se
// misturam com os da pessoa. O DuckDB não abre o arquivo duas vezes, então lá o MCP divide a sessão do editor (uma coisa por vez).
// Toda escrita espera a pessoa aprovar num diálogo modal com o comando inteiro, menos nas conexões em que ela ligou o modo automático
// (o acesso de cada conexão: ver mcpAccess.ts). Tudo se gerencia na vista MCP da barra lateral (mcpView.ts) ou no menu da barra de status.
// ---------------------------------------------------------------------------------------------------------------------

/** Igual ao `contributes.mcpServerDefinitionProviders[].id` do package.json. */
const PROVIDER_ID = 'dbaser';
const LANE = 'mcp';
const TOKEN_KEY = 'dbaser.mcp.token';
const DEFAULT_PORT = 47317;
const DEFAULT_MAX_ROWS = 500;
/** Porta ocupada (outra janela do VS Code servindo, ou outro programa): tenta de novo a cada tanto. */
const RETRY_MS = 20_000;
/** Comando maior que isto vai para um editor ao lado, em vez de caber no diálogo. */
const DIALOG_MAX_CHARS = 1200;
const DIALOG_MAX_LINES = 20;
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{20,}$/;

type State = { kind: 'off' } | { kind: 'starting' } | { kind: 'on'; url: string } | { kind: 'busy'; port: number } | { kind: 'error'; message: string };

export interface McpDeps {
  context: vscode.ExtensionContext;
  manager: ConnectionManager;
  runner: QueryRunner;
  /** Cada consulta que o MCP executou (histórico, autocomplete). */
  onRun(info: McpRunInfo): void;
}

const config = () => vscode.workspace.getConfiguration('dbaser.mcp');
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class McpSupport implements vscode.Disposable {
  private server?: RunningMcpServer;
  private state: State = { kind: 'off' };
  private retry?: ReturnType<typeof setTimeout>;
  /** Cada `sync` incrementa: um início que terminou depois de outro `sync` é descartado. */
  private generation = 0;
  private tokenCache?: string;
  private readonly item: vscode.StatusBarItem;
  private readonly log: vscode.LogOutputChannel;
  private readonly changed = new vscode.EventEmitter<void>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly access: McpAccessControl;
  /** A vista MCP da barra lateral (os testes leem o que ela mostra e marcam as caixas por ela). */
  readonly view: McpView;

  private readonly host: McpHost = {
    shared: () => this.access.shared(),
    get: (id) => this.deps.manager.get(id),
    factoryFor: (kind) => this.deps.manager.factoryFor(kind),
    connected: (id) => this.deps.manager.status(id) === 'connected',
    session: (id, fn) => this.session(id, fn),
    confirm: (connection, statements, context) => this.confirm(connection, statements, context?.openTransaction === true),
    autoApprove: (id) => this.access.of(id) === 'auto',
    maxRows: () => {
      const n = config().get<number>('maxRows', DEFAULT_MAX_ROWS);
      return Number.isInteger(n) && n >= 1 ? n : DEFAULT_MAX_ROWS;
    },
    onRun: (info) => {
      if (info.auto) this.log.info(`Ran without asking (auto mode) [${this.deps.manager.get(info.connectionId)?.name ?? info.connectionId}]`);
      this.deps.onRun(info);
    },
    export: {
      // só pastas locais: o arquivo é gravado pelo processo da extensão, no disco desta máquina
      roots: () => (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath),
      maxRows: () => {
        const n = vscode.workspace.getConfiguration('dbaser').get<number>('exportMaxRows', 1_000_000);
        return Number.isInteger(n) && n >= 1 ? n : 1_000_000;
      },
      confirmOutside: (path, exists) => this.confirmOutside(path, exists),
    },
  };

  constructor(private readonly deps: McpDeps) {
    this.item = vscode.window.createStatusBarItem('dbaser.mcp', vscode.StatusBarAlignment.Right, 90);
    this.item.name = t('DBaser MCP server');
    this.item.command = 'dbaser.mcp.menu';
    this.log = vscode.window.createOutputChannel('DBaser MCP', { log: true });
    this.access = new McpAccessControl({
      state: deps.context.globalState,
      manager: deps.manager,
      log: this.log,
      onLost: async (ids) => void (await Promise.all(ids.map((id) => deps.manager.closeLane(LANE, id)))),
      onChange: () => this.render(),
    });
    this.view = new McpView({ manager: deps.manager, access: this.access, enabled: () => this.enabled(), url: () => mcpUrl(this.port()), look: () => this.look() });
    const cmd = (id: string, fn: (el?: McpItem) => unknown) => vscode.commands.registerCommand(id, fn);
    this.subscriptions.push(
      this.view,
      this.item,
      this.log,
      this.changed,
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('dbaser.mcp.enabled') || e.affectsConfiguration('dbaser.mcp.port')) void this.sync(true);
      }),
      // o token mudou noutra janela (novo token): o servidor desta janela passa a exigir o novo
      deps.context.secrets.onDidChange((e) => {
        if (e.key !== TOKEN_KEY) return;
        this.tokenCache = undefined;
        if (this.enabled()) void this.sync(true);
      }),
      deps.manager.onDidChange(() => this.render()),
      cmd('dbaser.mcp.menu', () => this.menu()),
      cmd('dbaser.mcp.chooseConnections', () => this.access.choose()),
      cmd('dbaser.mcp.turnOn', () => this.turnOn()),
      cmd('dbaser.mcp.turnOff', () => this.turnOff()),
      cmd('dbaser.mcp.autoOn', (el) => (el?.type === 'connection' ? this.access.turnOnAuto(el.config.id) : undefined)),
      cmd('dbaser.mcp.autoOff', (el) => (el?.type === 'connection' ? this.access.set(el.config.id, 'ask') : undefined)),
      cmd('dbaser.mcp.copyAddress', () => this.copyAddress()),
      cmd('dbaser.mcp.setupClaudeCode', () => this.setupClaudeCode()),
      cmd('dbaser.mcp.setupCodex', () => this.setupCodex()),
      cmd('dbaser.mcp.rotateToken', () => this.rotateToken()),
      cmd('dbaser.mcp.showLog', () => this.log.show()),
    );
    // Copilot (chat do VS Code): o servidor aparece sozinho na lista de servidores MCP, já com o token
    try {
      const version = String(deps.context.extension.packageJSON.version ?? '');
      this.subscriptions.push(
        vscode.lm.registerMcpServerDefinitionProvider(PROVIDER_ID, {
          onDidChangeMcpServerDefinitions: this.changed.event,
          provideMcpServerDefinitions: async () =>
            this.enabled() ? [new vscode.McpHttpServerDefinition('DBaser', vscode.Uri.parse(mcpUrl(this.port())), { Authorization: `Bearer ${await this.token()}` }, version)] : [],
        }),
      );
    } catch (e) {
      this.log.warn(`This editor does not accept MCP server definitions from extensions: ${errorText(e)}`);
    }
    void this.sync(false);
  }

  /** Estado do servidor (testes de integração): `on` com o endereço, `off`, `starting`, `busy` ou `error`. */
  get status(): { kind: State['kind']; url?: string } {
    return this.state.kind === 'on' ? { kind: 'on', url: this.state.url } : { kind: this.state.kind };
  }

  /** O token atual (testes de integração: o cliente de teste precisa dele). */
  currentToken(): Promise<string> {
    return this.token();
  }

  /** Troca as conexões liberadas e fecha as sessões do MCP das que saíram. */
  share(ids: string[]): Promise<void> {
    return this.access.share(ids);
  }

  dispose(): void {
    this.generation++;
    clearTimeout(this.retry);
    void this.server?.close();
    this.server = undefined;
    this.subscriptions.forEach((s) => s.dispose());
  }

  private enabled(): boolean {
    return config().get<boolean>('enabled', false) === true;
  }

  private port(): number {
    const p = config().get<number>('port', DEFAULT_PORT);
    return Number.isInteger(p) && p >= 1 && p <= 65535 ? p : DEFAULT_PORT;
  }

  private async token(): Promise<string> {
    if (this.tokenCache) return this.tokenCache;
    let token = await this.deps.context.secrets.get(TOKEN_KEY);
    // só [A-Za-z0-9_-] (base64url): o token entra na linha de comando do `claude mcp add`, que passa por um shell (ver setupClaudeCode)
    if (!token || !TOKEN_SHAPE.test(token)) {
      token = randomBytes(32).toString('base64url');
      await this.deps.context.secrets.store(TOKEN_KEY, token);
    }
    this.tokenCache = token;
    return token;
  }

  /** Sobe, derruba ou reinicia o servidor conforme a configuração. `notify`: avisa o VS Code que o endereço/token pode ter mudado. */
  private async sync(notify: boolean): Promise<void> {
    const generation = ++this.generation;
    clearTimeout(this.retry);
    if (this.server) {
      const old = this.server;
      this.server = undefined;
      await old.close();
    }
    if (notify) this.changed.fire();
    if (generation !== this.generation) return;
    if (!this.enabled()) {
      this.state = { kind: 'off' };
      this.render();
      await this.deps.manager.closeLane(LANE);
      return;
    }
    const port = this.port();
    // nova tentativa com a porta ocupada (mesma porta): continua mostrando "ocupada" em vez de piscar "iniciando"
    if (!(this.state.kind === 'busy' && this.state.port === port)) {
      this.state = { kind: 'starting' };
      this.render();
    }
    try {
      const server = await startMcpHttpServer({
        port,
        token: await this.token(),
        info: { name: 'dbaser', version: String(this.deps.context.extension.packageJSON.version ?? '0.0.0') },
        instructions: MCP_INSTRUCTIONS,
        tools: () => MCP_TOOLS,
        call: (name, args, signal) => this.call(name, args, signal),
        onError: (e) => this.log.error(`Request failed: ${errorText(e)}`),
      });
      if (generation !== this.generation) {
        await server.close();
        return;
      }
      this.server = server;
      this.state = { kind: 'on', url: server.url };
      this.log.info(`Listening on ${server.url}`);
    } catch (e) {
      if (generation !== this.generation) return;
      if ((e as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        // só avisa na primeira vez (as tentativas seguintes, a cada RETRY_MS, ficam quietas)
        if (this.state.kind !== 'busy') this.log.warn(`Port ${port} is in use (another VS Code window, or another program). Trying again every ${RETRY_MS / 1000} s.`);
        this.state = { kind: 'busy', port };
        this.retry = setTimeout(() => void this.sync(false), RETRY_MS);
      } else {
        this.state = { kind: 'error', message: errorText(e) };
        this.log.error(`Could not start: ${errorText(e)}`);
      }
    }
    this.render();
  }

  private stateText(): string {
    const n = this.access.shared().length;
    switch (this.state.kind) {
      case 'off':
        return t('The MCP server is off.');
      case 'starting':
        return t('Starting the MCP server…');
      case 'on':
        return tn('On at {1} · {0} connection shared', 'On at {1} · {0} connections shared', n, this.state.url);
      case 'busy':
        return t('Port {0} is in use (maybe by another VS Code window, which then serves the agents). Trying again…', this.state.port);
      case 'error':
        return t('The MCP server could not start: {0}', this.state.message);
    }
  }

  private look(): McpServerLook {
    const icon = (id: string, color?: string) => new vscode.ThemeIcon(id, color ? new vscode.ThemeColor(color) : undefined);
    const full = this.stateText();
    switch (this.state.kind) {
      case 'off':
        return { icon: icon('circle-outline'), short: t('off'), full };
      case 'starting':
        return { icon: icon('loading~spin'), short: t('starting…'), full };
      case 'on':
        return { icon: icon('pass-filled', 'testing.iconPassed'), short: t('on'), full };
      case 'busy':
        return { icon: icon('warning', 'list.warningForeground'), short: t('port {0} in use', this.state.port), full };
      case 'error':
        return { icon: icon('error', 'list.errorForeground'), short: t('could not start'), full };
    }
  }

  private render(): void {
    this.view.refresh();
    if (this.state.kind === 'off') {
      this.item.hide();
      return;
    }
    const n = this.access.shared().length;
    const auto = this.access.shared().filter((c) => this.access.of(c.id) === 'auto');
    this.item.text =
      this.state.kind === 'on' ? `$(radio-tower) MCP ${n}${auto.length > 0 ? ' $(zap)' : ''}` : this.state.kind === 'starting' ? '$(sync~spin) MCP' : this.state.kind === 'busy' ? '$(warning) MCP' : '$(error) MCP';
    const autoText = auto.length > 0 ? `\n${t('Auto mode (runs without asking): {0}', auto.map((c) => c.name).join(', '))}` : '';
    this.item.tooltip = `${t('DBaser MCP server')}\n${this.stateText()}${autoText}`;
    this.item.show();
  }

  private async call(name: string, args: Record<string, unknown>, signal: AbortSignal) {
    const started = Date.now();
    const out = await callMcpTool(this.host, name, args, signal);
    const target = `${typeof args.connection === 'string' ? ` [${args.connection}]` : ''}${typeof args.path === 'string' ? ` → ${args.path}` : ''}`;
    const query = typeof args.query === 'string' ? `\n${args.query.length > 2000 ? `${args.query.slice(0, 2000)}…` : args.query}` : '';
    const line = `${name}${target} ${Date.now() - started} ms${out.isError ? ` — ${out.text}` : ''}${query}`;
    if (out.isError) this.log.warn(line);
    else this.log.info(line);
    return out;
  }

  /** A sessão do MCP da conexão, uma operação por vez (na sessão única do DuckDB, na vez do editor). */
  private session<T>(id: string, fn: (driver: Driver) => Promise<T>): Promise<T> {
    if (this.deps.manager.singleSession(id)) return this.deps.runner.exclusiveWhenFree(id, fn);
    const run = (this.locks.get(id) ?? Promise.resolve()).then(async () => fn(await this.deps.manager.driver(id, LANE)));
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.locks.set(id, tail);
    void tail.then(() => {
      if (this.locks.get(id) === tail) this.locks.delete(id);
    });
    return run;
  }

  /** Pergunta à pessoa, num diálogo modal com o comando inteiro, se o agente pode executar algo que não é só leitura. */
  private async confirm(connection: ConnectionConfig, statements: string[], openTransaction = false): Promise<boolean> {
    const language = this.deps.manager.factoryFor(connection.kind)?.language ?? 'sql';
    const script = language === 'sql' ? statements.map((s) => `${s.replace(/;\s*$/, '')};`).join('\n') : statements.join(language === 'javascript' ? '\n\n' : '\n');
    const long = script.length > DIALOG_MAX_CHARS || script.split('\n').length > DIALOG_MAX_LINES;
    if (long) {
      const doc = await vscode.workspace.openTextDocument({ language, content: script });
      await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: true });
    }
    const run = t('Run');
    // dentro de uma transação que o agente deixou aberta até uma leitura pergunta: diz o porquê antes do comando
    const why = openTransaction ? `${t('A transaction the agent opened is still open on this connection, so every command asks until it is committed or rolled back.')}\n\n` : '';
    const choice = await vscode.window.showWarningMessage(
      t('An AI agent (MCP) wants to run this on "{0}". It may change data or the schema.', connection.name),
      {
        modal: true,
        detail:
          why +
          (long
            ? tn('The full script ({0} command) is open in the editor beside: read it before running.', 'The full script ({0} commands) is open in the editor beside: read it before running.', statements.length)
            : script),
      },
      run,
    );
    const ok = choice === run;
    this.log.info(`${ok ? 'Approved' : 'Refused'} by the user [${connection.name}]`);
    return ok;
  }

  /** Gravar fora das pastas do workspace: a pessoa vê o caminho e decide. */
  private async confirmOutside(path: string, exists: boolean): Promise<boolean> {
    const save = t('Save');
    const choice = await vscode.window.showWarningMessage(
      t('An AI agent (MCP) wants to save a query result outside the workspace.'),
      { modal: true, detail: exists ? `${path}\n\n${t('The file already exists and will be replaced.')}` : path },
      save,
    );
    const ok = choice === save;
    this.log.info(`${ok ? 'Approved' : 'Refused'} saving outside the workspace: ${path}`);
    return ok;
  }

  private async menu(): Promise<void> {
    type Item = vscode.QuickPickItem & { run?: () => unknown };
    const n = this.access.shared().length;
    const choose: Item = { label: t('$(checklist) Choose connections'), description: tn('{0} connection shared', '{0} connections shared', n), run: () => this.access.choose() };
    const items: Item[] = this.enabled()
      ? [
          choose,
          { label: `$(plug) ${t('Connect Claude Code')}`, description: t('adds DBaser to Claude Code (user scope)'), run: () => this.setupClaudeCode() },
          { label: `$(plug) ${t('Connect Codex')}`, description: t('adds DBaser to Codex (app, extension and terminal)'), run: () => this.setupCodex() },
          { label: `$(copy) ${t('Copy the server address')}`, description: mcpUrl(this.port()), run: () => this.copyAddress() },
          { label: `$(key) ${t('Generate a new token')}`, description: t('clients set up with the old one stop connecting'), run: () => this.rotateToken() },
          { label: `$(output) ${t('Show the log')}`, run: () => this.log.show() },
          { label: t('$(list-tree) Manage in the side bar'), description: t('the same options, with the auto mode of each connection'), run: () => vscode.commands.executeCommand(`${McpView.viewId}.focus`) },
          { label: t('$(debug-stop) Turn off the MCP server'), run: () => this.turnOff() },
        ]
      : [{ label: t('$(play) Turn on the MCP server'), description: t('lets AI agents (Claude Code, Codex, Copilot) use the connections you choose'), run: () => this.turnOn() }, choose];
    const pick = await vscode.window.showQuickPick(items, { title: t('DBaser MCP server'), placeHolder: this.stateText() });
    await pick?.run?.();
  }

  private async copyAddress(): Promise<void> {
    await vscode.env.clipboard.writeText(mcpUrl(this.port()));
    vscode.window.setStatusBarMessage(t('$(check) DBaser: MCP server address copied'), 4000);
  }

  private async turnOff(): Promise<void> {
    await config().update('enabled', false, vscode.ConfigurationTarget.Global);
  }

  private async turnOn(): Promise<void> {
    if (this.access.shared().length === 0 && !(await this.access.choose())) return;
    await config().update('enabled', true, vscode.ConfigurationTarget.Global);
    await this.offerClients(t('MCP server on at {0}. Copilot finds it by itself; Claude Code and Codex need to be connected once.', mcpUrl(this.port())));
  }

  /** Um aviso com os botões dos agentes que precisam ser configurados (endereço e token). */
  private async offerClients(message: string): Promise<void> {
    const claude = t('Connect Claude Code');
    const codex = t('Connect Codex');
    const choice = await vscode.window.showInformationMessage(message, claude, codex);
    if (choice === claude) await this.setupClaudeCode();
    else if (choice === codex) await this.setupCodex();
  }

  /** Acrescenta o DBaser aos servidores MCP do Claude Code (escopo do usuário), pela linha de comando `claude`. */
  private async setupClaudeCode(): Promise<void> {
    if (!this.enabled()) {
      void vscode.window.showWarningMessage(t('Turn on the MCP server first.'));
      return;
    }
    const token = await this.token();
    const url = mcpUrl(this.port()); // porta: inteiro validado
    // `exec` (com shell) e não `execFile`: no Windows o `claude` pode ser um .cmd, que o Node só executa por um shell. Por isso só
    // entram na linha a porta e o token, os dois com formato garantido (TOKEN_SHAPE).
    if (!TOKEN_SHAPE.test(token)) throw new Error('Unexpected token format.');
    const add = `claude mcp add --transport http --scope user dbaser ${url} --header "Authorization: Bearer ${token}"`;
    // a mensagem de erro do `exec` repete a linha de comando: o token não pode ir para o log nem para a tela
    const hide = (text: string) => text.split(token).join('***');
    const sh = (command: string) =>
      new Promise<void>((resolve, reject) =>
        exec(command, { timeout: 60_000, windowsHide: true }, (err, _out, stderr) => (err ? reject(new Error(hide(String(stderr).trim() || err.message))) : resolve())),
      );
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('Setting up Claude Code…') }, async () => {
        await sh('claude mcp remove --scope user dbaser').catch(() => undefined); // já configurado antes (outra porta ou token)
        await sh(add);
      });
      this.log.info('Claude Code set up (user scope).');
      void vscode.window.showInformationMessage(t('Claude Code is set up: DBaser is one of its MCP servers (user scope). Start a new Claude Code session to load the tools.'));
    } catch (e) {
      this.log.warn(`claude mcp add failed: ${errorText(e)}`);
      const copy = t('Copy the command');
      const choice = await vscode.window.showWarningMessage(
        t('Could not run the "claude" command ({0}). Copy the command and run it in a terminal where Claude Code is installed.', errorText(e)),
        copy,
      );
      if (choice === copy) await vscode.env.clipboard.writeText(add);
    }
  }

  /** Acrescenta o DBaser aos servidores MCP do Codex, no `config.toml` que o aplicativo, a extensão e o terminal dividem. */
  private async setupCodex(): Promise<void> {
    if (!this.enabled()) {
      void vscode.window.showWarningMessage(t('Turn on the MCP server first.'));
      return;
    }
    const server = { url: mcpUrl(this.port()), token: await this.token() };
    const home = codexHome();
    let problem: string;
    if (existsSync(home)) {
      try {
        const file = await connectCodex(home, server);
        this.log.info(`Codex set up (${file}).`);
        void vscode.window.showInformationMessage(t('Codex is set up: DBaser is one of its MCP servers. Restart Codex, or start a new session in the terminal, to load the tools.'));
        return;
      } catch (e) {
        problem = t('Could not change the Codex configuration in {0}: {1}. Nothing was changed. Copy the DBaser part and paste it there.', home, errorText(e));
      }
    } else problem = t('Codex was not found on this computer: the folder {0} does not exist. If it is somewhere else, copy the configuration and paste it into its config.toml.', home);
    this.log.warn(`Codex was not set up: ${problem}`);
    const copy = t('Copy the configuration');
    if ((await vscode.window.showWarningMessage(problem, copy)) === copy) await vscode.env.clipboard.writeText(codexSnippet(server));
  }

  private async rotateToken(): Promise<void> {
    const generate = t('Generate');
    const ok = await vscode.window.showWarningMessage(
      t('Generate a new token? Clients set up with the current one (Claude Code, Codex) stop connecting until they are set up again. Copilot picks it up by itself.'),
      { modal: true },
      generate,
    );
    if (ok !== generate) return;
    this.tokenCache = randomBytes(32).toString('base64url');
    await this.deps.context.secrets.store(TOKEN_KEY, this.tokenCache); // onDidChange reinicia o servidor com ele
    this.log.info('New token generated.');
    await this.offerClients(t('New token generated.'));
  }
}
