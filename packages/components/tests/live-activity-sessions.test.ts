import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildLiveActivityConversationItems,
  buildLiveActivitySemanticKey,
  countLiveActivityConversationCandidates,
  countLiveActivityConversationStatuses,
  findLiveActivityPermissionAlertCandidate,
  resolveLiveActivityLifecycle,
  type SessionMeta,
  type SessionStatus,
} from '@lody/shared';

const baseSession = {
  id: 'session-1',
  machineId: 'machine-1',
  createdAt: '2026-06-02T00:00:00.000Z',
  userId: 'user-1',
  cliType: 'builtin',
  agentType: 'codex',
} as const;

const labels = {
  permission: 'Request Permission',
  question: 'Question',
  running: 'Running',
  unread: 'Completed',
} as const;

function buildItems(sessions: SessionMeta[]) {
  return buildLiveActivityConversationItems({
    sessions,
    currentUserId: 'user-1',
    defaultTitle: 'New Task',
    statusLabels: labels,
    formatUpdatedAt: (updatedAt) => String(updatedAt),
  });
}

describe('buildLiveActivityConversationItems', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('includes permission, running, and completed-unread sessions in priority order', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-02T12:00:00.000Z'));

    const now = Date.now();
    const items = buildItems([
      {
        ...baseSession,
        id: 'unread',
        title: 'Unread task',
        lastMessageAt: now - 10_000,
        lastReadAt: now - 20_000,
        status: { type: 'idle' },
      } as SessionMeta,
      {
        ...baseSession,
        id: 'running',
        title: 'Running task',
        lastMessageAt: now - 30_000,
        lastRunningSeen: now,
        status: { type: 'running' },
      } as SessionMeta,
      {
        ...baseSession,
        id: 'permission',
        title: 'Permission task',
        lastMessageAt: now - 60_000,
        lastRunningSeen: now,
        status: { type: 'requestPermission' },
      } as SessionMeta,
      {
        ...baseSession,
        id: 'question',
        title: 'Question task',
        lastMessageAt: now - 70_000,
        lastRunningSeen: now,
        status: { type: 'requestPermission' },
      } as SessionMeta,
    ]);

    expect(items.map((item) => item.id)).toEqual(['permission', 'question', 'running', 'unread']);
    expect(items.map((item) => item.status)).toEqual([
      'permission',
      'permission',
      'running',
      'unread',
    ]);
    expect(items.find((item) => item.id === 'permission')?.permissionRequestId).toBeUndefined();
    expect(items.find((item) => item.id === 'permission')?.permissionCommand).toBeUndefined();
    expect(items.find((item) => item.id === 'question')?.permissionRequestId).toBeUndefined();
    expect(items.find((item) => item.id === 'question')?.permissionCommand).toBeUndefined();
    expect(
      countLiveActivityConversationStatuses({
        sessions: [
          {
            ...baseSession,
            id: 'unread',
            title: 'Unread task',
            lastMessageAt: now - 10_000,
            lastReadAt: now - 20_000,
            status: { type: 'idle' },
          } as SessionMeta,
          {
            ...baseSession,
            id: 'running',
            title: 'Running task',
            lastMessageAt: now - 30_000,
            lastRunningSeen: now,
            status: { type: 'running' },
          } as SessionMeta,
          {
            ...baseSession,
            id: 'permission',
            title: 'Permission task',
            lastMessageAt: now - 60_000,
            lastRunningSeen: now,
            status: { type: 'requestPermission' },
          } as SessionMeta,
          {
            ...baseSession,
            id: 'question',
            title: 'Question task',
            lastMessageAt: now - 70_000,
            lastRunningSeen: now,
            status: { type: 'requestPermission' },
          } as SessionMeta,
        ],
        currentUserId: 'user-1',
      })
    ).toEqual({ permission: 2, question: 0, running: 1, unread: 1 });
  });

  it('does not report a quiescent session as running only because its goal is active', () => {
    const session = {
      ...baseSession,
      status: { type: 'idle' },
      lastMessageAt: 100,
      lastReadAt: 200,
      latestGoal: {
        type: 'goal',
        threadId: 'thread-1',
        objective: 'Keep the objective available',
        status: 'active',
      },
    } as unknown as SessionMeta;

    expect(buildItems([session])).toEqual([]);
    expect(
      buildLiveActivityConversationItems({
        sessions: [session],
        currentUserId: 'user-1',
        defaultTitle: 'New Task',
        statusLabels: labels,
        formatUpdatedAt: (updatedAt) => String(updatedAt),
        liveSessionStatuses: new Map(),
      })
    ).toEqual([]);
  });

  it('filters stale permission and question requests when heartbeat expired', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-02T12:00:00.000Z'));

    const now = Date.now();
    const sessions = [
      {
        ...baseSession,
        id: 'permission-stale',
        title: 'Stale permission task',
        lastMessageAt: now - 1_000,
        lastRunningSeen: now - 240_000,
        status: { type: 'requestPermission' },
      },
      {
        ...baseSession,
        id: 'question-stale',
        title: 'Stale question task',
        lastMessageAt: now - 2_000,
        lastRunningSeen: now - 240_000,
        status: { type: 'requestPermission' },
      },
    ] as SessionMeta[];

    expect(buildItems(sessions)).toEqual([]);
    expect(
      countLiveActivityConversationCandidates({
        sessions,
        currentUserId: 'user-1',
      })
    ).toBe(0);
    expect(
      countLiveActivityConversationStatuses({
        sessions,
        currentUserId: 'user-1',
      })
    ).toEqual({ permission: 0, question: 0, running: 0, unread: 0 });
    expect(
      findLiveActivityPermissionAlertCandidate({
        sessions,
        currentUserId: 'user-1',
        defaultTitle: 'New Task',
      })
    ).toBeNull();
  });

  it('uses live session statuses when provided', () => {
    const sessions = [
      {
        ...baseSession,
        id: 'durable-running',
        title: 'Durable running task',
        lastMessageAt: 100,
        lastReadAt: 200,
        lastRunningSeen: Date.now(),
        status: { type: 'running' },
      },
      {
        ...baseSession,
        id: 'live-running',
        title: 'Live running task',
        lastMessageAt: 200,
        status: { type: 'idle' },
      },
      {
        ...baseSession,
        id: 'live-permission',
        title: 'Live permission task',
        lastMessageAt: 300,
        status: { type: 'idle' },
      },
    ] as SessionMeta[];
    const liveSessionStatuses = new Map<string, SessionStatus>([
      ['live-running', { type: 'running' }],
      ['live-permission', { type: 'requestPermission' }],
    ]);

    const items = buildLiveActivityConversationItems({
      sessions,
      currentUserId: 'user-1',
      defaultTitle: 'New Task',
      statusLabels: labels,
      formatUpdatedAt: (updatedAt) => String(updatedAt),
      liveSessionStatuses,
    });

    expect(items.map((item) => item.id)).toEqual(['live-permission', 'live-running']);
    expect(
      countLiveActivityConversationStatuses({
        sessions,
        currentUserId: 'user-1',
        liveSessionStatuses,
      })
    ).toEqual({ permission: 1, question: 0, running: 1, unread: 0 });
  });

  it('filters archived, other-user, quiet Agent-consumed, and already-read sessions', () => {
    const sessions = [
      {
        ...baseSession,
        id: 'read',
        lastMessageAt: 200,
        lastReadAt: 300,
        status: { type: 'idle' },
      },
      {
        ...baseSession,
        id: 'quiet-agent-consumed',
        lastMessageAt: 600,
        unreadMessageAt: null,
        lastReadAt: 100,
        status: { type: 'idle' },
      },
      {
        ...baseSession,
        id: 'archived',
        isArchived: true,
        lastMessageAt: 400,
        lastReadAt: 100,
      },
      {
        ...baseSession,
        id: 'other-user',
        userId: 'user-2',
        lastMessageAt: 500,
        lastReadAt: 100,
      },
    ] as SessionMeta[];

    expect(buildItems(sessions)).toEqual([]);
    expect(
      countLiveActivityConversationCandidates({
        sessions,
        currentUserId: 'user-1',
      })
    ).toBe(0);
  });

  it('preserves relative order among running sessions across parallel streaming ticks without rotating when > maxItems', () => {
    vi.useFakeTimers();
    const base = Date.parse('2026-06-02T12:00:00.000Z');
    vi.setSystemTime(base + 30_000);
    const makeRunning = (id: string, lastMessageAt: number): SessionMeta =>
      ({
        ...baseSession,
        id,
        title: `Task ${id}`,
        lastMessageAt,
        lastRunningSeen: lastMessageAt,
        status: { type: 'running' },
      }) as SessionMeta;

    const initial = buildLiveActivityConversationItems({
      sessions: [
        makeRunning('s-1', base + 5_000),
        makeRunning('s-2', base + 4_000),
        makeRunning('s-3', base + 3_000),
        makeRunning('s-4', base + 2_000),
        makeRunning('s-5', base + 1_000),
      ],
      currentUserId: 'user-1',
      defaultTitle: 'New Task',
      statusLabels: labels,
      formatUpdatedAt: String,
      maxItems: 4,
    });
    expect(initial.map((item) => item.status)).toEqual([
      'running',
      'running',
      'running',
      'running',
    ]);
    expect(initial.map((item) => item.id)).toEqual(['s-1', 's-2', 's-3', 's-4']);

    // Even when s-4 and s-5 tick newer than s-1..s-3, the displayed running slots do not ping-pong or rotate.
    const next = buildLiveActivityConversationItems({
      sessions: [
        makeRunning('s-1', base + 5_000),
        makeRunning('s-2', base + 4_000),
        makeRunning('s-3', base + 3_000),
        makeRunning('s-4', base + 20_000),
        makeRunning('s-5', base + 30_000),
      ],
      currentUserId: 'user-1',
      defaultTitle: 'New Task',
      statusLabels: labels,
      formatUpdatedAt: String,
      maxItems: 4,
      previousItems: initial,
    });
    expect(next.map((item) => item.id)).toEqual(['s-1', 's-2', 's-3', 's-4']);
  });

  it('computes semantic keys that ignore timestamps, relative labels, statusLabel, and known-brand logo text', () => {
    const baseItem = {
      id: 's-1',
      status: 'running' as const,
      statusLabel: 'Running',
      agentLogoKind: 'codex' as const,
      agentLogoText: 'CX',
      title: 'Fix build',
      updatedAt: 1_000,
      updatedAtLabel: 'now',
    };
    const key1 = buildLiveActivitySemanticKey({
      totalCount: 1,
      statusCounts: { permission: 0, question: 0, running: 1, unread: 0 },
      items: [baseItem],
    });
    const key2 = buildLiveActivitySemanticKey({
      totalCount: 1,
      statusCounts: { permission: 0, question: 0, running: 1, unread: 0 },
      items: [
        {
          ...baseItem,
          statusLabel: '运行中',
          agentLogoText: 'CODEX',
          updatedAt: 61_000,
          updatedAtLabel: '1m',
        },
      ],
    });
    expect(key2).toBe(key1);

    // Visual/interactive field changes MUST produce a distinct semantic key.
    const keyTitleChanged = buildLiveActivitySemanticKey({
      totalCount: 1,
      statusCounts: { permission: 0, question: 0, running: 1, unread: 0 },
      items: [{ ...baseItem, title: 'Fix build v2' }],
    });
    expect(keyTitleChanged).not.toBe(key1);

    // Unread-only summary resolves to ended with Lock Screen retention.
    expect(
      resolveLiveActivityLifecycle({
        totalCount: 1,
        statusCounts: { permission: 0, question: 0, running: 0, unread: 1 },
        items: [{ ...baseItem, status: 'unread' }],
      })
    ).toEqual({ lifecycle: 'ended', retainUnreadSummary: true });

    // Empty summary resolves to ended with immediate dismissal.
    expect(
      resolveLiveActivityLifecycle({
        totalCount: 0,
        statusCounts: { permission: 0, question: 0, running: 0, unread: 0 },
        items: [],
      })
    ).toEqual({ lifecycle: 'ended', retainUnreadSummary: false });
  });
});
