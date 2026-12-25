// Gráficos dos notebooks, sem tela: a lógica (media/chartlogic.js: sugestão, troca de tipo, preparo dos dados e avisos, faixas do
// histograma, ciclos do Sankey, marcas do eixo de datas, a opção do ECharts) e o que vai para o arquivo (core/charts.ts, core/notebook.ts).
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { parseCharts } from '../src/core/charts';
import { parseNotebook, serializeNotebook, type NotebookFile } from '../src/core/notebook';

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const L = createRequire(import.meta.url)('../media/chartlogic.js') as Any;

const res = (cols: [string, string][], rows: unknown[][], over = {}) => ({ columns: cols.map(([name, type]) => ({ name, type })), rows, truncated: false, ...over });
const vendas = res([['mes', 'text'], ['uf', 'text'], ['total', 'numeric(10,2)']], [['2026-01', 'SP', '10.50'], ['2026-01', 'RJ', '7'], ['2026-02', 'SP', '12'], ['2026-02', 'RJ', null]]);
const prep = (type: string, fields: object, result: object, options = {}) => L.prepare({ id: 'a', type, fields, options }, result);
const theme = { dark: true, ink: '#ccc', muted: '#999', grid: '#333', axis: '#555', surface: '#1f1f1f', panel: '#222', font: 'x', fontSize: 12 };
const optionOf = (type: string, fields: object, result: object, options = {}) => {
  const model = prep(type, fields, result, options);
  assert.equal(model.ok, true, model.message);
  return L.buildOption(model, { type, fields, options }, theme, { tip: (x: unknown) => x, width: 800, height: 320 });
};

describe('valores', () => {
  it('número: decimal e inteiro grande chegam como texto; o resto não é número', () => {
    assert.deepEqual(['10.50', ' -3 ', 7, '1e3', '.5'].map(L.numberOf), [10.5, -3, 7, 1000, 0.5]);
    assert.deepEqual(['', 'abc', null, undefined, true, '1,5', '12a', NaN, {}].map(L.numberOf), Array(9).fill(null));
  });
  it('data: como o banco escreve, sem converter o fuso; código parecido com data não passa', () => {
    assert.equal(L.timeOf('2026-12-24'), Date.UTC(2026, 11, 24));
    assert.equal(L.timeOf('2026-12'), Date.UTC(2026, 11, 1));
    for (const s of ['2026-12-24 10:30:15', '2026-12-24T10:30:15Z', '2026-12-24 10:30:15-03', '2026-12-24 10:30:15.000 +00:00']) assert.equal(L.timeOf(s), Date.UTC(2026, 11, 24, 10, 30, 15), s);
    assert.deepEqual(['2026-13', '2026', '2026-1-2', '12/24/2026', '2026-12-24x', 20261224].map(L.timeOf), Array(6).fill(null));
  });
  it('colunas: número pelo tipo, pela falta dele (expressão do SQLite) ou só de texto com números (serve, mas não é a primeira escolha)', () => {
    const c = L.describeColumns(res([['a', 'integer'], ['b', ''], ['c', 'text'], ['d', 'date'], ['e', 'text']], [[1, 2.5, '01310', '2026-01-01', 'x'], [2, 3, '20000', '2026-01-02', 'y']]));
    assert.deepEqual(c.map((x: Any) => [x.kind, x.numeric]), [['number', true], ['number', true], ['text', true], ['time', false], ['text', false]]);
  });
});

describe('sugestão inicial', () => {
  const type = (cols: [string, string][], rows: unknown[][]) => L.suggestType(res(cols, rows));
  it('o tipo segue o formato do resultado', () => {
    assert.equal(type([['total', 'int']], [[1]]), 'kpi');
    assert.equal(type([['dia', 'date'], ['total', 'int']], [['2026-01-01', 1], ['2026-01-02', 2]]), 'line');
    assert.equal(type([['uf', 'text'], ['total', 'int']], [['SP', 1], ['RJ', 2]]), 'bar');
    assert.equal(type([['a', 'int'], ['b', 'int']], [[1, 1], [2, 2]]), 'scatter');
    assert.equal(type([['a', 'int']], [[1], [2]]), 'histogram');
    assert.equal(type([['a', 'text']], [['x'], ['y']]), 'bar');
  });
  it('os campos: X repetido com outra coluna de texto vira legenda; a chave (id) não é a medida', () => {
    assert.deepEqual(L.suggestFields('line', vendas), { x: 'mes', y: ['total'], series: 'uf' });
    assert.deepEqual(L.suggestFields('bar', res([['id', 'int'], ['cliente_id', 'int'], ['nome', 'text'], ['saldo', 'int']], [[1, 9, 'Ana', 5], [2, 8, 'Bia', 6]])), { x: 'nome', y: ['saldo'] });
    assert.deepEqual(L.suggestFields('sankey', res([['de', 'text'], ['para', 'text'], ['n', 'int']], [['a', 'b', 1]])), { source: 'de', target: 'para', value: 'n' });
    const s = L.suggest(vendas);
    assert.deepEqual([s.type, /^[a-z0-9]{8}$/.test(s.id)], ['line', true]);
  });
  it('trocar de tipo leva os campos equivalentes, o título e a formatação; o que não serve no tipo novo fica', () => {
    const bar = { id: 'a', type: 'bar', title: 'Vendas', fields: { x: 'uf', y: ['total'] }, options: { stacked: true, prefix: 'R$ ' } };
    assert.deepEqual(L.convert(bar, 'donut', vendas), { id: 'a', type: 'donut', title: 'Vendas', fields: { category: 'uf', value: 'total' }, options: { prefix: 'R$ ' } });
    assert.deepEqual(L.convert(bar, 'sankey', vendas).fields, { source: 'uf', value: 'total' }, 'sem outra coluna de texto, o destino fica para a pessoa escolher');
    // dispersão: o X de texto não serve
    assert.deepEqual(L.convert(bar, 'scatter', vendas).fields, { x: 'mes', y: 'total' });
    assert.equal(L.convert(bar, 'bar', vendas), bar);
  });
  it('as listas de colunas: campo de número só oferece números, e o que já estava escolhido continua à vista', () => {
    assert.deepEqual(L.choicesFor({ number: true }, vendas, ['sumiu']), ['total', 'sumiu']);
    assert.deepEqual(L.choicesFor({}, vendas), ['mes', 'uf', 'total']);
    assert.deepEqual(L.choicesFor({ scale: true }, vendas), ['mes', 'total']);
  });
});

describe('preparo dos dados', () => {
  it('diz o que falta: campo sem coluna, coluna que saiu da consulta, consulta vazia, tipo desconhecido', () => {
    assert.match(prep('bar', { x: 'mes' }, vendas).message, /Choose a column for: Y axis/);
    assert.match(prep('bar', { x: 'mes', y: ['valor'] }, vendas).message, /no longer has the column valor/);
    assert.match(prep('bar', { x: 'mes', y: ['valor'], series: 'loja' }, vendas).message, /no longer has the columns valor, loja/);
    assert.match(prep('bar', { x: 'mes', y: ['total'] }, { ...vendas, rows: [] }).message, /no rows/);
    assert.match(prep('radar', {}, vendas).message, /does not know the chart type "radar"/);
    assert.match(prep('bar', { x: 'mes', y: ['uf'] }, vendas).message, /uf has no numbers/);
  });
  it('a coluna é achada também com outra caixa (o banco pode mudar MES por mes)', () => {
    assert.equal(prep('bar', { x: 'MES', y: ['Total'], series: 'uf' }, vendas).ok, true);
  });
  it('com legenda: uma série por valor, alinhada às categorias; NULL fica vazio', () => {
    const m = prep('bar', { x: 'mes', y: ['total'], series: 'uf' }, vendas);
    assert.deepEqual(m.categories, ['2026-01', '2026-02']);
    assert.deepEqual(m.series.map((s: Any) => [s.name, s.data.map((d: Any) => d && d.v)]), [['SP', [10.5, 12]], ['RJ', [7, null]]]);
    assert.deepEqual(m.notices, []);
  });
  it('várias colunas de Y: uma série por coluna (e por legenda, se houver)', () => {
    const r = res([['m', 'text'], ['uf', 'text'], ['a', 'int'], ['b', 'int']], [['x', 'SP', 1, 2], ['x', 'RJ', 3, 4]]);
    assert.deepEqual(prep('bar', { x: 'm', y: ['a', 'b'] }, r).series.map((s: Any) => s.name), ['a', 'b']);
    assert.deepEqual(prep('bar', { x: 'm', y: ['a', 'b'], series: 'uf' }, r).series.map((s: Any) => s.name), ['SP · a', 'SP · b', 'RJ · a', 'RJ · b']);
  });
  it('X repetido não é somado: sem legenda, uma barra por linha e um aviso; com legenda, o aviso diz quantas ficaram de fora', () => {
    const m = prep('bar', { x: 'mes', y: ['total'] }, vendas);
    assert.equal(m.categories.length, 4);
    assert.match(m.notices[0], /mes has repeated values \(2026-01\): each row is drawn separately/);
    const twice = { ...vendas, rows: [...vendas.rows, ['2026-01', 'SP', '99']] };
    const s = prep('bar', { x: 'mes', y: ['total'], series: 'uf' }, twice);
    assert.equal(s.series[0].data[0].v, 10.5, 'vale a primeira');
    assert.match(s.notices[0], /^1 row repeats the same mes and legend \(2026-01\)/);
  });
  it('resultado cortado no limite: o gráfico avisa que é parcial', () => {
    assert.match(prep('bar', { x: 'mes', y: ['total'], series: 'uf' }, { ...vendas, truncated: true }).notices[0], /Partial chart: only the first 4 rows/);
  });
  it('valor que não é número fica de fora, com aviso', () => {
    const r = res([['x', 'text'], ['y', 'text']], [['a', '1'], ['b', 'n/d'], ['c', '3']]);
    const m = prep('bar', { x: 'x', y: ['y'] }, r);
    assert.deepEqual(m.series[0].data.map((d: Any) => d.v), [1, null, 3]);
    assert.match(m.notices[0], /^1 value of y is not a number/);
  });
  it('linha: eixo de datas ou de números com o valor de verdade; fora de ordem e sem X avisa', () => {
    const r = res([['dia', 'date'], ['v', 'int']], [['2026-01-02', 1], ['2026-01-01', 2], [null, 3]]);
    const m = prep('line', { x: 'dia', y: ['v'] }, r);
    assert.equal(m.axis, 'time');
    assert.deepEqual(m.span, [Date.UTC(2026, 0, 1), Date.UTC(2026, 0, 2)]);
    assert.deepEqual(m.notices.map((n: string) => n.slice(0, 24)), ['1 row without a value in', 'dia is out of order: add']);
    assert.equal(prep('line', { x: 'ano', y: ['v'] }, res([['ano', 'int'], ['v', 'int']], [[2025, 1], [2026, 2]])).axis, 'number');
    assert.equal(prep('line', { x: 'uf', y: ['total'] }, vendas).axis, 'category');
  });
  it('linha com eixo secundário: as séries dele são lidas à direita, cada eixo com a escala, o nome e o formato dele', () => {
    const r = res([['mes', 'text'], ['receita', 'numeric'], ['pedidos', 'int'], ['taxa', 'numeric']], [['jan', '120000.5', 300, '97.5'], ['fev', '180000', 320, '98.25'], ['mar', '150000', null, '99']]);
    const f = { x: 'mes', y: ['receita'], y2: ['taxa'] };
    const o = optionOf('line', f, r, { prefix: 'R$ ', suffix2: '%', decimals2: 1 });
    assert.deepEqual(o.series.map((s: Any) => [s.name, s.yAxisIndex]), [['receita', undefined], ['taxa', 1]]);
    const [left, right] = o.yAxis;
    assert.deepEqual([left.axisLabel.formatter(200000), right.axisLabel.formatter(98)], ['R$ 200K', '98%']);
    assert.deepEqual([left.position, right.position, right.splitLine.show, right.alignTicks], [undefined, 'right', false, true], 'um eixo só risca o fundo');
    assert.deepEqual([left.scale, right.scale], [false, true], 'cada um decide se começa no zero pelos valores dele');
    // o nome de cada eixo leva a cor da linha dele
    assert.deepEqual([left.name, right.name], ['{k|━} receita', 'taxa {k|━}']);
    assert.deepEqual([left, right].map((a) => a.nameTextStyle.rich.k.color), o.series.map((s: Any) => s.lineStyle.color));
    assert.deepEqual(['receita', 'taxa'].map(o.legend.formatter), ['receita', 'taxa (right)']);
    const tip = o.tooltip.formatter(o.series.map((s: Any) => ({ data: s.data[0], dataIndex: 0, seriesName: s.name, color: '#000' })));
    assert.deepEqual(tip.rows.map((x: Any) => x.value), ['R$ 120,000.5', '97.5%']);
    assert.equal(o.series[1].label.formatter({ data: o.series[1].data[1], seriesName: 'taxa' }), '98.3%');
    // sem ele, nada muda; numa barra, ele não existe
    assert.equal(Array.isArray(optionOf('line', { x: 'mes', y: ['receita'] }, r).yAxis), false);
    assert.deepEqual(prep('bar', f, r).series.map((s: Any) => s.name), ['receita']);
  });
  it('eixo secundário com várias colunas, com legenda, com a mesma coluna nos dois, e com uma coluna que não existe mais', () => {
    const r = res([['mes', 'text'], ['uf', 'text'], ['receita', 'int'], ['pedidos', 'int']], [['jan', 'SP', 10, 1], ['jan', 'RJ', 20, 2], ['fev', 'SP', 30, 3]]);
    const o = optionOf('line', { x: 'mes', y: ['receita'], y2: ['pedidos'], series: 'uf' }, r);
    assert.deepEqual(o.series.map((s: Any) => [s.name, s.yAxisIndex ?? 0]), [['SP · receita', 0], ['SP · pedidos', 1], ['RJ · receita', 0], ['RJ · pedidos', 1]]);
    assert.deepEqual(o.yAxis.map((a: Any) => a.name), ['receita', 'pedidos'], 'duas linhas em cada eixo: o nome vai sem cor');
    assert.equal(o.series[3].data[1].v, null);
    const both = prep('line', { x: 'mes', y: ['receita', 'pedidos'], y2: ['pedidos'] }, res([['mes', 'text'], ['receita', 'int'], ['pedidos', 'int']], [['jan', 1, 2]]));
    assert.deepEqual(both.series.map((s: Any) => [s.name, !!s.right]), [['receita', false], ['pedidos', false]]);
    assert.equal(both.dual, undefined);
    assert.match(prep('line', { x: 'mes', y: ['receita'], y2: ['sumiu'] }, r).message, /no longer has the column sumiu/);
    assert.match(prep('line', { x: 'mes', y2: ['receita'] }, r).message, /Choose a column for: Y axis/);
    // o tipo novo não tem o eixo: ele e o formato dele ficam para trás, e o arquivo guarda os dois na linha
    const config = { id: 'a', type: 'line', fields: { x: 'mes', y: ['receita'], y2: ['pedidos'] }, options: { prefix: 'R$ ', suffix2: ' un', decimals2: 0 } };
    assert.deepEqual(L.convert(config, 'bar', r), { id: 'a', type: 'bar', fields: { x: 'mes', y: ['receita'], series: 'uf' }, options: { prefix: 'R$ ' } });
    assert.deepEqual(parseCharts([config]), [config]);
  });
  it('datas à meia-noite perdem a hora no rótulo', () => {
    const r = res([['d', 'timestamp'], ['v', 'int']], [['2026-01-01 00:00:00', 1], ['2026-01-02 00:00:00', 2]]);
    assert.deepEqual(prep('bar', { x: 'd', y: ['v'] }, r).categories, ['2026-01-01', '2026-01-02']);
  });
  it('muitas séries: até 60 desenhadas, cada uma com uma cor só dela; acima disso há um aviso', () => {
    const many = (n: number) => res([['x', 'text'], ['s', 'text'], ['v', 'int']], Array.from({ length: n }, (_, i) => ['a', 's' + i, i]));
    const f = { x: 'x', y: ['v'], series: 's' };
    assert.deepEqual(prep('bar', f, many(60)).notices, []);
    const m = prep('bar', f, many(70));
    assert.equal(m.series.length, 60);
    assert.match(m.notices[0], /first 60 of 70 legend values/);
    const colors = optionOf('bar', f, many(60)).series.map((s: Any) => s.itemStyle.color);
    assert.equal(new Set(colors).size, 60, 'nenhuma cor repetida');
  });
  it('as 60 cores de cada tema: se distinguem umas das outras e do cinza, e aparecem no fundo', () => {
    const lin = (h: string) => [1, 3, 5].map((i) => { const c = parseInt(h.slice(i, i + 2), 16) / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }) as [number, number, number];
    const lab = (h: string) => {
      const [r, g, b] = lin(h);
      const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b), s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
      return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
    };
    const far = (a: string, b: string) => { const [p, q] = [lab(a), lab(b)]; return 100 * Math.hypot(p[0]! - q[0]!, p[1]! - q[1]!, p[2]! - q[2]!); };
    const lum = (h: string) => { const [r, g, b] = lin(h); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    for (const [dark, surface] of [[false, '#ffffff'], [true, '#1f1f1f']] as const) {
      const colors = Array.from({ length: 60 }, (_, i) => L.colorAt({ dark }, i) as string);
      colors.forEach((c, i) => {
        for (const o of [...colors.slice(0, i), '#8c8c8c']) assert.ok(far(c, o) > 5, `${c} e ${o} são parecidas demais`);
        const [hi, lo] = [lum(c), lum(surface)].sort((a, b) => b - a) as [number, number];
        if (i >= 8) assert.ok((hi + 0.05) / (lo + 0.05) >= 2.95, `${c} some no fundo ${surface}`);
      });
    }
  });
  it('muitas séries: o balão mostra as maiores; uma série de um dia só aparece como ponto', () => {
    const days = Array.from({ length: 50 }, (_, i) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10));
    const rows = [...days.map((d) => [d, 'todo dia', 1]), ...Array.from({ length: 30 }, (_, i) => [days[0], 'só um ' + i, 100 + i])].sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    const o = optionOf('line', { x: 'd', y: ['v'], series: 's' }, res([['d', 'date'], ['s', 'text'], ['v', 'int']], rows));
    assert.deepEqual([o.series[0].showSymbol, o.series[1].showSymbol], [false, true]);
    const tip = o.tooltip.formatter(o.series.map((s: Any) => ({ data: s.data[0], seriesName: s.name, color: '#000' })));
    assert.deepEqual([tip.rows.length, tip.rows[0].name, tip.rows[13].name, tip.more], [14, 'só um 29', 'só um 16', '17 more']);
  });
  it('dispersão: linhas sem número ficam de fora; tamanho pela coluna', () => {
    const r = res([['a', 'int'], ['b', 'int'], ['g', 'text'], ['z', 'int']], [[1, 2, 'x', 10], [null, 3, 'x', 5], [4, 5, 'y', 40]]);
    const m = prep('scatter', { x: 'a', y: 'b', series: 'g', size: 'z' }, r);
    assert.deepEqual([m.total, m.maxSize, m.series.map((s: Any) => s.name)], [2, 40, ['x', 'y']]);
    assert.match(m.notices[0], /^1 row without a number/);
    const o = optionOf('scatter', { x: 'a', y: 'b', series: 'g', size: 'z' }, r);
    assert.deepEqual(o.series.map((s: Any) => s.symbol), ['circle', 'rect'], 'a forma também separa as séries');
    const size = (z: number) => o.series[0].symbolSize(null, { data: { z } });
    assert.ok(size(40) > size(10) && size(0) >= 6);
  });
  it('KPI: primeira linha, variação com o sinal certo, e "quanto menor, melhor"', () => {
    const r = res([['atual', 'numeric'], ['antes', 'numeric']], [['120', '100'], ['1', '1']]);
    const m = prep('kpi', { value: 'atual', compare: 'antes' }, r);
    assert.deepEqual([m.v, m.delta.text, m.delta.tone, m.delta.arrow], [120, '+20%', 'good', '▲']);
    assert.match(m.notices[0], /first of 2 rows/);
    assert.equal(prep('kpi', { value: 'atual', compare: 'antes' }, r, { lowerIsBetter: true }).delta.tone, 'bad');
    assert.equal(prep('kpi', { value: 'atual', compare: 'antes' }, res([['atual', 'int'], ['antes', 'int']], [[5, 0]])).delta, undefined, 'sem base de comparação não há porcentagem');
    assert.equal(prep('kpi', { value: 's' }, res([['s', 'text']], [['ok']])).raw, 'ok');
  });
  it('rosca: da 8ª fatia em diante vira "Outros" (as menores, na ordem da consulta); negativo fica de fora', () => {
    const r = res([['c', 'text'], ['v', 'int']], [...Array.from({ length: 10 }, (_, i) => ['c' + i, i + 1]), ['neg', -5]]);
    const m = prep('donut', { category: 'c', value: 'v' }, r);
    assert.deepEqual(m.items.map((i: Any) => i.name), ['c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9', 'Others (3)']);
    assert.deepEqual([m.items.at(-1).v, m.total], [6, 55]);
    assert.match(m.notices[0], /^1 negative value/);
    assert.match(prep('donut', { category: 'c', value: 'v' }, res([['c', 'text'], ['v', 'int']], [['a', 0]])).message, /zero/);
    assert.match(prep('donut', { category: 'c', value: 'v' }, res([['c', 'text'], ['v', 'int']], [['a', -1]])).message, /negative/);
  });
  it('sankey: ciclo não dá para desenhar, e a mensagem mostra qual', () => {
    const f = { source: 'a', target: 'b', value: 'n' };
    const r = (rows: unknown[][]) => res([['a', 'text'], ['b', 'text'], ['n', 'int']], rows);
    assert.match(prep('sankey', f, r([['Home', 'Produto', 1], ['Produto', 'Carrinho', 1], ['Carrinho', 'Home', 1]])).message, /Home → Produto → Carrinho → Home/);
    assert.match(prep('sankey', f, r([['Home', 'Home', 1]])).message, /Home → Home/);
    const ok = prep('sankey', f, r([['A', 'B', 2], ['A', 'C', 1], ['B', 'C', 2], ['C', 'D', 0]]));
    assert.deepEqual([ok.nodes.map((n: Any) => [n.name, n.end]), ok.links.length], [[['A', false], ['B', false], ['C', true]], 3]);
    assert.match(ok.notices[0], /^1 row without a value greater than zero/);
    // a altura pedida acompanha a coluna mais cheia (aqui, 50 destinos), e o espaço entre os itens cabe na altura que houver
    const wide = (n: number) => r(Array.from({ length: n }, (_, i) => ['Evento ' + (i % 3), 'Item ' + i, i + 1]));
    const [small, big, huge] = [prep('sankey', f, wide(5)), prep('sankey', f, wide(50)), prep('sankey', f, wide(300))];
    assert.deepEqual([small.most, big.most, huge.most], [5, 50, 300]);
    assert.ok(small.tall < 328 && big.tall > 49 * 16 + 24 && huge.tall === 2000);
    assert.deepEqual([big.notices, huge.notices.length], [[], 1]);
    assert.match(huge.notices[0], /no room for all 300 names/);
    for (const [m, height] of [[big, big.tall], [big, 328], [huge, 2000], [huge, 150]] as [Any, number][]) {
      const s = L.buildOption(m, { type: 'sankey', fields: f }, theme, { tip: (x: Any) => x, width: 800, height }).series[0];
      assert.ok(s.nodeGap * (m.most - 1) < height - s.top - s.bottom, `${m.most} itens em ${height}px passam do fim`);
    }
    // colunas do meio: conta por nível, e quem não segue adiante fica na última
    assert.equal(prep('sankey', f, r([['A', 'M1', 1], ['A', 'M2', 1], ['A', 'F1', 1], ['M1', 'F2', 1], ['M2', 'F3', 1]])).most, 3);
    // muitas ligações em cadeia: sem estourar a pilha
    assert.equal(L.findLoop(Array.from({ length: 20000 }, (_, i) => ({ source: 'n' + i, target: 'n' + (i + 1) }))), null);
  });
});

describe('histograma', () => {
  const total = (b: Any[]) => b.reduce((a, x) => a + x.count, 0);
  it('as faixas cobrem todos os valores, com limites redondos', () => {
    const values = Array.from({ length: 500 }, (_, i) => 3.7 + (i % 97) * 1.03);
    const b = L.histogramBins(values, 0);
    assert.equal(total(b), 500);
    assert.ok(b[0].from <= 3.7 && b.at(-1).to >= Math.max(...values));
    assert.ok(b.every((x: Any, i: number) => i === 0 || x.from === b[i - 1].to), 'sem buracos');
    assert.equal(b[0].from % 1, 0);
  });
  it('a quantidade pedida; um valor só; inteiros próximos (uma faixa por inteiro)', () => {
    const b = L.histogramBins([0, 1, 2, 3, 10], 5);
    assert.deepEqual([b.length, b[0].from, b.at(-1).to, total(b)], [5, 0, 10, 5]);
    assert.deepEqual(L.histogramBins([7, 7, 7], 0), [{ from: 7, to: 7, count: 3 }]);
    const notas = L.histogramBins([1, 2, 2, 3, 3, 3, 4, 5, 5], 0);
    assert.deepEqual(notas.map((x: Any) => [x.from, x.count, x.single]), [[1, 1, true], [2, 2, true], [3, 3, true], [4, 1, true], [5, 2, true]]);
  });
});

describe('eixo de datas', () => {
  const ticks = (a: string, b: string, n = 8) => { const r = L.timeTicks(L.timeOf(a), L.timeOf(b), n); return r.values.map((v: number) => r.labels.get(v).replace('\n', '/')); };
  it('marcas em datas redondas, com o ano quando muda', () => {
    assert.deepEqual(ticks('2025-11-20', '2026-02-10'), ['Nov 24/2025', 'Dec 8', 'Dec 22', 'Jan 5/2026', 'Jan 19', 'Feb 2']);
    assert.deepEqual(ticks('2026-01', '2026-06', 6), ['Jan/2026', 'Feb', 'Mar', 'Apr', 'May', 'Jun']);
    assert.deepEqual(ticks('2019-05-03', '2026-02-01'), ['2020', '2021', '2022', '2023', '2024', '2025', '2026']);
    assert.deepEqual(ticks('2026-12-24 10:00', '2026-12-24 13:00', 4), ['10:00/Dec 24 2026', '11:00', '12:00', '13:00']);
    assert.deepEqual(ticks('2026-01-05', '2026-01-05'), ['Jan 5/2026'], 'uma data só');
  });
  it('nunca mais finas que os dados: por mês, por ano, por semana (no dia da semana deles), por dia', () => {
    const axis = (dates: string[], width = 1500) => {
      const m = L.prepare({ id: 'g', type: 'line', fields: { x: 'd', y: ['v'] } }, res([['d', 'date'], ['v', 'int']], dates.map((d, i) => [d, i])));
      const a = L.timeAxis(m.span[0], m.span[1], width, m.grain);
      return a.axisLabel.customValues.map((v: number) => a.axisLabel.formatter(v).replace('\n', '/'));
    };
    assert.deepEqual(axis(['2026-07-01', '2026-08-01', '2026-10-01']), ['Jul/2026', 'Aug', 'Sep', 'Oct']);
    assert.deepEqual(axis(['2024-01-01', '2025-01-01', '2026-01-01']), ['2024', '2025', '2026']);
    assert.deepEqual(axis(['2026-12-06', '2026-12-13', '2026-12-20']), ['Dec 6/2026', 'Dec 13', 'Dec 20'], 'domingos');
    assert.deepEqual(axis(['2026-12-22', '2026-12-23', '2026-12-24']), ['Dec 22/2026', 'Dec 23', 'Dec 24']);
    assert.deepEqual(axis(['2026-12-24 00:00', '2026-12-24 12:00'], 360), ['Dec 24/2026', '03:00', '06:00', '09:00', '12:00'], 'com hora');
    assert.equal(axis(['2026-01-01', '2026-12-01'], 500).length, 6, 'espaço para poucas: de dois em dois meses');
  });
});

describe('opção do ECharts', () => {
  it('formatação: casas do banco, prefixo, casas escolhidas; o eixo tem um estilo só', () => {
    const f = L.formatOf({ prefix: 'R$ ' });
    assert.deepEqual([f.full(10.5, '10.50'), f.full(1234, 1234), f.full(null, null)], ['R$ 10.50', 'R$ 1,234', 'NULL']);
    assert.equal(L.formatOf({ decimals: 1, suffix: '%' }).full(12.345, '12.345'), '12.3%');
    assert.deepEqual([0, 9000, 12000].map(L.formatOf({}).axis([0, 12000])), ['0', '9K', '12K']);
    assert.deepEqual([0, 9000].map(L.formatOf({}).axis([0, 9000])), ['0', '9,000']);
  });
  it('barras: empilhadas, horizontais, arredondadas só na ponta (embaixo, se negativo)', () => {
    const f = { x: 'mes', y: ['total'], series: 'uf' };
    const o = optionOf('bar', f, vendas, { stacked: true, horizontal: true });
    assert.deepEqual([o.xAxis.type, o.yAxis.type, o.yAxis.inverse, o.series.map((s: Any) => s.stack)], ['value', 'category', true, ['all', 'all']]);
    assert.equal(o.dataZoom[0].zoomLock, true, 'a roda do mouse não é do ECharts');
    const neg = optionOf('bar', { x: 'x', y: ['v'] }, res([['x', 'text'], ['v', 'int']], [['a', 5], ['b', -5]]));
    assert.deepEqual([neg.series[0].itemStyle.borderRadius, neg.series[0].data[1].itemStyle.borderRadius], [[4, 4, 0, 0], [0, 0, 4, 4]]);
    assert.equal(neg.legend.show, false, 'uma série só não tem legenda');
    assert.equal(o.legend.show, true);
  });
  it('balão: mostra o valor com as casas do banco e corta a lista comprida', () => {
    const o = optionOf('bar', { x: 'mes', y: ['total'], series: 'uf' }, vendas);
    const params = o.series.map((s: Any, i: number) => ({ dataIndex: 0, data: s.data[0], color: 'c' + i, seriesName: s.name }));
    assert.deepEqual(o.tooltip.formatter(params), { title: '2026-01', rows: [{ color: 'c0', name: 'SP', value: '10.50' }, { color: 'c1', name: 'RJ', value: '7' }] });
    const many = o.tooltip.formatter(Array.from({ length: 20 }, () => params[0]));
    assert.deepEqual([many.rows.length, many.more], [14, '6 more']);
  });
  it('Ctrl+roda: aproxima e afasta com o ponto sob o mouse parado, sem passar das pontas', () => {
    const z = [{ type: 'inside', xAxisIndex: 0, start: 0, end: 100 }, { type: 'slider', xAxisIndex: 0, start: 0, end: 100 }];
    assert.deepEqual(L.wheelZoom(z, { x: 0.5, y: 0 }, true), [{ dataZoomIndex: 0, start: 10, end: 90 }]);
    assert.deepEqual(L.wheelZoom(z, { x: 0, y: 0 }, true), [{ dataZoomIndex: 0, start: 0, end: 80 }]);
    assert.deepEqual(L.wheelZoom([{ type: 'inside', xAxisIndex: 0, start: 10, end: 90 }], { x: 0.5, y: 0 }, false), [{ dataZoomIndex: 0, start: 0, end: 100 }]);
    assert.deepEqual(L.wheelZoom([{ type: 'inside', yAxisIndex: 0, start: 0, end: 100 }], { x: 0, y: 0 }, true, true), [{ dataZoomIndex: 0, start: 20, end: 100 }], 'dispersão: em cima é o fim do eixo');
    assert.deepEqual(L.wheelZoom([{ type: 'inside', xAxisIndex: 0, start: 50, end: 50.05 }], { x: 0.5, y: 0 }, true), []);
  });
  it('linha com valores altos e próximos não começa no zero; barra sempre começa', () => {
    const r = res([['x', 'int'], ['v', 'int']], [[1, 1000], [2, 1010]]);
    assert.equal(optionOf('line', { x: 'x', y: ['v'] }, r).yAxis.scale, true);
    assert.equal(optionOf('bar', { x: 'x', y: ['v'] }, r).yAxis.scale, false);
  });
});

describe('arquivo .dbnb com gráficos', () => {
  const chart = { id: 'g1', type: 'bar', title: 'Vendas', fields: { x: 'mes', y: ['total'] }, options: { stacked: true } };
  it('só o que tem a forma certa entra: opções no padrão somem, tipo desconhecido é preservado, id repetido não', () => {
    assert.deepEqual(parseCharts([{ ...chart, title: ' Vendas ', options: { stacked: true, labels: false, prefix: '', decimals: 0, x: null }, fields: { x: 'mes', y: ['total', 3, ''], size: '' }, lixo: 1 }]), [{ ...chart, options: { stacked: true, decimals: 0 } }]);
    assert.deepEqual(parseCharts([chart, { ...chart, type: 'line' }, { id: 'x y', type: 'bar' }, null, 'a', { id: 'g2', type: 'radar', fields: {} }]).map((c) => c.id + c.type), ['g1bar', 'g2radar']);
    assert.deepEqual(parseCharts({ a: 1 }), []);
    assert.deepEqual(parseCharts([{ id: 'p', type: 'bar', fields: JSON.parse('{"__proto__":"x","x":"mes"}') }])[0]!.fields, { x: 'mes' });
  });
  it('célula com gráfico: versão 3, com o id, e volta igual; sem gráfico o arquivo continua como era', () => {
    const file: NotebookFile = { cells: [{ type: 'code', language: 'sql', id: 'c1', source: 'select 1', charts: [chart] }, { type: 'markdown', language: 'markdown', source: 'oi' }] };
    const text = serializeNotebook(file);
    assert.equal(JSON.parse(text).dbaser, 3);
    assert.deepEqual(parseNotebook(text), file);
    assert.equal(serializeNotebook(parseNotebook(text)), text);
    assert.equal(JSON.parse(serializeNotebook({ cells: [{ type: 'code', language: 'sql', source: 'select 1' }] })).dbaser, 1);
    assert.equal(JSON.parse(serializeNotebook({ cells: [{ type: 'code', language: 'sql', name: 'a', source: 'select 1' }] })).dbaser, 2);
  });
  it('id repetido (célula copiada à mão no arquivo): fica o da primeira', () => {
    const f = parseNotebook(JSON.stringify({ dbaser: 3, cells: [{ type: 'code', id: 'c1', source: 'a' }, { type: 'code', id: 'c1', source: 'b' }, { type: 'markdown', id: 'm1', source: 'c' }] }));
    assert.deepEqual(f.cells.map((c) => c.id), ['c1', undefined, 'm1']);
  });
});
