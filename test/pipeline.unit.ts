// Notebook como pipeline: nomes de nó, quem usa quem, o que muda no SQL antes de executar e o DuckDB do notebook (motor `local`).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { buildGraph, downstreamOf, upstreamOf, type GraphCell } from '../src/core/pipelineGraph';
import { insertStatements, matchColumns, parseTableName, parseWriteCell, renamedTableText, renameTableSql, targetColumnType, writeTargetFor } from '../src/core/tableWrite';
import {
  applyChanges,
  createdTables,
  dependenciesOf,
  firstRows,
  isMaterializable,
  isUsedDownstream,
  materializeSql,
  namesOf,
  nextNodeName,
  nodeNameProblem,
  pythonDefinitions,
  pythonReferences,
  renameChanges,
  resolveCopyTargets,
  sqlReferences,
  type PipelineCell,
} from '../src/core/pipeline';
import type { ConnectionConfig, QueryResult } from '../src/core/types';
import { duckdbFactory, isPipelineEngine } from '../src/drivers/duckdb';

describe('nomes de nó', () => {
  it('aceita identificador simples; recusa reservado, inválido e repetido (sem diferenciar maiúsculas)', () => {
    assert.equal(nodeNameProblem('vendas_2024', []), undefined);
    assert.match(nodeNameProblem('2024', [])!, /letters, digits/);
    assert.match(nodeNameProblem('com espaço', [])!, /letters, digits/);
    assert.match(nodeNameProblem('class', [])!, /reserved/);
    assert.match(nodeNameProblem('dbaser', [])!, /reserved/);
    assert.match(nodeNameProblem('Vendas', ['vendas'])!, /already named "vendas"/);
  });
  it('próximo nome livre: df_1, df_2... pulando os usados', () => {
    assert.equal(nextNodeName([]), 'df_1');
    assert.equal(nextNodeName(['df_1', 'DF_2', 'vendas']), 'df_3');
  });
});

describe('quem usa quem', () => {
  const names = ['users', 'orders', 'Clean'];
  it('SQL: nome solto ou entre aspas, sem diferenciar maiúsculas; não conta comentário, string nem esquema.tabela', () => {
    assert.deepEqual(sqlReferences('SELECT * FROM USERS u JOIN "orders" o ON o.id = u.id', names).sort(), ['orders', 'users']);
    assert.deepEqual(sqlReferences("SELECT 'users' -- orders\n/* clean */ FROM public.users", names), []);
    assert.deepEqual(sqlReferences('SELECT * FROM clean', names), ['Clean']);
  });
  it('Python: nome solto (não atributo), string exata, f-string; não conta comentário nem texto de string', () => {
    assert.deepEqual(pythonReferences('df = users.merge(orders)\nx.Clean', names).sort(), ['orders', 'users']);
    assert.deepEqual(pythonReferences('dbaser.table("orders")\n# users\ns = "users are many"', names), ['orders']);
    assert.deepEqual(pythonReferences("print(f'{len(users)} rows')\nr'orders'", names).sort(), ['orders', 'users']);
    assert.deepEqual(pythonReferences('"""users\n orders"""\nb"Clean"', names), ['Clean']);
    assert.deepEqual(pythonReferences("s = 'it\\'s users'", names), []);
  });
  it('dependências: só células Local e Python enxergam os nós; a própria célula não conta; quem é usado adiante', () => {
    const cells: PipelineCell[] = [
      { name: 'users', engine: 'remote', source: 'SELECT * FROM users' },
      { name: 'orders', engine: 'remote', source: 'SELECT * FROM orders JOIN users' },
      { name: 'joined', engine: 'local', source: 'SELECT * FROM users JOIN orders USING (id)' },
      { name: 'clean', engine: 'python', source: 'joined.dropna()' },
    ];
    assert.deepEqual(dependenciesOf(cells[0]!, cells), [], 'a própria célula numa conexão consulta a tabela "users" do banco');
    assert.deepEqual(dependenciesOf(cells[1]!, cells), [], 'célula numa conexão não enxerga nós');
    assert.deepEqual(dependenciesOf(cells[2]!, cells).sort(), ['orders', 'users']);
    assert.deepEqual(dependenciesOf(cells[3]!, cells), ['joined']);
    assert.equal(isUsedDownstream('users', cells), true);
    assert.equal(isUsedDownstream('clean', cells), false);
  });
});

describe('SQL do motor local', () => {
  it('consulta vira nó (CREATE OR REPLACE TABLE ... AS); o resto roda como está', () => {
    for (const ok of ['SELECT 1', 'with a as (select 1) select * from a', 'FROM users', '(SELECT 1) UNION (SELECT 2)', 'VALUES (1)', '-- x\nSELECT 1']) assert.ok(isMaterializable(ok), ok);
    for (const no of ['COPY users TO \'x.csv\'', 'CREATE TABLE t AS SELECT 1', 'INSERT INTO t SELECT 1', 'DESCRIBE users', 'SET threads = 2', 'SELECT * INTO t FROM u', 'PRAGMA version']) {
      assert.ok(!isMaterializable(no), no);
    }
    assert.equal(materializeSql('vendas', 'SELECT 1;  '), 'CREATE OR REPLACE TABLE "vendas" AS SELECT 1');
  });
  it('COPY ... TO caminho relativo: vira absoluto na pasta do notebook; absoluto, remoto ou sem pasta fica como está', () => {
    const base = resolve('/projeto/notebooks');
    const r = resolveCopyTargets("COPY (SELECT * FROM a WHERE x = 'TO') TO 'saida/vendas.parquet' (FORMAT parquet)", base);
    const full = resolve(base, 'saida/vendas.parquet');
    assert.equal(r.sql, `COPY (SELECT * FROM a WHERE x = 'TO') TO '${full.replace(/\\/g, '/')}' (FORMAT parquet)`);
    assert.deepEqual(r.targets, [full]);
    assert.deepEqual(resolveCopyTargets("COPY a TO 's3://bucket/x.csv'", base), { sql: "COPY a TO 's3://bucket/x.csv'", targets: [] });
    const abs = resolve('/tmp/x.csv');
    assert.deepEqual(resolveCopyTargets(`COPY a TO '${abs}'`, base).targets, [abs]);
    assert.deepEqual(resolveCopyTargets("COPY a TO 'x.csv'", undefined).targets, []);
    assert.equal(resolveCopyTargets("COPY a FROM 'x.csv'", base).sql, "COPY a FROM 'x.csv'");
    // aspas no nome do arquivo continuam escapadas
    assert.match(resolveCopyTargets("COPY a TO 'd''agua.csv'", base).sql, /d''agua\.csv'$/);
  });
  it('firstRows: só as primeiras linhas para a grade, marcando que há mais', () => {
    const r: QueryResult = { columns: [{ name: 'n', type: 'int' }], rows: [[1], [2], [3]], rowCount: 3, truncated: false, durationMs: 1 };
    assert.deepEqual(firstRows(r, 5), r);
    assert.deepEqual(firstRows(r, 2), { ...r, rows: [[1], [2]], rowCount: 2, truncated: true });
  });
});

describe('DuckDB do notebook (motor local)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dbaser-pipeline-test-'));
  const config: ConnectionConfig = { id: 'local', name: 'Local', kind: 'duckdb', options: { path: ':memory:' } };
  const driver = duckdbFactory.create(config, {});
  await driver.connect();
  assert.ok(isPipelineEngine(driver));
  after(async () => {
    await driver.disconnect();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it('resultado de outra conexão vira tabela com os tipos de origem (64 bits e decimal exatos; texto que não cabe fica texto)', async () => {
    await driver.importRows('users', {
      columns: [
        { name: 'id', type: 'bigint' },
        { name: 'saldo', type: 'numeric(12,2)' },
        { name: 'nome', type: 'varchar(50)' },
        { name: 'criado', type: 'timestamp' },
        { name: 'codigo', type: 'integer' },
      ],
      rows: [
        ['9007199254740993', '10.50', 'Ana', '2024-02-29 12:00:00', '7'],
        ['2', null, null, null, 'não é número'],
      ],
    });
    const r = await driver.execute('SELECT id + 0 AS id, saldo * 2 AS dobro, typeof(criado) AS tc, typeof(codigo) AS tcod FROM users ORDER BY id DESC');
    assert.deepEqual(r.rows[0], ['9007199254740993', '21.00', 'TIMESTAMP', 'VARCHAR']);
  });
  it('nós juntam com SQL; o último SELECT vira nó; COPY exporta para a pasta do notebook; read_csv lê relativo a ela', async () => {
    await driver.importRows('orders', { columns: [{ name: 'user_id', type: 'bigint' }, { name: 'total', type: 'numeric(10,2)' }], rows: [['2', '5.00'], ['2', '7.50'], ['9007199254740993', '1.00']] });
    await driver.execute(materializeSql('joined', 'SELECT u.id, count(*) AS pedidos, sum(o.total) AS total FROM users u JOIN orders o ON o.user_id = u.id GROUP BY ALL ORDER BY u.id'));
    const joined = await driver.execute('SELECT * FROM joined');
    assert.deepEqual(joined.rows, [['2', '2', '12.50'], ['9007199254740993', '1', '1.00']]);
    const copy = resolveCopyTargets("COPY joined TO 'joined.csv' (HEADER)", dir);
    await driver.execute(copy.sql);
    assert.equal(readFileSync(join(dir, 'joined.csv'), 'utf8').trim().split(/\r?\n/)[0], 'id,pedidos,total');
    writeFileSync(join(dir, 'metas.csv'), 'id,meta\n2,100\n');
    await driver.setBaseDir(dir);
    const metas = await driver.execute("SELECT meta FROM read_csv('metas.csv')");
    assert.deepEqual(metas.rows, [['100']]); // BIGINT chega como texto (sem perder precisão)
  });
  it('Parquet de ida e volta (o caminho do Python com pyarrow)', async () => {
    const file = join(dir, 'j.parquet');
    await driver.exportParquet('joined', file);
    await driver.importParquet('de_volta', file);
    const r = await driver.execute('SELECT any_value(typeof(total)) AS t, sum(total) AS s FROM de_volta');
    assert.deepEqual(r.rows, [['DECIMAL(38,2)', '13.50']]);
    await driver.dropTable('de_volta');
    await assert.rejects(driver.execute('SELECT * FROM de_volta'));
  });
});

describe('renomear um nó nas células que o usam', () => {
  it('SQL: nome solto e entre aspas (mantém as aspas); não mexe em esquema.tabela nem em strings', () => {
    const cell: PipelineCell = { name: 'j', engine: 'local', source: `SELECT * FROM Vendas v JOIN "vendas" x ON 1=1 WHERE s.vendas = 'vendas'` };
    const out = applyChanges(cell.source, renameChanges(cell, 'vendas', 'pedidos'));
    assert.equal(out, `SELECT * FROM pedidos v JOIN "pedidos" x ON 1=1 WHERE s.vendas = 'vendas'`);
  });
  it('Python: nome solto, string exata e f-string; não mexe em atributo nem comentário', () => {
    const cell: PipelineCell = { engine: 'python', source: "x = vendas.head()\ny = dbaser.table('vendas')\nprint(f'{len(vendas)}')  # vendas\nz = a.vendas" };
    assert.equal(applyChanges(cell.source, renameChanges(cell, 'vendas', 'pedidos')), "x = pedidos.head()\ny = dbaser.table('pedidos')\nprint(f'{len(pedidos)}')  # vendas\nz = a.vendas");
  });
  it('gravação: a linha from; célula numa conexão não muda', () => {
    const w: PipelineCell = { engine: 'write', source: '# grava\nfrom:  vendas   # nó\ntable: public.vendas\n' };
    assert.equal(applyChanges(w.source, renameChanges(w, 'vendas', 'pedidos')), '# grava\nfrom:  pedidos   # nó\ntable: public.vendas\n');
    assert.deepEqual(renameChanges({ engine: 'remote', source: 'SELECT * FROM vendas' }, 'vendas', 'x'), []);
  });
});

describe('definições de uma célula Python (arestas de variável no grafo)', () => {
  it('atribuição, anotação, tupla, def/class, import, from-import, for, with; ignora indentado e string longa', () => {
    const code = [
      'from pandas.core.frame import DataFrame',
      'import pandas as pd, numpy',
      'import os.path',
      'a: DataFrame = pd.DataFrame()',
      'b, (c, d) = 1, (2, 3)',
      'total += 1',
      'def calcula(x):',
      '    interno = 1',
      'class Modelo:',
      '    pass',
      'for linha in range(3): pass',
      "with open('x') as arq:",
      '    pass',
      's = """',
      'falso = 1',
      '"""',
      'x == 1',
    ].join('\n');
    assert.deepEqual(
      pythonDefinitions(code).sort(),
      ['DataFrame', 'Modelo', 'a', 'arq', 'b', 'c', 'calcula', 'd', 'linha', 'numpy', 'os', 'pd', 's', 'total'].sort(),
    );
  });
});

describe('célula de gravação', () => {
  it('lê from/table/mode com comentários e nomes entre aspas; posição do from', () => {
    const text = '# grava o resumo\nfrom: resumo\ntable: "Meu Esquema".vendas_resumo  # destino\nmode: Overwrite\n';
    const spec = parseWriteCell(text);
    assert.deepEqual(spec.errors, []);
    assert.equal(spec.from!.value, 'resumo');
    assert.equal(text.slice(spec.from!.start, spec.from!.end), 'resumo');
    assert.deepEqual(spec.table!.parts, ['Meu Esquema', 'vendas_resumo']);
    assert.equal(text.slice(spec.table!.start, spec.table!.end), '"Meu Esquema".vendas_resumo');
    assert.equal(spec.mode, 'overwrite');
    assert.deepEqual(parseTableName('[dbo].[t]'), ['dbo', 't']);
    assert.deepEqual(parseTableName('`db`.`t x`'), ['db', 't x']);
    assert.equal(parseTableName('a..b'), undefined);
    assert.equal(parseTableName('a b'), undefined);
  });
  it('erros claros: chave desconhecida, repetida, valores inválidos, faltando from/table', () => {
    const spec = parseWriteCell('from: 1x\ntabela: t\nmode: merge\nmode: append\nsolto');
    assert.equal(spec.errors.length, 6, spec.errors.join(' | '));
    assert.match(spec.errors.join(' | '), /"from" must be the name.*Unknown key "tabela".*"mode" must be append.*appears twice.*key: value.*Missing "table/);
  });
  it('tipo de destino por banco, mantendo precisão do decimal', () => {
    assert.equal(targetColumnType('postgres', 'DECIMAL(18,2)'), 'NUMERIC(18,2)');
    assert.equal(targetColumnType('mssql', 'DECIMAL(18,2)'), 'DECIMAL(18,2)');
    assert.equal(targetColumnType('mssql', 'VARCHAR'), 'NVARCHAR(MAX)');
    assert.equal(targetColumnType('mssql', 'BOOLEAN'), 'BIT');
    assert.equal(targetColumnType('mysql', 'TIMESTAMP WITH TIME ZONE'), 'DATETIME(6)');
    assert.equal(targetColumnType('sqlite', 'TIMESTAMP'), 'TEXT');
    assert.equal(targetColumnType('databricks', 'VARCHAR'), 'STRING');
    assert.equal(targetColumnType('postgres', 'HUGEINT'), 'NUMERIC(38,0)');
    assert.equal(targetColumnType('postgres', 'TIME'), 'TIME');
  });
  it('INSERT em lotes com os literais do destino; colunas casadas pelo nome', () => {
    const target = writeTargetFor('mssql')!;
    const cols = [{ name: 'id', type: 'BIGINT' }, { name: 'nome', type: 'VARCHAR' }, { name: 'ok', type: 'BOOLEAN' }, { name: 'quando', type: 'TIMESTAMP WITH TIME ZONE' }];
    const rows = [['1', "O'Neil", true, '2024-01-01 10:00:00+00'], ['2', null, false, null]];
    const batches = [...insertStatements({ ...target, batch: 1 }, '[t]', ['id', 'nome', 'ok', 'quando'], cols, [0, 1, 2, 3], rows)];
    assert.equal(batches.length, 2);
    assert.equal(batches[0]!.sql, "INSERT INTO [t] ([id], [nome], [ok], [quando]) VALUES\n(1, N'O''Neil', 1, N'2024-01-01 10:00:00+00:00')");
    assert.match(writeTargetFor('databricks')!.literal("a\\b'c", 'VARCHAR'), /^'a\\\\b\\'c'$/);
    assert.deepEqual(matchColumns(cols.slice(0, 2), [{ name: 'NOME', type: 'text' }, { name: 'ID', type: 'int' }, { name: 'extra', type: 'int' }]), { columns: ['ID', 'NOME'], pick: [0, 1], missing: [] });
    assert.deepEqual(matchColumns(cols.slice(0, 2), [{ name: 'id', type: 'int' }]).missing, ['nome']);
  });
});

describe('grafo do pipeline', () => {
  const cell = (index: number, over: Partial<GraphCell>): GraphCell => ({ id: `c${index}`, index, engine: 'remote', source: '', where: 'PG', state: 'idle', ...over });
  const cells: GraphCell[] = [
    cell(0, { name: 'clientes', source: 'SELECT * FROM clientes', state: 'ok', seq: 5, stored: true, rows: 2 }),
    cell(1, { name: 'pedidos', source: 'SELECT * FROM pedidos', state: 'ok', seq: 2 }),
    cell(2, { name: 'junta', engine: 'local', source: "SELECT * FROM clientes JOIN pedidos USING (id);\nCOPY junta TO 'saida/x.csv'", state: 'ok', seq: 3 }),
    cell(3, { name: 'prep', engine: 'python', source: 'import pandas as pd\nlimite = 10', state: 'ok', seq: 4 }),
    cell(4, { name: 'py', engine: 'python', source: 'junta[junta.total > limite]', state: 'ok', seq: 6, edited: true }),
    cell(5, { name: 'grava', engine: 'write', source: 'from: py\ntable: dbo.resumo', state: 'idle' }),
    cell(6, { name: 'solto', source: 'SELECT 1' }),
  ];
  const g = buildGraph(cells);
  it('arestas de nó e de variável Python; saídas (COPY e gravação)', () => {
    assert.deepEqual(
      g.edges.map((e) => `${e.from}>${e.to}:${e.via}`).sort(),
      ['c0>c2:node', 'c1>c2:node', 'c2>c4:node', 'c3>c4:variable', 'c4>c5:node'].sort(),
    );
    assert.deepEqual(g.nodes[2]!.outputs, ['saida/x.csv']);
    assert.deepEqual(g.nodes[5]!.outputs, ['dbo.resumo']);
  });
  it('desatualizado: algo antes rodou depois dele (junta), editado (py); em cadeia; não rodado não é desatualizado', () => {
    const stale = Object.fromEntries(g.nodes.map((n) => [n.name, n.stale]));
    assert.deepEqual(stale, { clientes: false, pedidos: false, junta: true, prep: false, py: true, grava: false, solto: false });
  });
  it('o que vem antes e o que vem depois de um nó', () => {
    assert.deepEqual(upstreamOf(g, 'c4').sort(), ['c0', 'c1', 'c2', 'c3']);
    assert.deepEqual(downstreamOf(g, 'c2').sort(), ['c4', 'c5']);
    assert.deepEqual(upstreamOf(g, 'c6'), []);
  });
});

describe('disposição do grafo (media/pipelinelogic.js)', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const L = require('../media/pipelinelogic.js');
  const n = (id: string, index: number, over: Record<string, unknown> = {}) => ({ id, index, engine: 'remote', where: 'PG', state: 'idle', stale: false, stored: false, outputs: [], ...over });
  it('quem usa fica à direita; grupos sem ligação lado a lado na ordem do notebook; determinístico', () => {
    const nodes = [n('a', 0), n('b', 1), n('j', 2, { engine: 'local' }), n('p', 3, { engine: 'python' }), n('solto', 4)];
    const edges = [{ from: 'a', to: 'j', via: 'node' }, { from: 'b', to: 'j', via: 'node' }, { from: 'j', to: 'p', via: 'node' }];
    const out = L.layout(nodes, edges);
    const { a, b, j, p, solto } = out.pos;
    assert.ok(a.x === b.x && j.x > a.x && p.x > j.x, 'camadas da esquerda para a direita');
    assert.ok(a.y < b.y, 'mesma camada: ordem das células');
    assert.ok(Math.abs(j.y + j.h / 2 - (a.y + b.y + b.h) / 2) < 1, 'nó com dois pais fica centrado entre eles');
    assert.ok(solto.x > p.x, 'o grupo sem ligação vem depois, ao lado');
    assert.deepEqual(L.layout(nodes, edges), out);
    assert.ok(out.width > solto.x + solto.w && out.height >= b.y + b.h);
  });
  it('nós avulsos: os que não têm nenhuma aresta (citar a si mesmo não conta)', () => {
    const nodes = [n('ddl', 0), n('df_1', 1), n('grava', 2, { engine: 'write' }), n('x', 3)];
    const edges = [{ from: 'df_1', to: 'grava', via: 'node' }, { from: 'x', to: 'x', via: 'node' }];
    assert.deepEqual([...L.standalone(nodes, edges)], ['ddl', 'x']);
    assert.deepEqual([...L.standalone(nodes, [])], ['ddl', 'df_1', 'grava', 'x']);
  });
  it('ciclo (duas células que se citam) não trava; aresta para trás dá a volta por baixo', () => {
    const out = L.layout([n('x', 0), n('y', 1)], [{ from: 'x', to: 'y', via: 'node' }, { from: 'y', to: 'x', via: 'node' }]);
    assert.ok(out.pos.x && out.pos.y);
    // uma das duas arestas vai para a frente, a outra volta por baixo
    const paths = [L.edgePath(out.pos.x, out.pos.y), L.edgePath(out.pos.y, out.pos.x)];
    assert.equal(paths.filter((d: string) => / S/.test(d)).length, 1, paths.join(' | '));
  });
  it('SVG do nó escapa o texto e mostra estado, linhas, desatualizado e a saída', () => {
    const svg = L.nodeSvg(n('id"<x>', 0, { name: 'vendas', where: '<PG>', state: 'ok', rows: 1234, stale: true, outputs: ['saida/x.csv'] }), { x: 1, y: 2, w: 184, h: 66 }, true);
    assert.ok(svg.includes('data-id="id&quot;&lt;x&gt;"'));
    assert.ok(svg.includes('&lt;PG&gt;') && !svg.includes('<PG>'));
    assert.match(svg, /class="node engine-remote state-ok stale selected"/);
    assert.match(svg, /1,234 rows · outdated/);
    assert.match(svg, /→ saida\/x\.csv/);
    assert.equal(L.statusText(n('q', 0, { state: 'ok', rows: 200, more: true })), '200+ rows');
    assert.equal(L.statusText(n('q', 0)), 'not run');
  });
});

describe('renomear tabela gravada', () => {
  it('SQL de cada banco e o texto da célula de gravação', () => {
    const sql = (kind: string, parts: string[]) => renameTableSql(kind, writeTargetFor(kind)!, parts, 'novo nome');
    assert.equal(sql('postgres', ['public', 't']), 'ALTER TABLE "public"."t" RENAME TO "novo nome"');
    assert.equal(sql('mysql', ['db', 't']), 'RENAME TABLE `db`.`t` TO `db`.`novo nome`');
    assert.equal(sql('mssql', ['dbo', 't']), "EXEC sp_rename N'[dbo].[t]', N'novo nome'");
    assert.equal(sql('databricks', ['cat', 's', 't']), 'ALTER TABLE `cat`.`s`.`t` RENAME TO `cat`.`s`.`novo nome`');
    assert.equal(renamedTableText('public."Vendas"', 'resumo'), 'public.resumo');
    assert.equal(renamedTableText('[dbo].[t x]', 'novo nome', (n) => `[${n}]`), '[dbo].[novo nome]');
    const spec = parseWriteCell('from: a\ntable:  public.t  # x\n');
    assert.equal('from: a\ntable:  public.t  # x\n'.slice(spec.table!.start, spec.table!.end), 'public.t');
  });
});

describe('objetos de uma célula (o nó é um deles)', () => {
  it('CREATE TABLE/VIEW de uma célula Local: nomes soltos ou no esquema main; IF NOT EXISTS, OR REPLACE, TEMP; outro esquema fica de fora', () => {
    assert.deepEqual(
      createdTables([
        'CREATE TABLE a AS SELECT 1',
        'create or replace temp view "B x" as select 2',
        'CREATE TABLE IF NOT EXISTS main.c (id INT)',
        'CREATE TABLE outro.d AS SELECT 1',
        'CREATE INDEX i ON a(x)',
        'CREATE TABLE A AS SELECT 3',
        'SELECT 1',
      ]),
      ['a', 'B x', 'c'],
    );
  });
  it('dependências enxergam os objetos das outras células, não só o nó; o produtor é a célula mais recente antes de quem usa', () => {
    const cells: PipelineCell[] = [
      { name: 'df_1', engine: 'python', source: 'clientes = ...\npedidos = ...', objects: ['clientes', 'pedidos'] },
      { name: 'junta', engine: 'local', source: 'SELECT * FROM clientes JOIN pedidos USING (id)' },
      { name: 'df_3', engine: 'python', source: 'clientes = clientes[clientes.ativo]', objects: ['clientes'] },
      { name: 'depois', engine: 'local', source: 'SELECT * FROM clientes' },
    ];
    assert.deepEqual(dependenciesOf(cells[1]!, cells).sort(), ['clientes', 'pedidos']);
    assert.deepEqual(namesOf(cells[0]!), ['df_1', 'clientes', 'pedidos']);
    const graph = buildGraph(cells.map((c, i) => ({ ...c, id: `c${i}`, index: i, where: '', state: 'idle' as const })));
    const edges = graph.edges.map((e) => `${e.from}>${e.to}:${e.via}`).sort();
    assert.ok(edges.includes('c0>c1:node'), edges.join(' '));
    assert.ok(edges.includes('c2>c3:node'), 'quem usa clientes depois da célula 3 depende dela, não da 1');
    assert.ok(!edges.includes('c0>c3:node'), edges.join(' '));
    assert.ok(edges.includes('c0>c2:variable'), 'a célula 3 usa o clientes da 1 (variável Python)');
  });
});
