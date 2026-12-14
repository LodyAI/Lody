import { describe, expect, it, vi } from 'vitest';
import {
  parseCoordinatorWatchdogWakePrompt,
  type BotId,
  type CoordinatorWatchdogWakePayload,
  type MachineId,
  type SessionHistoryInput,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import {
  buildChildTurnWatchdogSnapshot,
  CoordinatorChildWatchdog,
  type WatchdogMachinePresence,
} from './coordinator-child-watchdog';

const MACHINE_LOCAL = 'machine-local' as MachineId;
const MACHINE_REMOTE = 'machine-remote' as MachineId;
const COORD_ID = 'coord-1' as SessionId;
const CHILD_ID = 'child-1' as SessionId;
const OWNER_ID = 'user-1';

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

describe('CoordinatorChildWatchdog', () => {
  it('wakes coordinator once on local runtime_dead after grace period without re-firing', async () => {
    let now = 1_000_000;
    const wakes: Array<{ payload: CoordinatorWatchdogWakePayload; prompt: string }> = [];
    const coordinator = makeMeta({
      id: COORD_ID,
      title: 'Zelda',
      coordinator: { version: 1, mode: 'bot', name: 'Zelda' },
    });
    const child = makeMeta({
      id: CHILD_ID,
      openedBySessionId: COORD_ID,
      processingUserMsgId: 'turn-1',
    });

    const watchdog = new CoordinatorChildWatchdog({
      machineId: MACHINE_LOCAL,
      logger: { debug: vi.fn(), warn: vi.fn() },
      now: () => now,
      listSessionMetas: async () => [coordinator, child],
      readSessionMeta: async (id) => (id === CHILD_ID ? child : coordinator),
      readCoordinatorWorkItems: async () => ({}),
      hasLocalActiveTurn: () => false,
      readMachinePresence: () => 'online',
      isOwnerViewingSession: () => false,
      readChildTurnSnapshot: async (_sid, _tid, meta) =>
        buildChildTurnWatchdogSnapshot(undefined, meta),
      dispatchWake: async ({ payload, prompt }) => {
        wakes.push({ payload, prompt });
      },
    });

    // t=0: first observation starts grace window, no wake yet.
    await watchdog.scanOnce();
    expect(wakes).toHaveLength(0);

    // t=60s: still within 90s grace window.
    now += 60_000;
    await watchdog.scanOnce();
    expect(wakes).toHaveLength(0);

    // t=90s: grace elapsed -> wakes once with parseable <coordinator_watchdog_wake>.
    now += 30_000;
    await watchdog.scanOnce();
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.payload.reason).toBe('runtime_dead');
    expect(parseCoordinatorWatchdogWakePrompt(wakes[0]!.prompt)).toMatchObject({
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
    const wakes: CoordinatorWatchdogWakePayload[] = [];
    const coordinator = makeMeta({
      id: COORD_ID,
      coordinator: { version: 1, mode: 'bot' },
    });
    const remoteChild = makeMeta({
      id: CHILD_ID,
      machineId: MACHINE_REMOTE,
      openedBySessionId: COORD_ID,
      processingUserMsgId: 'turn-remote',
    });

    const watchdog = new CoordinatorChildWatchdog({
      machineId: MACHINE_LOCAL,
      logger: { debug: vi.fn(), warn: vi.fn() },
      now: () => now,
      listSessionMetas: async () => [coordinator, remoteChild],
      readSessionMeta: async () => remoteChild,
      readCoordinatorWorkItems: async () => ({}),
      hasLocalActiveTurn: () => false,
      readMachinePresence: () => presence,
      isOwnerViewingSession: () => false,
      readChildTurnSnapshot: async () => undefined,
      dispatchWake: async ({ payload }) => {
        wakes.push(payload);
      },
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
    expect(wakes[0]?.reason).toBe('machine_offline');

    now += 15 * 60_000;
    await watchdog.scanOnce();
    expect(wakes).toHaveLength(1);
  });

  it('treats tool failures and retries as healthy progress and wakes only on true stall', async () => {
    let now = 3_000_000;
    const wakes: CoordinatorWatchdogWakePayload[] = [];
    const coordinator = makeMeta({
      id: COORD_ID,
      coordinator: { version: 1, mode: 'bot' },
    });
    const child = makeMeta({
      id: CHILD_ID,
      openedBySessionId: COORD_ID,
      processingUserMsgId: 'turn-2',
    });
    let assistantTurn: SessionHistoryInput = {
      id: 'assistant:turn-2',
      role: 'assistant',
      timestamp: '2026-12-08T00:00:01.000Z',
      items: [
        { type: 'tool_call', toolCallId: 'tc-1', title: 'Run tests', status: 'failed' } as never,
      ],
    };

    const watchdog = new CoordinatorChildWatchdog({
      machineId: MACHINE_LOCAL,
      logger: { debug: vi.fn(), warn: vi.fn() },
      now: () => now,
      listSessionMetas: async () => [coordinator, child],
      readSessionMeta: async () => child,
      readCoordinatorWorkItems: async () => ({}),
      hasLocalActiveTurn: () => true,
      readMachinePresence: () => 'online',
      isOwnerViewingSession: () => false,
      readChildTurnSnapshot: async (_sid, _tid, meta) =>
        buildChildTurnWatchdogSnapshot(assistantTurn, meta),
      dispatchWake: async ({ payload }) => {
        wakes.push(payload);
      },
    });

    // t=0: failed tool #1 observed.
    await watchdog.scanOnce();
    // t=4m: agent retries with another failed tool -> fingerprint changes, resets stall clock!
    now += 4 * 60_000;
    assistantTurn = {
      ...assistantTurn,
      items: [
        ...(assistantTurn.items ?? []),
        { type: 'tool_call', toolCallId: 'tc-2', title: 'Run tests', status: 'failed' } as never,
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
    expect(wakes[0]?.reason).toBe('stalled');
    expect(wakes[0]?.lastActivitySummary).toBe('tool Run tests (failed)');
  });

  it('suppresses permission_timeout while owner is viewing the child and drops wake if child already finished', async () => {
    let now = 4_000_000;
    let ownerViewing = true;
    let latestChild: SessionMeta = makeMeta({
      id: CHILD_ID,
      openedBySessionId: COORD_ID,
      processingUserMsgId: 'turn-perm',
    });
    const wakes: CoordinatorWatchdogWakePayload[] = [];
    const coordinator = makeMeta({
      id: COORD_ID,
      coordinator: { version: 1, mode: 'bot' },
    });
    const assistantTurn: SessionHistoryInput = {
      id: 'assistant:turn-perm',
      role: 'assistant',
      timestamp: '2026-12-08T00:00:01.000Z',
      items: [
        {
          type: 'tool_call',
          toolCallId: 'tc-perm',
          title: 'Run git push',
          status: 'in_progress',
          permissionRequest: { requestId: 'req-1' },
        } as never,
      ],
    };

    const watchdog = new CoordinatorChildWatchdog({
      machineId: MACHINE_LOCAL,
      logger: { debug: vi.fn(), warn: vi.fn() },
      now: () => now,
      listSessionMetas: async () => [coordinator, latestChild],
      readSessionMeta: async () => latestChild,
      readCoordinatorWorkItems: async () => ({}),
      hasLocalActiveTurn: () => true,
      readMachinePresence: () => 'online',
      isOwnerViewingSession: () => ownerViewing,
      readChildTurnSnapshot: async (_sid, _tid, meta) =>
        buildChildTurnWatchdogSnapshot(assistantTurn, meta),
      dispatchWake: async ({ payload }) => {
        wakes.push(payload);
      },
    });

    await watchdog.scanOnce();
    now += 6 * 60_000;
    await watchdog.scanOnce();
    expect(wakes).toHaveLength(0);

    // Owner navigates away -> permission_timeout fires on next scan.
    ownerViewing = false;
    await watchdog.scanOnce();
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.reason).toBe('permission_timeout');

    // Race check: if child finishes before final re-confirmation, no wake fires for a new turn.
    const nextChild = makeMeta({
      id: CHILD_ID,
      openedBySessionId: COORD_ID,
      processingUserMsgId: 'turn-race',
    });
    latestChild = nextChild;
    const raceWakes: CoordinatorWatchdogWakePayload[] = [];
    const raceWatchdog = new CoordinatorChildWatchdog({
      machineId: MACHINE_LOCAL,
      logger: { debug: vi.fn(), warn: vi.fn() },
      now: () => now,
      listSessionMetas: async () => [coordinator, nextChild],
      readSessionMeta: async () => ({ ...nextChild, processingUserMsgId: undefined }),
      readCoordinatorWorkItems: async () => ({}),
      hasLocalActiveTurn: () => false,
      readMachinePresence: () => 'online',
      isOwnerViewingSession: () => false,
      readChildTurnSnapshot: async (_sid, _tid, meta) =>
        buildChildTurnWatchdogSnapshot(undefined, meta),
      dispatchWake: async ({ payload }) => {
        raceWakes.push(payload);
      },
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
      coordinator: { version: 1, botId },
      isArchived: true,
    });
    const activeNewCoord = makeMeta({
      id: 'coord-reset-2' as SessionId,
      coordinator: { version: 1, botId },
      isArchived: false,
    });
    const childFromOldTurn = makeMeta({
      id: CHILD_ID,
      openedBySessionId: COORD_ID,
      openedByBotId: botId,
      processingUserMsgId: 'turn-survives-reset',
    });

    const wokenCoordinators: SessionId[] = [];
    const watchdog = new CoordinatorChildWatchdog({
      machineId: MACHINE_LOCAL,
      logger: { debug: vi.fn(), warn: vi.fn() },
      now: () => now,
      listSessionMetas: async () => [archivedOldCoord, activeNewCoord, childFromOldTurn],
      readSessionMeta: async () => childFromOldTurn,
      readCoordinatorWorkItems: async () => ({}),
      hasLocalActiveTurn: () => false,
      readMachinePresence: () => 'online',
      isOwnerViewingSession: () => false,
      readChildTurnSnapshot: async (_sid, _tid, meta) =>
        buildChildTurnWatchdogSnapshot(undefined, meta),
      dispatchWake: async ({ coordinator }) => {
        wokenCoordinators.push(coordinator.id);
      },
    });

    await watchdog.scanOnce();
    now += 95_000;
    await watchdog.scanOnce();
    expect(wokenCoordinators).toEqual(['coord-reset-2']);
  });
});
