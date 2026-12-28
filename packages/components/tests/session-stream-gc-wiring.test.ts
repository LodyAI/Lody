import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { LoroRepo } from 'loro-repo';
import {
  getSessionGcCleanedKey,
  SESSION_GC_ENABLED_AT_KEY,
  SESSION_STREAM_GC_WORKSPACES_STORAGE_KEY,
} from '@lody/shared/session-stream-gc';
import { DEVELOPER_MODE_STORAGE_KEY } from '@/atoms/settings';
import {
  createWorkspaceSessionStreamGc,
  readBrowserSessionStreamGcEnabled,
} from '@/providers/session-stream-gc-wiring';

const DAY_MS = 24 * 60 * 60 * 1000;

function makeTestJwt(iatSec: number): string {
  const b64url = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  return `${b64url({ alg: 'HS512', typ: 'JWT' })}.${b64url({ iat: iatSec })}.sig`;
}

function makeMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

describe('session-stream-gc web/desktop wiring', () => {
  it('stays off by default and requires both developer mode and explicit workspace id in localStorage', () => {
    const empty = makeMemoryStorage();
    expect(
      readBrowserSessionStreamGcEnabled({ workspaceId: 'ws_1', storage: empty })
    ).toBe(false);

    const devOnly = makeMemoryStorage({ [DEVELOPER_MODE_STORAGE_KEY]: 'true' });
    expect(
      readBrowserSessionStreamGcEnabled({ workspaceId: 'ws_1', storage: devOnly })
    ).toBe(false);

    const allowlistWithoutDev = makeMemoryStorage({
      [SESSION_STREAM_GC_WORKSPACES_STORAGE_KEY]: JSON.stringify(['ws_1']),
    });
    expect(
      readBrowserSessionStreamGcEnabled({ workspaceId: 'ws_1', storage: allowlistWithoutDev })
    ).toBe(false);

    const enabledForOther = makeMemoryStorage({
      [DEVELOPER_MODE_STORAGE_KEY]: 'true',
      [SESSION_STREAM_GC_WORKSPACES_STORAGE_KEY]: JSON.stringify(['ws_2']),
    });
    expect(
      readBrowserSessionStreamGcEnabled({ workspaceId: 'ws_1', storage: enabledForOther })
    ).toBe(false);

    const enabledForSelf = makeMemoryStorage({
      [DEVELOPER_MODE_STORAGE_KEY]: 'true',
      [SESSION_STREAM_GC_WORKSPACES_STORAGE_KEY]: JSON.stringify(['ws_1']),
    });
    expect(
      readBrowserSessionStreamGcEnabled({ workspaceId: 'ws_1', storage: enabledForSelf })
    ).toBe(true);
  });

  it('runs against real LoroRepo FlockMeta only when cloud Meta is synced and cleans eligible deleted sessions', async () => {
    const repo = await LoroRepo.create({});
    try {
      const workspaceId = 'ws_wiring_1';
      const sessionId = 'sess-1';
      const roomId = `session-${sessionId}`;

      await repo.upsertDocMeta(roomId, { title: 'private title' });
      await repo.deleteDoc(roomId);
      const flock = repo.getMeta();
      const deleteEntry = flock.getEntry(['e', roomId]);
      expect(deleteEntry?.data).toBe(false);
      const deletePhysicalTime = deleteEntry!.clock.physicalTime;
      const runNow = deletePhysicalTime + 10 * DAY_MS;
      flock.set(
        [...SESSION_GC_ENABLED_AT_KEY],
        { v: 1, at: deletePhysicalTime - DAY_MS },
        deletePhysicalTime
      );
      flock.commit();

      const storage = makeMemoryStorage({
        [DEVELOPER_MODE_STORAGE_KEY]: 'true',
        [SESSION_STREAM_GC_WORKSPACES_STORAGE_KEY]: JSON.stringify([workspaceId]),
      });

      const requests: string[] = [];
      let cloudSynced = false;
      const gc = createWorkspaceSessionStreamGc({
        workspaceId,
        convexSiteUrl: 'https://convex.example.test',
        flock,
        isCloudMetaSynced: () => cloudSynced,
        syncCloudMeta: async () => cloudSynced,
        isEncryptedWorkspace: () => false,
        getWorkspaceRole: () => 'owner',
        getBearerCredential: () => 'jwt-token',
        hasActiveLocalSession: () => false,
        storage,
        now: () => runNow,
        random: () => 0,
        sleep: async () => {},
        scanIntervalMs: 60_000,
        fetchImpl: async (input, init) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          requests.push(`${method} ${input}`);
          if (input.endsWith('/api/loro-streams/stream-gc-token')) {
            return new Response(
              JSON.stringify({
                token: makeTestJwt(Math.floor(runNow / 1000)),
                expiresIn: 300,
                gatewayBaseUrl: 'https://streams.example.test',
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          if (method === 'HEAD') {
            if (input.endsWith(encodeURIComponent(`${workspaceId}:s:${sessionId}`))) {
              return new Response(null, {
                status: 200,
                headers: { 'Stream-Next-Offset': '00000000000000000042' },
              });
            }
            return new Response(null, { status: 404 });
          }
          if (method === 'POST' && input.endsWith(`/spaces/${workspaceId}/streams/delete`)) {
            return new Response(
              JSON.stringify({
                deleted: [`s:${sessionId}`],
                conflicts: [],
                notFound: [],
                freedBytes: 128,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          throw new Error(`Unexpected request: ${method} ${input}`);
        },
      });

      vi.useFakeTimers();
      try {
        // Before cloud sync, even if notified, zero network requests happen.
        cloudSynced = false;
        gc.notifyMetaSynced();
        await vi.advanceTimersByTimeAsync(0);
        expect(requests).toEqual([]);
      } finally {
        gc.dispose();
        vi.useRealTimers();
      }

      // Now with cloudSynced = true
      cloudSynced = true;
      const gc2 = createWorkspaceSessionStreamGc({
        workspaceId,
        convexSiteUrl: 'https://convex.example.test',
        flock,
        isCloudMetaSynced: () => cloudSynced,
        syncCloudMeta: async () => cloudSynced,
        isEncryptedWorkspace: () => false,
        getWorkspaceRole: () => 'owner',
        getBearerCredential: () => 'jwt-token',
        hasActiveLocalSession: () => false,
        storage,
        now: () => runNow,
        random: () => 0,
        sleep: async () => {},
        scanIntervalMs: 60_000,
        fetchImpl: async (input, init) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          requests.push(`${method} ${input}`);
          if (input.endsWith('/api/loro-streams/stream-gc-token')) {
            return new Response(
              JSON.stringify({
                token: makeTestJwt(Math.floor(runNow / 1000)),
                expiresIn: 300,
                gatewayBaseUrl: 'https://streams.example.test',
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          if (method === 'HEAD') {
            if (input.endsWith(encodeURIComponent(`${workspaceId}:s:${sessionId}`))) {
              return new Response(null, {
                status: 200,
                headers: { 'Stream-Next-Offset': '00000000000000000042' },
              });
            }
            return new Response(null, { status: 404 });
          }
          if (method === 'POST' && input.endsWith(`/spaces/${workspaceId}/streams/delete`)) {
            return new Response(
              JSON.stringify({
                deleted: [`s:${sessionId}`],
                conflicts: [],
                notFound: [],
                freedBytes: 128,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          throw new Error(`Unexpected request: ${method} ${input}`);
        },
      });

      vi.useFakeTimers();
      try {
        gc2.notifyMetaSynced();
        await vi.advanceTimersByTimeAsync(0);
        expect(requests.some((r) => r.includes('/api/loro-streams/stream-gc-token'))).toBe(true);
        expect(requests.some((r) => r.includes(`/spaces/${workspaceId}/streams/delete`))).toBe(
          true
        );
        expect(flock.getEntry([...getSessionGcCleanedKey(sessionId)])?.data).toBeDefined();
      } finally {
        gc2.dispose();
        vi.useRealTimers();
      }
    } finally {
      await repo.destroy();
    }
  });

  it('wires createE2eeContent encrypted GC token, role, bucket, readiness, and abort on close or device revocation', async () => {
    const { createE2eeContent } = await import('@/providers/desktop-e2ee-content');
    const workspaceId = 'ws_e2ee_wiring_1';
    const genesisHash = 'a'.repeat(64);
    let gcTokenCalls = 0;
    let tokenMode: 'ok' | 'not_enabled' | 'forbidden' | 'revoked' = 'ok';
    const runNow = Date.UTC(2026, 8, 1, 0, 0, 0);
    const removedReasons: string[] = [];

    let tokenIatSec = Math.floor(runNow / 1000);
    const runtime = {
      open: async () => {
        throw new Error('unused');
      },
      close: async () => {},
      status: async () => ({
        workspaceId,
        genesisHash,
        epoch: 1,
        rotationRequired: false,
        hasCurrentKey: true,
        memberRole: 'owner' as const,
      }),
      refresh: async () => ({
        workspaceId,
        genesisHash,
        epoch: 1,
        rotationRequired: false,
        hasCurrentKey: true,
        memberRole: 'owner' as const,
      }),
      contentStreamsToken: async () => ({
        token: makeTestJwt(Math.floor(runNow / 1000)),
        bucketId: 'lody-ec',
        gatewayBaseUrl: 'https://streams.example.test',
        expiresIn: 300,
        expiresAt: runNow + 300_000,
      }),
      contentStreamGcToken: async (_wsId: string, _rejectedToken?: string) => {
        gcTokenCalls += 1;
        if (tokenMode === 'not_enabled') {
          throw new Error(
            "Error invoking remote method 'e2ee.contentStreamGcToken': Error: stream_gc_not_enabled"
          );
        }
        if (tokenMode === 'forbidden') {
          throw new Error(
            "Error invoking remote method 'e2ee.contentStreamGcToken': Error: e2ee_stream_gc_forbidden"
          );
        }
        if (tokenMode === 'revoked') {
          throw new Error(
            "Error invoking remote method 'e2ee.contentStreamGcToken': Error: e2ee_device_revoked"
          );
        }
        return {
          token: makeTestJwt(tokenIatSec),
          bucketId: 'lody-ec',
          gatewayBaseUrl: 'https://streams.example.test',
          expiresIn: 300,
          expiresAt: tokenIatSec * 1000 + 300_000,
        };
      },
      seal: async () => ({ header: new Uint8Array([3]), sealed: new Uint8Array([1, 2, 3]) }),
      openContent: async () => new Uint8Array([1, 2, 3]),
    };

    const access = createE2eeContent({
      runtime: runtime as unknown as import('@lody/platform').E2eeWorkspaceRuntime,
      workspaceId,
      genesisHash,
      epoch: 1,
      authToken: () => 'account-jwt',
      onMemberRemoved: (reason) => removedReasons.push(reason),
    });
    access.updateStatus({ epoch: 1, rotationRequired: false, hasCurrentKey: true, memberRole: 'owner' });

    // Readiness starts true when epoch=1, hasCurrentKey=true, phase=ready
    expect(access.e2ee.isMetaGcReady?.()).toBe(true);
    expect(access.e2ee.memberRole.get()).toBe('owner');
    expect(typeof access.e2ee.contentStreamGcToken).toBe('function');

    // Missing current key or epoch update makes isMetaGcReady false until transition completes
    access.updateStatus({ epoch: 2, rotationRequired: false, hasCurrentKey: false, memberRole: 'owner' });
    expect(access.e2ee.isMetaGcReady?.()).toBe(false);
    access.updateStatus({ epoch: 2, rotationRequired: false, hasCurrentKey: true, memberRole: 'owner' });
    expect(access.e2ee.isMetaGcReady?.()).toBe(false);
    await access.transition({
      install: async () => ({ epoch: 2, rotationRequired: false, hasCurrentKey: true }),
    });
    expect(access.e2ee.isMetaGcReady?.()).toBe(true);

    // Token classification: ok, not_enabled, forbidden
    const okRes = await access.e2ee.contentStreamGcToken!({});
    expect(okRes.ok).toBe(true);
    expect(gcTokenCalls).toBe(1);

    tokenMode = 'not_enabled';
    const offRes = await access.e2ee.contentStreamGcToken!({});
    expect(offRes).toMatchObject({ ok: false, kind: 'not_enabled' });

    tokenMode = 'forbidden';
    const forbRes = await access.e2ee.contentStreamGcToken!({});
    expect(forbRes).toMatchObject({ ok: false, kind: 'forbidden' });

    // Device revocation triggers onAbort, sets memberRole to null, and reports removal
    let abortedCount = 0;
    const unsubAbort = access.e2ee.onAbort?.(() => {
      abortedCount += 1;
    });
    tokenMode = 'revoked';
    const revRes = await access.e2ee.contentStreamGcToken!({});
    expect(revRes.ok).toBe(false);
    expect(abortedCount).toBe(1);
    expect(access.e2ee.memberRole.get()).toBeNull();
    expect(access.e2ee.isMetaGcReady?.()).toBe(false);
    expect(removedReasons).toEqual(['e2ee_device_revoked']);
    unsubAbort?.();
    await access.close();
  });

  it('proves real StreamsTransportAdapter.syncMeta returns ok:false on missing key, checks RoomSyncTracker, and verifies encrypted gc records are ignored by older clients', async () => {
    const { createWorkspaceStreamsTransport } = await import(
      '@/providers/workspace-streams-transport'
    );
    const { createE2eeContent } = await import('@/providers/desktop-e2ee-content');
    const { createRoomSyncTracker } = await import('@/providers/room-sync-tracker');
    const { readSessionAndMachineMetas } = await import('@/lib/doc-meta-batch');
    const { InMemoryRemoteCursorStore } = await import('@loro-dev/streams-crdt');
    const { isLoroRepoDocDeleted } = await import('@lody/shared');

    const workspaceId = 'ws_enc_real_adapter' as import('@lody/shared').WorkspaceId;
    const genesisHash = 'b'.repeat(64);
    const streamsBaseUrl = 'https://streams.real-adapter.invalid';

    // Minimal in-memory Streams HTTP server storing raw encrypted bytes
    const batches: Uint8Array[] = [];
    const offsetStr = (n: number) => String(n).padStart(20, '0');
    const totalBytes = () => batches.reduce((acc, b) => acc + b.byteLength, 0);
    const concat = (parts: Uint8Array[]) => {
      const out = new Uint8Array(parts.reduce((acc, b) => acc + b.byteLength, 0));
      let pos = 0;
      for (const p of parts) {
        out.set(p, pos);
        pos += p.byteLength;
      }
      return out;
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'PUT') {
        return new Response(null, {
          status: 201,
          headers: { 'Stream-Next-Offset': offsetStr(totalBytes()) },
        });
      }
      if (method === 'POST') {
        const body = new Uint8Array(await new Response(init?.body).arrayBuffer());
        batches.push(body);
        const hdrs = new Headers(init?.headers);
        return new Response(null, {
          status: 200,
          headers: {
            'Stream-Next-Offset': offsetStr(totalBytes()),
            'Stream-Up-To-Date': 'true',
            'Producer-Epoch': hdrs.get('Producer-Epoch') ?? '0',
            'Producer-Seq': hdrs.get('Producer-Seq') ?? '0',
          },
        });
      }
      if (method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: {
            'Stream-Next-Offset': offsetStr(totalBytes()),
            'Stream-Snapshot-Offset': '-1',
            'Content-Type': 'application/octet-stream',
          },
        });
      }
      if (url.pathname.endsWith('/bootstrap')) {
        return new Response(
          new Blob([
            '--cp\r\nContent-Type: application/octet-stream\r\n\r\n',
            new Uint8Array(0),
            '\r\n--cp--\r\n',
          ]),
          {
            status: 200,
            headers: {
              'Content-Type': 'multipart/mixed; boundary=cp',
              'Stream-Snapshot-Offset': '-1',
              'Stream-Next-Offset': '-1',
              'Stream-Up-To-Date': String(totalBytes() === 0),
            },
          }
        );
      }
      const rawOffset = url.searchParams.get('offset');
      const reqOffset = rawOffset === null || rawOffset === '-1' ? 0 : Number(rawOffset);
      const all = concat(batches);
      const slice = Number.isFinite(reqOffset) && reqOffset >= 0 ? all.slice(reqOffset) : all;
      return new Response(slice, {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Stream-Next-Offset': offsetStr(all.byteLength),
          'Stream-Up-To-Date': 'true',
        },
      });
    }) as typeof globalThis.fetch;

    // Synthetic epoch-tagged seal/open: prefix byte is the epoch number.
    const makeRuntime = (knownEpochs: Set<number>, currentEpoch: { value: number }) =>
      ({
        open: async () => {
          throw new Error('unused');
        },
        close: async () => {},
        status: async () => ({
          workspaceId,
          genesisHash,
          epoch: currentEpoch.value,
          rotationRequired: false,
          hasCurrentKey: knownEpochs.has(currentEpoch.value),
          memberRole: 'owner' as const,
        }),
        refresh: async () => ({
          workspaceId,
          genesisHash,
          epoch: currentEpoch.value,
          rotationRequired: false,
          hasCurrentKey: knownEpochs.has(currentEpoch.value),
          memberRole: 'owner' as const,
        }),
        contentStreamsToken: async () => ({
          token: 'enc-token',
          bucketId: 'lody-ec',
          gatewayBaseUrl: streamsBaseUrl,
          expiresIn: 300,
          expiresAt: Date.now() + 300_000,
        }),
        seal: async (_ws: string, req: { epoch: number; plaintext: Uint8Array }) => {
          const sealed = new Uint8Array(1 + req.plaintext.byteLength);
          sealed[0] = req.epoch;
          sealed.set(req.plaintext, 1);
          return { header: new Uint8Array([3]), sealed };
        },
        openContent: async (_ws: string, req: { sealed: Uint8Array }) => {
          const epoch = req.sealed[0]!;
          if (!knownEpochs.has(epoch)) {
            throw new Error('e2ee_key-pending');
          }
          return req.sealed.slice(1);
        },
      }) as unknown as import('@lody/platform').E2eeWorkspaceRuntime;

    const { createWorkspaceRepoStorage } = await import('@/providers/workspace-repo-storage');
    const writerRepo = await LoroRepo.create({
      storageAdapter: createWorkspaceRepoStorage(`gc-real-writer-${Date.now()}`),
      metaDebounceCommitMs: 0,
    });
    const readerRepo = await LoroRepo.create({
      storageAdapter: createWorkspaceRepoStorage(`gc-real-reader-${Date.now()}`),
      metaDebounceCommitMs: 0,
    });
    const olderClientRepo = await LoroRepo.create({
      storageAdapter: createWorkspaceRepoStorage(`gc-real-older-${Date.now()}`),
      metaDebounceCommitMs: 0,
    });
    const writerEpoch = { value: 1 };
    const writerAccess = createE2eeContent({
      runtime: makeRuntime(new Set([1, 2]), writerEpoch),
      workspaceId,
      genesisHash,
      epoch: 1,
      authToken: () => 'jwt',
    });
    const readerAccess = createE2eeContent({
      runtime: makeRuntime(new Set([1]), { value: 1 }),
      workspaceId,
      genesisHash,
      epoch: 1,
      authToken: () => 'jwt',
    });
    const olderAccess = createE2eeContent({
      runtime: makeRuntime(new Set([1, 2]), { value: 2 }),
      workspaceId,
      genesisHash,
      epoch: 2,
      authToken: () => 'jwt',
    });

    const writerTransport = createWorkspaceStreamsTransport({
      repo: writerRepo,
      workspaceId,
      documentRemoteCursorStore: new InMemoryRemoteCursorStore(),
      auth: async () => 'enc-token',
      streamsBaseUrl,
      shardHostSuffix: undefined,
      content: writerAccess.content,
      bucketId: 'lody-ec',
    });
    const readerTransport = createWorkspaceStreamsTransport({
      repo: readerRepo,
      workspaceId,
      documentRemoteCursorStore: new InMemoryRemoteCursorStore(),
      auth: async () => 'enc-token',
      streamsBaseUrl,
      shardHostSuffix: undefined,
      content: readerAccess.content,
      bucketId: 'lody-ec',
    });
    const olderTransport = createWorkspaceStreamsTransport({
      repo: olderClientRepo,
      workspaceId,
      documentRemoteCursorStore: new InMemoryRemoteCursorStore(),
      auth: async () => 'enc-token',
      streamsBaseUrl,
      shardHostSuffix: undefined,
      content: olderAccess.content,
      bucketId: 'lody-ec',
    });

    try {
      // Epoch 1: writer creates a live session, deletes another session, and writes encrypted ['gc', ...] records
      await writerRepo.upsertDocMeta('session-live-1', { title: 'Live' });
      await writerRepo.upsertDocMeta('session-del-1', { title: 'Deleted' });
      await writerRepo.deleteDoc('session-del-1');
      const delEntry = writerRepo.getMeta().getEntry(['e', 'session-del-1'])!;
      writerRepo
        .getMeta()
        .set([...SESSION_GC_ENABLED_AT_KEY], { v: 1, at: 1_000_000 }, 1_000_000);
      writerRepo.getMeta().set(
        [...getSessionGcCleanedKey('del-1')],
        { v: 1, markClock: delEntry.clock, cleanedAt: 2_000_000 },
        2_000_000
      );
      writerRepo.getMeta().commit();
      const writerSync1 = await writerTransport.syncMeta(writerRepo.getMeta());
      expect(writerSync1).toEqual({ ok: true });

      // Reader with epoch 1 key syncs successfully first; tracker enters 'synced'
      expect((await readerTransport.syncMeta(readerRepo.getMeta())).ok).toBe(true);
      const tracker = createRoomSyncTracker('meta');
      tracker.markFirstSynced();
      expect(tracker.getSyncState()).toBe('synced');
      expect(readerAccess.e2ee.isMetaGcReady()).toBe(true);

      // Older encrypted client syncs the encrypted metadata room and ignores ['gc', ...] records
      expect((await olderTransport.syncMeta(olderClientRepo.getMeta())).ok).toBe(true);
      const listed = await readSessionAndMachineMetas(olderClientRepo);
      expect(Object.keys(listed.sessions)).toEqual(['session-live-1']);
      expect(isLoroRepoDocDeleted(await olderClientRepo.getDocMeta('session-del-1'))).toBe(true);
      expect(
        olderClientRepo.getMeta().getEntry([...getSessionGcCleanedKey('del-1')])?.data
      ).toMatchObject({ v: 1 });

      // Writer advances to epoch 2 (which reader lacks) and restores session-del-1
      writerEpoch.value = 2;
      writerAccess.updateStatus({ epoch: 2, rotationRequired: false, hasCurrentKey: true });
      await writerAccess.transition({
        install: async () => ({ epoch: 2, rotationRequired: false, hasCurrentKey: true }),
      });
      await writerRepo.upsertDocMeta('session-del-1', { title: 'Restored in epoch 2' });
      expect(await writerTransport.syncMeta(writerRepo.getMeta())).toEqual({ ok: true });

      // Reader lacks epoch 2 key: syncMeta MUST return ok:false, and isMetaGcReady() MUST become false
      // even if RoomSyncTracker stayed 'synced' from epoch 1!
      const missingKeyRes = await readerTransport.syncMeta(readerRepo.getMeta(), {
        timeoutMs: 2_000,
      });
      expect(missingKeyRes.ok).toBe(false);
      // Note: RoomSyncTracker only observes live subscription status transitions, NOT one-shot syncMeta
      // decryption errors, so tracker can still read 'synced' — proving why our isMetaGcReady() +
      // syncCloudMeta() guard is essential!
      expect(readerAccess.e2ee.isMetaGcReady()).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
      await Promise.allSettled([
        writerTransport.close(),
        readerTransport.close(),
        olderTransport.close(),
        writerAccess.close(),
        readerAccess.close(),
        olderAccess.close(),
        writerRepo.destroy(),
        readerRepo.destroy(),
        olderClientRepo.destroy(),
      ]);
    }
  });

  it('covers 122-char ps1_... private conversation stores in hasActiveLocalSession caches', async () => {
    const { createManagedStoreCache } = await import('@/providers/store-ref-tracker');
    const { createCodeCollabFileIndexCache } = await import('@/lib/code-collab-file-index-cache');
    const {
      getCodeCollabFileIndexFlockDocId,
      getCodeCollabFileIndexSignalFlockDocId,
    } = await import('@lody/shared');

    const workspaceId = 'ws_priv_cache' as import('@lody/shared').WorkspaceId;
    const ps1SessionId = `ps1_${'z'.repeat(118)}` as import('@lody/shared').SessionId;
    expect(ps1SessionId.length).toBe(122);

    const sessionStoreCache = createManagedStoreCache<
      import('@lody/shared').SessionId,
      { id: string; dispose: () => void }
    >({
      create: async (id) => ({ id, dispose: () => {} }),
      dispose: (store) => store.dispose(),
    });
    const repo = await LoroRepo.create({});
    const codeCollabFileIndexCache = createCodeCollabFileIndexCache(repo);
    const hasActiveLocalSession = (sessionId: string) =>
      Boolean(sessionStoreCache.peek(sessionId as import('@lody/shared').SessionId)) ||
      codeCollabFileIndexCache.has(
        getCodeCollabFileIndexFlockDocId(workspaceId, sessionId as import('@lody/shared').SessionId)
      ) ||
      codeCollabFileIndexCache.has(
        getCodeCollabFileIndexSignalFlockDocId(
          workspaceId,
          sessionId as import('@lody/shared').SessionId
        )
      );

    try {
      expect(hasActiveLocalSession(ps1SessionId)).toBe(false);
      await sessionStoreCache.acquire(ps1SessionId);
      expect(hasActiveLocalSession(ps1SessionId)).toBe(true);
      sessionStoreCache.releaseRef(ps1SessionId);
      sessionStoreCache.releaseIdle();
      expect(hasActiveLocalSession(ps1SessionId)).toBe(false);
    } finally {
      await sessionStoreCache.disposeAll();
      await codeCollabFileIndexCache.dispose();
      await repo.destroy();
    }
  });

  it('keeps meta GC not-ready across repeated failed syncs, later readable frames, concurrent opens, corrupt frames, and key arrival until a full syncMeta succeeds; unreadable private doc never blocks meta GC', async () => {
    const { createWorkspaceStreamsTransport } = await import(
      '@/providers/workspace-streams-transport'
    );
    const { createE2eeContent } = await import('@/providers/desktop-e2ee-content');
    const { createWorkspaceRepoStorage } = await import('@/providers/workspace-repo-storage');
    const { InMemoryRemoteCursorStore } = await import('@loro-dev/streams-crdt');
    const { createSessionStreamGcRunner } = await import('@lody/shared/session-stream-gc');

    const workspaceId = 'ws_enc_meta_gen' as import('@lody/shared').WorkspaceId;
    const genesisHash = 'c'.repeat(64);
    const streamsBaseUrl = 'https://streams.meta-gen.invalid';

    const batches: Uint8Array[] = [];
    const offsetStr = (n: number) => String(n).padStart(20, '0');
    const totalBytes = () => batches.reduce((acc, b) => acc + b.byteLength, 0);
    const concat = (parts: Uint8Array[]) => {
      const out = new Uint8Array(parts.reduce((acc, b) => acc + b.byteLength, 0));
      let pos = 0;
      for (const p of parts) {
        out.set(p, pos);
        pos += p.byteLength;
      }
      return out;
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'PUT') {
        return new Response(null, {
          status: 201,
          headers: { 'Stream-Next-Offset': offsetStr(totalBytes()) },
        });
      }
      if (method === 'POST') {
        const body = new Uint8Array(await new Response(init?.body).arrayBuffer());
        batches.push(body);
        const hdrs = new Headers(init?.headers);
        return new Response(null, {
          status: 200,
          headers: {
            'Stream-Next-Offset': offsetStr(totalBytes()),
            'Stream-Up-To-Date': 'true',
            'Producer-Epoch': hdrs.get('Producer-Epoch') ?? '0',
            'Producer-Seq': hdrs.get('Producer-Seq') ?? '0',
          },
        });
      }
      if (method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: {
            'Stream-Next-Offset': offsetStr(totalBytes()),
            'Stream-Snapshot-Offset': '-1',
            'Content-Type': 'application/octet-stream',
          },
        });
      }
      if (url.pathname.endsWith('/bootstrap')) {
        return new Response(
          new Blob([
            '--cp\r\nContent-Type: application/octet-stream\r\n\r\n',
            new Uint8Array(0),
            '\r\n--cp--\r\n',
          ]),
          {
            status: 200,
            headers: {
              'Content-Type': 'multipart/mixed; boundary=cp',
              'Stream-Snapshot-Offset': '-1',
              'Stream-Next-Offset': '-1',
              'Stream-Up-To-Date': String(totalBytes() === 0),
            },
          }
        );
      }
      const rawOffset = url.searchParams.get('offset');
      const reqOffset = rawOffset === null || rawOffset === '-1' ? 0 : Number(rawOffset);
      const all = concat(batches);
      const slice = Number.isFinite(reqOffset) && reqOffset >= 0 ? all.slice(reqOffset) : all;
      return new Response(slice, {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Stream-Next-Offset': offsetStr(all.byteLength),
          'Stream-Up-To-Date': 'true',
        },
      });
    }) as typeof globalThis.fetch;

    const readerKeys = new Set([1]);
    const readerEpoch = { value: 1 };
    const writerEpoch = { value: 1 };

    const makeRuntime = (keys: Set<number>, ep: { value: number }) =>
      ({
        open: async () => {
          throw new Error('unused');
        },
        close: async () => {},
        status: async () => ({
          workspaceId,
          genesisHash,
          epoch: ep.value,
          rotationRequired: false,
          hasCurrentKey: keys.has(ep.value),
          memberRole: 'owner' as const,
        }),
        refresh: async () => ({
          workspaceId,
          genesisHash,
          epoch: ep.value,
          rotationRequired: false,
          hasCurrentKey: keys.has(ep.value),
          memberRole: 'owner' as const,
        }),
        contentStreamsToken: async () => ({
          token: 'enc-token',
          bucketId: 'lody-ec',
          gatewayBaseUrl: streamsBaseUrl,
          expiresIn: 300,
          expiresAt: Date.now() + 300_000,
        }),
        seal: async (_ws: string, req: { epoch: number; plaintext: Uint8Array }) => {
          const sealed = new Uint8Array(1 + req.plaintext.byteLength);
          sealed[0] = req.epoch;
          sealed.set(req.plaintext, 1);
          return { header: new Uint8Array([3]), sealed };
        },
        openContent: async (
          _ws: string,
          req: { room: { kind: string; docId?: string }; sealed: Uint8Array }
        ) => {
          if (req.room.kind === 'doc' && req.room.docId?.startsWith('session-ps1_')) {
            throw new Error('e2ee_key-pending');
          }
          const epoch = req.sealed[0]!;
          if (epoch === 99) {
            throw new Error('e2ee_corrupt_frame');
          }
          if (!keys.has(epoch)) {
            throw new Error('e2ee_key-pending');
          }
          return req.sealed.slice(1);
        },
      }) as unknown as import('@lody/platform').E2eeWorkspaceRuntime;

    const writerRepo = await LoroRepo.create({
      storageAdapter: createWorkspaceRepoStorage(`gc-gen-writer-${Date.now()}`),
      metaDebounceCommitMs: 0,
    });
    const readerRepo = await LoroRepo.create({
      storageAdapter: createWorkspaceRepoStorage(`gc-gen-reader-${Date.now()}`),
      metaDebounceCommitMs: 0,
    });
    const writerAccess = createE2eeContent({
      runtime: makeRuntime(new Set([1, 2]), writerEpoch),
      workspaceId,
      genesisHash,
      epoch: 1,
      authToken: () => 'jwt',
    });
    const readerAccess = createE2eeContent({
      runtime: makeRuntime(readerKeys, readerEpoch),
      workspaceId,
      genesisHash,
      epoch: 1,
      authToken: () => 'jwt',
    });
    readerAccess.updateStatus({
      epoch: 1,
      rotationRequired: false,
      hasCurrentKey: true,
      memberRole: 'owner',
    });

    const writerTransport = createWorkspaceStreamsTransport({
      repo: writerRepo,
      workspaceId,
      documentRemoteCursorStore: new InMemoryRemoteCursorStore(),
      auth: async () => 'enc-token',
      streamsBaseUrl,
      shardHostSuffix: undefined,
      content: writerAccess.content,
      bucketId: 'lody-ec',
    });
    const readerTransport = createWorkspaceStreamsTransport({
      repo: readerRepo,
      workspaceId,
      documentRemoteCursorStore: new InMemoryRemoteCursorStore(),
      auth: async () => 'enc-token',
      streamsBaseUrl,
      shardHostSuffix: undefined,
      content: readerAccess.content,
      bucketId: 'lody-ec',
    });

    try {
      // Point 3: An unreadable private conversation doc (key-pending) MUST NOT block meta GC readiness!
      const privateProvider = readerAccess.content.resolve({
        kind: 'doc',
        docId: `session-ps1_${'a'.repeat(118)}`,
      });
      await expect(
        privateProvider.config.provider.open({
          header: new Uint8Array([3]),
          sealed: new Uint8Array([1, 2, 3]),
          additionalData: new Uint8Array([1]),
          context: {
            protocol: 'loro-streams-crdt-payload-protection',
            version: 2,
            kind: 'update_batch',
          },
        })
      ).rejects.toThrow('e2ee_key-pending');
      expect(readerAccess.e2ee.isMetaGcReady()).toBe(true);

      // Epoch 1: writer creates & deletes session-restore-me and session-stay-deleted
      await writerRepo.upsertDocMeta('session-restore-me', { title: 'Restore me' });
      await writerRepo.deleteDoc('session-restore-me');
      await writerRepo.upsertDocMeta('session-stay-deleted', { title: 'Stay deleted' });
      await writerRepo.deleteDoc('session-stay-deleted');
      const delTime = writerRepo.getMeta().getEntry(['e', 'session-restore-me'])!.clock.physicalTime;
      writerRepo
        .getMeta()
        .set([...SESSION_GC_ENABLED_AT_KEY], { v: 1, at: delTime - DAY_MS }, delTime - DAY_MS);
      writerRepo.getMeta().commit();
      expect((await writerTransport.syncMeta(writerRepo.getMeta())).ok).toBe(true);
      expect((await readerTransport.syncMeta(readerRepo.getMeta())).ok).toBe(true);
      expect(readerAccess.e2ee.isMetaGcReady()).toBe(true);

      // Epoch 2: writer restores session-restore-me while reader lacks epoch 2 key
      writerEpoch.value = 2;
      writerAccess.updateStatus({ epoch: 2, rotationRequired: false, hasCurrentKey: true });
      await writerAccess.transition({
        install: async () => ({ epoch: 2, rotationRequired: false, hasCurrentKey: true }),
      });
      writerRepo.getMeta().set(['e', 'session-restore-me'], true, delTime + 1_000);
      writerRepo.getMeta().commit();
      expect((await writerTransport.syncMeta(writerRepo.getMeta())).ok).toBe(true);

      // Point 2(a): 1st, 2nd, and 3rd syncMeta MUST all return ok:false (cursor never skips unreadable frame)
      expect((await readerTransport.syncMeta(readerRepo.getMeta(), { timeoutMs: 2_000 })).ok).toBe(false);
      expect((await readerTransport.syncMeta(readerRepo.getMeta(), { timeoutMs: 2_000 })).ok).toBe(false);
      expect((await readerTransport.syncMeta(readerRepo.getMeta(), { timeoutMs: 2_000 })).ok).toBe(false);
      expect(readerAccess.e2ee.isMetaGcReady()).toBe(false);

      // Point 2(b): A later readable epoch-1 frame on meta, and concurrent opens (one fail, one succeed),
      // MUST NOT clear meta failure readiness!
      const metaProvider = readerAccess.content.resolve({ kind: 'meta' }).config.provider;
      const [concurrentFail, concurrentOk] = await Promise.allSettled([
        metaProvider.open({
          header: new Uint8Array([3]),
          sealed: new Uint8Array([99, 1, 2]),
          additionalData: new Uint8Array([1]),
          context: {
            protocol: 'loro-streams-crdt-payload-protection',
            version: 2,
            kind: 'update_batch',
          },
        }),
        metaProvider.open({
          header: new Uint8Array([3]),
          sealed: new Uint8Array([1, 42]),
          additionalData: new Uint8Array([1]),
          context: {
            protocol: 'loro-streams-crdt-payload-protection',
            version: 2,
            kind: 'update_batch',
          },
        }),
      ]);
      expect(concurrentFail.status).toBe('rejected');
      expect(concurrentOk.status).toBe('fulfilled');
      expect(readerAccess.e2ee.isMetaGcReady()).toBe(false);

      // Point 2(c): Non-key-pending failure (corrupt frame / snapshot) also stays not-ready even after readable open
      await expect(
        metaProvider.open({
          header: new Uint8Array([4]),
          sealed: new Uint8Array([99, 1, 2]),
          additionalData: new Uint8Array([1]),
          context: {
            protocol: 'loro-streams-crdt-payload-protection',
            version: 2,
            kind: 'snapshot',
          },
        })
      ).rejects.toThrow('e2ee_corrupt_frame');
      await metaProvider.open({
        header: new Uint8Array([3]),
        sealed: new Uint8Array([1, 7]),
        additionalData: new Uint8Array([1]),
        context: {
          protocol: 'loro-streams-crdt-payload-protection',
          version: 2,
          kind: 'update_batch',
        },
      });
      expect(readerAccess.e2ee.isMetaGcReady()).toBe(false);

      // Point 2(d): Key arrives and epochReady fires — isMetaGcReady() MUST STILL BE FALSE
      // until a NEW full syncMeta started after the failure returns ok:true!
      readerKeys.add(2);
      readerEpoch.value = 2;
      readerAccess.updateStatus({
        epoch: 2,
        rotationRequired: false,
        hasCurrentKey: true,
        memberRole: 'owner',
      });
      await readerAccess.transition({
        install: async () => ({ epoch: 2, rotationRequired: false, hasCurrentKey: true }),
      });
      expect(readerAccess.e2ee.isMetaGcReady()).toBe(false);

      // Now run a new full syncMeta started after the failure -> succeeds & clears failure generation!
      const syncSeq = readerAccess.e2ee.beginMetaSync!();
      expect((await readerTransport.syncMeta(readerRepo.getMeta(), { timeoutMs: 2_000 })).ok).toBe(true);
      readerAccess.e2ee.completeMetaSync!(syncSeq);
      expect(readerAccess.e2ee.isMetaGcReady()).toBe(true);

      // Verify restored conversation is now live in readerRepo and NOT deleted by GC,
      // while session-stay-deleted IS cleaned!
      const runNow = delTime + 10 * DAY_MS;
      const deletedIds: string[] = [];
      const gcRes = await createSessionStreamGcRunner({
        workspaceId,
        convexSiteUrl: '',
        meta: {
          isCloudMetaSynced: () => true,
          syncCloudMeta: async () => (await readerTransport.syncMeta(readerRepo.getMeta())).ok,
          scan: (opts) => readerRepo.getMeta().scan(opts),
          getEntry: (k) => readerRepo.getMeta().getEntry([...k]),
          set: (k, v, t) => readerRepo.getMeta().set([...k], v, t),
          commit: () => readerRepo.getMeta().commit(),
        },
        isEnabled: () => true,
        isEncryptedWorkspace: () => true,
        getWorkspaceRole: () => null,
        getBearerCredential: () => null,
        getEncryptedRole: () => readerAccess.e2ee.memberRole.get(),
        getExpectedEncryptedBucketId: () => 'lody-ec',
        isEncryptedReady: () => readerAccess.e2ee.isMetaGcReady(),
        fetchEncryptedGcToken: async () => ({
          ok: true,
          token: makeTestJwt(Math.floor(runNow / 1000)),
          bucketId: 'lody-ec',
          gatewayBaseUrl: 'https://streams.gc-delete.invalid',
          expiresIn: 300,
          expiresAt: runNow + 300_000,
        }),
        now: () => runNow,
        random: () => 0,
        sleep: async () => {},
        fetchImpl: async (input, init) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          if (method === 'HEAD') {
            return new Response(null, {
              status: 200,
              headers: { 'Stream-Next-Offset': '00000000000000000005' },
            });
          }
          if (method === 'POST' && input.includes('/streams/delete')) {
            const body = JSON.parse(String(init?.body)) as {
              items: Array<{ localStreamId: string }>;
            };
            for (const item of body.items) deletedIds.push(item.localStreamId);
            return new Response(
              JSON.stringify({
                deleted: body.items.map((i) => i.localStreamId),
                conflicts: [],
                notFound: [],
              }),
              { status: 200 }
            );
          }
          throw new Error(`Unexpected ${method} ${input}`);
        },
      }).runOnce();

      expect(gcRes.status).toBe('completed');
      expect(deletedIds.some((id) => id.includes('restore-me'))).toBe(false);
      expect(deletedIds.some((id) => id.includes('stay-deleted'))).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
      await Promise.allSettled([
        writerTransport.close(),
        readerTransport.close(),
        writerAccess.close(),
        readerAccess.close(),
        writerRepo.destroy(),
        readerRepo.destroy(),
      ]);
    }
  }, 15_000);

  it('classifies web BackendError(BackendRefusal) GC codes without access loss and aborts running delete via onAbort with zero cleaned writes', async () => {
    const { createE2eeContent } = await import('@/providers/desktop-e2ee-content');
    const { BackendError } = await import('@lody/e2ee-core/services');
    const workspaceId = 'ws_web_refusal_and_abort';
    const genesisHash = 'd'.repeat(64);
    const runNow = Date.UTC(2026, 9, 1, 0, 0, 0);
    const removedReasons: string[] = [];
    let tokenMode: 'web_not_enabled' | 'web_forbidden' | 'ok' = 'web_not_enabled';

    const makeWebRefusal = (code: string) =>
      new BackendError({
        service: 'PersonalCloudHost',
        reason: 'unavailable',
        cause: Object.assign(new Error(code), { name: 'BackendRefusal', code }),
      });

    let tokenIatSec = Math.floor(runNow / 1000);
    const runtime = {
      open: async () => {
        throw new Error('unused');
      },
      close: async () => {},
      status: async () => ({
        workspaceId,
        genesisHash,
        epoch: 1,
        rotationRequired: false,
        hasCurrentKey: true,
        memberRole: 'owner' as const,
      }),
      refresh: async () => ({
        workspaceId,
        genesisHash,
        epoch: 1,
        rotationRequired: false,
        hasCurrentKey: true,
        memberRole: 'owner' as const,
      }),
      contentStreamsToken: async () => ({
        token: makeTestJwt(Math.floor(runNow / 1000)),
        bucketId: 'lody-ec',
        gatewayBaseUrl: 'https://streams.example.test',
        expiresIn: 300,
        expiresAt: runNow + 300_000,
      }),
      contentStreamGcToken: async () => {
        if (tokenMode === 'web_not_enabled') throw makeWebRefusal('stream_gc_not_enabled');
        if (tokenMode === 'web_forbidden') throw makeWebRefusal('e2ee_stream_gc_forbidden');
        return {
          token: makeTestJwt(tokenIatSec),
          bucketId: 'lody-ec',
          gatewayBaseUrl: 'https://streams.example.test',
          expiresIn: 300,
          expiresAt: tokenIatSec * 1000 + 300_000,
        };
      },
      seal: async () => ({ header: new Uint8Array([3]), sealed: new Uint8Array([1]) }),
      openContent: async () => new Uint8Array([1]),
    };

    const access = createE2eeContent({
      runtime: runtime as unknown as import('@lody/platform').E2eeWorkspaceRuntime,
      workspaceId,
      genesisHash,
      epoch: 1,
      authToken: () => 'jwt',
      onMemberRemoved: (r) => removedReasons.push(r),
    });
    access.updateStatus({
      epoch: 1,
      rotationRequired: false,
      hasCurrentKey: true,
      memberRole: 'owner',
    });

    // Point 4 (web BackendError/BackendRefusal shape): classified properly and never triggers access loss
    tokenMode = 'web_not_enabled';
    expect(await access.e2ee.contentStreamGcToken!({})).toMatchObject({
      ok: false,
      kind: 'not_enabled',
    });
    tokenMode = 'web_forbidden';
    expect(await access.e2ee.contentStreamGcToken!({})).toMatchObject({
      ok: false,
      kind: 'forbidden',
    });
    expect(removedReasons).toEqual([]);
    expect(access.e2ee.memberRole.get()).toBe('owner');
    expect(access.e2ee.isMetaGcReady()).toBe(true);

    // Point 5: onAbort firing during POST /streams/delete aborts scheduler, sends no further requests, writes no cleaned records
    tokenMode = 'ok';
    const repo = await LoroRepo.create({});
    try {
      await repo.upsertDocMeta('session-s-404', { title: 'a' });
      await repo.deleteDoc('session-s-404');
      await repo.upsertDocMeta('session-s-del', { title: 'b' });
      await repo.deleteDoc('session-s-del');
      const flock = repo.getMeta();
      const delTime = flock.getEntry(['e', 'session-s-del'])!.clock.physicalTime;
      const gcNow = delTime + 10 * DAY_MS;
      tokenIatSec = Math.floor(gcNow / 1000);
      flock.set([...SESSION_GC_ENABLED_AT_KEY], { v: 1, at: delTime - DAY_MS }, delTime - DAY_MS);
      flock.commit();

      const storage = makeMemoryStorage({
        [DEVELOPER_MODE_STORAGE_KEY]: 'true',
        [SESSION_STREAM_GC_WORKSPACES_STORAGE_KEY]: JSON.stringify([workspaceId]),
      });
      let postDeleteCount = 0;
      let requestsAfterAbort = 0;
      let aborted = false;

      const gc = createWorkspaceSessionStreamGc({
        workspaceId,
        convexSiteUrl: '',
        flock,
        isCloudMetaSynced: () => true,
        syncCloudMeta: async () => true,
        isEncryptedWorkspace: () => true,
        getWorkspaceRole: () => null,
        getBearerCredential: () => null,
        fetchEncryptedGcToken: access.e2ee.contentStreamGcToken,
        getExpectedEncryptedBucketId: () => 'lody-ec',
        getEncryptedRole: () => access.e2ee.memberRole.get(),
        isEncryptedReady: () => access.e2ee.isMetaGcReady(),
        hasActiveLocalSession: () => false,
        storage,
        now: () => gcNow,
        random: () => 0,
        sleep: async () => {},
        scanIntervalMs: 60_000,
        fetchImpl: async (input, init) => {
          if (aborted) requestsAfterAbort += 1;
          const method = (init?.method ?? 'GET').toUpperCase();
          if (method === 'HEAD') {
            if (input.endsWith(encodeURIComponent(`${workspaceId}:s:s-del`))) {
              return new Response(null, {
                status: 200,
                headers: { 'Stream-Next-Offset': '00000000000000000007' },
              });
            }
            return new Response(null, { status: 404 });
          }
          if (method === 'POST' && input.includes('/streams/delete')) {
            postDeleteCount += 1;
            aborted = true;
            // Triggers onAbort -> gc.dispose() while delete request is in flight!
            void access.close();
            return new Response(
              JSON.stringify({ deleted: ['s:s-del'], conflicts: [], notFound: [] }),
              { status: 200 }
            );
          }
          throw new Error(`Unexpected ${method} ${input}`);
        },
      });
      const unsubAbort = access.e2ee.onAbort(() => {
        gc.dispose();
      });

      vi.useFakeTimers();
      try {
        gc.notifyMetaSynced();
        await vi.advanceTimersByTimeAsync(0);
      } finally {
        unsubAbort();
        gc.dispose();
        vi.useRealTimers();
      }

      expect(postDeleteCount).toBe(1);
      expect(requestsAfterAbort).toBe(0);
      expect(flock.getEntry([...getSessionGcCleanedKey('s-404')])).toBeUndefined();
      expect(flock.getEntry([...getSessionGcCleanedKey('s-del')])).toBeUndefined();
    } finally {
      await access.close();
      await repo.destroy();
    }
  });

  it('recovers automatically on the scheduler next run after a failed metadata open once the key arrives, without restart or manual completeMetaSync', async () => {
    const { createRuntimeSessionStreamGcMetaHooks } = await import(
      '@/providers/session-stream-gc-wiring'
    );
    const { createWorkspaceStreamsTransport } = await import(
      '@/providers/workspace-streams-transport'
    );
    const { createE2eeContent } = await import('@/providers/desktop-e2ee-content');
    const { createWorkspaceRepoStorage } = await import('@/providers/workspace-repo-storage');
    const { InMemoryRemoteCursorStore } = await import('@loro-dev/streams-crdt');
    const { SESSION_GC_TEMPORARY_SKIP_BACKOFF_BASE_MS } = await import(
      '@lody/shared/session-stream-gc'
    );

    const workspaceId = 'ws_enc_auto_recover' as import('@lody/shared').WorkspaceId;
    const genesisHash = 'e'.repeat(64);
    const streamsBaseUrl = 'https://streams.auto-recover.invalid';

    const batches: Uint8Array[] = [];
    const offsetStr = (n: number) => String(n).padStart(20, '0');
    const totalBytes = () => batches.reduce((acc, b) => acc + b.byteLength, 0);
    const concat = (parts: Uint8Array[]) => {
      const out = new Uint8Array(parts.reduce((acc, b) => acc + b.byteLength, 0));
      let pos = 0;
      for (const p of parts) {
        out.set(p, pos);
        pos += p.byteLength;
      }
      return out;
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'PUT') {
        return new Response(null, {
          status: 201,
          headers: { 'Stream-Next-Offset': offsetStr(totalBytes()) },
        });
      }
      if (method === 'POST') {
        const body = new Uint8Array(await new Response(init?.body).arrayBuffer());
        batches.push(body);
        const hdrs = new Headers(init?.headers);
        return new Response(null, {
          status: 200,
          headers: {
            'Stream-Next-Offset': offsetStr(totalBytes()),
            'Stream-Up-To-Date': 'true',
            'Producer-Epoch': hdrs.get('Producer-Epoch') ?? '0',
            'Producer-Seq': hdrs.get('Producer-Seq') ?? '0',
          },
        });
      }
      if (method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: {
            'Stream-Next-Offset': offsetStr(totalBytes()),
            'Stream-Snapshot-Offset': '-1',
            'Content-Type': 'application/octet-stream',
          },
        });
      }
      if (url.pathname.endsWith('/bootstrap')) {
        return new Response(
          new Blob([
            '--cp\r\nContent-Type: application/octet-stream\r\n\r\n',
            new Uint8Array(0),
            '\r\n--cp--\r\n',
          ]),
          {
            status: 200,
            headers: {
              'Content-Type': 'multipart/mixed; boundary=cp',
              'Stream-Snapshot-Offset': '-1',
              'Stream-Next-Offset': '-1',
              'Stream-Up-To-Date': String(totalBytes() === 0),
            },
          }
        );
      }
      const rawOffset = url.searchParams.get('offset');
      const reqOffset = rawOffset === null || rawOffset === '-1' ? 0 : Number(rawOffset);
      const all = concat(batches);
      const slice = Number.isFinite(reqOffset) && reqOffset >= 0 ? all.slice(reqOffset) : all;
      return new Response(slice, {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Stream-Next-Offset': offsetStr(all.byteLength),
          'Stream-Up-To-Date': 'true',
        },
      });
    }) as typeof globalThis.fetch;

    const readerKeys = new Set([1]);
    const readerEpoch = { value: 1 };
    const writerEpoch = { value: 1 };
    let tokenIatSec = Math.floor(Date.now() / 1000);

    const makeRuntime = (keys: Set<number>, ep: { value: number }) =>
      ({
        open: async () => {
          throw new Error('unused');
        },
        close: async () => {},
        status: async () => ({
          workspaceId,
          genesisHash,
          epoch: ep.value,
          rotationRequired: false,
          hasCurrentKey: keys.has(ep.value),
          memberRole: 'owner' as const,
        }),
        refresh: async () => ({
          workspaceId,
          genesisHash,
          epoch: ep.value,
          rotationRequired: false,
          hasCurrentKey: keys.has(ep.value),
          memberRole: 'owner' as const,
        }),
        contentStreamsToken: async () => ({
          token: 'enc-token',
          bucketId: 'lody-ec',
          gatewayBaseUrl: streamsBaseUrl,
          expiresIn: 300,
          expiresAt: Date.now() + 300_000,
        }),
        contentStreamGcToken: async () => ({
          token: makeTestJwt(tokenIatSec),
          bucketId: 'lody-ec',
          gatewayBaseUrl: 'https://streams.gc-auto.invalid',
          expiresIn: 300,
          expiresAt: tokenIatSec * 1000 + 300_000,
        }),
        seal: async (_ws: string, req: { epoch: number; plaintext: Uint8Array }) => {
          const sealed = new Uint8Array(1 + req.plaintext.byteLength);
          sealed[0] = req.epoch;
          sealed.set(req.plaintext, 1);
          return { header: new Uint8Array([3]), sealed };
        },
        openContent: async (_ws: string, req: { sealed: Uint8Array }) => {
          const epoch = req.sealed[0]!;
          if (!keys.has(epoch)) {
            throw new Error('e2ee_key-pending');
          }
          return req.sealed.slice(1);
        },
      }) as unknown as import('@lody/platform').E2eeWorkspaceRuntime;

    const writerRepo = await LoroRepo.create({
      storageAdapter: createWorkspaceRepoStorage(`gc-auto-writer-${Date.now()}`),
      metaDebounceCommitMs: 0,
    });
    const readerRepo = await LoroRepo.create({
      storageAdapter: createWorkspaceRepoStorage(`gc-auto-reader-${Date.now()}`),
      metaDebounceCommitMs: 0,
    });
    const writerAccess = createE2eeContent({
      runtime: makeRuntime(new Set([1, 2]), writerEpoch),
      workspaceId,
      genesisHash,
      epoch: 1,
      authToken: () => 'jwt',
    });
    const readerAccess = createE2eeContent({
      runtime: makeRuntime(readerKeys, readerEpoch),
      workspaceId,
      genesisHash,
      epoch: 1,
      authToken: () => 'jwt',
    });
    readerAccess.updateStatus({
      epoch: 1,
      rotationRequired: false,
      hasCurrentKey: true,
      memberRole: 'owner',
    });
    // Populate bucketId on readerAccess via its real content token provider
    const bootstrapToken = readerAccess.e2ee.createTokenProvider(new AbortController().signal);
    await bootstrapToken.getToken();
    await bootstrapToken.close();

    const writerTransport = createWorkspaceStreamsTransport({
      repo: writerRepo,
      workspaceId,
      documentRemoteCursorStore: new InMemoryRemoteCursorStore(),
      auth: async () => 'enc-token',
      streamsBaseUrl,
      shardHostSuffix: undefined,
      content: writerAccess.content,
      bucketId: 'lody-ec',
    });
    const readerTransport = createWorkspaceStreamsTransport({
      repo: readerRepo,
      workspaceId,
      documentRemoteCursorStore: new InMemoryRemoteCursorStore(),
      auth: async () => 'enc-token',
      streamsBaseUrl,
      shardHostSuffix: undefined,
      content: readerAccess.content,
      bucketId: 'lody-ec',
    });

    try {
      // Epoch 1: delete two sessions
      await writerRepo.upsertDocMeta('session-restored-in-e2', { title: 'r' });
      await writerRepo.deleteDoc('session-restored-in-e2');
      await writerRepo.upsertDocMeta('session-deleted-clean', { title: 'd' });
      await writerRepo.deleteDoc('session-deleted-clean');
      const delTime = writerRepo.getMeta().getEntry(['e', 'session-deleted-clean'])!.clock.physicalTime;
      writerRepo
        .getMeta()
        .set([...SESSION_GC_ENABLED_AT_KEY], { v: 1, at: delTime - DAY_MS }, delTime - DAY_MS);
      writerRepo.getMeta().commit();
      expect((await writerTransport.syncMeta(writerRepo.getMeta())).ok).toBe(true);
      expect((await readerTransport.syncMeta(readerRepo.getMeta())).ok).toBe(true);

      // Epoch 2: writer restores session-restored-in-e2; reader triggers one failed metadata open
      writerEpoch.value = 2;
      writerAccess.updateStatus({ epoch: 2, rotationRequired: false, hasCurrentKey: true });
      await writerAccess.transition({
        install: async () => ({ epoch: 2, rotationRequired: false, hasCurrentKey: true }),
      });
      writerRepo.getMeta().set(['e', 'session-restored-in-e2'], true, delTime + 1_000);
      writerRepo.getMeta().commit();
      expect((await writerTransport.syncMeta(writerRepo.getMeta())).ok).toBe(true);

      // Simulate one failed metadata open during key rotation (reader doesn't have epoch 2 key yet)
      expect((await readerTransport.syncMeta(readerRepo.getMeta(), { timeoutMs: 2_000 })).ok).toBe(
        false
      );
      expect(readerAccess.e2ee.isMetaGcReady()).toBe(false);

      // Now key arrives and normal transition completes — WITHOUT calling completeMetaSync!
      readerKeys.add(2);
      readerEpoch.value = 2;
      readerAccess.updateStatus({
        epoch: 2,
        rotationRequired: false,
        hasCurrentKey: true,
        memberRole: 'owner',
      });
      await readerAccess.transition({
        install: async () => ({ epoch: 2, rotationRequired: false, hasCurrentKey: true }),
      });
      // Still not ready before a fresh syncMeta succeeds!
      expect(readerAccess.e2ee.isMetaGcReady()).toBe(false);

      // Wire the EXACT production meta hooks & scheduler
      const runNow = delTime + 10 * DAY_MS;
      tokenIatSec = Math.floor(runNow / 1000);
      const deletedIds: string[] = [];
      let syncMetaCalls = 0;

      const gcMetaHooks = createRuntimeSessionStreamGcMetaHooks({
        protectedContent: true,
        isDisposed: () => false,
        isCloudPlaneEnabled: () => true,
        isExternalMetadataMode: () => false,
        isMetaRemoteCursorBypassActive: () => false,
        isTrackerSynced: () => true,
        syncTransportMeta: async (signal) => {
          syncMetaCalls += 1;
          return await readerTransport.syncMeta(readerRepo.getMeta(), {
            signal,
            timeoutMs: 2_000,
          });
        },
        e2ee: readerAccess.e2ee,
      });

      const storage = makeMemoryStorage({
        [DEVELOPER_MODE_STORAGE_KEY]: 'true',
        [SESSION_STREAM_GC_WORKSPACES_STORAGE_KEY]: JSON.stringify([workspaceId]),
      });

      const gc = createWorkspaceSessionStreamGc({
        workspaceId,
        convexSiteUrl: '',
        flock: readerRepo.getMeta(),
        syncCloudMeta: gcMetaHooks.syncCloudMeta,
        isCloudMetaSynced: gcMetaHooks.isCloudMetaSynced,
        isEncryptedWorkspace: () => true,
        getWorkspaceRole: () => null,
        getBearerCredential: () => null,
        fetchEncryptedGcToken: readerAccess.e2ee.contentStreamGcToken,
        getExpectedEncryptedBucketId: () => readerAccess.e2ee.bucketId(),
        getEncryptedRole: () => readerAccess.e2ee.memberRole.get(),
        isEncryptedReady: gcMetaHooks.isEncryptedGcReady,
        canAttemptEncryptedMetaRecovery: gcMetaHooks.canAttemptEncryptedMetaRecovery,
        hasActiveLocalSession: () => false,
        storage,
        now: () => runNow,
        random: () => 0,
        sleep: async () => {},
        scanIntervalMs: 60_000,
        fetchImpl: async (input, init) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          if (method === 'HEAD') {
            return new Response(null, {
              status: 200,
              headers: { 'Stream-Next-Offset': '00000000000000000003' },
            });
          }
          if (method === 'POST' && input.includes('/streams/delete')) {
            const body = JSON.parse(String(init?.body)) as {
              items: Array<{ localStreamId: string }>;
            };
            for (const item of body.items) deletedIds.push(item.localStreamId);
            return new Response(
              JSON.stringify({
                deleted: body.items.map((i) => i.localStreamId),
                conflicts: [],
                notFound: [],
              }),
              { status: 200 }
            );
          }
          throw new Error(`Unexpected ${method} ${input}`);
        },
      });

      vi.useFakeTimers();
      try {
        gc.notifyMetaSynced();
        await vi.advanceTimersByTimeAsync(0);
        // Even if one backoff cycle is needed, advancing past temporary skip backoff must recover cleanly
        await vi.advanceTimersByTimeAsync(SESSION_GC_TEMPORARY_SKIP_BACKOFF_BASE_MS);
      } finally {
        gc.dispose();
        vi.useRealTimers();
      }

      expect(syncMetaCalls).toBeGreaterThanOrEqual(1);
      expect(readerAccess.e2ee.isMetaGcReady()).toBe(true);
      expect(deletedIds.some((id) => id.includes('restored-in-e2'))).toBe(false);
      expect(deletedIds.some((id) => id.includes('deleted-clean'))).toBe(true);
      expect(
        readerRepo.getMeta().getEntry([...getSessionGcCleanedKey('deleted-clean')])?.data
      ).toBeDefined();

      // Point 5: A plain abort/timeout of syncMeta does not leave a failure needing more than the next single successful sync
      const abortedController = new AbortController();
      abortedController.abort(new Error('sync_timeout'));
      expect(await gcMetaHooks.syncCloudMeta(abortedController.signal)).toBe(false);
      expect(await gcMetaHooks.syncCloudMeta()).toBe(true);
      expect(readerAccess.e2ee.isMetaGcReady()).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
      await Promise.allSettled([
        writerTransport.close(),
        readerTransport.close(),
        writerAccess.close(),
        readerAccess.close(),
        writerRepo.destroy(),
        readerRepo.destroy(),
      ]);
    }
  }, 15_000);
});
