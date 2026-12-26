// A tabela dinâmica de um resultado: uma <table> com o cabeçalho, os rótulos e os totais presos na rolagem, o destaque de cada valor, a ordem
// escolhida com um clique e o botão de copiar. As contas, a ordem e as cores são de media/pivotlogic.js; quem chama é chartview.mjs.
import I18n from '../media/i18n.js';
import MapLogic from '../media/maplogic.js';
import Pivot from '../media/pivotlogic.js';
import { ramp, swatch } from './legend.mjs';

const { t } = I18n;
const CELLS = 6000; // células desenhadas de uma vez: o resto das linhas entra conforme a pessoa rola
const AHEAD = 800; // px prontos abaixo do que se vê
const keyOf = (s) => JSON.stringify([s.row, s.total ? 1 : s.col, s.m]);

/** `state` = a ordem escolhida em cada tabela (`{ id: { row | col | total, m, dir } }`). Devolve `{ paint, hide, height, shown, state }`. */
export function attachPivot({ win, el, box, post, state }) {
  const sorts = new Map(Object.entries(state));
  const legend = el('div', { class: 'pl' });
  const copy = el('button', { class: 'pcopy', text: t('Copy'), title: t('Copy the table, to paste into a spreadsheet'), onclick: () => copyAll() });
  const bar = el('div', { class: 'pb' }, [legend, copy]);
  const scroller = el('div', { class: 'ps', tabindex: 0, role: 'region' });
  const root = el('div', { id: 'cpivot', hidden: true }, [bar, scroller]);
  box.append(root);
  let shown = null; // { id, model, dark, marks, rows, count, table, body }
  let copied = 0;

  function copyAll() {
    post({ type: 'copy', text: Pivot.toText(shown.model, shown.rows) });
    copy.textContent = t('Copied');
    win.clearTimeout(copied);
    copied = win.setTimeout(() => { copy.textContent = t('Copy'); }, 1500);
  }

  /** Um cabeçalho que ordena: os valores começam do maior, os rótulos do menor; o terceiro clique volta à ordem da tabela. */
  function sortable(text, sort, props = {}) {
    const now = sorts.get(shown.id), key = keyOf(sort);
    const on = !!now && keyOf(now) === key;
    const first = sort.row === undefined ? 'desc' : 'asc';
    const click = () => {
      if (!on) sorts.set(shown.id, { ...sort, dir: first });
      else if (now.dir === first) sorts.set(shown.id, { ...sort, dir: first === 'asc' ? 'desc' : 'asc' });
      else sorts.delete(shown.id);
      draw({ top: 0, left: scroller.scrollLeft, count: 0 });
      [...scroller.querySelectorAll('thead button')].find((b) => b.dataset.k === key)?.focus({ preventScroll: true });
    };
    return el('th', { scope: 'col', 'aria-sort': on ? (now.dir === 'asc' ? 'ascending' : 'descending') : 'none', ...props }, [
      el('button', { 'data-k': key, title: text + '\n' + t('Click to sort'), onclick: click }, [el('span', { text }), ...(on ? [el('i', { 'aria-hidden': 'true', text: now.dir === 'asc' ? '▲' : '▼' })] : [])]),
    ]);
  }

  function header({ rowNames, colName, cols, measures, rowTotals }) {
    const many = measures.length > 1;
    const corner = rowNames.map((name, k) => sortable(name, { row: k }, { class: 'rl', rowspan: colName ? (many ? 3 : 2) : 1, style: `left:var(--l${k})` }));
    const perMeasure = (sort, cls = '') => measures.map((m, k) => sortable(m.label, { ...sort, m: k }, { class: (k === 0 ? 'g ' : '') + cls }));
    if (!colName) return [el('tr', {}, [...corner, ...measures.map((m, k) => sortable(m.label, { total: true, m: k }))])];
    const span = (cols.length + (rowTotals ? 1 : 0)) * measures.length;
    const top = el('tr', {}, [...corner, el('th', { class: 'cn', colspan: span }, [el('span', { text: many ? colName : colName + ' · ' + measures[0].label })])]);
    const total = t('Total');
    if (!many) return [top, el('tr', {}, [...cols.map((c) => sortable(c.label, { col: c.label, m: 0 })), ...(rowTotals ? [sortable(total, { total: true, m: 0 }, { class: 'tot' })] : [])])];
    const wide = (text, cls) => el('th', { scope: 'colgroup', class: 'g ' + cls, colspan: measures.length, title: text, text });
    return [
      top, el('tr', {}, [...cols.map((c) => wide(c.label, '')), ...(rowTotals ? [wide(total, 'tot')] : [])]),
      el('tr', {}, [...cols.flatMap((c) => perMeasure({ col: c.label })), ...(rowTotals ? perMeasure({ total: true }, 'tot') : [])]),
    ];
  }

  const textOf = (v, k) => (v === null ? '' : shown.model.measures[k].format.full(v, String(v)));
  function cells(values, totals, row) {
    const { model, marks } = shown;
    const width = model.measures.length;
    const cell = (v, k, tot) => el('td', { class: [tot && 'tot', width > 1 && k === 0 && 'g'].filter(Boolean).join(' ') || undefined, text: textOf(v, k) });
    return [
      ...values.map((v, i) => {
        const k = i % width, td = cell(v, k, false);
        const color = row && v !== null && marks[k]?.colorOf(v, row, Math.floor(i / width));
        if (color) { td.style.background = color; td.style.color = Pivot.inkOver(color); }
        return td;
      }),
      ...(model.rowTotals ? totals.map((v, k) => cell(v, k, true)) : []),
    ];
  }

  /** Mais um bloco de linhas no fim da tabela. */
  function more() {
    const { rows, body, model } = shown;
    const size = Math.max(20, Math.ceil(CELLS / (model.rowNames.length + model.cols.length * model.measures.length + 1)));
    const end = Math.min(rows.length, shown.count + size);
    const out = [];
    for (let i = shown.count; i < end; i++) {
      const r = rows[i], before = rows[i - 1];
      let same = !!before;
      const labels = r.labels.map((label, k) => {
        same = same && before.labels[k] === label;
        return el('th', { scope: 'row', class: same ? 'rl rep' : 'rl', style: `left:var(--l${k})`, title: label, text: label }); // `rep`: igual ao de cima
      });
      out.push(el('tr', {}, [...labels, ...cells(r.v, r.tv, r)]));
    }
    shown.count = end;
    body.append(...out);
  }
  function fill() {
    while (shown && shown.count < shown.rows.length && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < AHEAD) more();
  }

  /** Os rótulos ficam presos à esquerda; se são tão largos que quase não sobra lugar para os valores, só o primeiro. */
  function place() {
    const heads = [...shown.table.tHead.rows[0].cells].slice(0, shown.model.rowNames.length);
    const widths = heads.map((h) => h.offsetWidth);
    const fits = widths.reduce((a, b) => a + b, 0) <= scroller.clientWidth * 0.6;
    let left = 0;
    widths.forEach((w, k) => { shown.table.style.setProperty('--l' + k, k === 0 || fits ? left + 'px' : 'auto'); left += w; });
    shown.table.style.setProperty('--frozen', (fits ? left : widths[0]) + 'px');
  }

  function draw(keep) {
    const { model, id } = shown;
    shown.rows = Pivot.sortRows(model, sorts.get(id));
    shown.count = 0;
    shown.body = el('tbody');
    const foot = model.columnTotals ? [el('tfoot', {}, [el('tr', {}, [el('th', { scope: 'row', class: 'rl', style: 'left:0', colspan: model.rowNames.length, text: t('Total') }), ...cells(model.cols.flatMap((c) => c.v), model.total.v)])])] : [];
    shown.table = el('table', {}, [el('thead', {}, header(model)), shown.body, ...foot]);
    scroller.replaceChildren(shown.table);
    do more(); while (shown.count < Math.min(keep?.count ?? 0, shown.rows.length));
    scroller.scrollTop = keep?.top ?? 0;
    scroller.scrollLeft = keep?.left ?? 0;
    place();
    fill();
  }

  function drawLegend() {
    const { model, marks } = shown;
    legend.replaceChildren(...marks.flatMap((mark, k) => {
      if (!mark) return [];
      const m = model.measures[k], show = (v) => textOf(v, k);
      const items = [el('span', { class: 'ln', text: m.label })];
      if (mark.rules) items.push(...mark.rules.map((r) => el('span', { class: 'lc' }, [swatch(el, r.color), el('span', { text: r.text })])));
      else if (mark.scope !== 'all') items.push(...ramp(el, { ...mark.scale, middle: null }, t('smallest'), t('largest')), el('span', { class: 'ln', text: mark.scope === 'row' ? t('in each row') : t('in each column') }));
      else if (mark.scale.min === mark.scale.max) items.push(swatch(el, mark.scale.colorOf(mark.scale.min)), el('span', { text: show(mark.scale.min) }));
      else items.push(...ramp(el, mark.scale, show(mark.scale.min), show(mark.scale.max)));
      return [el('span', { class: 'lg' }, items)];
    }));
  }

  scroller.addEventListener('scroll', () => fill(), { passive: true });
  // o balão diz de onde saiu o número; é escrito quando o mouse chega, e não em cada célula
  scroller.addEventListener('mouseover', (e) => {
    const td = e.target.closest?.('td');
    if (!td || td.title || td.textContent === '') return;
    const { model, rows } = shown, width = model.measures.length;
    const inBody = td.closest('tbody') !== null;
    const i = td.cellIndex - (inBody ? model.rowNames.length : 1);
    const c = Math.floor(i / width), k = i % width;
    const r = inBody ? rows[td.parentElement.sectionRowIndex] : null;
    const n = c < model.cols.length ? (r ? r.n[i] : model.cols[c].n[k]) : r ? r.tn[k] : model.total.n[k];
    td.title = [
      ...(r ? model.rowNames.map((name, x) => name + ': ' + r.labels[x]) : []), ...(model.colName && c < model.cols.length ? [model.colName + ': ' + model.cols[c].label] : []),
      model.measures[k].label + ': ' + td.textContent, Pivot.sourceOf(model.measures[k].calc, n),
    ].join('\n');
  });

  return {
    paint({ model, id, label, theme }) {
      scroller.setAttribute('aria-label', label);
      root.hidden = false;
      // a saída só mudou de tamanho: a tabela é a mesma
      if (shown && shown.model === model && shown.id === id && shown.dark === theme.dark) { place(); fill(); return; }
      const keep = shown?.id === id ? { top: scroller.scrollTop, left: scroller.scrollLeft, count: shown.count } : undefined;
      shown = { id, model, dark: theme.dark, marks: model.measures.map((_, k) => Pivot.highlightOf(model, k, theme.dark, MapLogic.colorScale)) };
      drawLegend();
      draw(keep);
    },
    hide() { root.hidden = true; shown = null; scroller.replaceChildren(); },
    /** A altura que cabe a tabela toda. */
    height: () => (shown ? bar.offsetHeight + shown.table.offsetHeight + 16 : 0),
    state: () => Object.fromEntries(sorts),
    dispose() { win.clearTimeout(copied); shown = null; },
  };
}
