import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

// ---------------------------------------------------------------------------------------------------------------------
// Um arquivo que várias janelas do VS Code gravam (cada uma é um processo). Três cuidados, para uma não estragar o que é da outra:
//  - ler, mudar e gravar é uma coisa só: uma trava (um arquivo `.lock` ao lado) faz as janelas esperarem a vez;
//  - o temporário tem nome próprio, e a troca no fim é atômica: quem lê vê o arquivo antigo ou o novo, nunca pela metade;
//  - "não consegui ler" não é "está vazio": só a falta do arquivo conta como vazio; outra falha não grava nada.
// ---------------------------------------------------------------------------------------------------------------------

/** Uma gravação leva milissegundos: uma trava mais velha que isto é de uma janela que morreu no meio. */
const STALE_MS = 2000;
/** Depois disto grava sem a trava: guardar o texto importa mais, e o pior caso é perder a mudança que outra janela fez no mesmo instante. */
const WAIT_MS = 4000;
/** No Windows, um arquivo aberto por outro processo (antivírus, outra janela) recusa a operação por um instante. */
const BUSY = new Set(['EBUSY', 'EPERM', 'EACCES']);
const TRIES = 8;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const codeOf = (e: unknown): string => (e as NodeJS.ErrnoException | null)?.code ?? '';

/** Repete enquanto o arquivo está ocupado (até ~0,7 s ao todo). */
async function whenFree<T>(run: () => Promise<T>): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await run();
    } catch (e) {
      if (i >= TRIES || !BUSY.has(codeOf(e))) throw e;
      await sleep(i * 25);
    }
  }
}

/** Espera a vez e devolve como soltar a trava. */
async function lock(path: string): Promise<() => Promise<void>> {
  const file = `${path}.lock`;
  const end = Date.now() + WAIT_MS;
  while (Date.now() < end) {
    try {
      await (await open(file, 'wx')).close();
      return () => rm(file, { force: true }).catch(() => undefined); // se não der para apagar, ela envelhece e a próxima gravação a tira
    } catch (e) {
      if (codeOf(e) !== 'EEXIST' && !BUSY.has(codeOf(e))) throw e;
    }
    const since = await stat(file).then((s) => s.mtimeMs, () => undefined);
    if (since !== undefined && Date.now() - since > STALE_MS) await rm(file, { force: true }).catch(() => undefined);
    else await sleep(5 + Math.random() * 20);
  }
  return async () => undefined;
}

/** O texto do arquivo; `undefined` só quando ele não existe. Outra falha de leitura lança. */
export async function readShared(path: string): Promise<string | undefined> {
  try {
    return await whenFree(() => readFile(path, 'utf8'));
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return undefined;
    throw e;
  }
}

/** Troca o conteúdo pelo que `change` devolve a partir do atual, sem que outra janela grave no meio. Se algo falha, o arquivo fica como estava. */
export async function updateShared(path: string, change: (current: string | undefined) => string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const unlock = await lock(path);
  try {
    const next = change(await readShared(path));
    const part = `${path}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      await writeFile(part, next, 'utf8');
      await whenFree(() => rename(part, path));
    } catch (e) {
      await rm(part, { force: true }).catch(() => undefined);
      throw e;
    }
  } finally {
    await unlock();
  }
}
