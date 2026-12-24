// Os contornos dos países e dos estados do Brasil e os nomes de todos os lugares (gerados por scripts/maps.mjs), como texto: quem usa faz o
// JSON.parse. O esbuild.mjs empacota em out/vendor/atlas.js, carregado com o primeiro mapa.
export { default } from './maps/atlas.json';
