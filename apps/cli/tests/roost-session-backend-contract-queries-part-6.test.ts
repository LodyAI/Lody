import { SessionHistoryChangesSchema, type SessionId } from '@lody/shared';
import { createRoostDirectoryRow } from '@lody/shared/session-data';
import { NodeLodyHistory } from '@loro-dev/roost/lody-history';
import { LoroDoc } from 'loro-crdt';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createRoostHistoryCache } from '../../../packages/components/src/lib/roost-history-cache';
import { createLocalRoostSessionDataFactory } from '../../../packages/components/src/lib/roost-session-bridge';
import { RoostHistoryCatchup } from '../src/session/roost-history-catchup';
import { createSessionBackend } from '../src/session/session-backend';
import {
  installRendererCache,
  pauseFirstReceiptPage,
} from './roost-session-backend-contract-queries-helpers';
import {
  coldHistoryHandlerFixture,
  nativeAssistant,
  nativeFixture,
  nativeUser,
  registerRoostNativeBackendSuite,
} from './roost-session-backend-test-helpers';

registerRoostNativeBackendSuite();
describe('Production Roost dispatch projection (resumption and pagination)', () => {
  it('resumes body preparation after every reader times out and the owner publishes', async () => {
    const fixture = await coldHistoryHandlerFixture(1);
    const sessionId = [...fixture.docs.keys()][0]!;
    const staged = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    onTestFinished(release.resolve);
    try {
      await fixture.ready(sessionId);
      const active = nativeAssistant('shared-catchup-agent');
      expect(
        await fixture.rpc.writeSessionHistoryForRpc(sessionId, 'append', { entry: active })
      ).toMatchObject({ success: true });
      const backend = await createSessionBackend(fixture.docs.get(sessionId)!);
      const initial = await backend.history.getPublication?.();
      if (!initial) throw new Error('Expected the initial owner checkpoint');
      for (let index = 0; index < 501; index++)
        await backend.appendHistoryTurn(nativeUser(`shared-missed-${index}`));

      // Hold the final receipt scan outside the writer queue after staging the pages.
      const prepare = RoostHistoryCatchup.prototype.prepare;
      vi.spyOn(RoostHistoryCatchup.prototype, 'prepare').mockImplementation(function (args) {
        return prepare.call(this, {
          ...args,
          finish: async (capture, signal) => {
            staged.resolve();
            await release.promise;
            return args.finish(capture, signal);
          },
        });
      });
      const hydrate = NodeLodyHistory.prototype.readVisibleMessagesByTurnIds;
      let firstPageReads = 0;
      vi.spyOn(NodeLodyHistory.prototype, 'readVisibleMessagesByTurnIds').mockImplementation(
        async function (turnIds) {
          if (turnIds.length === 500) firstPageReads++;
          return hydrate.call(this, turnIds);
        }
      );
      const query = {
        kind: 'readChanges' as const,
        checkpoint: initial.checkpoint,
        includeBodiesFrom: 0,
      };
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const firstAbort = new AbortController();
      const timeout = new Error('Synthetic 30-second history read timeout');
      setTimeout(() => firstAbort.abort(timeout), 30_000);
      const first = fixture.rpc.readSessionHistoryForRpc(sessionId, query, firstAbort.signal);
      const secondAbort = new AbortController();
      const second = fixture.rpc.readSessionHistoryForRpc(sessionId, query, secondAbort.signal);
      await Promise.race([
        staged.promise,
        first.then(() => {
          throw new Error('Expected detached history preparation');
        }),
      ]);
      const disconnected = new Error('Synthetic reader timed out during body preparation');
      secondAbort.abort(disconnected);
      expect(await second).toMatchObject({ success: false, error: disconnected.message });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await first).toMatchObject({ success: false, error: timeout.message });

      await backend.applyAgentBatch({
        targetAssistantEntryId: active.id,
        operationIds: ['output-during-retry'],
        notifications: [
          {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Agent output after the timeout' },
            },
          },
        ],
      });
      const published = await backend.history.getPublication?.();
      const retry = fixture.rpc.readSessionHistoryForRpc(sessionId, query);
      release.resolve();

      const plan = await retry;
      expect(plan).toMatchObject({
        success: true,
        historyCount: 502,
        historyRevision: published?.historyRevision,
      });
      const changes = SessionHistoryChangesSchema.parse(plan.result);
      expect(changes).toMatchObject({
        state: 'ready',
        checkpoint: published?.checkpoint,
        ids: expect.arrayContaining([active.id]),
      });
      const [firstPage, lastPage, agent] = await Promise.all([
        fixture.rpc.readSessionHistoryForRpc(sessionId, {
          kind: 'readRange',
          from: 1,
          to: 501,
          atCheckpoint: changes.checkpoint,
        }),
        fixture.rpc.readSessionHistoryForRpc(sessionId, {
          kind: 'readRange',
          from: 501,
          to: 502,
          atCheckpoint: changes.checkpoint,
        }),
        fixture.rpc.readSessionHistoryForRpc(sessionId, {
          kind: 'readTurn',
          turnId: active.id,
          atCheckpoint: changes.checkpoint,
        }),
      ]);
      expect(firstPage.result).toHaveLength(500);
      expect(lastPage.result).toMatchObject([{ turn: { id: 'shared-missed-500' } }]);
      expect(agent.result).toMatchObject({
        state: 'ready',
        turn: { items: [{ text: 'Agent output after the timeout' }] },
      });
      expect(firstPageReads).toBe(1);
    } finally {
      release.resolve();
      vi.useRealTimers();
      await fixture.close();
    }
  }, 120_000);

  it('commits Agent output while a cancelled history read is between receipt pages', async ({
    onTestFinished,
  }) => {
    const fixture = await coldHistoryHandlerFixture(1);
    const sessionId = [...fixture.docs.keys()][0];
    const doc = sessionId && fixture.docs.get(sessionId);
    if (!sessionId || !doc) throw new Error('Missing synthetic session');
    const paused = pauseFirstReceiptPage(sessionId);
    onTestFinished(paused.release);
    try {
      await fixture.ready(sessionId);
      const active = nativeAssistant('writing-during-history-read');
      expect(
        await fixture.rpc.writeSessionHistoryForRpc(sessionId, 'append', { entry: active })
      ).toMatchObject({ success: true });
      const backend = await createSessionBackend(doc);
      const checkpoint = await backend.history.getCheckpoint?.();
      if (!checkpoint) throw new Error('Missing owner checkpoint');
      for (let index = 0; index < 130; index++)
        await backend.appendHistoryTurn(nativeUser(`missed-${index}`));
      const abort = new AbortController();
      const reading = fixture.rpc.readSessionHistoryForRpc(
        sessionId,
        {
          kind: 'readChanges',
          checkpoint,
          includeBodiesFrom: 0,
          withPatches: true,
        },
        abort.signal
      );
      await Promise.race([
        paused.delivered,
        reading.then(() => {
          throw new Error('Expected paged receipt scan');
        }),
      ]);
      abort.abort(new Error('Synthetic reader disconnected'));
      await backend.applyAgentBatch({
        targetAssistantEntryId: active.id,
        operationIds: ['output-during-cancelled-read'],
        notifications: [
          {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'committed' },
            },
          },
        ],
      });
      expect(await backend.history.readTurn(active.id)).toMatchObject({
        state: 'ready',
        turn: { items: [{ text: 'committed' }] },
      });
      paused.release();
      expect(await reading).toMatchObject({
        success: false,
        error: 'Synthetic reader disconnected',
      });
    } finally {
      paused.release();
      await fixture.close();
    }
  });

  it('preserves a reconnecting reader’s cached prefix under another session’s capture pressure', async () => {
    installRendererCache();
    const fixture = await coldHistoryHandlerFixture(2);
    const [busyId, sessionId] = [...fixture.docs.keys()];
    const busyDoc = busyId && fixture.docs.get(busyId);
    const doc = sessionId && fixture.docs.get(sessionId);
    if (!busyId || !sessionId || !busyDoc || !doc) throw new Error('Missing synthetic sessions');
    let disposeReader = () => {};
    try {
      await fixture.ready(busyId);
      await fixture.ready(sessionId);
      expect(
        await fixture.rpc.writeSessionHistoryForRpc(busyId, 'append', {
          entry: nativeAssistant('busy-agent'),
        })
      ).toMatchObject({ success: true });
      expect(
        await fixture.rpc.writeSessionHistoryForRpc(sessionId, 'append', {
          entry: nativeUser('cached-before-disconnect'),
        })
      ).toMatchObject({ success: true });
      const accountId = 'synthetic-cache-pressure';
      const workspaceId = 'test-workspace' as WorkspaceId;
      const machineId = 'test-machine' as MachineId;
      const cache = createRoostHistoryCache(
        JSON.stringify([accountId, workspaceId, machineId, sessionId])
      );
      const before = await fixture.rpc.readSessionHistoryForRpc(sessionId, {
        kind: 'readLatestPage',
        limit: 40,
        withCheckpoint: true,
      });
      if (!before.success || before.historyRevision === undefined || !before.pageTurns)
        throw new Error('Missing initial history page');
      expect(
        await cache.acceptPage(
          before.result as SessionHistoryDirectoryPage,
          before.pageTurns,
          before.historyRevision
        )
      ).toBe(true);
      const busy = await createSessionBackend(busyDoc);
      const backend = await createSessionBackend(doc);
      const busyCheckpoint = await busy.history.getCheckpoint?.();
      if (!busyCheckpoint) throw new Error('Missing owner checkpoint');
      for (let index = 0; index < 501; index++)
        await Promise.all([
          busy.appendHistoryTurn(nativeUser(`busy-missed-${index}`)),
          backend.appendHistoryTurn(nativeUser(`missed-${index}`)),
        ]);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let oldestCapture: string | undefined;
      for (let index = 0; index < 16; index++) {
        await busy.applyHistoryAction({
          kind: 'assistant-items',
          mode: 'replace',
          turnId: 'busy-agent',
          items: [{ type: 'text', text: `Agent output ${index}` }],
        });
        const reply = await fixture.rpc.readSessionHistoryForRpc(busyId, {
          kind: 'readChanges',
          checkpoint: busyCheckpoint,
          includeBodiesFrom: 0,
        });
        expect(reply.success).toBe(true);
        const changes = SessionHistoryChangesSchema.parse(reply.result);
        expect(changes.state).toBe('ready');
        oldestCapture ??= changes.checkpoint;
      }
      // The first capture is still retained after all sixteen owner publications.
      expect(
        await fixture.rpc.readSessionHistoryForRpc(busyId, {
          kind: 'readRange',
          atCheckpoint: oldestCapture,
          from: 1,
          to: 2,
        })
      ).toMatchObject({ success: true });

      const target = await backend.history.getCheckpoint?.();
      if (!target) throw new Error('Missing recovery target');
      const committed = Promise.withResolvers<void>();
      let online = true;
      const reader = createLocalRoostSessionDataFactory({
        accountId,
        workspaceId,
        machineId,
        incremental: true,
        patches: true,
        sendControl: async (request) => {
          if (request.type !== 'session/history-read') throw new Error('Unexpected write');
          if (!online) throw new Error('Synthetic reader offline');
          return {
            ok: true,
            responses: [
              await fixture.rpc.readSessionHistoryForRpc(request.sessionId, request.query),
            ],
          };
        },
      })({ sessionId, doc: new LoroDoc(), backendKind: 'roost' });
      const observation = reader.history.observe(() => {
        void cache.getHead().then((head) => {
          if (head?.checkpoint === target) committed.resolve();
        }, committed.reject);
      });
      disposeReader = () => {
        observation.unsubscribe();
        reader.dispose?.();
      };
      await observation.initial;
      await vi.advanceTimersByTimeAsync(0);
      await committed.promise;
      online = false;
      expect(await cache.getHead()).toMatchObject({ checkpoint: target, hasMoreOlder: true });
      expect((await cache.getHead())?.turnIds).toHaveLength(40);
      expect(await reader.history.readTurn('missed-500')).toMatchObject({ state: 'ready' });
    } finally {
      disposeReader();
      vi.useRealTimers();
      vi.unstubAllGlobals();
      await fixture.close();
    }
  }, 120_000);

  it('retries a positional read when a foreign body changes during hydration', async () => {
    const fixture = await nativeFixture();
    for (let i = 0; i < 45; i++)
      await fixture.backend.appendHistoryTurn(nativeUser(`position-race-${i}`));
    await fixture.backend.flushLocalWrites();
    const id = fixture.doc.sessionId;
    await fixture.close();
    const reopened = await nativeFixture(id);
    const peer = await nativeFixture(id);
    const read = NodeLodyHistory.prototype.readVisibleMessagesByTurnIds;
    let injected = false;
    vi.spyOn(NodeLodyHistory.prototype, 'readVisibleMessagesByTurnIds').mockImplementation(
      async function (...args) {
        const result = await read.apply(this, args);
        if (!injected) {
          injected = true;
          await peer.backend.applyHistoryAction({
            kind: 'user-status',
            turnId: 'position-race-0',
            status: 'handled',
          });
        }
        return result;
      }
    );
    expect(await reopened.backend.history.readRange(0, 1)).toMatchObject([
      { state: 'ready', turn: { id: 'position-race-0', status: 'handled' } },
    ]);
    expect(injected).toBe(true);
    expect(await reopened.backend.readTurn('position-race-0')).toMatchObject({
      state: 'ready',
      turn: { status: 'handled' },
    });
  });

  it('clamps oversized directory page limits on the local Node Roost reader', async () => {
    const fixture = await nativeFixture();
    try {
      for (let i = 0; i < 45; i++)
        await fixture.backend.appendHistoryTurn(nativeUser(`clamp-turn-${i}`));
      await fixture.backend.flushLocalWrites();
      const latest = await fixture.backend.history.readLatestDirectoryPage!(40);
      expect(latest.rows).toHaveLength(40);
      expect(latest.hasMoreOlder).toBe(true);
      const older = await fixture.backend.history.readOlderDirectoryPage!(latest.cursor!, 8000);
      expect(older.startPosition).toBeUndefined();
      expect(older.rows).toHaveLength(5);
      expect(older.hasMoreOlder).toBe(false);
      const fullLatest = await fixture.backend.history.readLatestDirectoryPage!(8000);
      expect(fullLatest.startPosition).toBeUndefined();
      expect(fullLatest.rows).toHaveLength(45);
    } finally {
      await fixture.close();
    }
  });

  it('serves legacy v4 positional pages and strips v5 readChanges fields for v4 callers while keeping v5 cursor-addressed', async () => {
    const fixture = await coldHistoryHandlerFixture(1);
    const [sessionId] = [...fixture.docs.keys()];
    const doc = sessionId && fixture.docs.get(sessionId);
    if (!sessionId || !doc) throw new Error('Missing synthetic session');
    try {
      await fixture.ready(sessionId);
      for (let i = 0; i < 45; i += 1) {
        expect(
          await fixture.rpc.writeSessionHistoryForRpc(sessionId, 'append', {
            entry: nativeUser(`v4-turn-${i}`),
          })
        ).toMatchObject({ success: true });
      }

      const legacyLatest = await fixture.rpc.readSessionHistoryForRpc(sessionId, {
        kind: 'readLatestPage',
        limit: 20,
        withCheckpoint: true,
      });
      expect(legacyLatest.success).toBe(true);
      const legacyLatestPage = legacyLatest.result as SessionHistoryDirectoryPage;
      expect(legacyLatestPage.startPosition).toBe(25);
      expect(legacyLatestPage.totalCount).toBe(45);
      expect(legacyLatestPage.rows[0]?.position).toBe(25);
      expect(legacyLatestPage.hasMoreOlder).toBe(true);

      const legacyOlder = await fixture.rpc.readSessionHistoryForRpc(sessionId, {
        kind: 'readOlderPage',
        cursor: legacyLatestPage.cursor!,
        limit: 20,
      });
      expect(legacyOlder.success).toBe(true);
      const legacyOlderPage = legacyOlder.result as SessionHistoryDirectoryPage;
      expect(legacyOlderPage.startPosition).toBe(5);
      expect(legacyOlderPage.totalCount).toBe(45);
      expect(legacyOlderPage.rows[0]?.position).toBe(5);

      const v5Latest = await fixture.rpc.readSessionHistoryForRpc(sessionId, {
        kind: 'readLatestPage',
        limit: 20,
        cursorAddressed: true,
      });
      expect(v5Latest.success).toBe(true);
      expect((v5Latest.result as SessionHistoryDirectoryPage).startPosition).toBeUndefined();

      expect(
        await fixture.rpc.writeSessionHistoryForRpc(sessionId, 'append', {
          entry: nativeUser('v4-turn-45'),
        })
      ).toMatchObject({ success: true });
      const legacyChanges = await fixture.rpc.readSessionHistoryForRpc(sessionId, {
        kind: 'readChanges',
        checkpoint: legacyLatestPage.checkpoint!,
      });
      expect(legacyChanges.success).toBe(true);
      const legacyChangesObj = legacyChanges.result as Record<string, unknown>;
      expect(legacyChangesObj.state).toBe('ready');
      expect(legacyChangesObj.structure).toBeUndefined();
      expect(legacyChangesObj.removedIds).toBeUndefined();
    } finally {
      await fixture.close();
    }
  });
});
