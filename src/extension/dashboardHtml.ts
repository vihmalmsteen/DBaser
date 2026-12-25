import { randomBytes } from 'node:crypto';
import { locale, webviewI18n } from '../core/i18n';

/**
 * A página de um painel (sem `vscode`: os testes de navegador montam a mesma). `asUri`: os arquivos de media/; `script`: o módulo de
 * renderer/dashboard.mjs, que carrega sozinho as bibliotecas de gráficos e mapas (por isso o endereço da extensão em `script-src`).
 */
export function dashboardHtml(webview: { cspSource: string }, asUri: (file: string) => unknown, script: unknown): string {
  const nonce = randomBytes(16).toString('base64');
  return `<!DOCTYPE html>
<html lang="${locale()}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src ${webview.cspSource} 'nonce-${nonce}'; img-src data: blob:;">
<link rel="stylesheet" href="${String(asUri('dashboard.css'))}">
</head>
<body>
<div id="app"></div>
${webviewI18n(nonce, asUri)}
<script type="module" nonce="${nonce}" src="${String(script)}"></script>
</body>
</html>`;
}
