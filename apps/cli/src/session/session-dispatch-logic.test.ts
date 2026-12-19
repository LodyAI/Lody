import { createHistoryWriter } from '@lody/shared/history-writer';
import { describe, expect, it } from 'vitest';
import {
  SessionStatusFactory,
  getPendingUserTurnActivationId,
  hasPendingUserTurnActivation,
  type MachineId,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import {
  findNextDispatchableUserTurn,
  resolveSessionDispatchAction,
  isImportFencedQueueItem,
  shouldWatchSession,
} from './session-dispatch-logic';
import { SessionExecutionService } from './session-execution-service';
import { targetFailureError } from '@/orchestration/coordinator-model';
import { LoroDoc } from 'loro-crdt';
import { createLoroSessionData } from '@lody/shared/session-data';
import { readDispatchHistory, readDispatchSelection } from './session-dispatch-history';
import { isActivationAwaitingHistory } from './session-dispatch-logic';

describe('shouldWatchSession', () => {
  const baseMeta = {
    id: 'session-idle' as SessionId,
    machineId: 'machine-1',
    createdAt: '2026-08-03T00:00:00.000Z',
    userId: 'user-1',
    cliType: 'builtin',
    agentType: 'codex',
    status: SessionStatusFactory.idle(),
  } satisfies SessionMeta;

  const decide = (
    meta: SessionMeta,
    overrides: Partial<{
      hasUnprocessedCancelRequest: boolean;
      hasRpcTurnOffer: boolean;
      hasAccessRetry: boolean;
    }> = {}
  ) =>
    shouldWatchSession({
      meta,
      hasUnprocessedCancelRequest: false,
      hasRpcTurnOffer: false,
      hasAccessRetry: false,
      ...overrides,
    });

  it('keeps idle metadata-only sessions closed regardless of handled-marker history', () => {
    expect(decide(baseMeta)).toBe(false);
    expect(decide({ ...baseMeta, lastHandledUserMsgId: 'turn-old' })).toBe(false);
  });

  it('opens rooms for every durable dispatch activation signal', () => {
    expect(decide({ ...baseMeta, latestUserMsgId: 'turn-pending' })).toBe(true);
    expect(decide({ ...baseMeta, processingUserMsgId: 'turn-processing' })).toBe(true);
    expect(decide({ ...baseMeta, messageQueueUpdatedAt: 2, messageQueueCheckedAt: 1 })).toBe(true);
    expect(decide({ ...baseMeta, status: SessionStatusFactory.running() })).toBe(true);
  });

  it('keeps a session open while a queue promotion receipt is incomplete', () => {
    expect(
      decide({
        ...baseMeta,
        queuePromotionLedger: {
          'queue:turn-1': {
            queueCid: 'cid-1',
            userTurnId: 'turn-1',
            state: 'activation_published',
            updatedAt: 1,
          },
        },
      })
    ).toBe(true);
    expect(
      decide({
        ...baseMeta,
        queuePromotionLedger: {
          'queue:turn-1': {
            queueCid: 'cid-1',
            userTurnId: 'turn-1',
            state: 'queue_consumed',
            updatedAt: 1,
          },
        },
      })
    ).toBe(false);
  });

  it('suppresses only the exact activation whose history payload was missing', () => {
    const missingMeta = {
      ...baseMeta,
      latestUserMsgId: 'turn-missing',
      processingUserMsgId: 'turn-missing',
      lastMissingHistoryUserMsgId: 'turn-missing',
    };
    expect(hasPendingUserTurnActivation(missingMeta)).toBe(false);
    expect(getPendingUserTurnActivationId(missingMeta)).toBeUndefined();
    expect(decide(missingMeta)).toBe(false);
    expect(
      decide({
        ...missingMeta,
        latestUserMsgId: 'turn-new',
      })
    ).toBe(true);
    expect(
      getPendingUserTurnActivationId({
        ...missingMeta,
        latestUserMsgId: 'turn-new',
      })
    ).toBe('turn-new');
  });

  it('suppresses a settled activation and keeps the pointers intact', () => {
    // `settleTerminalActivation` deliberately leaves both producer pointers in
    // place, so every consumer must go through this predicate rather than
    // comparing them directly.
    const settledMeta = {
      ...baseMeta,
      latestUserMsgId: 'turn-a',
      lastHandledUserMsgId: 'turn-b',
      settledActivationUserMsgId: 'turn-a',
    };
    expect(settledMeta.latestUserMsgId).not.toBe(settledMeta.lastHandledUserMsgId);
    expect(hasPendingUserTurnActivation(settledMeta)).toBe(false);
    expect(decide(settledMeta)).toBe(false);
    // A newer publication is unaffected by the retired id.
    expect(getPendingUserTurnActivationId({ ...settledMeta, latestUserMsgId: 'turn-c' })).toBe(
      'turn-c'
    );
    // And a settled processing slot does not mask a live latest pointer.
    expect(
      getPendingUserTurnActivationId({
        ...baseMeta,
        processingUserMsgId: 'turn-a',
        latestUserMsgId: 'turn-c',
        lastHandledUserMsgId: 'turn-a',
        settledActivationUserMsgId: 'turn-a',
      })
    ).toBe('turn-c');
  });

  it('opens rooms for process-local RPC, access-retry, and cancel signals', () => {
    expect(decide(baseMeta, { hasRpcTurnOffer: true })).toBe(true);
    expect(decide(baseMeta, { hasAccessRetry: true })).toBe(true);
    expect(decide(baseMeta, { hasUnprocessedCancelRequest: true })).toBe(true);
  });
});

describe('resolveSessionDispatchAction rewrite barrier', () => {
  it('blocks stale-status repair and pending dispatch while history is being replaced', () => {
    const machineId = 'machine-1' as MachineId;
    const meta = {
      id: 'session-1',
      machineId,
      createdAt: '2026-08-03T00:00:00.000Z',
      userId: 'user-1',
      cliType: 'builtin',
      agentType: 'codex',
      status: SessionStatusFactory.running(),
      latestUserMsgId: 'replacement-user',
    } as SessionMeta;

    expect(
      resolveSessionDispatchAction(
        {
          meta,
          history: [
            {
              id: 'replacement-user',
              timestamp: '2026-08-03T00:00:01.000Z',
              role: 'user',
              items: [{ type: 'text', text: 'replacement' }],
              fileDiff: [],
              status: 'pending',
            },
          ],
          hasActiveTurn: false,
          hasBlockingPendingCreate: false,
          hasReusableSession: true,
          hasRewriteBarrier: true,
        },
        machineId
      )
    ).toEqual({ type: 'noop', reason: 'rewrite-barrier' });
  });

  it('preserves requestPermission status while this daemon owns a live out-of-turn permission request, and still resets stale ones', () => {
    const machineId = 'machine-1' as MachineId;
    const meta = {
      id: 'session-1',
      machineId,
      createdAt: '2026-08-03T00:00:00.000Z',
      userId: 'user-1',
      cliType: 'builtin',
      agentType: 'claude',
      status: SessionStatusFactory.requestPermission(),
    } as SessionMeta;

    expect(
      resolveSessionDispatchAction(
        {
          meta,
          history: [],
          hasActiveTurn: false,
          hasBlockingPendingCreate: false,
          hasReusableSession: true,
          hasRewriteBarrier: false,
          hasPendingPermissionRequest: true,
        },
        machineId
      )
    ).toEqual({ type: 'no-dispatchable-turn' });

    expect(
      resolveSessionDispatchAction(
        {
          meta,
          history: [],
          hasActiveTurn: false,
          hasBlockingPendingCreate: false,
          hasReusableSession: true,
          hasRewriteBarrier: false,
          hasPendingPermissionRequest: false,
        },
        machineId
      )
    ).toEqual({ type: 'reset-stale-status', statusType: 'requestPermission' });
  });
});

describe('findNextDispatchableUserTurn steer intent', () => {
  const machineId = 'machine-1' as MachineId;
  const guide = {
    id: 'guide-user',
    timestamp: '2026-08-03T00:00:01.000Z',
    role: 'user' as const,
    items: [{ type: 'text' as const, text: 'do it differently' }],
    fileDiff: [],
    status: 'pending_apply' as const,
  };
  const baseMeta = {
    id: 'session-1',
    machineId,
    createdAt: '2026-08-03T00:00:00.000Z',
    userId: 'user-1',
    cliType: 'builtin',
    agentType: 'codex',
    status: SessionStatusFactory.idle(),
    lastHandledUserMsgId: 'earlier-user',
  } as SessionMeta;

  it('leaves an ordinary guide alone: it belongs to the steer path, not dispatch', () => {
    expect(findNextDispatchableUserTurn([guide], baseMeta)).toBeNull();
  });

  it('dispatches a guide the dispatch pointer was re-aimed at after the agent refused it', () => {
    expect(
      findNextDispatchableUserTurn([guide], { ...baseMeta, latestUserMsgId: 'guide-user' })
    ).toEqual(guide);
  });

  it('does not re-dispatch a re-aimed guide that already ran', () => {
    expect(
      findNextDispatchableUserTurn([guide], {
        ...baseMeta,
        latestUserMsgId: 'guide-user',
        lastHandledUserMsgId: 'guide-user',
      })
    ).toBeNull();
  });
});

describe('findNextDispatchableUserTurn missing-history acknowledgement', () => {
  const baseMeta = {
    id: 'session-1',
    machineId: 'machine-1',
    createdAt: '2026-08-03T00:00:00.000Z',
    userId: 'user-1',
    cliType: 'builtin',
    agentType: 'codex',
    status: SessionStatusFactory.idle(),
  } as SessionMeta;

  const lateTurn = {
    id: 'turn-missing',
    timestamp: '2026-08-03T00:00:01.000Z',
    role: 'user' as const,
    items: [{ type: 'text' as const, text: 'late payload' }],
    fileDiff: [],
    status: 'pending' as const,
  };

  it('does not resurrect a turn whose payload arrived after recovery timed out', () => {
    const meta = {
      ...baseMeta,
      latestUserMsgId: lateTurn.id,
      lastMissingHistoryUserMsgId: lateTurn.id,
    } as SessionMeta;

    expect(findNextDispatchableUserTurn([lateTurn], meta)).toBeNull();
  });

  it('keeps every failed identity retired after another timeout or producer clears the legacy marker', () => {
    const fresh = { ...lateTurn, id: 'fresh' };
    const meta = {
      ...baseMeta,
      latestUserMsgId: fresh.id,
      missingHistoryUserMsgIds: { [lateTurn.id]: true as const, second: true as const },
    } as SessionMeta;
    expect(
      findNextDispatchableUserTurn([lateTurn, { ...lateTurn, id: 'second' }, fresh], meta)
    ).toEqual(fresh);
    expect(getPendingUserTurnActivationId(meta)).toBe(fresh.id);
    expect(
      getPendingUserTurnActivationId({ ...meta, latestUserMsgId: lateTurn.id })
    ).toBeUndefined();
  });

  it('keeps the marker-matched turn excluded while a different turn dispatches normally', () => {
    const newerTurn = {
      ...lateTurn,
      id: 'turn-new',
      timestamp: '2026-08-03T00:02:00.000Z',
    };
    const meta = {
      ...baseMeta,
      latestUserMsgId: newerTurn.id,
      lastMissingHistoryUserMsgId: lateTurn.id,
    } as SessionMeta;

    // The negative acknowledgement names turn-missing exactly: it stays
    // excluded, and the unrelated newer turn is unaffected.
    expect(findNextDispatchableUserTurn([lateTurn, newerTurn], meta)).toEqual(newerTurn);
    expect(getPendingUserTurnActivationId(meta)).toBe(newerTurn.id);
  });

  it('dispatches an unmarked legacy pending input', () => {
    // Legacy snapshots without any retained negative acknowledgement remain
    // readable. New producers never erase recovery evidence to publish input.
    const redeliveredMeta = {
      ...baseMeta,
      latestUserMsgId: lateTurn.id,
      lastHandledUserMsgId: 'turn-resent',
    } as SessionMeta;

    expect(findNextDispatchableUserTurn([lateTurn], redeliveredMeta)).toEqual(lateTurn);
    expect(getPendingUserTurnActivationId(redeliveredMeta)).toBe(lateTurn.id);
  });

  it('does not dispatch the redelivered turn a second time once it is handled', () => {
    const handledMeta = {
      ...baseMeta,
      latestUserMsgId: lateTurn.id,
      lastHandledUserMsgId: lateTurn.id,
    } as SessionMeta;

    expect(
      findNextDispatchableUserTurn([{ ...lateTurn, status: 'handled' as const }], handledMeta)
    ).toBeNull();
    expect(getPendingUserTurnActivationId(handledMeta)).toBeUndefined();
  });
});

describe('SessionExecutionService history mutation ownership', () => {
  it('makes queue promotion and edit-and-resend mutually exclusive', () => {
    const service = new SessionExecutionService({
      logger: { debug: () => undefined } as never,
      sessionManager: {
        getPendingSession: () => undefined,
        getSession: () => undefined,
      },
    } as never);
    const sessionId = 'session-1' as SessionId;

    const releaseQueue = service.tryAcquireSessionRewriteConflictLease(sessionId);
    expect(releaseQueue).toBeTypeOf('function');
    expect(service.tryAcquireSessionRewriteBarrier(sessionId)).toBeNull();

    releaseQueue?.();
    const releaseRewrite = service.tryAcquireSessionRewriteBarrier(sessionId);
    expect(releaseRewrite).toBeTypeOf('function');
    expect(service.tryAcquireSessionRewriteConflictLease(sessionId)).toBeNull();

    releaseRewrite?.();
    const releaseNextQueue = service.tryAcquireSessionRewriteConflictLease(sessionId);
    expect(releaseNextQueue).toBeTypeOf('function');
    releaseNextQueue?.();
  });
});

describe('scalar dispatch observations', () => {
  it('captures the selected Loro body before another writer can run after the read yields', async () => {
    const doc = new LoroDoc();
    const list = doc.getList('history');
    list.insert(0, {
      id: 'coherent-input',
      role: 'user',
      status: 'pending',
      timestamp: 'synthetic',
      items: [{ type: 'text', text: 'before' }],
    });
    doc.commit();
    const data = createLoroSessionData({
      doc,
      sessionId: 'coherent-session' as SessionId,
      writer: createHistoryWriter(doc),
    });
    const selected = readDispatchSelection(data.history, [], (entries) => entries[0]?.id);
    list.delete(0, 1);
    list.insert(0, {
      id: 'coherent-input',
      role: 'user',
      status: 'pending',
      timestamp: 'synthetic',
      items: [{ type: 'text', text: 'after' }],
    });
    doc.commit();
    expect((await selected).turn).toMatchObject({
      state: 'ready',
      turn: { items: [{ type: 'text', text: 'before' }] },
    });
    expect(await data.history.readTurn('coherent-input')).toMatchObject({
      state: 'ready',
      turn: { items: [{ type: 'text', text: 'after' }] },
    });
    expect(() =>
      readDispatchSelection(
        { ...data.history, readDirectory: async (...args) => data.history.readDirectory(...args) },
        [],
        () => undefined
      )
    ).toThrow('owning history backend');
    data.dispose();
  });

  it('matches full-history decisions for legacy, prepared, steer and duplicate inputs using real Loro directories', async () => {
    const statuses = [
      undefined,
      'prepared',
      'pending',
      'seen',
      'processing',
      'pending_apply',
      'delivery_unknown',
      'handled',
      'failed',
      'canceled',
    ] as const;
    const base = {
      id: 'scalar-dispatch' as SessionId,
      machineId: 'machine-1',
      userId: 'user-1',
      createdAt: '2026-10-22T00:00:00.000Z',
      cliType: 'builtin',
      agentType: 'codex',
      status: SessionStatusFactory.idle(),
    } satisfies SessionMeta;
    const metas: SessionMeta[] = [
      base,
      { ...base, latestUserMsgId: 'target' },
      { ...base, processingUserMsgId: 'target' },
      { ...base, latestUserMsgId: 'target', lastHandledUserMsgId: 'target' },
      { ...base, latestUserMsgId: 'target', lastMissingHistoryUserMsgId: 'target' },
      { ...base, steerTurnStatuses: { target: 'pending' } },
    ];
    for (const status of statuses)
      for (const steer of [false, true]) {
        const doc = new LoroDoc();
        const list = doc.getList('history');
        const user = {
          role: 'user' as const,
          timestamp: 'synthetic',
          items: [{ type: 'text', text: 'body' }],
        };
        list.insert(0, {
          ...user,
          id: 'settled-prefix',
          status: 'handled',
          items: [{ type: 'text', text: 'unrelated'.repeat(8192) }],
        });
        list.insert(1, { ...user, id: 'target', status: 'handled', read: true });
        list.insert(2, {
          ...user,
          id: 'target',
          read: false,
          ...(status === undefined ? {} : { status }),
          ...(steer ? { inputConfig: { _lodyDeliveryKind: 'steer' } } : {}),
        });
        list.insert(3, { ...user, id: 'fallback', status: 'seen' });
        list.insert(4, {
          id: 'completed',
          role: 'assistant',
          timestamp: 'synthetic',
          userTurnId: 'target',
          endedAt: 42,
          items: [],
        });
        doc.commit();
        const data = createLoroSessionData({
          doc,
          sessionId: base.id,
          writer: createHistoryWriter(doc),
        });
        const full = await data.history.readAll();
        const forbidden = () => {
          throw new Error('Dispatch must not read bodies');
        };
        const reader = {
          ...data.history,
          readAll: forbidden,
          readAt: forbidden,
          readTurn: forbidden,
          readRange: forbidden,
        };
        for (const meta of metas) {
          const ids = [
            meta.latestUserMsgId,
            meta.processingUserMsgId,
            ...Object.keys(meta.steerTurnStatuses ?? {}),
          ].filter((id): id is string => typeof id === 'string');
          const scalar = await readDispatchHistory(reader, ids);
          expect(findNextDispatchableUserTurn(scalar, meta)?.id).toBe(
            findNextDispatchableUserTurn(full, meta)?.id
          );
          for (const id of ids)
            expect(isActivationAwaitingHistory(scalar, id)).toBe(
              isActivationAwaitingHistory(full, id)
            );
          expect(scalar.every((entry) => !('items' in entry) && !('plan' in entry))).toBe(true);
          if (ids.includes('target') || scalar.some((entry) => entry.id === 'target'))
            expect(scalar.filter((entry) => entry.id === 'target')).toHaveLength(2);
        }
        data.dispose();
      }
  });
});

describe('workspace import fences', () => {
  const machineId = 'machine-1' as MachineId;
  const meta = {
    id: 'session-imported' as SessionId,
    machineId,
    createdAt: '2026-11-19T00:00:00.000Z',
    userId: 'user-1',
    cliType: 'builtin',
    agentType: 'codex',
    status: SessionStatusFactory.idle(),
    latestUserMsgId: 'u-imported',
    importFence: { workspaceId: 'ws_b', turnIds: ['u-imported'], queueItemIds: [] },
  } satisfies SessionMeta;
  const turn = (id: string) => ({
    id,
    role: 'user' as const,
    timestamp: '2026-11-19T00:00:00.000Z',
    items: [{ type: 'text' as const, text: id }],
    status: 'pending' as const,
  });
  const snapshot = (history: ReturnType<typeof turn>[]) => ({
    meta,
    history,
    hasActiveTurn: false,
    hasBlockingPendingCreate: false,
    hasReusableSession: false,
    hasRewriteBarrier: false,
  });

  it('never runs input that arrived through an import into this workspace', () => {
    expect(resolveSessionDispatchAction(snapshot([turn('u-imported')]), machineId, 'ws_b')).toEqual(
      {
        type: 'no-dispatchable-turn',
      }
    );
  });

  it('runs new input in the importing workspace and anything in other workspaces', () => {
    expect(
      resolveSessionDispatchAction(snapshot([turn('u-imported'), turn('u-new')]), machineId, 'ws_b')
    ).toMatchObject({ type: 'dispatch', turn: { id: 'u-new' } });
    expect(
      resolveSessionDispatchAction(snapshot([turn('u-imported')]), machineId, 'ws_a')
    ).toMatchObject({
      type: 'dispatch',
      turn: { id: 'u-imported' },
    });
  });
});

describe('isImportFencedQueueItem', () => {
  const meta = {
    importFence: { workspaceId: 'ws_b', turnIds: ['u-queued'], queueItemIds: ['cid:1@2:Map'] },
  } as Pick<SessionMeta, 'importFence'>;
  it('holds queued items and promotions that came from an import into this workspace', () => {
    expect(isImportFencedQueueItem(meta, 'ws_b', { $cid: 'cid:1@2:Map' })).toBe(true);
    expect(isImportFencedQueueItem(meta, 'ws_b', { $cid: 'other', userTurnId: 'u-queued' })).toBe(
      true
    );
    expect(isImportFencedQueueItem(meta, 'ws_b', { $cid: 'new' })).toBe(false);
    expect(isImportFencedQueueItem(meta, 'ws_a', { $cid: 'cid:1@2:Map' })).toBe(false);
  });
});

describe('SessionExecutionService failure notice ordering', () => {
  const createFailureHarness = (options?: { failNoticeWrite?: boolean }) => {
    const doc = new LoroDoc();
    const list = doc.getList('history');
    list.insert(0, {
      id: 'user-turn-1',
      role: 'user',
      status: 'processing',
      timestamp: '2026-12-07T00:00:00.000Z',
      items: [{ type: 'text', text: 'review the PR' }],
    });
    list.insert(1, {
      id: 'assistant-1',
      role: 'assistant',
      userTurnId: 'user-turn-1',
      finished: false,
      timestamp: '2026-12-07T00:00:00.500Z',
      items: [{ type: 'text', text: 'partial output' }],
    });
    doc.commit();
    const sessionId = 'session-fail-order' as SessionId;
    const writer = createHistoryWriter(doc);
    const sessionData = createLoroSessionData({
      doc,
      sessionId,
      writer,
    });
    const events: string[] = [];
    const chatFailureNotices: Array<Record<string, unknown>> = [];
    let errorObservedAtFailedMark: ReturnType<typeof targetFailureError> | undefined;
    let sawFinishedAssistantBeforeFailed = false;
    const unsubscribe = doc.subscribe(() => {
      const entries = list.toJSON() as Array<{
        id?: string;
        role?: string;
        status?: string;
        finished?: boolean;
        endedAt?: number;
      }>;
      const userTurn = entries.find((entry) => entry.id === 'user-turn-1');
      const assistantTurn = entries.find((entry) => entry.id === 'assistant-1');
      const assistantFinished =
        assistantTurn?.finished === true || typeof assistantTurn?.endedAt === 'number';
      if (assistantFinished && userTurn?.status !== 'failed') {
        sawFinishedAssistantBeforeFailed = true;
      }
      if (userTurn?.status === 'failed' && !errorObservedAtFailedMark) {
        events.push('turn_status:failed');
        const output = sessionData.history.readTurnOutput('user-turn-1');
        errorObservedAtFailedMark = targetFailureError(Array.isArray(output) ? output : []);
      }
    });
    const sessionDoc = {
      sessionId,
      sessionData,
      waitUntilSynced: async () => {
        events.push('wait_synced');
      },
      setStatus: async (status: { type: string }) => {
        events.push(`session_status:${status.type}`);
      },
    };
    const service = new SessionExecutionService({
      logger: {
        debug: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      } as never,
      sessionManager: {
        getPendingSession: () => undefined,
        getSession: () => undefined,
        terminateSession: async () => undefined,
      },
      workspaceDocument: {
        repo: { getDocMeta: async () => undefined },
        upsertSessionMeta: async () => undefined,
      },
      turnFinalization: {
        finalizeACPState: async () => {
          events.push('finalize_acp');
          const entries = list.toJSON() as Array<Record<string, unknown>>;
          const idx = entries.findIndex((entry) => entry.id === 'assistant-1');
          if (idx >= 0) {
            list.delete(idx, 1);
            list.insert(idx, {
              ...entries[idx],
              finished: true,
              endedAt: 1700000000000,
            });
            doc.commit();
          }
        },
      },
      recordChatFailure: async (
        _doc: unknown,
        reason: string,
        message: string,
        code?: string,
        meta?: Record<string, unknown>
      ) => {
        if (options?.failNoticeWrite) {
          throw new Error('synthetic notice persistence failure');
        }
        events.push(`chat_failed:${reason}`);
        const noticeMeta = { reason, message, ...(code ? { code } : {}), ...meta };
        chatFailureNotices.push(noticeMeta);
        list.push({
          id: `notice-${events.length}`,
          role: 'system',
          timestamp: '2026-12-07T00:00:01.000Z',
          items: [{ type: 'system_notice', name: 'chat_failed', meta: noticeMeta }],
          fileDiff: [],
        });
        doc.commit();
      },
      syncSessionBranchName: async () => undefined,
    } as never);
    return {
      sessionId,
      sessionDoc,
      sessionData,
      service,
      events,
      dispose: () => {
        unsubscribe();
        sessionData.dispose();
      },
      getObservedFailure: () => errorObservedAtFailedMark,
      getChatFailureNotices: () => chatFailureNotices,
      sawPrematureFinishedAssistant: () => sawFinishedAssistantBeforeFailed,
    };
  };

  it('records classified ACP chat_failed notices and marks the user turn failed before finishing the assistant entry', async () => {
    const harness = createFailureHarness();
    try {
      await (
        harness.service as unknown as {
          handleVisibleTurnUnhandledError: (options: Record<string, unknown>) => Promise<void>;
        }
      ).handleVisibleTurnUnhandledError({
        sessionId: harness.sessionId,
        sessionDoc: harness.sessionDoc,
        userTurnId: 'user-turn-1',
        runtime: {
          turnId: 'assistant-1',
          promptStarted: true,
          cancelRequested: false,
          prePromptFailureRecorded: false,
          failureFinalized: false,
        },
        error: {
          code: -32603,
          message: 'Internal error',
          data: { details: "You've hit your usage limit. Try again at 7:20 AM." },
        },
        code: 'session_chat_failed',
        describe: () => 'acp failed',
      });

      const noticeIndex = harness.events.findIndex((event) => event.startsWith('chat_failed:'));
      expect(noticeIndex).toBeGreaterThanOrEqual(0);
      expect(noticeIndex).toBeLessThan(harness.events.indexOf('turn_status:failed'));
      expect(harness.events.indexOf('turn_status:failed')).toBeLessThan(
        harness.events.indexOf('finalize_acp')
      );
      expect(harness.events.indexOf('finalize_acp')).toBeLessThan(
        harness.events.indexOf('session_status:idle')
      );
      expect(harness.sawPrematureFinishedAssistant()).toBe(false);
      expect(harness.getObservedFailure()).toMatchObject({
        code: 'TARGET_FAILED',
        reason: 'usage_limit',
        retryable: true,
      });
    } finally {
      harness.dispose();
    }
  });

  it('persists the structured verification failure code in the chat_failed notice', async () => {
    const harness = createFailureHarness();
    try {
      await (
        harness.service as unknown as {
          handleVisibleTurnUnhandledError: (options: Record<string, unknown>) => Promise<void>;
        }
      ).handleVisibleTurnUnhandledError({
        sessionId: harness.sessionId,
        sessionDoc: harness.sessionDoc,
        userTurnId: 'user-turn-1',
        runtime: {
          turnId: 'assistant-1',
          promptStarted: true,
          cancelRequested: false,
          prePromptFailureRecorded: false,
          failureFinalized: false,
        },
        error: {
          code: -32000,
          message: 'Verify your account to continue using Antigravity.',
          data: { code: 'antigravity_verification_required' },
        },
        code: 'session_chat_failed',
        describe: () => 'acp failed',
      });

      expect(harness.getChatFailureNotices()).toEqual([
        {
          reason: 'acp_auth_required',
          code: 'antigravity_verification_required',
          message: 'Verify your account to continue using Antigravity.',
        },
      ]);
    } finally {
      harness.dispose();
    }
  });

  it('records a redacted fallback notice for post-prompt errors and never dumps arbitrary thrown objects', async () => {
    const harness = createFailureHarness();
    try {
      await (
        harness.service as unknown as {
          handleVisibleTurnUnhandledError: (options: Record<string, unknown>) => Promise<void>;
        }
      ).handleVisibleTurnUnhandledError({
        sessionId: harness.sessionId,
        sessionDoc: harness.sessionDoc,
        userTurnId: 'user-turn-1',
        runtime: {
          turnId: 'assistant-1',
          promptStarted: true,
          cancelRequested: false,
          prePromptFailureRecorded: false,
          failureFinalized: false,
        },
        error: new Error('Upstream gateway timeout with Authorization: Bearer secret_token_value'),
        code: 'session_chat_failed',
        describe: () => 'generic error',
      });

      expect(harness.events.indexOf('chat_failed:acp_unknown_error')).toBeGreaterThanOrEqual(0);
      expect(harness.events.indexOf('chat_failed:acp_unknown_error')).toBeLessThan(
        harness.events.indexOf('turn_status:failed')
      );
      expect(harness.sawPrematureFinishedAssistant()).toBe(false);
      expect(harness.getObservedFailure()).toMatchObject({
        code: 'TARGET_FAILED',
        reason: 'model_error',
        detail: 'Upstream gateway timeout with Authorization: Bearer [redacted]',
      });
    } finally {
      harness.dispose();
    }

    const objectHarness = createFailureHarness();
    try {
      await (
        objectHarness.service as unknown as {
          handleVisibleTurnUnhandledError: (options: Record<string, unknown>) => Promise<void>;
        }
      ).handleVisibleTurnUnhandledError({
        sessionId: objectHarness.sessionId,
        sessionDoc: objectHarness.sessionDoc,
        userTurnId: 'user-turn-1',
        runtime: {
          turnId: 'assistant-1',
          promptStarted: true,
          cancelRequested: false,
          prePromptFailureRecorded: false,
          failureFinalized: false,
        },
        error: { headers: { cookie: 'raw-session-cookie-value' }, privatePath: '/secret/path' },
        code: 'session_chat_failed',
        describe: () => 'plain object error',
      });

      expect(objectHarness.getObservedFailure()).toMatchObject({
        code: 'TARGET_FAILED',
        reason: 'model_error',
        detail: 'Turn execution failed.',
      });
      expect(JSON.stringify(objectHarness.getObservedFailure())).not.toContain(
        'raw-session-cookie-value'
      );
    } finally {
      objectHarness.dispose();
    }
  });

  it('still completes turn failure settlement, idle status, and onUnhandledError when notice persistence rejects', async () => {
    const harness = createFailureHarness({ failNoticeWrite: true });
    let callbackCalled = false;
    try {
      await (
        harness.service as unknown as {
          handleVisibleTurnUnhandledError: (options: Record<string, unknown>) => Promise<void>;
        }
      ).handleVisibleTurnUnhandledError({
        sessionId: harness.sessionId,
        sessionDoc: harness.sessionDoc,
        userTurnId: 'user-turn-1',
        runtime: {
          turnId: 'assistant-1',
          promptStarted: true,
          cancelRequested: false,
          prePromptFailureRecorded: false,
          failureFinalized: false,
        },
        error: new Error('runtime boom'),
        code: 'session_chat_failed',
        describe: () => 'notice write failure',
        onUnhandledError: async () => {
          callbackCalled = true;
        },
      });

      expect(harness.events).toContain('turn_status:failed');
      expect(harness.events).toContain('finalize_acp');
      expect(harness.events).toContain('session_status:idle');
      expect(harness.sawPrematureFinishedAssistant()).toBe(false);
      expect(callbackCalled).toBe(true);
    } finally {
      harness.dispose();
    }
  });
});
