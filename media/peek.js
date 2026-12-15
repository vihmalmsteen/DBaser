// Espiar o registro de uma chave estrangeira: painéis flutuantes sobre a grade (como o "Peek Definition" do VS Code) que mostram a linha da
// outra tabela para a qual a chave aponta, sem sair da tabela que se está analisando. Dentro de um painel, uma coluna que também é chave
// estrangeira tem o mesmo ícone e abre outro painel logo abaixo (até MAX_DEPTH níveis). Só desenha: quem lê o registro é a extensão
// (mensagens `peek` → `peek:result` / `peek:error`), e a grade (results.js) diz onde cada painel se ancora.
(function (root) {
  const I18n = root.I18n || require('./i18n.js');
  const G = root.GridLogic || require('./gridlogic.js');
  const { t, tn } = I18n;
  const SVG = 'http://www.w3.org/2000/svg';
  const MAX_DEPTH = 5;

  // `doc`: o documento da grade (padrão: o desta janela). A grade pode estar num ShadowRoot; os elementos são criados no documento dela.
  const hIn = (doc, tag, cls, text) => {
    const e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };

  /** O ícone de relacionamento (um nó ligado a dois). É um elemento SVG de verdade: a política de segurança da página não deixa carregar imagens. */
  function relIcon(doc) {
    const s = doc.createElementNS(SVG, 'svg');
    s.setAttribute('viewBox', '0 0 16 16');
    s.setAttribute('width', '14');
    s.setAttribute('height', '14');
    s.setAttribute('aria-hidden', 'true');
    const line = doc.createElementNS(SVG, 'path');
    line.setAttribute('d', 'M8 5v3M4 11V8h8v3');
    line.setAttribute('fill', 'none');
    line.setAttribute('stroke', 'currentColor');
    line.setAttribute('stroke-width', '1.4');
    s.appendChild(line);
    for (const [cx, cy] of [[8, 3.2], [4, 12.8], [12, 12.8]]) {
      const c = doc.createElementNS(SVG, 'circle');
      c.setAttribute('cx', String(cx));
      c.setAttribute('cy', String(cy));
      c.setAttribute('r', '2.2');
      c.setAttribute('fill', 'currentColor');
      s.appendChild(c);
    }
    return s;
  }

  /** O botão do ícone que aparece na célula de uma chave estrangeira (na grade e nos painéis). */
  function button(title, doc = document) {
    const b = hIn(doc, 'span', 'fkgo');
    b.title = title;
    b.appendChild(relIcon(doc));
    return b;
  }

  /**
   * opts: `host` (elemento posicionado onde os painéis flutuam), `post(msg)` (para a extensão), `clip()` (faixa vertical da tela, em
   * coordenadas da janela, onde as linhas da grade estão visíveis) e `changed()` (opcional: algo abriu, fechou ou chegou).
   */
  function create(opts) {
    const host = opts.host;
    const doc = host.ownerDocument;
    const h = (tag, cls, text) => hIn(doc, tag, cls, text);
    const layer = h('div');
    layer.id = 'peeks';
    host.appendChild(layer);
    const panels = new Map(); // id → painel, na ordem em que abriram (um pai sempre vem antes dos filhos)
    let seq = 0;

    const descendants = (id) => [...panels.values()].filter((p) => p.from === id).flatMap((c) => [c.id, ...descendants(c.id)]);
    /** O painel aberto a partir de `from` (null = da grade) pelo ícone de chave `key` (linha + chave estrangeira), se houver. */
    const openedBy = (from, key) => (key === undefined ? undefined : [...panels.values()].find((p) => p.from === from && p.key === key));
    const isOpen = (from, key) => !!openedBy(from, key);
    /** Ícones dos painéis: o do registro que está aberto fica marcado (e o clique nele fecha). Os da grade, quem marca é a grade. */
    function markIcons() {
      for (const p of panels.values()) {
        for (const b of p.body.querySelectorAll('.fkgo')) {
          const on = isOpen(p.id, b.dataset.key);
          if (b.classList.contains('on') === on) continue;
          b.classList.toggle('on', on);
          if (b._retitle) b._retitle(on);
        }
      }
    }
    const changed = () => { markIcons(); if (opts.changed) opts.changed(); };

    function remove(ids) {
      const gone = [];
      for (const id of ids) {
        const p = panels.get(id);
        if (!p) continue;
        p.el.remove();
        panels.delete(id);
        gone.push(id);
      }
      if (gone.length) { opts.post({ type: 'peek:close', ids: gone }); changed(); }
    }
    const close = (id) => remove([id, ...descendants(id)]);
    const closeAll = () => remove([...panels.keys()]);
    /** Fecha o painel mais fundo (Esc). Devolve se havia algum. */
    function closeTop() {
      const ids = [...panels.keys()];
      if (ids.length === 0) return false;
      close(ids[ids.length - 1]);
      return true;
    }

    /** Põe cada painel logo abaixo da linha que o abriu (ou acima, se embaixo não couber), e esconde o que ficou com a linha fora da tela. */
    function place() {
      if (panels.size === 0) return;
      const H = host.getBoundingClientRect();
      for (const p of panels.values()) {
        const parent = p.from === null ? null : panels.get(p.from);
        const a = p.anchor();
        const clip = parent ? parent.body.getBoundingClientRect() : opts.clip();
        const gone = !a || a.bottom <= clip.top || a.top >= clip.bottom || (parent && parent.el.style.visibility === 'hidden');
        p.el.style.visibility = gone ? 'hidden' : '';
        if (gone) continue;
        const inset = 6 + p.depth * 16;
        p.el.style.left = inset + 'px';
        p.el.style.right = inset + 14 + 'px'; // sobra a barra de rolagem da grade
        const below = H.bottom - a.bottom - 6;
        const above = a.top - H.top - 6;
        if (below < 170 && above > below) {
          p.el.style.top = '';
          p.el.style.bottom = Math.round(H.bottom - a.top) + 'px';
          p.el.style.maxHeight = Math.max(90, Math.round(above)) + 'px';
        } else {
          p.el.style.bottom = '';
          p.el.style.top = Math.round(a.bottom - H.top) + 'px';
          p.el.style.maxHeight = Math.max(90, Math.round(below)) + 'px';
        }
      }
    }

    /** A chave estrangeira (índice em `fks`) que vale para a coluna `c` desta linha: a primeira cujas colunas todas têm valor. */
    function fkOfCell(m, row, c) {
      for (const i of c.fk || []) {
        const vals = m.fks[i].columns.map((n) => row[m.columns.findIndex((x) => x.name === n)]);
        if (vals.every((v) => v !== null && v !== undefined)) return i;
      }
      return -1;
    }

    function fill(p, m) {
      const cond = G.fkCondition(p.fk.refColumns, p.values, p.numeric);
      if (m.rows.length === 0) {
        p.body.replaceChildren(h('div', 'pk-msg warn', t('No record in {0} with {1}. The key points to a row that does not exist.', m.title, cond)));
        p.foot.textContent = m.durationMs + ' ms';
        return;
      }
      const nest = p.depth + 1 < MAX_DEPTH;
      const table = h('table');
      const head = h('tr');
      for (const c of m.columns) {
        const th = h('th', G.isNumericType(c.type) ? 'num' : '');
        th.title = c.name + ' · ' + c.type + (c.pk ? ' · ' + t('primary key') : '');
        th.append(h('span', 'n', c.name), h('span', 't', c.type));
        head.appendChild(th);
      }
      const thead = h('thead');
      thead.appendChild(head);
      const tbody = h('tbody');
      m.rows.forEach((row, ri) => {
        const tr = h('tr');
        m.columns.forEach((c, i) => {
          const v = row[i];
          const td = h('td', G.isNumericType(c.type) ? 'num' : '');
          const text = G.display(v);
          td.textContent = text;
          if (v === null) td.classList.add('null');
          if (nest && c.fk && c.fk.length) td.classList.add('fkc'); // coluna de chave estrangeira: reserva o lugar do ícone
          if (text.length > 30) td.title = text.length > 600 ? text.slice(0, 600) + '…' : text;
          const fki = nest && v !== null && v !== undefined ? fkOfCell(m, row, c) : -1;
          if (fki >= 0) {
            const fk = m.fks[fki];
            const values = fk.columns.map((n) => row[m.columns.findIndex((x) => x.name === n)]);
            const numeric = fk.columns.map((n) => G.isNumericType((m.columns.find((x) => x.name === n) || {}).type));
            td.classList.add('fk');
            const go = button(G.fkTip(fk, values, numeric), doc);
            go.dataset.key = ri + ':' + fki;
            go._retitle = (on) => { go.title = G.fkTip(fk, values, numeric, on); };
            td.appendChild(go);
            go.addEventListener('click', (e) => {
              e.stopPropagation();
              toggle({ from: p.id, key: go.dataset.key, index: fki, fk, values, numeric, anchor: () => tr.getBoundingClientRect() });
            });
          }
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
      table.append(thead, tbody);
      p.body.replaceChildren(table);
      p.foot.textContent = tn('{0} row', '{0} rows', m.rows.length) + ' · ' + m.durationMs + ' ms' + (m.more ? ' · ' + t('there are more rows: use "Open in tab"') : '');
    }

    /**
     * Abre um painel. `spec`: `from` (id do painel de onde veio, ou null se veio da grade), `key` (opcional: qual ícone o abriu — linha +
     * chave estrangeira —, para `toggle` e para marcar o ícone), `index` (da chave estrangeira na tabela de origem), `fk` ({ refTable,
     * refColumns }), `values`, `numeric` e `anchor()` (retângulo da linha que o abriu, em coordenadas da janela).
     */
    function open(spec) {
      if (spec.from === null) closeAll();
      else remove(descendants(spec.from));
      const parent = spec.from === null ? null : panels.get(spec.from);
      const id = ++seq;
      const el = h('div', 'pk');
      el.dataset.id = String(id);
      const head = h('div', 'pk-head');
      const openTab = h('button', 'pk-open', t('Open in tab'));
      openTab.title = t('Opens the table in a data tab, already filtered to this record');
      const x = h('button', 'pk-x', '✕');
      x.title = t('Close (Esc)');
      head.append(relIcon(doc), h('span', 'pk-title', spec.fk.refTable), h('span', 'pk-filter', G.fkCondition(spec.fk.refColumns, spec.values, spec.numeric)), h('span', 'spacer'), openTab, x);
      const body = h('div', 'pk-body');
      body.appendChild(h('div', 'pk-msg', t('Loading…')));
      const foot = h('div', 'pk-foot');
      el.append(head, body, foot);
      layer.appendChild(el);
      const p = { id, from: spec.from, key: spec.key, depth: parent ? parent.depth + 1 : 0, el, body, foot, anchor: spec.anchor, fk: spec.fk, values: spec.values, numeric: spec.numeric, status: 'loading', data: null, message: '' };
      panels.set(id, p);
      x.addEventListener('click', () => close(id));
      openTab.addEventListener('click', () => opts.post({ type: 'peekOpen', id }));
      opts.post({ type: 'peek', id, from: spec.from, index: spec.index, values: spec.values });
      place();
      changed();
      return id;
    }

    /** O clique no ícone: se o painel dele (mesmo `from` e `key`) já está aberto, fecha (com os de dentro); senão abre. Devolve o id aberto ou 0. */
    function toggle(spec) {
      const hit = openedBy(spec.from, spec.key);
      if (hit) { close(hit.id); return 0; }
      return open(spec);
    }

    /** `peek:result` ou `peek:error` da extensão. */
    function receive(m) {
      const p = panels.get(m.id);
      if (!p) return false; // foi fechado enquanto a resposta vinha
      if (m.type === 'peek:error') {
        p.status = 'error';
        p.message = m.message;
        p.body.replaceChildren(h('div', 'pk-msg err', m.message));
        p.foot.textContent = '';
      } else {
        p.status = 'ready';
        p.data = m;
        fill(p, m);
      }
      place();
      changed();
      return true;
    }

    /** Retrato para os testes. */
    function state() {
      return [...panels.values()].map((p) => ({
        id: p.id, from: p.from, key: p.key === undefined ? null : p.key, depth: p.depth, status: p.status, message: p.message,
        title: p.el.querySelector('.pk-title').textContent, filter: p.el.querySelector('.pk-filter').textContent,
        columns: [...p.el.querySelectorAll('th .n')].map((n) => n.textContent),
        rows: [...p.el.querySelectorAll('tbody tr')].slice(0, 5).map((tr) => [...tr.children].map((td) => td.textContent)),
        icons: [...p.el.querySelectorAll('td .fkgo')].map((b) => b.title),
        iconsOn: [...p.el.querySelectorAll('td .fkgo.on')].map((b) => b.dataset.key),
        foot: p.foot.textContent, body: p.body.textContent.slice(0, 200), hidden: p.el.style.visibility === 'hidden',
      }));
    }

    return { open, toggle, isOpen, receive, close, closeAll, closeTop, place, state, has: () => panels.size > 0, panelEl: (id) => (panels.get(id) || {}).el, count: () => panels.size };
  }

  const api = { create, button };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Peeks = api;
})(typeof window !== 'undefined' ? window : globalThis);
