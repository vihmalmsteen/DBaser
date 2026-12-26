import esbuild from 'esbuild';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { WEB_VENDOR, webVendor } from './scripts/webVendor.mjs';

const watch = process.argv.includes('--watch');
const withTests = process.argv.includes('--tests');

// SDKs grandes que a extensão só carrega na 1ª conexão do tipo: cada um vira um arquivo próprio em out/vendor/ (fora do bundle
// principal, para não pesar a ativação) e o `require('<pacote>')` do código passa a apontar para esse arquivo. Assim o pacote
// da extensão não leva os milhares de arquivos de node_modules deles (o vsce avisa acima de 100 arquivos .js). O que é nativo
// (.node) não entra no arquivo: fica em node_modules, e por isso está em `dependencies` no package.json.
const VENDOR = {
  // DuckDB: a API em JS vai no arquivo; o binário (@duckdb/node-bindings + o pacote da plataforma) fica em node_modules.
  '@duckdb/node-api': { file: 'duckdb-node-api.js', external: ['@duckdb/node-bindings'] },
  // Databricks: o lz4-napi (nativo; descomprime resultados) fica em node_modules. O "kernel" nativo do SDK só é carregado com a
  // opção interna `useKernel`, que o DBaser não liga: não vai no pacote. O `punycode` embutido do Node (pedido pelo node-fetch)
  // vira o pacote `punycode/`, de mesma API: fora de node_modules o do Node gera o aviso DEP0040 no log do host.
  '@databricks/sql': { file: 'databricks-sql.js', external: ['lz4-napi', '@databricks/databricks-sql-kernel-*'], alias: { punycode: 'punycode/' } },
};

// SDK do MCP (src/core/mcpServer.ts): os três módulos que o código pede viram UM arquivo, carregado só quando o servidor MCP sobe
// (a pessoa liga em dbaser.mcp.enabled). É todo JavaScript: nada dele fica em node_modules.
const MCP_SDK = {
  file: 'mcp-sdk.js',
  modules: ['@modelcontextprotocol/sdk/server/index.js', '@modelcontextprotocol/sdk/server/streamableHttp.js', '@modelcontextprotocol/sdk/types.js'],
};
const VENDOR_FILTER = /^(@duckdb\/node-api|@databricks\/sql|@modelcontextprotocol\/sdk\/(server\/index|server\/streamableHttp|types)\.js)$/;
const vendorFile = (path) => (MCP_SDK.modules.includes(path) ? MCP_SDK.file : VENDOR[path].file);

/** `require('<pacote de VENDOR>')` vira `require('<relativo>/vendor/<arquivo>')`, relativo ao arquivo gerado (out/ ou out/test/). */
const vendorRedirect = (outfile) => ({
  name: 'vendor-redirect',
  setup(build) {
    build.onResolve({ filter: VENDOR_FILTER }, (args) => {
      const path = relative(dirname(outfile), join('out', 'vendor', vendorFile(args.path))).replaceAll('\\', '/');
      return { path: path.startsWith('.') ? path : './' + path, external: true };
    });
  },
});

const common = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  sourcemap: true,
  metafile: true,
  external: [
    // `vscode` vem do host.
    'vscode',
    // SSH (túnel): dependências nativas opcionais, carregado de node_modules na 1ª conexão com túnel.
    'ssh2', 'cpu-features',
    // Dependências opcionais do driver do MongoDB (o driver as carrega em try/catch quando existem).
    'kerberos', '@mongodb-js/zstd', 'snappy', 'socks', 'aws4', 'gcp-metadata', 'mongodb-client-encryption', '@aws-sdk/credential-providers',
  ],
  logLevel: 'info',
};
const node = (entry, outfile) => ({ entryPoints: [entry], outfile, ...common, plugins: [vendorRedirect(outfile)] });

// O que vai no pacote da extensão.
const shipped = [
  node('src/extension/extension.ts', 'out/extension.js'),
  // Processo filho do SQLite (node:sqlite é síncrono; ver src/drivers/sqlite.ts).
  node('src/drivers/sqliteWorker.ts', 'out/sqliteWorker.js'),
  // Renderizador das saídas de notebook (roda no iframe do notebook: ESM de navegador; o CSS da grade entra como texto).
  { entryPoints: ['renderer/index.mjs'], outfile: 'out/notebookRenderer.js', bundle: true, format: 'esm', platform: 'browser', target: 'es2022', loader: { '.css': 'text' }, metafile: true, logLevel: 'info' },
  // A página dos painéis (.dbdash): a mesma grade e os mesmos gráficos, num módulo da webview.
  { entryPoints: ['renderer/dashboard.mjs'], outfile: 'out/dashboard.js', bundle: true, minify: true, format: 'esm', platform: 'browser', target: 'es2022', loader: { '.css': 'text' }, metafile: true, logLevel: 'info' },
  // O que o renderizador só carrega (import()) quando precisa: a biblioteca dos gráficos (ECharts) com o primeiro gráfico; a dos mapas
  // (Leaflet) e os contornos dos países e estados com o primeiro mapa; os dos municípios quando um mapa os mostra.
  ...WEB_VENDOR.map((name) => ({ ...webVendor(name), metafile: true, logLevel: 'info' })),
  ...Object.entries(VENDOR).map(([pkg, v]) => ({
    entryPoints: [pkg],
    outfile: 'out/vendor/' + v.file,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: v.external,
    alias: v.alias,
    metafile: true,
    logLevel: 'info',
  })),
  {
    stdin: { contents: MCP_SDK.modules.map((m) => `export * from '${m}';`).join('\n'), resolveDir: '.', sourcefile: 'mcp-sdk.js', loader: 'js' },
    outfile: 'out/vendor/' + MCP_SDK.file,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    metafile: true,
    logLevel: 'info',
  },
];
const tests = withTests
  ? [node('test/integration/suite.ts', 'out/test/suite.js'), node('test/integration/localeSuite.ts', 'out/test/localeSuite.js'), node('test/integration/pipelineSuite.ts', 'out/test/pipelineSuite.js'), node('test/integration/pipelineDataSuite.ts', 'out/test/pipelineDataSuite.js'), node('test/integration/foldersSuite.ts', 'out/test/foldersSuite.js'), node('test/integration/connectionsSuite.ts', 'out/test/connectionsSuite.js'), node('test/integration/filesSuite.ts', 'out/test/filesSuite.js'), node('test/integration/dashboardSuite.ts', 'out/test/dashboardSuite.js')]
  : [];

/** Os avisos de licença de cada pacote que o esbuild embutiu nestes arquivos: `nome@versão` → texto. */
function noticesOf(results) {
  const roots = new Set();
  for (const r of results) {
    for (const input of Object.keys(r.metafile?.inputs ?? {})) {
      const m = input.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//); // o pacote mais interno (node_modules aninhados)
      if (m && existsSync(join(m[1], 'package.json'))) roots.add(m[1]);
    }
  }
  const notices = new Map();
  for (const root of roots) {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const id = `${pkg.name}@${pkg.version}`;
    if (notices.has(id)) continue;
    const license = typeof pkg.license === 'string' ? pkg.license : (pkg.license?.type ?? 'unknown');
    const texts = readdirSync(root)
      .filter((f) => /^(licen[cs]e|copying|notice)/i.test(f))
      .sort()
      // uma pasta de licenças (o echarts traz a do d3 em licenses/): todos os arquivos dela
      .flatMap((f) => (statSync(join(root, f)).isDirectory() ? readdirSync(join(root, f)).sort().map((g) => join(f, g)) : [f]))
      .map((f) => readFileSync(join(root, f), 'utf8').trim());
    const body = texts.length ? texts.join('\n\n') : `No license file in the package; license declared in its package.json: ${license}.`;
    notices.set(id, `${id} (${license})\n\n${body}`);
  }
  return notices;
}

// Os contornos e nomes dos mapas (renderer/maps, gerados por scripts/maps.mjs): são dados, não pacotes.
const IBGE = 'Malha Municipal Digital e localidades, IBGE (CC BY 4.0)\n\nOutlines of the Brazilian states and cities and their names, by Instituto Brasileiro de Geografia e Estatística (IBGE),\nhttps://www.ibge.gov.br/geociencias/organizacao-do-territorio/malhas-territoriais.html, licensed under Creative Commons\nAttribution 4.0 International (https://creativecommons.org/licenses/by/4.0/). Changed: the outlines of the cities were simplified.';
const NATURAL_EARTH = 'Natural Earth, 1:50m admin 0 countries (public domain)\n\nMade with Natural Earth. Free vector and raster map data @ naturalearthdata.com.';

/**
 * Os arquivos gerados embutem código de terceiros sem os LICENSE que esses pacotes trazem em node_modules: junta todos os avisos em
 * out/third-party-notices.txt (vai no pacote da extensão) e, em out/vendor/notices.json, os das bibliotecas das páginas, que um painel exportado
 * leva junto com elas.
 */
function writeNotices(results) {
  const notices = noticesOf(results);
  notices.set('Malha Municipal Digital e localidades (IBGE)', IBGE);
  notices.set('Natural Earth', NATURAL_EARTH);
  const rule = '='.repeat(80);
  const header =
    'Third-party software bundled into the files of out/ by esbuild, with its license notices.\n' +
    'The packages that stay in node_modules (native code) carry their own license files.';
  const entries = [...notices.keys()].sort().map((id) => `${rule}\n${notices.get(id)}\n`);
  writeFileSync('out/third-party-notices.txt', `${header}\n\n${entries.join('\n')}`);
  const own = Object.fromEntries(WEB_VENDOR.map((name) => [name, [...noticesOf(results.filter((r) => `out/vendor/${name}.js` in (r.metafile?.outputs ?? {}))).values()]]));
  own.atlas.push(IBGE, NATURAL_EARTH);
  own.cities.push(IBGE);
  writeFileSync('out/vendor/notices.json', JSON.stringify(own));
}

const contexts = await Promise.all([...shipped, ...tests].map((b) => esbuild.context(b)));
if (watch) {
  await Promise.all(contexts.map((c) => c.watch()));
} else {
  const results = await Promise.all(contexts.map((c) => c.rebuild()));
  await Promise.all(contexts.map((c) => c.dispose()));
  writeNotices(results.slice(0, shipped.length));
}
