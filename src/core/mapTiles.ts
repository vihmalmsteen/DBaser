import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { t } from './i18n';

// ---------------------------------------------------------------------------------------------------------------------
// O fundo de ruas (opcional) dos mapas de notebook: as imagens de um servidor de mapas ("tiles"), buscadas pela extensão e não pela saída
// do notebook, para cumprir as regras do servidor do OpenStreetMap (https://operations.osmfoundation.org/policies/tiles/): identificar o
// programa, guardar cada imagem pelo menos 7 dias em vez de pedir de novo, poucos pedidos por vez e nada baixado sem alguém estar olhando.
// Quem decide se o fundo está ligado é quem chama (src/extension/mapTiles.ts). Sem `vscode`.
// ---------------------------------------------------------------------------------------------------------------------

export const OSM_TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const DAY = 24 * 60 * 60 * 1000;
const FRESH = 7 * DAY; // o mínimo pedido pelo OpenStreetMap
const PARALLEL = 4;
const WAIT = 20_000;
const MAX_TILE = 3 * 1024 * 1024;
const MAX_CACHE = 150 * 1024 * 1024;
const PAUSE = 60_000; // depois de uma recusa do servidor, quanto tempo sem insistir

export interface TileAddress { z: number; x: number; y: number }
interface Stored { type: string; expires: number; etag?: string; body: Buffer }

/** O endereço de uma imagem, ou o motivo de o modelo não servir. */
export function tileUrl(template: string, { z, x, y }: TileAddress): string {
  const text = template.trim();
  if (!['{z}', '{x}', '{y}'].every((p) => text.includes(p))) throw new Error(t('The address of the map server needs {z}, {x} and {y}: {0}', text));
  const url = text.replace('{s}', 'abc'[(x + y) % 3]!).replaceAll('{z}', String(z)).replaceAll('{x}', String(x)).replaceAll('{y}', String(y));
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new Error(t('Invalid address of the map server: {0}', text)); }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error(t('Invalid address of the map server: {0}', text));
  return url;
}

/** Os números de um pedido que veio da tela, se existem no mapa. */
export function parseTile(m: Record<string, unknown>): TileAddress | undefined {
  const { z, x, y } = m;
  if (![z, x, y].every((n) => typeof n === 'number' && Number.isInteger(n) && n >= 0)) return undefined;
  const at = { z, x, y } as TileAddress;
  return at.z <= 22 && at.x < 2 ** at.z && at.y < 2 ** at.z ? at : undefined;
}

/** Quanto tempo a imagem vale: o que o servidor disser, e nunca menos de 7 dias. */
const lifeOf = (headers: Headers): number => Math.max(FRESH, Number(/max-age=(\d+)/.exec(headers.get('cache-control') ?? '')?.[1] ?? 0) * 1000);

export class MapTiles {
  private readonly loading = new Map<string, Promise<Stored>>();
  private readonly queue: (() => void)[] = [];
  private active = 0;
  private paused: { until: number; error: Error } | undefined;
  private cleaned = false;

  constructor(private readonly options: { dir: string; userAgent: string; fetch?: typeof fetch; now?: () => number }) {}

  private now = (): number => (this.options.now ?? Date.now)();

  /** A imagem como `data:` (a saída do notebook a mostra sem pedir nada à internet). */
  async get(template: string, at: TileAddress): Promise<string> {
    const url = tileUrl(template, at);
    let job = this.loading.get(url);
    if (!job) {
      const file = join(this.options.dir, createHash('sha256').update(template.trim()).digest('hex').slice(0, 16), String(at.z), `${at.x}-${at.y}`);
      job = this.load(url, file).finally(() => this.loading.delete(url));
      this.loading.set(url, job);
    }
    const tile = await job;
    return `data:${tile.type};base64,${tile.body.toString('base64')}`;
  }

  private async load(url: string, file: string): Promise<Stored> {
    const known = await this.read(file);
    if (known && known.expires > this.now()) return known;
    try {
      const tile = await this.slot(() => this.request(url, known));
      await this.write(file, tile).catch(() => undefined); // sem disco, só não fica guardada
      if (!this.cleaned) { this.cleaned = true; void this.clean().catch(() => undefined); }
      return tile;
    } catch (e) {
      if (known) return known; // vencida, mas melhor que um buraco no mapa
      throw e;
    }
  }

  private async request(url: string, known: Stored | undefined): Promise<Stored> {
    if (this.paused && this.paused.until > this.now()) throw this.paused.error;
    const headers: Record<string, string> = { 'User-Agent': this.options.userAgent, Accept: 'image/*' };
    if (known?.etag) headers['If-None-Match'] = known.etag;
    const res = await (this.options.fetch ?? fetch)(url, { headers, signal: AbortSignal.timeout(WAIT) }).catch((e: unknown) => {
      const why = e instanceof Error ? (e.cause instanceof Error ? e.cause.message : e.message) : String(e);
      throw this.pause(new Error(why), 5000);
    });
    if (res.status === 304 && known) return { ...known, expires: this.now() + lifeOf(res.headers) };
    if (!res.ok) {
      await res.body?.cancel();
      const error = new Error(`HTTP ${res.status}`);
      // recusado ou pedidos demais: insistir só piora
      throw [401, 403, 418, 429, 503].includes(res.status) ? this.pause(error, PAUSE) : error;
    }
    const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    if (!/^image\/(png|jpeg|webp|gif)$/.test(type)) { await res.body?.cancel(); throw new Error(t('The map server did not send an image ({0}).', type || '?')); }
    const body = Buffer.from(await res.arrayBuffer());
    if (body.length > MAX_TILE) throw new Error(t('The map server did not send an image ({0}).', `${body.length} bytes`));
    const etag = res.headers.get('etag') ?? undefined;
    return { type, expires: this.now() + lifeOf(res.headers), ...(etag ? { etag } : {}), body };
  }

  private pause(error: Error, ms: number): Error {
    this.paused = { until: this.now() + ms, error };
    return error;
  }

  /** Poucos pedidos de cada vez; os outros esperam a vez. */
  private async slot<T>(run: () => Promise<T>): Promise<T> {
    if (this.active >= PARALLEL) await new Promise<void>((go) => this.queue.push(go)); // quem libera a vez a passa adiante
    else this.active++;
    try {
      return await run();
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.active--;
    }
  }

  // Cada imagem é um arquivo só: uma linha de JSON (tipo, validade, etag) e a imagem.
  private async read(file: string): Promise<Stored | undefined> {
    try {
      const all = await readFile(file);
      const end = all.indexOf(10);
      const head = JSON.parse(all.subarray(0, end).toString('utf8')) as { type: string; expires: number; etag?: string };
      return typeof head.type === 'string' && typeof head.expires === 'number' ? { ...head, body: all.subarray(end + 1) } : undefined;
    } catch {
      return undefined;
    }
  }

  private async write(file: string, { body, ...head }: Stored): Promise<void> {
    await mkdir(dirname(file), { recursive: true });
    const part = `${file}.${randomUUID().slice(0, 8)}.part`;
    await writeFile(part, Buffer.concat([Buffer.from(JSON.stringify(head) + '\n'), body]));
    await rename(part, file).catch(async (e: unknown) => { await rm(part, { force: true }); throw e; });
  }

  /** Mantém a pasta num tamanho razoável: saem as que não são usadas há mais de 30 dias e, se ainda passar do limite, as mais antigas. */
  async clean(limit = MAX_CACHE): Promise<void> {
    const files: { path: string; size: number; at: number }[] = [];
    for (const entry of await readdir(this.options.dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      const s = await stat(path).catch(() => undefined);
      if (s) files.push({ path, size: s.size, at: s.mtimeMs });
    }
    files.sort((a, b) => b.at - a.at);
    let total = 0;
    for (const f of files) {
      total += f.size;
      if (total > limit || f.at < this.now() - 30 * DAY) await rm(f.path, { force: true });
    }
  }
}
