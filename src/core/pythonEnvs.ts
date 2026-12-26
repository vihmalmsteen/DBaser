import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { askPython } from './pythonKernel';

// ---------------------------------------------------------------------------------------------------------------------
// Os Pythons deste computador, para a pessoa escolher o das células: os ambientes virtuais das pastas do projeto, os que a extensão
// Python conhece e os instalados. Cada um é iniciado uma vez, para dizer a versão e se tem pandas e pyarrow. Sem `vscode`.
// ---------------------------------------------------------------------------------------------------------------------

export interface PythonEnv {
  executable: string;
  version: string;
  /** O nome do ambiente (`.venv`); sem ele, é um Python instalado no sistema. */
  name?: string;
  pandas: boolean;
  pyarrow: boolean;
}

const WINDOWS = process.platform === 'win32';

/** O executável dentro da pasta de um ambiente (venv ou conda). */
function pythonIn(env: string): string | undefined {
  return (WINDOWS ? [join(env, 'Scripts', 'python.exe'), join(env, 'python.exe')] : [join(env, 'bin', 'python'), join(env, 'bin', 'python3')]).find(existsSync);
}

/** Os ambientes virtuais que são subpastas diretas de `dirs` (`.venv`, `venv` ou outro nome: o que vale é o `pyvenv.cfg`). */
export function venvsIn(dirs: readonly string[]): string[] {
  const out: string[] = [];
  for (const dir of new Set(dirs)) {
    let names: string[] = [];
    try {
      names = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!existsSync(join(dir, name, 'pyvenv.cfg'))) continue;
      const python = pythonIn(join(dir, name));
      if (python) out.push(python);
    }
  }
  return out;
}

/** O nome do ambiente de um executável: a pasta com `pyvenv.cfg` (venv) ou `conda-meta` acima dele. */
export function envName(executable: string): string | undefined {
  for (const dir of [dirname(executable), dirname(dirname(executable))]) {
    if (existsSync(join(dir, 'pyvenv.cfg')) || existsSync(join(dir, 'conda-meta'))) return basename(dir);
  }
  return undefined;
}

/** Os caminhos na saída de `py -0p` (o lançador do Windows): uma versão por linha, com `*` na padrão. */
export const launcherPaths = (text: string): string[] => text.split(/\r?\n/).flatMap((line) => /([A-Za-z]:\\.*\.exe)\s*$/.exec(line)?.[1] ?? []);

/** Os Pythons que o lançador do Windows conhece (nenhum em outro sistema, ou sem ele). */
export function launcherPythons(): Promise<string[]> {
  if (!WINDOWS) return Promise.resolve([]);
  return new Promise((resolve) => {
    let text = '';
    const child = spawn('py', ['-0p'], { windowsHide: true, timeout: 5000 });
    child.stdout.setEncoding('utf8').on('data', (c: string) => (text += c));
    child.on('error', () => resolve([]));
    child.on('close', () => resolve(launcherPaths(text)));
  });
}

const PROBE =
  'import sys, json, importlib.util as u; print(json.dumps({"ok": sys.version_info >= (3, 8), "version": "%d.%d.%d" % sys.version_info[:3], ' +
  '"executable": sys.executable, "pandas": u.find_spec("pandas") is not None, "pyarrow": u.find_spec("pyarrow") is not None}))';

/** O que um Python é (`undefined`: não funciona, ou é anterior ao 3.8). */
export async function probePython(command: readonly string[], timeoutMs = 10_000): Promise<PythonEnv | undefined> {
  const out = await askPython(command, PROBE, timeoutMs);
  try {
    const { ok, version, executable, pandas, pyarrow } = JSON.parse((out ?? '').trim().split(/\r?\n/).at(-1) ?? '') as PythonEnv & { ok: boolean };
    if (!ok || !executable) return undefined;
    // o caminho pedido, e não o que ele diz: o de um venv no Linux é um atalho, e é o atalho que liga o ambiente
    const path = command.length === 1 && existsSync(command[0]!) ? command[0]! : executable;
    const name = envName(path);
    return { executable: path, version, pandas, pyarrow, ...(name ? { name } : {}) };
  } catch {
    return undefined;
  }
}

/** O mesmo executável? (no Windows, sem diferenciar maiúsculas; a pasta pode ser um atalho, o arquivo não: é ele que liga o venv) */
export function samePython(a: string, b: string): boolean {
  const key = (p: string) => {
    let dir = dirname(p);
    try {
      dir = realpathSync.native(dir);
    } catch {
      /* a pasta não existe mais */
    }
    const full = join(dir, basename(p));
    return WINDOWS ? full.toLowerCase() : full;
  };
  return a === b || key(a) === key(b);
}

/** Os que funcionam entre os candidatos, na ordem deles e sem repetir. */
export async function listPythons(candidates: readonly (readonly string[])[]): Promise<PythonEnv[]> {
  const once = [...new Map(candidates.map((c) => [c.join('\u0000'), c])).values()];
  const found: (PythonEnv | undefined)[] = [];
  // uns poucos por vez: a extensão Python pode conhecer dezenas
  for (let i = 0; i < once.length; i += 8) found.push(...(await Promise.all(once.slice(i, i + 8).map((c) => probePython(c)))));
  const out: PythonEnv[] = [];
  for (const env of found) if (env && !out.some((o) => samePython(o.executable, env.executable))) out.push(env);
  return out;
}
