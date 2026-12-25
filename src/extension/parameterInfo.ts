import * as vscode from 'vscode';
import { tokenOptionsFor } from '../core/completion';
import { activeParam, activeSignature, callsAt, signaturesOf } from '../core/signatureHelp';
import { plainText } from '../core/queryTemplate';
import { ANY_KIND } from '../core/sqlReference';
import { documentation, featureOn, type CompletionProvider } from './completion';

/** Quanto esperar as funções do banco quando a referência não conhece o nome. */
const WAIT_MS = 3000;
const KNOWN_WAIT_MS = 50;

/**
 * Parameter Info (Ctrl+Shift+Espaço, ou ao digitar `(` e `,`): a assinatura da função em volta do cursor, com o parâmetro atual
 * destacado. Vale para as funções do banco, para as criadas nele, e para procedimentos em CALL e EXEC.
 */
export class ParameterInfoProvider implements vscode.SignatureHelpProvider {
  constructor(private readonly completion: CompletionProvider) {}

  async provideSignatureHelp(doc: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken, context: vscode.SignatureHelpContext): Promise<vscode.SignatureHelp | undefined> {
    if (!featureOn('parameterInfo')) return undefined;
    const target = this.completion.sqlTarget(doc);
    if (!target) return undefined;
    const { kind, catalog } = target;
    const calls = callsAt(plainText(doc.getText(), doc.offsetAt(position), kind) ?? '', doc.offsetAt(position), tokenOptionsFor(kind));
    if (calls.length === 0) return undefined;

    const loading = catalog?.routines() ?? Promise.resolve([]);
    for (const call of calls) {
      // a referência responde na hora; o que é do banco entra junto se já foi lido, e só se espera por ele quando é o único que sabe
      const wait = signaturesOf(call, kind).length > 0 ? KNOWN_WAIT_MS : WAIT_MS;
      const routines = await Promise.race([loading, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), wait)), new Promise<undefined>((resolve) => token.onCancellationRequested(() => resolve(undefined)))]);
      if (token.isCancellationRequested) return undefined;
      const docs = signaturesOf(call, kind, routines);
      if (docs.length === 0) continue;

      const help = new vscode.SignatureHelp();
      help.signatures = docs.map((d) => {
        const info = new vscode.SignatureInformation(d.signature!.label, d.text || d.example ? documentation('parameters', doc, [d], { code: false, compact: true, databases: kind === ANY_KIND }) : undefined);
        info.parameters = d.signature!.params.map((p) => new vscode.ParameterInformation([p.start, p.end]));
        info.activeParameter = activeParam(d.signature!.params, call);
        return info;
      });
      // quem trocou de assinatura com as setas continua nela enquanto escreve os argumentos
      const chosen = context.isRetrigger ? context.activeSignatureHelp : undefined;
      const label = chosen?.signatures[chosen.activeSignature]?.label;
      const kept = label === undefined ? -1 : help.signatures.findIndex((s) => s.label === label && s.activeParameter !== -1);
      help.activeSignature = kept >= 0 ? kept : activeSignature(docs, call);
      help.activeParameter = Math.max(help.signatures[help.activeSignature]!.activeParameter ?? 0, 0);
      return help;
    }
    return undefined;
  }
}
