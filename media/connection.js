// Formulário de conexão: uma aba do editor (não uma caixa no topo), então não fecha ao trocar de janela e dá para copiar e colar usuário,
// senha e nomes longos à vontade. Os campos de cada tipo vêm do driver (`fields`); a página só os desenha, mostra/esconde os condicionais
// (`when`) e manda tudo para a extensão, que valida, testa e grava (a senha vai para o cofre; nada de segredo volta para cá).
(function () {
  const { t } = window.I18n;
  const vscode = acquireVsCodeApi();
  const app = document.getElementById('app');

  /** O estado da página. `values` guarda tudo o que foi digitado (inclusive senhas, só na memória desta aba). */
  const S = { mode: 'new', kinds: [], kind: null, values: {}, secretsSet: {}, name: '', nameEdited: false, discovered: null, search: '', errors: {}, status: null, focus: null, done: new Set(), busy: false };

  const h = (tag, props, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), v);
      else if (k === 'text') e.textContent = v;
      else if (k in e) e[k] = v;
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return e;
  };
  const post = (m) => vscode.postMessage(m);
  const spec = () => S.kinds.find((k) => k.kind === S.kind);
  const isSecret = (f) => f.secret === true || f.type === 'password';
  const initials = (label) => label.replace(/\s*\(.*\)$/, '').replace(/[^A-Za-zÀ-ÿ0-9 ]/g, '').split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase() || '?';
  const valueOf = (f) => (S.values[f.key] !== undefined ? S.values[f.key] : f.default);
  /** O campo vale agora? Olha também de quem ele depende (a chave do SSH só vale no modo "chave", e isso só com o túnel ligado). */
  const applies = (f) => {
    const fields = spec().fields;
    for (let cur = f, n = 0; cur && cur.when && n < 8; n++) {
      const parent = fields.find((x) => x.key === cur.when.key);
      const have = S.values[cur.when.key] !== undefined ? S.values[cur.when.key] : (parent || {}).default;
      if (String(have) !== cur.when.equals) return false;
      cur = parent;
    }
    return true;
  };
  /** Uma string que parece de conexão (e não o nome de um banco): vale mandar a extensão ler. */
  const looksLikeString = (text) => /^\s*["']?(?:jdbc:)?[a-z][a-z0-9+.-]*:\/\/\S/i.test(text) || /^\s*(server|data source)\s*=.*;/i.test(text);

  function defaults(kind) {
    const out = {};
    for (const f of S.kinds.find((k) => k.kind === kind).fields) {
      if (isSecret(f)) continue;
      if (f.type === 'files') out[f.key] = [];
      else if (f.default !== undefined) out[f.key] = f.default;
    }
    return out;
  }

  // ---- escolher o tipo ----
  function renderPick() {
    S.kind = null;
    const search = h('input', {
      type: 'search', id: 'search', class: 'search', value: S.search, placeholder: t('Search for a database type or paste a connection string…'), spellcheck: false, autofocus: true,
      oninput: () => { S.search = search.value; fillTiles(); },
      onkeydown: (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        if (looksLikeString(search.value)) post({ type: 'parse', text: search.value });
        else if (visibleKinds().length === 1) choose(visibleKinds()[0].kind);
      },
    });
    app.replaceChildren(
      h('h1', { text: t('New connection') }),
      h('p', { class: 'sub', text: t('Choose the database type or paste a connection string (postgresql://…, mysql://…, mongodb://…, Server=…;Database=…).') }),
      search,
      h('p', { class: 'hint', id: 'hint' }),
      h('div', { class: 'tiles', id: 'tiles' }),
      h('div', { id: 'foundBox' }),
    );
    fillTiles();
    fillFound();
    search.focus();
  }
  const visibleKinds = () => {
    const q = S.search.trim().toLowerCase();
    return q && !looksLikeString(S.search) ? S.kinds.filter((k) => k.label.toLowerCase().includes(q) || k.kind.includes(q)) : S.kinds;
  };
  function fillTiles() {
    const tiles = document.getElementById('tiles');
    const hint = document.getElementById('hint');
    if (!tiles) return;
    const isString = looksLikeString(S.search);
    hint.className = 'hint' + (isString ? ' ok' : '');
    hint.textContent = isString ? t('Looks like a connection string: press Enter to fill in the form.') : '';
    tiles.replaceChildren(...(isString ? [] : visibleKinds()).map((k) => h('div', { class: 'tile', tabIndex: 0, onclick: () => choose(k.kind), onkeydown: (e) => { if (e.key === 'Enter') choose(k.kind); } }, h('span', { class: 'badge', text: initials(k.label) }), h('span', { class: 'name', text: k.label.replace(/\s*\(.*\)$/, '') }))));
  }
  function fillFound() {
    const box = document.getElementById('foundBox');
    if (!box) return;
    if (S.discovered === null) { box.replaceChildren(); return; }
    if (S.discovered.length === 0) {
      box.replaceChildren(h('h2', { text: t('Found in this project') }), h('p', { class: 'hint', text: S.noneReason || t('No connections found in the .env files of this project.') }), h('button', { class: 'link', text: t('Search again'), onclick: () => post({ type: 'discover' }) }));
      if (S.focus !== 'discover') box.replaceChildren();
      return;
    }
    box.replaceChildren(
      h('h2', { text: t('Found in this project') }),
      h('div', { class: 'found' }, S.discovered.map((c) => {
        const done = S.done.has(c.id);
        return h('div', { class: 'card' + (done ? ' done' : ''), 'data-id': c.id },
          h('span', { class: 'badge', text: initials(c.label) }),
          h('div', { class: 'info' },
            h('div', { class: 'title', text: c.title }),
            h('div', { class: 'detail', text: c.detail }),
            h('div', { class: 'src', text: c.sources.join(' · ') }),
            ...(c.notes || []).map((n) => h('div', { class: 'note', text: n }))),
          h('div', { class: 'actions' },
            h('button', { text: t('Review'), disabled: done, title: t('Opens the pre-filled form, so you can check, test and save'), onclick: () => post({ type: 'useCandidate', id: c.id }) }),
            h('button', { class: 'primary', text: done ? t('Added') : t('Add'), disabled: done, title: t('Creates the connection now, with the suggested name'), onclick: () => post({ type: 'addCandidate', id: c.id }) })));
      })),
      h('button', { class: 'link', text: t('Search again'), onclick: () => post({ type: 'discover' }) }),
    );
    if (S.focus === 'discover') box.scrollIntoView({ block: 'start' });
  }

  /** Abre o formulário do tipo. Com `merge` (colar uma string ao editar) o que já está preenchido fica, e só o que veio da string troca. */
  function choose(kind, values, secretsSet, name, merge) {
    S.kind = kind;
    S.values = { ...defaults(kind), ...(merge ? S.values : {}), ...(values || {}) };
    if (merge) for (const key of Object.keys(secretsSet || {})) delete S.values[key]; // a senha da string vale mais que a digitada antes
    S.secretsSet = { ...(merge ? S.secretsSet : {}), ...(secretsSet || {}) };
    S.errors = {};
    if (!merge) {
      S.name = name || '';
      S.nameEdited = !!name;
    }
    S.status = null;
    renderForm();
    if (!S.nameEdited) suggest(0);
  }

  // ---- o formulário ----
  function fieldEl(f) {
    const err = S.errors[f.key];
    const wrap = h('div', { class: 'field', 'data-key': f.key });
    wrap.append(h('label', { text: f.label.replace(/\s*\(.*?\)\s*$/, ''), title: f.label }, f.required ? h('span', { class: 'req', text: '*' }) : null));
    const control = h('div', { class: 'control' });
    const set = (v) => { S.values[f.key] = v; delete S.errors[f.key]; wrap.querySelector('.err')?.remove(); control.querySelector('.invalid')?.classList.remove('invalid'); applyWhen(); suggest(250); };
    let input;
    if (f.type === 'choice') {
      input = h('select', { 'data-key': f.key, onchange: () => set(input.value) }, (f.choices || []).map((c) => h('option', { value: c.value, text: c.label })));
      input.value = String(valueOf(f) ?? '');
      control.append(input);
    } else if (f.type === 'files') {
      const list = h('ul', { class: 'files' });
      const paint = () => list.replaceChildren(...(S.values[f.key] || []).map((p, i) => h('li', {}, h('span', { text: p, title: p }), h('button', { class: 'link', text: t('Remove'), onclick: () => { S.values[f.key] =S.values[f.key].filter((_, j) => j !== i); paint(); suggest(0); } }))));
      paint();
      wrap.paintFiles = paint;
      const buttons = h('div', { class: 'row' }, h('button', { text: t('Add files…'), onclick: () => post({ type: 'pickFile', kind: S.kind, key: f.key, mode: 'files' }) }));
      // um arquivo que ainda não existe (o pipeline de um notebook vai gravá-lo): a conexão o mostra quando ele aparecer
      if (f.allowNew) buttons.append(h('button', { text: t('New file…'), title: t('A file that does not exist yet (a notebook pipeline will write it)'), onclick: () => post({ type: 'pickFile', kind: S.kind, key: f.key, mode: 'new' }) }));
      control.append(list, buttons);
    } else if (f.type === 'file') {
      input = h('input', { type: 'text', 'data-key': f.key, value: String(valueOf(f) ?? ''), placeholder: f.placeholder, spellcheck: false, oninput: () => set(input.value) });
      const row = h('div', { class: 'row' }, input, h('button', { text: t('Choose…'), onclick: () => post({ type: 'pickFile', kind: S.kind, key: f.key, mode: 'open' }) }));
      if (f.allowNew) row.append(h('button', { text: t('Create new…'), onclick: () => post({ type: 'pickFile', kind: S.kind, key: f.key, mode: 'new' }) }), h('button', { text: t('In memory'), title: t('Temporary: it disappears when closed'), onclick: () => { input.value = ':memory:'; set(':memory:'); } }));
      control.append(row);
      wrap.setFile = (v) => { input.value = v; set(v); };
    } else if (isSecret(f)) {
      const kept = !!S.secretsSet[f.key];
      input = h('input', { type: 'password', 'data-key': f.key, value: String(S.values[f.key] || ''), placeholder: kept ? (S.mode === 'edit' ? t('saved: type to replace') : t('will use the password found: type to replace')) : f.placeholder, autocomplete: 'new-password', spellcheck: false, oninput: () => set(input.value) });
      const eye = h('button', { class: 'eye', type: 'button', text: t('Show'), onclick: () => { const show = input.type === 'password'; input.type = show ? 'text' : 'password'; eye.textContent = show ? t('Hide') : t('Show'); } });
      control.append(h('div', { class: 'row' }, input, eye));
      if (kept && S.mode === 'edit') control.append(h('label', { class: 'keep' }, h('input', { type: 'checkbox', 'data-clear': f.key }), t('Remove the saved one')));
    } else {
      input = h('input', { type: 'text', 'data-key': f.key, value: String(valueOf(f) ?? ''), placeholder: f.placeholder, spellcheck: false, inputMode: f.type === 'number' ? 'numeric' : undefined, oninput: () => set(input.value) });
      control.append(input);
    }
    if (err && input) input.classList.add('invalid');
    wrap.append(control);
    if (err) wrap.append(h('div', { class: 'err', text: err }));
    return wrap;
  }

  function applyWhen() {
    for (const w of app.querySelectorAll('.field[data-key]')) {
      const f = spec().fields.find((x) => x.key === w.dataset.key);
      if (f) w.hidden = !applies(f);
    }
  }

  function setStatus(kind, text) {
    S.status = text ? { kind, text } : null;
    const s = document.getElementById('status');
    if (s) { s.className = S.status ? S.status.kind : ''; s.textContent = S.status ? S.status.text : ''; }
  }
  function busy(on) {
    S.busy = on;
    for (const b of app.querySelectorAll('.footer button')) if (b.dataset.always !== '1') b.disabled = on;
  }

  function renderForm() {
    const k = spec();
    const editing = S.mode === 'edit';
    const nameInput = h('input', { type: 'text', id: 'name', value: S.name, spellcheck: false, oninput: () => { S.name = nameInput.value; S.nameEdited = true; delete S.errors.name; nameInput.classList.remove('invalid'); } });
    if (S.errors.name) nameInput.classList.add('invalid');
    const includePw = h('input', { type: 'checkbox', id: 'includePw' });
    const importInput = h('input', { type: 'text', id: 'importInput', placeholder: t('postgresql://user:password@server:5432/database'), spellcheck: false, onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); doImport(); } } });
    const doImport = () => { if (importInput.value.trim()) post({ type: 'parse', text: importInput.value, keepKind: S.mode === 'edit' }); };
    app.replaceChildren(
      h('div', { class: 'head' },
        S.mode === 'new' ? h('button', { class: 'link', text: t('← Types'), title: t('Back to choosing the type'), onclick: () => { S.status = null; renderPick(); } }) : null,
        h('span', { class: 'badge', text: initials(k.label) }),
        h('div', { class: 'titles' }, h('h1', { text: editing ? t('Edit connection') : t('New connection') }), h('p', { class: 'sub', text: k.label }))),
      h('div', { class: 'field' }, h('label', { text: t('Connection name') },h('span', { class: 'req', text: '*' })), h('div', { class: 'control' }, nameInput, S.errors.name ? h('div', { class: 'err', text: S.errors.name }) : null)),
      ...k.fields.map(fieldEl),
      h('details', { class: 'import' }, h('summary', { text: t('Import connection string') }), h('div', { class: 'row' }, importInput, h('button', { text: t('Fill in'), onclick: doImport }))),
      h('div', { id: 'status', class: S.status ? S.status.kind : '', text: S.status ? S.status.text : '' }),
      h('div', { class: 'footer' },
        h('button', { text: t('Test'), title: t('Opens a test connection with what is in the form (saves nothing)'), onclick: () => { setStatus('busy', t('Testing the connection…')); busy(true); post({ type: 'test', kind: S.kind, values: S.values, clear: cleared() }); } }),
        h('button', { text: t('Copy string'), title: t('Copies the connection string (URL) of what is in the form'), onclick: () => post({ type: 'copy', kind: S.kind, values: S.values, includePassword: includePw.checked }) }),
        h('label', { title: t('By default the password is left out of the copied string') }, includePw, t('with password')),
        h('span', { class: 'spacer' }),
        h('button', { text: t('Cancel'), 'data-always': '1', onclick: () => post({ type: 'cancel' }) }),
        h('button', { class: 'primary', id: 'save', text: t('Save connection'), onclick: save })),
    );
    applyWhen();
    const first = app.querySelector('.field[data-key] input, .field[data-key] select');
    (editing ? nameInput : first || nameInput).focus();
  }
  const cleared = () => [...app.querySelectorAll('input[data-clear]')].filter((c) => c.checked).map((c) => c.dataset.clear);
  function save() {
    setStatus('busy', t('Saving…'));
    busy(true);
    post({ type: 'save', kind: S.kind, name: S.name, values: S.values, clear: cleared() });
  }
  let suggestTimer = 0;
  function suggest(delay) {
    clearTimeout(suggestTimer);
    if (S.nameEdited || !S.kind) return;
    suggestTimer = setTimeout(() => {
      const plain = {};
      for (const f of spec().fields) if (!isSecret(f) && S.values[f.key] !== undefined) plain[f.key] = S.values[f.key];
      post({ type: 'suggest', kind: S.kind, values: plain });
    }, delay);
  }

  // ---- mensagens da extensão ----
  window.addEventListener('message', (event) => {
    const m = event.data;
    switch (m.type) {
      case 'persist': // o que o VS Code devolve à extensão para reabrir o formulário junto com a janela
        vscode.setState(m.state);
        break;
      case 'init':
        S.mode = m.mode;
        S.kinds = m.kinds;
        S.focus = m.focus || null;
        if (m.kind) choose(m.kind, m.values, m.secretsSet, m.name);
        else renderPick();
        break;
      case 'discovered':
        S.discovered = m.items;
        S.noneReason = m.reason;
        fillFound();
        break;
      case 'prefill':
        { const keep = S.mode === 'edit' && !!m.keepKind;
        S.mode = keep ? 'edit' : 'new';
        if (!S.kinds.some((k) => k.kind === m.kind)) { const hint = document.getElementById('hint'); if (hint) { hint.className = 'hint err'; hint.textContent = t('That database type is not available.'); } break; }
        choose(m.kind, m.values, m.secretsSet, m.name, keep); }
        setStatus('ok', m.message || t('Form filled in. Check it and save.'));
        break;
      case 'parseFailed': {
        const hint = document.getElementById('hint');
        if (hint) { hint.className = 'hint err'; hint.textContent = t('Could not recognize that connection string.'); } else setStatus('err', t('Could not recognize that connection string.'));
        break;
      }
      case 'suggested':
        if (!S.nameEdited && S.kind === m.kind) { S.name = m.name; const n = document.getElementById('name'); if (n) n.value = m.name; }
        break;
      case 'picked': {
        const wrap = app.querySelector(`.field[data-key="${m.key}"]`);
        if (m.values) { S.values[m.key] = [...new Set([...(S.values[m.key] || []), ...m.values])]; if (wrap && wrap.paintFiles) wrap.paintFiles(); suggest(0); }
        else if (wrap && wrap.setFile) wrap.setFile(m.value);
        break;
      }
      case 'testResult':
        busy(false);
        setStatus(m.ok ? 'ok' : 'err', m.message);
        break;
      case 'copyResult':
        setStatus(m.ok ? 'ok' : 'err', m.message);
        break;
      case 'errors':
        busy(false);
        S.errors = m.errors || {};
        setStatus('err', t('Fix the highlighted fields.'));
        renderForm();
        { const bad = app.querySelector('.invalid'); if (bad) bad.scrollIntoView({ block: 'center' }); }
        break;
      case 'failed':
        busy(false);
        setStatus('err', m.message);
        break;
      case 'added':
        S.done.add(m.id);
        fillFound();
        break;
      default:
        break;
    }
  });
  post({ type: 'ready' });
})();
