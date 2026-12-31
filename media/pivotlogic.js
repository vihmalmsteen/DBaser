// Tabela dinâmica (um dos tipos de media/chartlogic.js), sem tela: agrupa as linhas do resultado, calcula cada célula e os totais, decide a
// ordem dos rótulos, as cores do destaque e o texto que vai para a planilha. Quem desenha é renderer/pivotview.mjs.
//
// Os valores ficam em `fields.values` (nomes de colunas) e o ajuste de cada um em `measures`, uma lista na mesma ordem:
//   { column, calc?, prefix?, suffix?, decimals?, scale?: 'all' | 'row' | 'column', rules?: [{ op, a, b?, color }] }
// É uma lista, e não um objeto por coluna, porque a mesma coluna pode entrar duas vezes (soma e média) e um nome de coluna pode ser qualquer texto.
//
// Carregado como <script> (window.PivotLogic) ou por require/bundler (module.exports), como chartlogic.js.
(function (root) {
  const I18n = root.I18n || require('./i18n.js');
  const { t, tn, num } = I18n;

  const CALCS = ['sum', 'avg', 'count', 'min', 'max'];
  const SCALES = ['all', 'row', 'column'];
  const OPS = ['gt', 'lt', 'between', 'top', 'bottom'];
  /** As cores das regras, guardadas pelo nome: cada tema tem a sua, com contraste para o número escrito em cima. */
  const COLORS = {
    green: { light: '#b4e3bd', dark: '#1d6a38' }, yellow: { light: '#ffe48a', dark: '#6f5a00' }, red: { light: '#f8b9b4', dark: '#8f2d29' },
    blue: { light: '#b3d2f7', dark: '#1d5791' }, orange: { light: '#ffcd9b', dark: '#86480f' }, purple: { light: '#dac4f5', dark: '#63419d' },
  };
  const MAX_COLUMNS = 500; // colunas de valores na tela: mais que isso (um id em Colunas, por exemplo) trava a página
  const NULL = 'NULL';

  // ---- configuração ------------------------------------------------------------------------------------------------------------
  const oneOf = (list, v) => (list.includes(v) ? v : undefined);
  const textIn = (v) => (typeof v === 'string' && v !== '' ? v.slice(0, 500) : undefined);
  const numberIn = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const filled = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

  function parseRule(raw) {
    if (!raw || typeof raw !== 'object' || !OPS.includes(raw.op)) return [];
    return [filled({ op: raw.op, a: numberIn(raw.a), b: raw.op === 'between' ? numberIn(raw.b) : undefined, color: Object.hasOwn(COLORS, String(raw.color)) ? raw.color : 'green' })];
  }

  /** Os ajustes dos valores como vão para o arquivo (vindos dele ou da tela), ou `undefined` se todos estão no padrão. */
  function parseMeasures(raw) {
    if (!Array.isArray(raw)) return undefined;
    const list = raw.slice(0, 100).filter((m) => m && typeof m === 'object' && textIn(m.column)).map((m) => {
      const rules = Array.isArray(m.rules) ? m.rules.slice(0, 50).flatMap(parseRule) : [];
      return filled({
        column: m.column, calc: oneOf(CALCS, m.calc), prefix: textIn(m.prefix), suffix: textIn(m.suffix), decimals: Number.isInteger(m.decimals) && m.decimals >= 0 && m.decimals <= 10 ? m.decimals : undefined,
        scale: rules.length > 0 ? undefined : oneOf(SCALES, m.scale), rules: rules.length > 0 ? rules : undefined,
      });
    });
    return list.some((m) => Object.keys(m).length > 1) ? list : undefined;
  }

  /** O ajuste de cada valor escolhido, na ordem deles (o que não tem ajuste vem só com a coluna). */
  function measuresOf(config) {
    const pool = [...(config.measures || [])];
    return [(config.fields || {}).values].flat().filter(Boolean).map((column) => {
      const i = pool.findIndex((m) => m.column === column);
      return i < 0 ? { column } : pool.splice(i, 1)[0];
    });
  }

  const calcNames = () => ({ sum: t('Sum'), avg: t('Average'), count: t('Count'), min: t('Minimum'), max: t('Maximum') });
  const colorNames = () => ({ green: t('Green'), yellow: t('Yellow'), red: t('Red'), blue: t('Blue'), orange: t('Orange'), purple: t('Purple') });
  /** O nome do valor no cabeçalho: a soma é o que se espera, o resto diz qual é. */
  const nameOf = (column, calc) => ({ sum: () => column, avg: () => t('{0} (average)', column), count: () => t('{0} (count)', column), min: () => t('{0} (minimum)', column), max: () => t('{0} (maximum)', column) })[calc]();

  // ---- contas ------------------------------------------------------------------------------------------------------------------
  // Cada célula guarda o bastante para qualquer cálculo, e o total junta as células: a média dele é a das linhas, e não a média das médias.
  const empty = () => ({ n: 0, sum: 0, lost: 0, min: Infinity, max: -Infinity });
  /** Soma guardando o que o arredondamento perdeu (Neumaier): um milhão de linhas não acumula erro. */
  function plus(a, v) {
    const s = a.sum + v;
    a.lost += Math.abs(a.sum) >= Math.abs(v) ? a.sum - s + v : v - s + a.sum;
    a.sum = s;
  }
  function add(a, v) {
    a.n++;
    plus(a, v);
    if (v < a.min) a.min = v;
    if (v > a.max) a.max = v;
  }
  function join(a, b) {
    a.n += b.n;
    plus(a, b.sum);
    a.lost += b.lost;
    if (b.min < a.min) a.min = b.min;
    if (b.max > a.max) a.max = b.max;
  }
  const tidy = (v) => (Number.isInteger(v) ? v : Number(v.toPrecision(15))); // 0,1 + 0,2 é 0,3, também para as regras
  /** `null`: nenhuma linha ali, ou nenhuma com valor (a contagem delas é zero). */
  const valueOf = (a, calc) => (!a ? null : calc === 'count' ? a.n : a.n === 0 ? null : calc === 'sum' ? tidy(a.sum + a.lost) : calc === 'avg' ? tidy((a.sum + a.lost) / a.n) : a[calc]);

  // ---- ordem dos rótulos ---------------------------------------------------------------------------------------------------------
  /**
   * A ordem em que a consulta trouxe os rótulos, se ela tem uma: dentro de cada grupo (os meses de cada produto) eles vêm sempre na mesma
   * sequência, mesmo faltando alguns. Com `again`, um rótulo que volta recomeça a sequência (as fases de novo, para outra loja), desde
   * que ela tenha três ou mais: com dois, qualquer mistura parece uma. Se um vem ora antes, ora depois de outro, a consulta não os ordenou: `null`.
   */
  function queryOrder(labels, groups, seen, again) {
    const next = new Map(seen.map((s) => [s, new Set()]));
    const last = new Map();
    for (let i = 0; i < labels.length; i++) {
      const group = groups ? groups[i] : '', now = labels[i], run = last.get(group);
      if (run && run.now === now) continue;
      if (run && run.had.has(now) && (!again || run.had.size < 3)) return null;
      if (!run || run.had.has(now)) { last.set(group, { now, had: new Set([now]) }); continue; }
      if (next.get(now).has(run.now)) return null;
      next.get(run.now).add(now);
      run.now = now;
      run.had.add(now);
    }
    const out = [], state = new Map(); // 1: no caminho, 2: pronto
    for (const first of [...seen].reverse()) {
      if (state.has(first)) continue;
      state.set(first, 1);
      const path = [[first, [...next.get(first)]]];
      while (path.length > 0) {
        const [node, kids] = path[path.length - 1];
        const kid = kids.pop();
        if (kid === undefined) { state.set(node, 2); out.push(node); path.pop(); }
        else if (state.get(kid) === 1) return null;
        else if (!state.has(kid)) { state.set(kid, 1); path.push([kid, [...next.get(kid)]]); }
      }
    }
    return out.reverse();
  }

  let months = null; // nome do mês → 0 a 11: "jan", "janeiro", "January"; no idioma da tela, em português e em inglês
  function monthOf(name) {
    if (!months || months.locale !== I18n.locale) {
      months = { locale: I18n.locale, at: new Map() };
      for (const tag of [I18n.locale, 'pt-BR', 'en']) for (const month of ['short', 'long']) {
        const f = new Intl.DateTimeFormat(tag, { month, timeZone: 'UTC' });
        for (let m = 0; m < 12; m++) months.at.set(f.format(Date.UTC(2026, m)).toLowerCase().replace(/\.$/, ''), m);
      }
    }
    return months.at.get(name.toLowerCase());
  }
  /** O lugar de um rótulo no tempo ou nos números, ou `null` (é um texto): "12/2026", "dez", "dez/26", "dezembro 2026", 2026-12-24, 42. */
  function rankOf(s, tools) {
    const m = /^(0?[1-9]|1[0-2])\/(\d{4})$/.exec(s);
    if (m) return Date.UTC(Number(m[2]), Number(m[1]) - 1);
    const n = /^(\p{L}{3,})\.?(?:[\s/-]+(\d{4}|\d{2}))?$/u.exec(s), month = n ? monthOf(n[1]) : undefined;
    if (month !== undefined) return Date.UTC(n[2] ? Number(n[2]) + (n[2].length === 2 ? 2000 : 0) : 1970, month);
    return tools.timeOf(s) ?? tools.numberOf(s);
  }

  /** Os rótulos distintos, em ordem: números e datas do menor para o maior (ou ao contrário, se a consulta os trouxe assim); textos, na ordem da consulta ou alfabética. */
  function ordered(labels, groups, tools) {
    const seen = [...new Set(labels)];
    const names = seen.filter((s) => s !== NULL);
    const rank = new Map(names.map((s) => [s, rankOf(s, tools)]));
    const ranked = names.every((s) => rank.get(s) !== null);
    const kept = queryOrder(labels, groups, seen, !ranked)?.filter((s) => s !== NULL);
    let list = kept;
    if (ranked) {
      const down = kept && kept.every((s, i) => i === 0 || rank.get(kept[i - 1]) >= rank.get(s));
      if (!down) list = [...names].sort((a, b) => rank.get(a) - rank.get(b));
    } else if (!kept) {
      const { compare } = new Intl.Collator(I18n.locale, { numeric: true, sensitivity: 'base' });
      list = [...names].sort(compare);
    }
    return names.length < seen.length ? [...list, NULL] : list;
  }

  const byValue = (a, b, sign) => (a === null || b === null ? (a === null) - (b === null) : (a - b) * sign); // sem valor: sempre no fim

  // ---- a tabela ------------------------------------------------------------------------------------------------------------------
  /**
   * `{ kind: 'pivot', rowNames, colName, cols: [{ label, v, n }], measures, rows: [{ labels, v, n, tv, tn }], total, rowTotals, columnTotals }`.
   * `v` = os valores (`null` = vazio) e `n` = de quantas linhas saíram: em `rows`, um por coluna e por medida, nesta ordem; `tv`/`tn`, os totais da linha.
   */
  function pivotModel({ config, result, rows, notices, at, many, name }, tools) {
    const opts = config.options || {};
    const ri = many('rows'), ci = at('columns');
    const measures = [];
    for (const m of measuresOf(config)) {
      const i = tools.columnIndex(result, m.column), calc = calcOf(m, result, tools);
      let values = null, scale = 0;
      if (calc === 'count') values = rows.map((r) => (r[i] === null || r[i] === undefined ? null : 1));
      else {
        let bad = 0;
        values = rows.map((r) => {
          const v = tools.numberOf(r[i]);
          if (v === null && r[i] !== null && r[i] !== undefined) bad++;
          scale = Math.max(scale, tools.fraction(r[i]) || 0);
          return v;
        });
        if (values.every((v) => v === null)) return tools.noNumbers(name(i));
        if (bad > 0) notices.push(tools.notNumbers(bad, name(i)));
      }
      measures.push({ ...m, calc, values, digits: scale, label: nameOf(name(i), calc) });
    }

    const rowLabels = ri.map((i) => tools.labelsOf(rows, i));
    const colLabels = ci < 0 ? null : tools.labelsOf(rows, ci);
    const width = measures.length;
    const known = new Map(), places = new Map(), found = []; // linhas e colunas, na ordem em que aparecem
    const keys = rows.map((_, r) => rowLabels.map((l) => l[r]).join('\u0000'));
    rows.forEach((_, r) => {
      let row = known.get(keys[r]);
      if (!row) { row = { labels: rowLabels.map((l) => l[r]), cells: [] }; known.set(keys[r], row); found.push(row); }
      const label = colLabels ? colLabels[r] : '';
      if (!places.has(label)) places.set(label, places.size);
      const start = places.get(label) * width;
      measures.forEach((m, k) => {
        const cell = (row.cells[start + k] ??= empty());
        if (m.values[r] !== null) add(cell, m.values[r]);
      });
    });

    // cada campo na ordem dele; o de dentro é visto dentro do de fora
    const orders = rowLabels.map((labels, k) => {
      const groups = k === 0 ? colLabels : labels.map((_, r) => (colLabels ? colLabels[r] : '') + '\u0000' + rowLabels.slice(0, k).map((l) => l[r]).join('\u0000'));
      return new Map(ordered(labels, groups, tools).map((s, i) => [s, i]));
    });
    found.sort((a, b) => { for (let k = 0; k < orders.length; k++) { const d = orders[k].get(a.labels[k]) - orders[k].get(b.labels[k]); if (d !== 0) return d; } return 0; });
    const names = colLabels ? ordered(colLabels, keys, tools) : [''];
    const shown = names.slice(0, Math.max(1, Math.floor(MAX_COLUMNS / width)));
    if (shown.length < names.length) notices.push(t('Showing the first {0} of {1} columns; the totals include them all. Put {2} in the rows to see everything.', num(shown.length), num(names.length), name(ci)));

    const blank = () => measures.map(empty);
    const all = blank(), perColumn = new Map(names.map((label) => [places.get(label), blank()]));
    const out = found.map(({ labels, cells }) => {
      const own = blank();
      cells.forEach((cell, i) => { const k = i % width; for (const sum of [own[k], perColumn.get((i - k) / width)[k], all[k]]) join(sum, cell); }); // só as que existem
      const at2 = shown.flatMap((label) => measures.map((_, k) => cells[places.get(label) * width + k]));
      return { labels, v: at2.map((c, i) => valueOf(c, measures[i % width].calc)), n: at2.map((c) => (c ? c.n : 0)), ...totals(own, 't') };
    });
    function totals(list, p) { return { [p + 'v']: list.map((a, k) => valueOf(a.n > 0 ? a : null, measures[k].calc) ?? (measures[k].calc === 'count' ? 0 : null)), [p + 'n']: list.map((a) => a.n) }; }

    const model = {
      kind: 'pivot', rowNames: ri.map(name), colName: ci < 0 ? '' : name(ci), rows: out, rowTotals: ci >= 0 && !opts.noRowTotals, columnTotals: !opts.noColumnTotals,
      cols: shown.map((label) => ({ label, ...totals(perColumn.get(places.get(label)), '') })), total: totals(all, ''),
      measures: measures.map(({ values: _values, digits, ...m }, k) => ({ ...m, format: tools.formatOf({ prefix: m.prefix, suffix: m.suffix, decimals: m.decimals ?? digitsFor(out, k, width, m.calc, digits) }) })),
    };
    if (opts.order === 'desc' || opts.order === 'asc') model.rows = sortRows(model, { total: true, m: 0, dir: opts.order });
    return model;
  }

  /** O cálculo de um valor: o escolhido ou, sem escolha, soma (contagem, se a coluna não tem nenhum número). */
  function calcOf(measure, result, tools) {
    if (measure.calc) return measure.calc;
    const i = tools.columnIndex(result, measure.column);
    return i < 0 || tools.isNumericType(result.columns[i].type) || result.rows.some((r) => tools.numberOf(r[i]) !== null) ? 'sum' : 'count';
  }

  /** Quantas casas decimais mostrar: as mesmas na coluna toda, para os números ficarem alinhados. */
  function digitsFor(rows, k, width, calc, scale) {
    if (calc === 'count') return 0;
    let most = 0, largest = 0;
    const each = (fn) => { for (const r of rows) for (let i = k; i < r.v.length; i += width) if (r.v[i] !== null) fn(r.v[i]); };
    each((v) => { largest = Math.max(largest, Math.abs(v)); });
    const cap = calc === 'avg' && largest >= 1 ? 2 : 4;
    each((v) => { most = Math.max(most, (String(Number(v.toFixed(cap))).split('.')[1] || '').length); });
    return Math.max(scale, most);
  }

  /** As linhas em outra ordem: pelo rótulo de um campo (`{ row, dir }`) ou por uma medida (`{ col, m, dir }`; `total: true` = o total da linha). */
  function sortRows(model, sort) {
    if (!sort) return model.rows;
    const sign = sort.dir === 'desc' ? -1 : 1;
    if (sort.row !== undefined) {
      const labels = model.rows.map((r) => r.labels[sort.row]);
      const place = new Map([...new Set(labels)].filter((s) => s !== NULL).sort(labelOrder(labels)).map((s, i) => [s, i]));
      return [...model.rows].sort((a, b) => byValue(place.get(a.labels[sort.row]) ?? null, place.get(b.labels[sort.row]) ?? null, sign));
    }
    const c = model.cols.findIndex((x) => x.label === sort.col);
    if (!sort.total && c < 0) return model.rows; // a coluna não veio desta vez
    const get = sort.total ? (r) => r.tv[sort.m] : (r) => r.v[c * model.measures.length + sort.m];
    return [...model.rows].sort((a, b) => byValue(get(a), get(b), sign));
  }
  const labelOrder = (labels) => {
    const { compare } = new Intl.Collator(I18n.locale, { numeric: true, sensitivity: 'base' });
    return labels.every((s) => s === NULL || /^[+-]?\d+(\.\d+)?$/.test(s)) ? (a, b) => Number(a) - Number(b) : compare;
  };

  // ---- destaque --------------------------------------------------------------------------------------------------------------------
  const light = (hex) => { const [r, g, b] = [1, 3, 5].map((i) => { const c = parseInt(hex.slice(i, i + 2), 16) / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  /** A cor do número escrito em cima de uma cor: a que tem mais contraste. */
  const inkOver = (hex) => { const l = light(hex) + 0.05; return 1.05 / l >= l / 0.05 ? '#ffffff' : '#000000'; };

  /**
   * As cores de uma medida: `{ colorOf(v, row, c), scale?, scope?, rules? }`, ou `null` sem destaque. Os totais não entram: são maiores que as
   * partes e apagariam a diferença entre elas. `colorScale` é a de media/maplogic.js.
   */
  function highlightOf(model, k, dark, colorScale) {
    const m = model.measures[k], width = model.measures.length;
    const inRow = (r) => r.v.filter((v, i) => i % width === k && v !== null);
    if (m.rules) {
      const sorted = model.rows.flatMap(inRow).sort((a, b) => a - b);
      const ready = m.rules.flatMap((rule) => { const test = testOf(rule, sorted); return test ? [{ rule, test, color: COLORS[rule.color][dark ? 'dark' : 'light'], text: ruleText(rule, m.format) }] : []; });
      return { rules: ready, colorOf: (v) => ready.find((r) => r.test(v))?.color };
    }
    if (!m.scale) return null;
    const scope = model.colName ? m.scale : 'all'; // sem Colunas, cada linha tem um valor só
    const scales = new Map();
    const scaleOf = (key, values) => { if (!scales.has(key)) scales.set(key, colorScale(values(), dark)); return scales.get(key); };
    const inColumn = (c) => model.rows.map((r) => r.v[c * width + k]).filter((v) => v !== null);
    const whole = () => model.rows.flatMap(inRow);
    const pick = { all: () => scaleOf('', whole), row: (r) => scaleOf(r, () => inRow(r)), column: (_, c) => scaleOf(c, () => inColumn(c)) }[scope];
    return { scope, scale: colorScale(whole(), dark), colorOf: (v, r, c) => pick(r, c).colorOf(v) };
  }

  /** O teste de uma regra, ou `null` se falta o número dela. Os N maiores levam junto quem empata com o último. */
  function testOf({ op, a, b }, sorted) {
    if (a === undefined || (op === 'between' && b === undefined)) return null;
    if (op === 'gt') return (v) => v > a;
    if (op === 'lt') return (v) => v < a;
    if (op === 'between') return (v) => v >= Math.min(a, b) && v <= Math.max(a, b);
    const n = Math.min(sorted.length, Math.floor(a));
    if (n < 1) return null;
    const edge = op === 'top' ? sorted[sorted.length - n] : sorted[n - 1];
    return op === 'top' ? (v) => v >= edge : (v) => v <= edge;
  }
  const ruleText = ({ op, a, b }, format) => {
    if (op === 'top') return t('{0} largest', num(Math.floor(a)));
    if (op === 'bottom') return t('{0} smallest', num(Math.floor(a)));
    const show = (v) => format.full(v, String(v));
    return op === 'between' ? show(Math.min(a, b)) + ' – ' + show(Math.max(a, b)) : (op === 'gt' ? '> ' : '< ') + show(a);
  };

  // ---- textos ----------------------------------------------------------------------------------------------------------------------
  /** De onde saiu um número, para o balão da célula. */
  const sourceOf = (calc, n) => calcNames()[calc] + ' · ' + tn('{0} value', '{0} values', n);

  /**
   * A tabela separada por tabulação, para colar numa planilha: todo rótulo repetido em cada linha e coluna (dá para filtrar lá), números sem
   * milhar e com a vírgula ou o ponto do idioma, que é o que a planilha entende como número.
   */
  function toText(model, rows) {
    const cell = (s) => String(s).replace(/[\t\r\n]+/g, ' ');
    const value = (v) => (v === null ? '' : num(v, { useGrouping: false, maximumFractionDigits: 10 }));
    const each = (label) => model.measures.map((m) => (model.measures.length === 1 ? label : m.label));
    const total = t('Total');
    const head = [];
    if (model.colName && model.measures.length > 1) head.push([...model.rowNames.map(() => ''), ...model.cols.flatMap((c) => model.measures.map(() => c.label)), ...(model.rowTotals ? model.measures.map(() => total) : [])]);
    head.push([...model.rowNames, ...(model.colName ? model.cols.flatMap((c) => each(c.label)) : model.measures.map((m) => m.label)), ...(model.rowTotals ? each(total) : [])]);
    const lines = rows.map((r) => [...r.labels, ...r.v.map(value), ...(model.rowTotals ? r.tv.map(value) : [])]);
    if (model.columnTotals) lines.push([total, ...model.rowNames.slice(1).map(() => ''), ...model.cols.flatMap((c) => c.v.map(value)), ...(model.rowTotals ? model.total.v.map(value) : [])]);
    return [...head, ...lines].map((l) => l.map(cell).join('\t')).join('\n');
  }

  const api = { CALCS, OPS, COLORS, MAX_COLUMNS, parseMeasures, measuresOf, calcOf, calcNames, colorNames, pivotModel, sortRows, highlightOf, inkOver, sourceOf, toText };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PivotLogic = api;
})(typeof window !== 'undefined' ? window : globalThis);
