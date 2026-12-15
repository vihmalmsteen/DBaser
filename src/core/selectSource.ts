import { tokenize, type Token, type TokenizeOptions } from './sqlContext';

// ---------------------------------------------------------------------------------------------------------------------
// De onde vêm as linhas de um SELECT: diz se cada linha do resultado é UMA linha de uma única tabela (a condição para editar o
// resultado na grade) e, se for, qual é a tabela e o que cada item da lista de colunas é (coluna pura, `*`, expressão).
// Puro (sem `vscode`, sem rede): a extensão cruza isto com o catálogo do banco. Na dúvida recusa: errar para "somente leitura"
// é barato; errar para "editável" grava na linha errada.
// ---------------------------------------------------------------------------------------------------------------------

/** Um item da lista de colunas do SELECT. */
export type SelectItem =
  /** `*` ou `alias.*`. */
  | { kind: 'star'; qualifier?: string[] }
  /** `[alias.]coluna [AS apelido]`: uma coluna da tabela, sem cálculo. `alias` só existe quando foi dado um apelido. */
  | { kind: 'column'; name: string; quoted: boolean; qualifier?: string[]; alias?: string }
  /** Qualquer outra coisa (`upper(nome)`, `a + b`, `1`, subconsulta...): coluna calculada, sem correspondência na tabela. */
  | { kind: 'expr' };

export type SelectRejection =
  | 'empty'
  | 'not-select'
  | 'multiple-statements'
  | 'cte'
  | 'no-from'
  | 'subquery-source'
  | 'function-source'
  | 'join'
  | 'set-operation'
  | 'group'
  | 'distinct'
  | 'aggregate'
  | 'window'
  | 'select-into'
  | 'set-returning'
  | 'unsupported';

export type SelectAnalysis =
  | {
      ok: true;
      /** Nome da tabela como foi escrito, sem aspas (`public.users` → ['public', 'users']); de 1 a 3 partes. */
      table: string[];
      /** Para cada parte de `table`: foi escrita entre aspas (preserva maiúsculas) ou não (o banco decide). */
      quoted: boolean[];
      /** Apelido da tabela (`FROM users u`). */
      alias?: string;
      items: SelectItem[];
    }
  | { ok: false; reason: SelectRejection };

const reject = (reason: SelectRejection): SelectAnalysis => ({ ok: false, reason });

/** Funções de agregação: com elas o resultado deixa de ser "uma linha por linha da tabela". */
const AGGREGATES = new Set(
  (
    'COUNT COUNT_BIG SUM AVG MIN MAX TOTAL GROUP_CONCAT STRING_AGG LISTAGG ARRAY_AGG JSON_AGG JSONB_AGG JSON_ARRAYAGG JSON_OBJECTAGG JSON_GROUP_ARRAY JSON_GROUP_OBJECT JSONB_OBJECT_AGG JSON_OBJECT_AGG XMLAGG ' +
    'BOOL_AND BOOL_OR EVERY BIT_AND BIT_OR BIT_XOR BITSTRING_AGG STDDEV STDDEV_POP STDDEV_SAMP STDEV STDEVP VARIANCE VAR_POP VAR_SAMP VARP CORR COVAR_POP COVAR_SAMP ' +
    'PERCENTILE_CONT PERCENTILE_DISC MODE MEDIAN QUANTILE QUANTILE_CONT QUANTILE_DISC ANY_VALUE ARG_MAX ARG_MIN MAX_BY MIN_BY FIRST LAST LIST HISTOGRAM PRODUCT FSUM KURTOSIS SKEWNESS ENTROPY ' +
    'APPROX_COUNT_DISTINCT APPROX_COUNT_DISTINCT_AGG CHECKSUM_AGG GROUPING GROUPING_ID REGR_AVGX REGR_AVGY REGR_COUNT REGR_INTERCEPT REGR_R2 REGR_SLOPE REGR_SXX REGR_SXY REGR_SYY'
  ).split(' '),
);

/** Funções que devolvem várias linhas por linha de entrada quando estão na lista de colunas: o resultado deixa de ser 1:1. */
const SET_RETURNING = new Set(
  (
    'UNNEST GENERATE_SERIES GENERATE_SUBSCRIPTS JSON_ARRAY_ELEMENTS JSON_ARRAY_ELEMENTS_TEXT JSONB_ARRAY_ELEMENTS JSONB_ARRAY_ELEMENTS_TEXT JSON_EACH JSON_EACH_TEXT JSONB_EACH JSONB_EACH_TEXT ' +
    'JSON_OBJECT_KEYS JSONB_OBJECT_KEYS JSON_TO_RECORDSET JSONB_TO_RECORDSET REGEXP_MATCHES REGEXP_SPLIT_TO_TABLE STRING_TO_TABLE RANGE'
  ).split(' '),
);

/** Palavras que, sozinhas na lista de colunas, são valores e não colunas (`SELECT user`, `SELECT current_date`). */
const VALUE_WORDS = new Set(
  'NULL TRUE FALSE USER CURRENT_USER SESSION_USER SYSTEM_USER CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP LOCALTIME LOCALTIMESTAMP CURRENT_CATALOG CURRENT_SCHEMA CURRENT_ROLE DEFAULT NOT EXISTS CASE INTERVAL'.split(' '),
);

/** Modificadores do MySQL que vêm logo depois do SELECT e não mudam as linhas. */
const MYSQL_MODIFIERS = new Set('SQL_CALC_FOUND_ROWS SQL_NO_CACHE SQL_CACHE SQL_SMALL_RESULT SQL_BIG_RESULT SQL_BUFFER_RESULT HIGH_PRIORITY STRAIGHT_JOIN'.split(' '));

/** Depois do nome da tabela, estas palavras começam outra parte do comando: não são apelido. */
const NOT_AN_ALIAS = new Set(
  'WHERE GROUP HAVING ORDER LIMIT OFFSET FETCH FOR UNION INTERSECT EXCEPT MINUS WINDOW QUALIFY JOIN INNER LEFT RIGHT FULL CROSS NATURAL OUTER STRAIGHT_JOIN USE FORCE IGNORE INDEXED NOT WITH ON USING PIVOT UNPIVOT TABLESAMPLE LATERAL OPTION INTO LOCK PARTITION APPLY SAMPLE'.split(' '),
);

const JOIN_WORDS = new Set('JOIN INNER LEFT RIGHT FULL CROSS NATURAL OUTER STRAIGHT_JOIN APPLY LATERAL'.split(' '));

/** MySQL: `# comentário` vai até o fim da linha (o tokenizador do núcleo não conhece). */
function lex(sql: string, options: TokenizeOptions): Token[] {
  let text = sql;
  for (let guard = 0; guard < 100; guard++) {
    const all = tokenize(text, options);
    const hash = options.backslashEscapes ? all.find((t) => t.kind === 'symbol' && t.text === '#') : undefined;
    if (!hash) return all.filter((t) => t.kind !== 'comment');
    const eol = text.indexOf('\n', hash.start);
    const end = eol < 0 ? text.length : eol;
    text = text.slice(0, hash.start) + ' '.repeat(end - hash.start) + text.slice(end);
  }
  return [];
}

/**
 * Analisa UM comando SQL. `options` são as do tokenizador do banco (`tokenOptionsFor(kind)`: colchetes no SQL Server, barra
 * invertida no MySQL).
 */
export function analyzeSelect(sql: string, options: TokenizeOptions = {}): SelectAnalysis {
  let toks = lex(sql, options);
  let end = toks.length;
  while (end > 0 && toks[end - 1]!.kind === 'symbol' && toks[end - 1]!.text === ';') end--;
  toks = toks.slice(0, end);
  if (toks.length === 0) return reject('empty');
  const n = toks.length;

  const sym = (i: number, s: string): boolean => toks[i]?.kind === 'symbol' && toks[i]!.text === s;
  const word = (i: number): string => (toks[i]?.kind === 'word' ? toks[i]!.value.toUpperCase() : '');
  const isName = (i: number): boolean => toks[i]?.kind === 'word' || toks[i]?.kind === 'quoted';
  const isAliasToken = (i: number): boolean => isName(i) || toks[i]?.kind === 'string';

  if (toks.some((t) => t.kind === 'symbol' && t.text === ';')) return reject('multiple-statements');
  const first = word(0);
  if (first === 'WITH') return reject('cte');
  if (first !== 'SELECT') return reject('not-select');

  // Profundidade de parênteses de cada ficha e o par de cada parêntese.
  const depth: number[] = new Array<number>(n).fill(0);
  const match: number[] = new Array<number>(n).fill(-1);
  const stack: number[] = [];
  for (let i = 0; i < n; i++) {
    if (sym(i, '(')) {
      depth[i] = stack.length;
      stack.push(i);
    } else if (sym(i, ')')) {
      const open = stack.pop();
      if (open === undefined) return reject('unsupported');
      depth[i] = stack.length;
      match[open] = i;
      match[i] = open;
    } else depth[i] = stack.length;
  }
  if (stack.length > 0) return reject('unsupported');

  // Em qualquer lugar: função de janela (`f(...) OVER (...)`).
  for (let i = 1; i < n; i++) if (word(i) === 'OVER' && sym(i - 1, ')')) return reject('window');
  // No nível do comando: UNION & cia, SELECT INTO, GROUP BY, HAVING, WINDOW.
  for (let i = 1; i < n; i++) {
    if (depth[i] !== 0) continue;
    const w = word(i);
    if (w === 'UNION' || w === 'INTERSECT' || w === 'EXCEPT' || w === 'MINUS') return reject('set-operation');
    if (w === 'INTO') return reject('select-into');
    if (w === 'HAVING' || (w === 'GROUP' && word(i + 1) === 'BY')) return reject('group');
    if (w === 'WINDOW' || w === 'QUALIFY') return reject('window');
  }

  // Modificadores logo depois do SELECT.
  let i = 1;
  for (;;) {
    const w = word(i);
    if (w === 'ALL' || MYSQL_MODIFIERS.has(w)) {
      i++;
    } else if (w === 'DISTINCT' || w === 'DISTINCTROW') {
      return reject('distinct');
    } else if (w === 'TOP' && (toks[i + 1]?.kind === 'number' || sym(i + 1, '(') || (sym(i + 1, '@') && isName(i + 2)))) {
      // SQL Server: TOP n, TOP (n), TOP @n [PERCENT] [WITH TIES]
      i++;
      if (sym(i, '(')) i = match[i]! + 1;
      else if (sym(i, '@')) i += 2;
      else i++;
      if (word(i) === 'PERCENT') i++;
      if (word(i) === 'WITH' && word(i + 1) === 'TIES') i += 2;
    } else break;
  }
  const listStart = i;

  // O FROM do comando: o primeiro fora de parênteses (que não seja o de `IS [NOT] DISTINCT FROM`).
  let from = -1;
  for (let j = listStart; j < n; j++) {
    if (depth[j] === 0 && word(j) === 'FROM' && !(word(j - 1) === 'DISTINCT' && (word(j - 2) === 'IS' || word(j - 2) === 'NOT'))) {
      from = j;
      break;
    }
  }
  if (from < 0) return reject('no-from');

  // --- a tabela ---
  let k = from + 1;
  if (word(k) === 'LATERAL' || sym(k, '(')) return reject('subquery-source');
  if (word(k) === 'ONLY' && isName(k + 1)) k++;
  if (!isName(k)) return reject('unsupported'); // `FROM 'arquivo.csv'` (DuckDB), `FROM @var`...
  const table: string[] = [];
  const quoted: boolean[] = [];
  for (;;) {
    table.push(toks[k]!.value);
    quoted.push(toks[k]!.kind === 'quoted');
    k++;
    if (sym(k, '.') && isName(k + 1)) k++;
    else break;
  }
  if (sym(k, '(')) return reject('function-source'); // `FROM generate_series(1, 3)`, `FROM read_csv('x')`
  if (table.length > 3) return reject('unsupported');

  let alias: string | undefined;
  if (word(k) === 'AS') {
    if (!isAliasToken(k + 1)) return reject('unsupported');
    alias = toks[k + 1]!.value;
    k += 2;
    if (sym(k, '(')) return reject('unsupported'); // `AS t(a, b)`: renomeia colunas
  } else if (toks[k]?.kind === 'quoted' || (toks[k]?.kind === 'word' && !NOT_AN_ALIAS.has(word(k)))) {
    alias = toks[k]!.value;
    k++;
    if (sym(k, '(')) return reject('unsupported');
  }

  // Dicas de tabela que não mudam as linhas: WITH (NOLOCK), USE INDEX (...), INDEXED BY x, NOT INDEXED.
  for (;;) {
    const w = word(k);
    if (w === 'WITH' && sym(k + 1, '(')) {
      k = match[k + 1]! + 1;
    } else if ((w === 'USE' || w === 'FORCE' || w === 'IGNORE') && (word(k + 1) === 'INDEX' || word(k + 1) === 'KEY')) {
      let j = k + 2;
      while (j < n && !sym(j, '(')) j++;
      if (j >= n) return reject('unsupported');
      k = match[j]! + 1;
    } else if (w === 'INDEXED' && word(k + 1) === 'BY') {
      k += 3;
    } else if (w === 'NOT' && word(k + 1) === 'INDEXED') {
      k += 2;
    } else break;
  }

  // O que vem depois só pode ser WHERE/ORDER BY/LIMIT/OFFSET/FETCH/FOR UPDATE...
  if (k < n) {
    const w = word(k);
    const ok =
      w === 'WHERE' || w === 'ORDER' || w === 'LIMIT' || w === 'OFFSET' || w === 'FETCH' || w === 'OPTION' || w === 'LOCK' ||
      (w === 'FOR' && ['UPDATE', 'SHARE', 'NO', 'KEY'].includes(word(k + 1)));
    if (!ok) {
      if (sym(k, ',') || JOIN_WORDS.has(w)) return reject('join');
      if (w === 'GROUP' || w === 'HAVING') return reject('group');
      if (w === 'WINDOW' || w === 'QUALIFY') return reject('window');
      return reject('unsupported');
    }
    for (let j = k; j < n; j++) {
      if (depth[j] === 0 && word(j) === 'FOR' && !['UPDATE', 'SHARE', 'NO', 'KEY'].includes(word(j + 1))) return reject('unsupported'); // FOR XML/JSON/BROWSE/SYSTEM_TIME
    }
  }

  // --- a lista de colunas ---
  const ranges: Array<[number, number]> = [];
  let start = listStart;
  for (let j = listStart; j <= from; j++) {
    if (j === from || (depth[j] === 0 && sym(j, ','))) {
      if (j === start) return reject('unsupported'); // item vazio
      ranges.push([start, j]);
      start = j + 1;
    }
  }

  /** Cadeia `a.b.c` a partir de `at`: partes, se foram entre aspas e a posição seguinte. */
  const chain = (at: number): { parts: string[]; quoted: boolean[]; next: number } | undefined => {
    const parts: string[] = [];
    const q: boolean[] = [];
    let p = at;
    while (isName(p)) {
      parts.push(toks[p]!.value);
      q.push(toks[p]!.kind === 'quoted');
      p++;
      if (sym(p, '.') && isName(p + 1)) p++;
      else break;
    }
    return parts.length > 0 ? { parts, quoted: q, next: p } : undefined;
  };

  const items: SelectItem[] = [];
  for (const [a, b] of ranges) {
    // funções que mudam o número de linhas, agregações e COLUMNS(...) (expande para um número desconhecido de colunas)
    for (let j = a; j < b; j++) {
      if (sym(j, '(') && ['SELECT', 'WITH', 'VALUES'].includes(word(j + 1))) {
        j = match[j]!; // subconsulta escalar: o que há dentro não conta
        continue;
      }
      const w = word(j);
      if (!w || !sym(j + 1, '(')) continue;
      if (AGGREGATES.has(w)) return reject('aggregate');
      if (SET_RETURNING.has(w)) return reject('set-returning');
      if (w === 'COLUMNS' && j === a) return reject('unsupported');
    }

    if (b - a >= 1 && sym(a, '*')) {
      if (b - a > 1) {
        if (['EXCLUDE', 'REPLACE', 'ILIKE', 'RENAME', 'LIKE'].includes(word(a + 1))) return reject('unsupported');
        items.push({ kind: 'expr' }); // `* 2`...
      } else items.push({ kind: 'star' });
      continue;
    }
    const c = chain(a);
    if (c && sym(c.next, '.') && sym(c.next + 1, '*')) {
      if (c.next + 2 === b) items.push({ kind: 'star', qualifier: c.parts });
      else if (['EXCLUDE', 'REPLACE', 'ILIKE', 'RENAME', 'LIKE'].includes(word(c.next + 2))) return reject('unsupported');
      else items.push({ kind: 'expr' });
      continue;
    }
    if (!c) {
      items.push({ kind: 'expr' });
      continue;
    }
    let p = c.next;
    let alias: string | undefined;
    let plain = true;
    if (p === b) {
      // sem apelido
    } else if (word(p) === 'AS' && p + 2 === b && isAliasToken(p + 1)) {
      alias = toks[p + 1]!.value;
    } else if (p + 1 === b && (toks[p]?.kind === 'quoted' || (toks[p]?.kind === 'word' && !NOT_AN_ALIAS.has(word(p))))) {
      // (uma string sem AS é literal tipado — `date '2020-01-01'` —, não apelido)
      alias = toks[p]!.value;
    } else plain = false;
    p = c.parts.length - 1;
    // `SELECT user`, `SELECT current_date`, `SELECT null`: valores, não colunas (a menos que venham entre aspas)
    if (plain && c.parts.length === 1 && !c.quoted[0] && VALUE_WORDS.has(c.parts[0]!.toUpperCase())) plain = false;
    if (!plain) {
      items.push({ kind: 'expr' });
      continue;
    }
    items.push({
      kind: 'column',
      name: c.parts[p]!,
      quoted: c.quoted[p]!,
      ...(c.parts.length > 1 ? { qualifier: c.parts.slice(0, -1) } : {}),
      ...(alias !== undefined ? { alias } : {}),
    });
  }
  if (items.length === 0) return reject('unsupported');

  return { ok: true, table, quoted, ...(alias !== undefined ? { alias } : {}), items };
}

/**
 * Casa cada coluna do resultado (pelo nome e pela POSIÇÃO) com a coluna da tabela que ela é, ou `undefined` se é calculada,
 * renomeada ou não dá para ter certeza. Um único `*` ocupa a largura que sobrar. Devolve `undefined` se a lista não bate com a
 * largura do resultado (mais de um `*`, colunas a mais ou a menos): nada é mapeado.
 * O nome devolvido é o que foi escrito (`ID` onde a tabela tem `id`): quem tem a tabela confere maiúsculas e minúsculas.
 */
export function mapSelectColumns(items: SelectItem[], resultNames: string[]): (string | undefined)[] | undefined {
  const width = resultNames.length;
  const stars = items.filter((it) => it.kind === 'star').length;
  if (stars > 1) return undefined;
  const starAt = items.findIndex((it) => it.kind === 'star');
  const starWidth = stars === 1 ? width - (items.length - 1) : 0;
  if (stars === 0 ? items.length !== width : starWidth < 0) return undefined;

  const out: (string | undefined)[] = [];
  for (let c = 0; c < width; c++) {
    const item = stars === 0 || c < starAt ? items[c]! : c < starAt + starWidth ? items[starAt]! : items[c - starWidth + 1]!;
    const result = resultNames[c]!;
    if (item.kind === 'star') out.push(result);
    else if (item.kind !== 'column') out.push(undefined);
    // com apelido só vale `nome AS nome`; sem apelido o nome do resultado tem que ser o da coluna
    else if (item.alias !== undefined) out.push(item.alias === item.name ? item.name : undefined);
    else out.push(item.name.toLowerCase() === result.toLowerCase() ? item.name : undefined);
  }
  return out;
}
