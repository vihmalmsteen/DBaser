// ---------------------------------------------------------------------------------------------------------------------
// Strings de conexão: ler (colar uma URL e o formulário se preenche) e montar (copiar a string de uma conexão). Pura, sem `vscode`.
// Entende as URLs de cada banco (postgresql://, mysql://, sqlserver://, mongodb://, redis://, sqlite://), com prefixos de driver
// (`postgresql+psycopg2://`, `jdbc:postgresql://`) e a forma "ADO" do SQL Server (`Server=...;Database=...;User Id=...;Password=...`).
// ---------------------------------------------------------------------------------------------------------------------

export interface ParsedConnection {
  /** Chave do DriverFactory: postgres, mysql, mssql, mongodb, redis, sqlite, duckdb. */
  kind: string;
  /** Campos que o formulário daquele tipo conhece (host, port, user, database, ssl, path...). */
  options: Record<string, string>;
  /** O que vai para o cofre de segredos (password; no Mongo, a string inteira em `uri`). */
  secrets: Record<string, string>;
}

type Options = Record<string, string | string[]>;

/** Porta padrão de cada tipo. */
export const DEFAULT_PORT: Record<string, string> = { postgres: '5432', mysql: '3306', mssql: '1433', redis: '6379', mongodb: '27017' };

const SCHEMES: Record<string, string> = {
  postgres: 'postgres', postgresql: 'postgres', pg: 'postgres', psql: 'postgres',
  mysql: 'mysql', mariadb: 'mysql',
  mssql: 'mssql', sqlserver: 'mssql', sqlsrv: 'mssql',
  mongodb: 'mongodb',
  redis: 'redis', rediss: 'redis',
  sqlite: 'sqlite', sqlite3: 'sqlite',
  duckdb: 'duckdb',
};

const decode = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s; // `%` solto numa senha: fica como foi escrito
  }
};
const enc = (s: string): string => encodeURIComponent(s);

/** `a=b&c=d` (sem o `?`) → chaves em minúsculas. */
function queryOf(text: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of (text ?? '').split(/[&;]/)) {
    const i = pair.indexOf('=');
    if (i > 0) out[pair.slice(0, i).trim().toLowerCase()] = decode(pair.slice(i + 1));
  }
  return out;
}

const truthy = (v: string | undefined): boolean => v !== undefined && /^(1|true|yes|require|required|on)$/i.test(v);
const falsy = (v: string | undefined): boolean => v !== undefined && /^(0|false|no|disable|disabled|off)$/i.test(v);

/** O modo SSL do DBaser que corresponde aos parâmetros da URL (ou `undefined` se a URL não diz nada). */
function sslFrom(kind: string, q: Record<string, string>, scheme: string): string | undefined {
  if (kind === 'redis' && scheme === 'rediss') return 'require';
  const mode = (q.sslmode ?? q['ssl-mode'] ?? q.ssl_mode ?? '').toLowerCase();
  if (mode) {
    if (/^(disable|disabled)$/.test(mode)) return 'disable';
    if (/^(allow|prefer|preferred)$/.test(mode)) return 'prefer';
    if (/^(require|required)$/.test(mode)) return 'require';
    if (/^(verify|verify-ca|verify-full|verify_ca|verify_identity|verify-identity)$/.test(mode)) return 'verify';
  }
  if (kind === 'mssql') {
    if (falsy(q.encrypt)) return 'disable';
    if (truthy(q.encrypt)) return truthy(q.trustservercertificate) ? 'require' : 'verify';
    return undefined;
  }
  if (truthy(q.ssl) || truthy(q.tls)) return 'require';
  if (falsy(q.ssl) || falsy(q.tls)) return 'disable';
  return undefined;
}

/** Lê uma URL de banco: `esquema://[usuário[:senha]@]host[:porta][/banco][?parâmetros]`. A senha pode ter `@` sem escapar (vale o último). */
function parseUrl(text: string): ParsedConnection | undefined {
  const m = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/is.exec(text);
  if (!m) return undefined;
  const scheme = m[1]!.toLowerCase();
  const kind = SCHEMES[scheme.split('+')[0]!];
  if (!kind) return undefined;
  const rest = m[2]!;

  if (kind === 'mongodb') return { kind, options: {}, secrets: { uri: text } }; // a string vai inteira (vários hosts, authSource...)
  if (kind === 'sqlite' || kind === 'duckdb') {
    // sqlite:///relativo.db · sqlite:////abs/olute.db · sqlite:///C:/pasta/arquivo.db · sqlite:///:memory:
    const path = rest.split('?')[0]!;
    const file = decode(/^\/[A-Za-z]:[\\/]/.test(path) ? path.slice(1) : path.startsWith('//') ? path.slice(1) : path.startsWith('/') ? path.slice(1) : path);
    return file ? { kind, options: { path: file }, secrets: {} } : undefined;
  }

  const q = queryOf(rest.includes('?') ? rest.slice(rest.indexOf('?') + 1) : undefined);
  const beforeQuery = rest.includes('?') ? rest.slice(0, rest.indexOf('?')) : rest;
  const slash = beforeQuery.indexOf('/');
  const authority = slash >= 0 ? beforeQuery.slice(0, slash) : beforeQuery;
  const db = slash >= 0 ? decode(beforeQuery.slice(slash + 1)) : '';
  const at = authority.lastIndexOf('@');
  const userinfo = at >= 0 ? authority.slice(0, at) : '';
  const hostport = at >= 0 ? authority.slice(at + 1) : authority;
  const options: Record<string, string> = {};
  const secrets: Record<string, string> = {};

  let user = userinfo;
  let password: string | undefined;
  const colon = userinfo.indexOf(':');
  if (colon >= 0) {
    user = userinfo.slice(0, colon);
    password = userinfo.slice(colon + 1);
  }
  user = decode(user) || q.user || q.username || q.uid || '';
  password = password !== undefined && password !== '' ? decode(password) : q.password ?? q.pwd;

  const ipv6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(hostport);
  const hp = ipv6 ?? /^([^:]*)(?::(\d+))?$/.exec(hostport);
  if (!hp) return undefined;
  const host = decode(hp[1]!);
  if (!host && kind !== 'redis') return undefined;
  if (host) options.host = host;
  if (hp[2]) options.port = hp[2];
  if (user) options.user = user;
  if (kind === 'redis') {
    if (/^\d+$/.test(db)) options.database = db;
  } else if (db) {
    options.database = db;
  } else if (q.database ?? q.dbname ?? q.db) {
    options.database = (q.database ?? q.dbname ?? q.db)!;
  }
  if (password) secrets.password = password;
  const ssl = sslFrom(kind, q, scheme);
  if (ssl) options.ssl = ssl;
  return { kind, options, secrets };
}

/** SQL Server no formato ADO/.NET: `Server=host,1433;Database=db;User Id=sa;Password=...;Encrypt=True`. */
function parseAdo(text: string): ParsedConnection | undefined {
  const pairs = text.split(';').map((p) => p.trim()).filter(Boolean);
  if (pairs.length < 2 || !pairs.every((p) => p.includes('='))) return undefined;
  const map: Record<string, string> = {};
  for (const p of pairs) {
    const i = p.indexOf('=');
    map[p.slice(0, i).trim().toLowerCase().replace(/\s+/g, '')] = p.slice(i + 1).trim();
  }
  const server = map.server ?? map.datasource ?? map.address ?? map.addr ?? map.networkaddress;
  if (!server) return undefined;
  // só é "do SQL Server" com um sinal próprio (senão qualquer `a=b;c=d` viraria conexão)
  const signal = 'initialcatalog' in map || 'userid' in map || 'integratedsecurity' in map || 'trustservercertificate' in map || /^(tcp:)?[^,]+,\d+$/.test(server) || 'multipleactiveresultsets' in map;
  if (!signal) return undefined;
  const options: Record<string, string> = {};
  const hostport = server.replace(/^tcp:/i, '');
  const comma = /^(.*?),(\d+)$/.exec(hostport);
  options.host = (comma ? comma[1]! : hostport) || 'localhost';
  if (comma) options.port = comma[2]!;
  const database = map.initialcatalog ?? map.database;
  if (database) options.database = database;
  const user = map.userid ?? map.uid ?? map.user ?? map.username;
  if (user) options.user = user;
  const ssl = sslFrom('mssql', { encrypt: map.encrypt ?? '', trustservercertificate: map.trustservercertificate ?? '' }, '');
  if (ssl) options.ssl = ssl;
  const password = map.password ?? map.pwd;
  return { kind: 'mssql', options, secrets: password ? { password } : {} };
}

/** Lê a string de conexão que a pessoa colou. `undefined` se não parece uma. */
export function parseConnectionString(input: string): ParsedConnection | undefined {
  let text = input.trim().replace(/^(['"])(.*)\1$/s, '$2').trim();
  if (!text || /[\r\n]/.test(text)) return undefined;
  text = text.replace(/^jdbc:/i, '');
  if (/^sqlserver:\/\/[^;/?]*;/i.test(text)) {
    // JDBC do SQL Server: sqlserver://host:1433;databaseName=db;user=sa;password=x
    const [head, ...props] = text.split(';');
    const base = parseUrl(head!);
    if (!base) return undefined;
    const p = queryOf(props.join(';'));
    if (p.databasename ?? p.database) base.options.database = (p.databasename ?? p.database)!;
    if (p.user) base.options.user = p.user;
    if (p.password) base.secrets.password = p.password;
    return base;
  }
  return parseUrl(text) ?? parseAdo(text);
}

export interface BuildOptions {
  /** Põe a senha na string (por padrão não: ela fica de fora e a string pode ir para um chat ou um documento). */
  password?: boolean;
}

const s = (o: Options, k: string): string => (typeof o[k] === 'string' ? (o[k] as string).trim() : '');

/** `usuário:senha@host:porta/banco` com o que houver, tudo escapado. */
function authority(o: Options, secrets: Record<string, string>, includePassword: boolean, withDb: boolean): string {
  const user = s(o, 'user');
  const pass = includePassword ? secrets.password ?? '' : '';
  const userinfo = user || pass ? `${enc(user)}${pass ? `:${enc(pass)}` : ''}@` : '';
  const host = s(o, 'host') || 'localhost';
  const port = s(o, 'port');
  const db = s(o, 'database');
  return `${userinfo}${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}${port ? `:${port}` : ''}${withDb && db ? `/${enc(db)}` : ''}`;
}

const query = (pairs: [string, string | undefined][]): string => {
  const parts = pairs.filter((p): p is [string, string] => p[1] !== undefined).map(([k, v]) => `${k}=${v}`);
  return parts.length ? `?${parts.join('&')}` : '';
};

/** O caminho como vai depois de `sqlite:///`: `C:\x\y.db` → `C:/x/y.db`; `/abs/y.db` fica como está (a URL é `sqlite:////abs/y.db`). */
const filePath = (p: string): string => p.replace(/\\/g, '/');

/**
 * A string de conexão de uma conexão do DBaser, no formato de URL do banco. `undefined` para o que não tem string (arquivos, Databricks sem
 * servidor). Túnel SSH não entra: a URL descreve o banco como o servidor SSH o enxerga.
 */
export function buildConnectionString(kind: string, options: Options, secrets: Record<string, string>, opts: BuildOptions = {}): string | undefined {
  const withPassword = opts.password === true;
  const ssl = s(options, 'ssl');
  switch (kind) {
    case 'postgres': {
      const mode = ssl === 'disable' ? 'disable' : ssl === 'require' ? 'require' : ssl === 'verify' ? 'verify-full' : undefined;
      return `postgresql://${authority(options, secrets, withPassword, true)}${query([['sslmode', mode]])}`;
    }
    case 'mysql': {
      const mode = ssl === 'disable' ? 'DISABLED' : ssl === 'require' ? 'REQUIRED' : ssl === 'verify' ? 'VERIFY_IDENTITY' : undefined;
      return `mysql://${authority(options, secrets, withPassword, true)}${query([['ssl-mode', mode]])}`;
    }
    case 'mssql': {
      const pairs: [string, string | undefined][] =
        ssl === 'disable' ? [['encrypt', 'false']] : ssl === 'require' ? [['encrypt', 'true'], ['trustServerCertificate', 'true']] : ssl === 'verify' ? [['encrypt', 'true']] : [];
      return `mssql://${authority(options, secrets, withPassword, true)}${query(pairs)}`;
    }
    case 'redis': {
      const db = s(options, 'database');
      const user = s(options, 'user');
      const pass = withPassword ? secrets.password ?? '' : '';
      const userinfo = user || pass ? `${enc(user)}${pass ? `:${enc(pass)}` : ''}@` : '';
      const host = s(options, 'host') || 'localhost';
      return `${ssl && ssl !== 'disable' ? 'rediss' : 'redis'}://${userinfo}${host}${s(options, 'port') ? `:${s(options, 'port')}` : ''}${db ? `/${db}` : ''}`;
    }
    case 'mongodb': {
      const uri = secrets.uri;
      if (!uri) return undefined;
      return withPassword ? uri : uri.replace(/^(mongodb(?:\+srv)?:\/\/)([^/@?]*?):[^@/]*@/i, '$1$2@');
    }
    case 'sqlite':
    case 'duckdb': {
      const path = s(options, 'path');
      return path ? `${kind}:///${filePath(path)}` : undefined;
    }
    case 'databricks': {
      const host = s(options, 'host');
      const http = s(options, 'httpPath');
      if (!host || !http) return undefined;
      const token = options.authType === undefined || options.authType === 'token' ? (withPassword ? secrets.token : undefined) : undefined;
      return `jdbc:databricks://${host}:443;httpPath=${http};AuthMech=3${options.authType === undefined || options.authType === 'token' ? `;UID=token${token ? `;PWD=${token}` : ''}` : ''}`;
    }
    default:
      return undefined;
  }
}

/** Esta conexão tem uma senha guardada que entraria na string? (para perguntar "com ou sem a senha"). */
export function hasPasswordInString(kind: string, secrets: Record<string, string>): boolean {
  if (kind === 'mongodb') return /^mongodb(\+srv)?:\/\/[^/@?]*:[^@/]*@/i.test(secrets.uri ?? '');
  if (kind === 'databricks') return !!secrets.token;
  return !!secrets.password;
}
