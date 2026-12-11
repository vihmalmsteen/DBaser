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

// test/integration/localeSuite.ts
var localeSuite_exports = {};
__export(localeSuite_exports, {
  run: () => run
});
module.exports = __toCommonJS(localeSuite_exports);
var import_strict = __toESM(require("node:assert/strict"));
var vscode = __toESM(require("vscode"));

// package.json
var package_default = {
  name: "dbaser",
  displayName: "DBaser - Database Client",
  description: "%description%",
  version: "0.1.2",
  publisher: "vitor-malmsteen",
  license: "MIT",
  repository: {
    type: "git",
    url: "https://github.com/vihmalmsteen/DBaser.git"
  },
  bugs: {
    url: "https://github.com/vihmalmsteen/DBaser/issues"
  },
  homepage: "https://github.com/vihmalmsteen/DBaser#readme",
  keywords: [
    "database",
    "database client",
    "sql",
    "postgres",
    "postgresql",
    "mysql",
    "mariadb",
    "sql server",
    "mssql",
    "sqlite",
    "duckdb",
    "redis",
    "mongodb",
    "databricks",
    "parquet",
    "csv",
    "excel",
    "notebook",
    "er diagram",
    "query",
    "data editor",
    "dump"
  ],
  categories: [
    "Other",
    "Data Science",
    "Notebooks"
  ],
  icon: "media/icon.png",
  galleryBanner: {
    color: "#0f2a43",
    theme: "dark"
  },
  preview: true,
  engines: {
    vscode: "^1.149.0"
  },
  main: "./out/extension.js",
  scripts: {
    build: "node scripts/i18n.mjs merge && node esbuild.mjs",
    watch: "node esbuild.mjs --watch",
    typecheck: "tsc --noEmit",
    test: "node scripts/i18n.mjs merge && node esbuild.mjs && tsx test/i18n.unit.ts && tsx test/scratch.unit.ts && tsx test/status.unit.ts && tsx test/connectionUrl.unit.ts && tsx test/envDiscovery.unit.ts && tsx test/connectionDraft.unit.ts && tsx test/browse.unit.ts && tsx test/rowlimit.unit.ts && tsx test/selectSource.unit.ts && tsx test/resultEdit.unit.ts && tsx test/panelState.unit.ts && tsx test/smoke.ts && tsx test/table.unit.ts && tsx test/gridlogic.unit.ts && tsx test/gridview.unit.ts && tsx test/export.unit.ts && tsx test/rowformats.unit.ts && tsx test/history.unit.ts && tsx test/xlsx.unit.ts && tsx test/completion.unit.ts && tsx test/explain.unit.ts && tsx test/compare.unit.ts && tsx test/tunnel.unit.ts && tsx test/notebook.unit.ts && tsx test/erd.unit.ts && tsx test/erdExport.unit.ts && tsx test/compound.unit.ts && tsx test/scopes.ts && tsx test/nosql.unit.ts && tsx test/records.unit.ts && tsx test/dump.ts && tsx test/databricks.ts",
    "test:integration": "node esbuild.mjs --tests && node test/integration/run.mjs",
    "test:reload": "node esbuild.mjs && node test/reload/run.mjs",
    "test:browser": "tsx test/browser/grid.ts && tsx test/browser/peek.ts && tsx test/browser/form.ts && tsx test/browser/locale.ts && tsx test/browser/notebookRenderer.ts && tsx test/browser/runState.ts && tsx test/browser/mount.ts && tsx test/browser/resultEdit.ts",
    "test:db": "docker compose -f test/docker/compose.yml up -d --wait && tsx test/databases.ts && tsx test/tables.ts && tsx test/resultEdit.ts && tsx test/explain.ts && tsx test/erd.ts && tsx test/ddl.ts && tsx test/browse.ts && tsx test/tunnel.ts && tsx test/scopes.ts && tsx test/dump.ts && tsx test/nosql.ts && tsx test/records.ts",
    "test:db:down": "docker compose -f test/docker/compose.yml down",
    docs: "node scripts/docs.mjs",
    "docs:check": "node scripts/docs.mjs --check && node scripts/links.mjs",
    i18n: "node scripts/i18n.mjs merge && node scripts/i18n.mjs check --warnings",
    "i18n:residual": "node scripts/i18n.mjs residual",
    "test:locale": "node scripts/i18n.mjs merge && node esbuild.mjs --tests && node test/integration/runLocale.mjs",
    "vscode:prepublish": "npm run build",
    "package:win32-x64": "vsce package --target win32-x64",
    "package:check": "vsce ls --tree"
  },
  activationEvents: [
    "onLanguage:sql",
    "onNotebook:dbaser-notebook",
    "onWebviewPanel:dbaser.erd",
    "onWebviewPanel:dbaser.table",
    "onWebviewPanel:dbaser.connection",
    "onStartupFinished"
  ],
  contributes: {
    viewsContainers: {
      activitybar: [
        {
          id: "dbaser",
          title: "DBaser",
          icon: "media/icon.svg"
        }
      ],
      panel: [
        {
          id: "dbaserPanel",
          title: "DBaser",
          icon: "media/icon.svg"
        }
      ]
    },
    views: {
      dbaser: [
        {
          id: "dbaser.connections",
          name: "%view.connections.name%"
        }
      ],
      dbaserPanel: [
        {
          type: "webview",
          id: "dbaser.results",
          name: "%view.results.name%"
        }
      ]
    },
    viewsWelcome: [
      {
        view: "dbaser.connections",
        contents: "%welcome.connections%",
        when: "!dbaser.hasConnections"
      }
    ],
    commands: [
      {
        command: "dbaser.addConnection",
        title: "%command.addConnection.title%",
        category: "DBaser",
        icon: "$(add)"
      },
      {
        command: "dbaser.refresh",
        title: "%command.refresh.title%",
        category: "DBaser",
        icon: "$(refresh)"
      },
      {
        command: "dbaser.editConnection",
        title: "%command.editConnection.title%",
        category: "DBaser",
        icon: "$(edit)"
      },
      {
        command: "dbaser.copyConnectionString",
        title: "%command.copyConnectionString.title%",
        category: "DBaser",
        icon: "$(link)"
      },
      {
        command: "dbaser.discoverConnections",
        title: "%command.discoverConnections.title%",
        category: "DBaser",
        icon: "$(search-fuzzy)"
      },
      {
        command: "dbaser.removeConnection",
        title: "%command.removeConnection.title%",
        category: "DBaser"
      },
      {
        command: "dbaser.connect",
        title: "%command.connect.title%",
        category: "DBaser",
        icon: "$(plug)"
      },
      {
        command: "dbaser.disconnect",
        title: "%command.disconnect.title%",
        category: "DBaser",
        icon: "$(debug-disconnect)"
      },
      {
        command: "dbaser.newQuery",
        title: "%command.newQuery.title%",
        category: "DBaser",
        icon: "$(new-file)"
      },
      {
        command: "dbaser.selectConnection",
        title: "%command.selectConnection.title%",
        category: "DBaser",
        icon: "$(database)"
      },
      {
        command: "dbaser.runQuery",
        title: "%command.runQuery.title%",
        category: "DBaser",
        icon: "$(play)"
      },
      {
        command: "dbaser.explainQuery",
        title: "%command.explainQuery.title%",
        category: "DBaser",
        icon: "$(graph)"
      },
      {
        command: "dbaser.explainAnalyze",
        title: "%command.explainAnalyze.title%",
        category: "DBaser"
      },
      {
        command: "dbaser.cancelQuery",
        title: "%command.cancelQuery.title%",
        category: "DBaser",
        icon: "$(debug-stop)"
      },
      {
        command: "dbaser.openTable",
        title: "%command.openTable.title%",
        category: "DBaser",
        icon: "$(table)"
      },
      {
        command: "dbaser.previewTable",
        title: "%command.previewTable.title%",
        category: "DBaser",
        icon: "$(table)"
      },
      {
        command: "dbaser.showDefinition",
        title: "%command.showDefinition.title%",
        category: "DBaser",
        icon: "$(file-code)"
      },
      {
        command: "dbaser.copyName",
        title: "%command.copyName.title%",
        category: "DBaser"
      },
      {
        command: "dbaser.exportResults",
        title: "%command.exportResults.title%",
        category: "DBaser",
        icon: "$(export)"
      },
      {
        command: "dbaser.showHistory",
        title: "%command.showHistory.title%",
        category: "DBaser",
        icon: "$(history)"
      },
      {
        command: "dbaser.forgetSshHosts",
        title: "%command.forgetSshHosts.title%",
        category: "DBaser"
      },
      {
        command: "dbaser.compareSelect",
        title: "%command.compareSelect.title%",
        category: "DBaser"
      },
      {
        command: "dbaser.compareWith",
        title: "%command.compareWith.title%",
        category: "DBaser"
      },
      {
        command: "dbaser.compareClear",
        title: "%command.compareClear.title%",
        category: "DBaser"
      },
      {
        command: "dbaser.newNotebook",
        title: "%command.newNotebook.title%",
        category: "DBaser",
        icon: "$(notebook)"
      },
      {
        command: "dbaser.openDiagram",
        title: "%command.openDiagram.title%",
        category: "DBaser",
        icon: "$(type-hierarchy)"
      },
      {
        command: "dbaser.dump",
        title: "%command.dump.title%",
        category: "DBaser",
        icon: "$(cloud-download)"
      },
      {
        command: "dbaser.clearHistory",
        title: "%command.clearHistory.title%",
        category: "DBaser"
      }
    ],
    menus: {
      "view/title": [
        {
          command: "dbaser.addConnection",
          when: "view == dbaser.connections",
          group: "navigation@1"
        },
        {
          command: "dbaser.refresh",
          when: "view == dbaser.connections",
          group: "navigation@2"
        },
        {
          command: "dbaser.exportResults",
          when: "view == dbaser.results",
          group: "navigation"
        },
        {
          command: "dbaser.showHistory",
          when: "view == dbaser.connections",
          group: "navigation@3"
        },
        {
          command: "dbaser.discoverConnections",
          when: "view == dbaser.connections",
          group: "navigation@4"
        }
      ],
      "view/item/context": [
        {
          command: "dbaser.connect",
          when: "view == dbaser.connections && viewItem =~ /^connection(\\.erd)?\\.off$/",
          group: "inline@0"
        },
        {
          command: "dbaser.disconnect",
          when: "view == dbaser.connections && viewItem =~ /^connection(\\.erd)?\\.(on|busy)$/",
          group: "inline@0"
        },
        {
          command: "dbaser.newQuery",
          when: "view == dbaser.connections && viewItem =~ /^(connection(\\.erd)?\\.(on|off|busy)|database\\.scope(\\.erd)?)$/",
          group: "inline@1"
        },
        {
          command: "dbaser.editConnection",
          when: "view == dbaser.connections && viewItem =~ /^connection(\\.erd)?\\.(on|off|busy)$/",
          group: "1_conn@0"
        },
        {
          command: "dbaser.newNotebook",
          when: "view == dbaser.connections && viewItem =~ /^(connection(\\.erd)?\\.(on|off|busy)|database\\.scope(\\.erd)?)$/",
          group: "1_conn@3"
        },
        {
          command: "dbaser.disconnect",
          when: "view == dbaser.connections && viewItem =~ /^connection(\\.erd)?\\.(on|busy)$/",
          group: "1_conn@1"
        },
        {
          command: "dbaser.connect",
          when: "view == dbaser.connections && viewItem =~ /^connection(\\.erd)?\\.off$/",
          group: "1_conn@1"
        },
        {
          command: "dbaser.removeConnection",
          when: "view == dbaser.connections && viewItem =~ /^connection(\\.erd)?\\.(on|off|busy)$/",
          group: "1_conn@2"
        },
        {
          command: "dbaser.openTable",
          when: "view == dbaser.connections && viewItem =~ /^(table|view|collection|key)\\.data$/",
          group: "inline"
        },
        {
          command: "dbaser.previewTable",
          when: "view == dbaser.connections && viewItem =~ /^(table|view|collection|key)$/",
          group: "inline"
        },
        {
          command: "dbaser.openTable",
          when: "view == dbaser.connections && viewItem =~ /^(table|view|collection|key)\\.data$/",
          group: "0_data@0"
        },
        {
          command: "dbaser.openDiagram",
          when: "view == dbaser.connections && viewItem =~ /\\.erd(\\.(on|off|busy))?$/",
          group: "0_data@2"
        },
        {
          command: "dbaser.openDiagram",
          when: "view == dbaser.connections && viewItem =~ /^(database|schema)(\\.scope)?\\.erd$/",
          group: "inline"
        },
        {
          command: "dbaser.compareSelect",
          when: "view == dbaser.connections && viewItem =~ /^(table|view).data$/",
          group: "2_compare@0"
        },
        {
          command: "dbaser.compareWith",
          when: "view == dbaser.connections && viewItem =~ /^(table|view).data$/ && dbaser.compareSelected",
          group: "2_compare@1"
        },
        {
          command: "dbaser.previewTable",
          when: "view == dbaser.connections && viewItem =~ /^(table|view|collection|key)(.data)?$/",
          group: "0_data@1"
        },
        {
          command: "dbaser.copyName",
          when: "view == dbaser.connections && viewItem =~ /^(table|view|column|schema|database|collection|key|folder|procedure|function|sequence|type|trigger|event|server)(\\.data|\\.scope)?(\\.erd)?$/",
          group: "9_copy"
        },
        {
          command: "dbaser.showDefinition",
          when: "view == dbaser.connections && viewItem =~ /^(procedure|function|trigger|sequence|type|event|server)$/",
          group: "inline"
        },
        {
          command: "dbaser.showDefinition",
          when: "view == dbaser.connections && viewItem =~ /^(view|procedure|function|trigger|sequence|type|event|server)(\\.data)?$/",
          group: "0_data@3"
        },
        {
          command: "dbaser.copyConnectionString",
          when: "view == dbaser.connections && viewItem =~ /^connection(\\.erd)?\\.(on|off|busy)$/",
          group: "2_share@0"
        },
        {
          command: "dbaser.dump",
          when: "view == dbaser.connections && viewItem =~ /\\.erd(\\.(on|off|busy))?$/",
          group: "0_data@3"
        }
      ],
      "editor/title": [
        {
          command: "dbaser.runQuery",
          when: "dbaser.isQueryEditor",
          group: "navigation@1"
        },
        {
          command: "dbaser.selectConnection",
          when: "dbaser.isQueryEditor",
          group: "navigation@2"
        },
        {
          command: "dbaser.explainQuery",
          when: "dbaser.isQueryEditor",
          group: "navigation@4"
        },
        {
          command: "dbaser.showHistory",
          when: "dbaser.isQueryEditor",
          group: "navigation@3"
        }
      ],
      "editor/context": [
        {
          command: "dbaser.runQuery",
          when: "dbaser.isQueryEditor",
          group: "dbaser@1"
        },
        {
          command: "dbaser.explainQuery",
          when: "dbaser.isQueryEditor",
          group: "dbaser@2"
        },
        {
          command: "dbaser.explainAnalyze",
          when: "dbaser.isQueryEditor",
          group: "dbaser@3"
        }
      ],
      commandPalette: [
        {
          command: "dbaser.editConnection",
          when: "false"
        },
        {
          command: "dbaser.removeConnection",
          when: "false"
        },
        {
          command: "dbaser.connect",
          when: "false"
        },
        {
          command: "dbaser.disconnect",
          when: "false"
        },
        {
          command: "dbaser.openTable",
          when: "false"
        },
        {
          command: "dbaser.previewTable",
          when: "false"
        },
        {
          command: "dbaser.copyName",
          when: "false"
        },
        {
          command: "dbaser.compareSelect",
          when: "false"
        },
        {
          command: "dbaser.compareWith",
          when: "false"
        },
        {
          command: "dbaser.compareClear",
          when: "dbaser.compareSelected"
        },
        {
          command: "dbaser.runQuery",
          when: "dbaser.isQueryEditor"
        },
        {
          command: "dbaser.explainQuery",
          when: "dbaser.isQueryEditor"
        },
        {
          command: "dbaser.explainAnalyze",
          when: "dbaser.isQueryEditor"
        },
        {
          command: "dbaser.selectConnection",
          when: "dbaser.isQueryEditor"
        },
        {
          command: "dbaser.showDefinition",
          when: "false"
        },
        {
          command: "dbaser.copyConnectionString",
          when: "false"
        },
        {
          command: "dbaser.dump",
          when: "false"
        }
      ]
    },
    keybindings: [
      {
        command: "dbaser.runQuery",
        key: "ctrl+enter",
        mac: "cmd+enter",
        when: "editorTextFocus && dbaser.isQueryEditor"
      }
    ],
    configuration: {
      title: "DBaser",
      properties: {
        "dbaser.maxRows": {
          type: "number",
          default: 200,
          minimum: 0,
          description: "%config.maxRows.description%"
        },
        "dbaser.previewRows": {
          type: "number",
          default: 200,
          minimum: 0,
          description: "%config.previewRows.description%"
        },
        "dbaser.allRowsLimit": {
          type: "number",
          default: 1e8,
          minimum: 1,
          description: "%config.allRowsLimit.description%"
        },
        "dbaser.notebookRows": {
          type: "number",
          default: 200,
          minimum: 1,
          description: "%config.notebookRows.description%"
        },
        "dbaser.ddl.triggers": {
          type: "boolean",
          default: true,
          description: "%config.ddl.triggers.description%"
        },
        "dbaser.ddl.permissions": {
          type: "boolean",
          default: true,
          description: "%config.ddl.permissions.description%"
        },
        "dbaser.erdMaxTables": {
          type: "number",
          default: 300,
          minimum: 1,
          description: "%config.erdMaxTables.description%"
        },
        "dbaser.compareMaxRows": {
          type: "number",
          default: 2e5,
          minimum: 1,
          description: "%config.compareMaxRows.description%"
        },
        "dbaser.exportMaxRows": {
          type: "number",
          default: 1e6,
          minimum: 1,
          description: "%config.exportMaxRows.description%"
        },
        "dbaser.csv.delimiter": {
          type: "string",
          default: ",",
          enum: [
            ",",
            ";",
            "	"
          ],
          enumDescriptions: [
            "%config.csv.delimiter.enum.0%",
            "%config.csv.delimiter.enum.1%",
            "%config.csv.delimiter.enum.2%"
          ],
          description: "%config.csv.delimiter.description%"
        },
        "dbaser.csv.bom": {
          type: "boolean",
          default: false,
          description: "%config.csv.bom.description%"
        },
        "dbaser.zebraRows": {
          type: "boolean",
          default: false,
          description: "%config.zebraRows.description%"
        },
        "dbaser.keepUnsavedQueries": {
          type: "boolean",
          default: true,
          description: "%config.keepUnsavedQueries.description%"
        },
        "dbaser.historyLimit": {
          type: "number",
          default: 500,
          minimum: 1,
          description: "%config.historyLimit.description%"
        }
      }
    },
    notebookRenderer: [
      {
        id: "dbaser-result-renderer",
        displayName: "%notebook.rendererName%",
        entrypoint: "./out/notebookRenderer.js",
        mimeTypes: [
          "application/x-dbaser-result"
        ],
        requiresMessaging: "always"
      }
    ],
    notebooks: [
      {
        type: "dbaser-notebook",
        displayName: "%notebook.displayName%",
        selector: [
          {
            filenamePattern: "*.dbnb"
          }
        ]
      }
    ],
    languages: [
      {
        id: "dbaser-redis",
        aliases: [
          "Redis (DBaser)"
        ],
        extensions: [
          ".redis"
        ],
        configuration: "./media/redis-language.json"
      }
    ]
  },
  l10n: "./l10n",
  dependencies: {
    "@databricks/sql": "^2.4.0",
    "@duckdb/node-api": "^2.0.1-r.1",
    ssh2: "^1.17.0"
  },
  devDependencies: {
    "@types/node": "^24.19.4",
    "@types/pg": "^8.23.1",
    "@types/pg-cursor": "^2.7.2",
    "@types/ssh2": "^1.15.6",
    "@types/vscode": "^1.95.0",
    "@vscode/test-electron": "^3.1.0",
    "@vscode/vsce": "^4.1.1",
    acorn: "^8.19.0",
    esbuild: "^0.28.2",
    ioredis: "^6.1.1",
    mongodb: "^7.10.0",
    mysql2: "^3.26.1",
    pg: "^8.23.1",
    "pg-cursor": "^2.22.1",
    "playwright-core": "^1.65.2",
    tedious: "^20.4.3",
    tsx: "^4.23.15",
    typescript: "^7.0.2"
  }
};

// test/integration/localeSuite.ts
var step = (msg) => console.log(`  \u2714 ${msg}`);
async function run() {
  const id = `${package_default.publisher}.${package_default.name}`;
  const ext = vscode.extensions.getExtension(id);
  import_strict.default.ok(ext, `extens\xE3o ${id} n\xE3o encontrada`);
  const api = await ext.activate();
  import_strict.default.equal(vscode.env.language, "pt-br", "o VS Code abriu em pt-br");
  const bundle = vscode.l10n.bundle;
  import_strict.default.ok(bundle && Object.keys(bundle).length > 0, "o VS Code carregou l10n/bundle.l10n.pt-br.json");
  import_strict.default.equal(bundle["Required."], "Obrigat\xF3rio.");
  step(`o VS Code abriu em pt-br e carregou o cat\xE1logo do host (${Object.keys(bundle).length} textos)`);
  const panel = api.forms.openNew();
  await panel.handle({ type: "save", kind: "postgres", name: "x", values: { host: "", port: "abc", user: "postgres" } });
  const errors = panel.sent.filter((m2) => m2.type === "errors").at(-1).errors;
  import_strict.default.deepEqual([errors.host, errors.port], ["Obrigat\xF3rio.", "Digite um n\xFAmero inteiro."]);
  step("mensagens da extens\xE3o saem em portugu\xEAs (valida\xE7\xE3o do formul\xE1rio de conex\xE3o)");
  const html = panel.panel.webview.html;
  import_strict.default.match(html, /<html lang="pt-br">/);
  const m = /window\.__I18N = (\{.*?\});<\/script>/s.exec(html);
  import_strict.default.ok(m, "o HTML da p\xE1gina tem window.__I18N");
  const data = JSON.parse(m[1]);
  import_strict.default.equal(data.locale, "pt-br");
  import_strict.default.ok(Object.keys(data.catalog).length > 10, `cat\xE1logo das p\xE1ginas carregado (${Object.keys(data.catalog).length} textos)`);
  import_strict.default.match(html, /i18n\.js/);
  step(`a p\xE1gina do formul\xE1rio recebe o idioma e o cat\xE1logo dela (${Object.keys(data.catalog).length} textos)`);
  panel.panel.dispose();
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  run
});
//# sourceMappingURL=localeSuite.js.map
