// A disposição dos cartões de um painel (.dbdash), sem tela: uma grade de 12 colunas em que nada se sobrepõe e nada flutua. Mover ou
// redimensionar um cartão empurra os outros para baixo, e o que sobrar de espaço em cima é ocupado. UMD: <script>, import ou require.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DashLogic = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const COLUMNS = 12;
  const MAX_H = 60;
  /** O menor tamanho em que cada tipo de cartão ainda se lê. */
  const MIN = { chart: [2, 3], table: [2, 3], text: [2, 1] };
  /** O tamanho com que um cartão entra no painel, pelo que ele mostra. */
  const SIZES = { kpi: [3, 4], donut: [4, 8], table: [6, 8], text: [12, 2], sankey: [12, 11], mapPoints: [6, 11], mapRegions: [6, 11], pivot: [12, 10] };

  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
  const minOf = (show) => MIN[show] || MIN.chart;
  const sizeFor = (show, type) => { const [w, h] = SIZES[show === 'chart' ? type : show] || [6, 8]; return { w, h }; };
  const overlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  const byPlace = (a, b) => a.y - b.y || a.x - b.x;

  /** Sobe cada cartão até encostar no de cima. `first`: o cartão que a pessoa está mexendo, que tem a vez sobre os que estão na mesma linha. */
  function compact(cards, first) {
    const done = [];
    const order = [...cards].sort((a, b) => a.y - b.y || (a.id === first ? -1 : b.id === first ? 1 : 0) || a.x - b.x);
    for (const c of order) {
      const next = { ...c, y: 0 };
      // o ponto mais alto em que ele cabe sem passar por cima de quem já está no lugar (nem pular para cima de quem está no caminho)
      for (const d of done) if (next.x < d.x + d.w && d.x < next.x + next.w) next.y = Math.max(next.y, d.y + d.h);
      done.push(next);
    }
    const at = new Map(done.map((c) => [c.id, c]));
    return cards.map((c) => at.get(c.id));
  }

  /** Muda o lugar ou o tamanho de um cartão e arruma os outros em volta. */
  function place(cards, id, change) {
    const card = cards.find((c) => c.id === id);
    if (!card) return cards;
    const [minW, minH] = minOf(card.show);
    const w = clamp(Math.round(change.w ?? card.w), minW, COLUMNS);
    const next = {
      ...card, w,
      h: clamp(Math.round(change.h ?? card.h), minH, MAX_H),
      x: clamp(Math.round(change.x ?? card.x), 0, COLUMNS - w),
      y: Math.max(0, Math.round(change.y ?? card.y)),
    };
    // quem estava onde ele entrou vai para logo abaixo dele, e assim por diante
    const others = cards.filter((c) => c.id !== id).map((c) => ({ ...c })).sort(byPlace);
    const settled = [next];
    for (const c of others) {
      for (let hit = settled.find((s) => overlap(s, c)); hit; hit = settled.find((s) => overlap(s, c))) c.y = hit.y + hit.h;
      settled.push(c);
    }
    const at = new Map(settled.map((c) => [c.id, c]));
    return compact(cards.map((c) => at.get(c.id)), id);
  }

  /** Um lugar para um cartão novo: ao lado do último, se couber; senão, embaixo de tudo. */
  function spotFor(cards, size) {
    const bottom = cards.reduce((m, c) => Math.max(m, c.y + c.h), 0);
    for (let y = 0; y < bottom; y++) {
      for (let x = 0; x + size.w <= COLUMNS; x++) {
        const spot = { x, y, w: size.w, h: size.h };
        // só um vão que já existe: sem empurrar ninguém, e apoiado em alguma coisa (ou no topo)
        if (!cards.some((c) => overlap(c, spot))) return spot;
      }
    }
    return { x: 0, y: bottom, w: size.w, h: size.h };
  }

  /** Numa tela estreita: um cartão embaixo do outro, na ordem de leitura, da largura toda. */
  function stack(cards) {
    let y = 0;
    const at = new Map([...cards].sort(byPlace).map((c) => { const s = { ...c, x: 0, w: COLUMNS, y }; y += c.h; return [c.id, s]; }));
    return cards.map((c) => at.get(c.id));
  }

  const rowsOf = (cards) => cards.reduce((m, c) => Math.max(m, c.y + c.h), 0);

  // ---- escolhas de um filtro ----
  const plain = (s) => String(s).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  /** As opções cujo texto tem `typed` (sem acentos nem maiúsculas). */
  const search = (items, typed) => { const q = plain(typed).trim(); return q === '' ? items : items.filter((o) => plain(o.label).includes(q)); };
  const same = (a, b) => a === b || (typeof a !== typeof b && String(a) === String(b));
  const has = (values, v) => values.some((x) => same(x, v));
  const toggle = (values, v) => (has(values, v) ? values.filter((x) => !same(x, v)) : [...values, v]);

  /** As mesmas escolhas, em qualquer ordem. */
  const sameChoices = (a, b) => a.length === b.length && a.every((v) => has(b, v));

  return { COLUMNS, minOf, sizeFor, overlap, compact, place, spotFor, stack, rowsOf, search, has, toggle, same, sameChoices };
});
