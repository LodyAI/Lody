import { createPrivateKey, sign } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Cause, Duration, Effect, Exit, Fiber, Result, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it, vi } from 'vitest';
import { Bytes } from '@lody/e2ee-core/protocol';
import { makeStreamsUpdateBinding } from '@lody/e2ee-core/adapters/loro-streams';
import type { DeviceKeySigner } from '@lody/e2ee-core/protocol';
import { makeRoostTestLedger } from '../../../../packages/e2ee-core/test/ledger-devices';
import type { PayloadProtectionProvider } from '@loro-dev/streams-crdt';
import { Identity, decodeBatch, decodeJson, encodeBatch, type Update } from '@loro-dev/roost';
import { NodeLodyHistory, stateSegmentId, toApplicationJson } from '@loro-dev/roost/lody-history';
import { RoostNativeClient } from '@loro-dev/roost-node';
import {
  decodeRoostStreamItems,
  encodeRoostStreamItems,
  getLoroSessionHistoryStreamId,
  type SessionHistoryInput,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import { encryptedRoostHistoryRoom } from '@lody/shared/workspace-streams-content';
import { ROOST_MESSAGE_STATE_FORMAT } from '@lody/shared/session-data';
import { getDefaultLogger } from '@/utils/logger';
import { createCommandSessionHistoryFactory } from '@/lib/command-runtime';
import { waitForTurnCompletion } from '@/commands/session-output';
import { encodeRoostContent } from './roost-history-port';
import { RoostHistoryGeneration } from './roost-history-generation';
import { RoostRemoteReadSyncLegacy, roostRemoteLocalStreamId } from './roost-remote-read-sync';
import { createEncryptedRoostDirectWriteFactory } from './roost-remote-session';
import {
  ROOST_STREAMS_EXPLICIT_CURSOR_TABLE,
  ROOST_STREAMS_EXPLICIT_SYNCED_TABLE,
  RoostStreamsSyncLegacy,
  RoostSyncDrainIncompleteError,
  createRoostExplicitAdapter,
  isRoostHandleReleaseUnconfirmed,
  makeRoostStreamsSync,
  pendingRoostHandleRelease,
  roostStreamsSyncRemoteId,
  type RoostStreamsSyncOwner,
} from './roost-streams-sync';

const formatOffset = (value: number) => String(value).padStart(20, '0');

type FakeStreamServer = {
  readonly baseUrl: string;
  readonly fetch: typeof fetch;
  readonly requests: { method: string; path: string; offset: string | null; auth: string | null }[];
  readonly streams: Map<string, { bodies: Uint8Array[]; offsets: number[]; totalBytes: number }>;
  appendRaw(bucket: string, streamId: string, body: Uint8Array): void;
  setWriteBlocked(status: 403 | 507 | null): void;
  setRequireToken(token: string | null): void;
  setHidePrefixBytes(count: number): void;
  /** Serves one body per read and holds reads from `offset` until `null`; resolves once one is held. */
  holdReadsFrom(offset: number | null): Promise<void>;
};

function createFakeStreamServer(baseUrl = 'https://streams.invalid'): FakeStreamServer {
  const streams = new Map<
    string,
    { bodies: Uint8Array[]; offsets: number[]; totalBytes: number }
  >();
  const waiters = new Map<string, Set<() => void>>();
  const notifyWaiters = (key: string) => {
    const set = waiters.get(key);
    if (!set) return;
    waiters.delete(key);
    for (const wake of set) wake();
  };
  const requests: FakeStreamServer['requests'] = [];
  let writeBlockedStatus: 403 | 507 | null = null;
  let requiredToken: string | null = null;
  let hidePrefixBytes = 0;
  let heldFrom: number | null = null;
  let reportHeld = () => {};

  const ensureEntry = (key: string) => {
    let entry = streams.get(key);
    if (!entry) {
      entry = { bodies: [], offsets: [], totalBytes: 0 };
      streams.set(key, entry);
    }
    return entry;
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    );
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const auth = headers.get('authorization');
    requests.push({
      method,
      path: url.pathname,
      offset: url.searchParams.get('offset'),
      auth,
    });
    if (requiredToken !== null && auth !== `Bearer ${requiredToken}`) {
      return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
    }
    const key = url.pathname;
    if (method === 'PUT') {
      const existed = streams.has(key);
      const entry = ensureEntry(key);
      return new Response(null, {
        status: existed ? 200 : 201,
        headers: { 'Stream-Next-Offset': formatOffset(entry.totalBytes) },
      });
    }
    if (method === 'POST') {
      if (writeBlockedStatus === 403) {
        return new Response(JSON.stringify({ code: 'space_read_only' }), {
          status: 403,
          headers: {
            'Content-Type': 'application/json',
            'Stream-Error-Code': 'space_read_only',
          },
        });
      }
      if (writeBlockedStatus === 507) {
        return new Response(JSON.stringify({ code: 'insufficient_storage' }), {
          status: 507,
          headers: {
            'Content-Type': 'application/json',
            'Stream-Error-Code': 'insufficient_storage',
          },
        });
      }
      const entry = streams.get(key);
      if (!entry) return new Response(null, { status: 404 });
      const body =
        init?.body instanceof Uint8Array
          ? new Uint8Array(init.body)
          : new Uint8Array(await new Response(init?.body).arrayBuffer());
      const prev = entry.totalBytes;
      entry.bodies.push(body);
      entry.offsets.push(prev);
      entry.totalBytes += body.byteLength;
      notifyWaiters(key);
      return new Response(null, {
        status: 204,
        headers: {
          'Stream-Next-Offset': formatOffset(entry.totalBytes),
          'Stream-Prev-Offset': formatOffset(prev),
        },
      });
    }
    const entry = streams.get(key);
    if (!entry) return new Response(null, { status: 404 });
    if (method === 'HEAD') {
      return new Response(null, {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Stream-Next-Offset': formatOffset(entry.totalBytes),
        },
      });
    }
    if (url.searchParams.get('direction') === 'backward') {
      const beforeParam = url.searchParams.get('before');
      const before = beforeParam !== null ? Number(beforeParam) : entry.totalBytes;
      let targetIdx = -1;
      for (let i = entry.bodies.length - 1; i >= 0; i -= 1) {
        const end = entry.offsets[i]! + entry.bodies[i]!.byteLength;
        if (end <= before) {
          targetIdx = i;
          break;
        }
      }
      const encodeUvarU64 = (v: number): Uint8Array => {
        const out: number[] = [];
        let n = BigInt(v);
        do {
          let b = Number(n & 0x7fn);
          n >>= 7n;
          if (n !== 0n) b |= 0x80;
          out.push(b);
        } while (n !== 0n);
        return Uint8Array.from(out);
      };
      const items = targetIdx >= 0 ? [entry.bodies[targetIdx]!] : [];
      const prevOffset = targetIdx >= 0 ? entry.offsets[targetIdx]! : 0;
      const endOffset = targetIdx >= 0 ? prevOffset + entry.bodies[targetIdx]!.byteLength : 0;
      const atStart = prevOffset === 0;
      const parts: Uint8Array[] = [Uint8Array.of(1)];
      for (const item of items) {
        parts.push(Uint8Array.of(0), encodeUvarU64(item.byteLength), item);
      }
      const merged = new Uint8Array(parts.reduce((sum, p) => sum + p.byteLength, 0));
      let pos = 0;
      for (const p of parts) {
        merged.set(p, pos);
        pos += p.byteLength;
      }
      return new Response(merged, {
        status: 200,
        headers: {
          'content-type': 'application/vnd.loro-streams.frames',
          'stream-prev-offset': formatOffset(prevOffset),
          'stream-end-offset': formatOffset(endOffset),
          'stream-at-start': atStart ? 'true' : 'false',
          'stream-at-retained-start': atStart ? 'true' : 'false',
        },
      });
    }
    const live = url.searchParams.get('live');
    const offsetParam = url.searchParams.get('offset');
    const requestedFrom = offsetParam && offsetParam !== '-1' ? Number(offsetParam) : 0;
    const effectiveFrom = Math.max(requestedFrom, hidePrefixBytes);
    if (live === 'long-poll' && effectiveFrom >= entry.totalBytes) {
      await new Promise<void>((resolve, reject) => {
        if (init?.signal?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        let set = waiters.get(key);
        if (!set) {
          set = new Set();
          waiters.set(key, set);
        }
        const wake = () => {
          init?.signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = () => {
          waiters.get(key)?.delete(wake);
          reject(new DOMException('Aborted', 'AbortError'));
        };
        set.add(wake);
        init?.signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    if (heldFrom !== null && effectiveFrom >= heldFrom) {
      reportHeld();
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true }
        );
      });
    }
    const slice = entry.bodies
      .filter((_, index) => entry.offsets[index]! >= effectiveFrom)
      .slice(0, heldFrom === null ? undefined : 1);
    const merged = new Uint8Array(slice.reduce((sum, item) => sum + item.byteLength, 0));
    let pos = 0;
    for (const item of slice) {
      merged.set(item, pos);
      pos += item.byteLength;
    }
    const nextOffset = heldFrom === null ? entry.totalBytes : effectiveFrom + merged.byteLength;
    return new Response(merged, {
      status: 200,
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
    streams,
    appendRaw(bucket, streamId, body) {
      const key = `/ds/${encodeURIComponent(bucket)}/${encodeURIComponent(streamId)}`;
      const entry = ensureEntry(key);
      entry.offsets.push(entry.totalBytes);
      entry.bodies.push(new Uint8Array(body));
      entry.totalBytes += body.byteLength;
      notifyWaiters(key);
    },
    setWriteBlocked(status) {
      writeBlockedStatus = status;
    },
    setRequireToken(token) {
      requiredToken = token;
    },
    setHidePrefixBytes(count) {
      hidePrefixBytes = count;
    },
    holdReadsFrom(offset) {
      heldFrom = offset;
      return new Promise((resolve) => {
        reportHeld = resolve;
      });
    },
  };
}

async function openNativeOwner(dbPath: string, seedByte: number): Promise<RoostStreamsSyncOwner> {
  const seed = new Uint8Array(32).fill(seedByte);
  const owner = Identity.fromLegacySeed(seed).owner();
  const client = new RoostNativeClient({
    dbPath,
    owner: Identity.fromLegacySeed(seed).owner(),
    allowedOwners: 'any',
    maxQueuedRequests: 32,
    maxQueuedBytes: 8 * 1024 * 1024,
  });
  await client.ready;
  return {
    client,
    owner,
    release: () => client.close(),
  };
}

/**
 * Roost delivers onChanges hints, including each registration's bootstrap hint, from its
 * observer thread after the sync may have confirmed. The returned effect waits until the
 * room's listener has seen a hint covering the stream's latest body event.
 */
function trackRoomChangeHints(client: RoostNativeClient, streamId: string): Effect.Effect<void> {
  let hinted = false;
  let latestCursor = -1n;
  let wake = Promise.withResolvers<void>();
  const onChanges = client.onChanges.bind(client);
  client.onChanges = (stream, listener, changeOptions) =>
    onChanges(
      stream,
      (cursor, indexChange) => {
        listener(cursor, indexChange);
        if (stream !== streamId) return;
        hinted = true;
        if (cursor === null) latestCursor = 2n ** 64n;
        else if (cursor > latestCursor) latestCursor = cursor;
        wake.resolve();
        wake = Promise.withResolvers<void>();
      },
      changeOptions
    );
  return Effect.promise(async () => {
    const events = await client.stream(streamId).eventsAfter(0n, 10_000n);
    const target = events.reduce(
      (max, record) =>
        record.event.kind === 'changed' && record.cursor > max ? record.cursor : max,
      -1n
    );
    while (!hinted || latestCursor < target) await wake.promise;
  });
}

/** One finished Turn as Roost 0.4.0 wrote it: signed, with `streamId` inside its hash. */
function sealedV1Turn(
  streamId: string,
  seedByte: number,
  body: Record<string, string>
): Uint8Array {
  const { blake3 } = createRequire(
    new URL('../../../../packages/e2ee-core/package.json', import.meta.url)
  )('@noble/hashes/blake3.js') as { blake3: (input: Uint8Array) => Uint8Array };
  const varint = (value: number) => {
    const out: number[] = [];
    for (let rest = value; ; rest >>>= 7) {
      if (rest < 128) return Buffer.from([...out, rest]);
      out.push((rest & 127) | 128);
    }
  };
  const seed = Buffer.alloc(32, seedByte);
  const owner = Identity.fromLegacySeed(seed).owner();
  // UUIDv7-shaped, like the IDs Roost allocates.
  const turnId = Buffer.alloc(16, seedByte);
  turnId.writeUIntBE(Date.now(), 0, 6);
  turnId[6] = 0x70;
  turnId[8] = 0x80;
  const name = Buffer.from(streamId);
  const json = Buffer.from(JSON.stringify(body));
  const content = decodeJson(json);
  const hash = blake3(
    Buffer.concat([
      Buffer.from('loro-roost/node/v1\0'),
      varint(name.length),
      name,
      turnId,
      owner,
      varint(0),
      varint(json.length),
      json,
    ])
  );
  const key = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const base = { version: 1 as const, turnId: new Uint8Array(turnId), owner };
  return encodeBatch([
    { ...base, seq: 0n, operation: { kind: 'create', parents: [], content } },
    {
      ...base,
      seq: 1n,
      operation: { kind: 'seal', hash },
      signature: new Uint8Array(sign(null, hash, key)),
    },
  ]);
}

/** The bare frame a Streams item carries: a one-frame batch without `RST1`, count and length. */
function roostFrame(update: Update): Uint8Array {
  const batch = encodeBatch([update]);
  let start = 5;
  while (batch[start]! >= 128) start += 1;
  return batch.subarray(start + 1);
}

const withTempDir = async (fn: (dir: string) => Promise<void>) => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-roost-streams-sync-'));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe('RoostStreamsSync (Native Effect explicit mode)', () => {
  const workspaceId = 'ws-roost-sync' as WorkspaceId;
  const sessionId = 'sess-sync-01' as SessionId;
  const localStreamId = `lody-session:${sessionId}`;

  it('syncs bidirectionally over {workspaceId}:sh:{sessionId} with foreign owners and zero echo re-upload', async () => {
    await withTempDir(async (dir) => {
      const server = createFakeStreamServer();
      const ownerA = await openNativeOwner(join(dir, 'a.sqlite3'), 11);
      const ownerB = await openNativeOwner(join(dir, 'b.sqlite3'), 22);
      const streamA = ownerA.client.stream(localStreamId);
      const streamB = ownerB.client.stream(localStreamId);
      const physicalStreamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
      const streamPath = `/ds/lody/${encodeURIComponent(physicalStreamId)}`;

      const syncA = new RoostStreamsSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('ws-token-1'),
        isOwned: async (id) => id === sessionId,
        acquireOwner: async () => ({
          client: ownerA.client,
          owner: ownerA.owner,
          release: async () => {},
        }),
        resolveLocalStream: async () => localStreamId,
        fetch: server.fetch,
        logger: getDefaultLogger(),
        idleUnsubscribeMs: 0,
      });

      try {
        const createdA = await streamA.create([], JSON.stringify({ from: 'daemon-a' }));
        const turnA = createdA.updates[0]!.turnId;
        await expect(syncA.syncSession(sessionId)).resolves.toBe(true);

        const stored = server.streams.get(streamPath);
        expect(stored).toBeDefined();
        expect(stored!.bodies).toHaveLength(1);
        expect(decodeRoostStreamItems(stored!.bodies[0]!)).toHaveLength(1);
        expect(server.requests.some((req) => req.method === 'PUT' && req.path === streamPath)).toBe(
          true
        );
        expect(server.requests.every((req) => req.auth === 'Bearer ws-token-1')).toBe(true);

        const createdB = await streamB.create([], JSON.stringify({ from: 'foreign-device-b' }));
        const turnB = createdB.updates[0]!.turnId;
        const remoteId = roostStreamsSyncRemoteId('lody', physicalStreamId);
        const pulledB = await streamB.pullPendingBatch({ remoteId }, { maxBytes: 1024 * 1024 });
        expect(pulledB?.items).toHaveLength(1);
        server.appendRaw('lody', physicalStreamId, encodeRoostStreamItems(pulledB!.items));

        const postCountBefore = server.requests.filter((req) => req.method === 'POST').length;
        await expect(syncA.syncSession(sessionId)).resolves.toBe(true);

        const readA = await streamA.readTurn(turnA);
        const readB = await streamA.readTurn(turnB);
        expect(readA.kind).toBe('found');
        expect(readB.kind).toBe('found');
        if (readB.kind === 'found') {
          expect(JSON.parse(readB.turn.contentJson)).toEqual({ from: 'foreign-device-b' });
        }
        expect(server.requests.filter((req) => req.method === 'POST')).toHaveLength(
          postCountBefore
        );
      } finally {
        await syncA.close();
        await Promise.all([ownerA.release(), ownerB.release()]);
      }
    });
  });

  it('persists explicit cursor in SQLite without emitting events and resumes from saved offset across restart', async () => {
    await withTempDir(async (dir) => {
      const server = createFakeStreamServer();
      const dbPath = join(dir, 'restart.sqlite3');
      const physicalStreamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
      const remoteId = roostStreamsSyncRemoteId('lody', physicalStreamId);

      const owner1 = await openNativeOwner(dbPath, 31);
      const stream1 = owner1.client.stream(localStreamId);
      await stream1.create([], JSON.stringify({ step: 1 }));
      const eventsBefore = (await stream1.eventsAfter(0n, 100n)).length;

      const sync1 = new RoostStreamsSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-restart'),
        isOwned: async () => true,
        acquireOwner: async () => owner1,
        resolveLocalStream: async () => localStreamId,
        fetch: server.fetch,
        logger: getDefaultLogger(),
        idleUnsubscribeMs: 0,
      });
      await expect(sync1.syncSession(sessionId)).resolves.toBe(true);
      const eventsAfter = (await stream1.eventsAfter(0n, 100n)).length;
      expect(eventsAfter).toBe(eventsBefore);
      const [cursorRaw] = await stream1.readIndex([
        { table: ROOST_STREAMS_EXPLICIT_CURSOR_TABLE, key: remoteId },
      ]);
      expect(cursorRaw).not.toBeNull();
      const savedNextOffset = JSON.parse(new TextDecoder().decode(cursorRaw!)).nextOffset as string;
      await sync1.close();

      server.requests.length = 0;
      const owner2 = await openNativeOwner(dbPath, 31);
      const sync2 = new RoostStreamsSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-restart'),
        isOwned: async () => true,
        acquireOwner: async () => owner2,
        resolveLocalStream: async () => localStreamId,
        fetch: server.fetch,
        logger: getDefaultLogger(),
        idleUnsubscribeMs: 0,
      });
      try {
        await expect(sync2.syncSession(sessionId)).resolves.toBe(true);
        const getOffsets = server.requests
          .filter((req) => req.method === 'GET')
          .map((req) => req.offset);
        expect(getOffsets.length).toBeGreaterThan(0);
        expect(getOffsets).not.toContain('-1');
        expect(getOffsets[0]).toBe(savedNextOffset);
      } finally {
        await sync2.close();
      }
    });
  });

  it('downloads a stream once more when Roost 0.4.0 left its cursor behind, across a crash and without losing unsent turns', async () => {
    await withTempDir(async (dir) => {
      const server = createFakeStreamServer();
      const dbPath = join(dir, 'upgrade.sqlite3');
      const physicalStreamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
      const streamPath = `/ds/lody/${encodeURIComponent(physicalStreamId)}`;
      const remoteId = roostStreamsSyncRemoteId('lody', physicalStreamId);
      const cursorKey = { table: ROOST_STREAMS_EXPLICIT_CURSOR_TABLE, key: remoteId };

      const peer = await openNativeOwner(join(dir, 'peer.sqlite3'), 32);
      const peerStream = peer.client.stream(localStreamId);
      const peerTurns: Uint8Array[] = [];
      const peerItems: Uint8Array[][] = [];
      for (const n of [1, 2, 3]) {
        const created = await peerStream.create([], JSON.stringify({ peer: n }));
        peerTurns.push(created.updates[0]!.turnId);
        const pulled = await peerStream.pullPendingBatch({ remoteId }, { maxBytes: 1024 * 1024 });
        peerItems.push(pulled!.items);
        await peerStream.confirmPendingBatch({ remoteId }, pulled!.receipt);
        server.appendRaw('lody', physicalStreamId, encodeRoostStreamItems(pulled!.items));
      }
      await peer.release();
      const remote = server.streams.get(streamPath)!;

      // 0.4.0 applied turn 1, skipped 2 and 3, and still stored the end of the stream.
      const before = await openNativeOwner(dbPath, 31);
      const beforeStream = before.client.stream(localStreamId);
      await beforeStream.importRemoteBatch({ remoteId }, { items: peerItems[0]!, partial: true });
      const unsent = (await beforeStream.create([], JSON.stringify({ local: 'unsent' })))
        .updates[0]!.turnId;
      const legacyCursor = {
        version: 1,
        streamUrl: `${server.baseUrl}${streamPath}`,
        nextOffset: formatOffset(remote.totalBytes),
        updatedAtMs: 1,
      };
      await beforeStream.compareAndWriteIndex(
        [{ ...cursorKey, value: null }],
        [{ ...cursorKey, value: new TextEncoder().encode(JSON.stringify(legacyCursor)) }]
      );
      await before.release();

      const open = async () => {
        const owner = await openNativeOwner(dbPath, 31);
        const sync = new RoostStreamsSyncLegacy({
          workspaceId,
          streamsBaseUrl: server.baseUrl,
          webSocketEnabled: false,
          auth: () => Effect.succeed('tok-upgrade'),
          isOwned: async () => true,
          acquireOwner: async () => ({ ...owner, release: async () => {} }),
          resolveLocalStream: async () => localStreamId,
          fetch: server.fetch,
          logger: getDefaultLogger(),
          idleUnsubscribeMs: 0,
        });
        server.requests.length = 0;
        return {
          sync,
          stream: owner.client.stream(localStreamId),
          readOffsets: () =>
            server.requests.filter((req) => req.method === 'GET').map((req) => req.offset),
          close: async () => {
            await sync.close();
            await owner.release();
          },
        };
      };

      // The process ends after the first page of the recovery.
      const held = server.holdReadsFrom(remote.offsets[1]!);
      const crashed = await open();
      const interrupted = crashed.sync.syncSession(sessionId).catch(() => false);
      await held;
      expect(crashed.readOffsets()[0]).toBe('-1');
      await crashed.close();
      await interrupted;
      void server.holdReadsFrom(null);

      const recovered = await open();
      try {
        await expect(recovered.sync.syncSession(sessionId)).resolves.toBe(true);
        expect(recovered.readOffsets()[0]).toBe(formatOffset(remote.offsets[1]!));
        for (const turnId of [...peerTurns, unsent]) {
          expect((await recovered.stream.readTurn(turnId)).kind).toBe('found');
        }
        const uploaded = remote.bodies.slice(3).flatMap((body) => decodeRoostStreamItems(body));
        expect(uploaded).toHaveLength(1);
      } finally {
        await recovered.close();
      }

      const restarted = await open();
      try {
        await expect(restarted.sync.syncSession(sessionId)).resolves.toBe(true);
        expect(new Set(restarted.readOffsets())).toEqual(
          new Set([formatOffset(remote.totalBytes)])
        );
        expect(remote.bodies).toHaveLength(4);
      } finally {
        await restarted.close();
      }
    });
  });

  it('does not recreate a stream that a 0.4.0 cursor proves is gone', async () => {
    await withTempDir(async (dir) => {
      const server = createFakeStreamServer();
      const physicalStreamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
      const owner = await openNativeOwner(join(dir, 'gone.sqlite3'), 33);
      const stream = owner.client.stream(localStreamId);
      await stream.create([], JSON.stringify({ local: 'unsent' }));
      const cursorKey = {
        table: ROOST_STREAMS_EXPLICIT_CURSOR_TABLE,
        key: roostStreamsSyncRemoteId('lody', physicalStreamId),
      };
      const legacyCursor = {
        version: 1,
        streamUrl: `${server.baseUrl}/ds/lody/${encodeURIComponent(physicalStreamId)}`,
        nextOffset: formatOffset(100),
        updatedAtMs: 1,
      };
      await stream.compareAndWriteIndex(
        [{ ...cursorKey, value: null }],
        [{ ...cursorKey, value: new TextEncoder().encode(JSON.stringify(legacyCursor)) }]
      );
      const sync = new RoostStreamsSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-gone'),
        isOwned: async () => true,
        acquireOwner: async () => ({ ...owner, release: async () => {} }),
        resolveLocalStream: async () => localStreamId,
        fetch: server.fetch,
        logger: getDefaultLogger(),
        idleUnsubscribeMs: 0,
      });
      try {
        await expect(sync.syncSession(sessionId)).resolves.toBe(false);
        expect(server.streams.size).toBe(0);
      } finally {
        await sync.close();
        await owner.release();
      }
    });
  });

  it('downloads a stream again when its saved progress predates the wire version it now reads', async () => {
    await withTempDir(async (dir) => {
      const server = createFakeStreamServer();
      const physicalStreamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
      const cursorKey = {
        table: ROOST_STREAMS_EXPLICIT_CURSOR_TABLE,
        key: roostStreamsSyncRemoteId('lody', physicalStreamId),
      };
      const syncOnce = async (owner: RoostStreamsSyncOwner) => {
        const sync = new RoostStreamsSyncLegacy({
          workspaceId,
          streamsBaseUrl: server.baseUrl,
          webSocketEnabled: false,
          auth: () => Effect.succeed('tok-progress'),
          isOwned: async () => true,
          acquireOwner: async () => ({ ...owner, release: async () => {} }),
          resolveLocalStream: async () => localStreamId,
          fetch: server.fetch,
          logger: getDefaultLogger(),
          idleUnsubscribeMs: 0,
        });
        try {
          await expect(sync.syncSession(sessionId)).resolves.toBe(true);
        } finally {
          await sync.close();
        }
      };

      const writer = await openNativeOwner(join(dir, 'writer.sqlite3'), 34);
      const upgraded = await openNativeOwner(join(dir, 'upgraded.sqlite3'), 35);
      try {
        const writerStream = writer.client.stream(localStreamId);
        const created = await writerStream.create([], JSON.stringify({ from: 'newer-device' }));
        await syncOnce(writer);
        const [saved] = await writerStream.readIndex([cursorKey]);
        const progress = JSON.parse(new TextDecoder().decode(saved!)) as Record<string, unknown>;

        // An SDK that cannot read a frame drops it and still moves the cursor past it, so the older
        // build leaves this state: progress at the end of the stream, and no turn.
        const upgradedStream = upgraded.client.stream(localStreamId);
        const older = new TextEncoder().encode(JSON.stringify({ ...progress, version: 1 }));
        expect(
          await upgradedStream.compareAndWriteIndex(
            [{ ...cursorKey, value: null }],
            [{ ...cursorKey, value: older }]
          )
        ).toBe(true);

        await syncOnce(upgraded);
        const read = await upgradedStream.readTurn(created.updates[0]!.turnId);
        expect(read.kind === 'found' && JSON.parse(read.turn.contentJson)).toEqual({
          from: 'newer-device',
        });

        // The new progress is trusted: the next sync resumes instead of downloading again.
        server.requests.length = 0;
        await syncOnce(upgraded);
        expect(server.requests.map((request) => request.offset)).not.toContain('-1');
      } finally {
        await Promise.all([writer.release(), upgraded.release()]);
      }
    });
  });

  it('keeps idle missing stream uncreated on 404, creates on first write, and reads after peer creation', async () => {
    await withTempDir(async (dir) => {
      const server = createFakeStreamServer();
      const ownerA = await openNativeOwner(join(dir, 'idle.sqlite3'), 41);
      const ownerB = await openNativeOwner(join(dir, 'writer.sqlite3'), 42);
      const makeSync = (owner: RoostStreamsSyncOwner) =>
        new RoostStreamsSyncLegacy({
          workspaceId,
          streamsBaseUrl: server.baseUrl,
          webSocketEnabled: false,
          auth: () => Effect.succeed('tok-404'),
          isOwned: async () => true,
          acquireOwner: async () => ({
            client: owner.client,
            owner: owner.owner,
            release: async () => {},
          }),
          resolveLocalStream: async () => localStreamId,
          fetch: server.fetch,
          logger: getDefaultLogger(),
          idleUnsubscribeMs: 0,
        });
      const syncA = makeSync(ownerA);
      const syncB = makeSync(ownerB);
      try {
        await expect(syncA.syncSession(sessionId)).resolves.toBe(true);
        expect(server.requests.filter((req) => req.method === 'PUT')).toHaveLength(0);

        const createdB = await ownerB.client
          .stream(localStreamId)
          .create([], JSON.stringify({ created: 'by-b' }));
        await expect(syncB.syncSession(sessionId)).resolves.toBe(true);
        expect(server.requests.filter((req) => req.method === 'PUT')).toHaveLength(1);

        await expect(syncA.syncSession(sessionId)).resolves.toBe(true);
        const readOnA = await ownerA.client
          .stream(localStreamId)
          .readTurn(createdB.updates[0]!.turnId);
        expect(readOnA.kind).toBe('found');
      } finally {
        await Promise.all([syncA.close(), syncB.close()]);
        await Promise.all([ownerA.release(), ownerB.release()]);
      }
    });
  });

  it('pauses uploads on 403 space_read_only while continuing to receive remote updates', async () => {
    await withTempDir(async (dir) => {
      const server = createFakeStreamServer();
      const ownerA = await openNativeOwner(join(dir, 'ro-a.sqlite3'), 51);
      const ownerB = await openNativeOwner(join(dir, 'ro-b.sqlite3'), 52);
      const physicalStreamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
      const remoteId = roostStreamsSyncRemoteId('lody', physicalStreamId);

      const firstB = await ownerB.client.stream(localStreamId).create([], JSON.stringify({ n: 1 }));
      const batch1 = await ownerB.client
        .stream(localStreamId)
        .pullPendingBatch({ remoteId }, { maxBytes: 1024 * 1024 });
      await ownerB.client.stream(localStreamId).confirmPendingBatch({ remoteId }, batch1!.receipt);
      server.appendRaw('lody', physicalStreamId, encodeRoostStreamItems(batch1!.items));

      const syncA = new RoostStreamsSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-ro'),
        isOwned: async () => true,
        acquireOwner: async () => ({
          client: ownerA.client,
          owner: ownerA.owner,
          release: async () => {},
        }),
        resolveLocalStream: async () => localStreamId,
        fetch: server.fetch,
        logger: getDefaultLogger(),
        idleUnsubscribeMs: 0,
      });

      try {
        await expect(syncA.syncSession(sessionId)).resolves.toBe(true);
        expect(
          (await ownerA.client.stream(localStreamId).readTurn(firstB.updates[0]!.turnId)).kind
        ).toBe('found');

        server.setWriteBlocked(403);
        await ownerA.client.stream(localStreamId).create([], JSON.stringify({ blocked: true }));
        await expect(syncA.syncSession(sessionId, { timeoutMs: 2_000 })).resolves.toBe(false);

        const secondB = await ownerB.client
          .stream(localStreamId)
          .create([], JSON.stringify({ n: 2 }));
        const batch2 = await ownerB.client
          .stream(localStreamId)
          .pullPendingBatch({ remoteId }, { maxBytes: 1024 * 1024 });
        server.appendRaw('lody', physicalStreamId, encodeRoostStreamItems(batch2!.items));

        await syncA.syncSession(sessionId, { timeoutMs: 2_000 });
        const readSecond = await ownerA.client
          .stream(localStreamId)
          .readTurn(secondB.updates[0]!.turnId);
        expect(readSecond.kind).toBe('found');

        server.setWriteBlocked(null);
        syncA.nudgeOnline();
        await expect(syncA.syncSession(sessionId, { timeoutMs: 2_000 })).resolves.toBe(true);
        const streamPath = `/ds/lody/${encodeURIComponent(physicalStreamId)}`;
        const bodiesText = (server.streams.get(streamPath)?.bodies ?? [])
          .map((body) => new TextDecoder().decode(body))
          .join('');
        expect(bodiesText).toContain('"blocked":true');
      } finally {
        await syncA.close();
        await Promise.all([ownerA.release(), ownerB.release()]);
      }
    });
  });

  it('repairs missing full-replica dependencies via resetSyncState + resetCursor and bounds retries', async () => {
    await withTempDir(async (dir) => {
      const server = createFakeStreamServer();
      const ownerA = await openNativeOwner(join(dir, 'hole-a.sqlite3'), 61);
      const ownerB = await openNativeOwner(join(dir, 'hole-b.sqlite3'), 62);
      const physicalStreamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
      const remoteId = roostStreamsSyncRemoteId('lody', physicalStreamId);
      const streamB = ownerB.client.stream(localStreamId);

      const parentCreate = await streamB.create([], JSON.stringify({ role: 'parent' }));
      const parentId = parentCreate.updates[0]!.turnId;
      await streamB.seal(parentId, 1n);
      const parentHeader = await streamB.readTurnHeader(parentId);
      if (parentHeader.kind !== 'found' || !parentHeader.turn.sealed) {
        throw new Error('Expected sealed parent');
      }
      const parentBatch = await streamB.pullPendingBatch({ remoteId }, { maxBytes: 1024 * 1024 });
      await streamB.confirmPendingBatch({ remoteId }, parentBatch!.receipt);
      const parentWire = encodeRoostStreamItems(parentBatch!.items);
      server.appendRaw('lody', physicalStreamId, parentWire);

      const childCreate = await streamB.create(
        [{ id: parentId, hash: parentHeader.turn.sealed }],
        JSON.stringify({ role: 'child' })
      );
      const childId = childCreate.updates[0]!.turnId;
      const childBatch = await streamB.pullPendingBatch({ remoteId }, { maxBytes: 1024 * 1024 });
      const childWire = encodeRoostStreamItems(childBatch!.items);
      server.appendRaw('lody', physicalStreamId, childWire);

      let fullGets = 0;
      const gatedFetch: typeof fetch = async (input, init) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        );
        if (
          (init?.method ?? 'GET').toUpperCase() === 'GET' &&
          url.searchParams.get('offset') === '-1'
        ) {
          fullGets += 1;
          if (fullGets === 2) {
            server.setHidePrefixBytes(0);
          }
        }
        return server.fetch(input, init);
      };
      server.setHidePrefixBytes(parentWire.byteLength);

      const syncA = new RoostStreamsSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-hole'),
        isOwned: async () => true,
        acquireOwner: async () => ({
          client: ownerA.client,
          owner: ownerA.owner,
          release: async () => {},
        }),
        resolveLocalStream: async () => localStreamId,
        fetch: gatedFetch,
        logger: getDefaultLogger(),
        idleUnsubscribeMs: 0,
        maxHoleRepairs: 2,
      });

      const permanentlyBrokenSession = 'sess-broken-hole' as SessionId;
      const brokenPhysical = getLoroSessionHistoryStreamId(workspaceId, permanentlyBrokenSession);
      const brokenLocal = `lody-session:${permanentlyBrokenSession}`;
      server.appendRaw('lody', brokenPhysical, childWire);
      const syncBroken = new RoostStreamsSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-hole'),
        isOwned: async () => true,
        acquireOwner: async () => ({
          client: ownerA.client,
          owner: ownerA.owner,
          release: async () => {},
        }),
        resolveLocalStream: async () => brokenLocal,
        fetch: server.fetch,
        logger: getDefaultLogger(),
        idleUnsubscribeMs: 0,
        maxHoleRepairs: 2,
      });

      try {
        await expect(syncA.syncSession(sessionId)).resolves.toBe(true);
        await expect(
          (async () => {
            for (let i = 0; i < 40; i++) {
              const found = await ownerA.client.stream(localStreamId).readTurn(childId);
              if (found.kind === 'found') return true;
              await syncA.syncSession(sessionId, { timeoutMs: 2_000 });
            }
            return false;
          })()
        ).resolves.toBe(true);
        expect(fullGets).toBeGreaterThanOrEqual(2);
        expect(await ownerA.client.stream(localStreamId).pendingTurns(null, 10n)).toEqual([]);

        const brokenPath = `/ds/lody/${encodeURIComponent(brokenPhysical)}`;
        await expect(syncBroken.syncSession(permanentlyBrokenSession)).resolves.toBe(true);
        for (let i = 0; i < 10; i++) {
          await syncBroken.syncSession(permanentlyBrokenSession, { timeoutMs: 1_000 });
        }
        const brokenFullGets = server.requests.filter(
          (req) => req.method === 'GET' && req.path === brokenPath && req.offset === '-1'
        );
        expect(brokenFullGets.length).toBeLessThanOrEqual(3);
        expect((await ownerA.client.stream(brokenLocal).readTurn(childId)).kind).toBe('incomplete');
      } finally {
        await Promise.all([syncA.close(), syncBroken.close()]);
        await Promise.all([ownerA.release(), ownerB.release()]);
      }
    });
  });

  it('evicts idle rooms on TestClock, refreshes expired tokens, never caches failed joins, and purges local stream on remove', async () => {
    await withTempDir(async (dir) => {
      const server = createFakeStreamServer();
      server.setRequireToken('tok-v2');
      let tokenCalls = 0;
      const owner = await openNativeOwner(join(dir, 'idle-evict.sqlite3'), 71);
      const roomHintsDelivered = trackRoomChangeHints(owner.client, localStreamId);
      const physicalStreamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
      const remoteId = roostStreamsSyncRemoteId('lody', physicalStreamId);
      let failOwnershipOnce = true;

      await Effect.runPromise(
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const sync = yield* makeRoostStreamsSync({
            workspaceId,
            streamsBaseUrl: server.baseUrl,
            webSocketEnabled: false,
            auth: (ctx) =>
              Effect.sync(() => {
                tokenCalls += 1;
                return ctx?.reason === 'unauthorized' ? 'tok-v2' : 'tok-v1';
              }),
            isOwned: async () => {
              if (failOwnershipOnce) {
                failOwnershipOnce = false;
                throw new Error('transient metadata error');
              }
              return true;
            },
            acquireOwner: async () => ({
              client: owner.client,
              owner: owner.owner,
              release: async () => {},
            }),
            resolveLocalStream: async () => localStreamId,
            fetch: server.fetch,
            logger: getDefaultLogger(),
            idleUnsubscribeMs: 1_000,
          }).pipe(Scope.provide(scope));

          expect(yield* sync.syncSession(sessionId)).toBe(false);
          expect(sync.activeRoomCount()).toBe(0);

          yield* Effect.promise(() =>
            owner.client.stream(localStreamId).create([], JSON.stringify({ persisted: true }))
          );
          expect(yield* sync.syncSession(sessionId)).toBe(true);
          yield* roomHintsDelivered;
          expect(yield* sync.syncSession(sessionId)).toBe(true);
          expect(sync.activeRoomCount()).toBe(1);
          expect(tokenCalls).toBeGreaterThanOrEqual(2);

          yield* TestClock.adjust(Duration.millis(1_600));
          expect(sync.activeRoomCount()).toBe(0);

          yield* sync.remove(sessionId);
          for (let i = 0; i < 40; i++) {
            const headers = yield* Effect.promise(() =>
              owner.client.stream(localStreamId).latestTurnHeaders(10n)
            );
            if (headers.length === 0) break;
            yield* TestClock.adjust(Duration.millis(10));
          }
          expect(
            yield* Effect.promise(() => owner.client.stream(localStreamId).latestTurnHeaders(10n))
          ).toEqual([]);
          const [cursorAfterPurge] = yield* Effect.promise(() =>
            owner.client
              .stream(localStreamId)
              .readIndex([{ table: ROOST_STREAMS_EXPLICIT_CURSOR_TABLE, key: remoteId }])
          );
          expect(cursorAfterPurge).toBeNull();
          expect(server.streams.size).toBe(1);

          yield* Scope.close(scope, undefined as never);
        }).pipe(Effect.provide(TestClock.layer()))
      );
      await owner.release();
    });
  });

  it('passes workspace authPoolKey and explicit webSocket.auth into makeDurableStream when WS is enabled', async () => {
    await withTempDir(async (dir) => {
      const server = createFakeStreamServer();
      const owner = await openNativeOwner(join(dir, 'ws.sqlite3'), 81);
      let wsProbeCalls = 0;
      const wsFetch: typeof fetch = async (input, init) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        );
        if (url.pathname.endsWith('/ds/ws')) {
          wsProbeCalls += 1;
          return new Response(null, { status: 404 });
        }
        return server.fetch(input, init);
      };
      const sync = new RoostStreamsSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: true,
        auth: () => Effect.succeed('tok-ws'),
        isOwned: async () => true,
        acquireOwner: async () => ({
          client: owner.client,
          owner: owner.owner,
          release: async () => {},
        }),
        resolveLocalStream: async () => localStreamId,
        fetch: wsFetch,
        logger: getDefaultLogger(),
        idleUnsubscribeMs: 0,
      });
      try {
        await owner.client.stream(localStreamId).create([], JSON.stringify({ ws: true }));
        await expect(sync.syncSession(sessionId)).resolves.toBe(true);
        expect(wsProbeCalls).toBeGreaterThanOrEqual(1);
      } finally {
        await sync.close();
        await owner.release();
      }
    });
  });

  it('does not deadlock owner acquisition or leak lease when a caller interrupts syncSession', async () => {
    await withTempDir(async (dir) => {
      const server = createFakeStreamServer();
      const owner = await openNativeOwner(join(dir, 'owner-int.sqlite3'), 82);
      let releaseCount = 0;
      const gate = Promise.withResolvers<void>();
      let acquireCalls = 0;

      const sync = new RoostStreamsSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-int'),
        isOwned: async () => true,
        acquireOwner: async () => {
          acquireCalls += 1;
          await gate.promise;
          return {
            client: owner.client,
            owner: owner.owner,
            release: async () => {
              releaseCount += 1;
            },
          };
        },
        resolveLocalStream: async () => localStreamId,
        fetch: server.fetch,
        logger: getDefaultLogger(),
        idleUnsubscribeMs: 0,
      });

      try {
        const controller = new AbortController();
        const firstSync = sync.syncSession(sessionId, { signal: controller.signal });
        await Promise.resolve();
        controller.abort();
        await expect(firstSync).resolves.toBe(false);

        await owner.client.stream(localStreamId).create([], JSON.stringify({ after: 'abort' }));
        const secondSync = sync.syncSession(sessionId);
        gate.resolve();
        await expect(secondSync).resolves.toBe(true);
        expect(acquireCalls).toBe(1);
      } finally {
        gate.resolve();
        await sync.close();
        expect(releaseCount).toBe(1);
        await owner.release();
      }
    });
  });

  it('cleans up roomScope on interrupted join and returns false when syncSession races close', async () => {
    await withTempDir(async (dir) => {
      const server = createFakeStreamServer();
      const owner = await openNativeOwner(join(dir, 'join-int.sqlite3'), 83);
      const joinEntered = Promise.withResolvers<void>();
      const joinRelease = Promise.withResolvers<void>();
      let blockFirstResolve = true;

      await Effect.runPromise(
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const sync = yield* makeRoostStreamsSync({
            workspaceId,
            streamsBaseUrl: server.baseUrl,
            webSocketEnabled: false,
            auth: () => Effect.succeed('tok-join'),
            isOwned: async () => true,
            acquireOwner: async () => ({
              client: owner.client,
              owner: owner.owner,
              release: async () => {},
            }),
            resolveLocalStream: async () => {
              if (blockFirstResolve) {
                blockFirstResolve = false;
                joinEntered.resolve();
                await joinRelease.promise;
              }
              return localStreamId;
            },
            fetch: server.fetch,
            logger: getDefaultLogger(),
            idleUnsubscribeMs: 0,
          }).pipe(Scope.provide(scope));

          const fiber = yield* Effect.forkChild(sync.syncSession(sessionId));
          yield* Effect.promise(() => joinEntered.promise);
          yield* Fiber.interrupt(fiber);
          joinRelease.resolve();
          expect(sync.activeRoomCount()).toBe(0);

          const closeJoinEntered = Promise.withResolvers<void>();
          const closeJoinRelease = Promise.withResolvers<void>();
          const session2 = 'sess-race-close' as SessionId;
          let closeRaceBlocking = true;
          const raceScope = yield* Scope.make();
          const raceSync = yield* makeRoostStreamsSync({
            workspaceId,
            streamsBaseUrl: server.baseUrl,
            webSocketEnabled: false,
            auth: () => Effect.succeed('tok-race'),
            isOwned: async () => {
              if (closeRaceBlocking) {
                closeRaceBlocking = false;
                closeJoinEntered.resolve();
                await closeJoinRelease.promise;
              }
              return true;
            },
            acquireOwner: async () => ({
              client: owner.client,
              owner: owner.owner,
              release: async () => {},
            }),
            resolveLocalStream: async () => `lody-session:${session2}`,
            fetch: server.fetch,
            logger: getDefaultLogger(),
            idleUnsubscribeMs: 0,
          }).pipe(Scope.provide(raceScope));

          const racing = yield* Effect.forkChild(raceSync.syncSession(session2));
          yield* Effect.promise(() => closeJoinEntered.promise);
          const closing = yield* Effect.forkChild(raceSync.close);
          closeJoinRelease.resolve();
          const racedResult = yield* Fiber.join(racing);
          yield* Fiber.join(closing);
          expect(racedResult).toBe(false);
          expect(raceSync.activeRoomCount()).toBe(0);

          yield* Scope.close(raceScope, undefined as never);
          yield* Scope.close(scope, undefined as never);
        })
      );
      await owner.release();
    });
  });

  it('coalesces concurrent wake during in-flight enqueue and closes room when ownership is revoked', async () => {
    await withTempDir(async (dir) => {
      const server = createFakeStreamServer();
      const ownerA = await openNativeOwner(join(dir, 'coal-a.sqlite3'), 84);
      const ownerB = await openNativeOwner(join(dir, 'coal-b.sqlite3'), 85);
      const physicalStreamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
      const remoteId = roostStreamsSyncRemoteId('lody', physicalStreamId);
      const ownedGate = Promise.withResolvers<void>();
      let gateFirstOwned = true;
      let owned = true;

      const syncA = new RoostStreamsSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-coal'),
        isOwned: async () => {
          if (gateFirstOwned) {
            gateFirstOwned = false;
            await ownedGate.promise;
          }
          return owned;
        },
        acquireOwner: async () => ({
          client: ownerA.client,
          owner: ownerA.owner,
          release: async () => {},
        }),
        resolveLocalStream: async () => localStreamId,
        fetch: server.fetch,
        logger: getDefaultLogger(),
        idleUnsubscribeMs: 0,
      });

      const turnImported = Promise.withResolvers<void>();
      let targetTurnId: Uint8Array | undefined;
      const unsubscribeChanges = ownerA.client.onChanges(localStreamId, () => {
        if (!targetTurnId) return;
        void ownerA.client
          .stream(localStreamId)
          .readTurn(targetTurnId)
          .then((read) => {
            if (read.kind === 'found') turnImported.resolve();
          });
      });

      try {
        syncA.enqueue(sessionId);
        await Promise.resolve();
        syncA.wake(sessionId);

        const createdB = await ownerB.client
          .stream(localStreamId)
          .create([], JSON.stringify({ from: 'peer-during-enqueue' }));
        targetTurnId = createdB.updates[0]!.turnId;
        const batch = await ownerB.client
          .stream(localStreamId)
          .pullPendingBatch({ remoteId }, { maxBytes: 1024 * 1024 });
        server.appendRaw('lody', physicalStreamId, encodeRoostStreamItems(batch!.items));

        ownedGate.resolve();
        await turnImported.promise;
        expect((await ownerA.client.stream(localStreamId).readTurn(targetTurnId)).kind).toBe(
          'found'
        );
        expect(syncA.activeRoomCount()).toBe(1);

        owned = false;
        syncA.recheck(sessionId);
        await expect(syncA.syncSession(sessionId)).resolves.toBe(true);
        expect(syncA.activeRoomCount()).toBe(0);
      } finally {
        unsubscribeChanges();
        ownedGate.resolve();
        await syncA.close();
        await Promise.all([ownerA.release(), ownerB.release()]);
      }
    });
  });

  it('purges full generation chain in reverse order on remove and falls back to root when resolution fails', async () => {
    await withTempDir(async (dir) => {
      const server = createFakeStreamServer();
      const owner = await openNativeOwner(join(dir, 'purge-chain.sqlite3'), 86);
      const rootId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
      const gen1Id = `${rootId}:gen1`;
      const gen2Id = `${rootId}:gen2`;
      await owner.client.stream(rootId).create([], JSON.stringify({ g: 0 }));
      await owner.client.stream(gen1Id).create([], JSON.stringify({ g: 1 }));
      await owner.client.stream(gen2Id).create([], JSON.stringify({ g: 2 }));

      const purgedOrder: string[] = [];
      const chainPurged = Promise.withResolvers<void>();
      const fallbackPurged = Promise.withResolvers<void>();
      const originalPurge = owner.client.purgeStream.bind(owner.client);
      const instrumentedClient = new Proxy(owner.client, {
        get(target, prop, receiver) {
          if (prop === 'purgeStream') {
            return async (
              streamId: string,
              opts?: Parameters<typeof originalPurge>[1],
              callOpts?: Parameters<typeof originalPurge>[2]
            ) => {
              purgedOrder.push(streamId);
              const result = await originalPurge(streamId, opts, callOpts);
              if (purgedOrder.length === 3) chainPurged.resolve();
              return result;
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const fallbackClient = new Proxy(owner.client, {
        get(target, prop, receiver) {
          if (prop === 'purgeStream') {
            return async (
              streamId: string,
              opts?: Parameters<typeof originalPurge>[1],
              callOpts?: Parameters<typeof originalPurge>[2]
            ) => {
              const result = await originalPurge(streamId, opts, callOpts);
              fallbackPurged.resolve();
              return result;
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });

      const sync = new RoostStreamsSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-purge'),
        isOwned: async () => true,
        acquireOwner: async () => ({
          client: instrumentedClient,
          owner: owner.owner,
          release: async () => {},
        }),
        resolveGenerationChain: async () => [rootId, gen1Id, gen2Id],
        fetch: server.fetch,
        logger: getDefaultLogger(),
        idleUnsubscribeMs: 0,
      });

      const session2 = 'sess-purge-fallback' as SessionId;
      const root2 = getLoroSessionHistoryStreamId(workspaceId, session2);
      await owner.client.stream(root2).create([], JSON.stringify({ fallback: true }));
      const syncFallback = new RoostStreamsSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-purge'),
        isOwned: async () => true,
        acquireOwner: async () => ({
          client: fallbackClient,
          owner: owner.owner,
          release: async () => {},
        }),
        resolveGenerationChain: async () => {
          throw new Error('corrupt generation index');
        },
        fetch: server.fetch,
        logger: getDefaultLogger(),
        idleUnsubscribeMs: 0,
      });

      try {
        sync.remove(sessionId);
        await chainPurged.promise;
        expect(purgedOrder).toEqual([gen2Id, gen1Id, rootId]);
        expect(await owner.client.stream(rootId).latestTurnHeaders(10n)).toEqual([]);
        expect(await owner.client.stream(gen1Id).latestTurnHeaders(10n)).toEqual([]);
        expect(await owner.client.stream(gen2Id).latestTurnHeaders(10n)).toEqual([]);

        syncFallback.remove(session2);
        await fallbackPurged.promise;
        expect(await owner.client.stream(root2).latestTurnHeaders(10n)).toEqual([]);
      } finally {
        await Promise.all([sync.close(), syncFallback.close()]);
        await owner.release();
      }
    });
  });

  it('never uploads a rewritten history over one the remote already has', async () => {
    await withTempDir(async (dir) => {
      const server = createFakeStreamServer();
      const owner = await openNativeOwner(join(dir, 'gen-rotate.sqlite3'), 87);
      const postSyncSession = 'sess-post-sync-gen' as SessionId;
      const postGen = new RoostHistoryGeneration(
        owner.client,
        owner.owner,
        postSyncSession,
        workspaceId
      );

      const sync = new RoostStreamsSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-gen'),
        isOwned: async () => true,
        acquireOwner: async () => ({
          client: owner.client,
          owner: owner.owner,
          release: async () => {},
        }),
        fetch: server.fetch,
        logger: getDefaultLogger(),
        idleUnsubscribeMs: 0,
      });

      try {
        await postGen.resolve();
        const gen1Id = postGen.observationStream;
        const t1 = await owner.client.stream(gen1Id).create([], JSON.stringify({ gen: 1 }));
        await expect(sync.syncSession(postSyncSession)).resolves.toBe(true);
        const postCountAfterGen1 = server.requests.filter((req) => req.method === 'POST').length;

        await postGen.replace([], 'op-post-sync-rotate');
        const gen2Id = postGen.observationStream;
        const t2 = await owner.client.stream(gen2Id).create([], JSON.stringify({ gen: 2 }));
        await expect(sync.syncSession(postSyncSession)).resolves.toBe(false);
        expect(server.requests.filter((req) => req.method === 'POST')).toHaveLength(
          postCountAfterGen1
        );
        const postPath = `/ds/lody/${encodeURIComponent(getLoroSessionHistoryStreamId(workspaceId, postSyncSession))}`;
        const postBodies = server.streams.get(postPath)?.bodies ?? [];
        const uploadedText = postBodies.map((body) => new TextDecoder().decode(body)).join('');
        expect(uploadedText).not.toContain('op-post-sync-rotate');
        expect(uploadedText).not.toContain('"gen":2');
        expect((await owner.client.stream(gen2Id).readTurn(t1.updates[0]!.turnId)).kind).toBe(
          'notFound'
        );
        expect((await owner.client.stream(gen2Id).readTurn(t2.updates[0]!.turnId)).kind).toBe(
          'found'
        );

        const postPhysical = getLoroSessionHistoryStreamId(workspaceId, postSyncSession);
        const postRemoteId = roostStreamsSyncRemoteId('lody', postPhysical);
        const cursorKey = { table: ROOST_STREAMS_EXPLICIT_CURSOR_TABLE, key: postRemoteId };
        const syncedKey = { table: ROOST_STREAMS_EXPLICIT_SYNCED_TABLE, key: postRemoteId };
        const [cursorBefore, syncedBefore] = await owner.client
          .stream(gen1Id)
          .readIndex([cursorKey, syncedKey]);
        expect(syncedBefore).not.toBeNull();
        expect(
          await owner.client
            .stream(gen1Id)
            .compareAndWriteIndex(
              [{ ...cursorKey, value: cursorBefore ?? null }],
              [{ ...cursorKey, value: null }]
            )
        ).toBe(true);
        const restartedSync = new RoostStreamsSyncLegacy({
          workspaceId,
          streamsBaseUrl: server.baseUrl,
          webSocketEnabled: false,
          auth: () => Effect.succeed('tok-gen'),
          isOwned: async () => true,
          acquireOwner: async () => ({
            client: owner.client,
            owner: owner.owner,
            release: async () => {},
          }),
          fetch: server.fetch,
          logger: getDefaultLogger(),
          idleUnsubscribeMs: 0,
        });
        try {
          await expect(restartedSync.syncSession(postSyncSession)).resolves.toBe(false);
        } finally {
          await restartedSync.close();
        }
      } finally {
        await sync.close();
        await owner.release();
      }
    });
  });

  describe('history rewritten before its first upload', () => {
    const rewritten = 'sess-rewritten' as SessionId;
    const physical = getLoroSessionHistoryStreamId(workspaceId, rewritten);
    const streamPath = `/ds/lody/${encodeURIComponent(physical)}`;
    const syncFor = (server: FakeStreamServer, owner: RoostStreamsSyncOwner) =>
      new RoostStreamsSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-rewritten'),
        isOwned: async () => true,
        acquireOwner: async () => ({ ...owner, release: async () => {} }),
        fetch: server.fetch,
        logger: getDefaultLogger(),
        idleUnsubscribeMs: 0,
      });
    const userTurn = (id: string, text: string) =>
      ({
        id,
        role: 'user',
        content: text,
        timestamp: '2026-12-24T00:00:00.000Z',
      }) as unknown as SessionHistoryInput;
    const rewrite = async (owner: RoostStreamsSyncOwner) => {
      const generation = new RoostHistoryGeneration(
        owner.client,
        owner.owner,
        rewritten,
        workspaceId
      );
      await generation.resolve();
      await owner.client.stream(physical).create([], JSON.stringify({ text: 'before-rewrite' }));
      await generation.replace([userTurn('u1', 'first'), userTurn('u2', 'second')], 'op-rewrite');
      expect(generation.observationStream).not.toBe(physical);
      return generation;
    };

    it('uploads only the rewritten history, verified by another device under the shared name', async () => {
      await withTempDir(async (dir) => {
        const server = createFakeStreamServer();
        const owner = await openNativeOwner(join(dir, 'a.sqlite3'), 91);
        const peer = await openNativeOwner(join(dir, 'b.sqlite3'), 92);
        const sync = syncFor(server, owner);
        const peerSync = syncFor(server, peer);
        try {
          const generation = await rewrite(owner);
          await expect(sync.syncSession(rewritten)).resolves.toBe(true);
          await expect(peerSync.syncSession(rewritten)).resolves.toBe(true);

          const local = await generation.history.readVisiblePrimaries();
          const remote = new NodeLodyHistory(peer.client.stream(physical), peer.owner);
          await remote.catchUpIndex();
          const received = await remote.readVisiblePrimaries();
          expect(local).toHaveLength(2);
          expect(received.map((row) => row.primary.turnId)).toEqual(
            local.map((row) => row.primary.turnId)
          );
          expect(received.map((row) => row.primary.businessId)).toEqual(['u1', 'u2']);
          for (const row of received) {
            await expect(
              peer.client.stream(physical).verification(row.primary.turnId)
            ).resolves.toBe('ancestorsVerified');
          }
          const uploaded = server.streams
            .get(streamPath)!
            .bodies.map((body) => new TextDecoder().decode(body))
            .join('');
          expect(uploaded).not.toContain('before-rewrite');
          expect(uploaded).not.toContain('op-rewrite');

          // The peer replies in the shared stream and the reply reaches the rewritten history.
          const reply = await peer.client
            .stream(physical)
            .create([], JSON.stringify({ from: 'peer' }));
          await expect(peerSync.syncSession(rewritten)).resolves.toBe(true);
          await expect(sync.syncSession(rewritten)).resolves.toBe(true);
          const tip = owner.client.stream(generation.observationStream);
          expect((await tip.readTurn(reply.updates[0]!.turnId)).kind).toBe('found');
        } finally {
          await Promise.all([sync.close(), peerSync.close()]);
          await Promise.all([owner.release(), peer.release()]);
        }
      });
    });

    it('resumes in the background after a restart', async () => {
      await withTempDir(async (dir) => {
        const server = createFakeStreamServer();
        const owner = await openNativeOwner(join(dir, 'backlog.sqlite3'), 93);
        const sync = syncFor(server, owner);
        try {
          await rewrite(owner);
          sync.enqueueIfPendingLocal(rewritten);
          await vi.waitFor(() =>
            expect(server.streams.get(streamPath)?.bodies.length ?? 0).toBeGreaterThan(0)
          );
        } finally {
          await sync.close();
          await owner.release();
        }
      });
    });

    it('stays paused when a seal still names the local stream', async () => {
      await withTempDir(async (dir) => {
        const server = createFakeStreamServer();
        const owner = await openNativeOwner(join(dir, 'v1-local.sqlite3'), 94);
        const sync = syncFor(server, owner);
        try {
          const generation = await rewrite(owner);
          const report = await owner.client
            .stream(generation.observationStream)
            .importBatch(sealedV1Turn(generation.observationStream, 94, { text: 'old' }));
          expect(report.statuses.map((status) => status.kind)).toEqual(['applied', 'applied']);
          await expect(sync.syncSession(rewritten)).resolves.toBe(false);
          expect(server.streams.get(streamPath)).toBeUndefined();
        } finally {
          await sync.close();
          await owner.release();
        }
      });
    });

    it('pauses instead of half-importing a message sealed by an older client', async () => {
      await withTempDir(async (dir) => {
        const server = createFakeStreamServer();
        const owner = await openNativeOwner(join(dir, 'v1-remote.sqlite3'), 95);
        const sync = syncFor(server, owner);
        try {
          const generation = await rewrite(owner);
          await expect(sync.syncSession(rewritten)).resolves.toBe(true);
          const bytes = sealedV1Turn(physical, 96, {
            text: 'from an old phone',
          });
          const updates = decodeBatch(bytes);
          server.appendRaw('lody', physical, encodeRoostStreamItems(updates.map(roostFrame)));
          await expect(sync.syncSession(rewritten)).resolves.toBe(false);
          const tip = owner.client.stream(generation.observationStream);
          expect((await tip.readTurn(updates[0]!.turnId)).kind).toBe('notFound');

          const posts = () => server.requests.filter((req) => req.method === 'POST').length;
          const before = posts();
          await tip.create([], JSON.stringify({ text: 'still usable locally' }));
          await expect(sync.syncSession(rewritten)).resolves.toBe(false);
          expect(posts()).toBe(before);
        } finally {
          await sync.close();
          await owner.release();
        }
      });
    });

    it('stays paused when the old history may have reached the remote unconfirmed', async () => {
      await withTempDir(async (dir) => {
        const server = createFakeStreamServer();
        const owner = await openNativeOwner(join(dir, 'attempt.sqlite3'), 97);
        // The upload arrives, then the network is gone: no receipt and no reading it back.
        let offline = false;
        const lossy: typeof fetch = async (input, init) => {
          if (offline) throw new TypeError('network down');
          const response = await server.fetch(input, init);
          if ((init?.method ?? 'GET').toUpperCase() !== 'POST') return response;
          offline = true;
          throw new TypeError('socket closed');
        };
        const first = syncFor({ ...server, fetch: lossy }, owner);
        try {
          await owner.client.stream(physical).create([], JSON.stringify({ text: 'original' }));
          await expect(first.syncSession(rewritten, { timeoutMs: 500 })).resolves.toBe(false);
        } finally {
          await first.close();
        }
        const uploads = server.streams.get(streamPath)!.bodies.length;
        expect(uploads).toBeGreaterThan(0);
        const second = syncFor(server, owner);
        try {
          await rewrite(owner);
          await expect(second.syncSession(rewritten)).resolves.toBe(false);
          expect(server.streams.get(streamPath)!.bodies).toHaveLength(uploads);
        } finally {
          await second.close();
          await owner.release();
        }
      });
    });
  });

  it('pins active sessions against idle eviction and preserves them in pendingWork', async () => {
    await withTempDir(async (dir) => {
      const server = createFakeStreamServer();
      const owner = await openNativeOwner(join(dir, 'active-pin.sqlite3'), 88);
      let active = true;
      const roomHintsDelivered = trackRoomChangeHints(owner.client, localStreamId);

      await Effect.runPromise(
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const sync = yield* makeRoostStreamsSync({
            workspaceId,
            streamsBaseUrl: server.baseUrl,
            webSocketEnabled: false,
            auth: () => Effect.succeed('tok-active'),
            isOwned: async () => true,
            isSessionActive: () => active,
            acquireOwner: async () => ({
              client: owner.client,
              owner: owner.owner,
              release: async () => {},
            }),
            resolveLocalStream: async () => localStreamId,
            fetch: server.fetch,
            logger: getDefaultLogger(),
            idleUnsubscribeMs: 1_000,
          }).pipe(Scope.provide(scope));

          expect(yield* sync.syncSession(sessionId)).toBe(true);
          yield* roomHintsDelivered;
          expect(yield* sync.syncSession(sessionId)).toBe(true);
          expect(sync.activeRoomCount()).toBe(1);
          expect(sync.pendingWork().get(sessionId)).toBe(false);

          yield* TestClock.adjust(Duration.millis(2_500));
          expect(sync.activeRoomCount()).toBe(1);

          active = false;
          yield* TestClock.adjust(Duration.millis(1_500));
          expect(sync.activeRoomCount()).toBe(0);

          yield* Scope.close(scope, undefined as never);
        }).pipe(Effect.provide(TestClock.layer()))
      );
      await owner.release();
    });
  });

  it('imports multi-MiB remote batches cleanly in chunks without hitting worker queue limits', async () => {
    await withTempDir(async (dir) => {
      const server = createFakeStreamServer();
      const ownerA = await openNativeOwner(join(dir, 'chunk-a.sqlite3'), 89);
      const ownerB = await openNativeOwner(join(dir, 'chunk-b.sqlite3'), 90);
      const physicalStreamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
      const remoteId = roostStreamsSyncRemoteId('lody', physicalStreamId);

      const largePayload = JSON.stringify({ blob: 'x'.repeat(600 * 1024) });
      const turnIds: Uint8Array[] = [];
      for (let i = 0; i < 5; i++) {
        const created = await ownerB.client.stream(localStreamId).create([], largePayload);
        turnIds.push(created.updates[0]!.turnId);
      }
      const batch = await ownerB.client
        .stream(localStreamId)
        .pullPendingBatch({ remoteId }, { maxBytes: 10 * 1024 * 1024 });
      expect(batch?.items.length).toBe(5);
      const totalRawBytes = batch!.items.reduce((sum, item) => sum + item.byteLength, 0);
      expect(totalRawBytes).toBeGreaterThan(2 * 1024 * 1024);
      server.appendRaw('lody', physicalStreamId, encodeRoostStreamItems(batch!.items));

      const syncA = new RoostStreamsSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-chunk'),
        isOwned: async () => true,
        acquireOwner: async () => ({
          client: ownerA.client,
          owner: ownerA.owner,
          release: async () => {},
        }),
        resolveLocalStream: async () => localStreamId,
        fetch: server.fetch,
        logger: getDefaultLogger(),
        idleUnsubscribeMs: 0,
      });

      try {
        await expect(syncA.syncSession(sessionId)).resolves.toBe(true);
        for (const turnId of turnIds) {
          expect((await ownerA.client.stream(localStreamId).readTurn(turnId)).kind).toBe('found');
        }
      } finally {
        await syncA.close();
        await Promise.all([ownerA.release(), ownerB.release()]);
      }
    });
  });

  it('evicts idle write-blocked rooms, bounds lock waits on cancel/close, awaits late owner release, and clears retries on disown', async () => {
    await withTempDir(async (dir) => {
      const server = createFakeStreamServer();
      const owner = await openNativeOwner(join(dir, 'hardening.sqlite3'), 91);
      const roomHintsDelivered = trackRoomChangeHints(owner.client, localStreamId);

      await Effect.runPromise(
        Effect.gen(function* () {
          const wbScope = yield* Scope.make();
          const wbSync = yield* makeRoostStreamsSync({
            workspaceId,
            streamsBaseUrl: server.baseUrl,
            webSocketEnabled: false,
            auth: () => Effect.succeed('tok-wb'),
            isOwned: async () => true,
            acquireOwner: async () => ({
              client: owner.client,
              owner: owner.owner,
              release: async () => {},
            }),
            resolveLocalStream: async () => localStreamId,
            fetch: server.fetch,
            logger: getDefaultLogger(),
            idleUnsubscribeMs: 1_000,
          }).pipe(Scope.provide(wbScope));
          yield* Effect.promise(() =>
            owner.client.stream(localStreamId).create([], JSON.stringify({ seed: 1 }))
          );
          expect(yield* wbSync.syncSession(sessionId)).toBe(true);
          server.setWriteBlocked(403);
          yield* Effect.promise(() =>
            owner.client.stream(localStreamId).create([], JSON.stringify({ seed: 2 }))
          );
          expect(yield* wbSync.syncSession(sessionId, { timeoutMs: 2_000 })).toBe(false);
          yield* roomHintsDelivered;
          expect(yield* wbSync.syncSession(sessionId, { timeoutMs: 2_000 })).toBe(false);
          expect(wbSync.activeRoomCount()).toBe(1);
          yield* TestClock.adjust(Duration.millis(1_600));
          expect(wbSync.activeRoomCount()).toBe(0);
          expect(wbSync.pendingBacklogProbes().has(sessionId)).toBe(true);
          const wbPath = `/ds/lody/${encodeURIComponent(getLoroSessionHistoryStreamId(workspaceId, sessionId))}`;
          expect(server.streams.get(wbPath)?.bodies).toHaveLength(1);
          server.setWriteBlocked(null);
          yield* wbSync.nudgeOnline;
          while ((server.streams.get(wbPath)?.bodies.length ?? 0) < 2) {
            yield* Effect.yieldNow;
          }
          expect(server.streams.get(wbPath)?.bodies).toHaveLength(2);
          yield* Scope.close(wbScope, undefined as never);

          let retryOwnedState: 'throw' | 'false' = 'throw';
          const retrySession = 'sess-disown-retry' as SessionId;
          const retryScope = yield* Scope.make();
          const retrySync = yield* makeRoostStreamsSync({
            workspaceId,
            streamsBaseUrl: server.baseUrl,
            webSocketEnabled: false,
            auth: () => Effect.succeed('tok-retry'),
            isOwned: async () => {
              if (retryOwnedState === 'throw') throw new Error('transient');
              return false;
            },
            acquireOwner: async () => ({
              client: owner.client,
              owner: owner.owner,
              release: async () => {},
            }),
            resolveLocalStream: async () => `lody-session:${retrySession}`,
            fetch: server.fetch,
            logger: getDefaultLogger(),
            idleUnsubscribeMs: 0,
          }).pipe(Scope.provide(retryScope));
          yield* retrySync.enqueue(retrySession);
          yield* TestClock.adjust(Duration.millis(1));
          expect(retrySync.pendingWork().has(retrySession)).toBe(true);
          retryOwnedState = 'false';
          expect(yield* retrySync.syncSession(retrySession)).toBe(true);
          expect(retrySync.pendingWork().has(retrySession)).toBe(false);
          yield* Scope.close(retryScope, undefined as never);
        }).pipe(Effect.provide(TestClock.layer()))
      );

      const lockEntered = Promise.withResolvers<void>();
      const lockRelease = Promise.withResolvers<void>();
      let blockFirstOwned = true;
      const lockSync = new RoostStreamsSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-lock'),
        isOwned: async () => {
          if (blockFirstOwned) {
            blockFirstOwned = false;
            lockEntered.resolve();
            await lockRelease.promise;
          }
          return true;
        },
        acquireOwner: async () => ({
          client: owner.client,
          owner: owner.owner,
          release: async () => {},
        }),
        resolveLocalStream: async () => localStreamId,
        fetch: server.fetch,
        logger: getDefaultLogger(),
        idleUnsubscribeMs: 0,
        releaseTimeoutMs: 50,
      });
      try {
        const holder = lockSync.syncSession(sessionId, { timeoutMs: 5_000 });
        await lockEntered.promise;
        lockSync.enqueue(sessionId);
        const controller = new AbortController();
        const waiter = lockSync.syncSession(sessionId, {
          timeoutMs: 5_000,
          signal: controller.signal,
        });
        await Promise.resolve();
        controller.abort();
        await expect(waiter).resolves.toBe(false);
        const closedPromise = lockSync.close();
        await expect(closedPromise).rejects.toBeInstanceOf(RoostSyncDrainIncompleteError);
        lockRelease.resolve();
        await expect(holder).resolves.toBe(false);
      } finally {
        lockRelease.resolve();
        await lockSync.close().catch(() => {});
      }

      const acquireGate = Promise.withResolvers<void>();
      const releaseGate = Promise.withResolvers<void>();
      const releaseStarted = Promise.withResolvers<void>();
      let releaseFinished = false;
      const lateOwnerSync = new RoostStreamsSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-late'),
        isOwned: async () => true,
        acquireOwner: async () => {
          await acquireGate.promise;
          return {
            client: owner.client,
            owner: owner.owner,
            release: async () => {
              releaseStarted.resolve();
              await releaseGate.promise;
              releaseFinished = true;
            },
          };
        },
        resolveLocalStream: async () => localStreamId,
        fetch: server.fetch,
        logger: getDefaultLogger(),
        idleUnsubscribeMs: 0,
      });
      try {
        const syncPending = lateOwnerSync.syncSession(sessionId);
        await Promise.resolve();
        const closing = lateOwnerSync.close();
        acquireGate.resolve();
        await releaseStarted.promise;
        expect(releaseFinished).toBe(false);
        releaseGate.resolve();
        await closing;
        expect(releaseFinished).toBe(true);
        await expect(syncPending).resolves.toBe(false);
      } finally {
        acquireGate.resolve();
        releaseGate.resolve();
        await lateOwnerSync.close();
      }

      const toctouSession = 'sess-toctou-replace' as SessionId;
      const toctouGen = new RoostHistoryGeneration(
        owner.client,
        owner.owner,
        toctouSession,
        workspaceId
      );
      await toctouGen.resolve();
      const rawGen1 = owner.client.stream(toctouGen.observationStream);
      let retiredNotified = 0;
      let injectedReplace = false;
      const toctouStream = new Proxy(rawGen1, {
        get(target, prop, receiver) {
          if (prop === 'pullPendingBatch') {
            return async (
              scopeArg: Parameters<typeof target.pullPendingBatch>[0],
              optsArg: Parameters<typeof target.pullPendingBatch>[1],
              callOptsArg: Parameters<typeof target.pullPendingBatch>[2]
            ) => {
              if (!injectedReplace) {
                injectedReplace = true;
                await toctouGen.replace([], 'op-toctou-race');
              }
              return await target.pullPendingBatch(scopeArg, optsArg, callOptsArg);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const toctouAdapter = createRoostExplicitAdapter({
        client: owner.client,
        localStreamId: toctouGen.observationStream,
        localStream: toctouStream,
        scope: {
          remoteId: roostStreamsSyncRemoteId(
            'lody',
            getLoroSessionHistoryStreamId(workspaceId, toctouSession)
          ),
        },
        partial: false,
        onRetiredGeneration: () => {
          retiredNotified += 1;
        },
      });
      const pulledDuringToctou = await Effect.runPromise(
        toctouAdapter.pullPendingBatch(
          {
            fromPromise: (fn) =>
              Effect.tryPromise({
                try: () => fn(new AbortController().signal),
                catch: (error) => error,
              }),
            fromMaybe: (fn) =>
              Effect.tryPromise({
                try: () => Promise.resolve(fn()),
                catch: (error) => error,
              }),
          },
          { maxPlaintextBytes: 1024 * 1024 }
        )
      );
      expect(pulledDuringToctou).toBeNull();
      expect(retiredNotified).toBe(1);

      await Effect.runPromise(
        Effect.gen(function* () {
          let revMode: 'owned' | 'throw' | 'disowned' = 'owned';
          const revSession = 'sess-retry-disown-open' as SessionId;
          const revScope = yield* Scope.make();
          const revSync = yield* makeRoostStreamsSync({
            workspaceId,
            streamsBaseUrl: server.baseUrl,
            webSocketEnabled: false,
            auth: () => Effect.succeed('tok-rev'),
            isOwned: async () => {
              if (revMode === 'throw') {
                revMode = 'disowned';
                throw new Error('transient metadata error');
              }
              return revMode === 'owned';
            },
            acquireOwner: async () => ({
              client: owner.client,
              owner: owner.owner,
              release: async () => {},
            }),
            resolveLocalStream: async () => `lody-session:${revSession}`,
            fetch: server.fetch,
            logger: getDefaultLogger(),
            idleUnsubscribeMs: 0,
          }).pipe(Scope.provide(revScope));

          expect(yield* revSync.syncSession(revSession)).toBe(true);
          expect(revSync.activeRoomCount()).toBe(1);
          revMode = 'throw';
          yield* revSync.recheck(revSession);
          yield* TestClock.adjust(Duration.millis(1));
          expect(revSync.activeRoomCount()).toBe(1);
          expect(revSync.pendingWork().has(revSession)).toBe(true);

          yield* TestClock.adjust(Duration.millis(2_500));
          yield* TestClock.adjust(Duration.millis(10));
          expect(revSync.activeRoomCount()).toBe(0);
          expect(revSync.pendingWork().has(revSession)).toBe(false);
          yield* Scope.close(revScope, undefined as never);

          const idleSession = 'sess-idle-close-race' as SessionId;
          const idleLocal = `lody-session:${idleSession}`;
          const closeEntered = Promise.withResolvers<void>();
          const closeDrainGate = Promise.withResolvers<void>();
          const events: string[] = [];
          const gatedCloseFetch: typeof fetch = async (input, init) => {
            const url = new URL(
              typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
            );
            if (url.searchParams.get('live') === 'long-poll') {
              return await new Promise<Response>((_, reject) => {
                const finishAbort = () => {
                  closeEntered.resolve();
                  void closeDrainGate.promise.then(() => {
                    events.push('room-drained');
                    reject(new DOMException('Aborted', 'AbortError'));
                  });
                };
                if (init?.signal?.aborted) finishAbort();
                else init?.signal?.addEventListener('abort', finishAbort, { once: true });
              });
            }
            return server.fetch(input, init);
          };
          yield* Effect.promise(() =>
            owner.client.stream(idleLocal).create([], JSON.stringify({ idle: true }))
          );
          const idleScope = yield* Scope.make();
          const idleSync = yield* makeRoostStreamsSync({
            workspaceId,
            streamsBaseUrl: server.baseUrl,
            webSocketEnabled: false,
            auth: () => Effect.succeed('tok-idle-race'),
            isOwned: async () => true,
            acquireOwner: async () => ({
              client: owner.client,
              owner: owner.owner,
              release: async () => {
                events.push('owner-released');
              },
            }),
            resolveLocalStream: async () => idleLocal,
            fetch: gatedCloseFetch,
            logger: getDefaultLogger(),
            idleUnsubscribeMs: 1_000,
          }).pipe(Scope.provide(idleScope));

          expect(yield* idleSync.syncSession(idleSession)).toBe(true);
          expect(idleSync.activeRoomCount()).toBe(1);
          const closeRaceSweep = yield* Effect.forkChild(TestClock.adjust(Duration.millis(1_600)));
          yield* Effect.promise(() => closeEntered.promise);
          expect(idleSync.activeRoomCount()).toBe(0);
          const closeFiber = yield* Effect.forkChild(idleSync.close);
          yield* Effect.yieldNow;
          expect(events).toEqual([]);
          closeDrainGate.resolve();
          yield* Fiber.join(closeFiber);
          yield* Fiber.join(closeRaceSweep);
          expect(events).toEqual(['room-drained', 'owner-released']);
          yield* Scope.close(idleScope, undefined as never);
        }).pipe(Effect.provide(TestClock.layer()))
      );

      await owner.release();
    });
  });

  it('contains DurableReleaseFailure defects across idle sweep, remove purge, and close without deadlocking or leaking owner lease', async () => {
    await withTempDir(async (dir) => {
      const server = createFakeStreamServer();
      const owner = await openNativeOwner(join(dir, 'release-defect.sqlite3'), 92);
      const stalledResolvers: (() => void)[] = [];
      const stalledSessions = new Set<string>();
      const stalledEntered = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
      const stallFetch: typeof fetch = async (input, init) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        );
        if (url.searchParams.get('live') === 'long-poll') {
          for (const sid of stalledSessions) {
            if (url.pathname.includes(encodeURIComponent(sid))) {
              stalledEntered.get(sid)?.resolve();
              return await new Promise<Response>((_, reject) => {
                stalledResolvers.push(() => reject(new DOMException('Released', 'AbortError')));
              });
            }
          }
        }
        return server.fetch(input, init);
      };

      try {
        await Effect.runPromise(
          Effect.gen(function* () {
            const s1 = 'sess-defect-s1' as SessionId;
            const s2 = 'sess-defect-s2' as SessionId;
            const s3 = 'sess-defect-s3' as SessionId;
            const s4 = 'sess-defect-s4' as SessionId;
            stalledSessions.add(s1);
            stalledSessions.add(s3);
            stalledSessions.add(s4);
            stalledEntered.set(s1, Promise.withResolvers<void>());
            stalledEntered.set(s3, Promise.withResolvers<void>());
            stalledEntered.set(s4, Promise.withResolvers<void>());

            for (const sid of [s1, s2, s3, s4]) {
              yield* Effect.promise(() =>
                owner.client.stream(`lody-session:${sid}`).create([], JSON.stringify({ sid }))
              );
            }

            let ownerReleased = 0;
            const purgedS3 = Promise.withResolvers<void>();
            const origPurge = owner.client.purgeStream.bind(owner.client);
            const trackedClient = new Proxy(owner.client, {
              get(target, prop, receiver) {
                if (prop === 'purgeStream') {
                  return async (
                    streamId: string,
                    opts?: Parameters<typeof origPurge>[1],
                    callOpts?: Parameters<typeof origPurge>[2]
                  ) => {
                    const res = await origPurge(streamId, opts, callOpts);
                    if (streamId === `lody-session:${s3}`) purgedS3.resolve();
                    return res;
                  };
                }
                const value = Reflect.get(target, prop, target);
                return typeof value === 'function' ? value.bind(target) : value;
              },
            });

            const scope = yield* Scope.make();
            const sync = yield* makeRoostStreamsSync({
              workspaceId,
              streamsBaseUrl: server.baseUrl,
              webSocketEnabled: false,
              auth: () => Effect.succeed('tok-defect'),
              isOwned: async () => true,
              acquireOwner: async () => ({
                client: trackedClient,
                owner: owner.owner,
                release: async () => {
                  ownerReleased += 1;
                },
              }),
              resolveLocalStream: async (_c, _o, sid) => `lody-session:${sid}`,
              fetch: stallFetch,
              logger: getDefaultLogger(),
              idleUnsubscribeMs: 1_000,
              releaseTimeoutMs: 50,
            }).pipe(Scope.provide(scope));

            expect(yield* sync.syncSession(s1)).toBe(true);
            expect(yield* sync.syncSession(s2)).toBe(true);
            yield* Effect.promise(() => stalledEntered.get(s1)!.promise);
            expect(sync.activeRoomCount()).toBe(2);

            yield* TestClock.adjust(Duration.millis(1_600));
            yield* TestClock.adjust(Duration.millis(200));
            expect(sync.activeRoomCount()).toBe(0);

            expect(yield* sync.syncSession(s3)).toBe(true);
            yield* Effect.promise(() => stalledEntered.get(s3)!.promise);
            yield* sync.remove(s3);
            yield* TestClock.adjust(Duration.millis(200));
            yield* Effect.promise(() => purgedS3.promise);
            expect(
              yield* Effect.promise(() =>
                owner.client.stream(`lody-session:${s3}`).latestTurnHeaders(10n)
              )
            ).toEqual([]);

            expect(yield* sync.syncSession(s4)).toBe(true);
            yield* Effect.promise(() => stalledEntered.get(s4)!.promise);
            const closing = yield* Effect.forkChild(sync.close);
            yield* TestClock.adjust(Duration.millis(200));
            const closeExit = yield* Fiber.await(closing);
            expect(Exit.isFailure(closeExit)).toBe(true);
            expect(ownerReleased).toBe(1);
            yield* Scope.close(scope, Exit.void);

            const s5 = 'sess-defect-s5-scope-only' as SessionId;
            stalledSessions.add(s5);
            stalledEntered.set(s5, Promise.withResolvers<void>());
            yield* Effect.promise(() =>
              owner.client.stream(`lody-session:${s5}`).create([], JSON.stringify({ sid: s5 }))
            );
            let scopeOnlyOwnerReleased = 0;
            const scopeOnly = yield* Scope.make();
            const scopeOnlySync = yield* makeRoostStreamsSync({
              workspaceId,
              streamsBaseUrl: server.baseUrl,
              webSocketEnabled: false,
              auth: () => Effect.succeed('tok-defect-scope'),
              isOwned: async () => true,
              acquireOwner: async () => ({
                client: owner.client,
                owner: owner.owner,
                release: async () => {
                  scopeOnlyOwnerReleased += 1;
                },
              }),
              resolveLocalStream: async () => `lody-session:${s5}`,
              fetch: stallFetch,
              logger: getDefaultLogger(),
              idleUnsubscribeMs: 0,
              releaseTimeoutMs: 50,
            }).pipe(Scope.provide(scopeOnly));

            expect(yield* scopeOnlySync.syncSession(s5)).toBe(true);
            yield* Effect.promise(() => stalledEntered.get(s5)!.promise);
            const scopeClosing = yield* Effect.forkChild(Scope.close(scopeOnly, Exit.void));
            yield* TestClock.adjust(Duration.millis(200));
            yield* Fiber.join(scopeClosing);
            expect(scopeOnlyOwnerReleased).toBe(1);
          }).pipe(Effect.provide(TestClock.layer()))
        );
      } finally {
        for (const release of stalledResolvers) release();
        await owner.release();
      }
    });
  });

  it('probes idle local backlog without opening Streams rooms for clean sessions, drains dirty ones transiently, and enforces maxResidentRooms LRU cap', async () => {
    await withTempDir(async (dir) => {
      const server = createFakeStreamServer();
      const owner = await openNativeOwner(join(dir, 'backlog-cap.sqlite3'), 93);
      const cleanIds = Array.from({ length: 10 }, (_, i) => `sess-clean-${i}` as SessionId);
      const dirtyA = 'sess-dirty-a' as SessionId;
      const dirtyB = 'sess-dirty-b' as SessionId;
      await owner.client
        .stream(`lody-session:${dirtyA}`)
        .create([], JSON.stringify({ dirty: 'a' }));
      await owner.client
        .stream(`lody-session:${dirtyB}`)
        .create([], JSON.stringify({ dirty: 'b' }));

      const dirtyClosed = Promise.withResolvers<void>();
      let dirtyClosedCount = 0;
      let probeChecked = 0;
      const allProbesFinished = Promise.withResolvers<void>();
      const totalProbes = cleanIds.length + 2;
      const pinnedIds = new Set<SessionId>();
      const origOnChanges = owner.client.onChanges.bind(owner.client);
      const trackedOwnerClient = new Proxy(owner.client, {
        get(target, prop) {
          if (prop === 'onChanges') {
            return (
              streamId: string,
              cb: Parameters<typeof origOnChanges>[1],
              opts?: Parameters<typeof origOnChanges>[2]
            ) => {
              const unsub = origOnChanges(streamId, cb, opts);
              return () => {
                unsub();
                if (
                  streamId === `lody-session:${dirtyA}` ||
                  streamId === `lody-session:${dirtyB}`
                ) {
                  dirtyClosedCount += 1;
                  if (dirtyClosedCount === 2) dirtyClosed.resolve();
                }
              };
            };
          }
          const val = Reflect.get(target, prop, target);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });

      await Effect.runPromise(
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const sync = yield* makeRoostStreamsSync({
            workspaceId,
            streamsBaseUrl: server.baseUrl,
            webSocketEnabled: false,
            auth: () => Effect.succeed('tok-cap'),
            isOwned: async () => true,
            isSessionActive: (sid) => pinnedIds.has(sid),
            acquireOwner: async () => ({
              client: trackedOwnerClient,
              owner: owner.owner,
              release: async () => {},
            }),
            resolveLocalStream: async (_c, _o, sid) => {
              probeChecked += 1;
              if (probeChecked >= totalProbes) allProbesFinished.resolve();
              return `lody-session:${sid}`;
            },
            fetch: server.fetch,
            logger: getDefaultLogger(),
            idleUnsubscribeMs: 0,
            maxResidentRooms: 2,
          }).pipe(Scope.provide(scope));

          for (const cid of cleanIds) yield* sync.enqueueIfPendingLocal(cid);
          yield* sync.enqueueIfPendingLocal(dirtyA);
          yield* sync.enqueueIfPendingLocal(dirtyB);

          yield* Effect.promise(() =>
            Promise.all([allProbesFinished.promise, dirtyClosed.promise])
          );
          while (sync.pendingBacklogProbes().size > 0) {
            yield* TestClock.adjust(Duration.millis(1));
          }
          expect(sync.activeRoomCount()).toBe(0);
          const pathA = `/ds/lody/${encodeURIComponent(getLoroSessionHistoryStreamId(workspaceId, dirtyA))}`;
          const pathB = `/ds/lody/${encodeURIComponent(getLoroSessionHistoryStreamId(workspaceId, dirtyB))}`;
          expect(server.streams.get(pathA)?.bodies).toHaveLength(1);
          expect(server.streams.get(pathB)?.bodies).toHaveLength(1);
          for (const cid of cleanIds) {
            const cleanPath = `/ds/lody/${encodeURIComponent(getLoroSessionHistoryStreamId(workspaceId, cid))}`;
            expect(server.requests.some((req) => req.path === cleanPath)).toBe(false);
          }

          const capA = 'sess-cap-a' as SessionId;
          const capB = 'sess-cap-b' as SessionId;
          const capC = 'sess-cap-c' as SessionId;
          pinnedIds.add(capA);
          expect(yield* sync.syncSession(capA)).toBe(true);
          yield* TestClock.adjust(Duration.millis(10));
          expect(yield* sync.syncSession(capB)).toBe(true);
          expect(sync.activeRoomCount()).toBe(2);

          yield* TestClock.adjust(Duration.millis(10));
          expect(yield* sync.syncSession(capC)).toBe(true);
          expect(sync.activeRoomCount()).toBe(2);

          yield* Scope.close(scope, Exit.void);
        }).pipe(Effect.provide(TestClock.layer()))
      );
      await owner.release();
    });
  });

  it('closes failed offline backlog probes without leaking rooms, recovers via nudgeOnline, trims concurrent join bursts, and retains unsettled rooms in pendingWork', async () => {
    await withTempDir(async (dir) => {
      const server = createFakeStreamServer();
      const owner = await openNativeOwner(join(dir, 'offline-probe-cap.sqlite3'), 94);
      const offlineIds = Array.from(
        { length: 5 },
        (_, i) => `sess-offline-probe-${i}` as SessionId
      );
      for (const sid of offlineIds) {
        await owner.client
          .stream(`lody-session:${sid}`)
          .create([], JSON.stringify({ offline: sid }));
      }
      const unsettledId = 'sess-unsettled-pinned' as SessionId;
      await owner.client
        .stream(`lody-session:${unsettledId}`)
        .create([], JSON.stringify({ pinned: true }));

      let offline = true;
      let maxObservedRooms = 0;
      const onlineUploadedStreams = new Set<string>();
      const allOnlineUploaded = Promise.withResolvers<void>();
      const unsettledFetched = Promise.withResolvers<void>();
      const fetched = new Map(offlineIds.map((id) => [id, Promise.withResolvers<void>()]));
      const offlineRoomClosed = new Map(
        offlineIds.map((id) => [id, Promise.withResolvers<void>()])
      );
      const retirementIds = ['probe-retirement-a', 'probe-retirement-b'] as SessionId[];
      const retirementEntered = retirementIds.map(() => Promise.withResolvers<void>());
      const releaseRetirement = Promise.withResolvers<void>();
      const releaseSecondJoin = Promise.withResolvers<void>();
      let onlineClosedCount = 0;
      const allOnlineClosed = Promise.withResolvers<void>();
      const offlineStreamIds = new Set(offlineIds.map((sid) => `lody-session:${sid}`));
      const origOnChanges = owner.client.onChanges.bind(owner.client);
      const trackedOwnerClient = new Proxy(owner.client, {
        get(target, prop) {
          if (prop === 'onChanges') {
            return (
              streamId: string,
              cb: Parameters<typeof origOnChanges>[1],
              opts?: Parameters<typeof origOnChanges>[2]
            ) => {
              const unsub = origOnChanges(streamId, cb, opts);
              return () => {
                unsub();
                if (!offlineStreamIds.has(streamId)) return;
                if (offline) {
                  offlineRoomClosed
                    .get(streamId.slice('lody-session:'.length) as SessionId)
                    ?.resolve();
                } else {
                  onlineClosedCount += 1;
                  if (onlineClosedCount >= offlineIds.length) allOnlineClosed.resolve();
                }
              };
            };
          }
          const val = Reflect.get(target, prop, target);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
      const offlineProbeFetch: typeof fetch = async (input, init) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        );
        if (offline) {
          if (
            url.pathname ===
            `/ds/lody/${encodeURIComponent(getLoroSessionHistoryStreamId(workspaceId, unsettledId))}`
          )
            unsettledFetched.resolve();
          for (const sid of offlineIds) {
            if (
              url.pathname ===
              `/ds/lody/${encodeURIComponent(getLoroSessionHistoryStreamId(workspaceId, sid))}`
            )
              fetched.get(sid)!.resolve();
          }
          return new Response('unavailable', { status: 503 });
        }
        const response = await server.fetch(input, init);
        if ((init?.method ?? 'GET').toUpperCase() === 'POST' && response.ok) {
          for (const sid of offlineIds) {
            const path = `/ds/lody/${encodeURIComponent(getLoroSessionHistoryStreamId(workspaceId, sid))}`;
            if (url.pathname === path) {
              onlineUploadedStreams.add(sid);
              if (onlineUploadedStreams.size >= offlineIds.length) allOnlineUploaded.resolve();
            }
          }
        }
        return response;
      };

      await Effect.runPromise(
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const sync = yield* makeRoostStreamsSync({
            workspaceId,
            streamsBaseUrl: server.baseUrl,
            webSocketEnabled: false,
            auth: () => Effect.succeed('tok-offline-probe'),
            isOwned: async (sid) => {
              const index = retirementIds.indexOf(sid);
              if (index < 0) return true;
              retirementEntered[index]!.resolve();
              await releaseRetirement.promise;
              return false;
            },
            acquireOwner: async () => ({
              client: trackedOwnerClient,
              owner: owner.owner,
              release: async () => {},
            }),
            resolveLocalStream: async (_c, _o, sid) => {
              // Hold one native join behind its sibling's fetch to exercise uneven worker progress.
              if (sid === offlineIds[1]) await releaseSecondJoin.promise;
              maxObservedRooms = Math.max(maxObservedRooms, sync.activeRoomCount());
              return `lody-session:${sid}`;
            },
            fetch: offlineProbeFetch,
            logger: getDefaultLogger(),
            idleUnsubscribeMs: 0,
            maxResidentRooms: 2,
            syncTimeoutMs: 50,
          }).pipe(Scope.provide(scope));

          for (const sid of offlineIds) yield* sync.enqueueIfPendingLocal(sid);
          for (const sid of retirementIds) yield* sync.enqueueIfPendingLocal(sid);
          // Both native joins must reach transport before either shared-clock deadline advances.
          for (let start = 0; start < offlineIds.length; start += 2) {
            const wave = offlineIds.slice(start, start + 2);
            if (start === 0) {
              yield* Effect.promise(() => fetched.get(wave[0]!)!.promise);
              releaseSecondJoin.resolve();
            }
            yield* Effect.promise(() => Promise.all(wave.map((sid) => fetched.get(sid)!.promise)));
            maxObservedRooms = Math.max(maxObservedRooms, sync.activeRoomCount());
            yield* TestClock.adjust(Duration.millis(60));
            yield* Effect.promise(() =>
              Promise.all(wave.map((sid) => offlineRoomClosed.get(sid)!.promise))
            );
          }
          // Occupying both queue workers proves the preceding probes finished their retry handoff,
          // unlike room unsubscribe, which occurs before probe retirement.
          yield* Effect.promise(() => Promise.all(retirementEntered.map((entry) => entry.promise)));
          releaseRetirement.resolve();
          while (retirementIds.some((id) => sync.pendingBacklogProbes().has(id))) {
            yield* Effect.yieldNow;
          }
          expect(maxObservedRooms).toBeLessThanOrEqual(2);
          expect(sync.activeRoomCount()).toBe(0);
          expect(sync.pendingBacklogProbes().size).toBe(offlineIds.length);
          for (const sid of offlineIds) {
            expect(sync.pendingBacklogProbes().has(sid)).toBe(true);
            expect(sync.pendingWork().has(sid)).toBe(false);
          }

          const unsettledFiber = yield* Effect.forkChild(
            sync.syncSession(unsettledId, { timeoutMs: 50 })
          );
          yield* Effect.promise(() => unsettledFetched.promise);
          yield* TestClock.adjust(Duration.millis(60));
          expect(yield* Fiber.join(unsettledFiber)).toBe(false);
          expect(sync.activeRoomCount()).toBe(1);
          expect(sync.pendingWork().has(unsettledId)).toBe(true);

          offline = false;
          yield* sync.nudgeOnline;
          yield* Effect.promise(() =>
            Promise.all([allOnlineUploaded.promise, allOnlineClosed.promise])
          );
          while (sync.pendingBacklogProbes().size > 0) {
            yield* TestClock.adjust(Duration.millis(1));
          }
          expect(sync.pendingBacklogProbes().size).toBe(0);
          expect(yield* sync.syncSession(unsettledId, { timeoutMs: 2_000 })).toBe(true);

          const burstIds = ['sess-burst-0', 'sess-burst-1', 'sess-burst-2', 'sess-burst-3'].map(
            (id) => id as SessionId
          );
          const burstResults = yield* Effect.forEach(
            burstIds,
            (sid) => sync.syncSession(sid, { timeoutMs: 2_000 }),
            { concurrency: 'unbounded' }
          );
          expect(burstResults).toEqual([true, true, true, true]);
          expect(maxObservedRooms).toBeLessThanOrEqual(2);
          expect(sync.activeRoomCount()).toBeLessThanOrEqual(2);

          let dirtyGen = 0;
          let racedOnce = false;
          let drainedGen = -1;
          const raceSession = 'sess-pull-dirty-race' as SessionId;
          const raceStreamId = `lody-session:${raceSession}`;
          const rawRaceStream = owner.client.stream(raceStreamId);
          const racedStream = new Proxy(rawRaceStream, {
            get(target, prop, receiver) {
              if (prop === 'pullPendingBatch') {
                return async (
                  scopeArg: Parameters<typeof target.pullPendingBatch>[0],
                  optsArg: Parameters<typeof target.pullPendingBatch>[1],
                  callOptsArg: Parameters<typeof target.pullPendingBatch>[2]
                ) => {
                  if (!racedOnce) {
                    racedOnce = true;
                    dirtyGen += 1;
                    await rawRaceStream.create([], JSON.stringify({ raced: true }));
                    return null;
                  }
                  return await target.pullPendingBatch(scopeArg, optsArg, callOptsArg);
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          });
          const raceAdapter = createRoostExplicitAdapter({
            client: owner.client,
            localStreamId: raceStreamId,
            localStream: racedStream,
            scope: {
              remoteId: roostStreamsSyncRemoteId(
                'lody',
                getLoroSessionHistoryStreamId(workspaceId, raceSession)
              ),
            },
            partial: false,
            getLocalWriteGeneration: () => dirtyGen,
            onLocalBacklogDrained: (g) => {
              drainedGen = g;
            },
          });
          const racedPulled = yield* raceAdapter.pullPendingBatch(
            {
              fromPromise: (fn) =>
                Effect.tryPromise({
                  try: () => fn(new AbortController().signal),
                  catch: (error) => error,
                }),
              fromMaybe: (fn) =>
                Effect.tryPromise({
                  try: () => Promise.resolve(fn()),
                  catch: (error) => error,
                }),
            },
            { maxPlaintextBytes: 1024 * 1024 }
          );
          expect(racedPulled?.items).toHaveLength(1);
          expect(drainedGen).toBe(-1);

          const cancelSession = 'sess-cancel-remove' as SessionId;
          const cancelStreamId = `lody-session:${cancelSession}`;
          const createdCancel = yield* Effect.promise(() =>
            owner.client.stream(cancelStreamId).create([], JSON.stringify({ keep: true }))
          );
          const cancelTurnId = createdCancel.updates[0]!.turnId;
          yield* sync.remove(cancelSession);
          yield* sync.cancelRemove(cancelSession);
          expect(yield* sync.syncSession(cancelSession, { timeoutMs: 2_000 })).toBe(true);
          const preserved = yield* Effect.promise(() =>
            owner.client.stream(cancelStreamId).readTurn(cancelTurnId)
          );
          expect(preserved.kind).toBe('found');

          yield* Scope.close(scope, Exit.void);
        }).pipe(Effect.provide(TestClock.layer()))
      );
      await owner.release();
    });
  });

  it('verifies seals bidirectionally between browser/peer, CLI owner, and CLI remote-read on {workspaceId}:sh:{sessionId}', async () => {
    await withTempDir(async (dir) => {
      const server = createFakeStreamServer();
      const peer = await openNativeOwner(join(dir, 'peer.sqlite3'), 91);
      const daemon = await openNativeOwner(join(dir, 'daemon.sqlite3'), 92);
      const remoteReader = await openNativeOwner(join(dir, 'remote-read.sqlite3'), 93);
      const interopSession = 'sess-seal-interop' as SessionId;
      const canonicalStreamId = getLoroSessionHistoryStreamId(workspaceId, interopSession);
      const remoteId = roostStreamsSyncRemoteId('lody', canonicalStreamId);

      const daemonSync = new RoostStreamsSyncLegacy({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-interop'),
        isOwned: async (id) => id === interopSession,
        acquireOwner: async () => ({
          client: daemon.client,
          owner: daemon.owner,
          release: async () => {},
        }),
        fetch: server.fetch,
        logger: getDefaultLogger(),
        idleUnsubscribeMs: 0,
      });

      try {
        const peerStream = peer.client.stream(canonicalStreamId);
        const peerHistory = new NodeLodyHistory(peerStream, peer.owner);
        const acceptedUser = await peerHistory.accept(
          {
            kind: 'message',
            businessId: 'user-interop-1',
            segmentId: 'primary',
            parents: [],
            content: encodeRoostContent({
              id: 'user-interop-1',
              role: 'user',
              userId: 'user-1',
              timestamp: '2026-12-03T00:00:00.000Z',
              status: 'pending',
              read: false,
              items: [{ type: 'text', text: 'hello from browser' }],
              fileDiff: [],
            }),
          },
          { seal: true }
        );
        const peerBatch = await peerStream.pullPendingBatch({ remoteId }, { partial: false });
        expect(peerBatch?.items.length).toBeGreaterThanOrEqual(2);
        server.appendRaw('lody', canonicalStreamId, encodeRoostStreamItems(peerBatch!.items));

        await expect(daemonSync.syncSession(interopSession)).resolves.toBe(true);
        const daemonGen = new RoostHistoryGeneration(
          daemon.client,
          daemon.owner,
          interopSession,
          workspaceId
        );
        await daemonGen.resolve();
        expect(daemonGen.observationStream).toBe(canonicalStreamId);
        await daemonGen.history.catchUpIndex();
        const daemonHeader = await daemonGen.host.readTurnHeader(acceptedUser.turnId);
        expect(daemonHeader.kind).toBe('found');
        if (daemonHeader.kind === 'found') {
          expect(daemonHeader.turn.sealed).not.toBeNull();
          expect(daemonHeader.turn.hashVerified).toBe(true);
          expect(daemonHeader.turn.bodyVerified).toBe(true);
        }

        await daemonGen.history.acceptState({
          businessId: 'user-interop-1',
          primaryTurnId: acceptedUser.turnId,
          content: encodeRoostContent({ status: 'seen', read: true }),
          parents: [],
          seal: true,
        });
        const acceptedAssistant = await daemonGen.history.accept(
          {
            kind: 'message',
            businessId: 'assistant-interop-1',
            segmentId: 'primary',
            parents:
              daemonHeader.kind === 'found' && daemonHeader.turn.sealed
                ? [{ id: acceptedUser.turnId, hash: daemonHeader.turn.sealed }]
                : [],
            content: encodeRoostContent({
              id: 'assistant-interop-1',
              role: 'assistant',
              userTurnId: 'user-interop-1',
              timestamp: '2026-12-03T00:00:01.000Z',
              finished: true,
              items: [{ type: 'text', text: 'reply from daemon' }],
              fileDiff: [],
            }),
          },
          { seal: true }
        );
        await expect(daemonSync.syncSession(interopSession)).resolves.toBe(true);

        const remoteLocalId = roostRemoteLocalStreamId(workspaceId, interopSession);
        expect(remoteLocalId).toBe(canonicalStreamId);
        const remoteStream = remoteReader.client.stream(remoteLocalId);
        const streamPath = `/ds/lody/${encodeURIComponent(canonicalStreamId)}`;
        const storedBodies = server.streams.get(streamPath)?.bodies ?? [];
        expect(storedBodies.length).toBeGreaterThanOrEqual(2);
        for (const body of storedBodies) {
          const imported = await remoteStream.importRemoteBatch(
            { remoteId },
            { items: decodeRoostStreamItems(body), partial: true }
          );
          expect(imported.report.statuses.every((s) => s.kind !== 'rejected')).toBe(true);
        }
        const remoteUserHdr = await remoteStream.readTurnHeader(acceptedUser.turnId);
        const remoteAsstHdr = await remoteStream.readTurnHeader(acceptedAssistant.turnId);
        expect(remoteUserHdr.kind === 'found' && remoteUserHdr.turn.sealed !== null).toBe(true);
        expect(remoteUserHdr.kind === 'found' && remoteUserHdr.turn.bodyVerified).toBe(true);
        expect(remoteAsstHdr.kind === 'found' && remoteAsstHdr.turn.sealed !== null).toBe(true);
        expect(remoteAsstHdr.kind === 'found' && remoteAsstHdr.turn.bodyVerified).toBe(true);
      } finally {
        await daemonSync.close();
        await Promise.all([peer.release(), daemon.release(), remoteReader.release()]);
      }
    });
  });

  it('syncs encrypted Roost sessions bidirectionally on lody-ec with LSCE v2 and rejects plaintext bucket lody', async () => {
    const server = createFakeStreamServer();
    const workspaceId = 'ws-e2ee-roost' as WorkspaceId;
    const sessionId = 'sess-e2ee-roost' as SessionId;
    const canonicalStreamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
    const epochKeyBytes = new Uint8Array(32).fill(0x55);
    const { owner, peer, genesis, ledger } = await Effect.runPromise(
      makeRoostTestLedger(10, epochKeyBytes, 11)
    );
    const scope = Effect.runSync(Scope.make());
    const makeProvider = (signer: DeviceKeySigner): PayloadProtectionProvider => {
      const descriptor = encryptedRoostHistoryRoom(workspaceId, sessionId);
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

    const ownerProvider = makeProvider(owner.ledgerSigner);
    const peerProvider = makeProvider(peer!.ledgerSigner);

    expect(
      () =>
        new RoostStreamsSyncLegacy({
          workspaceId,
          streamsBaseUrl: server.baseUrl,
          bucketId: 'lody',
          payloadProtection: { resolveProvider: () => ownerProvider },
          auth: () => Effect.succeed('tok-e2ee'),
          isOwned: async () => true,
          fetch: server.fetch,
          logger: getDefaultLogger(),
        })
    ).toThrow(/lody-ec|bucket/i);
    expect(
      () =>
        new RoostRemoteReadSyncLegacy({
          workspaceId,
          streamsBaseUrl: server.baseUrl,
          bucketId: 'lody',
          payloadProtection: { resolveProvider: () => peerProvider },
          auth: () => Effect.succeed('tok-e2ee'),
          fetch: server.fetch,
          logger: getDefaultLogger(),
        })
    ).toThrow(/lody-ec|bucket/i);

    const dir = mkdtempSync(join(tmpdir(), 'roost-e2ee-sync-'));
    const ownerDbPath = join(dir, 'owner', 'history.sqlite3');
    const peerDbPath = join(dir, 'peer', 'history.sqlite3');
    const remoteReadDbPath = join(dir, 'remote-read', 'remote-read.sqlite3');
    const openIsolated = async (dbPath: string, seedByte: number) => {
      mkdirSync(dirname(dbPath), { recursive: true });
      const seed = new Uint8Array(32).fill(seedByte);
      const client = new RoostNativeClient({
        dbPath,
        owner: Identity.fromLegacySeed(seed).owner(),
        allowedOwners: 'any',
        maxQueuedRequests: 32,
        maxQueuedBytes: 40 * 1024 * 1024,
      });
      await client.ready;
      return {
        client,
        owner: Identity.fromLegacySeed(seed).owner(),
        release: () => client.close(),
      };
    };

    const ownerPool = await openIsolated(ownerDbPath, 51);
    const peerPool = await openIsolated(peerDbPath, 52);
    const ownerSync = new RoostStreamsSyncLegacy({
      workspaceId,
      streamsBaseUrl: server.baseUrl,
      bucketId: 'lody-ec',
      payloadProtection: { resolveProvider: () => ownerProvider },
      auth: () => Effect.succeed('tok-e2ee'),
      isOwned: async () => true,
      isSessionActive: () => true,
      acquireOwner: async () => ({
        client: ownerPool.client,
        owner: ownerPool.owner,
        release: async () => {},
      }),
      fetch: server.fetch,
      logger: getDefaultLogger(),
    });
    const peerSync = new RoostStreamsSyncLegacy({
      workspaceId,
      streamsBaseUrl: server.baseUrl,
      bucketId: 'lody-ec',
      payloadProtection: { resolveProvider: () => peerProvider },
      auth: () => Effect.succeed('tok-e2ee'),
      isOwned: async () => true,
      isSessionActive: () => true,
      acquireOwner: async () => ({
        client: peerPool.client,
        owner: peerPool.owner,
        release: async () => {},
      }),
      fetch: server.fetch,
      logger: getDefaultLogger(),
    });
    const remoteReadSync = new RoostRemoteReadSyncLegacy({
      workspaceId,
      streamsBaseUrl: server.baseUrl,
      bucketId: 'lody-ec',
      payloadProtection: { resolveProvider: () => peerProvider },
      dbPath: remoteReadDbPath,
      auth: () => Effect.succeed('tok-e2ee'),
      fetch: server.fetch,
      logger: getDefaultLogger(),
    });

    try {
      const ownerCanary = 'CANARY-ENCRYPTED-ROOST-OWNER-TURN';
      const peerCanary = 'CANARY-ENCRYPTED-ROOST-PEER-TURN';
      const ownerHistory = new NodeLodyHistory(
        ownerPool.client.stream(canonicalStreamId),
        ownerPool.owner
      );
      await ownerHistory.accept(
        {
          kind: 'message',
          businessId: 'e2ee-turn-owner-1',
          segmentId: 'primary',
          parents: [],
          content: encodeRoostContent({
            id: 'e2ee-turn-owner-1',
            role: 'assistant',
            userTurnId: 'u-0',
            timestamp: '2026-12-03T00:00:00.000Z',
            finished: true,
            items: [{ type: 'text', text: ownerCanary }],
          }),
        },
        { seal: true }
      );
      await expect(ownerSync.syncSession(sessionId)).resolves.toBe(true);

      expect(server.requests.some((r) => r.path.startsWith('/ds/lody/'))).toBe(false);
      const ecPath = `/ds/lody-ec/${encodeURIComponent(canonicalStreamId)}`;
      const storedBodies = server.streams.get(ecPath)?.bodies ?? [];
      expect(storedBodies.length).toBeGreaterThanOrEqual(1);
      const lsceV2Magic = Buffer.from('4c53434502', 'hex');
      for (const body of storedBodies) {
        expect(Buffer.from(body).includes(lsceV2Magic)).toBe(true);
        expect(Buffer.from(body).includes(Buffer.from(ownerCanary))).toBe(false);
      }

      const remoteTexts = await remoteReadSync.withRoom(sessionId, async (handle) => {
        await handle.ensureBackfilledToStart();
        await handle.history.catchUpIndex();
        const primaries = await handle.history.readVisiblePrimaries();
        return primaries.map((entry) => toApplicationJson(entry.primary.content));
      });
      expect(remoteTexts).toMatchObject([
        { id: 'e2ee-turn-owner-1', items: [{ type: 'text', text: ownerCanary }] },
      ]);

      const peerHistory = new NodeLodyHistory(
        peerPool.client.stream(canonicalStreamId),
        peerPool.owner
      );
      await peerHistory.accept(
        {
          kind: 'message',
          businessId: 'e2ee-turn-peer-2',
          segmentId: 'primary',
          parents: [],
          content: encodeRoostContent({
            id: 'e2ee-turn-peer-2',
            role: 'user',
            userId: 'member-1',
            timestamp: '2026-12-03T00:00:01.000Z',
            items: [{ type: 'text', text: peerCanary }],
          }),
        },
        { seal: true }
      );
      await expect(peerSync.syncSession(sessionId)).resolves.toBe(true);
      for (const body of server.streams.get(ecPath)?.bodies ?? []) {
        expect(Buffer.from(body).includes(Buffer.from(peerCanary))).toBe(false);
      }

      await expect(ownerSync.syncSession(sessionId)).resolves.toBe(true);
      await ownerHistory.catchUpIndex();
      const ownerSeenPeer = await ownerHistory.readVisibleByBusinessId('e2ee-turn-peer-2');
      expect(ownerSeenPeer).toHaveLength(1);
      expect(toApplicationJson(ownerSeenPeer[0]!.primary.content)).toMatchObject({
        id: 'e2ee-turn-peer-2',
        items: [{ type: 'text', text: peerCanary }],
      });

      const directWriteDir = join(dir, 'direct-write-repo');
      let ownerCaps: Record<string, number> = { sessionHistory: 5 };
      const trackedAuxSyncs = new Map<RoostStreamsSyncLegacy, (() => void) | undefined>();
      let transportIncarnation = 1;
      const fakeManager = {
        repo: {
          getDocMeta: async () => ({ meta: { protocolCapabilities: ownerCaps } }),
        },
        resolveEncryptedRoostDirectWriteConfig: async () => {
          const boundIncarnation = transportIncarnation;
          return {
            workspaceId,
            streamsBaseUrl: server.baseUrl,
            bucketId: 'lody-ec',
            repositoryDirectory: directWriteDir,
            auth: () =>
              boundIncarnation === transportIncarnation
                ? Effect.succeed(`tok-e2ee-${boundIncarnation}`)
                : Effect.fail(new Error('Token provider closed')),
            payloadProtection: { resolveProvider: () => peerProvider },
            logger: getDefaultLogger(),
            fetch: server.fetch,
            trackSync: (sync: RoostStreamsSyncLegacy, onDetach?: () => void) => {
              trackedAuxSyncs.set(sync, onDetach);
              return () => {
                trackedAuxSyncs.delete(sync);
              };
            },
          };
        },
      };
      const fakeDoc = {
        sessionId,
        workspaceId,
        encryptedRepositoryDirectory: directWriteDir,
        getMetaState: async () => ({
          id: sessionId,
          machineId: 'owner-machine',
          historyBackend: 'roost' as const,
        }),
      } as never;
      const directWriteFactory = createEncryptedRoostDirectWriteFactory(() => fakeManager as never);
      await expect(directWriteFactory(fakeDoc)).rejects.toThrow(/Update Lody/i);

      ownerCaps = { sessionHistory: 5, e2eeRoostStreams: 1 };
      const directBackend = await directWriteFactory(fakeDoc);
      const directCanary = 'CANARY-ENCRYPTED-CLI-DIRECT-WRITE';
      const reconnectCanary = 'CANARY-ENCRYPTED-CLI-DIRECT-RECONNECT';
      try {
        expect(trackedAuxSyncs.size).toBe(1);
        await directBackend.appendHistoryTurn({
          id: 'e2ee-turn-direct-3',
          role: 'user',
          userId: 'member-1',
          timestamp: '2026-12-03T00:00:02.000Z',
          status: 'pending',
          read: false,
          items: [{ type: 'text', text: directCanary }],
          fileDiff: [],
        } as never);
        expect(trackedAuxSyncs.size).toBe(1);

        transportIncarnation += 1;
        const detached = [...trackedAuxSyncs.entries()];
        trackedAuxSyncs.clear();
        for (const [sync, onDetach] of detached) {
          onDetach?.();
          await sync.close();
        }
        await directBackend.appendHistoryTurn({
          id: 'e2ee-turn-direct-4',
          role: 'user',
          userId: 'member-1',
          timestamp: '2026-12-03T00:00:03.000Z',
          status: 'pending',
          read: false,
          items: [{ type: 'text', text: reconnectCanary }],
          fileDiff: [],
        } as never);
        expect(trackedAuxSyncs.size).toBe(1);
      } finally {
        await directBackend.dispose?.();
      }
      expect(trackedAuxSyncs.size).toBe(0);
      expect(readdirSync(join(directWriteDir, 'roost'))).toEqual([]);
      for (const body of server.streams.get(ecPath)?.bodies ?? []) {
        expect(Buffer.from(body).includes(Buffer.from(directCanary))).toBe(false);
        expect(Buffer.from(body).includes(Buffer.from(reconnectCanary))).toBe(false);
      }
      await expect(ownerSync.syncSession(sessionId)).resolves.toBe(true);
      await ownerHistory.catchUpIndex();
      const ownerSeenDirect = await ownerHistory.readVisibleByBusinessId('e2ee-turn-direct-3');
      expect(ownerSeenDirect).toHaveLength(1);
      expect(toApplicationJson(ownerSeenDirect[0]!.primary.content)).toMatchObject({
        id: 'e2ee-turn-direct-3',
        items: [{ type: 'text', text: directCanary }],
      });
      const ownerSeenReconnect = await ownerHistory.readVisibleByBusinessId('e2ee-turn-direct-4');
      expect(ownerSeenReconnect).toHaveLength(1);
      expect(toApplicationJson(ownerSeenReconnect[0]!.primary.content)).toMatchObject({
        id: 'e2ee-turn-direct-4',
        items: [{ type: 'text', text: reconnectCanary }],
      });
    } finally {
      await ownerSync.close();
      await peerSync.close();
      await remoteReadSync.close();
      await Promise.all([ownerPool.release(), peerPool.release()]);
      await Effect.runPromise(Scope.close(scope, Exit.void));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('surfaces late owner-acquire release failures, mid-join abort cleanup failures, and classifies handle-release phases', async () => {
    expect(isRoostHandleReleaseUnconfirmed(new RoostSyncDrainIncompleteError(['rooms']))).toBe(
      false
    );
    expect(
      isRoostHandleReleaseUnconfirmed(
        new RoostSyncDrainIncompleteError([
          'rooms',
          'tracked-fibers',
          'active-ensure',
          'active-join',
          'runtime-dispose',
        ])
      )
    ).toBe(false);
    for (const phase of ['lease-release', 'owner-acquire', 'client-acquire', 'scope-close']) {
      expect(isRoostHandleReleaseUnconfirmed(new RoostSyncDrainIncompleteError([phase]))).toBe(
        true
      );
    }
    const pendingSettled = Promise.resolve(true);
    expect(
      pendingRoostHandleRelease(
        new RoostSyncDrainIncompleteError(['lease-release', 'runtime-dispose'], undefined, {
          releaseSettled: pendingSettled,
        })
      )
    ).toBe(pendingSettled);
    expect(
      isRoostHandleReleaseUnconfirmed(
        new RoostSyncDrainIncompleteError(['rooms'], new Error('unexpected'))
      )
    ).toBe(true);
    expect(isRoostHandleReleaseUnconfirmed(new Error('sqlite busy'))).toBe(true);

    await withTempDir(async (dir) => {
      const server = createFakeStreamServer();
      const owner = await openNativeOwner(join(dir, 'late-release.sqlite3'), 61);
      const lateSession = 'sess-late-acquire-release' as SessionId;
      const acquireEntered = Promise.withResolvers<void>();
      const releaseAcquire = Promise.withResolvers<RoostStreamsSyncOwner>();
      try {
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const sync = yield* makeRoostStreamsSync({
                workspaceId,
                streamsBaseUrl: server.baseUrl,
                webSocketEnabled: false,
                auth: () => Effect.succeed('tok-late-release'),
                isOwned: async () => true,
                acquireOwner: () => {
                  acquireEntered.resolve();
                  return releaseAcquire.promise;
                },
                fetch: server.fetch,
                logger: getDefaultLogger(),
                idleUnsubscribeMs: 0,
                releaseTimeoutMs: 500,
              });
              const syncFiber = yield* Effect.forkChild(
                sync.syncSession(lateSession, { timeoutMs: 2_000 })
              );
              yield* Effect.promise(() => acquireEntered.promise);
              const closeFiber = yield* Effect.forkChild(sync.close);
              yield* Effect.yieldNow;
              releaseAcquire.resolve({
                client: owner.client,
                owner: owner.owner,
                release: async () => {
                  throw new Error('late-owner-release-boom');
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
                expect(isRoostHandleReleaseUnconfirmed(failure)).toBe(true);
              }
              yield* Fiber.await(syncFiber);
            })
          )
        );
      } finally {
        await owner.release();
      }
    });

    await withTempDir(async (dir) => {
      const server = createFakeStreamServer();
      const owner = await openNativeOwner(join(dir, 'mid-join-abort.sqlite3'), 62);
      const abortSession = 'sess-mid-join-abort' as SessionId;
      const loadEntered = Promise.withResolvers<void>();
      const releaseLoad = Promise.withResolvers<void>();
      const releasePull = Promise.withResolvers<void>();
      let armLoadGate = true;
      const wrappedClient = new Proxy(owner.client, {
        get(target, prop, receiver) {
          if (prop === 'stream') {
            return (streamId: string) => {
              const inner = target.stream(streamId);
              return new Proxy(inner, {
                get(sTarget, sProp, sReceiver) {
                  if (sProp === 'readIndex') {
                    return async (...args: Parameters<typeof sTarget.readIndex>) => {
                      if (armLoadGate) {
                        armLoadGate = false;
                        loadEntered.resolve();
                        await releaseLoad.promise;
                      }
                      return await sTarget.readIndex(...args);
                    };
                  }
                  if (sProp === 'pullPendingBatch') {
                    return async (...args: Parameters<typeof sTarget.pullPendingBatch>) => {
                      await releasePull.promise;
                      return await sTarget.pullPendingBatch(...args);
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
      try {
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const sync = yield* makeRoostStreamsSync({
                workspaceId,
                streamsBaseUrl: server.baseUrl,
                webSocketEnabled: false,
                auth: () => Effect.succeed('tok-mid-join-abort'),
                isOwned: async () => true,
                acquireOwner: async () => ({
                  client: wrappedClient,
                  owner: owner.owner,
                  release: async () => {},
                }),
                resolveLocalStream: async () => `lody-session:${abortSession}`,
                fetch: server.fetch,
                logger: getDefaultLogger(),
                idleUnsubscribeMs: 0,
                releaseTimeoutMs: 60,
              });
              const joinFiber = yield* Effect.forkChild(
                sync.syncSession(abortSession, { timeoutMs: 2_000 })
              );
              yield* Effect.promise(() => loadEntered.promise);
              const closeFiber = yield* Effect.forkChild(sync.close);
              yield* Effect.yieldNow;
              releaseLoad.resolve();
              yield* TestClock.adjust(Duration.millis(200));
              const closeExit = yield* Fiber.await(closeFiber);
              expect(Exit.isFailure(closeExit)).toBe(true);
              if (Exit.isFailure(closeExit)) {
                const failure = closeExit.cause.reasons.find((r) => r._tag === 'Fail')?.error;
                expect(failure).toBeInstanceOf(RoostSyncDrainIncompleteError);
                expect((failure as RoostSyncDrainIncompleteError).phases).toContain(
                  'active-ensure'
                );
                expect((failure as RoostSyncDrainIncompleteError).phases).not.toContain('rooms');
              }
              releasePull.resolve();
              yield* Fiber.await(joinFiber);
            })
          ).pipe(Effect.provide(TestClock.layer()))
        );
      } finally {
        releaseLoad.resolve();
        releasePull.resolve();
        await owner.release();
      }
    });
  });

  it('awaits detached direct-write drains before replacement/delete and reports unconfirmed dispose failures', async () => {
    await withTempDir(async (dir) => {
      const server = createFakeStreamServer();
      const wsId = 'ws-e2ee-direct-drain' as WorkspaceId;
      const sessId = 'sess-e2ee-direct-drain' as SessionId;
      const epochKeyBytes = new Uint8Array(32).fill(0x77);
      const { owner, genesis, ledger } = await Effect.runPromise(
        makeRoostTestLedger(71, epochKeyBytes)
      );
      const scope = Effect.runSync(Scope.make());
      const descriptor = encryptedRoostHistoryRoom(wsId, sessId);
      const binding = Effect.runSync(
        makeStreamsUpdateBinding({
          genesis,
          resource: descriptor.resource,
          model: descriptor.model,
          writeEpoch: 0,
          signer: owner.ledgerSigner,
          ledger,
          readEpochKey: () =>
            Effect.succeed(Result.getOrThrow(Bytes.epochKey(epochKeyBytes.slice()))),
        }).pipe(Scope.provide(scope))
      );
      const provider: PayloadProtectionProvider = {
        maxSealOverheadBytes: 4096,
        seal: (request) => Effect.runPromise(binding.seal(request)),
        open: (request) => Effect.runPromise(binding.open(request)),
      };

      const repoDirA = join(dir, 'direct-a');
      let resolveCountA = 0;
      const trackedA = new Map<
        RoostStreamsSyncLegacy,
        ((drainPromise?: Promise<void>) => void) | undefined
      >();
      const reportedA: unknown[] = [];
      const managerA = {
        repo: {
          getDocMeta: async () => ({
            meta: { protocolCapabilities: { sessionHistory: 5, e2eeRoostStreams: 1 } },
          }),
        },
        resolveEncryptedRoostDirectWriteConfig: async () => {
          resolveCountA += 1;
          return {
            workspaceId: wsId,
            streamsBaseUrl: server.baseUrl,
            bucketId: 'lody-ec',
            repositoryDirectory: repoDirA,
            auth: () => Effect.succeed('tok-direct-a'),
            payloadProtection: { resolveProvider: () => provider },
            logger: getDefaultLogger(),
            fetch: server.fetch,
            trackSync: (
              sync: RoostStreamsSyncLegacy,
              onDetach?: (drainPromise?: Promise<void>) => void
            ) => {
              trackedA.set(sync, onDetach);
              return () => {
                trackedA.delete(sync);
              };
            },
            reportDrainFailure: (error: unknown) => {
              reportedA.push(error);
            },
          };
        },
      };
      const docA = {
        sessionId: sessId,
        workspaceId: wsId,
        encryptedRepositoryDirectory: repoDirA,
        getMetaState: async () => ({
          id: sessId,
          machineId: 'owner-machine',
          historyBackend: 'roost' as const,
        }),
      } as never;

      const backendA = await createEncryptedRoostDirectWriteFactory(() => managerA as never)(docA);
      try {
        expect(resolveCountA).toBe(1);
        const [[firstSync, firstOnDetach]] = [...trackedA.entries()];
        trackedA.clear();
        const drainGate = Promise.withResolvers<void>();
        firstOnDetach?.(drainGate.promise);

        const nextWrite = backendA.appendHistoryTurn({
          id: 'e2ee-direct-wait-drain',
          role: 'user',
          userId: 'member-1',
          timestamp: '2026-12-03T00:00:05.000Z',
          status: 'pending',
          read: false,
          items: [{ type: 'text', text: 'waits-for-detach-drain' }],
          fileDiff: [],
        } as never);
        await Promise.resolve();
        await Promise.resolve();
        expect(resolveCountA).toBe(1);

        await firstSync!.close();
        drainGate.resolve();
        await nextWrite;
        expect(resolveCountA).toBe(2);
      } finally {
        await backendA.dispose?.();
      }
      expect(reportedA).toEqual([]);
      expect(readdirSync(join(repoDirA, 'roost'))).toEqual([]);

      const repoDirB = join(dir, 'direct-b');
      const trackedB = new Map<
        RoostStreamsSyncLegacy,
        ((drainPromise?: Promise<void>) => void) | undefined
      >();
      const reportedB: unknown[] = [];
      const managerB = {
        repo: {
          getDocMeta: async () => ({
            meta: { protocolCapabilities: { sessionHistory: 5, e2eeRoostStreams: 1 } },
          }),
        },
        resolveEncryptedRoostDirectWriteConfig: async () => ({
          workspaceId: wsId,
          streamsBaseUrl: server.baseUrl,
          bucketId: 'lody-ec',
          repositoryDirectory: repoDirB,
          auth: () => Effect.succeed('tok-direct-b'),
          payloadProtection: { resolveProvider: () => provider },
          logger: getDefaultLogger(),
          fetch: server.fetch,
          trackSync: (
            sync: RoostStreamsSyncLegacy,
            onDetach?: (drainPromise?: Promise<void>) => void
          ) => {
            trackedB.set(sync, onDetach);
            return () => {
              trackedB.delete(sync);
            };
          },
          reportDrainFailure: (error: unknown) => {
            reportedB.push(error);
          },
        }),
      };
      const docB = {
        sessionId: sessId,
        workspaceId: wsId,
        encryptedRepositoryDirectory: repoDirB,
        getMetaState: async () => ({
          id: sessId,
          machineId: 'owner-machine',
          historyBackend: 'roost' as const,
        }),
      } as never;

      const backendB = await createEncryptedRoostDirectWriteFactory(() => managerB as never)(docB);
      const [[syncB]] = [...trackedB.entries()];
      const originalClose = syncB!.close.bind(syncB!);
      const closeGate = Promise.withResolvers<void>();
      const drainFailure = new RoostSyncDrainIncompleteError(['lease-release']);
      syncB!.close = async () => {
        await closeGate.promise;
        await originalClose();
        throw drainFailure;
      };
      let secondResolvedEarly = false;
      const dispose1 = backendB.dispose!();
      const dispose2 = backendB.dispose!().then(
        () => {
          secondResolvedEarly = true;
        },
        () => {}
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(secondResolvedEarly).toBe(false);

      closeGate.resolve();
      await expect(dispose1).rejects.toBe(drainFailure);
      await dispose2;
      expect(secondResolvedEarly).toBe(false);
      expect(reportedB).toEqual([drainFailure]);
      expect(readdirSync(join(repoDirB, 'roost')).length).toBeGreaterThan(0);

      const repoDirC = join(dir, 'direct-c');
      let resolveCountC = 0;
      const trackedC = new Map<
        RoostStreamsSyncLegacy,
        ((drainPromise?: Promise<void>) => void) | undefined
      >();
      const reportedC: unknown[] = [];
      const managerC = {
        repo: {
          getDocMeta: async () => ({
            meta: { protocolCapabilities: { sessionHistory: 5, e2eeRoostStreams: 1 } },
          }),
        },
        resolveEncryptedRoostDirectWriteConfig: async () => {
          resolveCountC += 1;
          return {
            workspaceId: wsId,
            streamsBaseUrl: server.baseUrl,
            bucketId: 'lody-ec',
            repositoryDirectory: repoDirC,
            auth: () => Effect.succeed('tok-direct-c'),
            payloadProtection: { resolveProvider: () => provider },
            logger: getDefaultLogger(),
            fetch: server.fetch,
            trackSync: (
              sync: RoostStreamsSyncLegacy,
              onDetach?: (drainPromise?: Promise<void>) => void
            ) => {
              trackedC.set(sync, onDetach);
              return () => {
                trackedC.delete(sync);
              };
            },
            reportDrainFailure: (error: unknown) => {
              reportedC.push(error);
            },
          };
        },
      };
      const docC = {
        sessionId: sessId,
        workspaceId: wsId,
        encryptedRepositoryDirectory: repoDirC,
        getMetaState: async () => ({
          id: sessId,
          machineId: 'owner-machine',
          historyBackend: 'roost' as const,
        }),
      } as never;

      const backendC = await createEncryptedRoostDirectWriteFactory(() => managerC as never)(docC);
      const [[syncC1, onDetachC1]] = [...trackedC.entries()];
      trackedC.clear();
      const origCloseC1 = syncC1!.close.bind(syncC1!);
      const transientRoomsErr = new RoostSyncDrainIncompleteError(['rooms']);
      syncC1!.close = async () => {
        await origCloseC1();
        throw transientRoomsErr;
      };
      const transientDrainC1 = syncC1!.close();
      void transientDrainC1.catch(() => {});
      onDetachC1?.(transientDrainC1);

      await backendC.appendHistoryTurn({
        id: 'e2ee-direct-recover-after-rooms',
        role: 'user',
        userId: 'member-1',
        timestamp: '2026-12-03T00:00:06.000Z',
        status: 'pending',
        read: false,
        items: [{ type: 'text', text: 'recovers-after-transient-rooms' }],
        fileDiff: [],
      } as never);
      expect(resolveCountC).toBe(2);
      expect(reportedC).toEqual([]);

      const [[syncC2, onDetachC2]] = [...trackedC.entries()];
      trackedC.clear();
      const released = Promise.withResolvers<boolean>();
      const closeFailure = new RoostSyncDrainIncompleteError(['lease-release'], undefined, {
        releaseSettled: released.promise,
      });
      const lateDrain = syncC2!.close().then(() => {
        throw closeFailure;
      });
      onDetachC2?.(lateDrain);
      const retriedTurn = {
        id: 'e2ee-direct-after-late-release',
        role: 'user',
        userId: 'member-1',
        timestamp: '2026-12-03T00:00:07.000Z',
        status: 'pending',
        read: false,
        items: [{ type: 'text', text: 'recovers-after-native-release' }],
        fileDiff: [],
      } as const;
      await expect(backendC.appendHistoryTurn(retriedTurn as never)).rejects.toBe(closeFailure);
      expect(resolveCountC).toBe(2);
      released.resolve(true);
      await backendC.appendHistoryTurn(retriedTurn as never);
      expect(resolveCountC).toBe(3);

      await backendC.dispose?.();
      expect(reportedC).toEqual([closeFailure]);
      expect(readdirSync(join(repoDirC, 'roost'))).toEqual([]);

      const closeSpy = vi.spyOn(RoostStreamsSyncLegacy.prototype, 'close');
      try {
        const managerClosing = {
          repo: {
            getDocMeta: async () => ({
              meta: { protocolCapabilities: { sessionHistory: 5, e2eeRoostStreams: 1 } },
            }),
          },
          resolveEncryptedRoostDirectWriteConfig: async () => ({
            workspaceId: wsId,
            streamsBaseUrl: server.baseUrl,
            bucketId: 'lody-ec',
            repositoryDirectory: join(dir, 'direct-closing'),
            auth: () => Effect.succeed('tok-direct-closing'),
            payloadProtection: { resolveProvider: () => provider },
            logger: getDefaultLogger(),
            fetch: server.fetch,
            trackSync: () => {
              throw new Error('Workspace document manager is closing');
            },
          }),
        };
        const docClosing = {
          sessionId: sessId,
          workspaceId: wsId,
          encryptedRepositoryDirectory: join(dir, 'direct-closing'),
          getMetaState: async () => ({
            id: sessId,
            machineId: 'owner-machine',
            historyBackend: 'roost' as const,
          }),
        } as never;
        const callsBefore = closeSpy.mock.calls.length;
        await expect(
          createEncryptedRoostDirectWriteFactory(() => managerClosing as never)(docClosing)
        ).rejects.toThrow('Workspace document manager is closing');
        expect(closeSpy.mock.calls.length).toBeGreaterThan(callsBefore);
      } finally {
        closeSpy.mockRestore();
      }

      await Effect.runPromise(Scope.close(scope, Exit.void));
    });
  });

  it('does not block manager Scope.close on detached tracked fibers after tracked-fibers timeout and lease release', async () => {
    await withTempDir(async (dir) => {
      const server = createFakeStreamServer();
      const owner = await openNativeOwner(join(dir, 'tracked-fibers-only.sqlite3'), 63);
      const sess = 'sess-sweep-detach' as SessionId;
      const localStream = `lody-session:${sess}`;
      const closeEntered = Promise.withResolvers<void>();
      const closeDrainGate = Promise.withResolvers<void>();
      let leaseReleased = 0;
      const gatedCloseFetch: typeof fetch = async (input, init) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        );
        if (url.searchParams.get('live') === 'long-poll') {
          return await new Promise<Response>((_, reject) => {
            const finishAbort = () => {
              closeEntered.resolve();
              void closeDrainGate.promise.then(() => {
                reject(new DOMException('Aborted', 'AbortError'));
              });
            };
            if (init?.signal?.aborted) finishAbort();
            else init?.signal?.addEventListener('abort', finishAbort, { once: true });
          });
        }
        return server.fetch(input, init);
      };

      await Effect.runPromise(
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            owner.client.stream(localStream).create([], JSON.stringify({ sweep: true }))
          );
          const managerScope = yield* Scope.make();
          const sync = yield* makeRoostStreamsSync({
            workspaceId,
            streamsBaseUrl: server.baseUrl,
            webSocketEnabled: false,
            auth: () => Effect.succeed('tok-tracked-only'),
            isOwned: async () => true,
            acquireOwner: async () => ({
              client: owner.client,
              owner: owner.owner,
              release: async () => {
                leaseReleased += 1;
              },
            }),
            resolveLocalStream: async () => localStream,
            fetch: gatedCloseFetch,
            logger: getDefaultLogger(),
            idleUnsubscribeMs: 1_000,
            releaseTimeoutMs: 100,
          }).pipe(Scope.provide(managerScope));

          expect(yield* sync.syncSession(sess)).toBe(true);
          expect(sync.activeRoomCount()).toBe(1);
          // Trigger idleSweepFiber at exactly 1000ms so closeRoom starts without overshooting its 100ms close budget.
          const sweepAdjustFiber = yield* Effect.forkChild(
            TestClock.adjust(Duration.millis(1_000))
          );
          yield* Effect.promise(() => closeEntered.promise);
          expect(sync.activeRoomCount()).toBe(0);

          const closeFiber = yield* Effect.forkChild(Effect.exit(sync.close));
          yield* Effect.yieldNow;
          // Advance past tracked-fibers (40ms) and rooms (60ms) budgets while closeRoom's roomScope cleanup still has 1ms remaining.
          yield* TestClock.adjust(Duration.millis(40));
          yield* TestClock.adjust(Duration.millis(60));
          const closeExit = yield* Fiber.join(closeFiber);
          expect(Exit.isFailure(closeExit)).toBe(true);
          const caught = Exit.isFailure(closeExit) ? Cause.squash(closeExit.cause) : undefined;
          expect(caught).toBeInstanceOf(RoostSyncDrainIncompleteError);
          const phases = (caught as RoostSyncDrainIncompleteError).phases;
          expect(phases).toContain('tracked-fibers');
          expect(phases).not.toContain('scope-close');
          expect(isRoostHandleReleaseUnconfirmed(caught)).toBe(false);
          expect(leaseReleased).toBe(1);

          // Detached tracked fibers must not block manager Scope.close (would time out at 0ms if forked in managerScope).
          const scopeClosed = yield* Scope.close(managerScope, Exit.void).pipe(
            Effect.as(true),
            Effect.timeoutOption(Duration.zero)
          );
          expect(scopeClosed._tag).toBe('Some');

          closeDrainGate.resolve();
          yield* TestClock.adjust(Duration.millis(20));
          yield* Fiber.join(sweepAdjustFiber);
        }).pipe(Effect.provide(TestClock.layer()))
      );

      await owner.release();
    });
  });

  it('routes online standalone encrypted CLI commands over isolated Streams and wakes waitForTurnCompletion on daemon push', async () => {
    const server = createFakeStreamServer();
    const workspaceId = 'ws-e2ee-standalone-cli' as WorkspaceId;
    const sessionId = 'sess-e2ee-standalone-cli' as SessionId;
    const canonicalStreamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
    const epochKeyBytes = new Uint8Array(32).fill(0x66);
    const { owner, peer, genesis, ledger } = await Effect.runPromise(
      makeRoostTestLedger(20, epochKeyBytes, 21)
    );
    const scope = Effect.runSync(Scope.make());
    const makeProvider = (signer: DeviceKeySigner): PayloadProtectionProvider => {
      const descriptor = encryptedRoostHistoryRoom(workspaceId, sessionId);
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

    const daemonProvider = makeProvider(owner.ledgerSigner);
    const cliProvider = makeProvider(peer!.ledgerSigner);

    const dir = mkdtempSync(join(tmpdir(), 'roost-e2ee-standalone-cli-'));
    const daemonRepoDir = join(dir, 'daemon-repo');
    const cliRepoDir = join(dir, 'cli-repo');
    const daemonHistoryDbPath = join(daemonRepoDir, 'roost', 'history.sqlite3');
    const cliReadDbPath = join(cliRepoDir, 'roost', 'command-read-test.sqlite3');
    mkdirSync(dirname(daemonHistoryDbPath), { recursive: true });
    mkdirSync(dirname(cliReadDbPath), { recursive: true });

    const daemonSeed = new Uint8Array(32).fill(61);
    const daemonClient = new RoostNativeClient({
      dbPath: daemonHistoryDbPath,
      owner: Identity.fromLegacySeed(daemonSeed).owner(),
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 40 * 1024 * 1024,
    });
    await daemonClient.ready;
    const daemonOwner = Identity.fromLegacySeed(daemonSeed).owner();
    const daemonSync = new RoostStreamsSyncLegacy({
      workspaceId,
      streamsBaseUrl: server.baseUrl,
      bucketId: 'lody-ec',
      payloadProtection: { resolveProvider: () => daemonProvider },
      auth: () => Effect.succeed('tok-daemon'),
      isOwned: async () => true,
      isSessionActive: () => true,
      acquireOwner: async () => ({
        client: daemonClient,
        owner: daemonOwner,
        release: async () => {},
      }),
      fetch: server.fetch,
      logger: getDefaultLogger(),
    });

    let cliRemoteReadSync: RoostRemoteReadSyncLegacy | undefined;
    const pendingListeners = new Set<{
      readonly sessionId: SessionId;
      readonly listener: (event: { kind: 'structure' }) => void;
      unsubscribe?: () => void;
    }>();
    let ensureSyncCalls = 0;

    const standaloneManager = {
      isEncryptedWorkspace: () => true,
      repo: {
        getDocMeta: async () => ({
          meta: { protocolCapabilities: { sessionHistory: 5, e2eeRoostStreams: 1 } },
        }),
      },
      getRoostRemoteReadSync: () => cliRemoteReadSync,
      ensureRoostRemoteReadSync: async () => {
        ensureSyncCalls += 1;
        if (!cliRemoteReadSync) {
          cliRemoteReadSync = new RoostRemoteReadSyncLegacy({
            workspaceId,
            streamsBaseUrl: server.baseUrl,
            bucketId: 'lody-ec',
            payloadProtection: { resolveProvider: () => cliProvider },
            dbPath: cliReadDbPath,
            auth: () => Effect.succeed('tok-cli'),
            fetch: server.fetch,
            logger: getDefaultLogger(),
          });
          for (const entry of pendingListeners) {
            entry.unsubscribe = cliRemoteReadSync.subscribe(entry.sessionId, entry.listener);
            entry.listener({ kind: 'structure' });
          }
        }
        return cliRemoteReadSync;
      },
      subscribeRoostRemoteRead: (
        sid: SessionId,
        listener: (event: { kind: 'structure' }) => void
      ) => {
        const entry: {
          readonly sessionId: SessionId;
          readonly listener: (event: { kind: 'structure' }) => void;
          unsubscribe?: () => void;
        } = { sessionId: sid, listener };
        pendingListeners.add(entry);
        if (cliRemoteReadSync) {
          entry.unsubscribe = cliRemoteReadSync.subscribe(sid, listener);
        }
        return () => {
          entry.unsubscribe?.();
          pendingListeners.delete(entry);
        };
      },
      resolveEncryptedRoostDirectWriteConfig: async () => ({
        workspaceId,
        streamsBaseUrl: server.baseUrl,
        bucketId: 'lody-ec',
        repositoryDirectory: cliRepoDir,
        auth: () => Effect.succeed('tok-cli-write'),
        payloadProtection: { resolveProvider: () => cliProvider },
        logger: getDefaultLogger(),
        fetch: server.fetch,
        trackSync: () => () => {},
      }),
    };

    const standaloneDoc = {
      sessionId,
      workspaceId,
      encryptedRepositoryDirectory: cliRepoDir,
      getMetaState: async () => ({
        id: sessionId,
        machineId: 'owner-machine',
        historyBackend: 'roost' as const,
      }),
    } as never;

    const factory = createCommandSessionHistoryFactory(
      () => standaloneManager as never,
      { machineId: 'other-machine', userId: 'member-1' } as never,
      workspaceId,
      async () => {
        throw new Error('unexpected plaintext RPC');
      }
    );
    const cliBackend = await factory(standaloneDoc);
    try {
      // Online standalone CLI attaches lazily via ensureRoostRemoteReadSync and never opens history.sqlite3.
      expect(cliRemoteReadSync).toBeUndefined();
      const userTurnId = 'standalone-user-turn-1';
      await cliBackend.appendHistoryTurn({
        id: userTurnId,
        role: 'user',
        userId: 'member-1',
        timestamp: '2026-12-07T00:00:00.000Z',
        status: 'pending',
        read: false,
        items: [{ type: 'text', text: 'CANARY-STANDALONE-CLI-PROMPT' }],
        fileDiff: [],
      } as never);
      expect(ensureSyncCalls).toBeGreaterThanOrEqual(1);
      expect(cliRemoteReadSync).toBeDefined();
      expect(readdirSync(join(cliRepoDir, 'roost'))).not.toContain('history.sqlite3');

      const waitPromise = waitForTurnCompletion({
        sessionDoc: standaloneDoc,
        backend: cliBackend,
        userTurnId,
        outputMode: 'json',
        timeoutMs: 10_000,
      });

      // Daemon pulls the standalone CLI turn from lody-ec, runs, and pushes the sealed assistant reply.
      await expect(daemonSync.syncSession(sessionId)).resolves.toBe(true);
      const daemonHistory = new NodeLodyHistory(
        daemonClient.stream(canonicalStreamId),
        daemonOwner
      );
      await daemonHistory.catchUpIndex();
      const seenUsers = await daemonHistory.readVisibleByBusinessId(userTurnId);
      expect(seenUsers).toHaveLength(1);
      const userPrimary = seenUsers[0]!.primary;
      await daemonHistory.accept(
        {
          kind: 'message',
          businessId: userTurnId,
          segmentId: stateSegmentId(userPrimary.turnId, daemonOwner, '1'),
          parents: [],
          content: encodeRoostContent({
            format: ROOST_MESSAGE_STATE_FORMAT,
            version: 1,
            primaryTurnId: Buffer.from(userPrimary.turnId).toString('hex'),
            patches: [
              { kind: 'set', path: [{ key: 'status' }], contentJson: JSON.stringify('handled') },
            ],
          }),
        },
        { seal: true }
      );
      await daemonHistory.accept(
        {
          kind: 'message',
          businessId: 'standalone-assistant-turn-1',
          segmentId: 'primary',
          parents: [],
          content: encodeRoostContent({
            id: 'standalone-assistant-turn-1',
            role: 'assistant',
            userTurnId,
            timestamp: '2026-12-07T00:00:01.000Z',
            finished: true,
            endedAt: Date.parse('2026-12-07T00:00:02.000Z'),
            items: [{ type: 'text', text: 'CANARY-DAEMON-REPLY' }],
          }),
        },
        { seal: true }
      );
      await expect(daemonSync.syncSession(sessionId)).resolves.toBe(true);

      const completed = await waitPromise;
      expect(completed.turnId).toBe('standalone-assistant-turn-1');
      expect(completed.content).toMatchObject([{ type: 'text', text: 'CANARY-DAEMON-REPLY' }]);
    } finally {
      await cliBackend.dispose?.();
      await cliRemoteReadSync?.close();
      await daemonSync.close();
      await daemonClient.close();
      await Effect.runPromise(Scope.close(scope, Exit.void));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
