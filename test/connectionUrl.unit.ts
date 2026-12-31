// Strings de conexão: ler o que a pessoa cola e montar a que ela copia (parte pura).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildConnectionString, hasPasswordInString, parseConnectionString } from '../src/core/connectionUrl';

const p = (s: string) => parseConnectionString(s);

describe('parseConnectionString: URLs', () => {
  it('PostgreSQL: usuário, senha, host, porta, banco; postgres:// e postgresql:// são o mesmo', () => {
    const expected = { kind: 'postgres', options: { host: 'db.exemplo.com', port: '5432', user: 'ana', database: 'vendas' }, secrets: { password: 's3nha' } };
    assert.deepEqual(p('postgresql://ana:s3nha@db.exemplo.com:5432/vendas'), expected);
    assert.deepEqual(p('postgres://ana:s3nha@db.exemplo.com:5432/vendas'), expected);
    assert.deepEqual(p('  "postgres://ana:s3nha@db.exemplo.com:5432/vendas"  '), expected, 'espaços e aspas em volta (copiado de um .env)');
  });

  it('senha e usuário com caracteres especiais escapados (%40, %2F, %3A, %23) e `@` sem escapar na senha', () => {
    assert.deepEqual(p('postgres://us%40er:p%40ss%2Fw%3Ard%23@h:5432/d')?.secrets, { password: 'p@ss/w:rd#' });
    assert.equal(p('postgres://us%40er:p%40ss@h/d')?.options.user, 'us@er');
    assert.equal(p('postgres://ana:abc@def@host:5432/db')?.secrets.password, 'abc@def', 'o último @ separa a senha do host');
    assert.equal(p('postgres://ana:100%@host/db')?.secrets.password, '100%', '% solto não derruba');
  });

  it('sem usuário, sem senha, sem porta, sem banco', () => {
    assert.deepEqual(p('postgres://localhost'), { kind: 'postgres', options: { host: 'localhost' }, secrets: {} });
    assert.deepEqual(p('mysql://root@127.0.0.1:3306/'), { kind: 'mysql', options: { host: '127.0.0.1', port: '3306', user: 'root' }, secrets: {} });
    assert.deepEqual(p('postgres://:so-senha@h/d')?.secrets, { password: 'so-senha' });
  });

  it('IPv6 entre colchetes', () => {
    assert.deepEqual(p('postgres://u:p@[::1]:5433/d')?.options, { host: '::1', port: '5433', user: 'u', database: 'd' });
  });

  it('MySQL e MariaDB (com prefixo de driver)', () => {
    assert.equal(p('mysql://root:x@h:3306/app')?.kind, 'mysql');
    assert.equal(p('mariadb://root:x@h/app')?.kind, 'mysql');
    assert.equal(p('mysql+pymysql://root:x@h/app')?.kind, 'mysql');
    assert.equal(p('postgresql+psycopg2://u:p@h/d')?.kind, 'postgres');
    assert.equal(p('jdbc:mysql://h:3306/app?user=root&password=abc')?.secrets.password, 'abc', 'JDBC: usuário e senha no parâmetro');
    assert.equal(p('jdbc:mysql://h:3306/app?user=root&password=abc')?.options.user, 'root');
  });

  it('SQL Server: URL, JDBC e ADO/.NET', () => {
    assert.deepEqual(p('mssql://sa:Pw%231@srv:1433/vendas'), { kind: 'mssql', options: { host: 'srv', port: '1433', user: 'sa', database: 'vendas' }, secrets: { password: 'Pw#1' } });
    assert.deepEqual(p('sqlserver://srv:1433;databaseName=vendas;user=sa;password=Pw#1'), { kind: 'mssql', options: { host: 'srv', port: '1433', user: 'sa', database: 'vendas' }, secrets: { password: 'Pw#1' } });
    assert.deepEqual(p('jdbc:sqlserver://srv:1433;databaseName=vendas;user=sa;password=x'), { kind: 'mssql', options: { host: 'srv', port: '1433', user: 'sa', database: 'vendas' }, secrets: { password: 'x' } });
    assert.deepEqual(p('Server=tcp:srv.db.net,1433;Initial Catalog=vendas;User ID=sa;Password=Pw#1;Encrypt=True;TrustServerCertificate=False;'), {
      kind: 'mssql',
      options: { host: 'srv.db.net', port: '1433', database: 'vendas', user: 'sa', ssl: 'verify' },
      secrets: { password: 'Pw#1' },
    });
    assert.deepEqual(p('Data Source=localhost;Database=x;User Id=sa;Password=y;TrustServerCertificate=True;Encrypt=True')?.options, { host: 'localhost', database: 'x', user: 'sa', ssl: 'require' });
  });

  it('ADO sem sinal de SQL Server não vira conexão (qualquer a=b;c=d seria)', () => {
    assert.equal(p('a=b;c=d'), undefined);
    assert.equal(p('server=x;foo=bar'), undefined);
  });

  it('MongoDB: a string vai inteira para o cofre (vários hosts, authSource e srv incluídos)', () => {
    const one = 'mongodb://u:p@h1:27017,h2:27017/db?replicaSet=rs&authSource=admin';
    assert.deepEqual(p(one), { kind: 'mongodb', options: {}, secrets: { uri: one } });
    assert.equal(p('mongodb+srv://u:p@cluster0.abc.mongodb.net/db')?.secrets.uri, 'mongodb+srv://u:p@cluster0.abc.mongodb.net/db');
  });

  it('Redis: banco numérico, senha sem usuário, rediss liga o TLS', () => {
    assert.deepEqual(p('redis://:segredo@cache:6380/2'), { kind: 'redis', options: { host: 'cache', port: '6380', database: '2' }, secrets: { password: 'segredo' } });
    assert.deepEqual(p('redis://localhost'), { kind: 'redis', options: { host: 'localhost' }, secrets: {} });
    assert.equal(p('rediss://u:p@h:6380')?.options.ssl, 'require');
    assert.equal(p('redis://h/abc')?.options.database, undefined, 'caminho que não é número não é banco do Redis');
  });

  it('SQLite e DuckDB: caminho relativo, absoluto, do Windows e em memória', () => {
    assert.deepEqual(p('sqlite:///dev.db'), { kind: 'sqlite', options: { path: 'dev.db' }, secrets: {} });
    assert.equal(p('sqlite:////var/dados/app.db')?.options.path, '/var/dados/app.db');
    assert.equal(p('sqlite:///C:/Users/ana/app.sqlite')?.options.path, 'C:/Users/ana/app.sqlite');
    assert.equal(p('sqlite:///:memory:')?.options.path, ':memory:');
    assert.deepEqual(p('duckdb:///dados.duckdb'), { kind: 'duckdb', options: { path: 'dados.duckdb' }, secrets: {} });
    assert.equal(p('sqlite:///'), undefined);
  });

  it('modo SSL dos parâmetros (PostgreSQL, MySQL, SQL Server)', () => {
    assert.equal(p('postgres://h/d?sslmode=disable')?.options.ssl, 'disable');
    assert.equal(p('postgres://h/d?sslmode=require')?.options.ssl, 'require');
    assert.equal(p('postgres://h/d?sslmode=verify-full')?.options.ssl, 'verify');
    assert.equal(p('postgres://h/d?sslmode=prefer')?.options.ssl, 'prefer');
    assert.equal(p('postgres://h/d?sslmode=allow')?.options.ssl, 'prefer');
    assert.equal(p('postgres://h/d?ssl=true')?.options.ssl, 'require');
    assert.equal(p('postgres://h/d?schema=public&connection_limit=5')?.options.ssl, undefined, 'parâmetros que não são de SSL passam batido');
    assert.equal(p('mysql://h/d?ssl-mode=REQUIRED')?.options.ssl, 'require');
    assert.equal(p('mysql://h/d?ssl-mode=VERIFY_IDENTITY')?.options.ssl, 'verify');
    assert.equal(p('mssql://h/d?encrypt=false')?.options.ssl, 'disable');
    assert.equal(p('mssql://h/d?encrypt=true&trustServerCertificate=true')?.options.ssl, 'require');
  });

  it('o que não é string de conexão: undefined', () => {
    for (const bad of ['', '   ', 'localhost', 'postgres', 'http://exemplo.com', 'ftp://x/y', 'texto qualquer', 'postgres://', 'postgres://@/db', 'a\nb', '\npostgres://h/d\n x']) {
      assert.equal(p(bad), undefined, JSON.stringify(bad));
    }
  });
});

describe('buildConnectionString', () => {
  const pg = { host: 'db.exemplo.com', port: '5432', user: 'ana', database: 'vendas' };

  it('sem a senha por padrão; com a senha escapada quando pedido', () => {
    assert.equal(buildConnectionString('postgres', pg, { password: 'p@ss/w:rd#' }), 'postgresql://ana@db.exemplo.com:5432/vendas');
    assert.equal(buildConnectionString('postgres', pg, { password: 'p@ss/w:rd#' }, { password: true }), 'postgresql://ana:p%40ss%2Fw%3Ard%23@db.exemplo.com:5432/vendas');
  });

  it('o que falta some, sem deixar "@" ou ":" sobrando', () => {
    assert.equal(buildConnectionString('postgres', { host: 'h' }, {}), 'postgresql://h');
    assert.equal(buildConnectionString('postgres', { host: 'h', port: '5433' }, {}), 'postgresql://h:5433');
    assert.equal(buildConnectionString('postgres', { user: 'u' }, {}), 'postgresql://u@localhost');
    assert.equal(buildConnectionString('postgres', { host: 'h', database: 'meu banco' }, {}), 'postgresql://h/meu%20banco');
    assert.equal(buildConnectionString('postgres', { host: '::1', port: '5432' }, {}), 'postgresql://[::1]:5432');
  });

  it('o modo SSL vira parâmetro; "prefer" (o padrão) não escreve nada', () => {
    assert.equal(buildConnectionString('postgres', { ...pg, ssl: 'disable' }, {}), 'postgresql://ana@db.exemplo.com:5432/vendas?sslmode=disable');
    assert.equal(buildConnectionString('postgres', { ...pg, ssl: 'verify' }, {}), 'postgresql://ana@db.exemplo.com:5432/vendas?sslmode=verify-full');
    assert.equal(buildConnectionString('postgres', { ...pg, ssl: 'prefer' }, {}), 'postgresql://ana@db.exemplo.com:5432/vendas');
    assert.equal(buildConnectionString('mysql', { host: 'h', ssl: 'require' }, {}), 'mysql://h?ssl-mode=REQUIRED');
    assert.equal(buildConnectionString('mssql', { host: 'h', ssl: 'require' }, {}), 'mssql://h?encrypt=true&trustServerCertificate=true');
  });

  it('Redis (rediss com TLS, senha sem usuário), Mongo (senha tirada da string) e arquivos', () => {
    assert.equal(buildConnectionString('redis', { host: 'cache', port: '6379', database: '1', ssl: 'disable' }, { password: 'x' }, { password: true }), 'redis://:x@cache:6379/1');
    assert.equal(buildConnectionString('redis', { host: 'cache', ssl: 'require' }, {}), 'rediss://cache');
    const uri = 'mongodb://ana:segredo@h1:27017,h2:27017/db?authSource=admin';
    assert.equal(buildConnectionString('mongodb', {}, { uri }, { password: true }), uri);
    assert.equal(buildConnectionString('mongodb', {}, { uri }), 'mongodb://ana@h1:27017,h2:27017/db?authSource=admin');
    assert.equal(buildConnectionString('mongodb', {}, { uri: 'mongodb+srv://ana:x@c.mongodb.net/db' }), 'mongodb+srv://ana@c.mongodb.net/db');
    assert.equal(buildConnectionString('mongodb', {}, { uri: 'mongodb://h:27017' }), 'mongodb://h:27017', 'sem usuário nem senha: igual');
    assert.equal(buildConnectionString('mongodb', {}, {}), undefined);
    assert.equal(buildConnectionString('sqlite', { path: 'C:\\Users\\ana\\app.sqlite' }, {}), 'sqlite:///C:/Users/ana/app.sqlite');
    assert.equal(buildConnectionString('sqlite', { path: '/var/dados/app.db' }, {}), 'sqlite:////var/dados/app.db');
    assert.equal(buildConnectionString('duckdb', { path: ':memory:' }, {}), 'duckdb:///:memory:');
    assert.equal(buildConnectionString('files', { files: ['a.csv'] }, {}), undefined, 'arquivos não têm string de conexão');
    assert.equal(buildConnectionString('desconhecido', {}, {}), undefined);
  });

  it('Databricks (JDBC), com e sem o token', () => {
    const o = { host: 'adb-1.azuredatabricks.net', httpPath: '/sql/1.0/warehouses/abc', authType: 'token' };
    assert.equal(buildConnectionString('databricks', o, { token: 'dapi123' }), 'jdbc:databricks://adb-1.azuredatabricks.net:443;httpPath=/sql/1.0/warehouses/abc;AuthMech=3;UID=token');
    assert.equal(buildConnectionString('databricks', o, { token: 'dapi123' }, { password: true }), 'jdbc:databricks://adb-1.azuredatabricks.net:443;httpPath=/sql/1.0/warehouses/abc;AuthMech=3;UID=token;PWD=dapi123');
  });

  it('ida e volta: o que se monta, lê-se de novo igual', () => {
    const cases: [string, Record<string, string>, Record<string, string>][] = [
      ['postgres', { host: 'h', port: '5432', user: 'u@x', database: 'd b', ssl: 'require' }, { password: 'a:b@c/d#e%f' }],
      ['mysql', { host: 'h', port: '3306', user: 'root', database: 'app', ssl: 'verify' }, { password: 'x y' }],
      ['mssql', { host: 'srv', port: '1433', user: 'sa', database: 'v', ssl: 'disable' }, { password: 'Pw#1' }],
      ['redis', { host: 'c', port: '6379', database: '3', ssl: 'require' }, { password: 'z' }],
      ['sqlite', { path: 'C:/x/y.db' }, {}],
    ];
    for (const [kind, options, secrets] of cases) {
      const text = buildConnectionString(kind, options, secrets, { password: true })!;
      const back = parseConnectionString(text)!;
      assert.equal(back.kind, kind, text);
      assert.deepEqual(back.options, options, text);
      assert.deepEqual(back.secrets, secrets, text);
    }
  });
});

describe('hasPasswordInString', () => {
  it('diz se há senha que iria para a string (para perguntar "com ou sem")', () => {
    assert.equal(hasPasswordInString('postgres', { password: 'x' }), true);
    assert.equal(hasPasswordInString('postgres', {}), false);
    assert.equal(hasPasswordInString('mongodb', { uri: 'mongodb://u:p@h/db' }), true);
    assert.equal(hasPasswordInString('mongodb', { uri: 'mongodb://u@h/db' }), false);
    assert.equal(hasPasswordInString('mongodb', { uri: 'mongodb://h:27017' }), false);
    assert.equal(hasPasswordInString('databricks', { token: 't' }), true);
    assert.equal(hasPasswordInString('sqlite', {}), false);
  });
});
