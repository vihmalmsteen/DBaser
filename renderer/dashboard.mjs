// A página de um painel (.dbdash): os cartões numa grade de 12 colunas, os filtros no topo e a atualização. Quem executa as células e guarda o
// arquivo é a extensão (src/extension/dashboard.ts); daqui saem só pedidos (mudar de lugar, escolher num filtro, atualizar...).
//
// Cada cartão de gráfico ou tabela é a mesma grade dos resultados (media/results.js) num ShadowRoot, com o gráfico por cima (chartview.mjs, no
// modo `fixed`). Empacotado pelo esbuild.mjs em out/dashboard.js (ESM); as bibliotecas de gráficos e mapas vêm de out/vendor quando preciso.
import I18n from '../media/i18n.js';
import '../media/gridlogic.js';
import '../media/peek.js';
import Grid from '../media/results.js';
import Charts from '../media/chartlogic.js';
import L from '../media/dashlogic.js';
import css from '../media/results.css';
import chartCss from '../media/chart.css';
import { attachCharts } from './chartview.mjs';

I18n.configure(window.__I18N);
const { t, tn, num } = I18n;
/** Um painel exportado (src/core/dashboardExport.ts): o que a extensão mandaria à página já está no arquivo, e do outro lado não há ninguém. */
const exported = JSON.parse(document.getElementById('exported')?.textContent ?? 'null');
const vscode = exported ? { postMessage() {}, getState() {}, setState() {} } : acquireVsCodeApi();
const post = (m) => vscode.postMessage(m);

const ROW = 32; // altura de uma linha da grade do painel, sem o vão
const GAP = 8;
const NARROW = 720; // abaixo disto, um cartão embaixo do outro
const SHOWN = 300; // opções desenhadas de uma vez numa lista
const REFRESH = [0, 5, 10, 20, 30, 60];

/** Acertos da grade e dos gráficos para dentro de um cartão: o cabeçalho é o do cartão. */
const CARD_CSS = `:host { height: 100%; } #toolbar { display: none; } .dbgrid { background: transparent; } #cbody { overflow: auto; } #cbox { flex: 1 0 auto; }
#ckpi { container-type: size; padding: 4px 10px; } #ckpi .kv { font-size: clamp(20px, min(38cqh, 15cqw), 84px); } #ckpi .kv.long { font-size: clamp(16px, min(30cqh, 9cqw), 48px); } #cmapbtns { top: 4px; left: 4px; }`;

const el = (tag, props = {}, kids = []) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === false || v === null) continue;
    if (k === 'text') e.textContent = v;
    else if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : String(v));
  }
  e.append(...kids.filter((x) => x !== undefined && x !== null && x !== false));
  return e;
};
const PATHS = {
  refresh: 'M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2v3h-3', undo: 'M3 6h6.5a3.5 3.5 0 0 1 0 7H6M6 3L3 6l3 3', stop: 'M4 4h8v8H4z', add: 'M8 3v10M3 8h10', filter: 'M2 3h12l-4.5 5.5V13l-3-1.5v-3z', more: 'M3.5 8h.01M8 8h.01M12.5 8h.01',
  lock: 'M4 7.5h8v6H4zM5.5 7.5V5a2.5 2.5 0 0 1 5 0v2.5', error: 'M8 1.8a6.2 6.2 0 1 0 0 12.4A6.2 6.2 0 0 0 8 1.8M8 4.8v4M8 11h.01', edit: 'M3 13l.6-2.8L10.8 3 13 5.2 5.8 12.4zM9.5 4.3l2.2 2.2', close: 'M4 4l8 8M12 4l-8 8', down: 'M4.5 6.5L8 10l3.5-3.5',
  export: 'M8 2.5v7M5 7l3 3 3-3M3 13h10', table: 'M2.5 3.5h11v9h-11zM2.5 6.5h11M6.5 6.5v6', book: 'M3.5 2.5h9v11h-9zM6 2.5v11M8.5 5.5h2', chart: 'M3.5 13V8M8 13V3M12.5 13V6',
};
const icon = (name) => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('class', 'ic ic-' + name);
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', PATHS[name]);
  svg.append(path);
  return svg;
};
const language = I18n.locale === 'en' ? 'en-US' : I18n.locale;
const time = (at) => new Date(at).toLocaleTimeString(language);
const moment = (at) => new Date(at).toLocaleString(language, { dateStyle: 'short', timeStyle: 'short' });
const every = (s) => (s % 3600 === 0 ? t('{0} h', s / 3600) : s % 60 === 0 ? t('{0} min', s / 60) : t('{0} s', s));

// ---- o que se sabe ----
let dash = null; // a última mensagem `dashboard`
let prefs = null;
const data = new Map(); // célula → { result, limit }
const views = new Map(); // cartão → CardView
let saved = vscode.getState() || {};
let editing = saved.editing;
const remember = (patch) => { saved = { ...saved, ...patch }; vscode.setState(saved); };

// ---- a página ----
const app = document.getElementById('app');
const filters = el('div', { id: 'filters', role: 'group', 'aria-label': t('Filters') });
const updated = el('span', { id: 'updated' });
const refreshBtn = el('button', { id: 'refresh', class: 'primary', onclick: () => post({ type: dash?.busy ? 'stop' : 'refresh' }) });
const auto = el('select', { id: 'auto', title: t('Refresh by itself'), 'aria-label': t('Refresh by itself'), onchange: () => { const v = auto.value; if (v === 'ask') drawAuto(); post({ type: 'interval', seconds: v === 'ask' ? 'ask' : Number(v) }); } });
const editBtn = el('button', { id: 'edit', 'aria-pressed': 'false', onclick: () => setEditing(!editing) });
const addBtn = el('button', { id: 'add', onclick: () => post({ type: 'add' }) }, [icon('add'), t('Add')]);
const addFilter = el('button', { id: 'addfilter', onclick: () => openForm() }, [icon('filter'), t('Add filter')]);
const bookBtn = el('button', { id: 'notebook', title: t('Point the dashboard to a notebook that was moved, renamed or copied'), onclick: () => post({ type: 'notebook' }) }, [icon('book'), t('Change notebook path…')]);
const keepBtn = el('button', { id: 'keep', text: t('Use as default'), title: t('The values chosen now become the ones the dashboard opens with'), onclick: () => post({ type: 'filter:default' }) });
const exportBtn = el('button', { id: 'export', title: t('Export to an HTML file that opens in any browser, with the charts still interactive'), onclick: () => post({ type: 'export' }) }, [icon('export'), t('Export…')]);
const bar = el('div', { id: 'bar' }, exported
  ? [el('h1', { id: 'name', text: exported.dashboard.name }), filters, el('div', { id: 'tools' }, [updated])]
  : [filters, el('div', { id: 'tools' }, [keepBtn, bookBtn, addFilter, addBtn, updated, auto, refreshBtn, exportBtn, editBtn])]);
const asking = el('span');
const allowAll = el('button', { class: 'primary', onclick: () => post({ type: 'allowAll' }) });
const askBar = el('div', { id: 'waiting', role: 'status', hidden: true }, [icon('lock'), asking, allowAll]);
const canvas = el('div', { id: 'canvas' });
const ghost = el('div', { id: 'ghost', hidden: true });
const welcome = el('div', { id: 'welcome', hidden: true });
const board = el('div', { id: 'board', tabindex: '-1' }, [canvas, welcome]);
canvas.append(ghost);
app.append(bar, askBar, board);

function setEditing(on) {
  editing = on;
  remember({ editing });
  draw();
}

// ---- menus (uma lista que abre embaixo de um botão) ----
let popup = null;
function closePopup(focus) {
  if (!popup) return;
  const { box, anchor, onclose } = popup;
  popup = null;
  box.remove();
  onclose?.();
  if (focus) anchor.focus();
}
function openPopup(anchor, box, onclose) {
  const again = popup?.anchor === anchor;
  closePopup();
  if (again) return false;
  box.classList.add('popup');
  document.body.append(box);
  const a = anchor.getBoundingClientRect();
  const { offsetWidth: w, offsetHeight: h } = box;
  box.style.left = Math.max(4, Math.min(a.left, innerWidth - w - 4)) + 'px';
  box.style.top = (a.bottom + h + 6 > innerHeight && a.top - h - 4 > 0 ? a.top - h - 2 : a.bottom + 2) + 'px';
  popup = { box, anchor, onclose };
  return true;
}
document.addEventListener('pointerdown', (e) => { if (popup && !popup.box.contains(e.target) && !popup.anchor.contains(e.target)) closePopup(); }, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && popup) { e.preventDefault(); e.stopPropagation(); closePopup(true); } }, true);
addEventListener('blur', () => closePopup());
function openMenu(anchor, items) {
  const list = el('div', { class: 'menu', role: 'menu' }, items.map((i) => (i ? el('button', { role: 'menuitem', class: i.on ? 'on' : '', text: i.label, disabled: i.disabled, onclick: () => { closePopup(); i.run(); } }) : el('div', { class: 'sep' }))));
  list.addEventListener('keydown', (e) => {
    const all = [...list.querySelectorAll('button:not(:disabled)')];
    const by = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (!by) return;
    e.preventDefault();
    all[(all.indexOf(document.activeElement) + by + all.length) % all.length].focus();
  });
  if (openPopup(anchor, list)) list.querySelector('button:not(:disabled)')?.focus();
}

// ---- texto (markdown já em HTML): só os elementos conhecidos passam ----
const TAGS = new Set('A B BLOCKQUOTE BR CODE DEL DETAILS DIV EM H1 H2 H3 H4 H5 H6 HR I IMG INPUT KBD LI OL P PRE S SMALL SPAN STRONG SUB SUMMARY SUP TABLE TBODY TD TH THEAD TR UL'.split(' '));
const ATTRS = { A: ['href', 'title'], IMG: ['src', 'alt', 'title', 'width', 'height'], TD: ['align', 'colspan', 'rowspan'], TH: ['align', 'colspan', 'rowspan'], OL: ['start'], INPUT: ['type', 'checked', 'disabled'] };
function sanitize(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const copy = (from, to) => {
    for (const n of from.childNodes) {
      if (n.nodeType === 3) to.append(n.nodeValue);
      if (n.nodeType !== 1) continue;
      if (!TAGS.has(n.tagName)) { if (!/^(SCRIPT|STYLE|TEMPLATE|IFRAME|OBJECT|EMBED|SVG|MATH)$/i.test(n.tagName)) copy(n, to); continue; }
      if (n.tagName === 'INPUT' && n.getAttribute('type') !== 'checkbox') continue;
      const e = document.createElement(n.tagName);
      for (const a of ATTRS[n.tagName] || []) {
        const v = n.getAttribute(a);
        if (v === null || (a === 'href' && !/^(https?:|mailto:)/i.test(v)) || (a === 'src' && !/^data:image\//i.test(v))) continue;
        e.setAttribute(a, v);
      }
      if (n.tagName === 'INPUT') e.disabled = true;
      if (exported && e.hasAttribute('href')) Object.assign(e, { target: '_blank', rel: 'noopener noreferrer' }); // no VS Code, quem abre o link é ele
      copy(n, e);
      to.append(e);
    }
  };
  const out = document.createDocumentFragment();
  copy(doc.body, out);
  return out;
}

/** Copia sem a extensão (num painel exportado). */
async function copyHere(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch { // o navegador não deixa a página usar a área de transferência direto
    const from = document.activeElement;
    const box = el('textarea', { style: 'position:fixed;opacity:0' });
    box.value = text;
    document.body.append(box);
    box.select();
    const done = document.execCommand('copy');
    box.remove();
    from?.focus?.();
    if (!done) throw new Error('copy');
  }
}

// ---- um cartão ----
function createCard(id) {
  let card = null, cell = {};
  let grid = null; // { send, charts, dispose } — a grade e o gráfico, montados com o primeiro resultado
  let drawn = '', shownResult = null, peek = false; // peek: vendo os dados de um cartão de gráfico, só nesta aba
  const title = el('span', { class: 'title' });
  const cut = el('button', { class: 'cut', hidden: true, onclick: () => post({ type: 'limit' }) });
  const more = exported
    ? el('button', { class: 'more', onclick: () => { peek = !peek; paint(); } })
    : el('button', { class: 'more', title: t('Card options'), 'aria-label': t('Card options'), 'aria-haspopup': 'menu', onclick: () => openMenu(more, menu()) }, [icon('more')]);
  const head = el('div', { class: 'head' }, [title, el('span', { class: 'spacer' }), cut, more]);
  const strip = el('div', { class: 'strip', hidden: true });
  const body = el('div', { class: 'body' });
  const cover = el('div', { class: 'cover', hidden: true });
  const root = el('section', { class: 'card', 'data-id': id }, [el('i', { class: 'progress' }), head, strip, el('div', { class: 'stage' }, [body, cover]), ...['e', 's', 'se'].map((d) => el('span', { class: 'grip ' + d, 'data-dir': d }))]);
  canvas.append(root);

  const inner = (message) => {
    if (!exported) post({ type: 'card', id, message });
    else if (message.type === 'copy') copyHere(message.text).then(() => grid?.send({ type: 'copied' }), () => undefined);
  };
  function mount() {
    const host = el('div', { class: 'host' });
    const shadow = host.attachShadow({ mode: 'open' });
    const container = el('div', { style: 'height:100%' });
    shadow.append(el('style', { text: css + chartCss + CARD_CSS }), container);
    body.replaceChildren(host);
    const listeners = new Set();
    const handle = Grid.mount({
      container, i18n: I18n, features: { toolbar: false, limit: false, cancel: false, ...(exported ? { export: false, copyAs: false } : {}) },
      host: { post: (m) => { if (m && m.type !== 'ready' && m.type !== 'view') inner(m); }, onMessage: (cb) => { listeners.add(cb); return () => listeners.delete(cb); } },
    });
    const send = (m) => { for (const cb of [...listeners]) cb(m); };
    if (prefs) send(prefs);
    const charts = attachCharts({ root: shadow.querySelector('.dbgrid'), post: (m) => { if (['streets', 'tile', 'copy', 'allRows'].includes(m.type)) inner(m); }, onLayout: () => undefined, fixed: true, alone: !!exported, state: { charts: card.config ? [card.config] : [], view: card.config?.id ?? 'table', mapPrefs: prefs?.map } });
    grid = { send, charts, shadow, dispose() { charts.dispose(); handle.dispose(); listeners.clear(); } };
  }
  const unmount = () => { grid?.dispose(); grid = null; shownResult = null; };

  function label() {
    if (card.title) return card.title;
    if (card.show === 'text') return card.name || t('Text');
    if (card.config) return Charts.labelOf(card.config, [card.config]);
    return card.name || (card.show === 'chart' ? t('Chart') : t('Table')); // sem o notebook, não se sabe o título do gráfico
  }

  function menu() {
    const has = data.has(card.source) && card.show !== 'text';
    const sameCell = (card.charts || []).filter((c) => c.id !== card.chart);
    return [
      ...(card.show === 'chart' && has ? [{ label: peek ? t('Show chart') : t('Show data'), run: () => { peek = !peek; paint(); } }] : []),
      ...(has ? [{ label: t('Export…'), run: () => inner({ type: 'export' }) }] : []),
      ...(card.show !== 'text' ? [{ label: t('Row limit…'), run: () => post({ type: 'limit' }) }] : []),
      { label: t('Open in the notebook'), run: () => post({ type: 'open', id }) },
      ...(editing ? [
        null,
        { label: t('Rename…'), run: () => post({ type: 'title', id }) },
        ...(card.show !== 'text' ? [
          ...sameCell.map((c) => ({ label: t('Change to: {0}', Charts.labelOf(c, card.charts)), run: () => post({ type: 'show', id, chart: c.id }) })),
          ...(card.show === 'chart' ? [{ label: t('Change to: {0}', t('Table')), run: () => post({ type: 'show', id }) }] : []),
        ] : []),
        { label: t('Remove from the dashboard'), run: () => post({ type: 'remove', id }) },
      ] : []),
    ];
  }

  /** Um aviso no lugar do conteúdo. */
  function say(kind, text, actions = []) {
    cover.className = 'cover ' + kind;
    cover.replaceChildren(...[kind === 'busy' ? el('span', { class: 'spin' }) : kind === 'ask' ? icon('lock') : kind === 'waiting' ? icon('filter') : kind === 'idle' ? undefined : icon('error'), el('div', { class: 'msg', text }), actions.length > 0 ? el('div', { class: 'acts' }, actions) : undefined].filter(Boolean));
    cover.hidden = false;
  }
  const openBtn = () => el('button', { text: t('Open in the notebook'), onclick: () => post({ type: 'open', id }) });

  function paint() {
    const name = label();
    title.textContent = name;
    title.title = [name, [card.notebook, card.name].filter(Boolean).join(' › '), !cell.at || cell.state !== 'ok' ? '' : exported ? t('Data from {0}', moment(cell.at)) : t('Updated at {0} ({1} ms)', time(cell.at), num(cell.ms ?? 0))].filter(Boolean).join('\n');
    if (exported) {
      more.hidden = card.show !== 'chart';
      more.title = peek ? t('Show chart') : t('Show data');
      more.setAttribute('aria-label', more.title);
      more.replaceChildren(icon(peek ? 'chart' : 'table'));
    }
    root.setAttribute('aria-label', name);
    root.dataset.show = card.show;
    root.dataset.state = card.problem ? 'problem' : card.show === 'text' ? 'ok' : cell.state || 'idle';
    head.tabIndex = editing ? 0 : -1;
    head.title = editing ? t('Drag to move. With the keyboard: arrows move, Shift+arrows resize, Delete removes.') : '';
    strip.hidden = true;
    cover.hidden = true;
    if (card.problem) {
      unmount();
      body.replaceChildren();
      cut.hidden = true;
      say('problem', card.problem, [
        card.absent && el('button', { class: 'primary', text: t('Locate the notebook…'), onclick: () => post({ type: 'notebook', path: card.notebook }) }),
        editing && el('button', { text: t('Remove from the dashboard'), onclick: () => post({ type: 'remove', id }) }),
      ].filter(Boolean));
      return;
    }
    if (card.show === 'text') {
      cut.hidden = true;
      if (grid) unmount();
      const key = 'text' + (card.html ?? '') + '\0' + card.text;
      if (drawn !== key) {
        drawn = key;
        const text = el('div', { class: card.html === undefined ? 'md plain' : 'md' });
        if (card.html === undefined) text.textContent = card.text; else text.append(sanitize(card.html));
        body.replaceChildren(text);
      }
      return;
    }
    drawn = '';
    const got = data.get(card.source);
    const busy = cell.state === 'running' || cell.state === 'queued';
    root.classList.toggle('working', busy);
    root.classList.toggle('outdated', busy && !!cell.outdated);
    cut.hidden = !got || !cell.truncated || (card.config?.type === 'kpi' && !peek); // o KPI só usa a primeira linha
    if (!cut.hidden) {
      cut.textContent = t('first {0} rows', num(got.result.rows.length));
      cut.title = exported ? t('The query has more rows: charts and totals here use only the first {0}.', num(got.result.rows.length)) : t('The query has more rows than the limit: charts and totals here use only the first {0}. Click to change the limit.', num(got.result.rows.length));
    }
    if (!got) {
      unmount();
      body.replaceChildren();
      if (busy) say('busy', cell.state === 'queued' ? t('Waiting…') : t('Running…'));
      else if (cell.state === 'ask') say('ask', cell.message, [el('button', { class: 'primary', text: t('Allow…'), onclick: () => post({ type: 'allow', id }) }), openBtn()]);
      else if (cell.state === 'refused') say('refused', t('A dashboard only runs cells that read. {0}', cell.message), [openBtn()]);
      else if (cell.state === 'waiting') say('waiting', cell.message);
      else if (cell.state === 'error') say('failed', cell.message, [el('button', { text: t('Try again'), onclick: () => post({ type: 'refresh' }) }), openBtn()]);
      else say('idle', t('Not updated yet.'), [el('button', { text: t('Refresh'), onclick: () => post({ type: 'refresh' }) })]);
      return;
    }
    if (cell.state === 'error') {
      strip.hidden = false;
      const text = exported ? t('The last update failed: this data is from before it.') : t('Not updated: {0}', cell.message);
      strip.replaceChildren(icon('error'), el('span', { text, title: exported ? text : cell.message }));
    }
    if (got.result.columns.length === 0) {
      unmount();
      body.replaceChildren();
      say('idle', t('This cell returns no table to show.'), [openBtn()]);
      return;
    }
    const first = !grid;
    if (first) mount();
    if (card.config) grid.charts.receive({ charts: [card.config] });
    if (first || shownResult !== got.result) {
      const m = { type: 'result', title: name, result: got.result, limit: got.limit, ...(first ? {} : { keepScroll: true }) };
      shownResult = got.result;
      grid.send(m);
      // uma tabela dinâmica precisa saber do corte: os totais dela sairiam errados
      grid.charts.result(card.config?.type === 'pivot' ? { ...got.result, truncated: !!cell.truncated } : got.result, got.limit);
    }
    grid.charts.show(card.config && !peek ? card.config.id : 'table');
  }

  return {
    root, head,
    get card() { return card; },
    get grid() { return grid; },
    update(next, state) {
      if (card && (card.show !== next.show || card.chart !== next.chart || card.source !== next.source)) { unmount(); peek = false; }
      card = next;
      cell = state || {};
      paint();
    },
    message(m) { if (m.type === 'tile') grid?.charts.tile(m); else if (m.type === 'map') grid?.charts.map(m); else grid?.send(m); },
    prefs(p) { grid?.send(p); if (p.map) grid?.charts.map(p.map); },
    dispose() { unmount(); root.remove(); },
  };
}

// ---- disposição ----
let moving = null; // o que está sendo arrastado: { id, dir, start, layout, ... }
const narrow = () => board.clientWidth < NARROW;
const step = () => (canvas.clientWidth + GAP) / L.COLUMNS;
const rect = (c) => ({ left: c.x * step(), top: c.y * (ROW + GAP), width: c.w * step() - GAP, height: c.h * (ROW + GAP) - GAP });
const put = (e, r) => { e.style.transform = `translate(${r.left}px, ${r.top}px)`; e.style.width = r.width + 'px'; e.style.height = r.height + 'px'; };
function arrange(cards = dash?.cards || []) {
  const at = narrow() ? L.stack(cards) : cards;
  document.body.classList.toggle('stacked', narrow());
  for (const c of at) {
    const view = views.get(c.id);
    if (view && moving?.id !== c.id) put(view.root, rect(c));
  }
  canvas.style.height = L.rowsOf(at) * (ROW + GAP) + (moving ? 200 : 0) + 'px';
}

let settling = null; // a disposição que a extensão ainda está gravando
/** Um painel que saiu da extensão antes de ela gravar a disposição nova não leva os cartões de volta para onde estavam. */
function settled(m) {
  if (!settling) return;
  const at = new Map(settling.cards.map((c) => [c.id, c]));
  const old = m.cards.filter((c) => { const s = at.get(c.id); return s && (s.x !== c.x || s.y !== c.y || s.w !== c.w || s.h !== c.h); });
  if (old.length === 0 || Date.now() > settling.until) { settling = null; return; }
  for (const c of old) { const { x, y, w, h } = at.get(c.id); Object.assign(c, { x, y, w, h }); }
}
/** Guarda a disposição nova (a extensão grava no arquivo e devolve o painel). */
function commit(cards) {
  const same = cards.every((c) => { const old = dash.cards.find((o) => o.id === c.id); return old.x === c.x && old.y === c.y && old.w === c.w && old.h === c.h; });
  if (!same) {
    dash.cards = cards;
    settling = { cards, until: Date.now() + 2000 };
    post({ type: 'layout', cards: cards.map(({ id, x, y, w, h }) => ({ id, x, y, w, h })) });
  }
  arrange();
}

canvas.addEventListener('pointerdown', (e) => {
  if (!editing || e.button !== 0 || narrow() || moving) return;
  const root = e.target.closest('.card');
  const grip = e.target.closest('.grip');
  if (!root || (!grip && (!e.target.closest('.head') || e.target.closest('button')))) return;
  e.preventDefault();
  closePopup();
  const id = root.dataset.id;
  const card = dash.cards.find((c) => c.id === id);
  moving = { id, dir: grip?.dataset.dir, x: e.clientX, y: e.clientY + board.scrollTop, from: rect(card), next: dash.cards, last: e };
  root.classList.add('moving');
  ghost.hidden = false;
  put(ghost, moving.from);
  root.setPointerCapture(e.pointerId);
  const done = (keep) => {
    root.removeEventListener('pointermove', move);
    root.removeEventListener('pointerup', up);
    root.removeEventListener('pointercancel', cancel);
    document.removeEventListener('keydown', key, true);
    cancelAnimationFrame(raf);
    const { next } = moving;
    moving = null;
    root.classList.remove('moving');
    ghost.hidden = true;
    if (keep) commit(next); else arrange();
    if (keep) views.get(id)?.head.focus({ preventScroll: true });
    if (late) { const m = late; late = null; receive(m); }
  };
  const move = (ev) => {
    moving.last = ev;
    const dx = ev.clientX - moving.x, dy = ev.clientY + board.scrollTop - moving.y;
    const f = moving.from;
    const r = moving.dir
      ? { ...f, width: moving.dir.includes('e') ? Math.max(step() * 2 - GAP, f.width + dx) : f.width, height: moving.dir.includes('s') ? Math.max(ROW, f.height + dy) : f.height }
      : { ...f, left: Math.max(0, Math.min(canvas.clientWidth - f.width, f.left + dx)), top: Math.max(0, f.top + dy) };
    put(root, r);
    const change = moving.dir ? { w: (r.width + GAP) / step(), h: (r.height + GAP) / (ROW + GAP) } : { x: r.left / step(), y: r.top / (ROW + GAP) };
    moving.next = L.place(dash.cards, id, change);
    put(ghost, rect(moving.next.find((c) => c.id === id)));
    arrange(moving.next);
  };
  const up = () => done(true);
  const cancel = () => done(false);
  const key = (ev) => { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); done(false); } };
  // perto da borda, a página rola sozinha
  let raf = 0;
  const roll = () => {
    const area = board.getBoundingClientRect();
    const y = moving.last.clientY;
    const by = y > area.bottom - 40 ? 10 : y < area.top + 30 ? -10 : 0;
    const before = board.scrollTop;
    if (by) board.scrollTop += by;
    if (board.scrollTop !== before) move(moving.last);
    raf = requestAnimationFrame(roll);
  };
  raf = requestAnimationFrame(roll);
  root.addEventListener('pointermove', move);
  root.addEventListener('pointerup', up);
  root.addEventListener('pointercancel', cancel);
  document.addEventListener('keydown', key, true);
});

canvas.addEventListener('keydown', (e) => {
  const head = e.target.closest?.('.head');
  if (!editing || !head || e.target !== head || e.ctrlKey || e.metaKey || e.altKey) return;
  const id = head.closest('.card').dataset.id;
  if (e.key === 'Delete') { e.preventDefault(); post({ type: 'remove', id }); return; }
  const by = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
  if (!by || narrow()) return;
  e.preventDefault();
  const card = dash.cards.find((c) => c.id === id);
  // um passo que a arrumação desfaria (descer sem ter o que subir no lugar) vai até o primeiro que muda alguma coisa
  for (let n = 1; n <= 60; n++) {
    const next = L.place(dash.cards, id, e.shiftKey ? { w: card.w + by[0] * n, h: card.h + by[1] * n } : { x: card.x + by[0] * n, y: card.y + by[1] * n });
    const c = next.find((x) => x.id === id);
    if (c.x === card.x && c.y === card.y && c.w === card.w && c.h === card.h) continue;
    commit(next);
    views.get(id)?.root.scrollIntoView({ block: 'nearest' });
    return;
  }
});

// ---- filtros ----
const waiting = new Map(); // filtro → o que a pessoa acabou de escolher e ainda não foi mandado
const timers = new Map();
const valuesOf = (f) => waiting.get(f.name) ?? f.selected;
function choose(f, values, wait = 0) {
  waiting.set(f.name, values);
  clearTimeout(timers.get(f.name));
  const send = () => {
    clearTimeout(timers.get(f.name));
    timers.delete(f.name);
    if (!waiting.has(f.name)) return;
    const now = dash.filters.find((x) => x.name === f.name);
    if (now) now.selected = waiting.get(f.name);
    waiting.delete(f.name);
    remember({ selected: { ...(saved.selected || {}), [f.name]: values } });
    post({ type: 'filter', name: f.name, values });
  };
  if (wait) timers.set(f.name, setTimeout(send, wait)); else send();
}
/** Obrigatório e sem nada escolhido: as consultas que o usam estão esperando. */
const pending = (f) => !!f.required && valuesOf(f).length === 0;
const labelOfValue = (f, v) => {
  const known = f.options?.items.find((o) => L.same(o.value, v))?.label;
  const day = known === undefined && f.type === 'date' && /^(\d{4})-(\d\d)-(\d\d)$/.exec(v);
  return known ?? (day ? new Date(+day[1], day[2] - 1, +day[3]).toLocaleDateString(language) : String(v));
};
const labelsOf = (f, values) => (values.length <= 2 ? values.map((v) => labelOfValue(f, v)).join(', ') : tn('{0} chosen', '{0} chosen', values.length));

/** A lista de opções com busca: a de um filtro, que abre embaixo dele, e a do valor padrão, no formulário. `now()` = `{ options, chosen }` do momento. */
function optionList({ multiple, now, onpick }) {
  const typed = el('input', { type: 'text', placeholder: t('Search'), 'aria-label': t('Search'), spellcheck: 'false' });
  const list = el('div', { class: 'opts', role: 'listbox' });
  const pick = (v) => {
    const cur = now().chosen;
    onpick(v === undefined ? [] : multiple() ? L.toggle(cur, v) : L.has(cur, v) ? [] : [v]);
  };
  const row = (v, text, extra) => {
    const on = L.has(now().chosen, v);
    return el('button', { type: 'button', role: 'option', 'aria-selected': String(on), class: (on ? 'on ' : '') + (extra || ''), title: text, onclick: () => pick(v) }, [el('span', { class: multiple() ? 'box' : 'dot' }), el('span', { class: 'ot', text })]);
  };
  const fill = () => {
    list.setAttribute('aria-multiselectable', String(multiple()));
    const at = [...list.children].indexOf(document.activeElement);
    const { options, chosen } = now();
    const items = options?.items ?? [];
    const found = L.search(items, typed.value);
    // o que está escolhido e não está mais nas opções continua à vista, para dar para tirar
    const lost = typed.value ? [] : chosen.filter((v) => !items.some((o) => L.same(o.value, v)));
    list.replaceChildren(
      ...lost.map((v) => row(v, String(v), 'lost')), ...found.slice(0, SHOWN).map((o) => row(o.value, o.label)),
      ...(found.length > SHOWN ? [el('div', { class: 'note', text: tn('{1} more: type to search.', '{1} more: type to search.', found.length - SHOWN, num(found.length - SHOWN)) })] : []),
      ...(items.length === 0 && lost.length === 0 ? [el('div', { class: 'note', text: options?.problem || (options?.state === 'ok' ? t('No options.') : t('Loading…')) })] : found.length === 0 ? [el('div', { class: 'note', text: t('Nothing found.') })] : []),
    );
    clear.disabled = chosen.length === 0;
    if (at >= 0) list.children[at]?.focus?.();
  };
  const clear = el('button', { type: 'button', class: 'link', text: t('Clear'), onclick: () => pick(undefined) });
  const foot = el('div', { class: 'foot' }, [clear]);
  const box = el('div', { class: 'choices' }, [typed, list, foot]);
  typed.addEventListener('input', fill);
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target === typed) e.preventDefault(); // no formulário, Enter na busca não salva o filtro
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const all = [typed, ...list.querySelectorAll('button')];
    const i = all.indexOf(document.activeElement);
    all[Math.max(0, Math.min(all.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))].focus();
  });
  return { box, typed, foot, fill };
}

function listPopup(f, anchor, summary) {
  const now = () => dash.filters.find((x) => x.name === f.name) ?? f;
  const { box, typed, foot, fill } = optionList({
    multiple: () => !!f.multiple,
    now: () => ({ options: now().options, chosen: valuesOf(now()) }),
    onpick(next) {
      choose(now(), next, f.multiple ? 700 : 0);
      summary();
      if (f.multiple) fill(); else closePopup(true);
    },
  });
  const allow = f.options?.state === 'ask' ? el('button', { class: 'primary', text: t('Allow…'), onclick: () => { closePopup(); post({ type: 'allow', id: f.name }); } }) : undefined;
  if (allow) foot.append(allow);
  fill();
  if (openPopup(anchor, box, () => { anchor.setAttribute('aria-expanded', 'false'); if (waiting.has(f.name)) choose(now(), waiting.get(f.name)); })) { anchor.setAttribute('aria-expanded', 'true'); typed.focus(); popup.fill = fill; }
}

const controls = new Map(); // filtro → { key, root, update }
function createFilter(f) {
  const name = f.label || f.name;
  const now = () => dash.filters.find((x) => x.name === f.name) ?? f;
  const clear = el('button', { class: 'clear', title: t('Clear {0}', name), 'aria-label': t('Clear {0}', name), onclick: () => { choose(now(), []); update(); } }, [icon('close')]);
  const config = el('button', { class: 'config', title: t('Change the filter {0}', name), 'aria-label': t('Change the filter {0}', name), onclick: () => openForm(now()) }, [icon('edit')]);
  const back = el('button', { class: 'clear back', onclick: () => { choose(now(), now().default); update(); input.focus(); } }, [icon('undo')]);
  const unused = el('span', { class: 'unused', text: '⚠' });
  let input, update;
  const mark = () => {
    input.classList.toggle('pending', pending(now()));
    const usual = now().default ?? [];
    back.hidden = usual.length === 0 || L.sameChoices(valuesOf(now()), usual);
    if (!back.hidden) { back.title = t('Back to the default: {0}', labelsOf(now(), usual)); back.setAttribute('aria-label', back.title); }
  };
  if (f.type === 'list') {
    const text = el('span', { class: 'fv' });
    input = el('button', { class: 'pick', 'aria-haspopup': 'listbox', 'aria-expanded': 'false', onclick: () => listPopup(now(), input, update) }, [text, icon('down')]);
    update = () => {
      const v = valuesOf(now());
      text.textContent = v.length === 0 ? (f.required ? t('Choose…') : t('All')) : labelsOf(now(), v);
      input.title = [name, pending(now()) && t('Required'), ...v.slice(0, 30).map((x) => labelOfValue(now(), x))].filter(Boolean).join('\n');
      input.classList.toggle('bad', now().options?.state === 'error' || now().options?.state === 'ask');
      clear.hidden = v.length === 0;
      mark();
    };
  } else {
    input = el('input', { type: f.type, 'aria-label': name, 'aria-required': f.required ? 'true' : undefined, placeholder: f.required ? t('Required') : f.type === 'text' ? t('Any') : undefined, step: f.type === 'number' ? 'any' : undefined });
    const read = () => { const s = input.value.trim(); return s === '' ? [] : [f.type === 'number' ? Number(s) : s]; };
    const send = (wait) => { if (JSON.stringify(read()) !== JSON.stringify(valuesOf(now()))) choose(now(), read(), wait); clear.hidden = read().length === 0; mark(); };
    input.addEventListener('input', () => { if (input.validity.badInput) return; if (f.type === 'date' && input.value && Number(input.value.slice(0, 4)) < 1000) return; send(700); });
    input.addEventListener('change', () => { if (!input.validity.badInput) send(0); });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && waiting.has(f.name)) choose(now(), waiting.get(f.name)); });
    update = () => {
      const v = valuesOf(now())[0];
      if (document.activeElement !== input || v === undefined) input.value = v ?? '';
      clear.hidden = v === undefined;
      mark();
    };
  }
  const root = el('div', { class: 'filter', 'data-name': f.name }, [el('span', { class: 'fl', text: name }, [f.required && el('span', { class: 'req', text: ' *', title: t('Required'), 'aria-hidden': 'true' })]), input, clear, back, unused, config]);
  return {
    root,
    update() {
      update();
      const cards = dash.cards.some((c) => c.filters.includes(f.name.toLowerCase())) || dash.filters.some((x) => x.uses.includes(f.name.toLowerCase()));
      unused.hidden = cards || dash.cards.length === 0;
      unused.title = t('No query of this dashboard uses this filter yet. In the cell, write: {0}', snippet(f));
      if (popup?.anchor === input) popup.fill?.();
    },
  };
}
const snippet = (f) => (f.type === 'list' && f.multiple ? `[[AND ${t('column')} IN ({{${f.name}}})]]` : f.type === 'text' ? `[[AND ${t('column')} LIKE '%{{${f.name}}}%']]` : `[[AND ${t('column')} = {{${f.name}}}]]`);

/** Num painel exportado: o que estava escolhido, só para ler. */
function drawChosen() {
  filters.replaceChildren(...dash.filters.map((f) => {
    const texts = f.values.map((v) => { const at = f.type === 'date' && /^(\d{4})-(\d\d)-(\d\d)$/.exec(v); return at ? new Date(+at[1], at[2] - 1, +at[3]).toLocaleDateString(language) : v; });
    const text = texts.length === 0 ? (f.required ? '—' : t('All')) : texts.slice(0, 3).join(', ') + (texts.length > 3 ? ` +${num(texts.length - 3)}` : '');
    return el('div', { class: 'filter' }, [el('span', { class: 'fl', text: f.label }), el('span', { class: 'fv', text, title: [f.label, ...texts.slice(0, 30)].join('\n') })]);
  }));
  filters.hidden = dash.filters.length === 0;
  updated.textContent = dash.updatedAt > 0 ? t('Data from {0}', moment(dash.updatedAt)) : '';
}

function drawFilters() {
  const keys = new Set(dash.filters.map((f) => f.name));
  for (const [name, c] of controls) if (!keys.has(name)) { c.root.remove(); controls.delete(name); }
  for (const f of dash.filters) {
    const key = JSON.stringify([f.type, f.label, f.multiple, f.required, f.from, f.value, f.text]);
    let c = controls.get(f.name);
    if (!c || c.key !== key) {
      const next = Object.assign(createFilter(f), { key });
      if (c) c.root.replaceWith(next.root);
      controls.set(f.name, (c = next));
    }
    if (filters.children[dash.filters.indexOf(f)] !== c.root) filters.insertBefore(c.root, filters.children[dash.filters.indexOf(f)] ?? null);
    c.update();
  }
}

// ---- formulário de um filtro ----
let form = null; // { dialog, columns(m), problem(text) }
function openForm(f) {
  closePopup();
  form?.dialog.remove();
  const field = (label, input, hint) => el('label', { class: 'field' }, [el('span', { text: label }), input, hint]);
  const names = el('datalist', { id: 'cited' }, dash.cited.map((n) => el('option', { value: n })));
  const name = el('input', { type: 'text', name: 'name', value: f?.name ?? dash.cited[0] ?? '', list: 'cited', spellcheck: 'false', required: true });
  const label = el('input', { type: 'text', name: 'label', value: f?.label ?? '' });
  const type = el('select', { name: 'type' }, Object.entries({ list: t('List of values'), text: t('Text'), number: t('Number'), date: t('Date') }).map(([value, text]) => el('option', { value, text })));
  type.value = f?.type ?? 'list';
  const cellSel = el('select', { name: 'cell' }, [el('option', { value: '', text: t('Loading…') })]);
  const value = el('select', { name: 'value' });
  const text = el('select', { name: 'text' });
  const status = el('div', { class: 'status', role: 'status' });
  const multiple = el('input', { type: 'checkbox', name: 'multiple' });
  multiple.checked = f ? !!f.multiple : true;
  const required = el('input', { type: 'checkbox', name: 'required' });
  required.checked = !!f?.required;
  // o valor padrão: numa lista, as opções da célula escolhida; nos outros tipos, uma caixa do tipo
  let usual = f?.default ?? [];
  let offered = f?.options?.items.length ? { items: f.options.items, state: 'ok' } : { items: [] };
  const usualText = el('span', { class: 'fv' });
  const usualPick = el('button', { type: 'button', class: 'pick', name: 'default', 'aria-haspopup': 'listbox', 'aria-expanded': 'false', onclick: () => openUsual(usualList.box.hidden) }, [usualText, icon('down')]);
  const usualList = optionList({ multiple: () => multiple.checked, now: () => ({ options: offered, chosen: usual }), onpick(next) { usual = next; showUsual(); if (!multiple.checked) { openUsual(false); usualPick.focus(); } } });
  usualList.box.hidden = true;
  usualList.box.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); openUsual(false); usualPick.focus(); } }); // fecha a lista, e não o formulário
  const usualInput = el('input', { type: 'text', name: 'default' });
  const usualField = el('div', { class: 'field' }, [el('span', { text: t('Default value') }), usualPick, usualList.box, usualInput, el('span', { class: 'hint', text: t('Already chosen when the dashboard opens. Whoever opens it can choose another.') })]);
  const openUsual = (on) => { usualList.box.hidden = !on; usualPick.setAttribute('aria-expanded', String(on)); if (on) { usualList.fill(); usualList.typed.focus(); } };
  const showUsual = () => {
    const isList = type.value === 'list';
    usualPick.hidden = !isList;
    usualInput.hidden = isList;
    if (!isList) return openUsual(false);
    if (!multiple.checked) usual = usual.slice(0, 1);
    usualText.textContent = usual.length === 0 ? t('No default') : labelsOf({ options: offered }, usual);
    usualList.fill();
  };
  const readUsual = () => { if (type.value === 'list') return usual; const s = usualInput.value.trim(); return s === '' ? [] : [type.value === 'number' ? Number(s) : s]; };
  /** Outro tipo: o que estava escolhido só fica se for o do filtro como ele é. */
  const retype = () => {
    usual = f && f.type === type.value ? f.default ?? [] : [];
    if (type.value !== 'list') Object.assign(usualInput, { type: type.value, step: type.value === 'number' ? 'any' : '', value: usual[0] ?? '' });
    showUsual();
  };
  /** Pede as opções que a célula e as colunas escolhidas dariam. */
  const offer = () => {
    const c = chosen();
    if (!c || !value.value) return;
    offered = { items: [], state: 'running' };
    showUsual();
    post({ type: 'filter:options', notebook: c.notebook, index: c.index, value: value.value, text: text.value });
  };
  const code = el('code');
  const help = el('div');
  const users = el('div', { class: 'users' });
  const problem = el('div', { class: 'bad', role: 'alert', hidden: true });
  let cells = [];
  const chosen = () => cells[Number(cellSel.value)];
  const listOnly = el('div', { class: 'group' }, [
    field(t('Cell that returns the options'), cellSel), status,
    el('div', { class: 'two' }, [field(t('Column of the value'), value), field(t('Column of the text'), text)]),
    el('label', { class: 'check' }, [multiple, el('span', { text: t('Allow choosing more than one') })]),
  ]);
  const show = () => {
    listOnly.hidden = type.value !== 'list';
    help.textContent = required.checked
      ? t('In the query of each cell, write where the value goes. The part between [[ and ]] is left out only in the notebook, where nothing is chosen:')
      : t('In the query of each cell, write where the value goes. The part between [[ and ]] is left out when nothing is chosen:');
    code.textContent = snippet({ name: name.value.trim() || t('name'), type: type.value, multiple: multiple.checked });
    const own = dash.cards.filter((c) => c.filters.includes(name.value.trim().toLowerCase()));
    users.textContent = own.length > 0 ? t('Used by: {0}', [...new Set(own.map((c) => views.get(c.id)?.root.getAttribute('aria-label')))].join(', ')) : t('No card uses it yet.');
  };
  const fill = (select, columns, current, blank) => {
    select.replaceChildren(...(blank ? [el('option', { value: '', text: blank })] : []), ...columns.map((c) => el('option', { value: c, text: c })));
    if (current && !columns.includes(current)) select.append(el('option', { value: current, text: current }));
    select.value = current ?? (blank ? '' : columns[0] ?? '');
  };
  const probe = () => {
    const c = chosen();
    if (!c) return;
    status.textContent = t('Reading the columns…');
    post({ type: 'filter:probe', notebook: c.notebook, index: c.index });
  };
  // outra célula ou outra coluna: os valores de antes não são dela
  cellSel.addEventListener('change', () => { fill(value, []); fill(text, [], '', t('The same')); usual = []; offered = { items: [] }; showUsual(); probe(); });
  value.addEventListener('change', () => { usual = []; offer(); });
  text.addEventListener('change', offer);
  type.addEventListener('input', retype);
  multiple.addEventListener('input', showUsual);
  for (const e of [name, type, multiple, required]) e.addEventListener('input', show);
  const save = el('button', { class: 'primary', type: 'submit', text: t('Save') });
  const dialog = el('dialog', { id: 'form', 'aria-label': f ? t('Filter {0}', f.label || f.name) : t('New filter') }, [
    el('form', { method: 'dialog', onsubmit: (e) => {
      e.preventDefault();
      const c = chosen();
      const filter = { name: name.value.trim(), label: label.value.trim(), type: type.value, ...(required.checked ? { required: true } : {}), ...(readUsual().length > 0 ? { default: readUsual() } : {}) };
      if (type.value === 'list') Object.assign(filter, { from: c ? { notebook: c.notebook, index: c.index, cell: c.cell } : f?.from, value: value.value, text: text.value, multiple: multiple.checked });
      problem.hidden = true;
      post({ type: 'filter:save', filter, original: f?.name });
    } }, [
      el('h2', { text: f ? t('Filter {0}', f.label || f.name) : t('New filter') }), names,
      el('div', { class: 'two' }, [field(t('Name in the queries'), name), field(t('Label'), label)]),
      field(t('Kind'), type), listOnly, usualField,
      el('label', { class: 'check' }, [required, el('span', { text: t('Required: the queries that use it wait until a value is chosen') })]),
      el('div', { class: 'help' }, [help, el('div', { class: 'code' }, [code, el('button', { type: 'button', text: t('Copy'), onclick: (e) => { post({ type: 'copyText', text: code.textContent }); e.target.textContent = t('Copied'); } })]), users]),
      problem,
      el('div', { class: 'foot' }, [
        f && el('button', { type: 'button', class: 'danger', text: t('Remove filter'), onclick: () => { post({ type: 'filter:remove', name: f.name }); dialog.close(); } }),
        f && dash.filters.length > 1 && el('button', { type: 'button', text: '◀', title: t('Move left'), 'aria-label': t('Move left'), onclick: () => post({ type: 'filter:order', name: f.name, by: -1 }) }),
        f && dash.filters.length > 1 && el('button', { type: 'button', text: '▶', title: t('Move right'), 'aria-label': t('Move right'), onclick: () => post({ type: 'filter:order', name: f.name, by: 1 }) }),
        el('span', { class: 'spacer' }), el('button', { type: 'button', text: t('Cancel'), onclick: () => dialog.close() }), save,
      ]),
    ]),
  ]);
  dialog.addEventListener('close', () => { dialog.remove(); form = null; });
  document.body.append(dialog);
  form = {
    dialog,
    cells(list) {
      cells = list;
      const books = new Set(list.map((c) => c.notebook));
      cellSel.replaceChildren(el('option', { value: '', text: list.length > 0 ? t('Choose a cell') : t('Add a card first: the options come from the notebooks of the dashboard.') }), ...list.map((c, i) => el('option', { value: i, text: [books.size > 1 ? c.notebook : '', c.label, c.text].filter(Boolean).join(' · ').slice(0, 110) })));
      const at = f?.from ? list.findIndex((c) => c.notebook === f.from.notebook && c.cell === f.from.cell) : -1;
      if (at >= 0) { cellSel.value = String(at); probe(); }
    },
    columns(m) {
      const c = chosen();
      if (!c || c.notebook !== m.notebook || c.index !== m.index) return;
      if (m.cell) c.cell = m.cell;
      status.textContent = m.problem ?? '';
      status.classList.toggle('bad', !!m.problem);
      const columns = (m.columns ?? []).map((x) => x.name);
      const same = f?.from && f.from.notebook === c.notebook && f.from.cell === c.cell;
      fill(value, columns, same ? f.value : undefined);
      fill(text, columns, same ? f.text ?? '' : '', t('The same'));
      if (m.problem) { offered = { items: [], problem: m.problem }; showUsual(); } else offer();
    },
    options(m) {
      const c = chosen();
      if (!c || c.notebook !== m.notebook || c.index !== m.index || value.value !== m.value || text.value !== (m.text ?? '')) return; // já é outra escolha
      offered = { items: m.items, problem: m.problem, state: 'ok' };
      showUsual();
    },
    problem(message) { problem.textContent = message; problem.hidden = false; },
  };
  fill(text, [], '', t('The same'));
  retype();
  show();
  dialog.showModal();
  (f ? label : name).focus();
  post({ type: 'filter:cells' });
}

// ---- desenhar ----
function drawAuto() {
  const now = dash.refresh;
  const list = [...new Set([...REFRESH, now])].sort((a, b) => a - b);
  auto.replaceChildren(...list.map((s) => el('option', { value: s, text: s === 0 ? t('No auto refresh') : t('Every {0}', every(s)) })), el('option', { value: 'ask', text: t('Other interval…') }));
  auto.value = String(now);
  auto.classList.toggle('on', now > 0);
}

/** A barra de cima e o aviso de permissões. */
function drawBar(usable) {
  document.body.classList.toggle('editing', editing && usable);
  bar.hidden = !usable;
  canvas.classList.toggle('off', !usable);
  addBtn.hidden = addFilter.hidden = !editing;
  bookBtn.hidden = !editing || !(dash.cards.length > 0 || dash.filters.some((f) => f.from));
  bookBtn.classList.toggle('wanted', dash.cards.some((c) => c.absent));
  addFilter.classList.toggle('wanted', dash.cited.length > 0);
  addFilter.title = dash.cited.length > 0 ? t('The queries use filters that this dashboard does not have yet: {0}', dash.cited.join(', ')) : '';
  keepBtn.hidden = !editing || dash.filters.length === 0;
  keepBtn.disabled = dash.filters.every((f) => L.sameChoices(f.selected, f.default ?? [])); // o painel já abre assim
  exportBtn.hidden = !!editing || dash.cards.length === 0;
  editBtn.textContent = editing ? t('Done') : t('Edit');
  editBtn.setAttribute('aria-pressed', String(!!editing));
  refreshBtn.replaceChildren(icon(dash.busy ? 'stop' : 'refresh'), dash.busy ? t('Stop') : t('Refresh'));
  updated.textContent = dash.busy ? t('Updating…') : dash.updatedAt > 0 ? t('Updated at {0}', time(dash.updatedAt)) : '';
  askBar.hidden = !usable || !dash.waiting;
  if (!askBar.hidden) {
    asking.textContent = tn('{0} cell is waiting for your permission to run.', '{0} cells are waiting for your permission to run.', dash.waiting);
    allowAll.textContent = dash.waiting > 1 ? t('Allow all…') : t('Allow…');
  }
  drawAuto();
  drawFilters();
}

function draw() {
  if (!dash) return;
  if (editing === undefined) editing = dash.cards.length === 0;
  const usable = !dash.problem;
  if (exported) drawChosen(); else drawBar(usable);
  const ids = new Set(dash.cards.map((c) => c.id));
  for (const [id, v] of views) if (!ids.has(id)) { v.dispose(); views.delete(id); }
  for (const c of dash.cards) {
    let v = views.get(c.id);
    const fresh = !v;
    if (!v) views.set(c.id, (v = createCard(c.id)));
    if (fresh) { put(v.root, rect(c)); }
    v.update(c, dash.cells[c.source]);
  }
  arrange();
  welcome.hidden = usable && dash.cards.length > 0;
  if (!welcome.hidden) {
    welcome.replaceChildren(...(dash.problem
      ? [el('p', { class: 'bad', text: dash.problem }), el('button', { text: t('Open as Text'), onclick: () => post({ type: 'asText' }) })]
      : [el('h2', { text: t('Empty dashboard') }), el('p', { text: t('Put here the charts, the tables and the texts of your notebooks. The dashboard runs their queries by itself, without opening the notebook.') }), el('button', { class: 'primary', onclick: () => post({ type: 'add' }) }, [icon('add'), t('Add from a notebook')])]));
  }
}

let late = null; // o painel mudou enquanto se arrastava um cartão: fica para depois
function receive(m) {
  switch (m.type) {
    case 'data':
      data.set(m.source, { result: { ...m.result, truncated: false }, limit: m.limit }); // o corte aparece no cabeçalho do cartão, e não de novo dentro dele
      break;
    case 'dashboard':
      if (moving) { late = m; return; }
      settled(m);
      dash = m;
      for (const [id, c] of Object.entries(m.cells)) if (!c.has) data.delete(id);
      for (const id of [...data.keys()]) if (!m.cells[id]) data.delete(id);
      draw();
      break;
    case 'prefs':
      prefs = m;
      for (const v of views.values()) v.prefs(m);
      break;
    case 'card':
      if (m.message?.type === 'map') { prefs = { ...prefs, map: m.message }; for (const v of views.values()) v.message(m.message); }
      else views.get(m.id)?.message(m.message);
      break;
    case 'filter:cells': form?.cells(m.cells); break;
    case 'filter:columns': form?.columns(m); break;
    case 'filter:options': form?.options(m); break;
    case 'filter:problem': form?.problem(m.message); break;
    case 'filter:saved':
      form?.dialog.close();
      // o valor padrão mudou e já vale: a escolha de antes não volta com a página
      if (m.reset) { const { [m.reset]: _, ...rest } = saved.selected || {}; remember({ selected: rest }); }
      break;
    case 'export': post({ type: 'exported', ...look(m.names), cities: [...views.values()].some((v) => v.grid?.charts.cities) }); break;
    case '__test': post({ type: 'test:state', ...testState() }); break;
  }
}
/** As cores e letras do tema como estão agora, para um painel exportado sair igual. */
function look(names) {
  const style = getComputedStyle(document.documentElement);
  const [r, g, b] = (getComputedStyle(document.body).backgroundColor.match(/[\d.]+/g) || [0, 0, 0]).map(Number);
  return { theme: Object.fromEntries(names.map((n) => [n, style.getPropertyValue(n).trim()]).filter(([, v]) => v)), dark: 0.2126 * r + 0.7152 * g + 0.0722 * b < 128 };
}
if (!exported) addEventListener('message', (e) => { if (e.data) receive(e.data); });
new ResizeObserver(() => { if (dash && !moving) arrange(); }).observe(board);

// ---- testes de integração: o que está na tela de verdade ----
const refused = [];
document.addEventListener('securitypolicyviolation', (e) => refused.push(`${e.violatedDirective} ${e.blockedURI}`));
const testState = () => ({
  editing: !!editing, refused, busy: dash?.busy, asking: askBar.hidden ? undefined : asking.textContent, problem: welcome.hidden ? undefined : welcome.textContent,
  cards: [...views.values()].map((v) => ({
    id: v.card.id, title: v.root.getAttribute('aria-label'), state: v.root.dataset.state, message: v.root.querySelector('.cover:not([hidden]) .msg')?.textContent, text: v.root.querySelector('.md')?.innerHTML,
    chart: !!v.grid?.shadow.querySelector('.charting') && (!!v.grid.shadow.querySelector('#ccanvas:not([hidden]) canvas') || !!v.grid.shadow.querySelector('#ckpi:not([hidden]) .kv') || !!v.grid.shadow.querySelector('#cmap:not([hidden]) canvas, #cmap:not([hidden]) svg, #cpivot:not([hidden]) td')),
    empty: v.grid?.shadow.querySelector('.charting #cempty:not([hidden])')?.textContent, pivot: [...(v.grid?.shadow.querySelectorAll('#cpivot:not([hidden]) tr') ?? [])].map((r) => [...r.cells].map((c) => c.textContent)),
    rows: v.grid?.shadow.querySelectorAll('#rows .cell').length ?? 0,
  })),
  filters: [...controls].map(([name, c]) => ({ name, shown: c.root.querySelector('.fv')?.textContent ?? c.root.querySelector('input')?.value })),
});

if (exported) for (const m of [...exported.data, exported.dashboard]) receive(m);
else post({ type: 'ready', selected: saved.selected });
