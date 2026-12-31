// Rascunhos de consultas sem nome: o formato do arquivo, a limpeza e os limites (parte pura).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  emptyScratch, parseScratch, pruneEntries, scopeKey, serializeScratch, withScope, worthKeeping, SCRATCH_LIMITS, type ScratchEntry, type ScratchFile,
} from '../src/core/scratch';

const NOW = 1_800_000_000_000;
const e = (text: string, over: Partial<ScratchEntry> = {}): ScratchEntry => ({ text, languageId: 'sql', at: NOW, ...over });

describe('worthKeeping', () => {
  it('só texto com algo escrito', () => {
    assert.equal(worthKeeping('select 1'), true);
    assert.equal(worthKeeping('  \n\t  '), false);
    assert.equal(worthKeeping(''), false);
  });
  it('acima do limite de tamanho não guarda (colar um dump enorme não infla o arquivo a cada tecla)', () => {
    assert.equal(worthKeeping('x'.repeat(SCRATCH_LIMITS.maxChars)), true);
    assert.equal(worthKeeping('x'.repeat(SCRATCH_LIMITS.maxChars + 1)), false);
  });
});

describe('parseScratch / serializeScratch', () => {
  const file: ScratchFile = {
    version: 1,
    scopes: { 'file:///c%3A/proj': { 'untitled:Untitled-1': e("select * from t where n = 'José'\r\n-- fim", { connectionId: 'abc' }) }, '': { 'untitled:Untitled-2': e('select 2') } },
  };
  it('ida e volta, com acento, aspas e quebras de linha', () => {
    assert.deepEqual(parseScratch(serializeScratch(file)), file);
  });
  it('vazio, indefinido, JSON estragado (queda no meio da escrita), versão desconhecida e formato errado viram "nenhum rascunho"', () => {
    for (const bad of [undefined, '', '   ', '{', '{"version":1,"scopes":{"a":{"untitled:U":{"text":"x"', 'null', '[]', '42', '{"version":2,"scopes":{}}', '{"version":1}', '{"version":1,"scopes":[]}', '{"version":1,"scopes":null}']) {
      assert.deepEqual(parseScratch(bad as string | undefined), emptyScratch(), JSON.stringify(bad));
    }
  });
  it('descarta só as entradas inválidas (o resto do arquivo aproveita)', () => {
    const raw = JSON.stringify({
      version: 1,
      scopes: {
        a: { 'untitled:1': e('ok'), 'untitled:2': { text: 5, languageId: 'sql', at: 1 }, 'untitled:3': { text: 'x', languageId: 'sql' }, 'untitled:4': { text: 'x', languageId: 'sql', at: 1, connectionId: 7 }, 'untitled:5': null },
        b: 'texto', c: {}, d: { 'untitled:9': { nope: true } },
      },
    });
    assert.deepEqual(parseScratch(raw), { version: 1, scopes: { a: { 'untitled:1': e('ok') } } });
  });
});

describe('pruneEntries', () => {
  it('tira o vazio, o grande demais e o velho demais', () => {
    const out = pruneEntries(
      {
        'untitled:1': e('ficou'),
        'untitled:2': e('   '),
        'untitled:3': e('x'.repeat(SCRATCH_LIMITS.maxChars + 1)),
        'untitled:4': e('velho', { at: NOW - SCRATCH_LIMITS.maxAgeMs - 1 }),
        'untitled:5': e('quase velho', { at: NOW - SCRATCH_LIMITS.maxAgeMs }),
      },
      NOW,
    );
    assert.deepEqual(Object.keys(out).sort(), ['untitled:1', 'untitled:5']);
  });
  it('passando do máximo de rascunhos, ficam os mais recentes', () => {
    const many = Object.fromEntries(Array.from({ length: SCRATCH_LIMITS.maxEntries + 10 }, (_, i) => [`untitled:${i}`, e(`q${i}`, { at: NOW - i * 1000 })]));
    const out = pruneEntries(many, NOW);
    assert.equal(Object.keys(out).length, SCRATCH_LIMITS.maxEntries);
    assert.ok('untitled:0' in out && !(`untitled:${SCRATCH_LIMITS.maxEntries + 9}` in out), 'os 10 mais antigos saíram');
  });
  it('limites próprios', () => {
    const out = pruneEntries({ a: e('1'), b: e('2', { at: NOW - 5 }) }, NOW, { maxAgeMs: 1000, maxEntries: 1, maxChars: 10 });
    assert.deepEqual(Object.keys(out), ['a']);
  });
});

describe('withScope', () => {
  const base: ScratchFile = { version: 1, scopes: { A: { 'untitled:1': e('a1') }, B: { 'untitled:1': e('b1') } } };
  it('troca só o lugar pedido: os rascunhos de outras pastas/janelas ficam como estão', () => {
    const out = withScope(base, 'A', { 'untitled:2': e('a2') });
    assert.deepEqual(out.scopes.A, { 'untitled:2': e('a2') });
    assert.deepEqual(out.scopes.B, base.scopes.B);
  });
  it('lugar sem rascunho nenhum sai do arquivo; lugar novo entra', () => {
    assert.deepEqual(Object.keys(withScope(base, 'A', {}).scopes), ['B']);
    assert.deepEqual(Object.keys(withScope(base, 'C', { 'untitled:1': e('c') }).scopes).sort(), ['A', 'B', 'C']);
  });
  it('não muda o arquivo de entrada', () => {
    const copy = JSON.stringify(base);
    withScope(base, 'A', {});
    assert.equal(JSON.stringify(base), copy);
  });
});

describe('scopeKey', () => {
  it('arquivo de workspace vale mais que a pasta; sem nada, "" (janela sem pasta)', () => {
    assert.equal(scopeKey('file:///w.code-workspace', 'file:///a'), 'file:///w.code-workspace');
    assert.equal(scopeKey(undefined, 'file:///a'), 'file:///a');
    assert.equal(scopeKey(undefined, undefined), '');
  });
});
