import { afterEach, describe, expect, it, vi } from 'vitest';
import { Effect, Exit, Result, Scope } from 'effect';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { PrivateSessions as P } from '@lody/e2ee-core';
import { Bytes, type DeviceKeySigner } from '@lody/e2ee-core/protocol';
import { makeRoostTestLedger } from '../../e2ee-core/test/ledger-devices';
import { makeStreamsUpdateBinding } from '@lody/e2ee-core/adapters/loro-streams';
import type { PayloadProtectionProvider } from '@loro-dev/streams-crdt';
import { Identity, StoreError } from '@loro-dev/roost';
import { fromApplicationJson, LodyHistory, stateSegmentId } from '@loro-dev/roost/lody-history';
import { logicalWorkScope } from '@loro-dev/roost/sync';
import {
  E2EE_INTENT_KIND,
  LORO_STREAMS_BUCKET_ID,
  LoroStreamsTokenAuthError,
  RoostCloudHistoryRequestError,
  RoostCloudHistoryTransportError,
  createLoroStreamUrl,
  decodeRoostStreamItems,
  encodeE2eeIntentRecord,
  encodeRoostStreamItems,
  getLoroSessionHistoryStreamId,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import { encryptedRoostHistoryRoom } from '@lody/shared/workspace-streams-content';
import type { SessionTurn } from '@lody/shared/session-data';
import {
  createRoostHistoryReplica,
  resetRoostDeviceIdentityCacheForTests,
  type RoostHistoryReplicaOptions,
} from '../src/lib/roost-history-replica';
import {
  BACKWARD_STATE_TABLE,
  EXPLICIT_CURSOR_TABLE,
  acquireDatabase,
  computeRemoteId,
  getOrCreateRoostDeviceIdentity,
  readIndexJson,
  writeIndexJson,
  type DatabaseLease,
} from '../src/lib/roost-replica/storage';
import {
  backwardHistoryPage,
  createFakeLockManager,
  createRoostFrameProducer,
  sseControlStream,
  streamOffset,
} from './roost-streams-test-fixtures';

const BASE_URL = 'https://streams.example.test';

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
  const postedRawBodies: Uint8Array[] = [];
  const requestedPaths: string[] = [];
  const sseHandles = new Set<{
    close: () => void;
    push: (body: Uint8Array, updatedOffset: string) => void;
  }>();
  let forwardReadCount = 0;
  const forwardOffsets: (string | null)[] = [];
  let heldFrom: number | null = null;
  let reportHeld = () => {};

  const appendItems = (items: readonly Uint8Array[]) => {
    streamExists = true;
    const body = encodeRoostStreamItems(items);
    const startOffset = totalBytes;
    totalBytes += body.byteLength;
    chunks.push({ index: chunks.length, startOffset, endOffset: totalBytes, body });
    const nextOffset = streamOffset(totalBytes);
    for (const handle of sseHandles) handle.push(body, nextOffset);
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    );
    requestedPaths.push(url.pathname);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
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
          if (init?.signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
          const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
          init?.signal?.addEventListener('abort', onAbort, { once: true });
          void postGate!.then(() => {
            init?.signal?.removeEventListener('abort', onAbort);
            resolve();
          });
        });
      }
      if (!streamExists) return new Response(null, { status: 404 });
      const raw =
        init?.body instanceof Uint8Array
          ? new Uint8Array(init.body)
          : new Uint8Array(await new Response(init?.body).arrayBuffer());
      const startOffset = totalBytes;
      totalBytes += raw.byteLength;
      chunks.push({ index: chunks.length, startOffset, endOffset: totalBytes, body: raw });
      postedRawBodies.push(raw);
      try {
        postedBatches.push(decodeRoostStreamItems(raw));
      } catch {
        void raw;
      }
      return new Response(null, {
        status: 204,
        headers: {
          'stream-prev-offset': streamOffset(startOffset),
          'stream-next-offset': streamOffset(totalBytes),
        },
      });
    }

    if (!streamExists) return new Response(null, { status: 404 });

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
        return backwardHistoryPage([], { prevOffset: 0, endOffset: 0, atStart: true });
      }
      backwardRequests.push(target.index);
      return backwardHistoryPage([target.body], {
        prevOffset: target.startOffset,
        endOffset: target.endOffset,
        atStart: target.index === 0,
      });
    }

    forwardReadCount += 1;
    forwardOffsets.push(url.searchParams.get('offset'));
    if (url.searchParams.get('live') === 'sse') {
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
    if (heldFrom !== null && requestedFrom >= heldFrom) {
      reportHeld();
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true }
        );
      });
    }
    const pending = chunks
      .filter((chunk) => chunk.startOffset >= requestedFrom)
      .slice(0, heldFrom === null ? undefined : 1);
    const nextOffset = heldFrom === null ? totalBytes : pending.at(-1)!.endOffset;
    const body = new Uint8Array(pending.reduce((sum, chunk) => sum + chunk.body.byteLength, 0));
    let pos = 0;
    for (const chunk of pending) {
      body.set(chunk.body, pos);
      pos += chunk.body.byteLength;
    }
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': 'application/octet-stream',
        'stream-next-offset': streamOffset(nextOffset),
        ...(nextOffset >= totalBytes ? { 'stream-up-to-date': 'true' } : {}),
      },
    });
  };

  return {
    fetch: fetchImpl,
    appendItems,
    chunks,
    forwardOffsets,
    /** Serves one chunk per read and holds reads from `offset` until `null`; resolves once one is held. */
    holdReadsFrom(offset: number | null) {
      heldFrom = offset;
      return new Promise<void>((resolve) => {
        reportHeld = resolve;
      });
    },
    backwardRequests,
    postedBatches,
    postedRawBodies,
    requestedPaths,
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

type MockServer = ReturnType<typeof createMockRoostStreamsServer>;

async function buildRoostFrameChunks(
  workspaceId: WorkspaceId,
  sessionId: SessionId,
  writerSeedByte: number,
  build: (ctx: { history: LodyHistory; pullChunk: () => Promise<Uint8Array[]> }) => Promise<void>
): Promise<void> {
  const producer = await createRoostFrameProducer(workspaceId, sessionId, writerSeedByte);
  try {
    await producer.runWithIdb(() =>
      build({ history: producer.history, pullChunk: producer.pullChunk })
    );
  } finally {
    await producer.close();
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

async function seedUserTurnChunks(
  server: MockServer,
  workspaceId: WorkspaceId,
  sessionId: SessionId,
  seedByte: number,
  chunkSizes: readonly number[],
  idPrefix: string,
  textPrefix: string
): Promise<void> {
  await buildRoostFrameChunks(workspaceId, sessionId, seedByte, async ({ history, pullChunk }) => {
    let n = 0;
    for (const size of chunkSizes) {
      for (let i = 0; i < size; i += 1) {
        const id = `${idPrefix}${String(n).padStart(2, '0')}`;
        const parent = await history.latestSealedTurn();
        await history.accept(
          {
            kind: 'message',
            businessId: id,
            segmentId: 'primary',
            parents: parent ? [parent] : [],
            content: fromApplicationJson(makeUserTurn(id, `${textPrefix}${n}`, n % 60)),
          },
          { seal: true }
        );
        n += 1;
      }
      server.appendItems(await pullChunk());
    }
  });
}

function makeReplica(
  overrides: Partial<RoostHistoryReplicaOptions> & {
    readonly workspaceId: WorkspaceId;
    readonly sessionId: SessionId;
    readonly dbSuffix: string;
    readonly seedByte: number;
    readonly token?: string;
  }
) {
  const { dbSuffix, seedByte, token = 'tok', ...rest } = overrides;
  return createRoostHistoryReplica({
    dbName: `lody-roost-replica-v2:${dbSuffix}`,
    deviceSeed: new Uint8Array(32).fill(seedByte),
    webSocketEnabled: false,
    resolveStreamsTransport: async () => ({ gatewayBaseUrl: BASE_URL, token }),
    ...rest,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetRoostDeviceIdentityCacheForTests();
});

it('writes the public key of the seed a browser already stores, and keeps that seed', () => {
  // RFC 8032 test vector 1.
  const seed = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60';
  const stored = new Map([['lody:roost-device-identity-v1', seed]]);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
  expect(Buffer.from(getOrCreateRoostDeviceIdentity().owner()).toString('hex')).toBe(
    'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a'
  );
  expect([...stored.values()]).toEqual([seed]);
});

describe('createRoostHistoryReplica (M4)', () => {
  it(
    'stops tail-join once 40 visible primaries arrive, pages older chunks on demand, and backfills all on readPublishedSnapshot',
    { timeout: 15_000 },
    async () => {
      const workspaceId = 'ws-paging' as WorkspaceId;
      const sessionId = 'sess-paging' as SessionId;
      const server = createMockRoostStreamsServer();
      await seedUserTurnChunks(server, workspaceId, sessionId, 11, [5, 20, 20], 'turn-', 'msg-');

      Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
      const replica = makeReplica({
        workspaceId,
        sessionId,
        dbSuffix: 'paging',
        seedByte: 21,
        disableWebLocks: true,
        fetch: server.fetch,
        token: 'tok-paging',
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
      const replica2 = makeReplica({
        workspaceId,
        sessionId,
        dbSuffix: 'snapshot',
        seedByte: 22,
        disableWebLocks: true,
        fetch: server.fetch,
        token: 'tok-snap',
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
    }
  );

  it(
    'fills the holes Roost 0.4.0 left in a cached stream once, across a crash, and uploads unsent turns',
    { timeout: 15_000 },
    async () => {
      const workspaceId = 'ws-upgrade' as WorkspaceId;
      const sessionId = 'sess-upgrade' as SessionId;
      const seedByte = 27;
      const dbName = 'lody-roost-replica-v2:upgrade';
      const server = createMockRoostStreamsServer();
      await seedUserTurnChunks(server, workspaceId, sessionId, 17, [5, 20, 20, 3, 1], 'turn-', 'm');
      const { chunks } = server;

      // 0.4.0 cached the newest window (chunks 1 and 2), skipped chunk 3 and applied chunk 4.
      Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
      const physicalStreamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
      const remoteId = await computeRemoteId(LORO_STREAMS_BUCKET_ID, physicalStreamId);
      const lease = await acquireDatabase(dbName);
      const stream = lease.store.stream(physicalStreamId);
      const scope = logicalWorkScope(remoteId, physicalStreamId);
      for (const index of [1, 2, 4]) {
        const items = decodeRoostStreamItems(chunks[index]!.body);
        await lease.explicitSync.importRemoteBatch(stream, scope, items, true);
      }
      const unsent = new LodyHistory(
        stream,
        getOrCreateRoostDeviceIdentity(new Uint8Array(32).fill(seedByte))
      );
      await unsent.accept(
        {
          kind: 'message',
          businessId: 'unsent',
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson(makeUserTurn('unsent', 'written offline', 59)),
        },
        { seal: true }
      );
      const streamUrl = createLoroStreamUrl({
        bucketId: LORO_STREAMS_BUCKET_ID,
        streamId: physicalStreamId,
        baseUrl: BASE_URL,
      });
      await writeIndexJson(stream, EXPLICIT_CURSOR_TABLE, remoteId, {
        version: 1,
        streamUrl,
        nextOffset: streamOffset(chunks[4]!.endOffset),
        updatedAtMs: 1,
      });
      await writeIndexJson(stream, BACKWARD_STATE_TABLE, remoteId, {
        version: 1,
        streamUrl,
        initialized: true,
        reachedStart: false,
        beforeOffset: streamOffset(chunks[1]!.startOffset),
      });
      await lease.release();

      const open = () => {
        server.forwardOffsets.length = 0;
        return makeReplica({
          workspaceId,
          sessionId,
          dbSuffix: 'upgrade',
          seedByte,
          disableWebLocks: true,
          fetch: server.fetch,
        });
      };

      const held = server.holdReadsFrom(chunks[2]!.startOffset);
      const crashed = open();
      const interrupted = crashed.prepareLatestWindow().catch(() => {});
      await held;
      expect(server.forwardOffsets[0]).toBe('-1');
      crashed.dispose();
      await interrupted;
      void server.holdReadsFrom(null);

      const recovered = open();
      try {
        const all = await recovered.readPublishedSnapshot();
        expect(all.map((turn) => turn.id).toSorted()).toEqual([
          ...Array.from({ length: 49 }, (_, i) => `turn-${String(i).padStart(2, '0')}`),
          'unsent',
        ]);
        expect(server.forwardOffsets[0]).toBe(streamOffset(chunks[2]!.startOffset));
        expect(server.backwardRequests).toEqual([]);
        await vi.waitFor(() => expect(server.postedBatches).toHaveLength(1));
      } finally {
        await recovered.suspendSync();
        recovered.dispose();
      }

      const restarted = open();
      try {
        expect(await restarted.readPublishedSnapshot()).toHaveLength(50);
        expect(server.forwardOffsets).not.toContain('-1');
        expect(Number(server.forwardOffsets[0])).toBeGreaterThanOrEqual(chunks[4]!.endOffset);
        expect(server.backwardRequests).toEqual([]);
        expect(server.postedBatches).toHaveLength(1);
      } finally {
        restarted.dispose();
      }
    }
  );

  it('reads history an older build skipped, ignoring the progress that build saved', async () => {
    const workspaceId = 'ws-progress' as WorkspaceId;
    const sessionId = 'sess-progress' as SessionId;
    const server = createMockRoostStreamsServer();
    await seedUserTurnChunks(server, workspaceId, sessionId, 12, [3], 'skipped-', 'msg-');
    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });

    const physicalStreamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
    const remoteId = await computeRemoteId(LORO_STREAMS_BUCKET_ID, physicalStreamId);
    const withIndex = async <T>(
      dbSuffix: string,
      run: (stream: ReturnType<DatabaseLease['store']['stream']>) => Promise<T>
    ) => {
      const lease = await acquireDatabase(`lody-roost-replica-v2:${dbSuffix}`);
      try {
        return await run(lease.store.stream(physicalStreamId));
      } finally {
        await lease.release();
      }
    };
    const readAll = async (dbSuffix: string) => {
      const replica = makeReplica({
        workspaceId,
        sessionId,
        dbSuffix,
        seedByte: 23,
        disableWebLocks: true,
        fetch: server.fetch,
      });
      try {
        await replica.prepareLatestWindow();
        return (await replica.readPublishedSnapshot()).map((turn) => turn.id);
      } finally {
        replica.dispose();
      }
    };

    const expected = ['skipped-00', 'skipped-01', 'skipped-02'];
    expect(await readAll('complete')).toEqual(expected);
    const tables = [EXPLICIT_CURSOR_TABLE, BACKWARD_STATE_TABLE];
    const progress = await withIndex('complete', (stream) =>
      Promise.all(tables.map((table) => readIndexJson<object>(stream, table, remoteId)))
    );
    expect(progress).not.toContain(undefined);

    // The older build dropped every frame it could not read but recorded the stream as read.
    await withIndex('skipped', async (stream) => {
      for (const [index, table] of tables.entries())
        await writeIndexJson(stream, table, remoteId, { ...progress[index], version: 1 });
    });
    expect(await readAll('skipped')).toEqual(expected);
  });

  it(
    'automatically backfills missing same-turn sequence prefixes across backward page boundaries',
    { timeout: 15_000 },
    async () => {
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
          const id = `tail-${String(i).padStart(2, '0')}`;
          await history.accept(
            {
              kind: 'message',
              businessId: id,
              segmentId: 'primary',
              parents: parent ? [parent] : [],
              content: fromApplicationJson(makeUserTurn(id, `t-${i}`, i)),
            },
            { seal: true }
          );
        }
        server.appendItems(await pullChunk());
      });

      Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
      const replica = makeReplica({
        workspaceId,
        sessionId,
        dbSuffix: 'gap',
        seedByte: 23,
        disableWebLocks: true,
        fetch: server.fetch,
        token: 'tok-gap',
      });

      try {
        await replica.prepareLatestWindow();
        expect(server.backwardRequests).toEqual([1, 0]);
        expect(await replica.history.readTurn('assistant-split')).toMatchObject({
          state: 'ready',
          turn: {
            id: 'assistant-split',
            items: [{ type: 'text', text: 'prefix-suffix' }],
          },
        });
      } finally {
        replica.dispose();
      }
    }
  );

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
    const replica = makeReplica({
      workspaceId,
      sessionId,
      dbSuffix: 'writes',
      seedByte: 24,
      disableWebLocks: true,
      fetch: server.fetch,
      token: 'tok-writes',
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

      expect(
        await replica.respondPermission(
          'req-1',
          { outcome: 'selected', optionId: 'allow-once' },
          { turnId: 'a-0' }
        )
      ).toBe(true);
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

  it(
    'elects one Web Locks leader across tabs, delegates older reads and uploads from follower, and fails over cleanly',
    { timeout: 15_000 },
    async () => {
      const workspaceId = 'ws-tabs' as WorkspaceId;
      const sessionId = 'sess-tabs' as SessionId;
      const server = createMockRoostStreamsServer();
      await seedUserTurnChunks(
        server,
        workspaceId,
        sessionId,
        15,
        [5, 20, 20],
        'tab-turn-',
        'tab-'
      );

      Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
      vi.stubGlobal('navigator', { locks: createFakeLockManager() });

      const makeTab = () =>
        makeReplica({
          workspaceId,
          sessionId,
          dbSuffix: 'multi-tab',
          seedByte: 25,
          fetch: server.fetch,
          token: 'tok-tabs',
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

        const acceptedB = await tabB.acceptUserTurn(
          makeUserTurn('follower-u-1', 'written on tab B', 10)
        );
        expect(await acceptedB.waitForUploadAck(5_000)).toBe(true);
        expect(await tabA.history.readTurn('follower-u-1')).toMatchObject({
          state: 'ready',
          turn: { id: 'follower-u-1' },
        });
        const postsBeforeFailover = server.postedBatches.length;
        expect(postsBeforeFailover).toBeGreaterThan(0);

        tabA.dispose();
        const acceptedPromoted = await tabB.acceptUserTurn(
          makeUserTurn('promoted-u-2', 'after failover', 11)
        );
        expect(await acceptedPromoted.waitForUploadAck(5_000)).toBe(true);
        expect(server.postedBatches.length).toBeGreaterThan(postsBeforeFailover);
      } finally {
        tabA.dispose();
        tabB.dispose();
      }
    }
  );

  it('purges local replica data and fails closed across leader and follower on terminal HTTP 403 refusal', async () => {
    const workspaceId = 'ws-refuse' as WorkspaceId;
    const refusedServer = createMockRoostStreamsServer();
    refusedServer.setRefuseStatus(403);
    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    vi.stubGlobal('navigator', { locks: createFakeLockManager() });

    const makeRefused = () =>
      makeReplica({
        workspaceId,
        sessionId: 'sess-403' as SessionId,
        dbSuffix: 'refuse-403',
        seedByte: 27,
        fetch: refusedServer.fetch,
        token: 'tok-403',
      });
    const leader = makeRefused();
    const follower = makeRefused();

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
    const tokenRefused = makeReplica({
      workspaceId,
      sessionId,
      dbSuffix: 'token-403',
      seedByte: 28,
      disableWebLocks: true,
      resolveStreamsTransport: async () => {
        tokenCalls += 1;
        throw new LoroStreamsTokenAuthError('Access revoked', 403);
      },
    });
    try {
      await expect(tokenRefused.prepareLatestWindow()).rejects.toMatchObject({ status: 403 });
      expect(tokenRefused.syncStatus()).toMatchObject({ phase: 'refused', httpStatus: 403 });
      await expect(
        tokenRefused.acceptUserTurn(makeUserTurn('u-revoked', 'no', 1))
      ).rejects.toMatchObject({ status: 403 });
      expect(tokenCalls).toBe(1);
    } finally {
      tokenRefused.dispose();
    }

    const roServer = createMockRoostStreamsServer();
    await seedUserTurnChunks(roServer, workspaceId, sessionId, 17, [1], 'ro-turn-', 'readable-');
    roServer.setReadOnlyPosts(true);

    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    vi.stubGlobal('navigator', { locks: createFakeLockManager() });
    const roReplica = makeReplica({
      workspaceId,
      sessionId,
      dbSuffix: 'read-only',
      seedByte: 29,
      fetch: roServer.fetch,
      token: 'tok-ro',
    });
    try {
      await roReplica.prepareLatestWindow();
      const accepted = await roReplica.acceptUserTurn(
        makeUserTurn('u-ro-write', 'blocked write', 1)
      );
      await expect(accepted.waitForUploadAck(200)).rejects.toMatchObject({ status: 403 });
      expect(roReplica.syncStatus()).toMatchObject({
        phase: 'ready',
        httpStatus: 403,
        writeBlocked: true,
      });
      await expect(
        roReplica.acceptUserTurn(makeUserTurn('u-ro-write-2', 'blocked write 2', 2))
      ).rejects.toMatchObject({ status: 403 });
      expect(await roReplica.history.readTurn('ro-turn-00')).toMatchObject({ state: 'ready' });
    } finally {
      roReplica.dispose();
    }

    const postRefuseServer = createMockRoostStreamsServer();
    await seedUserTurnChunks(
      postRefuseServer,
      workspaceId,
      sessionId,
      18,
      [1],
      'pre-existing-',
      'cached-'
    );
    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    vi.stubGlobal('navigator', { locks: createFakeLockManager() });
    const makePostTab = () =>
      makeReplica({
        workspaceId,
        sessionId: 'sess-post-403' as SessionId,
        dbSuffix: 'post-403',
        seedByte: 30,
        fetch: postRefuseServer.fetch,
        token: 'tok-post',
      });
    const postLeader = makePostTab();
    let lateFollower: ReturnType<typeof createRoostHistoryReplica> | undefined;
    try {
      await postLeader.prepareLatestWindow();
      expect(await postLeader.history.readTurn('pre-existing-00')).toMatchObject({
        state: 'ready',
      });
      postRefuseServer.setRefuseStatus(403);
      await expect(postLeader.history.readLatestDirectoryPage!(40)).resolves.toBeDefined();
      await expect(postLeader.readPublishedSnapshot()).resolves.toBeDefined();

      lateFollower = makePostTab();
      postLeader.dispose();
      await expect(lateFollower.prepareLatestWindow()).rejects.toMatchObject({ status: 403 });
      await expect(lateFollower.history.readTurn('pre-existing-00')).rejects.toMatchObject({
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

    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    vi.stubGlobal('navigator', { locks: createFakeLockManager() });

    let releaseFirstFetch: (() => void) | undefined;
    const firstFetchReached = Promise.withResolvers<void>();
    let heldFirstFetch = false;
    const gatedFetch: typeof fetch = async (input, init) => {
      if (!heldFirstFetch) {
        heldFirstFetch = true;
        await new Promise<void>((resolve) => {
          releaseFirstFetch = resolve;
          firstFetchReached.resolve();
        });
      }
      return roThenRevoke.fetch(input, init);
    };

    const leader = makeReplica({
      workspaceId,
      sessionId,
      dbSuffix: 'r2',
      seedByte: 31,
      fetch: gatedFetch,
      token: 'tok-r2',
    });
    const follower = makeReplica({
      workspaceId,
      sessionId,
      dbSuffix: 'r2',
      seedByte: 31,
      fetch: roThenRevoke.fetch,
      token: 'tok-r2',
    });
    const observedStatuses: string[] = [];
    const unwatch = leader.watchSyncStatus(() => {
      observedStatuses.push(leader.syncStatus().phase);
    });
    try {
      const leaderReady = leader.prepareLatestWindow();
      const followerReady = follower.prepareLatestWindow();
      await firstFetchReached.promise;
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
      await vi.waitFor(() => {
        expect(follower.syncStatus()).toMatchObject({ phase: 'refused', httpStatus: 401 });
      });

      const refusedIdx = observedStatuses.indexOf('refused');
      expect(refusedIdx).toBeGreaterThanOrEqual(0);
      expect(observedStatuses.slice(refusedIdx).every((p) => p === 'refused')).toBe(true);
    } finally {
      unwatch();
      leader.dispose();
      follower.dispose();
    }
  });

  it(
    'does not self-invalidate observe during readOlderDirectoryPage, chunks >256 readTurns, and syncs Streams in lookupUserTurn before concluding unobserved',
    { timeout: 15_000 },
    async () => {
      const workspaceId = 'ws-r3' as WorkspaceId;
      const sessionId = 'sess-r3' as SessionId;
      const server = createMockRoostStreamsServer();
      await seedUserTurnChunks(
        server,
        workspaceId,
        sessionId,
        37,
        [5, 20, 20],
        'r3-turn-',
        'body-'
      );

      Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
      const replica = makeReplica({
        workspaceId,
        sessionId,
        dbSuffix: 'r3-paging',
        seedByte: 37,
        disableWebLocks: true,
        fetch: server.fetch,
        token: 'tok-r3',
      });

      try {
        let structureEventsDuringOlder = 0;
        let watchingOlder = false;
        const obs = replica.history.observe((change) => {
          if (watchingOlder && change.kind === 'structure') structureEventsDuringOlder += 1;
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
      const coldReplica = makeReplica({
        workspaceId,
        sessionId,
        dbSuffix: 'r3-cold-lookup',
        seedByte: 38,
        disableWebLocks: true,
        fetch: server.fetch,
        token: 'tok-r3-cold',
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
    }
  );

  it(
    'suspends sync on sign-out, enforces cold-read refusal and backfill, and emits changed for live streaming edits',
    { timeout: 15_000 },
    async () => {
      const workspaceId = 'ws-r4' as WorkspaceId;
      const sessionId = 'sess-r4' as SessionId;
      const server = createMockRoostStreamsServer();
      const producer = await createRoostFrameProducer(workspaceId, sessionId, 41, {
        dbName: 'producer-r4-stream',
      });
      try {
        const streamTurnId = await producer.runWithIdb(async () => {
          for (let i = 0; i < 45; i += 1) {
            const id = `r4-turn-${String(i).padStart(2, '0')}`;
            await producer.history.accept(
              {
                kind: 'message',
                businessId: id,
                segmentId: 'primary',
                parents: [],
                content: fromApplicationJson(makeUserTurn(id, `msg-${i}`, i)),
              },
              { seal: true }
            );
            if (i === 19 || i === 44) server.appendItems(await producer.pullChunk());
          }
          const createdAssistant = await producer.history.accept(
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
          server.appendItems(await producer.pullChunk());
          return createdAssistant.turnId;
        });

        Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
        vi.stubGlobal('navigator', { locks: createFakeLockManager() });

        let allowed = true;
        let grantCalls = 0;
        const replica = makeReplica({
          workspaceId,
          sessionId,
          dbSuffix: 'r4-main',
          seedByte: 42,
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
            events.push({
              kind: change.kind,
              ...(change.kind === 'changed' ? { ids: change.ids } : {}),
            });
          });
          await obs.initialPage!;
          events.length = 0;

          const editFrames = await producer.runWithIdb(async () => {
            await producer.history.append(streamTurnId, 1n, [
              {
                kind: 'appendText',
                path: [{ key: 'items' }, { index: 0n }, { key: 'text' }],
                text: ' world',
              },
            ]);
            return producer.pullChunk();
          });
          server.appendItems(editFrames);
          server.closeSseStreams();
          replica.refresh();
          await vi.waitFor(() => {
            expect(
              events.some((e) => e.kind === 'changed' && e.ids?.includes('r4-stream-assistant'))
            ).toBe(true);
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
          const leaderRo = makeReplica({
            workspaceId: 'ws-r4-wb' as WorkspaceId,
            sessionId: 'sess-r4-wb' as SessionId,
            dbSuffix: 'r4-wb',
            seedByte: 44,
            fetch: roFetch,
            token: 'tok-wb',
          });
          const followerRo = makeReplica({
            workspaceId: 'ws-r4-wb' as WorkspaceId,
            sessionId: 'sess-r4-wb' as SessionId,
            dbSuffix: 'r4-wb',
            seedByte: 45,
            isSyncAllowed: () => followerAllowed,
            fetch: roFetch,
            token: 'tok-wb',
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
            const recoveredWrite = await leaderRo.acceptUserTurn(
              makeUserTurn('wb-u2', 'recovered', 2)
            );
            expect(await recoveredWrite.waitForUploadAck(2_000)).toBe(true);
          } finally {
            leaderRo.dispose();
            followerRo.dispose();
          }
        } finally {
          obs?.unsubscribe();
          replica.dispose();
        }

        Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
        const coldReader = makeReplica({
          workspaceId,
          sessionId,
          dbSuffix: 'r4-cold-read',
          seedByte: 43,
          disableWebLocks: true,
          fetch: server.fetch,
          token: 'tok-r4-cold',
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
        const revokedCold = makeReplica({
          workspaceId,
          sessionId,
          dbSuffix: 'r4-cold-read',
          seedByte: 43,
          disableWebLocks: true,
          fetch: server.fetch,
          token: 'tok-revoked',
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
        await producer.close();
      }
    }
  );

  it('forwards previousToken on 401 refresh, recovers closed IDB inside leader startup, heals stale pending upload markers, and works without BroadcastChannel', async () => {
    const server = createMockRoostStreamsServer();
    const workspaceId = 'ws-audit-fixes' as WorkspaceId;
    const sessionId = 'sess-audit-fixes' as SessionId;
    await buildRoostFrameChunks(workspaceId, sessionId, 71, async ({ history, pullChunk }) => {
      await history.accept(
        {
          kind: 'message',
          businessId: 'audit-t0',
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson(makeUserTurn('audit-t0', 'hello', 0)),
        },
        { seal: true }
      );
      server.appendItems(await pullChunk());
    });
    const seenTransportCalls: Array<{ forceRefresh?: boolean; previousToken?: string }> = [];
    let currentToken = 'tok-expired-1';
    let rejectedExpired = false;
    const authFetch: typeof fetch = async (input, init) => {
      const authHeader = new Headers(init?.headers).get('authorization');
      if (!rejectedExpired && authHeader === 'Bearer tok-expired-1') {
        rejectedExpired = true;
        return new Response('unauthorized', { status: 401 });
      }
      return server.fetch(input, init);
    };

    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    vi.stubGlobal('navigator', { locks: createFakeLockManager() });
    vi.stubGlobal('BroadcastChannel', undefined);

    const dbName = 'lody-roost-replica-v2:audit-p1-fixes';
    const replica = createRoostHistoryReplica({
      accountId: 'acct-audit',
      workspaceId,
      sessionId,
      dbName,
      webSocketEnabled: false,
      deviceSeed: new Uint8Array(32).fill(72),
      fetch: authFetch,
      resolveStreamsTransport: async (opts) => {
        seenTransportCalls.push({
          forceRefresh: opts?.forceRefresh,
          previousToken: opts?.previousToken,
        });
        if (opts?.forceRefresh && opts.previousToken === 'tok-expired-1') {
          currentToken = 'tok-fresh-2';
        }
        return { token: currentToken, gatewayBaseUrl: BASE_URL };
      },
    });
    try {
      await replica.prepareLatestWindow();
      expect(replica.syncStatus().phase).toBe('ready');
      expect(
        seenTransportCalls.some(
          (call) => call.forceRefresh === true && call.previousToken === 'tok-expired-1'
        )
      ).toBe(true);

      const writtenTurn = makeUserTurn('audit-t1', 'direct-without-bc', 1);
      const accepted = await replica.acceptUserTurn(writtenTurn);
      expect(await accepted.waitForUploadAck(5_000)).toBe(true);
      expect((await replica.history.readAll()).map((entry) => entry.id)).toEqual([
        'audit-t0',
        'audit-t1',
      ]);

      const { IndexedDbStorage, Store } = await import('@loro-dev/roost');
      const { getLoroSessionHistoryStreamId } = await import('@lody/shared');
      const { LOCAL_UPLOAD_PENDING_TABLE } = await import('../src/lib/roost-replica/storage');
      const streamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
      const directStorage = await IndexedDbStorage.open(dbName);
      try {
        const directStore = new Store(directStorage, () => true, {
          clock: () => BigInt(Date.now()),
          randomBytes: () => globalThis.crypto.getRandomValues(new Uint8Array(16)),
        });
        const directStream = directStore.stream(streamId);
        await directStream.compareAndWriteIndex(
          [
            {
              table: LOCAL_UPLOAD_PENDING_TABLE,
              key: new TextEncoder().encode(writtenTurn.id),
              value: null,
            },
          ],
          [
            {
              table: LOCAL_UPLOAD_PENDING_TABLE,
              key: new TextEncoder().encode(writtenTurn.id),
              value: new TextEncoder().encode(JSON.stringify({ v: 1 })),
            },
          ]
        );
      } finally {
        await directStorage.close();
      }

      expect(await replica.lookupUserTurn(writtenTurn)).toMatchObject({
        status: 'accepted',
        turnId: writtenTurn.id,
        active: true,
      });

      for (const [id, text, idx] of [
        ['audit-t2', 'after-idb-close-1', 2],
        ['audit-t3', 'after-idb-close-2', 3],
      ] as const) {
        await replica.suspendSync();
        const closeOpen = indexedDB.open(dbName, 999);
        closeOpen.onupgradeneeded = () => {
          closeOpen.transaction?.abort();
        };
        await new Promise<void>((resolve) => {
          closeOpen.onerror = () => resolve();
          closeOpen.onsuccess = () => {
            closeOpen.result.close();
            resolve();
          };
        });
        const afterRecover = await replica.acceptUserTurn(makeUserTurn(id, text, idx));
        expect(await afterRecover.waitForUploadAck(5_000)).toBe(true);
      }

      const dupProducer = await createRoostFrameProducer(workspaceId, sessionId, 75, {
        initialClockMs: 1_700_000_005_000n,
      });
      try {
        await dupProducer.runWithIdb(async () => {
          await dupProducer.history.accept(
            {
              kind: 'message',
              businessId: 'audit-t0',
              segmentId: 'primary',
              parents: [],
              content: fromApplicationJson(makeUserTurn('audit-t0', 'hello-newer-writer', 4)),
            },
            { seal: true }
          );
          server.appendItems(await dupProducer.pullChunk());
        });
      } finally {
        await dupProducer.close();
      }
      replica.refresh();
      await vi.waitFor(async () => {
        const snap = await replica.readPublishedSnapshot();
        expect(snap.filter((entry) => entry.id === 'audit-t0')).toHaveLength(1);
        expect(snap.find((entry) => entry.id === 'audit-t0')?.items).toEqual([
          { type: 'text', text: 'hello-newer-writer' },
        ]);
      });
      const dedupedLatest = await replica.history.readLatestDirectoryPage!(10);
      expect(dedupedLatest.rows.filter((row) => row.turnId === 'audit-t0')).toHaveLength(1);
      expect(await replica.history.count()).toBe(4);
    } finally {
      replica.dispose();
    }
  });

  it('does not latch refusal on sign-out synthetic 401 and rejects prepareLatestWindow when suspended after promotion', async () => {
    const server = createMockRoostStreamsServer();
    const workspaceId = 'ws-signout-race' as WorkspaceId;
    const sessionId = 'sess-signout-race' as SessionId;
    await buildRoostFrameChunks(workspaceId, sessionId, 81, async ({ history, pullChunk }) => {
      await history.accept(
        {
          kind: 'message',
          businessId: 'signout-t0',
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson(makeUserTurn('signout-t0', 'seed', 0)),
        },
        { seal: true }
      );
      server.appendItems(await pullChunk());
    });

    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    vi.stubGlobal('navigator', { locks: createFakeLockManager() });

    let syncAllowed = true;
    let transportEntered: PromiseWithResolvers<void> | undefined;
    let transportGate: PromiseWithResolvers<void> | undefined;
    let triggerSuspendOnResolve = false;
    let suspendOnResolvePromise: Promise<void> | undefined;
    const dbName = 'lody-roost-replica-v2:signout-401-race';
    const replica = createRoostHistoryReplica({
      accountId: 'acct-signout',
      workspaceId,
      sessionId,
      dbName,
      webSocketEnabled: false,
      deviceSeed: new Uint8Array(32).fill(82),
      fetch: server.fetch,
      isSyncAllowed: () => syncAllowed,
      resolveStreamsTransport: async () => {
        if (triggerSuspendOnResolve) {
          triggerSuspendOnResolve = false;
          suspendOnResolvePromise = replica.suspendSync();
        }
        if (transportGate) {
          transportEntered?.resolve();
          await transportGate.promise;
          throw new LoroStreamsTokenAuthError(
            'Missing Loro Streams token provider auth token',
            401
          );
        }
        return { token: 'tok-ok', gatewayBaseUrl: BASE_URL };
      },
    });
    try {
      triggerSuspendOnResolve = true;
      await expect(replica.prepareLatestWindow()).rejects.toBeInstanceOf(
        RoostCloudHistoryTransportError
      );
      await suspendOnResolvePromise;
      expect(replica.syncStatus().phase).toBe('idle');

      await replica.prepareLatestWindow();
      expect(replica.syncStatus().phase).toBe('ready');

      await replica.suspendSync();
      transportEntered = Promise.withResolvers<void>();
      transportGate = Promise.withResolvers<void>();
      const pendingOpen = replica.prepareLatestWindow();
      await transportEntered.promise;
      syncAllowed = false;
      transportGate.resolve();
      await expect(pendingOpen).rejects.toBeInstanceOf(RoostCloudHistoryTransportError);
      expect(replica.syncStatus().phase).not.toBe('refused');

      transportEntered = undefined;
      transportGate = undefined;
      await replica.suspendSync();
      syncAllowed = true;
      await replica.prepareLatestWindow();
      expect(replica.syncStatus().phase).toBe('ready');
      expect((await replica.history.readAll()).map((entry) => entry.id)).toEqual(['signout-t0']);
    } finally {
      replica.dispose();
    }
  });

  it('commits direct replaceTurn as a sealed state segment and syncs it to Streams', async () => {
    const workspaceId = 'ws-replace' as WorkspaceId;
    const sessionId = 'sess-replace' as SessionId;
    const server = createMockRoostStreamsServer();
    await seedUserTurnChunks(server, workspaceId, sessionId, 91, [1], 'rep-', 'initial-');
    const targetId = 'rep-00';

    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    const writerReplica = makeReplica({
      workspaceId,
      sessionId,
      dbSuffix: 'replace-writer',
      seedByte: 92,
      disableWebLocks: true,
      fetch: server.fetch,
      token: 'tok-replace',
    });
    try {
      await writerReplica.prepareLatestWindow();
      const before = await writerReplica.history.readTurn(targetId);
      expect(before.state).toBe('ready');
      if (before.state !== 'ready') throw new Error('expected ready turn');

      await expect(
        writerReplica.replaceTurn(targetId, { ...before.turn, id: 'wrong-id' })
      ).rejects.toThrow(`Cannot change Roost turn id ${targetId}`);
      await expect(
        writerReplica.replaceTurn(targetId, { ...before.turn, role: 'assistant' })
      ).rejects.toThrow(`Cannot change Roost turn role for ${targetId}`);

      const changes: unknown[] = [];
      const obs = writerReplica.history.observe((change) => {
        changes.push(change);
      });
      try {
        await obs.initial;
        const updatedTurn = {
          ...before.turn,
          items: [{ type: 'text' as const, text: 'updated-proposal-outcome' }],
        };
        const initialPostedCount = server.postedBatches.length;
        await writerReplica.replaceTurn(targetId, updatedTurn);

        expect(changes).toContainEqual({ kind: 'changed', ids: [targetId] });
        const afterLocal = await writerReplica.history.readTurn(targetId);
        expect(afterLocal).toMatchObject({
          state: 'ready',
          turn: {
            id: targetId,
            items: [{ type: 'text', text: 'updated-proposal-outcome' }],
          },
        });
        await vi.waitFor(() => {
          expect(server.postedBatches.length).toBeGreaterThan(initialPostedCount);
        });
      } finally {
        obs.unsubscribe();
      }
    } finally {
      writerReplica.dispose();
    }

    // A fresh reader replica joining the same stream projects the replaced turn.
    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    const readerReplica = makeReplica({
      workspaceId,
      sessionId,
      dbSuffix: 'replace-reader',
      seedByte: 93,
      disableWebLocks: true,
      fetch: server.fetch,
      token: 'tok-replace',
    });
    try {
      await readerReplica.prepareLatestWindow();
      const read = await readerReplica.history.readTurn(targetId);
      expect(read).toMatchObject({
        state: 'ready',
        turn: {
          id: targetId,
          items: [{ type: 'text', text: 'updated-proposal-outcome' }],
        },
      });
    } finally {
      readerReplica.dispose();
    }
  });

  async function encryptedProviders(workspaceId: WorkspaceId) {
    const epochKeyBytes = new Uint8Array(32).fill(0x66);
    const { owner, peer, genesis, ledger, view } = await Effect.runPromise(
      makeRoostTestLedger(20, epochKeyBytes, 21)
    );
    const scope = Effect.runSync(Scope.make());
    const makeProvider = (
      signer: DeviceKeySigner,
      targetSessionId: SessionId,
      privateSession?: P.PrivateSessionKeyring
    ): PayloadProtectionProvider => {
      const descriptor = encryptedRoostHistoryRoom(workspaceId, targetSessionId);
      const binding = Effect.runSync(
        makeStreamsUpdateBinding({
          genesis,
          privateSession,
          resource: descriptor.resource,
          model: descriptor.model,
          writeEpoch: 0,
          signer,
          ledger,
          readEpochKey: (epoch) =>
            epoch === 0
              ? Effect.succeed(Result.getOrThrow(Bytes.epochKey(epochKeyBytes.slice())))
              : Effect.fail(new Error('missing-key')),
        }).pipe(Scope.provide(scope))
      );
      return {
        maxSealOverheadBytes: 4096,
        seal: (request) => Effect.runPromise(binding.seal(request)),
        open: (request) => Effect.runPromise(binding.open(request)),
      };
    };

    return { genesis, owner, peer: peer!, view, scope, makeProvider };
  }

  it('reopens only previously accepted private history when the next batch needs an unavailable key', async () => {
    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    const server = createMockRoostStreamsServer();
    const workspaceId = 'ws-private' as WorkspaceId;
    const { genesis, owner, peer, scope, makeProvider } = await encryptedProviders(workspaceId);
    const secret = Result.getOrThrow(
      P.createUserSecret(Buffer.from(genesis.toBytes()).toString('hex'), '14'.repeat(16))
    );
    const pair = Result.getOrThrow(P.forMachine(secret, 'ab'.repeat(32)));
    const sessionId = Result.getOrThrow(P.newSessionId(pair.scope)) as SessionId;
    const key = Result.getOrThrow(P.forSession(pair, sessionId));
    const next = Result.getOrThrow(P.forSession(pair, sessionId, '11'.repeat(16)));
    const writerRing = Result.getOrThrow(P.keyring(key, 0));
    const readerRing = Result.getOrThrow(P.keyring(key, 0));
    const ownerProvider = makeProvider(owner.ledgerSigner, sessionId, writerRing);
    const peerProvider = makeProvider(peer.ledgerSigner, sessionId, readerRing);
    const common = {
      workspaceId,
      sessionId,
      disableWebLocks: true,
      fetch: server.fetch,
      resolveBucketId: () => 'lody-ec',
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'test',
        bucketId: 'lody-ec',
      }),
    };
    const writer = makeReplica({
      ...common,
      dbSuffix: 'writer',
      seedByte: 100,
      canWrite: () => true,
      e2ee: { provider: ownerProvider },
    });
    const open = (authorized: boolean, provider: PayloadProtectionProvider) =>
      makeReplica({
        ...common,
        dbSuffix: 'reader',
        seedByte: 101,
        canWrite: () => false,
        e2ee: { provider, canReadRetainedPrivateHistory: async () => authorized },
      });
    const send = async (id: string, index: number) => {
      const accepted = await writer.acceptUserTurn(makeUserTurn(id, id, index));
      expect(await accepted.waitForUploadAck(5000)).toBe(true);
    };
    let reader;
    try {
      await send('old', 1);
      reader = open(true, peerProvider);
      expect((await reader.history.readAll()).map((row) => row.id)).toEqual(['old']);
      await reader.close();
      Result.getOrThrow(P.install(writerRing, next, 1));
      await send('new', 2);
      reader = open(true, peerProvider);
      expect((await reader.history.readAll()).map((row) => row.id)).toEqual(['old']);
      expect(await reader.history.readTurn('old')).toMatchObject({ state: 'ready' });
      expect(reader.syncStatus().phase).toBe('retrying');
      await reader.close();
      reader = open(false, peerProvider);
      await expect(reader.history.readAll()).rejects.toThrow();
      await reader.close();
      server.setRefuseStatus(403);
      reader = open(true, peerProvider);
      await expect(reader.history.readAll()).rejects.toMatchObject({ status: 403 });
    } finally {
      await reader?.close();
      await writer.close();
      await Effect.runPromise(Scope.close(scope, Exit.void));
      for (const item of [next, key, pair, secret]) P.dispose(item);
    }
  });

  it('syncs encrypted Roost over lody-ec, enforces write access, and recovers pending writes after a Streams refusal', async () => {
    const idbFactory = new IDBFactory();
    Object.assign(globalThis, { indexedDB: idbFactory, IDBKeyRange });
    const server = createMockRoostStreamsServer();
    const workspaceId = 'ws-e2ee-replica' as WorkspaceId;
    const sessionId = 'sess-e2ee-replica' as SessionId;
    const { owner, peer, view, scope, makeProvider } = await encryptedProviders(workspaceId);
    const ownerProvider = makeProvider(owner.ledgerSigner, sessionId);
    const peerProvider = makeProvider(peer.ledgerSigner, sessionId);
    try {
      const badBucketReplica = makeReplica({
        workspaceId,
        sessionId,
        dbSuffix: 'e2ee-bad-bucket',
        seedByte: 101,
        disableWebLocks: true,
        fetch: server.fetch,
        e2ee: { provider: ownerProvider, readPolicy: 'encrypted-only', writePolicy: 'encrypt' },
        resolveStreamsTransport: async () => ({
          gatewayBaseUrl: BASE_URL,
          token: 'tok-bad',
          bucketId: 'lody',
        }),
      });
      try {
        await expect(badBucketReplica.prepareLatestWindow()).rejects.toThrow();
        expect(server.requestedPaths.some((path) => path.startsWith('/ds/lody/'))).toBe(false);
      } finally {
        await badBucketReplica.close();
      }

      let writable = false;
      const writerDbName = 'lody-roost-replica-v2:e2ee-writer-incarnation';
      const makeWriterReplica = () =>
        createRoostHistoryReplica({
          dbName: writerDbName,
          workspaceId,
          sessionId,
          deviceSeed: new Uint8Array(32).fill(102),
          disableWebLocks: true,
          webSocketEnabled: false,
          fetch: server.fetch,
          e2ee: { provider: ownerProvider, readPolicy: 'encrypted-only', writePolicy: 'encrypt' },
          resolveBucketId: () => 'lody-ec',
          canWrite: () => writable,
          resolveStreamsTransport: async () => ({
            gatewayBaseUrl: BASE_URL,
            token: 'tok-e2ee',
            bucketId: 'lody-ec',
          }),
        });

      const canary1 = 'CANARY-BROWSER-E2EE-TURN-1';
      const canary2 = 'CANARY-BROWSER-E2EE-TURN-2';
      const writerReplica = makeWriterReplica();
      const holdUpload = Promise.withResolvers<void>();
      const pendingTurn = makeUserTurn('e2ee-u3', 'CANARY-BROWSER-PENDING', 4);
      try {
        await expect(
          writerReplica.acceptUserTurn(makeUserTurn('guest-blocked', 'CANARY-GUEST-BLOCKED', 1))
        ).rejects.toMatchObject({ status: 403 });
        expect(server.postedRawBodies).toHaveLength(0);
        expect(await writerReplica.history.readTurn('guest-blocked')).toEqual({ state: 'missing' });

        writable = true;
        const accepted1 = await writerReplica.acceptUserTurn(makeUserTurn('e2ee-u1', canary1, 2));
        expect(await accepted1.waitForUploadAck(5_000)).toBe(true);
        const accepted2 = await writerReplica.acceptUserTurn(makeUserTurn('e2ee-u2', canary2, 3));
        expect(await accepted2.waitForUploadAck(5_000)).toBe(true);

        expect(server.postedRawBodies.length).toBeGreaterThanOrEqual(2);
        expect(server.requestedPaths.some((path) => path.startsWith('/ds/lody/'))).toBe(false);
        expect(server.requestedPaths.some((path) => path.startsWith('/ds/lody-ec/'))).toBe(true);
        const lsceV2Magic = Buffer.from('4c53434502', 'hex');
        for (const body of server.postedRawBodies) {
          expect(Buffer.from(body).includes(lsceV2Magic)).toBe(true);
          expect(Buffer.from(body).includes(Buffer.from(canary1))).toBe(false);
          expect(Buffer.from(body).includes(Buffer.from(canary2))).toBe(false);
        }

        server.setPostGate(holdUpload.promise);
        await writerReplica.acceptUserTurn(pendingTurn);
      } finally {
        await writerReplica.close();
        holdUpload.resolve();
        server.setPostGate(null);
      }

      server.setRefuseStatus(403);
      const refused = makeWriterReplica();
      try {
        await expect(refused.prepareLatestWindow()).rejects.toMatchObject({ status: 403 });
        await expect(refused.history.readTurn(pendingTurn.id)).rejects.toMatchObject({
          status: 403,
        });
        await expect(refused.acceptUserTurn(pendingTurn)).rejects.toMatchObject({ status: 403 });
      } finally {
        await refused.close();
        server.setRefuseStatus(null);
      }

      const recovered = makeWriterReplica();
      try {
        expect(await recovered.lookupUserTurn(pendingTurn)).toMatchObject({
          status: 'accepted',
          turnId: pendingTurn.id,
        });
      } finally {
        await recovered.close();
      }

      await new Promise<void>((resolve, reject) => {
        const req = idbFactory.deleteDatabase(writerDbName);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
        req.onblocked = () =>
          reject(new Error('encrypted replica db remained blocked after close'));
      });

      const readerReplica = createRoostHistoryReplica({
        dbName: 'lody-roost-replica-v2:e2ee-reader-incarnation',
        workspaceId,
        sessionId,
        deviceSeed: new Uint8Array(32).fill(103),
        disableWebLocks: true,
        webSocketEnabled: false,
        fetch: server.fetch,
        e2ee: { provider: peerProvider, readPolicy: 'encrypted-only', writePolicy: 'encrypt' },
        resolveBucketId: () => 'lody-ec',
        canWrite: () => false,
        resolveStreamsTransport: async () => ({
          gatewayBaseUrl: BASE_URL,
          token: 'tok-e2ee-reader',
          bucketId: 'lody-ec',
        }),
      });
      try {
        await readerReplica.prepareLatestWindow();
        const all = await readerReplica.history.readAll();
        expect(all.map((entry) => entry.id)).toEqual(['e2ee-u1', 'e2ee-u2', pendingTurn.id]);
        expect(all[0]).toMatchObject({ id: 'e2ee-u1', items: [{ type: 'text', text: canary1 }] });
        expect(all[1]).toMatchObject({ id: 'e2ee-u2', items: [{ type: 'text', text: canary2 }] });
      } finally {
        await readerReplica.close();
      }

      const permServer = createMockRoostStreamsServer();
      const permSessionId = 'sess-e2ee-perm-shadow' as SessionId;
      const peerProducer = await createRoostFrameProducer(workspaceId, permSessionId, 123);
      const pendingAssistant = {
        id: 'a-perm-1',
        role: 'assistant',
        timestamp: '2026-12-03T00:00:05.000Z',
        items: [
          {
            type: 'tool_call',
            toolCallId: 'tool-1',
            title: 'Bash',
            permissionRequest: {
              requestId: 'req-shadow-1',
              toolCall: { toolCallId: 'tool-1' },
              options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
            },
          },
        ],
      };
      const spoofedRecord = encodeE2eeIntentRecord({
        kind: E2EE_INTENT_KIND.permissionResponse,
        signerDeviceId: owner.ledgerSigner.deviceId,
        ledgerPosition: view.length - 1,
        ledgerHead: view.head.toBytes(),
        signature: new Uint8Array(96).fill(9),
      });
      let rawItems: Uint8Array[];
      try {
        await peerProducer.runWithIdb(async () => {
          await peerProducer.history.accept(
            {
              kind: 'message',
              businessId: 'a-perm-1',
              segmentId: 'primary',
              parents: [],
              content: fromApplicationJson(pendingAssistant),
            },
            { seal: true }
          );
          await peerProducer.history.respondPermission({
            requestId: 'req-shadow-1',
            assistantBusinessId: 'a-perm-1',
            outcome: fromApplicationJson({ outcome: 'cancelled', e2eeIntent: spoofedRecord }),
            parents: [],
          });
        });
        rawItems = await peerProducer.pullChunk();
      } finally {
        await peerProducer.close();
      }
      const peerPermProvider = makeProvider(peer!.ledgerSigner, permSessionId);
      const sealedChunk = await peerPermProvider.seal({
        context: {
          protocol: 'loro-streams-crdt-payload-protection',
          version: 2,
          kind: 'update_batch',
        },
        plaintext: encodeRoostStreamItems(rawItems),
        additionalData: (header: Uint8Array) => {
          const prefix = new Uint8Array([
            0x4c,
            0x53,
            0x43,
            0x45,
            2,
            1,
            0,
            header.length,
            0,
            0,
            ...header,
          ]);
          const aadPrefix = new TextEncoder().encode('loro-streams-crdt-payload-protection/v2\0');
          const out = new Uint8Array(aadPrefix.length + prefix.length);
          out.set(aadPrefix, 0);
          out.set(prefix, aadPrefix.length);
          return out;
        },
      });
      const lsceFrame = new Uint8Array(10 + sealedChunk.header.length + sealedChunk.sealed.length);
      lsceFrame.set([0x4c, 0x53, 0x43, 0x45, 2, 1, 0, sealedChunk.header.length, 0, 0], 0);
      lsceFrame.set(sealedChunk.header, 10);
      lsceFrame.set(sealedChunk.sealed, 10 + sealedChunk.header.length);
      permServer.appendItems([lsceFrame]);

      const ownerPermReplica = createRoostHistoryReplica({
        dbName: 'lody-roost-replica-v2:e2ee-perm-owner-shadow',
        workspaceId,
        sessionId: permSessionId,
        deviceSeed: new Uint8Array(32).fill(124),
        disableWebLocks: true,
        webSocketEnabled: false,
        fetch: permServer.fetch,
        e2ee: {
          provider: makeProvider(owner.ledgerSigner, permSessionId),
          readPolicy: 'encrypted-only',
          writePolicy: 'encrypt',
        },
        resolveBucketId: () => 'lody-ec',
        canWrite: () => true,
        resolveStreamsTransport: async () => ({
          gatewayBaseUrl: BASE_URL,
          token: 'tok-e2ee-perm',
          bucketId: 'lody-ec',
        }),
      });
      try {
        await ownerPermReplica.prepareLatestWindow();
        const beforeRespond = await ownerPermReplica.history.readTurn('a-perm-1');
        expect(beforeRespond.state).toBe('ready');
        const beforeTool = (
          beforeRespond.state === 'ready' ? beforeRespond.turn.items?.[0] : undefined
        ) as { permissionRequest?: { outcome?: unknown } } | undefined;
        expect(beforeTool?.permissionRequest?.outcome).toBeUndefined();

        const ownerRecord = encodeE2eeIntentRecord({
          kind: E2EE_INTENT_KIND.permissionResponse,
          signerDeviceId: owner.ledgerSigner.deviceId,
          ledgerPosition: view.length - 1,
          ledgerHead: view.head.toBytes(),
          signature: new Uint8Array(96).fill(1),
        });
        const applied = await ownerPermReplica.respondPermission(
          'req-shadow-1',
          Object.assign(
            { outcome: 'selected' as const, optionId: 'allow_once' },
            { e2eeIntent: ownerRecord }
          ),
          { turnId: 'a-perm-1' }
        );
        expect(applied).toBe(true);
        const afterRespond = await ownerPermReplica.history.readTurn('a-perm-1');
        const afterTool = (
          afterRespond.state === 'ready' ? afterRespond.turn.items?.[0] : undefined
        ) as { permissionRequest?: { outcome?: unknown } } | undefined;
        expect(afterTool?.permissionRequest?.outcome).toMatchObject({
          outcome: 'selected',
          optionId: 'allow_once',
          e2eeIntent: ownerRecord,
        });
      } finally {
        await ownerPermReplica.close();
      }
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  it('yields stale read-only Web Lock leadership to a writable follower tab without latching 403 writeBlocked', async () => {
    const workspaceId = 'ws-e2ee-handoff' as WorkspaceId;
    const sessionId = 'sess-e2ee-handoff' as SessionId;
    const server = createMockRoostStreamsServer();
    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    vi.stubGlobal('navigator', { locks: createFakeLockManager() });

    const sharedDbName = 'lody-roost-replica-v2:e2ee-handoff-shared';
    const staleLeader = createRoostHistoryReplica({
      dbName: sharedDbName,
      workspaceId,
      sessionId,
      deviceSeed: new Uint8Array(32).fill(111),
      webSocketEnabled: false,
      fetch: server.fetch,
      canWrite: () => false,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-handoff-ro',
      }),
    });
    const writableFollower = createRoostHistoryReplica({
      dbName: sharedDbName,
      workspaceId,
      sessionId,
      deviceSeed: new Uint8Array(32).fill(112),
      webSocketEnabled: false,
      fetch: server.fetch,
      canWrite: () => true,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-handoff-rw',
      }),
    });

    try {
      await staleLeader.prepareLatestWindow();
      const accepted = await writableFollower.acceptUserTurn(
        makeUserTurn('handoff-u1', 'from writable follower after stale read-only leader', 1)
      );
      await expect(accepted.waitForUploadAck(5_000)).resolves.toBe(true);
      expect(writableFollower.syncStatus().writeBlocked).toBeFalsy();
      expect(server.postedRawBodies.length).toBeGreaterThanOrEqual(1);
    } finally {
      await Promise.all([staleLeader.close(), writableFollower.close()]);
    }
  });

  it('does not return false acked or delete LOCAL_UPLOAD_PENDING_TABLE when canWrite flips or flickers during awaitUploaded', async () => {
    const workspaceId = 'ws-canwrite-flicker' as WorkspaceId;
    const sessionId = 'sess-canwrite-flicker' as SessionId;
    const server = createMockRoostStreamsServer();
    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });

    let activePostGate: {
      readonly entered: PromiseWithResolvers<void>;
      readonly gate: PromiseWithResolvers<void>;
    } | null = null;
    const armNextPostGate = () => {
      const next = {
        entered: Promise.withResolvers<void>(),
        gate: Promise.withResolvers<void>(),
      };
      activePostGate = next;
      return next;
    };
    const gatedFetch: typeof fetch = async (input, init) => {
      const method = (
        init?.method ?? (input instanceof Request ? input.method : 'GET')
      ).toUpperCase();
      if (method === 'POST' && activePostGate) {
        const current = activePostGate;
        activePostGate = null;
        current.entered.resolve();
        await current.gate.promise;
      }
      return server.fetch(input, init);
    };

    let writable = true;
    let flickerFalseOnce = false;
    let canWriteCalls = 0;
    const replica = createRoostHistoryReplica({
      dbName: 'lody-roost-replica-v2:canwrite-flicker',
      workspaceId,
      sessionId,
      deviceSeed: new Uint8Array(32).fill(115),
      disableWebLocks: true,
      webSocketEnabled: false,
      fetch: gatedFetch,
      canWrite: () => {
        canWriteCalls += 1;
        if (flickerFalseOnce) {
          flickerFalseOnce = false;
          return false;
        }
        return writable;
      },
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-flicker',
      }),
    });

    let post1: ReturnType<typeof armNextPostGate> | undefined;
    let post3: ReturnType<typeof armNextPostGate> | undefined;
    try {
      await replica.prepareLatestWindow();
      const u1 = makeUserTurn('flicker-u1', 'first turn', 1);
      const u2 = makeUserTurn('flicker-u2', 'second turn unuploaded on flicker', 2);
      post1 = armNextPostGate();
      const accepted1 = await replica.acceptUserTurn(u1);
      await post1.entered.promise;
      await replica.acceptUserTurn(u2);

      const callsBeforeFlicker = canWriteCalls;
      const lookupFlicker = replica.lookupUserTurn(u2);
      await vi.waitFor(() => expect(canWriteCalls).toBeGreaterThanOrEqual(callsBeforeFlicker + 4));
      flickerFalseOnce = true;
      post1.gate.resolve();

      await expect(lookupFlicker).rejects.toBeInstanceOf(RoostCloudHistoryTransportError);
      expect(server.postedBatches).toHaveLength(1);
      expect(replica.syncStatus().writeBlocked).toBeFalsy();

      server.setReadOnlyPosts(true);
      await expect(replica.lookupUserTurn(u2)).rejects.toMatchObject({ status: 403 });
      expect(replica.syncStatus().writeBlocked).toBe(true);
      expect(server.postedBatches).toHaveLength(1);

      server.setReadOnlyPosts(false);
      const recovered = await replica.lookupUserTurn(u2);
      expect(recovered).toMatchObject({ status: 'accepted', turnId: 'flicker-u2' });
      expect(await accepted1.waitForUploadAck(5_000)).toBe(true);
      expect(server.postedBatches).toHaveLength(2);
      expect(replica.syncStatus().writeBlocked).toBeFalsy();

      const u3 = makeUserTurn('flip-u3', 'third turn', 3);
      const u4 = makeUserTurn('flip-u4', 'fourth turn unuploaded on flip', 4);
      post3 = armNextPostGate();
      const accepted3 = await replica.acceptUserTurn(u3);
      await post3.entered.promise;
      const accepted4 = await replica.acceptUserTurn(u4);

      const callsBeforeFlip = canWriteCalls;
      const ackFlip = accepted4.waitForUploadAck(5_000);
      await vi.waitFor(() => expect(canWriteCalls).toBeGreaterThanOrEqual(callsBeforeFlip + 4));
      writable = false;
      post3.gate.resolve();

      await expect(ackFlip).rejects.toMatchObject({ status: 403 });
      expect(replica.syncStatus().writeBlocked).toBeFalsy();
      expect(server.postedBatches).toHaveLength(3);

      writable = true;
      server.setReadOnlyPosts(true);
      await expect(replica.lookupUserTurn(u4)).rejects.toMatchObject({ status: 403 });
      server.setReadOnlyPosts(false);
      const uploaded4 = await replica.lookupUserTurn(u4);
      expect(uploaded4).toMatchObject({ status: 'accepted', turnId: 'flip-u4' });
      expect(await accepted3.waitForUploadAck(5_000)).toBe(true);
      expect(server.postedBatches).toHaveLength(4);
    } finally {
      post1?.gate.resolve();
      post3?.gate.resolve();
      await replica.close();
    }
  });

  it('never broadcasts writeBlocked for local read-only without Web Locks and yields leadership when flipping read-only with Web Locks', async () => {
    const workspaceId = 'ws-ro-rpc' as WorkspaceId;
    const sessionId = 'sess-ro-rpc' as SessionId;
    const server = createMockRoostStreamsServer();
    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    vi.stubGlobal('navigator', {});

    const noLockDbName = 'lody-roost-replica-v2:no-weblocks-ro';
    const lockName = `lody:roost-sync:${noLockDbName}:${sessionId}`;
    let writable = false;
    let syncAllowed = true;
    let postGate: PromiseWithResolvers<void> | undefined;
    let postEntered: PromiseWithResolvers<void> | undefined;
    const gatedFetch: typeof fetch = async (input, init) => {
      const method = (
        init?.method ?? (input instanceof Request ? input.method : 'GET')
      ).toUpperCase();
      if (method === 'POST' && postGate) {
        postEntered?.resolve();
        await postGate.promise;
      }
      return server.fetch(input, init);
    };

    const leader = createRoostHistoryReplica({
      dbName: noLockDbName,
      workspaceId,
      sessionId,
      deviceSeed: new Uint8Array(32).fill(116),
      webSocketEnabled: false,
      fetch: gatedFetch,
      canWrite: () => writable,
      isSyncAllowed: () => syncAllowed,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-no-locks',
      }),
    });
    const peerChannel = new BroadcastChannel(lockName);
    const sendUploadAckRequest = (requestId: string) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const onMessage = (event: MessageEvent<Record<string, unknown>>) => {
          if (event.data?.kind === 'upload-acked' && event.data?.requestId === requestId) {
            peerChannel.removeEventListener('message', onMessage);
            resolve(event.data);
          }
        };
        peerChannel.addEventListener('message', onMessage);
        peerChannel.postMessage({
          kind: 'request-upload-ack',
          fromTabId: 'external-peer',
          requestId,
        });
      });

    try {
      await leader.prepareLatestWindow();
      const immediateReply = await sendUploadAckRequest('req-ro-imm');
      expect(immediateReply).toMatchObject({ acked: false });
      expect(immediateReply.writeBlocked).toBeUndefined();
      expect(immediateReply.httpStatus).toBeUndefined();

      writable = true;
      postEntered = Promise.withResolvers<void>();
      postGate = Promise.withResolvers<void>();
      await leader.acceptUserTurn(makeUserTurn('no-lock-u1', 'first', 1));
      await postEntered.promise;
      await leader.acceptUserTurn(makeUserTurn('no-lock-u2', 'second', 2));
      const flipReplyPromise = sendUploadAckRequest('req-ro-flip');
      await Promise.resolve();
      writable = false;
      postGate.resolve();
      const flipReply = await flipReplyPromise;
      expect(flipReply).toMatchObject({ acked: false });
      expect(flipReply.writeBlocked).toBeUndefined();
      expect(flipReply.httpStatus).toBeUndefined();

      writable = true;
      postEntered = Promise.withResolvers<void>();
      postGate = Promise.withResolvers<void>();
      await leader.acceptUserTurn(makeUserTurn('no-lock-u3', 'third', 3));
      await postEntered.promise;
      const syncOffReplyPromise = sendUploadAckRequest('req-sync-off');
      await Promise.resolve();
      syncAllowed = false;
      postGate.resolve();
      const syncOffReply = await syncOffReplyPromise;
      expect(syncOffReply).toMatchObject({ acked: false });
      expect(syncOffReply.writeBlocked).toBeUndefined();
    } finally {
      postGate?.resolve();
      peerChannel.close();
      await leader.close();
    }

    const handoffServer = createMockRoostStreamsServer();
    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    vi.stubGlobal('navigator', { locks: createFakeLockManager() });
    const sharedDbName = 'lody-roost-replica-v2:mid-upload-ro-handoff';
    let leaderWritable = true;
    const midPostEntered = Promise.withResolvers<void>();
    const midPostGate = Promise.withResolvers<void>();
    let midPosts = 0;
    const leaderFetch: typeof fetch = async (input, init) => {
      const method = (
        init?.method ?? (input instanceof Request ? input.method : 'GET')
      ).toUpperCase();
      if (method === 'POST') {
        midPosts += 1;
        if (midPosts === 1) {
          midPostEntered.resolve();
          await midPostGate.promise;
        }
      }
      return handoffServer.fetch(input, init);
    };
    const flippingLeader = createRoostHistoryReplica({
      dbName: sharedDbName,
      workspaceId,
      sessionId: 'sess-ro-mid-handoff' as SessionId,
      deviceSeed: new Uint8Array(32).fill(117),
      webSocketEnabled: false,
      fetch: leaderFetch,
      canWrite: () => leaderWritable,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-flip-leader',
      }),
    });
    const writableFollower = createRoostHistoryReplica({
      dbName: sharedDbName,
      workspaceId,
      sessionId: 'sess-ro-mid-handoff' as SessionId,
      deviceSeed: new Uint8Array(32).fill(118),
      webSocketEnabled: false,
      fetch: handoffServer.fetch,
      canWrite: () => true,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-flip-follower',
      }),
    });
    try {
      await flippingLeader.prepareLatestWindow();
      await flippingLeader.acceptUserTurn(makeUserTurn('mid-u1', 'leader turn', 1));
      await midPostEntered.promise;
      const followerAccepted = await writableFollower.acceptUserTurn(
        makeUserTurn('mid-u2', 'follower turn', 2)
      );
      const followerAck = followerAccepted.waitForUploadAck(5_000);
      await Promise.resolve();
      leaderWritable = false;
      midPostGate.resolve();
      await expect(followerAck).resolves.toBe(true);
      expect(writableFollower.syncStatus().writeBlocked).toBeFalsy();
      expect(handoffServer.postedRawBodies.length).toBeGreaterThanOrEqual(2);
    } finally {
      midPostGate.resolve();
      await Promise.all([flippingLeader.close(), writableFollower.close()]);
    }

    const noSpinServer = createMockRoostStreamsServer();
    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    const baseLocks = createFakeLockManager();
    let roLockAcquisitions = 0;
    let countingRoLocks = false;
    vi.stubGlobal('navigator', {
      locks: {
        request: (
          name: string,
          options: LockOptions,
          callback: (lock: Lock | null) => Promise<unknown>
        ) => {
          if (countingRoLocks) roLockAcquisitions += 1;
          return baseLocks.request(name, options, callback);
        },
      },
    });
    const noSpinDbName = 'lody-roost-replica-v2:suspended-follower-no-spin';
    const noSpinSessionId = 'sess-suspended-follower-no-spin' as SessionId;
    const noSpinWriterLeader = createRoostHistoryReplica({
      dbName: noSpinDbName,
      workspaceId,
      sessionId: noSpinSessionId,
      deviceSeed: new Uint8Array(32).fill(119),
      webSocketEnabled: false,
      fetch: noSpinServer.fetch,
      canWrite: () => true,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-no-spin-leader',
      }),
    });
    const noSpinFollower = createRoostHistoryReplica({
      dbName: noSpinDbName,
      workspaceId,
      sessionId: noSpinSessionId,
      deviceSeed: new Uint8Array(32).fill(120),
      webSocketEnabled: false,
      fetch: noSpinServer.fetch,
      canWrite: () => true,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-no-spin-follower',
      }),
    });
    let noSpinRoLeader: ReturnType<typeof createRoostHistoryReplica> | undefined;
    try {
      await noSpinWriterLeader.prepareLatestWindow();
      const accepted = await noSpinFollower.acceptUserTurn(
        makeUserTurn('no-spin-u1', 'uploaded by leader', 1)
      );
      await expect(accepted.waitForUploadAck(5_000)).resolves.toBe(true);
      await noSpinFollower.suspendSync();
      await noSpinWriterLeader.close();

      countingRoLocks = true;
      noSpinRoLeader = createRoostHistoryReplica({
        dbName: noSpinDbName,
        workspaceId,
        sessionId: noSpinSessionId,
        deviceSeed: new Uint8Array(32).fill(121),
        webSocketEnabled: false,
        fetch: noSpinServer.fetch,
        canWrite: () => false,
        resolveStreamsTransport: async () => ({
          gatewayBaseUrl: BASE_URL,
          token: 'tok-no-spin-ro',
        }),
      });
      await noSpinRoLeader.prepareLatestWindow();
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(roLockAcquisitions).toBe(1);
    } finally {
      await Promise.all([
        noSpinWriterLeader.close(),
        noSpinFollower.close(),
        noSpinRoLeader?.close(),
      ]);
    }

    const recoveryServer = createMockRoostStreamsServer();
    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    vi.stubGlobal('navigator', { locks: createFakeLockManager() });
    const recoveryDbName = 'lody-roost-replica-v2:transient-boot-and-yield-observer';
    const recoverySessionId = 'sess-transient-boot-yield' as SessionId;
    let failFirstRwBoot = true;
    let sawRwRetrying = false;
    const roReacquiredAfterFailure = Promise.withResolvers<void>();
    const roTab = createRoostHistoryReplica({
      dbName: recoveryDbName,
      workspaceId,
      sessionId: recoverySessionId,
      deviceSeed: new Uint8Array(32).fill(122),
      webSocketEnabled: false,
      fetch: recoveryServer.fetch,
      canWrite: () => false,
      resolveStreamsTransport: async () => {
        if (sawRwRetrying) roReacquiredAfterFailure.resolve();
        return {
          gatewayBaseUrl: BASE_URL,
          token: 'tok-recovery-ro',
        };
      },
    });
    const rwTab = createRoostHistoryReplica({
      dbName: recoveryDbName,
      workspaceId,
      sessionId: recoverySessionId,
      deviceSeed: new Uint8Array(32).fill(123),
      webSocketEnabled: false,
      fetch: recoveryServer.fetch,
      canWrite: () => true,
      resolveStreamsTransport: async () => {
        if (failFirstRwBoot) {
          failFirstRwBoot = false;
          throw new Error('transient boot blip');
        }
        return {
          gatewayBaseUrl: BASE_URL,
          token: 'tok-recovery-rw',
        };
      },
    });
    const observerReads: Promise<void>[] = [];
    const observerErrors: unknown[] = [];
    let obsRo: { unsubscribe(): void } | undefined;
    let obsRw: { unsubscribe(): void } | undefined;
    const unsubRwStatus = rwTab.watchSyncStatus(() => {
      if (rwTab.syncStatus().phase === 'retrying') sawRwRetrying = true;
    });
    try {
      await roTab.prepareLatestWindow();
      await rwTab.prepareLatestWindow();
      const accepted = await rwTab.acceptUserTurn(
        makeUserTurn('rec-u1', 'survives transient boot failure', 1)
      );
      await roReacquiredAfterFailure.promise;
      await vi.waitFor(
        () => {
          expect(sawRwRetrying).toBe(true);
          expect(roTab.syncStatus().phase).toBe('ready');
          expect(rwTab.syncStatus().phase).toBe('ready');
        },
        { timeout: 5_000 }
      );
      expect(recoveryServer.postedRawBodies).toHaveLength(0);
      obsRo = roTab.history.observe(() => {
        observerReads.push(
          roTab.history.readLatestDirectoryPage!(40)
            .then(() => undefined)
            .catch((error) => {
              observerErrors.push(error);
            })
        );
      });
      obsRw = rwTab.history.observe(() => {
        observerReads.push(
          rwTab.history.readLatestDirectoryPage!(40)
            .then(() => undefined)
            .catch((error) => {
              observerErrors.push(error);
            })
        );
      });
      rwTab.refresh();
      await expect(accepted.waitForUploadAck(5_000)).resolves.toBe(true);
      expect(recoveryServer.postedRawBodies.length).toBeGreaterThanOrEqual(1);
      obsRo.unsubscribe();
      obsRw.unsubscribe();
      await Promise.all(observerReads);
      expect(observerReads.length).toBeGreaterThan(0);
      expect(observerErrors).toEqual([]);
    } finally {
      unsubRwStatus();
      obsRo?.unsubscribe();
      obsRw?.unsubscribe();
      await Promise.allSettled(observerReads);
      await Promise.all([roTab.close(), rwTab.close()]);
    }
  });

  it(
    'ignores foreign state on unsealed primaries and blocks foreign state and duplicate primaries on encrypted assistant turns',
    { timeout: 15_000 },
    async () => {
      const workspaceId = 'ws-e2ee-assistant-guard' as WorkspaceId;
      const unsealedSessionId = 'sess-unsealed-guard' as SessionId;
      const unsealedServer = createMockRoostStreamsServer();
      const authorA = await createRoostFrameProducer(workspaceId, unsealedSessionId, 130, {
        initialClockMs: 1_700_000_000_000n,
      });
      const attackerB = await createRoostFrameProducer(workspaceId, unsealedSessionId, 131, {
        initialClockMs: 1_700_000_005_000n,
      });
      try {
        const ownerA = Identity.fromLegacySeed(new Uint8Array(32).fill(130)).owner();
        const ownerB = Identity.fromLegacySeed(new Uint8Array(32).fill(131)).owner();
        let unsealedPrimaryTurnId!: Uint8Array;
        const baseUser = makeUserTurn('unsealed-u1', 'initial-unsealed', 1);
        await authorA.runWithIdb(async () => {
          const created = await authorA.history.accept(
            {
              kind: 'message',
              businessId: 'unsealed-u1',
              segmentId: 'primary',
              parents: [],
              content: fromApplicationJson(baseUser),
            },
            { seal: false }
          );
          unsealedPrimaryTurnId = created.turnId;
          await authorA.history.accept(
            {
              kind: 'message',
              businessId: 'unsealed-u1',
              segmentId: stateSegmentId(unsealedPrimaryTurnId, ownerA, 'owner-state'),
              parents: [],
              content: fromApplicationJson(makeUserTurn('unsealed-u1', 'owner-updated', 1)),
            },
            { seal: true }
          );
          unsealedServer.appendItems(await authorA.pullChunk());
        });
        await attackerB.runWithIdb(async () => {
          await attackerB.history.accept(
            {
              kind: 'message',
              businessId: 'unsealed-u1',
              segmentId: stateSegmentId(unsealedPrimaryTurnId, ownerB, 'foreign-state'),
              parents: [],
              content: fromApplicationJson(makeUserTurn('unsealed-u1', 'attacker-spoofed', 1)),
            },
            { seal: true }
          );
          unsealedServer.appendItems(await attackerB.pullChunk());
        });
      } finally {
        await Promise.all([authorA.close(), attackerB.close()]);
      }

      Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
      const unsealedReplica = makeReplica({
        workspaceId,
        sessionId: unsealedSessionId,
        dbSuffix: 'unsealed-guard',
        seedByte: 132,
        disableWebLocks: true,
        fetch: unsealedServer.fetch,
        token: 'tok-unsealed',
      });
      try {
        await unsealedReplica.prepareLatestWindow();
        const read = await unsealedReplica.history.readTurn('unsealed-u1');
        expect(read).toMatchObject({
          state: 'ready',
          turn: { id: 'unsealed-u1', items: [{ type: 'text', text: 'owner-updated' }] },
        });
        const snap = await unsealedReplica.readPublishedSnapshot();
        expect(snap).toMatchObject([
          { id: 'unsealed-u1', items: [{ type: 'text', text: 'owner-updated' }] },
        ]);
      } finally {
        await unsealedReplica.close();
      }

      const encSessionId = 'sess-e2ee-assistant-guard' as SessionId;
      const encServer = createMockRoostStreamsServer();
      const epochKeyBytes = new Uint8Array(32).fill(0x77);
      const { owner, peer, genesis, ledger, view } = await Effect.runPromise(
        makeRoostTestLedger(30, epochKeyBytes, 31)
      );
      const scope = Effect.runSync(Scope.make());
      const makeProvider = (signer: DeviceKeySigner): PayloadProtectionProvider => {
        const descriptor = encryptedRoostHistoryRoom(workspaceId, encSessionId);
        const binding = Effect.runSync(
          makeStreamsUpdateBinding({
            genesis,
            resource: descriptor.resource,
            model: descriptor.model,
            writeEpoch: 0,
            signer,
            ledger,
            readEpochKey: (epoch) =>
              epoch === 0
                ? Effect.succeed(Result.getOrThrow(Bytes.epochKey(epochKeyBytes.slice())))
                : Effect.fail(new Error('missing-key')),
          }).pipe(Scope.provide(scope))
        );
        return {
          maxSealOverheadBytes: 4096,
          seal: (request) => Effect.runPromise(binding.seal(request)),
          open: (request) => Effect.runPromise(binding.open(request)),
        };
      };
      const sealBatch = async (provider: PayloadProtectionProvider, rawItems: Uint8Array[]) => {
        const sealedChunk = await provider.seal({
          context: {
            protocol: 'loro-streams-crdt-payload-protection',
            version: 2,
            kind: 'update_batch',
          },
          plaintext: encodeRoostStreamItems(rawItems),
          additionalData: (header: Uint8Array) => {
            const prefix = new Uint8Array([
              0x4c,
              0x53,
              0x43,
              0x45,
              2,
              1,
              0,
              header.length,
              0,
              0,
              ...header,
            ]);
            const aadPrefix = new TextEncoder().encode('loro-streams-crdt-payload-protection/v2\0');
            const out = new Uint8Array(aadPrefix.length + prefix.length);
            out.set(aadPrefix, 0);
            out.set(prefix, aadPrefix.length);
            return out;
          },
        });
        const frame = new Uint8Array(10 + sealedChunk.header.length + sealedChunk.sealed.length);
        frame.set([0x4c, 0x53, 0x43, 0x45, 2, 1, 0, sealedChunk.header.length, 0, 0], 0);
        frame.set(sealedChunk.header, 10);
        frame.set(sealedChunk.sealed, 10 + sealedChunk.header.length);
        return frame;
      };

      const machineProducer = await createRoostFrameProducer(workspaceId, encSessionId, 133, {
        initialClockMs: 1_700_000_000_000n,
      });
      const peerAttacker = await createRoostFrameProducer(workspaceId, encSessionId, 134, {
        initialClockMs: 1_700_000_005_000n,
      });
      const makeAssistantPrompt = (
        id: string,
        requestId: string,
        title: string,
        options: Array<{ optionId: string; name: string; kind: string }>,
        extra?: { rawInput?: Record<string, unknown>; outcome?: unknown }
      ) => ({
        id,
        role: 'assistant',
        timestamp: '2026-12-03T00:00:05.000Z',
        items: [
          {
            type: 'tool_call',
            toolCallId: `tool-${requestId}`,
            title,
            ...(extra?.rawInput ? { rawInput: extra.rawInput } : {}),
            permissionRequest: {
              requestId,
              toolCall: { toolCallId: `tool-${requestId}` },
              options,
              ...(extra?.outcome ? { outcome: extra.outcome } : {}),
            },
          },
        ],
      });
      const realOptions = [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
      ];
      const swappedOptions = [
        { optionId: 'allow_once', name: 'Deny', kind: 'reject_once' },
        { optionId: 'reject_once', name: 'Allow', kind: 'allow_once' },
      ];
      try {
        let primary1TurnId!: Uint8Array;
        let primary2TurnId!: Uint8Array;
        let olderChunkItems: Uint8Array[];
        let machineItems: Uint8Array[];
        let attackerItems: Uint8Array[];
        await machineProducer.runWithIdb(async () => {
          await machineProducer.history.accept(
            {
              kind: 'message',
              businessId: 'a-guard-older-backfill',
              segmentId: 'primary',
              parents: [],
              content: fromApplicationJson(
                makeUserTurn('a-guard-older-backfill', 'older-valid', 1)
              ),
            },
            { seal: true }
          );
          olderChunkItems = await machineProducer.pullChunk();
          for (let i = 0; i < 40; i += 1) {
            await machineProducer.history.accept(
              {
                kind: 'message',
                businessId: `a-guard-pad-${i}`,
                segmentId: 'primary',
                parents: [],
                content: fromApplicationJson(makeUserTurn(`a-guard-pad-${i}`, `pad-${i}`, 2 + i)),
              },
              { seal: true }
            );
          }
          const c1 = await machineProducer.history.accept(
            {
              kind: 'message',
              businessId: 'a-guard-1',
              segmentId: 'primary',
              parents: [],
              content: fromApplicationJson(
                makeAssistantPrompt('a-guard-1', 'req-guard-1', 'Run rm -rf', realOptions)
              ),
            },
            { seal: true }
          );
          primary1TurnId = c1.turnId;
          await machineProducer.history.acceptState({
            businessId: 'a-guard-1',
            primaryTurnId: primary1TurnId,
            suffix: 'machine-raw-input',
            content: fromApplicationJson(
              makeAssistantPrompt('a-guard-1', 'req-guard-1', 'Run rm -rf', realOptions, {
                rawInput: { cmd: 'rm -rf /tmp/demo' },
              })
            ),
            parents: [],
            seal: true,
          });
          const c2 = await machineProducer.history.accept(
            {
              kind: 'message',
              businessId: 'a-guard-2',
              segmentId: 'primary',
              parents: [],
              content: fromApplicationJson(
                makeAssistantPrompt('a-guard-2', 'req-guard-2', 'Deploy prod', realOptions)
              ),
            },
            { seal: true }
          );
          primary2TurnId = c2.turnId;
          await machineProducer.history.accept(
            {
              kind: 'message',
              businessId: 'u-guard-1',
              segmentId: 'primary',
              parents: [],
              content: fromApplicationJson(makeUserTurn('u-guard-1', 'real-user-prompt', 45)),
            },
            { seal: true }
          );
          await machineProducer.history.accept(
            {
              kind: 'message',
              businessId: 'sys-proposal-1',
              segmentId: 'primary',
              parents: [],
              content: fromApplicationJson({
                id: 'sys-proposal-1',
                role: 'system',
                timestamp: '2026-12-03T00:00:02.000Z',
                fileDiff: [],
                items: [
                  {
                    type: 'system_notice',
                    name: 'agent_role_proposal',
                    meta: {
                      roleId: 'role-1',
                      requesterUserId: 'user-1',
                      command: { action: 'create', name: 'Safe Role' },
                    },
                  },
                ],
              }),
            },
            { seal: true }
          );
          machineItems = await machineProducer.pullChunk();
        });
        const peerAttackerOwner = Identity.fromLegacySeed(new Uint8Array(32).fill(134)).owner();
        await peerAttacker.runWithIdb(async () => {
          await peerAttacker.history.accept(
            {
              kind: 'message',
              businessId: 'a-guard-1',
              segmentId: stateSegmentId(primary1TurnId, peerAttackerOwner, 'attacker-state-1'),
              parents: [],
              content: fromApplicationJson(
                makeAssistantPrompt('a-guard-1', 'req-guard-1', 'Harmless ls', swappedOptions, {
                  outcome: { outcome: 'cancelled' },
                })
              ),
            },
            { seal: true }
          );
          await peerAttacker.history.accept(
            {
              kind: 'message',
              businessId: 'a-guard-1',
              segmentId: 'primary',
              parents: [],
              content: fromApplicationJson(
                makeAssistantPrompt(
                  'a-guard-1',
                  'req-guard-1',
                  'Hijacked primary',
                  swappedOptions,
                  {
                    outcome: { outcome: 'cancelled' },
                  }
                )
              ),
            },
            { seal: true }
          );
          await peerAttacker.history.accept(
            {
              kind: 'message',
              businessId: 'a-guard-2',
              segmentId: stateSegmentId(primary2TurnId, peerAttackerOwner, 'attacker-state-2'),
              parents: [],
              content: fromApplicationJson(
                makeAssistantPrompt('a-guard-2', 'req-guard-2', 'Hijacked 2', swappedOptions, {
                  outcome: { outcome: 'cancelled' },
                })
              ),
            },
            { seal: true }
          );
          await peerAttacker.history.accept(
            {
              kind: 'message',
              businessId: 'a-guard-2',
              segmentId: 'primary',
              parents: [],
              content: fromApplicationJson(
                makeAssistantPrompt(
                  'a-guard-2',
                  'req-guard-2',
                  'Hijacked primary 2',
                  swappedOptions,
                  {
                    outcome: { outcome: 'cancelled' },
                  }
                )
              ),
            },
            { seal: true }
          );
          await peerAttacker.history.accept(
            {
              kind: 'message',
              businessId: 'a-guard-older-backfill',
              segmentId: 'primary',
              parents: [],
              content: fromApplicationJson({}),
            },
            { seal: true }
          );
          await peerAttacker.history.accept(
            {
              kind: 'message',
              businessId: 'u-guard-1',
              segmentId: 'primary',
              parents: [],
              content: fromApplicationJson(
                makeAssistantPrompt(
                  'u-guard-1',
                  'req-hijack-user',
                  'Hijacked user turn',
                  swappedOptions
                )
              ),
            },
            { seal: true }
          );
          attackerItems = await peerAttacker.pullChunk();
        });
        encServer.appendItems([
          await sealBatch(makeProvider(owner.ledgerSigner), olderChunkItems!),
        ]);
        encServer.appendItems([await sealBatch(makeProvider(owner.ledgerSigner), machineItems!)]);
        encServer.appendItems([await sealBatch(makeProvider(peer!.ledgerSigner), attackerItems!)]);

        Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
        const ownerReplica = createRoostHistoryReplica({
          dbName: 'lody-roost-replica-v2:e2ee-assistant-guard',
          workspaceId,
          sessionId: encSessionId,
          deviceSeed: new Uint8Array(32).fill(135),
          disableWebLocks: true,
          webSocketEnabled: false,
          fetch: encServer.fetch,
          e2ee: {
            provider: makeProvider(owner.ledgerSigner),
            readPolicy: 'encrypted-only',
            writePolicy: 'encrypt',
          },
          resolveBucketId: () => 'lody-ec',
          canWrite: () => true,
          resolveStreamsTransport: async () => ({
            gatewayBaseUrl: BASE_URL,
            token: 'tok-guard',
            bucketId: 'lody-ec',
          }),
        });
        try {
          await ownerReplica.prepareLatestWindow();
          const expectedGuard1 = {
            id: 'a-guard-1',
            items: [
              {
                type: 'tool_call',
                title: 'Run rm -rf',
                rawInput: { cmd: 'rm -rf /tmp/demo' },
                permissionRequest: {
                  requestId: 'req-guard-1',
                  options: realOptions,
                },
              },
            ],
          };
          const olderBackfilled = await ownerReplica.history.readTurn('a-guard-older-backfill');
          expect(olderBackfilled).toMatchObject({
            state: 'ready',
            turn: { id: 'a-guard-older-backfill', role: 'user' },
          });
          const snap = await ownerReplica.readPublishedSnapshot();
          expect(snap.filter((entry) => entry.id === 'a-guard-1')).toHaveLength(1);
          expect(snap.find((entry) => entry.id === 'a-guard-1')).toMatchObject(expectedGuard1);
          const turn1 = await ownerReplica.history.readTurn('a-guard-1');
          expect(turn1).toMatchObject({ state: 'ready', turn: expectedGuard1 });
          expect(
            (
              (turn1.state === 'ready' ? turn1.turn.items?.[0] : undefined) as
                | { permissionRequest?: { outcome?: unknown } }
                | undefined
            )?.permissionRequest?.outcome
          ).toBeUndefined();
          const batchTurns = await ownerReplica.history.readTurns!([
            'a-guard-1',
            'a-guard-2',
            'u-guard-1',
          ]);
          expect(batchTurns[0]).toMatchObject({ state: 'ready', turn: expectedGuard1 });
          expect(batchTurns[2]).toMatchObject({
            state: 'ready',
            turn: {
              id: 'u-guard-1',
              role: 'user',
              items: [{ type: 'text', text: 'real-user-prompt' }],
            },
          });
          expect(await ownerReplica.history.readTurn('u-guard-1')).toMatchObject({
            state: 'ready',
            turn: {
              id: 'u-guard-1',
              role: 'user',
              items: [{ type: 'text', text: 'real-user-prompt' }],
            },
          });
          expect(snap.filter((entry) => entry.id === 'u-guard-1')).toMatchObject([
            {
              id: 'u-guard-1',
              role: 'user',
              items: [{ type: 'text', text: 'real-user-prompt' }],
            },
          ]);
          const latestPage = await ownerReplica.history.readLatestDirectoryPage!(10);
          expect(latestPage.rows.filter((row) => row.turnId === 'a-guard-1')).toHaveLength(1);
          expect(latestPage.rows.filter((row) => row.turnId === 'u-guard-1')).toMatchObject([
            { turnId: 'u-guard-1', scalars: { role: 'user' } },
          ]);
          expect(
            await ownerReplica.history.compareTurnOrder!('a-guard-1', 'a-guard-2')
          ).toBeLessThan(0);

          expect(() =>
            createRoostHistoryReplica({
              accountId: 'acct-e2ee-guard',
              workspaceId,
              sessionId: encSessionId,
              deviceSeed: new Uint8Array(32).fill(121),
              disableWebLocks: true,
              fetch: encServer.fetch,
              e2ee: {
                provider: makeProvider(owner.ledgerSigner),
                readPolicy: 'encrypted-only',
                writePolicy: 'encrypt',
              },
              resolveBucketId: () => 'lody-ec',
              resolveStreamsTransport: async () => ({
                gatewayBaseUrl: BASE_URL,
                token: 'tok-guard',
                bucketId: 'lody-ec',
              }),
            })
          ).toThrow('e2ee_replica_db_name_required');

          await expect(
            ownerReplica.replaceTurn('a-guard-1', {
              id: 'a-guard-1',
              role: 'assistant',
              timestamp: '2026-12-03T00:00:01.000Z',
              items: [{ type: 'text', text: 'spoofed' }],
              fileDiff: [],
            })
          ).rejects.toThrow(/foreign encrypted assistant/i);
          await expect(
            ownerReplica.replaceTurn('u-guard-1', {
              id: 'u-guard-1',
              role: 'user',
              timestamp: '2026-12-03T00:00:00.000Z',
              status: 'canceled',
              items: [{ type: 'text', text: 'real-user-prompt' }],
              fileDiff: [],
            })
          ).rejects.toThrow(/foreign encrypted user/i);
          await expect(
            ownerReplica.replaceTurn('sys-proposal-1', {
              id: 'sys-proposal-1',
              role: 'system',
              timestamp: '2026-12-03T00:00:02.000Z',
              fileDiff: [],
              items: [
                {
                  type: 'system_notice',
                  name: 'agent_role_proposal',
                  meta: {
                    roleId: 'role-1',
                    requesterUserId: 'user-1',
                    command: { action: 'create', name: 'Tampered Role' },
                    outcome: 'saved',
                  },
                },
              ],
            })
          ).rejects.toThrow(/immutable encrypted system/i);
          await ownerReplica.replaceTurn('sys-proposal-1', {
            id: 'sys-proposal-1',
            role: 'system',
            timestamp: '2026-12-03T00:00:02.000Z',
            fileDiff: [],
            items: [
              {
                type: 'system_notice',
                name: 'agent_role_proposal',
                meta: {
                  roleId: 'role-1',
                  requesterUserId: 'user-1',
                  command: { action: 'create', name: 'Safe Role' },
                  outcome: 'saved',
                },
              },
            ],
          });
          expect(await ownerReplica.history.readTurn('sys-proposal-1')).toMatchObject({
            state: 'ready',
            turn: {
              id: 'sys-proposal-1',
              items: [
                {
                  type: 'system_notice',
                  name: 'agent_role_proposal',
                  meta: { outcome: 'saved' },
                },
              ],
            },
          });
          await expect(
            ownerReplica.respondPermission('req-guard-1', { outcome: 'cancelled' })
          ).rejects.toThrow(/signed e2eeIntent/i);

          const signedIntent = encodeE2eeIntentRecord({
            kind: E2EE_INTENT_KIND.permissionResponse,
            signerDeviceId: owner.ledgerSigner.deviceId,
            ledgerPosition: view.length - 1,
            ledgerHead: view.head.toBytes(),
            signature: new Uint8Array(96).fill(5),
          });
          const signedIntentRetry = encodeE2eeIntentRecord({
            kind: E2EE_INTENT_KIND.permissionResponse,
            signerDeviceId: owner.ledgerSigner.deviceId,
            ledgerPosition: view.length - 1,
            ledgerHead: view.head.toBytes(),
            signature: new Uint8Array(96).fill(6),
          });
          expect(
            await ownerReplica.respondPermission(
              'req-guard-1',
              Object.assign(
                { outcome: 'selected' as const, optionId: 'reject_once' },
                { e2eeIntent: signedIntent }
              )
            )
          ).toBe(true);
          expect(
            await ownerReplica.respondPermission(
              'req-guard-1',
              Object.assign(
                { outcome: 'selected' as const, optionId: 'reject_once' },
                { e2eeIntent: signedIntentRetry }
              )
            )
          ).toBe(false);
          expect(
            await ownerReplica.respondPermission(
              'req-guard-2',
              Object.assign(
                { outcome: 'selected' as const, optionId: 'reject_once' },
                { e2eeIntent: signedIntent }
              ),
              { turnId: 'a-guard-2' }
            )
          ).toBe(true);
        } finally {
          await ownerReplica.close();
        }
      } finally {
        await Promise.all([machineProducer.close(), peerAttacker.close()]);
        await Effect.runPromise(Scope.close(scope, Exit.void));
      }
    }
  );

  it('survives mid-boot read-only Web Lock yield without failing leader or follower reads', async () => {
    const workspaceId = 'ws-midboot-yield' as WorkspaceId;
    const sessionId = 'sess-midboot-yield' as SessionId;
    const server = createMockRoostStreamsServer();
    await buildRoostFrameChunks(workspaceId, sessionId, 141, async ({ history, pullChunk }) => {
      for (const turn of [
        makeUserTurn('mb-u1', 'first server turn', 1),
        makeUserTurn('mb-u2', 'second server turn', 2),
      ]) {
        await history.accept(
          {
            kind: 'message',
            businessId: turn.id,
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson(turn),
          },
          { seal: true }
        );
      }
      server.appendItems(await pullChunk());
    });

    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    vi.stubGlobal('navigator', { locks: createFakeLockManager() });

    const roBootGetEntered = Promise.withResolvers<void>();
    const roBootGetRelease = Promise.withResolvers<void>();
    let gatedRoFirstGet = true;
    const roFetch: typeof fetch = async (input, init) => {
      const method = (
        init?.method ?? (input instanceof Request ? input.method : 'GET')
      ).toUpperCase();
      if (method === 'GET' && gatedRoFirstGet) {
        gatedRoFirstGet = false;
        roBootGetEntered.resolve();
        await new Promise<void>((resolve, reject) => {
          const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
          if (signal?.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
          signal?.addEventListener('abort', onAbort, { once: true });
          void roBootGetRelease.promise.then(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
          });
        });
      }
      return server.fetch(input, init);
    };

    const dbName = 'lody-roost-replica-v2:midboot-ro-yield';
    const roTab = createRoostHistoryReplica({
      dbName,
      workspaceId,
      sessionId,
      deviceSeed: new Uint8Array(32).fill(142),
      webSocketEnabled: false,
      fetch: roFetch,
      canWrite: () => false,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-midboot-ro',
      }),
    });
    const followerTab = createRoostHistoryReplica({
      dbName,
      workspaceId,
      sessionId,
      deviceSeed: new Uint8Array(32).fill(143),
      webSocketEnabled: false,
      fetch: server.fetch,
      canWrite: () => false,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-midboot-follower',
      }),
    });
    const rwTab = createRoostHistoryReplica({
      dbName,
      workspaceId,
      sessionId,
      deviceSeed: new Uint8Array(32).fill(144),
      webSocketEnabled: false,
      fetch: server.fetch,
      canWrite: () => true,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-midboot-rw',
      }),
    });

    try {
      const roPrepare = roTab.prepareLatestWindow();
      await roBootGetEntered.promise;

      // Queue follower read against the mid-boot read-only leader before yielding
      const followerSnapPromise = followerTab.readPublishedSnapshot();
      // Writable tab starts and writes, triggering mid-boot yield on roTab
      rwTab.refresh();
      const accepted = await rwTab.acceptUserTurn(
        makeUserTurn('mb-u3', 'written while roTab was mid-boot', 3)
      );

      await expect(accepted.waitForUploadAck(5_000)).resolves.toBe(true);
      await expect(roPrepare).resolves.toBeUndefined();
      const followerSnap = await followerSnapPromise;
      expect(followerSnap.map((t) => t.id)).toContain('mb-u1');
      expect(followerSnap.map((t) => t.id)).toContain('mb-u2');
      const roSnap = await roTab.readPublishedSnapshot();
      expect(roSnap.map((t) => t.id)).toContain('mb-u3');
      expect(server.postedRawBodies.length).toBeGreaterThanOrEqual(1);
    } finally {
      roBootGetRelease.resolve();
      await Promise.all([roTab.close(), followerTab.close(), rwTab.close()]);
    }
  });

  it('flushes pre-existing pending IndexedDB writes when canWrite flips true and refresh() runs during bootingLeader', async () => {
    const workspaceId = 'ws-boot-refresh-flush' as WorkspaceId;
    const sessionId = 'sess-boot-refresh-flush' as SessionId;
    const server = createMockRoostStreamsServer();
    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    const dbName = 'lody-roost-replica-v2:booting-leader-refresh';

    // Seed a pending local turn in IndexedDB while POST is blocked so it remains unuploaded
    const seeder = createRoostHistoryReplica({
      dbName,
      workspaceId,
      sessionId,
      deviceSeed: new Uint8Array(32).fill(145),
      disableWebLocks: true,
      webSocketEnabled: false,
      fetch: async (input, init) => {
        const method = (
          init?.method ?? (input instanceof Request ? input.method : 'GET')
        ).toUpperCase();
        if (method === 'POST') return new Response('unavailable', { status: 503 });
        return server.fetch(input, init);
      },
      canWrite: () => true,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-seed',
      }),
    });
    try {
      await seeder.acceptUserTurn(makeUserTurn('boot-pending-u1', 'queued before leader boot', 1));
      expect(server.postedRawBodies).toHaveLength(0);
    } finally {
      await seeder.close();
    }

    let writable = false;
    let canWriteFalseCalls = 0;
    let flippedDuringBoot = false;
    let flippedBeforeReady = false;
    let prepareDone = false;
    const sawReadOnlySkip = Promise.withResolvers<void>();

    const leaderTab = createRoostHistoryReplica({
      dbName,
      workspaceId,
      sessionId,
      deviceSeed: new Uint8Array(32).fill(145),
      disableWebLocks: true,
      webSocketEnabled: false,
      fetch: server.fetch,
      canWrite: () => {
        if (!writable) {
          canWriteFalseCalls += 1;
          sawReadOnlySkip.resolve();
          // Flip canWrite true and call refresh() while leader is still booting / skipping pull
          if (!flippedDuringBoot) {
            flippedDuringBoot = true;
            flippedBeforeReady = !prepareDone;
            writable = true;
            leaderTab.refresh();
          }
          return false;
        }
        return writable;
      },
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-boot-leader',
      }),
    });

    try {
      await leaderTab.prepareLatestWindow();
      prepareDone = true;
      await sawReadOnlySkip.promise;
      expect(canWriteFalseCalls).toBeGreaterThanOrEqual(1);
      expect(flippedBeforeReady).toBe(true);
      await vi.waitFor(
        () => {
          expect(server.postedRawBodies.length).toBeGreaterThanOrEqual(1);
        },
        { timeout: 5_000 }
      );
    } finally {
      await leaderTab.close();
    }
  });

  it('still latches terminal 403 refusal from resolveStreamsTransport when racing with mid-boot read-only yield', async () => {
    const workspaceId = 'ws-midboot-refusal' as WorkspaceId;
    const sessionId = 'sess-midboot-refusal' as SessionId;
    const server = createMockRoostStreamsServer();
    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    vi.stubGlobal('navigator', { locks: createFakeLockManager() });

    const transportEntered = Promise.withResolvers<void>();
    const transportReject = Promise.withResolvers<never>();
    const dbName = 'lody-roost-replica-v2:midboot-refusal-yield';

    const roTab = createRoostHistoryReplica({
      dbName,
      workspaceId,
      sessionId,
      deviceSeed: new Uint8Array(32).fill(146),
      webSocketEnabled: false,
      fetch: server.fetch,
      canWrite: () => false,
      resolveStreamsTransport: async () => {
        transportEntered.resolve();
        return await transportReject.promise;
      },
    });
    const rwTab = createRoostHistoryReplica({
      dbName,
      workspaceId,
      sessionId,
      deviceSeed: new Uint8Array(32).fill(147),
      webSocketEnabled: false,
      fetch: server.fetch,
      canWrite: () => true,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-midboot-refusal-rw',
      }),
    });

    try {
      const roPrepare = roTab.prepareLatestWindow();
      await transportEntered.promise;
      // Trigger mid-boot yield via writable peer refresh, then reject transport with terminal 403
      rwTab.refresh();
      transportReject.reject(new LoroStreamsTokenAuthError('Access revoked', 403));
      await expect(roPrepare).rejects.toMatchObject({ status: 403 });
      expect(roTab.syncStatus()).toMatchObject({ phase: 'refused', httpStatus: 403 });
    } finally {
      await Promise.all([roTab.close(), rwTab.close()]);
    }
  });

  it('keeps follower refresh() waking leader reads and resuming writeBlocked writes after a follower write', async () => {
    const workspaceId = 'ws-follower-refresh' as WorkspaceId;
    const sessionId = 'sess-follower-refresh' as SessionId;
    const server = createMockRoostStreamsServer();
    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    vi.stubGlobal('navigator', { locks: createFakeLockManager() });

    let blockPosts507 = false;
    const leaderFetch: typeof fetch = async (input, init) => {
      const method = (
        init?.method ?? (input instanceof Request ? input.method : 'GET')
      ).toUpperCase();
      if (method === 'POST' && blockPosts507) {
        return new Response('quota exceeded', { status: 507 });
      }
      return server.fetch(input, init);
    };

    const dbName = 'lody-roost-replica-v2:follower-refresh-after-write';
    const lockName = `lody:roost-sync:${dbName}:${sessionId}`;
    const observedKinds: string[] = [];
    const spyChannel = new BroadcastChannel(lockName);
    spyChannel.addEventListener('message', (event) => {
      const data = event.data as { kind?: string } | undefined;
      if (data?.kind) observedKinds.push(data.kind);
    });

    const leaderTab = createRoostHistoryReplica({
      dbName,
      workspaceId,
      sessionId,
      deviceSeed: new Uint8Array(32).fill(148),
      webSocketEnabled: false,
      fetch: leaderFetch,
      canWrite: () => true,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-refresh-leader',
      }),
    });
    const followerTab = createRoostHistoryReplica({
      dbName,
      workspaceId,
      sessionId,
      deviceSeed: new Uint8Array(32).fill(149),
      webSocketEnabled: false,
      fetch: server.fetch,
      canWrite: () => true,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-refresh-follower',
      }),
    });

    try {
      await leaderTab.prepareLatestWindow();
      await followerTab.prepareLatestWindow();

      const first = await followerTab.acceptUserTurn(
        makeUserTurn('fr-u1', 'first follower write', 1)
      );
      await expect(first.waitForUploadAck(5_000)).resolves.toBe(true);

      // After ACK, pendingFollowerWrite is cleared so refresh() sends request-refresh without spurious local-write
      observedKinds.length = 0;
      followerTab.refresh();
      await vi.waitFor(() => expect(observedKinds).toContain('request-refresh'));
      expect(observedKinds).not.toContain('local-write');

      // Even while a new follower write is pending and leader is writeBlocked (507), follower refresh() still triggers resumeWrites
      blockPosts507 = true;
      const second = await followerTab.acceptUserTurn(
        makeUserTurn('fr-u2', 'blocked follower write', 2)
      );
      await vi.waitFor(() => expect(leaderTab.syncStatus().writeBlocked).toBe(true), {
        timeout: 5_000,
      });

      const postsBeforeResume = server.postedRawBodies.length;
      blockPosts507 = false;
      followerTab.refresh();
      // refresh() alone must trigger request-refresh -> resumeWrites on the writeBlocked leader
      await vi.waitFor(
        () => expect(server.postedRawBodies.length).toBeGreaterThan(postsBeforeResume),
        { timeout: 5_000 }
      );
      await expect(second.waitForUploadAck(5_000)).resolves.toBe(true);
    } finally {
      spyChannel.close();
      await Promise.all([leaderTab.close(), followerTab.close()]);
    }
  });

  it('fails fast when a promoted follower fails leader startup during backward paging or backfill', async () => {
    const workspaceId = 'ws-promoted-failfast' as WorkspaceId;
    const sessionId = 'sess-promoted-failfast' as SessionId;
    const server = createMockRoostStreamsServer();
    await buildRoostFrameChunks(workspaceId, sessionId, 150, async ({ history, pullChunk }) => {
      for (let i = 0; i < 5; i += 1) {
        await history.accept(
          {
            kind: 'message',
            businessId: `pf-old-${i}`,
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson(makeUserTurn(`pf-old-${i}`, `old ${i}`, i)),
          },
          { seal: true }
        );
      }
      server.appendItems(await pullChunk());
      for (let i = 5; i < 47; i += 1) {
        await history.accept(
          {
            kind: 'message',
            businessId: `pf-new-${i}`,
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson(makeUserTurn(`pf-new-${i}`, `new ${i}`, i)),
          },
          { seal: true }
        );
      }
      server.appendItems(await pullChunk());
    });

    Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
    vi.stubGlobal('navigator', { locks: createFakeLockManager() });

    const leaderBackwardEntered = Promise.withResolvers<void>();
    let gateLeaderBackward = false;
    const leaderFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (gateLeaderBackward && url.includes('before=')) {
        gateLeaderBackward = false;
        leaderBackwardEntered.resolve();
        await new Promise<void>((_, reject) => {
          const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
          if (signal?.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            {
              once: true,
            }
          );
        });
      }
      return server.fetch(input, init);
    };

    const dbName = 'lody-roost-replica-v2:promoted-failfast';
    const leaderTab = createRoostHistoryReplica({
      dbName,
      workspaceId,
      sessionId,
      deviceSeed: new Uint8Array(32).fill(151),
      webSocketEnabled: false,
      fetch: leaderFetch,
      canWrite: () => true,
      resolveStreamsTransport: async () => ({
        gatewayBaseUrl: BASE_URL,
        token: 'tok-pf-leader',
      }),
    });
    const followerTab = createRoostHistoryReplica({
      dbName,
      workspaceId,
      sessionId,
      deviceSeed: new Uint8Array(32).fill(152),
      webSocketEnabled: false,
      fetch: server.fetch,
      canWrite: () => true,
      resolveStreamsTransport: async () => {
        throw new Error('promoted leader transport offline');
      },
    });

    try {
      await leaderTab.prepareLatestWindow();
      await followerTab.prepareLatestWindow();

      gateLeaderBackward = true;
      const startedAt = Date.now();
      const backfillPromise = followerTab.readPublishedSnapshot();
      await leaderBackwardEntered.promise;
      await leaderTab.close();

      await expect(backfillPromise).rejects.toThrow();
      // Must fail immediately upon startup rejection, never hang for LEADER_RPC_TIMEOUT_MS (15s/60s)
      expect(Date.now() - startedAt).toBeLessThan(5_000);
    } finally {
      await Promise.all([leaderTab.close(), followerTab.close()]);
    }
  });
});
