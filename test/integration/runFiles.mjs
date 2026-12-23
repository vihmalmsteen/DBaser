// Roda só a suíte dos arquivos de dados abertos com o DBaser. Ver run.mjs.
process.env.DBASER_TEST_SUITE = 'files';
await import('./run.mjs');
