import esbuild from 'esbuild';

const watch = process.argv.includes('--watch');
const withTests = process.argv.includes('--tests');

const common = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  sourcemap: true,
  // `vscode` vem do host; o DuckDB é nativo (.node) e precisa ficar em node_modules.
  external: [
    'vscode',
    '@duckdb/*',
    // SDK grande, com dependências nativas opcionais: carregado de node_modules na 1ª conexão Databricks.
    '@databricks/*',
    // SSH (túnel): dependências nativas opcionais, carregado de node_modules na 1ª conexão com túnel.
    'ssh2', 'cpu-features',
    // Dependências opcionais do driver do MongoDB (o driver as carrega em try/catch quando existem).
    'kerberos', '@mongodb-js/zstd', 'snappy', 'socks', 'aws4', 'gcp-metadata', 'mongodb-client-encryption', '@aws-sdk/credential-providers',
  ],
  logLevel: 'info',
};

const builds = [
  { entryPoints: ['src/extension/extension.ts'], outfile: 'out/extension.js', ...common },
  // Processo filho do SQLite (node:sqlite é síncrono; ver src/drivers/sqlite.ts).
  { entryPoints: ['src/drivers/sqliteWorker.ts'], outfile: 'out/sqliteWorker.js', ...common },
  // Renderizador das saídas de notebook (roda no iframe do notebook: ESM de navegador; o CSS da grade entra como texto).
  { entryPoints: ['renderer/index.mjs'], outfile: 'out/notebookRenderer.js', bundle: true, format: 'esm', platform: 'browser', target: 'es2022', loader: { '.css': 'text' }, logLevel: 'info' },
];
if (withTests) {
  builds.push({ entryPoints: ['test/integration/suite.ts'], outfile: 'out/test/suite.js', ...common });
  builds.push({ entryPoints: ['test/integration/localeSuite.ts'], outfile: 'out/test/localeSuite.js', ...common });
}

const contexts = await Promise.all(builds.map((b) => esbuild.context(b)));
if (watch) {
  await Promise.all(contexts.map((c) => c.watch()));
} else {
  await Promise.all(contexts.map((c) => c.rebuild()));
  await Promise.all(contexts.map((c) => c.dispose()));
}
