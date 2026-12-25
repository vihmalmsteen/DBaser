// Os painéis (.dbdash) sem VS Code: o arquivo, as opções dos filtros, o que executar de um notebook e o que pode ser executado sozinho
// (src/core/dashboard.ts, src/core/dashboardPlan.ts), e a arrumação dos cartões na grade (media/dashlogic.js).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { emptyDashboard, optionsOf, parseDashboard, parseFilter, parseInterval, serializeDashboard, waitsForItself, withNotebook, type DashboardFile, type DashboardFilter } from '../src/core/dashboard';
import { accessOf, approvalOf, changedTables, choosesSchema, neutralText, NotebookPlan, type CellPlace } from '../src/core/dashboardPlan';
import type { NotebookCell, NotebookFile } from '../src/core/notebook';
import { tokenOptionsFor } from '../src/core/completion';
import { plainText } from '../src/core/queryTemplate';
import { callsAt } from '../src/core/signatureHelp';
import { analyzeSql } from '../src/core/sqlContext';
import { sqlOnlyReads } from '../src/core/readOnly';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const L = require('../media/dashlogic.js') as Layout;

interface Spot { id: string; x: number; y: number; w: number; h: number; show?: string }
interface Layout {
  sizeFor(show: string, type?: string): { w: number; h: number };
  overlap(a: Spot, b: Spot): boolean;
  place(cards: Spot[], id: string, change: Partial<Spot>): Spot[];
  spotFor(cards: Spot[], size: { w: number; h: number }): Spot;
  stack(cards: Spot[]): Spot[];
  rowsOf(cards: Spot[]): number;
  search(items: { label: string }[], typed: string): { label: string }[];
  has(values: unknown[], v: unknown): boolean;
  toggle(values: unknown[], v: unknown): unknown[];
}

const card = (id: string, extra: object = {}) => ({ id, show: 'table', notebook: 'v.dbnb', cell: 'c1', x: 0, y: 0, w: 6, h: 8, ...extra });
const file = (cards: unknown[], extra: object = {}) => JSON.stringify({ dashboard: 1, cards, ...extra });

describe('o arquivo do painel', () => {
  it('vai e volta igual, sempre na mesma ordem', () => {
    const dash: DashboardFile = {
      cards: [{ id: 'a', show: 'chart', notebook: 'pasta/v.dbnb', cell: 'c1', chart: 'g1', title: 'Vendas', x: 0, y: 0, w: 6, h: 8 }, { id: 'b', show: 'text', notebook: 'v.dbnb', cell: 'm1', x: 6, y: 0, w: 6, h: 2 }],
      filters: [{ name: 'produto', type: 'list', from: { notebook: 'v.dbnb', cell: 'f1' }, value: 'id', text: 'nome', multiple: true, default: [1, 2] }, { name: 'desde', label: 'Desde', type: 'date' }],
      refresh: 30,
    };
    const text = serializeDashboard(dash);
    assert.deepEqual(parseDashboard(text), dash);
    assert.equal(serializeDashboard(parseDashboard(text)), text);
    assert.match(text, /^\{\n {2}"dashboard": 1,\n {2}"refresh": 30,/);
    assert.ok(text.endsWith('}\n'));
  });

  it('vazio é um painel novo; outro formato é erro com explicação', () => {
    assert.deepEqual(parseDashboard('  \n'), emptyDashboard());
    assert.throws(() => parseDashboard('{'), /not valid JSON/);
    assert.throws(() => parseDashboard('{"cells":[]}'), /not a DBaser dashboard/);
    assert.throws(() => parseDashboard('{"dashboard":2}'), /Unsupported dashboard version \(2\)/);
  });

  it('o que não tem a forma certa fica de fora, sem derrubar o resto', () => {
    const got = parseDashboard(file([card('a', { x: 11, w: 6, h: 900 }), card('a'), card('b', { show: 'video' }), card('c', { show: 'chart' }), card('../x'), null, card('d', { x: -3, w: 0.4 })], {
      refresh: 1, filters: [{ name: 'a b', type: 'text' }, { name: 'ok', type: 'text' }, { name: 'OK', type: 'number' }, { name: 'l', type: 'list' }],
    }));
    assert.deepEqual(got.cards.map((c) => [c.id, c.x, c.w, c.h]), [['a', 6, 6, 60], ['d', 0, 1, 8]]);
    assert.deepEqual(got.filters.map((f) => f.name), ['ok']);
    assert.equal(got.refresh, 5, 'o mínimo é 5 segundos');
    assert.equal(parseDashboard(file([], { refresh: 0 })).refresh, undefined);
  });

  it('caminhos com \\ viram /', () => {
    assert.equal(parseDashboard(file([card('a', { notebook: 'x\\v.dbnb' })])).cards[0]!.notebook, 'x/v.dbnb');
  });

  it('um filtro da tela é conferido como o do arquivo', () => {
    const problem = (raw: unknown) => { const f = parseFilter(raw); return 'problem' in f ? f.problem : ''; };
    assert.match(problem({ name: '1a', type: 'text' }), /\{\{name\}\}/);
    assert.match(problem({ name: 'a', type: 'list' }), /Choose the cell/);
    assert.deepEqual(parseFilter({ name: 'a', label: 'a', type: 'number', multiple: true, default: [1, 2] }), { name: 'a', type: 'number', default: [1] });
    assert.deepEqual(parseFilter({ name: 'a', type: 'list', from: { notebook: 'v.dbnb', cell: 'c' }, value: 'id', text: 'id', default: [1, 2, { x: 1 }] }), { name: 'a', type: 'list', from: { notebook: 'v.dbnb', cell: 'c' }, value: 'id', default: [1] });
  });

  it('obrigatório: em qualquer tipo de filtro, só com `true`, e vai para o arquivo', () => {
    const list = { name: 'uf', type: 'list', required: true, from: { notebook: 'v.dbnb', cell: 'c' }, default: ['SP'] };
    for (const raw of [list, ...['text', 'number', 'date'].map((type) => ({ name: 'x', type, required: true }))]) assert.deepEqual(parseFilter(raw), raw);
    for (const required of [false, 'true', 1, null]) assert.deepEqual(parseFilter({ name: 'x', type: 'date', required }), { name: 'x', type: 'date' });
    const text = file([], { filters: [list] });
    assert.deepEqual(JSON.parse(serializeDashboard(parseDashboard(text))).filters, [list]);
  });

  it('valor padrão: do jeito do tipo do filtro, também escrito à mão no arquivo; o que não serve sai', () => {
    const usual = (type: string, value: unknown, over = {}) => { const f = parseFilter({ name: 'x', type, from: { notebook: 'v.dbnb', cell: 'c' }, default: value, ...over }); return 'problem' in f ? f.problem : f.default; };
    assert.deepEqual([usual('list', 'Paid'), usual('list', ['Paid', 'Pending']), usual('list', ['Paid', 'Pending'], { multiple: true })], [['Paid'], ['Paid'], ['Paid', 'Pending']]);
    assert.deepEqual([usual('number', '10.5'), usual('number', 0), usual('number', 'Paid'), usual('number', true), usual('number', '')], [[10.5], [0], undefined, undefined, undefined]);
    assert.deepEqual([usual('date', '2026-01-31'), usual('date', '31/01/2026'), usual('date', ['Paid'])], [['2026-01-31'], undefined, undefined]);
    assert.deepEqual([usual('text', 'abc'), usual('text', 12), usual('text', '  '), usual('text', undefined), usual('list', null), usual('list', { a: 1 })], [['abc'], ['12'], undefined, undefined, undefined, undefined]);
    const text = file([], { filters: [{ name: 'status', type: 'list', from: { notebook: 'v.dbnb', cell: 'c' }, default: 'Paid' }] });
    assert.deepEqual(JSON.parse(serializeDashboard(parseDashboard(text))).filters[0].default, ['Paid']);
  });

  it('trocar um notebook de lugar muda os cartões e as opções dos filtros dele, e mais nada', () => {
    const list = (name: string, notebook: string): DashboardFilter => ({ name, type: 'list', from: { notebook, cell: 'f' }, value: 'id', required: true, default: [1] });
    const dash = parseDashboard(serializeDashboard({ cards: [card('a', { title: 'A', x: 6 }), card('b', { notebook: 'w.dbnb' }), card('c', { show: 'chart', chart: 'g1' })] as DashboardFile['cards'], filters: [list('p', 'v.dbnb'), list('q', 'w.dbnb'), { name: 'd', type: 'date' }], refresh: 30 }));
    const got = withNotebook(dash, (path) => path === 'v.dbnb', '../outra pasta/v 2.dbnb');
    assert.equal(serializeDashboard(got), serializeDashboard(dash).replaceAll('"v.dbnb"', '"../outra pasta/v 2.dbnb"'));
    assert.deepEqual([got.cards.map((c) => c.notebook), got.filters.map((f) => f.from?.notebook)], [['../outra pasta/v 2.dbnb', 'w.dbnb', '../outra pasta/v 2.dbnb'], ['../outra pasta/v 2.dbnb', 'w.dbnb', undefined]]);
    assert.equal(dash.cards[0]!.notebook, 'v.dbnb', 'o painel de antes não muda');
  });

  it('um filtro obrigatório cujas opções dependem dele mesmo nunca abriria', () => {
    const f = (name: string, required = true): DashboardFilter => ({ name, type: 'list', from: { notebook: 'v.dbnb', cell: name.toLowerCase() }, ...(required ? { required } : {}) });
    const uses = (map: Record<string, string[]>) => (ref: { cell: string }) => map[ref.cell] ?? [];
    assert.equal(waitsForItself(f('UF'), [], uses({ uf: ['uf'] })), true);
    assert.equal(waitsForItself(f('UF', false), [], uses({ uf: ['uf'] })), false, 'sem ser obrigatório, a lista abre inteira');
    assert.equal(waitsForItself(f('cidade'), [f('uf')], uses({ cidade: ['uf'] })), false, 'a cidade espera o estado: é o normal');
    assert.equal(waitsForItself(f('cidade'), [f('uf')], uses({ cidade: ['uf'], uf: ['cidade'] })), true, 'uma espera a outra');
    assert.equal(waitsForItself(f('cidade'), [f('uf', false)], uses({ cidade: ['uf'], uf: ['cidade'] })), false);
    assert.equal(waitsForItself(f('a'), [f('b'), f('c')], uses({ a: ['b'], b: ['c'], c: ['b'] })), false, 'o laço dos outros não é deste, e a conta termina');
    assert.equal(waitsForItself({ name: 'd', type: 'date', required: true }, [], () => ['d']), false);
  });

  it('intervalos digitados', () => {
    assert.deepEqual(['90', '45s', '2m', '2min', '1h 30m', ' 10 S '].map(parseInterval), [90, 45, 120, 120, 5400, 10]);
    assert.deepEqual(['4', '', 'abc', '10x', '2m de', '-10', '48h'].map(parseInterval), Array(7).fill(undefined));
  });
});

describe('opções de um filtro de lista', () => {
  const result = { columns: [{ name: 'id', type: 'int4' }, { name: 'Nome', type: 'text' }], rows: [[1, 'Café'], [2, null], [1, 'Outro'], [null, 'x'], [3, '']] };
  it('sem repetidas nem vazias, com o texto da outra coluna', () => {
    assert.deepEqual(optionsOf({ value: 'id', text: 'nome' }, result), { items: [{ value: 1, label: 'Café' }, { value: 2, label: '2' }, { value: 3, label: '3' }], type: 'int4' });
  });
  it('sem escolher coluna, a primeira', () => {
    assert.deepEqual(optionsOf({}, result), { items: [1, 2, 3].map((v) => ({ value: v, label: String(v) })), type: 'int4' });
  });
  it('coluna que não existe mais, ou célula sem tabela', () => {
    assert.match((optionsOf({ value: 'sku' }, result) as { problem: string }).problem, /sku/);
    assert.match((optionsOf({}, { columns: [], rows: [] }) as { problem: string }).problem, /no table/);
  });
});

/** Um notebook com células [nome, código, onde roda]. */
const LOCAL: CellPlace = { engine: 'local', kind: 'duckdb' };
const PG: CellPlace = { engine: 'remote', kind: 'postgres', connectionId: 'pg' };
const PY: CellPlace = { engine: 'python', kind: 'python' };
function plan(...cells: [string | undefined, string, CellPlace?][]): NotebookPlan {
  const list = cells.map(([name, source], i): NotebookCell => ({ type: 'code', id: `c${i}`, language: 'sql', source, ...(name ? { name } : {}) }) as NotebookCell);
  const where = new Map(list.map((c, i) => [c, cells[i]![2] ?? LOCAL]));
  return new NotebookPlan({ cells: list } as NotebookFile, (c) => where.get(c)!);
}

describe('o que executar de um notebook', () => {
  const p = plan(['vendas', 'SELECT * FROM v WHERE ano > 0 [[AND produto IN ({{produto}})]]', PG], ['produtos', 'SELECT DISTINCT produto FROM v', PG], ['total', 'SELECT sum(x) FROM vendas'], [undefined, 'SELECT 1'], ['grafico', 'SELECT * FROM total JOIN produtos USING (a)']);

  it('uma célula puxa só aquilo de que ela depende, na ordem do notebook', () => {
    assert.deepEqual(p.withUpstream(['c4']), ['c0', 'c1', 'c2', 'c4']);
    assert.deepEqual(p.withUpstream(['c2']), ['c0', 'c2']);
    assert.deepEqual(p.withUpstream(['c3', 'sumiu']), ['c3']);
    assert.deepEqual(p.withDownstream(['c0']), ['c0', 'c2', 'c4']);
  });

  it('os filtros de quem ela usa contam para ela', () => {
    assert.deepEqual(p.filtersOf('c4'), ['produto']);
    assert.deepEqual(p.filtersOf('c1'), []);
    assert.deepEqual(p.ownFilters('c4'), []);
  });

  it('quem lê depois de um INSERT depende dele; e repetir o INSERT repete quem criou a tabela', () => {
    const q = plan([undefined, 'CREATE TABLE t AS SELECT 1 AS a'], [undefined, 'INSERT INTO t SELECT 2'], ['fim', 'SELECT * FROM t'], ['outra', 'SELECT 5']);
    assert.deepEqual(q.withUpstream(['c2']), ['c0', 'c1', 'c2']);
    assert.deepEqual(q.again(['c1']), ['c0', 'c1', 'c2']);
    assert.deepEqual(q.again(['c3']), ['c3']);
    assert.deepEqual(q.again(['c2']), ['c2']);
  });

  it('tabelas mudadas no lugar', () => {
    assert.deepEqual(changedTables(['INSERT INTO a VALUES (1)', 'UPDATE "B" SET x = 1', 'DELETE FROM c', 'ALTER TABLE IF EXISTS d ADD COLUMN x INT', 'SELECT * FROM z', 'INSERT OR REPLACE INTO e SELECT 1']), ['a', 'b', 'c', 'd', 'e']);
  });

  it('uma variável do Python liga as células', () => {
    const q = plan(['base', 'SELECT 1 AS a', PG], [undefined, 'df = base.query("a > 0")', PY], ['fim', 'SELECT * FROM df']);
    assert.deepEqual(q.withUpstream(['c2']), ['c0', 'c1', 'c2']);
  });
});

describe('o que o painel pode executar', () => {
  const reads = (s: string) => sqlOnlyReads('postgres', s);
  const level = (cell: CellPlace, ...s: string[]) => accessOf(cell, s, cell.engine === 'remote' ? reads : undefined).level;

  it('num banco: só leitura; função que pode gravar pergunta; o resto, nunca', () => {
    assert.equal(level(PG, 'SELECT * FROM t'), 'read');
    assert.equal(level(PG, 'WITH a AS (SELECT 1) SELECT * FROM a'), 'read');
    for (const s of ['DELETE FROM t', 'WITH a AS (DELETE FROM t RETURNING *) SELECT * FROM a', 'DROP TABLE t', 'CREATE TABLE x (a int)', 'SELECT * INTO x FROM t', 'CALL p()', 'VACUUM']) assert.equal(level(PG, s), 'never', s);
    assert.equal(level(PG, 'SELECT 1', 'DELETE FROM t'), 'never', 'o pior dos comandos vale para a célula');
    assert.equal(level({ engine: 'write', kind: '' }, 'SELECT 1'), 'never');
  });

  it('no DuckDB do painel: criar tabelas pode; ler arquivos pergunta; gravar arquivos, nunca', () => {
    for (const s of ['SELECT * FROM x', 'CREATE TABLE t AS SELECT 1', 'CREATE OR REPLACE VIEW v AS SELECT 1', 'INSERT INTO t SELECT 2', 'DROP TABLE t']) assert.equal(level(LOCAL, s), 'read', s);
    for (const s of ["SELECT * FROM 'dados.csv'", "SELECT * FROM read_parquet('x.parquet')", "CREATE TABLE t AS SELECT * FROM read_csv('https://x/y.csv')", 'INSTALL httpfs', "SET home_directory='x'", "CREATE SECRET s (TYPE s3, KEY_ID 'a')"]) assert.equal(level(LOCAL, s), 'ask', s);
    for (const s of ["COPY t TO 'x.csv'", "ATTACH 'x.db'", "EXPORT DATABASE 'x'"]) assert.equal(level(LOCAL, s), 'never', s);
  });

  it('na conexão de arquivos: uma coluna com barra no nome não é um arquivo; um arquivo de verdade pergunta', () => {
    const FILES = { engine: 'remote' as const, kind: 'files' };
    const of = (s: string) => accessOf(FILES, [neutralText(s, 'files')], (x) => sqlOnlyReads('files', x)).level;
    for (const s of [
      `SELECT Evento, sum(round(Repasse, 2)) FROM vendas WHERE Categoria = 'Ingresso' [[AND "Ingresso/Produto" IN ({{ingressos}})]] [[AND "Data de Compra" >= {{de}}]] GROUP BY 1`,
      `SELECT strftime("Data de Compra", '%m/%Y') AS mes, count(*) FROM vendas [[WHERE "Ingresso/Produto" IN ({{ingressos}})]] GROUP BY 1`,
      'SELECT DISTINCT "Ingresso/Produto" FROM vendas ORDER BY 1',
      `FROM vendas SELECT replace(Evento, '/', '-')`,
    ]) assert.equal(of(s), 'read', s);
    for (const s of [`SELECT "Ingresso/Produto" FROM 'outro.csv'`, `FROM 'outro.csv'`, `SELECT * FROM vendas JOIN "pasta/x.parquet" USING (id)`]) assert.equal(of(s), 'ask', s);
  });

  it('Python sempre pergunta, e a autorização é daquele texto', () => {
    assert.equal(level(PY), 'ask');
    const cell = { ...PY, source: 'print(1)' };
    assert.equal(approvalOf(cell), approvalOf({ ...cell }));
    assert.notEqual(approvalOf(cell), approvalOf({ ...cell, source: 'print(2)' }));
    assert.notEqual(approvalOf({ ...PG, source: 'x' }), approvalOf({ ...PG, connectionId: 'outra', source: 'x' }));
  });

  it('escolher o banco ou o esquema da sessão pode, e nada além disso', () => {
    for (const [s, kind] of [['USE vendas', 'mysql'], ['USE CATALOG main', 'databricks'], ['use `a`.`b`;', 'databricks'], ['USE [x]', 'mssql'], ['SET search_path TO a, "b"', 'postgres'], ["SET SESSION search_path = 'a'", 'postgres']] as const) assert.equal(choosesSchema(s, kind), true, s);
    for (const [s, kind] of [['USE x; DROP TABLE t', 'mysql'], ['SET search_path TO a; DELETE FROM t', 'postgres'], ['SET role admin', 'postgres'], ['USE x', 'duckdb'], ['SET search_path TO a', 'mysql'], ['SELECT 1', 'mysql'], ['USE', 'mysql']] as const) assert.equal(choosesSchema(s, kind), false, s);
  });

  it('confere o comando com todos os trechos e um valor qualquer em cada filtro', () => {
    assert.equal(neutralText('SELECT 1 WHERE a = {{x}} [[AND b = {{y}}]]', 'postgres'), "SELECT 1 WHERE a = 'x' AND b = 'x'");
    assert.equal(level(PG, neutralText('DELETE FROM t [[WHERE a = {{x}}]]', 'postgres')), 'never');
  });
});

describe('autocomplete com marcas de filtro', () => {
  it('lê a consulta sem os colchetes, no mesmo tamanho; dentro de um nome de filtro, nada', () => {
    const sql = 'SELECT * FROM t WHERE 1=1 [[AND a IN ({{x}})]]';
    const plain = plainText(sql, 30, 'postgres')!;
    assert.equal(plain.length, sql.length);
    assert.ok(!/[[\]{}]/.test(plain), plain);
    assert.equal(plainText(sql, sql.indexOf('{{') + 2, 'postgres'), undefined);
    assert.equal(plainText('SELECT [a] FROM t', 5, 'mssql'), 'SELECT [a] FROM t');
  });

  // `|` = o cursor. Também com o trecho pela metade: é como ele fica enquanto a pessoa o escreve.
  const at = (kind: string, text: string) => {
    const offset = text.indexOf('|');
    const plain = plainText(text.replace('|', ''), offset, kind)!;
    const options = tokenOptionsFor(kind);
    return { ctx: analyzeSql(plain, offset, options), calls: callsAt(plain, offset, options) };
  };
  it('o que vem depois de um trecho é lido como sempre: consulta, subconsulta e CTE, em todos os bancos', () => {
    for (const kind of ['postgres', 'mysql', 'mssql', 'sqlite', 'duckdb', 'files', 'databricks']) {
      for (const excerpt of ['[[AND produto IN ({{produto}})]]', '[[AND nome LIKE \'%{{busca}}%\']]', '[[AND ano = ]]', '[[AND ano = ', '[[AND ano = {{ano ]]', '[[', '[[AND a = 1 [[AND b = {{b}}]]']) {
        for (const text of [
          `SELECT * FROM vendas v WHERE 1 = 1 ${excerpt}\nORDER BY v.|`,
          `SELECT * FROM (SELECT * FROM x WHERE 1 = 1 ${excerpt}) q JOIN vendas v ON v.|`,
          `WITH a AS (\n  SELECT * FROM x WHERE 1 = 1\n  ${excerpt}\n)\nSELECT * FROM a JOIN vendas v ON v.|`,
        ]) {
          const { ctx } = at(kind, text);
          assert.equal(ctx.kind, 'member', `${kind}: ${text}`);
          assert.ok(JSON.stringify(ctx).includes('vendas'), `${kind}: ${text}`);
        }
        const [call] = at(kind, `SELECT * FROM x WHERE 1 = 1 ${excerpt}\nGROUP BY coalesce(a, |`).calls;
        assert.ok(call && JSON.stringify(call).toLowerCase().includes('coalesce'), `${kind}: ${excerpt}`);
      }
    }
  });
  it('MongoDB: um trecho não esconde os campos; as listas de listas ficam como estão', () => {
    const text = "db.vendas.find({ ano: 2026 [[, produto: { $in: [{{produto}}] }]] })";
    assert.equal(plainText(text, 5, 'mongodb'), "db.vendas.find({ ano: 2026   , produto: { $in: [xxxxxxxxxxx] }   })");
    const lists = 'db.x.find({ a: [[1, 2], [3, 4]] })';
    assert.equal(plainText(lists, 5, 'mongodb'), lists);
  });
});

describe('os cartões na grade', () => {
  const at = (cards: Spot[]) => Object.fromEntries(cards.map((c) => [c.id, [c.x, c.y, c.w, c.h]]));
  const clean = (cards: Spot[]) => cards.every((a, i) => cards.every((b, j) => i === j || !L.overlap(a, b)));
  const base: Spot[] = [{ id: 'a', x: 0, y: 0, w: 6, h: 4 }, { id: 'b', x: 6, y: 0, w: 6, h: 4 }, { id: 'c', x: 0, y: 4, w: 12, h: 4 }];

  it('um cartão entra no primeiro vão em que cabe', () => {
    assert.deepEqual(L.spotFor([], { w: 6, h: 8 }), { x: 0, y: 0, w: 6, h: 8 });
    assert.deepEqual(L.spotFor([base[0]!], { w: 6, h: 4 }), { x: 6, y: 0, w: 6, h: 4 });
    assert.deepEqual(L.spotFor(base, { w: 6, h: 4 }), { x: 0, y: 8, w: 6, h: 4 });
    assert.deepEqual(L.sizeFor('chart', 'kpi'), { w: 3, h: 4 });
  });

  it('mover para cima de outro troca os dois de lugar, sem sobrepor', () => {
    const moved = L.place(base, 'b', { x: 0 });
    assert.ok(clean(moved));
    assert.deepEqual(at(moved), { a: [0, 4, 6, 4], b: [0, 0, 6, 4], c: [0, 8, 12, 4] });
    const down = L.place(base, 'a', { y: 5 });
    assert.ok(clean(down));
    assert.deepEqual(at(down).c, [0, 4, 12, 4]);
  });

  it('aumentar empurra os de baixo, e diminuir os traz de volta', () => {
    const tall = L.place(base, 'a', { h: 10 });
    assert.deepEqual(at(tall), { a: [0, 0, 6, 10], b: [6, 0, 6, 4], c: [0, 10, 12, 4] });
    assert.deepEqual(at(L.place(tall, 'a', { h: 4 })), at(base));
  });

  it('respeita a borda e o tamanho mínimo', () => {
    assert.deepEqual(at(L.place(base, 'b', { x: 40, w: 0, h: -2 })).b, [10, 0, 2, 3]);
    assert.equal(L.place(base, 'sumiu', { x: 1 }), base);
  });

  it('mil arrastos ao acaso: nada se sobrepõe, nada sai da grade, nada flutua', () => {
    let seed = 7;
    const next = (n: number) => ((seed = (seed * 48271) % 2147483647) % n);
    let cards: Spot[] = Array.from({ length: 9 }, (_, i) => ({ id: `k${i}`, x: (i % 3) * 4, y: Math.floor(i / 3) * 4, w: 4, h: 4 }));
    for (let i = 0; i < 1000; i++) {
      cards = L.place(cards, `k${next(9)}`, next(2) ? { x: next(14) - 1, y: next(30) } : { w: next(13), h: next(12) });
      assert.ok(clean(cards), `sobrepôs na volta ${i}`);
      assert.ok(cards.every((c) => c.x >= 0 && c.x + c.w <= 12 && c.y >= 0), `saiu da grade na volta ${i}`);
      for (const c of cards) assert.ok(c.y === 0 || cards.some((o) => o !== c && o.y + o.h === c.y && o.x < c.x + c.w && c.x < o.x + o.w), `flutuou na volta ${i}`);
    }
  });

  it('numa tela estreita, um embaixo do outro na ordem de leitura', () => {
    assert.deepEqual(at(L.stack(base)), { a: [0, 0, 12, 4], b: [0, 4, 12, 4], c: [0, 8, 12, 4] });
    assert.equal(L.rowsOf(L.stack(base)), 12);
  });

  it('busca sem acentos; marcar e desmarcar uma opção', () => {
    assert.deepEqual(L.search([{ label: 'São Paulo' }, { label: 'Rio' }], 'sao').map((o) => o.label), ['São Paulo']);
    assert.deepEqual(L.toggle([1, 2], 1), [2]);
    assert.deepEqual(L.toggle([1], '1'), []);
    assert.equal(L.has([1], '1'), true);
  });
});
