import { randomBytes } from 'node:crypto';
import type * as vscode from 'vscode';
import { locale, webviewI18n } from '../core/i18n';

/**
 * HTML do grid (painel de resultados e abas de dados de tabela). O esqueleto da grade é montado pelo JavaScript
 * (`media/results.js`, `DBaserGrid.mount`, chamado por `media/gridpage.js` dentro de `#app`), o mesmo que o renderizador de
 * saídas de notebook usa. Os ganchos de teste da webview (`data-test`) só existem quando a extensão roda sob os testes de
 * integração (DBASER_TEST_HOOKS=1).
 */
export function gridHtml(webview: vscode.Webview, media: vscode.Uri, asUri: (file: string) => vscode.Uri): string {
  const nonce = randomBytes(16).toString('base64');
  const test = process.env.DBASER_TEST_HOOKS === '1' ? ' data-test="1"' : '';
  return `<!DOCTYPE html>
<html lang="${locale()}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${asUri('results.css')}">
</head>
<body${test}>
<div id="app"></div>
${webviewI18n(nonce, asUri)}
<script nonce="${nonce}" src="${asUri('gridlogic.js')}"></script>
<script nonce="${nonce}" src="${asUri('peek.js')}"></script>
<script nonce="${nonce}" src="${asUri('results.js')}"></script>
<script nonce="${nonce}" src="${asUri('gridpage.js')}"></script>
</body>
</html>`;
}
