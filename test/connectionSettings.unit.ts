// As conexões no settings.json: ler o que a pessoa escreveu à mão, adotar o que muda por fora (outra janela, Settings Sync), desfazer
// quando não dá para gravar, anotar quais segredos estão no cofre e pedir os que ficaram noutra máquina. E os botões da árvore
// (package.json), que dependem do `contextValue` de cada linha.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { ConnectionManager, scopedId } from '../src/core/connections';
import { mergeById, readConnections, readFolders } from '../src/core/connectionSettings';
import type { ConnectionConfig, ConnectionFolder, Driver, DriverFactory, Secrets } from '../src/core/types';
import { builtinFactories } from '../src/drivers';
import { serverFields } from '../src/drivers/serverFields';
import { MemoryStore } from './helpers';

/** Um banco de mentira que só aceita a senha certa. */
function fake(password = 'certa') {
  const seen: Secrets[] = [];
  const factory: DriverFactory = {
    kind: 'fake',
    label: 'Fake',
    fields: serverFields({ port: '1', user: 'u' }),
    create: (_config, secrets) => {
      seen.push(secrets);
      return {
        kind: 'fake',
        connect: async () => {
          if (secrets.password !== password) throw new Error('senha errada');
        },
        disconnect: async () => undefined,
        children: async () => [],
        execute: async () => ({ columns: [], rows: [], rowCount: 0, truncated: false, durationMs: 0 }),
      } satisfies Driver;
    },
  };
  return { factory, seen };
}

/** Como o settings.json: devolve cópias, avisa quando muda, e pode recusar gravações. */
class SettingsStore extends MemoryStore {
  private listener?: () => void;
  failing: 'configs' | 'folders' | undefined;
  writes: string[] = [];
  override load() {
    return structuredClone(this.configs);
  }
  override loadFolders() {
    return structuredClone(this.folders);
  }
  override async save(c: ConnectionConfig[]) {
    await new Promise((r) => setTimeout(r, 1));
    if (this.failing === 'configs') throw new Error('settings.json com alterações não salvas');
    this.writes.push('configs');
    this.configs = structuredClone(c);
    this.listener?.();
  }
  override async saveFolders(f: ConnectionFolder[]) {
    await new Promise((r) => setTimeout(r, 1));
    if (this.failing === 'folders') throw new Error('settings.json com alterações não salvas');
    this.writes.push('folders');
    this.folders = structuredClone(f);
    this.listener?.();
  }
  onDidChange(listener: () => void) {
    this.listener = listener;
    return { dispose: () => void (this.listener = undefined) };
  }
  /** Alguém de fora muda o arquivo. */
  outside(change: (s: SettingsStore) => void) {
    change(this);
    this.listener?.();
  }
}

const settled = () => new Promise((r) => setTimeout(r, 5));

describe('ler as conexões do settings.json', () => {
  it('o que a extensão gravou volta igual', () => {
    const list: ConnectionConfig[] = [
      { id: 'a1', name: 'Prod', kind: 'postgres', options: { host: 'h', port: '5432' }, folder: 'f', secretStorage: ['password'] },
      { id: 'b2', name: 'arquivos', kind: 'files', options: { files: ['a.csv', 'b.csv'] } },
    ];
    assert.deepEqual(readConnections(list), { items: list, rejected: [] });
  });

  it('escrita à mão: sem id ganha um que é sempre o mesmo; números e booleanos viram texto; id repetido (copiar e colar) não se confunde', () => {
    const raw = [
      { name: 'à mão', kind: 'postgres', options: { host: 'h', port: 5432, ssh: true, nada: null } },
      { id: 'x', name: 'original', kind: 'mysql', options: {} },
      { id: 'x', name: 'cópia', kind: 'mysql', options: {} },
      { id: 'tem#cerquilha', name: 'id inválido', kind: 'mysql' },
    ];
    const first = readConnections(raw).items;
    assert.deepEqual(first[0]!.options, { host: 'h', port: '5432', ssh: 'true' });
    assert.equal(new Set(first.map((c) => c.id)).size, 4);
    assert.equal(first[1]!.id, 'x');
    assert.ok(first.every((c) => !c.id.includes('#')));
    assert.deepEqual(readConnections(structuredClone(raw)).items, first);
    // a ordem não muda o id de quem não tem
    assert.equal(readConnections([raw[1], raw[0]]).items[1]!.id, first[0]!.id);
  });

  it('o que não dá para entender fica à parte (volta para o arquivo ao gravar); um valor que não é lista não quebra nada', () => {
    const raw = ['texto', { name: 'sem tipo' }, { kind: 'postgres' }, null, { name: 'ok', kind: 'redis' }];
    const { items, rejected } = readConnections(raw);
    assert.deepEqual(items.map((c) => c.name), ['ok']);
    assert.deepEqual(rejected, ['texto', { name: 'sem tipo' }, { kind: 'postgres' }, null]);
    for (const bad of [undefined, null, 'x', 3, {}]) assert.deepEqual(readConnections(bad), { items: [], rejected: [] });
  });

  it('pastas em círculo não somem da árvore: uma delas vai para a raiz', () => {
    const { items } = readFolders([{ id: 'a', name: 'A', parent: 'b' }, { id: 'b', name: 'B', parent: 'a' }, { id: 'c', name: 'C', parent: 'b' }, { id: 'd', name: 'D', parent: 'd' }]);
    assert.deepEqual(items.map((f) => [f.id, f.parent]), [['a', undefined], ['b', 'a'], ['c', 'b'], ['d', undefined]]);
  });

  it('juntar com as de uma versão anterior: pelo id, sem repetir', () => {
    assert.deepEqual(mergeById([{ id: 'a', n: 1 }], [{ id: 'a', n: 2 }, { id: 'b', n: 3 }]), [{ id: 'a', n: 1 }, { id: 'b', n: 3 }]);
  });
});

describe('o settings.json muda por fora', () => {
  async function setup() {
    const store = new SettingsStore();
    const mgr = new ConnectionManager(store, [fake().factory]);
    const mk = (name: string) => mgr.add({ name, kind: 'fake', options: { host: name }, secrets: { password: 'certa' } });
    const [a, b] = [await mk('a'), await mk('b')];
    await mgr.connect(a.id);
    await mgr.connect(b.id);
    let changes = 0;
    mgr.onDidChange(() => changes++);
    return { store, mgr, a, b, changes: () => changes };
  }

  it('as próprias gravações não contam como mudança de fora', async () => {
    const { store, mgr, a, changes } = await setup();
    await mgr.update(a.id, { name: 'a2' });
    await settled();
    assert.equal(changes(), 1);
    store.outside(() => undefined);
    await settled();
    assert.equal(changes(), 1, 'aviso sem mudança: nada a fazer');
  });

  it('renomear e mudar de pasta mantém a sessão; mudar o endereço a fecha; quem não mudou continua sendo o mesmo objeto', async () => {
    const { store, mgr, a, b, changes } = await setup();
    store.outside((s) => (s.configs[0]!.name = 'renomeada'));
    await settled();
    assert.equal(mgr.get(a.id)!.name, 'renomeada');
    assert.equal(mgr.status(a.id), 'connected');
    assert.equal(mgr.get(b.id), b);
    store.outside((s) => (s.configs[0]!.options.host = 'outro'));
    await settled();
    assert.equal(mgr.status(a.id), 'disconnected');
    assert.equal(mgr.status(b.id), 'connected');
    assert.equal(changes(), 2);
  });

  it('conexão que some fecha a sessão, mas o segredo fica: ela pode voltar', async () => {
    const { store, mgr, a } = await setup();
    const saved = structuredClone(store.configs);
    store.outside((s) => s.configs.shift());
    await settled();
    assert.equal(mgr.get(a.id), undefined);
    assert.equal(mgr.status(a.id), 'disconnected');
    assert.deepEqual(await store.getSecrets(a.id), { password: 'certa' });
    store.outside((s) => (s.configs = saved));
    await settled();
    await mgr.connect(a.id);
  });

  it('mudanças seguidas daqui não se desfazem com o aviso atrasado da anterior', async () => {
    const { mgr, a, b } = await setup();
    const f = await mgr.addFolder('F');
    await Promise.all([mgr.moveConnection(a.id, { folder: f.id }), mgr.moveConnection(b.id, { folder: f.id }), mgr.renameFolder(f.id, 'G')]);
    await settled();
    assert.deepEqual(mgr.list().map((c) => c.folder), [f.id, f.id]);
    assert.equal(mgr.folder(f.id)!.name, 'G');
  });
});

describe('não deu para gravar (settings.json com alterações não salvas)', () => {
  it('nada muda na memória nem no cofre, e o erro sobe', async () => {
    const store = new SettingsStore();
    const mgr = new ConnectionManager(store, [fake().factory]);
    const a = await mgr.add({ name: 'a', kind: 'fake', options: {}, secrets: { password: 'p1' } });
    store.failing = 'configs';
    await assert.rejects(mgr.add({ name: 'b', kind: 'fake', options: {}, secrets: { password: 'x' } }), /não salvas/);
    await assert.rejects(mgr.update(a.id, { name: 'z', secrets: { password: 'p2' } }), /não salvas/);
    await assert.rejects(mgr.remove(a.id), /não salvas/);
    await settled();
    assert.deepEqual(mgr.list().map((c) => c.name), ['a']);
    assert.deepEqual([...store.secrets.values()], [{ password: 'p1' }]);
  });

  it('só uma das duas listas gravada: vale o que ficou no arquivo', async () => {
    const store = new SettingsStore();
    const mgr = new ConnectionManager(store, [fake().factory]);
    const f = await mgr.addFolder('F');
    const a = await mgr.add({ name: 'a', kind: 'fake', options: {}, folder: f.id });
    store.failing = 'folders';
    await assert.rejects(mgr.removeFolder(f.id), /não salvas/);
    await settled();
    assert.deepEqual(mgr.folders().map((x) => x.name), ['F']);
    assert.equal(mgr.get(a.id)!.folder, store.configs[0]!.folder);
  });
});

describe('os segredos anotados na conexão', () => {
  it('só os nomes, nunca os valores; acompanham o que se troca e o que se apaga', async () => {
    const store = new SettingsStore();
    const mgr = new ConnectionManager(store, [fake().factory]);
    const a = await mgr.add({ name: 'a', kind: 'fake', options: {}, secrets: { password: 's3gredo' } });
    assert.deepEqual(a.secretStorage, ['password']);
    assert.equal(JSON.stringify(store.configs).includes('s3gredo'), false);
    assert.deepEqual((await mgr.update(a.id, { secrets: { sshPassword: 'x' } })).secretStorage, ['password', 'sshPassword']);
    assert.deepEqual((await mgr.update(a.id, { clearSecrets: ['password'] })).secretStorage, ['sshPassword']);
    assert.equal('secretStorage' in (await mgr.update(a.id, { clearSecrets: ['sshPassword'] })), false);
    assert.equal('secretStorage' in (await mgr.add({ name: 'sem', kind: 'fake', options: {} })), false);
  });

  it('conexões de uma versão que não anotava: a anotação sai do cofre e as duas listas são regravadas', async () => {
    const store = new SettingsStore();
    store.configs = [{ id: 'velha', name: 'v', kind: 'fake', options: {} }, { id: 'sem', name: 's', kind: 'fake', options: {} }];
    store.folders = [{ id: 'f', name: 'F' }];
    store.secrets.set('velha', { password: 'p', sshPassphrase: 'q' });
    const mgr = new ConnectionManager(store, [fake().factory]);
    await mgr.adopt(['velha', 'sem']);
    assert.deepEqual(store.configs.map((c) => c.secretStorage), [['password', 'sshPassphrase'], undefined]);
    assert.deepEqual(store.writes, ['configs', 'folders']);
  });
});

describe('a conexão veio de outra máquina, a senha não', () => {
  function setup(options: ConnectionConfig['options'] = {}, secretStorage = ['password']) {
    const store = new SettingsStore();
    store.configs = [{ id: 'c', name: 'Prod', kind: 'fake', options, secretStorage }];
    const { factory, seen } = fake();
    const mgr = new ConnectionManager(store, [factory]);
    const asked: string[][] = [];
    const answer = (value: Secrets | undefined) =>
      (mgr.askSecrets = async (config, fields) => {
        asked.push([config.name, ...fields.map((f) => f.key)]);
        await settled();
        return value;
      });
    return { store, mgr, asked, answer, seen };
  }

  it('pergunta ao conectar e guarda no cofre daqui; da próxima vez não pergunta', async () => {
    const { store, mgr, asked, answer } = setup();
    answer({ password: 'certa' });
    assert.equal(await mgr.needsSecrets('c'), true);
    await mgr.connect('c');
    assert.deepEqual(asked, [['Prod', 'password']]);
    assert.deepEqual(await store.getSecrets('c'), { password: 'certa' });
    assert.equal(await mgr.needsSecrets('c'), false);
    await mgr.disconnect('c');
    await mgr.connect('c');
    assert.equal(asked.length, 1);
  });

  it('senha errada não fica guardada: pergunta de novo', async () => {
    const { store, mgr, asked, answer } = setup();
    answer({ password: 'errada' });
    await assert.rejects(mgr.connect('c'), /senha errada/);
    assert.deepEqual(await store.getSecrets('c'), {});
    answer({ password: 'certa' });
    await mgr.connect('c');
    assert.equal(asked.length, 2);
  });

  it('desistir (ou não haver a quem perguntar, como na sessão do MCP) diz o que falta e não tenta conectar', async () => {
    const { mgr, asked, answer, seen } = setup();
    answer(undefined);
    await assert.rejects(mgr.connect('c'), /saved on another computer.*Password/);
    await assert.rejects(mgr.driver('c', 'mcp'), /saved on another computer/);
    assert.equal(asked.length, 1, 'a sessão paralela não pergunta');
    assert.equal(seen.length, 0);
  });

  it('a conexão e um banco dela abrindo juntos perguntam uma vez só', async () => {
    const { mgr, asked, answer } = setup();
    answer({ password: 'certa' });
    await Promise.all([mgr.driver('c'), mgr.driver(scopedId('c', 'x'))]);
    assert.equal(asked.length, 1);
  });

  it('só pede o que vale com as opções da conexão (a senha do SSH, só com o túnel por senha)', async () => {
    const off = setup({}, ['password', 'sshPassword', 'sshPassphrase']);
    off.answer({ password: 'certa' });
    await off.mgr.connect('c');
    assert.deepEqual(off.asked, [['Prod', 'password']]);
    const on = setup({ ssh: 'true', sshAuth: 'password' }, ['password', 'sshPassword', 'sshPassphrase']);
    on.answer({ password: 'certa' });
    await on.mgr.connect('c');
    assert.deepEqual(on.asked, [['Prod', 'password', 'sshPassword']]);
  });

  it('editar aqui sem digitar a senha não apaga a anotação (ela continua na outra máquina)', async () => {
    const { mgr } = setup();
    assert.deepEqual((await mgr.update('c', { name: 'Produção' })).secretStorage, ['password']);
  });
});

describe('package.json: configuração e botões da árvore', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  /** Os comandos que aparecem numa linha da árvore com este `contextValue`: os botões, na ordem, ou o menu. */
  const shown = (viewItem: string, inline: boolean): string[] =>
    (pkg.contributes.menus['view/item/context'] as { command: string; when: string; group: string }[])
      .filter((m) => m.when.startsWith('view == dbaser.connections') && m.group.startsWith('inline') === inline)
      .filter((m) => {
        const re = /viewItem =~ \/(.+?)\/(?=\s|\)|$)/.exec(m.when);
        return (re ? new RegExp(re[1]!).test(viewItem) : false) || m.when.includes(`viewItem == ${viewItem}`);
      })
      .sort((a, b) => Number(a.group.split('@')[1] ?? 0) - Number(b.group.split('@')[1] ?? 0))
      .map((m) => m.command.replace('dbaser.', ''));

  it('os tipos oferecidos no settings.json são os dos drivers', () => {
    const kinds = pkg.contributes.configuration.properties['dbaser.connections'].items.properties.kind.enum;
    assert.deepEqual([...kinds].sort(), builtinFactories.map((f) => f.kind).sort());
  });

  it('botões da conexão: conectar, consulta, notebook, atualizar (só conectada), dump (só onde há dump), editar', () => {
    assert.deepEqual(shown('connection.dump.on', true), ['disconnect', 'newQuery', 'newNotebook', 'refreshConnection', 'dump', 'editConnection']);
    assert.deepEqual(shown('connection.dump.erd.on', true), shown('connection.dump.on', true));
    assert.deepEqual(shown('connection.dump.off', true), ['connect', 'newQuery', 'newNotebook', 'dump', 'editConnection']);
    assert.deepEqual(shown('connection.on', true), ['disconnect', 'newQuery', 'newNotebook', 'refreshConnection', 'editConnection']);
  });

  it('o menu da conexão continua completo em todos os tipos; o diagrama só onde a conexão é o banco', () => {
    const always = ['editConnection', 'newNotebook', 'removeConnection', 'copyConnectionString', 'moveToFolder', 'moveUp', 'moveDown'];
    for (const kind of ['', '.dump', '.dump.erd']) for (const state of ['on', 'off', 'busy']) {
      const menu = shown(`connection${kind}.${state}`, false);
      for (const c of always) assert.ok(menu.includes(c), `${c} em connection${kind}.${state}`);
      assert.equal(menu.includes('dump'), kind !== '');
      assert.equal(menu.includes('openDiagram'), kind === '.dump.erd');
    }
  });

  it('views: abrir dados e ver definição, como nas triggers e procedures; bancos e esquemas mantêm dump e diagrama', () => {
    assert.deepEqual(shown('view.data', true), ['openTable', 'showDefinition']);
    assert.deepEqual(shown('table.data', true), ['openTable']);
    assert.deepEqual(shown('trigger', true), ['showDefinition']);
    for (const node of ['database.erd', 'schema.erd', 'database.scope.erd']) assert.ok(shown(node, false).includes('dump') && shown(node, false).includes('openDiagram'), node);
  });
});
