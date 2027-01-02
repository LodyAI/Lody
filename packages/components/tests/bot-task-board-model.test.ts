import { describe, expect, it } from 'vitest';
import type {
  BotId,
  MachineId,
  SessionHistory,
  SessionId,
  SessionMeta,
  SessionStatus,
} from '@lody/shared';
import {
  advanceBotUnreadTracker,
  advanceBotUnreadTrackers,
  buildBotTaskBoard,
  buildBotTaskBoardSections,
  buildBotTaskMemberTree,
  countBotNeedsYouTasks,
  EMPTY_BOT_UNREAD_TRACKER,
  extractBotTaskLatestContext,
  formatBotTaskPreviewText,
  hasMultiplePullRequestRepos,
  resolveBotSidebarBadgeCount,
  resolveBotTaskConversationContext,
  resolveBotTaskOrigin,
  resolveOwnerSessionForPullRequest,
  summarizeBotTaskBoardPullRequests,
} from '../src/components/bot/bot-task-board-model';
import { buildSidebarParentLookup } from '../src/lib/session-opened-by-tree';
import type { BotTaskTreeNode } from '../src/components/bot/bot-task-board-model';
import type { ConversationView } from '../src/lib/conversation-view';
import { buildChildSessionsByParent } from '../src/components/sessions/session-list-rows';
import { extractActiveSessionIdFromPathname } from '../src/inbox/sources/shared';

const machineId = 'machine-1' as MachineId;
const created = (minute: number) => `2026-11-12T00:${String(minute).padStart(2, '0')}:00.000Z`;

const session = (id: string, overrides: Partial<SessionMeta> = {}): SessionMeta =>
  ({
    id,
    machineId,
    userId: 'user-1',
    createdAt: created(0),
    cliType: 'builtin',
    agentType: 'claude',
    project: { kind: 'local', localProjectId: 'proj-a' },
    ...overrides,
  }) as SessionMeta;

const coordinator = session('coordinator', { bot: { version: 1 }, lastMessageAt: 10 });

const botSession = (
  id: string,
  lastMessageAt: number,
  lastReadAt?: number,
  overrides: Partial<SessionMeta> = {}
): SessionMeta =>
  session(id, {
    bot: { version: 1, mode: 'bot', name: 'Lody' } as SessionMeta['bot'],
    project: undefined,
    lastMessageAt,
    lastReadAt,
    ...overrides,
  });

type BoardOptions = Partial<Parameters<typeof buildBotTaskBoard>[0]> & {
  live?: Record<string, SessionStatus>;
};

function board(sessions: SessionMeta[], { live, ...rest }: BoardOptions = {}) {
  return buildBotTaskBoard({
    sessions,
    childSessionsByParent: buildChildSessionsByParent(sessions),
    coordinatorSessionId: coordinator.id,
    sessionScope: { kind: 'owner_only', ownerUserId: 'user-1' },
    liveSessionStatuses: new Map(Object.entries(live ?? {})),
    sendStates: {},
    ...rest,
  });
}

const ids = (rows: { session: SessionMeta | null }[]) => rows.map((row) => row.session?.id);
const openedByCoord = () => ({ openedBySessionId: coordinator.id as SessionId });

describe('project board', () => {
  it('buckets each conversation by what it needs from the user', () => {
    const result = board(
      [
        coordinator,
        session('asks', { ...openedByCoord(), awaitingUserSince: 5 }),
        session('permission', openedByCoord()),
        session('running', openedByCoord()),
        session('finished', { ...openedByCoord(), lastMessageAt: 20, lastReadAt: 10 }),
        session('accepted', {
          ...openedByCoord(),
          lastMessageAt: 5,
          lastReadAt: 9,
          botTaskAcceptedAt: 6,
        }),
        session('settled-by-bot', {
          ...openedByCoord(),
          lastMessageAt: 8,
          lastReadAt: 8,
          settledAt: 10,
        }),
        session('settled-reopened', {
          ...openedByCoord(),
          lastMessageAt: 25,
          lastReadAt: 25,
          settledAt: 10,
        }),
        session('reopened', {
          ...openedByCoord(),
          lastMessageAt: 30,
          lastReadAt: 30,
          botTaskAcceptedAt: 25,
        }),
      ],
      { live: { permission: { type: 'requestPermission' }, running: { type: 'running' } } }
    );

    expect(ids(result.needsYou).sort()).toEqual(['asks', 'permission']);
    expect(ids(result.working)).toEqual(['running']);
    expect(result.review).toEqual([]);
    expect(ids(result.accepted)).toEqual([
      'reopened',
      'settled-reopened',
      'finished',
      'settled-by-bot',
      'accepted',
    ]);
  });

  it('lists what a task opened when the Bot hosts it, and never the Bot chat', () => {
    const sessions = [
      coordinator,
      session('child', openedByCoord()),
      session('grandchild', { openedBySessionId: 'child' as SessionId, awaitingUserSince: 5 }),
    ];
    const hostedSessionIds = new Set(['child', 'grandchild', 'coordinator']);
    expect(ids(board(sessions).needsYou)).toEqual([]);
    const result = board(sessions, { hostedSessionIds });
    expect(ids(result.needsYou)).toEqual(['grandchild']);
    expect(ids(Object.values(result).flat()).sort()).toEqual(['child', 'grandchild']);
    expect(
      countBotNeedsYouTasks({
        sessions,
        hostedSessionIds,
        childSessionsByParent: buildChildSessionsByParent(sessions),
        botSessionId: coordinator.id,
        sessionScope: { kind: 'owner_only', ownerUserId: 'user-1' },
        liveSessionStatuses: new Map(),
        sendStates: {},
      })
    ).toBe(1);
  });

  it('marks a conversation the user started and handed over, not one the Bot started', () => {
    const sessions = [
      coordinator,
      session('child', { ...openedByCoord(), openedByBotId: 'atlas' as BotId }),
      session('mine', { workItemId: 'mine', openedByBotId: 'atlas' as BotId }),
    ];
    const rows = Object.values(
      board(sessions, { botId: 'atlas' as BotId, hostedSessionIds: new Set(['child']) })
    ).flat();
    expect(rows.filter((row) => row.isHandedOver).map((row) => row.session?.id)).toEqual(['mine']);
    expect(rows).toHaveLength(2);
  });

  it('keeps accepted archived tasks out of active buckets and attaches PR state', () => {
    const result = board([
      coordinator,
      session('second', { ...openedByCoord(), createdAt: created(2) }),
      session('first-archived', { ...openedByCoord(), createdAt: created(1), isArchived: true }),
      session('third', { ...openedByCoord(), createdAt: created(3) }),
      session('manual', { createdAt: created(0) }),
    ]);
    const rows = Object.values(result).flat();
    expect(rows.map((row) => row.session?.id).sort()).toEqual(['second', 'third']);

    const acceptedArchived = board([
      coordinator,
      session('accepted-archived', {
        title: 'Desktop foreground notification',
        ...openedByCoord(),
        createdAt: created(1),
        botTaskAcceptedAt: 20,
        isArchived: true,
      }),
    ]);
    expect(acceptedArchived.accepted).toHaveLength(1);
    expect(acceptedArchived.accepted[0]?.session?.title).toBe('Desktop foreground notification');

    const withPr = board([
      coordinator,
      session('pr-task', {
        ...openedByCoord(),
        pullRequests: [{ url: 'https://github.com/LodyAI/lody/pull/2631', status: 'open' }],
        pullRequestState: {
          'https://github.com/LodyAI/lody/pull/2631': { s: 's', m: 'c', t: 1 },
        },
      }),
    ]);
    expect(withPr.review).toEqual([]);
    expect(withPr.accepted[0]?.pullRequest).toMatchObject({
      repoFullName: 'LodyAI/lody',
      number: 2631,
      status: 'open',
      ci: 's',
      readiness: 'y',
    });
  });

  it('lists only the coordinator’s own tasks, wherever they run', () => {
    const result = board([
      coordinator,
      session('dispatched-elsewhere', {
        ...openedByCoord(),
        project: { kind: 'github', repoFullName: 'acme/other' },
      }),
      session('manual'),
      session('other-project', { project: { kind: 'local', localProjectId: 'proj-b' } }),
      session('archived', { isArchived: true }),
      session('tab', { parentSessionId: 'manual' as SessionId }),
      session('second-coordinator', { bot: { version: 1 } }),
      session('teammate', { userId: 'user-2' }),
      session('teammate-dispatched', { userId: 'user-2', ...openedByCoord() }),
    ]);

    expect(ids(Object.values(result).flat())).toEqual(['dispatched-elsewhere']);

    const teamSessions = [
      coordinator,
      session('dispatched-elsewhere', {
        ...openedByCoord(),
        workItemId: 'wi-shared',
        project: { kind: 'github', repoFullName: 'acme/other' },
      }),
      session('teammate', { userId: 'user-2', awaitingUserSince: 10 }),
      session('teammate-dispatched', {
        userId: 'user-2',
        ...openedByCoord(),
        workItemId: 'wi-shared',
        awaitingUserSince: 20,
      }),
    ];
    const teamResult = board(teamSessions, { sessionScope: { kind: 'team_shared' } });
    expect(teamResult.needsYou).toHaveLength(1);
    expect(teamResult.needsYou[0]?.members.map((m) => m.session.id).sort()).toEqual([
      'dispatched-elsewhere',
      'teammate-dispatched',
    ]);
    expect(
      countBotNeedsYouTasks({
        sessions: teamSessions,
        childSessionsByParent: buildChildSessionsByParent(teamSessions),
        botSessionId: coordinator.id,
        sessionScope: { kind: 'team_shared' },
        liveSessionStatuses: new Map(),
        sendStates: {},
      })
    ).toBe(1);
    expect(
      countBotNeedsYouTasks({
        sessions: teamSessions,
        childSessionsByParent: buildChildSessionsByParent(teamSessions),
        botSessionId: coordinator.id,
        sessionScope: { kind: 'owner_only', ownerUserId: 'user-1' },
        liveSessionStatuses: new Map(),
        sendStates: {},
      })
    ).toBe(0);
  });

  it('derives cross-project and cross-machine origins and counts Bot needs-you child tasks', () => {
    const bot = session('bot-main', { bot: { version: 1 }, project: undefined });
    const originOpts = {
      machineNamesById: new Map<string, string>([
        [machineId, 'Mac Studio'],
        ['machine-2', 'Linux Box'],
      ]),
      localProjectNamesByKey: new Map<string, string>([[`${machineId}:proj-ios`, 'lody-ios']]),
    };
    const localChild = session('child-local', {
      openedBySessionId: bot.id as SessionId,
      project: { kind: 'local', localProjectId: 'proj-ios' },
      awaitingUserSince: 100,
    });
    const githubChild = session('child-gh', {
      machineId: 'machine-2' as MachineId,
      openedBySessionId: bot.id as SessionId,
      project: { kind: 'github', repoFullName: 'LodyAI/Lody', branch: 'main' },
    });
    const chatChild = session('child-chat', {
      machineId: 'machine-2' as MachineId,
      openedBySessionId: bot.id as SessionId,
      project: undefined,
    });

    expect(
      [localChild, githubChild, chatChild].map((item) => resolveBotTaskOrigin(item, originOpts))
    ).toEqual([
      { kind: 'local', label: 'lody-ios', detail: 'Mac Studio' },
      { kind: 'github', label: 'LodyAI/Lody', detail: 'Linux Box' },
      { kind: 'machine', label: 'Linux Box' },
    ]);

    expect(
      resolveBotTaskOrigin(localChild, { machineNamesById: originOpts.machineNamesById })
    ).toEqual({
      kind: 'machine',
      label: 'Mac Studio',
    });
    expect(resolveBotTaskOrigin(localChild)).toBeNull();

    const all = [bot, localChild, githubChild, chatChild];
    const live = new Map<string, SessionStatus>([['child-gh', { type: 'requestPermission' }]]);
    const built = board(all, {
      coordinatorSessionId: bot.id,
      liveSessionStatuses: live,
      ...originOpts,
    });
    expect(built.needsYou.map((row) => row.origin?.label).sort()).toEqual([
      'LodyAI/Lody',
      'lody-ios',
    ]);
    expect(
      countBotNeedsYouTasks({
        sessions: all,
        childSessionsByParent: buildChildSessionsByParent(all),
        botSessionId: bot.id,
        sessionScope: { kind: 'owner_only', ownerUserId: 'user-1' },
        liveSessionStatuses: live,
        sendStates: {},
      })
    ).toBe(2);
  });

  it('groups collaborating child sessions under one WorkItem and unions multi-repo PRs', () => {
    const soloFirst = session('solo-first', {
      ...openedByCoord(),
      createdAt: created(1),
      lastMessageAt: 10,
      lastReadAt: 5,
    });
    const implLead = session('impl-lead', {
      title: 'Implement ACP token refresh',
      ...openedByCoord(),
      createdAt: created(2),
      lastMessageAt: 20,
      lastReadAt: 20,
      workItemId: 'impl-lead',
      workItemRole: 'implement',
      pullRequests: [
        { url: 'https://github.com/LodyAI/acp-extension-pi/pull/18', status: 'open' },
        { url: 'https://github.com/LodyAI/lody/pull/2701', status: 'draft' },
      ],
      pullRequestState: {
        'https://github.com/LodyAI/acp-extension-pi/pull/18': { s: 's', m: 'c', t: 1 },
      },
    });
    const reviewPartner = session('review-partner', {
      title: 'Independent security review',
      ...openedByCoord(),
      createdAt: created(5),
      lastMessageAt: 35,
      lastReadAt: 10,
      workItemId: 'impl-lead',
      workItemRole: 'review',
      pullRequests: [
        { url: 'https://github.com/LodyAI/acp-extension-pi/pull/18', status: 'open' },
        { url: 'https://github.com/LodyAI/lody/pull/2702', status: 'merged' },
      ],
    });
    const soloThird = session('solo-third', {
      ...openedByCoord(),
      createdAt: created(3),
      lastMessageAt: 15,
      lastReadAt: 5,
    });

    const result = board([coordinator, soloFirst, implLead, soloThird, reviewPartner], {
      live: { 'review-partner': { type: 'running' } },
      workItems: {
        'impl-lead': {
          id: 'impl-lead',
          title: 'ACP submodule token refresh',
          mode: 'direct',
          externalRefs: [
            {
              kind: 'linear_issue',
              label: 'ENG-204',
              uri: 'https://linear.app/lody/issue/ENG-204',
            },
          ],
          createdAt: 100,
          updatedAt: 200,
        },
      },
    });

    const rows = Object.values(result).flat();
    expect(rows).toHaveLength(3);

    const byWorkItem = new Map(rows.map((row) => [row.workItemId, row]));
    expect([...byWorkItem.keys()].sort()).toEqual(['impl-lead', 'solo-first', 'solo-third']);

    const grouped = byWorkItem.get('impl-lead')!;
    expect(grouped).toMatchObject({
      bucket: 'working',
      workItemTitle: 'ACP submodule token refresh',
      collaborationMode: 'direct',
      externalRefs: [
        { kind: 'linear_issue', label: 'ENG-204', uri: 'https://linear.app/lody/issue/ENG-204' },
      ],
    });
    expect(
      grouped.members.map((m) => ({ id: m.session.id, role: m.role, bucket: m.bucket }))
    ).toEqual([
      { id: 'impl-lead', role: 'implement', bucket: 'accepted' },
      { id: 'review-partner', role: 'review', bucket: 'working' },
    ]);
    expect(grouped.pullRequests.map((pr) => `${pr.repoFullName}#${pr.number}`)).toEqual([
      'LodyAI/lody#2701',
      'LodyAI/acp-extension-pi#18',
      'LodyAI/lody#2702',
    ]);
    expect(hasMultiplePullRequestRepos(grouped.pullRequests)).toBe(true);
    expect(
      resolveOwnerSessionForPullRequest(grouped, 'https://github.com/LodyAI/lody/pull/2701')
    ).toBe('impl-lead');
    expect(
      resolveOwnerSessionForPullRequest(grouped, 'https://github.com/LodyAI/lody/pull/2702')
    ).toBe('review-partner');
  });

  it('includes standalone Blackboard Task Cards without child sessions and summarizes multi-repo PR CI/mergeability', () => {
    const childSession = session('child-1', {
      ...openedByCoord(),
      createdAt: created(5),
      lastMessageAt: 500,
      pullRequests: [
        {
          url: 'https://github.com/LodyAI/lody/pull/3270',
          repoFullName: 'LodyAI/lody',
          number: 3270,
          status: 'open',
        } as never,
        {
          url: 'https://github.com/LodyAI/sorbet/pull/324',
          repoFullName: 'LodyAI/sorbet',
          number: 324,
          status: 'open',
        } as never,
      ],
      pullRequestState: {
        'https://github.com/LodyAI/lody/pull/3270': { s: 's', m: 'c', t: 100 },
        'https://github.com/LodyAI/sorbet/pull/324': { s: 'f', m: 'd', t: 100 },
      },
    });
    const result = board([coordinator, childSession], {
      workItems: {
        'wi-proposed': {
          id: 'wi-proposed',
          title: 'Refactor auth middleware',
          stage: 'proposed',
          summary: 'Split token verification from session loading across 2 packages.',
          pendingAction: 'Confirm whether to keep legacy cookie fallback.',
          createdAt: Date.parse(created(1)),
          updatedAt: 900,
        },
        'wi-done': {
          id: 'wi-done',
          title: 'Verify webhook timeout default',
          stage: 'done',
          progressNote: 'Confirmed default is 30s in gateway config.',
          acceptedAt: 800,
          createdAt: Date.parse(created(2)),
          updatedAt: 800,
        },
        'wi-archived': {
          id: 'wi-archived',
          title: 'Dismissed idea',
          stage: 'proposed',
          archivedAt: 700,
          createdAt: Date.parse(created(3)),
          updatedAt: 700,
        },
      },
    });

    expect(result.needsYou).toHaveLength(1);
    expect(result.needsYou[0]).toMatchObject({
      workItemId: 'wi-proposed',
      workItemTitle: 'Refactor auth middleware',
      stage: 'proposed',
      isStandalone: true,
      session: null,
      pendingAction: 'Confirm whether to keep legacy cookie fallback.',
    });
    expect(result.review).toEqual([]);
    expect(result.accepted).toHaveLength(2);
    expect(result.accepted.find((row) => row.workItemId === 'wi-done')).toMatchObject({
      workItemId: 'wi-done',
      stage: 'done',
      isStandalone: true,
    });
    const childRow = result.accepted.find((row) => row.workItemId === 'child-1')!;
    expect(summarizeBotTaskBoardPullRequests(childRow.pullRequests)).toEqual({
      total: 2,
      mergeable: 1,
      merged: 0,
      failingCi: 1,
      pendingCi: 0,
      conflicts: 1,
      draft: 0,
      open: 2,
    });
  });

  it('keeps blocked tasks in needsYou while siblings run, invalidates acceptance on new activity, and includes manually grouped members', () => {
    const impl = session('impl-1', {
      ...openedByCoord(),
      workItemId: 'wi-squad',
      workItemRole: 'implement',
      createdAt: created(1),
      lastMessageAt: 500,
    });
    const manualReviewer = session('manual-review-1', {
      workItemId: 'wi-squad',
      workItemRole: 'review',
      createdAt: created(2),
      lastMessageAt: 600,
      pullRequests: [
        {
          url: 'https://github.com/LodyAI/lody/pull/3400',
          repoFullName: 'LodyAI/lody',
          number: 3400,
          status: 'open',
        } as never,
      ],
    });
    const reactivated = session('reactivated-1', {
      ...openedByCoord(),
      workItemId: 'reactivated-1',
      createdAt: created(3),
      lastMessageAt: 900,
      botTaskAcceptedAt: 400,
    });

    const result = board([coordinator, impl, manualReviewer, reactivated], {
      live: { 'impl-1': { type: 'running' } },
      workItems: {
        'wi-squad': {
          id: 'wi-squad',
          title: 'Squad blocked on decision',
          stage: 'blocked',
          createdAt: Date.parse(created(1)),
          updatedAt: 600,
        },
        'reactivated-1': {
          id: 'reactivated-1',
          title: 'Previously done then re-activated',
          stage: 'done',
          acceptedAt: 400,
          createdAt: Date.parse(created(3)),
          updatedAt: 400,
        },
      },
    });

    expect(result.needsYou).toHaveLength(1);
    expect(result.needsYou[0]).toMatchObject({
      workItemId: 'wi-squad',
      bucket: 'needsYou',
      stage: 'blocked',
    });
    expect(result.needsYou[0]!.members.map((m) => m.session.id)).toEqual([
      'impl-1',
      'manual-review-1',
    ]);
    expect(result.needsYou[0]!.pullRequests.map((p) => p.number)).toEqual([3400]);
    expect(result.review).toEqual([]);
    expect(result.accepted).toHaveLength(1);
    expect(result.accepted[0]).toMatchObject({
      workItemId: 'reactivated-1',
      bucket: 'accepted',
      stage: 'done',
    });
  });

  it('tracks Bot unread counts across arrivals, clears on read, resets on session swap, and takes max with needs-you', () => {
    const readBot = botSession('bot-1', 100, 100);
    let tracker = advanceBotUnreadTracker(EMPTY_BOT_UNREAD_TRACKER, readBot);
    expect(tracker).toEqual({ sessionId: 'bot-1', lastSeenMessageAt: 100, unreadCount: 0 });
    expect(resolveBotSidebarBadgeCount({ session: readBot, tracker, needsYouCount: 2 })).toBe(2);

    const unreadOne = botSession('bot-1', 200, 100);
    expect(resolveBotSidebarBadgeCount({ session: unreadOne, tracker, needsYouCount: 0 })).toBe(1);
    tracker = advanceBotUnreadTracker(tracker, unreadOne);
    expect(tracker.unreadCount).toBe(1);
    expect(advanceBotUnreadTracker(tracker, unreadOne)).toBe(tracker);

    const unreadTwo = botSession('bot-1', 300, 100);
    tracker = advanceBotUnreadTracker(tracker, unreadTwo);
    expect(resolveBotSidebarBadgeCount({ session: unreadTwo, tracker, needsYouCount: 5 })).toBe(5);
    expect(resolveBotSidebarBadgeCount({ session: unreadTwo, tracker, needsYouCount: 1 })).toBe(2);

    const caughtUp = botSession('bot-1', 300, 300);
    tracker = advanceBotUnreadTracker(tracker, caughtUp);
    expect(tracker).toEqual({ sessionId: 'bot-1', lastSeenMessageAt: 300, unreadCount: 0 });
    expect(advanceBotUnreadTracker(tracker, caughtUp)).toBe(tracker);

    const replacement = botSession('bot-2', 500, undefined);
    tracker = advanceBotUnreadTracker(tracker, replacement);
    expect(tracker).toEqual({ sessionId: 'bot-2', lastSeenMessageAt: 500, unreadCount: 1 });
    expect(advanceBotUnreadTracker(tracker, null)).toBe(EMPTY_BOT_UNREAD_TRACKER);
  });

  it('tracks independent unread counters across specialist Bots and prunes removed sessions', () => {
    const specA = botSession('spec-a', 100, 100, {
      bot: { version: 1, botId: 'bot:spec:user-1:a' as BotId },
    });
    const specB = botSession('spec-b', 150, 50, {
      bot: { version: 1, botId: 'bot:spec:user-1:b' as BotId },
    });

    let trackers = advanceBotUnreadTrackers({}, [specA, specB]);
    expect(trackers['spec-a']?.unreadCount).toBe(0);
    expect(trackers['spec-b']?.unreadCount).toBe(1);
    expect(advanceBotUnreadTrackers(trackers, [specA, specB])).toBe(trackers);

    const specBNext = { ...specB, lastMessageAt: 220 };
    trackers = advanceBotUnreadTrackers(trackers, [specA, specBNext]);
    expect(trackers['spec-b']?.unreadCount).toBe(2);

    trackers = advanceBotUnreadTrackers(trackers, [{ ...specBNext, lastReadAt: 220 }]);
    expect('spec-a' in trackers).toBe(false);
    expect(trackers['spec-b']?.unreadCount).toBe(0);
  });

  it('extracts active session or Bot IDs from /sessions and /bots routes (excluding /bots/new)', () => {
    expect(extractActiveSessionIdFromPathname('/my-ws/sessions/sess-123')).toBe('sess-123');
    expect(extractActiveSessionIdFromPathname('/my-ws/bots/bot-456')).toBe('bot-456');
    expect(extractActiveSessionIdFromPathname('/my-ws/bots/new')).toBeNull();
    expect(extractActiveSessionIdFromPathname('/my-ws/chat')).toBeNull();
  });

  it('retains Bot WorkItems, openedByBotId child tasks, and Needs-You badges after activeSessionId reset', () => {
    const botId = 'bot:primary:ws-1:user-1' as BotId;
    const oldSessionId = 'bot-sess-old' as SessionId;
    const newSessionId = 'bot-sess-new' as SessionId;
    const newBotSession = session(newSessionId, { bot: { version: 1, botId }, project: undefined });
    const childFromOldChat = session('worker-survives-reset', {
      title: 'Implement OAuth callback',
      openedBySessionId: oldSessionId,
      openedByBotId: botId,
      awaitingUserSince: 700,
    });
    const workItems = {
      'wi-standalone': {
        id: 'wi-standalone',
        title: 'Prepare release checklist',
        stage: 'working' as const,
        createdAt: 50,
        updatedAt: 400,
      },
    };
    const all = [newBotSession, childFromOldChat];
    const live = new Map<string, SessionStatus>([
      [childFromOldChat.id, { type: 'requestPermission' }],
    ]);

    const result = board(all, {
      coordinatorSessionId: newSessionId,
      botId,
      liveSessionStatuses: live,
      workItems,
    });
    expect(result.needsYou.map((row) => row.workItemId)).toEqual(['worker-survives-reset']);
    expect(result.working.map((row) => row.workItemId)).toEqual(['wi-standalone']);
    expect(
      countBotNeedsYouTasks({
        sessions: all,
        childSessionsByParent: buildChildSessionsByParent(all),
        botSessionId: newSessionId,
        botId,
        workItems,
        sessionScope: { kind: 'owner_only', ownerUserId: 'user-1' },
        liveSessionStatuses: live,
        sendStates: {},
      })
    ).toBe(1);
  });

  it('surfaces trigger-originated standalone WorkItems while keeping hidden trigger context sessions off the child list', () => {
    const botId = 'bot:primary:ws-1:user-1' as BotId;
    const primarySessionId = 'bot-primary-1' as SessionId;
    const triggerCtxSessionId = 'bot-trigger-ctx-1' as SessionId;

    const result = board(
      [
        session(primarySessionId, { bot: { version: 1, botId } }),
        session(triggerCtxSessionId, {
          bot: { version: 1, botId, contextKind: 'trigger', contextKey: 'trigger:trg_wh_1' },
          openedByBotId: botId,
        }),
      ],
      {
        childSessionsByParent: new Map(),
        coordinatorSessionId: primarySessionId,
        botId,
        workItems: {
          trg_wh_1_run1: {
            id: 'trg_wh_1_run1',
            title: 'Payment API 500 spike',
            stage: 'blocked',
            origin: 'trigger',
            triggerId: 'trg_wh_1',
            pluginId: 'webhook',
            contextSessionId: triggerCtxSessionId,
            summary: 'Sentry P0 alert escalated for confirmation.',
            pendingAction: 'Confirm rollback?',
            createdAt: 1000,
            updatedAt: 2000,
          },
        },
      }
    );

    expect(result.working).toHaveLength(0);
    expect(result.review).toHaveLength(0);
    expect(result.needsYou).toHaveLength(1);
    expect(result.needsYou[0]).toMatchObject({
      workItemId: 'trg_wh_1_run1',
      isStandalone: true,
      contextSessionId: triggerCtxSessionId,
      triggerPluginId: 'webhook',
      pendingAction: 'Confirm rollback?',
    });
  });

  it('tracks per-member origin, liveStatus, and failed-turn flags across multi-repo WorkItems', () => {
    const workItemId = 'wi-referral';
    const backend = session('sess-backend', {
      ...openedByCoord(),
      workItemId,
      workItemRole: 'backend-web',
      title: '核查老用户邀请码归属',
      project: { kind: 'github', repoFullName: 'loro-dev/lody' },
      lastHandledUserMsgId: 'turn-err',
      lastFailedUserMsgId: 'turn-err',
      lastMessageAt: 100,
    });
    const checkout = session('sess-checkout', {
      ...openedByCoord(),
      workItemId,
      workItemRole: 'checkout',
      title: '付款确认前展示实际邀请人',
      project: { kind: 'github', repoFullName: 'loro-dev/lody-web' },
      lastMessageAt: 200,
    });

    const result = board([coordinator, backend, checkout], {
      live: {
        'sess-checkout': { type: 'initializing', stage: 'agent-start', detail: 'Cloning checkout' },
      },
      workItems: {
        [workItemId]: {
          id: workItemId,
          title: '老用户邀请码展示与核查',
          stage: 'working',
          createdAt: 50,
          updatedAt: 200,
        },
      },
    });

    expect(result.working).toHaveLength(1);
    const row = result.working[0]!;
    expect(row.hasFailedTurn).toBe(true);
    expect(row.liveStatus).toEqual({
      type: 'initializing',
      stage: 'agent-start',
      detail: 'Cloning checkout',
    });
    expect(row.members.map((m) => [m.session.id, m.origin?.label, m.hasFailedTurn])).toEqual([
      ['sess-backend', 'loro-dev/lody', true],
      ['sess-checkout', 'loro-dev/lody-web', false],
    ]);
  });

  it('extracts latest hydrated Bot message and child completion previews without forcing hydration', () => {
    const hydratedTurns: Array<SessionHistory | undefined> = [
      undefined, // Unhydrated older turn must be skipped safely
      {
        id: 'turn-dispatch',
        role: 'system',
        timestamp: '2026-12-23T10:00:00.000Z',
        items: [
          {
            type: 'operation_progress',
            operationId: 'op-1',
            operationKind: 'session_create',
            items: [
              {
                target: { sessionId: 'sess-backend', userTurnId: 'u-1' },
                label: 'backend-web',
                status: 'created',
              },
            ],
          },
        ],
      } as unknown as SessionHistory,
      {
        id: 'turn-hidden-completion',
        role: 'system',
        timestamp: '2026-12-23T10:05:00.000Z',
        items: [
          {
            type: 'operation_completion',
            deliveryId: 'del-1',
            operationId: 'op-1',
            operationKind: 'session_chat',
            completion: {
              type: 'result',
              value: {
                items: [
                  {
                    status: 'succeeded',
                    target: { sessionId: 'sess-backend', userTurnId: 'u-1' },
                    assistantTurnId: 'a-1',
                    output: { text: '**完成**：已核查 `referral_codes` 表并修复归属逻辑。' },
                  },
                ],
              },
            },
          },
        ],
      } as unknown as SessionHistory,
      {
        id: 'turn-bot-summary',
        role: 'assistant',
        timestamp: '2026-12-23T10:06:00.000Z',
        items: [
          {
            type: 'bot_message',
            id: 'b-1',
            body: '已完成 [checkout](lody://session/sess-checkout) 改动，准备验收。',
            linkedSessionIds: ['sess-checkout'],
            card: {
              kind: 'decision',
              workItemId: 'wi-referral',
              title: '邀请码预览已就绪',
              summary: '前后端改动均已完成，待回归验收。',
              actions: [
                {
                  id: 'act-1',
                  label: '开始验收',
                  intent: { kind: 'bot_prompt', prompt: '开始验收' },
                },
              ],
            },
          },
        ],
      } as unknown as SessionHistory,
    ];

    const fakeView = {
      sessionId: coordinator.id,
      turnCount: hydratedTurns.length,
      loadedFrom: 0,
      version: 1,
      structureVersion: 1,
      lastUpdateAt: null,
      ready: Promise.resolve(),
      index: () => undefined,
      indexOf: () => -1,
      readAll: async () => [],
      readMetadata: async () => [],
      turn: (i: number) => hydratedTurns[i],
      isHydrated: (i: number) => hydratedTurns[i] !== undefined,
      acquireRange: () => ({ release: () => {} }),
      subscribe: () => () => {},
      dispose: () => {},
    } as unknown as ConversationView;

    const contextMap = extractBotTaskLatestContext(fakeView);
    expect(contextMap.get('wi-referral')).toEqual({
      latestText: '前后端改动均已完成，待回归验收。',
      turnId: 'turn-bot-summary',
    });
    // Child completion gives latest text while visible jump turnId falls back to operation_progress
    // (never pointing at a hidden operation_completion turn).
    expect(contextMap.get('sess-backend')).toEqual({
      latestText: '完成：已核查 referral_codes 表并修复归属逻辑。',
      turnId: 'turn-dispatch',
    });

    const resolved = resolveBotTaskConversationContext(
      {
        workItemId: 'wi-unknown',
        members: [
          {
            session: session('sess-backend'),
            role: 'backend-web',
            bucket: 'review',
            isWorking: false,
            isWaitingPermission: false,
            hasUnreadMessages: false,
            sendState: null,
            latestMessageAt: 200,
            pullRequests: [],
          },
        ],
      },
      contextMap
    );
    expect(resolved).toEqual({
      latestText: '完成：已核查 referral_codes 表并修复归属逻辑。',
      turnId: 'turn-dispatch',
    });
    expect(formatBotTaskPreviewText('# Title\n\nSee [PR #12](https://example.com) `ok`')).toBe(
      'Title See PR #12 ok'
    );
  });
});

describe('task tree', () => {
  const RUNNING = { type: 'running' } as SessionStatus;
  const worker = (id: string, overrides: Partial<SessionMeta> = {}) =>
    session(id, { ...openedByCoord(), lastMessageAt: 100, ...overrides });
  const openedBy = (opener: string, id: string, overrides: Partial<SessionMeta> = {}) =>
    session(id, { openedBySessionId: opener as SessionId, lastMessageAt: 100, ...overrides });

  /** `worker(child(grandchild) sibling)`, in display order. */
  const outline = (nodes: readonly BotTaskTreeNode[]): string =>
    nodes
      .map((node) => node.id + (node.children.length > 0 ? `(${outline(node.children)})` : ''))
      .join(' ');

  function sections(
    sessions: SessionMeta[],
    { known = sessions, ...options }: BoardOptions & { known?: SessionMeta[] } = {}
  ) {
    const all = [coordinator, ...sessions];
    const result = buildBotTaskBoardSections(
      board(all, {
        hostedSessionIds: new Set(all.map((item) => item.id)),
        parentLookup: buildSidebarParentLookup([coordinator, ...known]),
        ...options,
      })
    );
    return Object.fromEntries(
      Object.entries(result).flatMap(([name, nodes]) =>
        nodes.length > 0 ? [[name, outline(nodes)]] : []
      )
    );
  }

  it('nests what a Worker opened at every level and ranks a tree by its freshest task', () => {
    expect(
      sections([
        worker('old'),
        worker('recent', { lastMessageAt: 200 }),
        openedBy('old', 'child', { lastMessageAt: 150 }),
        openedBy('old', 'sibling', { lastMessageAt: 140 }),
        openedBy('child', 'grandchild', { lastMessageAt: 300 }),
      ])
    ).toEqual({ accepted: 'old(child(grandchild) sibling) recent' });
  });

  it('follows the current parent, not the creator', () => {
    expect(
      sections([
        worker('a', { lastMessageAt: 300 }),
        worker('b', { lastMessageAt: 200 }),
        openedBy('a', 'detached', { parentConversationId: null }),
        openedBy('a', 'moved', { parentConversationId: 'b' as SessionId }),
      ])
    ).toEqual({ accepted: 'a b(moved) detached' });
  });

  it('maps a Tab to its owner, passes over archived ancestors and never drops an orphan', () => {
    const active = [
      worker('a', { lastMessageAt: 300 }),
      openedBy('a-tab', 'from-tab'),
      openedBy('archived', 'under-archived'),
      openedBy('deleted', 'orphan', { lastMessageAt: 90 }),
    ];
    expect(
      sections(active, {
        known: [
          ...active,
          session('a-tab', { parentSessionId: 'a' as SessionId }),
          openedBy('a', 'archived', { isArchived: true }),
        ],
        hostedSessionIds: new Set(active.map((item) => item.id)),
      })
    ).toEqual({ accepted: 'a(from-tab under-archived) orphan' });
  });

  it('degrades a cycle to top-level tasks and keeps what hangs off it', () => {
    expect(
      sections([
        worker('a', { parentConversationId: 'b' as SessionId, lastMessageAt: 300 }),
        worker('b', { parentConversationId: 'a' as SessionId, lastMessageAt: 200 }),
        openedBy('b', 'child'),
      ])
    ).toEqual({ accepted: 'a b(child)' });
  });

  it('keeps active sub-tasks in their live sections while completed parents settle into accepted', () => {
    const sessions = [
      worker('calm'),
      worker('busy', { lastMessageAt: 90 }),
      openedBy('busy', 'running'),
      worker('asked', { lastMessageAt: 80 }),
      openedBy('asked', 'asking'),
    ];
    const live = { running: RUNNING, asking: { type: 'requestPermission' } as SessionStatus };
    expect(sections(sessions, { live })).toEqual({
      needsYou: 'asking',
      working: 'running',
      accepted: 'calm busy asked',
    });
    const flat = board([coordinator, ...sessions], {
      live,
      hostedSessionIds: new Set(sessions.map((item) => item.id)),
    });
    expect(flat.review).toEqual([]);
    expect(ids(flat.accepted)).toEqual(['calm', 'busy', 'asked']);
  });

  it('keeps completed and archived tasks in accepted while active sub-tasks stay in working', () => {
    const accepted = { isArchived: true, botTaskAcceptedAt: 500 } as const;
    expect(
      sections(
        [
          worker('open'),
          openedBy('open', 'accepted-child', accepted),
          worker('done', { ...accepted, lastMessageAt: 90 }),
          openedBy('done', 'done-child', { ...accepted, lastMessageAt: 80 }),
          openedBy('done', 'still-running', { lastMessageAt: 70 }),
        ],
        { live: { 'still-running': RUNNING } }
      )
    ).toEqual({ working: 'still-running', accepted: 'open(accepted-child) done(done-child)' });
  });

  it('marks a failed turn until the user has seen it, as the Sidebar does', () => {
    const failed = { lastHandledUserMsgId: 'u1', lastFailedUserMsgId: 'u1' } as const;
    const rows = board([
      coordinator,
      worker('unseen', failed),
      worker('seen', { ...failed, lastSeenFailedUserMsgId: 'u1' }),
    ]).accepted;
    expect(
      Object.fromEntries(rows.map((row) => [row.workItemId, row.members[0]!.hasUnseenFailedTurn]))
    ).toEqual({ unseen: true, seen: false });
    expect(rows.every((row) => row.hasFailedTurn)).toBe(true);
  });

  it('keeps a task that spans several parents whole, and trees members of one task', () => {
    const sessions = [
      worker('a', { lastMessageAt: 300 }),
      worker('b', { lastMessageAt: 200 }),
      openedBy('a', 'x1', { workItemId: 'mixed' }),
      openedBy('b', 'x2', { workItemId: 'mixed' }),
      openedBy('a', 'y1', { workItemId: 'same' }),
      openedBy('y1', 'y2', { workItemId: 'same' }),
    ];
    expect(sections(sessions)).toEqual({ accepted: 'a(same) b mixed' });
    const same = board([coordinator, ...sessions], {
      hostedSessionIds: new Set(sessions.map((item) => item.id)),
    }).accepted.find((row) => row.workItemId === 'same')!;
    expect(
      buildBotTaskMemberTree(same.members).map(({ member, depth }) => [member.session.id, depth])
    ).toEqual([
      ['y1', 0],
      ['y2', 1],
    ]);
  });
});
