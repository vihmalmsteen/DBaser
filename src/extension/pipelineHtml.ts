import { randomBytes } from 'node:crypto';
import { escapeHtml, locale, t, webviewI18n } from '../core/i18n';

/** A página da vista "Pipeline" (sem `vscode`: os testes de navegador montam a mesma página com os arquivos de media/). */
export function pipelineHtml(webview: { cspSource: string }, asUri: (file: string) => unknown): string {
  const nonce = randomBytes(16).toString('base64');
  const test = process.env.DBASER_TEST_HOOKS === '1' ? ' data-test="1"' : '';
  const b = (id: string, label: string, title: string, cls = '') => `<button id="${id}"${cls ? ` class="${cls}"` : ''} title="${escapeHtml(title)}">${escapeHtml(label)}</button>`;
  return `<!DOCTYPE html>
<html lang="${locale()}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${String(asUri('pipeline.css'))}">
</head>
<body${test}>
<div id="bar">
<span id="title"></span>
${b('run', t('▶ Run'), t('Run the selected cell (Enter; double-click on a node)'), 'primary')}
${b('up', t('⇤ With upstream'), t('Run everything the selected cell depends on, then the cell (Shift+Enter)'))}
${b('down', t('⇥ With downstream'), t('Run the selected cell, then everything that depends on it'))}
${b('all', t('Run all'), t('Run every cell, in order'))}
<span class="spacer"></span>
<span class="legend" title="${escapeHtml(t('The color of the stripe says where the node runs'))}"><i class="lg remote"></i>${escapeHtml(t('connection'))}<i class="lg local"></i>Local<i class="lg python"></i>Python<i class="lg write"></i>${escapeHtml(t('write'))}</span>
<span id="info"></span>
<label class="check" title="${escapeHtml(t('Show the cells that use no other cell and that no other cell uses (DDL, one-off queries). Hidden ones still run with "Run all".'))}"><input type="checkbox" id="alone" checked>${escapeHtml(t('Standalone nodes'))}</label>
${b('fit', t('Fit'), t('Fit the graph to the panel'))}
<span id="zoom">100%</span>
</div>
<div id="stage">
<svg id="canvas" xmlns="http://www.w3.org/2000/svg"><defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z"/></marker></defs><g id="viewport"><g id="edges"></g><g id="nodes"></g></g></svg>
<div id="empty"></div>
</div>
${webviewI18n(nonce, asUri)}
<script nonce="${nonce}" src="${String(asUri('pipelinelogic.js'))}"></script>
<script nonce="${nonce}" src="${String(asUri('pipeline.js'))}"></script>
</body>
</html>`;
}
