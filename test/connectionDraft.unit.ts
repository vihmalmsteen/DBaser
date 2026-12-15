// O formulário de conexão em lógica pura: o que vira configuração, o que vai para o cofre e o que é erro (com os drivers de verdade).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildDraft, initialValues, suggestName } from '../src/core/connectionDraft';
import { builtinFactories } from '../src/drivers';

const factory = (kind: string) => builtinFactories.find((f) => f.kind === kind)!;

describe('buildDraft: nova conexão', () => {
  it('PostgreSQL: tudo que vale vira configuração (com os padrões das escolhas); a senha vai à parte', () => {
    const d = buildDraft(factory('postgres'), { host: '127.0.0.1', port: '55432', user: 'postgres', password: 'dbaser', database: 'dbaser', allDatabases: 'false', ssl: 'prefer', ssh: 'false' });
    assert.equal(d.ok, true);
    assert.deepEqual(d.options, { host: '127.0.0.1', port: '55432', user: 'postgres', database: 'dbaser', allDatabases: 'false', ssl: 'prefer', ssh: 'false' });
    assert.deepEqual(d.secrets, { password: 'dbaser' });
    assert.equal('password' in d.options, false, 'a senha não pode ficar na configuração');
  });

  it('o que não foi digitado usa o padrão do campo (porta, SSL, túnel) e opcional em branco não é gravado', () => {
    const d = buildDraft(factory('postgres'), { host: 'h', user: 'u', database: '   ', password: '' });
    assert.deepEqual(d.options, { host: 'h', port: '5432', user: 'u', allDatabases: 'false', ssl: 'prefer', ssh: 'false' });
    assert.deepEqual(d.secrets, {}, 'sem senha, nada no cofre');
  });

  it('Redis: usuário e banco são opcionais, SSL padrão é "disable"', () => {
    const d = buildDraft(factory('redis'), { host: '127.0.0.1', port: '56379', user: '', password: 'dbaser', database: '' });
    assert.deepEqual(d.options, { host: '127.0.0.1', port: '56379', ssl: 'disable', ssh: 'false' });
    assert.deepEqual(d.secrets, { password: 'dbaser' });
  });

  it('obrigatórios e número: uma mensagem por campo', () => {
    const d = buildDraft(factory('postgres'), { host: '', port: 'abc', user: '' });
    assert.equal(d.ok, false);
    assert.deepEqual(d.errors, { host: 'Required.', port: 'Enter a whole number.', user: 'Required.' });
  });

  it('escolha com valor que não existe é erro (a tela só oferece as válidas)', () => {
    assert.deepEqual(buildDraft(factory('postgres'), { host: 'h', user: 'u', ssl: 'talvez' }).errors, { ssl: 'Invalid value.' });
  });

  it('túnel SSH: os campos só valem com o túnel ligado, e a credencial depende do modo', () => {
    const off = buildDraft(factory('redis'), { host: 'h', sshHost: 'sobrando', sshUser: 'x', ssh: 'false' });
    assert.equal(off.ok, true);
    assert.ok(!Object.keys(off.options).some((k) => k.startsWith('ssh') && k !== 'ssh'), 'campos do SSH com o túnel desligado são descartados');
    const stale = buildDraft(factory('redis'), { host: 'h', ssh: 'false', sshAuth: 'key', sshKey: 'C:/id_rsa', sshPassphrase: 'frase', sshPassword: 'x' });
    assert.deepEqual([stale.ok, Object.keys(stale.options).filter((k) => k.startsWith('ssh')), stale.secrets], [true, ['ssh'], {}], 'a chave só vale no modo chave, e o modo só vale com o túnel ligado');
    const missing = buildDraft(factory('redis'), { host: 'h', ssh: 'true' });
    assert.deepEqual(missing.errors, { sshHost: 'Required.', sshUser: 'Required.' });
    const pass = buildDraft(factory('redis'), { host: 'redis.interno', port: '6379', ssh: 'true', sshHost: 'bastion', sshPort: '2222', sshUser: 'ana', sshAuth: 'password', sshPassword: 'senha-do-ssh', sshKey: 'C:/chave', sshPassphrase: 'x' });
    assert.equal(pass.ok, true);
    assert.deepEqual(pass.options, { host: 'redis.interno', port: '6379', ssl: 'disable', ssh: 'true', sshHost: 'bastion', sshPort: '2222', sshUser: 'ana', sshAuth: 'password' });
    assert.deepEqual(pass.secrets, { sshPassword: 'senha-do-ssh' }, 'no modo senha, o arquivo da chave e a frase da chave não valem');
    const key = buildDraft(factory('redis'), { host: 'h', ssh: 'true', sshHost: 'b', sshUser: 'u', sshAuth: 'key', sshKey: 'C:/id_rsa', sshPassphrase: 'frase' });
    assert.deepEqual([key.options.sshKey, key.secrets], ['C:/id_rsa', { sshPassphrase: 'frase' }]);
  });

  it('Mongo: a string de conexão (que pode ter senha) é segredo e obrigatória', () => {
    assert.deepEqual(buildDraft(factory('mongodb'), { uri: '' }).errors, { uri: 'Required.' });
    const d = buildDraft(factory('mongodb'), { uri: 'mongodb://u:p@h:27017/db', database: 'dbaser_t' });
    assert.deepEqual(d.secrets, { uri: 'mongodb://u:p@h:27017/db' });
    assert.deepEqual(d.options, { database: 'dbaser_t', ssh: 'false' });
    assert.equal(JSON.stringify(d.options).includes('u:p'), false);
  });

  it('arquivo e arquivos: caminho obrigatório; lista sem vazios', () => {
    assert.deepEqual(buildDraft(factory('sqlite'), { path: '  ' }).errors, { path: 'Required.' });
    assert.deepEqual(buildDraft(factory('sqlite'), { path: ':memory:' }).options, { path: ':memory:' });
    assert.deepEqual(buildDraft(factory('files'), { files: [] }).errors, { files: 'Choose at least one file.' });
    assert.deepEqual(buildDraft(factory('files'), { files: ['a.csv', '', ' b.parquet '] }).options, { files: ['a.csv', 'b.parquet'] });
  });

  it('Databricks: o campo do token só vale no modo token; o do client secret só no OAuth de máquina', () => {
    const t = buildDraft(factory('databricks'), { host: 'h', httpPath: '/sql/1.0/warehouses/x', authType: 'token', token: 'dapi', oauthClientSecret: 'sobra' });
    assert.deepEqual(t.secrets, { token: 'dapi' });
    assert.deepEqual(buildDraft(factory('databricks'), { host: 'h', httpPath: '/p', authType: 'token' }).errors, { token: 'Required.' });
    assert.deepEqual(buildDraft(factory('databricks'), { host: 'h', httpPath: '/p', authType: 'oauth-u2m' }).errors, {}, 'login pelo navegador não pede segredo');
  });

  it('espaços em volta de texto comum saem; na senha, não (um espaço pode ser parte dela)', () => {
    const d = buildDraft(factory('mysql'), { host: '  h  ', user: ' root ', password: ' x y ' });
    assert.deepEqual([d.options.host, d.options.user, d.secrets.password], ['h', 'root', ' x y ']);
  });
});

describe('buildDraft: editar', () => {
  const existing = { secretKeys: ['password'] };

  it('senha em branco mantém a guardada (e deixa de ser obrigatória); digitada troca', () => {
    const keep = buildDraft(factory('postgres'), { host: 'h', user: 'u', password: '' }, existing);
    assert.deepEqual(keep.secrets, {});
    assert.deepEqual(keep.clearSecrets, []);
    assert.deepEqual(buildDraft(factory('postgres'), { host: 'h', user: 'u', password: 'nova' }, existing).secrets, { password: 'nova' });
  });

  it('pedir para remover a senha guardada', () => {
    assert.deepEqual(buildDraft(factory('postgres'), { host: 'h', user: 'u', password: '' }, existing, ['password']).clearSecrets, ['password']);
    assert.deepEqual(buildDraft(factory('postgres'), { host: 'h', user: 'u', password: '' }, { secretKeys: [] }, ['password']).clearSecrets, [], 'não há o que apagar');
  });

  it('segredo obrigatório que já está guardado não pede de novo (Databricks token, Mongo uri)', () => {
    assert.equal(buildDraft(factory('databricks'), { host: 'h', httpPath: '/p', authType: 'token' }, { secretKeys: ['token'] }).ok, true);
    assert.equal(buildDraft(factory('mongodb'), {}, { secretKeys: ['uri'] }).ok, true);
  });

  it('desligar o túnel SSH tira os campos dele da configuração', () => {
    const d = buildDraft(factory('redis'), { host: 'h', ssh: 'false', sshHost: 'antigo', sshUser: 'x' }, existing);
    assert.deepEqual(Object.keys(d.options).filter((k) => k.startsWith('ssh')), ['ssh']);
  });
});

describe('initialValues', () => {
  it('nova: os padrões do driver; arquivos começam vazios; segredos nunca', () => {
    const v = initialValues(factory('postgres'));
    assert.deepEqual(v, { host: 'localhost', port: '5432', user: 'postgres', allDatabases: 'false', ssl: 'prefer', ssh: 'false', sshPort: '22', sshAuth: 'key' });
    assert.equal('password' in v, false);
    assert.deepEqual(initialValues(factory('files')), { files: [] });
  });
  it('edição: o valor atual vale mais que o padrão', () => {
    const v = initialValues(factory('postgres'), { host: '10.0.0.5', port: '6543', ssl: 'verify' });
    assert.deepEqual([v.host, v.port, v.ssl, v.user], ['10.0.0.5', '6543', 'verify', 'postgres']);
  });
});

describe('suggestName', () => {
  it('servidor/banco, arquivo, vários arquivos, memória', () => {
    assert.equal(suggestName('PostgreSQL', { host: 'db', database: 'vendas' }), 'PostgreSQL · db/vendas');
    assert.equal(suggestName('PostgreSQL', { host: 'db' }), 'PostgreSQL · db');
    assert.equal(suggestName('SQLite (arquivo .db/.sqlite)', { path: 'C:/x/app.sqlite' }), 'app.sqlite');
    assert.equal(suggestName('DuckDB (arquivo .duckdb)', { path: ':memory:' }), 'DuckDB (memory)');
    assert.equal(suggestName('Arquivos (CSV, Parquet, Excel, JSON)', { files: ['C:/a/b.csv'] }), 'b.csv');
    assert.equal(suggestName('Arquivos (CSV, Parquet, Excel, JSON)', { files: ['C:/a/b.csv', 'c.parquet'] }), 'b.csv +1');
    assert.equal(suggestName('Redis', {}), 'Redis');
  });
});
