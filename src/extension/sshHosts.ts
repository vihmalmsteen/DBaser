import * as vscode from 'vscode';
import { t } from '../core/i18n';
import { configureTunnels } from '../core/tunnel';

const KEY = 'dbaser.sshHosts';

/**
 * Chaves de servidor SSH conhecidas (como o known_hosts do OpenSSH): a primeira vez pede confirmação mostrando a impressão
 * digital; se a chave mudar, avisa (pode ser um ataque ou o servidor reinstalado) e só segue se o usuário confiar de novo.
 */
export function configureSshHosts(context: vscode.ExtensionContext): void {
  const all = () => context.globalState.get<Record<string, string>>(KEY) ?? {};
  configureTunnels({
    knownHosts: {
      get: (key) => all()[key],
      set: (key, fingerprint) => context.globalState.update(KEY, { ...all(), [key]: fingerprint }),
    },
    confirmHost: async ({ host, port, fingerprint, known }) => {
      if (!known) {
        const go = await vscode.window.showWarningMessage(
          t('First connection to the SSH server {0}:{1}.\n\nKey fingerprint: {2}\n\nTrust it only if you recognize this fingerprint.', host, port, fingerprint),
          { modal: true },
          t('Trust and continue'),
        );
        return go !== undefined;
      }
      const go = await vscode.window.showWarningMessage(
        t('The key of the SSH server {0}:{1} CHANGED.\n\nSaved: {2}\nNow:    {3}\n\nThis may be an attack (someone impersonating the server) or the server was reinstalled.', host, port, known, fingerprint),
        { modal: true },
        t('Trust the new key'),
      );
      return go !== undefined;
    },
  });
  context.subscriptions.push(
    vscode.commands.registerCommand('dbaser.forgetSshHosts', async () => {
      const n = Object.keys(all()).length;
      if (n === 0) return void vscode.window.showInformationMessage(t('No SSH server saved.'));
      const ok = await vscode.window.showWarningMessage(t('Forget the keys of {0} SSH server(s)? They will be confirmed again on the next connection.', n), { modal: true }, t('Forget'));
      if (ok) await context.globalState.update(KEY, {});
    }),
  );
}
