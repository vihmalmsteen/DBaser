import * as vscode from 'vscode';
import { formatSql, type Case, type FormatOptions } from '../core/format';
import { ANY_KIND } from '../core/sqlReference';
import { featureOn, type CompletionProvider } from './completion';

/**
 * Formatar documento (Shift+Alt+F), seleção (Ctrl+K Ctrl+F) e ao salvar, nos arquivos SQL e nas células de notebook. O SQL é lido
 * do jeito do banco da conexão do editor ou da célula. O recuo é o do editor; o resto vem das opções `dbaser.format.*`.
 */
export class SqlFormatter implements vscode.DocumentFormattingEditProvider, vscode.DocumentRangeFormattingEditProvider, vscode.Disposable {
  private registered: vscode.Disposable[] = [];
  private readonly subscription: vscode.Disposable;

  constructor(private readonly completion: CompletionProvider) {
    this.register();
    this.subscription = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('dbaser.format.enabled')) this.register();
    });
  }

  /** Desligado, sai da lista de formatadores do VS Code: assim não disputa com o de outra extensão. */
  private register(): void {
    for (const d of this.registered) d.dispose();
    this.registered = featureOn('format')
      ? [vscode.languages.registerDocumentFormattingEditProvider({ language: 'sql' }, this), vscode.languages.registerDocumentRangeFormattingEditProvider({ language: 'sql' }, this)]
      : [];
  }

  dispose(): void {
    this.subscription.dispose();
    for (const d of this.registered) d.dispose();
  }

  provideDocumentFormattingEdits(doc: vscode.TextDocument, options: vscode.FormattingOptions): vscode.TextEdit[] {
    return this.edits(doc, options);
  }

  provideDocumentRangeFormattingEdits(doc: vscode.TextDocument, range: vscode.Range, options: vscode.FormattingOptions): vscode.TextEdit[] {
    return this.edits(doc, options, range);
  }

  private edits(doc: vscode.TextDocument, editor: vscode.FormattingOptions, range?: vscode.Range): vscode.TextEdit[] {
    const config = vscode.workspace.getConfiguration('dbaser.format', doc);
    const options: FormatOptions = {
      kind: this.completion.sqlTarget(doc)?.kind ?? ANY_KIND,
      keywordCase: config.get<Case>('keywordCase', 'upper'),
      functionCase: config.get<Case>('functionCase', 'preserve'),
      lineWidth: Math.max(20, config.get<number>('lineWidth', 80)),
      indent: editor.insertSpaces ? ' '.repeat(editor.tabSize) : '\t',
      tabSize: editor.tabSize,
      eol: doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n',
    };
    const changes = formatSql(doc.getText(), options, range && { start: doc.offsetAt(range.start), end: doc.offsetAt(range.end) });
    return changes.map((c) => vscode.TextEdit.replace(new vscode.Range(doc.positionAt(c.start), doc.positionAt(c.end)), c.text));
  }
}
