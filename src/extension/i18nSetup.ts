import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { setTranslator } from '../core/i18n';

// Imported FIRST by extension.ts: it plugs the translator in before any other module runs, so even texts built at module level
// are translated. Strings of the extension host go through `vscode.l10n.t` (catalog: l10n/bundle.l10n.<language>.json, found through
// "l10n" in package.json); strings of the webview pages come from l10n/webview.<language>.json, read here and handed to each page.

/** Languages without their own catalog use the closest one we have. */
const FALLBACK: Record<string, string> = { pt: 'pt-br', 'pt-pt': 'pt-br' };

function webviewCatalog(language: string): Record<string, string> {
  for (const name of [language, FALLBACK[language], FALLBACK[language.split('-')[0]!]]) {
    if (!name) continue;
    try {
      // the bundle is out/extension.js; the catalogs are in l10n/ beside out/
      return JSON.parse(readFileSync(join(__dirname, '..', 'l10n', `webview.${name}.json`), 'utf8')) as Record<string, string>;
    } catch {
      /* no catalog for this language: try the next, or stay in English */
    }
  }
  return {};
}

const language = vscode.env.language.toLowerCase();
setTranslator((message, args) => vscode.l10n.t(message, ...(args as Array<string | number | boolean>)), language, webviewCatalog(language));
