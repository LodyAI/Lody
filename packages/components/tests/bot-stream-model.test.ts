import { describe, expect, it } from 'vitest';
import {
  buildAgentMessageAuthor,
  buildExternalMessageAuthor,
  buildHumanMessageAuthor,
  type MessageContent,
  type SessionHistory,
  type SessionHistoryParsed,
  type SessionId,
} from '@lody/shared';
import { isMessageContent } from '../src/components/ai-gui/message-content-guards';
import type { ChatStreamItem } from '../src/components/ai-gui/view';
import {
  buildSupersededBotCardKeys,
  formatBotBubbleKey,
} from '../src/components/bot/bot-action-engine';
import {
  buildRefDisplayLabels,
  parseBotMessageRefSegments,
} from '../src/components/bot/bot-message-refs';
import { toggleBotReadGroupExpanded } from '../src/components/bot/bot-read-bubbles';
import {
  buildBotUserReactionsByTurnId,
  buildBotVirtualRows,
  findLatestOpenBotQuestion,
  latestBotMessagePreview,
  resolveActiveBotStatus,
  type BotVirtualRow,
} from '../src/components/bot/bot-stream-model';
import {
  buildBotThreadDirectoryIndex,
  collectThreadLinkedSessionIds,
  filterThreadStreamItems,
} from '../src/components/bot/bot-thread-model';
import type { TurnIndexRow } from '../src/lib/conversation-view';
import {
  extractSessionSearchBlocks,
  getBotMessageSearchBlockId,
  getMessageItemPrefix,
} from '../src/lib/session-chat-search';

type BotBubbleItem = Extract<MessageContent, { type: 'bot_message' }>;

const text = (value: string): MessageContent => ({ type: 'text', text: value });
const toolCall = (): MessageContent =>
  ({ type: 'tool_call', toolCallId: 'tc-1', title: 'bash', status: 'completed' }) as MessageContent;

const makeBubble = (
  id: string,
  body: string,
  extra: Partial<Omit<BotBubbleItem, 'type' | 'id' | 'body'>> = {}
): BotBubbleItem => ({ type: 'bot_message', id, body, ...extra });

const makeMessage = (
  id: string,
  role: 'user' | 'assistant' | 'system',
  items: MessageContent[],
  finished = true,
  extra: Partial<SessionHistoryParsed> = {}
): SessionHistoryParsed =>
  ({
    id,
    role,
    timestamp: '2026-11-12T00:00:00.000Z',
    items,
    finished,
    read: true,
    ...extra,
  }) as SessionHistoryParsed;

const wrap = (message: SessionHistoryParsed): ChatStreamItem => ({
  type: 'message',
  key: message.id,
  message,
  isStreaming: message.finished === false,
  timestamp: Date.parse(message.timestamp) || 0,
});

const makeProgress = (id: string, operationId: string, childId: string, status = 'running') =>
  wrap(
    makeMessage(id, 'system', [
      {
        type: 'operation_progress',
        operationId,
        operationKind: 'session_create',
        status,
        items: [
          { status, target: { sessionId: childId as SessionId, userTurnId: `u-${childId}` } },
        ],
      } as unknown as MessageContent,
    ])
  );

const makeCompletion = (
  deliveryId: string,
  operationId: string,
  childId: string,
  extra: Record<string, unknown> = {}
) => ({
  type: 'operation_completion',
  deliveryId,
  operationId,
  operationKind: 'session_chat',
  ...extra,
  completion: {
    type: 'result',
    value: {
      items: [
        {
          status: 'succeeded',
          target: { sessionId: childId as SessionId, userTurnId: `u-${childId}` },
          output: { text: 'Done' },
        },
      ],
    },
  },
});

const summarizeRows = (rows: readonly BotVirtualRow[], includeStart = true) =>
  rows.map((row) => {
    if (row.type !== 'assistant') return row.type;
    if (row.content.kind === 'bot_read_group_header') {
      return `group:${row.content.count}:${row.content.expanded ? 'open' : 'closed'}`;
    }
    if (row.content.kind === 'bot_bubble') {
      return includeStart
        ? `bubble:${row.content.entry.id}:start=${row.content.isRunStart}:read=${Boolean(row.content.isRead)}`
        : `bubble:${row.content.entry.id}:read=${Boolean(row.content.isRead)}`;
    }
    return row.content.kind;
  });

describe('bot-stream-model', () => {
  it('pairs the sidebar preview with the latest visible bubble or human message', () => {
    const user = makeMessage('question', 'user', [text('Run **tests**\nplease')]);
    const reply = makeMessage('reply', 'assistant', [
      makeBubble('first', 'Starting'),
      makeBubble('second', 'All `14` passed', { createdAt: 1760100000000 }),
      text('internal output'),
    ]);
    expect(
      latestBotMessagePreview([user, reply, makeMessage('tool', 'assistant', [toolCall()])])
    ).toEqual({ body: 'All 14 passed', timestamp: 1760100000000 });
    expect(latestBotMessagePreview([reply, user])).toEqual({
      body: 'Run tests please',
      timestamp: user.timestamp,
    });
    expect(latestBotMessagePreview([])).toBeNull();
  });

  it('emits one virtual row per bot_message (hiding raw text, thoughts, and tool calls) and indexes only non-empty bubbles for search', () => {
    const turnWithBubbles = wrap(
      makeMessage('coord-turn-1', 'assistant', [
        { type: 'thought', text: 'Internal reasoning' },
        text('Internal plain text that must never show'),
        toolCall(),
        { type: 'bot_status', status: 'Checking roles…' },
        makeBubble('b1', 'Checking available roles first.'),
        toolCall(),
        makeBubble('b2', 'Dispatched to **Engineer**.'),
        makeBubble('b3', '', {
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
        }),
      ])
    );
    const silentTurn = wrap(
      makeMessage(
        'coord-turn-2',
        'assistant',
        [{ type: 'thought', text: 'Working silently' }, text('Hidden text'), toolCall()],
        false
      )
    );

    const rows = buildBotVirtualRows({ items: [turnWithBubbles, silentTurn] });
    expect(rows.map((row) => row.key)).toEqual([
      'assistant:coord-turn-1:bubble:b1',
      'assistant:coord-turn-1:bubble:b2',
      'assistant:coord-turn-1:bubble:b3',
    ]);
    expect(
      rows.map((row) =>
        row.type === 'assistant' && row.content.kind === 'bot_bubble'
          ? row.content.entry.body
          : null
      )
    ).toEqual(['Checking available roles first.', 'Dispatched to **Engineer**.', '']);

    const searchBlocks = extractSessionSearchBlocks(
      [
        makeMessage('user-1', 'user', [text('Please inspect this')]) as unknown as SessionHistory,
        turnWithBubbles.message as unknown as SessionHistory,
      ],
      { bot: true }
    );
    expect(searchBlocks.map((block) => block.blockId)).toEqual([
      `${getMessageItemPrefix('user-1', 0)}:text`,
      getBotMessageSearchBlockId('coord-turn-1', 4),
      getBotMessageSearchBlockId('coord-turn-1', 6),
    ]);
  });

  it('emits bubble and card rows according to whether body and card are present', () => {
    const turn = wrap(
      makeMessage('assistant:card-turn', 'assistant', [
        makeBubble('b-plain', 'On it.'),
        makeBubble('b-with-card', 'Found the root cause.', {
          card: { kind: 'next_step', title: 'Next step', actions: [] },
        }),
        makeBubble('b-card-only', '', {
          card: { kind: 'decision', title: 'Confirm window', actions: [] },
        }),
      ])
    );

    expect(buildBotVirtualRows({ items: [turn] }).map((r) => r.key)).toEqual([
      'assistant:assistant:card-turn:bubble:b-plain',
      'assistant:assistant:card-turn:bubble:b-with-card',
      'assistant:assistant:card-turn:card:b-with-card',
      'assistant:assistant:card-turn:card:b-card-only',
    ]);
  });

  it('hides operation_progress, session_settled, completion receipts, and watchdog wakes while keeping visible system_notice rows', () => {
    const completionBatch = wrap(
      makeMessage('sys-batch-1', 'system', [
        {
          type: 'operation_completion_batch',
          batchId: 'batch-1',
          memberCount: 1,
          deliveryStatus: 'settled',
          members: [makeCompletion('d-1', 'op-1', 'child-1')],
        } as unknown as MessageContent,
      ])
    );
    const createdCompletion = wrap(
      makeMessage('sys-created-1', 'system', [
        makeCompletion('d-create-1', 'op-create-1', 'child-1', {
          operationKind: 'session_create',
        }) as unknown as MessageContent,
      ])
    );
    const settledNotice = wrap(
      makeMessage('sys-settled-1', 'system', [
        {
          type: 'system_notice',
          name: 'session_settled',
          meta: { targets: [{ sessionId: 'child-1' as SessionId, title: 'Fix test' }] },
        } as unknown as MessageContent,
      ])
    );
    const scheduleNotice = wrap(
      makeMessage('sys-schedule', 'system', [
        {
          type: 'system_notice',
          name: 'schedule_proposal',
          meta: { title: 'Daily check' },
        } as unknown as MessageContent,
      ])
    );
    const watchdogWake = wrap(
      makeMessage('u-watchdog-1', 'user', [
        text(
          '<bot_watchdog_wake>\nchild_session_id: child-1\nuser_turn_id: cu-1\nreason: runtime_dead\nsilent_minutes: 2\n</bot_watchdog_wake>'
        ),
      ])
    );
    const bubbleTurn = wrap(
      makeMessage('coord-turn-clean', 'assistant', [makeBubble('b-clean', 'All checks finished.')])
    );

    const rows = buildBotVirtualRows({
      items: [
        makeProgress('sys-progress', 'op-prog-1', 'child-1'),
        settledNotice,
        completionBatch,
        createdCompletion,
        scheduleNotice,
        watchdogWake,
        bubbleTurn,
      ],
    });
    expect(rows.map((row) => row.key)).toEqual([
      'sys-schedule',
      'assistant:coord-turn-clean:bubble:b-clean',
    ]);
  });

  it('derives dispatch salute reactions, honors explicit bot_reaction, and avoids attributing post-wake dispatches to earlier turns', () => {
    const reactions = buildBotUserReactionsByTurnId([
      wrap(makeMessage('u-dispatch', 'user', [text('Update the button')])),
      wrap(makeMessage('assistant:u-dispatch', 'assistant', [])),
      makeProgress('sys-op-1', 'op-1', 'child-1', 'created'),
      wrap(makeMessage('u-override', 'user', [text('Sounds good')])),
      wrap(
        makeMessage('assistant:u-override', 'assistant', [
          { type: 'bot_reaction', emoji: '👌', createdAt: 100 },
        ])
      ),
      wrap(makeMessage('u-question', 'user', [text('Unrelated question')])),
      wrap(
        makeMessage('sys-wake', 'system', [
          makeCompletion('d-wake', 'op-1', 'child-1', {
            operationKind: 'session_create',
          }) as unknown as MessageContent,
        ])
      ),
      makeProgress('sys-op-2', 'op-2', 'child-2', 'created'),
    ]);

    expect(reactions.get('u-dispatch')).toEqual({ emoji: '🫡', source: 'dispatch' });
    expect(reactions.get('u-override')).toEqual({ emoji: '👌', source: 'explicit' });
    expect(reactions.get('u-question')).toBeUndefined();
  });

  it('resolves active fallback, explicit, and warning statuses without end-of-turn or idle-daemon flashes', () => {
    const defaultWorkingLabel = 'Checking…';
    const userTurn = wrap(makeMessage('u-1', 'user', [text('Check PR status')]));
    const thinkingTurn = wrap(
      makeMessage('a-1', 'assistant', [{ type: 'thought', text: 'Planning' }, toolCall()], false)
    );
    const dispatchingTurn = wrap(
      makeMessage(
        'a-1',
        'assistant',
        [makeBubble('b-open', 'On it.'), { type: 'bot_status', status: 'Dispatching worker…' }],
        false
      )
    );
    const directReplyTurn = wrap(
      makeMessage('a-1', 'assistant', [makeBubble('b-ans', 'No open PRs.')], false)
    );
    const finishedTurn = wrap(
      makeMessage('a-1', 'assistant', [
        { type: 'bot_status', status: 'Dispatching worker…' },
        makeBubble('b-done', 'Handed off.'),
      ])
    );
    const progressRow = makeProgress('sys-progress', 'op-1', 'child-1');
    const completionRow = wrap(
      makeMessage('sys-complete', 'system', [
        makeCompletion('del-1', 'op-1', 'child-1', {
          operationKind: 'session_create',
        }) as unknown as MessageContent,
      ])
    );
    const resolve = (
      items: ChatStreamItem[],
      extra: Partial<Parameters<typeof resolveActiveBotStatus>[0]> = {}
    ) =>
      resolveActiveBotStatus({
        items,
        agentActivityLabel: defaultWorkingLabel,
        defaultWorkingLabel,
        ...extra,
      });

    expect(resolve([], { localUserMessagesCount: 1 })).toEqual({
      label: defaultWorkingLabel,
      tone: 'primary',
    });
    expect(resolve([userTurn])).toEqual({ label: defaultWorkingLabel, tone: 'primary' });
    expect(resolve([userTurn, thinkingTurn])).toEqual({
      label: defaultWorkingLabel,
      tone: 'primary',
    });
    expect(resolve([userTurn, dispatchingTurn, progressRow])).toEqual({
      label: 'Dispatching worker…',
      tone: 'primary',
    });
    expect(resolve([userTurn, directReplyTurn])).toBeNull();
    expect(resolve([userTurn, finishedTurn, progressRow])).toBeNull();
    expect(resolve([userTurn, finishedTurn, progressRow, completionRow])).toEqual({
      label: defaultWorkingLabel,
      tone: 'primary',
    });
    expect(resolve([userTurn, dispatchingTurn], { agentActivityLabel: null })).toBeNull();
    expect(
      resolve([userTurn, directReplyTurn], {
        agentActivityLabel: 'Awaiting approval',
        agentActivityTone: 'warning',
      })
    ).toEqual({ label: 'Awaiting approval', tone: 'warning' });
    expect(
      resolve([userTurn, directReplyTurn], {
        agentActivityLabel: null,
        botTurnState: { turnState: 'blocked', userActionRequired: 'Review PR' },
      })
    ).toBeNull();
    expect(
      resolve([userTurn, directReplyTurn], {
        agentActivityLabel: null,
        botTurnState: { turnState: 'sleeping' },
        sleepingLabel: 'Sleeping',
      })
    ).toBeNull();
    // DevinBot `isSidekickWorking`: when the Bot finishes its turn but live child
    // sessions are still running, show primary (blue) working dots — never warning/orange.
    expect(
      resolve([userTurn, finishedTurn], {
        agentActivityLabel: null,
        activeChildCount: 2,
        backgroundWorkingLabel: 'Working in the background',
      })
    ).toEqual({ label: 'Working in the background', tone: 'primary' });
    expect(
      resolve([userTurn, finishedTurn], {
        agentActivityLabel: defaultWorkingLabel,
        activeChildCount: 1,
        backgroundWorkingLabel: 'Working in the background',
      })
    ).toEqual({ label: 'Working in the background', tone: 'primary' });
  });

  it('hides bot_message bubbles and cards superseded by replaces', () => {
    const items = [
      wrap(
        makeMessage('bot-turn-1', 'assistant', [
          makeBubble('msg-1', 'Checking files…', {
            card: { kind: 'next_step', title: 'Old card', summary: 'Outdated' },
          }),
          makeBubble('msg-2', 'Still visible'),
        ])
      ),
      wrap(
        makeMessage('bot-turn-2', 'assistant', [
          makeBubble('msg-3', 'All checks passed', { replaces: ['msg-1'] }),
        ])
      ),
    ];

    expect(summarizeRows(buildBotVirtualRows({ items }))).toEqual([
      'bubble:msg-2:start=true:read=false',
      'bubble:msg-3:start=true:read=false',
    ]);
  });

  it('folds consecutive read bubbles across turns, splits on user/unread boundaries, and expands on toggle or active search', () => {
    const items = [
      wrap(
        makeMessage('bot-turn-1', 'assistant', [
          makeBubble('b1', 'First synced update', {
            card: { kind: 'decision', title: 'Old card', summary: 'Folds with b1' },
          }),
          makeBubble('b2', 'Second synced update'),
        ])
      ),
      wrap(
        makeMessage('bot-turn-2', 'assistant', [
          makeBubble('b3', 'Third read update'),
          makeBubble('b4', 'Still unread update'),
        ])
      ),
      wrap(makeMessage('user-turn-3', 'user', [text('Ack')])),
      wrap(makeMessage('bot-turn-4', 'assistant', [makeBubble('b5', 'Read after reply')])),
    ];
    const [k1, k2, k3, k5] = [
      formatBotBubbleKey('bot-turn-1', 'b1'),
      formatBotBubbleKey('bot-turn-1', 'b2'),
      formatBotBubbleKey('bot-turn-2', 'b3'),
      formatBotBubbleKey('bot-turn-4', 'b5'),
    ] as const;
    const readKeys = new Set([k1, k2, k3, k5]);

    expect(
      summarizeRows(buildBotVirtualRows({ items, readCoordinatorBubbleKeys: readKeys }))
    ).toEqual(['group:3:closed', 'bubble:b4:start=true:read=false', 'message', 'group:1:closed']);

    expect(
      summarizeRows(
        buildBotVirtualRows({
          items,
          readCoordinatorBubbleKeys: readKeys,
          expandedReadCoordinatorBubbleKeys: toggleBotReadGroupExpanded(
            new Set(),
            [k1, k2, k3],
            true
          ),
        })
      )
    ).toEqual([
      'group:3:open',
      'bubble:b1:start=true:read=true',
      'bot_card',
      'bubble:b2:start=false:read=true',
      'bubble:b3:start=true:read=true',
      'bubble:b4:start=true:read=false',
      'message',
      'group:1:closed',
    ]);

    expect(
      summarizeRows(
        buildBotVirtualRows({
          items,
          readCoordinatorBubbleKeys: new Set([k1, k3, k5]),
          expandedReadCoordinatorBubbleKeys: new Set([k1, k3]),
        }),
        false
      )
    ).toEqual([
      'group:1:open',
      'bubble:b1:read=true',
      'bot_card',
      'bubble:b2:read=false',
      'group:1:open',
      'bubble:b3:read=true',
      'bubble:b4:read=false',
      'message',
      'group:1:closed',
    ]);

    const openedBySearch = buildBotVirtualRows({
      items,
      readCoordinatorBubbleKeys: readKeys,
      activeSearchBlockId: getBotMessageSearchBlockId('bot-turn-1', 1),
    });
    expect(
      openedBySearch[0]?.type === 'assistant' &&
        openedBySearch[0].content.kind === 'bot_read_group_header' &&
        openedBySearch[0].content.expanded
    ).toBe(true);
  });

  it('indexes thread reply counts, slices colon-prefixed roots and mixed completion batches, and collects linked sessions', () => {
    const rootA = 'bubble:assistant:user-open-1:bubble-1';
    const rootB = 'bubble:assistant:user-open-1:bubble-2';
    const rootUser = 'turn:user-open-1';

    const directoryIndex = buildBotThreadDirectoryIndex([
      { id: 'user-open-1', role: 'user', timestamp: '1' } as TurnIndexRow,
      {
        id: 'assistant:user-open-1',
        userTurnId: 'user-open-1',
        role: 'assistant',
        timestamp: '2',
      } as TurnIndexRow,
      { id: 'user-reply-a', role: 'user', timestamp: '3', threadRoots: rootA } as TurnIndexRow,
      { id: 'sys-progress-a', role: 'system', timestamp: '4', threadRoots: rootA } as TurnIndexRow,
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
    ]);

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
      wrap(makeMessage('user-open-1', 'user', [text('Please check Task 1 and Task 2')])),
      wrap(
        makeMessage(
          'assistant:user-open-1',
          'assistant',
          [
            makeBubble('bubble-1', 'Root A [Task 1](lody://session/child-1)', {
              linkedSessionIds: ['child-1' as SessionId],
            }),
            makeBubble('bubble-2', 'Root B [Task 2](lody://session/child-2)', {
              linkedSessionIds: ['child-2' as SessionId],
            }),
          ],
          true,
          { userTurnId: 'user-open-1' }
        )
      ),
      wrap(
        makeMessage('user-reply-a', 'user', [text('Go ahead with 7 days')], true, {
          threadRoots: rootA,
          inputConfig: {
            prompt: 'Go ahead with 7 days',
            replyTo: {
              target: { kind: 'bot_bubble', turnId: 'assistant:user-open-1', bubbleId: 'bubble-1' },
              threadRootId: rootA,
              author: 'bot',
              previewText: 'Root A',
            },
          },
        } as Partial<SessionHistoryParsed>)
      ),
      wrap(
        makeMessage('sys-batch', 'system', [
          {
            type: 'operation_completion_batch',
            batchId: 'batch-mixed',
            memberCount: 2,
            deliveryStatus: 'settled',
            members: [
              makeCompletion('d-a', 'op-a', 'child-3', { originThreadId: rootA }),
              makeCompletion('d-b', 'op-b', 'child-2', { originThreadId: rootB }),
            ],
          } as unknown as MessageContent,
        ])
      ),
      wrap(
        makeMessage(
          'assistant:user-reply-a',
          'assistant',
          [
            makeBubble('reply-a', 'Forwarded to Task 1', {
              replyTo: {
                target: { kind: 'user_turn', turnId: 'user-reply-a' },
                threadRootId: rootA,
                author: 'user',
              },
            }),
            makeBubble('reply-b', 'Task 2 finished', {
              replyTo: {
                target: {
                  kind: 'bot_bubble',
                  turnId: 'assistant:user-open-1',
                  bubbleId: 'bubble-2',
                },
                threadRootId: rootB,
                author: 'bot',
              },
            }),
          ],
          true,
          {
            userTurnId: 'user-reply-a',
            threadRoots: `${rootA}\n${rootB}`,
          } as Partial<SessionHistoryParsed>
        )
      ),
      wrap(
        makeMessage('user-reply-root-user', 'user', [text('Also check Task 3')], true, {
          threadRoots: rootUser,
          inputConfig: {
            prompt: 'Also check Task 3',
            replyTo: {
              target: { kind: 'user_turn', turnId: 'user-open-1' },
              threadRootId: rootUser,
              author: 'user',
            },
          },
        } as Partial<SessionHistoryParsed>)
      ),
      wrap(makeMessage('unrelated-user', 'user', [text('Something else')])),
    ];

    const projectedA = filterThreadStreamItems(stream, rootA).flatMap((item) =>
      item.type === 'message' ? [item.message] : []
    );
    expect(projectedA.map((m) => m.id)).toEqual([
      'user-open-1',
      'assistant:user-open-1',
      'user-reply-a',
      'sys-batch',
      'assistant:user-reply-a',
    ]);
    expect(projectedA[1]?.items).toEqual([
      expect.objectContaining({ type: 'bot_message', id: 'bubble-1' }),
    ]);
    expect(projectedA[3]?.items).toEqual([
      expect.objectContaining({
        type: 'operation_completion_batch',
        memberCount: 1,
        members: [expect.objectContaining({ deliveryId: 'd-a' })],
      }),
    ]);
    expect(projectedA[4]?.items).toEqual([
      expect.objectContaining({ type: 'bot_message', id: 'reply-a' }),
    ]);
    expect(collectThreadLinkedSessionIds(projectedA)).toEqual(['child-1', 'child-3']);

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

  it('hides incoming agent and external trigger turns from Bot stream, reactions, card superseding, and Bot search while keeping human turns and Bot bubbles', () => {
    const humanTurn = makeMessage('u-human-1', 'user', [text('帮我看下发布状态')], true, {
      author: buildHumanMessageAuthor('user-1', 'Leon'),
    });
    const botCardTurn = makeMessage(
      'a-card-1',
      'assistant',
      [
        makeBubble('card-1', '要现在发布吗？', {
          card: {
            kind: 'decision',
            title: '确认发布',
            actions: [
              {
                id: 'go',
                label: '现在发布',
                tone: 'primary',
                intent: { kind: 'bot_prompt', prompt: '现在发布' },
              },
            ],
          },
        }),
      ],
      true,
      { userTurnId: 'u-human-1' }
    );
    const agentTriggerTurn = makeMessage(
      'u-agent-1',
      'user',
      [text('【反馈核查结论】现在发布前需要关注行内公式开关')],
      true,
      {
        author: buildAgentMessageAuthor({
          sessionId: 'sess-neo',
          turnId: 'neo-t1',
          name: 'Neo',
        }),
      }
    );
    const externalTriggerTurn = makeMessage(
      'u-external-1',
      'user',
      [text('External webhook payload')],
      true,
      {
        author: buildExternalMessageAuthor({ source: 'webhook', label: 'Hook' }),
      }
    );
    const botSummaryTurn = makeMessage(
      'a-summary-1',
      'assistant',
      [
        text('Plain text returned only to Neo'),
        makeBubble('summary-1', '刚收到 Neo 转来的核查结论。'),
      ],
      true,
      { userTurnId: 'u-agent-1' }
    );

    const stream: ChatStreamItem[] = [
      wrap(humanTurn),
      wrap(botCardTurn),
      wrap(agentTriggerTurn),
      makeProgress('sys-prog-agent', 'op-agent', 'child-from-agent'),
      wrap(botSummaryTurn),
      wrap(externalTriggerTurn),
    ];

    const rows = buildBotVirtualRows({ items: stream });
    expect(rows.map((r) => r.key)).toEqual([
      'u-human-1',
      'assistant:a-card-1:bubble:card-1',
      'assistant:a-card-1:card:card-1',
      'assistant:a-summary-1:bubble:summary-1',
    ]);

    expect(
      latestBotMessagePreview([botSummaryTurn, agentTriggerTurn, externalTriggerTurn])
    ).toEqual({ body: '刚收到 Neo 转来的核查结论。', timestamp: botSummaryTurn.timestamp });

    // Dispatch triggered by a hidden agent turn must not attach a salute onto the prior human message.
    const reactions = buildBotUserReactionsByTurnId(stream);
    expect(reactions.has('u-human-1')).toBe(false);
    expect(reactions.has('u-agent-1')).toBe(false);

    // Hidden agent/external trigger turns must not supersede an open human decision card.
    const superseded = buildSupersededBotCardKeys({ items: stream });
    expect(superseded.has(formatBotBubbleKey('a-card-1', 'card-1'))).toBe(false);

    // Bot chat search must index human text and Bot bubbles, not hidden agent/external trigger text.
    const searchBlocks = extractSessionSearchBlocks(
      [
        humanTurn,
        botCardTurn,
        agentTriggerTurn,
        externalTriggerTurn,
        botSummaryTurn,
      ] as unknown as SessionHistory[],
      { bot: true }
    );
    expect(searchBlocks.map((b) => b.messageId)).toEqual(['u-human-1', 'a-card-1', 'a-summary-1']);
    expect(searchBlocks.some((b) => b.text.includes('反馈核查结论'))).toBe(false);
    expect(searchBlocks.some((b) => b.text.includes('External webhook payload'))).toBe(false);
  });

  it('retains valid bot_question and bot_question_settled content items in message guards', () => {
    const question = {
      type: 'bot_question',
      id: 'q-1',
      body: 'Choose rollout mode',
      questions: [
        {
          id: 'mode',
          header: 'Mode',
          question: 'Which mode?',
          multiSelect: false,
          options: [{ label: 'Canary' }, { label: 'Full' }],
        },
      ],
      attachments: [{ label: 'Metrics', ref: 'https://example.com/metrics', kind: 'link' }],
      createdAt: 1000,
    };
    const settled = {
      type: 'bot_question_settled',
      questionId: 'q-1',
      status: 'answered',
      answers: { mode: 'Canary' },
      settledAt: 2000,
    };

    expect(isMessageContent(question)).toBe(true);
    expect(isMessageContent(settled)).toBe(true);
    expect(isMessageContent({ ...question, id: '' })).toBe(false);
    expect(isMessageContent({ ...settled, status: 'pending' })).toBe(false);
  });

  it('docks open bot_question items outside the stream and keeps settled ones in the transcript', () => {
    const question = {
      type: 'bot_question',
      id: 'q-dock',
      questions: [
        {
          id: 'mode',
          header: 'Rollback',
          question: 'Auto-rollback?',
          multiSelect: false,
          options: [{ label: 'Yes' }, { label: 'No' }],
        },
      ],
      createdAt: 1000,
    } as MessageContent;
    const settled = {
      type: 'bot_question_settled',
      questionId: 'q-dock',
      status: 'answered',
      answers: { mode: 'Yes' },
      settledAt: 2000,
    } as MessageContent;

    const openStream = [wrap(makeMessage('a-open', 'assistant', [question]))];
    expect(findLatestOpenBotQuestion(openStream, 'sess-1' as SessionId)?.id).toBe('q-dock');
    expect(buildBotVirtualRows({ items: openStream })).toEqual([]);

    const settledStream = [wrap(makeMessage('a-settled', 'assistant', [question, settled]))];
    expect(findLatestOpenBotQuestion(settledStream, 'sess-1' as SessionId)).toBeNull();
    const settledRows = buildBotVirtualRows({ items: settledStream });
    expect(settledRows).toHaveLength(1);
    expect(settledRows[0]?.type === 'assistant' && settledRows[0].content.kind).toBe(
      'bot_question'
    );
  });

  it('parses inline ref_file and ref_snippet tags with basename disambiguation and skips code blocks', () => {
    const segments = parseBotMessageRefSegments(
      'See <ref_file path="src/a/index.ts" lines="12-18" /> and `<ref_file path="ignored.ts" />` and\n```md\n<ref_file path="fenced.ts" />\n```\nand <ref_snippet path="src/b/index.ts" lines="3">const x = 1;</ref_snippet>'
    );
    expect(segments.map((s) => s.kind)).toEqual([
      'markdown',
      'ref_file',
      'markdown',
      'ref_snippet',
    ]);
    const labels = buildRefDisplayLabels(segments);
    expect(labels.get('src/a/index.ts')).toBe('a/index.ts');
    expect(labels.get('src/b/index.ts')).toBe('b/index.ts');
    expect(labels.has('ignored.ts')).toBe(false);
    expect(labels.has('fenced.ts')).toBe(false);
  });

  it('hides system-authored turns and legacy synthetic Bot wake prompts from stream, search, and card supersession', () => {
    const humanMsg = makeMessage('u-human', 'user', [text('Ship it')], true, {
      author: buildHumanMessageAuthor('alice', 'Alice'),
    });
    const systemWake = makeMessage('u-system', 'user', [text('Any internal wake prompt')], true, {
      author: { v: 1, kind: 'system' },
    });
    const legacyChildWatch = makeMessage('u-legacy-watch', 'user', [
      text(
        '[Watched child completed: Fix Windows EBUSY (session: b17ea29e-6fed-496f-9a32-224a22d79b5b)]\nLatest update: status: idle'
      ),
    ]);
    const legacyPromise = makeMessage('u-legacy-promise', 'user', [
      text('[Promise due now: Share staging metrics]\nPromise ID: p-1'),
    ]);
    const legacyHandover = makeMessage('u-legacy-handover', 'user', [
      text('<bot_handover>\nsession_id: s-1\n</bot_handover>'),
    ]);
    const legacyQuestion = makeMessage('u-legacy-question', 'user', [
      text('[Inline question answered: q-1]'),
    ]);
    const legacyInbox = makeMessage('u-legacy-inbox', 'user', [
      text('[Inbox card due: Merge PR #5705]'),
    ]);
    const cardTurn = makeMessage('a-card', 'assistant', [
      makeBubble('b-card', 'Ready to deploy?', {
        card: {
          kind: 'decision',
          title: 'Deploy now?',
          actions: [{ id: 'go', label: 'Go', kind: 'prompt', prompt: 'Deploy' }],
        },
      }),
    ]);

    const items = [
      wrap(cardTurn),
      wrap(systemWake),
      wrap(legacyChildWatch),
      wrap(legacyPromise),
      wrap(legacyHandover),
      wrap(legacyQuestion),
      wrap(legacyInbox),
      wrap(humanMsg),
    ];
    const rows = buildBotVirtualRows({ items });
    expect(rows.map((row) => row.key)).toEqual([
      'assistant:a-card:bubble:b-card',
      'assistant:a-card:card:b-card',
      'u-human',
    ]);

    const supersededByWakesOnly = buildSupersededBotCardKeys({
      items: [
        wrap(cardTurn),
        wrap(systemWake),
        wrap(legacyChildWatch),
        wrap(legacyPromise),
        wrap(legacyHandover),
        wrap(legacyQuestion),
        wrap(legacyInbox),
      ],
    });
    expect(supersededByWakesOnly.has(formatBotBubbleKey('a-card', 'b-card'))).toBe(false);

    const searchBlocks = extractSessionSearchBlocks(
      [
        systemWake,
        legacyChildWatch,
        legacyPromise,
        legacyHandover,
        legacyQuestion,
        legacyInbox,
        humanMsg,
      ] as unknown as SessionHistory[],
      { bot: true }
    );
    expect(searchBlocks.map((block) => block.messageId)).toEqual(['u-human']);
  });
});
