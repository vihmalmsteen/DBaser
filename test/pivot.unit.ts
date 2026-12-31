// Tabela dinâmica, sem tela (media/pivotlogic.js, por media/chartlogic.js): as contas de cada célula e dos totais, a ordem dos rótulos, o
// destaque (degradê e regras), o texto para a planilha, o resultado cortado e o que vai para o arquivo (core/charts.ts).
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { parseCharts, wantsAllRows } from '../src/core/charts';
import { parseNotebook, serializeNotebook, type NotebookFile } from '../src/core/notebook';

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const require = createRequire(import.meta.url);
const L = require('../media/chartlogic.js') as Any;
const P = require('../media/pivotlogic.js') as Any;
const M = require('../media/maplogic.js') as Any;
const I18n = require('../media/i18n.js') as Any;

const res = (cols: [string, string][], rows: unknown[][], over = {}) => ({ columns: cols.map(([name, type]) => ({ name, type })), rows, truncated: false, ...over });
const vendas = res([['uf', 'text'], ['mes', 'text'], ['total', 'numeric(10,2)'], ['qtd', 'int']], [
  ['SP', 'jan', '10.50', 1], ['SP', 'fev', '0.10', 2], ['SP', 'fev', '0.20', 4], ['RJ', 'jan', '7.00', 1], ['RJ', 'fev', null, 1], ['RJ', 'mar', '3.00', 9],
]);
const config = (over: Any = {}) => ({ id: 'a', type: 'pivot', fields: { rows: ['uf'], columns: 'mes', values: ['total'] }, ...over });
const pivot = (result: Any, over: Any = {}, env: Any = undefined) => { const m = L.prepare(config(over), result, env); assert.equal(m.ok, true, m.message); return m; };
/** A tabela como se lê: os rótulos e os números formatados. */
const seen = (m: Any, rows = m.rows) => rows.map((r: Any) => [...r.labels, ...r.v.map((v: Any, i: number) => (v === null ? '' : m.measures[i % m.measures.length].format.full(v, String(v))))]);
const rowsOf = (m: Any) => m.rows.map((r: Any) => r.labels.join('/'));
const colsOf = (m: Any) => m.cols.map((c: Any) => c.label);
/** Um resultado de uma coluna de rótulos, para ver a ordem deles. */
const order = (labels: unknown[], type = 'text') => rowsOf(pivot(res([['x', type], ['n', 'int']], labels.map((l) => [l, 1])), { fields: { rows: ['x'], values: ['n'] } }));

describe('contas', () => {
  it('soma por linha e coluna, com os totais; sem linha ou só com NULL, a célula fica vazia', () => {
    const m = pivot(vendas);
    assert.deepEqual(colsOf(m), ['jan', 'fev', 'mar']);
    assert.deepEqual(m.rows.map((r: Any) => [r.labels, r.v, r.tv]), [[['SP'], [10.5, 0.3, null], [10.8]], [['RJ'], [7, null, 3], [10]]]);
    assert.deepEqual(m.cols.map((c: Any) => c.v[0]), [17.5, 0.3, 3]);
    assert.deepEqual([m.total.v, m.total.n], [[20.8], [5]]);
    assert.deepEqual(m.rows[0].n, [1, 2, 0], 'de quantas linhas saiu cada número');
    assert.deepEqual(seen(m)[0], ['SP', '10.50', '0.30', ''], 'as casas do banco, iguais na coluna toda');
  });
  it('a média do total é a das linhas, e não a média das médias; contagem, mínimo e máximo também saem das linhas', () => {
    const r = res([['g', 'text'], ['v', 'int']], [['a', 1], ['b', 10], ['b', 20], ['b', 30], ['b', null]]);
    const of = (calc: string) => { const m = pivot(r, { fields: { rows: ['g'], values: ['v'] }, measures: [{ column: 'v', calc }] }); return [m.rows.map((x: Any) => x.v[0]), m.total.v[0], m.measures[0].label]; };
    assert.deepEqual(of('avg'), [[1, 20], 15.25, 'v (average)']);
    assert.deepEqual(of('count'), [[1, 3], 4, 'v (count)']);
    assert.deepEqual(of('min'), [[1, 10], 1, 'v (minimum)']);
    assert.deepEqual(of('max'), [[1, 30], 30, 'v (maximum)']);
    assert.deepEqual(of('sum'), [[1, 60], 61, 'v']);
  });
  it('a mesma coluna duas vezes, cada uma com o seu cálculo; o ajuste segue a coluna mesmo se a lista de ajustes estiver em outra ordem', () => {
    const m = pivot(vendas, { fields: { rows: ['uf'], values: ['qtd', 'total', 'qtd'] }, measures: [{ column: 'total', suffix: ' un' }, { column: 'qtd' }, { column: 'qtd', calc: 'max' }] });
    assert.deepEqual(m.measures.map((x: Any) => x.label), ['qtd', 'total', 'qtd (maximum)']);
    assert.deepEqual(seen(m), [['SP', '7', '10.80 un', '4'], ['RJ', '11', '10.00 un', '9']]);
  });
  it('vários campos nas linhas e nada nas colunas: uma tabela resumida, sem total por linha', () => {
    const m = pivot(vendas, { fields: { rows: ['uf', 'mes'], values: ['qtd'] } });
    assert.deepEqual(seen(m), [['SP', 'jan', '1'], ['SP', 'fev', '6'], ['RJ', 'jan', '1'], ['RJ', 'fev', '1'], ['RJ', 'mar', '9']]);
    assert.deepEqual([m.rowTotals, m.columnTotals, m.colName], [false, true, '']);
    const off = pivot(vendas, { options: { noRowTotals: true, noColumnTotals: true } });
    assert.deepEqual([off.rowTotals, off.columnTotals], [false, false]);
  });
  it('coluna de texto: conta sem ninguém pedir; somar uma diz que não há números; um valor que não é número fica de fora, com aviso', () => {
    const r = res([['g', 'text'], ['nome', 'text'], ['v', 'text']], [['a', 'x', '1'], ['a', 'y', 'n/d'], ['b', null, '5']]);
    const m = pivot(r, { fields: { rows: ['g'], values: ['nome', 'v'] } });
    assert.deepEqual(m.measures.map((x: Any) => x.calc), ['count', 'sum']);
    assert.deepEqual(m.rows.map((x: Any) => x.v), [[2, 1], [0, 5]]);
    assert.match(m.notices[0], /^1 value of v is not a number/);
    assert.match(L.prepare(config({ fields: { rows: ['g'], values: ['nome'] }, measures: [{ column: 'nome', calc: 'sum' }] }), r).message, /nome has no numbers/);
  });
  it('a soma de muitos centavos não acumula erro', () => {
    const m = pivot(res([['g', 'text'], ['v', 'numeric']], Array.from({ length: 100_000 }, () => ['a', '0.10'])), { fields: { rows: ['g'], values: ['v'] } });
    assert.equal(m.total.v[0], 10_000);
  });
  it('casas decimais: média com duas (quatro, se for tudo menor que 1), a escolhida vence, e a coluna toda usa as mesmas', () => {
    const r = res([['g', 'text'], ['v', 'double'], ['t', 'double']], [['a', 1, 0.01], ['a', 2, 0.02], ['a', 2, 0.02], ['b', 4, 0.5]]);
    const of = (measures: Any[]) => seen(pivot(r, { fields: { rows: ['g'], values: measures.map((x) => x.column) }, measures }));
    assert.deepEqual(of([{ column: 'v', calc: 'avg' }, { column: 't', calc: 'avg' }]), [['a', '1.67', '0.0167'], ['b', '4.00', '0.5000']]);
    assert.deepEqual(of([{ column: 'v', prefix: 'R$ ', decimals: 1 }]), [['a', 'R$ 5.0'], ['b', 'R$ 4.0']]);
  });
  it('diz o que falta, como os outros gráficos', () => {
    assert.match(L.prepare(config({ fields: { rows: ['uf'] } }), vendas).message, /Choose a column for: Values/);
    assert.match(L.prepare(config({ fields: { rows: ['loja'], values: ['total'] } }), vendas).message, /no longer has the column loja/);
  });
});

describe('ordem dos rótulos', () => {
  it('texto fica na ordem da consulta quando ela tem uma: meses por nome, dentro de cada linha, mesmo com falhas', () => {
    assert.deepEqual(colsOf(pivot(vendas)), ['jan', 'fev', 'mar']);
    const gaps = res([['p', 'text'], ['mes', 'text'], ['n', 'int']], [['x', 'fev', 1], ['x', 'abr', 1], ['y', 'jan', 1], ['y', 'fev', 1], ['z', 'fev', 1], ['z', 'mar', 1], ['z', 'abr', 1]]);
    assert.deepEqual(colsOf(pivot(gaps, { fields: { rows: ['p'], columns: 'mes', values: ['n'] } })), ['jan', 'fev', 'mar', 'abr']);
    assert.deepEqual(order(['SP', 'BA', 'RJ']), ['SP', 'BA', 'RJ'], 'uma linha por estado (ORDER BY total): fica');
  });
  it('a sequência que recomeça (as fases de cada produto, para cada loja) também é uma ordem', () => {
    const fases = ['proposta', 'contrato', 'entrega'];
    assert.deepEqual(order([...fases, ...fases, 'proposta', 'entrega']), fases);
    const r = res([['uf', 'text'], ['p', 'text'], ['fase', 'text'], ['n', 'int']], ['SP', 'RJ'].flatMap((u) => ['x', 'y', 'z'].flatMap((p) => fases.map((f) => [u, p, f, 1]))));
    assert.deepEqual(colsOf(pivot(r, { fields: { rows: ['uf'], columns: 'fase', values: ['n'] } })), fases);
  });
  it('sem ordem na consulta: alfabética, com os números dentro do texto em ordem de número; NULL por último', () => {
    assert.deepEqual(order(['loja 10', 'loja 2', 'loja 10', null, 'Água', 'loja 2', 'Água', 'loja 10', 'açaí']), ['açaí', 'Água', 'loja 2', 'loja 10', 'NULL']);
  });
  it('nomes de meses, em português ou inglês, com ou sem o ano: na ordem do ano, mesmo sem ORDER BY', () => {
    assert.deepEqual(order(['fev', 'jan', 'fev', 'dez', 'abr', 'jan']), ['jan', 'fev', 'abr', 'dez']);
    assert.deepEqual(order(['Março', 'Janeiro', 'Março', 'Fevereiro', 'Janeiro']), ['Janeiro', 'Fevereiro', 'Março']);
    assert.deepEqual(order(['Feb/26', 'Dec/25', 'Feb/26', 'Jan/26']), ['Dec/25', 'Jan/26', 'Feb/26']);
    assert.deepEqual(order(['mar', 'fev', 'jan']), ['mar', 'fev', 'jan'], 'a consulta os trouxe do último para o primeiro');
  });
  it('números, datas e "mês/ano" vão do menor para o maior; do maior para o menor só se a consulta os trouxe assim', () => {
    assert.deepEqual(order([10, 9, 100, 10], 'int'), ['9', '10', '100']);
    assert.deepEqual(order(['12/2025', '01/2026', '02/2025', '12/2025']), ['02/2025', '12/2025', '01/2026']);
    assert.deepEqual(order(['2026-02-01 00:00:00', '2026-01-01 00:00:00', '2026-03-01 00:00:00']), ['2026-01-01', '2026-02-01', '2026-03-01']);
    assert.deepEqual(order([2026, 2025, 2024], 'int'), ['2026', '2025', '2024']);
  });
  it('dois campos nas linhas: o de dentro é ordenado dentro do de fora', () => {
    const r = res([['uf', 'text'], ['cidade', 'text'], ['n', 'int']], [['SP', 'Santos', 1], ['RJ', 'Rio', 1], ['SP', 'Campinas', 1], ['RJ', 'Niterói', 1], ['SP', 'Santos', 1]]);
    assert.deepEqual(rowsOf(pivot(r, { fields: { rows: ['uf', 'cidade'], values: ['n'] } })), ['RJ/Niterói', 'RJ/Rio', 'SP/Campinas', 'SP/Santos']);
  });
  it('a ordem escolhida pelo total, e o clique num cabeçalho; vazio fica no fim nos dois sentidos', () => {
    assert.deepEqual(rowsOf(pivot(vendas, { options: { order: 'asc' } })), ['RJ', 'SP']);
    const m = pivot(vendas);
    const by = (sort: Any) => P.sortRows(m, sort).map((r: Any) => r.labels[0]);
    assert.deepEqual([by({ col: 'mar', m: 0, dir: 'desc' }), by({ col: 'mar', m: 0, dir: 'asc' })], [['RJ', 'SP'], ['RJ', 'SP']]);
    assert.deepEqual([by({ col: 'jan', m: 0, dir: 'asc' }), by({ total: true, m: 0, dir: 'desc' })], [['RJ', 'SP'], ['SP', 'RJ']]);
    assert.deepEqual([by({ row: 0, dir: 'asc' }), by({ row: 0, dir: 'desc' }), by(undefined), by({ col: 'dez', m: 0, dir: 'asc' })], [['RJ', 'SP'], ['SP', 'RJ'], ['SP', 'RJ'], ['SP', 'RJ']]);
    assert.deepEqual(rowsOf(m), ['SP', 'RJ'], 'a tabela não é mexida');
  });
  it('60 grupos nas linhas e nas colunas: todos aparecem', () => {
    const r = res([['a', 'text'], ['b', 'int'], ['n', 'int']], Array.from({ length: 3600 }, (_, i) => ['g' + String(Math.floor(i / 60)).padStart(2, '0'), i % 60, i]));
    const m = pivot(r, { fields: { rows: ['a'], columns: 'b', values: ['n'] } });
    assert.deepEqual([m.rows.length, m.cols.length, m.notices, m.total.v[0]], [60, 60, [], (3599 * 3600) / 2]);
  });
  it('colunas demais: mostra as primeiras, avisa, e os totais incluem todas', () => {
    const m = pivot(res([['g', 'text'], ['id', 'int'], ['n', 'int']], Array.from({ length: 700 }, (_, i) => ['a', i, 1])), { fields: { rows: ['g'], columns: 'id', values: ['n'] } });
    assert.deepEqual([m.cols.length, m.rows[0].v.length, m.rows[0].tv[0], m.total.v[0]], [500, 500, 700, 700]);
    assert.match(m.notices[0], /first 500 of 700 columns/);
  });
});

describe('destaque', () => {
  const grid = res([['r', 'text'], ['c', 'text'], ['v', 'int']], [['a', 'x', 1], ['a', 'y', 2], ['b', 'x', 100], ['b', 'y', 200], ['c', 'x', 50]]);
  const fields = { rows: ['r'], columns: 'c', values: ['v'] };
  const paint = (result: Any, measure: Any, dark = false, f: Any = fields) => {
    const m = pivot(result, { fields: f, measures: [{ column: 'v', ...measure }] });
    const h = P.highlightOf(m, 0, dark, M.colorScale);
    return { m, h, colors: m.rows.map((r: Any) => r.v.map((v: Any, c: number) => (v === null ? null : h.colorOf(v, r, c)))) };
  };
  it('degradê da tabela toda: o menor e o maior da série nas pontas, sem contar os totais', () => {
    const { h, colors, m } = paint(grid, { scale: 'all' });
    assert.deepEqual([h.scale.min, h.scale.max, m.total.v[0]], [1, 200, 353]);
    assert.equal(colors[0][0], M.colorScale([1, 200], false).colorOf(1));
    assert.equal(new Set(colors.flat().filter(Boolean)).size, 5);
  });
  it('degradê em cada linha ou coluna: cada uma com a sua escala', () => {
    const row = paint(grid, { scale: 'row' }).colors, col = paint(grid, { scale: 'column' }).colors;
    assert.deepEqual(row[0], row[1], '1 e 2 têm as cores de 100 e 200');
    assert.notEqual(col[0][0], col[1][0]);
    assert.equal(col[0][0], col[0][1], 'o menor de cada coluna');
    assert.equal(paint(grid, { scale: 'row' }, false, { rows: ['r', 'c'], values: ['v'] }).h.scope, 'all', 'sem Colunas, cada linha tem um valor só');
  });
  it('com negativos, duas cores e o zero neutro', () => {
    const { h } = paint(res([['r', 'text'], ['c', 'text'], ['v', 'int']], [['a', 'x', -50], ['a', 'y', 0], ['b', 'x', 100]]), { scale: 'all' });
    assert.notEqual(h.scale.middle, null);
    const [down, zero, up] = [-50, 0, 100].map((v) => h.colorOf(v));
    assert.equal(zero, '#efefef');
    assert.equal(new Set([down, zero, up]).size, 3);
  });
  it('regras: maior, menor, entre (em qualquer ordem), os N maiores e menores (com empates); vale a primeira', () => {
    const of = (rules: Any[]) => { const { colors, h } = paint(grid, { rules }); return [colors.map((r: Any) => r.map((c: Any) => rules.find((x) => P.COLORS[x.color].light === c)?.color ?? '')), h.rules.map((r: Any) => r.text)]; };
    assert.deepEqual(of([{ op: 'gt', a: 50, color: 'green' }]), [[['', ''], ['green', 'green'], ['', '']], ['> 50']]);
    assert.deepEqual(of([{ op: 'lt', a: 2, color: 'red' }, { op: 'between', a: 100, b: 2, color: 'yellow' }]), [[['red', 'yellow'], ['yellow', ''], ['yellow', '']], ['< 2', '2 – 100']]);
    assert.deepEqual(of([{ op: 'top', a: 1, color: 'blue' }, { op: 'gt', a: 1, color: 'orange' }, { op: 'bottom', a: 1, color: 'purple' }]), [[['purple', 'orange'], ['orange', 'blue'], ['orange', '']], ['1 largest', '> 1', '1 smallest']]);
    const tie = paint(res([['r', 'text'], ['v', 'int']], [['a', 5], ['b', 5], ['c', 1]]), { rules: [{ op: 'top', a: 1, color: 'blue' }] }, false, { rows: ['r'], values: ['v'] });
    assert.deepEqual(tie.colors.map((c: Any) => !!c[0]), [true, true, false]);
  });
  it('regra sem número (ou com um só, no "entre") ainda não pinta nada', () => {
    const { h, colors } = paint(grid, { rules: [{ op: 'gt', color: 'green' }, { op: 'between', a: 1, color: 'red' }, { op: 'top', a: 0, color: 'blue' }] });
    assert.deepEqual([h.rules, colors.flat().filter(Boolean)], [[], []]);
  });
  it('o número se lê em cima de todas as cores, nos dois temas (contraste de 4,5)', () => {
    const light = (hex: string) => { const [r, g, b] = [1, 3, 5].map((i) => { const c = parseInt(hex.slice(i, i + 2), 16) / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }) as [number, number, number]; return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    const contrast = (a: string, b: string) => { const [x, y] = [light(a), light(b)].sort((p, q) => q - p) as [number, number]; return (x + 0.05) / (y + 0.05); };
    const values = Array.from({ length: 101 }, (_, i) => i);
    for (const dark of [false, true]) {
      const colors = [...Object.values(P.COLORS).map((c: Any) => c[dark ? 'dark' : 'light']), ...values.map(M.colorScale(values, dark).colorOf), ...values.map((v) => M.colorScale([-50, 50], dark).colorOf(v - 50))];
      for (const c of colors) assert.ok(contrast(c, P.inkOver(c)) >= 4.5, `${c} ${P.inkOver(c)} ${contrast(c, P.inkOver(c)).toFixed(2)}`);
    }
  });
});

describe('resultado cortado no limite', () => {
  const cut = { ...vendas, truncated: true };
  it('não mostra totais errados: diz por quê; mostrar assim mesmo avisa que é parcial', () => {
    const m = L.prepare(config(), cut);
    assert.deepEqual([m.ok, m.partial], [false, true]);
    assert.match(m.message, /more rows than the 6 that were read/);
    assert.match(L.prepare(config(), cut, { all: true }).message, /DBaser reads at most/);
    assert.match(pivot(cut, {}, { anyway: true }).notices[0], /Partial table: only the first 6 rows/);
    assert.equal(L.prepare(config({ fields: { rows: ['uf'] } }), cut).partial, undefined, 'o que falta escolher vem antes');
  });
});

describe('texto para a planilha', () => {
  it('uma linha de títulos, rótulos em todas as linhas e os totais; com vários valores, os títulos em duas linhas', () => {
    const m = pivot(vendas);
    assert.equal(P.toText(m, m.rows), 'uf\tjan\tfev\tmar\tTotal\nSP\t10.5\t0.3\t\t10.8\nRJ\t7\t\t3\t10\nTotal\t17.5\t0.3\t3\t20.8');
    const two = pivot(vendas, { fields: { rows: ['uf'], columns: 'mes', values: ['total', 'qtd'] }, options: { noRowTotals: true, noColumnTotals: true } });
    assert.equal(P.toText(two, two.rows).split('\n').slice(0, 2).join('\n'), '\tjan\tjan\tfev\tfev\tmar\tmar\nuf\ttotal\tqtd\ttotal\tqtd\ttotal\tqtd');
  });
  it('em português, a vírgula decimal; sem milhar nem prefixo, para a planilha ler como número; quebra de linha num rótulo não vira outra linha', () => {
    I18n.configure({ locale: 'pt-BR', catalog: {} });
    try {
      const m = pivot(res([['g', 'text'], ['v', 'numeric']], [['a\nb', '1234.5']]), { fields: { rows: ['g'], values: ['v'] }, measures: [{ column: 'v', prefix: 'R$ ' }], options: { noColumnTotals: true } });
      assert.equal(P.toText(m, m.rows), 'g\tv\na b\t1234,5');
    } finally {
      I18n.configure({ locale: 'en', catalog: {} });
    }
  });
});

describe('sugestão e troca de tipo', () => {
  it('os períodos vão para as colunas; uma coluna com valores demais, não', () => {
    assert.deepEqual(L.suggestFields('pivot', vendas), { rows: ['uf'], columns: 'mes', values: ['total'] });
    const r = res([['cliente', 'text'], ['ano', 'int'], ['email', 'text'], ['valor', 'int']], Array.from({ length: 80 }, (_, i) => ['c' + i, 2020 + (i % 3), 'e' + i, i]));
    assert.deepEqual(L.suggestFields('pivot', r), { rows: ['cliente'], columns: 'ano', values: ['valor'] });
  });
  it('de barras para tabela dinâmica e de volta: colunas, título e formato acompanham', () => {
    const bar = { id: 'a', type: 'bar', title: 'Vendas', fields: { x: 'mes', y: ['total', 'qtd'], series: 'uf' }, options: { stacked: true, prefix: 'R$ ', decimals: 2 } };
    const p = L.convert(bar, 'pivot', vendas);
    assert.deepEqual(p, { id: 'a', type: 'pivot', title: 'Vendas', fields: { rows: ['mes'], columns: 'uf', values: ['total', 'qtd'] }, measures: ['total', 'qtd'].map((column) => ({ column, prefix: 'R$ ', decimals: 2 })) });
    assert.deepEqual(L.convert(p, 'bar', vendas), { ...bar, options: { prefix: 'R$ ', decimals: 2 } });
    assert.deepEqual(L.convert({ ...p, fields: { ...p.fields, values: ['total', 'total'] } }, 'bar', vendas).fields.y, ['total'], 'a coluna repetida entra uma vez');
  });
});

describe('o que vai para o arquivo', () => {
  const measures = [{ column: 'total', calc: 'avg', prefix: 'R$ ', decimals: 1, scale: 'row' }, { column: 'qtd', rules: [{ op: 'between', a: 1, b: 2, color: 'red' }, { op: 'top', a: 3, color: 'blue' }] }];
  it('ida e volta sem perder nada', () => {
    const nb = { cells: [{ type: 'code', id: 'c1', language: 'sql', source: 'SELECT 1', charts: [{ ...config({ fields: { rows: ['uf'], values: ['total', 'qtd'] }, options: { allRows: true, order: 'desc' } }), measures }] }] } as NotebookFile;
    assert.deepEqual(parseNotebook(serializeNotebook(nb)).cells[0]!.charts, nb.cells[0]!.charts);
  });
  it('o que não tem a forma certa fica de fora, e ajuste nenhum não ocupa lugar', () => {
    const of = (m: unknown) => parseCharts([{ id: 'a', type: 'pivot', fields: {}, measures: m }])[0]!.measures;
    assert.deepEqual(of([{ column: 'x', calc: 'soma', decimals: 99, scale: 'tudo', prefix: 7, lixo: 1 }, 'x', null, { calc: 'avg' }, { column: 'y', calc: 'avg' }]), [{ column: 'x' }, { column: 'y', calc: 'avg' }]);
    assert.deepEqual(of([{ column: 'x', scale: 'all', rules: [{ op: 'gt', a: '5', b: 3, color: '__proto__' }, { op: 'drop' }] }]), [{ column: 'x', rules: [{ op: 'gt', color: 'green' }] }], 'com regras, o degradê não vale');
    for (const nothing of [undefined, {}, [], [{ column: 'x' }], [{ column: 'x', prefix: '' }]]) assert.equal(of(nothing), undefined);
  });
  it('todas as linhas: basta um gráfico da célula pedir', () => {
    const chart = (options: Any) => parseCharts([{ id: 'a', type: 'pivot', fields: {}, options }]);
    assert.deepEqual([wantsAllRows(chart({ allRows: true })), wantsAllRows(chart({ order: 'asc' })), wantsAllRows([]), wantsAllRows(undefined)], [true, false, false, false]);
  });
});
