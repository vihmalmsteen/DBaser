// O Leaflet (mapas) e a leitura dos contornos em TopoJSON. O esbuild.mjs empacota em out/vendor/leaflet.js, e o renderizador só o carrega
// quando o primeiro mapa aparece.
import * as L from 'leaflet/dist/leaflet-src.esm.js';
import css from 'leaflet/dist/leaflet.css';

export { feature, merge, mesh } from 'topojson-client';
export { L, css };
