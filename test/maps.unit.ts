// Mapas dos notebooks, sem tela: reconhecer lugares e pintar por valor (media/maplogic.js), o preparo dos pontos e das regiões
// (media/chartlogic.js), os contornos que vão no pacote (renderer/maps, gerados por scripts/maps.mjs) e as imagens do fundo de ruas
// (src/core/mapTiles.ts), contra um servidor local: nenhum teste pede nada à internet.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { MapTiles, OSM_TILES, parseTile, tileUrl } from '../src/core/mapTiles';

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const require = createRequire(import.meta.url);
const L = require('../media/chartlogic.js') as Any;
const M = require('../media/maplogic.js') as Any;
const { feature } = require('topojson-client') as { feature: (topology: Any, object: Any) => Any };
const atlas = JSON.parse(readFileSync(new URL('../renderer/maps/atlas.json', import.meta.url), 'utf8')) as Any;
const cities = JSON.parse(readFileSync(new URL('../renderer/maps/cities.json', import.meta.url), 'utf8')) as Any;
const index = M.createIndex(atlas);

const res = (cols: [string, string][], rows: unknown[][], over = {}) => ({ columns: cols.map(([name, type]) => ({ name, type })), rows, truncated: false, ...over });
const prep = (type: string, fields: object, result: object, options = {}) => L.prepare({ id: 'a', type, fields, options }, result);
/** Um mapa de regiões do começo ao fim (o que a tela faz depois de carregar os contornos). */
const regions = (rows: unknown[][], fields: object = { region: 'lugar', value: 'v' }, options = {}, cols: [string, string][] = [['lugar', 'text'], ['uf', 'text'], ['v', 'int']]) => {
  const model = prep('mapRegions', fields, res(cols, rows), options);
  assert.equal(model.ok, true, model.message);
  return M.resolveRegions(model, index);
};
const polygonsOf = (f: Any) => (f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates);

describe('contornos e nomes do pacote', () => {
  it('27 UFs e 5.571 municípios, cada um com nome, contorno de tamanho maior que zero e capital', () => {
    assert.equal(atlas.ufs.length, 27);
    const named = Object.values(atlas.cities).flatMap((l: Any) => l.map(([id]: [number]) => id)).sort();
    const drawn = Object.values(cities.objects).flatMap((o: Any) => o.geometries.map((g: Any) => g.id)).sort();
    assert.equal(named.length, 5571);
    assert.deepEqual(drawn, named);
    assert.deepEqual(atlas.ufs.filter((u: Any) => index.cityAt.get(u[3])?.uf !== u[0]), []);
    for (const o of Object.values(cities.objects) as Any[]) for (const f of feature(cities, o).features) assert.ok(M.mainPart(polygonsOf(f)).area > 0, `contorno vazio: ${f.id}`);
    const stateIds = feature(atlas.states, atlas.states.objects.states).features.map((f: Any) => f.id).sort();
    assert.deepEqual(stateIds, atlas.ufs.map((u: Any) => u[0]));
  });
  it('países: um contorno para cada, códigos ISO sem repetição e nome em inglês, português e espanhol', () => {
    const drawn = feature(atlas.world, atlas.world.objects.countries).features.map((f: Any) => f.id);
    assert.deepEqual([...drawn].sort(), atlas.countries.map((c: Any) => c.id).sort());
    for (const code of ['a2', 'a3', 'n3']) { const all = atlas.countries.map((c: Any) => c[code]).filter(Boolean); assert.equal(new Set(all).size, all.length, code); }
    assert.ok(atlas.countries.filter((c: Any) => c.a2).length > 230);
    for (const [names, id] of [[['Germany', 'Alemanha', 'Alemania', 'DE', 'deu', '276'], 'DE'], [['United States', 'Estados Unidos', 'EUA', 'USA', 'us'], 'US'], [['Coreia do Sul', 'Coréia do Sul', 'Corea del Sur', 'Republic of Korea'], 'KR'], [['France', 'França', 'FR'], 'FR'], [['Norway', 'NO', 'Noruega'], 'NO'], [['Kosovo', 'XK'], 'XK']] as [string[], string][]) {
      assert.deepEqual(names.map((n) => index.country(n)), names.map(() => id));
    }
    assert.deepEqual(['Atlântida', 'xx', '76', ''].map((n) => index.country(n)), [null, null, null, null]);
  });
});

describe('reconhecer lugares', () => {
  it('UF: sigla, nome (com ou sem acento), código do IBGE, "Estado de…", ISO 3166-2 e nome com sigla', () => {
    assert.deepEqual(['SP', 'sp', 'São Paulo', 'SAO PAULO', 35, '35.0', 'Estado de São Paulo', 'BR-SP', 'São Paulo (SP)', 'SP - São Paulo'].map((s) => index.state(s)), Array(10).fill(35));
    assert.deepEqual(['XX', '99', 'Campinas - SP', 'São Paulo - RJ'].map((s) => index.state(s)), [null, null, null, null]);
  });
  it('município: nome, nome com a UF de várias formas, e código de 7 ou 6 dígitos (texto, número ou decimal)', () => {
    for (const s of ['Campinas', 'CAMPINAS', 'Campinas - SP', 'Campinas/SP', 'Campinas (SP)', 'SP - Campinas', 'Campinas, São Paulo', 3509502, '350950', '3509502.0']) assert.deepEqual(index.city(s), { id: 3509502 }, String(s));
    assert.deepEqual([index.city('Embu-Guaçu'), index.city("Santa Bárbara d'Oeste"), index.city('SANTA BARBARA D OESTE')], [{ id: 3515103 }, { id: 3545803 }, { id: 3545803 }]);
    assert.deepEqual([index.city('Campinas', 33), index.city('Campinas - RJ'), index.city(3509502, 33), index.city('9999999')], [null, null, null, null]);
  });
  it('município que existe em mais de uma UF: a UF decide; sem ela, só a capital serve (e avisa)', () => {
    assert.deepEqual([index.city('Bom Jesus', 43), index.city('Bom Jesus - RS')], [{ id: 4302303 }, { id: 4302303 }]);
    assert.deepEqual([index.city('Bom Jesus'), index.city('Belém')], [{ many: true, id: null }, { many: true, id: 1501402 }]);
  });
  it('dentro da mesma UF nenhum nome se repete (a UF sempre resolve)', () => {
    for (const [uf, list] of Object.entries(atlas.cities) as [string, [number, string][]][]) assert.equal(new Set(list.map(([, n]) => M.keyOf(n))).size, list.length, uf);
  });
});

describe('mapa de regiões', () => {
  it('o nível sai dos nomes: siglas de UF que também são de países, capitais que também são estados', () => {
    assert.equal(regions([['AL', '', 1], ['PA', '', 2], ['SE', '', 3], ['SP', '', 4]]).level, 'state');
    assert.equal(regions([['BR', '', 1], ['AR', '', 2], ['ES', '', 3], ['US', '', 4]]).level, 'country');
    assert.equal(regions([['São Paulo', '', 1], ['Rio de Janeiro', '', 2], ['Belo Horizonte', '', 3]]).level, 'city');
    assert.equal(regions([['São Paulo', '', 1], ['Rio de Janeiro', '', 2]]).level, 'state', 'no empate, estado');
    assert.equal(regions([['São Paulo', 'SP', 1], ['Rio de Janeiro', 'RJ', 2]], { region: 'lugar', state: 'uf', value: 'v' }).level, 'city', 'com a coluna de UF, município');
    assert.equal(regions([['São Paulo', '', 1], ['Rio de Janeiro', '', 2]], undefined, { level: 'city' }).level, 'city', 'o que a pessoa escolheu vale mais');
  });
  it('nada some calado: nomes não reconhecidos, repetidos, sem nome, sem número e ambíguos viram avisos', () => {
    const r = regions([['SP', '', 10], ['São Paulo', '', 5], ['RJ', '', 7], ['Marte', '', 1], [null, '', 2], ['MG', '', 'x'], ['BA', '', null]]);
    assert.deepEqual(r.regions.map((x: Any) => [x.id, x.name, x.v]), [[35, 'São Paulo (SP)', 10], [33, 'Rio de Janeiro (RJ)', 7], [31, 'Minas Gerais (MG)', null], [29, 'Bahia (BA)', null]]);
    assert.deepEqual(r.notices, ['1 name was not recognized and is not on the map: Marte.', '1 row repeats the same lugar (São Paulo (SP)) and was left out. Add them up in the query.', '1 row without a value in lugar was left out.']);
    assert.deepEqual(prep('mapRegions', { region: 'a', value: 'b' }, res([['a', 'text'], ['b', 'text']], [['SP', '1'], ['RJ', 'x']])).notices, ['1 value of b is not a number and was left out.']);
    const c = regions([['Campinas', '', 1], ['Belém', '', 2], ['Bom Jesus', '', 3], ['Santos', '', 4]]);
    assert.deepEqual(c.regions.map((x: Any) => x.name), ['Campinas - SP', 'Belém - PA', 'Santos - SP']);
    assert.deepEqual(c.notices.map((n: string) => /Bom Jesus|Belém/.exec(n)?.[0]), ['Bom Jesus', 'Belém']);
    assert.deepEqual(c.ufs, [15, 35]);
    const many = regions([['SP', '', 1], ...Array.from({ length: 12 }, (_, i) => ['Lugar ' + i, '', 1])], undefined, { level: 'state' });
    assert.match(many.notices[0], /^12 names .*Lugar 7 and 4 more\.$/);
  });
  it('com a coluna de UF, o município é procurado só nela', () => {
    const r = regions([['Bom Jesus', 'RS', 1], ['Bom Jesus', 'PI', 2], ['Campinas', 'RJ', 3]], { region: 'lugar', state: 'uf', value: 'v' });
    assert.deepEqual(r.regions.map((x: Any) => x.name), ['Bom Jesus - RS', 'Bom Jesus - PI']);
    assert.match(r.notices[0], /Campinas \(RJ\)/);
  });
  it('sem nada para desenhar, diz o motivo', () => {
    assert.match(regions([['Marte', '', 1]]).message, /recognized as a country, a Brazilian state or a Brazilian city: Marte/);
    assert.match(regions([['Marte', '', 1]], undefined, { level: 'state' }).message, /chosen kind of region: Marte/);
    assert.match(regions([['Bom Jesus', '', 1]]).message, /more than one state: Bom Jesus/);
    assert.match(prep('mapRegions', { region: 'a', value: 'b' }, res([['a', 'text'], ['b', 'text']], [['SP', 'x']])).message, /Column b has no numbers/);
    assert.match(prep('mapRegions', { region: 'a' }, res([['a', 'text']], [['SP']])).message, /Choose a column for: Value/);
  });
});

describe('escala de cores', () => {
  const lum = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).reduce((a, c, k) => a + c * [0.2126, 0.7152, 0.0722][k]!, 0);
  it('contínua: um tom só, do claro ao escuro no tema claro e ao contrário no escuro', () => {
    for (const dark of [false, true]) {
      const s = M.colorScale([0, 25, 50, 100], dark, false);
      const l = [0, 25, 50, 100].map((v) => lum(s.colorOf(v)));
      assert.deepEqual([...l].sort((a, b) => (dark ? a - b : b - a)), l);
      assert.deepEqual([s.kind, s.min, s.max, s.middle], ['ramp', 0, 100, null]);
    }
  });
  it('com negativos: duas cores, neutro no zero, e a mesma força para a mesma distância', () => {
    const s = M.colorScale([-10, 40], false, false);
    assert.equal(s.middle, 0.2);
    assert.equal(s.colorOf(0), '#efefef');
    const rgb = (v: number) => [1, 3, 5].map((i) => parseInt(s.colorOf(v).slice(i, i + 2), 16));
    assert.ok(rgb(-40)[0]! > rgb(-40)[2]! && rgb(40)[2]! > rgb(40)[0]!, 'vermelho para baixo, azul para cima');
  });
  it('mesma quantidade em cada cor: iguais ficam juntos, ninguém fica sem grupo, e um valor enorme não apaga os outros', () => {
    const values = [1, 1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 1e6];
    const s = M.colorScale(values, false, true);
    assert.equal(s.classes.reduce((a: number, c: Any) => a + c.n, 0), values.length);
    assert.equal(new Set(values.map((v) => s.colorOf(v))).size, s.classes.length);
    assert.ok(s.classes.length >= 5);
    assert.equal(M.colorScale([5, 5, 5], false, true).kind, 'ramp', 'um valor só: não há o que dividir');
    const both = M.colorScale([-5, -4, -3, -2, -1, 1, 2, 3, 4, 5], false, true);
    for (const c of both.classes) assert.ok((c.from < 0) === (c.to < 0), 'nenhum grupo junta negativo com positivo');
  });
});

describe('mapa de pontos', () => {
  const cols: [string, string][] = [['nome', 'text'], ['tipo', 'text'], ['lat', 'float'], ['lng', 'float'], ['n', 'int']];
  const fields = { lat: 'lat', lon: 'lng' };
  it('sugestão: colunas com cara de latitude e longitude viram um mapa; vírgula decimal também serve', () => {
    const s = L.suggest(res(cols, [['Loja A', 'x', -23.5, -46.6, 1], ['Loja B', 'y', -22.9, -43.2, 2]]));
    assert.deepEqual([s.type, s.fields], ['mapPoints', { lat: 'lat', lon: 'lng', label: 'nome' }]);
    const comma = res([['loja_latitude', 'text'], ['loja_longitude', 'text']], [['-23,55', '-46,63'], ['-22,90', '-43,20']]);
    assert.equal(L.suggestType(comma), 'mapPoints');
    assert.deepEqual(L.choicesFor(L.specOf('mapPoints').fields[0], comma, []), ['loja_latitude', 'loja_longitude']);
    assert.deepEqual(prep('mapPoints', { lat: 'loja_latitude', lon: 'loja_longitude' }, comma).series[0].data.map((d: Any) => [d.lat, d.lon]), [[-23.55, -46.63], [-22.9, -43.2]]);
    assert.notEqual(L.suggestType(res([['plataforma', 'text'], ['longo', 'int']], [['a', 1], ['b', 2]])), 'mapPoints');
  });
  it('sugestão de regiões: município com a UF ao lado, ou a coluna de lugar pelo nome', () => {
    assert.deepEqual(L.suggestFields('mapRegions', res([['ano', 'int'], ['uf', 'text'], ['municipio', 'text'], ['total', 'int']], [[2026, 'SP', 'Campinas', 5], [2026, 'RJ', 'Niterói', 6]])), { region: 'municipio', state: 'uf', value: 'total' });
    assert.deepEqual(L.suggestFields('mapRegions', res([['cod_municipio', 'int'], ['total', 'int']], [[3509502, 5], [3303302, 6]])), { region: 'cod_municipio', value: 'total' });
    const bar = { id: 'a', type: 'bar', fields: { x: 'uf', y: ['total'] }, options: { prefix: 'R$ ', stacked: true } };
    assert.deepEqual(L.convert(bar, 'mapRegions', res([['uf', 'text'], ['total', 'int']], [['SP', 1], ['RJ', 2]])), { id: 'a', type: 'mapRegions', fields: { region: 'uf', value: 'total' }, options: { prefix: 'R$ ' } });
  });
  it('o que não dá para pôr no mapa fica de fora com aviso', () => {
    const m = prep('mapPoints', { ...fields, size: 'n' }, res(cols, [['A', 'x', -23.5, -46.6, 1], ['B', 'x', null, -46.6, 1], ['C', 'x', 0, 0, 1], ['D', 'x', 200, 300, 1], ['E', 'x', -10, -50, -5], ['F', 'x', -10, -50, 9]], { truncated: true }));
    assert.deepEqual([m.total, m.maxSize], [2, 9]);
    assert.deepEqual(m.notices.map((n: string) => n.slice(0, 30)), ['Partial chart: only the first 6', '1 row without coordinates was l', '1 row with coordinates off the ', '1 row at 0, 0 (usually a missin', '1 row without a positive number'].map((s) => s.slice(0, 30)));
    assert.match(prep('mapPoints', fields, res(cols, [['A', 'x', null, null, 1]])).message, /No row has coordinates/);
    assert.match(prep('mapPoints', fields, res(cols, [['A', 'x', -2355052, -4663331, 1]])).message, /-90 to 90.*-2355052, -4663331/);
  });
  it('latitude e longitude trocadas: pelo limite de 90 graus ou, no Brasil, por cair no mar', () => {
    assert.match(prep('mapPoints', fields, res(cols, [['Tóquio', 'x', 139.7, 35.6, 1], ['Osaka', 'x', 135.5, 34.7, 1]])).message, /look swapped/);
    const land = feature(atlas.world, atlas.world.objects.countries).features.map(polygonsOf);
    const onLand = (lon: number, lat: number) => land.some((p: Any) => M.insidePolygons(p, lon, lat));
    const sp = { lat: -23.55, lon: -46.63 }, bh = { lat: -19.92, lon: -43.94 };
    assert.equal(M.looksSwapped([sp, bh], onLand), false);
    assert.equal(M.looksSwapped([sp, bh].map((p) => ({ lat: p.lon, lon: p.lat })), onLand), true);
    assert.equal(M.looksSwapped([{ lat: -30, lon: -20 }], onLand), false, 'no mar dos dois jeitos: não dá para dizer');
  });
  it('legenda: uma série por valor, na ordem em que aparecem; o raio acompanha a área', () => {
    const m = prep('mapPoints', { ...fields, series: 'tipo', size: 'n' }, res(cols, [['A', 'x', 1, 1, 4], ['B', 'y', 2, 2, 16], ['C', 'x', 3, 3, 16]]));
    assert.deepEqual(m.series.map((s: Any) => [s.name, s.data.length]), [['x', 2], ['y', 1]]);
    assert.equal((L.pointRadius(m, 16) - 3) / (L.pointRadius(m, 4) - 3), 2);
  });
  it('o nome fica dentro do contorno mesmo quando o centro dele cai fora', () => {
    const c = [[[[0, 0], [10, 0], [10, 10], [0, 10], [0, 8], [8, 8], [8, 2], [0, 2], [0, 0]]]];
    const { center } = M.mainPart(c);
    assert.ok(M.insidePolygons(c, center[1], center[0]), String(center));
  });
});

describe('fundo de ruas: endereço', () => {
  it('troca {z}, {x}, {y} e {s}, e recusa modelo sem eles ou que não seja http(s)', () => {
    assert.equal(tileUrl(OSM_TILES, { z: 5, x: 11, y: 18 }), 'https://tile.openstreetmap.org/5/11/18.png');
    assert.equal(tileUrl('https://{s}.x.com/{z}/{x}/{y}?k=1', { z: 1, x: 1, y: 0 }), 'https://b.x.com/1/1/0?k=1');
    for (const bad of ['https://x.com/a.png', 'file:///{z}/{x}/{y}', 'nada {z} {x} {y}']) assert.throws(() => tileUrl(bad, { z: 1, x: 0, y: 0 }), Error, bad);
  });
  it('só aceita da tela números que existem no mapa', () => {
    assert.deepEqual(parseTile({ z: 2, x: 3, y: 0, id: 1 }), { z: 2, x: 3, y: 0 });
    for (const bad of [{ z: 2, x: 4, y: 0 }, { z: 1, x: -1, y: 0 }, { z: '1', x: 0, y: 0 }, { z: 1.5, x: 0, y: 0 }, { z: 23, x: 0, y: 0 }, {}]) assert.equal(parseTile(bad), undefined);
  });
});

describe('fundo de ruas: imagens', () => {
  const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
  let base = '', dir = '';
  let seen: { url: string; headers: IncomingMessage['headers'] }[] = [];
  let reply: (req: IncomingMessage, res: ServerResponse) => void;
  const ok = (extra = {}) => (_: IncomingMessage, r: ServerResponse) => { r.writeHead(200, { 'content-type': 'image/png', ...extra }); r.end(PNG); };
  const server = createServer((req, r) => { seen.push({ url: req.url!, headers: req.headers }); reply(req, r); });
  before(async () => { await new Promise<void>((done) => server.listen(0, '127.0.0.1', done)); base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/{z}/{x}/{y}.png`; });
  after(() => { server.close(); server.closeAllConnections(); });
  const fresh = (now = () => 1e12) => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = mkdtempSync(join(tmpdir(), 'dbaser-tiles-')); seen = []; reply = ok(); return new MapTiles({ dir, userAgent: 'Teste/1.0', now }); };
  after(() => rmSync(dir, { recursive: true, force: true }));
  const at = { z: 3, x: 2, y: 4 };

  it('identifica o programa, não diz de onde vem o pedido e devolve a imagem como data:', async () => {
    const url = await fresh().get(base, at);
    assert.equal(url, 'data:image/png;base64,' + PNG.toString('base64'));
    assert.deepEqual([seen.length, seen[0]!.url, seen[0]!.headers['user-agent'], seen[0]!.headers.referer, seen[0]!.headers['cache-control']], [1, '/3/2/4.png', 'Teste/1.0', undefined, undefined]);
  });
  it('guarda por pelo menos 7 dias, mesmo que o servidor diga menos, e também entre uma sessão e outra', async () => {
    let now = 1e12;
    const tiles = fresh(() => now);
    reply = ok({ 'cache-control': 'max-age=60', etag: '"v1"' });
    await tiles.get(base, at);
    now += 6.9 * 864e5;
    await tiles.get(base, at);
    await new MapTiles({ dir, userAgent: 'x', now: () => now }).get(base, at);
    assert.equal(seen.length, 1);
    // vencida: pergunta se mudou; não mudou, vale mais 7 dias
    now += 864e5;
    reply = (req, r) => { assert.equal(req.headers['if-none-match'], '"v1"'); r.writeHead(304); r.end(); };
    assert.match(await tiles.get(base, at), /^data:image\/png/);
    await tiles.get(base, at);
    assert.equal(seen.length, 2);
  });
  it('vencida e o servidor fora do ar: melhor a antiga que um buraco', async () => {
    let now = 1e12;
    const tiles = fresh(() => now);
    await tiles.get(base, at);
    now += 8 * 864e5;
    reply = (_, r) => { r.writeHead(500); r.end(); };
    assert.match(await tiles.get(base, at), /^data:image\/png/);
  });
  it('o mesmo pedido ao mesmo tempo vai uma vez só, e no máximo 4 de cada vez', async () => {
    const tiles = fresh();
    let open = 0, most = 0;
    reply = (req, r) => { most = Math.max(most, ++open); setTimeout(() => { open--; ok()(req, r); }, 15); };
    await Promise.all([...Array.from({ length: 20 }, (_, i) => tiles.get(base, { z: 6, x: i, y: 1 })), tiles.get(base, { z: 6, x: 0, y: 1 })]);
    assert.deepEqual([seen.length, most], [20, 4]);
  });
  it('recusado: diz o motivo e para de insistir por um minuto', async () => {
    let now = 1e12;
    const tiles = fresh(() => now);
    reply = (_, r) => { r.writeHead(403); r.end('blocked'); };
    await assert.rejects(tiles.get(base, at), /HTTP 403/);
    await assert.rejects(tiles.get(base, { ...at, x: 3 }), /HTTP 403/);
    assert.equal(seen.length, 1);
    now += 61_000;
    reply = ok();
    await tiles.get(base, at);
    assert.equal(seen.length, 2);
  });
  it('resposta que não é imagem não vai para a tela nem para o disco', async () => {
    const tiles = fresh();
    reply = (_, r) => { r.writeHead(200, { 'content-type': 'text/html' }); r.end('<h1>login</h1>'); };
    await assert.rejects(tiles.get(base, at), /did not send an image \(text\/html\)/);
    assert.deepEqual(readdirSync(dir), []);
  });
  it('a pasta não cresce sem limite: saem as paradas há mais de 30 dias e as mais antigas', async () => {
    const now = Date.now();
    const tiles = fresh(() => now);
    for (let x = 0; x < 4; x++) await tiles.get(base, { z: 4, x, y: 0 });
    const files = () => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
    await tiles.clean();
    assert.equal(files().length, 4);
    const [first, second] = files();
    utimesSync(join(first!.parentPath, first!.name), now / 1000 - 40 * 86400, now / 1000 - 40 * 86400);
    utimesSync(join(second!.parentPath, second!.name), now / 1000 - 5 * 86400, now / 1000 - 5 * 86400);
    await tiles.clean();
    assert.equal(files().length, 3);
    await tiles.clean(150);
    assert.equal(files().some((f) => f.name === second!.name), false);
  });
});
