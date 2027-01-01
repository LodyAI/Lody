import { describe, expect, it, vi } from 'vitest';
import type {
  MessageQueueItem,
  SessionHistoryInput,
  SessionId,
  SessionQueuePromotionRecord,
} from '@lody/shared';
import { LoroDoc } from 'loro-crdt';
import { LoroRepo } from 'loro-repo';

import { SessionDocument } from '@/lib/loro/doc';
import {
  readSessionTranscript,
  selectSessionTranscriptEntries,
  toSessionTranscriptEntries,
} from '@/commands/session';
import {
  createSessionBackend,
  disposeSessionBackend,
  readHistoryEntry,
  registerSessionBackendFactory,
  SessionBackendUnavailableError,
  resolveSessionBackendKind,
  type SessionBackend,
  type SessionControlPort,
  type SessionHistoryReadPort,
  type SessionHistoryWritePort,
} from './session-backend';
import {
  defineSessionBackendContract,
  type QueuePromotionFailurePoint,
} from '../../tests/session-backend-contract';

const queueItem = {
  $cid: 'queue-cid-1',
  task: 'hello',
  userId: 'user-1',
  userTurnId: 'turn-1',
  operationId: 'queue:turn-1',
  timestamp: '2026-09-30T00:00:00.000Z',
  acpSessionConfig: {},
} as unknown as MessageQueueItem;

const userEntry: SessionHistoryInput = {
  id: 'turn-1',
  role: 'user',
  timestamp: queueItem.timestamp,
  userId: 'user-1',
  status: 'pending',
  items: [{ type: 'text', text: 'hello' }],
};

const otherQueueItem = {
  ...queueItem,
  $cid: 'queue-cid-2',
  userTurnId: 'turn-2',
  operationId: 'queue:turn-2',
} as MessageQueueItem;

const createBackendHarness = (options: { failOnceAt?: QueuePromotionFailurePoint } = {}) => {
  const receipts: string[] = [];
  let historyRows: SessionHistoryInput[] = [];
  let queueRows: MessageQueueItem[] = [queueItem];
  let activation: string | undefined;
  const promotionRecords = new Map<string, SessionQueuePromotionRecord>();
  let failureConsumed = false;
  const failOnce = (point: QueuePromotionFailurePoint) => {
    if (options.failOnceAt !== point || failureConsumed) return;
    failureConsumed = true;
    throw new Error(`injected failure at ${point}`);
  };
  const sessionDoc = {
    sessionId: 'session-1' as SessionId,
    sessionData: {
      history: {
        readAll: () => {
          throw new Error('full history read is forbidden in this retry');
        },
        readTurn: vi.fn(async (turnId: string) => {
          const turn = [...historyRows].reverse().find((entry) => entry.id === turnId);
          return turn ? { state: 'ready' as const, turn } : { state: 'missing' as const };
        }),
        count: vi.fn(async () => historyRows.length),
        readDirectory: vi.fn(async () =>
          historyRows.map((turn, index) => ({
            turnId: turn.id,
            index,
            scalars: { role: turn.role },
          }))
        ),
      },
      commands: {
        appendTurn: vi.fn(async (entry: SessionHistoryInput) => {
          historyRows = [...historyRows, entry];
          failOnce('history_acceptance');
        }),
        applyHistoryAction: vi.fn(async () => ({ matched: true })),
        respondPermission: vi.fn(async () => true),
        replaceEditableTail: vi.fn(async () => ({ status: 'accepted' as const })),
      },
      snapshots: {
        capture: vi.fn(async () => ({ history: historyRows })),
        copyFrom: vi.fn(async (_snapshot: unknown, selection: readonly SessionHistoryInput[]) => {
          historyRows = [...selection];
        }),
      },
    },
    agentWrites: {
      openAssistantTurn: vi.fn(async () => undefined),
      applyAgentBatch: vi.fn(async () => undefined),
    },
    setPlan: vi.fn(async () => undefined),
    appendUserTurn: vi.fn(async (entry: SessionHistoryInput) => {
      historyRows = [...historyRows, entry];
    }),
    publishUserTurnActivation: vi.fn(async (turnId: string) => {
      activation = turnId;
      failOnce('activation_publication');
    }),
    getMessageQueue: vi.fn(async () => [...queueRows]),
    peekReadyMessageQueue: vi.fn(async () => queueRows[0] ?? null),
    removeMessageQueueItem: vi.fn(async (cid: string) => {
      queueRows = queueRows.filter((item) => item.$cid !== cid);
      failOnce('queue_consumption');
    }),
    getMetaState: vi.fn(async () => undefined),
    getQueuePromotionRecord: vi.fn(async (operationId: string) =>
      promotionRecords.get(operationId)
    ),
    setQueuePromotionRecord: vi.fn(
      async (_operationId: string, record: SessionQueuePromotionRecord | undefined) => {
        if (!record) {
          promotionRecords.delete(_operationId);
          return;
        }
        promotionRecords.set(_operationId, record);
        receipts.push(record.state);
        if (record.state === 'prepared') failOnce('prepared_receipt');
        if (record.state === 'history_accepted') failOnce('history_receipt');
        if (record.state === 'activation_published') failOnce('activation_receipt');
        if (record.state === 'queue_consumed') failOnce('consumed_receipt');
      }
    ),
    getSteerTurnStatuses: vi.fn(async () => undefined),
    replaceSteerTurnStatuses: vi.fn(async () => undefined),
  } as unknown as SessionDocument;
  return {
    sessionDoc,
    receipts,
    getHistoryRows: () => [...historyRows],
    getQueueRows: () => [...queueRows],
    getActivation: () => activation,
    getPromotionRecord: (operationId: string) => promotionRecords.get(operationId),
    setQueueRows: (rows: MessageQueueItem[]) => {
      queueRows = [...rows];
    },
  };
};

const createRealLoroBackendFixture = async (
  options: { failOnceAt?: QueuePromotionFailurePoint } = {}
) => {
  const repo = await LoroRepo.create({});
  const sessionDoc = new SessionDocument(
    repo,
    'loro-backend-contract' as SessionId,
    async () => undefined
  );
  await sessionDoc.initOffline(undefined, { historyBackend: 'loro' });
  const backend = await createSessionBackend(sessionDoc, { historyBackend: 'loro' });
  await sessionDoc.pushMessageQueue(queueItem);
  await sessionDoc.pushMessageQueue(otherQueueItem);

  let failureConsumed = false;
  const failOnce = (point: QueuePromotionFailurePoint) => {
    if (options.failOnceAt !== point || failureConsumed) return;
    failureConsumed = true;
    throw new Error(`injected failure at ${point}`);
  };

  const receiptFailureState: Partial<
    Record<QueuePromotionFailurePoint, SessionQueuePromotionRecord['state']>
  > = {
    prepared_receipt: 'prepared',
    history_receipt: 'history_accepted',
    activation_receipt: 'activation_published',
    consumed_receipt: 'queue_consumed',
  };
  const receiptFailurePoint = options.failOnceAt;
  if (receiptFailurePoint && receiptFailureState[receiptFailurePoint]) {
    const targetState = receiptFailureState[receiptFailurePoint];
    const original = sessionDoc.setQueuePromotionRecord.bind(sessionDoc);
    vi.spyOn(sessionDoc, 'setQueuePromotionRecord').mockImplementation(async (id, record) => {
      await original(id, record);
      if (record?.state === targetState) failOnce(receiptFailurePoint);
    });
  }

  if (options.failOnceAt === 'history_acceptance') {
    const commands = sessionDoc.sessionData.commands;
    const original = commands.appendTurn.bind(commands);
    vi.spyOn(commands, 'appendTurn').mockImplementation(async (entry) => {
      await original(entry);
      failOnce('history_acceptance');
    });
  }

  if (options.failOnceAt === 'activation_publication') {
    const original = sessionDoc.publishUserTurnActivation.bind(sessionDoc);
    vi.spyOn(sessionDoc, 'publishUserTurnActivation').mockImplementation(async (turnId) => {
      await original(turnId);
      failOnce('activation_publication');
    });
  }

  if (options.failOnceAt === 'queue_consumption') {
    const original = sessionDoc.removeMessageQueueItem.bind(sessionDoc);
    vi.spyOn(sessionDoc, 'removeMessageQueueItem').mockImplementation(async (cid, expected) => {
      await original(cid, expected);
      failOnce('queue_consumption');
    });
  }

  return {
    backend,
    sessionDoc,
    queueItem,
    entry: userEntry,
    readCopies: async (turnId: string) =>
      (await backend.readHistory()).filter((row) => row.id === turnId),
    readQueueCids: async () => (await backend.getMessageQueue()).map((item) => item.$cid),
    readActivation: async () => (await backend.getMetaState())?.latestUserMsgId,
    readPromotionRecord: (operationId: string) => backend.getQueuePromotionRecord(operationId),
    dispose: async () => {
      await sessionDoc.destroy({ preserveStatus: true });
      await repo.destroy();
    },
  };
};

defineSessionBackendContract('Loro', async (options) => {
  const harness = createBackendHarness(options);
  harness.setQueueRows([queueItem, otherQueueItem]);
  const backend = await createSessionBackend(harness.sessionDoc);
  return {
    backend,
    queueItem,
    entry: userEntry,
    readCopies: async (turnId) => harness.getHistoryRows().filter((entry) => entry.id === turnId),
    readQueueCids: async () => harness.getQueueRows().map((item) => item.$cid),
    readActivation: async () => harness.getActivation(),
    readPromotionRecord: async (operationId) => harness.getPromotionRecord(operationId),
  };
});

defineSessionBackendContract('Loro with real CRDT history', createRealLoroBackendFixture);

it('round-trips UTF-8 plugin result boundaries and collects only replaced references', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const { getSessionRoomId } = await import('@lody/shared');
  const { persistPluginToolResult, readPluginToolResult, collectReplacedPluginResults } =
    await import('../plugins/tool-result-history');
  const root = await mkdtemp(join(tmpdir(), 'plugin-results-'));
  const repo = await LoroRepo.create({});
  const sessionId = 'result-session' as SessionId;
  const doc = new SessionDocument(repo, sessionId, async () => undefined);
  try {
    await doc.initOffline(undefined, { historyBackend: 'loro' });
    await repo.upsertDocMeta(getSessionRoomId(sessionId), { id: sessionId });
    const history = await createSessionBackend(doc, { historyBackend: 'loro' });
    let allowed = true;
    const custody = {
      documents: { pluginResultRepository: root },
      sessionId,
      history,
      turnId: 'one',
      toolCallId: 'inline',
      signal: new AbortController().signal,
      authorize: async () => {
        if (!allowed) throw Error('revoked');
      },
    };
    const timestamp = '2026-01-01T00:00:00Z';
    for (const turnId of ['one', 'two']) await history.openAssistantTurn({ turnId, timestamp });
    const inline = 'é'.repeat(8191),
      spill = inline + 'x';
    expect(await persistPluginToolResult(custody, inline)).toBe(JSON.stringify(inline));
    expect(await history.readTurn('one')).toMatchObject({
      state: 'ready',
      turn: { items: [{ type: 'text', text: JSON.stringify(inline) }] },
    });
    const first = { ...custody, toolCallId: 'a' },
      second = { ...custody, turnId: 'two', toolCallId: 'b' };
    const { sha256, bytes } = JSON.parse(await persistPluginToolResult(first, spill));
    expect(bytes).toBe(16385);
    expect(JSON.parse(await persistPluginToolResult(second, spill)).sha256).toBe(sha256);
    await history.applyAgentBatch({
      targetAssistantEntryId: 'one',
      entryBound: true,
      contents: [{ type: 'text', text: 'continued' }],
    });
    expect(await readPluginToolResult(first, sha256)).toBe(JSON.stringify(spill));
    const before = await history.readTurn('one');
    await expect(
      persistPluginToolResult({ ...first, toolCallId: 'too-large' }, 'é'.repeat(1048576))
    ).rejects.toMatchObject({ code: 'validation_failed' });
    allowed = false;
    await expect(readPluginToolResult(first, sha256)).rejects.toThrow('revoked');
    await expect(persistPluginToolResult(first, 'late')).rejects.toThrow('revoked');
    expect(await history.readTurn('one')).toEqual(before);
    allowed = true;
    await history.applyHistoryAction({
      kind: 'upsert-turn',
      turn: { id: 'one', role: 'assistant', timestamp, items: [] },
    });
    await history.flushLocalWrites();
    await collectReplacedPluginResults(root, sessionId, history);
    await expect(readPluginToolResult(first, sha256)).rejects.toMatchObject({ code: 'forbidden' });
    expect(await readPluginToolResult(second, sha256)).toBe(JSON.stringify(spill));
    const db = new DatabaseSync(join(root, 'plugin-turn-results.sqlite'), { readOnly: true });
    try {
      expect(db.prepare('SELECT turn,call FROM results').all()).toEqual([
        { turn: 'two', call: 'b' },
      ]);
    } finally {
      db.close();
    }
  } finally {
    await doc.destroy({ preserveStatus: true });
    await repo.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

describe('session backend selection', () => {
  it('defaults legacy metadata to Loro and keeps one backend per opened document', async () => {
    const { sessionDoc } = createBackendHarness();
    const first = await createSessionBackend(sessionDoc);

    expect(resolveSessionBackendKind(undefined)).toBe('loro');
    expect(await createSessionBackend(sessionDoc, { historyBackend: 'loro' })).toBe(first);
    await expect(createSessionBackend(sessionDoc, { historyBackend: 'roost' })).rejects.toThrow(
      /backend changed/
    );
  });

  it('fails closed when a Roost document has no registered adapter', async () => {
    const { sessionDoc } = createBackendHarness();
    await expect(
      createSessionBackend(sessionDoc, { historyBackend: 'roost' })
    ).rejects.toBeInstanceOf(SessionBackendUnavailableError);
  });

  it('uses a registered async factory once per opened session', async () => {
    const { sessionDoc } = createBackendHarness();
    const backend = { kind: 'roost' } as unknown as SessionBackend;
    const factory = vi.fn(async () => backend);
    const unregister = registerSessionBackendFactory('roost', factory);
    try {
      const [first, second] = await Promise.all([
        createSessionBackend(sessionDoc, { historyBackend: 'roost' }),
        createSessionBackend(sessionDoc, { historyBackend: 'roost' }),
      ]);
      expect(first).toBe(backend);
      expect(second).toBe(backend);
      expect(factory).toHaveBeenCalledTimes(1);
    } finally {
      unregister();
    }
  });

  it('retries factory initialization after a failed open', async () => {
    const { sessionDoc } = createBackendHarness();
    const backend = { kind: 'roost' } as unknown as SessionBackend;
    const factory = vi
      .fn()
      .mockRejectedValueOnce(new Error('open failed'))
      .mockResolvedValue(backend);
    const unregister = registerSessionBackendFactory('roost', factory);
    try {
      await expect(createSessionBackend(sessionDoc, { historyBackend: 'roost' })).rejects.toThrow(
        'open failed'
      );
      await expect(createSessionBackend(sessionDoc, { historyBackend: 'roost' })).resolves.toBe(
        backend
      );
      expect(factory).toHaveBeenCalledTimes(2);
    } finally {
      unregister();
    }
  });

  it('binds an explicitly selected backend before an offline document can default to Loro', async () => {
    const sessionId = 'explicit-backend-session' as SessionId;
    const sessionDoc = new SessionDocument(
      {
        openPersistedDoc: vi.fn(async () => ({ doc: new LoroDoc() })),
        getDocMeta: vi.fn(async () => undefined),
        upsertDocMeta: vi.fn(async () => undefined),
        flush: vi.fn(async () => undefined),
      } as never,
      sessionId,
      vi.fn(async () => undefined),
      { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never
    );
    const backend = {
      kind: 'roost',
      initialize: vi.fn(async () => undefined),
    } as unknown as SessionBackend;
    const factory = vi.fn(() => backend);
    const unregister = registerSessionBackendFactory('roost', factory);
    try {
      await sessionDoc.initOffline(undefined, { historyBackend: 'roost' });
      expect(factory).toHaveBeenCalledWith(sessionDoc, { historyBackend: 'roost' });
      expect(sessionDoc.getSessionBackend()).toBe(backend);
    } finally {
      unregister();
      await sessionDoc.destroy({ preserveStatus: true });
    }
  });

  it('does not compose a Loro history surface for an explicitly selected Roost document', async () => {
    const sessionId = 'roost-without-loro-history' as SessionId;
    const sessionDoc = new SessionDocument(
      {
        openPersistedDoc: vi.fn(async () => ({ doc: new LoroDoc() })),
        getDocMeta: vi.fn(async () => undefined),
        upsertDocMeta: vi.fn(async () => undefined),
        flush: vi.fn(async () => undefined),
      } as never,
      sessionId,
      vi.fn(async () => undefined),
      { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never
    );
    const backend = {
      kind: 'roost',
      initialize: vi.fn(async () => undefined),
    } as unknown as SessionBackend;
    const unregister = registerSessionBackendFactory('roost', () => backend);
    try {
      await sessionDoc.initOffline(undefined, { historyBackend: 'roost' });
      expect(() => sessionDoc.sessionData).toThrow(/not initialized/);
      expect(sessionDoc.getSessionBackend()).toBe(backend);
    } finally {
      unregister();
      await sessionDoc.destroy({ preserveStatus: true });
    }
  });

  it('retains the backend binding across failed disposal so retry releases it without opening a second writer', async () => {
    const { sessionDoc } = createBackendHarness();
    let disposeAttempts = 0;
    let disposed = false;
    const backend = {
      kind: 'roost',
      dispose: async () => {
        disposeAttempts += 1;
        if (disposeAttempts === 1) throw new Error('unconfirmed handle release');
        disposed = true;
      },
    } as unknown as SessionBackend;
    let factoryCalls = 0;
    const unregister = registerSessionBackendFactory('roost', async () => {
      factoryCalls += 1;
      return backend;
    });
    try {
      const opened = await createSessionBackend(sessionDoc, { historyBackend: 'roost' });
      expect(opened).toBe(backend);
      await expect(disposeSessionBackend(sessionDoc)).rejects.toThrow('unconfirmed handle release');
      expect(disposed).toBe(false);
      expect(await createSessionBackend(sessionDoc, { historyBackend: 'roost' })).toBe(backend);
      expect(factoryCalls).toBe(1);
      await disposeSessionBackend(sessionDoc);
      expect(disposed).toBe(true);
      expect(disposeAttempts).toBe(2);
      await createSessionBackend(sessionDoc, { historyBackend: 'roost' });
      expect(factoryCalls).toBe(2);
    } finally {
      unregister();
    }
  });

  it('retains the backend binding when destruction races creation and auto-disposal fails', async () => {
    const { sessionDoc } = createBackendHarness();
    const mutableDoc = sessionDoc as unknown as { isDestroyed?: boolean };
    const createdGate = Promise.withResolvers<void>();
    let disposeAttempts = 0;
    let disposed = false;
    const backend = {
      kind: 'roost',
      dispose: async () => {
        disposeAttempts += 1;
        if (disposeAttempts === 1) throw new Error('drain incomplete');
        disposed = true;
      },
    } as unknown as SessionBackend;
    const unregister = registerSessionBackendFactory('roost', async () => {
      await createdGate.promise;
      return backend;
    });
    try {
      const pending = createSessionBackend(sessionDoc, { historyBackend: 'roost' });
      mutableDoc.isDestroyed = true;
      createdGate.resolve();
      await expect(pending).rejects.toThrow('drain incomplete');
      expect(disposed).toBe(false);
      await disposeSessionBackend(sessionDoc);
      expect(disposed).toBe(true);
      expect(disposeAttempts).toBe(2);
    } finally {
      unregister();
    }
  });
});

describe('Loro queue promotion', () => {
  it('uses caller-provided history evidence instead of scanning the full conversation', async () => {
    const { sessionDoc, receipts } = createBackendHarness();
    const backend = await createSessionBackend(sessionDoc);

    const result = await backend.promoteQueuedTurn({
      item: queueItem,
      entry: userEntry,
      existingEntry: userEntry,
      operationId: 'queue:turn-1',
    });

    expect(result).toMatchObject({ status: 'already-applied', operationId: 'queue:turn-1' });
    expect(sessionDoc.sessionData.commands.appendTurn).not.toHaveBeenCalled();
    expect(sessionDoc.sessionData.history.readTurn).not.toHaveBeenCalled();
    await expect(backend.getMessageQueue()).resolves.toEqual([]);
    expect(receipts).toEqual(['activation_published', 'queue_consumed']);
  });

  it('resumes after activation failure without appending the user turn twice', async () => {
    const { sessionDoc, receipts, getHistoryRows, getActivation, getQueueRows } =
      createBackendHarness();
    vi.spyOn(sessionDoc, 'publishUserTurnActivation').mockRejectedValueOnce(
      new Error('activation unavailable')
    );
    const backend = await createSessionBackend(sessionDoc);

    await expect(
      backend.promoteQueuedTurn({
        item: queueItem,
        entry: userEntry,
        operationId: 'queue:turn-1',
      })
    ).rejects.toThrow('activation unavailable');

    await backend.promoteQueuedTurn({
      item: queueItem,
      entry: userEntry,
      existingEntry: userEntry,
      operationId: 'queue:turn-1',
    });

    expect(getHistoryRows()).toEqual([userEntry]);
    expect(getActivation()).toBe(userEntry.id);
    expect(getQueueRows()).toEqual([]);
    expect(receipts).toEqual([
      'prepared',
      'history_accepted',
      'activation_published',
      'queue_consumed',
    ]);
  });

  it.each(['turn-1', 'queue-resend:turn-1'])(
    'keeps a legacy copy out of dispatch for reserved ID %s before history',
    async (id) => {
      const fixture = await createRealLoroBackendFixture();
      const { backend, sessionDoc } = fixture;
      try {
        const first = (await backend.peekReadyMessageQueue())!;
        if (id !== first.userTurnId)
          await sessionDoc.updateMessageQueueItem(first.$cid, { userTurnId: id });
        const item = (await backend.peekReadyMessageQueue())!;
        const doc = sessionDoc.handle!.doc;
        doc.getMap('inputQueueHeads').set(userEntry.id, 'claim-before-history');
        doc.commit();

        const operationId = backend.getQueueOperationId(item);
        await expect(
          backend.promoteQueuedTurn({ item, entry: { ...userEntry, id }, operationId })
        ).rejects.toThrow('revision changed');
        await expect(backend.removeMessageQueueItem(item.$cid, item)).rejects.toThrow(
          'revision changed'
        );
        expect(await backend.readHistory()).toHaveLength(0);
        expect(await fixture.readActivation()).toBeUndefined();
        expect((await backend.peekReadyMessageQueue())?.userTurnId).toBe(otherQueueItem.userTurnId);
        expect((await backend.getMessageQueue()).map((row) => row.userTurnId)).toEqual([
          id,
          otherQueueItem.userTurnId,
        ]);
      } finally {
        await fixture.dispose();
      }
    }
  );

  it('leaves an edited mq row intact if its body changes after activation', async () => {
    const fixture = await createRealLoroBackendFixture();
    const { backend, sessionDoc } = fixture;
    try {
      const item = (await backend.getMessageQueue())[0]!;
      const operationId = backend.getQueueOperationId(item);
      const publish = sessionDoc.publishUserTurnActivation.bind(sessionDoc);
      vi.spyOn(sessionDoc, 'publishUserTurnActivation').mockImplementation(async (id) => {
        await publish(id);
        await sessionDoc.updateMessageQueueItem(item.$cid, { task: 'new text' });
      });
      await expect(
        backend.promoteQueuedTurn({ item, entry: userEntry, operationId })
      ).rejects.toThrow('revision changed');
      const updated = (await backend.getMessageQueue())[0]!;
      expect(updated.task).toBe('new text');
      // The Rust daemon can take over this interrupted promotion.
      expect(await fixture.readPromotionRecord(operationId)).toMatchObject({
        state: 'activation_published',
        sourceFingerprint: '77010f51a7271e9739b1e9249757dfe46cd699b103bf8283233befe80bf682ba',
      });
      expect((await fixture.readCopies(userEntry.id)).map((row) => row.items)).toEqual([
        userEntry.items,
      ]);
      await expect(
        backend.promoteQueuedTurn({ item: updated, entry: userEntry, operationId })
      ).rejects.toThrow('revision changed');
      expect((await backend.getMessageQueue()).map((row) => row.task)).toEqual([
        'new text',
        'hello',
      ]);
    } finally {
      await fixture.dispose();
    }
  });

  it('keeps unrelated queue rows in place when consuming the promoted row', async () => {
    const { sessionDoc, setQueueRows } = createBackendHarness();
    setQueueRows([queueItem, otherQueueItem]);
    const backend = await createSessionBackend(sessionDoc);

    await backend.promoteQueuedTurn({
      item: queueItem,
      entry: userEntry,
      operationId: 'queue:turn-1',
    });

    await expect(backend.getMessageQueue()).resolves.toEqual([otherQueueItem]);
  });
});

// A failed release must keep the original backend reachable for the next attempt.
it('retries the same backend after release failure without creating a second writer', async () => {
  let held = true;
  let fail = true;
  const backend = {
    kind: 'roost',
    initialize: async () => undefined,
    dispose: async () => {
      if (fail) throw new Error('retained writer');
      held = false;
    },
  } as unknown as SessionBackend;
  const doc = { sessionId: 'release-retry' } as SessionDocument;
  const unregister = registerSessionBackendFactory('roost', async () => backend);
  try {
    expect(await createSessionBackend(doc, { historyBackend: 'roost' })).toBe(backend);
    await expect(disposeSessionBackend(doc)).rejects.toThrow('retained writer');
    expect(held).toBe(true);
    expect(await createSessionBackend(doc, { historyBackend: 'roost' })).toBe(backend);
    fail = false;
    await disposeSessionBackend(doc);
    expect(held).toBe(false);
  } finally {
    unregister();
  }
});

describe('Loro transcript reads', () => {
  it('reads the latest visible turns of a local Session with their total, as before the engine', async () => {
    const repo = await LoroRepo.create({});
    const sessionDoc = new SessionDocument(
      repo,
      'loro-transcript' as SessionId,
      async () => undefined
    );
    await sessionDoc.initOffline(undefined, { historyBackend: 'loro' });
    const backend = await createSessionBackend(sessionDoc, { historyBackend: 'loro' });
    const controlPort: SessionControlPort = backend;
    const readPort: SessionHistoryReadPort = backend;
    const writePort: SessionHistoryWritePort = backend;
    const { commands } = sessionDoc.sessionData;
    try {
      for (let i = 0; i < 400; i++)
        await commands.appendTurn({
          id: `turn-${i}`,
          role: i % 2 === 0 ? 'user' : 'assistant',
          timestamp: '2026-01-01T00:00:00.000Z',
          items: [{ type: 'text', text: i % 5 === 0 ? '  ' : `body ${i}` }],
          ...(i % 2 === 0 ? {} : { userTurnId: `turn-${i - 1}` }),
        } as never);
      const every = toSessionTranscriptEntries(await readPort.readHistory());
      expect(await readSessionTranscript(readPort, { limit: 50 })).toEqual({
        total: every.length,
        hasMore: true,
        entries: every.slice(-50),
      });
      expect((await readHistoryEntry(readPort, 'turn-1'))?.id).toBe('turn-1');
      expect(await controlPort.getMessageQueue()).toEqual([]);
      await writePort.flushLocalWrites();
    } finally {
      await repo.destroy();
    }
  });
});
