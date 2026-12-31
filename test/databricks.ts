// Driver Databricks contra um SDK de mentira. NÃO substitui um teste num workspace real (o protocolo e a autenticação
// não são exercitados aqui): verifica a lógica do driver — tipos, truncamento, cancelamento, árvore, erros.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fieldApplies } from '../src/core/fields';
import { databricksFactory, DatabricksDriver, normalizeHost, type DatabricksDeps, type DatabricksSdk, type SdkColumn, type SdkOperation } from '../src/drivers/databricks';

// TTypeId do Thrift
const T = { BOOLEAN: 0, TINYINT: 1, INT: 3, BIGINT: 4, DOUBLE: 6, STRING: 7, TIMESTAMP: 8, DECIMAL: 15, DATE: 17 };

interface Col {
  name: string;
  type?: number;
  precision?: number;
  scale?: number;
}
interface Statement {
  match: RegExp;
  columns?: Col[];
  rows?: Array<Record<string, unknown>>;
  error?: Error;
  /** Quanto tempo o servidor "demora" (a espera é interrompida por cancel()). */
  delayMs?: number;
}

class FakeWorkspace {
  statements: Statement[] = [];
  sql: string[] = [];
  connectOptions?: Record<string, unknown>;
  sessionOptions?: Record<string, unknown>;
  authError?: Error;
  connectDelayMs = 0;
  /** Quanto o SDK demora para ACEITAR o comando (retentativas de rede, warehouse iniciando). */
  submitDelayMs = 0;
  opened = 0;
  closedOps = 0;
  cancelledOps = 0;
  clientClosed = 0;

  sdk: DatabricksSdk = {
    DBSQLClient: class {
      constructor() {}
      on() {}
      async connect(options: Record<string, unknown>) {
        ws.connectOptions = options;
        if (ws.connectDelayMs) await new Promise((r) => setTimeout(r, ws.connectDelayMs));
      }
      async openSession(options?: Record<string, unknown>) {
        if (ws.authError) throw ws.authError;
        ws.sessionOptions = options;
        return {
          executeStatement: async (sql: string) => {
            if (ws.submitDelayMs) await new Promise((r) => setTimeout(r, ws.submitDelayMs));
            return ws.operation(sql);
          },
          close: async () => undefined,
        };
      }
      async close() {
        ws.clientClosed++;
      }
    } as unknown as DatabricksSdk['DBSQLClient'],
  };

  private operation(sql: string): SdkOperation {
    this.sql.push(sql);
    this.opened++;
    const st = this.statements.find((s) => s.match.test(sql));
    let canceled = false;
    let wake: (() => void) | undefined;
    let offset = 0;
    const rows = st?.rows ?? [];
    return {
      getSchema: async () => {
        if (st?.delayMs) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, st.delayMs);
            wake = () => {
              clearTimeout(t);
              resolve();
            };
          });
          if (canceled) throw new Error('Operation was canceled by user.');
        }
        if (!st) throw new Error(`[PARSE_SYNTAX_ERROR] sem resposta preparada para: ${sql}`);
        if (st.error) throw st.error;
        return { columns: (st.columns ?? []).map((c) => column(c)) };
      },
      fetchChunk: async (o) => {
        const chunk = rows.slice(offset, offset + (o?.maxRows ?? 100_000));
        offset += chunk.length;
        return chunk;
      },
      hasMoreRows: async () => offset < rows.length,
      cancel: async () => {
        canceled = true;
        ws.cancelledOps++;
        wake?.();
      },
      close: async () => {
        ws.closedOps++;
      },
    };
  }
}

function column(c: Col): SdkColumn {
  return {
    columnName: c.name,
    typeDesc: {
      types: [
        {
          primitiveEntry: {
            type: c.type ?? T.STRING,
            typeQualifiers: c.precision === undefined ? undefined : { qualifiers: { precision: { i32Value: c.precision }, scale: { i32Value: c.scale ?? 0 } } },
          },
        },
      ],
    },
  };
}

let ws: FakeWorkspace;

const dnsOk = async () => ({});
let deps: Partial<DatabricksDeps> = {};

async function connected(options: Record<string, string> = {}, setup?: (w: FakeWorkspace) => void) {
  ws = new FakeWorkspace();
  setup?.(ws);
  deps = { loadSdk: () => ws.sdk, resolveHost: dnsOk };
  const driver = new DatabricksDriver(
    { id: 'x', name: 'dbx', kind: 'databricks', options: { host: 'adb-1.1.azuredatabricks.net', httpPath: '/sql/1.0/warehouses/abc', ...options } },
    { token: 'dapi-secreto' },
    deps,
  );
  await driver.connect();
  return driver;
}

describe('Databricks: conexão', () => {
  it('passa host/caminho/token ao SDK, com precisão numérica exata, e abre a sessão no catálogo/schema padrão', async () => {
    const d = await connected({ host: 'https://adb-1.1.azuredatabricks.net/?o=123', httpPath: 'sql/1.0/warehouses/abc', catalog: 'main', schema: 'vendas' });
    assert.deepEqual(ws.connectOptions, {
      host: 'adb-1.1.azuredatabricks.net',
      path: '/sql/1.0/warehouses/abc',
      token: 'dapi-secreto',
      userAgentEntry: 'DBaser',
      preserveBigNumericPrecision: true,
    });
    assert.deepEqual(ws.sessionOptions, { initialCatalog: 'main', initialSchema: 'vendas' });
    assert.equal(d.isAlive(), true);
    await d.disconnect();
    assert.equal(d.isAlive(), false);
    assert.equal(ws.clientClosed, 1);
  });
  it('normalizeHost', () => {
    assert.equal(normalizeHost('adb-1.azuredatabricks.net'), 'adb-1.azuredatabricks.net');
    assert.equal(normalizeHost(' adb-1.azuredatabricks.net/sql '), 'adb-1.azuredatabricks.net');
    assert.equal(normalizeHost('https://dbc-x.cloud.databricks.com/'), 'dbc-x.cloud.databricks.com');
  });
  it('faltando dados ou token inválido: erro claro e o cliente é fechado', async () => {
    const mk = (options: Record<string, string>, secrets: Record<string, string>) =>
      new DatabricksDriver({ id: 'x', name: 'x', kind: 'databricks', options }, secrets, { loadSdk: () => ws.sdk, resolveHost: dnsOk });
    ws = new FakeWorkspace();
    await assert.rejects(mk({ host: 'h' }, { token: 't' }).connect(), /HTTP path/);
    await assert.rejects(mk({ host: 'h', httpPath: '/p' }, {}).connect(), /token/);
    ws.authError = new Error('Invalid access token');
    await assert.rejects(mk({ host: 'h', httpPath: '/p' }, { token: 'ruim' }).connect(), /Invalid access token/);
    assert.equal(ws.clientClosed, 1);
  });
});

describe('Databricks: falhas de conexão (rápidas e explicadas)', () => {
  const driverWith = (extra: Partial<DatabricksDeps>) => {
    ws = new FakeWorkspace();
    return new DatabricksDriver(
      { id: 'x', name: 'x', kind: 'databricks', options: { host: 'https://adb-1.1.azuredatabricks.net/', httpPath: '/sql/1.0/warehouses/abc' } },
      { token: 't' },
      { loadSdk: () => ws.sdk, resolveHost: dnsOk, ...extra },
    );
  };

  it('host que não existe falha na hora, antes de criar o cliente do SDK', async () => {
    const d = driverWith({ resolveHost: async () => { throw new Error('ENOTFOUND'); } });
    await assert.rejects(d.connect(), /Could not find the server "adb-1\.1\.azuredatabricks\.net"/);
    assert.equal(ws.connectOptions, undefined, 'o SDK nem deveria ter sido acionado');
  });

  it('atrás de proxy a checagem de DNS é pulada (o proxy é quem resolve)', async () => {
    const before = process.env.HTTPS_PROXY;
    process.env.HTTPS_PROXY = 'http://proxy.local:3128';
    try {
      let asked = false;
      const d = driverWith({ resolveHost: async () => { asked = true; throw new Error('sem DNS direto'); } });
      await d.connect();
      assert.equal(asked, false);
      assert.equal(d.isAlive(), true);
    } finally {
      if (before === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = before;
    }
  });

  it('sem resposta dentro do limite: erro explicando o que conferir, e o cliente é fechado', async () => {
    const d = driverWith({ connectTimeoutMs: 100 });
    ws.connectDelayMs = 2000;
    const t0 = Date.now();
    await assert.rejects(d.connect(), /No response from Databricks within 100 ms.*warehouse/s);
    assert.ok(Date.now() - t0 < 1500, 'não deveria esperar o SDK');
    assert.equal(ws.clientClosed, 1);
    assert.equal(d.isAlive(), false);
  });
});

describe('Databricks: OAuth', () => {
  const mk = (options: Record<string, string>, secrets: Record<string, string>, extra: Partial<DatabricksDeps> = {}) =>
    new DatabricksDriver(
      { id: 'x', name: 'x', kind: 'databricks', options: { host: 'adb-1.1.azuredatabricks.net', httpPath: '/sql/1.0/warehouses/abc', ...options } },
      secrets,
      { loadSdk: () => ws.sdk, resolveHost: dnsOk, ...extra },
    );

  it('padrão e conexões antigas (sem authType): token pessoal, sem nada de OAuth', async () => {
    ws = new FakeWorkspace();
    await mk({}, { token: 'dapi-1' }).connect();
    assert.equal(ws.connectOptions?.token, 'dapi-1');
    assert.equal('authType' in (ws.connectOptions ?? {}), false);
    await mk({ authType: 'token' }, { token: 'dapi-2' }).connect();
    assert.equal(ws.connectOptions?.token, 'dapi-2');
  });

  it('login pelo navegador (U2M): authType databricks-oauth, sem token e sem client secret', async () => {
    ws = new FakeWorkspace();
    const d = mk({ authType: 'oauth-u2m' }, {});
    await d.connect();
    assert.deepEqual(ws.connectOptions, { host: 'adb-1.1.azuredatabricks.net', path: '/sql/1.0/warehouses/abc', authType: 'databricks-oauth', userAgentEntry: 'DBaser', preserveBigNumericPrecision: true });
    assert.equal(d.isAlive(), true);
  });

  it('OAuth de máquina (M2M): client ID e secret vão ao SDK; faltando um deles, erro claro antes de chamar o SDK', async () => {
    ws = new FakeWorkspace();
    await mk({ authType: 'oauth-m2m', oauthClientId: 'cid' }, { oauthClientSecret: 'csecret' }).connect();
    assert.deepEqual(ws.connectOptions, {
      host: 'adb-1.1.azuredatabricks.net',
      path: '/sql/1.0/warehouses/abc',
      authType: 'databricks-oauth',
      oauthClientId: 'cid',
      oauthClientSecret: 'csecret',
      userAgentEntry: 'DBaser',
      preserveBigNumericPrecision: true,
    });
    ws = new FakeWorkspace();
    await assert.rejects(mk({ authType: 'oauth-m2m' }, { oauthClientSecret: 's' }).connect(), /client ID and client secret/);
    await assert.rejects(mk({ authType: 'oauth-m2m', oauthClientId: 'c' }, {}).connect(), /client ID and client secret/);
    assert.equal(ws.connectOptions, undefined, 'o SDK nem deveria ter sido acionado');
  });

  it('o login interativo espera 5× mais e a mensagem de tempo esgotado fala do navegador', async () => {
    ws = new FakeWorkspace();
    ws.connectDelayMs = 300;
    // com limite de 50 ms um PAT já teria estourado; no U2M o limite vira 250 ms, e o SDK (300 ms) ainda estoura
    const t0 = Date.now();
    await assert.rejects(mk({ authType: 'oauth-u2m' }, {}, { connectTimeoutMs: 50 }).connect(), /browser sign-in was not completed/);
    assert.ok(Date.now() - t0 >= 200, 'deveria esperar bem mais que o limite do PAT');
    ws = new FakeWorkspace();
    ws.connectDelayMs = 150;
    await mk({ authType: 'oauth-u2m' }, {}, { connectTimeoutMs: 50 }).connect(); // 150 ms < 250 ms: conclui
    ws = new FakeWorkspace();
    ws.connectDelayMs = 150;
    await assert.rejects(mk({ authType: 'token' }, { token: 't' }, { connectTimeoutMs: 50 }).connect(), /No response from Databricks within 50 ms/);
  });

  it('o assistente só pergunta o que vale para o modo escolhido', () => {
    const ask = (options: Record<string, string>) => databricksFactory.fields.filter((f) => fieldApplies(f, options)).map((f) => f.key);
    assert.deepEqual(ask({ authType: 'token' }), ['host', 'httpPath', 'authType', 'token', 'catalog', 'schema']);
    assert.deepEqual(ask({ authType: 'oauth-u2m' }), ['host', 'httpPath', 'authType', 'catalog', 'schema']);
    assert.deepEqual(ask({ authType: 'oauth-m2m' }), ['host', 'httpPath', 'authType', 'oauthClientId', 'oauthClientSecret', 'catalog', 'schema']);
    assert.ok(databricksFactory.fields.find((f) => f.key === 'oauthClientSecret')!.secret);
  });
});

describe('Databricks: execute', () => {
  it('tipos e valores: bigint e decimal exatos, timestamp em UTC, date, boolean, NULL', async () => {
    const d = await connected({}, (w) =>
      w.statements.push({
        match: /FROM vendas/i,
        columns: [{ name: 'id', type: T.BIGINT }, { name: 'preco', type: T.DECIMAL, precision: 10, scale: 2 }, { name: 'nome', type: T.STRING }, { name: 'criado', type: T.TIMESTAMP }, { name: 'dia', type: T.DATE }, { name: 'ok', type: T.BOOLEAN }, { name: 'n', type: T.INT }],
        rows: [{ id: 9007199254740993n, preco: '12.50', nome: 'Ana', criado: new Date('2024-02-29T12:00:00.123Z'), dia: new Date('2024-02-29T00:00:00Z'), ok: true, n: 3 }, { id: 2n, preco: null, nome: null, criado: null, dia: null, ok: false, n: null }],
      }),
    );
    const r = await d.execute('SELECT * FROM vendas');
    assert.deepEqual(r.columns.map((c) => c.type), ['bigint', 'decimal(10,2)', 'string', 'timestamp', 'date', 'boolean', 'int']);
    assert.deepEqual(r.rows[0], ['9007199254740993', '12.50', 'Ana', '2024-02-29 12:00:00.123', '2024-02-29', true, 3]); // além de 2^53: texto
    assert.deepEqual(r.rows[1], [2, null, null, null, null, false, null]);
    assert.deepEqual([r.rowCount, r.truncated], [2, false]);
    JSON.stringify(r);
  });

  it('lê em lotes até o limite, cancela o resto no servidor e marca truncado', async () => {
    const d = await connected({}, (w) => w.statements.push({ match: /big/, columns: [{ name: 'i', type: T.INT }], rows: Array.from({ length: 25_000 }, (_, i) => ({ i })) }));
    const r = await d.execute('SELECT * FROM big', { maxRows: 100 });
    assert.deepEqual([r.rowCount, r.truncated], [100, true]);
    assert.equal(ws.cancelledOps, 1, 'deveria mandar cancelar o resto');
    assert.equal(ws.closedOps, 1);
  });

  it('limite exato não é truncado e não cancela nada', async () => {
    const d = await connected({}, (w) => w.statements.push({ match: /exact/, columns: [{ name: 'i', type: T.INT }], rows: Array.from({ length: 100 }, (_, i) => ({ i })) }));
    const r = await d.execute('SELECT * FROM exact', { maxRows: 100 });
    assert.deepEqual([r.rowCount, r.truncated], [100, false]);
    assert.equal(ws.cancelledOps, 0);
  });

  it('comando sem result set devolve mensagem', async () => {
    const d = await connected({}, (w) => w.statements.push({ match: /CREATE/, columns: [] }));
    const r = await d.execute('CREATE TABLE t(x INT)');
    assert.deepEqual([r.columns.length, r.message], [0, 'Command executed.']);
  });

  it('avisa que colunas de mesmo nome se fundem (limitação do SDK)', async () => {
    const d = await connected({}, (w) => w.statements.push({ match: /JOIN/, columns: [{ name: 'id', type: T.INT }, { name: 'id', type: T.INT }, { name: 'x' }], rows: [{ id: 1, x: 'a' }] }));
    const r = await d.execute('SELECT a.id, b.id, x FROM a JOIN b');
    assert.match(r.message ?? '', /merges columns with the same name \(id\)/);
  });

  it('erros do servidor chegam com a mensagem original', async () => {
    const d = await connected({}, (w) => w.statements.push({ match: /.*/, error: new Error('[TABLE_OR_VIEW_NOT_FOUND] The table or view `x` cannot be found.') }));
    await assert.rejects(d.execute('SELECT * FROM x'), /TABLE_OR_VIEW_NOT_FOUND/);
    assert.equal(d.isAlive(), true, 'erro de SQL não derruba a conexão');
  });

  it('erro de SQL com o rastro Java do servidor (cita SparkSession, Session...) não derruba a conexão; a mensagem vem limpa', async () => {
    // o StatusError do SDK não é um Error: um objeto com a mensagem do servidor (exceção Java + rastro)
    const statusError = {
      name: 'Status Error',
      code: -1,
      sqlState: '42P01',
      message: [
        'org.apache.hive.service.cli.HiveSQLException: Error running query: [TABLE_OR_VIEW_NOT_FOUND] The table or view `x` cannot be found. SQLSTATE: 42P01; line 1 pos 14',
        '\tat org.apache.spark.sql.hive.thriftserver.HiveThriftServerErrors$.runningQueryError(HiveThriftServerErrors.scala:49)',
        '\tat org.apache.spark.sql.SparkSession.withActive(SparkSession.scala:1180)',
        '\tat org.apache.spark.sql.hive.thriftserver.SparkExecuteStatementOperation.$anonfun$execute$1(SparkExecuteStatementOperation.scala:640)',
      ].join('\n'),
    };
    const d = await connected({}, (w) => w.statements.push({ match: /.*/, error: statusError as unknown as Error }));
    await assert.rejects(d.execute('SELECT * FROM x'), (e: Error) => {
      assert.equal(e.message, '[TABLE_OR_VIEW_NOT_FOUND] The table or view `x` cannot be found. SQLSTATE: 42P01; line 1 pos 14');
      return true;
    });
    assert.equal(d.isAlive(), true, 'erro de SQL não derruba a conexão');
    // OperationStateError (um Error) com "session" no meio do texto também não
    const d2 = await connected({}, (w) => w.statements.push({ match: /.*/, error: new Error('[CONFIG_NOT_AVAILABLE] Configuration x is not available for this session; the token expired check is skipped. SQLSTATE: 42K0I') }));
    await assert.rejects(d2.execute('SET x = 1'), /CONFIG_NOT_AVAILABLE/);
    assert.equal(d2.isAlive(), true);
  });

  it('rede caída (código no erro ou na causa), token recusado (HTTP 401/403) e sessão expirada no servidor derrubam a conexão', async () => {
    const net = Object.assign(new Error('request to https://x failed'), { code: 'ECONNRESET' });
    const nested = Object.assign(new Error('fetch failed'), { cause: Object.assign(new Error('connect'), { code: 'ETIMEDOUT' }) });
    const http = Object.assign(new Error('Received a response with a bad HTTP status code: 401'), { statusCode: 401 });
    const expired = new Error('[INVALID_HANDLE.SESSION_NOT_FOUND] The handle 01ef-abc is invalid. Session not found. SQLSTATE: HY000');
    for (const error of [net, nested, http, expired]) {
      const d = await connected({}, (w) => w.statements.push({ match: /.*/, error }));
      await assert.rejects(d.execute('SELECT 1'));
      assert.equal(d.isAlive(), false, error.message);
    }
  });

  it('erro de sessão marca a conexão como caída (o gerenciador reconecta)', async () => {
    const d = await connected({}, (w) => w.statements.push({ match: /.*/, error: new Error('Invalid SessionHandle: SessionHandle [abc]') }));
    await assert.rejects(d.execute('SELECT 1'), /SessionHandle/);
    assert.equal(d.isAlive(), false);
  });

  it('cancelar interrompe a espera (warehouse iniciando / consulta longa) e a conexão segue utilizável', async () => {
    const d = await connected({}, (w) => w.statements.push({ match: /lenta/, columns: [{ name: 'x' }], delayMs: 10_000 }, { match: /SELECT 1/, columns: [{ name: 'n', type: T.INT }], rows: [{ n: 1 }] }));
    const run = d.execute('SELECT * FROM lenta');
    const t0 = Date.now();
    setTimeout(() => void d.cancel?.(), 50);
    await assert.rejects(run, /Query canceled\./);
    assert.ok(Date.now() - t0 < 2000, 'cancelamento demorou');
    assert.equal(d.isAlive(), true);
    assert.deepEqual((await d.execute('SELECT 1')).rows, [[1]]);
    await d.cancel?.(); // sem nada rodando: não faz nada
  });
});

describe('Databricks: cancelar durante o envio do comando', () => {
  it('libera na hora, mesmo com o SDK ainda em retentativas, e desfaz a operação quando ela aparecer', async () => {
    const d = await connected({}, (w) => w.statements.push({ match: /SELECT/, columns: [{ name: 'n', type: T.INT }], rows: [{ n: 1 }] }));
    ws.submitDelayMs = 400; // o SDK ainda não devolveu a operação
    const run = d.execute('SELECT 1');
    const t0 = Date.now();
    setTimeout(() => void d.cancel?.(), 50);
    await assert.rejects(run, /Query canceled\./);
    assert.ok(Date.now() - t0 < 300, `esperou o SDK (${Date.now() - t0} ms)`);
    await new Promise((r) => setTimeout(r, 700)); // o SDK acaba aceitando o comando em segundo plano…
    assert.equal(ws.cancelledOps, 1, '…e ele deve ser cancelado');
    assert.equal(ws.closedOps, 1);
    ws.submitDelayMs = 0;
    assert.deepEqual((await d.execute('SELECT 1')).rows, [[1]]); // e a conexão segue utilizável
  });
});

describe('Databricks: árvore', () => {
  const rows = (columns: string[], data: unknown[][]) => ({ columns: columns.map((name) => ({ name })), rows: data.map((r) => Object.fromEntries(r.map((v, i) => [columns[i]!, v]))) });

  it('catálogos → schemas → tabelas → colunas (Unity Catalog), escondendo o que é interno', async () => {
    const d = await connected({}, (w) =>
      w.statements.push(
        { match: /^SHOW CATALOGS$/, ...rows(['catalog'], [['main'], ['hive_metastore'], ['__databricks_internal']]) },
        { match: /^SHOW SCHEMAS IN `main`$/, ...rows(['databaseName'], [['vendas'], ['information_schema'], ['default']]) },
        { match: /information_schema\.tables/, ...rows(['table_name', 'table_type'], [['ext', 'EXTERNAL'], ['pedidos', 'MANAGED'], ['v_pedidos', 'VIEW']]) },
        { match: /information_schema\.columns/, ...rows(['column_name', 'full_data_type', 'is_nullable'], [['id', 'bigint', 'NO'], ['total', 'decimal(10,2)', 'YES']]) },
      ),
    );
    const cats = await d.children();
    assert.deepEqual(cats.map((c) => [c.label, c.ref.kind]), [['hive_metastore', 'database'], ['main', 'database']]);
    const schemas = await d.children(cats[1]!.ref);
    assert.deepEqual(schemas.map((s) => s.label), ['default', 'vendas']);
    const tables = await d.children(schemas[1]!.ref);
    assert.deepEqual(tables.map((t) => [t.label, t.ref.kind, t.description]), [['ext', 'table', 'external'], ['pedidos', 'table', undefined], ['v_pedidos', 'view', 'view']]);
    const cols = await d.children(tables[1]!.ref);
    assert.deepEqual(cols.map((c) => [c.label, c.description]), [['id', 'bigint · NOT NULL'], ['total', 'decimal(10,2)']]);
    assert.ok(ws.sql.some((s) => s.includes("table_schema = 'vendas'") && s.includes('`main`.information_schema.tables')));
  });

  it('árvore em detalhe (browse): o catálogo system e o information_schema de cada catálogo aparecem no fim, marcados', async () => {
    const d = await connected({}, (w) =>
      w.statements.push(
        { match: /^SHOW CATALOGS$/, ...rows(['catalog'], [['main'], ['system'], ['hive_metastore'], ['__databricks_internal']]) },
        { match: /^SHOW SCHEMAS IN `main`$/, ...rows(['databaseName'], [['vendas'], ['information_schema'], ['default']]) },
        { match: /`main`\.information_schema\.tables WHERE table_schema = 'information_schema'/, ...rows(['table_name', 'table_type'], []) },
        { match: /^SHOW TABLES IN `main`\.`information_schema`$/, ...rows(['database', 'tableName', 'isTemporary'], [['information_schema', 'tables', false], ['information_schema', 'columns', false]]) },
      ),
    );
    const cats = await d.browse!();
    assert.deepEqual(cats.map((c) => [c.label, c.description]), [['hive_metastore', undefined], ['main', undefined], ['system', 'system']]);
    const schemas = await d.browse!(cats[1]!.ref);
    assert.deepEqual(schemas.map((s) => [s.label, s.description]), [['default', undefined], ['vendas', undefined], ['information_schema', 'system']]);
    assert.deepEqual((await d.children(cats[1]!.ref)).map((s) => s.label), ['default', 'vendas'], 'o catálogo plano (autocomplete) continua sem ele');
    const views = await d.browse!(schemas[2]!.ref);
    assert.deepEqual(views.map((v) => [v.label, v.ref.kind]), [['columns', 'view'], ['tables', 'view']], 'as views do information_schema vêm do SHOW TABLES quando ele não se lista');
  });

  it('hive_metastore (sem information_schema): cai para SHOW TABLES e DESCRIBE TABLE', async () => {
    const d = await connected({}, (w) =>
      w.statements.push(
        { match: /information_schema/, error: new Error('[SCHEMA_NOT_FOUND] information_schema') },
        { match: /^SHOW TABLES IN `hive_metastore`\.`default`$/, ...rows(['database', 'tableName', 'isTemporary'], [['default', 'velha', false], ['default', 'antiga', false]]) },
        { match: /^DESCRIBE TABLE `hive_metastore`\.`default`\.`velha`$/, ...rows(['col_name', 'data_type', 'comment'], [['id', 'int', null], ['nome', 'string', null], ['', '', ''], ['# Partition Information', '', ''], ['dt', 'string', null]]) },
      ),
    );
    const tables = await d.children({ kind: 'schema', path: ['hive_metastore', 'default'] });
    assert.deepEqual(tables.map((t) => t.label), ['antiga', 'velha']);
    const cols = await d.children({ kind: 'table', path: ['hive_metastore', 'default', 'velha'] });
    assert.deepEqual(cols.map((c) => [c.label, c.description]), [['id', 'int'], ['nome', 'string']]); // para antes das partições
  });

  it('nomes com aspas e crases são escapados', async () => {
    const d = await connected({}, (w) => w.statements.push({ match: /.*/, columns: [{ name: 'a' }], rows: [] }));
    await d.children({ kind: 'database', path: ['ca`t'] });
    await d.children({ kind: 'schema', path: ['main', "o'brien"] });
    assert.ok(ws.sql.includes('SHOW SCHEMAS IN `ca``t`'));
    assert.ok(ws.sql.some((s) => s.includes("table_schema = 'o\\'brien'")));
  });

  it('previewQuery usa os três níveis, com crases', async () => {
    const d = await connected();
    assert.equal(d.previewQuery({ kind: 'table', path: ['main', 'vendas', 'pedidos'] }, 50), 'SELECT * FROM `main`.`vendas`.`pedidos` LIMIT 50');
    assert.deepEqual(d.splitOptions, { backslashEscapes: true });
  });
});
