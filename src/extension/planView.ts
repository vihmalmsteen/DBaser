import * as vscode from 'vscode';

/**
 * Planos de execução abrem como documentos de texto somente leitura (esquema `dbaser-plan:`): sem "salvar alterações?"
 * ao fechar, e o texto do plano (monoespaçado) pode ser copiado ou colado numa conversa.
 */
export class PlanDocs implements vscode.TextDocumentContentProvider, vscode.Disposable {
  static readonly scheme = 'dbaser-plan';
  private readonly docs = new Map<string, string>();
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;
  /** Último plano aberto (os testes de integração leem). */
  last?: { title: string; text: string };

  dispose(): void {
    this.emitter.dispose();
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.docs.get(uri.path) ?? '';
  }

  async open(title: string, text: string): Promise<void> {
    const uri = vscode.Uri.from({ scheme: PlanDocs.scheme, path: `/${title.replace(/[\/:*?"<>|]/g, '-')}.txt` });
    this.docs.set(uri.path, text);
    this.last = { title, text };
    this.emitter.fire(uri);
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, { preview: false, viewColumn: vscode.ViewColumn.Beside });
  }
}
