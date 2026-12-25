// Roda só a suíte dos painéis (.dbdash). Ver run.mjs.
process.env.DBASER_TEST_SUITE = 'dashboard';
await import('./run.mjs');
