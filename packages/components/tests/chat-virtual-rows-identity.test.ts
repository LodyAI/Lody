import { describe, expect, it } from 'vitest';
import type { MessageContent, SessionHistory, SessionHistoryParsed, SessionId } from '@lody/shared';
import {
  extractSessionSearchBlocks,
  getCoordinatorMessageSearchBlockId,
  getMessageItemPrefix,
} from '../src/lib/session-chat-search';
import {
  areAssistantChatVirtualRowsEqual,
  buildChatVirtualRows,
  buildCoordinatorUserReactionsByTurnId,
  resolveActiveCoordinatorStatus,
  type AssistantChatVirtualRow,
  type ChatStreamItem,
} from '../src/components/ai-gui/view';
import {
  collectStickyWorkGroups,
  resolveActiveStickyWorkGroup,
  resolveStickyCollapseTargetScreenY,
} from '../src/components/ai-gui/sticky-work-group';
import {
  buildCoordinatorThreadDirectoryIndex,
  collectThreadLinkedSessionIds,
  filterThreadStreamItems,
} from '../src/components/project-mode/coordinator-thread-model';
import {
  COORDINATOR_CARD_DISMISSED_ACTION_ID,
  COORDINATOR_CUSTOM_FEEDBACK_ACTION_ID,
  buildLatestCoordinatorBubbleByTaskId,
  buildSupersededCoordinatorCardKeys,
  collectPendingCoordinatorDecisions,
  createCoordinatorActionCommandRegistry,
  formatCoordinatorBubbleKey,
  resolveCoordinatorBubbleActions,
  resolveCoordinatorProactiveCard,
  streamItemsFromCoordinatorHistory,
} from '../src/components/project-mode/coordinator-action-engine';
import {
  claimCoordinatorBubbleAvatarPlayback,
  inferCoordinatorBubbleMood,
  resetCoordinatorAvatarPlaybackForTest,
  seedCoordinatorAvatarStreamSnapshot,
} from '../src/components/project-mode/coordinator-avatar-mood';
import {
  readCoordinatorReadBubbleKeys,
  resetCoordinatorReadBubblesCacheForTest,
  toggleCoordinatorReadBubbleKey,
  toggleCoordinatorReadGroupExpanded,
} from '../src/components/project-mode/coordinator-read-bubbles';
import type { ProjectBoardRow } from '../src/components/project-mode/project-board-model';
import type { TurnIndexRow } from '../src/lib/conversation-view';

// Guards the per-turn row cache behind view.tsx `buildChatVirtualRows`: rows for
// unchanged turns must be reference-stable across rebuilds, or the shallow-compare
// memo on AssistantChatItem fails for every mounted row on every streaming delta
// and long sessions saturate the renderer event loop (the v0.70–v0.72 macOS
// "Lody is not responding" regression).

const sessionId = 'session-identity' as SessionId;

const text = (value: string): MessageContent => ({ type: 'text', text: value }) as MessageContent;

let toolSeq = 0;
const toolCall = (): MessageContent =>
  ({
    type: 'tool_call',
    toolCallId: `tool-${(toolSeq += 1)}`,
    status: 'completed',
    title: 'ran a tool',
  }) as unknown as MessageContent;

const makeMessage = (
  id: string,
  role: 'user' | 'assistant' | 'system',
  items: MessageContent[],
  finished?: boolean
): SessionHistoryParsed =>
  ({
    id,
    items,
    role,
    read: true,
    timestamp: 1,
    finished,
  }) as unknown as SessionHistoryParsed;

let nextTurnIndex = 0;
const wrap = (message: SessionHistoryParsed): ChatStreamItem => ({
  type: 'message',
  sessionId,
  message,
  turnIndex: (nextTurnIndex += 1),
});

const build = (
  items: ChatStreamItem[],
  overrides?: { expansionVersion?: number; copyContextAvailable?: boolean }
) =>
  buildChatVirtualRows({
    items,
    lastAssistantMessageId:
      [...items]
        .reverse()
        .find(
          (item): item is ChatStreamItem & { type: 'message' } =>
            item.type === 'message' && item.message.role === 'assistant'
        )?.message.id ?? null,
    expansionVersion: overrides?.expansionVersion ?? 0,
    ...(overrides?.copyContextAvailable === undefined
      ? {}
      : { copyContextAvailable: overrides.copyContextAvailable }),
  });

const makeConversation = () => {
  const finishedTurn = wrap(
    makeMessage('turn-a', 'assistant', [toolCall(), toolCall(), text('done')], true)
  );
  const streamingTurn = wrap(
    makeMessage('turn-b', 'assistant', [toolCall(), text('streaming…')], false)
  );
  return { finishedTurn, streamingTurn, items: [finishedTurn, streamingTurn] };
};

describe('Thought visibility', () => {
  const thought: MessageContent = { type: 'thought', text: 'Synthetic reasoning.' };
  const nextThought: MessageContent = { type: 'thought', text: 'Continue after the command.' };
  const fixture = (id: string, content: MessageContent[], finished = false) => ({
    items: [wrap(makeMessage(id, 'assistant', content, finished))],
    lastAssistantMessageId: id,
    expansionVersion: 0,
  });
  const visibleContents = (rows: ReturnType<typeof buildChatVirtualRows>) =>
    rows.flatMap((row) => {
      if (row.type !== 'assistant') return [];
      if (row.content.kind === 'activity_detail') return [row.content.entry.content];
      if (row.content.kind === 'content') return [row.content.block.entry.content];
      return [];
    });
  const headers = (rows: ReturnType<typeof buildChatVirtualRows>) =>
    rows.flatMap((row) =>
      row.type === 'assistant' && row.content.kind === 'activity_group_header' ? [row.content] : []
    );
  const expansion = (
    id: string,
    expandedGroups: Record<string, boolean>,
    expandedWorkedGroups: Record<string, boolean> = {}
  ) =>
    new Map([
      [
        id,
        {
          finished: true,
          activeSearchBlockId: null,
          expandState: {
            expandedWorkedGroups,
            expandedGroups,
            expandedByIndex: {},
            planOpen: false,
          },
        },
      ],
    ]);

  it('keeps one collapsed group and its key when tools and thoughts stream into the turn', () => {
    const id = 'dsh-streaming';
    const before = buildChatVirtualRows(fixture(id, [thought]));
    const tool = toolCall();
    const after = buildChatVirtualRows(fixture(id, [thought, tool, nextThought]));
    expect(visibleContents(after)).toEqual([]);
    expect(headers(after).map((header) => header.expanded)).toEqual([false]);
    expect(after.slice(0, before.length).map((row) => row.key)).toEqual(
      before.map((row) => row.key)
    );
    expect(headers(after).map((header) => header.isThinking)).toEqual([true]);
  });

  it('folds the process on completion and restores ordered prose when expanded', () => {
    const id = 'dsh-prose';
    const tool = toolCall();
    const progress = text('I will inspect the result.');
    const answer = text('Answer');
    const contents = [thought, tool, progress, nextThought, answer];
    const live = buildChatVirtualRows(fixture(id, contents));
    expect(visibleContents(live)).toEqual([progress, answer]);
    expect(headers(live).map((header) => header.expanded)).toEqual([false, false]);

    const args = fixture(id, contents, true);
    const rows = buildChatVirtualRows(args);
    // Completion folds progress with the thought and tool steps, leaving the answer.
    expect(visibleContents(rows)).toEqual([answer]);
    const header = rows.find(
      (row) => row.type === 'assistant' && row.content.kind === 'worked_group_header'
    );
    expect(header).toMatchObject({ content: { expanded: false } });
    expect(buildChatVirtualRows(args).every((row, index) => row === rows[index])).toBe(true);

    const expanded = buildChatVirtualRows({
      ...args,
      selectionLayouts: expansion(id, {}, { [`segment:${id}:0`]: true }),
    });
    expect(visibleContents(expanded)).toEqual([progress, answer]);
    expect(headers(expanded).map((group) => group.expanded)).toEqual([false, false]);
    expect(
      visibleContents(
        buildChatVirtualRows({
          ...args,
          selectionLayouts: expansion(id, {}, { [`segment:${id}:0`]: false }),
        })
      )
    ).toEqual([answer]);

    // Search opens both the outer process and a manually collapsed thought group.
    const firstThoughtKey = headers(live)[0]!.block.key;
    const selected = expansion(id, { [firstThoughtKey]: false });
    const searched = new Map([
      [id, { ...selected.get(id)!, activeSearchBlockId: getMessageItemPrefix(id, 0) }],
    ]);
    expect(visibleContents(buildChatVirtualRows({ ...args, selectionLayouts: searched }))).toEqual([
      thought,
      tool,
      progress,
      answer,
    ]);
  });

  it('toggles adjacent thoughts and tools together and reveals the whole group for search', () => {
    const id = 'mixed-toggles';
    const tool = toolCall();
    const contents = [thought, tool, nextThought];
    const args = fixture(id, contents, true);
    const defaults = buildChatVirtualRows(args);
    expect(headers(defaults)).toHaveLength(1);
    const key = headers(defaults)[0]!.block.key;
    const selected = expansion(id, { [key]: true });
    expect(visibleContents(buildChatVirtualRows({ ...args, selectionLayouts: selected }))).toEqual(
      contents
    );
    const collapsed = expansion(id, { [key]: false });
    expect(visibleContents(buildChatVirtualRows({ ...args, selectionLayouts: collapsed }))).toEqual(
      []
    );
    // Search retains original item indexes, including thoughts after a tool call.
    const search = new Map([
      [id, { ...collapsed.get(id)!, activeSearchBlockId: getMessageItemPrefix(id, 2) }],
    ]);
    expect(visibleContents(buildChatVirtualRows({ ...args, selectionLayouts: search }))).toEqual(
      contents
    );
  });

  it('preserves an expanded group when another tool and thought arrive', () => {
    const id = 'mixed-streaming-toggle';
    const before = buildChatVirtualRows(fixture(id, [thought]));
    const key = headers(before)[0]!.block.key;
    const contents = [thought, toolCall(), nextThought, toolCall()];
    const selected = expansion(id, { [key]: true });
    const after = buildChatVirtualRows({ ...fixture(id, contents), selectionLayouts: selected });
    expect(headers(after)).toHaveLength(1);
    expect(headers(after)[0]).toMatchObject({
      expanded: true,
      isThinking: false,
      block: { key },
    });
    expect(visibleContents(after)).toEqual(contents);
  });

  it('keeps interrupted thoughts and tools in one closed group', () => {
    const args = fixture('interrupted', [thought, toolCall(), nextThought], true);
    expect(visibleContents(buildChatVirtualRows(args))).toEqual([]);
    expect(headers(buildChatVirtualRows(args))).toHaveLength(1);
  });
});

describe('coordinator conversation bubbles and search', () => {
  it('renders one virtual row per coordinator_message while hiding raw text, thoughts, and tool calls', () => {
    const turnWithBubbles = wrap(
      makeMessage(
        'coord-turn-1',
        'assistant',
        [
          { type: 'thought', text: 'Internal reasoning' },
          text('Internal plain text that must never show'),
          toolCall(),
          { type: 'coordinator_status', status: '正在查看可用 Role…' },
          { type: 'coordinator_message', id: 'b1', body: '我先查一下合适的 Role，马上派发。' },
          toolCall(),
          { type: 'coordinator_message', id: 'b2', body: '已经交给 **天才程序员** 处理。' },
          {
            type: 'coordinator_message',
            id: 'b3',
            body: '',
            images: [
              {
                imageId: 'img-1',
                mimeType: 'image/png',
                fileName: 'shot.png',
                sizeBytes: 512,
                uploadedAt: 1000,
                storageSessionId: 'child-s1' as SessionId,
              },
            ],
          },
        ],
        true
      )
    );
    const turnWithoutBubbles = wrap(
      makeMessage(
        'coord-turn-2',
        'assistant',
        [{ type: 'thought', text: 'Working silently' }, text('Hidden text'), toolCall()],
        false
      )
    );

    const rows = buildChatVirtualRows({
      items: [turnWithBubbles, turnWithoutBubbles],
      lastAssistantMessageId: 'coord-turn-2',
      expansionVersion: 0,
      coordinatorBubbles: true,
    });

    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.key)).toEqual([
      'assistant:coord-turn-1:bubble:b1',
      'assistant:coord-turn-1:bubble:b2',
      'assistant:coord-turn-1:bubble:b3',
    ]);
    expect(
      rows.map((row) =>
        row.type === 'assistant' && row.content.kind === 'coordinator_bubble'
          ? row.content.entry.body
          : null
      )
    ).toEqual(['我先查一下合适的 Role，马上派发。', '已经交给 **天才程序员** 处理。', '']);

    const searchBlocks = extractSessionSearchBlocks(
      [
        makeMessage('user-1', 'user', [text('帮我修一下这个问题')]) as unknown as SessionHistory,
        turnWithBubbles.message as unknown as SessionHistory,
      ],
      { coordinator: true }
    );
    expect(searchBlocks.map((block) => block.blockId)).toEqual([
      `${getMessageItemPrefix('user-1', 0)}:text`,
      getCoordinatorMessageSearchBlockId('coord-turn-1', 4),
      getCoordinatorMessageSearchBlockId('coord-turn-1', 6),
    ]);
  });

  it('preserves operation_progress dispatch rows and system_notice rows in coordinatorBubbles mode while hiding completion receipts', () => {
    const progressSys = wrap(
      makeMessage(
        'sys-progress',
        'system',
        [
          {
            type: 'operation_progress',
            operationId: 'op-prog-1',
            operationKind: 'session_create',
            status: 'running',
            items: [
              { status: 'running', target: { sessionId: 'child-1' as SessionId }, label: 'Task 1' },
            ],
          } as unknown as MessageContent,
        ],
        true
      )
    );
    const completionSys = wrap(
      makeMessage(
        'sys-batch-1',
        'system',
        [
          {
            type: 'operation_completion_batch',
            batchId: 'batch-1',
            memberCount: 1,
            deliveryStatus: 'settled',
            members: [
              {
                type: 'operation_completion',
                deliveryId: 'd-1',
                operationId: 'op-1',
                operationKind: 'session_chat',
                completion: {
                  type: 'result',
                  value: {
                    items: [
                      {
                        status: 'succeeded',
                        target: { sessionId: 'child-1' as SessionId, userTurnId: 'u-1' },
                        output: { text: 'Done' },
                      },
                    ],
                  },
                },
              },
            ],
          } as unknown as MessageContent,
        ],
        true
      )
    );
    const createdSessionSys = wrap(
      makeMessage(
        'sys-created-1',
        'system',
        [
          {
            type: 'operation_completion',
            deliveryId: 'd-create-1',
            operationId: 'op-create-1',
            operationKind: 'session_create',
            completion: {
              type: 'result',
              value: {
                items: [
                  {
                    status: 'succeeded',
                    target: { sessionId: 'child-1' as SessionId },
                    label: 'Task 1',
                  },
                ],
              },
            },
          } as unknown as MessageContent,
        ],
        true
      )
    );
    const scheduleProposalSys = wrap(
      makeMessage(
        'sys-schedule-proposal',
        'system',
        [
          {
            type: 'system_notice',
            name: 'schedule_proposal',
            meta: { title: 'Daily check' },
          } as unknown as MessageContent,
        ],
        true
      )
    );
    const bubbleTurn = wrap(
      makeMessage(
        'coord-turn-clean',
        'assistant',
        [{ type: 'coordinator_message', id: 'b-clean', body: '全部检查已完成。' }],
        true
      )
    );

    const rows = buildChatVirtualRows({
      items: [progressSys, completionSys, createdSessionSys, scheduleProposalSys, bubbleTurn],
      lastAssistantMessageId: 'coord-turn-clean',
      expansionVersion: 0,
      coordinatorBubbles: true,
    });

    expect(rows.map((row) => row.key)).toEqual([
      'sys-progress',
      'sys-schedule-proposal',
      'assistant:coord-turn-clean:bubble:b-clean',
    ]);
  });

  it('derives automatic salute reactions on dispatched user turns and lets explicit coordinator_reaction override or stand alone', () => {
    const userDispatch = wrap(
      makeMessage('u-dispatch', 'user', [{ type: 'text', text: '让 Neo 改一下按钮' }], true)
    );
    const assistantDispatch = wrap(makeMessage('assistant:u-dispatch', 'assistant', [], true));
    const progressDispatch = wrap(
      makeMessage(
        'sys-op-1',
        'system',
        [
          {
            type: 'operation_progress',
            operationId: 'op-1',
            operationKind: 'session_create',
            items: [
              {
                status: 'created',
                target: { sessionId: 'child-1' as SessionId, userTurnId: 'cu-1' },
                label: '移除手动刷新',
              },
            ],
          } as unknown as MessageContent,
        ],
        true
      )
    );
    const userOverride = wrap(
      makeMessage('u-override', 'user', [{ type: 'text', text: '好的知道了' }], true)
    );
    const assistantOverride = wrap(
      makeMessage(
        'assistant:u-override',
        'assistant',
        [{ type: 'coordinator_reaction', emoji: '👌', createdAt: 100 }],
        true
      )
    );
    const userBeforeWake = wrap(
      makeMessage('u-question', 'user', [{ type: 'text', text: '今天天气怎么样' }], true)
    );
    const wakeCompletion = wrap(
      makeMessage(
        'sys-wake',
        'system',
        [
          {
            type: 'operation_completion',
            deliveryId: 'd-wake',
            operationId: 'op-1',
            operationKind: 'session_create',
            completion: { type: 'result', value: { items: [] } },
          } as unknown as MessageContent,
        ],
        true
      )
    );
    const followUpProgressAfterWake = wrap(
      makeMessage(
        'sys-op-2',
        'system',
        [
          {
            type: 'operation_progress',
            operationId: 'op-2',
            operationKind: 'session_create',
            items: [
              {
                status: 'created',
                target: { sessionId: 'child-2' as SessionId, userTurnId: 'cu-2' },
                label: 'Review child',
              },
            ],
          } as unknown as MessageContent,
        ],
        true
      )
    );

    const reactions = buildCoordinatorUserReactionsByTurnId([
      userDispatch,
      assistantDispatch,
      progressDispatch,
      userOverride,
      assistantOverride,
      userBeforeWake,
      wakeCompletion,
      followUpProgressAfterWake,
    ]);

    expect(reactions.get('u-dispatch')).toEqual({ emoji: '🫡', source: 'dispatch' });
    expect(reactions.get('u-override')).toEqual({ emoji: '👌', source: 'explicit' });
    // Dispatch created during a child-completion wake must not react onto an unrelated earlier user bubble.
    expect(reactions.get('u-question')).toBeUndefined();

    const watchdogWakeUser = wrap(
      makeMessage(
        'u-watchdog-1',
        'user',
        [
          {
            type: 'text',
            text: '<coordinator_watchdog_wake>\nchild_session_id: child-1\nuser_turn_id: cu-1\nreason: runtime_dead\nsilent_minutes: 2\n</coordinator_watchdog_wake>',
          },
        ],
        true
      )
    );
    const watchdogReply = wrap(
      makeMessage(
        'assistant:u-watchdog-1',
        'assistant',
        [{ type: 'coordinator_message', id: 'b-watchdog', body: '子对话进程已停止，请确认是否重试。' }],
        true
      )
    );
    const watchdogRows = buildChatVirtualRows({
      items: [watchdogWakeUser, watchdogReply],
      lastAssistantMessageId: 'assistant:u-watchdog-1',
      expansionVersion: 0,
      coordinatorBubbles: true,
    });
    expect(watchdogRows.map((row) => row.key)).toEqual([
      'assistant:assistant:u-watchdog-1:bubble:b-watchdog',
    ]);
  });

  it('collects unresolved coordinator decisions including standalone non-child questions and drops resolved or superseded items', () => {
    const standaloneQuestion: Extract<MessageContent, { type: 'coordinator_message' }> = {
      type: 'coordinator_message',
      id: 'b-standalone',
      body: '在派发子对话前，先确认兼容策略：保留 7 天双写还是直接切换？',
      card: {
        kind: 'decision',
        title: '确认兼容策略',
        actions: [
          {
            id: 'opt-7d',
            label: '保留 7 天双写',
            tone: 'primary',
            intent: { kind: 'coordinator_prompt', prompt: '按 7 天双写推进', mode: 'send' },
          },
          {
            id: 'opt-direct',
            label: '直接切换',
            intent: { kind: 'coordinator_prompt', prompt: '直接切换', mode: 'send' },
          },
        ],
      },
    };
    const taskDecision: Extract<MessageContent, { type: 'coordinator_message' }> = {
      type: 'coordinator_message',
      id: 'b-task',
      body: 'PR #219 已通过本地与 CI 检查，要现在合并吗？',
      card: {
        kind: 'review_ready',
        title: '合并 PR #219',
        actions: [
          {
            id: 'opt-merge',
            label: '合并 #219',
            tone: 'primary',
            intent: {
              kind: 'client_command',
              command: 'github.pr_merge',
              params: { sessionId: 'child-pr-219' },
            },
          },
        ],
      },
    };

    const rawHistory: SessionHistory[] = [
      makeMessage(
        'turn-standalone',
        'assistant',
        [standaloneQuestion],
        true
      ) as unknown as SessionHistory,
      makeMessage('turn-task', 'assistant', [taskDecision], true) as unknown as SessionHistory,
    ];
    const items = streamItemsFromCoordinatorHistory('coord-s1' as SessionId, rawHistory);
    const superseded = buildSupersededCoordinatorCardKeys({
      items,
      tasksById: new Map(),
      hasPendingLocalUserMessage: false,
    });
    const pending = collectPendingCoordinatorDecisions({
      items,
      supersededCardKeys: superseded,
      tasksById: new Map(),
      translate: (_k, fallback) => fallback,
    });

    expect(pending.map((item) => item.key)).toEqual([
      formatCoordinatorBubbleKey('turn-standalone', 'b-standalone'),
      formatCoordinatorBubbleKey('turn-task', 'b-task'),
    ]);
    expect(pending[0]?.bubbleBody).toContain('在派发子对话前，先确认兼容策略');
    expect(pending[0]?.card.linkedTasks).toEqual([]);

    const resolvedHistory: SessionHistory[] = [
      makeMessage(
        'turn-standalone',
        'assistant',
        [
          {
            ...standaloneQuestion,
            actionResolutions: {
              [COORDINATOR_CUSTOM_FEEDBACK_ACTION_ID]: {
                status: 'executed',
                resolvedAt: 2000,
                summary: '先保留 3 天即可',
              },
            },
          },
        ],
        true
      ) as unknown as SessionHistory,
      makeMessage(
        'turn-task',
        'assistant',
        [
          {
            ...taskDecision,
            actionResolutions: {
              [COORDINATOR_CARD_DISMISSED_ACTION_ID]: {
                status: 'dismissed',
                resolvedAt: 2100,
              },
            },
          },
        ],
        true
      ) as unknown as SessionHistory,
    ];
    const afterItems = streamItemsFromCoordinatorHistory('coord-s1' as SessionId, resolvedHistory);
    expect(
      collectPendingCoordinatorDecisions({
        items: afterItems,
        supersededCardKeys: new Set(),
        tasksById: new Map(),
        translate: (_k, fallback) => fallback,
      })
    ).toEqual([]);
  });

  it('shows instant fallback status before the first coordinator output, switches to explicit status, and avoids end-of-turn or stale-daemon flashes', () => {
    const defaultWorkingLabel = '正在看…';
    const userTurn = wrap(makeMessage('u-1', 'user', [text('帮我看看 PR 状态')], true));

    expect(
      resolveActiveCoordinatorStatus({
        items: [],
        localUserMessagesCount: 1,
        agentActivityLabel: defaultWorkingLabel,
        defaultWorkingLabel,
      })
    ).toEqual({ label: '正在看…', tone: 'primary' });
    expect(
      resolveActiveCoordinatorStatus({
        items: [userTurn],
        agentActivityLabel: defaultWorkingLabel,
        defaultWorkingLabel,
      })
    ).toEqual({ label: '正在看…', tone: 'primary' });

    const thinkingTurn = wrap(
      makeMessage('a-1', 'assistant', [{ type: 'thought', text: 'Planning' }, toolCall()], false)
    );
    expect(
      resolveActiveCoordinatorStatus({
        items: [userTurn, thinkingTurn],
        agentActivityLabel: defaultWorkingLabel,
        defaultWorkingLabel,
      })
    ).toEqual({ label: '正在看…', tone: 'primary' });

    const dispatchingTurn = wrap(
      makeMessage(
        'a-1',
        'assistant',
        [
          { type: 'coordinator_message', id: 'b-open', body: '收到，我去查一下并派发任务。' },
          { type: 'coordinator_status', status: '正在派发子对话…' },
        ],
        false
      )
    );
    const progressSystemRow = wrap(
      makeMessage(
        'sys-progress',
        'system',
        [
          {
            type: 'operation_progress',
            operationId: 'op-1',
            operationKind: 'session_create',
            items: [
              {
                target: { sessionId: 'child-1' as SessionId, userTurnId: 'cu-1' },
                status: 'running',
              },
            ],
          } as unknown as MessageContent,
        ],
        true
      )
    );
    expect(
      resolveActiveCoordinatorStatus({
        items: [userTurn, dispatchingTurn, progressSystemRow],
        agentActivityLabel: defaultWorkingLabel,
        defaultWorkingLabel,
      })
    ).toEqual({ label: '正在派发子对话…', tone: 'primary' });

    const directReplyTurn = wrap(
      makeMessage(
        'a-1',
        'assistant',
        [{ type: 'coordinator_message', id: 'b-ans', body: '目前没有未合并的 PR。' }],
        false
      )
    );
    expect(
      resolveActiveCoordinatorStatus({
        items: [userTurn, directReplyTurn],
        agentActivityLabel: defaultWorkingLabel,
        defaultWorkingLabel,
      })
    ).toBeNull();

    const finishedTurn = wrap(
      makeMessage(
        'a-1',
        'assistant',
        [
          { type: 'coordinator_status', status: '正在派发子对话…' },
          { type: 'coordinator_message', id: 'b-done', body: '已交给天才程序员处理。' },
        ],
        true
      )
    );
    expect(
      resolveActiveCoordinatorStatus({
        items: [userTurn, finishedTurn, progressSystemRow],
        agentActivityLabel: defaultWorkingLabel,
        defaultWorkingLabel,
      })
    ).toBeNull();

    const completionReceiptRow = wrap(
      makeMessage(
        'sys-complete',
        'system',
        [
          {
            type: 'operation_completion',
            deliveryId: 'del-1',
            operationId: 'op-1',
            operationKind: 'session_create',
            completion: {},
          } as unknown as MessageContent,
        ],
        true
      )
    );
    expect(
      resolveActiveCoordinatorStatus({
        items: [userTurn, finishedTurn, progressSystemRow, completionReceiptRow],
        agentActivityLabel: defaultWorkingLabel,
        defaultWorkingLabel,
      })
    ).toEqual({ label: '正在看…', tone: 'primary' });

    expect(
      resolveActiveCoordinatorStatus({
        items: [userTurn, dispatchingTurn],
        agentActivityLabel: null,
        defaultWorkingLabel,
      })
    ).toBeNull();

    expect(
      resolveActiveCoordinatorStatus({
        items: [userTurn, directReplyTurn],
        agentActivityLabel: '等待授权',
        agentActivityTone: 'warning',
        defaultWorkingLabel,
      })
    ).toEqual({ label: '等待授权', tone: 'warning' });
  });

  it('indexes thread reply counts from directory scalars, preserves colon-prefixed root bubbles and causal opening turns, and collects linked child sessions', () => {
    const rootA = 'bubble:assistant:user-open-1:bubble-1';
    const rootB = 'bubble:assistant:user-open-1:bubble-2';
    const rootUser = 'turn:user-open-1';

    const indexRows: TurnIndexRow[] = [
      { id: 'user-open-1', role: 'user', timestamp: '1' } as TurnIndexRow,
      {
        id: 'assistant:user-open-1',
        userTurnId: 'user-open-1',
        role: 'assistant',
        timestamp: '2',
      } as TurnIndexRow,
      {
        id: 'user-reply-a',
        role: 'user',
        timestamp: '3',
        threadRoots: rootA,
      } as TurnIndexRow,
      {
        id: 'sys-progress-a',
        role: 'system',
        timestamp: '4',
        threadRoots: rootA,
      } as TurnIndexRow,
      {
        id: 'assistant:user-reply-a',
        userTurnId: 'user-reply-a',
        role: 'assistant',
        timestamp: '5',
        threadRoots: `${rootA}\n${rootB}`,
      } as TurnIndexRow,
      {
        id: 'user-reply-root-user',
        role: 'user',
        timestamp: '6',
        threadRoots: rootUser,
      } as TurnIndexRow,
    ];

    const directoryIndex = buildCoordinatorThreadDirectoryIndex(indexRows);
    expect(directoryIndex.replyCountByRootId.get(rootA)).toBe(2);
    expect(directoryIndex.replyCountByRootId.get(rootB)).toBe(1);
    expect(directoryIndex.replyCountByRootId.get(rootUser)).toBe(1);
    expect(directoryIndex.turnIdsByRootId.get(rootA)).toEqual([
      'user-open-1',
      'assistant:user-open-1',
      'user-reply-a',
      'sys-progress-a',
      'assistant:user-reply-a',
    ]);
    expect(directoryIndex.turnIdsByRootId.get(rootUser)).toEqual([
      'user-open-1',
      'assistant:user-open-1',
      'user-reply-root-user',
    ]);

    const stream: ChatStreamItem[] = [
      wrap(makeMessage('user-open-1', 'user', [text('Please check Task 1 and Task 2')], true)),
      wrap({
        ...makeMessage(
          'assistant:user-open-1',
          'assistant',
          [
            {
              type: 'coordinator_message',
              id: 'bubble-1',
              body: 'Root A asks about [Task 1](lody://session/child-1)',
              linkedSessionIds: ['child-1' as SessionId],
            },
            {
              type: 'coordinator_message',
              id: 'bubble-2',
              body: 'Root B talks about [Task 2](lody://session/child-2)',
              linkedSessionIds: ['child-2' as SessionId],
            },
          ],
          true
        ),
        userTurnId: 'user-open-1',
      }),
      wrap({
        ...makeMessage('user-reply-a', 'user', [text('Go ahead with 7 days')], true),
        threadRoots: rootA,
        inputConfig: {
          prompt: 'Go ahead with 7 days',
          replyTo: {
            target: {
              kind: 'coordinator_bubble',
              turnId: 'assistant:user-open-1',
              bubbleId: 'bubble-1',
            },
            threadRootId: rootA,
            author: 'coordinator',
            previewText: 'Root A asks',
          },
        },
      }),
      wrap(
        makeMessage(
          'sys-batch',
          'system',
          [
            {
              type: 'operation_completion_batch',
              batchId: 'batch-mixed',
              memberCount: 2,
              deliveryStatus: 'settled',
              members: [
                {
                  type: 'operation_completion',
                  deliveryId: 'd-a',
                  operationId: 'op-a',
                  operationKind: 'session_chat',
                  originThreadId: rootA,
                  completion: {
                    type: 'result',
                    value: {
                      items: [
                        {
                          status: 'succeeded',
                          target: { sessionId: 'child-3' as SessionId, userTurnId: 'u3' },
                          output: { text: 'Done A' },
                        },
                      ],
                    },
                  },
                },
                {
                  type: 'operation_completion',
                  deliveryId: 'd-b',
                  operationId: 'op-b',
                  operationKind: 'session_chat',
                  originThreadId: rootB,
                  completion: {
                    type: 'result',
                    value: {
                      items: [
                        {
                          status: 'succeeded',
                          target: { sessionId: 'child-2' as SessionId, userTurnId: 'u2' },
                          output: { text: 'Done B' },
                        },
                      ],
                    },
                  },
                },
              ],
            } as unknown as MessageContent,
          ],
          true
        )
      ),
      wrap({
        ...makeMessage(
          'assistant:user-reply-a',
          'assistant',
          [
            {
              type: 'coordinator_message',
              id: 'reply-a',
              body: 'Forwarded to Task 1',
              replyTo: {
                target: { kind: 'user_turn', turnId: 'user-reply-a' },
                threadRootId: rootA,
                author: 'user',
              },
            },
            {
              type: 'coordinator_message',
              id: 'reply-b',
              body: 'Task 2 finished',
              replyTo: {
                target: {
                  kind: 'coordinator_bubble',
                  turnId: 'assistant:user-open-1',
                  bubbleId: 'bubble-2',
                },
                threadRootId: rootB,
                author: 'coordinator',
              },
            },
          ],
          true
        ),
        userTurnId: 'user-reply-a',
        threadRoots: `${rootA}\n${rootB}`,
      }),
      wrap({
        ...makeMessage('user-reply-root-user', 'user', [text('Also check Task 3')], true),
        threadRoots: rootUser,
        inputConfig: {
          prompt: 'Also check Task 3',
          replyTo: {
            target: { kind: 'user_turn', turnId: 'user-open-1' },
            threadRootId: rootUser,
            author: 'user',
            previewText: 'Please check Task 1 and Task 2',
          },
        },
      }),
      wrap(makeMessage('unrelated-user', 'user', [text('Something else')], true)),
    ];

    const projectedA = filterThreadStreamItems(stream, rootA);
    expect(projectedA).toHaveLength(5);
    const projectedMessagesA = projectedA.flatMap((item) =>
      item.type === 'message' ? [item.message] : []
    );
    expect(projectedMessagesA.map((m) => m.id)).toEqual([
      'user-open-1',
      'assistant:user-open-1',
      'user-reply-a',
      'sys-batch',
      'assistant:user-reply-a',
    ]);
    expect(projectedMessagesA[1]?.items).toEqual([
      expect.objectContaining({ type: 'coordinator_message', id: 'bubble-1' }),
    ]);
    expect(projectedMessagesA[3]?.items).toEqual([
      expect.objectContaining({
        type: 'operation_completion_batch',
        memberCount: 1,
        members: [expect.objectContaining({ deliveryId: 'd-a' })],
      }),
    ]);
    expect(projectedMessagesA[4]?.items).toEqual([
      expect.objectContaining({ type: 'coordinator_message', id: 'reply-a' }),
    ]);

    expect(collectThreadLinkedSessionIds(projectedMessagesA)).toEqual(['child-1', 'child-3']);

    const projectedUserRoot = filterThreadStreamItems(stream, rootUser).flatMap((item) =>
      item.type === 'message' ? [item.message] : []
    );
    expect(projectedUserRoot.map((m) => m.id)).toEqual([
      'user-open-1',
      'assistant:user-open-1',
      'user-reply-root-user',
    ]);
    expect(projectedUserRoot[1]?.items).toHaveLength(2);
  });

  it('merges agent actions ahead of fallback rules by semantic dedupKey, filters unknown commands, and projects live SessionMeta state', async () => {
    const translate = (_key: string, fallback: string, opts?: Record<string, unknown>) =>
      fallback.replace(/\{\{(\w+)\}\}/gu, (_, name: string) => String(opts?.[name] ?? ''));

    const taskPrReady: ProjectBoardRow = {
      session: {
        id: 'task-pr' as SessionId,
        title: 'Refactor auth',
        isArchived: false,
      } as ProjectBoardRow['session'],
      taskNumber: 1,
      bucket: 'review',
      latestMessageAt: 1000,
      pullRequest: {
        pr: { url: 'https://github.com/LodyAI/lody/pull/42', status: 'open' },
        url: 'https://github.com/LodyAI/lody/pull/42',
        status: 'open',
        repoFullName: 'LodyAI/lody',
        number: 42,
        readiness: 'y',
        state: { m: 'c', s: 's', t: 10 },
      },
    };
    const taskNoPrDirty: ProjectBoardRow = {
      session: {
        id: 'task-nopr' as SessionId,
        title: 'Add metrics',
        isArchived: false,
        repoFullName: 'LodyAI/lody',
        diffStats: { allChange: { add: 24, del: 4, files: 2 } },
      } as ProjectBoardRow['session'],
      taskNumber: 2,
      bucket: 'review',
      latestMessageAt: 1000,
      pullRequest: null,
    };

    const tasksMap = new Map<string, ProjectBoardRow>([
      ['task-pr', taskPrReady],
      ['task-nopr', taskNoPrDirty],
    ]);

    const earlierBubbleEntry: Extract<MessageContent, { type: 'coordinator_message' }> = {
      type: 'coordinator_message',
      id: 'b-earlier',
      body: 'Started [T1](lody://session/task-pr)',
      linkedSessionIds: ['task-pr' as SessionId],
    };
    const latestBubbleEntry: Extract<MessageContent, { type: 'coordinator_message' }> = {
      type: 'coordinator_message',
      id: 'b-latest',
      body: 'Both tasks finished!',
      linkedSessionIds: ['task-pr' as SessionId, 'task-nopr' as SessionId],
      actions: [
        {
          id: 'agent-rebase-merge',
          label: 'Rebase & merge #42',
          tone: 'primary',
          source: 'agent',
          intent: {
            kind: 'client_command',
            command: 'github.pr_merge',
            params: { sessionId: 'task-pr', method: 'rebase' },
          },
        },
        {
          id: 'agent-future-cmd',
          label: 'Future deploy',
          source: 'agent',
          intent: {
            kind: 'client_command',
            command: 'deploy.rocket_ship',
            params: {},
          },
        },
        {
          id: 'agent-e2e',
          label: 'Run E2E suite',
          source: 'agent',
          intent: {
            kind: 'coordinator_prompt',
            prompt: 'Dispatch E2E role now',
            mode: 'send',
          },
        },
      ],
    };

    const items: ChatStreamItem[] = [
      wrap(makeMessage('assistant:u1', 'assistant', [earlierBubbleEntry], true)),
      wrap(makeMessage('assistant:u2', 'assistant', [latestBubbleEntry], true)),
    ];
    const latestByTask = buildLatestCoordinatorBubbleByTaskId(items);

    expect(
      resolveCoordinatorBubbleActions({
        turnId: 'assistant:u1',
        entry: earlierBubbleEntry,
        tasksById: tasksMap,
        latestBubbleByTaskId: latestByTask,
        translate,
      })
    ).toEqual([]);

    const resolvedInitial = resolveCoordinatorBubbleActions({
      turnId: 'assistant:u2',
      entry: latestBubbleEntry,
      tasksById: tasksMap,
      latestBubbleByTaskId: latestByTask,
      translate,
      maxActions: 6,
    });
    expect(
      resolvedInitial.map((a) => ({ id: a.spec.id, label: a.displayLabel, state: a.liveState }))
    ).toEqual([
      { id: 'agent-rebase-merge', label: 'Rebase & merge #42', state: 'ready' },
      { id: 'agent-e2e', label: 'Run E2E suite', state: 'ready' },
      { id: 'rule:pr-open:task-pr', label: 'View #42', state: 'ready' },
      { id: 'rule:pr-create:task-nopr', label: 'Create PR (T2)', state: 'ready' },
      { id: 'rule:task-accept:task-pr', label: 'Accept T1', state: 'ready' },
      { id: 'rule:task-accept:task-nopr', label: 'Accept T2', state: 'ready' },
    ]);

    const tasksAfterLiveWorldChanges = new Map<string, ProjectBoardRow>([
      [
        'task-pr',
        {
          ...taskPrReady,
          bucket: 'accepted',
          session: { ...taskPrReady.session, isArchived: true },
          pullRequest: { ...taskPrReady.pullRequest!, status: 'merged' },
        },
      ],
      [
        'task-nopr',
        {
          ...taskNoPrDirty,
          pullRequest: {
            pr: { url: 'https://github.com/LodyAI/lody/pull/43', status: 'open' },
            url: 'https://github.com/LodyAI/lody/pull/43',
            status: 'open',
            repoFullName: 'LodyAI/lody',
            number: 43,
            readiness: null,
            state: null,
          },
        },
      ],
    ]);

    const resolvedAfterWorldUpdate = resolveCoordinatorBubbleActions({
      turnId: 'assistant:u2',
      entry: {
        ...latestBubbleEntry,
        actionResolutions: {
          'agent-e2e': { status: 'executed', resolvedAt: 2000 },
        },
      },
      tasksById: tasksAfterLiveWorldChanges,
      latestBubbleByTaskId: latestByTask,
      translate,
      maxActions: 6,
    });
    expect(resolvedAfterWorldUpdate.slice(0, 2)).toEqual([
      expect.objectContaining({
        spec: expect.objectContaining({ id: 'agent-rebase-merge' }),
        liveState: 'completed',
        displayLabel: '#42 merged',
      }),
      expect.objectContaining({
        spec: expect.objectContaining({ id: 'agent-e2e' }),
        liveState: 'completed',
        displayLabel: 'Run E2E suite',
      }),
    ]);

    const registry = createCoordinatorActionCommandRegistry();
    const calls: string[] = [];
    registry.register('preview.open_sim', async (params) => {
      calls.push(String(params?.device ?? 'ios'));
      return { persistResolution: true, summary: 'Opened simulator' };
    });
    expect(registry.has('preview.open_sim')).toBe(true);
    const execRes = await registry.execute(
      'preview.open_sim',
      { device: 'pixel-9' },
      {
        coordinatorSessionId: 'coord-1' as SessionId,
        turnId: 'assistant:u2',
        bubbleId: 'b-latest',
        bubbleBody: 'Done',
        action: latestBubbleEntry.actions![0]!,
        tasks: tasksMap,
      }
    );
    expect(calls).toEqual(['pixel-9']);
    expect(execRes).toEqual({ persistResolution: true, summary: 'Opened simulator' });

    const bubblePlusCardEntry: Extract<MessageContent, { type: 'coordinator_message' }> = {
      type: 'coordinator_message',
      id: 'b-with-card',
      body: '两边都定位到了同一个 iOS 配置缓存缺陷。',
      linkedSessionIds: ['task-pr' as SessionId, 'task-nopr' as SessionId],
      card: {
        kind: 'next_step',
        title: '下一步建议：修复 iOS 配置重新加载逻辑',
        summary: '机器同步完成后重新触发配置刷新即可彻底解决。',
        actions: [
          {
            id: 'card-fix-pr',
            label: '让天才程序员修复并开 PR',
            description: '复用排查上下文修改代码并提交 PR。',
            tone: 'primary',
            source: 'agent',
            intent: {
              kind: 'session_dispatch',
              sessionId: 'task-nopr' as SessionId,
              prompt: '修复并创建 PR',
              mode: 'send',
            },
          },
          {
            id: 'card-merge-42',
            label: '合并 #42',
            source: 'agent',
            intent: {
              kind: 'client_command',
              command: 'github.pr_merge',
              params: { sessionId: 'task-pr' },
            },
          },
        ],
      },
    };

    const cardOnlyEntry: Extract<MessageContent, { type: 'coordinator_message' }> = {
      type: 'coordinator_message',
      id: 'b-card-only',
      body: '',
      card: {
        kind: 'decision',
        title: '确认兼容窗口',
        actions: [
          {
            id: 'opt-7d',
            label: '保留 7 天',
            intent: { kind: 'coordinator_prompt', prompt: '保留 7 天', mode: 'send' },
          },
        ],
      },
    };

    const plainBubbleEntry: Extract<MessageContent, { type: 'coordinator_message' }> = {
      type: 'coordinator_message',
      id: 'b-plain',
      body: '收到，马上安排。',
    };

    const turnA = wrap(
      makeMessage(
        'assistant:card-turn',
        'assistant',
        [plainBubbleEntry, bubblePlusCardEntry, cardOnlyEntry],
        true
      )
    );
    const rowsA = buildChatVirtualRows({
      items: [turnA],
      lastAssistantMessageId: 'assistant:card-turn',
      expansionVersion: 0,
      coordinatorBubbles: true,
    });
    expect(rowsA.map((r) => r.key)).toEqual([
      'assistant:assistant:card-turn:bubble:b-plain',
      'assistant:assistant:card-turn:bubble:b-with-card',
      'assistant:assistant:card-turn:card:b-with-card',
      'assistant:assistant:card-turn:card:b-card-only',
    ]);

    expect(
      resolveCoordinatorProactiveCard({
        entry: plainBubbleEntry,
        tasksById: tasksMap,
        translate,
      })
    ).toBeNull();

    const resolvedCardInitial = resolveCoordinatorProactiveCard({
      entry: bubblePlusCardEntry,
      tasksById: tasksMap,
      translate,
    });
    expect(resolvedCardInitial).toMatchObject({
      kind: 'next_step',
      title: '下一步建议：修复 iOS 配置重新加载逻辑',
      linkedTasks: [taskPrReady, taskNoPrDirty],
      chosenAction: undefined,
      actions: [
        expect.objectContaining({ liveState: 'ready', displayLabel: '让天才程序员修复并开 PR' }),
        expect.objectContaining({ liveState: 'ready', displayLabel: '合并 #42' }),
      ],
    });

    const chosenRunningCard = resolveCoordinatorProactiveCard({
      entry: {
        ...bubblePlusCardEntry,
        actionResolutions: {
          'card-fix-pr': { status: 'executed', resolvedAt: 3000 },
        },
      },
      tasksById: new Map<string, ProjectBoardRow>([
        ['task-pr', taskPrReady],
        ['task-nopr', { ...taskNoPrDirty, bucket: 'working' }],
      ]),
      translate,
    });
    expect(chosenRunningCard?.chosenAction).toMatchObject({
      liveState: 'running',
      wasChosen: true,
      statusBadgeLabel: 'In progress',
      spec: expect.objectContaining({
        id: 'card-fix-pr',
        label: '让天才程序员修复并开 PR',
      }),
    });

    const updatedCardEntry: Extract<MessageContent, { type: 'coordinator_message' }> = {
      ...bubblePlusCardEntry,
      actionResolutions: {
        [COORDINATOR_CUSTOM_FEEDBACK_ACTION_ID]: {
          status: 'executed',
          resolvedAt: 5000,
          summary: '让天才程序员修复并直接合并',
        },
      },
    };
    const resolvedCardAfterFeedback = resolveCoordinatorProactiveCard({
      entry: updatedCardEntry,
      tasksById: tasksAfterLiveWorldChanges,
      translate,
    });
    expect(resolvedCardAfterFeedback).toMatchObject({
      customFeedbackSummary: '让天才程序员修复并直接合并',
      actions: [
        expect.objectContaining({ liveState: 'completed', displayLabel: '#43 created' }),
        expect.objectContaining({ liveState: 'completed', displayLabel: '#42 merged' }),
      ],
    });

    const turnB = wrap(
      makeMessage(
        'assistant:card-turn',
        'assistant',
        [plainBubbleEntry, updatedCardEntry, cardOnlyEntry],
        true
      )
    );
    const rowsB = buildChatVirtualRows({
      items: [turnB],
      lastAssistantMessageId: 'assistant:card-turn',
      expansionVersion: 0,
      coordinatorBubbles: true,
    });
    const cardRowA = rowsA[2] as AssistantChatVirtualRow;
    const cardRowB = rowsB[2] as AssistantChatVirtualRow;
    expect(areAssistantChatVirtualRowsEqual({ ...cardRowB, item: cardRowA.item }, cardRowA)).toBe(
      false
    );

    const streamWithFollowupUser: ChatStreamItem[] = [
      turnA,
      wrap(
        makeMessage(
          'user-followup-1',
          'user',
          [{ type: 'text', text: '兼容窗口改成保留 14 天吧' }],
          true
        )
      ),
    ];
    const supersededKeys = buildSupersededCoordinatorCardKeys({
      items: streamWithFollowupUser,
      tasksById: tasksMap,
    });
    expect(
      supersededKeys.has(formatCoordinatorBubbleKey('assistant:card-turn', 'b-card-only'))
    ).toBe(true);
    expect(
      supersededKeys.has(formatCoordinatorBubbleKey('assistant:card-turn', 'b-with-card'))
    ).toBe(false);

    const dismissedCardResolved = resolveCoordinatorProactiveCard({
      entry: {
        type: 'coordinator_message',
        id: 'b-dismissed',
        body: '可创建 PR 或安排审查',
        card: {
          title: '下一步建议',
          actions: [
            {
              id: 'act-1',
              label: '创建 PR',
              intent: { kind: 'coordinator_prompt', prompt: '创建 PR', mode: 'send' },
            },
          ],
        },
        actionResolutions: {
          [COORDINATOR_CARD_DISMISSED_ACTION_ID]: {
            status: 'dismissed',
            resolvedAt: 1000,
          },
        },
      },
      tasksById: tasksMap,
      translate: (_key, fallback) => fallback,
    });
    expect(dismissedCardResolved?.isDismissed).toBe(true);

    const implSession = {
      id: 'wi-impl' as SessionId,
      title: 'Implement submodule PR',
      isArchived: false,
      latestUserMsgId: 'u-impl-1',
    } as ProjectBoardRow['session'];
    const reviewSession = {
      id: 'wi-review' as SessionId,
      title: 'Review main repo PR',
      isArchived: false,
      latestUserMsgId: 'u-rev-1',
    } as ProjectBoardRow['session'];
    const prSubmodule = {
      pr: { url: 'https://github.com/LodyAI/acp-pi/pull/18', status: 'open' as const },
      url: 'https://github.com/LodyAI/acp-pi/pull/18',
      status: 'open' as const,
      repoFullName: 'LodyAI/acp-pi',
      number: 18,
      readiness: 'y' as const,
      state: { m: 'c' as const, s: 's' as const, t: 10 },
    };
    const prMainRepo = {
      pr: { url: 'https://github.com/LodyAI/lody/pull/99', status: 'draft' as const },
      url: 'https://github.com/LodyAI/lody/pull/99',
      status: 'draft' as const,
      repoFullName: 'LodyAI/lody',
      number: 99,
      readiness: null,
      state: null,
    };
    const groupedRow: ProjectBoardRow = {
      workItemId: 'wi-impl',
      workItemTitle: 'Cross-repo ACP upgrade',
      collaborationMode: 'delegated',
      externalRefs: [],
      session: implSession,
      members: [
        {
          session: implSession,
          role: 'implement',
          bucket: 'review',
          latestMessageAt: 2000,
          hasUnreadActivity: false,
          pullRequest: prSubmodule,
          pullRequests: [prSubmodule],
        },
        {
          session: reviewSession,
          role: 'review',
          bucket: 'review',
          latestMessageAt: 2100,
          hasUnreadActivity: false,
          pullRequest: prMainRepo,
          pullRequests: [prMainRepo],
        },
      ],
      taskNumber: 4,
      bucket: 'review',
      latestMessageAt: 2100,
      pullRequest: prSubmodule,
      pullRequests: [prSubmodule, prMainRepo],
    };
    const groupedTasks = new Map<string, ProjectBoardRow>([
      ['wi-impl', groupedRow],
      ['wi-review', groupedRow],
    ]);

    const multiMemberCardEntry: Extract<MessageContent, { type: 'coordinator_message' }> = {
      type: 'coordinator_message',
      id: 'b-grouped-card',
      body: '子模块与主仓 PR 都准备好了。',
      linkedSessionIds: ['wi-impl' as SessionId, 'wi-review' as SessionId],
      card: {
        kind: 'next_step',
        title: '推进跨仓 PR',
        workItemId: 'wi-impl',
        snapshotTurnBySession: {
          'wi-impl': 'u-impl-1',
          'wi-review': 'u-rev-1',
        },
        actions: [
          {
            id: 'merge-sub',
            label: '先合并 acp-pi #18',
            source: 'agent',
            intent: {
              kind: 'client_command',
              command: 'github.pr_merge',
              params: { sessionId: 'wi-impl', prUrl: prSubmodule.url },
            },
          },
        ],
      },
      createdAt: 2200,
    };

    const groupedResolvedCard = resolveCoordinatorProactiveCard({
      entry: multiMemberCardEntry,
      tasksById: groupedTasks,
      translate,
    });
    expect(groupedResolvedCard?.linkedTasks).toHaveLength(1);
    expect(groupedResolvedCard?.linkedTasks[0]?.workItemId).toBe('wi-impl');

    const multiPrBubble: Extract<MessageContent, { type: 'coordinator_message' }> = {
      type: 'coordinator_message',
      id: 'b-multi-pr-rules',
      body: '请查看跨仓进展 [T4](lody://session/wi-impl)',
      linkedSessionIds: ['wi-impl' as SessionId],
    };
    const multiPrStream = [
      wrap(makeMessage('assistant:multi-pr', 'assistant', [multiPrBubble], true)),
    ];
    const multiPrActions = resolveCoordinatorBubbleActions({
      turnId: 'assistant:multi-pr',
      entry: multiPrBubble,
      tasksById: groupedTasks,
      latestBubbleByTaskId: buildLatestCoordinatorBubbleByTaskId(multiPrStream),
      translate,
      maxActions: 6,
    });
    expect(multiPrActions.map((a) => ({ label: a.displayLabel, intent: a.spec.intent }))).toEqual([
      {
        label: 'Merge acp-pi #18',
        intent: {
          kind: 'client_command',
          command: 'github.pr_merge',
          params: { sessionId: 'wi-impl', prUrl: prSubmodule.url, method: 'squash' },
        },
      },
      {
        label: 'View acp-pi #18',
        intent: {
          kind: 'client_command',
          command: 'panel.open',
          params: { target: 'pr', sessionId: 'wi-impl', url: prSubmodule.url },
        },
      },
      {
        label: 'Mark lody #99 ready',
        intent: {
          kind: 'client_command',
          command: 'github.pr_ready',
          params: { sessionId: 'wi-review', prUrl: prMainRepo.url },
        },
      },
      {
        label: 'View lody #99',
        intent: {
          kind: 'client_command',
          command: 'panel.open',
          params: { target: 'pr', sessionId: 'wi-review', url: prMainRepo.url },
        },
      },
      {
        label: 'Accept T4',
        intent: {
          kind: 'client_command',
          command: 'task.accept',
          params: { sessionId: 'wi-impl', sessionIds: ['wi-impl', 'wi-review'] },
        },
      },
    ]);

    const groupedCardStream = [
      wrap(makeMessage('assistant:grouped-card-turn', 'assistant', [multiMemberCardEntry], true)),
    ];
    const groupedCardKey = formatCoordinatorBubbleKey(
      'assistant:grouped-card-turn',
      'b-grouped-card'
    );
    expect(
      buildSupersededCoordinatorCardKeys({
        items: groupedCardStream,
        tasksById: groupedTasks,
      }).has(groupedCardKey)
    ).toBe(false);

    const advancedReviewSession = {
      ...reviewSession,
      latestUserMsgId: 'u-rev-direct-2',
    };
    const groupedRowAfterDirectChildChat: ProjectBoardRow = {
      ...groupedRow,
      members: [
        groupedRow.members[0]!,
        { ...groupedRow.members[1]!, session: advancedReviewSession },
      ],
    };
    const groupedTasksAfterChildChat = new Map<string, ProjectBoardRow>([
      ['wi-impl', groupedRowAfterDirectChildChat],
      ['wi-review', groupedRowAfterDirectChildChat],
    ]);
    expect(
      buildSupersededCoordinatorCardKeys({
        items: groupedCardStream,
        tasksById: groupedTasksAfterChildChat,
      }).has(groupedCardKey)
    ).toBe(true);

    const handoffCardEntry: Extract<MessageContent, { type: 'coordinator_message' }> = {
      type: 'coordinator_message',
      id: 'b-handoff-card',
      body: '已为原型设计会话注入上下文，建议直接在右侧与它迭代布局细节。',
      linkedSessionIds: ['wi-impl' as SessionId],
      card: {
        kind: 'handoff',
        title: '切换到右侧直连共创',
        summary: '高频 UI 细节微调无需经协调者中转，点击即可在右侧面板直接沟通。',
        actions: [
          {
            id: 'open-direct',
            label: '在右侧面板直接沟通',
            tone: 'primary',
            source: 'agent',
            intent: {
              kind: 'client_command',
              command: 'panel.open',
              params: { target: 'session', sessionId: 'wi-impl', handoff: true },
            },
          },
        ],
      },
      actionResolutions: {
        'open-direct': {
          status: 'executed',
          resolvedAt: 3000,
          summary: 'Opened in side panel',
        },
      },
    };
    const resolvedHandoffCard = resolveCoordinatorProactiveCard({
      entry: handoffCardEntry,
      tasksById: groupedTasks,
      translate,
    });
    expect(resolvedHandoffCard).toMatchObject({
      kind: 'handoff',
      title: '切换到右侧直连共创',
      chosenAction: {
        liveState: 'completed',
        wasChosen: true,
        displayLabel: 'Opened in side panel',
      },
    });
  });

  it('selects coordinator avatar moods from message content and restricts Lottie playback to one-shot live arrivals', () => {
    expect(
      inferCoordinatorBubbleMood({
        body: '我会安排排查 iOS 对话页为什么有时只显示 ACP 图标，也请审查员独立看一遍。',
      })
    ).toBe('thinking');
    expect(
      inferCoordinatorBubbleMood({
        body: 'Composer 单闪电与双闪电已可预览，回归测试通过。',
      })
    ).toBe('happy');
    expect(
      inferCoordinatorBubbleMood({
        body: '这里有两个分支命名不一致，不确定你希望保留哪一个？',
      })
    ).toBe('confused');
    expect(
      inferCoordinatorBubbleMood({
        body: '抱歉，构建失败且单测未通过，暂时无法合并。',
      })
    ).toBe('sad');
    expect(
      inferCoordinatorBubbleMood({
        body: '检测到密钥泄露风险，严禁直接推送到公开仓库！',
      })
    ).toBe('angry');

    resetCoordinatorAvatarPlaybackForTest();
    const mountAt = 100_000;
    const scopeKey = 'coord-session-1:main';
    const historicalTurn = makeMessage(
      'assistant:hist-1',
      'assistant',
      [
        {
          type: 'coordinator_message',
          id: 'hist-bubble',
          body: '历史已完成消息',
          createdAt: mountAt - 60_000,
        },
      ],
      true
    );

    seedCoordinatorAvatarStreamSnapshot(scopeKey, [historicalTurn], true, mountAt);
    expect(
      claimCoordinatorBubbleAvatarPlayback(
        scopeKey,
        'assistant:hist-1:hist-bubble',
        mountAt - 60_000,
        mountAt
      )
    ).toBe(false);

    expect(
      claimCoordinatorBubbleAvatarPlayback(
        scopeKey,
        'assistant:older-page:old-bubble',
        mountAt - 30_000,
        mountAt + 5_000
      )
    ).toBe(false);

    expect(
      claimCoordinatorBubbleAvatarPlayback(
        scopeKey,
        'assistant:live-1:new-bubble',
        mountAt + 3_000,
        mountAt + 3_050
      )
    ).toBe(true);
    expect(
      claimCoordinatorBubbleAvatarPlayback(
        scopeKey,
        'assistant:live-1:new-bubble',
        mountAt + 3_000,
        mountAt + 4_000
      )
    ).toBe(false);
  });
});

describe('Sticky work-group summary resolution', () => {
  const layoutGeometry = (heights: number[]) => {
    const offsets: number[] = [];
    let cursor = 0;
    for (const height of heights) {
      offsets.push(cursor);
      cursor += height;
    }
    return {
      getItemOffset: (index: number) => offsets[index] ?? cursor,
      getItemSize: (index: number) => heights[index] ?? 0,
    };
  };

  it('omits collapsed groups and bounds expanded worked groups before final answer prose', () => {
    const id = 'sticky-finished';
    const message = makeMessage(
      id,
      'assistant',
      [
        { type: 'thought', text: 'Inspecting files.' } as MessageContent,
        toolCall(),
        {
          type: 'text',
          text: 'Intermediate commentary',
          messagePhase: 'commentary',
        } as MessageContent,
        toolCall(),
        { type: 'text', text: 'Final answer body', messagePhase: 'final_answer' } as MessageContent,
        {
          type: 'subagent_task',
          taskId: 'sub-1',
          description: 'Done task',
          status: 'completed',
        } as unknown as MessageContent,
      ],
      true
    );
    const items = [wrap(message)];

    // Default finished turn is collapsed: zero sticky work groups.
    const collapsedRows = buildChatVirtualRows({
      items,
      lastAssistantMessageId: id,
      expansionVersion: 0,
    });
    expect(collectStickyWorkGroups(collapsedRows)).toEqual([]);

    // Expanding the worked group includes work rows only and stops before the final answer
    // (even though a finished subagent_tasks row trails after the final answer).
    const expandedRows = buildChatVirtualRows({
      items,
      lastAssistantMessageId: id,
      expansionVersion: 1,
      selectionLayouts: new Map([
        [
          id,
          {
            finished: true,
            activeSearchBlockId: null,
            expandState: {
              expandedWorkedGroups: { [`segment:${id}:0`]: true },
              expandedGroups: {},
              expandedByIndex: {},
              planOpen: false,
            },
          },
        ],
      ]),
    });
    const groups = collectStickyWorkGroups(expandedRows);
    expect(groups).toHaveLength(1);
    const worked = groups[0]!;
    expect(worked.depth).toBe(0);
    expect(worked.parentHeaderRowIndex).toBeNull();
    const finalAnswerRowIndex = expandedRows.findIndex(
      (row) =>
        row.type === 'assistant' && row.content.kind === 'content' && row.isWorkedDetail !== true
    );
    expect(finalAnswerRowIndex).toBeGreaterThan(worked.lastBodyRowIndex);
  });

  it('tracks nested expanded activity groups, push-up handover, exit, and collapse screenY', () => {
    const id = 'sticky-nested';
    const message = makeMessage(
      id,
      'assistant',
      [
        { type: 'text', text: 'Commentary 1', messagePhase: 'commentary' } as MessageContent,
        toolCall(),
        toolCall(),
        { type: 'text', text: 'Commentary 2', messagePhase: 'commentary' } as MessageContent,
        { type: 'text', text: 'Final answer', messagePhase: 'final_answer' } as MessageContent,
      ],
      false
    );
    const items = [wrap(message)];
    const initialRows = buildChatVirtualRows({
      items,
      lastAssistantMessageId: id,
      expansionVersion: 0,
    });
    const activityRow = initialRows.find(
      (row) => row.type === 'assistant' && row.content.kind === 'activity_group_header'
    );
    expect(activityRow).toBeDefined();
    const activityBlockKey =
      activityRow?.type === 'assistant' && activityRow.content.kind === 'activity_group_header'
        ? activityRow.content.block.key
        : '';

    const rows = buildChatVirtualRows({
      items,
      lastAssistantMessageId: id,
      expansionVersion: 1,
      selectionLayouts: new Map([
        [
          id,
          {
            finished: false,
            activeSearchBlockId: null,
            expandState: {
              expandedWorkedGroups: { [`segment:${id}:0`]: true },
              expandedGroups: { [activityBlockKey]: true },
              expandedByIndex: {},
              planOpen: false,
            },
          },
        ],
      ]),
    });

    const groups = collectStickyWorkGroups(rows);
    expect(groups).toHaveLength(2);
    const [workedGroup, activityGroup] = groups as [
      (typeof groups)[number],
      (typeof groups)[number],
    ];
    expect(workedGroup.depth).toBe(0);
    expect(activityGroup.depth).toBe(1);
    expect(activityGroup.parentHeaderRowIndex).toBe(workedGroup.headerRowIndex);

    // Row heights: workedHeader(32), commentary1(168), activityHeader(32), tool1(200), tool2(200), commentary2(200), finalAnswer(300), footer(40)
    const heights = rows.map((row) => {
      if (row.type !== 'assistant') return 40;
      if (
        row.content.kind === 'worked_group_header' ||
        row.content.kind === 'activity_group_header'
      )
        return 32;
      if (row.content.kind === 'activity_detail') return 200;
      if (row.content.kind === 'footer') return 40;
      return row.isWorkedDetail ? 168 : 300;
    });
    const geom = layoutGeometry(heights);
    const contentOffset = 24;
    const stickyBarHeight = 36;
    const at = (scrollOffset: number, topInsetPx = 0) =>
      resolveActiveStickyWorkGroup({
        groups,
        leadingRowCount: 0,
        scrollOffset,
        contentOffset,
        topInsetPx,
        stickyBarHeight,
        ...geom,
      });

    // At rest (scrollOffset <= contentOffset): nothing sticks.
    expect(at(0)).toBeNull();
    expect(at(24)).toBeNull();

    // Scrolled past workedGroup header (top=0), before activityGroup header (top=200): workedGroup sticks.
    expect(at(24 + 50)).toEqual({ group: workedGroup, pushOffsetPx: 0 });

    // Approaching nested activityGroup header (top=200): workedGroup pushes upward smoothly.
    expect(at(24 + 180)).toEqual({ group: workedGroup, pushOffsetPx: -16 });

    // Scrolled past nested activityGroup header (top=200): nested activityGroup takes over.
    expect(at(24 + 300)).toEqual({ group: activityGroup, pushOffsetPx: 0 });

    // Approaching end of activityGroup (bottom=200+32+400=632): pushes up before returning to outer workedGroup.
    expect(at(24 + 612)).toEqual({ group: activityGroup, pushOffsetPx: -16 });

    // Inside commentary 2 (632..800), still within workedGroup: outer workedGroup resumes.
    expect(at(24 + 660)).toEqual({ group: workedGroup, pushOffsetPx: 0 });

    // Approaching final answer (workedGroup bottom=800): workedGroup pushes out before final answer.
    expect(at(24 + 780)).toEqual({ group: workedGroup, pushOffsetPx: -16 });

    // In final answer (>= 800): nothing sticks, prose is unobstructed.
    expect(at(24 + 800)).toBeNull();
    expect(at(24 + 920)).toBeNull();

    // Top inset (e.g. mobile frosted header of 48px, contentOffset = 72) shifts activation cleanly.
    expect(
      resolveActiveStickyWorkGroup({
        groups,
        leadingRowCount: 0,
        scrollOffset: 24,
        contentOffset: 72,
        topInsetPx: 48,
        stickyBarHeight,
        ...geom,
      })
    ).toBeNull();
    expect(
      resolveActiveStickyWorkGroup({
        groups,
        leadingRowCount: 0,
        scrollOffset: 24 + 50,
        contentOffset: 72,
        topInsetPx: 48,
        stickyBarHeight,
        ...geom,
      })
    ).toEqual({ group: workedGroup, pushOffsetPx: 0 });

    // Collapse target screenY: top-level lands at topInsetPx; nested lands below parent sticky bar.
    expect(
      resolveStickyCollapseTargetScreenY({
        group: workedGroup,
        leadingRowCount: 0,
        topInsetPx: 0,
        stickyBarHeight,
        getItemOffset: geom.getItemOffset,
      })
    ).toBe(0);
    expect(
      resolveStickyCollapseTargetScreenY({
        group: activityGroup,
        leadingRowCount: 0,
        topInsetPx: 0,
        stickyBarHeight,
        getItemOffset: geom.getItemOffset,
      })
    ).toBe(36);
  });

  it('folds consecutive read Bot messages into collapsible groups, opens on expand or search, and toggles back to unread', () => {
    const turn1 = wrap(
      makeMessage(
        'bot-turn-1',
        'assistant',
        [
          {
            type: 'coordinator_message',
            id: 'b1',
            body: '第一条处理完的同步消息',
            card: {
              kind: 'decision',
              title: '旧决策卡',
              summary: '应该和第一条气泡一起折叠',
            },
          },
          {
            type: 'coordinator_message',
            id: 'b2',
            body: '第二条处理完的同步消息',
          },
        ],
        true
      )
    );
    const turn2 = wrap(
      makeMessage(
        'bot-turn-2',
        'assistant',
        [
          {
            type: 'coordinator_message',
            id: 'b3',
            body: '跨回合的第三条已读消息',
          },
          {
            type: 'coordinator_message',
            id: 'b4',
            body: '仍然需要关注的未读消息',
          },
        ],
        true
      )
    );
    const userMsg = wrap(makeMessage('user-turn-3', 'user', [text('收到')], true));
    const turn4 = wrap(
      makeMessage(
        'bot-turn-4',
        'assistant',
        [{ type: 'coordinator_message', id: 'b5', body: '用户回复之后的另一条已读消息' }],
        true
      )
    );

    const items = [turn1, turn2, userMsg, turn4];
    const k1 = formatCoordinatorBubbleKey('bot-turn-1', 'b1');
    const k2 = formatCoordinatorBubbleKey('bot-turn-1', 'b2');
    const k3 = formatCoordinatorBubbleKey('bot-turn-2', 'b3');
    const k5 = formatCoordinatorBubbleKey('bot-turn-4', 'b5');

    const readKeys = new Set([k1, k2, k3, k5]);
    const collapsed = buildChatVirtualRows({
      items,
      lastAssistantMessageId: 'bot-turn-4',
      expansionVersion: 0,
      coordinatorBubbles: true,
      readCoordinatorBubbleKeys: readKeys,
    });

    expect(
      collapsed.map((row) =>
        row.type === 'assistant'
          ? row.content.kind === 'coordinator_read_group_header'
            ? `group:${row.content.count}:${row.content.expanded ? 'open' : 'closed'}`
            : row.content.kind === 'coordinator_bubble'
              ? `bubble:${row.content.entry.id}:start=${row.content.isRunStart}:read=${Boolean(row.content.isRead)}`
              : row.content.kind
          : row.type
      )
    ).toEqual(['group:3:closed', 'bubble:b4:start=true:read=false', 'standard', 'group:1:closed']);

    const expandedKeys = toggleCoordinatorReadGroupExpanded(new Set(), [k1, k2, k3], true);
    const expanded = buildChatVirtualRows({
      items,
      lastAssistantMessageId: 'bot-turn-4',
      expansionVersion: 0,
      coordinatorBubbles: true,
      readCoordinatorBubbleKeys: readKeys,
      expandedReadCoordinatorBubbleKeys: expandedKeys,
    });

    expect(
      expanded.map((row) =>
        row.type === 'assistant'
          ? row.content.kind === 'coordinator_read_group_header'
            ? `group:${row.content.count}:${row.content.expanded ? 'open' : 'closed'}`
            : row.content.kind === 'coordinator_bubble'
              ? `bubble:${row.content.entry.id}:start=${row.content.isRunStart}:read=${Boolean(row.content.isRead)}`
              : row.content.kind
          : row.type
      )
    ).toEqual([
      'group:3:open',
      'bubble:b1:start=true:read=true',
      'coordinator_card',
      'bubble:b2:start=false:read=true',
      'bubble:b3:start=true:read=true',
      'bubble:b4:start=true:read=false',
      'standard',
      'group:1:closed',
    ]);

    const afterUnreadMiddle = buildChatVirtualRows({
      items,
      lastAssistantMessageId: 'bot-turn-4',
      expansionVersion: 0,
      coordinatorBubbles: true,
      readCoordinatorBubbleKeys: new Set([k1, k3, k5]),
      expandedReadCoordinatorBubbleKeys: new Set([k1, k3]),
    });

    expect(
      afterUnreadMiddle.map((row) =>
        row.type === 'assistant'
          ? row.content.kind === 'coordinator_read_group_header'
            ? `group:${row.content.count}:${row.content.expanded ? 'open' : 'closed'}`
            : row.content.kind === 'coordinator_bubble'
              ? `bubble:${row.content.entry.id}:read=${Boolean(row.content.isRead)}`
              : row.content.kind
          : row.type
      )
    ).toEqual([
      'group:1:open',
      'bubble:b1:read=true',
      'coordinator_card',
      'bubble:b2:read=false',
      'group:1:open',
      'bubble:b3:read=true',
      'bubble:b4:read=false',
      'standard',
      'group:1:closed',
    ]);

    const openedBySearch = buildChatVirtualRows({
      items,
      lastAssistantMessageId: 'bot-turn-4',
      expansionVersion: 0,
      coordinatorBubbles: true,
      readCoordinatorBubbleKeys: readKeys,
      activeSearchBlockId: getCoordinatorMessageSearchBlockId('bot-turn-1', 1),
    });
    expect(
      openedBySearch[0]?.type === 'assistant' &&
        openedBySearch[0].content.kind === 'coordinator_read_group_header' &&
        openedBySearch[0].content.expanded
    ).toBe(true);

    const collapsedHeader = collapsed[0] as AssistantChatVirtualRow;
    const expandedHeader = expanded[0] as AssistantChatVirtualRow;
    expect(areAssistantChatVirtualRowsEqual(collapsedHeader, expandedHeader)).toBe(false);

    resetCoordinatorReadBubblesCacheForTest();
    expect(readCoordinatorReadBubbleKeys('bot-session-1').size).toBe(0);
    expect(toggleCoordinatorReadBubbleKey('bot-session-1', k1)).toBe(true);
    expect(readCoordinatorReadBubbleKeys('bot-session-1').has(k1)).toBe(true);
    expect(toggleCoordinatorReadBubbleKey('bot-session-1', k1)).toBe(false);
    expect(readCoordinatorReadBubbleKeys('bot-session-1').has(k1)).toBe(false);
  });
});
