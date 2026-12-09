// Diagrama ER: modelo (core/erd.ts) e lógica pura da webview (media/erdlogic.js: disposição, relações, SVG).
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { buildErdModel, modelFromInfos, tableKey, type ErdModel, type RawFk, type RawTable } from '../src/core/erd';
import type { TableInfo } from '../src/core/types';

const require = createRequire(import.meta.url);
type Box = { x: number; y: number; w: number; h: number };
const E = require('../media/erdlogic.js') as {
  layout(model: ErdModel, mode: string, measure: (s: string) => number, o?: object): { boxes: Record<string, Box>; width: number; height: number; qualified: boolean };
  tableSize(t: unknown, mode: string, measure: (s: string) => number, qualified: boolean): { w: number; h: number };
  visibleColumns(t: unknown, mode: string): Array<{ name: string }>;
  edgeGeometry(rel: unknown, tables: Map<string, unknown>, boxes: Record<string, Box>, mode: string, o?: object, route?: Array<{ x: number; y: number }>): { d: string; crow: string; bar: string; circle: unknown; from: { x: number; y: number; dir: number }; to: { x: number; y: number; dir: number }; loop: boolean } | null;
  neighborhood(model: ErdModel, key: string): { tables: Set<string>; relations: Set<number> };
  bounds(boxes: Record<string, Box>): Box;
  fit(b: Box, w: number, h: number, margin?: number, max?: number): { scale: number; tx: number; ty: number };
  buildScene(model: ErdModel, boxes: Record<string, Box>, mode: string, qualified: boolean): { edges: unknown[]; tables: unknown[] };
  svgDocument(scene: unknown): string;
  tableMarkup(t: unknown, box: Box, mode: string, qualified: boolean): string;
  titleOf(t: unknown, q: boolean): string;
};

const measure = (s: string) => s.length * 7;
const col = (name: string, type = 'int', extra: Partial<{ nullable: boolean; primaryKey: boolean }> = {}) => ({ name, type, nullable: false, primaryKey: false, ...extra });
const table = (name: string, columns = [col('id', 'int', { primaryKey: true })], schema = 'public', kind: 'table' | 'view' = 'table'): RawTable => ({ path: [schema, name], kind, columns });
const fk = (from: string, cols: string[], to: string, refCols = ['id'], name = `fk_${from}_${to}`, schema = 'public'): RawFk => ({ name, from: [schema, from], columns: cols, to: [schema, to], refColumns: refCols });

describe('modelo do diagrama', () => {
  it('monta tabelas e relações, marca colunas de FK, ignora FK de origem desconhecida e repetida', () => {
    const m = buildErdModel('Teste', [table('pais'), table('filho', [col('id', 'int', { primaryKey: true }), col('pais_id', 'int', { nullable: true })])], [
      fk('filho', ['pais_id'], 'pais'),
      fk('filho', ['pais_id'], 'pais'), // repetida
      fk('fantasma', ['x'], 'pais'), // origem fora da lista
    ]);
    assert.deepEqual(m.tables.map((t) => t.name), ['filho', 'pais']);
    assert.equal(m.relations.length, 1);
    assert.deepEqual(m.relations[0], { name: 'fk_filho_pais', from: tableKey(['public', 'filho']), fromColumns: ['pais_id'], to: tableKey(['public', 'pais']), toColumns: ['id'] });
    const filho = m.tables.find((t) => t.name === 'filho')!;
    assert.deepEqual(filho.columns.map((c) => [c.name, c.primaryKey, c.foreignKey]), [['id', true, false], ['pais_id', false, true]]);
    assert.equal(filho.schema, 'public');
  });

  it('alvo fora do escopo vira tabela "externa" só com as colunas referenciadas (sem repetir)', () => {
    const m = buildErdModel('x', [table('pedido', [col('id', 'int', { primaryKey: true }), col('cli', 'int'), col('cli2', 'int')])], [
      fk('pedido', ['cli'], 'cliente', ['id'], 'a'),
      { name: 'b', from: ['public', 'pedido'], columns: ['cli2'], to: ['public', 'cliente'], refColumns: ['id'] },
      { name: 'c', from: ['public', 'pedido'], columns: ['cli2'], to: ['outro', 'regiao'], refColumns: ['codigo'] },
    ]);
    const ext = m.tables.filter((t) => t.external);
    assert.deepEqual(ext.map((t) => [t.schema, t.name, t.columns.map((c) => c.name)]), [['public', 'cliente', ['id']], ['outro', 'regiao', ['codigo']]]);
    assert.equal(m.relations.length, 3);
  });

  it('limite de tabelas: ficam as mais ligadas; avisa quantas havia', () => {
    const tables = ['a', 'b', 'c', 'd', 'e', 'f'].map((n) => table(n));
    const m = buildErdModel('x', tables, [fk('b', ['x'], 'a'), fk('c', ['x'], 'a'), fk('d', ['x'], 'a'), fk('e', ['x'], 'f')], { maxTables: 4 });
    assert.deepEqual(m.truncated, { total: 6, shown: 4 });
    assert.deepEqual(m.tables.filter((t) => !t.external).map((t) => t.name), ['a', 'b', 'c', 'd']);
    // relação que aponta para uma tabela cortada vira externa
    assert.ok(m.tables.every((t) => ['a', 'b', 'c', 'd'].includes(t.name)));
  });

  it('modelFromInfos usa as chaves estrangeiras de TableInfo (SQLite/DuckDB)', () => {
    const info = (path: string[], fks: TableInfo['foreignKeys'] = []): TableInfo => ({
      path,
      columns: [{ name: 'id', type: 'INTEGER', nullable: false, primaryKey: true, auto: true, generated: false }],
      primaryKey: ['id'],
      foreignKeys: fks,
      incoming: [],
    });
    const m = modelFromInfos('db', [
      { info: info(['pai']), kind: 'table' },
      { info: info(['filho'], [{ name: 'fk', columns: ['id'], refPath: ['pai'], refColumns: ['id'] }]), kind: 'table' },
      { info: info(['v']), kind: 'view' },
    ]);
    assert.equal(m.relations.length, 1);
    assert.equal(m.tables.find((t) => t.name === 'v')!.kind, 'view');
    assert.equal(m.tables.find((t) => t.name === 'pai')!.schema, undefined);
  });
});

/** Modelo em camadas: loja → pedido → item ← produto, cliente → pedido, mais uma tabela solta. */
function shop(): ErdModel {
  return buildErdModel(
    'loja',
    [
      table('cliente'),
      table('produto'),
      table('pedido', [col('id', 'int', { primaryKey: true }), col('cliente_id'), col('total', 'numeric(10,2)')]),
      table('item', [col('id', 'int', { primaryKey: true }), col('pedido_id'), col('produto_id'), col('qtd')]),
      table('config'),
      table('log'),
    ],
    [fk('pedido', ['cliente_id'], 'cliente'), fk('item', ['pedido_id'], 'pedido'), fk('item', ['produto_id'], 'produto')],
  );
}
const key = (n: string) => tableKey(['public', n]);
const overlap = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

describe('disposição', () => {
  it('quem é referenciado fica à esquerda de quem referencia, e nada se sobrepõe', () => {
    const m = shop();
    const { boxes } = E.layout(m, 'all', measure);
    assert.ok(boxes[key('cliente')]!.x < boxes[key('pedido')]!.x);
    assert.ok(boxes[key('pedido')]!.x < boxes[key('item')]!.x);
    assert.ok(boxes[key('produto')]!.x < boxes[key('item')]!.x);
    const all = Object.entries(boxes);
    assert.equal(all.length, m.tables.length);
    for (const [i, [ka, a]] of all.entries()) for (const [kb, b] of all.slice(i + 1)) assert.ok(!overlap(a, b), `${ka} sobrepõe ${kb}`);
  });

  it('tabelas sem relação ficam numa grade abaixo do grupo ligado', () => {
    const { boxes } = E.layout(shop(), 'all', measure);
    const connectedBottom = Math.max(...['cliente', 'produto', 'pedido', 'item'].map((n) => boxes[key(n)]!.y + boxes[key(n)]!.h));
    for (const n of ['config', 'log']) assert.ok(boxes[key(n)]!.y >= connectedBottom, `${n} deveria ficar abaixo`);
  });

  it('é determinística e não depende da ordem das tabelas no modelo', () => {
    const a = E.layout(shop(), 'all', measure);
    const reversed = shop();
    reversed.tables.reverse();
    reversed.relations.reverse();
    assert.deepEqual(E.layout(reversed, 'all', measure).boxes, a.boxes);
    assert.deepEqual(E.layout(shop(), 'all', measure).boxes, a.boxes);
  });

  it('ciclos (A→B→A) e auto-relação não travam nem sobrepõem', () => {
    const m = buildErdModel('c', [table('a'), table('b'), table('arvore', [col('id', 'int', { primaryKey: true }), col('pai_id', 'int', { nullable: true })])], [
      fk('a', ['b_id'], 'b'), fk('b', ['a_id'], 'a'), fk('arvore', ['pai_id'], 'arvore'),
    ]);
    const { boxes } = E.layout(m, 'all', measure);
    assert.equal(Object.keys(boxes).length, 3);
    assert.ok(!overlap(boxes[key('a')]!, boxes[key('b')]!));
    const tables = new Map(m.tables.map((t) => [t.key, t]));
    const loop = E.edgeGeometry(m.relations.find((r) => r.from === r.to), tables, boxes, 'all')!;
    assert.ok(loop.loop, 'auto-relação desenha um laço');
    assert.ok(!Number.isNaN(Number(loop.d.split(' ')[1])));
  });

  it('muitas tabelas: quebra em fileiras sem passar da largura máxima por muito', () => {
    const tables = Array.from({ length: 60 }, (_, i) => table(`t${String(i).padStart(2, '0')}`));
    const rels = Array.from({ length: 29 }, (_, i) => fk(`t${String(i * 2 + 1).padStart(2, '0')}`, ['x'], `t${String(i * 2).padStart(2, '0')}`));
    const out = E.layout(buildErdModel('m', tables, rels), 'all', measure, { maxWidth: 1200 });
    assert.ok(out.width < 1200 + 400, `largura ${out.width}`);
    const bs = Object.values(out.boxes);
    for (const [i, a] of bs.entries()) for (const b of bs.slice(i + 1)) assert.ok(!overlap(a, b));
  });

  it('tamanho da tabela cresce com colunas e texto; "só chaves" encolhe e avisa quantas ocultou', () => {
    const m = shop();
    const pedido = m.tables.find((t) => t.name === 'pedido')!;
    const all = E.tableSize(pedido, 'all', measure, false);
    const keys = E.tableSize(pedido, 'keys', measure, false);
    assert.ok(keys.h < all.h || E.visibleColumns(pedido, 'keys').length < pedido.columns.length);
    assert.deepEqual(E.visibleColumns(pedido, 'keys').map((c) => c.name), ['id', 'cliente_id']);
    assert.ok(all.w >= 150);
    const long = { ...pedido, columns: [col('uma_coluna_com_nome_bem_comprido_mesmo', 'character varying(255)')] };
    assert.ok(E.tableSize(long, 'all', measure, false).w > all.w);
  });

  it('esquemas misturados mostram o nome qualificado', () => {
    const m = buildErdModel('x', [table('a', undefined, 's1'), table('a', undefined, 's2')], []);
    const out = E.layout(m, 'all', measure);
    assert.equal(out.qualified, true);
    assert.equal(E.titleOf(m.tables[0], out.qualified), 's1.a');
  });
});

describe('relações e seleção', () => {
  it('o fio sai da lateral do filho, na linha da coluna da FK, e chega na lateral do pai, na linha da PK', () => {
    const m = shop();
    const { boxes } = E.layout(m, 'all', measure);
    const tables = new Map(m.tables.map((t) => [t.key, t]));
    const rel = m.relations.find((r) => r.from === key('pedido'))!;
    const g = E.edgeGeometry(rel, tables, boxes, 'all')!;
    const pedido = boxes[key('pedido')]!;
    const cliente = boxes[key('cliente')]!;
    assert.equal(g.from.dir, -1, 'filho à direita do pai: sai pela esquerda');
    assert.equal(g.from.x, pedido.x);
    assert.equal(g.to.x, cliente.x + cliente.w);
    // a coluna cliente_id é a 2ª linha do pedido; a PK id é a 1ª do cliente
    assert.equal(g.from.y, pedido.y + 30 + 20 * 1 + 10);
    assert.equal(g.to.y, cliente.y + 30 + 10);
    assert.match(g.d, /^M [\d.-]+ [\d.-]+ L .* C .* L [\d.-]+ [\d.-]+$/);
    assert.equal(g.circle, null, 'FK NOT NULL: sem círculo');
    assert.ok(g.crow.includes('M') && g.bar.includes('V') === false);
  });

  it('FK que aceita NULL ganha o círculo ("zero ou muitos"); coluna oculta cai no cabeçalho', () => {
    const m = buildErdModel('x', [table('a'), table('b', [col('id', 'int', { primaryKey: true }), col('a_id', 'int', { nullable: true }), col('resto')])], [fk('b', ['a_id'], 'a')]);
    const { boxes } = E.layout(m, 'all', measure);
    const tables = new Map(m.tables.map((t) => [t.key, t]));
    assert.ok(E.edgeGeometry(m.relations[0], tables, boxes, 'all')!.circle);
    const hidden = E.edgeGeometry({ ...m.relations[0]!, fromColumns: ['resto'] }, tables, boxes, 'keys')!;
    assert.equal(hidden.from.y, boxes[key('b')]!.y + 15);
  });

  it('geometria nula quando falta uma das tabelas', () => {
    assert.equal(E.edgeGeometry({ from: 'x', to: 'y', fromColumns: ['a'], toColumns: ['b'] }, new Map(), {}, 'all'), null);
  });

  it('vizinhança: a tabela, as ligadas a ela e as relações entre elas', () => {
    const m = shop();
    const n = E.neighborhood(m, key('pedido'));
    assert.deepEqual([...n.tables].sort(), [key('cliente'), key('item'), key('pedido')].sort());
    assert.equal(n.relations.size, 2);
    assert.deepEqual([...E.neighborhood(m, key('config')).tables], [key('config')]);
  });

  it('bounds e fit: o conteúdo cabe na janela, centralizado, e não é ampliado além do máximo', () => {
    const b = E.bounds({ a: { x: 100, y: 50, w: 200, h: 100 }, b: { x: 500, y: 300, w: 100, h: 100 } });
    assert.deepEqual(b, { x: 100, y: 50, w: 500, h: 350 });
    const f = E.fit(b, 1000, 700, 20, 1);
    assert.equal(f.scale, 1, 'cabe: sem ampliar');
    const small = E.fit(b, 250, 200, 10, 1);
    assert.ok(small.scale < 0.5 && small.scale > 0);
    // o canto superior esquerdo e o inferior direito do conteúdo ficam dentro da janela
    assert.ok(b.x * small.scale + small.tx >= 10 - 1e-6 && (b.x + b.w) * small.scale + small.tx <= 250 - 10 + 1e-6);
    assert.ok(b.y * small.scale + small.ty >= 10 - 1e-6 && (b.y + b.h) * small.scale + small.ty <= 200 - 10 + 1e-6);
    assert.deepEqual(E.bounds({}), { x: 0, y: 0, w: 0, h: 0 });
  });
});

describe('SVG', () => {
  it('uma tabela: cabeçalho, PK/FK, tipos e nomes escapados; view tracejada; "+N colunas" no modo só chaves', () => {
    const m = buildErdModel('x', [table('a<b>&"c', [col('id', 'int', { primaryKey: true }), col('x"y', 'text'), col('z')], 'public', 'view')], []);
    const box = { x: 10, y: 20, w: 200, h: 120 };
    const svg = E.tableMarkup(m.tables[0], box, 'all', false);
    assert.ok(svg.includes('translate(10 20)'));
    assert.ok(svg.includes('a&lt;b&gt;&amp;&quot;c'));
    assert.ok(svg.includes('x&quot;y'));
    assert.ok(!svg.includes('<b>'));
    assert.match(svg, /class="tbl view"/);
    assert.match(svg, /class="flag pk"/);
    assert.ok(svg.includes('(view)'));
    const keys = E.tableMarkup(m.tables[0], box, 'keys', false);
    assert.match(keys, /… \+2 columns/);
    assert.equal(E.tableMarkup(buildErdModel('x', [table('a')], []).tables[0], box, 'all', false).includes('+'), false);
  });

  it('documento completo: autossuficiente (viewBox, estilo embutido), com tabelas e relações', () => {
    const m = shop();
    const { boxes, qualified } = E.layout(m, 'all', measure);
    const svg = E.svgDocument(E.buildScene(m, boxes, 'all', qualified) as never);
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="\d+" height="\d+" viewBox="0 0 \d+ \d+"><style>/);
    assert.equal((svg.match(/class="tbl/g) ?? []).length, 6);
    assert.equal((svg.match(/class="rel"/g) ?? []).length, 3);
    assert.ok(svg.endsWith('</svg>'));
    // XML bem formado o bastante: todas as aspas dos atributos fecham
    assert.equal((svg.match(/"/g) ?? []).length % 2, 0);
  });
});

describe('relações que pulam camadas', () => {
  /** produto → item pula a camada do pedido; a_ → d pula duas camadas (cadeia a_→b_→c_→d_ e a_→d_). */
  const chain = () =>
    buildErdModel(
      'c',
      [table('a_'), table('b_'), table('c_'), table('d_'), table('produto'), table('pedido'), table('item'), table('cliente')],
      [fk('b_', ['x'], 'a_'), fk('c_', ['x'], 'b_'), fk('d_', ['x'], 'c_'), fk('d_', ['y'], 'a_'), fk('pedido', ['c'], 'cliente'), fk('item', ['p'], 'pedido'), fk('item', ['q'], 'produto')],
    );
  type Pt = { x: number; y: number };
  const inside = (p: Pt, b: Box) => p.x > b.x && p.x < b.x + b.w && p.y > b.y && p.y < b.y + b.h;

  it('a relação longa ganha uma rota com um ponto por camada intermediária, fora de qualquer tabela', () => {
    const m = chain();
    const out = E.layout(m, 'all', measure) as unknown as { boxes: Record<string, Box>; routes: Record<string, Pt[]> };
    const long = out.routes[`${key('a_')}|${key('d_')}`]!;
    assert.equal(long.length, 2, 'a_ está 3 camadas antes de d_: dois pontos no meio');
    assert.ok(long[0]!.x < long[1]!.x, 'os pontos seguem da esquerda para a direita (pai → filho)');
    for (const p of long) for (const [name, b] of Object.entries(out.boxes)) assert.ok(!inside(p, b), `ponto da rota dentro de ${name}`);
    // relação entre camadas vizinhas não tem rota
    assert.equal(out.routes[`${key('a_')}|${key('b_')}`], undefined);
  });

  it('o fio roteado passa pelos pontos da rota e chega pelas laterais certas', () => {
    const m = chain();
    const out = E.layout(m, 'all', measure) as unknown as { boxes: Record<string, Box>; routes: Record<string, Pt[]> };
    const tables = new Map(m.tables.map((t) => [t.key, t]));
    const rel = m.relations.find((r) => r.from === key('d_') && r.to === key('a_'))!;
    const route = out.routes[`${key('a_')}|${key('d_')}`]!;
    const g = E.edgeGeometry(rel, tables, out.boxes, 'all', undefined, route) as unknown as { d: string; routed: boolean; from: { x: number; dir: number }; to: { x: number; dir: number } };
    assert.equal(g.routed, true);
    assert.equal(g.from.dir, -1);
    assert.equal(g.to.dir, 1);
    for (const p of route) assert.ok(g.d.includes(` ${p.x} ${p.y}`), 'o caminho passa por cada ponto da rota');
    // sem rota (tabela mexida), volta ao fio direto
    const direct = E.edgeGeometry(rel, tables, out.boxes, 'all') as unknown as { routed: boolean };
    assert.equal(direct.routed, false);
  });

  it('routeFor: só vale enquanto nenhuma das pontas foi mexida', () => {
    const m = chain();
    const out = E.layout(m, 'all', measure) as unknown as { routes: Record<string, Pt[]> };
    const rel = m.relations.find((r) => r.from === key('d_') && r.to === key('a_'))!;
    const R = E as unknown as { routeFor(rel: unknown, routes: unknown, moved?: Set<string>): Pt[] | undefined };
    assert.equal(R.routeFor(rel, out.routes, new Set())!.length, 2);
    assert.equal(R.routeFor(rel, out.routes, new Set([key('a_')])), undefined);
    assert.equal(R.routeFor(rel, out.routes, new Set([key('d_')])), undefined);
    assert.equal(R.routeFor(rel, undefined), undefined);
  });

  it('tabela-fonte (ninguém a referencia) fica junto de quem a usa, e o fio dela não passa por trás de outra tabela', () => {
    const m = chain();
    const { boxes } = E.layout(m, 'all', measure);
    // produto só alimenta item: deve ficar na camada do pedido (imediatamente antes de item), não na do cliente
    assert.equal(boxes[key('produto')]!.x, boxes[key('pedido')]!.x);
    assert.ok(boxes[key('produto')]!.x < boxes[key('item')]!.x);
    const tables = new Map(m.tables.map((t) => [t.key, t]));
    const rel = m.relations.find((r) => r.from === key('item') && r.to === key('produto'))!;
    const g = E.edgeGeometry(rel, tables, boxes, 'all')!;
    assert.equal(g.from.dir, -1, 'item à direita do produto: sai pela esquerda, direto');
    // nenhuma tabela (além das duas pontas) tem o fio atravessando: confere pontos amostrados do segmento
    for (const [name, b] of Object.entries(boxes)) {
      if (name === key('produto') || name === key('item')) continue;
      const crosses = b.x < g.from.x && b.x + b.w > g.to.x && b.y < Math.max(g.from.y, g.to.y) && b.y + b.h > Math.min(g.from.y, g.to.y) && b.x > g.to.x;
      assert.ok(!crosses, `o fio atravessa ${name}`);
    }
  });

  it('auto-relação reserva espaço à direita para o laço (a tabela vizinha não fica sob o fio)', () => {
    const m = buildErdModel('x', [table('a_'), table('b_'), table('arvore', [col('id', 'int', { primaryKey: true }), col('pai_id', 'int', { nullable: true })])], [fk('b_', ['x'], 'a_'), fk('arvore', ['pai_id'], 'arvore')]);
    const { boxes } = E.layout(m, 'all', measure);
    const tables = new Map(m.tables.map((t) => [t.key, t]));
    const loop = E.edgeGeometry(m.relations.find((r) => r.from === r.to), tables, boxes, 'all')!;
    const arvore = boxes[key('arvore')]!;
    const reach = arvore.x + arvore.w + 36 + 10; // até onde o laço vai (ver edgeGeometry)
    for (const [name, b] of Object.entries(boxes)) {
      if (name === key('arvore')) continue;
      const sameRow = b.y < arvore.y + arvore.h && b.y + b.h > arvore.y;
      assert.ok(!(sameRow && b.x < reach && b.x >= arvore.x + arvore.w), `${name} fica sob o laço`);
    }
    assert.ok(loop.loop);
  });
});

describe('destaque ao passar o mouse', () => {
  const H = E as unknown as {
    colKey(key: string, name: string): string;
    relationsOfColumn(m: ErdModel, key: string, col: string): number[];
    hoverTargets(m: ErdModel, t: { rel?: number; key?: string; col?: string }): { rels: Set<number>; cols: Set<string> };
    relationLabel(m: ErdModel, rel: unknown, qualified: boolean): string;
  };
  const m = () =>
    buildErdModel(
      'h',
      [
        table('users', [col('id', 'int', { primaryKey: true }), col('name', 'text')]),
        table('checkouts', [col('id', 'int', { primaryKey: true }), col('user_id', 'int')]),
        table('checkout_items', [col('id', 'int', { primaryKey: true }), col('checkout_id', 'int'), col('user_id', 'int')]),
        table('linha_nota', [col('a', 'int', { primaryKey: true }), col('b', 'int', { primaryKey: true })]),
        table('detalhe', [col('a', 'int'), col('b', 'int'), col('x', 'text')]),
      ],
      [
        fk('checkouts', ['user_id'], 'users'),
        fk('checkout_items', ['checkout_id'], 'checkouts'),
        fk('checkout_items', ['user_id'], 'users'),
        fk('detalhe', ['a', 'b'], 'linha_nota', ['a', 'b']),
      ],
    );
  const k = (n: string) => key(n);
  const ck = (n: string, c: string) => H.colKey(k(n), c);

  it('uma coluna participa das relações em que é chave estrangeira ou é a coluna referenciada', () => {
    const model = m();
    const idOf = (from: string, to: string) => model.relations.findIndex((r) => r.from === k(from) && r.to === k(to));
    assert.deepEqual(H.relationsOfColumn(model, k('users'), 'id'), [idOf('checkouts', 'users'), idOf('checkout_items', 'users')].sort((a, b) => a - b));
    assert.deepEqual(H.relationsOfColumn(model, k('checkouts'), 'USER_ID'), [idOf('checkouts', 'users')], 'sem diferenciar maiúsculas');
    assert.deepEqual(H.relationsOfColumn(model, k('checkouts'), 'id'), [idOf('checkout_items', 'checkouts')], 'a PK referenciada também');
    assert.deepEqual(H.relationsOfColumn(model, k('users'), 'name'), [], 'coluna sem relação');
    assert.deepEqual(H.relationsOfColumn(model, k('checkout_items'), 'id'), []);
  });

  it('sobre uma coluna: acende as relações dela e as colunas das duas pontas, e a própria coluna', () => {
    const model = m();
    const t = H.hoverTargets(model, { key: k('users'), col: 'id' });
    assert.equal(t.rels.size, 2);
    assert.deepEqual([...t.cols].sort(), [ck('checkouts', 'user_id'), ck('checkout_items', 'user_id'), ck('users', 'id')].sort());
    // do lado da chave estrangeira: só a relação dela e a coluna referenciada
    const fkSide = H.hoverTargets(model, { key: k('checkout_items'), col: 'checkout_id' });
    assert.equal(fkSide.rels.size, 1);
    assert.deepEqual([...fkSide.cols].sort(), [ck('checkout_items', 'checkout_id'), ck('checkouts', 'id')].sort());
  });

  it('sobre a relação: as duas pontas; chave composta acende todas as colunas', () => {
    const model = m();
    const i = model.relations.findIndex((r) => r.from === k('detalhe'));
    const t = H.hoverTargets(model, { rel: i });
    assert.deepEqual([...t.rels], [i]);
    assert.deepEqual([...t.cols].sort(), [ck('detalhe', 'a'), ck('detalhe', 'b'), ck('linha_nota', 'a'), ck('linha_nota', 'b')].sort());
  });

  it('coluna sem relação e alvo inválido não acendem nada', () => {
    const model = m();
    assert.equal(H.hoverTargets(model, { key: k('users'), col: 'name' }).rels.size, 0);
    assert.equal(H.hoverTargets(model, { rel: 99 }).rels.size, 0);
    assert.equal(H.hoverTargets(model, {}).cols.size, 0);
  });

  it('rótulo da relação: tabela.coluna → tabela.coluna (composta entre parênteses; qualificado com esquema)', () => {
    const model = m();
    const simple = model.relations.find((r) => r.from === k('checkouts'))!;
    assert.equal(H.relationLabel(model, simple, false), 'checkouts.user_id → users.id');
    const comp = model.relations.find((r) => r.from === k('detalhe'))!;
    assert.equal(H.relationLabel(model, comp, false), 'detalhe.(a, b) → linha_nota.(a, b)');
    assert.equal(H.relationLabel(model, simple, true), 'public.checkouts.user_id → public.users.id');
  });
});

describe('agrupar por esquema', () => {
  type Group = { schema: string; label: string; keys: string[] };
  type Grouped = { boxes: Record<string, Box>; routes: Record<string, unknown>; groups: Group[]; qualified: boolean };
  const G = E as unknown as {
    layout(model: ErdModel, mode: string, measure: (s: string) => number, o?: object): Grouped;
    groupRect(boxes: Record<string, Box>, keys: string[]): Box;
    groupMarkup(g: { label: string; schema?: string; x: number; y: number; w: number; h: number }): string;
    sceneBounds(boxes: Record<string, Box>, groups: Box[]): Box;
    schemasOf(model: ErdModel): string[];
    buildScene(model: ErdModel, boxes: Record<string, Box>, mode: string, qualified: boolean, o: undefined, routes: unknown, moved: undefined, groups: Group[]): { groups: Array<Box & { label: string }> };
    svgDocument(scene: unknown): string;
  };
  const two = () =>
    buildErdModel(
      'g',
      [
        table('cliente', [col('id', 'int', { primaryKey: true })], 'vendas'),
        table('pedido', [col('id', 'int', { primaryKey: true }), col('cliente_id')], 'vendas'),
        table('item', [col('id', 'int', { primaryKey: true }), col('pedido_id'), col('produto_id')], 'vendas'),
        table('produto', [col('id', 'int', { primaryKey: true })], 'estoque'),
        table('deposito', [col('id', 'int', { primaryKey: true }), col('produto_id')], 'estoque'),
        table('log', [col('id', 'int', { primaryKey: true })], 'infra'),
      ],
      [
        fk('pedido', ['cliente_id'], 'cliente', ['id'], 'a', 'vendas'),
        fk('item', ['pedido_id'], 'pedido', ['id'], 'b', 'vendas'),
        { name: 'c', from: ['vendas', 'item'], columns: ['produto_id'], to: ['estoque', 'produto'], refColumns: ['id'] },
        fk('deposito', ['produto_id'], 'produto', ['id'], 'd', 'estoque'),
      ],
    );
  const k = (schema: string, n: string) => tableKey([schema, n]);

  it('uma caixa por esquema, com os membros dentro, sem caixas sobrepostas, e sem prefixo nos títulos', () => {
    const m = two();
    const out = G.layout(m, 'all', measure, { group: true });
    assert.deepEqual(out.groups.map((g) => g.schema).sort(), ['estoque', 'infra', 'vendas']);
    assert.equal(out.qualified, false, 'o esquema já aparece na caixa');
    const rects = out.groups.map((g) => ({ g, r: G.groupRect(out.boxes, g.keys) }));
    for (const { g, r } of rects) {
      for (const key of g.keys) {
        const b = out.boxes[key]!;
        assert.ok(b.x >= r.x && b.y >= r.y + 30 && b.x + b.w <= r.x + r.w && b.y + b.h <= r.y + r.h, `${key} fora da caixa de ${g.schema}`);
      }
    }
    for (const [i, a] of rects.entries()) for (const b of rects.slice(i + 1)) assert.ok(!overlap(a.r, b.r), `caixas ${a.g.schema} e ${b.g.schema} se sobrepõem`);
    // as tabelas de um esquema não entram na caixa de outro
    const all = Object.entries(out.boxes);
    for (const { g, r } of rects) for (const [key, b] of all) if (!g.keys.includes(key)) assert.ok(!overlap(b, r), `${key} dentro da caixa de ${g.schema}`);
    assert.equal(all.length, m.tables.length);
  });

  it('o esquema mais referenciado pelos outros vem primeiro (estoque antes de vendas)', () => {
    const out = G.layout(two(), 'all', measure, { group: true });
    const order = out.groups.map((g) => g.schema);
    assert.ok(order.indexOf('estoque') < order.indexOf('vendas'), order.join());
  });

  it('dentro de cada caixa a disposição continua em camadas, e as rotas valem (relação que pula camada)', () => {
    const out = G.layout(two(), 'all', measure, { group: true });
    assert.ok(out.boxes[k('vendas', 'cliente')]!.x < out.boxes[k('vendas', 'pedido')]!.x && out.boxes[k('vendas', 'pedido')]!.x < out.boxes[k('vendas', 'item')]!.x);
    assert.ok(out.boxes[k('estoque', 'produto')]!.x < out.boxes[k('estoque', 'deposito')]!.x);
    assert.ok(out.routes && typeof out.routes === 'object');
  });

  it('sem agrupar (ou com um esquema só) volta ao diagrama único, com nomes qualificados', () => {
    const m = two();
    const plain = G.layout(m, 'all', measure, { group: false });
    assert.equal(plain.groups, undefined);
    assert.equal(plain.qualified, true);
    const one = buildErdModel('x', [table('a'), table('b')], [fk('a', ['x'], 'b')]);
    assert.equal(G.layout(one, 'all', measure, { group: true }).groups, undefined, 'um esquema só: nada a agrupar');
    assert.deepEqual(G.schemasOf(m).sort(), ['estoque', 'infra', 'vendas']);
  });

  it('tabelas externas formam o próprio grupo, rotulado "fora do escopo"', () => {
    const m = buildErdModel('x', [table('pedido', [col('id', 'int', { primaryKey: true }), col('c')], 'vendas')], [{ name: 'f', from: ['vendas', 'pedido'], columns: ['c'], to: ['outro', 'cliente'], refColumns: ['id'] }]);
    const out = G.layout(m, 'all', measure, { group: true });
    assert.deepEqual(out.groups.map((g) => g.label).sort(), ['outro · out of scope', 'vendas']);
  });

  it('o SVG exportado desenha as caixas (com o nome escapado) e as inclui no recorte', () => {
    const m = two();
    const out = G.layout(m, 'all', measure, { group: true });
    const scene = G.buildScene(m, out.boxes, 'all', out.qualified, undefined, out.routes, undefined, out.groups);
    assert.equal(scene.groups.length, 3);
    const svg = G.svgDocument(scene);
    assert.equal((svg.match(/class="grp"/g) ?? []).length, 3);
    assert.ok(svg.includes('class="glabel"') && svg.includes('>vendas<'));
    const b = G.sceneBounds(out.boxes, scene.groups);
    assert.ok(b.x < Math.min(...Object.values(out.boxes).map((x) => x.x)), 'o recorte inclui a margem das caixas');
    const hostile = G.groupMarkup({ label: '<b>"x"</b>', schema: 'a"b', x: 0, y: 0, w: 10, h: 10 });
    assert.ok(!hostile.includes('<b>') && hostile.includes('&lt;b&gt;&quot;x&quot;'));
  });
});

describe('relações entre esquemas que desviam das tabelas', () => {
  type Pt = { x: number; y: number };
  type L = { boxes: Record<string, Box>; routes: Record<string, Pt[]>; groups: Array<{ schema: string; keys: string[] }> };
  const D = E as unknown as {
    layout(model: ErdModel, mode: string, measure: (s: string) => number, o?: object): L;
    edgeGeometry(rel: unknown, tables: Map<string, unknown>, boxes: Record<string, Box>, mode: string, o?: object, route?: Pt[]): { d: string; routed: boolean; from: { x: number; dir: number }; to: { x: number; dir: number } } | null;
    buildScene(model: ErdModel, boxes: Record<string, Box>, mode: string, q: boolean, o: undefined, routes: unknown, moved: undefined, groups: unknown): { points: Pt[]; groups: Box[] };
    sceneBounds(boxes: Record<string, Box>, groups: Box[], points?: Pt[]): Box;
    svgDocument(scene: unknown): string;
  };
  /** a (esquema A) ← b (esquema B) ← c (esquema C); c também referencia a: b fica no meio da fileira, então c→a passaria por trás dele. */
  const model = () =>
    buildErdModel(
      'd',
      [
        table('a1', [col('id', 'int', { primaryKey: true })], 'A'),
        table('b1', [col('id', 'int', { primaryKey: true }), col('a_id')], 'B'),
        table('c1', [col('id', 'int', { primaryKey: true }), col('b_id'), col('a_id')], 'C'),
      ],
      [
        { name: 'f1', from: ['B', 'b1'], columns: ['a_id'], to: ['A', 'a1'], refColumns: ['id'] },
        { name: 'f2', from: ['C', 'c1'], columns: ['b_id'], to: ['B', 'b1'], refColumns: ['id'] },
        { name: 'f3', from: ['C', 'c1'], columns: ['a_id'], to: ['A', 'a1'], refColumns: ['id'] },
      ],
    );
  const inside = (p: Pt, b: Box) => p.x > b.x && p.x < b.x + b.w && p.y > b.y && p.y < b.y + b.h;

  it('a relação cujo caminho reto bate numa tabela de outro grupo ganha uma rota por uma pista fora do diagrama', () => {
    const m = model();
    const out = D.layout(m, 'all', measure, { group: true });
    const f3 = m.relations.find((r) => r.name === 'f3')!;
    const route = out.routes[`${f3.to}|${f3.from}`];
    assert.ok(route && route.length === 2, JSON.stringify(Object.keys(out.routes)));
    const all = Object.values(out.boxes);
    const top = Math.min(...all.map((b) => b.y));
    const bottom = Math.max(...all.map((b) => b.y + b.h));
    for (const p of route!) {
      assert.ok(p.y < top || p.y > bottom, 'a pista fica acima ou abaixo de todas as tabelas');
      for (const b of all) assert.ok(!inside(p, b));
    }
    assert.equal(route![0]!.y, route![1]!.y, 'a pista é horizontal');
    // o fio roteado passa pelos pontos
    const tables = new Map(m.tables.map((t) => [t.key, t]));
    const g = D.edgeGeometry(f3, tables, out.boxes, 'all', undefined, route)!;
    assert.equal(g.routed, true);
    for (const p of route!) assert.ok(g.d.includes(` ${p.x} ${p.y}`));
  });

  it('relação entre esquemas livre (sem nada no caminho) continua direta, sem rota', () => {
    const m = model();
    const out = D.layout(m, 'all', measure, { group: true });
    for (const name of ['f1', 'f2']) {
      const r = m.relations.find((x) => x.name === name)!;
      assert.equal(out.routes[`${r.to}|${r.from}`], undefined, `${name} não precisa de rota`);
    }
  });

  it('duas relações desviadas usam pistas diferentes (não se sobrepõem)', () => {
    const m = buildErdModel(
      'd',
      [
        table('a1', [col('id', 'int', { primaryKey: true })], 'A'),
        table('a2', [col('id', 'int', { primaryKey: true })], 'A'),
        table('b1', [col('id', 'int', { primaryKey: true })], 'B'),
        table('c1', [col('id', 'int', { primaryKey: true }), col('x'), col('y')], 'C'),
      ],
      [
        { name: 'f1', from: ['B', 'b1'], columns: ['id'], to: ['A', 'a1'], refColumns: ['id'] },
        { name: 'f2', from: ['C', 'c1'], columns: ['x'], to: ['A', 'a1'], refColumns: ['id'] },
        { name: 'f3', from: ['C', 'c1'], columns: ['y'], to: ['A', 'a2'], refColumns: ['id'] },
      ],
    );
    const out = D.layout(m, 'all', measure, { group: true });
    const lanes = Object.values(out.routes).filter((r) => r.length === 2 && r[0]!.y === r[1]!.y).map((r) => r[0]!.y);
    assert.equal(new Set(lanes).size, lanes.length, `pistas repetidas: ${lanes}`);
  });

  it('o recorte da cena e o SVG incluem as pistas (nada fica cortado)', () => {
    const m = model();
    const out = D.layout(m, 'all', measure, { group: true });
    const scene = D.buildScene(m, out.boxes, 'all', false, undefined, out.routes, undefined, out.groups);
    assert.ok(scene.points.length >= 2);
    const without = D.sceneBounds(out.boxes, scene.groups);
    const withPts = D.sceneBounds(out.boxes, scene.groups, scene.points);
    assert.ok(withPts.h > without.h || withPts.y < without.y, 'a pista aumenta o recorte');
    const svg = D.svgDocument(scene);
    const height = Number(/ height="(\d+)"/.exec(svg)![1]);
    assert.ok(height >= withPts.h, 'o SVG tem a altura do recorte com as pistas');
  });

  it('arrastar uma ponta invalida a rota (routeFor), e o fio volta a ser direto', () => {
    const m = model();
    const out = D.layout(m, 'all', measure, { group: true });
    const f3 = m.relations.find((r) => r.name === 'f3')!;
    const R = E as unknown as { routeFor(rel: unknown, routes: unknown, moved?: Set<string>): Pt[] | undefined };
    assert.ok(R.routeFor(f3, out.routes, new Set()));
    assert.equal(R.routeFor(f3, out.routes, new Set([f3.from])), undefined);
  });
});

describe('foco na vizinhança', () => {
  const F = E as unknown as { focusSet(m: ErdModel, seeds: string[], depth: number | undefined, dir: 'both' | 'out' | 'in'): { keys: Set<string>; dist: Map<string, number> } };
  /** pais ← filho ← neto, mais irmão do filho e uma tabela solta; ciclo x ↔ y separado. */
  const chain = () =>
    buildErdModel(
      'f',
      ['avo', 'pai', 'filho', 'neto', 'tio', 'solta', 'x', 'y'].map((n) => table(n, [col('id', 'int', { primaryKey: true }), col('r')])),
      [fk('pai', ['r'], 'avo'), fk('filho', ['r'], 'pai'), fk('neto', ['r'], 'filho'), fk('tio', ['r'], 'avo'), fk('x', ['r'], 'y'), fk('y', ['r'], 'x')],
    );
  const names = (r: { keys: Set<string> }) => [...r.keys].map((k) => k.split('␟')[1]).sort();
  const k = (n: string) => key(n);

  it('profundidade 0 é só a semente; 1 traz vizinhos diretos nos dois sentidos', () => {
    assert.deepEqual(names(F.focusSet(chain(), [k('filho')], 0, 'both')), ['filho']);
    assert.deepEqual(names(F.focusSet(chain(), [k('filho')], 1, 'both')), ['filho', 'neto', 'pai']);
  });

  it('níveis: 2 alcança o avô e, pelo avô, não volta ao tio (ainda); 3 alcança o tio', () => {
    assert.deepEqual(names(F.focusSet(chain(), [k('filho')], 2, 'both')), ['avo', 'filho', 'neto', 'pai']);
    assert.deepEqual(names(F.focusSet(chain(), [k('filho')], 3, 'both')), ['avo', 'filho', 'neto', 'pai', 'tio']);
    const d = F.focusSet(chain(), [k('filho')], 3, 'both').dist;
    assert.deepEqual([d.get(k('filho')), d.get(k('pai')), d.get(k('avo')), d.get(k('tio'))], [0, 1, 2, 3]);
  });

  it('sentido: "out" sobe só pelos pais (o que referencia); "in" desce só pelos filhos (quem referencia)', () => {
    assert.deepEqual(names(F.focusSet(chain(), [k('filho')], 9, 'out')), ['avo', 'filho', 'pai']);
    assert.deepEqual(names(F.focusSet(chain(), [k('filho')], 9, 'in')), ['filho', 'neto']);
    assert.deepEqual(names(F.focusSet(chain(), [k('avo')], 9, 'in')), ['avo', 'filho', 'neto', 'pai', 'tio']);
    assert.deepEqual(names(F.focusSet(chain(), [k('avo')], 1, 'in')), ['avo', 'pai', 'tio']);
  });

  it('várias sementes somam as vizinhanças; sem profundidade = todos os níveis; sementes inexistentes são ignoradas', () => {
    assert.deepEqual(names(F.focusSet(chain(), [k('neto'), k('tio')], 1, 'both')), ['avo', 'filho', 'neto', 'tio']);
    assert.deepEqual(names(F.focusSet(chain(), [k('neto')], undefined, 'both')), ['avo', 'filho', 'neto', 'pai', 'tio']);
    assert.deepEqual(names(F.focusSet(chain(), ['nao existe', k('solta')], 5, 'both')), ['solta']);
    assert.deepEqual(names(F.focusSet(chain(), [], 5, 'both')), []);
  });

  it('ciclo e auto-relação não travam e não repetem tabelas', () => {
    assert.deepEqual(names(F.focusSet(chain(), [k('x')], 9, 'both')), ['x', 'y']);
    const self = buildErdModel('s', [table('arvore', [col('id', 'int', { primaryKey: true }), col('pai_id')])], [fk('arvore', ['pai_id'], 'arvore')]);
    assert.deepEqual(names(F.focusSet(self, [k('arvore')], 9, 'both')), ['arvore']);
  });
});
