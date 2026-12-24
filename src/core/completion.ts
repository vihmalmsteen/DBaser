import { isContainer, isRelation, type SchemaCatalog } from './catalog';
import { t } from './i18n';
import { RESERVED, type SqlContext, type TableRef, type TokenizeOptions } from './sqlContext';
import { ANY_KIND, byName, databasesOf, docsFor, routineDoc, type SqlDoc } from './sqlReference';
import type { RoutineInfo, TreeNode } from './types';

// ---------------------------------------------------------------------------------------------------------------------
// Sugestões de autocomplete para SQL: junta o contexto do cursor (`sqlContext`) com o catálogo de schema. Sem `vscode`:
// a extensão só converte as sugestões em itens do editor.
// ---------------------------------------------------------------------------------------------------------------------

export type SuggestionKind = 'table' | 'view' | 'schema' | 'database' | 'column' | 'alias' | 'keyword' | 'function' | 'collection' | 'field' | 'operator' | 'method' | 'type' | 'procedure';

export interface Suggestion {
  label: string;
  /** Texto inserido no lugar do trecho (já com aspas se o nome precisar). */
  insert: string;
  kind: SuggestionKind;
  detail?: string;
  /** `function`/`method`: o texto é um snippet com `$0` onde fica o cursor. */
  snippet?: boolean;
  /** A documentação mostrada ao lado da lista: uma entrada por forma de escrever. */
  docs?: SqlDoc[];
  /** Ao aceitar, o cursor fica em um parâmetro: vale mostrar as assinaturas. */
  hints?: boolean;
  /** Ordem: valores menores primeiro. */
  rank: number;
}

/** Como um banco escreve nomes: aspas e se mistura de maiúsculas/minúsculas exige aspas. */
export interface Flavor {
  kind: string;
  quote(name: string): string;
  /** PostgreSQL (e Snowflake...) passa nomes sem aspas para minúsculas: `Pedidos` precisa de aspas. */
  foldsToLower: boolean;
}

const SIMPLE = /^[A-Za-z_][A-Za-z0-9_$]*$/;

/** Nome pronto para entrar no SQL: sem aspas quando dá; `openQuote` é o que o usuário já digitou (`"`, `` ` ``, `[`). */
export function identifier(name: string, flavor: Flavor, openQuote?: string): string {
  if (openQuote) {
    const close = openQuote === '[' ? ']' : openQuote;
    return openQuote + name.split(close).join(close + close) + close;
  }
  const needs = !SIMPLE.test(name) || RESERVED.has(name.toUpperCase()) || (flavor.foldsToLower && /[A-Z]/.test(name));
  return needs ? flavor.quote(name) : name;
}

// ---------------------------------------------------------------------------------------------------------------------
// Palavras-chave, tipos e funções
// ---------------------------------------------------------------------------------------------------------------------

/** Palavras que cabem nas cláusulas e não têm (ou nem precisam de) uma entrada na referência. */
const PLAIN_WORDS = 'TRUE FALSE ALL SOME OUTER NATURAL ADD COLUMN KEY TABLE VIEW INDEX FETCH'.split(' ');
/** Onde cabe uma expressão, as palavras que fazem sentido além das colunas e funções. */
const EXPRESSION_WORDS = ['CASE', 'NOT', 'EXISTS', 'NULL', 'TRUE', 'FALSE', 'DISTINCT', 'DISTINCT ON', 'TOP', 'INTERVAL'];
/** O que se escreve depois do tipo de uma coluna, ou como item solto de CREATE TABLE. */
const CONSTRAINT_ITEMS = [
  'PRIMARY KEY', 'FOREIGN KEY', 'REFERENCES', 'UNIQUE', 'CHECK', 'CONSTRAINT', 'DEFAULT', 'NOT NULL', 'NULL', 'AUTO_INCREMENT', 'AUTOINCREMENT', 'IDENTITY',
  'GENERATED ALWAYS AS IDENTITY', 'GENERATED ALWAYS AS', 'COLLATE',
];

/** A palavra na mesma caixa do que já foi digitado: `sel` → `select`. */
const matchCase = (word: string, prefix: string): string => (prefix !== '' && prefix === prefix.toLowerCase() ? word.toLowerCase() : word);

/** Sem conexão, cada item diz de que bancos é. */
const whereFrom = (docs: SqlDoc[], kind: string): { detail?: string } => (kind === ANY_KIND ? { detail: databasesOf(docs) } : {});

/** Palavras com a documentação delas, quando há. As que a referência só tem para outros bancos ficam de fora. */
function wordSuggestions(words: string[], kind: string, prefix: string, rank: number): Suggestion[] {
  const known = byName(docsFor('keywords', kind));
  const anywhere = byName(docsFor('keywords', ANY_KIND));
  return words
    .filter((w) => known.has(w) || !anywhere.has(w))
    .map((w) => {
      const docs = known.get(w);
      const text = matchCase(w, prefix);
      return { label: text, insert: text, kind: 'keyword', ...(docs ? { docs, ...whereFrom(docs, kind) } : {}), rank };
    });
}

function keywordSuggestions(kind: string, prefix: string, only: 'start' | 'all'): Suggestion[] {
  const docs = docsFor('keywords', kind);
  const starters = [...byName(docs.filter((d) => d.starts)).keys()];
  if (only === 'start') return wordSuggestions(starters, kind, prefix, 0);
  const clauses = [...byName(docs.filter((d) => !d.starts)).keys()];
  return [...wordSuggestions(clauses, kind, prefix, 1), ...wordSuggestions(PLAIN_WORDS, kind, prefix, 1), ...wordSuggestions(starters.filter((w) => !clauses.includes(w)), kind, prefix, 2)];
}

/** O resto de um nome composto que já começou: depois de `CREATE UNIQUE`, `INDEX`; depois de `GROUP`, `BY`. */
function continuations(ctx: SqlContext, kind: string): Suggestion[] {
  const out: Suggestion[] = [];
  const seen = new Set<string>();
  for (let n = ctx.lead.length; n > 0; n--) {
    const typed = `${ctx.lead.slice(-n).join(' ')} `;
    for (const [name, docs] of byName(docsFor('keywords', kind))) {
      const rest = name.startsWith(typed) ? name.slice(typed.length) : '';
      if (!rest || seen.has(rest)) continue;
      seen.add(rest);
      const text = matchCase(rest, ctx.prefix);
      out.push({ label: text, insert: text, kind: 'keyword', docs, ...whereFrom(docs, kind), rank: 0 });
    }
  }
  return out;
}

function typeSuggestions(kind: string, prefix: string): Suggestion[] {
  return [...byName(docsFor('types', kind))].map(([name, docs]) => ({ label: matchCase(name, prefix), insert: matchCase(name, prefix), kind: 'type', docs, ...whereFrom(docs, kind), rank: 0 }));
}

/** Como uma função entra no texto, com o cursor onde se continua a escrever. */
function callSnippet(name: string, docs: SqlDoc[]): { insert: string; snippet?: boolean; hints?: boolean } {
  const signatures = docs.map((d) => d.signature).filter((x) => x !== undefined);
  const escaped = name.replace(/[\\$}]/g, '\\$&');
  if (signatures.every((x) => x.bare)) return { insert: name };
  const over = signatures.every((x) => x.suffix?.startsWith('OVER'));
  if (signatures.every((x) => x.params.length === 0)) return { insert: over ? `${escaped}() OVER ($0)` : `${escaped}()$0`, snippet: true };
  return { insert: over ? `${escaped}($1) OVER ($0)` : `${escaped}($0)`, snippet: true, hints: true };
}

/** `tables`: só as que se usam no FROM; senão, todas as outras. */
function functionSuggestions(kind: string, prefix: string, rank: number, tables: boolean): Suggestion[] {
  const docs = docsFor('functions', kind).filter((d) => !tables || d.table);
  return [...byName(docs)].map(([name, list]) => {
    const label = matchCase(name, prefix);
    return { label, ...callSnippet(label, list), kind: 'function', docs: list, ...whereFrom(list, kind), rank };
  });
}

/** Funções e procedimentos lidos do banco. As da referência ficam com o texto dela, que é mais completo. */
function routineSuggestions(routines: RoutineInfo[], flavor: Flavor, ctx: SqlContext, wanted: 'expression' | 'table' | 'procedure', inSchema?: string): Suggestion[] {
  const known = new Set(docsFor('functions', flavor.kind).map((d) => d.name.toLowerCase()));
  const upperCase = ctx.prefix.length > 1 && ctx.prefix === ctx.prefix.toUpperCase() && ctx.prefix !== ctx.prefix.toLowerCase();
  const groups = new Map<string, RoutineInfo[]>();
  for (const r of routines) {
    if (wanted === 'procedure' ? r.kind !== 'procedure' : r.kind === 'procedure') continue;
    if (wanted === 'table' && r.kind !== 'table') continue;
    if (inSchema !== undefined && r.schema?.toLowerCase() !== inSchema) continue;
    if (inSchema === undefined && r.builtin && known.has(r.name.toLowerCase())) continue;
    const key = `${r.builtin ? '' : (r.schema ?? '')}\u0001${r.name}`;
    const list = groups.get(key);
    if (list) list.push(r);
    else groups.set(key, [r]);
  }
  const out: Suggestion[] = [];
  for (const list of groups.values()) {
    const r = list[0]!;
    const docs = list.map((x) => routineDoc(x, flavor.kind));
    const own = r.builtin && upperCase ? r.name.toUpperCase() : r.builtin ? r.name : identifier(r.name, flavor, ctx.quote);
    const qualified = r.builtin || r.visible || inSchema !== undefined || !r.schema ? own : `${identifier(r.schema, flavor)}.${own}`;
    // EXEC não leva parênteses
    const call = flavor.kind === 'mssql' && r.kind === 'procedure' ? { insert: qualified } : callSnippet(qualified, docs);
    out.push({ label: r.builtin ? own : r.name, ...call, kind: r.kind === 'procedure' ? 'procedure' : 'function', docs, ...(!r.builtin && r.schema ? { detail: r.schema } : {}), rank: r.builtin ? 4 : 1 });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Sugestões
// ---------------------------------------------------------------------------------------------------------------------

const KIND_OF: Record<string, SuggestionKind> = { table: 'table', view: 'view', schema: 'schema', database: 'database', folder: 'schema', collection: 'collection' };

function relationItem(n: TreeNode, flavor: Flavor, ctx: SqlContext, rank: number): Suggestion {
  return { label: n.label, insert: identifier(n.label, flavor, ctx.quote), kind: KIND_OF[n.ref.kind] ?? 'table', detail: n.ref.kind === 'view' ? 'view' : n.description, rank };
}

/** A tabela (do catálogo) a que cada referência do comando se refere; as que não existem ficam de fora. */
async function resolveTables(refs: TableRef[], catalog: SchemaCatalog): Promise<Array<{ ref: TableRef; node: TreeNode }>> {
  const out: Array<{ ref: TableRef; node: TreeNode }> = [];
  for (const ref of refs) {
    const node = await catalog.resolve(ref.parts);
    if (node && isRelation(node)) out.push({ ref, node });
  }
  return out;
}

const label = (r: TableRef): string => r.alias ?? r.parts[r.parts.length - 1] ?? '';

export interface SuggestEnv {
  /** Sem catálogo (não há conexão, ou o servidor demora): só o que a referência sabe. */
  catalog?: SchemaCatalog;
  flavor: Flavor;
}

/** Sugestões para o contexto. A lista não vem filtrada pelo que foi digitado: o editor filtra. */
export async function suggestSql(ctx: SqlContext, env: SuggestEnv): Promise<Suggestion[]> {
  const { catalog, flavor } = env;
  const { kind } = flavor;
  const out: Suggestion[] = [];
  const routines = async () => (catalog ? catalog.routines() : []);
  switch (ctx.kind) {
    case 'none':
      return [];
    case 'start':
      return unique([...continuations(ctx, kind), ...keywordSuggestions(kind, ctx.prefix, 'start')]);
    case 'keyword':
      return unique([...continuations(ctx, kind), ...keywordSuggestions(kind, ctx.prefix, 'all')]);
    case 'type':
      return typeSuggestions(kind, ctx.prefix);
    case 'constraint':
      return unique([...continuations(ctx, kind), ...wordSuggestions(CONSTRAINT_ITEMS, kind, ctx.prefix, 1)]);
    case 'procedure': {
      if (!catalog) return [];
      out.push(...routineSuggestions(await routines(), flavor, ctx, 'procedure'));
      for (const n of (await catalog.relations()).containers) out.push(relationItem(n, flavor, ctx, 2));
      return out;
    }
    case 'table': {
      // uma função que devolve linhas cabe no FROM; depois de INSERT INTO, UPDATE e DROP TABLE, só uma tabela de verdade
      const after = ctx.lead[ctx.lead.length - 1];
      const reads = after === undefined || after === 'FROM' || after === 'JOIN';
      if (catalog) {
        const [{ relations, containers }, own] = await Promise.all([catalog.relations(), reads ? routines() : []]);
        for (const n of relations) out.push(relationItem(n, flavor, ctx, 0));
        for (const n of containers) out.push(relationItem(n, flavor, ctx, 1));
        out.push(...routineSuggestions(own, flavor, ctx, 'table').map((s) => ({ ...s, rank: s.rank + 1 })));
      }
      if (reads) out.push(...functionSuggestions(kind, ctx.prefix, 3, true));
      return out;
    }
    case 'member': {
      if (!catalog) return [];
      // `alias.` / `tabela.` → colunas; `esquema.` → tabelas, funções e procedimentos.
      const last = ctx.qualifier[ctx.qualifier.length - 1]!.toLowerCase();
      const byAlias = ctx.qualifier.length === 1 ? ctx.tables.find((t) => t.alias?.toLowerCase() === last) : undefined;
      const byTable =
        !byAlias && ctx.qualifier.length === 1
          ? ctx.tables.find((t) => !t.alias && t.parts.length === 1 && t.parts[0]!.toLowerCase() === last)
          : undefined;
      const table = byAlias ?? byTable;
      const parts = table ? table.parts : ctx.qualifier;
      const { node, children } = await catalog.members(parts);
      if (!table && ctx.qualifier.length === 1) out.push(...routineSuggestions((await routines()).filter((r) => !r.builtin), flavor, ctx, ctx.expects === 'column' ? 'expression' : (ctx.expects ?? 'expression'), last));
      if (!node || ctx.expects === 'procedure') return out;
      for (const c of children) {
        if (c.ref.kind === 'column') out.push({ label: c.label, insert: identifier(c.label, flavor, ctx.quote), kind: 'column', ...(c.description ? { detail: c.description } : {}), rank: 0 });
        else if (isRelation(c) || isContainer(c)) out.push(relationItem(c, flavor, ctx, isRelation(c) ? 0 : 1));
      }
      return out;
    }
    case 'column': {
      const refs = ctx.intoTable ? [ctx.intoTable] : ctx.tables;
      const resolved = catalog ? await resolveTables(refs, catalog) : [];
      const several = resolved.length > 1;
      const seen = new Map<string, number>();
      for (const { ref, node } of resolved) {
        for (const c of await catalog!.columns(node.ref)) {
          seen.set(c.label.toLowerCase(), (seen.get(c.label.toLowerCase()) ?? 0) + 1);
          const detail = [c.description, several ? label(ref) : ''].filter(Boolean).join(' · ');
          out.push({ label: c.label, insert: identifier(c.label, flavor, ctx.quote), kind: 'column', ...(detail ? { detail } : {}), rank: 0 });
        }
      }
      if (ctx.intoTable) return out;
      // Com várias tabelas, uma coluna de mesmo nome em duas é ambígua: oferece também `alias.coluna`.
      if (several) {
        for (const { ref, node } of resolved) {
          for (const c of await catalog!.columns(node.ref)) {
            if ((seen.get(c.label.toLowerCase()) ?? 0) > 1) {
              const text = `${identifier(label(ref), flavor, ctx.quote)}.${identifier(c.label, flavor, ctx.quote)}`;
              out.push({ label: `${label(ref)}.${c.label}`, insert: text, kind: 'column', ...(c.description ? { detail: c.description } : {}), rank: 0 });
            }
          }
        }
      }
      for (const { ref } of resolved) out.push({ label: label(ref), insert: identifier(label(ref), flavor, ctx.quote), kind: 'alias', detail: ref.alias ? ref.parts.join('.') : t('table'), rank: 1 });
      out.push(...routineSuggestions(await routines(), flavor, ctx, 'expression'), ...functionSuggestions(kind, ctx.prefix, 2, false));
      out.push(...unique([...continuations(ctx, kind).map((s) => ({ ...s, rank: 3 })), ...wordSuggestions(EXPRESSION_WORDS, kind, ctx.prefix, 3)]));
      return out;
    }
  }
}

/** Uma palavra só aparece uma vez (o resto de um nome composto pode ser também uma palavra solta). */
function unique(items: Suggestion[]): Suggestion[] {
  const seen = new Set<string>();
  return items.filter((s) => !seen.has(s.label) && seen.add(s.label));
}

const BACKTICK = (n: string) => '`' + n.split('`').join('``') + '`';
const DOUBLE = (n: string) => `"${n.split('"').join('""')}"`;
const BRACKET = (n: string) => `[${n.split(']').join(']]')}]`;

/** Aspas e dobra de maiúsculas de cada tipo de conexão SQL (sem precisar do driver conectado). */
export function flavorFor(kind: string): Flavor {
  switch (kind) {
    case 'mysql':
    case 'databricks':
      return { kind, quote: BACKTICK, foldsToLower: false };
    case 'mssql':
      return { kind, quote: BRACKET, foldsToLower: false };
    case 'postgres':
      return { kind, quote: DOUBLE, foldsToLower: true };
    default:
      return { kind, quote: DOUBLE, foldsToLower: false };
  }
}

/** Como as fichas SQL deste tipo de conexão são escritas. */
export function tokenOptionsFor(kind: string): TokenizeOptions {
  return {
    ...(kind === 'mssql' ? { brackets: true } : {}),
    ...(kind === 'mysql' || kind === 'databricks' ? { backslashEscapes: true } : {}),
    ...(kind === 'mysql' ? { dollarQuotes: false, hashComments: true } : {}),
  };
}
