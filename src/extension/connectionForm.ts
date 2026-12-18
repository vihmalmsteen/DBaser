import { basename, dirname } from 'node:path';
import * as vscode from 'vscode';
import { buildDraft, initialValues, suggestName, type FormValues } from '../core/connectionDraft';
import { buildConnectionString, parseConnectionString } from '../core/connectionUrl';
import type { ConnectionManager } from '../core/connections';
import { t } from '../core/i18n';
import { discoverInEnv, mergeCandidates, parseDotenv, type EnvCandidate } from '../core/envDiscovery';
import { PANEL_STATE_VERSION, parseFormState, type FormPanelState } from '../core/panelState';
import type { ConnectionConfig, DriverFactory, FieldSpec, Secrets } from '../core/types';
import { connectionHtml } from './connectionHtml';

// ---------------------------------------------------------------------------------------------------------------------
// O formulário de nova conexão / editar conexão: uma aba do editor (webview). Ao contrário das caixas de pergunta do topo, a aba não fecha
// ao trocar de janela, então dá para copiar e colar usuário, senha e nomes longos. A lógica de verdade (validar, separar segredos) é
// `core/connectionDraft`; aqui só se liga isso ao VS Code: cofre de segredos, diálogos de arquivo, teste de conexão, área de transferência.
// ---------------------------------------------------------------------------------------------------------------------

export type FormMessage = Record<string, unknown>;

interface Deps {
  manager: ConnectionManager;
  extensionUri: vscode.Uri;
  /** Uma conexão foi criada ou salva (a árvore a mostra e expande). */
  onSaved?: (config: ConnectionConfig) => void;
}

const strings = (values: unknown): FormValues => {
  const out: FormValues = {};
  if (values && typeof values === 'object') {
    for (const [k, v] of Object.entries(values as Record<string, unknown>)) {
      if (typeof v === 'string') out[k] = v;
      else if (Array.isArray(v)) out[k] = v.filter((x): x is string => typeof x === 'string');
    }
  }
  return out;
};

/** Procura conexões nos arquivos `.env` do projeto (`.env`, `.env.local`, `.env.production`...; os de exemplo ficam de fora). */
export async function scanEnvFiles(): Promise<{ candidates: EnvCandidate[]; reason?: string }> {
  if (!vscode.workspace.workspaceFolders?.length) return { candidates: [], reason: t('Open a folder in VS Code to search for .env files.') };
  const found = await vscode.workspace.findFiles('**/.env*', '**/{node_modules,.git,dist,build,out,vendor,.next,.venv,venv,target,coverage}/**', 80);
  const files = found.filter((u) => /^\.env(\.[A-Za-z0-9_-]+)*$/.test(basename(u.fsPath)) && !/\.(example|sample|template|dist|defaults?)$/i.test(basename(u.fsPath)));
  const lists: EnvCandidate[][] = [];
  for (const uri of files.slice(0, 40)) {
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);
      if (bytes.length > 256 * 1024) continue; // um .env de verdade é pequeno
      lists.push(discoverInEnv(parseDotenv(Buffer.from(bytes).toString('utf8')), vscode.workspace.asRelativePath(uri, false), dirname(uri.fsPath)));
    } catch {
      /* arquivo que sumiu ou sem permissão: segue */
    }
  }
  const candidates = mergeCandidates(lists);
  if (candidates.length > 0) return { candidates };
  return { candidates, reason: files.length > 0 ? t('Read {0} .env file(s), but found no connection variables (DATABASE_URL, DB_HOST, DB_USER...).', files.length) : t('No .env file found in this project.') };
}

/** `servidor:porta/banco · usuário ana`, sem senha, para o cartão de uma conexão descoberta. */
function describeCandidate(c: EnvCandidate): string {
  if (c.kind === 'mongodb') return buildConnectionString('mongodb', {}, c.secrets) ?? 'MongoDB';
  if (c.kind === 'sqlite' || c.kind === 'duckdb') return c.options.path ?? '';
  const o = c.options;
  return [`${o.host ?? 'localhost'}${o.port ? `:${o.port}` : ''}${o.database ? `/${o.database}` : ''}`, o.user ? t('user {0}', o.user) : ''].filter(Boolean).join(' · ');
}

/** Abre uma conexão de teste com o que está no formulário (sem gravar nada) e diz se deu certo. */
async function testConnection(factory: DriverFactory, options: ConnectionConfig['options'], secrets: Secrets): Promise<{ ok: boolean; message: string }> {
  const driver = factory.create({ id: `teste-${Date.now()}`, name: 'teste', kind: factory.kind, options }, secrets);
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      driver.connect(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(t('Took more than 30 s to connect.'))), 30_000);
      }),
    ]);
    const version = await driver.serverVersion?.().catch(() => undefined);
    return { ok: true, message: version ? t('Connected · {0} {1}.', factory.label.replace(/\s*\(.*\)$/, ''), version) : t('Connected.') };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  } finally {
    clearTimeout(timer);
    await driver.disconnect().catch(() => undefined);
  }
}

export class FormPanel {
  readonly panel: vscode.WebviewPanel;
  /** Tudo o que a extensão mandou à página (os testes de integração conferem aqui, sem depender da página). */
  readonly sent: FormMessage[] = [];
  private ready = false;
  private disposed = false;
  private queue: FormMessage[] = [];
  /** Segredos que vieram de uma string colada ou de um .env: valem no Testar/Salvar enquanto a pessoa não digitar outro. */
  private carried: Record<string, string> = {};
  private carriedKind?: string;
  private candidates = new Map<string, EnvCandidate>();
  private focus?: 'discover';

  constructor(
    private readonly forms: ConnectionForms,
    private readonly deps: Deps,
    readonly editing?: ConnectionConfig,
    focus?: 'discover',
    /** O painel que o VS Code recriou ao reabrir a janela (`ConnectionForms.restore`); sem ele, abre um novo. */
    existing?: vscode.WebviewPanel,
    /** A pasta da árvore onde a conexão nova nasce ("Nova conexão aqui" numa pasta). */
    readonly folder?: string,
  ) {
    this.focus = focus;
    const media = vscode.Uri.joinPath(deps.extensionUri, 'media');
    const title = editing ? t('Edit: {0}', editing.name) : t('New connection');
    const webviewOptions = { enableScripts: true, localResourceRoots: [media] };
    // retainContextWhenHidden: o que foi digitado fica ao trocar de aba ou de janela
    this.panel = existing ?? vscode.window.createWebviewPanel(ConnectionForms.viewType, title, vscode.ViewColumn.Active, { ...webviewOptions, retainContextWhenHidden: true });
    if (existing) {
      existing.webview.options = webviewOptions;
      existing.title = title;
    }
    this.panel.iconPath = vscode.Uri.joinPath(media, 'icon.svg');
    this.panel.webview.html = connectionHtml(this.panel.webview, (f) => this.panel.webview.asWebviewUri(vscode.Uri.joinPath(media, f)));
    this.panel.webview.onDidReceiveMessage((m: FormMessage) => void this.handle(m));
    this.panel.onDidDispose(() => {
      this.disposed = true;
      forms.forget(this);
    });
  }

  private post(message: FormMessage): void {
    this.sent.push(message);
    if (this.ready) this.deliver(message);
    else this.queue.push(message);
  }

  /** A aba pode ter sido fechada no meio de um teste ou de uma busca: a mensagem se perde, sem erro. */
  private deliver(message: FormMessage): void {
    if (this.disposed) return;
    this.panel.webview.postMessage(message).then(undefined, () => undefined);
  }

  reveal(): void {
    this.panel.reveal(undefined, false);
  }

  /** O que a página manda (e o que os testes simulam): toda a lógica passa por aqui. */
  async handle(m: FormMessage): Promise<void> {
    try {
      await this.dispatch(m);
    } catch (e) {
      this.post({ type: 'failed', message: e instanceof Error ? e.message : String(e) });
    }
  }

  private factory(kind: unknown): DriverFactory {
    const f = typeof kind === 'string' ? this.deps.manager.factoryFor(kind) : undefined;
    if (!f) throw new Error(t('Unknown connection type.'));
    return f;
  }

  /** Os segredos que valem para `kind` agora: os guardados (edição) e os que vieram de uma string/.env. */
  private async knownSecrets(kind: string): Promise<{ stored: Secrets; carried: Secrets }> {
    const stored = this.editing ? await this.deps.manager.secretsFor(this.editing.id) : {};
    return { stored, carried: this.carriedKind === kind ? this.carried : {} };
  }

  private async draftOf(kind: unknown, values: unknown, clear: unknown) {
    const factory = this.factory(kind);
    const { stored, carried } = await this.knownSecrets(factory.kind);
    const secretKeys = [...new Set([...Object.keys(stored), ...Object.keys(carried)])];
    const clearList = Array.isArray(clear) ? clear.filter((x): x is string => typeof x === 'string') : [];
    const draft = buildDraft(factory, strings(values), this.editing || secretKeys.length > 0 ? { secretKeys } : undefined, clearList);
    return { factory, draft, stored, carried };
  }

  private async dispatch(m: FormMessage): Promise<void> {
    switch (m.type) {
      case 'ready': {
        this.ready = true;
        // a página guarda (setState) o que o VS Code devolve ao reabrir a janela; só o formulário, nunca o que foi digitado
        const state: FormPanelState = { v: PANEL_STATE_VERSION, ...(this.editing ? { editing: this.editing.id } : {}) };
        if (!this.disposed) this.panel.webview.postMessage({ type: 'persist', state }).then(undefined, () => undefined);
        const kinds = this.deps.manager.allFactories().map((f) => ({ kind: f.kind, label: f.label, icon: f.icon ?? 'database', fields: f.fields }));
        if (this.editing) {
          const factory = this.factory(this.editing.kind);
          const secretsSet = Object.fromEntries(Object.keys(await this.deps.manager.secretsFor(this.editing.id)).map((k) => [k, true]));
          this.post({ type: 'init', mode: 'edit', kinds, kind: factory.kind, values: initialValues(factory, this.editing.options), secretsSet, name: this.editing.name });
        } else {
          this.post({ type: 'init', mode: 'new', kinds, ...(this.focus ? { focus: this.focus } : {}) });
        }
        for (const queued of this.queue.splice(0)) this.deliver(queued);
        if (!this.editing) void this.handle({ type: 'discover' });
        break;
      }
      case 'discover': {
        const { candidates, reason } = await scanEnvFiles();
        this.candidates = new Map(candidates.map((c) => [c.id, c]));
        this.post({
          type: 'discovered',
          items: candidates.map((c) => {
            const factory = this.deps.manager.factoryFor(c.kind);
            return {
              id: c.id,
              kind: c.kind,
              label: factory?.label ?? c.kind,
              title: suggestName(factory?.label ?? c.kind, c.options),
              detail: describeCandidate(c),
              hasPassword: !!(c.secrets.password ?? c.secrets.uri),
              sources: c.sources.map((s) => `${s.file} (${s.vars.join(', ')})`),
              notes: c.notes ?? [],
            };
          }),
          ...(reason ? { reason } : {}),
        });
        break;
      }
      case 'parse': {
        const parsed = typeof m.text === 'string' ? parseConnectionString(m.text) : undefined;
        if (!parsed || !this.deps.manager.factoryFor(parsed.kind)) {
          this.post({ type: 'parseFailed' });
          break;
        }
        if (this.editing && parsed.kind !== this.editing.kind) {
          this.post({ type: 'failed', message: t('That string is for {0}, and this connection is for {1}.', this.deps.manager.factoryFor(parsed.kind)!.label, this.deps.manager.factoryFor(this.editing.kind)?.label) });
          break;
        }
        this.carried = parsed.secrets;
        this.carriedKind = parsed.kind;
        this.post({ type: 'prefill', kind: parsed.kind, values: parsed.options, secretsSet: Object.fromEntries(Object.keys(parsed.secrets).map((k) => [k, true])), keepKind: !!this.editing, message: t('Filled in from the string. Check it and save.') });
        break;
      }
      case 'useCandidate':
      case 'addCandidate': {
        const c = typeof m.id === 'string' ? this.candidates.get(m.id) : undefined;
        if (!c) throw new Error(t('That connection is no longer in the list. Search again.'));
        const factory = this.factory(c.kind);
        if (m.type === 'useCandidate') {
          this.carried = c.secrets;
          this.carriedKind = c.kind;
          this.post({ type: 'prefill', kind: c.kind, values: c.options, secretsSet: Object.fromEntries(Object.keys(c.secrets).map((k) => [k, true])), message: t('Filled in from {0}. Check it, test it and save.', c.sources[0]!.file) });
          break;
        }
        const draft = buildDraft(factory, c.options, { secretKeys: Object.keys(c.secrets) });
        if (!draft.ok) throw new Error(t('Data is missing to create this connection: {0} Use "Review".', Object.values(draft.errors).join(' ')));
        const name = suggestName(factory.label, draft.options);
        const config = await this.deps.manager.add({ name, kind: factory.kind, options: draft.options, secrets: c.secrets, ...(this.folder ? { folder: this.folder } : {}) });
        this.post({ type: 'added', id: c.id, name });
        void vscode.window.showInformationMessage(t('Connection "{0}" created.', name));
        this.deps.onSaved?.(config);
        break;
      }
      case 'suggest': {
        const factory = this.factory(m.kind);
        const draft = buildDraft(factory, strings(m.values));
        this.post({ type: 'suggested', kind: factory.kind, name: suggestName(factory.label, draft.options) });
        break;
      }
      case 'pickFile': {
        const field: FieldSpec | undefined = this.factory(m.kind).fields.find((f) => f.key === m.key);
        if (!field || (field.type !== 'file' && field.type !== 'files')) throw new Error(t('Invalid field.'));
        if (m.mode === 'new') {
          const uri = await vscode.window.showSaveDialog({ title: field.label, ...(field.filters ? { filters: field.filters } : {}), saveLabel: t('Create') });
          if (uri) this.post(field.type === 'files' ? { type: 'picked', key: field.key, values: [uri.fsPath] } : { type: 'picked', key: field.key, value: uri.fsPath });
          break;
        }
        const uris = await vscode.window.showOpenDialog({ title: field.label, canSelectMany: field.type === 'files', canSelectFiles: true, canSelectFolders: false, ...(field.filters ? { filters: field.filters } : {}) });
        if (!uris?.length) break;
        this.post(field.type === 'files' ? { type: 'picked', key: field.key, values: uris.map((u) => u.fsPath) } : { type: 'picked', key: field.key, value: uris[0]!.fsPath });
        break;
      }
      case 'test': {
        const { factory, draft, stored, carried } = await this.draftOf(m.kind, m.values, m.clear);
        if (!draft.ok) {
          this.post({ type: 'errors', errors: draft.errors });
          break;
        }
        const secrets: Secrets = { ...stored, ...carried, ...draft.secrets };
        for (const key of draft.clearSecrets) delete secrets[key];
        this.post({ type: 'testResult', ...(await testConnection(factory, draft.options, secrets)) });
        break;
      }
      case 'copy': {
        const { factory, draft, stored, carried } = await this.draftOf(m.kind, m.values, m.clear);
        const secrets: Secrets = { ...stored, ...carried, ...draft.secrets };
        const text = buildConnectionString(factory.kind, draft.options, secrets, { password: m.includePassword === true });
        if (!text) {
          this.post({ type: 'copyResult', ok: false, message: t('{0} has no connection string (URL).', factory.label) });
          break;
        }
        await vscode.env.clipboard.writeText(text);
        const hasPassword = !!(secrets.password ?? secrets.token) || /:\/\/[^/@]*:[^@/]*@/.test(secrets.uri ?? '');
        this.post({ type: 'copyResult', ok: true, message: t('Copied{0}: {1}', hasPassword ? ` (${m.includePassword === true ? t('with password') : t('without password')})` : '', text) });
        break;
      }
      case 'save': {
        const { factory, draft, carried } = await this.draftOf(m.kind, m.values, m.clear);
        const name = typeof m.name === 'string' ? m.name.trim() : '';
        const errors = { ...draft.errors, ...(name ? {} : { name: t('Give the connection a name.') }) };
        if (Object.keys(errors).length > 0) {
          this.post({ type: 'errors', errors });
          break;
        }
        const secrets: Secrets = { ...carried, ...draft.secrets };
        let config: ConnectionConfig;
        if (this.editing) {
          config = await this.deps.manager.update(this.editing.id, { name, options: draft.options, secrets, clearSecrets: draft.clearSecrets });
        } else {
          config = await this.deps.manager.add({ name, kind: factory.kind, options: draft.options, secrets, ...(this.folder ? { folder: this.folder } : {}) });
        }
        this.post({ type: 'saved', id: config.id });
        void vscode.window.showInformationMessage(this.editing ? t('Connection "{0}" saved.', name) : t('Connection "{0}" created.', name));
        this.deps.onSaved?.(config);
        this.panel.dispose();
        break;
      }
      case 'cancel':
        this.panel.dispose();
        break;
      default:
        break;
    }
  }
}

/** As abas do formulário abertas (uma de "nova conexão" e uma por conexão sendo editada). */
export class ConnectionForms implements vscode.Disposable {
  static readonly viewType = 'dbaser.connection';
  private readonly panels = new Set<FormPanel>();

  constructor(private readonly deps: Deps) {}

  /**
   * O VS Code reabriu a janela com o formulário aberto (`WebviewPanelSerializer`): volta o mesmo formulário, em branco ("nova conexão")
   * ou com a conexão que estava sendo editada como está gravada. O que tinha sido digitado e não salvo não volta. Estado que não serve, conexão
   * que não existe mais ou formulário igual já aberto: a aba fecha.
   */
  restore(panel: vscode.WebviewPanel, state: unknown): FormPanel | undefined {
    const s = parseFormState(state);
    const editing = s?.editing !== undefined ? this.deps.manager.get(s.editing) : undefined;
    const duplicate = [...this.panels].some((p) => (s?.editing === undefined ? !p.editing : p.editing?.id === s.editing));
    if (!s || (s.editing !== undefined && !editing) || duplicate) {
      panel.dispose();
      return undefined;
    }
    const form = new FormPanel(this, this.deps, editing, undefined, panel);
    this.panels.add(form);
    return form;
  }

  list(): FormPanel[] {
    return [...this.panels];
  }

  /** "Nova conexão". Se a aba já está aberta, só a traz para a frente (com `focus: 'discover'` leva a página às conexões do projeto). */
  openNew(options: { focus?: 'discover'; folder?: string } = {}): FormPanel {
    const existing = [...this.panels].find((p) => !p.editing && p.folder === options.folder);
    if (existing) {
      existing.reveal();
      if (options.focus === 'discover') void existing.handle({ type: 'discover' });
      return existing;
    }
    const panel = new FormPanel(this, this.deps, undefined, options.focus, undefined, options.folder);
    this.panels.add(panel);
    return panel;
  }

  openEdit(config: ConnectionConfig): FormPanel {
    const existing = [...this.panels].find((p) => p.editing?.id === config.id);
    if (existing) {
      existing.reveal();
      return existing;
    }
    const panel = new FormPanel(this, this.deps, config);
    this.panels.add(panel);
    return panel;
  }

  forget(panel: FormPanel): void {
    this.panels.delete(panel);
  }

  dispose(): void {
    for (const p of [...this.panels]) p.panel.dispose();
  }
}
