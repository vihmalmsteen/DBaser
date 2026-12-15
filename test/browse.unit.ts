// A árvore em detalhe: pastas por tipo de objeto e a formatação de tamanhos e contagens (parte pura).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { describeRelation, folder, formatBytes, formatRowCount, groupOf, GROUPS, joinDescription } from '../src/core/browse';

describe('formatBytes', () => {
  it('KB, MB, GB como na árvore do DBCode: inteiro acima de 10, uma casa abaixo', () => {
    assert.equal(formatBytes(0), '0B');
    assert.equal(formatBytes(512), '512B');
    assert.equal(formatBytes(8192), '8KB');
    assert.equal(formatBytes(81920), '80KB');
    assert.equal(formatBytes(1536), '1.5KB');
    assert.equal(formatBytes(12 * 1024 * 1024), '12MB');
    assert.equal(formatBytes(248 * 1024 * 1024), '248MB');
    assert.equal(formatBytes(2.8 * 1024 ** 3), '2.8GB');
    assert.equal(formatBytes(3 * 1024 ** 3), '3GB');
    assert.equal(formatBytes(1.5 * 1024 ** 4), '1.5TB');
  });
  it('arredondar não deixa "1024KB": vira 1MB', () => {
    assert.equal(formatBytes(1023.9 * 1024), '1MB');
    assert.equal(formatBytes(1024 * 1024 - 1), '1MB');
  });
  it('sem valor, negativo ou lixo: não escreve nada', () => {
    for (const bad of [undefined, null, -1, NaN, Infinity]) assert.equal(formatBytes(bad as number), undefined, String(bad));
  });
});

describe('formatRowCount', () => {
  it('exato até 999; depois "mil", "mi", "bi" em português', () => {
    assert.equal(formatRowCount(0), '0');
    assert.equal(formatRowCount(19), '19');
    assert.equal(formatRowCount(246), '246');
    assert.equal(formatRowCount(999), '999');
    assert.equal(formatRowCount(1000), '1k');
    assert.equal(formatRowCount(1400), '1k');
    assert.equal(formatRowCount(6200), '6k');
    assert.equal(formatRowCount(45_000), '45k');
    assert.equal(formatRowCount(19_400), '19k');
    assert.equal(formatRowCount(999_499), '999k');
    assert.equal(formatRowCount(999_999), '1M');
    assert.equal(formatRowCount(1_200_000), '1.2M');
    assert.equal(formatRowCount(34_000_000), '34M');
    assert.equal(formatRowCount(3_500_000_000), '3.5B');
  });
});

describe('describeRelation', () => {
  it('linhas e tamanho; "~" quando o servidor só estima; linha vazia não aparece', () => {
    assert.equal(describeRelation({ rows: 246, bytes: 81920 }), '246 rows, 80KB');
    assert.equal(describeRelation({ rows: 246, bytes: 81920, estimate: true }), '~246 rows, 80KB');
    assert.equal(describeRelation({ rows: 1, bytes: 8192 }), '1 row, 8KB');
    assert.equal(describeRelation({ rows: 0, bytes: 8192 }), '8KB');
    assert.equal(describeRelation({ rows: 0, bytes: 0 }), undefined, 'tamanho zero não diz nada');
    assert.equal(describeRelation({ rows: -1, bytes: 8192, estimate: true }), '8KB', 'o PostgreSQL usa -1 para "nunca analisada"');
    assert.equal(describeRelation({ rows: 45_000, bytes: 12 * 1024 * 1024 }), '45k rows, 12MB');
  });
  it('a nota vem antes', () => {
    assert.equal(describeRelation({ note: 'materializada', rows: 20, bytes: 16384, estimate: true }), 'materializada, ~20 rows, 16KB');
    assert.equal(describeRelation({ note: 'estrangeira' }), 'estrangeira');
  });
  it('sem nada para dizer: undefined', () => {
    assert.equal(describeRelation({}), undefined);
    assert.equal(describeRelation({ rows: 0, bytes: null }), undefined);
  });
});

describe('pastas', () => {
  it('com itens: contagem na descrição e seta; sem itens: aparece igual, sem contagem e sem seta', () => {
    const full = folder('tables', ['public'], 5);
    assert.deepEqual(full, { ref: { kind: 'folder', path: ['public'], meta: { group: 'tables' } }, label: 'Tables', description: '5', hasChildren: true });
    const empty = folder('views', ['public'], 0);
    assert.equal(empty.hasChildren, false);
    assert.equal(empty.description, undefined);
    assert.equal(empty.label, 'Database views');
  });
  it('o grupo volta do endereço do nó; nó que não é pasta (ou grupo desconhecido) não tem grupo', () => {
    assert.equal(groupOf(folder('functions', ['x'], 1).ref), 'functions');
    assert.equal(groupOf({ kind: 'table', path: ['t'] }), undefined);
    assert.equal(groupOf({ kind: 'folder', path: [], meta: { group: 'nada' } }), undefined);
    assert.equal(groupOf({ kind: 'folder', path: [] }), undefined);
  });
  it('todo grupo tem nome em português e ícone', () => {
    for (const [id, g] of Object.entries(GROUPS)) assert.ok(g.label && g.icon, id);
    assert.equal(GROUPS.procedures.label, 'Stored procedures');
    assert.equal(GROUPS.matviews.label, 'Materialized views');
  });
});

describe('joinDescription', () => {
  it('ignora o que falta', () => {
    assert.equal(joinDescription('3GB', 'Padrão'), '3GB, Padrão');
    assert.equal(joinDescription(undefined, 'Padrão', false, ''), 'Padrão');
    assert.equal(joinDescription(undefined, null, ''), undefined);
  });
});
