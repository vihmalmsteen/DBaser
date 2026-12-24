// Diagrama ER (webview). A disposição, a geometria e o SVG de cada peça vêm de erdlogic.js (puro, testado em Node);
// aqui ficam só o DOM e os gestos: arrastar tabelas e o fundo, zoom, seleção, busca, exportação e os ganchos de teste.
(function () {
  const { t, tn } = window.I18n;
  const vscode = acquireVsCodeApi();
  const E = window.ErdLogic;
  const $ = (id) => document.getElementById(id);
  const ui = {
    search: $('search'), mode: $('mode'), views: $('views'), relayout: $('relayout'), fit: $('fit'), zoomIn: $('zoomin'), zoomOut: $('zoomout'),
    zoom: $('zoom'), info: $('info'), reload: $('reload'), svg: $('exp-svg'), png: $('exp-png'),
    canvas: $('canvas'), viewport: $('viewport'), edges: $('edges'), tables: $('tables'), note: $('note'), empty: $('empty'), tip: $('tip'), groups: $('groups'), group: $('group'),
    side: $('side'), split: $('sidesplit'), main: $('main'), details: $('details'), mermaid: $('mermaid'), ddl: $('ddl'),
    focus: $('focus'), unfocus: $('unfocus'), depth: $('depth'), dir: $('dir'),
  };
  const TEST = document.body.dataset.test === '1';
  const MIN_SCALE = 0.08, MAX_SCALE = 3;

  let model = null; // modelo completo (tabelas, relações, aviso de corte)
  let view = null; // o que está desenhado (sem as views, se desligadas)
  let mode = 'all'; // 'all' | 'keys'
  let showViews = true;
  let saved = {}; // posições gravadas pelo usuário: chave da tabela → [x, y]
  let boxes = {};
  let groups = []; // caixas por esquema (só quando o diagrama mistura esquemas e o agrupamento está ligado)
  let grouped = true; // preferência: agrupar por esquema
  let routes = {}; // fios das relações que pulam camadas (valem enquanto as pontas não forem mexidas)
  const moved = new Set(); // tabelas arrumadas pelo usuário (arrastadas ou com posição gravada)
  let qualified = false;
  let tr = { scale: 1, tx: 0, ty: 0 };
  const selKeys = new Set(); // tabelas selecionadas (Ctrl/Shift+clique soma)
  let selRel = null; // relação selecionada
  let query = '';
  let tablesByKey = new Map();
  const tableEls = new Map();
  const edgeEls = new Map();
  let drag = null;
  let saveTimer = null;
  let focus = null; // { seeds: [chave], depth, dir } enquanto o diagrama mostra só a vizinhança de algumas tabelas
  let hover = null; // { rels: Set, cols: Set, target } enquanto o mouse está sobre uma relação ou coluna com relação
  let hotEls = []; // elementos acesos pelo hover (para apagar)

  // ---- medidas de texto (com as fontes do tema) ------------------------------------------------------------------------
  const ctx2d = document.createElement('canvas').getContext('2d');
  const fontFamily = () => getComputedStyle(document.body).getPropertyValue('--vscode-editor-font-family').trim() || 'monospace';
  function measure(text, kind) {
    ctx2d.font = (kind === 'title' ? '600 13px ' : kind === 'type' ? '11px ' : '12px ') + fontFamily();
    return ctx2d.measureText(text).width;
  }

  // ---- desenho -------------------------------------------------------------------------------------------------------
  function visibleModel() {
    let tables = model.tables.filter((tb) => showViews || tb.kind !== 'view');
    if (focus) {
      const reach = E.focusSet({ tables, relations: model.relations.filter((r) => tables.some((tb) => tb.key === r.from) && tables.some((tb) => tb.key === r.to)) }, focus.seeds, focus.depth, focus.dir).keys;
      tables = tables.filter((tb) => reach.has(tb.key));
    }
    const keys = new Set(tables.map((tb) => tb.key));
    return { tables, relations: model.relations.filter((r) => keys.has(r.from) && keys.has(r.to)) };
  }

  function applyTransform() {
    ui.viewport.setAttribute('transform', `translate(${tr.tx} ${tr.ty}) scale(${tr.scale})`);
    ui.zoom.textContent = `${Math.round(tr.scale * 100)}%`;
  }

  function fitToScreen() {
    const r = ui.canvas.getBoundingClientRect();
    tr = E.fit(E.sceneBounds(boxes, groupRects(), routePoints()), r.width, r.height, 28, 1);
    applyTransform();
  }

  function draw() {
    const scene = E.buildScene(view, boxes, mode, qualified, undefined, routes, moved, groups);
    ui.groups.innerHTML = scene.groups.map(E.groupMarkup).join('');
    ui.edges.innerHTML = scene.edges.map((e) => E.edgeMarkup(e.rel, e.index, e.geom)).join('');
    ui.tables.innerHTML = scene.tables.map((tb) => E.tableMarkup(tb.table, boxes[tb.table.key], mode, qualified)).join('');
    tableEls.clear();
    edgeEls.clear();
    ui.tables.querySelectorAll('.tbl').forEach((el) => tableEls.set(el.dataset.key, el));
    ui.edges.querySelectorAll('.rel').forEach((el) => edgeEls.set(Number(el.dataset.rel), el));
  }

  /** Calcula a disposição e desenha. `keepSaved`: usa as posições que o usuário já arrumou. */
  function render(opts) {
    view = visibleModel();
    tablesByKey = new Map(view.tables.map((tb) => [tb.key, tb]));
    const multi = E.schemasOf(view).length > 1;
    const out = E.layout(view, mode, measure, { group: multi && grouped });
    groups = out.groups || [];
    qualified = out.qualified;
    boxes = out.boxes;
    routes = out.routes;
    moved.clear();
    if (opts.keepSaved) {
      for (const tb of view.tables) {
        const s = saved[tb.key];
        // só números entram no SVG (o que vem gravado nunca vira texto do desenho)
        if (Array.isArray(s) && Number.isFinite(s[0]) && Number.isFinite(s[1]) && boxes[tb.key]) {
          boxes[tb.key].x = s[0];
          boxes[tb.key].y = s[1];
          moved.add(tb.key);
        }
      }
    }
    hover = null;
    hotEls = [];
    ui.tip.hidden = true;
    for (const k of [...selKeys]) if (!tablesByKey.has(k)) selKeys.delete(k);
    if (selRel !== null && !view.relations[selRel]) selRel = null;
    draw();
    if (opts.fit) fitToScreen();
    refreshInfo();
    applyHighlight();
    updateSide();
    ui.empty.textContent = view.tables.length === 0 ? t('No tables in this scope.') : '';
    sendState();
  }

  function refreshInfo() {
    const own = view.tables.filter((tb) => !tb.external).length;
    const ext = view.tables.length - own;
    ui.info.textContent = `${tn('{0} table', '{0} tables', own)}${ext ? ` (+${tn('{0} external table', '{0} external tables', ext)})` : ''} · ${tn('{0} relationship', '{0} relationships', view.relations.length)}${focus ? ` · ${t('focus: {0}, {1}', tn('{0} table', '{0} tables', focus.seeds.length), focus.depth >= 99 ? t('all levels') : tn('{0} level', '{0} levels', focus.depth))}` : ''}`;
    ui.unfocus.hidden = !focus;
    ui.focus.classList.toggle('on', !!focus);
    ui.depth.value = String(focus ? focus.depth : ui.depth.value);
    ui.dir.value = focus ? focus.dir : ui.dir.value;
    ui.mode.textContent = mode === 'all' ? t('Columns: all') : t('Columns: keys only');
    ui.mode.classList.toggle('on', mode === 'keys');
    const schemas = E.schemasOf(view).length;
    ui.group.hidden = schemas < 2;
    ui.group.textContent = grouped ? t('Group: by schema') : t('Group: no');
    ui.group.classList.toggle('on', grouped);
  }

  function replaceEdge(i) {
    const rel = view.relations[i];
    const old = edgeEls.get(i);
    if (!rel || !old) return;
    const markup = E.edgeMarkup(rel, i, E.edgeGeometry(rel, tablesByKey, boxes, mode, undefined, E.routeFor(rel, routes, moved)));
    if (!markup) return;
    const cls = old.getAttribute('class');
    old.insertAdjacentHTML('afterend', markup);
    const el = old.nextElementSibling;
    old.remove();
    el.setAttribute('class', cls);
    edgeEls.set(i, el);
  }

  /** Retângulos atuais dos grupos (acompanham as tabelas arrastadas). */
  /** Pontos das rotas em uso (as que as tabelas arrastadas ainda não invalidaram), para o ajuste à janela incluí-los. */
  const routePoints = () => (view ? view.relations.flatMap((r) => E.routeFor(r, routes, moved) || []) : []);
  const groupRects = () => groups.map((g) => Object.assign({}, g, E.groupRect(boxes, g.keys)));

  function moveTable(key) {
    const b = boxes[key];
    tableEls.get(key).setAttribute('transform', `translate(${b.x} ${b.y})`);
    if (groups.length) ui.groups.innerHTML = groupRects().map(E.groupMarkup).join('');
    view.relations.forEach((r, i) => {
      if (r.from === key || r.to === key) replaceEdge(i);
    });
  }

  // ---- destaque ao passar o mouse ------------------------------------------------------------------------------------------
  const colEl = (key, name) => {
    const tb = tableEls.get(key);
    return tb ? [...tb.querySelectorAll('.col')].find((c) => c.dataset.col.toLowerCase() === name.toLowerCase()) : undefined;
  };

  /** Acende as relações e as colunas das duas pontas; o resto das relações esmaece. `target` = { rel } | { key, col } | null. */
  function setHover(target, ev) {
    const next = target ? E.hoverTargets(view, target) : null;
    const same = (!hover && (!next || next.rels.size === 0)) || (hover && next && hover.target && JSON.stringify(hover.target) === JSON.stringify(target));
    if (same) {
      if (hover && ev) placeTip(ev);
      return;
    }
    for (const el of hotEls) el.classList.remove('hot', 'hot-head');
    hotEls = [];
    if (!next || next.rels.size === 0) {
      hover = null;
      edgeEls.forEach((el) => el.classList.remove('hot', 'fade'));
      ui.tip.hidden = true;
      sendState();
      return;
    }
    hover = { rels: next.rels, cols: next.cols, target };
    edgeEls.forEach((el, i) => {
      el.classList.toggle('hot', next.rels.has(i));
      el.classList.toggle('fade', !next.rels.has(i));
    });
    for (const k of next.cols) {
      const [key, name] = k.split('\u0000');
      const el = colEl(key, name);
      if (el) {
        el.classList.add('hot');
        hotEls.push(el);
      } else if (tableEls.get(key)) {
        // coluna oculta pelo modo "só chaves": acende o cabeçalho da tabela
        tableEls.get(key).classList.add('hot-head');
        hotEls.push(tableEls.get(key));
      }
    }
    const lines = [...next.rels].slice(0, 8).map((i) => E.relationLabel(view, view.relations[i], qualified));
    if (next.rels.size > 8) lines.push('… ' + t('and {0} more', next.rels.size - 8));
    ui.tip.textContent = '';
    lines.forEach((l, n) => {
      const d = document.createElement('div');
      d.textContent = l;
      if (n === 0 && next.rels.size === 1 && view.relations[[...next.rels][0]].name) d.title = view.relations[[...next.rels][0]].name;
      ui.tip.appendChild(d);
    });
    ui.tip.hidden = false;
    if (ev) placeTip(ev);
    sendState();
  }

  function placeTip(ev) {
    const r = ui.canvas.getBoundingClientRect();
    const w = ui.tip.offsetWidth;
    const h = ui.tip.offsetHeight;
    ui.tip.style.left = `${Math.max(4, Math.min(ev.clientX - r.left + 14, r.width - w - 4))}px`;
    ui.tip.style.top = `${Math.max(4, Math.min(ev.clientY - r.top + 16, r.height - h - 4))}px`;
  }

  ui.canvas.addEventListener('mouseover', (e) => {
    if (drag) return;
    const rel = e.target.closest && e.target.closest('.rel');
    const col = e.target.closest && e.target.closest('.col');
    if (rel) setHover({ rel: Number(rel.dataset.rel) }, e);
    else if (col) setHover({ key: col.closest('.tbl').dataset.key, col: col.dataset.col }, e);
    else setHover(null);
  });
  ui.canvas.addEventListener('mousemove', (e) => {
    if (hover && !ui.tip.hidden) placeTip(e);
  });
  ui.canvas.addEventListener('mouseleave', () => setHover(null));

  // ---- seleção e busca -------------------------------------------------------------------------------------------------
  const matches = (tb, q) => E.titleOf(tb, true).toLowerCase().includes(q);

  function applyHighlight() {
    let n = null;
    if (selRel !== null && view.relations[selRel]) {
      n = { tables: new Set([view.relations[selRel].from, view.relations[selRel].to]), relations: new Set([selRel]) };
    } else if (selKeys.size > 0) {
      n = { tables: new Set(), relations: new Set() };
      for (const k of selKeys) {
        const h = E.neighborhood(view, k);
        h.tables.forEach((x) => n.tables.add(x));
        h.relations.forEach((x) => n.relations.add(x));
      }
    }
    const q = query.trim().toLowerCase();
    tableEls.forEach((el, key) => {
      const tb = tablesByKey.get(key);
      const hit = q !== '' && matches(tb, q);
      el.classList.toggle('selected', selKeys.has(key));
      el.classList.toggle('match', hit);
      el.classList.toggle('dim', n ? !n.tables.has(key) : q !== '' && !hit);
    });
    edgeEls.forEach((el, i) => {
      el.classList.toggle('hl', !!n && n.relations.has(i));
      el.classList.toggle('dim', n ? !n.relations.has(i) : q !== '');
    });
  }

  /** Seleciona uma tabela (ou relação); `additive` (Ctrl/Shift) soma ou tira a tabela do conjunto. */
  function select(next, additive) {
    if (!next) {
      selKeys.clear();
      selRel = null;
    } else if (next.rel !== undefined) {
      selKeys.clear();
      selRel = next.rel;
    } else {
      selRel = null;
      if (additive) {
        if (selKeys.has(next.key)) selKeys.delete(next.key);
        else selKeys.add(next.key);
      } else {
        selKeys.clear();
        selKeys.add(next.key);
      }
    }
    applyHighlight();
    updateSide();
    sendState();
  }

  function centerOn(key) {
    const b = boxes[key];
    if (!b) return;
    const r = ui.canvas.getBoundingClientRect();
    tr.tx = r.width / 2 - (b.x + b.w / 2) * tr.scale;
    tr.ty = r.height / 2 - (b.y + b.h / 2) * tr.scale;
    applyTransform();
  }

  let cycle = 0;
  function nextMatch() {
    const q = query.trim().toLowerCase();
    if (!q) return;
    const hits = view.tables.filter((tb) => matches(tb, q));
    if (!hits.length) return;
    const tb = hits[cycle++ % hits.length];
    select({ key: tb.key });
    centerOn(tb.key);
  }

  // ---- gravação da disposição ------------------------------------------------------------------------------------------
  function scheduleSave() {
    if (focus) return; // a disposição do foco é temporária: não sobrescreve a do diagrama inteiro
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      const positions = {};
      for (const [k, v] of Object.entries(saved)) positions[k] = v;
      for (const tb of view.tables) positions[tb.key] = [Math.round(boxes[tb.key].x), Math.round(boxes[tb.key].y)];
      saved = positions;
      vscode.postMessage({ type: 'layout', positions, mode, showViews, group: grouped });
    }, 350);
  }

  // ---- gestos ----------------------------------------------------------------------------------------------------------
  ui.canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const tbl = e.target.closest && e.target.closest('.tbl');
    const rel = e.target.closest && e.target.closest('.rel');
    ui.canvas.setPointerCapture(e.pointerId);
    setHover(null);
    if (tbl) drag = { type: 'table', key: tbl.dataset.key, sx: e.clientX, sy: e.clientY, ox: boxes[tbl.dataset.key].x, oy: boxes[tbl.dataset.key].y, additive: e.ctrlKey || e.metaKey || e.shiftKey, moved: false };
    else if (rel) drag = { type: 'rel', rel: Number(rel.dataset.rel), sx: e.clientX, sy: e.clientY, moved: false };
    else drag = { type: 'pan', sx: e.clientX, sy: e.clientY, tx: tr.tx, ty: tr.ty, moved: false };
  });
  ui.canvas.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.sx;
    const dy = e.clientY - drag.sy;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    if (drag.type === 'table') {
      moved.add(drag.key);
      boxes[drag.key].x = drag.ox + dx / tr.scale;
      boxes[drag.key].y = drag.oy + dy / tr.scale;
      moveTable(drag.key);
    } else if (drag.type === 'pan') {
      tr.tx = drag.tx + dx;
      tr.ty = drag.ty + dy;
      applyTransform();
      ui.canvas.classList.add('panning');
    }
  });
  const endDrag = () => {
    if (!drag) return;
    const d = drag;
    drag = null;
    ui.canvas.classList.remove('panning');
    if (!d.moved) select(d.type === 'table' ? { key: d.key } : d.type === 'rel' ? { rel: d.rel } : null, d.additive);
    else if (d.type === 'table') {
      scheduleSave();
      sendState();
    }
  };
  ui.canvas.addEventListener('pointerup', endDrag);
  ui.canvas.addEventListener('pointercancel', endDrag);
  ui.canvas.addEventListener('dblclick', (e) => {
    const tbl = e.target.closest && e.target.closest('.tbl');
    if (tbl) openTable(tbl.dataset.key);
  });
  ui.canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const r = ui.canvas.getBoundingClientRect();
      zoomAt(Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top);
    },
    { passive: false },
  );

  function zoomAt(factor, cx, cy) {
    const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, tr.scale * factor));
    const k = next / tr.scale;
    tr.tx = cx - (cx - tr.tx) * k;
    tr.ty = cy - (cy - tr.ty) * k;
    tr.scale = next;
    applyTransform();
  }
  const zoomCenter = (factor) => {
    const r = ui.canvas.getBoundingClientRect();
    zoomAt(factor, r.width / 2, r.height / 2);
  };

  function openTable(key) {
    const tb = tablesByKey.get(key);
    if (tb && !tb.external) vscode.postMessage({ type: 'open', path: tb.path, kind: tb.kind });
  }

  // ---- painel lateral ------------------------------------------------------------------------------------------------------
  const details = new Map(); // chave da tabela → { loading } | { error } | { columns, indexes } (lido do servidor ao selecionar)
  let sideOpen = true;
  const SIDE_DEFAULT = 320, SIDE_MIN = 220;
  let sideWidth = SIDE_DEFAULT; // a largura escolhida; numa janela estreita o painel aparece menor, sem esquecer a escolha
  function applySideWidth() {
    ui.side.style.width = Math.max(SIDE_MIN, Math.min(sideWidth, Math.floor(ui.main.clientWidth * 0.75))) + 'px';
  }
  const mk = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    // <wbr>: um nome comprido quebra de preferência depois de um ponto, vírgula ou sublinhado, e não no meio da palavra
    if (text !== undefined) String(text).split(/(?<=[.,_])/).forEach((part, i) => e.append(...(i ? [document.createElement('wbr'), part] : [part])));
    return e;
  };
  const title = (tb) => E.titleOf(tb, qualified);
  const lcEq = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

  function goTo(key) {
    select({ key });
    centerOn(key);
  }
  function link(text, key) {
    const b = mk('button', 'link', text);
    b.addEventListener('click', () => goTo(key));
    return b;
  }
  function section(name, count) {
    const s = mk('section');
    s.appendChild(mk('h3', '', count === undefined ? name : `${name} (${count})`));
    ui.side.appendChild(s);
    return s;
  }
  function sideHeader(text, sub) {
    const head = mk('header');
    const left = mk('div');
    left.appendChild(mk('div', 'side-title', text));
    if (sub) left.appendChild(mk('div', 'side-sub', sub));
    head.appendChild(left);
    const close = mk('button', 'icon', '×');
    close.title = t('Close the panel');
    close.addEventListener('click', () => {
      sideOpen = false;
      updateSide();
      sendState();
    });
    head.appendChild(close);
    ui.side.appendChild(head);
  }
  function actions(list) {
    const a = mk('div', 'actions');
    for (const [text, fn, tip] of list) {
      const b = mk('button', '', text);
      if (tip) b.title = tip;
      b.addEventListener('click', fn);
      a.appendChild(b);
    }
    ui.side.appendChild(a);
  }
  /** Sem seleção, o Mermaid/DDL é do que está na tela: o diagrama todo, ou só o foco. */
  const exportText = (what, keys) => vscode.postMessage({ type: 'export-text', what, keys: keys.length === 0 && focus ? view.tables.map((tb) => tb.key) : keys });

  function renderTable(key) {
    const tb = tablesByKey.get(key);
    sideHeader(title(tb), `${tb.kind === 'view' ? t('view') : t('table')}${tb.schema && !qualified ? ` · ${tb.schema}` : ''}${tb.external ? ` · ${t('out of scope (only the referenced columns)')}` : ''}`);
    const acts = [];
    if (!tb.external) acts.push([t('Open data'), () => openTable(key)]);
    acts.push([t('Focus'), () => enterFocus([key]), t('Shows only this table and the ones linked to it (levels and direction chosen in the toolbar)')]);
    acts.push(['Mermaid', () => exportText('mermaid', [key]), t('Copies the diagram of this table as Mermaid')]);
    if (!tb.external && tb.kind === 'table') acts.push(['DDL', () => exportText('ddl', [key]), t('Copies the full DDL of this table, read from the database (defaults, identity, checks, indexes, keys)')]);
    actions(acts);

    const out = view.relations.map((r, i) => ({ r, i })).filter((x) => x.r.from === key);
    const inc = view.relations.map((r, i) => ({ r, i })).filter((x) => x.r.to === key);
    const d = details.get(key);
    const extra = new Map(((d && d.columns) || []).map((c) => [c.name.toLowerCase(), c]));

    const cols = section(t('Columns'), tb.columns.length);
    const list = mk('div', 'cols');
    for (const c of tb.columns) {
      const row = mk('div', 'crow');
      const flag = c.primaryKey ? 'PK' : c.foreignKey ? 'FK' : '';
      row.appendChild(mk('span', `flag ${flag.toLowerCase()}`, flag));
      row.appendChild(mk('span', `cn${c.primaryKey ? ' pk' : ''}`, c.name));
      const meta = mk('span', 'cmeta');
      meta.appendChild(mk('span', 'ct', c.type));
      row.appendChild(meta);
      const x = extra.get(c.name.toLowerCase());
      const tags = [c.nullable ? 'null' : '', x && x.auto ? 'auto' : '', x && x.generated ? t('generated') : ''].filter(Boolean);
      if (tags.length) meta.append(' ', mk('span', 'tags', tags.join(' · ')));
      list.appendChild(row);
      // para onde a coluna aponta e quem a usa
      for (const o of out) {
        const idx = o.r.fromColumns.findIndex((n) => lcEq(n, c.name));
        if (idx < 0) continue;
        const sub = mk('div', 'csub');
        sub.appendChild(mk('span', '', '→ '));
        sub.appendChild(link(`${title(tablesByKey.get(o.r.to))}.${o.r.toColumns[idx]}`, o.r.to));
        list.appendChild(sub);
      }
      const users = inc.filter((o) => o.r.toColumns.some((n) => lcEq(n, c.name)));
      users.slice(0, 4).forEach((o) => {
        const idx = o.r.toColumns.findIndex((n) => lcEq(n, c.name));
        const sub = mk('div', 'csub');
        sub.appendChild(mk('span', '', '← '));
        sub.appendChild(link(`${title(tablesByKey.get(o.r.from))}.${o.r.fromColumns[idx]}`, o.r.from));
        list.appendChild(sub);
      });
      if (users.length > 4) list.appendChild(mk('div', 'csub muted', `← ${t('and {0} more', users.length - 4)}`));
    }
    cols.appendChild(list);

    if (out.length > 0) {
      const s = section(t('References'), out.length);
      for (const o of out) {
        const row = mk('div', 'rrow');
        row.appendChild(link(title(tablesByKey.get(o.r.to)), o.r.to));
        row.appendChild(mk('span', 'rtxt', ` ← ${o.r.fromColumns.join(', ')} → ${o.r.toColumns.join(', ')}`));
        if (o.r.name) row.title = o.r.name;
        s.appendChild(row);
      }
    }
    if (inc.length > 0) {
      const s = section(t('Referenced by'), inc.length);
      for (const o of inc) {
        const row = mk('div', 'rrow');
        row.appendChild(link(title(tablesByKey.get(o.r.from)), o.r.from));
        row.appendChild(mk('span', 'rtxt', ` · ${o.r.fromColumns.join(', ')} → ${o.r.toColumns.join(', ')}`));
        if (o.r.name) row.title = o.r.name;
        s.appendChild(row);
      }
    }

    const ixs = section(t('Indexes'), d && d.indexes ? d.indexes.length : undefined);
    if (tb.external) ixs.appendChild(mk('div', 'muted', t('Table outside the scope: open the diagram of its schema.')));
    else if (!d || d.loading) ixs.appendChild(mk('div', 'muted', t('Loading…')));
    else if (d.error) ixs.appendChild(mk('div', 'muted err', d.error));
    else if (d.indexes.length === 0) ixs.appendChild(mk('div', 'muted', t('No indexes.')));
    else {
      for (const ix of d.indexes) {
        const box = mk('div', 'ix');
        const head = mk('div', 'ixh');
        head.appendChild(mk('span', 'ixn', ix.name));
        const tags = [ix.primary ? 'PRIMARY' : ix.unique ? 'UNIQUE' : '', ix.method || ''].filter(Boolean);
        if (tags.length) head.appendChild(mk('span', 'tags', tags.join(' · ')));
        box.appendChild(head);
        if (ix.columns.length) box.appendChild(mk('div', 'ixc', `(${ix.columns.join(', ')})`));
        if (ix.definition) {
          const def = mk('div', 'ixd', ix.definition.length > 160 ? `${ix.definition.slice(0, 159)}…` : ix.definition);
          def.title = ix.definition;
          box.appendChild(def);
        }
        ixs.appendChild(box);
      }
    }
  }

  function renderMulti(keys) {
    sideHeader(t('{0} tables selected', keys.length), t('Ctrl+click adds or removes a table'));
    actions([
      [t('Focus'), () => enterFocus(keys), t('Shows only these tables and the ones linked to them')],
      ['Mermaid', () => exportText('mermaid', keys), t('Copies the diagram of the selected tables as Mermaid')],
      ['DDL', () => exportText('ddl', keys), t('Copies the full DDL of the selected tables, read from the database')],
      [t('Clear'), () => select(null)],
    ]);
    const have = new Set(keys);
    const between = view.relations.filter((r) => have.has(r.from) && have.has(r.to)).length;
    const s = section(t('Tables'), keys.length);
    for (const k of keys) {
      const row = mk('div', 'rrow');
      row.appendChild(link(title(tablesByKey.get(k)), k));
      s.appendChild(row);
    }
    s.appendChild(mk('div', 'muted', tn('{0} relationship between them', '{0} relationships between them', between)));
  }

  function renderRelation(i) {
    const r = view.relations[i];
    const child = tablesByKey.get(r.from);
    const parent = tablesByKey.get(r.to);
    const optional = r.fromColumns.some((n) => (child.columns.find((c) => lcEq(c.name, n)) || {}).nullable);
    sideHeader(t('Relationship'), r.name || t('(unnamed)'));
    const s = section(t('Columns'), r.fromColumns.length);
    r.fromColumns.forEach((c, n) => {
      const row = mk('div', 'rrow');
      row.appendChild(mk('span', 'rtxt', `${c} → ${r.toColumns[n]}`));
      s.appendChild(row);
    });
    const tb = section(t('Tables'));
    const a = mk('div', 'rrow');
    a.appendChild(link(title(child), r.from));
    a.appendChild(mk('span', 'rtxt', ` ${t('references')} `));
    a.appendChild(link(title(parent), r.to));
    tb.appendChild(a);
    tb.appendChild(mk('div', 'muted', optional ? t('Optional: the foreign key accepts NULL.') : t('Required: the foreign key does not accept NULL.')));
  }

  function updateSide() {
    const keys = [...selKeys];
    const show = sideOpen && !!view && (keys.length > 0 || (selRel !== null && !!view.relations[selRel]));
    ui.side.hidden = !show;
    ui.split.hidden = !show;
    ui.details.classList.toggle('on', sideOpen);
    if (!show) return;
    applySideWidth();
    ui.side.textContent = '';
    if (keys.length === 0) renderRelation(selRel);
    else if (keys.length === 1) {
      renderTable(keys[0]);
      const tb = tablesByKey.get(keys[0]);
      if (tb && !tb.external && !details.has(keys[0])) {
        details.set(keys[0], { loading: true });
        vscode.postMessage({ type: 'details', key: keys[0], path: tb.path, kind: tb.kind });
      }
    } else renderMulti(keys);
  }

  // divisória arrastável entre o diagrama e o painel; a extensão guarda a largura para os próximos diagramas
  let sideDrag = null; // { x, w } durante o arraste
  ui.split.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    sideDrag = { x: e.clientX, w: ui.side.offsetWidth };
    ui.split.setPointerCapture(e.pointerId);
    ui.split.classList.add('active');
  });
  ui.split.addEventListener('pointermove', (e) => {
    if (!sideDrag) return;
    sideWidth = sideDrag.w - (e.clientX - sideDrag.x);
    applySideWidth();
    sideWidth = ui.side.offsetWidth; // o que coube, não até onde o mouse foi
  });
  ui.split.addEventListener('lostpointercapture', () => { // soltou o botão, ou o sistema tirou o mouse da página
    if (!sideDrag) return;
    const changed = ui.side.offsetWidth !== sideDrag.w;
    sideDrag = null;
    ui.split.classList.remove('active');
    if (changed) vscode.postMessage({ type: 'side-width', width: sideWidth });
    sendState();
  });
  /** Sem largura: volta ao padrão (e a extensão esquece a escolhida). */
  function setSideWidth(width) {
    sideWidth = width || SIDE_DEFAULT;
    applySideWidth();
    vscode.postMessage({ type: 'side-width', width });
  }
  ui.split.addEventListener('dblclick', () => {
    setSideWidth();
    sendState();
  });

  // ---- barra -----------------------------------------------------------------------------------------------------------
  function relayout() {
    saved = {};
    vscode.postMessage({ type: 'layout', positions: {}, mode, showViews, group: grouped });
    render({ keepSaved: false, fit: true });
  }
  ui.relayout.addEventListener('click', relayout);
  ui.fit.addEventListener('click', () => {
    fitToScreen();
    sendState();
  });
  ui.zoomIn.addEventListener('click', () => zoomCenter(1.25));
  ui.zoomOut.addEventListener('click', () => zoomCenter(0.8));
  ui.mode.addEventListener('click', () => {
    mode = mode === 'all' ? 'keys' : 'all';
    relayout();
  });
  ui.group.addEventListener('click', () => {
    grouped = !grouped;
    relayout();
  });
  ui.views.addEventListener('change', () => {
    showViews = ui.views.checked;
    relayout();
  });
  ui.reload.addEventListener('click', () => vscode.postMessage({ type: 'reload' }));
  function enterFocus(seeds) {
    const fromSel = seeds && seeds.length ? seeds : selRel !== null && view.relations[selRel] ? [view.relations[selRel].from, view.relations[selRel].to] : [...selKeys];
    if (fromSel.length === 0) {
      ui.note.className = 'warn';
      ui.note.textContent = t('Select a table (or several, with Ctrl+click) to focus.');
      return;
    }
    ui.note.textContent = '';
    focus = { seeds: fromSel.slice(), depth: Number(ui.depth.value) || 2, dir: ui.dir.value || 'both' };
    selKeys.clear();
    fromSel.forEach((k) => selKeys.add(k));
    selRel = null;
    hotEls = [];
    render({ keepSaved: false, fit: true });
  }
  function leaveFocus() {
    if (!focus) return;
    focus = null;
    render({ keepSaved: true, fit: true });
  }
  ui.focus.addEventListener('click', () => enterFocus(null));
  ui.unfocus.addEventListener('click', leaveFocus);
  const refocus = () => {
    if (!focus) return;
    focus.depth = Number(ui.depth.value) || 2;
    focus.dir = ui.dir.value;
    render({ keepSaved: false, fit: true });
  };
  ui.depth.addEventListener('change', refocus);
  ui.dir.addEventListener('change', refocus);
  ui.details.addEventListener('click', () => {
    sideOpen = !sideOpen;
    updateSide();
    sendState();
  });
  ui.mermaid.addEventListener('click', () => exportText('mermaid', [...selKeys]));
  ui.ddl.addEventListener('click', () => exportText('ddl', [...selKeys]));
  ui.svg.addEventListener('click', () => vscode.postMessage({ type: 'export-click', format: 'svg' }));
  ui.png.addEventListener('click', () => vscode.postMessage({ type: 'export-click', format: 'png' }));
  ui.search.addEventListener('input', () => {
    query = ui.search.value;
    cycle = 0;
    applyHighlight();
    sendState();
  });
  ui.search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') nextMatch();
    if (e.key === 'Escape') {
      ui.search.value = '';
      query = '';
      applyHighlight();
    }
  });
  window.addEventListener('keydown', (e) => {
    if (document.activeElement === ui.search || ['INPUT', 'SELECT'].includes(document.activeElement.tagName)) return;
    if (e.key === 'Escape') select(null);
    else if (e.key === 'f' || e.key === 'F') enterFocus(null);
    else if (e.key === '+' || e.key === '=') zoomCenter(1.25);
    else if (e.key === '-') zoomCenter(0.8);
    else if (e.key === '0') fitToScreen();
  });
  window.addEventListener('resize', () => {
    if (!ui.side.hidden) applySideWidth();
    if (view && view.tables.length) sendState();
  });

  // ---- exportação ------------------------------------------------------------------------------------------------------
  const svgText = () => E.svgDocument(E.buildScene(view, boxes, mode, qualified, undefined, routes, moved, groups));

  function pngBase64(svg) {
    return new Promise((resolve, reject) => {
      const m = /width="(\d+)" height="(\d+)"/.exec(svg);
      const w = Number(m[1]);
      const h = Number(m[2]);
      const k = w * h * 4 > 120e6 ? 1 : 2; // imagens enormes: sem dobrar a resolução
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = w * k;
        c.height = h * k;
        const g = c.getContext('2d');
        g.scale(k, k);
        g.drawImage(img, 0, 0);
        resolve(c.toDataURL('image/png').split(',')[1]);
      };
      img.onerror = () => reject(new Error(t('Could not generate the diagram image.')));
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    });
  }

  async function doExport(format) {
    try {
      const svg = svgText();
      const data = format === 'png' ? await pngBase64(svg) : svg;
      vscode.postMessage({ type: 'exported', format, data });
    } catch (e) {
      vscode.postMessage({ type: 'exported', format, error: e instanceof Error ? e.message : String(e) });
    }
  }

  // ---- ganchos de teste --------------------------------------------------------------------------------------------------
  function snapshot() {
    return {
      type: 'test:state',
      loaded: !!view,
      tables: view
        ? view.tables.map((tb) => {
            const b = boxes[tb.key];
            const el = tableEls.get(tb.key);
            return {
              key: tb.key, name: tb.name, kind: tb.kind, external: !!tb.external, columns: E.visibleColumns(tb, mode).length,
              x: Math.round(b.x), y: Math.round(b.y), w: b.w, h: b.h,
              selected: !!el && el.classList.contains('selected'), dim: !!el && el.classList.contains('dim'), match: !!el && el.classList.contains('match'),
            };
          })
        : [],
      relations: view ? view.relations.length : 0,
      highlighted: view ? [...edgeEls.entries()].filter(([, el]) => el.classList.contains('hl')).map(([i]) => i) : [],
      hot: {
        rels: view ? [...edgeEls.entries()].filter(([, el]) => el.classList.contains('hot')).map(([i]) => i) : [],
        faded: view ? [...edgeEls.values()].filter((el) => el.classList.contains('fade')).length : 0,
        cols: view ? [...tableEls.entries()].flatMap(([key, el]) => [...el.querySelectorAll('.col.hot')].map((c) => `${tablesByKey.get(key).name}.${c.dataset.col}`)).sort() : [],
        heads: view ? [...tableEls.entries()].filter(([, el]) => el.classList.contains('hot-head')).map(([key]) => tablesByKey.get(key).name) : [],
        tip: ui.tip.hidden ? '' : ui.tip.textContent,
      },
      focus: focus ? { seeds: focus.seeds.map((k) => (tablesByKey.get(k) || { name: k }).name), depth: focus.depth, dir: focus.dir, shown: view.tables.length, total: model.tables.length } : null,
      unfocusVisible: !ui.unfocus.hidden,
      selected: view ? [...selKeys].map((k) => tablesByKey.get(k).name) : [],
      selectedRel: selRel,
      side: {
        open: sideOpen,
        visible: !ui.side.hidden,
        width: ui.side.offsetWidth,
        chosen: sideWidth,
        title: (ui.side.querySelector('.side-title') || {}).textContent || '',
        sub: (ui.side.querySelector('.side-sub') || {}).textContent || '',
        columns: [...ui.side.querySelectorAll('.crow .cn')].map((e) => e.textContent),
        refs: [...ui.side.querySelectorAll('.csub')].map((e) => e.textContent),
        sections: [...ui.side.querySelectorAll('h3')].map((e) => e.textContent),
        indexes: [...ui.side.querySelectorAll('.ix')].map((e) => e.textContent),
        indexNames: [...ui.side.querySelectorAll('.ixn')].map((e) => e.textContent),
        muted: [...ui.side.querySelectorAll('.muted')].map((e) => e.textContent),
        actions: [...ui.side.querySelectorAll('.actions button')].map((e) => e.textContent),
      },
      groups: groups.map((g) => ({ label: g.label, schema: g.schema, tables: g.keys.map((k) => tablesByKey.get(k).name), rect: E.groupRect(boxes, g.keys) })),
      grouped, groupButton: ui.group.hidden ? '' : ui.group.textContent,
      drawnTables: tableEls.size,
      drawnEdges: edgeEls.size,
      mode, showViews, query, scale: Math.round(tr.scale * 1000) / 1000,
      note: ui.note.textContent, info: ui.info.textContent,
    };
  }
  function sendState() {
    if (TEST) vscode.postMessage(snapshot());
  }
  const find = (what) => view.tables.find((tb) => tb.key === what || tb.name === what);

  function runOp(m) {
    const tb = m.name ? find(m.name) : null;
    switch (m.op) {
      case 'select': select(tb ? { key: tb.key } : null, m.add === true); return;
      case 'side-click': [...ui.side.querySelectorAll('.actions button')].find((b) => b.textContent === m.text).click(); return;
      case 'side-link': [...ui.side.querySelectorAll('button.link')].find((b) => b.textContent === m.text).click(); return;
      case 'side-width': setSideWidth(m.width); return;
      case 'toolbar': ui[m.id].click(); return;
      case 'focus': ui.depth.value = String(m.depth); ui.dir.value = m.dir || 'both'; enterFocus(m.names.map((n) => model.tables.find((x) => x.name === n).key)); return;
      case 'refocus': ui.depth.value = String(m.depth); ui.dir.value = m.dir || ui.dir.value; refocus(); return;
      case 'unfocus': leaveFocus(); return;
      case 'select-rel': select({ rel: m.index }); return;
      case 'hover-rel': setHover({ rel: m.index }); return;
      case 'hover-col': setHover({ key: tb.key, col: m.col }); return;
      case 'hover-clear': setHover(null); return;
      // eventos de mouse de verdade, para passar pelo mesmo caminho do uso real
      case 'dom-hover-col': colEl(tb.key, m.col).dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: 320, clientY: 200 })); return;
      case 'dom-hover-rel': edgeEls.get(m.index).querySelector('.hit').dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: 320, clientY: 200 })); return;
      case 'dom-hover-none': ui.tables.querySelector('.tbl .body').dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); return;
      case 'dom-leave': ui.canvas.dispatchEvent(new MouseEvent('mouseleave')); return;
      case 'drag':
        moved.add(tb.key);
        boxes[tb.key].x += m.dx;
        boxes[tb.key].y += m.dy;
        moveTable(tb.key);
        scheduleSave();
        return;
      case 'search': ui.search.value = m.text; query = m.text; cycle = 0; applyHighlight(); if (m.next) nextMatch(); return;
      case 'mode': mode = m.value; relayout(); return;
      case 'group': grouped = m.on === true; relayout(); return;
      case 'views': showViews = m.on; ui.views.checked = m.on; relayout(); return;
      case 'relayout': relayout(); return;
      case 'fit': fitToScreen(); return;
      case 'zoom': zoomCenter(m.factor); return;
      case 'dblclick': openTable(tb.key); return;
      default: // 'state': só o estado atual
    }
  }
  /**
   * Toda operação é síncrona: o estado logo depois dela vai marcado com o número do pedido (`ack`), que é o que a extensão espera.
   * Os outros estados (detalhes que chegam do servidor, redimensionar a janela) continuam saindo, mas sem a marca.
   */
  function runTest(m) {
    let error = '';
    try {
      runOp(m);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    vscode.postMessage({ ...snapshot(), ack: m.ack, testError: error });
  }

  // ---- mensagens da extensão -------------------------------------------------------------------------------------------
  window.addEventListener('message', (ev) => {
    const m = ev.data;
    switch (m.type) {
      case 'persist': // o que o VS Code devolve à extensão para reabrir este diagrama junto com a janela
        vscode.setState(m.state);
        if (m.sideWidth > 0) sideWidth = m.sideWidth;
        break;
      case 'loading':
        ui.note.className = '';
        ui.note.textContent = m.message || t('Reading the schema…');
        break;
      case 'error':
        ui.note.className = 'error';
        ui.note.textContent = m.message;
        sendState();
        break;
      case 'model': {
        model = m.model;
        details.clear();
        focus = null;
        saved = (m.saved && m.saved.positions) || {};
        mode = m.saved && m.saved.mode === 'keys' ? 'keys' : 'all';
        showViews = !(m.saved && m.saved.showViews === false);
        grouped = !(m.saved && m.saved.group === false);
        ui.views.checked = showViews;
        ui.note.className = '';
        ui.note.textContent = model.truncated ? t('Showing {0} of {1} tables (the most connected by relationships; limit in dbaser.erdMaxTables).', model.truncated.shown, model.truncated.total) : '';
        render({ keepSaved: true, fit: true });
        break;
      }
      case 'details':
        details.set(m.key, m.error ? { error: m.error } : { columns: m.columns || [], indexes: m.indexes || [] });
        if (selKeys.size === 1 && selKeys.has(m.key)) updateSide();
        sendState();
        break;
      case 'export-request':
        void doExport(m.format);
        break;
      case '__test':
        runTest(m);
        break;
      default:
        break;
    }
  });

  applyTransform();
  vscode.postMessage({ type: 'ready' });
})();
