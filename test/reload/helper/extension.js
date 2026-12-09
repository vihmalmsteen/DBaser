// Extensão auxiliar do teste de recarregar a janela (ver run.mjs). Carregada ao lado do DBaser, como janela de DESENVOLVIMENTO
// de extensão (a mesma do F5), onde o VS Code não faz backup de arquivos não salvos (hot exit). Três fases, decididas por
// marcadores no disco (a janela recarrega, o VS Code é morto e reaberto: só o disco sobrevive):
//   1. (nenhum marcador) abre consultas sem nome, digita e manda "Reload Window";
//   2. (fase1.json)      janela recarregada: espera a restauração e escreve resultado-recarga.json;
//   3. (fase2.json)      VS Code fechado e aberto de novo (as abas nem existem mais): resultado-reabrir.json.
const vscode = require('vscode');
const fs = require('node:fs');
const path = require('node:path');

const dir = process.env.DBASER_RELOAD_DIR;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lf = (t) => t.replace(/\r\n/g, '\n');
const trace = (msg) => fs.appendFileSync(path.join(dir, 'rastro.log'), `${new Date().toISOString()} ${msg}\n`);
const finish = (name, result) => fs.writeFileSync(path.join(dir, name), JSON.stringify(result, null, 2));

/** O que a pessoa digita (acento, aspas, quebra de linha e comentário: o que mais costuma se estragar). */
const SQL1 = "select * from users\nwhere nome = 'José' and id > 10;\n-- rascunho ainda sem salvar";
const SQL2 = 'select 2; -- segunda consulta, em segundo plano';
const NOTE = 'anotação qualquer, texto puro, sem conexão';

async function main() {
  const m1 = path.join(dir, 'fase1.json');
  const m2 = path.join(dir, 'fase2.json');
  const phase = !fs.existsSync(m1) ? 1 : !fs.existsSync(m2) ? 2 : 3;
  const ext = vscode.extensions.getExtension('local.dbaser');
  const api = await ext.activate();
  trace(`fase ${phase}: início`);

  if (phase === 1) {
    const conn = await api.manager.add({ name: 'memória', kind: 'duckdb', options: { path: ':memory:' } });
    await vscode.commands.executeCommand('dbaser.newQuery', { type: 'connection', config: conn });
    const editor = vscode.window.activeTextEditor;
    await editor.edit((b) => b.insert(new vscode.Position(0, 0), SQL1));
    // uma 2ª consulta sem nome, deixada em segundo plano (aba que o VS Code só carrega quando a pessoa clica nela)
    const second = await vscode.workspace.openTextDocument({ language: 'sql', content: SQL2 });
    await vscode.window.showTextDocument(second, { preview: false });
    // e um texto puro que não é consulta (o DBaser não deve mexer nele)
    const note = await vscode.workspace.openTextDocument({ language: 'plaintext', content: NOTE });
    await vscode.window.showTextDocument(note, { preview: false });
    await vscode.window.showTextDocument(editor.document, { preview: false });
    await sleep(2500); // dá tempo de qualquer cópia ir para o disco
    fs.writeFileSync(m1, JSON.stringify({ first: editor.document.uri.toString(), second: second.uri.toString(), note: note.uri.toString(), connectionId: conn.id }));
    trace('fase 1: recarregando a janela');
    // a recarga mata este host no meio do comando (a promessa é cancelada): não é erro
    vscode.commands.executeCommand('workbench.action.reloadWindow').then(undefined, () => undefined);
    return;
  }

  const before = JSON.parse(fs.readFileSync(m1, 'utf8'));
  const tabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).flatMap((t) => (t.input instanceof vscode.TabInputText && t.input.uri.scheme === 'untitled' ? [t.input.uri] : []));
  const snapshot = async () => {
    const seen = new Map();
    for (const u of tabs()) seen.set(u.toString(), await vscode.workspace.openTextDocument(u));
    for (const d of vscode.workspace.textDocuments) if (d.uri.scheme === 'untitled') seen.set(d.uri.toString(), d);
    return [...seen.values()].map((d) => ({ uri: d.uri.toString(), languageId: d.languageId, text: lf(d.getText()), connection: api.bindingOf(d) ?? null }));
  };
  let docs = [];
  for (let i = 0; i < 100; i++) {
    docs = await snapshot();
    if (docs.some((d) => d.text === SQL1) && docs.some((d) => d.text === SQL2)) break;
    await sleep(250);
  }
  await sleep(1500); // se houver uma 2ª restauração atrasada (duplicada), dá tempo de aparecer
  docs = await snapshot();
  const withText = (t) => docs.filter((d) => d.text === t);
  const first = withText(SQL1);
  const result = {
    fase: phase === 2 ? 'recarregar a janela' : 'fechar e abrir o VS Code',
    guardado: Object.fromEntries(Object.entries(api.unsaved.snapshot()).map(([u, e]) => [u, { ...e, text: e.text.slice(0, 40) }])),
    docs,
    antes: before,
    primeira: { copias: first.length, ligadaAConexao: first.length === 1 && first[0].connection === before.connectionId, linguagem: first[0]?.languageId },
    segunda: { copias: withText(SQL2).length },
    anotacao: { copias: withText(NOTE).length },
  };
  result.ok = result.primeira.copias === 1 && result.primeira.ligadaAConexao && result.segunda.copias === 1;
  trace(`fase ${phase}: resultado ${result.ok ? 'OK' : 'FALHOU'}`);
  if (phase === 2) fs.writeFileSync(m2, '{}');
  finish(phase === 2 ? 'resultado-recarga.json' : 'resultado-reabrir.json', result);
}

exports.activate = function activate() {
  main().catch((e) => {
    trace('erro: ' + (e && e.stack ? e.stack : e));
    finish('resultado-erro.json', { ok: false, erro: String(e && e.stack ? e.stack : e) });
  });
};
