import { describe, expect, it } from 'vitest';
import type { MessageContent, SessionHistory, SessionHistoryParsed, SessionId } from '@lody/shared';
import type { ChatStreamItem } from '../src/components/ai-gui/view';
import {
  BOT_CARD_DISMISSED_ACTION_ID,
  BOT_CUSTOM_FEEDBACK_ACTION_ID,
  buildSupersededBotCardKeys,
  collectPendingBotDecisions,
  formatBotBubbleKey,
  resolveBotProactiveCard,
  streamItemsFromBotHistory,
} from '../src/components/bot/bot-action-engine';
import type { BotTaskBoardRow } from '../src/components/bot/bot-task-board-model';
import type { SessionPullRequestView } from '../src/lib/session-pull-request';

type BotBubbleItem = Extract<MessageContent, { type: 'bot_message' }>;

const translate = (_key: string, fallback: string, opts?: Record<string, unknown>) =>
  fallback.replace(/\{\{(\w+)\}\}/gu, (_, name: string) => String(opts?.[name] ?? ''));

const makeBubble = (
  id: string,
  body: string,
  extra: Partial<Omit<BotBubbleItem, 'type' | 'id' | 'body'>> = {}
): BotBubbleItem => ({ type: 'bot_message', id, body, ...extra });

const makePr = (
  repoFullName: string,
  number: number,
  status: 'open' | 'draft' | 'merged' = 'open',
  ready = false
): SessionPullRequestView => {
  const url = `https://github.com/${repoFullName}/pull/${number}`;
  return {
    pr: { url, status },
    url,
    status,
    repoFullName,
    number,
    readiness: ready ? 'y' : null,
    state: ready ? { m: 'c', s: 's', t: 10 } : null,
  } as SessionPullRequestView;
};

const makeTaskRow = (
  id: string,
  overrides: Partial<BotTaskBoardRow> & {
    sessionOverrides?: Record<string, unknown>;
  } = {}
): BotTaskBoardRow => {
  const { sessionOverrides, ...rowOverrides } = overrides;
  const session = {
    id: id as SessionId,
    title: id,
    isArchived: false,
    ...sessionOverrides,
  } as BotTaskBoardRow['session'];
  const pullRequest = rowOverrides.pullRequest ?? null;
  const pullRequests = rowOverrides.pullRequests ?? (pullRequest ? [pullRequest] : []);
  return {
    workItemId: id,
    workItemTitle: null,
    stage: 'review',
    summary: null,
    progressNote: null,
    pendingAction: null,
    isStandalone: false,
    collaborationMode: 'delegated',
    externalRefs: [],
    members: [],
    session,
    taskNumber: 1,
    bucket: 'review',
    isWorking: false,
    isWaitingPermission: false,
    hasUnreadMessages: false,
    sendState: null,
    latestMessageAt: 1000,
    pullRequest,
    pullRequests,
    ...rowOverrides,
  };
};

const makeTurn = (
  id: string,
  role: 'user' | 'assistant',
  items: MessageContent[]
): SessionHistoryParsed =>
  ({
    id,
    role,
    timestamp: '2026-11-12T00:00:00.000Z',
    items,
    finished: true,
    read: true,
  }) as SessionHistoryParsed;

const wrap = (message: SessionHistoryParsed): ChatStreamItem => ({
  type: 'message',
  key: message.id,
  message,
  isStreaming: false,
  timestamp: 0,
});

describe('bot-action-engine', () => {
  const pr42 = makePr('LodyAI/lody', 42, 'open', true);
  const taskPrReady = makeTaskRow('task-pr', {
    pullRequest: pr42,
    sessionOverrides: { title: 'Refactor auth' },
  });
  const taskNoPrDirty = makeTaskRow('task-nopr', {
    taskNumber: 2,
    sessionOverrides: {
      title: 'Add metrics',
      repoFullName: 'LodyAI/lody',
      diffStats: { allChange: { add: 24, del: 4, files: 2 } },
    },
  });
  const tasksMap = new Map<string, BotTaskBoardRow>([
    ['task-pr', taskPrReady],
    ['task-nopr', taskNoPrDirty],
  ]);

  const bubbleWithCard = makeBubble('b-with-card', 'Both tasks hit the same config cache bug.', {
    linkedSessionIds: ['task-pr' as SessionId, 'task-nopr' as SessionId],
    card: {
      kind: 'next_step',
      title: 'Fix config reload logic',
      actions: [
        {
          id: 'card-fix-pr',
          label: 'Fix and open PR',
          tone: 'primary',
          source: 'agent',
          intent: {
            kind: 'session_dispatch',
            sessionId: 'task-nopr' as SessionId,
            prompt: 'Fix and open PR',
            mode: 'send',
          },
        },
        {
          id: 'card-merge-42',
          label: 'Merge #42',
          source: 'agent',
          intent: {
            kind: 'client_command',
            command: 'github.pr_merge',
            params: { sessionId: 'task-pr' },
          },
        },
      ],
    },
  });

  const standaloneDecision = makeBubble(
    'b-standalone',
    'Keep dual-write for 7 days or switch now?',
    {
      card: {
        kind: 'decision',
        title: 'Confirm compatibility strategy',
        actions: [
          {
            id: 'opt-7d',
            label: 'Keep 7 days',
            tone: 'primary',
            intent: { kind: 'bot_prompt', prompt: 'Keep 7 days', mode: 'send' },
          },
        ],
      },
    }
  );

  it('collects unresolved standalone and task decisions and drops items resolved via feedback or dismissal', () => {
    const taskDecision = makeBubble('b-task', 'PR #219 is green; merge now?', {
      card: {
        kind: 'review_ready',
        title: 'Merge PR #219',
        actions: [
          {
            id: 'opt-merge',
            label: 'Merge #219',
            intent: {
              kind: 'client_command',
              command: 'github.pr_merge',
              params: { sessionId: 'child-pr-219' },
            },
          },
        ],
      },
    });
    const rawHistory = [
      makeTurn('turn-standalone', 'assistant', [standaloneDecision]),
      makeTurn('turn-task', 'assistant', [taskDecision]),
    ] as unknown as SessionHistory[];
    const items = streamItemsFromBotHistory('coord-s1' as SessionId, rawHistory);
    const pending = collectPendingBotDecisions({
      items,
      supersededCardKeys: buildSupersededBotCardKeys({
        items,
        tasksById: new Map(),
        hasPendingLocalUserMessage: false,
      }),
      tasksById: new Map(),
      translate,
    });

    expect(pending.map((item) => item.key)).toEqual([
      formatBotBubbleKey('turn-standalone', 'b-standalone'),
      formatBotBubbleKey('turn-task', 'b-task'),
    ]);
    expect(pending[0]?.card.linkedTasks).toEqual([]);

    const resolvedItems = streamItemsFromBotHistory(
      'coord-s1' as SessionId,
      [
        makeTurn('turn-standalone', 'assistant', [
          {
            ...standaloneDecision,
            actionResolutions: {
              [BOT_CUSTOM_FEEDBACK_ACTION_ID]: {
                status: 'executed',
                resolvedAt: 2000,
                summary: 'Keep 3 days',
              },
            },
          },
        ]),
        makeTurn('turn-task', 'assistant', [
          {
            ...taskDecision,
            actionResolutions: {
              [BOT_CARD_DISMISSED_ACTION_ID]: { status: 'dismissed', resolvedAt: 2100 },
            },
          },
        ]),
      ] as unknown as SessionHistory[]
    );
    expect(
      collectPendingBotDecisions({
        items: resolvedItems,
        supersededCardKeys: new Set(),
        tasksById: new Map(),
        translate,
      })
    ).toEqual([]);
  });

  it('projects proactive cards across ready, running, completed, feedback, and dismissed states', () => {
    expect(
      resolveBotProactiveCard({
        entry: makeBubble('b-plain', 'Ack'),
        tasksById: tasksMap,
        translate,
      })
    ).toBeNull();

    expect(
      resolveBotProactiveCard({ entry: bubbleWithCard, tasksById: tasksMap, translate })
    ).toMatchObject({
      kind: 'next_step',
      title: 'Fix config reload logic',
      linkedTasks: [taskPrReady, taskNoPrDirty],
      chosenAction: undefined,
      actions: [
        expect.objectContaining({ liveState: 'ready', displayLabel: 'Fix and open PR' }),
        expect.objectContaining({ liveState: 'ready', displayLabel: 'Merge #42' }),
      ],
    });

    const runningCard = resolveBotProactiveCard({
      entry: {
        ...bubbleWithCard,
        actionResolutions: { 'card-fix-pr': { status: 'executed', resolvedAt: 3000 } },
      },
      tasksById: new Map([
        ['task-pr', taskPrReady],
        ['task-nopr', { ...taskNoPrDirty, bucket: 'working' }],
      ]),
      translate,
    });
    expect(runningCard?.chosenAction).toMatchObject({
      liveState: 'running',
      wasChosen: true,
      statusBadgeLabel: 'In progress',
      spec: expect.objectContaining({ id: 'card-fix-pr' }),
    });

    const afterWorldChange = new Map<string, BotTaskBoardRow>([
      [
        'task-pr',
        {
          ...taskPrReady,
          bucket: 'accepted',
          session: { ...taskPrReady.session!, isArchived: true },
          pullRequest: { ...pr42, status: 'merged' },
        },
      ],
      ['task-nopr', { ...taskNoPrDirty, pullRequest: makePr('LodyAI/lody', 43, 'open') }],
    ]);
    expect(
      resolveBotProactiveCard({
        entry: {
          ...bubbleWithCard,
          actionResolutions: {
            [BOT_CUSTOM_FEEDBACK_ACTION_ID]: {
              status: 'executed',
              resolvedAt: 5000,
              summary: 'Fix and merge directly',
            },
          },
        },
        tasksById: afterWorldChange,
        translate,
      })
    ).toMatchObject({
      customFeedbackSummary: 'Fix and merge directly',
      actions: [
        expect.objectContaining({ liveState: 'completed', displayLabel: '#43 created' }),
        expect.objectContaining({ liveState: 'completed', displayLabel: '#42 merged' }),
      ],
    });

    const dismissed = resolveBotProactiveCard({
      entry: {
        ...standaloneDecision,
        actionResolutions: {
          [BOT_CARD_DISMISSED_ACTION_ID]: { status: 'dismissed', resolvedAt: 1000 },
        },
      },
      tasksById: tasksMap,
      translate,
    });
    expect(dismissed?.isDismissed).toBe(true);
  });

  it('supersedes unlinked cards on a follow-up user turn while keeping task-linked cards active', () => {
    const superseded = buildSupersededBotCardKeys({
      items: [
        wrap(makeTurn('assistant:card-turn', 'assistant', [bubbleWithCard, standaloneDecision])),
        wrap(makeTurn('user-followup-1', 'user', [{ type: 'text', text: 'Use 14 days instead' }])),
      ],
      tasksById: tasksMap,
    });

    expect(superseded.has(formatBotBubbleKey('assistant:card-turn', 'b-standalone'))).toBe(true);
    expect(superseded.has(formatBotBubbleKey('assistant:card-turn', 'b-with-card'))).toBe(false);
  });

  it('deduplicates linkedTasks by workItemId and supersedes a grouped card when any member diverges from its snapshot turn', () => {
    const implSession = {
      id: 'wi-impl' as SessionId,
      title: 'Implement submodule PR',
      isArchived: false,
      latestUserMsgId: 'u-impl-1',
    } as NonNullable<BotTaskBoardRow['session']>;
    const reviewSession = {
      id: 'wi-review' as SessionId,
      title: 'Review main repo PR',
      isArchived: false,
      latestUserMsgId: 'u-rev-1',
    } as NonNullable<BotTaskBoardRow['session']>;
    const prSub = makePr('LodyAI/acp-pi', 18, 'open', true);
    const prMain = makePr('LodyAI/lody', 99, 'draft');
    const groupedRow = makeTaskRow('wi-impl', {
      workItemTitle: 'Cross-repo ACP upgrade',
      session: implSession,
      taskNumber: 4,
      pullRequest: prSub,
      pullRequests: [prSub, prMain],
      members: [
        {
          session: implSession,
          role: 'implement',
          bucket: 'review',
          isWorking: false,
          isWaitingPermission: false,
          hasUnreadMessages: false,
          sendState: null,
          latestMessageAt: 2000,
          pullRequests: [prSub],
        },
        {
          session: reviewSession,
          role: 'review',
          bucket: 'review',
          isWorking: false,
          isWaitingPermission: false,
          hasUnreadMessages: false,
          sendState: null,
          latestMessageAt: 2100,
          pullRequests: [prMain],
        },
      ],
    });
    const groupedTasks = new Map([
      ['wi-impl', groupedRow],
      ['wi-review', groupedRow],
    ]);
    const groupedEntry = makeBubble('b-grouped-card', 'Both PRs are ready.', {
      linkedSessionIds: ['wi-impl' as SessionId, 'wi-review' as SessionId],
      createdAt: 2200,
      card: {
        kind: 'next_step',
        title: 'Advance cross-repo PRs',
        workItemId: 'wi-impl',
        snapshotTurnBySession: { 'wi-impl': 'u-impl-1', 'wi-review': 'u-rev-1' },
        actions: [
          {
            id: 'merge-sub',
            label: 'Merge acp-pi #18',
            source: 'agent',
            intent: {
              kind: 'client_command',
              command: 'github.pr_merge',
              params: { sessionId: 'wi-impl', prUrl: prSub.url },
            },
          },
        ],
      },
    });

    const resolved = resolveBotProactiveCard({
      entry: groupedEntry,
      tasksById: groupedTasks,
      translate,
    });
    expect(resolved?.linkedTasks.map((row) => row.workItemId)).toEqual(['wi-impl']);

    const stream = [wrap(makeTurn('assistant:grouped-turn', 'assistant', [groupedEntry]))];
    const cardKey = formatBotBubbleKey('assistant:grouped-turn', 'b-grouped-card');
    expect(
      buildSupersededBotCardKeys({ items: stream, tasksById: groupedTasks }).has(cardKey)
    ).toBe(false);

    const divergedRow: BotTaskBoardRow = {
      ...groupedRow,
      members: [
        groupedRow.members[0]!,
        { ...groupedRow.members[1]!, session: { ...reviewSession, latestUserMsgId: 'u-rev-2' } },
      ],
    };
    expect(
      buildSupersededBotCardKeys({
        items: stream,
        tasksById: new Map([
          ['wi-impl', divergedRow],
          ['wi-review', divergedRow],
        ]),
      }).has(cardKey)
    ).toBe(true);
  });
});
