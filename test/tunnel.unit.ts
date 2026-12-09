import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fieldApplies } from '../src/core/fields';
import { rewriteUri, tunnelTarget } from '../src/core/mongoUri';
import { fingerprintOf } from '../src/core/tunnel';
import type { ConnectionConfig } from '../src/core/types';
import { postgresFactory } from '../src/drivers/postgres';
import { sshSettings } from '../src/drivers/serverFields';
import { mongoFactory } from '../src/drivers/mongo';
import { redisFactory } from '../src/drivers/redis';

const config = (options: ConnectionConfig['options']): ConnectionConfig => ({ id: 'c', name: 'c', kind: 'postgres', options });

describe('campos condicionais (when)', () => {
  it('só valem quando o campo de que dependem tem o valor pedido', () => {
    const field = { key: 'x', label: 'x', type: 'text' as const, when: { key: 'ssh', equals: 'true' } };
    assert.equal(fieldApplies(field, { ssh: 'true' }), true);
    assert.equal(fieldApplies(field, { ssh: 'false' }), false);
    assert.equal(fieldApplies(field, {}), false);
    assert.equal(fieldApplies({ key: 'y', label: 'y', type: 'text' }, {}), true);
  });
  it('os bancos de servidor oferecem o túnel; os campos do SSH só aparecem com ssh = true e a chave/senha só no modo certo', () => {
    for (const f of [postgresFactory, redisFactory, mongoFactory]) {
      const keys = f.fields.map((x) => x.key);
      for (const k of ['ssh', 'sshHost', 'sshPort', 'sshUser', 'sshAuth', 'sshKey', 'sshPassphrase', 'sshPassword']) assert.ok(keys.includes(k), `${f.kind}: falta ${k}`);
      const ask = (options: Record<string, string>) => f.fields.filter((x) => x.key.startsWith('ssh') && fieldApplies(x, options)).map((x) => x.key);
      assert.deepEqual(ask({}), ['ssh']);
      assert.deepEqual(ask({ ssh: 'true' }), ['ssh', 'sshHost', 'sshPort', 'sshUser', 'sshAuth']);
      assert.deepEqual(ask({ ssh: 'true', sshAuth: 'key' }), ['ssh', 'sshHost', 'sshPort', 'sshUser', 'sshAuth', 'sshKey', 'sshPassphrase']);
      assert.deepEqual(ask({ ssh: 'true', sshAuth: 'password' }), ['ssh', 'sshHost', 'sshPort', 'sshUser', 'sshAuth', 'sshPassword']);
      // a senha e a frase da chave vão para o cofre
      assert.ok(f.fields.find((x) => x.key === 'sshPassword')!.secret);
      assert.ok(f.fields.find((x) => x.key === 'sshPassphrase')!.secret);
    }
  });
});

describe('sshSettings', () => {
  it('sem ssh = sem túnel', () => {
    assert.equal(sshSettings(config({ host: 'h' }), {}), undefined);
    assert.equal(sshSettings(config({ ssh: 'false', sshHost: 'x' }), {}), undefined);
  });
  it('lê servidor, porta (22 por padrão), usuário e credenciais (segredos vêm do cofre)', () => {
    assert.deepEqual(sshSettings(config({ ssh: 'true', sshHost: ' bastion ', sshUser: 'ana', sshAuth: 'password' }), { sshPassword: 'p' }), { host: 'bastion', port: 22, user: 'ana', auth: 'password', password: 'p' });
    assert.deepEqual(sshSettings(config({ ssh: 'true', sshHost: 'b', sshPort: '2222', sshUser: 'u', sshAuth: 'key', sshKey: '~/.ssh/id' }), { sshPassphrase: 'f' }), { host: 'b', port: 2222, user: 'u', auth: 'key', keyFile: '~/.ssh/id', passphrase: 'f' });
    assert.equal(sshSettings(config({ ssh: 'true', sshHost: 'b', sshUser: 'u', sshAuth: 'agent' }), {})!.auth, 'agent');
    assert.equal(sshSettings(config({ ssh: 'true', sshHost: 'b', sshUser: 'u' }), {})!.auth, 'key', 'padrão = chave');
  });
  it('ssh ligado sem servidor é erro claro', () => {
    assert.throws(() => sshSettings(config({ ssh: 'true' }), {}), /SSH server is missing/);
  });
});

describe('string de conexão do MongoDB com túnel', () => {
  it('acha o destino (com/sem usuário, porta padrão, IPv6) e recusa srv e vários servidores', () => {
    assert.deepEqual(tunnelTarget('mongodb://u:p%40ss@db.interno:27018/app?authSource=admin'), { host: 'db.interno', port: 27018 });
    assert.deepEqual(tunnelTarget('mongodb://db.interno'), { host: 'db.interno', port: 27017 });
    assert.deepEqual(tunnelTarget('mongodb://[::1]:27000/x'), { host: '::1', port: 27000 });
    assert.throws(() => tunnelTarget('mongodb+srv://u:p@cluster.mongodb.net/x'), /srv/);
    assert.throws(() => tunnelTarget('mongodb://a:1,b:2/x'), /several servers/);
    assert.throws(() => tunnelTarget('postgres://x'), /mongodb:\/\//);
  });
  it('reescreve o endereço, preserva usuário/senha/caminho/parâmetros e força directConnection', () => {
    const tunnel = { host: '127.0.0.1', port: 40000 };
    assert.equal(rewriteUri('mongodb://u:p%40ss@db.interno:27018/app?authSource=admin', tunnel), 'mongodb://u:p%40ss@127.0.0.1:40000/app?authSource=admin&directConnection=true');
    assert.equal(rewriteUri('mongodb://db.interno', tunnel), 'mongodb://127.0.0.1:40000/?directConnection=true');
    assert.equal(rewriteUri('mongodb://db/app', tunnel), 'mongodb://127.0.0.1:40000/app?directConnection=true');
    assert.equal(rewriteUri('mongodb://db/?directConnection=false', tunnel), 'mongodb://127.0.0.1:40000/?directConnection=false', 'o que o usuário escolheu fica');
  });
});

describe('impressão digital da chave do servidor', () => {
  it('SHA256 em base64 sem preenchimento, como o OpenSSH mostra', () => {
    // sha256("") = e3b0c442...
    assert.equal(fingerprintOf('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'), 'SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU');
  });
});
