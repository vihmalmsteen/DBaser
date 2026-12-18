import { randomUUID } from 'node:crypto';
import { t } from './i18n';
import type { ConnectionConfig, Driver, DriverFactory, Secrets } from './types';

/** Onde as conexões ficam guardadas. No VS Code: globalState + SecretStorage. Nos testes: memória. */
export interface ConnectionStore {
  load(): ConnectionConfig[];
  save(configs: ConnectionConfig[]): Promise<void>;
  getSecrets(id: string): Promise<Secrets>;
  setSecrets(id: string, secrets: Secrets): Promise<void>;
  deleteSecrets(id: string): Promise<void>;
}

export interface NewConnection {
  name: string;
  kind: string;
  options: ConnectionConfig['options'];
  secrets?: Secrets;
}

/** Id da conexão derivada de `id` para um escopo (ex.: um banco do PostgreSQL). */
export const scopedId = (id: string, scope: string) => `${id}#${scope}`;
const baseId = (id: string) => (id.includes('#') ? id.slice(0, id.indexOf('#')) : id);

/** A sessão da conexão: aberta, abrindo agora, ou fechada (nunca aberta, desconectada pela pessoa ou derrubada pelo servidor). */
export type ConnectionStatus = 'connected' | 'connecting' | 'disconnected';

export class ConnectionManager {
  private configs: ConnectionConfig[];
  private readonly factories = new Map<string, DriverFactory>();
  private readonly live = new Map<string, Promise<Driver>>();
  /** Os drivers cuja abertura terminou com sucesso (o que `live` guarda é a promessa, que também existe enquanto abre). */
  private readonly opened = new Map<string, Driver>();
  /** O motivo da última tentativa de conexão que falhou (some quando conecta). */
  private readonly failures = new Map<string, string>();
  private readonly listeners = new Set<() => void>();
  private readonly statusListeners = new Set<(id: string) => void>();
  /**
   * Conexões efêmeras: existem só enquanto alguém as usa (o DuckDB em memória de um notebook de pipeline). Não são gravadas, não
   * aparecem em `list()` (árvore, kernels) nem avisam mudança de status; `get`/`driver`/`disconnect` funcionam como nas outras.
   */
  private readonly ephemeral = new Map<string, ConnectionConfig>();

  constructor(private readonly store: ConnectionStore, factories: DriverFactory[]) {
    for (const f of factories) this.factories.set(f.kind, f);
    this.configs = store.load();
  }

  /** Devolve algo com `dispose()` — compatível com `vscode.Disposable` sem o núcleo depender do `vscode`. */
  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => void this.listeners.delete(listener) };
  }

  private fire(): void {
    for (const l of this.listeners) l();
  }

  /** Avisa quando a sessão de uma conexão abre, fecha, cai ou falha ao abrir (o id pode ser o de uma conexão derivada, `base#escopo`). */
  onDidChangeStatus(listener: (id: string) => void): { dispose(): void } {
    this.statusListeners.add(listener);
    return { dispose: () => void this.statusListeners.delete(listener) };
  }

  private fireStatus(id: string): void {
    if (this.ephemeral.has(id)) return;
    for (const l of this.statusListeners) l(id);
  }

  /** Registra uma conexão efêmera (ver `ephemeral`). O `kind` tem que ser de um driver conhecido; segredos não há. */
  addEphemeral(config: ConnectionConfig): void {
    if (!this.factories.has(config.kind)) throw new Error(t('Unknown connection type: {0}', config.kind));
    this.ephemeral.set(config.id, config);
  }

  /** Fecha e esquece uma conexão efêmera. */
  async removeEphemeral(id: string): Promise<void> {
    if (!this.ephemeral.has(id)) return;
    await this.disconnect(id);
    this.ephemeral.delete(id);
  }

  isEphemeral(id: string): boolean {
    return this.ephemeral.has(id);
  }

  /** Esta conexão tem sessão aberta? Uma sessão que o servidor derrubou conta como fechada. */
  status(id: string): ConnectionStatus {
    const driver = this.opened.get(id);
    if (driver) return driver.isAlive?.() === false ? 'disconnected' : 'connected';
    return this.live.has(id) ? 'connecting' : 'disconnected';
  }

  /** Por que a última tentativa de conectar falhou (ou `undefined`). */
  lastError(id: string): string | undefined {
    return this.failures.get(id);
  }

  /** Abre a sessão agora (sem esperar o primeiro uso). Se não conseguir, o erro sobe. */
  async connect(id: string): Promise<void> {
    await this.driver(id);
  }

  /**
   * Confere as sessões abertas e solta as que o servidor derrubou (o driver sabe, `isAlive() === false`), avisando quem mostra o
   * estado. Não consulta o servidor: só olha o que o driver já sabe. Devolve os ids que mudaram.
   */
  checkLiveness(): string[] {
    const dropped: string[] = [];
    for (const [id, driver] of this.opened) {
      if (driver.isAlive?.() !== false) continue;
      this.opened.delete(id);
      this.live.delete(id);
      void driver.disconnect().catch(() => undefined);
      dropped.push(id);
    }
    for (const id of dropped) this.fireStatus(id);
    return dropped;
  }

  list(): readonly ConnectionConfig[] {
    return this.configs;
  }

  /** Conexão pelo id. Ids derivados (`base#escopo`) devolvem a conexão base apontando para aquele banco. */
  get(id: string): ConnectionConfig | undefined {
    const direct = this.configs.find((c) => c.id === id) ?? this.ephemeral.get(id);
    if (direct || !id.includes('#')) return direct;
    const base = this.configs.find((c) => c.id === baseId(id));
    if (!base) return undefined;
    const scope = id.slice(id.indexOf('#') + 1);
    return { ...base, id, name: `${base.name} / ${scope}`, options: { ...base.options, database: scope, allDatabases: 'false' } };
  }

  factoryFor(kind: string): DriverFactory | undefined {
    return this.factories.get(kind);
  }

  allFactories(): DriverFactory[] {
    return [...this.factories.values()];
  }

  async add(input: NewConnection): Promise<ConnectionConfig> {
    if (!this.factories.has(input.kind)) throw new Error(t('Unknown connection type: {0}', input.kind));
    const config: ConnectionConfig = { id: randomUUID(), name: input.name, kind: input.kind, options: input.options };
    if (input.secrets && Object.keys(input.secrets).length > 0) await this.store.setSecrets(config.id, input.secrets);
    this.configs = [...this.configs, config];
    await this.store.save(this.configs);
    this.fire();
    return config;
  }

  /** Os segredos guardados da conexão (senha, string do Mongo...). Só para quem vai usá-los agora (testar a conexão, copiar a string). */
  secretsFor(id: string): Promise<Secrets> {
    return this.store.getSecrets(baseId(id));
  }

  /** Troca nome/opções (e, se informados, os segredos; `clearSecrets` apaga os que a pessoa mandou remover). Derruba a conexão aberta: a próxima chamada reconecta com os novos dados. */
  async update(id: string, changes: Partial<Pick<NewConnection, 'name' | 'options' | 'secrets'>> & { clearSecrets?: string[] }): Promise<ConnectionConfig> {
    const current = this.get(id);
    if (!current) throw new Error(t('Connection not found.'));
    const next: ConnectionConfig = {
      ...current,
      name: changes.name ?? current.name,
      options: changes.options ?? current.options,
    };
    const clear = changes.clearSecrets ?? [];
    if ((changes.secrets && Object.keys(changes.secrets).length > 0) || clear.length > 0) {
      const merged = { ...(await this.store.getSecrets(id)), ...changes.secrets };
      for (const key of clear) delete merged[key];
      await this.store.setSecrets(id, merged);
    }
    await this.disconnect(id);
    this.configs = this.configs.map((c) => (c.id === id ? next : c));
    await this.store.save(this.configs);
    this.fire();
    return next;
  }

  async remove(id: string): Promise<void> {
    await this.disconnect(id);
    this.configs = this.configs.filter((c) => c.id !== id);
    await this.store.save(this.configs);
    await this.store.deleteSecrets(id);
    this.fire();
  }

  /**
   * Driver conectado; conecta na primeira chamada e reaproveita nas seguintes (chamadas simultâneas esperam a mesma
   * conexão). Se o driver avisar que a conexão caiu (`isAlive() === false`), descarta e reconecta.
   */
  driver(id: string): Promise<Driver> {
    let pending = this.live.get(id);
    if (!pending) {
      const opening = this.open(id);
      pending = opening;
      this.live.set(id, opening);
      this.fireStatus(id); // conectando
      opening.then(
        (driver) => {
          if (this.live.get(id) !== opening) return; // foi desconectada enquanto abria
          this.opened.set(id, driver);
          this.failures.delete(id);
          this.fireStatus(id);
        },
        (e) => {
          if (this.live.get(id) !== opening) return;
          this.live.delete(id);
          this.failures.set(id, e instanceof Error ? e.message : String(e));
          this.fireStatus(id);
        },
      );
    }
    const current = pending;
    return current.then((driver) => {
      if (driver.isAlive?.() !== false) return driver;
      if (this.live.get(id) === current) {
        this.live.delete(id);
        this.opened.delete(id);
        void driver.disconnect().catch(() => undefined);
        this.fireStatus(id);
      }
      return this.driver(id); // chamadas simultâneas compartilham a conexão nova
    });
  }

  private async open(id: string): Promise<Driver> {
    const config = this.get(id);
    if (!config) throw new Error(t('Connection not found.'));
    const factory = this.factories.get(config.kind);
    if (!factory) throw new Error(t('No driver for "{0}".', config.kind));
    const driver = factory.create(config, this.ephemeral.has(id) ? {} : await this.store.getSecrets(baseId(id)));
    await driver.connect();
    return driver;
  }

  /** Fecha a sessão da conexão e as das derivadas dela (um banco do PostgreSQL aberto pela árvore, por exemplo). */
  async disconnect(id: string): Promise<void> {
    const ids = [id, ...[...this.live.keys()].filter((k) => k.startsWith(`${id}#`))];
    await Promise.all(
      ids.map(async (one) => {
        const pending = this.live.get(one);
        if (!pending) return;
        this.live.delete(one);
        this.opened.delete(one);
        this.failures.delete(one);
        this.fireStatus(one);
        try {
          await (await pending).disconnect();
        } catch {
          /* conexão que nem abriu ou que já caiu: nada a fazer */
        }
      }),
    );
  }

  async disposeAll(): Promise<void> {
    await Promise.all([...this.live.keys()].map((id) => this.disconnect(id)));
  }
}
