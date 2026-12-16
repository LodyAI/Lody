import { describe, expect, it } from 'vitest';
import {
  WORKSPACE_BOT_VERSION,
  applyTextRewrites,
  createSpecialistBotId,
  derivePrimaryBotId,
  findPrimaryWorkspaceBot,
  listSpecialistWorkspaceBots,
  type BotCollabRequestDoc,
  type BotId,
  type MachineId,
  type SessionBotDiagnosticsResponse,
  type SessionHistoryParsed,
  type SessionId,
  type SessionMeta,
  type SessionStatus,
  type WorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import { extractDirectColleagueBotRequest } from '../src/components/bot/bot-collab-request-send';
import {
  buildBotMentionItems,
  buildBotMentionRewrites,
  hydrateBotMentionsFromText,
  selectBotMentionCandidates,
} from '../src/components/mentions/mention-bot-source';
import { buildBotObservabilitySnapshot } from '../src/components/bot/bot-observability-model';
import {
  advanceBotUnreadTracker,
  advanceBotUnreadTrackers,
  buildBotTaskBoard,
  countBotNeedsYouTasks,
  EMPTY_BOT_UNREAD_TRACKER,
  hasMultiplePullRequestRepos,
  resolveBotSidebarBadgeCount,
  resolveBotTaskOrigin,
  resolveOwnerSessionForPullRequest,
  summarizeBotTaskBoardPullRequests,
  type BotUnreadTrackerMap,
} from '../src/components/bot/bot-task-board-model';
import {
  collectGlobalNeedsYouItems,
  extractActiveSessionIdFromPathname,
} from '../src/components/bot/global-needs-you-toast';
import { buildChildSessionsByParent } from '../src/components/sessions/session-list-rows';

const machineId = 'machine-1' as MachineId;

const session = (id: string, overrides: Partial<SessionMeta> = {}): SessionMeta =>
  ({
    id,
    machineId,
    userId: 'user-1',
    createdAt: '2026-11-12T00:00:00.000Z',
    cliType: 'builtin',
    agentType: 'claude',
    project: { kind: 'local', localProjectId: 'proj-a' },
    ...overrides,
  }) as SessionMeta;

const coordinator = session('coordinator', { bot: { version: 1 }, lastMessageAt: 10 });

function board(
  sessions: SessionMeta[],
  live: Record<string, SessionStatus> = {},
  currentUserId: string | null = 'user-1'
) {
  return buildBotTaskBoard({
    sessions,
    childSessionsByParent: buildChildSessionsByParent(sessions),
    coordinatorSessionId: coordinator.id,
    currentUserId,
    liveSessionStatuses: new Map(Object.entries(live)),
    sendStates: {},
  });
}

const ids = (rows: { session: SessionMeta }[]) => rows.map((row) => row.session.id);

describe('project board', () => {
  it('buckets each conversation by what it needs from the user', () => {
    const result = board(
      [
        coordinator,
        session('asks', { openedBySessionId: coordinator.id as never, awaitingUserSince: 5 }),
        session('permission', { openedBySessionId: coordinator.id as never }),
        session('running', { openedBySessionId: coordinator.id as never }),
        session('finished', {
          openedBySessionId: coordinator.id as never,
          lastMessageAt: 20,
          lastReadAt: 10,
        }),
        session('accepted', {
          openedBySessionId: coordinator.id as never,
          lastMessageAt: 5,
          lastReadAt: 9,
          botTaskAcceptedAt: 6,
        }),
        session('reopened', {
          openedBySessionId: coordinator.id as never,
          lastMessageAt: 30,
          lastReadAt: 30,
          botTaskAcceptedAt: 25,
        }),
      ],
      { permission: { type: 'requestPermission' }, running: { type: 'running' } }
    );

    expect(ids(result.needsYou).sort()).toEqual(['asks', 'permission']);
    expect(ids(result.working)).toEqual(['running']);
    expect(ids(result.review)).toEqual(['reopened', 'finished']);
    expect(ids(result.accepted)).toEqual(['accepted']);
  });

  it('numbers the coordinator’s tasks by creation, stable across archiving and manual work', () => {
    const created = (minute: number) => `2026-11-12T00:${String(minute).padStart(2, '0')}:00.000Z`;
    const result = board([
      coordinator,
      session('second', { openedBySessionId: coordinator.id as never, createdAt: created(2) }),
      session('first-archived', {
        openedBySessionId: coordinator.id as never,
        createdAt: created(1),
        isArchived: true,
      }),
      session('third', { openedBySessionId: coordinator.id as never, createdAt: created(3) }),
      session('manual', { createdAt: created(0) }),
    ]);
    const rows = Object.values(result).flat();
    const numberOf = (id: string) => rows.find((row) => row.session.id === id)?.taskNumber;

    expect(numberOf('second')).toBe(2);
    expect(numberOf('third')).toBe(3);
    expect(numberOf('manual')).toBeUndefined();

    const acceptedArchived = board([
      coordinator,
      session('accepted-archived', {
        title: 'Streams presence 桌面前台通知',
        openedBySessionId: coordinator.id as never,
        createdAt: created(1),
        botTaskAcceptedAt: 20,
        isArchived: true,
      }),
    ]);
    expect(acceptedArchived.accepted).toHaveLength(1);
    expect(acceptedArchived.accepted[0]?.session.title).toBe('Streams presence 桌面前台通知');
    expect(acceptedArchived.accepted[0]?.taskNumber).toBe(1);

    const withPr = board([
      coordinator,
      session('pr-task', {
        openedBySessionId: coordinator.id as never,
        pullRequests: [{ url: 'https://github.com/LodyAI/lody/pull/2631', status: 'open' }],
        pullRequestState: {
          'https://github.com/LodyAI/lody/pull/2631': { s: 's', m: 'c', t: 1 },
        },
      }),
    ]);
    expect(withPr.review[0]?.pullRequest).toMatchObject({
      repoFullName: 'LodyAI/lody',
      number: 2631,
      status: 'open',
      ci: 's',
      readiness: 'y',
    });

    const allSessions = [
      coordinator,
      session('first-archived', {
        title: 'Streams presence 桌面前台通知',
        openedBySessionId: coordinator.id as never,
        createdAt: created(1),
        botTaskAcceptedAt: 20,
        isArchived: true,
      }),
      session('second', { openedBySessionId: coordinator.id as never, createdAt: created(2) }),
    ];
    const withArchived = buildBotTaskBoard({
      sessions: allSessions,
      childSessionsByParent: buildChildSessionsByParent(allSessions),
      coordinatorSessionId: coordinator.id,
      currentUserId: 'user-1',
      liveSessionStatuses: new Map(),
      sendStates: {},
      includeArchived: true,
    });
    expect(withArchived.accepted).toHaveLength(1);
    expect(withArchived.accepted[0]?.session.title).toBe('Streams presence 桌面前台通知');
    expect(withArchived.accepted[0]?.taskNumber).toBe(1);
    expect(withArchived.accepted[0]?.bucket).toBe('accepted');
  });

  it('lists only the coordinator’s own tasks, wherever they run', () => {
    const result = board([
      coordinator,
      session('dispatched-elsewhere', {
        openedBySessionId: coordinator.id as never,
        project: { kind: 'github', repoFullName: 'acme/other' },
      }),
      session('manual'),
      session('other-project', { project: { kind: 'local', localProjectId: 'proj-b' } }),
      session('archived', { isArchived: true }),
      session('tab', { parentSessionId: 'manual' as never }),
      session('second-coordinator', { bot: { version: 1 } }),
      session('teammate', { userId: 'user-2' }),
      session('teammate-dispatched', {
        userId: 'user-2',
        openedBySessionId: coordinator.id as never,
      }),
    ]);
    const rows = Object.values(result).flat();

    expect(ids(rows)).toEqual(['dispatched-elsewhere']);
  });

  it('lists nothing while the current account is unknown', () => {
    const result = board([coordinator, session('manual')], {}, null);

    expect(Object.values(result).flat()).toEqual([]);
  });

  it('finds primary and specialist WorkspaceBot entities for the current user while filtering archived and other-owner bots', () => {
    const primaryMine: WorkspaceBot = {
      v: WORKSPACE_BOT_VERSION,
      id: 'bot:primary:ws-1:user-1' as BotId,
      ownerUserId: 'user-1',
      kind: 'primary',
      visibility: 'workspace',
      name: '塞尔达',
      machineId,
      activeSessionId: 'sess-primary' as SessionId,
      createdAt: 100,
      updatedAt: 100,
      revision: 1,
    };
    const primaryTheirs: WorkspaceBot = {
      v: WORKSPACE_BOT_VERSION,
      id: 'bot:primary:ws-1:user-2' as BotId,
      ownerUserId: 'user-2',
      kind: 'primary',
      visibility: 'workspace',
      name: 'Teammate Primary',
      machineId,
      activeSessionId: 'sess-theirs' as SessionId,
      createdAt: 110,
      updatedAt: 110,
      revision: 1,
    };
    const specialistLate: WorkspaceBot = {
      v: WORKSPACE_BOT_VERSION,
      id: 'bot:spec:user-1:late' as BotId,
      ownerUserId: 'user-1',
      kind: 'specialist',
      visibility: 'workspace',
      name: 'Release Bot',
      machineId,
      activeSessionId: 'spec-late' as SessionId,
      createdAt: 300,
      updatedAt: 300,
      revision: 1,
    };
    const specialistEarly: WorkspaceBot = {
      v: WORKSPACE_BOT_VERSION,
      id: 'bot:spec:user-1:early' as BotId,
      ownerUserId: 'user-1',
      kind: 'specialist',
      visibility: 'private',
      name: 'Issue Triage Bot',
      machineId,
      activeSessionId: 'spec-early' as SessionId,
      createdAt: 200,
      updatedAt: 200,
      revision: 1,
    };
    const specialistArchived: WorkspaceBot = {
      v: WORKSPACE_BOT_VERSION,
      id: 'bot:spec:user-1:arch' as BotId,
      ownerUserId: 'user-1',
      kind: 'specialist',
      visibility: 'private',
      name: 'Old Bot',
      machineId,
      activeSessionId: 'spec-archived' as SessionId,
      isArchived: true,
      createdAt: 150,
      updatedAt: 150,
      revision: 1,
    };
    const specialistTheirs: WorkspaceBot = {
      v: WORKSPACE_BOT_VERSION,
      id: 'bot:spec:user-2:a' as BotId,
      ownerUserId: 'user-2',
      kind: 'specialist',
      visibility: 'workspace',
      name: 'Teammate Bot',
      machineId,
      activeSessionId: 'spec-theirs' as SessionId,
      createdAt: 250,
      updatedAt: 250,
      revision: 1,
    };

    const mixed = [
      primaryMine,
      primaryTheirs,
      specialistLate,
      specialistEarly,
      specialistArchived,
      specialistTheirs,
    ];
    expect(findPrimaryWorkspaceBot(mixed, 'user-1')?.id).toBe(primaryMine.id);
    expect(findPrimaryWorkspaceBot(mixed, null)).toBeNull();
    expect(listSpecialistWorkspaceBots(mixed, 'user-1').map((b) => b.id)).toEqual([
      'bot:spec:user-1:early',
      'bot:spec:user-1:late',
    ]);
    expect(listSpecialistWorkspaceBots(mixed, null)).toEqual([]);
  });

  it('derives cross-project and cross-machine origin badges and counts Bot needs-you child tasks', () => {
    const bot = session('bot-main', {
      bot: { version: 1 },
      project: undefined,
    });
    const localChild = session('child-local', {
      openedBySessionId: bot.id as never,
      project: { kind: 'local', localProjectId: 'proj-ios' },
      awaitingUserSince: 100,
    });
    const githubChild = session('child-gh', {
      machineId: 'machine-2' as MachineId,
      openedBySessionId: bot.id as never,
      project: { kind: 'github', repoFullName: 'LodyAI/Lody', branch: 'main' },
    });
    const chatChild = session('child-chat', {
      machineId: 'machine-2' as MachineId,
      openedBySessionId: bot.id as never,
      project: undefined,
    });
    const machineNamesById = new Map<string, string>([
      [machineId, 'Mac Studio'],
      ['machine-2', 'Linux Box'],
    ]);
    const localProjectNamesByKey = new Map<string, string>([[`${machineId}:proj-ios`, 'lody-ios']]);

    expect(resolveBotTaskOrigin(localChild, { machineNamesById, localProjectNamesByKey })).toEqual({
      kind: 'local',
      label: 'lody-ios',
      detail: 'Mac Studio',
    });
    expect(resolveBotTaskOrigin(githubChild, { machineNamesById, localProjectNamesByKey })).toEqual(
      {
        kind: 'github',
        label: 'LodyAI/Lody',
        detail: 'Linux Box',
      }
    );
    expect(resolveBotTaskOrigin(chatChild, { machineNamesById, localProjectNamesByKey })).toEqual({
      kind: 'machine',
      label: 'Linux Box',
    });

    const all = [bot, localChild, githubChild, chatChild];
    const built = buildBotTaskBoard({
      sessions: all,
      childSessionsByParent: buildChildSessionsByParent(all),
      coordinatorSessionId: bot.id,
      currentUserId: 'user-1',
      liveSessionStatuses: new Map([['child-gh', { type: 'requestPermission' }]]),
      sendStates: {},
      machineNamesById,
      localProjectNamesByKey,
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
        currentUserId: 'user-1',
        liveSessionStatuses: new Map([['child-gh', { type: 'requestPermission' }]]),
        sendStates: {},
      })
    ).toBe(2);
  });

  it('groups collaborating child sessions under one WorkItem while preserving T<n> numbering and multi-repo PRs', () => {
    const created = (minute: number) => `2026-11-12T00:${String(minute).padStart(2, '0')}:00.000Z`;
    const soloFirst = session('solo-first', {
      openedBySessionId: coordinator.id as never,
      createdAt: created(1),
      lastMessageAt: 10,
      lastReadAt: 5,
    });
    const implLead = session('impl-lead', {
      title: 'Implement ACP token refresh',
      openedBySessionId: coordinator.id as never,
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
      openedBySessionId: coordinator.id as never,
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
      openedBySessionId: coordinator.id as never,
      createdAt: created(3),
      lastMessageAt: 15,
      lastReadAt: 5,
    });

    const allSessions = [coordinator, soloFirst, implLead, soloThird, reviewPartner];
    const result = buildBotTaskBoard({
      sessions: allSessions,
      childSessionsByParent: buildChildSessionsByParent(allSessions),
      coordinatorSessionId: coordinator.id,
      currentUserId: 'user-1',
      liveSessionStatuses: new Map([['review-partner', { type: 'running' }]]),
      sendStates: {},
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
    expect(byWorkItem.get('solo-first')?.taskNumber).toBe(1);
    expect(byWorkItem.get('impl-lead')?.taskNumber).toBe(2);
    expect(byWorkItem.get('solo-third')?.taskNumber).toBe(3);

    const grouped = byWorkItem.get('impl-lead')!;
    expect(grouped.bucket).toBe('working');
    expect(grouped.workItemTitle).toBe('ACP submodule token refresh');
    expect(grouped.collaborationMode).toBe('direct');
    expect(grouped.externalRefs).toEqual([
      {
        kind: 'linear_issue',
        label: 'ENG-204',
        uri: 'https://linear.app/lody/issue/ENG-204',
      },
    ]);
    expect(
      grouped.members.map((m) => ({ id: m.session.id, role: m.role, bucket: m.bucket }))
    ).toEqual([
      { id: 'impl-lead', role: 'implement', bucket: 'review' },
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

  it('builds a full coordinator observability snapshot across blackboard, causal cards, cursors, and Wake Gate', () => {
    const nowMs = 100_000;
    const directLead = session('direct-lead', {
      openedBySessionId: coordinator.id as SessionId,
      workItemId: 'direct-lead',
      workItemRole: 'implement',
      title: 'Direct UI Co-Design',
      createdAt: '2026-11-12T00:01:00.000Z',
      lastMessageAt: nowMs - 10_000,
      latestUserMsgId: 'child-turn-2',
      pullRequests: [
        {
          url: 'https://github.com/LodyAI/lody/pull/2801',
          repoFullName: 'LodyAI/lody',
          number: 2801,
          status: 'open',
          state: { s: 'pass', m: 'clean' },
        },
      ],
    });
    const delegatedWorker = session('delegated-worker', {
      openedBySessionId: coordinator.id as SessionId,
      workItemId: 'delegated-worker',
      workItemRole: 'verify',
      title: 'Run Integration Suite',
      createdAt: '2026-11-12T00:02:00.000Z',
      lastMessageAt: nowMs - 20_000,
      latestUserMsgId: 'worker-turn-1',
    });

    const rawWorkItems = {
      'direct-lead': {
        id: 'direct-lead',
        title: 'Split-pane co-design',
        mode: 'direct',
        createdAt: 1_000,
        updatedAt: 5_000,
      },
    };
    const allSessions = [coordinator, directLead, delegatedWorker];
    const boardResult = buildBotTaskBoard({
      sessions: allSessions,
      childSessionsByParent: buildChildSessionsByParent(allSessions),
      coordinatorSessionId: coordinator.id,
      currentUserId: 'user-1',
      liveSessionStatuses: new Map([['delegated-worker', { type: 'running' }]]),
      sendStates: {},
      workItems: rawWorkItems,
    });
    const tasksById = new Map<string, (typeof boardResult.working)[number]>();
    for (const row of Object.values(boardResult).flat()) {
      tasksById.set(row.workItemId, row);
      for (const member of row.members) {
        tasksById.set(member.session.id, row);
      }
    }

    const history: SessionHistoryParsed[] = [
      {
        id: 'u-1',
        role: 'user',
        timestamp: new Date(nowMs - 30_000).toISOString(),
        items: [{ type: 'text', text: 'Coordinate UI split-pane and tests' }],
      },
      {
        id: 'a-1',
        role: 'assistant',
        timestamp: new Date(nowMs - 25_000).toISOString(),
        items: [
          {
            type: 'tool_call',
            toolCallId: 'tc-1',
            title: 'lody_bot_work_item',
            status: 'completed',
            rawInput: {
              workItemId: 'direct-lead',
              mode: 'direct',
              title: 'Split-pane co-design',
            },
          } as SessionHistoryParsed['items'][number],
          {
            type: 'bot_message',
            id: 'b-handoff',
            body: 'Opened direct session for UI co-design.',
            card: {
              kind: 'handoff',
              title: 'Co-design in direct session',
              workItemId: 'direct-lead',
              snapshotTurnBySession: { 'direct-lead': 'child-turn-1' },
              actions: [
                {
                  id: 'act-open',
                  label: 'Open direct session',
                  intent: {
                    kind: 'client_command',
                    command: 'panel.open',
                    params: { sessionId: 'direct-lead', target: 'session' },
                  },
                },
              ],
            },
          },
        ],
      },
    ];

    const diagnostics: SessionBotDiagnosticsResponse = {
      type: 'session/bot-diagnostics_response',
      sessionId: coordinator.id as SessionId,
      observedAt: nowMs,
      cursors: [
        {
          targetSessionId: 'direct-lead',
          latestUserMsgId: 'child-turn-1',
          lastMessageAt: nowMs - 40_000,
          statusSignature: 'idle',
          prSignature: '',
          updatedAt: nowMs - 35_000,
        },
        {
          targetSessionId: 'delegated-worker',
          latestUserMsgId: 'worker-turn-1',
          lastMessageAt: nowMs - 20_000,
          statusSignature: 'running',
          prSignature: '',
          updatedAt: nowMs - 19_000,
        },
      ],
      lastTurnDelta: {
        userTurnId: 'u-1',
        deltaText:
          '<project_facts_delta>\n<work_item id="direct-lead" task="T1" />\n</project_facts_delta>',
        updatedAt: nowMs - 29_000,
      },
      operations: [],
      waits: [
        {
          id: 'watch-ci',
          state: 'waiting',
          checks: 3,
          consecutiveErrors: 0,
          nextCheckAt: nowMs + 5_000,
          reason: 'Wait for PR #2801 CI',
          program: 'return await bot.workItems();',
          continuation: { state: 'pending' },
        },
      ],
    };

    const snapshot = buildBotObservabilitySnapshot({
      coordinatorSessionId: coordinator.id,
      currentUserId: 'user-1',
      history,
      tasksById,
      rawWorkItems,
      presenceStates: {
        viewer: {
          kind: 'session-viewing',
          userId: 'user-1',
          sessionId: 'direct-lead' as SessionId,
          updatedAt: nowMs - 1_000,
        },
        runner: {
          kind: 'session',
          sessionId: 'delegated-worker' as SessionId,
          status: { type: 'running' },
          updatedAt: nowMs - 500,
        },
      },
      diagnostics,
      nowMs,
    });

    expect(snapshot.diagnosticsConnected).toBe(true);
    expect(snapshot.metrics).toMatchObject({
      workItemCount: 2,
      directWorkItemCount: 1,
      activeWorkerCount: 1,
      pullRequestCount: 1,
      openCardCount: 0,
      supersededCardCount: 1,
      pendingDeltaCount: 1,
      activeWatchCount: 1,
      suppressedWatchCount: 1,
    });
    expect(snapshot.viewedChildSessionIds.has('direct-lead')).toBe(true);
    expect(snapshot.liveActiveNodes.has('workers')).toBe(true);
    expect(snapshot.liveActiveEdges.has('workers_to_store')).toBe(true);
    expect(snapshot.cards[0]?.verdict).toBe('superseded_by_child');
    expect(snapshot.cards[0]?.snapshotChecks[0]).toMatchObject({
      sessionId: 'direct-lead',
      frozenTurnId: 'child-turn-1',
      currentTurnId: 'child-turn-2',
      diverged: true,
    });
    expect(snapshot.watches[0]?.gateVerdict).toBe('suppressed_focus');
    expect(snapshot.cursorAudits.find((c) => c.sessionId === 'direct-lead')?.status).toBe(
      'pending_turn_delta'
    );
    expect(snapshot.cursorAudits.find((c) => c.sessionId === 'delegated-worker')?.status).toBe(
      'synced'
    );
    expect(snapshot.events.map((e) => e.kind)).toEqual(
      expect.arrayContaining([
        'user_turn',
        'work_item_tool',
        'proactive_card',
        'card_superseded',
        'cursor_delta_injected',
        'cursor_lag_pending',
        'watch_gate_status',
      ])
    );
  });

  it('includes standalone Blackboard Task Cards without child sessions and summarizes multi-repo PR CI/mergeability', () => {
    const childSession = session('child-1', {
      openedBySessionId: coordinator.id as SessionId,
      createdAt: '2026-11-12T00:05:00.000Z',
      lastMessageAt: 500,
      pullRequests: [
        {
          url: 'https://github.com/LodyAI/lody/pull/3270',
          repoFullName: 'LodyAI/lody',
          number: 3270,
          status: 'open',
        },
        {
          url: 'https://github.com/LodyAI/sorbet/pull/324',
          repoFullName: 'LodyAI/sorbet',
          number: 324,
          status: 'open',
        },
      ],
      pullRequestState: {
        'https://github.com/LodyAI/lody/pull/3270': { s: 's', m: 'c', t: 100 },
        'https://github.com/LodyAI/sorbet/pull/324': { s: 'f', m: 'd', t: 100 },
      },
    });
    const result = buildBotTaskBoard({
      sessions: [coordinator, childSession],
      childSessionsByParent: buildChildSessionsByParent([coordinator, childSession]),
      coordinatorSessionId: coordinator.id,
      currentUserId: 'user-1',
      liveSessionStatuses: new Map(),
      sendStates: {},
      workItems: {
        'wi-proposed': {
          id: 'wi-proposed',
          title: 'Refactor auth middleware',
          stage: 'proposed',
          summary: 'Split token verification from session loading across 2 packages.',
          pendingAction: 'Confirm whether to keep legacy cookie fallback.',
          createdAt: Date.parse('2026-11-12T00:01:00.000Z'),
          updatedAt: 900,
        },
        'wi-done': {
          id: 'wi-done',
          title: 'Verify webhook timeout default',
          stage: 'done',
          progressNote: 'Confirmed default is 30s in gateway config.',
          acceptedAt: 800,
          createdAt: Date.parse('2026-11-12T00:02:00.000Z'),
          updatedAt: 800,
        },
        'wi-archived': {
          id: 'wi-archived',
          title: 'Dismissed idea',
          stage: 'proposed',
          archivedAt: 700,
          createdAt: Date.parse('2026-11-12T00:03:00.000Z'),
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
      taskNumber: 1,
      pendingAction: 'Confirm whether to keep legacy cookie fallback.',
    });
    expect(result.accepted).toHaveLength(1);
    expect(result.accepted[0]).toMatchObject({
      workItemId: 'wi-done',
      stage: 'done',
      isStandalone: true,
      taskNumber: 2,
    });
    expect(result.review).toHaveLength(1);
    const prSummary = summarizeBotTaskBoardPullRequests(result.review[0]!.pullRequests);
    expect(prSummary).toEqual({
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

  it('keeps blocked tasks in needsYou while siblings run, invalidates acceptance on new activity, includes manually grouped members, and marks disconnected cursors unknown', () => {
    const impl = session('impl-1', {
      openedBySessionId: coordinator.id as SessionId,
      workItemId: 'wi-squad',
      workItemRole: 'implement',
      createdAt: '2026-11-12T00:01:00.000Z',
      lastMessageAt: 500,
    });
    const manualReviewer = session('manual-review-1', {
      workItemId: 'wi-squad',
      workItemRole: 'review',
      createdAt: '2026-11-12T00:02:00.000Z',
      lastMessageAt: 600,
      pullRequests: [
        {
          url: 'https://github.com/LodyAI/lody/pull/3400',
          repoFullName: 'LodyAI/lody',
          number: 3400,
          status: 'open',
        },
      ],
    });
    const reactivated = session('reactivated-1', {
      openedBySessionId: coordinator.id as SessionId,
      workItemId: 'reactivated-1',
      createdAt: '2026-11-12T00:03:00.000Z',
      lastMessageAt: 900,
      botTaskAcceptedAt: 400,
    });

    const allSessions = [coordinator, impl, manualReviewer, reactivated];
    const workItems = {
      'wi-squad': {
        id: 'wi-squad',
        title: 'Squad blocked on decision',
        stage: 'blocked' as const,
        createdAt: Date.parse('2026-11-12T00:01:00.000Z'),
        updatedAt: 600,
      },
      'reactivated-1': {
        id: 'reactivated-1',
        title: 'Previously done then re-activated',
        stage: 'done' as const,
        acceptedAt: 400,
        createdAt: Date.parse('2026-11-12T00:03:00.000Z'),
        updatedAt: 400,
      },
    };

    const result = buildBotTaskBoard({
      sessions: allSessions,
      childSessionsByParent: buildChildSessionsByParent(allSessions),
      coordinatorSessionId: coordinator.id,
      currentUserId: 'user-1',
      liveSessionStatuses: new Map([['impl-1', { type: 'running' }]]),
      sendStates: {},
      workItems,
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

    expect(result.accepted).toHaveLength(0);
    expect(result.review).toHaveLength(1);
    expect(result.review[0]).toMatchObject({
      workItemId: 'reactivated-1',
      bucket: 'review',
      stage: 'review',
    });

    const tasksById = new Map<string, (typeof result.needsYou)[number]>();
    for (const row of Object.values(result).flat()) {
      tasksById.set(row.workItemId, row);
      for (const m of row.members) tasksById.set(m.session.id, row);
    }
    const disconnectedSnapshot = buildBotObservabilitySnapshot({
      coordinatorSessionId: coordinator.id,
      currentUserId: 'user-1',
      history: [],
      tasksById,
      rawWorkItems: workItems,
      diagnostics: null,
      nowMs: 1_000,
    });
    expect(disconnectedSnapshot.diagnosticsConnected).toBe(false);
    expect(disconnectedSnapshot.cursorAudits.every((c) => c.status === 'unknown')).toBe(true);
  });

  it('tracks Bot unread message counts across arrivals, clears on read, and combines with needs-you tasks', () => {
    const readBot = session('bot-1', {
      bot: { version: 1, mode: 'bot', name: 'Lody' },
      project: undefined,
      lastMessageAt: 100,
      lastReadAt: 100,
    });

    let tracker = advanceBotUnreadTracker(EMPTY_BOT_UNREAD_TRACKER, readBot);
    expect(tracker).toEqual({ sessionId: 'bot-1', lastSeenMessageAt: 100, unreadCount: 0 });
    expect(resolveBotSidebarBadgeCount({ session: readBot, tracker, needsYouCount: 0 })).toBe(0);
    expect(resolveBotSidebarBadgeCount({ session: readBot, tracker, needsYouCount: 2 })).toBe(2);

    const unreadOne = session('bot-1', {
      bot: { version: 1, mode: 'bot', name: 'Lody' },
      project: undefined,
      lastMessageAt: 200,
      lastReadAt: 100,
    });
    expect(resolveBotSidebarBadgeCount({ session: unreadOne, tracker, needsYouCount: 0 })).toBe(1);
    tracker = advanceBotUnreadTracker(tracker, unreadOne);
    expect(tracker).toEqual({ sessionId: 'bot-1', lastSeenMessageAt: 200, unreadCount: 1 });
    expect(advanceBotUnreadTracker(tracker, unreadOne)).toBe(tracker);

    const unreadTwo = session('bot-1', {
      bot: { version: 1, mode: 'bot', name: 'Lody' },
      project: undefined,
      lastMessageAt: 300,
      lastReadAt: 100,
    });
    tracker = advanceBotUnreadTracker(tracker, unreadTwo);
    expect(tracker.unreadCount).toBe(2);
    expect(resolveBotSidebarBadgeCount({ session: unreadTwo, tracker, needsYouCount: 0 })).toBe(2);
    expect(resolveBotSidebarBadgeCount({ session: unreadTwo, tracker, needsYouCount: 5 })).toBe(5);

    const unreadThree = session('bot-1', {
      bot: { version: 1, mode: 'bot', name: 'Lody' },
      project: undefined,
      lastMessageAt: 400,
      lastReadAt: 100,
    });
    tracker = advanceBotUnreadTracker(tracker, unreadThree);
    expect(tracker.unreadCount).toBe(3);
    expect(resolveBotSidebarBadgeCount({ session: unreadThree, tracker, needsYouCount: 1 })).toBe(
      3
    );

    const caughtUp = session('bot-1', {
      bot: { version: 1, mode: 'bot', name: 'Lody' },
      project: undefined,
      lastMessageAt: 400,
      lastReadAt: 400,
    });
    expect(resolveBotSidebarBadgeCount({ session: caughtUp, tracker, needsYouCount: 0 })).toBe(0);
    tracker = advanceBotUnreadTracker(tracker, caughtUp);
    expect(tracker).toEqual({ sessionId: 'bot-1', lastSeenMessageAt: 400, unreadCount: 0 });
    expect(advanceBotUnreadTracker(tracker, caughtUp)).toBe(tracker);

    const replacementUnread = session('bot-2', {
      bot: { version: 1, mode: 'bot', name: 'Lody' },
      project: undefined,
      lastMessageAt: 500,
      lastReadAt: undefined,
    });
    tracker = advanceBotUnreadTracker(tracker, replacementUnread);
    expect(tracker).toEqual({ sessionId: 'bot-2', lastSeenMessageAt: 500, unreadCount: 1 });
    expect(
      resolveBotSidebarBadgeCount({ session: replacementUnread, tracker, needsYouCount: 0 })
    ).toBe(1);
    expect(advanceBotUnreadTracker(tracker, null)).toBe(EMPTY_BOT_UNREAD_TRACKER);
  });

  it('tracks independent unread counters across multiple specialist Bots and prunes removed sessions', () => {
    const specA = session('spec-a', {
      bot: { version: 1, botId: 'bot:spec:user-1:a' as BotId },
      project: undefined,
      lastMessageAt: 100,
      lastReadAt: 100,
    });
    const specB = session('spec-b', {
      bot: { version: 1, botId: 'bot:spec:user-1:b' as BotId },
      project: undefined,
      lastMessageAt: 150,
      lastReadAt: 50,
    });

    let trackers: BotUnreadTrackerMap = advanceBotUnreadTrackers({}, [specA, specB]);
    expect(trackers['spec-a']?.unreadCount).toBe(0);
    expect(trackers['spec-b']?.unreadCount).toBe(1);
    expect(advanceBotUnreadTrackers(trackers, [specA, specB])).toBe(trackers);

    const specBNext = session('spec-b', { ...specB, lastMessageAt: 220 });
    trackers = advanceBotUnreadTrackers(trackers, [specA, specBNext]);
    expect(trackers['spec-b']?.unreadCount).toBe(2);
    expect(
      resolveBotSidebarBadgeCount({
        session: specBNext,
        tracker: trackers['spec-b'] ?? EMPTY_BOT_UNREAD_TRACKER,
        needsYouCount: 0,
      })
    ).toBe(2);

    const specBRead = session('spec-b', { ...specBNext, lastReadAt: 220 });
    trackers = advanceBotUnreadTrackers(trackers, [specBRead]);
    expect('spec-a' in trackers).toBe(false);
    expect(trackers['spec-b']?.unreadCount).toBe(0);
  });

  it('collects off-screen Bot decision cards and waiting tasks while suppressing the active session or owning Bot view', () => {
    expect(extractActiveSessionIdFromPathname('/acme/sessions/sess-123')).toBe('sess-123');
    expect(extractActiveSessionIdFromPathname('/acme/today')).toBeNull();

    const primaryBotId = 'bot:primary:ws-1:user-1' as BotId;
    const specialistBotId = 'bot:spec:user-1:release' as BotId;
    const bots: WorkspaceBot[] = [
      {
        v: WORKSPACE_BOT_VERSION,
        id: primaryBotId,
        ownerUserId: 'user-1',
        kind: 'primary',
        visibility: 'workspace',
        name: '塞尔达',
        machineId,
        activeSessionId: 'bot-primary' as SessionId,
        createdAt: 100,
        updatedAt: 100,
        revision: 1,
      },
      {
        v: WORKSPACE_BOT_VERSION,
        id: specialistBotId,
        ownerUserId: 'user-1',
        kind: 'specialist',
        visibility: 'private',
        name: '发布助手',
        machineId,
        activeSessionId: 'bot-release' as SessionId,
        createdAt: 200,
        updatedAt: 200,
        revision: 1,
      },
    ];
    const primaryBot = session('bot-primary', {
      bot: {
        version: 1,
        botId: primaryBotId,
        pendingDecisionAt: 500,
        pendingDecisionTitle: '发布分支已切好，是否推送 TestFlight？',
      },
      project: undefined,
      lastMessageAt: 500,
      lastReadAt: 200,
    });
    const specialistBot = session('bot-release', {
      bot: { version: 1, botId: specialistBotId },
      project: undefined,
      lastMessageAt: 300,
      lastReadAt: 300,
    });
    const waitingChild = session('child-1', {
      title: '构建 iOS Release 包',
      openedBySessionId: specialistBot.id as never,
      awaitingUserSince: 600,
    });
    const standaloneFailed = session('solo-1', {
      title: '修复登录回调',
      lastMessageAt: 400,
    });

    const all = [primaryBot, specialistBot, waitingChild, standaloneFailed];
    const childMap = buildChildSessionsByParent(all);
    const liveStatuses = new Map<string, SessionStatus>([
      [waitingChild.id, { type: 'requestPermission' }],
    ]);

    // On Today (no active session): all 3 items are visible (unsuppressed), newest first.
    const onToday = collectGlobalNeedsYouItems({
      sessions: all,
      bots,
      childSessionsByParent: childMap,
      currentUserId: 'user-1',
      liveSessionStatuses: liveStatuses,
      sendStates: { [standaloneFailed.id]: 'failed' },
      currentSessionId: null,
    });
    expect(
      onToday.map((item) => [item.targetSessionId, item.kind, item.suppressedOnCurrentView])
    ).toEqual([
      [waitingChild.id, 'permission', false],
      [primaryBot.id, 'decision', false],
      [standaloneFailed.id, 'failed', false],
    ]);
    expect(onToday[0]?.botName).toBe('发布助手');
    expect(onToday[1]?.botName).toBe('塞尔达');
    expect(onToday[1]?.botId).toBe(primaryBotId);

    // Inside specialistBot (by botId or activeSessionId): waitingChild is suppressed while primaryBot surfaces.
    const inSpecialist = collectGlobalNeedsYouItems({
      sessions: all,
      bots,
      childSessionsByParent: childMap,
      currentUserId: 'user-1',
      liveSessionStatuses: liveStatuses,
      sendStates: { [standaloneFailed.id]: 'failed' },
      currentSessionId: specialistBot.id,
    });
    expect(
      inSpecialist.find((i) => i.targetSessionId === waitingChild.id)?.suppressedOnCurrentView
    ).toBe(true);
    expect(
      inSpecialist.find((i) => i.targetSessionId === primaryBot.id)?.suppressedOnCurrentView
    ).toBe(false);

    // Once primaryBot is read past pendingDecisionAt, its decision card disappears cleanly.
    const readPrimary = session('bot-primary', { ...primaryBot, lastReadAt: 500 });
    const afterRead = collectGlobalNeedsYouItems({
      sessions: [readPrimary, specialistBot, waitingChild, standaloneFailed],
      bots,
      childSessionsByParent: childMap,
      currentUserId: 'user-1',
      liveSessionStatuses: liveStatuses,
      sendStates: {},
      currentSessionId: null,
    });
    expect(afterRead.some((i) => i.targetSessionId === primaryBot.id)).toBe(false);
  });

  it('extracts active session or Bot IDs from both /sessions and /bots routes (excluding /bots/new)', () => {
    expect(extractActiveSessionIdFromPathname('/my-ws/sessions/sess-123')).toBe('sess-123');
    expect(extractActiveSessionIdFromPathname('/my-ws/bots/bot-456')).toBe('bot-456');
    expect(extractActiveSessionIdFromPathname('/my-ws/bots/new')).toBeNull();
    expect(extractActiveSessionIdFromPathname('/my-ws/chat')).toBeNull();
  });

  it('retains Bot WorkItems, openedByBotId child tasks, and Needs-You badges after a Bot resets to a new activeSessionId', () => {
    const botId = 'bot:primary:ws-1:user-1' as BotId;
    const oldSessionId = 'bot-sess-old' as SessionId;
    const newSessionId = 'bot-sess-new' as SessionId;

    const botEntity: WorkspaceBot = {
      v: WORKSPACE_BOT_VERSION,
      id: botId,
      ownerUserId: 'user-1',
      kind: 'primary',
      visibility: 'workspace',
      name: 'Chief',
      machineId,
      activeSessionId: newSessionId,
      createdAt: 100,
      updatedAt: 500,
      revision: 2,
    };

    const newBotSession = session(newSessionId, {
      bot: { version: 1, botId },
      project: undefined,
    });
    const childFromOldChat = session('worker-survives-reset', {
      title: 'Implement OAuth callback',
      openedBySessionId: oldSessionId,
      openedByBotId: botId,
      awaitingUserSince: 700,
    });

    const botWorkItems = {
      'wi-standalone': {
        id: 'wi-standalone',
        title: 'Prepare release checklist',
        stage: 'working' as const,
        createdAt: 50,
        updatedAt: 400,
      },
    };

    const allSessions = [newBotSession, childFromOldChat];
    const childMap = buildChildSessionsByParent(allSessions);
    const liveStatuses = new Map<string, SessionStatus>([
      [childFromOldChat.id, { type: 'requestPermission' }],
    ]);

    const board = buildBotTaskBoard({
      sessions: allSessions,
      childSessionsByParent: childMap,
      coordinatorSessionId: newSessionId,
      botId,
      currentUserId: 'user-1',
      liveSessionStatuses: liveStatuses,
      sendStates: {},
      workItems: botWorkItems,
    });
    expect(board.needsYou.map((row) => row.workItemId)).toEqual(['worker-survives-reset']);
    expect(board.working.map((row) => row.workItemId)).toEqual(['wi-standalone']);

    expect(
      countBotNeedsYouTasks({
        sessions: allSessions,
        childSessionsByParent: childMap,
        botSessionId: newSessionId,
        botId,
        workItems: botWorkItems,
        currentUserId: 'user-1',
        liveSessionStatuses: liveStatuses,
        sendStates: {},
      })
    ).toBe(1);

    const toastItems = collectGlobalNeedsYouItems({
      sessions: allSessions,
      bots: [botEntity],
      botWorkItemsByBotId: { [botId]: botWorkItems },
      childSessionsByParent: childMap,
      currentUserId: 'user-1',
      liveSessionStatuses: liveStatuses,
      sendStates: {},
      currentSessionId: null,
    });
    expect(toastItems).toHaveLength(1);
    expect(toastItems[0]).toMatchObject({
      targetSessionId: 'worker-survives-reset',
      botId,
      botSessionId: newSessionId,
      botName: 'Chief',
    });
  });

  it('surfaces trigger-originated standalone WorkItems with contextSessionId while keeping hidden trigger context sessions off the child list', () => {
    const botId = 'bot:primary:ws-1:user-1' as BotId;
    const primarySessionId = 'bot-primary-1' as SessionId;
    const triggerCtxSessionId = 'bot-trigger-ctx-1' as SessionId;

    const primarySession = session(primarySessionId, {
      bot: { version: 1, botId },
    });
    const triggerContextSession = session(triggerCtxSessionId, {
      bot: { version: 1, botId, contextKind: 'trigger', contextKey: 'trigger:trg_wh_1' },
      openedByBotId: botId,
    });

    const board = buildBotTaskBoard({
      sessions: [primarySession, triggerContextSession],
      childSessionsByParent: new Map(),
      coordinatorSessionId: primarySessionId,
      botId,
      currentUserId: 'user-1',
      liveSessionStatuses: new Map(),
      sendStates: {},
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
    });

    // Hidden trigger context session is NOT duplicated as a separate session-backed task row.
    expect(board.working).toHaveLength(0);
    expect(board.review).toHaveLength(0);
    // Instead, the standalone trigger WorkItem appears in needsYou with drill-down contextSessionId.
    expect(board.needsYou).toHaveLength(1);
    expect(board.needsYou[0]).toMatchObject({
      workItemId: 'trg_wh_1_run1',
      isStandalone: true,
      contextSessionId: triggerCtxSessionId,
      triggerPluginId: 'webhook',
      pendingAction: 'Confirm rollback?',
    });
  });

  it('builds Bot @ mention items by colleague display name without leaking private teammate Bots, expands to botId, and extracts direct @Colleague requests', () => {
    const wsId = 'ws-collab' as WorkspaceId;
    const alicePrimary: WorkspaceBot = {
      v: WORKSPACE_BOT_VERSION,
      id: derivePrimaryBotId(wsId, 'alice'),
      kind: 'primary',
      ownerUserId: 'alice',
      visibility: 'workspace',
      name: 'Zelda',
      activeSessionId: 'sess-alice-home' as SessionId,
      machineId,
      createdAt: 100,
      updatedAt: 100,
      revision: 1,
    };
    const bobPrimary: WorkspaceBot = {
      v: WORKSPACE_BOT_VERSION,
      id: derivePrimaryBotId(wsId, 'bob'),
      kind: 'primary',
      ownerUserId: 'bob',
      visibility: 'workspace',
      name: 'Jarvis',
      activeSessionId: 'sess-bob-home' as SessionId,
      machineId,
      createdAt: 110,
      updatedAt: 110,
      revision: 1,
    };
    const alicePrivate: WorkspaceBot = {
      v: WORKSPACE_BOT_VERSION,
      id: createSpecialistBotId('alice', 'priv'),
      kind: 'specialist',
      ownerUserId: 'alice',
      visibility: 'private',
      name: 'Alice Secret',
      activeSessionId: 'sess-alice-secret' as SessionId,
      machineId,
      createdAt: 120,
      updatedAt: 120,
      revision: 1,
    };
    const aliceShared: WorkspaceBot = {
      v: WORKSPACE_BOT_VERSION,
      id: createSpecialistBotId('alice', 'rel'),
      kind: 'specialist',
      ownerUserId: 'alice',
      visibility: 'workspace',
      name: 'Release Bot',
      activeSessionId: 'sess-alice-rel' as SessionId,
      machineId,
      createdAt: 130,
      updatedAt: 130,
      revision: 1,
    };

    const allBots = [alicePrimary, bobPrimary, alicePrivate, aliceShared];
    const memberNames = new Map([
      ['alice', '张三'],
      ['bob', 'Bob'],
    ]);

    const itemsForBob = buildBotMentionItems(allBots, 'bob', memberNames);
    expect(itemsForBob.map((item) => item.value)).toEqual([alicePrimary.id, aliceShared.id]);
    expect(itemsForBob[0]).toMatchObject({
      slug: '张三',
      label: '张三',
      isColleaguePrimary: true,
    });
    // Searchable by BOTH Bot custom name AND colleague display name (Primary Bot ranks first).
    expect(selectBotMentionCandidates(itemsForBob, 'Zelda').map((item) => item.value)).toEqual([
      alicePrimary.id,
    ]);
    expect(selectBotMentionCandidates(itemsForBob, '张三')[0]?.value).toBe(alicePrimary.id);

    const rawText = '@张三 帮我确认一下发版时间';
    const hydrated = hydrateBotMentionsFromText(rawText, itemsForBob);
    expect(hydrated.mentions).toHaveLength(1);
    expect(hydrated.mentions[0]).toMatchObject({
      kind: 'bot',
      value: alicePrimary.id,
      start: 0,
      end: 3,
    });

    const rewrites = buildBotMentionRewrites(rawText, hydrated.mentions, itemsForBob);
    const expanded = applyTextRewrites(rawText, rewrites);
    expect(expanded.text).toBe(`[Bot: 张三 (botId: ${alicePrimary.id})] 帮我确认一下发版时间`);
    expect(expanded.spans).toEqual([
      expect.objectContaining({
        kind: 'bot',
        label: '张三',
        target: alicePrimary.id,
      }),
    ]);

    // Direct leading @ColleaguePrimaryBot message matches deterministically.
    const directMatch = extractDirectColleagueBotRequest({
      inputBlocks: [{ type: 'text', text: expanded.text, spans: expanded.spans }],
      bots: allBots,
      currentUserId: 'bob',
      workspaceId: wsId,
    });
    expect(directMatch).toMatchObject({
      targetBot: alicePrimary,
      prompt: '帮我确认一下发版时间',
    });

    // Mid-sentence mention falls through to the user's own Bot instead of direct intercept.
    const midSentence = applyTextRewrites(
      '先整理纪要，再问 @张三 什么时候发版',
      buildBotMentionRewrites(
        '先整理纪要，再问 @张三 什么时候发版',
        hydrateBotMentionsFromText('先整理纪要，再问 @张三 什么时候发版', itemsForBob).mentions,
        itemsForBob
      )
    );
    expect(
      extractDirectColleagueBotRequest({
        inputBlocks: [{ type: 'text', text: midSentence.text, spans: midSentence.spans }],
        bots: allBots,
        currentUserId: 'bob',
        workspaceId: wsId,
      })
    ).toBeNull();

    // Shared Specialist Bot does not trigger approval-gated primary intercept.
    const sharedText = '@Release-Bot 检查构建';
    const sharedExpanded = applyTextRewrites(
      sharedText,
      buildBotMentionRewrites(
        sharedText,
        hydrateBotMentionsFromText(sharedText, itemsForBob).mentions,
        itemsForBob
      )
    );
    expect(
      extractDirectColleagueBotRequest({
        inputBlocks: [{ type: 'text', text: sharedExpanded.text, spans: sharedExpanded.spans }],
        bots: allBots,
        currentUserId: 'bob',
        workspaceId: wsId,
      })
    ).toBeNull();

    // Incoming pending & draft_ready requests surface in Global Needs You toast for owner only.
    const aliceHomeSession = session('sess-alice-home', {
      userId: 'alice',
      bot: { version: 1, botId: alicePrimary.id },
    });
    const pendingReq: BotCollabRequestDoc = {
      v: 1,
      id: 'req-toast-1',
      toBotId: alicePrimary.id,
      toOwnerUserId: 'alice',
      toBotName: alicePrimary.name,
      fromUserId: 'bob',
      fromUserName: 'Bob',
      fromSessionId: 'sess-bob-home' as SessionId,
      prompt: 'When is Android shipping?',
      status: 'pending',
      createdAt: 5000,
      updatedAt: 5000,
    };
    const toastItemsForAlice = collectGlobalNeedsYouItems({
      sessions: [aliceHomeSession],
      bots: allBots,
      botRequestsByBotId: { [alicePrimary.id]: { [pendingReq.id]: pendingReq } },
      childSessionsByParent: new Map(),
      currentUserId: 'alice',
      liveSessionStatuses: new Map(),
      sendStates: {},
      currentSessionId: 'some-other-session',
    });
    expect(toastItemsForAlice).toHaveLength(1);
    expect(toastItemsForAlice[0]).toMatchObject({
      kind: 'collab_request',
      botId: alicePrimary.id,
      title: 'Bob: When is Android shipping?',
      suppressedOnCurrentView: false,
    });

    const toastItemsForBob = collectGlobalNeedsYouItems({
      sessions: [aliceHomeSession],
      bots: allBots,
      botRequestsByBotId: { [alicePrimary.id]: { [pendingReq.id]: pendingReq } },
      childSessionsByParent: new Map(),
      currentUserId: 'bob',
      liveSessionStatuses: new Map(),
      sendStates: {},
      currentSessionId: 'some-other-session',
    });
    expect(toastItemsForBob).toHaveLength(0);

    // When a stored request only carries a raw userId (no fromUserName), the toast resolves the
    // human display name from workspace members instead of showing the raw userId.
    const rawIdReq: BotCollabRequestDoc = {
      v: 1,
      id: 'req-toast-raw-id',
      toBotId: alicePrimary.id,
      toOwnerUserId: 'alice',
      toBotName: alicePrimary.name,
      fromUserId: 'js7eh193x69csvrcdrsd1qrh5984xqpv',
      fromSessionId: 'sess-leon-home' as SessionId,
      prompt: '你好',
      status: 'pending',
      createdAt: 6000,
      updatedAt: 6000,
    };
    const toastWithResolvedMember = collectGlobalNeedsYouItems({
      sessions: [aliceHomeSession],
      bots: allBots,
      botRequestsByBotId: { [alicePrimary.id]: { [rawIdReq.id]: rawIdReq } },
      members: [
        {
          userId: 'js7eh193x69csvrcdrsd1qrh5984xqpv',
          displayName: 'Leon',
          email: 'leon@example.com',
        },
      ],
      childSessionsByParent: new Map(),
      currentUserId: 'alice',
      liveSessionStatuses: new Map(),
      sendStates: {},
      currentSessionId: 'some-other-session',
    });
    expect(toastWithResolvedMember).toHaveLength(1);
    expect(toastWithResolvedMember[0]?.title).toBe('Leon: 你好');
  });
});
