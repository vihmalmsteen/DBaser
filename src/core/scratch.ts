// ---------------------------------------------------------------------------------------------------------------------
// Rascunhos: o DBaser guarda uma cópia do texto das consultas sem nome (que ainda não foram salvas num arquivo), para elas
// voltarem depois de recarregar a janela ou reabrir o VS Code. O VS Code já faz isso nas janelas normais (hot exit), mas não
// na janela de desenvolvimento de extensão (a do F5) nem com `files.hotExit` desligado. Parte pura: sem `vscode`.
// ---------------------------------------------------------------------------------------------------------------------

export interface ScratchEntry {
  text: string;
  languageId: string;
  /** Conexão que a pessoa ligou ao editor, se ligou. */
  connectionId?: string;
  /** Quando o texto mudou pela última vez (ms desde 1970). */
  at: number;
}

/** Os rascunhos de cada "lugar" (pasta aberta, ou janela sem pasta), por endereço do documento (`untitled:Untitled-1`). */
export interface ScratchFile {
  version: 1;
  scopes: Record<string, Record<string, ScratchEntry>>;
}

export interface ScratchLimits {
  /** Rascunho mais velho que isto some. */
  maxAgeMs: number;
  /** Quantos rascunhos por lugar (ficam os mais recentes). */
  maxEntries: number;
  /** Texto maior que isto não é guardado (colar um dump enorme não pode inflar o arquivo a cada tecla). */
  maxChars: number;
}

export const SCRATCH_LIMITS: ScratchLimits = { maxAgeMs: 30 * 24 * 3600 * 1000, maxEntries: 50, maxChars: 2_000_000 };

export const emptyScratch = (): ScratchFile => ({ version: 1, scopes: {} });

/** Vale guardar? Só texto com algo escrito (um editor em branco não é rascunho) e dentro do limite de tamanho. */
export const worthKeeping = (text: string, limits: ScratchLimits = SCRATCH_LIMITS): boolean => text.trim() !== '' && text.length <= limits.maxChars;

const isEntry = (e: unknown): e is ScratchEntry => {
  const x = e as Partial<ScratchEntry> | null;
  return !!x && typeof x.text === 'string' && typeof x.languageId === 'string' && typeof x.at === 'number' && (x.connectionId === undefined || typeof x.connectionId === 'string');
};

/** Lê o arquivo. Tolerante: vazio, estragado (queda de energia no meio da escrita) ou de versão desconhecida = nenhum rascunho. */
export function parseScratch(raw: string | undefined): ScratchFile {
  if (!raw) return emptyScratch();
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return emptyScratch();
  }
  const file = emptyScratch();
  const scopes = (data as Partial<ScratchFile> | null)?.scopes;
  if ((data as Partial<ScratchFile> | null)?.version !== 1 || !scopes || typeof scopes !== 'object') return file;
  for (const [scope, entries] of Object.entries(scopes)) {
    if (!entries || typeof entries !== 'object') continue;
    const good = Object.fromEntries(Object.entries(entries).filter(([uri, e]) => typeof uri === 'string' && isEntry(e)));
    if (Object.keys(good).length > 0) file.scopes[scope] = good;
  }
  return file;
}

export const serializeScratch = (file: ScratchFile): string => JSON.stringify(file);

/** Tira o que não presta (vazio, grande demais, velho) e, passando de `maxEntries`, fica com os mais recentes. */
export function pruneEntries(entries: Record<string, ScratchEntry>, now: number, limits: ScratchLimits = SCRATCH_LIMITS): Record<string, ScratchEntry> {
  const live = Object.entries(entries).filter(([, e]) => worthKeeping(e.text, limits) && now - e.at <= limits.maxAgeMs);
  live.sort((a, b) => b[1].at - a[1].at);
  return Object.fromEntries(live.slice(0, limits.maxEntries));
}

/** O arquivo com os rascunhos de `scope` trocados pelos de `entries` (os dos outros lugares ficam como estão). */
export function withScope(file: ScratchFile, scope: string, entries: Record<string, ScratchEntry>): ScratchFile {
  const scopes = { ...file.scopes };
  if (Object.keys(entries).length > 0) scopes[scope] = entries;
  else delete scopes[scope];
  return { version: 1, scopes };
}

/** O endereço do lugar: a pasta (ou o arquivo de workspace) aberta, ou '' numa janela sem pasta. */
export const scopeKey = (workspaceFile: string | undefined, firstFolder: string | undefined): string => workspaceFile ?? firstFolder ?? '';
