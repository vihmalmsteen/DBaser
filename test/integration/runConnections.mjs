// Roda só a suíte das conexões no settings.json e dos botões da conexão. Ver run.mjs.
process.env.DBASER_TEST_SUITE = 'connections';
await import('./run.mjs');
