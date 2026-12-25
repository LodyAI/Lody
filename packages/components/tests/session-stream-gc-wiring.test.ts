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
});
