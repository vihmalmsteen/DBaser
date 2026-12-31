// Os gráficos de uma saída de notebook: as abas "Tabela | gráfico | +" na barra da grade, a área onde o gráfico é desenhado e o painel de
// configuração. Vive dentro da raiz da grade (`.dbgrid`, no ShadowRoot da saída): com um gráfico na tela, a classe `charting` esconde a
// grade e os botões dela. A lógica (tipos, campos, dados, opção do ECharts) está em media/chartlogic.js; os mapas, em mapview.mjs; a tabela dinâmica, em
// pivotview.mjs.
//
// A configuração é da CÉLULA (vai para o .dbnb): cada mudança aqui é mandada à extensão (`charts`), que a guarda na célula e devolve o
// que ficou a todas as saídas dela; o desfazer do notebook chega pelo mesmo caminho. `rev` numera as mudanças, para a resposta de
// uma antiga não desfazer o que se acabou de escolher. A aba que está aberta não vai para o arquivo: só dura enquanto o notebook está aberto.
import I18n from '../media/i18n.js';
import Logic from '../media/chartlogic.js';
import Pivot from '../media/pivotlogic.js';
import { attachMaps } from './mapview.mjs';
import { attachPivot } from './pivotview.mjs';
import { vendor } from './vendor.mjs';

const { t } = I18n;
const TABLE = 'table';
const CHART_H = 360;
const PANEL_H = 540;
const KPI_H = 190;
const PIVOT_H = 520; // daqui em diante a tabela dinâmica rola por dentro
const NARROW = 560;

const SVG = 'http://www.w3.org/2000/svg';
const ICONS = {
  bar: 'M3 15V9M8 15V4M13 15V7M2 15h14',
  line: 'M2 13l4-5 4 3 6-8M2 16h14',
  scatter: 'M4 12h.01M7 8h.01M10 11h.01M12 5h.01M14 9h.01M2 3v13h14',
  kpi: 'M4 5l2-1v9M10 6a2 2 0 1 1 3.6 1.2L10 13h4',
  donut: 'M9 3a6 6 0 1 0 6 6M9 3v3.5a2.5 2.5 0 1 0 2.5 2.5H15M9 3a6 6 0 0 1 6 6',
  histogram: 'M2 15h14M3 15v-3h3v3M6 15V7h3v8M9 15V4h3v11M12 15v-5h3v5',
  sankey: 'M2 4c6 0 7 8 14 8M2 8c6 0 7-4 14-4M2 14c5 0 8 1 14 1',
  mapPoints: 'M9 11.5S5 8 5 5.5a4 4 0 0 1 8 0C13 8 9 11.5 9 11.5zM9 5.5h.01M4 11l-2 5h14l-2-5',
  mapRegions: 'M2 4.5l5-2 4 2 5-2v11l-5 2-4-2-5 2zM7 2.5v11M11 4.5v11M7 8l4 2',
  pivot: 'M2.5 3h13v12h-13zM2.5 7h13M7 3v12M10 10h3M10 12.5h3',
};

/** A biblioteca de desenho: um arquivo à parte, carregado na primeira vez que um gráfico aparece. */
const loadLibrary = () => vendor('echarts');

/** O que vai para o arquivo: sem espaços sobrando no título nem opções no valor padrão (como `parseCharts` da extensão). */
const clean = (c) => {
  const options = Object.fromEntries(Object.entries(c.options || {}).filter(([, v]) => v !== false && v !== '' && v !== undefined && v !== null));
  const title = (c.title || '').trim();
  const measures = Logic.parseMeasures(c.measures);
  return { id: c.id, type: c.type, ...(title ? { title } : {}), fields: c.fields || {}, ...(Object.keys(options).length > 0 ? { options } : {}), ...(measures ? { measures } : {}) };
};

/**
 * Liga os gráficos a uma saída. `root`: a raiz da grade; `post(m)`: manda à extensão; `onLayout(px)`: a altura que o gráfico pede (0 = a
 * tabela está na tela). `state` = `{ charts, view, panel, maps, pivots, mapPrefs }`, o que a saída mostrava. Devolve `{ result, receive, map, tile,
 * loaded, state, dispose }`. `fixed`: um cartão de painel, que mostra um gráfico só, do tamanho do cartão: sem abas, sem configurar, sem guardar.
 * `alone`: não há extensão do outro lado (um painel exportado): o resultado é o que é.
 */
export function attachCharts({ root, post, onLayout, state, fixed = false, alone = false }) {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const $ = (id) => root.querySelector('#' + id);
  const el = (tag, props = {}, kids = []) => {
    const e = doc.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === false || v === null) continue;
      if (k === 'text') e.textContent = v;
      else if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? '' : String(v));
    }
    e.append(...kids);
    return e;
  };

  let charts = state.charts || [];
  let view = state.view ?? (charts[0]?.id || TABLE);
  let panel = !!state.panel;
  let result = null;
  let rev = 0;
  let saveTimer = 0;
  let past = state.past || [], future = state.future || []; // desfazer e refazer: as listas de gráficos de antes e de depois
  let typing = false; // uma digitação seguida num campo é um passo só do desfazer
  let instance = null, instanceDpr = 0, drawing = 0;
  let disposed = false;
  let mapPrefs = state.mapPrefs || null; // o fundo de ruas nas configurações; null = a extensão ainda não disse
  let trouble = ''; // por que o fundo de ruas não veio
  let warnings = []; // os avisos do gráfico que está na tela
  const anyway = new Set(state.pivots?.anyway); // as tabelas dinâmicas que a pessoa quis ver mesmo com o resultado cortado
  let whole = false; // o resultado veio com o máximo de linhas que se lê: não há mais o que carregar
  let loading = false, loadError = ''; // pediu todas as linhas e elas ainda não chegaram; por que não vieram
  let ready = null; // a última tabela dinâmica calculada: { key, result, model }

  // ---- o que entra na grade ----
  const tabs = el('span', { id: 'ctabs', role: 'tablist' });
  const create = el('button', { id: 'cnew', text: t('Create chart'), title: t('Create a chart from this result'), onclick: () => addChart() });
  const edit = el('button', { id: 'cedit', text: t('Edit chart'), title: t('Choose the type and the columns of the chart'), onclick: () => { panel = !panel; refresh(); } });
  const canvas = el('div', { id: 'ccanvas' });
  const kpi = el('div', { id: 'ckpi' });
  const empty = el('div', { id: 'cempty' });
  const box = el('div', { id: 'cbox', role: 'img' }, [canvas, kpi, empty]);
  const notes = el('ul', { id: 'cnotes' });
  const legend = el('div', { id: 'clegend', hidden: true });
  const form = el('div', { id: 'cform' });
  const foot = el('div', { id: 'cfoot' }, [
    el('button', { id: 'cdelete', text: t('Delete chart'), onclick: () => removeChart() }), el('span', { class: 'spacer' }),
    el('button', { id: 'cdone', class: 'primary', text: t('Done'), onclick: () => { panel = false; refresh(); } }),
  ]);
  const side = el('div', { id: 'cpanel' }, [form, foot]);
  const main = el('div', { id: 'cmain' }, [el('div', { id: 'cbody' }, [notes, legend, box]), side]);
  if (!fixed) {
    $('toolbar').prepend(tabs);
    $('findbtn').before(create, edit);
  }
  $('main').after(main);
  const maps = attachMaps({ win, el, box, legend, tip, post, state: state.maps || {}, onTrouble: (why) => { if (trouble !== why) { trouble = why; showNotes(); } } });
  const pivot = attachPivot({ win, el, box, post, state: state.pivots?.sorts || {} });
  const isText = (e) => e.tagName === 'INPUT' && e.type !== 'checkbox';
  /** Ctrl+Z e Ctrl+Y (fora de um campo de texto, que tem os dele): o VS Code só desfaz com o foco no notebook, não numa saída. */
  const undoKeys = (e) => {
    const key = e.key.toLowerCase();
    if ((!e.ctrlKey && !e.metaKey) || e.altKey || (key !== 'z' && key !== 'y') || isText(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    travel(key === 'z' && !e.shiftKey);
  };
  for (const part of [tabs, create, edit, main]) part.addEventListener('keydown', undoKeys);
  // As teclas daqui (digitar um título, Esc...) não são atalhos da grade nem do notebook, onde "a" ou "dd" mexem nas células. Os
  // atalhos do VS Code (executar, paleta...) seguem para ele.
  if (!fixed) main.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (e.key === 'Escape' && panel) { panel = false; refresh(); edit.focus(); }
    if (mod && key === 's' && !e.shiftKey && !e.altKey) {
      // o VS Code gravaria antes de receber o que acabou de ser digitado: quem grava é a extensão, depois de guardar os gráficos
      e.preventDefault();
      flush();
      post({ type: 'save' });
    } else if (mod ? /^([^acvxyz]|enter|tab|pageup|pagedown|f\d+)$/.test(key) : /^f\d+$/.test(key) || (key === 'enter' && (e.shiftKey || e.altKey))) {
      flush();
      return;
    }
    e.stopPropagation();
  });

  form.addEventListener('focusout', () => flush()); // saiu do campo (para executar a célula, por exemplo): o que foi digitado já vai

  // Ctrl+roda dá zoom no ponto sob o mouse; sem Ctrl o evento segue, e o notebook rola
  canvas.addEventListener('wheel', (e) => {
    if ((!e.ctrlKey && !e.metaKey) || !instance || !box.__chart?.option?.dataZoom) return;
    e.preventDefault();
    const area = canvas.getBoundingClientRect();
    const at = { x: (e.clientX - area.left) / area.width, y: (e.clientY - area.top) / area.height };
    const batch = Logic.wheelZoom(instance.getOption().dataZoom, at, e.deltaY < 0, box.__chart.model.kind === 'scatter');
    if (batch.length > 0) instance.dispatchAction({ type: 'dataZoom', batch });
  }, { passive: false });

  const current = () => charts.find((c) => c.id === view);
  const usable = () => !!result && result.columns.length > 0;
  const charting = () => usable() && !!current();

  // ---- guardar ----
  function flush() {
    if (!saveTimer) return;
    win.clearTimeout(saveTimer);
    saveTimer = 0;
    typing = false;
    post({ type: 'charts', charts: charts.map(clean), rev });
  }
  /** Troca um gráfico (ou a lista toda) e manda guardar; `lazy` = texto sendo digitado: espera a pessoa parar. */
  function change(next, lazy) {
    if (!lazy || !typing) remember();
    typing = !!lazy;
    store(next, lazy);
  }
  function store(next, lazy) {
    charts = next;
    rev++;
    if (saveTimer) win.clearTimeout(saveTimer);
    saveTimer = win.setTimeout(flush, lazy ? 500 : 0);
  }
  const remember = () => { past = [...past.slice(-99), charts]; future = []; };
  /** Desfaz (`back`) ou refaz uma mudança dos gráficos desta saída, e mostra o gráfico que ela mexeu. */
  function travel(back) {
    const from = back ? past : future;
    if (from.length === 0) return;
    flush();
    const next = from[from.length - 1];
    if (back) { past = past.slice(0, -1); future = [...future, charts]; } else { future = future.slice(0, -1); past = [...past, charts]; }
    const had = new Set(charts.map((c) => JSON.stringify(clean(c))));
    const touched = next.find((c) => !had.has(JSON.stringify(clean(c))));
    store(next);
    if (touched) setView(touched.id);
    else if (view !== TABLE && !current()) setView(charts[0]?.id ?? TABLE);
    panel = panel && view !== TABLE;
    refresh();
    // o botão que tinha o foco pode ter sumido (ou sido escondido): sem foco aqui, o próximo Ctrl+Z não chegaria
    const focused = root.getRootNode().activeElement;
    if (!root.contains(focused) || focused.getClientRects().length === 0) focusTabs();
  }
  const focusTabs = () => (tabs.hidden ? create : tabs.querySelector('[aria-selected="true"]')).focus();
  const replace = (chart, lazy) => change(charts.map((c) => (c.id === chart.id ? chart : c)), lazy);
  function setView(next) {
    if (view === next) return;
    view = next;
    post({ type: 'chartView', view });
  }

  function addChart() {
    if (!usable()) return;
    const chart = Logic.suggest(result);
    change([...charts, chart]);
    panel = true;
    setView(chart.id);
    refresh();
    form.querySelector('button[aria-pressed="true"]')?.focus();
  }
  function removeChart() {
    const i = charts.findIndex((c) => c.id === view);
    if (i < 0) return;
    const next = charts.filter((_, k) => k !== i);
    change(next);
    panel = false;
    setView(next[Math.min(i, next.length - 1)]?.id ?? TABLE);
    refresh();
    focusTabs();
  }

  // ---- abas ----
  function drawTabs() {
    const shown = charting() ? view : TABLE;
    const focused = tabs.contains(root.getRootNode().activeElement); // as abas são refeitas: o foco fica na escolhida
    const tab = (id, text, title) => el('button', { role: 'tab', 'data-view': id, 'aria-selected': String(shown === id), text, title, onclick: () => { setView(id); panel = panel && id !== TABLE; refresh(); } });
    tabs.hidden = !usable() || charts.length === 0;
    create.hidden = !usable() || charts.length > 0;
    tabs.replaceChildren(
      tab(TABLE, t('Table')),
      ...charts.map((c) => { const label = Logic.labelOf(c, charts); return tab(c.id, label, label); }),
      el('button', { class: 'add', text: '+', title: t('Create another chart from this result'), 'aria-label': t('Create another chart from this result'), onclick: () => addChart() }),
    );
    edit.classList.toggle('on', panel);
    if (focused) focusTabs();
  }

  // ---- painel de configuração ----
  function drawPanel() {
    const chart = current();
    side.hidden = !panel || !chart;
    if (side.hidden) { form.replaceChildren(); return; }
    const spec = Logic.specOf(chart.type);
    const keep = root.getRootNode().activeElement?.dataset?.k; // o painel é refeito a cada mudança: o foco volta para o mesmo campo
    const setFields = (id, value) => {
      const fields = { ...current().fields };
      if (Logic.asList(value).length > 0) fields[id] = value; else delete fields[id];
      // uma coluna fica num eixo só: escolhida num, sai do outro
      const other = { y: 'y2', y2: 'y' }[id];
      if (other && fields[other]) {
        const left = Logic.asList(fields[other]).filter((n) => !Logic.asList(value).includes(n));
        if (left.length > 0) fields[other] = left; else delete fields[other];
      }
      replace({ ...current(), fields });
      refresh();
    };
    const setOption = (id, value, lazy) => {
      replace({ ...current(), options: { ...current().options, [id]: value } }, lazy);
      if (lazy) draw(); else refresh();
    };
    const setValues = (list, lazy) => {
      const { values: _values, ...fields } = current().fields;
      replace({ ...current(), fields: list.length > 0 ? { ...fields, values: list.map((m) => m.column) } : fields, measures: list }, lazy);
      if (lazy) draw(); else refresh();
    };

    const types = el('div', { id: 'ctypes', role: 'group', 'aria-label': t('Chart type') }, Logic.TYPES.map((type) => {
      const svg = doc.createElementNS(SVG, 'svg');
      svg.setAttribute('viewBox', '0 0 18 18');
      const path = doc.createElementNS(SVG, 'path');
      path.setAttribute('d', ICONS[type]);
      svg.append(path);
      const label = Logic.specOf(type).label;
      return el('button', { 'data-k': 'type-' + type, 'data-type': type, 'aria-pressed': String(type === chart.type), title: label, onclick: () => { replace(Logic.convert(current(), type, result)); refresh(); } }, [svg, el('span', { text: label })]);
    }));

    const select = (key, names, value, blank, onpick) => {
      const s = el('select', { 'data-k': key, onchange: () => onpick(s.value) }, [
        el('option', { value: '', text: blank }),
        ...names.map((n) => el('option', { value: n, text: Logic.columnIndex(result, n) < 0 ? t('{0} (not in the result)', n) : n })),
      ]);
      s.value = value;
      s.classList.toggle('gone', value !== '' && Logic.columnIndex(result, value) < 0);
      return s;
    };
    const fields = (spec ? spec.fields : []).map((f) => {
      if (f.id === 'values') return valuesField(f);
      const chosen = Logic.asList(chart.fields[f.id]);
      const first = Logic.asList(chart.fields.y);
      const names = Logic.choicesFor(f, result, chosen).filter((n) => f.id !== 'y2' || chosen.includes(n) || first.length !== 1 || n !== first[0]); // o eixo principal não fica vazio
      const blank = f.need ? t('Choose a column') : t('None');
      const label = el('span', { class: 'cl', text: f.label }, f.need ? [el('span', { class: 'need', text: '*', title: t('Required') })] : []);
      if (!f.many) return el('label', { class: 'cfield', 'data-field': f.id }, [label, select('f-' + f.id, names, chosen[0] ?? '', blank, (v) => setFields(f.id, v))]);
      const rest = names.filter((n) => !chosen.includes(n));
      const rows = chosen.map((name, i) => el('div', { class: 'many' }, [
        select('f-' + f.id + i, [name, ...rest], name, blank, (v) => setFields(f.id, v ? chosen.map((n, k) => (k === i ? v : n)) : chosen.filter((_, k) => k !== i))),
        ...(chosen.length > 1 ? [el('button', { text: '✕', title: t('Remove {0}', name), 'aria-label': t('Remove {0}', name), onclick: () => setFields(f.id, chosen.filter((_, k) => k !== i)) })] : []),
      ]));
      if (chosen.length === 0 || rest.length > 0) rows.push(select('f-' + f.id + '+', rest, '', chosen.length === 0 ? blank : t('Add a column…'), (v) => { if (v) setFields(f.id, [...chosen, v]); }));
      return el('div', { class: 'cfield', 'data-field': f.id }, [label, ...rows]);
    });

    /** Os valores de uma tabela dinâmica: a coluna de cada um e, junto dela, o cálculo, o destaque e o formato. A mesma coluna pode entrar de novo. */
    function valuesField(f) {
      const names = Logic.choicesFor(f, result, chart.fields.values);
      const list = Logic.measuresOf(chart);
      // enquanto se digita o formulário não é refeito: quem muda alguma coisa parte de como o gráfico está agora, e não de `list`
      const now = () => Logic.measuresOf(current());
      const patch = (i, change, lazy) => setValues(now().map((m, k) => (k === i ? { ...m, ...change } : m)), lazy);
      const without = (all, i) => all.filter((_, k) => k !== i);
      const pick = (key, label, value, choices, onpick) => {
        const s = el('select', { 'data-k': key, 'aria-label': label, onchange: () => onpick(s.value) }, Object.entries(choices).map(([v, text]) => el('option', { value: v, text })));
        s.value = value;
        return s;
      };
      const field = (label, control) => el('label', { class: 'cfield' }, [el('span', { class: 'cl', text: label }), control]);
      const typed = (key, label, value, props, oninput) => { const input = el('input', { 'data-k': key, 'aria-label': label, ...props, oninput: () => oninput(input.value) }); input.value = value ?? ''; return input; };
      const calcs = Pivot.calcNames(), colors = Pivot.colorNames();
      const ops = { gt: t('Greater than'), lt: t('Less than'), between: t('Between'), top: t('Largest values'), bottom: t('Smallest values') };
      const blocks = list.map((m, i) => {
        const key = (name) => 'v' + i + '-' + name;
        const rules = m.rules || [];
        const setRules = (change, lazy) => { const next = change(now()[i].rules || []); patch(i, { scale: undefined, rules: next.length > 0 ? next : undefined }, lazy); };
        const setRule = (n, change, lazy) => setRules((all) => all.map((r, k) => (k === n ? { ...r, ...change } : r)), lazy);
        const amount = (r, n, side, label) => typed(key('r' + n + side), label, r[side], { type: 'number', step: r.op === 'top' || r.op === 'bottom' ? 1 : 'any', ...(r.op === 'top' || r.op === 'bottom' ? { min: 1 } : {}), placeholder: r.op === 'top' || r.op === 'bottom' ? t('How many') : t('Value') }, (v) => setRule(n, { [side]: v === '' ? undefined : Number(v) }, true));
        const ruleRow = (r, n) => el('div', { class: 'rule' }, [
          pick(key('op' + n), t('Rule {0}', n + 1), r.op, ops, (op) => setRule(n, { op })),
          el('button', { text: '✕', title: t('Remove this rule'), 'aria-label': t('Remove this rule'), onclick: () => setRules((all) => without(all, n)) }),
          el('div', { class: 'ruleto' }, [amount(r, n, 'a', t('Value')), ...(r.op === 'between' ? [amount(r, n, 'b', t('And'))] : []), (() => {
            const color = pick(key('color' + n), t('Color'), r.color, colors, (c) => setRule(n, { color: c }));
            color.style.borderLeft = '12px solid ' + Pivot.COLORS[r.color][root.classList.contains('cdark') ? 'dark' : 'light'];
            return color;
          })()]),
        ]);
        const mode = m.rules ? 'rules' : m.scale ? 'scale' : '';
        return el('div', { class: 'cvalue', 'data-value': i }, [
          el('div', { class: 'many' }, [
            select(key('column'), names, m.column, t('Choose a column'), (v) => (v ? patch(i, { column: v }) : setValues(without(now(), i)))),
            ...(list.length > 1 ? [el('button', { text: '✕', title: t('Remove {0}', m.column), 'aria-label': t('Remove {0}', m.column), onclick: () => setValues(without(now(), i)) })] : []),
          ]),
          field(t('Calculation'), pick(key('calc'), t('Calculation'), Logic.calcOf(m, result), calcs, (calc) => patch(i, { calc: calc === Logic.calcOf({ column: m.column }, result) ? undefined : calc }))),
          field(t('Highlight'), pick(key('mode'), t('Highlight'), mode, { '': t('None'), scale: t('Color scale'), rules: t('Rules') }, (next) => patch(i, { scale: next === 'scale' ? 'all' : undefined, rules: next === 'rules' ? [{ op: 'gt', color: 'green' }] : undefined }))),
          ...(mode === 'scale' && chart.fields.columns ? [field(t('Compare with'), pick(key('scale'), t('Compare with'), m.scale, { all: t('The whole table'), row: t('The same row'), column: t('The same column') }, (scale) => patch(i, { scale })))] : []),
          ...(mode === 'rules' ? [...rules.map(ruleRow), el('button', { class: 'addrule', 'data-k': key('add'), text: t('Add a rule'), onclick: () => setRules((all) => [...all, { op: 'gt', color: Object.keys(colors)[all.length % Object.keys(colors).length] }]) })] : []),
          el('div', { class: 'crow' }, [
            field(t('Prefix'), typed(key('prefix'), t('Prefix'), m.prefix, { type: 'text', placeholder: 'R$ ' }, (v) => patch(i, { prefix: v }, true))),
            field(t('Suffix'), typed(key('suffix'), t('Suffix'), m.suffix, { type: 'text', placeholder: '%' }, (v) => patch(i, { suffix: v }, true))),
            field(t('Decimals'), pick(key('decimals'), t('Decimals'), m.decimals ?? '', { '': t('Auto'), 0: '0', 1: '1', 2: '2', 3: '3', 4: '4' }, (v) => patch(i, { decimals: v === '' ? undefined : Number(v) }))),
          ]),
        ]);
      });
      return el('div', { class: 'cfield', 'data-field': f.id }, [
        el('span', { class: 'cl', text: f.label }, [el('span', { class: 'need', text: '*', title: t('Required') })]), ...blocks,
        select('f-values+', names, '', list.length === 0 ? t('Choose a column') : t('Add a value…'), (v) => { if (v) setValues([...now(), { column: v }]); }),
      ]);
    }

    const options = chart.options || {};
    const check = (id, label) => {
      const pick = () => {
        // o fundo de ruas pede imagens a um servidor: se ainda não foi liberado, quem pergunta é a extensão (a resposta chega em `map`)
        if (id === 'streets' && input.checked && !mapPrefs?.streets) { input.checked = false; askStreets(); }
        else if (id === 'allRows' && input.checked) loadAll();
        else setOption(id, off ? !input.checked : input.checked);
      };
      const off = id.startsWith('no'); // ligado é o padrão: o que fica guardado é que a pessoa desligou
      const input = el('input', { type: 'checkbox', 'data-k': 'o-' + id, 'data-option': id, onchange: pick });
      input.checked = off ? !options[id] : !!options[id];
      return el('label', { class: 'ccheck' }, [input, el('span', { text: label })]);
    };
    const text = (id, label, placeholder) => {
      const input = el('input', { type: 'text', 'data-k': 'o-' + id, 'data-option': id, placeholder, oninput: () => setOption(id, input.value, true) });
      input.value = options[id] ?? '';
      return el('label', { class: 'cfield' }, [el('span', { class: 'cl', text: label }), input]);
    };
    const labels = { stacked: t('Stacked'), horizontal: t('Horizontal'), labels: t('Show values'), lowerIsBetter: t('Lower is better'), quantiles: t('Same number of regions per color'), streets: t('Street background'), noRowTotals: t('Total of each row'), noColumnTotals: t('Total of each column'), allRows: t('Load all the rows of the query') };
    const extra = (spec ? spec.options : []).filter((id) => id !== 'noRowTotals' || chart.fields.columns).map((id) => {
      if (id === 'order') {
        const names = { '': t('Automatic'), desc: t('Largest total first'), asc: t('Smallest total first') };
        const s = el('select', { 'data-k': 'o-order', 'data-option': 'order', onchange: () => setOption('order', s.value) }, Object.entries(names).map(([value, text]) => el('option', { value, text })));
        s.value = options.order ?? '';
        return el('label', { class: 'cfield' }, [el('span', { class: 'cl', text: t('Order of the rows') }), s]);
      }
      if (id === 'level') {
        const names = { '': t('Automatic'), country: t('Countries'), state: t('Brazilian states'), city: t('Brazilian cities') };
        const s = el('select', { 'data-k': 'o-level', 'data-option': 'level', onchange: () => setOption('level', s.value) }, Object.entries(names).map(([value, text]) => el('option', { value, text })));
        s.value = options.level ?? '';
        return el('label', { class: 'cfield' }, [el('span', { class: 'cl', text: t('Kind of region') }), s]);
      }
      if (id !== 'bins') return check(id, labels[id]);
      const input = el('input', { type: 'number', min: 1, max: 200, step: 1, 'data-k': 'o-bins', 'data-option': 'bins', placeholder: t('Automatic'), oninput: () => setOption('bins', Math.max(0, Math.min(200, Math.floor(Number(input.value) || 0))) || undefined, true) });
      input.value = options.bins ?? '';
      return el('label', { class: 'cfield' }, [el('span', { class: 'cl', text: t('Number of bins') }), input]);
    });
    /** Prefixo, sufixo e casas decimais dos valores; `n` = '2' para os do eixo secundário. */
    const format = (n, prefix, suffix) => {
      const id = 'decimals' + n;
      const decimals = el('select', { 'data-k': 'o-' + id, 'data-option': id, onchange: () => setOption(id, decimals.value === '' ? undefined : Number(decimals.value)) }, [
        el('option', { value: '', text: t('Auto') }), ...[0, 1, 2, 3, 4].map((d) => el('option', { value: d, text: d })),
      ]);
      decimals.value = options[id] ?? '';
      return el('div', { class: 'crow' }, [text('prefix' + n, t('Prefix'), prefix), text('suffix' + n, t('Suffix'), suffix), el('label', { class: 'cfield' }, [el('span', { class: 'cl', text: t('Decimals') }), decimals])]);
    };
    const dual = spec?.fields.some((f) => f.id === 'y2') && Logic.asList(chart.fields.y2).length > 0;
    const title = el('input', { type: 'text', 'data-k': 'title', placeholder: spec ? spec.label : chart.type, oninput: () => { replace({ ...current(), title: title.value }, true); drawTabs(); if (current().type === 'kpi') void draw(); } });
    title.value = chart.title ?? '';

    form.replaceChildren(
      types,
      el('label', { class: 'cfield' }, [el('span', { class: 'cl', text: t('Title') }), title]),
      ...fields, ...extra,
      ...(dual ? [el('div', { class: 'chead', text: t('Y axis') })] : []), ...(chart.type === 'pivot' ? [] : [format('', 'R$ ', '%')]), // na tabela dinâmica, cada valor tem o seu
      ...(dual ? [el('div', { class: 'chead', text: t('Secondary Y axis') }), format('2', 'R$ ', '%')] : []),
    );
    if (keep) form.querySelector('[data-k="' + keep + '"]')?.focus();
  }

  // ---- desenho ----
  /** As cores do tema em rgb(): o canvas não entende `var()` nem `color-mix()`. */
  function readTheme() {
    const probe = el('span');
    probe.style.display = 'none';
    root.append(probe);
    const color = (...names) => {
      for (const n of names) {
        probe.style.color = '';
        probe.style.color = `var(${n}, transparent)`;
        const c = win.getComputedStyle(probe).color;
        if (c && c !== 'rgba(0, 0, 0, 0)') return c;
      }
      return 'rgb(128, 128, 128)';
    };
    const surface = color('--vscode-editor-background');
    const [r, g, b] = (surface.match(/[\d.]+/g) || ['255', '255', '255']).map(Number);
    const dark = surface.startsWith('color(') ? r + g + b < 1.5 : 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
    const faint = (a) => (dark ? `rgba(255, 255, 255, ${a})` : `rgba(0, 0, 0, ${a})`);
    const style = win.getComputedStyle(main);
    const theme = { dark, surface, ink: color('--vscode-foreground', '--vscode-editor-foreground'), muted: color('--vscode-descriptionForeground', '--vscode-foreground'), panel: color('--vscode-editorHoverWidget-background', '--vscode-editorWidget-background', '--vscode-editor-background'), grid: faint(0.09), axis: faint(0.25), font: style.fontFamily, fontSize: 12 };
    probe.remove();
    return theme;
  }

  /** O balão, com os textos do banco como TEXTO (nunca como HTML). */
  function tip({ title, rows, more }) {
    const out = el('div', { class: 'ctip' }, title ? [el('div', { class: 'tt', text: title })] : []);
    for (const r of rows) {
      const key = el('span', { class: 'tk' });
      if (r.color) key.style.background = r.color;
      out.append(key, el('span', { class: 'tn', text: r.name }), el('span', { class: 'tv', text: r.value }));
    }
    if (more) out.append(el('div', { class: 'tm', text: more }));
    return out;
  }

  function release() {
    instance?.dispose();
    instance = null;
  }

  function drawKpi(model, chart) {
    const fmt = Logic.formatOf(chart.options);
    const value = fmt.full(model.v, model.raw);
    const kids = [...(fixed && chart.title ? [] : [el('div', { class: 'kl', text: chart.title || model.label })]), el('div', { class: value.length > 18 ? 'kv long' : 'kv', text: value })];
    if (model.compare) {
      const against = `${model.compare.label}: ${fmt.full(model.compare.v, model.compare.raw)}`;
      kids.push(el('div', { class: 'kd ' + (model.delta?.tone ?? '') }, [...(model.delta ? [el('b', { text: `${model.delta.arrow} ${model.delta.text}` })] : []), against]));
    }
    kpi.replaceChildren(...kids);
  }

  function showEmpty(message, action, more = []) {
    empty.replaceChildren(el('div', { text: message }), ...more, ...(action && !panel && !fixed ? [el('button', { text: t('Edit chart'), onclick: () => { panel = true; refresh(); } })] : []));
    empty.hidden = false;
  }

  /** Pede todas as linhas da consulta. No notebook a escolha fica no gráfico, e vale para as próximas execuções; num painel, enquanto ele está aberto. */
  function loadAll() {
    if (!fixed) {
      if (!current().options?.allRows) replace({ ...current(), options: { ...current().options, allRows: true } });
      flush();
      loading = !!result.truncated;
      loadError = '';
    }
    // a grade pode ter alterações por gravar, e repetir a consulta as descartaria: quem pergunta é a extensão
    if (fixed || loading) post({ type: 'allRows', dirty: !$('editbtns').hidden && !$('save').disabled });
    refresh();
  }
  const canLoad = () => !alone && !whole;
  /** Uma tabela dinâmica de um resultado cortado teria totais errados: no lugar dela, o motivo e o que fazer. */
  function showPartial(message) {
    if (loading) { showEmpty(t('Loading all the rows…')); return; }
    const kids = [
      ...(canLoad() ? [el('button', { class: 'primary', text: t('Load all'), onclick: () => loadAll() })] : []),
      el('button', { text: t('Show anyway'), onclick: () => { anyway.add(view); refresh(); } }),
    ];
    showEmpty(message, false, [...(loadError ? [el('div', { class: 'cbad', text: loadError })] : []), el('div', { class: 'cacts' }, kids)]);
  }

  const askStreets = () => post({ type: 'streets', chart: view });
  /** Os avisos do gráfico; nos mapas, também o que houve com o fundo de ruas. */
  function showNotes() {
    const chart = current();
    const list = warnings.map((text) => ({ text }));
    if (chart?.type === 'pivot' && result?.truncated && list.length > 0 && canLoad()) Object.assign(list[0], { action: loading ? '' : t('Load all'), run: () => loadAll() }); // o primeiro aviso é o do corte
    if (chart?.type.startsWith('map') && chart.options?.streets && mapPrefs) {
      if (!mapPrefs.streets) list.push({ text: t('This map asks for a street background, which is turned off in the settings.'), action: t('Turn on…'), run: askStreets });
      else if (trouble) list.push({ text: t('The street background could not be loaded: {0}', trouble) });
    }
    notes.replaceChildren(...list.map((n) => el('li', {}, [el('span', { text: n.text }), ...(n.action ? [el('button', { text: n.action, onclick: n.run })] : [])])));
    notes.hidden = list.length === 0;
  }

  /** Um mapa: os contornos e o Leaflet são carregados na primeira vez. */
  async function drawMap(model, chart, theme, turn) {
    release();
    let data;
    try {
      data = await maps.ready(model);
    } catch (e) {
      if (!disposed && turn === drawing) { maps.hide(); showEmpty(t('The map could not be loaded: {0}', e instanceof Error ? e.message : e)); }
      return;
    }
    if (disposed || turn !== drawing) return;
    const full = data.ok ? { ...data, notices: [...model.notices, ...data.notices] } : { ...data, notices: [] };
    warnings = full.notices;
    showNotes();
    box.__chart = { model: full, option: null };
    if (!data.ok) { maps.hide(); legend.hidden = true; showEmpty(data.message, true); return; }
    if (box.clientWidth === 0 || box.clientHeight === 0) return;
    legend.hidden = false;
    try {
      maps.paint({ data: full, chart, theme, source: result, prefs: mapPrefs });
    } catch (e) {
      maps.hide();
      showEmpty(t('The chart could not be drawn: {0}', e instanceof Error ? e.message : e), true);
      return;
    }
    legend.hidden = legend.childElementCount === 0;
    onLayout(height(full)); // a legenda e os avisos já têm o tamanho deles
    maps.fitBox();
    box.__chart = { model: full, option: null, instance: maps.instance, map: maps.shown };
  }

  /** Os dados do gráfico. Os da tabela dinâmica são guardados: ela soma todas as linhas, e a saída é redesenhada a cada mudança de tamanho. */
  function prepared(chart) {
    if (chart.type !== 'pivot') return Logic.prepare(chart, result);
    const env = { anyway: anyway.has(chart.id), all: whole };
    const key = JSON.stringify([clean(chart), env]);
    if (ready?.result !== result || ready.key !== key) ready = { result, key, model: Logic.prepare(chart, result, env) };
    return ready.model;
  }

  async function draw() {
    const chart = current();
    const turn = ++drawing;
    if (!charting()) { release(); maps.hide(); pivot.hide(); return; }
    const model = prepared(chart);
    const isPivot = model.ok && model.kind === 'pivot';
    box.setAttribute('aria-label', Logic.labelOf(chart, charts));
    if (fixed) box.style.minHeight = model.ok && model.tall ? model.tall + 'px' : ''; // no cartão, quem é alto demais rola
    const isMap = model.ok && (model.kind === 'points' || model.kind === 'regions');
    box.setAttribute('role', isMap || isPivot ? 'group' : 'img');
    if (!isPivot) pivot.hide();
    if (!isMap) { maps.hide(); legend.hidden = true; warnings = model.notices; showNotes(); }
    onLayout(height(model));
    kpi.hidden = !model.ok || model.kind !== 'kpi';
    canvas.hidden = !model.ok || model.kind === 'kpi' || isMap || isPivot;
    empty.hidden = true;
    box.__chart = { model, option: null };
    if (!model.ok) { release(); if (model.partial) showPartial(model.message); else showEmpty(model.message, true); return; }
    const theme = readTheme();
    root.classList.toggle('cdark', theme.dark);
    if (model.kind === 'kpi') { release(); drawKpi(model, chart); return; }
    if (isPivot) {
      release();
      if (box.clientWidth === 0) return; // fora da tela: o tamanho muda quando ela aparecer
      pivot.paint({ model, id: chart.id, label: Logic.labelOf(chart, charts), theme });
      onLayout(height(model)); // a altura é a da tabela, que só agora se sabe
      return;
    }
    if (isMap) { await drawMap(model, chart, theme, turn); return; }
    let lib;
    try {
      lib = await loadLibrary();
    } catch (e) {
      if (!disposed && turn === drawing) showEmpty(t('The chart library could not be loaded: {0}', e instanceof Error ? e.message : e));
      return;
    }
    if (disposed || turn !== drawing || canvas.clientWidth === 0 || canvas.clientHeight === 0) return;
    // o zoom da janela muda a resolução do canvas: recomeça
    if (instance && instanceDpr !== win.devicePixelRatio) release();
    if (!instance) {
      instanceDpr = win.devicePixelRatio;
      instance = lib.init(canvas, null, { renderer: 'canvas' });
      // o trecho do eixo de datas que ficou à vista ganha as marcas dele
      instance.on('datazoom', () => {
        const { model } = box.__chart;
        const z = model.span && instance.getOption().dataZoom[0];
        if (z && Number.isFinite(z.startValue) && Number.isFinite(z.endValue)) instance.setOption({ xAxis: Logic.timeAxis(z.startValue, z.endValue, canvas.clientWidth, model.grain) }, { lazyUpdate: true });
      });
    }
    const again = fixed && instance.getOption(); // um cartão que se atualiza: os dados trocam no lugar, sem repetir a animação de entrada
    const option = Logic.buildOption(model, chart, theme, { tip, width: canvas.clientWidth, height: canvas.clientHeight, animate: !again && !win.matchMedia('(prefers-reduced-motion: reduce)').matches });
    if (again) keepView(option, again);
    box.__chart = { model, option, instance };
    instance.resize();
    try {
      instance.setOption(option, { notMerge: true });
    } catch (e) {
      release();
      showEmpty(t('The chart could not be drawn: {0}', e instanceof Error ? e.message : e), true);
    }
  }

  /** O que a pessoa escondeu na legenda e o trecho em que ela deu zoom continuam depois de uma atualização. */
  function keepView(option, before) {
    const legends = [option.legend].flat().filter(Boolean);
    legends.forEach((l, i) => { const off = before.legend?.[i]?.selected; if (off && Object.values(off).includes(false)) l.selected = off; });
    [option.dataZoom].flat().filter(Boolean).forEach((z, i) => {
      const was = before.dataZoom?.[i];
      if (was && (was.start > 0.01 || was.end < 99.99)) Object.assign(z, { start: was.start, end: was.end, startValue: undefined, endValue: undefined });
    });
  }

  /** A altura que a saída pede para o gráfico. Um Sankey com muitos itens é tão alto quanto precisa para o nome de cada um caber; mapas também têm a deles. */
  const height = (model) => {
    const tall = model.tall ? model.tall + $('toolbar').offsetHeight + notes.offsetHeight + legend.offsetHeight + (panel && root.classList.contains('cnarrow') ? side.offsetHeight : 0) : 0;
    if (model.kind === 'pivot' && pivot.height() > 0) return Math.max(panel ? PANEL_H : KPI_H, Math.min(PIVOT_H, pivot.height() + $('toolbar').offsetHeight + notes.offsetHeight));
    return Math.max(tall, panel ? PANEL_H : current().type === 'kpi' ? KPI_H : CHART_H);
  };

  /** Redesenha tudo o que depende do que está escolhido. */
  function refresh() {
    if (disposed) return;
    const on = charting();
    const was = root.classList.contains('charting');
    root.classList.toggle('charting', on);
    drawTabs();
    if (on) drawPanel();
    if (!on) onLayout(0);
    void draw(); // com um gráfico, é ele que diz a altura
    // a grade estava escondida (sem tamanho): ao voltar, desenha as linhas de novo
    if (was && !on) $('scroll').dispatchEvent(new win.Event('scroll'));
  }

  // ---- tamanho e tema ----
  let sizeRaf = 0, lastSize = '';
  const observer = new win.ResizeObserver(() => {
    root.classList.toggle('cnarrow', root.clientWidth < NARROW);
    const size = box.clientWidth + 'x' + box.clientHeight + '@' + win.devicePixelRatio;
    if (size === lastSize || !charting()) return;
    lastSize = size;
    win.cancelAnimationFrame(sizeRaf);
    sizeRaf = win.requestAnimationFrame(() => { if (!disposed) void draw(); });
  });
  observer.observe(root);
  observer.observe(box);
  let lastTheme = '';
  const themes = new win.MutationObserver(() => {
    if (!charting()) return;
    // o Leaflet também mexe nas classes da página enquanto se arrasta um mapa: só interessa se as cores mudaram
    const theme = JSON.stringify(readTheme());
    if (theme !== lastTheme) { lastTheme = theme; void draw(); }
  });
  themes.observe(doc.body, { attributes: true, attributeFilter: ['class', 'data-vscode-theme-id'] });
  themes.observe(doc.documentElement, { attributes: true, attributeFilter: ['style'] });

  drawTabs();
  return {
    /** O resultado mudou (primeira vez, limite de linhas, depois de salvar) ou a saída não tem tabela (`null`). `limit`: com quantas linhas ele foi pedido. */
    result(next, limit) {
      result = next;
      whole = !!limit?.all;
      loading = false;
      loadError = '';
      refresh();
    },
    /** A extensão terminou de tratar o pedido de todas as linhas (se elas vieram, `result` já foi chamado). */
    loaded(m) {
      loading = false;
      loadError = m.message || '';
      if (current()?.type === 'pivot') refresh();
    },
    /** A extensão mandou o que está guardado na célula. */
    receive(m) {
      const next = Array.isArray(m.charts) ? m.charts : [];
      if (saveTimer || (typeof m.rev === 'number' && m.rev < rev)) return; // resposta de uma mudança antiga
      if (JSON.stringify(next) === JSON.stringify(charts.map(clean))) return;
      remember();
      charts = next;
      if (view !== TABLE && !current()) { view = charts[0]?.id ?? TABLE; panel = panel && view !== TABLE; }
      refresh();
    },
    /** O fundo de ruas, como está nas configurações; com `chart`, é a resposta a um pedido para ligá-lo naquele mapa. */
    map(m) {
      const before = JSON.stringify(mapPrefs);
      mapPrefs = { streets: !!m.streets, attribution: m.attribution || '', link: m.link || '', invert: !!m.invert };
      const chart = m.streets && charts.find((c) => c.id === m.chart);
      if (chart && !chart.options?.streets) replace({ ...chart, options: { ...chart.options, streets: true } });
      else if (before === JSON.stringify(mapPrefs)) return;
      trouble = '';
      if (current()?.type.startsWith('map')) refresh();
    },
    tile: (m) => maps.tile(m),
    /** O gráfico é um mapa que usa os contornos dos municípios (na dúvida, sim). */
    get cities() { return charts.some((c) => c.type.startsWith('map')) && maps.cities; },
    /** Mostra outro gráfico da lista, ou a tabela (`table`). */
    show(next) { if (view !== next) { view = next; refresh(); } },
    state: () => ({ charts, view, panel, past, future, maps: maps.state(), pivots: { sorts: pivot.state(), anyway: [...anyway] } }),
    dispose() {
      flush();
      disposed = true;
      maps.dispose();
      pivot.dispose();
      observer.disconnect();
      themes.disconnect();
      win.cancelAnimationFrame(sizeRaf);
      release();
    },
  };
}
