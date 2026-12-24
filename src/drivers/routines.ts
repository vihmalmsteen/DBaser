import type { RoutineInfo } from '../core/types';

// ---------------------------------------------------------------------------------------------------------------------
// As funções e os procedimentos de cada banco, com parâmetros e descrição, para o autocomplete e o Parameter Info. Uma ou duas
// consultas por banco, lidas uma vez e guardadas pelo catálogo. O que o servidor traz de fábrica vem marcado (`builtin`).
// ---------------------------------------------------------------------------------------------------------------------

type Rows = (sql: string, params?: never) => Promise<unknown[][]>;
type RoutineParam = RoutineInfo['params'][number];

const text = (v: unknown): string | undefined => (v === null || v === undefined || String(v).trim() === '' ? undefined : String(v));
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => (x === null || x === undefined ? '' : String(x))) : []);

/**
 * PostgreSQL: as criadas no banco, as de extensões e as do servidor que têm descrição (as que servem a operadores, tipos e
 * índices ficam de fora: ninguém as chama pelo nome).
 */
export async function postgresRoutines(q: Rows): Promise<RoutineInfo[]> {
  const rows = await q(`
    SELECT n.nspname, p.proname, p.prokind::text, p.proretset, pg_get_function_result(p.oid), d.description, pg_function_is_visible(p.oid),
           n.nspname = 'pg_catalog' OR EXISTS (SELECT 1 FROM pg_depend e WHERE e.classid = 'pg_proc'::regclass AND e.objid = p.oid AND e.deptype = 'e'),
           p.pronargs, p.pronargdefaults, p.provariadic <> 0,
           ARRAY(SELECT format_type(u.t, NULL) FROM unnest(COALESCE(p.proallargtypes, p.proargtypes::oid[])) WITH ORDINALITY u(t, i) ORDER BY u.i),
           p.proargnames, p.proargmodes::text[]
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    LEFT JOIN pg_description d ON d.classoid = 'pg_proc'::regclass AND d.objoid = p.oid AND d.objsubid = 0
    WHERE n.nspname <> 'information_schema'
      AND p.prorettype NOT IN ('trigger'::regtype, 'event_trigger'::regtype, 'internal'::regtype, 'cstring'::regtype)
      AND NOT ('internal'::regtype = ANY (p.proargtypes::oid[]) OR 'cstring'::regtype = ANY (p.proargtypes::oid[]))
      AND (n.nspname <> 'pg_catalog' OR d.description !~* '^(implementation of|internal|I/O|join selectivity|restriction selectivity|less-equal-greater|hash$|convert \\S+ to |statistics:|aggregate |(btree|hash|brin|gist|gin|sp-gist|spgist) )')
    ORDER BY p.proname, p.pronargs, p.oid`);
  return rows.map(([schema, name, prokind, set, result, doc, visible, builtin, nargs, ndefaults, variadic, types, names, modes]) => {
    const kind = prokind === 'p' ? 'procedure' : set === true ? 'table' : 'function';
    const argNames = list(names);
    const argModes = list(modes);
    const params: RoutineParam[] = [];
    let input = 0;
    for (const [i, type] of list(types).entries()) {
      const mode = argModes[i] ?? 'i';
      // OUT e as colunas de RETURNS TABLE não são passadas na chamada de uma função (na de um procedimento, o OUT é)
      if (mode === 't' || (mode === 'o' && kind !== 'procedure')) continue;
      if (mode !== 'o') input++;
      params.push({
        ...(argNames[i] ? { name: argNames[i] } : {}),
        // VARIADIC parts text[]: quem chama passa os valores soltos
        type: mode === 'v' ? type.replace(/\[\]$/, '') : type,
        ...(mode === 'o' ? { mode: 'out' as const } : mode === 'b' ? { mode: 'inout' as const } : {}),
        ...(mode !== 'o' && input > Number(nargs) - Number(ndefaults) ? { optional: true } : {}),
        ...(mode === 'v' && variadic === true ? { variadic: true } : {}),
      });
    }
    const returns = kind === 'procedure' ? undefined : text(result);
    const description = text(doc);
    return { name: String(name), schema: String(schema), kind, params, ...(returns ? { returns } : {}), ...(description ? { doc: description } : {}), ...(builtin === true ? { builtin: true } : {}), ...(visible === true ? { visible: true } : {}) };
  });
}

/** MySQL: as criadas em qualquer banco do servidor (as de fábrica não estão em nenhuma tabela: vêm da referência). */
export async function mysqlRoutines(q: Rows): Promise<RoutineInfo[]> {
  const own = (column: string) => `${column} NOT IN ('sys', 'mysql', 'information_schema', 'performance_schema')`;
  const routines = await q(`SELECT routine_schema, routine_name, routine_type, dtd_identifier, routine_comment, routine_schema = DATABASE() FROM information_schema.routines WHERE ${own('routine_schema')} ORDER BY routine_schema, routine_name`);
  const params = await q(`SELECT specific_schema, specific_name, routine_type, parameter_name, dtd_identifier, parameter_mode FROM information_schema.parameters WHERE ordinal_position > 0 AND ${own('specific_schema')} ORDER BY specific_schema, specific_name, ordinal_position`);
  const key = (schema: unknown, name: unknown, type: unknown) => [schema, name, type].map(String).join('\u0001');
  const byRoutine = new Map<string, RoutineParam[]>();
  for (const [schema, name, type, param, dtd, mode] of params) {
    const k = key(schema, name, type);
    const m = String(mode ?? 'IN').toLowerCase();
    const p: RoutineParam = { name: String(param), type: String(dtd), ...(m === 'out' || m === 'inout' ? { mode: m } : {}) };
    byRoutine.set(k, [...(byRoutine.get(k) ?? []), p]);
  }
  return routines.map(([schema, name, type, returns, comment, current]) => {
    const doc = text(comment);
    const result = text(returns);
    return {
      name: String(name),
      schema: String(schema),
      kind: type === 'PROCEDURE' ? 'procedure' : 'function',
      params: byRoutine.get(key(schema, name, type)) ?? [],
      ...(result ? { returns: result } : {}),
      ...(doc ? { doc } : {}),
      ...(Number(current) === 1 ? { visible: true } : {}),
    };
  });
}

/** SQL Server: as criadas no banco da conexão. Uma função é sempre chamada com o esquema na frente. */
export async function mssqlRoutines(q: Rows): Promise<RoutineInfo[]> {
  const rows = await q(`
    SELECT o.object_id, s.name, o.name, RTRIM(o.type), CAST(ep.value AS nvarchar(4000)), pa.parameter_id, pa.name,
           ty.name + CASE WHEN ty.name IN ('char', 'varchar', 'binary', 'varbinary') THEN '(' + CASE WHEN pa.max_length = -1 THEN 'max' ELSE CAST(pa.max_length AS varchar(10)) END + ')'
             WHEN ty.name IN ('nchar', 'nvarchar') THEN '(' + CASE WHEN pa.max_length = -1 THEN 'max' ELSE CAST(pa.max_length / 2 AS varchar(10)) END + ')'
             WHEN ty.name IN ('decimal', 'numeric') THEN '(' + CAST(pa.precision AS varchar(10)) + ', ' + CAST(pa.scale AS varchar(10)) + ')' ELSE '' END,
           CAST(pa.is_output AS int)
    FROM sys.objects o
    JOIN sys.schemas s ON s.schema_id = o.schema_id
    LEFT JOIN sys.extended_properties ep ON ep.class = 1 AND ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.name = 'MS_Description'
    LEFT JOIN sys.parameters pa ON pa.object_id = o.object_id
    LEFT JOIN sys.types ty ON ty.user_type_id = pa.user_type_id
    WHERE o.type IN ('P', 'PC', 'FN', 'IF', 'TF', 'FS', 'FT') AND o.is_ms_shipped = 0
    ORDER BY s.name, o.name, pa.parameter_id`);
  const out = new Map<string, RoutineInfo>();
  for (const [id, schema, name, type, comment, position, param, paramType, output] of rows) {
    const code = String(type);
    let r = out.get(String(id));
    if (!r) {
      const doc = text(comment);
      const table = code === 'IF' || code === 'TF' || code === 'FT';
      r = { name: String(name), schema: String(schema), kind: code === 'P' || code === 'PC' ? 'procedure' : table ? 'table' : 'function', params: [], ...(table ? { returns: 'table' } : {}), ...(doc ? { doc } : {}) };
      out.set(String(id), r);
    }
    if (position === null || position === undefined) continue;
    // o parâmetro 0 é o que a função devolve
    if (Number(position) === 0) r.returns = String(paramType);
    else r.params.push({ name: String(param), type: String(paramType), ...(Number(output) === 1 ? { mode: r.kind === 'procedure' ? 'out' : 'in' } : {}) });
  }
  return [...out.values()];
}

/** Até quantos tipos diferentes um parâmetro mostra; com mais que isso, a função serve para quase tudo e o tipo só atrapalha. */
const MAX_TYPES = 3;

/** O DuckDB tem uma forma para cada combinação de tipos (92 em arg_max): junta as que têm os mesmos parâmetros em uma só. */
function mergeOverloads(routines: RoutineInfo[]): RoutineInfo[] {
  const groups = new Map<string, RoutineInfo[]>();
  for (const r of routines) {
    const key = [r.schema, r.name, r.kind, r.doc, ...r.params.map((p) => `${p.name ?? ''}${p.variadic ? '...' : ''}`)].join('\u0001');
    const group = groups.get(key);
    if (group) group.push(r);
    else groups.set(key, [r]);
  }
  const common = (values: (string | undefined)[]): string | undefined => {
    const types = [...new Set(values.filter((v) => v !== undefined))];
    return types.length > 0 && types.length <= MAX_TYPES ? types.join(' | ') : undefined;
  };
  return [...groups.values()].map((group) => {
    const { returns: _returns, ...first } = group[0]!;
    if (group.length === 1) return group[0]!;
    const returns = common(group.map((r) => r.returns));
    const params = first.params.map(({ type: _type, ...p }, i) => {
      const type = common(group.map((r) => r.params[i]!.type));
      return { ...p, ...(type ? { type } : {}) };
    });
    return { ...first, params, ...(returns ? { returns } : {}) };
  });
}

/** DuckDB: as de fábrica (com a descrição que ele traz) e as macros criadas no banco. */
export async function duckdbRoutines(q: Rows): Promise<RoutineInfo[]> {
  const rows = await q(`
    SELECT schema_name, function_name, function_type, parameters, parameter_types, varargs, return_type, description, examples, internal
    FROM duckdb_functions()
    WHERE function_type IN ('scalar', 'aggregate', 'macro', 'table', 'table_macro', 'window') AND regexp_full_match(function_name, '[A-Za-z][A-Za-z0-9_]*')
      AND NOT regexp_matches(function_name, '^(icu_)?collate_')
    ORDER BY function_name, len(parameters)`);
  const routines = rows.map(([schema, name, type, parameters, types, varargs, returns, description, examples, internal]): RoutineInfo => {
    const names = list(parameters);
    const paramTypes = list(types);
    const table = type === 'table' || type === 'table_macro';
    const params: RoutineParam[] = names.map((n, i) => {
      // sem nome próprio, o DuckDB os chama de col0, col1...; em uma função de tabela, os que têm nome são opções (nome = valor)
      const unnamed = /^col\d+$/.test(n);
      const paramType = paramTypes[i];
      return { ...(unnamed ? {} : { name: n }), ...(paramType && paramType !== 'NULL' ? { type: paramType } : {}), ...(type === 'table' && !unnamed ? { optional: true } : {}) };
    });
    const extra = text(varargs);
    if (extra) params.push({ type: extra, variadic: true, optional: true });
    const doc = text(description);
    const example = list(examples)[0];
    const result = table ? 'table' : text(returns);
    return {
      name: String(name),
      schema: String(schema),
      kind: table ? 'table' : 'function',
      params,
      ...(result ? { returns: result } : {}),
      ...(doc ? { doc } : {}),
      ...(example ? { example } : {}),
      ...(internal === true ? { builtin: true } : {}),
      visible: true,
    };
  });
  return mergeOverloads(routines);
}
