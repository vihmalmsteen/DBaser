// Processo filho do driver SQLite. Fala com o pai por IPC: { id, method, args } → { id, result } | { id, error }.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { catalogTranslator, setTranslator, t } from '../core/i18n';

// Este processo não tem `vscode` (nem o tradutor do host): o pai diz o idioma da interface em DBASER_LANG e o catálogo do host é lido daqui.
// Fica antes do `require` do motor porque há textos montados quando o módulo carrega (os nomes das pastas da árvore).
const language = process.env.DBASER_LANG;
if (language) {
  for (const name of [language, language.split('-')[0] === 'pt' ? 'pt-br' : '']) {
    try {
      setTranslator(catalogTranslator(JSON.parse(readFileSync(join(__dirname, '..', 'l10n', `bundle.l10n.${name}.json`), 'utf8')) as Record<string, string>), language);
      break;
    } catch {
      /* sem catálogo para este nome: tenta o próximo ou fica em inglês */
    }
  }
}

const { SqliteEngine } = require('./sqliteEngine') as typeof import('./sqliteEngine');
const engine = new SqliteEngine();
const METHODS = new Set(['open', 'close', 'children', 'browse', 'definition', 'execute', 'tableInfo']);

process.on('message', (msg: { id: number; method: string; args: unknown[] }) => {
  try {
    if (!METHODS.has(msg.method)) throw new Error(t('Unknown method: {0}', msg.method));
    const fn = engine[msg.method as 'open'] as (...args: unknown[]) => unknown;
    process.send?.({ id: msg.id, result: fn.apply(engine, msg.args) ?? null });
  } catch (e) {
    process.send?.({ id: msg.id, error: e instanceof Error ? e.message : String(e) });
  }
});

// Se o host de extensões morrer, o canal IPC fecha: não deixa processo órfão.
process.on('disconnect', () => process.exit(0));
