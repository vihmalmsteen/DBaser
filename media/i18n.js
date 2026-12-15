// Translation for the webview pages. The extension puts `window.__I18N = { locale, catalog }` in the page (see core/i18n.ts
// `webviewI18n`); without it (unit tests in Node, an English UI) every text stays as it is written in the source, in English.
//
//   const { t, tn, num } = window.I18n;
//   t('Saved {0} rows', n)                  // key = the English text; {0}, {1}... = placeholders
//   tn('{0} row', '{0} rows', n)            // plural by n (also {0})
//   num(1234567)                            // number in the user's language
//   I18n.configure({ locale, catalog })     // swap the language later (e.g. a notebook renderer that gets the catalog at run time)
(function (root) {
  let data = root.__I18N || { locale: 'en', catalog: {} };
  let catalog = data.catalog || {};
  const format = (message, args) => (args.length === 0 ? message : message.replace(/\{(\d+)\}/g, (all, i) => (Number(i) < args.length ? String(args[Number(i)]) : all)));
  const tagOf = (locale) => {
    const l = String(locale || 'en').toLowerCase();
    if (l === 'en') return 'en-US';
    const parts = l.split('-');
    return parts[1] ? parts[0] + '-' + parts[1].toUpperCase() : parts[0];
  };
  let tag = tagOf(data.locale);
  const t = (message, ...args) => format(Object.prototype.hasOwnProperty.call(catalog, message) ? catalog[message] : message, args);
  const api = {
    locale: data.locale || 'en',
    t,
    tn: (one, other, n, ...args) => (n === 1 ? t(one, n, ...args) : t(other, n, ...args)),
    num: (n, options) => Number(n).toLocaleString(tag, options),
    /** Troca o idioma e o catálogo depois de carregado: vale para todo t()/tn()/num() já distribuído (grade, lógica, painéis). */
    configure(next) {
      data = next || { locale: 'en', catalog: {} };
      catalog = data.catalog || {};
      tag = tagOf(data.locale);
      api.locale = data.locale || 'en';
    },
  };
  root.I18n = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
