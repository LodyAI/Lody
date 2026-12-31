import {
  getEffectiveSessionActivitySummary as getTaskActivitySummary,
  mapSessionMetaToTaskListTask,
} from '../src/components/sessions/session-tasklist-mapping';
import { getSessionGitHubState } from '../src/lib/session-github-state';
import { describe, expect, test } from 'vitest';

import {
  planPullRequestLifecycle,
  type MachineId,
  type SessionId,
  type SessionMeta,
  type SessionStatus,
} from '@lody/shared';

import {
  buildChildSessionsByParent,
  buildSessionListRows,
  getLatestPullRequestInfo,
  partitionRepoSessionsByMachine,
  planSidebarMarkAllRead,
  selectSidebarTaskSessions,
  getEffectiveSessionActivitySummary,
} from '../src/components/sessions/session-list-rows';
import { buildGroups, type SessionListRow } from '../src/components/session-list';

const machineId = 'machine-1' as MachineId;

test('shows unavailable encrypted local-project history as a chat without adding a project or changing ordinary lists', () => {
  const chat = makeSession({ id: 'chat' });
  const project = makeSession({
    id: 'project-history',
    project: { kind: 'local', localProjectId: 'private-project' as never },
  });
  const projects = new Map();
  const rows = buildSessionListRows(selectSidebarTaskSessions([chat, project], projects, true), {
    scope: 'team',
    currentUserId: 'new-member',
    defaultTitle: 'History',
  });
  expect(rows.map((row) => row.sessionId)).toEqual(['chat', 'project-history']);
  expect(projects.size).toBe(0);
  expect(selectSidebarTaskSessions([chat, project], projects)).toEqual([chat]);
  projects.set(`${machineId}:private-project`, {});
  expect(selectSidebarTaskSessions([chat, project], projects, true)).toEqual([chat]);
});

test('lists only the chosen owners tasks when the team view filters by people', () => {
  const sessions = [
    makeSession({ id: 'mine', userId: 'me' }),
    makeSession({ id: 'alice-task', userId: 'alice' }),
    makeSession({ id: 'bob-task', userId: 'bob' }),
  ];
  const rows = buildSessionListRows(sessions, {
    scope: 'team',
    ownerIds: new Set(['alice', 'bob']),
    currentUserId: 'me',
    defaultTitle: 'Untitled',
  });
  expect(rows.map((row) => row.sessionId)).toEqual(['alice-task', 'bob-task']);
});

test('surfaces cross-repo linked PR info on sidebar rows for sessions without a GitHub remote', () => {
  const chatWithPr = makeSession({
    id: 'chat-with-pr',
    pullRequests: [{ url: 'https://github.com/other/repo/pull/42', status: 'open' }],
  });
  const localWithPr = makeSession({
    id: 'local-with-pr',
    project: { kind: 'local', localProjectId: 'local-1' as never },
    pullRequests: [{ url: 'https://github.com/other/repo/pull/99', status: 'draft' }],
  });
  const rows = buildSessionListRows([chatWithPr, localWithPr], {
    scope: 'my',
    currentUserId: 'user-1',
    defaultTitle: 'Untitled',
  });
  expect(rows[0]).toMatchObject({
    sessionId: 'chat-with-pr',
    repoFullName: null,
    prUrl: 'https://github.com/other/repo/pull/42',
    prNumber: 42,
    prStatus: 'open',
  });
  expect(rows[1]).toMatchObject({
    sessionId: 'local-with-pr',
    repoFullName: null,
    prUrl: 'https://github.com/other/repo/pull/99',
    prNumber: 99,
    prStatus: 'draft',
  });
});

function makeSession(overrides: Partial<SessionMeta> & { id: string }): SessionMeta {
  return {
    id: overrides.id as SessionId,
    machineId,
    createdAt: '2026-05-09T10:00:00.000Z',
    userId: 'user-1',
    cliType: 'builtin',
    agentType: 'codex',
    ...overrides,
  } as SessionMeta;
}

describe('buildSessionListRows child-time aggregation', () => {
  test("parent task's latestMessageAt reflects the most recent child activity", () => {
    const parent = makeSession({ id: 'parent', lastMessageAt: 1_000, title: 'Parent' });
    const child = makeSession({
      id: 'child',
      parentSessionId: 'parent' as SessionId,
      lastMessageAt: 4_000,
    });

    const tasks = buildSessionListRows(
      [parent],
      {
        scope: 'my',
        currentUserId: 'user-1',
        defaultTitle: 'Untitled',
      },
      [parent, child]
    );

    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.latestMessageAt).toBe(4_000);
  });

  test('parent task keeps its own time when newer than all children', () => {
    const parent = makeSession({ id: 'parent', lastMessageAt: 7_000, title: 'Parent' });
    const child = makeSession({
      id: 'child',
      parentSessionId: 'parent' as SessionId,
      lastMessageAt: 2_000,
    });

    const tasks = buildSessionListRows(
      [parent],
      {
        scope: 'my',
        currentUserId: 'user-1',
        defaultTitle: 'Untitled',
      },
      [parent, child]
    );

    expect(tasks[0]?.latestMessageAt).toBe(7_000);
  });

  test('does not treat durable running status as working without live presence', () => {
    const session = makeSession({
      id: 'session',
      title: 'Session',
      status: { type: 'running' },
      lastRunningSeen: Date.now(),
    });

    const tasks = buildSessionListRows([session], {
      scope: 'my',
      currentUserId: 'user-1',
      defaultTitle: 'Untitled',
    });

    expect(tasks[0]?.isWorking).toBe(false);
  });
});

describe('getEffectiveSessionActivitySummary child-status aggregation', () => {
  test('rolls child running, permission, unread, and latest message state into the parent', () => {
    const now = Date.now();
    const parent = makeSession({
      id: 'parent',
      status: { type: 'idle' },
      lastMessageAt: now - 10_000,
      lastReadAt: now,
    });
    const runningChild = makeSession({
      id: 'child-running',
      parentSessionId: parent.id,
      status: { type: 'idle' },
      lastMessageAt: now - 5_000,
      lastReadAt: now,
    });
    const permissionChild = makeSession({
      id: 'child-permission',
      parentSessionId: parent.id,
      status: { type: 'idle' },
      lastMessageAt: now - 2_000,
      lastReadAt: now - 3_000,
    });
    const map = buildChildSessionsByParent([parent, runningChild, permissionChild]);
    const liveSessionStatuses = new Map<string, SessionStatus>([
      [runningChild.id, { type: 'running' }],
      [permissionChild.id, { type: 'requestPermission' }],
    ]);

    const activity = getEffectiveSessionActivitySummary(parent, map, liveSessionStatuses);

    expect(activity).toMatchObject({
      isWorking: true,
      isWaitingPermission: true,
      hasUnreadMessages: true,
    });
    expect(activity.latestMessageAt).toBe(permissionChild.lastMessageAt);
  });

  test('ignores archived child status when building the child lookup', () => {
    const now = Date.now();
    const parent = makeSession({
      id: 'parent',
      status: { type: 'idle' },
      lastMessageAt: now - 10_000,
      lastReadAt: now,
    });
    const archivedChild = makeSession({
      id: 'archived-child',
      parentSessionId: parent.id,
      isArchived: true,
      status: { type: 'requestPermission' },
      lastRunningSeen: now,
      lastMessageAt: now,
    });
    const map = buildChildSessionsByParent([parent, archivedChild]);

    expect(getEffectiveSessionActivitySummary(parent, map)).toEqual({
      isWorking: false,
      isWaitingPermission: false,
      hasUnreadMessages: false,
      hasFailedTurn: false,
      latestMessageAt: parent.lastMessageAt,
    });
  });

  test('shows a failed latest turn until a later turn finishes, rolling in child Tabs', () => {
    const failed = makeSession({
      id: 'failed',
      title: 'Failed',
      lastFailedUserMsgId: 'turn-2',
      lastHandledUserMsgId: 'turn-2',
    });
    // A later turn that succeeded or was canceled moved the handled pointer past the failure.
    const recovered = makeSession({
      id: 'recovered',
      title: 'Recovered',
      lastFailedUserMsgId: 'turn-2',
      lastHandledUserMsgId: 'turn-3',
    });
    const parent = makeSession({ id: 'parent', title: 'Parent', lastHandledUserMsgId: 'turn-1' });
    const failedTab = makeSession({
      id: 'failed-tab',
      parentSessionId: parent.id,
      lastFailedUserMsgId: 'tab-turn',
      lastHandledUserMsgId: 'tab-turn',
    });
    const seenFailedParent = makeSession({
      id: 'seen-failed-parent',
      title: 'Seen Failed Parent',
      lastFailedUserMsgId: 'turn-1',
      lastHandledUserMsgId: 'turn-1',
      lastSeenFailedUserMsgId: 'turn-1',
    });
    const closedFailedParent = makeSession({
      id: 'closed-failed-parent',
      title: 'Closed Failed Parent',
      isTabClosed: true,
      lastFailedUserMsgId: 'turn-1',
      lastHandledUserMsgId: 'turn-1',
    });
    const healthyChild = makeSession({
      id: 'healthy-child',
      parentSessionId: closedFailedParent.id,
      lastHandledUserMsgId: 'child-1',
    });
    const closedFailedTabParent = makeSession({
      id: 'closed-failed-tab-parent',
      title: 'Closed Failed Tab Parent',
      lastHandledUserMsgId: 'turn-1',
    });
    const closedFailedTab = makeSession({
      id: 'closed-failed-tab',
      parentSessionId: closedFailedTabParent.id,
      isTabClosed: true,
      lastFailedUserMsgId: 'tab-turn',
      lastHandledUserMsgId: 'tab-turn',
    });
    const refailed = makeSession({
      id: 'refailed',
      title: 'Refailed',
      lastFailedUserMsgId: 'turn-4',
      lastHandledUserMsgId: 'turn-4',
      lastSeenFailedUserMsgId: 'turn-2',
    });

    const rows = buildSessionListRows(
      [
        failed,
        recovered,
        parent,
        seenFailedParent,
        closedFailedParent,
        closedFailedTabParent,
        refailed,
      ],
      { scope: 'my', currentUserId: 'user-1', defaultTitle: 'Untitled' },
      [
        failed,
        recovered,
        parent,
        failedTab,
        seenFailedParent,
        closedFailedParent,
        healthyChild,
        closedFailedTabParent,
        closedFailedTab,
        refailed,
      ]
    );

    expect(
      Object.fromEntries(rows.map((row) => [row.sessionId, Boolean(row.hasFailedTurn)]))
    ).toEqual({
      failed: true,
      recovered: false,
      parent: true,
      'seen-failed-parent': false,
      'closed-failed-parent': false,
      'closed-failed-tab-parent': false,
      refailed: true,
    });
  });
});

test('marks only the row whose Auto delivery stopped', () => {
  const at = { updatedAt: 1, prUrl: 'https://github.com/example/api/pull/7' };
  const stalled = makeSession({
    id: 'stalled',
    autoDelivery: { ...at, state: 'stalled', reason: 'ci_limit' },
  });
  const waiting = makeSession({ id: 'waiting', autoDelivery: { ...at, state: 'ci' } });
  const rows = buildSessionListRows([stalled, waiting], {
    scope: 'my',
    currentUserId: 'user-1',
    defaultTitle: 'Untitled',
  });
  expect(Object.fromEntries(rows.map((row) => [row.sessionId, row.deliveryStalled]))).toEqual({
    stalled: true,
    waiting: false,
  });
});

describe('buildSessionListRows repo + PR mapping', () => {
  test("shows a Project group's default-repository PR, matching the Info Bar", () => {
    const api = 'https://github.com/example/api/pull/7';
    const web = 'https://github.com/example/web/pull/9';
    const session = makeSession({
      id: 'session',
      title: 'Group session',
      project: { kind: 'github', repoFullName: 'example/api', branch: 'main' },
      projectRun: { name: 'group', members: {} } as unknown as SessionMeta['projectRun'],
      pullRequests: [
        { url: api, status: 'merged' },
        { url: web, status: 'open' },
      ],
      pullRequestState: { [web]: { s: 'f', t: 1 } },
    });

    const [row] = buildSessionListRows([session], {
      scope: 'my',
      currentUserId: 'user-1',
      defaultTitle: 'Untitled',
    });
    const task = mapSessionMetaToTaskListTask(session, 'Untitled');
    const infoBar = getSessionGitHubState(session);

    expect(infoBar.latestPr?.url).toBe(api);
    expect([row?.prUrl, row?.prStatus, row?.prCiState]).toEqual([api, 'merged', null]);
    expect([task.prUrl, task.prStatus, task.prCiState]).toEqual([api, 'merged', null]);
  });

  test('derives no readiness when the PR merge state is not clean', () => {
    const session = makeSession({
      id: 'session',
      title: 'PR session',
      project: { kind: 'github', repoFullName: 'loro-dev/lody', branch: 'main' },
      pullRequests: [{ url: 'https://github.com/loro-dev/lody/pull/42', status: 'open' }],
      pullRequestState: {
        'https://github.com/loro-dev/lody/pull/42': {
          s: 's',
          m: 'b',
          // Stale legacy readiness: must be ignored, never re-authorize merge.
          r: 'y',
          t: 1_752_000_000,
        },
      },
    });

    const tasks = buildSessionListRows([session], {
      scope: 'my',
      currentUserId: 'user-1',
      defaultTitle: 'Untitled',
    });

    expect(tasks[0]?.prReadiness).toBeNull();
  });

  test('projects m="q" to queued status with null readiness and clears when lifecycle merges', () => {
    const url = 'https://github.com/loro-dev/lody/pull/42';
    const queuedSession = makeSession({
      id: 'queued',
      title: 'Queued PR',
      project: { kind: 'github', repoFullName: 'loro-dev/lody', branch: 'main' },
      pullRequests: [{ url, status: 'open' }],
      pullRequestState: {
        [url]: { s: 's', m: 'q', t: 1_752_000_000 },
      },
    });
    expect(getLatestPullRequestInfo(queuedSession)).toMatchObject({
      url,
      number: 42,
      status: 'queued',
      ciState: 's',
      readiness: null,
    });
    const [row] = buildSessionListRows([queuedSession], {
      scope: 'my',
      currentUserId: 'user-1',
      defaultTitle: 'Untitled',
    });
    expect(row).toMatchObject({ prStatus: 'queued', prReadiness: null });

    const mergedWrite = planPullRequestLifecycle(
      { url, status: 'merged', updatedAt: '2026-07-17T10:05:00Z' },
      undefined,
      'webhook'
    )!;
    const mergedSession = makeSession({
      ...queuedSession,
      [mergedWrite.field]: mergedWrite.value,
    });
    expect(getLatestPullRequestInfo(mergedSession).status).toBe('merged');
    const [mergedRow] = buildSessionListRows([mergedSession], {
      scope: 'my',
      currentUserId: 'user-1',
      defaultTitle: 'Untitled',
    });
    expect(mergedRow?.prStatus).toBe('merged');
  });
});

describe('buildSessionListRows opened-by provenance', () => {
  test('a parentSessionId child keeps its own child aggregation and is not confused with an opened session', () => {
    // The sidebar never receives child sessions (they are filtered upstream by
    // `sessionListAtom`), but a child that also carries `openedBySessionId`
    // must still roll up as a child rather than being re-parented by it.
    const parent = makeSession({ id: 'parent', lastMessageAt: 1_000 });
    const child = makeSession({
      id: 'child',
      parentSessionId: 'parent' as SessionId,
      openedBySessionId: 'parent' as SessionId,
      lastMessageAt: 5_000,
    });

    const rows = buildSessionListRows(
      [parent],
      { scope: 'my', currentUserId: 'user-1', defaultTitle: 'Untitled' },
      [parent, child]
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]?.sessionId).toBe('parent');
    expect(rows[0]?.latestMessageAt).toBe(5_000);
  });
});

describe.each([getEffectiveSessionActivitySummary, getTaskActivitySummary])(
  'conversation activity',
  (summarize) => {
    test('only standalone conversations expose unread, including rolled-up Tab output', () => {
      const child = makeSession({
        id: 'child',
        openedBySessionId: 'opener' as SessionId,
        lastMessageAt: 200,
        unreadMessageAt: 150,
        lastReadAt: 100,
      });
      const tab = makeSession({ id: 'tab', parentSessionId: child.id, lastMessageAt: 300 });
      const tabs = buildChildSessionsByParent([child, tab]);
      const presence = new Map<string, SessionStatus>([[tab.id, { type: 'requestPermission' }]]);
      expect(summarize(child, tabs, presence)).toMatchObject({
        hasUnreadMessages: false,
        isWaitingPermission: true,
        latestMessageAt: 300,
      });
      expect(
        summarize({
          ...child,
          openedBySessionId: undefined,
          parentConversationId: 'other' as SessionId,
        }).hasUnreadMessages
      ).toBe(false);
      const standalone = { ...child, parentConversationId: null };
      expect(summarize(standalone).hasUnreadMessages).toBe(true);
      expect(summarize({ ...standalone, lastReadAt: 200 }).hasUnreadMessages).toBe(false);
      expect(summarize({ ...standalone, lastReadAt: 200 }, tabs).hasUnreadMessages).toBe(true);
      expect(planSidebarMarkAllRead([child], new Map([[child.id, child]]), tabs)).toEqual([]);
    });

    test('ignores closed output while retaining live status and open child unread', () => {
      const parent = makeSession({ id: 'parent', isTabClosed: true, lastMessageAt: 100 });
      const child = makeSession({
        id: 'child',
        parentSessionId: parent.id,
        isTabClosed: true,
        lastMessageAt: 200,
      });
      const children = new Map([[parent.id, [child]]]);
      const presence = new Map<string, SessionStatus>([[child.id, { type: 'requestPermission' }]]);
      expect(summarize(parent, children, presence)).toMatchObject({
        hasUnreadMessages: false,
        isWorking: true,
        isWaitingPermission: true,
        latestMessageAt: 200,
      });
      child.isTabClosed = false;
      expect(summarize(parent, children, presence).hasUnreadMessages).toBe(true);
      child.lastReadAt = 200;
      expect(summarize(parent, children, presence).hasUnreadMessages).toBe(false);
    });
  }
);

test('My rows exclude other members even on my machines', () => {
  const rows = buildSessionListRows(
    [
      makeSession({ id: 'assigned', userId: 'me', machineId: 'other' as MachineId }),
      makeSession({ id: 'transferred', userId: 'colleague' }),
      makeSession({ id: 'unrelated', userId: 'colleague', machineId: 'other' as MachineId }),
    ],
    {
      scope: 'my',
      currentUserId: 'me',
      defaultTitle: 'Chat',
    }
  );
  expect(rows.map((row) => row.sessionId)).toEqual(['assigned']);
});

describe('planSidebarMarkAllRead', () => {
  test('sweeps unread local-project, woken-snooze, manual-unread, and open child-tab rows without touching closed tabs or future snoozes', () => {
    const nowMs = 10_000;
    const localUnread = makeSession({
      id: 'local-unread',
      project: { kind: 'local', localProjectId: 'proj-1' as never },
      lastMessageAt: 5_000,
      lastReadAt: 1_000,
    });
    const parentReadWithUnreadChild = makeSession({
      id: 'parent-read',
      project: { kind: 'local', localProjectId: 'proj-1' as never },
      lastMessageAt: 4_000,
      lastReadAt: 4_000,
    });
    const openUnreadChild = makeSession({
      id: 'open-child',
      parentSessionId: parentReadWithUnreadChild.id,
      lastMessageAt: 4_000,
      lastReadAt: 2_000,
    });
    const closedUnreadChild = makeSession({
      id: 'closed-child',
      parentSessionId: parentReadWithUnreadChild.id,
      isTabClosed: true,
      lastMessageAt: 4_500,
    });
    const bothUnreadParent = makeSession({
      id: 'both-unread',
      lastMessageAt: 7_000,
      unreadMessageAt: 7_500,
      lastReadAt: 1_000,
    });
    const bothUnreadChild = makeSession({
      id: 'both-unread-child',
      parentSessionId: bothUnreadParent.id,
      lastMessageAt: 6_000,
      lastReadAt: 1_000,
    });
    const wokenSnooze = makeSession({
      id: 'woken-snooze',
      lastMessageAt: 2_000,
      lastReadAt: 2_000,
      snoozedUntil: 8_000,
    });
    const futureSnoozeWithNewReply = makeSession({
      id: 'future-snooze',
      lastMessageAt: 3_500,
      lastReadAt: 1_000,
      snoozedUntil: 50_000,
    });

    const allSessions = [
      localUnread,
      parentReadWithUnreadChild,
      openUnreadChild,
      closedUnreadChild,
      bothUnreadParent,
      bothUnreadChild,
      wokenSnooze,
      futureSnoozeWithNewReply,
    ];
    const sessionById = new Map(allSessions.map((session) => [session.id, session]));
    const childSessionsByParent = buildChildSessionsByParent(allSessions);

    const chains = planSidebarMarkAllRead(
      [
        { id: localUnread.id, latestMessageAt: localUnread.lastMessageAt },
        { id: localUnread.id, latestMessageAt: localUnread.lastMessageAt },
        {
          id: parentReadWithUnreadChild.id,
          latestMessageAt: parentReadWithUnreadChild.lastMessageAt,
        },
        { id: bothUnreadParent.id, latestMessageAt: bothUnreadParent.lastMessageAt },
        { id: wokenSnooze.id, latestMessageAt: wokenSnooze.snoozedUntil },
        {
          id: futureSnoozeWithNewReply.id,
          latestMessageAt: futureSnoozeWithNewReply.lastMessageAt,
        },
      ],
      sessionById,
      childSessionsByParent,
      nowMs
    );

    expect(chains).toEqual([
      [{ sessionId: localUnread.id, lastMessageAt: 5_000 }],
      [{ sessionId: openUnreadChild.id, lastMessageAt: 4_000 }],
      [
        { sessionId: bothUnreadChild.id, lastMessageAt: 6_000 },
        { sessionId: bothUnreadParent.id, lastMessageAt: 7_500 },
      ],
      [{ sessionId: futureSnoozeWithNewReply.id, lastMessageAt: 3_500 }],
    ]);
  });
});

describe('buildSessionListRows machine filter', () => {
  test('filters by machineIds in both my and team scopes, including cross-machine opened sessions', () => {
    const parentOnA = makeSession({
      id: 'parent-a',
      userId: 'user-1',
      machineId: 'machine-a' as SessionMeta['machineId'],
    });
    const childOnB = makeSession({
      id: 'child-b',
      userId: 'user-1',
      machineId: 'machine-b' as SessionMeta['machineId'],
      openedBySessionId: 'parent-a' as SessionId,
    });
    const teammateOnB = makeSession({
      id: 'teammate-b',
      userId: 'user-2',
      machineId: 'machine-b' as SessionMeta['machineId'],
    });
    const all = [parentOnA, childOnB, teammateOnB];

    expect(
      buildSessionListRows(
        all,
        {
          scope: 'my',
          machineIds: new Set(['machine-b']),
          currentUserId: 'user-1',
          defaultTitle: 'Untitled',
        },
        all
      ).map((row) => row.sessionId)
    ).toEqual(['child-b']);

    expect(
      buildSessionListRows(
        all,
        {
          scope: 'team',
          ownerIds: new Set(['user-2']),
          machineIds: new Set(['machine-b']),
          currentUserId: 'user-1',
          defaultTitle: 'Untitled',
        },
        all
      ).map((row) => row.sessionId)
    ).toEqual(['teammate-b']);

    expect(
      buildSessionListRows(
        all,
        {
          scope: 'team',
          machineIds: new Set(['machine-a']),
          currentUserId: 'user-1',
          defaultTitle: 'Untitled',
        },
        all
      ).map((row) => row.sessionId)
    ).toEqual(['parent-a']);
  });
});

describe('partitionRepoSessionsByMachine', () => {
  const cloud = 'cloud-machine' as MachineId;
  const laptop = 'laptop' as MachineId;
  const repoRow = (
    sessionId: string,
    rowMachineId: MachineId | undefined,
    openedByRowSessionId: string | null = null
  ): SessionListRow =>
    ({
      sessionId,
      title: sessionId,
      branchName: 'main',
      repoFullName: 'fe/ai-canvas',
      machineId: rowMachineId,
      openedByRowSessionId,
    }) as SessionListRow;
  const groupedMachines = new Set<MachineId>([cloud]);
  const ids = (rows: readonly SessionListRow[] | undefined) =>
    (rows ?? []).map((row) => row.sessionId);

  test('files a session under the group of the machine it runs on', () => {
    const { byMachine, rest } = partitionRepoSessionsByMachine(
      [repoRow('on-cloud', cloud), repoRow('on-laptop', laptop), repoRow('unknown', undefined)],
      (id) => groupedMachines.has(id)
    );
    expect([...byMachine.keys()]).toEqual([cloud]);
    expect(ids(byMachine.get(cloud))).toEqual(['on-cloud']);
    expect(ids(rest)).toEqual(['on-laptop', 'unknown']);
  });

  test('keeps an opened session in the group of its opener tree', () => {
    const { byMachine, rest } = partitionRepoSessionsByMachine(
      [
        repoRow('cloud-opener', cloud),
        repoRow('laptop-child', laptop, 'cloud-opener'),
        repoRow('laptop-opener', laptop),
        repoRow('cloud-child', cloud, 'laptop-opener'),
        repoRow('cloud-grandchild', laptop, 'laptop-child'),
      ],
      (id) => groupedMachines.has(id)
    );
    expect(ids(byMachine.get(cloud))).toEqual(['cloud-opener', 'laptop-child', 'cloud-grandchild']);
    expect(ids(rest)).toEqual(['laptop-opener', 'cloud-child']);
  });

  test('ends an opener cycle at the row itself', () => {
    const { byMachine, rest } = partitionRepoSessionsByMachine(
      [repoRow('a', cloud, 'b'), repoRow('b', laptop, 'a')],
      (id) => groupedMachines.has(id)
    );
    expect(ids(byMachine.get(cloud)).length + ids(rest).length).toBe(2);
  });
});

describe('GitLab sidebar repo group navigation target', () => {
  test('derives GitLab host and machineId from the latest-activity session in a multi-machine group', () => {
    const olderSession = makeSession({
      id: 'gl-old',
      machineId: 'old-machine' as MachineId,
      lastMessageAt: 1_000,
      project: {
        kind: 'gitlab',
        remoteRepo: {
          provider: 'gitlab',
          baseUrl: 'https://old.corp.internal',
          repoPath: 'platform/web',
        },
        branch: 'main',
      },
      isWorktree: true,
    });
    const newerSession = makeSession({
      id: 'gl-new',
      machineId: 'new-machine' as MachineId,
      lastMessageAt: 5_000,
      project: {
        kind: 'gitlab',
        remoteRepo: {
          provider: 'gitlab',
          baseUrl: 'https://git.corp.internal/gitlab',
          repoPath: 'platform/web',
        },
        branch: 'main',
      },
      isWorktree: true,
    });
    const rows = buildSessionListRows([olderSession, newerSession], {
      scope: 'my',
      currentUserId: 'user-1',
      defaultTitle: 'Untitled',
    });

    const groups = buildGroups(rows, [], false);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.repoNavigationTarget).toEqual({
      provider: 'gitlab',
      remoteRepo: {
        provider: 'gitlab',
        baseUrl: 'https://git.corp.internal/gitlab',
        repoPath: 'platform/web',
      },
      machineId: 'new-machine',
    });
  });
});
