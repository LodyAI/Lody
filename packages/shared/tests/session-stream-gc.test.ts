import { describe, expect, it, vi } from 'vitest';
import { LoroRepo } from 'loro-repo';
import { isLoroRepoDocDeleted } from '../src/repo-doc-meta';
import {
  buildLoroStreamsGcTokenEndpoint,
  buildSessionGcDeleteRequest,
  buildSessionGcHeadUrl,
  buildSessionGcLocalStreamIds,
  createFlockMetaGcStore,
  createSessionStreamGcRunner,
  createSessionStreamGcScheduler,
  getSessionGcCleanedKey,
  isEligibleSessionStreamGcRole,
  isSessionStreamGcEnabledForWorkspace,
  parseSessionStreamGcWorkspaceAllowlist,
  SESSION_GC_ENABLED_AT_KEY,
  SESSION_GC_NOT_ENABLED_BACKOFF_MS,
  SESSION_GC_RETENTION_MS,
  SESSION_GC_STREAM_KINDS,
  SessionStreamGcSafetyError,
  validateSessionGcLocalStreamId,
  type SessionGcClock,
  type SessionGcEntryInfo,
  type SessionStreamGcMetaStore,
} from '../src/session-stream-gc';

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_TIME = Date.UTC(2026, 5, 1, 0, 0, 0);
const WORKSPACE_ID = 'ws_test_123';
const CONVEX_SITE_URL = 'https://convex.example.test';
const GATEWAY_BASE_URL = 'https://streams.example.test';

function makeTestJwt(iatSec: number, id: string): string {
  const b64url = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  return `${b64url({ alg: 'HS512', typ: 'JWT' })}.${b64url({ iat: iatSec, jti: id })}.sig`;
}

class FakeFlockMetaStore implements SessionStreamGcMetaStore {
  synced = true;
  failReads = false;
  failWriteKey: string | null = null;
  syncCloudMetaCalls = 0;
  onSyncCloudMeta?: () => boolean | Promise<boolean>;
  readonly entries = new Map<string, { key: string[]; data: unknown; clock: SessionGcClock }>();
  readonly writtenKeys: string[][] = [];
  private logicalCounter = 0;

  setRow(
    key: readonly string[],
    data: unknown,
    clock?: Partial<SessionGcClock>
  ): SessionGcClock {
    this.logicalCounter += 1;
    const fullClock: SessionGcClock = {
      physicalTime: clock?.physicalTime ?? BASE_TIME,
      logicalCounter: clock?.logicalCounter ?? this.logicalCounter,
      peerId: clock?.peerId ?? 'peer-1',
    };
    this.entries.set(JSON.stringify(key), {
      key: [...key],
      data,
      clock: fullClock,
    });
    return fullClock;
  }

  isCloudMetaSynced(): boolean {
    return this.synced;
  }

  async syncCloudMeta(): Promise<boolean> {
    this.syncCloudMetaCalls += 1;
    if (this.onSyncCloudMeta) {
      return await this.onSyncCloudMeta();
    }
    return this.synced;
  }

  scan(options: { prefix: string[] }) {
    if (this.failReads) throw new Error('meta scan failed');
    const out: Array<{ key: readonly string[]; value: unknown }> = [];
    for (const entry of this.entries.values()) {
      if (
        options.prefix.length <= entry.key.length &&
        options.prefix.every((part, idx) => entry.key[idx] === part)
      ) {
        out.push({ key: entry.key, value: entry.data });
      }
    }
    return out;
  }

  getEntry(key: readonly string[]): SessionGcEntryInfo | undefined {
    if (this.failReads) throw new Error('meta getEntry failed');
    const found = this.entries.get(JSON.stringify(key));
    if (!found) return undefined;
    return { data: found.data, clock: found.clock };
  }

  set(key: readonly string[], value: unknown, nowMs?: number): void {
    const serialized = JSON.stringify(key);
    if (this.failWriteKey && serialized === this.failWriteKey) {
      throw new Error('simulated crash before cleaned record write');
    }
    this.writtenKeys.push([...key]);
    this.setRow(key, value, { physicalTime: nowMs ?? BASE_TIME, peerId: 'gc-peer' });
  }

  commit(): void {}
}

type FakeStreamState = {
  offset: string;
  bytes: number;
};

function createFakeServer(options?: {
  tokenStatus?: number;
  tokenBody?: unknown;
  tokenExpiresIn?: number;
  tokenIatSec?: number | (() => number) | null;
  shardHostSuffix?: string | null;
  streams?: Record<string, FakeStreamState>;
  conflictStreams?: Set<string>;
  omitFromDeleteResponse?: Set<string>;
  deleteStatus?: number;
  deleteBody?: unknown;
  headStatusByStream?: Map<string, number>;
  failFirstHeadWith401?: boolean;
}) {
  const streams = new Map<string, FakeStreamState>(Object.entries(options?.streams ?? {}));
  const conflictStreams = options?.conflictStreams ?? new Set<string>();
  const omitFromDeleteResponse = options?.omitFromDeleteResponse ?? new Set<string>();
  const headStatusByStream = options?.headStatusByStream ?? new Map<string, number>();

  let tokenCalls = 0;
  let headCalls = 0;
  let deleteCalls = 0;
  const rejectedTokensSeen: Array<string | undefined> = [];
  const headUrlsSeen: string[] = [];
  const deleteUrlsSeen: string[] = [];
  const deleteBodies: Array<{ items: Array<{ localStreamId: string; expectedNextOffset: string }> }> =
    [];
  const validTokens = new Set<string>();
  let forced401Remaining = options?.failFirstHeadWith401 ? 1 : 0;

  const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (input === `${CONVEX_SITE_URL}/api/loro-streams/stream-gc-token` && method === 'POST') {
      tokenCalls += 1;
      const body = init?.body ? (JSON.parse(String(init.body)) as { rejectedToken?: string }) : {};
      rejectedTokensSeen.push(body.rejectedToken);
      if (options?.tokenStatus && options.tokenStatus !== 200) {
        return new Response(JSON.stringify(options.tokenBody ?? { error: 'failed' }), {
          status: options.tokenStatus,
          headers: { 'content-type': 'application/json' },
        });
      }
      const iat =
        options?.tokenIatSec === null
          ? null
          : typeof options?.tokenIatSec === 'function'
            ? options.tokenIatSec()
            : (options?.tokenIatSec ?? Math.floor((BASE_TIME + 30 * DAY_MS) / 1000));
      const mintedToken =
        iat === null ? `gc-token-no-iat-${tokenCalls}` : makeTestJwt(iat, `gc-token-${tokenCalls}`);
      validTokens.add(mintedToken);
      return new Response(
        JSON.stringify({
          token: mintedToken,
          expiresIn: options?.tokenExpiresIn ?? 300,
          gatewayBaseUrl: GATEWAY_BASE_URL,
          ...(options?.shardHostSuffix === null
            ? {}
            : { shardHostSuffix: options?.shardHostSuffix ?? undefined }),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (method === 'HEAD' && input.includes('/ds/lody/')) {
      headCalls += 1;
      headUrlsSeen.push(input);
      const auth = new Headers(init?.headers).get('authorization');
      if (forced401Remaining > 0) {
        forced401Remaining -= 1;
        return new Response(null, { status: 401 });
      }
      const bearer = auth?.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
      if (!validTokens.has(bearer)) {
        return new Response(null, { status: 401 });
      }
      const encodedStreamId = input.split('/ds/lody/')[1]!;
      const fullStreamId = decodeURIComponent(encodedStreamId);
      const localStreamId = fullStreamId.startsWith(`${WORKSPACE_ID}:`)
        ? fullStreamId.slice(`${WORKSPACE_ID}:`.length)
        : fullStreamId;
      const forcedStatus = headStatusByStream.get(localStreamId);
      if (forcedStatus !== undefined) {
        return new Response(null, { status: forcedStatus });
      }
      const stream = streams.get(localStreamId);
      if (!stream) {
        return new Response(null, { status: 404 });
      }
      return new Response(null, {
        status: 200,
        headers: { 'Stream-Next-Offset': stream.offset },
      });
    }

    if (method === 'POST' && input.endsWith(`/ds/lody/spaces/${WORKSPACE_ID}/streams/delete`)) {
      deleteCalls += 1;
      deleteUrlsSeen.push(input);
      const auth = new Headers(init?.headers).get('authorization');
      const bearer = auth?.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
      if (!validTokens.has(bearer)) {
        return new Response(null, { status: 401 });
      }
      if (options?.deleteStatus && options.deleteStatus !== 200) {
        return new Response(JSON.stringify(options.deleteBody ?? { error: 'delete_error' }), {
          status: options.deleteStatus,
          headers: { 'content-type': 'application/json' },
        });
      }
      const payload = JSON.parse(String(init?.body)) as {
        items: Array<{ localStreamId: string; expectedNextOffset: string }>;
      };
      deleteBodies.push(payload);
      const deleted: string[] = [];
      const conflicts: Array<{ localStreamId: string; currentNextOffset: string }> = [];
      const notFound: string[] = [];
      let freedBytes = 0;

      for (const item of payload.items) {
        if (omitFromDeleteResponse.has(item.localStreamId)) {
          continue;
        }
        const stream = streams.get(item.localStreamId);
        if (!stream) {
          notFound.push(item.localStreamId);
          continue;
        }
        if (conflictStreams.has(item.localStreamId) || stream.offset !== item.expectedNextOffset) {
          conflicts.push({
            localStreamId: item.localStreamId,
            currentNextOffset: '99999999999999999999',
          });
          continue;
        }
        streams.delete(item.localStreamId);
        deleted.push(item.localStreamId);
        freedBytes += stream.bytes;
      }

      return new Response(JSON.stringify({ deleted, conflicts, notFound, freedBytes }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    throw new Error(`Unexpected HTTP request: ${method} ${input}`);
  };

  return {
    fetchImpl,
    streams,
    getCounts: () => ({ tokenCalls, headCalls, deleteCalls }),
    rejectedTokensSeen,
    headUrlsSeen,
    deleteUrlsSeen,
    deleteBodies,
  };
}

describe('session-stream-gc safety boundary', () => {
  it('exposes only the verified conversation stream kinds allowlist (s, sh, fi, fis, pc)', () => {
    expect(SESSION_GC_STREAM_KINDS).toEqual(['s', 'sh', 'fi', 'fis', 'pc']);
    expect(buildSessionGcLocalStreamIds(WORKSPACE_ID, 'sess-1')).toEqual([
      's:sess-1',
      'sh:sess-1',
      'fi:sess-1',
      'fis:sess-1',
      'pc:sess-1',
    ]);
  });

  it('builds token endpoint cleanly', () => {
    expect(buildLoroStreamsGcTokenEndpoint('https://site.example.test///')).toBe(
      'https://site.example.test/api/loro-streams/stream-gc-token'
    );
  });

  it('rejects every non-conversation stream, other workspace, and malformed id in request builder', () => {
    const forbiddenLocalStreamIds = [
      'meta',
      `${WORKSPACE_ID}:meta`,
      'wf:workspace',
      'mf:machine-1',
      'sch:sched-1',
      'ti',
      'tk:task-1',
      'td:user-1:2026-06-01',
      'shortcut-index',
      'shortcut:body-1',
      'dn',
      'ledger:abc123',
      'settings',
      'settings:ws',
      'sc:sess-1',
      'cs:sess-1',
      'other-ws:s:sess-1',
      `${WORKSPACE_ID}:s:sess-1`,
      's:',
      ':sess-1',
      '',
      '   ',
      's:../meta',
      's:sess/1',
      's:sess:extra',
      's:sess with space',
      's:sess\0null',
      `s:${'a'.repeat(520)}`,
    ];

    for (const badId of forbiddenLocalStreamIds) {
      expect(() => validateSessionGcLocalStreamId(WORKSPACE_ID, badId)).toThrow(
        SessionStreamGcSafetyError
      );
      expect(() =>
        buildSessionGcDeleteRequest({
          workspaceId: WORKSPACE_ID,
          bucketId: 'lody',
          gatewayBaseUrl: GATEWAY_BASE_URL,
          items: [{ localStreamId: badId, expectedNextOffset: '00000000000000000001' }],
        })
      ).toThrow(SessionStreamGcSafetyError);
      expect(() =>
        buildSessionGcHeadUrl({
          workspaceId: WORKSPACE_ID,
          bucketId: 'lody',
          gatewayBaseUrl: GATEWAY_BASE_URL,
          localStreamId: badId,
        })
      ).toThrow(SessionStreamGcSafetyError);
    }

    // Reject malformed workspaceIds and sessionIds in stream builder
    for (const badWs of ['', '_bad', 'ws:1', 'ws/1', '../ws', 'ws 1']) {
      expect(() => buildSessionGcLocalStreamIds(badWs, 'sess-1')).toThrow(
        SessionStreamGcSafetyError
      );
    }
    for (const badSid of ['', 'a:b', 'a/b', '../a', 'a b', 'a\0b']) {
      expect(() => buildSessionGcLocalStreamIds(WORKSPACE_ID, badSid)).toThrow(
        SessionStreamGcSafetyError
      );
    }

    // Reject empty batch, >500 batch, and invalid expectedNextOffset
    expect(() =>
      buildSessionGcDeleteRequest({
        workspaceId: WORKSPACE_ID,
        bucketId: 'lody',
        gatewayBaseUrl: GATEWAY_BASE_URL,
        items: [],
      })
    ).toThrow(SessionStreamGcSafetyError);

    expect(() =>
      buildSessionGcDeleteRequest({
        workspaceId: WORKSPACE_ID,
        bucketId: 'lody',
        gatewayBaseUrl: GATEWAY_BASE_URL,
        items: Array.from({ length: 501 }, (_, i) => ({
          localStreamId: `s:sess-${i}`,
          expectedNextOffset: '00000000000000000001',
        })),
      })
    ).toThrow(SessionStreamGcSafetyError);

    expect(() =>
      buildSessionGcDeleteRequest({
        workspaceId: WORKSPACE_ID,
        bucketId: 'lody',
        gatewayBaseUrl: GATEWAY_BASE_URL,
        items: [{ localStreamId: 's:sess-1', expectedNextOffset: '' }],
      })
    ).toThrow(SessionStreamGcSafetyError);
  });

  it('enforces feature gate off by default and per-workspace opt-in', () => {
    expect(parseSessionStreamGcWorkspaceAllowlist(undefined).size).toBe(0);
    expect(parseSessionStreamGcWorkspaceAllowlist('*').size).toBe(0);
    expect(
      isSessionStreamGcEnabledForWorkspace({
        workspaceId: WORKSPACE_ID,
        developerModeEnabled: false,
        allowlistRaw: JSON.stringify([WORKSPACE_ID]),
      })
    ).toBe(false);
    expect(
      isSessionStreamGcEnabledForWorkspace({
        workspaceId: WORKSPACE_ID,
        developerModeEnabled: true,
        allowlistRaw: JSON.stringify(['other_ws']),
      })
    ).toBe(false);
    expect(
      isSessionStreamGcEnabledForWorkspace({
        workspaceId: WORKSPACE_ID,
        developerModeEnabled: true,
        allowlistRaw: JSON.stringify([WORKSPACE_ID]),
      })
    ).toBe(true);
    expect(
      isSessionStreamGcEnabledForWorkspace({
        workspaceId: WORKSPACE_ID,
        developerModeEnabled: false,
        envAllowlistRaw: `${WORKSPACE_ID},ws_other`,
      })
    ).toBe(true);

    expect(isEligibleSessionStreamGcRole('owner')).toBe(true);
    expect(isEligibleSessionStreamGcRole('admin')).toBe(true);
    expect(isEligibleSessionStreamGcRole('member,owner')).toBe(true);
    expect(isEligibleSessionStreamGcRole('member')).toBe(false);
    expect(isEligibleSessionStreamGcRole('guest')).toBe(false);
    expect(isEligibleSessionStreamGcRole(null)).toBe(false);
    expect(isEligibleSessionStreamGcRole(undefined)).toBe(false);
  });
});

describe('session-stream-gc runner behavior', () => {
  it('makes zero network requests when feature is off, encrypted, non-admin, or meta unsynced', async () => {
    const meta = new FakeFlockMetaStore();
    meta.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME - 30 * DAY_MS });
    meta.setRow(['e', 'session-s1'], false, { physicalTime: BASE_TIME - 10 * DAY_MS });
    const server = createFakeServer({
      streams: { 's:s1': { offset: '00000000000000000010', bytes: 100 } },
    });

    const cases = [
      { enabled: false, encrypted: false, role: 'owner', synced: true, expected: 'disabled' },
      {
        enabled: true,
        encrypted: true,
        role: 'owner',
        synced: true,
        expected: 'encrypted_unsupported',
      },
      {
        enabled: true,
        encrypted: false,
        role: 'member',
        synced: true,
        expected: 'insufficient_role',
      },
      {
        enabled: true,
        encrypted: false,
        role: null,
        synced: true,
        expected: 'role_unknown',
      },
      {
        enabled: true,
        encrypted: false,
        role: 'owner',
        synced: false,
        expected: 'meta_not_synced',
      },
    ] as const;

    for (const c of cases) {
      meta.synced = c.synced;
      const runner = createSessionStreamGcRunner({
        workspaceId: WORKSPACE_ID,
        convexSiteUrl: CONVEX_SITE_URL,
        meta,
        isEnabled: () => c.enabled,
        isEncryptedWorkspace: () => c.encrypted,
        getWorkspaceRole: () => c.role,
        getBearerCredential: () => 'user-jwt',
        fetchImpl: server.fetchImpl,
        now: () => BASE_TIME,
        random: () => 0.5,
        sleep: async () => {},
      });
      const result = await runner.runOnce();
      expect(result.status).toBe('skipped');
      expect(result.reason).toBe(c.expected);
    }

    expect(server.getCounts()).toEqual({ tokenCalls: 0, headCalls: 0, deleteCalls: 0 });
    expect(meta.writtenKeys).toEqual([]);
  });

  it('stores enabledAt once on first run and makes pre-existing deletions wait 7 days from enabledAt', async () => {
    let nowMs = BASE_TIME;
    const meta = new FakeFlockMetaStore();
    // Deleted 30 days BEFORE GC was first enabled
    meta.setRow(['e', 'session-old'], false, { physicalTime: BASE_TIME - 30 * DAY_MS });
    const server = createFakeServer({
      streams: { 's:old': { offset: '00000000000000000005', bytes: 256 } },
      tokenIatSec: () => Math.floor(nowMs / 1000),
    });

    const runner = createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'user-jwt',
      fetchImpl: server.fetchImpl,
      now: () => nowMs,
      random: () => 0,
      sleep: async () => {},
    });

    // Day 0: confirms fresh cloud sync, fetches token for server iat, initializes enabledAt (0 HEAD/delete)
    const r0 = await runner.runOnce();
    expect(r0.status).toBe('skipped');
    expect(r0.reason).toBe('initialized_enabled_at');
    expect(meta.getEntry(SESSION_GC_ENABLED_AT_KEY)?.data).toEqual({ v: 1, at: BASE_TIME });
    expect(server.getCounts()).toEqual({ tokenCalls: 1, headCalls: 0, deleteCalls: 0 });

    // Day 6: still within 7 days of enabledAt → zero additional requests, enabledAt NOT overwritten
    nowMs = BASE_TIME + 6 * DAY_MS;
    const r6 = await runner.runOnce();
    expect(r6.status).toBe('noop');
    expect(meta.getEntry(SESSION_GC_ENABLED_AT_KEY)?.data).toEqual({ v: 1, at: BASE_TIME });
    expect(server.getCounts()).toEqual({ tokenCalls: 1, headCalls: 0, deleteCalls: 0 });

    // Day 7: now eligible → cleans the stream and records cleaned mark
    nowMs = BASE_TIME + SESSION_GC_RETENTION_MS;
    const r7 = await runner.runOnce();
    expect(r7.status).toBe('completed');
    expect(r7.cleanedSessions).toBe(1);
    expect(r7.deletedStreams).toBe(1);
    expect(r7.freedBytes).toBe(256);
    expect(server.streams.size).toBe(0);
    expect(meta.getEntry(getSessionGcCleanedKey('old'))?.data).toMatchObject({
      v: 1,
      markClock: meta.getEntry(['e', 'session-old'])?.clock,
    });
  });

  it('acts only on explicit false, ignores future marks and non-session docs, and makes zero requests when nothing eligible', async () => {
    const meta = new FakeFlockMetaStore();
    meta.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME - 30 * DAY_MS });
    meta.setRow(['e', 'session-alive'], true, { physicalTime: BASE_TIME - 20 * DAY_MS });
    meta.setRow(['e', 'session-null'], null, { physicalTime: BASE_TIME - 20 * DAY_MS });
    meta.setRow(['e', 'session-str'], 'false', { physicalTime: BASE_TIME - 20 * DAY_MS });
    meta.setRow(['e', 'session-future'], false, { physicalTime: BASE_TIME + 2 * DAY_MS });
    meta.setRow(['e', 'session-recent'], false, { physicalTime: BASE_TIME - 3 * DAY_MS });
    meta.setRow(['e', 'machine-m1'], false, { physicalTime: BASE_TIME - 20 * DAY_MS });
    meta.setRow(['e', 'session-comment-c1'], false, { physicalTime: BASE_TIME - 20 * DAY_MS });

    const server = createFakeServer();
    const runner = createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'admin',
      getBearerCredential: () => 'user-jwt',
      fetchImpl: server.fetchImpl,
      now: () => BASE_TIME,
      random: () => 0.2,
      sleep: async () => {},
    });

    const result = await runner.runOnce();
    expect(result.status).toBe('noop');
    expect(server.getCounts()).toEqual({ tokenCalls: 0, headCalls: 0, deleteCalls: 0 });
  });

  it('skips session restored during the random jitter wait with zero HTTP requests', async () => {
    const meta = new FakeFlockMetaStore();
    meta.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME - 30 * DAY_MS });
    meta.setRow(['e', 'session-s1'], false, { physicalTime: BASE_TIME - 10 * DAY_MS });
    const server = createFakeServer({
      streams: { 's:s1': { offset: '00000000000000000001', bytes: 64 } },
    });

    const runner = createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'user-jwt',
      fetchImpl: server.fetchImpl,
      now: () => BASE_TIME,
      random: () => 0.5,
      sleep: async () => {
        // Restored while waiting!
        meta.setRow(['e', 'session-s1'], true, { physicalTime: BASE_TIME + 1000 });
      },
    });

    const result = await runner.runOnce();
    expect(result.status).toBe('noop');
    expect(result.reason).toBe('no_candidates_after_wait');
    expect(server.getCounts()).toEqual({ tokenCalls: 0, headCalls: 0, deleteCalls: 0 });
    expect(server.streams.has('s:s1')).toBe(true);
  });

  it('cleans again when a previously cleaned session is restored and deleted again', async () => {
    let nowMs = BASE_TIME;
    const meta = new FakeFlockMetaStore();
    meta.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME - 30 * DAY_MS });
    const clock1 = meta.setRow(['e', 'session-s1'], false, {
      physicalTime: BASE_TIME - 10 * DAY_MS,
      peerId: 'peer-a',
    });
    const server = createFakeServer({
      streams: { 's:s1': { offset: '00000000000000000001', bytes: 100 } },
    });

    const runner = createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'user-jwt',
      fetchImpl: server.fetchImpl,
      now: () => nowMs,
      random: () => 0,
      sleep: async () => {},
    });

    // First clean
    const r1 = await runner.runOnce();
    expect(r1.status).toBe('completed');
    expect(r1.cleanedSessions).toBe(1);
    expect(meta.getEntry(getSessionGcCleanedKey('s1'))?.data).toMatchObject({
      v: 1,
      markClock: clock1,
    });

    // Second run with same mark → noop, zero new requests
    const countsAfterFirst = server.getCounts();
    const r2 = await runner.runOnce();
    expect(r2.status).toBe('noop');
    expect(server.getCounts()).toEqual(countsAfterFirst);

    // Restored, then deleted again with new clock, and new stream created
    meta.setRow(['e', 'session-s1'], true, { physicalTime: nowMs + DAY_MS, peerId: 'peer-b' });
    const clock2 = meta.setRow(['e', 'session-s1'], false, {
      physicalTime: nowMs + 2 * DAY_MS,
      peerId: 'peer-b',
    });
    server.streams.set('s:s1', { offset: '00000000000000000002', bytes: 200 });

    // Before 7 days from clock2 → noop
    nowMs = BASE_TIME + 5 * DAY_MS;
    const r3 = await runner.runOnce();
    expect(r3.status).toBe('noop');

    // After 7 days from clock2 → cleaned again!
    nowMs = BASE_TIME + 10 * DAY_MS;
    const r4 = await runner.runOnce();
    expect(r4.status).toBe('completed');
    expect(r4.cleanedSessions).toBe(1);
    expect(r4.deletedStreams).toBe(1);
    expect(meta.getEntry(getSessionGcCleanedKey('s1'))?.data).toMatchObject({
      v: 1,
      markClock: clock2,
    });
  });

  it('avoids duplicate requests across many devices using random jitter and shared FlockMeta', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(BASE_TIME);
      const sharedMeta = new FakeFlockMetaStore();
      sharedMeta.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME - 30 * DAY_MS });
      sharedMeta.setRow(['e', 'session-s1'], false, { physicalTime: BASE_TIME - 10 * DAY_MS });
      const server = createFakeServer({
        streams: {
          's:s1': { offset: '00000000000000000010', bytes: 512 },
          'sh:s1': { offset: '00000000000000000004', bytes: 128 },
        },
      });

      const makeDevice = (index: number) =>
        createSessionStreamGcRunner({
          workspaceId: WORKSPACE_ID,
          convexSiteUrl: CONVEX_SITE_URL,
          meta: sharedMeta,
          isEnabled: () => true,
          isEncryptedWorkspace: () => false,
          getWorkspaceRole: () => 'owner',
          getBearerCredential: () => 'user-jwt',
          fetchImpl: server.fetchImpl,
          now: () => Date.now(),
          random: () => index / 10,
        });

      const runs = Array.from({ length: 10 }, (_, i) => makeDevice(i).runOnce());
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);

      const results = await Promise.all(runs);
      expect(results.filter((r) => r.status === 'completed')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'noop')).toHaveLength(9);
      // Exactly 1 token request and 1 batch-delete request across all 10 devices!
      expect(server.getCounts()).toEqual({ tokenCalls: 1, headCalls: 5, deleteCalls: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('handles two devices colliding at the exact same instant harmlessly', async () => {
    const sharedMeta = new FakeFlockMetaStore();
    sharedMeta.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME - 30 * DAY_MS });
    const markClock = sharedMeta.setRow(['e', 'session-s1'], false, {
      physicalTime: BASE_TIME - 10 * DAY_MS,
    });
    const server = createFakeServer({
      streams: {
        's:s1': { offset: '00000000000000000010', bytes: 512 },
      },
    });

    const makeDevice = () =>
      createSessionStreamGcRunner({
        workspaceId: WORKSPACE_ID,
        convexSiteUrl: CONVEX_SITE_URL,
        meta: sharedMeta,
        isEnabled: () => true,
        isEncryptedWorkspace: () => false,
        getWorkspaceRole: () => 'owner',
        getBearerCredential: () => 'user-jwt',
        fetchImpl: server.fetchImpl,
        now: () => BASE_TIME,
        random: () => 0,
        sleep: async () => {},
      });

    const [r1, r2] = await Promise.all([makeDevice().runOnce(), makeDevice().runOnce()]);
    expect(r1.status).toBe('completed');
    expect(r2.status).toBe('completed');
    expect(server.streams.size).toBe(0);
    expect(sharedMeta.getEntry(getSessionGcCleanedKey('s1'))?.data).toMatchObject({
      v: 1,
      markClock,
    });
  });

  it('recovers cleanly from crash between deletion and writing cleaned record', async () => {
    const meta = new FakeFlockMetaStore();
    meta.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME - 30 * DAY_MS });
    meta.setRow(['e', 'session-s1'], false, { physicalTime: BASE_TIME - 10 * DAY_MS });
    meta.failWriteKey = JSON.stringify(getSessionGcCleanedKey('s1'));

    const server = createFakeServer({
      streams: { 's:s1': { offset: '00000000000000000001', bytes: 100 } },
    });

    const runner = createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'user-jwt',
      fetchImpl: server.fetchImpl,
      now: () => BASE_TIME,
      random: () => 0,
      sleep: async () => {},
    });

    // Run 1: stream gets deleted, then writing cleaned record throws (simulated crash)
    const r1 = await runner.runOnce();
    expect(r1.status).toBe('error');
    expect(server.streams.size).toBe(0);
    expect(meta.getEntry(getSessionGcCleanedKey('s1'))).toBeUndefined();

    // Run 2 after restart: HEAD returns 404 for all 5 streams → 0 delete calls, writes cleaned record
    meta.failWriteKey = null;
    const deleteCallsBefore = server.getCounts().deleteCalls;
    const r2 = await runner.runOnce();
    expect(r2.status).toBe('completed');
    expect(r2.cleanedSessions).toBe(1);
    expect(server.getCounts().deleteCalls).toBe(deleteCallsBefore);
    expect(meta.getEntry(getSessionGcCleanedKey('s1'))?.data).toBeDefined();
  });

  it('does not write cleaned record on conflict or partial delete response', async () => {
    const meta = new FakeFlockMetaStore();
    meta.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME - 30 * DAY_MS });
    meta.setRow(['e', 'session-conflict'], false, { physicalTime: BASE_TIME - 10 * DAY_MS });
    meta.setRow(['e', 'session-partial'], false, { physicalTime: BASE_TIME - 10 * DAY_MS });
    meta.setRow(['e', 'session-ok'], false, { physicalTime: BASE_TIME - 10 * DAY_MS });

    const server = createFakeServer({
      streams: {
        's:conflict': { offset: '00000000000000000001', bytes: 10 },
        's:partial': { offset: '00000000000000000001', bytes: 10 },
        'sh:partial': { offset: '00000000000000000002', bytes: 20 },
        's:ok': { offset: '00000000000000000001', bytes: 30 },
      },
      conflictStreams: new Set(['s:conflict']),
      omitFromDeleteResponse: new Set(['sh:partial']),
    });

    const runner = createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'user-jwt',
      fetchImpl: server.fetchImpl,
      now: () => BASE_TIME,
      random: () => 0,
      sleep: async () => {},
    });

    const result = await runner.runOnce();
    expect(result.status).toBe('partial');
    expect(result.cleanedSessions).toBe(1);
    expect(result.conflictStreams).toBe(1);
    expect(meta.getEntry(getSessionGcCleanedKey('ok'))).toBeDefined();
    expect(meta.getEntry(getSessionGcCleanedKey('conflict'))).toBeUndefined();
    expect(meta.getEntry(getSessionGcCleanedKey('partial'))).toBeUndefined();
  });

  it('refreshes token with rejectedToken when token expires or returns 401 mid-run', async () => {
    const meta = new FakeFlockMetaStore();
    meta.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME - 30 * DAY_MS });
    meta.setRow(['e', 'session-s1'], false, { physicalTime: BASE_TIME - 10 * DAY_MS });

    const server = createFakeServer({
      streams: { 's:s1': { offset: '00000000000000000001', bytes: 50 } },
      failFirstHeadWith401: true,
    });

    const runner = createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'user-jwt',
      fetchImpl: server.fetchImpl,
      now: () => BASE_TIME,
      random: () => 0,
      sleep: async () => {},
    });

    const result = await runner.runOnce();
    expect(result.status).toBe('completed');
    expect(result.cleanedSessions).toBe(1);
    expect(server.getCounts().tokenCalls).toBe(2);
    expect(server.rejectedTokensSeen[0]).toBeUndefined();
    expect(server.rejectedTokensSeen[1]).toBeTruthy();
  });

  it('handles 503 stream_gc_not_enabled with long backoff and 403 by stopping the run', async () => {
    const meta = new FakeFlockMetaStore();
    meta.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME - 30 * DAY_MS });
    meta.setRow(['e', 'session-s1'], false, { physicalTime: BASE_TIME - 10 * DAY_MS });

    const server503 = createFakeServer({
      tokenStatus: 503,
      tokenBody: { error: 'stream_gc_not_enabled' },
    });
    const runner503 = createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'user-jwt',
      fetchImpl: server503.fetchImpl,
      now: () => BASE_TIME,
      random: () => 0,
      sleep: async () => {},
    });
    const r503 = await runner503.runOnce();
    expect(r503.status).toBe('not_enabled');
    expect(r503.backoffMs).toBe(SESSION_GC_NOT_ENABLED_BACKOFF_MS);
    expect(server503.getCounts()).toEqual({ tokenCalls: 1, headCalls: 0, deleteCalls: 0 });

    const server403 = createFakeServer({ tokenStatus: 403, tokenBody: { error: 'forbidden' } });
    const runner403 = createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'user-jwt',
      fetchImpl: server403.fetchImpl,
      now: () => BASE_TIME,
      random: () => 0,
      sleep: async () => {},
    });
    const r403 = await runner403.runOnce();
    expect(r403.status).toBe('forbidden');
    expect(server403.getCounts()).toEqual({ tokenCalls: 1, headCalls: 0, deleteCalls: 0 });
  });

  it('skips sessions that have an active local transport or queued upload and bounds work per run', async () => {
    const meta = new FakeFlockMetaStore();
    meta.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME - 30 * DAY_MS });
    const streams: Record<string, FakeStreamState> = {};
    for (let i = 0; i < 6; i += 1) {
      meta.setRow(['e', `session-s${i}`], false, { physicalTime: BASE_TIME - 10 * DAY_MS });
      streams[`s:s${i}`] = { offset: '00000000000000000001', bytes: 10 };
    }
    const server = createFakeServer({ streams });
    const logs: Array<Record<string, unknown>> = [];

    const runner = createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'user-jwt',
      hasActiveLocalSession: (sessionId) => sessionId === 's0',
      maxSessionsPerRun: 3,
      fetchImpl: server.fetchImpl,
      now: () => BASE_TIME,
      random: () => 0,
      sleep: async () => {},
      onLog: (entry) => logs.push(entry),
    });

    const result = await runner.runOnce();
    expect(result.status).toBe('completed');
    expect(result.cleanedSessions).toBe(3);
    expect(server.streams.has('s:s0')).toBe(true);
    expect(meta.getEntry(getSessionGcCleanedKey('s0'))).toBeUndefined();
    // Logs contain only counts, never session content or ids
    expect(logs.length).toBeGreaterThan(0);
    expect(JSON.stringify(logs)).not.toContain('session-s1');
  });

  it('re-checks FlockMeta immediately before batch-delete and drops sessions restored during HEAD phase', async () => {
    const meta = new FakeFlockMetaStore();
    meta.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME - 30 * DAY_MS });
    meta.setRow(['e', 'session-restored-during-head'], false, {
      physicalTime: BASE_TIME - 10 * DAY_MS,
    });
    meta.setRow(['e', 'session-still-deleted'], false, {
      physicalTime: BASE_TIME - 10 * DAY_MS,
    });

    const server = createFakeServer({
      streams: {
        's:restored-during-head': { offset: '00000000000000000010', bytes: 100 },
        'sh:restored-during-head': { offset: '00000000000000000011', bytes: 100 },
        's:still-deleted': { offset: '00000000000000000020', bytes: 200 },
      },
    });

    let headSeen = 0;
    const fetchWithRestoreDuringHead = async (input: string, init?: RequestInit) => {
      if ((init?.method ?? 'GET').toUpperCase() === 'HEAD') {
        headSeen += 1;
        // Simulate another device restoring the conversation during the HEAD phase
        if (headSeen === 2) {
          meta.setRow(['e', 'session-restored-during-head'], true, {
            physicalTime: BASE_TIME + 500,
          });
        }
      }
      return server.fetchImpl(input, init);
    };

    const runner = createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'user-jwt',
      fetchImpl: fetchWithRestoreDuringHead,
      now: () => BASE_TIME,
      random: () => 0,
      sleep: async () => {},
    });

    const result = await runner.runOnce();
    expect(result.status).toBe('completed');
    expect(result.cleanedSessions).toBe(1);
    // Restored conversation must NOT have any stream deleted or appear in delete payload
    expect(server.streams.has('s:restored-during-head')).toBe(true);
    expect(server.streams.has('sh:restored-during-head')).toBe(true);
    expect(server.streams.has('s:still-deleted')).toBe(false);
    expect(server.deleteBodies).toHaveLength(1);
    expect(server.deleteBodies[0]!.items.map((item) => item.localStreamId)).toEqual([
      's:still-deleted',
    ]);
    expect(meta.getEntry(getSessionGcCleanedKey('restored-during-head'))).toBeUndefined();
    expect(meta.getEntry(getSessionGcCleanedKey('still-deleted'))).toBeDefined();
  });

  it('aborts delete request if checkPreconditions fails right before batch-delete', async () => {
    const meta = new FakeFlockMetaStore();
    meta.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME - 30 * DAY_MS });
    meta.setRow(['e', 'session-s1'], false, { physicalTime: BASE_TIME - 10 * DAY_MS });
    const server = createFakeServer({
      streams: { 's:s1': { offset: '00000000000000000010', bytes: 100 } },
    });

    let headCount = 0;
    const fetchWithDisconnectDuringHead = async (input: string, init?: RequestInit) => {
      if ((init?.method ?? 'GET').toUpperCase() === 'HEAD') {
        headCount += 1;
        if (headCount === 3) {
          meta.synced = false;
        }
      }
      return server.fetchImpl(input, init);
    };

    const runner = createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'user-jwt',
      fetchImpl: fetchWithDisconnectDuringHead,
      now: () => BASE_TIME,
      random: () => 0,
      sleep: async () => {},
    });

    const result = await runner.runOnce();
    expect(result.status).toBe('skipped');
    expect(result.reason).toBe('meta_not_synced');
    expect(server.getCounts().deleteCalls).toBe(0);
    expect(server.streams.has('s:s1')).toBe(true);
    expect(meta.getEntry(getSessionGcCleanedKey('s1'))).toBeUndefined();
  });

  it('scheduler retries role_unknown and meta_not_synced after a short backoff, but keeps long interval for plain member/disabled/encrypted', async () => {
    vi.useFakeTimers();
    try {
      const scanIntervalMs = 4 * 60 * 60 * 1000;
      const temporaryBackoffMs = 2 * 60 * 1000;

      // Case 1: temporary skip (role_unknown -> meta_not_synced -> noop) retries quickly with backoff
      const tempCalls: number[] = [];
      const tempScheduler = createSessionStreamGcScheduler({
        runOnce: async () => {
          tempCalls.push(Date.now());
          if (tempCalls.length === 1) {
            return {
              status: 'skipped',
              reason: 'role_unknown',
              backoffMs: temporaryBackoffMs,
              cleanedSessions: 0,
              deletedStreams: 0,
              notFoundStreams: 0,
              conflictStreams: 0,
              failedSessions: 0,
              freedBytes: 0,
            };
          }
          if (tempCalls.length === 2) {
            return {
              status: 'skipped',
              reason: 'meta_not_synced',
              backoffMs: temporaryBackoffMs,
              cleanedSessions: 0,
              deletedStreams: 0,
              notFoundStreams: 0,
              conflictStreams: 0,
              failedSessions: 0,
              freedBytes: 0,
            };
          }
          return {
            status: 'noop',
            reason: 'no_candidates',
            cleanedSessions: 0,
            deletedStreams: 0,
            notFoundStreams: 0,
            conflictStreams: 0,
            failedSessions: 0,
            freedBytes: 0,
          };
        },
        scanIntervalMs,
      });

      tempScheduler.notifyMetaSynced();
      await vi.advanceTimersByTimeAsync(0);
      expect(tempCalls).toHaveLength(1);

      // Retries after 2 minutes (NOT 4 hours)
      await vi.advanceTimersByTimeAsync(temporaryBackoffMs);
      expect(tempCalls).toHaveLength(2);

      // Second consecutive temporary skip backs off to 4 minutes
      await vi.advanceTimersByTimeAsync(temporaryBackoffMs);
      expect(tempCalls).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(temporaryBackoffMs);
      expect(tempCalls).toHaveLength(3);
      tempScheduler.dispose();

      // Case 2: plain member / encrypted / disabled keeps the full 4-hour interval
      for (const reason of ['insufficient_role', 'encrypted_unsupported', 'disabled'] as const) {
        const longCalls: number[] = [];
        const longScheduler = createSessionStreamGcScheduler({
          runOnce: async () => {
            longCalls.push(Date.now());
            return {
              status: 'skipped',
              reason,
              cleanedSessions: 0,
              deletedStreams: 0,
              notFoundStreams: 0,
              conflictStreams: 0,
              failedSessions: 0,
              freedBytes: 0,
            };
          },
          scanIntervalMs,
        });

        longScheduler.notifyMetaSynced();
        await vi.advanceTimersByTimeAsync(0);
        expect(longCalls).toHaveLength(1);

        // Must NOT retry after 30 minutes
        await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
        expect(longCalls).toHaveLength(1);

        // Runs again at 4 hours
        await vi.advanceTimersByTimeAsync(scanIntervalMs - 30 * 60 * 1000);
        expect(longCalls).toHaveLength(2);
        longScheduler.dispose();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('scheduler runs with backoff on error and stops cleanly on dispose', async () => {
    vi.useFakeTimers();
    try {
      const calls: number[] = [];
      const scheduler = createSessionStreamGcScheduler({
        runOnce: async () => {
          calls.push(Date.now());
          if (calls.length === 1) {
            return {
              status: 'error',
              reason: 'http_error',
              backoffMs: 60_000,
              cleanedSessions: 0,
              deletedStreams: 0,
              notFoundStreams: 0,
              conflictStreams: 0,
              failedSessions: 1,
              freedBytes: 0,
            };
          }
          return {
            status: 'noop',
            reason: 'no_candidates',
            cleanedSessions: 0,
            deletedStreams: 0,
            notFoundStreams: 0,
            conflictStreams: 0,
            failedSessions: 0,
            freedBytes: 0,
          };
        },
        scanIntervalMs: 4 * 60 * 60 * 1000,
      });

      scheduler.notifyMetaSynced();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(1);

      // Should not tight-loop before 60_000ms backoff
      await vi.advanceTimersByTimeAsync(30_000);
      expect(calls).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(calls).toHaveLength(2);

      scheduler.dispose();
      await vi.advanceTimersByTimeAsync(10 * 60 * 60 * 1000);
      expect(calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('proactively refreshes token when clock passes expiry skew mid-run', async () => {
    let nowMs = BASE_TIME;
    const meta = new FakeFlockMetaStore();
    meta.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME - 30 * DAY_MS });
    meta.setRow(['e', 'session-s1'], false, { physicalTime: BASE_TIME - 10 * DAY_MS });
    meta.setRow(['e', 'session-s2'], false, { physicalTime: BASE_TIME - 10 * DAY_MS });

    const server = createFakeServer({
      tokenExpiresIn: 60,
      streams: {
        's:s1': { offset: '00000000000000000001', bytes: 50 },
        's:s2': { offset: '00000000000000000002', bytes: 60 },
      },
    });

    let headCount = 0;
    const fetchWithClockAdvance = async (input: string, init?: RequestInit) => {
      if ((init?.method ?? 'GET').toUpperCase() === 'HEAD') {
        headCount += 1;
        if (headCount === 3) {
          // Advance clock past expiresIn - skew (60s - 30s = 30s)
          nowMs += 40_000;
        }
      }
      return server.fetchImpl(input, init);
    };

    const runner = createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'user-jwt',
      fetchImpl: fetchWithClockAdvance,
      now: () => nowMs,
      random: () => 0,
      sleep: async () => {},
    });

    const result = await runner.runOnce();
    expect(result.status).toBe('completed');
    expect(result.cleanedSessions).toBe(2);
    expect(server.getCounts().tokenCalls).toBe(2);
    expect(server.rejectedTokensSeen[0]).toBeUndefined();
    expect(server.rejectedTokensSeen[1]).toBeTruthy();
  });

  it('requires fresh syncCloudMeta proof after jitter wait and right before delete, skipping with temporary backoff when unconfirmed', async () => {
    const meta = new FakeFlockMetaStore();
    meta.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME - 30 * DAY_MS });
    meta.setRow(['e', 'session-s1'], false, { physicalTime: BASE_TIME - 10 * DAY_MS });
    const server = createFakeServer({
      streams: { 's:s1': { offset: '00000000000000000010', bytes: 100 } },
    });

    // Fail syncCloudMeta after jitter wait -> temporary skip, 0 HTTP requests
    meta.onSyncCloudMeta = async () => false;
    const runner = createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'user-jwt',
      fetchImpl: server.fetchImpl,
      now: () => BASE_TIME,
      random: () => 0,
      sleep: async () => {},
    });
    const rFail = await runner.runOnce();
    expect(rFail.status).toBe('skipped');
    expect(rFail.reason).toBe('meta_sync_unconfirmed');
    expect(rFail.backoffMs).toBeGreaterThan(0);
    expect(server.getCounts()).toEqual({ tokenCalls: 0, headCalls: 0, deleteCalls: 0 });

    // Succeed after wait, then pull a remote restoration during pre-delete syncCloudMeta -> 0 delete requests
    let syncStep = 0;
    meta.onSyncCloudMeta = async () => {
      syncStep += 1;
      if (syncStep === 2) {
        meta.setRow(['e', 'session-s1'], true, { physicalTime: BASE_TIME + 500 });
      }
      return true;
    };
    const rRestored = await runner.runOnce();
    expect(rRestored.status).toBe('completed');
    expect(rRestored.cleanedSessions).toBe(0);
    expect(server.getCounts().deleteCalls).toBe(0);
    expect(server.streams.has('s:s1')).toBe(true);
  });

  it('uses server token iat to prevent a fast local clock from bypassing 7-day retention and refuses missing iat', async () => {
    const realNow = BASE_TIME;
    const meta = new FakeFlockMetaStore();
    meta.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: realNow - 60_000 });
    meta.setRow(['e', 'session-recent'], false, { physicalTime: realNow - 10_000 });

    // Fast clock (+8 days), but server token iat is at realNow -> must NOT HEAD or delete!
    const serverWithRealIat = createFakeServer({
      tokenIatSec: Math.floor(realNow / 1000),
      streams: { 's:recent': { offset: '00000000000000000001', bytes: 100 } },
    });
    const runnerFast = createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'user-jwt',
      fetchImpl: serverWithRealIat.fetchImpl,
      now: () => realNow + 8 * DAY_MS,
      random: () => 0,
      sleep: async () => {},
    });
    const rFast = await runnerFast.runOnce();
    expect(rFast.status).toBe('noop');
    expect(serverWithRealIat.getCounts()).toEqual({ tokenCalls: 1, headCalls: 0, deleteCalls: 0 });
    expect(serverWithRealIat.streams.has('s:recent')).toBe(true);

    // Missing/unreadable iat -> must NOT HEAD or delete!
    const serverNoIat = createFakeServer({
      tokenIatSec: null,
      streams: { 's:recent': { offset: '00000000000000000001', bytes: 100 } },
    });
    const runnerNoIat = createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'user-jwt',
      fetchImpl: serverNoIat.fetchImpl,
      now: () => realNow + 8 * DAY_MS,
      random: () => 0,
      sleep: async () => {},
    });
    const rNoIat = await runnerNoIat.runOnce();
    expect(rNoIat.status).toBe('error');
    expect(rNoIat.reason).toBe('token_missing_iat');
    expect(serverNoIat.getCounts()).toEqual({ tokenCalls: 1, headCalls: 0, deleteCalls: 0 });
    expect(serverNoIat.streams.has('s:recent')).toBe(true);
  });

  it('re-checks synchronously right before every delete retry after 401 refresh and rebuilds payload', async () => {
    const meta = new FakeFlockMetaStore();
    meta.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME - 30 * DAY_MS });
    meta.setRow(['e', 'session-drop-on-retry'], false, { physicalTime: BASE_TIME - 10 * DAY_MS });
    meta.setRow(['e', 'session-keep-deleting'], false, { physicalTime: BASE_TIME - 10 * DAY_MS });

    const server = createFakeServer({
      streams: {
        's:drop-on-retry': { offset: '00000000000000000001', bytes: 10 },
        's:keep-deleting': { offset: '00000000000000000002', bytes: 20 },
      },
    });

    let deleteAttempts = 0;
    const fetchWith401AndRestore = async (input: string, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST' && input.includes('/streams/delete')) {
        deleteAttempts += 1;
        if (deleteAttempts === 1) {
          return new Response('expired', { status: 401 });
        }
      }
      if (input.endsWith('/api/loro-streams/stream-gc-token') && deleteAttempts === 1) {
        // Restored while refreshing token after 401!
        meta.setRow(['e', 'session-drop-on-retry'], true, { physicalTime: BASE_TIME + 500 });
      }
      return server.fetchImpl(input, init);
    };

    const runner = createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'user-jwt',
      fetchImpl: fetchWith401AndRestore,
      now: () => BASE_TIME,
      random: () => 0,
      sleep: async () => {},
    });

    const result = await runner.runOnce();
    expect(result.status).toBe('completed');
    expect(result.cleanedSessions).toBe(1);
    expect(server.streams.has('s:drop-on-retry')).toBe(true);
    expect(server.streams.has('s:keep-deleting')).toBe(false);
    expect(server.deleteBodies).toHaveLength(1);
    expect(server.deleteBodies[0]!.items.map((i) => i.localStreamId)).toEqual(['s:keep-deleting']);
  });

  it('uses shardHostSuffix other origins for HEAD and delete, and times out hung requests', async () => {
    const meta = new FakeFlockMetaStore();
    meta.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME - 30 * DAY_MS });
    meta.setRow(['e', 'session-s1'], false, { physicalTime: BASE_TIME - 10 * DAY_MS });

    const shardedServer = createFakeServer({
      shardHostSuffix: 'streams.example.test',
      streams: { 's:s1': { offset: '00000000000000000001', bytes: 100 } },
    });

    const runner = createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'user-jwt',
      fetchImpl: shardedServer.fetchImpl,
      now: () => BASE_TIME,
      random: () => 0,
      sleep: async () => {},
    });

    const res = await runner.runOnce();
    expect(res.status).toBe('completed');
    expect(shardedServer.headUrlsSeen.every((u) => u.startsWith('https://api-a.streams.example.test/'))).toBe(
      true
    );
    expect(
      shardedServer.deleteUrlsSeen.every((u) => u.startsWith('https://api-a.streams.example.test/'))
    ).toBe(true);

    // Timeout test with fake timers
    vi.useFakeTimers();
    try {
      const meta2 = new FakeFlockMetaStore();
      meta2.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME - 30 * DAY_MS });
      meta2.setRow(['e', 'session-s1'], false, { physicalTime: BASE_TIME - 10 * DAY_MS });
      const hangingRunner = createSessionStreamGcRunner({
        workspaceId: WORKSPACE_ID,
        convexSiteUrl: CONVEX_SITE_URL,
        meta: meta2,
        isEnabled: () => true,
        isEncryptedWorkspace: () => false,
        getWorkspaceRole: () => 'owner',
        getBearerCredential: () => 'user-jwt',
        requestTimeoutMs: 5_000,
        now: () => BASE_TIME,
        random: () => 0,
        sleep: async () => {},
        fetchImpl: (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')));
          }),
      });
      const runPromise = hangingRunner.runOnce();
      await vi.advanceTimersByTimeAsync(5_000);
      const timedOut = await runPromise;
      expect(timedOut.status).toBe('error');
      expect(timedOut.backoffMs).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats 403 and 503 stream_gc_not_enabled during delete the same as during HEAD', async () => {
    const meta = new FakeFlockMetaStore();
    meta.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME - 30 * DAY_MS });
    meta.setRow(['e', 'session-s1'], false, { physicalTime: BASE_TIME - 10 * DAY_MS });

    const server503 = createFakeServer({
      streams: { 's:s1': { offset: '00000000000000000001', bytes: 10 } },
      deleteStatus: 503,
      deleteBody: { error: 'stream_gc_not_enabled' },
    });
    const r503 = await createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'user-jwt',
      fetchImpl: server503.fetchImpl,
      now: () => BASE_TIME,
      random: () => 0,
      sleep: async () => {},
    }).runOnce();
    expect(r503.status).toBe('not_enabled');
    expect(r503.backoffMs).toBe(SESSION_GC_NOT_ENABLED_BACKOFF_MS);

    const server403 = createFakeServer({
      streams: { 's:s1': { offset: '00000000000000000001', bytes: 10 } },
      deleteStatus: 403,
      deleteBody: { error: 'forbidden' },
    });
    const r403 = await createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'user-jwt',
      fetchImpl: server403.fetchImpl,
      now: () => BASE_TIME,
      random: () => 0,
      sleep: async () => {},
    }).runOnce();
    expect(r403.status).toBe('forbidden');
  });

  it('does not let >50 live conversations sorted first block a deleted conversation later in the scan', async () => {
    const meta = new FakeFlockMetaStore();
    meta.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME - 30 * DAY_MS });
    for (let i = 0; i < 65; i += 1) {
      meta.setRow(['e', `session-aaa-${String(i).padStart(3, '0')}`], true, {
        physicalTime: BASE_TIME - 20 * DAY_MS,
      });
    }
    meta.setRow(['e', 'session-zzz-deleted'], false, { physicalTime: BASE_TIME - 10 * DAY_MS });

    const server = createFakeServer({
      streams: { 's:zzz-deleted': { offset: '00000000000000000001', bytes: 42 } },
    });

    const result = await createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'user-jwt',
      fetchImpl: server.fetchImpl,
      now: () => BASE_TIME,
      random: () => 0,
      sleep: async () => {},
    }).runOnce();

    expect(result.status).toBe('completed');
    expect(result.cleanedSessions).toBe(1);
    expect(server.streams.has('s:zzz-deleted')).toBe(false);
  });

  it('S1: must not send delete when a synced enabledAt LWW update during HEAD makes retention unmet', async () => {
    const meta = new FakeFlockMetaStore();
    const nowMs = BASE_TIME + SESSION_GC_RETENTION_MS + 1000;
    meta.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME }, { physicalTime: BASE_TIME });
    meta.setRow(['e', 'session-conv1'], false, { physicalTime: BASE_TIME });

    let deleteCalls = 0;
    let bumpedEnabledAt = false;

    const runner = createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'bearer-1',
      now: () => nowMs,
      random: () => 0,
      sleep: async () => {},
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.endsWith('/api/loro-streams/stream-gc-token')) {
          return new Response(
            JSON.stringify({
              token: makeTestJwt(Math.floor(nowMs / 1000), 'tla-s1'),
              expiresIn: 300,
              gatewayBaseUrl: GATEWAY_BASE_URL,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (method === 'HEAD') {
          if (!bumpedEnabledAt) {
            bumpedEnabledAt = true;
            // Concurrent device initializes enabledAt at nowMs - 1 day and syncs via LWW during HEAD.
            meta.setRow(
              SESSION_GC_ENABLED_AT_KEY,
              { v: 1, at: nowMs - DAY_MS },
              { physicalTime: nowMs - DAY_MS, peerId: 'peer-2' }
            );
          }
          return new Response(null, {
            status: 200,
            headers: { 'Stream-Next-Offset': '00000000000000000001' },
          });
        }
        if (method === 'POST' && url.endsWith('/streams/delete')) {
          deleteCalls += 1;
          const body = JSON.parse(String(init?.body)) as { items: Array<{ localStreamId: string }> };
          return new Response(
            JSON.stringify({
              deleted: body.items.map((item) => item.localStreamId),
              conflicts: [],
              notFound: [],
              freedBytes: 1,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      },
    });

    await runner.runOnce();
    expect(deleteCalls).toBe(0);
  });

  it('S1/S5: must not retry POST /streams/delete after 401 when conversation was restored', async () => {
    const meta = new FakeFlockMetaStore();
    const nowMs = BASE_TIME + SESSION_GC_RETENTION_MS + 1000;
    meta.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME }, { physicalTime: BASE_TIME });
    meta.setRow(['e', 'session-conv1'], false, { physicalTime: BASE_TIME });

    let deleteAttempts = 0;
    let deletedOnServer = 0;

    const runner = createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'bearer-1',
      now: () => nowMs,
      random: () => 0,
      sleep: async () => {},
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.endsWith('/api/loro-streams/stream-gc-token')) {
          return new Response(
            JSON.stringify({
              token: makeTestJwt(Math.floor(nowMs / 1000), 'tla-s1'),
              expiresIn: 300,
              gatewayBaseUrl: GATEWAY_BASE_URL,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (method === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: { 'Stream-Next-Offset': '00000000000000000001' },
          });
        }
        if (method === 'POST' && url.endsWith('/streams/delete')) {
          deleteAttempts += 1;
          if (deleteAttempts === 1) {
            meta.setRow(['e', 'session-conv1'], true, { physicalTime: nowMs, peerId: 'peer-2' });
            return new Response(null, { status: 401 });
          }
          const body = JSON.parse(String(init?.body)) as { items: Array<{ localStreamId: string }> };
          deletedOnServer += body.items.length;
          return new Response(
            JSON.stringify({
              deleted: body.items.map((item) => item.localStreamId),
              conflicts: [],
              notFound: [],
              freedBytes: 1,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      },
    });

    await runner.runOnce();
    expect(deletedOnServer).toBe(0);
  });

  it('S5: must not write cleaned record after GC is disabled or role is demoted during delete', async () => {
    const meta = new FakeFlockMetaStore();
    const nowMs = BASE_TIME + SESSION_GC_RETENTION_MS + 1000;
    meta.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME }, { physicalTime: BASE_TIME });
    meta.setRow(['e', 'session-conv1'], false, { physicalTime: BASE_TIME });

    let enabled = true;
    let role = 'owner';

    const runner = createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta,
      isEnabled: () => enabled,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => role,
      getBearerCredential: () => 'bearer-1',
      now: () => nowMs,
      random: () => 0,
      sleep: async () => {},
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.endsWith('/api/loro-streams/stream-gc-token')) {
          return new Response(
            JSON.stringify({
              token: makeTestJwt(Math.floor(nowMs / 1000), 'tla-s1'),
              expiresIn: 300,
              gatewayBaseUrl: GATEWAY_BASE_URL,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (method === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: { 'Stream-Next-Offset': '00000000000000000001' },
          });
        }
        if (method === 'POST' && url.endsWith('/streams/delete')) {
          enabled = false;
          role = 'member';
          const body = JSON.parse(String(init?.body)) as { items: Array<{ localStreamId: string }> };
          return new Response(
            JSON.stringify({
              deleted: body.items.map((item) => item.localStreamId),
              conflicts: [],
              notFound: [],
              freedBytes: 1,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      },
    });

    await runner.runOnce();
    expect(meta.getEntry(getSessionGcCleanedKey('conv1'))).toBeUndefined();
  });

  it('first write of enabledAt confirms fresh catch-up, uses server iat (not skewed device clock) for value and HLC, and writes nothing on 503', async () => {
    // 1. Fresh catch-up fails -> writes nothing, 0 token requests
    const meta1 = new FakeFlockMetaStore();
    meta1.onSyncCloudMeta = () => false;
    let tokenCalls1 = 0;
    const r1 = await createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta: meta1,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'bearer-1',
      now: () => BASE_TIME + 10 * DAY_MS,
      random: () => 0,
      sleep: async () => {},
      fetchImpl: async () => {
        tokenCalls1 += 1;
        return new Response(null, { status: 500 });
      },
    }).runOnce();
    expect(r1.status).toBe('skipped');
    expect(r1.reason).toBe('meta_sync_unconfirmed');
    expect(meta1.getEntry(SESSION_GC_ENABLED_AT_KEY)).toBeUndefined();
    expect(tokenCalls1).toBe(0);

    // 2. Fresh catch-up delivers an existing enabledAt -> does NOT overwrite it and makes 0 token calls
    const meta2 = new FakeFlockMetaStore();
    const existingEnabledAt = BASE_TIME - 2 * DAY_MS;
    meta2.onSyncCloudMeta = () => {
      meta2.setRow(
        SESSION_GC_ENABLED_AT_KEY,
        { v: 1, at: existingEnabledAt },
        { physicalTime: existingEnabledAt, peerId: 'peer-other' }
      );
      return true;
    };
    let tokenCalls2 = 0;
    const r2 = await createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta: meta2,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'bearer-1',
      now: () => BASE_TIME + 10 * DAY_MS,
      random: () => 0,
      sleep: async () => {},
      fetchImpl: async () => {
        tokenCalls2 += 1;
        return new Response(null, { status: 500 });
      },
    }).runOnce();
    expect(r2.status).toBe('noop');
    expect(meta2.getEntry(SESSION_GC_ENABLED_AT_KEY)?.data).toEqual({
      v: 1,
      at: existingEnabledAt,
    });
    expect(tokenCalls2).toBe(0);

    // 3. Server returns 503 stream_gc_not_enabled -> writes nothing, returns not_enabled
    const meta3 = new FakeFlockMetaStore();
    const r3 = await createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta: meta3,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'bearer-1',
      now: () => BASE_TIME + 10 * DAY_MS,
      random: () => 0,
      sleep: async () => {},
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: 'stream_gc_not_enabled' }), { status: 503 }),
    }).runOnce();
    expect(r3.status).toBe('not_enabled');
    expect(meta3.getEntry(SESSION_GC_ENABLED_AT_KEY)).toBeUndefined();

    // 4. Device clock is +10 days fast -> stores server iat for BOTH value.at and FlockMeta HLC physicalTime
    const meta4 = new FakeFlockMetaStore();
    const serverTimeMs = Math.floor(BASE_TIME / 1000) * 1000;
    const r4 = await createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta: meta4,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'bearer-1',
      now: () => serverTimeMs + 10 * DAY_MS,
      random: () => 0,
      sleep: async () => {},
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            token: makeTestJwt(Math.floor(serverTimeMs / 1000), 'init-iat'),
            expiresIn: 300,
            gatewayBaseUrl: GATEWAY_BASE_URL,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        ),
    }).runOnce();
    expect(r4.status).toBe('skipped');
    expect(r4.reason).toBe('initialized_enabled_at');
    const written = meta4.getEntry(SESSION_GC_ENABLED_AT_KEY);
    expect(written?.data).toEqual({ v: 1, at: serverTimeMs });
    expect(written?.clock.physicalTime).toBe(serverTimeMs);
  });

  it('aborts hanging response bodies on token, delete, and 503 responses via requestTimeoutMs and dispose signal', async () => {
    for (const stage of ['token', 'delete', '503'] as const) {
      const meta = new FakeFlockMetaStore();
      meta.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME - 30 * DAY_MS });
      meta.setRow(['e', 'session-hang-body'], false, { physicalTime: BASE_TIME - 10 * DAY_MS });

      const runner = createSessionStreamGcRunner({
        workspaceId: WORKSPACE_ID,
        convexSiteUrl: CONVEX_SITE_URL,
        meta,
        isEnabled: () => true,
        isEncryptedWorkspace: () => false,
        getWorkspaceRole: () => 'owner',
        getBearerCredential: () => 'bearer-1',
        now: () => BASE_TIME,
        random: () => 0,
        sleep: async () => {},
        requestTimeoutMs: 25,
        fetchImpl: async (input, init) => {
          const url = String(input);
          const method = (init?.method ?? 'GET').toUpperCase();
          if (url.endsWith('/api/loro-streams/stream-gc-token')) {
            if (stage === 'token') {
              return {
                ok: true,
                status: 200,
                headers: new Headers({ 'content-type': 'application/json' }),
                json: () => new Promise(() => {}),
              } as unknown as Response;
            }
            if (stage === '503') {
              return {
                ok: false,
                status: 503,
                headers: new Headers({ 'content-type': 'application/json' }),
                json: () => new Promise(() => {}),
              } as unknown as Response;
            }
            return new Response(
              JSON.stringify({
                token: makeTestJwt(Math.floor(BASE_TIME / 1000), 'hang-body'),
                expiresIn: 300,
                gatewayBaseUrl: GATEWAY_BASE_URL,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          if (method === 'HEAD') {
            return new Response(null, {
              status: 200,
              headers: { 'Stream-Next-Offset': '00000000000000000001' },
            });
          }
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            json: () => new Promise(() => {}),
          } as unknown as Response;
        },
      });

      const outcome = await Promise.race([
        runner.runOnce().then((res) => res.status),
        new Promise<string>((resolve) => setTimeout(() => resolve('hung'), 200)),
      ]);
      expect(outcome, `stage=${stage}`).not.toBe('hung');
      expect(meta.getEntry(getSessionGcCleanedKey('hang-body'))).toBeUndefined();
    }
  });

  it('treats missing syncCloudMeta as unconfirmed instead of falling back to isCloudMetaSynced', async () => {
    const meta = new FakeFlockMetaStore();
    meta.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME - 30 * DAY_MS });
    meta.setRow(['e', 'session-no-sync'], false, { physicalTime: BASE_TIME - 10 * DAY_MS });
    const metaWithoutSync = {
      isCloudMetaSynced: () => true,
      scan: (opts: { prefix: string[] }) => meta.scan(opts),
      getEntry: (key: readonly string[]) => meta.getEntry(key),
      set: (key: readonly string[], value: unknown, nowMs?: number) => meta.set(key, value, nowMs),
    } as unknown as SessionStreamGcMetaStore;

    let fetchCalled = false;
    const res = await createSessionStreamGcRunner({
      workspaceId: WORKSPACE_ID,
      convexSiteUrl: CONVEX_SITE_URL,
      meta: metaWithoutSync,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'bearer-1',
      now: () => BASE_TIME,
      random: () => 0,
      sleep: async () => {},
      fetchImpl: async () => {
        fetchCalled = true;
        return new Response(null, { status: 500 });
      },
    }).runOnce();

    expect(res.status).toBe('skipped');
    expect(res.reason).toBe('meta_sync_unconfirmed');
    expect(fetchCalled).toBe(false);
  });

  it('real LoroRepo/FlockMeta ignores gc records and never resurrects deleted sessions', async () => {
    const repo = await LoroRepo.create({});
    try {
      const roomId = 'session-real-1';
      await repo.upsertDocMeta(roomId, { title: 'secret title' });
      await repo.deleteDoc(roomId);
      expect(isLoroRepoDocDeleted(await repo.getDocMeta(roomId))).toBe(true);

      const metaStore = createFlockMetaGcStore(
        repo.getMeta(),
        () => true,
        undefined,
        async () => true
      );
      const entry = metaStore.getEntry(['e', roomId]);
      expect(entry?.data).toBe(false);
      expect(typeof entry?.clock.physicalTime).toBe('number');

      metaStore.set(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME }, BASE_TIME);
      metaStore.set(
        getSessionGcCleanedKey('real-1'),
        { v: 1, markClock: entry!.clock, cleanedAt: BASE_TIME + 1 },
        BASE_TIME + 1
      );
      metaStore.commit?.();

      // Deleted session stays deleted and gc keys do NOT appear as docs
      expect(isLoroRepoDocDeleted(await repo.getDocMeta(roomId))).toBe(true);
      const activeDocs = (await repo.listDoc()).filter((d) => !d.deleted);
      expect(activeDocs).toEqual([]);
      expect(metaStore.getEntry(getSessionGcCleanedKey('real-1'))?.data).toEqual({
        v: 1,
        markClock: entry!.clock,
        cleanedAt: BASE_TIME + 1,
      });
    } finally {
      await repo.destroy();
    }
  });
});

describe('session-stream-gc encrypted workspace support', () => {
  const PRIVATE_SESSION_ID = `ps1_${'a'.repeat(118)}`; // 122 characters

  function makeEncryptedMeta(input: {
    enabledAt: number;
    entries: Array<[readonly string[], unknown, number]>;
  }): FakeFlockMetaStore {
    const store = new FakeFlockMetaStore();
    store.setRow(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: input.enabledAt }, { physicalTime: input.enabledAt });
    for (const [key, value, physicalTime] of input.entries) {
      store.setRow(key, value, { physicalTime });
    }
    return store;
  }

  it('proves private conversation ps1_... (122 chars) real stream names match buildSessionGcLocalStreamIds', async () => {
    expect(PRIVATE_SESSION_ID.length).toBe(122);
    const ws = 'ws_enc_priv_1' as import('../src/ids').WorkspaceId;
    const sid = PRIVATE_SESSION_ID as import('../src/ids').SessionId;
    const routing = await import('../src/loro-streams-routing');
    const preview = await import('../src/preview-comment-types');

    const expectedFullStreamIds = [
      routing.getLoroSessionStreamId(ws, sid),
      routing.getLoroSessionHistoryStreamId(ws, sid),
      routing.getCodeCollabFileIndexFlockDocId(ws, sid),
      routing.getCodeCollabFileIndexSignalFlockDocId(ws, sid),
      preview.getLoroPreviewCommentStreamId(ws, sid),
    ];
    const fromDocIds = [
      routing.getLoroStreamIdForDocId(ws, routing.getSessionRoomId(sid)),
      routing.getLoroStreamIdForDocId(ws, preview.getPreviewCommentRoomId(sid)),
    ];
    expect(fromDocIds[0]).toBe(expectedFullStreamIds[0]);
    expect(fromDocIds[1]).toBe(expectedFullStreamIds[4]);

    const built = buildSessionGcLocalStreamIds(ws, sid);
    expect(built.map((local) => `${ws}:${local}`)).toEqual(expectedFullStreamIds);
  });

  it('cleans deleted streams in encrypted workspace using encrypted token path and encrypted bucket only', async () => {
    const ws = 'ws_enc_1';
    const sessionId = PRIVATE_SESSION_ID;
    const deleteTime = BASE_TIME;
    const runNow = BASE_TIME + 10 * DAY_MS;

    const meta = makeEncryptedMeta({
      enabledAt: deleteTime - DAY_MS,
      entries: [[['e', `session-${sessionId}`], false, deleteTime]],
    });

    const fetchCalls: string[] = [];
    let encryptedTokenCalls = 0;
    let ordinaryBearerCalled = false;
    let ordinaryRoleCalled = false;

    const runner = createSessionStreamGcRunner({
      workspaceId: ws,
      convexSiteUrl: 'https://convex.example.test',
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => true,
      getWorkspaceRole: () => {
        ordinaryRoleCalled = true;
        return 'owner';
      },
      getBearerCredential: () => {
        ordinaryBearerCalled = true;
        return 'should-never-be-read';
      },
      getEncryptedRole: () => 'owner',
      getExpectedEncryptedBucketId: () => 'lody-ec',
      isEncryptedReady: () => true,
      fetchEncryptedGcToken: async () => {
        encryptedTokenCalls += 1;
        return {
          ok: true,
          token: makeTestJwt(Math.floor(runNow / 1000), 'enc-1'),
          bucketId: 'lody-ec',
          gatewayBaseUrl: 'https://streams.example.test',
          expiresIn: 300,
          expiresAt: runNow + 300_000,
        };
      },
      now: () => runNow,
      random: () => 0,
      sleep: async () => {},
      fetchImpl: async (input, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        fetchCalls.push(`${method} ${input}`);
        if (input.includes('/api/loro-streams/stream-gc-token')) {
          throw new Error('Encrypted workspace must never call ordinary token endpoint');
        }
        if (method === 'HEAD') {
          expect(input).toContain('/ds/lody-ec/');
          if (input.endsWith(encodeURIComponent(`${ws}:s:${sessionId}`))) {
            return new Response(null, {
              status: 200,
              headers: { 'Stream-Next-Offset': '00000000000000000009' },
            });
          }
          return new Response(null, { status: 404 });
        }
        if (method === 'POST' && input.includes('/ds/lody-ec/spaces/')) {
          return new Response(
            JSON.stringify({
              deleted: [`s:${sessionId}`],
              conflicts: [],
              notFound: [],
              freedBytes: 512,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        throw new Error(`Unexpected request: ${method} ${input}`);
      },
    });

    const result = await runner.runOnce();
    expect(result.status).toBe('completed');
    expect(result.cleanedSessions).toBe(1);
    expect(result.deletedStreams).toBe(1);
    expect(encryptedTokenCalls).toBe(1);
    expect(ordinaryBearerCalled).toBe(false);
    expect(ordinaryRoleCalled).toBe(false);
    expect(fetchCalls.some((c) => c.includes('/api/loro-streams/stream-gc-token'))).toBe(false);
    expect(fetchCalls.some((c) => c.includes('/ds/lody/'))).toBe(false);
    expect(meta.getEntry(getSessionGcCleanedKey(sessionId))?.data).toBeDefined();
  });

  it('rejects missing, ordinary (lody), or mismatched bucket in encrypted workspaces', async () => {
    const ws = 'ws_enc_bucket';
    const runNow = BASE_TIME + 10 * DAY_MS;

    for (const scenario of [
      { name: 'missing expected bucket', expected: null as string | null, reply: 'lody-ec' },
      { name: 'expected bucket is lody', expected: 'lody', reply: 'lody' },
      { name: 'reply bucket is lody', expected: 'lody-ec', reply: 'lody' },
      { name: 'reply bucket differs from transport', expected: 'lody-ec', reply: 'lody-ec-2' },
    ]) {
      const meta = makeEncryptedMeta({
        enabledAt: BASE_TIME - DAY_MS,
        entries: [[['e', 'session-s1'], false, BASE_TIME]],
      });
      let fetchCalled = false;
      const runner = createSessionStreamGcRunner({
        workspaceId: ws,
        convexSiteUrl: 'https://convex.example.test',
        meta,
        isEnabled: () => true,
        isEncryptedWorkspace: () => true,
        getWorkspaceRole: () => 'owner',
        getBearerCredential: () => null,
        getEncryptedRole: () => 'owner',
        getExpectedEncryptedBucketId: () => scenario.expected,
        isEncryptedReady: () => true,
        fetchEncryptedGcToken: async () => ({
          ok: true,
          token: makeTestJwt(Math.floor(runNow / 1000), 'enc-1'),
          bucketId: scenario.reply,
          gatewayBaseUrl: 'https://streams.example.test',
          expiresIn: 300,
          expiresAt: runNow + 300_000,
        }),
        now: () => runNow,
        random: () => 0,
        sleep: async () => {},
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response(null, { status: 500 });
        },
      });
      const res = await runner.runOnce();
      expect(res.cleanedSessions, scenario.name).toBe(0);
      expect(fetchCalled, scenario.name).toBe(false);
      expect(meta.getEntry(getSessionGcCleanedKey('s1')), scenario.name).toBeUndefined();
    }
  });

  it('enforces verified encrypted role (never getWorkspaceRole) and re-checks before delete', async () => {
    const ws = 'ws_enc_role';
    const runNow = BASE_TIME + 10 * DAY_MS;

    // Role is null/member/guest -> never runs even if getWorkspaceRole says 'owner'
    for (const badRole of [null, 'member', 'guest'] as const) {
      const meta = makeEncryptedMeta({
        enabledAt: BASE_TIME - DAY_MS,
        entries: [[['e', 'session-s1'], false, BASE_TIME]],
      });
      let tokenCalled = false;
      const res = await createSessionStreamGcRunner({
        workspaceId: ws,
        convexSiteUrl: 'https://convex.example.test',
        meta,
        isEnabled: () => true,
        isEncryptedWorkspace: () => true,
        getWorkspaceRole: () => 'owner',
        getBearerCredential: () => null,
        getEncryptedRole: () => badRole,
        getExpectedEncryptedBucketId: () => 'lody-ec',
        isEncryptedReady: () => true,
        fetchEncryptedGcToken: async () => {
          tokenCalled = true;
          return { ok: false, kind: 'error', reason: 'should_not_call' };
        },
        now: () => runNow,
        random: () => 0,
        sleep: async () => {},
      }).runOnce();
      expect(res.status).toBe('skipped');
      expect(tokenCalled).toBe(false);
    }

    // Role drops from owner -> member right before delete request (during final syncCloudMeta)
    let role: 'owner' | 'admin' | 'member' | 'guest' | null = 'owner';
    let syncCount = 0;
    let deleteCalled = false;
    const meta = makeEncryptedMeta({
      enabledAt: BASE_TIME - DAY_MS,
      entries: [[['e', 'session-s1'], false, BASE_TIME]],
    });
    meta.onSyncCloudMeta = async () => {
      syncCount += 1;
      if (syncCount === 2) {
        // Second syncCloudMeta is right before POST /streams/delete
        role = 'member';
      }
      return true;
    };

    const res = await createSessionStreamGcRunner({
      workspaceId: ws,
      convexSiteUrl: 'https://convex.example.test',
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => true,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => null,
      getEncryptedRole: () => role,
      getExpectedEncryptedBucketId: () => 'lody-ec',
      isEncryptedReady: () => true,
      fetchEncryptedGcToken: async () => ({
        ok: true,
        token: makeTestJwt(Math.floor(runNow / 1000), 'enc-1'),
        bucketId: 'lody-ec',
        gatewayBaseUrl: 'https://streams.example.test',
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
            headers: { 'Stream-Next-Offset': '00000000000000000001' },
          });
        }
        if (method === 'POST' && input.includes('/streams/delete')) {
          deleteCalled = true;
          return new Response(JSON.stringify({ deleted: [], conflicts: [], notFound: [] }), {
            status: 200,
          });
        }
        throw new Error(`Unexpected ${method} ${input}`);
      },
    }).runOnce();

    expect(res.status).toBe('skipped');
    expect(res.reason).toBe('insufficient_role');
    expect(deleteCalled).toBe(false);
    expect(meta.getEntry(getSessionGcCleanedKey('s1'))).toBeUndefined();
  });

  it('blocks deletion and cleaned record when isEncryptedReady becomes false (missing key / epoch change)', async () => {
    const ws = 'ws_enc_ready';
    const runNow = BASE_TIME + 10 * DAY_MS;
    let ready = true;
    let syncCount = 0;
    let deleteCalled = false;
    const meta = makeEncryptedMeta({
      enabledAt: BASE_TIME - DAY_MS,
      entries: [[['e', 'session-s1'], false, BASE_TIME]],
    });
    meta.onSyncCloudMeta = async () => {
      syncCount += 1;
      if (syncCount === 2) ready = false;
      return true;
    };

    const res = await createSessionStreamGcRunner({
      workspaceId: ws,
      convexSiteUrl: 'https://convex.example.test',
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => true,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => null,
      getEncryptedRole: () => 'owner',
      getExpectedEncryptedBucketId: () => 'lody-ec',
      isEncryptedReady: () => ready,
      fetchEncryptedGcToken: async () => ({
        ok: true,
        token: makeTestJwt(Math.floor(runNow / 1000), 'enc-1'),
        bucketId: 'lody-ec',
        gatewayBaseUrl: 'https://streams.example.test',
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
            headers: { 'Stream-Next-Offset': '00000000000000000001' },
          });
        }
        if (method === 'POST' && input.includes('/streams/delete')) {
          deleteCalled = true;
        }
        return new Response(null, { status: 500 });
      },
    }).runOnce();

    expect(res.status).toBe('skipped');
    expect(res.reason).toBe('e2ee_not_ready');
    expect(deleteCalled).toBe(false);
    expect(meta.getEntry(getSessionGcCleanedKey('s1'))).toBeUndefined();
  });

  it('handles stream_gc_not_enabled, e2ee_stream_gc_forbidden, and older host without encrypted token method quietly', async () => {
    const ws = 'ws_enc_errors';
    const runNow = BASE_TIME + 10 * DAY_MS;

    // Older host without fetchEncryptedGcToken -> quiet skip
    const meta1 = makeEncryptedMeta({
      enabledAt: BASE_TIME - DAY_MS,
      entries: [[['e', 'session-s1'], false, BASE_TIME]],
    });
    const resOlder = await createSessionStreamGcRunner({
      workspaceId: ws,
      convexSiteUrl: 'https://convex.example.test',
      meta: meta1,
      isEnabled: () => true,
      isEncryptedWorkspace: () => true,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => null,
      getEncryptedRole: () => 'owner',
      getExpectedEncryptedBucketId: () => 'lody-ec',
      isEncryptedReady: () => true,
      now: () => runNow,
      random: () => 0,
      sleep: async () => {},
    }).runOnce();
    expect(resOlder.status).toBe('skipped');
    expect(resOlder.reason).toBe('encrypted_unsupported');

    // stream_gc_not_enabled -> not_enabled with backoff
    const resOff = await createSessionStreamGcRunner({
      workspaceId: ws,
      convexSiteUrl: 'https://convex.example.test',
      meta: meta1,
      isEnabled: () => true,
      isEncryptedWorkspace: () => true,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => null,
      getEncryptedRole: () => 'owner',
      getExpectedEncryptedBucketId: () => 'lody-ec',
      isEncryptedReady: () => true,
      fetchEncryptedGcToken: async () => ({
        ok: false,
        kind: 'not_enabled',
        reason: 'stream_gc_not_enabled',
      }),
      now: () => runNow,
      random: () => 0,
      sleep: async () => {},
    }).runOnce();
    expect(resOff.status).toBe('not_enabled');
    expect(resOff.backoffMs).toBeGreaterThan(0);

    // e2ee_stream_gc_forbidden -> forbidden
    const resForbidden = await createSessionStreamGcRunner({
      workspaceId: ws,
      convexSiteUrl: 'https://convex.example.test',
      meta: meta1,
      isEnabled: () => true,
      isEncryptedWorkspace: () => true,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => null,
      getEncryptedRole: () => 'owner',
      getExpectedEncryptedBucketId: () => 'lody-ec',
      isEncryptedReady: () => true,
      fetchEncryptedGcToken: async () => ({
        ok: false,
        kind: 'forbidden',
        reason: 'e2ee_stream_gc_forbidden',
      }),
      now: () => runNow,
      random: () => 0,
      sleep: async () => {},
    }).runOnce();
    expect(resForbidden.status).toBe('forbidden');
  });

  it('ordinary workspace never calls fetchEncryptedGcToken', async () => {
    const ws = 'ws_plain_1';
    const runNow = BASE_TIME + 10 * DAY_MS;
    const meta = makeEncryptedMeta({
      enabledAt: BASE_TIME - DAY_MS,
      entries: [[['e', 'session-s1'], false, BASE_TIME]],
    });
    let encryptedTokenCalled = false;
    const res = await createSessionStreamGcRunner({
      workspaceId: ws,
      convexSiteUrl: 'https://convex.example.test',
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'plain-bearer',
      fetchEncryptedGcToken: async () => {
        encryptedTokenCalled = true;
        return { ok: false, kind: 'error', reason: 'must_not_be_called' };
      },
      now: () => runNow,
      random: () => 0,
      sleep: async () => {},
      fetchImpl: async (input, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (input.endsWith('/api/loro-streams/stream-gc-token')) {
          return new Response(
            JSON.stringify({
              token: makeTestJwt(Math.floor(runNow / 1000), 'enc-1'),
              expiresIn: 300,
              gatewayBaseUrl: 'https://streams.example.test',
            }),
            { status: 200 }
          );
        }
        if (method === 'HEAD') return new Response(null, { status: 404 });
        throw new Error(`Unexpected ${method} ${input}`);
      },
    }).runOnce();
    expect(res.status).toBe('completed');
    expect(encryptedTokenCalled).toBe(false);
  });

  it('fails closed in encrypted workspaces if any required encrypted guard hook is omitted', async () => {
    const ws = 'ws_enc_fail_closed';
    const runNow = BASE_TIME + 10 * DAY_MS;

    const baseOpts = () => ({
      workspaceId: ws,
      convexSiteUrl: 'https://convex.example.test',
      meta: makeEncryptedMeta({
        enabledAt: BASE_TIME - DAY_MS,
        entries: [[['e', 'session-s1'], false, BASE_TIME]],
      }),
      isEnabled: () => true,
      isEncryptedWorkspace: () => true,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'unused',
      getEncryptedRole: () => 'owner' as const,
      getExpectedEncryptedBucketId: () => 'lody-ec',
      isEncryptedReady: () => true,
      fetchEncryptedGcToken: async () => ({
        ok: true as const,
        token: makeTestJwt(Math.floor(runNow / 1000), 'fc'),
        bucketId: 'lody-ec',
        gatewayBaseUrl: 'https://streams.example.test',
        expiresIn: 300,
        expiresAt: runNow + 300_000,
      }),
      now: () => runNow,
      random: () => 0,
      sleep: async () => {},
    });

    for (const omitted of [
      'isEncryptedReady',
      'getExpectedEncryptedBucketId',
      'getEncryptedRole',
      'fetchEncryptedGcToken',
    ] as const) {
      let fetchCalled = false;
      const opts: Record<string, unknown> = {
        ...baseOpts(),
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response(null, { status: 404 });
        },
      };
      delete opts[omitted];
      const res = await createSessionStreamGcRunner(
        opts as unknown as Parameters<typeof createSessionStreamGcRunner>[0]
      ).runOnce();
      expect(res.status, `omitted ${omitted}`).toBe('skipped');
      expect(res.reason, `omitted ${omitted}`).toBe('encrypted_unsupported');
      expect(res.backoffMs, `omitted ${omitted}`).toBeUndefined();
      expect(fetchCalled, `omitted ${omitted}`).toBe(false);
    }
  });

  it('writes no cleaned records and sends no further requests when aborted during a delete request', async () => {
    const ws = 'ws_enc_abort_delete';
    const runNow = BASE_TIME + 10 * DAY_MS;
    const meta = makeEncryptedMeta({
      enabledAt: BASE_TIME - DAY_MS,
      entries: [
        [['e', 'session-all-404'], false, BASE_TIME],
        [['e', 'session-in-flight'], false, BASE_TIME],
      ],
    });
    const abortController = new AbortController();
    let deleteRequests = 0;
    let extraRequestsAfterAbort = 0;

    const res = await createSessionStreamGcRunner({
      workspaceId: ws,
      convexSiteUrl: 'https://convex.example.test',
      meta,
      isEnabled: () => true,
      isEncryptedWorkspace: () => true,
      getWorkspaceRole: () => null,
      getBearerCredential: () => null,
      getEncryptedRole: () => 'owner',
      getExpectedEncryptedBucketId: () => 'lody-ec',
      isEncryptedReady: () => true,
      fetchEncryptedGcToken: async () => ({
        ok: true,
        token: makeTestJwt(Math.floor(runNow / 1000), 'ab-1'),
        bucketId: 'lody-ec',
        gatewayBaseUrl: 'https://streams.example.test',
        expiresIn: 300,
        expiresAt: runNow + 300_000,
      }),
      now: () => runNow,
      random: () => 0,
      sleep: async () => {},
      fetchImpl: async (input, init) => {
        if (abortController.signal.aborted) {
          extraRequestsAfterAbort += 1;
        }
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'HEAD') {
          if (input.endsWith(encodeURIComponent(`${ws}:s:in-flight`))) {
            return new Response(null, {
              status: 200,
              headers: { 'Stream-Next-Offset': '00000000000000000010' },
            });
          }
          return new Response(null, { status: 404 });
        }
        if (method === 'POST' && input.includes('/streams/delete')) {
          deleteRequests += 1;
          // Abort fires while the delete HTTP request is in flight, before response returns
          abortController.abort(new Error('e2ee_closed'));
          return new Response(
            JSON.stringify({
              deleted: ['s:in-flight'],
              conflicts: [],
              notFound: [],
              freedBytes: 64,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        throw new Error(`Unexpected ${method} ${input}`);
      },
    }).runOnce(abortController.signal);

    expect(res.status).toBe('aborted');
    expect(deleteRequests).toBe(1);
    expect(extraRequestsAfterAbort).toBe(0);
    expect(meta.getEntry(getSessionGcCleanedKey('all-404'))).toBeUndefined();
    expect(meta.getEntry(getSessionGcCleanedKey('in-flight'))).toBeUndefined();
  });
});
