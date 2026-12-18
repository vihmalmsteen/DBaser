// Roda só a suíte do notebook como pipeline (conexão por célula, motor local, Python, COPY). Ver run.mjs.
process.env.DBASER_TEST_SUITE = 'pipeline';
await import('./run.mjs');
