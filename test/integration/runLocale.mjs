// Roda a suíte de idioma: o VS Code abre em pt-br (ver run.mjs).
process.env.DBASER_TEST_LOCALE = 'pt-br';
await import('./run.mjs');
