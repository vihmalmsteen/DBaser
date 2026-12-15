// Idioma da interface dentro do VS Code de verdade, aberto com --locale=pt-br: o catálogo do host (vscode.l10n) traduz as mensagens da
// extensão, e as páginas (webviews) recebem o idioma e o catálogo delas. Roda por `npm run test:locale`.
import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import type { DbaserApi } from '../../src/extension/extension';
import pkg from '../../package.json';

const step = (msg: string) => console.log(`  ✔ ${msg}`);

export async function run(): Promise<void> {
  const id = `${pkg.publisher}.${pkg.name}`; // o id da extensão vem do package.json (muda quando o publisher mudar)
  const ext = vscode.extensions.getExtension(id);
  assert.ok(ext, `extensão ${id} não encontrada`);
  const api = (await ext.activate()) as DbaserApi;

  assert.equal(vscode.env.language, 'pt-br', 'o VS Code abriu em pt-br');
  const bundle = vscode.l10n.bundle;
  assert.ok(bundle && Object.keys(bundle).length > 0, 'o VS Code carregou l10n/bundle.l10n.pt-br.json');
  assert.equal(bundle['Required.'], 'Obrigatório.');
  step(`o VS Code abriu em pt-br e carregou o catálogo do host (${Object.keys(bundle).length} textos)`);

  // mensagens do host: o formulário de conexão responde em português
  const panel = api.forms.openNew();
  await panel.handle({ type: 'save', kind: 'postgres', name: 'x', values: { host: '', port: 'abc', user: 'postgres' } });
  const errors = panel.sent.filter((m) => m.type === 'errors').at(-1)!.errors as Record<string, string>;
  assert.deepEqual([errors.host, errors.port], ['Obrigatório.', 'Digite um número inteiro.']);
  step('mensagens da extensão saem em português (validação do formulário de conexão)');

  // páginas: o HTML leva o idioma e o catálogo das páginas (media/i18n.js lê window.__I18N)
  const html = panel.panel.webview.html;
  assert.match(html, /<html lang="pt-br">/);
  const m = /window\.__I18N = (\{.*?\});<\/script>/s.exec(html);
  assert.ok(m, 'o HTML da página tem window.__I18N');
  const data = JSON.parse(m![1]!) as { locale: string; catalog: Record<string, string> };
  assert.equal(data.locale, 'pt-br');
  assert.ok(Object.keys(data.catalog).length > 10, `catálogo das páginas carregado (${Object.keys(data.catalog).length} textos)`);
  assert.match(html, /i18n\.js/);
  step(`a página do formulário recebe o idioma e o catálogo dela (${Object.keys(data.catalog).length} textos)`);
  panel.panel.dispose();
}
