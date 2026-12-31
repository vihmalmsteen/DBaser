import { t } from './i18n';
import type { Column, JsonValue, SqlDialect } from './types';

// ---------------------------------------------------------------------------------------------------------------------
// Comparar dados: duas tabelas (ou consultas) lidas, casadas pela chave, viram "só em A / só em B / diferentes". Funciona
// entre bancos diferentes (PostgreSQL × SQLite × um CSV...), então os valores são comparados pelo que significam
// (10.50 = 10.5, true = 1), não pelo tipo em que cada banco os entrega. Sem `vscode`.
// ---------------------------------------------------------------------------------------------------------------------

export interface CompareSide {
  columns: Column[];
  rows: JsonValue[][];
}

export interface Changed {
  /** Valores da chave (na ordem de `keys`). */
  key: JsonValue[];
  /** A linha em cada lado, nas colunas de `compared`. */
  a: JsonValue[];
  b: JsonValue[];
  /** Nomes das colunas (de `compared`) em que os lados diferem. */
  diffs: string[];
}

export interface CompareResult {
  keys: string[];
  /** Colunas comparadas (as que existem nos dois lados, com o nome como está em A). */
  compared: string[];
  onlyA: JsonValue[][];
  onlyB: JsonValue[][];
  changed: Changed[];
  /** Linhas idênticas nos dois lados. */
  same: number;
  rowsA: number;
  rowsB: number;
  /** Colunas que existem só de um lado (ficaram de fora da comparação). */
  skippedA: string[];
  skippedB: string[];
}

const lower = (s: string) => s.toLowerCase();

/** Colunas que existem nos dois lados (sem diferenciar maiúsculas), com o nome de A. */
export function commonColumns(a: Column[], b: Column[]): string[] {
  const inB = new Set(b.map((c) => lower(c.name)));
  return a.map((c) => c.name).filter((n) => inB.has(lower(n)));
}

const NUMBER = /^[+-]?\d+(\.\d+)?$/;
const TEMPORAL = /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d:\d\d)(\.\d+)?)?(?:Z|[+-]00(?::?00)?)?$/;

/** Forma canônica de um valor: o que é igual em significado vira o mesmo texto. */
export function canon(v: JsonValue | undefined): string {
  if (v === null || v === undefined) return '\u0000NULL';
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'object') return JSON.stringify(v);
  const s = v;
  if (NUMBER.test(s)) {
    let txt = s.startsWith('+') ? s.slice(1) : s;
    if (txt.includes('.')) txt = txt.replace(/0+$/, '').replace(/\.$/, '');
    return txt === '-0' ? '0' : txt;
  }
  const m = TEMPORAL.exec(s);
  if (m) {
    const frac = (m[3] ?? '').replace(/0+$/, '').replace(/^\.$/, '');
    return m[2] ? `${m[1]} ${m[2]}${frac}` : (m[1] ?? s);
  }
  return s;
}

export function sameValue(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  return canon(a) === canon(b);
}

/** Ordem para listar chaves: números como números, o resto como texto. */
function compareKeys(a: JsonValue[], b: JsonValue[]): number {
  for (let i = 0; i < a.length; i++) {
    const x = canon(a[i]);
    const y = canon(b[i]);
    if (x === y) continue;
    if (NUMBER.test(x) && NUMBER.test(y)) return Number(x) < Number(y) ? -1 : 1;
    return x.localeCompare(y, undefined, { numeric: true });
  }
  return 0;
}

function project(side: CompareSide, names: string[], label: string): JsonValue[][] {
  const idx = names.map((n) => side.columns.findIndex((c) => lower(c.name) === lower(n)));
  const missing = names.filter((_, i) => idx[i]! < 0);
  if (missing.length > 0) throw new Error(t('{0} does not have the column {1}.', label, missing.join(', ')));
  return side.rows.map((r) => idx.map((i) => r[i] ?? null));
}

export function compareSides(a: CompareSide, b: CompareSide, keys: string[], only?: string[]): CompareResult {
  if (keys.length === 0) throw new Error(t('Choose at least one column as the key.'));
  const compared = only ?? commonColumns(a.columns, b.columns);
  const comparedLower = compared.map(lower);
  const missingKey = keys.filter((k) => !comparedLower.includes(lower(k)));
  if (missingKey.length > 0) throw new Error(t('The key {0} does not exist on both sides.', missingKey.join(', ')));
  const keyIdx = keys.map((k) => comparedLower.indexOf(lower(k)));

  const rowsA = project(a, compared, 'A');
  const rowsB = project(b, compared, 'B');
  const keyOf = (row: JsonValue[]) => keyIdx.map((i) => row[i]!);
  const hash = (row: JsonValue[]) => keyIdx.map((i) => canon(row[i])).join('\u0001');

  const index = (rows: JsonValue[][], label: string) => {
    const map = new Map<string, JsonValue[]>();
    for (const row of rows) {
      const h = hash(row);
      if (map.has(h)) throw new Error(t('{0} has rows with the same key ({1}): choose columns that identify each row.', label, keys.map((k, i) => `${k}=${canon(keyOf(row)[i])}`).join(', ')));
      map.set(h, row);
    }
    return map;
  };
  const mapA = index(rowsA, 'A');
  const mapB = index(rowsB, 'B');

  const onlyA: JsonValue[][] = [];
  const onlyB: JsonValue[][] = [];
  const changed: Changed[] = [];
  let same = 0;
  for (const [h, ra] of mapA) {
    const rb = mapB.get(h);
    if (!rb) {
      onlyA.push(ra);
      continue;
    }
    const diffs = compared.filter((_, i) => !sameValue(ra[i], rb[i]));
    if (diffs.length === 0) same++;
    else changed.push({ key: keyOf(ra), a: ra, b: rb, diffs });
  }
  for (const [h, rb] of mapB) if (!mapA.has(h)) onlyB.push(rb);

  onlyA.sort((x, y) => compareKeys(keyOf(x), keyOf(y)));
  onlyB.sort((x, y) => compareKeys(keyOf(x), keyOf(y)));
  changed.sort((x, y) => compareKeys(x.key, y.key));
  return {
    keys,
    compared,
    onlyA,
    onlyB,
    changed,
    same,
    rowsA: rowsA.length,
    rowsB: rowsB.length,
    skippedA: a.columns.map((c) => c.name).filter((n) => !comparedLower.includes(lower(n))),
    skippedB: b.columns.map((c) => c.name).filter((n) => !comparedLower.includes(lower(n))),
  };
}

export const differenceCount = (r: CompareResult): number => r.onlyA.length + r.onlyB.length + r.changed.length;

/** Como um valor aparece no texto de diferenças: na forma canônica, para que 10.50, 10.5 e "10.5" não pareçam diferentes. */
const fmt = (v: JsonValue | undefined): string => {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'object') return JSON.stringify(v);
  const c = canon(v);
  return typeof v === 'string' && !NUMBER.test(v) ? JSON.stringify(c) : c;
};

/**
 * Texto de um lado para o editor de diferenças do VS Code: só as linhas que diferem, ordenadas pela chave, uma por linha
 * (`coluna=valor | coluna=valor`). Linhas que existem nos dois lados ficam alinhadas, e o destaque do editor mostra o campo.
 */
export function diffText(r: CompareResult, side: 'a' | 'b'): string {
  const entries: Array<{ key: JsonValue[]; row: JsonValue[] }> = [];
  const keyIdx = r.keys.map((k) => r.compared.findIndex((c) => lower(c) === lower(k)));
  const keyOf = (row: JsonValue[]) => keyIdx.map((i) => row[i]!);
  for (const row of side === 'a' ? r.onlyA : r.onlyB) entries.push({ key: keyOf(row), row });
  for (const c of r.changed) entries.push({ key: c.key, row: side === 'a' ? c.a : c.b });
  entries.sort((x, y) => compareKeys(x.key, y.key));
  return entries.map((e) => r.compared.map((n, i) => `${n}=${fmt(e.row[i])}`).join(' | ')).join('\n') + (entries.length > 0 ? '\n' : '');
}

export interface SyncTarget {
  dialect: SqlDialect;
  /** Caminho da tabela de destino no formato do driver. */
  path: string[];
  /** Tipo de cada coluna no destino (chave = nome em minúsculas), para os literais. */
  types: Record<string, string>;
  /** Colunas que o destino não deixa gravar (calculadas, binárias...), em minúsculas. */
  skip: Set<string>;
  /** O nome da coluna como o destino a escreve (chave = minúsculas); padrão: o de A. */
  names?: Record<string, string>;
}

/**
 * Comandos que deixam o destino igual à origem: INSERT do que só tem na origem, UPDATE do que mudou (só as colunas que
 * diferem), DELETE do que só tem no destino. Nada é executado: o script abre num editor para o usuário conferir.
 */
export function syncStatements(r: CompareResult, target: 'a' | 'b', dest0: SyncTarget): string[] {
  const { dialect } = dest0;
  const name = (n: string) => dialect.quote(dest0.names?.[lower(n)] ?? n);
  const lit = (n: string, v: JsonValue | undefined) => dialect.literal(v ?? null, dest0.types[lower(n)] ?? '');
  const table = dialect.table(dest0.path);
  const writable = r.compared.filter((n) => !dest0.skip.has(lower(n)));
  const keyIdx = r.keys.map((k) => r.compared.findIndex((c) => lower(c) === lower(k)));
  const where = (row: JsonValue[]) =>
    r.keys.map((k, i) => (row[keyIdx[i]!] === null ? `${name(k)} IS NULL` : `${name(k)} = ${lit(k, row[keyIdx[i]!])}`)).join(' AND ');

  const toInsert = target === 'b' ? r.onlyA : r.onlyB;
  const toDelete = target === 'b' ? r.onlyB : r.onlyA;
  const out: string[] = [];
  for (const row of toDelete) out.push(`DELETE FROM ${table} WHERE ${where(row)}`);
  for (const c of r.changed) {
    const from = target === 'b' ? c.a : c.b;
    const dest = target === 'b' ? c.b : c.a;
    const sets = c.diffs.filter((n) => !dest0.skip.has(lower(n)) && !r.keys.some((k) => lower(k) === lower(n)));
    if (sets.length === 0) continue;
    out.push(`UPDATE ${table} SET ${sets.map((n) => `${name(n)} = ${lit(n, from[r.compared.findIndex((c2) => c2 === n)])}`).join(', ')} WHERE ${where(dest)}`);
  }
  for (const row of toInsert) {
    const idx = writable.map((n) => r.compared.indexOf(n));
    out.push(`INSERT INTO ${table} (${writable.map(name).join(', ')}) VALUES (${writable.map((n, i) => lit(n, row[idx[i]!])).join(', ')})`);
  }
  return out;
}

/** O script completo, com transação e um cabeçalho explicando o que ele faz. */
export function syncScript(r: CompareResult, target: 'a' | 'b', dest0: SyncTarget, labels: { source: string; target: string }): string {
  const statements = syncStatements(r, target, dest0);
  const head = [
    `-- ${t('Makes {0} equal to {1} (generated by the data comparison; review before running).', labels.target, labels.source)}`,
    `-- ${t('{0} insert(s), {1} update(s), {2} delete(s).', target === 'b' ? r.onlyA.length : r.onlyB.length, r.changed.length, target === 'b' ? r.onlyB.length : r.onlyA.length)}`,
  ];
  if (statements.length === 0) return head.join('\n') + `\n-- ${t('Nothing to do: the data is already identical.')}\n`;
  return [...head, dest0.dialect.begin + ';', ...statements.map((s) => s + ';'), dest0.dialect.commit + ';'].join('\n') + '\n';
}
