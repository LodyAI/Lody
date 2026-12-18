import { describe, expect, it } from 'vitest';
import type {
  MachineId,
  SessionBotDiagnosticsResponse,
  SessionHistoryParsed,
  SessionId,
  SessionMeta,
} from '@lody/shared';
import { buildBotObservabilitySnapshot } from '../src/components/bot/bot-observability-model';
import {
  buildBotTaskBoard,
  type BotTaskBoardRow,
} from '../src/components/bot/bot-task-board-model';
import { buildChildSessionsByParent } from '../src/components/sessions/session-list-rows';

const machineId = 'machine-1' as MachineId;

const session = (id: string, overrides: Partial<SessionMeta> = {}): SessionMeta =>
  ({
    id,
    machineId,
    userId: 'user-alice-1',
    createdAt: '2026-11-12T00:00:00.000Z',
    cliType: 'builtin',
    agentType: 'claude',
    project: { kind: 'local', localProjectId: 'proj-a' },
    ...overrides,
  }) as SessionMeta;

const coordinator = session('coordinator', { bot: { version: 1 }, lastMessageAt: 10 });

function indexTasks(rows: readonly BotTaskBoardRow[]) {
  const tasksById = new Map<string, BotTaskBoardRow>();
  for (const row of rows) {
    tasksById.set(row.workItemId, row);
    for (const member of row.members) {
      tasksById.set(member.session.id, row);
    }
  }
  return tasksById;
}

describe('buildBotObservabilitySnapshot', () => {
  it('correlates blackboard work items, superseded causal cards, cursor lag, and Wake Gate focus suppression', () => {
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
        } as never,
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
        mode: 'direct' as const,
        createdAt: 1_000,
        updatedAt: 5_000,
      },
    };
    const allSessions = [coordinator, directLead, delegatedWorker];
    const boardResult = buildBotTaskBoard({
      sessions: allSessions,
      childSessionsByParent: buildChildSessionsByParent(allSessions),
      coordinatorSessionId: coordinator.id,
      currentUserId: 'user-alice-1',
      liveSessionStatuses: new Map([['delegated-worker', { type: 'running' }]]),
      sendStates: {},
      workItems: rawWorkItems,
    });

    const history: SessionHistoryParsed[] = [
      {
        id: 'u-1',
        role: 'user',
        timestamp: new Date(nowMs - 30_000).toISOString(),
        items: [{ type: 'text', text: 'Coordinate UI split-pane and tests' }],
      } as SessionHistoryParsed,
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
      } as SessionHistoryParsed,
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
      currentUserId: 'user-alice-1',
      history,
      tasksById: indexTasks(Object.values(boardResult).flat()),
      rawWorkItems,
      presenceStates: {
        viewer: {
          kind: 'session-viewing',
          userId: 'user-alice-1',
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

  it('marks cursor audits unknown when diagnostics are disconnected', () => {
    const worker = session('impl-1', {
      openedBySessionId: coordinator.id as SessionId,
      workItemId: 'wi-squad',
      createdAt: '2026-11-12T00:01:00.000Z',
    });
    const rawWorkItems = {
      'wi-squad': {
        id: 'wi-squad',
        title: 'Squad task',
        stage: 'working' as const,
        createdAt: 100,
        updatedAt: 200,
      },
    };
    const boardResult = buildBotTaskBoard({
      sessions: [coordinator, worker],
      childSessionsByParent: buildChildSessionsByParent([coordinator, worker]),
      coordinatorSessionId: coordinator.id,
      currentUserId: 'user-alice-1',
      liveSessionStatuses: new Map(),
      sendStates: {},
      workItems: rawWorkItems,
    });

    const snapshot = buildBotObservabilitySnapshot({
      coordinatorSessionId: coordinator.id,
      currentUserId: 'user-alice-1',
      history: [],
      tasksById: indexTasks(Object.values(boardResult).flat()),
      rawWorkItems,
      diagnostics: null,
      nowMs: 1_000,
    });

    expect(snapshot.diagnosticsConnected).toBe(false);
    expect(snapshot.cursorAudits.length).toBeGreaterThan(0);
    expect(snapshot.cursorAudits.every((c) => c.status === 'unknown')).toBe(true);
  });
});
