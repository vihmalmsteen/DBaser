import { existsSync, realpathSync, statSync } from 'node:fs';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { toCsv, toJson, uniqueNames, writeExport, type ExportData } from './exportFile';

// ---------------------------------------------------------------------------------------------------------------------
// export_query do servidor MCP: o resultado inteiro vai para um arquivo no disco da pessoa e o agente recebe só um resumo, sem
// as linhas passarem pelo contexto dele. Aqui: para onde gravar (e se é dentro do workspace) e a gravação em si, atômica (arquivo
// temporário ao lado, trocado pelo destino só no fim). Sem `vscode`.
// ---------------------------------------------------------------------------------------------------------------------

export type McpExportFormat = 'csv' | 'tsv' | 'json' | 'jsonl' | 'xlsx' | 'parquet';

const BY_EXTENSION: Record<string, McpExportFormat> = {
  '.csv': 'csv',
  '.tsv': 'tsv',
  '.json': 'json',
  '.jsonl': 'jsonl',
  '.ndjson': 'jsonl',
  '.xlsx': 'xlsx',
  '.parquet': 'parquet',
};

/** As extensões aceitas: só de dados (um agente não sobrescreve código nem configuração por aqui). */
export const EXPORT_EXTENSIONS = Object.keys(BY_EXTENSION);

export interface ExportTarget {
  /** Caminho absoluto, normalizado. */
  path: string;
  format: McpExportFormat;
  /** Fica dentro de uma das pastas do workspace (fora delas, a pessoa confirma). */
  inside: boolean;
  /** O arquivo já existe (só é trocado com `overwrite: true`). */
  exists: boolean;
}

/** O caminho de verdade (links resolvidos) do ancestral mais próximo que existe, com o resto do caminho por cima. */
function realish(path: string): string {
  let existing = path;
  const rest: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return path;
    rest.unshift(basename(existing));
    existing = parent;
  }
  try {
    return join(realpathSync.native(existing), ...rest);
  } catch {
    return path;
  }
}

/** `child` fica dentro de `root` (e não é a própria pasta)? No Windows, sem diferenciar maiúsculas (o `relative` do win32 já faz isso). */
function within(root: string, child: string): boolean {
  const rel = relative(realish(root), realish(child));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * Para onde gravar. Caminho relativo parte da primeira pasta do workspace; absoluto vale como está. Só extensões de dados
 * (`EXPORT_EXTENSIONS`). Lança `Error` com a explicação quando não dá.
 */
export function resolveExportTarget(requested: string, roots: readonly string[]): ExportTarget {
  const wanted = requested.trim();
  if (wanted === '') throw new Error('Missing `path`.');
  if (!isAbsolute(wanted) && roots.length === 0) throw new Error('No folder is open in VS Code, so a relative path has no base: pass an absolute path.');
  const path = isAbsolute(wanted) ? resolve(wanted) : resolve(roots[0]!, wanted);
  const format = BY_EXTENSION[extname(path).toLowerCase()];
  if (!format) throw new Error(`Unsupported file type "${extname(path) || basename(path)}": use ${EXPORT_EXTENSIONS.join(', ')}.`);
  const exists = existsSync(path);
  if (exists && !statSync(path).isFile()) throw new Error(`${path} is not a file.`);
  return { path, format, inside: roots.some((r) => within(r, path)), exists };
}

/**
 * Grava o resultado no formato pedido e devolve o tamanho do arquivo. CSV com cabeçalho (RFC 4180, `delimiter`, BOM opcional); TSV
 * separado por tabulação; JSON = lista de objetos; JSONL = um objeto por linha; Excel e Parquet pelo DuckDB, com os tipos das
 * colunas (texto continua texto: zeros à esquerda de CEP/CPF ficam).
 */
export async function writeResultFile(data: ExportData, format: McpExportFormat, path: string, options: { delimiter?: string; bom?: boolean } = {}): Promise<number> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.dbaser-${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    if (format === 'csv' || format === 'tsv') {
      await writeFile(tmp, toCsv(data, { delimiter: format === 'tsv' ? '\t' : options.delimiter ?? ',', bom: options.bom === true }), 'utf8');
    } else if (format === 'json') {
      await writeFile(tmp, toJson(data), 'utf8');
    } else if (format === 'jsonl') {
      const names = uniqueNames(data.columns);
      const lines = data.rows.map((row) => JSON.stringify(Object.fromEntries(names.map((n, i) => [n, row[i] ?? null]))));
      await writeFile(tmp, lines.length > 0 ? lines.join('\n') + '\n' : '', 'utf8');
    } else {
      await writeExport(data, format, tmp);
    }
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
  return (await stat(path)).size;
}
