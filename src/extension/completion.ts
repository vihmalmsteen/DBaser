import * as vscode from 'vscode';
import { hintsFor, notebookSource, SchemaCatalog, type PendingTable } from '../core/catalog';
import { flavorFor, suggestSql, tokenOptionsFor, type Suggestion, type SuggestionKind } from '../core/completion';
import { docMarkdown, type PanelOptions } from '../core/docPanel';
import { ANY_KIND, type SqlDoc } from '../core/sqlReference';
import { analyzeMongo, suggestMongo, suggestRedis } from '../core/completionNosql';
import type { ConnectionManager } from '../core/connections';
import type { NodeRef } from '../core/types';
import { plainText } from '../core/queryTemplate';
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
  type: vscode.CompletionItemKind.TypeParameter,
  procedure: vscode.CompletionItemKind.Method,
};

/** Quanto esperar o servidor responder antes de entregar só o que já se sabe (e deixar o resto carregar para a próxima vez). */
const WAIT_MS = 3000;

/** As opções que ligam e desligam cada recurso (o VS Code relê a cada pergunta: vale na hora, sem recarregar). */
export const featureOn = (feature: 'autocomplete' | 'parameterInfo' | 'format'): boolean => vscode.workspace.getConfiguration('dbaser').get<boolean>(`${feature}.enabled`, true);

/** O espaço para código nos painéis do VS Code, em pixels. O da lista tem largura fixa e esconde o que passa dela. */
const PANEL_WIDTH = { list: 308, parameters: 380 };

/** Quantas letras cabem em uma linha do painel, com a fonte do editor (as de largura fixa têm até 0,605 do tamanho). */
function columnsOf(panel: keyof typeof PANEL_WIDTH, doc: vscode.TextDocument): number {
  const size = vscode.workspace.getConfiguration('editor', doc).get<number>('fontSize', 14) || 14;
  return Math.max(20, Math.floor(PANEL_WIDTH[panel] / (size * 0.605)));
}

/** O painel de documentação de uma sugestão ou assinatura. */
export function documentation(panel: keyof typeof PANEL_WIDTH, doc: vscode.TextDocument, docs: SqlDoc[], options: Omit<PanelOptions, 'columns'>): vscode.MarkdownString {
  const md = new vscode.MarkdownString(docMarkdown(docs, { ...options, columns: columnsOf(panel, doc) }));
  md.supportHtml = false;
  md.isTrusted = false;
  return md;
}

/**
 * Autocomplete dos editores de consulta: nomes de tabelas, colunas e esquemas lidos do banco (SQL, campos do Mongo), funções,
 * palavras reservadas e tipos com documentação, e comandos do Redis. Cada conexão tem um catálogo que guarda o que leu;
 * mudanças de schema (DDL) e "Atualizar" o esquecem.
 */
export class CompletionProvider implements vscode.CompletionItemProvider, vscode.Disposable {
  private readonly catalogs = new Map<string, SchemaCatalog>();
  private readonly subscription: vscode.Disposable;
  /** De onde sai a documentação de cada item da lista: só é montada para o que a pessoa seleciona. */
  private readonly sources = new WeakMap<vscode.CompletionItem, { suggestion: Suggestion; kind: string; doc: vscode.TextDocument }>();

  /** O DuckDB de um notebook: as tabelas do Python que ainda não estão nele; `undefined` = outra conexão (preenchido pelo suporte a notebooks). */
  notebookTables: (connectionId: string) => PendingTable[] | undefined = () => undefined;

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
      const driver = async () => {
        // digitar uma consulta não pode abrir a pergunta da senha: sem ela nesta máquina, só as palavras-chave até a pessoa conectar
        if (this.manager.status(connectionId) !== 'connected' && (await this.manager.needsSecrets(connectionId))) throw new Error('credentials are not on this machine');
        return this.manager.driver(connectionId);
      };
      const children = async (parent?: NodeRef) => (await driver()).children(parent);
      const routines = async () => (await (await driver()).routines?.()) ?? [];
      const source = { children, routines };
      const ofNotebook = this.notebookTables(connectionId) !== undefined;
      catalog = new SchemaCatalog(ofNotebook ? notebookSource(source, () => this.notebookTables(connectionId) ?? []) : source, { hints: hintsFor(config) });
      this.catalogs.set(connectionId, catalog);
    }
    return catalog;
  }

  /** A conexão em que o texto roda: a do editor ou, em uma célula, a da célula (a dela, a do notebook ou o DuckDB local). */
  connectionOf(doc: vscode.TextDocument): string | undefined {
    if (doc.uri.scheme === 'vscode-notebook-cell') return this.bindings.notebookConnection(doc);
    return this.bindings.isQueryDoc(doc) ? this.bindings.get(doc) : undefined;
  }

  /** O banco cujo SQL vale em um documento SQL e o catálogo dele; sem conexão, o SQL de todos. */
  sqlTarget(doc: vscode.TextDocument): { kind: string; catalog?: SchemaCatalog } | undefined {
    const connectionId = this.connectionOf(doc);
    const config = connectionId ? this.manager.get(connectionId) : undefined;
    if (!connectionId || !config) return { kind: ANY_KIND };
    if (this.bindings.languageOf(config) !== 'sql') return undefined;
    return { kind: config.kind, catalog: this.catalogFor(connectionId)! };
  }

  resolveCompletionItem(item: vscode.CompletionItem): vscode.CompletionItem {
    const source = this.sources.get(item);
    if (source?.suggestion.docs) item.documentation = documentation('list', source.doc, source.suggestion.docs, { databases: source.kind === ANY_KIND });
    return item;
  }

  async provideCompletionItems(doc: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken, context: vscode.CompletionContext): Promise<vscode.CompletionList | undefined> {
    if (!featureOn('autocomplete')) return undefined;
    const text = doc.getText();
    const offset = doc.offsetAt(position);
    const byTrigger = context.triggerKind === vscode.CompletionTriggerKind.TriggerCharacter;

    let range: { prefix: string; from: number; to: number; quote?: string } | undefined;
    let load: Promise<Suggestion[]> | undefined;
    let quick: Suggestion[] = [];
    let kind = '';

    if (doc.languageId === 'sql') {
      const target = this.sqlTarget(doc);
      if (!target) return undefined;
      kind = target.kind;
      const plain = plainText(text, offset, kind);
      if (plain === undefined) return undefined; // o nome de um filtro de painel: {{nome}}
      const ctx = analyzeSql(plain, offset, tokenOptionsFor(kind));
      // Espaço e "(" só disparam onde há um nome a escolher; palavras-chave a cada espaço seria ruído. Sem conexão não há nomes.
      if (byTrigger && (kind === ANY_KIND || (context.triggerCharacter !== '.' && !(ctx.kind === 'table' || ctx.kind === 'column')))) return undefined;
      range = ctx;
      const flavor = flavorFor(kind);
      load = suggestSql(ctx, { ...(target.catalog ? { catalog: target.catalog } : {}), flavor });
      quick = await suggestSql(ctx, { flavor });
    } else {
      const connectionId = this.connectionOf(doc);
      const config = connectionId ? this.manager.get(connectionId) : undefined;
      if (!connectionId || !config || this.bindings.languageOf(config) !== doc.languageId) return undefined;
      if (doc.languageId === 'javascript' && config.kind === 'mongodb') {
        const plain = plainText(text, offset, config.kind);
        if (plain === undefined) return undefined;
        const ctx = analyzeMongo(plain, offset);
        if (ctx.kind === 'none') return undefined;
        range = ctx;
        load = suggestMongo(ctx, this.catalogFor(connectionId)!);
      } else if (doc.languageId === 'dbaser-redis') {
        const hit = suggestRedis(text, offset);
        if (!hit || byTrigger) return undefined;
        range = hit;
        load = Promise.resolve(hit.items);
      }
    }
    if (!range || !load) return undefined;

    const timeout = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), WAIT_MS));
    const cancelled = new Promise<undefined>((resolve) => token.onCancellationRequested(() => resolve(undefined)));
    const loaded = await Promise.race([load, timeout, cancelled]);
    const items = loaded ?? quick;
    const { from, to, quote } = range;
    const at = (o: number) => doc.positionAt(o);
    // aceitar uma função já mostra os parâmetros dela (a menos que a pessoa tenha desligado isso, aqui ou no VS Code)
    const hints = featureOn('parameterInfo') && vscode.workspace.getConfiguration('editor', doc).get<boolean>('parameterHints.enabled', true);
    return new vscode.CompletionList(
      items.map((s, index) => {
        const item = new vscode.CompletionItem(s.label, KINDS[s.kind]);
        item.insertText = s.snippet ? new vscode.SnippetString(s.insert) : s.insert;
        item.range = { inserting: new vscode.Range(at(from), position), replacing: new vscode.Range(at(from), at(Math.max(to, offset))) };
        if (s.detail) item.detail = s.detail;
        // Mantém a ordem do banco (colunas na ordem da tabela) dentro de cada grupo.
        item.sortText = `${s.rank}${String(index).padStart(5, '0')}`;
        if (quote) item.filterText = s.insert;
        if (s.docs) this.sources.set(item, { suggestion: s, kind, doc });
        if (hints && s.hints) item.command = { command: 'editor.action.triggerParameterHints', title: '' };
        return item;
      }),
      // Passou do tempo: o que carregar depois fica guardado, e o editor pergunta de novo a cada tecla.
      loaded === undefined && !token.isCancellationRequested,
    );
  }
}
