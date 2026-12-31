import { dirname } from 'node:path';
import * as vscode from 'vscode';
import { t } from '../core/i18n';
import { envName, launcherPythons, listPythons, probePython, samePython, venvsIn, type PythonEnv } from '../core/pythonEnvs';
import type { PyName } from '../core/pythonKernel';

// ---------------------------------------------------------------------------------------------------------------------
// Qual Python roda as células: o da configuração `dbaser.python.path`, ou o que se acha sozinho. E a lista para escolher.
// ---------------------------------------------------------------------------------------------------------------------

/** O interpretador da configuração `dbaser.python.path` (`undefined`: nenhum, acha sozinho). */
export function configuredPython(resource: vscode.Uri | undefined): string | undefined {
  // É um executável: o valor de um .vscode/settings.json (de um repositório clonado) só vale em workspace confiável. Hoje a extensão
  // nem ativa no Modo Restrito (não declara suporte), mas isto não pode depender disso.
  const inspected = vscode.workspace.getConfiguration('dbaser', resource).inspect<string>('python.path');
  const value = (vscode.workspace.isTrusted ? (inspected?.workspaceFolderValue ?? inspected?.workspaceValue) : undefined) ?? inspected?.globalValue ?? '';
  return value.trim() || undefined;
}

/** O pedaço que usamos da API da extensão Python da Microsoft. */
interface PythonExtension {
  environments?: {
    known?: readonly { path: string; executable?: { uri?: vscode.Uri } }[];
    getActiveEnvironmentPath(resource?: vscode.Uri): { path: string } | undefined;
    resolveEnvironment(env: { path: string }): Promise<{ executable?: { uri?: vscode.Uri } } | undefined>;
  };
}

async function pythonExtension(): Promise<PythonExtension['environments']> {
  try {
    const ext = vscode.extensions.getExtension('ms-python.python');
    return ext ? ((ext.isActive ? ext.exports : await ext.activate()) as PythonExtension).environments : undefined;
  } catch {
    return undefined; // com outra API, ou falhou ao ativar: segue sem ela
  }
}

/** Sem configuração: o interpretador escolhido na extensão Python, e o do PATH. */
async function automaticPythons(resource: vscode.Uri | undefined): Promise<string[][]> {
  const list: string[][] = [];
  try {
    const environments = await pythonExtension();
    const active = environments?.getActiveEnvironmentPath(resource);
    if (active) list.push([(await environments!.resolveEnvironment(active))?.executable?.uri?.fsPath ?? active.path]);
  } catch {
    /* extensão Python com outra API: segue para o PATH */
  }
  list.push(...(process.platform === 'win32' ? [['py', '-3'], ['python']] : [['python3'], ['python']]));
  return list;
}

/** Os Pythons a tentar, em ordem, para rodar as células. */
export async function pythonCandidates(resource: vscode.Uri | undefined): Promise<string[][]> {
  const configured = configuredPython(resource);
  return configured ? [[configured]] : automaticPythons(resource);
}

/** `Python 3.14.6 (.venv)`. */
export const pythonLabel = (version: string, executable?: string): string => {
  const env = executable ? envName(executable) : undefined;
  return ['Python', version, env ? `(${env})` : ''].filter(Boolean).join(' ');
};

const packages = (env: PythonEnv): string => (env.pandas ? (env.pyarrow ? 'pandas · pyarrow' : 'pandas') : t('without pandas'));

type Choice = vscode.QuickPickItem & { env?: PythonEnv; action?: 'auto' | 'browse' };

/** A pasta do notebook e as acima dela, até a pasta aberta no VS Code (ou só a dele, fora de uma). */
function projectDirs(resource: vscode.Uri | undefined): string[] {
  const folders = vscode.workspace.workspaceFolders?.filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath) ?? [];
  if (resource?.scheme !== 'file') return folders;
  const root = vscode.workspace.getWorkspaceFolder(resource)?.uri.fsPath;
  const dirs = [dirname(resource.fsPath)];
  while (root && dirs.at(-1) !== root && dirname(dirs.at(-1)!) !== dirs.at(-1)) dirs.push(dirname(dirs.at(-1)!));
  return [...dirs, ...folders];
}

async function choices(resource: vscode.Uri | undefined): Promise<Choice[]> {
  const configured = configuredPython(resource);
  const known = (await pythonExtension())?.known ?? [];
  const venvs = venvsIn(projectDirs(resource));
  const automatic = await automaticPythons(resource);
  const rest = [...automatic, ...known.flatMap((k) => (k.executable?.uri ? [[k.executable.uri.fsPath]] : [])), ...(await launcherPythons()).map((p) => [p])];
  const found = await listPythons([...venvs.map((p) => [p]), ...(configured ? [[configured]] : []), ...rest]);
  // o que está valendo: o da configuração, ou o primeiro que se acha sozinho (o mesmo que a célula usaria)
  let current: PythonEnv | undefined;
  for (const command of configured ? [[configured]] : automatic) {
    const env = await probePython(command);
    if (env) {
      current = env;
      break;
    }
  }
  const item = (env: PythonEnv): Choice => ({
    label: `$(${current && samePython(env.executable, current.executable) ? 'check' : 'symbol-namespace'}) Python ${env.version}${env.name ? ` (${env.name})` : ''}`,
    description: packages(env),
    detail: env.executable,
    env,
  });
  const inProject = (env: PythonEnv) => venvs.some((v) => samePython(v, env.executable));
  const group = (label: string, envs: PythonEnv[]): Choice[] => (envs.length > 0 ? [{ label, kind: vscode.QuickPickItemKind.Separator }, ...envs.map(item)] : []);
  return [
    ...group(t('Project environments'), found.filter(inProject)),
    ...group(t('On this computer'), found.filter((e) => !inProject(e))),
    { label: '', kind: vscode.QuickPickItemKind.Separator },
    { label: `$(${configured ? 'sync' : 'check'}) ${t('Automatic')}`, description: t('the one chosen in the Python extension, or the one on the PATH'), action: 'auto' },
    { label: `$(folder-opened) ${t('Browse…')}`, description: t('point to a Python executable'), action: 'browse' },
  ];
}

async function browse(): Promise<PythonEnv | undefined> {
  const [file] = (await vscode.window.showOpenDialog({
    title: t('Python executable'),
    openLabel: t('Use this Python'),
    ...(process.platform === 'win32' ? { filters: { Python: ['exe'] } } : {}),
  })) ?? [];
  if (!file) return undefined;
  const env = await probePython([file.fsPath]);
  if (!env) void vscode.window.showErrorMessage(t('{0} is not a Python 3.8 or later that can run.', file.fsPath));
  return env;
}

/**
 * Guarda a escolha em `dbaser.python.path` do projeto aberto (o ambiente é dele: os outros projetos não mudam), ou nas configurações do
 * usuário sem pasta aberta. `undefined`: volta a achar sozinho.
 */
async function savePython(resource: vscode.Uri | undefined, executable: string | undefined): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('dbaser', resource);
  const { workspaceFolderValue: folder, workspaceValue: workspace, globalValue: user } = cfg.inspect<string>('python.path') ?? {};
  const { WorkspaceFolder, Workspace, Global } = vscode.ConfigurationTarget;
  const target = folder !== undefined ? WorkspaceFolder : workspace !== undefined || vscode.workspace.workspaceFolders?.length ? Workspace : Global;
  if (executable !== undefined) return void (await cfg.update('python.path', executable, target));
  if (target === Global) return void (await cfg.update('python.path', undefined, Global));
  // com um interpretador nas configurações do usuário, vazio no projeto é o que faz achar sozinho aqui
  if (folder !== undefined) await cfg.update('python.path', undefined, WorkspaceFolder);
  if (user || workspace !== undefined) await cfg.update('python.path', user ? '' : undefined, Workspace);
}

/**
 * Pergunta qual Python roda as células e guarda a escolha.
 * Devolve o escolhido (`auto`: acha sozinho), ou `undefined` se a pessoa desistiu.
 */
export async function choosePython(resource: vscode.Uri | undefined): Promise<PythonEnv | 'auto' | undefined> {
  const pick = await vscode.window.showQuickPick(choices(resource), {
    title: t('Python for the notebook cells'),
    placeHolder: t('Choose the interpreter that runs the Python cells'),
    matchOnDescription: true,
    matchOnDetail: true,
  });
  if (!pick) return undefined;
  const chosen = pick.action === 'auto' ? 'auto' : pick.action === 'browse' ? await browse() : pick.env;
  if (!chosen) return undefined;
  await savePython(resource, chosen === 'auto' ? undefined : chosen.executable);
  return chosen;
}

// ---------------------------------------------------------------------------------------------------------------------
// Autocomplete entre as células: os analisadores (Pylance, basedpyright) leem cada célula de um .dbnb como um arquivo solto
// ---------------------------------------------------------------------------------------------------------------------

/** Há um analisador que lê as células de um .dbnb? Ele completa o que a própria célula define (o Pyright comum não as lê). */
export const hasPythonAnalyzer = (): boolean => ['ms-python.vscode-pylance', 'detachhead.basedpyright'].some((id) => vscode.extensions.getExtension(id) !== undefined);

const KINDS: Record<PyName['kind'], vscode.CompletionItemKind> = {
  module: vscode.CompletionItemKind.Module,
  class: vscode.CompletionItemKind.Class,
  function: vscode.CompletionItemKind.Function,
  variable: vscode.CompletionItemKind.Variable,
  property: vscode.CompletionItemKind.Property,
};

export function pythonItem(name: PyName, detail?: string): vscode.CompletionItem {
  const item = new vscode.CompletionItem({ label: name.name, ...(detail ? { description: detail } : {}) }, KINDS[name.kind] ?? vscode.CompletionItemKind.Variable);
  // os internos (`_x`, `__x__`) por último
  item.sortText = `${/^_*/.exec(name.name)![0].length}${name.name.toLowerCase()}`;
  return item;
}
