import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { t } from './i18n';
import type { WriteMode } from './tableWrite';
import type { Driver } from './types';
import { quoteIdent, quoteLiteral } from './values';

// ---------------------------------------------------------------------------------------------------------------------
// Gravar um nó do pipeline num arquivo (célula de gravação com `file:`): CSV, Parquet, Excel e JSON, saindo do DuckDB do notebook
// (o mesmo que guarda os nós), com os tipos preservados onde o formato tem tipo. Grava num arquivo temporário ao lado e só no fim
// troca pelo destino: uma falha não deixa arquivo pela metade. Só usa a interface `Driver` (o DuckDB do notebook): testável em Node.
// ---------------------------------------------------------------------------------------------------------------------

export type FileFormat = 'csv' | 'parquet' | 'xlsx' | 'json' | 'jsonl';

const FORMATS: Record<string, FileFormat> = {
  '.csv': 'csv',
  '.tsv': 'csv',
  '.txt': 'csv',
  '.parquet': 'parquet',
  '.pq': 'parquet',
  '.xlsx': 'xlsx',
  '.json': 'json',
  '.jsonl': 'jsonl',
  '.ndjson': 'jsonl',
};

/** O formato pelo final do nome (`.json` = lista de objetos; `.jsonl`/`.ndjson` = um objeto por linha). */
export function fileFormatOf(path: string): FileFormat | undefined {
  return FORMATS[extname(path).toLowerCase()];
}

export const FILE_EXTENSIONS = Object.keys(FORMATS).map((e) => e.slice(1));

export interface FileWriteRequest {
  /** A tabela do DuckDB do notebook que vai para o arquivo (o nó). */
  source: string;
  /** Caminho absoluto do destino. */
  path: string;
  mode: WriteMode;
  /** CSV: separador (padrão `,`; `.tsv` usa tabulação) e cabeçalho (padrão: sim). */
  delimiter?: string;
  header?: boolean;
  /** Excel: nome da planilha (padrão: a do DuckDB). */
  sheet?: string;
}

export interface FileWriteOutcome {
  path: string;
  /** Linhas gravadas agora (no `append`, as acrescentadas). */
  rows: number;
  action: 'created' | 'appended' | 'overwritten';
}

const lit = (path: string) => quoteLiteral(path.replace(/\\/g, '/'));

function delimiterOf(req: FileWriteRequest): string {
  if (req.delimiter !== undefined) return req.delimiter;
  return extname(req.path).toLowerCase() === '.tsv' ? '\t' : ',';
}

/** As opções do COPY para o formato. */
function copyOptions(format: FileFormat, req: FileWriteRequest, header = req.header !== false): string {
  switch (format) {
    case 'csv':
      return `(FORMAT csv, HEADER ${header}, DELIMITER ${quoteLiteral(delimiterOf(req))})`;
    case 'parquet':
      return '(FORMAT parquet)';
    case 'xlsx':
      return `(FORMAT xlsx, HEADER true${req.sheet ? `, SHEET ${quoteLiteral(req.sheet)}` : ''})`;
    case 'json':
      return '(FORMAT json, ARRAY true)';
    case 'jsonl':
      return '(FORMAT json)';
  }
}

/** A leitura do arquivo que já existe (para acrescentar). */
function readExpr(format: FileFormat, req: FileWriteRequest): string {
  switch (format) {
    case 'csv':
      return `read_csv(${lit(req.path)}, header = ${req.header !== false}, delim = ${quoteLiteral(delimiterOf(req))})`;
    case 'parquet':
      return `read_parquet(${lit(req.path)})`;
    case 'xlsx':
      // célula vazia nas primeiras linhas não decide o tipo da coluna (a coluna nova de um append começa vazia)
      return `read_xlsx(${lit(req.path)}, header = true, empty_as_varchar = true${req.sheet ? `, sheet = ${quoteLiteral(req.sheet)}` : ''})`;
    case 'json':
    case 'jsonl':
      return `read_json_auto(${lit(req.path)})`;
  }
}

async function loadExcel(driver: Driver): Promise<void> {
  try {
    await driver.execute('INSTALL excel');
    await driver.execute('LOAD excel');
  } catch (e) {
    throw new Error(t('Could not load the DuckDB "excel" extension (the first time needs internet): {0}', e instanceof Error ? e.message : e));
  }
}

/**
 * Grava a tabela `source` do DuckDB do notebook no arquivo. `overwrite` substitui; `create` recusa um arquivo que já existe; `append`
 * acrescenta — no CSV, as linhas vão no fim do arquivo (as colunas do nó têm que existir no cabeçalho dele, casadas pelo nome); em
 * Parquet, Excel e JSON, que não aceitam acrescentar, o arquivo é lido, juntado ao nó pelo nome das colunas e regravado.
 */
export async function writeFileFromDuck(driver: Driver, req: FileWriteRequest): Promise<FileWriteOutcome> {
  const format = fileFormatOf(req.path);
  if (!format) throw new Error(t('Unknown file type: {0} (use .csv, .tsv, .parquet, .xlsx, .json, .jsonl).', basename(req.path)));
  // um arquivo vazio (0 bytes: criado à mão, ou por uma conexão de arquivos à espera dele) conta como inexistente
  const exists = existsSync(req.path) && (await stat(req.path)).size > 0;
  if (exists && req.mode === 'create') throw new Error(t('File {0} already exists (mode create). Use overwrite or append.', basename(req.path)));
  if (existsSync(req.path) && (await stat(req.path)).isDirectory()) throw new Error(t('{0} is a folder, not a file.', req.path));
  await mkdir(dirname(req.path), { recursive: true });
  if (format === 'xlsx') await loadExcel(driver);
  const rows = Number((await driver.execute(`SELECT count(*) FROM ${quoteIdent(req.source)}`, { maxRows: 1 })).rows[0]?.[0] ?? 0);
  const tmp = join(dirname(req.path), `.${basename(req.path)}.dbaser-${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    if (exists && req.mode === 'append' && format === 'csv') {
      // CSV: acrescenta as linhas no fim, na ordem das colunas do arquivo (o que já está lá não é reescrito)
      const fileCols = (await driver.execute(`SELECT * FROM ${readExpr('csv', req)} LIMIT 0`, { maxRows: 1 })).columns.map((c) => c.name);
      const nodeCols = (await driver.execute(`SELECT * FROM ${quoteIdent(req.source)} LIMIT 0`, { maxRows: 1 })).columns.map((c) => c.name);
      const byLower = new Map(nodeCols.map((c) => [c.toLowerCase(), c]));
      const missing = nodeCols.filter((c) => !fileCols.some((f) => f.toLowerCase() === c.toLowerCase()));
      if (missing.length > 0) throw new Error(t('File {0} has no column {1}: CSV append cannot add columns (use overwrite).', basename(req.path), missing.join(', ')));
      const select = fileCols.map((f) => (byLower.has(f.toLowerCase()) ? quoteIdent(byLower.get(f.toLowerCase())!) : `NULL AS ${quoteIdent(f)}`)).join(', ');
      await driver.execute(`COPY (SELECT ${select} FROM ${quoteIdent(req.source)}) TO ${lit(tmp)} ${copyOptions('csv', req, false)}`);
      const old = await readFile(req.path);
      // com o fim de linha que o arquivo já usa: misturados (CRLF do Excel ou do nosso exportador + LF do DuckDB), o DuckDB não relê o arquivo
      const ended = old.length > 0 && old[old.length - 1] === 0x0a;
      const lf = ended ? old.length - 1 : old.indexOf(0x0a);
      const crlf = lf > 0 && old[lf - 1] === 0x0d;
      const added = await readFile(tmp, 'utf8');
      // só a quebra entre registros muda; a de dentro de um valor (entre aspas) fica como está
      await appendFile(req.path, (ended ? '' : crlf ? '\r\n' : '\n') + (crlf ? added.replace(/"[^"]*"|\n/g, (m) => (m === '\n' ? '\r\n' : m)) : added));
      return { path: req.path, rows, action: 'appended' };
    }
    const body = exists && req.mode === 'append' ? `SELECT * FROM ${readExpr(format, req)} UNION ALL BY NAME SELECT * FROM ${quoteIdent(req.source)}` : `SELECT * FROM ${quoteIdent(req.source)}`;
    await driver.execute(`COPY (${body}) TO ${lit(tmp)} ${copyOptions(format, req)}`);
    try {
      await rename(tmp, req.path);
    } catch (e) {
      throw new Error(t('Could not replace {0} (is it open in another program?): {1}', basename(req.path), e instanceof Error ? e.message : e));
    }
    return { path: req.path, rows, action: !exists ? 'created' : req.mode === 'append' ? 'appended' : 'overwritten' };
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
}

/** Uma consulta que lê o arquivo (abrir na grade, ver as colunas). O Excel precisa da extensão carregada antes. */
export function fileQuery(path: string, req: Partial<FileWriteRequest> = {}): string {
  const format = fileFormatOf(path) ?? 'csv';
  const read = readExpr(format, { source: '', mode: 'overwrite', ...req, path });
  return `${format === 'xlsx' ? 'INSTALL excel;\nLOAD excel;\n' : ''}SELECT * FROM ${read}`;
}
