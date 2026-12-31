import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse, stringify, TomlError, type TomlTable } from 'smol-toml';
import { t } from './i18n';

// ---------------------------------------------------------------------------------------------------------------------
// O DBaser no `config.toml` do Codex (OpenAI), que o aplicativo, a extensão e o terminal dividem. O arquivo é editado direto, e não
// pelo `codex mcp add`: o comando não existe para quem só tem o aplicativo, e só aceita o token por uma variável de ambiente.
//
// O arquivo é da pessoa, e o Codex nem abre se ele tiver um erro. Por isso só o trecho do DBaser é reescrito, como texto (comentários e
// ordem do resto ficam), e o resultado é lido de novo antes de gravar: se algo além do DBaser mudou, nada é gravado.
// ---------------------------------------------------------------------------------------------------------------------

export const CODEX_SERVER = 'dbaser';
/** Uma escrita espera a pessoa responder ao diálogo, o que pode passar dos 60 s que a documentação do Codex dá como padrão. */
const TOOL_TIMEOUT_SEC = 600;
/** Chaves de outro tipo de servidor ou de outra forma de entrar: junto com a `url` e o token, o Codex recusaria o arquivo ou usaria a errada. */
const REPLACED = ['command', 'args', 'env', 'env_vars', 'cwd', 'bearer_token', 'bearer_token_env_var', 'env_http_headers', 'http_headers_helper', 'auth', 'oauth', 'oauth_resource', 'scopes', 'enabled'];

export interface CodexServer {
  url: string;
  token: string;
}

/** A pasta do Codex: `CODEX_HOME` ou `~/.codex`. */
export const codexHome = (): string => process.env.CODEX_HOME || join(homedir(), '.codex');

const isTable = (v: unknown): v is TomlTable => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date);
/** A mensagem do interpretador mostra as linhas em volta do erro, que podem ter segredos: só a primeira linha dela sai daqui. */
function read(text: string): TomlTable {
  try {
    return parse(text, { integersAsBigInt: true });
  } catch (e) {
    if (!(e instanceof TomlError)) throw e;
    throw new Error(t('the file has an error at line {0}: {1}', e.line, e.message.split('\n')[0]!));
  }
}

const block = (entry: TomlTable): string => `${stringify({ mcp_servers: { [CODEX_SERVER]: entry } }).trim()}\n`;

/** O trecho do `config.toml`, para a pessoa colar quando o DBaser não consegue gravar. */
export const codexSnippet = (server: CodexServer): string => block(entryFor(undefined, server));

/** O servidor como ele deve ficar: o que a pessoa ajustou nele (tempo, ferramentas liberadas) continua. */
function entryFor(existing: TomlTable | undefined, { url, token }: CodexServer): TomlTable {
  const kept = Object.fromEntries(Object.entries(existing ?? {}).filter(([k]) => !REPLACED.includes(k)));
  const headers = isTable(kept.http_headers) ? Object.fromEntries(Object.entries(kept.http_headers).filter(([k]) => k.toLowerCase() !== 'authorization')) : {};
  return { ...kept, url, tool_timeout_sec: kept.tool_timeout_sec ?? TOOL_TIMEOUT_SEC, http_headers: { ...headers, Authorization: `Bearer ${token}` } };
}

/** Onde começa cada cabeçalho de tabela (`[a.b]`, `[[a]]`) de um TOML válido, pulando os que estão dentro de textos e listas de várias linhas. */
function headersOf(text: string): { start: number; line: string }[] {
  const found: { start: number; line: string }[] = [];
  const lineEnd = (i: number) => { const n = text.indexOf('\n', i); return n < 0 ? text.length : n; };
  let depth = 0;
  let fresh = true; // só houve espaços desde o começo da linha
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '\n') { fresh = true; start = i + 1; continue; }
    if (c === ' ' || c === '\t' || c === '\r') continue;
    if (c === '#') { i = lineEnd(i) - 1; continue; }
    if (fresh && depth === 0 && c === '[') {
      const end = lineEnd(i);
      found.push({ start, line: text.slice(i, end).trimEnd() });
      i = end - 1;
      continue;
    }
    fresh = false;
    if (c === '"' || c === "'") {
      const long = text.startsWith(c.repeat(3), i);
      const quote = long ? c.repeat(3) : c;
      i += quote.length;
      while (i < text.length && !text.startsWith(quote, i)) i += c === '"' && text[i] === '\\' ? 2 : 1;
      i += quote.length - 1;
      // um texto longo pode acabar em aspas: `""""` é uma aspa do texto e as três do fim
      if (long) while (text[i + 1] === c) i++;
    } else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') depth--;
  }
  return found;
}

/** A tabela que um cabeçalho abre é a do DBaser, ou uma de dentro dela? */
function isOwn(header: string): boolean {
  const servers = read(header).mcp_servers;
  return isTable(servers) && CODEX_SERVER in servers;
}

/** O arquivo sem as tabelas do DBaser e onde a primeira delas estava. Comentários logo acima da tabela seguinte são dela e ficam. */
function withoutOwn(text: string): { rest: string; at: number } {
  const headers = headersOf(text);
  let rest = '';
  let at = -1;
  let from = 0;
  headers.forEach((h, i) => {
    if (!isOwn(h.line)) return;
    let end = headers[i + 1]?.start ?? text.length;
    const lines = text.slice(h.start, end).split(/(?<=\n)/);
    const next = headers[i + 1];
    if (!next || !isOwn(next.line)) while (lines.length > 1 && /^\s*(#|$)/.test(lines.at(-1)!)) end -= lines.pop()!.length;
    rest += text.slice(from, h.start);
    if (at < 0) at = rest.length;
    from = end;
  });
  return { rest: rest + text.slice(from), at };
}

/** O que o arquivo diz, menos o DBaser. */
function others(config: TomlTable): TomlTable {
  const { mcp_servers: servers, ...rest } = config;
  if (!isTable(servers)) return servers === undefined ? rest : config;
  const { [CODEX_SERVER]: _own, ...more } = servers;
  return Object.keys(more).length > 0 ? { ...rest, mcp_servers: more } : rest;
}

const plain = (v: unknown): unknown => (isTable(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)])) : Array.isArray(v) ? v.map(plain) : typeof v === 'number' && Number.isInteger(v) ? BigInt(v) : v);
const same = (a: unknown, b: unknown) => isDeepStrictEqual(plain(a), plain(b));

/** O `config.toml` com o DBaser apontando para `server`. Falha, sem mudar nada, se o arquivo tem erro ou está escrito de um jeito que não dá para editar só o trecho. */
export function withDbaser(text: string, server: CodexServer): string {
  const before = read(text);
  const servers = before.mcp_servers;
  const existing = isTable(servers) ? servers[CODEX_SERVER] : undefined;
  const entry = entryFor(isTable(existing) ? existing : undefined, server);
  const { rest, at } = withoutOwn(text);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const own = block(entry).replace(/\n/g, eol);
  let out: string;
  if (at >= 0) out = rest.slice(0, at) + own + (rest.slice(at).trim() === '' ? '' : (/^\s*\n/.test(rest.slice(at)) ? '' : eol) + rest.slice(at));
  else out = rest.trim() === '' ? rest + own : `${rest}${rest.endsWith('\n') ? '' : eol}${eol}${own}`;
  const after = read(out);
  const written = isTable(after.mcp_servers) ? after.mcp_servers[CODEX_SERVER] : undefined;
  if (!same(written, entry) || !same(others(after), others(before))) throw new Error(t('it is written in a way that DBaser cannot edit without changing the rest'));
  return out;
}

/** Grava o DBaser no `config.toml` da pasta `home` (que já existe). Devolve o arquivo gravado. */
export async function connectCodex(home: string, server: CodexServer): Promise<string> {
  const named = join(home, 'config.toml');
  // o arquivo pode ser um link (pasta de dotfiles): muda o de verdade, e o link continua
  const file = existsSync(named) ? await realpath(named) : named;
  const text = existsSync(file) ? await readFile(file, 'utf8') : '';
  const out = withDbaser(text, server);
  if (out === text) return named;
  // escreve ao lado e troca no fim: uma falha no meio nunca deixa meio arquivo. Ele passa a ter o token: fica
  // só para a pessoa (0600), mesmo que antes outros usuários do computador pudessem ler
  const part = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(part, out, { mode: 0o600 });
    await rename(part, file);
  } catch (e) {
    await rm(part, { force: true });
    throw e;
  }
  return named;
}
