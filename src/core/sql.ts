import { tn } from './i18n';

export interface Statement {
  text: string;
  /** Offsets no texto original: [start, end). */
  start: number;
  end: number;
}

export interface SplitOptions {
  /** MySQL/MariaDB tratam \' como aspas escapada dentro de string (e \" nas de aspas duplas); Postgres e SQL Server não. */
  backslashEscapes?: boolean;
  /** PostgreSQL e DuckDB: só em E'...' o \' é uma aspas escapada. */
  escapeStrings?: boolean;
  /** MySQL: `#` começa um comentário até o fim da linha. */
  hashComments?: boolean;
  /** SQL Server: uma linha só com `GO` (ou `GO 5`) separa lotes, como no SSMS/sqlcmd. */
  goSeparator?: boolean;
  /**
   * Como o texto vira comandos. `sql` (padrão): por `;`. `lines`: cada linha é um comando (Redis).
   * `blocks`: blocos de linhas separados por linha em branco (scripts JavaScript do Mongo).
   * Em `lines`/`blocks`, linhas começando com `#` ou `//` são comentários.
   */
  mode?: 'sql' | 'lines' | 'blocks';
  /**
   * Corpo composto: dentro de CREATE TRIGGER/PROCEDURE/FUNCTION/EVENT, um `;` só termina o comando fora dos blocos
   * `BEGIN … END` (e `CASE … END`). MySQL, SQLite e SQL Server (cujos triggers e rotinas têm `;` no corpo).
   */
  compoundBlocks?: boolean;
}

/**
 * Divide um script SQL em comandos por `;`, respeitando strings, comentários de linha e de bloco,
 * crases e blocos `$tag$ ... $tag$` do Postgres. Não entende `DELIMITER` do MySQL nem blocos BEGIN..END
 * com `;` interno de T-SQL/PL-SQL: nesses casos o usuário seleciona o trecho e executa a seleção inteira.
 */
export function splitStatements(sql: string, options: SplitOptions = {}): Statement[] {
  if (options.mode === 'lines' || options.mode === 'blocks') return splitByLines(sql, options.mode);
  const out: Statement[] = [];
  let start = 0;
  let i = 0;
  const n = sql.length;

  // Corpo composto (CREATE TRIGGER ... BEGIN ...; ...; END): profundidade de BEGIN/CASE em aberto no comando atual.
  let depth = 0;
  let routine = false;
  const head: string[] = [];
  const WORD = /^[A-Za-z_][A-Za-z0-9_]*/;
  const NOT_A_BLOCK = new Set(['TRAN', 'TRANSACTION', 'WORK', 'DISTRIBUTED', 'DIALOG', 'CONVERSATION']);
  const END_OF_OTHER = new Set(['IF', 'LOOP', 'WHILE', 'REPEAT']);
  const nextWord = (from: number): string => {
    let j = from;
    while (j < n && /\s/.test(sql[j]!)) j++;
    return (WORD.exec(sql.slice(j, j + 32))?.[0] ?? '').toUpperCase();
  };

  const push = (end: number) => {
    const raw = sql.slice(start, end);
    const trimmed = raw.trim();
    if (trimmed && !isOnlyComments(trimmed, options.hashComments)) {
      const lead = raw.length - raw.trimStart().length;
      out.push({ text: trimmed, start: start + lead, end: start + lead + trimmed.length });
    }
  };

  // Linha só com GO (opcionalmente "GO 5" e/ou comentário final). Sticky: só casa exatamente em lastIndex.
  const GO_LINE = /[ \t]*go[ \t]*(?:\d+[ \t]*)?(?:--[^\n]*)?(?:\r?\n|$)/iy;

  while (i < n) {
    const c = sql[i]!;
    const next = sql[i + 1];
    if (options.goSeparator && (i === 0 || sql[i - 1] === '\n')) {
      GO_LINE.lastIndex = i;
      const m = GO_LINE.exec(sql);
      if (m) {
        push(i);
        i += m[0].length;
        start = i;
        depth = 0;
        routine = false;
        head.length = 0;
        continue;
      }
    }
    if ((c === '-' && next === '-') || (c === '#' && options.hashComments)) {
      while (i < n && sql[i] !== '\n') i++;
    } else if (c === '/' && next === '*') {
      const close = sql.indexOf('*/', i + 2);
      i = close === -1 ? n : close + 2;
    } else if (c === "'" || c === '"' || c === '`') {
      const escapes = c !== '`' && (options.backslashEscapes || (options.escapeStrings && c === "'" && /(?:^|[^\w$])e$/i.test(sql.slice(Math.max(0, i - 2), i))));
      i++;
      while (i < n) {
        if (escapes && sql[i] === '\\') { i += 2; continue; }
        if (sql[i] === c) {
          if (sql[i + 1] === c) { i += 2; continue; } // aspas duplicadas = escape
          break;
        }
        i++;
      }
      i++;
    } else if (c === '$') {
      const m = /^\$[A-Za-z_]*\$/.exec(sql.slice(i, i + 64));
      if (m) {
        const close = sql.indexOf(m[0], i + m[0].length);
        i = close === -1 ? n : close + m[0].length;
      } else {
        i++;
      }
    } else if (c === ';') {
      if (depth > 0) {
        i++; // dentro de BEGIN ... END: faz parte do corpo
      } else {
        push(i);
        start = i + 1;
        i++;
        depth = 0;
        routine = false;
        head.length = 0;
      }
    } else if (options.compoundBlocks && /[A-Za-z_]/.test(c) && (i === 0 || !/[A-Za-z0-9_$]/.test(sql[i - 1]!))) {
      const word = WORD.exec(sql.slice(i, i + 32))![0];
      const w = word.toUpperCase();
      if (head.length < 12) head.push(w);
      // só comandos que criam rotinas/triggers têm corpo composto
      if (!routine && head[0] === 'CREATE' && head.some((x) => x === 'TRIGGER' || x === 'PROCEDURE' || x === 'FUNCTION' || x === 'EVENT')) routine = true;
      if (routine) {
        if (w === 'BEGIN' && !NOT_A_BLOCK.has(nextWord(i + word.length))) depth++;
        else if (w === 'CASE') depth++;
        else if (w === 'END') {
          let j = i + word.length;
          while (j < n && /\s/.test(sql[j]!)) j++;
          const next = (WORD.exec(sql.slice(j, j + 32))?.[0] ?? '').toUpperCase();
          if (!END_OF_OTHER.has(next)) depth = Math.max(0, depth - 1);
          if (next === 'CASE') {
            i = j + 4; // "END CASE" fecha um CASE só: a palavra CASE que vem junto não abre outro
            continue;
          }
        }
      }
      i += word.length;
    } else {
      i++;
    }
  }
  push(n);
  return out;
}

/** Comando sob o cursor (`offset`): o que contém o cursor ou, se ele estiver entre dois, o anterior mais próximo. */
export function statementAt(statements: Statement[], offset: number): Statement | undefined {
  let best: Statement | undefined;
  for (const s of statements) {
    if (offset >= s.start && offset <= s.end) return s;
    if (s.end < offset) best = s;
    if (s.start > offset) break;
  }
  return best ?? statements[0];
}

const LINE_COMMENT = /^(?:#|\/\/)/;

/** `lines`: um comando por linha. `blocks`: linhas seguidas (sem linha em branco) formam um comando só. */
function splitByLines(text: string, mode: 'lines' | 'blocks'): Statement[] {
  const out: Statement[] = [];
  let offset = 0;
  let block: { start: number; end: number; lines: string[] } | undefined;

  const flush = () => {
    if (!block) return;
    if (block.lines.some((l) => !LINE_COMMENT.test(l.trim()))) {
      out.push({ text: text.slice(block.start, block.end), start: block.start, end: block.end });
    }
    block = undefined;
  };

  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    const start = offset + (line.length - line.trimStart().length);
    const end = offset + line.trimEnd().length;
    if (trimmed === '') {
      flush();
    } else if (mode === 'lines') {
      if (!LINE_COMMENT.test(trimmed)) out.push({ text: trimmed, start, end });
    } else if (block) {
      block.end = end;
      block.lines.push(line);
    } else {
      block = { start, end, lines: [line] };
    }
    offset += line.length + 1;
  }
  flush();
  return out;
}

// INSERT/UPDATE/DELETE/REPLACE/MERGE (ignorando comentários e espaços antes).
const DML = /^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*(?:insert|update|delete|replace|merge)\b/i;

export function isDml(sql: string): boolean {
  return DML.test(sql);
}

/** "1 linha afetada." / "3 linhas afetadas." */
export function affectedMessage(n: number): string {
  return tn('{0} row affected.', '{0} rows affected.', n);
}

function isOnlyComments(text: string, hash = false): boolean {
  // uma passada só: um `--` dentro de /* ... */ não começa outro comentário
  const comments = hash ? /(?:--|#)[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g : /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g;
  return text.replace(comments, '').trim() === '';
}
