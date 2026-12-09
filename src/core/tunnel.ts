import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import net from 'node:net';
import type { Client as SshClient, ConnectConfig } from 'ssh2';
import { t } from './i18n';

// ---------------------------------------------------------------------------------------------------------------------
// Túnel SSH: o banco fica atrás de um servidor SSH (bastion); abrimos uma porta local (127.0.0.1) que o SSH encaminha até
// o banco, e o driver conecta nela como se o banco estivesse na própria máquina. Sem `vscode`: a confirmação da chave do
// servidor e o cofre de chaves conhecidas entram por `configureTunnels`.
// ---------------------------------------------------------------------------------------------------------------------

export interface SshSettings {
  host: string;
  port: number;
  user: string;
  auth: 'password' | 'key' | 'agent';
  password?: string;
  /** Caminho do arquivo da chave privada (auth = key). */
  keyFile?: string;
  passphrase?: string;
}

export interface Tunnel {
  /** Sempre 127.0.0.1. */
  host: string;
  /** Porta local que o SSH encaminha até o destino. */
  port: number;
  /** Quantas conexões já passaram pelo túnel (para testes e diagnóstico). */
  readonly forwarded: number;
  close(): Promise<void>;
}

export interface HostKeyCheck {
  host: string;
  port: number;
  /** Como o OpenSSH mostra: SHA256:abc… */
  fingerprint: string;
  /** A impressão digital guardada de uma conexão anterior (se houver). */
  known?: string;
}

export interface TunnelEnv {
  /** Chaves de servidor já aceitas, por `host:porta`. */
  knownHosts: { get(key: string): string | undefined; set(key: string, fingerprint: string): void | PromiseLike<void> };
  /** Primeira vez ou chave diferente da guardada: continuar? Sem resposta positiva a conexão é recusada. */
  confirmHost(check: HostKeyCheck): boolean | Promise<boolean>;
}

/** Padrão (Node puro, testes): lembra a primeira chave vista e recusa se mudar. A extensão troca por um com confirmação. */
function memoryEnv(): TunnelEnv {
  const known = new Map<string, string>();
  return {
    knownHosts: { get: (k) => known.get(k), set: (k, f) => void known.set(k, f) },
    confirmHost: (c) => c.known === undefined,
  };
}

let env: TunnelEnv = memoryEnv();

export function configureTunnels(next: TunnelEnv): void {
  env = next;
}

/** `SHA256:` + base64 sem preenchimento, a partir do digest em hexa que o ssh2 entrega. */
export function fingerprintOf(hexSha256: string): string {
  return `SHA256:${Buffer.from(hexSha256, 'hex').toString('base64').replace(/=+$/, '')}`;
}

const expandHome = (p: string): string => (p === '~' || p.startsWith('~/') || p.startsWith('~\\') ? homedir() + p.slice(1) : p);

function ssh2(): typeof import('ssh2') {
  return require('ssh2') as typeof import('ssh2');
}

/** Mensagem em português para os erros mais comuns do SSH. */
function describeSshError(e: unknown, ssh: SshSettings): string {
  const msg = e instanceof Error ? e.message : String(e);
  const where = `${ssh.host}:${ssh.port}`;
  if (/All configured authentication methods failed/i.test(msg)) {
    return t('The SSH server {0} rejected the login of "{1}" ({2}).', where, ssh.user, ssh.auth === 'password' ? t('password') : ssh.auth === 'key' ? t('private key') : t('SSH agent'));
  }
  if (/Timed out while waiting for handshake|ETIMEDOUT/i.test(msg)) return t('The SSH server {0} did not respond (timed out).', where);
  if (/ECONNREFUSED/i.test(msg)) return t('The SSH server {0} refused the connection (is SSH running on that port?).', where);
  if (/ENOTFOUND|EAI_AGAIN/i.test(msg)) return t('Could not find the SSH server "{0}".', ssh.host);
  if (/Encrypted private key detected, but no passphrase|passphrase/i.test(msg)) return t('The private key has a passphrase: enter the key passphrase.');
  if (/Cannot parse privateKey|no matching key/i.test(msg)) return t('Could not read the private key (unrecognized format or wrong file).');
  return msg;
}

function connectConfig(ssh: SshSettings, hostVerifier: NonNullable<ConnectConfig['hostVerifier']>): ConnectConfig {
  const cfg: ConnectConfig = {
    host: ssh.host,
    port: ssh.port,
    username: ssh.user,
    readyTimeout: 15_000,
    keepaliveInterval: 15_000,
    keepaliveCountMax: 3,
    hostHash: 'sha256',
    hostVerifier,
  };
  if (ssh.auth === 'password') {
    cfg.password = ssh.password ?? '';
    cfg.tryKeyboard = true; // alguns servidores só aceitam senha por "keyboard-interactive"
  } else if (ssh.auth === 'key') {
    if (!ssh.keyFile) throw new Error(t('Enter the SSH private key file.'));
    try {
      cfg.privateKey = readFileSync(expandHome(ssh.keyFile));
    } catch (e) {
      throw new Error(t('Could not read the private key "{0}": {1}', ssh.keyFile, e instanceof Error ? e.message : e));
    }
    if (ssh.passphrase) cfg.passphrase = ssh.passphrase;
  } else {
    const agent = process.env.SSH_AUTH_SOCK || (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined);
    if (!agent) throw new Error(t('SSH agent not found (SSH_AUTH_SOCK variable is empty). Start ssh-agent or choose password/key.'));
    cfg.agent = agent;
  }
  return cfg;
}

/**
 * Abre o túnel: conecta no servidor SSH, confere a chave dele, testa de uma vez se o SSH alcança o destino (para o erro
 * aparecer aqui, com texto claro, e não como uma queda misteriosa do driver) e passa a escutar numa porta local livre.
 */
export async function openTunnel(ssh: SshSettings, target: { host: string; port: number }): Promise<Tunnel> {
  const client: SshClient = new (ssh2().Client)();
  const hostKey = `${ssh.host}:${ssh.port}`.toLowerCase();
  let hostRejected = false;

  const hostVerifier: NonNullable<ConnectConfig['hostVerifier']> = ((hex: string, callback: (ok: boolean) => void) => {
    const fingerprint = fingerprintOf(hex);
    const known = env.knownHosts.get(hostKey);
    if (known === fingerprint) return callback(true);
    Promise.resolve(env.confirmHost({ host: ssh.host, port: ssh.port, fingerprint, ...(known ? { known } : {}) })).then(
      async (ok) => {
        if (ok) await env.knownHosts.set(hostKey, fingerprint);
        if (ok !== true) hostRejected = true;
        callback(ok === true);
      },
      () => {
        hostRejected = true;
        callback(false);
      },
    );
  }) as NonNullable<ConnectConfig['hostVerifier']>;

  const config = connectConfig(ssh, hostVerifier);

  if (ssh.auth === 'password') {
    client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => finish(prompts.map(() => ssh.password ?? '')));
  }

  await new Promise<void>((resolve, reject) => {
    client.once('ready', () => resolve());
    client.once('error', (e) => reject(hostRejected ? new Error(t('The key of the SSH server {0} was not accepted.', hostKey)) : new Error(describeSshError(e, ssh))));
    try {
      client.connect(config);
    } catch (e) {
      reject(new Error(describeSshError(e, ssh)));
    }
  });
  // Depois de pronto, quedas não podem virar exceção não tratada.
  client.on('error', () => undefined);

  const forward = (srcHost: string, srcPort: number) =>
    new Promise<import('ssh2').ClientChannel>((resolve, reject) => {
      client.forwardOut(srcHost, srcPort, target.host, target.port, (err, stream) => (err ? reject(err) : resolve(stream)));
    });

  // Sonda: o SSH consegue falar com o destino?
  try {
    (await forward('127.0.0.1', 0)).destroy();
  } catch (e) {
    client.end();
    const msg = e instanceof Error ? e.message : String(e);
    const reason = (e as { reason?: unknown }).reason;
    const prohibited = /administratively prohibited/i.test(msg) || reason === 1 || reason === 'ADMINISTRATIVELY_PROHIBITED';
    throw new Error(
      prohibited
        ? t('The SSH server {0} does not allow forwarding connections (AllowTcpForwarding is turned off in sshd).', hostKey)
        : t('The SSH server {0} could not open a connection to {1}:{2} ({3}).', hostKey, target.host, target.port, msg),
    );
  }

  const sockets = new Set<net.Socket>();
  let forwarded = 0;
  let closed = false;
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    forward(socket.remoteAddress ?? '127.0.0.1', socket.remotePort ?? 0).then(
      (stream) => {
        forwarded++;
        stream.on('error', () => socket.destroy());
        stream.once('close', () => socket.destroy());
        socket.once('close', () => stream.destroy());
        socket.pipe(stream).pipe(socket);
      },
      () => socket.destroy(),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  }).catch((e) => {
    client.end();
    throw e;
  });

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    client.end();
    client.destroy();
  };
  // O SSH caiu: a porta local para de escutar (o driver percebe a queda e o gerenciador reconecta, abrindo outro túnel).
  client.once('close', () => void close());

  return {
    host: '127.0.0.1',
    port: (server.address() as net.AddressInfo).port,
    get forwarded() {
      return forwarded;
    },
    close,
  };
}
