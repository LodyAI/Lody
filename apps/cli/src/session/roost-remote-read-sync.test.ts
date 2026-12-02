import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duration, Effect, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it, vi } from 'vitest';
import { Identity } from '@loro-dev/roost';
import { RoostNativeClient } from '@loro-dev/roost-node';
import { NodeLodyHistory, fromApplicationJson } from '@loro-dev/roost/lody-history';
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
  RoostRemoteReadSyncLegacy,
  acquireRoostRemoteReadClient,
  makeRoostRemoteReadSync,
  roostRemoteLocalStreamId,
} from './roost-remote-read-sync';
import { createDaemonRemoteRoostSessionHistoryFactory } from './roost-remote-session';
import { roostStreamsSyncRemoteId } from './roost-streams-sync';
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
  }[] = [];
  let refuseStatus: number | null = null;
  let headGate: Promise<void> | null = null;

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
    entry.chunks.push({ startOffset, endOffset: entry.totalBytes, body });
    const nextOffset = formatOffset(entry.totalBytes);
    for (const handle of entry.sseHandles) handle.push(body, nextOffset);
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
    requests.push({ method, path: url.pathname, direction, before: beforeParam });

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

    const slice = entry.chunks.filter((c) => c.startOffset >= from);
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
        'Stream-Next-Offset': formatOffset(entry.totalBytes),
        'Stream-Up-To-Date': 'true',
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
  const owner = Identity.fromSeed(seed).owner();
  const client = new RoostNativeClient({
    dbPath: join(dir, `producer-${seedByte}.sqlite3`),
    seed,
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
      const localStream = client.stream(`producer:${sessionId}`);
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
        // 1. Latest directory page stops tail-join after 2 tail chunks (40 turns), leaving chunk 0 unfetched.
        const latest = await backend.history.readLatestDirectoryPage!(20);
        expect(latest.rows).toHaveLength(20);
        expect(latest.rows[0]?.turnId).toBe('t-25');
        expect(latest.rows.at(-1)?.turnId).toBe('t-44');
        expect(latest.hasMoreOlder).toBe(true);
        const backwardAfterTailJoin = server.requests.filter(
          (r) => r.direction === 'backward'
        ).length;
        expect(backwardAfterTailJoin).toBe(2);

        // 2. MCP backward paging over partial replica reads newest first without touching RPC.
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

        // 3. Paging older past the initial 40-turn window fetches the oldest 5-turn chunk on demand.
        const older1 = await backend.history.readOlderDirectoryPage!(latest.cursor!, 20);
        expect(older1.rows).toHaveLength(20);
        expect(older1.rows[0]?.turnId).toBe('t-05');
        expect(older1.hasMoreOlder).toBe(true);
        const older2 = await backend.history.readOlderDirectoryPage!(older1.cursor!, 20);
        expect(older2.rows).toHaveLength(5);
        expect(older2.rows[0]?.turnId).toBe('t-00');
        expect(older2.hasMoreOlder).toBe(false);
        expect(server.requests.filter((r) => r.direction === 'backward').length).toBe(3);

        // 4. Full-backfill reads & MCP forward paging return all 45 turns in exact order.
        expect(await backend.readHistoryCount()).toBe(45);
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

        // 5. No POSTs were ever issued (strictly read-only) and RPC was never touched for reads.
        expect(server.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
        expect(rpcWrites).toEqual([]);

        // 6. Stage 1 writes lazily delegate to executing-machine RPC.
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

  it('automatically backfills missing same-turn sequence prefixes across chunk boundaries', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lody-m6-seq-gap-'));
    const server = createFakeBackwardStreamServer();
    const workspaceId = 'ws-m6-gap' as WorkspaceId;
    const sessionId = 'sess-m6-gap' as SessionId;
    const producer = await createSeedProducer(dir, 42);

    try {
      const writer = producer.openStream(workspaceId, sessionId);
      // Chunk 0: create assistant turn (seq=0), unsealed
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

      // Chunk 1: append text (seq=1) + finish (seq=2), plus 40 more sealed turns so tail-join
      // would stop after Chunk 1 UNLESS same-turn sequence gap detection forces Chunk 0 backfill!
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

        // Live streaming edit emits `{ kind: 'changed', ids: ['live-a1'] }`.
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

        // Terminal HTTP 403 closes room, purges remote cache, and fails closed on subsequent reads.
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

        // Verify local remote-cache stream was purged on 403.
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

          // Open s1 (pinned via observe) and s2 (idle).
          const unsub1 = yield* sync.subscribe(s1, () => {});
          yield* sync.withRoom(s1, async (h) => h.history.countVisiblePrimaries(10));
          yield* TestClock.adjust(Duration.millis(200));
          yield* sync.withRoom(s2, async (h) => h.history.countVisiblePrimaries(10));
          expect(sync.activeRoomCount()).toBe(2);

          // Opening s3 at capacity 2 evicts s2 (idle LRU), keeping pinned s1.
          yield* TestClock.adjust(Duration.millis(200));
          yield* sync.withRoom(s3, async (h) => h.history.countVisiblePrimaries(10));
          expect(sync.activeRoomCount()).toBe(2);

          // Advancing TestClock past idleUnsubscribeMs sweeps s3 while pinned s1 stays resident.
          yield* TestClock.adjust(Duration.millis(1_600));
          expect(sync.activeRoomCount()).toBe(1);

          // Unsubscribing s1 makes it eligible for idle sweep too.
          unsub1();
          yield* TestClock.adjust(Duration.millis(1_600));
          expect(sync.activeRoomCount()).toBe(0);

          // timeoutMs = 0 returns immediately even when network is blocked.
          const headGate = Promise.withResolvers<void>();
          server.setHeadGate(headGate.promise);
          const nonBlockingCount = yield* sync.withRoom(
            sSlow,
            async (h) => (await h.history.readVisiblePrimaries()).length,
            { timeoutMs: 0 }
          );
          expect(nonBlockingCount).toBe(0);
          headGate.resolve();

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

      // 1. Initial boot fails with HTTP 503; retry after server recovery succeeds on generation 2.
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

        // 2. Post-boot disconnect/503 makes waitUntilSynced return false and bounds hung reconnect by timeoutMs.
        server.setRefuseStatus(503);
        server.closeAllSse();
        await vi.waitFor(async () => {
          expect(await backend.waitUntilSynced({ timeoutMs: 250 })).toBe(false);
        });

        const hangGate = Promise.withResolvers<void>();
        server.setHeadGate(hangGate.promise);
        await expect(
          sync.withRoom(sessionId, async () => 'unreachable', { timeoutMs: 120 })
        ).rejects.toBeInstanceOf(RoostCloudHistoryTransportError);
        server.setHeadGate(null);
        hangGate.resolve();

        // 3. Server recovers with a new turn: next read reconnects, confirms sync, and observes the new turn.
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

      // 1. initialize({ skipAutoRead: false }) never triggers owner RPC for pending user turns.
      const backend = await factory(makeFakeSessionDoc(sessionId), { historyBackend: 'roost' });
      await backend.initialize({ skipAutoRead: false });
      expect(rpcCalls).toEqual([]);

      // 2. Warm the room (40 of 45 turns), then verify resident timeoutMs=0 readLatestDirectoryPage(200)
      //    returns cached rows immediately with ZERO backward HTTP fetches.
      const warmed = await backend.history.readLatestDirectoryPage!(20);
      expect(warmed.rows).toHaveLength(20);
      const backwardBeforeZero = server.requests.filter((r) => r.direction === 'backward').length;
      const nonBlockingBackend = await factory(makeFakeSessionDoc(sessionId, 0), {
        historyBackend: 'roost',
      });
      const nonBlockingPage = await nonBlockingBackend.history.readLatestDirectoryPage!(200);
      expect(nonBlockingPage.rows).toHaveLength(40);
      expect(server.requests.filter((r) => r.direction === 'backward').length).toBe(
        backwardBeforeZero
      );
      await nonBlockingBackend.dispose?.();

      // 3. subscribeHistory() while Streams is detached produces zero unhandled rejections.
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

      // 4. Cold purgeSession() on a fresh instance (uninitialized clientLease) purges cache on disk.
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

      // 5. Concurrent close() while joinRoomLocked is awaiting client open leaves zero leaked rooms.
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

      // 6. Early 403 auth refusal during join never leaves a refused room open.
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

      // Intercept one fetch with an abort-ignoring gate to deterministically trigger DurableReleaseFailure.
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

        // 1. Hold an in-flight sync GET past releaseTimeoutMs so reconnect hits DurableReleaseFailure.
        const releaseGate = Promise.withResolvers<void>();
        ignoreAbortGate = releaseGate;
        hungRequestEntered = Promise.withResolvers<void>();
        const hungSync = backend.waitUntilSynced({ timeoutMs: 40 });
        await hungRequestEntered.promise;
        expect(await hungSync).toBe(false);

        // Drop SSE with an error while the hung GET is still ignoring AbortSignal ->
        // reconnect calls stopNetwork(g1) and hits DurableReleaseFailure after 60ms.
        server.setRefuseStatus(503);
        server.errorAllSse();
        await vi.waitFor(async () => {
          await expect(
            sync.withRoom(sessionId, async () => 'blocked', { timeoutMs: 250 })
          ).rejects.toBeInstanceOf(RoostCloudHistoryTransportError);
        });

        // 2. Let the slow fetch settle, publish a new turn, and verify retryRelease recovers the same room.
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

        // 3. Drive room into stalledOnError on a reconnect fiber, then fire concurrent reads + nudgeOnline.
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
        await sync.close();
      }
    } finally {
      await producer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
