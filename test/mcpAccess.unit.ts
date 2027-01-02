// Acesso dos agentes de IA (MCP) por conexão: a leitura do que está gravado (e da lista das versões antigas), liberar e mudar, e a ordem
// da lista. As pastas da árvore não dão acesso a nada. E os botões da vista MCP, que dependem dos `when` do package.json.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { inTreeOrder, readAccess, shareOnly, storeAccess, withAccess } from '../src/core/mcpAccess';
import type { ConnectionConfig } from '../src/core/types';

const conn = (id: string, folder?: string): ConnectionConfig => ({ id, name: id, kind: 'sqlite', options: {}, ...(folder ? { folder } : {}) });
const plain = (access: ReadonlyMap<string, string>) => Object.fromEntries(access);

describe('acesso do MCP por conexão', () => {
  it('sem nada gravado, nenhuma está liberada; a lista das versões antigas entra perguntando, nunca no automático', () => {
    assert.deepEqual(plain(readAccess(undefined)), {});
    assert.deepEqual(plain(readAccess(undefined, ['a', 7, 'b'])), { a: 'ask', b: 'ask' });
    assert.deepEqual(plain(readAccess({ connections: {} }, ['a'])), {}, 'a lista antiga só vale enquanto não há nada gravado');
  });
  it('um acesso por pasta que tenha ficado gravado não libera nada; valor desconhecido ou formato errado também não', () => {
    assert.deepEqual(plain(readAccess({ connections: { a: 'ask', b: 'off', c: 'futuro', d: 'auto' }, folders: { f: 'auto' } })), { a: 'ask', d: 'auto' });
    for (const broken of [{}, [], { connections: [] }, { connections: null }, { connections: 'x' }, { folders: { f: 'ask' } }]) assert.deepEqual(plain(readAccess(broken)), {});
    assert.equal(readAccess({ connections: {} }).get('constructor'), undefined);
  });
  it('gravar e ler de volta dá no mesmo', () => {
    const access = readAccess({ connections: JSON.parse('{"a":"ask","__proto__":"auto"}') });
    assert.equal(access.size, 2);
    assert.deepEqual(readAccess(JSON.parse(JSON.stringify(storeAccess(access)))), access);
  });
  it('liberar só algumas: quem já estava continua no modo em que estava, quem entra pergunta, quem sai volta a perguntar se for marcada de novo', () => {
    const access = withAccess(readAccess(undefined, ['a', 'b']), 'a', 'auto');
    assert.deepEqual(plain(shareOnly(access, ['a', 'c'])), { a: 'auto', c: 'ask' });
    assert.deepEqual(plain(shareOnly(shareOnly(access, ['b']), ['a', 'b'])), { a: 'ask', b: 'ask' });
    assert.deepEqual(plain(withAccess(access, 'a', undefined)), { b: 'ask' });
  });
  it('a lista segue a ordem da árvore: o que está nas pastas (subpastas antes) e, no fim, a raiz; pasta que sumiu vale como raiz', () => {
    const folders = [{ id: 'dev', name: 'Dev' }, { id: 'prod', name: 'Prod' }, { id: 'testes', name: 'Testes', parent: 'dev' }];
    const connections = [conn('solta'), conn('dev1', 'dev'), conn('prod1', 'prod'), conn('orfa', 'sumiu'), conn('t1', 'testes')];
    assert.deepEqual(inTreeOrder(connections, folders).map((c) => c.id), ['t1', 'dev1', 'prod1', 'solta', 'orfa']);
  });
});

describe('vista MCP: botões das linhas', () => {
  const { menus, views, viewsWelcome, commands } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).contributes;
  const inline = (viewItem: string): string[] =>
    (menus['view/item/context'] as { command: string; when: string; group: string }[])
      .filter((m) => m.group.startsWith('inline') && m.when.startsWith('view == dbaser.mcp ') && m.when.endsWith(`viewItem == ${viewItem}`))
      .map((m) => m.command.replace('dbaser.mcp.', ''));

  it('o modo automático só aparece numa conexão liberada, e desligá-lo só onde está ligado', () => {
    assert.deepEqual([inline('mcp.connection.off'), inline('mcp.connection.ask'), inline('mcp.connection.auto')], [[], ['autoOn'], ['autoOff']]);
    assert.deepEqual([inline('mcp.server'), inline('mcp.connections')], [['turnOff'], ['chooseConnections']]);
  });
  it('fica abaixo das conexões e, com o servidor desligado, explica e oferece ligar', () => {
    assert.deepEqual(views.dbaser.map((v: { id: string }) => v.id), ['dbaser.connections', 'dbaser.mcp']);
    assert.equal(viewsWelcome.find((w: { view: string }) => w.view === 'dbaser.mcp').when, '!config.dbaser.mcp.enabled');
    for (const file of ['../package.nls.json', '../package.nls.pt-br.json']) {
      const text = JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'))['welcome.mcp'] as string;
      const [, command] = /^\[[^\]]+\]\(command:([\w.]+)\)$/m.exec(text) ?? []; // sozinho na linha: o VS Code faz dele um botão
      assert.ok(commands.some((c: { command: string }) => c.command === command), text);
    }
  });
});
