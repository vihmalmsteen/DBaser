// Abre um VS Code isolado (perfil e extensões em pasta temporária, outras extensões desligadas) e roda out/test/suite.js lá dentro.
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTests } from '@vscode/test-electron';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const scratch = mkdtempSync(join(tmpdir(), 'dbaser-vscode-'));
const workspace = join(scratch, 'ws');
mkdirSync(workspace);

// Se este processo roda dentro de um VS Code/Claude Code, a variável faria o Code.exe se comportar como Node puro.
delete process.env.ELECTRON_RUN_AS_NODE;

// DBASER_TEST_LOCALE=pt-br abre o VS Code nesse idioma e roda só a suíte de idioma (npm run test:locale)
const locale = process.env.DBASER_TEST_LOCALE;

// DBASER_EXTENSION_PATH=<pasta> roda a suíte contra outra cópia da extensão: a pasta extension/ de um .vsix descompactado confere
// o pacote como ele é instalado (sem as devDependencies em node_modules). A suíte é copiada para <pasta>/out/test/: o VS Code dá
// a cada extensão o seu objeto `vscode`, escolhido pelo caminho do arquivo, e a suíte troca funções dele (showErrorMessage...)
// que a extensão precisa ver.
const extensionPath = process.env.DBASER_EXTENSION_PATH ? resolve(process.env.DBASER_EXTENSION_PATH) : root;
if (extensionPath !== root) {
  console.log('Extensão testada: ' + extensionPath);
  cpSync(join(root, 'out', 'test'), join(extensionPath, 'out', 'test'), { recursive: true });
}

const installed = process.env.VSCODE_EXE ?? join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Microsoft VS Code', 'Code.exe');
// DBASER_VSCODE_VERSION=<versão> baixa e usa essa versão, mesmo com um VS Code instalado (`minimum` = a menor que o package.json aceita).
const wanted = process.env.DBASER_VSCODE_VERSION || undefined;
const version = wanted === 'minimum' ? JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).engines.vscode.replace(/^\D+/, '') : wanted;
// Sem VS Code instalado (runner de CI): o @vscode/test-electron baixa o estável para .vscode-test/ e usa esse.
const vscodeExecutablePath = !version && existsSync(installed) ? installed : undefined;
if (version) console.log('VS Code ' + version + ' (.vscode-test/)');
else if (!vscodeExecutablePath) console.log('VS Code não encontrado em ' + installed + ': baixando o estável (.vscode-test/)');

// Num idioma que não é o inglês o VS Code só troca o idioma se o pacote de idioma estiver instalado no perfil: copia a lista de pacotes do VS Code do usuário
// (só leitura; os caminhos apontam para o pacote já instalado) para o perfil temporário deste teste.
if (locale) {
  const packs = join(process.env.APPDATA ?? '', 'Code', 'languagepacks.json');
  if (existsSync(packs)) {
    mkdirSync(join(scratch, 'user'), { recursive: true });
    copyFileSync(packs, join(scratch, 'user', 'languagepacks.json'));
  } else console.warn('Sem pacote de idioma instalado (' + packs + '): o VS Code vai abrir em inglês e a suíte de idioma vai falhar.');
}

try {
  await runTests({
    vscodeExecutablePath,
    version,
    extensionDevelopmentPath: extensionPath,
    // DBASER_TEST_SUITE=pipeline roda só a suíte do notebook como pipeline (npm run test:pipeline)
    extensionTestsPath: join(extensionPath, 'out', 'test', locale ? 'localeSuite.js' : process.env.DBASER_TEST_SUITE ? `${process.env.DBASER_TEST_SUITE}Suite.js` : 'suite.js'),
    // liga os ganchos de teste da webview do grid; DBASER_TEST_PYTHON escolhe o Python das células (ex.: um venv com pandas)
    extensionTestsEnv: { DBASER_TEST_HOOKS: '1', ...(process.env.DBASER_TEST_PYTHON ? { DBASER_TEST_PYTHON: process.env.DBASER_TEST_PYTHON } : {}) },
    launchArgs: [
      workspace,
      '--user-data-dir', join(scratch, 'user'),
      '--extensions-dir', join(scratch, 'ext'),
      '--disable-extensions',
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes',
      ...(locale ? ['--locale=' + locale] : []),
      // DBASER_VSCODE_ARGS: argumentos a mais para o VS Code (no Docker em Linux: --no-sandbox, o sandbox do Chrome não roda lá)
      ...(process.env.DBASER_VSCODE_ARGS ?? '').split(/\s+/).filter(Boolean),
    ],
  });
  console.log('Integração OK');
} catch (e) {
  console.error('Integração FALHOU:', e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  // no Windows um processo do VS Code que acabou de fechar ainda pode segurar um arquivo do perfil por um instante (EPERM): tenta de
  // novo e, se não der, só avisa — os testes já terminaram e o resultado acima é o que vale
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } catch (e) {
    console.warn('Não deu para apagar a pasta temporária ' + scratch + ': ' + (e instanceof Error ? e.message : e));
  }
}
