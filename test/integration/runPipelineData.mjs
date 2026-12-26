// Roda só a suíte de que dado cada célula lê (o mesmo nome em várias células) e dos caminhos `${workspaceFolder}`. Ver run.mjs.
process.env.DBASER_TEST_SUITE = 'pipelineData';
await import('./run.mjs');
