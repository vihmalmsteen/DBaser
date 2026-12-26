// Renderizador das saídas de resultado dos notebooks (.dbnb): a MESMA grade do painel de resultados (media/results.js), montada
// dentro de cada saída. Roda no iframe do notebook, que é compartilhado por todas as saídas: cada saída ganha o seu ShadowRoot
// (o CSS da grade não vaza nem recebe o do notebook) e a sua instância da grade.
//
// A conversa com a extensão passa pelo `ctx.postMessage`/`ctx.onDidReceiveMessage` do VS Code: toda mensagem leva a `key` da
// saída (quem manda é a extensão, que guarda de onde cada saída veio). O que a grade manda (copiar, exportar, salvar, limite...)
// sai com a `key`; o que a extensão manda (o resultado novo depois de salvar, por exemplo) chega só à grade dessa `key`.
//
// Empacotado pelo esbuild.mjs em out/notebookRenderer.js (ESM, navegador; o CSS entra como texto).
import I18n from '../media/i18n.js';
import '../media/gridlogic.js';
import '../media/peek.js';
import Grid from '../media/results.js';
import css from '../media/results.css';
import chartCss from '../media/chart.css';
import { attachCharts } from './chartview.mjs';

const { t } = I18n; // o catálogo é trocado por `I18n.configure` a cada saída: o `t` continua valendo

const ROW_H = 24; // a altura de linha da grade
const HEAD_H = 34; // a do cabeçalho das colunas
const SLACK_H = 14; // respiro: a barra de rolagem horizontal quando as colunas passam da largura
const MIN_H = 150;
const MAX_H = 480;
const GRIP_H = 7;

/** Acertos do visual para uma saída de notebook: o nome da conexão já aparece no seletor de kernel, e a barra precisa caber em pouca largura. */
const NOTEBOOK_CSS = [
  '#toolbar { gap: 8px; } #title { display: none; }',
  // placeholder de "executando" e comando sem tabela: ocupam só o que precisam (a altura da saída acompanha o conteúdo)
  '.dbgrid.running #toolbar { display: none; } .dbgrid.only-note #note, .dbgrid.only-note #cmd { flex: none; } #cmdtext { max-height: 160px; }',
].join(' ');

/** Altura que cabe o resultado todo, até um teto: `chrome` = o que não é linha (barra de ferramentas, aviso). Quem muda arrastando a alça embaixo. */
export const heightFor = (rows, chrome = 32 + 22) => Math.max(MIN_H, Math.min(MAX_H, chrome + HEAD_H + SLACK_H + rows * ROW_H));

export const activate = (ctx) => {
  /** key → { send(msg), dispose() }: as saídas que estão na tela. */
  const outputs = new Map();
  /** Id do item de saída (o que o VS Code usa para descartar) → key. */
  const keyOf = new Map();
  /**
   * O resultado mais recente de cada saída (depois de salvar ou repetir): o VS Code pode redesenhar a saída a partir dos
   * dados com que a célula foi executada (rolar a célula para fora e voltar, por exemplo), e a pessoa não pode ver o antigo.
   */
  const latest = new Map();
  /** A altura que a pessoa escolheu arrastando a alça, por saída (vale enquanto o notebook está aberto). */
  const heights = new Map();
  /** Os gráficos da célula como estão agora (e a aba aberta), por saída: o VS Code pode redesenhar a saída com os dados de quando a célula rodou. */
  const chartStates = new Map();
  /** O fundo de ruas dos mapas, como está nas configurações (vem com as preferências da grade). */
  let mapPrefs = null;

  const post = (key, message) => {
    if (typeof ctx.postMessage === 'function') ctx.postMessage({ ...message, key });
  };

  if (typeof ctx.onDidReceiveMessage === 'function') {
    ctx.onDidReceiveMessage((message) => {
      if (!message || typeof message.key !== 'string') return;
      if (message.type === 'result') latest.set(message.key, message);
      if (message.type === 'charts' && !outputs.has(message.key)) { // fora da tela: guarda para quando voltar
        const known = chartStates.get(message.key);
        if (known) chartStates.set(message.key, { ...known, charts: message.charts });
      }
      outputs.get(message.key)?.send(message);
    });
  }

  function drop(key) {
    outputs.get(key)?.dispose();
    outputs.delete(key);
  }

  function render(item, element, signal) {
    const data = item.json();
    const key = data.key;
    drop(key);
    keyOf.set(item.id, key);
    I18n.configure(data.i18n || { locale: 'en', catalog: {} });
    const first = latest.get(key) ?? data.message;
    // o que a saída mostra: a grade (resultado com colunas) ou só texto ("executando", ou um comando sem tabela com a mensagem e o comando)
    const kindOf = (m) => (m.type === 'result' && m.result?.columns?.length > 0 ? 'grid' : 'note');
    let kind = kindOf(first);
    const rows = first.result?.rows?.length ?? 0;

    element.replaceChildren();
    const box = element.ownerDocument.createElement('div');
    box.style.cssText = 'position:relative;display:block;width:100%;overflow:visible';
    const shadow = box.attachShadow({ mode: 'open' });
    const style = element.ownerDocument.createElement('style');
    style.textContent = css + chartCss + NOTEBOOK_CSS;
    const container = element.ownerDocument.createElement('div');
    container.style.cssText = 'height:100%;width:100%';
    shadow.append(style, container);

    const grip = element.ownerDocument.createElement('div');
    grip.title = t('Drag to change the height');
    grip.style.cssText = `height:${GRIP_H}px;cursor:ns-resize;touch-action:none;background:linear-gradient(var(--vscode-panel-border,#8884),var(--vscode-panel-border,#8884)) center/32px 2px no-repeat`;
    element.append(box, grip);

    let rowsNow = rows;
    // páginas: a saída tem a altura de uma página (o resto das linhas está nas outras páginas)
    let pageSize = typeof data.pageSize === 'number' ? Math.max(0, data.pageSize) : 10;
    const visible = (n) => (pageSize > 0 ? Math.min(n, pageSize) : n);
    let base = heights.get(key) ?? (kind === 'grid' ? heightFor(visible(rows)) : 90);
    let menuNeed = 0;
    // com um gráfico na tela a altura é a dele (a que ele pede, ou a que a pessoa escolheu para ele)
    let chartNeed = 0;
    const chartKey = key + '#chart';
    const height = () => (chartNeed > 0 ? Math.max(heights.get(chartKey) ?? 0, heights.has(chartKey) ? MIN_H : chartNeed) : base);
    const apply = () => { box.style.height = Math.max(height(), menuNeed) + 'px'; };
    apply();

    // A grade avisa quando um menu abre (com a altura de que precisa a partir do topo): numa saída baixa ele seria cortado pelo iframe.
    const listeners = new Set();
    const handle = Grid.mount({
      container,
      host: {
        post: (m) => {
          if (!m) return;
          if (m.type === 'pref' && m.key === 'notebookPageSize' && typeof m.value === 'number') { pageSize = m.value; fit(); }
          post(key, m); // o `ready` também vai: é por ele que a extensão manda as preferências da grade
        },
        onMessage: (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
      },
      i18n: I18n,
      features: { page: pageSize },
      onMenu: (open, needed) => { menuNeed = open ? Math.ceil(needed) + 6 : 0; apply(); },
    });

    const onDown = (e) => {
      e.preventDefault();
      const startY = e.clientY;
      const startH = height();
      grip.setPointerCapture(e.pointerId);
      const move = (ev) => {
        const next = Math.max(MIN_H, startH + ev.clientY - startY);
        if (chartNeed > 0) heights.set(chartKey, next);
        else { base = next; heights.set(key, base); }
        apply();
      };
      const up = (ev) => { grip.releasePointerCapture(ev.pointerId); grip.removeEventListener('pointermove', move); grip.removeEventListener('pointerup', up); };
      grip.addEventListener('pointermove', move);
      grip.addEventListener('pointerup', up);
    };
    grip.addEventListener('pointerdown', onDown);

    // Enquanto a pessoa não escolheu uma altura, a saída acompanha o que cabe: a barra de ferramentas pode quebrar em duas linhas
    // (pouca largura) e o aviso ("1 alteração gravada") ocupa uma linha, e o resultado precisa continuar inteiro à vista.
    const part = (id) => shadow.querySelector('#' + id);
    const toolbar = part('toolbar');
    const note = part('note');
    const high = (el) => el?.offsetHeight ?? 0;
    const fit = () => {
      if (heights.has(key)) return;
      base = kind === 'grid' ? heightFor(visible(rowsNow), high(toolbar) + high(note)) : high(toolbar) + high(part('run')) + high(note) + high(part('cmd')) + 12;
      apply();
    };
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(fit) : undefined;
    for (const el of [toolbar, note, part('run'), part('cmd')]) if (el) observer?.observe(el);

    // a saída que pode ter gráficos (o último resultado da célula) vem com a lista deles, mesmo vazia
    const charts = Array.isArray(data.charts)
      ? attachCharts({
          root: shadow.querySelector('.dbgrid'),
          post: (m) => post(key, m),
          onLayout: (need) => { chartNeed = need; apply(); },
          state: { ...(chartStates.get(key) ?? { charts: data.charts, view: data.chartView }), mapPrefs },
        })
      : undefined;

    const send = (message) => {
      if (message.type === 'charts') { charts?.receive(message); return; }
      if (message.type === 'tile') { charts?.tile(message); return; }
      if (message.type === 'allRows') { charts?.loaded(message); return; }
      const map = message.type === 'map' ? message : message.type === 'prefs' ? message.map : null;
      if (map) { mapPrefs = { ...map, chart: undefined }; charts?.map(map); }
      if (message.type === 'map') return;
      if (message.type === 'result' || message.type === 'running') { kind = kindOf(message); rowsNow = message.result?.rows?.length ?? 0; fit(); }
      if (message.type === 'prefs' && typeof message.notebookPageSize === 'number') { pageSize = message.notebookPageSize; fit(); }
      for (const cb of [...listeners]) cb(message);
      if (message.type === 'result' || message.type === 'running') charts?.result(kind === 'grid' ? message.result : null, message.limit);
    };
    outputs.set(key, {
      send,
      dispose() {
        observer?.disconnect();
        if (charts) { chartStates.set(key, charts.state()); charts.dispose(); }
        grip.removeEventListener('pointerdown', onDown);
        handle.dispose();
        listeners.clear();
      },
    });
    send(first);
    signal?.addEventListener('abort', () => { if (outputs.get(key)?.send === send) drop(key); });
  }

  return {
    renderOutputItem: render,
    disposeOutputItem(id) {
      if (id === undefined) {
        for (const key of [...outputs.keys()]) drop(key);
        keyOf.clear();
        return;
      }
      const key = keyOf.get(id);
      keyOf.delete(id);
      if (key !== undefined) drop(key);
    },
  };
};
