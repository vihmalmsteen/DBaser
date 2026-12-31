// Pacote da extensão: os SDKs grandes (DuckDB, Databricks) não vão em node_modules; viram arquivos próprios em out/vendor/,
// carregados sob demanda (ver esbuild.mjs). Confere que o bundle aponta para esses arquivos, que eles carregam com as partes
// nativas que ficam em node_modules, que o package.json leva essas partes em `dependencies` e que o pacote fica abaixo do
// limite de arquivos .js a partir do qual o vsce avisa "you should bundle your extension". Roda depois do build (npm test).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Script } from 'node:vm';

const root = join(__dirname, '..');
const read = (file: string) => readFileSync(join(root, file), 'utf8');
const pkg = JSON.parse(read('package.json')) as { dependencies: Record<string, string> };
const vendor = join(root, 'out', 'vendor');

describe('out/vendor', () => {
  it('o bundle carrega os SDKs de out/vendor, não de node_modules', () => {
    const ext = read('out/extension.js');
    assert.match(ext, /require\("\.\/vendor\/duckdb-node-api\.js"\)/);
    assert.match(ext, /require\("\.\/vendor\/databricks-sql\.js"\)/);
    assert.doesNotMatch(ext, /require\("@duckdb\/node-api"\)|require\("@databricks\/sql"\)/);
    // o punycode embutido do Node, chamado de fora de node_modules, escreve o aviso DEP0040 no log do host
    assert.doesNotMatch(read('out/vendor/databricks-sql.js'), /require\("(node:)?punycode"\)/);
  });

  it('MCP: o SDK fica em out/vendor/mcp-sdk.js (carregado só quando o servidor sobe) e tem o que o servidor usa', () => {
    const ext = read('out/extension.js');
    assert.match(ext, /require\("\.\/vendor\/mcp-sdk\.js"\)/);
    assert.doesNotMatch(ext, /require\("@modelcontextprotocol\/sdk/);
    const sdk = require(join(vendor, 'mcp-sdk.js')) as Record<string, unknown>;
    for (const name of ['Server', 'StreamableHTTPServerTransport', 'CallToolRequestSchema', 'ListToolsRequestSchema']) assert.ok(sdk[name], name);
  });

  it('gráficos: o ECharts fica em out/vendor/echarts.js, que a saída do notebook só busca quando há um gráfico para desenhar', async () => {
    const renderer = read('out/notebookRenderer.js');
    assert.match(renderer, /new URL\(`\.\/vendor\/\$\{name\}\.js`, ?import\.meta\.url\)/);
    assert.ok(renderer.length < 500_000, `o renderizador tem ${renderer.length} bytes: uma biblioteca entrou nele?`);
    const lib = read('out/vendor/echarts.js');
    assert.deepEqual([lib, renderer, read('out/dashboard.js')].map((code) => code.includes('__ec_inner_')), [true, false, false], 'um nome interno do ECharts: só no arquivo dele');
    assert.ok(lib.length > 300_000 && lib.length < 900_000, `echarts.js tem ${lib.length} bytes: só as partes usadas deviam entrar`);
    assert.match(read('out/third-party-notices.txt'), /Apache ECharts/i);
  });

  it('as bibliotecas das páginas servem como estão dentro de um HTML (um painel exportado): scripts comuns, que se registram, com as licenças à parte', () => {
    const notices = JSON.parse(read('out/vendor/notices.json')) as Record<string, string[]>;
    const licenses: Record<string, RegExp> = { echarts: /zrender@[\s\S]*Apache License/, leaflet: /leaflet@[\s\S]*topojson-client@/, atlas: /IBGE[\s\S]*Natural Earth/, cities: /IBGE/ };
    for (const [name, license] of Object.entries(licenses)) {
      const code = read(`out/vendor/${name}.js`);
      assert.doesNotMatch(code, /<\/script|<!--/i, name);
      assert.doesNotThrow(() => new Script(code), `${name}: um módulo não compila como script`);
      assert.ok(code.trimEnd().endsWith(`(globalThis.dbaserVendor??={}).${name}=dbaserLib;`), code.slice(-90));
      assert.match(notices[name]!.join('\n'), license);
    }
    assert.doesNotMatch(read('out/dashboard.js'), /<\/script|<!--/i);
  });

  it('mapas: o Leaflet e os contornos ficam em arquivos próprios, os municípios separados do resto, com os créditos nos avisos', () => {
    const renderer = read('out/notebookRenderer.js');
    assert.doesNotMatch(renderer, /leaflet-zoom-animated/, 'o Leaflet não entra no renderizador');
    const size = (f: string) => read(`out/vendor/${f}.js`).length;
    assert.ok(size('leaflet') > 100_000 && size('leaflet') < 250_000, `leaflet.js tem ${size('leaflet')} bytes`);
    assert.ok(size('atlas') < 1_300_000 && size('cities') < 2_800_000, `atlas ${size('atlas')}, cities ${size('cities')}`);
    const notices = read('out/third-party-notices.txt');
    for (const text of [/^leaflet@/m, /^topojson-client@/m, /IBGE \(CC BY 4\.0\)[\s\S]*creativecommons\.org\/licenses\/by\/4\.0[\s\S]*simplified/, /Natural Earth/]) assert.match(notices, text);
  });

  it('DuckDB: a API de out/vendor roda uma consulta com o binário de node_modules', async () => {
    const duck = require(join(vendor, 'duckdb-node-api.js')) as typeof import('@duckdb/node-api');
    const instance = await duck.DuckDBInstance.create(':memory:');
    const conn = await instance.connect();
    try {
      const reader = await conn.runAndReadAll("SELECT 42 AS n, 'ok' AS s");
      assert.deepEqual(reader.getRowObjects(), [{ n: 42, s: 'ok' }]);
    } finally {
      conn.closeSync();
      instance.closeSync();
    }
  });

  it('Databricks: o SDK de out/vendor cria o cliente, e o lz4-napi que ele pede resolve para node_modules e funciona', () => {
    const sdk = require(join(vendor, 'databricks-sql.js')) as { DBSQLClient: new () => object };
    assert.equal(typeof sdk.DBSQLClient, 'function');
    assert.ok(new sdk.DBSQLClient());
    // o mesmo caminho que o require('lz4-napi') de dentro de out/vendor/databricks-sql.js percorre
    const lz4 = require(require.resolve('lz4-napi', { paths: [vendor] })) as {
      compressSync(data: Buffer): Buffer;
      uncompressSync(data: Buffer): Buffer;
    };
    const data = Buffer.from('DBaser '.repeat(100));
    assert.deepEqual(lz4.uncompressSync(lz4.compressSync(data)), data);
  });
});

describe('package.json', () => {
  it('dependencies = só o que fica em node_modules (nativo, ou o ssh2)', () => {
    assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['@duckdb/node-bindings', 'lz4-napi', 'ssh2']);
  });

  it('@duckdb/node-bindings na versão exata que a @duckdb/node-api pede (atualizar as duas juntas)', () => {
    const api = JSON.parse(read('node_modules/@duckdb/node-api/package.json')) as { dependencies: Record<string, string> };
    assert.equal(pkg.dependencies['@duckdb/node-bindings'], api.dependencies['@duckdb/node-bindings']);
  });

  it('o SDK do Databricks usa o mesmo lz4-napi das dependencies (sem cópia aninhada de outra versão)', () => {
    const fromSdk = require.resolve('lz4-napi', { paths: [join(root, 'node_modules', '@databricks', 'sql')] });
    assert.equal(fromSdk, require.resolve('lz4-napi', { paths: [root] }));
  });
});

describe('vsce ls', () => {
  it('o pacote tem até 100 arquivos .js (acima disso o vsce avisa "you should bundle your extension")', () => {
    const out = execFileSync(process.execPath, [join(root, 'node_modules', '@vscode', 'vsce', 'vsce'), 'ls'], { cwd: root, encoding: 'utf8' });
    const files = out.split(/\r?\n/).filter(Boolean);
    const js = files.filter((f) => /\.(c|m)?js$/i.test(f));
    assert.ok(js.length <= 100, `${js.length} arquivos .js no pacote`);
    assert.ok(files.includes('out/vendor/databricks-sql.js') && files.includes('out/vendor/duckdb-node-api.js'));
    assert.ok(files.includes('out/vendor/mcp-sdk.js'));
    assert.ok(files.includes('out/vendor/notices.json') && files.includes('out/vendor/echarts.js') && files.includes('media/chart.css') && files.includes('media/chartlogic.js') && files.includes('media/pivotlogic.js'));
    for (const f of ['leaflet', 'atlas', 'cities']) assert.ok(files.includes(`out/vendor/${f}.js`), f);
    // só o que é da extensão (python/ = o kernel que as células Python do pipeline executam): nada de .venv, notas pessoais
    // (*.kanban.md), saídas de testes manuais ou pacotes antigos
    const top = [...new Set(files.map((f) => f.replace(/\/.*$/, '/')))].sort();
    assert.deepEqual(top, ['CHANGELOG.md', 'LICENSE.txt', 'README.md', 'README.pt-BR.md', 'l10n/', 'media/', 'node_modules/', 'out/', 'package.json', 'package.nls.json', 'package.nls.pt-br.json', 'python/']);
    assert.ok(files.includes('out/third-party-notices.txt'));
    // nada dos SDKs embutidos sobra em node_modules; o kernel nativo do Databricks (não usado) também não vai
    assert.deepEqual(files.filter((f) => /^node_modules\/(@databricks|@duckdb\/node-api\/|apache-arrow|lodash)/.test(f)), []);
    // os binários nativos da plataforma em que o pacote é montado (Windows aqui; Linux no build de scripts/linux/Dockerfile)
    const native = { win32: { duck: 'win32-x64', lz4: 'win32-x64-msvc' }, linux: { duck: 'linux-x64', lz4: 'linux-x64-gnu' } }[process.platform as 'win32' | 'linux'];
    if (native && process.arch === 'x64') {
      assert.ok(files.some((f) => f.startsWith(`node_modules/@duckdb/node-bindings-${native.duck}/`)), `falta o DuckDB de ${native.duck}`);
      assert.ok(files.some((f) => f.startsWith(`node_modules/@antoniomuso/lz4-napi-${native.lz4}/`)), `falta o lz4 de ${native.lz4}`);
    }
    assert.ok(files.some((f) => f.startsWith('node_modules/lz4-napi/')));
    // os opcionais do ssh2 que o npm instala em Linux só como fonte (sem compilar não servem): não vão no pacote, fora os LICENSE
    // (o .vscodeignore mantém todo LICENSE de node_modules, e no vsce essa regra ganha da exclusão)
    assert.deepEqual(files.filter((f) => /^node_modules\/(cpu-features|buildcheck)\//.test(f) && !/(^|\/)LICENSE[^/]*$/.test(f)), []);
  });
});
