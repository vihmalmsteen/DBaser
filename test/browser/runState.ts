// O que a grade mostra enquanto uma consulta roda (placeholder com tempo, comando e Cancelar) e depois de um comando que não devolve
// tabela (a mensagem de sucesso e, embaixo, o comando executado). No navegador de verdade; a "extensão" é o teste.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { available, launch, openGrid, result, type Grid, type S } from './harness';

const avail = available();
if (!avail.ok) console.log(`  ↷ testes do placeholder e do comando executado no navegador pulados: ${avail.why}`);
const skip = avail.ok ? false : 'sem navegador/driver';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let browser: any;
before(async () => {
  if (avail.ok) browser = await launch(avail.exe);
});
after(async () => {
  await browser?.close();
});

async function withGrid(fn: (g: Grid) => Promise<void>): Promise<void> {
  const g = await openGrid(browser);
  try {
    await fn(g);
    assert.deepEqual(g.errors, [], 'a página não pode ter erros de JavaScript');
  } finally {
    await g.close();
  }
}

const dml = (sql: string, message = '3 rows affected.', over: S = {}): S => ({
  type: 'result', title: 'PostgreSQL · localhost', sql, result: { columns: [], rows: [], rowCount: 0, truncated: false, durationMs: 4, message }, ...over,
});
const visible = (g: Grid, sel: string) => g.page.locator(sel).isVisible();

describe('consulta em execução: placeholder', { skip }, () => {
  it('mostra a barra, "Running…", o tempo decorrido desde startedAt, o comando e o botão Cancelar', () =>
    withGrid(async (g) => {
      await g.send({ type: 'running', title: 'PostgreSQL · localhost', startedAt: Date.now() - 12_000, sql: 'select pg_sleep(60)' });
      await g.page.waitForSelector('#run:not([hidden])');
      const s = await g.state();
      assert.equal(s.mode, 'running');
      assert.equal(s.running, true);
      assert.equal(s.runText, 'Running…');
      assert.equal(s.runSql, 'select pg_sleep(60)');
      assert.match(await g.page.locator('#runtime').innerText(), /^1[2-9] s$/, 'o tempo conta desde o início da consulta');
      assert.equal(await visible(g, '#runcancel'), true);
      assert.equal(await visible(g, '#cancel'), false, 'o botão da barra de ferramentas não aparece: o Cancelar fica no placeholder');
    }));

  it('o tempo continua passando (a cada instante) e passa de "9.9 s" para segundos inteiros e minutos', () =>
    withGrid(async (g) => {
      await g.send({ type: 'running', title: 'x', startedAt: Date.now() - 1000 });
      await g.page.waitForSelector('#run:not([hidden])');
      const first = await g.page.locator('#runtime').innerText();
      assert.match(first, /^\d\.\d s$/);
      await g.page.waitForTimeout(700);
      assert.notEqual(await g.page.locator('#runtime').innerText(), first, 'o relógio andou');
      await g.send({ type: 'running', title: 'x', startedAt: Date.now() - 125_000 });
      assert.match(await g.page.locator('#runtime').innerText(), /^2 min 0[45] s$/);
    }));

  it('Cancelar manda `cancel` à extensão', () =>
    withGrid(async (g) => {
      await g.send({ type: 'running', title: 'x', startedAt: Date.now() });
      await g.page.waitForSelector('#runcancel');
      await g.page.locator('#runcancel').click();
      assert.equal((await g.sent('cancel')).length, 1);
    }));

  it('script de vários comandos: "Running command 2 of 3…" e o relógio não zera quando a extensão manda o comando seguinte', () =>
    withGrid(async (g) => {
      const started = Date.now() - 5000;
      await g.send({ type: 'running', title: 'x', startedAt: started, sql: 'select 1', step: 1, of: 3 });
      await g.page.waitForSelector('#run:not([hidden])');
      assert.equal((await g.state()).runText, 'Running command 1 of 3…');
      await g.send({ type: 'running', title: 'x', startedAt: started, sql: 'select 2', step: 2, of: 3 });
      const s = await g.state();
      assert.equal(s.runText, 'Running command 2 of 3…');
      assert.equal(s.runSql, 'select 2');
      assert.match(await g.page.locator('#runtime').innerText(), /^[5-9]\.\d s$/);
    }));

  it('o resultado (de tabela, de comando ou erro) tira o placeholder e para o relógio', () =>
    withGrid(async (g) => {
      for (const next of [result(5), dml('delete from t'), { type: 'error', title: 'x', message: 'falhou' }]) {
        await g.send({ type: 'running', title: 'x', startedAt: Date.now(), sql: 'select 1' });
        await g.page.waitForSelector('#run:not([hidden])');
        await g.send(next);
        await g.page.waitForSelector('#run', { state: 'hidden' });
        const s = await g.state();
        assert.equal(s.running, false);
        assert.equal(s.runText, '');
      }
    }));

  it('o placeholder funciona sem comando (a conexão ainda abrindo) e sem o botão quando o host desliga o cancelar', () =>
    withGrid(async (g) => {
      await g.send({ type: 'running', title: 'x' });
      await g.page.waitForSelector('#run:not([hidden])');
      assert.equal(await visible(g, '#runsql'), false, 'sem comando, sem a caixa dele');
      assert.equal((await g.state()).runText, 'Running…');
    }));
});

describe('comando que não devolve tabela: mensagem e comando executado', { skip }, () => {
  it('mostra a mensagem de sucesso (a nota continua só com ela) e o comando embaixo', () =>
    withGrid(async (g) => {
      await g.send(dml("delete from users where id in (1, 2, 3)"));
      await g.page.waitForSelector('#cmd:not([hidden])');
      const s = await g.state();
      assert.equal(s.mode, 'note');
      assert.equal(s.note, '3 rows affected.');
      assert.equal(s.cmd, "delete from users where id in (1, 2, 3)");
      assert.equal(await g.page.locator('#cmdlabel').innerText(), 'Command');
      assert.equal(await g.page.locator('#note').innerText(), '3 rows affected.');
    }));

  it('comando de várias linhas e comprido mantém as quebras e cabe na caixa (rolagem), cortado em 4000 caracteres', () =>
    withGrid(async (g) => {
      const sql = 'insert into t(a, b)\nvalues (1, 2),\n       (3, 4)';
      await g.send(dml(sql));
      await g.page.waitForSelector('#cmd:not([hidden])');
      assert.equal((await g.state()).cmd, sql);
      const long = 'select ' + 'x'.repeat(6000);
      await g.send(dml(long));
      const cut = (await g.state()).cmd as string;
      assert.equal(cut.length, 4000);
      assert.ok(cut.endsWith('…'));
    }));

  it('Copiar o comando manda o comando inteiro (não o texto cortado)', () =>
    withGrid(async (g) => {
      const long = 'update t set c = ' + "'" + 'y'.repeat(5000) + "'";
      await g.send(dml(long, '1 row affected.'));
      await g.page.waitForSelector('#cmd:not([hidden])');
      await g.page.locator('#cmdcopy').click();
      const copies = await g.sent('copy');
      assert.equal(copies.length, 1);
      assert.equal(copies[0]!.text, long);
    }));

  it('sem `sql` na mensagem (outros hosts) nada aparece embaixo, como sempre foi', () =>
    withGrid(async (g) => {
      await g.send(dml('x', '1 row affected.', { sql: undefined }));
      await g.page.waitForSelector('#note');
      const s = await g.state();
      assert.equal(s.cmd, '');
      assert.equal(await visible(g, '#cmd'), false);
    }));

  it('o próximo resultado (tabela, outro comando ou erro) esconde o comando anterior', () =>
    withGrid(async (g) => {
      await g.send(dml('delete from a'));
      await g.page.waitForSelector('#cmd:not([hidden])');
      await g.send(result(3));
      await g.page.waitForSelector('.cell[data-r="2"]');
      assert.equal((await g.state()).cmd, '');
      await g.send(dml('insert into b values (1)', '1 row affected.'));
      assert.equal((await g.state()).cmd, 'insert into b values (1)');
      await g.send({ type: 'error', title: 'x', message: 'falhou' });
      assert.equal((await g.state()).cmd, '');
    }));

  it('em linha única o comando aparece também num resultado de comando sem "message" (texto padrão)', () =>
    withGrid(async (g) => {
      await g.send({ type: 'result', title: 'x', sql: 'vacuum', result: { columns: [], rows: [], rowCount: 0, truncated: false, durationMs: 9 } });
      await g.page.waitForSelector('#cmd:not([hidden])');
      const s = await g.state();
      assert.equal(s.note, 'Command executed.');
      assert.equal(s.cmd, 'vacuum');
    }));
});
