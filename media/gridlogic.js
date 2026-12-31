// Lógica pura do grid (sem DOM): valida o que o usuário digita, monta as alterações pendentes e alterna a ordenação.
// Carregado pela webview (window.GridLogic) e pelos testes em Node (require).
(function (root) {
  const I18n = root.I18n || require('./i18n.js');
  const { t, num } = I18n;
  // O núcleo manda inteiros de 64 bits/decimais como texto (sem perder precisão): o alinhamento vem do TIPO da coluna.
  const NUMERIC = /^(u?(tiny|small|medium|big|huge)?int(eger)?\d*|float\d*|double|real|decimal|numeric|number|long|money|smallmoney|serial|bigserial)\b(?!\[\])/i; // "int4[]" (array) não é número
  const TEXTUAL = /char|text|string|clob|citext|^name$|enum|^set$/i;

  const isNumericType = (type) => NUMERIC.test(type || '');
  const display = (v) => (v === null ? 'NULL' : v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

  const BOOLS = { true: true, t: true, '1': true, yes: true, y: true, sim: true, s: true, false: false, f: false, '0': false, no: false, n: false, nao: false, 'não': false };

  /**
   * Interpreta o texto digitado numa célula. `col` = { family, type, nullable }; `orig` = valor atual (decide se é booleano).
   * Números ficam como TEXTO (sem perder precisão de 64 bits); o servidor recebe como número pelo tipo da coluna.
   */
  function parseInput(text, col, orig) {
    const ok = (value) => ({ ok: true, value });
    const fail = (error) => ({ ok: false, error });
    const typed = String(text).trim();
    const empty = typed === '';
    const family = col.family;
    if (typeof orig === 'boolean' || family === 'bool') {
      if (empty) return col.nullable ? ok(null) : fail(t('This column does not accept NULL.'));
      const b = BOOLS[typed.toLowerCase()];
      return b === undefined ? fail(t('Enter true or false.')) : ok(b);
    }
    if (family === 'int') {
      if (empty) return col.nullable ? ok(null) : fail(t('This column does not accept NULL.'));
      return /^[+-]?\d+$/.test(typed) ? ok(typed.replace(/^\+/, '')) : fail(t('Enter a whole number.'));
    }
    if (family === 'decimal' || family === 'float') {
      if (empty) return col.nullable ? ok(null) : fail(t('This column does not accept NULL.'));
      return /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(typed) ? ok(typed.replace(/^\+/, '')) : fail(t('Enter a number (use a dot as the decimal separator).'));
    }
    // Texto de verdade mantém o vazio como texto vazio; datas, UUID, JSON... em branco significam NULL.
    if (empty && col.nullable && !TEXTUAL.test(col.type || '')) return ok(null);
    if (empty && !col.nullable && !TEXTUAL.test(col.type || '')) return fail(t('This column does not accept NULL.'));
    return ok(String(text));
  }

  /** Mesmo valor para fins de "mudou?": 5 e "5" são iguais; objeto e seu JSON também. */
  function sameValue(a, b) {
    if (a === b) return true;
    if (a === null || b === null || a === undefined || b === undefined) return false;
    return display(a) === display(b);
  }

  /** Texto que aparece no campo ao começar a editar. */
  function editText(v) {
    return v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  }

  /** Clique no cabeçalho: sem Shift, alterna asc → desc → nada nessa coluna; com Shift, acrescenta/alterna mantendo as outras. */
  function nextSort(sort, column, additive) {
    const cur = sort.find((s) => s.column === column);
    const step = !cur ? { column, desc: false } : !cur.desc ? { column, desc: true } : null;
    if (!additive) return step ? [step] : [];
    if (!cur) return [...sort, step];
    return step ? sort.map((s) => (s.column === column ? step : s)) : sort.filter((s) => s.column !== column);
  }

  /**
   * Alterações pendentes → o que o servidor aplica. `rows` = linhas carregadas; `pend` = { edits: Map<linha, Map<coluna, valor>>,
   * inserts: Array<Array>, deletes: Set<linha> }; a chave primária sai dos valores ORIGINAIS da linha.
   */
  function buildChanges(rows, cols, pend, primaryKey) {
    const keyOf = (r) => {
      const key = {};
      for (const name of primaryKey) key[name] = rows[r][cols.findIndex((c) => c.name === name)];
      return key;
    };
    const updates = [], inserts = [], deletes = [];
    for (const r of [...pend.deletes].sort((a, b) => a - b)) deletes.push({ key: keyOf(r) });
    for (const [r, edits] of [...pend.edits].sort((a, b) => a[0] - b[0])) {
      if (pend.deletes.has(r)) continue;
      const set = {};
      for (const [c, v] of edits) set[cols[c].name] = v;
      if (Object.keys(set).length > 0) updates.push({ key: keyOf(r), set });
    }
    for (const row of pend.inserts) {
      const values = {};
      row.forEach((v, c) => {
        if (v !== undefined) values[cols[c].name] = v;
      });
      inserts.push(values);
    }
    return { updates, inserts, deletes };
  }

  const countChanges = (pend) => {
    let edits = 0;
    for (const [r, e] of pend.edits) if (!pend.deletes.has(r)) edits += e.size > 0 ? 1 : 0;
    return edits + pend.inserts.length + pend.deletes.size;
  };

  // ---- largura das colunas ------------------------------------------------------------------------------------------------
  const MIN_COL = 48;
  const MAX_COL = 2400;
  const FIT_MAX = 1000;
  /** O lugar do funil (filtro da coluna) no cabeçalho, ao lado do nome. */
  const FILTER_ROOM = 18;
  /** Largura de coluna dentro dos limites (arrastar não deixa a coluna sumir nem passar de 2400 px). */
  const clampWidth = (w) => Math.max(MIN_COL, Math.min(MAX_COL, Math.round(w)));

  /**
   * Largura que cabe o conteúdo: o maior texto das linhas (`texts`), o nome da coluna (com a marca PK e a seta de ordem) e o
   * tipo. `measure(texto, 'cell' | 'head' | 'type')` devolve a largura em pixels na fonte de cada um. `room` (opcional) é o espaço extra
   * à direita das células (a coluna de chave estrangeira reserva o lugar do ícone).
   */
  function fitWidth(col, texts, measure, room) {
    let cell = 0;
    for (const s of texts) {
      const w = measure(s.length > 400 ? s.slice(0, 400) : s, 'cell');
      if (w > cell) cell = w;
    }
    const head = Math.max(measure(col.name, 'head') + (col.pk ? 24 : 0) + 22, measure(col.type || '', 'type')) + FILTER_ROOM;
    return Math.min(FIT_MAX, clampWidth(Math.max(cell + (room || 0), head) + 18)); // 16 de margem interna + 1 de borda + 1; `room`: espaço reservado ao ícone de relacionamento
  }

  /**
   * O que o usuário escolheu na tela (larguras, ordem das colunas, ordenação e filtros das colunas) vale enquanto as colunas forem as
   * mesmas (mesmos nomes e tipos, na mesma ordem): rodar a consulta de novo ou recarregar a página da tabela mantém; outra
   * consulta recomeça no automático. `prev` = { sig, map, order, sort, filters } de antes; devolve o mesmo objeto se a assinatura bate.
   */
  function reconcileView(prev, cols) {
    const sig = cols.map((c) => c.name + '\u0000' + c.type).join('\u0001');
    return prev && prev.sig === sig ? prev : { sig, map: new Map(), order: null, sort: [], filters: new Map() };
  }
  /** Chave de uma coluna no mapa de larguras (o nome sozinho colide em `SELECT a.id, b.id`). */
  const widthKey = (index, name) => index + ':' + name;

  // ---- decimais exatos: soma/média/mín/máx sem perder precisão (inteiros de 64 bits e numeric chegam como texto) ----------------
  const DEC = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;
  const POW = [1n];
  const pow10 = (k) => {
    while (POW.length <= k) POW.push(POW[POW.length - 1] * 10n);
    return POW[k];
  };
  /** "-123.4500" → { n: -1234500n, scale: 4 } (valor = n / 10^scale); null se não for um número decimal simples. */
  function parseDecimal(text) {
    const m = DEC.exec(String(text).trim());
    if (!m) return null;
    const ip = m[2] || '', fp = m[3] || '';
    if (ip === '' && fp === '') return null;
    let scale = fp.length;
    let digits = ip + fp;
    if (m[4] !== undefined) {
      const e = parseInt(m[4], 10);
      if (Math.abs(e) > 400) return null;
      scale -= e;
      if (scale < 0) { digits += '0'.repeat(-scale); scale = 0; }
    }
    const n = BigInt(digits);
    return { n: m[1] === '-' ? -n : n, scale };
  }
  const alignDec = (a, b) => {
    const s = Math.max(a.scale, b.scale);
    return [a.n * pow10(s - a.scale), b.n * pow10(s - b.scale), s];
  };
  function compareDecimal(a, b) {
    const [x, y] = alignDec(a, b);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  /** Decimal → texto (ponto como separador), sem zeros à direita; `maxFrac` arredonda (metade para longe do zero). */
  function formatDecimal(d, maxFrac) {
    let n = d.n < 0n ? -d.n : d.n;
    let scale = d.scale;
    if (maxFrac !== undefined && scale > maxFrac) {
      const div = pow10(scale - maxFrac);
      const q = n / div;
      n = n % div * 2n >= div ? q + 1n : q;
      scale = maxFrac;
    }
    let s = n.toString();
    if (scale > 0) {
      s = s.padStart(scale + 1, '0');
      const frac = s.slice(-scale).replace(/0+$/, '');
      s = s.slice(0, -scale) + (frac ? '.' + frac : '');
    }
    return (d.n < 0n && n !== 0n ? '-' : '') + s;
  }
  /**
   * Resumo de uma seleção de células: `values` e `numericFlags` (paralelos) dizem o valor e se a coluna é numérica.
   * Só entram na soma números de verdade (tipo JS number, ou texto decimal em coluna numérica); o resto conta como "outros".
   */
  function summarize(values, numericFlags) {
    let nulls = 0, numbers = 0, others = 0;
    let sum = { n: 0n, scale: 0 }, min = null, max = null;
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (v === null || v === undefined) { nulls++; continue; }
      let d = null;
      if (typeof v === 'number') d = Number.isFinite(v) ? parseDecimal(String(v)) : null;
      else if (typeof v === 'string' && numericFlags[i]) d = parseDecimal(v);
      if (!d) { others++; continue; }
      numbers++;
      const [a, b, s] = alignDec(sum, d);
      sum = { n: a + b, scale: s };
      if (!min || compareDecimal(d, min) < 0) min = d;
      if (!max || compareDecimal(d, max) > 0) max = d;
    }
    let avg = null;
    if (numbers > 0) {
      const scale = Math.max(sum.scale, 6);
      const scaled = sum.n * pow10(scale - sum.scale);
      const cnt = BigInt(numbers);
      const abs = scaled < 0n ? -scaled : scaled;
      let q = abs / cnt;
      if (abs % cnt * 2n >= cnt) q += 1n;
      avg = formatDecimal({ n: scaled < 0n ? -q : q, scale });
    }
    return {
      cells: values.length, nulls, numbers, others,
      sum: numbers ? formatDecimal(sum) : null, avg, min: min ? formatDecimal(min) : null, max: max ? formatDecimal(max) : null,
    };
  }
  /** Número decimal para exibir em pt-BR (milhar com ponto, vírgula decimal): "1234567.5" → "1.234.567,5". */
  function groupDecimal(text) {
    const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
    if (!m) return text;
    const sample = num(1234567.5); // "1,234,567.5" in English, "1.234.567,5" in Portuguese
    return m[1] + m[2].replace(/\B(?=(\d{3})+(?!\d))/g, sample[1]) + (m[3] ? sample[sample.length - 2] + m[3] : '');
  }

  // ---- ordenar as linhas carregadas (resultado de consulta) -----------------------------------------------------------------
  const collator = typeof Intl !== 'undefined' ? new Intl.Collator(undefined, { numeric: true }) : null;
  /** Chave de comparação: número JS (cabe com folga em 15 dígitos), decimal exato (maior que isso) ou texto. */
  function sortKey(v, numericCol) {
    if (typeof v === 'number') return v;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (numericCol && typeof v === 'string') {
      const d = parseDecimal(v);
      if (d) {
        const digits = (d.n < 0n ? -d.n : d.n).toString().length;
        const n = Number(v);
        return digits <= 15 && Number.isFinite(n) ? n : d;
      }
    }
    return typeof v === 'object' ? JSON.stringify(v) : String(v);
  }
  const rank = (k) => (typeof k === 'string' ? 1 : 0);
  function compareKeys(a, b) {
    const ra = rank(a), rb = rank(b);
    if (ra !== rb) return ra - rb; // números antes de texto, se uma coluna misturar os dois
    if (ra === 1) return collator ? collator.compare(a, b) : a < b ? -1 : a > b ? 1 : 0;
    if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : a > b ? 1 : 0;
    return compareDecimal(typeof a === 'number' ? parseDecimal(String(a)) : a, typeof b === 'number' ? parseDecimal(String(b)) : b);
  }
  /**
   * Ordena sem mexer no que veio: devolve a PERMUTAÇÃO (índices das linhas originais, na ordem nova). `sort` = [{ column, desc }]
   * (várias colunas, na ordem em que foram escolhidas). Estável; NULL sempre no fim, nos dois sentidos; números comparam como
   * números (decimais exatos), texto na ordem natural ("item 2" antes de "item 10").
   */
  function sortPermutation(rows, cols, sort) {
    const specs = sort
      .map((s) => ({ i: cols.findIndex((c) => c.name === s.column), desc: !!s.desc }))
      .filter((s) => s.i >= 0)
      .map((s) => ({ ...s, numeric: !!cols[s.i].numeric }));
    const perm = rows.map((_, i) => i);
    if (specs.length === 0) return perm;
    const keys = specs.map((s) => rows.map((r) => (r[s.i] === null || r[s.i] === undefined ? null : sortKey(r[s.i], s.numeric))));
    perm.sort((x, y) => {
      for (let k = 0; k < specs.length; k++) {
        const a = keys[k][x], b = keys[k][y];
        if (a === null || b === null) {
          if (a === b) continue;
          return a === null ? 1 : -1;
        }
        const c = compareKeys(a, b);
        if (c !== 0) return specs[k].desc ? -c : c;
      }
      return x - y;
    });
    return perm;
  }

  // ---- filtro por coluna (o funil do cabeçalho) -----------------------------------------------------------------------------
  // Um filtro é { q, only, set }. Aberto de novo, tudo vem marcado: passam os valores que casam com o texto `q`, menos os desmarcados
  // (`set`). Depois de "Limpar" (`only`) passa só o que for marcado (`set`), e o texto apenas procura na lista, então dá para juntar
  // valores de buscas diferentes. Nada marcado = sem filtro. A chave de um valor é o texto que a célula mostra; a de NULL é null.
  const newFilter = () => ({ q: '', only: false, set: new Set() });
  const isFiltering = (f) => !!f && (f.only ? f.set.size > 0 : f.q !== '' || f.set.size > 0);
  const isTicked = (f, key) => f.set.has(key) === f.only;
  const valueKey = (v) => (v === null || v === undefined ? null : display(v));
  const unaccent = (s) => (/[^\x00-\x7f]/.test(s) ? s.normalize('NFD').replace(/[\u0300-\u036f]/g, '') : s);
  /**
   * Texto digitado → teste de um valor (a chave dele). Vale como expressão regular e também ao pé da letra ("R$ 10", "C++" e "(11)"
   * acham o que está escrito), sem diferenciar maiúsculas; sem acento no texto, acha com e sem ("sao" → "São"). NULL só aparece se
   * o texto inteiro o descrever ("null", ".*"): procurar "n" não traz as linhas sem valor.
   */
  function valueSearch(q) {
    if (q === '') return () => true;
    let re = null, whole = null;
    try { re = new RegExp(q, 'i'); whole = new RegExp('^(?:' + q + ')$', 'i'); } catch { /* ainda não é uma expressão: vale o texto */ }
    const text = q.toLowerCase();
    const has = (s) => (re !== null && re.test(s)) || s.toLowerCase().includes(text);
    return (key) => {
      if (key === null) return whole !== null && whole.test('NULL');
      if (has(key)) return true;
      const plain = unaccent(key);
      return plain !== key && has(plain);
    };
  }
  /** O teste de um filtro inteiro (texto e marcas) para a chave de um valor. */
  function filterTest(f) {
    if (f.only) return f.set.size > 0 ? (key) => f.set.has(key) : () => true;
    const search = valueSearch(f.q);
    return (key) => !f.set.has(key) && search(key);
  }
  /** Marca/desmarca um valor. `listed`: as chaves na lista agora; desmarcar a última é o mesmo que "Limpar" (não esvazia a grade). */
  function toggleValue(f, key, listed) {
    const set = new Set(f.set);
    if (!set.delete(key)) set.add(key);
    if (!f.only && listed.every((k) => set.has(k))) return tickNone(f);
    return { q: f.q, only: f.only, set };
  }
  /** "Selecionar todos": sem texto, tira o filtro; com texto, passa o que casa com ele (ou soma ao que já foi marcado noutra busca). */
  function tickAll(f, listed) {
    if (f.q !== '' && f.only && f.set.size > 0) return { q: f.q, only: true, set: new Set([...f.set, ...listed]) };
    return { ...newFilter(), q: f.q };
  }
  const tickNone = (f) => ({ q: f.q, only: true, set: new Set() });
  /** O que fica guardado ao fechar a lista: null = sem filtro; com valores marcados, o texto era só a busca e não fica. */
  const settleFilter = (f) => (!isFiltering(f) ? null : f.only ? { ...f, q: '' } : f);

  /** Junta os filtros das colunas ([{ c, f }]) num teste de linha (null se nenhum filtra). O resultado de cada valor é lembrado. */
  function rowFilter(specs) {
    const tests = specs.filter((s) => isFiltering(s.f)).map(({ c, f }) => {
      const test = filterTest(f);
      const known = new Map();
      return (row) => {
        const key = valueKey(row[c]);
        if (f.only) return test(key);
        let ok = known.get(key);
        if (ok === undefined) known.set(key, (ok = test(key)));
        return ok;
      };
    });
    return tests.length === 0 ? null : (row) => tests.every((ok) => ok(row));
  }
  const PLAIN_ORDER = 20000; // acima disto, texto na ordem dos códigos: a ordem natural custaria segundos
  /** Os valores diferentes da coluna `c` nas linhas que passam em `pass` (null = todas): [{ key, n }] em ordem, NULL no fim. */
  function distinctValues(rows, c, numericCol, pass) {
    const found = new Map();
    for (const row of rows) {
      if (pass && !pass(row)) continue;
      const v = row[c];
      const key = valueKey(v);
      const seen = found.get(key);
      if (seen) seen.n++;
      else found.set(key, { key, n: 1, by: key === null ? null : sortKey(v, numericCol) });
    }
    const list = [...found.values()];
    const plain = list.length > PLAIN_ORDER;
    list.sort((a, b) => {
      if (a.by === null || b.by === null) return a.by === b.by ? 0 : a.by === null ? 1 : -1;
      if (plain && typeof a.by === 'string' && typeof b.by === 'string') return a.by < b.by ? -1 : a.by > b.by ? 1 : 0;
      return compareKeys(a.by, b.by);
    });
    return list.map(({ key, n }) => ({ key, n }));
  }

  // ---- ordem das colunas (arrastar o cabeçalho) -----------------------------------------------------------------------------
  const identityOrder = (n) => Array.from({ length: n }, (_, i) => i);
  const isIdentityOrder = (order) => order.every((c, i) => c === i);
  /** Tira o item da posição `from` e o põe ANTES da posição `to` (0..n, contada antes de tirar). Devolve uma ordem nova. */
  function moveItem(order, from, to) {
    if (from < 0 || from >= order.length) return order.slice();
    const next = order.slice();
    const [item] = next.splice(from, 1);
    next.splice(Math.max(0, Math.min(next.length, to > from ? to - 1 : to)), 0, item);
    return next;
  }
  /** Para onde vai uma coluna solta em `x` (px a partir da primeira coluna): antes da primeira cujo meio ainda está à direita. */
  function dropIndex(widths, order, x) {
    let acc = 0;
    for (let p = 0; p < order.length; p++) {
      const w = widths[order[p]];
      if (x < acc + w / 2) return p;
      acc += w;
    }
    return order.length;
  }
  /** Posição (na ordem de exibição) da coluna sob `x`; fica dentro de 0..n-1 mesmo se x passar das bordas. */
  function positionAtX(widths, order, x) {
    let acc = 0;
    for (let p = 0; p < order.length; p++) {
      acc += widths[order[p]];
      if (x < acc) return p;
    }
    return Math.max(0, order.length - 1);
  }
  /** Índice do caractere mais perto de `x` (px a partir do começo do texto); `measure(texto)` = largura em px. */
  function charIndexAtX(text, x, measure) {
    if (x <= 0 || text === '') return 0;
    let lo = 0, hi = text.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (measure(text.slice(0, mid)) < x) lo = mid + 1;
      else hi = mid;
    }
    if (lo === 0) return 0;
    return x - measure(text.slice(0, lo - 1)) < measure(text.slice(0, lo)) - x ? lo - 1 : lo;
  }

  // ---- buscar nas células ---------------------------------------------------------------------------------------------------
  /** Compila a busca: { test(texto) } ou { error } (expressão regular inválida) ou { test: null } (consulta vazia). */
  function compileFind(query, opts) {
    if (!query) return { test: null };
    const o = opts || {};
    if (o.regex) {
      try {
        const re = new RegExp(query, o.caseSensitive ? '' : 'i');
        return { test: (s) => re.test(s) };
      } catch (e) {
        return { error: e.message.replace(/^Invalid regular expression: /, '') };
      }
    }
    if (o.caseSensitive) return { test: (s) => s.includes(query) };
    const q = query.toLowerCase();
    return { test: (s) => s.toLowerCase().includes(q) };
  }
  /** Acha as células cujo texto passa em `test`: devolve { hits: [linha * nCols + coluna], capped } na ordem de leitura da tela. */
  function findCells(nRows, order, textOf, test, limit) {
    const nCols = order.length;
    const hits = [];
    for (let r = 0; r < nRows; r++) {
      for (let p = 0; p < nCols; p++) {
        const c = order[p];
        if (test(textOf(r, c))) {
          if (hits.length >= limit) return { hits, capped: true };
          hits.push(r * nCols + c);
        }
      }
    }
    return { hits, capped: false };
  }

  // ---- painel de valor (texto longo e JSON) ---------------------------------------------------------------------------------
  const VIEW_MAX = 200000;
  const COLOR_MAX = 60000;
  /** Objeto/array JSON escrito como texto? Devolve true só se for um documento JSON válido que começa com { ou [. */
  function isJsonDoc(text) {
    const s = String(text).trim();
    if (s.length < 2 || (s[0] !== '{' && s[0] !== '[')) return false;
    try {
      const j = JSON.parse(s);
      return typeof j === 'object' && j !== null;
    } catch {
      return false;
    }
  }
  /** Reindenta um JSON válido SEM reler os números (inteiros de 64 bits e decimais ficam exatamente como estão). */
  function prettyJson(src) {
    let out = '', depth = 0, inStr = false, esc = false;
    const nl = () => '\n' + '  '.repeat(depth);
    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      if (inStr) {
        out += ch;
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; out += ch; }
      else if (ch === '{' || ch === '[') {
        let j = i + 1;
        while (j < src.length && /\s/.test(src[j])) j++;
        if (src[j] === (ch === '{' ? '}' : ']')) { out += ch + src[j]; i = j; }
        else { depth++; out += ch + nl(); }
      } else if (ch === '}' || ch === ']') { depth = Math.max(0, depth - 1); out += nl() + ch; }
      else if (ch === ',') out += ',' + nl();
      else if (ch === ':') out += ': ';
      else if (!/\s/.test(ch)) out += ch;
    }
    return out;
  }
  /**
   * A linha como um objeto JSON, em pedaços (um por coluna, com a vírgula): juntos por '\n' entre '{' e '}' dão o texto. Montado à mão
   * para a ordem das colunas valer sempre (um objeto do JavaScript poria "2024" antes de "nome"); coluna repetida ganha _2, _3..., como
   * em "Copiar como JSON". DEFAULT (linha nova) vai como null.
   */
  function rowJson(names, values) {
    const used = new Set();
    return names.map((name, i) => {
      const base = name || t('column');
      let key = base;
      for (let n = 2; used.has(key.toLowerCase()); n++) key = base + '_' + n;
      used.add(key.toLowerCase());
      const v = values[i] === undefined ? null : values[i];
      return '  ' + JSON.stringify(key) + ': ' + JSON.stringify(v, null, 2).replace(/\n/g, '\n  ') + (i < names.length - 1 ? ',' : '');
    });
  }
  const jsonDoc = (parts) => (parts.length === 0 ? '{}' : ['{', ...parts, '}'].join('\n'));

  const TOKEN = /("(?:\\.|[^"\\])*")(\s*:)?|(true|false)|(null)|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|(\s+|[{}\[\],:]|[^\s])/g;
  /** Pedaços para colorir um JSON: [tipo, texto] com tipo = key | str | num | bool | null | p (pontuação). */
  function jsonTokens(text) {
    const out = [];
    TOKEN.lastIndex = 0;
    let m;
    while ((m = TOKEN.exec(text))) {
      if (m[1] !== undefined) {
        if (m[2]) { out.push(['key', m[1]]); out.push(['p', m[2]]); } else out.push(['str', m[1]]);
      } else if (m[3] !== undefined) out.push(['bool', m[3]]);
      else if (m[4] !== undefined) out.push(['null', m[4]]);
      else if (m[5] !== undefined) out.push(['num', m[5]]);
      else out.push(['p', m[6]]);
    }
    return out;
  }
  const utf8Length = (s) => {
    let n = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      n += c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c <= 0xdbff ? (i++, 4) : 3;
    }
    return n;
  };
  /**
   * O que o painel mostra de um valor: kind = null | default | json (objeto/array do driver) | jsontext (texto que é um documento
   * JSON) | text | scalar. `shown` é o texto formatado (cortado em 200 mil caracteres, com `truncated`), `raw` o valor como está.
   */
  function describeValue(v) {
    if (v === null) return { kind: 'null', raw: '', shown: 'NULL', length: 0, lines: 0, bytes: 0, truncated: false, colorize: false };
    if (v === undefined) return { kind: 'default', raw: '', shown: 'DEFAULT', length: 0, lines: 0, bytes: 0, truncated: false, colorize: false };
    let kind, raw, text;
    if (typeof v === 'object') {
      kind = 'json';
      raw = JSON.stringify(v);
      text = JSON.stringify(v, null, 2);
    } else {
      raw = String(v);
      text = raw;
      kind = typeof v === 'string' ? 'text' : 'scalar';
      if (kind === 'text' && isJsonDoc(raw)) { kind = 'jsontext'; text = prettyJson(raw.trim()); }
    }
    const truncated = text.length > VIEW_MAX;
    const shown = truncated ? text.slice(0, VIEW_MAX) : text;
    return { kind, raw, shown, length: raw.length, lines: raw.split('\n').length, bytes: utf8Length(raw), truncated, colorize: (kind === 'json' || kind === 'jsontext') && shown.length <= COLOR_MAX };
  }

  // ---- "Copiar como" / "Exportar": os formatos e os recortes do menu (os ids são os de src/core/rowFormats.ts; um teste confere) ----
  const COPY_FORMATS = [
    ['tsv', t('Text, without headers')], ['tsvHeaders', t('Text, with headers')], ['commaList', t('Comma-separated list')], ['csv', 'CSV'],
    ['json', 'JSON'], ['jsonCompact', t('Compact JSON')], ['markdown', 'Markdown'], ['html', 'HTML'], ['htmlStyled', t('Styled HTML')],
    ['xml', 'XML'], ['sqlInsert', 'SQL INSERT'], ['sqlIn', 'SQL IN'],
  ];
  const EXPORT_FORMATS = [
    ['csv', 'CSV'], ['xlsx', 'Excel'], ['parquet', 'Parquet'], ['json', 'JSON'], ['jsonCompact', t('Compact JSON')], ['markdown', 'Markdown'],
    ['html', 'HTML'], ['htmlStyled', t('Styled HTML')], ['xml', 'XML'], ['sqlInsert', 'SQL INSERT'], ['sqlIn', 'SQL IN'],
  ];
  /** Limites de linhas oferecidos no botão "Limite" (além do valor atual, de "Outro valor…" e de "Todas"). */
  const LIMIT_PRESETS = [100, 200, 500, 1000, 5000, 10000, 50000];
  /** Os predefinidos com o valor atual no lugar certo (um limite digitado, como 300, aparece marcado entre os outros). */
  const limitChoices = (current) => (current && LIMIT_PRESETS.indexOf(current) < 0 ? LIMIT_PRESETS.concat([current]).sort((a, b) => a - b) : LIMIT_PRESETS.slice());
  /** Recortes: as células marcadas, as linhas inteiras onde há células marcadas, ou tudo o que está carregado. */
  const SCOPES = ['cells', 'rows', 'all'];

  /**
   * A condição de seguir uma chave estrangeira, só para MOSTRAR (dica do ícone, título do painel): `id = 4`, `a = 1 and b = 'x'`.
   * `numeric[i]` diz que a coluna i é numérica (inteiros de 64 bits chegam como texto e não levam aspas).
   */
  function fkCondition(refColumns, values, numeric) {
    return refColumns.map((name, i) => {
      const v = values[i];
      if (v === null || v === undefined) return name + ' is null';
      const text = typeof v === 'object' ? JSON.stringify(v) : String(v);
      const bare = typeof v === 'number' || typeof v === 'boolean' || (!!(numeric && numeric[i]) && /^-?\d+(\.\d+)?$/.test(text));
      return name + ' = ' + (bare ? text : "'" + text.replace(/'/g, "''") + "'");
    }).join(' and ');
  }
  const fkQuery = (table, refColumns, values, numeric) => 'select * from ' + table + ' where ' + fkCondition(refColumns, values, numeric);

  /** A dica do ícone de relacionamento: a consulta equivalente e o que o clique faz (`open`: o painel dele está aberto e o clique fecha). */
  const fkTip = (fk, values, numeric, open) => {
    const q = fkQuery(fk.refTable, fk.refColumns, values, numeric);
    return open ? t('Relationship: {0}\nClick to close the record panel', q) : t('Relationship: {0}\nClick to peek at the record', q);
  };

  /**
   * A lista de valores permitidos ao editar uma célula (ENUM, CHECK em lista). `options`: [{ value, label }] (value null = NULL);
   * `text`: o que está no editor; `typed`: a pessoa já digitou algo. Antes de digitar a lista mostra tudo e destaca o valor atual
   * (`current`); digitando, filtra por "contém" sem diferenciar maiúsculas e destaca o igual, senão o primeiro que começa com o
   * texto, senão o primeiro (Enter escolhe o destacado). Campo vazio: tudo, sem destaque (Enter grava o que foi digitado).
   * Devolve `{ shown: [índices em options], hi: posição em shown ou -1 }`.
   */
  function pickOptions(options, text, typed, current) {
    const all = options.map((_, i) => i);
    if (!typed) {
      const has = current !== null && current !== undefined;
      let hi = options.findIndex((o) => (o.value === null ? current === null : has && String(current) === o.value));
      if (hi < 0 && has) hi = options.findIndex((o) => o.value !== null && o.value.toLowerCase() === String(current).toLowerCase());
      return { shown: all, hi };
    }
    const q = String(text === null || text === undefined ? '' : text).trim().toLowerCase();
    if (q === '') return { shown: all, hi: -1 };
    const shown = all.filter((i) => options[i].label.toLowerCase().includes(q));
    let hi = shown.findIndex((i) => options[i].label.toLowerCase() === q);
    if (hi < 0) hi = shown.findIndex((i) => options[i].label.toLowerCase().startsWith(q));
    if (hi < 0 && shown.length > 0) hi = 0;
    return { shown, hi };
  }

  const api = {
    fkCondition, fkQuery, fkTip, pickOptions,
    COPY_FORMATS, EXPORT_FORMATS, SCOPES, LIMIT_PRESETS, limitChoices,
    MIN_COL, MAX_COL, FIT_MAX, clampWidth, fitWidth, reconcileView, widthKey,
    parseDecimal, compareDecimal, formatDecimal, summarize, groupDecimal, sortPermutation, identityOrder, isIdentityOrder, moveItem, dropIndex, positionAtX, charIndexAtX,
    newFilter, isFiltering, isTicked, valueKey, valueSearch, filterTest, toggleValue, tickAll, tickNone, settleFilter, rowFilter, distinctValues, FILTER_ROOM,
    compileFind, findCells, isJsonDoc, prettyJson, rowJson, jsonDoc, jsonTokens, describeValue, VIEW_MAX, COLOR_MAX, NUMERIC, isNumericType, display, parseInput, sameValue, editText, nextSort, buildChanges, countChanges };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.GridLogic = api;
})(typeof window !== 'undefined' ? window : globalThis);
