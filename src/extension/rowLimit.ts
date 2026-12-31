import * as vscode from 'vscode';
import { wantsAllRows, type ChartConfig } from '../core/charts';
import { num, t } from '../core/i18n';
import { allRowsCeiling, MAX_TYPED_ROWS, needsRerun, parseRowLimit, resolveRowLimit, type RowLimit } from '../core/rowLimit';
import type { QueryRunner } from './runner';
import type { PanelMessage, ResultsView } from './resultsView';

/** `maxRows`: quantas linhas uma consulta traz. `previewRows`: o tamanho da página da aba de dados e da prévia. */
export type LimitKey = 'maxRows' | 'previewRows';

const config = () => vscode.workspace.getConfiguration('dbaser');

/** O limite que vale agora para `key` (0 na configuração = "todas", até o teto `dbaser.allRowsLimit`). */
export function limitOf(key: LimitKey): RowLimit {
  const cfg = config();
  return resolveRowLimit(cfg.get(key), cfg.get('allRowsLimit'));
}

/** O limite de uma célula de notebook: o da configuração ou, se um gráfico dela pede, todas as linhas (até o teto). */
export const cellLimit = (charts: readonly ChartConfig[] | undefined): RowLimit => (wantsAllRows(charts) ? resolveRowLimit(0, config().get('allRowsLimit')) : limitOf('maxRows'));

export const allRowsLimit = (): number => allRowsCeiling(config().get('allRowsLimit'));

/**
 * Grava uma configuração no escopo em que ela já está definida: a do projeto (ou pasta) vence a do usuário, então gravar
 * no usuário não mudaria nada do que se vê. Sem valor definido em lugar nenhum, vai para a do usuário.
 */
export async function saveSetting(key: string, value: unknown): Promise<void> {
  const cfg = config();
  const found = cfg.inspect(key);
  const target =
    found?.workspaceFolderValue !== undefined
      ? vscode.ConfigurationTarget.WorkspaceFolder
      : found?.workspaceValue !== undefined
        ? vscode.ConfigurationTarget.Workspace
        : vscode.ConfigurationTarget.Global;
  await cfg.update(key, value, target);
}

/**
 * O que a pessoa escolheu no botão de limite: um número, `'all'` ou `'ask'` (pergunta). Devolve o valor para a configuração
 * (0 = todas), ou `undefined` se ela desistiu ou veio uma coisa que não é limite. Não grava: quem chama confirma o que precisar antes.
 */
export async function askLimit(key: LimitKey, value: unknown): Promise<number | undefined> {
  if (value === 'all') return 0;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_TYPED_ROWS) return value;
  if (value !== 'ask') return undefined;
  const current = limitOf(key);
  const shown = current.all ? t('all') : String(current.rows);
  const typed = await vscode.window.showInputBox({
    title: key === 'maxRows' ? t('Query row limit') : t('Rows per page'),
    prompt: t('How many rows to fetch? A number (500, 1000) or "all" (up to {0}).', num(allRowsLimit())),
    value: shown,
    valueSelection: [0, shown.length],
    ignoreFocusOut: true,
    validateInput: (typedText) => {
      const r = parseRowLimit(typedText);
      return r.ok ? undefined : r.error;
    },
  });
  if (typed === undefined) return undefined;
  const parsed = parseRowLimit(typed);
  return parsed.ok ? parsed.value : undefined;
}

/**
 * Onde está o resultado cujo limite a pessoa mudou: o painel de resultados ou a saída de uma célula de notebook. A grade é a mesma
 * nos dois; muda só de onde vêm o último resultado/comando e como a consulta é repetida e os avisos chegam à grade.
 */
export interface LimitTarget {
  last?: PanelMessage;
  source?: { connectionId: string; sql: string };
  notify(message: Record<string, unknown>): void;
  /** Repete o comando com o limite que acabou de ser gravado na configuração. */
  rerun(): Promise<void>;
}

/** O botão "Limite" da grade (painel de resultados ou saída de notebook): grava o limite novo e, se for preciso, repete a consulta que está na tela. */
export class QueryLimit {
  constructor(private readonly runner: QueryRunner, private readonly results: ResultsView) {}

  /** O painel de resultados como alvo (lido na hora: o que está nele muda a cada execução). */
  private panel(): LimitTarget {
    const results = this.results;
    const runner = this.runner;
    return {
      last: results.last,
      source: results.source,
      notify: (m) => results.notify(m),
      rerun: async () => {
        const last = results.last;
        const origin = results.source;
        if (last?.type === 'result' && origin) await runner.run(origin.connectionId, { text: origin.sql }, last.title, { record: false });
      },
    };
  }

  /**
   * `dirty`: a grade tem alterações pendentes (resultado editável). Só importa se a consulta vai ser repetida, porque aí a tela é
   * trocada: pergunta antes de descartar e, se a pessoa não quer, o limite nem é gravado (como na aba de dados).
   */
  async change(value: unknown, dirty = false, target: LimitTarget = this.panel()): Promise<void> {
    const setting = await askLimit('maxRows', value);
    if (setting === undefined) return;
    const next = resolveRowLimit(setting, config().get('allRowsLimit'));
    const last = target.last;
    const origin = target.source;
    const repeat = last?.type === 'result' && !!origin && needsRerun(last.result, next.rows, last.limit?.rows);
    if (repeat && dirty && this.runner.canRepeat(origin.connectionId, origin.sql) && !(await this.confirmDiscard(target))) return;
    await saveSetting('maxRows', setting);
    if (!repeat || !origin) return;
    if (!this.runner.canRepeat(origin.connectionId, origin.sql)) {
      void vscode.window.showInformationMessage(
        t('Limit saved ({0}). The command was not repeated because it may write to the database (or is not an SQL query): it applies on the next run.', next.all ? t('all rows') : num(next.rows)),
      );
      return;
    }
    await target.rerun();
  }

  /** Há alterações pendentes e a tela vai ser trocada: pergunta antes de descartá-las. `false` = a pessoa quer mantê-las. */
  async confirmDiscard(target: LimitTarget): Promise<boolean> {
    const discard = t('Discard');
    const ok = await vscode.window.showWarningMessage(t('There are unsaved changes. Discard them?'), { modal: true }, discard);
    if (ok === discard) return true;
    target.notify({ type: 'table:status', level: 'warn', message: t('Changes kept.') });
    return false;
  }
}
