import { randomBytes } from 'node:crypto';
import type * as vscode from 'vscode';
import { escapeHtml, locale, t, tn, webviewI18n } from '../core/i18n';

/** HTML do diagrama ER. O desenho e os gestos ficam em `media/erd.js`; os ganchos de teste (`data-test`) só existem com DBASER_TEST_HOOKS=1. */
export function erdHtml(webview: vscode.Webview, asUri: (file: string) => vscode.Uri): string {
  const nonce = randomBytes(16).toString('base64');
  const test = process.env.DBASER_TEST_HOOKS === '1' ? ' data-test="1"' : '';
  return `<!DOCTYPE html>
<html lang="${locale()}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; img-src data:; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${asUri('erd.css')}">
</head>
<body${test}>
<div id="bar">
<input id="search" type="text" spellcheck="false" placeholder="${escapeHtml(t('Search table… (Enter goes to the next)'))}">
<span class="focusbox"><button id="focus" title="${escapeHtml(t('Show only the neighborhood of the selection (shortcut: F)'))}">${escapeHtml(t('Focus'))}</button><select id="depth" title="${escapeHtml(t('How many levels of relationships from the selection'))}"><option value="1">${escapeHtml(tn('{0} level', '{0} levels', 1))}</option><option value="2" selected>${escapeHtml(tn('{0} level', '{0} levels', 2))}</option><option value="3">${escapeHtml(tn('{0} level', '{0} levels', 3))}</option><option value="4">${escapeHtml(tn('{0} level', '{0} levels', 4))}</option><option value="99">${escapeHtml(t('every level'))}</option></select><select id="dir" title="${escapeHtml(t('Which relationships to follow from the selection'))}"><option value="both">${escapeHtml(t('parents and children'))}</option><option value="out">${escapeHtml(t('parents only (what it references)'))}</option><option value="in">${escapeHtml(t('children only (what references it)'))}</option></select></span>
<button id="unfocus" hidden title="${escapeHtml(t('Back to the whole diagram'))}">${escapeHtml(t('Exit focus ×'))}</button>
<button id="mode" title="${escapeHtml(t('Show all columns or only key columns (PK/FK)'))}">${escapeHtml(t('Columns: all'))}</button>
<button id="group" hidden title="${escapeHtml(t('Draw a box around the tables of each schema'))}">${escapeHtml(t('Group: by schema'))}</button>
<label title="${escapeHtml(t('Show the views in the diagram'))}"><input id="views" type="checkbox" checked> ${escapeHtml(t('Views'))}</label>
<button id="relayout" title="${escapeHtml(t('Redo the automatic layout (discards the positions you arranged)'))}">${escapeHtml(t('Rearrange'))}</button>
<button id="fit" title="${escapeHtml(t('Fit the diagram to the window'))}">${escapeHtml(t('Fit'))}</button>
<button id="zoomout" title="${escapeHtml(t('Zoom out'))}">−</button><span id="zoom">100%</span><button id="zoomin" title="${escapeHtml(t('Zoom in'))}">+</button>
<span class="spacer"></span>
<span id="info"></span>
<button id="mermaid" title="${escapeHtml(t('Copies the diagram as Mermaid (of the selected tables; with no selection, of all)'))}">Mermaid</button><button id="ddl" title="${escapeHtml(t('Copies the full DDL read from the database (defaults, identity, checks, indexes, foreign keys) of the selected tables; with no selection, of all'))}">DDL</button>
<button id="details" class="on" title="${escapeHtml(t('Selection details panel'))}">${escapeHtml(t('Details'))}</button>
<button id="reload" title="${escapeHtml(t('Read the schema again'))}">${escapeHtml(t('Refresh'))}</button>
<button id="exp-svg" title="${escapeHtml(t('Save as a vector image (SVG)'))}">SVG</button><button id="exp-png" title="${escapeHtml(t('Save as a PNG image'))}">PNG</button>
</div>
<div id="main">
<div id="stage">
<svg id="canvas" xmlns="http://www.w3.org/2000/svg"><g id="viewport"><g id="groups"></g><g id="edges"></g><g id="tables"></g></g></svg>
<div id="empty"></div>
<div id="note"></div>
<div id="tip" hidden></div>
</div>
<div id="sidesplit" hidden title="${escapeHtml(t('Drag to change the width of the panel (double-click: default width)'))}"></div>
<aside id="side" hidden></aside>
</div>
${webviewI18n(nonce, asUri)}
<script nonce="${nonce}" src="${asUri('erdlogic.js')}"></script>
<script nonce="${nonce}" src="${asUri('erd.js')}"></script>
</body>
</html>`;
}
