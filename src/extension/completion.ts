import * as vscode from 'vscode';
import { hintsFor, SchemaCatalog } from '../core/catalog';
import { flavorFor, suggestSql, tokenOptionsFor, type Suggestion, type SuggestionKind } from '../core/completion';
import { analyzeMongo, suggestMongo, suggestRedis } from '../core/completionNosql';
import type { ConnectionManager } from '../core/connections';
import type { NodeRef } from '../core/types';
import { analyzeSql } from '../core/sqlContext';
import type { EditorBindings } from './editorBindings';

const KINDS: Record<SuggestionKind, vscode.CompletionItemKind> = {
  table: vscode.CompletionItemKind.Class,
  view: vscode.CompletionItemKind.Interface,
  schema: vscode.CompletionItemKind.Module,
  database: vscode.CompletionItemKind.Module,
  column: vscode.CompletionItemKind.Field,
  alias: vscode.CompletionItemKind.Variable,
  keyword: vscode.CompletionItemKind.Keyword,
  function: vscode.CompletionItemKind.Function,
  collection: vscode.CompletionItemKind.Struct,
  field: vscode.CompletionItemKind.Field,
  operator: vscode.CompletionItemKind.Operator,
  method: vscode.CompletionItemKind.Method,
};

/** Quanto esperar o servidor responder antes de entregar só o que já se sabe (e deixar o resto carregar para a próxima vez). */
const WAIT_MS = 3000;

/**
 * Autocomplete dos editores de consulta: nomes de tabelas, colunas e esquemas lidos do banco (SQL, campos do Mongo) e
 * comandos do Redis. Cada conexão tem um catálogo que guarda o que leu; mudanças de schema (DDL) e "Atualizar" o esquecem.
 */
export class CompletionProvider implements vscode.CompletionItemProvider, vscode.Disposable {
  private readonly catalogs = new Map<string, SchemaCatalog>();
  private readonly subscription: vscode.Disposable;

  constructor(private readonly manager: ConnectionManager, private readonly bindings: EditorBindings) {
    this.subscription = manager.onDidChange(() => this.invalidate());
  }

  dispose(): void {
    this.subscription.dispose();
  }

  /** Esquece o schema lido de uma conexão e dos bancos abertos por dentro dela (ou de todas). */
  invalidate(connectionId?: string): void {
    if (!connectionId) return this.catalogs.clear();
    for (const [id, catalog] of this.catalogs) if (id === connectionId || id.startsWith(`${connectionId}#`)) catalog.invalidate();
  }

  catalogFor(connectionId: string): SchemaCatalog | undefined {
    const config = this.manager.get(connectionId);
    if (!config) return undefined;
    let catalog = this.catalogs.get(connectionId);
    if (!catalog) {
      const children = async (parent?: NodeRef) => {
        // digitar uma consulta não pode abrir a pergunta da senha: sem ela nesta máquina, só as palavras-chave até a pessoa conectar
        if (this.manager.status(connectionId) !== 'connected' && (await this.manager.needsSecrets(connectionId))) throw new Error('credentials are not on this machine');
        return (await this.manager.driver(connectionId)).children(parent);
      };
      catalog = new SchemaCatalog({ children }, { hints: hintsFor(config) });
      this.catalogs.set(connectionId, catalog);
    }
    return catalog;
  }

  async provideCompletionItems(doc: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken, context: vscode.CompletionContext): Promise<vscode.CompletionList | undefined> {
    const connectionId = this.bindings.isQueryDoc(doc) ? this.bindings.get(doc) : this.bindings.notebookConnection(doc);
    const config = connectionId ? this.manager.get(connectionId) : undefined;
    if (!connectionId || !config) return undefined;
    const language = this.bindings.languageOf(config);
    if (language !== doc.languageId) return undefined;

    const text = doc.getText();
    const offset = doc.offsetAt(position);
    const catalog = this.catalogFor(connectionId)!;
    const byTrigger = context.triggerKind === vscode.CompletionTriggerKind.TriggerCharacter;

    let range: { prefix: string; from: number; to: number; quote?: string } | undefined;
    let load: Promise<Suggestion[]> | undefined;
    let quick: Suggestion[] = [];

    if (language === 'sql') {
      const ctx = analyzeSql(text, offset, tokenOptionsFor(config.kind));
      // Espaço e "(" só disparam onde há um nome a escolher; palavras-chave a cada espaço seria ruído.
      if (byTrigger && context.triggerCharacter !== '.' && !(ctx.kind === 'table' || ctx.kind === 'column')) return undefined;
      range = ctx;
      load = suggestSql(ctx, { catalog, flavor: flavorFor(config.kind) });
      quick = ctx.kind === 'keyword' || ctx.kind === 'start' ? await load : [];
    } else if (language === 'javascript' && config.kind === 'mongodb') {
      const ctx = analyzeMongo(text, offset);
      if (ctx.kind === 'none') return undefined;
      range = ctx;
      load = suggestMongo(ctx, catalog);
    } else if (language === 'dbaser-redis') {
      const hit = suggestRedis(text, offset);
      if (!hit || byTrigger) return undefined;
      range = hit;
      load = Promise.resolve(hit.items);
    }
    if (!range || !load) return undefined;

    const timeout = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), WAIT_MS));
    const cancelled = new Promise<undefined>((resolve) => token.onCancellationRequested(() => resolve(undefined)));
    const loaded = await Promise.race([load, timeout, cancelled]);
    const items = loaded ?? quick;
    const { from, to, quote } = range;
    const at = (o: number) => doc.positionAt(o);
    return new vscode.CompletionList(
      items.map((s, index) => {
        const item = new vscode.CompletionItem(s.label, KINDS[s.kind]);
        item.insertText = s.snippet ? new vscode.SnippetString(s.insert) : s.insert;
        item.range = { inserting: new vscode.Range(at(from), position), replacing: new vscode.Range(at(from), at(Math.max(to, offset))) };
        if (s.detail) item.detail = s.detail;
        // Mantém a ordem do banco (colunas na ordem da tabela) dentro de cada grupo.
        item.sortText = `${s.rank}${String(index).padStart(5, '0')}`;
        if (quote) item.filterText = s.insert;
        return item;
      }),
      // Passou do tempo: o que carregar depois fica guardado, e o editor pergunta de novo a cada tecla.
      loaded === undefined && !token.isCancellationRequested,
    );
  }
}
