// As páginas (grid e formulário de conexão) em português, no navegador de verdade: o HTML sai com o idioma e o catálogo do idioma
// (`l10n/webview.pt-br.json`, o mesmo que a extensão carrega quando o VS Code abre em pt-br) e os textos que o JavaScript das páginas
// monta (botões, menus, avisos) têm de sair traduzidos, sem erro de JavaScript. O resto da suíte roda em inglês, o padrão.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { catalogTranslator, resetTranslator, setTranslator } from '../../src/core/i18n';
import { builtinFactories } from '../../src/drivers';
import { available, launch, openForm, openGrid, result } from './harness';

const avail = available();
if (!avail.ok) console.log(`  ↷ testes das páginas em português no navegador pulados: ${avail.why}`);
const skip = avail.ok ? false : 'sem navegador/driver';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'l10n');
const host = JSON.parse(readFileSync(join(root, 'bundle.l10n.pt-br.json'), 'utf8')) as Record<string, string>;
const web = JSON.parse(readFileSync(join(root, 'webview.pt-br.json'), 'utf8')) as Record<string, string>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let browser: any;
before(async () => {
  if (avail.ok) browser = await launch(avail.exe);
  setTranslator(catalogTranslator(host), 'pt-br', web);
});
after(async () => {
  resetTranslator();
  await browser?.close();
});

describe('páginas em português', { skip }, () => {
  it('o grid: <html lang>, botão de limite, estatísticas e menu saem em português', async () => {
    const g = await openGrid(browser);
    try {
      await g.send({ ...result(200, { truncated: true }), limit: { rows: 200, all: false } });
      await g.page.waitForSelector('.cell[data-r="3"]');
      assert.equal(await g.page.evaluate('document.documentElement.lang'), 'pt-br');
      assert.equal(await g.page.evaluate('window.I18n.locale'), 'pt-br');
      assert.equal(await g.page.locator('#limit').innerText(), 'Limite: 200 ▾');
      assert.match(await g.page.locator('#stats').innerText(), /^200\+ linhas · /);
      await g.page.locator('#limit').click();
      await g.page.waitForSelector('#menu:not([hidden])');
      const menu = await g.page.locator('#menu').innerText();
      assert.match(menu, /Todas as linhas/);
      assert.doesNotMatch(menu, /All rows/);
      assert.deepEqual(g.errors, [], 'a página não pode ter erros de JavaScript');
    } finally {
      await g.close();
    }
  });

  it('o formulário de conexão: rodapé, tipos e validação saem em português', async () => {
    const kinds = builtinFactories.map((f) => ({ kind: f.kind, label: f.label, icon: f.icon ?? 'database', fields: f.fields }));
    const f = await openForm(browser);
    try {
      await f.page.waitForFunction('window.__sent.length > 0');
      await f.send({ type: 'init', mode: 'new', kinds });
      assert.equal(await f.page.evaluate('document.documentElement.lang'), 'pt-br');
      await f.page.waitForSelector('.tile');
      await f.page.locator('.tile', { hasText: 'PostgreSQL' }).first().click();
      await f.page.waitForSelector('#save');
      const footer = await f.page.locator('.footer').innerText();
      assert.ok(footer.includes(web['Test']!) && footer.includes(web['Save']!), `rodapé em português: ${footer}`);
      assert.ok(!/\bSave\b/.test(footer), `o rodapé não pode ficar em inglês: ${footer}`);
      await f.page.locator('#save').click();
      assert.equal(await f.page.locator('#status').innerText(), web['Saving…']);
      await f.send({ type: 'errors', errors: { host: host['Required.'] } }); // a extensão (em português) recusa o campo
      assert.equal(await f.page.locator('#status').innerText(), web['Fix the highlighted fields.']);
      assert.deepEqual(f.errors, [], 'a página não pode ter erros de JavaScript');
    } finally {
      await f.close();
    }
  });
});
