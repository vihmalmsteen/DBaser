import { tokenOptionsFor } from './completion';
import { isReadOnlyStatement, statementWords } from './explain';
import { RESERVED, tokenize, type Token } from './sqlContext';
import { byName, docsFor } from './sqlReference';

// ---------------------------------------------------------------------------------------------------------------------
// "Este comando só lê?" — o que o servidor MCP pode executar sem pedir confirmação à pessoa. Checagens de TEXTO, conservadoras
// (na dúvida, não é leitura: a pessoa confirma). Nos bancos que têm modo só leitura de sessão (`READ_ONLY_SESSION`), o próprio
// banco ainda recusa a escrita que escapar daqui. Parte pura: sem `vscode`.
// ---------------------------------------------------------------------------------------------------------------------

/** Começos de comando que só mostram metadados ou o plano (sem ANALYZE, que executa de verdade). */
const METADATA = new Set(['SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN']);

/** Palavras que, em qualquer ponto, já bastam para não ser leitura, além das de `isReadOnlyStatement`. */
const NOT_READ = new Set([
  'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'DROP', 'CREATE', 'ALTER', 'TRUNCATE', 'GRANT', 'REVOKE', 'REPLACE', 'COPY', 'CALL', 'EXEC',
  'EXECUTE', 'INTO', 'LOCK', 'VACUUM', 'REINDEX', 'ATTACH', 'DETACH', 'ANALYZE', 'ANALYSE', 'OPTIMIZE', 'SET',
]);

/**
 * Funções que um SELECT pode chamar e que mudam algo ou saem do banco (sequência, configuração da sessão, outras sessões, arquivos do
 * servidor, rede, outro banco, custo). O modo só leitura do PostgreSQL barra algumas (nextval), não todas (pg_terminate_backend,
 * dblink): por isso pedem confirmação.
 */
const SIDE_EFFECTS = new Set([
  'NEXTVAL', 'SETVAL', 'SET_CONFIG', 'PG_TERMINATE_BACKEND', 'PG_CANCEL_BACKEND', 'PG_RELOAD_CONF', 'PG_ROTATE_LOGFILE',
  'PG_ADVISORY_LOCK', 'PG_ADVISORY_XACT_LOCK', 'PG_TRY_ADVISORY_LOCK', 'PG_ADVISORY_UNLOCK_ALL', 'PG_SWITCH_WAL', 'PG_CREATE_RESTORE_POINT',
  'PG_NOTIFY', 'PG_FILE_WRITE', 'PG_READ_FILE', 'PG_READ_BINARY_FILE', 'PG_LS_DIR', 'PG_STAT_FILE', 'PG_LS_LOGDIR', 'PG_LS_WALDIR',
  'PG_LS_TMPDIR', 'LO_IMPORT', 'LO_EXPORT', 'LO_UNLINK', 'LO_CREATE', 'LO_FROM_BYTEA', 'DBLINK', 'DBLINK_EXEC', 'DBLINK_CONNECT',
  'DBLINK_SEND_QUERY', 'GET_LOCK', 'RELEASE_LOCK', 'RELEASE_ALL_LOCKS', 'LOAD_FILE', 'SLEEP', 'PG_SLEEP', 'BENCHMARK', 'OPENROWSET',
  'OPENQUERY', 'OPENDATASOURCE', 'LOAD_EXTENSION', 'READFILE', 'WRITEFILE', 'FTS3_TOKENIZER', 'HTTP_REQUEST', 'AI_QUERY',
]);

/**
 * DuckDB (e a conexão de arquivos, que é um DuckDB): ele roda DENTRO do VS Code, com acesso ao disco e à rede da pessoa. Ler um
 * arquivo qualquer (`read_text('~/.ssh/id_rsa')`), uma URL ou outro banco não é ler a conexão: pede confirmação. As views da
 * conexão de arquivos continuam lendo seus arquivos normalmente (o agente consulta a view pelo nome).
 */
const DUCKDB_OUTSIDE = new Set([
  'READ_CSV', 'READ_CSV_AUTO', 'READ_PARQUET', 'PARQUET_SCAN', 'READ_JSON', 'READ_JSON_AUTO', 'READ_JSON_OBJECTS', 'READ_JSON_OBJECTS_AUTO',
  'READ_NDJSON', 'READ_NDJSON_AUTO', 'READ_NDJSON_OBJECTS', 'READ_TEXT', 'READ_BLOB', 'READ_XLSX', 'READ_AVRO', 'READ_ARROW',
  'SCAN_ARROW_IPC', 'GLOB', 'SNIFF_CSV', 'PARQUET_METADATA', 'PARQUET_SCHEMA', 'PARQUET_FILE_METADATA', 'PARQUET_KV_METADATA',
  'PARQUET_BLOOM_PROBE', 'QUERY', 'QUERY_TABLE', 'ICEBERG_SCAN', 'ICEBERG_METADATA', 'ICEBERG_SNAPSHOTS', 'DELTA_SCAN', 'SQLITE_SCAN',
  'SQLITE_ATTACH', 'POSTGRES_SCAN', 'POSTGRES_SCAN_PUSHDOWN', 'POSTGRES_QUERY', 'POSTGRES_EXECUTE', 'MYSQL_SCAN', 'MYSQL_QUERY',
  'MYSQL_EXECUTE', 'ST_READ', 'ST_READ_META', 'GETENV', 'DUCKDB_SECRETS', 'WHICH_SECRET', 'READ_DUCKDB', 'READ_SINGLE_CSV_FILE',
  'READ_SINGLE_JSON_FILE', 'READ_SINGLE_PARQUET_FILE', 'PARQUET_FULL_METADATA', 'PARQUET_PAGE_INDEX', 'JSON_EXECUTE_SERIALIZED_SQL',
]);
const DUCKDB_KINDS = new Set(['duckdb', 'files']);
/** Texto (ou nome entre aspas) com cara de caminho, URL ou arquivo. */
const PATH_LIKE = /:\/\/|[\\/]|^['"`$]*~|\.(csv|tsv|txt|parquet|json|jsonl|ndjson|xlsx|xls|arrow|ipc|avro|db|duckdb|sqlite|sqlite3)(\.(gz|zst))?['"`$]*$/i;

/**
 * SQL Server: um lote aceita vários comandos SEM separador (`SELECT 1 KILL 52`), e o splitter só separa por `;`/GO. Estas palavras
 * começam comandos T-SQL e não aparecem soltas dentro de um SELECT (como nome de coluna precisam de colchetes): achar uma = não é só
 * leitura. (FETCH, ELSE e END ficam de fora: aparecem em `OFFSET … FETCH` e `CASE … ELSE … END`.)
 */
const MSSQL_STATEMENTS = new Set([
  'KILL', 'SHUTDOWN', 'BACKUP', 'RESTORE', 'DBCC', 'DENY', 'DISABLE', 'ENABLE', 'RECONFIGURE', 'USE', 'BEGIN', 'COMMIT', 'ROLLBACK', 'SAVE',
  'CHECKPOINT', 'WAITFOR', 'RAISERROR', 'THROW', 'PRINT', 'DECLARE', 'OPEN', 'CLOSE', 'DEALLOCATE', 'SET', 'GOTO', 'RETURN', 'WHILE', 'BREAK',
  'CONTINUE', 'IF', 'RECEIVE', 'SEND', 'MOVE', 'GET', 'SETUSER', 'REVERT', 'BULK', 'READTEXT', 'WRITETEXT', 'UPDATETEXT',
]);

/** Onde a leitura do comando está: no lugar de uma tabela, no alvo de INSERT/UPDATE, na condição de um JOIN ou num valor. */
interface Clause {
  at: 'table' | 'target' | 'on' | 'value';
  /** Já houve um JOIN aqui: o próximo `USING (...)` é a condição dele, e não uma tabela (`DELETE ... USING 'x.csv'`). */
  joined: boolean;
  /** Dentro dos argumentos de uma função que não se conhece (uma macro do banco, uma extensão): ela pode abrir o arquivo. */
  unknown: boolean;
}
/** Depois destas vem uma tabela. */
const TABLE_NEXT = new Set(['FROM', 'JOIN', 'PIVOT', 'UNPIVOT', 'PIVOT_WIDER', 'PIVOT_LONGER', 'SUMMARIZE', 'DESCRIBE', 'SHOW', 'TABLE']);
/** Depois destas vêm valores. Só palavras reservadas do DuckDB: as outras podem ser o apelido de uma tabela (`FROM t set, 'x.csv'`). */
const VALUE_NEXT = new Set(['SELECT', 'WHERE', 'GROUP', 'ORDER', 'HAVING', 'QUALIFY', 'LIMIT', 'OFFSET', 'WINDOW', 'RETURNING']);
/** Palavras que vêm antes de um parêntese sem ser o nome de uma função (além das reservadas). */
const NOT_CALLS = new Set(['ANY', 'SOME', 'OVER', 'FILTER', 'ROLLUP', 'CUBE', 'SETS', 'GROUP', 'QUALIFY', 'EXCLUDE', 'RENAME', 'COLUMNS', 'ILIKE', 'MATERIALIZED', 'LATERAL', 'ROW', 'ARRAY']);
/** Funções do próprio DuckDB que lidam com textos e a referência do autocomplete não traz. */
const TEXT_FUNCTIONS = new Set([
  'TRY_STRPTIME', 'STR_SPLIT', 'STRING_SPLIT_REGEX', 'STR_SPLIT_REGEX', 'STRING_TO_ARRAY', 'REGEXP_EXTRACT_ALL', 'REGEXP_FULL_MATCH', 'REPLACE', 'PREFIX',
  'SUFFIX', 'GROUP_CONCAT', 'LISTAGG', 'LIST_HAS', 'ARRAY_CONTAINS', 'LIST_VALUE', 'LIST_FILTER', 'LIST_TRANSFORM', 'LIST_REDUCE', 'LIST_AGGREGATE',
  'LIST_POSITION', 'UCASE', 'LCASE', 'DATEPART', 'JSON_EXTRACT_STRING', 'JSON_VALUE', 'STRUCT_PACK', 'STRUCT_EXTRACT', 'LEVENSHTEIN', 'JACCARD',
  'JARO_WINKLER_SIMILARITY', 'STRIP_ACCENTS', 'SHA256', 'HASH', 'FIRST', 'LAST', 'MODE', 'MAP', 'DECODE', 'ENCODE', 'PARSE_FILENAME', 'PARSE_PATH',
  'PARSE_DIRPATH', 'URL_ENCODE', 'URL_DECODE',
]);
let duckdbFunctions: ReadonlyMap<string, unknown> | undefined;
const isKnownFunction = (name: string): boolean => TEXT_FUNCTIONS.has(name) || (duckdbFunctions ??= byName(docsFor('functions', 'duckdb'))).has(name);

/**
 * No DuckDB, `FROM 'x.csv'` / `FROM "x.parquet"` lê o arquivo direto ("replacement scan"). O mesmo texto como valor ou nome de coluna
 * (`"Ingresso/Produto"`, `'%m/%Y'`, `WHERE pasta = 'a/b'`) não abre nada: só conta o que está no lugar de uma tabela. Conservador: o que
 * não dá para situar conta como tabela.
 */
function readsPath(tokens: readonly Token[]): boolean {
  const start = (): Clause => ({ at: 'table', joined: false, unknown: false });
  let outer: Clause[] = [];
  let now = start();
  const word = (i: number) => (tokens[i]?.kind === 'word' ? tokens[i]!.value.toUpperCase() : '');
  for (const [i, tok] of tokens.entries()) {
    const next = tokens[i + 1]?.value;
    if (tok.kind === 'string' || tok.kind === 'quoted') {
      if (!PATH_LIKE.test(tok.kind === 'string' ? tok.text : tok.value)) continue;
      // `'x.csv'.funcao()` é o mesmo que `funcao('x.csv')`
      if (now.at === 'table' || now.at === 'target' || (tok.kind === 'string' && (now.unknown || next === '.'))) return true;
    } else if (tok.kind === 'word') {
      const w = word(i);
      if (TABLE_NEXT.has(w) || (w === 'DESC' && tokens[i - 1]?.value === '(')) {
        // `a IS [NOT] DISTINCT FROM b` compara valores
        if (w === 'FROM' && word(i - 1) === 'DISTINCT' && (word(i - 2) === 'IS' || (word(i - 2) === 'NOT' && word(i - 3) === 'IS'))) continue;
        now.at = 'table';
        now.joined ||= w === 'JOIN';
      } else if (w === 'INTO' || w === 'UPDATE') now.at = 'target';
      else if (w === 'USING') {
        now.at = now.joined && next === '(' ? 'on' : 'table';
        now.joined = false;
      } else if (tokens[i - 1]?.value === '.' && tokens[i - 1]!.kind === 'symbol') continue; // `esquema.where` é um nome
      else if (VALUE_NEXT.has(w)) now.at = 'value';
      else if (w === 'ON' && now.at !== 'value') now.at = 'on';
      else if (w === 'SET' && now.at === 'target') now.at = 'value';
      else if (w === 'VALUES' && next === '(' && (now.at === 'target' || i === 0 || tokens[i - 1]!.value === '(')) now.at = 'value';
    } else if (tok.value === '(') {
      const before = tokens[i - 1];
      const name = before?.kind === 'quoted' ? before.value.toUpperCase() : word(i - 1);
      const call = name !== '' && (before!.kind === 'quoted' || (!RESERVED.has(name) && !NOT_CALLS.has(name)));
      outer.push(now);
      now = { at: now.at === 'table' ? 'table' : 'value', joined: false, unknown: now.unknown || (call && !isKnownFunction(name)) };
    } else if (tok.value === ')') now = outer.pop() ?? start();
    else if (tok.value === ',' && now.at === 'on') now.at = 'table'; // `FROM a JOIN b ON a.x = b.x, 'y.csv'`
    else if (tok.value === ';') {
      outer = [];
      now = start();
    }
  }
  return false;
}

/** Um comando do DuckDB que sai do banco: lê arquivos do disco ou da rede, outro banco, ou segredos. */
export function readsOutside(statement: string): boolean {
  const tokens = tokenize(statement, tokenOptionsFor('duckdb')).filter((t) => t.kind !== 'comment');
  if (tokens.some((t, i) => (t.kind === 'word' || t.kind === 'quoted') && tokens[i + 1]?.value === '(' && DUCKDB_OUTSIDE.has(t.value.toUpperCase()))) return true;
  return readsPath(tokens);
}

/** Um comando SQL (já separado) só lê? Para os bancos SQL; `kind` decide como o texto é lido (colchetes, barra invertida). */
export function sqlOnlyReads(kind: string, statement: string): boolean {
  const options = tokenOptionsFor(kind);
  const tokens = tokenize(statement, options).filter((t) => t.kind !== 'comment');
  const words = statementWords(tokens);
  if (words.length === 0) return false;
  if (kind === 'mssql' && words.some((w) => MSSQL_STATEMENTS.has(w))) return false;
  const duck = DUCKDB_KINDS.has(kind);
  // chamadas de função, com o nome solto ou entre aspas (`"set_config"(…)` também chama a função)
  for (const [i, tok] of tokens.entries()) {
    if ((tok.kind !== 'word' && tok.kind !== 'quoted') || tokens[i + 1]?.value !== '(') continue;
    const name = tok.value.toUpperCase();
    if (SIDE_EFFECTS.has(name) || (duck && DUCKDB_OUTSIDE.has(name))) return false;
  }
  if (duck && readsPath(tokens)) return false;
  if (isReadOnlyStatement(statement, options)) return true;
  return METADATA.has(words[0]!) && !words.some((w) => NOT_READ.has(w));
}

/**
 * Depois destes comandos (em ordem), a sessão fica com uma transação aberta? `open` = como estava antes. Pela leitura do texto: abre
 * com BEGIN [TRAN] / START TRANSACTION / SET autocommit = 0 / SET IMPLICIT_TRANSACTIONS ON; fecha com COMMIT / ROLLBACK (sem TO) / END /
 * ABORT / SET autocommit = 1. Serve para o servidor MCP: com uma transação aberta pelo agente, o modo só leitura de sessão não vale
 * para ela, então tudo passa a pedir confirmação até ela terminar. Na dúvida, conta como aberta.
 */
export function transactionOpenAfter(kind: string, statements: string[], open: boolean): boolean {
  const options = tokenOptionsFor(kind);
  for (const statement of statements) {
    const tokens = tokenize(statement, options).filter((t) => t.kind !== 'comment');
    const w = tokens.filter((t) => t.kind === 'word').map((t) => t.value.toUpperCase());
    const text = tokens.map((t) => t.value.toUpperCase()).join(' ');
    if (kind === 'mssql') {
      // T-SQL: um lote junta vários comandos sem separador (`BEGIN TRAN … COMMIT`): percorre as palavras em ordem
      open = mssqlTransactionAfter(w, open);
      if (/\bIMPLICIT_TRANSACTIONS ON\b/.test(text)) open = true;
      continue;
    }
    if (w[0] === 'BEGIN' || (w[0] === 'START' && w[1] === 'TRANSACTION')) open = true;
    else if (w[0] === 'COMMIT' || w[0] === 'END' || w[0] === 'ABORT') open = false;
    else if (w[0] === 'ROLLBACK' && !w.includes('TO')) open = false;
    else if (w[0] === 'SET' && /\bAUTOCOMMIT\s*(=|TO)\s*(0|OFF|FALSE)\b/.test(text)) open = true;
    else if (w[0] === 'SET' && /\bAUTOCOMMIT\s*(=|TO)\s*(1|ON|TRUE)\b/.test(text)) open = false;
  }
  return open;
}

const TSQL_TRAN = new Set(['TRAN', 'TRANSACTION', 'WORK']);
/** Palavras que começam outro comando T-SQL (o que vem depois de `ROLLBACK [TRAN]` sem nome de ponto de salvamento). */
const TSQL_STARTS = new Set([...MSSQL_STATEMENTS, 'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'WITH', 'EXEC', 'EXECUTE', 'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'GRANT', 'REVOKE']);

function mssqlTransactionAfter(words: string[], open: boolean): boolean {
  for (const [i, w] of words.entries()) {
    if (w === 'BEGIN' && ['TRAN', 'TRANSACTION', 'DISTRIBUTED'].includes(words[i + 1] ?? '')) open = true; // `BEGIN … END` sem TRAN é só um bloco
    else if (w === 'COMMIT') open = false;
    else if (w === 'ROLLBACK') {
      // `ROLLBACK TRAN ponto` volta a um ponto de salvamento e a transação continua aberta
      let j = i + 1;
      if (TSQL_TRAN.has(words[j] ?? '')) j++;
      if (words[j] === undefined || TSQL_STARTS.has(words[j]!)) open = false;
    }
  }
  return open;
}

/** `isReadOnly` de uma fábrica SQL. */
export const sqlReadOnly = (kind: string) => (statement: string) => sqlOnlyReads(kind, statement);

/** Modo só leitura de sessão de cada banco que o tem (ver `DriverFactory.readOnlySession`). */
export const READ_ONLY_SESSION = {
  postgres: { on: 'SET default_transaction_read_only = on', off: 'SET default_transaction_read_only = off' },
  mysql: { on: 'SET SESSION TRANSACTION READ ONLY', off: 'SET SESSION TRANSACTION READ WRITE' },
  sqlite: { on: 'PRAGMA query_only = ON', off: 'PRAGMA query_only = OFF' },
} as const;

/** Comandos do Redis que só leem dados (os que bloqueiam a conexão, como XREAD/BLPOP, ficam de fora). */
const REDIS_READS = new Set([
  'GET', 'MGET', 'STRLEN', 'GETRANGE', 'SUBSTR', 'EXISTS', 'TYPE', 'TTL', 'PTTL', 'EXPIRETIME', 'PEXPIRETIME', 'KEYS', 'SCAN', 'RANDOMKEY',
  'DBSIZE', 'LCS', 'HGET', 'HMGET', 'HGETALL', 'HKEYS', 'HVALS', 'HLEN', 'HEXISTS', 'HSCAN', 'HSTRLEN', 'HRANDFIELD', 'LRANGE', 'LLEN',
  'LINDEX', 'LPOS', 'SMEMBERS', 'SISMEMBER', 'SMISMEMBER', 'SCARD', 'SSCAN', 'SRANDMEMBER', 'SINTER', 'SUNION', 'SDIFF', 'SINTERCARD',
  'ZRANGE', 'ZRANGEBYSCORE', 'ZREVRANGE', 'ZREVRANGEBYSCORE', 'ZRANGEBYLEX', 'ZREVRANGEBYLEX', 'ZCARD', 'ZSCORE', 'ZMSCORE', 'ZRANK',
  'ZREVRANK', 'ZCOUNT', 'ZLEXCOUNT', 'ZSCAN', 'ZRANDMEMBER', 'ZINTER', 'ZUNION', 'ZDIFF', 'ZINTERCARD', 'XRANGE', 'XREVRANGE', 'XLEN',
  'BITCOUNT', 'GETBIT', 'BITPOS', 'BITFIELD_RO', 'GEOPOS', 'GEODIST', 'GEOHASH', 'GEOSEARCH', 'GEORADIUS_RO', 'GEORADIUSBYMEMBER_RO',
  'SORT_RO', 'PING', 'ECHO', 'TIME', 'INFO', 'JSON.GET', 'JSON.MGET', 'JSON.TYPE', 'JSON.OBJKEYS', 'JSON.OBJLEN', 'JSON.ARRLEN',
  'JSON.STRLEN', 'JSON.RESP',
]);

/** Comandos-contêiner do Redis: só leem com estes subcomandos. */
const REDIS_READ_SUBCOMMANDS: Record<string, Set<string>> = {
  OBJECT: new Set(['ENCODING', 'FREQ', 'IDLETIME', 'REFCOUNT']),
  MEMORY: new Set(['USAGE', 'STATS', 'DOCTOR']),
  XINFO: new Set(['STREAM', 'GROUPS', 'CONSUMERS']),
};

/** Um comando do Redis (uma linha, já dividida em argumentos) só lê? */
export function redisOnlyReads(args: string[]): boolean {
  const name = args[0]?.toUpperCase();
  if (!name) return false;
  if (REDIS_READS.has(name)) return true;
  const sub = args[1]?.toUpperCase();
  return !!sub && REDIS_READ_SUBCOMMANDS[name]?.has(sub) === true;
}
