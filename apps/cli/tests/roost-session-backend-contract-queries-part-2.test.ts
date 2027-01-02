import { type SessionHistoryInput } from '@lody/shared';
import { Identity } from '@loro-dev/roost';
import { RoostNativeClient } from '@loro-dev/roost-node';
import { NodeLodyHistory } from '@loro-dev/roost/lody-history';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { SessionDocument } from '../src/lib/loro/doc';
import { MessageHandler } from '../src/lib/message-handler';
import { RoostDispatchIndex, inspectHistoryEntry } from '../src/session/roost-dispatch-index';
import { RoostHistoryGeneration } from '../src/session/roost-history-generation';
import { loadRoostOwnerLegacy } from '../src/session/roost-writer-identity';
import { dispatchEntry, selectDispatchHistory } from '../src/session/session-dispatch-history';
import { SessionDispatchWatcher } from '../src/session/session-dispatch-watcher';
import type { SessionExecutionService } from '../src/session/session-execution-service';
import { getDefaultLogger } from '../src/utils/logger';
import { createDeferred, inboxExecutionFixture } from './session-execution-service-helpers';
import { createTestCloudPort } from './test-cloud-port';
import {
  invalidateGoalIndex,
  nativeAssistant,
  nativeDirectory,
  nativeFixture,
  nativeUser,
  nextOrdinal,
  registerRoostNativeBackendSuite,
} from './roost-session-backend-test-helpers';

registerRoostNativeBackendSuite();
describe('Production Roost dispatch projection', () => {
  const toolAnswer = (count: number): SessionHistoryInput => ({
    ...nativeAssistant('answer'),
    userTurnId: 'question',
    items: Array.from({ length: count }, (_, i) => ({
      type: 'tool_call' as const,
      toolCallId: `tool-${i}`,
      title: 'Synthetic tool',
      status: 'completed' as const,
    })),
  });

  it.each([994, 2230])(
    'persists completion and rebuilds fork dispatch with %i tool calls in one assistant turn',
    async (count) => {
      const fixture = await nativeFixture();
      const { backend } = fixture;
      await backend.appendHistoryTurn({ ...nativeUser('question'), status: 'handled', read: true });
      // The smaller case overflows the derived batch only with the head and goal.
      // The larger one spans several index writes even on a one-row page.
      await backend.appendHistoryTurn(toolAnswer(count));
      await backend.applyHistoryAction({ kind: 'finish-assistant', turnId: 'answer', endedAt: 42 });
      await backend.appendHistoryTurn({ ...nativeUser('next'), status: 'seen', read: true });
      await backend.flushLocalWrites();
      const id = fixture.doc.sessionId;
      await fixture.close();

      const reopened = await nativeFixture(id);
      const expected = [
        expect.objectContaining({ id: 'question', status: 'handled' }),
        expect.objectContaining({ id: 'answer', userTurnId: 'question', endedAt: 42 }),
        expect.objectContaining({ id: 'next', status: 'seen' }),
      ];
      const noRepair = vi
        .spyOn(RoostDispatchIndex.prototype, 'rebuild')
        .mockRejectedValue(new Error('The incremental projection should survive reopen'));
      expect(await reopened.backend.readDispatchHistory(['question'])).toEqual(expected);
      noRepair.mockRestore();

      // A fork copies the history and has to build its own local projection.
      const snapshot = await reopened.backend.captureForkSnapshot();
      const fork = await nativeFixture();
      await fork.backend.importForkHistory(snapshot, snapshot.history);
      const selected = await fork.backend.readDispatchSelection(
        ['question'],
        (rows) => rows.find((row) => row.status === 'seen')?.id
      );
      expect(selected.history).toEqual(expected);
      expect(selected.turn).toMatchObject({ state: 'ready', turn: { id: 'next' } });
      const output = await fork.backend.readTurnOutput('question');
      expect(output.map((entry) => entry.id)).toEqual(['question', 'answer']);
      expect(output.at(-1)?.items).toHaveLength(count);
      await fork.backend.applyHistoryAction({
        kind: 'user-status',
        turnId: 'next',
        status: 'canceled',
      });
      expect(await fork.backend.readDispatchHistory([])).toEqual([]);
      expect(await reopened.backend.readDispatchHistory([])).toMatchObject([{ id: 'next' }]);
    }
  );

  it('fences remaining tool-owner writes when a second builder replaces the checkpoint', async () => {
    const owner = new Uint8Array(32).fill(7);
    const client = new RoostNativeClient({
      dbPath: join(nativeDirectory, 'dispatch-race.db'),
      owner,
      allowedOwners: [owner],
      maxQueuedRequests: 32,
      maxQueuedBytes: 8 * 1024 * 1024,
    });
    try {
      await client.ready;
      const stream = client.stream('dispatch-race');
      const index = new RoostDispatchIndex(stream);
      const successor = new RoostDispatchIndex(stream);
      const rebuildEmpty = (target: RoostDispatchIndex) =>
        target.rebuild(
          0n,
          0,
          (async function* () {
            yield [];
          })(),
          async () => {}
        );
      await rebuildEmpty(index);
      const answer = toolAnswer(2230);
      const plan = await index.plan(index.current()!, 1n, 1, [
        {
          position: 0,
          after: dispatchEntry(answer),
          inspection: inspectHistoryEntry(answer),
          segments: [{ turnId: 'a'.repeat(32), segmentId: 'primary' }],
        },
      ]);

      const table = 'lody_history_tool_owners_v1';
      const write = stream.compareAndWriteIndex.bind(stream);
      vi.spyOn(stream, 'compareAndWriteIndex').mockImplementation(
        async (expected, changes, options) => {
          const stored = await write(expected, changes, options);
          if (stored && changes.some((put) => put.table === table && put.value !== null)) {
            expect(await successor.checkpoint(0n, 0)).toBeUndefined();
            expect(await successor.checkpoint(1n, 1)).toBeUndefined();
            await rebuildEmpty(successor);
          }
          return stored;
        }
      );
      await expect(index.commit(plan)).rejects.toMatchObject({ code: 'stale' });
      const observer = new RoostDispatchIndex(stream);
      expect(successor.current()).toBeDefined();
      expect(await observer.checkpoint(0n, 0)).toEqual(successor.current());
      expect(await stream.scanIndex(table, new Uint8Array(), 1n)).toEqual([]);
    } finally {
      await client.close();
    }
  });

  function blockRepair(afterVerify = false) {
    const held = createDeferred();
    const release = createDeferred();
    onTestFinished(() => release.resolve());
    const wait = () => {
      held.resolve();
      return release.promise;
    };
    const rebuild = RoostDispatchIndex.prototype.rebuild;
    const checkpoint = RoostDispatchIndex.prototype.checkpoint;
    vi.spyOn(RoostDispatchIndex.prototype, 'checkpoint').mockImplementationOnce(async function (
      this: RoostDispatchIndex,
      ...args
    ) {
      await this.host.writeBatch([], {
        indexPuts: [
          {
            table: 'lody_dispatch_checkpoint_v1',
            key: new Uint8Array(),
            value: Buffer.from('{bad'),
          },
        ],
      });
      this.forget();
      return checkpoint.apply(this, args);
    });
    vi.spyOn(RoostDispatchIndex.prototype, 'rebuild').mockImplementationOnce(
      function (this: RoostDispatchIndex, cursor, count, pages, verify) {
        // A write can also arrive after verification, before the final marker CAS.
        if (afterVerify)
          return rebuild.call(this, cursor, count, pages, async () => {
            await verify();
            await wait();
          });
        async function* blocked() {
          for await (const page of pages) {
            yield page;
            await wait();
          }
        }
        return rebuild.call(this, cursor, count, blocked(), verify);
      }
    );
    return { entered: held.promise, release: release.resolve };
  }

  it('releases readers when the owner closes during a shared rebuild', async () => {
    const fixture = await nativeFixture();
    await fixture.backend.appendHistoryTurn(nativeUser('question'));
    const block = blockRepair();
    const dispatch = fixture.backend.readDispatchHistory([]);
    await block.entered;
    const inspection = fixture.backend.readHistoryQuery();
    const results = Promise.allSettled([dispatch, inspection]);
    await fixture.backend.flushLocalWrites();
    await fixture.close();
    for (const result of await results) {
      expect(result).toMatchObject({
        status: 'rejected',
        reason: expect.objectContaining({ message: expect.stringContaining('disposed') }),
      });
    }
  });

  it('clears a goal outside the loaded window without waiting for either index', async () => {
    const f = await nativeFixture();
    const id = f.doc.sessionId;
    const goal = {
      type: 'goal',
      threadId: 'origin',
      objective: 'Old goal',
      status: 'active',
    } as const;
    await f.backend.appendHistoryTurn({ ...nativeAssistant('first'), items: [goal] });
    for (let i = 0; i < 42; i++) await f.backend.appendHistoryTurn(nativeUser('later-' + i));
    await f.close();
    await invalidateGoalIndex(id);
    const { backend } = await nativeFixture(id);
    const block = blockRepair();
    const repair = backend.readDispatchHistory([]);
    await block.entered;
    try {
      expect(await backend.readLatestGoal()).toEqual(goal);
      await backend.applyHistoryAction({ kind: 'clear-goal', threadId: 'origin', updatedAt: 42 });
      expect(await backend.readLatestGoal()).toMatchObject({ ...goal, status: 'cleared' });
    } finally {
      block.release();
      await repair;
    }
  });

  it.each(['stop', 'interrupt', 'finish', 'error', 'stop before prompt', 'agent cancel'] as const)(
    'releases the owned turn on %s while dispatch repair is unavailable',
    async (outcome) => {
      const { doc, backend, repo } = await nativeFixture(undefined, true);
      const { sessionId } = doc;
      const entered = createDeferred();
      const answer = createDeferred<{ stopReason: string }>();
      const resume = createDeferred();
      const before = outcome === 'stop before prompt';
      const stop = before || outcome === 'stop';
      const cancel = stop || outcome === 'interrupt';
      const canceled = cancel || outcome === 'agent cancel';
      const events: string[] = [];
      const f = inboxExecutionFixture(
        async () => {
          events.push('prompt');
          entered.resolve();
          return answer.promise;
        },
        undefined,
        undefined,
        sessionId
      );
      doc.waitUntilSynced = async () => true;
      Object.assign(f.deps.workspaceDocument, {
        repo,
        getOrCreateSessionDoc: async () => doc,
        sessions: new Map([[sessionId, doc]]),
      });
      f.client.cancel = async () => {
        events.push('cancel');
      };
      // Exercise the real notice queue and its drain before finish-assistant.
      const agent = Object.assign(new EventEmitter(), {
        setRequestPermissionHandler: () => {},
        getSession: () => undefined,
        isArchiveInFlight: () => false,
      });
      const handler = new MessageHandler(agent as never, f.deps.workspaceDocument, f.deps.logger, {
        machineId: f.message.machineId,
        workspaceId: f.message.workspaceId,
        userId: 'user-1',
        token: 'synthetic-token',
        machineName: 'synthetic',
        cliVersion: '0.0.0',
        cloudPort: createTestCloudPort(),
      });
      const live = handler['executionService']['deps'];
      f.deps.beginConversationTurn = live.beginConversationTurn;
      f.deps.createAssistantEntryForTurn = live.createAssistantEntryForTurn;
      f.deps.recordChatFailure = live.recordChatFailure;
      f.deps.recordTurnCancelledByAgent = live.recordTurnCancelledByAgent;
      f.deps.turnFinalization.finalizeACPState = live.turnFinalization.finalizeACPState;
      f.deps.observePromptContentForTurn = async () => true;
      f.deps.hasPromptEventsForTurn = () => true;
      if (before) {
        const set = doc.setStatus.bind(doc);
        vi.spyOn(doc, 'setStatus').mockImplementation(async (status) => {
          await set(status);
          if (status.type === 'running') {
            entered.resolve();
            await resume.promise;
          }
        });
      }
      let run: Promise<unknown> | undefined;
      let repair: Promise<unknown> | undefined;
      let release: (() => void) | undefined;
      try {
        const input = {
          ...nativeUser('human-input'),
          userId: 'user-1',
          finished: true,
          inputConfig: f.message.acpSessionConfig,
        };
        const pending = { ...nativeUser('pending'), status: 'seen' as const, read: true };
        if (outcome === 'stop') {
          // Exercise both the pending-ID scan and a terminal write outside the warm window.
          await backend.importForkHistory(await backend.captureForkSnapshot(), [
            input,
            pending,
            ...Array.from({ length: 41 }, (_, i) => ({
              ...nativeUser('settled-' + i),
              status: 'handled' as const,
              read: true,
            })),
          ]);
        } else await backend.appendHistoryTurn(input);
        await f.accept();
        run = f.service.continueSession(f.message);
        await Promise.race([
          entered.promise,
          run.then(() => {
            throw Error('Turn exited before fault');
          }),
        ]);
        const turnId = f.service.getExecutionSnapshot(sessionId).activeTurnId!;
        if (outcome !== 'stop') await backend.appendHistoryTurn(pending);
        const full = vi
          .spyOn(NodeLodyHistory.prototype, 'readVisiblePrimaries')
          .mockRejectedValue(Error('Stop and completion must not materialize the full history'));
        if (outcome === 'error') {
          vi.spyOn(RoostDispatchIndex.prototype, 'checkpoint').mockRejectedValue(
            Error('unreadable index')
          );
          await expect(backend.readDispatchHistory([])).rejects.toThrow('unreadable index');
        } else {
          const block = blockRepair(outcome === 'finish');
          release = block.release;
          repair =
            outcome === 'finish'
              ? backend.readHistoryQuery()
              : backend.readDispatchHistory(['human-input']);
          await Promise.race([
            block.entered,
            repair.then(() => {
              throw Error('Rebuild did not start');
            }),
          ]);
        }
        const warning = { source: 'codex', message: 'Synthetic warning' };
        agent.emit('onAgentWarning', sessionId, warning);
        agent.emit('onThreadGoalUpdated', sessionId, {
          type: 'goal',
          threadId: 'origin',
          objective: 'Test goal',
          status: 'active',
        });
        agent.emit('onThreadGoalCleared', sessionId, 'origin');
        agent.emit('onAgentWarning', sessionId, warning);
        if (cancel) {
          const { machineId, workspaceId } = f.message;
          expect(
            await f.service.cancelSession({
              type: 'session/cancel',
              sessionId,
              machineId,
              workspaceId,
              turnId,
              cancelId: 'stop-1',
              pauseInbox: stop,
            })
          ).toEqual({ success: true });
        }
        resume.resolve();
        if (outcome === 'error') answer.reject(Error('Synthetic prompt failure'));
        else answer.resolve({ stopReason: canceled ? 'cancelled' : 'end_turn' });
        await run;
        await f.service.drainInboxExecutions();
        expect(events).toEqual(before ? [] : cancel ? ['prompt', 'cancel'] : ['prompt']);
        expect(f.service.getExecutionSnapshot(sessionId).hasActiveTurn).toBe(false);
        expect(f.store.inbox.activeExecution(f.message.workspaceId, sessionId)).toBeUndefined();
        const status = canceled ? 'canceled' : outcome === 'error' ? 'failed' : 'handled';
        expect(await backend.readTurn('human-input')).toMatchObject({
          state: 'ready',
          turn: { status },
        });
        expect(await backend.readTurn(turnId)).toMatchObject({
          state: 'ready',
          turn: {
            finished: true,
            endedAt: expect.any(Number),
            items: [{ type: 'goal', threadId: 'origin', status: 'cleared' }],
          },
        });
        expect((await doc.getMetaState())?.status?.type).toBe('idle');
        expect(f.service.isInboxInputCanceled(sessionId, 'pending')).toBe(stop);
        expect(f.service.isInboxInputCanceled(sessionId, 'queue-turn')).toBe(stop);
        full.mockRestore();
        const history = await backend.readHistory();
        const notices = history
          .flatMap((row) => row.items ?? [])
          .filter((item) => item.type === 'system_notice');
        expect(
          notices.filter((item) => item.name === 'agent_warning').map((item) => item.meta?.source)
        ).toEqual(outcome === 'agent cancel' ? ['codex', 'turnCancelledByAgent'] : ['codex']);
        expect(notices.filter((item) => item.name === 'chat_failed')).toHaveLength(
          outcome === 'error' ? 1 : 0
        );
        const queue = await doc.getMessageQueue();
        expect(queue).toMatchObject([{ userTurnId: 'queue-turn' }]);
        expect(Boolean(queue[0]?.paused)).toBe(stop);
        release?.();
        const terminal = expect.objectContaining({ id: 'human-input', status });
        if (repair) expect(await repair).toContainEqual(terminal);
        vi.restoreAllMocks();
        expect(await backend.readDispatchHistory(['human-input'])).toContainEqual(terminal);
      } finally {
        resume.resolve();
        release?.();
        answer.resolve({ stopReason: 'end_turn' });
        await Promise.allSettled([run, repair]);
        await f.close();
      }
    }
  );

  it('fences an index-only generation switch during positional hydration without caching the old page', async () => {
    const id = `native-position-pointer-${nextOrdinal()}`;
    const root = `lody-session:${id}`;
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
      await fixture.backend.appendHistoryTurn(nativeUser(`position-pointer-old-${i}`));
    await fixture.backend.flushLocalWrites();
    const { ownerId: owner } = await loadRoostOwnerLegacy(join(nativeDirectory, 'history.db'));
    const generation = new RoostHistoryGeneration(client, owner, id);
    const replacement = nativeUser('position-pointer-new');
    await generation.replace([replacement], 'position-pointer-activation');
    const raw = client.stream(root);
    const pointer = { table: 'lody_history_generation_v1', key: new TextEncoder().encode('next') };
    const [activation] = await raw.readIndex([pointer]);
    if (!activation) throw new Error('Expected staged activation proof');
    // Retain a real sealed activation, but defer its pointer until the read race.
    await raw.compareAndWriteIndex(
      [{ ...pointer, value: activation }],
      [{ ...pointer, value: null }]
    );
    await fixture.close();
    const prepared = await nativeFixture(id);
    await prepared.backend.readDispatchHistory([]);
    await prepared.close();
    let armed = false;
    vi.spyOn(RoostNativeClient.prototype, 'onChanges').mockImplementation(
      function (stream, listener, options) {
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
    const read = NodeLodyHistory.prototype.readVisibleMessagesByTurnIds;
    let switched = false;
    vi.spyOn(NodeLodyHistory.prototype, 'readVisibleMessagesByTurnIds').mockImplementation(
      async function (...args) {
        const result = await read.apply(this, args);
        if (!switched) {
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
    expect(await reopened.backend.history.readRange(0, 1)).toMatchObject([
      { state: 'ready', turn: { id: replacement.id, items: replacement.items } },
    ]);
    expect(switched).toBe(true);
    expect(await reopened.backend.history.readRange(0, 1)).toMatchObject([
      { state: 'ready', turn: { id: replacement.id, items: replacement.items } },
    ]);
    armed = false;
  });

  it.each(['missing', 'wrong-position', 'uncertified', 'partial'] as const)(
    'preserves range semantics with a %s position index without forcing a rebuild',
    async (damage) => {
      const fixture = await nativeFixture();
      for (let i = 0; i < 45; i++)
        await fixture.backend.appendHistoryTurn(nativeUser(`position-fallback-${i}`));
      await fixture.backend.flushLocalWrites();
      const id = fixture.doc.sessionId;
      await fixture.close();
      const reopened = await nativeFixture(id);
      await reopened.backend.flushLocalWrites();
      vi.spyOn(RoostDispatchIndex.prototype, 'rebuild').mockRejectedValue(
        new Error('Range reads must not force a full-index rebuild')
      );
      if (damage === 'uncertified' || damage === 'partial') {
        vi.spyOn(RoostDispatchIndex.prototype, 'checkpoint').mockResolvedValue(undefined);
      } else {
        const range = RoostDispatchIndex.prototype.range;
        vi.spyOn(RoostDispatchIndex.prototype, 'range').mockImplementationOnce(async function (
          ...args
        ) {
          await this.host.compareAndWriteIndex(
            [],
            [
              {
                table: 'lody_dispatch_positions_v1',
                key: new Uint8Array(8),
                value:
                  damage === 'missing'
                    ? null
                    : new TextEncoder().encode(JSON.stringify('position-fallback-1')),
              },
            ]
          );
          return range.apply(this, args);
        });
      }
      if (damage === 'partial') {
        const readAll = NodeLodyHistory.prototype.readVisiblePrimaries;
        vi.spyOn(NodeLodyHistory.prototype, 'readVisiblePrimaries').mockImplementation(
          async function () {
            const result = await readAll.call(this);
            return result.slice(1);
          }
        );
        await expect(reopened.backend.history.readRange(0, 2)).rejects.toThrow();
        expect(await reopened.backend.readHistoryCount()).toBe(45);
        expect(await reopened.backend.history.readRange(44, 45)).toMatchObject([
          { state: 'ready', turn: { id: 'position-fallback-44' } },
        ]);
        return;
      }
      expect(await reopened.backend.history.readRange(0, 2)).toMatchObject([
        { state: 'ready', turn: { id: 'position-fallback-0' } },
        { state: 'ready', turn: { id: 'position-fallback-1' } },
      ]);
      expect(await reopened.backend.readHistoryCount()).toBe(45);
    }
  );

  it('dispatches an old pending input after reopen without materializing historical pages', async () => {
    const fixture = await nativeFixture();
    await fixture.backend.appendHistoryTurn(nativeUser('old-pending-dispatch'));
    for (let i = 0; i < 44; i++)
      await fixture.backend.appendHistoryTurn({
        ...nativeUser(`settled-dispatch-${i}`),
        status: 'handled',
        read: true,
      });
    await fixture.backend.appendHistoryTurn(nativeUser('new-pending-dispatch'));
    await fixture.backend.flushLocalWrites();
    const full = await fixture.backend.readHistory();
    const id = fixture.doc.sessionId;
    await fixture.close();
    const reopened = await nativeFixture(id);
    await reopened.backend.flushLocalWrites();
    vi.spyOn(NodeLodyHistory.prototype, 'readVisiblePrimaries').mockRejectedValue(
      new Error('Full branch read forbidden')
    );
    vi.spyOn(NodeLodyHistory.prototype, 'readVisiblePrimaryPage').mockRejectedValue(
      new Error('Historical page hydration forbidden')
    );
    const included = ['settled-dispatch-0'];
    const selected = await reopened.backend.readDispatchHistory(included);
    expect(selected).toEqual(selectDispatchHistory(full.map(dispatchEntry), included));
    selected[0]!.status = 'canceled';
    expect(await reopened.backend.readDispatchHistory(included)).toEqual(
      selectDispatchHistory(full.map(dispatchEntry), included)
    );
    const watcher = new SessionDispatchWatcher({
      logger: getDefaultLogger(),
      machineId: 'test-machine',
      workspaceId: 'test-workspace',
      workspaceDocument: { repo: reopened.repo },
      executionService: {
        reconcileSteerHistory: async () => {},
        tryAcquireSessionRewriteConflictLease: () => () => {},
        isInboxInputCanceled: () => false,
      } as unknown as SessionExecutionService,
      userResolver: { resolve: async () => undefined, clear: () => {} },
      canUseMachine: async () => ({ outcome: 'allowed' }),
    } as never);
    const check = (
      watcher as unknown as {
        checkHistoryAndQueue(
          doc: SessionDocument,
          meta: unknown
        ): Promise<{ turn: SessionHistoryInput | null }>;
      }
    ).checkHistoryAndQueue.bind(watcher);
    const result = await check(reopened.doc, await reopened.doc.getMetaState());
    expect(result.turn).toEqual(full.find((entry) => entry.id === 'old-pending-dispatch'));
    await reopened.backend.applyHistoryAction({
      kind: 'user-status',
      turnId: 'old-pending-dispatch',
      status: 'handled',
    });
    expect((await check(reopened.doc, await reopened.doc.getMetaState())).turn?.id).toBe(
      'new-pending-dispatch'
    );
  });

  it('keeps completion evidence exact across finish, reopen and late state updates', async () => {
    const fixture = await nativeFixture();
    await fixture.backend.appendHistoryTurn(nativeUser('dispatch-completion-user'));
    await fixture.backend.openAssistantTurn({
      turnId: 'dispatch-completion-assistant',
      userTurnId: 'dispatch-completion-user',
      timestamp: '2026-10-22T00:00:00.000Z',
    });
    await fixture.backend.applyHistoryAction({
      kind: 'finish-assistant',
      turnId: 'dispatch-completion-assistant',
      endedAt: 42,
    });
    expect(await fixture.backend.readDispatchHistory([])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'dispatch-completion-assistant',
          userTurnId: 'dispatch-completion-user',
          endedAt: 42,
        }),
      ])
    );
    await fixture.backend.openAssistantTurn({
      turnId: 'dispatch-completion-assistant',
      userTurnId: 'dispatch-completion-user',
      timestamp: '2026-10-22T00:00:00.000Z',
    });
    expect(
      (await fixture.backend.readDispatchHistory([])).some((entry) => entry.role === 'assistant')
    ).toBe(false);
    await fixture.backend.applyHistoryAction({
      kind: 'finish-assistant',
      turnId: 'dispatch-completion-assistant',
      endedAt: 84,
    });
    expect(await fixture.backend.readDispatchHistory([])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'dispatch-completion-assistant', endedAt: 84 }),
      ])
    );
    await fixture.backend.applyHistoryAction({
      kind: 'user-status',
      turnId: 'dispatch-completion-user',
      status: 'handled',
    });
    expect(await fixture.backend.readDispatchHistory([])).toEqual([]);
    expect(await fixture.backend.readDispatchHistory(['dispatch-completion-user'])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'dispatch-completion-user', status: 'handled' }),
        expect.objectContaining({ id: 'dispatch-completion-assistant', endedAt: 84 }),
      ])
    );
  });

  it('repairs a missing projection with bounded pages and never revives a removed branch', async () => {
    const fixture = await nativeFixture();
    await fixture.backend.appendHistoryTurn(nativeUser('dispatch-removed'));
    await fixture.backend.appendHistoryTurn(nativeAssistant('dispatch-removed-output'));
    expect(
      await fixture.backend.replaceEditableTail({
        expectedUserTurnId: 'dispatch-removed',
        expectedForkTurnId: undefined,
        replacement: nativeUser('dispatch-replacement') as never,
      })
    ).toMatchObject({ status: 'accepted' });
    vi.spyOn(NodeLodyHistory.prototype, 'readVisiblePrimaries').mockRejectedValue(
      new Error('Full branch read forbidden')
    );
    const missing = vi
      .spyOn(RoostDispatchIndex.prototype, 'checkpoint')
      .mockResolvedValueOnce(undefined);
    expect(
      (await fixture.backend.readDispatchHistory(['dispatch-removed'])).map((entry) => entry.id)
    ).toEqual(['dispatch-replacement']);
    missing.mockRestore();
    expect(await fixture.backend.readTurn('dispatch-removed')).toEqual({ state: 'missing' });
    expect((await fixture.backend.readDispatchHistory([])).map((entry) => entry.id)).toEqual([
      'dispatch-replacement',
    ]);
  });

  it('rejects stale index publication, refreshes another reader and repairs an interrupted build', async () => {
    const fixture = await nativeFixture();
    await fixture.backend.appendHistoryTurn(nativeUser('dispatch-index-fence'));
    await fixture.backend.flushLocalWrites();
    const read = RoostDispatchIndex.prototype.read;
    let owner: RoostDispatchIndex | undefined;
    const capture = vi.spyOn(RoostDispatchIndex.prototype, 'read').mockImplementation(function (
      ...args
    ) {
      owner = this;
      return read.apply(this, args);
    });
    await fixture.backend.readDispatchHistory([]);
    capture.mockRestore();
    if (!owner) throw new Error('Expected dispatch projection owner');
    const old = owner.current();
    if (!old) throw new Error('Expected complete dispatch checkpoint');
    const observer = new RoostDispatchIndex(owner.host);
    const before = await observer.checkpoint(BigInt(old.header.cursor), old.header.count);
    if (!before) throw new Error('Expected second dispatch checkpoint');
    expect((await observer.read(before, []))[0]?.id).toBe('dispatch-index-fence');
    const stalePlan = await observer.plan(before, BigInt(before.header.cursor) + 1n, 1, [
      {
        before: dispatchEntry(nativeUser('dispatch-index-fence')),
        after: { id: 'dispatch-index-fence', role: 'user', status: 'processing', read: true },
      },
    ]);
    await fixture.backend.applyHistoryAction({
      kind: 'user-status',
      turnId: 'dispatch-index-fence',
      status: 'handled',
    });
    await expect(observer.commit(stalePlan)).rejects.toMatchObject({ code: 'stale' });
    const current = owner.current();
    if (!current) throw new Error('Expected advanced dispatch checkpoint');
    const refreshed = await observer.checkpoint(BigInt(current.header.cursor), 1);
    if (!refreshed) throw new Error('Expected refreshed observer');
    expect(await observer.read(refreshed, ['dispatch-index-fence'])).toEqual([
      expect.objectContaining({ id: 'dispatch-index-fence', status: 'handled' }),
    ]);
    const stored = await fixture.backend.readHistory();
    const row = await owner.row('dispatch-index-fence', current);
    if (!row) throw new Error('Expected persisted dispatch row');
    await expect(
      owner.rebuild(
        BigInt(current.header.cursor),
        1,
        (async function* () {
          yield [row];
        })(),
        async () => {
          throw new Error('Synthetic interrupted projection build');
        }
      )
    ).rejects.toThrow('Synthetic interrupted projection build');
    await expect(observer.range(refreshed, 0, 1)).rejects.toMatchObject({ code: 'stale' });
    observer.forget();
    expect(await observer.checkpoint(BigInt(current.header.cursor), 1)).toBeUndefined();
    vi.spyOn(NodeLodyHistory.prototype, 'readVisiblePrimaries').mockRejectedValue(
      new Error('Full branch repair forbidden')
    );
    expect(await fixture.backend.readDispatchHistory([])).toEqual([]);
    expect(await fixture.backend.readDispatchHistory(['dispatch-index-fence'])).toEqual([
      expect.objectContaining({ id: 'dispatch-index-fence', status: 'handled' }),
    ]);
    const rebuilt = await observer.checkpoint(BigInt(current.header.cursor), 1);
    if (!rebuilt) throw new Error('Expected rebuilt positional checkpoint');
    expect(await observer.range(rebuilt, 0, 1)).toEqual([row]);
    vi.restoreAllMocks();
    expect(await fixture.backend.readHistory()).toEqual(stored);
  });
});
