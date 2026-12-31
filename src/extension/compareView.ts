import * as vscode from 'vscode';
import { commonColumns, compareSides, differenceCount, diffText, syncScript, type CompareResult, type SyncTarget } from '../core/compare';
import type { ConnectionManager } from '../core/connections';
import { num, t, tn } from '../core/i18n';
import { buildSelect, editableColumn, pathLabel } from '../core/table';
import type { Driver, NodeRef, QueryResult, TableInfo } from '../core/types';
import type { EditorBindings } from './editorBindings';
import type { QueryRunner } from './runner';

interface Source {
  connectionId: string;
  ref: NodeRef;
  /** Como aparece nas mensagens: "conexão · esquema.tabela". */
  label: string;
}

/** Conteúdo dos documentos de diferenças (esquema `dbaser-diff:`): somente leitura, sem "salvar?" ao fechar. */
class DiffDocs implements vscode.TextDocumentContentProvider {
  static readonly scheme = 'dbaser-diff';
  private readonly docs = new Map<string, string>();
  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.docs.get(uri.path) ?? '';
  }
  set(uri: vscode.Uri, text: string): void {
    this.docs.set(uri.path, text);
  }
}

/**
 * Comparar dados de duas tabelas (até de bancos diferentes): "Selecionar para comparar" numa, "Comparar com a selecionada"
 * na outra. As diferenças abrem no editor de diff do próprio VS Code, e dá para gerar o script que iguala um lado ao outro.
 */
export class DataCompare implements vscode.Disposable {
  private selected?: Source;
  private readonly docs = new DiffDocs();
  private readonly registration = vscode.workspace.registerTextDocumentContentProvider(DiffDocs.scheme, this.docs);
  private counter = 0;
  /** Último resultado (os testes de integração leem). */
  last?: { result: CompareResult; a: Source; b: Source; script: (target: 'a' | 'b') => string };

  constructor(
    private readonly manager: ConnectionManager,
    private readonly runner: QueryRunner,
    private readonly bindings: EditorBindings,
  ) {}

  dispose(): void {
    this.registration.dispose();
  }

  private label(connectionId: string, ref: NodeRef): string {
    return `${this.manager.get(connectionId)?.name ?? '?'} · ${pathLabel(ref.path)}`;
  }

  select(connectionId: string, ref: NodeRef): void {
    this.selected = { connectionId, ref, label: this.label(connectionId, ref) };
    void vscode.commands.executeCommand('setContext', 'dbaser.compareSelected', true);
    void vscode.window.setStatusBarMessage(t('DBaser: "{0}" chosen for comparison. Use "Compare Data with the Selected One" on the other table.', this.selected.label), 8000);
  }

  clear(): void {
    this.selected = undefined;
    void vscode.commands.executeCommand('setContext', 'dbaser.compareSelected', false);
  }

  /** Comparação completa, com as perguntas ao usuário. Devolve o resultado (ou undefined se cancelou/falhou). */
  async compareWith(connectionId: string, ref: NodeRef): Promise<CompareResult | undefined> {
    const a = this.selected;
    if (!a) {
      void vscode.window.showInformationMessage(t('First choose table A with "Select to Compare Data".'));
      return undefined;
    }
    const b: Source = { connectionId, ref, label: this.label(connectionId, ref) };
    try {
      return await this.run(a, b);
    } catch (e) {
      void vscode.window.showErrorMessage(t('Compare data: {0}', e instanceof Error ? e.message : e));
      return undefined;
    }
  }

  private async info(source: Source): Promise<{ driver: Driver; info: TableInfo }> {
    return this.runner.exclusive(source.connectionId, async (driver) => {
      if (!driver.tableInfo || !driver.dialect) throw new Error(t('"{0}" does not support data comparison (only tables and views from SQL databases and files).', source.label));
      return { driver, info: await driver.tableInfo(source.ref) };
    });
  }

  private async read(source: Source, info: TableInfo, keys: string[], columns: string[], max: number): Promise<QueryResult> {
    return this.runner.exclusive(source.connectionId, async (driver) => {
      const dialect = driver.dialect!;
      const sql = buildSelect(
        { path: info.path, columns: info.columns, primaryKey: [] },
        { page: 0, pageSize: max, sort: keys.map((column) => ({ column: info.columns.find((c) => c.name.toLowerCase() === column.toLowerCase())?.name ?? column, desc: false })) },
        dialect,
      ).replace(/^SELECT \*/i, `SELECT ${columns.map((c) => dialect.quote(info.columns.find((x) => x.name.toLowerCase() === c.toLowerCase())?.name ?? c)).join(', ')}`);
      const result = await driver.execute(sql, { maxRows: max + 1 });
      if (result.rows.length > max) throw new Error(t('"{0}" has more than {1} rows (limit dbaser.compareMaxRows). Raise the limit or compare smaller parts.', source.label, num(max)));
      return result;
    });
  }

  private async run(a: Source, b: Source): Promise<CompareResult | undefined> {
    const [infoA, infoB] = [await this.info(a), await this.info(b)];
    const common = commonColumns(infoA.info.columns, infoB.info.columns);
    if (common.length === 0) throw new Error(t('The two tables have no column with the same name.'));

    const pk = infoA.info.primaryKey.length > 0 ? infoA.info.primaryKey : infoB.info.primaryKey;
    const preselected = new Set(pk.map((k) => k.toLowerCase()));
    const picked = await vscode.window.showQuickPick(
      common.map((name) => ({ label: name, picked: preselected.has(name.toLowerCase()), description: infoA.info.columns.find((c) => c.name === name)?.type })),
      { title: t('Compare "{0}" with "{1}"', a.label, b.label), placeHolder: t('Columns that identify each row (the key); check at least one'), canPickMany: true },
    );
    if (!picked || picked.length === 0) return undefined;
    const keys = picked.map((p) => p.label);

    const max = vscode.workspace.getConfiguration('dbaser').get<number>('compareMaxRows', 200_000);
    const resultA = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('Reading {0}…', a.label) }, () => this.read(a, infoA.info, keys, common, max));
    const resultB = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('Reading {0}…', b.label) }, () => this.read(b, infoB.info, keys, common, max));
    const result = compareSides(resultA, resultB, keys, common);

    const syncTarget = (side: 'a' | 'b'): SyncTarget => {
      const t = side === 'a' ? infoA : infoB;
      return {
        dialect: t.driver.dialect!,
        path: t.info.path,
        types: Object.fromEntries(t.info.columns.map((c) => [c.name.toLowerCase(), c.type])),
        skip: new Set(t.info.columns.filter((c) => !editableColumn(c)).map((c) => c.name.toLowerCase())),
        names: Object.fromEntries(t.info.columns.map((c) => [c.name.toLowerCase(), c.name])),
      };
    };
    const script = (target: 'a' | 'b') => syncScript(result, target, syncTarget(target), target === 'b' ? { source: a.label, target: b.label } : { source: b.label, target: a.label });
    this.last = { result, a, b, script };
    await this.show(result, a, b, script);
    return result;
  }

  private async show(result: CompareResult, a: Source, b: Source, script: (target: 'a' | 'b') => string): Promise<void> {
    const n = differenceCount(result);
    const summary = t('{0} identical · {1} only in A · {2} only in B · {3} different', num(result.same), result.onlyA.length, result.onlyB.length, result.changed.length);
    const skipped = [
      result.skippedA.length ? t('only in A (ignored): {0}', result.skippedA.join(', ')) : '',
      result.skippedB.length ? t('only in B (ignored): {0}', result.skippedB.join(', ')) : '',
    ].filter(Boolean).join(' · ');
    if (n === 0) {
      void vscode.window.showInformationMessage(`${tn('The data is identical ({1} row compared).', 'The data is identical ({1} rows compared).', result.same, num(result.same))}${skipped ? ' ' + skipped : ''}`);
      return;
    }
    const id = ++this.counter;
    const uriA = vscode.Uri.from({ scheme: DiffDocs.scheme, path: `/A-${id}.txt` });
    const uriB = vscode.Uri.from({ scheme: DiffDocs.scheme, path: `/B-${id}.txt` });
    this.docs.set(uriA, diffText(result, 'a'));
    this.docs.set(uriB, diffText(result, 'b'));
    await vscode.commands.executeCommand('vscode.diff', uriA, uriB, `A: ${a.label}  ↔  B: ${b.label}  (${summary})`, { preview: false });
    const makeB = t('Script to make B equal to A');
    const makeA = t('Script to make A equal to B');
    // Sem esperar: a mensagem fica na tela até o usuário escolher, e a comparação já terminou.
    void vscode.window
      .showInformationMessage(`${summary}${skipped ? '\n' + skipped : ''}`, makeB, makeA)
      .then((choice) => (choice ? this.openScript(choice === makeB ? 'b' : 'a', a, b, script) : undefined));
  }

  /** O script abre num editor SQL ligado à conexão de destino; nada é executado sozinho. */
  async openScript(target: 'a' | 'b', a: Source, b: Source, script: (t: 'a' | 'b') => string): Promise<vscode.TextDocument> {
    const dest = target === 'b' ? b : a;
    const config = this.manager.get(dest.connectionId);
    const doc = await vscode.workspace.openTextDocument({ language: config ? this.bindings.languageOf(config) : 'sql', content: script(target) });
    if (config) await this.bindings.set(doc, dest.connectionId);
    await vscode.window.showTextDocument(doc, { preview: false });
    return doc;
  }
}
