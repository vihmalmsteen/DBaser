import { ANY_KIND, docsFor } from '../sqlReference';
import type { Atom } from './atoms';
import { isAtom, isParen, type Node } from './nodes';

// ---------------------------------------------------------------------------------------------------------------------
// Quais palavras são da linguagem e quais são nomes. Só as primeiras mudam de caixa: `name`, `type` ou `date` como coluna, um
// apelido depois de AS e uma tabela depois de FROM ficam como foram escritos (no MySQL do Linux e em alguns SQL Server a caixa
// de um nome faz diferença, e o apelido é o título da coluna no resultado).
// ---------------------------------------------------------------------------------------------------------------------

const words = (list: string): Set<string> => new Set(list.split(/\s+/).filter(Boolean));

/** Reservadas em todos os bancos: não podem ser um nome sem aspas. */
const RESERVED = words(`
  SELECT FROM WHERE AND OR NOT NULL IN IS LIKE BETWEEN EXISTS CASE WHEN THEN ELSE END JOIN INNER LEFT RIGHT FULL OUTER CROSS NATURAL
  ON USING GROUP BY HAVING ORDER ASC DESC LIMIT UNION ALL DISTINCT AS INTO INSERT UPDATE DELETE SET VALUES CREATE ALTER DROP TABLE WITH
  PRIMARY FOREIGN REFERENCES CONSTRAINT UNIQUE CHECK DEFAULT TRUE FALSE GRANT REVOKE TO FOR FETCH ANY INTERSECT EXCEPT COLLATE
  CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP CURRENT_USER SESSION_USER LOCALTIME LOCALTIMESTAMP`);

/** Combinações que só existem na linguagem. As palavras soltas delas (`rows`, `first`, `key`) podem ser nomes. */
const PHRASES = `
  GROUP BY|ORDER BY|PARTITION BY|CLUSTER BY|DISTRIBUTE BY|SORT BY|SIBLINGS BY|NULLS FIRST|NULLS LAST|UNION ALL|BY NAME|ROWS BETWEEN|RANGE BETWEEN
  GROUPS BETWEEN|ROWS UNBOUNDED|RANGE UNBOUNDED|UNBOUNDED PRECEDING|UNBOUNDED FOLLOWING|CURRENT ROW|DISTINCT FROM|AT TIME ZONE|WITH TIME ZONE|WITHOUT TIME ZONE
  WITH LOCAL TIME ZONE|SIMILAR TO|ON CONFLICT|ON CONSTRAINT|DO NOTHING|DO UPDATE SET|DUPLICATE KEY UPDATE|WITH RECURSIVE|AS MATERIALIZED
  AS NOT MATERIALIZED|CROSS APPLY|OUTER APPLY|JOIN LATERAL|FROM LATERAL|LATERAL VIEW|LATERAL VIEW OUTER|LEFT SEMI JOIN|LEFT ANTI JOIN|SEMI JOIN|ANTI JOIN
  ASOF JOIN|ASOF LEFT JOIN|POSITIONAL JOIN|FOR UPDATE|FOR SHARE|FOR NO KEY UPDATE|FOR KEY SHARE|SKIP LOCKED|UPDATE NOWAIT|SHARE NOWAIT|FOR XML PATH|FOR XML AUTO|FOR XML RAW|FOR JSON PATH|FOR JSON AUTO
  FETCH NEXT|FETCH FIRST|FETCH PRIOR|FETCH LAST|ROWS ONLY|ROW ONLY|ROWS WITH TIES|WITH TIES|PERCENT WITH TIES|WITH ROLLUP|WITH CUBE|WITH ORDINALITY|WITHIN GROUP|GROUPING SETS
  MERGE INTO|WHEN MATCHED|WHEN NOT MATCHED|WHEN NOT MATCHED BY TARGET|WHEN NOT MATCHED BY SOURCE|INSERT OVERWRITE|REPLACE INTO|INSERT OR REPLACE INTO|INSERT OR IGNORE INTO|INSERT OR ABORT INTO|INSERT OR FAIL INTO|INSERT OR ROLLBACK INTO|CREATE OR REPLACE|CREATE OR ALTER|INSERT IGNORE INTO|DEFAULT VALUES|OVERRIDING SYSTEM VALUE
  OVERRIDING USER VALUE|PRIMARY KEY|FOREIGN KEY|UNIQUE KEY|IF NOT EXISTS|IF EXISTS|SET NULL|SET DEFAULT|NO ACTION|DELETE CASCADE|UPDATE CASCADE|DELETE RESTRICT|UPDATE RESTRICT
  BEGIN TRANSACTION|BEGIN TRAN|BEGIN WORK|START TRANSACTION|ISOLATION LEVEL|READ COMMITTED|READ UNCOMMITTED|REPEATABLE READ|READ ONLY|READ WRITE|LEVEL SERIALIZABLE|LEVEL SNAPSHOT|LEVEL READ
  ROLLBACK TO|ROLLBACK TO SAVEPOINT|RELEASE SAVEPOINT|COMMIT TRANSACTION|COMMIT TRAN|ROLLBACK TRANSACTION|ROLLBACK TRAN|SAVE TRANSACTION|SAVE TRAN|BEGIN TRY|END TRY|BEGIN CATCH|END CATCH
  SHOW CREATE TABLE|SHOW CREATE VIEW|SHOW CREATE PROCEDURE|SHOW CREATE FUNCTION|SHOW TABLES|SHOW DATABASES|SHOW SCHEMAS|SHOW COLUMNS|SHOW FULL COLUMNS|SHOW INDEX|SHOW INDEXES
  SHOW VARIABLES|SHOW STATUS|SHOW PROCESSLIST|SHOW FULL PROCESSLIST|SHOW WARNINGS|SHOW ERRORS|SHOW GRANTS|SHOW TRIGGERS|SHOW VIEWS|SHOW FUNCTIONS
  EXPLAIN ANALYZE|EXPLAIN QUERY PLAN|EXPLAIN EXTENDED|EXPLAIN FORMATTED|MATERIALIZED VIEW|CURSOR FOR|OPEN FOR|RETURN QUERY|RETURN NEXT|RETURN QUERY EXECUTE|RAISE NOTICE|RAISE EXCEPTION|RAISE WARNING|RAISE INFO
  RAISE LOG|RAISE DEBUG|GET DIAGNOSTICS|GET STACKED DIAGNOSTICS|SQLSTATE VALUE|NOT FOUND|CONTINUE HANDLER|EXIT HANDLER|UNDO HANDLER|SET MESSAGE_TEXT|SET NOCOUNT|SET XACT_ABORT|SET IDENTITY_INSERT|SET QUOTED_IDENTIFIER
  SET ANSI_NULLS|SET ROWCOUNT|SET STATISTICS IO|SET STATISTICS TIME|SET NAMES|SET SESSION|SET GLOBAL|SET LOCAL|SET ROLE|SET TRANSACTION|SET CONSTRAINTS|SET TIME ZONE|NOCOUNT OFF|XACT_ABORT OFF
  IN BOOLEAN MODE|IN NATURAL LANGUAGE MODE|USE INDEX|FORCE INDEX|IGNORE INDEX|TABLESAMPLE|STRAIGHT_JOIN|SQL_CALC_FOUND_ROWS|REFRESH MATERIALIZED VIEW|IS UNKNOWN|IS NOT UNKNOWN|WHERE CURRENT OF|EXECUTE IMMEDIATE|RESPECT NULLS|IGNORE NULLS|ON SCHEDULE|IDENTIFIED BY|IDENTIFIED WITH|LOCK TABLES|LOCK TABLE|UNLOCK TABLES|ZORDER BY|TIMESTAMP AS OF|VERSION AS OF|USING SAMPLE
  BEGIN IMMEDIATE|BEGIN DEFERRED|BEGIN EXCLUSIVE|BEGIN CONCURRENT`
  .split(/[|\n]/)
  .map((p) => p.trim().split(/\s+/))
  .filter((p) => p[0]);
const PHRASES_BY_START = new Map<string, string[][]>();
for (const p of [...PHRASES].sort((a, b) => b.length - a.length)) PHRASES_BY_START.set(p[0]!, [...(PHRASES_BY_START.get(p[0]!) ?? []), p]);

/** Operadores escritos com letras: são da linguagem quando estão entre dois valores. */
const INFIX = words('ILIKE RLIKE REGEXP GLOB MATCH DIV MOD XOR ESCAPE OVERLAPS ISNULL NOTNULL SOUNDS');

/** Palavras que só valem em comandos que criam ou mudam objetos (e em permissões). */
const DEFINITION = words(`
  ADD COLUMN RENAME TYPE INDEX KEY VIEW MATERIALIZED TEMPORARY TEMP SCHEMA DATABASE SEQUENCE FUNCTION PROCEDURE PROC TRIGGER EVENT EXTENSION MACRO USER ROLE
  LOGIN PASSWORD RETURNS RETURN LANGUAGE IMMUTABLE STABLE VOLATILE STRICT PARALLEL SAFE SECURITY DEFINER INVOKER DETERMINISTIC READS MODIFIES SQL DATA CONTAINS NO BEFORE
  AFTER INSTEAD OF EACH ROW STATEMENT EXECUTE REPLACE TRUNCATE RESTRICT CASCADE ACTION DEFERRABLE INITIALLY DEFERRED IMMEDIATE GENERATED ALWAYS IDENTITY STORED
  VIRTUAL PERSISTED AUTO_INCREMENT AUTOINCREMENT ENGINE CHARSET CHARACTER COMMENT PARTITION RANGE LIST HASH LESS THAN MAXVALUE MINVALUE INCREMENT START
  CACHE CYCLE OWNED OWNER PRIVILEGES OPTION USAGE CLUSTERED NONCLUSTERED INCLUDE CONCURRENTLY TABLESPACE INHERITS UNLOGGED MODIFY CHANGE ENABLE DISABLE VALIDATE
  EXTERNAL LOCATION PARTITIONED TBLPROPERTIES SCHEDULE EVERY AT STARTS ENDS IF ONLY READONLY OUTPUT CURSOR HANDLER CONTINUE EXIT SQLEXCEPTION SQLWARNING SQLSTATE CONDITION
  STATISTICS SYNONYM DOMAIN POLICY FIRST ATOMIC DEFINED IN OUT INOUT VARIADIC SETOF UNSIGNED ZEROFILL WITHOUT ROWID LIKE INCLUDING EXCLUDING CONNECT CONSTANT ALIAS DECLARE EXCLUDE
  LOCAL GLOBAL STATIC DYNAMIC KEYSET SCROLL INSENSITIVE FAST_FORWARD FORWARD_ONLY READ_ONLY RECOMPILE`);
/** Depois destas vem o nome do que está sendo criado, mudado ou citado. */
const NAMED = words(`
  TABLE VIEW INDEX FUNCTION PROCEDURE PROC TRIGGER EVENT SCHEMA DATABASE SEQUENCE TYPE EXTENSION MACRO USER ROLE LOGIN COLUMN CONSTRAINT REFERENCES ON TO KEY ADD MODIFY CHANGE
  RENAME DOMAIN SYNONYM POLICY DECLARE LANGUAGE`);
/** Vêm entre a palavra acima e o nome. */
const BEFORE_NAME = words('IF NOT EXISTS ONLY CONCURRENTLY COLUMN CONSTRAINT INDEX KEY FUNCTION PROCEDURE TABLE VIEW SCHEMA DATABASE SEQUENCE TYPE USER ROLE PRIMARY FOREIGN UNIQUE CHECK PARTITION MATERIALIZED');
/** Depois do nome destas, o parêntese é uma lista de colunas (e não de argumentos). */
const TABLE_LIKE = words('TABLE VIEW INDEX REFERENCES ON KEY INTO CONSTRAINT UNIQUE');

const MORE_TYPES = `CHARACTER VARYING INT2 INT4 INT8 FLOAT4 FLOAT8 BOOL BPCHAR BIGSERIAL SMALLSERIAL TIMETZ TSVECTOR TSQUERY CIDR MACADDR POINT GEOMETRY GEOGRAPHY LONGTEXT MEDIUMTEXT
  TINYTEXT LONGBLOB MEDIUMBLOB TINYBLOB MEDIUMINT YEAR NCHAR NTEXT IMAGE SMALLMONEY SMALLDATETIME ROWVERSION SQL_VARIANT HIERARCHYID UBIGINT UINTEGER USMALLINT UTINYINT UHUGEINT LONG SHORT BYTE
  ARRAY RECORD REGCLASS OID VARIANT ZONE`;
const UNITS = words(`MICROSECOND MILLISECOND SECOND MINUTE HOUR DAY WEEK MONTH QUARTER YEAR SECONDS MINUTES HOURS DAYS WEEKS MONTHS YEARS DECADE CENTURY EPOCH DOW DOY ISODOW ISOYEAR
  DAY_HOUR DAY_MINUTE DAY_SECOND HOUR_MINUTE HOUR_SECOND MINUTE_SECOND YEAR_MONTH TIMEZONE`);
/** O que pode vir depois de um AS sem ser um apelido. */
const AFTER_AS = words('SELECT WITH BEGIN VALUES TABLE INSERT UPDATE DELETE MERGE NOT NULL SET DECLARE RETURN IF');

let lists: { functions: Set<string>; types: Set<string> } | undefined;
function known() {
  if (!lists) {
    const names = (what: 'functions' | 'types') => docsFor(what, ANY_KIND).map((d) => d.name);
    lists = { functions: new Set(names('functions')), types: new Set([...names('types').flatMap((n) => n.split(' ')), ...words(MORE_TYPES)]) };
  }
  return lists;
}

/** Onde o trecho está: decide que palavras fora das reservadas são da linguagem. */
export type Place =
  | 'query'
  /** CREATE, ALTER, DROP, GRANT... */
  | 'definition'
  /** Lista de colunas ou de parâmetros: `nome tipo ...` em cada item. */
  | 'columns'
  /** Lista só de nomes: `INSERT INTO t (a, b)`. */
  | 'names'
  /** `CAST(x AS tipo)`. */
  | 'cast';

const keyword = (a: Atom): void => {
  a.role = 'keyword';
};

/** Marca o papel de cada palavra do trecho. As que abrem uma parte do comando são marcadas por quem monta a estrutura. */
export function markWords(nodes: Node[], place: Place): void {
  if (place === 'names') return;
  const { functions, types } = known();
  const at = (i: number): Atom | undefined => (isAtom(nodes[i]) ? (nodes[i] as Atom) : undefined);
  const up = (i: number): string => {
    const a = at(i);
    return a?.kind === 'word' && !a.dotted ? a.up : '';
  };
  const define = place === 'definition' || place === 'columns';
  /** A palavra que pede um nome a seguir (TABLE, REFERENCES, INTO...). */
  let expectName = '';
  let itemStart = true;
  const startsPhrase = (i: number): string[] | undefined => {
    const phrase = PHRASES_BY_START.get(up(i))?.find((p) => p.every((w, k) => up(i + k) === w));
    // `SET names = 1`: ali é uma coluna
    return phrase && up(i) === 'SET' && at(i + phrase.length)?.kind === 'op' ? undefined : phrase;
  };
  /** Depois de `::` ou do AS de um CAST: um tipo, que pode ter mais de uma palavra. */
  let typeNext = false;

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (isParen(node)) {
      if (node.open.text === '{') for (const n of node.body) if (isAtom(n) && n.up === ':') n.pair = true;
      markWords(node.body, insideOf(nodes, i, place));
      const owner = at(i - 1);
      const only = node.body.length === 1 ? node.body[0] : undefined;
      if (owner?.role === 'type' && isAtom(only) && only.up === 'MAX') only.role = 'type'; // VARCHAR(MAX)
      // CREATE INDEX ... USING gin (coluna)
      if (define && owner?.kind === 'word' && up(i - 2) === 'USING') owner.table = true;
      expectName = '';
      itemStart = false;
      typeNext = false;
      continue;
    }
    if (!isAtom(node)) {
      markCase(node, (part) => markWords(part, 'query'));
      itemStart = false;
      continue;
    }
    if (node.up === ',') {
      itemStart = true;
      expectName = '';
      typeNext = false;
      continue;
    }
    if (node.kind === 'comment') continue;
    // já marcada por quem separou os comandos (a que abre o comando); ainda pode começar uma combinação: SET NOCOUNT
    if (node.role && !startsPhrase(i)) {
      itemStart = false;
      if (define && NAMED.has(node.up)) expectName = node.up;
      continue;
    }
    const first = itemStart;
    itemStart = false;
    if (node.kind !== 'word' || node.dotted) {
      typeNext = node.up === '::';
      const isName = node.dotted || node.kind === 'quoted' || node.kind === 'var';
      if (isName && TABLE_LIKE.has(expectName)) node.table = true;
      if (isName && at(i + 1)?.up !== '.') expectName = '';
      continue;
    }
    const u = node.up;
    const prev = nodes[i - 1];
    const before = up(i - 1);
    const next = nodes[i + 1];
    const paren = isParen(next) && next.open.text === '(';

    if (typeNext) {
      if (types.has(u) || ((u === 'WITH' || u === 'WITHOUT') && ['TIME', 'LOCAL'].includes(up(i + 1)))) {
        node.role = 'type';
        continue;
      }
      typeNext = false;
    }
    if (before === 'AS' && at(i - 1)!.role && !define && !AFTER_AS.has(u)) continue;

    const phrase = startsPhrase(i);
    if (phrase) {
      for (let k = 0; k < phrase.length; k++) keyword(at(i + k)!);
      i += phrase.length - 1;
      const last = phrase[phrase.length - 1]!;
      if ((last === 'VIEW' && u !== 'LATERAL') || last === 'TABLE' || last === 'INTO') expectName = last;
      else if (u !== 'IF') expectName = '';
      continue;
    }

    if (define) {
      // `nome tipo ...`: o primeiro de cada item é um nome, a não ser que comece uma restrição
      if (place === 'columns' && first && !startsConstraint(u, nodes, i)) {
        // f(INT): só o tipo
        if (types.has(u) && (!next || paren || at(i + 1)?.up === ',')) node.role = 'type';
        continue;
      }
      if (expectName && !(BEFORE_NAME.has(u) && !paren) && !RESERVED.has(u)) {
        if (TABLE_LIKE.has(expectName) && paren) node.table = true;
        expectName = '';
        continue;
      }
      if (types.has(u)) {
        node.role = 'type';
        expectName = '';
        continue;
      }
      if (UNITS.has(u) && up(i - 2) === 'EVERY') {
        keyword(node);
        continue;
      }
      if (DEFINITION.has(u)) {
        keyword(node);
        // `ALTER COLUMN x TYPE bigint` não dá nome a um tipo
        if (NAMED.has(u) && !(u === 'TYPE' && !['CREATE', 'DROP', 'ALTER', 'ON', 'REPLACE'].includes(before))) expectName = u;
        if (u === 'OUT' || u === 'INOUT' || u === 'VARIADIC') itemStart = true;
        continue;
      }
    }
    const afterStar = at(i - 1)?.up === '*' || (isParen(prev) && at(i - 3)?.up === '*');
    if ((paren && afterStar && (u === 'EXCLUDE' || u === 'REPLACE')) || (u === 'ARRAY' && isParen(next) && next.open.text === '[')) {
      keyword(node);
    } else if (paren && ((u === 'VALUES' && at(i - 1)?.kind === 'op') || (AS_FUNCTION.has(u) && !afterStar))) {
      node.role = 'function';
    } else if (RESERVED.has(u)) {
      keyword(node);
      if (define && NAMED.has(u)) expectName = u;
      else expectName = u === 'INTO' ? u : '';
      if (u === 'IN' && place === 'columns') itemStart = true;
      if (u === 'AS' && place === 'cast') typeNext = true;
    } else if (expectName) {
      if (TABLE_LIKE.has(expectName) && paren) node.table = true;
      expectName = '';
    } else if (types.has(u) && isAtom(next) && next.kind === 'string') {
      node.role = 'type';
    } else if (u === 'INTERVAL' && next && !(isAtom(next) && (next.kind === 'op' || next.kind === 'sym' || next.role || RESERVED.has(next.up)))) {
      node.role = 'type';
    } else if (UNITS.has(u) && (up(i - 2) === 'INTERVAL' || (i === 0 && up(1) === 'FROM'))) {
      keyword(node); // INTERVAL 1 DAY, EXTRACT(YEAR FROM x)
    } else if (paren && (functions.has(u) || types.has(u))) {
      node.role = 'function';
    } else if (INFIX.has(u) && isValue(prev) && next && !paren && !(isAtom(next) && (next.kind === 'sym' || (next.kind === 'op' && next.up !== '-')))) {
      keyword(node);
    } else if (
      (u === 'OVER' && isParen(prev)) ||
      (u === 'SOME' && paren && isAtom(prev) && prev.kind === 'op') ||
      (u === 'OUTPUT' && isValue(prev) && (!next || at(i + 1)?.up === ',')) ||
      (u === 'SEPARATOR' && isAtom(next) && next.kind === 'string') ||
      (u === 'FILTER' && paren && isParen(prev)) ||
      ((u === 'PRECEDING' || u === 'FOLLOWING') && isValue(prev))
    ) {
      keyword(node);
    } else if (paren) {
      node.call = true;
    }
  }
}

/** Funções com o nome de uma palavra reservada (ou de um comando). */
const AS_FUNCTION = words('LEFT RIGHT IF REPLACE INSERT TRUNCATE');

/** O que há dentro do parêntese `nodes[i]`, pelo que vem antes dele. */
function insideOf(nodes: Node[], i: number, place: Place): Place {
  const paren = nodes[i] as Extract<Node, { kind: 'paren' }>;
  const prev = nodes[i - 1];
  if (paren.open.text !== '(' || startsQuery(paren.body)) return 'query';
  if (isAtom(prev) && /^(?:TRY_|SAFE_)?CAST$/.test(prev.up)) return 'cast';
  if (place !== 'definition') return isAtom(prev) && prev.table && place === 'query' ? 'names' : 'query';
  const list = nodes.slice(0, i).filter((n): n is Atom => isAtom(n) && n.kind === 'word').map((a) => a.up);
  const creates = ['CREATE', 'ALTER', 'DECLARE'].includes(list[0] ?? '') && ['FUNCTION', 'PROCEDURE', 'PROC', 'MACRO', 'TABLE', 'TYPE'].some((w) => list.includes(w));
  const owner = isAtom(prev) ? prev : undefined;
  const named = !!owner && !owner.role && owner.kind !== 'op' && !list.includes('REFERENCES');
  return creates && (named || owner?.up === 'TABLE' || (owner?.up === 'AS' && list.includes('TYPE'))) ? 'columns' : 'query';
}

const isValue = (n: Node | undefined): boolean => !!n && (!isAtom(n) || (n.kind !== 'op' && n.kind !== 'sym' && (n.role !== 'keyword' || n.up === 'NOT')));

function startsConstraint(u: string, nodes: Node[], i: number): boolean {
  const next = nodes[i + 1];
  if (['CONSTRAINT', 'PRIMARY', 'FOREIGN', 'UNIQUE', 'CHECK', 'LIKE', 'IN', 'OUT', 'INOUT', 'VARIADIC', 'EXCLUDE'].includes(u)) return u !== 'EXCLUDE' || !isAtom(next) || next.up === 'USING';
  if (u === 'INDEX' || u === 'KEY' || u === 'FULLTEXT' || u === 'SPATIAL') {
    const after = nodes[i + 2];
    return isParen(next) || isParen(after) || (isAtom(next) && ['INDEX', 'KEY'].includes(next.up)) || (isAtom(after) && ['CLUSTERED', 'NONCLUSTERED', 'UNIQUE', 'USING'].includes(after.up));
  }
  return false;
}

/** O trecho começa uma consulta ou uma janela (`PARTITION BY ...`), e não uma lista de valores. */
export function startsQuery(nodes: Node[]): boolean {
  const list = nodes.filter((n) => !(isAtom(n) && n.kind === 'comment'));
  const w = (i: number): string => {
    const n = list[i];
    return isAtom(n) && n.kind === 'word' && !n.dotted ? n.up : '';
  };
  const follows = isAtom(list[1]) && (list[1].up === ',' || (list[1].kind === 'op' && list[1].up !== '*' && list[1].up !== '-'));
  switch (w(0)) {
    case 'SELECT':
      return list.length > 1 && !follows;
    case 'VALUES':
      return isParen(list[1]);
    case 'WITH':
      return !isParen(list[1]) && list.length > 2;
    case 'FROM':
      return list.length > 1 && !follows;
    case 'INSERT':
    case 'DELETE':
      return w(1) === 'INTO' || w(1) === 'FROM';
    case 'UPDATE':
      return list.some((_, i) => w(i) === 'SET');
    case 'PARTITION':
    case 'ORDER':
      return w(1) === 'BY';
  }
  // (SELECT ...) UNION (SELECT ...)
  return isParen(list[0]) && startsQuery(list[0].body) && ['UNION', 'INTERSECT', 'EXCEPT'].includes(w(1));
}

function markCase(node: Exclude<Node, Atom>, mark: (part: Node[]) => void): void {
  if (node.kind !== 'case') return;
  for (const a of [node.open, node.otherwise, node.close, ...node.branches.flatMap((b) => [b.when, b.then])]) if (a) keyword(a);
  mark(node.head);
  for (const b of node.branches) {
    mark(b.condition);
    mark(b.value);
  }
  mark(node.other);
}
