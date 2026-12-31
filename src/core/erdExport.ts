import type { ErdModel, ErdRelation, ErdTable } from './erd';
import { t } from './i18n';
import type { TableDdl } from './types';

// ---------------------------------------------------------------------------------------------------------------------
// Texto a partir do diagrama: Mermaid (`erDiagram`, para colar em documentação/README) e DDL estrutural (CREATE TABLE).
// Só usa o que o diagrama sabe (colunas, tipos, NOT NULL, chaves primárias e estrangeiras). Sem `vscode`.
// ---------------------------------------------------------------------------------------------------------------------

const lower = (s: string) => s.toLowerCase();

/** As tabelas (e as relações entre elas) de um subconjunto; `keys` vazio/ausente = o diagrama todo. */
function subset(model: ErdModel, keys?: string[]): { tables: ErdTable[]; relations: ErdRelation[] } {
  const want = keys && keys.length > 0 ? new Set(keys) : undefined;
  const tables = model.tables.filter((t) => (want ? want.has(t.key) : true));
  const have = new Set(tables.map((t) => t.key));
  return { tables, relations: model.relations.filter((r) => have.has(r.from) && have.has(r.to)) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Mermaid
// ---------------------------------------------------------------------------------------------------------------------

const ident = (s: string) => {
  const t = s.replace(/[^A-Za-z0-9_]/g, '_');
  return /^[A-Za-z_]/.test(t) ? t : `_${t}`;
};
/** Tipo de atributo do Mermaid: sem espaços nem vírgulas (`numeric(10,2)` → `numeric(10_2)`). */
const mtype = (s: string) => {
  const t = (s || 'unknown').trim().replace(/[^A-Za-z0-9_()[\]-]/g, '_');
  return /^[A-Za-z_]/.test(t) ? t : `_${t}`;
};
const mname = (s: string) => {
  const t = s.replace(/[^A-Za-z0-9_-]/g, '_');
  return /^[A-Za-z_]/.test(t) ? t : `_${t}`;
};

/**
 * Diagrama Mermaid (`erDiagram`). Relação "um para muitos": o lado referenciado é `||` (ou `|o` se a chave estrangeira aceita
 * NULL), o de quem referencia é `o{`; a linha é cheia quando a chave estrangeira faz parte da chave primária de quem referencia.
 */
export function toMermaid(model: ErdModel, keys?: string[]): string {
  const { tables, relations } = subset(model, keys);
  const qualified = new Set(tables.map((t) => t.schema ?? '')).size > 1;
  const ids = new Map<string, string>();
  const used = new Set<string>();
  for (const t of tables) {
    const base = ident(qualified && t.schema ? `${t.schema}_${t.name}` : t.name);
    let id = base;
    for (let n = 2; used.has(lower(id)); n++) id = `${base}_${n}`;
    used.add(lower(id));
    ids.set(t.key, id);
  }
  const out = ['erDiagram'];
  for (const t of tables) {
    const id = ids.get(t.key)!;
    const display = qualified && t.schema ? `${t.schema}.${t.name}` : t.name;
    out.push(`    ${id}${id === display ? '' : `["${display.replace(/"/g, "'")}"]`} {`);
    for (const c of t.columns) {
      const marks = [c.primaryKey ? 'PK' : '', c.foreignKey ? 'FK' : ''].filter(Boolean).join(',');
      out.push(`        ${mtype(c.type)} ${mname(c.name)}${marks ? ` ${marks}` : ''}`);
    }
    out.push('    }');
  }
  for (const r of relations) {
    const child = tables.find((t) => t.key === r.from)!;
    const optional = r.fromColumns.some((n) => child.columns.find((c) => lower(c.name) === lower(n))?.nullable);
    const identifying = r.fromColumns.every((n) => child.columns.find((c) => lower(c.name) === lower(n))?.primaryKey);
    const label = (r.name || r.fromColumns.join(',')).replace(/"/g, "'");
    out.push(`    ${ids.get(r.to)!} ${optional ? '|o' : '||'}${identifying ? '--' : '..'}o{ ${ids.get(r.from)!} : "${label}"`);
  }
  return out.join('\n') + '\n';
}

// ---------------------------------------------------------------------------------------------------------------------
// DDL estrutural
// ---------------------------------------------------------------------------------------------------------------------

/** Nome qualificado como o banco escreve: só esquema.tabela (o banco do SQL Server fica de fora). */
function qualifiedName(t: ErdTable, quote: (n: string) => string): string {
  return t.path.slice(-2).map(quote).join('.');
}

/**
 * Tabelas ordenadas para criar (referenciadas antes de quem referencia). As que formam ciclo ficam por último, e as chaves
 * estrangeiras que fecham o ciclo saem em `ALTER TABLE` depois de todos os `CREATE TABLE`.
 */
function creationOrder(tables: ErdTable[], relations: ErdRelation[]): { order: ErdTable[]; deferred: Set<ErdRelation> } {
  const byKey = new Map(tables.map((t) => [t.key, t]));
  const pending = new Map(tables.map((t) => [t.key, new Set<string>()]));
  for (const r of relations) if (r.from !== r.to) pending.get(r.from)!.add(r.to);
  const done = new Set<string>();
  const order: ErdTable[] = [];
  const sorted = [...tables].sort((a, b) => a.key.localeCompare(b.key, undefined, { sensitivity: 'base' }));
  const deferred = new Set<ErdRelation>();
  while (order.length < tables.length) {
    let progress = false;
    for (const t of sorted) {
      if (done.has(t.key)) continue;
      if ([...pending.get(t.key)!].every((d) => done.has(d))) {
        done.add(t.key);
        order.push(t);
        progress = true;
      }
    }
    if (!progress) {
      // ciclo: solta a primeira tabela ainda pendente e adia as chaves dela que apontam para o que ainda não existe
      const t = sorted.find((x) => !done.has(x.key))!;
      for (const r of relations) if (r.from === t.key && !done.has(r.to) && r.to !== t.key) deferred.add(r);
      done.add(t.key);
      order.push(byKey.get(t.key)!);
    }
  }
  return { order, deferred };
}

/**
 * `CREATE TABLE` das tabelas (sem views nem externas), com colunas, tipos como o banco os declara, NOT NULL, chave primária e
 * chaves estrangeiras entre as tabelas do conjunto. NÃO inclui valores padrão, identity/serial, índices nem checks: serve de
 * esqueleto, não de backup. `quote` é a regra de aspas do banco.
 */
export function toDdl(model: ErdModel, keys: string[] | undefined, quote: (name: string) => string): string {
  const { tables: all, relations } = subset(model, keys);
  const tables = all.filter((t) => t.kind === 'table' && !t.external);
  const skipped = all.filter((t) => t.kind === 'view' || t.external);
  const inSet = new Set(tables.map((t) => t.key));
  const rels = relations.filter((r) => inSet.has(r.from) && inSet.has(r.to));
  const outside = model.relations.filter((r) => inSet.has(r.from) && !inSet.has(r.to));
  const { order, deferred } = creationOrder(tables, rels);

  const out: string[] = [
    `-- ${t('Structural DDL generated from the diagram: columns, types, NOT NULL, primary and foreign keys.')}`,
    `-- ${t('Does not include default values, identity/serial, indexes, checks or views: it is a skeleton, not a backup.')}`,
    '',
  ];
  const fkLine = (r: ErdRelation) => {
    const to = tables.find((t) => t.key === r.to)!;
    return `CONSTRAINT ${quote(r.name || `fk_${r.fromColumns.join('_')}`)} FOREIGN KEY (${r.fromColumns.map(quote).join(', ')}) REFERENCES ${qualifiedName(to, quote)} (${r.toColumns.map(quote).join(', ')})`;
  };
  for (const t of order) {
    const lines = t.columns.map((c) => `${quote(c.name)} ${c.type || 'text'}${c.nullable ? '' : ' NOT NULL'}`);
    const pk = t.columns.filter((c) => c.primaryKey).map((c) => quote(c.name));
    if (pk.length > 0) lines.push(`PRIMARY KEY (${pk.join(', ')})`);
    for (const r of rels) if (r.from === t.key && !deferred.has(r)) lines.push(fkLine(r));
    out.push(`CREATE TABLE ${qualifiedName(t, quote)} (\n  ${lines.join(',\n  ')}\n);`, '');
  }
  for (const r of deferred) {
    const from = tables.find((t) => t.key === r.from)!;
    out.push(`ALTER TABLE ${qualifiedName(from, quote)} ADD ${fkLine(r)};`, '');
  }
  const omitted = outside.map((r) => {
    const from = tables.find((t) => t.key === r.from)!;
    const to = model.tables.find((t) => t.key === r.to);
    return `-- ${t('foreign key omitted (target outside the set): {0}({1}) → {2}({3})', from.name, r.fromColumns.join(', '), to ? to.path.slice(-2).join('.') : r.to, r.toColumns.join(', '))}`;
  });
  if (omitted.length > 0) out.push(...omitted, '');
  for (const sk of skipped) out.push(`-- ${sk.external ? t('table from another schema {0} (not included)', sk.path.slice(-2).join('.')) : t('view {0} (not included)', sk.path.slice(-2).join('.'))}`);
  if (tables.length === 0) out.push(`-- ${t('No tables in the set.')}`);
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

// ---------------------------------------------------------------------------------------------------------------------
// DDL completo: cada driver devolve o DDL de uma tabela como o banco o guarda (defaults, identity, checks, índices, chaves
// estrangeiras com ações); aqui as peças viram um script que roda, na ordem certa.
// ---------------------------------------------------------------------------------------------------------------------

export interface ComposeOptions {
  /** Tipo da conexão (postgres, mysql, mssql...): decide o terminador de comando (`GO` no SQL Server). */
  kind: string;
  /** Regra de aspas do banco (só para o esqueleto das tabelas que não deu para ler). */
  quote: (name: string) => string;
  /** Tabelas cujo DDL não foi lido do banco (chave → motivo): saem como esqueleto estrutural, com um aviso. */
  failed?: Map<string, string>;
  /**
   * Que parte do script sai: `all` (padrão), `pre` (cabeçalho, "antes", tabelas, views e partições: o que vem antes dos dados num
   * dump) ou `post` (índices, chaves estrangeiras, triggers e permissões: o que vem depois dos dados).
   */
  phase?: 'all' | 'pre' | 'post';
}

/**
 * As tabelas na ordem de criação (referenciadas antes de quem referencia) e depois as views, só as do conjunto e que não são externas.
 * É também a ordem boa para carregar dados.
 */
export function creationSequence(model: ErdModel, keys: string[] | undefined): { tables: ErdTable[]; views: ErdTable[] } {
  const { tables, relations } = subset(model, keys);
  const real = tables.filter((t) => !t.external);
  const base = real.filter((t) => t.kind === 'table');
  const views = real.filter((t) => t.kind === 'view').sort((a, b) => a.key.localeCompare(b.key, undefined, { sensitivity: 'base' }));
  const inBase = new Set(base.map((t) => t.key));
  return { tables: creationOrder(base, relations.filter((r) => inBase.has(r.from) && inBase.has(r.to))).order, views };
}

/**
 * Junta o DDL lido do banco, nesta ordem: sequências/funções/esquemas de partição ("antes"), tabelas (referenciadas antes de quem
 * referencia) e views, partições, índices/chaves estrangeiras/comentários ("depois"), triggers e, por último, permissões
 * (no fim para dar para cortar: GRANT a um usuário que não existe no destino faz o script parar). Avisos do que o banco tem e o
 * DDL não reproduz viram comentários no topo.
 */
export function composeDdl(model: ErdModel, keys: string[] | undefined, parts: Map<string, TableDdl>, options: ComposeOptions): string {
  const { tables, relations } = subset(model, keys);
  const real = tables.filter((t) => !t.external);
  const base = real.filter((t) => t.kind === 'table');
  const views = real.filter((t) => t.kind === 'view').sort((a, b) => a.key.localeCompare(b.key, undefined, { sensitivity: 'base' }));
  const inBase = new Set(base.map((t) => t.key));
  const { order } = creationOrder(base, relations.filter((r) => inBase.has(r.from) && inBase.has(r.to)));
  const sequence = [...order, ...views];
  const end = options.kind === 'mssql' ? '\nGO' : ';';
  const stmt = (s: string) => `${s.replace(/;\s*$/, '')}${end}`;

  const header = [`-- ${t('DDL generated from the database ({0}): columns with defaults and identity, constraints, indexes, foreign keys, partitions, triggers and permissions.', options.kind)}`];
  const before: string[] = [];
  const body: string[] = [];
  // seções que vêm depois de todas as tabelas; cada item guarda o contexto (USE do MySQL) da tabela de origem
  const sections: Array<{ title: string; field: 'partitions' | 'after' | 'triggers' | 'permissions'; items: Array<{ context?: string; stmts: string[] }> }> = [
    { title: t('Partitions'), field: 'partitions', items: [] },
    { title: t('Indexes, foreign keys and comments'), field: 'after', items: [] },
    { title: t('Triggers'), field: 'triggers', items: [] },
    { title: t('Permissions (remove this section if the users/roles do not exist at the destination)'), field: 'permissions', items: [] },
  ];
  let context: string | undefined;
  for (const tbl of sequence) {
    const label = tbl.path.slice(-2).join('.');
    const part = parts.get(tbl.key);
    if (!part) {
      const why = options.failed?.get(tbl.key);
      header.push(`-- ${t('Warning ({0}): {1}; only the structural skeleton was produced.', label, why ? t('could not read it from the database ({0})', why) : t('DDL not available'))}`);
      const skeleton = toDdl(model, [tbl.key], options.quote).split('\n').filter((l) => !l.startsWith('--') && l.trim() !== '').join('\n');
      body.push(skeleton.replace(/;\s*$/, '') + end, '');
      continue;
    }
    for (const n of part.notes ?? []) header.push(`-- ${t('Warning ({0}): {1}', label, n)}`);
    for (const b of part.before ?? []) if (!before.includes(b)) before.push(b);
    if (part.context && part.context !== context) {
      context = part.context;
      body.push(stmt(context), '');
    }
    body.push(stmt(part.create), '');
    for (const s of sections) {
      const stmts = part[s.field] ?? [];
      if (stmts.length > 0) s.items.push({ ...(part.context ? { context: part.context } : {}), stmts });
    }
  }
  const phase = options.phase ?? 'all';
  if (sequence.length === 0) return phase === 'post' ? '' : `${header[0]}\n-- ${t('No tables or views in the set.')}\n`;
  const out = phase === 'post' ? [] : [...header, ''];
  if (phase !== 'post') {
    if (before.length > 0) out.push(...before.map(stmt), '');
    out.push(...body);
  }
  // as partições entram antes dos dados (um INSERT na tabela mãe precisa de onde cair); o resto depende dos dados e vem depois
  for (const s of phase === 'pre' ? sections.filter((x) => x.field === 'partitions') : phase === 'post' ? sections.filter((x) => x.field !== 'partitions') : sections) {
    if (s.items.length === 0) continue;
    out.push(`-- ${s.title}`);
    for (const item of s.items) {
      // o MySQL resolve nomes pelo banco corrente: volta ao contexto da tabela antes dos comandos dela
      if (item.context && item.context !== context) {
        context = item.context;
        out.push(stmt(context));
      }
      out.push(...item.stmts.map(stmt));
    }
    out.push('');
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}
