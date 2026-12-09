import { createHash } from 'node:crypto';
import { DEFAULT_PORT, parseConnectionString } from './connectionUrl';
import { t } from './i18n';

// ---------------------------------------------------------------------------------------------------------------------
// Descobrir conexões nos arquivos `.env` do projeto: URLs (`DATABASE_URL=postgres://...`) e grupos de variáveis (`DB_HOST`, `DB_PORT`,
// `DB_USER`, `DB_PASSWORD`, `DB_NAME`; `PGHOST`...; `MYSQL_*`; `REDIS_*`). Pura: recebe o TEXTO dos arquivos (quem lê é a extensão).
// ---------------------------------------------------------------------------------------------------------------------

/** `KEY=valor` de um .env. Aceita `export`, aspas, comentário depois do valor e `${OUTRA}` / `${OUTRA:-padrão}` de variáveis já definidas. */
export function parseDotenv(text: string): Map<string, string> {
  const env = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const name = m[1]!;
    let raw = m[2]!;
    let value: string;
    let expand = true;
    if (raw.startsWith('"')) {
      const end = /(?<!\\)"/.exec(raw.slice(1));
      value = (end ? raw.slice(1, 1 + end.index) : raw.slice(1)).replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    } else if (raw.startsWith("'")) {
      const end = raw.indexOf("'", 1);
      value = end >= 0 ? raw.slice(1, end) : raw.slice(1);
      expand = false;
    } else {
      raw = raw.replace(/\s+#.*$/, '').trim();
      value = raw;
    }
    if (expand) {
      value = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (all, braced: string | undefined, fallback: string | undefined, bare: string | undefined) => {
        const known = env.get((braced ?? bare)!);
        if (known !== undefined && known !== '') return known;
        return fallback ?? (known !== undefined ? known : all); // não definida: fica como está (o candidato com `${...}` no host é descartado)
      });
    }
    env.set(name, value);
  }
  return env;
}

export interface EnvCandidate {
  /** Estável para o mesmo destino (tipo, servidor, porta, banco, usuário). */
  id: string;
  kind: string;
  options: Record<string, string>;
  /** Senha (ou, no Mongo, a string de conexão): só a extensão a conhece; nunca vai para a tela. */
  secrets: Record<string, string>;
  /** De onde saiu: arquivo e variáveis. O mesmo destino em vários arquivos vira uma entrada com várias fontes. */
  sources: { file: string; vars: string[] }[];
  /** O que foi suposto ("o arquivo não diz o servidor: assumi localhost"). */
  notes?: string[];
}

const PLACEHOLDER = /[<>]|\$\{|\{\{|^(your|seu|sua|change|changeme|example|xxx+|host)([-_.]|$)/i;
const isPlaceholder = (v: string | undefined): boolean => !v || PLACEHOLDER.test(v.trim());

/** O tipo pelo prefixo da variável (`POSTGRES_HOST`, `PGHOST`, `MYSQL_DB_HOST`, `APP_REDIS_HOST`...). */
function kindOfPrefix(prefix: string): string | undefined {
  const p = prefix.toUpperCase();
  if (/(^|_)(POSTGRES(QL)?|PGSQL|PSQL|PG)(_|$)/.test(p)) return 'postgres';
  if (/MYSQL|MARIA/.test(p)) return 'mysql';
  if (/MSSQL|SQLSERVER|SQL_SERVER|SQLSRV/.test(p)) return 'mssql';
  if (/MONGO/.test(p)) return 'mongodb';
  if (/REDIS/.test(p)) return 'redis';
  return undefined;
}

/** O tipo pelo valor de uma variável como `DB_CONNECTION=pgsql` (Laravel), `DB_TYPE=mysql`, `DATABASE_DRIVER=postgres`. */
function kindOfValue(value: string | undefined): string | undefined {
  const v = (value ?? '').trim().toLowerCase();
  if (/^(pgsql|postgres|postgresql|pg)$/.test(v)) return 'postgres';
  if (/^(mysql|mysql2|mariadb)$/.test(v)) return 'mysql';
  if (/^(sqlsrv|mssql|sqlserver|sql_server)$/.test(v)) return 'mssql';
  if (/^(mongo|mongodb)$/.test(v)) return 'mongodb';
  if (/^redis$/.test(v)) return 'redis';
  return undefined;
}

const kindOfPort = (port: string | undefined): string | undefined =>
  ({ '5432': 'postgres', '5433': 'postgres', '3306': 'mysql', '1433': 'mssql', '27017': 'mongodb', '6379': 'redis', '6380': 'redis' } as Record<string, string>)[port ?? ''];

const HOST = ['HOST', 'HOSTNAME', 'SERVER', 'ADDR', 'ADDRESS'];
const PORT = ['PORT'];
const USER = ['USER', 'USERNAME', 'USER_NAME', 'LOGIN'];
const PASSWORD = ['PASSWORD', 'PASS', 'PWD', 'PASSWD'];
const NAME = ['NAME', 'DATABASE', 'DB', 'DBNAME', 'DB_NAME', 'CATALOG', 'INDEX'];
const TYPE = ['CONNECTION', 'TYPE', 'DRIVER', 'DIALECT', 'CLIENT', 'ENGINE', 'PROVIDER'];

/** O primeiro `${prefix}${_}${sufixo}` que existe no .env (também sem o `_`, como `PGHOST`). */
function pick(env: Map<string, string>, prefix: string, suffixes: string[]): { name: string; value: string } | undefined {
  for (const s of suffixes) {
    for (const name of prefix ? [`${prefix}_${s}`, `${prefix}${s}`] : [s]) {
      const hit = [...env.keys()].find((k) => k.toUpperCase() === name.toUpperCase());
      if (hit !== undefined && env.get(hit) !== '') return { name: hit, value: env.get(hit)! };
    }
  }
  return undefined;
}

/** Monta o candidato de um grupo de variáveis a partir do prefixo comum, ou `undefined` se não parece uma conexão de banco. */
function fromGroup(env: Map<string, string>, prefix: string, host: { name: string; value: string }): Omit<EnvCandidate, 'id' | 'sources'> & { vars: string[] } | undefined {
  if (isPlaceholder(host.value)) return undefined;
  const port = pick(env, prefix, PORT);
  const user = pick(env, prefix, USER);
  const password = pick(env, prefix, PASSWORD);
  const name = pick(env, prefix, NAME);
  const type = pick(env, prefix, TYPE);
  const kind = kindOfPrefix(prefix) ?? kindOfValue(type?.value) ?? kindOfPort(port?.value);
  if (!kind || !(kind in DEFAULT_PORT)) return undefined;
  // sem sinal de que é um banco (só um HOST solto com porta estranha) não entra: `API_HOST` não é conexão
  if (!kindOfPrefix(prefix) && !kindOfValue(type?.value) && !(user || password || name)) return undefined;
  const vars = [host.name, port?.name, user?.name, password?.name, name?.name, type?.name].filter((v): v is string => !!v);
  const options: Record<string, string> = { host: host.value.trim() };
  if (port && /^\d+$/.test(port.value.trim())) options.port = port.value.trim();
  if (user && !isPlaceholder(user.value)) options.user = user.value.trim();
  if (name && !isPlaceholder(name.value) && (kind !== 'redis' || /^\d+$/.test(name.value.trim()))) options.database = name.value.trim();
  const secrets: Record<string, string> = {};
  if (kind === 'mongodb') {
    // o Mongo guarda uma string de conexão inteira: monta uma a partir das partes
    const auth = user && password ? `${encodeURIComponent(user.value)}:${encodeURIComponent(password.value)}@` : user ? `${encodeURIComponent(user.value)}@` : '';
    secrets.uri = `mongodb://${auth}${options.host}${options.port ? `:${options.port}` : ''}${options.database ? `/${encodeURIComponent(options.database)}` : ''}`;
    delete options.host;
    delete options.port;
    delete options.user;
    delete options.database;
  } else if (password && !isPlaceholder(password.value)) {
    secrets.password = password.value;
  }
  return { kind, options, secrets, vars };
}

const keyOf = (c: { kind: string; options: Record<string, string>; secrets: Record<string, string> }): string => {
  const o = c.options;
  const target = c.kind === 'mongodb' ? (c.secrets.uri ?? '').replace(/:[^@/]*@/, '@') : [o.host, o.port ?? DEFAULT_PORT[c.kind] ?? '', o.database ?? '', o.user ?? '', o.path ?? ''].join('|');
  return `${c.kind}|${target}`;
};

/** Candidatos de UM arquivo .env (`baseDir` resolve os caminhos relativos de `file:./dev.db`). */
export function discoverInEnv(env: Map<string, string>, file: string, baseDir = ''): EnvCandidate[] {
  const found = new Map<string, EnvCandidate>();
  const add = (kind: string, options: Record<string, string>, secrets: Record<string, string>, vars: string[], notes?: string[]) => {
    const c: EnvCandidate = { id: '', kind, options, secrets, sources: [{ file, vars }], ...(notes ? { notes } : {}) };
    const key = keyOf(c);
    const known = found.get(key);
    if (known) {
      known.sources[0]!.vars.push(...vars.filter((v) => !known.sources[0]!.vars.includes(v)));
      if (!known.secrets.password && secrets.password) known.secrets = { ...known.secrets, ...secrets };
      return;
    }
    c.id = createHash('sha1').update(key).digest('hex').slice(0, 12);
    found.set(key, c);
  };

  // 1) variáveis cujo valor é uma string de conexão (DATABASE_URL, MONGO_URI, REDIS_URL, ConnectionStrings__Default...)
  for (const [name, raw] of env) {
    const value = raw.trim();
    if (!value || value.includes('${')) continue;
    if (/^file:/i.test(value) && /DATABASE|DB|SQLITE/i.test(name)) {
      const rel = value.slice(5).replace(/^\/\//, '').split('?')[0]!;
      if (rel) add('sqlite', { path: /^([a-zA-Z]:[\\/]|\/)/.test(rel) || !baseDir ? rel : `${baseDir.replace(/[\\/]+$/, '')}/${rel.replace(/^\.\//, '')}` }, {}, [name]);
      continue;
    }
    const parsed = parseConnectionString(value);
    if (!parsed) continue;
    if (parsed.options.host !== undefined && isPlaceholder(parsed.options.host)) continue;
    if (parsed.kind === 'mongodb' && /^mongodb(\+srv)?:\/\/(<|\$|\{)/i.test(value)) continue;
    add(parsed.kind, parsed.options, parsed.secrets, [name]);
  }

  // 2) grupos de variáveis com um prefixo em comum: <prefixo>_HOST, _PORT, _USER, _PASSWORD, _NAME
  const hostRe = new RegExp(`^(.*?)_?(${HOST.join('|')})$`, 'i');
  const seenPrefixes = new Set<string>();
  for (const name of env.keys()) {
    const m = hostRe.exec(name);
    if (!m) continue;
    const prefix = m[1]!;
    if (seenPrefixes.has(prefix.toUpperCase())) continue;
    const host = pick(env, prefix, HOST);
    if (!host) continue;
    seenPrefixes.add(prefix.toUpperCase());
    const g = fromGroup(env, prefix, host);
    if (g) add(g.kind, g.options, g.secrets, g.vars);
  }

  // 3) o .env de um repositório com Docker: POSTGRES_USER / POSTGRES_PASSWORD / POSTGRES_DB sem servidor = o banco do contêiner, em localhost
  for (const prefix of ['POSTGRES', 'POSTGRESQL', 'MYSQL', 'MARIADB', 'MONGO', 'MONGODB', 'REDIS']) {
    if (seenPrefixes.has(prefix) || pick(env, prefix, HOST)) continue;
    // MYSQL_ROOT_PASSWORD (a imagem oficial) é a senha do usuário root, quando não há outro usuário
    const rootPassword = (prefix === 'MYSQL' || prefix === 'MARIADB') && !pick(env, prefix, USER) ? env.get(`${prefix}_ROOT_PASSWORD`) : undefined;
    const view = new Map(env);
    if (rootPassword) {
      view.set(`${prefix}_USER`, 'root');
      view.set(`${prefix}_PASSWORD`, rootPassword);
    }
    if (!pick(view, prefix, USER) && !pick(view, prefix, PASSWORD) && !pick(view, prefix, NAME)) continue; // só o prefixo solto não diz nada
    const g = fromGroup(view, prefix, { name: '', value: 'localhost' });
    if (!g) continue;
    const real = g.vars.filter((v) => env.has(v)); // as inventadas acima não existem no arquivo
    add(g.kind, g.options, g.secrets, rootPassword ? [...real, `${prefix}_ROOT_PASSWORD`] : real, [t('The file does not say the server: assumed localhost.')]);
  }
  return [...found.values()];
}

/** Junta os candidatos de vários arquivos: o mesmo destino vira um só, com as fontes somadas (e a senha de quem a tiver). */
export function mergeCandidates(lists: EnvCandidate[][]): EnvCandidate[] {
  const byId = new Map<string, EnvCandidate>();
  for (const list of lists) {
    for (const c of list) {
      const known = byId.get(c.id);
      if (!known) {
        byId.set(c.id, { ...c, sources: c.sources.map((s) => ({ ...s, vars: [...s.vars] })) });
        continue;
      }
      known.sources.push(...c.sources.map((s) => ({ ...s, vars: [...s.vars] })));
      if (!known.secrets.password && c.secrets.password) known.secrets = { ...known.secrets, password: c.secrets.password };
      if (known.notes && !c.notes) delete known.notes; // outro arquivo diz o servidor de verdade
    }
  }
  return [...byId.values()];
}
