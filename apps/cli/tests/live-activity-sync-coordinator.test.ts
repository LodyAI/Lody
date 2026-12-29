import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildLiveActivityConversationItems,
  buildLodyConversationsLiveActivityId,
  countLiveActivityConversationCandidates,
  countLiveActivityConversationStatuses,
  LODY_CONVERSATIONS_LIVE_ACTIVITY_SCHEMA_VERSION,
  SessionStatusFactory,
  type LiveActivityConversationItem,
  type MachineId,
  type SessionId,
  type SessionMeta,
  type SessionStatus,
  type WorkspaceId,
} from '@lody/shared';
import {
  LiveActivitySyncCoordinator,
  type LiveActivityBuiltSummary,
} from '../src/lib/notifications/live-activity-sync-coordinator';
import { SessionExecutionService } from '../src/session/session-execution-service';
import type { SessionManager } from '../src/session/session-manager';
import type { LoroDocumentManager } from '../src/lib/loro/doc';
import type { SessionDocument } from '../src/lib/loro/session-doc';
import { withHistoryPort } from './history-port-fixture';
import { createBaseDeps } from './session-execution-service-helpers';

function makeItem(
  overrides: Partial<LiveActivityConversationItem> & { id: string }
): LiveActivityConversationItem {
  return {
    status: 'running',
    statusLabel: 'Running',
    agentLogoKind: 'codex',
    agentLogoText: 'CX',
    title: `Task ${overrides.id}`,
    updatedAt: 1_000,
    updatedAtLabel: 'now',
    ...overrides,
  };
}

function makeSummary(
  items: LiveActivityConversationItem[],
  updatedAt: number,
  totalCount = items.length
): LiveActivityBuiltSummary {
  const statusCounts = { permission: 0, question: 0, running: 0, unread: 0 };
  for (const item of items) {
    statusCounts[item.status] += 1;
  }
  return {
    activityId: buildLodyConversationsLiveActivityId({
      workspaceId: 'ws-1',
      userId: 'u-1',
      schemaVersion: LODY_CONVERSATIONS_LIVE_ACTIVITY_SCHEMA_VERSION,
    }),
    totalCount,
    statusCounts,
    items,
    updatedAt,
  };
}

describe('LiveActivitySyncCoordinator', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('deduplicates unchanged semantic summaries across timestamp/label ticks and retries after send failure', async () => {
    let now = 10_000;
    let currentSummary = makeSummary([makeItem({ id: 's-1', updatedAt: now })], now);
    const sendSummary = vi.fn(async () => ({ sent: true as const, ended: false }));
    const coordinator = new LiveActivitySyncCoordinator({
      buildSummary: async () => currentSummary,
      sendSummary,
      burstWindowMs: 1_000,
      now: () => now,
    });

    // First send succeeds immediately.
    await expect(coordinator.sync('u-1')).resolves.toEqual({ sent: true, ended: false });
    expect(sendSummary).toHaveBeenCalledTimes(1);

    // Advancing timestamps, relative labels, statusLabel, and known-brand logo text produces 0 pushes.
    now += 60_000;
    currentSummary = makeSummary(
      [
        makeItem({
          id: 's-1',
          updatedAt: now,
          updatedAtLabel: '1m',
          statusLabel: '运行中',
          agentLogoText: 'IGNORED',
        }),
      ],
      now
    );
    await expect(coordinator.sync('u-1')).resolves.toEqual({ sent: false, reason: 'unchanged' });
    expect(sendSummary).toHaveBeenCalledTimes(1);

    // Failed send must NOT poison semantic watermark so retry succeeds.
    now += 2_000;
    currentSummary = makeSummary(
      [makeItem({ id: 's-1', title: 'Updated title', updatedAt: now })],
      now
    );
    sendSummary.mockResolvedValueOnce({ sent: false, reason: 'request_failed' } as never);
    await expect(coordinator.sync('u-1')).resolves.toEqual({
      sent: false,
      reason: 'request_failed',
    });
    expect(sendSummary).toHaveBeenCalledTimes(2);

    now += 2_000;
    await expect(coordinator.sync('u-1')).resolves.toEqual({ sent: true, ended: false });
    expect(sendSummary).toHaveBeenCalledTimes(3);

    coordinator.dispose();
  });

  it('coalesces rapid bursts of same-lifecycle updates while delivering permission and terminal transitions immediately', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    let currentItems: LiveActivityConversationItem[] = [
      makeItem({ id: 's-1', updatedAt: 100_000 }),
    ];
    const sentSnapshots: LiveActivityBuiltSummary[] = [];
    const coordinator = new LiveActivitySyncCoordinator({
      buildSummary: async () => makeSummary(currentItems, Date.now()),
      sendSummary: async (_userId, summary) => {
        sentSnapshots.push(summary);
        return {
          sent: true,
          ended: summary.statusCounts.running === 0 && summary.statusCounts.permission === 0,
        };
      },
      burstWindowMs: 1_000,
    });

    // Leading edge: first session starts -> immediate push.
    await coordinator.sync('u-1');
    expect(sentSnapshots).toHaveLength(1);
    expect(sentSnapshots[0]?.statusCounts.running).toBe(1);

    // Burst of 4 more sessions starting within 200ms -> coalesced into 1 trailing push.
    const burstPromises: Array<Promise<unknown>> = [];
    for (let i = 2; i <= 5; i++) {
      vi.advanceTimersByTime(50);
      currentItems = [...currentItems, makeItem({ id: `s-${i}`, updatedAt: Date.now() })];
      burstPromises.push(coordinator.sync('u-1'));
    }
    // Still inside 1s cooldown: no second push yet.
    expect(sentSnapshots).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all(burstPromises);
    expect(sentSnapshots).toHaveLength(2);
    expect(sentSnapshots[1]?.statusCounts.running).toBe(5);

    // 100ms later (inside cooldown), a permission request arrives -> bypasses cooldown immediately!
    vi.advanceTimersByTime(100);
    currentItems = [
      makeItem({
        id: 's-1',
        status: 'permission',
        statusLabel: 'Permission',
        updatedAt: Date.now(),
      }),
      ...currentItems.slice(1),
    ];
    await coordinator.sync('u-1', { urgent: true });
    expect(sentSnapshots).toHaveLength(3);
    expect(sentSnapshots[2]?.statusCounts.permission).toBe(1);

    // 100ms later (still inside cooldown), all tasks finish -> active->ended escalates immediately!
    vi.advanceTimersByTime(100);
    currentItems = [
      makeItem({ id: 's-1', status: 'unread', statusLabel: 'Completed', updatedAt: Date.now() }),
    ];
    await coordinator.sync('u-1');
    expect(sentSnapshots).toHaveLength(4);
    expect(sentSnapshots[3]?.statusCounts).toEqual({
      permission: 0,
      question: 0,
      running: 0,
      unread: 1,
    });

    coordinator.dispose();
  });

  it('collapses concurrent in-flight triggers into a single follow-up sync', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(200_000);
    let currentItems: LiveActivityConversationItem[] = [makeItem({ id: 's-1', title: 'v1' })];
    let releaseFirst!: () => void;
    const sentTitles: string[] = [];
    const coordinator = new LiveActivitySyncCoordinator({
      buildSummary: async () => makeSummary(currentItems, Date.now()),
      sendSummary: async (_userId, summary) => {
        sentTitles.push(summary.items[0]?.title ?? '');
        if (sentTitles.length === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return { sent: true, ended: false };
      },
      burstWindowMs: 0,
    });

    const p1 = coordinator.sync('u-1');
    await vi.waitFor(() => expect(sentTitles).toEqual(['v1']));

    // Three updates arrive while p1 is still in-flight -> collapsed into ONE follow-up ('v4').
    currentItems = [makeItem({ id: 's-1', title: 'v2' })];
    const p2 = coordinator.sync('u-1');
    currentItems = [makeItem({ id: 's-1', title: 'v3' })];
    const p3 = coordinator.sync('u-1');
    currentItems = [makeItem({ id: 's-1', title: 'v4' })];
    const p4 = coordinator.sync('u-1');

    releaseFirst();
    await Promise.all([p1, p2, p3, p4]);
    expect(sentTitles).toEqual(['v1', 'v4']);

    coordinator.dispose();
  });

  it('emits only a single Live Activity sync on turn completion instead of double-calling from markPromptWorkingEnded and onTurnOutcome', async () => {
    const liveActivityEvents: string[] = [];
    const sessionDoc = withHistoryPort({
      getMetaState: vi.fn(async () => ({
        id: 'session-1',
        userId: 'user-1',
        title: 'Test session',
        status: { type: 'running' },
      })),
      getHistory: vi.fn(() => [
        {
          id: 'turn-user-1',
          role: 'user',
          timestamp: new Date().toISOString(),
          userId: 'user-1',
          items: [{ type: 'text', text: 'hello' }],
          finished: true,
        },
        {
          id: 'assistant:turn-user-1',
          role: 'assistant',
          timestamp: new Date().toISOString(),
          items: [{ type: 'text', text: 'done' }],
          finished: true,
        },
      ]),
      setStatus: vi.fn(async () => {}),
      setLastMessageAt: vi.fn(async () => {}),
      waitUntilSynced: vi.fn(async () => true),
      updateHistory: vi.fn(async () => {}),
      upsertMetadata: vi.fn(async () => {}),
      clearAwaitingUser: vi.fn(async () => {}),
      getWorktreePath: vi.fn(async () => undefined),
      getAcpSessionId: vi.fn(async () => 'acp-1'),
      getAgentIdentity: vi.fn(async () => undefined),
      getStatus: vi.fn(async () => SessionStatusFactory.running()),
    }) as unknown as SessionDocument;

    const agentClient = {
      isCreated: vi.fn(() => true),
      getProtocolVersion: () => 2,
      cancel: vi.fn(async () => {}),
      prompt: vi.fn(async () => ({ stopReason: 'end_turn' })),
      currentModel: undefined,
      currentModeId: undefined,
      availableModels: [],
      availableModes: [],
      configOptions: [],
    };
    const outcomes: string[] = [];
    const activeSession = {
      sessionId: 'session-1' as SessionId,
      acpSessionId: 'acp-1',
      agentClient,
      terminalManager: {} as unknown,
      getWorkdir: () => process.cwd(),
      getHostWorkdir: () => process.cwd(),
      getParentSessionId: () => undefined,
      getGitHubCredentials: () => ({ mode: 'native' as const }),
      exec: vi.fn(async () => ''),
      terminate: vi.fn(async () => {}),
      updateGitIdentity: vi.fn(),
      createAgent: vi.fn(async () => 'acp-1'),
      applyExecutionPlaneLimits: vi.fn(async () => {}),
      isAlive: () => true,
      getAgentIdentity: () => undefined,
    };

    const deps = createBaseDeps({
      sessionManager: {
        getSession: vi.fn(() => activeSession),
        getPendingSession: vi.fn(() => null),
        hasSession: vi.fn(() => true),
        getOrCreateSession: vi.fn(async () => activeSession),
        createSession: vi.fn(async () => activeSession),
        setSessionError: vi.fn(),
        terminateSession: vi.fn(async () => {}),
        detachSession: vi.fn(),
        abandonPendingSessionCreate: vi.fn(() => false),
        retireSessionForReconfiguration: vi.fn(async () => {}),
        validateSessionCredentials: vi.fn(async () => 'valid'),
      } as unknown as SessionManager,
      workspaceDocument: {
        repo: {
          upsertDocMeta: vi.fn(async () => {}),
          getDocMeta: vi.fn(async () => undefined),
        },
        getOrCreateSessionDoc: vi.fn(async () => sessionDoc),
        updateAcpCapabilities: vi.fn(async () => {}),
        waitUntilSynced: vi.fn(async () => true),
      } as unknown as LoroDocumentManager,
      syncLiveActivitySummary: vi.fn(async () => {
        liveActivityEvents.push('execution:sync');
      }),
      turnFinalization: {
        ...createBaseDeps({}).turnFinalization,
        onTurnOutcome: vi.fn(async (fact) => {
          outcomes.push(fact.outcome.kind);
          liveActivityEvents.push('outcome:sync');
        }),
      },
    });

    const service = new SessionExecutionService(deps);
    await service.continueSession({
      type: 'session/chat',
      sessionId: 'session-1' as SessionId,
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      project: undefined,
      acpSessionConfig: { prompt: 'hi', cliType: 'builtin', agentType: 'codex' },
      userTurnId: 'turn-user-1',
      userId: 'user-1',
      userName: 'User',
      userEmail: 'user@example.com',
    });
    await vi.waitFor(() => {
      expect(liveActivityEvents).toContain('outcome:sync');
    });

    expect(outcomes).toEqual(['succeeded']);
    // Expect 1 sync when starting (`chat_dispatch`) + 1 sync at turn completion (`outcome:sync`),
    // never a duplicate `execution:sync` from `markPromptWorkingEnded`.
    expect(liveActivityEvents).toEqual(['execution:sync', 'outcome:sync']);
  });

  it('dramatically reduces CLI push count and bytes over a 30-minute multi-session streaming simulation', async () => {
    vi.useFakeTimers();
    const startMs = Date.parse('2026-10-11T00:00:00Z');
    vi.setSystemTime(startMs);

    const sessions: SessionMeta[] = [1, 2, 3, 4].map(
      (n) =>
        ({
          id: `session-${n}` as SessionId,
          machineId: 'machine-1' as MachineId,
          userId: 'u-1',
          cliType: 'builtin',
          agentType: n % 2 === 0 ? 'claude' : 'codex',
          title: `Parallel streaming task ${n}`,
          createdAt: '2026-10-11T00:00:00Z',
          status: { type: 'running' },
          lastRunningSeen: startMs,
          lastMessageAt: startMs - n * 1000,
        }) as SessionMeta
    );
    const liveStatuses = new Map<string, SessionStatus>(
      sessions.map((s) => [s.id, { type: 'running' }])
    );

    const buildFromSessions = (previousItems?: readonly LiveActivityConversationItem[]) => {
      const nowMs = Date.now();
      const items = buildLiveActivityConversationItems({
        sessions,
        currentUserId: 'u-1',
        defaultTitle: 'New Task',
        statusLabels: {
          permission: 'Permission',
          question: 'Question',
          running: 'Running',
          unread: 'Completed',
        },
        formatUpdatedAt: (ts) => `${Math.max(0, Math.floor((nowMs - ts) / 60_000))}m`,
        maxItems: 4,
        liveSessionStatuses: liveStatuses,
        previousItems,
      });
      return {
        activityId: buildLodyConversationsLiveActivityId({
          workspaceId: 'ws-1',
          userId: 'u-1',
          schemaVersion: LODY_CONVERSATIONS_LIVE_ACTIVITY_SCHEMA_VERSION,
        }),
        totalCount: countLiveActivityConversationCandidates({
          sessions,
          currentUserId: 'u-1',
          liveSessionStatuses: liveStatuses,
        }),
        statusCounts: countLiveActivityConversationStatuses({
          sessions,
          currentUserId: 'u-1',
          liveSessionStatuses: liveStatuses,
        }),
        items,
        updatedAt: nowMs,
      };
    };

    let baselinePushCount = 0;
    let baselineBytes = 0;
    let optimizedPushCount = 0;
    let optimizedBytes = 0;

    const coordinator = new LiveActivitySyncCoordinator({
      buildSummary: async (_userId, previousItems) => buildFromSessions(previousItems),
      sendSummary: async (_userId, summary) => {
        optimizedPushCount += 1;
        optimizedBytes += Buffer.byteLength(JSON.stringify(summary), 'utf8');
        return {
          sent: true,
          ended: summary.statusCounts.running === 0 && summary.statusCounts.permission === 0,
        };
      },
      burstWindowMs: 1_000,
    });

    // Simulate 30 minutes: 4 sessions start within 150ms burst, stream chunks every 15s
    // (leapfrogging lastMessageAt across sessions), 1 permission round, then complete one-by-one.
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(50);
      const raw = buildFromSessions();
      baselinePushCount += 1;
      baselineBytes += Buffer.byteLength(JSON.stringify(raw), 'utf8');
      void coordinator.sync('u-1');
    }
    await vi.advanceTimersByTimeAsync(1_000);

    for (let tick = 0; tick < 120; tick++) {
      vi.advanceTimersByTime(15_000);
      const activeIdx = tick % 4;
      sessions[activeIdx]!.lastMessageAt = Date.now();
      sessions[activeIdx]!.lastRunningSeen = Date.now();
      const raw = buildFromSessions();
      baselinePushCount += 1;
      baselineBytes += Buffer.byteLength(JSON.stringify(raw), 'utf8');
      await coordinator.sync('u-1');
    }

    // All 4 sessions finish (previously each triggered double sync: markPromptWorkingEnded + notifyTurnOutcome).
    for (const session of sessions) {
      vi.advanceTimersByTime(2_000);
      liveStatuses.delete(session.id);
      session.status = { type: 'idle' };
      session.lastMessageAt = Date.now();
      const raw = buildFromSessions();
      baselinePushCount += 2; // old double-call on turn completion
      baselineBytes += Buffer.byteLength(JSON.stringify(raw), 'utf8') * 2;
      await coordinator.sync('u-1');
    }

    expect(baselinePushCount).toBe(132);
    // Optimized: 1 leading start + 4 completions = 5 pushes (zero jitter pushes across 120 streaming ticks!).
    expect(optimizedPushCount).toBeLessThanOrEqual(6);
    expect(optimizedBytes).toBeLessThan(baselineBytes * 0.06);

    coordinator.dispose();
  });
});
