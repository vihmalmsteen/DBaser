// As bibliotecas grandes das páginas (gráficos, mapas e contornos): cada uma num arquivo de out/vendor/, carregado só quando preciso por
// renderer/vendor.mjs. O arquivo é um script que se registra em `globalThis.dbaserVendor`, e não um módulo com `export`: assim o mesmo arquivo
// serve ao `import()` das páginas do VS Code e, como está, dentro do HTML de um painel exportado (que abre sem servidor nem internet).
export const WEB_VENDOR = ['echarts', 'leaflet', 'atlas', 'cities'];

/** As opções do esbuild de uma delas (esbuild.mjs e os testes de navegador). */
export const webVendor = (name) => ({
  entryPoints: [`renderer/${name}.mjs`], outfile: `out/vendor/${name}.js`, bundle: true, minify: true, format: 'iife', globalName: 'dbaserLib', footer: { js: `(globalThis.dbaserVendor??={}).${name}=dbaserLib;` },
  platform: 'browser', target: 'es2022', legalComments: 'none', loader: { '.css': 'text', '.json': 'text' },
});
