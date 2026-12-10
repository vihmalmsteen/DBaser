import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connections';
import { t } from '../core/i18n';
import { tokenOptionsFor } from '../core/completion';
import { isReadOnlyStatement } from '../core/explain';
import { splitStatements, statementAt } from '../core/sql';
import type { Driver, QueryResult, SqlDialect } from '../core/types';
import { changesSchema, describeEdit, invalidateEditCache } from './resultEdit';
import type { ResultsView } from './resultsView';
import { limitOf } from './rowLimit';

/** O que o histórico precisa saber de uma execução. */
export interface RunInfo {
  connectionId: string;
  text: string;
  ok: boolean;
  durationMs: number;
  rows?: number;
  error?: string;
}

export interface Script {
  text: string;
  /** Se informado, executa só o comando que contém este offset. Sem ele, executa todos em sequência. */
  offset?: number;
}

/** Como uma execução se comporta além do padrão (a repetição que vem depois de gravar edições usa tudo isto). */
export interface RunOptions {
  /** `false`: não vai para o histórico (o padrão é gravar). */
  record?: boolean;
  /** Aviso mostrado junto do resultado ("3 changes saved."). */
  notice?: string;
  noticeLevel?: 'info' | 'warn';
  /** Repetição do que já está na tela: a grade mantém a rolagem e não passa pelo "Executando…". */
  keepScroll?: boolean;
  /** Limite de linhas a usar em vez do da configuração (repetir com o mesmo limite do resultado mostrado). */
  limit?: { rows: number; all: boolean };
}

/** Executa SQL numa conexão, mostra o resultado no painel e impede duas consultas simultâneas na mesma conexão. */
export class QueryRunner {
  /** Chamado ao fim de cada execução (menos as de `record: false`): alimenta o histórico. */
  onRun?: (info: RunInfo) => void;
  private readonly running = new Map<string, Driver>();
  /** Conexões em uso (reservadas já na entrada, antes de qualquer espera): uma sessão só faz uma coisa por vez. */
  private readonly busy = new Set<string>();

  constructor(private readonly manager: ConnectionManager, private readonly results: ResultsView) {
    results.onCancel = () => void this.cancel();
  }

  /** Dialeto SQL da conexão (aspas dos nomes, literais), ou `undefined` se ela não é SQL ou não dá para abrir agora. */
  async dialectOf(connectionId: string): Promise<SqlDialect | undefined> {
    try {
      return (await this.manager.driver(connectionId)).dialect;
    } catch {
      return undefined;
    }
  }

  /** Dá para repetir este comando sem risco? Só se for uma consulta SQL que apenas lê (Redis e Mongo ficam de fora: não dá para saber pelo texto). */
  canRepeat(connectionId: string, sql: string): boolean {
    const kind = this.manager.get(connectionId)?.kind;
    if (!kind || kind === 'redis' || kind === 'mongo') return false;
    return isReadOnlyStatement(sql, tokenOptionsFor(kind));
  }

  /** Há uma consulta rodando nesta conexão (ou num banco aberto por dentro dela)? */
  isBusy(connectionId: string): boolean {
    return [...this.busy].some((id) => id === connectionId || id.startsWith(`${connectionId}#`));
  }

  isRunning(): boolean {
    return this.running.size > 0;
  }

  async cancel(): Promise<void> {
    await Promise.all([...this.running.values()].map((d) => d.cancel?.()));
  }

  async run(connectionId: string, script: Script, title: string, options: RunOptions = {}): Promise<QueryResult | undefined> {
    if (this.busy.has(connectionId)) {
      void vscode.window.showWarningMessage(t('A query is already running on this connection.'));
      return undefined;
    }
    this.busy.add(connectionId);
    const work = this.execute(connectionId, script, title, options).finally(() => this.busy.delete(connectionId));
    vscode.window.setStatusBarMessage(t('$(sync~spin) DBaser: running…'), work);
    return work;
  }

  /**
   * Como `exclusive`, mas ESPERA a conexão ficar livre (até `timeoutMs`; passou disso, recusa como ele) em vez de recusar na hora. Para
   * leituras que ninguém pediu agora: as abas reabertas com a janela (diagrama ER e aba de dados da mesma conexão carregam juntos).
   */
  async exclusiveWhenFree<T>(connectionId: string, fn: (driver: Driver) => Promise<T>, timeoutMs = 120_000): Promise<T> {
    const until = Date.now() + timeoutMs;
    while (this.busy.has(connectionId) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    return this.exclusive(connectionId, fn); // sem await entre a checagem e a reserva: ninguém entra no meio
  }

  /**
   * Usa o driver da conexão por um instante, sem mostrar nada no painel de resultados (abas de dados, exportação).
   * Recusa se a conexão já está ocupada; cancelar (`cancel`) também interrompe estes usos.
   */
  async exclusive<T>(connectionId: string, fn: (driver: Driver) => Promise<T>): Promise<T> {
    if (this.busy.has(connectionId)) throw new Error(t('A query is already running on this connection.'));
    this.busy.add(connectionId);
    try {
      const driver = await this.manager.driver(connectionId);
      this.running.set(connectionId, driver);
      return await fn(driver);
    } finally {
      this.running.delete(connectionId);
      this.busy.delete(connectionId);
    }
  }

  private async execute(connectionId: string, script: Script, title: string, options: RunOptions): Promise<QueryResult | undefined> {
    const record = options.record !== false;
    const started = Date.now();
    // consulta longa: o placeholder aparece já (a conexão pode demorar a abrir) e é atualizado com o comando quando se sabe qual é
    if (!options.keepScroll) await this.results.post({ type: 'running', title, startedAt: started });
    let text = script.text;
    try {
      const driver = await this.manager.driver(connectionId);
      this.running.set(connectionId, driver);
      const all = splitStatements(script.text, driver.splitOptions);
      const statements =
        script.offset === undefined ? all : [statementAt(all, script.offset)].filter((s) => s !== undefined);
      if (statements.length === 0) throw new Error(t('There is no SQL command to run.'));
      if (statements.length === 1) text = statements[0]!.text;

      const limit = options.limit ?? limitOf('maxRows');
      const maxRows = limit.rows;
      let last: QueryResult | undefined;
      for (const [i, statement] of statements.entries()) {
        if (!options.keepScroll) {
          await this.results.post({ type: 'running', title, startedAt: started, sql: statement.text, ...(statements.length > 1 ? { step: i + 1, of: statements.length } : {}) });
        }
        try {
          last = await driver.execute(statement.text, { maxRows });
          // `USE`, `SET search_path`, DDL: o que o cache de tabelas editáveis sabe pode ter deixado de valer
          if (changesSchema(statement.text)) invalidateEditCache(driver);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          throw new Error(statements.length > 1 ? t('Command {0} of {1}: {2}', i + 1, statements.length, msg) : msg);
        }
      }
      const shownSql = statements[statements.length - 1]!.text;
      // consulta de uma tabela só com a chave primária no resultado: a grade passa a editar (ou diz por que não dá)
      const { edit, editNote, relations } = await describeEdit(driver, this.manager.get(connectionId)?.kind ?? driver.kind, shownSql, last!);
      await this.results.post(
        {
          type: 'result',
          title,
          result: last!,
          limit,
          ...(edit ? { edit } : {}),
          ...(editNote ? { editNote } : {}),
          ...(relations ? { relations } : {}),
          ...(last!.columns.length === 0 ? { sql: shownSql } : {}),
          ...(options.keepScroll ? { keepScroll: true } : {}),
          ...(options.notice ? { notice: options.notice, noticeLevel: options.noticeLevel ?? 'info' } : {}),
        },
        { connectionId, sql: shownSql },
      );
      if (record) this.onRun?.({ connectionId, text, ok: true, durationMs: Date.now() - started, ...(last!.columns.length > 0 ? { rows: last!.rowCount } : {}) });
      return last;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      await this.results.post({ type: 'error', title, message });
      if (record) this.onRun?.({ connectionId, text, ok: false, durationMs: Date.now() - started, error: message });
      return undefined;
    } finally {
      this.running.delete(connectionId);
    }
  }
}
