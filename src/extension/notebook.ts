import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connections';
import { t } from '../core/i18n';
import { parseNotebook, resultToHtml, resultToText, serializeNotebook, type NotebookFile } from '../core/notebook';
import { splitStatements } from '../core/sql';
import type { QueryResult } from '../core/types';
import type { NotebookOutputs } from './notebookOutputs';
import { describeEdit } from './resultEdit';
import type { QueryRunner } from './runner';
import { limitOf } from './rowLimit';

export const NOTEBOOK_TYPE = 'dbaser-notebook';
const CONTROLLER_PREFIX = 'dbaser-nb-';

interface Meta {
  connection?: { id: string; name: string };
}

class DbnbSerializer implements vscode.NotebookSerializer {
  deserializeNotebook(content: Uint8Array): vscode.NotebookData {
    const file = parseNotebook(new TextDecoder().decode(content));
    const data = new vscode.NotebookData(
      file.cells.map((c) => new vscode.NotebookCellData(c.type === 'markdown' ? vscode.NotebookCellKind.Markup : vscode.NotebookCellKind.Code, c.source, c.language)),
    );
    data.metadata = { connection: file.connection } satisfies Meta;
    return data;
  }

  serializeNotebook(data: vscode.NotebookData): Uint8Array {
    const meta = (data.metadata ?? {}) as Meta;
    const file: NotebookFile = {
      ...(meta.connection ? { connection: meta.connection } : {}),
      cells: data.cells.map((c) =>
        c.kind === vscode.NotebookCellKind.Markup ? { type: 'markdown', language: 'markdown', source: c.value } : { type: 'code', language: c.languageId, source: c.value },
      ),
    };
    return new TextEncoder().encode(serializeNotebook(file));
  }
}

/**
 * Notebooks `.dbnb`: células SQL (ou JavaScript do Mongo / comandos Redis) e de texto, com o resultado de cada comando
 * logo abaixo. Cada conexão vira um "kernel" na lista do VS Code; a escolhida fica gravada no arquivo.
 */
export class NotebookSupport implements vscode.Disposable {
  private readonly controllers = new Map<string, vscode.NotebookController>();
  private readonly disposables: vscode.Disposable[] = [];
  /** Conexão (kernel) escolhida em cada notebook aberto; os testes de integração leem. */
  private readonly selected = new Map<string, string>();

  constructor(
    private readonly manager: ConnectionManager,
    private readonly runner: QueryRunner,
    private readonly outputs: NotebookOutputs,
    private readonly extensionId: string,
    private readonly onSchemaChange: (connectionId: string) => void,
  ) {
    this.disposables.push(
      vscode.workspace.registerNotebookSerializer(NOTEBOOK_TYPE, new DbnbSerializer(), { transientOutputs: true }),
      manager.onDidChange(() => this.sync()),
      vscode.workspace.onDidOpenNotebookDocument((nb) => this.prefer(nb)),
      vscode.window.onDidChangeActiveNotebookEditor((editor) => void this.autoSelect(editor)),
    );
    this.sync();
    vscode.workspace.notebookDocuments.forEach((nb) => this.prefer(nb));
    void this.autoSelect(vscode.window.activeNotebookEditor);
  }

  dispose(): void {
    this.controllers.forEach((c) => c.dispose());
    this.controllers.clear();
    this.disposables.forEach((d) => d.dispose());
  }

  selectedFor(nb: vscode.NotebookDocument): string | undefined {
    return this.selected.get(nb.uri.toString());
  }

  controllerId(connectionId: string): string {
    return CONTROLLER_PREFIX + connectionId;
  }

  /** A conexão gravada no notebook que contém este documento de célula (para o autocomplete). */
  connectionOfCell(doc: vscode.TextDocument): string | undefined {
    if (doc.uri.scheme !== 'vscode-notebook-cell') return undefined;
    const nb = vscode.workspace.notebookDocuments.find((n) => n.notebookType === NOTEBOOK_TYPE && n.getCells().some((c) => c.document === doc));
    return this.connectionOf(nb);
  }

  private connectionOf(nb: vscode.NotebookDocument | undefined): string | undefined {
    const saved = (nb?.metadata as Meta | undefined)?.connection;
    if (!saved) return undefined;
    if (this.manager.get(saved.id)) return saved.id;
    // Outra máquina/instalação: acha pelo nome.
    return this.manager.list().find((c) => c.name === saved.name)?.id;
  }

  /** Um controlador (kernel) por conexão; some quando a conexão é removida e muda de nome junto com ela. */
  private sync(): void {
    const live = new Map(this.manager.list().map((c) => [c.id, c]));
    for (const [id, controller] of this.controllers) {
      if (!live.has(id)) {
        controller.dispose();
        this.controllers.delete(id);
      }
    }
    for (const config of live.values()) {
      const factory = this.manager.factoryFor(config.kind);
      const language = factory?.language ?? 'sql';
      let controller = this.controllers.get(config.id);
      if (!controller) {
        controller = vscode.notebooks.createNotebookController(this.controllerId(config.id), NOTEBOOK_TYPE, config.name);
        controller.supportedLanguages = [language];
        controller.supportsExecutionOrder = true;
        controller.executeHandler = (cells, _nb, ctl) => this.execute(config.id, cells, ctl);
        controller.interruptHandler = () => this.runner.cancel();
        const id = config.id;
        controller.onDidChangeSelectedNotebooks(({ notebook, selected }) => {
          if (selected) {
            this.selected.set(notebook.uri.toString(), id);
            void this.remember(notebook, id);
          } else if (this.selected.get(notebook.uri.toString()) === id) this.selected.delete(notebook.uri.toString());
        });
        this.controllers.set(config.id, controller);
      }
      controller.label = config.name;
      controller.description = factory?.label.replace(/\s*\(.*\)$/, '') ?? config.kind;
      controller.detail = 'DBaser';
    }
    vscode.workspace.notebookDocuments.forEach((nb) => this.prefer(nb));
  }

  /** O kernel gravado no arquivo vem pré-escolhido ao abrir. */
  private prefer(nb: vscode.NotebookDocument): void {
    if (nb.notebookType !== NOTEBOOK_TYPE) return;
    const id = this.connectionOf(nb);
    if (id) this.controllers.get(id)?.updateNotebookAffinity(nb, vscode.NotebookControllerAffinity.Preferred);
  }

  /**
   * Notebook de arquivo com conexão gravada: o VS Code só pré-seleciona o kernel por afinidade quando quer; aqui escolhemos
   * de fato, para a primeira execução não cair no seletor de kernel.
   */
  private async autoSelect(editor: vscode.NotebookEditor | undefined): Promise<void> {
    const nb = editor?.notebook;
    if (!nb || nb.notebookType !== NOTEBOOK_TYPE || this.selected.has(nb.uri.toString())) return;
    const id = this.connectionOf(nb);
    if (!id || !this.controllers.has(id)) return;
    await vscode.commands.executeCommand('notebook.selectKernel', { id: this.controllerId(id), extension: this.extensionId, skipIfAlreadySelected: true });
  }

  /** Guarda no arquivo qual conexão o notebook usa. */
  private async remember(nb: vscode.NotebookDocument, connectionId: string): Promise<void> {
    if (nb.notebookType !== NOTEBOOK_TYPE) return;
    const config = this.manager.get(connectionId);
    if (!config) return;
    const current = (nb.metadata as Meta | undefined)?.connection;
    if (current?.id === config.id && current.name === config.name) return;
    const edit = new vscode.WorkspaceEdit();
    edit.set(nb.uri, [vscode.NotebookEdit.updateNotebookMetadata({ ...nb.metadata, connection: { id: config.id, name: config.name } })]);
    await vscode.workspace.applyEdit(edit);
  }

  /** Notebook novo (opcionalmente já ligado a uma conexão). */
  async create(connectionId?: string): Promise<vscode.NotebookDocument> {
    const config = connectionId ? this.manager.get(connectionId) : undefined;
    const language = config ? (this.manager.factoryFor(config.kind)?.language ?? 'sql') : 'sql';
    const data = new vscode.NotebookData([new vscode.NotebookCellData(vscode.NotebookCellKind.Code, '', language)]);
    data.metadata = { ...(config ? { connection: { id: config.id, name: config.name } } : {}) } satisfies Meta;
    const doc = await vscode.workspace.openNotebookDocument(NOTEBOOK_TYPE, data);
    await vscode.window.showNotebookDocument(doc);
    if (config) await vscode.commands.executeCommand('notebook.selectKernel', { id: this.controllerId(config.id), extension: this.extensionId });
    return doc;
  }

  private async execute(connectionId: string, cells: vscode.NotebookCell[], controller: vscode.NotebookController): Promise<void> {
    for (const cell of cells) {
      if (cell.kind !== vscode.NotebookCellKind.Code) continue;
      await this.runCell(connectionId, cell, controller);
    }
  }

  private async runCell(connectionId: string, cell: vscode.NotebookCell, controller: vscode.NotebookController): Promise<void> {
    const exec = controller.createNotebookCellExecution(cell);
    exec.executionOrder = (cell.executionSummary?.executionOrder ?? 0) + 1;
    exec.start(Date.now());
    this.outputs.forgetCell(cell);
    const outputs: vscode.NotebookCellOutput[] = [];
    const maxRows = vscode.workspace.getConfiguration('dbaser').get<number>('notebookRows', 200);
    const limit = limitOf('maxRows');
    const maxFetch = limit.rows;
    const config = this.manager.get(connectionId);
    const title = config?.name ?? t('Result');
    // O placeholder de "executando" fica na saída enquanto roda (consulta longa): o que já terminou + o que está rodando agora.
    const showRunning = (running: { startedAt: number; sql?: string; step?: number; of?: number }) =>
      exec.replaceOutput([...outputs, new vscode.NotebookCellOutput([this.outputs.running({ cell, title, ...running })])]);
    await showRunning({ startedAt: Date.now() });
    let ok = true;
    let ranSchemaChange = false;
    try {
      await this.runner.exclusive(connectionId, async (driver) => {
        const statements = splitStatements(cell.document.getText(), driver.splitOptions);
        if (statements.length === 0) throw new Error(t('The cell is empty.'));
        const cancelling = exec.token.onCancellationRequested(() => void driver.cancel?.());
        try {
          for (const [i, statement] of statements.entries()) {
            if (exec.token.isCancellationRequested) throw new Error(t('Execution canceled.'));
            const started = Date.now();
            await showRunning({ startedAt: started, sql: statement.text, step: i + 1, of: statements.length });
            let result: QueryResult;
            try {
              result = await driver.execute(statement.text, { maxRows: maxFetch });
            } catch (e) {
              const message = e instanceof Error ? e.message : String(e);
              this.runner.onRun?.({ connectionId, text: statement.text, ok: false, durationMs: Date.now() - started, error: message });
              throw new Error(statements.length > 1 ? t('Statement {0} of {1}: {2}', i + 1, statements.length, message) : message);
            }
            this.runner.onRun?.({ connectionId, text: statement.text, ok: true, durationMs: Date.now() - started, ...(result.columns.length > 0 ? { rows: result.rowCount } : {}) });
            if (/^\s*(create|alter|drop|rename|truncate|attach|detach|use)\b/i.test(statement.text)) ranSchemaChange = true;
            // o HTML e o texto ficam como alternativas (quem não tem o renderizador, copiar/colar): a grade vem primeiro
            const fallbacks = [
              vscode.NotebookCellOutputItem.text(resultToHtml(result, { maxRows }), 'text/html'),
              vscode.NotebookCellOutputItem.text(resultToText(result, maxRows), 'text/plain'),
            ];
            // comando que não devolve tabela: a mensagem de sucesso e o comando executado; consulta de uma tabela só com a chave primária: edita
            const { edit, editNote, relations } = result.columns.length > 0 ? await describeEdit(driver, config?.kind ?? driver.kind, statement.text, result) : {};
            const grid = this.outputs.create({ cell, connectionId, title, sql: statement.text, result, limit, edit, editNote, relations });
            outputs.push(new vscode.NotebookCellOutput([grid, ...fallbacks]));
          }
        } finally {
          cancelling.dispose();
        }
      });
    } catch (e) {
      ok = false;
      const error = e instanceof Error ? e : new Error(String(e));
      outputs.push(new vscode.NotebookCellOutput([vscode.NotebookCellOutputItem.error({ name: t('Error'), message: error.message })]));
    }
    if (ranSchemaChange) this.onSchemaChange(connectionId);
    this.outputs.stopRunning(cell);
    await exec.replaceOutput(outputs);
    exec.end(ok, Date.now());
  }
}
