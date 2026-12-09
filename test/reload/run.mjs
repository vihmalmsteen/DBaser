// Consultas sem nome (untitled) numa janela de DESENVOLVIMENTO de extensão (a do F5): o texto tem que voltar depois de
//   1. recarregar a janela (Developer: Reload Window), e
//   2. fechar o VS Code e abrir de novo (as abas nem existem mais).
// O VS Code não faz backup de arquivos não salvos (hot exit) nessas janelas, então sem a cópia do próprio DBaser o texto se perde.
// Abre um VS Code isolado com o DBaser + a extensão auxiliar de test/reload/helper (ela digita, manda recarregar e confere);
// este script só espera os resultados e encerra o VS Code (que, com arquivos não salvos, ficaria perguntando se quer salvar).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const helper = join(root, 'test', 'reload', 'helper');
const scratch = mkdtempSync(join(tmpdir(), 'dbaser-reload-'));
const workspace = join(scratch, 'ws');
const shared = join(scratch, 'estado');
mkdirSync(workspace);
mkdirSync(shared);

const env = { ...process.env, DBASER_RELOAD_DIR: shared };
delete env.ELECTRON_RUN_AS_NODE; // se rodar dentro de um VS Code/Claude Code, o Code.exe viraria Node puro
const code = process.env.VSCODE_EXE ?? join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Microsoft VS Code', 'Code.exe');
if (!existsSync(code)) {
  console.log(`  ↷ teste de recarregar a janela pulado: VS Code não encontrado em ${code} (defina VSCODE_EXE)`);
  process.exit(0);
}

const launch = () =>
  spawn(
    code,
    [
      workspace,
      '--user-data-dir', join(scratch, 'user'),
      '--extensions-dir', join(scratch, 'ext'),
      '--disable-extensions',
      `--extensionDevelopmentPath=${root}`,
      `--extensionDevelopmentPath=${helper}`,
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes',
    ],
    { env, stdio: 'ignore' },
  );
const kill = async (child) => {
  if (child.pid) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 2000));
};
/** Espera um dos arquivos de resultado aparecer (o de erro também vale) e devolve o que ele diz. */
async function result(...names) {
  const deadline = Date.now() + 120_000;
  for (;;) {
    for (const name of names) {
      const file = join(shared, name);
      if (existsSync(file)) {
        await new Promise((r) => setTimeout(r, 300)); // o arquivo pode estar sendo escrito
        return JSON.parse(readFileSync(file, 'utf8'));
      }
    }
    if (Date.now() > deadline) return { ok: false, erro: `nenhum resultado em 120 s (${names.join(', ')})` };
    await new Promise((r) => setTimeout(r, 500));
  }
}
const show = (r) =>
  JSON.stringify({ guardado: r.guardado, primeira: r.primeira, segunda: r.segunda, anotacao: r.anotacao, erro: r.erro, docs: r.docs?.map((d) => ({ ...d, text: d.text.slice(0, 40) })) }, null, 2);

let ok = false;
try {
  // 1ª abertura: digita e recarrega a janela; a janela recarregada confere
  let child = launch();
  const reload = await result('resultado-recarga.json', 'resultado-erro.json');
  await kill(child);
  console.log(`${reload.ok ? '✔' : '✖'} recarregar a janela: as consultas sem nome voltam com o texto, a conexão e sem duplicar`);
  if (!reload.ok) console.log(show(reload));
  // 2ª abertura: o VS Code morreu (sem fechar nada) e abre de novo: não há abas, o DBaser reabre as consultas
  let again = { ok: false, erro: 'não rodou (a recarga falhou)' };
  if (reload.ok) {
    child = launch();
    again = await result('resultado-reabrir.json', 'resultado-erro.json');
    await kill(child);
    console.log(`${again.ok ? '✔' : '✖'} fechar e abrir o VS Code: as consultas sem nome são reabertas com o texto e a conexão`);
    if (!again.ok) console.log(show(again));
  }
  ok = reload.ok === true && again.ok === true;
  console.log(ok ? 'Recarregar OK' : 'Recarregar FALHOU');
} finally {
  const trace = join(shared, 'rastro.log');
  if (!ok && existsSync(trace)) console.log('--- rastro ---\n' + readFileSync(trace, 'utf8'));
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = ok ? 0 : 1;
