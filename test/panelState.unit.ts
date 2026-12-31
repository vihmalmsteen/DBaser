// Abas que voltam ao reabrir a janela (diagrama ER, aba de dados, formulário de conexão): o estado que a página guardou com setState volta
// ao WebviewPanelSerializer e só é usado se tiver o formato certo. Estado ausente (aba de antes desta versão), de outra versão ou estragado
// = a aba fecha em vez de abrir vazia.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PANEL_STATE_VERSION, parseErdState, parseFormState, parseTableState } from '../src/core/panelState';

const v = PANEL_STATE_VERSION;
const BAD = [undefined, null, 0, '', 'x', [], {}, { v: 0 }, { v: v + 1 }, { v: String(v) }];

describe('parseErdState', () => {
  it('a conexão inteira (sem escopo) e um escopo (banco/esquema)', () => {
    assert.deepEqual(parseErdState({ v, connectionId: 'c1', label: 'MRO' }), { v, connectionId: 'c1', label: 'MRO' });
    const ref = { kind: 'schema', path: ['loja', 'public'] };
    assert.deepEqual(parseErdState({ v, connectionId: 'c1#loja', ref, label: 'public (MRO)' }), { v, connectionId: 'c1#loja', ref, label: 'public (MRO)' });
    // PostgreSQL: o nó de banco tem caminho vazio
    assert.deepEqual(parseErdState({ v, connectionId: 'c1', ref: { kind: 'database', path: [] }, label: 'x' })?.ref, { kind: 'database', path: [] });
  });
  it('estado ausente, de outra versão ou estragado: nada', () => {
    for (const bad of BAD) assert.equal(parseErdState(bad), undefined, JSON.stringify(bad));
    assert.equal(parseErdState({ v, label: 'x' }), undefined, 'sem conexão');
    assert.equal(parseErdState({ v, connectionId: 'c1' }), undefined, 'sem título');
    assert.equal(parseErdState({ v, connectionId: 'c1', label: 'x', ref: { kind: 'tabela', path: ['a'] } }), undefined, 'tipo de nó desconhecido');
    assert.equal(parseErdState({ v, connectionId: 'c1', label: 'x', ref: { kind: 'schema', path: ['a', 1] } }), undefined, 'caminho com número');
    assert.equal(parseErdState({ v, connectionId: 'c1', label: 'x', ref: { kind: 'schema', path: 'a' } }), undefined, 'caminho que não é lista');
  });
  it('só copia o que conhece (nada de campos extras vindos da página)', () => {
    const s = parseErdState({ v, connectionId: 'c1', label: 'x', ref: { kind: 'schema', path: ['a'], evil: 1, meta: { t: 'hash' } }, extra: true });
    assert.deepEqual(s, { v, connectionId: 'c1', label: 'x', ref: { kind: 'schema', path: ['a'], meta: { t: 'hash' } } });
  });
});

describe('parseTableState', () => {
  const base = { v, connectionId: 'c1', ref: { kind: 'table', path: ['main', 'entregas'] }, title: 'main.entregas' };
  it('a tabela, com o filtro e a ordenação da última página', () => {
    assert.deepEqual(parseTableState({ ...base, filter: 'id > 10', sort: [{ column: 'id', desc: true }, { column: 'nome' }] }), {
      ...base,
      filter: 'id > 10',
      sort: [{ column: 'id', desc: true }, { column: 'nome', desc: false }],
    });
  });
  it('filtro e ordenação estragados viram vazios (a tabela ainda abre)', () => {
    assert.deepEqual(parseTableState({ ...base, filter: 3, sort: 'id' }), { ...base, filter: '', sort: [] });
    assert.deepEqual(parseTableState({ ...base, sort: [null, { column: '' }, { column: 'ok' }] })?.sort, [{ column: 'ok', desc: false }]);
  });
  it('chave do Redis e coleção do Mongo (o meta do driver volta junto)', () => {
    const ref = { kind: 'key', path: ['0', 'user:1'], meta: { type: 'hash' }, copyText: 'user:1' };
    assert.deepEqual(parseTableState({ ...base, ref, title: 'user:1', filter: '', sort: [] })?.ref, ref);
  });
  it('sem tabela, caminho vazio, sem título ou de outra versão: nada', () => {
    for (const bad of BAD) assert.equal(parseTableState(bad), undefined, JSON.stringify(bad));
    assert.equal(parseTableState({ ...base, ref: undefined }), undefined);
    assert.equal(parseTableState({ ...base, ref: { kind: 'table', path: [] } }), undefined);
    assert.equal(parseTableState({ ...base, title: '' }), undefined);
    assert.equal(parseTableState({ ...base, v: v + 1 }), undefined);
  });
});

describe('parseFormState', () => {
  it('nova conexão ou a conexão que estava sendo editada', () => {
    assert.deepEqual(parseFormState({ v }), { v });
    assert.deepEqual(parseFormState({ v, editing: 'c1' }), { v, editing: 'c1' });
  });
  it('estado ausente, de outra versão ou com id estragado: nada', () => {
    for (const bad of BAD) assert.equal(parseFormState(bad), undefined, JSON.stringify(bad));
    assert.equal(parseFormState({ v, editing: '' }), undefined);
    assert.equal(parseFormState({ v, editing: 7 }), undefined);
  });
});
