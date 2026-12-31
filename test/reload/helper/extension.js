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

/** O id da extensão vem do package.json do DBaser (o publisher mudou de `local` e pode mudar de novo). */
function dbaserId() {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'package.json'), 'utf8'));
  return `${pkg.publisher}.${pkg.name}`;
}

async function main() {
  const ext = vscode.extensions.getExtension(dbaserId());
  if (!ext) throw new Error(`extensão ${dbaserId()} não encontrada`);
  const api = await ext.activate();
  if (process.env.DBASER_RELOAD_SCENARIO === 'panels') return panels(api);
  const m1 = path.join(dir, 'fase1.json');
  const m2 = path.join(dir, 'fase2.json');
  const phase = !fs.existsSync(m1) ? 1 : !fs.existsSync(m2) ? 2 : 3;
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

/**
 * Cenário "abas" (DBASER_RELOAD_SCENARIO=panels): abas de webview do DBaser voltam ao reabrir. Antes não havia WebviewPanelSerializer e o
 * VS Code deixava o grupo do editor VAZIO no lugar do diagrama ER (GIF do usuário em 2026-12-10). Três fases:
 *   1. (nenhum marcador) diagrama ER, aba de dados filtrada e formulário de conexão, cada um num grupo; FECHA o VS Code (quit, como a pessoa);
 *   2. (abas1.json)      VS Code aberto de novo: as três voltam com o conteúdo, nenhum grupo vazio; manda recarregar a janela;
 *   3. (abas2.json)      janela recarregada: confere de novo.
 */
async function panels(api) {
  const m1 = path.join(dir, 'abas1.json');
  const m2 = path.join(dir, 'abas2.json');
  const phase = !fs.existsSync(m1) ? 1 : !fs.existsSync(m2) ? 2 : 3;
  trace(`abas, fase ${phase}: início`);

  const place = (s) => s.tables.filter((t) => t.name === 'cliente').map((t) => [t.x, t.y].join()).join();
  // o comando volta antes de o grupo novo ser o ativo: sem esperar, com a máquina ocupada a aba seguinte abria no grupo anterior
  const newGroup = async () => {
    const n = vscode.window.tabGroups.all.length;
    await vscode.commands.executeCommand('workbench.action.newGroupRight');
    for (let i = 0; i < 100 && !(vscode.window.tabGroups.all.length > n && vscode.window.tabGroups.activeTabGroup.tabs.length === 0); i++) await sleep(50);
  };
  if (phase === 1) {
    const conn = await api.manager.add({ name: 'abas', kind: 'sqlite', options: { path: path.join(dir, 'abas.sqlite') } });
    for (const sql of [
      'CREATE TABLE cliente(id INTEGER PRIMARY KEY, nome TEXT)',
      'CREATE TABLE pedido(id INTEGER PRIMARY KEY, cliente_id INTEGER REFERENCES cliente(id), total NUMERIC)',
      "INSERT INTO cliente VALUES (1, 'Ana'), (2, 'Beto')",
      'INSERT INTO pedido VALUES (1, 1, 10), (2, 2, 20), (3, 1, 30)',
    ]) await api.runSql(conn.id, sql);
    const erd = api.erd.open(conn.id, undefined);
    await erd.settled();
    // logo depois das consultas (o histórico ainda está sendo gravado): a tabela arrastada e a largura do painel não podem se perder
    await erd.test({ op: 'side-width', width: 240 });
    const es = await erd.test({ op: 'drag', name: 'cliente', dx: 37, dy: 21 });
    await newGroup();
    const tab = await api.tableTabs.open(conn.id, { kind: 'table', path: ['pedido'] }, { filter: 'cliente_id = 1' });
    const ts = await tab.settled();
    await newGroup();
    api.forms.openEdit(api.manager.get(conn.id));
    await sleep(3000); // as páginas guardam o estado (setState) e o VS Code o recebe
    fs.writeFileSync(m1, JSON.stringify({ connectionId: conn.id, antes: { tabelas: es.tables.length, cliente: place(es), linhas: ts.rows, grupos: vscode.window.tabGroups.all.length } }));
    trace('abas, fase 1: fechando o VS Code');
    vscode.commands.executeCommand('workbench.action.quit').then(undefined, () => undefined);
    return;
  }

  const before = JSON.parse(fs.readFileSync(m1, 'utf8'));
  const until = async (what, fn, ms = 45_000) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > end) throw new Error(`não voltou: ${what}`);
      await sleep(200);
    }
  };
  const result = { fase: phase === 2 ? 'fechar e abrir o VS Code' : 'recarregar a janela', antes: before };
  try {
    const erd = await until('diagrama ER', () => api.erd.list().find((p) => p.connectionId === before.connectionId));
    const es = await erd.settled();
    result.diagrama = { tabelas: es.tables ? es.tables.length : null, relacoes: es.relations, titulo: erd.panel.title, nota: es.note || '', cliente: es.tables ? place(es) : null };
    result.diagrama.painel = es.side.chosen; // a escolhida: com três grupos lado a lado não cabe inteira
    const tab = await until('aba de dados', () => api.tableTabs.list().find((t) => t.connectionId === before.connectionId));
    const ts = await tab.settled();
    result.aba = { tabela: tab.ref.path.join('.'), filtro: ts.filter, linhas: ts.rows, titulo: tab.panel.title };
    const form = await until('formulário de conexão', () => api.forms.list().find((f) => f.editing && f.editing.id === before.connectionId));
    result.formulario = { titulo: form.panel.title };
    result.grupos = vscode.window.tabGroups.all.map((g) => g.tabs.map((t) => t.label));
    result.ok =
      result.diagrama.tabelas === 2 &&
      result.diagrama.relacoes === 1 &&
      result.diagrama.cliente === before.antes.cliente &&
      result.diagrama.painel === 240 &&
      result.aba.filtro === 'cliente_id = 1' &&
      result.aba.linhas === 2 &&
      result.grupos.length === 3 &&
      result.grupos.every((g) => g.length === 1);
  } catch (e) {
    result.ok = false;
    result.erro = String(e && e.stack ? e.stack : e);
    result.grupos = vscode.window.tabGroups.all.map((g) => g.tabs.map((t) => t.label));
  }
  trace(`abas, fase ${phase}: resultado ${result.ok ? 'OK' : 'FALHOU'}`);
  if (phase === 3) {
    finish('abas-recarga.json', result);
    return;
  }
  fs.writeFileSync(m2, '{}');
  finish('abas-reabrir.json', result);
  if (result.ok) vscode.commands.executeCommand('workbench.action.reloadWindow').then(undefined, () => undefined);
}

exports.activate = function activate() {
  main().catch((e) => {
    trace('erro: ' + (e && e.stack ? e.stack : e));
    finish('resultado-erro.json', { ok: false, erro: String(e && e.stack ? e.stack : e) });
  });
};
