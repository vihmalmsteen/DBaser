// Túnel SSH contra bancos reais. O servidor SSH é um servidor de verdade (ssh2 em modo servidor) montado pelo próprio teste:
// aceita senha e chave pública, encaminha `direct-tcpip` e registra o que passou por ele. PostgreSQL, MySQL, SQL Server,
// Redis e MongoDB precisam dos contêineres (npm run test:db); o que não estiver de pé é pulado.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Server, utils, type Connection } from 'ssh2';
import { ConnectionManager } from '../src/core/connections';
import { configureTunnels, openTunnel, type HostKeyCheck, type TunnelEnv } from '../src/core/tunnel';
import { builtinFactories } from '../src/drivers';
import { MemoryStore, reachable } from './helpers';

const tmp = mkdtempSync(join(tmpdir(), 'dbaser-ssh-'));

// --- servidor SSH de teste ------------------------------------------------------------------------------------------------
const hostKey = utils.generateKeyPairSync('ed25519');
const userKey = utils.generateKeyPairSync('ed25519');
const protectedKey = utils.generateKeyPairSync('ed25519', { passphrase: 'frase-secreta', cipher: 'aes256-cbc', rounds: 16 });
const userPub = utils.parseKey(userKey.public) as ReturnType<typeof utils.parseKey> & { getPublicSSH(): Buffer; verify(data: Buffer, sig: Buffer, algo?: string): boolean | Error };
const protectedPub = utils.parseKey(protectedKey.public) as typeof userPub;
const userKeyFile = join(tmp, 'id_ed25519');
const protectedKeyFile = join(tmp, 'id_protegida');
writeFileSync(userKeyFile, userKey.private);
writeFileSync(protectedKeyFile, protectedKey.private);

const forwards: Array<{ host: string; port: number }> = [];
const clients = new Set<Connection>();
const logins: string[] = [];
let allowForwarding = true;

const sshd = new Server({ hostKeys: [hostKey.private] }, (client) => {
  clients.add(client);
  client.on('close', () => clients.delete(client));
  client.on('error', () => undefined);
  client.on('authentication', (ctx) => {
    if (ctx.username !== 'tester') return ctx.reject();
    if (ctx.method === 'password') {
      logins.push('password');
      return ctx.password === 'secret' ? ctx.accept() : ctx.reject();
    }
    if (ctx.method === 'publickey') {
      const match = [userPub, protectedPub].find((k) => Buffer.compare(k.getPublicSSH(), ctx.key.data) === 0);
      if (!match) return ctx.reject();
      if (ctx.signature && match.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) !== true) return ctx.reject();
      if (!ctx.signature) return ctx.accept(); // sondagem sem assinatura
      logins.push(match === userPub ? 'key' : 'key+passphrase');
      return ctx.accept();
    }
    return ctx.reject(['password', 'publickey']);
  });
  client.on('ready', () => {
    client.on('session', (accept) => accept());
    // Sem ouvinte de `tcpip` o ssh2 responde "administratively prohibited", como um sshd com AllowTcpForwarding no.
    if (!allowForwarding) return;
    client.on('tcpip', (accept, reject, info) => {
      const socket = net.connect(info.destPort, info.destIP);
      socket.once('connect', () => {
        forwards.push({ host: info.destIP, port: info.destPort });
        const channel = accept();
        channel.pipe(socket).pipe(channel);
        channel.on('close', () => socket.destroy());
        socket.on('close', () => channel.destroy());
      });
      socket.once('error', () => reject());
    });
  });
});
let sshPort = 0;

// --- confirmação da chave do servidor ------------------------------------------------------------------------------------
const confirmations: HostKeyCheck[] = [];
const known = new Map<string, string>();
let trust = true;
const testEnv: TunnelEnv = {
  knownHosts: { get: (k) => known.get(k), set: (k, f) => void known.set(k, f) },
  confirmHost: (c) => {
    confirmations.push(c);
    return trust;
  },
};

before(async () => {
  await new Promise<void>((resolve) => sshd.listen(0, '127.0.0.1', () => resolve()));
  sshPort = (sshd.address() as net.AddressInfo).port;
  configureTunnels(testEnv);
});
after(() => {
  for (const c of clients) c.end();
  sshd.close();
});

const sshOptions = (extra: Record<string, string> = {}) => ({ ssh: 'true', sshHost: '127.0.0.1', sshPort: String(sshPort), sshUser: 'tester', sshAuth: 'password', ...extra });
const resetServer = () => {
  forwards.length = 0;
  logins.length = 0;
  confirmations.length = 0;
  known.clear();
  trust = true;
  allowForwarding = true;
};

describe('túnel SSH: o túnel em si', () => {
  it('senha: abre uma porta local que leva ao destino, confirmando a chave do servidor na primeira vez', async () => {
    resetServer();
    const echo = net.createServer((s) => s.pipe(s));
    await new Promise<void>((r) => echo.listen(0, '127.0.0.1', () => r()));
    const target = { host: '127.0.0.1', port: (echo.address() as net.AddressInfo).port };
    const tunnel = await openTunnel({ host: '127.0.0.1', port: sshPort, user: 'tester', auth: 'password', password: 'secret' }, target);
    try {
      assert.equal(tunnel.host, '127.0.0.1');
      assert.notEqual(tunnel.port, target.port);
      const reply = await new Promise<string>((resolve, reject) => {
        const s = net.connect(tunnel.port, tunnel.host, () => s.write('ola pelo túnel'));
        s.once('data', (d) => {
          resolve(d.toString());
          s.destroy();
        });
        s.once('error', reject);
      });
      assert.equal(reply, 'ola pelo túnel');
      assert.ok(tunnel.forwarded >= 1);
      assert.deepEqual(forwards.at(-1), target);
      assert.equal(confirmations.length, 1);
      assert.equal(confirmations[0]!.known, undefined);
      assert.match(confirmations[0]!.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
      assert.deepEqual(logins, ['password']);
    } finally {
      await tunnel.close();
      echo.close();
    }
  });

  it('a chave do servidor, uma vez aceita, não pergunta de novo; mudou → pergunta com a chave antiga; recusada → erro', async () => {
    resetServer();
    const echo = net.createServer((s) => s.pipe(s));
    await new Promise<void>((r) => echo.listen(0, '127.0.0.1', () => r()));
    const target = { host: '127.0.0.1', port: (echo.address() as net.AddressInfo).port };
    const ssh = { host: '127.0.0.1', port: sshPort, user: 'tester', auth: 'password' as const, password: 'secret' };
    try {
      await (await openTunnel(ssh, target)).close();
      await (await openTunnel(ssh, target)).close();
      assert.equal(confirmations.length, 1, 'só a primeira vez pergunta');
      known.set(`127.0.0.1:${sshPort}`, 'SHA256:chave-antiga');
      await (await openTunnel(ssh, target)).close();
      assert.equal(confirmations.length, 2);
      assert.equal(confirmations[1]!.known, 'SHA256:chave-antiga');
      known.set(`127.0.0.1:${sshPort}`, 'SHA256:chave-antiga');
      trust = false;
      await assert.rejects(openTunnel(ssh, target), /key of the SSH server .* was not accepted/);
      assert.equal(known.get(`127.0.0.1:${sshPort}`), 'SHA256:chave-antiga', 'recusada: nada é gravado');
    } finally {
      echo.close();
    }
  });

  it('chave privada (sem e com frase) autentica; frase errada ou ausente dá erro claro', async () => {
    resetServer();
    const echo = net.createServer((s) => s.pipe(s));
    await new Promise<void>((r) => echo.listen(0, '127.0.0.1', () => r()));
    const target = { host: '127.0.0.1', port: (echo.address() as net.AddressInfo).port };
    const base = { host: '127.0.0.1', port: sshPort, user: 'tester', auth: 'key' as const };
    try {
      await (await openTunnel({ ...base, keyFile: userKeyFile }, target)).close();
      await (await openTunnel({ ...base, keyFile: protectedKeyFile, passphrase: 'frase-secreta' }, target)).close();
      assert.deepEqual(logins, ['key', 'key+passphrase']);
      await assert.rejects(openTunnel({ ...base, keyFile: protectedKeyFile }, target), /passphrase/i);
      await assert.rejects(openTunnel({ ...base, keyFile: protectedKeyFile, passphrase: 'errada' }, target), /passphrase|read the private key|rejected the login/i);
      await assert.rejects(openTunnel({ ...base, keyFile: join(tmp, 'nao-existe') }, target), /Could not read the private key/);
    } finally {
      echo.close();
    }
  });

  it('erros com texto claro: senha errada, usuário errado, servidor SSH fora do ar, encaminhamento proibido, destino inalcançável', async () => {
    resetServer();
    const echo = net.createServer((s) => s.pipe(s));
    await new Promise<void>((r) => echo.listen(0, '127.0.0.1', () => r()));
    const target = { host: '127.0.0.1', port: (echo.address() as net.AddressInfo).port };
    const ssh = { host: '127.0.0.1', port: sshPort, user: 'tester', auth: 'password' as const, password: 'secret' };
    try {
      await assert.rejects(openTunnel({ ...ssh, password: 'errada' }, target), /rejected the login of "tester" \(password\)/);
      await assert.rejects(openTunnel({ ...ssh, user: 'outro' }, target), /rejected the login of "outro"/);
      const free = await new Promise<number>((r) => {
        const s = net.createServer().listen(0, '127.0.0.1', () => {
          const p = (s.address() as net.AddressInfo).port;
          s.close(() => r(p));
        });
      });
      await assert.rejects(openTunnel({ ...ssh, port: free }, target), /refused the connection/);
      await assert.rejects(openTunnel(ssh, { host: '127.0.0.1', port: free }), /could not open a connection to 127\.0\.0\.1:/);
      allowForwarding = false;
      await assert.rejects(openTunnel(ssh, target), /does not allow forwarding connections/);
    } finally {
      allowForwarding = true;
      echo.close();
    }
  });

  it('fechar o túnel derruba a sessão SSH e a porta local deixa de escutar', async () => {
    resetServer();
    await new Promise((r) => setTimeout(r, 100));
    const before = clients.size;
    const echo = net.createServer((s) => s.pipe(s));
    await new Promise<void>((r) => echo.listen(0, '127.0.0.1', () => r()));
    const tunnel = await openTunnel({ host: '127.0.0.1', port: sshPort, user: 'tester', auth: 'password', password: 'secret' }, { host: '127.0.0.1', port: (echo.address() as net.AddressInfo).port });
    assert.equal(clients.size, before + 1);
    await tunnel.close();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(clients.size, before);
    assert.equal(await reachable(tunnel.port), false);
    echo.close();
  });
});

// --- bancos reais por trás do túnel ------------------------------------------------------------------------------------------
interface Spec {
  title: string;
  kind: string;
  port: number;
  options: Record<string, string>;
  secrets: Record<string, string>;
  probe: string;
}
const SPECS: Spec[] = [
  { title: 'PostgreSQL', kind: 'postgres', port: Number(process.env.DBASER_TEST_PG_PORT ?? 55432), options: { host: '127.0.0.1', port: process.env.DBASER_TEST_PG_PORT ?? '55432', user: 'postgres', database: 'dbaser', ssl: 'prefer' }, secrets: { password: 'dbaser' }, probe: 'SELECT 41 + 1 AS n' },
  { title: 'MySQL', kind: 'mysql', port: Number(process.env.DBASER_TEST_MYSQL_PORT ?? 53306), options: { host: '127.0.0.1', port: process.env.DBASER_TEST_MYSQL_PORT ?? '53306', user: 'root', ssl: 'prefer' }, secrets: { password: 'dbaser' }, probe: 'SELECT 41 + 1 AS n' },
  { title: 'SQL Server', kind: 'mssql', port: Number(process.env.DBASER_TEST_MSSQL_PORT ?? 51433), options: { host: '127.0.0.1', port: process.env.DBASER_TEST_MSSQL_PORT ?? '51433', user: 'sa', ssl: 'prefer' }, secrets: { password: 'Dbaser#2026pw' }, probe: 'SELECT 41 + 1 AS n' },
  { title: 'Redis', kind: 'redis', port: Number(process.env.DBASER_TEST_REDIS_PORT ?? 56379), options: { host: '127.0.0.1', port: process.env.DBASER_TEST_REDIS_PORT ?? '56379', ssl: 'disable' }, secrets: { password: 'dbaser' }, probe: 'PING' },
];

for (const spec of SPECS) {
  describe(`túnel SSH: ${spec.title}`, async () => {
    if (!(await reachable(spec.port))) {
      it(`pulado: ${spec.title} não responde na porta ${spec.port} (rode "npm run test:db")`, { skip: true }, () => undefined);
      return;
    }
    const mgr = new ConnectionManager(new MemoryStore(), builtinFactories);
    after(() => mgr.disposeAll());
    const run = async (id: string) => (await (await mgr.driver(id)).execute(spec.probe)).rows[0]![0];
    const expected = spec.kind === 'redis' ? 'PONG' : 42;

    it('conecta pelo túnel (senha) e executa; o tráfego passou pelo servidor SSH', async () => {
      resetServer();
      const id = (await mgr.add({ name: `${spec.title}+ssh`, kind: spec.kind, options: { ...spec.options, ...sshOptions() }, secrets: { ...spec.secrets, sshPassword: 'secret' } })).id;
      assert.equal(Number(await run(id)) || (await run(id)), expected);
      assert.ok(forwards.some((f) => f.port === spec.port), `nada foi encaminhado para a porta ${spec.port}: ${JSON.stringify(forwards)}`);
    });

    it('conecta pelo túnel com chave privada', async () => {
      resetServer();
      const id = (await mgr.add({ name: `${spec.title}+key`, kind: spec.kind, options: { ...spec.options, ...sshOptions({ sshAuth: 'key', sshKey: userKeyFile }) }, secrets: spec.secrets })).id;
      assert.equal(Number(await run(id)) || (await run(id)), expected);
      assert.deepEqual(logins, ['key']);
    });

    it('senha do SSH errada: a conexão falha com a mensagem do SSH (e não deixa nada aberto)', async () => {
      resetServer();
      const id = (await mgr.add({ name: `${spec.title}+ruim`, kind: spec.kind, options: { ...spec.options, ...sshOptions() }, secrets: { ...spec.secrets, sshPassword: 'errada' } })).id;
      await assert.rejects(mgr.driver(id), /rejected the login/);
    });

    it('desconectar fecha o túnel; se o SSH cair, a próxima chamada reconecta sozinha (abrindo outro túnel)', async () => {
      resetServer();
      for (const c of mgr.list()) await mgr.disconnect(c.id); // começa sem sessões SSH abertas por este bloco
      await new Promise((r) => setTimeout(r, 300));
      const baseline = clients.size;
      const id = (await mgr.add({ name: `${spec.title}+queda`, kind: spec.kind, options: { ...spec.options, ...sshOptions() }, secrets: { ...spec.secrets, sshPassword: 'secret' } })).id;
      await run(id);
      assert.equal(clients.size, baseline + 1);
      // o SSH cai no meio do uso
      for (const c of clients) c.end();
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(Number(await run(id)) || (await run(id)), expected, 'não reconectou depois da queda do SSH');
      await mgr.disconnect(id);
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(clients.size, baseline, 'o túnel continuou aberto depois de desconectar');
    });
  });
}

describe('túnel SSH: MongoDB', async () => {
  const port = Number(process.env.DBASER_TEST_MONGO_PORT ?? 57017);
  if (!(await reachable(port))) {
    it(`pulado: MongoDB não responde na porta ${port} (rode "npm run test:db")`, { skip: true }, () => undefined);
    return;
  }
  const mgr = new ConnectionManager(new MemoryStore(), builtinFactories);
  after(() => mgr.disposeAll());
  const uri = `mongodb://root:dbaser@127.0.0.1:${port}/?authSource=admin`;

  it('a string de conexão é reescrita para o túnel e o ping funciona', async () => {
    resetServer();
    const id = (await mgr.add({ name: 'mongo+ssh', kind: 'mongodb', options: sshOptions(), secrets: { uri, sshPassword: 'secret' } })).id;
    const r = await (await mgr.driver(id)).execute('db.runCommand({ ping: 1 })');
    assert.ok(JSON.stringify(r.rows).includes('1'));
    assert.ok(forwards.some((f) => f.port === port), JSON.stringify(forwards));
  });

  it('mongodb+srv:// e vários servidores são recusados com explicação', async () => {
    resetServer();
    const srv = (await mgr.add({ name: 'srv', kind: 'mongodb', options: sshOptions(), secrets: { uri: 'mongodb+srv://u:p@cluster.exemplo.net/x', sshPassword: 'secret' } })).id;
    await assert.rejects(mgr.driver(srv), /srv/);
    const multi = (await mgr.add({ name: 'multi', kind: 'mongodb', options: sshOptions(), secrets: { uri: 'mongodb://a:1,b:2/x', sshPassword: 'secret' } })).id;
    await assert.rejects(mgr.driver(multi), /several servers/);
  });
});
