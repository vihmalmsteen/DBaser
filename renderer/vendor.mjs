// As bibliotecas grandes (scripts/webVendor.mjs), carregadas na primeira vez que alguém precisa. Num painel exportado (src/core/dashboardExport.ts)
// elas já vêm dentro do arquivo, e `only` diz que não há de onde buscar outra.
export async function vendor(name) {
  const have = (globalThis.dbaserVendor ??= {});
  if (have[name]) return have[name];
  if (have.only) throw new Error(name);
  await import(new URL(`./vendor/${name}.js`, import.meta.url).href);
  return have[name];
}
