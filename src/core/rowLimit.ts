import { num, t } from './i18n';

// ---------------------------------------------------------------------------------------------------------------------
// Quantas linhas trazer: o limite de uma consulta (`dbaser.maxRows`) e o tamanho da página da aba de dados
// (`dbaser.previewRows`). Os dois valem 200 por padrão; 0 quer dizer "todas", e "todas" tem um teto (`dbaser.allRowsLimit`)
// para um SELECT sem WHERE numa tabela gigante não derrubar o VS Code. Parte pura: sem `vscode`.
// ---------------------------------------------------------------------------------------------------------------------

export const DEFAULT_ROWS = 200;
/** Maior número que se aceita digitar (acima disso a pessoa quer "todas"). */
export const MAX_TYPED_ROWS = 100_000_000;
/**
 * Teto das "todas as linhas" quando a configuração não diz outro: o mesmo máximo do "outro valor…" (pedido do usuário em 2026-12-10 —
 * antes era 1 000 000, e "todas" acabava trazendo MENOS que um número digitado).
 */
export const DEFAULT_ALL_ROWS_LIMIT = MAX_TYPED_ROWS;

export interface RowLimit {
  /** Quantas linhas pedir ao banco (para "todas", o teto). */
  rows: number;
  /** A pessoa escolheu "todas" (valor 0 na configuração). */
  all: boolean;
}

const positiveInt = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.floor(v) : undefined);

/** O teto das "todas as linhas": o da configuração se for um inteiro positivo, senão o padrão. */
export const allRowsCeiling = (setting: unknown): number => positiveInt(setting) ?? DEFAULT_ALL_ROWS_LIMIT;

/**
 * O limite que vale a partir do que está na configuração: um inteiro positivo é ele mesmo, 0 é "todas" (até o teto) e
 * qualquer outra coisa (vazio, texto, negativo) volta ao padrão.
 */
export function resolveRowLimit(setting: unknown, ceilingSetting?: unknown, fallback = DEFAULT_ROWS): RowLimit {
  if (typeof setting === 'number' && setting === 0) return { rows: allRowsCeiling(ceilingSetting), all: true };
  return { rows: positiveInt(setting) ?? fallback, all: false };
}

/** O valor da configuração que corresponde a um limite (o inverso de `resolveRowLimit`): 0 para "todas". */
export const limitSetting = (limit: RowLimit): number => (limit.all ? 0 : limit.rows);

export type LimitInput = { ok: true; value: number } | { ok: false; error: string };

const ALL_WORDS = new Set(['todas', 'todos', 'tudo', 'all', '0']);

/**
 * O que a pessoa digitou no campo "outro valor": um inteiro (`500`, `1.000`, `1 000`) ou "todas". `value` 0 = todas.
 * Vírgula não vale (em português é decimal), e agrupamento só em milhares certos (`1.000`, não `1.00`).
 */
export function parseRowLimit(text: string): LimitInput {
  const typed = text.trim().toLowerCase();
  const bad = { ok: false as const, error: t('Enter a whole number (such as 500 or 1000) or "all".') };
  if (typed === '') return bad;
  if (ALL_WORDS.has(typed)) return { ok: true, value: 0 };
  let digits: string;
  if (/^\d+$/.test(typed)) digits = typed;
  else if (/^\d{1,3}([.\s _]\d{3})+$/.test(typed)) digits = typed.replace(/[.\s _]/g, '');
  else return bad;
  const n = Number(digits);
  if (!Number.isSafeInteger(n)) return bad;
  if (n > MAX_TYPED_ROWS) return { ok: false, error: t('Too large (the maximum is {0}). To fetch everything, type "all".', num(MAX_TYPED_ROWS)) };
  return { ok: true, value: n };
}

/**
 * Mudar o limite exige repetir a consulta? Só se o resultado que está na tela foi cortado (há mais linhas no banco) ou se o
 * novo limite é menor que o que já veio. Se veio tudo e o novo limite cabe, nada muda e o banco nem é consultado.
 */
export function needsRerun(shown: { truncated: boolean; rowCount: number }, newRows: number, shownLimit: number | undefined): boolean {
  if (shownLimit !== undefined && shownLimit === newRows) return false;
  return shown.truncated || newRows < shown.rowCount;
}
