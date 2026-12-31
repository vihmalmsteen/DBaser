// Estado da sessão de cada conexão (conectada, conectando, desconectada) e os avisos de mudança, com um driver de mentira.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConnectionManager } from '../src/core/connections';
import type { ConnectionConfig, Driver, DriverFactory } from '../src/core/types';
import { MemoryStore } from './helpers';

interface Control {
  /** Resolve (ou rejeita) o `connect()` que está esperando. */
  release?: (error?: Error) => void;
  alive: boolean;
  disconnected: number;
  created: number;
}

/** Fábrica cujo `connect()` só termina quando o teste manda (`release`). */
function fake(control: Control, hold = true): DriverFactory {
  return {
    kind: 'fake',
    label: 'Fake',
    fields: [],
    create: (_config: ConnectionConfig): Driver => {
      control.created++;
      return {
        kind: 'fake',
        isAlive: () => control.alive,
        connect: () =>
          hold
            ? new Promise<void>((resolve, reject) => {
                control.release = (e) => (e ? reject(e) : resolve());
              })
            : Promise.resolve(),
        disconnect: async () => {
          control.disconnected++;
        },
        children: async () => [],
        execute: async () => ({ columns: [], rows: [], rowCount: 0, truncated: false, durationMs: 0 }),
      };
    },
  };
}

const setup = async (hold = true) => {
  const control: Control = { alive: true, disconnected: 0, created: 0 };
  const mgr = new ConnectionManager(new MemoryStore(), [fake(control, hold)]);
  const conn = await mgr.add({ name: 'x', kind: 'fake', options: {} });
  const events: string[] = [];
  mgr.onDidChangeStatus((id) => events.push(`${id === conn.id ? 'x' : id}:${mgr.status(id)}`));
  return { mgr, conn, control, events };
};
const tick = () => new Promise((r) => setImmediate(r));

describe('estado da conexão', () => {
  it('nunca aberta = desconectada, e dizer o estado não abre nada', async () => {
    const { mgr, conn, control, events } = await setup();
    assert.equal(mgr.status(conn.id), 'disconnected');
    assert.equal(mgr.lastError(conn.id), undefined);
    assert.equal(control.created, 0);
    assert.deepEqual(events, []);
  });

  it('conectando enquanto o driver abre; conectada quando abre; cada mudança é avisada', async () => {
    const { mgr, conn, control, events } = await setup();
    const opening = mgr.connect(conn.id);
    assert.equal(mgr.status(conn.id), 'connecting');
    await tick(); control.release!();
    await opening;
    await tick();
    assert.equal(mgr.status(conn.id), 'connected');
    assert.deepEqual(events, ['x:connecting', 'x:connected']);
  });

  it('várias chamadas ao mesmo tempo compartilham a sessão (uma abertura, um aviso de cada)', async () => {
    const { mgr, conn, control, events } = await setup();
    const a = mgr.driver(conn.id);
    const b = mgr.driver(conn.id);
    await tick(); control.release!();
    await Promise.all([a, b]);
    await tick();
    assert.equal(control.created, 1);
    assert.deepEqual(events, ['x:connecting', 'x:connected']);
  });

  it('falhou ao abrir: volta a desconectada, guarda o motivo e avisa; tentar de novo e conseguir apaga o motivo', async () => {
    const { mgr, conn, control, events } = await setup();
    const first = mgr.connect(conn.id);
    await tick(); control.release!(new Error('senha errada'));
    await assert.rejects(first, /senha errada/);
    await tick();
    assert.equal(mgr.status(conn.id), 'disconnected');
    assert.equal(mgr.lastError(conn.id), 'senha errada');
    assert.deepEqual(events, ['x:connecting', 'x:disconnected']);
    const second = mgr.connect(conn.id);
    await tick(); control.release!();
    await second;
    await tick();
    assert.equal(mgr.status(conn.id), 'connected');
    assert.equal(mgr.lastError(conn.id), undefined, 'conectou: o erro antigo não vale mais');
  });

  it('desconectar fecha o driver, avisa, e a próxima chamada reabre', async () => {
    const { mgr, conn, control, events } = await setup(false);
    await mgr.connect(conn.id);
    await tick();
    events.length = 0;
    await mgr.disconnect(conn.id);
    assert.equal(mgr.status(conn.id), 'disconnected');
    assert.equal(control.disconnected, 1);
    assert.deepEqual(events, ['x:disconnected']);
    await mgr.driver(conn.id);
    await tick();
    assert.equal(control.created, 2);
    assert.equal(mgr.status(conn.id), 'connected');
  });

  it('desconectar uma conexão que nunca abriu não faz nada nem avisa', async () => {
    const { mgr, conn, events } = await setup();
    await mgr.disconnect(conn.id);
    assert.deepEqual(events, []);
  });

  it('desconectar enquanto abre cancela o aviso de "conectada" que viria depois', async () => {
    const { mgr, conn, control, events } = await setup();
    const opening = mgr.connect(conn.id);
    const closing = mgr.disconnect(conn.id);
    await tick(); control.release!();
    await Promise.allSettled([opening, closing]);
    await tick();
    assert.equal(mgr.status(conn.id), 'disconnected');
    assert.ok(!events.includes('x:connected'), events.join(','));
  });

  it('o servidor derrubou a sessão: já conta como desconectada, e checkLiveness solta e avisa', async () => {
    const { mgr, conn, control, events } = await setup(false);
    await mgr.connect(conn.id);
    await tick();
    events.length = 0;
    control.alive = false;
    assert.equal(mgr.status(conn.id), 'disconnected', 'só de olhar o estado');
    assert.deepEqual(mgr.checkLiveness(), [conn.id]);
    assert.deepEqual(events, ['x:disconnected']);
    assert.deepEqual(mgr.checkLiveness(), [], 'já foi solta: não avisa de novo');
    control.alive = true;
    await mgr.driver(conn.id);
    assert.equal(control.created, 2, 'a próxima chamada reconecta');
  });

  it('uma sessão derivada (banco do PostgreSQL) tem o estado dela, e desconectar a base fecha as duas', async () => {
    const { mgr, conn } = await setup(false);
    await mgr.connect(conn.id);
    await mgr.connect(`${conn.id}#outro`);
    await tick();
    assert.equal(mgr.status(`${conn.id}#outro`), 'connected');
    await mgr.disconnect(conn.id);
    assert.equal(mgr.status(conn.id), 'disconnected');
    assert.equal(mgr.status(`${conn.id}#outro`), 'disconnected');
  });

  it('quem escuta pode parar de escutar', async () => {
    const { mgr, conn } = await setup(false);
    const seen: string[] = [];
    const sub = mgr.onDidChangeStatus((id) => seen.push(id));
    sub.dispose();
    await mgr.connect(conn.id);
    assert.deepEqual(seen, []);
  });
});
