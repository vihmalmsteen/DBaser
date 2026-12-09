// A página do grid (painel de resultados e aba de dados): monta a grade (results.js) na janela inteira e liga a grade à extensão
// pela API da webview. O renderizador de saídas de notebook monta a mesma grade de outro jeito (sem acquireVsCodeApi).
(function () {
  const vscode = acquireVsCodeApi();
  window.DBaserGrid.mount({
    container: document.getElementById('app'),
    host: {
      post: (m) => vscode.postMessage(m),
      onMessage: (cb) => {
        const listener = (event) => cb(event.data);
        window.addEventListener('message', listener);
        return () => window.removeEventListener('message', listener);
      },
    },
    test: document.body.dataset.test === '1',
  });
})();
