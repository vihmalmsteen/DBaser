// Gráficos dos resultados (saídas de notebook): tudo o que não toca na tela. Os tipos e os campos de cada um, a sugestão inicial a
// partir das colunas, o preparo dos dados (com os avisos: resultado cortado, X repetido, valor que não é número...) e a opção do ECharts.
// Quem desenha é renderer/chartview.mjs.
//
// A configuração de um gráfico (guardada na célula, dentro do .dbnb):
//   { id, type, title?, fields: { x: 'mes', y: ['total'], series: 'uf' }, options?: { stacked: true, prefix: 'R$ ' } }
// Os campos apontam para COLUNAS do resultado, pelo nome. Ordenar, agrupar e somar é da consulta: aqui nada é somado por conta própria
// (as exceções são contar as faixas do histograma, juntar as fatias menores da rosca em "Outros" e a tabela dinâmica, que existe para isso e
// fica em media/pivotlogic.js).
//
// Carregado como <script> (window.ChartLogic) ou por require/bundler (module.exports), como gridlogic.js.
(function (root) {
  const I18n = root.I18n || require('./i18n.js');
  const G = root.GridLogic || require('./gridlogic.js');
  const Pivot = root.PivotLogic || require('./pivotlogic.js');
  const { t, tn, num } = I18n;

  // ---- cores -----------------------------------------------------------------------------------------------------------------
  // Ordem fixa, e a cor segue a série pela posição. As oito primeiras (primeira linha) são as conferidas para daltonismo e contraste nos
  // fundos claro (#fff) e escuro (#181818 a #1f1f1f) do VS Code. As outras foram calculadas uma a uma: a cor mais distante de todas as
  // anteriores (em OKLab, com a visão normal e as daltônicas), longe do cinza e com contraste de 3:1 no fundo.
  const LIGHT = [
    '#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647',
    '#683739', '#b1198a', '#0532b6', '#6b1881', '#135d68', '#9b6aab', '#685f17', '#448271', '#8a87fd', '#535ca1', '#96534f', '#940018', '#4b9bcf',
    '#d7488e', '#947d4e', '#963ac4', '#4a406a', '#c26201', '#c27e6b', '#492c9b', '#dd62c4', '#8e3255', '#b851d6', '#6f6ec5', '#734c7e', '#b97ca2',
    '#ba5566', '#5c9d75', '#8567fa', '#b71c0e', '#286037', '#6e3ead', '#ad4b8d', '#7c1556', '#ca0f4d', '#28809a', '#3461c9', '#aa9117', '#824433',
    '#7b8ab7', '#fb4f84', '#8d1a89', '#4f36c7', '#b378ea', '#963e9f', '#a72a6a', '#ba3bb4', '#33979a', '#cb4838', '#225a93', '#00580d', '#17a750',
  ];
  const DARK = [
    '#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263',
    '#8cdffb', '#afe826', '#f7acbb', '#924da6', '#756938', '#97c076', '#25bce5', '#5457e5', '#e8cf8c', '#ff7ad2', '#d42130', '#a25d66', '#be8dab',
    '#c25ccc', '#438691', '#64ce35', '#fea845', '#799053', '#7d77b3', '#b4c0ff', '#29d5a5', '#84eaad', '#0b6eae', '#d79afc', '#2f7959', '#786cfe',
    '#b9a172', '#76a5c6', '#89cdc4', '#0bf0e0', '#36e876', '#b98375', '#c26201', '#7c5acc', '#7cb397', '#bb4e80', '#e2b294', '#cad556', '#e68a58',
    '#29d5e4', '#ae7cbe', '#d72867', '#be6974', '#c34f4d', '#a4e0c8', '#49a9ac', '#baa4e2', '#fa7f91', '#37b976', '#2d8949', '#716794', '#dbb5de',
  ];
  const REST = '#8c8c8c';
  const SYMBOLS = ['circle', 'rect', 'triangle', 'diamond', 'roundRect', 'pin', 'arrow', 'emptyCircle'];
  const colorAt = (theme, i) => { const list = theme.dark ? DARK : LIGHT; return list[i % list.length]; };
  /** A cor do texto escrito em cima de uma cor da paleta: branco, ou preto quando ela é clara demais para ele. */
  function inkOn(hex) {
    const [r, g, b] = [1, 3, 5].map((i) => { const c = parseInt(hex.slice(i, i + 2), 16) / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
    return 1.05 / (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05) >= 2.6 ? '#fff' : '#1a1a1a';
  }

  const MAX_SERIES = LIGHT.length; // uma cor para cada
  const MAX_SLICES = 8;
  const ZOOM_FROM = 60; // a partir de quantas posições aparece a barra de zoom
  const TIP_ROWS = 14;
  const SANKEY_GAP = 16; // entre um item e o de baixo: cabe o nome
  const SANKEY_MAX = 2000; // a maior altura que um Sankey pede
  const MAP_TALL = 440; // um mapa precisa de mais altura que um gráfico de eixos

  // ---- tipos e campos --------------------------------------------------------------------------------------------------------
  const TYPES = ['bar', 'line', 'scatter', 'kpi', 'donut', 'histogram', 'sankey', 'mapPoints', 'mapRegions', 'pivot'];

  /**
   * O que cada tipo pede. `need`: obrigatório; `many`: aceita várias colunas; `number`: só coluna de números; `scale`: número ou data; `coord`: coordenada.
   * `options`: além de prefixo, sufixo e casas decimais, que todos têm. É função porque o idioma pode ser trocado depois de carregar.
   */
  function specOf(type) {
    const x = { id: 'x', label: t('X axis'), need: true };
    const y = { id: 'y', label: t('Y axis'), need: true, many: true, number: true };
    const series = { id: 'series', label: t('Legend') };
    switch (type) {
      case 'bar': return { label: t('Bars'), fields: [x, y, series], options: ['stacked', 'horizontal', 'labels'] };
      case 'line': return { label: t('Line'), fields: [x, y, { id: 'y2', label: t('Secondary Y axis'), many: true, number: true }, series], options: ['labels'] };
      case 'scatter': return {
        label: t('Scatter'),
        fields: [{ ...x, scale: true }, { ...y, many: false }, series, { id: 'size', label: t('Size'), number: true }],
        options: [],
      };
      case 'kpi': return { label: t('KPI'), fields: [{ id: 'value', label: t('Value'), need: true }, { id: 'compare', label: t('Compare with'), number: true }], options: ['lowerIsBetter'] };
      case 'donut': return { label: t('Donut'), fields: [{ id: 'category', label: t('Category'), need: true }, { id: 'value', label: t('Value'), need: true, number: true }], options: [] };
      case 'histogram': return { label: t('Histogram'), fields: [{ id: 'column', label: t('Column'), need: true, number: true }], options: ['bins'] };
      case 'sankey': return {
        label: t('Sankey'),
        fields: [{ id: 'source', label: t('Source'), need: true }, { id: 'target', label: t('Target'), need: true }, { id: 'value', label: t('Value'), need: true, number: true }],
        options: [],
      };
      case 'mapPoints': return {
        label: t('Point map'),
        fields: [{ id: 'lat', label: t('Latitude'), need: true, coord: true }, { id: 'lon', label: t('Longitude'), need: true, coord: true }, { id: 'size', label: t('Size'), number: true }, series, { id: 'label', label: t('Label') }],
        options: ['streets'],
      };
      case 'mapRegions': return {
        label: t('Region map'),
        fields: [{ id: 'region', label: t('Region'), need: true }, { id: 'state', label: t('State (for cities)') }, { id: 'value', label: t('Value'), need: true, number: true }],
        options: ['level', 'quantiles', 'labels', 'streets'],
      };
      case 'pivot': return {
        label: t('Pivot table'),
        fields: [{ id: 'rows', label: t('Rows'), need: true, many: true }, { id: 'columns', label: t('Columns') }, { id: 'values', label: t('Values'), need: true, many: true }],
        options: ['noRowTotals', 'noColumnTotals', 'order', 'allRows'],
      };
      default: return undefined;
    }
  }

  const asList = (v) => (v === undefined || v === null || v === '' ? [] : Array.isArray(v) ? v.filter((n) => n !== '') : [v]);

  // ---- valores ---------------------------------------------------------------------------------------------------------------
  const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;
  /** O número de um valor do resultado (decimais e inteiros grandes chegam como texto), ou null. */
  function numberOf(v) {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v !== 'string') return null;
    const s = v.trim();
    return NUMBER.test(s) ? Number(s) : null;
  }

  /** Uma coordenada em graus: como `numberOf`, e também com vírgula decimal ("-23,55", comum em planilhas). */
  const coordOf = (v) => numberOf(typeof v === 'string' && /^\s*[+-]?\d+,\d+\s*$/.test(v) ? v.replace(',', '.') : v);

  const TIME = /^(\d{4})-(\d{2})(?:-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?)?)?\s?(?:Z|[+-]\d{2}(?::?\d{2})?)?$/;
  /**
   * O instante de uma data como o banco a escreveu (`2026-12`, `2026-12-24`, `2026-12-24 10:30:00`...), ou null. O fuso é ignorado de
   * propósito: o eixo mostra a mesma hora que a tabela.
   */
  function timeOf(v) {
    if (typeof v !== 'string') return null;
    const m = TIME.exec(v.trim());
    if (!m) return null;
    const [, y, mo, d, h, mi, s, f] = m;
    if (Number(mo) < 1 || Number(mo) > 12 || (d && (Number(d) < 1 || Number(d) > 31)) || Number(h || 0) > 23) return null;
    return Date.UTC(Number(y), Number(mo) - 1, Number(d || 1), Number(h || 0), Number(mi || 0), Number(s || 0), f ? Math.floor(Number('0' + f) * 1000) : 0);
  }

  /**
   * O que há numa coluna: `number`, `time`, `text`, e `numeric` = os valores servem num campo de números (coluna de texto só com
   * números, comum em CSV, serve; mas não é a primeira escolha da sugestão). `coord` = servem como coordenada.
   */
  function describeColumns(result) {
    return result.columns.map((c, i) => {
      const values = [];
      for (const r of result.rows) {
        if (r[i] === null || r[i] === undefined || r[i] === '') continue;
        values.push(r[i]);
        if (values.length >= 200) break;
      }
      const numeric = values.length > 0 ? values.every((v) => numberOf(v) !== null) : G.isNumericType(c.type);
      const time = values.length > 0 && values.every((v) => timeOf(v) !== null);
      const typed = G.isNumericType(c.type) || (!c.type && numeric) || values.some((v) => typeof v === 'number');
      return { name: c.name, type: c.type || '', kind: time ? 'time' : numeric && typed ? 'number' : 'text', numeric, coord: numeric || (values.length > 0 && values.every((v) => coordOf(v) !== null)) };
    });
  }

  /** A posição da coluna: pelo nome exato; se não houver, sem diferenciar maiúsculas. */
  function columnIndex(result, name) {
    const exact = result.columns.findIndex((c) => c.name === name);
    if (exact >= 0) return exact;
    const lower = String(name).toLowerCase();
    return result.columns.findIndex((c) => c.name.toLowerCase() === lower);
  }

  // ---- sugestão --------------------------------------------------------------------------------------------------------------
  const isPeriod = (c) => /^(ano|year|m[eê]s|month|dia|day|semana|week|trimestre|quarter)$/i.test(c.name); // número, mas não medida
  const isId = (c) => /(^|_)id$/i.test(c.name) || /[a-z]Id$/.test(c.name);
  // os nomes de coluna que dizem o que há nelas: coordenadas e lugares
  const LAT = /^(lat|latitude)$|(^|_)(lat|latitude)$|^(lat|latitude)_/i;
  const LON = /^(lon|lng|long|longitude)$|(^|_)(lon|lng|long|longitude)$|^(lon|lng|long|longitude)_/i;
  const PLACES = [/munic[ií]pio|cidade|\bcity\b|(^|_)city/i, /^(uf|estado|state|province)$|(^|_)(uf|estado|state)(_|$)/i, /pa[ií]s$|(^|_)pa[ií]s|country/i];
  const distinctNames = (cols) => cols.filter((c, i) => cols.findIndex((o) => o.name === c.name) === i);

  /** Os campos que parecem óbvios para um tipo (o que não der para adivinhar fica de fora). */
  function suggestFields(type, result) {
    const cols = distinctNames(describeColumns(result));
    const numbers = cols.filter((c) => c.kind === 'number');
    const inOrder = [...numbers.filter((c) => !isId(c)), ...numbers.filter(isId)];
    const measures = [...inOrder.filter((c) => !isPeriod(c)), ...inOrder.filter(isPeriod)];
    const texts = cols.filter((c) => c.kind === 'text');
    const times = cols.filter((c) => c.kind === 'time');
    const out = {};
    const put = (id, c) => { if (c) out[id] = c.name; };
    if (type === 'bar' || type === 'line') {
      const x = times[0] || texts[0] || (numbers.length > 1 ? numbers[0] : undefined);
      put('x', x);
      const y = measures.find((c) => c !== x);
      if (y) out.y = [y.name];
      // o mesmo X em várias linhas, com outra coluna de texto: é ela que separa as séries
      if (x) {
        const xi = columnIndex(result, x.name);
        const repeated = new Set(result.rows.map((r) => String(r[xi]))).size < result.rows.length;
        if (repeated) put('series', texts.find((c) => c !== x));
      }
    } else if (type === 'scatter') {
      put('x', inOrder[1] ? inOrder[0] : times[0]);
      put('y', inOrder[1] || inOrder[0]);
    } else if (type === 'kpi') put('value', measures[0] || cols[0]);
    else if (type === 'donut') { put('category', texts[0] || times[0]); put('value', measures[0]); }
    else if (type === 'histogram') put('column', measures[0]);
    else if (type === 'sankey') { put('source', texts[0]); put('target', texts[1]); put('value', measures[0]); }
    else if (type === 'mapPoints') {
      const lat = cols.find((c) => c.coord && LAT.test(c.name)), lon = cols.find((c) => c.coord && LON.test(c.name));
      put('lat', lat);
      put('lon', lon);
      put('label', texts.find((c) => c !== lat && c !== lon));
    } else if (type === 'mapRegions') {
      const [city, state, country] = PLACES.map((re) => cols.find((c) => re.test(c.name) && c.kind !== 'time'));
      const region = city || state || country || texts[0];
      put('region', region);
      if (city) put('state', state);
      put('value', measures.find((c) => c !== region && c !== state));
    } else if (type === 'pivot') {
      const periods = [...times, ...numbers.filter(isPeriod)];
      const row = texts[0] || periods[0];
      if (row) out.rows = [row.name];
      // nas colunas, de preferência os períodos, e só o que cabe numa tabela que se lê
      const few = (c) => { const i = columnIndex(result, c.name); return new Set(result.rows.map((r) => String(r[i]))).size <= 40; };
      put('columns', [...periods, ...texts].find((c) => c !== row && few(c)));
      const value = measures.find((c) => c !== row && c.name !== out.columns);
      if (value) out.values = [value.name];
    }
    return out;
  }

  /** O tipo que combina com o resultado. */
  function suggestType(result) {
    const cols = distinctNames(describeColumns(result));
    const numbers = cols.filter((c) => c.kind === 'number');
    if (cols.some((c) => c.coord && LAT.test(c.name)) && cols.some((c) => c.coord && LON.test(c.name))) return 'mapPoints';
    if (numbers.length === 0) return 'bar';
    if (result.rows.length === 1) return 'kpi';
    if (cols.some((c) => c.kind === 'time')) return 'line';
    if (cols.some((c) => c.kind === 'text')) return 'bar';
    return numbers.length > 1 ? 'scatter' : 'histogram';
  }

  const newId = () => Math.random().toString(36).slice(2, 10).padEnd(8, '0');

  function suggest(result) {
    const type = suggestType(result);
    return { id: newId(), type, fields: suggestFields(type, result) };
  }

  // O papel de cada campo, para trocar de tipo sem perder o que já foi escolhido.
  const ROLES = {
    bar: { dim: 'x', measure: 'y', split: 'series' }, line: { dim: 'x', measure: 'y', split: 'series' }, scatter: { dim: 'x', measure: 'y', split: 'series' },
    kpi: { measure: 'value' }, donut: { dim: 'category', measure: 'value' }, histogram: { measure: 'column' }, sankey: { dim: 'source', split: 'target', measure: 'value' },
    mapPoints: { dim: 'label', split: 'series', measure: 'size' }, mapRegions: { dim: 'region', measure: 'value' }, pivot: { dim: 'rows', split: 'columns', measure: 'values' },
  };
  const FORMAT_KEYS = ['prefix', 'suffix', 'decimals'];

  /** O mesmo gráfico com outro tipo: os campos equivalentes vão junto e o que faltar vem da sugestão. */
  function convert(config, type, result) {
    if (config.type === type) return config;
    const from = ROLES[config.type] || {}, to = ROLES[type];
    const spec = specOf(type);
    const kinds = new Map(describeColumns(result).map((c) => [c.name, c]));
    const guess = suggestFields(type, result);
    const fields = {};
    for (const f of spec.fields) {
      const role = Object.keys(to).find((r) => to[r] === f.id);
      let had = role && from[role] ? asList((config.fields || {})[from[role]]) : [];
      // só leva o que serve no campo novo (a dispersão não aceita texto no X)
      had = had.filter((n) => { const k = kinds.get(n); return !k || ((!f.number || k.numeric) && (!f.coord || k.coord) && (!f.scale || k.numeric || k.kind === 'time')); });
      const value = had.length > 0 ? [...new Set(had)] : asList(guess[f.id]);
      if (value.length > 0) fields[f.id] = f.many ? value : value[0];
    }
    // o formato dos números vai junto; na tabela dinâmica ele é de cada valor
    const format = {}, options = {};
    const had = config.type === 'pivot' ? Pivot.measuresOf(config)[0] || {} : config.options || {};
    for (const k of FORMAT_KEYS) if (had[k] !== undefined) format[k] = had[k];
    if (type !== 'pivot') Object.assign(options, format);
    for (const k of spec.options) if (config.options && config.options[k] !== undefined) options[k] = config.options[k];
    const measures = type === 'pivot' && Object.keys(format).length > 0 ? asList(fields.values).map((column) => ({ column, ...format })) : [];
    return { id: config.id, type, ...(config.title ? { title: config.title } : {}), fields, ...(Object.keys(options).length > 0 ? { options } : {}), ...(measures.length > 0 ? { measures } : {}) };
  }

  /** As colunas que um campo aceita, para a lista de escolha (o que já está escolhido continua na lista, mesmo que não sirva mais). */
  function choicesFor(field, result, chosen) {
    const cols = distinctNames(describeColumns(result)).filter((c) => (field.coord ? c.coord : field.number ? c.numeric : field.scale ? c.numeric || c.kind === 'time' : true));
    const names = cols.map((c) => c.name);
    for (const n of asList(chosen)) if (!names.includes(n)) names.push(n);
    return names;
  }

  /** O nome que aparece na aba: o título, ou o tipo (numerado quando há mais de um sem título). */
  function labelOf(config, all) {
    if (config.title) return config.title;
    const spec = specOf(config.type);
    const label = spec ? spec.label : config.type;
    const same = (all || []).filter((c) => !c.title && c.type === config.type);
    return same.length > 1 ? label + ' ' + (same.indexOf(config) + 1) : label;
  }

  // ---- formatação ------------------------------------------------------------------------------------------------------------
  const fraction = (raw) => { const m = typeof raw === 'string' ? /^[^e]*\.(\d+)$/i.exec(raw.trim()) : null; return m ? Math.min(6, m[1].length) : null; };

  /** `full`: o valor como se lê (com as casas que o banco mandou, ou as escolhidas); `axis`: a função dos rótulos de um eixo. */
  function formatOf(options) {
    const o = options || {};
    const fixed = Number.isInteger(o.decimals) ? Math.max(0, Math.min(10, o.decimals)) : null;
    const wrap = (s) => (o.prefix || '') + s + (o.suffix || '');
    const digits = (n) => ({ minimumFractionDigits: n, maximumFractionDigits: n });
    return {
      full(v, raw) {
        if (v === null || v === undefined) return raw === null || raw === undefined ? 'NULL' : String(raw);
        const own = fixed !== null ? fixed : fraction(raw);
        return wrap(num(v, own !== null ? digits(own) : { maximumFractionDigits: 4 }));
      },
      /** Um estilo só por eixo: se ele chega a 10 mil, todos os rótulos são abreviados (0, 5 mil, 10 mil, 1,2 mi). */
      axis(values) {
        const compact = values.some((v) => v !== null && Math.abs(v) >= 10000);
        return (v) => wrap(num(v, compact ? { notation: 'compact', maximumFractionDigits: 1 } : { maximumFractionDigits: Math.abs(v) < 1 ? 4 : 2 }));
      },
    };
  }
  /** Número num eixo X (ano, código...): até quatro dígitos sem separador de milhar ("2026", não "2.026"). */
  const plain = (v) => (Math.abs(v) < 10000 ? String(Number(v.toFixed(6))) : num(v, { maximumFractionDigits: 2 }));

  // ---- eixo de datas -----------------------------------------------------------------------------------------------------------
  // As marcas são calculadas aqui porque as do ECharts repetem uma depois do fim do mês (29 jan, 1 fev, 5 fev, 8 fev), que atropela o rótulo dele.
  const SEC = 1000, MIN = 60 * SEC, HOUR = 60 * MIN, DAY = 24 * HOUR;
  const TIME_STEPS = [SEC, 5 * SEC, 15 * SEC, 30 * SEC, MIN, 5 * MIN, 15 * MIN, 30 * MIN, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY, 7 * DAY, 14 * DAY];
  const MONTH_STEPS = [1, 2, 3, 6, 12, 24, 60, 120, 240, 600, 1200];
  const MONDAY = 4 * DAY; // 1970-01-05

  /** De quanto em quanto tempo são os dados: meses, anos, semanas ou dias inteiros (`{}` = têm hora). */
  function grainOf(values) {
    if (values.length === 0 || values.some((v) => v % DAY !== 0)) return {};
    const dates = values.map((v) => new Date(v));
    if (new Set(values).size > 1 && dates.every((d) => d.getUTCDate() === 1)) return { months: dates.every((d) => d.getUTCMonth() === 0) ? 12 : 1 };
    if (new Set(values).size > 2 && new Set(dates.map((d) => d.getUTCDay())).size === 1) return { step: 7 * DAY, base: (dates[0].getUTCDay() + 3) * DAY }; // 1970-01-04 = domingo
    return { step: DAY };
  }

  /**
   * As marcas entre dois instantes (umas `count`), em datas redondas, com o rótulo de cada uma; o ano aparece embaixo quando muda.
   * Nunca mais finas que os dados (`grain`): total por mês não ganha uma marca em "20 jul".
   */
  function timeTicks(min, max, count, grain) {
    const g = grain || {};
    const ideal = (0.7 * (max - min)) / Math.max(1, count); // um pouco mais de marcas em vez de muito menos
    const step = g.months ? undefined : TIME_STEPS.find((s) => s >= ideal && s >= (g.step || 0));
    const ticks = [];
    let months = 0;
    if (step) {
      const base = step >= 7 * DAY ? (g.base === undefined ? MONDAY : g.base) : 0;
      for (let v = base + Math.ceil((min - base) / step) * step; v <= max; v += step) ticks.push(v);
    } else {
      months = MONTH_STEPS.find((m) => m * 30 * DAY >= ideal * 0.95 && m >= (g.months || 0)) || MONTH_STEPS[MONTH_STEPS.length - 1];
      const first = new Date(min);
      let m = Math.floor((first.getUTCFullYear() * 12 + first.getUTCMonth()) / months) * months;
      for (let v = Date.UTC(0, m); v <= max || ticks.length === 0; m += months) {
        const d = new Date(0);
        d.setUTCFullYear(Math.floor(m / 12), m % 12, 1);
        v = d.getTime();
        if (v > max) break;
        if (v >= min) ticks.push(v);
      }
    }
    if (ticks.length === 0) ticks.push(min);
    const tag = I18n.locale;
    const two = (n) => String(n).padStart(2, '0');
    const month = (d) => new Intl.DateTimeFormat(tag, { month: 'short', timeZone: 'UTC' }).format(d).replace(/\.$/, '');
    const dayMonth = (d) => (/^en/i.test(tag) ? month(d) + ' ' + d.getUTCDate() : d.getUTCDate() + ' ' + month(d));
    const labels = new Map();
    let year = null;
    for (const v of ticks) {
      const d = new Date(v), y = d.getUTCFullYear();
      if (months >= 12) { labels.set(v, String(y)); continue; }
      const midnight = v % DAY === 0;
      const main = months > 0 ? month(d) : midnight ? dayMonth(d) : two(d.getUTCHours()) + ':' + two(d.getUTCMinutes()) + (step < MIN ? ':' + two(d.getUTCSeconds()) : '');
      // com horas, a primeira marca diz também o dia
      const under = year === y ? '' : !midnight && step ? dayMonth(d) + ' ' + y : String(y);
      labels.set(v, under ? main + '\n' + under : main);
      year = y;
    }
    return { values: ticks, labels };
  }
  /** As marcas no formato de `xAxis`, para um trecho do eixo (o zoom refaz). */
  function timeAxis(min, max, width, grain) {
    const { values, labels } = timeTicks(min, max, Math.max(2, Math.floor((width || 800) / 90)), grain);
    return { axisTick: { customValues: values }, axisLabel: { customValues: values, formatter: (v) => labels.get(v) || '' } };
  }
  /** O trecho de tempo dos dados e de quanto em quanto eles são. */
  const timeSpan = (values) => ({ span: values.reduce(([a, b], v) => [Math.min(a, v), Math.max(b, v)], [Infinity, -Infinity]), grain: grainOf(values) });

  // ---- preparo dos dados -------------------------------------------------------------------------------------------------------
  const problem = (message) => ({ ok: false, message, notices: [] });
  const textOf = (v) => (v === null || v === undefined ? 'NULL' : typeof v === 'object' ? JSON.stringify(v) : String(v));

  /** Datas que só têm a parte do dia ("2026-12-24 00:00:00" em todas as linhas) perdem a hora no rótulo. */
  function labelsOf(rows, i) {
    const all = rows.map((r) => textOf(r[i]));
    const midnight = all.every((s) => s === 'NULL' || /^\d{4}-\d{2}-\d{2}[T ]00:00(:00(\.0+)?)?(Z|[+-]\d{2}(:?\d{2})?)?$/.test(s));
    return midnight ? all.map((s) => (s === 'NULL' ? s : s.slice(0, 10))) : all;
  }

  /**
   * Os dados do gráfico, prontos para desenhar: `{ ok: true, kind, notices, ... }`, ou `{ ok: false, message }` com o que falta.
   * `result` = `{ columns: [{name, type}], rows, truncated }`, na ordem em que a consulta devolveu. `partial: true` = uma tabela dinâmica de um
   * resultado cortado, com os totais errados sem parecer: quem desenha oferece carregar tudo, ou mostrar assim mesmo (`env.anyway`).
   */
  function prepare(config, result, env) {
    const spec = specOf(config.type);
    if (!spec) return problem(t('This version of DBaser does not know the chart type "{0}".', config.type));
    const fields = config.fields || {};
    const missing = spec.fields.filter((f) => f.need && asList(fields[f.id]).length === 0).map((f) => f.label);
    if (missing.length > 0) return problem(t('Choose a column for: {0}', missing.join(', ')));
    const gone = [...new Set(spec.fields.flatMap((f) => asList(fields[f.id])).filter((n) => columnIndex(result, n) < 0))];
    if (gone.length > 0) return problem(tn('The result no longer has the column {1}.', 'The result no longer has the columns {1}.', gone.length, gone.join(', ')));
    if (result.rows.length === 0) return problem(t('The query returned no rows.'));

    const pivot = config.type === 'pivot';
    if (pivot && result.truncated && !(env && env.anyway)) {
      const count = num(result.rows.length);
      return { ...problem(env && env.all
        ? t('The query has more rows than the {0} that DBaser reads at most, so the totals would be wrong. Add them up in the query.', count)
        : t('The query has more rows than the {0} that were read, so the totals would be wrong.', count)), partial: true };
    }
    const notices = [];
    if (result.truncated && pivot) notices.push(t('Partial table: only the first {0} rows were added up.', num(result.rows.length)));
    else if (result.truncated && config.type !== 'kpi') notices.push(t('Partial chart: only the first {0} rows were read. Raise the limit to read them all.', num(result.rows.length)));
    const at = (id) => { const n = asList(fields[id])[0]; return n === undefined ? -1 : columnIndex(result, n); };
    const ctx = { config, result, rows: result.rows, notices, at, name: (i) => result.columns[i].name, many: (id) => asList(fields[id]).map((n) => columnIndex(result, n)) };
    const model = { bar: xyModel, line: xyModel, scatter: scatterModel, kpi: kpiModel, donut: donutModel, histogram: histogramModel, sankey: sankeyModel, mapPoints: pointsModel, mapRegions: regionsModel, pivot: (c) => Pivot.pivotModel(c, tools) }[config.type](ctx);
    return model.ok === false ? { ...model, notices: [] } : { ok: true, type: config.type, notices, ...model };
  }

  const notNumbers = (n, name) => tn('{1} value of {2} is not a number and was left out.', '{1} values of {2} are not numbers and were left out.', n, num(n), name);
  const noNumbers = (name) => problem(t('Column {0} has no numbers.', name));
  /** O que media/pivotlogic.js usa daqui. */
  const tools = { columnIndex, numberOf, timeOf, fraction, labelsOf, formatOf, notNumbers, noNumbers, isNumericType: G.isNumericType };

  /** Barras e linha. No eixo de categorias, `series[i].data` acompanha `categories`; no de datas ou números, cada ponto leva o seu `x`. */
  function xyModel({ config, result, rows, notices, at, name, many }) {
    const xi = at('x'), si = at('series'), left = many('y');
    // o eixo secundário (só na linha), à direita, com a escala dele: receita em milhões e desconto em % no mesmo gráfico
    const right = config.type === 'line' ? many('y2').filter((i) => !left.includes(i)) : [];
    const ys = [...left, ...right];
    const kinds = describeColumns(result);
    const axis = config.type === 'bar' ? 'category' : kinds[xi].kind === 'time' ? 'time' : kinds[xi].kind === 'number' ? 'number' : 'category';
    const labels = labelsOf(rows, xi);
    const point = (r, y) => { const v = numberOf(r[y]); return { v, raw: r[y] === undefined ? null : r[y] }; };
    for (const y of ys) {
      const bad = rows.filter((r) => r[y] !== null && r[y] !== undefined && numberOf(r[y]) === null).length;
      if (bad > 0 && bad === rows.filter((r) => r[y] !== null && r[y] !== undefined).length) return noNumbers(name(y));
      if (bad > 0) notices.push(notNumbers(bad, name(y)));
    }
    if (rows.every((r) => ys.every((y) => numberOf(r[y]) === null))) return noNumbers(ys.map(name).join(', '));

    // as séries: uma por coluna de Y; com legenda, uma por valor da legenda (e por coluna de Y, se houver várias)
    const names = si < 0 ? ys.map((y) => name(y)) : [];
    const columnAt = si < 0 ? [...ys] : []; // a coluna de cada série
    const seriesAt = new Map();
    if (si >= 0) {
      for (const r of rows) for (const y of ys) {
        const label = ys.length > 1 ? textOf(r[si]) + ' · ' + name(y) : textOf(r[si]);
        if (!seriesAt.has(label)) { seriesAt.set(label, names.length); names.push(label); columnAt.push(y); }
      }
    }
    const shown = Math.min(names.length, MAX_SERIES);
    if (names.length > MAX_SERIES) notices.push(t('Showing the first {0} of {1} legend values. Filter them in the query.', num(MAX_SERIES), num(names.length)));
    const slot = (r, k, y) => (si < 0 ? k : seriesAt.get(ys.length > 1 ? textOf(r[si]) + ' · ' + name(y) : textOf(r[si])));

    const seen = new Set();
    let repeated = 0, example = '';
    const repeats = (key, label) => { if (seen.has(key)) { repeated++; if (!example) example = label; return true; } seen.add(key); return false; };
    let categories = [];
    const series = names.slice(0, shown).map((n, i) => ({ name: n, data: [], ...(right.includes(columnAt[i]) ? { right: true } : {}) }));

    if (axis === 'category') {
      if (si < 0) {
        // uma posição por linha, mesmo com X repetido: nada é escondido nem somado
        categories = labels;
        labels.forEach((l) => repeats(l, l));
        ys.forEach((y, k) => { if (k < shown) series[k].data = rows.map((r) => point(r, y)); });
      } else {
        const pos = new Map();
        for (const l of labels) if (!pos.has(l)) { pos.set(l, categories.length); categories.push(l); }
        for (const s of series) s.data = new Array(categories.length).fill(null);
        rows.forEach((r, i) => ys.forEach((y, k) => {
          const s = slot(r, k, y);
          if (repeats(s + '\u0000' + labels[i], labels[i]) || s >= shown) return;
          series[s].data[pos.get(labels[i])] = point(r, y);
        }));
      }
    } else {
      const xOf = axis === 'time' ? timeOf : numberOf;
      let noX = 0, unsorted = false;
      const last = [];
      rows.forEach((r, i) => {
        const x = xOf(r[xi]);
        if (x === null) { noX++; return; }
        ys.forEach((y, k) => {
          const s = slot(r, k, y);
          repeats(s + '\u0000' + x, labels[i]);
          if (s >= shown) return;
          if (last[s] !== undefined && x < last[s]) unsorted = true;
          last[s] = x;
          series[s].data.push({ x, label: labels[i], ...point(r, y) });
        });
      });
      if (noX > 0) notices.push(tn('{1} row without a value in {2} was left out.', '{1} rows without a value in {2} were left out.', noX, num(noX), name(xi)));
      if (unsorted) notices.push(t('{0} is out of order: add ORDER BY {0} to the query.', name(xi)));
    }
    if (repeated > 0) {
      if (axis === 'category' && si >= 0) notices.push(tn('{1} row repeats the same {2} and legend ({3}) and was left out. Add them up in the query.', '{1} rows repeat the same {2} and legend ({3}) and were left out. Add them up in the query.', repeated, num(repeated), name(xi), example));
      else notices.push(t('{0} has repeated values ({1}): each row is drawn separately. Add them up in the query or choose a legend.', name(xi), example));
    }
    const span = axis === 'time' ? timeSpan(series.flatMap((s) => s.data.map((d) => d.x))) : {};
    return { kind: 'xy', axis, ...span, categories, series, xName: name(xi), yName: left.length === 1 ? name(left[0]) : '', ...(right.length > 0 ? { y2Name: right.length === 1 ? name(right[0]) : '', dual: true } : {}) };
  }

  function scatterModel({ result, rows, notices, at, name }) {
    const xi = at('x'), yi = at('y'), si = at('series'), zi = at('size');
    const kind = describeColumns(result)[xi];
    const axis = kind.kind === 'time' ? 'time' : 'number';
    const xOf = axis === 'time' ? timeOf : numberOf;
    const names = [], at2 = new Map(), series = [];
    let left = 0, capped = false, total = 0;
    for (const r of rows) {
      const x = xOf(r[xi]), y = numberOf(r[yi]);
      const z = zi < 0 ? null : numberOf(r[zi]);
      if (x === null || y === null || (zi >= 0 && (z === null || z < 0))) { left++; continue; }
      const label = si < 0 ? name(yi) : textOf(r[si]);
      if (!at2.has(label)) { at2.set(label, names.length); names.push(label); series.push({ name: label, data: [] }); }
      const s = at2.get(label);
      if (s >= MAX_SERIES) { capped = true; continue; }
      series[s].data.push({ x, y, z, rawX: r[xi], rawY: r[yi], rawZ: zi < 0 ? null : r[zi] });
      total++;
    }
    if (total === 0) return problem(t('No row has a number in all the chosen columns.'));
    if (left > 0) notices.push(tn('{1} row without a number in the chosen columns was left out.', '{1} rows without a number in the chosen columns were left out.', left, num(left)));
    if (capped) notices.push(t('Showing the first {0} of {1} legend values. Filter them in the query.', num(MAX_SERIES), num(names.length)));
    const sizes = zi < 0 ? null : series.flatMap((s) => s.data.map((d) => d.z));
    const span = axis === 'time' ? timeSpan(series.flatMap((s) => s.data.map((d) => d.x))) : {};
    return { kind: 'scatter', axis, ...span, series: series.slice(0, MAX_SERIES), total, xName: name(xi), yName: name(yi), zName: zi < 0 ? '' : name(zi), maxSize: sizes ? sizes.reduce((a, b) => Math.max(a, b), 0) : 0, split: si >= 0 };
  }

  function kpiModel({ config, rows, notices, at, name }) {
    const vi = at('value'), ci = at('compare');
    const raw = rows[0][vi] === undefined ? null : rows[0][vi];
    const v = numberOf(raw);
    const out = { kind: 'kpi', label: name(vi), v, raw };
    if (rows.length > 1) notices.push(t('The KPI shows the first of {0} rows.', num(rows.length)));
    if (ci >= 0) {
      const c = numberOf(rows[0][ci]);
      out.compare = { label: name(ci), v: c, raw: rows[0][ci] === undefined ? null : rows[0][ci] };
      if (v !== null && c !== null && c !== 0) {
        const delta = (v - c) / Math.abs(c);
        const better = config.options && config.options.lowerIsBetter ? delta < 0 : delta > 0;
        out.delta = { ratio: delta, text: (delta > 0 ? '+' : '') + num(delta, { style: 'percent', maximumFractionDigits: 1 }), tone: delta === 0 ? 'same' : better ? 'good' : 'bad', arrow: delta === 0 ? '=' : delta > 0 ? '▲' : '▼' };
      }
    }
    return out;
  }

  function donutModel({ rows, notices, at, name }) {
    const ci = at('category'), vi = at('value');
    const labels = labelsOf(rows, ci);
    let bad = 0, negative = 0;
    let items = [];
    rows.forEach((r, i) => {
      const v = numberOf(r[vi]);
      if (v === null) { if (r[vi] !== null && r[vi] !== undefined) bad++; return; }
      if (v < 0) { negative++; return; }
      items.push({ name: labels[i], v, raw: r[vi] });
    });
    if (items.length === 0) return negative > 0 ? problem(t('Column {0} only has negative values: a donut cannot show them.', name(vi))) : noNumbers(name(vi));
    const total = items.reduce((a, b) => a + b.v, 0);
    if (total === 0) return problem(t('Every value of {0} is zero.', name(vi)));
    if (bad > 0) notices.push(notNumbers(bad, name(vi)));
    if (negative > 0) notices.push(tn('{1} negative value was left out.', '{1} negative values were left out.', negative, num(negative)));
    const seen = new Set();
    const twice = items.find((it) => (seen.has(it.name) ? true : (seen.add(it.name), false)));
    if (twice) notices.push(t('{0} has repeated values ({1}): each row is drawn separately. Add them up in the query.', name(ci), twice.name));
    if (items.length > MAX_SLICES) {
      // as maiores ficam, na ordem da consulta; as outras viram uma fatia só (as partes de um todo podem ser somadas)
      const keep = new Set([...items].sort((a, b) => b.v - a.v).slice(0, MAX_SLICES - 1));
      const rest = items.filter((it) => !keep.has(it));
      items = items.filter((it) => keep.has(it));
      const v = rest.reduce((a, b) => a + b.v, 0);
      items.push({ name: t('Others ({0})', num(rest.length)), v, raw: null, rest: true });
    }
    return { kind: 'donut', items, total, cName: name(ci), vName: name(vi) };
  }

  /** 1, 2, 2,5 ou 5 vezes uma potência de 10, o primeiro que não é menor que `step`. */
  function niceStep(step) {
    const p = Math.pow(10, Math.floor(Math.log10(step)));
    for (const k of [1, 2, 2.5, 5, 10]) if (k * p >= step * (1 - 1e-9)) return k * p;
    return 10 * p;
  }

  /** As faixas de um histograma: `wanted` partes iguais, ou uma quantidade boa para os dados com limites redondos. */
  function histogramBins(values, wanted) {
    const n = values.length;
    let min = Infinity, max = -Infinity, whole = true;
    for (const v of values) { if (v < min) min = v; if (v > max) max = v; if (whole && !Number.isInteger(v)) whole = false; }
    if (min === max) return [{ from: min, to: max, count: n }];
    let start = min, step, bins;
    if (wanted > 0) { bins = Math.min(200, Math.round(wanted)); step = (max - min) / bins; }
    else {
      const sorted = [...values].sort((a, b) => a - b);
      const iqr = sorted[Math.floor(n * 0.75)] - sorted[Math.floor(n * 0.25)];
      const guess = iqr > 0 ? (max - min) / ((2 * iqr) / Math.cbrt(n)) : Math.log2(n) + 1;
      step = niceStep((max - min) / Math.max(5, Math.min(40, Math.ceil(guess))));
      if (whole) step = Math.max(1, Math.ceil(step));
      start = Math.floor(min / step) * step;
      bins = Math.max(1, Math.ceil((max - start) / step + 1e-9));
      if (start + bins * step <= max) bins++; // a última faixa inclui o maior valor
    }
    const clean = (v) => Number(v.toPrecision(12));
    const out = Array.from({ length: bins }, (_, i) => ({ from: clean(start + i * step), to: clean(start + (i + 1) * step), count: 0 }));
    for (const v of values) out[Math.max(0, Math.min(bins - 1, Math.floor((v - start) / step + 1e-9)))].count++;
    if (whole && step === 1 && !(wanted > 0)) for (const b of out) b.single = true; // faixa de um inteiro só: o rótulo é ele
    return out;
  }

  function histogramModel({ config, rows, notices, at, name }) {
    const i = at('column');
    const values = rows.map((r) => numberOf(r[i])).filter((v) => v !== null);
    if (values.length === 0) return noNumbers(name(i));
    const bad = rows.filter((r) => r[i] !== null && r[i] !== undefined).length - values.length;
    if (bad > 0) notices.push(notNumbers(bad, name(i)));
    const wanted = Number(config.options && config.options.bins) || 0;
    return { kind: 'histogram', bins: histogramBins(values, wanted), n: values.length, name: name(i) };
  }

  /** O primeiro ciclo entre os nós (`['A', 'B', 'A']`), ou null: o Sankey só desenha fluxo que vai para a frente. */
  function findLoop(links) {
    const next = new Map();
    for (const l of links) { if (!next.has(l.source)) next.set(l.source, []); next.get(l.source).push(l.target); }
    const done = new Set();
    for (const first of next.keys()) {
      if (done.has(first)) continue;
      const path = [first], on = new Set(path), iter = [0];
      while (path.length > 0) {
        const node = path[path.length - 1];
        const to = (next.get(node) || [])[iter[iter.length - 1]++];
        if (to === undefined) { done.add(node); on.delete(node); path.pop(); iter.pop(); }
        else if (on.has(to)) return [...path.slice(path.indexOf(to)), to];
        else if (!done.has(to)) { path.push(to); on.add(to); iter.push(0); }
      }
    }
    return null;
  }

  /** Quantos itens tem a coluna mais cheia de um Sankey: cada um fica depois de todos que chegam nele, e os que não seguem, na última. */
  function fullest(nodes, links) {
    const level = new Map(nodes.map((n) => [n.name, 0])), waiting = new Map(nodes.map((n) => [n.name, 0])), next = new Map(nodes.map((n) => [n.name, []]));
    for (const l of links) { waiting.set(l.target, waiting.get(l.target) + 1); next.get(l.source).push(l.target); }
    const ready = nodes.map((n) => n.name).filter((n) => waiting.get(n) === 0);
    for (let i = 0; i < ready.length; i++) {
      for (const to of next.get(ready[i])) {
        level.set(to, Math.max(level.get(to), level.get(ready[i]) + 1));
        waiting.set(to, waiting.get(to) - 1);
        if (waiting.get(to) === 0) ready.push(to);
      }
    }
    const last = nodes.reduce((a, n) => Math.max(a, level.get(n.name)), 0);
    const count = new Map();
    for (const n of nodes) { const at = n.end ? last : level.get(n.name); count.set(at, (count.get(at) || 0) + 1); }
    return Math.max(...count.values());
  }

  function sankeyModel({ rows, notices, at, name }) {
    const s = at('source'), d = at('target'), v = at('value');
    let left = 0;
    const links = [];
    for (const r of rows) {
      const value = numberOf(r[v]);
      if (value === null || value <= 0) { left++; continue; }
      links.push({ source: textOf(r[s]), target: textOf(r[d]), value, raw: r[v] });
    }
    if (links.length === 0) return problem(t('Column {0} has no values greater than zero.', name(v)));
    const loop = findLoop(links);
    if (loop) return problem(t('A Sankey cannot draw a loop: {0}. Give the two ends different names in the query.', loop.join(' → ')));
    if (left > 0) notices.push(tn('{1} row without a value greater than zero was left out.', '{1} rows without a value greater than zero were left out.', left, num(left)));
    const nodes = [], known = new Map();
    const out = new Set(links.map((l) => l.source));
    const add = (n) => { if (!known.has(n)) { known.set(n, true); nodes.push({ name: n, end: !out.has(n) }); } };
    for (const l of links) add(l.source);
    for (const l of links) add(l.target);
    // a altura que cabe a coluna mais cheia: um espaço para cada nome e o resto para as barras
    const most = fullest(nodes, links);
    const need = 24 + (most - 1) * SANKEY_GAP + Math.max(180, most * 4);
    if (need > SANKEY_MAX) notices.push(t('There is no room for all {0} names: point at an item to see its name, or filter in the query.', num(most)));
    return { kind: 'sankey', nodes, links, vName: name(v), most, tall: Math.min(SANKEY_MAX, need) };
  }

  // Os mapas saem daqui com as linhas conferidas; o que depende dos contornos (que região é cada nome, se o ponto cai em terra) é de
  // media/maplogic.js, depois que renderer/mapview.mjs os carrega.
  function pointsModel({ rows, notices, at, name }) {
    const ai = at('lat'), oi = at('lon'), zi = at('size'), si = at('series'), li = at('label');
    const names = [], known = new Map(), series = [];
    let blank = 0, off = 0, offExample = '', zero = 0, noSize = 0, capped = false, total = 0;
    rows.forEach((r, row) => {
      const lat = coordOf(r[ai]), lon = coordOf(r[oi]);
      if (lat === null || lon === null) { blank++; return; }
      if (Math.abs(lat) > 90 || Math.abs(lon) > 180) { off++; if (!offExample) offExample = textOf(r[ai]) + ', ' + textOf(r[oi]); return; }
      if (lat === 0 && lon === 0) { zero++; return; }
      const z = zi < 0 ? null : numberOf(r[zi]);
      if (zi >= 0 && (z === null || z < 0)) { noSize++; return; }
      const label = si < 0 ? '' : textOf(r[si]);
      if (!known.has(label)) { known.set(label, names.length); names.push(label); series.push({ name: label, data: [] }); }
      const s = known.get(label);
      if (s >= MAX_SERIES) { capped = true; return; }
      series[s].data.push({ lat, lon, z, rawZ: zi < 0 ? null : r[zi], label: li < 0 ? '' : textOf(r[li]), row });
      total++;
    });
    const swap = t('Latitude and longitude look swapped: exchange the two columns.');
    // longitude no lugar da latitude: passa de 90
    const flipped = rows.filter((r) => { const lat = coordOf(r[ai]), lon = coordOf(r[oi]); return lat !== null && lon !== null && Math.abs(lat) > 90 && Math.abs(lat) <= 180 && Math.abs(lon) <= 90; }).length;
    if (flipped > 0 && flipped >= (off + total) / 2) return problem(swap);
    if (total === 0) return problem(off > 0 ? t('No row has valid coordinates: latitude goes from -90 to 90 and longitude from -180 to 180 ({0}).', offExample) : t('No row has coordinates in the chosen columns.'));
    if (blank > 0) notices.push(tn('{1} row without coordinates was left out.', '{1} rows without coordinates were left out.', blank, num(blank)));
    if (off > 0) notices.push(tn('{1} row with coordinates off the map ({2}) was left out.', '{1} rows with coordinates off the map ({2}) were left out.', off, num(off), offExample));
    if (zero > 0) notices.push(tn('{1} row at 0, 0 (usually a missing position) was left out.', '{1} rows at 0, 0 (usually a missing position) were left out.', zero, num(zero)));
    if (noSize > 0) notices.push(tn('{1} row without a positive number in {2} was left out.', '{1} rows without a positive number in {2} were left out.', noSize, num(noSize), name(zi)));
    if (capped) notices.push(t('Showing the first {0} of {1} legend values. Filter them in the query.', num(MAX_SERIES), num(names.length)));
    const maxSize = zi < 0 ? 0 : series.reduce((a, s) => s.data.reduce((b, d) => Math.max(b, d.z), a), 0);
    return { kind: 'points', tall: MAP_TALL, series: series.slice(0, MAX_SERIES), total, split: si >= 0, zName: zi < 0 ? '' : name(zi), labelName: li < 0 ? '' : name(li), maxSize };
  }

  function regionsModel({ config, rows, notices, at, name }) {
    const ri = at('region'), si = at('state'), vi = at('value');
    const bad = rows.filter((r) => r[vi] !== null && r[vi] !== undefined && numberOf(r[vi]) === null).length;
    if (rows.every((r) => numberOf(r[vi]) === null)) return noNumbers(name(vi));
    if (bad > 0) notices.push(notNumbers(bad, name(vi)));
    const place = (v) => (v === null || v === undefined || String(v).trim() === '' ? null : textOf(v));
    return {
      kind: 'regions', tall: MAP_TALL, level: (config.options && config.options.level) || '', split: si >= 0, rName: name(ri), vName: name(vi),
      rows: rows.map((r) => ({ name: place(r[ri]), state: si < 0 ? null : place(r[si]), v: numberOf(r[vi]), raw: r[vi] === undefined ? null : r[vi] })),
    };
  }

  /** O raio de um ponto do mapa: a ÁREA acompanha o valor. */
  const pointRadius = (model, z) => (model.zName ? 3 + 15 * Math.sqrt(model.maxSize > 0 ? z / model.maxSize : 0) : model.total > 2000 ? 3.5 : 5);

  // ---- opção do ECharts ---------------------------------------------------------------------------------------------------------
  /**
   * `theme`: `{ dark, ink, muted, grid, axis, surface, panel, font, fontSize }` (cores já resolvidas). `env.tip({ title, rows, more })`
   * monta o balão (rows: `{ color?, name, value }`); `env.width` ajusta o que não cabe; `env.animate` desliga as transições.
   */
  function buildOption(model, config, theme, env) {
    const fmt = formatOf(config.options);
    const text = { color: theme.ink, fontFamily: theme.font, fontSize: theme.fontSize };
    const base = {
      animation: env.animate !== false, animationDuration: 250, animationDurationUpdate: 200, useUTC: true, backgroundColor: 'transparent', textStyle: text,
      tooltip: {
        confine: true, backgroundColor: theme.panel, borderColor: theme.axis, borderWidth: 1, padding: [6, 10], textStyle: text, transitionDuration: 0,
        extraCssText: 'box-shadow:0 2px 8px rgba(0,0,0,.25);max-width:360px;white-space:normal',
      },
    };
    const opts = config.options || {};
    return { xy: xyOption, scatter: scatterOption, donut: donutOption, histogram: histogramOption, sankey: sankeyOption }[model.kind]({ model, base, text, fmt, theme, env, opts });
  }

  const legendOf = (theme, text, series, icon) => ({
    show: series.length > 1, type: 'scroll', top: 4, left: 8, right: 8, ...(icon ? { icon } : {}), itemWidth: icon === 'roundRect' ? 12 : 18, itemHeight: 10, itemGap: 14, data: series.map((s) => s.name),
    textStyle: { ...text, overflow: 'truncate', width: 180 }, inactiveColor: theme.axis, pageTextStyle: { color: theme.muted }, pageIconColor: theme.ink, pageIconInactiveColor: theme.axis, pageIconSize: 10,
  });
  const gridOf = (legend, zoom) => ({ left: 12, right: 20, top: legend ? 34 : 12, bottom: zoom ? 34 : 10, outerBoundsMode: 'same', outerBoundsContain: 'all' });
  const valueAxis = (theme, text, name, format, over, right) => ({
    type: 'value', name, nameLocation: 'end', nameTextStyle: { ...text, color: theme.muted, align: right ? 'right' : 'left', padding: right ? [0, -4, 0, 0] : [0, 0, 0, -4] }, nameGap: 12,
    axisLine: { show: false }, axisTick: { show: false }, splitLine: { lineStyle: { color: theme.grid, width: 1 } },
    axisLabel: { ...text, color: theme.muted, formatter: format, hideOverlap: true }, ...over,
  });
  const baseAxis = (theme, text, name, over) => ({
    name, nameLocation: 'middle', nameGap: 28, nameTextStyle: { ...text, color: theme.muted },
    axisLine: { show: true, onZero: true, lineStyle: { color: theme.axis } }, splitLine: { show: false }, ...over, axisTick: { ...(over && over.axisTick), show: false },
    axisLabel: { ...text, color: theme.muted, hideOverlap: true, ...(over && over.axisLabel) },
  });
  const zoomOf = (theme, text, axisKey, slider, vertical) => [
    // `zoomLock`: arrastar move o trecho à vista, mas a roda não é do ECharts (ele prende a rolagem da página até quando não dá zoom);
    // Ctrl+roda é tratado em chartview.mjs, com `wheelZoom`
    { type: 'inside', [axisKey]: 0, zoomLock: true, moveOnMouseMove: true, moveOnMouseWheel: false, filterMode: 'none' },
    ...(slider ? [{
      type: 'slider', [axisKey]: 0, filterMode: 'none', brushSelect: false, showDetail: false, ...(vertical ? { width: 14, right: 4 } : { height: 14, bottom: 8 }),
      borderColor: 'transparent', backgroundColor: theme.grid, fillerColor: theme.dark ? 'rgba(255,255,255,.14)' : 'rgba(0,0,0,.12)', dataBackground: { lineStyle: { opacity: 0 }, areaStyle: { opacity: 0 } }, selectedDataBackground: { lineStyle: { opacity: 0 }, areaStyle: { opacity: 0 } },
      handleStyle: { color: theme.muted, borderColor: theme.muted }, moveHandleSize: 0, textStyle: { color: theme.muted },
    }] : []),
  ];
  /**
   * Ctrl+roda: o novo trecho (em %) de cada `dataZoom` do tipo `inside`, com o ponto sob o mouse parado. `at` = posição do mouse no
   * gráfico, de 0 a 1; `up`: o eixo vertical cresce para cima (dispersão) em vez de para baixo (barras horizontais).
   */
  function wheelZoom(zooms, at, zoomIn, up) {
    const factor = zoomIn ? 0.8 : 1.25;
    return zooms.flatMap((z, i) => {
      if (z.type !== 'inside') return [];
      const p = z.yAxisIndex !== undefined && z.yAxisIndex !== null ? (up ? 1 - at.y : at.y) : at.x;
      const start = z.start || 0, end = z.end === undefined ? 100 : z.end;
      const fixed = start + (end - start) * Math.max(0, Math.min(1, p));
      const next = { dataZoomIndex: i, start: Math.max(0, fixed - (fixed - start) * factor), end: Math.min(100, fixed + (end - fixed) * factor) };
      return next.end - next.start < 0.1 ? [] : [next];
    });
  }
  const capRows = (rows) => (rows.length > TIP_ROWS ? { rows: rows.slice(0, TIP_ROWS), more: tn('{0} more', '{0} more', rows.length - TIP_ROWS) } : { rows });
  /** A escala não precisa começar no zero quando os valores variam pouco perto do tamanho deles (linha e dispersão; barra sempre começa). */
  const tight = (values) => {
    let min = Infinity, max = -Infinity;
    for (const v of values) if (v !== null) { if (v < min) min = v; if (v > max) max = v; }
    return min > 0 ? max - min < 0.3 * max : max < 0 ? max - min < 0.3 * -min : false;
  };

  const scaleOf = (model, env) => (model.axis === 'time' ? { nameGap: 42, ...timeAxis(model.span[0], model.span[1], env.width, model.grain) } : { axisLabel: { formatter: plain } });

  function xyOption({ model, base, text, fmt, theme, env, opts }) {
    const bar = model.type === 'bar', flat = bar && !!opts.horizontal, stacked = bar && !!opts.stacked && model.series.length > 1;
    const cat = model.axis === 'category';
    const n = cat ? model.categories.length : model.series.reduce((a, s) => Math.max(a, s.data.length), 0);
    const zoom = n > ZOOM_FROM;
    const legend = legendOf(theme, text, model.series, bar ? 'roundRect' : undefined);
    const dual = !!model.dual, onRight = new Set(model.series.filter((s) => s.right).map((s) => s.name));
    if (dual) legend.formatter = (name) => (onRight.has(name) ? t('{0} (right)', name) : name);
    const crowded = n * (stacked ? 1 : model.series.length) > 120;
    const x = cat
      ? baseAxis(theme, text, flat ? '' : model.xName, { type: 'category', data: model.categories, inverse: flat, axisLabel: { width: flat ? Math.max(80, Math.min(200, (env.width || 800) * 0.25)) : 140, overflow: 'truncate' } })
      : baseAxis(theme, text, model.xName, { type: model.axis === 'time' ? 'time' : 'value', scale: true, ...scaleOf(model, env) });
    const valuesOn = (right) => model.series.filter((s) => !!s.right === right).flatMap((s) => s.data.map((d) => (d ? d.v : null)));
    const values = valuesOn(false);
    if (stacked) values.push(...model.categories.map((_, i) => model.series.reduce((a, s) => a + Math.abs((s.data[i] && s.data[i].v) || 0), 0)));
    // com dois eixos, o nome de cada um leva a cor da linha dele (se for uma só): diz em qual ler cada linha
    const named = (name, right) => {
      const own = model.series.map((s, i) => ({ s, i })).filter(({ s }) => !!s.right === right);
      if (!dual || name === '' || own.length !== 1 || /[{}|]/.test(name)) return { name };
      return { name: right ? name + ' {k|━}' : '{k|━} ' + name, rich: { k: { color: colorAt(theme, own[0].i), fontWeight: 700 } } };
    };
    const axisOn = (right, title, format, over) => {
      const { name, rich } = named(title, right);
      const axis = valueAxis(theme, text, name, format, over, right);
      return rich ? { ...axis, nameTextStyle: { ...axis.nameTextStyle, rich } } : axis;
    };
    const y = axisOn(false, model.yName, fmt.axis(values), { scale: !bar && tight(values), ...(flat ? { nameLocation: 'middle', nameGap: 28, nameTextStyle: { ...text, color: theme.muted } } : {}) });
    // o eixo secundário tem o formato dele: a unidade costuma ser outra
    const fmt2 = dual ? formatOf({ prefix: opts.prefix2, suffix: opts.suffix2, decimals: opts.decimals2 }) : fmt;
    const formatFor = (name) => (onRight.has(name) ? fmt2 : fmt);
    const others = dual ? valuesOn(true) : [];
    // só o eixo da esquerda risca o fundo, e as marcas do outro caem nas mesmas linhas
    const y2 = dual && axisOn(true, model.y2Name, fmt2.axis(others), { position: 'right', scale: tight(others), alignTicks: true, splitLine: { show: false } });
    const label = { show: !!opts.labels, color: theme.ink, fontFamily: theme.font, fontSize: theme.fontSize - 1, formatter: (p) => (p.data && p.data.v !== null && p.data.v !== undefined ? formatFor(p.seriesName).full(p.data.v, p.data.raw) : '') };
    const item = (d) => {
      if (!d || d.v === null) return { value: d && !cat ? [d.x, '-'] : '-', v: null, raw: d ? d.raw : null, label: undefined };
      const neg = bar && !stacked && d.v < 0 && !crowded;
      return { value: cat ? d.v : [d.x, d.v], v: d.v, raw: d.raw, at: d.label, ...(neg ? { itemStyle: { borderRadius: flat ? [4, 0, 0, 4] : [0, 0, 4, 4] }, label: { position: flat ? 'left' : 'bottom' } } : {}) };
    };
    const series = model.series.map((s, i) => {
      const color = colorAt(theme, i);
      const common = { name: s.name, data: s.data.map(item), emphasis: { focus: model.series.length > 1 ? 'series' : 'none' }, labelLayout: { hideOverlap: true } };
      return bar
        ? {
            ...common, type: 'bar', barMaxWidth: 28, barGap: '10%', barCategoryGap: crowded ? '10%' : '25%', ...(stacked ? { stack: 'all' } : {}),
            itemStyle: { color, ...(crowded ? {} : stacked ? { borderColor: theme.surface, borderWidth: 1 } : { borderRadius: flat ? [0, 4, 4, 0] : [4, 4, 0, 0] }) },
            label: { ...label, position: stacked ? 'inside' : flat ? 'right' : 'top', ...(stacked ? { color: inkOn(color), textBorderColor: color, textBorderWidth: 2 } : {}) },
          }
        : {
            ...common, type: 'line', ...(s.right ? { yAxisIndex: 1 } : {}), symbol: 'circle', symbolSize: 8, showSymbol: n <= 40 || s.data.filter((d) => d && d.v !== null).length === 1, connectNulls: false, ...(n > 2000 ? { sampling: 'lttb' } : {}),
            lineStyle: { width: 2, color, cap: 'round', join: 'round' }, itemStyle: { color, borderColor: theme.surface, borderWidth: 1.5 }, label: { ...label, position: 'top' },
          };
    });
    const tip = (params) => {
      const list = (Array.isArray(params) ? params : [params]).filter((p) => p.data && p.data.v !== null);
      const first = Array.isArray(params) ? params[0] : params;
      const title = cat ? model.categories[first.dataIndex] : (list[0] && list[0].data.at) || '';
      if (list.length > TIP_ROWS) list.sort((a, b) => Math.abs(b.data.v) - Math.abs(a.data.v)); // não cabem todas: ficam as maiores
      return env.tip({ title, ...capRows(list.map((p) => ({ color: p.color, name: p.seriesName, value: formatFor(p.seriesName).full(p.data.v, p.data.raw) }))) });
    };
    return {
      ...base, legend, grid: gridOf(legend.show, zoom && !flat), ...(flat ? { xAxis: y, yAxis: x } : { xAxis: x, yAxis: y2 ? [y, y2] : y }), series,
      dataZoom: zoomOf(theme, text, flat ? 'yAxisIndex' : 'xAxisIndex', zoom, flat),
      tooltip: { ...base.tooltip, trigger: 'axis', axisPointer: { type: bar ? 'shadow' : 'line', lineStyle: { color: theme.muted, type: 'solid' }, shadowStyle: { color: theme.dark ? 'rgba(255,255,255,.06)' : 'rgba(0,0,0,.05)' }, label: { show: false } }, formatter: tip },
    };
  }

  function scatterOption({ model, base, text, fmt, theme, env }) {
    const legend = legendOf(theme, text, model.series);
    const size = (z) => 6 + 24 * Math.sqrt(model.maxSize > 0 ? z / model.maxSize : 0); // a ÁREA acompanha o valor
    const big = model.total > 3000 && !model.zName;
    const tip = (p) => {
      const d = p.data;
      const rows = [{ name: model.xName, value: textOf(d.rawX) }, { name: model.yName, value: fmt.full(d.value[1], d.rawY) }];
      if (model.zName) rows.push({ name: model.zName, value: fmt.full(d.z, d.rawZ) });
      if (model.split) rows[0].color = p.color;
      return env.tip({ title: model.split ? p.seriesName : '', rows });
    };
    const ys = model.series.flatMap((s) => s.data.map((d) => d.y));
    return {
      ...base, legend, grid: gridOf(legend.show, false),
      xAxis: baseAxis(theme, text, model.xName, { type: model.axis === 'time' ? 'time' : 'value', scale: true, splitLine: { show: true, lineStyle: { color: theme.grid } }, ...scaleOf(model, env) }),
      yAxis: valueAxis(theme, text, model.yName, fmt.axis(ys), { scale: tight(ys) }),
      dataZoom: [...zoomOf(theme, text, 'xAxisIndex', false), ...zoomOf(theme, text, 'yAxisIndex', false)],
      series: model.series.map((s, i) => ({
        name: s.name, type: 'scatter', symbol: SYMBOLS[i % SYMBOLS.length], ...(big ? { large: true, symbolSize: 5 } : { symbolSize: model.zName ? (v, p) => size(p.data.z) : 10 }),
        data: s.data.map((d) => ({ value: [d.x, d.y], z: d.z, rawX: d.rawX, rawY: d.rawY, rawZ: d.rawZ })),
        itemStyle: { color: colorAt(theme, i), opacity: model.zName || model.total > 300 ? 0.7 : 0.9, borderColor: theme.surface, borderWidth: big ? 0 : 1 }, emphasis: { focus: model.split ? 'series' : 'none' },
      })),
      tooltip: { ...base.tooltip, trigger: 'item', formatter: tip },
    };
  }

  function donutOption({ model, base, text, fmt, theme, env }) {
    const w = env.width || 800, h = env.height || 320;
    const wide = w >= 400; // cabe a legenda ao lado; senão, em cima
    const room = 58; // para a porcentagem, fora da rosca
    const outer = Math.max(30, Math.min(h * 0.4, wide ? w * 0.34 - room : Math.min(w / 2 - room, (h - 60) / 2 - 24)));
    const cx = wide ? Math.max(outer + room, w * 0.36) : w / 2, cy = wide ? h / 2 : 36 + (h - 36) / 2;
    const share = (v) => num(v / model.total, { style: 'percent', maximumFractionDigits: 1 });
    const rawTotal = model.items.reduce((a, it) => Math.max(a, fraction(it.raw) || 0), 0);
    const total = fmt.full(model.total, rawTotal > 0 ? model.total.toFixed(rawTotal) : null);
    return {
      ...base,
      legend: { ...legendOf(theme, text, model.items), ...(wide ? { orient: 'vertical', left: cx + outer + room + 12, right: 8, top: 'middle' } : {}), icon: 'roundRect', itemHeight: 10 },
      title: {
        text: total, subtext: model.vName, left: cx, top: cy - 22, textAlign: 'center', itemGap: 2, triggerEvent: false,
        textStyle: { ...text, fontSize: outer < 90 ? 14 : 20, fontWeight: 600, overflow: 'truncate', width: outer * 1.2 }, subtextStyle: { ...text, color: theme.muted, overflow: 'truncate', width: outer * 1.1 },
      },
      series: [{
        type: 'pie', radius: [outer * 0.68, outer], center: [cx, cy], avoidLabelOverlap: true, itemStyle: { borderColor: theme.surface, borderWidth: 2, borderRadius: 3 },
        label: { ...text, color: theme.ink, formatter: (p) => share(p.data.value) }, labelLine: { length: 8, length2: 6, lineStyle: { color: theme.axis } }, minShowLabelAngle: 6,
        data: model.items.map((it, i) => ({ name: it.name, value: it.v, raw: it.raw, itemStyle: { color: it.rest ? REST : colorAt(theme, i) } })), emphasis: { scaleSize: 4 },
      }],
      tooltip: { ...base.tooltip, trigger: 'item', formatter: (p) => env.tip({ title: p.name, rows: [{ color: p.color, name: model.vName, value: fmt.full(p.data.value, p.data.raw) }, { name: t('Share'), value: share(p.data.value) }] }) },
    };
  }

  const binLabel = (b, f) => (b.single || b.from === b.to ? f(b.from) : f(b.from) + ' – ' + f(b.to));

  function histogramOption({ model, base, text, fmt, theme, env }) {
    const count = (v) => num(v);
    return {
      ...base, legend: { show: false }, grid: gridOf(false, false),
      xAxis: baseAxis(theme, text, model.name, { type: 'category', data: model.bins.map((b) => binLabel(b, fmt.axis([model.bins[0].from, model.bins[model.bins.length - 1].to]))) }),
      yAxis: valueAxis(theme, text, t('Rows'), count, { minInterval: 1 }),
      series: [{ type: 'bar', barCategoryGap: model.bins.length > 60 ? '0%' : '4%', itemStyle: { color: colorAt(theme, 0), borderRadius: model.bins.length > 60 ? 0 : [2, 2, 0, 0] }, data: model.bins.map((b) => b.count) }],
      tooltip: {
        ...base.tooltip, trigger: 'axis', axisPointer: { type: 'shadow', shadowStyle: { color: theme.dark ? 'rgba(255,255,255,.06)' : 'rgba(0,0,0,.05)' }, label: { show: false } },
        formatter: (ps) => {
          const b = model.bins[(Array.isArray(ps) ? ps[0] : ps).dataIndex];
          return env.tip({ title: binLabel(b, (v) => fmt.full(v)), rows: [{ color: colorAt(theme, 0), name: t('Rows'), value: num(b.count) }, { name: t('Share'), value: num(b.count / model.n, { style: 'percent', maximumFractionDigits: 1 }) }] });
        },
      },
    };
  }

  function sankeyOption({ model, base, text, fmt, theme, env }) {
    // numa altura menor que a pedida (a pessoa pode escolher) o espaço encolhe: os itens cabem sempre, e os nomes que se atropelam somem
    const gap = Math.min(SANKEY_GAP, (((env.height || model.tall) - 24) * 0.75) / Math.max(1, model.most - 1));
    return {
      ...base, legend: { show: false },
      series: [{
        type: 'sankey', left: 12, right: 12, top: 12, bottom: 12, nodeWidth: 12, nodeGap: Math.max(0, gap), draggable: false, layoutIterations: 64, emphasis: { focus: 'adjacency' }, labelLayout: { hideOverlap: true },
        lineStyle: { color: 'source', opacity: theme.dark ? 0.35 : 0.3, curveness: 0.5 }, label: { ...text, color: theme.ink, textBorderColor: theme.surface, textBorderWidth: 3 }, // o contorno separa o nome dos fluxos que passam por ele
        data: model.nodes.map((n, i) => ({ name: n.name, itemStyle: { color: colorAt(theme, i), borderColor: colorAt(theme, i), borderWidth: 1 }, // a borda: um valor mínimo ainda se vê
          ...(n.end ? { label: { position: 'left' } } : {}) })),
        links: model.links.map((l) => ({ source: l.source, target: l.target, value: l.value, raw: l.raw })),
      }],
      tooltip: {
        ...base.tooltip, trigger: 'item',
        formatter: (p) => env.tip(p.dataType === 'edge'
          ? { title: p.data.source + ' → ' + p.data.target, rows: [{ name: model.vName, value: fmt.full(p.data.value, p.data.raw) }] }
          : { title: p.name, rows: [{ color: p.color, name: model.vName, value: fmt.full(p.value) }] }),
      },
    };
  }

  const api = {
    TYPES, specOf, asList, numberOf, coordOf, timeOf, describeColumns, columnIndex, suggest, suggestType, suggestFields, convert, choicesFor, labelOf, formatOf, prepare, histogramBins, findLoop, timeTicks, timeAxis, wheelZoom, buildOption, colorAt, inkOn, pointRadius, capRows, newId,
    parseMeasures: Pivot.parseMeasures, measuresOf: Pivot.measuresOf, calcOf: (measure, result) => Pivot.calcOf(measure, result, tools),
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ChartLogic = api;
})(typeof window !== 'undefined' ? window : globalThis);
