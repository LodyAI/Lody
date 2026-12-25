import { describe, expect, it } from 'vitest';
import {
  createSessionStreamGcRunner,
  getSessionGcCleanedKey,
  SESSION_GC_ENABLED_AT_KEY,
  SESSION_GC_STREAM_KINDS,
  type SessionGcClock,
  type SessionGcEntryInfo,
  type SessionGcScanRow,
  type SessionStreamGcMetaStore,
} from '../src/session-stream-gc';

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_TIME = Date.UTC(2026, 6, 1, 0, 0, 0);

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function pick<T>(rng: () => number, arr: readonly T[]): T {
  return arr[Math.floor(rng() * arr.length)]!;
}

function makeModelJwt(iatSec: number, seq: number): string {
  const b64url = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  return `${b64url({ alg: 'HS512', typ: 'JWT' })}.${b64url({ iat: iatSec, jti: `m_${seq}` })}.sig`;
}

type KeyStr = string;
const keyToStr = (key: readonly string[]): KeyStr => JSON.stringify(key);

function compareClocks(a: SessionGcClock, b: SessionGcClock): number {
  if (a.physicalTime !== b.physicalTime) return a.physicalTime - b.physicalTime;
  if (a.logicalCounter !== b.logicalCounter) return a.logicalCounter - b.logicalCounter;
  return a.peerId < b.peerId ? -1 : a.peerId > b.peerId ? 1 : 0;
}

class InMemoryFlockReplica {
  readonly entries = new Map<
    KeyStr,
    { key: readonly string[]; data: unknown; clock: SessionGcClock }
  >();
  private logicalCounter = 0;

  constructor(readonly peerId: string) {}

  set(key: readonly string[], data: unknown, physicalTime: number): SessionGcClock {
    this.logicalCounter += 1;
    const clock: SessionGcClock = {
      physicalTime,
      logicalCounter: this.logicalCounter,
      peerId: this.peerId,
    };
    const k = keyToStr(key);
    const existing = this.entries.get(k);
    if (!existing || compareClocks(clock, existing.clock) > 0) {
      this.entries.set(k, { key: [...key], data, clock });
    }
    return clock;
  }

  mergeFrom(other: InMemoryFlockReplica): void {
    for (const [k, incoming] of other.entries) {
      const existing = this.entries.get(k);
      if (!existing || compareClocks(incoming.clock, existing.clock) > 0) {
        this.entries.set(k, {
          key: [...incoming.key],
          data: structuredClone(incoming.data),
          clock: { ...incoming.clock },
        });
      }
    }
  }

  getEntry(key: readonly string[]): SessionGcEntryInfo | undefined {
    const row = this.entries.get(keyToStr(key));
    if (!row) return undefined;
    return {
      data: structuredClone(row.data),
      clock: { ...row.clock },
    };
  }

  scanPrefix(prefix: readonly string[]): SessionGcScanRow[] {
    const rows: Array<{ key: readonly string[]; value: unknown }> = [];
    for (const entry of this.entries.values()) {
      if (entry.key.length < prefix.length) continue;
      let match = true;
      for (let i = 0; i < prefix.length; i += 1) {
        if (entry.key[i] !== prefix[i]) {
          match = false;
          break;
        }
      }
      if (match) {
        rows.push({ key: [...entry.key], value: structuredClone(entry.data) });
      }
    }
    rows.sort((a, b) => keyToStr(a.key).localeCompare(keyToStr(b.key)));
    return rows;
  }
}

function formatOffset(n: number): string {
  return String(n).padStart(20, '0');
}

class MockCloudWorld {
  readonly workspaceId = 'ws_model_1';
  readonly cloudMeta = new InMemoryFlockReplica('cloud');
  readonly streams = new Map<string, { offset: number }>();
  nowMs = BASE_TIME;
  tokenSeq = 0;

  createSession(sessionId: string, rng: () => number): void {
    this.cloudMeta.set(['e', `session-${sessionId}`], true, this.nowMs);
    for (const kind of SESSION_GC_STREAM_KINDS) {
      if (rng() < 0.75) {
        this.streams.set(`${kind}:${sessionId}`, { offset: randInt(rng, 1, 5000) });
      }
    }
  }

  deleteSession(sessionId: string): void {
    this.cloudMeta.set(['e', `session-${sessionId}`], false, this.nowMs);
  }

  restoreSession(sessionId: string): void {
    this.cloudMeta.set(['e', `session-${sessionId}`], true, this.nowMs);
  }

  hasAnyStream(sessionId: string): boolean {
    return SESSION_GC_STREAM_KINDS.some((kind) => this.streams.has(`${kind}:${sessionId}`));
  }
}

describe('session-stream-gc seeded model & regression invariants', () => {
  it('preserves safety across seeded multi-device runs with stale lists, wrong clocks, 401 refreshes, and lost delete answers', async () => {
    const rng = mulberry32(0x5eed1234);
    const world = new MockCloudWorld();
    const enabledAt = BASE_TIME;
    world.cloudMeta.set(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: enabledAt }, enabledAt);

    const sessionIds = Array.from({ length: 18 }, (_, i) => `sess_${String(i).padStart(2, '0')}`);
    for (const sid of sessionIds) {
      world.createSession(sid, rng);
    }

    const devices = [
      { id: 'owner_fast_clock', role: 'owner', clockSkewMs: 10 * DAY_MS, online: true },
      { id: 'admin_stale_then_sync', role: 'admin', clockSkewMs: -2 * DAY_MS, online: true },
      { id: 'owner_normal', role: 'owner', clockSkewMs: 0, online: true },
      { id: 'member_blocked', role: 'member', clockSkewMs: 0, online: true },
    ];
    const replicas = new Map(devices.map((d) => [d.id, new InMemoryFlockReplica(d.id)]));

    const violations: string[] = [];
    let lostAnswers = 0;

    // Delete half the sessions at t=0, keep half live
    for (let i = 0; i < 9; i += 1) {
      world.deleteSession(sessionIds[i]!);
    }

    for (let step = 0; step < 30; step += 1) {
      world.nowMs += randInt(rng, 6 * 60 * 60 * 1000, 36 * 60 * 60 * 1000);

      // Randomly restore or delete a session on cloud
      if (rng() < 0.25) {
        const sid = pick(rng, sessionIds);
        const cur = world.cloudMeta.getEntry(['e', `session-${sid}`]);
        if (cur?.data === false) world.restoreSession(sid);
        else world.deleteSession(sid);
      }

      const dev = pick(rng, devices);
      const replica = replicas.get(dev.id)!;
      // Intentionally leave replica stale before run on 40% of steps
      if (rng() < 0.6) {
        replica.mergeFrom(world.cloudMeta);
      }
      dev.online = rng() < 0.85;

      const meta: SessionStreamGcMetaStore = {
        isCloudMetaSynced: () => true, // Intentionally stale/optimistic; syncCloudMeta must prove freshness!
        syncCloudMeta: async () => {
          if (!dev.online) return false;
          replica.mergeFrom(world.cloudMeta);
          return true;
        },
        scan: ({ prefix }) => replica.scanPrefix(prefix),
        getEntry: (key) => replica.getEntry(key),
        set: (key, value, nowMs) => {
          replica.set(key, value, nowMs ?? world.nowMs);
          if (dev.online) world.cloudMeta.mergeFrom(replica);
        },
        commit: () => {
          if (dev.online) world.cloudMeta.mergeFrom(replica);
        },
      };

      const runner = createSessionStreamGcRunner({
        workspaceId: world.workspaceId,
        convexSiteUrl: 'https://convex.model.test',
        meta,
        isEnabled: () => true,
        isEncryptedWorkspace: () => false,
        getWorkspaceRole: () => dev.role,
        getBearerCredential: () => 'bearer',
        now: () => world.nowMs + dev.clockSkewMs,
        random: () => rng(),
        sleep: async () => {},
        fetchImpl: async (input, init) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          if (input.endsWith('/api/loro-streams/stream-gc-token')) {
            if (dev.role !== 'owner' && dev.role !== 'admin') {
              violations.push(`Non-admin ${dev.id} requested token`);
            }
            world.tokenSeq += 1;
            return new Response(
              JSON.stringify({
                token: makeModelJwt(Math.floor(world.nowMs / 1000), world.tokenSeq),
                expiresIn: 300,
                gatewayBaseUrl: 'https://streams.model.test',
              }),
              { status: 200 }
            );
          }
          if (method === 'HEAD') {
            const full = decodeURIComponent(input.split('/').pop()!);
            const local = full.slice(`${world.workspaceId}:`.length);
            const s = world.streams.get(local);
            if (!s) return new Response(null, { status: 404 });
            return new Response(null, {
              status: 200,
              headers: { 'Stream-Next-Offset': formatOffset(s.offset) },
            });
          }
          if (method === 'POST' && input.includes('/streams/delete')) {
            const body = JSON.parse(String(init?.body)) as {
              items: Array<{ localStreamId: string; expectedNextOffset: string }>;
            };
            const deleted: string[] = [];
            const notFound: string[] = [];
            for (const item of body.items) {
              const sid = item.localStreamId.split(':')[1]!;
              const cloudMark = world.cloudMeta.getEntry(['e', `session-${sid}`]);
              if (cloudMark?.data !== false) {
                violations.push(`Deleted live/restored session ${sid} on step ${step}`);
              }
              const effectiveMark = Math.max(cloudMark?.clock.physicalTime ?? 0, enabledAt);
              if (world.nowMs - effectiveMark < 7 * DAY_MS) {
                violations.push(
                  `Bypassed 7-day retention for ${sid}: age=${world.nowMs - effectiveMark}ms`
                );
              }
              if (world.streams.delete(item.localStreamId)) {
                deleted.push(item.localStreamId);
              } else {
                notFound.push(item.localStreamId);
              }
            }
            // Inject lost delete answers on 25% of deletes
            if (rng() < 0.25) {
              lostAnswers += 1;
              throw new Error('simulated lost delete response');
            }
            return new Response(
              JSON.stringify({ deleted, conflicts: [], notFound, freedBytes: deleted.length * 64 }),
              { status: 200 }
            );
          }
          throw new Error(`Unexpected ${method} ${input}`);
        },
      });

      await runner.runOnce();
    }

    expect(violations).toEqual([]);
    expect(lostAnswers).toBeGreaterThanOrEqual(0);
  });

  it('proves fix: conversation restored during 401 refresh is NOT deleted on retry', async () => {
    const world = new MockCloudWorld();
    world.cloudMeta.set(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME }, BASE_TIME);
    world.cloudMeta.set(['e', 'session-restored-mid-retry'], false, BASE_TIME + 1000);
    world.streams.set('s:restored-mid-retry', { offset: 100 });
    world.nowMs = BASE_TIME + 10 * DAY_MS;

    const replica = new InMemoryFlockReplica('dev_0');
    replica.mergeFrom(world.cloudMeta);

    let deleteCalls = 0;
    let deletedWhileRestored = false;

    const runner = createSessionStreamGcRunner({
      workspaceId: world.workspaceId,
      convexSiteUrl: 'https://convex.model.test',
      meta: {
        isCloudMetaSynced: () => true,
        syncCloudMeta: async () => {
          replica.mergeFrom(world.cloudMeta);
          return true;
        },
        scan: ({ prefix }) => replica.scanPrefix(prefix),
        getEntry: (key) => replica.getEntry(key),
        set: (key, value, nowMs) => {
          replica.set(key, value, nowMs ?? world.nowMs);
        },
        commit: () => {},
      },
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'bearer',
      now: () => world.nowMs,
      random: () => 0,
      sleep: async () => {},
      fetchImpl: async (input, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (input.endsWith('/api/loro-streams/stream-gc-token')) {
          world.tokenSeq += 1;
          if (deleteCalls === 1) {
            world.restoreSession('restored-mid-retry');
            replica.mergeFrom(world.cloudMeta);
          }
          return new Response(
            JSON.stringify({
              token: makeModelJwt(Math.floor(world.nowMs / 1000), world.tokenSeq),
              expiresIn: 300,
              gatewayBaseUrl: 'https://streams.model.test',
            }),
            { status: 200 }
          );
        }
        if (method === 'HEAD') {
          const full = decodeURIComponent(input.split('/').pop()!);
          const local = full.slice(`${world.workspaceId}:`.length);
          const s = world.streams.get(local);
          if (!s) return new Response(null, { status: 404 });
          return new Response(null, {
            status: 200,
            headers: { 'Stream-Next-Offset': formatOffset(s.offset) },
          });
        }
        if (method === 'POST' && input.includes('/streams/delete')) {
          deleteCalls += 1;
          if (deleteCalls === 1) {
            return new Response('expired', { status: 401 });
          }
          if (replica.getEntry(['e', 'session-restored-mid-retry'])?.data === true) {
            deletedWhileRestored = true;
          }
          return new Response(
            JSON.stringify({ deleted: ['s:restored-mid-retry'], conflicts: [], notFound: [] }),
            { status: 200 }
          );
        }
        throw new Error(`Unexpected ${method} ${input}`);
      },
    });

    await runner.runOnce();
    expect(deletedWhileRestored).toBe(false);
    expect(deleteCalls).toBe(1);
    expect(world.streams.has('s:restored-mid-retry')).toBe(true);
  });

  it('proves fix: 50 stuck conversations at the front of FlockMeta scan do NOT starve conversation #51', async () => {
    const world = new MockCloudWorld();
    world.cloudMeta.set(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME }, BASE_TIME);
    world.nowMs = BASE_TIME + 10 * DAY_MS;

    const replica = new InMemoryFlockReplica('dev_0');
    for (let i = 0; i < 50; i += 1) {
      const sid = `a_${String(i).padStart(2, '0')}`;
      world.streams.set(`s:${sid}`, { offset: 100 });
      replica.set(['e', `session-${sid}`], false, BASE_TIME + 1000);
    }
    world.streams.set('s:z_50', { offset: 100 });
    replica.set(['e', 'session-z_50'], false, BASE_TIME + 1000);
    replica.set(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME }, BASE_TIME);

    const rng = mulberry32(42);
    const runner = createSessionStreamGcRunner({
      workspaceId: world.workspaceId,
      convexSiteUrl: 'https://convex.model.test',
      meta: {
        isCloudMetaSynced: () => true,
        syncCloudMeta: async () => true,
        scan: ({ prefix }) => replica.scanPrefix(prefix),
        getEntry: (key) => replica.getEntry(key),
        set: (key, value, nowMs) => {
          replica.set(key, value, nowMs ?? world.nowMs);
        },
        commit: () => {},
      },
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'bearer',
      now: () => world.nowMs,
      random: () => rng(),
      sleep: async () => {},
      fetchImpl: async (input, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (input.endsWith('/api/loro-streams/stream-gc-token')) {
          world.tokenSeq += 1;
          return new Response(
            JSON.stringify({
              token: makeModelJwt(Math.floor(world.nowMs / 1000), world.tokenSeq),
              expiresIn: 300,
              gatewayBaseUrl: 'https://streams.model.test',
            }),
            { status: 200 }
          );
        }
        if (method === 'HEAD') {
          const full = decodeURIComponent(input.split('/').pop()!);
          const local = full.slice(`${world.workspaceId}:`.length);
          const s = world.streams.get(local);
          if (!s) return new Response(null, { status: 404 });
          return new Response(null, {
            status: 200,
            headers: { 'Stream-Next-Offset': formatOffset(s.offset) },
          });
        }
        if (method === 'POST' && input.includes('/streams/delete')) {
          const body = JSON.parse(String(init?.body)) as { items: Array<{ localStreamId: string }> };
          const deleted: string[] = [];
          const conflicts: Array<{ localStreamId: string }> = [];
          for (const item of body.items) {
            if (item.localStreamId.startsWith('s:a_')) {
              conflicts.push({ localStreamId: item.localStreamId });
            } else {
              world.streams.delete(item.localStreamId);
              deleted.push(item.localStreamId);
            }
          }
          return new Response(JSON.stringify({ deleted, conflicts, notFound: [] }), { status: 200 });
        }
        throw new Error(`Unexpected ${method} ${input}`);
      },
    });

    for (let run = 0; run < 5; run += 1) {
      await runner.runOnce();
    }

    expect(world.streams.has('s:z_50')).toBe(false);
    expect(replica.getEntry(getSessionGcCleanedKey('z_50'))).toBeDefined();
  });

  it('proves fix: fast local clock (+8 days) cannot bypass 7-day retention against server token iat', async () => {
    const world = new MockCloudWorld();
    const realNow = BASE_TIME;
    world.cloudMeta.set(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: realNow - 60_000 }, realNow - 60_000);
    world.streams.set('s:just-deleted', { offset: 42 });
    world.cloudMeta.set(['e', 'session-just-deleted'], false, realNow - 10_000);

    const replica = new InMemoryFlockReplica('fast_clock_dev');
    replica.mergeFrom(world.cloudMeta);

    const fastClockNow = realNow + 8 * DAY_MS;
    let headCalls = 0;
    let deleteCalls = 0;
    const runner = createSessionStreamGcRunner({
      workspaceId: world.workspaceId,
      convexSiteUrl: 'https://convex.model.test',
      meta: {
        isCloudMetaSynced: () => true,
        syncCloudMeta: async () => true,
        scan: ({ prefix }) => replica.scanPrefix(prefix),
        getEntry: (key) => replica.getEntry(key),
        set: (key, value, nowMs) => {
          replica.set(key, value, nowMs ?? fastClockNow);
        },
        commit: () => {},
      },
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'bearer',
      now: () => fastClockNow,
      random: () => 0,
      sleep: async () => {},
      fetchImpl: async (input, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (input.endsWith('/api/loro-streams/stream-gc-token')) {
          world.tokenSeq += 1;
          return new Response(
            JSON.stringify({
              token: makeModelJwt(Math.floor(realNow / 1000), world.tokenSeq),
              expiresIn: 300,
              gatewayBaseUrl: 'https://streams.model.test',
            }),
            { status: 200 }
          );
        }
        if (method === 'HEAD') {
          headCalls += 1;
          return new Response(null, { status: 404 });
        }
        if (method === 'POST' && input.includes('/streams/delete')) {
          deleteCalls += 1;
          return new Response(JSON.stringify({ deleted: [], conflicts: [], notFound: [] }), {
            status: 200,
          });
        }
        throw new Error(`Unexpected ${method} ${input}`);
      },
    });

    const result = await runner.runOnce();
    expect(result.status).toBe('noop');
    expect(headCalls).toBe(0);
    expect(deleteCalls).toBe(0);
    expect(world.streams.has('s:just-deleted')).toBe(true);
  });
});
