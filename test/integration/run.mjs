// Abre um VS Code isolado (perfil e extensões em pasta temporária, outras extensões desligadas) e roda out/test/suite.js lá dentro.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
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

const installed = process.env.VSCODE_EXE ?? join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Microsoft VS Code', 'Code.exe');
// Sem VS Code instalado (runner de CI): o @vscode/test-electron baixa o estável para .vscode-test/ e usa esse.
const vscodeExecutablePath = existsSync(installed) ? installed : undefined;
if (!vscodeExecutablePath) console.log('VS Code não encontrado em ' + installed + ': baixando o estável (.vscode-test/)');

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
    extensionDevelopmentPath: root,
    extensionTestsPath: join(root, 'out', 'test', locale ? 'localeSuite.js' : 'suite.js'),
    extensionTestsEnv: { DBASER_TEST_HOOKS: '1' }, // liga os ganchos de teste da webview do grid
    launchArgs: [
      workspace,
      '--user-data-dir', join(scratch, 'user'),
      '--extensions-dir', join(scratch, 'ext'),
      '--disable-extensions',
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes',
      ...(locale ? ['--locale=' + locale] : []),
    ],
  });
  console.log('Integração OK');
} catch (e) {
  console.error('Integração FALHOU:', e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
