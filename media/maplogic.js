// Mapas dos gráficos de notebook: tudo o que não toca na tela. Reconhecer o que está escrito numa coluna de região (país, UF ou município
// do Brasil, por nome, sigla ou código), conferir se latitude e longitude não estão trocadas e a escala de cores do mapa de regiões.
// Quem prepara as linhas é media/chartlogic.js e quem desenha é renderer/mapview.mjs.
//
// Os contornos e os nomes vêm de renderer/maps/atlas.json, gerado por scripts/maps.mjs:
//   countries: [{ id, a2, a3, n3, name, keys: [...] }], ufs: [[35, 'SP', 'São Paulo', 3550308]], cities: { 35: [[3550308, 'São Paulo'], ...] }
//
// Carregado como <script> (window.MapLogic) ou por require/bundler (module.exports), como chartlogic.js.
(function (root) {
  const I18n = root.I18n || require('./i18n.js');
  const { t, tn, num } = I18n;

  // ---- nomes -------------------------------------------------------------------------------------------------------------------
  /** O texto sem acentos, maiúsculas, espaços nem pontuação: "Santa Bárbara d'Oeste" e "SANTA BARBARA D OESTE" são o mesmo lugar. */
  const keyOf = (text) => String(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  /** Um código (IBGE, ISO) como veio do banco: 3550308, "3550308", "3550308.0". */
  const digitsOf = (v) => { const m = /^(\d{1,7})(?:\.0+)?$/.exec(String(v).trim()); return m ? m[1] : ''; };

  /**
   * A busca de lugares: `country(v)`, `state(v)` e `city(v, uf?)` devolvem o id do contorno (ou null). `city` devolve também
   * `{ many: true, id }` quando o nome existe em mais de um estado (`id` = a capital com esse nome, se houver).
   */
  function createIndex(atlas) {
    const countries = new Map(), countryAt = new Map();
    for (const c of atlas.countries) {
      countryAt.set(c.id, c);
      for (const code of [c.a2, c.a3, c.n3]) if (code) countries.set(code.toLowerCase(), c.id);
    }
    for (const c of atlas.countries) for (const k of [keyOf(c.name), ...c.keys]) if (!countries.has(k)) countries.set(k, c.id);

    const states = new Map(), stateAt = new Map(), capitals = new Set();
    for (const [id, sigla, name, capital] of atlas.ufs) {
      stateAt.set(id, { id, sigla, name });
      capitals.add(capital);
      for (const k of [String(id), sigla.toLowerCase(), keyOf(name)]) states.set(k, id);
    }
    const cities = new Map(), cityAt = new Map(), short = new Map();
    for (const [uf, list] of Object.entries(atlas.cities)) for (const [id, name] of list) {
      cityAt.set(id, { id, name, uf: Number(uf) });
      short.set(Math.floor(id / 10), id); // o código sem o dígito verificador
      const k = keyOf(name);
      if (!cities.has(k)) cities.set(k, []);
      cities.get(k).push(id);
    }

    /** "Campinas - SP", "Campinas/SP", "Campinas (SP)", "SP - Campinas": as duas partes de um texto, ou null. */
    const partsOf = (s) => { const m = /^(.+?)\s*(?:[-–—/,|]\s*([^-–—/,|()]+)|\(([^()]+)\))$/.exec(s); return m ? [m[1], m[2] || m[3]] : null; };

    function country(v) {
      const s = String(v).trim();
      return countries.get(/^\d+$/.test(s) && s.length !== 3 ? '-' : /^[\d]{3}$|^[a-z]{2,3}$/i.test(s) ? s.toLowerCase() : keyOf(s)) ?? null;
    }
    function state(v) {
      const s = String(v).trim();
      const code = digitsOf(s);
      if (code) return states.get(code) ?? null;
      const own = states.get(keyOf(s.replace(/^estado\s+(de|do|da)\s+/i, '').replace(/^BR-/i, '')));
      if (own) return own;
      const parts = partsOf(s); // "São Paulo (SP)", "SP - São Paulo"
      const a = parts && states.get(keyOf(parts[0]));
      return a && a === states.get(keyOf(parts[1])) ? a : null;
    }
    function city(v, uf) {
      const s = String(v).trim();
      const code = digitsOf(s);
      if (code) {
        const id = code.length === 7 ? Number(code) : code.length === 6 ? short.get(Number(code)) : undefined;
        return id !== undefined && cityAt.has(id) && (!uf || cityAt.get(id).uf === uf) ? { id } : null;
      }
      const named = (name, at) => {
        const all = cities.get(keyOf(name)) || [];
        const ids = at ? all.filter((id) => cityAt.get(id).uf === at) : all;
        if (ids.length > 1) return { many: true, id: ids.find((id) => capitals.has(id)) ?? null };
        return ids.length === 1 ? { id: ids[0] } : null;
      };
      const whole = named(s, uf);
      if (whole) return whole;
      const parts = partsOf(s);
      if (!parts) return null;
      for (const [name, at] of [parts, [parts[1], parts[0]]]) {
        const from = states.get(keyOf(at));
        if (from && (!uf || uf === from)) { const hit = named(name, from); if (hit) return hit; }
      }
      return null;
    }

    let names = null, namesIn = '';
    /** O nome do país no idioma da tela. */
    const countryName = (id) => {
      const c = countryAt.get(id);
      if (!c) return id;
      if (namesIn !== I18n.locale) { namesIn = I18n.locale; try { names = new Intl.DisplayNames([I18n.locale], { type: 'region', fallback: 'none' }); } catch { names = null; } }
      return (c.a2 && names && names.of(c.a2)) || c.name;
    };
    const nameOf = (level, id) => {
      if (level === 'country') return countryName(id);
      if (level === 'state') { const s = stateAt.get(id); return s.name + ' (' + s.sigla + ')'; }
      const c = cityAt.get(id);
      return c.name + ' - ' + stateAt.get(c.uf).sigla;
    };
    return { country, state, city, countryName, nameOf, stateAt, cityAt, countryAt };
  }

  // ---- mapa de regiões ---------------------------------------------------------------------------------------------------------
  const LEVELS = ['country', 'state', 'city'];
  const LISTED = 8; // quantos nomes um aviso cita
  const listOf = (names) => names.slice(0, LISTED).join(', ') + (names.length > LISTED ? ' ' + tn('and {1} more', 'and {1} more', names.length - LISTED, num(names.length - LISTED)) : '');

  /**
   * Casa cada linha com um contorno. `model` = o de `prepare` (`{ rows: [{ name, state, v, raw }], level, rName }`). Devolve
   * `{ ok, level, regions: [{ id, name, v, raw }], ufs, notices }` ou `{ ok: false, message }`. O nível, quando não foi escolhido, é o que
   * reconhece mais nomes; no empate, estado, país e município (com a coluna de UF, município).
   */
  function resolveRegions(model, index) {
    const names = [...new Set(model.rows.map((r) => r.name).filter((n) => n !== null))];
    const count = { country: 0, state: 0, city: 0 };
    let level = LEVELS.includes(model.level) ? model.level : '';
    if (!level) {
      for (const n of names) { if (index.country(n)) count.country++; if (index.state(n)) count.state++; if (index.city(n)) count.city++; }
      const order = model.split ? ['city', 'state', 'country'] : ['state', 'country', 'city'];
      level = order.reduce((best, l) => (count[l] > count[best] ? l : best));
    }
    const regions = [], seen = new Set(), unknown = new Set(), capital = new Set(), unclear = new Set();
    let blank = 0, repeated = 0, example = '';
    for (const r of model.rows) {
      if (r.name === null) { blank++; continue; }
      let id = null;
      const label = model.split && level === 'city' && r.state !== null ? r.name + ' (' + r.state + ')' : r.name;
      if (level === 'country') id = index.country(r.name);
      else if (level === 'state') id = index.state(r.name);
      else {
        const uf = model.split && r.state !== null ? index.state(r.state) : 0;
        const hit = uf === null ? null : index.city(r.name, uf);
        if (hit && hit.many) { (hit.id ? capital : unclear).add(r.name); if (!hit.id) continue; }
        id = hit && hit.id;
      }
      if (id === null || id === undefined) { unknown.add(label); continue; }
      if (seen.has(id)) { repeated++; if (!example) example = index.nameOf(level, id); continue; }
      seen.add(id);
      regions.push({ id, name: index.nameOf(level, id), v: r.v, raw: r.raw });
    }
    if (regions.length === 0 && unclear.size === 0) {
      if (model.level === level) return { ok: false, message: t('No value of {0} was recognized in the chosen kind of region: {1}.', model.rName, listOf([...unknown])) };
      return { ok: false, message: t('No value of {0} was recognized as a country, a Brazilian state or a Brazilian city: {1}.', model.rName, listOf([...unknown])) };
    }
    if (regions.length === 0) return { ok: false, message: t('These cities exist in more than one state: {0}. Choose the column with the state.', listOf([...unclear])) };
    if (regions.every((r) => r.v === null)) return { ok: false, message: t('Column {0} has no numbers.', model.vName) };
    const notices = [];
    if (unknown.size > 0) notices.push(tn('{1} name was not recognized and is not on the map: {2}.', '{1} names were not recognized and are not on the map: {2}.', unknown.size, num(unknown.size), listOf([...unknown])));
    if (unclear.size > 0) notices.push(t('These cities exist in more than one state and are not on the map: {0}. Choose the column with the state.', listOf([...unclear])));
    if (capital.size > 0) notices.push(t('These cities exist in more than one state, and the state capital was used: {0}. Choose the column with the state to be sure.', listOf([...capital])));
    if (repeated > 0) notices.push(tn('{1} row repeats the same {2} ({3}) and was left out. Add them up in the query.', '{1} rows repeat the same {2} ({3}) and were left out. Add them up in the query.', repeated, num(repeated), model.rName, example));
    if (blank > 0) notices.push(tn('{1} row without a value in {2} was left out.', '{1} rows without a value in {2} were left out.', blank, num(blank), model.rName));
    const ufs = level === 'city' ? [...new Set(regions.map((r) => index.cityAt.get(r.id).uf))].sort((a, b) => a - b) : [];
    return { ok: true, level, regions, ufs, notices };
  }

  // ---- mapa de pontos ----------------------------------------------------------------------------------------------------------
  /** Está dentro do contorno? `polygons` = coordenadas de um MultiPolygon do GeoJSON. */
  function insidePolygons(polygons, lon, lat) {
    for (const rings of polygons) {
      let odd = false;
      for (const ring of rings) {
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const [xi, yi] = ring[i], [xj, yj] = ring[j];
          if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) odd = !odd;
        }
      }
      if (odd) return true;
    }
    return false;
  }

  /**
   * Latitude e longitude parecem trocadas: quase nenhum ponto cai em terra firme do jeito que está, e quase todos cairiam do outro. No Brasil
   * os dois jeitos são coordenadas válidas (-23, -46 e -46, -23): só olhando o mapa dá para saber. `onLand(lon, lat)` olha os contornos.
   */
  function looksSwapped(points, onLand) {
    const step = Math.max(1, Math.floor(points.length / 100));
    let n = 0, now = 0, other = 0;
    for (let i = 0; i < points.length; i += step) {
      const { lat, lon } = points[i];
      n++;
      if (onLand(lon, lat)) now++;
      if (Math.abs(lon) <= 90 && onLand(lat, lon)) other++;
    }
    return n > 0 && now <= n * 0.2 && other >= n * 0.6; // uma cidade no litoral pode cair fora do contorno por pouco
  }

  // ---- escala de cores ---------------------------------------------------------------------------------------------------------
  // Uma cor só, do quase nada (perto do fundo) ao muito; com valores dos dois lados do zero, duas cores com o neutro no zero.
  const BLUES = ['#cce3fd', '#b6d5f8', '#9dc8f7', '#84b9f3', '#6aabf1', '#519ced', '#338ced', '#257de0', '#2370cd', '#1b64be', '#1757ac', '#0f4a96', '#0e3d7e'];
  const RAMPS = {
    light: { one: BLUES, up: ['#efefef', '#84b9f3', '#257de0', '#0f4a96'], down: ['#efefef', '#f2a19c', '#d94a48', '#8f1a1e'] },
    dark: { one: [...BLUES].reverse(), up: ['#383838', '#1b64be', '#519ced', '#b6d5f8'], down: ['#383838', '#a8322f', '#e8716c', '#ffc4be'] },
  };
  const rgbOf = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const hexOf = (rgb) => '#' + rgb.map((c) => Math.round(c).toString(16).padStart(2, '0')).join('');
  /** A cor na posição `p` (0 a 1) de uma sequência de cores. */
  function colorIn(ramp, p) {
    const at = Math.max(0, Math.min(1, p)) * (ramp.length - 1);
    const i = Math.min(ramp.length - 2, Math.floor(at));
    const a = rgbOf(ramp[i]), b = rgbOf(ramp[i + 1]);
    return hexOf(a.map((c, k) => c + (b[k] - c) * (at - i)));
  }

  const CLASSES = 6;
  /** Separa os valores em até `count` grupos com quase a mesma quantidade; valores iguais ficam no mesmo grupo. */
  function groupsOf(values, count) {
    const sorted = [...values].sort((a, b) => a - b);
    const out = [];
    let start = 0;
    for (let g = 0; g < count && start < sorted.length; g++) {
      let end = Math.max(start + 1, Math.round(((g + 1) * sorted.length) / count));
      if (g === count - 1) end = sorted.length;
      while (end < sorted.length && sorted[end] === sorted[end - 1]) end++;
      out.push({ from: sorted[start], to: sorted[end - 1], n: end - start });
      start = end;
    }
    return out;
  }

  /**
   * A escala dos valores: `{ kind: 'ramp', min, max, middle, stops, colorOf(v) }` (contínua) ou `{ kind: 'classes', classes: [{ from, to, n, color }],
   * colorOf(v) }` (`quantiles`: a mesma quantidade de regiões em cada cor, bom quando poucas valem muito mais que as outras).
   */
  function colorScale(values, dark, quantiles) {
    const ramps = dark ? RAMPS.dark : RAMPS.light;
    let min = Infinity, max = -Infinity;
    for (const v of values) { if (v < min) min = v; if (v > max) max = v; }
    const both = min < 0 && max > 0;
    if (quantiles && min < max) {
      const color = (ramp, list, i, from) => ({ ...list[i], color: colorIn(ramp, list.length === 1 ? 0.6 : from + ((1 - from) * i) / (list.length - 1)) });
      let classes;
      if (both) {
        const down = groupsOf(values.filter((v) => v < 0), CLASSES / 2), up = groupsOf(values.filter((v) => v >= 0), CLASSES / 2);
        const flipped = [...down].reverse();
        classes = [...flipped.map((_, i) => color(ramps.down, flipped, i, 0.34)).reverse(), ...up.map((_, i) => color(ramps.up, up, i, 0.34))];
      } else {
        const list = groupsOf(values, CLASSES);
        classes = list.map((_, i) => color(ramps.one, list, i, 0));
      }
      return { kind: 'classes', classes, colorOf: (v) => (classes.find((c) => v <= c.to) || classes[classes.length - 1]).color };
    }
    if (both) {
      const far = Math.max(-min, max); // o mesmo tom dos dois lados é a mesma distância do zero
      const colorOf = (v) => colorIn(v < 0 ? ramps.down : ramps.up, Math.abs(v) / far);
      return { kind: 'ramp', min, max, middle: -min / (max - min), stops: [0, 0.25, 0.5, 0.75, 1].map((p) => min + (max - min) * p).concat(0).sort((a, b) => a - b).map((v) => [(v - min) / (max - min), colorOf(v)]), colorOf };
    }
    const colorOf = (v) => colorIn(ramps.one, max === min ? 0.6 : (v - min) / (max - min));
    return { kind: 'ramp', min, max, middle: null, stops: max === min ? [[0, colorOf(min)], [1, colorOf(min)]] : ramps.one.map((c, i) => [i / (ramps.one.length - 1), c]), colorOf };
  }

  // ---- contornos ---------------------------------------------------------------------------------------------------------------
  /** Onde escrever o nome: o centro do contorno ou, se ele cair fora (um lugar em forma de meia-lua), o meio do trecho mais largo na mesma altura. */
  function anchorOf(ring, lat, lon) {
    const cuts = [];
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if (yi > lat !== yj > lat) cuts.push(((xj - xi) * (lat - yi)) / (yj - yi) + xi);
    }
    cuts.sort((a, b) => a - b);
    let widest = 0, at = lon;
    for (let i = 0; i + 1 < cuts.length; i += 2) {
      if (lon > cuts[i] && lon < cuts[i + 1]) return [lat, lon];
      if (cuts[i + 1] - cuts[i] > widest) { widest = cuts[i + 1] - cuts[i]; at = (cuts[i] + cuts[i + 1]) / 2; }
    }
    return [lat, at];
  }

  /** O maior pedaço de um contorno (o continente, sem as ilhas distantes): `{ box: [[s, w], [n, e]], center: [lat, lon], area }`. */
  function mainPart(polygons) {
    let best = null, main = null;
    for (const [ring] of polygons) {
      let area = 0, cx = 0, cy = 0, s = 90, w = 180, n = -90, e = -180;
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i], [xj, yj] = ring[j];
        const f = xj * yi - xi * yj;
        area += f; cx += (xi + xj) * f; cy += (yi + yj) * f;
        if (yi < s) s = yi; if (yi > n) n = yi; if (xi < w) w = xi; if (xi > e) e = xi;
      }
      const size = Math.abs(area / 2) * Math.cos((((s + n) / 2) * Math.PI) / 180);
      if (best && size <= best.area) continue;
      best = { box: [[s, w], [n, e]], center: area === 0 ? [(s + n) / 2, (w + e) / 2] : [cy / (3 * area), cx / (3 * area)], area: size };
      main = ring;
    }
    best.center = anchorOf(main, ...best.center);
    return best;
  }

  const api = { keyOf, createIndex, resolveRegions, insidePolygons, looksSwapped, colorScale, groupsOf, colorIn, mainPart, LEVELS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.MapLogic = api;
})(typeof window !== 'undefined' ? window : globalThis);
