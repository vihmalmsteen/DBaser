// Lógica do grid sem DOM (media/gridlogic.js): o que o usuário digita, alternância de ordem e alterações pendentes.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const G = require('../media/gridlogic.js') as {
  fkCondition(refColumns: string[], values: unknown[], numeric?: boolean[]): string;
  fkQuery(table: string, refColumns: string[], values: unknown[], numeric?: boolean[]): string;
  fkTip(fk: { refTable: string; refColumns: string[] }, values: unknown[], numeric?: boolean[], open?: boolean): string;
  pickOptions(options: { value: string | null; label: string }[], text: string, typed: boolean, current: unknown): { shown: number[]; hi: number };
  parseInput(text: string, col: object, orig?: unknown): { ok: boolean; value?: unknown; error?: string };
  sameValue(a: unknown, b: unknown): boolean;
  editText(v: unknown): string;
  nextSort(sort: { column: string; desc: boolean }[], column: string, additive: boolean): { column: string; desc: boolean }[];
  buildChanges(rows: unknown[][], cols: { name: string }[], pend: unknown, pk: string[]): { updates: any[]; inserts: any[]; deletes: any[] };
  countChanges(pend: unknown): number;
  isNumericType(t: string): boolean;
  MIN_COL: number;
  MAX_COL: number;
  FIT_MAX: number;
  clampWidth(w: number): number;
  fitWidth(col: { name: string; type?: string; pk?: boolean }, texts: string[], measure: (t: string, kind: 'cell' | 'head' | 'type') => number, room?: number): number;
  reconcileView(prev: { sig: string; map: Map<string, number> } | undefined, cols: { name: string; type: string }[]): { sig: string; map: Map<string, number>; order: number[] | null; sort: unknown[] };
  widthKey(index: number, name: string): string;
  FILTER_ROOM: number;
  newFilter(): Filter;
  isFiltering(f: Filter | null | undefined): boolean;
  isTicked(f: Filter, key: string | null): boolean;
  valueKey(v: unknown): string | null;
  valueSearch(q: string): (key: string | null) => boolean;
  toggleValue(f: Filter, key: string | null, listed: (string | null)[]): Filter;
  tickAll(f: Filter, listed: (string | null)[]): Filter;
  tickNone(f: Filter): Filter;
  settleFilter(f: Filter): Filter | null;
  rowFilter(specs: { c: number; f: Filter }[]): ((row: unknown[]) => boolean) | null;
  distinctValues(rows: unknown[][], c: number, numeric: boolean, pass?: ((row: unknown[]) => boolean) | null): { key: string | null; n: number }[];
  rowJson(names: string[], values: unknown[]): string[];
  jsonDoc(parts: string[]): string;
};
interface Filter { q: string; only: boolean; set: Set<string | null> }

const col = (family: string, type: string, nullable = true) => ({ family, type, nullable });

describe('parseInput', () => {
  it('inteiros ficam como texto (sem perder 64 bits) e rejeitam lixo', () => {
    assert.deepEqual(G.parseInput(' 9223372036854775807 ', col('int', 'bigint')), { ok: true, value: '9223372036854775807' });
    assert.deepEqual(G.parseInput('+5', col('int', 'integer')), { ok: true, value: '5' });
    assert.equal(G.parseInput('5.5', col('int', 'integer')).ok, false);
    assert.equal(G.parseInput('1; DROP', col('int', 'integer')).ok, false);
    assert.match(G.parseInput('abc', col('int', 'integer')).error!, /whole number/);
  });
  it('decimais e floats', () => {
    assert.deepEqual(G.parseInput('10.50', col('decimal', 'numeric(10,2)')), { ok: true, value: '10.50' });
    assert.deepEqual(G.parseInput('.5', col('decimal', 'numeric')), { ok: true, value: '.5' });
    assert.deepEqual(G.parseInput('1e-3', col('float', 'double')), { ok: true, value: '1e-3' });
    assert.equal(G.parseInput('10,50', col('decimal', 'numeric')).ok, false, 'vírgula decimal é recusada, não adivinhada');
  });
  it('vazio vira NULL em coluna que aceita; erro em coluna NOT NULL', () => {
    assert.deepEqual(G.parseInput('', col('int', 'integer')), { ok: true, value: null });
    assert.equal(G.parseInput('', col('int', 'integer', false)).ok, false);
    assert.deepEqual(G.parseInput('', col('text', 'date')), { ok: true, value: null }, 'data em branco = NULL');
    assert.equal(G.parseInput('', col('text', 'date', false)).ok, false);
  });
  it('texto de verdade preserva o vazio e os espaços', () => {
    assert.deepEqual(G.parseInput('', col('text', 'varchar(20)')), { ok: true, value: '' });
    assert.deepEqual(G.parseInput('', col('text', 'text', false)), { ok: true, value: '' });
    assert.deepEqual(G.parseInput('  oi  ', col('text', 'text')), { ok: true, value: '  oi  ' });
    assert.deepEqual(G.parseInput('007', col('text', 'varchar(3)')), { ok: true, value: '007' });
  });
  it('booleano: pela família ou pelo valor atual', () => {
    for (const [t, v] of [['true', true], ['SIM', true], ['0', false], ['f', false]] as const) assert.equal(G.parseInput(t, col('bool', 'boolean')).value, v);
    assert.equal(G.parseInput('talvez', col('bool', 'boolean')).ok, false);
    assert.equal(G.parseInput('false', col('text', 'bit'), true).value, false, 'coluna cujo valor atual é booleano (bit do SQL Server)');
  });
});

describe('comparação e texto de edição', () => {
  it('sameValue: 5 e "5", objeto e seu JSON', () => {
    assert.ok(G.sameValue(5, '5'));
    assert.ok(G.sameValue({ a: 1 }, '{"a":1}'));
    assert.ok(!G.sameValue(null, ''));
    assert.ok(!G.sameValue('a', 'b'));
    assert.ok(G.sameValue(null, null));
  });
  it('editText', () => {
    assert.equal(G.editText(null), '');
    assert.equal(G.editText({ a: [1] }), '{"a":[1]}');
    assert.equal(G.editText(true), 'true');
  });
  it('isNumericType', () => {
    assert.ok(G.isNumericType('bigint') && G.isNumericType('numeric(10,2)') && G.isNumericType('long'));
    assert.ok(!G.isNumericType('int4[]') && !G.isNumericType('text'));
  });
});

describe('nextSort', () => {
  const asc = (column: string) => ({ column, desc: false });
  const desc = (column: string) => ({ column, desc: true });
  it('sem Shift: asc → desc → nada, e trocar de coluna recomeça', () => {
    assert.deepEqual(G.nextSort([], 'a', false), [asc('a')]);
    assert.deepEqual(G.nextSort([asc('a')], 'a', false), [desc('a')]);
    assert.deepEqual(G.nextSort([desc('a')], 'a', false), []);
    assert.deepEqual(G.nextSort([asc('a'), asc('b')], 'c', false), [asc('c')]);
  });
  it('com Shift: soma, alterna e remove só a coluna clicada', () => {
    assert.deepEqual(G.nextSort([asc('a')], 'b', true), [asc('a'), asc('b')]);
    assert.deepEqual(G.nextSort([asc('a'), asc('b')], 'a', true), [desc('a'), asc('b')]);
    assert.deepEqual(G.nextSort([desc('a'), asc('b')], 'a', true), [asc('b')]);
  });
});

describe('buildChanges', () => {
  const cols = [{ name: 'id' }, { name: 'nome' }, { name: 'n' }];
  const rows = [[1, 'a', 10], [2, 'b', 20], [3, 'c', 30]];
  it('chave dos valores ORIGINAIS; exclusão vence edição; inserção só com o que foi preenchido', () => {
    const pend = {
      edits: new Map([[0, new Map([[0, '99'], [1, 'novo']])], [1, new Map([[1, 'x']])]]),
      inserts: [[undefined, 'ins', undefined], [undefined, undefined, '5']],
      deletes: new Set([1]),
    };
    const c = G.buildChanges(rows, cols, pend, ['id']);
    assert.deepEqual(c.updates, [{ key: { id: 1 }, set: { id: '99', nome: 'novo' } }]);
    assert.deepEqual(c.deletes, [{ key: { id: 2 } }]);
    assert.deepEqual(c.inserts, [{ nome: 'ins' }, { n: '5' }]);
    assert.equal(G.countChanges(pend), 1 + 2 + 1, 'a edição da linha 1 não conta: ela será excluída');
  });
  it('chave composta', () => {
    const pend = { edits: new Map([[2, new Map([[2, '1']])]]), inserts: [], deletes: new Set<number>() };
    assert.deepEqual(G.buildChanges(rows, cols, pend, ['id', 'nome']).updates[0].key, { id: 3, nome: 'c' });
  });
});

describe('largura das colunas', () => {
  // medidor de mentira: 7 px por caractere no texto da célula, 8 no nome, 5 no tipo
  const per = { cell: 7, head: 8, type: 5 } as const;
  const m = (t: string, kind: 'cell' | 'head' | 'type') => t.length * per[kind];

  it('clampWidth respeita o mínimo, o máximo e arredonda', () => {
    assert.equal(G.MIN_COL, 48);
    assert.equal(G.clampWidth(-500), 48);
    assert.equal(G.clampWidth(0), 48);
    assert.equal(G.clampWidth(47.4), 48);
    assert.equal(G.clampWidth(100.6), 101);
    assert.equal(G.clampWidth(99999), G.MAX_COL);
    assert.equal(G.clampWidth(G.MAX_COL), 2400);
  });

  it('fitWidth: o maior texto das linhas manda, com a margem interna', () => {
    const w = G.fitWidth({ name: 'id', type: 'int' }, ['1', '12345678901234567890', '22'], m);
    assert.equal(w, 20 * 7 + 18);
  });

  it('fitWidth: a coluna de chave estrangeira reserva o lugar do ícone (só quando o texto é que manda)', () => {
    const fk = G.fitWidth({ name: 'id', type: 'int' }, ['1', '12345678901234567890', '22'], m, 18);
    assert.equal(fk, 20 * 7 + 18 + 18);
    const wide = G.fitWidth({ name: 'descricao_longa_demais_para_a_coluna', type: 'text' }, ['a'], m, 18);
    assert.equal(wide, G.fitWidth({ name: 'descricao_longa_demais_para_a_coluna', type: 'text' }, ['a'], m), 'o cabeçalho maior que os dados não precisa do espaço');
  });

  it('fitWidth: o nome (com a marca PK e a seta de ordem) pode ser maior que os dados', () => {
    const plain = G.fitWidth({ name: 'descricao_longa', type: 'text' }, ['a', 'b'], m);
    assert.equal(plain, 15 * 8 + 22 + 18 + G.FILTER_ROOM, 'com o lugar do funil do filtro');
    const pk = G.fitWidth({ name: 'descricao_longa', type: 'text', pk: true }, ['a'], m);
    assert.equal(pk, plain + 24, 'a marca PK ocupa mais 24 px');
  });

  it('fitWidth: o tipo também conta, mas nunca abaixo do mínimo nem acima do teto de ajuste', () => {
    assert.equal(G.fitWidth({ name: 'x', type: 'character varying(255)' }, [], m), Math.max('character varying(255)'.length * 5, 1 * 8 + 22) + 18 + G.FILTER_ROOM);
    assert.equal(G.fitWidth({ name: '', type: '' }, [], m), 22 + 18 + G.FILTER_ROOM, 'sem nada para medir fica o lugar da seta, do funil e das margens');
    assert.equal(G.fitWidth({ name: 'a', type: 'text' }, ['x'.repeat(5000)], m), G.FIT_MAX, 'texto enorme para no teto de ajuste (1000 px)');
    assert.ok(G.FIT_MAX < G.MAX_COL, 'arrastar pode passar do que o ajuste automático escolhe');
  });

  it('fitWidth: mede no máximo 400 caracteres de cada célula (valores gigantes não travam)', () => {
    let longest = 0;
    G.fitWidth({ name: 'a', type: 't' }, ['y'.repeat(100_000)], (t, k) => {
      if (k === 'cell') longest = Math.max(longest, t.length);
      return m(t, k);
    });
    assert.equal(longest, 400);
  });

  it('reconcileView: mantém o que o usuário escolheu enquanto as colunas forem as mesmas', () => {
    const cols = [{ name: 'id', type: 'int' }, { name: 'nome', type: 'text' }];
    const first = G.reconcileView(undefined, cols);
    first.map.set(G.widthKey(1, 'nome'), 300);
    assert.equal(G.reconcileView(first, cols.map((c) => ({ ...c }))), first, 'mesma assinatura devolve o mesmo objeto, com as larguras');
    const other = G.reconcileView(first, [{ name: 'id', type: 'int' }, { name: 'nome', type: 'varchar' }]);
    assert.notEqual(other, first, 'mudou o tipo de uma coluna: recomeça');
    assert.equal(other.map.size, 0);
    assert.equal(G.reconcileView(first, [...cols].reverse()).map.size, 0, 'a ordem das colunas conta');
    assert.equal(G.reconcileView(first, [cols[0]!]).map.size, 0, 'menos colunas: recomeça');
  });

  it('widthKey distingue colunas com o mesmo nome (SELECT a.id, b.id)', () => {
    assert.notEqual(G.widthKey(0, 'id'), G.widthKey(1, 'id'));
    assert.equal(G.widthKey(2, 'nome'), G.widthKey(2, 'nome'));
  });
});

describe('filtro por coluna', () => {
  const rows = [['São Paulo', 10], ['Santos', 9], [null, 9], ['Rio', null], ['', 100], ['Santos', 2]];
  const names = (f: Filter) => { const pass = G.rowFilter([{ c: 0, f }]); return rows.filter((r) => !pass || pass(r)).map((r) => r[0]); };
  const listed = (f: Filter) => G.distinctValues(rows, 0, false).map((v) => v.key).filter(G.valueSearch(f.q));

  it('o texto é expressão regular e também vale ao pé da letra, sem diferenciar maiúsculas', () => {
    const find = (q: string, ...keys: (string | null)[]) => keys.filter(G.valueSearch(q));
    assert.deepEqual(find('^s|o$', 'Santos', 'Rio', 'Belém'), ['Santos', 'Rio']);
    assert.deepEqual(find('C++', 'C', 'C++ 17', 'c++'), ['C++ 17', 'c++'], 'expressão inválida: procura o texto');
    assert.deepEqual(find('R$ 10', 'R$ 10,00', 'R$ 20'), ['R$ 10,00'], 'válida, mas que não casaria com o que está escrito');
    assert.deepEqual(find('(11)', '(11) 9999', '(21) 9999'), ['(11) 9999']);
    assert.deepEqual(find('[a', 'x[a]', 'a'), ['x[a]'], 'no meio da digitação ainda não é uma expressão');
    assert.deepEqual(find('', 'a', '', null), ['a', '', null], 'sem texto, tudo');
    assert.deepEqual(find('^$', 'a', '', null), [''], 'os vazios');
  });

  it('sem acento no texto acha com e sem; com acento, só com', () => {
    const find = (q: string) => ['São Paulo', 'Sao Tome', 'Santos'].filter(G.valueSearch(q));
    assert.deepEqual(find('sao'), ['São Paulo', 'Sao Tome']);
    assert.deepEqual(find('são'), ['São Paulo']);
  });

  it('NULL só aparece quando o texto inteiro o descreve', () => {
    for (const q of ['null', 'NULL', '.*', 'santos|null']) assert.equal(G.valueSearch(q)(null), true, q);
    for (const q of ['n', 'nul', 'l', '^$', '(']) assert.equal(G.valueSearch(q)(null), false, q);
    assert.equal(G.valueSearch('null')('NULL'), true, 'o texto "NULL" é outro valor, e também casa');
  });

  it('valores diferentes com a contagem, em ordem (números pelo valor), NULL no fim; só das linhas que passam', () => {
    assert.deepEqual(G.distinctValues(rows, 1, true), [{ key: '2', n: 1 }, { key: '9', n: 2 }, { key: '10', n: 1 }, { key: '100', n: 1 }, { key: null, n: 1 }]);
    assert.deepEqual(G.distinctValues(rows, 0, false).map((v) => v.key), ['', 'Rio', 'Santos', 'São Paulo', null]);
    assert.deepEqual(G.distinctValues(rows, 1, true, (r) => r[0] === 'Santos').map((v) => v.key), ['2', '9']);
    assert.deepEqual(G.distinctValues([[{ a: 1 }], [{ a: 1 }], ['{"a":1}']], 0, false), [{ key: '{"a":1}', n: 3 }], 'o valor é o texto que a célula mostra');
    const many = Array.from({ length: 30_000 }, (_, i) => ['v' + String(29_999 - i).padStart(5, '0')]);
    const all = G.distinctValues(many, 0, false);
    assert.deepEqual([all.length, all[0]!.key, all.at(-1)!.key], [30_000, 'v00000', 'v29999']);
  });

  it('sem filtro tudo está marcado; digitar deixa só o que casa; desmarcar tira', () => {
    let f = G.newFilter();
    assert.deepEqual([G.isFiltering(f), G.isTicked(f, 'Rio'), names(f).length, G.rowFilter([{ c: 0, f }])], [false, true, 6, null]);
    f = { ...f, q: 'sa' };
    assert.deepEqual(names(f), ['São Paulo', 'Santos', 'Santos']);
    f = G.toggleValue(f, 'Santos', listed(f));
    assert.deepEqual([names(f), G.isTicked(f, 'Santos')], [['São Paulo'], false]);
    f = G.toggleValue(f, 'Santos', listed(f));
    assert.deepEqual(names(f).length, 3, 'marcar de novo volta');
    const noNull = G.toggleValue(G.newFilter(), null, listed(G.newFilter()));
    assert.deepEqual(names(noNull), ['São Paulo', 'Santos', 'Rio', '', 'Santos']);
    assert.equal(G.rowFilter([{ c: 0, f: noNull }])!(['Novo', 1]), true, 'um valor que ainda não tinha sido lido passa: só o desmarcado sai');
  });

  it('depois de "Limpar" passa só o que for marcado, juntando buscas; nada marcado não esconde nada', () => {
    let f = G.tickNone({ ...G.newFilter(), q: 'rio' });
    assert.deepEqual([G.isFiltering(f), G.isTicked(f, 'Rio'), names(f).length], [false, false, 6]);
    f = G.toggleValue(f, 'Rio', listed(f));
    assert.deepEqual(names(f), ['Rio']);
    f = { ...f, q: 'paulo' };
    assert.deepEqual(names(f), ['Rio'], 'agora o texto só procura na lista');
    f = G.toggleValue(f, 'São Paulo', listed(f));
    assert.deepEqual(names(f), ['São Paulo', 'Rio']);
    assert.deepEqual(names(G.tickAll({ ...f, q: '^sant' }, ['Santos'])), ['São Paulo', 'Santos', 'Rio', 'Santos'], '"Selecionar todos" soma o que a busca achou');
    assert.equal(G.isFiltering(G.tickAll({ ...f, q: '' }, [])), false, 'sem texto, tira o filtro');
    f = G.toggleValue(G.toggleValue(f, 'Rio', []), 'São Paulo', []);
    assert.equal(G.isFiltering(f), false, 'desmarcou todos: sem filtro');
  });

  it('desmarcar o último da lista não esvazia a grade: é o mesmo que "Limpar"', () => {
    const f = G.toggleValue({ ...G.newFilter(), q: 'rio' }, 'Rio', ['Rio']);
    assert.deepEqual([f.only, f.set.size, names(f).length], [true, 0, 6]);
    assert.deepEqual(names(G.tickAll(f, ['Rio'])), ['Rio'], '"Selecionar todos" volta a filtrar pelo texto');
  });

  it('ao fechar: sem filtro não fica nada; a busca de valores marcados não fica no texto; o texto que filtra fica', () => {
    assert.equal(G.settleFilter(G.newFilter()), null);
    assert.equal(G.settleFilter(G.tickNone({ ...G.newFilter(), q: 'x' })), null);
    assert.deepEqual(G.settleFilter({ q: 'ri', only: true, set: new Set(['Rio']) }), { q: '', only: true, set: new Set(['Rio']) });
    assert.equal(G.settleFilter({ ...G.newFilter(), q: 'ri' })!.q, 'ri');
  });

  it('filtros de duas colunas valem juntos', () => {
    const pass = G.rowFilter([{ c: 0, f: { ...G.newFilter(), q: 's' } }, { c: 1, f: { q: '', only: true, set: new Set(['9', '10']) } }])!;
    assert.deepEqual(rows.filter(pass), [['São Paulo', 10], ['Santos', 9]]);
  });
});

describe('a linha como JSON', () => {
  it('uma coluna por pedaço, na ordem da tela; junto, é o mesmo texto do JSON.stringify', () => {
    const doc = G.jsonDoc(G.rowJson(['id', 'nome', 'extra', 'novo'], [1, 'a "b"\n', { k: [1, 2] }, undefined]));
    assert.equal(doc, JSON.stringify({ id: 1, nome: 'a "b"\n', extra: { k: [1, 2] }, novo: null }, null, 2));
    assert.equal(G.jsonDoc([]), '{}');
  });
  it('nomes que são números não mudam de lugar, e coluna repetida não se perde', () => {
    assert.deepEqual(G.rowJson(['nome', '2024', 'id', 'ID', ''], ['a', 5, 1, 2, 3]).map((p) => p.trim()), ['"nome": "a",', '"2024": 5,', '"id": 1,', '"ID_2": 2,', '"column": 3']);
  });
  it('números grandes vão como o texto que chegou', () => {
    assert.deepEqual(G.rowJson(['n'], ['12345678901234567890']), ['  "n": "12345678901234567890"']);
  });
});

describe('espiar registro: a consulta mostrada na dica e no título do painel', () => {
  it('número sem aspas, texto com aspas (e aspas simples dobradas), booleano e NULL', () => {
    assert.equal(G.fkCondition(['id'], [4]), 'id = 4');
    assert.equal(G.fkCondition(['nome'], ["d'Ávila"]), "nome = 'd''Ávila'");
    assert.equal(G.fkCondition(['ativo'], [true]), 'ativo = true');
    assert.equal(G.fkCondition(['id'], [null]), 'id is null');
    assert.equal(G.fkCondition(['id'], [undefined]), 'id is null');
  });

  it('inteiro de 64 bits chega como texto: sem aspas se a coluna é numérica, com aspas se não é', () => {
    assert.equal(G.fkCondition(['id'], ['9223372036854775807'], [true]), 'id = 9223372036854775807');
    assert.equal(G.fkCondition(['id'], ['9223372036854775807'], [false]), "id = '9223372036854775807'");
    assert.equal(G.fkCondition(['id'], ['12abc'], [true]), "id = '12abc'", 'texto que não é número continua entre aspas');
    assert.equal(G.fkCondition(['preco'], ['3.50'], [true]), 'preco = 3.50');
  });

  it('chave composta junta com "and"; objeto (JSON) vira texto', () => {
    assert.equal(G.fkCondition(['a', 'b'], [1, 'x']), "a = 1 and b = 'x'");
    assert.equal(G.fkCondition(['doc'], [{ k: 1 }]), `doc = '{"k":1}'`);
  });

  it('fkQuery e fkTip: a consulta equivalente e o que o clique faz', () => {
    assert.equal(G.fkQuery('public.itens', ['id'], [10], [true]), 'select * from public.itens where id = 10');
    assert.equal(G.fkTip({ refTable: 'public.itens', refColumns: ['id'] }, [10], [true]), 'Relationship: select * from public.itens where id = 10\nClick to peek at the record');
    // o painel do ícone está aberto: o clique fecha
    assert.equal(G.fkTip({ refTable: 'public.itens', refColumns: ['id'] }, [10], [true], true), 'Relationship: select * from public.itens where id = 10\nClick to close the record panel');
  });
});

describe('pickOptions (lista de valores permitidos ao editar)', () => {
  const opts = ['CreditCard', 'DebitCard', 'Pix', 'Boleto', 'CreditCardInternational'].map((v) => ({ value: v, label: v }) as { value: string | null; label: string });
  const withNull = [...opts, { value: null, label: 'NULL' }];
  const labels = (o: typeof withNull, r: { shown: number[]; hi: number }) => ({ shown: r.shown.map((i) => o[i]!.label), hi: r.hi < 0 ? null : o[r.shown[r.hi]!]!.label });

  it('ao abrir: tudo, com o valor atual destacado (NULL também; maiúsculas diferentes contam; valor fora da lista: nada)', () => {
    assert.deepEqual(labels(opts, G.pickOptions(opts, 'Pix', false, 'Pix')), { shown: opts.map((o) => o.label), hi: 'Pix' });
    assert.equal(labels(withNull, G.pickOptions(withNull, '', false, null)).hi, 'NULL');
    assert.equal(labels(opts, G.pickOptions(opts, 'pix', false, 'pix')).hi, 'Pix');
    assert.equal(labels(opts, G.pickOptions(opts, 'Outro', false, 'Outro')).hi, null);
    assert.equal(labels(opts, G.pickOptions(opts, '', false, undefined)).hi, null); // linha nova (DEFAULT)
  });
  it('número da célula casa com o texto da opção', () => {
    const nums = ['1', '2', '3'].map((v) => ({ value: v, label: v }) as { value: string | null; label: string });
    assert.equal(labels(nums, G.pickOptions(nums, '2', false, 2)).hi, '2');
  });
  it('digitando: filtra por "contém" e destaca o igual, senão o que começa com o texto, senão o primeiro', () => {
    assert.deepEqual(labels(opts, G.pickOptions(opts, 'credit', true, 'Pix')), { shown: ['CreditCard', 'CreditCardInternational'], hi: 'CreditCard' });
    assert.deepEqual(labels(opts, G.pickOptions(opts, 'card', true, 'Pix')), { shown: ['CreditCard', 'DebitCard', 'CreditCardInternational'], hi: 'CreditCard' });
    assert.deepEqual(labels(opts, G.pickOptions(opts, 'deb', true, 'Pix')), { shown: ['DebitCard'], hi: 'DebitCard' });
    assert.deepEqual(labels(opts, G.pickOptions(opts, 'creditcardinternational', true, 'Pix')), { shown: ['CreditCardInternational'], hi: 'CreditCardInternational' });
    assert.deepEqual(labels(withNull, G.pickOptions(withNull, 'nu', true, 'Pix')), { shown: ['NULL'], hi: 'NULL' });
  });
  it('nada bate: lista vazia e nada destacado (Enter grava o texto); campo apagado: tudo, sem destaque', () => {
    assert.deepEqual(labels(opts, G.pickOptions(opts, 'xyz', true, 'Pix')), { shown: [], hi: null });
    assert.deepEqual(labels(opts, G.pickOptions(opts, '  ', true, 'Pix')), { shown: opts.map((o) => o.label), hi: null });
  });
});
