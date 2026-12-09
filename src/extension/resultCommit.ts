import { tn } from '../core/i18n';
import { applyResultChanges } from './resultEdit';
import type { ResultsView } from './resultsView';
import type { QueryRunner } from './runner';

/**
 * Grava as edições da grade do painel de resultados. A webview manda `{type:'commit', changes}` (nomes de coluna do resultado); aqui elas
 * viram UPDATE/INSERT/DELETE pela chave primária numa transação (como a aba de dados), a consulta é repetida com o mesmo limite de linhas
 * e a grade recebe o resultado novo com o aviso. Se a gravação falha, nada muda no banco e o que a pessoa digitou continua na tela.
 * Nem as gravações nem a repetição vão para o histórico.
 */
export class ResultCommit {
  constructor(private readonly runner: QueryRunner, private readonly results: ResultsView) {}

  async commit(changes: unknown): Promise<void> {
    const { edit, source, last } = this.results;
    // a grade já mostra outra coisa (ou só um erro): não há o que gravar
    if (!edit || !source || last?.type !== 'result') return;
    try {
      // uma operação por conexão: se há uma consulta rodando, recusa (a pessoa tenta de novo)
      const { statements } = await this.runner.exclusive(source.connectionId, (driver) => applyResultChanges(driver, edit, undefined, changes));
      await this.runner.run(source.connectionId, { text: source.sql }, last.title, {
        record: false,
        keepScroll: true,
        notice: tn('{0} change saved.', '{0} changes saved.', statements),
        noticeLevel: 'info',
        ...(last.limit ? { limit: last.limit } : {}),
      });
    } catch (e) {
      // a transação foi desfeita: o que foi digitado fica na tela para corrigir
      this.results.notify({ type: 'table:status', level: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  }
}
