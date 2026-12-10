// Limite de linhas: o valor da configuração (0 = todas, com teto), o que se digita no "outro valor" e quando repetir a consulta.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { allRowsCeiling, limitSetting, needsRerun, parseRowLimit, resolveRowLimit, DEFAULT_ALL_ROWS_LIMIT, DEFAULT_ROWS, MAX_TYPED_ROWS } from '../src/core/rowLimit';

describe('resolveRowLimit', () => {
  it('um inteiro positivo é ele mesmo (arredondado para baixo)', () => {
    assert.deepEqual(resolveRowLimit(500), { rows: 500, all: false });
    assert.deepEqual(resolveRowLimit(1), { rows: 1, all: false });
    assert.deepEqual(resolveRowLimit(250.9), { rows: 250, all: false });
  });
  it('0 é "todas", e vale o teto da configuração (ou o padrão de 100 000 000)', () => {
    assert.deepEqual(resolveRowLimit(0), { rows: DEFAULT_ALL_ROWS_LIMIT, all: true });
    assert.deepEqual(resolveRowLimit(0, 5000), { rows: 5000, all: true });
    assert.deepEqual(resolveRowLimit(0, 'x'), { rows: DEFAULT_ALL_ROWS_LIMIT, all: true });
    assert.deepEqual(resolveRowLimit(0, -3), { rows: DEFAULT_ALL_ROWS_LIMIT, all: true });
  });
  it('o teto só vale para "todas": um número escolhido não é cortado por ele', () => {
    assert.deepEqual(resolveRowLimit(2_000_000, 1000), { rows: 2_000_000, all: false });
  });
  it('vazio, texto, negativo, NaN: volta ao padrão de 200 (ou ao que se der)', () => {
    for (const bad of [undefined, null, '', 'abc', '500', -1, NaN, Infinity, {}, [], true]) assert.deepEqual(resolveRowLimit(bad), { rows: DEFAULT_ROWS, all: false }, String(bad));
    assert.deepEqual(resolveRowLimit(undefined, undefined, 10), { rows: 10, all: false });
  });
  it('limitSetting é o inverso', () => {
    for (const v of [1, 200, 7777, 0]) assert.equal(limitSetting(resolveRowLimit(v)), v);
  });
  it('o teto', () => {
    // pedido do usuário: "todas" vai até o mesmo máximo do "outro valor…" (antes era 1 000 000 e trazia menos que um número digitado)
    assert.equal(DEFAULT_ALL_ROWS_LIMIT, 100_000_000);
    assert.equal(DEFAULT_ALL_ROWS_LIMIT, MAX_TYPED_ROWS);
    assert.equal(allRowsCeiling(undefined), DEFAULT_ALL_ROWS_LIMIT);
    assert.equal(allRowsCeiling(0), DEFAULT_ALL_ROWS_LIMIT);
    assert.equal(allRowsCeiling(42), 42);
  });
  it('o padrão declarado no package.json (o que o VS Code usa e mostra nas configurações) é o mesmo da extensão e da página', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.contributes.configuration.properties['dbaser.allRowsLimit'].default, DEFAULT_ALL_ROWS_LIMIT);
    const page = readFileSync(new URL('../media/results.js', import.meta.url), 'utf8');
    assert.match(page, new RegExp(`allRowsLimit: ${DEFAULT_ALL_ROWS_LIMIT} \}`), 'o valor inicial da página, antes de a extensão mandar as preferências');
  });
});

describe('parseRowLimit', () => {
  const ok = (text: string, value: number) => assert.deepEqual(parseRowLimit(text), { ok: true, value }, JSON.stringify(text));
  const bad = (text: string) => assert.equal(parseRowLimit(text).ok, false, JSON.stringify(text));
  it('inteiros, com ou sem agrupamento de milhares', () => {
    ok('500', 500);
    ok('  500  ', 500);
    ok('1000', 1000);
    ok('1.000', 1000);
    ok('1 000', 1000);
    ok('12.345.678', 12_345_678);
    ok('007', 7);
  });
  it('"todas" em português e inglês (e 0) valem 0', () => {
    for (const w of ['todas', 'TODAS', 'Todos', 'tudo', 'all', '0']) ok(w, 0);
  });
  it('recusa o que não é inteiro, com mensagem', () => {
    for (const t of ['', '   ', 'abc', '1,5', '1.5', '1.00', '1.0000', '-5', '+5', '1e3', '12 34', '1,000', '500 linhas', '0x10', '٣']) bad(t);
    const r = parseRowLimit('abc');
    assert.ok(!r.ok && /whole number/.test(r.error));
  });
  it('acima do máximo manda usar "todas"', () => {
    ok(String(MAX_TYPED_ROWS), MAX_TYPED_ROWS);
    const r = parseRowLimit(String(MAX_TYPED_ROWS + 1));
    assert.ok(!r.ok && /"all"/.test(r.error));
    bad('99999999999999999999999');
  });
});

describe('needsRerun', () => {
  const cut = { truncated: true, rowCount: 200 };
  const whole = { truncated: false, rowCount: 40 };
  it('resultado cortado: qualquer limite diferente repete a consulta', () => {
    assert.equal(needsRerun(cut, 500, 200), true);
    assert.equal(needsRerun(cut, 100, 200), true);
    assert.equal(needsRerun(cut, 1_000_000, 200), true);
  });
  it('mesmo limite que já valeu: não repete', () => {
    assert.equal(needsRerun(cut, 200, 200), false);
  });
  it('veio tudo e o novo limite cabe: o banco nem é consultado', () => {
    assert.equal(needsRerun(whole, 500, 200), false);
    assert.equal(needsRerun(whole, 40, 200), false);
    assert.equal(needsRerun(whole, 1_000_000, 200), false);
  });
  it('veio tudo mas o novo limite é menor que o que veio: repete (para mostrar menos e marcar como cortado)', () => {
    assert.equal(needsRerun(whole, 10, 200), true);
  });
  it('sem saber o limite do resultado na tela, decide só pelo resultado', () => {
    assert.equal(needsRerun(cut, 200, undefined), true);
    assert.equal(needsRerun(whole, 200, undefined), false);
  });
});
