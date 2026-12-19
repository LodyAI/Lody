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
describe('Production Roost dispatch projection', () => {
  it('retries when a foreign writer changes only the selected body during its dispatch observation', async () => {
    const fixture = await nativeFixture();
    await fixture.backend.appendHistoryTurn(nativeUser('dispatch-coherent-body'));
    for (let i = 0; i < 41; i++)
      await fixture.backend.appendHistoryTurn({
        ...nativeUser(`coherent-settled-${i}`),
        status: 'handled',
        read: true,
      });
    const peer = await nativeFixture(fixture.doc.sessionId);
    const read = NodeLodyHistory.prototype.readVisibleMessagesByTurnIds;
    let injected = false;
    vi.spyOn(NodeLodyHistory.prototype, 'readVisibleMessagesByTurnIds').mockImplementation(
      async function (...args) {
        if (!injected && args[0].length > 0) {
          injected = true;
          await peer.backend.applyHistoryAction({
            kind: 'upsert-turn',
            turn: {
              ...nativeUser('dispatch-coherent-body'),
              items: [{ type: 'text', text: 'changed by a foreign writer' }],
            },
          });
        }
        return read.apply(this, args);
      }
    );
    const selected = await fixture.backend.readDispatchSelection(
      [],
      (entries) => entries.find((entry) => entry.id === 'dispatch-coherent-body')?.id
    );
    expect(injected).toBe(true);
    expect(selected.turn).toMatchObject({
      state: 'ready',
      turn: {
        id: 'dispatch-coherent-body',
        status: 'pending',
        items: [{ type: 'text', text: 'changed by a foreign writer' }],
      },
    });
    expect(selected.history.map((entry) => entry.id)).toEqual(['dispatch-coherent-body']);
  });

  it('reads cold positional ranges after reopen without hydrating intervening history', async () => {
    const fixture = await nativeFixture();
    await fixture.backend.appendHistoryTurn(nativeUser('position-state-user'));
    await fixture.backend.appendHistoryTurn({
      ...nativeAssistant('position-state-assistant'),
      userTurnId: 'position-state-user',
      finished: true,
      items: [{ type: 'text', text: 'sealed base' }],
    });
    await fixture.backend.openAssistantTurn({
      turnId: 'position-state-assistant',
      userTurnId: 'position-state-user',
      timestamp: '2026-10-24T00:00:00.000Z',
    });
    await fixture.backend.applyAgentBatch({
      targetAssistantEntryId: 'position-state-assistant',
      operationIds: ['position-state-append'],
      contents: [{ type: 'text', text: ' late state' }],
    });
    await fixture.backend.applyHistoryAction({
      kind: 'finish-assistant',
      turnId: 'position-state-assistant',
      endedAt: 42,
    });
    const turns = Array.from({ length: 65 }, (_, i) => nativeUser(`position-${i}`));
    for (const turn of turns) await fixture.backend.appendHistoryTurn(turn);
    await fixture.backend.flushLocalWrites();
    const expected = await fixture.backend.readHistory();
    const id = fixture.doc.sessionId;
    await fixture.close();
    const reopened = await nativeFixture(id);
    await reopened.backend.flushLocalWrites();
    vi.spyOn(NodeLodyHistory.prototype, 'readVisiblePrimaries').mockRejectedValue(
      new Error('Full branch read forbidden')
    );
    vi.spyOn(NodeLodyHistory.prototype, 'readVisiblePrimaryPage').mockRejectedValue(
      new Error('Intervening page hydration forbidden')
    );
    const directoryRows = await reopened.backend.history.readDirectory(0, 3);
    expect(directoryRows).toMatchObject(
      expected.slice(0, 3).map((turn, position) => createRoostDirectoryRow(position, turn))
    );
    expect(
      directoryRows.every(
        (row) => typeof row.cursor === 'string' && /^[0-9a-f]{32}$/.test(row.cursor)
      )
    ).toBe(true);
    const selected = await reopened.backend.history.readRange(0, 3);
    expect(selected.map((read) => (read.state === 'ready' ? read.turn : undefined))).toEqual(
      expected.slice(0, 3)
    );
    if (selected[0]?.state !== 'ready') throw new Error('Expected old indexed turn');
    selected[0].turn.items = [];
    expect(await reopened.backend.readTurn('position-state-user')).toMatchObject({
      state: 'ready',
      turn: { id: expected[0]?.id, items: expected[0]?.items },
    });
    expect(
      (await reopened.backend.history.readRange(12, 15)).map((read) =>
        read.state === 'ready' ? read.turn : undefined
      )
    ).toEqual(expected.slice(12, 15));
  });

  it('keeps every catch-up page and changed body readable after the owner advances', async ({
    onTestFinished,
  }) => {
    const fixture = await coldHistoryHandlerFixture(2);
    const [sessionId, otherSessionId] = [...fixture.docs.keys()];
    if (!sessionId || !otherSessionId) throw new Error('Missing synthetic sessions');
    const paused = pauseFirstReceiptPage(sessionId);
    onTestFinished(paused.release);
    try {
      await fixture.ready(sessionId);
      await fixture.ready(otherSessionId);
      const write = (operation: 'append' | 'apply_action', payload: Record<string, unknown>) =>
        fixture.rpc.writeSessionHistoryForRpc(sessionId, operation, payload);
      expect(await write('append', { entry: nativeUser('cached') })).toMatchObject({
        success: true,
      });
      const base = await fixture.rpc.readSessionHistoryForRpc(sessionId, {
        kind: 'readLatestPage',
        withCheckpoint: true,
        limit: 40,
      });
      const baseCheckpoint = (base.result as { checkpoint?: string }).checkpoint;
      if (!baseCheckpoint) throw new Error('Missing base checkpoint');
      const doc = fixture.docs.get(sessionId);
      if (!doc) throw new Error('Missing synthetic document');
      const backend = await createSessionBackend(doc);
      await backend.applyHistoryAction({
        kind: 'user-status',
        turnId: 'cached',
        status: 'handled',
      });
      for (let index = 0; index < 500; index++) {
        await backend.appendHistoryTurn(nativeUser(`missing-${index}`));
      }
      const active = nativeAssistant('still-writing');
      await backend.appendHistoryTurn({
        ...active,
        items: [{ type: 'text', text: 'captured' }],
      });
      const edit = async (text: string) => {
        expect(
          await write('apply_action', {
            action: {
              kind: 'assistant-items',
              mode: 'replace',
              turnId: active.id,
              items: [{ type: 'text', text }],
            },
          })
        ).toMatchObject({ success: true });
      };
      let writeDuringPage: Promise<unknown> | undefined;
      const hydrate = NodeLodyHistory.prototype.readVisibleMessagesByTurnIds;
      vi.spyOn(NodeLodyHistory.prototype, 'readVisibleMessagesByTurnIds').mockImplementation(
        async function (turnIds) {
          if (!writeDuringPage && turnIds.length === 500) {
            writeDuringPage = Promise.all([
              backend.applyHistoryAction({
                kind: 'user-status',
                turnId: 'missing-0',
                status: 'handled',
              }),
              backend.applyAgentBatch({
                targetAssistantEntryId: active.id,
                operationIds: ['publication-during-hydration'],
                notifications: [
                  {
                    sessionId,
                    update: {
                      sessionUpdate: 'agent_message_chunk',
                      content: { type: 'text', text: ' and capture' },
                    },
                  },
                ],
              }),
              backend.appendHistoryTurn(nativeUser('appended-during-hydration')),
            ]);
            void writeDuringPage.catch(() => {});
          }
          return hydrate.call(this, turnIds);
        }
      );
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const reading = fixture.rpc.readSessionHistoryForRpc(sessionId, {
        kind: 'readChanges',
        checkpoint: baseCheckpoint,
        includeBodiesFrom: 0,
      });
      await Promise.race([
        paused.delivered,
        reading.then(() => {
          throw new Error('Expected paged receipt scan');
        }),
      ]);
      await edit('captured during scan');
      paused.release();
      const plan = await reading;
      if (!writeDuringPage) throw new Error('Expected a write during body capture');
      await writeDuringPage;
      const published = await backend.history.getPublication?.();
      expect(plan).toMatchObject({
        success: true,
        historyCount: 503,
        historyRevision: published?.historyRevision,
      });
      const changes = SessionHistoryChangesSchema.parse(plan.result);
      expect(changes).toMatchObject({
        state: 'ready',
        checkpoint: published?.checkpoint,
        from: 1,
        ids: expect.arrayContaining(['cached', active.id]),
      });
      if (changes.state !== 'ready') throw new Error('Expected exact catch-up interval');
      expect(changes.bodies).toBeUndefined();
      const range = (from: number, to: number) => ({
        kind: 'readRange' as const,
        from,
        to,
        atCheckpoint: changes.checkpoint,
      });
      await edit('new before first page');
      const first = await fixture.rpc.readSessionHistoryForRpc(sessionId, range(1, 501));
      expect(first).toMatchObject({ success: true, historyRevision: plan.historyRevision });
      expect(first.result).toHaveLength(500);
      expect((first.result as unknown[])[0]).toMatchObject({
        state: 'ready',
        turn: { id: 'missing-0', status: 'handled' },
      });
      await edit('new before last page');
      const last = await fixture.rpc.readSessionHistoryForRpc(sessionId, range(501, 503));
      expect(last).toMatchObject({
        success: true,
        historyRevision: plan.historyRevision,
        result: [
          {
            state: 'ready',
            turn: { id: active.id, items: [{ text: 'captured during scan and capture' }] },
          },
          { state: 'ready', turn: { id: 'appended-during-hydration' } },
        ],
      });
      expect(
        await fixture.rpc.readSessionHistoryForRpc(sessionId, {
          kind: 'readTurn',
          turnId: 'cached',
          atCheckpoint: changes.checkpoint,
        })
      ).toMatchObject({
        success: true,
        historyRevision: plan.historyRevision,
        result: { state: 'ready', turn: { id: 'cached', status: 'handled' } },
      });
      expect(
        await fixture.rpc.readSessionHistoryForRpc(otherSessionId, range(1, 501))
      ).toMatchObject({ success: false, retryReason: 'superseded' });
      expect(await fixture.rpc.readSessionHistoryForRpc(sessionId, range(0, 1))).toMatchObject({
        success: false,
        retryReason: 'superseded',
      });
      const observe = {
        kind: 'readChanges' as const,
        checkpoint: baseCheckpoint,
        includeBodiesFrom: 0,
        inlineOnly: true as const,
      };
      const advertised = await fixture.rpc.readSessionHistoryForRpc(sessionId, observe);
      expect(advertised.success).toBe(true);
      const advertisedChanges = SessionHistoryChangesSchema.parse(advertised.result);
      expect(advertisedChanges.state).toBe('ready');
      await edit('after the observation');
      expect(
        await fixture.rpc.readSessionHistoryForRpc(sessionId, {
          ...range(1, 501),
          atCheckpoint: advertisedChanges.checkpoint,
        })
      ).toMatchObject({ success: false, retryReason: 'superseded' });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await fixture.rpc.readSessionHistoryForRpc(sessionId, range(501, 502))).toMatchObject({
        success: false,
        retryReason: 'superseded',
      });
    } finally {
      paused.release();
      vi.useRealTimers();
      await fixture.close();
    }
  }, 120_000);
});
