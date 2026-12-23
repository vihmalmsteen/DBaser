// Lógica pura do grafo do pipeline (sem DOM): disposição dos nós, geometria das arestas, textos e o SVG de cada peça. Carregado pela
// webview (window.PipelineLogic) e pelos testes em Node (require). O grafo vem de src/core/pipelineGraph.ts:
// { nodes: [{ id, index, name?, engine, where, state, stale, stored, rows?, more?, outputs }], edges: [{ from, to, via }] }.
(function (root) {
  const I18n = root.I18n || require('./i18n.js');
  const { t, tn, num } = I18n;
  const DEFAULTS = { w: 184, h: 66, gapX: 54, gapY: 14, pad: 16, compGap: 40, wrap: 2600 };
  const opt = (o) => Object.assign({}, DEFAULTS, o || {});

  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  /** Corta o texto para caber em `px` pixels (fonte de ~6.6 px por caractere). */
  const fit = (s, px) => {
    const max = Math.max(3, Math.floor(px / 6.6));
    const text = String(s);
    return text.length > max ? text.slice(0, max - 1) + '…' : text;
  };

  /**
   * Posição de cada nó. Quem usa o resultado de outro fica à direita dele (camadas pelo caminho mais longo); dentro da camada, a ordem
   * reduz cruzamentos (média das posições dos vizinhos) e desempata pela ordem das células. Cada grupo ligado é um bloco, e os blocos vão
   * lado a lado na ordem do notebook (o painel é largo e baixo), quebrando a linha em `wrap`. Determinístico.
   */
  function layout(nodes, edges, o) {
    const k = opt(o);
    const ids = nodes.map((n) => n.id);
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const preds = new Map(ids.map((id) => [id, []]));
    const succs = new Map(ids.map((id) => [id, []]));
    for (const e of edges) {
      if (!byId.has(e.from) || !byId.has(e.to) || e.from === e.to) continue;
      preds.get(e.to).push(e.from);
      succs.get(e.from).push(e.to);
    }
    // camada = caminho mais longo desde uma fonte; num ciclo, a aresta de volta é ignorada
    const layer = new Map();
    const visiting = new Set();
    const depth = (id) => {
      if (layer.has(id)) return layer.get(id);
      if (visiting.has(id)) return 0;
      visiting.add(id);
      let d = 0;
      for (const p of preds.get(id)) d = Math.max(d, depth(p) + 1);
      visiting.delete(id);
      layer.set(id, d);
      return d;
    };
    ids.forEach(depth);
    // uma fonte (sem pais) fica logo antes do primeiro nó que a usa: uma preparação no começo do notebook não estica uma aresta por
    // cima das camadas do meio
    for (const id of ids) {
      if (preds.get(id).length > 0 || succs.get(id).length === 0) continue;
      layer.set(id, Math.max(layer.get(id), Math.min(...succs.get(id).map((x) => layer.get(x))) - 1));
    }

    // grupos ligados (sem direção), na ordem da primeira célula de cada um
    const comp = new Map();
    const comps = [];
    for (const n of [...nodes].sort((a, b) => a.index - b.index)) {
      if (comp.has(n.id)) continue;
      const members = [];
      const stack = [n.id];
      comp.set(n.id, comps.length);
      while (stack.length) {
        const id = stack.pop();
        members.push(id);
        for (const nb of [...preds.get(id), ...succs.get(id)]) {
          if (!comp.has(nb)) {
            comp.set(nb, comps.length);
            stack.push(nb);
          }
        }
      }
      comps.push(members);
    }

    const pos = {};
    let x0 = k.pad;
    let y0 = k.pad;
    let shelfH = 0;
    let width = 0;
    for (const members of comps) {
      const min = Math.min(...members.map((id) => layer.get(id)));
      const cols = [];
      for (const id of members) {
        const l = layer.get(id) - min;
        (cols[l] = cols[l] || []).push(id);
      }
      for (const col of cols) col.sort((a, b) => byId.get(a).index - byId.get(b).index);
      // média das posições dos vizinhos, indo e voltando algumas vezes
      const order = new Map();
      const renumber = () => cols.forEach((col) => col.forEach((id, i) => order.set(id, i)));
      renumber();
      const bary = (id, side) => {
        const nbs = side.get(id).filter((x) => order.has(x) && comp.get(x) === comp.get(id));
        return nbs.length ? nbs.reduce((s, x) => s + order.get(x), 0) / nbs.length : order.get(id);
      };
      for (let pass = 0; pass < 4; pass++) {
        const forward = pass % 2 === 0;
        const seq = forward ? cols.slice(1) : cols.slice(0, -1).reverse();
        for (const col of seq) {
          const b = new Map(col.map((id) => [id, bary(id, forward ? preds : succs)]));
          col.sort((a, c) => b.get(a) - b.get(c) || byId.get(a).index - byId.get(c).index);
          col.forEach((id, i) => order.set(id, i));
        }
      }
      const rows = Math.max(...cols.map((c) => (c ? c.length : 0)));
      const w = cols.length * (k.w + k.gapX) - k.gapX;
      const h = rows * (k.h + k.gapY) - k.gapY;
      if (x0 > k.pad && x0 + w > k.wrap) {
        x0 = k.pad;
        y0 += shelfH + k.compGap;
        shelfH = 0;
      }
      cols.forEach((col, l) => {
        if (!col) return;
        const colH = col.length * (k.h + k.gapY) - k.gapY;
        const top = y0 + (h - colH) / 2; // coluna centrada na altura do bloco
        col.forEach((id, i) => {
          pos[id] = { x: x0 + l * (k.w + k.gapX), y: Math.round(top + i * (k.h + k.gapY)), w: k.w, h: k.h };
        });
      });
      x0 += w + k.compGap;
      width = Math.max(width, x0 - k.compGap + k.pad);
      shelfH = Math.max(shelfH, h);
    }
    return { pos, width: Math.max(width, k.pad * 2), height: nodes.length ? y0 + shelfH + k.pad : k.pad * 2 };
  }

  /** Os ids dos nós avulsos: não usam nenhum outro e nenhum outro os usa (um DDL, uma consulta solta). */
  function standalone(nodes, edges) {
    const linked = new Set();
    for (const e of edges) {
      if (e.from === e.to) continue;
      linked.add(e.from);
      linked.add(e.to);
    }
    return new Set(nodes.filter((n) => !linked.has(n.id)).map((n) => n.id));
  }

  /** O caminho (SVG `d`) de uma aresta: da direita de `a` à esquerda de `b`; para trás (ciclo, mesma coluna), dá a volta por baixo. */
  function edgePath(a, b) {
    const x1 = a.x + a.w;
    const y1 = a.y + a.h / 2;
    const x2 = b.x;
    const y2 = b.y + b.h / 2;
    if (x2 > x1 + 4) {
      const dx = Math.max(22, (x2 - x1) / 2);
      return `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`;
    }
    const yb = Math.max(a.y + a.h, b.y + b.h) + 22;
    return `M${x1},${y1} C${x1 + 36},${y1} ${x1 + 36},${yb} ${(x1 + x2) / 2},${yb} S${x2 - 36},${y2} ${x2},${y2}`;
  }

  const ENGINE_LABEL = () => ({ remote: t('connection'), local: 'Local', python: 'Python', write: t('write') });

  /** A 2ª linha do nó: onde roda (a cor da faixa já diz o tipo). */
  function whereText(n) {
    if (n.engine === 'local') return 'Local · DuckDB';
    if (n.engine === 'python') return n.where && n.where !== 'Python' ? n.where : 'Python';
    if (n.engine === 'write') return t('writes to {0}', n.where);
    return n.where;
  }

  /** A linha de estado de um nó: linhas do resultado, erro, rodando, na fila, nunca rodou; e "desatualizado". */
  function statusText(n) {
    let s;
    if (n.state === 'running') s = t('running…');
    else if (n.state === 'queued') s = t('queued');
    else if (n.state === 'error') s = t('error');
    else if (n.state === 'ok') s = n.rows !== undefined ? tn('{1} row', '{1} rows', n.rows, num(n.rows) + (n.more ? '+' : '')) : t('done');
    else s = t('not run');
    return n.stale ? `${s} · ${t('outdated')}` : s;
  }

  /** O texto da dica de um nó (passar o mouse). */
  function tooltip(n) {
    const lines = [`${n.name || '#' + (n.index + 1)} — ${ENGINE_LABEL()[n.engine] || n.engine}: ${n.where}`, statusText(n)];
    if (n.stored) lines.push(t('Result kept in the pipeline (other cells can use it).'));
    if (n.stale) lines.push(t('Outdated: the cell was edited, or something it uses ran again after it.'));
    for (const out of n.outputs || []) lines.push(`→ ${out}`);
    lines.push(t('Click: go to the cell · Double-click: run it'));
    return lines.join('\n');
  }

  /** O SVG de um nó (sem posição: quem desenha põe o `transform`). */
  function nodeSvg(n, box, selected) {
    const cls = ['node', `engine-${n.engine}`, `state-${n.state}`, n.stale ? 'stale' : '', n.stored ? 'stored' : '', selected ? 'selected' : ''].filter(Boolean).join(' ');
    const inner = box.w - 24;
    const title = n.name || '#' + (n.index + 1);
    // arquivo: só o nome (o caminho inteiro está na dica); tabela: como foi escrita
    const first = (n.outputs || [])[0];
    const out = first && /[\\/]/.test(first) && !/^[\w.]+$/.test(first) ? first.split(/[\\/]/).pop() : first;
    return (
      `<g class="${cls}" data-id="${esc(n.id)}" transform="translate(${box.x},${box.y})">` +
      `<title>${esc(tooltip(n))}</title>` +
      `<rect class="box" width="${box.w}" height="${box.h}" rx="5"/>` +
      `<rect class="stripe" width="5" height="${box.h}" rx="2"/>` +
      `<circle class="dot" cx="${box.w - 12}" cy="13" r="4.5"/>` +
      `<text class="name" x="13" y="18">${esc(fit(title, inner - 10))}</text>` +
      `<text class="where" x="13" y="34">${esc(fit(whereText(n), inner))}</text>` +
      `<text class="status" x="13" y="50">${esc(fit(statusText(n), inner))}</text>` +
      (out ? `<text class="output" x="13" y="62">${esc(fit('→ ' + out + ((n.outputs || []).length > 1 ? ` (+${n.outputs.length - 1})` : ''), inner))}</text>` : '') +
      `</g>`
    );
  }

  function edgeSvg(e, a, b, selected) {
    return `<path class="edge via-${e.via}${selected ? ' selected' : ''}" data-from="${esc(e.from)}" data-to="${esc(e.to)}" d="${edgePath(a, b)}" marker-end="url(#arrow)"/>`;
  }

  const api = { layout, standalone, edgePath, statusText, whereText, tooltip, nodeSvg, edgeSvg, fit, DEFAULTS };
  root.PipelineLogic = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
