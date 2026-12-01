import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { Identity, IndexedDbStorage, Store, StoreError } from '@loro-dev/roost';
import { ExplicitSync, logicalWorkScope } from '@loro-dev/roost/sync';
import { LodyHistory, fromApplicationJson } from '@loro-dev/roost/lody-history';
import { encodeUvarU64 } from '@loro-dev/streams-client';
import {
  LORO_STREAMS_BUCKET_ID,
  LoroStreamsTokenAuthError,
  RoostCloudHistoryRequestError,
  RoostCloudHistoryTransportError,
  decodeRoostStreamItems,
  encodeRoostStreamItems,
  getLoroSessionHistoryStreamId,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import type { SessionTurn } from '@lody/shared/session-data';
import {
  createRoostHistoryReplica,
  resetRoostDeviceIdentityCacheForTests,
} from '../src/lib/roost-history-replica';

const BASE_URL = 'https://streams.example.test';
const encoder = new TextEncoder();

function streamOffset(bytes: number): string {
  return String(bytes).padStart(20, '0');
}

function backwardHistoryPage(
  messages: readonly Uint8Array[],
  opts: {
    prevOffset: number;
    endOffset: number;
    atStart: boolean;
    atRetainedStart?: boolean;
  }
): Response {
  const chunks: Uint8Array[] = [Uint8Array.of(1)];
  for (const message of messages) {
    const length = encodeUvarU64(BigInt(message.byteLength));
    chunks.push(Uint8Array.of(0), length, message);
  }
  const bodyLen = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const body = new Uint8Array(bodyLen);
  let pos = 0;
  for (const chunk of chunks) {
    body.set(chunk, pos);
    pos += chunk.byteLength;
  }
  const atRetainedStart = opts.atRetainedStart ?? opts.atStart;
  return new Response(body, {
    headers: {
      'content-type': 'application/vnd.loro-streams.frames',
      'stream-prev-offset': streamOffset(opts.prevOffset),
      'stream-end-offset': streamOffset(opts.endOffset),
      'stream-at-start': opts.atStart ? 'true' : 'false',
      'stream-at-retained-start': atRetainedStart ? 'true' : 'false',
    },
  });
}

function sseControlStream(
  nextOffset: string,
  signal?: AbortSignal | null,
  onRegister?: (handle: {
    close: () => void;
    push: (body: Uint8Array, updatedOffset: string) => void;
  }) => void,
  initialBodies: readonly Uint8Array[] = []
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {}
      };
      const push = (body: Uint8Array, updatedOffset: string) => {
        if (closed) return;
        try {
          controller.enqueue(
            encoder.encode(
              `event: data\ndata: ${Buffer.from(body).toString('base64')}\n\nevent: control\ndata: ${JSON.stringify({ streamNextOffset: updatedOffset, upToDate: true })}\n\n`
            )
          );
        } catch {}
      };
      onRegister?.({ close, push });
      for (const body of initialBodies) {
        controller.enqueue(
          encoder.encode(`event: data\ndata: ${Buffer.from(body).toString('base64')}\n\n`)
        );
      }
      controller.enqueue(
        encoder.encode(
          `event: control\ndata: ${JSON.stringify({ streamNextOffset: nextOffset, upToDate: true })}\n\n`
        )
      );
      if (signal?.aborted) {
        close();
        return;
      }
      signal?.addEventListener('abort', close, { once: true });
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream',
      'stream-sse-data-encoding': 'base64',
    },
  });
}

type MockChunk = {
  readonly index: number;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly body: Uint8Array;
};

function createMockRoostStreamsServer() {
  const chunks: MockChunk[] = [];
  let totalBytes = 0;
  let streamExists = false;
  let refuseStatus: number | null = null;
  let readOnlyPosts = false;
  let postGate: Promise<void> | null = null;
  const backwardRequests: number[] = [];
  const postedBatches: Uint8Array[][] = [];
  const sseHandles = new Set<{
    close: () => void;
    push: (body: Uint8Array, updatedOffset: string) => void;
  }>();
  let forwardReadCount = 0;

  const appendItems = (items: readonly Uint8Array[]) => {
    streamExists = true;
    const body = encodeRoostStreamItems(items);
    const startOffset = totalBytes;
    totalBytes += body.byteLength;
    chunks.push({
      index: chunks.length,
      startOffset,
      endOffset: totalBytes,
      body,
    });
    const nextOffset = streamOffset(totalBytes);
    for (const handle of sseHandles) handle.push(body, nextOffset);
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    );
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (refuseStatus !== null) {
      return new Response(JSON.stringify({ error: 'refused' }), { status: refuseStatus });
    }
    if (method === 'HEAD') {
      if (!streamExists) return new Response(null, { status: 404 });
      return new Response(null, {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'stream-next-offset': streamOffset(totalBytes),
        },
      });
    }
    if (method === 'PUT') {
      const existed = streamExists;
      streamExists = true;
      return new Response(null, {
        status: existed ? 200 : 201,
        headers: { 'stream-next-offset': streamOffset(totalBytes) },
      });
    }
    if (method === 'POST') {
      if (readOnlyPosts) {
        return new Response(JSON.stringify({ code: 'space_read_only' }), {
          status: 403,
          headers: {
            'content-type': 'application/json',
            'stream-error-code': 'space_read_only',
          },
        });
      }
      if (postGate) {
        await new Promise<void>((resolve, reject) => {
          if (init?.signal?.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
          init?.signal?.addEventListener('abort', onAbort, { once: true });
          void postGate!.then(() => {
            init?.signal?.removeEventListener('abort', onAbort);
            resolve();
          });
        });
      }
      if (!streamExists) {
        return new Response(null, { status: 404 });
      }
      const raw =
        init?.body instanceof Uint8Array
          ? new Uint8Array(init.body)
          : new Uint8Array(await new Response(init?.body).arrayBuffer());
      const startOffset = totalBytes;
      totalBytes += raw.byteLength;
      chunks.push({
        index: chunks.length,
        startOffset,
        endOffset: totalBytes,
        body: raw,
      });
      postedBatches.push(decodeRoostStreamItems(raw));
      return new Response(null, {
        status: 204,
        headers: {
          'stream-prev-offset': streamOffset(startOffset),
          'stream-next-offset': streamOffset(totalBytes),
        },
      });
    }

    if (!streamExists) {
      return new Response(null, { status: 404 });
    }

    if (url.searchParams.get('direction') === 'backward') {
      const beforeParam = url.searchParams.get('before');
      const before = beforeParam !== null ? Number(beforeParam) : totalBytes;
      let target: MockChunk | undefined;
      for (let i = chunks.length - 1; i >= 0; i -= 1) {
        if (chunks[i]!.endOffset <= before) {
          target = chunks[i]!;
          break;
        }
      }
      if (!target) {
        return backwardHistoryPage([], {
          prevOffset: 0,
          endOffset: 0,
          atStart: true,
        });
      }
      backwardRequests.push(target.index);
      return backwardHistoryPage([target.body], {
        prevOffset: target.startOffset,
        endOffset: target.endOffset,
        atStart: target.index === 0,
      });
    }

    forwardReadCount += 1;
    const live = url.searchParams.get('live');
    if (live === 'sse') {
      const sseOffset = url.searchParams.get('offset');
      const requestedSse =
        sseOffset && sseOffset !== 'now' && sseOffset !== '-1' ? Number(sseOffset) : totalBytes;
      const initialBodies =
        sseOffset && sseOffset !== 'now'
          ? chunks.filter((chunk) => chunk.startOffset >= requestedSse).map((chunk) => chunk.body)
          : [];
      return sseControlStream(
        streamOffset(totalBytes),
        init?.signal,
        (handle) => {
          sseHandles.add(handle);
        },
        initialBodies
      );
    }

    const offsetParam = url.searchParams.get('offset');
    const requestedFrom = offsetParam && offsetParam !== '-1' ? Number(offsetParam) : 0;
    const pending = chunks.filter((chunk) => chunk.startOffset >= requestedFrom);
    const total = pending.reduce((sum, chunk) => sum + chunk.body.byteLength, 0);
    const body = new Uint8Array(total);
    let pos = 0;
    for (const chunk of pending) {
      body.set(chunk.body, pos);
      pos += chunk.body.byteLength;
    }
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': 'application/octet-stream',
        'stream-next-offset': streamOffset(totalBytes),
        'stream-up-to-date': 'true',
      },
    });
  };

  return {
    fetch: fetchImpl,
    appendItems,
    backwardRequests,
    postedBatches,
    get forwardReadCount() {
      return forwardReadCount;
    },
    setRefuseStatus(status: number | null) {
      refuseStatus = status;
    },
    setReadOnlyPosts(enabled: boolean) {
      readOnlyPosts = enabled;
    },
    setPostGate(gate: Promise<void> | null) {
      postGate = gate;
    },
    closeSseStreams() {
      for (const handle of sseHandles) handle.close();
      sseHandles.clear();
    },
  };
}

function createFakeLockManager() {
  const queues = new Map<
    string,
    Array<{
      grant: () => void;
      signal?: AbortSignal;
      onAbort?: () => void;
    }>
  >();
  const active = new Set<string>();

  const pump = (name: string) => {
    if (active.has(name)) return;
    const queue = queues.get(name);
    while (queue && queue.length > 0) {
      const next = queue.shift()!;
      if (next.signal?.aborted) continue;
      if (next.onAbort) next.signal?.removeEventListener('abort', next.onAbort);
      active.add(name);
      next.grant();
      return;
    }
    if (queue && queue.length === 0) queues.delete(name);
  };

  return {
    request<T>(
      name: string,
      optionsOrCallback:
        | { signal?: AbortSignal }
        | ((lock: { name: string; mode: 'exclusive' }) => Promise<T> | T),
      maybeCallback?: (lock: { name: string; mode: 'exclusive' }) => Promise<T> | T
    ): Promise<T> {
      const options = typeof optionsOrCallback === 'function' ? undefined : optionsOrCallback;
      const callback =
        typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback!;
      const signal = options?.signal;
      if (signal?.aborted) {
        return Promise.reject(new DOMException('The lock request was aborted.', 'AbortError'));
      }
      return new Promise<T>((resolve, reject) => {
        const run = () => {
          Promise.resolve()
            .then(() => callback({ name, mode: 'exclusive' }))
            .then(
              (result) => {
                active.delete(name);
                pump(name);
                resolve(result);
              },
              (error) => {
                active.delete(name);
                pump(name);
                reject(error);
              }
            );
        };
        if (!active.has(name)) {
          active.add(name);
          run();
          return;
        }
        let queue = queues.get(name);
        if (!queue) {
          queue = [];
          queues.set(name, queue);
        }
        const entry: { grant: () => void; signal?: AbortSignal; onAbort?: () => void } = {
          grant: run,
          signal,
        };
        if (signal) {
          entry.onAbort = () => {
            const idx = queue!.indexOf(entry);
            if (idx >= 0) queue!.splice(idx, 1);
            reject(new DOMException('The lock request was aborted.', 'AbortError'));
          };
          signal.addEventListener('abort', entry.onAbort, { once: true });
        }
        queue.push(entry);
      });
    },
  };
}

async function buildRoostFrameChunks(
  workspaceId: WorkspaceId,
  sessionId: SessionId,
  writerSeedByte: number,
  build: (ctx: {
    history: LodyHistory;
    pullChunk: () => Promise<Uint8Array[]>;
  }) => Promise<void>
): Promise<void> {
  const prevIdb = globalThis.indexedDB;
  const prevRange = globalThis.IDBKeyRange;
  const isolatedIdb = new IDBFactory();
  Object.assign(globalThis, { indexedDB: isolatedIdb, IDBKeyRange });
  let clock = 1_700_000_000_000n;
  const storage = await IndexedDbStorage.open(`writer-${writerSeedByte}-${sessionId}`);
  const store = new Store(storage, () => true, {
    clock: () => {
      clock += 10n;
      return clock;
    },
    randomBytes: () => globalThis.crypto.getRandomValues(new Uint8Array(16)),
  });
  const explicitSync = new ExplicitSync(storage);
  const physicalStreamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
  const stream = store.stream(physicalStreamId);
  const identity = Identity.fromSeed(new Uint8Array(32).fill(writerSeedByte));
  const history = new LodyHistory(stream, identity);
  const scope = logicalWorkScope(new Uint8Array(16).fill(writerSeedByte), physicalStreamId);

  const pullChunk = async (): Promise<Uint8Array[]> => {
    const items: Uint8Array[] = [];
    for (;;) {
      const batch = await explicitSync.pullPendingBatch(stream, scope, {
        maxBytes: 1024 * 1024,
        partial: true,
      });
      if (!batch || batch.items.length === 0) break;
      items.push(...batch.items);
      await explicitSync.confirmPendingBatch(scope, batch.receipt);
    }
    return items;
  };

  try {
    await build({ history, pullChunk });
  } finally {
    await store.close();
    await storage.close();
    Object.assign(globalThis, { indexedDB: prevIdb, IDBKeyRange: prevRange });
  }
}

function makeUserTurn(id: string, text: string, index: number): SessionTurn {
  return {
    id,
    role: 'user',
    userId: 'user-1',
    timestamp: `2026-11-01T00:00:${String(index).padStart(2, '0')}.000Z`,
    status: 'handled',
    items: [{ type: 'text', text }],
    fileDiff: [],
  };
}

function makeAssistantPermissionTurn(id: string, requestId: string): SessionTurn {
  return {
    id,
    role: 'assistant',
    userTurnId: 'u-0',
    timestamp: '2026-11-01T00:01:00.000Z',
    finished: true,
    items: [
      {
        type: 'tool_call',
        toolCallId: `tc-${requestId}`,
        title: 'Run tool',
        status: 'in_progress',
        permissionRequest: { requestId, options: [] },
      },
    ],
    fileDiff: [],
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetRoostDeviceIdentityCacheForTests();
});

describe('createRoostHistoryReplica (M4)', () => {
  it('stops tail-join once 40 visible primaries arrive, pages older chunks on demand, and backfills all on readPublishedSnapshot', { timeout: 15_000 }, async () => {
    const workspaceId = 'ws-paging' as WorkspaceId;
    const sessionId = 'sess-paging' as SessionId;
    const server = createMockRoostStreamsServer();
    const chunkSizes = [5, 20, 20];

    await buildRoostFrameChunks(workspaceId, sessionId, 11, async ({ history, pullChunk }) => {
      let n = 0;
      for (const size of chunkSizes) {
        for (let i = 0; i < size; i += 1) {
          const id = `turn-${String(n).padStart(2, '0')}`;
          const latestParent = await history.latestSealedTurn();
          await history.accept(
            {
              kind: 'message',
              businessId: id,
              segmentId: 'primary',
              parents: latestParent ? [latestParent] : [],
              content: fromApplicationJson(makeUserTurn(id, `msg-${n}`, n % 60)),
            },
            { seal: true }
          );
          n += 1;
        }
        server.appendItems(await pullChunk());
      }
    });

    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    const replica = createRoostHistoryReplica({
      workspaceId,
      sessionId,
      dbName: 'lody-roost-replica-v2:paging',
      deviceSeed: new Uint8Array(32).fill(21),
      disableWebLocks: true,
      webSocketEnabled: false,
      fetch: server.fetch,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-paging',
      }),
    });

    try {
      const latest = await replica.history.readLatestDirectoryPage!(40);
      expect(latest.rows).toHaveLength(40);
      expect(latest.rows[0]!.turnId).toBe('turn-05');
      expect(latest.rows[39]!.turnId).toBe('turn-44');
      expect(latest.hasMoreOlder).toBe(true);
      expect(latest.cursor).toMatch(/^[0-9a-f]{32}$/);
      expect(server.backwardRequests).toEqual([2, 1]);

      const older = await replica.history.readOlderDirectoryPage!(latest.cursor!, 20);
      expect(older.rows).toHaveLength(5);
      expect(older.rows[0]!.turnId).toBe('turn-00');
      expect(older.rows[4]!.turnId).toBe('turn-04');
      expect(older.hasMoreOlder).toBe(false);
      expect(older.cursor).toBeNull();
      expect(server.backwardRequests).toEqual([2, 1, 0]);
    } finally {
      replica.dispose();
    }

    server.backwardRequests.length = 0;
    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    const replica2 = createRoostHistoryReplica({
      workspaceId,
      sessionId,
      dbName: 'lody-roost-replica-v2:snapshot',
      deviceSeed: new Uint8Array(32).fill(22),
      disableWebLocks: true,
      webSocketEnabled: false,
      fetch: server.fetch,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-snap',
      }),
    });
    try {
      await replica2.prepareLatestWindow();
      expect(server.backwardRequests).toEqual([2, 1]);
      const all = await replica2.readPublishedSnapshot();
      expect(all).toHaveLength(45);
      expect(all[0]!.id).toBe('turn-00');
      expect(all[44]!.id).toBe('turn-44');
      expect(server.backwardRequests).toEqual([2, 1, 0]);
    } finally {
      replica2.dispose();
    }
  });

  it('automatically backfills missing same-turn sequence prefixes across backward page boundaries', { timeout: 15_000 }, async () => {
    const workspaceId = 'ws-gap' as WorkspaceId;
    const sessionId = 'sess-gap' as SessionId;
    const server = createMockRoostStreamsServer();

    await buildRoostFrameChunks(workspaceId, sessionId, 13, async ({ history, pullChunk }) => {
      const created = await history.accept({
        kind: 'message',
        businessId: 'assistant-split',
        segmentId: 'primary',
        parents: [],
        content: fromApplicationJson({
          id: 'assistant-split',
          role: 'assistant',
          timestamp: '2026-11-01T00:00:00.000Z',
          finished: false,
          items: [{ type: 'text', text: 'prefix-' }],
          fileDiff: [],
        }),
      });
      server.appendItems(await pullChunk());

      await history.append(created.turnId, 1n, [
        {
          kind: 'appendText',
          path: [{ key: 'items' }, { index: 0n }, { key: 'text' }],
          text: 'suffix',
        },
      ]);
      await history.finish(created.turnId, 2n);
      for (let i = 0; i < 40; i += 1) {
        const parent = await history.latestSealedTurn();
        await history.accept(
          {
            kind: 'message',
            businessId: `tail-${String(i).padStart(2, '0')}`,
            segmentId: 'primary',
            parents: parent ? [parent] : [],
            content: fromApplicationJson(
              makeUserTurn(`tail-${String(i).padStart(2, '0')}`, `t-${i}`, i)
            ),
          },
          { seal: true }
        );
      }
      server.appendItems(await pullChunk());
    });

    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    const replica = createRoostHistoryReplica({
      workspaceId,
      sessionId,
      dbName: 'lody-roost-replica-v2:gap',
      deviceSeed: new Uint8Array(32).fill(23),
      disableWebLocks: true,
      webSocketEnabled: false,
      fetch: server.fetch,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-gap',
      }),
    });

    try {
      await replica.prepareLatestWindow();
      expect(server.backwardRequests).toEqual([1, 0]);
      const read = await replica.history.readTurn('assistant-split');
      expect(read).toMatchObject({
        state: 'ready',
        turn: {
          id: 'assistant-split',
          items: [{ type: 'text', text: 'prefix-suffix' }],
        },
      });
    } finally {
      replica.dispose();
    }
  });

  it('supports direct acceptUserTurn, upload ACK & timeout, idempotent retries, conflicts, respondPermission, and compareTurnOrder', async () => {
    const workspaceId = 'ws-writes' as WorkspaceId;
    const sessionId = 'sess-writes' as SessionId;
    const server = createMockRoostStreamsServer();

    await buildRoostFrameChunks(workspaceId, sessionId, 14, async ({ history, pullChunk }) => {
      await history.accept(
        {
          kind: 'message',
          businessId: 'u-0',
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson(makeUserTurn('u-0', 'first', 0)),
        },
        { seal: true }
      );
      const u0Parent = await history.latestSealedTurn();
      await history.accept(
        {
          kind: 'message',
          businessId: 'a-0',
          segmentId: 'primary',
          parents: u0Parent ? [u0Parent] : [],
          content: fromApplicationJson(makeAssistantPermissionTurn('a-0', 'req-1')),
        },
        { seal: true }
      );
      server.appendItems(await pullChunk());
    });

    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    const replica = createRoostHistoryReplica({
      workspaceId,
      sessionId,
      dbName: 'lody-roost-replica-v2:writes',
      deviceSeed: new Uint8Array(32).fill(24),
      disableWebLocks: true,
      webSocketEnabled: false,
      fetch: server.fetch,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-writes',
      }),
    });

    try {
      await replica.prepareLatestWindow();

      const u1: SessionTurn = {
        ...makeUserTurn('u-1', 'from browser', 2),
        inputConfig: {
          cliType: 'builtin',
          agentType: 'codex',
          modeId: undefined,
          modelId: undefined,
          inputBlocks: [{ type: 'text', text: 'from browser' }],
        },
      };
      const accepted = await replica.acceptUserTurn(u1);
      expect(accepted.turnId).toBe('u-1');
      expect(accepted.active).toBe(true);
      expect(await accepted.waitForUploadAck(5_000)).toBe(true);
      expect(server.postedBatches.length).toBeGreaterThan(0);

      const u2 = makeUserTurn('u-2', 'second browser turn', 3);
      const accepted2 = await replica.acceptUserTurn(u2);
      expect(await accepted2.waitForUploadAck(5_000)).toBe(true);

      const retried = await replica.acceptUserTurn(u1);
      expect(retried.turnId).toBe('u-1');
      expect(retried.active).toBe(true);
      expect(await replica.lookupUserTurn(u1)).toMatchObject({
        status: 'accepted',
        turnId: 'u-1',
        active: true,
        localReplica: true,
      });
      expect(await replica.lookupUserTurn(makeUserTurn('u-unknown', 'missing', 4))).toEqual({
        status: 'unobserved',
      });

      await expect(
        replica.acceptUserTurn(makeUserTurn('u-1', 'different content', 2))
      ).rejects.toSatisfy(
        (error: unknown) => error instanceof StoreError && error.code === 'conflict'
      );
      await expect(
        replica.lookupUserTurn(makeUserTurn('u-1', 'different content', 2))
      ).rejects.toSatisfy(
        (error: unknown) => error instanceof StoreError && error.code === 'conflict'
      );

      expect(await replica.history.compareTurnOrder!('u-0', 'u-1')).toBeLessThan(0);
      expect(await replica.history.compareTurnOrder!('u-2', 'u-1')).toBeGreaterThan(0);
      expect(await replica.history.compareTurnOrder!('u-1', 'u-1')).toBe(0);
      expect(await replica.history.compareTurnOrder!('u-1', 'u-absent')).toBeNull();

      const responded = await replica.respondPermission(
        'req-1',
        { outcome: 'selected', optionId: 'allow-once' },
        { turnId: 'a-0' }
      );
      expect(responded).toBe(true);
      expect(await replica.history.readTurn('a-0')).toMatchObject({
        state: 'ready',
        turn: {
          items: [
            {
              permissionRequest: {
                requestId: 'req-1',
                outcome: { outcome: 'selected', optionId: 'allow-once' },
              },
            },
          ],
        },
      });
      expect(
        await replica.respondPermission('req-1', { outcome: 'cancelled' }, { turnId: 'a-0' })
      ).toBe(false);

      const stalled = Promise.withResolvers<void>();
      server.setPostGate(stalled.promise);
      const u3 = makeUserTurn('u-3', 'offline turn', 5);
      const accepted3 = await replica.acceptUserTurn(u3);
      expect(await replica.history.readTurn('u-3')).toMatchObject({
        state: 'ready',
        turn: { id: 'u-3' },
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const ackPromise = accepted3.waitForUploadAck(200);
      await vi.advanceTimersByTimeAsync(250);
      expect(await ackPromise).toBe(false);
      vi.useRealTimers();
      server.setPostGate(null);
      stalled.resolve();
      expect(await accepted3.waitForUploadAck(5_000)).toBe(true);
    } finally {
      replica.dispose();
    }
  });

  it('elects one Web Locks leader across tabs, delegates older reads and uploads from follower, and fails over cleanly', { timeout: 15_000 }, async () => {
    const workspaceId = 'ws-tabs' as WorkspaceId;
    const sessionId = 'sess-tabs' as SessionId;
    const server = createMockRoostStreamsServer();
    const chunkSizes = [5, 20, 20];

    await buildRoostFrameChunks(workspaceId, sessionId, 15, async ({ history, pullChunk }) => {
      let n = 0;
      for (const size of chunkSizes) {
        for (let i = 0; i < size; i += 1) {
          const id = `tab-turn-${String(n).padStart(2, '0')}`;
          const parent = await history.latestSealedTurn();
          await history.accept(
            {
              kind: 'message',
              businessId: id,
              segmentId: 'primary',
              parents: parent ? [parent] : [],
              content: fromApplicationJson(makeUserTurn(id, `tab-${n}`, n % 60)),
            },
            { seal: true }
          );
          n += 1;
        }
        server.appendItems(await pullChunk());
      }
    });

    const sharedIdb = new IDBFactory();
    const fakeLocks = createFakeLockManager();
    Object.assign(globalThis, { indexedDB: sharedIdb, IDBKeyRange });
    vi.stubGlobal('navigator', { locks: fakeLocks });

    const dbName = 'lody-roost-replica-v2:multi-tab';
    const makeTab = () =>
      createRoostHistoryReplica({
        workspaceId,
        sessionId,
        dbName,
        deviceSeed: new Uint8Array(32).fill(25),
        webSocketEnabled: false,
        fetch: server.fetch,
        resolveStreamsTransport: async () => ({
          gatewayBaseUrl: BASE_URL,
          token: 'tok-tabs',
        }),
      });

    const tabA = makeTab();
    const tabB = makeTab();
    try {
      await tabA.prepareLatestWindow();
      expect(server.backwardRequests).toEqual([2, 1]);
      const forwardAfterA = server.forwardReadCount;

      await tabB.prepareLatestWindow();
      expect(server.forwardReadCount).toBe(forwardAfterA);
      const latestFromB = await tabB.history.readLatestDirectoryPage!(40);
      expect(latestFromB.rows).toHaveLength(40);
      expect(latestFromB.hasMoreOlder).toBe(true);

      const olderFromB = await tabB.history.readOlderDirectoryPage!(latestFromB.cursor!, 20);
      expect(olderFromB.rows).toHaveLength(5);
      expect(olderFromB.rows[0]!.turnId).toBe('tab-turn-00');
      expect(olderFromB.hasMoreOlder).toBe(false);
      expect(server.backwardRequests).toEqual([2, 1, 0]);

      const followerTurn = makeUserTurn('follower-u-1', 'written on tab B', 10);
      const acceptedB = await tabB.acceptUserTurn(followerTurn);
      expect(await acceptedB.waitForUploadAck(5_000)).toBe(true);
      expect(await tabA.history.readTurn('follower-u-1')).toMatchObject({
        state: 'ready',
        turn: { id: 'follower-u-1' },
      });
      const postsBeforeFailover = server.postedBatches.length;
      expect(postsBeforeFailover).toBeGreaterThan(0);

      tabA.dispose();
      const postFailoverTurn = makeUserTurn('promoted-u-2', 'after failover', 11);
      const acceptedPromoted = await tabB.acceptUserTurn(postFailoverTurn);
      expect(await acceptedPromoted.waitForUploadAck(5_000)).toBe(true);
      expect(server.postedBatches.length).toBeGreaterThan(postsBeforeFailover);
    } finally {
      tabA.dispose();
      tabB.dispose();
    }
  });

  it('purges local replica data and fails closed across leader and follower on terminal HTTP 403 refusal', async () => {
    const workspaceId = 'ws-refuse' as WorkspaceId;
    const sessionId = 'sess-refuse' as SessionId;
    const server = createMockRoostStreamsServer();

    await buildRoostFrameChunks(workspaceId, sessionId, 16, async ({ history, pullChunk }) => {
      await history.accept(
        {
          kind: 'message',
          businessId: 'keep-me',
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson(makeUserTurn('keep-me', 'hello', 0)),
        },
        { seal: true }
      );
      server.appendItems(await pullChunk());
    });

    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    const purgeReplica = createRoostHistoryReplica({
      workspaceId,
      sessionId,
      dbName: 'lody-roost-replica-v2:purge',
      deviceSeed: new Uint8Array(32).fill(26),
      disableWebLocks: true,
      webSocketEnabled: false,
      fetch: server.fetch,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-purge',
      }),
    });
    try {
      await purgeReplica.prepareLatestWindow();
      expect(await purgeReplica.history.readTurn('keep-me')).toMatchObject({ state: 'ready' });
      await purgeReplica.purgeLocalReplica();
      expect(await purgeReplica.history.readTurn('keep-me')).toEqual({ state: 'missing' });
    } finally {
      purgeReplica.dispose();
    }

    const refusedServer = createMockRoostStreamsServer();
    refusedServer.setRefuseStatus(403);
    const sharedIdb = new IDBFactory();
    const fakeLocks = createFakeLockManager();
    Object.assign(globalThis, { indexedDB: sharedIdb, IDBKeyRange });
    vi.stubGlobal('navigator', { locks: fakeLocks });

    const leader = createRoostHistoryReplica({
      workspaceId,
      sessionId: 'sess-403' as SessionId,
      dbName: 'lody-roost-replica-v2:refuse-403',
      deviceSeed: new Uint8Array(32).fill(27),
      webSocketEnabled: false,
      fetch: refusedServer.fetch,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-403',
      }),
    });
    const follower = createRoostHistoryReplica({
      workspaceId,
      sessionId: 'sess-403' as SessionId,
      dbName: 'lody-roost-replica-v2:refuse-403',
      deviceSeed: new Uint8Array(32).fill(27),
      webSocketEnabled: false,
      fetch: refusedServer.fetch,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-403',
      }),
    });

    try {
      await expect(leader.prepareLatestWindow()).rejects.toSatisfy(
        (error: unknown) => error instanceof RoostCloudHistoryRequestError && error.status === 403
      );
      expect(leader.syncStatus()).toMatchObject({ phase: 'refused', httpStatus: 403 });
      await expect(leader.history.readTurn('keep-me')).rejects.toMatchObject({ status: 403 });
      await expect(leader.history.count()).rejects.toMatchObject({ status: 403 });
      await expect(leader.acceptUserTurn(makeUserTurn('u-x', 'blocked', 1))).rejects.toMatchObject({
        status: 403,
      });

      await expect(follower.prepareLatestWindow()).rejects.toMatchObject({ status: 403 });
      await expect(
        follower.acceptUserTurn(makeUserTurn('u-y', 'blocked follower', 2))
      ).rejects.toMatchObject({ status: 403 });
    } finally {
      leader.dispose();
      follower.dispose();
    }
  });

  it('latches refusal on LoroStreamsTokenAuthError 403, keeps space_read_only readable, and rejects new followers after post-ready refusal', async () => {
    const workspaceId = 'ws-auth-ro' as WorkspaceId;
    const sessionId = 'sess-auth-ro' as SessionId;

    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    let tokenCalls = 0;
    const tokenRefused = createRoostHistoryReplica({
      workspaceId,
      sessionId,
      dbName: 'lody-roost-replica-v2:token-403',
      deviceSeed: new Uint8Array(32).fill(28),
      disableWebLocks: true,
      webSocketEnabled: false,
      resolveStreamsTransport: async () => {
        tokenCalls += 1;
        throw new LoroStreamsTokenAuthError('Access revoked', 403);
      },
    });
    try {
      await expect(tokenRefused.prepareLatestWindow()).rejects.toMatchObject({ status: 403 });
      expect(tokenRefused.syncStatus()).toMatchObject({ phase: 'refused', httpStatus: 403 });
      expect(tokenRefused.ownerReadAllowed()).toBe(false);
      await expect(
        tokenRefused.acceptUserTurn(makeUserTurn('u-revoked', 'no', 1))
      ).rejects.toMatchObject({ status: 403 });
      expect(tokenCalls).toBe(1);
    } finally {
      tokenRefused.dispose();
    }

    const roServer = createMockRoostStreamsServer();
    await buildRoostFrameChunks(workspaceId, sessionId, 17, async ({ history, pullChunk }) => {
      await history.accept(
        {
          kind: 'message',
          businessId: 'ro-turn',
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson(makeUserTurn('ro-turn', 'readable', 0)),
        },
        { seal: true }
      );
      roServer.appendItems(await pullChunk());
    });
    roServer.setReadOnlyPosts(true);

    const sharedIdb = new IDBFactory();
    const fakeLocks = createFakeLockManager();
    Object.assign(globalThis, { indexedDB: sharedIdb, IDBKeyRange });
    vi.stubGlobal('navigator', { locks: fakeLocks });
    const roReplica = createRoostHistoryReplica({
      workspaceId,
      sessionId,
      dbName: 'lody-roost-replica-v2:read-only',
      deviceSeed: new Uint8Array(32).fill(29),
      webSocketEnabled: false,
      fetch: roServer.fetch,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-ro',
      }),
    });
    try {
      await roReplica.prepareLatestWindow();
      const accepted = await roReplica.acceptUserTurn(makeUserTurn('u-ro-write', 'blocked write', 1));
      await expect(accepted.waitForUploadAck(200)).rejects.toMatchObject({ status: 403 });
      expect(roReplica.syncStatus()).toMatchObject({
        phase: 'ready',
        httpStatus: 403,
        writeBlocked: true,
      });
      await expect(
        roReplica.acceptUserTurn(makeUserTurn('u-ro-write-2', 'blocked write 2', 2))
      ).rejects.toMatchObject({ status: 403 });
      expect(await roReplica.history.readTurn('ro-turn')).toMatchObject({ state: 'ready' });
    } finally {
      roReplica.dispose();
    }

    const postRefuseServer = createMockRoostStreamsServer();
    await buildRoostFrameChunks(workspaceId, sessionId, 18, async ({ history, pullChunk }) => {
      await history.accept(
        {
          kind: 'message',
          businessId: 'pre-existing',
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson(makeUserTurn('pre-existing', 'cached before revoke', 0)),
        },
        { seal: true }
      );
      postRefuseServer.appendItems(await pullChunk());
    });
    const postIdb = new IDBFactory();
    const postLocks = createFakeLockManager();
    Object.assign(globalThis, { indexedDB: postIdb, IDBKeyRange });
    vi.stubGlobal('navigator', { locks: postLocks });
    const postLeader = createRoostHistoryReplica({
      workspaceId,
      sessionId: 'sess-post-403' as SessionId,
      dbName: 'lody-roost-replica-v2:post-403',
      deviceSeed: new Uint8Array(32).fill(30),
      webSocketEnabled: false,
      fetch: postRefuseServer.fetch,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-post',
      }),
    });
    let lateFollower: ReturnType<typeof createRoostHistoryReplica> | undefined;
    try {
      await postLeader.prepareLatestWindow();
      expect(await postLeader.history.readTurn('pre-existing')).toMatchObject({ state: 'ready' });
      postRefuseServer.setRefuseStatus(403);
      await expect(postLeader.history.readLatestDirectoryPage!(40)).resolves.toBeDefined();
      await expect(postLeader.readPublishedSnapshot()).resolves.toBeDefined();

      lateFollower = createRoostHistoryReplica({
        workspaceId,
        sessionId: 'sess-post-403' as SessionId,
        dbName: 'lody-roost-replica-v2:post-403',
        deviceSeed: new Uint8Array(32).fill(30),
        webSocketEnabled: false,
        fetch: postRefuseServer.fetch,
        resolveStreamsTransport: async () => ({
          gatewayBaseUrl: BASE_URL,
          token: 'tok-post',
        }),
      });
      postLeader.dispose();
      await expect(lateFollower.prepareLatestWindow()).rejects.toMatchObject({ status: 403 });
      await expect(lateFollower.history.readTurn('pre-existing')).rejects.toMatchObject({
        status: 403,
      });
    } finally {
      postLeader.dispose();
      lateFollower?.dispose();
    }
  });

  it('keeps terminal refusal monotonic across teardown, latches 401 after space_read_only, awaits booting leader, and matches re-appended primaries', async () => {
    const workspaceId = 'ws-r2' as WorkspaceId;
    const sessionId = 'sess-r2' as SessionId;

    const roThenRevoke = createMockRoostStreamsServer();
    await buildRoostFrameChunks(workspaceId, sessionId, 31, async ({ history, pullChunk }) => {
      const first = await history.accept(
        {
          kind: 'message',
          businessId: 'reappend-u1',
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson(makeUserTurn('reappend-u1', 'v1', 0)),
        },
        { seal: true }
      );
      await history.supersedeAndAppend({
        operationId: 'reappend-op',
        supersedes: [first.turnId],
        replacements: [
          {
            businessId: 'reappend-u1',
            segmentId: 'primary:v2',
            parents: [],
            content: fromApplicationJson(makeUserTurn('reappend-u1', 'v2', 1)),
            seal: true,
          },
        ],
      });
      roThenRevoke.appendItems(await pullChunk());
    });
    roThenRevoke.setReadOnlyPosts(true);

    const idb = new IDBFactory();
    const fakeLocks = createFakeLockManager();
    Object.assign(globalThis, { indexedDB: idb, IDBKeyRange });
    vi.stubGlobal('navigator', { locks: fakeLocks });

    let releaseFirstFetch: (() => void) | undefined;
    let markFirstFetchReached: (() => void) | undefined;
    const firstFetchReached = new Promise<void>((resolve) => {
      markFirstFetchReached = resolve;
    });
    let heldFirstFetch = false;
    const gatedFetch: typeof fetch = async (input, init) => {
      if (!heldFirstFetch) {
        heldFirstFetch = true;
        await new Promise<void>((resolve) => {
          releaseFirstFetch = resolve;
          markFirstFetchReached?.();
        });
      }
      return roThenRevoke.fetch(input, init);
    };

    const leader = createRoostHistoryReplica({
      workspaceId,
      sessionId,
      dbName: 'lody-roost-replica-v2:r2',
      deviceSeed: new Uint8Array(32).fill(31),
      webSocketEnabled: false,
      fetch: gatedFetch,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-r2',
      }),
    });
    const follower = createRoostHistoryReplica({
      workspaceId,
      sessionId,
      dbName: 'lody-roost-replica-v2:r2',
      deviceSeed: new Uint8Array(32).fill(31),
      webSocketEnabled: false,
      fetch: roThenRevoke.fetch,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-r2',
      }),
    });
    const observedStatuses: string[] = [];
    const unwatch = leader.watchSyncStatus(() => {
      observedStatuses.push(leader.syncStatus().phase);
    });
    try {
      const leaderReady = leader.prepareLatestWindow();
      const followerReady = follower.prepareLatestWindow();
      await firstFetchReached;
      releaseFirstFetch!();
      await Promise.all([leaderReady, followerReady]);

      expect(await leader.lookupUserTurn(makeUserTurn('reappend-u1', 'v1', 0))).toMatchObject({
        status: 'accepted',
        turnId: 'reappend-u1',
        active: false,
      });
      expect(await leader.lookupUserTurn(makeUserTurn('reappend-u1', 'v2', 1))).toMatchObject({
        status: 'accepted',
        turnId: 'reappend-u1',
        active: true,
      });
      await expect(
        leader.lookupUserTurn(makeUserTurn('reappend-u1', 'v3-conflict', 2))
      ).rejects.toBeInstanceOf(StoreError);

      const writeRes = await leader.acceptUserTurn(makeUserTurn('u-ro-r2', 'blocked', 3));
      await expect(writeRes.waitForUploadAck(150)).rejects.toMatchObject({ status: 403 });
      await vi.waitFor(() => {
        expect(leader.syncStatus()).toMatchObject({
          phase: 'ready',
          httpStatus: 403,
          writeBlocked: true,
        });
      });

      roThenRevoke.setRefuseStatus(401);
      roThenRevoke.closeSseStreams();
      leader.refresh();
      await vi.waitFor(() => {
        expect(leader.syncStatus()).toMatchObject({ phase: 'refused', httpStatus: 401 });
      });
      expect(leader.ownerReadAllowed()).toBe(false);
      await vi.waitFor(() => {
        expect(follower.syncStatus()).toMatchObject({ phase: 'refused', httpStatus: 401 });
      });
      expect(follower.ownerReadAllowed()).toBe(false);

      const refusedIdx = observedStatuses.indexOf('refused');
      expect(refusedIdx).toBeGreaterThanOrEqual(0);
      expect(observedStatuses.slice(refusedIdx).every((p) => p === 'refused')).toBe(true);
    } finally {
      unwatch();
      leader.dispose();
      follower.dispose();
    }
  });

  it('does not self-invalidate observe during readOlderDirectoryPage, chunks >256 readTurns, and syncs Streams in lookupUserTurn before concluding unobserved', { timeout: 15_000 }, async () => {
    const workspaceId = 'ws-r3' as WorkspaceId;
    const sessionId = 'sess-r3' as SessionId;
    const server = createMockRoostStreamsServer();

    await buildRoostFrameChunks(workspaceId, sessionId, 37, async ({ history, pullChunk }) => {
      for (let i = 0; i < 45; i += 1) {
        const id = `r3-turn-${String(i).padStart(2, '0')}`;
        const parent = await history.latestSealedTurn();
        await history.accept(
          {
            kind: 'message',
            businessId: id,
            segmentId: 'primary',
            parents: parent ? [parent] : [],
            content: fromApplicationJson(makeUserTurn(id, `body-${i}`, i % 60)),
          },
          { seal: true }
        );
        if (i === 4 || i === 24 || i === 44) {
          server.appendItems(await pullChunk());
        }
      }
    });

    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    const replica = createRoostHistoryReplica({
      workspaceId,
      sessionId,
      dbName: 'lody-roost-replica-v2:r3-paging',
      deviceSeed: new Uint8Array(32).fill(37),
      disableWebLocks: true,
      webSocketEnabled: false,
      fetch: server.fetch,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-r3',
      }),
    });

    try {
      let structureEventsDuringOlder = 0;
      let watchingOlder = false;
      const obs = replica.history.observe((change) => {
        if (watchingOlder && change.kind === 'structure') {
          structureEventsDuringOlder += 1;
        }
      });
      const initialPage = await obs.initialPage!;
      expect(initialPage.rows).toHaveLength(40);
      expect(initialPage.hasMoreOlder).toBe(true);

      watchingOlder = true;
      const older = await replica.history.readOlderDirectoryPage!(initialPage.cursor!, 20);
      watchingOlder = false;
      expect(older.rows).toHaveLength(5);
      expect(structureEventsDuringOlder).toBe(0);
      obs.unsubscribe();

      const manyIds = Array.from({ length: 270 }, (_, idx) =>
        idx < 45 ? `r3-turn-${String(idx).padStart(2, '0')}` : `missing-${idx}`
      );
      const reads = await replica.history.readTurns!(manyIds);
      expect(reads).toHaveLength(270);
      expect(reads[0]).toMatchObject({ state: 'ready', turn: { id: 'r3-turn-00' } });
      expect(reads[44]).toMatchObject({ state: 'ready', turn: { id: 'r3-turn-44' } });
      expect(reads[269]).toEqual({ state: 'missing' });
    } finally {
      replica.dispose();
    }

    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    const coldReplica = createRoostHistoryReplica({
      workspaceId,
      sessionId,
      dbName: 'lody-roost-replica-v2:r3-cold-lookup',
      deviceSeed: new Uint8Array(32).fill(38),
      disableWebLocks: true,
      webSocketEnabled: false,
      fetch: server.fetch,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-r3-cold',
      }),
    });
    try {
      expect(
        await coldReplica.lookupUserTurn(makeUserTurn('r3-turn-00', 'body-0', 0))
      ).toMatchObject({
        status: 'accepted',
        turnId: 'r3-turn-00',
        active: true,
      });
    } finally {
      coldReplica.dispose();
    }
  });

  it(
    'suspends sync on sign-out, enforces cold-read refusal and backfill, and emits changed for live streaming edits',
    { timeout: 15_000 },
    async () => {
    const workspaceId = 'ws-r4' as WorkspaceId;
    const sessionId = 'sess-r4' as SessionId;
    const server = createMockRoostStreamsServer();
    let streamTurnId!: Uint8Array;
    let streamHistory!: LodyHistory;
    let pullStreamChunk!: () => Promise<Uint8Array[]>;
    const producerIdb = new IDBFactory();
    Object.assign(globalThis, { indexedDB: producerIdb, IDBKeyRange });
    let clock = 1_700_000_000_000n;
    const producerStorage = await IndexedDbStorage.open('producer-r4-stream');
    const producerStore = new Store(producerStorage, () => true, {
      clock: () => {
        clock += 10n;
        return clock;
      },
      randomBytes: () => globalThis.crypto.getRandomValues(new Uint8Array(16)),
    });
    const producerExplicit = new ExplicitSync(producerStorage);
    const physicalStreamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
    const producerStream = producerStore.stream(physicalStreamId);
    const producerIdentity = Identity.fromSeed(new Uint8Array(32).fill(41));
    streamHistory = new LodyHistory(producerStream, producerIdentity);
    const producerScope = logicalWorkScope(new Uint8Array(16).fill(41), physicalStreamId);
    pullStreamChunk = async () => {
      const items: Uint8Array[] = [];
      for (;;) {
        const pulled = await producerExplicit.pullPendingBatch(producerStream, producerScope, {
          maxBytes: 1024 * 1024,
          partial: true,
        });
        if (!pulled || pulled.items.length === 0) break;
        items.push(...pulled.items);
        await producerExplicit.confirmPendingBatch(producerScope, pulled.receipt);
      }
      return items;
    };
    try {
      for (let i = 0; i < 45; i += 1) {
        await streamHistory.accept(
          {
            kind: 'message',
            businessId: `r4-turn-${String(i).padStart(2, '0')}`,
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson(
              makeUserTurn(`r4-turn-${String(i).padStart(2, '0')}`, `msg-${i}`, i)
            ),
          },
          { seal: true }
        );
        if (i === 19 || i === 44) server.appendItems(await pullStreamChunk());
      }
      const createdAssistant = await streamHistory.accept(
        {
          kind: 'message',
          businessId: 'r4-stream-assistant',
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson({
            id: 'r4-stream-assistant',
            role: 'assistant',
            timestamp: '2026-11-01T00:10:00.000Z',
            finished: false,
            items: [{ type: 'text', text: 'hello' }],
            fileDiff: [],
          }),
        },
        { seal: false }
      );
      streamTurnId = createdAssistant.turnId;
      server.appendItems(await pullStreamChunk());

      const sharedIdb = new IDBFactory();
      const fakeLocks = createFakeLockManager();
      Object.assign(globalThis, { indexedDB: sharedIdb, IDBKeyRange });
      vi.stubGlobal('navigator', { locks: fakeLocks });

      let allowed = true;
      let grantCalls = 0;
      const replica = createRoostHistoryReplica({
        workspaceId,
        sessionId,
        dbName: 'lody-roost-replica-v2:r4-main',
        deviceSeed: new Uint8Array(32).fill(42),
        webSocketEnabled: false,
        isSyncAllowed: () => allowed,
        fetch: server.fetch,
        resolveStreamsTransport: async () => {
          grantCalls += 1;
          return { gatewayBaseUrl: BASE_URL, token: 'tok-r4' };
        },
      });
      const events: { kind: string; ids?: readonly string[] }[] = [];
      let obs: ReturnType<typeof replica.history.observe> | undefined;
      try {
        obs = replica.history.observe((change) => {
          events.push({ kind: change.kind, ...(change.kind === 'changed' ? { ids: change.ids } : {}) });
        });
        await obs.initialPage!;
        events.length = 0;

        Object.assign(globalThis, { indexedDB: producerIdb, IDBKeyRange });
        await streamHistory.append(streamTurnId, 1n, [
          { kind: 'appendText', path: [{ key: 'items' }, { index: 0n }, { key: 'text' }], text: ' world' },
        ]);
        const editFrames = await pullStreamChunk();
        Object.assign(globalThis, { indexedDB: sharedIdb, IDBKeyRange });
        server.appendItems(editFrames);
        server.closeSseStreams();
        replica.refresh();
        await vi.waitFor(() => {
          expect(events.some((e) => e.kind === 'changed' && e.ids?.includes('r4-stream-assistant'))).toBe(
            true
          );
        });
        expect(events.some((e) => e.kind === 'structure')).toBe(false);

        allowed = false;
        await replica.suspendSync();
        expect(replica.syncStatus().phase).toBe('idle');
        const callsAfterSuspend = grantCalls;
        replica.refresh();
        await expect(replica.prepareLatestWindow()).rejects.toBeInstanceOf(
          RoostCloudHistoryTransportError
        );
        await expect(
          replica.acceptUserTurn(makeUserTurn('signed-out-u1', 'blocked', 1))
        ).rejects.toBeInstanceOf(RoostCloudHistoryTransportError);
        expect(grantCalls).toBe(callsAfterSuspend);

        allowed = true;
        await replica.prepareLatestWindow();
        expect(replica.syncStatus().phase).toBe('ready');

        let transient503 = false;
        const serverRo = createMockRoostStreamsServer();
        serverRo.setReadOnlyPosts(true);
        const roFetch: typeof fetch = async (input, init) => {
          if (transient503 && (!init?.method || init.method === 'GET')) {
            return new Response('unavailable', { status: 503 });
          }
          return serverRo.fetch(input, init);
        };
        let followerAllowed = true;
        const leaderRo = createRoostHistoryReplica({
          workspaceId: 'ws-r4-wb' as WorkspaceId,
          sessionId: 'sess-r4-wb' as SessionId,
          dbName: 'lody-roost-replica-v2:r4-wb',
          deviceSeed: new Uint8Array(32).fill(44),
          webSocketEnabled: false,
          fetch: roFetch,
          resolveStreamsTransport: async () => ({ gatewayBaseUrl: BASE_URL, token: 'tok-wb' }),
        });
        const followerRo = createRoostHistoryReplica({
          workspaceId: 'ws-r4-wb' as WorkspaceId,
          sessionId: 'sess-r4-wb' as SessionId,
          dbName: 'lody-roost-replica-v2:r4-wb',
          deviceSeed: new Uint8Array(32).fill(45),
          webSocketEnabled: false,
          isSyncAllowed: () => followerAllowed,
          fetch: roFetch,
          resolveStreamsTransport: async () => ({ gatewayBaseUrl: BASE_URL, token: 'tok-wb' }),
        });
        try {
          await Promise.all([leaderRo.prepareLatestWindow(), followerRo.prepareLatestWindow()]);
          const wbTurn = makeUserTurn('wb-u1', 'blocked', 1);
          const wbWrite = await leaderRo.acceptUserTurn(wbTurn);
          await expect(wbWrite.waitForUploadAck(200)).rejects.toMatchObject({ status: 403 });
          expect(leaderRo.syncStatus()).toMatchObject({ writeBlocked: true, httpStatus: 403 });
          await expect(leaderRo.lookupUserTurn(wbTurn)).rejects.toMatchObject({ status: 403 });

          transient503 = true;
          serverRo.closeSseStreams();
          leaderRo.refresh();
          await vi.waitFor(() => {
            expect(leaderRo.syncStatus().writeBlocked).toBe(true);
          });
          transient503 = false;

          followerAllowed = false;
          await followerRo.suspendSync();
          expect(followerRo.syncStatus().phase).toBe('idle');
          serverRo.closeSseStreams();
          leaderRo.refresh();
          await vi.waitFor(() => {
            expect(leaderRo.syncStatus().phase).toBe('ready');
          });
          expect(followerRo.syncStatus().phase).toBe('idle');
          expect(leaderRo.syncStatus().writeBlocked).toBe(true);

          serverRo.setReadOnlyPosts(false);
          expect(await leaderRo.lookupUserTurn(wbTurn)).toMatchObject({
            status: 'accepted',
            turnId: wbTurn.id,
            active: true,
          });
          expect(leaderRo.syncStatus().writeBlocked).toBeUndefined();
          const recoveredTurn = makeUserTurn('wb-u2', 'recovered', 2);
          const recoveredWrite = await leaderRo.acceptUserTurn(recoveredTurn);
          expect(await recoveredWrite.waitForUploadAck(2_000)).toBe(true);
        } finally {
          leaderRo.dispose();
          followerRo.dispose();
        }
      } finally {
        obs?.unsubscribe();
        replica.dispose();
      }

      const coldIdb = new IDBFactory();
      Object.assign(globalThis, { indexedDB: coldIdb, IDBKeyRange });
      const coldReader = createRoostHistoryReplica({
        workspaceId,
        sessionId,
        dbName: 'lody-roost-replica-v2:r4-cold-read',
        deviceSeed: new Uint8Array(32).fill(43),
        disableWebLocks: true,
        webSocketEnabled: false,
        fetch: server.fetch,
        resolveStreamsTransport: async () => ({ gatewayBaseUrl: BASE_URL, token: 'tok-r4-cold' }),
      });
      try {
        expect(await coldReader.history.readTurn('r4-turn-00')).toMatchObject({
          state: 'ready',
          turn: { id: 'r4-turn-00' },
        });
        expect(await coldReader.history.count()).toBe(46);
      } finally {
        coldReader.dispose();
      }

      server.setRefuseStatus(403);
      const revokedCold = createRoostHistoryReplica({
        workspaceId,
        sessionId,
        dbName: 'lody-roost-replica-v2:r4-cold-read',
        deviceSeed: new Uint8Array(32).fill(43),
        disableWebLocks: true,
        webSocketEnabled: false,
        fetch: server.fetch,
        resolveStreamsTransport: async () => ({ gatewayBaseUrl: BASE_URL, token: 'tok-revoked' }),
      });
      try {
        await expect(revokedCold.history.readTurn('r4-turn-00')).rejects.toMatchObject({
          status: 403,
        });
        await expect(revokedCold.history.count()).rejects.toMatchObject({ status: 403 });
        await expect(
          revokedCold.respondPermission('req-cold', { outcome: 'cancelled' })
        ).rejects.toMatchObject({ status: 403 });
      } finally {
        revokedCold.dispose();
      }
    } finally {
      Object.assign(globalThis, { indexedDB: producerIdb, IDBKeyRange });
      await producerStore.close().catch(() => {});
      await producerStorage.close().catch(() => {});
    }
  });
});
