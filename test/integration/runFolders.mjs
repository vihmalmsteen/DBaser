// Roda só a suíte das pastas da árvore de conexões. Ver run.mjs.
process.env.DBASER_TEST_SUITE = 'folders';
await import('./run.mjs');
