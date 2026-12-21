import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connections';
import { num, t, tn } from '../core/i18n';
import { firstLine, relativeTime, type HistoryEntry, type QueryHistory } from '../core/history';
import type { EditorBindings } from './editorBindings';

interface Item extends vscode.QuickPickItem {
  entry: HistoryEntry;
}

const copyButton: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('copy'), tooltip: t('Copy text') };
const removeButton: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('trash'), tooltip: t('Remove from history') };

/** Lista o histórico (com busca). Enter abre o texto num editor ligado à mesma conexão; os botões copiam ou removem. */
export async function showHistory(history: QueryHistory, manager: ConnectionManager, bindings: EditorBindings): Promise<void> {
  if (history.list().length === 0) {
    void vscode.window.showInformationMessage(t('The query history is empty.'));
    return;
  }
  const toItem = (entry: HistoryEntry): Item => ({
    label: firstLine(entry.text),
    description: `${entry.via === 'mcp' ? 'MCP · ' : ''}${entry.connectionName} · ${relativeTime(entry.at)}`,
    detail:
      (entry.ok
        ? `✓ ${entry.durationMs} ms${entry.rows !== undefined ? ` · ${tn('{1} row', '{1} rows', entry.rows, num(entry.rows))}` : ''}`
        : `✗ ${firstLine(entry.error ?? t('error'), 140)}`) +
      // as repetições do mesmo texto viram uma entrada só; o contador diz quantas vezes ela rodou (o resultado mostrado é o da última)
      (entry.runs && entry.runs > 1 ? ` · ${tn('ran {1} time', 'ran {1} times', entry.runs, num(entry.runs))}` : ''),
    buttons: [copyButton, removeButton],
    entry,
  });

  const pick = vscode.window.createQuickPick<Item>();
  pick.title = t('Query history');
  pick.placeholder = t('Filter by text, connection or error — Enter opens it in an editor');
  pick.matchOnDescription = true;
  pick.matchOnDetail = true;
  const refresh = () => {
    pick.items = history.list().map((e) => toItem(e));
  };
  refresh();

  pick.onDidTriggerItemButton(async ({ button, item }) => {
    if (button === copyButton) {
      await vscode.env.clipboard.writeText(item.entry.text);
      void vscode.window.setStatusBarMessage(t('Text copied.'), 2000);
    } else {
      await history.remove(item.entry.id);
      refresh();
      if (pick.items.length === 0) pick.hide();
    }
  });
  pick.onDidAccept(async () => {
    const entry = pick.selectedItems[0]?.entry;
    pick.hide();
    if (!entry) return;
    const config = manager.get(entry.connectionId);
    const doc = await vscode.workspace.openTextDocument({ language: config ? bindings.languageOf(config) : 'sql', content: entry.text });
    if (config) await bindings.set(doc, config.id);
    else void vscode.window.showWarningMessage(t('The connection "{0}" no longer exists; choose another one to run it.', entry.connectionName));
    await vscode.window.showTextDocument(doc);
  });
  pick.onDidHide(() => pick.dispose());
  pick.show();
}
