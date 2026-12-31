import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { firstLine, QueryHistory, relativeTime, type HistoryEntry } from '../src/core/history';

const mem = (initial?: HistoryEntry[]) => {
  let data: HistoryEntry[] | undefined = initial;
  return { get: () => data, set: (e: HistoryEntry[]) => void (data = e) };
};
const base = { at: new Date().toISOString(), connectionId: 'c1', connectionName: 'Pg', ok: true, durationMs: 5 };

describe('QueryHistory com memória que devolve valor antigo', () => {
  it('execuções em sequência rápida não perdem entradas nem trocam a ordem (o eco do globalState do VS Code)', async () => {
    let disk: HistoryEntry[] | undefined;
    let stale: HistoryEntry[] | undefined; // o que a memória "devolve" por um instante depois de gravar
    const memory = {
      get: () => stale ?? disk,
      set: async (e: HistoryEntry[]) => {
        const previous = disk;
        disk = e;
        stale = previous; // leitura logo depois vê o valor anterior
        await new Promise((r) => setTimeout(r, 5));
        stale = undefined;
      },
    };
    const h = new QueryHistory(memory);
    await h.add({ ...base, text: 'A' });
    const slowB = h.add({ ...base, text: 'B' }); // sem esperar: a próxima começa antes de a gravação anterior terminar
    await h.add({ ...base, text: 'A' });
    await slowB;
    assert.deepEqual(h.list().map((e) => e.text), ['A', 'B']);
    assert.deepEqual(disk!.map((e) => e.text), ['A', 'B'], 'o que vai para o disco é a lista certa');
    await h.remove(h.list()[0]!.id);
    await h.add({ ...base, text: 'C' });
    assert.deepEqual(h.list().map((e) => e.text), ['C', 'B']);
    await h.clear();
    assert.deepEqual(h.list(), []);
  });
  it('começa pelo que já estava gravado', async () => {
    const h = new QueryHistory({ get: () => [{ ...base, id: 'x', text: 'antigo' }], set: () => undefined });
    assert.deepEqual(h.list().map((e) => e.text), ['antigo']);
    await h.add({ ...base, text: 'novo' });
    assert.deepEqual(h.list().map((e) => e.text), ['novo', 'antigo']);
  });
});

describe('QueryHistory', () => {
  it('a mais recente primeiro; texto vazio é ignorado; espaços nas pontas saem', async () => {
    const h = new QueryHistory(mem());
    await h.add({ ...base, text: '  SELECT 1  ' });
    await h.add({ ...base, text: '   ' });
    await h.add({ ...base, text: 'SELECT 2' });
    assert.deepEqual(h.list().map((e) => e.text), ['SELECT 2', 'SELECT 1']);
  });
  it('mesmo texto na mesma conexão sobe para o topo em vez de duplicar; em outra conexão é outra entrada', async () => {
    const h = new QueryHistory(mem());
    await h.add({ ...base, text: 'SELECT 1' });
    await h.add({ ...base, text: 'SELECT 2' });
    await h.add({ ...base, text: 'SELECT 1', durationMs: 99 });
    await h.add({ ...base, connectionId: 'c2', text: 'SELECT 1' });
    assert.deepEqual(h.list().map((e) => [e.connectionId, e.text]), [['c2', 'SELECT 1'], ['c1', 'SELECT 1'], ['c1', 'SELECT 2']]);
    assert.equal(h.list()[1]!.durationMs, 99, 'ficou o resultado da última execução');
  });
  it('repetir o mesmo texto soma execuções na entrada (por conexão); a primeira vez não traz contador', async () => {
    const m = mem();
    const h = new QueryHistory(m);
    await h.add({ ...base, text: 'SELECT 1' });
    assert.equal(h.list()[0]!.runs, undefined, 'uma execução só: sem contador');
    await h.add({ ...base, text: 'SELECT 1' });
    await h.add({ ...base, text: '  SELECT 1  ' }); // os espaços das pontas não separam
    await h.add({ ...base, text: 'SELECT 1', ok: false, error: 'falhou' }); // erro também conta como execução
    await h.add({ ...base, connectionId: 'c2', text: 'SELECT 1' });
    assert.deepEqual(h.list().map((e) => [e.connectionId, e.runs]), [['c2', undefined], ['c1', 4]]);
    assert.equal(h.list()[1]!.ok, false, 'o resultado mostrado é o da última execução');
    assert.equal(new QueryHistory(m).list()[1]!.runs, 4, 'o contador vai para a memória junto com a entrada');
  });
  it('entrada antiga, gravada sem contador, vale uma execução', async () => {
    const old = { ...base, id: 'x', at: '2026-01-01T00:00:00.000Z', text: 'SELECT 1' } as never;
    const h = new QueryHistory(mem([old]));
    await h.add({ ...base, text: 'SELECT 1' });
    assert.equal(h.list()[0]!.runs, 2);
  });
  it('respeita o limite, descartando as mais antigas', async () => {
    const h = new QueryHistory(mem(), () => 3);
    for (let i = 1; i <= 5; i++) await h.add({ ...base, text: `SELECT ${i}` });
    assert.deepEqual(h.list().map((e) => e.text), ['SELECT 5', 'SELECT 4', 'SELECT 3']);
  });
  it('remove uma entrada e limpa tudo; ids são únicos', async () => {
    const h = new QueryHistory(mem());
    await h.add({ ...base, text: 'a' });
    await h.add({ ...base, text: 'b' });
    const [b, a] = h.list();
    assert.notEqual(a!.id, b!.id);
    await h.remove(b!.id);
    assert.deepEqual(h.list().map((e) => e.text), ['a']);
    await h.clear();
    assert.deepEqual(h.list(), []);
  });
  it('guarda o erro e o número de linhas', async () => {
    const h = new QueryHistory(mem());
    await h.add({ ...base, text: 'SELEC', ok: false, error: 'erro de sintaxe' });
    await h.add({ ...base, text: 'SELECT 1', rows: 1 });
    assert.equal(h.list()[1]!.error, 'erro de sintaxe');
    assert.equal(h.list()[0]!.rows, 1);
  });
});

describe('formatação', () => {
  const now = Date.parse('2026-12-07T12:00:00Z');
  const ago = (s: number) => new Date(now - s * 1000).toISOString();
  it('relativeTime', () => {
    assert.equal(relativeTime(ago(10), now), 'just now');
    assert.equal(relativeTime(ago(5 * 60), now), '5 min ago');
    assert.equal(relativeTime(ago(3 * 3600), now), '3 h ago');
    assert.equal(relativeTime(ago(30 * 3600), now), 'yesterday');
    assert.equal(relativeTime(ago(12 * 86400), now), '12 days ago');
    assert.match(relativeTime(ago(90 * 86400), now), /\d{1,2}\/\d{1,2}\/\d{4}/);
  });
  it('firstLine ignora comentários e linhas em branco, e corta o que é longo', () => {
    assert.equal(firstLine('\n-- explica\n\n  SELECT *\nFROM t'), 'SELECT *');
    assert.equal(firstLine('x'.repeat(200), 10), 'xxxxxxxxx…');
    assert.equal(firstLine('-- só comentário'), '-- só comentário');
  });
});
