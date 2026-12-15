// Lógica pura do diagrama ER (sem DOM): tamanho das tabelas, disposição (camadas com cruzamentos reduzidos), geometria das
// relações e o SVG de cada peça. Carregado pela webview (window.ErdLogic) e pelos testes em Node (require).
// O modelo vem de src/core/erd.ts: { tables: [{ key, name, schema?, kind, columns, external? }], relations: [{ from, fromColumns, to, toColumns }] }.
(function (root) {
  const I18n = root.I18n || require('./i18n.js');
  const { t, tn } = I18n;
  const DEFAULTS = { rowH: 20, headH: 30, padX: 10, minW: 150, hGap: 110, vGap: 36, maxWidth: 2400, flagW: 28, typeGap: 18, maxType: 24 };
  const opt = (o) => Object.assign({}, DEFAULTS, o || {});

  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

  /** Colunas desenhadas: todas, ou só as de chave (PK/FK). Tabelas externas só têm as referenciadas, então mostram tudo. */
  function visibleColumns(table, mode) {
    if (mode !== 'keys' || table.external) return table.columns;
    const keys = table.columns.filter((c) => c.primaryKey || c.foreignKey);
    return keys.length > 0 ? keys : table.columns.slice(0, 1);
  }
  const hiddenCount = (table, mode) => table.columns.length - visibleColumns(table, mode).length;

  /** O texto do cabeçalho: `esquema.tabela` quando o diagrama mistura esquemas. */
  const titleOf = (table, qualified) => (qualified && table.schema ? `${table.schema}.${table.name}` : table.name);

  /** Largura e altura de uma tabela, com `measure(texto)` = largura em pixels no estilo da tela. */
  function tableSize(table, mode, measure, qualified, o) {
    const k = opt(o);
    const cols = visibleColumns(table, mode);
    // `measure(texto, 'title' | 'name' | 'type')`: cada tipo de texto tem a sua fonte
    const head = measure(titleOf(table, qualified) + (table.kind === 'view' ? '  (view)' : ''), 'title') + k.padX * 2;
    let w = Math.max(k.minW, head);
    for (const c of cols) w = Math.max(w, k.flagW + measure(c.name, 'name') + k.typeGap + measure(clip(c.type || '', k.maxType), 'type') + k.padX);
    const rows = Math.max(1, cols.length) + (hiddenCount(table, mode) > 0 ? 1 : 0);
    return { w: Math.ceil(w), h: k.headH + rows * k.rowH + 6 };
  }

  // ---- disposição ----------------------------------------------------------------------------------------------------

  /** Pares únicos pai→filho (o filho tem a chave estrangeira); auto-relações não entram na disposição. */
  function edgesOf(model) {
    const seen = new Set();
    const out = [];
    for (const r of model.relations) {
      if (r.from === r.to) continue;
      const id = r.to + '\u0000' + r.from;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ parent: r.to, child: r.from });
    }
    return out;
  }

  /**
   * Posição de cada tabela. Tabelas referenciadas ficam à esquerda de quem as referencia (camadas), a ordem dentro da camada
   * reduz cruzamentos (média das posições dos vizinhos), grupos ligados são dispostos em fileiras, e as tabelas sem relação
   * ficam numa grade no fim. Determinístico: o mesmo modelo dá a mesma disposição.
   */
  function layout(model, mode, measure, o) {
    const k = opt(o);
    if (k.group && new Set(model.tables.map((tb) => tb.schema || '')).size > 1) return layoutGrouped(model, mode, measure, o);
    const qualified = new Set(model.tables.map((tb) => tb.schema || '')).size > 1;
    const size = new Map();
    for (const tb of model.tables) size.set(tb.key, tableSize(tb, mode, measure, qualified, k));
    const edges = edgesOf(model);
    const parents = new Map(model.tables.map((tb) => [tb.key, []]));
    const children = new Map(model.tables.map((tb) => [tb.key, []]));
    for (const e of edges) {
      if (!size.has(e.parent) || !size.has(e.child)) continue;
      parents.get(e.child).push(e.parent);
      children.get(e.parent).push(e.child);
    }
    // quem tem auto-relação precisa de espaço à direita para o laço
    const selfLoop = new Set(model.relations.filter((r) => r.from === r.to && size.has(r.from)).map((r) => r.from));
    const LOOP = 56;
    const names = new Map(model.tables.map((tb) => [tb.key, titleOf(tb, true).toLowerCase()]));
    const byName = (a, b) => (names.get(a) < names.get(b) ? -1 : names.get(a) > names.get(b) ? 1 : 0);

    // componentes ligados
    const comp = new Map();
    const comps = [];
    for (const tb of model.tables) {
      if (comp.has(tb.key)) continue;
      const members = [];
      const stack = [tb.key];
      comp.set(tb.key, comps.length);
      while (stack.length) {
        const n = stack.pop();
        members.push(n);
        for (const m of parents.get(n).concat(children.get(n))) {
          if (!comp.has(m)) {
            comp.set(m, comps.length);
            stack.push(m);
          }
        }
      }
      comps.push(members.sort(byName));
    }
    comps.sort((a, b) => byName(a[0], b[0])); // a ordem do modelo não pode mudar a disposição

    const boxes = {};
    const routes = {}; // `pai|filho` → pontos por onde o fio passa nas camadas do meio (relações que pulam camadas)
    const blocks = []; // { w, h, place(dx, dy) }
    const DUMMY_H = 14;

    for (const members of comps.filter((c) => c.length > 1)) {
      // 1) camadas: pai antes do filho (ciclos: a aresta que fecha o ciclo é ignorada)
      const rank = new Map();
      const state = new Map(); // 1 = visitando, 2 = pronto
      const order = [];
      const visit = (n) => {
        state.set(n, 1);
        for (const c of children.get(n).slice().sort(byName)) {
          if (!state.has(c)) visit(c);
        }
        state.set(n, 2);
        order.push(n);
      };
      const roots = members.filter((n) => parents.get(n).length === 0);
      for (const n of roots.concat(members)) if (!state.has(n)) visit(n);
      const topo = order.reverse(); // cada nó depois dos pais que não fecham ciclo
      const pos = new Map(topo.map((n, i) => [n, i]));
      for (const n of topo) {
        let r = 0;
        for (const p of parents.get(n)) if (pos.get(p) < pos.get(n)) r = Math.max(r, rank.get(p) + 1);
        rank.set(n, r);
      }
      // tabelas-fonte (ninguém as referencia) vão para junto de quem as usa, em vez de ficarem coladas à esquerda
      for (const n of members) {
        if (parents.get(n).length > 0) continue;
        const kids = children.get(n).filter((c) => pos.get(n) < pos.get(c));
        if (kids.length) rank.set(n, Math.max(rank.get(n), Math.min(...kids.map((c) => rank.get(c))) - 1));
      }

      // 2) nós virtuais: uma relação que pula camadas passa por uma "faixa" em cada camada do meio, para o fio contornar
      //    as tabelas (e não passar por trás delas)
      const up = new Map();
      const down = new Map();
      const hOf = new Map();
      const wOf = new Map();
      const addNode = (n, w, h) => {
        up.set(n, []);
        down.set(n, []);
        wOf.set(n, w);
        hOf.set(n, h);
      };
      for (const n of members) addNode(n, size.get(n).w, size.get(n).h);
      const chains = []; // { pair, nodes: [id por camada intermediária, na ordem pai→filho] }
      let seq = 0;
      for (const e of edges) {
        if (!rank.has(e.parent) || !rank.has(e.child) || !members.includes(e.parent)) continue;
        const a = rank.get(e.parent);
        const b = rank.get(e.child);
        if (b <= a) continue; // fecha ciclo: fio direto
        let prev = e.parent;
        const mid = [];
        for (let r = a + 1; r < b; r++) {
          const d = `\u0000d${seq++}`;
          addNode(d, 0, DUMMY_H);
          rank.set(d, r);
          mid.push(d);
          down.get(prev).push(d);
          up.get(d).push(prev);
          prev = d;
        }
        down.get(prev).push(e.child);
        up.get(e.child).push(prev);
        if (mid.length) chains.push({ pair: `${e.parent}|${e.child}`, nodes: mid });
      }

      const layers = [];
      for (const n of rank.keys()) {
        if (!up.has(n)) continue;
        (layers[rank.get(n)] = layers[rank.get(n)] || []).push(n);
      }
      for (let i = 0; i < layers.length; i++) layers[i] = layers[i] || [];
      const degree = (n) => up.get(n).length + down.get(n).length;
      const label = (n) => (n.charCodeAt(0) === 0 ? n : names.get(n));
      const cmp = (a, b) => degree(b) - degree(a) || (label(a) < label(b) ? -1 : label(a) > label(b) ? 1 : 0);
      for (const l of layers) l.sort(cmp);

      // 3) ordem dentro da camada: média do centro vertical dos vizinhos (varreduras para baixo e para cima)
      const cy = new Map();
      const stack = () => {
        for (const l of layers) {
          let y = 0;
          for (const n of l) {
            cy.set(n, y + hOf.get(n) / 2);
            y += hOf.get(n) + (wOf.get(n) === 0 ? k.vGap / 3 : k.vGap);
          }
        }
      };
      stack();
      const bary = (n, lower) => {
        const ns = lower ? up.get(n) : down.get(n);
        return ns.length ? ns.reduce((s, m) => s + cy.get(m), 0) / ns.length : cy.get(n);
      };
      for (let pass = 0; pass < 10; pass++) {
        const downward = pass % 2 === 0;
        const seqIdx = downward ? layers.map((_, i) => i).slice(1) : layers.map((_, i) => i).slice(0, -1).reverse();
        for (const i of seqIdx) {
          const l = layers[i];
          const score = new Map(l.map((n) => [n, bary(n, downward)]));
          l.sort((a, b) => score.get(a) - score.get(b) || cmp(a, b));
          stack();
        }
      }

      // 4) coordenadas: camadas lado a lado, cada uma centralizada na altura da maior
      const gapOf = (n) => (wOf.get(n) === 0 ? k.vGap / 3 : k.vGap);
      const heights = layers.map((l) => l.reduce((s, n, i) => s + hOf.get(n) + (i < l.length - 1 ? gapOf(n) : 0), 0));
      const H = Math.max(...heights);
      let x = 0;
      const local = {};
      const dummyAt = new Map();
      layers.forEach((l, i) => {
        const w = Math.max(...l.map((n) => wOf.get(n)));
        let y = (H - heights[i]) / 2;
        for (const n of l) {
          if (wOf.get(n) === 0) dummyAt.set(n, { x: x + w / 2, y: y + hOf.get(n) / 2 });
          else local[n] = { x, y, w: wOf.get(n), h: hOf.get(n) };
          y += hOf.get(n) + gapOf(n);
        }
        // o laço de uma auto-relação sai pela direita: reserva o espaço antes da camada seguinte
        const loop = l.some((n) => selfLoop.has(n)) ? LOOP : 0;
        x += w + k.hGap + loop;
      });
      const localRoutes = chains.map((c) => ({ pair: c.pair, pts: c.nodes.map((d) => dummyAt.get(d)) }));
      blocks.push({
        w: x - k.hGap,
        h: H,
        place: (dx, dy) => {
          for (const n of Object.keys(local)) boxes[n] = { x: local[n].x + dx, y: local[n].y + dy, w: local[n].w, h: local[n].h };
          for (const r of localRoutes) routes[r.pair] = r.pts.map((p) => ({ x: p.x + dx, y: p.y + dy }));
        },
      });
    }

    // grupos ligados, maiores primeiro, em fileiras
    blocks.sort((a, b) => b.w * b.h - a.w * a.h);
    let cx = 0;
    let cyRow = 0;
    let rowH = 0;
    let width = 0;
    const gap = k.hGap * 0.6;
    for (const b of blocks) {
      if (cx > 0 && cx + b.w > k.maxWidth) {
        cx = 0;
        cyRow += rowH + k.vGap * 2;
        rowH = 0;
      }
      b.place(cx, cyRow);
      cx += b.w + gap;
      rowH = Math.max(rowH, b.h);
      width = Math.max(width, cx - gap);
    }
    let height = blocks.length ? cyRow + rowH : 0;

    // tabelas sem relação com outras: grade abaixo
    const alone = comps.filter((c) => c.length === 1).map((c) => c[0]);
    if (alone.length) {
      if (blocks.length) height += k.vGap * 2;
      let x = 0;
      let y = height;
      let rh = 0;
      for (const n of alone) {
        const s = size.get(n);
        const extra = selfLoop.has(n) ? LOOP : 0;
        if (x > 0 && x + s.w + extra > Math.max(k.maxWidth, width)) {
          x = 0;
          y += rh + k.vGap;
          rh = 0;
        }
        boxes[n] = { x, y, w: s.w, h: s.h };
        x += s.w + extra + k.hGap * 0.4;
        rh = Math.max(rh, s.h);
        width = Math.max(width, x - k.hGap * 0.4);
      }
      height = y + rh;
    }
    return { boxes, routes, width, height, qualified };
  }

  /** Retângulo que contém todas as caixas. */
  function bounds(boxes) {
    const bs = Array.isArray(boxes) ? boxes : Object.values(boxes);
    if (!bs.length) return { x: 0, y: 0, w: 0, h: 0 };
    const x1 = Math.min(...bs.map((b) => b.x));
    const y1 = Math.min(...bs.map((b) => b.y));
    const x2 = Math.max(...bs.map((b) => b.x + b.w));
    const y2 = Math.max(...bs.map((b) => b.y + b.h));
    return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
  }

  /** Escala e deslocamento para o conteúdo caber na janela (sem ampliar além de `maxScale`). */
  function fit(bbox, viewW, viewH, margin, maxScale) {
    const m = margin === undefined ? 24 : margin;
    if (!bbox.w || !bbox.h || viewW <= 2 * m || viewH <= 2 * m) return { scale: 1, tx: m - bbox.x, ty: m - bbox.y };
    const scale = Math.min((viewW - 2 * m) / bbox.w, (viewH - 2 * m) / bbox.h, maxScale || 1);
    return { scale, tx: (viewW - bbox.w * scale) / 2 - bbox.x * scale, ty: (viewH - bbox.h * scale) / 2 - bbox.y * scale };
  }

  // ---- relações --------------------------------------------------------------------------------------------------------

  /** Altura (no diagrama) do centro da linha de uma coluna; se ela não está visível, o centro do cabeçalho. */
  function rowY(table, box, colName, mode, o) {
    const k = opt(o);
    const cols = visibleColumns(table, mode);
    const i = cols.findIndex((c) => c.name.toLowerCase() === String(colName).toLowerCase());
    return box.y + (i < 0 ? k.headH / 2 : k.headH + i * k.rowH + k.rowH / 2);
  }

  /**
   * Geometria de uma relação: o fio (curva de Bézier entre as laterais das duas tabelas, ou um laço quando uma está sobre a
   * outra) e os símbolos das pontas — "um" (barra) no lado referenciado, "muitos" (pé de galinha, com círculo se a chave
   * estrangeira aceita NULL) no lado de quem referencia.
   */
  function edgeGeometry(rel, tables, boxes, mode, o, route) {
    const child = tables.get(rel.from);
    const parent = tables.get(rel.to);
    const cb = boxes[rel.from];
    const pb = boxes[rel.to];
    if (!child || !parent || !cb || !pb) return null;
    const y1 = rowY(child, cb, rel.fromColumns[0], mode, o);
    const y2 = rowY(parent, pb, rel.toColumns[0], mode, o);
    const stub = 14;
    let x1, x2, d1, d2, loop = false, routed = false;
    if (route && route.length) {
      // a relação tem rota (pula camadas ou desvia de tabelas): sai de frente para o pai, passa pelos pontos e chega a ele
      const f = facing(cb, pb);
      x1 = f.x1; d1 = f.d1; x2 = f.x2; d2 = f.d2; routed = true;
    } else if (cb.x + cb.w + 24 <= pb.x) {
      x1 = cb.x + cb.w; d1 = 1; x2 = pb.x; d2 = -1;
    } else if (pb.x + pb.w + 24 <= cb.x) {
      x1 = cb.x; d1 = -1; x2 = pb.x + pb.w; d2 = 1;
    } else {
      x1 = cb.x + cb.w; d1 = 1; x2 = pb.x + pb.w; d2 = 1; loop = true;
    }
    const a = { x: x1 + d1 * stub, y: y1 };
    const b = { x: x2 + d2 * stub, y: y2 };
    let path;
    if (routed) {
      const pts = [a].concat(route.slice().reverse(), [b]); // do filho para o pai
      path = `M ${x1} ${y1} L ${a.x} ${a.y}`;
      for (let i = 1; i < pts.length; i++) {
        const p = pts[i - 1];
        const q = pts[i];
        const s = Math.sign(q.x - p.x) || d1;
        const kx = Math.max(20, Math.abs(q.x - p.x) * 0.5);
        path += ` C ${p.x + s * kx} ${p.y}, ${q.x - s * kx} ${q.y}, ${q.x} ${q.y}`;
      }
      path += ` L ${x2} ${y2}`;
    } else if (loop) {
      const out = Math.max(a.x, b.x) + 36 + (rel.from === rel.to ? 10 : 0);
      path = `M ${x1} ${y1} L ${a.x} ${a.y} C ${out} ${a.y}, ${out} ${b.y}, ${b.x} ${b.y} L ${x2} ${y2}`;
    } else {
      const kx = Math.max(30, Math.abs(b.x - a.x) * 0.5);
      path = `M ${x1} ${y1} L ${a.x} ${a.y} C ${a.x + d1 * kx} ${a.y}, ${b.x + d2 * kx} ${b.y}, ${b.x} ${b.y} L ${x2} ${y2}`;
    }
    const nullable = rel.fromColumns.every((n) => {
      const c = child.columns.find((cc) => cc.name.toLowerCase() === n.toLowerCase());
      return c ? c.nullable : false;
    });
    // pé de galinha no filho, barra no pai
    const crow = `M ${x1 + d1 * 11} ${y1} L ${x1} ${y1 - 6} M ${x1 + d1 * 11} ${y1} L ${x1} ${y1} M ${x1 + d1 * 11} ${y1} L ${x1} ${y1 + 6}`;
    const bar = `M ${x2 + d2 * 8} ${y2 - 6} L ${x2 + d2 * 8} ${y2 + 6}`;
    return { d: path, crow, bar, circle: nullable ? { cx: x1 + d1 * 17, cy: y1, r: 3 } : null, from: { x: x1, y: y1, dir: d1 }, to: { x: x2, y: y2, dir: d2 }, loop, routed };
  }

  /** Conjunto de tabelas e de relações ligadas a `key` (para destacar a seleção). */
  function neighborhood(model, key) {
    const tables = new Set([key]);
    const relations = new Set();
    model.relations.forEach((r, i) => {
      if (r.from === key || r.to === key) {
        relations.add(i);
        tables.add(r.from);
        tables.add(r.to);
      }
    });
    return { tables, relations };
  }

  // ---- SVG ---------------------------------------------------------------------------------------------------------------

  /** Uma tabela. As classes dão as cores (CSS da webview ou o <style> da exportação). `box` = { x, y, w, h }. */
  function tableMarkup(table, box, mode, qualified, o) {
    const k = opt(o);
    const cols = visibleColumns(table, mode);
    const hidden = hiddenCount(table, mode);
    const cls = ['tbl', table.kind === 'view' ? 'view' : '', table.external ? 'external' : ''].filter(Boolean).join(' ');
    let s = `<g class="${cls}" data-key="${esc(table.key)}" transform="translate(${box.x} ${box.y})">`;
    s += `<rect class="body" width="${box.w}" height="${box.h}" rx="6"/>`;
    s += `<path class="head" d="M0 ${k.headH} V6 a6 6 0 0 1 6 -6 H${box.w - 6} a6 6 0 0 1 6 6 V${k.headH} Z"/>`;
    s += `<text class="title" x="${k.padX}" y="${k.headH / 2 + 5}">${esc(titleOf(table, qualified))}${table.kind === 'view' ? '<tspan class="tag">  (view)</tspan>' : ''}</text>`;
    cols.forEach((c, i) => {
      const y = k.headH + i * k.rowH;
      const flag = c.primaryKey ? 'PK' : c.foreignKey ? 'FK' : '';
      s += `<g class="col${c.primaryKey ? ' pk' : ''}${c.foreignKey ? ' fk' : ''}" data-col="${esc(c.name)}">`;
      s += `<rect class="rowbg" y="${y}" width="${box.w}" height="${k.rowH}"/>`;
      if (flag) s += `<text class="flag ${flag.toLowerCase()}" x="${k.padX - 2}" y="${y + k.rowH / 2 + 4}">${flag}</text>`;
      s += `<text class="cname" x="${k.flagW}" y="${y + k.rowH / 2 + 4}">${esc(c.name)}</text>`;
      if (c.type) s += `<text class="ctype" x="${box.w - k.padX}" y="${y + k.rowH / 2 + 4}" text-anchor="end">${esc(clip(c.type, k.maxType))}</text>`;
      s += `<title>${esc(c.name)}${c.type ? ' — ' + esc(c.type) : ''}${c.nullable ? '' : ' — NOT NULL'}</title></g>`;
    });
    if (hidden > 0) {
      const y = k.headH + cols.length * k.rowH;
      s += `<text class="more" x="${k.flagW}" y="${y + k.rowH / 2 + 4}">… +${tn('{0} column', '{0} columns', hidden)}</text>`;
    }
    return s + '</g>';
  }

  /** Uma relação (fio + símbolos). */
  function edgeMarkup(rel, index, geom) {
    if (!geom) return '';
    const label = esc(rel.name || '');
    let s = `<g class="rel" data-rel="${index}" data-from="${esc(rel.from)}" data-to="${esc(rel.to)}">`;
    s += `<path class="wire" d="${geom.d}"/><path class="hit" d="${geom.d}"/>`;
    s += `<path class="mark" d="${geom.crow}"/><path class="mark" d="${geom.bar}"/>`;
    if (geom.circle) s += `<circle class="mark open" cx="${geom.circle.cx}" cy="${geom.circle.cy}" r="${geom.circle.r}"/>`;
    return s + (label ? `<title>${label}</title>` : '') + '</g>';
  }

  /** Cores fixas da exportação (a tela usa as cores do tema do VS Code via CSS). */
  const EXPORT_CSS = `
.bg{fill:#ffffff}
.tbl .body{fill:#ffffff;stroke:#8b95a5;stroke-width:1}
.tbl .head{fill:#2f5f98}
.tbl.view .head{fill:#6a5a98}.tbl.view .body{stroke-dasharray:5 3}
.tbl.external{opacity:.6}.tbl.external .head{fill:#7b8594}
.title{fill:#ffffff;font:600 13px Consolas,Menlo,monospace}.tag{font-weight:400;opacity:.8}
.cname{fill:#1f2933;font:12px Consolas,Menlo,monospace}.ctype{fill:#6b7684;font:11px Consolas,Menlo,monospace}
.col.pk .cname{font-weight:700}.rowbg{fill:transparent}.col:nth-child(even) .rowbg{fill:#f2f5f9}
.flag{font:700 9px Consolas,Menlo,monospace}.flag.pk{fill:#b7791f}.flag.fk{fill:#2b6cb0}
.more{fill:#8b95a5;font:italic 11px Consolas,Menlo,monospace}
.gbox{fill:#f5f7fa;stroke:#b4bdcb;stroke-width:1.2;stroke-dasharray:7 4}.glabel{fill:#5b6b7f;font:600 12px Segoe UI,Arial,sans-serif}
.rel .wire{fill:none;stroke:#5b6b7f;stroke-width:1.4}.rel .hit{display:none}
.rel .mark{fill:none;stroke:#5b6b7f;stroke-width:1.4}.rel .mark.open{fill:#ffffff}`;

  /** SVG completo (autossuficiente) do diagrama, para exportar. `edges` = lista de { rel, index, geom }. */
  function svgDocument(scene, o) {
    const pad = 24;
    const b = sceneBounds(scene.boxes, scene.groups, scene.points);
    const w = Math.ceil(b.w + pad * 2);
    const h = Math.ceil(b.h + pad * 2);
    const body = (scene.groups || []).map(groupMarkup).join('') + scene.edges.map((e) => edgeMarkup(e.rel, e.index, e.geom)).join('') + scene.tables.map((tb) => tableMarkup(tb.table, scene.boxes[tb.table.key], scene.mode, scene.qualified, o)).join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><style>${EXPORT_CSS}</style><rect class="bg" width="${w}" height="${h}"/><g transform="translate(${pad - b.x} ${pad - b.y})">${body}</g></svg>`;
  }

  // ---- grupos por esquema -------------------------------------------------------------------------------------------------

  const GROUP_PAD = 18;
  const GROUP_TOP = 36;
  const GROUP_GAP = 56;

  /** Retângulo de um grupo: contém as caixas dos membros, com margem e espaço para o rótulo em cima. */
  function groupRect(boxes, keys) {
    const bs = keys.map((k) => boxes[k]).filter(Boolean);
    if (!bs.length) return { x: 0, y: 0, w: 0, h: 0 };
    const x1 = Math.min(...bs.map((b) => b.x));
    const y1 = Math.min(...bs.map((b) => b.y));
    const x2 = Math.max(...bs.map((b) => b.x + b.w));
    const y2 = Math.max(...bs.map((b) => b.y + b.h));
    return { x: x1 - GROUP_PAD, y: y1 - GROUP_TOP, w: x2 - x1 + 2 * GROUP_PAD, h: y2 - y1 + GROUP_TOP + GROUP_PAD };
  }

  /** Esquemas distintos do modelo. */
  const schemasOf = (model) => [...new Set(model.tables.map((tb) => tb.schema || ''))];

  /** Lados de cada tabela por onde a relação sai (filho) e chega (pai): de frente um para o outro; sobrepostas, as duas pela direita. */
  function facing(cb, pb) {
    if (pb.x + pb.w + 24 <= cb.x) return { x1: cb.x, d1: -1, x2: pb.x + pb.w, d2: 1 };
    if (cb.x + cb.w + 24 <= pb.x) return { x1: cb.x + cb.w, d1: 1, x2: pb.x, d2: -1 };
    return { x1: cb.x + cb.w, d1: 1, x2: pb.x + pb.w, d2: 1 };
  }

  /** O segmento (x1,y1)-(x2,y2) atravessa o retângulo (com folga `pad`)? Liang–Barsky. */
  function segmentHits(x1, y1, x2, y2, r, pad) {
    const xmin = r.x - pad, xmax = r.x + r.w + pad, ymin = r.y - pad, ymax = r.y + r.h + pad;
    const dx = x2 - x1, dy = y2 - y1;
    let t0 = 0, t1 = 1;
    for (const [p, q] of [[-dx, x1 - xmin], [dx, xmax - x1], [-dy, y1 - ymin], [dy, ymax - y1]]) {
      if (p === 0) {
        if (q < 0) return false;
      } else {
        const tb = q / p;
        if (p < 0) {
          if (tb > t1) return false;
          if (tb > t0) t0 = tb;
        } else {
          if (tb < t0) return false;
          if (tb < t1) t1 = tb;
        }
      }
    }
    return true;
  }

  /**
   * Relações entre esquemas cujo caminho reto bate numa tabela (de qualquer grupo) ganham uma rota por cima ou por baixo do
   * diagrama: sai do filho, sobe/desce até uma "pista" livre, corre na horizontal e volta ao pai. Cada uma usa a sua pista.
   */
  function detourRoutes(model, boxes, routes, of, outer) {
    const centerY = outer.y + outer.h / 2;
    let up = 0;
    let down = 0;
    for (const r of model.relations) {
      if (of.get(r.from) === of.get(r.to)) continue;
      const cb = boxes[r.from];
      const pb = boxes[r.to];
      if (!cb || !pb) continue;
      const f = facing(cb, pb);
      const y1 = cb.y + 40;
      const y2 = pb.y + 40;
      const blocked = Object.entries(boxes).some(([k, bx]) => k !== r.from && k !== r.to && segmentHits(f.x1, y1, f.x2, y2, bx, 6));
      if (!blocked) continue;
      const above = (y1 + y2) / 2 < centerY;
      const lane = above ? outer.y - 22 - 14 * up++ : outer.y + outer.h + 22 + 14 * down++;
      const a = { x: f.x1 + f.d1 * 14, y: y1 };
      const b = { x: f.x2 + f.d2 * 14, y: y2 };
      // ordem pai → filho (o desenho percorre ao contrário, do filho para o pai)
      routes[`${r.to}|${r.from}`] = [{ x: b.x + f.d2 * 34, y: lane }, { x: a.x + f.d1 * 34, y: lane }];
    }
  }

  /**
   * Disposição com uma caixa por esquema: cada esquema é disposto sozinho (com as relações internas dele), e as caixas ficam
   * em fileiras — os esquemas mais referenciados pelos outros primeiro. Relações entre esquemas são fios diretos.
   */
  function layoutGrouped(model, mode, measure, o) {
    const k = opt(o);
    const schemaOf = (tb) => tb.schema || '';
    const names = schemasOf(model);
    const part = new Map(names.map((n) => [n, []]));
    for (const tb of model.tables) part.get(schemaOf(tb)).push(tb);
    const of = new Map(model.tables.map((tb) => [tb.key, schemaOf(tb)]));
    const score = new Map(names.map((n) => [n, 0]));
    for (const r of model.relations) {
      const a = of.get(r.from);
      const b = of.get(r.to);
      if (a === undefined || b === undefined || a === b) continue;
      score.set(b, score.get(b) + 1);
      score.set(a, score.get(a) - 1);
    }
    names.sort((x, y) => score.get(y) - score.get(x) || (x < y ? -1 : x > y ? 1 : 0));

    const blocks = names.map((n) => {
      const tables = part.get(n);
      const keys = new Set(tables.map((tb) => tb.key));
      const sub = layout({ tables, relations: model.relations.filter((r) => keys.has(r.from) && keys.has(r.to)) }, mode, measure, Object.assign({}, o, { group: false }));
      const b = bounds(sub.boxes);
      const external = tables.every((tb) => tb.external);
      return { schema: n, label: (n || t('(no schema)')) + (external ? ' · ' + t('out of scope') : ''), sub, b, w: b.w + 2 * GROUP_PAD, h: b.h + GROUP_TOP + GROUP_PAD, keys: tables.map((tb) => tb.key) };
    });

    const boxes = {};
    const routes = {};
    const groups = [];
    let x = 0;
    let y = 0;
    let rowH = 0;
    let width = 0;
    for (const blk of blocks) {
      if (x > 0 && x + blk.w > k.maxWidth) {
        x = 0;
        y += rowH + GROUP_GAP;
        rowH = 0;
      }
      const dx = x + GROUP_PAD - blk.b.x;
      const dy = y + GROUP_TOP - blk.b.y;
      for (const [key, b] of Object.entries(blk.sub.boxes)) boxes[key] = { x: b.x + dx, y: b.y + dy, w: b.w, h: b.h };
      for (const [pair, pts] of Object.entries(blk.sub.routes)) routes[pair] = pts.map((p) => ({ x: p.x + dx, y: p.y + dy }));
      groups.push({ schema: blk.schema, label: blk.label, keys: blk.keys });
      x += blk.w + GROUP_GAP;
      rowH = Math.max(rowH, blk.h);
      width = Math.max(width, x - GROUP_GAP);
    }
    // as pistas ficam além das caixas (e dos rótulos delas), não por cima
    detourRoutes(model, boxes, routes, of, bounds(groups.map((g) => groupRect(boxes, g.keys))));
    // o nome do esquema já está na caixa: as tabelas não precisam do prefixo
    return { boxes, routes, groups, width, height: y + rowH, qualified: false };
  }

  /** O grupo desenhado: caixa tracejada com o nome do esquema. `g` = { label, x, y, w, h }. */
  function groupMarkup(g) {
    return `<g class="grp" data-schema="${esc(g.schema === undefined ? g.label : g.schema)}"><rect class="gbox" x="${g.x}" y="${g.y}" width="${g.w}" height="${g.h}" rx="10"/><text class="glabel" x="${g.x + 14}" y="${g.y + 23}">${esc(g.label)}</text></g>`;
  }

  /** Retângulo que contém caixas e grupos (o que a tela ajusta e a exportação recorta). */
  function sceneBounds(boxes, groups, points) {
    const rects = Object.values(boxes).concat((groups || []).filter((g) => g.w > 0)).concat((points || []).map((p) => ({ x: p.x, y: p.y, w: 0, h: 0 })));
    return bounds(rects);
  }

  /** Reúne o que o desenho precisa (tabelas, caixas, geometria das relações). */
  /** Pontos da rota de uma relação, se a disposição automática ainda vale para as duas tabelas (`moved` = as que o usuário mexeu). */
  function routeFor(rel, routes, moved) {
    if (!routes || (moved && (moved.has(rel.from) || moved.has(rel.to)))) return undefined;
    return routes[`${rel.to}|${rel.from}`];
  }

  function buildScene(model, boxes, mode, qualified, o, routes, moved, groups) {
    const tables = new Map(model.tables.map((tb) => [tb.key, tb]));
    const edges = model.relations.map((rel, index) => {
      const route = routeFor(rel, routes, moved);
      return { rel, index, route, geom: edgeGeometry(rel, tables, boxes, mode, o, route) };
    }).filter((e) => e.geom);
    const points = edges.flatMap((e) => (e.geom.routed ? e.route : []));
    const rects = (groups || []).map((g) => Object.assign({}, g, groupRect(boxes, g.keys)));
    return { mode, qualified, boxes, groups: rects, points, tables: model.tables.filter((tb) => boxes[tb.key]).map((table) => ({ table })), edges };
  }

  // ---- destaque ao passar o mouse -------------------------------------------------------------------------------------------

  const lc = (s) => String(s).toLowerCase();
  /** Identifica uma coluna de uma tabela (sem diferenciar maiúsculas no nome da coluna). */
  const colKey = (key, name) => key + '\u0000' + lc(name);

  /** Índices das relações de que a coluna participa (como chave estrangeira ou como coluna referenciada). */
  function relationsOfColumn(model, key, col) {
    const out = [];
    model.relations.forEach((r, i) => {
      const asChild = r.from === key && r.fromColumns.some((c) => lc(c) === lc(col));
      const asParent = r.to === key && r.toColumns.some((c) => lc(c) === lc(col));
      if (asChild || asParent) out.push(i);
    });
    return out;
  }

  /**
   * O que acender quando o mouse está sobre uma relação (`{ rel }`) ou sobre uma coluna (`{ key, col }`): as relações
   * envolvidas e as colunas das duas pontas de cada uma (chave composta acende todas). Coluna sem relação não acende nada.
   */
  function hoverTargets(model, target) {
    const rels = new Set();
    const cols = new Set();
    const add = (i) => {
      const r = model.relations[i];
      if (!r) return;
      rels.add(i);
      r.fromColumns.forEach((c) => cols.add(colKey(r.from, c)));
      r.toColumns.forEach((c) => cols.add(colKey(r.to, c)));
    };
    if (target && target.rel !== undefined) add(target.rel);
    else if (target && target.key !== undefined) relationsOfColumn(model, target.key, target.col).forEach(add);
    return { rels, cols };
  }

  /** "pedido.cliente_id → cliente.id" (chave composta: "detalhe.(a, b) → linha_nota.(a, b)"). */
  function relationLabel(model, rel, qualified) {
    const byKey = new Map(model.tables.map((tb) => [tb.key, tb]));
    const side = (key, cols) => `${titleOf(byKey.get(key), qualified)}.${cols.length > 1 ? '(' + cols.join(', ') + ')' : cols[0]}`;
    return `${side(rel.from, rel.fromColumns)} → ${side(rel.to, rel.toColumns)}`;
  }

  // ---- foco: só a vizinhança da seleção ---------------------------------------------------------------------------------------

  /**
   * Tabelas a até `depth` relações das sementes. `dir`: `both` segue as relações nos dois sentidos; `out` só do filho para o pai
   * (o que a tabela referencia, e o que isso referencia...); `in` só do pai para o filho (quem a referencia, e quem referencia
   * esses...). Devolve as chaves e a distância de cada uma até a semente mais próxima.
   */
  function focusSet(model, seeds, depth, dir) {
    const known = new Set(model.tables.map((tb) => tb.key));
    const dist = new Map();
    let frontier = [];
    for (const s of seeds) {
      if (known.has(s) && !dist.has(s)) {
        dist.set(s, 0);
        frontier.push(s);
      }
    }
    const limit = depth === undefined || depth === null ? Infinity : depth;
    for (let level = 1; level <= limit && frontier.length > 0; level++) {
      const at = new Set(frontier);
      const next = [];
      const reach = (k) => {
        if (!dist.has(k) && known.has(k)) {
          dist.set(k, level);
          next.push(k);
        }
      };
      for (const r of model.relations) {
        if (r.from === r.to) continue;
        if (dir !== 'in' && at.has(r.from)) reach(r.to);
        if (dir !== 'out' && at.has(r.to)) reach(r.from);
      }
      frontier = next;
    }
    return { keys: new Set(dist.keys()), dist };
  }

  const api = { focusSet, GROUP_PAD, GROUP_TOP, groupRect, groupMarkup, sceneBounds, schemasOf, colKey, relationsOfColumn, hoverTargets, relationLabel, DEFAULTS, esc, visibleColumns, hiddenCount, titleOf, tableSize, edgesOf, layout, bounds, fit, rowY, edgeGeometry, neighborhood, tableMarkup, edgeMarkup, svgDocument, buildScene, routeFor, EXPORT_CSS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ErdLogic = api;
})(typeof window !== 'undefined' ? window : globalThis);
