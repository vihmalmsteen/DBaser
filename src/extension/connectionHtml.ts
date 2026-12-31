import { randomBytes } from 'node:crypto';
import type * as vscode from 'vscode';
import { escapeHtml, locale, t, webviewI18n } from '../core/i18n';

/** HTML do formulário de conexão (uma aba do editor; ver media/connection.js). A página é montada pelo JavaScript a partir da mensagem `init`. */
export function connectionHtml(webview: vscode.Webview, asUri: (file: string) => vscode.Uri): string {
  const nonce = randomBytes(16).toString('base64');
  return `<!DOCTYPE html>
<html lang="${locale()}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${asUri('connection.css')}">
</head>
<body>
<main id="app"><p class="muted">${escapeHtml(t('Loading…'))}</p></main>
${webviewI18n(nonce, asUri)}
<script nonce="${nonce}" src="${asUri('connection.js')}"></script>
</body>
</html>`;
}
