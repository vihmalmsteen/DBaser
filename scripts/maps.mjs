// Gera os contornos e os nomes dos mapas dos notebooks: renderer/maps/atlas.json (países, estados do Brasil e todos os nomes) e
// renderer/maps/cities.json (contornos dos municípios). Os arquivos gerados ficam no repositório: isto só roda para atualizá-los
// (município novo, por exemplo). Os testes de test/maps.unit.ts conferem o resultado.
//
//   node scripts/maps.mjs [pasta]      `pasta` guarda o que foi baixado, para não baixar de novo
//
// De onde vem:
//   países: Natural Earth 1:50m (domínio público)
//   estados e municípios: Malha Municipal Digital e localidades do IBGE (CC BY 4.0), com os contornos simplificados aqui
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { quantize } from 'topojson-client';
import { topology } from 'topojson-server';
import { filterAttached, presimplify, simplify } from 'topojson-simplify';

const require = createRequire(import.meta.url);
const { keyOf } = require('../media/maplogic.js');
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'renderer', 'maps');
const cache = process.argv[2];

const IBGE = 'https://servicodados.ibge.gov.br/api';
const SOURCES = {
  'countries.geojson': 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_50m_admin_0_countries.geojson',
  'states.json': `${IBGE}/v3/malhas/paises/BR?intrarregiao=UF&qualidade=intermediaria&formato=application/json`,
  'cities.json': `${IBGE}/v4/malhas/paises/BR?intrarregiao=municipio&qualidade=intermediaria&formato=application/json`,
  'names.json': `${IBGE}/v1/localidades/municipios?view=nivelado`,
};
const CAPITALS = [1100205, 1200401, 1302603, 1400100, 1501402, 1600303, 1721000, 2111300, 2211001, 2304400, 2408102, 2507507, 2611606, 2704302, 2800308, 2927408, 3106200, 3205309, 3304557, 3550308, 4106902, 4205407, 4314902, 5002704, 5103403, 5208707, 5300108];

// Nomes que aparecem nos dados e que nem o Natural Earth nem o Intl trazem.
const ALIASES = {
  US: ['EUA', 'EE. UU.', 'EEUU', 'United States of America', 'Estados Unidos da América', 'Estados Unidos de América', 'America'], GB: ['UK', 'Great Britain', 'Grã-Bretanha', 'United Kingdom of Great Britain and Northern Ireland'],
  NL: ['Holanda', 'Holland', 'The Netherlands', 'Países Baixos'], KR: ['South Korea', 'Coreia do Sul', 'Republic of Korea', 'Korea, Republic of', 'Korea (Republic of)'],
  KP: ['North Korea', 'Coreia do Norte', "Korea, Democratic People's Republic of", "Democratic People's Republic of Korea"], RU: ['Russian Federation', 'Federação Russa', 'Rússia'],
  CZ: ['Czech Republic', 'Czechia', 'República Tcheca', 'Tchéquia', 'República Checa'], TR: ['Turkey', 'Türkiye', 'Turquia'], CI: ['Ivory Coast', "Côte d'Ivoire", 'Costa do Marfim'],
  MM: ['Burma', 'Myanmar', 'Birmânia'], SZ: ['Swaziland', 'Eswatini', 'Suazilândia'], MK: ['Macedonia', 'Macedônia', 'Macedônia do Norte'], VN: ['Viet Nam', 'Vietnam', 'Vietnã'],
  IR: ['Iran, Islamic Republic of', 'Iran (Islamic Republic of)', 'Irã', 'Irão'], BO: ['Bolivia, Plurinational State of', 'Bolivia (Plurinational State of)'], VE: ['Venezuela, Bolivarian Republic of', 'Venezuela (Bolivarian Republic of)'],
  TZ: ['Tanzania, United Republic of', 'United Republic of Tanzania', 'Tanzânia'], SY: ['Syrian Arab Republic', 'Síria'], LA: ["Lao People's Democratic Republic", 'Laos'], MD: ['Republic of Moldova', 'Moldova, Republic of', 'Moldávia', 'Moldova'],
  BN: ['Brunei Darussalam'], CV: ['Cabo Verde', 'Cape Verde'], TL: ['Timor-Leste', 'East Timor', 'Timor Leste'], PS: ['Palestine', 'Palestina', 'Palestine, State of', 'State of Palestine'], CD: ['Congo, The Democratic Republic of the', 'Democratic Republic of the Congo', 'DR Congo', 'DRC', 'República Democrática do Congo', 'Congo (Kinshasa)'],
  CG: ['Congo', 'Republic of the Congo', 'República do Congo', 'Congo (Brazzaville)'], TW: ['Taiwan', 'Taiwan, Province of China'], HK: ['Hong Kong'], MO: ['Macau', 'Macao'], VA: ['Vatican', 'Vatican City', 'Vaticano', 'Holy See'], FM: ['Micronesia', 'Micronesia, Federated States of'],
  AE: ['UAE', 'United Arab Emirates', 'Emirados Árabes', 'Emirados Árabes Unidos'], BA: ['Bosnia', 'Bósnia', 'Bósnia e Herzegovina', 'Bosnia & Herzegovina'], SA: ['Arábia Saudita'], ZA: ['África do Sul', 'South Africa'], BR: ['Brasil', 'Brazil'], KZ: ['Cazaquistão'], KE: ['Quênia'], PL: ['Polônia', 'Polónia'], RO: ['Romênia'], SI: ['Eslovênia'], EE: ['Estônia'], LV: ['Letônia'], MC: ['Mônaco'], AM: ['Armênia'], ID: ['Indonésia'], MG: ['Madagáscar', 'Madagascar'],
};

async function read(name) {
  const file = cache && join(cache, name);
  if (file && existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  console.log('baixando', name);
  const res = await fetch(SOURCES[name]);
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  const text = await res.text();
  if (file) { mkdirSync(cache, { recursive: true }); writeFileSync(file, text); }
  return JSON.parse(text);
}

const points = (topo) => topo.arcs.reduce((n, a) => n + a.length, 0);
/** Só o que o desenho usa: o tipo, os arcos e o id de cada contorno. */
const slim = (g, id) => ({ type: g.type, arcs: g.arcs, id });

/** Tira os pontos que não mudam o contorno a olho nu (`area`, em graus²), sem abrir frestas: a divisa é uma linha só para os dois lados. */
function reduce(topo, area, steps) {
  const ready = presimplify(topo);
  return quantize(simplify(ready, area, filterAttached(ready)), steps);
}

const [countries, states, cities, names] = await Promise.all(['countries.geojson', 'states.json', 'cities.json', 'names.json'].map(read));

// ---- países: o código ISO de cada um; territórios sem código próprio ficam só com o nome ----
const intl = ['en', 'pt-BR', 'pt-PT', 'es'].map((l) => new Intl.DisplayNames([l], { type: 'region', fallback: 'none' }));
const known = (v) => (typeof v === 'string' && v !== '-99' ? v : '');
const list = [];
const features = countries.features.map((f) => {
  const p = f.properties;
  const own = p.ISO_A2_EH !== '-99' && !list.some((c) => c.a2 === p.ISO_A2_EH) && !(p.ISO_A2_EH === 'AU' && p.NAME !== 'Australia');
  const a2 = own ? p.ISO_A2_EH : '';
  const texts = [p.NAME, p.NAME_LONG, p.FORMAL_EN, p.NAME_ALT, p.NAME_CIAWF, p.NAME_EN, p.NAME_PT, p.NAME_ES, p.BRK_NAME, ...(a2 ? intl.map((n) => n.of(a2)) : []), ...(ALIASES[a2] ?? [])];
  list.push({ id: a2 || p.ADM0_A3, a2, a3: a2 === 'XK' ? 'XKX' : own ? known(p.ISO_A3_EH) : '', n3: own ? known(p.ISO_N3_EH) : '', name: p.NAME_LONG, keys: [...new Set(texts.filter((x) => known(x)).map(keyOf))].filter((k) => k.length > 1) });
  return { type: 'Feature', id: a2 || p.ADM0_A3, properties: {}, geometry: f.geometry };
});
// um nome que vale para dois lugares não identifica nenhum, a não ser que seja o nome próprio de um deles
const owners = new Map();
for (const c of list) for (const k of c.keys) owners.set(k, [...(owners.get(k) ?? []), c]);
for (const [k, all] of owners) {
  if (all.length < 2) continue;
  const main = all.filter((c) => keyOf(c.name) === k || (ALIASES[c.a2] ?? []).some((a) => keyOf(a) === k));
  for (const c of all) if (main.length !== 1 || c !== main[0]) c.keys = c.keys.filter((x) => x !== k);
  console.log(`nome repetido "${k}": ${all.map((c) => c.id).join(', ')} → ${main.length === 1 ? main[0].id : 'nenhum'}`);
}
const world = topology({ countries: { type: 'FeatureCollection', features } }, 1e5);
world.objects.countries.geometries = world.objects.countries.geometries.map((g) => slim(g, g.id));

// ---- estados e municípios ----
const codeOf = (g) => Number(g.properties.codarea);
const stateList = Object.values(states.objects)[0].geometries;
const ufs = [...new Map(names.map((n) => [n['UF-id'], [n['UF-id'], n['UF-sigla'], n['UF-nome'], CAPITALS.find((c) => Math.floor(c / 1e5) === n['UF-id'])]])).values()].sort((a, b) => a[0] - b[0]);
const cityNames = Object.fromEntries(ufs.map(([uf]) => [uf, names.filter((n) => n['UF-id'] === uf).map((n) => [n['municipio-id'], n['municipio-nome']]).sort((a, b) => a[0] - b[0])]));
const smallStates = { ...states, objects: { states: { type: 'GeometryCollection', geometries: stateList.map((g) => slim(g, codeOf(g))) } } };
delete smallStates.bbox;

const cityList = Object.values(cities.objects)[0].geometries;
const byState = Object.fromEntries(ufs.map(([uf]) => [uf, { type: 'GeometryCollection', geometries: cityList.filter((g) => Math.floor(codeOf(g) / 1e5) === uf).map((g) => slim(g, codeOf(g))) }]));
const smallCities = reduce({ ...cities, objects: byState }, 5e-5, 1e5);
delete smallCities.bbox;

mkdirSync(OUT, { recursive: true });
const save = (name, data) => {
  const text = JSON.stringify(data);
  writeFileSync(join(OUT, name), text + '\n');
  console.log(`${name}: ${(text.length / 1024).toFixed(0)} KB, ${(gzipSync(text).length / 1024).toFixed(0)} KB comprimido`);
};
console.log(`pontos: países ${points(world)}, estados ${points(smallStates)}, municípios ${points(cities)} → ${points(smallCities)}`);
save('atlas.json', { world, states: smallStates, countries: list, ufs, cities: cityNames });
save('cities.json', smallCities);
