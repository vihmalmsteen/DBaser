// Os mapas de uma saída de notebook: pontos por latitude e longitude, e regiões (países, estados e municípios do Brasil) pintadas pelo valor.
// O desenho é do Leaflet; os contornos vêm com a extensão (renderer/maps), então nada é pedido à internet. O fundo de ruas é opcional: as
// imagens são pedidas à extensão (`tile`), que as busca só se a pessoa ligou isso nas configurações.
//
// Quem chama é chartview.mjs: `ready(model)` termina o que depende dos contornos (que região é cada nome) e `paint(...)` desenha.
import I18n from '../media/i18n.js';
import Logic from '../media/chartlogic.js';
import MapLogic from '../media/maplogic.js';
import { vendor } from './vendor.mjs';

const { t, tn } = I18n;

const CITY_ZOOM = 7; // a partir daqui os municípios aparecem no fundo do mapa de pontos
const STATE_NAMES = [3.5, 7.75]; // entre estes dois, os nomes dos estados; antes, os dos países; depois, os dos municípios
const MAX_ZOOM = 12; // os contornos não têm mais detalhe que isto
const STREETS_ZOOM = 19;
const BRAZIL = [[-33.9, -74.1], [5.4, -28.6]];

/** Carrega uma vez só; se falhar, tenta de novo na próxima. */
const once = (load) => { let p; return () => (p ??= load().catch((e) => { p = undefined; throw e; })); };
const polygonsOf = (f) => (f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates);

const loadLeaflet = once(() => vendor('leaflet'));
const loadAtlas = once(async () => {
  const [text, lib] = await Promise.all([vendor('atlas'), loadLeaflet()]);
  const data = JSON.parse(text.default);
  const { states } = data.states.objects;
  // o Brasil é o contorno do IBGE (a soma dos estados), que casa com as divisas desenhadas em cima dele
  const brazil = { type: 'Feature', id: 'BR', properties: {}, geometry: lib.merge(data.states, states.geometries) };
  const countries = lib.feature(data.world, data.world.objects.countries).features.map((f) => (f.id === 'BR' ? brazil : f));
  const land = countries.map((f) => {
    const polygons = polygonsOf(f);
    let s = 90, w = 180, n = -90, e = -180;
    for (const [ring] of polygons) for (const [x, y] of ring) { if (y < s) s = y; if (y > n) n = y; if (x < w) w = x; if (x > e) e = x; }
    return { polygons, s, w, n, e };
  });
  return {
    index: MapLogic.createIndex(data),
    countries,
    states: lib.feature(data.states, states).features,
    stateLines: lib.mesh(data.states, states, (a, b) => a !== b),
    onLand: (lon, lat) => land.some((c) => lat >= c.s && lat <= c.n && lon >= c.w && lon <= c.e && MapLogic.insidePolygons(c.polygons, lon, lat)),
  };
});
const loadCities = once(async () => {
  const [text, lib] = await Promise.all([vendor('cities'), loadLeaflet()]);
  const topo = JSON.parse(text.default);
  const known = new Map();
  const everything = { type: 'GeometryCollection', geometries: Object.values(topo.objects).flatMap((o) => o.geometries) };
  const uf = (g) => Math.floor(g.id / 1e5);
  return {
    /** Os municípios de um estado. */
    of: (code) => { if (!known.has(code)) known.set(code, lib.feature(topo, topo.objects[code]).features); return known.get(code); },
    ufs: Object.keys(topo.objects).map(Number),
    lines: once(async () => lib.mesh(topo, everything, (a, b) => a !== b && uf(a) === uf(b))),
    stateLines: once(async () => lib.mesh(topo, everything, (a, b) => a !== b && uf(a) !== uf(b))),
  };
});

const partCache = new WeakMap();
const partOf = (f) => { if (!partCache.has(f)) partCache.set(f, MapLogic.mainPart(polygonsOf(f))); return partCache.get(f); };

/** `a` partes de `ink` sobre `surface`, em cor sólida (os contornos se sobrepõem: cor translúcida somaria). */
function blend(surface, ink, a) {
  const read = (c) => { const v = (c.match(/[\d.]+/g) || [128, 128, 128]).slice(0, 3).map(Number); return c.startsWith('color(') ? v.map((x) => x * 255) : v; };
  const s = read(surface), i = read(ink);
  return `rgb(${s.map((c, k) => Math.round(c + (i[k] - c) * a)).join(', ')})`;
}

/**
 * Liga os mapas a uma saída. `box` recebe o mapa e `legend` a legenda; `tip(...)` monta o balão; `post(m)` manda à extensão; `onTrouble(texto)`
 * avisa que o fundo de ruas não veio; `state` = o que estava à vista (`{ views, off }`), para voltar igual.
 */
export function attachMaps({ win, el, box, legend, tip, post, onTrouble, state }) {
  const doc = win.document;
  const views = new Map(state.views || []); // gráfico → { key, center, zoom }: o trecho à vista, se a pessoa mexeu
  const off = new Map(state.off || []); // gráfico → os valores da legenda que estão desligados
  const pending = new Map(); // pedidos de imagem do fundo de ruas à espera da extensão
  let lib = null, atlas = null, cities = null;
  let map = null, panes = null, layers = [], namesLayer = null, streets = null, cityLines = [];
  let shown = null; // o que está desenhado: { chart, key, viewKey, data, theme, ... }
  let moved = false, asked = 0, turn = 0, wheel = 0, disposed = false;

  const inner = el('div', { id: 'cmapin' });
  const bubble = el('div', { id: 'cmaptip', hidden: true });
  const credit = el('div', { id: 'cmapcredit' });
  const button = (id, text, title, run) => el('button', { id, text, title, 'aria-label': title, onclick: run });
  const buttons = el('div', { id: 'cmapbtns' }, [
    button('cmapplus', '+', t('Zoom in (Ctrl+wheel)'), () => zoomBy(1)),
    button('cmapminus', '−', t('Zoom out (Ctrl+wheel)'), () => zoomBy(-1)),
    button('cmapfit', '⤢', t('Show everything'), () => refit()),
  ]);
  const root = el('div', { id: 'cmap', hidden: true, tabindex: 0, role: 'group' }, [inner, buttons, credit, bubble]);
  box.append(root);

  // ---- mover ----
  const step = () => (shown?.streets ? 1 : 0.25); // de quanto em quanto a roda anda: as imagens das ruas só são nítidas em zoom inteiro
  function zoomBy(delta, at) {
    if (!map) return;
    moved = true;
    const zoom = map.getZoom() + delta;
    if (at) map.setZoomAround(at, zoom); else map.setZoom(zoom);
  }
  function fit() {
    if (!shown?.bounds) return;
    map.fitBounds(shown.bounds, { padding: [18, 18], maxZoom: shown.fitZoom, animate: false });
  }
  function refit() {
    if (!map) return;
    moved = false;
    views.delete(shown.chart.id);
    fit();
  }
  // Ctrl+roda dá zoom no ponto sob o mouse; sem Ctrl a página rola, como nos outros gráficos
  root.addEventListener('wheel', (e) => {
    if ((!e.ctrlKey && !e.metaKey) || !map) return;
    e.preventDefault();
    wheel += -e.deltaY * (e.deltaMode === 1 ? 33 : 1) / 160; // o gesto de pinça do touchpad chega em passos pequenos: junta
    const by = Math.trunc(wheel / step()) * step();
    if (by === 0) return;
    wheel = 0;
    zoomBy(Math.max(-2, Math.min(2, by)), map.mouseEventToContainerPoint(e));
  }, { passive: false });
  const PAN = { ArrowLeft: [-80, 0], ArrowRight: [80, 0], ArrowUp: [0, -80], ArrowDown: [0, 80] };
  root.addEventListener('keydown', (e) => {
    if (!map || e.ctrlKey || e.metaKey || e.altKey) return;
    if (PAN[e.key]) { moved = true; map.panBy(PAN[e.key]); } else if (e.key === '+' || e.key === '=') zoomBy(1);
    else if (e.key === '-') zoomBy(-1);
    else if (e.key === '0' || e.key === 'Home') refit();
    else return;
    e.preventDefault();
  });
  root.addEventListener('pointerdown', (e) => { if (!buttons.contains(e.target)) root.focus({ preventScroll: true }); });

  // ---- balão ----
  function showTip(e, content) {
    if (content) bubble.replaceChildren(content);
    bubble.hidden = false;
    const p = e.containerPoint;
    const w = bubble.offsetWidth, h = bubble.offsetHeight;
    bubble.style.left = Math.max(4, p.x + 14 + w > root.clientWidth ? p.x - 14 - w : p.x + 14) + 'px';
    bubble.style.top = Math.max(4, Math.min(root.clientHeight - h - 4, p.y + 14)) + 'px';
  }
  const hideTip = () => { bubble.hidden = true; };
  // O Leaflet só olha o mouse a cada 32 ms e esquece o que veio no meio: num movimento rápido, o balão ficaria no lugar por onde ele passou
  let last = 0;
  inner.addEventListener('mousemove', (e) => {
    if (!e.isTrusted) return;
    win.clearTimeout(last);
    const { target, clientX, clientY } = e;
    if (e.buttons === 0) last = win.setTimeout(() => { if (inner.contains(target)) target.dispatchEvent(new win.MouseEvent('mousemove', { bubbles: true, clientX, clientY })); }, 40);
  });
  inner.addEventListener('mouseleave', () => win.clearTimeout(last));

  // ---- o mapa ----
  function build() {
    const { L } = lib;
    if (!root.getRootNode().querySelector('style[data-leaflet]')) {
      const style = el('style', { 'data-leaflet': true });
      style.textContent = lib.css;
      root.before(style);
    }
    const calm = win.matchMedia('(prefers-reduced-motion: reduce)').matches;
    map = L.map(inner, {
      attributionControl: false, zoomControl: false, scrollWheelZoom: false, keyboard: false, trackResize: false, zoomSnap: 0, minZoom: 1, maxZoom: MAX_ZOOM,
      maxBounds: [[-86, -220], [86, 220]], maxBoundsViscosity: 1, zoomAnimation: !calm, fadeAnimation: !calm, markerZoomAnimation: !calm, inertia: !calm, center: [0, 0], zoom: 2,
    });
    // de baixo para cima: o fundo, as regiões, as divisas, os nomes, os pontos
    panes = {};
    ['back', 'regions', 'lines', 'names', 'points'].forEach((name, i) => {
      const pane = map.createPane(name);
      pane.style.zIndex = 350 + i * 10;
      if (name !== 'regions' && name !== 'points') pane.style.pointerEvents = 'none';
      panes[name] = name === 'names' ? null : L.canvas({ pane: name, padding: 0.2, tolerance: name === 'points' ? 2 : 0 });
    });
    map.on('dragstart', () => { moved = true; hideTip(); });
    map.on('zoomstart', hideTip);
    const keep = () => { if (moved && shown) views.set(shown.chart.id, { key: shown.viewKey, center: map.getCenter(), zoom: map.getZoom() }); };
    inner.addEventListener('dblclick', () => { moved = true; }, true);
    map.on('boxzoomend', () => { moved = true; keep(); });
    map.on('moveend', () => { keep(); void backCities(); });
    map.on('zoomend', () => shown?.onZoom?.());
    namesLayer = nameLayer(L);
  }

  /** Os nomes dos lugares que cabem no contorno deles, os maiores primeiro, sem um em cima do outro. */
  function nameLayer(L) {
    const Names = L.Layer.extend({
      onAdd(m) {
        this._canvas = doc.createElement('canvas');
        this._canvas.className = 'leaflet-zoom-hide';
        this._canvas.style.position = 'absolute';
        m.getPane('names').append(this._canvas);
        m.on('moveend resize', this.redraw, this);
        this.redraw();
      },
      onRemove(m) {
        this._canvas.remove();
        m.off('moveend resize', this.redraw, this);
      },
      redraw() {
        if (!this._map || !shown) return;
        const m = this._map, size = m.getSize(), dpr = win.devicePixelRatio || 1, c = this._canvas;
        L.DomUtil.setPosition(c, m.containerPointToLayerPoint([0, 0]));
        c.width = size.x * dpr; c.height = size.y * dpr;
        c.style.width = size.x + 'px'; c.style.height = size.y + 'px';
        const g = c.getContext('2d');
        g.scale(dpr, dpr);
        g.textAlign = 'center'; g.textBaseline = 'middle'; g.lineJoin = 'round';
        const { theme } = shown;
        const placed = [];
        shown.names = [];
        for (const item of shown.namesAt(m.getZoom())) {
          const part = partOf(item.feature);
          const at = m.latLngToContainerPoint(part.center);
          if (at.x < 0 || at.y < 0 || at.x > size.x || at.y > size.y) continue;
          const a = m.latLngToContainerPoint([part.box[1][0], part.box[0][1]]), b = m.latLngToContainerPoint([part.box[0][0], part.box[1][1]]);
          const px = item.strong ? 12 : 11;
          g.font = `${item.strong ? 600 : 400} ${px}px ${theme.font}`;
          const lines = [item.texts.find((s) => g.measureText(s).width <= b.x - a.x), item.value].filter(Boolean);
          if (lines.length === 0 || (item.value && lines.length === 1)) continue;
          const w = Math.max(...lines.map((s) => g.measureText(s).width)) + 6, h = lines.length * (px + 3);
          if (h > b.y - a.y) continue;
          const r = { l: at.x - w / 2, r: at.x + w / 2, t: at.y - h / 2, b: at.y + h / 2 };
          if (placed.some((o) => r.l < o.r && r.r > o.l && r.t < o.b && r.b > o.t)) continue;
          placed.push(r);
          lines.forEach((s, i) => {
            const y = at.y + (i - (lines.length - 1) / 2) * (px + 3);
            // em cima de uma região pintada, o texto é claro ou escuro conforme a cor dela
            g.strokeStyle = item.fill || theme.surface; g.lineWidth = 3; g.globalAlpha = item.fill ? 0.7 : 0.85; g.strokeText(s, at.x, y);
            g.globalAlpha = 1; g.fillStyle = item.fill ? Logic.inkOn(item.fill) : theme.muted; g.fillText(s, at.x, y);
            shown.names.push(s);
          });
        }
      },
    });
    return new Names();
  }

  const add = (layer) => { layers.push(layer.addTo(map)); return layer; };
  const outline = (data, pane, style) => add(lib.L.geoJSON(data, { renderer: panes[pane], pane, interactive: false, smoothFactor: 0.6, style: { fill: false, lineJoin: 'round', ...style } }));

  /** O fundo de ruas: cada quadrado é pedido à extensão, que devolve a imagem (ou o motivo de não ter vindo). */
  function streetLayer(L) {
    const Tiles = L.GridLayer.extend({
      createTile(at, done) {
        const img = doc.createElement('img');
        img.alt = '';
        const id = ++asked;
        pending.set(id, (m) => {
          if (!m.url) { onTrouble(m.error || ''); done(new Error(m.error), img); return; }
          img.onload = () => done(null, img);
          img.onerror = () => done(new Error('image'), img);
          img.src = m.url;
        });
        post({ type: 'tile', id, z: at.z, x: at.x, y: at.y });
        return img;
      },
    });
    return new Tiles({ maxZoom: STREETS_ZOOM, updateWhenIdle: true, updateWhenZooming: false, keepBuffer: 1 });
  }

  /** Os municípios no fundo do mapa de pontos: só de perto, e só sobre o Brasil. */
  async function backCities() {
    if (!shown || shown.data.kind !== 'points' || shown.streets) return;
    const near = map.getZoom() >= CITY_ZOOM && map.getBounds().intersects(BRAZIL);
    if (!near) { for (const l of cityLines) l.remove(); return; }
    if (cityLines.length > 0) { for (const l of cityLines) l.addTo(map); namesLayer.redraw(); return; }
    const now = turn;
    let lines;
    try { cities = await loadCities(); lines = await cities.lines(); } catch { return; } // sem eles o mapa continua com os estados
    if (disposed || now !== turn || !shown || cityLines.length > 0) return;
    cityLines = [outline(lines, 'back', { color: shown.colors.faint, weight: 0.6 })];
    namesLayer.redraw();
  }

  // ---- o que cada mapa mostra ----
  function drawPoints() {
    const { data, colors, theme, chart, L } = shown;
    if (!shown.streets) {
      outline({ type: 'FeatureCollection', features: atlas.countries }, 'back', { fill: true, fillColor: colors.land, fillOpacity: 1, color: colors.line, weight: 0.7 });
      outline(atlas.stateLines, 'back', { color: colors.line, weight: 0.7 });
    }
    const fmt = Logic.formatOf(chart.options);
    const hidden = off.get(chart.id) || new Set();
    const places = new Map(); // os pontos no mesmo lugar: o balão mostra todos
    const all = data.series.flatMap((s, i) => (hidden.has(s.name) ? [] : s.data.map((d) => ({ d, s: s.name, color: Logic.colorAt(theme, i) }))));
    for (const p of all) { const k = p.d.lat + ',' + p.d.lon; if (!places.has(k)) places.set(k, []); places.get(k).push(p); }
    all.sort((a, b) => (data.zName ? b.d.z - a.d.z : a.d.row - b.d.row)); // os menores por cima dos maiores; sem tamanho, na ordem das linhas (nenhum grupo cobre os outros)
    const many = all.length > 300;
    const group = add(L.featureGroup(all.map((p) => {
      const m = L.circleMarker([p.d.lat, p.d.lon], { renderer: panes.points, pane: 'points', radius: Logic.pointRadius(data, p.d.z), color: colors.ring, weight: 1, fillColor: p.color, fillOpacity: data.zName || many ? 0.75 : 0.9 });
      m.point = p;
      return m;
    })));
    const nameOf = (p) => p.d.label || (data.split ? p.s : '');
    const content = (p) => {
      const here = places.get(p.d.lat + ',' + p.d.lon);
      if (here.length > 1) {
        const rows = here.map((q) => ({ color: q.color, name: nameOf(q) || p.d.lat + ', ' + p.d.lon, value: data.zName ? fmt.full(q.d.z, q.d.rawZ) : data.split && q.d.label ? q.s : '' }));
        return tip({ title: tn('{1} point in this place', '{1} points in this place', here.length, I18n.num(here.length)), ...Logic.capRows(rows) });
      }
      const rows = [];
      if (data.split && p.d.label) rows.push({ color: p.color, name: chart.fields.series, value: p.s });
      if (data.zName) rows.push({ color: rows.length === 0 ? p.color : undefined, name: data.zName, value: fmt.full(p.d.z, p.d.rawZ) });
      rows.push({ name: t('Latitude'), value: String(p.d.lat) }, { name: t('Longitude'), value: String(p.d.lon) });
      return tip({ title: nameOf(p), rows });
    };
    group.on('mouseover', (e) => { const m = e.propagatedFrom || e.layer; m.setStyle({ color: theme.ink, weight: 2 }); showTip(e, content(m.point)); });
    group.on('mousemove', (e) => showTip(e));
    group.on('mouseout', (e) => { (e.propagatedFrom || e.layer).setStyle({ color: colors.ring, weight: 1 }); hideTip(); });
    shown.points = all.length;

    legend.replaceChildren(...(data.split && data.series.length > 1
      ? data.series.map((s, i) => {
          const mark = el('span', { class: 'lk' });
          mark.style.background = Logic.colorAt(theme, i);
          return el('button', { class: 'li', 'aria-pressed': String(!hidden.has(s.name)), title: s.name, onclick: () => {
            const next = new Set(off.get(chart.id) || []);
            if (!next.delete(s.name)) next.add(s.name);
            off.set(chart.id, next);
            const at = [...legend.children].findIndex((b) => b.title === s.name);
            redraw();
            legend.children[at]?.focus();
          } }, [mark, el('span', { class: 'lt', text: s.name })]);
        })
      : []));
    shown.namesAt = (z) => {
      if (shown.streets) return [];
      const list = (features, text) => sorted(features).map((f) => ({ feature: f, texts: text(f) }));
      if (z < STATE_NAMES[0]) return list(atlas.countries, (f) => [atlas.index.countryName(f.id)]);
      const away = list(atlas.countries.filter((f) => f.id !== 'BR'), (f) => [atlas.index.countryName(f.id)]);
      if (z < STATE_NAMES[1] || !cities) return [...away, ...list(atlas.states, stateTexts)];
      return [...list(inView(), (f) => [atlas.index.cityAt.get(f.id).name]), ...away];
    };
  }

  const stateTexts = (f) => { const s = atlas.index.stateAt.get(f.id); return [s.name, s.sigla]; };
  const sorted = (features) => [...features].sort((a, b) => partOf(b).area - partOf(a).area);
  /** Os municípios dos estados que estão à vista. */
  const inView = () => {
    const view = map.getBounds();
    return sorted(atlas.states.filter((s) => view.intersects(partOf(s).box)).flatMap((s) => cities.of(s.id)).filter((f) => view.intersects(partOf(f).box)));
  };

  function drawRegions() {
    const { data, colors, theme, chart, L } = shown;
    const fmt = Logic.formatOf(chart.options);
    const opts = chart.options || {};
    const scale = MapLogic.colorScale(data.regions.map((r) => r.v).filter((v) => v !== null), theme.dark, !!opts.quantiles);
    const byId = new Map(data.regions.map((r) => [r.id, r]));
    const features = data.level === 'country' ? atlas.countries : data.level === 'state' ? atlas.states : data.ufs.flatMap((uf) => cities.of(uf));
    const land = { fill: true, fillColor: colors.land, fillOpacity: 1, color: colors.line, weight: 0.7 };
    if (!shown.streets && data.level !== 'country') {
      outline({ type: 'FeatureCollection', features: atlas.countries.filter((f) => f.id !== 'BR') }, 'back', land);
      if (data.level === 'city') outline({ type: 'FeatureCollection', features: atlas.states.filter((f) => !data.ufs.includes(f.id)) }, 'back', land);
    }
    // de longe, a divisa entre municípios fica mais fina que eles: senão ela é que aparece, e não a cor
    const thin = () => (data.level !== 'city' ? 0.8 : map.getZoom() < 5.5 ? 0.12 : map.getZoom() < 7 ? 0.3 : 0.6);
    let weight = thin();
    const style = (f) => {
      const r = byId.get(f.id);
      const has = r && r.v !== null;
      return { fillColor: has ? scale.colorOf(r.v) : colors.none, fillOpacity: shown.streets ? (has ? 0.7 : 0.15) : 1, color: shown.streets ? colors.over : has ? theme.surface : colors.line, weight };
    };
    const layer = add(L.geoJSON({ type: 'FeatureCollection', features }, { renderer: panes.regions, pane: 'regions', smoothFactor: 0.6, style }));
    if (data.level === 'city' && !shown.streets) outline(shown.stateLines, 'lines', { color: colors.strong, weight: 0.8 });
    layer.on('mouseover', (e) => {
      const f = e.propagatedFrom.feature, r = byId.get(f.id);
      e.propagatedFrom.setStyle({ color: theme.ink, weight: 2 }).bringToFront();
      showTip(e, tip({ title: atlas.index.nameOf(data.level, f.id), rows: r ? [{ color: r.v === null ? undefined : scale.colorOf(r.v), name: data.vName, value: fmt.full(r.v, r.raw) }] : [], more: r ? '' : t('No row for this region') }));
    });
    layer.on('mousemove', (e) => showTip(e));
    layer.on('mouseout', (e) => { e.propagatedFrom.setStyle(style(e.propagatedFrom.feature)); hideTip(); });
    shown.onZoom = () => { if (thin() !== weight) { weight = thin(); layer.setStyle(style); } };
    shown.scale = scale;

    const swatch = (color) => { const s = el('span', { class: 'lk sq' }); s.style.background = color; return s; };
    const items = [el('span', { class: 'ln', text: data.vName })];
    if (scale.kind === 'ramp') {
      const bar = el('span', { class: 'ramp' });
      bar.style.background = `linear-gradient(90deg, ${scale.stops.map(([p, c]) => `${c} ${(p * 100).toFixed(1)}%`).join(', ')})`;
      if (scale.min === scale.max) items.push(swatch(scale.colorOf(scale.min)), el('span', { text: fmt.full(scale.min) }));
      else {
        if (scale.middle !== null) { const zero = el('span', { class: 'zero', text: '0' }); zero.style.left = scale.middle * 100 + '%'; bar.append(zero); }
        items.push(el('span', { text: fmt.full(scale.min) }), bar, el('span', { text: fmt.full(scale.max) }));
      }
    } else for (const c of scale.classes) items.push(el('span', { class: 'lc' }, [swatch(c.color), el('span', { text: c.from === c.to ? fmt.full(c.from) : fmt.full(c.from) + ' – ' + fmt.full(c.to) })]));
    const valued = data.regions.filter((r) => r.v !== null).length;
    if (valued < features.length) items.push(el('span', { class: 'lc' }, [swatch(colors.none), el('span', { text: t('No value') })]));
    legend.replaceChildren(...items);

    const text = (f) => (data.level === 'country' ? [atlas.index.countryName(f.id)] : data.level === 'state' ? stateTexts(f) : [atlas.index.cityAt.get(f.id).name]);
    const big = sorted(features);
    shown.namesAt = () => {
      if (shown.streets && !opts.labels) return [];
      const view = map.getBounds();
      return big.filter((f) => view.intersects(partOf(f).box)).map((f) => { const r = byId.get(f.id); return { feature: f, texts: text(f), strong: !!r, fill: r && r.v !== null ? scale.colorOf(r.v) : '', value: opts.labels && r && r.v !== null ? fmt.full(r.v, r.raw) : '' }; });
    };
  }

  function clear() {
    hideTip();
    for (const l of [...layers, ...cityLines]) l.remove();
    layers = []; cityLines = [];
    namesLayer.remove();
  }
  /** Refaz as camadas (o mapa e o trecho à vista ficam). */
  function redraw() {
    clear();
    if (shown.data.kind === 'points') drawPoints(); else drawRegions();
    namesLayer.addTo(map);
    void backCities();
  }

  function credits() {
    const link = (text, href) => el('a', { href, text });
    const out = [];
    if (shown.streets && shown.prefs.attribution) out.push(shown.prefs.link ? link(shown.prefs.attribution, shown.prefs.link) : shown.prefs.attribution);
    const regions = shown.data.kind === 'regions';
    if (!shown.streets || (regions && shown.data.level !== 'country')) {
      const ibge = el('span', {}, [link('IBGE', 'https://www.ibge.gov.br/geociencias/organizacao-do-territorio/malhas-territoriais.html'), ' (', link('CC BY 4.0', 'https://creativecommons.org/licenses/by/4.0/'), ')']);
      out.push(ibge);
    }
    if (!shown.streets || (regions && shown.data.level === 'country')) out.push(link('Natural Earth', 'https://www.naturalearthdata.com/'));
    credit.replaceChildren(...out.flatMap((x, i) => (i > 0 ? [' · ', x] : [x])));
  }

  return {
    /** Termina o preparo com os contornos carregados: `{ ok, notices, ... }`, ou `{ ok: false, message }`. */
    async ready(model) {
      [lib, atlas] = await Promise.all([loadLeaflet(), loadAtlas()]);
      if (model.kind === 'points') {
        const points = model.series.flatMap((s) => s.data);
        return { ...model, ok: true, notices: MapLogic.looksSwapped(points, atlas.onLand) ? [t('Latitude and longitude look swapped: exchange the two columns.')] : [] };
      }
      const found = MapLogic.resolveRegions(model, atlas.index);
      if (!found.ok) return found;
      if (found.level === 'city') cities = await loadCities();
      return { ...model, ...found, stateLines: found.level === 'city' ? await cities.stateLines() : null };
    },

    /** Desenha. `source` = o resultado de onde vieram os dados; `prefs` = `{ streets, attribution, link, invert }` das configurações. */
    paint({ data, chart, theme, source, prefs }) {
      root.hidden = false;
      root.setAttribute('aria-label', Logic.labelOf(chart));
      if (!map) build();
      const on = !!(chart.options && chart.options.streets) && !!prefs && prefs.streets;
      const key = JSON.stringify([chart.id, chart.type, chart.fields, chart.options, theme, on ? prefs : null]);
      map.invalidateSize({ pan: false, animate: false });
      if (shown && shown.key === key && shown.source === source) { // só o tamanho mudou
        if (!moved) fit();
        return;
      }
      turn++;
      clear(); // o que estava desenhado não acompanha a mudança de trecho
      const viewKey = JSON.stringify([chart.type, chart.fields, chart.options?.level, on]);
      const same = shown && shown.chart.id === chart.id && shown.viewKey === viewKey && shown.source === source;
      const ink = theme.ink;
      shown = {
        key, viewKey, source, data, chart, theme, prefs, streets: on, L: lib.L, stateLines: data.stateLines, fitZoom: on ? 15 : 10,
        colors: {
          land: blend(theme.surface, ink, 0.06), none: blend(theme.surface, ink, 0.1), line: blend(theme.surface, ink, 0.26), faint: blend(theme.surface, ink, 0.17), strong: blend(theme.surface, ink, 0.55),
          ring: on ? '#fff' : theme.surface, over: on && !(theme.dark && prefs.invert) ? 'rgba(0, 0, 0, .45)' : 'rgba(255, 255, 255, .45)',
        },
      };
      const { L } = lib;
      map.options.zoomSnap = on ? 1 : 0;
      map.setMaxZoom(on ? STREETS_ZOOM : MAX_ZOOM);
      if (streets) { streets.remove(); streets = null; pending.clear(); }
      root.classList.toggle('streets', on);
      root.classList.toggle('night', on && theme.dark && !!prefs.invert);
      if (on) streets = streetLayer(L);

      const boxes = data.kind === 'points'
        ? [data.series.flatMap((s) => s.data).reduce(([[s, w], [n, e]], d) => [[Math.min(s, d.lat), Math.min(w, d.lon)], [Math.max(n, d.lat), Math.max(e, d.lon)]], [[90, 180], [-90, -180]])]
        : (() => { const ids = new Set(data.regions.map((r) => r.id)); const from = data.level === 'country' ? atlas.countries : data.level === 'state' ? atlas.states : data.ufs.flatMap((uf) => cities.of(uf)); return from.filter((f) => ids.has(f.id)).map((f) => partOf(f).box); })();
      shown.bounds = L.latLngBounds(boxes.flat());
      if (!same) {
        const saved = views.get(chart.id);
        moved = !!saved && saved.key === viewKey;
        if (moved) map.setView(saved.center, saved.zoom, { animate: false }); else fit();
      }
      if (streets) streets.addTo(map);
      redraw();
      credits();
    },

    /** A caixa mudou de tamanho depois do desenho. */
    fitBox() {
      const size = map.getSize();
      if (size.x === inner.clientWidth && size.y === inner.clientHeight) return;
      map.invalidateSize({ pan: false, animate: false });
      if (!moved) fit();
    },

    /** O mapa mostra os municípios, ou mostraria de perto (ver `backCities`): quem exporta o painel precisa saber se leva os contornos deles. */
    get cities() {
      if (!shown) return true;
      return shown.data.kind === 'points' ? shown.data.series.some((s) => s.data.some((d) => d.lat >= BRAZIL[0][0] && d.lat <= BRAZIL[1][0] && d.lon >= BRAZIL[0][1] && d.lon <= BRAZIL[1][1])) : shown.data.level === 'city';
    },

    /** A resposta da extensão a um pedido de imagem. */
    tile(m) {
      const done = pending.get(m.id);
      pending.delete(m.id);
      done?.(m);
    },
    hide() {
      if (root.hidden) return;
      root.hidden = true;
      legend.replaceChildren();
      hideTip();
    },
    get instance() { return map; },
    /** O que está na tela, para os testes. */
    get shown() { return shown; },
    state: () => ({ views: [...views], off: [...off] }),
    dispose() {
      disposed = true;
      pending.clear();
      map?.remove();
      map = null;
    },
  };
}
