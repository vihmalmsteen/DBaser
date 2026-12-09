"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// test/integration/reload.ts
var reload_exports = {};
__export(reload_exports, {
  run: () => run
});
module.exports = __toCommonJS(reload_exports);
var import_strict = __toESM(require("node:assert/strict"));
var import_node_fs = require("node:fs");
var import_node_path = require("node:path");
var vscode = __toESM(require("vscode"));
var sleep = (ms) => new Promise((r) => setTimeout(r, ms));
var lf = (t) => t.replace(/\r\n/g, "\n");
var SQL = "select * from users\nwhere nome = 'Jos\xE9' and id > 10;\n-- rascunho ainda sem salvar";
async function run() {
  const dir = process.env.DBASER_RELOAD_DIR;
  import_strict.default.ok(dir, "DBASER_RELOAD_DIR n\xE3o definido");
  const marker = (0, import_node_path.join)(dir, "fase1.json");
  const trace = (msg) => (0, import_node_fs.appendFileSync)((0, import_node_path.join)(dir, "rastro.log"), `${(/* @__PURE__ */ new Date()).toISOString()} pid ${process.pid} ${msg}
`);
  trace((0, import_node_fs.existsSync)(marker) ? "fase 2: janela recarregada" : "fase 1: in\xEDcio");
  const report = (data) => (0, import_node_fs.writeFileSync)((0, import_node_path.join)(dir, "resultado.json"), JSON.stringify(data, null, 2));
  const ext = vscode.extensions.getExtension("local.dbaser");
  import_strict.default.ok(ext, "extens\xE3o local.dbaser n\xE3o encontrada");
  const api = await ext.activate();
  if (!(0, import_node_fs.existsSync)(marker)) {
    const conn = await api.manager.add({ name: "mem\xF3ria", kind: "duckdb", options: { path: ":memory:" } });
    await vscode.commands.executeCommand("dbaser.newQuery", { type: "connection", config: conn });
    const editor = vscode.window.activeTextEditor;
    import_strict.default.equal(editor.document.uri.scheme, "untitled");
    await editor.edit((b) => b.insert(new vscode.Position(0, 0), SQL));
    import_strict.default.equal(lf(editor.document.getText()), SQL);
    const second = await vscode.workspace.openTextDocument({ language: "sql", content: "select 2; -- segunda aba" });
    await vscode.window.showTextDocument(second, { preview: false });
    await vscode.window.showTextDocument(editor.document, { preview: false });
    await sleep(1500);
    (0, import_node_fs.writeFileSync)(marker, JSON.stringify({ uri: editor.document.uri.toString(), second: second.uri.toString(), connectionId: conn.id }));
    trace("fase 1: pedindo para recarregar a janela");
    void vscode.commands.executeCommand("workbench.action.reloadWindow");
    await sleep(6e4);
    throw new Error("a janela n\xE3o recarregou");
  }
  const before = JSON.parse((0, import_node_fs.readFileSync)(marker, "utf8"));
  const untitledTabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).flatMap((t) => t.input instanceof vscode.TabInputText && t.input.uri.scheme === "untitled" ? [t.input.uri] : []);
  const texts = async () => {
    const out = {};
    for (const u of untitledTabs()) out[u.toString()] = (await vscode.workspace.openTextDocument(u)).getText();
    return out;
  };
  let seen = {};
  for (let i = 0; i < 80; i++) {
    seen = await texts();
    if (lf(seen[before.uri] ?? "") === SQL && Object.values(seen).map(lf).includes("select 2; -- segunda aba")) break;
    await sleep(250);
  }
  const first = lf((await vscode.workspace.openTextDocument(vscode.Uri.parse(before.uri))).getText());
  const docs = vscode.workspace.textDocuments.filter((d) => d.uri.scheme === "untitled");
  report({ antes: before, abasSemNome: untitledTabs().map(String), textos: seen, primeira: first, documentos: docs.map((d) => [d.uri.toString(), d.languageId, d.getText().length]) });
  import_strict.default.equal(first, SQL, `o texto da consulta sem nome se perdeu na recarga (voltou ${JSON.stringify(first)})`);
  import_strict.default.ok(Object.values(seen).map(lf).includes("select 2; -- segunda aba"), "a consulta em segundo plano se perdeu na recarga");
  const status = vscode.window.activeTextEditor;
  import_strict.default.ok(status, "sem editor ativo depois da recarga");
  console.log("  \u2714 recarregar a janela: as consultas sem nome voltam com o texto");
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  run
});
//# sourceMappingURL=reload.js.map
