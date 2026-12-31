import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connections';
import { t, tn } from '../core/i18n';
import { parseScratch, pruneEntries, scopeKey, serializeScratch, withScope, worthKeeping, type ScratchEntry, type ScratchFile } from '../core/scratch';
import { readShared, updateShared } from '../core/sharedFile';
import type { EditorBindings } from './editorBindings';

/** Junta edições seguidas: no máximo uma gravação a cada tanto (o que se perde se o VS Code for morto de repente). */
const THROTTLE_MS = 300;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const lf = (text: string) => text.replace(/\r\n/g, '\n');

/**
 * Consultas sem nome (untitled) que ainda não foram salvas num arquivo: guarda uma cópia do texto e as reabre depois de recarregar
 * a janela ou reabrir o VS Code. O VS Code faz isso sozinho nas janelas normais (hot exit), mas NÃO na janela de desenvolvimento
 * de extensão (a do F5) nem com `files.hotExit` desligado: lá o texto some e a aba volta vazia. Por isso o DBaser guarda o seu.
 *
 * A cópia só vale enquanto o editor sem nome está aberto: fechar a aba (ou salvar num arquivo) apaga o rascunho. Na volta, o que o
 * VS Code já restaurou fica como está; só o que faltou é preenchido (aba vazia) ou reaberto (aba que não existe mais).
 */
export class UnsavedQueries implements vscode.Disposable {
  readonly file: vscode.Uri;
  /** Onde estes rascunhos moram: a pasta aberta ou '' numa janela sem pasta (duas janelas no mesmo lugar compartilham). */
  readonly scope: string;
  private entries: Record<string, ScratchEntry> = {};
  private readonly dirty = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private queue: Promise<void> = Promise.resolve();
  private readonly ready: Promise<void>;
  /** Os rascunhos deste lugar que já estavam no disco foram lidos. */
  private loaded = false;
  /** O host está sendo desligado: os documentos "fecham" junto, e isso não é a pessoa descartando o rascunho. */
  private closing = false;
  /** A recuperação já rodou. Antes disso, uma aba restaurada VAZIA não pode apagar o rascunho que ainda vai preenchê-la. */
  private recovered = false;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(context: vscode.ExtensionContext, private readonly bindings: EditorBindings, private readonly manager: ConnectionManager) {
    this.file = vscode.Uri.joinPath(context.globalStorageUri, 'unsaved-queries.json');
    this.scope = scopeKey(vscode.workspace.workspaceFile?.toString(), vscode.workspace.workspaceFolders?.[0]?.uri.toString());
    this.ready = this.load();
    this.disposables.push(
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.contentChanges.length > 0) this.touch(e.document);
      }),
      // trocar a linguagem do editor fecha e reabre o documento: o `open` recoloca o rascunho
      vscode.workspace.onDidOpenTextDocument((doc) => this.touch(doc)),
      vscode.workspace.onDidCloseTextDocument((doc) => this.forget(doc)),
      bindings.onDidChangeBinding((doc) => this.touch(doc)),
    );
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.disposables.forEach((d) => d.dispose());
  }

  private enabled = (): boolean => vscode.workspace.getConfiguration('dbaser').get<boolean>('keepUnsavedQueries', true);

  /** Só vale para consulta sem nome: SQL, ou qualquer editor que a pessoa ligou a uma conexão (Mongo, Redis...). */
  private trackable(doc: vscode.TextDocument): boolean {
    return doc.uri.scheme === 'untitled' && (this.bindings.isQueryDoc(doc) || doc.languageId === 'dbaser-redis');
  }

  /** Os rascunhos que já estavam no disco para este lugar. */
  private async load(): Promise<void> {
    try {
      this.adopt(parseScratch(await readShared(this.file.fsPath)));
    } catch (e) {
      console.error(t('DBaser: could not recover the unnamed queries:'), e); // a próxima gravação junta o que está lá (ver persist)
    }
  }

  private adopt(onDisk: ScratchFile): void {
    this.entries = { ...(onDisk.scopes[this.scope] ?? {}), ...this.entries };
    this.loaded = true;
  }

  /** O documento mudou: vê de novo daqui a pouco (no máximo uma vez por `THROTTLE_MS`). */
  private touch(doc: vscode.TextDocument): void {
    if (this.closing || doc.uri.scheme !== 'untitled' || !this.enabled()) return;
    this.dirty.add(doc.uri.toString());
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      void this.capture();
    }, THROTTLE_MS);
  }

  /** O documento fechou (a pessoa fechou a aba, ou salvou num arquivo): o rascunho acabou. */
  private forget(doc: vscode.TextDocument): void {
    if (this.closing || doc.uri.scheme !== 'untitled') return;
    const uri = doc.uri.toString();
    this.dirty.delete(uri);
    if (uri in this.entries) {
      delete this.entries[uri];
      void this.persist();
    }
  }

  /** Copia o texto dos documentos que mudaram para a memória e grava. */
  private async capture(): Promise<void> {
    await this.ready;
    const open = new Map(vscode.workspace.textDocuments.map((d) => [d.uri.toString(), d]));
    for (const uri of this.dirty) {
      const doc = open.get(uri);
      const text = doc && !doc.isClosed ? doc.getText() : '';
      if (doc && !doc.isClosed && this.trackable(doc) && worthKeeping(text)) {
        const connectionId = this.bindings.explicit(doc);
        this.entries[uri] = { text, languageId: doc.languageId, ...(connectionId ? { connectionId } : {}), at: Date.now() };
      } else if (this.recovered || !doc || doc.isClosed || text !== '') {
        delete this.entries[uri];
      }
    }
    this.dirty.clear();
    await this.persist();
  }

  /** Grava o arquivo, que é o mesmo em todas as janelas (uma gravação por vez, nesta e nas outras: ver sharedFile.ts). */
  private persist(): Promise<void> {
    this.queue = this.queue.then(async () => {
      try {
        await updateShared(this.file.fsPath, (raw) => {
          const onDisk = parseScratch(raw);
          if (!this.loaded) this.adopt(onDisk);
          this.entries = pruneEntries(this.entries, Date.now());
          return serializeScratch(withScope(onDisk, this.scope, this.entries)); // os outros lugares ficam como estão
        });
      } catch (e) {
        console.error(t('DBaser: could not save the unnamed queries:'), e);
      }
    });
    return this.queue;
  }

  /** Grava já (o que ainda estava esperando o prazo e o estado de todos os editores sem nome abertos). */
  async flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.enabled()) for (const doc of vscode.workspace.textDocuments) if (doc.uri.scheme === 'untitled') this.dirty.add(doc.uri.toString());
    await this.capture();
    await this.queue;
  }

  /** Último gole antes de o host morrer (recarregar a janela, fechar): grava e passa a ignorar o "fechamento" dos documentos. */
  async shutdown(): Promise<void> {
    await this.flush();
    this.closing = true;
    this.bindings.markShuttingDown();
  }

  /** O que está guardado agora (para os testes e o diagnóstico). */
  snapshot(): Record<string, ScratchEntry> {
    return { ...this.entries };
  }

  /** Coloca um rascunho à mão (os testes simulam o que um host anterior deixou no disco). */
  async put(uri: string, entry: ScratchEntry): Promise<void> {
    await this.ready;
    this.entries[uri] = entry;
    await this.persist();
  }

  /** Espera o VS Code terminar de restaurar as abas (o número de abas parar de mudar). */
  private async workbenchSettled(): Promise<void> {
    const tabs = () => vscode.window.tabGroups.all.reduce((n, g) => n + g.tabs.length, 0);
    const end = Date.now() + 5000;
    let last = -1;
    let since = Date.now();
    while (Date.now() < end) {
      const n = tabs();
      if (n !== last) {
        last = n;
        since = Date.now();
      } else if (Date.now() - since >= 800) return;
      await sleep(150);
    }
  }

  /** Os documentos sem nome que já existem nesta janela: os das abas (carrega os que o VS Code ainda não abriu) e os abertos. */
  private async untitledDocs(): Promise<Map<string, vscode.TextDocument>> {
    const found = new Map<string, vscode.TextDocument>();
    for (const tab of vscode.window.tabGroups.all.flatMap((g) => g.tabs)) {
      const input = tab.input;
      if (input instanceof vscode.TabInputText && input.uri.scheme === 'untitled') {
        found.set(input.uri.toString(), await vscode.workspace.openTextDocument(input.uri));
      }
    }
    for (const doc of vscode.workspace.textDocuments) if (doc.uri.scheme === 'untitled' && !doc.isClosed) found.set(doc.uri.toString(), doc);
    return found;
  }

  private async fill(doc: vscode.TextDocument, entry: ScratchEntry): Promise<void> {
    const edit = new vscode.WorkspaceEdit();
    edit.replace(doc.uri, new vscode.Range(0, 0, doc.lineCount, 0), entry.text);
    await vscode.workspace.applyEdit(edit);
    if (doc.languageId !== entry.languageId) await vscode.languages.setTextDocumentLanguage(doc, entry.languageId);
    if (entry.connectionId && this.manager.get(entry.connectionId) && !this.bindings.explicit(doc)) await this.bindings.set(doc, entry.connectionId);
  }

  /**
   * Na volta (janela recarregada, VS Code reaberto): aba que existe e está vazia recebe o texto de volta; rascunho sem aba é reaberto
   * numa aba nova (já ligada à conexão); aba que o VS Code restaurou com texto fica como está; texto que já está aberto não duplica.
   */
  async restore(): Promise<{ filled: number; reopened: number }> {
    this.recovered = false; // enquanto roda, uma aba vazia ainda não é "a pessoa limpou o texto"
    try {
      return await this.recover();
    } finally {
      this.recovered = true;
    }
  }

  private async recover(): Promise<{ filled: number; reopened: number }> {
    await this.ready;
    if (!this.enabled() || Object.keys(this.entries).length === 0) return { filled: 0, reopened: 0 };
    await this.workbenchSettled();
    const present = await this.untitledDocs();
    const texts = new Set([...present.values()].map((d) => lf(d.getText())));
    let filled = 0;
    let reopened = 0;
    for (const [uri, entry] of Object.entries(this.entries).sort((a, b) => a[1].at - b[1].at)) {
      const existing = present.get(uri);
      if (existing) {
        if (existing.getText() === '') {
          await this.fill(existing, entry);
          filled++;
        }
        continue;
      }
      if (texts.has(lf(entry.text))) {
        delete this.entries[uri]; // o mesmo texto já está aberto sob outro nome: não duplica (e o aberto tem o seu próprio rascunho)
        continue;
      }
      const doc = await vscode.workspace.openTextDocument({ language: entry.languageId, content: entry.text });
      if (entry.connectionId && this.manager.get(entry.connectionId)) await this.bindings.set(doc, entry.connectionId);
      await vscode.window.showTextDocument(doc, { preview: false, preserveFocus: true });
      delete this.entries[uri]; // o rascunho passa a ser o do documento novo (outro endereço)
      this.dirty.add(doc.uri.toString());
      texts.add(lf(entry.text));
      reopened++;
    }
    await this.capture();
    if (filled + reopened > 0) {
      void vscode.window.showInformationMessage(
        tn('DBaser recovered {0} unnamed query that had not been saved.', 'DBaser recovered {0} unnamed queries that had not been saved.', filled + reopened),
      );
    }
    return { filled, reopened };
  }

  /** Começa a valer depois da ativação: espera um pouco o VS Code restaurar as abas e então recupera o que faltou. */
  start(): void {
    void (async () => {
      await sleep(500);
      await this.restore().catch((e) => console.error(t('DBaser: could not recover the unnamed queries:'), e));
    })();
  }
}
