// O grafo do pipeline do notebook, no painel do DBaser (src/extension/pipelineView.ts manda o grafo; media/pipelinelogic.js dispõe e
// desenha). Clique vai até a célula, duplo clique executa; a barra executa a célula escolhida, o que vem antes dela ou o que vem depois.
(function () {
  const vscode = acquireVsCodeApi();
  const { t, tn } = window.I18n;
  const L = window.PipelineLogic;
  const $ = (id) => document.getElementById(id);
  const ui = {
    canvas: $('canvas'),
    viewport: $('viewport'),
    edges: $('edges'),
    nodes: $('nodes'),
    empty: $('empty'),
    title: $('title'),
    info: $('info'),
    zoom: $('zoom'),
    run: $('run'),
    up: $('up'),
    down: $('down'),
    all: $('all'),
    fit: $('fit'),
    alone: $('alone'),
  };
  const MIN_SCALE = 0.2;
  const MAX_SCALE = 2.5;
  let graph = { notebook: null, nodes: [], edges: [] };
  /** Os nós desenhados: todos, ou só os ligados a outro (a caixa "nós avulsos" desmarcada). */
  let shown = [];
  let laid = { pos: {}, width: 0, height: 0 };
  let selected = null;
  let notebook = null;
  let tr = { tx: 0, ty: 0, scale: 1 };
  let drag = null;
  let fitted = false;

  const post = (m) => vscode.postMessage(m);

  function applyTransform() {
    ui.viewport.setAttribute('transform', `translate(${tr.tx} ${tr.ty}) scale(${tr.scale})`);
    ui.zoom.textContent = `${Math.round(tr.scale * 100)}%`;
  }

  function fitToScreen() {
    const r = ui.canvas.getBoundingClientRect();
    if (r.width === 0 || r.height === 0 || laid.width === 0) return;
    const scale = Math.min(1, Math.max(MIN_SCALE, Math.min(r.width / laid.width, r.height / laid.height)));
    tr = { scale, tx: Math.max(0, (r.width - laid.width * scale) / 2), ty: Math.max(0, (r.height - laid.height * scale) / 2) };
    applyTransform();
    fitted = true;
  }

  function draw() {
    const pos = laid.pos;
    // o SVG vem de PipelineLogic.nodeSvg/edgeSvg, que escapam todo texto (nomes, conexões, arquivos); a CSP só aceita scripts com nonce
    ui.edges.innerHTML = graph.edges
      .filter((e) => pos[e.from] && pos[e.to])
      .map((e) => L.edgeSvg(e, pos[e.from], pos[e.to], selected !== null && (e.from === selected || e.to === selected)))
      .join('');
    ui.nodes.innerHTML = shown.map((n) => L.nodeSvg(n, pos[n.id], n.id === selected)).join('');
    updateButtons();
    ui.all.disabled = graph.nodes.length === 0;
    const stale = graph.nodes.filter((n) => n.stale).length;
    const failed = graph.nodes.filter((n) => n.state === 'error').length;
    ui.info.textContent = [
      graph.nodes.length ? tn('{0} node', '{0} nodes', graph.nodes.length) : '',
      stale ? `${stale} ${t('outdated')}` : '',
      failed ? `${failed} ${t('with error')}` : '',
      graph.nodes.length > shown.length ? tn('{0} node hidden', '{0} nodes hidden', graph.nodes.length - shown.length) : '',
    ]
      .filter(Boolean)
      .join(' · ');
    // estado para os testes (data-test): o que está desenhado
    if (document.body.dataset.test === '1') post({ type: 'test:drawn', nodes: shown.length, edges: ui.edges.children.length, selected });
  }

  function render(m) {
    const changedNotebook = (m.notebook && m.notebook.uri) !== (notebook && notebook.uri);
    graph = m;
    notebook = m.notebook;
    if (changedNotebook) {
      selected = null;
      fitted = false;
    }
    if (typeof m.showStandalone === 'boolean') ui.alone.checked = m.showStandalone;
    ui.title.textContent = notebook ? notebook.title : '';
    arrange();
  }

  /** Escolhe o que aparece, dispõe e desenha. */
  function arrange() {
    const alone = ui.alone.checked ? new Set() : L.standalone(graph.nodes, graph.edges);
    shown = graph.nodes.filter((n) => !alone.has(n.id));
    if (selected !== null && !shown.some((n) => n.id === selected)) selected = null;
    ui.empty.hidden = !!notebook && shown.length > 0;
    ui.empty.textContent = !notebook
      ? t('Open a DBaser notebook (.dbnb) to see its pipeline here.')
      : graph.nodes.length > 0
        ? t('No cell of this notebook uses the result of another one, and standalone nodes are hidden.')
        : t('This notebook has no code cells yet.');
    const before = laid;
    laid = L.layout(shown, graph.edges);
    draw();
    // ajusta à tela na primeira vez (ou quando o grafo muda de tamanho), não a cada execução: o zoom/posição de quem está olhando fica
    if (!fitted || Math.abs(before.width - laid.width) > 1 || Math.abs(before.height - laid.height) > 1) fitToScreen();
  }

  function updateButtons() {
    const has = selected !== null && shown.some((n) => n.id === selected);
    for (const b of [ui.run, ui.up, ui.down]) b.disabled = !has;
  }

  /** Escolhe um nó sem redesenhar (o 2º clique de um duplo clique tem que cair no mesmo elemento). */
  function select(id) {
    selected = id;
    ui.nodes.querySelectorAll('.node').forEach((el) => el.classList.toggle('selected', el.dataset.id === id));
    ui.edges.querySelectorAll('.edge').forEach((el) => el.classList.toggle('selected', id !== null && (el.dataset.from === id || el.dataset.to === id)));
    updateButtons();
  }

  // ---- gestos ----------------------------------------------------------------------------------------------------------
  const nodeAt = (target) => (target && target.closest ? target.closest('.node') : null);
  ui.canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    ui.canvas.setPointerCapture(e.pointerId);
    const node = nodeAt(e.target);
    drag = { node: node ? node.dataset.id : null, sx: e.clientX, sy: e.clientY, tx: tr.tx, ty: tr.ty, moved: false };
  });
  ui.canvas.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.sx;
    const dy = e.clientY - drag.sy;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    tr.tx = drag.tx + dx;
    tr.ty = drag.ty + dy;
    applyTransform();
    ui.canvas.classList.add('panning');
  });
  const endDrag = () => {
    if (!drag) return;
    const d = drag;
    drag = null;
    ui.canvas.classList.remove('panning');
    if (d.moved) return;
    select(d.node);
    if (d.node) post({ type: 'reveal', id: d.node });
  };
  ui.canvas.addEventListener('pointerup', endDrag);
  ui.canvas.addEventListener('pointercancel', endDrag);
  ui.canvas.addEventListener('dblclick', (e) => {
    // com a captura do ponteiro (pointerdown), o alvo do evento é o <svg>: o nó é o que está sob o ponteiro
    const node = nodeAt(document.elementFromPoint(e.clientX, e.clientY));
    if (node) post({ type: 'run', id: node.dataset.id, scope: 'cell' });
  });
  ui.canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const r = ui.canvas.getBoundingClientRect();
      zoomAt(Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top);
    },
    { passive: false },
  );
  function zoomAt(factor, cx, cy) {
    const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, tr.scale * factor));
    const k = next / tr.scale;
    tr.tx = cx - (cx - tr.tx) * k;
    tr.ty = cy - (cy - tr.ty) * k;
    tr.scale = next;
    applyTransform();
  }
  document.addEventListener('keydown', (e) => {
    if (selected === null) return;
    if (e.key === 'Enter') post({ type: 'run', id: selected, scope: e.shiftKey ? 'upstream' : 'cell' });
    else if (e.key === 'Escape') select(null);
  });

  ui.run.addEventListener('click', () => selected && post({ type: 'run', id: selected, scope: 'cell' }));
  ui.up.addEventListener('click', () => selected && post({ type: 'run', id: selected, scope: 'upstream' }));
  ui.down.addEventListener('click', () => selected && post({ type: 'run', id: selected, scope: 'downstream' }));
  ui.all.addEventListener('click', () => post({ type: 'runAll' }));
  ui.fit.addEventListener('click', fitToScreen);
  ui.alone.addEventListener('change', () => {
    post({ type: 'pref', key: 'showStandalone', value: ui.alone.checked });
    arrange();
  });
  new ResizeObserver(() => {
    if (!fitted) fitToScreen();
  }).observe(ui.canvas);

  window.addEventListener('message', (e) => {
    const m = e.data;
    if (m && m.type === 'graph') render(m);
    else if (m && m.type === 'select') select(m.id);
  });
  post({ type: 'ready' });
})();
