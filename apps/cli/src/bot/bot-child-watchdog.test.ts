import { describe, expect, it } from '@effect/vitest';
import { Clock, Effect, Exit, Latch, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { vi } from 'vitest';
import {
  parseBotWatchdogWakePrompt,
  type BotId,
  type BotWatchdogWakePayload,
  type MachineId,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import {
  buildChildTurnWatchdogSnapshot,
  BotChildWatchdog,
  makeBotChildWatchdog,
  type BotChildWatchdogOptions,
  type BotChildWatchdogPorts,
  type WatchdogMachinePresence,
} from './bot-child-watchdog';

const MACHINE_LOCAL = 'machine-local' as MachineId;
const MACHINE_REMOTE = 'machine-remote' as MachineId;
const COORD_ID = 'coord-1' as SessionId;
const CHILD_ID = 'child-1' as SessionId;
const OWNER_ID = 'user-1';

type AssistantTurnLike = NonNullable<Parameters<typeof buildChildTurnWatchdogSnapshot>[0]>;

type Gate = {
  readonly entered: Latch.Latch;
  readonly promise: Promise<void>;
  readonly release: () => void;
};

function createGate(): Gate {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { entered: Latch.makeUnsafe(), promise, release };
}

type WakeRecord = {
  coordinator: SessionMeta;
  payload: BotWatchdogWakePayload;
  prompt: string;
};

function makeMeta(overrides: Partial<SessionMeta> & { id: SessionId }): SessionMeta {
  return {
    machineId: MACHINE_LOCAL,
    userId: OWNER_ID,
    title: 'Child Task',
    isArchived: false,
    createdAt: '2026-12-08T00:00:00.000Z',
    ...overrides,
  } as SessionMeta;
}

function createWatchdogPorts(overrides: Partial<BotChildWatchdogPorts> = {}): {
  ports: BotChildWatchdogPorts;
  wakes: WakeRecord[];
} {
  const wakes: WakeRecord[] = [];
  const ports: BotChildWatchdogPorts = {
    machineId: MACHINE_LOCAL,
    logger: { debug: vi.fn(), warn: vi.fn() },
    listSessionMetas: async () => [],
    readSessionMeta: async () => undefined,
    readBotWorkItems: async () => ({}),
    hasLocalActiveTurn: () => false,
    readMachinePresence: () => 'online',
    isOwnerViewingSession: () => false,
    readChildTurnSnapshot: async (_sid, _tid, meta) =>
      buildChildTurnWatchdogSnapshot(undefined, meta),
    dispatchWake: async (wake) => {
      wakes.push(wake);
    },
    ...overrides,
  };
  return { ports, wakes };
}

function createWatchdog(
  overrides: Partial<BotChildWatchdogPorts> = {},
  options?: BotChildWatchdogOptions
): { watchdog: BotChildWatchdog; wakes: WakeRecord[] } {
  const { ports, wakes } = createWatchdogPorts(overrides);
  return { watchdog: new BotChildWatchdog(ports, options), wakes };
}

describe('BotChildWatchdog', () => {
  it('wakes coordinator once on local runtime_dead after grace period without re-firing', async () => {
    let now = 1_000_000;
    const coordinator = makeMeta({ id: COORD_ID, title: 'Zelda', bot: { version: 1 } });
    const child = makeMeta({
      id: CHILD_ID,
      openedBySessionId: COORD_ID,
      processingUserMsgId: 'turn-1',
    });

    const { watchdog, wakes } = createWatchdog({
      now: () => now,
      listSessionMetas: async () => [coordinator, child],
      readSessionMeta: async (id) => (id === CHILD_ID ? child : coordinator),
    });

    // t=0: first observation starts grace window, no wake yet.
    await watchdog.scanOnce();
    expect(wakes).toHaveLength(0);

    // t=60s: still within 90s grace window.
    now += 60_000;
    await watchdog.scanOnce();
    expect(wakes).toHaveLength(0);

    // t=90s: grace elapsed -> wakes once with parseable <bot_watchdog_wake>.
    now += 30_000;
    await watchdog.scanOnce();
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.payload.reason).toBe('runtime_dead');
    expect(parseBotWatchdogWakePrompt(wakes[0]?.prompt ?? '')).toMatchObject({
      childSessionId: CHILD_ID,
      childTitle: 'Child Task',
      userTurnId: 'turn-1',
      reason: 'runtime_dead',
    });

    // Subsequent scans past cooldown must not repeat the same reason for the same turn.
    now += 15 * 60_000;
    await watchdog.scanOnce();
    expect(wakes).toHaveLength(1);
  });

  it('wakes on definite remote machine_offline after grace but ignores unknown presence', async () => {
    let now = 2_000_000;
    let presence: WatchdogMachinePresence = 'unknown';
    const coordinator = makeMeta({ id: COORD_ID, bot: { version: 1 } });
    const remoteChild = makeMeta({
      id: CHILD_ID,
      machineId: MACHINE_REMOTE,
      openedBySessionId: COORD_ID,
      processingUserMsgId: 'turn-remote',
    });

    const { watchdog, wakes } = createWatchdog({
      now: () => now,
      listSessionMetas: async () => [coordinator, remoteChild],
      readSessionMeta: async () => remoteChild,
      readMachinePresence: () => presence,
      readChildTurnSnapshot: async () => undefined,
    });

    await watchdog.scanOnce();
    now += 10 * 60_000;
    await watchdog.scanOnce();
    expect(wakes).toHaveLength(0);

    presence = 'online';
    now += 10 * 60_000;
    await watchdog.scanOnce();
    expect(wakes).toHaveLength(0);

    presence = 'offline';
    await watchdog.scanOnce();
    expect(wakes).toHaveLength(0);

    now += 90_000;
    await watchdog.scanOnce();
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.payload.reason).toBe('machine_offline');

    now += 15 * 60_000;
    await watchdog.scanOnce();
    expect(wakes).toHaveLength(1);
  });

  it('treats tool failures and retries as healthy progress and wakes only on true stall', async () => {
    let now = 3_000_000;
    const coordinator = makeMeta({ id: COORD_ID, bot: { version: 1 } });
    const child = makeMeta({
      id: CHILD_ID,
      openedBySessionId: COORD_ID,
      processingUserMsgId: 'turn-2',
    });
    let assistantTurn: AssistantTurnLike = {
      items: [{ type: 'tool_call', toolCallId: 'tc-1', title: 'Run tests', status: 'failed' }],
    };

    const { watchdog, wakes } = createWatchdog({
      now: () => now,
      listSessionMetas: async () => [coordinator, child],
      readSessionMeta: async () => child,
      hasLocalActiveTurn: () => true,
      readChildTurnSnapshot: async (_sid, _tid, meta) =>
        buildChildTurnWatchdogSnapshot(assistantTurn, meta),
    });

    // t=0: failed tool #1 observed.
    await watchdog.scanOnce();
    // t=4m: agent retries with another failed tool -> fingerprint changes, resets stall clock!
    now += 4 * 60_000;
    assistantTurn = {
      ...assistantTurn,
      items: [
        ...(assistantTurn.items ?? []),
        { type: 'tool_call', toolCallId: 'tc-2', title: 'Run tests', status: 'failed' },
      ],
    };
    await watchdog.scanOnce();
    expect(wakes).toHaveLength(0);

    // t=8m (4m after last tool): still below 5m stall threshold.
    now += 4 * 60_000;
    await watchdog.scanOnce();
    expect(wakes).toHaveLength(0);

    // t=9m (5m with zero progress): triggers stalled wake.
    now += 60_000;
    await watchdog.scanOnce();
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.payload.reason).toBe('stalled');
    expect(wakes[0]?.payload.lastActivitySummary).toBe('tool Run tests (failed)');
  });

  it('suppresses permission_timeout while owner is viewing the child and drops wake if child already finished', async () => {
    let now = 4_000_000;
    let ownerViewing = true;
    let latestChild: SessionMeta = makeMeta({
      id: CHILD_ID,
      openedBySessionId: COORD_ID,
      processingUserMsgId: 'turn-perm',
    });
    const coordinator = makeMeta({ id: COORD_ID, bot: { version: 1 } });
    const assistantTurn: AssistantTurnLike = {
      items: [
        {
          type: 'tool_call',
          toolCallId: 'tc-perm',
          title: 'Run git push',
          status: 'in_progress',
          permissionRequest: { requestId: 'req-1' },
        },
      ],
    };

    const { watchdog, wakes } = createWatchdog({
      now: () => now,
      listSessionMetas: async () => [coordinator, latestChild],
      readSessionMeta: async () => latestChild,
      hasLocalActiveTurn: () => true,
      isOwnerViewingSession: () => ownerViewing,
      readChildTurnSnapshot: async (_sid, _tid, meta) =>
        buildChildTurnWatchdogSnapshot(assistantTurn, meta),
    });

    await watchdog.scanOnce();
    now += 6 * 60_000;
    await watchdog.scanOnce();
    expect(wakes).toHaveLength(0);

    // Owner navigates away -> permission_timeout fires on next scan.
    ownerViewing = false;
    await watchdog.scanOnce();
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.payload.reason).toBe('permission_timeout');

    // Race check: if child finishes before final re-confirmation, no wake fires for a new turn.
    const nextChild = makeMeta({
      id: CHILD_ID,
      openedBySessionId: COORD_ID,
      processingUserMsgId: 'turn-race',
    });
    latestChild = nextChild;
    const { watchdog: raceWatchdog, wakes: raceWakes } = createWatchdog({
      now: () => now,
      listSessionMetas: async () => [coordinator, nextChild],
      readSessionMeta: async () => ({ ...nextChild, processingUserMsgId: undefined }),
    });
    await raceWatchdog.scanOnce();
    now += 120_000;
    await raceWatchdog.scanOnce();
    expect(raceWakes).toHaveLength(0);
  });

  it('continues watching an active child via openedByBotId after the Bot resets to a new session', async () => {
    let now = 30_000_000;
    const botId = 'bot:primary:ws-1:user-1' as BotId;
    const archivedOldCoord = makeMeta({
      id: COORD_ID,
      bot: { version: 1, botId },
      isArchived: true,
    });
    const activeNewCoord = makeMeta({
      id: 'coord-reset-2' as SessionId,
      bot: { version: 1, botId },
    });
    const childFromOldTurn = makeMeta({
      id: CHILD_ID,
      openedBySessionId: COORD_ID,
      openedByBotId: botId,
      processingUserMsgId: 'turn-survives-reset',
    });

    const { watchdog, wakes } = createWatchdog({
      now: () => now,
      listSessionMetas: async () => [archivedOldCoord, activeNewCoord, childFromOldTurn],
      readSessionMeta: async () => childFromOldTurn,
    });

    await watchdog.scanOnce();
    now += 95_000;
    await watchdog.scanOnce();
    expect(wakes.map((wake) => wake.coordinator.id)).toEqual(['coord-reset-2']);
  });

  it('excludes background trigger context sessions sharing botId so dead children wake only the primary Bot once', async () => {
    let now = 40_000_000;
    const botId = 'bot:primary:ws-1:user-1' as BotId;
    const primaryCoord = makeMeta({ id: COORD_ID, bot: { version: 1, botId } });
    const triggerCtxA = makeMeta({
      id: 'trigger-ctx-a' as SessionId,
      bot: { version: 1, botId, contextKind: 'trigger', contextKey: 'trigger:trg_a' },
    });
    const triggerCtxB = makeMeta({
      id: 'trigger-ctx-b' as SessionId,
      bot: { version: 1, botId, contextKind: 'trigger', contextKey: 'trigger:trg_b' },
    });
    const child = makeMeta({
      id: CHILD_ID,
      openedBySessionId: COORD_ID,
      openedByBotId: botId,
      processingUserMsgId: 'turn-dead-once',
    });

    const { watchdog, wakes } = createWatchdog({
      now: () => now,
      listSessionMetas: async () => [primaryCoord, triggerCtxA, triggerCtxB, child],
      readSessionMeta: async () => child,
    });

    await watchdog.scanOnce();
    now += 95_000;
    await watchdog.scanOnce();
    expect(wakes.map((wake) => wake.coordinator.id)).toEqual([COORD_ID]);
  });

  it.effect(
    'runs periodic scans on TestClock, preserves wakeCount across transient work-item failures, and cancels cleanly on stop before dispatchWake',
    () =>
      Effect.gen(function* () {
        const coordinator = makeMeta({ id: COORD_ID, bot: { version: 1 } });
        let child = makeMeta({
          id: CHILD_ID,
          openedBySessionId: COORD_ID,
          processingUserMsgId: 'turn-1',
        });
        let failWorkItems = false;
        let activeLocalTurn = false;
        let scanCount = 0;
        let snapshotGate: Gate | null = null;

        const baseClock = yield* Clock.clockWith(Effect.succeed);
        let sleepEntered = Latch.makeUnsafe();
        const watchedClock: Clock.Clock = {
          ...baseClock,
          sleep: (duration) =>
            Effect.suspend(() => {
              sleepEntered.openUnsafe();
              return baseClock.sleep(duration);
            }),
        };

        const { ports, wakes } = createWatchdogPorts({
          listSessionMetas: async () => {
            scanCount += 1;
            return [coordinator, child];
          },
          readSessionMeta: async () => child,
          readBotWorkItems: async () => {
            if (failWorkItems) throw new Error('transient work-item read failure');
            return {};
          },
          hasLocalActiveTurn: () => activeLocalTurn,
          readChildTurnSnapshot: async (_sid, _tid, meta) => {
            if (snapshotGate) {
              snapshotGate.entered.openUnsafe();
              await snapshotGate.promise;
            }
            return buildChildTurnWatchdogSnapshot(undefined, meta);
          },
        });

        const scope = yield* Scope.make();
        const kernel = yield* Scope.provide(
          makeBotChildWatchdog(ports, {
            scanIntervalMs: 90_000,
            runtimeDeadGraceMs: 90_000,
            stallTimeoutMs: 90_000,
            wakeCooldownMs: 90_000,
            maxWakesPerTurn: 1,
          }),
          scope
        );

        const startOnWatchedClock = Effect.provideService(kernel.start, Clock.Clock, watchedClock);
        yield* startOnWatchedClock;
        yield* startOnWatchedClock;
        expect(scanCount).toBe(0);

        const advanceTick = () =>
          Effect.gen(function* () {
            yield* sleepEntered.await;
            sleepEntered = Latch.makeUnsafe();
            yield* TestClock.adjust('90 seconds');
            yield* sleepEntered.await;
          });

        // t=90s observes dead turn-1; t=180s wakes once (wakeCount=1).
        yield* advanceTick();
        expect(wakes).toHaveLength(0);
        yield* advanceTick();
        expect(wakes.map((wake) => wake.payload.reason)).toEqual(['runtime_dead']);

        // t=270s fails readBotWorkItems transiently; tracked state and wakeCount must survive.
        failWorkItems = true;
        yield* advanceTick();
        failWorkItems = false;

        // Recovering and stalling past stallTimeoutMs must still be blocked by maxWakesPerTurn=1.
        activeLocalTurn = true;
        yield* advanceTick();
        yield* advanceTick();
        expect(wakes).toHaveLength(1);

        // Start turn-2, observe dead at t=540s, then close scope mid-scan at t=630s before dispatchWake.
        child = makeMeta({
          id: CHILD_ID,
          openedBySessionId: COORD_ID,
          processingUserMsgId: 'turn-2',
        });
        activeLocalTurn = false;
        yield* advanceTick();

        snapshotGate = createGate();

        yield* sleepEntered.await;
        yield* TestClock.adjust('90 seconds');
        yield* snapshotGate.entered.await;
        const scansAtClose = scanCount;
        yield* Scope.close(scope, Exit.void);
        snapshotGate.release();
        yield* Effect.promise(() => Promise.resolve());
        yield* TestClock.adjust('90 seconds');
        yield* Effect.yieldNow;
        expect(wakes).toHaveLength(1);
        expect(scanCount).toBe(scansAtClose);

        // Legacy facade: idempotent start/stop, clean restart after stop, and in-flight scan cancellation.
        let now = 1_000_000;
        let facadeGate: Gate | null = null;
        const { watchdog, wakes: facadeWakes } = createWatchdog(
          {
            now: () => now,
            listSessionMetas: async () => [coordinator, child],
            readSessionMeta: async () => child,
            readChildTurnSnapshot: async (_sid, _tid, meta) => {
              if (facadeGate) {
                facadeGate.entered.openUnsafe();
                await facadeGate.promise;
              }
              return buildChildTurnWatchdogSnapshot(undefined, meta);
            },
          },
          { scanIntervalMs: 60_000 }
        );

        watchdog.start();
        watchdog.start();
        yield* Effect.promise(() => Promise.all([watchdog.stop(), watchdog.stop()]));
        watchdog.start();
        yield* Effect.promise(() => watchdog.scanOnce());
        now += 95_000;
        facadeGate = createGate();
        const inFlight = watchdog.scanOnce();
        yield* facadeGate.entered.await;
        yield* Effect.promise(() => watchdog.stop());
        facadeGate.release();
        yield* Effect.promise(() => inFlight);
        expect(facadeWakes).toHaveLength(0);
      })
  );
});
