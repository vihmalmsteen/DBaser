// Um arquivo gravado por várias janelas do VS Code: aqui as "janelas" são processos de verdade, gravando ao mesmo tempo.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { readShared, updateShared } from '../src/core/sharedFile';

type Counts = Record<string, number>;
/** Soma um na conta de `id`, sem mexer nas outras. */
const bump = (path: string, id: string) =>
  updateShared(path, (raw) => {
    const all = JSON.parse(raw ?? '{}') as Counts; // um arquivo pela metade lança aqui
    return JSON.stringify({ ...all, [id]: (all[id] ?? 0) + 1 });
  });

const [, , role, childPath, childId, childTimes] = process.argv;
if (role === 'janela') {
  void (async () => {
    for (let i = 0; i < Number(childTimes); i++) await bump(childPath!, childId!);
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
} else {
  const dir = mkdtempSync(join(tmpdir(), 'dbaser-shared-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const at = (name: string) => join(dir, name, 'dados.json');
  const files = (name: string) => readdirSync(join(dir, name));

  describe('updateShared', () => {
    it('cria a pasta e o arquivo; o que ainda não existe chega como undefined', async () => {
      assert.equal(await readShared(at('novo')), undefined);
      const seen: (string | undefined)[] = [];
      await updateShared(at('novo'), (raw) => (seen.push(raw), 'um'));
      await updateShared(at('novo'), (raw) => (seen.push(raw), 'dois, com acento: ção'));
      assert.deepEqual(seen, [undefined, 'um']);
      assert.equal(await readShared(at('novo')), 'dois, com acento: ção');
      assert.deepEqual(files('novo'), ['dados.json'], 'sem trava nem temporário sobrando');
    });

    it('várias janelas (processos) ao mesmo tempo: nenhuma mudança se perde e o arquivo nunca fica pela metade', async () => {
      const ids = ['a', 'b', 'c', 'd'];
      const times = 40;
      const codes = await Promise.all(ids.map((id) => new Promise((done) => fork(__filename, ['janela', at('juntas'), id, String(times)]).once('exit', done))));
      assert.deepEqual(codes, [0, 0, 0, 0]);
      assert.deepEqual(JSON.parse(readFileSync(at('juntas'), 'utf8')), Object.fromEntries(ids.map((id) => [id, times])));
      assert.deepEqual(files('juntas'), ['dados.json']);
    });

    it('não conseguiu ler (não é falta do arquivo): lança e não grava, em vez de tratar como vazio', async () => {
      mkdirSync(at('ilegivel'), { recursive: true }); // uma pasta no lugar do arquivo: existe, mas não se lê
      let called = false;
      await assert.rejects(updateShared(at('ilegivel'), () => ((called = true), 'x')));
      await assert.rejects(readShared(at('ilegivel')));
      assert.equal(called, false);
      assert.deepEqual(files('ilegivel'), ['dados.json']);
    });

    it('erro ao calcular o novo conteúdo: o arquivo fica como estava e a trava é solta', async () => {
      await updateShared(at('erro'), () => 'antes');
      await assert.rejects(updateShared(at('erro'), () => { throw new Error('não deu'); }), /não deu/);
      assert.equal(readFileSync(at('erro'), 'utf8'), 'antes');
      assert.deepEqual(files('erro'), ['dados.json']);
    });

    it('a trava de uma janela que morreu no meio não impede de gravar', async () => {
      await updateShared(at('morta'), () => 'antes');
      const lock = at('morta') + '.lock';
      writeFileSync(lock, '');
      const old = new Date(Date.now() - 60_000);
      utimesSync(lock, old, old);
      await updateShared(at('morta'), (raw) => raw + ' e depois');
      assert.equal(readFileSync(at('morta'), 'utf8'), 'antes e depois');
      assert.ok(!existsSync(lock));
    });
  });
}
