// Translation plumbing: the host `t`/`tn`/`num`, the webview `window.I18n`, the HTML tags, and the catalog checks (scripts/i18n.mjs).
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { catalogTranslator, dateText, format, locale, localeTag, num, resetTranslator, setTranslator, t, tn, webviewI18n } from '../src/core/i18n';

const require = createRequire(import.meta.url);
const root = join(import.meta.dirname, '..');
after(() => resetTranslator());

describe('i18n do código (src/core/i18n.ts)', () => {
  it('sem catálogo o texto fica em inglês e os {n} são preenchidos; marcador sem argumento fica como está', () => {
    resetTranslator();
    assert.equal(t('Saved {0} rows to {1}', 3, 'a.csv'), 'Saved 3 rows to a.csv');
    assert.equal(t('Only {0} and {1}', 'x'), 'Only x and {1}');
    assert.equal(t('Plain text'), 'Plain text');
    assert.equal(tn('{0} row', '{0} rows', 1), '1 row');
    assert.equal(tn('{0} row', '{0} rows', 0), '0 rows');
    assert.equal(tn('{0} row of {1}', '{0} rows of {1}', 5, 'users'), '5 rows of users');
    assert.equal(format('{1} before {0}', ['a', 'b']), 'b before a');
    assert.equal(locale(), 'en');
    assert.equal(num(1234567.5), '1,234,567.5');
  });

  it('com um catálogo (pt-br) traduz a chave em inglês; o que não está no catálogo continua em inglês; plural usa as duas chaves', () => {
    setTranslator(catalogTranslator({ 'Saved {0} rows to {1}': 'Gravadas {0} linhas em {1}', '{0} row': '{0} linha', '{0} rows': '{0} linhas', 'Backwards {1} {0}': '{1} depois {0}' }), 'pt-br');
    assert.equal(t('Saved {0} rows to {1}', 3, 'a.csv'), 'Gravadas 3 linhas em a.csv');
    assert.equal(t('Not in the catalog {0}', 1), 'Not in the catalog 1');
    assert.equal(t('Backwards {1} {0}', 'a', 'b'), 'b depois a', 'a ordem dos marcadores pode mudar na tradução');
    assert.equal(tn('{0} row', '{0} rows', 1), '1 linha');
    assert.equal(tn('{0} row', '{0} rows', 2), '2 linhas');
    assert.equal(locale(), 'pt-br');
    assert.equal(num(1234567.5), '1.234.567,5');
    assert.equal(localeTag('pt-br'), 'pt-BR');
    assert.equal(localeTag('en'), 'en-US');
    assert.equal(localeTag('zh-cn'), 'zh-CN');
    assert.match(dateText('2026-12-08T12:00:00Z'), /^0?8\/12\/2026$/);
    resetTranslator();
    assert.match(dateText('2026-12-08T12:00:00Z'), /^12\/8\/2026$/);
  });

  it('as páginas recebem o idioma e o catálogo num <script> seguro e carregam media/i18n.js', () => {
    setTranslator(catalogTranslator({}), 'pt-br', { 'Save': 'Salvar', 'Close </script>': 'Fechar </script>' });
    const html = webviewI18n('NONCE', (f) => `vscode://x/${f}`);
    assert.match(html, /<script nonce="NONCE">window\.__I18N = \{"locale":"pt-br","catalog":\{/);
    assert.ok(!html.includes('Close </script>'), 'um </script> dentro do catálogo não pode fechar a tag');
    assert.match(html, /<script nonce="NONCE" src="vscode:\/\/x\/i18n\.js"><\/script>/);
    resetTranslator();
  });
});

describe('i18n da página (media/i18n.js)', () => {
  const load = (data?: unknown) => {
    const g = globalThis as { __I18N?: unknown };
    g.__I18N = data;
    delete require.cache[require.resolve('../media/i18n.js')];
    const api = require('../media/i18n.js') as { t(m: string, ...a: unknown[]): string; tn(o: string, p: string, n: number, ...a: unknown[]): string; num(n: number): string; locale: string };
    delete g.__I18N;
    return api;
  };

  it('sem catálogo: inglês, {n}, plural e números em inglês', () => {
    const I = load();
    assert.equal(I.t('Rows: {0}', 5), 'Rows: 5');
    assert.equal(I.tn('{0} cell', '{0} cells', 1), '1 cell');
    assert.equal(I.tn('{0} cell', '{0} cells', 3), '3 cells');
    assert.equal(I.num(1234.5), '1,234.5');
  });

  it('com catálogo pt-br: traduz, formata e usa os números do idioma; texto fora do catálogo fica em inglês', () => {
    const I = load({ locale: 'pt-br', catalog: { 'Rows: {0}': 'Linhas: {0}', '{0} cell': '{0} célula', '{0} cells': '{0} células' } });
    assert.equal(I.t('Rows: {0}', 5), 'Linhas: 5');
    assert.equal(I.tn('{0} cell', '{0} cells', 3), '3 células');
    assert.equal(I.t('constructor'), 'constructor', 'uma chave com nome de propriedade de Object não vaza do protótipo');
    assert.equal(I.num(1234.5), '1.234,5');
    assert.equal(I.locale, 'pt-br');
  });
});

describe('catálogos e package.nls (scripts/i18n.mjs)', () => {
  it('todo t()/tn() do código tem tradução, os marcadores batem, nenhum `t` é variável local e o package.nls está completo', async () => {
    const mod = (await import(pathToFileURL(join(root, 'scripts', 'i18n.mjs')).href)) as { merge(): string[]; check(): { errors: string[]; warnings: string[] } };
    assert.deepEqual(mod.merge(), [], 'fragmentos sem conflito');
    const { errors } = mod.check();
    assert.deepEqual(errors, []);
  });
});
