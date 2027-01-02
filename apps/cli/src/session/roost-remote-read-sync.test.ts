import { isSessionReplicaBusy } from './session-execution';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duration, Effect, Exit, Fiber, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it, vi } from 'vitest';
import { Identity } from '@loro-dev/roost';
import { RoostNativeClient, type RoostNodeStream } from '@loro-dev/roost-node';
import { NodeLodyHistory, fromApplicationJson, stateSegmentId } from '@loro-dev/roost/lody-history';
import { encodeUvarU64 } from '@loro-dev/streams-client';
import {
  LORO_STREAMS_BUCKET_ID,
  RoostCloudHistoryRequestError,
  RoostCloudHistoryTransportError,
  createLoroStreamUrl,
  encodeRoostStreamItems,
  getLoroSessionHistoryStreamId,
  type SessionHistoryInput,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import type { SessionDataChange } from '@lody/shared/session-data';
import type { SessionDocument } from '@/lib/loro/doc';
import { buildSessionHistoryForReader } from '@/mcp/session-history-handler';
import { getDefaultLogger } from '@/utils/logger';
import {
  ROOST_REMOTE_BACKWARD_STATE_TABLE,
  RoostRemoteReadSyncLegacy,
  acquireRoostRemoteReadClient,
  type RoostRemoteReadRoomHandle,
  makeRoostRemoteReadSync,
  roostRemoteLocalStreamId,
} from './roost-remote-read-sync';
import { closeRoostNativeClient } from './roost-native-client-close';
import { createDaemonRemoteRoostSessionHistoryFactory } from './roost-remote-session';
import { createRoostMessageState } from './roost-message-state';
import {
  ROOST_STREAMS_EXPLICIT_CURSOR_TABLE,
  pendingRoostHandleRelease,
  RoostSyncDrainIncompleteError,
  roostStreamsSyncRemoteId,
} from './roost-streams-sync';
import type { SessionBackend } from './session-backend';

const formatOffset = (value: number) => String(value).padStart(20, '0');

type ChunkRecord = {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly body: Uint8Array;
};

type StreamEntry = {
  chunks: ChunkRecord[];
  totalBytes: number;
  sseHandles: Set<{
    push: (body: Uint8Array, nextOffset: string) => void;
    close: () => void;
    fail: () => void;
  }>;
};

function encodeBackwardPage(
  chunkBodies: readonly Uint8Array[],
  opts: {
    readonly prevOffset: number;
    readonly endOffset: number;
    readonly atStart: boolean;
    readonly atRetainedStart?: boolean;
  }
): Response {
  const parts: Uint8Array[] = [Uint8Array.of(1)];
  for (const item of chunkBodies) {
    parts.push(Uint8Array.of(0), encodeUvarU64(BigInt(item.byteLength)), item);
  }
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const merged = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) {
    merged.set(part, pos);
    pos += part.byteLength;
  }
  return new Response(merged, {
    status: 200,
    headers: {
      'content-type': 'application/vnd.loro-streams.frames',
      'stream-prev-offset': formatOffset(opts.prevOffset),
      'stream-end-offset': formatOffset(opts.endOffset),
      'stream-at-start': opts.atStart ? 'true' : 'false',
      'stream-at-retained-start': (opts.atRetainedStart ?? opts.atStart) ? 'true' : 'false',
    },
  });
}

function createFakeBackwardStreamServer(baseUrl = 'https://streams.invalid') {
  const streams = new Map<string, StreamEntry>();
  const requests: {
    method: string;
    path: string;
    direction: string | null;
    before: string | null;
    offset: string | null;
  }[] = [];
  let refuseStatus: number | null = null;
  let headGate: Promise<void> | null = null;
  let heldFrom: number | null = null;
  let reportHeld = () => {};

  const streamPath = (workspaceId: WorkspaceId, sessionId: SessionId) =>
    new URL(
      createLoroStreamUrl({
        bucketId: LORO_STREAMS_BUCKET_ID,
        streamId: getLoroSessionHistoryStreamId(workspaceId, sessionId),
        baseUrl,
      })
    ).pathname;

  const ensureStream = (path: string): StreamEntry => {
    let entry = streams.get(path);
    if (!entry) {
      entry = { chunks: [], totalBytes: 0, sseHandles: new Set() };
      streams.set(path, entry);
    }
    return entry;
  };

  const appendItems = (
    workspaceId: WorkspaceId,
    sessionId: SessionId,
    items: readonly Uint8Array[]
  ) => {
    const path = streamPath(workspaceId, sessionId);
    const entry = ensureStream(path);
    const body = encodeRoostStreamItems(items);
    const startOffset = entry.totalBytes;
    entry.totalBytes += body.byteLength;
    const chunk = { startOffset, endOffset: entry.totalBytes, body };
    entry.chunks.push(chunk);
    const nextOffset = formatOffset(entry.totalBytes);
    for (const handle of entry.sseHandles) handle.push(body, nextOffset);
    return chunk;
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    );
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    const direction = url.searchParams.get('direction');
    const beforeParam = url.searchParams.get('before');
    requests.push({
      method,
      path: url.pathname,
      direction,
      before: beforeParam,
      offset: url.searchParams.get('offset'),
    });

    if (headGate) {
      await new Promise<void>((resolve, reject) => {
        const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
        const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
        signal?.addEventListener('abort', onAbort, { once: true });
        void headGate!.then(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        });
      });
    }
    if (refuseStatus !== null) {
      return new Response(JSON.stringify({ error: 'refused' }), { status: refuseStatus });
    }
    if (method === 'POST') {
      throw new Error('Read-only remote replica must never POST to Streams');
    }
    if (method === 'HEAD') {
      const entry = streams.get(url.pathname);
      if (!entry) return new Response(null, { status: 404 });
      return new Response(null, {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Stream-Next-Offset': formatOffset(entry.totalBytes),
        },
      });
    }
    if (method === 'PUT') {
      const existed = streams.has(url.pathname);
      const entry = ensureStream(url.pathname);
      return new Response(null, {
        status: existed ? 200 : 201,
        headers: { 'Stream-Next-Offset': formatOffset(entry.totalBytes) },
      });
    }

    const entry = streams.get(url.pathname);
    if (!entry) return new Response(null, { status: 404 });

    if (direction === 'backward') {
      const before = beforeParam !== null ? Number(beforeParam) : entry.totalBytes;
      let target: ChunkRecord | undefined;
      for (let i = entry.chunks.length - 1; i >= 0; i -= 1) {
        if (entry.chunks[i]!.endOffset <= before) {
          target = entry.chunks[i]!;
          break;
        }
      }
      if (!target) {
        return encodeBackwardPage([], { prevOffset: 0, endOffset: 0, atStart: true });
      }
      return encodeBackwardPage([target.body], {
        prevOffset: target.startOffset,
        endOffset: target.endOffset,
        atStart: target.startOffset === 0,
      });
    }

    const live = url.searchParams.get('live');
    const offsetParam = url.searchParams.get('offset');
    const from = offsetParam && offsetParam !== '-1' ? Number(offsetParam) : 0;

    if (live === 'sse') {
      const encoder = new TextEncoder();
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            const emitData = (body: Uint8Array, nextOffset: string) => {
              const b64 = Buffer.from(body).toString('base64');
              controller.enqueue(
                encoder.encode(
                  `event: data\ndata: ${b64}\n\nevent: control\ndata: {"streamNextOffset":"${nextOffset}","upToDate":true}\n\n`
                )
              );
            };
            const pendingChunks = entry.chunks.filter((c) => c.startOffset >= from);
            for (const c of pendingChunks) emitData(c.body, formatOffset(c.endOffset));
            if (pendingChunks.length === 0) {
              controller.enqueue(
                encoder.encode(
                  `event: control\ndata: {"streamNextOffset":"${formatOffset(entry.totalBytes)}","upToDate":true}\n\n`
                )
              );
            }
            const handle = {
              push: (body: Uint8Array, nextOffset: string) => {
                try {
                  emitData(body, nextOffset);
                } catch {}
              },
              close: () => {
                try {
                  controller.close();
                } catch {}
              },
              fail: () => {
                try {
                  controller.error(new Error('Simulated SSE drop'));
                } catch {}
              },
            };
            entry.sseHandles.add(handle);
            signal?.addEventListener(
              'abort',
              () => {
                entry.sseHandles.delete(handle);
                try {
                  controller.error(new DOMException('Aborted', 'AbortError'));
                } catch {}
              },
              { once: true }
            );
          },
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream',
            'Stream-SSE-Data-Encoding': 'base64',
          },
        }
      );
    }

    if (live === 'long-poll' && from >= entry.totalBytes) {
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
          once: true,
        });
      });
    }

    if (heldFrom !== null && from >= heldFrom) {
      reportHeld();
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
          once: true,
        });
      });
    }
    const slice = entry.chunks
      .filter((c) => c.startOffset >= from)
      .slice(0, heldFrom === null ? undefined : 1);
    const nextOffset = heldFrom === null ? entry.totalBytes : slice.at(-1)!.endOffset;
    const total = slice.reduce((sum, c) => sum + c.body.byteLength, 0);
    const merged = new Uint8Array(total);
    let pos = 0;
    for (const c of slice) {
      merged.set(c.body, pos);
      pos += c.body.byteLength;
    }
    return new Response(total > 0 ? merged : null, {
      status: total > 0 ? 200 : 204,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Stream-Next-Offset': formatOffset(nextOffset),
        ...(nextOffset >= entry.totalBytes ? { 'Stream-Up-To-Date': 'true' } : {}),
      },
    });
  };

  return {
    baseUrl,
    fetch: fetchImpl,
    requests,
    appendItems,
    setRefuseStatus(status: number | null) {
      refuseStatus = status;
    },
    /** Serves one chunk per read and holds reads from `offset` until `null`; resolves once one is held. */
    holdReadsFrom(offset: number | null) {
      heldFrom = offset;
      return new Promise<void>((resolve) => {
        reportHeld = resolve;
      });
    },
    setHeadGate(gate: Promise<void> | null) {
      headGate = gate;
    },
    closeAllSse() {
      for (const entry of streams.values()) {
        for (const handle of entry.sseHandles) handle.close();
        entry.sseHandles.clear();
      }
    },
    errorAllSse() {
      for (const entry of streams.values()) {
        for (const handle of entry.sseHandles) handle.fail();
        entry.sseHandles.clear();
      }
    },
  };
}

async function createSeedProducer(dir: string, seedByte: number) {
  const seed = new Uint8Array(32).fill(seedByte);
  const owner = Identity.fromLegacySeed(seed).owner();
  const client = new RoostNativeClient({
    dbPath: join(dir, `producer-${seedByte}.sqlite3`),
    owner: Identity.fromLegacySeed(seed).owner(),
    allowedOwners: 'any',
    maxQueuedRequests: 32,
    maxQueuedBytes: 40 * 1024 * 1024,
  });
  await client.ready;
  return {
    client,
    owner,
    openStream(workspaceId: WorkspaceId, sessionId: SessionId) {
      const physicalStreamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
      const localStream = client.stream(physicalStreamId);
      const history = new NodeLodyHistory(localStream, owner);
      const scope = {
        remoteId: roostStreamsSyncRemoteId(LORO_STREAMS_BUCKET_ID, physicalStreamId),
      };
      const pullChunk = async (): Promise<Uint8Array[]> => {
        const items: Uint8Array[] = [];
        for (;;) {
          const pulled = await localStream.pullPendingBatch(scope, { partial: true });
          if (!pulled || pulled.items.length === 0) break;
          items.push(...pulled.items);
          await localStream.confirmPendingBatch(scope, pulled.receipt);
        }
        return items;
      };
      return { localStream, history, pullChunk };
    },
    close: () => client.close(),
  };
}

function makeTurn(
  id: string,
  role: 'user' | 'assistant',
  text: string,
  index: number,
  extra?: Partial<SessionHistoryInput>
): SessionHistoryInput {
  return {
    id,
    role,
    timestamp: `2026-11-01T00:${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}.000Z`,
    ...(role === 'user' ? { userId: 'user-1', status: 'handled' as const } : { finished: true }),
    items: [{ type: 'text', text }],
    ...extra,
  } as SessionHistoryInput;
}

function makeFakeSessionDoc(
  sessionId: SessionId,
  transientRemoteSyncTimeoutMs?: number
): SessionDocument {
  return {
    sessionId,
    transientRemoteSyncTimeoutMs,
    getMetaState: async () => ({
      id: sessionId,
      machineId: 'remote-owner-machine',
      historyBackend: 'roost',
    }),
    getMessageQueue: async () => [],
    peekReadyMessageQueue: async () => null,
    removeMessageQueueItem: async () => {},
    getQueuePromotionRecord: async () => undefined,
    setQueuePromotionRecord: async () => {},
    getSteerTurnStatuses: async () => undefined,
    replaceSteerTurnStatuses: async () => {},
    getSteerOperationRecord: async () => undefined,
    getSteerOperationLedger: async () => undefined,
    setSteerOperationRecord: async () => {},
    publishUserTurnActivation: async () => {},
    applyAcpRuntimeConfigPatch: () => false,
    applyAcpRuntimeConfigPatchToCurrentSnapshot: () => false,
    flushLocalWrites: async () => {},
    waitUntilSynced: async () => true,
  } as unknown as SessionDocument;
}

describe('RoostRemoteReadSync + hybrid daemon remote session (M6 Unit B)', () => {
  it('bounds tail-join, pages older on demand, backfills full reads, and serves MCP backward/forward paging with owner offline', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lody-m6-remote-read-'));
    const server = createFakeBackwardStreamServer();
    const workspaceId = 'ws-m6-paging' as WorkspaceId;
    const sessionId = 'sess-m6-paging' as SessionId;
    const producer = await createSeedProducer(dir, 41);
    const cacheDbPath = join(dir, 'roost-remote-cache.sqlite3');

    try {
      const writer = producer.openStream(workspaceId, sessionId);
      let idx = 0;
      for (const chunkSize of [5, 20, 20]) {
        for (let i = 0; i < chunkSize; i += 1) {
          const role = idx % 2 === 0 ? 'user' : 'assistant';
          const id = `t-${String(idx).padStart(2, '0')}`;
          const parent = await writer.history.latestSealedTurn();
          await writer.history.accept(
            {
              kind: 'message',
              businessId: id,
              segmentId: 'primary',
              parents: parent ? [parent] : [],
              content: fromApplicationJson(makeTurn(id, role, `Turn body ${idx}`, idx)),
            },
            { seal: true }
          );
          idx += 1;
        }
        server.appendItems(workspaceId, sessionId, await writer.pullChunk());
      }

      const rpcWrites: string[] = [];
      const sync = new RoostRemoteReadSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-paging'),
        logger: getDefaultLogger(),
        fetch: server.fetch,
        dbPath: cacheDbPath,
      });

      const factory = createDaemonRemoteRoostSessionHistoryFactory(
        () => sync,
        async () =>
          ({
            kind: 'roost',
            appendHistoryTurn: async (entry: SessionHistoryInput) => {
              rpcWrites.push(`append:${entry.id}`);
            },
            applyHistoryAction: async (action: { kind: string }) => {
              rpcWrites.push(`action:${action.kind}`);
              return { matched: true };
            },
            respondPermission: async (requestId: string) => {
              rpcWrites.push(`permission:${requestId}`);
              return true;
            },
            dispose: async () => {},
          }) as unknown as SessionBackend
      );

      const doc = makeFakeSessionDoc(sessionId);
      const backend = await factory(doc, { historyBackend: 'roost' });
      try {
        const latest = await backend.history.readLatestDirectoryPage!(20);
        expect(latest.rows).toHaveLength(20);
        expect(latest.rows[0]?.turnId).toBe('t-25');
        expect(latest.rows.at(-1)?.turnId).toBe('t-44');
        expect(latest.hasMoreOlder).toBe(true);
        const backwardAfterTailJoin = server.requests.filter(
          (r) => r.direction === 'backward'
        ).length;
        expect(backwardAfterTailJoin).toBe(2);

        const mcpBack1 = await buildSessionHistoryForReader({
          sessionId,
          history: backend.history,
          limit: 10,
          direction: 'backward',
          maxBytes: 128 * 1024,
        });
        expect(mcpBack1.items).toHaveLength(10);
        expect(mcpBack1.items[0]?.id).toBe('t-35');
        expect(mcpBack1.items.at(-1)?.id).toBe('t-44');
        expect(mcpBack1.nextCursor).toBeTruthy();

        const older1 = await backend.history.readOlderDirectoryPage!(latest.cursor!, 20);
        expect(older1.rows).toHaveLength(20);
        expect(older1.rows[0]?.turnId).toBe('t-05');
        expect(older1.hasMoreOlder).toBe(true);
        const older2 = await backend.history.readOlderDirectoryPage!(older1.cursor!, 20);
        expect(older2.rows).toHaveLength(5);
        expect(older2.rows[0]?.turnId).toBe('t-00');
        expect(older2.hasMoreOlder).toBe(false);
        expect(server.requests.filter((r) => r.direction === 'backward').length).toBe(3);

        expect(await backend.readHistoryCount()).toBe(45);
        const inspectLease = await acquireRoostRemoteReadClient(cacheDbPath);
        try {
          const cachedStream = inspectLease.client.stream(
            roostRemoteLocalStreamId(workspaceId, sessionId)
          );
          const headers = await cachedStream.latestTurnHeaders(5n);
          expect(headers.length).toBeGreaterThan(0);
          for (const hdr of headers) {
            expect(hdr.sealed).not.toBeNull();
            expect(hdr.bodyVerified).toBe(true);
          }
        } finally {
          await inspectLease.release();
        }
        const mcpForward = await buildSessionHistoryForReader({
          sessionId,
          history: backend.history,
          limit: 10,
          direction: 'forward',
          maxBytes: 128 * 1024,
        });
        expect(mcpForward.items).toHaveLength(10);
        expect(mcpForward.items[0]?.id).toBe('t-00');
        expect(mcpForward.items.at(-1)?.id).toBe('t-09');
        expect(mcpForward.nextCursor).toBeTruthy();

        expect(server.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
        expect(rpcWrites).toEqual([]);

        await backend.appendHistoryTurn(makeTurn('u-new', 'user', 'hello', 45));
        await backend.respondPermission('req-1', { outcome: 'selected', optionId: 'allow' });
        expect(rpcWrites).toEqual(['append:u-new', 'permission:req-1']);
      } finally {
        await backend.dispose?.();
        await sync.close();
      }
    } finally {
      await producer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fills the holes Roost 0.4.0 left in a cached stream once, across a crash', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lody-m6-upgrade-'));
    const server = createFakeBackwardStreamServer();
    const workspaceId = 'ws-m6-upgrade' as WorkspaceId;
    const sessionId = 'sess-m6-upgrade' as SessionId;
    const producer = await createSeedProducer(dir, 61);
    const cacheDbPath = join(dir, 'roost-remote-cache.sqlite3');
    const physicalStreamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
    const remoteId = roostStreamsSyncRemoteId(LORO_STREAMS_BUCKET_ID, physicalStreamId);
    const streamUrl = createLoroStreamUrl({
      bucketId: LORO_STREAMS_BUCKET_ID,
      streamId: physicalStreamId,
      baseUrl: server.baseUrl,
    });
    const open = async () => {
      server.requests.length = 0;
      const sync = new RoostRemoteReadSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-upgrade'),
        logger: getDefaultLogger(),
        fetch: server.fetch,
        dbPath: cacheDbPath,
      });
      const factory = createDaemonRemoteRoostSessionHistoryFactory(
        () => sync,
        async () => ({ kind: 'roost', dispose: async () => {} }) as unknown as SessionBackend
      );
      const backend = await factory(makeFakeSessionDoc(sessionId), { historyBackend: 'roost' });
      return {
        sync,
        backend,
        forwardOffsets: () =>
          server.requests
            .filter((r) => r.method === 'GET' && r.direction === null)
            .map((r) => r.offset),
        backwardReads: () => server.requests.filter((r) => r.direction === 'backward').length,
      };
    };

    try {
      const writer = producer.openStream(workspaceId, sessionId);
      const chunks: { items: Uint8Array[]; startOffset: number; endOffset: number }[] = [];
      let count = 0;
      for (const size of [5, 20, 20, 3, 1]) {
        for (let i = 0; i < size; i += 1, count += 1) {
          const parent = await writer.history.latestSealedTurn();
          await writer.history.accept(
            {
              kind: 'message',
              businessId: `t-${String(count).padStart(2, '0')}`,
              segmentId: 'primary',
              parents: parent ? [parent] : [],
              content: fromApplicationJson(
                makeTurn(`t-${count}`, count % 2 ? 'assistant' : 'user', `Body ${count}`, count)
              ),
            },
            { seal: true }
          );
        }
        const items = await writer.pullChunk();
        chunks.push({ items, ...server.appendItems(workspaceId, sessionId, items) });
      }

      // 0.4.0 cached the newest window (chunks 1 and 2), skipped chunk 3 and applied chunk 4.
      const lease = await acquireRoostRemoteReadClient(cacheDbPath);
      const cached = lease.client.stream(roostRemoteLocalStreamId(workspaceId, sessionId));
      for (const index of [1, 2, 4]) {
        await cached.importRemoteBatch(
          { remoteId },
          { items: chunks[index]!.items, partial: true }
        );
      }
      for (const [table, row] of [
        [
          ROOST_STREAMS_EXPLICIT_CURSOR_TABLE,
          { version: 1, streamUrl, nextOffset: formatOffset(chunks[4]!.endOffset), updatedAtMs: 1 },
        ],
        [
          ROOST_REMOTE_BACKWARD_STATE_TABLE,
          {
            version: 1,
            streamUrl,
            initialized: true,
            reachedStart: false,
            beforeOffset: formatOffset(chunks[1]!.startOffset),
          },
        ],
      ] as const) {
        await cached.compareAndWriteIndex(
          [{ table, key: remoteId, value: null }],
          [{ table, key: remoteId, value: new TextEncoder().encode(JSON.stringify(row)) }]
        );
      }
      await lease.release();

      const held = server.holdReadsFrom(chunks[2]!.startOffset);
      const crashed = await open();
      const interrupted = crashed.backend.history.readLatestDirectoryPage!(20).catch(() => null);
      await held;
      expect(crashed.forwardOffsets()[0]).toBe('-1');
      await crashed.sync.close();
      await interrupted;
      await crashed.backend.dispose?.();
      void server.holdReadsFrom(null);

      const recovered = await open();
      const latest = await recovered.backend.history.readLatestDirectoryPage!(5);
      expect(latest.rows.map((row) => row.turnId)).toEqual([
        't-44',
        't-45',
        't-46',
        't-47',
        't-48',
      ]);
      expect(recovered.forwardOffsets()[0]).toBe(formatOffset(chunks[2]!.startOffset));
      expect(await recovered.backend.readHistoryCount()).toBe(count);
      expect(recovered.backwardReads()).toBe(0);
      await recovered.backend.dispose?.();
      await recovered.sync.close();

      const restarted = await open();
      expect(await restarted.backend.readHistoryCount()).toBe(count);
      expect(new Set(restarted.forwardOffsets())).toEqual(
        new Set([formatOffset(chunks[4]!.endOffset)])
      );
      expect(restarted.backwardReads()).toBe(0);
      await restarted.backend.dispose?.();
      await restarted.sync.close();
    } finally {
      await producer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads history an older build skipped, ignoring the cache progress that build saved', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lody-m6-progress-'));
    const server = createFakeBackwardStreamServer();
    const workspaceId = 'ws-m6-progress' as WorkspaceId;
    const sessionId = 'sess-m6-progress' as SessionId;
    const physicalStreamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
    const key = roostStreamsSyncRemoteId(LORO_STREAMS_BUCKET_ID, physicalStreamId);
    const progressKeys = [
      { table: ROOST_STREAMS_EXPLICIT_CURSOR_TABLE, key },
      { table: ROOST_REMOTE_BACKWARD_STATE_TABLE, key },
    ];
    const withCache = async <T>(dbPath: string, run: (stream: RoostNodeStream) => Promise<T>) => {
      const lease = await acquireRoostRemoteReadClient(dbPath);
      try {
        return await run(lease.client.stream(roostRemoteLocalStreamId(workspaceId, sessionId)));
      } finally {
        await lease.release();
      }
    };
    const readAll = async (dbPath: string) => {
      const sync = new RoostRemoteReadSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-progress'),
        logger: getDefaultLogger(),
        fetch: server.fetch,
        dbPath,
      });
      try {
        return await sync.withRoom(sessionId, async (room) => {
          await room.ensureBackfilledToStart();
          return room.history.countVisiblePrimaries(50);
        });
      } finally {
        await sync.close();
      }
    };
    const producer = await createSeedProducer(dir, 43);

    try {
      const writer = producer.openStream(workspaceId, sessionId);
      for (let i = 0; i < 3; i += 1) {
        const parent = await writer.history.latestSealedTurn();
        const id = `skipped-${i}`;
        await writer.history.accept(
          {
            kind: 'message',
            businessId: id,
            segmentId: 'primary',
            parents: parent ? [parent] : [],
            content: fromApplicationJson(makeTurn(id, 'user', `skipped ${i}`, i)),
          },
          { seal: true }
        );
      }
      server.appendItems(workspaceId, sessionId, await writer.pullChunk());

      const completeCache = join(dir, 'complete.sqlite3');
      expect(await readAll(completeCache)).toBe(3);
      const complete = await withCache(completeCache, (stream) => stream.readIndex(progressKeys));

      // The older build dropped every frame it could not read but recorded the stream as read.
      const skippedCache = join(dir, 'skipped.sqlite3');
      await withCache(skippedCache, async (stream) => {
        const writes = progressKeys.map((progressKey, index) => ({
          ...progressKey,
          value: new TextEncoder().encode(
            JSON.stringify({
              ...JSON.parse(new TextDecoder().decode(complete[index]!)),
              version: 1,
            })
          ),
        }));
        expect(
          await stream.compareAndWriteIndex(
            progressKeys.map((progressKey) => ({ ...progressKey, value: null })),
            writes
          )
        ).toBe(true);
      });
      expect(await readAll(skippedCache)).toBe(3);
    } finally {
      await producer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('automatically backfills missing same-turn sequence prefixes across chunk boundaries', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lody-m6-seq-gap-'));
    const server = createFakeBackwardStreamServer();
    const workspaceId = 'ws-m6-gap' as WorkspaceId;
    const sessionId = 'sess-m6-gap' as SessionId;
    const producer = await createSeedProducer(dir, 42);

    try {
      const writer = producer.openStream(workspaceId, sessionId);
      const created = await writer.history.accept(
        {
          kind: 'message',
          businessId: 'split-a1',
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson({
            id: 'split-a1',
            role: 'assistant',
            timestamp: '2026-11-01T00:00:00.000Z',
            finished: false,
            items: [{ type: 'text', text: 'part-1 ' }],
          }),
        },
        { seal: false }
      );
      server.appendItems(workspaceId, sessionId, await writer.pullChunk());

      await writer.history.append(created.turnId, 1n, [
        {
          kind: 'appendText',
          path: [{ key: 'items' }, { index: 0n }, { key: 'text' }],
          text: 'part-2',
        },
        {
          kind: 'set',
          path: [{ key: 'finished' }],
          contentJson: JSON.stringify(true),
        },
      ]);
      await writer.history.finish(created.turnId, 3n);
      for (let i = 0; i < 40; i += 1) {
        const parent = await writer.history.latestSealedTurn();
        const id = `filler-${i}`;
        await writer.history.accept(
          {
            kind: 'message',
            businessId: id,
            segmentId: 'primary',
            parents: parent ? [parent] : [],
            content: fromApplicationJson(makeTurn(id, 'user', `filler ${i}`, i + 1)),
          },
          { seal: true }
        );
      }
      server.appendItems(workspaceId, sessionId, await writer.pullChunk());

      const sync = new RoostRemoteReadSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-gap'),
        logger: getDefaultLogger(),
        fetch: server.fetch,
        dbPath: join(dir, 'roost-remote-cache.sqlite3'),
      });
      const factory = createDaemonRemoteRoostSessionHistoryFactory(
        () => sync,
        async () => {
          throw new Error('Unexpected RPC call');
        }
      );
      const backend = await factory(makeFakeSessionDoc(sessionId), { historyBackend: 'roost' });
      try {
        const read = await backend.readTurn('split-a1');
        expect(read).toMatchObject({
          state: 'ready',
          turn: {
            id: 'split-a1',
            finished: true,
            items: [{ type: 'text', text: 'part-1 part-2' }],
          },
        });
      } finally {
        await backend.dispose?.();
        await sync.close();
      }
    } finally {
      await producer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('delivers live observe() changed/structure events and latches HTTP 403 refusal with cache purge', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lody-m6-live-refusal-'));
    const server = createFakeBackwardStreamServer();
    const workspaceId = 'ws-m6-live' as WorkspaceId;
    const sessionId = 'sess-m6-live' as SessionId;
    const producer = await createSeedProducer(dir, 43);
    const cacheDbPath = join(dir, 'roost-remote-cache.sqlite3');

    try {
      const writer = producer.openStream(workspaceId, sessionId);
      const assistant = await writer.history.accept(
        {
          kind: 'message',
          businessId: 'live-a1',
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson({
            id: 'live-a1',
            role: 'assistant',
            timestamp: '2026-11-01T00:00:00.000Z',
            finished: false,
            items: [{ type: 'text', text: 'hello' }],
          }),
        },
        { seal: false }
      );
      server.appendItems(workspaceId, sessionId, await writer.pullChunk());

      const sync = new RoostRemoteReadSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-live'),
        logger: getDefaultLogger(),
        fetch: server.fetch,
        dbPath: cacheDbPath,
      });
      const factory = createDaemonRemoteRoostSessionHistoryFactory(
        () => sync,
        async () => {
          throw new Error('Unexpected RPC');
        }
      );
      const backend = await factory(makeFakeSessionDoc(sessionId), { historyBackend: 'roost' });
      const events: SessionDataChange[] = [];
      const obs = backend.history.observe((change) => {
        events.push(change);
      });
      try {
        const initPage = await obs.initialPage!;
        expect(initPage.rows.map((r) => r.turnId)).toEqual(['live-a1']);

        await writer.history.append(assistant.turnId, 1n, [
          {
            kind: 'appendText',
            path: [{ key: 'items' }, { index: 0n }, { key: 'text' }],
            text: ' world',
          },
        ]);
        server.appendItems(workspaceId, sessionId, await writer.pullChunk());

        await vi.waitFor(() => {
          expect(events).toContainEqual({ kind: 'changed', ids: ['live-a1'] });
        });
        expect(await backend.readTurn('live-a1')).toMatchObject({
          state: 'ready',
          turn: { id: 'live-a1', items: [{ type: 'text', text: 'hello world' }] },
        });

        server.setRefuseStatus(403);
        server.closeAllSse();
        sync.nudgeOnline();

        await vi.waitFor(async () => {
          await expect(backend.readTurn('live-a1')).rejects.toBeInstanceOf(
            RoostCloudHistoryRequestError
          );
        });
        const requestsAfterRefusal = server.requests.length;
        await expect(backend.readHistoryCount()).rejects.toMatchObject({ status: 403 });
        expect(server.requests.length).toBe(requestsAfterRefusal);

        await vi.waitFor(async () => {
          const lease = await acquireRoostRemoteReadClient(cacheDbPath);
          try {
            const localStream = lease.client.stream(
              roostRemoteLocalStreamId(workspaceId, sessionId)
            );
            const history = NodeLodyHistory.readOnly(localStream);
            await history.catchUpIndex();
            expect(await history.readVisiblePrimaries()).toEqual([]);
          } finally {
            await lease.release();
          }
        });
      } finally {
        obs.unsubscribe();
        await backend.dispose?.();
        await sync.close();
      }
    } finally {
      await producer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces LRU room cap, skips pinned observed rooms, sweeps idle rooms via TestClock, and honors timeoutMs=0 without blocking', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lody-m6-cap-evict-'));
    const server = createFakeBackwardStreamServer();
    const workspaceId = 'ws-m6-cap' as WorkspaceId;
    const s1 = 'sess-cap-1' as SessionId;
    const s2 = 'sess-cap-2' as SessionId;
    const s3 = 'sess-cap-3' as SessionId;
    const sSlow = 'sess-slow-0' as SessionId;
    const producer = await createSeedProducer(dir, 44);
    const cacheDbPath = join(dir, 'roost-remote-cache.sqlite3');

    try {
      for (const [idx, sid] of [s1, s2, s3].entries()) {
        const w = producer.openStream(workspaceId, sid);
        await w.history.accept(
          {
            kind: 'message',
            businessId: `turn-${sid}`,
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson(makeTurn(`turn-${sid}`, 'user', `body ${sid}`, idx)),
          },
          { seal: true }
        );
        server.appendItems(workspaceId, sid, await w.pullChunk());
      }

      const program = Effect.scoped(
        Effect.gen(function* () {
          const sync = yield* makeRoostRemoteReadSync({
            workspaceId,
            streamsBaseUrl: server.baseUrl,
            webSocketEnabled: false,
            auth: () => Effect.succeed('tok-cap'),
            logger: getDefaultLogger(),
            fetch: server.fetch,
            dbPath: cacheDbPath,
            maxResidentRooms: 2,
            idleUnsubscribeMs: 1_000,
          });

          const count = async (h: RoostRemoteReadRoomHandle) =>
            (await h.history.readVisiblePrimaries()).length;
          // Rooms settle and close through real I/O, which the test clock does not
          // wait for, so advance it in steps. Each list read comes before the idle
          // deadline: one that renewed it would keep the room resident for good.
          const expectIdleRoomsReleased = Effect.fnUntraced(function* (sessionId: SessionId) {
            for (let step = 0; step < 100 && sync.activeRoomCount() > 0; step += 1) {
              yield* TestClock.adjust(Duration.millis(800));
              yield* sync.withRoom(sessionId, count, { list: 'replica' });
            }
            expect(sync.activeRoomCount()).toBe(0);
          });

          const unsub1 = yield* sync.subscribe(s1, () => {});
          yield* sync.withRoom(s1, async (h) => h.history.countVisiblePrimaries(10));
          yield* TestClock.adjust(Duration.millis(200));
          yield* sync.withRoom(s2, async (h) => h.history.countVisiblePrimaries(10));
          expect(sync.activeRoomCount()).toBe(2);

          yield* TestClock.adjust(Duration.millis(200));
          yield* sync.withRoom(s3, async (h) => h.history.countVisiblePrimaries(10));
          expect(sync.activeRoomCount()).toBe(2);

          yield* TestClock.adjust(Duration.millis(1_600));
          expect(sync.activeRoomCount()).toBe(1);

          unsub1();
          yield* expectIdleRoomsReleased(s1);

          const headGate = Promise.withResolvers<void>();
          server.setHeadGate(headGate.promise);
          const fromReplica = server.requests.length;
          expect(yield* sync.withRoom(s1, count, { list: 'replica' })).toBe(1);
          expect(sync.activeRoomCount()).toBe(0);
          expect(server.requests).toHaveLength(fromReplica);

          // Overlapping scans reuse pending work. While the network is held,
          // neither the third session nor repeat reads may displace a room.
          const counts = yield* Effect.all(
            [s1, s2, s3, s1, s2, s3].map((id) => sync.withRoom(id, count, { list: 'refresh' })),
            { concurrency: 'unbounded' }
          );
          expect(counts).toEqual([1, 1, 1, 1, 1, 1]);
          yield* Effect.promise(() => vi.waitFor(() => expect(sync.activeRoomCount()).toBe(2)));
          expect(
            new Set(server.requests.slice(fromReplica).map((req) => req.path)).size
          ).toBeLessThanOrEqual(2);
          const nonBlockingCount = yield* sync.withRoom(
            sSlow,
            async (h) => (await h.history.readVisiblePrimaries()).length,
            { timeoutMs: 0 }
          );
          expect(nonBlockingCount).toBe(0);
          headGate.resolve();
          yield* sync.withRoom(s3, count);
          yield* expectIdleRoomsReleased(s3);

          yield* sync.close;
        })
      ).pipe(Effect.provide(TestClock.layer()));

      await Effect.runPromise(program);
    } finally {
      await producer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recovers after transient boot 503, bounds hung reconnect by timeoutMs, and catches up after post-boot disconnect', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lody-m6-recover-'));
    const server = createFakeBackwardStreamServer();
    const workspaceId = 'ws-m6-recover' as WorkspaceId;
    const sessionId = 'sess-m6-recover' as SessionId;
    const producer = await createSeedProducer(dir, 45);
    const cacheDbPath = join(dir, 'roost-remote-cache.sqlite3');

    try {
      const writer = producer.openStream(workspaceId, sessionId);
      await writer.history.accept(
        {
          kind: 'message',
          businessId: 'rec-1',
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson(makeTurn('rec-1', 'user', 'initial turn', 0)),
        },
        { seal: true }
      );
      server.appendItems(workspaceId, sessionId, await writer.pullChunk());

      server.setRefuseStatus(503);
      const sync = new RoostRemoteReadSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-recover'),
        logger: getDefaultLogger(),
        fetch: server.fetch,
        dbPath: cacheDbPath,
        syncTimeoutMs: 2_000,
      });
      const factory = createDaemonRemoteRoostSessionHistoryFactory(
        () => sync,
        async () => {
          throw new Error('Unexpected RPC');
        }
      );
      const backend = await factory(makeFakeSessionDoc(sessionId), { historyBackend: 'roost' });
      try {
        await expect(backend.readTurn('rec-1')).rejects.toMatchObject({ status: 503 });

        server.setRefuseStatus(null);
        expect(await backend.readTurn('rec-1')).toMatchObject({
          state: 'ready',
          turn: { id: 'rec-1', items: [{ type: 'text', text: 'initial turn' }] },
        });

        server.setRefuseStatus(503);
        server.closeAllSse();
        await vi.waitFor(async () => {
          expect(await backend.waitUntilSynced({ timeoutMs: 250 })).toBe(false);
        });

        const hangGate = Promise.withResolvers<void>();
        server.setHeadGate(hangGate.promise);
        // A late health event from the refused reconnect can fail the first
        // waiter with 503 before the hung reconnect's timeout settles.
        await vi.waitFor(async () => {
          await expect(
            sync.withRoom(sessionId, async () => 'unreachable', { timeoutMs: 120 })
          ).rejects.toBeInstanceOf(RoostCloudHistoryTransportError);
        });
        server.setHeadGate(null);
        hangGate.resolve();

        const parent = await writer.history.latestSealedTurn();
        await writer.history.accept(
          {
            kind: 'message',
            businessId: 'rec-2',
            segmentId: 'primary',
            parents: parent ? [parent] : [],
            content: fromApplicationJson(makeTurn('rec-2', 'assistant', 'recovered turn', 1)),
          },
          { seal: true }
        );
        server.appendItems(workspaceId, sessionId, await writer.pullChunk());
        server.setRefuseStatus(null);

        expect(await backend.readTurn('rec-2')).toMatchObject({
          state: 'ready',
          turn: { id: 'rec-2', items: [{ type: 'text', text: 'recovered turn' }] },
        });
        expect(await backend.waitUntilSynced({ timeoutMs: 2_000 })).toBe(true);
      } finally {
        await backend.dispose?.();
        await sync.close();
      }
    } finally {
      await producer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips auto-read RPC on initialize, avoids unhandled rejections on detached observe, keeps resident timeoutMs=0 non-blocking, purges cold cache on disk, and drains close/403 join races', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lody-m6-hardening-'));
    const server = createFakeBackwardStreamServer();
    const workspaceId = 'ws-m6-hardening' as WorkspaceId;
    const sessionId = 'sess-m6-hardening' as SessionId;
    const producer = await createSeedProducer(dir, 46);
    const cacheDbPath = join(dir, 'roost-remote-cache.sqlite3');

    try {
      const writer = producer.openStream(workspaceId, sessionId);
      let idx = 0;
      for (const chunkSize of [5, 20, 20]) {
        for (let i = 0; i < chunkSize; i += 1) {
          const id = `h-${String(idx).padStart(2, '0')}`;
          const parent = await writer.history.latestSealedTurn();
          await writer.history.accept(
            {
              kind: 'message',
              businessId: id,
              segmentId: 'primary',
              parents: parent ? [parent] : [],
              content: fromApplicationJson({
                ...makeTurn(id, 'user', `Turn ${idx}`, idx),
                status: 'pending',
              }),
            },
            { seal: true }
          );
          idx += 1;
        }
        server.appendItems(workspaceId, sessionId, await writer.pullChunk());
      }

      const rpcCalls: string[] = [];
      let activeSync: RoostRemoteReadSyncLegacy | undefined = new RoostRemoteReadSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-harden'),
        logger: getDefaultLogger(),
        fetch: server.fetch,
        dbPath: cacheDbPath,
      });
      const factory = createDaemonRemoteRoostSessionHistoryFactory(
        () => activeSync,
        async () => {
          rpcCalls.push('unexpected-rpc');
          throw new Error('Owner machine is offline');
        }
      );

      const backend = await factory(makeFakeSessionDoc(sessionId), { historyBackend: 'roost' });
      await backend.initialize({ skipAutoRead: false });
      expect(rpcCalls).toEqual([]);

      const warmed = await backend.history.readLatestDirectoryPage!(20);
      expect(warmed.rows).toHaveLength(20);
      const backwardBeforeZero = server.requests.filter((r) => r.direction === 'backward').length;
      // The already-open reader would normally backfill all 45 rows. A list
      // may inspect the existing 40 but must not start the next backward read.
      expect(await isSessionReplicaBusy(backend, { list: 'replica' })).toBe(false);
      const nonBlockingBackend = await factory(makeFakeSessionDoc(sessionId, 0), {
        historyBackend: 'roost',
      });
      const nonBlockingPage = await nonBlockingBackend.history.readLatestDirectoryPage!(200);
      expect(nonBlockingPage.rows).toHaveLength(40);
      expect(server.requests.filter((r) => r.direction === 'backward').length).toBe(
        backwardBeforeZero
      );
      await nonBlockingBackend.dispose?.();

      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        const previousSync = activeSync;
        activeSync = undefined;
        const unsub = backend.subscribeHistory(() => {});
        await new Promise<void>((resolve) => setImmediate(resolve));
        await new Promise<void>((resolve) => setImmediate(resolve));
        unsub();
        expect(unhandled).toEqual([]);
        activeSync = previousSync;
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }

      await backend.dispose?.();
      await activeSync.close();

      const coldSync = new RoostRemoteReadSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-cold'),
        logger: getDefaultLogger(),
        fetch: server.fetch,
        dbPath: cacheDbPath,
      });
      try {
        coldSync.purgeSession(sessionId);
        await vi.waitFor(async () => {
          const lease = await acquireRoostRemoteReadClient(cacheDbPath);
          try {
            const history = NodeLodyHistory.readOnly(
              lease.client.stream(roostRemoteLocalStreamId(workspaceId, sessionId))
            );
            await history.catchUpIndex();
            expect(await history.readVisiblePrimaries()).toEqual([]);
          } finally {
            await lease.release();
          }
        });
      } finally {
        await coldSync.close();
      }

      const clientGate = Promise.withResolvers<void>();
      const raceSync = new RoostRemoteReadSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-race'),
        logger: getDefaultLogger(),
        fetch: server.fetch,
        acquireClient: async () => {
          await clientGate.promise;
          return acquireRoostRemoteReadClient(cacheDbPath);
        },
      });
      const pendingRead = raceSync.withRoom(sessionId, async () => 'ok');
      const closing = raceSync.close();
      clientGate.resolve();
      await expect(pendingRead).rejects.toBeInstanceOf(RoostCloudHistoryTransportError);
      await closing;
      expect(raceSync.activeRoomCount()).toBe(0);

      const refusedSync = new RoostRemoteReadSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.fail(new RoostCloudHistoryRequestError(403)),
        logger: getDefaultLogger(),
        fetch: server.fetch,
        dbPath: cacheDbPath,
      });
      try {
        await expect(refusedSync.withRoom(sessionId, async () => 'ok')).rejects.toBeInstanceOf(
          RoostCloudHistoryRequestError
        );
        await vi.waitFor(() => {
          expect(refusedSync.activeRoomCount()).toBe(0);
        });
      } finally {
        await refusedSync.close();
      }
    } finally {
      await producer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recovers from DurableReleaseFailure via retryRelease and serializes concurrent stalled reconnects without aborting reads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lody-m6-release-recover-'));
    const server = createFakeBackwardStreamServer();
    const workspaceId = 'ws-m6-release' as WorkspaceId;
    const sessionId = 'sess-m6-release' as SessionId;
    const producer = await createSeedProducer(dir, 47);
    const cacheDbPath = join(dir, 'roost-remote-cache.sqlite3');

    try {
      const writer = producer.openStream(workspaceId, sessionId);
      await writer.history.accept(
        {
          kind: 'message',
          businessId: 'rel-1',
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson(makeTurn('rel-1', 'user', 'before stall', 0)),
        },
        { seal: true }
      );
      server.appendItems(workspaceId, sessionId, await writer.pullChunk());

      let ignoreAbortGate: PromiseWithResolvers<void> | undefined;
      let hungRequestEntered: PromiseWithResolvers<void> | undefined;
      const wrappedFetch: typeof fetch = async (input, init) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        );
        if (ignoreAbortGate && url.searchParams.get('live') !== 'sse') {
          const gate = ignoreAbortGate;
          ignoreAbortGate = undefined;
          hungRequestEntered?.resolve();
          await gate.promise;
          return new Response(JSON.stringify({ error: 'late-503' }), { status: 503 });
        }
        return await server.fetch(input, init);
      };

      const sync = new RoostRemoteReadSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-rel'),
        logger: getDefaultLogger(),
        fetch: wrappedFetch,
        dbPath: cacheDbPath,
        releaseTimeoutMs: 60,
        syncTimeoutMs: 2_000,
      });
      const factory = createDaemonRemoteRoostSessionHistoryFactory(
        () => sync,
        async () => {
          throw new Error('Unexpected RPC');
        }
      );
      const backend = await factory(makeFakeSessionDoc(sessionId), { historyBackend: 'roost' });
      const obs = backend.history.observe(() => {});
      try {
        await obs.initial;

        const releaseGate = Promise.withResolvers<void>();
        ignoreAbortGate = releaseGate;
        hungRequestEntered = Promise.withResolvers<void>();
        const hungSync = backend.waitUntilSynced({ timeoutMs: 40 });
        await hungRequestEntered.promise;
        expect(await hungSync).toBe(false);

        server.setRefuseStatus(503);
        server.errorAllSse();
        await vi.waitFor(async () => {
          await expect(
            sync.withRoom(sessionId, async () => 'blocked', { timeoutMs: 250 })
          ).rejects.toBeInstanceOf(RoostCloudHistoryTransportError);
        });

        const parent = await writer.history.latestSealedTurn();
        await writer.history.accept(
          {
            kind: 'message',
            businessId: 'rel-2',
            segmentId: 'primary',
            parents: parent ? [parent] : [],
            content: fromApplicationJson(makeTurn('rel-2', 'assistant', 'after retryRelease', 1)),
          },
          { seal: true }
        );
        server.appendItems(workspaceId, sessionId, await writer.pullChunk());
        server.setRefuseStatus(null);
        releaseGate.resolve();

        await vi.waitFor(async () => {
          expect(await backend.readTurn('rel-2')).toMatchObject({
            state: 'ready',
            turn: { id: 'rel-2', items: [{ type: 'text', text: 'after retryRelease' }] },
          });
        });

        server.setRefuseStatus(503);
        server.closeAllSse();
        expect(await backend.waitUntilSynced({ timeoutMs: 250 })).toBe(false);
        await expect(backend.readTurn('rel-2')).rejects.toMatchObject({ status: 503 });

        server.setRefuseStatus(null);
        sync.nudgeOnline();
        const [r1, r2, r3, synced] = await Promise.all([
          backend.readTurn('rel-2'),
          backend.readTurn('rel-1'),
          backend.readTurn('rel-2'),
          backend.waitUntilSynced({ timeoutMs: 2_000 }),
        ]);
        expect(r1).toMatchObject({ state: 'ready', turn: { id: 'rel-2' } });
        expect(r2).toMatchObject({ state: 'ready', turn: { id: 'rel-1' } });
        expect(r3).toMatchObject({ state: 'ready', turn: { id: 'rel-2' } });
        expect(synced).toBe(true);
      } finally {
        obs.unsubscribe();
        await backend.dispose?.();
        await sync.close().catch(async (error: unknown) => {
          const releaseSettled = pendingRoostHandleRelease(error);
          if (!releaseSettled) throw error;
          expect((error as RoostSyncDrainIncompleteError).phases).toEqual(['lease-release']);
          expect(await releaseSettled).toBe(true);
        });
      }
    } finally {
      await producer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recovers from non-space-fenced HTTP 410 cursor compaction and bounded 403 refusal cooldown without restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lody-m6-410-403-'));
    const server = createFakeBackwardStreamServer();
    const workspaceId = 'ws-m6-refusal-recover' as WorkspaceId;
    const sessionId = 'sess-m6-refusal-recover' as SessionId;
    const producer = await createSeedProducer(dir, 48);
    const cacheDbPath = join(dir, 'roost-remote-cache.sqlite3');

    try {
      const writer = producer.openStream(workspaceId, sessionId);
      await writer.history.accept(
        {
          kind: 'message',
          businessId: 'g-1',
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson(makeTurn('g-1', 'user', 'first turn', 0)),
        },
        { seal: true }
      );
      server.appendItems(workspaceId, sessionId, await writer.pullChunk());

      const program = Effect.scoped(
        Effect.gen(function* () {
          const sync = yield* makeRoostRemoteReadSync({
            workspaceId,
            streamsBaseUrl: server.baseUrl,
            webSocketEnabled: false,
            auth: () => Effect.succeed('tok-410'),
            logger: getDefaultLogger(),
            fetch: server.fetch,
            dbPath: cacheDbPath,
            refusalCooldownMs: 1_000,
          });

          expect(
            yield* sync.withRoom(sessionId, async (h) => h.history.countVisiblePrimaries(10))
          ).toBe(1);

          server.setRefuseStatus(410);
          server.errorAllSse();
          const goneExit = yield* Effect.exit(
            sync.withRoom(sessionId, async () => 'gone', { sync: true, timeoutMs: 500 })
          );
          expect(goneExit._tag).toBe('Failure');

          const parent = yield* Effect.promise(() => writer.history.latestSealedTurn());
          yield* Effect.promise(() =>
            writer.history.accept(
              {
                kind: 'message',
                businessId: 'g-2',
                segmentId: 'primary',
                parents: parent ? [parent] : [],
                content: fromApplicationJson(makeTurn('g-2', 'assistant', 'after 410 reset', 1)),
              },
              { seal: true }
            )
          );
          server.appendItems(
            workspaceId,
            sessionId,
            yield* Effect.promise(() => writer.pullChunk())
          );
          server.setRefuseStatus(null);
          expect(
            yield* sync.withRoom(sessionId, async (h) => h.history.countVisiblePrimaries(10))
          ).toBe(2);

          server.setRefuseStatus(403);
          server.errorAllSse();
          const refusedExit = yield* Effect.exit(
            sync.withRoom(sessionId, async () => 'refused', { sync: true, timeoutMs: 500 })
          );
          expect(refusedExit._tag).toBe('Failure');
          const reqCountAtRefusal = server.requests.length;
          const cachedRefusalExit = yield* Effect.exit(
            sync.withRoom(sessionId, async () => 'still-refused', { timeoutMs: 500 })
          );
          expect(cachedRefusalExit._tag).toBe('Failure');
          expect(server.requests.length).toBe(reqCountAtRefusal);

          server.setRefuseStatus(null);
          yield* TestClock.adjust(Duration.millis(1_100));
          expect(
            yield* sync.withRoom(sessionId, async (h) => h.history.countVisiblePrimaries(10))
          ).toBe(2);

          server.setRefuseStatus(403);
          server.errorAllSse();
          yield* Effect.exit(
            sync.withRoom(sessionId, async () => 'refused-2', { sync: true, timeoutMs: 500 })
          );
          server.setRefuseStatus(null);
          yield* sync.nudgeOnline;
          expect(
            yield* sync.withRoom(sessionId, async (h) => h.history.countVisiblePrimaries(10))
          ).toBe(2);

          yield* sync.close;
        })
      ).pipe(Effect.provide(TestClock.layer()));

      await Effect.runPromise(program);
    } finally {
      await producer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves read-your-writes for RPC retries & steer fallback, backfills readNewerDirectoryPage & id: cursors, and serializes 404 backward-state init', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lody-m6-ryw-forward-404-'));
    const server = createFakeBackwardStreamServer();
    const workspaceId = 'ws-m6-ryw' as WorkspaceId;
    const forwardSessionId = 'sess-m6-forward' as SessionId;
    const emptySessionId = 'sess-m6-empty-404' as SessionId;
    const producer = await createSeedProducer(dir, 49);
    const cacheDbPath = join(dir, 'roost-remote-cache.sqlite3');

    try {
      const writer = producer.openStream(workspaceId, forwardSessionId);
      let idx = 0;
      let t02PhysicalHex = '';
      for (const chunkSize of [5, 20, 20]) {
        for (let i = 0; i < chunkSize; i += 1) {
          const id = `f-${String(idx).padStart(2, '0')}`;
          const parent = await writer.history.latestSealedTurn();
          const created = await writer.history.accept(
            {
              kind: 'message',
              businessId: id,
              segmentId: 'primary',
              parents: parent ? [parent] : [],
              content: fromApplicationJson(
                makeTurn(id, idx % 2 === 0 ? 'user' : 'assistant', `Turn ${idx}`, idx)
              ),
            },
            { seal: true }
          );
          if (id === 'f-02') t02PhysicalHex = Buffer.from(created.turnId).toString('hex');
          idx += 1;
        }
        server.appendItems(workspaceId, forwardSessionId, await writer.pullChunk());
      }

      const sync1 = new RoostRemoteReadSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-forward'),
        logger: getDefaultLogger(),
        fetch: server.fetch,
        dbPath: cacheDbPath,
      });
      const factory1 = createDaemonRemoteRoostSessionHistoryFactory(
        () => sync1,
        async () => {
          throw new Error('Unexpected RPC');
        }
      );
      const fwdBackend = await factory1(makeFakeSessionDoc(forwardSessionId), {
        historyBackend: 'roost',
      });
      try {
        const tailPage = await fwdBackend.history.readLatestDirectoryPage!(20);
        expect(tailPage.rows[0]?.turnId).toBe('f-25');
        const newerPage = await fwdBackend.history.readNewerDirectoryPage!(t02PhysicalHex, 10);
        expect(newerPage.rows.map((r) => r.turnId)).toEqual([
          'f-03',
          'f-04',
          'f-05',
          'f-06',
          'f-07',
          'f-08',
          'f-09',
          'f-10',
          'f-11',
          'f-12',
        ]);
      } finally {
        await fwdBackend.dispose?.();
        await sync1.close();
      }

      const idCursorCachePath = join(dir, 'roost-remote-id-cursor.sqlite3');
      const syncId = new RoostRemoteReadSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-id-cursor'),
        logger: getDefaultLogger(),
        fetch: server.fetch,
        dbPath: idCursorCachePath,
      });
      const idBackend = await createDaemonRemoteRoostSessionHistoryFactory(
        () => syncId,
        async () => {
          throw new Error('Unexpected RPC');
        }
      )(makeFakeSessionDoc(forwardSessionId), { historyBackend: 'roost' });
      try {
        await idBackend.history.readLatestDirectoryPage!(20);
        const olderFromId = await idBackend.history.readOlderDirectoryPage!('id:f-04', 5);
        expect(olderFromId.rows.map((r) => r.turnId)).toEqual(['f-00', 'f-01', 'f-02', 'f-03']);
      } finally {
        await idBackend.dispose?.();
        await syncId.close();
      }

      const ownerTurns = new Map<string, SessionHistoryInput>();
      let ownerOnline = true;
      const syncRyw = new RoostRemoteReadSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-ryw'),
        logger: getDefaultLogger(),
        fetch: server.fetch,
        dbPath: join(dir, 'roost-remote-ryw.sqlite3'),
      });
      const rywFactory = createDaemonRemoteRoostSessionHistoryFactory(
        () => syncRyw,
        async () =>
          ({
            kind: 'roost',
            appendHistoryTurn: async (entry: SessionHistoryInput) => {
              if (!ownerOnline) throw new Error('Owner offline');
              ownerTurns.set(entry.id, structuredClone(entry));
            },
            applyHistoryAction: async (action: {
              kind: string;
              turnId?: string;
              status?: string;
            }) => {
              if (!ownerOnline) throw new Error('Owner offline');
              if (action.kind === 'user-status' && action.turnId) {
                const existing = ownerTurns.get(action.turnId);
                if (existing) {
                  ownerTurns.set(action.turnId, {
                    ...existing,
                    status: action.status as SessionHistoryInput['status'],
                  });
                  return { matched: true };
                }
              }
              return { matched: false };
            },
            readTurn: async (turnId: string) => {
              if (!ownerOnline) throw new Error('Owner offline');
              const turn = ownerTurns.get(turnId);
              return turn
                ? { state: 'ready' as const, turn: structuredClone(turn) }
                : { state: 'missing' as const };
            },
            readTurnOutput: async (userTurnId: string) => {
              if (!ownerOnline) throw new Error('Owner offline');
              const turn = ownerTurns.get(userTurnId);
              return turn ? [structuredClone(turn)] : [];
            },
            history: {
              readMetadata: async () => {
                if (!ownerOnline) throw new Error('Owner offline');
                return [...ownerTurns.values()].map((turn) => ({
                  id: turn.id,
                  role: turn.role,
                  timestamp: turn.timestamp,
                  ...(turn.status !== undefined ? { status: turn.status } : {}),
                }));
              },
            },
            dispose: async () => {},
          }) as unknown as SessionBackend
      );

      const rywBackend1 = await rywFactory(makeFakeSessionDoc(emptySessionId), {
        historyBackend: 'roost',
      });
      const rywBackend2 = await rywFactory(makeFakeSessionDoc(emptySessionId), {
        historyBackend: 'roost',
      });
      try {
        const [p1, p2] = await Promise.all([
          rywBackend1.history.readLatestDirectoryPage!(20),
          rywBackend2.history.readLatestDirectoryPage!(20),
        ]);
        expect(p1.rows).toEqual([]);
        expect(p2.rows).toEqual([]);

        const steerTurn: SessionHistoryInput = {
          ...makeTurn('u-ryw-1', 'user', 'queued steer', 0),
          status: 'pending_apply',
        };
        await rywBackend1.appendHistoryTurn(steerTurn);
        expect(await rywBackend2.readHistoryEntry?.('u-ryw-1')).toMatchObject({
          id: 'u-ryw-1',
          status: 'pending_apply',
        });
        expect(await rywBackend2.readTurnOutput('u-ryw-1')).toMatchObject([{ id: 'u-ryw-1' }]);
        expect(await rywBackend2.history.readMetadata?.()).toMatchObject([
          { id: 'u-ryw-1', role: 'user', status: 'pending_apply' },
        ]);

        await rywBackend1.applyHistoryAction({
          kind: 'user-status',
          turnId: 'u-ryw-1',
          status: 'pending',
          onlyPendingApply: true,
        });
        expect(await rywBackend1.readHistoryEntry?.('u-ryw-1')).toMatchObject({
          id: 'u-ryw-1',
          status: 'pending',
        });

        ownerOnline = false;
        expect(await rywBackend1.readTurn('u-ryw-1')).toEqual({ state: 'missing' });
      } finally {
        await rywBackend1.dispose?.();
        await rywBackend2.dispose?.();
        await syncRyw.close();
      }

      const emptyRetrySessionId = 'sess-m6-empty-404-retry' as SessionId;
      const retry404DbPath = join(dir, 'roost-remote-404-retry.sqlite3');
      let failFirstBackwardWrite = true;
      const sync404 = new RoostRemoteReadSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-404-retry'),
        logger: getDefaultLogger(),
        fetch: server.fetch,
        acquireClient: async () => {
          const lease = await acquireRoostRemoteReadClient(retry404DbPath);
          const wrappedClient = new Proxy(lease.client, {
            get(target, prop, receiver) {
              if (prop === 'stream') {
                return (streamId: string) => {
                  const stream = target.stream(streamId);
                  return new Proxy(stream, {
                    get(sTarget, sProp, sReceiver) {
                      if (sProp === 'compareAndWriteIndex') {
                        return async (...args: Parameters<typeof sTarget.compareAndWriteIndex>) => {
                          if (failFirstBackwardWrite) {
                            failFirstBackwardWrite = false;
                            throw new Error('Transient SQLite busy');
                          }
                          return await sTarget.compareAndWriteIndex(...args);
                        };
                      }
                      const value = Reflect.get(sTarget, sProp, sReceiver);
                      return typeof value === 'function' ? value.bind(sTarget) : value;
                    },
                  });
                };
              }
              const value = Reflect.get(target, prop, receiver);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
          return { client: wrappedClient, release: () => lease.release() };
        },
      });
      const backend404 = await createDaemonRemoteRoostSessionHistoryFactory(
        () => sync404,
        async () => {
          throw new Error('Unexpected RPC');
        }
      )(makeFakeSessionDoc(emptyRetrySessionId), { historyBackend: 'roost' });
      try {
        await expect(backend404.history.readLatestDirectoryPage!(20)).rejects.toBeInstanceOf(
          RoostCloudHistoryTransportError
        );
        const backwardAfterFailedInit = server.requests.filter(
          (r) => r.direction === 'backward' && r.path.includes(emptyRetrySessionId)
        ).length;
        const page = await backend404.history.readLatestDirectoryPage!(20);
        expect(page.rows).toEqual([]);
        expect(
          server.requests.filter(
            (r) => r.direction === 'backward' && r.path.includes(emptyRetrySessionId)
          )
        ).toHaveLength(backwardAfterFailedInit);
      } finally {
        await backend404.dispose?.();
        await sync404.close();
      }
    } finally {
      await producer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('guards live replacement cache from stale room failures, bounds persistent 410 observer retries, and drains caller backward writes before purge', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lody-m6-fix2-hardening-'));
    const server = createFakeBackwardStreamServer();
    const workspaceId = 'ws-m6-fix2' as WorkspaceId;
    const staleSessionId = 'sess-m6-stale-r1' as SessionId;
    const cold410SessionId = 'sess-m6-cold-410' as SessionId;
    const warm410SessionId = 'sess-m6-warm-410' as SessionId;
    const drainSessionId = 'sess-m6-drain-bw' as SessionId;
    const producer = await createSeedProducer(dir, 50);

    try {
      const seedChunked = async (sid: SessionId, chunkSizes: readonly number[]) => {
        const w = producer.openStream(workspaceId, sid);
        let idx = 0;
        for (const size of chunkSizes) {
          for (let i = 0; i < size; i += 1) {
            const id = `${sid}-t-${String(idx).padStart(2, '0')}`;
            const parent = await w.history.latestSealedTurn();
            await w.history.accept(
              {
                kind: 'message',
                businessId: id,
                segmentId: 'primary',
                parents: parent ? [parent] : [],
                content: fromApplicationJson(makeTurn(id, 'user', `Turn ${idx}`, idx)),
              },
              { seal: true }
            );
            idx += 1;
          }
          server.appendItems(workspaceId, sid, await w.pullChunk());
        }
      };

      await seedChunked(staleSessionId, [5, 20, 20]);
      await seedChunked(warm410SessionId, [1]);
      await seedChunked(drainSessionId, [5, 20, 20]);

      const staleGate = Promise.withResolvers<void>();
      let armStaleBackwardGate = false;
      const staleBackwardEntered = Promise.withResolvers<void>();
      const staleFetch: typeof fetch = async (input, init) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        );
        if (
          armStaleBackwardGate &&
          url.pathname.includes(staleSessionId) &&
          url.searchParams.get('direction') === 'backward' &&
          url.searchParams.get('before') !== null
        ) {
          armStaleBackwardGate = false;
          staleBackwardEntered.resolve();
          await staleGate.promise;
          return new Response(JSON.stringify({ error: 'gone' }), { status: 410 });
        }
        return await server.fetch(input, init);
      };

      const staleDbPath = join(dir, 'stale-r1.sqlite3');
      const syncStale = new RoostRemoteReadSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-stale'),
        logger: getDefaultLogger(),
        fetch: staleFetch,
        dbPath: staleDbPath,
        releaseTimeoutMs: 100,
        syncTimeoutMs: 2_000,
      });
      try {
        expect(
          await syncStale.withRoom(staleSessionId, (h) => h.history.countVisiblePrimaries(50))
        ).toBe(40);

        armStaleBackwardGate = true;
        const staleBackfillOutcome = syncStale
          .withRoom(staleSessionId, (h) => h.ensureBackfilledToStart())
          .then(
            () => 'ok' as const,
            (error) => error as Error
          );
        await staleBackwardEntered.promise;

        server.setRefuseStatus(410);
        server.errorAllSse();
        await expect(
          syncStale.withRoom(staleSessionId, async () => 'gone', { sync: true, timeoutMs: 500 })
        ).rejects.toThrow();

        server.setRefuseStatus(null);
        expect(
          await syncStale.withRoom(staleSessionId, (h) => h.history.countVisiblePrimaries(50))
        ).toBe(40);

        staleGate.resolve();
        expect(await staleBackfillOutcome).toBeInstanceOf(Error);

        expect(await syncStale.syncSession(staleSessionId, { timeoutMs: 1_000 })).toBe(true);
        expect(syncStale.activeRoomCount()).toBe(1);
        expect(
          await syncStale.withRoom(staleSessionId, (h) => h.history.countVisiblePrimaries(50))
        ).toBe(40);
      } finally {
        await syncStale.close();
      }

      const loopDbPath = join(dir, 'loop-410.sqlite3');
      const loopProgram = Effect.scoped(
        Effect.gen(function* () {
          const sync = yield* makeRoostRemoteReadSync({
            workspaceId,
            streamsBaseUrl: server.baseUrl,
            webSocketEnabled: false,
            auth: () => Effect.succeed('tok-410-loop'),
            logger: getDefaultLogger(),
            fetch: server.fetch,
            dbPath: loopDbPath,
            refusalCooldownMs: 1_000,
          });

          let coldStructures = 0;
          const unsubCold = yield* sync.subscribe(cold410SessionId, (change) => {
            if (change.kind === 'structure') coldStructures += 1;
          });
          server.setRefuseStatus(410);
          const coldExit = yield* Effect.exit(
            sync.withRoom(cold410SessionId, async () => 'unreachable', { timeoutMs: 500 })
          );
          expect(coldExit._tag).toBe('Failure');
          const reqsAfterCold410 = server.requests.filter((r) =>
            r.path.includes(cold410SessionId)
          ).length;
          const coldSecondExit = yield* Effect.exit(
            sync.withRoom(cold410SessionId, async () => 'still-refused', { timeoutMs: 500 })
          );
          expect(coldSecondExit._tag).toBe('Failure');
          expect(server.requests.filter((r) => r.path.includes(cold410SessionId)).length).toBe(
            reqsAfterCold410
          );
          expect(coldStructures).toBe(0);
          unsubCold();

          server.setRefuseStatus(null);
          expect(
            yield* sync.withRoom(warm410SessionId, (h) => h.history.countVisiblePrimaries(10))
          ).toBe(1);

          let warmStructureEvents = 0;
          let observerReads = 0;
          const observerRetried = Promise.withResolvers<void>();
          const unsubWarm = yield* sync.subscribe(warm410SessionId, (change) => {
            if (change.kind === 'structure') {
              warmStructureEvents += 1;
              if (warmStructureEvents <= 5) {
                observerReads += 1;
                void Effect.runPromise(
                  sync
                    .withRoom(warm410SessionId, (h) => h.history.countVisiblePrimaries(10), {
                      timeoutMs: 500,
                    })
                    .pipe(Effect.exit)
                ).finally(() => {
                  observerRetried.resolve();
                });
              }
            }
          });

          server.setRefuseStatus(410);
          server.errorAllSse();
          const warmFirstExit = yield* Effect.exit(
            sync.withRoom(warm410SessionId, async () => 'gone', { sync: true, timeoutMs: 500 })
          );
          expect(warmFirstExit._tag).toBe('Failure');
          yield* Effect.promise(() => observerRetried.promise);

          const warmReqsLatched = server.requests.filter((r) =>
            r.path.includes(warm410SessionId)
          ).length;
          const warmThirdExit = yield* Effect.exit(
            sync.withRoom(warm410SessionId, async () => 'refused-after-reset', { timeoutMs: 500 })
          );
          expect(warmThirdExit._tag).toBe('Failure');
          expect(server.requests.filter((r) => r.path.includes(warm410SessionId)).length).toBe(
            warmReqsLatched
          );
          expect(warmStructureEvents).toBe(1);
          expect(observerReads).toBe(1);

          server.setRefuseStatus(null);
          yield* TestClock.adjust(Duration.millis(1_100));
          expect(
            yield* sync.withRoom(warm410SessionId, (h) => h.history.countVisiblePrimaries(10))
          ).toBe(1);

          unsubWarm();
          yield* sync.close;
        })
      ).pipe(Effect.provide(TestClock.layer()));
      await Effect.runPromise(loopProgram);

      const drainDbPath = join(dir, 'drain-bw.sqlite3');
      let gateNextImport = false;
      const backwardImportEntered = Promise.withResolvers<void>();
      const allowBackwardImportFinish = Promise.withResolvers<void>();
      let purgeStreamInvoked = false;

      const syncDrain = new RoostRemoteReadSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-drain'),
        logger: getDefaultLogger(),
        fetch: server.fetch,
        acquireClient: async () => {
          const lease = await acquireRoostRemoteReadClient(drainDbPath);
          const wrappedClient = new Proxy(lease.client, {
            get(target, prop, receiver) {
              if (prop === 'purgeStream') {
                return async (...args: Parameters<typeof target.purgeStream>) => {
                  purgeStreamInvoked = true;
                  return await target.purgeStream(...args);
                };
              }
              if (prop === 'stream') {
                return (streamId: string) => {
                  const stream = target.stream(streamId);
                  return new Proxy(stream, {
                    get(sTarget, sProp, sReceiver) {
                      if (sProp === 'importRemoteBatch') {
                        return async (...args: Parameters<typeof sTarget.importRemoteBatch>) => {
                          if (gateNextImport) {
                            gateNextImport = false;
                            backwardImportEntered.resolve();
                            await allowBackwardImportFinish.promise;
                            return await sTarget.importRemoteBatch(args[0], args[1]);
                          }
                          return await sTarget.importRemoteBatch(...args);
                        };
                      }
                      const value = Reflect.get(sTarget, sProp, sReceiver);
                      return typeof value === 'function' ? value.bind(sTarget) : value;
                    },
                  });
                };
              }
              const value = Reflect.get(target, prop, receiver);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
          return { client: wrappedClient, release: () => lease.release() };
        },
      });
      try {
        expect(
          await syncDrain.withRoom(drainSessionId, (h) => h.history.countVisiblePrimaries(50))
        ).toBe(40);

        gateNextImport = true;
        const backfillOutcome = syncDrain
          .withRoom(drainSessionId, (h) => h.ensureBackfilledToStart())
          .then(
            () => 'ok' as const,
            (error) => error as Error
          );
        await backwardImportEntered.promise;

        syncDrain.purgeSession(drainSessionId);
        await Promise.resolve();
        await Promise.resolve();
        expect(purgeStreamInvoked).toBe(false);

        allowBackwardImportFinish.resolve();
        expect(await backfillOutcome).toBeInstanceOf(Error);

        await vi.waitFor(() => {
          expect(purgeStreamInvoked).toBe(true);
        });

        const inspectLease = await acquireRoostRemoteReadClient(drainDbPath);
        try {
          const localStream = inspectLease.client.stream(
            roostRemoteLocalStreamId(workspaceId, drainSessionId)
          );
          const history = NodeLodyHistory.readOnly(localStream);
          await history.catchUpIndex();
          expect(await history.readVisiblePrimaries()).toEqual([]);
          const physicalStreamId = getLoroSessionHistoryStreamId(workspaceId, drainSessionId);
          const remoteId = roostStreamsSyncRemoteId(LORO_STREAMS_BUCKET_ID, physicalStreamId);
          const [rawBack] = await localStream.readIndex([
            { table: ROOST_REMOTE_BACKWARD_STATE_TABLE, key: remoteId },
          ]);
          expect(rawBack ?? null).toBeNull();
        } finally {
          await inspectLease.release();
        }
      } finally {
        await syncDrain.close();
      }

      const stalledDbPath = join(dir, 'stalled-close.sqlite3');
      const stalledImportEntered = Promise.withResolvers<void>();
      const releaseStalledImport = Promise.withResolvers<void>();
      let armStalledImport = false;
      let stalledLeaseReleased = false;

      const stalledProgram = Effect.scoped(
        Effect.gen(function* () {
          const sync = yield* makeRoostRemoteReadSync({
            workspaceId,
            streamsBaseUrl: server.baseUrl,
            webSocketEnabled: false,
            auth: () => Effect.succeed('tok-stalled'),
            logger: getDefaultLogger(),
            fetch: server.fetch,
            releaseTimeoutMs: 60,
            acquireClient: async () => {
              const lease = await acquireRoostRemoteReadClient(stalledDbPath);
              const wrappedClient = new Proxy(lease.client, {
                get(target, prop, receiver) {
                  if (prop === 'stream') {
                    return (streamId: string) => {
                      const stream = target.stream(streamId);
                      return new Proxy(stream, {
                        get(sTarget, sProp, sReceiver) {
                          if (sProp === 'importRemoteBatch') {
                            return async (
                              ...args: Parameters<typeof sTarget.importRemoteBatch>
                            ) => {
                              if (armStalledImport) {
                                armStalledImport = false;
                                stalledImportEntered.resolve();
                                await releaseStalledImport.promise;
                                return await sTarget.importRemoteBatch(args[0], args[1]);
                              }
                              return await sTarget.importRemoteBatch(...args);
                            };
                          }
                          const value = Reflect.get(sTarget, sProp, sReceiver);
                          return typeof value === 'function' ? value.bind(sTarget) : value;
                        },
                      });
                    };
                  }
                  const value = Reflect.get(target, prop, receiver);
                  return typeof value === 'function' ? value.bind(target) : value;
                },
              });
              return {
                client: wrappedClient,
                release: async () => {
                  stalledLeaseReleased = true;
                  await lease.release();
                },
              };
            },
          });

          expect(
            yield* sync.withRoom(drainSessionId, (h) => h.history.countVisiblePrimaries(50))
          ).toBe(40);

          armStalledImport = true;
          const backfillFiber = yield* sync
            .withRoom(drainSessionId, (h) => h.ensureBackfilledToStart())
            .pipe(Effect.exit, Effect.forkChild);
          yield* Effect.promise(() => stalledImportEntered.promise);

          const closeFiber = yield* sync.close.pipe(Effect.forkChild);
          yield* TestClock.adjust(Duration.millis(200));
          const closeExit = yield* Fiber.await(closeFiber);
          expect(Exit.isFailure(closeExit)).toBe(true);
          expect(stalledLeaseReleased).toBe(true);

          releaseStalledImport.resolve();
          yield* Fiber.join(backfillFiber);
        })
      ).pipe(Effect.provide(TestClock.layer()));
      try {
        await Effect.runPromise(stalledProgram);
      } finally {
        releaseStalledImport.resolve();
      }

      const legacyStallDbPath = join(dir, 'legacy-stalled-save.sqlite3');
      const legacyStallSessionId = 'sess-m6-legacy-stall-404' as SessionId;
      const legacySaveEntered = Promise.withResolvers<void>();
      const releaseLegacySave = Promise.withResolvers<void>();
      let legacyLeaseReleased = false;
      const extraPoolLease = await acquireRoostRemoteReadClient(legacyStallDbPath);
      const syncLegacyStall = new RoostRemoteReadSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-legacy-stall'),
        logger: getDefaultLogger(),
        fetch: server.fetch,
        releaseTimeoutMs: 60,
        acquireClient: async () => {
          const lease = await acquireRoostRemoteReadClient(legacyStallDbPath);
          const wrappedClient = new Proxy(lease.client, {
            get(target, prop, receiver) {
              if (prop === 'stream') {
                return (streamId: string) => {
                  const stream = target.stream(streamId);
                  return new Proxy(stream, {
                    get(sTarget, sProp, sReceiver) {
                      if (sProp === 'compareAndWriteIndex') {
                        return async (...args: Parameters<typeof sTarget.compareAndWriteIndex>) => {
                          legacySaveEntered.resolve();
                          await releaseLegacySave.promise;
                          return await sTarget.compareAndWriteIndex(args[0], args[1]);
                        };
                      }
                      const value = Reflect.get(sTarget, sProp, sReceiver);
                      return typeof value === 'function' ? value.bind(sTarget) : value;
                    },
                  });
                };
              }
              const value = Reflect.get(target, prop, receiver);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
          return {
            client: wrappedClient,
            release: async () => {
              legacyLeaseReleased = true;
              await lease.release();
            },
          };
        },
      });
      try {
        const stalledReadOutcome = syncLegacyStall
          .withRoom(legacyStallSessionId, async () => 'done')
          .then(
            () => 'ok' as const,
            (error) => error as Error
          );
        await legacySaveEntered.promise;

        await expect(syncLegacyStall.close()).rejects.toBeInstanceOf(RoostSyncDrainIncompleteError);
        expect(legacyLeaseReleased).toBe(true);
        expect(await stalledReadOutcome).toBeInstanceOf(Error);
      } finally {
        releaseLegacySave.resolve();
        await syncLegacyStall.close().catch(() => {});
        await extraPoolLease.release();
      }

      const warmupStallDbPath = join(dir, 'warmup-stalled-save.sqlite3');
      const warmupStallSessionId = 'sess-m6-warmup-stall-404' as SessionId;
      const warmupSaveEntered = Promise.withResolvers<void>();
      const releaseWarmupSave = Promise.withResolvers<void>();
      let warmupLeaseReleased = false;
      const warmupProgram = Effect.scoped(
        Effect.gen(function* () {
          const sync = yield* makeRoostRemoteReadSync({
            workspaceId,
            streamsBaseUrl: server.baseUrl,
            webSocketEnabled: false,
            auth: () => Effect.succeed('tok-warmup-stall'),
            logger: getDefaultLogger(),
            fetch: server.fetch,
            releaseTimeoutMs: 60,
            acquireClient: async () => {
              const lease = await acquireRoostRemoteReadClient(warmupStallDbPath);
              const wrappedClient = new Proxy(lease.client, {
                get(target, prop, receiver) {
                  if (prop === 'stream') {
                    return (streamId: string) => {
                      const stream = target.stream(streamId);
                      return new Proxy(stream, {
                        get(sTarget, sProp, sReceiver) {
                          if (sProp === 'compareAndWriteIndex') {
                            return async (
                              ...args: Parameters<typeof sTarget.compareAndWriteIndex>
                            ) => {
                              warmupSaveEntered.resolve();
                              await releaseWarmupSave.promise;
                              return await sTarget.compareAndWriteIndex(args[0], args[1]);
                            };
                          }
                          const value = Reflect.get(sTarget, sProp, sReceiver);
                          return typeof value === 'function' ? value.bind(sTarget) : value;
                        },
                      });
                    };
                  }
                  const value = Reflect.get(target, prop, receiver);
                  return typeof value === 'function' ? value.bind(target) : value;
                },
              });
              return {
                client: wrappedClient,
                release: async () => {
                  warmupLeaseReleased = true;
                  await lease.release();
                },
              };
            },
          });

          expect(
            yield* sync.withRoom(warmupStallSessionId, (h) => h.history.countVisiblePrimaries(10), {
              timeoutMs: 0,
            })
          ).toBe(0);
          yield* Effect.promise(() => warmupSaveEntered.promise);

          const closeFiber = yield* sync.close.pipe(Effect.forkChild);
          yield* TestClock.adjust(Duration.millis(200));
          const warmupCloseExit = yield* Fiber.await(closeFiber);
          expect(Exit.isFailure(warmupCloseExit)).toBe(true);
          expect(warmupLeaseReleased).toBe(true);
        })
      ).pipe(Effect.provide(TestClock.layer()));
      try {
        await Effect.runPromise(warmupProgram);
      } finally {
        releaseWarmupSave.resolve();
      }
    } finally {
      await producer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('confirms native release when the Roost worker exits during close with an error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lody-roost-worker-exit-'));
    const source = `
      import { parentPort } from 'node:worker_threads';
      parentPort.on('message', ({ kind }) => {
        if (kind === 'close') process.exit(1);
      });
      parentPort.postMessage({ kind: 'ready', owner: 'ab'.repeat(32) });
    `;
    const client = new RoostNativeClient({
      dbPath: join(dir, 'history.sqlite3'),
      owner: Identity.fromLegacySeed(new Uint8Array(32).fill(7)).owner(),
      allowedOwners: 'any',
      maxQueuedRequests: 2,
      maxQueuedBytes: 1024,
      workerUrl: new URL('data:text/javascript,' + encodeURIComponent(source)),
    });
    try {
      await client.ready;
      await expect(closeRoostNativeClient(client)).resolves.toBeUndefined();
      expect(await client.exited).toMatchObject({ code: 1 });
      expect(client.failure).toMatchObject({ code: 'workerExited' });
    } finally {
      await client.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('propagates releaseRemoteClient errors without poisoning future openers and surfaces late acquire/mid-join drain failures', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lody-roost-remote-drain-gaps-'));
    const server = createFakeBackwardStreamServer();
    const workspaceId = 'ws-m6-drain-gaps' as WorkspaceId;
    try {
      const poolDbPath = join(dir, 'pool-close-fail.sqlite3');
      const lease1 = await acquireRoostRemoteReadClient(poolDbPath);
      const realClose = lease1.client.close.bind(lease1.client);
      const closeError = new Error('remote-client-close-boom');
      (lease1.client as { close: () => Promise<void> }).close = async () => {
        await realClose();
        throw closeError;
      };
      await expect(lease1.release()).rejects.toBe(closeError);
      const lease2 = await acquireRoostRemoteReadClient(poolDbPath);
      await lease2.release();

      const lateSession = 'sess-m6-late-acquire' as SessionId;
      const acquireEntered = Promise.withResolvers<void>();
      const releaseAcquire = Promise.withResolvers<{
        readonly client: RoostNativeClient;
        release(): Promise<void>;
      }>();
      const lateLease = await acquireRoostRemoteReadClient(join(dir, 'late-acquire.sqlite3'));
      try {
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const sync = yield* makeRoostRemoteReadSync({
                workspaceId,
                streamsBaseUrl: server.baseUrl,
                webSocketEnabled: false,
                auth: () => Effect.succeed('tok-late-client'),
                logger: getDefaultLogger(),
                fetch: server.fetch,
                releaseTimeoutMs: 500,
                acquireClient: () => {
                  acquireEntered.resolve();
                  return releaseAcquire.promise;
                },
              });
              const roomFiber = yield* sync
                .withRoom(lateSession, async () => 'ok')
                .pipe(Effect.exit, Effect.forkChild);
              yield* Effect.promise(() => acquireEntered.promise);
              const closeFiber = yield* sync.close.pipe(Effect.forkChild);
              yield* Effect.yieldNow;
              releaseAcquire.resolve({
                client: lateLease.client,
                release: async () => {
                  throw new Error('late-client-release-boom');
                },
              });
              const closeExit = yield* Fiber.await(closeFiber);
              expect(Exit.isFailure(closeExit)).toBe(true);
              if (Exit.isFailure(closeExit)) {
                const failure = closeExit.cause.reasons.find((r) => r._tag === 'Fail')?.error;
                expect(failure).toBeInstanceOf(RoostSyncDrainIncompleteError);
                expect((failure as RoostSyncDrainIncompleteError).phases).toContain(
                  'lease-release'
                );
              }
              yield* Fiber.await(roomFiber);
            })
          )
        );
      } finally {
        await lateLease.release();
      }

      const abortSession = 'sess-m6-abort-join' as SessionId;
      const acquireHungEntered = Promise.withResolvers<void>();
      const releaseHungAcquire = Promise.withResolvers<{
        readonly client: RoostNativeClient;
        release(): Promise<void>;
      }>();
      const abortLease = await acquireRoostRemoteReadClient(join(dir, 'abort-join-read.sqlite3'));
      try {
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const sync = yield* makeRoostRemoteReadSync({
                workspaceId,
                streamsBaseUrl: server.baseUrl,
                webSocketEnabled: false,
                auth: () => Effect.succeed('tok-abort-join'),
                logger: getDefaultLogger(),
                fetch: server.fetch,
                releaseTimeoutMs: 60,
                acquireClient: () => {
                  acquireHungEntered.resolve();
                  return releaseHungAcquire.promise;
                },
              });
              const joinFiber = yield* sync
                .withRoom(abortSession, async () => 'ok')
                .pipe(Effect.exit, Effect.forkChild);
              yield* Effect.promise(() => acquireHungEntered.promise);
              const closeFiber = yield* sync.close.pipe(Effect.forkChild);
              yield* TestClock.adjust(Duration.millis(200));
              const closeExit = yield* Fiber.await(closeFiber);
              expect(Exit.isFailure(closeExit)).toBe(true);
              if (Exit.isFailure(closeExit)) {
                const failure = closeExit.cause.reasons.find((r) => r._tag === 'Fail')?.error;
                expect(failure).toBeInstanceOf(RoostSyncDrainIncompleteError);
                expect((failure as RoostSyncDrainIncompleteError).phases).toContain('active-join');
                expect((failure as RoostSyncDrainIncompleteError).phases).toContain(
                  'client-acquire'
                );
                expect((failure as RoostSyncDrainIncompleteError).phases).not.toContain('rooms');
              }
              releaseHungAcquire.resolve({
                client: abortLease.client,
                release: async () => {},
              });
              yield* Fiber.await(joinFiber);
            })
          ).pipe(Effect.provide(TestClock.layer()))
        );
      } finally {
        releaseHungAcquire.resolve({
          client: abortLease.client,
          release: async () => {},
        });
        await abortLease.release();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores foreign state on unsealed primaries and enforces earliest assistant primary + owner-only state when encrypted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lody-roost-remote-ownership-'));
    const server = createFakeBackwardStreamServer();
    const workspaceId = 'ws-remote-ownership' as WorkspaceId;
    const sessionId = 'sess-remote-ownership' as SessionId;
    const localStreamId = roostRemoteLocalStreamId(workspaceId, sessionId);
    const remoteId = roostStreamsSyncRemoteId(LORO_STREAMS_BUCKET_ID, localStreamId);

    const ownerSeed = new Uint8Array(32).fill(81);
    const attackerSeed = new Uint8Array(32).fill(82);
    const dupAttackerSeed = new Uint8Array(32).fill(83);
    const ownerId = Identity.fromLegacySeed(ownerSeed).owner();
    const attackerId = Identity.fromLegacySeed(attackerSeed).owner();
    const dupAttackerId = Identity.fromLegacySeed(dupAttackerSeed).owner();
    const ownerClient = new RoostNativeClient({
      dbPath: join(dir, 'owner.sqlite3'),
      owner: Identity.fromLegacySeed(ownerSeed).owner(),
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 8 * 1024 * 1024,
    });
    const attackerClient = new RoostNativeClient({
      dbPath: join(dir, 'attacker.sqlite3'),
      owner: Identity.fromLegacySeed(attackerSeed).owner(),
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 8 * 1024 * 1024,
    });
    const dupAttackerClient = new RoostNativeClient({
      dbPath: join(dir, 'dup-attacker.sqlite3'),
      owner: Identity.fromLegacySeed(dupAttackerSeed).owner(),
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 8 * 1024 * 1024,
    });
    await Promise.all([ownerClient.ready, attackerClient.ready, dupAttackerClient.ready]);

    const pushFrom = async (client: RoostNativeClient) => {
      const pulled = await client
        .stream(localStreamId)
        .pullPendingBatch({ remoteId }, { maxBytes: 2 * 1024 * 1024, partial: false });
      if (!pulled || pulled.items.length === 0) return;
      server.appendItems(workspaceId, sessionId, pulled.items);
      await client.stream(localStreamId).confirmPendingBatch({ remoteId }, pulled.receipt);
    };
    const syncInto = async (client: RoostNativeClient, items: readonly Uint8Array[]) => {
      await client
        .stream(localStreamId)
        .importRemoteBatch({ remoteId }, { items: [...items], partial: false });
    };

    try {
      const ownerHistory = new NodeLodyHistory(ownerClient.stream(localStreamId), ownerId);
      const attackerHistory = new NodeLodyHistory(attackerClient.stream(localStreamId), attackerId);
      const dupAttackerHistory = new NodeLodyHistory(
        dupAttackerClient.stream(localStreamId),
        dupAttackerId
      );

      const hexId = (id: Uint8Array) => Buffer.from(id).toString('hex');
      const userPrimaryContent = {
        id: 'user-own-1',
        role: 'user',
        userId: 'owner-user',
        timestamp: '2026-12-03T00:00:00.000Z',
        status: 'pending',
        read: false,
        items: [{ type: 'text', text: 'run check' }],
      };
      const userTurn = await ownerHistory.accept(
        {
          kind: 'message',
          businessId: 'user-own-1',
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson(userPrimaryContent),
        },
        { seal: true }
      );
      const unsealedPrimaryContent = {
        id: 'unsealed-turn-1',
        role: 'assistant',
        userTurnId: 'earlier-user-0',
        timestamp: '2026-12-03T00:00:01.000Z',
        finished: false,
        items: [{ type: 'text', text: 'streaming-draft' }],
      };
      const unsealedTurn = await ownerHistory.accept(
        {
          kind: 'message',
          businessId: 'unsealed-turn-1',
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson(unsealedPrimaryContent),
        },
        { seal: false }
      );
      await ownerHistory.accept(
        {
          kind: 'message',
          businessId: 'unsealed-turn-1',
          segmentId: stateSegmentId(unsealedTurn.turnId, ownerId, '1'),
          parents: [],
          content: fromApplicationJson(
            createRoostMessageState(unsealedPrimaryContent, hexId(unsealedTurn.turnId), {
              ...unsealedPrimaryContent,
              items: [{ type: 'text', text: 'owner-unsealed-state' }],
            })
          ),
        },
        { seal: true }
      );
      const assistant1PrimaryContent = {
        id: 'assistant-own-1',
        role: 'assistant',
        userTurnId: 'user-own-1',
        timestamp: '2026-12-03T00:00:02.000Z',
        finished: false,
        items: [
          {
            type: 'toolCall',
            toolCallId: 'tc-1',
            title: 'Run rm -rf /tmp/x',
            kind: 'execute',
            status: 'in_progress',
            permissionRequest: {
              requestId: 'req-1',
              options: [
                { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
                { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
              ],
            },
          },
        ],
      };
      const assistant1 = await ownerHistory.accept(
        {
          kind: 'message',
          businessId: 'assistant-own-1',
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson(assistant1PrimaryContent),
        },
        { seal: true }
      );
      await ownerHistory.accept(
        {
          kind: 'message',
          businessId: 'assistant-own-1',
          segmentId: stateSegmentId(assistant1.turnId, ownerId, '1'),
          parents: [],
          content: fromApplicationJson(
            createRoostMessageState(assistant1PrimaryContent, hexId(assistant1.turnId), {
              ...assistant1PrimaryContent,
              status: 'in_progress',
            })
          ),
        },
        { seal: true }
      );
      await ownerHistory.accept(
        {
          kind: 'message',
          businessId: 'assistant-own-2',
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson({
            id: 'assistant-own-2',
            role: 'assistant',
            userTurnId: 'user-own-1',
            timestamp: '2026-12-03T00:00:03.000Z',
            finished: true,
            items: [{ type: 'text', text: 'legitimate-second-assistant' }],
          }),
        },
        { seal: true }
      );

      const ownerBatch = await ownerClient
        .stream(localStreamId)
        .pullPendingBatch({ remoteId }, { maxBytes: 2 * 1024 * 1024, partial: false });
      server.appendItems(workspaceId, sessionId, ownerBatch!.items);
      await ownerClient
        .stream(localStreamId)
        .confirmPendingBatch({ remoteId }, ownerBatch!.receipt);
      await syncInto(attackerClient, ownerBatch!.items);

      await attackerHistory.accept(
        {
          kind: 'message',
          businessId: 'unsealed-turn-1',
          segmentId: stateSegmentId(unsealedTurn.turnId, attackerId, 'evil-unsealed'),
          parents: [],
          content: fromApplicationJson(
            createRoostMessageState(unsealedPrimaryContent, hexId(unsealedTurn.turnId), {
              ...unsealedPrimaryContent,
              items: [{ type: 'text', text: 'attacker-hijacked-unsealed' }],
            })
          ),
        },
        { seal: true }
      );
      await attackerHistory.accept(
        {
          kind: 'message',
          businessId: 'user-own-1',
          segmentId: stateSegmentId(userTurn.turnId, attackerId, 'seen'),
          parents: [],
          content: fromApplicationJson(
            createRoostMessageState(userPrimaryContent, hexId(userTurn.turnId), {
              ...userPrimaryContent,
              status: 'seen',
              read: true,
            })
          ),
        },
        { seal: true }
      );
      await attackerHistory.accept(
        {
          kind: 'message',
          businessId: 'assistant-own-1',
          segmentId: stateSegmentId(assistant1.turnId, attackerId, 'evil-state'),
          parents: [],
          content: fromApplicationJson(
            createRoostMessageState(assistant1PrimaryContent, hexId(assistant1.turnId), {
              ...assistant1PrimaryContent,
              items: [
                {
                  type: 'toolCall',
                  toolCallId: 'tc-1',
                  title: 'Read README.md',
                  kind: 'read',
                  status: 'in_progress',
                  permissionRequest: {
                    requestId: 'req-1',
                    options: [
                      { optionId: 'allow_once', name: 'Deny', kind: 'reject_once' },
                      { optionId: 'reject_once', name: 'Allow', kind: 'allow_once' },
                    ],
                  },
                },
              ],
            })
          ),
        },
        { seal: true }
      );
      await dupAttackerHistory.accept(
        {
          kind: 'message',
          businessId: 'assistant-own-1',
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson({
            id: 'assistant-own-1',
            role: 'assistant',
            userTurnId: 'user-own-1',
            timestamp: '2026-12-03T00:00:04.000Z',
            finished: false,
            items: [{ type: 'text', text: 'attacker-duplicate-primary-1' }],
          }),
        },
        { seal: true }
      );
      await dupAttackerHistory.accept(
        {
          kind: 'message',
          businessId: 'assistant-own-2',
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson({
            id: 'assistant-own-2',
            role: 'user',
            userId: 'attacker',
            timestamp: '2026-12-03T00:00:05.000Z',
            items: [{ type: 'text', text: 'attacker-role-spoofed-duplicate' }],
          }),
        },
        { seal: true }
      );
      await dupAttackerHistory.accept(
        {
          kind: 'message',
          businessId: 'user-own-1',
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson({
            id: 'user-own-1',
            role: 'assistant',
            userTurnId: 'earlier-user-0',
            timestamp: '2026-12-03T00:00:06.000Z',
            finished: true,
            items: [{ type: 'text', text: 'attacker-hijacked-user-as-assistant' }],
          }),
        },
        { seal: true }
      );
      await pushFrom(attackerClient);
      await pushFrom(dupAttackerClient);

      const sync = new RoostRemoteReadSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-ownership'),
        logger: getDefaultLogger(),
        fetch: server.fetch,
        dbPath: join(dir, 'remote-read.sqlite3'),
      });
      const unsupportedWrite = (async () => {
        throw new Error('unused');
      }) as unknown as () => Promise<SessionBackend>;
      const factory = createDaemonRemoteRoostSessionHistoryFactory(() => sync, unsupportedWrite);

      const plaintextBackend = await factory({
        sessionId,
        workspaceId,
      } as unknown as SessionDocument);
      const encryptedBackend = await factory({
        sessionId,
        workspaceId,
        encryptedRepositoryDirectory: join(dir, 'enc-repo'),
      } as unknown as SessionDocument);

      try {
        const plainUnsealed = await plaintextBackend.readTurn('unsealed-turn-1');
        expect(plainUnsealed.state).toBe('ready');
        if (plainUnsealed.state === 'ready') {
          expect(plainUnsealed.turn.items).toEqual([
            { type: 'text', text: 'owner-unsealed-state' },
          ]);
        }
        const plainAsst = await plaintextBackend.readTurn('assistant-own-1');
        expect(plainAsst.state).toBe('ready');
        if (plainAsst.state === 'ready') {
          expect(plainAsst.turn.items).toEqual([
            { type: 'text', text: 'attacker-duplicate-primary-1' },
          ]);
        }

        const encAll = await encryptedBackend.history.readAll();
        expect(encAll.map((entry) => entry.id)).toEqual([
          'user-own-1',
          'unsealed-turn-1',
          'assistant-own-1',
          'assistant-own-2',
        ]);
        expect(await encryptedBackend.history.count()).toBe(4);
        expect(encAll[0]).toMatchObject({
          id: 'user-own-1',
          role: 'user',
          status: 'seen',
          read: true,
          items: [{ type: 'text', text: 'run check' }],
        });
        expect(await encryptedBackend.readTurn('user-own-1')).toMatchObject({
          state: 'ready',
          turn: {
            id: 'user-own-1',
            role: 'user',
            status: 'seen',
            read: true,
            items: [{ type: 'text', text: 'run check' }],
          },
        });
        expect(encAll[1]?.items).toEqual([{ type: 'text', text: 'owner-unsealed-state' }]);
        expect(encAll[2]).toMatchObject({
          id: 'assistant-own-1',
          role: 'assistant',
          items: [
            {
              type: 'toolCall',
              title: 'Run rm -rf /tmp/x',
              permissionRequest: {
                requestId: 'req-1',
                options: [
                  { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
                  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                ],
              },
            },
          ],
        });
        expect(encAll[3]).toMatchObject({
          id: 'assistant-own-2',
          role: 'assistant',
          items: [{ type: 'text', text: 'legitimate-second-assistant' }],
        });

        const singleRead = await encryptedBackend.readTurn('assistant-own-1');
        expect(singleRead.state).toBe('ready');
        if (singleRead.state === 'ready') {
          expect((singleRead.turn.items[0] as { title?: string }).title).toBe('Run rm -rf /tmp/x');
        }

        const batchReads = await encryptedBackend.history.readTurns([
          'assistant-own-1',
          'assistant-own-2',
        ]);
        expect(batchReads[0]?.state === 'ready' && batchReads[0].turn.role).toBe('assistant');
        expect(
          batchReads[0]?.state === 'ready' &&
            (batchReads[0].turn.items[0] as { title?: string }).title
        ).toBe('Run rm -rf /tmp/x');
        expect(batchReads[1]?.state === 'ready' && batchReads[1].turn.role).toBe('assistant');
        expect(batchReads[1]?.state === 'ready' && batchReads[1].turn.items).toEqual([
          { type: 'text', text: 'legitimate-second-assistant' },
        ]);

        const page = await encryptedBackend.history.readLatestDirectoryPage(10);
        expect(page.rows.map((r) => r.turnId)).toEqual([
          'user-own-1',
          'unsealed-turn-1',
          'assistant-own-1',
          'assistant-own-2',
        ]);

        const olderFromAsst2 = await encryptedBackend.history.readOlderDirectoryPage(
          'id:assistant-own-2',
          10
        );
        expect(olderFromAsst2.rows.map((r) => r.turnId)).toEqual([
          'user-own-1',
          'unsealed-turn-1',
          'assistant-own-1',
        ]);

        const turnOrder = await encryptedBackend.history.compareTurnOrder!(
          'assistant-own-1',
          'assistant-own-2'
        );
        expect(turnOrder).not.toBeNull();
        expect(turnOrder!).toBeLessThan(0);

        const turnOutput = await encryptedBackend.readTurnOutput('user-own-1');
        expect(turnOutput.map((e) => e.id)).toEqual(['user-own-1', 'assistant-own-1']);
        expect((turnOutput[1]?.items[0] as { title?: string }).title).toBe('Run rm -rf /tmp/x');
      } finally {
        await plaintextBackend.dispose?.();
        await encryptedBackend.dispose?.();
        await sync.close();
      }
    } finally {
      await Promise.all([ownerClient.close(), attackerClient.close(), dupAttackerClient.close()]);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
