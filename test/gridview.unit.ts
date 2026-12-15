// Lógica pura do que o grid mostra e como organiza: soma/média exatas da seleção, ordenar o resultado, ordem das colunas,
// busca nas células, texto/JSON do painel de valor (media/gridlogic.js, sem DOM).
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const G = require('../media/gridlogic.js') as Record<string, any>;

const num = (name: string) => ({ name, type: 'numeric', numeric: true });
const txt = (name: string) => ({ name, type: 'text', numeric: false });

describe('decimais exatos', () => {
  it('parseDecimal lê inteiros, decimais, sinal e expoente; recusa o resto', () => {
    assert.deepEqual(G.parseDecimal('-123.4500'), { n: -1234500n, scale: 4 });
    assert.deepEqual(G.parseDecimal('5'), { n: 5n, scale: 0 });
    assert.deepEqual(G.parseDecimal('.5'), { n: 5n, scale: 1 });
    assert.deepEqual(G.parseDecimal('5.'), { n: 5n, scale: 0 });
    assert.deepEqual(G.parseDecimal('1e3'), { n: 1000n, scale: 0 });
    assert.deepEqual(G.parseDecimal('1.5e-2'), { n: 15n, scale: 3 });
    for (const bad of ['', '+', '-', 'abc', '1,5', '1e', 'e5', '0x10', '1 2', '1e999']) assert.equal(G.parseDecimal(bad), null, bad);
  });

  it('formatDecimal tira zeros à direita, mantém o sinal e arredena para longe do zero', () => {
    assert.equal(G.formatDecimal({ n: 1234500n, scale: 4 }), '123.45');
    assert.equal(G.formatDecimal({ n: -5n, scale: 1 }), '-0.5');
    assert.equal(G.formatDecimal({ n: 0n, scale: 3 }), '0');
    assert.equal(G.formatDecimal({ n: 12345n, scale: 3 }, 2), '12.35');
    assert.equal(G.formatDecimal({ n: -12345n, scale: 3 }, 2), '-12.35');
    assert.equal(G.formatDecimal({ n: -4n, scale: 3 }, 2), '0', 'arredondou para zero: sem sinal');
    assert.equal(G.formatDecimal({ n: 100n, scale: 0 }), '100');
  });

  it('compareDecimal compara por valor (10.50 = 10.5) sem passar por double', () => {
    const c = (a: string, b: string) => G.compareDecimal(G.parseDecimal(a), G.parseDecimal(b));
    assert.equal(c('10.50', '10.5'), 0);
    assert.equal(c('9', '10'), -1);
    assert.equal(c('-1', '-2'), 1);
    assert.equal(c('9223372036854775807', '9223372036854775806'), 1, 'inteiros de 64 bits que o double confunde');
  });

  it('summarize soma e tira média sem perder precisão', () => {
    const big = G.summarize(['9223372036854775807', '1'], [true, true]);
    assert.equal(big.sum, '9223372036854775808', 'passa do limite de 64 bits sem arredondar');
    assert.equal(G.summarize(['0.1', '0.2'], [true, true]).sum, '0.3', '0.1 + 0.2 é 0.3, não 0.30000000000000004');
    const s = G.summarize([1, '2.50', null, 'abc', 4], [true, true, true, false, true]);
    assert.deepEqual({ ...s }, { cells: 5, nulls: 1, numbers: 3, others: 1, sum: '7.5', avg: '2.5', min: '1', max: '4' });
  });

  it('summarize: média com 6 casas e arredondamento, negativos, só números JS, tudo nulo', () => {
    assert.equal(G.summarize([1, 1, 2], [true, true, true]).avg, '1.333333');
    assert.equal(G.summarize([1, 2, 2], [true, true, true]).avg, '1.666667');
    assert.equal(G.summarize([-1, -1, -2], [true, true, true]).avg, '-1.333333');
    assert.equal(G.summarize([-1, -2], [true, true]).avg, '-1.5');
    assert.equal(G.summarize([1.5, 2.25], [false, false]).sum, '3.75', 'número do JS soma mesmo em coluna que não é numérica');
    const none = G.summarize([null, undefined], [true, true]);
    assert.deepEqual({ ...none }, { cells: 2, nulls: 2, numbers: 0, others: 0, sum: null, avg: null, min: null, max: null });
    assert.equal(G.summarize(['12', '5'], [false, false]).numbers, 0, 'texto em coluna de texto não entra na soma');
  });

  it('groupDecimal escreve no padrão brasileiro', () => {
    assert.equal(G.groupDecimal('1234567.5'), '1,234,567.5');
    assert.equal(G.groupDecimal('-1234'), '-1,234');
    assert.equal(G.groupDecimal('12'), '12');
    assert.equal(G.groupDecimal('0.333333'), '0.333333');
    assert.equal(G.groupDecimal('abc'), 'abc');
  });
});

describe('ordenar o resultado', () => {
  const apply = (rows: unknown[][], cols: unknown[], sort: { column: string; desc?: boolean }[]) =>
    (G.sortPermutation(rows, cols, sort) as number[]).map((i) => rows[i]!);

  it('texto na ordem natural; número como número; decimais e inteiros de 64 bits exatos', () => {
    const rows = [['item 10'], ['item 9'], ['Item 2'], ['item 1']];
    assert.deepEqual(apply(rows, [txt('t')], [{ column: 't' }]).map((r) => r[0]), ['item 1', 'Item 2', 'item 9', 'item 10']);
    const nums = [['10'], ['9'], ['100.5'], ['-3']];
    assert.deepEqual(apply(nums, [num('n')], [{ column: 'n' }]).map((r) => r[0]), ['-3', '9', '10', '100.5'], 'como texto "10" viria antes de "9"');
    const big = [['9223372036854775807'], ['9223372036854775806'], ['9007199254740993'], ['9007199254740992']];
    assert.deepEqual(apply(big, [num('n')], [{ column: 'n' }]).map((r) => r[0]), ['9007199254740992', '9007199254740993', '9223372036854775806', '9223372036854775807']);
  });

  it('descendente inverte; NULL fica sempre no fim, nos dois sentidos', () => {
    const rows = [[2], [null], [3], [1], [null]];
    assert.deepEqual(apply(rows, [num('n')], [{ column: 'n' }]).map((r) => r[0]), [1, 2, 3, null, null]);
    assert.deepEqual(apply(rows, [num('n')], [{ column: 'n', desc: true }]).map((r) => r[0]), [3, 2, 1, null, null]);
  });

  it('várias colunas e estabilidade (empates mantêm a ordem em que vieram, inclusive em descendente)', () => {
    const rows = [['b', 2, 'x1'], ['a', 2, 'x2'], ['b', 1, 'x3'], ['a', 2, 'x4']];
    const cols = [txt('g'), num('n'), txt('id')];
    assert.deepEqual(apply(rows, cols, [{ column: 'g' }, { column: 'n', desc: true }]).map((r) => r[2]), ['x2', 'x4', 'x1', 'x3']);
    assert.deepEqual(apply(rows, cols, [{ column: 'n', desc: true }]).map((r) => r[2]), ['x1', 'x2', 'x4', 'x3'], 'empate em n=2 segue a ordem original');
  });

  it('booleanos, objetos, números do JS em coluna sem tipo, e coluna que não existe', () => {
    assert.deepEqual(apply([[true], [false], [true]], [txt('b')], [{ column: 'b' }]).map((r) => r[0]), [false, true, true]);
    assert.deepEqual(apply([[{ k: 2 }], [{ k: 1 }]], [txt('j')], [{ column: 'j' }]).map((r) => (r[0] as { k: number }).k), [1, 2]);
    assert.deepEqual(apply([[10], [9], [100]], [{ name: 'x', type: '', numeric: false }], [{ column: 'x' }]).map((r) => r[0]), [9, 10, 100]);
    assert.deepEqual(G.sortPermutation([[1], [2]], [num('n')], [{ column: 'nao_existe' }]), [0, 1]);
    assert.deepEqual(G.sortPermutation([[1], [2]], [num('n')], []), [0, 1]);
  });

  it('não mexe nas linhas de entrada e devolve uma permutação', () => {
    const rows = [[3], [1], [2]];
    const copy = JSON.parse(JSON.stringify(rows));
    assert.deepEqual(G.sortPermutation(rows, [num('n')], [{ column: 'n' }]), [1, 2, 0]);
    assert.deepEqual(rows, copy);
  });
});

describe('ordem das colunas', () => {
  it('moveItem põe a coluna ANTES da posição de destino', () => {
    assert.deepEqual(G.moveItem([0, 1, 2, 3], 0, 3), [1, 2, 0, 3]);
    assert.deepEqual(G.moveItem([0, 1, 2, 3], 3, 0), [3, 0, 1, 2]);
    assert.deepEqual(G.moveItem([0, 1, 2, 3], 0, 4), [1, 2, 3, 0], 'destino n = fim');
    assert.deepEqual(G.moveItem([0, 1, 2, 3], 1, 1), [0, 1, 2, 3], 'soltar onde estava não muda');
    assert.deepEqual(G.moveItem([0, 1, 2, 3], 1, 2), [0, 1, 2, 3], 'soltar logo depois de si mesmo também não');
    assert.deepEqual(G.moveItem([0, 1, 2], 9, 0), [0, 1, 2], 'posição de origem inválida: igual');
  });

  it('identidade', () => {
    assert.deepEqual(G.identityOrder(3), [0, 1, 2]);
    assert.equal(G.isIdentityOrder([0, 1, 2]), true);
    assert.equal(G.isIdentityOrder([1, 0, 2]), false);
  });

  it('dropIndex escolhe a fronteira pelo meio das colunas; positionAtX a coluna sob o ponteiro', () => {
    const w = [100, 100, 100];
    assert.equal(G.dropIndex(w, [0, 1, 2], 40), 0);
    assert.equal(G.dropIndex(w, [0, 1, 2], 60), 1);
    assert.equal(G.dropIndex(w, [0, 1, 2], 160), 2);
    assert.equal(G.dropIndex(w, [0, 1, 2], 999), 3);
    assert.equal(G.dropIndex(w, [0, 1, 2], -50), 0);
    // ordem embaralhada: as larguras seguem a coluna, não a posição
    assert.equal(G.dropIndex([50, 100, 200], [2, 0, 1], 90), 0, 'a primeira é a coluna 2 (200 px): o meio dela é 100');
    assert.equal(G.dropIndex([50, 100, 200], [2, 0, 1], 110), 1);
    assert.equal(G.positionAtX(w, [0, 1, 2], 150), 1);
    assert.equal(G.positionAtX(w, [0, 1, 2], 5000), 2);
    assert.equal(G.positionAtX([50, 100, 200], [2, 0, 1], 199), 0);
    assert.equal(G.positionAtX([50, 100, 200], [2, 0, 1], 201), 1);
  });

  it('charIndexAtX acha o caractere mais perto do ponteiro', () => {
    const m = (t: string) => t.length * 10;
    assert.equal(G.charIndexAtX('abcdef', 0, m), 0);
    assert.equal(G.charIndexAtX('abcdef', -5, m), 0);
    assert.equal(G.charIndexAtX('abcdef', 14, m), 1);
    assert.equal(G.charIndexAtX('abcdef', 16, m), 2);
    assert.equal(G.charIndexAtX('abcdef', 35, m), 4, 'no meio exato, vai para o seguinte');
    assert.equal(G.charIndexAtX('abcdef', 1000, m), 6);
    assert.equal(G.charIndexAtX('', 50, m), 0);
  });

  it('reconcileView guarda larguras, ordem e ordenação só enquanto as colunas forem as mesmas', () => {
    const cols = [{ name: 'id', type: 'int' }, { name: 'nome', type: 'text' }];
    const first = G.reconcileView(undefined, cols);
    assert.deepEqual({ map: first.map.size, order: first.order, sort: first.sort }, { map: 0, order: null, sort: [] });
    first.order = [1, 0];
    first.sort = [{ column: 'nome', desc: false }];
    assert.equal(G.reconcileView(first, cols.map((c) => ({ ...c }))), first);
    const other = G.reconcileView(first, [cols[0], { name: 'nome', type: 'varchar' }]);
    assert.deepEqual({ order: other.order, sort: other.sort }, { order: null, sort: [] }, 'colunas diferentes: tudo recomeça');
  });
});

describe('buscar nas células', () => {
  const text = [['Ana', 'ana@x.com'], ['Beto', 'BETO@y.com'], ['ana maria', null]];
  const textOf = (r: number, c: number) => (text[r]![c] === null ? 'NULL' : String(text[r]![c]));

  it('sem diferenciar maiúsculas por padrão; com a opção, diferencia', () => {
    const ci = G.compileFind('ana', {});
    assert.deepEqual(G.findCells(3, [0, 1], textOf, ci.test, 100).hits, [0, 1, 4], 'linha 0 col 0 e 1, linha 2 col 0');
    const cs = G.compileFind('ana', { caseSensitive: true });
    assert.deepEqual(G.findCells(3, [0, 1], textOf, cs.test, 100).hits, [1, 4]);
  });

  it('expressão regular, e erro quando é inválida', () => {
    const re = G.compileFind('^b.*\\.com$', { regex: true });
    assert.deepEqual(G.findCells(3, [0, 1], textOf, re.test, 100).hits, [3], 'só "BETO@y.com" (linha 1, coluna 1)');
    const bad = G.compileFind('(', { regex: true });
    assert.equal(typeof bad.error, 'string');
    assert.ok(bad.error.length > 0 && !/^Invalid regular expression/.test(bad.error));
    assert.equal(G.compileFind('', {}).test, null, 'busca vazia não procura');
  });

  it('acha NULL pelo texto "NULL" e segue a ordem de leitura da tela (colunas na ordem escolhida)', () => {
    const t = G.compileFind('null', {});
    assert.deepEqual(G.findCells(3, [0, 1], textOf, t.test, 100).hits, [5]);
    const any = G.compileFind('a', {});
    assert.deepEqual(G.findCells(1, [1, 0], textOf, any.test, 100).hits, [1, 0], 'coluna 1 antes da 0, como aparece');
  });

  it('o limite corta e avisa', () => {
    const all = G.compileFind('', {});
    assert.equal(all.test, null);
    const r = G.findCells(3, [0, 1], textOf, () => true, 4);
    assert.equal(r.hits.length, 4);
    assert.equal(r.capped, true);
    assert.equal(G.findCells(3, [0, 1], textOf, () => true, 6).capped, false, 'cabe exatamente: sem corte');
  });
});

describe('painel de valor: texto e JSON', () => {
  it('isJsonDoc só aceita objeto ou array válidos', () => {
    for (const ok of ['{"a":1}', '[1,2]', ' {"a":[]} ', '{}', '[]']) assert.equal(G.isJsonDoc(ok), true, ok);
    for (const bad of ['5', '"x"', 'null', '{oops', '[1,', 'texto {"a":1}', '', '{']) assert.equal(G.isJsonDoc(bad), false, bad);
  });

  it('prettyJson reindenta sem mexer nos números nem no conteúdo das strings', () => {
    assert.equal(
      G.prettyJson('{"a":[1,2,{"b":null}],"c":{},"d":[]}'),
      ['{', '  "a": [', '    1,', '    2,', '    {', '      "b": null', '    }', '  ],', '  "c": {},', '  "d": []', '}'].join('\n'),
    );
    assert.match(G.prettyJson('{"id":12345678901234567890,"p":1.50}'), /12345678901234567890/, 'inteiro de 64 bits fica como veio');
    assert.match(G.prettyJson('{"p":1.50}'), /1\.50/, 'não vira 1.5');
    const tricky = '{"s":"a,b:{c}[d]\\" e","n":[ ]}';
    const out = G.prettyJson(tricky) as string;
    assert.match(out, /"a,b:\{c\}\[d\]\\" e"/, 'vírgula, dois-pontos, chaves e aspas escapadas dentro da string ficam intactos');
    for (const src of ['{"a":{"b":[1,{"c":"d"}]}}', '[1,[2,[3]],{"x":[]}]', '{"u":"\\u00e9\\n"}', '  [ true , false , null ]  ']) {
      assert.deepEqual(JSON.parse(G.prettyJson(src.trim())), JSON.parse(src), src);
    }
  });

  it('jsonTokens separa chave, texto, número, booleano, null e pontuação', () => {
    const t = G.jsonTokens('{\n  "a": 1.5,\n  "b": [true, null, "x"]\n}') as [string, string][];
    const has = (k: string, s: string) => t.some(([kk, ss]) => kk === k && ss === s);
    assert.ok(has('key', '"a"') && has('num', '1.5') && has('bool', 'true') && has('null', 'null') && has('str', '"x"') && has('key', '"b"'));
    assert.equal(t.map(([, s]) => s).join(''), '{\n  "a": 1.5,\n  "b": [true, null, "x"]\n}', 'juntando os pedaços volta o texto original');
  });

  it('describeValue: NULL, DEFAULT, objeto, texto com JSON, texto, número', () => {
    assert.equal(G.describeValue(null).kind, 'null');
    assert.equal(G.describeValue(undefined).kind, 'default');
    const o = G.describeValue({ a: [1, 2], b: 'x' });
    assert.equal(o.kind, 'json');
    assert.equal(o.raw, '{"a":[1,2],"b":"x"}');
    assert.equal(o.shown, JSON.stringify({ a: [1, 2], b: 'x' }, null, 2));
    assert.equal(o.colorize, true);
    const j = G.describeValue('{"id":12345678901234567890}');
    assert.equal(j.kind, 'jsontext');
    assert.match(j.shown, /12345678901234567890/);
    assert.equal(j.raw, '{"id":12345678901234567890}', 'o valor original não é tocado');
    const t = G.describeValue('linha 1\nlinha 2\nação');
    assert.deepEqual([t.kind, t.lines, t.length, t.bytes], ['text', 3, 20, 22]);
    assert.equal(G.describeValue(42).kind, 'scalar');
    assert.equal(G.describeValue('{ não é json').kind, 'text');
  });

  it('texto gigante é cortado só na exibição (e sem cores)', () => {
    const big = 'x'.repeat(G.VIEW_MAX + 500);
    const d = G.describeValue(big);
    assert.equal(d.truncated, true);
    assert.equal(d.shown.length, G.VIEW_MAX);
    assert.equal(d.raw.length, big.length, 'o valor inteiro continua disponível para copiar/editar');
    const bigJson = G.describeValue({ list: Array.from({ length: 20000 }, (_, i) => ({ i })) });
    assert.equal(bigJson.kind, 'json');
    assert.equal(bigJson.colorize, false, 'JSON enorme não é colorido (seriam milhares de elementos)');
  });
});
