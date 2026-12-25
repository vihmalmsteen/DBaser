// ---------------------------------------------------------------------------------------------------------------------
// Internationalization (i18n) without `vscode`: user-visible text is written in ENGLISH at the call site and translated by catalogs.
//
//   t('Connected to {0}', name)                          → "Conectado a Ana" in Portuguese
//   tn('{0} row', '{0} rows', count)                     → plural by count (also {0})
//   num(1234567)                                         → "1,234,567" in English, "1.234.567" in Portuguese
//
// The first argument of t/tn must be a plain string literal (the catalog key is the English text itself; `{0}`, `{1}`... are the
// placeholders) so that `scripts/i18n.mjs` can extract it. The extension plugs `vscode.l10n.t` in as the translator (see
// extension/i18nSetup.ts); everywhere else (unit tests, a future CLI) the text stays English.
// ---------------------------------------------------------------------------------------------------------------------

export type Translator = (message: string, args: readonly unknown[]) => string;

/** Replaces `{0}`, `{1}`... with the arguments (a placeholder with no argument stays as it is). */
export const format = (message: string, args: readonly unknown[]): string =>
  args.length === 0 ? message : message.replace(/\{(\d+)\}/g, (all, i: string) => (Number(i) < args.length ? String(args[Number(i)]) : all));

let translator: Translator = format;
let currentLocale = 'en';
let webviewCatalog: Record<string, string> = {};

/** Translated text for `message` (the English source). Do not call with a variable: the key must be a literal. */
export function t(message: string, ...args: unknown[]): string {
  return translator(message, args);
}

/** Plural: `one` when `n === 1`, otherwise `other`; `{0}` is `n` in both. Both texts are catalog keys. */
export function tn(one: string, other: string, n: number, ...args: unknown[]): string {
  return n === 1 ? translator(one, [n, ...args]) : translator(other, [n, ...args]);
}

/** The tag `Intl` understands for the current language ("en" → "en-US", "pt-br" → "pt-BR"). */
export function localeTag(locale: string = currentLocale): string {
  const l = locale.toLowerCase();
  if (l === 'en') return 'en-US';
  const [lang, region] = l.split('-');
  return region ? `${lang}-${region.toUpperCase()}` : lang!;
}

export const locale = (): string => currentLocale;

/** A number written the way the current language does (thousands separator, decimal mark). */
export function num(n: number, options?: Intl.NumberFormatOptions): string {
  return n.toLocaleString(localeTag(), options);
}

/** A date written the way the current language does. */
export function dateText(date: Date | string | number, options?: Intl.DateTimeFormatOptions): string {
  return new Date(date).toLocaleDateString(localeTag(), options);
}

/** Plugs in a translator (the extension passes `vscode.l10n.t`) and the language; `catalog` is the strings for the webview pages. */
export function setTranslator(fn: Translator, language: string, catalog: Record<string, string> = {}): void {
  translator = fn;
  currentLocale = language;
  webviewCatalog = catalog;
}

/** A translator from a plain catalog (English text → translation): used by the unit tests and by the webview catalog loader. */
export function catalogTranslator(catalog: Readonly<Record<string, string>>): Translator {
  return (message, args) => format(Object.prototype.hasOwnProperty.call(catalog, message) ? catalog[message]! : message, args);
}

/** Back to English with no catalog (unit tests restore this). */
export function resetTranslator(): void {
  translator = format;
  currentLocale = 'en';
  webviewCatalog = {};
}

/** Text safe inside HTML (element content or a quoted attribute): HTML built in TypeScript writes `${escapeHtml(t('Save'))}`. */
export const escapeHtml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** JSON safe to place inside an inline <script>. */
export const safeJson = (value: unknown): string => JSON.stringify(value).replace(/</g, String.fromCharCode(92) + "u003c").split(String.fromCharCode(0x2028)).join(String.fromCharCode(92) + "u2028").split(String.fromCharCode(0x2029)).join(String.fromCharCode(92) + "u2029");

/** The language and the translated texts a webview gets (a notebook renderer has no page of its own: the extension sends them with each output). */
export const webviewI18nData = (): { locale: string; catalog: Record<string, string> } => ({ locale: currentLocale, catalog: webviewCatalog });

/** The two <script> tags every webview page starts with: the language and the translated texts, then `media/i18n.js` (window.I18n). */
export function webviewI18n(nonce: string, asUri: (file: string) => unknown): string {
  return `<script nonce="${nonce}">window.__I18N = ${safeJson({ locale: currentLocale, catalog: webviewCatalog })};</script>\n<script nonce="${nonce}" src="${String(asUri('i18n.js'))}"></script>`;
}
