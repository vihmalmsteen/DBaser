import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connections';
import { t } from '../core/i18n';
import type { ConnectionConfig, FieldSpec, Secrets } from '../core/types';
import type { VsCodeConnectionStore } from './store';

// ---------------------------------------------------------------------------------------------------------------------
// As conexões ficam no settings.json do usuário e viajam com o Settings Sync; as senhas não. Aqui está o que isso pede da interface:
// perguntar a senha que ficou na outra máquina e levar para lá as conexões guardadas por uma versão anterior.
// ---------------------------------------------------------------------------------------------------------------------

/** Pergunta os segredos que a conexão tem e que não estão no cofre desta máquina. Esc em qualquer uma desiste; em branco conecta sem ela. */
export async function askMissingSecrets(config: ConnectionConfig, fields: FieldSpec[]): Promise<Secrets | undefined> {
  const typed: Secrets = {};
  for (const field of fields) {
    const value = await vscode.window.showInputBox({
      title: `${config.name} · ${field.label}`,
      prompt: t('This connection came from another computer, and passwords do not travel with it. Type it once: it is kept in the secret storage of this one.'),
      password: true,
      ignoreFocusOut: true,
    });
    if (value === undefined) return undefined;
    if (value !== '') typed[field.key] = value;
  }
  return typed;
}

/**
 * Até a 0.1.8 as conexões ficavam no globalState da extensão. Na primeira vez com esta versão vão para o settings.json, e a pessoa fica
 * sabendo: o arquivo pode estar sincronizado ou num repositório de dotfiles. Se não der para gravar agora, elas continuam valendo de
 * onde estão e a próxima abertura tenta de novo.
 *
 * Logo depois de atualizar a extensão com a janela aberta não dá para gravar nada (ver `settingsReady`): aí só pede para recarregar.
 */
export async function moveToSettings(store: VsCodeConnectionStore, manager: ConnectionManager): Promise<void> {
  if (!store.settingsReady()) {
    const reload = t('Reload Window');
    const answer = await vscode.window.showWarningMessage(t('Reload the window to finish updating DBaser. Until then your connections keep working, but they cannot be added, edited or removed.'), reload);
    if (answer === reload) await vscode.commands.executeCommand('workbench.action.reloadWindow');
    return;
  }
  const pending = store.pendingMove();
  if (!pending) return;
  try {
    await manager.adopt(pending.connections);
  } catch (e) {
    void vscode.window.showWarningMessage(t('DBaser could not move your connections to the user settings ({0}). They keep working, and DBaser tries again next time.', e instanceof Error ? e.message : String(e)));
    return;
  }
  const open = t('Open settings.json');
  const answer = await vscode.window.showInformationMessage(
    t('Your DBaser connections are now in your user settings (dbaser.connections), so Settings Sync can take them to your other computers. Passwords stay in the secret storage of this one.'),
    open,
  );
  if (answer === open) await vscode.commands.executeCommand('workbench.action.openSettingsJson', { revealSetting: { key: 'dbaser.connections' } });
}
