import { tokenOptionsFor } from '../core/completion';
import { t } from '../core/i18n';
import type { ResultEdit } from '../core/resultEdit';
import { describeResultEdit, EDITABLE_KINDS, parseChangeSet, remapChanges, resolutionPlan, type EditDescription } from '../core/resultTable';
import { analyzeSelect, mapSelectColumns } from '../core/selectSource';
import { applyChanges } from '../core/table';
import type { Driver, QueryResult, TableInfo } from '../core/types';

// ---------------------------------------------------------------------------------------------------------------------
// Resultado de consulta editável: liga a análise do SELECT (`core/selectSource`) ao catálogo do banco. Não usa `vscode`: roda em
// Node puro (os testes de banco chamam `describeEdit` direto). Nada aqui lança para quem chama: se algo falha, o resultado só
// fica somente leitura, como sempre foi.
// ---------------------------------------------------------------------------------------------------------------------

/** Ajustes do cache (os testes mexem neles). */
export const editCache = {
  /** Quanto tempo o que foi lido do catálogo vale: uma consulta repetida em seguida não volta ao servidor. */
  ttlMs: 20_000,
  /** O catálogo não pode segurar a exibição do resultado: passou disso, mostra sem edição. */
  timeoutMs: 10_000,
  now: (): number => Date.now(),
};

interface Entry {
  at: number;
  info: Promise<TableInfo | undefined>;
}

/** Por driver (= por sessão): quando a conexão é refeita, o driver é outro e o cache também. */
const caches = new WeakMap<Driver, Map<string, Entry>>();

/** Esquece o que se sabe das tabelas desta sessão (o schema mudou, o banco padrão mudou, ou acabou de gravar). */
export function invalidateEditCache(driver: Driver): void {
  caches.delete(driver);
}

/** Comandos que podem mudar o que uma tabela é ou como um nome sem esquema se resolve (`USE`, `SET search_path`, DDL, procedimentos). */
const SCHEMA_CHANGING = /^\s*(?:(?:--[^\n]*\n|\/\*[\s\S]*?\*\/|\s)*)(create|alter|drop|rename|truncate|attach|detach|use|set|reset|exec|execute|call|do|pragma|comment|grant|revoke|import|install|load|vacuum|reindex|sp_rename)\b/i;

/** O comando pode ter mudado o schema ou o esquema padrão: quem executa chama `invalidateEditCache` quando for `true`. */
export function changesSchema(sql: string): boolean {
  return SCHEMA_CHANGING.test(sql);
}

/** Acha a tabela no banco e lê as colunas e a chave primária. `undefined` se não existe, não dá permissão ou não é uma tabela editável de verdade. */
async function loadTable(driver: Driver, kind: string, table: string[], quoted: boolean[]): Promise<TableInfo | undefined> {
  try {
    const plan = resolutionPlan(kind, table, quoted, driver.dialect!);
    if (!plan) return undefined;
    let path: string[] | undefined;
    for (const sql of plan.queries) {
      const found = await driver.execute(sql, { maxRows: 5 });
      if (found.rows.length > 0) {
        path = plan.toPath(found.rows);
        break;
      }
    }
    return path ? await driver.tableInfo!({ kind: 'table', path }) : undefined;
  } catch {
    return undefined;
  }
}

function findTable(driver: Driver, kind: string, table: string[], quoted: boolean[]): Promise<TableInfo | undefined> {
  const key = `${kind}\u0000${table.join('\u0001')}\u0000${quoted.map(Number).join('')}`;
  let cache = caches.get(driver);
  if (!cache) caches.set(driver, (cache = new Map()));
  const hit = cache.get(key);
  if (hit && editCache.now() - hit.at < editCache.ttlMs) return hit.info;
  const entry: Entry = { at: editCache.now(), info: loadTable(driver, kind, table, quoted) };
  cache.set(key, entry);
  return entry.info;
}

async function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * O resultado de `sql` pode ser editado na grade? Só se for um SELECT simples de uma tabela (ver `analyzeSelect`) com a chave primária
 * inteira no resultado. Devolve a descrição para a webview (`edit`) ou, quando o SELECT é simples mas não dá para editar, o motivo
 * (`editNote`). Chamada com a sessão já reservada para a consulta; nunca lança.
 */
export async function describeEdit(driver: Driver, kind: string, sql: string, result: QueryResult): Promise<EditDescription> {
  try {
    if (!EDITABLE_KINDS.has(kind) || !driver.tableInfo || !driver.dialect || result.columns.length === 0) return {};
    const source = analyzeSelect(sql, tokenOptionsFor(kind));
    if (!source.ok) return {};
    const info = await within(findTable(driver, kind, source.table, source.quoted), editCache.timeoutMs);
    if (!info) return {};
    const mapping = mapSelectColumns(source.items, result.columns.map((c) => c.name));
    if (!mapping) return {};
    return describeResultEdit(info, mapping, result.columns);
  } catch {
    return {};
  }
}

/**
 * Grava as alterações que a grade do resultado mandou. `changes` usa os nomes de coluna do RESULTADO; aqui viram os da tabela (e o que
 * não existe ou não é editável é recusado) e vão pelo mesmo caminho da aba de dados: uma transação, cada comando afeta 1 linha.
 * `info`: a tabela já lida; sem ela, lê agora (o que vale na hora de gravar, não o cache).
 */
export async function applyResultChanges(driver: Driver, edit: ResultEdit, info: TableInfo | undefined, changes: unknown): Promise<{ statements: number }> {
  const mapped = remapChanges(edit, parseChangeSet(changes));
  let table = info;
  if (!table) {
    if (!driver.tableInfo) throw new Error(t('This connection type does not support editing data.'));
    table = await driver.tableInfo({ kind: 'table', path: edit.table.path });
  }
  const done = await applyChanges(driver, table, mapped);
  invalidateEditCache(driver);
  return done;
}
