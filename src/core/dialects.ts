import type { JsonValue, SqlDialect } from './types';
import { typeFamily } from './table';

// ---------------------------------------------------------------------------------------------------------------------
// Dialetos SQL: citação de nomes e de literais, paginação e transações de cada banco.
// Os valores que o usuário digita na aba de dados viram literais aqui; o tipo da coluna decide o que sai sem aspas.
// ---------------------------------------------------------------------------------------------------------------------

const INT = /^[+-]?\d+$/;
const NUM = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

interface StringStyle {
  str(text: string): string;
  bool(value: boolean): string;
}

/** Montagem comum dos literais: só muda como o texto é citado e como o booleano se escreve. */
function literalWith(style: StringStyle) {
  return (value: JsonValue, type: string): string => {
    if (value === null) return 'NULL';
    if (typeof value === 'boolean') return style.bool(value);
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : style.str(String(value));
    if (typeof value === 'string') {
      const family = typeFamily(type);
      // Só vira número "puro" o que casa com o formato (nada de injetar texto sem aspas); o resto vai citado.
      if (family === 'int' && INT.test(value)) return value.replace(/^\+/, '');
      if ((family === 'decimal' || family === 'float') && NUM.test(value)) return value.replace(/^\+/, '');
      return style.str(value);
    }
    return style.str(JSON.stringify(value)); // objeto/array: vai como texto JSON
  };
}

const quoteDouble = (name: string) => `"${name.replace(/"/g, '""')}"`;
const plain = (text: string) => `'${text.replace(/'/g, "''")}'`;
const limitOffset = ({ from, where, orderBy, limit, offset }: Parameters<SqlDialect['select']>[0]) =>
  `SELECT * FROM ${from}${where ? `\nWHERE (\n${where}\n)` : ''}${orderBy ? `\nORDER BY ${orderBy}` : ''}\nLIMIT ${limit}${offset > 0 ? ` OFFSET ${offset}` : ''}`;

export const postgresDialect: SqlDialect = {
  quote: quoteDouble,
  table: (path) => path.map(quoteDouble).join('.'),
  // Com barra invertida, E'...' é a única forma que não depende de standard_conforming_strings.
  literal: literalWith({
    str: (s) => (s.includes('\\') ? `E'${s.replace(/\\/g, '\\\\').replace(/'/g, "''")}'` : plain(s)),
    bool: (b) => (b ? 'TRUE' : 'FALSE'),
  }),
  select: limitOffset,
  begin: 'BEGIN',
  commit: 'COMMIT',
  rollback: 'ROLLBACK',
  insertDefaults: (table) => `INSERT INTO ${table} DEFAULT VALUES`,
};

const quoteBacktick = (name: string) => `\`${name.replace(/`/g, '``')}\``;

export const mysqlDialect: SqlDialect = {
  quote: quoteBacktick,
  table: (path) => path.map(quoteBacktick).join('.'),
  // A barra invertida escapa no MySQL (menos com NO_BACKSLASH_ESCAPES): texto "perigoso" vai em hexadecimal, que vale nos dois modos.
  literal: literalWith({
    str: (s) =>
      /[\\\0\x1a]/.test(s) ? `CONVERT(0x${Buffer.from(s, 'utf8').toString('hex')} USING utf8mb4)` : plain(s),
    bool: (b) => (b ? 'TRUE' : 'FALSE'),
  }),
  select: limitOffset,
  begin: 'START TRANSACTION',
  commit: 'COMMIT',
  rollback: 'ROLLBACK',
  insertDefaults: (table) => `INSERT INTO ${table} () VALUES ()`,
};

const quoteBracket = (name: string) => `[${name.replace(/]/g, ']]')}]`;

export const mssqlDialect: SqlDialect = {
  quote: quoteBracket,
  table: (path) => path.map(quoteBracket).join('.'),
  literal: literalWith({ str: (s) => `N${plain(s)}`, bool: (b) => (b ? '1' : '0') }),
  // OFFSET/FETCH exige ORDER BY; sem ordem definida, "(SELECT NULL)" mantém a ordem que o servidor quiser.
  select: ({ from, where, orderBy, limit, offset }) =>
    `SELECT * FROM ${from}${where ? `\nWHERE (\n${where}\n)` : ''}\nORDER BY ${orderBy || '(SELECT NULL)'}\nOFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`,
  begin: 'BEGIN TRANSACTION',
  commit: 'COMMIT TRANSACTION',
  rollback: 'ROLLBACK TRANSACTION',
  insertDefaults: (table) => `INSERT INTO ${table} DEFAULT VALUES`,
};

/** Só os literais: o Databricks não tem aba de dados (nem dialeto). Duas aspas seguidas lá são dois textos colados: a aspa vai com barra. */
export const databricksLiteral = literalWith({ str: (s) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`, bool: (b) => (b ? 'TRUE' : 'FALSE') });

export const sqliteDialect: SqlDialect = {
  quote: quoteDouble,
  table: (path) => path.map(quoteDouble).join('.'),
  literal: literalWith({ str: plain, bool: (b) => (b ? '1' : '0') }),
  select: limitOffset,
  begin: 'BEGIN',
  commit: 'COMMIT',
  rollback: 'ROLLBACK',
  insertDefaults: (table) => `INSERT INTO ${table} DEFAULT VALUES`,
};

export const duckdbDialect: SqlDialect = {
  quote: quoteDouble,
  table: (path) => path.map(quoteDouble).join('.'),
  literal: literalWith({ str: plain, bool: (b) => (b ? 'TRUE' : 'FALSE') }),
  select: limitOffset,
  begin: 'BEGIN TRANSACTION',
  commit: 'COMMIT',
  rollback: 'ROLLBACK',
  insertDefaults: (table) => `INSERT INTO ${table} DEFAULT VALUES`,
};
