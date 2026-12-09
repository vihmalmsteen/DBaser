import { t } from '../core/i18n';
import { openTunnel, type SshSettings, type Tunnel } from '../core/tunnel';
import type { ConnectionConfig, FieldSpec } from '../core/types';

/** prefer = tenta TLS (sem validar o certificado) e cai para texto simples se o servidor não tiver TLS, como psql/mysql. */
export type SslMode = 'disable' | 'prefer' | 'require' | 'verify';

const SSL_CHOICES: FieldSpec['choices'] = [
  { value: 'prefer', label: t('Use SSL if the server offers it (recommended)') },
  { value: 'disable', label: t('No SSL') },
  { value: 'require', label: t('SSL, without validating the certificate') },
  { value: 'verify', label: t('SSL, validating the certificate') },
];

export interface ServerFieldDefaults {
  port: string;
  user: string;
  /** Redis: o usuário (ACL) é opcional. */
  userOptional?: boolean;
  /** Redis: o "banco" é um número. */
  databaseIsNumber?: boolean;
  /** Modos de SSL oferecidos (padrão: todos). Redis não tem o `prefer`. */
  sslModes?: SslMode[];
  /** Rótulo do campo de banco; `required` quando o servidor não tem um padrão sensato. */
  databaseLabel?: string;
  databaseDefault?: string;
  ssl?: SslMode;
  /** PostgreSQL: oferece listar todos os bancos do servidor na árvore (cada um abre numa sessão própria). */
  allDatabases?: boolean;
}

/** Formulário comum aos bancos de servidor (host, porta, usuário, senha, banco, SSL). */
export function serverFields(d: ServerFieldDefaults): FieldSpec[] {
  return [
    { key: 'host', label: t('Server (host)'), type: 'text', required: true, default: 'localhost' },
    { key: 'port', label: t('Port'), type: 'number', required: true, default: d.port },
    { key: 'user', label: t('User'), type: 'text', required: !d.userOptional, default: d.user || undefined },
    { key: 'password', label: t('Password'), type: 'password', secret: true },
    {
      key: 'database',
      label: d.databaseLabel ?? t('Database'),
      type: d.databaseIsNumber ? 'number' : 'text',
      default: d.databaseDefault,
    },
    ...(d.allDatabases
      ? [
          {
            key: 'allDatabases',
            label: t('Databases shown in the tree'),
            type: 'choice' as const,
            choices: [
              { value: 'false', label: t('Only the given database') },
              { value: 'true', label: t('All databases on the server') },
            ],
            default: 'false',
          },
        ]
      : []),
    {
      key: 'ssl',
      label: t('Secure connection (SSL/TLS)'),
      type: 'choice',
      choices: d.sslModes ? SSL_CHOICES!.filter((c) => d.sslModes!.includes(c.value as SslMode)) : SSL_CHOICES,
      default: d.ssl ?? 'prefer',
    },
    ...sshFields(),
  ];
}

const SSH_ON = { key: 'ssh', equals: 'true' } as const;

/** Campos do túnel SSH: uma pergunta ("usar túnel?") e, só se sim, as de servidor/usuário/credencial. */
export function sshFields(): FieldSpec[] {
  return [
    {
      key: 'ssh',
      label: t('SSH tunnel (the server and port above are then reached from the SSH server)'),
      type: 'choice',
      choices: [
        { value: 'false', label: t('No tunnel (direct connection)') },
        { value: 'true', label: t('Connect through an SSH server') },
      ],
      default: 'false',
    },
    { key: 'sshHost', label: t('SSH: server (host)'), type: 'text', required: true, when: SSH_ON },
    { key: 'sshPort', label: t('SSH: port'), type: 'number', required: true, default: '22', when: SSH_ON },
    { key: 'sshUser', label: t('SSH: user'), type: 'text', required: true, when: SSH_ON },
    {
      key: 'sshAuth',
      label: t('SSH: how to authenticate'),
      type: 'choice',
      choices: [
        { value: 'key', label: t('Private key (file)') },
        { value: 'password', label: t('Password') },
        { value: 'agent', label: t('SSH agent (OpenSSH ssh-agent / Pageant)') },
      ],
      default: 'key',
      when: SSH_ON,
    },
    { key: 'sshKey', label: t('SSH: private key file'), type: 'file', when: { key: 'sshAuth', equals: 'key' } },
    { key: 'sshPassphrase', label: t('SSH: key passphrase (leave blank if none)'), type: 'password', secret: true, when: { key: 'sshAuth', equals: 'key' } },
    { key: 'sshPassword', label: t('SSH: password'), type: 'password', secret: true, when: { key: 'sshAuth', equals: 'password' } },
  ];
}

/** Configuração do túnel SSH da conexão, se ela usa um. */
export function sshSettings(config: ConnectionConfig, secrets: Record<string, string>): SshSettings | undefined {
  const o = config.options;
  const str = (k: string) => (typeof o[k] === 'string' && (o[k] as string).trim() !== '' ? (o[k] as string).trim() : undefined);
  if (str('ssh') !== 'true') return undefined;
  const host = str('sshHost');
  if (!host) throw new Error(t('SSH tunnel is on, but the SSH server is missing. Edit the connection.'));
  const port = Number(str('sshPort') ?? 22);
  const auth = str('sshAuth');
  return {
    host,
    port: Number.isInteger(port) && port > 0 ? port : 22,
    user: str('sshUser') ?? '',
    auth: auth === 'password' || auth === 'agent' ? auth : 'key',
    ...(str('sshKey') ? { keyFile: str('sshKey')! } : {}),
    ...(secrets.sshPassword ? { password: secrets.sshPassword } : {}),
    ...(secrets.sshPassphrase ? { passphrase: secrets.sshPassphrase } : {}),
  };
}

/**
 * O túnel SSH de uma conexão de servidor. `open` abre (se a conexão pede), `settings` devolve host/porta já trocados pelos
 * do túnel (e `serverName` com o host verdadeiro, para o TLS), `close` fecha. Sem SSH tudo é transparente.
 */
export class TunnelSlot {
  private tunnel?: Tunnel;

  get active(): boolean {
    return !!this.tunnel;
  }

  async open(config: ConnectionConfig, secrets: Record<string, string>, fallbackPort: number): Promise<void> {
    const ssh = sshSettings(config, secrets);
    if (!ssh || this.tunnel) return;
    const s = serverSettings(config, secrets, fallbackPort);
    this.tunnel = await openTunnel(ssh, { host: s.host, port: s.port });
  }

  /** Abre para um destino já conhecido (Mongo: host/porta vêm da string de conexão). */
  async openTo(ssh: SshSettings, target: { host: string; port: number }): Promise<Tunnel> {
    this.tunnel ??= await openTunnel(ssh, target);
    return this.tunnel;
  }

  settings(config: ConnectionConfig, secrets: Record<string, string>, fallbackPort: number): ServerSettings {
    const s = serverSettings(config, secrets, fallbackPort);
    return this.tunnel ? { ...s, host: this.tunnel.host, port: this.tunnel.port } : s;
  }

  async close(): Promise<void> {
    const t = this.tunnel;
    this.tunnel = undefined;
    await t?.close().catch(() => undefined);
  }
}

export interface ServerSettings {
  host: string;
  port: number;
  user: string;
  password: string | undefined;
  database: string | undefined;
  ssl: SslMode;
  /** O host que o usuário digitou (com túnel, `host` é a porta local; o TLS valida o nome verdadeiro). */
  serverName: string;
}

export function serverSettings(config: ConnectionConfig, secrets: Record<string, string>, fallbackPort: number): ServerSettings {
  const o = config.options;
  const str = (k: string) => (typeof o[k] === 'string' && (o[k] as string).trim() !== '' ? (o[k] as string).trim() : undefined);
  const port = Number(str('port') ?? fallbackPort);
  const ssl = str('ssl');
  return {
    host: str('host') ?? 'localhost',
    port: Number.isInteger(port) && port > 0 ? port : fallbackPort,
    user: str('user') ?? '',
    password: secrets.password,
    database: str('database'),
    ssl: ssl === 'disable' || ssl === 'require' || ssl === 'verify' ? ssl : 'prefer',
    serverName: str('host') ?? 'localhost',
  };
}

/** Mensagem de erro de driver, com detalhe/dica quando houver. */
export function describeError(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const x = e as Error & { detail?: string; hint?: string; sqlMessage?: string; originalError?: { message?: string } };
  const base = x.sqlMessage ?? x.message;
  const parts = [base || x.name];
  if (x.detail) parts.push(x.detail);
  if (x.hint) parts.push(t('Hint: {0}', x.hint));
  return parts.join('\n');
}

/** Ordena pondo `first` (se existir) no topo e o resto em ordem alfabética sem diferenciar maiúsculas. */
export function sortNames(names: string[], first?: string): string[] {
  return [...names].sort((a, b) => {
    if (first && a === first) return -1;
    if (first && b === first) return 1;
    return a.localeCompare(b, undefined, { sensitivity: 'base' });
  });
}
