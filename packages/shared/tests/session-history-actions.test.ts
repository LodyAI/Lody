import v8 from 'node:v8';
import vm from 'node:vm';
import { afterEach, describe, it, expect } from 'vitest';
import { LoroDoc, LoroMap, LoroList, globalMemoryStats, reclaimGlobalMemory } from 'loro-crdt';
import {
  createLoroSessionData,
  readSessionHistory,
  type SessionData,
  type SessionTurn,
  type SessionEntry,
  type SessionTurnStatus,
} from '../src/session-data';
import type { SessionId } from '../src/ids';
import type { StoredLodyOperation } from '../src/session-orchestration';
import { createHistoryWriter } from '../src/history-writer';
import {
  buildOperationProgressContent,
  findProgressMessageId,
  getOperationProgressTurnId,
  planOperationCompletion,
  planOperationProgress,
} from '../src/session-data/operation-progress';
import { createSessionMirror } from '../src/session-mirror';
import { formatBotAnchorId, parseBotAnchorId } from '../src/bot-threads';
import {
  computeBotActionDedupKey,
  matchUserMessageToOpenBotCards,
  normalizeBotActionSpecs,
  normalizeBotProactiveCard,
} from '../src/bot-actions';
const sid = 'actions' as SessionId;
const disposables: Array<{ dispose(): void }> = [];
const track = <T extends { dispose(): void }>(item: T): T => {
  disposables.push(item);
  return item;
};
const openSessionData = (doc = new LoroDoc()) =>
  track(createLoroSessionData({ sessionId: sid, doc }));
const cloneSnapshot = (doc: LoroDoc): LoroDoc => {
  const peer = new LoroDoc();
  peer.import(doc.export({ mode: 'snapshot' }));
  return peer;
};
afterEach(() => {
  while (disposables.length > 0) disposables.pop()!.dispose();
});
const row = (id: string, role: SessionTurn['role'] = 'assistant'): SessionEntry => ({
  id,
  role,
  timestamp: '2026-01-01T00:00:00Z',
  items: [{ type: 'text', text: id }],
  fileDiff: [],
});
const makeOperation = (overrides: Partial<StoredLodyOperation> = {}): StoredLodyOperation => ({
  workspaceId: 'workspace' as StoredLodyOperation['workspaceId'],
  ownerMachineId: 'machine' as StoredLodyOperation['ownerMachineId'],
  requesterSessionId: sid,
  requesterUserId: 'user',
  operationId: 'op',
  kind: 'session_create_many',
  fingerprint: 'synthetic',
  canonicalCommand: {},
  frozenContinuationConfig: { inputConfig: {} },
  initiatorChainDepth: 0,
  createdAt: '2026-01-01T00:00:00Z',
  deadlineAt: '2026-01-02T00:00:00Z',
  state: 'active',
  items: [
    {
      status: 'active',
      inputDurable: true,
      target: { sessionId: 'child' as SessionId, userTurnId: 'input' },
    },
  ],
  ...overrides,
});

describe('bot_message output additions', () => {
  it('writes inbox/replace fields and rejects invalid replacement targets', async () => {
    const data = openSessionData();
    await data.commands.applyHistoryAction({
      kind: 'upsert-turn',
      turn: {
        id: 'assistant:bot-msg-1',
        role: 'assistant',
        timestamp: '2026-01-01T00:00:00Z',
        items: [],
        fileDiff: [],
      },
    });
    await data.commands.applyHistoryAction({
      kind: 'bot-output',
      turnId: 'assistant:bot-msg-1',
      output: {
        kind: 'message',
        id: 'm0',
        body: 'first',
        createdAt: 100,
      },
    });
    await data.commands.applyHistoryAction({
      kind: 'bot-output',
      turnId: 'assistant:bot-msg-1',
      output: {
        kind: 'message',
        id: 'm1',
        body: 'second',
        inboxCardId: 'card-1',
        inboxItemIds: ['item-1'],
        replaces: ['m0'],
        edited: true,
        createdAt: 200,
      },
    });
    const read = await data.history.readTurn('assistant:bot-msg-1');
    expect(read.state).toBe('ready');
    if (read.state === 'ready') {
      expect(read.turn.items?.[1]).toMatchObject({
        type: 'bot_message',
        id: 'm1',
        inboxCardId: 'card-1',
        inboxItemIds: ['item-1'],
        replaces: ['m0'],
        edited: true,
      });
    }
    await expect(
      data.commands.applyHistoryAction({
        kind: 'bot-output',
        turnId: 'assistant:bot-msg-1',
        output: {
          kind: 'message',
          id: 'm2',
          body: 'third',
          replaces: ['missing'],
          createdAt: 300,
        },
      })
    ).rejects.toThrow(/unknown replaced message/);
    await expect(
      data.commands.applyHistoryAction({
        kind: 'bot-output',
        turnId: 'assistant:bot-msg-1',
        output: {
          kind: 'message',
          id: 'm3',
          body: 'fourth',
          replaces: ['m0'],
          createdAt: 400,
        },
      })
    ).rejects.toThrow(/already replaced/);
  });
});

describe('operation progress local history writes', () => {
  const operation = () => makeOperation();
  const action = (op = operation()) => ({
    kind: 'operation-progress' as const,
    operation: op,
    timestamp: '2026-01-01T00:00:00Z',
    statuses: [['child\0input', 'running']] as const,
  });

  it('follows imported duplicate cards and uncommitted row shifts without stale positions', async () => {
    const doc = new LoroDoc();
    const data = openSessionData(doc);
    await data.commands.applyHistoryAction(action());
    const peer = cloneSnapshot(doc);
    const peerWriter = createHistoryWriter(peer);
    const card = planOperationProgress([], operation(), action().timestamp)[0]!;
    peerWriter.append({ ...card, id: `${card.id}:duplicate:peer` });
    doc.import(peer.export({ mode: 'update' }));
    doc.getList('history').insert(0, row('pending') as never);
    expect(
      await data.commands.applyHistoryAction({
        ...action(),
        statuses: [['child\0input', 'succeeded']],
      })
    ).toEqual({ matched: true });
    peer.import(doc.export({ mode: 'update' }));
    expect(peer.toJSON()).toEqual(doc.toJSON());
    expect(await data.history.readAll()).toHaveLength(2);
    expect((await data.history.readAll())[0]?.id).toBe('pending');
  });

  it('merges concurrent canonical copies without regressing a terminal target and converges by local updates', () => {
    const left = new LoroDoc();
    const right = new LoroDoc();
    const leftWriter = createHistoryWriter(left);
    const rightWriter = createHistoryWriter(right);
    leftWriter.updateOperationProgress(action());
    rightWriter.updateOperationProgress({ ...action(), statuses: [['child\0input', 'succeeded']] });
    left.import(right.export({ mode: 'update' }));
    expect(leftWriter.readStored()).toHaveLength(2);
    const observer = cloneSnapshot(left);
    const unsubscribe = left.subscribeLocalUpdates((update) => observer.import(update));
    expect(leftWriter.updateOperationProgress(action())).toBe(true);
    expect(leftWriter.readStored()).toHaveLength(1);
    expect(leftWriter.readStored()[0]).toMatchObject({
      items: [{ items: [{ status: 'succeeded' }] }],
    });
    right.import(left.export({ mode: 'update' }));
    expect(right.toJSON()).toEqual(left.toJSON());
    // A transport subscribed only to local updates must receive the reconciliation.
    expect(observer.toJSON()).toEqual(left.toJSON());
    const count = right.opCount();
    expect(rightWriter.updateOperationProgress(action())).toBe(false);
    expect(right.opCount()).toBe(count);
    unsubscribe();
    observer.free();
  });

  it('retains the canonical card metadata when an older alias precedes it', () => {
    const doc = new LoroDoc();
    const writer = createHistoryWriter(doc);
    const card = planOperationProgress([], operation(), action().timestamp)[0]!;
    writer.append({ ...card, id: `${card.id}:duplicate:first`, timestamp: '2025-01-01T00:00:00Z' });
    writer.append(row('between'));
    writer.append(card);
    const list = doc.getList('history');
    const canonical = list.get(2) as LoroMap;
    canonical.set('future', { retained: true });
    expect(writer.updateOperationProgress(action())).toBe(true);
    expect(writer.readStored().map((entry) => entry.id)).toEqual(['between', card.id]);
    expect(writer.readStored()[1]).toMatchObject({
      timestamp: card.timestamp,
      future: { retained: true },
    });
    expect((list.get(1) as LoroMap).id).toBe(canonical.id);
  });

  it('treats unchanged progress with stored extension fields as a no-op', () => {
    const doc = new LoroDoc();
    const writer = createHistoryWriter(doc);
    writer.updateOperationProgress(action());
    const card = doc.getList('history').get(0) as LoroMap;
    const content = (card.get('items') as LoroList).get(0) as LoroMap;
    content.set('future', { retained: true });
    const item = (content.get('items') as LoroList).get(0) as LoroMap;
    (item.get('target') as LoroMap).set('futureTarget', { retained: true });
    doc.commit();
    const before = doc.toJSON();
    const count = doc.opCount();
    expect(writer.updateOperationProgress(action())).toBe(false);
    expect(doc.opCount()).toBe(count);
    expect(doc.toJSON()).toEqual(before);
    expect(
      writer.updateOperationProgress({ ...action(), statuses: [['child\0input', 'succeeded']] })
    ).toBe(true);
    expect(writer.readStored()[0]).toMatchObject({
      items: [
        {
          future: { retained: true },
          items: [{ status: 'succeeded', target: { futureTarget: { retained: true } } }],
        },
      ],
    });
    expect(writer.updateOperationProgress(action())).toBe(false);
  });

  it.each(['session_chat', 'session_chat_many'] as const)(
    'persists %s progress across real LoroDoc/Mirror snapshot reload without linking completion progressMessageId',
    async (kind) => {
      const doc = new LoroDoc();
      const data = openSessionData(doc);
      const chatOp: StoredLodyOperation = { ...operation(), kind };
      expect(
        await data.commands.applyHistoryAction({
          kind: 'operation-progress',
          operation: chatOp,
          timestamp: '2026-01-01T00:00:00Z',
          statuses: [['child\0input', 'running']],
        })
      ).toEqual({ matched: true });
      const finishedOp: StoredLodyOperation = {
        ...chatOp,
        state: 'finished',
        items: [
          {
            status: 'succeeded',
            target: { sessionId: 'child' as SessionId, userTurnId: 'input' },
            assistantTurnId: 'assistant-1',
            output: { text: 'Reply text' },
          },
        ],
        completion: {
          type: 'result',
          value: {
            items: [
              {
                status: 'succeeded',
                target: { sessionId: 'child' as SessionId, userTurnId: 'input' },
                assistantTurnId: 'assistant-1',
                output: { text: 'Reply text' },
              },
            ],
          },
        },
      };
      expect(
        await data.commands.applyHistoryAction({
          kind: 'operation-progress',
          operation: finishedOp,
          timestamp: '2026-01-01T00:00:01Z',
          statuses: [['child\0input', 'succeeded']],
        })
      ).toEqual({ matched: true });

      const peerDoc = cloneSnapshot(doc);
      const mirror = track(
        createSessionMirror({
          doc: peerDoc,
          initialState: { session: { id: sid }, history: [] },
        })
      );
      const storedHistory = mirror.getState().history;
      expect(storedHistory).toHaveLength(1);
      expect(storedHistory[0]).toMatchObject({
        id: getOperationProgressTurnId(sid, 'op'),
        role: 'system',
        items: [
          {
            type: 'operation_progress',
            operationId: 'op',
            operationKind: kind,
            items: [{ target: { sessionId: 'child', userTurnId: 'input' }, status: 'succeeded' }],
          },
        ],
      });
      expect(findProgressMessageId(storedHistory, finishedOp)).toBeUndefined();
      const completionTurn: SessionEntry = {
        id: 'completion-turn',
        role: 'system',
        timestamp: '2026-01-01T00:00:02Z',
        fileDiff: [],
        items: [
          {
            type: 'operation_completion',
            deliveryId: 'delivery-1',
            operationId: 'op',
            operationKind: kind,
            completion: finishedOp.completion!,
          },
        ],
      };
      const withCompletion = planOperationCompletion(storedHistory, finishedOp, completionTurn);
      const completionItem = withCompletion[1]?.items?.[0];
      expect(completionItem?.type).toBe('operation_completion');
      if (completionItem?.type === 'operation_completion') {
        expect(completionItem.progressMessageId).toBeUndefined();
      }
    }
  );

  it('maps STEER_DELIVERY_UNKNOWN, user_stop, TARGET_TIMEOUT, and non-materialized chat items accurately', () => {
    const target = { sessionId: 'child' as SessionId, userTurnId: 'input' };
    const key = 'child\0input';
    const chatOp = (items: StoredLodyOperation['items']): StoredLodyOperation => ({
      ...operation(),
      kind: 'session_chat_many',
      items,
    });

    expect(
      buildOperationProgressContent(
        chatOp([
          {
            status: 'failed',
            error: { code: 'REVERSE_CHAT_FORBIDDEN', message: 'no reverse chat', retryable: false },
          },
          {
            status: 'failed',
            error: { code: 'INVALID_ITEM', message: 'invalid', retryable: false },
          },
          {
            status: 'failed',
            target,
            error: { code: 'STEER_DELIVERY_UNKNOWN', message: 'uncertain', retryable: false },
          },
        ])
      )
    ).toBeNull();

    const materialized = new Set([key]);
    expect(
      buildOperationProgressContent(
        chatOp([
          {
            status: 'failed',
            target,
            error: { code: 'STEER_DELIVERY_UNKNOWN', message: 'uncertain', retryable: false },
          },
        ]),
        undefined,
        materialized
      )
    ).toEqual({
      type: 'operation_progress',
      operationId: 'op',
      operationKind: 'session_chat_many',
      items: [{ target, status: 'failed' }],
    });
    expect(
      buildOperationProgressContent(
        chatOp([{ status: 'cancelled', cancellationReason: 'user_stop', target }]),
        undefined,
        materialized
      )
    ).toEqual({
      type: 'operation_progress',
      operationId: 'op',
      operationKind: 'session_chat_many',
      items: [{ target, status: 'cancelled' }],
    });
    expect(
      buildOperationProgressContent(
        chatOp([
          {
            status: 'failed',
            target,
            error: { code: 'TARGET_TIMEOUT', message: 'deadline', retryable: false },
          },
        ]),
        undefined,
        materialized
      )
    ).toEqual({
      type: 'operation_progress',
      operationId: 'op',
      operationKind: 'session_chat_many',
      items: [{ target, status: 'created' }],
    });
  });
});
describe('history actions loro', () => {
  const create = () => openSessionData();
  const seed = async (data: SessionData) => {
    for (const t of [row('u', 'user'), row('a'), row('other')]) await data.commands.appendTurn(t);
  };
  it('updates the selected user and keeps status/read paired', async () => {
    const data = create();
    await seed(data);
    await data.commands.applyHistoryAction({
      kind: 'user-status',
      turnId: 'u',
      status: 'pending',
    });
    const before = await data.history.readAll();
    await data.commands.applyHistoryAction({
      kind: 'user-status',
      turnId: 'u',
      status: 'processing',
      deliveredSteer: true,
    });
    const after = await data.history.readAll();
    expect(after[0]).toMatchObject({
      status: 'processing',
      read: true,
      inputConfig: { _lodyDeliveryKind: 'steer' },
    });
    expect(after.slice(1)).toEqual(before.slice(1));
    expect(
      (
        await data.commands.applyHistoryAction({
          kind: 'user-status',
          turnId: 'u',
          status: 'pending',
          requeueUndelivered: true,
        })
      ).matched
    ).toBe(false);
    expect(await data.history.readAll()).toEqual(after);
  });
  it.each(['switch_mode', 'execute'] as const)(
    'merges pending %s review content before the user answers',
    async (kind) => {
      const data = create();
      const preview = [
        { type: 'content' as const, content: { type: 'text' as const, text: '{}' } },
      ];
      const review = [
        {
          type: 'content' as const,
          content: { type: 'text' as const, text: '# Plan\n\nAdd a regression test.' },
        },
        {
          type: 'content' as const,
          content: { type: 'text' as const, text: 'Requesting approval to implement' },
        },
      ];
      await data.commands.appendTurn({
        ...row('a'),
        items: [
          { type: 'tool_call', toolCallId: 'c', kind, status: 'in_progress', content: preview },
        ],
      });
      const request = {
        sessionId: 'acp',
        toolCall: { toolCallId: 'c', content: review },
        options: [{ optionId: 'approve', name: 'Approve', kind: 'allow_once' as const }],
      };
      await data.commands.applyHistoryAction({
        kind: 'permission-request',
        requestId: 'review',
        request,
      });
      const expected = kind === 'switch_mode' ? review : preview;
      expect((await data.history.readAll())[0]?.items?.[0]).toMatchObject({
        content: expected,
        permissionRequest: { requestId: 'review', options: request.options },
      });
      const item = (await data.history.readAll())[0]?.items?.[0];
      expect(item?.type === 'tool_call' && item.permissionRequest?.outcome).toBeUndefined();

      // A request without content must not erase the displayed review.
      await data.commands.applyHistoryAction({
        kind: 'permission-request',
        requestId: 'review',
        request: { ...request, toolCall: { toolCallId: 'c' } },
      });
      expect((await data.history.readAll())[0]?.items?.[0]).toMatchObject({ content: expected });
      await data.commands.respondPermission('review', { outcome: 'cancelled' });
      await data.commands.applyHistoryAction({
        kind: 'permission-request',
        requestId: 'review',
        request: { ...request, toolCall: { toolCallId: 'c', content: preview } },
      });
      expect((await data.history.readAll())[0]?.items?.[0]).toMatchObject({
        content: expected,
        permissionRequest: { outcome: { outcome: 'cancelled' } },
      });
    }
  );
  it('attaches a permission request to the active assistant turn even when a finished turn reused the same toolCallId', async () => {
    const data = create();
    await data.commands.appendTurn({
      ...row('old-assistant'),
      finished: true,
      endedAt: 100,
      items: [{ type: 'tool_call', toolCallId: 'reused-call', status: 'completed' }],
    });
    await data.commands.appendTurn(row('u2', 'user'));
    await data.commands.appendTurn({ ...row('active-assistant'), items: [] });

    const request = {
      sessionId: 'acp',
      toolCall: { toolCallId: 'reused-call', kind: 'execute' as const },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' as const }],
    };
    const outcome = await data.commands.applyHistoryAction({
      kind: 'permission-request',
      requestId: 'req-turn-2',
      request,
    });
    expect(outcome.matched).toBe(true);
    const turns = await data.history.readAll();
    expect(turns[0]?.items?.[0]).toEqual({
      type: 'tool_call',
      toolCallId: 'reused-call',
      status: 'completed',
    });
    expect(turns[2]?.items).toMatchObject([
      {
        type: 'tool_call',
        toolCallId: 'reused-call',
        permissionRequest: { requestId: 'req-turn-2', options: request.options },
      },
    ]);

    // In-turn updates on the active turn still enrich the existing active tool call.
    const followUp = await data.commands.applyHistoryAction({
      kind: 'permission-request',
      requestId: 'req-turn-2',
      request: {
        ...request,
        toolCall: { toolCallId: 'reused-call', title: 'Updated active tool title' },
      },
    });
    expect(followUp.matched).toBe(true);
    expect((await data.history.readAll())[2]?.items?.[0]).toMatchObject({
      type: 'tool_call',
      toolCallId: 'reused-call',
      title: 'Updated active tool title',
    });
    data.dispose();
  });
  it('routes fallback permissions past queued user tail and only targets finalized entries with finalized-continuation', async () => {
    const data = create();
    const applyPerm = (
      requestId: string,
      toolCallId: string,
      target?: { mode: 'active' | 'finalized-continuation'; assistantEntryId: string }
    ) =>
      data.commands
        .applyHistoryAction({
          kind: 'permission-request',
          requestId,
          request: {
            sessionId: 'acp',
            toolCall: { toolCallId, title: 'Bash', kind: 'execute' },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
          },
          ...(target ? { target } : {}),
        })
        .then((r) => r.matched);

    await data.commands.appendTurn({
      ...row('earlier-finished'),
      finished: true,
      endedAt: 50,
      items: [{ type: 'tool_call', toolCallId: 'tc-bg', status: 'completed' }],
    });
    await data.commands.appendTurn(row('u1', 'user'));
    await data.commands.appendTurn({
      ...row('current-assistant'),
      items: [{ type: 'tool_call', toolCallId: 'tc-bg', status: 'pending' }],
    });
    await data.commands.appendTurn({ ...row('u2-queued', 'user'), status: 'pending' });

    // Walks past queued user turn while latest assistant is active.
    expect(await applyPerm('req-queued', 'tc-queued')).toBe(true);

    // Once finalized: unaddressed fallback and active mode refuse; finalized-continuation attaches
    // both to existing tool_call and missing-tool fallback without touching earlier finished entries.
    await data.commands.applyHistoryAction({
      kind: 'finish-assistant',
      turnId: 'current-assistant',
      endedAt: 100,
    });
    expect(await applyPerm('req-late', 'tc-late')).toBe(false);
    expect(
      await applyPerm('req-active-mode', 'tc-bg', {
        mode: 'active',
        assistantEntryId: 'current-assistant',
      })
    ).toBe(false);

    const target = {
      mode: 'finalized-continuation',
      assistantEntryId: 'current-assistant',
    } as const;
    expect(await applyPerm('req-bg', 'tc-bg', target)).toBe(true);
    expect(await applyPerm('req-bg-new', 'tc-bg-new', target)).toBe(true);

    const turns = await data.history.readAll();
    expect(turns[0]?.items?.[0]).toEqual({
      type: 'tool_call',
      toolCallId: 'tc-bg',
      status: 'completed',
    });
    expect(turns[2]?.items).toMatchObject([
      { toolCallId: 'tc-bg', permissionRequest: { requestId: 'req-bg' } },
      { toolCallId: 'tc-queued', permissionRequest: { requestId: 'req-queued' } },
      { toolCallId: 'tc-bg-new', permissionRequest: { requestId: 'req-bg-new' } },
    ]);
    data.dispose();
  });
  it('finishes only the requested assistant and preserves its original end time', async () => {
    const data = create();
    await seed(data);
    await data.commands.applyHistoryAction({
      kind: 'finish-assistant',
      turnId: 'a',
      endedAt: 42,
    });
    await data.commands.applyHistoryAction({
      kind: 'finish-assistant',
      turnId: 'a',
      endedAt: 99,
    });
    const history = await data.history.readAll();
    expect(history[1]).toMatchObject({ finished: true, endedAt: 42 });
    expect(history[2]?.finished).toBeUndefined();
  });
  it('sums token usage on the selected assistant, across finish and reopen', async () => {
    const data = create();
    await seed(data);
    const usage = (inputTokens: number, cacheReadInputTokens = 0) => ({
      inputTokens,
      outputTokens: 5,
      cacheReadInputTokens,
      cacheCreationInputTokens: 1,
      reasoningOutputTokens: 2,
    });
    await data.commands.applyHistoryAction({
      kind: 'assistant-token-usage',
      turnId: 'a',
      add: usage(10, 1000),
    });
    await data.commands.applyHistoryAction({
      kind: 'finish-assistant',
      turnId: 'a',
      endedAt: 42,
    });
    // A late report after finalization adds instead of replacing.
    await data.commands.applyHistoryAction({
      kind: 'assistant-token-usage',
      turnId: 'a',
      add: usage(3),
    });
    const history = await data.history.readAll();
    expect(history[1]?.tokenUsage).toEqual({
      inputTokens: 13,
      outputTokens: 10,
      cacheReadInputTokens: 1000,
      cacheCreationInputTokens: 2,
      reasoningOutputTokens: 4,
    });
    expect(history[2]?.tokenUsage).toBeUndefined();
    expect(
      (
        await data.commands.applyHistoryAction({
          kind: 'assistant-token-usage',
          turnId: 'u',
          add: usage(1),
        })
      ).matched
    ).toBe(false);
  });
  it('sums a known per-turn cost and keeps mixed unknown costs unknown', async () => {
    const data = create();
    await seed(data);
    const usage = (inputTokens: number, costUSD: number | null | undefined) => ({
      inputTokens,
      outputTokens: 5,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 1,
      reasoningOutputTokens: 2,
      ...(costUSD !== undefined ? { costUSD } : {}),
    });
    await data.commands.applyHistoryAction({
      kind: 'assistant-token-usage',
      turnId: 'a',
      add: usage(10, 0.5),
    });
    await data.commands.applyHistoryAction({
      kind: 'assistant-token-usage',
      turnId: 'a',
      add: usage(3, 0.25),
    });
    expect((await data.history.readAll())[1]?.tokenUsage).toMatchObject({ costUSD: 0.75 });

    // Once a contribution has no tariff, the turn total is unknown rather than partial.
    await data.commands.applyHistoryAction({
      kind: 'assistant-token-usage',
      turnId: 'a',
      add: usage(1, undefined),
    });
    await data.commands.applyHistoryAction({
      kind: 'assistant-token-usage',
      turnId: 'a',
      add: usage(1, 0.1),
    });
    expect((await data.history.readAll())[1]?.tokenUsage).toMatchObject({ costUSD: null });
  });
});

describe('user status on duplicate turn copies', () => {
  const withCopies = async (...statuses: SessionTurnStatus[]) => {
    const data = openSessionData();
    // Concurrent queue promotion and queued steering can store one turn twice.
    for (const status of statuses) await data.commands.appendTurn({ ...row('u', 'user'), status });
    await data.commands.appendTurn(row('next', 'user'));
    const copies = async () =>
      (await data.history.readAll())
        .filter((turn) => turn.id === 'u')
        .map((turn) => [turn.status, turn.inputConfig?._lodyDeliveryKind ?? null]);
    return { data, copies };
  };

  it('keeps every copy in step without regressing a settled one', async () => {
    const { data, copies } = await withCopies('pending', 'pending_apply');
    await data.commands.applyHistoryAction({ kind: 'user-status', turnId: 'u', status: 'handled' });
    expect(await copies()).toEqual([
      ['handled', null],
      ['handled', null],
    ]);

    const settled = await withCopies('handled', 'pending');
    await settled.data.commands.applyHistoryAction({
      kind: 'user-status',
      turnId: 'u',
      status: 'processing',
    });
    expect(await settled.copies()).toEqual([
      ['handled', null],
      ['processing', null],
    ]);
  });

  it('reaches copies stored after its first lookup, wherever and however they arrive', async () => {
    const doc = new LoroDoc();
    const data = openSessionData(doc);
    await data.commands.appendTurn({ ...row('u', 'user'), status: 'pending' });
    await data.commands.appendTurn({ ...row('other', 'user'), status: 'pending' });
    const status = async (next: SessionTurnStatus) =>
      data.commands.applyHistoryAction({ kind: 'user-status', turnId: 'u', status: next });
    const copies = async () =>
      (await data.history.readAll()).filter((turn) => turn.id === 'u').map((turn) => turn.status);
    await status('seen');
    expect(await copies()).toEqual(['seen']);

    const peerEdit = (edit: (history: LoroList) => void) => {
      const peer = cloneSnapshot(doc);
      edit(peer.getList('history'));
      peer.commit();
      doc.import(peer.export({ mode: 'update', from: doc.oplogVersion() }));
    };
    peerEdit((history) => (history.get(1) as LoroMap).set('id', 'u'));
    await status('processing');
    expect(await copies()).toEqual(['processing', 'processing']);
    peerEdit((history) => {
      const head = history.insertContainer(0, new LoroMap());
      for (const [key, value] of Object.entries({ ...row('u', 'user'), status: 'pending' }))
        if (typeof value !== 'object') head.set(key, value as never);
    });
    await status('processing');
    expect(await copies()).toEqual(['processing', 'processing', 'processing']);

    await data.commands.appendTurn({ ...row('u', 'user'), status: 'pending' });
    const open = doc.getList('history').insertContainer(1, new LoroMap());
    for (const [key, value] of Object.entries({ ...row('u', 'user'), status: 'pending' }))
      if (typeof value !== 'object') open.set(key, value as never);
    await status('handled');
    expect(await copies()).toEqual(['handled', 'handled', 'handled', 'handled', 'handled']);
  });

  it('still finds a turn the directory cannot describe after a complete directory read', async () => {
    const doc = new LoroDoc();
    const data = openSessionData(doc);
    await data.commands.appendTurn({ ...row('a', 'user'), status: 'pending' });
    doc.getList('history').insertContainer(1, new LoroMap()).set('id', 'unreadable');
    doc.commit();
    expect(data.history.readDirectory(0, 10).map((entry) => entry.state)).toEqual([
      'ready',
      'invalid',
    ]);
    expect(data.history.readTurn('unreadable').state).not.toBe('missing');
    expect(data.history.readTurn('absent').state).toBe('missing');
  });

  it('still finds an invalid tail row after a tail-paged directory read', async () => {
    const doc = new LoroDoc();
    const data = openSessionData(doc);
    await data.commands.appendTurn({ ...row('t1', 'user'), status: 'handled' });
    await data.commands.appendTurn({ ...row('t2', 'user'), status: 'handled' });
    await data.commands.appendTurn({ ...row('t3', 'user'), status: 'handled' });
    doc.getList('history').insertContainer(3, new LoroMap()).set('id', 'unreadable-tail');
    doc.commit();

    const page = await data.history.readLatestDirectoryPage(2);
    expect(page.startPosition).toBe(2);
    expect(page.rows.map((entry) => entry.state)).toEqual(['ready', 'invalid']);
    expect(data.history.readTurn('unreadable-tail').state).not.toBe('missing');
    expect(data.history.readTurn('t1').state).toBe('ready');
  });

  it('does not return a stale turn position to subscribers registered before createLoroSessionData', async () => {
    const doc = new LoroDoc();
    let observedOldState: string | undefined;
    let observedNewState: string | undefined;
    let data: ReturnType<typeof createLoroSessionData> | undefined;
    let armCheck = false;

    // Registered before createLoroSessionData (mirroring ConversationSession / SessionDocument).
    doc.subscribe(() => {
      if (!armCheck || !data) return;
      observedOldState = data.history.readTurn('t3').state;
      observedNewState = data.history.readTurn('t3-replaced').state;
    });

    data = openSessionData(doc);
    await data.commands.appendTurn({ ...row('t1', 'user'), status: 'handled' });
    await data.commands.appendTurn({ ...row('t2', 'user'), status: 'handled' });
    await data.commands.appendTurn({ ...row('t3', 'user'), status: 'pending' });

    // Seed tail positions without warming the full HistoryIdIndex.
    expect((await data.history.readLatestDirectoryPage(2)).startPosition).toBe(1);

    armCheck = true;
    const list = doc.getList('history');
    list.delete(2, 1);
    const replacement = list.insertContainer(2, new LoroMap());
    for (const [key, value] of Object.entries({ ...row('t3-replaced', 'user'), status: 'pending' }))
      if (typeof value !== 'object') replacement.set(key, value as never);
    doc.commit();

    expect(observedOldState).toBe('missing');
    expect(observedNewState).toBe('ready');
  });

  it('projects a steer verdict from the last copy onto steer-state copies only', async () => {
    const projection = {
      kind: 'user-status',
      turnId: 'u',
      status: 'handled',
      steerProjection: true,
      deliveredSteer: true,
    } as const;
    const { data, copies } = await withCopies('processing', 'pending', 'pending_apply');
    expect((await data.commands.applyHistoryAction(projection)).matched).toBe(true);
    expect(await copies()).toEqual([
      ['handled', 'steer'],
      ['pending', null],
      ['handled', 'steer'],
    ]);

    const settled = await withCopies('pending_apply', 'canceled');
    expect((await settled.data.commands.applyHistoryAction(projection)).matched).toBe(false);
    expect(await settled.copies()).toEqual([
      ['pending_apply', null],
      ['canceled', null],
    ]);
  });

  it.each([
    ['requeueUndelivered', { requeueUndelivered: true }],
    ['onlyPendingApply', { onlyPendingApply: true }],
  ] as const)('%s is vetoed by any started or settled copy', async (_name, flag) => {
    const requeue = { kind: 'user-status', turnId: 'u', status: 'pending', ...flag } as const;
    for (const blocker of ['processing', 'handled'] as const) {
      // The last copy alone would allow it, but the earlier copy already ran.
      const { data, copies } = await withCopies(blocker, 'pending_apply');
      expect((await data.commands.applyHistoryAction(requeue)).matched).toBe(false);
      expect(await copies()).toEqual([
        [blocker, null],
        ['pending_apply', null],
      ]);
    }

    const { data, copies } = await withCopies('pending_apply', 'pending_apply');
    expect((await data.commands.applyHistoryAction(requeue)).matched).toBe(true);
    expect(await copies()).toEqual([
      ['pending', null],
      ['pending', null],
    ]);
  });

  it('settles unclaimed input only while every copy still awaits a start', async () => {
    const settle = {
      kind: 'user-status',
      turnId: 'u',
      status: 'canceled',
      onlyAwaitingStart: true,
    } as const;
    const unclaimed = await withCopies('pending', 'seen');
    expect((await unclaimed.data.commands.applyHistoryAction(settle)).matched).toBe(true);
    expect(await unclaimed.copies()).toEqual([
      ['canceled', null],
      ['canceled', null],
    ]);
    for (const claimed of ['processing', 'handled', 'pending_apply'] as const) {
      const { data, copies } = await withCopies(claimed, 'pending');
      expect((await data.commands.applyHistoryAction(settle)).matched).toBe(false);
      expect(await copies()).toEqual([
        [claimed, null],
        ['pending', null],
      ]);
    }
  });
});

it('business full reads preserve normalization without rewriting opaque stored history', async () => {
  const doc = new LoroDoc();
  const list = doc.getList('history');
  list.insert(0, null);
  list.insert(1, {
    ...row('u', 'user'),
    inputConfig: { prompt: '  hello  ', mcpServerIds: [], future: 'keep' },
  });
  doc.commit();
  const data = openSessionData(doc);
  const before = doc.toJSON();
  const version = doc.version().toJSON();
  const projected = await readSessionHistory(data.history);
  expect(projected).toHaveLength(1);
  expect(projected[0]?.inputConfig).toMatchObject({ prompt: 'hello', mcpServerIds: [] });
  expect(projected[0]?.inputConfig).not.toHaveProperty('future');
  expect(await data.history.readAll()).toEqual(before.history);
  expect(doc.toJSON()).toEqual(before);
  expect(doc.version().toJSON()).toEqual(version);
});

it.each(['handled', 'failed', 'canceled', 'delivery_unknown'] as const)(
  'late steer projection cannot resurrect %s across peer import',
  async (status) => {
    const doc = new LoroDoc();
    const data = openSessionData(doc);
    await data.commands.appendTurn({ ...row('guide', 'user'), status: 'pending_apply' });
    await data.commands.applyHistoryAction({
      kind: 'user-status',
      turnId: 'guide',
      status,
      steerProjection: true,
    });
    const peer = cloneSnapshot(doc);
    const imported = openSessionData(peer);
    const result = await imported.commands.applyHistoryAction({
      kind: 'user-status',
      turnId: 'guide',
      status: 'processing',
      steerProjection: true,
      deliveredSteer: true,
    });
    expect(result.matched).toBe(false);
    expect(await imported.history.readTurn('guide')).toMatchObject({
      state: 'ready',
      turn: { status },
    });
  }
);

it('updates one matching batch receipt while preserving the original user input and other batches', async () => {
  const data = openSessionData();
  const input = {
    ...row('user', 'user'),
    inputConfig: { prompt: 'current request', chainDepth: 0 },
  };
  await data.commands.appendTurn(input);
  for (const id of ['one', 'two'])
    await data.commands.appendTurn({
      ...row(id, 'system'),
      items: [
        {
          type: 'operation_completion_batch',
          batchId:
            id === 'one'
              ? '00000000-0000-4000-8000-000000000001'
              : '00000000-0000-4000-8000-000000000002',
          memberCount: 8,
          deliveryStatus: 'prepared',
        },
      ],
    });
  expect(
    (
      await data.commands.applyHistoryAction({
        kind: 'operation-batch-status',
        turnId: 'one',
        batchId: 'wrong',
        status: 'unknown',
      })
    ).matched
  ).toBe(false);
  await data.commands.applyHistoryAction({
    kind: 'operation-batch-status',
    turnId: 'one',
    batchId: '00000000-0000-4000-8000-000000000001',
    status: 'unknown',
  });
  const history = await data.history.readAll();
  expect(history[0]).toEqual(input);
  expect(history[1]?.items?.[0]).toMatchObject({
    batchId: '00000000-0000-4000-8000-000000000001',
    deliveryStatus: 'unknown',
  });
  expect(history[2]?.items?.[0]).toMatchObject({
    batchId: '00000000-0000-4000-8000-000000000002',
    deliveryStatus: 'prepared',
  });
  expect(
    (
      await data.commands.applyHistoryAction({
        kind: 'operation-batch-status',
        turnId: 'one',
        batchId: '00000000-0000-4000-8000-000000000001',
        status: 'unknown',
      })
    ).matched
  ).toBe(false);
});

it('keeps manual Stop provenance on the exact user turn across peer import and shallow output reads', async () => {
  const doc = new LoroDoc();
  const data = openSessionData(doc);
  await data.commands.appendTurn({ ...row('stopped', 'user'), status: 'processing' });
  await data.commands.appendTurn({ ...row('other', 'user'), status: 'pending' });
  await data.commands.applyHistoryAction({
    kind: 'user-status',
    turnId: 'stopped',
    status: 'canceled',
    cancellationReason: 'user_stop',
  });
  const peer = cloneSnapshot(doc);
  const copy = openSessionData(peer);
  expect((await copy.history.readTurnOutput('stopped'))[0]).toMatchObject({
    id: 'stopped',
    status: 'canceled',
    cancellationReason: 'user_stop',
  });
  expect(await copy.history.readTurn('other')).toMatchObject({
    state: 'ready',
    turn: { status: 'pending' },
  });
  expect(await copy.history.readTurn('other')).not.toHaveProperty('turn.cancellationReason');
});

it('keeps update-interruption provenance on the user turn so peers can offer Continue', async () => {
  const doc = new LoroDoc();
  const data = openSessionData(doc);
  await data.commands.appendTurn({ ...row('interrupted', 'user'), status: 'processing' });
  await data.commands.applyHistoryAction({
    kind: 'user-status',
    turnId: 'interrupted',
    status: 'canceled',
    cancellationReason: 'machine_update',
  });
  const peer = cloneSnapshot(doc);
  const copy = openSessionData(peer);
  expect((await copy.history.readTurnOutput('interrupted'))[0]).toMatchObject({
    status: 'canceled',
    cancellationReason: 'machine_update',
  });
  expect(await copy.history.readTurn('interrupted')).toMatchObject({
    turn: { cancellationReason: 'machine_update' },
  });
});

it('syncs bot bubble replies, originThreadId progress, threadRoots, and action resolutions across snapshots, and normalizes/matches proactive cards', async () => {
  expect(
    parseBotAnchorId(
      formatBotAnchorId({
        kind: 'bot_bubble',
        turnId: 'assistant:550e8400-e29b-41d4-a716-446655440000',
        bubbleId: 'b-root-uuid',
      })
    )
  ).toEqual({
    kind: 'bot_bubble',
    turnId: 'assistant:550e8400-e29b-41d4-a716-446655440000',
    bubbleId: 'b-root-uuid',
  });
  expect(parseBotAnchorId('bubble:assistant:goal:resume:synthetic:b-2')).toEqual({
    kind: 'bot_bubble',
    turnId: 'assistant:goal:resume:synthetic',
    bubbleId: 'b-2',
  });
  expect(
    parseBotAnchorId(
      formatBotAnchorId({
        kind: 'inbox_card',
        cardId: 'card-pr-42',
      })
    )
  ).toEqual({
    kind: 'inbox_card',
    cardId: 'card-pr-42',
  });

  const doc = new LoroDoc();
  const data = openSessionData(doc);
  const replyToRoot = {
    target: {
      kind: 'bot_bubble' as const,
      turnId: 'assistant:root-turn',
      bubbleId: 'b-root',
    },
    threadRootId: 'bubble:assistant:root-turn:b-root',
    author: 'bot' as const,
    previewText: '旧链接保留多久？',
  };

  await data.commands.appendTurn({
    id: 'user-reply-1',
    role: 'user',
    timestamp: '2026-11-21T00:00:01.000Z',
    threadRoots: 'bubble:assistant:root-turn:b-root',
    inputConfig: {
      prompt: '保留 7 天',
      inputBlocks: [{ type: 'text', text: '保留 7 天' }],
      cliType: 'builtin',
      agentType: 'claude',
      replyTo: replyToRoot,
    },
    items: [{ type: 'text', text: '保留 7 天' }],
  });

  await data.commands.appendTurn({
    id: 'assistant:user-reply-1',
    role: 'assistant',
    timestamp: '2026-11-21T00:00:02.000Z',
    items: [],
  });
  await data.commands.applyHistoryAction({
    kind: 'bot-output',
    turnId: 'assistant:user-reply-1',
    output: {
      kind: 'message',
      id: 'b-reply-a',
      body: '已转告子任务继续处理。',
      replyTo: {
        target: { kind: 'user_turn', turnId: 'user-reply-1' },
        threadRootId: 'bubble:assistant:root-turn:b-root',
        author: 'user',
        previewText: '保留 7 天',
      },
      linkedSessionIds: ['child-task-1' as SessionId],
      createdAt: 1001,
    },
  });
  await data.commands.applyHistoryAction({
    kind: 'bot-output',
    turnId: 'assistant:user-reply-1',
    output: {
      kind: 'message',
      id: 'b-reply-b',
      body: '另一条话串的任务也已完成。',
      replyTo: {
        target: {
          kind: 'bot_bubble',
          turnId: 'assistant:other-turn',
          bubbleId: 'b-other',
        },
        threadRootId: 'bubble:assistant:other-turn:b-other',
        author: 'bot',
        previewText: '另一条话串',
      },
      createdAt: 1002,
    },
  });

  await data.commands.applyHistoryAction({
    kind: 'operation-progress',
    operation: makeOperation({
      operationId: 'op-thread-a',
      kind: 'session_create',
      fingerprint: 'synthetic-thread',
      frozenContinuationConfig: {
        inputConfig: {},
        originThreadId: 'bubble:assistant:other-turn:b-other',
      },
      createdAt: '2026-11-21T00:00:03.000Z',
      deadlineAt: '2026-11-22T00:00:03.000Z',
      items: [
        {
          status: 'active',
          inputDurable: true,
          target: { sessionId: 'child-task-2' as SessionId, userTurnId: 'u-2' },
        },
      ],
    }),
    timestamp: '2026-11-21T00:00:03.000Z',
    statuses: [['child-task-2\0u-2', 'running']],
  });

  const peer = cloneSnapshot(doc);
  const copy = openSessionData(peer);

  const directory = await copy.history.readDirectory(0, 10);
  expect(
    directory.map((row) => ({
      threadRoots: row.state === 'ready' ? row.scalars.threadRoots : undefined,
    }))
  ).toEqual([
    { threadRoots: 'bubble:assistant:root-turn:b-root' },
    { threadRoots: 'bubble:assistant:root-turn:b-root\nbubble:assistant:other-turn:b-other' },
    { threadRoots: 'bubble:assistant:other-turn:b-other' },
  ]);

  const userTurn = await copy.history.readTurn('user-reply-1');
  expect(userTurn).toMatchObject({
    state: 'ready',
    turn: {
      threadRoots: 'bubble:assistant:root-turn:b-root',
      inputConfig: { replyTo: replyToRoot },
    },
  });

  const assistantTurn = await copy.history.readTurn('assistant:user-reply-1');
  expect(assistantTurn).toMatchObject({
    state: 'ready',
    turn: {
      threadRoots: 'bubble:assistant:root-turn:b-root\nbubble:assistant:other-turn:b-other',
      items: [
        {
          type: 'bot_message',
          id: 'b-reply-a',
          linkedSessionIds: ['child-task-1'],
          replyTo: { threadRootId: 'bubble:assistant:root-turn:b-root' },
        },
        {
          type: 'bot_message',
          id: 'b-reply-b',
          replyTo: { threadRootId: 'bubble:assistant:other-turn:b-other' },
        },
      ],
    },
  });

  await data.commands.applyHistoryAction({
    kind: 'bot-output',
    turnId: 'assistant:user-reply-1',
    output: {
      kind: 'message',
      id: 'b-actions',
      body: 'PR 已就绪，选择下一步操作：',
      card: {
        title: 'PR 下一步操作',
        actions: [
          {
            id: 'act-merge',
            label: 'Rebase 合并',
            tone: 'primary',
            source: 'agent',
            intent: {
              kind: 'client_command',
              command: 'github.pr_merge',
              params: { sessionId: 'child-task-1', method: 'rebase' },
            },
          },
          {
            id: 'act-create-pr',
            label: '帮子任务创建 PR',
            source: 'agent',
            intent: {
              kind: 'session_dispatch',
              sessionId: 'child-task-2' as SessionId,
              prompt: '请提交分支并创建 PR',
              mode: 'send',
            },
          },
        ],
      },
      createdAt: 1005,
    },
  });

  const resolvedRes = await data.commands.applyHistoryAction({
    kind: 'bot-action-resolved',
    turnId: 'assistant:user-reply-1',
    bubbleId: 'b-actions',
    actionId: 'act-create-pr',
    resolution: {
      status: 'executed',
      resolvedAt: 2000,
      summary: '已派发创建 PR',
    },
  });
  expect(resolvedRes.matched).toBe(true);

  const copy2 = openSessionData(cloneSnapshot(doc));
  const updatedAssistant = await copy2.history.readTurn('assistant:user-reply-1');
  expect(updatedAssistant).toMatchObject({
    state: 'ready',
    turn: {
      items: [
        { id: 'b-reply-a' },
        { id: 'b-reply-b' },
        {
          type: 'bot_message',
          id: 'b-actions',
          card: {
            title: 'PR 下一步操作',
            actions: [
              { id: 'act-merge', label: 'Rebase 合并' },
              { id: 'act-create-pr', label: '帮子任务创建 PR' },
            ],
          },
          actionResolutions: {
            'act-create-pr': {
              status: 'executed',
              resolvedAt: 2000,
              summary: '已派发创建 PR',
            },
          },
        },
      ],
    },
  });

  await data.commands.applyHistoryAction({
    kind: 'upsert-turn',
    turn: {
      id: 'trigger-receipt:rcpt_1',
      role: 'system',
      timestamp: '2026-06-01T00:01:00.000Z',
      fileDiff: [],
      items: [
        {
          type: 'system_notice',
          name: 'bot_trigger_receipt',
          meta: {
            receiptId: 'rcpt_1',
            triggerId: 'trg_gh',
            pluginId: 'github',
            triggerTitle: 'GitHub · acme/app',
            workItemId: 'trg_gh_1',
            contextSessionId: 'ctx-1' as SessionId,
            outcome: 'needs_decision',
            eventCount: 1,
            summary: 'Issue #42 opened',
            deliveryError: 'oc_eng: token expired',
            createdAt: 3000,
          },
        },
      ],
    },
  });
  const receiptDismiss = await data.commands.applyHistoryAction({
    kind: 'bot-action-resolved',
    turnId: 'trigger-receipt:rcpt_1',
    bubbleId: 'rcpt_1',
    actionId: '__dismiss__',
    resolution: { status: 'dismissed', resolvedAt: 3100 },
  });
  expect(receiptDismiss.matched).toBe(true);
  const receiptDismissDup = await data.commands.applyHistoryAction({
    kind: 'bot-action-resolved',
    turnId: 'trigger-receipt:rcpt_1',
    bubbleId: 'rcpt_1',
    actionId: '__dismiss__',
    resolution: { status: 'dismissed', resolvedAt: 3200 },
  });
  expect(receiptDismissDup.matched).toBe(true);
  const receiptCopy = openSessionData(cloneSnapshot(doc));
  const updatedReceipt = await receiptCopy.history.readTurn('trigger-receipt:rcpt_1');
  expect(updatedReceipt).toMatchObject({
    state: 'ready',
    turn: {
      role: 'system',
      items: [
        {
          type: 'system_notice',
          name: 'bot_trigger_receipt',
          meta: {
            receiptId: 'rcpt_1',
            deliveryError: 'oc_eng: token expired',
            actionResolutions: {
              __dismiss__: { status: 'dismissed', resolvedAt: 3100 },
            },
          },
        },
      ],
    },
  });

  expect(
    computeBotActionDedupKey({
      id: 'a1',
      label: 'Rebase 合并',
      intent: {
        kind: 'client_command',
        command: 'github.pr_merge',
        params: { sessionId: 'lody://session/child-task-1?workspace=ws' },
      },
    })
  ).toBe('pr.merge:child-task-1');
  expect(
    computeBotActionDedupKey({
      id: 'a2',
      label: '创建 PR',
      intent: {
        kind: 'session_dispatch',
        sessionId: 'child-task-2' as SessionId,
        prompt: 'push and create a pull request',
      },
    })
  ).toBe('pr.create:child-task-2');
  expect(
    normalizeBotActionSpecs([
      {
        id: 'known',
        label: 'Keep 7 days',
        intent: { kind: 'bot_prompt', prompt: 'Keep 7 days' },
      },
      {
        id: 'future-unknown',
        label: 'Future Teleport',
        intent: { kind: 'future_quantum_leap', target: 'mars' },
      },
    ])
  ).toEqual([
    {
      id: 'known',
      label: 'Keep 7 days',
      intent: { kind: 'bot_prompt', prompt: 'Keep 7 days' },
    },
  ]);

  const cardWrite = await data.commands.applyHistoryAction({
    kind: 'bot-output',
    turnId: 'assistant:user-reply-1',
    output: {
      kind: 'message',
      id: 'b-card-only',
      body: '',
      card: {
        kind: 'next_step',
        title: 'iOS 输入框配置同步问题已定位',
        summary: '冷启动读取后未订阅机器能力更新，建议直接安排修复并提 PR。',
        actions: [
          {
            id: 'card-act-1',
            label: '让天才程序员修复并创建 PR',
            description: '在现有排查会话上实现修复、补测试并提 PR。',
            tone: 'primary',
            intent: {
              kind: 'session_dispatch',
              sessionId: 'child-task-1' as SessionId,
              prompt: '请修复该问题并创建 PR',
              mode: 'send',
            },
          },
        ],
      },
      createdAt: 2200,
    },
  });
  expect(cardWrite.matched).toBe(true);

  const copy3 = openSessionData(cloneSnapshot(doc));
  const assistantWithCard = await copy3.history.readTurn('assistant:user-reply-1');
  expect(assistantWithCard).toMatchObject({
    state: 'ready',
    turn: {
      items: expect.arrayContaining([
        expect.objectContaining({
          type: 'bot_message',
          id: 'b-card-only',
          body: '',
          card: {
            kind: 'next_step',
            title: 'iOS 输入框配置同步问题已定位',
            summary: '冷启动读取后未订阅机器能力更新，建议直接安排修复并提 PR。',
            actions: [
              expect.objectContaining({
                id: 'card-act-1',
                label: '让天才程序员修复并创建 PR',
              }),
            ],
          },
        }),
      ]),
    },
  });

  expect(
    normalizeBotProactiveCard({
      kind: 'review_ready',
      title: 'PR ready',
      actions: [
        {
          id: 'ok-1',
          label: 'Merge',
          intent: { kind: 'client_command', command: 'github.pr_merge', params: {} },
        },
        {
          id: 'future-2',
          label: 'Future',
          intent: { kind: 'unknown_future_intent' },
        },
      ],
    })
  ).toEqual({
    kind: 'review_ready',
    title: 'PR ready',
    actions: [
      {
        id: 'ok-1',
        label: 'Merge',
        intent: { kind: 'client_command', command: 'github.pr_merge', params: {} },
      },
    ],
  });

  const openCards = [
    {
      key: 't3\0card-speed',
      turnId: 't3',
      bubbleId: 'card-speed',
      cardTitle: 'Composer 单闪电与双闪电已可预览',
      taskTitles: ['修复 Lody composer 速度图标'],
      prNumbers: [2631],
    },
    {
      key: 't4\0card-avatar',
      turnId: 't4',
      bubbleId: 'card-avatar',
      isImmediatelyPrecedingTurn: true,
      cardTitle: '10 种 Lottie 头像可离线试玩',
      cardSummary: '水母是默认角色，已可导出选中头像。',
      taskTitles: ['Lody 水生动物 Lottie 可定制头像'],
    },
  ];
  expect(
    matchUserMessageToOpenBotCards({
      text: '头像的效果有一些粗糙，你让它可以先生成图片给我看',
      openCards,
    })
  ).toEqual(['t4\0card-avatar']);
  expect(
    matchUserMessageToOpenBotCards({
      text: '把 #2631 先合并了吧',
      openCards,
    })
  ).toEqual(['t3\0card-speed']);
  expect(
    matchUserMessageToOpenBotCards({
      text: '好，就按推荐的执行',
      openCards,
    })
  ).toEqual(['t4\0card-avatar']);
});

it('records and replaces bot_reaction items per target turn on open assistant turns', async () => {
  const doc = new LoroDoc();
  const data = openSessionData(doc);
  await data.commands.appendTurn({
    id: 'assistant:u-react-1',
    role: 'assistant',
    timestamp: '2026-12-07T00:00:01.000Z',
    items: [],
  });

  await data.commands.applyHistoryAction({
    kind: 'bot-output',
    turnId: 'assistant:u-react-1',
    output: { kind: 'reaction', emoji: '👀', createdAt: 100 },
  });
  await data.commands.applyHistoryAction({
    kind: 'bot-output',
    turnId: 'assistant:u-react-1',
    output: { kind: 'reaction', emoji: '🫡', createdAt: 200 },
  });
  await data.commands.applyHistoryAction({
    kind: 'bot-output',
    turnId: 'assistant:u-react-1',
    output: { kind: 'reaction', emoji: '👌', targetTurnId: 'u-other', createdAt: 300 },
  });

  const stored = data.history.readTurn('assistant:u-react-1');
  expect(stored.state).toBe('ready');
  if (stored.state !== 'ready') throw new Error('Expected ready turn');
  expect(stored.turn.items).toEqual([
    { type: 'bot_reaction', emoji: '🫡', createdAt: 200 },
    { type: 'bot_reaction', emoji: '👌', targetTurnId: 'u-other', createdAt: 300 },
  ]);
});

it('allows garbage collection of LoroDocs indexed by historyIdIndex', async () => {
  v8.setFlagsFromString('--expose_gc');
  const gc = vm.runInNewContext('gc') as () => void;
  const count = 8;
  let collected = 0;
  const registry = new FinalizationRegistry<number>(() => {
    collected += 1;
  });
  const createIndexedDocs = (): WeakRef<LoroDoc>[] => {
    const refs: WeakRef<LoroDoc>[] = [];
    for (let i = 0; i < count; i += 1) {
      const doc = new LoroDoc();
      const writer = createHistoryWriter(doc);
      writer.append(row(`t-${i}`, 'user'));
      const data = createLoroSessionData({ sessionId: sid, doc });
      expect(data.history.readTurn(`t-${i}`)).toMatchObject({ state: 'ready' });
      writer.append(row(`t-${i}-next`, 'assistant'));
      expect(data.history.readTurn(`t-${i}-next`)).toMatchObject({ state: 'ready' });
      data.dispose();
      registry.register(doc, i);
      refs.push(new WeakRef(doc));
    }
    return refs;
  };
  for (let i = 0; i < 4; i += 1) {
    gc();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  reclaimGlobalMemory(0);
  const baselineLiveDocs = globalMemoryStats().liveDocCount;
  const refs = createIndexedDocs();
  for (let i = 0; i < 30; i += 1) {
    gc();
    await new Promise<void>((resolve) => setImmediate(resolve));
    reclaimGlobalMemory(0);
    if (collected === count && globalMemoryStats().liveDocCount <= baselineLiveDocs) break;
  }
  expect(collected).toBe(count);
  expect(refs.every((ref) => ref.deref() === undefined)).toBe(true);
  expect(globalMemoryStats().liveDocCount).toBeLessThanOrEqual(baselineLiveDocs);
});
