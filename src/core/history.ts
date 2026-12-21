import { dateText, t } from './i18n';

// Histórico de consultas executadas. O núcleo só conhece uma "memória" chave→valor (no VS Code: globalState);
// assim a lógica (limite, repetição, relatório) roda e é testada em Node puro.

export interface HistoryEntry {
  id: string;
  /** Quando rodou (ISO 8601). */
  at: string;
  connectionId: string;
  connectionName: string;
  text: string;
  ok: boolean;
  durationMs: number;
  /** Linhas devolvidas (consulta com result set). */
  rows?: number;
  /** Mensagem de erro, quando `ok` é falso. */
  error?: string;
  /** Quantas vezes esse texto rodou nessa conexão (as repetições viram uma entrada só). Ausente = 1. */
  runs?: number;
  /** Quem executou, quando não foi a pessoa pelo editor: `mcp` = um agente de IA pelo servidor MCP. */
  via?: 'mcp';
}

export interface HistoryMemory {
  get(): HistoryEntry[] | undefined;
  set(entries: HistoryEntry[]): PromiseLike<void> | void;
}

export class QueryHistory {
  private seq = 0;
  /**
   * A lista de verdade fica aqui; a "memória" só a guarda em disco. O `globalState` do VS Code pode devolver, instantes
   * depois de gravar, um valor mais antigo (o eco da gravação anterior), e execuções em sequência rápida perderiam entradas.
   */
  private cache?: HistoryEntry[];

  constructor(private readonly memory: HistoryMemory, private readonly limit: () => number = () => 500) {}

  list(): HistoryEntry[] {
    this.cache ??= [...(this.memory.get() ?? [])];
    return this.cache;
  }

  /** Acrescenta (a mais recente primeiro). Executar o mesmo texto de novo na mesma conexão atualiza a entrada e soma uma execução. */
  async add(entry: Omit<HistoryEntry, 'id'>): Promise<void> {
    const text = entry.text.trim();
    if (text === '') return;
    const same = (e: HistoryEntry) => e.connectionId === entry.connectionId && e.text === text && e.via === entry.via;
    const previous = this.list().find(same);
    const rest = this.list().filter((e) => !same(e));
    const runs = previous ? (previous.runs ?? 1) + 1 : 1;
    const next: HistoryEntry = { ...entry, text, ...(runs > 1 ? { runs } : {}), id: `${Date.now().toString(36)}-${(this.seq++).toString(36)}` };
    this.cache = [next, ...rest].slice(0, Math.max(1, this.limit()));
    await this.memory.set(this.cache);
  }

  async remove(id: string): Promise<void> {
    this.cache = this.list().filter((e) => e.id !== id);
    await this.memory.set(this.cache);
  }

  async clear(): Promise<void> {
    this.cache = [];
    await this.memory.set(this.cache);
  }
}

/** "agora", "há 5 min", "há 3 h", "ontem", "há 12 dias", ou a data se for mais antigo. */
export function relativeTime(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 45) return t('just now');
  if (s < 3600) return t('{0} min ago', Math.max(1, Math.round(s / 60)));
  if (s < 86_400) return t('{0} h ago', Math.round(s / 3600));
  const d = Math.round(s / 86_400);
  if (d === 1) return t('yesterday');
  if (d < 31) return t('{0} days ago', d);
  return dateText(iso);
}

/** Primeira linha útil do texto, para o título da lista. */
export function firstLine(text: string, max = 90): string {
  const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== '' && !l.startsWith('--')) ?? text.trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
