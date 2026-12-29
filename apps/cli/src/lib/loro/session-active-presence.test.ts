import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, vi } from 'vitest';
import { it } from '@effect/vitest';
import { Effect, Exit, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import {
  encodeProjectPreparationProgress,
  type MachineId,
  type SessionId,
  type SessionStatus,
  type WorkspaceId,
} from '@lody/shared';
import type { Logger } from '@/utils/logger';
import { captureMessage, isErrorReportingEnabled } from '@/instrument';
import { TonboHoldManager } from '../tonbo-hold';
import {
  makeSessionActivePresence,
  SessionPresenceHost,
  type SessionActivePresenceOptions,
  type SessionPresenceDiagnostic,
} from './session-active-presence';
import {
  SessionActivePresenceControllerLegacy,
  SessionPresenceLegacyFailure,
} from './session-active-presence-legacy';

vi.mock('../analytics/posthog', () => ({ captureCli: vi.fn() }));
vi.mock('@/instrument', () => ({
  captureMessage: vi.fn(async () => {}),
  isErrorReportingEnabled: vi.fn(() => false),
}));
const sessionId = 'session-active-presence-1' as SessionId;
const otherId = 'session-active-presence-2' as SessionId;
const machineId = 'machine-active-presence-1' as MachineId;
const logger = { debug: () => {}, warn: () => {} } as unknown as Logger;

const harness = Effect.fnUntraced(function* (options: SessionActivePresenceOptions = {}) {
  const entries = new Map<SessionId, SessionStatus>();
  const writes: Array<{ id: SessionId; status: SessionStatus; lastOutputAt?: number }> = [];
  const events: SessionPresenceDiagnostic[] = [];
  let clearError: unknown;
  let publishError: unknown;
  const host = SessionPresenceHost.of({
    publish: (id, status, lastOutputAt) => {
      if (publishError) throw publishError;
      entries.set(id, status);
      writes.push({ id, status, ...(lastOutputAt !== undefined ? { lastOutputAt } : {}) });
    },
    clear: (id) => {
      if (clearError) throw clearError;
      entries.delete(id);
    },
    report: (event) => {
      events.push(event);
    },
  });
  const owner = yield* makeSessionActivePresence({ intervalMs: 1_000, ...options }).pipe(
    Effect.provideService(SessionPresenceHost, host)
  );
  return {
    owner,
    entries,
    writes,
    events,
    failClear: (error?: unknown) => {
      clearError = error;
    },
    failPublish: (error?: unknown) => {
      publishError = error;
    },
  };
});

const close = (scope: Scope.Closeable) => Scope.close(scope, Exit.void);

describe('native session presence leases', () => {
  it.effect(
    'hands presence between native running work and a turn without releasing the turn early',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const h = yield* harness({ intervalMs: 3_000 });
          h.owner.setNativeWork(sessionId, 'running');
          yield* TestClock.adjust(1_000);
          expect(h.entries.get(sessionId)).toEqual({ type: 'running' });
          expect(h.owner.has(sessionId)).toBe(false);

          const turn = yield* Scope.make();
          yield* Scope.provide(h.owner.hold(sessionId, 'requestPermission'), turn);
          expect(h.entries.get(sessionId)).toEqual({ type: 'requestPermission' });
          h.owner.setNativeWork(sessionId, null);
          yield* TestClock.adjust(1_000);
          expect(h.entries.get(sessionId)).toEqual({ type: 'requestPermission' });
          h.owner.setNativeWork(sessionId, 'running');
          yield* close(turn);
          expect(h.entries.get(sessionId)).toEqual({ type: 'running' });
          yield* TestClock.adjust(3_000);
          expect(h.entries.get(sessionId)).toEqual({ type: 'running' });
          h.owner.setNativeWork(sessionId, 'background');
          yield* TestClock.adjust(1_000);
          expect(h.entries.has(sessionId)).toBe(false);
        })
      )
  );

  it.effect(
    'does not publish running presence for auxiliary background work such as a dev server terminal',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const h = yield* harness({ intervalMs: 3_000 });
          h.owner.setNativeWork(sessionId, 'background');
          yield* TestClock.adjust(2_000);
          expect(h.entries.has(sessionId)).toBe(false);
          expect(h.writes).toEqual([]);
          expect(h.owner.getStatus(sessionId)).toBeNull();
          expect(h.owner.activeSessionCount()).toBe(0);

          const turn = yield* Scope.make();
          yield* Scope.provide(h.owner.hold(sessionId, 'thinking'), turn);
          expect(h.entries.get(sessionId)).toEqual({ type: 'running' });
          h.owner.setNativeWork(sessionId, 'background');
          yield* close(turn);
          expect(h.entries.has(sessionId)).toBe(false);
          expect(h.owner.getStatus(sessionId)).toBeNull();
        })
      )
  );

  it.effect('coalesces rapid native changes and retires native presence', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* harness();
        h.owner.setNativeWork(sessionId, 'running');
        h.owner.setNativeWork(sessionId, null);
        yield* TestClock.adjust(1_000);
        expect(h.entries.has(sessionId)).toBe(false);
        expect(h.writes).toEqual([]);
        h.owner.setNativeWork(sessionId, 'running');
        yield* TestClock.adjust(1_000);
        expect(h.entries.get(sessionId)).toEqual({ type: 'running' });
        h.owner.retire();
        expect(h.entries.has(sessionId)).toBe(false);
        h.owner.setNativeWork(sessionId, 'running');
        yield* TestClock.adjust(2_000);
        expect(h.entries.has(sessionId)).toBe(false);
      })
    )
  );

  it.effect('latches a deadline detected before the Turn installs its waiter', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* harness({ stallBudgetsMs: { initializing: 0 } });
        const leaseScope = yield* Scope.make();
        const lease = yield* Scope.provide(h.owner.hold(sessionId, 'initializing'), leaseScope);
        const stalled = yield* lease.awaitInitializationStall;
        expect(stalled).toEqual({
          stage: 'initializing',
          description: 'initializing',
          stalledMs: 0,
          budgetMs: 0,
        });
        expect(h.writes).toEqual([]);
        expect(h.owner.has(sessionId)).toBe(true);
        yield* close(leaseScope);
      })
    )
  );

  it.effect(
    'fires a silent-stage deadline once, stops heartbeats and retains presence until turn cleanup',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const h = yield* harness({ stallBudgetsMs: { initializing: 3_000 } });
          const lease = yield* Scope.make();
          yield* Scope.provide(h.owner.hold(sessionId, 'initializing'), lease);
          yield* TestClock.adjust(3_000);
          expect(h.events).toEqual([
            {
              kind: 'stall',
              sessionId,
              stall: {
                stage: 'initializing',
                description: 'initializing',
                stalledMs: 3_000,
                budgetMs: 3_000,
              },
            },
          ]);
          expect(h.entries.has(sessionId)).toBe(true);
          const writes = h.writes.length;
          h.owner.setPhase(sessionId, 'thinking');
          yield* TestClock.adjust(10_000);
          expect(h.events).toHaveLength(1);
          expect(h.writes).toHaveLength(writes);
          yield* close(lease);
          expect(h.entries.has(sessionId)).toBe(false);
        })
      )
  );

  it.effect(
    'resets deadline on changed detail while duplicate progress keeps the old deadline',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const h = yield* harness({ stallBudgetsMs: { 'managed-runtime': 3_000 } });
          const lease = yield* Scope.make();
          yield* Scope.provide(h.owner.hold(sessionId, 'managed-runtime', '42%'), lease);
          yield* TestClock.adjust(2_000);
          h.owner.setPhase(sessionId, 'managed-runtime', '43%');
          yield* TestClock.adjust(2_000);
          expect(h.events.filter((event) => event.kind === 'stall')).toEqual([]);
          h.owner.setPhase(sessionId, 'managed-runtime', '43%');
          yield* TestClock.adjust(1_000);
          expect(h.events).toContainEqual({
            kind: 'stall',
            sessionId,
            stall: {
              stage: 'managed-runtime',
              description: '43%',
              stalledMs: 3_000,
              budgetMs: 3_000,
            },
          });
          yield* close(lease);
        })
      )
  );

  it.effect(
    'gives Project Git preparation its own silence budget and renews on member completion',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const h = yield* harness({ intervalMs: 30_000 });
          const lease = yield* Scope.make();
          yield* Scope.provide(h.owner.hold(sessionId, 'initializing'), lease);
          yield* Scope.provide(h.owner.hold(otherId, 'initializing'), lease);
          h.owner.setPhase(
            sessionId,
            'git-clone',
            encodeProjectPreparationProgress({ step: 'resolve' })
          );
          yield* TestClock.adjust(180_000);
          expect(h.events.filter((event) => event.kind === 'stall')).toMatchObject([
            { sessionId: otherId, stall: { stage: 'initializing', budgetMs: 180_000 } },
          ]);
          yield* TestClock.adjust(1_590_000);
          h.owner.setPhase(
            sessionId,
            'git-clone',
            encodeProjectPreparationProgress({ step: 'member', done: 1, total: 5, path: 'web' })
          );
          yield* TestClock.adjust(60_000);
          expect(
            h.events.filter((event) => event.kind === 'stall' && event.sessionId === sessionId)
          ).toEqual([]);
          yield* TestClock.adjust(1_740_000);
          expect(
            h.events.filter((event) => event.kind === 'stall' && event.sessionId === sessionId)
          ).toMatchObject([{ stall: { stage: 'git-clone', budgetMs: 1_800_000 } }]);
          yield* close(lease);
        })
      )
  );

  it.effect('keeps one generation and prevents an old release from clearing its successor', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* harness();
        const first = yield* Scope.make();
        const second = yield* Scope.make();
        yield* Scope.provide(h.owner.hold(sessionId), first);
        const duplicate = yield* Scope.provide(h.owner.hold(sessionId), second).pipe(Effect.exit);
        expect(Exit.isFailure(duplicate)).toBe(true);
        yield* close(first);
        yield* Scope.provide(h.owner.hold(sessionId, 'requestPermission'), second);
        yield* close(first);
        expect(h.entries.get(sessionId)).toEqual({ type: 'requestPermission' });
        yield* close(second);
        expect(h.entries.size).toBe(0);
      })
    )
  );

  it.effect(
    'publishes running presence for bounded late stream activity, refreshes on updates, and clears on expiry, turn start, explicit clear, or retire',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const h = yield* harness({ intervalMs: 3_000, lateStreamActivityTtlMs: 4_000 });
          h.owner.noteLateActivity(sessionId);
          expect(h.writes).toEqual([]);
          expect(h.owner.hasLateActivity(sessionId)).toBe(true);
          expect(h.owner.getStatus(sessionId)).toEqual({ type: 'running' });
          expect(h.owner.activeSessionCount()).toBe(1);

          yield* TestClock.adjust(1_000);
          expect(h.entries.get(sessionId)).toEqual({ type: 'running' });
          expect(h.writes).toHaveLength(1);

          yield* TestClock.adjust(2_000);
          h.owner.noteLateActivity(sessionId);
          yield* TestClock.adjust(2_000);
          expect(h.entries.get(sessionId)).toEqual({ type: 'running' });

          yield* TestClock.adjust(2_000);
          expect(h.entries.has(sessionId)).toBe(false);
          expect(h.owner.hasLateActivity(sessionId)).toBe(false);
          expect(h.owner.getStatus(sessionId)).toBeNull();
          expect(h.owner.activeSessionCount()).toBe(0);

          h.owner.noteLateActivity(sessionId);
          yield* TestClock.adjust(1_000);
          expect(h.entries.get(sessionId)).toEqual({ type: 'running' });
          h.owner.clearLateActivity(sessionId);
          expect(h.entries.has(sessionId)).toBe(false);
          yield* TestClock.adjust(1_000);
          expect(h.entries.has(sessionId)).toBe(false);

          h.owner.noteLateActivity(sessionId);
          yield* TestClock.adjust(1_000);
          expect(h.entries.get(sessionId)).toEqual({ type: 'running' });
          h.owner.setNativeWork(sessionId, 'running');
          h.owner.clearOutOfTurnActivity(sessionId, 'late-stream');
          expect(h.owner.getOutOfTurnActivity(sessionId)).toBe('native');
          h.owner.clearOutOfTurnActivity(sessionId, 'all');
          expect(h.owner.getOutOfTurnActivity(sessionId)).toBeNull();
          expect(h.entries.has(sessionId)).toBe(false);

          h.owner.noteLateActivity(sessionId);
          const turn = yield* Scope.make();
          yield* Scope.provide(h.owner.hold(sessionId, 'thinking'), turn);
          h.owner.clearOutOfTurnActivity(sessionId, 'all');
          expect(h.entries.get(sessionId)).toEqual({ type: 'running' });
          yield* close(turn);
          expect(h.entries.has(sessionId)).toBe(false);

          h.owner.noteLateActivity(sessionId);
          yield* TestClock.adjust(1_000);
          expect(h.entries.get(sessionId)).toEqual({ type: 'running' });
          h.owner.retire();
          expect(h.entries.has(sessionId)).toBe(false);
          h.owner.noteLateActivity(sessionId);
          yield* TestClock.adjust(2_000);
          expect(h.entries.has(sessionId)).toBe(false);
        })
      )
  );

  it.effect(
    'scopes out-of-turn permission waits with refcounting, heartbeat persistence, and active-lease shadowing',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const h = yield* harness({ intervalMs: 3_000 });
          h.owner.setNativeWork(sessionId, 'running');
          yield* TestClock.adjust(1_000);
          expect(h.entries.get(sessionId)).toEqual({ type: 'running' });

          const wait1 = yield* Scope.make();
          const wait2 = yield* Scope.make();
          yield* Scope.provide(h.owner.holdPermissionWait(sessionId), wait1);
          yield* Scope.provide(h.owner.holdPermissionWait(sessionId), wait2);
          expect(h.entries.get(sessionId)).toEqual({ type: 'requestPermission' });
          expect(h.owner.activeSessionCount()).toBe(1);

          // Reconciler keeps requestPermission heartbeating past intervalMs.
          const writesBefore = h.writes.length;
          yield* TestClock.adjust(4_000);
          expect(h.writes.length).toBeGreaterThan(writesBefore);
          expect(h.entries.get(sessionId)).toEqual({ type: 'requestPermission' });

          // Closing one overlapping wait preserves requestPermission until the last closes.
          yield* close(wait1);
          expect(h.entries.get(sessionId)).toEqual({ type: 'requestPermission' });

          // An active turn lease shadows the out-of-turn wait; releasing it restores requestPermission.
          const turnLease = yield* Scope.make();
          yield* Scope.provide(h.owner.hold(sessionId, 'thinking'), turnLease);
          expect(h.entries.get(sessionId)).toEqual({ type: 'running' });
          yield* close(turnLease);
          expect(h.entries.get(sessionId)).toEqual({ type: 'requestPermission' });

          // Closing the last wait falls back to native work, or clears when idle.
          h.owner.setNativeWork(sessionId, null);
          yield* close(wait2);
          expect(h.entries.has(sessionId)).toBe(false);
          expect(h.owner.getStatus(sessionId)).toBeNull();
          expect(h.owner.activeSessionCount()).toBe(0);
        })
      )
  );
});

describe('Legacy entry ownership', () => {
  it('allows phase updates but refuses incidental clear of an active native Turn', async () => {
    const entries = new Map<SessionId, SessionStatus>();
    const controller = new SessionActivePresenceControllerLegacy(
      {
        publishSessionPresence: (id, _machine, status) => {
          entries.set(id, status);
        },
        clearSessionPresence: (id) => {
          entries.delete(id);
        },
      },
      machineId,
      logger
    );
    const lease = Effect.runSync(Scope.make());
    await Effect.runPromise(Scope.provide(controller.native.hold(sessionId), lease));
    controller.clearUnleased(sessionId);
    expect(entries.get(sessionId)).toEqual({ type: 'running' });
    controller.setPhase(sessionId, 'finalizing');
    expect(entries.get(sessionId)).toEqual({ type: 'running', phase: 'finalizing' });
    await Effect.runPromise(close(lease));
    expect(entries.size).toBe(0);
    const first = controller.close();
    expect(controller.close()).toBe(first);
    await first;
  });

  it.effect(
    'piggybacks noteOutput onto existing heartbeats and phase transitions without extra writes, and resets per turn',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const h = yield* harness({ intervalMs: 5_000 });
          const first = yield* Scope.make();
          yield* Scope.provide(h.owner.hold(sessionId, 'thinking'), first);
          expect(h.writes).toHaveLength(1);
          expect(h.writes[0]?.lastOutputAt).toBeUndefined();

          h.owner.noteOutput(sessionId, 2_500);
          h.owner.noteOutput(sessionId, 2_100);
          // Output alone never consumes the presence write budget.
          expect(h.writes).toHaveLength(1);

          yield* TestClock.adjust(5_000);
          expect(h.writes).toHaveLength(2);
          expect(h.writes[1]?.lastOutputAt).toBe(2_500);

          h.owner.noteOutput(sessionId, 6_000);
          h.owner.setPhase(sessionId, 'finalizing');
          expect(h.writes).toHaveLength(3);
          expect(h.writes[2]?.lastOutputAt).toBe(6_000);

          yield* close(first);
          const second = yield* Scope.make();
          yield* Scope.provide(h.owner.hold(sessionId, 'thinking'), second);
          expect(h.writes[3]?.lastOutputAt).toBeUndefined();
          yield* close(second);
        })
      )
  );

  it('keeps the owner after bounded close fails and recovers only after the actual lease releases', async () => {
    vi.useFakeTimers();
    try {
      const entries = new Map<SessionId, SessionStatus>();
      const controller = new SessionActivePresenceControllerLegacy(
        {
          publishSessionPresence: (id, _machine, status) => {
            entries.set(id, status);
          },
          clearSessionPresence: (id) => {
            entries.delete(id);
          },
        },
        machineId,
        logger
      );
      const lease = Effect.runSync(Scope.make());
      await Effect.runPromise(Scope.provide(controller.native.hold(sessionId), lease));
      const release = controller.close().then(
        () => undefined,
        (error) => error
      );
      await vi.advanceTimersByTimeAsync(5_000);
      const failure = await release;
      expect(failure).toBeInstanceOf(SessionPresenceLegacyFailure);
      expect(entries.has(sessionId)).toBe(true);
      expect(controller.has(sessionId)).toBe(true);
      await Effect.runPromise(close(lease));
      await controller.close();
      expect(entries.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps Tonbo cloud hold alive across post-turn native work and late updates, but releases during permission waits', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-presence-tonbo-'));
    const socketPath = path.join(dir, 'hold.sock');
    const requests: Array<{ method: string; url: string; body: string }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        requests.push({
          method: req.method ?? '',
          url: req.url ?? '',
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });

    vi.useFakeTimers();
    const hold = new TonboHoldManager({
      env: { LODY_TONBO_HOLD_SOCKET: socketPath },
      timers: {
        now: () => Date.now(),
        setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
        clearTimeout: (handle) => globalThis.clearTimeout(handle),
        setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
        clearInterval: (handle) => globalThis.clearInterval(handle),
      },
    });
    const entries = new Map<SessionId, SessionStatus>();
    const controller = new SessionActivePresenceControllerLegacy(
      {
        publishSessionPresence: (id, _machine, status) => {
          entries.set(id, status);
        },
        clearSessionPresence: (id) => {
          entries.delete(id);
        },
      },
      machineId,
      logger,
      {
        intervalMs: 30_000,
        lateStreamActivityTtlMs: 30_000,
        now: () => Date.now(),
        tonboHold: hold,
        workspaceId: 'ws-presence-hold' as WorkspaceId,
      }
    );

    try {
      // 1. Active turn starts -> acquires 10-minute (600s) hold.
      const lease = Effect.runSync(Scope.make());
      await Effect.runPromise(Scope.provide(controller.native.hold(sessionId, 'thinking'), lease));
      await hold.flush();
      expect(requests).toEqual([
        { method: 'PUT', url: '/holds/lody-active', body: '{"seconds":600}' },
      ]);

      // 2. Permission wait does NOT keep active hold; after 10 minutes idle window expires -> DELETE.
      controller.setPhase(sessionId, 'requestPermission');
      await hold.flush();
      await vi.advanceTimersByTimeAsync(600_000);
      await hold.flush();
      expect(requests.at(-1)?.method).toBe('DELETE');

      // 3. Resuming thinking immediately re-acquires hold with PUT.
      const countAfterPermSleep = requests.length;
      controller.setPhase(sessionId, 'thinking');
      await hold.flush();
      expect(requests.length).toBe(countAfterPermSleep + 1);
      expect(requests.at(-1)?.method).toBe('PUT');

      // 4. Turn ends while subagent / native work is still running -> hold MUST stay active past 10 minutes!
      controller.native.setNativeWork(sessionId, 'running');
      await Effect.runPromise(close(lease));
      expect(entries.get(sessionId)).toEqual({ type: 'running' });

      const countBeforeSubagentWait = requests.length;
      await vi.advanceTimersByTimeAsync(720_000); // 12 minutes (> 10 minute idle window)
      await hold.flush();
      expect(requests.slice(countBeforeSubagentWait).every((r) => r.method === 'PUT')).toBe(true);
      expect(requests.length).toBeGreaterThan(countBeforeSubagentWait);

      // 5. Post-turn native work waiting on permission (`requires_action`) publishes `requestPermission`
      //    and MUST release the active hold instead of keeping the machine awake forever.
      controller.native.setNativeWork(sessionId, 'requires_action');
      await vi.advanceTimersByTimeAsync(1_000);
      await hold.flush();
      expect(entries.get(sessionId)).toEqual({ type: 'requestPermission' });

      await vi.advanceTimersByTimeAsync(598_000);
      await hold.flush();
      expect(requests.at(-1)?.method).toBe('PUT');

      await vi.advanceTimersByTimeAsync(2_000);
      await hold.flush();
      expect(requests.at(-1)?.method).toBe('DELETE');

      // Resuming native running work re-acquires PUT immediately, then finishing clears presence & sleeps after 10m.
      const countAfterNativePermSleep = requests.length;
      controller.native.setNativeWork(sessionId, 'running');
      await vi.advanceTimersByTimeAsync(1_000);
      await hold.flush();
      expect(entries.get(sessionId)).toEqual({ type: 'running' });
      expect(requests.slice(countAfterNativePermSleep).map((r) => r.method)).toEqual(['PUT']);

      controller.native.setNativeWork(sessionId, null);
      await vi.advanceTimersByTimeAsync(1_000);
      await hold.flush();
      expect(entries.has(sessionId)).toBe(false);

      await vi.advanceTimersByTimeAsync(598_000);
      await hold.flush();
      expect(requests.at(-1)?.method).toBe('PUT');

      await vi.advanceTimersByTimeAsync(2_000);
      await hold.flush();
      expect(requests.at(-1)?.method).toBe('DELETE');

      // 6. Late ACP update after turn finished re-activates working presence and re-acquires hold!
      const countBeforeLate = requests.length;
      controller.native.noteLateActivity(sessionId, Date.now());
      await vi.advanceTimersByTimeAsync(1_000);
      await hold.flush();
      expect(entries.get(sessionId)).toEqual({ type: 'running' });
      expect(requests.slice(countBeforeLate).map((r) => r.method)).toEqual(['PUT']);

      // Late activity expires after 30s -> clears presence -> holds for another 10 minutes, then DELETE.
      await vi.advanceTimersByTimeAsync(30_000);
      await hold.flush();
      expect(entries.has(sessionId)).toBe(false);

      await vi.advanceTimersByTimeAsync(598_000);
      await hold.flush();
      expect(requests.at(-1)?.method).toBe('PUT');

      await vi.advanceTimersByTimeAsync(2_000);
      await hold.flush();
      expect(requests.at(-1)?.method).toBe('DELETE');

      await controller.close();
    } finally {
      vi.useRealTimers();
      await hold.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
