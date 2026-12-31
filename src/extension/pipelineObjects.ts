import { existsSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connections';
import { num, t, tn } from '../core/i18n';
import { NODE_NAME } from '../core/notebook';
import { fileQuery } from '../core/fileWrite';
import { dropTableSql, qualifiedTable, renamedTableText, renameTableSql, writeTargetFor } from '../core/tableWrite';
import type { NodeRef } from '../core/types';
import { FILE_TARGET, type LocalObject, type NotebookSupport, type PipelineObjects as Objects, type PythonObject, type WrittenObject } from './notebook';
import type { PipelineView } from './pipelineView';
import type { QueryRunner } from './runner';

/** Uma linha da árvore de objetos. */
export type ObjectItem =
  | { type: 'section'; section: 'local' | 'python' | 'written'; count: number }
  | { type: 'local'; obj: LocalObject }
  | { type: 'python'; obj: PythonObject }
  | { type: 'written'; obj: WrittenObject }
  | { type: 'column'; name: string; dataType: string }
  | { type: 'info'; text: string };

interface Deps {
  manager: ConnectionManager;
  runner: QueryRunner;
  notebooks: NotebookSupport;
  graph: PipelineView;
  /** Abre a aba de dados de uma tabela (DuckDB do notebook). */
  openTable(connectionId: string, ref: NodeRef): Promise<unknown>;
  /** O esquema lido de uma conexão deixou de valer (tabela renomeada/apagada). */
  onSchemaChange(connectionId: string): void;
}

const ACTION = (a: WrittenObject['action']) => (a === 'created' ? t('table created') : a === 'overwritten' ? t('table overwritten') : a === 'appended' ? t('rows appended') : '');

/**
 * A vista "Objetos" do painel Pipeline: as tabelas do DuckDB do notebook (de que célula são, `dbaser.save`, ou sem célula — de uma célula
 * apagada, que ainda ocupa o nome e pode ser lida por engano) e as tabelas que o notebook grava em conexões. Abrir, renomear e apagar.
 */
export class PipelineObjects implements vscode.TreeDataProvider<ObjectItem>, vscode.Disposable {
  static readonly viewId = 'dbaser.pipelineObjects';
  private readonly emitter = new vscode.EventEmitter<ObjectItem | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly view: vscode.TreeView<ObjectItem>;
  private snapshot?: Objects;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly deps: Deps) {
    this.view = vscode.window.createTreeView(PipelineObjects.viewId, { treeDataProvider: this, showCollapseAll: true });
    const cmd = (id: string, fn: (item?: ObjectItem) => unknown) => vscode.commands.registerCommand(id, (item?: ObjectItem) => this.guard(() => fn(item)));
    this.disposables.push(
      this.view,
      this.emitter,
      deps.graph.onDidChangeCurrent(() => this.refresh()),
      deps.notebooks.onDidChangeGraph((nb) => {
        if (nb === deps.graph.current) this.schedule();
      }),
      this.view.onDidChangeVisibility(() => this.schedule()),
      cmd('dbaser.pipelineObjects.refresh', () => this.refresh()),
      cmd('dbaser.pipelineObjects.open', (item) => this.open(item)),
      cmd('dbaser.pipelineObjects.rename', (item) => this.rename(item)),
      cmd('dbaser.pipelineObjects.delete', (item) => this.delete(item)),
      cmd('dbaser.pipelineObjects.dropOrphans', () => this.dropOrphans()),
      cmd('dbaser.pipelineObjects.goToCell', (item) => this.goToCell(item)),
      cmd('dbaser.pipelineObjects.copyName', (item) => this.copyName(item)),
    );
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.disposables.forEach((d) => d.dispose());
  }

  /** Relê tudo. */
  refresh(): void {
    this.emitter.fire(undefined);
  }

  /** Muitas mudanças seguidas (digitação, várias células rodando): relê uma vez só, e só se a vista está na tela. */
  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (this.view.visible) this.refresh();
    }, 400);
  }

  private async guard(fn: () => unknown): Promise<void> {
    try {
      await fn();
    } catch (e) {
      void vscode.window.showErrorMessage(e instanceof Error ? e.message : String(e));
    }
  }

  // ---- árvore ------------------------------------------------------------------------------------------------------------

  async getChildren(item?: ObjectItem): Promise<ObjectItem[]> {
    const nb = this.deps.graph.current;
    if (!nb) return [];
    if (!item) {
      this.snapshot = await this.deps.notebooks.objectsOf(nb);
      const out: ObjectItem[] = [{ type: 'section', section: 'local', count: this.snapshot.local.length }];
      if (this.snapshot.python.length > 0) out.push({ type: 'section', section: 'python', count: this.snapshot.python.length });
      if (this.snapshot.written.length > 0) out.push({ type: 'section', section: 'written', count: this.snapshot.written.length });
      return out;
    }
    const snap = this.snapshot;
    if (item.type === 'section' && snap) {
      if (item.section === 'local') {
        return snap.local.length > 0 ? snap.local.map((obj) => ({ type: 'local', obj })) : [{ type: 'info', text: t('No tables yet: they appear when a cell runs.') }];
      }
      if (item.section === 'python') return snap.python.map((obj) => ({ type: 'python', obj }));
      return snap.written.map((obj) => ({ type: 'written', obj }));
    }
    if (item.type === 'python') return item.obj.columns.map((c) => ({ type: 'column', name: c, dataType: '' }));
    if (item.type === 'local') return item.obj.columns.map((c) => ({ type: 'column', name: c.name, dataType: c.type }));
    if (item.type === 'written' && item.obj.kind === FILE_TARGET) {
      // arquivo: as colunas lidas dele pelo DuckDB do notebook
      const session = this.session();
      if (!session || !existsSync(item.obj.parts[0]!)) return [{ type: 'info', text: t('The file does not exist (yet): it is created when the write runs.') }];
      try {
        const statements = fileQuery(item.obj.parts[0]!).split(';\n');
        const r = await session.withEngine(async (e) => {
          for (const st of statements.slice(0, -1)) await e.execute(st);
          return e.execute(`${statements[statements.length - 1]} LIMIT 0`, { maxRows: 1 });
        });
        return r.columns.map((c) => ({ type: 'column', name: c.name, dataType: c.type }));
      } catch (e) {
        return [{ type: 'info', text: e instanceof Error ? e.message : String(e) }];
      }
    }
    if (item.type === 'written') {
      // as colunas vêm do banco, só quando a pessoa abre o item (pode ser uma conexão remota)
      try {
        const target = writeTargetFor(item.obj.kind);
        if (!target) return [{ type: 'info', text: t('Unknown connection type.') }];
        const r = await this.deps.runner.exclusive(item.obj.connectionId, (d) => d.execute(`SELECT * FROM ${qualifiedTable(target, item.obj.parts)} WHERE 1 = 0`, { maxRows: 1 }));
        return r.columns.map((c) => ({ type: 'column', name: c.name, dataType: c.type }));
      } catch {
        return [{ type: 'info', text: t('The table does not exist (yet): it is created when the write runs.') }];
      }
    }
    return [];
  }

  getTreeItem(item: ObjectItem): vscode.TreeItem {
    switch (item.type) {
      case 'section': {
        const label = { local: t('Local · DuckDB of the notebook'), python: t('Python · variables'), written: t('Written to connections') }[item.section];
        const ti = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.Expanded);
        ti.description = tn('{0} table', '{0} tables', item.count);
        ti.iconPath = new vscode.ThemeIcon({ local: 'layers', python: 'symbol-namespace', written: 'cloud-upload' }[item.section]);
        ti.contextValue = `pipelineObj.section.${item.section}`;
        ti.tooltip = {
          local: t('Each node keeps its result here as a table, by the node name. Local SQL cells and Python read them; they live while the notebook is open.'),
          python: t('Tables (DataFrame, dbaser.Table, list of dicts) that live in the Python process: other Python cells use them by name; a Local SQL cell that names one gets a copy here when it runs.'),
          written: t('Tables this notebook writes to connections (write cells and dbaser.write).'),
        }[item.section];
        return ti;
      }
      case 'python': {
        const o = item.obj;
        const ti = new vscode.TreeItem(o.name, o.columns.length > 0 ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
        const parts = [tn('{1} row', '{1} rows', o.rows, num(o.rows)), tn('{0} column', '{0} columns', o.columns.length)];
        if (o.cellRef) parts.push(o.node ? t('node of cell {0}', o.cellRef.index + 1) : t('object of cell {0}', o.cellRef.index + 1));
        if (o.copied) parts.push(t('copied to DuckDB'));
        ti.description = parts.join(' · ');
        ti.iconPath = new vscode.ThemeIcon(o.node ? 'symbol-variable' : 'symbol-field');
        ti.contextValue = o.node ? 'pipelineObj.python.node' : 'pipelineObj.python';
        ti.tooltip = `${o.name} (${o.kind})`;
        return ti;
      }
      case 'local': {
        const o = item.obj;
        const ti = new vscode.TreeItem(o.name, vscode.TreeItemCollapsibleState.Collapsed);
        const rows = tn('{1} row', '{1} rows', o.rows, num(o.rows));
        const whose =
          o.kind === 'node'
            ? t('cell {0}', o.cell!.index + 1) + (o.stale ? ` · ${t('outdated')}` : '')
            : o.kind === 'object'
              ? t('object of cell {0}', o.cell!.index + 1) + (o.fromPython ? ` · ${t('copy from Python')}` : '')
              : o.kind === 'saved'
                ? 'dbaser.save'
                : t('no cell');
        ti.description = `${rows} · ${whose}`;
        ti.iconPath =
          o.kind === 'orphan' ? new vscode.ThemeIcon('warning', new vscode.ThemeColor('list.warningForeground')) : new vscode.ThemeIcon(o.kind === 'saved' ? 'save' : 'table');
        ti.contextValue = `pipelineObj.local.${o.kind}`;
        const md = new vscode.MarkdownString();
        md.appendMarkdown(`**${o.name}** — ${rows}, ${tn('{0} column', '{0} columns', o.columns.length)}\n\n`);
        md.appendText(
          o.kind === 'node'
            ? t('Result of cell {0} (node {1}).', o.cell!.index + 1, o.name)
            : o.kind === 'object'
              ? t('Created by cell {0}, which has another node: the other cells still use it by name.', o.cell!.index + 1)
              : o.kind === 'saved'
              ? t('Saved by dbaser.save in a Python cell.')
              : t('No cell has this name anymore (deleted or renamed cell, or a table created by SQL). A Local SQL cell that names it still reads this data: delete it if it is not needed.'),
        );
        ti.tooltip = md;
        return ti;
      }
      case 'written': {
        const o = item.obj;
        const ti = new vscode.TreeItem(o.text, vscode.TreeItemCollapsibleState.Collapsed);
        const parts = [o.connectionName];
        if (o.rows !== undefined) parts.push(`${tn('{1} row', '{1} rows', o.rows, num(o.rows))} (${ACTION(o.action)})`);
        if (o.cell) parts.push(t('cell {0}', o.cell.index + 1));
        ti.description = parts.join(' · ');
        ti.iconPath = new vscode.ThemeIcon(o.kind === FILE_TARGET ? 'file' : 'database');
        ti.contextValue = o.cell ? 'pipelineObj.written.cell' : 'pipelineObj.written';
        if (o.kind === FILE_TARGET) ti.resourceUri = vscode.Uri.file(o.parts[0]!);
        ti.tooltip = `${o.kind === FILE_TARGET ? o.parts[0] : `${o.connectionName}: ${o.text}`}${o.from ? `\n${t('From node {0}', o.from)}` : ''}${o.at ? `\n${new Date(o.at).toLocaleString()}` : ''}`;
        return ti;
      }
      case 'column': {
        const ti = new vscode.TreeItem(item.name, vscode.TreeItemCollapsibleState.None);
        ti.description = item.dataType;
        ti.iconPath = new vscode.ThemeIcon('symbol-field');
        ti.contextValue = 'pipelineObj.column';
        return ti;
      }
      case 'info': {
        const ti = new vscode.TreeItem(item.text, vscode.TreeItemCollapsibleState.None);
        ti.iconPath = new vscode.ThemeIcon('info');
        return ti;
      }
    }
  }

  // ---- ações --------------------------------------------------------------------------------------------------------------

  /** O item da ação: o clicado, ou o selecionado (atalho de teclado / paleta). */
  private pick(item?: ObjectItem): ObjectItem | undefined {
    return item ?? this.view.selection[0];
  }

  private session() {
    const nb = this.deps.graph.current;
    return nb ? this.deps.notebooks.session(nb) : undefined;
  }

  private async open(arg?: ObjectItem): Promise<void> {
    const item = this.pick(arg);
    if (item?.type === 'local') {
      const session = this.session();
      if (session) await this.deps.openTable(session.localId, { kind: 'table', path: ['main', item.obj.name] });
    } else if (item?.type === 'python') {
      const session = this.session();
      if (!session) return;
      await session.pull(item.obj.name); // vem para o DuckDB do notebook para abrir na aba de dados
      await this.deps.openTable(session.localId, { kind: 'table', path: ['main', item.obj.name] });
      this.refresh();
    } else if (item?.type === 'written' && item.obj.kind === FILE_TARGET) {
      const session = this.session();
      if (!session) return;
      if (!existsSync(item.obj.parts[0]!)) throw new Error(t('The file does not exist (yet): it is created when the write runs.'));
      await this.deps.runner.run(session.localId, { text: fileQuery(item.obj.parts[0]!) }, `${t('file')} · ${item.obj.text}`);
    } else if (item?.type === 'written') {
      const target = writeTargetFor(item.obj.kind);
      if (!target) return;
      await this.deps.runner.run(item.obj.connectionId, { text: `SELECT * FROM ${qualifiedTable(target, item.obj.parts)}` }, `${item.obj.connectionName} · ${item.obj.text}`);
    }
  }

  private async rename(arg?: ObjectItem): Promise<void> {
    const item = this.pick(arg);
    const nb = this.deps.graph.current;
    if (!nb || !item) return;
    if (item.type === 'python' && item.obj.node && item.obj.cellRef) {
      await this.deps.notebooks.renameNode(item.obj.cellRef);
    } else if (item.type === 'python') {
      const session = this.session()!;
      const taken = new Set([...(await session.tables()).map((tb) => tb.name.toLowerCase()), ...session.pythonObjects().map((o) => o.name.toLowerCase())]);
      const cells = nb.getCells().map((c) => String((c.metadata as { name?: unknown }).name ?? '').toLowerCase());
      const next = await vscode.window.showInputBox({
        title: t('Rename table {0}', item.obj.name),
        value: item.obj.name,
        validateInput: (v) => {
          const name = v.trim();
          if (name === item.obj.name) return undefined;
          if (!NODE_NAME.test(name)) return t('Use letters, digits and _ (not starting with a digit), up to 63 characters.');
          if (cells.includes(name.toLowerCase())) return t('Cell node {0} uses this name: its next run would replace this table.', name);
          if (taken.has(name.toLowerCase())) return t('There is already a table named "{0}" in the pipeline.', name);
          return undefined;
        },
      });
      if (next === undefined || next.trim() === item.obj.name) return;
      await session.renamePython(item.obj.name, next.trim());
    } else if (item.type === 'local' && item.obj.kind === 'node' && item.obj.cell) {
      // é o nó de uma célula: renomear o nó (a célula, as citações nas outras células e a tabela)
      await this.deps.notebooks.renameNode(item.obj.cell);
    } else if (item.type === 'local') {
      const session = this.session()!;
      const tables = (await session.tables()).map((tb) => tb.name.toLowerCase());
      const cells = nb.getCells().map((c) => String((c.metadata as { name?: unknown }).name ?? '').toLowerCase());
      const next = await vscode.window.showInputBox({
        title: t('Rename table {0}', item.obj.name),
        value: item.obj.name,
        validateInput: (v) => {
          const name = v.trim();
          if (name === item.obj.name) return undefined;
          if (!NODE_NAME.test(name)) return t('Use letters, digits and _ (not starting with a digit), up to 63 characters.');
          if (cells.includes(name.toLowerCase())) return t('Cell node {0} uses this name: its next run would replace this table.', name);
          if (tables.includes(name.toLowerCase()) && name.toLowerCase() !== item.obj.name.toLowerCase()) return t('There is already a table named "{0}" in the pipeline.', name);
          return undefined;
        },
      });
      if (next === undefined || next.trim() === item.obj.name) return;
      await session.renameTable(item.obj.name, next.trim());
      this.deps.onSchemaChange(session.localId);
    } else if (item.type === 'written' && item.obj.kind === FILE_TARGET) {
      const o = item.obj;
      const path = o.parts[0]!;
      const ext = extname(path);
      const next = await vscode.window.showInputBox({
        title: t('Rename file {0}', basename(path)),
        prompt: t('The file stays in the same folder. The write cells that point to it are updated.'),
        value: basename(path),
        valueSelection: [0, basename(path).length - ext.length],
        validateInput: (v) => {
          const name = v.trim();
          if (name === '' || /[\\/:*?"<>|]/.test(name)) return t('Type a file name (without folders).');
          if (extname(name).toLowerCase() !== ext.toLowerCase()) return t('Keep the {0} extension (the format of the file).', ext);
          if (name !== basename(path) && existsSync(join(dirname(path), name))) return t('There is already a file named {0} in that folder.', name);
          return undefined;
        },
      });
      if (next === undefined || next.trim() === basename(path)) return;
      const target = join(dirname(path), next.trim());
      if (existsSync(path)) await rename(path, target);
      const session = this.session();
      session?.forgetWrite(FILE_TARGET, [path]);
      if (o.rows !== undefined) session?.recordWrite({ ...o, parts: [target], text: o.text.replace(/[^/\\]*$/, next.trim()) });
      // as células primeiro (elas acham o arquivo pela lista da conexão, que ainda tem o nome antigo), depois a conexão
      const cells = await this.deps.notebooks.retargetWriteFiles(nb, path, next.trim());
      await this.deps.notebooks.renameInFilesConnections(path, target);
      this.deps.notebooks.onFilesWritten?.([path, target]);
      void vscode.window.setStatusBarMessage(cells > 0 ? tn('File renamed; {0} write cell updated.', 'File renamed; {0} write cells updated.', cells) : t('File renamed.'), 5000);
    } else if (item.type === 'written') {
      const o = item.obj;
      const target = writeTargetFor(o.kind);
      if (!target) return;
      const old = o.parts[o.parts.length - 1]!;
      const next = await vscode.window.showInputBox({
        title: t('Rename table {0} on {1}', o.text, o.connectionName),
        prompt: t('The table stays in the same schema/database. The write cells that point to it are updated.'),
        value: old,
        validateInput: (v) => (v.trim() === '' ? t('Type the new name.') : undefined),
      });
      if (next === undefined || next.trim() === old) return;
      const name = next.trim();
      await this.deps.runner.exclusive(o.connectionId, (d) => d.execute(renameTableSql(o.kind, target, o.parts, name)));
      this.deps.onSchemaChange(o.connectionId);
      const session = this.session();
      session?.forgetWrite(o.connectionId, o.parts);
      const parts = [...o.parts.slice(0, -1), name];
      if (o.rows !== undefined) session?.recordWrite({ ...o, parts, text: renamedTableText(o.text, name, target.quote) });
      const cells = await this.deps.notebooks.retargetWriteCells(nb, o.connectionId, o.parts, name, target.quote);
      void vscode.window.setStatusBarMessage(
        cells > 0 ? tn('Table renamed; {0} write cell updated.', 'Table renamed; {0} write cells updated.', cells) : t('Table renamed.'),
        5000,
      );
    }
    this.refresh();
  }

  private async delete(arg?: ObjectItem): Promise<void> {
    const item = this.pick(arg);
    if (!item) return;
    if (item.type === 'python') {
      const session = this.session();
      if (!session) return;
      const yes = t('Delete');
      const answer = await vscode.window.showWarningMessage(
        t('Delete the Python variable {0}?', item.obj.name),
        { modal: true, detail: item.obj.cellRef ? t('Running cell {0} again creates it again.', item.obj.cellRef.index + 1) : undefined },
        yes,
      );
      if (answer !== yes) return;
      await session.dropPython(item.obj.name);
      this.deps.onSchemaChange(session.localId);
    } else if (item.type === 'local') {
      const o = item.obj;
      const session = this.session();
      if (!session) return;
      // o resultado de uma célula volta ao executá-la; o de dbaser.save ou sem célula, não: pergunta
      if (o.kind !== 'node' && o.kind !== 'object') {
        const yes = t('Delete');
        const answer = await vscode.window.showWarningMessage(
          t('Delete table {0} from the pipeline? No cell produces it again.', o.name),
          { modal: true, detail: tn('{1} row', '{1} rows', o.rows, num(o.rows)) },
          yes,
        );
        if (answer !== yes) return;
      }
      await session.dropTable(o.name);
      this.deps.onSchemaChange(session.localId);
    } else if (item.type === 'written' && item.obj.kind === FILE_TARGET) {
      const path = item.obj.parts[0]!;
      const yes = t('Delete');
      const answer = await vscode.window.showWarningMessage(t('Delete the file {0}?', basename(path)), { modal: true, detail: path }, yes);
      if (answer !== yes) return;
      await rm(path, { force: true });
      this.session()?.forgetWrite(FILE_TARGET, [path]);
      this.deps.notebooks.onFilesWritten?.([path]);
    } else if (item.type === 'written') {
      const o = item.obj;
      const target = writeTargetFor(o.kind);
      if (!target) return;
      const yes = t('Drop table');
      const answer = await vscode.window.showWarningMessage(
        t('Drop table {0} on {1}?', o.text, o.connectionName),
        { modal: true, detail: t('This deletes the table and its data in the database, and cannot be undone.') },
        yes,
      );
      if (answer !== yes) return;
      await this.deps.runner.exclusive(o.connectionId, (d) => d.execute(dropTableSql(target, o.parts)));
      this.deps.onSchemaChange(o.connectionId);
      this.session()?.forgetWrite(o.connectionId, o.parts);
    }
    this.refresh();
  }

  private async dropOrphans(): Promise<void> {
    const nb = this.deps.graph.current;
    const session = this.session();
    if (!nb || !session) return;
    const orphans = (await this.deps.notebooks.objectsOf(nb)).local.filter((o) => o.kind === 'orphan');
    if (orphans.length === 0) {
      void vscode.window.showInformationMessage(t('There are no tables without a cell.'));
      return;
    }
    const yes = t('Delete');
    const answer = await vscode.window.showWarningMessage(
      tn('Delete {0} table without a cell from the pipeline?', 'Delete {0} tables without a cell from the pipeline?', orphans.length),
      { modal: true, detail: orphans.map((o) => o.name).join(', ') },
      yes,
    );
    if (answer !== yes) return;
    for (const o of orphans) await session.dropTable(o.name);
    this.deps.onSchemaChange(session.localId);
    this.refresh();
  }

  private async goToCell(arg?: ObjectItem): Promise<void> {
    const item = this.pick(arg);
    const cell = item?.type === 'local' || item?.type === 'written' ? item.obj.cell : item?.type === 'python' ? item.obj.cellRef : undefined;
    if (!cell) return;
    const range = new vscode.NotebookRange(cell.index, cell.index + 1);
    const editor = await vscode.window.showNotebookDocument(cell.notebook, { selections: [range] });
    editor.revealRange(range, vscode.NotebookEditorRevealType.InCenterIfOutsideViewport);
  }

  private async copyName(arg?: ObjectItem): Promise<void> {
    const item = this.pick(arg);
    const text = item?.type === 'local' || item?.type === 'python' ? item.obj.name : item?.type === 'written' ? item.obj.text : item?.type === 'column' ? item.name : undefined;
    if (text) await vscode.env.clipboard.writeText(text);
  }
}
