// Descobrir conexões em arquivos .env: o parser do dotenv e o que vira candidato (parte pura).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { discoverInEnv, mergeCandidates, parseDotenv } from '../src/core/envDiscovery';

const find = (text: string, file = '.env', baseDir = '') => discoverInEnv(parseDotenv(text), file, baseDir);

describe('parseDotenv', () => {
  it('KEY=valor, export, aspas, comentários e linhas em branco', () => {
    const env = parseDotenv(['# comentário', '', 'A=1', 'export B=dois', 'C="com espaço # não é comentário"', "D='simples $A'", 'E=sem aspas # comentário', 'F =  solto  ', 'G='].join('\n'));
    assert.deepEqual([...env], [['A', '1'], ['B', 'dois'], ['C', 'com espaço # não é comentário'], ['D', 'simples $A'], ['E', 'sem aspas'], ['F', 'solto'], ['G', '']]);
  });
  it('CRLF e escapes dentro de aspas duplas', () => {
    const env = parseDotenv('A="x\\ny"\r\nB="aspa \\" dentro"\r\nC=fim');
    assert.equal(env.get('A'), 'x\ny');
    assert.equal(env.get('B'), 'aspa " dentro');
    assert.equal(env.get('C'), 'fim');
  });
  it('expande ${OUTRA}, ${OUTRA:-padrão} e $OUTRA com o que já foi definido; aspas simples não expandem; o que não existe fica como está', () => {
    const env = parseDotenv('H=db.local\nURL=postgres://u:p@${H}:5432/d\nX=${NADA:-padrao}\nY=$H/x\nZ=${NAO_DEFINIDA}\nS=\'${H}\'');
    assert.equal(env.get('URL'), 'postgres://u:p@db.local:5432/d');
    assert.equal(env.get('X'), 'padrao');
    assert.equal(env.get('Y'), 'db.local/x');
    assert.equal(env.get('Z'), '${NAO_DEFINIDA}');
    assert.equal(env.get('S'), '${H}');
  });
  it('senha com # e = (sem aspas, o # só abre comentário depois de um espaço)', () => {
    assert.equal(parseDotenv('P=ab#c=d').get('P'), 'ab#c=d');
  });
});

describe('descobrir: URLs', () => {
  it('DATABASE_URL (Prisma/Rails/Heroku): tipo, servidor, banco, usuário e senha (a senha só no cofre)', () => {
    const [c] = find('DATABASE_URL="postgresql://app:s3cr3t@db.exemplo.com:5432/vendas?schema=public"');
    assert.equal(c!.kind, 'postgres');
    assert.deepEqual(c!.options, { host: 'db.exemplo.com', port: '5432', user: 'app', database: 'vendas' });
    assert.deepEqual(c!.secrets, { password: 's3cr3t' });
    assert.deepEqual(c!.sources, [{ file: '.env', vars: ['DATABASE_URL'] }]);
    assert.match(c!.id, /^[0-9a-f]{12}$/);
  });
  it('qualquer nome de variável serve, desde que o valor seja uma string de conexão (e várias no mesmo arquivo)', () => {
    const found = find(['MONGO_URI=mongodb://u:p@h:27017/app', 'CACHE=redis://:x@cache:6379/1', 'API=https://api.exemplo.com', 'ConnectionStrings__Default=Server=srv,1433;Database=v;User Id=sa;Password=p;TrustServerCertificate=True'].join('\n'));
    assert.deepEqual(found.map((c) => [c.kind, c.sources[0]!.vars[0]]), [['mongodb', 'MONGO_URI'], ['redis', 'CACHE'], ['mssql', 'ConnectionStrings__Default']]);
  });
  it('SQLite do Prisma (file:./dev.db) vira o caminho, relativo à pasta do .env', () => {
    const [c] = find('DATABASE_URL="file:./dev.db"', '.env', 'C:/projeto/api');
    assert.deepEqual([c!.kind, c!.options], ['sqlite', { path: 'C:/projeto/api/dev.db' }]);
    assert.equal(find('OUTRO="file:./x.txt"').length, 0, 'file: só vale em variável de banco');
  });
  it('modelo não preenchido não é conexão: placeholders, ${...} não resolvido, <...>', () => {
    for (const v of ['postgres://user:pass@<host>:5432/db', 'postgres://u:p@${DB_HOST}:5432/d', 'postgres://u:p@your-host/db', 'DATABASE_URL=']) {
      assert.deepEqual(find(v.includes('=') ? v : `DATABASE_URL=${v}`), [], v);
    }
  });
});

describe('descobrir: grupos de variáveis', () => {
  it('DB_HOST / DB_PORT / DB_USER / DB_PASSWORD / DB_NAME com o tipo vindo de DB_CONNECTION (Laravel)', () => {
    const [c] = find(['DB_CONNECTION=mysql', 'DB_HOST=127.0.0.1', 'DB_PORT=3306', 'DB_DATABASE=loja', 'DB_USERNAME=root', 'DB_PASSWORD=segredo'].join('\n'));
    assert.equal(c!.kind, 'mysql');
    assert.deepEqual(c!.options, { host: '127.0.0.1', port: '3306', user: 'root', database: 'loja' });
    assert.deepEqual(c!.secrets, { password: 'segredo' });
    assert.deepEqual(c!.sources[0]!.vars.sort(), ['DB_CONNECTION', 'DB_DATABASE', 'DB_HOST', 'DB_PASSWORD', 'DB_PORT', 'DB_USERNAME']);
  });
  it('sem DB_CONNECTION o tipo vem da porta (5432 → PostgreSQL, 1433 → SQL Server...)', () => {
    assert.equal(find('DB_HOST=h\nDB_PORT=5432\nDB_USER=u\nDB_PASSWORD=p')[0]!.kind, 'postgres');
    assert.equal(find('DB_HOST=h\nDB_PORT=1433\nDB_USER=sa\nDB_PASSWORD=p')[0]!.kind, 'mssql');
    assert.equal(find('DB_HOST=h\nDB_PORT=27017\nDB_USER=u\nDB_PASSWORD=p')[0]!.kind, 'mongodb');
  });
  it('as variáveis padrão do libpq (PGHOST, PGPORT, PGUSER, PGPASSWORD, PGDATABASE)', () => {
    const [c] = find('PGHOST=h\nPGPORT=5433\nPGUSER=ana\nPGPASSWORD=x\nPGDATABASE=meu');
    assert.deepEqual([c!.kind, c!.options, c!.secrets], ['postgres', { host: 'h', port: '5433', user: 'ana', database: 'meu' }, { password: 'x' }]);
  });
  it('prefixos POSTGRES_, MYSQL_, MSSQL_, REDIS_ no mesmo arquivo viram uma conexão cada', () => {
    const found = find(['POSTGRES_HOST=pg', 'POSTGRES_USER=a', 'POSTGRES_PASSWORD=b', 'POSTGRES_DB=c', 'MYSQL_HOST=my', 'MYSQL_USER=r', 'MYSQL_PASSWORD=s', 'REDIS_HOST=cache', 'REDIS_PORT=6380', 'REDIS_DB=2', 'REDIS_PASSWORD=z'].join('\n'));
    assert.deepEqual(found.map((c) => c.kind).sort(), ['mysql', 'postgres', 'redis']);
    const redis = found.find((c) => c.kind === 'redis')!;
    assert.deepEqual(redis.options, { host: 'cache', port: '6380', database: '2' });
    assert.deepEqual(redis.secrets, { password: 'z' });
  });
  it('prefixo composto (APP_DB_HOST, ANALYTICS_PG_HOST) e minúsculas', () => {
    assert.equal(find('ANALYTICS_PG_HOST=h\nANALYTICS_PG_USER=u\nANALYTICS_PG_PASSWORD=p')[0]!.kind, 'postgres');
    assert.equal(find('db_host=h\ndb_port=3306\ndb_user=u\ndb_password=p')[0]!.kind, 'mysql');
  });
  it('Mongo por partes vira uma string de conexão no cofre (senha escapada)', () => {
    const [c] = find('MONGO_HOST=m\nMONGO_PORT=27017\nMONGO_USER=ana\nMONGO_PASSWORD=p@ss/1\nMONGO_DB=app');
    assert.equal(c!.kind, 'mongodb');
    assert.deepEqual(c!.options, {});
    assert.equal(c!.secrets.uri, 'mongodb://ana:p%40ss%2F1@m:27017/app');
  });
  it('um HOST que não é de banco não entra (SMTP, API, S3...)', () => {
    assert.deepEqual(find('SMTP_HOST=smtp.exemplo.com\nSMTP_PORT=587\nSMTP_USER=u\nSMTP_PASSWORD=p'), []);
    assert.deepEqual(find('API_HOST=api.exemplo.com\nAPI_PORT=8080'), []);
    assert.deepEqual(find('DB_HOST=<seu-host>\nDB_PORT=5432\nDB_USER=u'), [], 'host de modelo');
  });
  it('.env de Docker sem servidor (POSTGRES_USER/PASSWORD/DB): o banco do contêiner, em localhost, avisando', () => {
    const [c] = find('POSTGRES_USER=app\nPOSTGRES_PASSWORD=pw\nPOSTGRES_DB=app_dev');
    assert.deepEqual([c!.kind, c!.options, c!.secrets], ['postgres', { host: 'localhost', user: 'app', database: 'app_dev' }, { password: 'pw' }]);
    assert.match(c!.notes![0]!, /assumed localhost/);
    assert.deepEqual(c!.sources[0]!.vars.sort(), ['POSTGRES_DB', 'POSTGRES_PASSWORD', 'POSTGRES_USER']);
    const my = find('MYSQL_ROOT_PASSWORD=raiz\nMYSQL_DATABASE=loja')[0]!;
    assert.deepEqual([my.kind, my.options, my.secrets], ['mysql', { host: 'localhost', user: 'root', database: 'loja' }, { password: 'raiz' }]);
    assert.ok(my.sources[0]!.vars.includes('MYSQL_ROOT_PASSWORD') && !my.sources[0]!.vars.includes('MYSQL_USER'));
    assert.deepEqual(find('REDIS_FOO=1'), [], 'só o prefixo solto não diz nada');
  });
});

describe('descobrir: repetidos e vários arquivos', () => {
  it('URL e grupo que descrevem o mesmo banco viram um candidato só (com as variáveis das duas)', () => {
    const found = find(['DATABASE_URL=postgres://app:pw@db:5432/loja', 'DB_HOST=db', 'DB_PORT=5432', 'DB_NAME=loja', 'DB_USER=app', 'DB_PASSWORD=pw'].join('\n'));
    assert.equal(found.length, 1);
    assert.ok(found[0]!.sources[0]!.vars.includes('DATABASE_URL') && found[0]!.sources[0]!.vars.includes('DB_HOST'));
  });
  it('o mesmo destino em .env e .env.local: uma entrada, duas fontes, e a senha de quem a tiver', () => {
    const a = find('DATABASE_URL=postgres://app@db:5432/loja', '.env');
    const b = find('DATABASE_URL=postgres://app:pw@db:5432/loja', '.env.local');
    const merged = mergeCandidates([a, b]);
    assert.equal(merged.length, 1);
    assert.deepEqual(merged[0]!.sources.map((s) => s.file), ['.env', '.env.local']);
    assert.deepEqual(merged[0]!.secrets, { password: 'pw' });
  });
  it('destinos diferentes ficam separados (produção e desenvolvimento)', () => {
    const merged = mergeCandidates([find('DATABASE_URL=postgres://a:b@prod.exemplo.com/app', '.env.production'), find('DATABASE_URL=postgres://a:b@localhost/app', '.env.development')]);
    assert.equal(merged.length, 2);
    assert.notEqual(merged[0]!.id, merged[1]!.id);
  });
  it('o id é estável: o mesmo destino dá o mesmo id', () => {
    const id = (text: string) => find(text)[0]!.id;
    assert.equal(id('DATABASE_URL=postgres://a:b@h/d'), id('OUTRO_NOME=postgres://a:b@h/d'), 'o nome da variável não conta');
    assert.equal(id('DATABASE_URL=postgres://a:b@h/d'), id('DATABASE_URL=postgres://a:outra@h/d'), 'a senha não conta');
    assert.notEqual(id('DATABASE_URL=postgres://a:b@h/d'), id('DATABASE_URL=postgres://a:b@h/e'), 'outro banco é outro destino');
    assert.notEqual(id('DATABASE_URL=postgres://a:b@h/d'), id('DATABASE_URL=postgres://c:b@h/d'), 'outro usuário é outro destino');
  });
  it('arquivo vazio ou só com comentários: nada', () => {
    assert.deepEqual(find(''), []);
    assert.deepEqual(find('# só comentário\nFOO=bar\nPORT=3000'), []);
  });
});
