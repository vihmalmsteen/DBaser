import { modelFromInfos } from '../core/erd';
import type { ErdModel } from '../core/erd';
import { t } from '../core/i18n';
import type { Driver, NodeRef, TableInfo } from '../core/types';

/**
 * Diagrama de quem não tem uma consulta única de catálogo (SQLite, DuckDB): desce pela árvore do próprio driver a partir de
 * `ref` (ou da raiz) e usa `tableInfo` de cada tabela/view. Serve onde ler tabela por tabela é barato (em processo).
 */
export async function erdFromTree(driver: Driver, title: string, ref: NodeRef | undefined, maxTables?: number): Promise<ErdModel> {
  if (!driver.tableInfo) throw new Error(t('This driver cannot describe tables.'));
  const infos: Array<{ info: TableInfo; kind: 'table' | 'view' }> = [];
  const walk = async (parent?: NodeRef): Promise<void> => {
    for (const node of await driver.children(parent)) {
      const kind = node.ref.kind;
      if (kind === 'table' || kind === 'view') infos.push({ info: await driver.tableInfo!(node.ref), kind });
      else if ((kind === 'schema' || kind === 'database') && !node.scope) await walk(node.ref);
    }
  };
  if (ref && (ref.kind === 'table' || ref.kind === 'view')) infos.push({ info: await driver.tableInfo(ref), kind: ref.kind });
  else await walk(ref);
  return modelFromInfos(title, infos, { maxTables });
}
