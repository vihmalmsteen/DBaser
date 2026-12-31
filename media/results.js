// Grid de resultados e de dados de tabela. Sem dependências: renderiza só as linhas visíveis (virtualização), então
// 10 mil+ linhas não pesam. No modo "tabela" (aba de dados) acrescenta filtro, ordenação e paginação no servidor,
// edição de células, inserção/exclusão de linhas e navegação por chave estrangeira. Nos dois modos: redimensionar e reordenar
// colunas, ordenar o resultado carregado, filtrar por coluna (o funil do cabeçalho), selecionar um intervalo (contagem/soma/média),
// buscar nas células e o painel de valor (a linha em campos ou em JSON, texto longo). A lógica sem DOM está em gridlogic.js. No resultado de consulta, quando a extensão manda `edit` (SELECT
// de uma tabela só com a chave primária inteira), as células se editam como na aba de dados.
//
// Montável: `DBaserGrid.mount({ container, host, ... })` desenha a grade dentro de `container` (a página inteira no painel e na aba
// de dados — ver gridpage.js —, ou um elemento dentro de um ShadowRoot no renderizador de saídas de notebook) e conversa com a
// extensão por `host`. Várias grades podem estar montadas no mesmo documento: nada vai para document.body, os ouvintes do documento
// só existem durante um arraste/menu aberto e `dispose()` tira tudo. Carregado como <script> (window.DBaserGrid) ou por
// require/bundler (module.exports), como gridlogic.js.
(function (root) {
  const I18n = root.I18n || require('./i18n.js');
  const G = root.GridLogic || require('./gridlogic.js');
  const Peeks = root.Peeks || require('./peek.js');

  /** A grade do último clique/foco: um atalho com o foco em lugar nenhum (no body) vai para ela. */
  let lastActive = null;

  /** Cria um elemento: `props` = atributos (`class`, `text`, `hidden`; o resto vira atributo) e `kids` = filhos. */
  function el(doc, tag, props, kids) {
    const e = doc.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k === 'hidden') e.hidden = true;
      else e.setAttribute(k, v === true ? '' : String(v));
    }
    if (kids) e.append(...kids);
    return e;
  }

  /**
   * O esqueleto da grade: barra de ferramentas, barra da aba de dados (filtro, páginas, botões de edição), grade, painel de valor,
   * barra da seleção, nota e menu. Os ids são os de sempre (CSS e testes); procure-os sempre a partir da raiz (`.dbgrid`).
   */
  function skeleton(doc, i18n) {
    const { t } = i18n || I18n;
    const b = (id, text, title, extra) => el(doc, 'button', Object.assign({ id, text, title }, extra));
    const sp = (id) => el(doc, 'span', { id });
    const spacer = () => el(doc, 'span', { class: 'spacer' });
    return el(doc, 'div', { class: 'dbgrid' }, [
      el(doc, 'div', { id: 'toolbar' }, [
        sp('title'), sp('stats'),
        b('limit', t('Limit: 200 ▾'), t('How many rows to fetch'), { hidden: true }),
        b('unfilter', t('Clear filters'), undefined, { hidden: true }),
        // páginas sobre as linhas já lidas (saídas de notebook: `features.page`)
        el(doc, 'span', { id: 'pager', class: 'group', hidden: true }, [
          b('pgprev', '‹', t('Previous page')), sp('pgtext'), b('pgnext', '›', t('Next page')), b('pgsize', '10 ▾', t('Rows per page')),
        ]),
        spacer(),
        b('findbtn', t('Find'), t('Find in cells (Ctrl+F)'), { hidden: true }),
        b('sidetoggle', t('Value'), t('Value panel: the whole row, long text and JSON (Alt+Enter)'), { hidden: true }),
        b('copy', t('Copy all'), undefined, { hidden: true }),
        b('export', t('Export…'), undefined, { hidden: true }),
        b('cancel', t('Cancel'), undefined, { hidden: true }),
      ]),
      el(doc, 'div', { id: 'tbar', hidden: true }, [
        el(doc, 'input', { id: 'filter', type: 'text', spellcheck: 'false', placeholder: t("Filter (WHERE condition), e.g.: id > 10 AND name LIKE 'A%' — Enter applies") }),
        b('refresh', t('Reload'), t('Reload')),
        b('prev', '◀', t('Previous page')), sp('pageinfo'), b('next', '▶', t('Next page')),
        spacer(),
        // os botões de edição: aqui na aba de dados; no resultado de consulta editável vão para a barra de ferramentas (uma linha só)
        el(doc, 'span', { id: 'editbtns', class: 'group' }, [
          b('add', t('+ Row'), t('Insert row')),
          b('del', t('Delete'), t('Delete the selected row')),
          b('save', t('Save'), t('Save the changes (Ctrl+S)'), { class: 'primary' }),
          b('discard', t('Discard'), t('Discard the pending changes')),
        ]),
      ]),
      el(doc, 'div', { id: 'main' }, [
        el(doc, 'div', { id: 'gridwrap' }, [
          el(doc, 'div', { id: 'find', hidden: true }, [
            el(doc, 'input', { id: 'findq', type: 'text', spellcheck: 'false', placeholder: t('Find in cells'), 'aria-label': t('Find in cells') }),
            b('findcase', 'Aa', t('Match case'), { class: 'tog' }),
            b('findre', '.*', t('Regular expression'), { class: 'tog' }),
            sp('findcount'),
            b('findprev', '↑', t('Previous (Shift+Enter)')),
            b('findnext', '↓', t('Next (Enter)')),
            b('findclose', '✕', t('Close (Esc)')),
          ]),
          el(doc, 'div', { id: 'scroll', tabindex: '0' }, [el(doc, 'div', { id: 'sizer' }, [el(doc, 'div', { id: 'header' }), el(doc, 'div', { id: 'rows' })])]),
        ]),
        el(doc, 'div', { id: 'split', hidden: true }),
        el(doc, 'div', { id: 'side', hidden: true }, [
          el(doc, 'div', { id: 'sidehead' }, [sp('sidetitle'), spacer(), b('sidejson', 'JSON', t('Show the row as JSON'), { class: 'tog', 'aria-pressed': 'false' }), b('sideclose', '✕', t('Close the panel (Alt+Enter)'))]),
          el(doc, 'div', { id: 'sidefields' }, [el(doc, 'span', { id: 'sidemeta' }), el(doc, 'pre', { id: 'sidebody' })]),
          el(doc, 'textarea', { id: 'sidetext', spellcheck: 'false', hidden: true }),
          el(doc, 'div', { id: 'sidefoot' }, [
            sp('sideerr'), spacer(),
            b('sidecopy', t('Copy value')),
            b('sidecopyfmt', t('Copy formatted'), t('Copy the formatted JSON'), { hidden: true }),
            b('sideedit', t('Edit'), t('Edit the value in this panel'), { hidden: true }),
            b('sideapply', t('Apply'), t('Apply (Ctrl+Enter)'), { class: 'primary', hidden: true }),
            b('sidecancel', t('Cancel'), t('Cancel editing (Esc)'), { hidden: true }),
          ]),
        ]),
      ]),
      // o contador e o "Limpar filtros" de quem não mostra a barra de ferramentas (cartão de painel)
      el(doc, 'div', { id: 'filterbar', hidden: true }, [sp('filtercount'), b('filterclear', t('Clear filters'), undefined, { class: 'link' })]),
      el(doc, 'div', { id: 'selbar', hidden: true }),
      // a consulta está rodando: barra animada, tempo decorrido, o comando e o botão de cancelar (consultas longas)
      el(doc, 'div', { id: 'run', hidden: true }, [
        el(doc, 'div', { class: 'runbar' }, [el(doc, 'i')]),
        el(doc, 'div', { class: 'runline' }, [el(doc, 'span', { class: 'spin' }), sp('runtext'), sp('runtime'), spacer(), b('runcancel', t('Cancel'), t('Cancel the query'))]),
        el(doc, 'pre', { id: 'runsql' }),
      ]),
      el(doc, 'div', { id: 'note' }),
      // comando que não devolve tabela (INSERT, UPDATE, DELETE, DDL...): a mensagem de sucesso e, embaixo, o comando executado
      el(doc, 'div', { id: 'cmd', hidden: true }, [
        el(doc, 'div', { class: 'cmdhead' }, [sp('cmdlabel'), spacer(), b('cmdcopy', t('Copy command'), t('Copy the command that was executed'))]),
        el(doc, 'pre', { id: 'cmdtext' }),
      ]),
      el(doc, 'div', { id: 'menu', class: 'menu', hidden: true }),
    ]);
  }

  /**
   * Monta uma grade e devolve `{ dispose() }`.
   * - `container`: o elemento que a grade preenche (precisa de altura definida: a janela inteira, ou N px numa saída de notebook);
   *   pode estar dentro de um ShadowRoot.
   * - `host`: `{ post(msg), onMessage(cb) → desliga }` — as mensagens de sempre (para a extensão / da extensão).
   * - `i18n` (padrão: window.I18n), `test` (liga os ganchos `__test`), `features` ({ limit, cancel, export, copy, copyAs, find, side }:
   *   false esconde o controle; padrão: todos; `toolbar: false`: o dono esconde a barra, então o aviso dos filtros vai embaixo da grade; `page: N` liga páginas de N linhas sobre o resultado já lido, 0 = rolagem) e `onMenu(open, neededHeight)` (um menu abriu, com a altura em px a partir do topo do
   *   container de que ele precisa para caber inteiro, ou fechou).
   */
  function mount(options) {
    const { t, tn, num } = options.i18n || I18n;
    const container = options.container;
    const doc = container.ownerDocument;
    const win = doc.defaultView || root;
    const host = options.host;
    let disposed = false;
    // Gancho de teste com número (aba de dados): enquanto o comando roda, cada mensagem à extensão leva o número dele (`testReq`), para
    // a extensão saber quando terminou de tratar o que o comando pediu. Os estados (`test:state`) não entram na conta.
    let testReq = null, testReqs = 0;
    const post = (m) => {
      if (disposed) return;
      if (testReq !== null && m.type !== 'test:state') { testReqs++; host.post({ ...m, testReq }); }
      else host.post(m);
    };
    const features = Object.assign({ limit: true, cancel: true, export: true, copy: true, copyAs: true, find: true, side: true, toolbar: true }, options.features || {});
    const rootEl = skeleton(doc, options.i18n);
    container.appendChild(rootEl);
    const inst = { rootEl };
    const $ = (id) => rootEl.querySelector('#' + id);
    const ui = {
      title: $('title'), stats: $('stats'), copy: $('copy'), exp: $('export'), cancel: $('cancel'), findbtn: $('findbtn'), sidetoggle: $('sidetoggle'), limit: $('limit'), unfilter: $('unfilter'), filterbar: $('filterbar'), filtercount: $('filtercount'), filterclear: $('filterclear'),
      toolbar: $('toolbar'), main: $('main'), scroll: $('scroll'), sizer: $('sizer'), header: $('header'), rows: $('rows'), note: $('note'),
      pager: $('pager'), pgprev: $('pgprev'), pgtext: $('pgtext'), pgnext: $('pgnext'), pgsize: $('pgsize'),
      tbar: $('tbar'), filter: $('filter'), refresh: $('refresh'), prev: $('prev'), next: $('next'), pageinfo: $('pageinfo'), editbtns: $('editbtns'),
      add: $('add'), del: $('del'), save: $('save'), discard: $('discard'), menu: $('menu'), selbar: $('selbar'),
      find: $('find'), findq: $('findq'), findcase: $('findcase'), findre: $('findre'), findcount: $('findcount'),
      findprev: $('findprev'), findnext: $('findnext'), findclose: $('findclose'),
      split: $('split'), side: $('side'), sidetitle: $('sidetitle'), sidefields: $('sidefields'), sidemeta: $('sidemeta'), sidebody: $('sidebody'), sidetext: $('sidetext'),
      sideerr: $('sideerr'), sidejson: $('sidejson'), sideclose: $('sideclose'), sidecopy: $('sidecopy'), sidecopyfmt: $('sidecopyfmt'),
      sideedit: $('sideedit'), sideapply: $('sideapply'), sidecancel: $('sidecancel'),
      run: $('run'), runtext: $('runtext'), runtime: $('runtime'), runsql: $('runsql'), runcancel: $('runcancel'),
      cmd: $('cmd'), cmdlabel: $('cmdlabel'), cmdtext: $('cmdtext'), cmdcopy: $('cmdcopy'),
    };

    /** Espaço que a coluna de chave estrangeira reserva à direita da célula para o ícone de relacionamento (o ícone não cobre o valor). */
    const FK_ROOM = 18;
    const ROW_H = 24, HEAD_H = 34, RN_W = 52, BUFFER = 8, MAX_SAMPLE = 200, FIND_MAX = 50000, LINE_H = 22, EDIT_LINES = 10;
    const OPT_H = 22, PICK_ROWS = 10; // lista de valores permitidos: altura de cada opção e quantas aparecem sem rolar
    const TEST = !!options.test;
    const FILTER_PLACEHOLDER = ui.filter.placeholder; // a dica do filtro dos bancos SQL (a página começa com ela)
    const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
    /** O elemento com foco no documento ou no ShadowRoot onde a grade está. */
    const activeEl = () => container.getRootNode().activeElement;

    // Painéis que mostram o registro apontado por uma chave estrangeira (peek.js). Ancorados na linha da grade que os abriu.
    const peeks = Peeks.create({
      host: $('gridwrap'),
      post: (m) => post(m),
      clip: () => { const s = ui.scroll.getBoundingClientRect(); return { top: s.top + HEAD_H, bottom: s.bottom }; },
      changed: () => { markPeekIcons(); if (TEST) post(snapshot()); },
    });

    let mode = 'note';
    let runStart = 0, runTimer = 0; // o placeholder de execução: quando começou e o intervalo que atualiza o tempo
    let cmdFull = ''; // o comando mostrado embaixo de um resultado sem tabela, inteiro (o texto da caixa pode estar cortado)
    let cols = [], rows = [], widths = [], totalW = 0;
    let origRows = [], perm = null; // as linhas como vieram e quais (e em que ordem) estão na tela: ordenação do resultado e filtros (ou null)
    let truncatedRows = 0;
    // O que o usuário escolheu na tela (vale enquanto as colunas forem as mesmas): larguras, ordem das colunas, ordenação e filtros.
    let custom = { sig: '', map: new Map(), order: null, sort: [], filters: new Map() };
    let order = [], posArr = []; // order: posição → índice da coluna; posArr: índice da coluna → posição
    let sel = null, rng = null, selRows = new Set(), anchor = null; // sel = célula ativa (âncora); rng = outro canto do intervalo
    let tbl = null; // modo tabela: metadados enviados pela extensão
    // As chaves estrangeiras das linhas na tela ({fks, incoming}): as da tabela na aba de dados, ou as que a extensão achou para um resultado
    // de consulta de uma tabela só (`msg.relations`). null = sem ícone de relacionamento nem espiar/ir ao registro.
    let rel = null;
    // O que se edita: `tbl` na aba de dados, ou a edição do resultado de consulta (`msg.edit`: chave primária, inserir/excluir);
    // null = somente leitura. As alterações pendentes (`pend`), o editor de célula e salvar são os mesmos nos dois modos.
    let ed = null;
    let editNote = ''; // resultado de consulta que não se edita: por quê (a extensão explica; vai para a nota)
    let pend = fresh();
    let editor = null; // { r, c, input, orig, btn, pick? } — pick: a lista de valores permitidos (ENUM, CHECK em lista)
    let busy = false;
    let lastError = '';
    let lastCopy = '';
    let lastRows = null; // o último pedido de copiar/exportar linhas enviado à extensão (conferido pelos testes)
    // quantas linhas se pede: o que a extensão diz que vale (configuração) e, no resultado na tela, com o que ele foi lido
    let prefLimits = { maxRows: { rows: 200, all: false }, previewRows: { rows: 200, all: false }, allRowsLimit: 100000000 };
    let resLimit = null, lastLimitMsg = null;
    let subs = [], subTimer = 0; // menus em cascata abertos (a caixa principal é #menu) e o prazo para fechá-los

    // Páginas (saída de notebook): uma janela de `pageSize` linhas sobre as linhas na ordem da tela; os índices continuam globais
    // (seleção, edição, busca), e levar a seleção para uma linha de outra página troca a página.
    let pageSize = features.page ? Math.max(0, Number(features.page) || 0) : 0;
    let page = 0;

    function fresh() { return { edits: new Map(), inserts: [], deletes: new Set() }; }
    const setOrder = (o) => { order = o; posArr = []; o.forEach((c, p) => { posArr[c] = p; }); };

    // ---- acesso aos dados (linhas carregadas + alterações pendentes + linhas novas) ----
    const total = () => rows.length + pend.inserts.length;
    const isNew = (r) => r >= rows.length;
    const paging = () => pageSize > 0 && mode === 'grid';
    const pageCount = () => (paging() ? Math.max(1, Math.ceil(total() / pageSize)) : 1);
    const pageFirst = () => (paging() ? page * pageSize : 0);
    const pageEnd = () => (paging() ? Math.min(total(), (page + 1) * pageSize) : total());
    /** A posição vertical da linha `r` dentro da área das linhas (na página atual). */
    const rowY = (r) => (r - pageFirst()) * ROW_H;
    function getVal(r, c) {
      if (isNew(r)) return pend.inserts[r - rows.length][c];
      const e = pend.edits.get(r);
      return e && e.has(c) ? e.get(c) : rows[r][c];
    }
    const isDirty = (r, c) => (isNew(r) ? pend.inserts[r - rows.length][c] !== undefined : !!(pend.edits.get(r) && pend.edits.get(r).has(c)));
    const cellText = (v) => (v === undefined ? 'DEFAULT' : G.display(v));
    const copyText = (v) => (v === null || v === undefined ? '' : G.display(v));
    const canEdit = (r, c) => !!ed && ed.editable && cols[c].editable && !pend.deletes.has(r) && !busy;
    const colLeft = (c) => { let x = RN_W; for (const k of order) { if (k === c) break; x += widths[k]; } return x; };
    const pendingCount = () => G.countChanges(pend);
    const curSort = () => (tbl ? tbl.sort : custom.sort);

    let flashed = 0; // quantas cópias acenderam (ganchos de teste)
    let copying = null; // o recorte (linhas e posições de coluna) da última cópia: acende quando a extensão avisa que copiou
    /** `spec`: as células de onde o texto saiu (como em `scopeSpec`); sem ele a cópia não tem o que acender na tabela. */
    function copyOut(text, spec = null) {
      lastCopy = text;
      copying = spec;
      post({ type: 'copy', text });
    }
    /** Uma camada que acende e apaga sobre `parent` (a animação é da folha de estilo). */
    function flash(parent, box) {
      const mark = el(doc, 'div', { class: 'flash' });
      Object.assign(mark.style, box);
      mark.addEventListener('animationend', () => mark.remove());
      parent.append(mark);
    }
    /** A cópia foi feita: as células copiadas que estão à vista acendem e voltam ao normal (uma camada por bloco de linhas seguidas). */
    function flashCopied() {
      const spec = copying;
      copying = null;
      for (const old of rootEl.querySelectorAll('.flash')) old.remove(); // copiou de novo antes de apagar: recomeça
      if (!spec || !spec.rows.length || (mode !== 'grid' && mode !== 'table')) return;
      flashed++;
      const first = pageFirst() + Math.floor(ui.scroll.scrollTop / ROW_H);
      const last = Math.min(pageEnd() - 1, first + Math.ceil(ui.scroll.clientHeight / ROW_H));
      const end = order[spec.pos[spec.pos.length - 1]];
      const right = colLeft(end) + widths[end];
      const left = Math.max(colLeft(order[spec.pos[0]]), ui.scroll.scrollLeft + RN_W); // não cobre a coluna fixa dos números
      if (right > left) {
        const seen = spec.rows.filter((r) => r >= first && r <= last);
        for (let i = 0, from = 0; i < seen.length; i++) {
          if (seen[i + 1] === seen[i] + 1) continue;
          flash(ui.sizer, { left: left + 'px', width: right - left + 'px', top: HEAD_H + rowY(seen[from]) + 'px', height: (i - from + 1) * ROW_H + 'px' });
          from = i + 1;
        }
      }
      const field = spec.side && ui.sidefields.querySelector('.sf.cur, #sidejsondoc');
      if (field) flash(field, { inset: '0' });
    }

    function setMode(next, title) {
      mode = next;
      const data = next === 'grid' || next === 'table';
      rootEl.classList.toggle('only-note', !data);
      rootEl.classList.toggle('running', next === 'running');
      ui.title.textContent = title || '';
      ui.cancel.hidden = true; // o botão de cancelar fica no placeholder da execução (#run)
      if (next !== 'running') stopRunning();
      showCommand('');
      ui.copy.hidden = !data || !features.copy;
      ui.exp.hidden = !data || !features.export;
      ui.findbtn.hidden = !data || !features.find;
      ui.sidetoggle.hidden = !data || !features.side;
      ui.limit.hidden = !data || !features.limit;
      statsBase = null;
      setStats('', false);
      refreshLimit();
      ui.tbar.hidden = next !== 'table'; // filtro e páginas: só a aba de dados (o resultado de consulta não filtra nem pagina no servidor)
      const editRes = next === 'grid' && !!ed;
      placeEditButtons(editRes);
      ui.editbtns.hidden = !(next === 'table' || editRes);
      ui.note.className = next === 'error' ? 'error' : '';
      if (!data) { ui.stats.textContent = ''; closeFind(); closeSide(); closeFilter(true); }
      showFiltered();
    }
    /** Os botões de edição (+ Linha, Excluir, Salvar, Descartar): na barra da aba de dados, ou na barra de ferramentas no resultado editável. */
    function placeEditButtons(inToolbar) {
      if (inToolbar) { if (ui.editbtns.parentElement !== ui.toolbar) ui.toolbar.insertBefore(ui.editbtns, ui.limit.nextSibling); }
      else if (ui.editbtns.parentElement !== ui.tbar) ui.tbar.appendChild(ui.editbtns);
    }

    // ---- consulta em execução: placeholder com tempo decorrido ----
    /** "3.2 s", "42 s", "1 min 05 s". */
    function elapsedText(ms) {
      const s = Math.max(0, ms) / 1000;
      if (s < 10) return t('{0} s', s.toFixed(1));
      if (s < 60) return t('{0} s', Math.floor(s));
      return t('{0} min {1} s', Math.floor(s / 60), String(Math.floor(s % 60)).padStart(2, '0'));
    }
    function tickRunning() { ui.runtime.textContent = elapsedText(Date.now() - runStart); }
    function stopRunning() {
      clearInterval(runTimer); runTimer = 0; runStart = 0;
      ui.run.hidden = true;
    }
    /** Mostra (ou atualiza) o placeholder; `startedAt` mantém o relógio quando a extensão manda outra mensagem de "executando". */
    function showRunning(msg) {
      ui.run.hidden = false;
      if (!runStart || msg.startedAt) runStart = msg.startedAt || Date.now();
      ui.runtext.textContent = msg.of > 1 ? t('Running command {0} of {1}…', msg.step, msg.of) : t('Running…');
      ui.runsql.textContent = clipText(msg.sql, 1500);
      ui.runsql.hidden = !msg.sql;
      ui.runcancel.hidden = !features.cancel;
      tickRunning();
      if (!runTimer) runTimer = setInterval(tickRunning, 200);
      ui.note.textContent = '';
      if (TEST) post(snapshot());
    }
    /** O texto do comando cabe numa caixa: corta o que passa de `max` caracteres. */
    function clipText(text, max) {
      const s = String(text || '').trim();
      return s.length > max ? s.slice(0, max - 1) + '…' : s;
    }
    /** O comando executado, embaixo da mensagem de sucesso de um comando que não devolve tabela. Vazio esconde o bloco. */
    function showCommand(sql) {
      const text = clipText(sql, 4000);
      ui.cmd.hidden = !text;
      rootEl.classList.toggle('has-cmd', !!text);
      ui.cmdtext.textContent = text;
      ui.cmdlabel.textContent = text ? t('Command') : '';
      ui.cmdcopy.hidden = !features.copy;
      cmdFull = text ? String(sql).trim() : '';
    }

    function showNote(text, level) {
      ui.note.className = level === 'error' ? 'error' : level === 'warn' ? 'warn' : '';
      ui.note.textContent = text || '';
    }

    // ---- medidas e cabeçalho ----
    function measure() {
      widths = cols.map((c, i) => {
        const head = Math.max(c.name.length + (c.pk ? 3 : 0), c.type.length * 0.8, 4);
        let len = 0;
        const n = Math.min(origRows.length, MAX_SAMPLE); // todas as carregadas, não só as filtradas: a largura não muda ao filtrar
        for (let r = 0; r < n; r++) {
          const l = G.display(origRows[r][i]).length;
          if (l > len) len = l;
        }
        return Math.round(Math.min(Math.max(len * 7.6 + 24 + (c.fk ? FK_ROOM : 0), head * 7.6 + 24 + G.FILTER_ROOM, 64), 400));
      });
      cols.forEach((c, i) => {
        const w = custom.map.get(G.widthKey(i, c.name));
        if (w !== undefined) widths[i] = w;
      });
      totalW = RN_W + widths.reduce((a, b) => a + b, 0);
    }

    /**
     * Colunas novas: larguras, ordem, ordenação e filtros escolhidos valem se forem as mesmas colunas do resultado anterior. A lista de
     * valores de um filtro que estiver aberta continua (um painel que se atualiza sozinho não tira a lista da mão de quem escolhe).
     */
    function adoptView() {
      const next = G.reconcileView(custom, cols);
      if (next !== custom) closeFilter(true);
      custom = next;
      setOrder(custom.order && custom.order.length === cols.length ? custom.order.slice() : G.identityOrder(cols.length));
    }

    function buildHeader() {
      const frag = doc.createDocumentFragment();
      const rn = doc.createElement('div');
      rn.className = 'hcell rn';
      rn.style.width = RN_W + 'px';
      rn.style.height = HEAD_H + 'px';
      rn.title = t('Select all (Ctrl+A)');
      rn.setAttribute('role', 'button');
      rn.setAttribute('aria-label', rn.title);
      frag.appendChild(rn);
      const sort = curSort();
      for (const i of order) {
        const c = cols[i];
        const h = doc.createElement('div');
        h.className = 'hcell sortable' + (c.numeric ? ' num' : '');
        h.style.width = widths[i] + 'px';
        h.style.height = HEAD_H + 'px';
        h.dataset.c = String(i);
        h.title = t('{0} ({1}) — click to sort (Shift: several columns) · drag to move', c.name, c.type)
          + (c.values ? '\n' + t('Allowed values: {0}', clipText(c.values.join(', '), 400)) : '');
        const name = doc.createElement('span');
        name.className = 'name';
        let label = c.name;
        const k = sort.findIndex((s) => s.column === c.name);
        if (k >= 0) label += (sort[k].desc ? ' ▼' : ' ▲') + (sort.length > 1 ? k + 1 : '');
        name.textContent = label;
        if (c.pk) { const b = doc.createElement('span'); b.className = 'badge'; b.textContent = 'PK'; name.prepend(b); }
        const type = doc.createElement('span');
        type.className = 'type';
        type.textContent = c.type;
        const grip = doc.createElement('div');
        grip.className = 'rsz';
        grip.dataset.c = String(i);
        grip.title = t('Drag to resize · double-click fits to content');
        h.append(name, type, funnel(i), grip);
        frag.appendChild(h);
      }
      ui.header.replaceChildren(frag);
      paintFunnels();
      ui.header.style.width = totalW + 'px';
    }

    function updateSizer() {
      ui.sizer.style.width = totalW + 'px';
      if (paging()) page = clamp(page, 0, pageCount() - 1);
      ui.sizer.style.height = HEAD_H + (pageEnd() - pageFirst()) * ROW_H + 'px';
      updatePager();
    }

    function updatePager() {
      const on = paging() && total() > 0;
      ui.pager.hidden = !on;
      ui.pgsize.textContent = (pageSize > 0 ? num(pageSize) : t('all')) + ' \u25BE';
      if (!on) return;
      ui.pgtext.textContent = t('{0}–{1} of {2}', num(pageFirst() + 1), num(pageEnd()), num(total()));
      ui.pgprev.disabled = page === 0;
      ui.pgnext.disabled = page >= pageCount() - 1;
    }
    /** Vai para a página `p` (limitada às que existem). */
    function setPage(p) {
      const next = clamp(p, 0, pageCount() - 1);
      if (next === page) return;
      commitEditor();
      page = next;
      ui.scroll.scrollTop = 0;
      updateSizer();
      render();
      peeks.closeAll();
      if (TEST) post(snapshot());
    }
    /** Muda o tamanho da página (0 = sem páginas), mantendo à vista a linha que estava no topo. */
    function setPageSize(n) {
      const firstRow = pageFirst();
      pageSize = Math.max(0, n);
      page = pageSize > 0 ? Math.floor(firstRow / pageSize) : 0;
      ui.scroll.scrollTop = pageSize > 0 ? 0 : firstRow * ROW_H;
      updateSizer();
      render();
    }

    // ---- marcas das células: seleção, intervalo e achados da busca ----
    const MARKS = ['sel', 'inr', 'et', 'eb', 'el', 'er', 'hit', 'hitcur'];
    const hasMulti = () => !!(sel && rng && (rng.r !== sel.r || rng.c !== sel.c));
    function rect() {
      if (!sel) return null;
      const e = rng || sel;
      const pa = posArr[sel.c], pb = posArr[e.c];
      return { r1: Math.min(sel.r, e.r), r2: Math.max(sel.r, e.r), p1: Math.min(pa, pb), p2: Math.max(pa, pb), multi: hasMulti() };
    }
    function marksFor(R, r, c) {
      const out = [];
      if (sel && sel.r === r && sel.c === c) out.push('sel');
      if (R && R.multi) {
        const p = posArr[c];
        if (r >= R.r1 && r <= R.r2 && p >= R.p1 && p <= R.p2) {
          out.push('inr');
          if (r === R.r1) out.push('et');
          if (r === R.r2) out.push('eb');
          if (p === R.p1) out.push('el');
          if (p === R.p2) out.push('er');
        }
      }
      if (find.set.size > 0) {
        const k = r * cols.length + c;
        if (find.set.has(k)) out.push(k === find.curKey ? 'hitcur' : 'hit');
      }
      return out;
    }
    /** Atualiza só as classes das células já desenhadas (não recria nós: o duplo clique depende de o nó sobreviver ao 1º clique). */
    function paintMarks() {
      const R = rect();
      for (const el of ui.rows.querySelectorAll('.cell[data-r]')) {
        el.classList.remove(...MARKS);
        const m = marksFor(R, Number(el.dataset.r), Number(el.dataset.c));
        if (m.length) el.classList.add(...m);
      }
    }

    // ---- desenho das linhas visíveis ----
    function render() {
      const top = ui.scroll.scrollTop;
      const viewH = Math.max(0, ui.scroll.clientHeight - HEAD_H);
      const n = total();
      const from = pageFirst();
      const first = Math.max(from, from + Math.floor(top / ROW_H) - BUFFER);
      const last = Math.min(paging() ? pageEnd() : n, from + Math.ceil((top + viewH) / ROW_H) + BUFFER);
      ui.rows.style.top = HEAD_H + 'px';
      ui.rows.style.transform = 'translateY(' + rowY(first) + 'px)';
      ui.rows.style.width = totalW + 'px';
      const R = rect();
      const frag = doc.createDocumentFragment();
      for (let r = first; r < last; r++) {
        const row = doc.createElement('div');
        row.className = 'row' + (r % 2 === 1 ? ' alt' : '') + (isNew(r) ? ' newrow' : '') + (pend.deletes.has(r) ? ' deleted' : '') + (selRows.has(r) ? ' rsel' : '');
        row.style.height = ROW_H + 'px';
        const rn = doc.createElement('div');
        rn.className = 'cell rn';
        rn.style.width = RN_W + 'px';
        rn.style.height = ROW_H + 'px';
        rn.style.lineHeight = ROW_H + 'px';
        rn.dataset.rn = String(r);
        rn.textContent = isNew(r) ? '+' : String(r + 1);
        row.appendChild(rn);
        for (const c of order) {
          const cell = doc.createElement('div');
          const v = getVal(r, c);
          let cls = 'cell';
          if (cols[c].numeric) cls += ' num';
          if (v === null) cls += ' null';
          if (v === undefined) cls += ' dflt';
          if (ed && isDirty(r, c)) cls += ' dirty';
          if (rel && cols[c].fk) cls += v !== null && v !== undefined ? ' fkc fk' : ' fkc'; // fkc: coluna de chave estrangeira (reserva o lugar do ícone), fk: com valor
          const m = marksFor(R, r, c);
          if (m.length) cls += ' ' + m.join(' ');
          cell.className = cls;
          cell.style.width = widths[c] + 'px';
          cell.style.height = ROW_H + 'px';
          cell.style.lineHeight = ROW_H + 'px';
          cell.dataset.r = String(r);
          cell.dataset.c = String(c);
          const text = cellText(v);
          cell.textContent = text;
          if (text.length > 30) cell.title = text.length > 600 ? text.slice(0, 600) + '…' : text;
          if (rel && cols[c].fk && v !== null && v !== undefined) {
            const fi = fkAt(r, c);
            if (fi >= 0) {
              const on = peeks.isOpen(null, peekKey(r, fi));
              const b = Peeks.button(G.fkTip(rel.fks[fi], valuesOf(r, rel.fks[fi].columns), fkNumeric(fi), on), doc);
              b.dataset.key = peekKey(r, fi);
              b.dataset.fk = String(fi);
              if (on) b.classList.add('on');
              cell.appendChild(b);
            }
          }
          row.appendChild(cell);
        }
        frag.appendChild(row);
      }
      ui.rows.replaceChildren(frag);
    }

    let raf = 0;
    const scheduleRender = () => { if (!raf && !disposed) raf = win.requestAnimationFrame(() => { raf = 0; render(); peeks.place(); placePick(); placeFilter(); }); };

    function postRendered() {
      post({ type: 'rendered', mode: mode === 'table' ? 'grid' : mode, visibleRows: ui.rows.childElementCount, columns: cols.length });
      if (TEST) post(snapshot());
    }

    /** Dados novos na tela (resultado, página, edição, ordenação): quem depende deles se atualiza. */
    function dataChanged() {
      if (find.open && find.q) runFind(true);
      updateSelBar();
      refreshSide();
      pushView();
    }
    /** Avisa a extensão da ordem das colunas e das linhas na tela (o comando "Exportar resultado" não passa pela webview). */
    function pushView() { if (mode === 'grid') post({ type: 'view', view: viewInfo() }); }

    /** As linhas na tela: a ordenação do resultado de consulta (a aba de dados ordena no servidor) e os filtros das colunas. */
    function arrange() {
      page = 0; // a ordem mudou: volta à primeira página
      perm = !tbl && custom.sort.length > 0 ? G.sortPermutation(origRows, cols, custom.sort) : null;
      const pass = G.rowFilter(filtersOn());
      if (pass) perm = (perm || G.identityOrder(origRows.length)).filter((i) => pass(origRows[i]));
      rows = perm ? perm.map((i) => origRows[i]) : origRows;
    }
    /** A nota de um resultado: o corte no limite (ou "nenhuma linha", ou a mensagem do banco) e, se ele não se edita, o porquê. */
    function resultNote(res, limit = resLimit) {
      let head;
      if (res.truncated) {
        const n = num(res.rowCount);
        head = (limit && limit.all
          ? t('Result cut at {0} rows, the "all rows" ceiling (setting dbaser.allRowsLimit).', n)
          : t('Result limited to {0} rows (setting dbaser.maxRows): there are more in the database. Change the limit with the "Limit" button in the toolbar, or choose "All rows".', n))
          + (custom.sort.length ? ' ' + t('The sort applies only to these rows.') : '')
          + (filtersOn().length ? ' ' + t('The column filters apply only to these rows.') : '');
      } else head = res.rowCount === 0 ? t('No rows returned.') : res.message || '';
      return [head, editNote].filter(Boolean).join('\n');
    }
    /** A nota do que está na tela (sem avisos da extensão), começando por dizer se os filtros das colunas esconderam tudo. */
    function screenNote() {
      const none = origRows.length > 0 && rows.length === 0 ? t('No loaded row matches the column filters.') : '';
      if (tbl) return none || (origRows.length === 0 ? t('No rows.') : tbl.editable ? '' : tbl.readOnlyReason || '');
      return [none, lastRes ? resultNote(lastRes) : ''].filter(Boolean).join('\n');
    }
    const showScreenNote = () => showNote(screenNote(), lastRes && lastRes.truncated ? 'warn' : undefined);

    // ---- resultado de consulta (painel inferior, saída de notebook) ----
    let lastRes = null;
    /**
     * `msg.edit` (opcional): o resultado se edita (colunas na ordem de `result.columns`, chave primária com os nomes do resultado);
     * `msg.editNote`: por que não se edita; `msg.keepScroll` (depois de salvar): mantém a rolagem e a célula ativa; `msg.notice`/`noticeLevel`;
     * `msg.fresh`: é outra consulta, então os filtros das colunas saem mesmo que as colunas sejam iguais (esconderiam linhas dela).
     */
    function showResult(msg) {
      const res = msg.result;
      const keep = !!msg.keepScroll;
      const prevSel = keep && sel && cols[sel.c] ? { r: sel.r, name: cols[sel.c].name } : null;
      tbl = null; busy = false; pend = fresh(); closeEditor(); closeSideEdit(); closeMenu(); selRows = new Set(); peeks.closeAll();
      const edit = msg.edit && Array.isArray(msg.edit.columns) ? msg.edit : null;
      ed = edit ? { editable: true, primaryKey: edit.primaryKey || [], canInsert: edit.canInsert !== false, canDelete: edit.canDelete !== false, table: edit.table } : null;
      editNote = edit ? '' : msg.editNote || '';
      const r0 = msg.relations;
      rel = r0 && Array.isArray(r0.fks) && Array.isArray(r0.incoming) ? { fks: r0.fks, incoming: r0.incoming } : null;
      /** A coluna `name` do resultado é (parte de) quais chaves estrangeiras: `fk` reserva o lugar do ícone, `fks` são os índices em rel.fks. */
      const fkMeta = (name) => (rel ? { fk: rel.fks.some((f) => f.columns.includes(name)), fks: rel.fks.flatMap((f, i) => (f.columns.includes(name) ? [i] : [])) } : {});
      cols = res.columns.map((c, i) => {
        if (!edit) return { name: c.name, type: c.type, numeric: G.isNumericType(c.type), ...fkMeta(c.name) };
        const m = (edit.columns[i] && edit.columns[i].name === c.name ? edit.columns[i] : edit.columns.find((x) => x.name === c.name)) || {};
        const type = m.type || c.type;
        return { name: c.name, type, numeric: G.isNumericType(type), family: m.family || 'text', nullable: m.nullable !== false, pk: !!m.pk, auto: !!m.auto, editable: !!m.editable, values: valuesList(m.values), ...fkMeta(c.name) };
      });
      origRows = res.rows;
      lastRes = res;
      resLimit = msg.limit || null;
      sel = null; rng = null; anchor = null;
      if (cols.length === 0) {
        rows = origRows; perm = null; ed = null; rel = null;
        setOrder([]); // a ordem das colunas do resultado anterior não vale mais (sem colunas)
        setMode('note', msg.title);
        ui.note.textContent = res.message || t('Command executed.');
        showCommand(msg.sql);
        setStats(res.durationMs + ' ms', false);
        post({ type: 'rendered', mode: 'note', visibleRows: 0, columns: 0 });
        return;
      }
      const keptPage = keep ? page : 0;
      if (msg.fresh) { closeFilter(true); custom.filters.clear(); }
      adoptView();
      arrange();
      page = keptPage;
      setMode('grid', msg.title);
      measure();
      buildHeader();
      updateSizer();
      if (!keep) { ui.scroll.scrollTop = 0; ui.scroll.scrollLeft = 0; }
      else if (prevSel) {
        const c = cols.findIndex((x) => x.name === prevSel.name);
        if (c >= 0 && prevSel.r < total()) sel = { r: prevSel.r, c };
      }
      statsBase = { rows: res.truncated ? t('{0}+ rows', num(res.rowCount)) : tn('{1} row', '{1} rows', res.rowCount, num(res.rowCount)), rest: res.durationMs + ' ms', more: !!res.truncated };
      showFiltered();
      refreshLimit();
      if (ed) {
        ui.add.hidden = !ed.canInsert;
        ui.del.hidden = !ed.canDelete;
        ui.save.hidden = false;
        ui.discard.hidden = false;
      }
      // o aviso da extensão (ex.: "3 alterações salvas.") vem antes da nota do resultado
      const notice = msg.notice || '';
      const level = res.truncated || (notice && msg.noticeLevel === 'warn') ? 'warn' : notice && msg.noticeLevel === 'error' ? 'error' : undefined;
      showNote([notice, screenNote()].filter(Boolean).join('\n'), level);
      updateButtons();
      render();
      dataChanged();
      relistFilter();
      postRendered();
    }

    // ---- aba de dados de uma tabela ----
    function showTable(msg) {
      const res = msg.result;
      tbl = msg.table;
      ed = tbl;
      rel = tbl;
      editNote = '';
      busy = false;
      closeEditor(); closeSideEdit(); closeMenu();
      cols = res.columns.map((c) => {
        const m = tbl.columns.find((x) => x.name === c.name) || {};
        const type = m.type || c.type;
        return {
          name: c.name, type, numeric: G.isNumericType(type), family: m.family || 'text', nullable: m.nullable !== false,
          pk: !!m.pk, auto: !!m.auto, editable: !!m.editable, values: valuesList(m.values), fk: tbl.fks.some((f) => f.columns.includes(c.name)),
          fks: tbl.fks.flatMap((f, i) => (f.columns.includes(c.name) ? [i] : [])),
        };
      });
      peeks.closeAll(); // página nova (filtro, ordenação, recarregar): os painéis eram da anterior
      origRows = res.rows; lastRes = null;
      adoptView();
      arrange();
      pend = fresh();
      sel = null; rng = null; selRows = new Set(); anchor = null;
      setMode('table', msg.title);
      measure();
      buildHeader();
      updateSizer();
      if (!msg.keepScroll) { ui.scroll.scrollTop = 0; ui.scroll.scrollLeft = 0; }
      if (activeEl() !== ui.filter) ui.filter.value = tbl.filter;
      const n = origRows.length, from = n === 0 ? 0 : tbl.page * tbl.pageSize + 1;
      ui.pageinfo.textContent = n === 0 ? t('no rows') : t('rows {0}–{1}', num(from), num(from + n - 1));
      statsBase = { rest: res.durationMs + ' ms' + (tbl.editable ? '' : ' · ' + t('read-only')), more: false, title: tbl.readOnlyReason };
      showFiltered();
      refreshLimit();
      for (const b of [ui.add, ui.del, ui.save, ui.discard]) b.hidden = !tbl.editable;
      ui.add.hidden = ui.add.hidden || tbl.canInsert === false; // chave string do Redis: uma linha só
      ui.del.hidden = ui.del.hidden || tbl.canDelete === false;
      ui.filter.placeholder = tbl.placeholder || FILTER_PLACEHOLDER; // o MongoDB e o Redis têm outra sintaxe de filtro
      showNote(msg.notice || screenNote(), msg.notice ? msg.noticeLevel || 'warn' : undefined);
      updateButtons();
      render();
      dataChanged();
      relistFilter();
      postRendered();
    }

    /** Os valores permitidos de uma coluna como vieram da extensão (lista de textos), ou null (texto livre). */
    function valuesList(v) {
      return Array.isArray(v) && v.length > 0 ? v.map(String) : null;
    }

    function updateButtons() {
      if (!ed) return;
      const n = pendingCount();
      ui.save.textContent = n > 0 ? t('Save ({0})', n) : t('Save');
      ui.save.disabled = n === 0 || busy;
      ui.discard.disabled = n === 0 || busy;
      ui.add.disabled = busy;
      ui.del.disabled = busy || targetRows().length === 0;
      if (!tbl) return;
      ui.prev.disabled = busy || tbl.page === 0;
      ui.next.disabled = busy || !tbl.hasNext;
      ui.refresh.disabled = busy;
    }

    function requestLoad(over) {
      if (!tbl || busy) return;
      const filter = ui.filter.value;
      const page = filter.trim() !== tbl.filter.trim() ? 0 : tbl.page;
      post({ type: 'load', filter, sort: tbl.sort, page, dirty: pendingCount() > 0, ...over });
    }

    function targetRows() {
      if (selRows.size > 0) return [...selRows].sort((a, b) => a - b);
      return sel ? [sel.r] : [];
    }

    // ---- seleção e navegação ----
    /** `rowOnly`: traz só a linha, sem rolar para o lado. */
    function ensureVisible(cell, rowOnly) {
      const target = cell || sel;
      if (!target) return;
      if (paging() && (target.r < pageFirst() || target.r >= pageEnd())) setPage(Math.floor(target.r / pageSize));
      const top = rowY(target.r), viewH = ui.scroll.clientHeight - HEAD_H;
      if (top < ui.scroll.scrollTop) ui.scroll.scrollTop = top;
      else if (top + ROW_H > ui.scroll.scrollTop + viewH) ui.scroll.scrollTop = top + ROW_H - viewH;
      if (rowOnly) return;
      const left = colLeft(target.c), right = left + widths[target.c];
      if (left - RN_W < ui.scroll.scrollLeft) ui.scroll.scrollLeft = left - RN_W;
      else if (right > ui.scroll.scrollLeft + ui.scroll.clientWidth) ui.scroll.scrollLeft = right - ui.scroll.clientWidth;
    }

    function selectionChanged() {
      updateButtons();
      paintMarks();
      updateSelBar();
      refreshSide();
    }

    /** `extend`: o intervalo vai da célula ativa até a nova posição; senão a célula ativa muda. */
    function moveSel(dr, dc, extend) {
      if (!total() || !cols.length) return;
      const base = extend && sel ? rng || sel : sel || { r: 0, c: order[0] };
      const next = { r: clamp(base.r + dr, 0, total() - 1), c: order[clamp(posArr[base.c] + dc, 0, cols.length - 1)] };
      placeSel(next, extend);
    }
    function placeSel(next, extend) {
      if (extend && sel) rng = next.r === sel.r && next.c === sel.c ? null : next;
      else { sel = next; rng = null; }
      ensureVisible(extend && rng ? rng : sel);
      selectionChanged();
    }
    function selectAll() {
      if (!total() || !cols.length) return;
      sel = { r: 0, c: order[0] };
      rng = total() === 1 && cols.length === 1 ? null : { r: total() - 1, c: order[order.length - 1] };
      if (selRows.size > 0) { selRows = new Set(); render(); } // as linhas escolhidas pelo número davam lugar só a elas ao copiar
      selectionChanged();
    }

    /** Um recorte como texto separado por tabulação (cola direto numa planilha). */
    function specText(spec, withHeader) {
      const cs = spec.pos.map((p) => order[p]);
      const clean = (v) => copyText(v).replace(/[\t\r\n]+/g, ' ');
      const lines = spec.rows.map((r) => cs.map((c) => clean(getVal(r, c))).join('\t'));
      if (withHeader) lines.unshift(cs.map((c) => cols[c].name).join('\t'));
      return lines.join('\n');
    }
    const cellSpec = (r, c) => ({ rows: [r], pos: [posArr[c]] });
    /** Ctrl+C: o intervalo, as linhas escolhidas pelo número (inteiras) ou a célula, que vai como está (com as quebras de linha). */
    function copySelection(withHeader) {
      if (!sel) return;
      const spec = hasMulti() ? rangeSpec() : scopeSpec('cells');
      if (withHeader || hasMulti() || selRows.size > 0) copyOut(specText(spec, withHeader), spec);
      else copyOut(copyText(getVal(sel.r, sel.c)), spec);
    }

    // ---- barra da seleção: contagem, soma, média, mínimo e máximo (decimais exatos) ----
    let selStats = null, selBarTimer = 0;
    function updateSelBar() {
      clearTimeout(selBarTimer);
      const R = rect();
      if (!R || !R.multi) { ui.selbar.hidden = true; ui.selbar.replaceChildren(); selStats = null; return; }
      const n = (R.r2 - R.r1 + 1) * (R.p2 - R.p1 + 1);
      if (n > 20000 && !updateSelBar.now) { selBarTimer = setTimeout(() => { updateSelBar.now = true; updateSelBar(); updateSelBar.now = false; }, 60); return; }
      const values = new Array(n), flags = new Array(n);
      let k = 0;
      for (let r = R.r1; r <= R.r2; r++) {
        for (let p = R.p1; p <= R.p2; p++) {
          const c = order[p];
          values[k] = getVal(r, c);
          flags[k++] = cols[c].numeric;
        }
      }
      const s = G.summarize(values, flags);
      selStats = { ...s, rows: R.r2 - R.r1 + 1, cols: R.p2 - R.p1 + 1 };
      const frag = doc.createDocumentFragment();
      const chip = (label, raw, shown) => {
        const e = doc.createElement('span');
        e.className = 'stat';
        e.title = t('Click to copy {0}', raw);
        const b = doc.createElement('b');
        b.textContent = label;
        e.append(b, shown);
        e.dataset.raw = raw;
        frag.appendChild(e);
      };
      const dim = doc.createElement('span');
      dim.className = 'dim';
      dim.textContent = t('{0} cells ({1} × {2})', num(s.cells), num(selStats.rows), selStats.cols) + (s.nulls ? ' · ' + t('{0} null', num(s.nulls)) : '');
      frag.appendChild(dim);
      if (s.numbers > 0) {
        chip(t('Sum'), s.sum, G.groupDecimal(s.sum));
        chip(t('Average'), s.avg, G.groupDecimal(s.avg));
        chip(t('Min'), s.min, G.groupDecimal(s.min));
        chip(t('Max'), s.max, G.groupDecimal(s.max));
        chip(t('Numbers'), String(s.numbers), num(s.numbers));
      }
      ui.selbar.replaceChildren(frag);
      ui.selbar.hidden = false;
    }
    ui.selbar.addEventListener('click', (e) => {
      const chip = e.target.closest('.stat');
      if (!chip) return;
      copyOut(chip.dataset.raw);
      chip.classList.add('copied');
      setTimeout(() => chip.classList.remove('copied'), 700);
    });

    // ---- edição ----
    function setCell(r, c, v) {
      if (isNew(r)) {
        pend.inserts[r - rows.length][c] = v;
      } else {
        let e = pend.edits.get(r);
        if (G.sameValue(rows[r][c], v)) {
          if (e) { e.delete(c); if (e.size === 0) pend.edits.delete(r); }
        } else {
          if (!e) pend.edits.set(r, (e = new Map()));
          e.set(c, v);
        }
      }
      updateButtons();
      render();
      dataChanged();
    }

    function applyText(r, c, text) {
      const res = G.parseInput(text, cols[c], getVal(r, c));
      lastError = res.ok ? '' : res.error;
      if (!res.ok) return res.error;
      setCell(r, c, res.value);
      return '';
    }

    // Medidas de texto na fonte do grid (para pôr o cursor onde o usuário clicou e para ajustar a largura).
    let textCtx = null;
    function textMeasurer() {
      textCtx = textCtx || doc.createElement('canvas').getContext('2d');
      const body = win.getComputedStyle(rootEl);
      const head = ui.header.querySelector('.hcell[data-c]');
      const ui2 = head ? win.getComputedStyle(head).fontFamily : body.fontFamily;
      return (text, kind) => {
        textCtx.font = kind === 'head' ? '600 ' + body.fontSize + ' ' + ui2 : kind === 'type' ? '10px ' + ui2 : body.fontSize + ' ' + body.fontFamily;
        return textCtx.measureText(text).width;
      };
    }

    /** Onde cai o cursor ao dar duplo clique na célula: no caractere sob o ponteiro (o texto não "pula" ao abrir o editor). */
    function caretAtPoint(cellEl, clientX, r, c) {
      const text = G.editText(getVal(r, c)).replace(/[\r\n]/g, ' ');
      const m = textMeasurer();
      const box = cellEl.getBoundingClientRect();
      const tw = m(text, 'cell');
      const startX = cols[c].numeric ? Math.max(8, box.width - 8 - tw) : 8;
      return G.charIndexAtX(text, clientX - box.left - startX, (str) => m(str, 'cell'));
    }

    function autosize(input) {
      const lines = input.value.split('\n').length;
      input.style.height = Math.min(lines, EDIT_LINES) * LINE_H + 2 + 'px';
      input.style.overflowY = lines > EDIT_LINES ? 'auto' : 'hidden';
    }

    /** `caret`: número = posição do cursor; 'all' = tudo selecionado; sem valor = no fim (ajuste pontual, sem apagar nada). */
    function beginEdit(r, c, initial, caret) {
      if (!canEdit(r, c)) return;
      if (!leaveEdits()) return;
      sel = { r, c }; rng = null;
      ensureVisible();
      paintMarks();
      updateButtons();
      const input = doc.createElement('textarea');
      input.className = 'editor' + (cols[c].numeric ? ' num' : '');
      input.spellcheck = false;
      input.wrap = 'off';
      input.rows = 1;
      const text = initial !== undefined ? initial : G.editText(getVal(r, c));
      input.value = text;
      input.style.left = colLeft(c) + 'px';
      input.style.top = HEAD_H + rowY(r) + 'px';
      input.style.width = widths[c] + 'px';
      autosize(input);
      const btn = doc.createElement('button');
      btn.className = 'editor-expand';
      btn.textContent = '⤢';
      btn.title = t('Edit in the value panel (long text, multiple lines, JSON)');
      btn.style.left = colLeft(c) + widths[c] + 2 + 'px';
      btn.style.top = HEAD_H + rowY(r) + 'px';
      btn.addEventListener('mousedown', (e) => e.preventDefault()); // não tira o foco do editor
      btn.addEventListener('click', () => {
        const typed = input.value;
        closeEditor();
        openSide();
        startSideEdit(typed);
      });
      editor = { r, c, input, orig: getVal(r, c), btn, pick: null };
      ui.sizer.append(input, btn);
      input.focus();
      if (caret === 'all') input.setSelectionRange(0, text.length);
      else { const at = typeof caret === 'number' ? clamp(caret, 0, text.length) : text.length; input.setSelectionRange(at, at); }
      // coluna com valores permitidos (ENUM, CHECK em lista): a lista abre junto; digitar filtra (começar digitando já filtra)
      if (cols[c].values) openPick(initial !== undefined);
      input.addEventListener('input', () => {
        autosize(input); input.classList.remove('invalid'); input.title = '';
        if (editor && editor.input === input && editor.pick) { editor.pick.typed = true; fillPick(); }
      });
      input.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (editor && editor.input === input && editor.pick && pickKey(e)) return;
        if (e.key === 'Enter' && e.altKey) { e.preventDefault(); input.setRangeText('\n', input.selectionStart, input.selectionEnd, 'end'); autosize(input); return; }
        if (e.key === 'Enter' && e.shiftKey) { setTimeout(() => autosize(input), 0); return; } // quebra de linha na própria célula
        if (e.key === 'Enter') { e.preventDefault(); if (commitEditor()) { moveSel(1, 0); ui.scroll.focus(); } }
        else if (e.key === 'Escape') { e.preventDefault(); closeEditor(); ui.scroll.focus(); }
        else if (e.key === 'Tab') { e.preventDefault(); if (commitEditor()) { moveSel(0, e.shiftKey ? -1 : 1); ui.scroll.focus(); } }
      });
      input.addEventListener('blur', () => { if (editor && editor.input === input && !commitEditor()) closeEditor(); });
    }

    /** Aplica o texto do editor; devolve false (e mantém o editor aberto) se o valor for inválido. */
    function commitEditor() {
      if (!editor) return true;
      const { r, c, input } = editor;
      const err = applyText(r, c, input.value);
      if (err) {
        input.classList.add('invalid');
        input.title = err;
        showNote(err, 'error');
        return false;
      }
      closeEditor();
      return true;
    }

    function closeEditor() {
      if (!editor) return;
      const { input, btn, pick } = editor;
      editor = null;
      input.remove();
      btn.remove();
      if (pick) { pick.box.remove(); setPickNeed(0); }
    }

    // ---- lista de valores permitidos (ENUM, CHECK ... IN (...), enum do validador do Mongo) junto do editor de célula ----
    // Fica na raiz da grade (como os menus): não é cortada pela área de rolagem e acompanha o editor quando a grade rola. Numa
    // saída de notebook baixa ela pede espaço ao dono (`onMenu`), como os menus. O foco nunca sai do editor: setas andam na
    // lista, Enter/Tab/clique escolhem, Esc cancela e digitar filtra (o texto digitado continua valendo se nada bater).
    function openPick(typed) {
      const c = editor.c;
      const opts = cols[c].values.map((v) => ({ value: v, label: v }));
      if (cols[c].nullable) opts.push({ value: null, label: 'NULL' });
      const box = doc.createElement('div');
      box.className = 'pick';
      box.setAttribute('role', 'listbox');
      box.addEventListener('mousedown', (e) => e.preventDefault()); // o foco fica no editor (o blur gravaria o texto)
      box.addEventListener('mousemove', (e) => {
        const o = e.target.closest('.opt');
        if (o && editor && editor.pick && Number(o.dataset.i) !== editor.pick.hi) setPickHi(Number(o.dataset.i), true);
      });
      box.addEventListener('click', (e) => {
        const o = e.target.closest('.opt');
        if (o && choosePick(Number(o.dataset.i))) ui.scroll.focus();
      });
      editor.input.setAttribute('aria-autocomplete', 'list');
      editor.input.classList.add('haspick');
      editor.pick = { box, options: opts, shown: [], hi: -1, typed: !!typed, up: false };
      rootEl.appendChild(box);
      fillPick();
    }
    /** Refaz as opções a partir do texto do editor (filtra depois que a pessoa digita) e reposiciona. */
    function fillPick() {
      const p = editor.pick;
      const res = G.pickOptions(p.options, editor.input.value, p.typed, editor.orig);
      p.shown = res.shown;
      p.hi = res.hi;
      const orig = editor.orig;
      const frag = doc.createDocumentFragment();
      res.shown.forEach((k, i) => {
        const o = p.options[k];
        const d = doc.createElement('div');
        const cur = o.value === null ? orig === null : orig !== null && orig !== undefined && String(orig) === o.value;
        d.className = 'opt' + (o.value === null ? ' null' : '') + (cur ? ' cur' : '') + (i === p.hi ? ' hi' : '');
        d.setAttribute('role', 'option');
        d.dataset.i = String(i);
        d.textContent = o.label;
        if (o.label.length > 24) d.title = o.label;
        frag.appendChild(d);
      });
      if (res.shown.length === 0) {
        const d = doc.createElement('div');
        d.className = 'empty';
        d.textContent = t('No allowed value matches. Enter keeps what you typed.');
        frag.appendChild(d);
      }
      p.box.replaceChildren(frag);
      placePick();
      revealPick();
    }
    function setPickHi(i, fromMouse) {
      const p = editor.pick;
      p.hi = i;
      for (const d of p.box.children) d.classList.toggle('hi', Number(d.dataset.i) === i);
      if (!fromMouse) revealPick();
    }
    /** Rola a lista até a opção destacada (só a lista: nada de scrollIntoView, que rolaria a grade junto). */
    function revealPick() {
      const p = editor && editor.pick;
      if (!p || p.hi < 0) return;
      const top = p.hi * OPT_H;
      if (top < p.box.scrollTop) p.box.scrollTop = top;
      else if (top + OPT_H > p.box.scrollTop + p.box.clientHeight) p.box.scrollTop = top + OPT_H - p.box.clientHeight;
    }
    /** Embaixo do editor se couber (ou se o dono pode crescer); senão em cima, se lá houver mais espaço. Some se a célula rolar para fora. */
    function placePick() {
      const p = editor && editor.pick;
      if (!p) return;
      const R0 = rootEl.getBoundingClientRect();
      const a = editor.input.getBoundingClientRect();
      const s = ui.scroll.getBoundingClientRect();
      const gone = a.bottom <= s.top + HEAD_H || a.top >= s.bottom;
      p.box.style.visibility = gone ? 'hidden' : '';
      const full = Math.min(Math.max(p.shown.length, 1), PICK_ROWS) * OPT_H + 2;
      const W = rootEl.clientWidth;
      const width = Math.min(Math.max(a.width, 160), W - 8);
      let left = a.left - R0.left;
      if (left + width > W - 4) left = W - width - 4;
      p.box.style.left = Math.max(0, left) + 'px';
      p.box.style.width = width + 'px';
      const below = R0.bottom - a.bottom - 4, above = a.top - R0.top - 4;
      const grows = !!options.onMenu;
      const down = grows || full <= below || below >= above;
      const h = down ? (grows ? full : Math.min(full, Math.max(OPT_H + 2, below))) : Math.min(full, above);
      p.box.style.maxHeight = h + 'px';
      p.box.style.top = Math.round(down ? a.bottom - R0.top : a.top - R0.top - h) + 'px';
      p.up = !down;
      setPickNeed(down && grows && !gone ? Math.ceil(a.bottom - container.getBoundingClientRect().top + full + 4) : 0);
    }
    /** Teclas da lista: setas e PageUp/PageDown andam; Enter/Tab escolhem o destacado. true = a tecla era da lista. */
    function pickKey(e) {
      const p = editor.pick;
      if (e.altKey || e.ctrlKey || e.metaKey) return false;
      const step = { ArrowDown: 1, ArrowUp: -1, PageDown: PICK_ROWS, PageUp: -PICK_ROWS }[e.key];
      if (step) {
        e.preventDefault();
        if (p.shown.length) setPickHi(p.hi < 0 ? (step > 0 ? 0 : p.shown.length - 1) : clamp(p.hi + step, 0, p.shown.length - 1));
        return true;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        if (p.hi < 0) return false; // nada destacado: Enter/Tab gravam o texto digitado, como sempre
        e.preventDefault();
        if (choosePick(p.hi)) { if (e.key === 'Enter') moveSel(1, 0); else moveSel(0, e.shiftKey ? -1 : 1); ui.scroll.focus(); }
        return true;
      }
      return false;
    }
    /** Grava na célula a opção `i` (posição na lista mostrada). false = valor recusado: o editor fica aberto com o erro. */
    function choosePick(i) {
      const p = editor && editor.pick;
      const o = p && p.options[p.shown[i]];
      if (!o) return false;
      if (o.value === null) {
        const { r, c } = editor;
        closeEditor();
        setCell(r, c, null);
        return true;
      }
      editor.input.value = o.value;
      return commitEditor();
    }

    /** Confirma o que estiver sendo editado (na célula ou no painel); false = valor inválido, fica onde está. */
    function leaveEdits() {
      return commitEditor() && commitSideEdit();
    }

    function addRow() {
      if (!ed || !ed.editable || ed.canInsert === false || busy) return;
      if (!leaveEdits()) return;
      pend.inserts.push(new Array(cols.length).fill(undefined));
      updateSizer();
      const r = total() - 1;
      sel = { r, c: Math.max(0, cols.findIndex((c) => c.editable && !c.auto)) };
      rng = null;
      selRows = new Set();
      updateButtons();
      ensureVisible();
      render();
      dataChanged();
    }

    function deleteRows() {
      if (!ed || !ed.editable || ed.canDelete === false || busy) return;
      if (!leaveEdits()) return;
      const targets = targetRows();
      if (targets.length === 0) return;
      const fromNew = targets.filter(isNew).sort((a, b) => b - a);
      const loaded = targets.filter((r) => !isNew(r));
      // Linhas ainda não salvas simplesmente somem; as carregadas ficam marcadas (ou desmarcadas, se já estavam).
      for (const r of fromNew) pend.inserts.splice(r - rows.length, 1);
      const allMarked = loaded.length > 0 && loaded.every((r) => pend.deletes.has(r));
      for (const r of loaded) {
        if (allMarked) pend.deletes.delete(r);
        else { pend.deletes.add(r); pend.edits.delete(r); }
      }
      if (fromNew.length > 0) { sel = null; rng = null; selRows = new Set(); }
      updateSizer();
      updateButtons();
      render();
      dataChanged();
    }

    function discard() {
      closeEditor();
      closeSideEdit();
      pend = fresh();
      selRows = new Set();
      if (sel && sel.r >= total()) { sel = null; rng = null; }
      updateSizer();
      updateButtons();
      showScreenNote();
      render();
      dataChanged();
    }

    /** Manda as alterações pendentes (chaves e colunas com os nomes da grade: na aba, os da tabela; no resultado, os do resultado). */
    function save() {
      if (!ed || !ed.editable || busy) return;
      if (!leaveEdits()) return;
      if (pendingCount() === 0) return;
      busy = true;
      updateButtons();
      showNote(t('Saving…'));
      post({ type: 'commit', changes: G.buildChanges(rows, cols, pend, ed.primaryKey) });
    }

    /** Delete com um intervalo selecionado: NULL em todas as células editáveis (que aceitam NULL). */
    function nullRange() {
      const R = rect();
      if (!R) return;
      for (let r = R.r1; r <= R.r2; r++) {
        for (let p = R.p1; p <= R.p2; p++) {
          const c = order[p];
          if (canEdit(r, c) && cols[c].nullable) setCell(r, c, null);
        }
      }
    }

    // ---- navegação por chave estrangeira ----
    const valuesOf = (r, names) => names.map((n) => getVal(r, cols.findIndex((c) => c.name === n)));
    function gotoFk(r, index) {
      const fk = rel.fks[index];
      const values = valuesOf(r, fk.columns);
      if (values.some((v) => v === null || v === undefined)) return;
      post({ type: 'goto', index, values });
    }
    /** A chave estrangeira (índice em rel.fks) que vale para a célula: a primeira da coluna cujas colunas todas têm valor nesta linha. */
    function fkAt(r, c) {
      if (!rel) return -1;
      for (const i of cols[c].fks || []) if (valuesOf(r, rel.fks[i].columns).every((v) => v !== null && v !== undefined)) return i;
      return -1;
    }
    /** Quais colunas da chave são numéricas (inteiros de 64 bits chegam como texto: não levam aspas na dica). */
    const fkNumeric = (i) => rel.fks[i].columns.map((n) => { const k = cols.find((x) => x.name === n); return !!k && !!k.numeric; });
    /** Onde a linha `r` está na janela (a grade é virtualizada: calcula pela posição, não pelo elemento). */
    function rowRect(r) {
      const s = ui.scroll.getBoundingClientRect();
      const top = s.top + HEAD_H + rowY(r) - ui.scroll.scrollTop;
      return { top, bottom: top + ROW_H, left: s.left, right: s.right };
    }
    /** Qual ícone abriu o painel do registro: linha + chave estrangeira (o mesmo ícone, clicado de novo, fecha). */
    const peekKey = (r, i) => r + ':' + i;
    /**
     * Espiar o registro que a chave estrangeira da célula aponta, num painel logo abaixo da linha (`forced` escolhe uma chave da coluna).
     * `toggle` (ícone e Alt+F12): se o painel dessa célula já está aberto, fecha.
     */
    function peekFor(r, c, forced, toggle) {
      if (!rel || c < 0 || r < 0 || r >= total()) return;
      const i = forced !== undefined ? forced : fkAt(r, c);
      if (i < 0) return;
      const fk = rel.fks[i];
      const values = valuesOf(r, fk.columns);
      if (values.some((v) => v === null || v === undefined)) return;
      const spec = { from: null, key: peekKey(r, i), index: i, fk, values, numeric: fkNumeric(i), anchor: () => rowRect(r) };
      if (toggle) peeks.toggle(spec);
      else peeks.open(spec);
    }
    /** Os ícones da grade: o da célula cujo painel está aberto fica marcado e a dica diz que o clique fecha. */
    function markPeekIcons() {
      for (const b of ui.rows.querySelectorAll('.cell > .fkgo')) {
        const on = peeks.isOpen(null, b.dataset.key);
        if (b.classList.contains('on') === on) continue;
        b.classList.toggle('on', on);
        const r = Number(b.parentElement.dataset.r), fi = Number(b.dataset.fk);
        if (rel && rel.fks[fi] && r < total()) b.title = G.fkTip(rel.fks[fi], valuesOf(r, rel.fks[fi].columns), fkNumeric(fi), on);
      }
    }
    function gotoIncoming(r, index) {
      const inc = rel.incoming[index];
      const values = valuesOf(r, inc.refColumns);
      if (values.some((v) => v === null || v === undefined)) return;
      post({ type: 'incoming', index, values });
    }

    // ---- redimensionar colunas ------------------------------------------------------------------------------------------------
    let rz = null; // { c, x, w, handle } enquanto uma alça está sendo arrastada
    const colKey = (c) => G.widthKey(c, cols[c].name);

    /** Largura nova de uma coluna (ao vivo: cabeçalho, largura total e linhas visíveis). `custom` guarda a escolha do usuário. */
    function setWidth(c, w) {
      widths[c] = G.clampWidth(w);
      custom.map.set(colKey(c), widths[c]);
      totalW = RN_W + widths.reduce((a, b) => a + b, 0);
      const h = ui.header.querySelector('.hcell[data-c="' + c + '"]');
      if (h) h.style.width = widths[c] + 'px';
      ui.header.style.width = totalW + 'px';
      updateSizer();
      scheduleRender();
    }

    function fitColumn(c, measureText) {
      const m = measureText || textMeasurer();
      const texts = [];
      const n = Math.min(total(), 3000); // as linhas carregadas (até 3000): o resto não pesa na conta
      for (let r = 0; r < n; r++) texts.push(cellText(getVal(r, c)));
      setWidth(c, G.fitWidth(cols[c], texts, m, cols[c].fk ? FK_ROOM : 0));
    }
    function fitAll() {
      const m = textMeasurer();
      for (let c = 0; c < cols.length; c++) fitColumn(c, m);
    }
    function resetWidths() {
      custom.map.clear();
      measure();
      buildHeader();
      updateSizer();
      render();
    }

    // ---- reordenar colunas (arrastar o cabeçalho) e ordenar (clicar nele) ----------------------------------------------------------
    let hd = null; // { c, x, y, started, to, ghost, mark, timer }
    let suppressClick = false;

    /** Posição (px) a partir da primeira coluna, no conteúdo rolado, para um x da janela. */
    const areaX = (clientX) => clientX - ui.scroll.getBoundingClientRect().left + ui.scroll.scrollLeft - RN_W;

    function startHeaderDrag(e) {
      const h = e.target.closest('.hcell[data-c]');
      if (!h || e.button !== 0) return;
      hd = { c: Number(h.dataset.c), x: e.clientX, y: e.clientY, started: false, to: 0, ghost: null, mark: null, timer: 0, el: h };
    }
    function moveHeaderDrag(e) {
      if (!hd) return;
      if (e.buttons === 0) return endHeaderDrag(false);
      if (!hd.started) {
        if (Math.abs(e.clientX - hd.x) < 5 && Math.abs(e.clientY - hd.y) < 5) return;
        if (cols.length < 2) return;
        hd.started = true;
        commitEditor(); closeMenu();
        hd.el.classList.add('moving');
        rootEl.classList.add('reordering');
        hd.ghost = doc.createElement('div');
        hd.ghost.className = 'hghost';
        hd.ghost.textContent = cols[hd.c].name;
        rootEl.appendChild(hd.ghost);
        hd.mark = doc.createElement('div');
        hd.mark.id = 'dropmark';
        ui.header.appendChild(hd.mark);
      }
      hd.lastX = e.clientX;
      // o fantasma fica dentro da grade (posição relativa à raiz, presa à largura dela)
      const R0 = rootEl.getBoundingClientRect();
      hd.ghost.style.left = clamp(e.clientX + 12 - R0.left, 0, Math.max(0, rootEl.clientWidth - 40)) + 'px';
      hd.ghost.style.top = (ui.scroll.getBoundingClientRect().top + 2 - R0.top) + 'px';
      hd.ghost.style.maxWidth = '260px';
      updateDrop();
      // rola a lateral quando o ponteiro chega perto da borda
      const b = ui.scroll.getBoundingClientRect();
      const dir = e.clientX < b.left + RN_W + 28 ? -1 : e.clientX > b.right - 28 ? 1 : 0;
      clearInterval(hd.timer);
      hd.timer = dir ? setInterval(() => { ui.scroll.scrollLeft += dir * 18; updateDrop(); }, 30) : 0;
    }
    function updateDrop() {
      if (!hd || !hd.started) return;
      hd.to = G.dropIndex(widths, order, areaX(hd.lastX));
      let x = RN_W;
      for (let p = 0; p < hd.to; p++) x += widths[order[p]];
      hd.mark.style.left = x + 'px';
    }
    function endHeaderDrag(apply) {
      if (!hd) return;
      const d = hd;
      hd = null;
      clearInterval(d.timer);
      if (!d.started) return;
      d.ghost.remove();
      d.mark.remove();
      d.el.classList.remove('moving');
      rootEl.classList.remove('reordering');
      suppressClick = true; // o click que o navegador manda depois de soltar não é "ordenar"
      setTimeout(() => { suppressClick = false; }, 0);
      if (!apply) return;
      const next = G.moveItem(order, posArr[d.c], d.to);
      if (next.every((c, i) => c === order[i])) return;
      setOrder(next);
      custom.order = G.isIdentityOrder(next) ? null : next.slice();
      buildHeader();
      render();
      selectionChanged();
      pushView();
    }
    function resetOrder() {
      setOrder(G.identityOrder(cols.length));
      custom.order = null;
      buildHeader();
      render();
      selectionChanged();
      pushView();
    }

    /** action: 'cycle' (clique no cabeçalho) | 'asc' | 'desc' | 'clear'. No resultado de consulta ordena as linhas carregadas; na aba de dados, no servidor. */
    function sortColumn(c, action, additive) {
      const name = cols[c].name;
      const cur = curSort();
      let next;
      if (action === 'cycle') next = G.nextSort(cur, name, additive);
      else {
        const others = cur.filter((s) => s.column !== name);
        next = action === 'clear' ? others : additive ? [...others, { column: name, desc: action === 'desc' }] : [{ column: name, desc: action === 'desc' }];
      }
      if (tbl) { if (!busy) requestLoad({ sort: next, page: 0 }); return; }
      if (!leaveEdits()) return;
      // Ordenar o resultado troca a posição das linhas, e as alterações pendentes são guardadas pela posição: com alterações,
      // primeiro salvar ou descartar.
      if (pendingCount() > 0) { showNote(t('Save or discard the changes before sorting.'), 'warn'); return; }
      custom.sort = next;
      closeFilter();
      arrange();
      sel = null; rng = null;
      buildHeader();
      render();
      showScreenNote();
      dataChanged();
      selectionChanged();
    }

    // Ouvintes do documento só durante um arraste (alça, cabeçalho, intervalo, divisória): o arraste continua fora da grade, e
    // várias grades no mesmo documento não se atrapalham.
    let tracking = false;
    function trackDrag() {
      if (tracking || disposed) return;
      tracking = true;
      doc.addEventListener('mousemove', onDragMove);
      doc.addEventListener('mouseup', onDragUp);
    }
    function untrackDrag(force) {
      if (!tracking || (!force && (rz || hd || rd || sd))) return;
      tracking = false;
      doc.removeEventListener('mousemove', onDragMove);
      doc.removeEventListener('mouseup', onDragUp);
    }
    function onDragMove(e) {
      if (rz) {
        if (e.buttons === 0) endResize(); // soltou fora da janela
        else setWidth(rz.c, rz.w + e.clientX - rz.x);
      } else {
        moveHeaderDrag(e);
        moveRangeDrag(e);
        moveSplitDrag(e);
      }
      untrackDrag();
    }
    function onDragUp() {
      endResize();
      endHeaderDrag(true);
      endRangeDrag();
      endSplitDrag();
      untrackDrag();
    }

    // Mouse no cabeçalho: alça (redimensionar) tem prioridade; senão pode ser clique (ordenar) ou arraste (mover).
    ui.header.addEventListener('mousedown', (e) => {
      if (e.target.closest('.funnel, .hcell.rn')) { e.preventDefault(); return; } // são botões: não arrastam nem tiram o foco
      const g = e.target.closest && e.target.closest('.rsz');
      if (g) {
        if (e.button !== 0) return;
        e.preventDefault(); // não seleciona texto nem começa a ordenar
        e.stopPropagation();
        commitEditor(); closeMenu();
        const c = Number(g.dataset.c);
        rz = { c, x: e.clientX, w: widths[c], handle: g };
        g.classList.add('active');
        rootEl.classList.add('resizing');
        trackDrag();
        return;
      }
      startHeaderDrag(e);
      if (hd) trackDrag();
    });
    function endResize() {
      if (!rz) return;
      rz.handle.classList.remove('active');
      rootEl.classList.remove('resizing');
      rz = null;
    }
    ui.header.addEventListener('dblclick', (e) => {
      const h = e.target.closest && e.target.closest('.rsz');
      if (!h) return;
      e.preventDefault();
      fitColumn(Number(h.dataset.c));
    });
    ui.header.addEventListener('contextmenu', (e) => {
      const h = e.target.closest && e.target.closest('.hcell[data-c]');
      if (!h) return;
      e.preventDefault();
      openHeaderMenu(e.clientX, e.clientY, Number(h.dataset.c));
    });
    ui.header.addEventListener('click', (e) => {
      if (e.target.closest('.rsz') || suppressClick) return; // soltar a alça ou terminar um arraste não é um clique de ordenação
      if (e.target.closest('.hcell.rn')) { if (leaveEdits()) { selectAll(); ui.scroll.focus(); } return; } // o canto: seleciona tudo
      const h = e.target.closest('.hcell[data-c]');
      if (h && e.target.closest('.funnel')) { if (flt && flt.c === Number(h.dataset.c)) closeFilter(); else openFilter(Number(h.dataset.c)); return; }
      if (!h || busy) return;
      sortColumn(Number(h.dataset.c), 'cycle', e.shiftKey);
    });

    function openHeaderMenu(x, y, c) {
      commitEditor();
      const s = curSort().find((k) => k.column === cols[c].name);
      showMenu(
        [
          { label: t('Sort ascending'), run: () => sortColumn(c, 'asc', false), disabled: !!s && !s.desc && curSort().length === 1 },
          { label: t('Sort descending'), run: () => sortColumn(c, 'desc', false), disabled: !!s && s.desc && curSort().length === 1 },
          { label: t('Remove sorting from this column'), run: () => sortColumn(c, 'clear', false), disabled: !s },
          '-',
          { label: t('Filter this column…'), run: () => openFilter(c) },
          { label: t('Clear the filter of this column'), run: () => clearFilters(c), disabled: !filterOf(c) },
          '-',
          { label: t('Fit this column to content'), run: () => fitColumn(c) },
          { label: t('Fit all columns to content'), run: fitAll },
          { label: t('Restore automatic widths'), run: resetWidths, disabled: custom.map.size === 0 },
          { label: t('Restore column order'), run: resetOrder, disabled: G.isIdentityOrder(order) },
          '-',
          { label: t('Copy column name'), run: () => copyOut(cols[c].name) },
        ],
        x,
        y,
      );
    }

    // ---- menus (com submenus): cada nível é uma caixa própria, posicionada na raiz da grade e presa ao retângulo dela, então
    // nenhuma é cortada pela anterior nem sai da grade (num container baixo a caixa rola; `onMenu` diz ao dono quanto ela precisa) ----
    /** Fecha os submenus abertos além dos `keep` primeiros. */
    function closeSubs(keep) {
      clearTimeout(subTimer);
      while (subs.length > keep) { const b = subs.pop(); b._anchor.classList.remove('open'); b.remove(); }
    }
    /**
     * Põe a caixa no ponto (x, y) da janela, dentro da grade. `flipX` (submenu): sem espaço à direita, abre à esquerda deste x.
     * Guarda o pedido relativo à raiz (para recolocar quando o container muda de tamanho) e `_want`: até onde, a partir do topo do
     * container, a caixa iria inteira.
     */
    function placeBox(box, x, y, flipX) {
      const R0 = rootEl.getBoundingClientRect();
      box._rel = { x: x - R0.left, y: y - R0.top, flip: flipX === undefined ? undefined : flipX - R0.left };
      placeRel(box);
      box._want = Math.ceil(box._rel.y + (R0.top - container.getBoundingClientRect().top) + box._full + 4);
    }
    function placeRel(box) {
      const W = rootEl.clientWidth, H = rootEl.clientHeight, p = box._rel;
      box.style.maxHeight = 'none';
      const w = box.offsetWidth, full = box.offsetHeight;
      const h = Math.min(full, Math.max(24, H - 8));
      box.style.maxHeight = h + 'px';
      let left = p.x;
      if (left + w > W - 4) left = p.flip !== undefined ? p.flip - w + 2 : W - w - 4; // sem espaço à direita
      box.style.left = Math.max(0, left) + 'px';
      box.style.top = Math.max(0, Math.min(p.y, H - h - 4)) + 'px';
      box._full = full;
    }
    /** O container mudou de tamanho (ex.: o dono atendeu o `onMenu`): as caixas abertas voltam a ser postas como foram pedidas. */
    function replaceMenus() {
      if (ui.menu.hidden) return;
      for (const b of [ui.menu, ...subs]) if (b._rel) placeRel(b);
    }
    let menuOpen = false, menuNeed = 0, pickNeed = 0, sideNeed = 0, filterNeed = 0, needShown = false;
    /** Avisa o dono (`onMenu`) da altura de que os menus abertos precisam, ou de que fecharam. */
    function notifyMenu(open) {
      if (!open && !menuOpen) return;
      menuOpen = open;
      menuNeed = open ? Math.max(0, ...[ui.menu, ...subs].map((b) => b._want || 0)) : 0;
      reportNeed();
    }
    /** A lista de valores do editor de célula também precisa de espaço (0 = fechou ou não precisa). */
    function setPickNeed(need) {
      if (need === pickNeed) return;
      pickNeed = need;
      reportNeed();
    }
    /** E o painel de valor, enquanto está aberto. */
    function setSideNeed(need) {
      if (need === sideNeed) return;
      sideNeed = need;
      reportNeed();
    }
    /** E a lista de valores de um filtro de coluna. */
    function setFilterNeed(need) {
      if (need === filterNeed) return;
      filterNeed = need;
      reportNeed();
    }
    /** Um aviso só ao dono para menus, listas e painel: a maior altura pedida, ou "fechou" quando ninguém precisa mais. */
    function reportNeed() {
      if (!options.onMenu) return;
      const open = menuOpen || pickNeed > 0 || sideNeed > 0 || filterNeed > 0;
      if (!open && !needShown) return;
      needShown = open;
      try { options.onMenu(open, open ? Math.max(menuOpen ? menuNeed : 0, pickNeed, sideNeed, filterNeed) : 0); } catch (err) { /* o dono que trate o próprio erro */ }
    }
    // Clique fora fecha o menu: um ouvinte no documento só enquanto ele está aberto. O mousedown dentro de uma caixa de menu
    // é reconhecido aqui na raiz (dentro de um ShadowRoot o documento só vê o hospedeiro como alvo).
    let menuDown = null;
    function onDocDown(e) { if (e !== menuDown) closeMenu(); }
    rootEl.addEventListener('mousedown', (e) => {
      menuDown = e.target.closest && e.target.closest('.menu') ? e : null;
      filterDown = e.target.closest && e.target.closest('.colfilter, .funnel') ? e : null;
      lastActive = inst;
    }, true);
    rootEl.addEventListener('focusin', () => { lastActive = inst; });
    /** Sair de um item para outro sem submenu fecha os submenus depois de um instante (dá tempo de ir na diagonal até o submenu). */
    function dropSubs(level) { clearTimeout(subTimer); subTimer = setTimeout(() => closeSubs(level), 180); }
    function buildMenu(box, items, level) {
      const frag = doc.createDocumentFragment();
      for (const it of items) {
        if (it === '-') { const s = doc.createElement('div'); s.className = 'sep'; frag.appendChild(s); continue; }
        const d = doc.createElement('div');
        d.className = 'item' + (it.disabled ? ' disabled' : '') + (it.sub ? ' has-sub' : '') + (it.checked ? ' checked' : '');
        d.textContent = it.label;
        if (it.disabled) {
          d.addEventListener('mouseenter', () => dropSubs(level));
        } else if (it.sub) {
          const open = () => {
            clearTimeout(subTimer);
            if (subs[level] && subs[level]._anchor === d) { closeSubs(level + 1); return; } // já aberto: só fecha os de dentro
            closeSubs(level);
            openSub(d, it.sub, level);
          };
          d.addEventListener('mouseenter', open);
          d.addEventListener('click', open);
        } else {
          d.addEventListener('mouseenter', () => dropSubs(level));
          d.addEventListener('click', () => { closeMenu(); it.run(); });
        }
        frag.appendChild(d);
      }
      box.replaceChildren(frag);
    }
    function openSub(anchor, items, level) {
      const box = doc.createElement('div');
      box.className = 'menu sub';
      box._anchor = anchor;
      buildMenu(box, items, level + 1);
      box.addEventListener('mouseenter', () => clearTimeout(subTimer));
      anchor.classList.add('open');
      rootEl.appendChild(box);
      const a = anchor.getBoundingClientRect();
      placeBox(box, a.right - 2, a.top - 4, a.left); // sem espaço à direita: abre para o lado esquerdo
      subs.push(box);
      notifyMenu(true);
    }

    /** Abre o menu no ponto (x, y) da janela (preso dentro da grade). */
    function showMenu(items, x, y) {
      closeSubs(0);
      buildMenu(ui.menu, items, 0);
      ui.menu.hidden = false;
      placeBox(ui.menu, x, y);
      if (!menuOpen) doc.addEventListener('mousedown', onDocDown);
      notifyMenu(true);
    }

    // ---- menu de contexto ----
    function closeMenu() {
      closeSubs(0);
      ui.menu.hidden = true;
      ui.menu.replaceChildren();
      doc.removeEventListener('mousedown', onDocDown);
      notifyMenu(false);
    }

    // ---- copiar como / exportar: recorte (células, linhas, tudo) × formato ----
    const range = (a, b) => Array.from({ length: Math.max(0, b - a + 1) }, (_, i) => a + i);
    const rangeSpec = () => { const R = rect(); return { rows: range(R.r1, R.r2), pos: range(R.p1, R.p2) }; };
    /** As linhas (índices) e as posições de coluna que um recorte abrange. Linhas escolhidas pelo número valem inteiras. */
    function scopeSpec(scope) {
      const allPos = range(0, cols.length - 1);
      if (scope === 'all') return { rows: range(0, total() - 1), pos: allPos };
      if (selRows.size > 0) return { rows: targetRows(), pos: allPos };
      const R = rect();
      if (!R) return null;
      return { rows: range(R.r1, R.r2), pos: scope === 'rows' ? allPos : range(R.p1, R.p2) };
    }
    /** O recorte como colunas + linhas, na ordem da tela, com as alterações ainda não salvas (DEFAULT vira NULL). */
    function rowsData(scope) {
      const spec = scopeSpec(scope);
      if (!spec || !spec.rows.length) return null;
      const cs = spec.pos.map((p) => order[p]);
      return {
        columns: cs.map((c) => ({ name: cols[c].name, type: cols[c].type })),
        rows: spec.rows.map((r) => cs.map((c) => { const v = getVal(r, c); return v === undefined ? null : v; })),
      };
    }
    function sendRows(action, format, scope) {
      // exportar tudo não passa pelos dados da tela: a extensão já tem o resultado (ou lê a tabela) e aplica a ordem das colunas/linhas
      if (action === 'export' && scope === 'all') { lastRows = { action, format, scope }; post({ type: 'export', view: viewInfo(), format }); return; }
      const data = rowsData(scope);
      if (!data) return;
      lastRows = { action, format, scope, rows: data.rows.length, cols: data.columns.length };
      if (action === 'copy') copying = scopeSpec(scope);
      post({ type: 'rows', action, format, scope, data });
    }
    /** Os submenus "Copiar como" e "Exportar": primeiro o recorte (com a contagem), depois o formato. */
    function rowsMenu(action) {
      const formats = action === 'copy' ? G.COPY_FORMATS : G.EXPORT_FORMATS;
      return G.SCOPES.map((scope) => {
        const spec = scope === 'all' && action === 'export' ? { rows: { length: total() }, pos: { length: cols.length } } : scopeSpec(scope);
        const cells = spec ? spec.rows.length * spec.pos.length : 0;
        const label = scope === 'cells' ? t('Selected cells ({0})', num(cells))
          : scope === 'rows' ? t('Selected rows ({0})', num(spec ? spec.rows.length : 0))
          : action === 'export' && tbl ? t('Current page or whole table…')
          : tbl ? t('All rows on the page ({0})', num(total())) : t('All rows ({0})', num(total()));
        return { label, disabled: !spec || spec.rows.length === 0, sub: formats.map(([format, text]) => ({ label: text, run: () => sendRows(action, format, scope) })) };
      });
    }

    function openMenu(x, y, r, c) {
      const items = [];
      const name = cols[c].name;
      const v = getVal(r, c);
      const add = (label, run, disabled) => items.push({ label, run, disabled });
      if (ed && ed.editable) {
        add(t('Edit cell'), () => beginEdit(r, c), !canEdit(r, c));
        add(t('Set to NULL'), () => { if (hasMulti()) nullRange(); else if (cols[c].nullable) setCell(r, c, null); }, !canEdit(r, c) || !cols[c].nullable);
        items.push('-');
      }
      add(t('View value (panel)'), () => { openSide(); }, false);
      if (hasMulti()) {
        add(t('Copy selection'), () => copySelection(false));
        add(t('Copy selection with headers'), () => copySelection(true));
      } else {
        add(t('Copy cell'), () => copyOut(copyText(v), cellSpec(r, c)));
      }
      add(t('Copy row (JSON)'), () => {
        copyOut(G.jsonDoc(rowParts(r)), { rows: [r], pos: range(0, cols.length - 1) });
      });
      if (features.copyAs) items.push({ label: t('Copy as'), sub: rowsMenu('copy') }); // quem monta os formatos é a extensão
      if (features.export) items.push({ label: t('Export'), sub: rowsMenu('export') });
      if (rel) {
        const fks = rel.fks.map((f, i) => [f, i]).filter(([f]) => f.columns.includes(name));
        const incs = rel.incoming.map((f, i) => [f, i]).filter(([f]) => f.refColumns.includes(name));
        if (fks.length || incs.length) items.push('-');
        for (const [f, i] of fks) add(t('Peek at the referenced record: {0}', f.label), () => peekFor(r, c, i), valuesOf(r, f.columns).some((x) => x === null || x === undefined));
        for (const [f, i] of fks) add(t('Go to the referenced record: {0}', f.label), () => gotoFk(r, i), isNew(r) || valuesOf(r, f.columns).some((x) => x === null || x === undefined));
        for (const [f, i] of incs) add(t('Records that reference: {0}', f.label), () => gotoIncoming(r, i), isNew(r) || valuesOf(r, f.refColumns).some((x) => x === null || x === undefined));
      }
      if (ed && ed.editable && (ed.canInsert !== false || ed.canDelete !== false)) {
        items.push('-');
        if (ed.canInsert !== false) add(t('Insert row'), () => addRow());
        const many = targetRows().length > 1;
        if (ed.canDelete !== false) add(pend.deletes.has(r) ? t('Undo deletion') : many ? t('Delete selected rows') : t('Delete row'), () => deleteRows());
      }
      showMenu(items, x, y);
    }

    // ---- filtrar por coluna: o funil do cabeçalho ------------------------------------------------------------------------------
    // A lista dos valores da coluna, com uma caixa de texto que a filtra (expressão regular ou texto). A grade acompanha na hora: ficam
    // as linhas dos valores marcados. Vale para as linhas carregadas; as regras do texto e das marcas estão em gridlogic.js.
    const FOPT_H = 22, FLT_ROWS = 10; // altura de cada valor e quantos aparecem sem rolar
    let flt = null; // a lista aberta: { c, id, f, values: [{ key, n }], shown, hi, listH, timer, box, input, count, list, all, none }
    let filterDown = null; // o mousedown que caiu dentro da lista ou num funil (como menuDown)
    let statsBase = null; // o contador da barra sem os filtros: { rows?, rest, more, title? }

    const filterOf = (c) => { const f = custom.filters.get(colKey(c)); return G.isFiltering(f) ? f : null; };
    const filtersOn = () => cols.flatMap((_, c) => { const f = filterOf(c); return f ? [{ c, f }] : []; });
    const keyLabel = (key) => (key === null ? 'NULL' : key === '' ? t('(empty)') : key);
    /** O filtro em poucas palavras, para a dica do funil. */
    function filterText(f) {
      const some = [...f.set].slice(0, 5).map((k) => clipText(keyLabel(k), 40)).join(', ') + (f.set.size > 5 ? '…' : '');
      if (f.only) return some;
      return [f.q, f.set.size > 0 ? t('except {0}', some) : ''].filter(Boolean).join(' · ');
    }

    function funnel(c) {
      const b = el(doc, 'button', { class: 'funnel', tabindex: '-1', 'aria-haspopup': 'dialog' });
      const NS = 'http://www.w3.org/2000/svg';
      const svg = doc.createElementNS(NS, 'svg');
      for (const [k, v] of [['viewBox', '0 0 16 16'], ['width', '12'], ['height', '12'], ['aria-hidden', 'true']]) svg.setAttribute(k, v);
      const path = doc.createElementNS(NS, 'path');
      path.setAttribute('d', 'M2 3h12L9.5 8.6V13l-3-1.6V8.6z');
      svg.append(path);
      b.append(svg);
      b.dataset.c = String(c);
      return b;
    }
    /** Os funis das colunas filtradas ficam acesos, e a dica diz o que passa. */
    function paintFunnels() {
      for (const b of ui.header.querySelectorAll('.funnel')) {
        const c = Number(b.dataset.c), f = filterOf(c);
        b.classList.toggle('on', !!f);
        b.classList.toggle('open', !!flt && flt.c === c);
        b.title = f ? t('Filtered: {0}', filterText(f)) : t('Filter this column');
        b.setAttribute('aria-label', t('Filter the column {0}', cols[c].name));
      }
    }
    /** O contador ("12 de 200 linhas · 35 ms") e o botão que tira os filtros das colunas. */
    function showFiltered() {
      const on = mode === 'grid' || mode === 'table' ? filtersOn() : [];
      ui.unfilter.hidden = on.length === 0;
      ui.unfilter.title = ui.filterclear.title = on.length === 0 ? '' : t('Show all the loaded rows again. Filtered columns: {0}', on.map(({ c }) => cols[c].name).join(', '));
      ui.filterbar.hidden = features.toolbar || on.length === 0;
      ui.filtercount.textContent = t('{0} of {1}', num(rows.length), tn('{1} row', '{1} rows', origRows.length, num(origRows.length)));
      if (!statsBase) return;
      const all = statsBase.rows || tn('{1} row', '{1} rows', origRows.length, num(origRows.length));
      const count = on.length > 0 ? t('{0} of {1}', num(rows.length), all) : statsBase.rows;
      setStats([count, statsBase.rest].filter(Boolean).join(' · '), statsBase.more);
      if (statsBase.title) ui.stats.title = statsBase.title;
    }

    /** As alterações pendentes são guardadas pela posição da linha, que o filtro muda: primeiro salvar ou descartar (como ao ordenar). */
    function canFilter() {
      if (busy || !leaveEdits()) return false;
      if (pendingCount() === 0) return true;
      showNote(t('Save or discard the changes before filtering.'), 'warn');
      return false;
    }
    /** Põe na coluna `c` o filtro `f` (null = nenhum) e refaz as linhas da tela. A célula ativa continua na mesma linha, se ela ficou. */
    function setFilter(c, f) {
      if (f) custom.filters.set(colKey(c), f);
      else custom.filters.delete(colKey(c));
      refilter();
    }
    function refilter() {
      const keep = sel && !isNew(sel.r) ? { i: perm ? perm[sel.r] : sel.r, c: sel.c } : null;
      arrange();
      const r = keep ? (perm ? perm.indexOf(keep.i) : keep.i) : -1;
      sel = r >= 0 ? { r, c: keep.c } : null;
      rng = null; selRows = new Set(); anchor = null;
      peeks.closeAll();
      ui.scroll.scrollTop = 0;
      updateSizer();
      if (sel) ensureVisible(sel, true); // sem rolar para o lado: a lista fica embaixo do cabeçalho da coluna dela
      paintFunnels();
      showFiltered();
      showScreenNote();
      render();
      dataChanged();
      selectionChanged();
    }
    /** Tira o filtro de uma coluna, ou de todas. */
    function clearFilters(c) {
      closeFilter();
      if (!canFilter()) return;
      if (c === undefined) custom.filters.clear();
      else custom.filters.delete(colKey(c));
      refilter();
    }
    for (const b of [ui.unfilter, ui.filterclear]) b.addEventListener('click', () => { clearFilters(); ui.scroll.focus(); });

    function openFilter(c) {
      closeFilter();
      closeMenu();
      if (!canFilter()) return;
      const all = el(doc, 'button', { class: 'link', text: t('Select all') });
      const none = el(doc, 'button', { class: 'link', text: t('Clear') });
      const input = el(doc, 'input', { type: 'text', spellcheck: 'false', placeholder: t('Text or regular expression'), 'aria-label': t('Filter the column {0}', cols[c].name) });
      const count = el(doc, 'span', { class: 'fcount' });
      const list = el(doc, 'div', { class: 'flist', role: 'listbox', 'aria-multiselectable': 'true' }, [el(doc, 'div', { class: 'fall' })]);
      const part = tbl ? t('Filters the rows of this page. For the whole table, use the filter above the grid.')
        : lastRes && lastRes.truncated ? t('Filters the loaded rows. There are more in the database.') : '';
      const box = el(doc, 'div', { class: 'colfilter', role: 'dialog', 'aria-label': t('Filter the column {0}', cols[c].name) }, [
        input, el(doc, 'div', { class: 'facts' }, [all, none, el(doc, 'span', { class: 'spacer' }), count]), list, ...(part ? [el(doc, 'div', { class: 'fpart', text: part })] : []),
      ]);
      flt = { c, id: colKey(c), f: custom.filters.get(colKey(c)) || G.newFilter(), values: [], shown: [], hi: -1, listH: 0, timer: 0, box, input, count, list, all, none };
      input.value = flt.f.q;
      rootEl.appendChild(box);
      doc.addEventListener('mousedown', onFilterDown);
      relistFilter();
      paintFunnels();
      input.focus({ preventScroll: true });
      input.select();

      input.addEventListener('input', () => {
        flt.f = { ...flt.f, q: input.value };
        listValues();
        // a grade espera a pessoa parar de digitar (com muitas linhas, refazer a tela a cada letra atrasaria a digitação)
        clearTimeout(flt.timer);
        flt.timer = setTimeout(applyFilter, 110);
      });
      box.addEventListener('keydown', filterKey);
      const choose = (f) => { flt.f = f; applyFilter(); listValues(true); input.focus({ preventScroll: true }); };
      all.addEventListener('click', () => choose(G.tickAll(flt.f, listedKeys())));
      none.addEventListener('click', () => choose(G.tickNone(flt.f)));
      list.addEventListener('scroll', drawValues, { passive: true });
      list.addEventListener('mousedown', (e) => { if (e.target.closest('.fopt')) e.preventDefault(); }); // o foco fica na caixa de texto
      list.addEventListener('click', (e) => { const o = e.target.closest('.fopt'); if (o) tickValue(Number(o.dataset.i)); });
    }
    function onFilterDown(e) { if (e !== filterDown) closeFilter(); }
    /**
     * Fecha a lista. O que está marcado já vale; de uma busca que não filtra nada não fica rastro. `quiet`: a grade está trocando de
     * conteúdo (o cabeçalho e as linhas ainda são os de antes), então só guarda o filtro, sem refazer a tela.
     */
    function closeFilter(quiet) {
      if (!flt) return;
      if (flt.timer && !quiet) applyFilter();
      const { id, f, box, timer } = flt;
      flt = null;
      clearTimeout(timer);
      doc.removeEventListener('mousedown', onFilterDown);
      const keep = G.settleFilter(f);
      if (keep) custom.filters.set(id, keep);
      else custom.filters.delete(id);
      box.remove();
      setFilterNeed(0);
      if (!quiet) paintFunnels();
    }
    const listedKeys = () => flt.shown.map((v) => v.key);
    function applyFilter() {
      clearTimeout(flt.timer);
      flt.timer = 0;
      const now = custom.filters.get(colKey(flt.c));
      if (!G.isFiltering(now) && !G.isFiltering(flt.f)) return; // nada muda na grade
      setFilter(flt.c, flt.f);
    }
    function tickValue(i) {
      const v = flt.shown[i];
      if (!v) return;
      flt.f = G.toggleValue(flt.f, v.key, listedKeys());
      flt.hi = i;
      applyFilter();
      listValues(true);
    }
    /**
     * Lê os valores da coluna nas linhas que passam nos outros filtros. Ao abrir, os escolhidos vêm primeiro, mesmo os que não estão nas
     * linhas de agora (outra página, outro filtro). Se chegam linhas novas com a lista aberta, os que já estavam nela não mudam de lugar.
     */
    function relistFilter() {
      if (!flt) return;
      const { c, f, values: before } = flt;
      const found = new Map(G.distinctValues(origRows, c, cols[c].numeric, G.rowFilter(filtersOn().filter((s) => s.c !== c))).map((v) => [v.key, v]));
      const first = [];
      for (const key of before.length > 0 ? before.map((v) => v.key) : f.only ? f.set : []) {
        const v = found.get(key) || (f.only && f.set.has(key) ? { key, n: 0 } : null);
        if (v) first.push(v);
        found.delete(key);
      }
      flt.values = [...first, ...found.values()];
      flt.listH = Math.max(flt.listH, Math.max(1, Math.min(flt.values.length, FLT_ROWS)) * FOPT_H);
      listValues(before.length > 0);
    }
    /** Os valores que casam com o texto. `stay`: mantém a rolagem (só as marcas mudaram). */
    function listValues(stay) {
      const search = G.valueSearch(flt.f.q);
      flt.shown = flt.values.filter((v) => search(v.key));
      if (!stay) { flt.hi = -1; flt.list.scrollTop = 0; }
      const n = flt.shown.length, of = flt.values.length;
      flt.count.textContent = n === of ? tn('{1} value', '{1} values', of, num(of)) : t('{0} of {1}', num(n), num(of));
      flt.all.disabled = flt.none.disabled = n === 0;
      const all = flt.list.firstElementChild;
      all.style.height = n * FOPT_H + 'px';
      all.classList.toggle('empty', n === 0);
      placeFilter();
      drawValues();
    }
    /** Desenha só os valores à vista (uma coluna de códigos pode ter dezenas de milhares). */
    function drawValues() {
      if (!flt) return;
      const { f, shown, list, hi } = flt;
      const first = Math.max(0, Math.floor(list.scrollTop / FOPT_H) - 4);
      const last = Math.min(shown.length, Math.ceil((list.scrollTop + (list.clientHeight || flt.listH)) / FOPT_H) + 4);
      const kids = [];
      for (let i = first; i < last; i++) {
        const { key, n } = shown[i];
        const on = G.isTicked(f, key), text = keyLabel(key);
        const o = el(doc, 'div', { class: 'fopt' + (on ? ' on' : '') + (i === hi ? ' hi' : '') + (key === null || key === '' ? ' none' : ''), role: 'option', 'aria-selected': String(on) }, [
          el(doc, 'span', { class: 'box' }), el(doc, 'span', { class: 'ft', text: clipText(text, 300) }), el(doc, 'span', { class: 'fn', text: num(n) }),
        ]);
        o.dataset.i = String(i);
        o.style.top = i * FOPT_H + 'px';
        if (text.length > 24) o.title = clipText(text, 600);
        kids.push(o);
      }
      if (shown.length === 0) kids.push(el(doc, 'div', { class: 'fnone', text: t('No value matches.') }));
      list.firstElementChild.replaceChildren(...kids);
    }
    /** Embaixo do cabeçalho da coluna. Numa grade baixa sobe até caber e a lista encolhe; se o dono pode crescer, pede a altura a ele. */
    function placeFilter() {
      if (!flt) return;
      const { c, box, list, listH } = flt;
      const R0 = rootEl.getBoundingClientRect(), s = ui.scroll.getBoundingClientRect();
      const W = rootEl.clientWidth, H = rootEl.clientHeight;
      const x = s.left - R0.left + colLeft(c) - ui.scroll.scrollLeft;
      box.style.visibility = x + widths[c] <= RN_W || x >= s.right - R0.left ? 'hidden' : ''; // a coluna rolou para fora
      const w = Math.min(Math.max(280, Math.min(widths[c], 420)), W - 8);
      box.style.width = w + 'px';
      box.style.left = clamp(x, 0, Math.max(0, W - w - 4)) + 'px';
      list.style.height = listH + 'px';
      const rest = box.offsetHeight - listH; // a caixa de texto, os botões e o aviso
      const top = s.top - R0.top + HEAD_H, full = rest + listH, grows = !!options.onMenu;
      const h = grows ? full : Math.min(full, Math.max(rest + 3 * FOPT_H, H - top - 4), H - 4);
      // com poucos valores a lista encolhe, mas a caixa de texto fica onde está
      list.style.height = Math.max(FOPT_H, Math.min(h - rest, Math.max(1, flt.shown.length) * FOPT_H)) + 'px';
      box.style.top = Math.max(0, grows ? top : Math.min(top, H - h - 2)) + 'px';
      setFilterNeed(grows ? Math.ceil(R0.top - container.getBoundingClientRect().top + top + full + 4) : 0);
    }
    /** Setas andam nos valores, Enter marca o destacado; sem destaque, fecha com o que está na lista. Esc fecha. */
    function filterKey(e) {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); closeFilter(); ui.scroll.focus(); return; }
      if (e.target !== flt.input || e.isComposing) return;
      const step = { ArrowDown: 1, ArrowUp: -1, PageDown: FLT_ROWS, PageUp: -FLT_ROWS }[e.key];
      if (step) {
        e.preventDefault();
        if (flt.shown.length === 0) return;
        flt.hi = flt.hi < 0 ? 0 : clamp(flt.hi + step, 0, flt.shown.length - 1);
        const y = flt.hi * FOPT_H, l = flt.list;
        if (y < l.scrollTop) l.scrollTop = y;
        else if (y + FOPT_H > l.scrollTop + l.clientHeight) l.scrollTop = y + FOPT_H - l.clientHeight;
        drawValues();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (flt.hi >= 0) { tickValue(flt.hi); return; }
        const { f, shown } = flt;
        // depois de "Limpar", digitar e dar Enter fica com o que a busca achou
        if (f.only && f.q !== '' && shown.length > 0 && !shown.some((v) => G.isTicked(f, v.key))) { flt.f = G.tickAll(f, listedKeys()); applyFilter(); }
        closeFilter();
        ui.scroll.focus();
      }
    }

    // ---- buscar nas células ----------------------------------------------------------------------------------------------------
    const find = { open: false, q: '', cs: false, re: false, hits: [], set: new Set(), cur: -1, curKey: -1, capped: false, error: '' };
    let findTimer = 0;

    function openFind() {
      if (mode !== 'grid' && mode !== 'table') return;
      find.open = true;
      ui.find.hidden = false;
      ui.findbtn.classList.add('on');
      ui.findq.focus();
      ui.findq.select();
      scheduleRender(); // a faixa de busca tira altura da grade
      runFind();
    }
    function closeFind() {
      if (!find.open && find.set.size === 0) return;
      find.open = false;
      ui.find.hidden = true;
      ui.findbtn.classList.remove('on');
      find.hits = []; find.set = new Set(); find.cur = -1; find.curKey = -1; find.capped = false; find.error = '';
      paintMarks();
      scheduleRender();
      if (activeEl() === ui.findq) ui.scroll.focus();
    }
    /** `stay`: refaz a busca sem mudar o achado atual (os dados mudaram, não a consulta). */
    function runFind(stay) {
      find.q = ui.findq.value;
      const prevKey = find.curKey;
      const c = G.compileFind(find.q, { caseSensitive: find.cs, regex: find.re });
      find.error = c.error || '';
      ui.findq.classList.toggle('bad', !!c.error);
      if (!c.test) { find.hits = []; find.capped = false; }
      else {
        const res = G.findCells(total(), order, (r, cc) => cellText(getVal(r, cc)), c.test, FIND_MAX);
        find.hits = res.hits;
        find.capped = res.capped;
      }
      find.set = new Set(find.hits);
      let idx = -1;
      if (find.hits.length) {
        idx = stay && prevKey >= 0 ? find.hits.indexOf(prevKey) : -1;
        if (idx < 0) {
          // o primeiro achado a partir da célula ativa, na ordem de leitura; senão o primeiro
          const n = cols.length;
          idx = sel ? find.hits.findIndex((k) => { const hr = Math.floor(k / n), hc = k % n; return hr > sel.r || (hr === sel.r && posArr[hc] >= posArr[sel.c]); }) : 0;
          if (idx < 0) idx = 0;
        }
      }
      find.cur = idx;
      find.curKey = idx >= 0 ? find.hits[idx] : -1;
      updateFindCount();
      paintMarks();
      if (!stay && idx >= 0) revealKey(find.curKey);
    }
    function updateFindCount() {
      const n = find.hits.length;
      ui.findcount.title = find.error;
      ui.findcount.textContent = find.error ? t('Invalid expression') : !find.q ? '' : n === 0 ? t('Nothing found') : t('{0} of {1}', find.cur + 1, num(n)) + (find.capped ? '+' : '');
    }
    const keyCell = (k) => ({ r: Math.floor(k / cols.length), c: k % cols.length });
    function revealKey(k) { ensureVisible(keyCell(k)); }
    /** Enter / Shift+Enter: vai para o achado seguinte/anterior e seleciona a célula. */
    function stepFind(dir) {
      const n = find.hits.length;
      if (!n) return;
      find.cur = (find.cur + dir + n) % n;
      find.curKey = find.hits[find.cur];
      const cell = keyCell(find.curKey);
      sel = cell; rng = null;
      updateFindCount();
      ensureVisible(cell);
      selectionChanged();
    }
    ui.findq.addEventListener('input', () => { clearTimeout(findTimer); findTimer = setTimeout(() => runFind(), 110); });
    ui.findq.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); clearTimeout(findTimer); if (find.q !== ui.findq.value) runFind(); stepFind(e.shiftKey ? -1 : 1); }
      else if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
    });
    ui.findcase.addEventListener('click', () => { find.cs = !find.cs; ui.findcase.classList.toggle('on', find.cs); runFind(); ui.findq.focus(); });
    ui.findre.addEventListener('click', () => { find.re = !find.re; ui.findre.classList.toggle('on', find.re); runFind(); ui.findq.focus(); });
    ui.findnext.addEventListener('click', () => stepFind(1));
    ui.findprev.addEventListener('click', () => stepFind(-1));
    ui.findclose.addEventListener('click', closeFind);
    ui.findbtn.addEventListener('click', () => (find.open ? closeFind() : openFind()));

    // ---- painel de valor: a linha inteira, em campos (a coluna selecionada completa) ou como um objeto JSON --------------------
    const PREVIEW_MAX = 1000; // caracteres das outras colunas (a folha de estilo mostra até 4 linhas; clicar mostra o valor todo)
    const SIDE_NEED = 320; // altura que o painel pede numa grade baixa (saída de notebook com poucas linhas)
    const side = { open: false, json: false, editing: null, w: 360, at: '' }; // json: a linha em JSON; at: a célula que o painel já trouxe à vista

    function openSide() {
      side.open = true;
      ui.side.hidden = false;
      ui.split.hidden = false;
      ui.sidetoggle.classList.add('on');
      ui.side.style.width = side.w + 'px';
      refreshSide();
    }
    function closeSide() {
      if (!side.open) return;
      closeSideEdit();
      side.open = false;
      ui.side.hidden = true;
      ui.split.hidden = true;
      ui.sidetoggle.classList.remove('on');
      setSideNeed(0);
    }
    const toggleSide = () => (side.open ? closeSide() : openSide());

    const KIND_LABEL = { json: 'JSON', jsontext: t('Text with JSON'), text: t('Text'), scalar: t('Value'), null: 'NULL', default: 'DEFAULT' };
    function fullFormatted(v) {
      return typeof v === 'object' && v !== null ? JSON.stringify(v, null, 2) : G.prettyJson(String(v).trim());
    }
    /** Uma coluna da linha: nome, tipo e valor. O da selecionada vem inteiro (#sidebody, com a contagem em #sidemeta); o das outras, o começo. */
    function sideField(c) {
      const cur = c === sel.c;
      const head = el(doc, 'div', { class: 'sfh' }, [
        Object.assign(doc.createElement('span'), { className: 'sfn', textContent: cols[c].name }),
        Object.assign(doc.createElement('span'), { className: 'ty', textContent: cols[c].type }),
      ]);
      const field = el(doc, 'div', { class: 'sf' + (cur ? ' cur' : '') + (ed && isDirty(sel.r, c) ? ' dirty' : '') }, [head]);
      field.dataset.c = String(c);
      if (cur) {
        head.append(ui.sidemeta);
        field.append(ui.sidebody);
      } else {
        const v = getVal(sel.r, c);
        const value = el(doc, 'div', { class: 'sfv' + (v === null || v === undefined ? ' isnull' : '') });
        value.textContent = cellText(v).slice(0, PREVIEW_MAX);
        field.append(value);
      }
      return field;
    }
    /** Traz a coluna selecionada à vista: inteira, se couber; senão a partir do nome dela. */
    function revealField() {
      const f = ui.sidefields.querySelector('.sf.cur, .jf.cur');
      const box = ui.sidefields.getBoundingClientRect(), b = f.getBoundingClientRect();
      if (b.top < box.top || b.height > box.height) ui.sidefields.scrollTop += b.top - box.top;
      else if (b.bottom > box.bottom) ui.sidefields.scrollTop += b.bottom - box.bottom;
    }
    /** Numa grade baixa o painel pede espaço ao dono, até SIDE_NEED. Só cresce enquanto está aberto: a saída não fica pulando a cada linha. */
    function askSideRoom() {
      const first = ui.sidefields.firstElementChild.getBoundingClientRect(), last = ui.sidefields.lastElementChild.getBoundingClientRect();
      const want = ui.side.firstElementChild.offsetHeight + (last.bottom - first.top) + ui.side.lastElementChild.offsetHeight; // título, colunas, botões
      setSideNeed(Math.max(sideNeed, rootEl.offsetHeight - ui.main.offsetHeight + Math.min(SIDE_NEED, Math.ceil(want))));
    }
    /** A linha `r` como JSON, um pedaço por coluna, na ordem da tela. */
    const rowParts = (r) => G.rowJson(order.map((c) => cols[c].name), order.map((c) => getVal(r, c)));
    /** Os pedaços de um JSON com cor. */
    function colored(text) {
      return G.jsonTokens(text).map(([kind, part]) => el(doc, 'span', { class: 'j-' + kind, text: part }));
    }
    /** A linha inteira como um documento JSON; o pedaço da coluna selecionada fica destacado. */
    function sideJson() {
      const parts = rowParts(sel.r);
      const paint = parts.reduce((n, p) => n + p.length, 0) <= G.COLOR_MAX;
      const box = el(doc, 'pre', { id: 'sidejsondoc' }, [el(doc, 'div', { class: 'j-p', text: '{' })]);
      let left = G.VIEW_MAX;
      for (let p = 0; p < parts.length && left > 0; p++) {
        const text = parts[p].slice(0, left);
        left -= text.length;
        const part = el(doc, 'div', { class: 'jf' + (order[p] === sel.c ? ' cur' : '') }, paint ? colored(text) : [text]);
        part.dataset.c = String(order[p]);
        box.append(part);
      }
      box.append(el(doc, 'div', left > 0 ? { class: 'j-p', text: '}' } : { class: 'cut', text: t('… showing the first {0} characters; "Copy JSON" takes all of it.', num(G.VIEW_MAX)) }));
      return box;
    }
    /** Mostra o conteúdo no painel, mantendo a rolagem; ao trocar de célula (ou de visão), traz a coluna dela à vista. */
    function fillSide(...kids) {
      const top = ui.sidefields.scrollTop;
      ui.sidefields.replaceChildren(...kids);
      ui.sidefields.scrollTop = top;
      askSideRoom();
      const at = [sel.r, sel.c, side.json].join(':');
      if (side.at !== at) revealField();
      side.at = at;
    }
    function refreshSide() {
      if (!side.open || side.editing) return;
      ui.sidefields.hidden = false;
      ui.sidetext.hidden = true;
      ui.sidejson.hidden = false;
      ui.sidejson.classList.toggle('on', side.json);
      ui.sidejson.setAttribute('aria-pressed', String(side.json));
      ui.sidebody.className = '';
      ui.sideerr.textContent = '';
      ui.sidecopy.hidden = false;
      ui.sidecopy.textContent = side.json ? t('Copy JSON') : t('Copy value');
      ui.sidecopy.title = side.json ? t('Copy the whole row as JSON') : t('Copy the value of the selected column as it is');
      ui.sideapply.hidden = true;
      ui.sidecancel.hidden = true;
      if (!sel || sel.r >= total()) {
        ui.sidetitle.textContent = t('Value');
        ui.sidemeta.textContent = '';
        ui.sidebody.className = 'empty';
        ui.sidebody.textContent = t('Select a row or a cell to see all the values of the row (long text, multiple lines, JSON).');
        ui.sidefields.replaceChildren(ui.sidebody);
        side.at = '';
        ui.sidecopy.disabled = true; ui.sidecopyfmt.hidden = true; ui.sideedit.hidden = true;
        return;
      }
      ui.sidetitle.textContent = isNew(sel.r) ? t('New row') : t('Row {0}', sel.r + 1); // o número que a grade mostra ao lado da linha
      if (side.json) {
        ui.sidecopy.disabled = false; ui.sidecopyfmt.hidden = true; ui.sideedit.hidden = true;
        fillSide(sideJson());
        return;
      }
      const v = getVal(sel.r, sel.c);
      const d = G.describeValue(v);
      const parts = [KIND_LABEL[d.kind] || ''];
      if (d.kind === 'default') parts[0] = t('DEFAULT (the database default value)');
      if (d.kind !== 'null' && d.kind !== 'default') {
        parts.push(tn('{1} character', '{1} characters', d.length, num(d.length)));
        if (d.lines > 1) parts.push(t('{0} lines', num(d.lines)));
        if (d.bytes !== d.length) parts.push(t('{0} bytes', num(d.bytes)));
      }
      ui.sidemeta.textContent = parts.join(' · ');
      if (d.kind === 'null' || d.kind === 'default') ui.sidebody.className = 'isnull';
      if (d.colorize) ui.sidebody.replaceChildren(...colored(d.shown));
      else ui.sidebody.textContent = d.shown;
      if (d.truncated) ui.sidebody.append('\n\n' + t('… showing the first {0} characters; "Copy value" takes all of it.', num(G.VIEW_MAX)));
      ui.sidecopy.disabled = d.kind === 'null' || d.kind === 'default';
      ui.sidecopyfmt.hidden = d.kind !== 'json' && d.kind !== 'jsontext';
      ui.sideedit.hidden = !canEdit(sel.r, sel.c);
      fillSide(...order.map(sideField));
    }

    function startSideEdit(typed) {
      if (!sel || !canEdit(sel.r, sel.c)) return;
      const v = getVal(sel.r, sel.c);
      const isObj = typeof v === 'object' && v !== null;
      const initial = isObj ? JSON.stringify(v, null, 2) : G.editText(v);
      let text = typed !== undefined ? typed : initial;
      if (isObj && typed !== undefined) { try { text = JSON.stringify(JSON.parse(typed), null, 2); } catch { /* fica como digitado */ } }
      side.editing = { r: sel.r, c: sel.c, json: isObj, initial };
      side.at = ''; // ao voltar, a lista mostra de novo a coluna editada
      ui.sidetitle.replaceChildren(cols[sel.c].name, Object.assign(doc.createElement('span'), { className: 'ty', textContent: cols[sel.c].type }));
      ui.sidefields.hidden = true;
      ui.sidetext.hidden = false;
      ui.sidetext.value = text;
      ui.sidejson.hidden = true;
      ui.sidecopy.hidden = true; ui.sidecopyfmt.hidden = true; ui.sideedit.hidden = true;
      ui.sideapply.hidden = false; ui.sidecancel.hidden = false;
      ui.sideerr.textContent = '';
      ui.sidetext.focus();
      ui.sidetext.setSelectionRange(text.length, text.length);
    }
    function sideError(text) {
      ui.sideerr.textContent = text;
      ui.sideerr.title = text; // a faixa corta com reticências: o texto inteiro fica no tooltip
    }
    function endSideEdit() {
      side.editing = null;
      refreshSide();
    }
    function closeSideEdit() {
      if (side.editing) endSideEdit();
    }
    /** Aplica o texto do painel à célula; false (e a mensagem no painel) se for inválido. */
    function commitSideEdit() {
      if (!side.editing) return true;
      const { r, c, json, initial } = side.editing;
      const text = ui.sidetext.value;
      if (text === initial) { endSideEdit(); return true; }
      let out = text;
      if (json) {
        try { out = JSON.stringify(JSON.parse(text)); } catch (e) { sideError(t('Invalid JSON: {0}', e.message)); return false; }
      }
      const err = applyText(r, c, out);
      if (err) { sideError(err); return false; }
      endSideEdit();
      return true;
    }
    ui.sidetoggle.addEventListener('click', toggleSide);
    ui.sideclose.addEventListener('click', closeSide);
    ui.sidejson.addEventListener('click', () => { side.json = !side.json; refreshSide(); });
    // clicar numa coluna do painel leva a seleção da grade para ela (menos quando o clique terminou de marcar um trecho do texto)
    ui.sidefields.addEventListener('click', (e) => {
      const f = e.target.closest('.sf, .jf');
      if (!f || !sel || f.classList.contains('cur')) return;
      const root = rootEl.getRootNode(); // num ShadowRoot, a seleção de texto é a dele
      const text = (root.getSelection ? root : doc).getSelection();
      if ((text && !text.isCollapsed) || !leaveEdits()) return;
      placeSel({ r: sel.r, c: Number(f.dataset.c) }, false);
      ui.scroll.focus();
    });
    ui.sidecopy.addEventListener('click', () => {
      if (!sel) return;
      if (side.json) copyOut(G.jsonDoc(rowParts(sel.r)), { rows: [sel.r], pos: range(0, cols.length - 1), side: true });
      else copyOut(copyText(getVal(sel.r, sel.c)), { ...cellSpec(sel.r, sel.c), side: true });
    });
    ui.sidecopyfmt.addEventListener('click', () => { if (sel) copyOut(fullFormatted(getVal(sel.r, sel.c)), { ...cellSpec(sel.r, sel.c), side: true }); });
    ui.sideedit.addEventListener('click', () => startSideEdit());
    ui.sideapply.addEventListener('click', () => commitSideEdit());
    ui.sidecancel.addEventListener('click', () => { endSideEdit(); ui.scroll.focus(); });
    ui.sidetext.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); commitSideEdit(); }
      else if (e.key === 'Escape') { e.preventDefault(); endSideEdit(); ui.scroll.focus(); }
    });
    ui.sidetext.addEventListener('input', () => { ui.sideerr.textContent = ''; });

    // divisória arrastável entre a grade e o painel
    let sd = null;
    ui.split.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      sd = { x: e.clientX, w: side.w };
      ui.split.classList.add('active');
      rootEl.classList.add('resizing');
      trackDrag();
    });
    function moveSplitDrag(e) {
      if (!sd) return;
      if (e.buttons === 0) return endSplitDrag();
      side.w = clamp(sd.w - (e.clientX - sd.x), 220, Math.max(260, Math.floor(ui.main.clientWidth * 0.75)));
      ui.side.style.width = side.w + 'px';
    }
    function endSplitDrag() {
      if (!sd) return;
      sd = null;
      ui.split.classList.remove('active');
      rootEl.classList.remove('resizing');
      scheduleRender();
    }

    // ---- selecionar um intervalo arrastando o mouse ----------------------------------------------------------------------------
    let rd = null; // { x, y, last, timer } durante o arraste
    const cellAtPoint = (clientX, clientY) => {
      const b = ui.scroll.getBoundingClientRect();
      const y = clientY - b.top + ui.scroll.scrollTop - HEAD_H;
      const x = clientX - b.left + ui.scroll.scrollLeft - RN_W;
      const from = pageFirst();
      return { r: clamp(from + Math.floor(y / ROW_H), from, Math.max(from, pageEnd() - 1)), c: order[G.positionAtX(widths, order, Math.max(0, x))] };
    };
    function moveRangeDrag(e) {
      if (!rd) return;
      if (e.buttons === 0) return endRangeDrag();
      rd.x = e.clientX; rd.y = e.clientY;
      extendTo(cellAtPoint(e.clientX, e.clientY));
      const b = ui.scroll.getBoundingClientRect();
      const dy = e.clientY < b.top + HEAD_H + 10 ? -1 : e.clientY > b.bottom - 14 ? 1 : 0;
      const dx = e.clientX < b.left + RN_W + 10 ? -1 : e.clientX > b.right - 14 ? 1 : 0;
      clearInterval(rd.timer);
      rd.timer = dx || dy ? setInterval(() => { ui.scroll.scrollTop += dy * ROW_H; ui.scroll.scrollLeft += dx * 24; extendTo(cellAtPoint(rd.x, rd.y)); }, 40) : 0;
    }
    function extendTo(cell) {
      if (!sel) return;
      const next = cell.r === sel.r && cell.c === sel.c ? null : cell;
      if ((next === null && rng === null) || (next && rng && next.r === rng.r && next.c === rng.c)) return;
      rng = next;
      selectionChanged();
    }
    function endRangeDrag() {
      if (!rd) return;
      clearInterval(rd.timer);
      rd = null;
    }

    // ---- mensagens da extensão ----
    function onMessage(msg) {
      if (disposed || !msg || typeof msg !== 'object') return;
      if (msg.type === 'running') {
        setMode('running', msg.title);
        showRunning(msg);
      } else if (msg.type === 'result') {
        showResult(msg);
      } else if (msg.type === 'table') {
        showTable(msg);
      } else if (msg.type === 'table:status') {
        busy = false;
        updateButtons();
        showNote(msg.message, msg.level);
        if (msg.rendered) postRendered();
        else if (TEST) post(snapshot());
      } else if (msg.type === 'copied') {
        flashCopied();
      } else if (msg.type === 'peek:result' || msg.type === 'peek:error') {
        peeks.receive(msg);
      } else if (msg.type === 'error') {
        cols = []; rows = []; origRows = []; lastRes = null; tbl = null; ed = null; rel = null; editNote = ''; busy = false; pend = fresh(); sel = null; rng = null; perm = null; resLimit = null; setOrder([]);
        closeEditor(); closeSideEdit(); closeMenu(); peeks.closeAll();
        setMode('error', msg.title);
        ui.note.textContent = msg.message;
        post({ type: 'rendered', mode: 'error', visibleRows: 0, columns: 0 });
      } else if (msg.type === 'prefs') {
        if (features.page && typeof msg.notebookPageSize === 'number' && msg.notebookPageSize !== pageSize) setPageSize(msg.notebookPageSize);
        if (msg.maxRows && msg.previewRows) prefLimits = { maxRows: msg.maxRows, previewRows: msg.previewRows, allRowsLimit: msg.allRowsLimit || prefLimits.allRowsLimit };
        refreshLimit();
      } else if (msg.type === '__test' && TEST) {
        runTest(msg);
      }
    }

    // ---- limite de linhas: botão, menu e o contador "200+" ----
    /** O contador da barra; com `more` (resultado cortado) ele chama atenção e abre o menu do limite ao clicar. */
    function setStats(text, more) {
      ui.stats.textContent = text;
      ui.stats.classList.toggle('more', more);
      ui.stats.title = more ? t('There are more rows in the database: click to change the limit') : '';
    }
    /** O limite que vale para o que está na tela: o tamanho da página (aba de dados), o do resultado, ou o da configuração. */
    const curLimit = () => (tbl ? { rows: tbl.pageSize, all: !!tbl.pageAll } : resLimit || prefLimits.maxRows);
    function refreshLimit() {
      const l = curLimit();
      const shown = l.all ? t('all') : num(l.rows);
      ui.limit.textContent = (tbl ? t('Per page: {0}', shown) : t('Limit: {0}', shown)) + ' \u25BE';
      ui.limit.title = tbl ? t('Rows per page: click to change') : t('How many rows the query returns: click to change (the query is repeated if there are more rows)');
    }
    /** `dirty`: há alterações pendentes (aba de dados ou resultado editável); a extensão decide se pergunta antes de reler. */
    function setLimit(value) {
      if (busy) return;
      lastLimitMsg = { value };
      post({ type: 'limit', value, dirty: !!ed && pendingCount() > 0 });
    }
    function openLimitMenu(anchor) {
      commitEditor();
      const l = curLimit();
      const items = G.limitChoices(l.all ? 0 : l.rows).map((n) => ({ label: num(n), checked: !l.all && l.rows === n, run: () => setLimit(n) }));
      items.push('-');
      items.push({ label: t('Other value…'), run: () => setLimit('ask') });
      items.push({ label: t('All rows (up to {0})', num(prefLimits.allRowsLimit)), checked: l.all, run: () => setLimit('all') });
      const b = anchor.getBoundingClientRect();
      showMenu(items, b.left, b.bottom + 2);
    }
    ui.limit.addEventListener('click', () => openLimitMenu(ui.limit));
    ui.stats.addEventListener('click', () => { if (features.limit && ui.stats.classList.contains('more')) openLimitMenu(ui.stats); });

    ui.pgprev.addEventListener('click', () => setPage(page - 1));
    ui.pgnext.addEventListener('click', () => setPage(page + 1));
    ui.pgsize.addEventListener('click', () => {
      const items = [10, 25, 50, 100].map((n) => ({ label: num(n), checked: pageSize === n, run: () => choosePageSize(n) }));
      items.push('-', { label: t('No pages (scroll)'), checked: pageSize === 0, run: () => choosePageSize(0) });
      const b = ui.pgsize.getBoundingClientRect();
      showMenu(items, b.left, b.bottom + 2);
    });
    /** Escolha da pessoa: vale aqui já e vira a configuração (as outras saídas recebem pelas preferências). */
    function choosePageSize(n) {
      setPageSize(n);
      post({ type: 'pref', key: 'notebookPageSize', value: n });
    }

    // Rolar a grade fecha o menu, menos a rolagem que o próprio navegador faz quando o container muda de tamanho (ex.: o dono
    // aumentou a saída do notebook para o menu caber).
    let resizedAt = -1e9;
    const now = () => (win.performance ? win.performance.now() : Date.now());
    ui.scroll.addEventListener('scroll', () => { if (now() - resizedAt > 150) closeMenu(); scheduleRender(); }, { passive: true });
    // O tamanho que vale é o do container (não o da janela): várias grades, saídas de notebook com altura própria.
    const ro = typeof win.ResizeObserver === 'function' ? new win.ResizeObserver(() => { resizedAt = now(); scheduleRender(); replaceMenus(); placePick(); placeFilter(); }) : null;
    if (ro) ro.observe(container);
    else win.addEventListener('resize', scheduleRender);
    ui.cancel.addEventListener('click', () => post({ type: 'cancel' }));
    ui.runcancel.addEventListener('click', () => post({ type: 'cancel' }));
    ui.cmdcopy.addEventListener('click', () => copyOut(cmdFull));
    /** O que está na tela: a ordem das colunas e as linhas (ordenação e filtros; `of`: de quantas), para exportar do jeito que se vê. */
    const viewInfo = () => ({ order: order.slice(), perm: perm ? perm.slice() : null, ...(rows.length < origRows.length ? { of: origRows.length } : {}) });
    ui.exp.addEventListener('click', () => post({ type: 'export', view: viewInfo() }));
    ui.copy.addEventListener('click', () => { const all = scopeSpec('all'); copyOut(specText(all, true), all); });

    ui.refresh.addEventListener('click', () => requestLoad({}));
    ui.prev.addEventListener('click', () => requestLoad({ page: Math.max(0, tbl.page - 1), filter: tbl.filter }));
    ui.next.addEventListener('click', () => requestLoad({ page: tbl.page + 1, filter: tbl.filter }));
    ui.filter.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); requestLoad({ page: 0 }); } });
    ui.add.addEventListener('click', () => { addRow(); ui.scroll.focus(); }); // o foco vai para a linha nova (Enter/digitar editam)
    ui.del.addEventListener('click', deleteRows);
    ui.save.addEventListener('click', save);
    ui.discard.addEventListener('click', discard);

    ui.rows.addEventListener('mousedown', (e) => {
      if (e.button === 2) return; // o menu de contexto cuida do botão direito
      closeMenu();
      const rn = e.target.closest('.cell[data-rn]');
      if (rn) {
        if (!leaveEdits()) return;
        const r = Number(rn.dataset.rn);
        if (e.shiftKey && anchor !== null) selRows = new Set(Array.from({ length: Math.abs(r - anchor) + 1 }, (_, i) => Math.min(r, anchor) + i));
        else if (e.ctrlKey || e.metaKey) { selRows = new Set(selRows); selRows.has(r) ? selRows.delete(r) : selRows.add(r); anchor = r; }
        else { selRows = new Set([r]); anchor = r; }
        sel = { r, c: sel ? sel.c : order[0] };
        rng = null;
        ui.scroll.focus();
        updateButtons();
        render();
        selectionChanged();
        return;
      }
      const cell = e.target.closest('.cell[data-r]');
      if (!cell) return;
      const r = Number(cell.dataset.r), c = Number(cell.dataset.c);
      if ((e.ctrlKey || e.metaKey) && rel && cols[c].fk) {
        const i = rel.fks.findIndex((f) => f.columns.includes(cols[c].name));
        if (i >= 0 && !isNew(r)) { gotoFk(r, i); e.preventDefault(); return; }
      }
      if (!leaveEdits()) return;
      const hadRows = selRows.size > 0;
      selRows = new Set();
      if (e.shiftKey && sel) { rng = r === sel.r && c === sel.c ? null : { r, c }; }
      else { sel = { r, c }; rng = null; anchor = r; }
      rd = { x: e.clientX, y: e.clientY, timer: 0 };
      trackDrag();
      ui.scroll.focus();
      if (hadRows) render();
      selectionChanged();
      // o ícone de relacionamento da célula (aparece ao passar o mouse ou com a célula selecionada): espia o registro apontado
      if (e.button === 0 && !e.shiftKey && e.target.closest('.fkgo')) peekFor(r, c, undefined, true); // de novo no mesmo ícone: fecha
    });

    // Duplo clique: edita o valor que já está na célula, com o cursor onde se clicou (ajuste pontual, sem reescrever).
    // Em célula que não se edita (resultado de consulta, somente leitura) abre o painel de valor.
    ui.rows.addEventListener('dblclick', (e) => {
      const cell = e.target.closest('.cell[data-r]');
      if (!cell) return;
      const r = Number(cell.dataset.r), c = Number(cell.dataset.c);
      if (canEdit(r, c)) beginEdit(r, c, undefined, caretAtPoint(cell, e.clientX, r, c));
      else { openSide(); }
    });

    ui.rows.addEventListener('contextmenu', (e) => {
      const cell = e.target.closest('.cell[data-r]');
      if (!cell) return;
      e.preventDefault();
      const r = Number(cell.dataset.r), c = Number(cell.dataset.c);
      if (!leaveEdits()) return;
      const R = rect();
      const inside = R && R.multi && r >= R.r1 && r <= R.r2 && posArr[c] >= R.p1 && posArr[c] <= R.p2;
      if (!inside) { sel = { r, c }; rng = null; }
      if (!selRows.has(r)) selRows = new Set();
      updateButtons();
      render();
      selectionChanged();
      openMenu(e.clientX, e.clientY, r, c);
    });

    // Atalhos que valem com o foco em qualquer lugar da grade (células, barra de ferramentas) ou em lugar nenhum (body: vão para a
    // grade do último clique/foco), menos dentro de campos de texto. Com o foco em outra grade, ela é que responde.
    function shortcut(e) {
      if (disposed || e.defaultPrevented || (mode !== 'grid' && mode !== 'table') || rootEl.classList.contains('charting')) return; // `charting`: um gráfico está no lugar da grade
      const focused = e.target;
      if (focused && (focused.tagName === 'INPUT' || focused.tagName === 'TEXTAREA')) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); openFind(); }
      else if (e.altKey && e.key === 'Enter') { e.preventDefault(); toggleSide(); }
      else if (e.key === 'Escape' && peeks.closeTop()) e.preventDefault();
      else if (e.altKey && e.key === 'F12' && sel) { e.preventDefault(); peekFor(sel.r, sel.c, undefined, true); } // como o "Peek Definition" do VS Code (de novo: fecha)
    }
    rootEl.addEventListener('keydown', shortcut);
    function onBodyKey(e) {
      if (lastActive === inst && (e.target === doc.body || e.target === doc.documentElement)) shortcut(e);
    }
    doc.addEventListener('keydown', onBodyKey);

    ui.scroll.addEventListener('keydown', (e) => {
      if (e.target !== ui.scroll) return; // teclas do editor de célula não passam por aqui
      const mod = e.ctrlKey || e.metaKey;
      if (e.key === 'Escape') {
        closeMenu();
        if (peeks.closeTop()) { e.preventDefault(); return; } // fecha primeiro o painel do registro referenciado
        if (find.open) { closeFind(); return; }
        selRows = new Set(); rng = null; render(); selectionChanged();
        return;
      }
      if (!total() || !cols.length) return;
      if (mod && e.key.toLowerCase() === 'a') { e.preventDefault(); selectAll(); return; }
      if (mod && e.key.toLowerCase() === 'c' && sel) { e.preventDefault(); copySelection(false); return; }
      if (mod && e.key.toLowerCase() === 's' && ed && ed.editable) { e.preventDefault(); save(); return; }
      if (sel && ed && ed.editable && !mod && !e.altKey) {
        if (e.key === 'Enter' || e.key === 'F2') { e.preventDefault(); beginEdit(sel.r, sel.c); return; } // cursor no fim: ajusta o que já está lá
        if (e.key === 'Delete') {
          if (hasMulti()) { e.preventDefault(); nullRange(); return; }
          if (canEdit(sel.r, sel.c) && cols[sel.c].nullable) { e.preventDefault(); setCell(sel.r, sel.c, null); return; }
        }
        if (e.key.length === 1 && canEdit(sel.r, sel.c)) { e.preventDefault(); beginEdit(sel.r, sel.c, e.key); return; } // digitar substitui o valor
      }
      const d = {
        ArrowDown: [1, 0], ArrowUp: [-1, 0], ArrowRight: [0, 1], ArrowLeft: [0, -1], PageDown: [10, 0], PageUp: [-10, 0],
        Tab: [0, e.shiftKey ? -1 : 1], Home: [0, -cols.length], End: [0, cols.length],
      }[e.key];
      if (!d || (e.key === 'Tab' && !sel)) return; // sem célula ativa o Tab segue o foco normal
      e.preventDefault();
      const extend = e.shiftKey && e.key !== 'Tab';
      if (!extend) selRows = new Set();
      if (mod && (e.key === 'Home' || e.key === 'End')) { moveSel(e.key === 'Home' ? -total() : total(), d[1], extend); return; }
      moveSel(d[0], d[1], extend);
    });

    // ---- ganchos de teste (só existem quando a extensão roda sob os testes de integração) ----
    function snapshot() {
      const shown = [];
      for (let r = 0; r < Math.min(total(), 8); r++) shown.push(cols.map((_, c) => cellText(getVal(r, c))));
      const pk = editor && editor.pick;
      const pickState = pk ? { shown: pk.shown.map((k) => pk.options[k].label), hi: pk.hi, up: pk.up, cur: [...pk.box.querySelectorAll('.opt.cur')].map((d) => d.textContent), empty: !!pk.box.querySelector('.empty') } : null;
      const edState = editor ? { tag: editor.input.tagName, value: editor.input.value, start: editor.input.selectionStart, end: editor.input.selectionEnd, r: editor.r, col: cols[editor.c].name, pick: pickState } : null;
      return {
        type: 'test:state', mode, running: !ui.run.hidden, runText: ui.run.hidden ? '' : ui.runtext.textContent, runSql: ui.run.hidden ? '' : ui.runsql.textContent, cmd: ui.cmd.hidden ? '' : ui.cmdtext.textContent, rows: rows.length, inserts: pend.inserts.length, deletes: [...pend.deletes],
        editable: !!(ed && ed.editable), editNote, busy, editInToolbar: ui.editbtns.parentElement === ui.toolbar,
        edits: [...pend.edits].map(([r, e]) => [r, [...e].map(([c, v]) => [cols[c].name, v])]),
        sort: tbl ? tbl.sort : null, csort: custom.sort, page: tbl ? tbl.page : null, filter: ui.filter.value, note: ui.note.textContent, noteClass: ui.note.className,
        save: ui.save.textContent, saveDisabled: ui.save.disabled, columns: cols.map((c) => c.name), shown, lastError,
        headers: [...ui.header.querySelectorAll('.hcell[data-c] .name')].map((n) => n.textContent),
        order: order.map((i) => cols[i].name),
        widths: cols.map((c, i) => [c.name, widths[i]]), totalW, custom: [...custom.map.entries()],
        sel: sel ? { r: sel.r, col: cols[sel.c].name } : null, rng: rng ? { r: rng.r, col: cols[rng.c].name } : null,
        selbar: ui.selbar.hidden ? null : { text: ui.selbar.textContent, stats: selStats },
        values: cols.map((c) => c.values),
        lastCopy, lastRows, flashed, lastLimitMsg, limit: { label: ui.limit.textContent, cur: curLimit(), stats: ui.stats.textContent, more: ui.stats.classList.contains('more'), hidden: ui.limit.hidden }, editor: edState, perm: perm ? perm.slice(0, 50) : null,
        find: { open: find.open, q: find.q, hits: find.hits.length, cur: find.cur, capped: find.capped, error: find.error, count: ui.findcount.textContent, cs: find.cs, re: find.re },
        side: { open: side.open, editing: !!side.editing, title: ui.sidetitle.textContent, meta: ui.sidemeta.textContent, body: ui.sidebody.textContent.slice(0, 400), colored: ui.sidebody.querySelectorAll('span[class^="j-"]').length, text: ui.sidetext.value.slice(0, 400), error: ui.sideerr.textContent, json: side.json, doc: (ui.sidefields.querySelector('#sidejsondoc') || {}).innerText || '', row: [...ui.sidefields.querySelectorAll('.sf')].map((f) => [f.querySelector('.sfn').textContent, f.querySelector('.sfv, #sidebody').textContent.slice(0, 200)]), cur: (ui.sidefields.querySelector('.sf.cur .sfn') || {}).textContent || '' },
        filters: filtersOn().map(({ c, f }) => [cols[c].name, f.q, f.only, [...f.set]]), unfilter: !ui.unfilter.hidden, loaded: origRows.length,
        filterBox: flt ? { col: cols[flt.c].name, q: flt.input.value, count: flt.count.textContent, shown: flt.shown.slice(0, 50).map((v) => [v.key, v.n, G.isTicked(flt.f, v.key)]), hi: flt.hi } : null,
        menu: ui.menu.hidden ? [] : [...ui.menu.querySelectorAll('.item')].map((i) => i.textContent + (i.classList.contains('disabled') ? ' (off)' : '') + (i.classList.contains('checked') ? ' (on)' : '')),
        subs: subs.map((b) => [...b.querySelectorAll('.item')].map((i) => i.textContent + (i.classList.contains('disabled') ? ' (off)' : ''))),
        peeks: peeks.state(),
        paging: { on: paging(), page, pageSize, pages: pageCount(), text: ui.pager.hidden ? '' : ui.pgtext.textContent, drawn: [...ui.rows.querySelectorAll('.cell.rn')].map((d) => Number(d.dataset.rn)) },
        fkIcons: [...ui.rows.querySelectorAll('.cell .fkgo')].map((b) => [Number(b.parentElement.dataset.r), cols[Number(b.parentElement.dataset.c)].name, b.title]),
      };
    }
    function runTest(m) {
      const col = (name) => cols.findIndex((c) => c.name === name);
      const cellEl = (r, name) => ui.rows.querySelector('.cell[data-r="' + r + '"][data-c="' + col(name) + '"]');
      const hdrEl = (name) => ui.header.querySelector('.hcell[data-c="' + col(name) + '"]');
      const mouse = (el, type, o = {}) => {
        const b = el.getBoundingClientRect();
        el.dispatchEvent(new MouseEvent(type, {
          bubbles: true, cancelable: true, button: 0, buttons: type === 'mouseup' || type === 'click' || type === 'dblclick' ? 0 : 1,
          clientX: o.x !== undefined ? o.x : b.left + b.width / 2, clientY: o.y !== undefined ? o.y : b.top + b.height / 2,
          shiftKey: !!o.shift, ctrlKey: !!o.ctrl, detail: o.detail || 1,
        }));
      };
      const click = (el, o = {}) => { mouse(el, 'mousedown', o); mouse(el, 'mouseup', o); mouse(el, 'click', o); };
      const activeText = () => (editor ? editor.input : side.editing ? ui.sidetext : null);
      const ack = typeof m.ack === 'number' ? m.ack : null;
      testReq = ack;
      testReqs = 0;
      try {
        switch (m.op) {
          case 'edit': if (canEdit(m.r, col(m.col))) applyText(m.r, col(m.col), m.text); else lastError = 'not editable'; break;
          case 'setNull': if (canEdit(m.r, col(m.col)) && cols[col(m.col)].nullable) setCell(m.r, col(m.col), null); else lastError = 'not editable'; break;
          case 'addRow': addRow(); break;
          case 'select': sel = { r: m.r, c: col(m.col) }; rng = null; selRows = new Set(m.rows || []); updateButtons(); render(); selectionChanged(); break;
          case 'delete': sel = { r: m.r, c: 0 }; rng = null; selRows = new Set(); deleteRows(); break;
          case 'save': save(); break;
          case 'discard': discard(); break;
          // aba de dados: ordena no servidor; resultado de consulta: as linhas carregadas (bloqueado com alterações pendentes)
          case 'sort': if (tbl) requestLoad({ sort: G.nextSort(tbl.sort, m.col, !!m.shift), page: 0 }); else if (col(m.col) >= 0) sortColumn(col(m.col), 'cycle', !!m.shift); break;
          case 'filter': if (tbl) { ui.filter.value = m.text; requestLoad({ page: 0 }); } break;
          case 'page': if (tbl) requestLoad({ page: Math.max(0, tbl.page + m.delta), filter: tbl.filter }); break;
          case 'goto': gotoFk(m.r, m.index); break;
          case 'incoming': gotoIncoming(m.r, m.index); break;
          // espiar o registro de uma chave estrangeira: pelo ícone da célula (mouse), e o clique no ícone de uma célula de um painel
          case 'peek': { const el = cellEl(m.r, m.col); const go = el && el.querySelector('.fkgo'); if (go) click(go); else lastError = 'no relationship icon'; break; }
          case 'peekIn': { const p = peeks.panelEl(m.id); const row = p && p.querySelectorAll('tbody tr')[m.row || 0]; const go = row && [...row.children][m.cell] && [...row.children][m.cell].querySelector('.fkgo'); if (go) go.dispatchEvent(new MouseEvent('click', { bubbles: true })); else lastError = 'no icon in the panel'; break; }
          // escolhe na lista de valores do editor pelo texto da opção (mousedown + click, como o mouse)
          case 'pick': {
            const box = editor && editor.pick && editor.pick.box;
            const opt = box && [...box.querySelectorAll('.opt')].find((d) => d.textContent === m.text);
            if (opt) { mouse(opt, 'mousedown'); mouse(opt, 'mouseup'); mouse(opt, 'click'); } else lastError = 'no such option';
            break;
          }
          case 'peekClose': { const p = peeks.panelEl(m.id); const x = p && p.querySelector('.pk-x'); if (x) x.click(); break; }
          case 'peekOpenTab': { const p = peeks.panelEl(m.id); const b = p && p.querySelector('.pk-open'); if (b) b.click(); break; }
          case 'menu': openMenu(40, 40, m.r, col(m.col)); break;
          case 'closeMenu': closeMenu(); break;
          // arrastar a alça de verdade (eventos de mouse), e o clique que o navegador manda depois de soltar
          case 'resize': {
            const grip = ui.header.querySelector('.rsz[data-c="' + col(m.col) + '"]');
            const r = grip.getBoundingClientRect();
            grip.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, buttons: 1, clientX: r.left + 2, clientY: r.top + 4 }));
            doc.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, buttons: 1, clientX: r.left + 2 + m.dx, clientY: r.top + 4 }));
            doc.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: r.left + 2 + m.dx, clientY: r.top + 4 }));
            grip.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
            break;
          }
          case 'fitDbl': ui.header.querySelector('.rsz[data-c="' + col(m.col) + '"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); break;
          case 'headerMenu': openHeaderMenu(40, 40, col(m.col)); break;
          case 'menuClick': { const it = [ui.menu, ...subs].flatMap((b) => [...b.querySelectorAll('.item')]).find((i) => i.textContent === m.text); if (it) it.click(); break; }
          case 'rows': sendRows(m.action, m.format, m.scope); break;
          case 'limitMenu': openLimitMenu(ui.limit); break;
          case 'limit': setLimit(m.value); break;
          // cliques e duplo clique pela mesma sequência de eventos que o navegador manda
          case 'click': click(cellEl(m.r, m.col), { shift: m.shift, ctrl: m.ctrl }); break;
          case 'dbl': {
            const el = cellEl(m.r, m.col);
            const x = m.x !== undefined ? el.getBoundingClientRect().left + m.x : undefined;
            click(el, { x });
            mouse(el, 'mousedown', { x, detail: 2 }); mouse(el, 'mouseup', { x, detail: 2 }); mouse(el, 'click', { x, detail: 2 }); mouse(el, 'dblclick', { x, detail: 2 });
            break;
          }
          case 'dragRange': {
            const a = cellEl(m.r1, m.c1), b = cellEl(m.r2, m.c2);
            mouse(a, 'mousedown');
            const bb = b.getBoundingClientRect();
            doc.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, buttons: 1, clientX: bb.left + bb.width / 2, clientY: bb.top + bb.height / 2 }));
            doc.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: bb.left + bb.width / 2, clientY: bb.top + bb.height / 2 }));
            break;
          }
          // filtro de coluna: abre a lista, digita, "Limpar"/"Selecionar todos", clica nos valores pelo texto e (com `close`) fecha
          case 'colFilter': {
            if (!flt || flt.c !== col(m.col)) openFilter(col(m.col));
            if (!flt) { lastError = 'the filter did not open'; break; }
            if (m.q !== undefined) { flt.input.value = m.q; flt.input.dispatchEvent(new Event('input')); applyFilter(); }
            if (m.none) flt.none.click();
            if (m.all) flt.all.click();
            for (const text of m.tick || []) tickValue(flt.shown.findIndex((v) => keyLabel(v.key) === text));
            if (m.close) closeFilter();
            break;
          }
          case 'unfilter': ui.unfilter.click(); break;
          case 'sideJson': ui.sidejson.click(); break;
          case 'headerClick': click(hdrEl(m.col), { shift: m.shift }); break;
          case 'moveCol': {
            const el = hdrEl(m.col), b = el.getBoundingClientRect();
            // x do ponto de soltura: no meio da coluna que está na posição `to` (ou depois da última)
            const toPos = m.to;
            let x = RN_W;
            for (let p = 0; p < toPos; p++) x += widths[order[p]];
            const target = ui.scroll.getBoundingClientRect().left - ui.scroll.scrollLeft + x + (toPos < order.length ? 4 : -4);
            el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, buttons: 1, clientX: b.left + 20, clientY: b.top + 10 }));
            doc.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, buttons: 1, clientX: b.left + 40, clientY: b.top + 12 }));
            doc.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, buttons: 1, clientX: target, clientY: b.top + 12 }));
            doc.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: target, clientY: b.top + 12 }));
            el.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
            break;
          }
          case 'key': {
            const target = activeText() || (find.open && activeEl() === ui.findq ? ui.findq : ui.scroll);
            target.dispatchEvent(new KeyboardEvent('keydown', { key: m.key, bubbles: true, cancelable: true, shiftKey: !!m.shift, ctrlKey: !!m.ctrl, altKey: !!m.alt }));
            break;
          }
          case 'type': { const field = activeText(); if (field) { field.setRangeText(m.text, field.selectionStart, field.selectionEnd, 'end'); field.dispatchEvent(new Event('input', { bubbles: true })); } break; }
          case 'caret': { const field = activeText(); if (field) field.setSelectionRange(m.start, m.end === undefined ? m.start : m.end); break; }
          case 'find':
            if (!find.open) openFind();
            if (m.cs !== undefined && m.cs !== find.cs) ui.findcase.click();
            if (m.re !== undefined && m.re !== find.re) ui.findre.click();
            ui.findq.value = m.q;
            runFind();
            break;
          case 'findStep': stepFind(m.dir || 1); break;
          case 'findClose': closeFind(); break;
          case 'side': if (m.open === false) closeSide(); else openSide(); break;
          case 'sideEdit': startSideEdit(); break;
          case 'sideApply': commitSideEdit(); break;
          case 'sideCopy': ui.sidecopy.click(); break;
          case 'sideCopyFmt': ui.sidecopyfmt.click(); break;
          case 'export': post({ type: 'export', view: viewInfo() }); break;
          default: break;
        }
      } finally {
        testReq = null;
      }
      updateSelBar();
      // com número: o estado logo depois do comando, marcado, e quantas mensagens ele mandou à extensão
      post(ack === null ? snapshot() : { ...snapshot(), ack, requests: testReqs });
    }

    // ---- ligar à extensão e desmontar ----
    const unsubscribe = host.onMessage(onMessage);
    if (!lastActive) lastActive = inst;

    /** Tira a grade do container e desliga tudo (mensagens, ouvintes do documento, observador de tamanho, temporizadores). */
    function dispose() {
      if (disposed) return;
      closeEditor();
      closeMenu();
      closeFilter();
      untrackDrag(true);
      if (hd) clearInterval(hd.timer);
      if (rd) clearInterval(rd.timer);
      rz = null; hd = null; rd = null; sd = null;
      disposed = true;
      if (typeof unsubscribe === 'function') unsubscribe();
      doc.removeEventListener('keydown', onBodyKey);
      doc.removeEventListener('mousedown', onDocDown);
      if (ro) ro.disconnect();
      else win.removeEventListener('resize', scheduleRender);
      if (raf) win.cancelAnimationFrame(raf);
      raf = 0;
      clearTimeout(subTimer); clearTimeout(findTimer); clearTimeout(selBarTimer);
      clearInterval(runTimer);
      rootEl.remove(); // leva junto menus, fantasma, editor, painéis de registro e a busca (tudo vive dentro da raiz)
      if (lastActive === inst) lastActive = null;
    }
    inst.dispose = dispose;

    post({ type: 'ready' });
    return { dispose };
  }

  const api = { mount, skeleton };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DBaserGrid = api;
})(typeof window !== 'undefined' ? window : globalThis);
