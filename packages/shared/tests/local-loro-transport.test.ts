import { beforeEach, afterEach } from 'vitest';
import { Effect, Layer } from 'effect';
import { LocalLoroWriterTurn } from '../src/local-loro-writer';
import {
  makeLocalLoroWriterLegacy,
  type LocalLoroWriterLegacy,
} from '../src/local-loro-writer/legacy';
import { describe, expect, it, vi } from 'vitest';
import { Flock } from '@loro-dev/flock-wasm';
import { EphemeralStore, LoroDoc } from 'loro-crdt';
import {
  LocalLoroTransportAdapter,
  type LocalLoroDataPlaneConnection,
} from '../src/local-loro-transport';
import {
  LocalLoroDataPlaneServerLegacy,
  type LocalLoroDataPlaneServerConnection,
} from '../src/local-loro-data-plane-server';
import {
  base64ToBytes,
  createJsonLineSplitter,
  LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
  type LocalLoroDataPlaneClientMessage,
  type LocalLoroDataPlaneServerMessage,
} from '../src/local-loro-data-plane';
import { MemoryFlock } from './helpers/memory-flock';

// Deterministic in-memory transport: client.send → server.handleMessage and the
// server's per-connection sends → client listeners, both via a shared task queue.
// Loro fires subscribe callbacks on its own microtask timing, so `settle()` keeps
// draining + yielding until quiescent.
class Harness {
  private readonly tasks: Array<() => void | Promise<void>> = [];
  private readonly serverDocs = new Map<string, LoroDoc>();
  private readonly serverFlocks = new Map<string, MemoryFlock>();
  readonly server: LocalLoroDataPlaneServerLegacy;
  private connSeq = 0;

  constructor(
    readonly workspaceId = 'ws',
    // When set, the meta room resolves here instead of `resolveFlockDoc('meta')`,
    // mirroring the CLI wiring where the meta room is the repo's internal
    // metaFlock (the dispatch-critical path), not a named flock doc.
    metaFlock?: MemoryFlock,
    presenceSource?: ConstructorParameters<
      typeof LocalLoroDataPlaneServerLegacy
    >[0]['presenceSource']
  ) {
    this.server = new LocalLoroDataPlaneServerLegacy({
      writerLegacy,
      workspaceId,
      resolveDoc: async (docId) => this.serverDoc(docId),
      resolveFlockDoc: async (flockDocId) => this.serverFlock(flockDocId),
      resolveMetaFlock: metaFlock ? async () => metaFlock : undefined,
      presenceSource,
    });
  }

  serverDoc(docId: string): LoroDoc {
    const existing = this.serverDocs.get(docId);
    if (existing) return existing;
    const doc = new LoroDoc();
    this.serverDocs.set(docId, doc);
    return doc;
  }

  serverFlock(flockDocId: string): MemoryFlock {
    const existing = this.serverFlocks.get(flockDocId);
    if (existing) return existing;
    const flock = new MemoryFlock();
    this.serverFlocks.set(flockDocId, flock);
    return flock;
  }

  createClient(peerId?: string) {
    const id = `conn-${++this.connSeq}`;
    const messageListeners = new Set<(m: LocalLoroDataPlaneServerMessage) => void>();
    const statusListeners = new Set<(connected: boolean) => void>();
    let connected = true;
    const received: LocalLoroDataPlaneServerMessage[] = [];
    const serverConnection = {
      id,
      send: (message: LocalLoroDataPlaneServerMessage) => {
        if (!connected) return;
        received.push(message);
        this.tasks.push(() => {
          for (const listener of messageListeners) listener(message);
        });
      },
    };
    const connection = {
      send: (message: LocalLoroDataPlaneClientMessage) => {
        if (!connected) throw new Error('offline');
        this.tasks.push(async () => {
          // Pings are answered by the socket layer, never routed to the engine.
          if (message.type === 'ping') return;
          await this.server.handleMessage(serverConnection, message);
        });
      },
      onMessage: (listener: (m: LocalLoroDataPlaneServerMessage) => void) => {
        messageListeners.add(listener);
        return () => messageListeners.delete(listener);
      },
      onStatusChange: (listener: (c: boolean) => void) => {
        statusListeners.add(listener);
        return () => statusListeners.delete(listener);
      },
      isConnected: () => connected,
    };
    const adapter = new LocalLoroTransportAdapter({
      workspaceId: this.workspaceId,
      peerId,
      connection,
    });
    const setConnected = (next: boolean) => {
      if (connected === next) return;
      connected = next;
      if (!next) void this.server.handleDisconnectLegacy(serverConnection.id);
      else serverConnection.id += ':redial';
      for (const listener of statusListeners) listener(next);
    };
    return { adapter, setConnected, received };
  }

  async settle(): Promise<void> {
    for (let round = 0; round < 200; round += 1) {
      if (this.tasks.length === 0) {
        await vi.advanceTimersByTimeAsync(1);
        if (this.tasks.length === 0) return;
      }
      const batch = this.tasks.splice(0);
      for (const task of batch) {
        await task();
      }
      await vi.advanceTimersByTimeAsync(1);
    }
    throw new Error('settle_did_not_converge');
  }
}

const text = (doc: LoroDoc): string => doc.getText('t').toString();
const insert = (doc: LoroDoc, at: number, value: string): void => {
  doc.getText('t').insert(at, value);
  doc.commit();
};

describe('LocalLoroTransportAdapter push+delta sync', () => {
  it('uploads imported operations on an explicit sync of an already joined room', async () => {
    const harness = new Harness();
    const { adapter } = harness.createClient('import-peer');
    const doc = new LoroDoc();
    const subscription = adapter.joinDocRoom('doc-imported', doc);
    await harness.settle();
    await subscription.firstSyncedWithRemote;

    const recovered = new LoroDoc();
    insert(recovered, 0, 'recovered');
    doc.import(recovered.export({ mode: 'update' }));
    await harness.settle();
    // Imports are not local edits, so the live subscription leaves them alone.
    expect(text(harness.serverDoc('doc-imported'))).toBe('');

    await expect(adapter.syncDoc('doc-imported', doc)).resolves.toEqual({ ok: true });
    await harness.settle();
    expect(text(harness.serverDoc('doc-imported'))).toBe('recovered');
    recovered.free();
  });

  it('expires a withheld join into error, then accepts a replacement join', async () => {
    const sent: LocalLoroDataPlaneClientMessage[] = [];
    const listeners = new Set<(message: LocalLoroDataPlaneServerMessage) => void>();
    const deadlines: Array<() => void> = [];
    const adapter = new LocalLoroTransportAdapter({
      workspaceId: 'ws',
      peerId: 'deadline-peer',
      joinAttemptTimeoutMs: 120_000,
      scheduleTimeout: (callback) => {
        deadlines.push(callback);
        return callback;
      },
      cancelTimeout: () => {},
      connection: {
        send: (message) => sent.push(message),
        onMessage: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        onStatusChange: () => () => {},
        isConnected: () => true,
      },
    });
    const subscription = adapter.joinDocRoom('doc-timeout', new LoroDoc());
    const firstJoin = sent[0];
    expect(firstJoin?.type).toBe('join');
    expect(subscription.status).toBe('connecting');

    // No reply arrives. This is the adapter-owned transition the workspace
    // reconnect loop needs; it must not remain an indefinitely passive
    // `connecting`/`reconnecting` room.
    deadlines[0]?.();
    expect(subscription.status).toBe('error');

    await adapter.reconnect();
    const secondJoin = sent[1];
    expect(secondJoin?.type).toBe('join');
    if (secondJoin?.type !== 'join') throw new Error('replacement_join_not_sent');
    for (const listener of listeners) {
      listener({
        type: 'joined',
        protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
        workspaceId: 'ws',
        peerId: 'deadline-peer',
        requestId: secondJoin.requestId,
        room: { scope: 'doc', docId: 'doc-timeout' },
      });
    }
    await subscription.firstSyncedWithRemote;
    expect(subscription.status).toBe('joined');
  });

  it('does not publish Flock joined or first sync after a failed join import', async () => {
    const sent: LocalLoroDataPlaneClientMessage[] = [];
    const listeners = new Set<(message: LocalLoroDataPlaneServerMessage) => void>();
    let rejectImport = true;
    const adapter = new LocalLoroTransportAdapter({
      workspaceId: 'ws',
      peerId: 'flock-import-peer',
      connection: {
        send: (message) => sent.push(message),
        onMessage: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        onStatusChange: () => () => {},
        isConnected: () => true,
      },
    });
    const flock = {
      exportJson: () => [],
      importJson: async () => {
        if (rejectImport) throw new Error('import_failed');
      },
      version: () => ({}),
      subscribe: () => () => {},
    };
    const subscription = adapter.joinMetaRoom(flock);
    const deliverJoin = (requestId: string) => {
      for (const listener of listeners) {
        listener({
          type: 'joined',
          protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
          workspaceId: 'ws',
          peerId: 'flock-import-peer',
          requestId,
          room: { scope: 'meta' },
          payload: { kind: 'flock-json', bundle: [] },
        });
      }
    };
    const firstJoin = sent[0];
    if (firstJoin?.type !== 'join') throw new Error('initial_join_not_sent');
    deliverJoin(firstJoin.requestId);
    // Drain the explicitly gated async import/reconciliation chain; no clock
    // advancement is involved.
    for (let index = 0; index < 8; index += 1) {
      await Promise.resolve();
    }
    expect(subscription.status).toBe('error');

    rejectImport = false;
    await adapter.reconnect();
    const secondJoin = sent[1];
    if (secondJoin?.type !== 'join') throw new Error('replacement_join_not_sent');
    deliverJoin(secondJoin.requestId);
    await subscription.firstSyncedWithRemote;
    expect(subscription.status).toBe('joined');
  });

  it('converges two clients through the server', async () => {
    const harness = new Harness();
    const a = harness.createClient('peer-a');
    const b = harness.createClient('peer-b');
    const docA = new LoroDoc();
    const docB = new LoroDoc();
    a.adapter.joinDocRoom('doc-1', docA);
    b.adapter.joinDocRoom('doc-1', docB);
    await harness.settle();

    insert(docA, 0, 'from-a ');
    await harness.settle();
    insert(docB, text(docB).length, 'from-b');
    await harness.settle();

    expect(text(docA)).toBe(text(docB));
    expect(text(docA)).toContain('from-a');
    expect(text(docA)).toContain('from-b');
  });

  it('queues an offline local edit and resends it on reconnect (R3)', async () => {
    const harness = new Harness();
    const client = harness.createClient();
    const clientDoc = new LoroDoc();
    client.adapter.joinDocRoom('doc-1', clientDoc);
    await harness.settle();

    client.setConnected(false);
    insert(clientDoc, 0, 'offline-edit');
    await harness.settle();
    // Nothing reached the server while offline.
    expect(text(harness.serverDoc('doc-1'))).toBe('');

    client.setConnected(true);
    await harness.settle();
    expect(text(harness.serverDoc('doc-1'))).toBe('offline-edit');
  });

  it('syncs flock rooms across two clients', async () => {
    const harness = new Harness();
    const a = harness.createClient();
    const b = harness.createClient();
    const flockA = new MemoryFlock();
    const flockB = new MemoryFlock();
    a.adapter.joinMetaRoom(flockA);
    b.adapter.joinMetaRoom(flockB);
    await harness.settle();

    flockA.set('title', 'hello');
    await harness.settle();

    expect(flockB.get('title')).toBe('hello');
    expect(harness.serverFlock('meta').get('title')).toBe('hello');
  });

  it('routes the meta room to resolveMetaFlock, not resolveFlockDoc("meta")', async () => {
    // The CLI's internal metaFlock (where doc-metadata / latestUserMsgId live and
    // the dispatch watcher listens) must receive renderer meta writes. A regression
    // here silently swallows every dispatch: no CLI reaction, no logs.
    const metaFlock = new MemoryFlock();
    const harness = new Harness('ws', metaFlock);

    const client = harness.createClient();
    const flock = new MemoryFlock();
    client.adapter.joinMetaRoom(flock);
    await harness.settle();

    flock.set('latestUserMsgId', 'turn-1');
    await harness.settle();

    // Landed in the dispatch-critical metaFlock...
    expect(metaFlock.get('latestUserMsgId')).toBe('turn-1');
    // ...and NOT in the decoy named 'meta' flock doc.
    expect(harness.serverFlock('meta').get('latestUserMsgId')).toBeUndefined();
  });

  it('delivers presence to an adapter that joins no room, again after a redial', async () => {
    const presenceStore = new EphemeralStore(30_000);
    presenceStore.set('machine:m1', { kind: 'machine', machineId: 'm1' });
    const harness = new Harness('ws', undefined, {
      encodeLocalOrigin: () => presenceStore.encodeAll(),
      subscribeLocalOrigin: () => () => {},
    });
    const client = harness.createClient('renderer');
    await client.adapter.connect();
    await harness.settle();
    const presence = () => client.received.filter((m) => m.type === 'presence').length;
    expect(presence()).toBe(1);
    client.setConnected(false);
    client.setConnected(true);
    await harness.settle();
    expect(presence()).toBe(2);
    await client.adapter.close();
  });

  it('pushes presence on connect and on every presence change', async () => {
    const presenceStore = new EphemeralStore(30_000);
    const listeners = new Set<() => void>();
    const notify = () => {
      for (const listener of listeners) listener();
    };
    const server = new LocalLoroDataPlaneServerLegacy({
      writerLegacy,
      workspaceId: 'ws',
      resolveDoc: async () => new LoroDoc(),
      resolveFlockDoc: async () => {
        throw new Error('not used');
      },
      presenceSource: {
        encodeLocalOrigin: () => presenceStore.encodeAll(),
        subscribeLocalOrigin: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    });

    // Seed presence before the client connects.
    presenceStore.set('machine:m1', { kind: 'machine', machineId: 'm1' });
    notify();

    const received: LocalLoroDataPlaneServerMessage[] = [];
    const connection = {
      id: 'conn-1',
      send: (m: LocalLoroDataPlaneServerMessage) => received.push(m),
    };

    // First message registers the connection → gets the current presence snapshot.
    await server.handleMessage(connection, {
      type: 'join',
      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      requestId: 'r1',
      workspaceId: 'ws',
      peerId: 'renderer',
      room: { scope: 'doc', docId: 'doc-1' },
    });
    const presenceMessages = () => received.filter((m) => m.type === 'presence');
    await vi.waitFor(() => {
      expect(presenceMessages()).toHaveLength(1);
    });

    // A presence change pushes again; the receiver can decode it into a store.
    presenceStore.set('session:s1', { kind: 'session', sessionId: 's1' });
    notify();
    await vi.waitFor(() => {
      expect(presenceMessages()).toHaveLength(2);
    });

    const last = presenceMessages().at(-1);
    if (last?.type !== 'presence') throw new Error('expected presence message');
    const mirror = new EphemeralStore(30_000);
    mirror.apply(base64ToBytes(last.dataBase64));
    expect(mirror.keys().sort()).toEqual(['machine:m1', 'session:s1']);
  });
});

describe('local data plane doc-update chunking', () => {
  const CHUNK_WORKSPACE_ID = 'ws-chunk';
  const MAX_PAYLOAD_BYTES = 512;

  class ChunkHarness {
    private readonly tasks: Array<() => void | Promise<void>> = [];
    private readonly rendererListeners = new Set<(m: LocalLoroDataPlaneServerMessage) => void>();
    private readonly serverDocs = new Map<string, LoroDoc>();
    readonly pushed: LocalLoroDataPlaneServerMessage[] = [];
    readonly engine = new LocalLoroDataPlaneServerLegacy({
      writerLegacy,
      workspaceId: CHUNK_WORKSPACE_ID,
      resolveDoc: async (docId) => this.serverDoc(docId),
      resolveFlockDoc: async () => {
        throw new Error('unused');
      },
      maxPayloadBytes: MAX_PAYLOAD_BYTES,
    });

    private readonly sharedConnection = {
      id: 'dp:relay:1',
      send: (message: LocalLoroDataPlaneServerMessage) => {
        this.pushed.push(message);
        this.tasks.push(() => {
          for (const listener of this.rendererListeners) listener(message);
        });
      },
    };

    serverDoc(docId: string): LoroDoc {
      const existing = this.serverDocs.get(docId);
      if (existing) return existing;
      const doc = new LoroDoc();
      this.serverDocs.set(docId, doc);
      return doc;
    }

    createAdapter(peerId: string): LocalLoroTransportAdapter {
      const connection = {
        send: (message: LocalLoroDataPlaneClientMessage) => {
          this.tasks.push(async () => {
            if (message.type === 'ping') return;
            await this.engine.handleMessage(this.sharedConnection, message);
          });
        },
        onMessage: (listener: (m: LocalLoroDataPlaneServerMessage) => void) => {
          this.rendererListeners.add(listener);
          return () => this.rendererListeners.delete(listener);
        },
        onStatusChange: () => () => {},
        isConnected: () => true,
      };
      return new LocalLoroTransportAdapter({
        workspaceId: CHUNK_WORKSPACE_ID,
        peerId,
        connection,
        maxPayloadBytes: MAX_PAYLOAD_BYTES,
      });
    }

    async settle(): Promise<void> {
      for (let round = 0; round < 500; round += 1) {
        if (this.tasks.length === 0) {
          await vi.advanceTimersByTimeAsync(1);
          if (this.tasks.length === 0) return;
        }
        const batch = this.tasks.splice(0);
        for (const task of batch) {
          await task();
        }
        await vi.advanceTimersByTimeAsync(1);
      }
      throw new Error('settle_did_not_converge');
    }
  }

  const appendText = (doc: LoroDoc, value: string): void => {
    doc.getText('t').insert(doc.getText('t').length, value);
    doc.commit();
  };
  const bigText = (seed: string): string => seed.repeat(Math.ceil(4096 / seed.length));
  const errorFrames = (pushed: LocalLoroDataPlaneServerMessage[]) =>
    pushed.filter((m) => m.type === 'error');

  it('an oversized join catch-up is chunked and converges instead of failing terminally', async () => {
    const harness = new ChunkHarness();
    appendText(harness.serverDoc('doc-1'), bigText('server-history '));

    const renderer = harness.createAdapter('renderer:a');
    const docA = new LoroDoc();
    const sub = renderer.joinDocRoom('doc-1', docA);
    await harness.settle();

    expect(errorFrames(harness.pushed)).toEqual([]);
    expect(text(docA)).toBe(text(harness.serverDoc('doc-1')));
    expect(sub.status).toBe('joined');
  });

  it('an oversized live push after join is chunked and converges', async () => {
    const harness = new ChunkHarness();
    const renderer = harness.createAdapter('renderer:a');
    const docA = new LoroDoc();
    renderer.joinDocRoom('doc-1', docA);
    await harness.settle();

    appendText(harness.serverDoc('doc-1'), bigText('live-burst '));
    await harness.settle();

    expect(errorFrames(harness.pushed)).toEqual([]);
    expect(text(docA)).toBe(text(harness.serverDoc('doc-1')));
  });

  it('a sibling window converges through a chunked relay of another window’s upload', async () => {
    const harness = new ChunkHarness();
    const windowA = harness.createAdapter('renderer:a');
    const windowB = harness.createAdapter('renderer:b');
    const docA = new LoroDoc();
    const docB = new LoroDoc();
    windowA.joinDocRoom('doc-1', docA);
    windowB.joinDocRoom('doc-1', docB);
    await harness.settle();

    appendText(docA, bigText('multi-window '));
    await harness.settle();

    expect(errorFrames(harness.pushed)).toEqual([]);
    expect(text(docB)).toBe(text(docA));
    expect(text(harness.serverDoc('doc-1'))).toBe(text(docA));
  });
});

describe('LocalLoroTransportAdapter workspace subscribe retry', () => {
  it('retries workspace subscribe after workspace_runtime_unavailable and stops once presence arrives', async () => {
    const sent: LocalLoroDataPlaneClientMessage[] = [];
    const messageListeners = new Set<(m: LocalLoroDataPlaneServerMessage) => void>();
    const statusListeners = new Set<(connected: boolean) => void>();
    const adapter = new LocalLoroTransportAdapter({
      workspaceId: 'ws',
      peerId: 'renderer:native',
      connection: {
        send: (message) => void sent.push(message),
        onMessage: (listener) => {
          messageListeners.add(listener);
          return () => messageListeners.delete(listener);
        },
        onStatusChange: (listener) => {
          statusListeners.add(listener);
          listener(true);
          return () => statusListeners.delete(listener);
        },
        isConnected: () => true,
      },
    });
    const deliver = (message: LocalLoroDataPlaneServerMessage) => {
      for (const listener of messageListeners) listener(message);
    };
    try {
      expect(sent.filter((m) => m.type === 'subscribe')).toHaveLength(1);
      deliver({
        type: 'error',
        protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
        code: 'workspace_runtime_unavailable',
        message: 'ws',
        workspaceId: 'ws',
        peerId: 'renderer:native',
      });
      await vi.advanceTimersByTimeAsync(199);
      expect(sent.filter((m) => m.type === 'subscribe')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(sent.filter((m) => m.type === 'subscribe')).toHaveLength(2);

      deliver({
        type: 'error',
        protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
        code: 'workspace_runtime_unavailable',
        message: 'ws',
        workspaceId: 'ws',
        peerId: 'renderer:native',
      });
      deliver({
        type: 'presence',
        protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
        workspaceId: 'ws',
        dataBase64: 'AA==',
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(sent.filter((m) => m.type === 'subscribe')).toHaveLength(2);
    } finally {
      await adapter.close();
    }
  });

  it('defers steady-state Flock local flushes off the click microtask and avoids version() and exportJson() scans', async () => {
    const seed = new Flock('remote-peer');
    seed.put(['m', 'doc-1', 'title'], 'Initial');
    seed.put(['m', 'doc-1', 'lastReadAt'], 100);
    const snapshot = seed.exportFileV2();

    const clientFlock = Flock.fromFile(snapshot, 'local-peer');
    const serverFlock = Flock.fromFile(snapshot, 'server-peer');

    const sent: LocalLoroDataPlaneClientMessage[] = [];
    const messageListeners = new Set<(message: LocalLoroDataPlaneServerMessage) => void>();
    const adapter = new LocalLoroTransportAdapter({
      workspaceId: 'ws',
      peerId: 'renderer:flock-perf',
      connection: {
        send: (message) => {
          sent.push(message);
          if (message.type === 'join') {
            queueMicrotask(() => {
              const serverVersion = JSON.stringify(serverFlock.version());
              for (const listener of messageListeners) {
                listener({
                  type: 'joined',
                  protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
                  workspaceId: 'ws',
                  peerId: 'renderer:flock-perf',
                  requestId: message.requestId,
                  room: message.room,
                  serverVersion,
                });
              }
            });
          } else if (message.type === 'update' && message.payload.kind === 'flock-json') {
            serverFlock.importJson(message.payload.bundle as never);
          }
        },
        onMessage: (listener) => {
          messageListeners.add(listener);
          return () => messageListeners.delete(listener);
        },
        onStatusChange: () => () => {},
        isConnected: () => true,
      },
    });

    try {
      const subscription = adapter.joinMetaRoom(clientFlock);
      await subscription.firstSyncedWithRemote;
      await Promise.resolve();
      await Promise.resolve();

      const versionSpy = vi.spyOn(clientFlock, 'version');
      const exportSpy = vi.spyOn(clientFlock, 'exportJson');

      clientFlock.put(['m', 'doc-1', 'lastReadAt'], 200);
      clientFlock.put(['m', 'doc-1', 'lastReadAt'], 300);

      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(sent.filter((m) => m.type === 'update')).toHaveLength(0);
      expect(exportSpy).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(0);
      const updates = sent.filter((m) => m.type === 'update');
      expect(updates).toHaveLength(1);
      expect(updates[0]?.type === 'update' ? updates[0].haveVersion : 'present').toBeUndefined();
      expect(versionSpy).not.toHaveBeenCalled();
      expect(exportSpy).not.toHaveBeenCalled();
      expect(serverFlock.get(['m', 'doc-1', 'lastReadAt'])).toBe(300);

      clientFlock.put(['m', 'doc-1', 'lastReadAt'], 400);
      await subscription.waitUntilSynced();
      expect(serverFlock.get(['m', 'doc-1', 'lastReadAt'])).toBe(400);
      expect(versionSpy).not.toHaveBeenCalled();
      expect(exportSpy).not.toHaveBeenCalled();

      const thirdPeer = new Flock('other-peer');
      thirdPeer.put(['m', 'doc-2', 'title'], 'Recovered');
      clientFlock.importJson(thirdPeer.exportJson({}));
      await adapter.syncMeta(clientFlock);
      expect(serverFlock.get(['m', 'doc-2', 'title'])).toBe('Recovered');
    } finally {
      await adapter.close();
    }
  });

  it('syncs real Flock replicas bidirectionally via dirty-key deltas without version()/exportJson() scans or echo', async () => {
    const seed = new Flock('seed-peer');
    seed.put(['m', 'doc-1', 'title'], 'Seed');
    seed.put(['m', 'doc-1', 'toDelete'], 'remove-me');
    const snapshot = seed.exportFileV2();

    const serverFlock = Flock.fromFile(snapshot, 'server-peer');
    const clientAFlock = Flock.fromFile(snapshot, 'peer-a');
    const clientBFlock = Flock.fromFile(snapshot, 'peer-b');

    const server = new LocalLoroDataPlaneServerLegacy({
      workspaceId: 'ws',
      resolveDoc: async () => new LoroDoc(),
      resolveFlockDoc: async () => serverFlock,
      resolveMetaFlock: async () => serverFlock,
      writerLegacy,
    });

    const clientSent: LocalLoroDataPlaneClientMessage[] = [];
    const serverSent: LocalLoroDataPlaneServerMessage[] = [];
    const clientListeners = new Set<(message: LocalLoroDataPlaneServerMessage) => void>();
    const serverConn: LocalLoroDataPlaneServerConnection = {
      id: 'relay-flock-real',
      send: (message) => {
        serverSent.push(message);
        queueMicrotask(() => {
          for (const listener of clientListeners) {
            listener(message);
          }
        });
      },
    };
    const makeConn = (): LocalLoroDataPlaneConnection => ({
      send: (message) => {
        clientSent.push(message);
        void server.handleMessage(serverConn, message);
      },
      onMessage: (listener) => {
        clientListeners.add(listener);
        return () => clientListeners.delete(listener);
      },
      onStatusChange: () => () => {},
      isConnected: () => true,
    });

    const adapterA = new LocalLoroTransportAdapter({
      workspaceId: 'ws',
      peerId: 'renderer:a',
      connection: makeConn(),
    });
    const adapterB = new LocalLoroTransportAdapter({
      workspaceId: 'ws',
      peerId: 'renderer:b',
      connection: makeConn(),
    });

    const settleAll = async () => {
      for (let i = 0; i < 12; i += 1) {
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();
      }
    };

    try {
      const subA = adapterA.joinMetaRoom(clientAFlock);
      const subB = adapterB.joinMetaRoom(clientBFlock);
      await settleAll();
      await Promise.all([subA.firstSyncedWithRemote, subB.firstSyncedWithRemote]);
      await settleAll();

      clientSent.length = 0;
      serverSent.length = 0;

      const versionSpies = [
        vi.spyOn(clientAFlock, 'version'),
        vi.spyOn(serverFlock, 'version'),
        vi.spyOn(clientBFlock, 'version'),
      ];
      const exportSpies = [
        vi.spyOn(clientAFlock, 'exportJson'),
        vi.spyOn(serverFlock, 'exportJson'),
        vi.spyOn(clientBFlock, 'exportJson'),
      ];

      clientAFlock.put(['m', 'doc-1', 'lastReadAt'], 999);
      clientAFlock.putWithMeta(['m', 'doc-1', 'annotated'], { ok: true }, { metadata: { tag: 'v1' } });
      clientAFlock.delete(['m', 'doc-1', 'toDelete']);
      clientAFlock.putMvr(['m', 'doc-1', 'tags'], 'alpha');
      clientAFlock.put(['m', 'doc-1', 'nullable'], null);

      await settleAll();

      for (const spy of versionSpies) {
        expect(spy).not.toHaveBeenCalled();
      }
      for (const spy of exportSpies) {
        expect(spy).not.toHaveBeenCalled();
      }

      const clientUpdates = clientSent.filter((m) => m.type === 'update');
      expect(clientUpdates).toHaveLength(1);
      expect(clientUpdates[0]?.haveVersion).toBeUndefined();
      const uploadedEntries =
        clientUpdates[0]?.payload.kind === 'flock-json'
          ? (clientUpdates[0].payload.bundle as { entries: Record<string, Record<string, unknown>> })
              .entries
          : {};
      expect(uploadedEntries[JSON.stringify(['m', 'doc-1', 'nullable'])]?.d).toBeNull();

      const updatesToA = serverSent.filter(
        (m) => m.type === 'update' && m.peerId === 'renderer:a'
      );
      const updatesToB = serverSent.filter(
        (m) => m.type === 'update' && m.peerId === 'renderer:b'
      );
      expect(updatesToA).toHaveLength(0);
      expect(updatesToB).toHaveLength(1);
      expect(updatesToB[0]?.type === 'update' ? updatesToB[0].serverVersion : 'present').toBeUndefined();

      expect(serverFlock.get(['m', 'doc-1', 'lastReadAt'])).toBe(999);
      expect(clientBFlock.get(['m', 'doc-1', 'lastReadAt'])).toBe(999);
      expect(clientBFlock.getEntry(['m', 'doc-1', 'annotated'])?.metadata).toEqual({ tag: 'v1' });
      expect(clientBFlock.get(['m', 'doc-1', 'toDelete'])).toBeUndefined();
      expect(clientBFlock.getEntry(['m', 'doc-1', 'toDelete'])?.clock).toBeDefined();
      expect(clientBFlock.getMvr(['m', 'doc-1', 'tags'])).toEqual(['alpha']);
      expect(serverFlock.get(['m', 'doc-1', 'nullable'])).toBeNull();
      expect(clientBFlock.get(['m', 'doc-1', 'nullable'])).toBeNull();

      serverFlock.put(['m', 'cli', 'status'], 'running');
      const cloudPeer = new Flock('cloud-peer');
      cloudPeer.put(['m', 'cloud', 'flag'], true);
      serverFlock.importJson(cloudPeer.exportJson({}));
      await settleAll();

      expect(clientAFlock.get(['m', 'cli', 'status'])).toBe('running');
      expect(clientBFlock.get(['m', 'cli', 'status'])).toBe('running');
      expect(clientAFlock.get(['m', 'cloud', 'flag'])).toBe(true);
      expect(clientBFlock.get(['m', 'cloud', 'flag'])).toBe(true);

      serverSent.length = 0;
      serverFlock.autoDebounceCommit(500);
      serverFlock.put(['m', 'cli', 'mixed'], 'from-cli');
      clientAFlock.put(['m', 'a', 'mixed'], 'from-a');
      await settleAll();
      serverFlock.disableAutoDebounceCommit();

      expect(clientAFlock.get(['m', 'cli', 'mixed'])).toBe('from-cli');
      expect(clientBFlock.get(['m', 'cli', 'mixed'])).toBe('from-cli');
      expect(clientBFlock.get(['m', 'a', 'mixed'])).toBe('from-a');
      const mixedUpdatesToA = serverSent.filter(
        (m) => m.type === 'update' && m.peerId === 'renderer:a'
      );
      for (const frame of mixedUpdatesToA) {
        if (frame.type === 'update' && frame.payload.kind === 'flock-json') {
          const entries = (frame.payload.bundle as { entries: Record<string, unknown> }).entries;
          expect(entries[JSON.stringify(['m', 'a', 'mixed'])]).toBeUndefined();
        }
      }

      for (const spy of versionSpies) {
        expect(spy).not.toHaveBeenCalled();
      }
      for (const spy of exportSpies) {
        expect(spy).not.toHaveBeenCalled();
      }
    } finally {
      await adapterA.close();
      await adapterB.close();
      await server.disposeLegacy();
    }
  });

  it('orders multi-chunk Flock uploads by clock so a dropped tail chunk recovers on reconnect', async () => {
    const clientFlock = new Flock('peer-chunk');
    const serverFlock = new Flock('server-chunk');

    const server = new LocalLoroDataPlaneServerLegacy({
      workspaceId: 'ws',
      resolveDoc: async () => new LoroDoc(),
      resolveFlockDoc: async () => serverFlock,
      resolveMetaFlock: async () => serverFlock,
      writerLegacy,
    });

    let connected = true;
    let dropSecondUpdate = false;
    let updateCount = 0;
    const deliveredUpdateChunks: Array<Record<string, unknown>> = [];
    const clientListeners = new Set<(message: LocalLoroDataPlaneServerMessage) => void>();
    const statusListeners = new Set<(isConnected: boolean) => void>();

    const serverConn: LocalLoroDataPlaneServerConnection = {
      id: 'relay-chunk-order',
      send: (message) => {
        if (!connected) return;
        queueMicrotask(() => {
          if (!connected) return;
          for (const listener of clientListeners) {
            listener(message);
          }
        });
      },
    };

    const adapter = new LocalLoroTransportAdapter({
      workspaceId: 'ws',
      peerId: 'renderer:chunk-order',
      maxPayloadBytes: 180,
      connection: {
        send: (message) => {
          if (!connected) return;
          if (message.type === 'update' && message.payload.kind === 'flock-json') {
            updateCount += 1;
            const entries = (message.payload.bundle as { entries: Record<string, unknown> }).entries;
            deliveredUpdateChunks.push(entries);
            if (dropSecondUpdate && updateCount === 2) {
              return;
            }
          }
          void server.handleMessage(serverConn, message);
        },
        onMessage: (listener) => {
          clientListeners.add(listener);
          return () => clientListeners.delete(listener);
        },
        onStatusChange: (listener) => {
          statusListeners.add(listener);
          return () => statusListeners.delete(listener);
        },
        isConnected: () => connected,
      },
    });

    const settleAll = async () => {
      for (let i = 0; i < 12; i += 1) {
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();
      }
    };

    try {
      const sub = adapter.joinMetaRoom(clientFlock);
      await settleAll();
      await sub.firstSyncedWithRemote;
      await settleAll();

      dropSecondUpdate = true;
      clientFlock.put(['z', 'first'], 'x'.repeat(60), 1_000);
      clientFlock.put(['a', 'second'], 'y'.repeat(60), 2_000);
      await settleAll();

      expect(deliveredUpdateChunks).toHaveLength(2);
      expect(deliveredUpdateChunks[0]?.[JSON.stringify(['z', 'first'])]).toBeDefined();
      expect(deliveredUpdateChunks[1]?.[JSON.stringify(['a', 'second'])]).toBeDefined();
      expect(serverFlock.get(['z', 'first'])).toBe('x'.repeat(60));
      expect(serverFlock.get(['a', 'second'])).toBeUndefined();

      dropSecondUpdate = false;
      connected = false;
      await server.handleDisconnectLegacy(serverConn.id);
      serverConn.id += ':redial';
      for (const listener of statusListeners) listener(false);
      await settleAll();

      connected = true;
      for (const listener of statusListeners) listener(true);
      await settleAll();

      expect(serverFlock.get(['z', 'first'])).toBe('x'.repeat(60));
      expect(serverFlock.get(['a', 'second'])).toBe('y'.repeat(60));
    } finally {
      await adapter.close();
      await server.disposeLegacy();
    }
  });

  it('bounds client-to-server flock uploads within maxFrameBytes when haveVersion is large', async () => {
    const serverFlock = new MemoryFlock('server');
    const clientFlock = new MemoryFlock('client-main');
    for (let index = 0; index < 50; index += 1) {
      const peer = new MemoryFlock(`client-ephemeral-peer-${String(index).padStart(4, '0')}`);
      peer.set(`["m","offline-${index}","title"]`, `离线写入-${'汉'.repeat(25)}-${index}`);
      clientFlock.importJson(peer.exportJson({}));
    }

    const maxFrameBytes = 8_192;
    const maxPayloadBytes = maxFrameBytes - 512;
    const server = new LocalLoroDataPlaneServerLegacy({
      writerLegacy,
      workspaceId: 'ws-upload-budget',
      resolveDoc: async () => new LoroDoc(),
      resolveMetaFlock: async () => serverFlock,
      resolveFlockDoc: async () => {
        throw new Error('unused');
      },
      maxFrameBytes,
      maxPayloadBytes,
    });

    const clientListeners = new Set<(message: LocalLoroDataPlaneServerMessage) => void>();
    const serverConn: LocalLoroDataPlaneServerConnection = {
      id: 'dp:upload-budget',
      send: (message) => {
        queueMicrotask(() => {
          for (const listener of clientListeners) listener(message);
        });
      },
    };

    let clientOverflowCount = 0;
    const splitClientLines = createJsonLineSplitter({
      maxBufferBytes: maxFrameBytes,
      onOverflow: () => {
        clientOverflowCount += 1;
      },
      onLine: (line) => {
        const parsed = JSON.parse(line) as LocalLoroDataPlaneClientMessage;
        if (parsed.type !== 'ping') {
          void server.handleMessage(serverConn, parsed);
        }
      },
    });

    const adapter = new LocalLoroTransportAdapter({
      workspaceId: 'ws-upload-budget',
      peerId: 'renderer:upload-budget',
      maxFrameBytes,
      maxPayloadBytes,
      connection: {
        send: (message) => {
          const serialized = `${JSON.stringify(message)}\n`;
          expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(maxFrameBytes);
          splitClientLines(Buffer.from(serialized, 'utf8'));
        },
        onMessage: (listener) => {
          clientListeners.add(listener);
          return () => clientListeners.delete(listener);
        },
        onStatusChange: () => () => {},
        isConnected: () => true,
      },
    });

    const settleAll = async () => {
      for (let i = 0; i < 20; i += 1) {
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();
      }
    };

    try {
      const sub = adapter.joinMetaRoom(clientFlock);
      await settleAll();
      await sub.firstSyncedWithRemote;
      await settleAll();

      expect(clientOverflowCount).toBe(0);
      expect(sub.status).toBe('joined');
      for (let index = 0; index < 50; index += 1) {
        expect(serverFlock.get(`["m","offline-${index}","title"]`)).toBe(
          `离线写入-${'汉'.repeat(25)}-${index}`
        );
      }
    } finally {
      await adapter.close();
      await server.disposeLegacy();
    }
  });

  it('does not re-upload server doc history after a chunked join when client uploads an offline edit first', async () => {
    const serverDoc = new LoroDoc();
    serverDoc.getText('t').insert(0, 'server-history-'.repeat(400));
    serverDoc.commit();

    const clientDoc = new LoroDoc();
    clientDoc.getText('t').insert(0, 'offline-');
    clientDoc.commit();

    const server = new LocalLoroDataPlaneServerLegacy({
      writerLegacy,
      workspaceId: 'ws-doc-baseline',
      resolveDoc: async () => serverDoc,
      resolveFlockDoc: async () => {
        throw new Error('unused');
      },
      maxPayloadBytes: 512,
    });

    const serverOutbox: LocalLoroDataPlaneServerMessage[] = [];
    const clientOutbox: LocalLoroDataPlaneClientMessage[] = [];
    const clientListeners = new Set<(message: LocalLoroDataPlaneServerMessage) => void>();
    const serverConn: LocalLoroDataPlaneServerConnection = {
      id: 'dp:doc-baseline',
      send: (message) => {
        serverOutbox.push(message);
      },
    };
    const adapter = new LocalLoroTransportAdapter({
      workspaceId: 'ws-doc-baseline',
      peerId: 'renderer:doc-baseline',
      maxPayloadBytes: 512,
      connection: {
        send: (message) => {
          clientOutbox.push(message);
          if (message.type !== 'ping') {
            void server.handleMessage(serverConn, message);
          }
        },
        onMessage: (listener) => {
          clientListeners.add(listener);
          return () => clientListeners.delete(listener);
        },
        onStatusChange: () => () => {},
        isConnected: () => true,
      },
    });

    const flushServer = async () => {
      for (let i = 0; i < 20; i += 1) {
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();
      }
    };

    try {
      const sub = adapter.joinDocRoom('doc-big', clientDoc);
      await flushServer();

      // Deliver `joined` alone first so the client immediately uploads its
      // pre-existing offline edit BEFORE the server's doc-update-chunk frames arrive.
      const joinedIdx = serverOutbox.findIndex((m) => m.type === 'joined');
      expect(joinedIdx).toBeGreaterThanOrEqual(0);
      const [joinedMsg] = serverOutbox.splice(joinedIdx, 1);
      for (const listener of clientListeners) listener(joinedMsg!);
      await flushServer();

      // Deliver all remaining doc-update-chunk catch-up frames.
      while (serverOutbox.length > 0) {
        const msg = serverOutbox.shift()!;
        for (const listener of clientListeners) listener(msg);
      }
      await flushServer();

      expect(sub.status).toBe('joined');
      expect(clientDoc.getText('t').toString()).toContain('server-history-');

      // Now make a 1-char edit on the client: it must upload only the tiny delta,
      // NOT re-upload the server's entire history.
      clientOutbox.length = 0;
      clientDoc.getText('t').insert(clientDoc.getText('t').length, '!');
      clientDoc.commit();
      await flushServer();

      const docUploads = clientOutbox.filter(
        (m): m is Extract<LocalLoroDataPlaneClientMessage, { type: 'update' }> =>
          m.type === 'update'
      );
      expect(docUploads).toHaveLength(1);
      expect(docUploads[0]?.payload.kind).toBe('doc-update');
      expect(
        docUploads[0]?.payload.kind === 'doc-update' ? docUploads[0].payload.dataBase64.length : 0
      ).toBeLessThan(300);
      expect(serverDoc.getText('t').toString()).toBe(clientDoc.getText('t').toString());
    } finally {
      await adapter.close();
      await server.disposeLegacy();
    }
  });

  it('holds Flock firstSyncedWithRemote until all decoupled join catch-up chunks finish importing', async () => {
    const serverFlock = new MemoryFlock('server-main');
    for (let index = 0; index < 30; index += 1) {
      const peer = new MemoryFlock(`peer-catchup-${String(index).padStart(4, '0')}`);
      peer.set(`["m","session-${index}","machineId"]`, `machine-${'甲'.repeat(20)}-${index}`);
      serverFlock.importJson(peer.exportJson({}));
    }

    const maxFrameBytes = 4_096;
    const maxPayloadBytes = maxFrameBytes - 256;
    const server = new LocalLoroDataPlaneServerLegacy({
      writerLegacy,
      workspaceId: 'ws-flock-barrier',
      resolveDoc: async () => new LoroDoc(),
      resolveMetaFlock: async () => serverFlock,
      resolveFlockDoc: async () => {
        throw new Error('unused');
      },
      maxFrameBytes,
      maxPayloadBytes,
    });

    const serverOutbox: LocalLoroDataPlaneServerMessage[] = [];
    const clientListeners = new Set<(message: LocalLoroDataPlaneServerMessage) => void>();
    const serverConn: LocalLoroDataPlaneServerConnection = {
      id: 'dp:flock-barrier',
      send: (message) => {
        serverOutbox.push(message);
      },
    };
    const clientFlock = new MemoryFlock('client-cold');
    const adapter = new LocalLoroTransportAdapter({
      workspaceId: 'ws-flock-barrier',
      peerId: 'renderer:flock-barrier',
      maxFrameBytes,
      maxPayloadBytes,
      joinAttemptTimeoutMs: 5_000,
      connection: {
        send: (message) => {
          if (message.type !== 'ping') {
            void server.handleMessage(serverConn, message);
          }
        },
        onMessage: (listener) => {
          clientListeners.add(listener);
          return () => clientListeners.delete(listener);
        },
        onStatusChange: () => () => {},
        isConnected: () => true,
      },
    });

    const flush = async () => {
      for (let i = 0; i < 10; i += 1) {
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();
      }
    };

    try {
      const sub = adapter.joinMetaRoom(clientFlock);
      let firstSyncedResolved = false;
      void sub.firstSyncedWithRemote.then(() => {
        firstSyncedResolved = true;
      });
      await flush();

      const joinedMsg = serverOutbox.shift()!;
      expect(joinedMsg.type).toBe('joined');
      expect(joinedMsg.type === 'joined' ? joinedMsg.catchUpChunks : 0).toBeGreaterThan(1);
      expect(serverOutbox.length).toBe(
        joinedMsg.type === 'joined' ? joinedMsg.catchUpChunks : -1
      );

      // Deliver bare `joined`: must NOT declare joined or resolve firstSynced yet.
      for (const listener of clientListeners) listener(joinedMsg);
      await flush();
      expect(sub.status).toBe('connecting');
      expect(firstSyncedResolved).toBe(false);

      // Deliver all chunks except the last one: still must NOT resolve firstSynced.
      while (serverOutbox.length > 1) {
        const chunkMsg = serverOutbox.shift()!;
        for (const listener of clientListeners) listener(chunkMsg);
        await flush();
        expect(sub.status).toBe('connecting');
        expect(firstSyncedResolved).toBe(false);
      }

      // Deliver the final catch-up chunk: now firstSynced resolves AND every entry is present.
      const lastChunk = serverOutbox.shift()!;
      for (const listener of clientListeners) listener(lastChunk);
      await flush();

      expect(sub.status).toBe('joined');
      expect(firstSyncedResolved).toBe(true);
      for (let index = 0; index < 30; index += 1) {
        expect(clientFlock.get(`["m","session-${index}","machineId"]`)).toBe(
          `machine-${'甲'.repeat(20)}-${index}`
        );
      }
    } finally {
      await adapter.close();
      await server.disposeLegacy();
    }
  });

  it('drops stale catch-up chunks and server joined status after a chunk import fails so reconnect recovers all entries', async () => {
    const serverFlock = new MemoryFlock('same-peer');
    serverFlock.set('["m","s1","machineId"]', 'first-chunk-'.repeat(12));
    serverFlock.set('["m","s2","machineId"]', 'second-chunk-'.repeat(12));

    const server = new LocalLoroDataPlaneServerLegacy({
      writerLegacy,
      workspaceId: 'ws-stale-chunk',
      resolveDoc: async () => new LoroDoc(),
      resolveMetaFlock: async () => serverFlock,
      resolveFlockDoc: async () => {
        throw new Error('unused');
      },
      maxPayloadBytes: 300,
    });

    const serverOutbox: LocalLoroDataPlaneServerMessage[] = [];
    const clientListeners = new Set<(message: LocalLoroDataPlaneServerMessage) => void>();
    const serverConn: LocalLoroDataPlaneServerConnection = {
      id: 'dp:stale-chunk',
      send: (message) => {
        serverOutbox.push(message);
      },
    };

    const innerClientFlock = new MemoryFlock('client-cold');
    let failNextImport = true;
    const clientFlock: typeof innerClientFlock = Object.create(innerClientFlock);
    clientFlock.importJson = (bundle: unknown) => {
      if (failNextImport) {
        failNextImport = false;
        throw new Error('transient_import_failure');
      }
      innerClientFlock.importJson(bundle);
    };

    const adapter = new LocalLoroTransportAdapter({
      workspaceId: 'ws-stale-chunk',
      peerId: 'renderer:stale-chunk',
      connection: {
        send: (message) => {
          if (message.type !== 'ping') {
            void server.handleMessage(serverConn, message);
          }
        },
        onMessage: (listener) => {
          clientListeners.add(listener);
          return () => clientListeners.delete(listener);
        },
        onStatusChange: () => () => {},
        isConnected: () => true,
      },
    });

    const flush = async () => {
      for (let i = 0; i < 10; i += 1) {
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();
      }
    };

    try {
      const sub = adapter.joinMetaRoom(clientFlock);
      await flush();

      const joinedMsg = serverOutbox.shift()!;
      expect(joinedMsg.type).toBe('joined');
      expect(joinedMsg.type === 'joined' ? joinedMsg.catchUpChunks : 0).toBe(2);
      const chunk0 = serverOutbox.shift()!;
      const chunk1 = serverOutbox.shift()!;
      expect(serverOutbox).toHaveLength(0);

      // Deliver joined + chunk 0 (chunk 0 throws a transient import failure).
      for (const listener of clientListeners) listener(joinedMsg);
      for (const listener of clientListeners) listener(chunk0);
      await flush();
      expect(sub.status).toBe('error');

      // Deliver stale chunk 1 and a server-pushed `room-status: joined`:
      // neither may advance the local Flock version or clear the `error` status.
      for (const listener of clientListeners) listener(chunk1);
      for (const listener of clientListeners) {
        listener({
          type: 'room-status',
          protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
          workspaceId: 'ws-stale-chunk',
          peerId: 'renderer:stale-chunk',
          room: { scope: 'meta' },
          status: 'joined',
        });
      }
      await flush();
      expect(sub.status).toBe('error');
      expect(innerClientFlock.version()).toEqual({});
      expect(innerClientFlock.get('["m","s2","machineId"]')).toBeUndefined();

      // Reconnect must now re-fetch BOTH chunks and converge completely.
      await adapter.reconnect();
      await flush();
      while (serverOutbox.length > 0) {
        const msg = serverOutbox.shift()!;
        for (const listener of clientListeners) listener(msg);
      }
      await flush();
      await sub.firstSyncedWithRemote;

      expect(sub.status).toBe('joined');
      expect(innerClientFlock.get('["m","s1","machineId"]')).toBe('first-chunk-'.repeat(12));
      expect(innerClientFlock.get('["m","s2","machineId"]')).toBe('second-chunk-'.repeat(12));
    } finally {
      await adapter.close();
      await server.disposeLegacy();
    }
  });
});

let writerLegacy: LocalLoroWriterLegacy;
beforeEach(() => {
  vi.useFakeTimers();
  writerLegacy = makeLocalLoroWriterLegacy(
    Layer.succeed(LocalLoroWriterTurn, {
      next: Effect.callback<void>((resume) => {
        const handle = setTimeout(() => resume(Effect.void), 0);
        return Effect.sync(() => clearTimeout(handle));
      }),
    })
  );
});
afterEach(async () => {
  const closed = writerLegacy.closeLegacy();
  await vi.runAllTimersAsync();
  await closed;
  vi.useRealTimers();
});
