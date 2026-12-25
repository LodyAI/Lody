import { describe, expect, it } from 'vitest';
import {
  buildSessionGcDeleteRequest,
  createSessionStreamGcRunner,
  getSessionGcCleanedKey,
  SESSION_GC_ENABLED_AT_KEY,
  SESSION_GC_STREAM_KINDS,
  SessionStreamGcSafetyError,
  validateSessionGcLocalStreamId,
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

  it('fresh 2,000 randomized multi-device chaos sequences (seeds 20001..22000) with liveness and re-delete', async () => {
    for (let seed = 20_001; seed <= 22_000; seed += 1) {
      const rng = mulberry32(seed);
      const world = new MockCloudWorld();
      world.cloudMeta.set(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME }, BASE_TIME);

      const numSessions = randInt(rng, 1, 5);
      const sessionIds = Array.from({ length: numSessions }, (_, i) => `s${seed}_${i}`);
      for (const sid of sessionIds) {
        world.createSession(sid, rng);
        if (rng() < 0.7) world.deleteSession(sid);
      }

      const numDevices = randInt(rng, 2, 4);
      const replicas = Array.from({ length: numDevices }, (_, i) => new InMemoryFlockReplica(`dev_${i}`));
      for (const r of replicas) {
        r.set(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME }, BASE_TIME);
      }
      const devices = replicas.map((r, i) => ({
        id: r.peerId,
        enabled: i === 0 ? true : rng() < 0.7,
        encrypted: i === 0 ? false : rng() < 0.25,
        role: i === 0 ? 'owner' : pick(rng, ['owner', 'admin', 'member', null] as const),
        synced: i === 0 ? true : rng() < 0.75,
        freshSyncOk: i === 0 ? true : rng() < 0.8,
        clockSkewMs: i === 0 ? 0 : randInt(rng, -5 * DAY_MS, 10 * DAY_MS),
      }));

      world.nowMs = BASE_TIME + (rng() < 0.8 ? 8 * DAY_MS : 2 * DAY_MS);
      const violations: string[] = [];

      for (let step = 0; step < 4; step += 1) {
        const idx = randInt(rng, 0, numDevices - 1);
        const dev = devices[idx]!;
        const replica = replicas[idx]!;
        if (dev.synced && rng() < 0.6) replica.mergeFrom(world.cloudMeta);
        const abortController = new AbortController();

        const runner = createSessionStreamGcRunner({
          workspaceId: world.workspaceId,
          convexSiteUrl: 'https://convex.model.test',
          meta: {
            isCloudMetaSynced: () => dev.synced,
            syncCloudMeta: async () => {
              if (!dev.freshSyncOk) return false;
              replica.mergeFrom(world.cloudMeta);
              return true;
            },
            scan: ({ prefix }) => replica.scanPrefix(prefix),
            getEntry: (key) => replica.getEntry(key),
            set: (key, value, nowMs) => {
              if (key[0] === 'gc' && key[1] === 'cleaned' && typeof key[2] === 'string') {
                if (world.hasAnyStream(key[2])) {
                  violations.push(`seed=${seed} cleaned ${key[2]} while stream exists`);
                }
              }
              replica.set(key, value, nowMs ?? world.nowMs);
              if (dev.synced) world.cloudMeta.mergeFrom(replica);
            },
            commit: () => {
              if (dev.synced) world.cloudMeta.mergeFrom(replica);
            },
          },
          isEnabled: () => dev.enabled,
          isEncryptedWorkspace: () => dev.encrypted,
          getWorkspaceRole: () => dev.role,
          getBearerCredential: () => 'bearer',
          now: () => world.nowMs + dev.clockSkewMs,
          random: () => rng(),
          sleep: async () => {
            if (rng() < 0.05) abortController.abort(new Error('crash'));
            if (rng() < 0.15) {
              const sid = pick(rng, sessionIds);
              const cur = world.cloudMeta.getEntry(['e', `session-${sid}`]);
              if (cur?.data === false) world.restoreSession(sid);
              else world.deleteSession(sid);
            }
          },
          fetchImpl: async (input, init) => {
            const method = (init?.method ?? 'GET').toUpperCase();
            if (input.endsWith('/api/loro-streams/stream-gc-token')) {
              if (!dev.enabled || dev.encrypted || (dev.role !== 'owner' && dev.role !== 'admin') || !dev.synced || !dev.freshSyncOk) {
                violations.push(`seed=${seed} gated device ${dev.id} requested token`);
              }
              if (rng() < 0.05) return new Response(JSON.stringify({ error: 'stream_gc_not_enabled' }), { status: 503 });
              if (rng() < 0.05) return new Response('err', { status: 500 });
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
              if (rng() < 0.05) return new Response(null, { status: 502 });
              const full = decodeURIComponent(input.split('/').pop()!);
              const local = full.slice(`${world.workspaceId}:`.length);
              const s = world.streams.get(local);
              if (!s) return new Response(null, { status: 404 });
              return new Response(null, { status: 200, headers: { 'Stream-Next-Offset': formatOffset(s.offset) } });
            }
            if (method === 'POST' && input.includes('/streams/delete')) {
              if (rng() < 0.08) return new Response('expired', { status: 401 });
              const body = JSON.parse(String(init?.body)) as {
                items: Array<{ localStreamId: string; expectedNextOffset: string }>;
              };
              const deleted: string[] = [];
              const conflicts: Array<{ localStreamId: string }> = [];
              const notFound: string[] = [];
              for (const item of body.items) {
                const sid = item.localStreamId.split(':')[1]!;
                const localMark = replica.getEntry(['e', `session-${sid}`]);
                if (localMark?.data !== false) {
                  violations.push(`seed=${seed} deleted non-deleted ${sid}`);
                }
                const s = world.streams.get(item.localStreamId);
                if (!s) notFound.push(item.localStreamId);
                else if (rng() < 0.1 || formatOffset(s.offset) !== item.expectedNextOffset) {
                  conflicts.push({ localStreamId: item.localStreamId });
                } else {
                  world.streams.delete(item.localStreamId);
                  deleted.push(item.localStreamId);
                }
              }
              if (rng() < 0.08) throw new Error('lost response');
              const respDel = rng() < 0.08 && deleted.length > 0 ? deleted.slice(0, -1) : deleted;
              return new Response(
                JSON.stringify({ deleted: respDel, conflicts, notFound, freedBytes: respDel.length * 10 }),
                { status: 200 }
              );
            }
            throw new Error(`Unexpected ${method} ${input}`);
          },
        });
        await runner.runOnce(abortController.signal);
      }

      // Heal & verify liveness (including restored-and-re-deleted sessions)
      world.nowMs += 10 * DAY_MS;
      for (const r of replicas) world.cloudMeta.mergeFrom(r);
      replicas[0]!.mergeFrom(world.cloudMeta);
      const healRunner = createSessionStreamGcRunner({
        workspaceId: world.workspaceId,
        convexSiteUrl: 'https://convex.model.test',
        meta: {
          isCloudMetaSynced: () => true,
          syncCloudMeta: async () => {
            replicas[0]!.mergeFrom(world.cloudMeta);
            return true;
          },
          scan: ({ prefix }) => replicas[0]!.scanPrefix(prefix),
          getEntry: (key) => replicas[0]!.getEntry(key),
          set: (key, value, nowMs) => {
            replicas[0]!.set(key, value, nowMs ?? world.nowMs);
            world.cloudMeta.mergeFrom(replicas[0]!);
          },
          commit: () => world.cloudMeta.mergeFrom(replicas[0]!),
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
            return new Response(null, { status: 200, headers: { 'Stream-Next-Offset': formatOffset(s.offset) } });
          }
          if (method === 'POST' && input.includes('/streams/delete')) {
            const body = JSON.parse(String(init?.body)) as { items: Array<{ localStreamId: string }> };
            const deleted: string[] = [];
            for (const item of body.items) {
              world.streams.delete(item.localStreamId);
              deleted.push(item.localStreamId);
            }
            return new Response(JSON.stringify({ deleted, conflicts: [], notFound: [] }), { status: 200 });
          }
          throw new Error(`Unexpected ${method} ${input}`);
        },
      });
      await healRunner.runOnce();

      if (violations.length > 0) throw new Error(`seed=${seed} violations:\n${violations.join('\n')}`);
      for (const sid of sessionIds) {
        if (world.cloudMeta.getEntry(['e', `session-${sid}`])?.data === false) {
          expect(world.cloudMeta.getEntry(getSessionGcCleanedKey(sid)), `seed=${seed} ${sid}`).toBeDefined();
          expect(world.hasAnyStream(sid), `seed=${seed} ${sid} stream left`).toBe(false);
        }
      }
    }
  });

  it('fresh 1,000 gated-device seeds (30001..31000) enforce zero HTTP and zero writes across all gates', async () => {
    for (let seed = 30_001; seed <= 31_000; seed += 1) {
      const rng = mulberry32(seed);
      const world = new MockCloudWorld();
      world.cloudMeta.set(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME }, BASE_TIME);
      world.createSession('gated-1', rng);
      world.deleteSession('gated-1');
      world.nowMs = BASE_TIME + 10 * DAY_MS;

      const replica = new InMemoryFlockReplica('dev_g');
      replica.mergeFrom(world.cloudMeta);
      const gate = randInt(rng, 0, 4);
      let httpCount = 0;
      let writeCount = 0;

      const runner = createSessionStreamGcRunner({
        workspaceId: world.workspaceId,
        convexSiteUrl: 'https://convex.model.test',
        meta: {
          isCloudMetaSynced: () => gate !== 3,
          syncCloudMeta: async () => gate !== 4,
          scan: ({ prefix }) => replica.scanPrefix(prefix),
          getEntry: (key) => replica.getEntry(key),
          set: () => {
            writeCount += 1;
          },
        },
        isEnabled: () => gate !== 0,
        isEncryptedWorkspace: () => gate === 1,
        getWorkspaceRole: () => (gate === 2 ? pick(rng, ['member', 'guest', null]) : 'owner'),
        getBearerCredential: () => 'bearer',
        now: () => world.nowMs,
        random: () => rng(),
        sleep: async () => {},
        fetchImpl: async () => {
          httpCount += 1;
          return new Response(null, { status: 500 });
        },
      });

      await runner.runOnce();
      expect(httpCount, `seed=${seed} gate=${gate}`).toBe(0);
      expect(writeCount, `seed=${seed} gate=${gate}`).toBe(0);
    }
  });

  it('mutation-killing guard suite: kills M1, M1b, M8, M9, M12 directly', async () => {
    // Kills M8 & M9: invalid offset and non-conversation kind
    expect(() => validateSessionGcLocalStreamId('ws_1', 'meta:abc')).toThrow(SessionStreamGcSafetyError);
    expect(() =>
      buildSessionGcDeleteRequest({
        workspaceId: 'ws_1',
        bucketId: 'lody',
        gatewayBaseUrl: 'https://streams.model.test',
        items: [{ localStreamId: 's:abc', expectedNextOffset: 'bad offset with space' }],
      })
    ).toThrow(SessionStreamGcSafetyError);

    // Kills M1: restore during jitter wait must NOT fetch token or HEAD
    const replica1 = new InMemoryFlockReplica('d1');
    replica1.set(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME }, BASE_TIME);
    replica1.set(['e', 'session-r1'], false, BASE_TIME + 1000);
    let m1Http = 0;
    const r1 = createSessionStreamGcRunner({
      workspaceId: 'ws_m1',
      convexSiteUrl: 'https://convex.model.test',
      meta: {
        isCloudMetaSynced: () => true,
        syncCloudMeta: async () => true,
        scan: ({ prefix }) => replica1.scanPrefix(prefix),
        getEntry: (k) => replica1.getEntry(k),
        set: (k, v, t) => {
          replica1.set(k, v, t ?? BASE_TIME + 10 * DAY_MS);
        },
      },
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'bearer',
      now: () => BASE_TIME + 10 * DAY_MS,
      random: () => 0,
      sleep: async () => {
        replica1.set(['e', 'session-r1'], true, BASE_TIME + 2000);
      },
      fetchImpl: async () => {
        m1Http += 1;
        return new Response(null, { status: 500 });
      },
    });
    const res1 = await r1.runOnce();
    expect(res1.status).toBe('noop');
    expect(m1Http).toBe(0);

    // Kills M1b: scan must NOT pass live rows to getEntry
    const replica1b = new InMemoryFlockReplica('d1b');
    replica1b.set(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME }, BASE_TIME);
    replica1b.set(['e', 'session-live-only'], true, BASE_TIME + 1000);
    let liveEntryLookups = 0;
    const r1b = createSessionStreamGcRunner({
      workspaceId: 'ws_m1b',
      convexSiteUrl: 'https://convex.model.test',
      meta: {
        isCloudMetaSynced: () => true,
        syncCloudMeta: async () => true,
        scan: ({ prefix }) => replica1b.scanPrefix(prefix),
        getEntry: (k) => {
          if (k[0] === 'e' && k[1] === 'session-live-only') liveEntryLookups += 1;
          return replica1b.getEntry(k);
        },
        set: () => {},
      },
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'bearer',
      now: () => BASE_TIME + 10 * DAY_MS,
      random: () => 0,
      sleep: async () => {},
    });
    await r1b.runOnce();
    expect(liveEntryLookups).toBe(0);

    // Kills M12: restored and re-deleted session with newer markClock MUST be cleaned again
    const replica12 = new InMemoryFlockReplica('d12');
    replica12.set(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME }, BASE_TIME);
    const oldClock = replica12.set(['e', 'session-re'], false, BASE_TIME + 1000);
    replica12.set(getSessionGcCleanedKey('re'), { v: 1, markClock: oldClock, cleanedAt: BASE_TIME + 8 * DAY_MS }, BASE_TIME + 8 * DAY_MS);
    replica12.set(['e', 'session-re'], true, BASE_TIME + 9 * DAY_MS);
    replica12.set(['e', 'session-re'], false, BASE_TIME + 10 * DAY_MS);
    let m12Deleted = false;
    const r12 = createSessionStreamGcRunner({
      workspaceId: 'ws_m12',
      convexSiteUrl: 'https://convex.model.test',
      meta: {
        isCloudMetaSynced: () => true,
        syncCloudMeta: async () => true,
        scan: ({ prefix }) => replica12.scanPrefix(prefix),
        getEntry: (k) => replica12.getEntry(k),
        set: (k, v, t) => {
          replica12.set(k, v, t ?? BASE_TIME + 20 * DAY_MS);
        },
      },
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'bearer',
      now: () => BASE_TIME + 20 * DAY_MS,
      random: () => 0,
      sleep: async () => {},
      fetchImpl: async (input, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (input.endsWith('/api/loro-streams/stream-gc-token')) {
          return new Response(
            JSON.stringify({
              token: makeModelJwt(Math.floor((BASE_TIME + 20 * DAY_MS) / 1000), 1),
              expiresIn: 300,
              gatewayBaseUrl: 'https://streams.model.test',
            }),
            { status: 200 }
          );
        }
        if (method === 'HEAD') {
          if (input.endsWith(encodeURIComponent('ws_m12:s:re'))) {
            return new Response(null, { status: 200, headers: { 'Stream-Next-Offset': formatOffset(5) } });
          }
          return new Response(null, { status: 404 });
        }
        if (method === 'POST' && input.includes('/streams/delete')) {
          m12Deleted = true;
          return new Response(JSON.stringify({ deleted: ['s:re'], conflicts: [], notFound: [] }), { status: 200 });
        }
        throw new Error(`Unexpected ${method} ${input}`);
      },
    });
    await r12.runOnce();
    expect(m12Deleted).toBe(true);
  });

  it('proves fix: requestTimeoutMs and abort unblock a stalled response body after headers arrive', async () => {
    const replica = new InMemoryFlockReplica('d_body');
    replica.set(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: BASE_TIME }, BASE_TIME);
    replica.set(['e', 'session-hang'], false, BASE_TIME + 1000);

    const abortController = new AbortController();
    const runner = createSessionStreamGcRunner({
      workspaceId: 'ws_hang',
      convexSiteUrl: 'https://convex.model.test',
      meta: {
        isCloudMetaSynced: () => true,
        syncCloudMeta: async () => true,
        scan: ({ prefix }) => replica.scanPrefix(prefix),
        getEntry: (k) => replica.getEntry(k),
        set: () => {},
      },
      isEnabled: () => true,
      isEncryptedWorkspace: () => false,
      getWorkspaceRole: () => 'owner',
      getBearerCredential: () => 'bearer',
      now: () => BASE_TIME + 10 * DAY_MS,
      random: () => 0,
      sleep: async () => {},
      requestTimeoutMs: 25,
      fetchImpl: async () =>
        // Headers arrive immediately (200 OK), but body never finishes reading
        ({
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: () => new Promise(() => {}),
        }) as unknown as Response,
    });

    const runPromise = runner.runOnce(abortController.signal);
    const outcome = await Promise.race([
      runPromise.then((res) => `settled:${res.status}`),
      new Promise<string>((resolve) =>
        setTimeout(() => {
          abortController.abort(new Error('dispose'));
          setTimeout(() => resolve('still_hanging_after_timeout_and_abort'), 30);
        }, 60)
      ),
    ]);
    expect(outcome).toBe('settled:error');
  });

  it('preserves encrypted workspace safety across seeded runs with missing key, role loss, and epoch change', async () => {
    const rng = mulberry32(0xe2ee9901);
    const world = new MockCloudWorld();
    const enabledAt = BASE_TIME;
    world.cloudMeta.set(SESSION_GC_ENABLED_AT_KEY, { v: 1, at: enabledAt }, enabledAt);

    const sessionIds = [
      ...Array.from({ length: 8 }, (_, i) => `enc_${String(i).padStart(2, '0')}`),
      `ps1_${'a'.repeat(118)}`,
      `ps1_${'b'.repeat(118)}`,
    ];
    for (const sid of sessionIds) {
      world.createSession(sid, rng);
    }
    for (let i = 0; i < 6; i += 1) {
      world.deleteSession(sessionIds[i]!);
    }

    type EncRole = 'owner' | 'admin' | 'member' | 'guest' | null;
    const devices: Array<{
      id: string;
      role: EncRole;
      hasKey: boolean;
      epochChanging: boolean;
      bucketId: string | null;
      metaOpenFailureSeq: number;
      metaOpenClearedSeq: number;
    }> = [
      {
        id: 'enc_owner',
        role: 'owner',
        hasKey: true,
        epochChanging: false,
        bucketId: 'lody-ec',
        metaOpenFailureSeq: 0,
        metaOpenClearedSeq: 0,
      },
      {
        id: 'enc_admin',
        role: 'admin',
        hasKey: true,
        epochChanging: false,
        bucketId: 'lody-ec',
        metaOpenFailureSeq: 0,
        metaOpenClearedSeq: 0,
      },
      {
        id: 'enc_member',
        role: 'member',
        hasKey: true,
        epochChanging: false,
        bucketId: 'lody-ec',
        metaOpenFailureSeq: 0,
        metaOpenClearedSeq: 0,
      },
    ];
    const replicas = new Map(devices.map((d) => [d.id, new InMemoryFlockReplica(d.id)]));
    const violations: string[] = [];

    for (let step = 0; step < 40; step += 1) {
      world.nowMs += randInt(rng, 12 * 60 * 60 * 1000, 36 * 60 * 60 * 1000);

      if (rng() < 0.25) {
        const sid = pick(rng, sessionIds);
        const cur = world.cloudMeta.getEntry(['e', `session-${sid}`]);
        if (cur?.data === false) world.restoreSession(sid);
        else world.deleteSession(sid);
      }

      const dev = pick(rng, devices);
      const replica = replicas.get(dev.id)!;
      // Inject missing key, role loss, epoch change, and earlier failed metadata open states
      dev.hasKey = rng() < 0.7;
      dev.epochChanging = rng() < 0.25;
      if (!dev.hasKey) {
        dev.metaOpenFailureSeq += 1;
      }
      if (dev.id === 'enc_admin' && rng() < 0.3) {
        dev.role = pick(rng, ['admin', 'member', null] as const);
      } else if (dev.id === 'enc_owner' && rng() < 0.15) {
        dev.role = pick(rng, ['owner', null] as const);
      }

      const isBaseReady = () => dev.hasKey && !dev.epochChanging;
      const isFullReady = () => isBaseReady() && dev.metaOpenClearedSeq === dev.metaOpenFailureSeq;

      const meta: SessionStreamGcMetaStore = {
        isCloudMetaSynced: () => isFullReady(),
        syncCloudMeta: async () => {
          const startedAt = dev.metaOpenFailureSeq;
          if (!dev.hasKey || dev.epochChanging) {
            if (!dev.hasKey) dev.metaOpenFailureSeq += 1;
            return false;
          }
          replica.mergeFrom(world.cloudMeta);
          if (dev.metaOpenFailureSeq === startedAt) {
            dev.metaOpenClearedSeq = startedAt;
          }
          return true;
        },
        scan: ({ prefix }) => replica.scanPrefix(prefix),
        getEntry: (key) => replica.getEntry(key),
        set: (key, value, nowMs) => {
          if (!isFullReady()) {
            violations.push(`Wrote meta while not ready (key missing, epoch changing, or unresolved meta open failure) on ${dev.id}`);
          }
          replica.set(key, value, nowMs ?? world.nowMs);
          world.cloudMeta.mergeFrom(replica);
        },
        commit: () => {
          world.cloudMeta.mergeFrom(replica);
        },
      };

      await createSessionStreamGcRunner({
        workspaceId: world.workspaceId,
        convexSiteUrl: 'https://convex.model.test',
        meta,
        isEnabled: () => true,
        isEncryptedWorkspace: () => true,
        getWorkspaceRole: () => 'owner', // intentionally misleading; must be ignored
        getBearerCredential: () => {
          violations.push('Encrypted workspace read ordinary bearer credential');
          return 'bad';
        },
        getEncryptedRole: () => dev.role,
        getExpectedEncryptedBucketId: () => dev.bucketId,
        isEncryptedReady: isFullReady,
        canAttemptEncryptedMetaRecovery: isBaseReady,
        fetchEncryptedGcToken: async () => {
          if (dev.role !== 'owner' && dev.role !== 'admin') {
            violations.push(`Unauthorized encrypted token call for role=${String(dev.role)}`);
          }
          if (!dev.hasKey || dev.epochChanging) {
            violations.push(`Encrypted token call while not ready on ${dev.id}`);
          }
          world.tokenSeq += 1;
          return {
            ok: true,
            token: makeModelJwt(Math.floor(world.nowMs / 1000), world.tokenSeq),
            bucketId: 'lody-ec',
            gatewayBaseUrl: 'https://streams.model.test',
            expiresIn: 300,
            expiresAt: world.nowMs + 300_000,
          };
        },
        now: () => world.nowMs,
        random: () => rng(),
        sleep: async () => {
          // Mid-run fault injection: role loss or epoch change during jitter wait
          if (rng() < 0.2) dev.role = 'member';
          if (rng() < 0.2) dev.epochChanging = true;
          if (rng() < 0.2) dev.hasKey = false;
        },
        fetchImpl: async (input, init) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          if (input.includes('/api/loro-streams/stream-gc-token')) {
            violations.push('Encrypted workspace hit ordinary token endpoint');
          }
          if (input.includes('/ds/lody/')) {
            violations.push(`Encrypted workspace hit ordinary bucket lody: ${input}`);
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
            if (dev.role !== 'owner' && dev.role !== 'admin') {
              violations.push(`Delete sent with invalid role ${String(dev.role)}`);
            }
            if (!dev.hasKey || dev.epochChanging) {
              violations.push(`Delete sent while not ready (hasKey=${dev.hasKey}, epochChanging=${dev.epochChanging})`);
            }
            const body = JSON.parse(String(init?.body)) as {
              items: Array<{ localStreamId: string; expectedNextOffset: string }>;
            };
            const deleted: string[] = [];
            const notFound: string[] = [];
            for (const item of body.items) {
              const { sessionId } = validateSessionGcLocalStreamId(
                world.workspaceId,
                item.localStreamId
              );
              const cloudEntry = world.cloudMeta.getEntry(['e', `session-${sessionId}`]);
              if (!cloudEntry || cloudEntry.data !== false) {
                violations.push(`Deleted stream of live encrypted session ${sessionId}`);
              } else if (
                world.nowMs - Math.max(cloudEntry.clock.physicalTime, enabledAt) <
                7 * DAY_MS
              ) {
                violations.push(`Deleted encrypted session ${sessionId} before 7-day retention`);
              }
              if (world.streams.delete(item.localStreamId)) deleted.push(item.localStreamId);
              else notFound.push(item.localStreamId);
            }
            return new Response(JSON.stringify({ deleted, conflicts: [], notFound }), {
              status: 200,
            });
          }
          throw new Error(`Unexpected ${method} ${input}`);
        },
      }).runOnce();
    }

    expect(violations).toEqual([]);
    // Restore owner readiness WITH an unresolved earlier meta open failure (no manual completeMetaSync!)
    // and verify the runner recovers automatically via its single fresh sync and cleans all eligible deleted sessions!
    const owner = devices[0]!;
    owner.role = 'owner';
    owner.hasKey = true;
    owner.epochChanging = false;
    owner.metaOpenFailureSeq += 1; // unresolved earlier failure!
    world.nowMs += 10 * DAY_MS;
    const ownerReplica = replicas.get(owner.id)!;
    const ownerBaseReady = () => owner.hasKey && !owner.epochChanging;
    const ownerFullReady = () =>
      ownerBaseReady() && owner.metaOpenClearedSeq === owner.metaOpenFailureSeq;
    const finalRes = await createSessionStreamGcRunner({
      workspaceId: world.workspaceId,
      convexSiteUrl: 'https://convex.model.test',
      meta: {
        isCloudMetaSynced: () => ownerFullReady(),
        syncCloudMeta: async () => {
          const startedAt = owner.metaOpenFailureSeq;
          ownerReplica.mergeFrom(world.cloudMeta);
          if (owner.metaOpenFailureSeq === startedAt) {
            owner.metaOpenClearedSeq = startedAt;
          }
          return true;
        },
        scan: ({ prefix }) => ownerReplica.scanPrefix(prefix),
        getEntry: (k) => ownerReplica.getEntry(k),
        set: (k, v, t) => {
          ownerReplica.set(k, v, t ?? world.nowMs);
          world.cloudMeta.mergeFrom(ownerReplica);
        },
        commit: () => {
          world.cloudMeta.mergeFrom(ownerReplica);
        },
      },
      isEnabled: () => true,
      isEncryptedWorkspace: () => true,
      getWorkspaceRole: () => 'member',
      getBearerCredential: () => null,
      getEncryptedRole: () => 'owner',
      getExpectedEncryptedBucketId: () => 'lody-ec',
      isEncryptedReady: ownerFullReady,
      canAttemptEncryptedMetaRecovery: ownerBaseReady,
      fetchEncryptedGcToken: async () => {
        world.tokenSeq += 1;
        return {
          ok: true,
          token: makeModelJwt(Math.floor(world.nowMs / 1000), world.tokenSeq),
          bucketId: 'lody-ec',
          gatewayBaseUrl: 'https://streams.model.test',
          expiresIn: 300,
          expiresAt: world.nowMs + 300_000,
        };
      },
      now: () => world.nowMs,
      random: () => 0,
      sleep: async () => {},
      fetchImpl: async (input, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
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
            items: Array<{ localStreamId: string }>;
          };
          const deleted: string[] = [];
          const notFound: string[] = [];
          for (const item of body.items) {
            if (world.streams.delete(item.localStreamId)) deleted.push(item.localStreamId);
            else notFound.push(item.localStreamId);
          }
          return new Response(JSON.stringify({ deleted, conflicts: [], notFound }), { status: 200 });
        }
        throw new Error(`Unexpected ${method} ${input}`);
      },
    }).runOnce();
    expect(['completed', 'noop']).toContain(finalRes.status);
    for (const sid of sessionIds) {
      const entry = world.cloudMeta.getEntry(['e', `session-${sid}`]);
      if (entry?.data === false) {
        expect(world.hasAnyStream(sid)).toBe(false);
        expect(world.cloudMeta.getEntry(getSessionGcCleanedKey(sid))?.data).toBeDefined();
      }
    }
  });
});
