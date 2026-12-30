import {
  LoroStreamsMachineRpcClient,
  LoroStreamsMachineRpcServer,
  type LoroJsonLiveBatchHandler,
  type LoroStreamsJsonStreamClient,
} from '@lody/loro-streams-rpc';
import {
  SessionHistoryChangesSchema,
  SessionHistoryReadResponseSchema,
  type MachineId,
  type SessionHistoryDirectoryPage,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import { decodeBatch, Identity } from '@loro-dev/roost';
import { RoostNativeClient } from '@loro-dev/roost-node';
import { Effect } from 'effect';
import { LoroDoc } from 'loro-crdt';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createRoostHistoryCache } from '../../../packages/components/src/lib/roost-history-cache';
import { createLocalRoostSessionDataFactory } from '../../../packages/components/src/lib/roost-session-bridge';
import { AGENT_RECEIPTS_TABLE } from '../src/session/roost-content-patches';
import { RoostDispatchIndex } from '../src/session/roost-dispatch-index';
import { installRendererCache } from './roost-session-backend-contract-queries-helpers';
import { RoostHistoryGeneration } from '../src/session/roost-history-generation';
import { loadRoostOwnerLegacy } from '../src/session/roost-writer-identity';
import { createSessionBackend } from '../src/session/session-backend';
import {
  getSessionHistoryRpcRejection,
  putSessionHistoryRpcRejection,
} from '../src/session/session-history-rpc-rejections';
import { getDefaultLogger } from '../src/utils/logger';
import {
  coldHistoryHandlerFixture,
  nativeAssistant,
  nativeDirectory,
  nativeFixture,
  nativeUser,
  nextOrdinal,
  registerRoostNativeBackendSuite,
} from './roost-session-backend-test-helpers';

registerRoostNativeBackendSuite();
describe('Production Roost history semantics (replica sync and bounded stream)', () => {
  it('drains a retried tool update and a goal before closing the real ACP turn with a stuck inspection', async () => {
    const f = await coldHistoryHandlerFixture(1);
    const sessionId = [...f.docs.keys()][0]!;
    const host = f.handler as unknown as {
      beginConversationTurn(id: SessionId, userTurnId: string): string;
      enqueueACPUpdate(
        id: SessionId,
        notification: import('@lody/shared').AcpSessionNotification
      ): void;
      enqueueSessionNoticeHistoryPersist(id: SessionId, run: () => Promise<void>): void;
      persistThreadGoalUpdate(
        id: SessionId,
        goal: import('@lody/shared').SessionGoalMessage
      ): Promise<void>;
      finalizeACPState(id: SessionId, turnId: string, reason: string): Promise<void>;
    };
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let read: Promise<unknown> | undefined;
    try {
      await f.ready(sessionId);
      expect(
        await f.rpc.writeSessionHistoryForRpc(sessionId, 'append', { entry: nativeUser('input') })
      ).toMatchObject({ success: true });
      const backend = await createSessionBackend(f.docs.get(sessionId)!);
      const turnId = host.beginConversationTurn(sessionId, 'input');
      await backend.appendHistoryTurn({ ...nativeAssistant(turnId), userTurnId: 'input' });
      const checkpoint = RoostDispatchIndex.prototype.checkpoint;
      vi.spyOn(RoostDispatchIndex.prototype, 'checkpoint').mockImplementation(async function (
        this: RoostDispatchIndex,
        ...args
      ) {
        held.resolve();
        await release.promise;
        return checkpoint.apply(this, args);
      });
      read = backend.readHistoryQuery();
      await held.promise;
      vi.spyOn(backend, 'applyAgentBatch').mockRejectedValueOnce(
        new Error('Synthetic transient write failure')
      );
      host.enqueueACPUpdate(sessionId, {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'finished-tool',
          title: 'Synthetic tool',
          status: 'completed',
        },
      });
      host.enqueueSessionNoticeHistoryPersist(sessionId, () =>
        host.persistThreadGoalUpdate(sessionId, {
          type: 'goal',
          threadId: 'thread',
          objective: 'Finish the turn',
          status: 'active',
        })
      );
      await host.finalizeACPState(sessionId, turnId, 'end_turn');
      const final = await backend.readTurn(turnId);
      expect(final).toMatchObject({
        state: 'ready',
        turn: {
          id: turnId,
          finished: true,
          endedAt: expect.any(Number),
          items: expect.arrayContaining([
            expect.objectContaining({
              type: 'tool_call',
              toolCallId: 'finished-tool',
              status: 'completed',
            }),
            expect.objectContaining({ type: 'goal', threadId: 'thread', status: 'active' }),
          ]),
        },
      });
      if (final.state === 'ready') expect(final.turn.items).toHaveLength(2);
    } finally {
      release.resolve();
      await read?.catch(() => {});
      await f.close();
    }
  });

  it('delivers an accepted user turn through the ACP buffer and Native history to peer RPC reads', async () => {
    const fixture = await coldHistoryHandlerFixture(1);
    const sessionId = [...fixture.docs.keys()][0];
    if (!sessionId) throw new Error('Missing synthetic session');
    const host = fixture.handler as unknown as {
      beginConversationTurn(id: SessionId, userTurnId: string): string;
      enqueueACPUpdate(
        id: SessionId,
        notification: import('@lody/shared').AcpSessionNotification
      ): void;
      flushACPUpdatesNow(id: SessionId): Promise<void>;
      store: { get(id: SessionId): { acpUpdateBuffer: unknown[] } };
    };
    try {
      await fixture.ready(sessionId);
      expect(
        await fixture.rpc.writeSessionHistoryForRpc(sessionId, 'append', {
          entry: nativeUser('synthetic-request'),
        })
      ).toMatchObject({ success: true });
      const doc = fixture.docs.get(sessionId);
      if (!doc) throw new Error('Missing synthetic document');
      const backend = await createSessionBackend(doc);
      const assistantId = host.beginConversationTurn(sessionId, 'synthetic-request');
      await backend.appendHistoryTurn(nativeAssistant(assistantId));
      const page = await fixture.rpc.readSessionHistoryForRpc(sessionId, {
        kind: 'readLatestPage',
        limit: 40,
        withCheckpoint: true,
      });
      const checkpoint = (page.result as { checkpoint?: string }).checkpoint;
      if (!page.success || !checkpoint) throw new Error('Expected peer checkpoint');
      host.enqueueACPUpdate(sessionId, {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'buffered-tool',
          title: 'Synthetic tool',
          status: 'in_progress',
        },
      });
      const chunks = Array.from({ length: 31 }, (_, index) => `chunk-${index};`);
      for (const text of chunks)
        host.enqueueACPUpdate(sessionId, {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
        });
      host.enqueueACPUpdate(sessionId, {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'buffered-tool',
          status: 'completed',
        },
      });
      await host.flushACPUpdatesNow(sessionId);
      expect(host.store.get(sessionId).acpUpdateBuffer).toEqual([]);
      const response = SessionHistoryReadResponseSchema.parse(
        JSON.parse(
          JSON.stringify(
            await fixture.rpc.readSessionHistoryForRpc(sessionId, {
              kind: 'readChanges',
              checkpoint,
              includeBodiesFrom: 0,
            })
          )
        )
      );
      expect(response.success).toBe(true);
      const changes = SessionHistoryChangesSchema.parse(response.result);
      const expected = {
        id: assistantId,
        items: [
          { type: 'tool_call', toolCallId: 'buffered-tool', status: 'completed' },
          { type: 'text', text: chunks.join('') },
        ],
      };
      expect(changes).toMatchObject({
        state: 'ready',
        ids: [assistantId],
        bodies: { changed: [expected] },
      });
      await backend.flushLocalWrites();
      await fixture.close();
      const reopened = await nativeFixture(sessionId);
      expect(await reopened.backend.readTurn(assistantId)).toMatchObject({
        state: 'ready',
        turn: expected,
      });
      expect(await reopened.backend.readHistoryCount()).toBe(2);
    } finally {
      await fixture.close();
    }
  });

  it.each([
    { lostNativeReply: false, lostReadReplies: 0 },
    { lostNativeReply: true, lostReadReplies: 0 },
    { lostNativeReply: true, lostReadReplies: 2 },
  ])(
    'updates two independent renderer replicas through encrypted RPC without control hints (lostNativeReply=$lostNativeReply, lostReadReplies=$lostReadReplies)',
    async ({ lostNativeReply, lostReadReplies }) => {
      installRendererCache();
      const fixture = await coldHistoryHandlerFixture(1);
      const sessionId = [...fixture.docs.keys()][0];
      if (!sessionId) throw new Error('Missing synthetic session');
      const host = fixture.handler as unknown as {
        beginConversationTurn(id: SessionId, userTurnId: string): string;
        enqueueACPUpdate(id: SessionId, value: import('@lody/shared').AcpSessionNotification): void;
        flushACPUpdatesNow(id: SessionId): Promise<void>;
        subscribeSessionHistory: NonNullable<
          ConstructorParameters<typeof LoroStreamsMachineRpcServer>[0]['subscribeSessionHistory']
        >;
        store: { get(id: SessionId): { acpUpdateBuffer: unknown[] } };
      };
      // Substitute only delivery. Both production RPC endpoints still serialize,
      // encrypt, validate and decrypt every request/result.
      const receivers = new Map<string, LoroJsonLiveBatchHandler>();
      const replyStarted = Promise.withResolvers<void>();
      const releaseReply = Promise.withResolvers<void>();
      let holdNextReply = false;
      const streams: LoroStreamsJsonStreamClient = {
        ensureJsonStream: async () => undefined,
        appendJson: async (streamId, value) => {
          if (
            holdNextReply &&
            streamId.includes(':rpc:res') &&
            typeof value === 'object' &&
            value !== null &&
            'method' in value &&
            value.method === 'session/history-write'
          ) {
            holdNextReply = false;
            replyStarted.resolve();
            await releaseReply.promise;
          }
          const receive = receivers.get(streamId);
          if (!receive) throw new Error('Synthetic stream has no receiver');
          await receive({ messages: [JSON.parse(JSON.stringify(value))], upToDate: true });
          return 'synthetic-offset';
        },
        readJsonLive: (streamId, _state, receive, options) =>
          new Promise<void>((resolve) => {
            if (options?.signal?.aborted) return resolve();
            receivers.set(streamId, receive);
            options?.signal?.addEventListener(
              'abort',
              () => {
                receivers.delete(streamId);
                resolve();
              },
              { once: true }
            );
          }),
      };
      const workspaceId = 'test-workspace' as WorkspaceId;
      const machineId = 'test-machine' as MachineId;
      const parked = Promise.withResolvers<void>();
      let observations = 0;
      let checkedObservations = 0;
      const refusalPath = join(nativeDirectory, `replica-refusals-${nextOrdinal()}.db`);
      const server = new LoroStreamsMachineRpcServer({
        workspaceId,
        machineId,
        streamClient: streams,
        logger: getDefaultLogger(),
        getMachineStatus: async () => {
          throw new Error('Unused machine status');
        },
        refreshMachineAcpCapabilities: async () => {
          throw new Error('Unused capability refresh');
        },
        historyRequestRejections: {
          get: (request) =>
            Effect.runPromise(getSessionHistoryRpcRejection(refusalPath, request, Date.now())),
          put: (request, refusal) =>
            Effect.runPromise(
              putSessionHistoryRpcRejection(refusalPath, request, refusal, Date.now())
            ),
        },
        authorizeSessionHistoryRead: async () => true,
        authorizeSessionHistoryWrite: async () => ({ expiresAt: Date.now() + 60_000 }),
        resolveSessionHistoryOwnerSessionId: (id, options) =>
          fixture.rpc.resolveSessionHistoryOwnerSessionId(id, options),
        readSessionHistory: ({ sessionId: id, query, signal }) =>
          fixture.rpc.readSessionHistoryForRpc(id, query, signal),
        writeSessionHistory: ({ sessionId: id, operation, payload }) =>
          fixture.rpc.writeSessionHistoryForRpc(id, operation, payload),
        subscribeSessionHistory: (args) => {
          if (args.subscription.action === 'open') observations++;
          return host.subscribeSessionHistory(args);
        },
      });
      const client = new LoroStreamsMachineRpcClient({
        workspaceId,
        machineId,
        streamClient: streams,
      });
      const peers: ReturnType<ReturnType<typeof createLocalRoostSessionDataFactory>>[] = [];
      let receivedContentPatches = false;
      const peerDocs = [new LoroDoc(), new LoroDoc()];
      const stops: (() => void)[] = [];
      try {
        await fixture.ready(sessionId);
        await server.start();
        await client.start();
        expect(
          await client.requestSessionHistoryWrite({
            sessionId,
            operation: 'append',
            payload: { entry: nativeUser('replica-user') },
          })
        ).toMatchObject({ success: true });
        const doc = fixture.docs.get(sessionId);
        if (!doc) throw new Error('Missing synthetic document');
        const backend = await createSessionBackend(doc);
        const wait = backend.history.waitForChanges;
        if (!wait) throw new Error('Missing native checkpoint observation');
        vi.spyOn(backend.history, 'waitForChanges').mockImplementation((checkpoint, signal) => {
          const waiting = wait(checkpoint, signal);
          if (++checkedObservations === 2) parked.resolve();
          return waiting;
        });
        const assistantId = host.beginConversationTurn(sessionId, 'replica-user');
        await backend.appendHistoryTurn(nativeAssistant(assistantId));
        const chunks = Array.from({ length: 31 }, (_, index) => `跨端-${index}🙂;`);
        const finalText = chunks.join('');
        const visible = peerDocs.map(() => Promise.withResolvers<void>());
        const remainingReadFailures = peerDocs.map(() => 0);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        type Timer = Parameters<typeof clearTimeout>[0];
        const recoveryTimers = new Map<Timer, () => void>();
        let timerReady = Promise.withResolvers<void>();
        const setTimer = globalThis.setTimeout;
        const clearTimer = globalThis.clearTimeout;
        vi.spyOn(globalThis, 'setTimeout').mockImplementation((...args) => {
          const scheduled =
            // The two lost reads below need both the first and second retry.
            // Do not drive longer timers that also serve as RPC deadlines.
            args[1] === 0 || args[1] === 500 || args[1] === 1_000 ? recoveryTimers : undefined;
          if (!scheduled) return setTimer(...args);
          const run = () => {
            if (!scheduled.delete(timer)) return;
            clearTimer(timer);
            args[0](...args.slice(2));
          };
          const timer = setTimer(run, args[1]);
          scheduled.set(timer, run);
          if (scheduled === recoveryTimers) timerReady.resolve();
          return timer;
        });
        vi.spyOn(globalThis, 'clearTimeout').mockImplementation((timer) => {
          recoveryTimers.delete(timer);
          clearTimer(timer);
        });
        const driveRecoveryUntil = async (completed: Promise<unknown>) => {
          // Attach one completion listener for the whole drain. A new Promise.race
          // per callback retains every losing reaction until the native reply.
          let settled = false;
          const finish = () => {
            settled = true;
            timerReady.resolve();
          };
          void completed.then(finish, finish);
          while (!settled) {
            if (!recoveryTimers.size) await timerReady.promise;
            if (settled) break;
            timerReady = Promise.withResolvers<void>();
            const run = recoveryTimers.values().next().value;
            if (!run) continue;
            // Let Native and IndexedDB deliver replies before the next retry.
            // The fake clock stays frozen, including all RPC deadlines.
            await new Promise<void>((resolve) => setImmediate(resolve));
            if (!settled) run();
          }
          await completed;
        };
        for (const [index, peerDoc] of peerDocs.entries()) {
          const openSubscriptions = new Map<string, AbortController>();
          const peer = createLocalRoostSessionDataFactory({
            accountId: `synthetic-peer-${index}`,
            workspaceId,
            machineId,
            incremental: true,
            live: true,
            patches: index === 0,
            sendControl: async (request, onEvent) => {
              if (request.type === 'session/history-subscription') {
                if (request.subscription.action === 'close') {
                  openSubscriptions.get(request.subscription.id)?.abort();
                  openSubscriptions.delete(request.subscription.id);
                  return {
                    ok: true,
                    responses: [
                      {
                        type: 'session/history-subscription_response',
                        sessionId: request.sessionId,
                        subscriptionId: request.subscription.id,
                        event: 'closed',
                      },
                    ],
                  };
                }
                const controller = new AbortController();
                openSubscriptions.set(request.subscription.id, controller);
                try {
                  await client.requestSessionHistorySubscription({
                    sessionId: request.sessionId,
                    readProof: 'synthetic-proof',
                    subscription: request.subscription,
                    signal: controller.signal,
                    onPublication: (publication) => {
                      const { delta, ...checkpoint } = publication;
                      if (delta && !lostReadReplies) {
                        const change = SessionHistoryChangesSchema.parse(delta.response.result);
                        if (change.state === 'ready' && change.patches) {
                          expect(index).toBe(0);
                          receivedContentPatches = true;
                        }
                      }
                      onEvent?.({
                        type: 'session/history-subscription_response',
                        sessionId: request.sessionId,
                        subscriptionId: request.subscription.id,
                        event: 'publication',
                        publication: lostReadReplies ? checkpoint : publication,
                      });
                    },
                  });
                } finally {
                  openSubscriptions.delete(request.subscription.id);
                }
                return {
                  ok: true,
                  responses: [
                    {
                      type: 'session/history-subscription_response',
                      sessionId: request.sessionId,
                      subscriptionId: request.subscription.id,
                      event: 'closed',
                    },
                  ],
                };
              }
              if (request.type === 'session/history-read') {
                if (request.query.kind === 'readChanges')
                  expect(request.query.withPatches).toBe(index === 0 ? true : undefined);
                const result = await client.requestSessionHistoryRead({
                  sessionId: request.sessionId,
                  query: request.query,
                });
                if (!result) throw new Error('Missing history read response');
                const remaining = remainingReadFailures[index] ?? 0;
                if (request.query.kind === 'readChanges' && remaining > 0) {
                  remainingReadFailures[index] = remaining - 1;
                  throw new Error('Synthetic history read reply loss');
                }
                return { ok: true, responses: [result] };
              }
              if (request.type === 'session/history-write') {
                const result = await client.requestSessionHistoryWrite({
                  machineId: request.machineId,
                  sessionId: request.sessionId,
                  operation: request.operation,
                  payload: request.payload,
                });
                if (!result) throw new Error('Missing history write response');
                return { ok: true, responses: [result] };
              }
              throw new Error(`Unexpected control request: ${request.type}`);
            },
          })({ sessionId, doc: peerDoc, backendKind: 'roost' });
          peers.push(peer);
          const observation = peer.history.observe(() => {
            void peer.history.readTurn(assistantId).then((read) => {
              if (
                read.state === 'ready' &&
                read.turn.items?.some((item) => item.type === 'text' && item.text === finalText)
              )
                visible[index]!.resolve();
            }, visible[index]!.reject);
          });
          stops.push(observation.unsubscribe);
          await observation.initial;
        }
        await driveRecoveryUntil(parked.promise);
        expect(observations).toBe(2);
        remainingReadFailures.fill(lostReadReplies);
        host.enqueueACPUpdate(sessionId, {
          sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'replica-tool',
            title: 'Synthetic tool',
            status: 'in_progress',
          },
        });
        for (const text of chunks)
          host.enqueueACPUpdate(sessionId, {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text },
            },
          });
        host.enqueueACPUpdate(sessionId, {
          sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'replica-tool',
            status: 'completed',
          },
        });
        if (lostNativeReply) {
          const commit = RoostHistoryGeneration.prototype.commitPatches;
          vi.spyOn(RoostHistoryGeneration.prototype, 'commitPatches').mockImplementationOnce(
            async function (this: RoostHistoryGeneration, ...args) {
              await commit.apply(this, args);
              throw new Error('Synthetic committed native reply loss');
            }
          );
        }
        await host.flushACPUpdatesNow(sessionId);
        expect(host.store.get(sessionId).acpUpdateBuffer).toEqual([]);
        await driveRecoveryUntil(Promise.all(visible.map((result) => result.promise)));
        expect(remainingReadFailures).toEqual([0, 0]);
        const expected = {
          id: assistantId,
          items: [
            { type: 'tool_call', toolCallId: 'replica-tool', status: 'completed' },
            { type: 'text', text: finalText },
          ],
        };
        for (const peer of peers) {
          expect(await peer.history.readTurn(assistantId)).toMatchObject({
            state: 'ready',
            turn: expected,
          });
          expect(await peer.history.count()).toBe(2);
        }
        expect(peerDocs.map((peerDoc) => peerDoc.getMap('roostHistoryCursor').toJSON())).toEqual([
          {},
          {},
        ]);
        if (!lostNativeReply) expect(receivedContentPatches).toBe(true);
        // Force a reply to overlap teardown rather than relying on native I/O timing.
        holdNextReply = true;
        const finalWrite = client.requestSessionHistoryWrite({
          sessionId,
          operation: 'apply_action',
          payload: { action: { kind: 'user-status', turnId: 'replica-user', status: 'handled' } },
        });
        await replyStarted.promise;
        stops.forEach((stop) => stop());
        peers.forEach((peer) => peer.dispose?.());
        server.stop();
        releaseReply.resolve();
        // Keep the response receiver alive until in-flight server replies settle.
        // Removing it first makes appendResponse retry on a frozen fake timer.
        await Promise.all(
          (server as unknown as { inFlightRequests: Set<Promise<void>> }).inFlightRequests
        );
        expect(await finalWrite).toMatchObject({ success: true });
        client.stop();
        vi.restoreAllMocks();
        vi.useRealTimers();
        await fixture.close();
        const reopened = await nativeFixture(sessionId);
        expect(await reopened.backend.readTurn(assistantId)).toMatchObject({
          state: 'ready',
          turn: expected,
        });
        expect(await reopened.backend.readHistoryCount()).toBe(2);
        expect(await reopened.backend.readTurn('replica-user')).toMatchObject({
          state: 'ready',
          turn: { status: 'handled' },
        });
      } finally {
        stops.forEach((stop) => stop());
        peers.forEach((peer) => peer.dispose?.());
        server.stop();
        releaseReply.resolve();
        // Keep the response receiver alive until in-flight server replies settle.
        // Removing it first makes appendResponse retry on a frozen fake timer.
        await Promise.all(
          (server as unknown as { inFlightRequests: Set<Promise<void>> }).inFlightRequests
        );
        client.stop();
        vi.restoreAllMocks();
        vi.useRealTimers();
        vi.unstubAllGlobals();
        await fixture.close();
      }
    }
  );

  it('uses the same JSON absence rules for inserted items and newly assigned nested fields', async () => {
    const fixture = await nativeFixture();
    await fixture.backend.appendHistoryTurn({
      ...nativeAssistant('nested-optionals'),
      items: [{ type: 'tool_call', toolCallId: 'nested-tool', status: 'completed' }],
    });
    const item = {
      type: 'tool_call' as const,
      toolCallId: 'nested-tool',
      status: 'completed' as const,
      kind: undefined,
      rawOutput: {
        absent: undefined,
        kept: null,
        nested: { absent: undefined, kept: 'value' },
        list: [undefined, { absent: undefined, kept: 0 }],
      },
    };
    for (const items of [[item], [item, { type: 'text' as const, text: 'after nested data' }]]) {
      await fixture.backend.applyHistoryAction({
        kind: 'assistant-items',
        turnId: 'nested-optionals',
        mode: 'replace',
        items,
      });
      const read = await fixture.backend.readTurn('nested-optionals');
      if (read.state !== 'ready') throw new Error('Expected persisted content');
      expect(read.turn.items).toEqual(JSON.parse(JSON.stringify(items)));
    }
  });

  it('deduplicates durable per-item retries and retains identical output with different identities', async () => {
    const fixture = await nativeFixture();
    await fixture.backend.appendHistoryTurn({
      ...nativeAssistant('retry-a'),
      items: [{ type: 'text', text: 'start:' }],
    });
    const original = RoostHistoryGeneration.prototype.commitPatches;
    const spy = vi
      .spyOn(RoostHistoryGeneration.prototype, 'commitPatches')
      .mockImplementationOnce(async function (...args) {
        await original.apply(this, args);
        throw new Error('Injected lost native reply');
      });
    const input = {
      targetAssistantEntryId: 'retry-a',
      notifications: [
        {
          sessionId: 'acp-test',
          update: {
            sessionUpdate: 'agent_message_chunk' as const,
            content: { type: 'text' as const, text: 'same' },
          },
        },
      ],
      operationIds: ['output-once'],
    };
    await expect(fixture.backend.applyAgentBatch(input)).rejects.toThrow(
      'Injected lost native reply'
    );
    spy.mockRestore();
    await fixture.backend.applyAgentBatch(input);
    await fixture.backend.applyAgentBatch({ ...input, operationIds: ['output-twice'] });
    expect(await fixture.backend.readTurn('retry-a')).toMatchObject({
      state: 'ready',
      turn: { items: [{ type: 'text', text: 'start:samesame' }] },
    });
    expect(fixture.doc.handle!.doc.getMap('roostHistoryCursor').get('operationId')).toBeUndefined();
    const progress = await fixture.backend.history.getPublication!();
    expect(progress).toMatchObject({
      historyCount: 1,
      historyChange: { kind: 'changed', ids: ['retry-a'] },
    });
    expect(progress.checkpoint).toBeTruthy();
    await expect(
      fixture.backend.applyAgentBatch({
        ...input,
        notifications: [
          {
            sessionId: 'acp-test',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'changed' },
            },
          },
        ],
      })
    ).rejects.toThrow('identity conflict');
  });

  it('keeps sustained streaming writes bounded with a large unchanged field and survives reopen', async () => {
    const fixture = await nativeFixture(randomUUID());
    const untouched = 'unchanged'.repeat(4096);
    await fixture.backend.appendHistoryTurn({
      ...nativeAssistant('bounded-stream'),
      items: [
        {
          type: 'tool_call',
          toolCallId: 'unchanged-tool',
          status: 'completed',
          title: 'Synthetic unchanged tool',
          rawOutput: { text: untouched },
        },
        { type: 'text', text: '' },
      ],
    });
    const notification = (index: number) => ({
      sessionId: 'synthetic-acp',
      update: {
        sessionUpdate: 'agent_message_chunk' as const,
        content: { type: 'text' as const, text: `🙂increment-${index};` },
      },
    });
    const output = Array.from(
      { length: 128 },
      (_, index) => notification(index).update.content.text
    ).join('');
    for (let i = 0; i < 128; i++)
      await fixture.backend.applyAgentBatch({
        targetAssistantEntryId: 'bounded-stream',
        notifications: [notification(i)],
        operationIds: [`bounded-stream-${i}`],
      });
    await fixture.backend.flushLocalWrites();
    const streamed = await fixture.backend.readTurn('bounded-stream');
    expect(streamed).toMatchObject({ state: 'ready' });
    if (streamed.state === 'ready') {
      const text =
        streamed.turn.items?.map((item) => (item.type === 'text' ? item.text : '')).join('') ?? '';
      expect(text).toBe(output);
      expect(streamed.turn.items?.[0]).toMatchObject({ rawOutput: { text: untouched } });
    }
    const dbPath = join(nativeDirectory, 'history.db');
    const { ownerId: owner } = await loadRoostOwnerLegacy(dbPath);
    const reader = new RoostNativeClient({
      dbPath,
      owner,
      allowedOwners: [owner],
      maxQueuedRequests: 32,
      maxQueuedBytes: 8 * 1024 * 1024,
    });
    try {
      await reader.ready;
      const stream = reader.stream(`lody-session:${fixture.doc.sessionId}`);
      const headers = await stream.latestTurnHeaders(256n);
      expect(headers.length).toBeLessThan(256);
      expect(headers.reduce((count, header) => count + header.nextSeq, 0n)).toBeGreaterThan(128n);
      let updateBytes = 0;
      for (const header of headers) {
        expect(header.nextSeq).toBeLessThan(4096n);
        const exported = await stream.exportUpdates(header.turnId, 0n, 4096n);
        expect(BigInt(decodeBatch(exported).length)).toBe(header.nextSeq);
        updateBytes += exported.byteLength;
      }
      // Measure decoded/exported history: compression must not conceal repeated
      // full-body updates or dropped idempotency records behind fewer SQL rows.
      expect(updateBytes).toBeGreaterThan(0);
      expect(updateBytes).toBeLessThan(1024 * 1024);
      const receipts = await stream.scanIndex(AGENT_RECEIPTS_TABLE, new Uint8Array(), 129n);
      expect(receipts).toHaveLength(128);
      expect(
        receipts.reduce((bytes, row) => bytes + row.key.byteLength + row.value.byteLength, 0)
      ).toBe(128 * 82);
    } finally {
      await reader.close();
    }
    // A second SQLite library must not open/close the live Native-owned file in
    // this process: its close() can cancel the other library's POSIX file locks.
    const projection = JSON.parse(
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { DatabaseSync } from 'node:sqlite';
           const db = new DatabaseSync(process.argv[1], { readOnly: true });
           try {
             const row = db.prepare('SELECT COUNT(*) AS count FROM roost_kv JOIN roost_spaces ON roost_spaces.id = roost_kv.space_id WHERE name LIKE ?').get('%' + process.argv[2] + '%:projection');
             process.stdout.write(JSON.stringify(row));
           } finally { db.close(); }`,
          dbPath,
          fixture.doc.sessionId,
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
      )
    ) as { count: number };
    expect(projection.count).toBeGreaterThan(0);
    expect(projection.count).toBeLessThan(1000);
    const sessionId = fixture.doc.sessionId;
    await fixture.close();
    const reopened = await nativeFixture(sessionId);
    await reopened.backend.applyAgentBatch({
      targetAssistantEntryId: 'bounded-stream',
      notifications: [notification(127)],
      operationIds: ['bounded-stream-127'],
    });
    expect(await reopened.backend.readTurn('bounded-stream')).toMatchObject({
      state: 'ready',
      turn: {
        items: [
          { type: 'tool_call', rawOutput: { text: untouched } },
          { type: 'text', text: output },
        ],
      },
    });
  });
});
