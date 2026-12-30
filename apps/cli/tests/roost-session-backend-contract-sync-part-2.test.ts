import { resolveLatestSessionGoalFromHistory, type SessionGoalMessage } from '@lody/shared';
import {
  hashHistoryEntryForVersion,
  hashText,
  type HistoryImportInput,
} from '@lody/shared/session-data';
import { Identity } from '@loro-dev/roost';
import { RoostNativeClient } from '@loro-dev/roost-node';
import { fromApplicationJson, NodeLodyHistory } from '@loro-dev/roost/lody-history';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MessageHandler } from '../src/lib/message-handler';
import * as goalIndex from '../src/session/roost-goal-projection';
import { RoostHistoryGeneration } from '../src/session/roost-history-generation';
import { loadRoostOwnerLegacy } from '../src/session/roost-writer-identity';
import { createSessionBackend } from '../src/session/session-backend';
import {
  coldHistoryHandlerFixture,
  invalidateGoalIndex,
  nativeAssistant,
  nativeDirectory,
  nativeFixture,
  nativeUser,
  nextOrdinal,
  registerRoostNativeBackendSuite,
} from './roost-session-backend-test-helpers';

registerRoostNativeBackendSuite();
describe('Production Roost history semantics (projections, patches and goals)', () => {
  it('clears a goal and closes the ACP turn while a cold goal index read is stalled, then refreshes it', async () => {
    const live = await coldHistoryHandlerFixture(1);
    const sessionId = [...live.docs.keys()][0]!;
    const fixture = await nativeFixture(sessionId);
    const host = live.handler as unknown as {
      beginConversationTurn(id: typeof sessionId, userTurnId: string): string;
      enqueueSessionNoticeHistoryPersist(id: typeof sessionId, run: () => Promise<void>): void;
      persistThreadGoalClear(id: typeof sessionId, threadId: string): Promise<void>;
      finalizeACPState(id: typeof sessionId, turnId: string, reason: string): Promise<void>;
    };
    const goal = {
      type: 'goal' as const,
      threadId: 'earlier',
      objective: 'Keep',
      status: 'active' as const,
    };
    await fixture.backend.appendHistoryTurn({ ...nativeAssistant('goal-source'), items: [goal] });
    for (let i = 0; i < 45; i++)
      await fixture.backend.appendHistoryTurn({ ...nativeUser(`old-${i}`), status: 'handled' });
    await fixture.close();
    await live.ready(sessionId);
    expect(
      await live.rpc.writeSessionHistoryForRpc(sessionId, 'append', {
        entry: { ...nativeUser('input'), status: 'processing' },
      })
    ).toMatchObject({ success: true });
    const backend = await createSessionBackend(live.docs.get(sessionId)!);
    const reply = host.beginConversationTurn(sessionId, 'input');
    await backend.appendHistoryTurn({ ...nativeAssistant(reply), userTurnId: 'input' });
    const entered = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>();
    const read = goalIndex.readGoalProjection;
    const held = vi.spyOn(goalIndex, 'readGoalProjection').mockImplementation(async (...args) => {
      const old = await read(...args);
      entered.resolve();
      await resume.promise;
      return old;
    });
    const result = backend.readLatestGoal();
    try {
      await entered.promise;
      host.enqueueSessionNoticeHistoryPersist(sessionId, () =>
        host.persistThreadGoalClear(sessionId, goal.threadId)
      );
      await host.finalizeACPState(sessionId, reply, 'end_turn');
      await backend.applyHistoryAction({ kind: 'user-status', turnId: 'input', status: 'handled' });
      expect(await backend.readTurn('goal-source')).toMatchObject({
        turn: { items: [{ ...goal, status: 'cleared' }] },
      });
      expect(await backend.readTurn(reply)).toMatchObject({ turn: { finished: true } });
      expect(await backend.readTurn('input')).toMatchObject({ turn: { status: 'handled' } });
      await backend.appendHistoryTurn({
        ...nativeAssistant('new-goal'),
        items: [{ ...goal, objective: 'Revised' }],
      });
      resume.resolve();
      expect(await result).toMatchObject({ objective: 'Revised' });
    } finally {
      resume.resolve();
      held.mockRestore();
      await Promise.allSettled([result]);
      await live.close();
    }
  });

  it('reads a persisted old goal without history bodies and returns an isolated goal', async () => {
    let fixture = await nativeFixture();
    const id = fixture.doc.sessionId;
    const goal = {
      type: 'goal' as const,
      threadId: 'old',
      objective: 'Retain',
      status: 'active' as const,
    };
    await fixture.backend.appendHistoryTurn({ ...nativeAssistant('old-goal'), items: [goal] });
    for (let i = 0; i < 45; i++) await fixture.backend.appendHistoryTurn(nativeUser(`plain-${i}`));
    await fixture.close();
    fixture = await nativeFixture(id);
    const readGoal = fixture.backend.readLatestGoal;
    if (!readGoal) throw new Error('Missing Native goal query');
    const full = vi
      .spyOn(NodeLodyHistory.prototype, 'readVisiblePrimaries')
      .mockRejectedValue(new Error('body unavailable'));
    const page = vi
      .spyOn(NodeLodyHistory.prototype, 'readVisiblePrimaryPage')
      .mockRejectedValue(new Error('body unavailable'));
    try {
      const actual = await readGoal();
      expect(actual).toEqual(goal);
      if (actual) actual.objective = 'caller mutation';
      expect(await readGoal()).toEqual(goal);
    } finally {
      full.mockRestore();
      page.mockRestore();
    }
  });

  it('scans an unknown goal projection through state overlays without retaining old bodies or publishing it', async () => {
    let fixture = await nativeFixture();
    const id = fixture.doc.sessionId;
    const goal = (status: 'active' | 'paused'): SessionGoalMessage => ({
      type: 'goal',
      threadId: 'scan',
      objective: 'Retain',
      status,
    });
    await fixture.backend.appendHistoryTurn({
      ...nativeAssistant('first-goal'),
      items: [goal('active')],
    });
    await fixture.backend.appendHistoryTurn({
      ...nativeAssistant('newer-goal'),
      items: [goal('active')],
    });
    for (let i = 0; i < 45; i++)
      await fixture.backend.appendHistoryTurn(nativeUser(`scan-plain-${i}`));
    await fixture.backend.applyHistoryAction({
      kind: 'upsert-turn',
      turn: { ...nativeAssistant('newer-goal'), items: [goal('paused')] } as never,
    });
    const reference = resolveLatestSessionGoalFromHistory(await fixture.backend.readHistory());
    const { ownerId: owner } = await loadRoostOwnerLegacy(join(nativeDirectory, 'history.db'));
    const client = new RoostNativeClient({
      dbPath: join(nativeDirectory, 'history.db'),
      owner,
      allowedOwners: [owner],
      maxQueuedRequests: 32,
      maxQueuedBytes: 8 * 1024 * 1024,
    });
    await client.ready;
    const host = client.stream(`lody-session:${id}`);
    const key = { table: 'lody_goal_projection_v1', key: new Uint8Array() };
    const invalid = new TextEncoder().encode('{invalid');
    try {
      await host.writeBatch([], { indexPuts: [{ ...key, value: invalid }] });
      await fixture.close();
      fixture = await nativeFixture(id);
      const readGoal = fixture.backend.readLatestGoal;
      if (!readGoal) throw new Error('Missing Native goal query');
      const full = vi
        .spyOn(NodeLodyHistory.prototype, 'readVisiblePrimaries')
        .mockRejectedValue(new Error('whole read forbidden'));
      try {
        expect(await readGoal()).toEqual(reference);
        expect(await host.readIndex([key])).toEqual([invalid]);
        const body = new Error('old body unavailable');
        const page = vi
          .spyOn(NodeLodyHistory.prototype, 'readVisiblePrimaryPage')
          .mockRejectedValue(body);
        const indexed = vi
          .spyOn(NodeLodyHistory.prototype, 'readVisibleMessagesByTurnIds')
          .mockRejectedValue(body);
        try {
          expect(await readGoal()).toEqual(reference);
          await expect(fixture.backend.history.readAt(0)).rejects.toBe(body);
          expect(await fixture.backend.history.readAt(46)).toMatchObject({
            state: 'ready',
            turn: { id: 'scan-plain-44' },
          });
        } finally {
          page.mockRestore();
          indexed.mockRestore();
        }
      } finally {
        full.mockRestore();
      }
    } finally {
      await client.close();
    }
  });

  it('preserves GC metadata fallback, non-active overrides and read failures', async () => {
    const fixture = await nativeFixture();
    const legacy: SessionGoalMessage = {
      type: 'goal',
      threadId: 'legacy',
      objective: 'Retain',
      status: 'active',
    };
    const ports = {
      workspaceDocument: {
        peekSessionDoc: () => undefined,
        openIdleSessionReader: async () => undefined,
        getOrCreateSessionDoc: async () => ({ getMetaState: async () => ({ latestGoal: legacy }) }),
      },
      getSessionBackend: async () => fixture.backend,
    };
    const receiver = ports as unknown as MessageHandler;
    expect(await MessageHandler.prototype.hasActiveGoal.call(receiver, fixture.doc.sessionId)).toBe(
      true
    );
    await fixture.backend.appendHistoryTurn({
      ...nativeAssistant('cleared-goal'),
      items: [{ ...legacy, status: 'cleared' }],
    });
    expect(await MessageHandler.prototype.hasActiveGoal.call(receiver, fixture.doc.sessionId)).toBe(
      false
    );
    const failure = new Error('goal read failed');
    const failed = {
      ...ports,
      getSessionBackend: async () => ({
        readLatestGoal: async () => {
          throw failure;
        },
      }),
    } as unknown as MessageHandler;
    await expect(
      MessageHandler.prototype.hasActiveGoal.call(failed, fixture.doc.sessionId)
    ).rejects.toBe(failure);
    const rpc = {
      ...ports,
      getSessionBackend: async () => ({
        readLatestGoal: async () => ({ ...legacy, status: 'paused' }),
      }),
    } as unknown as MessageHandler;
    expect(await MessageHandler.prototype.hasActiveGoal.call(rpc, fixture.doc.sessionId)).toBe(
      false
    );
  });

  it('keeps goal queries current after goal commands, removal, copying and reopen', async () => {
    let fixture = await nativeFixture();
    const id = fixture.doc.sessionId;
    const goal = (threadId: string): SessionGoalMessage => ({
      type: 'goal',
      threadId,
      objective: 'Retain',
      status: 'active',
    });
    await fixture.backend.appendHistoryTurn({
      ...nativeAssistant('goal-older'),
      items: [goal('older')],
    });
    await fixture.backend.appendHistoryTurn({
      ...nativeAssistant('goal-newer'),
      items: [goal('newer')],
    });
    const assertCurrent = async () => {
      if (!fixture.backend.readLatestGoal) throw new Error('Missing Native goal query');
      expect(await fixture.backend.readLatestGoal()).toEqual(
        resolveLatestSessionGoalFromHistory(await fixture.backend.readHistory())
      );
    };
    await assertCurrent();
    await fixture.backend.applyHistoryAction({
      kind: 'clear-goal',
      threadId: 'newer',
      updatedAt: 1,
    });
    await assertCurrent();
    expect(await fixture.backend.readLatestGoal?.()).toMatchObject({
      threadId: 'newer',
      status: 'cleared',
    });
    await fixture.backend.applyHistoryAction({
      kind: 'upsert-goal',
      goal: { ...goal('newer'), status: 'paused' },
      fallback: nativeAssistant('fallback') as never,
    });
    await assertCurrent();
    const copy = await fixture.backend.captureForkSnapshot();
    const destination = await nativeFixture();
    await destination.backend.importForkHistory(copy, copy.history);
    expect(await destination.backend.readLatestGoal?.()).toMatchObject({
      threadId: 'newer',
      status: 'paused',
    });
    await fixture.close();
    fixture = await nativeFixture(id);
    await assertCurrent();
    await fixture.backend.applyHistoryAction({ kind: 'remove-turn', turnId: 'goal-newer' });
    await assertCurrent();
    expect(await fixture.backend.readLatestGoal?.()).toMatchObject({
      threadId: 'older',
      status: 'active',
    });
    await fixture.backend.applyHistoryAction({ kind: 'remove-turn', turnId: 'goal-older' });
    await assertCurrent();
    expect(await fixture.backend.readLatestGoal?.()).toBeNull();
  });

  it('retries goal inspection when an older goal changes in place between pages', async () => {
    let fixture = await nativeFixture();
    const id = fixture.doc.sessionId;
    const goal: SessionGoalMessage = {
      type: 'goal',
      threadId: 'raced',
      objective: 'Retain',
      status: 'paused',
    };
    await fixture.backend.appendHistoryTurn({ ...nativeAssistant('raced-goal'), items: [goal] });
    for (let i = 0; i < 45; i++)
      await fixture.backend.appendHistoryTurn(nativeUser(`raced-plain-${i}`));
    await fixture.close();
    await invalidateGoalIndex(id);
    fixture = await nativeFixture(id);
    const peer = await nativeFixture(fixture.doc.sessionId);
    const readPage = NodeLodyHistory.prototype.readVisiblePrimaryPage;
    let changed = false;
    vi.spyOn(NodeLodyHistory.prototype, 'readVisiblePrimaryPage').mockImplementation(
      async function (this: NodeLodyHistory, ...args) {
        const page = await readPage.apply(this, args);
        if (!changed && page.entries.some((row) => row.primary.businessId === 'raced-goal')) {
          changed = true;
          await peer.backend.applyHistoryAction({
            kind: 'upsert-turn',
            turn: {
              ...nativeAssistant('raced-goal'),
              items: [{ ...goal, status: 'active' }],
            } as never,
          });
        }
        return page;
      }
    );
    expect(await fixture.backend.readLatestGoal?.()).toEqual({ ...goal, status: 'active' });
    expect(changed).toBe(true);
    expect(await fixture.backend.readLatestGoal?.()).toEqual({ ...goal, status: 'active' });
  });

  it('rechecks the history generation when goal inspection races an index-only activation', async () => {
    const id = `native-goal-pointer-${nextOrdinal()}`;
    let client: RoostNativeClient | undefined;
    const onChanges = RoostNativeClient.prototype.onChanges;
    const capture = vi.spyOn(RoostNativeClient.prototype, 'onChanges').mockImplementation(function (
      ...args
    ) {
      client = this;
      return onChanges.apply(this, args);
    });
    const fixture = await nativeFixture(id);
    capture.mockRestore();
    if (!client) throw new Error('Expected Native history owner');
    for (let i = 0; i < 45; i++)
      await fixture.backend.appendHistoryTurn(nativeUser(`goal-pointer-old-${i}`));
    const goal: SessionGoalMessage = {
      type: 'goal',
      threadId: 'activated',
      objective: 'Keep active',
      status: 'active',
    };
    const { ownerId: owner } = await loadRoostOwnerLegacy(join(nativeDirectory, 'history.db'));
    const generation = new RoostHistoryGeneration(client, owner, id);
    await generation.replace(
      [{ ...nativeAssistant('goal-pointer-new'), items: [goal] }],
      'goal-pointer-stage'
    );
    const raw = client.stream(`lody-session:${id}`);
    const pointer = { table: 'lody_history_generation_v1', key: new TextEncoder().encode('next') };
    const [activation] = await raw.readIndex([pointer]);
    if (!activation) throw new Error('Expected staged activation');
    await raw.compareAndWriteIndex(
      [{ ...pointer, value: activation }],
      [{ ...pointer, value: null }]
    );
    await fixture.close();
    await invalidateGoalIndex(id);
    let armed = false;
    vi.spyOn(RoostNativeClient.prototype, 'onChanges').mockImplementation(
      function (stream, listener, options) {
        client = this;
        return onChanges.call(
          this,
          stream,
          (cursor, key) => {
            if (!armed) listener(cursor, key);
          },
          options
        );
      }
    );
    const reopened = await nativeFixture(id);
    await reopened.backend.flushLocalWrites();
    const readPage = NodeLodyHistory.prototype.readVisiblePrimaryPage;
    let switched = false;
    vi.spyOn(NodeLodyHistory.prototype, 'readVisiblePrimaryPage').mockImplementation(
      async function (...args) {
        const result = await readPage.apply(this, args);
        if (armed && !switched) {
          switched = true;
          const before = await this.observedEventCursor();
          await this.stream.compareAndWriteIndex(
            [{ ...pointer, value: null }],
            [{ ...pointer, value: activation }]
          );
          expect(await this.observedEventCursor()).toBe(before);
        }
        return result;
      }
    );
    armed = true;
    try {
      expect(await reopened.backend.readLatestGoal?.()).toEqual(goal);
      expect(switched).toBe(true);
      expect(await reopened.backend.readLatestGoal?.()).toEqual(goal);
    } finally {
      armed = false;
    }
  });

  it('does not advance a goal cache across a concurrent owner write', async () => {
    const first = await nativeFixture();
    await first.backend.appendHistoryTurn(nativeUser('concurrent-goal-u'));
    await first.backend.appendHistoryTurn({
      ...nativeAssistant('concurrent-goal-a'),
      finished: true,
      acpTurnId: 'concurrent-boundary',
    });
    await first.backend.appendHistoryTurn(nativeUser('concurrent-tail-u'));
    await first.backend.appendHistoryTurn({
      ...nativeAssistant('concurrent-tail-a'),
      items: [{ type: 'text', text: 'start' }],
    });
    // Prime an applied content/goal checkpoint, then race its reuse in the next
    // command. A matching cached cursor must not hide a subsequent peer event.
    await first.backend.applyAgentBatch({
      targetAssistantEntryId: 'concurrent-tail-a',
      operationIds: ['concurrent-goal-prime'],
      contents: [{ type: 'text', text: 'warm' }],
    });
    const peer = await nativeFixture(first.doc.sessionId);
    const original = RoostHistoryGeneration.prototype.commitPatches;
    let injected = false;
    const spy = vi
      .spyOn(RoostHistoryGeneration.prototype, 'commitPatches')
      .mockImplementation(async function (...args) {
        const result = await original.apply(this, args);
        if (!injected) {
          injected = true;
          expect(result.derivedIndexesApplied).toBe(true);
          await peer.backend.applyHistoryAction({
            kind: 'upsert-turn',
            turn: {
              ...nativeAssistant('concurrent-goal-a'),
              finished: true,
              acpTurnId: 'concurrent-boundary',
              items: [
                {
                  type: 'goal',
                  threadId: 'concurrent-goal',
                  objective: 'Do not discard',
                  status: 'active',
                },
              ],
            } as never,
          });
        }
        return result;
      });
    try {
      await first.backend.applyAgentBatch({
        targetAssistantEntryId: 'concurrent-tail-a',
        operationIds: ['concurrent-goal-append'],
        contents: [{ type: 'text', text: '🙂' }],
      });
    } finally {
      spy.mockRestore();
    }
    expect(injected).toBe(true);
    expect(
      await first.backend.replaceEditableTail({
        expectedUserTurnId: 'concurrent-tail-u',
        expectedForkTurnId: 'concurrent-boundary',
        replacement: nativeUser('concurrent-replacement') as never,
      })
    ).toEqual({ status: 'rejected', reason: { code: 'active_goal' } });
    expect((await first.backend.readHistory()).map((entry) => entry.id)).toEqual([
      'concurrent-goal-u',
      'concurrent-goal-a',
      'concurrent-tail-u',
      'concurrent-tail-a',
    ]);
  });

  it('refreshes the same-session prefix edit after its committed activation loses the reply', async () => {
    const fixture = await nativeFixture();
    await fixture.backend.appendHistoryTurn(nativeUser('lost-u'));
    await fixture.backend.appendHistoryTurn(nativeAssistant('lost-a'));
    const original = NodeLodyHistory.prototype.supersedeAndAppend;
    const spy = vi
      .spyOn(NodeLodyHistory.prototype, 'supersedeAndAppend')
      .mockImplementationOnce(async function (...args) {
        await original.apply(this, args);
        throw new Error('Injected lost branch reply');
      });
    let result: Awaited<ReturnType<typeof fixture.backend.replaceEditableTail>>;
    try {
      result = await fixture.backend.replaceEditableTail({
        expectedUserTurnId: 'lost-u',
        expectedForkTurnId: undefined,
        replacement: nativeUser('lost-replacement') as never,
      });
    } finally {
      spy.mockRestore();
    }
    expect(result.status).toBe('indeterminate');
    expect(await fixture.backend.history.count()).toBe(1);
    expect(await fixture.backend.history.readAt(0)).toMatchObject({
      state: 'ready',
      turn: { id: 'lost-replacement' },
    });
    await fixture.backend.flushLocalWrites();
    expect(await fixture.backend.history.getPublication!()).toMatchObject({ historyCount: 1 });
    expect((await fixture.backend.readHistory()).map((entry) => entry.id)).toEqual([
      'lost-replacement',
    ]);
  });

  it('keeps an import baseline with its native commit when the Loro cursor projection fails', async () => {
    const fixture = await nativeFixture();
    const entry = { ...nativeUser('import-u'), status: 'handled' as const, read: true };
    const hashes = [hashHistoryEntryForVersion(entry as never, 2)];
    const input: HistoryImportInput = {
      mode: 'initialize',
      replay: {
        history: [entry as never],
        turnHashes: hashes,
        replayDigest: hashText(hashes.join('\n')),
        hashVersion: 2,
        droppedNotifications: 0,
      },
    };
    const spy = vi
      .spyOn(fixture.doc, 'setExternalHistoryCursor')
      .mockRejectedValueOnce(new Error('Injected import cursor failure'));
    expect(await fixture.backend.applyHistoryImport(input)).toMatchObject({
      status: 'indeterminate',
    });
    spy.mockRestore();
    await fixture.close();
    const reopened = await nativeFixture(fixture.doc.sessionId);
    expect(
      await reopened.backend.applyHistoryImport({
        ...input,
        mode: 'refresh',
        externalHistory: {
          importedTurnCount: 1,
          importedTurnHashes: hashes,
          replayDigest: input.replay.replayDigest,
          hashVersion: 2,
        },
      })
    ).toMatchObject({ status: 'accepted', appended: 0 });
    expect(await reopened.backend.readHistory()).toMatchObject([{ id: 'import-u' }]);
    expect((await reopened.doc.getExternalHistoryCursor())?.importedTurnHashes).toEqual(hashes);
  });

  it('continues a permission-bearing assistant with sparse tool updates and text', async () => {
    const fixture = await nativeFixture();
    await fixture.backend.appendHistoryTurn({
      ...nativeAssistant('live-permission-a'),
      items: [
        {
          type: 'tool_call',
          toolCallId: 'live-tool',
          status: 'pending',
          permissionRequest: {
            requestId: 'live-request',
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
          },
        },
      ],
    });
    expect(
      await fixture.backend.respondPermission('live-request', {
        outcome: 'selected',
        optionId: 'allow',
      })
    ).toBe(true);
    const permissionCheckpoint = await fixture.backend.history.getCheckpoint!();
    await fixture.backend.applyAgentBatch({
      targetAssistantEntryId: 'live-permission-a',
      notifications: [
        {
          sessionId: 'acp-test',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'live-tool',
            status: 'completed',
          },
        },
        {
          sessionId: 'acp-test',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'continued after approval' },
          },
        },
      ],
      operationIds: ['permission-tool-update', 'permission-text-update'],
    });
    const permissionChanges = await fixture.backend.history.readChanges!(permissionCheckpoint, {
      withPatches: true,
    });
    expect(permissionChanges.state).toBe('ready');
    if (permissionChanges.state !== 'ready') throw new Error('Expected permission changes');
    expect(permissionChanges.patches).toBeUndefined();
    expect(await fixture.backend.readTurn('live-permission-a')).toMatchObject({
      state: 'ready',
      turn: {
        finished: false,
        items: [
          {
            status: 'completed',
            permissionRequest: { outcome: { outcome: 'selected', optionId: 'allow' } },
          },
          { text: 'continued after approval' },
        ],
      },
    });
    await fixture.close();
    expect(
      await (await nativeFixture(fixture.doc.sessionId)).backend.readTurn('live-permission-a')
    ).toMatchObject({
      state: 'ready',
      turn: {
        items: [
          { permissionRequest: { outcome: { optionId: 'allow' } } },
          { text: 'continued after approval' },
        ],
      },
    });
  });

  it('keeps a sealed user status correction separate from ongoing assistant output, including reopen', async () => {
    const fixture = await nativeFixture();
    await fixture.backend.appendHistoryTurn(nativeUser('u'));
    await fixture.backend.appendHistoryTurn(nativeAssistant('a'));
    await fixture.backend.applyHistoryAction({ kind: 'user-status', turnId: 'u', status: 'seen' });
    await fixture.backend.applyHistoryAction({
      kind: 'user-status',
      turnId: 'u',
      status: 'processing',
    });
    await fixture.backend.applyAgentBatch({
      targetAssistantEntryId: 'a',
      contents: [{ type: 'text', text: 'continued' }],
      operationIds: ['status-output'],
    });
    expect(await fixture.backend.readHistory()).toMatchObject([
      { id: 'u', status: 'processing' },
      { id: 'a', items: [{ type: 'text', text: 'continued' }], finished: false },
    ]);
    await fixture.close();
    const reopened = await nativeFixture(fixture.doc.sessionId);
    expect(await reopened.backend.readHistory()).toMatchObject([
      { id: 'u', status: 'processing' },
      { id: 'a', items: [{ type: 'text', text: 'continued' }] },
    ]);
  });

  it('answers an older permission by request id and continues the current assistant', async () => {
    const fixture = await nativeFixture();
    await fixture.backend.appendHistoryTurn({
      ...nativeAssistant('permission-a'),
      items: [
        {
          type: 'tool_call',
          toolCallId: 'tool',
          status: 'pending',
          permissionRequest: {
            requestId: 'native-request',
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
          },
        },
      ],
    });
    await fixture.backend.appendHistoryTurn(nativeAssistant('current-a'));
    expect(
      await fixture.backend.respondPermission('native-request', {
        outcome: 'selected',
        optionId: 'allow',
      })
    ).toBe(true);
    expect(
      await fixture.backend.respondPermission('native-request', {
        outcome: 'selected',
        optionId: 'allow',
      })
    ).toBe(false);
    await fixture.backend.applyAgentBatch({
      targetAssistantEntryId: 'current-a',
      contents: [{ type: 'text', text: 'current output' }],
      operationIds: ['permission-current-output'],
    });
    await fixture.backend.applyAgentBatch({
      targetAssistantEntryId: 'permission-a',
      contents: [{ type: 'text', text: 'tool finished' }],
      operationIds: ['permission-late-output'],
    });
    expect(await fixture.backend.readTurn('permission-a')).toMatchObject({
      state: 'ready',
      turn: {
        items: [
          { permissionRequest: { outcome: { outcome: 'selected', optionId: 'allow' } } },
          { type: 'text', text: 'tool finished' },
        ],
      },
    });
    expect(await fixture.backend.readTurn('current-a')).toMatchObject({
      state: 'ready',
      turn: { finished: false, items: [{ text: 'current output' }] },
    });
  });

  it('routes permission requests past queued user tails and onto explicit finalized continuations via Roost index', async () => {
    const fixture = await nativeFixture();
    await fixture.backend.appendHistoryTurn(nativeUser('u-1'));
    await fixture.backend.appendHistoryTurn({
      ...nativeAssistant('a-1'),
      items: [{ type: 'tool_call', toolCallId: 'tc-shared', status: 'completed' }],
    });
    await fixture.backend.applyHistoryAction({
      kind: 'finish-assistant',
      turnId: 'a-1',
      endedAt: 100,
    });
    await fixture.backend.appendHistoryTurn(nativeUser('u-2'));
    await fixture.backend.appendHistoryTurn(nativeAssistant('a-2'));
    await fixture.backend.appendHistoryTurn({ ...nativeUser('u-queued'), status: 'pending' });

    const applyPerm = (
      requestId: string,
      toolCallId: string,
      target?: { mode: 'active' | 'finalized-continuation'; assistantEntryId: string }
    ) =>
      fixture.backend
        .applyHistoryAction({
          kind: 'permission-request',
          requestId,
          request: {
            sessionId: 'acp-test',
            toolCall: { toolCallId, title: 'Bash', kind: 'execute' },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
          },
          ...(target ? { target } : {}),
        })
        .then((r) => r.matched);

    expect(await applyPerm('req-queued', 'tc-queued')).toBe(true);
    await fixture.backend.applyHistoryAction({
      kind: 'finish-assistant',
      turnId: 'a-2',
      endedAt: 200,
    });
    expect(
      await applyPerm('req-refused', 'tc-shared', { mode: 'active', assistantEntryId: 'a-2' })
    ).toBe(false);
    expect(
      await applyPerm('req-bg', 'tc-shared', {
        mode: 'finalized-continuation',
        assistantEntryId: 'a-2',
      })
    ).toBe(true);
    expect(await fixture.backend.readTurn('a-1')).toMatchObject({
      state: 'ready',
      turn: { items: [{ type: 'tool_call', toolCallId: 'tc-shared', status: 'completed' }] },
    });
    expect(await fixture.backend.readTurn('a-2')).toMatchObject({
      state: 'ready',
      turn: {
        finished: true,
        items: [
          { toolCallId: 'tc-queued', permissionRequest: { requestId: 'req-queued' } },
          { toolCallId: 'tc-shared', permissionRequest: { requestId: 'req-bg' } },
        ],
      },
    });
  });

  it('copies a held source snapshot with a new Fork notice before target initialization', async () => {
    const source = await nativeFixture();
    const target = await nativeFixture();
    await source.backend.appendHistoryTurn(nativeUser('fork-u'));
    await target.backend.appendHistoryTurn({ ...nativeAssistant('target-init'), role: 'system' });
    const snapshot = await source.backend.captureForkSnapshot();
    await source.close();
    snapshot.history[0]!.items![0] = { type: 'text', text: 'authored copy' };
    await target.backend.importForkHistory(snapshot, [
      ...snapshot.history,
      {
        id: 'fork-origin',
        role: 'system',
        timestamp: '2026-10-09T00:00:00.000Z',
        items: [
          {
            type: 'system_notice',
            name: 'session_fork_origin',
            meta: {
              sourceSessionId: source.doc.sessionId,
              sourceTurnId: 'fork-u',
              sourceTitle: 'Source session',
            },
          },
        ],
        fileDiff: [],
      },
    ]);
    expect((await target.backend.readHistory()).map((entry) => entry.id)).toEqual([
      'fork-u',
      'fork-origin',
      'target-init',
    ]);
    await expect(target.backend.importForkHistory(snapshot, snapshot.history)).rejects.toThrow(
      'copy_target_conflict'
    );
    await expect(
      target.backend.importForkHistory({ ...snapshot, storageSnapshot: { history: [] } }, [])
    ).rejects.toThrow('invalid_snapshot');
  });

  it('leaves the old branch intact if preparing a structural replacement fails', async () => {
    const fixture = await nativeFixture();
    await fixture.backend.appendHistoryTurn(nativeUser('old-u'));
    await fixture.backend.appendHistoryTurn(nativeAssistant('old-a'));
    const before = await fixture.backend.readHistory();
    const original = RoostNativeClient.prototype.request;
    let stages = 0;
    const spy = vi
      .spyOn(RoostNativeClient.prototype, 'request')
      .mockImplementation(async function (input, options) {
        if (
          (input.stream === `lody-session:${fixture.doc.sessionId}` ||
            input.stream.startsWith(`lody-session:${fixture.doc.sessionId}:`)) &&
          input.method === 'writeBatch' &&
          ++stages === 1
        )
          throw new Error('Injected stage failure');
        return original.call(this, input, options);
      });
    await expect(
      fixture.backend.applyHistoryAction({
        kind: 'upsert-turn',
        turn: nativeUser('insert-u') as never,
        beforeTurnId: 'old-u',
      })
    ).rejects.toThrow('Injected stage failure');
    spy.mockRestore();
    expect(await fixture.backend.readHistory()).toEqual(before);
    await fixture.backend.applyHistoryAction({
      kind: 'upsert-turn',
      turn: nativeUser('insert-u') as never,
      beforeTurnId: 'old-u',
    });
    await fixture.backend.applyHistoryAction({ kind: 'remove-turn', turnId: 'old-u' });
    expect((await fixture.backend.readHistory()).map((entry) => entry.id)).toEqual([
      'insert-u',
      'old-a',
    ]);
    await fixture.close();
    expect(
      (await (await nativeFixture(fixture.doc.sessionId)).backend.readHistory()).map(
        (entry) => entry.id
      )
    ).toEqual(['insert-u', 'old-a']);
  });

  it('refreshes count and position reads after a committed generation loses its reply', async () => {
    const source = await nativeFixture();
    for (const id of ['copied-one', 'copied-two', 'copied-three'])
      await source.backend.appendHistoryTurn(nativeUser(id));
    const snapshot = await source.backend.captureForkSnapshot();
    for (const reader of ['count', 'readAt', 'readDirectory'] as const) {
      const target = await nativeFixture();
      await target.backend.appendHistoryTurn(nativeUser('target-u'));
      await target.backend.appendHistoryTurn(nativeAssistant('target-a'));
      const original = RoostHistoryGeneration.prototype.replace;
      const spy = vi
        .spyOn(RoostHistoryGeneration.prototype, 'replace')
        .mockImplementationOnce(async function (...args) {
          await original.apply(this, args);
          throw new Error('Injected lost activation reply');
        });
      await expect(target.backend.importForkHistory(snapshot, snapshot.history)).rejects.toThrow(
        'Injected lost activation reply'
      );
      spy.mockRestore();
      if (reader === 'count') expect(await target.backend.history.count()).toBe(5);
      if (reader === 'readAt')
        expect(await target.backend.history.readAt(4)).toMatchObject({
          state: 'ready',
          turn: { id: 'target-a' },
        });
      if (reader === 'readDirectory')
        expect(await target.backend.history.readDirectory(4, 5)).toMatchObject([
          { position: 4, turnId: 'target-a' },
        ]);
      await target.backend.flushLocalWrites();
      expect(await target.backend.history.getPublication!()).toMatchObject({ historyCount: 5 });
      expect((await target.backend.readHistory()).map((entry) => entry.id)).toEqual([
        'copied-one',
        'copied-two',
        'copied-three',
        'target-u',
        'target-a',
      ]);
    }
  });

  it('persists sparse ACP tool updates and subsequent text together, including retry after reopen', async () => {
    const fixture = await nativeFixture();
    await fixture.backend.appendHistoryTurn(nativeAssistant('sparse-tools'));
    const checkpoint = await fixture.backend.history.getCheckpoint?.();
    const input = {
      targetAssistantEntryId: 'sparse-tools',
      notifications: [
        {
          sessionId: 'synthetic-acp',
          update: {
            sessionUpdate: 'tool_call' as const,
            toolCallId: 'synthetic-tool',
            title: 'Synthetic tool',
            status: 'in_progress' as const,
          },
        },
        {
          sessionId: 'synthetic-acp',
          update: {
            sessionUpdate: 'tool_call_update' as const,
            toolCallId: 'synthetic-tool',
            status: 'completed' as const,
          },
        },
        {
          sessionId: 'synthetic-acp',
          update: {
            sessionUpdate: 'agent_message_chunk' as const,
            content: { type: 'text' as const, text: 'Visible reply after tool' },
          },
        },
      ],
      operationIds: ['sparse-tool-start', 'sparse-tool-finish', 'sparse-text'],
    };
    await fixture.backend.applyAgentBatch(input);
    const expected = {
      state: 'ready',
      turn: {
        items: [
          { type: 'tool_call', toolCallId: 'synthetic-tool', status: 'completed' },
          { type: 'text', text: 'Visible reply after tool' },
        ],
      },
    };
    expect(await fixture.backend.readTurn('sparse-tools')).toMatchObject(expected);
    if (!checkpoint || !fixture.backend.history.readChanges)
      throw new Error('Expected incremental owner');
    expect(await fixture.backend.history.readChanges(checkpoint)).toMatchObject({
      state: 'ready',
      ids: ['sparse-tools'],
    });
    await fixture.backend.flushLocalWrites();
    const sessionId = fixture.doc.sessionId;
    await fixture.close();
    const reopened = await nativeFixture(sessionId);
    await reopened.backend.applyAgentBatch(input);
    expect(await reopened.backend.readTurn('sparse-tools')).toMatchObject(expected);
  });

  it('keeps incremental reload bounded after resumed state-segment edits, >256 streamed edits, and remote window state edits', async () => {
    let fixture = await nativeFixture();
    const id = fixture.doc.sessionId;
    for (let i = 0; i < 45; i += 1) {
      await fixture.backend.appendHistoryTurn(nativeUser(`prefix-${i}`));
    }
    await fixture.backend.appendHistoryTurn(nativeUser('active-user'));
    await fixture.backend.appendHistoryTurn({
      ...nativeAssistant('active-assistant'),
      finished: false,
      items: [{ type: 'text', text: '' }],
    });
    await fixture.backend.flushLocalWrites();
    await fixture.close();

    fixture = await nativeFixture(id);
    // Stream >256 events through commitTurnChanges before creating the next turn so
    // previousRawWindowState must advance across non-structural local edits.
    const streamedChunks = Array.from({ length: 265 }, (_, i) => `[${i}]`);
    for (const [i, chunkText] of streamedChunks.entries()) {
      await fixture.backend.applyAgentBatch({
        targetAssistantEntryId: 'active-assistant',
        notifications: [
          {
            sessionId: 'synthetic-acp',
            update: {
              sessionUpdate: 'agent_message_chunk' as const,
              content: { type: 'text' as const, text: chunkText },
            },
          },
        ],
        operationIds: [`stream-chunk-${i}`],
      });
    }
    await fixture.backend.applyHistoryAction({
      kind: 'finish-assistant',
      turnId: 'active-assistant',
      endedAt: 42,
    });
    await fixture.backend.openAssistantTurn({
      turnId: 'active-assistant',
      userTurnId: 'active-user',
      timestamp: '2026-10-22T00:01:00.000Z',
    });
    await fixture.backend.applyAgentBatch({
      targetAssistantEntryId: 'active-assistant',
      notifications: [
        {
          sessionId: 'synthetic-acp',
          update: {
            sessionUpdate: 'agent_message_chunk' as const,
            content: { type: 'text' as const, text: '-resumed' },
          },
        },
      ],
      operationIds: ['resumed-chunk'],
    });
    await fixture.backend.applyHistoryAction({
      kind: 'finish-assistant',
      turnId: 'active-assistant',
      endedAt: 84,
    });

    const originalReadPage = NodeLodyHistory.prototype.readVisiblePrimaryPage;
    const guardOlderPages = vi
      .spyOn(NodeLodyHistory.prototype, 'readVisiblePrimaryPage')
      .mockImplementation(async function (this: NodeLodyHistory, input) {
        if ('before' in input) {
          throw new Error('Unexpected full-history primary page scan');
        }
        return originalReadPage.call(this, input);
      });
    try {
      await fixture.backend.appendHistoryTurn(nativeUser('next-user'));
      await fixture.backend.appendHistoryTurn({
        ...nativeAssistant('next-assistant'),
        finished: false,
        items: [{ type: 'text', text: '' }],
      });
      expect(await fixture.backend.readHistoryCount()).toBe(49);
      expect(await fixture.backend.readTurn('active-assistant')).toMatchObject({
        state: 'ready',
        turn: {
          finished: true,
          items: [{ type: 'text', text: `${streamedChunks.join('')}-resumed` }],
        },
      });
      expect(await fixture.backend.readTurn('next-user')).toMatchObject({
        state: 'ready',
        turn: { id: 'next-user' },
      });

      // Simulate an external state-segment creation + seq>0 edit on a turn in the current window
      // without going through local publishCursor, then verify the next reload still avoids
      // scanning older pages.
      const { ownerId: owner } = await loadRoostOwnerLegacy(join(nativeDirectory, 'history.db'));
      const externalClient = new RoostNativeClient({
        dbPath: join(nativeDirectory, 'history.db'),
        owner,
        allowedOwners: 'any',
        maxQueuedRequests: 32,
        maxQueuedBytes: 8 * 1024 * 1024,
      });
      await externalClient.ready;
      try {
        const externalHistory = new NodeLodyHistory(
          externalClient.stream(`lody-session:${id}`),
          owner
        );
        const target = (await externalHistory.readVisibleByBusinessId('next-user')).at(-1);
        if (!target?.primary.sealedHash) throw new Error('Expected sealed next-user primary');
        const createdState = await externalHistory.acceptState({
          businessId: 'next-user',
          primaryTurnId: target.primary.turnId,
          suffix: 'external-state',
          parents: [{ id: target.primary.turnId, hash: target.primary.sealedHash }],
          content: fromApplicationJson({
            version: 1,
            primaryTurnId: Buffer.from(target.primary.turnId).toString('hex'),
            patches: [],
          }),
          seal: false,
        });
        await externalHistory.finish(createdState.turnId, 1n);
      } finally {
        await externalClient.close();
      }

      await fixture.backend.appendHistoryTurn(nativeUser('after-external-state'));
      expect(await fixture.backend.readHistoryCount()).toBe(50);
    } finally {
      guardOlderPages.mockRestore();
    }
  });

  it('still falls back to exact recount when an out-of-window primary changes validity via seq>0 edit', async () => {
    let fixture = await nativeFixture();
    const id = fixture.doc.sessionId;
    const { ownerId: owner } = await loadRoostOwnerLegacy(join(nativeDirectory, 'history.db'));
    const rawClient = new RoostNativeClient({
      dbPath: join(nativeDirectory, 'history.db'),
      owner,
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 8 * 1024 * 1024,
    });
    await rawClient.ready;
    let invalidTurnId: Uint8Array;
    try {
      const rawHistory = new NodeLodyHistory(rawClient.stream(`lody-session:${id}`), owner);
      // Missing required timestamp -> excluded by isValidPrimary until repaired in place.
      const accepted = await rawHistory.accept(
        {
          kind: 'message',
          businessId: 'old-invalid-primary',
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson({
            id: 'old-invalid-primary',
            role: 'user',
            items: [{ type: 'text', text: 'pending timestamp' }],
          }),
        },
        { seal: false }
      );
      invalidTurnId = accepted.turnId;
    } finally {
      await rawClient.close();
    }

    for (let i = 0; i < 45; i += 1) {
      await fixture.backend.appendHistoryTurn(nativeUser(`valid-after-invalid-${i}`));
    }
    await fixture.backend.flushLocalWrites();
    await fixture.close();

    fixture = await nativeFixture(id);
    expect(await fixture.backend.readHistoryCount()).toBe(45);

    const repairClient = new RoostNativeClient({
      dbPath: join(nativeDirectory, 'history.db'),
      owner,
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 8 * 1024 * 1024,
    });
    await repairClient.ready;
    try {
      const repairHistory = new NodeLodyHistory(repairClient.stream(`lody-session:${id}`), owner);
      await repairHistory.append(invalidTurnId, 1n, [
        {
          kind: 'set',
          path: [{ key: 'timestamp' }],
          contentJson: JSON.stringify('2026-10-22T00:00:00.000Z'),
        },
      ]);
      await repairHistory.finish(invalidTurnId, 2n);
    } finally {
      await repairClient.close();
    }

    await fixture.backend.appendHistoryTurn(nativeUser('trigger-recount'));
    expect(await fixture.backend.readHistoryCount()).toBe(47);
  });
});
