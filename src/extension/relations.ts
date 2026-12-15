import { t } from '../core/i18n';
import { buildSelect, equalsFilter } from '../core/table';
import type { Driver, JsonValue, NodeRef, SqlDialect, TableInfo } from '../core/types';
import type { QueryRunner } from './runner';

// ---------------------------------------------------------------------------------------------------------------------
// Navegação por chave estrangeira a partir de uma grade: "espiar o registro referenciado" (painéis flutuantes de `media/peek.js`,
// aninháveis), "ir ao registro referenciado" e "registros que referenciam" (abrem a aba de dados já filtrada). A mesma para a aba de
// dados, o painel de resultados e as saídas de notebook: muda só de onde vêm as relações das linhas mostradas (`RelationRoot`).
// ---------------------------------------------------------------------------------------------------------------------

/** Linhas que o painel "espiar registro" traz: uma chave estrangeira aponta para uma linha só (a chave é única), o resto é folga para referências sem unicidade. */
export const PEEK_ROWS = 20;

/** Quanto tempo a estrutura de uma tabela espiada vale (a mesma tabela aparece em vários painéis; o schema pode mudar entre um resultado e outro). */
const INFO_TTL_MS = 20_000;

const label = (path: string[]) => path.slice(-2).join('.');

/** Uma chave estrangeira das linhas mostradas: a tabela do outro lado e as colunas dela. */
export interface OutgoingTarget {
  refPath: string[];
  refColumns: string[];
}

/** Uma tabela que aponta para as linhas mostradas: ela e as colunas DELA que apontam. */
export interface IncomingTarget {
  path: string[];
  columns: string[];
}

/** As relações das linhas que a grade mostra, na MESMA ordem das listas `fks`/`incoming` que a página recebeu (ela manda o índice). */
export interface RelationRoot {
  connectionId: string;
  fks: OutgoingTarget[];
  incoming: IncomingTarget[];
}

/** Filtro da aba que se abre, calculado depois que as colunas da tabela de destino são lidas (tipo de cada coluna → literal). */
export type FilterFn = (info: TableInfo, dialect: SqlDialect) => string;

export interface RelationDeps {
  runner: QueryRunner;
  /** Abre a aba de dados de uma tabela já filtrada. */
  openTable(connectionId: string, ref: NodeRef, filter: FilterFn): Promise<unknown>;
}

/** Um painel aberto na grade: de que conexão e tabela é (para as chaves estrangeiras de dentro dele) e como abri-lo numa aba. */
interface PeekEntry {
  connectionId: string;
  info: TableInfo;
  open: () => Promise<void>;
}

export class GridRelations {
  /** Painéis de registro referenciado abertos na grade (id que a página deu → tabela e como abrir na aba). */
  private readonly peeks = new Map<number, PeekEntry>();
  private readonly infos = new Map<string, { at: number; info: TableInfo }>();

  constructor(
    private readonly deps: RelationDeps,
    /** As relações das linhas na tela agora (`undefined` = nenhuma: outra coisa na tela, ou a tabela ainda não foi lida). */
    private readonly root: () => RelationRoot | undefined,
    private readonly post: (message: Record<string, unknown>) => void,
  ) {}

  /** Quantos painéis a extensão ainda acompanha (os testes conferem que fechar solta). */
  get openPeeks(): number {
    return this.peeks.size;
  }

  /** Trata a mensagem da grade se ela for de relacionamento (devolve `true`); as outras ficam com quem chamou. */
  async handle(m: Record<string, unknown>): Promise<boolean> {
    switch (m.type) {
      case 'peek':
        await this.peek(m);
        return true;
      case 'peekOpen':
        await this.peeks.get(Number(m.id))?.open();
        return true;
      case 'peek:close':
        if (Array.isArray(m.ids)) for (const id of m.ids) this.peeks.delete(Number(id));
        return true;
      case 'goto': {
        const root = this.root();
        const fk = root?.fks[Number(m.index)];
        if (root && fk && validValues(m.values, fk.refColumns.length)) await this.openFiltered(root.connectionId, fk.refPath, fk.refColumns, m.values);
        return true;
      }
      case 'incoming': {
        const root = this.root();
        const inc = root?.incoming[Number(m.index)];
        if (root && inc && validValues(m.values, inc.columns.length)) await this.openFiltered(root.connectionId, inc.path, inc.columns, m.values);
        return true;
      }
      default:
        return false;
    }
  }

  private openFiltered(connectionId: string, path: string[], columns: string[], values: JsonValue[]): Promise<unknown> {
    return this.deps.openTable(connectionId, { kind: 'table', path }, (info, dialect) => equalsFilter(columns, values, info.columns, dialect));
  }

  /** A tabela de um caminho (colunas, chaves, chaves estrangeiras), lida uma vez e reaproveitada por um tempo. */
  private async infoOf(driver: Driver, connectionId: string, path: string[]): Promise<TableInfo> {
    const key = `${connectionId}\u0000${path.join('\u0001')}`;
    const known = this.infos.get(key);
    if (known && Date.now() - known.at < INFO_TTL_MS) return known.info;
    if (!driver.tableInfo) throw new Error(t('This connection type does not read the table schema.'));
    const info = await driver.tableInfo({ kind: 'table', path });
    this.infos.set(key, { at: Date.now(), info });
    return info;
  }

  /**
   * "Espiar registro": lê a linha que uma chave estrangeira aponta e a entrega ao painel da grade. `from` é o painel de onde veio (a chave
   * estrangeira é a dele, não a das linhas da grade); sem `from`, é uma chave das linhas da grade.
   */
  private async peek(m: Record<string, unknown>): Promise<void> {
    const id = Number(m.id);
    if (!Number.isInteger(id) || id <= 0) return;
    try {
      const fromId = m.from === null || m.from === undefined ? undefined : Number(m.from);
      const source = fromId === undefined ? undefined : this.peeks.get(fromId);
      const root = fromId === undefined ? this.root() : undefined;
      const connectionId = source?.connectionId ?? root?.connectionId;
      const fk: OutgoingTarget | undefined = source ? source.info.foreignKeys[Number(m.index)] : root?.fks[Number(m.index)];
      if (!connectionId || !fk || !validValues(m.values, fk.refColumns.length)) throw new Error(t('Invalid relationship.'));
      const values = m.values;
      const { info, raw } = await this.deps.runner.exclusive(connectionId, async (driver) => {
        if (!driver.dialect) throw new Error(t('This connection type does not read the table schema.'));
        const info = await this.infoOf(driver, connectionId, fk.refPath);
        const filter = equalsFilter(fk.refColumns, values, info.columns, driver.dialect);
        const sql = buildSelect(info, { filter, sort: [], page: 0, pageSize: PEEK_ROWS }, driver.dialect);
        return { info, raw: await driver.execute(sql, { maxRows: PEEK_ROWS + 1 }) };
      });
      const more = raw.rows.length > PEEK_ROWS;
      this.peeks.set(id, { connectionId, info, open: async () => void (await this.openFiltered(connectionId, fk.refPath, fk.refColumns, values)) });
      this.post({
        type: 'peek:result',
        id,
        title: label(info.path),
        columns: raw.columns.map((c) => {
          const meta = info.columns.find((x) => x.name === c.name);
          return { name: c.name, type: meta?.type ?? c.type, pk: meta?.primaryKey ?? false, fk: info.foreignKeys.flatMap((f, i) => (f.columns.includes(c.name) ? [i] : [])) };
        }),
        fks: info.foreignKeys.map((f) => ({ columns: f.columns, label: `${label(f.refPath)}(${f.refColumns.join(', ')})`, refTable: label(f.refPath), refColumns: f.refColumns })),
        rows: more ? raw.rows.slice(0, PEEK_ROWS) : raw.rows,
        more,
        durationMs: raw.durationMs,
      });
    } catch (e) {
      this.post({ type: 'peek:error', id, message: e instanceof Error ? e.message : String(e) });
    }
  }
}

function validValues(values: unknown, n: number): values is JsonValue[] {
  return Array.isArray(values) && values.length === n && n > 0;
}
