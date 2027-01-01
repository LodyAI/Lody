import {
  SessionStatusFactory,
  HistoryWriteError,
  hasPendingUserTurnActivation,
  hasUnseenFailedLatestTurn,
  getSessionCancelRequestMarker,
  getSessionRoomId,
  type SessionHistoryInput,
} from '@lody/shared';
import { Identity } from '@loro-dev/roost';
import { RoostHostError, RoostNativeClient, type RoostNodeStream } from '@loro-dev/roost-node';
import { NodeLodyHistory } from '@loro-dev/roost/lody-history';
import { Effect, Layer } from 'effect';
import { CoordinatorScope } from '../src/orchestration/coordinator-workflow';
import { coordinatorSessionsLayer } from '../src/orchestration/platform/coordinator-sessions';
import { operationRepositoryLayer } from '../src/orchestration/platform/operations';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { asAgentWireSessionId, rootSessionScope } from '@lody/shared/agent-domain';
import {
  dispatchUserTurn,
  type SessionSendRuntime,
} from '../../../packages/components/src/lib/session-send-delivery';
import { AgentClient } from '../src/agent/agent-client';
import { assembleV2SessionPorts } from '../src/agent/drivers/v2/v2-driver';
import { AgentPromptTransportAmbiguousError } from '../src/agent/runtime/session-runtime';
import { SessionDocument } from '../src/lib/loro/doc';
import { inspectHistoryEntry, RoostDispatchIndex } from '../src/session/roost-dispatch-index';
import { RoostHistoryGeneration } from '../src/session/roost-history-generation';
import { loadRoostOwnerLegacy } from '../src/session/roost-writer-identity';
import { dispatchEntry, selectDispatchHistory } from '../src/session/session-dispatch-history';
import { SessionDispatchWatcher } from '../src/session/session-dispatch-watcher';
import { SessionEditAndResendService } from '../src/session/session-edit-and-resend-service';
import {
  buildChatFailureNotice,
  type SessionExecutionService,
} from '../src/session/session-execution-service';
import { SessionUserResolver } from '../src/session/session-user-resolver';
import { getDefaultLogger } from '../src/utils/logger';
import {
  createDeferred,
  encryptedExecutionFixture,
  inboxExecutionFixture,
  readInboxPause,
} from './session-execution-service-helpers';
import {
  blockRebuild,
  coldHistoryHandlerFixture,
  nativeAssistant,
  nativeDirectory,
  nativeFixture,
  nativeUser,
  nextOrdinal,
  registerRoostNativeBackendSuite,
} from './roost-session-backend-test-helpers';

function appliedSteer(inputId: string) {
  const operationId = `steer:${inputId}`;
  return {
    steerTurnStatuses: { [inputId]: 'processing' },
    steerOperationLedger: {
      [operationId]: {
        operationId,
        userTurnId: inputId,
        expectedTurnId: 'assistant:previous',
        cancellationPolicy: 'promote',
        phase: 'submitted',
        delivery: 'applied',
        status: 'processing',
        updatedAt: 10,
      },
    },
  } as const;
}

function nativeExecution(
  native: Awaited<ReturnType<typeof nativeFixture>> & { storePath?: string },
  prompt: Parameters<typeof inboxExecutionFixture>[0] = async () => {
    throw new Error('Unexpected replay');
  }
) {
  const f = inboxExecutionFixture(
    prompt,
    undefined,
    undefined,
    native.doc.sessionId,
    undefined,
    undefined,
    native
  );
  const {
    sessionId,
    machineId,
    workspaceId,
    userId,
    userTurnId: inputId,
    acpSessionConfig: config,
  } = f.message;
  const input = { workspaceId, sessionId, userId, inputId, kind: 'human' as const, config };
  const bind = (
    assistantId: string,
    executionId = assistantId,
    generation = native.backend.turnSettlement!.generation
  ) => {
    const binding = { sessionId, inputId, executionId, assistantId, generation };
    f.bridge.bindTurn(binding, true);
    return binding;
  };
  const stop = (turnId: string, cancelId: string) =>
    f.service.cancelSession({
      type: 'session/cancel',
      sessionId,
      machineId,
      workspaceId,
      turnId,
      cancelId,
      pauseInbox: true,
    });
  const { backend, doc, repo } = native;
  const appendUser = () =>
    backend.appendHistoryTurn({ ...nativeUser(inputId), status: 'processing' });
  const appendReply = (id: string) =>
    backend.appendHistoryTurn({ ...nativeAssistant(id), userTurnId: inputId });
  const running = (latestUserMsgId?: string) =>
    repo.upsertDocMeta(getSessionRoomId(sessionId), {
      status: SessionStatusFactory.running(),
      processingUserMsgId: inputId,
      ...(latestUserMsgId ? { latestUserMsgId } : {}),
    });
  const expectSettled = async (
    id: string,
    status: SessionHistoryInput['status'],
    endedAt: number = expect.any(Number)
  ) => {
    expect(await backend.readTurn(inputId)).toMatchObject({ state: 'ready', turn: { status } });
    expect(await backend.readTurn(id)).toMatchObject({
      state: 'ready',
      turn: { finished: true, endedAt },
    });
    expect(f.bridge.pendingTurns(sessionId)).toEqual([]);
  };
  const requestStop = async (turnId: string, id: string) => {
    const marker = getSessionCancelRequestMarker(id);
    const mirror = doc['mirror'];
    if (!mirror) throw new Error('Missing session control');
    mirror.setState((draft) => {
      draft.cancelRequest = { id, turnId, pauseInbox: true };
    });
    await repo.upsertDocMeta(getSessionRoomId(sessionId), { lastCanceledTurn: marker });
    return marker;
  };
  const watcher = (withScan = false) =>
    new SessionDispatchWatcher({
      logger: getDefaultLogger(),
      machineId: 'test-machine' as typeof machineId,
      workspaceId,
      userResolver: {
        clear() {},
        resolve: async (id) => ({ id, name: id, email: 'user@example.com' }),
      },
      workspaceDocument: {
        getOrCreateSessionDoc: async () => doc,
        cleanSessionDoc: async () => {},
        repo: withScan
          ? repo
          : {
              watch: () => ({ unsubscribe() {} }),
              getMeta: () => ({ scan: async () => [] }),
              getDocMeta: repo.getDocMeta.bind(repo),
              upsertDocMeta: repo.upsertDocMeta.bind(repo),
            },
        onMetaRoomSynced: () => () => {},
      } as unknown as typeof f.deps.workspaceDocument,
      executionService: f.service,
      canUseMachine: async () => ({ outcome: 'allowed' }),
    });
  return {
    ...f,
    input,
    bind,
    stop,
    requestStop,
    appendUser,
    appendReply,
    running,
    expectSettled,
    watcher,
  };
}

/** Corrupt both stored checkpoints, then hold each rebuild after its first page. */
async function holdProjections(backend: Awaited<ReturnType<typeof nativeFixture>>['backend']) {
  await backend.flushLocalWrites();
  const captured = new Set<RoostDispatchIndex>();
  const checkpoint = RoostDispatchIndex.prototype.checkpoint;
  const observe = vi.spyOn(RoostDispatchIndex.prototype, 'checkpoint').mockImplementation(function (
    this: RoostDispatchIndex,
    ...args
  ) {
    captured.add(this);
    return checkpoint.apply(this, args);
  });
  await backend.readDispatchHistory([]);
  await backend.readHistoryQuery();
  observe.mockRestore();
  expect([...captured].map((index) => index.projection).sort()).toEqual(['dispatch', 'inspection']);
  for (const index of captured) {
    await index.pending();
    await index.host.writeBatch([], {
      indexPuts: [{ ...index['marker'], value: Buffer.from('{broken') }],
    });
    index.forget();
  }
  const entered = {
    dispatch: createDeferred(),
    inspection: createDeferred(),
  };
  const resume = createDeferred();
  const rebuild = RoostDispatchIndex.prototype.rebuild;
  const blocked = vi
    .spyOn(RoostDispatchIndex.prototype, 'rebuild')
    .mockImplementation(function (this: RoostDispatchIndex, cursor, count, pages, verify) {
      const signal = entered[this.projection];
      async function* incomplete() {
        for await (const page of pages) {
          yield page;
          signal.resolve();
          await resume.promise;
        }
      }
      return rebuild.call(this, cursor, count, incomplete(), verify);
    });
  const reads = [backend.readDispatchHistory([]), backend.readHistoryQuery()];
  const release = async () => {
    blocked.mockRestore();
    resume.resolve();
    await Promise.allSettled(reads);
  };
  try {
    await Promise.race([
      Promise.all([entered.dispatch.promise, entered.inspection.promise]),
      ...reads.map((read) =>
        read.then(() => {
          throw Error('Expected a blocked index rebuild');
        })
      ),
    ]);
    return release;
  } catch (error) {
    await release();
    throw error;
  }
}

function useRoostTurns(
  f: ReturnType<typeof nativeExecution>,
  backend: Awaited<ReturnType<typeof nativeFixture>>['backend']
) {
  f.deps.createAssistantEntryForTurn = async (_sid, _doc, turnId, _model, userTurnId) => {
    await backend.openAssistantTurn({ turnId, userTurnId, timestamp: '2026-10-12T00:00:00Z' });
  };
  f.deps.turnFinalization.finalizeACPState = async (
    _sid,
    turnId,
    _reason,
    _continuedBy,
    onOutputFlushed
  ) => {
    onOutputFlushed?.();
    if (turnId) await backend.applyHistoryAction({ kind: 'finish-assistant', turnId, endedAt: 42 });
  };
  f.deps.observePromptContentForTurn = async () => true;
  f.deps.hasPromptEventsForTurn = () => true;
}

async function steeredExecution(acp?: {
  history: Awaited<ReturnType<typeof coldHistoryHandlerFixture>>;
  rejectFirstOpen: boolean;
}) {
  const native = await nativeFixture();
  const { backend, doc } = native;
  const { sessionId } = doc;
  doc.getSessionBackend = () => backend;
  await backend.initialize({ skipAutoRead: true });
  const started = createDeferred();
  const answer = createDeferred<{ stopReason: 'end_turn' | 'cancelled' }>();
  const canceled = createDeferred();
  const f = nativeExecution(native);
  const { input, service } = f;
  // Only the wire is synthetic. The v2 adapter must attach a same-prompt
  // Steer to the original prompt's completion even after an accepted insert.
  const client = new AgentClient({
    sessionId,
    logger: f.deps.logger,
    terminalManager: {} as never,
    agentConfig: { cliType: 'builtin', agentType: 'codex' },
    onUpdateMessage: () => {},
    onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
  });
  const sent: string[] = [];
  const wire = {
    connection: {
      prompt: async () => {
        if (sent.length) {
          sent.push('steer');
          return { messageId: `accepted-${sent.length}` };
        }
        sent.push('prompt');
        started.resolve();
        const { stopReason } = await answer.promise;
        await client['sessionRuntime'].ingestEvents([
          {
            kind: 'activity_changed',
            authority: 'protocol',
            scope: rootSessionScope(asAgentWireSessionId(f.session.acpSessionId)),
            snapshot: { state: 'idle', stopReason, background: [] },
          },
        ]);
        return { messageId: 'original' };
      },
    },
    capabilities: { session: {}, promptContent: {} },
    lodyCapabilities: {},
  };
  Object.assign(client, {
    acpSessionId: f.session.acpSessionId,
    transport: {
      ...wire,
      kind: 'v2',
      ports: assembleV2SessionPorts(
        wire as unknown as Parameters<typeof assembleV2SessionPorts>[0]
      ),
      acknowledgedSteer: {
        transport: 'prompt',
        appliedNotificationMethod: '',
        upstreamTurn: 'same',
        configPolicy: 'active',
      },
    },
  });
  Object.assign(f.client, {
    getAcknowledgedSteerCapability: () => client.getAcknowledgedSteerCapability(),
    findSteerConfigMismatch: () => undefined,
    prompt: client.prompt.bind(client),
    steerPrompt: client.steerPrompt.bind(client),
    cancel: async () => canceled.resolve(),
  });
  useRoostTurns(f, backend);
  if (acp) {
    const { handler, docs } = acp.history;
    docs.set(sessionId, doc);
    const { deps } = f;
    deps.observePromptContentForTurn = handler.observePromptContentForTurn.bind(handler);
    deps.beginConversationTurn = (...args) => handler['beginConversationTurn'](...args);
    deps.activateConversationTurnForACPUpdates = (...args) =>
      handler['activateConversationTurnForACPUpdates'](...args);
    deps.createAssistantEntryForTurn = (...args) => handler['createAssistantEntryForTurn'](...args);
    deps.turnFinalization.finalizeACPState = (...args) => handler['finalizeACPState'](...args);
    if (acp.rejectFirstOpen)
      vi.spyOn(backend, 'openAssistantTurn').mockRejectedValueOnce(Error('Open failed'));
  }
  const append = (id: string, status: SessionHistoryInput['status']) =>
    backend.appendHistoryTurn({
      ...nativeUser(id),
      userId: input.userId,
      status,
      finished: true,
      inputConfig: input.config,
    });
  await append(input.inputId, 'pending');
  await backend.publishUserTurnActivation(input.inputId);
  await f.accept();
  const run = service.continueSession(f.message, { dispatchSource: 'rpc' });
  await Promise.race([
    started.promise,
    run.then(() => {
      throw Error('Prompt did not start');
    }),
  ]);
  const steer = async (userTurnId: string, expectedTurnId: string) => {
    await append(userTurnId, 'pending_apply');
    return service.steerSession({
      sessionId,
      userTurnId,
      userId: input.userId,
      expectedTurnId,
      inputConfig: { prompt: 'next' },
      timestamp: '2026-10-12T00:00:02Z',
    });
  };
  const finish = async () => {
    await run;
    await service.drainInboxExecutions();
    await service.repairTurnHistory(sessionId, doc);
  };
  const close = async () => {
    answer.resolve({ stopReason: 'cancelled' });
    await Promise.allSettled([run]);
    await f.close();
    await native.close();
  };
  return {
    ...f,
    backend,
    doc,
    repo: native.repo,
    sent,
    sessionId,
    answer,
    canceled: canceled.promise,
    steer,
    finish,
    close,
  };
}

// Inspect the operation through the production target reader, including the Steer chain.
function reconcileTarget(f: ReturnType<typeof nativeExecution>) {
  const { sessionId, inputId: userTurnId } = f.input;
  const operationId = 'inspect-' + nextOrdinal();
  f.add(operationId, 0, [], false);
  const options = {
    ...f.message,
    executionService: f.service,
    dispatchWatcher: f.watcher(),
    workspaceDocument: f.deps.workspaceDocument,
    logger: f.deps.logger,
    materializeTarget: async () => {
      throw Error('Unexpected replay');
    },
  };
  const ports = coordinatorSessionsLayer(
    options,
    f.store,
    f.bridge,
    () => true,
    () => {},
    new Set(),
    operationId
  );
  const layer = CoordinatorScope.layer(options).pipe(
    Layer.provide(ports),
    Layer.provide(operationRepositoryLayer(f.store))
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const { core } = yield* CoordinatorScope;
      return yield* core.reconcileItem(
        f.store.get(sessionId, operationId),
        {
          status: 'active',
          target: { sessionId, userTurnId },
          inputDurable: true,
        },
        0,
        () => false
      );
    }).pipe(Effect.provide(layer))
  );
}

// Copy only committed state. The replacement has no live prompt or in-memory output.
async function restartAt(
  f: Pick<
    Awaited<ReturnType<typeof steeredExecution>>,
    'sessionId' | 'backend' | 'doc' | 'storePath'
  >
) {
  const { sessionId } = f;
  await f.backend.flushLocalWrites();
  const meta = await f.doc.getMetaState();
  const storePath = join(nativeDirectory, 'cut-' + nextOrdinal() + '.db');
  const db = new Database(f.storePath, { readonly: true });
  try {
    await db.backup(storePath);
  } finally {
    db.close();
  }
  const reopened = await nativeFixture(sessionId);
  await reopened.repo.upsertDocMeta(getSessionRoomId(sessionId), {
    ...meta,
    cliType: 'builtin',
    agentType: 'codex',
  });
  const prompt = vi.fn(async () => ({ stopReason: 'end_turn' as const }));
  reopened.doc.getSessionBackend = () => reopened.backend;
  const second = nativeExecution({ ...reopened, storePath }, prompt);
  useRoostTurns(second, reopened.backend);
  second.deps.machineId = 'test-machine' as typeof second.deps.machineId;
  const w = second.watcher(true);
  return {
    ...second,
    sessionId,
    backend: reopened.backend,
    w,
    prompt,
    close: async () => {
      w.stop();
      await second.close();
      await reopened.close();
    },
  };
}

registerRoostNativeBackendSuite();
describe('Native turn recovery', () => {
  it.each([
    'startup',
    'before write',
    'before activation',
    'after write',
    'before cleanup',
    'RPC write',
  ] as const)(
    'continues an ordinary interrupted input once without replaying its text (%s)',
    async (cut) => {
      const f = await steeredExecution();
      try {
        const g = await restartAt(f);
        let next = g;
        try {
          if (cut === 'before cleanup') {
            await g.service.continueInterruptedTurn(f.sessionId, g.doc, f.input.inputId);
          } else if (cut !== 'startup') {
            const fault = Error('Lost ordinary restart');
            const append = g.backend.appendUserTurn.bind(g.backend);
            vi.spyOn(g.backend, 'appendUserTurn').mockImplementationOnce(async (entry) => {
              if (cut === 'before activation') await g.backend.appendHistoryTurn(entry);
              if (cut === 'after write') await append(entry);
              throw fault;
            });
            if (cut === 'RPC write') {
              const failure = vi.spyOn(g.deps, 'recordChatFailure');
              await g.service.continueSession(g.message, { dispatchSource: 'rpc' });
              expect(failure).not.toHaveBeenCalled();
            } else
              await expect(
                g.service.continueInterruptedTurn(f.sessionId, g.doc, f.input.inputId)
              ).rejects.toThrow(fault);
          }
          if (cut !== 'startup') next = await restartAt(g);
          await next.w.start();
          await next.w.enqueueSessionCheck(f.sessionId);
          await next.service.drainInboxExecutions();
          await next.w.enqueueSessionCheck(f.sessionId);
          if (next !== g) expect(g.prompt).not.toHaveBeenCalled();
          expect(next.prompt).toHaveBeenCalledExactlyOnceWith([{ type: 'text', text: 'continue' }]);
          expect(await next.backend.readTurn('human-input')).toMatchObject({
            turn: { status: 'canceled' },
          });
          expect(await next.backend.readTurn('assistant:human-input')).toMatchObject({
            turn: { finished: true },
          });
          expect(await next.backend.readTurn('lody-continue-human-input')).toMatchObject({
            turn: { status: 'handled', author: { kind: 'system' } },
          });
        } finally {
          if (next !== g) await next.close();
          await g.close();
        }
      } finally {
        await f.close();
      }
    }
  );

  it.each(['initial input', 'open failed', 'gate deadline', 'reopen before finish'] as const)(
    'retains the input link when ACP creates the reply (%s)',
    async (mode) => {
      const history = await coldHistoryHandlerFixture(0);
      const { handler, docs, close } = history;
      const initial = mode === 'initial input';
      const f = await steeredExecution({ history, rejectFirstOpen: initial });
      const { backend, sessionId } = f;
      const inputId = initial ? f.input.inputId : 'B';
      const blocked = createDeferred(),
        release = createDeferred();
      try {
        await handler['store'].get(sessionId).turnHistoryGate?.waitUntilOpen();
        if (mode === 'gate deadline') {
          const read = backend.history.readTurn.bind(backend.history);
          let delayed = false;
          vi.spyOn(backend.history, 'readTurn').mockImplementation(async (key) => {
            if (key === 'assistant:B' && !delayed) {
              delayed = true;
              blocked.resolve();
              await release.promise;
            }
            return read(key);
          });
        } else if (!initial) {
          vi.spyOn(backend, 'openAssistantTurn').mockRejectedValueOnce(Error('Open failed'));
        }
        if (!initial)
          expect(await f.steer('B', 'assistant:human-input')).toMatchObject({ applied: true });
        if (mode === 'gate deadline') {
          await blocked.promise;
          await handler['store'].get(sessionId).turnHistoryGate!['openGate']('timeout');
        }
        handler['enqueueACPUpdate'](sessionId, {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'answer B' },
          },
        });
        if (mode === 'reopen before finish') {
          const apply = backend.applyHistoryAction.bind(backend);
          vi.spyOn(backend, 'applyHistoryAction').mockImplementation(async (action) => {
            if (action.kind === 'finish-assistant' && action.turnId === 'assistant:B') {
              blocked.resolve();
              await release.promise;
            }
            return apply(action);
          });
        }
        f.answer.resolve({ stopReason: 'end_turn' });
        const finished = f.finish();
        if (mode === 'reopen before finish') {
          await Promise.race([
            blocked.promise,
            finished.then(() => {
              throw Error('Missed finish');
            }),
          ]);
          const g = await restartAt(f);
          try {
            await g.service.repairTurnHistory(sessionId, g.doc);
            expect(await reconcileTarget(g)).toMatchObject({
              status: 'succeeded',
              output: { text: 'answer B' },
            });
            expect((await g.doc.getMetaState())?.processingUserMsgId).toBeUndefined();
          } finally {
            await g.close();
            release.resolve();
          }
        }
        await finished;
        expect(await backend.readTurn('assistant:' + inputId)).toMatchObject({
          turn: { userTurnId: inputId, workEnd: 'final', items: [{ text: 'answer B' }] },
        });
        expect(await reconcileTarget(f)).toMatchObject({
          status: 'succeeded',
          output: { text: 'answer B' },
        });
      } finally {
        release.resolve();
        await handler['quiesceACPFlushForDeletion'](sessionId);
        await f.close();
        docs.delete(sessionId);
        await close();
      }
    }
  );

  it.each(
    ['Stop', 'new RPC', 'new RPC before submit', 'Stop before submit'].flatMap((intent) =>
      ['human-input', 'B'].map((source) => ({ intent, source }))
    )
  )(
    'rejects a continuation overtaken before execution ($intent, $source)',
    async ({ intent, source }) => {
      const f = await steeredExecution();
      const { sessionId, input } = f;
      const continuation = `lody-continue-${source}`;
      const writing = createDeferred(),
        release = createDeferred();
      try {
        if (source === 'B')
          expect(await f.steer('B', 'assistant:human-input')).toMatchObject({ applied: true });
        const g = await restartAt(f);
        const { w, bridge, backend, service } = g;
        try {
          if (intent.endsWith('before submit')) {
            const open = bridge.openExecution;
            vi.spyOn(bridge, 'openExecution').mockImplementation(async (...args) => {
              const owner = await open(...args);
              if (args[0].inputId !== continuation) return owner;
              writing.resolve();
              await release.promise;
              return owner;
            });
          } else {
            const accept = NodeLodyHistory.prototype.accept;
            vi.spyOn(NodeLodyHistory.prototype, 'accept').mockImplementation(async function (
              this: NodeLodyHistory,
              ...args
            ) {
              if (args[0].businessId === continuation) {
                writing.resolve();
                await release.promise;
              }
              return accept.apply(this, args);
            });
          }
          await w.start();
          await writing.promise;
          let stop;
          if (intent.startsWith('Stop')) {
            stop = g.stop(`assistant:${source}`, 'stop-before-primary');
            await vi.waitFor(() => expect(readInboxPause(g.storePath, input)).toBe(1), {
              timeout: 5000,
            });
          } else {
            expect(
              await w.offerRpcTurn({
                sessionId,
                userTurnId: 'newer',
                userId: input.userId,
                inputOrigin: 'human',
                inputConfig: { ...input.config, prompt: 'newer' },
                timestamp: '2026-10-12T00:01:00Z',
              })
            ).toBe('accepted');
          }
          release.resolve();
          if (stop) expect(await stop).toEqual({ success: true });
          else
            await backend.appendHistoryTurn({
              ...nativeUser('newer'),
              userId: input.userId,
              inputConfig: { ...input.config, prompt: 'newer' },
            });
          await w.enqueueSessionCheck(sessionId);
          await service.drainInboxExecutions();
          await w.enqueueSessionCheck(sessionId);
          expect(bridge.pendingTurns(sessionId)).toEqual([]);
          if (stop) expect(g.prompt).not.toHaveBeenCalled();
          else expect(g.prompt).toHaveBeenCalledExactlyOnceWith([{ type: 'text', text: 'newer' }]);
          expect(readInboxPause(g.storePath, input)).toBe(stop ? 1 : 0);
          expect(await backend.readTurn(continuation)).toMatchObject({
            turn: { status: 'canceled' },
          });
        } finally {
          release.resolve();
          await g.close();
        }
      } finally {
        await f.close();
      }
    }
  );

  it.each([
    'pair',
    'queue',
    'before write',
    'after write',
    'after write with Stop marker',
    'late B',
    'late B after Stop',
  ] as const)('preserves interrupted handoff intent across a second reopen (%s)', async (cut) => {
    const f = await steeredExecution();
    const { sessionId, input } = f;
    try {
      const late = cut.startsWith('late');
      const delivery = late
        ? f.service.steerSession({
            sessionId,
            userTurnId: 'B',
            expectedTurnId: 'assistant:human-input',
            userId: input.userId,
            inputConfig: { prompt: 'next' },
            timestamp: '2026-10-12T00:00:02Z',
          })
        : f.steer('B', 'assistant:human-input');
      expect(await delivery).toMatchObject({ applied: true });
      const g = await restartAt(f);
      try {
        const failed = Error('Unavailable once');
        const { backend } = g;
        if (cut === 'pair')
          vi.spyOn(backend.turnSettlement!, 'repair').mockRejectedValueOnce(failed);
        if (cut === 'queue') vi.spyOn(backend, 'getMessageQueue').mockRejectedValueOnce(failed);
        if (cut === 'before write' || cut.startsWith('after write')) {
          const save = backend.appendUserTurn.bind(backend);
          vi.spyOn(backend, 'appendUserTurn').mockImplementationOnce(async (entry) => {
            if (cut.startsWith('after write')) await save(entry);
            throw failed;
          });
        }
        const repair = g.service.repairTurnHistory(sessionId, g.doc);
        if (late) await repair;
        else await expect(repair).rejects.toThrow(failed);
        const next = await restartAt(g);
        try {
          const stopped = cut.includes('Stop');
          if (cut === 'after write with Stop marker')
            await next.requestStop('assistant:B', 'late-stop');
          else if (stopped)
            expect(await next.stop('assistant:B', 'late-stop')).toEqual({ success: true });
          if (late)
            await next.backend.appendHistoryTurn({
              ...nativeUser('B'),
              userId: input.userId,
              status: 'pending_apply',
              finished: true,
              inputConfig: input.config,
            });
          if (cut === 'after write with Stop marker') {
            // Hold cancellation before its SQLite transaction. Startup dispatch
            // runs independently and can already see the saved continuation.
            const entered = createDeferred(),
              release = createDeferred();
            const cancel = next.service.cancelSession.bind(next.service);
            vi.spyOn(next.service, 'cancelSession').mockImplementation(async (...args) => {
              entered.resolve();
              await release.promise;
              return cancel(...args);
            });
            const starting = next.w.start();
            try {
              await entered.promise;
              await next.w.enqueueSessionCheck(sessionId);
              await next.service.drainInboxExecutions();
              expect(next.prompt).not.toHaveBeenCalled();
            } finally {
              release.resolve();
              await starting;
            }
          } else await next.w.start();
          await next.w.enqueueSessionCheck(sessionId);
          await next.service.drainInboxExecutions();
          await next.w.enqueueSessionCheck(sessionId);
          expect(await next.backend.readTurn('B')).toMatchObject({
            turn: { status: 'canceled' },
          });
          if (stopped) {
            expect(next.prompt).not.toHaveBeenCalled();
            expect(readInboxPause(next.storePath, input)).toBe(1);
          } else
            expect(next.prompt).toHaveBeenCalledExactlyOnceWith([
              { type: 'text', text: 'continue' },
            ]);
          expect(next.bridge.pendingTurns(sessionId)).toEqual([]);
        } finally {
          await next.close();
        }
      } finally {
        await g.close();
      }
    } finally {
      await f.close();
    }
  });

  it.each(['empty', 'commit', 'lost-ack', 'rejected', 'unwritten', 'filtered'] as const)(
    'requires the last ACP batch before confirming a Roost answer (%s)',
    async (mode) => {
      const f = await steeredExecution();
      const { handler, docs, close } = await coldHistoryHandlerFixture(0);
      const { backend, sessionId } = f;
      const { inputId } = f.input;
      const gate = createDeferred();
      const writing = createDeferred();
      const chunk = (text: string) =>
        handler['enqueueACPUpdate'](sessionId, {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
        });
      try {
        docs.set(sessionId, f.doc);
        const id = handler['beginConversationTurn'](sessionId, inputId);
        if (mode !== 'empty') {
          chunk('prefix');
          await handler['flushACPUpdatesNow'](sessionId);
        }
        const apply = backend.applyAgentBatch.bind(backend);
        let attempts = 0;
        const hold = () => {
          writing.resolve();
          return gate.promise;
        };
        if (mode === 'commit') {
          const act = backend.applyHistoryAction.bind(backend);
          vi.spyOn(backend, 'applyHistoryAction').mockImplementation(async (action) => {
            if (action.kind === 'finish-assistant') await hold();
            return act(action);
          });
        }
        vi.spyOn(backend, 'applyAgentBatch').mockImplementation(async (...args) => {
          attempts++;
          if (mode !== 'commit' && mode !== 'lost-ack') await hold();
          if (mode === 'unwritten') throw Error('Last output unavailable');
          if (mode === 'rejected')
            throw new HistoryWriteError([{ path: ['text'], code: 'invalid_input' }]);
          if (mode === 'lost-ack' && attempts === 1) {
            await apply(...args);
            await hold();
            throw Error('Write committed, receipt lost');
          }
          return apply(...args);
        });
        f.deps.observePromptContentForTurn = handler.observePromptContentForTurn.bind(handler);
        f.deps.turnFinalization.finalizeACPState = (...args) =>
          handler['finalizeACPState'](...args);
        if (mode === 'filtered')
          handler['enqueueACPUpdate'](sessionId, {
            sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'bad-tool',
              title: 'Invalid content',
              content: [{ type: 'content', content: { type: 'text', text: 42 } }],
            },
          } as unknown as Parameters<(typeof handler)['enqueueACPUpdate']>[1]);
        chunk(mode === 'empty' ? 'suffix' : ' suffix');
        f.answer.resolve({ stopReason: 'end_turn' });
        const finished = f.finish();
        await Promise.race([
          writing.promise,
          finished.then(() => {
            throw Error('Missed write');
          }),
        ]);
        const decided = mode === 'commit';
        const saved = decided || mode === 'lost-ack' ? 'prefix suffix' : 'prefix';
        expect(f.bridge.pendingTurns(sessionId).map((d) => d.status)).toEqual(
          decided ? ['handled'] : []
        );
        const second = await restartAt(f);
        try {
          expect(await second.backend.readTurn(id)).toMatchObject({
            turn: { workEnd: 'pending', items: mode === 'empty' ? [] : [{ text: saved }] },
          });
          await second.service.repairTurnHistory(sessionId, second.doc);
          expect(await reconcileTarget(second)).toMatchObject(
            decided ? { status: 'succeeded', output: { text: saved } } : { status: 'active' }
          );
        } finally {
          await second.close();
        }
        gate.resolve();
        await finished;
        const missingSuffix = mode === 'unwritten' || mode === 'rejected';
        const failed = missingSuffix || mode === 'filtered';
        const text = mode === 'empty' ? 'suffix' : missingSuffix ? 'prefix' : 'prefix suffix';
        await f.expectSettled(id, failed ? 'failed' : 'handled');
        expect(await backend.readTurn(id)).toMatchObject({
          turn: { workEnd: 'final', items: [{ text }] },
        });
        expect(await reconcileTarget(f)).toMatchObject(
          failed ? { status: 'failed' } : { status: 'succeeded', output: { text } }
        );
      } finally {
        gate.resolve();
        await handler['quiesceACPFlushForDeletion'](sessionId);
        await f.close();
        docs.delete(sessionId);
        await close();
      }
    }
  );

  it.each(['resume', 'newer', 'stopped', 'repair first', 'during repair', 'stale Stop'] as const)(
    'recovers a published Steer at startup (%s)',
    async (action) => {
      const f = await steeredExecution();
      const { sessionId } = f;
      try {
        expect(await f.steer('B', 'assistant:human-input')).toMatchObject({ applied: true });
        const second = await restartAt(f);
        const { backend, doc, w } = second;
        try {
          if (action === 'newer') {
            await backend.appendHistoryTurn({
              ...nativeUser('newer'),
              userId: f.input.userId,
              inputConfig: f.input.config,
            });
            await second.deps.workspaceDocument.repo.upsertDocMeta(getSessionRoomId(sessionId), {
              latestUserMsgId: 'newer',
            });
          }
          const resume = action === 'resume' || action === 'stale Stop';
          if (action === 'stale Stop') await second.requestStop('assistant:old', 'stale-request');
          const stopped = !resume && action !== 'newer';
          const stop = () => second.requestStop('assistant:B', 'stop-before-resume');
          if (action === 'during repair') {
            const queue = backend.getMessageQueue.bind(backend);
            vi.spyOn(backend, 'getMessageQueue').mockImplementationOnce(async () => {
              await stop();
              return queue();
            });
          } else if (stopped) await stop();
          if (action === 'repair first' || action === 'during repair')
            await second.service.repairTurnHistory(sessionId, doc);
          if (action === 'during repair')
            expect((await doc.getMetaState())?.lastCanceledTurn).toBe(
              getSessionCancelRequestMarker('stop-before-resume')
            );
          await w.start();
          await vi.waitFor(
            async () => {
              const meta = await doc.getMetaState();
              if (stopped)
                expect(meta?.lastAppliedCancelRequest).toBe(
                  getSessionCancelRequestMarker('stop-before-resume')
                );
              else expect(second.prompt).toHaveBeenCalledOnce();
            },
            { timeout: 5000 }
          );
          await w.enqueueSessionCheck(sessionId);
          await second.service.drainInboxExecutions();
          expect(await backend.readTurn('B')).toMatchObject({ turn: { status: 'canceled' } });
          expect(await backend.readTurn('assistant:B')).toMatchObject({
            turn: { finished: true, workEnd: 'final' },
          });
          expect(await backend.getSteerOperationRecord('steer:B')).toMatchObject({
            phase: 'settled',
            delivery: 'applied',
            status: 'canceled',
          });
          expect((await doc.getMetaState())?.processingUserMsgId).toBeUndefined();
          expect((await doc.getMetaState())?.lastMissingHistoryUserMsgId).toBeUndefined();
          expect(second.bridge.pendingTurns(sessionId)).toEqual([]);
          expect(await reconcileTarget(second)).toMatchObject({ status: 'cancelled' });
          if (!resume) {
            expect(await backend.readTurn('lody-continue-B')).toEqual({ state: 'missing' });
            if (action === 'newer')
              expect(await backend.readTurn('newer')).toMatchObject({
                turn: { status: 'handled' },
              });
            else expect(second.prompt).not.toHaveBeenCalled();
            return;
          }
          expect(await backend.readTurn('lody-continue-B')).toMatchObject({
            turn: {
              author: { kind: 'system' },
              inputConfig: { prompt: 'continue' },
              status: 'handled',
            },
          });
          expect(second.prompt).toHaveBeenCalledOnce();
          expect(second.prompt).toHaveBeenCalledWith([{ type: 'text', text: 'continue' }]);
        } finally {
          await second.close();
        }
      } finally {
        await f.close();
      }
    }
  );

  it.each(['accepted', 'adopted', 'accepted after a handoff'] as const)(
    'retires a Steer interrupted after it was %s',
    async (cut) => {
      const f = await steeredExecution();
      const chained = cut === 'accepted after a handoff';
      const successor = chained ? 'C' : 'B';
      if (chained)
        expect(await f.steer('B', 'assistant:human-input')).toMatchObject({ applied: true });
      const entered = createDeferred(),
        release = createDeferred();
      const block = async () => {
        entered.resolve();
        await release.promise;
      };
      if (cut !== 'adopted') {
        const write = f.backend.setSteerOperationRecord.bind(f.backend);
        vi.spyOn(f.backend, 'setSteerOperationRecord').mockImplementation(async (key, entry) => {
          await write(key, entry);
          if (entry?.userTurnId === successor && entry.delivery === 'applied') await block();
        });
      } else {
        const finish = f.deps.turnFinalization.finalizeACPState;
        f.deps.turnFinalization.finalizeACPState = async (...args) => {
          if (args[3] === 'B') await block();
          return finish(...args);
        };
      }
      const steering = f.steer(successor, chained ? 'assistant:B' : 'assistant:human-input');
      try {
        await Promise.race([
          entered.promise,
          steering.then(() => {
            throw Error('Missed handoff');
          }),
        ]);
        const second = await restartAt(f);
        const { backend, doc, service } = second;
        try {
          expect(await backend.getSteerOperationRecord('steer:' + successor)).toMatchObject({
            phase: 'submitted',
            delivery: 'applied',
          });
          if (chained) await service.repairTurnHistory(f.sessionId, doc);
          await second.w.start();
          await vi.waitFor(
            async () => {
              expect(await backend.readTurn(successor)).toMatchObject({
                turn: { status: 'canceled' },
              });
              expect((await doc.getMetaState())?.processingUserMsgId).toBeUndefined();
            },
            { timeout: 5000 }
          );
          await service.drainInboxExecutions();
          expect(await backend.getSteerOperationRecord('steer:' + successor)).toMatchObject({
            phase: 'settled',
            delivery: 'applied',
            status: 'canceled',
          });
          expect(service.getPreferredInboxHumanInput(f.sessionId)).not.toBe(successor);
          if (cut !== 'accepted')
            expect(await reconcileTarget(second)).toMatchObject({ status: 'cancelled' });
        } finally {
          await second.close();
        }
      } finally {
        release.resolve();
        await steering;
        await f.close();
      }
    }
  );

  it('preserves the exact chain after reopening history without the delivery ledger', async () => {
    const f = await steeredExecution();
    const ids = [f.input.inputId, ...Array.from({ length: 17 }, (_, i) => 's' + i)];
    try {
      for (const [i, id] of ids.slice(1).entries()) {
        expect(await f.steer(id, 'assistant:' + ids[i])).toMatchObject({ applied: true });
      }
      f.answer.resolve({ stopReason: 'end_turn' });
      await f.finish();
      expect(await reconcileTarget(f)).toMatchObject({
        status: 'succeeded',
        assistantTurnId: 'assistant:s16',
      });
      const port = f.backend.turnSettlement!;
      const read = port.readOutput.bind(port);
      // A malformed cycle cannot produce a success or trigger a second read of s0.
      const seen = new Set<string>();
      vi.spyOn(port, 'readOutput').mockImplementation(async (id) => {
        if (seen.has(id)) throw Error('Visited twice: ' + id);
        seen.add(id);
        return (await read(id)).map((turn) =>
          turn.id === 'assistant:s16' ? { ...turn, workEnd: 'continued:s0' as const } : turn
        );
      });
      expect(await reconcileTarget(f)).toMatchObject({ status: 'active' });
      expect([...seen]).toEqual(ids);
      expect(f.bridge.pendingTurns(f.sessionId)).toEqual([]);
    } finally {
      await f.close();
    }
    const reopened = await nativeFixture(f.sessionId);
    try {
      const { backend } = reopened;
      await backend.initialize({ skipAutoRead: true });
      expect(await backend.getSteerOperationRecord('steer:s0')).toBeUndefined();
      for (const [i, input] of ids.entries()) {
        const end = ids[i + 1] ? 'continued:' + ids[i + 1] : 'final';
        const turnId = `assistant:${input}`;
        await backend.applyHistoryAction({
          kind: 'finish-assistant',
          turnId,
          endedAt: 999,
          workEnd: 'final',
        });
        expect(await backend.readTurn(turnId)).toMatchObject({
          turn: { finished: true, userTurnId: input, workEnd: end, endedAt: 42 },
        });
      }
    } finally {
      await reopened.close();
    }
  });

  it.each(['saved', 'failed'] as const)(
    'keeps a post-Stop RPC retryable before primary arrival (activation %s)',
    async (activation) => {
      const n = await nativeFixture();
      const { backend, doc, repo } = n;
      const prompt = vi.fn(async () => ({ stopReason: 'end_turn' as const }));
      const f = nativeExecution(n, prompt);
      const { input, store, service } = f;
      const { sessionId } = input;
      doc.getSessionBackend = () => backend;
      const w = f.watcher(true);
      try {
        await f.appendUser();
        await f.appendReply('old');
        await f.running(input.inputId);
        await f.accept();
        expect(store.inbox.begin(input, 'old')).toBe(true);
        f.bind('old');
        const boundary = backend.turnSettlement!.boundary!;
        expect(
          store.inbox.pause(input, 'old', { ids: doc.stopInputIds(), boundary }, 'stop', 'owner')
        ).toBe(true);
        store.inbox.release({ ...input, executionId: 'old', outcome: 'failed' });
        const acknowledge = f.bridge.acknowledgeTurn.bind(f.bridge);
        const ack = vi.spyOn(f.bridge, 'acknowledgeTurn').mockImplementation((d) => {
          if (activation === 'saved' && d.inputId === input.inputId)
            throw Error('Old receipt busy');
          acknowledge(d);
        });
        expect(await service.repairTurnHistory(sessionId, doc)).toBe(
          activation === 'saved' ? 'retry' : 'repaired'
        );
        await repo.upsertDocMeta(getSessionRoomId(sessionId), {
          latestUserMsgId: undefined,
          cliType: 'builtin',
          agentType: 'codex',
          userId: input.userId,
        });
        f.deps.machineId = 'test-machine' as typeof f.deps.machineId;
        useRoostTurns(f, backend);
        await w.start();
        const entry = { ...nativeUser('fresh'), userId: input.userId, inputConfig: input.config };
        const onAccepted = vi.fn();
        const offer = vi.spyOn(w, 'offerRpcTurn');
        const send = () =>
          dispatchUserTurn(
            {
              repo,
              writer:
                activation === 'saved'
                  ? repo
                  : {
                      upsertDocMeta: async () => {
                        throw Error('Activation failed');
                      },
                    },
              requestSessionDispatchTurn: async (
                _machine: typeof f.deps.machineId,
                params: Parameters<typeof w.offerRpcTurn>[0]
              ) => {
                const disposition = await w.offerRpcTurn({ ...params, inputOrigin: 'human' });
                return { accepted: disposition === 'accepted', disposition };
              },
            } as unknown as SessionSendRuntime,
            sessionId,
            entry.id,
            {
              entry,
              inputConfig: input.config,
              machineId: f.deps.machineId,
              receiptPersisted: true,
              waitForUploadAck: async () => true,
              onAccepted,
            }
          );
        if (activation === 'saved') await send();
        else await expect(send()).rejects.toThrow('Activation failed');
        expect(await offer.mock.results[0]?.value).toBe('error');
        expect(onAccepted).not.toHaveBeenCalled();
        expect(await w.offerRpcTurn({ ...offer.mock.calls[0]![0], inputOrigin: 'agent' })).toBe(
          'error'
        );
        expect(w.hasPendingDispatch(sessionId)).toBe(false);
        expect(service.isInboxInputCanceled(sessionId, entry.id)).toBe(false);
        if (activation === 'saved')
          await vi.waitFor(() => expect(w['watchedSessions'].has(sessionId)).toBe(true));
        await backend.appendHistoryTurn(entry);
        if (activation === 'failed') {
          const port = backend.turnSettlement!;
          const classify = port.membershipAt.bind(port);
          for (const inputOrigin of ['human', 'agent'] as const) {
            vi.spyOn(port, 'membershipAt').mockImplementationOnce(async (...args) => {
              const observed = await classify(...args);
              expect(observed).toBe('later');
              expect(
                store.inbox.pause(
                  input,
                  'old',
                  { ids: [], boundary },
                  'raced-' + inputOrigin,
                  'owner'
                )
              ).toBe(true);
              return observed;
            });
            expect(await w.offerRpcTurn({ ...offer.mock.calls[0]![0], inputOrigin })).toBe('error');
            expect(w.hasPendingDispatch(sessionId)).toBe(false);
          }
          await send();
          expect(onAccepted).toHaveBeenCalledOnce();
        }
        await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce(), { timeout: 5000 });
        await service.drainInboxExecutions();
        expect(await backend.readTurn(entry.id)).toMatchObject({ turn: { status: 'handled' } });
        if (activation === 'saved') {
          expect(f.bridge.pendingTurns(sessionId)).toMatchObject([{ inputId: input.inputId }]);
          ack.mockRestore();
          await service.repairTurnHistory(sessionId, doc);
          expect(f.bridge.pendingTurns(sessionId)).toEqual([]);
        }
      } finally {
        w.stop();
        await f.close();
        await n.close();
      }
    }
  );
});

describe('Production Roost dispatch projection', () => {
  it.each(['match', 'successor'] as const)(
    'corrects a late primary conflict after retiring the claim (%s)',
    async (owner) => {
      const native = await nativeFixture();
      const { doc, backend, repo } = native;
      const f = nativeExecution(native);
      const { input } = f;
      const { sessionId, inputId } = input;
      const executionId = 'reply';
      try {
        await f.appendReply(executionId);
        await f.running(inputId);
        f.store.inbox.accept(input);
        expect(f.store.inbox.begin(input, executionId)).toBe(true);
        const decision = f.bridge.decideTurn({
          ...f.bind(executionId),
          status: 'failed',
          endedAt: 43,
        });
        const notice = buildChatFailureNotice(
          'acp_unknown_error',
          'provisional failure',
          undefined,
          undefined,
          decision
        );
        await backend.turnSettlement!.ensureFailureNotice(decision, notice);
        expect((await backend.readTurn(notice.id)).state).toBe('missing');
        f.store.inbox.release({ ...input, executionId, outcome: 'failed' });
        await f.service.repairTurnHistory(sessionId, doc);
        expect(f.bridge.pendingTurns(sessionId)).toEqual([decision]);
        expect((await doc.getMetaState())?.processingUserMsgId).toBeUndefined();
        if (owner === 'successor')
          await repo.upsertDocMeta(getSessionRoomId(sessionId), {
            lastFailedUserMsgId: 'D',
            lastHandledUserMsgId: 'D',
            processingUserMsgId: 'E',
            status: SessionStatusFactory.running(),
          });
        await backend.appendHistoryTurn({
          ...nativeUser(inputId),
          status: 'canceled',
          cancellationReason: 'user_stop',
        });
        await f.service.repairTurnHistory(sessionId, doc);
        await f.expectSettled(executionId, 'canceled', 43);
        expect((await backend.readTurn(notice.id)).state).toBe('missing');
        const meta = await doc.getMetaState();
        if (owner === 'successor')
          expect(meta).toMatchObject({
            lastFailedUserMsgId: 'D',
            lastHandledUserMsgId: 'D',
            processingUserMsgId: 'E',
            status: { type: 'running' },
          });
        else expect(meta && hasUnseenFailedLatestTurn(meta)).toBe(false);
      } finally {
        await f.close();
        await native.close();
      }
    }
  );

  it.each(['lost', 'superseded'] as const)(
    'repairs a %s metadata handoff only while this execution owns the claim',
    async (mode) => {
      const f = await steeredExecution();
      const { repo, doc, sessionId } = f;
      const upsert = repo.upsertDocMeta.bind(repo);
      let lost = false;
      try {
        vi.spyOn(repo, 'upsertDocMeta').mockImplementation(async (id, patch, ...args) => {
          if (patch.processingUserMsgId === 'B') {
            lost = true;
            throw new Error('metadata handoff failed after commit');
          }
          return upsert(id, patch, ...args);
        });
        expect(await f.steer('B', 'assistant:human-input')).toMatchObject({ applied: true });
        expect(lost).toBe(true);
        expect((await doc.getMetaState())?.processingUserMsgId).toBe(f.input.inputId);
        expect(await f.steer('C', 'assistant:B')).toMatchObject({ applied: true });
        if (mode === 'superseded')
          await upsert(getSessionRoomId(sessionId), {
            processingUserMsgId: 'D',
            lastHandledUserMsgId: 'other',
            status: SessionStatusFactory.running(),
          });
        f.answer.reject(Object.assign(Error('C failed'), { code: -32602 }));
        await f.finish();
        expect(f.bridge.pendingTurns(sessionId)).toEqual([]);
        const meta = await doc.getMetaState();
        if (mode === 'superseded') {
          expect(meta).toMatchObject({
            processingUserMsgId: 'D',
            lastHandledUserMsgId: 'other',
            status: { type: 'running' },
          });
        } else {
          expect(meta).toMatchObject({
            lastHandledUserMsgId: 'C',
            lastFailedUserMsgId: 'C',
            status: { type: 'idle' },
          });
          expect(meta?.processingUserMsgId).toBeUndefined();
        }
      } finally {
        await f.close();
      }
    }
  );

  it('retains the repair if an acknowledged metadata write did not retire the claim', async () => {
    const native = await nativeFixture();
    const f = nativeExecution(native);
    const { doc, repo } = native;
    const {
      input: { sessionId, inputId },
    } = f;
    const id = 'assistant:pending';
    try {
      await f.appendUser();
      await f.appendReply(id);
      await f.running(inputId);
      await f.accept();
      expect(f.store.inbox.begin(f.input, id)).toBe(true);
      const decision = f.bridge.decideTurn({ ...f.bind(id), status: 'failed', endedAt: 71 });
      f.store.inbox.release({ ...f.input, executionId: id, outcome: 'failed' });
      const upsert = repo.upsertDocMeta.bind(repo);
      const drop = vi
        .spyOn(repo, 'upsertDocMeta')
        .mockImplementation(async (room, patch, ...args) => {
          if (!('lastHandledUserMsgId' in patch)) return upsert(room, patch, ...args);
        });
      expect(await f.service.repairTurnHistory(sessionId, doc)).toBe('retry');
      expect(f.bridge.pendingTurns(sessionId)).toEqual([decision]);
      expect((await doc.getMetaState())?.processingUserMsgId).toBe(inputId);
      drop.mockRestore();
      await f.service.repairTurnHistory(sessionId, doc);
      await f.expectSettled(id, 'failed', 71);
      expect((await doc.getMetaState())?.processingUserMsgId).toBeUndefined();
    } finally {
      await f.close();
      await native.close();
    }
  });

  it('cannot infer completion from an applied ACK before ownership was transferred', async () => {
    const native = await nativeFixture();
    const f = nativeExecution(native);
    const { sessionId, inputId } = f.input;
    try {
      await native.backend.openAssistantTurn({
        turnId: 'assistant:previous',
        userTurnId: 'previous',
        timestamp: '2026-10-12T00:00:00Z',
      });
      await native.backend.appendHistoryTurn({ ...nativeUser(inputId), status: 'pending_apply' });
      await native.repo.upsertDocMeta(getSessionRoomId(sessionId), appliedSteer(inputId));
      await f.service.reconcileSteerHistory(sessionId, native.doc);
      expect(await native.backend.readTurn(inputId)).toMatchObject({
        turn: { status: 'pending_apply' },
      });
      expect(await native.backend.getSteerOperationRecord(`steer:${inputId}`)).toMatchObject({
        delivery: 'applied',
        phase: 'submitted',
      });
      expect(f.service.getPreferredInboxHumanInput(sessionId)).toBeUndefined();
    } finally {
      await f.close();
      await native.close();
    }
  });

  it.each(['SQLite writer conflict', 'delivery projection failure'] as const)(
    'aborts an accepted Steer before the handoff on %s without replaying it',
    async (fault) => {
      const f = await steeredExecution();
      const { inbox } = f.store;
      const adopt = inbox.adoptExecution.bind(inbox);
      const writer = new Database(f.storePath);
      const provider = new AbortController();
      Object.assign(f.client, { cancel: async () => provider.abort() });
      try {
        inbox['db'].pragma('busy_timeout=0');
        if (fault === 'delivery projection failure') {
          const save = f.backend.setSteerOperationRecord.bind(f.backend);
          let failed = false;
          vi.spyOn(f.backend, 'setSteerOperationRecord').mockImplementation((id, op) => {
            if (!failed && op?.delivery === 'applied') {
              failed = true;
              throw Error('failed to record a confirmed application');
            }
            return save(id, op);
          });
        } else
          vi.spyOn(inbox, 'adoptExecution').mockImplementationOnce((...args) => {
            writer.exec('BEGIN IMMEDIATE');
            try {
              return adopt(...args);
            } finally {
              writer.exec('ROLLBACK');
            }
          });
        expect(await f.steer('B', 'assistant:human-input')).toMatchObject({
          applied: false,
          disposition: 'error',
        });
        expect(provider.signal.aborted).toBe(true);
        f.answer.resolve({ stopReason: 'cancelled' });
        await f.finish();
        await f.service.reconcileSteerHistory(f.sessionId, f.doc);
        expect(f.sent).toEqual(['prompt', 'steer']);
        const meta = await f.doc.getMetaState();
        expect(meta?.steerOperationLedger?.['steer:B']).toMatchObject({
          delivery: 'applied',
          phase: 'settled',
        });
        expect(meta?.steerTurnStatuses?.B).toBeUndefined();
        expect(meta?.processingUserMsgId).toBeUndefined();
        expect((await f.backend.readTurn('assistant:B')).state).toBe('missing');
        expect(await f.backend.readTurn('assistant:human-input')).toMatchObject({
          turn: { finished: true, workEnd: 'final' },
        });
        expect(f.bridge.pendingTurns(f.sessionId)).toEqual([]);
        expect(inbox.activeExecution(f.input.workspaceId, f.sessionId)).toBeUndefined();
      } finally {
        writer.close();
        await f.close();
      }
    }
  );

  it('ignores a stale Stop after the next reply is visible', async () => {
    const f = await steeredExecution();
    try {
      expect(await f.steer('B', 'assistant:human-input')).toMatchObject({ applied: true });
      expect(await f.steer('C', 'assistant:B')).toMatchObject({ applied: true });
      const watcher = f.watcher();
      try {
        await watcher.start();
        const marker = await f.requestStop('assistant:B', 'stale-stop');
        await watcher['enqueueControlCheck'](f.sessionId, 'cancel', watcher['lifecycleGeneration']);
        expect((await f.doc.getMetaState())?.lastAppliedCancelRequest).not.toBe(marker);
        expect(readInboxPause(f.storePath, f.input)).toBe(0);
      } finally {
        watcher.stop();
      }
      f.answer.resolve({ stopReason: 'end_turn' });
      await f.finish();
      expect(await f.backend.readTurn('C')).toMatchObject({ turn: { status: 'handled' } });
    } finally {
      await f.close();
    }
  });

  it.each(['retained', 'evicted'] as const)(
    'never requeues or resubmits a settled middle input with a %s ledger record',
    async (mode) => {
      const f = await steeredExecution();
      try {
        expect(await f.steer('B', 'assistant:human-input')).toMatchObject({ applied: true });
        expect(await f.steer('C', 'assistant:B')).toMatchObject({ applied: true });
        const duplicate = (expectedTurnId: string) =>
          f.service.steerSession({
            sessionId: f.sessionId,
            expectedTurnId,
            userTurnId: 'B',
            userId: f.input.userId,
            inputConfig: { prompt: 'next' },
            timestamp: '2026-10-12T00:00:02Z',
          });
        // A stale offer cannot turn the earlier delivery back into pending work.
        await duplicate('assistant:human-input');
        expect((await f.backend.getSteerOperationRecord('steer:B'))?.status).not.toBe('pending');
        if (mode === 'evicted') {
          await f.backend.setSteerOperationRecord('steer:B', undefined);
          expect(await duplicate('assistant:C')).toMatchObject({
            applied: false,
            disposition: 'stale-turn',
          });
        }
        expect(f.sent).toEqual(['prompt', 'steer', 'steer']);
        f.answer.resolve({ stopReason: 'end_turn' });
        await f.finish();
        await duplicate('assistant:human-input');
        const record = await f.backend.getSteerOperationRecord('steer:B');
        if (mode === 'retained')
          expect(record).toMatchObject({
            delivery: 'applied',
            phase: 'settled',
            status: 'handled',
          });
        else expect(record).toBeUndefined();
        expect(await f.backend.readTurn('B')).toMatchObject({ turn: { status: 'handled' } });
        expect((await f.doc.getMetaState())?.steerTurnStatuses?.B).toBeUndefined();
        expect(f.service.getPreferredInboxHumanInput(f.sessionId)).toBeUndefined();
      } finally {
        await f.close();
      }
    }
  );

  it.each(['pause', 'interrupt'] as const)(
    'stops the visible reply during a second Steer while both broken indexes are rebuilding (%s)',
    async (policy) => {
      const f = await steeredExecution();
      const { sessionId, service, backend, doc } = f;
      const watcher = f.watcher();
      const sealing = createDeferred(),
        resume = createDeferred();
      let release: (() => Promise<void>) | undefined;
      let transfer: ReturnType<typeof f.steer> | undefined;
      try {
        expect(await f.steer('B', 'assistant:human-input')).toMatchObject({ applied: true });
        const finalize = f.deps.turnFinalization.finalizeACPState;
        f.deps.turnFinalization.finalizeACPState = async (...args) => {
          if (args[1] === 'assistant:B') {
            sealing.resolve();
            await resume.promise;
          }
          return finalize(...args);
        };
        transfer = f.steer('C', 'assistant:B');
        await Promise.race([
          sealing.promise,
          transfer.then(() => {
            throw Error('Expected an open handoff');
          }),
        ]);
        expect(service.getExecutionSnapshot(sessionId).activeTurnId).toBe('assistant:B');
        release = await holdProjections(backend);
        if (policy === 'pause') {
          const marker = await f.requestStop('assistant:B', 'visible-stop');
          await watcher.start();
          await watcher['enqueueControlCheck'](sessionId, 'cancel', watcher['lifecycleGeneration']);
          expect(readInboxPause(f.storePath, f.input)).toBe(1);
          expect((await doc.getMetaState())?.lastAppliedCancelRequest).toBe(marker);
          resume.resolve();
          await transfer;
          await f.canceled;
        } else {
          const provider = new AbortController();
          f.client.cancel = async () => provider.abort();
          const cancel = f.bridge.cancelExecution.bind(f.bridge);
          vi.spyOn(f.bridge, 'cancelExecution').mockImplementationOnce(async (...args) => {
            const accepted = await cancel(...args);
            // Publish C after SQLite accepted the interrupt, before the caller
            // receives the receipt. Only the original execution may be signaled.
            resume.resolve();
            await transfer;
            return accepted;
          });
          const result = await service.cancelSession({
            type: 'session/cancel',
            sessionId,
            turnId: 'assistant:B',
            workspaceId: f.input.workspaceId,
            machineId: f.message.machineId,
            cancelId: 'visible-interrupt',
            pauseInbox: false,
          });
          expect(result).toEqual({ success: true });
          expect(readInboxPause(f.storePath, f.input)).toBe(0);
          expect(f.bridge.pendingTurns(sessionId).at(-1)).toMatchObject({
            inputId: 'C',
            status: 'canceled',
          });
          expect(provider.signal.aborted).toBe(true);
        }
        f.answer.resolve({ stopReason: 'cancelled' });
        await f.finish();
        expect(await backend.readTurn('C')).toMatchObject({
          turn: {
            status: 'canceled',
            ...(policy === 'pause' ? { cancellationReason: 'user_stop' } : {}),
          },
        });
        expect(await backend.readTurn('assistant:C')).toMatchObject({ turn: { finished: true } });
        expect(f.store.inbox.activeExecution(f.input.workspaceId, sessionId)).toBeUndefined();
        expect((await doc.getMetaState())?.status?.type).toBe('idle');
        expect(f.bridge.pendingTurns(sessionId)).toEqual([]);
      } finally {
        watcher.stop();
        resume.resolve();
        await release?.();
        await transfer;
        await f.close();
      }
    }
  );

  it.each(['host shutdown', 'Stop write contention'] as const)(
    'keeps a committed successor when %s interrupts predecessor finalization',
    async (fault) => {
      const f = await steeredExecution();
      const { sessionId, service, backend } = f;
      const predecessor = 'assistant:human-input';
      const sealing = createDeferred(),
        interrupted = createDeferred(),
        resume = createDeferred();
      const writer = new Database(f.storePath);
      let transfer: ReturnType<typeof f.steer> | undefined;
      let release: (() => Promise<void>) | undefined;
      try {
        // Observe the prompt fiber entering its release path, without
        // waiting for the ACP prompt or allowing the transfer to finish.
        const handle = service['turnControl'].get(sessionId)!;
        const setPhase = handle.setPhase;
        vi.spyOn(handle, 'setPhase').mockImplementation((phase) =>
          setPhase(phase).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (phase === 'preparing') interrupted.resolve();
              })
            )
          )
        );
        f.deps.turnFinalization.finalizeACPState = async (_sid, turnId, _reason, continuedBy) => {
          if (!turnId) return;
          if (continuedBy === 'B') {
            sealing.resolve();
            await resume.promise;
            throw new Error('Predecessor finish interrupted before persistence');
          }
          // A targeted cleanup closes the work on its captured reply.
          await backend.applyHistoryAction({
            kind: 'finish-assistant',
            turnId,
            endedAt: 42,
            workEnd: 'final',
          });
        };
        transfer = f.steer('B', predecessor);
        await Promise.race([
          sealing.promise,
          transfer.then(() => {
            throw Error('Expected an open handoff');
          }),
        ]);
        expect(f.bridge.pendingTurns(sessionId)[0]).toMatchObject({ continuedBy: 'B' });
        release = await holdProjections(backend);
        const stop = (turnId: string) =>
          service.cancelSession({
            type: 'session/cancel',
            sessionId,
            turnId,
            workspaceId: f.input.workspaceId,
            machineId: f.message.machineId,
            cancelId: `stop:${turnId}`,
          });
        if (fault === 'host shutdown') service.quiesceInboxExecutions();
        else {
          const pause = f.store.inbox.pause.bind(f.store.inbox);
          vi.spyOn(f.store.inbox, 'pause').mockImplementationOnce((...args) => {
            writer.exec('BEGIN IMMEDIATE');
            try {
              return pause(...args);
            } finally {
              writer.exec('ROLLBACK');
            }
          });
          expect((await stop(predecessor)).success).toBe(false);
        }
        await f.canceled;
        await interrupted.promise;
        f.answer.resolve({ stopReason: 'cancelled' });
        resume.resolve();
        await transfer;
        await f.finish();
        // A process exit leaves the submitted input uncertain until an
        // explicit Stop on the released successor resolves that interruption.
        if (fault === 'host shutdown')
          await expect(stop('assistant:B')).resolves.toEqual({ success: true });
        expect(await backend.readTurn(predecessor)).toMatchObject({
          turn: { finished: true, workEnd: 'continued:B' },
        });
        expect(await backend.readTurn(f.input.inputId)).toMatchObject({
          turn: { status: 'handled' },
        });
        expect(await backend.readTurn('B')).toMatchObject({ turn: { status: 'canceled' } });
        expect(await backend.readTurn('assistant:B')).toMatchObject({
          turn: { finished: true, workEnd: 'final' },
        });
        const saved = await f.doc.getMetaState();
        expect(saved?.processingUserMsgId).toBeUndefined();
        expect(saved?.status?.type).toBe('idle');
        expect(f.store.inbox.activeExecution(f.input.workspaceId, sessionId)).toBeUndefined();
        expect(f.bridge.pendingTurns(sessionId)).toEqual([]);
        expect(f.sent).toEqual(['prompt', 'steer']);
      } finally {
        writer.close();
        resume.resolve();
        await release?.();
        await transfer;
        await f.close();
      }
    }
  );

  it('retains confirmed Steer delivery after its shared prompt disconnects', async () => {
    const f = await steeredExecution();
    const { backend, doc, sessionId } = f;
    let release: (() => Promise<void>) | undefined;
    try {
      await backend.applyHistoryAction({
        kind: 'assistant-items',
        turnId: 'assistant:human-input',
        mode: 'append',
        items: [{ type: 'text', text: 'partial progress' }],
      });
      expect(await f.steer('B', 'assistant:human-input')).toMatchObject({ applied: true });
      const ledger = async () => (await doc.getMetaState())?.steerOperationLedger?.['steer:B'];
      expect((await ledger())?.delivery).toBe('applied');
      // A generic teardown has closed output but has not resolved how the work ended.
      expect(await backend.readTurn('assistant:human-input')).toMatchObject({
        turn: { finished: true, workEnd: 'pending', endedAt: 42 },
      });
      release = await holdProjections(backend);
      f.answer.reject(Error('transport closed before the original completion'));
      await f.finish();
      expect(f.sent).toEqual(['prompt', 'steer']);
      expect(await backend.readTurn('B')).toMatchObject({ turn: { status: 'delivery_unknown' } });
      expect(await backend.readTurn('assistant:human-input')).toMatchObject({
        turn: { finished: true, workEnd: 'continued:B', endedAt: 42 },
      });
      expect(await backend.readTurn('assistant:B')).toMatchObject({
        turn: { finished: true, workEnd: 'final' },
      });
      await backend.applyHistoryAction({
        kind: 'finish-assistant',
        turnId: 'assistant:human-input',
        endedAt: 91,
        workEnd: 'final',
      });
      expect(await backend.readTurn('assistant:human-input')).toMatchObject({
        turn: { workEnd: 'continued:B', endedAt: 42 },
      });
      expect(await ledger()).toMatchObject({
        delivery: 'applied',
        phase: 'settled',
        status: 'delivery_unknown',
      });
      expect(f.bridge.pendingTurns(sessionId)).toEqual([]);
    } finally {
      await release?.();
      await f.close();
    }
  });

  it.each([
    'handoff',
    'decision',
    'pair',
    'retirement',
    'ledger',
    'projection',
    'notice',
    'ack',
  ] as const)(
    'resumes a transferred turn after interruption at %s while both indexes stay blocked',
    async (cut) => {
      const original = await nativeFixture();
      const { backend, doc, repo } = original;
      doc.getSessionBackend = () => backend;
      const first = nativeExecution(original);
      const { input, store, bridge } = first;
      const { sessionId, inputId } = input;
      const next = { ...input, inputId: 'B' };
      const executionId = 'assistant:previous';
      const reply = 'assistant:B';
      const timestamp = '2026-10-12T00:00:00Z';
      const room = getSessionRoomId(sessionId);
      let second: ReturnType<typeof nativeExecution> | undefined;
      let resume: (() => Promise<void>) | undefined;
      try {
        await first.appendUser();
        await backend.openAssistantTurn({ turnId: executionId, userTurnId: inputId, timestamp });
        await backend.appendHistoryTurn({ ...nativeUser('B'), status: 'pending_apply' });
        await first.running(inputId);
        await repo.upsertDocMeta(room, appliedSteer('B'));
        await first.accept();
        expect(store.inbox.begin(input, executionId)).toBe(true);
        const binding = { ...first.bind(executionId), inputId: 'B', assistantId: reply };
        expect(store.inbox.adoptExecution(input, next, executionId, 'owner', binding)).toBe(true);
        if (cut !== 'handoff') {
          await backend.openAssistantTurn({ turnId: reply, userTurnId: 'B', timestamp });
          bridge.decideTurn({ ...binding, status: 'failed', endedAt: 75 });
          store.inbox.release({ ...next, executionId, outcome: 'failed' });
        }
        if (cut !== 'handoff' && cut !== 'decision') {
          // Lose the reply to a successful durable write. A new owner has
          // only the committed SQLite, primary and Session metadata state.
          const port = backend.turnSettlement!;
          const lost = new Error('interrupted after ' + cut);
          const loseReceipt =
            <Args extends unknown[]>(save: (...args: Args) => Promise<unknown>) =>
            async (...args: Args): Promise<never> => {
              await save(...args);
              throw lost;
            };
          if (cut === 'pair') {
            const repair = port.repair.bind(port);
            vi.spyOn(port, 'repair').mockImplementation(async (decision) => {
              const result = await repair(decision);
              if (decision.inputId === 'B') throw lost;
              return result;
            });
          } else if (cut === 'retirement') {
            const save = repo.upsertDocMeta.bind(repo);
            vi.spyOn(repo, 'upsertDocMeta').mockImplementationOnce(loseReceipt(save));
          } else if (cut === 'ledger') {
            const save = backend.setSteerOperationRecord.bind(backend);
            vi.spyOn(backend, 'setSteerOperationRecord').mockImplementationOnce(loseReceipt(save));
          } else if (cut === 'projection') {
            const save = backend.replaceSteerTurnStatuses.bind(backend);
            vi.spyOn(backend, 'replaceSteerTurnStatuses').mockImplementationOnce(loseReceipt(save));
          } else if (cut === 'notice') {
            const save = port.ensureFailureNotice.bind(port);
            vi.spyOn(port, 'ensureFailureNotice').mockImplementationOnce(loseReceipt(save));
          } else {
            const ack = bridge.acknowledgeTurn.bind(bridge);
            vi.spyOn(bridge, 'acknowledgeTurn').mockImplementation((decision) => {
              ack(decision);
              if (decision.inputId === 'B') throw lost;
            });
          }
          const repair = first.service.repairTurnHistory(sessionId, doc);
          if (cut === 'pair' || cut === 'retirement') await expect(repair).rejects.toThrow(lost);
          else await expect(repair).resolves.toBe('retry');
        }
        const meta = await doc.getMetaState();
        if (!meta) throw Error('Missing persisted metadata');
        // The test repository stores Session metadata in memory, separately
        // from the two actual on-disk databases. Rehydrate its last snapshot.
        await original.close();
        const reopened = await nativeFixture(sessionId);
        await reopened.repo.upsertDocMeta(room, meta);
        second = nativeExecution({ ...reopened, storePath: first.storePath });
        const history = reopened.backend;
        if (cut === 'handoff')
          await history.openAssistantTurn({ turnId: reply, userTurnId: 'B', timestamp });
        resume = await holdProjections(history);
        if (cut === 'handoff')
          await expect(second.stop(reply, 'after-crash')).resolves.toEqual({ success: true });
        await second.service.repairTurnHistory(sessionId, reopened.doc);
        const expected = cut === 'handoff' ? 'canceled' : 'failed';
        expect(await history.readTurn(executionId)).toMatchObject({
          turn: { finished: true, workEnd: 'continued:B' },
        });
        expect(await history.readTurn(reply)).toMatchObject({
          turn: { finished: true, workEnd: 'final' },
        });
        expect(await history.readTurn('B')).toMatchObject({ turn: { status: expected } });
        const saved = await reopened.doc.getMetaState();
        expect(saved?.processingUserMsgId).toBeUndefined();
        expect(saved?.status?.type).toBe('idle');
        expect(saved?.lastHandledUserMsgId).toBe('B');
        expect(saved?.lastFailedUserMsgId).toBe(expected === 'failed' ? 'B' : undefined);
        expect(saved?.steerOperationLedger?.['steer:B']).toMatchObject({
          phase: 'settled',
          delivery: 'applied',
          status: expected,
        });
        expect(saved?.steerTurnStatuses?.B).toBeUndefined();
        expect(second.bridge.pendingTurns(sessionId)).toEqual([]);
        expect(second.store.inbox.activeExecution(input.workspaceId, sessionId)).toBeUndefined();
        expect(second.store.inbox.begin(next, 'again')).toBe(false);
        expect(await second.service.repairTurnHistory(sessionId, reopened.doc)).toBe('unchanged');
        expect(await history.readHistoryCount()).toBe(expected === 'failed' ? 5 : 4);
      } finally {
        await resume?.();
        await second?.close();
        await first.close();
        await original.close();
      }
    }
  );

  it('recovers an interrupted legacy Stop without another cancellation request', async () => {
    const original = await nativeFixture();
    const first = nativeExecution(original);
    const { input } = first;
    const { sessionId, inputId } = input;
    const reply = 'legacy-reply';
    let second: ReturnType<typeof nativeExecution> | undefined;
    try {
      await first.appendUser();
      await first.appendReply(reply);
      await first.running(inputId);
      await first.accept();
      expect(first.store.inbox.begin(input, reply)).toBe(true);
      first.store.inbox.release({ ...input, executionId: reply, outcome: 'failed' });
      const write = original.repo.upsertDocMeta.bind(original.repo);
      vi.spyOn(original.repo, 'upsertDocMeta').mockImplementation(async (room, patch, ...args) => {
        if ('lastHandledUserMsgId' in patch) throw Error('interrupted before retirement');
        return write(room, patch, ...args);
      });
      await expect(first.stop(reply, 'legacy-stop')).rejects.toThrow(
        'interrupted before retirement'
      );
      expect(await original.backend.readTurn(inputId)).toMatchObject({
        turn: { status: 'canceled' },
      });
      await original.close();
      const reopened = await nativeFixture(sessionId);
      second = nativeExecution({ ...reopened, storePath: first.storePath });
      await second.running(inputId);
      expect(second.bridge.pendingTurns(sessionId)).toMatchObject([
        { inputId, assistantId: reply, status: 'canceled' },
      ]);
      const release = await holdProjections(reopened.backend);
      try {
        await second.service.repairTurnHistory(sessionId, reopened.doc);
        await second.expectSettled(reply, 'canceled');
        const meta = await reopened.doc.getMetaState();
        expect(meta?.processingUserMsgId).toBeUndefined();
        expect(meta?.status?.type).toBe('idle');
        expect(meta && hasPendingUserTurnActivation(meta)).toBe(false);
      } finally {
        await release();
      }
    } finally {
      await second?.close();
      await first.close();
    }
  });

  it('retires an unbound orphan claim on retry after the user cancellation committed', async () => {
    const native = await nativeFixture();
    const { backend, doc, repo } = native;
    const { sessionId } = doc;
    const f = nativeExecution(native);
    const { input } = f;
    const watcher = f.watcher();
    const executionId = 'assistant:orphan';
    doc.getSessionBackend = () => backend;
    await backend.initialize({ skipAutoRead: true });
    let release: (() => Promise<void>) | undefined;
    try {
      await f.appendUser();
      await f.appendReply(executionId);
      await f.running(input.inputId);
      f.store.inbox.accept(input);
      expect(f.store.inbox.begin(input, executionId)).toBe(true);
      f.store.inbox.release({ ...input, executionId, outcome: 'failed' });
      release = await holdProjections(backend);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await watcher.start();
      const marker = await f.requestStop(executionId, 'stop-orphan');
      const upsert = repo.upsertDocMeta.bind(repo);
      let fail = true;
      vi.spyOn(repo, 'upsertDocMeta').mockImplementation(async (room, patch, ...args) => {
        if (fail && 'lastHandledUserMsgId' in patch) {
          fail = false;
          throw Error('metadata write failed after user cancellation');
        }
        return upsert(room, patch, ...args);
      });
      const check = () =>
        watcher['enqueueControlCheck'](sessionId, 'cancel', watcher['lifecycleGeneration']);
      await check();
      expect(fail).toBe(false);
      expect(await backend.readTurn(input.inputId)).toMatchObject({ turn: { status: 'canceled' } });
      await vi.advanceTimersByTimeAsync(250);
      await watcher['controlChecks'].cancel.get(sessionId)?.work;
      await check();
      await f.service.repairTurnHistory(sessionId, doc);
      const meta = await doc.getMetaState();
      expect(meta).toMatchObject({ lastAppliedCancelRequest: marker, status: { type: 'idle' } });
      await f.expectSettled(executionId, 'canceled');
      expect(meta && hasPendingUserTurnActivation(meta)).toBe(false);
      expect(meta?.processingUserMsgId).toBeUndefined();
    } finally {
      watcher.stop();
      vi.useRealTimers();
      await release?.();
      await f.close();
      await native.close();
    }
  });

  it.each(['canceled', 'handled', 'failed'] as const)(
    'uses the retained %s Steer verdict for the failure marker',
    async (status) => {
      const f = await steeredExecution();
      const { backend, doc, sessionId } = f;
      let release: (() => Promise<void>) | undefined;
      try {
        expect(await f.steer('B', 'assistant:human-input')).toMatchObject({ applied: true });
        await backend.applyHistoryAction({
          kind: 'user-status',
          turnId: 'B',
          status,
          ...(status === 'canceled' ? { cancellationReason: 'machine_update' } : {}),
        });
        release = await holdProjections(backend);
        if (status === 'failed') f.answer.resolve({ stopReason: 'end_turn' });
        else f.answer.reject(Object.assign(Error('later prompt error'), { code: -32602 }));
        await f.finish();
        const meta = await doc.getMetaState();
        expect(await backend.readTurn('B')).toMatchObject({ turn: { status } });
        expect(meta?.steerOperationLedger?.['steer:B']?.status).toBe(status);
        expect(meta?.lastHandledUserMsgId).toBe('B');
        expect(meta?.processingUserMsgId).toBeUndefined();
        expect(f.bridge.pendingTurns(sessionId)).toEqual([]);
        expect(meta && hasUnseenFailedLatestTurn(meta)).toBe(status === 'failed');
      } finally {
        await release?.();
        await f.close();
      }
    }
  );

  it.each([
    ...(['success', 'error', 'stop', 'stop-before-prompt'] as const).flatMap((outcome) =>
      (['unreadable', 'blocked-checkpoint', 'blocked-repair', 'blocked-inspection'] as const).map(
        (fault) => ({ outcome, fault })
      )
    ),
    ...(['success', 'error', 'stop'] as const).flatMap((outcome) =>
      (
        [
          'finish-failed',
          'status-failed',
          'successor',
          'successor-done',
          'both-broken',
          'idle-failed',
        ] as const
      ).map((fault) => ({
        outcome,
        fault,
      }))
    ),
    { outcome: 'success', fault: 'late-stop' } as const,
    { outcome: 'error-before-prompt', fault: 'blocked-repair' } as const,
    { outcome: 'error-before-prompt', fault: 'unreadable' } as const,
    { outcome: 'error', fault: 'notice-failed' } as const,
    { outcome: 'error', fault: 'notice-reply-lost' } as const,
    { outcome: 'ambiguous', fault: 'blocked-repair' } as const,
    { outcome: 'ambiguous', fault: 'status-failed' } as const,
  ])(
    'settles an owned turn while the projection is unavailable ($outcome, $fault)',
    async ({ outcome, fault }) => {
      const native = await nativeFixture();
      const { backend, doc } = native;
      const sessionId = doc.sessionId;
      const entered = createDeferred();
      const answer = createDeferred<{ stopReason: string }>();
      const resume = createDeferred();
      let unfreeze: (() => void | Promise<void>) | undefined;
      const received: string[] = [];
      const finishing = createDeferred();
      let originalWriteFailed = false;
      let statusAtNotice: SessionHistoryInput['status'];
      const beforePrompt = outcome === 'stop-before-prompt' || outcome === 'error-before-prompt';
      const stopped = outcome === 'stop-before-prompt' || outcome === 'stop';
      const successor = fault === 'successor' || fault === 'successor-done';
      const failed = outcome === 'error' || outcome === 'error-before-prompt';
      const f = nativeExecution(native, async () => {
        received.push('prompt');
        entered.resolve();
        return answer.promise;
      });
      f.client.cancel = async () => {
        received.push('cancel');
      };
      f.deps.createAssistantEntryForTurn = async (_sid, _doc, turnId, _model, userTurnId) => {
        await backend.openAssistantTurn({ turnId, userTurnId, timestamp: '2026-10-12T00:00:00Z' });
      };
      f.deps.turnFinalization.finalizeACPState = async (
        _sid,
        turnId,
        _reason,
        _continuedBy,
        onOutputFlushed
      ) => {
        onOutputFlushed?.();
        if (fault === 'late-stop') {
          finishing.resolve();
          await resume.promise;
        }
        if (turnId)
          await backend.applyHistoryAction({ kind: 'finish-assistant', turnId, endedAt: 42 });
      };
      f.deps.observePromptContentForTurn = async () => true;
      f.deps.hasPromptEventsForTurn = () => true;
      if (fault === 'idle-failed') {
        if (failed) {
          const upsert = native.repo.upsertDocMeta.bind(native.repo);
          vi.spyOn(native.repo, 'upsertDocMeta').mockImplementation(
            async (room, patch, ...args) => {
              if (!originalWriteFailed && 'lastHandledUserMsgId' in patch) {
                originalWriteFailed = true;
                throw Error('first combined retirement failed');
              }
              return upsert(room, patch, ...args);
            }
          );
        }
        const write = doc.setStatus.bind(doc);
        vi.spyOn(doc, 'setStatus').mockImplementation(async (status, ...rest) => {
          if (status.type === 'idle') {
            originalWriteFailed = true;
            throw Error('standalone idle write failed');
          }
          return write(status, ...rest);
        });
      }
      if (fault === 'notice-failed' || fault === 'notice-reply-lost') {
        const port = backend.turnSettlement!;
        const write = port.ensureFailureNotice.bind(port);
        vi.spyOn(port, 'ensureFailureNotice').mockImplementationOnce(async (...args) => {
          if (fault === 'notice-reply-lost') {
            await write(...args);
            const primary = await backend.readTurn(f.input.inputId);
            if (primary.state === 'ready') statusAtNotice = primary.turn.status;
          }
          originalWriteFailed = true;
          throw new Error('No receipt for failure notice');
        });
      }
      if (beforePrompt) {
        const setStatus = doc.setStatus.bind(doc);
        vi.spyOn(doc, 'setStatus').mockImplementation(async (status) => {
          await setStatus(status);
          if (status.type === 'running') {
            entered.resolve();
            await resume.promise;
            if (failed) throw new Error('Running status reply lost before prompt');
          }
        });
      }
      let run: Promise<unknown> | undefined;
      let repair: Promise<unknown> | undefined;
      try {
        await backend.appendHistoryTurn({
          ...nativeUser('human-input'),
          userId: 'user-1',
          finished: true,
          inputConfig: f.message.acpSessionConfig,
        });
        await f.accept();
        run = f.service.continueSession(f.message);
        await Promise.race([
          entered.promise,
          run.then(() => {
            throw Error('Turn exited before the fault');
          }),
        ]);
        const turnId = f.service.getExecutionSnapshot(sessionId).activeTurnId!;
        await backend.appendHistoryTurn({
          ...nativeUser('unaccepted'),
          status: 'seen',
          read: true,
        });
        doc.recordHumanInputReceipt('awaiting-history', 'user-1');
        await doc.pushMessageQueue({
          task: 'draft',
          project: undefined,
          operationId: 'draft-queue',
          isEditing: undefined,
          editingStartedAt: undefined,
          e2eeIntent: undefined,
          userId: 'user-1',
          userTurnId: 'draft',
          timestamp: '2026-10-12T01:00:00Z',
          acpSessionConfig: f.message.acpSessionConfig,
        });
        await backend.flushLocalWrites();
        const readCheckpoint = RoostDispatchIndex.prototype.checkpoint;
        const checkpoint =
          fault === 'both-broken'
            ? undefined
            : vi.spyOn(RoostDispatchIndex.prototype, 'checkpoint');
        if (!checkpoint) {
          await backend.applyHistoryAction({
            kind: 'assistant-items',
            turnId,
            mode: 'append',
            items: toolAnswer(2230).items!,
          });
          unfreeze = await holdProjections(backend);
        } else if (
          fault === 'finish-failed' ||
          fault === 'status-failed' ||
          fault === 'late-stop'
        ) {
          if (fault === 'status-failed') {
            vi.spyOn(backend.turnSettlement!, 'settleInput').mockImplementation(async () => {
              originalWriteFailed = true;
              throw new Error('Synthetic terminal write failure');
            });
          } else if (fault === 'finish-failed') {
            const apply = backend.applyHistoryAction.bind(backend);
            vi.spyOn(backend, 'applyHistoryAction').mockImplementation(async (action) => {
              if (action.kind !== 'finish-assistant') return apply(action);
              originalWriteFailed = true;
              throw new Error('Synthetic terminal write failure');
            });
          }
          if (fault === 'late-stop') {
            answer.resolve({ stopReason: 'end_turn' });
            await finishing.promise;
          }
        } else if (fault === 'unreadable' || successor) {
          checkpoint.mockRejectedValue(new Error('Unreadable dispatch checkpoint'));
          await expect(backend.readDispatchHistory([])).rejects.toThrow(
            'Unreadable dispatch checkpoint'
          );
        } else {
          let held: Promise<void>;
          if (fault === 'blocked-checkpoint') {
            const entered = createDeferred();
            const resume = createDeferred();
            held = entered.promise;
            unfreeze = resume.resolve;
            checkpoint.mockImplementationOnce(async function (this: RoostDispatchIndex, ...args) {
              entered.resolve();
              await resume.promise;
              return readCheckpoint.apply(this, args);
            });
          } else {
            ({ entered: held, resume: unfreeze } = blockRebuild());
          }
          repair =
            fault === 'blocked-inspection'
              ? backend.readHistoryQuery()
              : backend.readDispatchHistory(['human-input']);
          await Promise.race([
            held,
            repair.then(() => {
              throw Error('Expected an outstanding projection read');
            }),
          ]);
          if (fault === 'blocked-inspection') {
            expect(await backend.readDispatchHistory(['human-input'])).toContainEqual(
              expect.objectContaining({ id: 'human-input', status: 'processing' })
            );
          }
        }
        if (successor) {
          // Metadata may be ahead of an old callback even though this host
          // still owns the old provider handle and can finish its exact pair.
          await native.repo.upsertDocMeta(getSessionRoomId(sessionId), {
            status:
              fault === 'successor' ? SessionStatusFactory.running() : SessionStatusFactory.idle(),
            processingUserMsgId: fault === 'successor' ? 'new-owner' : undefined,
            latestUserMsgId: 'queued',
            lastHandledUserMsgId: fault === 'successor' ? 'previous' : 'new-owner',
            lastFailedUserMsgId: 'earlier',
          });
        }
        if (stopped || fault === 'late-stop') {
          await expect(f.stop(turnId, 'cancel-one')).resolves.toEqual({ success: true });
        }
        resume.resolve();
        if (outcome === 'error') answer.reject(new Error('Agent failed'));
        else if (outcome === 'ambiguous')
          answer.reject(
            new AgentPromptTransportAmbiguousError({
              sessionId,
              message: 'Delivery was not confirmed',
            })
          );
        else answer.resolve({ stopReason: stopped ? 'cancelled' : 'end_turn' });
        await run;
        await f.service.drainInboxExecutions();
        const status = stopped
          ? 'canceled'
          : failed
            ? 'failed'
            : outcome === 'ambiguous'
              ? 'delivery_unknown'
              : 'handled';
        expect(received).toEqual(beforePrompt ? [] : stopped ? ['prompt', 'cancel'] : ['prompt']);
        expect(f.service.getExecutionSnapshot(sessionId).hasActiveTurn).toBe(false);
        const meta = await doc.getMetaState();
        if (successor) {
          expect(meta).toMatchObject({
            latestUserMsgId: 'queued',
            lastHandledUserMsgId: fault === 'successor' ? 'previous' : 'new-owner',
            lastFailedUserMsgId: 'earlier',
            status: { type: fault === 'successor' ? 'running' : 'idle' },
          });
          expect(meta?.processingUserMsgId).toBe(fault === 'successor' ? 'new-owner' : undefined);
        } else {
          expect(meta?.status?.type).toBe('idle');
          expect(meta?.processingUserMsgId).toBeUndefined();
          expect(meta?.lastHandledUserMsgId).toBe(f.input.inputId);
          expect(meta?.lastFailedUserMsgId).toBe(failed ? f.input.inputId : undefined);
        }
        await f.expectSettled(turnId, status);
        if (fault === 'both-broken') {
          expect(f.store.inbox.activeExecution(f.input.workspaceId, sessionId)).toBeUndefined();
          const reply = await backend.readTurn(turnId);
          expect(reply).toMatchObject({
            state: 'ready',
            turn: { workEnd: 'final', items: toolAnswer(2230).items },
          });
        }
        const notices = (await backend.readHistory()).flatMap((turn) =>
          (turn.items ?? []).filter(
            (item) => item.type === 'system_notice' && item.name === 'chat_failed'
          )
        );
        if (failed || outcome === 'ambiguous') {
          expect(notices).toHaveLength(1);
          if (beforePrompt)
            expect(notices[0]).toMatchObject({
              meta: { reason: 'turn_pre_prompt_failed' },
            });
          if (fault === 'notice-failed' || fault === 'notice-reply-lost') {
            expect(originalWriteFailed).toBe(true);
            if (fault === 'notice-reply-lost') expect(statusAtNotice).toBe('failed');
            expect(notices[0]).toMatchObject({
              meta: {
                message: fault === 'notice-failed' ? 'Turn execution failed.' : 'Agent failed',
              },
            });
          }
        } else expect(notices).toEqual([]);
        if (stopped) {
          expect((await doc.getMessageQueue())[0]?.paused).toBe(true);
          expect(f.service.isInboxInputCanceled(sessionId, 'draft')).toBe(true);
          expect(f.service.isInboxInputCanceled(sessionId, 'unaccepted')).toBe(true);
          expect(f.service.isInboxInputCanceled(sessionId, 'awaiting-history')).toBe(true);
          await f.service.acceptInboxHumanInput({
            sessionId,
            inputId: 'unaccepted',
            userId: 'user-1',
            config: f.message.acpSessionConfig,
          });
          expect(f.service.getPreferredInboxHumanInput(sessionId)).toBeUndefined();
        }
        if (fault === 'finish-failed' || fault === 'status-failed' || fault === 'idle-failed')
          expect(originalWriteFailed).toBe(true);
        if (fault === 'late-stop') {
          expect(f.service.isInboxInputCanceled(sessionId, 'human-input')).toBe(false);
          expect((await doc.getMessageQueue())[0]?.paused).toBe(true);
        }
        await unfreeze?.();
        unfreeze = undefined;
        checkpoint?.mockRestore();
        await repair;
        expect(await backend.readDispatchHistory(['human-input'])).toContainEqual(
          expect.objectContaining({ id: 'human-input', status })
        );
      } finally {
        await unfreeze?.();
        resume.resolve();
        answer.resolve({ stopReason: 'end_turn' });
        await Promise.allSettled([run, repair]);
        await f.close();
        await native.close();
      }
    }
  );
  it.each([
    ...(['handled', 'failed', 'canceled', 'delivery_unknown'] as const).map((status) => ({
      status,
      failure: false,
    })),
    { status: 'handled', failure: true } as const,
  ])(
    'keeps the existing $status verdict through live completion and repair (failure=$failure)',
    async ({ status, failure }) => {
      const native = await nativeFixture();
      const { backend, doc, repo } = native;
      const f: ReturnType<typeof nativeExecution> = nativeExecution(native, async () => {
        if (failure) {
          await backend.applyHistoryAction({ kind: 'user-status', turnId: inputId, status });
          throw new Error('Late failure after a completed input');
        }
        return { stopReason: 'end_turn' };
      });
      const { sessionId, inputId } = f.input;
      let assistantId = '';
      f.deps.createAssistantEntryForTurn = async (_sid, _doc, turnId, _model, userTurnId) => {
        assistantId = turnId;
        await backend.openAssistantTurn({ turnId, userTurnId, timestamp: '2026-10-12T00:00:00Z' });
      };
      f.deps.observePromptContentForTurn = async () => true;
      f.deps.hasPromptEventsForTurn = () => true;
      f.deps.turnFinalization.finalizeACPState = async (...args) => {
        args[4]?.();
        // A failure notice can precede finalization. For success, deliver the
        // terminal primary between the local decision and the live input write.
        if (!failure)
          await backend.applyHistoryAction({
            kind: 'user-status',
            turnId: inputId,
            status,
            ...(status === 'canceled' ? { cancellationReason: 'machine_update' as const } : {}),
          });
        await backend.applyHistoryAction({
          kind: 'finish-assistant',
          turnId: assistantId,
          endedAt: 75,
          permissionWaitMs: 11,
        });
      };
      try {
        await backend.appendHistoryTurn({
          ...nativeUser(inputId),
          userId: f.input.userId,
          finished: true,
          inputConfig: f.message.acpSessionConfig,
        });
        await repo.upsertDocMeta(getSessionRoomId(sessionId), { lastFailedUserMsgId: 'earlier' });
        await f.accept();
        await f.service.continueSession(f.message);
        await f.service.drainInboxExecutions();
        await f.expectSettled(assistantId, status, 75);
        // Neither the live failure nor its repair can add a contradictory notice.
        expect(await backend.readHistoryCount()).toBe(2);
        expect(await backend.readTurn(assistantId)).toMatchObject({
          turn: { permissionWaitMs: 11 },
        });
        if (status === 'canceled')
          expect(await backend.readTurn(inputId)).toMatchObject({
            turn: { cancellationReason: 'machine_update' },
          });
        const meta = await doc.getMetaState();
        expect(meta?.processingUserMsgId).toBeUndefined();
        expect(meta?.lastHandledUserMsgId).toBe(inputId);
        expect(meta?.lastFailedUserMsgId).toBe(status === 'failed' ? inputId : 'earlier');
        expect(meta?.status?.type).toBe('idle');
        expect(f.service.getTerminalUserTurnStatusWithoutEntry(sessionId, inputId)).toBeUndefined();
      } finally {
        await f.close();
        await native.close();
      }
    }
  );

  it.each([
    ['failed', 'late'],
    ['canceled', 'late'],
    ['failed', 'terminal'],
  ] as const)(
    'reconciles a %s execution with a %s applied steer without inferring success',
    async (status, arrival) => {
      const native = await nativeFixture();
      const { backend, doc, repo } = native;
      const f = nativeExecution(native);
      const { input } = f;
      const { inputId, sessionId } = input;
      const assistantId = `assistant:${inputId}`;
      const operationId = `steer:${inputId}`;
      try {
        await f.appendReply(assistantId);
        await f.running(inputId);
        // The executor recorded the decision, but its terminal Steer metadata write failed.
        await repo.upsertDocMeta(getSessionRoomId(sessionId), appliedSteer(inputId));
        f.store.inbox.accept(input);
        const executionId = 'assistant:previous';
        expect(f.store.inbox.begin(input, executionId)).toBe(true);
        const binding = f.bind(assistantId, executionId);
        if (status === 'canceled') await f.bridge.pause(input, executionId, [], 'stop-steer');
        else f.bridge.decideTurn({ ...binding, status, endedAt: 57 });
        f.store.inbox.release({ ...input, executionId, outcome: 'failed' });
        const [decision] = f.bridge.pendingTurns(sessionId);
        expect(decision?.status).toBe(status);
        vi.spyOn(RoostDispatchIndex.prototype, 'checkpoint').mockRejectedValue(
          new Error('Offline')
        );
        if (arrival === 'terminal') {
          await backend.appendHistoryTurn({
            ...nativeUser(inputId),
            status: 'canceled',
            cancellationReason: 'machine_update',
          });
        } else {
          await f.service.repairTurnHistory(sessionId, doc);
          expect(f.bridge.pendingTurns(sessionId)).toEqual([decision]);
          const ledger = doc.getSteerOperationLedger.bind(doc);
          vi.spyOn(doc, 'getSteerOperationLedger').mockImplementationOnce(async () => {
            await backend.appendHistoryTurn({
              ...nativeUser(inputId),
              userId: input.userId,
              inputConfig: input.config,
              status: 'pending_apply',
            });
            return ledger();
          });
        }
        await f.service.reconcileSteerHistory(sessionId, doc);
        const expected = arrival === 'terminal' ? 'canceled' : status;
        // The primary pair is durable even if clearing the old processing mirror fails.
        vi.spyOn(backend, 'replaceSteerTurnStatuses').mockRejectedValueOnce(
          new Error('Lost projection')
        );
        await expect(f.service.repairTurnHistory(sessionId, doc)).resolves.toBe('retry');
        expect(f.bridge.pendingTurns(sessionId)).toEqual([decision]);
        expect(await backend.readTurn(inputId)).toMatchObject({ turn: { status: expected } });
        await f.service.reconcileSteerHistory(sessionId, doc);
        await f.service.repairTurnHistory(sessionId, doc);
        await f.expectSettled(assistantId, expected, decision?.endedAt);
        if (arrival === 'terminal') {
          expect(await backend.readTurn(inputId)).toMatchObject({
            turn: { cancellationReason: 'machine_update' },
          });
          expect(await backend.readHistoryCount()).toBe(2);
        } else {
          expect(await backend.readTurn(inputId)).toMatchObject({
            turn: {
              inputConfig: { _lodyDeliveryKind: 'steer' },
              ...(status === 'canceled' ? { cancellationReason: 'user_stop' } : {}),
            },
          });
        }
        const meta = await doc.getMetaState();
        expect(meta?.steerOperationLedger?.[operationId]).toMatchObject({
          phase: 'settled',
          delivery: 'applied',
          status: expected,
        });
        expect(meta?.steerTurnStatuses?.[inputId]).toBeUndefined();
        expect(meta?.processingUserMsgId).toBeUndefined();
        expect(meta?.status?.type).toBe('idle');
      } finally {
        await f.close();
        await native.close();
      }
    }
  );

  it('repairs a local ACP reply whose original writer omitted its input link', async () => {
    const n = await nativeFixture();
    const f = nativeExecution(n);
    const { input, bridge, store } = f;
    const reply = 'assistant:' + input.inputId;
    try {
      await f.appendUser();
      await n.backend.appendHistoryTurn({
        ...nativeAssistant(reply),
        items: [{ type: 'text', text: 'persisted' }],
      });
      await f.running(input.inputId);
      await f.accept();
      expect(store.inbox.begin(input, reply)).toBe(true);
      bridge.decideTurn({ ...f.bind(reply), status: 'handled', endedAt: 57 });
      store.inbox.release({ ...input, executionId: reply, outcome: 'normal' });
      await f.service.repairTurnHistory(input.sessionId, n.doc);
      await f.expectSettled(reply, 'handled', 57);
      expect(await n.backend.readTurn(reply)).toMatchObject({
        turn: { userTurnId: input.inputId, workEnd: 'final', items: [{ text: 'persisted' }] },
      });
    } finally {
      await f.close();
      await n.close();
    }
  });

  it.each(['interrupted', 'replaced', 'relinked', 'replaced-terminal'] as const)(
    'does not infer applied steer success after its binding was %s',
    async (state) => {
      const native = await nativeFixture();
      const { backend, doc, repo } = native;
      const f = nativeExecution(native);
      const { input } = f;
      const { inputId, sessionId, workspaceId } = input;
      const assistantId = `assistant:${inputId}`;
      const executionId = 'assistant:previous';
      try {
        await f.appendUser();
        await backend.appendHistoryTurn({
          ...nativeAssistant(assistantId),
          userTurnId: state === 'relinked' ? 'other' : inputId,
        });
        await f.running(inputId);
        await repo.upsertDocMeta(getSessionRoomId(sessionId), appliedSteer(inputId));
        if (state === 'replaced-terminal') {
          const id = `steer:${inputId}`;
          const operation = await backend.getSteerOperationRecord(id);
          if (!operation) throw new Error('Missing steer');
          await backend.setSteerOperationRecord(id, {
            ...operation,
            phase: 'settled',
            status: 'failed',
          });
          await backend.replaceSteerTurnStatuses({ [inputId]: 'failed' });
        }
        await f.accept();
        expect(f.store.inbox.begin(input, executionId)).toBe(true);
        const binding = f.bind(
          assistantId,
          executionId,
          state.startsWith('replaced') ? 'prior-generation' : undefined
        );
        if (state !== 'interrupted')
          f.bridge.decideTurn({ ...binding, status: 'failed', endedAt: 57 });
        f.store.inbox.deactivate(workspaceId, 'owner');
        f.store.inbox.activate(workspaceId, 'owner');
        vi.spyOn(RoostDispatchIndex.prototype, 'checkpoint').mockRejectedValue(
          new Error('Offline')
        );
        await f.service.repairTurnHistory(sessionId, doc);
        expect(f.bridge.pendingTurns(sessionId)).toEqual([]);
        await f.service.reconcileSteerHistory(sessionId, doc);
        expect(await backend.readTurn(inputId)).toMatchObject({ turn: { status: 'processing' } });
        expect(await backend.readTurn(assistantId)).toMatchObject({ turn: { finished: false } });
        expect((await doc.getMetaState())?.steerTurnStatuses?.[inputId]).toBeUndefined();
        if (state === 'interrupted') {
          await expect(f.stop(assistantId, 'stop-interrupted')).resolves.toEqual({ success: true });
          await f.expectSettled(assistantId, 'canceled');
          expect((await doc.getMetaState())?.status?.type).toBe('idle');
        }
      } finally {
        await f.close();
        await native.close();
      }
    }
  );

  it.each([
    { status: 'handled', reply: 'finished' },
    { status: 'canceled', reply: 'open' },
    { status: 'delivery_unknown', reply: 'late' },
  ] as const)(
    'does not replay a failed receipt over $status after a lost acknowledgment ($reply reply)',
    async ({ status, reply }) => {
      const native = await nativeFixture();
      const { backend, doc } = native;
      const f = nativeExecution(native);
      const { input } = f;
      const { inputId, sessionId } = input;
      const executionId = 'old-reply';
      try {
        await backend.appendHistoryTurn({ ...nativeUser(inputId), status });
        if (reply === 'finished')
          await backend.appendHistoryTurn({
            ...nativeAssistant(executionId),
            userTurnId: inputId,
            finished: true,
            endedAt: 57,
          });
        if (reply === 'open') await f.appendReply(executionId);
        await f.running('next-input');
        f.store.inbox.accept(input);
        expect(f.store.inbox.begin(input, executionId)).toBe(true);
        const decision = f.bridge.decideTurn({
          ...f.bind(executionId),
          status: 'failed',
          endedAt: 99,
        });
        f.store.inbox.release({ ...input, executionId, outcome: 'failed' });
        vi.spyOn(RoostDispatchIndex.prototype, 'checkpoint').mockRejectedValue(
          new Error('Offline')
        );
        if (reply === 'late') {
          await f.service.repairTurnHistory(sessionId, doc);
          expect(f.bridge.pendingTurns(sessionId)).toEqual([decision]);
          expect((await doc.getMetaState())?.processingUserMsgId).toBeUndefined();
          expect(await backend.readHistoryCount()).toBe(1);
          await f.appendReply(executionId);
        }
        vi.spyOn(f.bridge, 'acknowledgeTurn').mockImplementationOnce(() => {
          throw new Error('Lost acknowledgment');
        });
        await expect(f.service.repairTurnHistory(sessionId, doc)).resolves.toBe('retry');
        expect(f.bridge.pendingTurns(sessionId)).toEqual([decision]);
        expect(f.service.getTerminalUserTurnStatusWithoutEntry(sessionId, inputId)).toBeUndefined();
        const meta = await doc.getMetaState();
        expect(meta).toMatchObject({
          latestUserMsgId: 'next-input',
          lastHandledUserMsgId: inputId,
          status: { type: 'idle' },
        });
        expect(meta?.processingUserMsgId).toBeUndefined();
        expect(meta?.lastFailedUserMsgId).toBeUndefined();
        await f.service.repairTurnHistory(sessionId, doc);
        await f.expectSettled(executionId, status, reply === 'finished' ? 57 : 99);
        expect(await backend.readHistoryCount()).toBe(2);
      } finally {
        await f.close();
        await native.close();
      }
    }
  );

  it.each(['handled', 'failed', 'canceled', 'delivery_unknown', 'interrupted'] as const)(
    'reopens %s execution without replay or overwriting a successor',
    async (outcome) => {
      const interrupted = outcome === 'interrupted';
      const status = interrupted ? 'canceled' : outcome;
      const original = await nativeFixture();
      const sessionId = original.doc.sessionId;
      const assistantId = 'reply-one';
      const executionId = interrupted ? 'before-steer' : assistantId;
      const received: string[] = [];
      const prompt = async () => {
        received.push('unexpected prompt');
        return {};
      };
      const first = nativeExecution(original, prompt);
      const { input } = first;
      let second: ReturnType<typeof nativeExecution> | undefined;
      try {
        await first.appendUser();
        await first.appendReply(assistantId);
        await first.accept();
        expect(first.store.inbox.begin(input, executionId)).toBe(true);
        const binding = first.bind(assistantId, executionId);
        if (interrupted) {
          for (let i = 0; i < 66; i++)
            await original.backend.appendHistoryTurn({
              ...nativeUser(`later-${i}`),
              status: 'handled',
            });
        } else if (status === 'canceled') {
          expect(await first.bridge.pause(input, executionId, [], 'persisted-stop')).toBe(true);
        } else {
          first.bridge.decideTurn({ ...binding, status, endedAt: 57 });
          // A later Stop still pauses the queue without changing a decided result.
          expect(await first.bridge.pause(input, executionId, [], 'late-stop')).toBe(true);
        }
        const [decision] = first.bridge.pendingTurns(sessionId);
        expect(decision?.status).toBe(interrupted ? undefined : status);
        if (status === 'failed')
          await original.backend.applyHistoryAction({
            kind: 'user-status',
            turnId: input.inputId,
            status,
          });
        await original.close();

        const reopened = await nativeFixture(sessionId);
        const successor = status === 'handled';
        await reopened.repo.upsertDocMeta(getSessionRoomId(sessionId), {
          status: SessionStatusFactory.running(),
          latestUserMsgId: 'new-message',
          processingUserMsgId: successor ? 'next-user' : input.inputId,
          lastCanceledTurn: 'cancel-request:next-stop',
        });
        second = nativeExecution({ ...reopened, storePath: first.storePath }, prompt);
        vi.spyOn(RoostDispatchIndex.prototype, 'checkpoint').mockRejectedValue(
          new Error('Index still unavailable')
        );
        if (interrupted) {
          // Startup alone cannot infer an outcome. This Stop targets the last
          // steered reply, now outside the orphan detector's recent window.
          expect(second.bridge.pendingTurns(sessionId)).toEqual([]);
          expect(await second.service.repairTurnHistory(sessionId, reopened.doc)).toBe('unchanged');
          // The original reply ID still names the execution, but it no
          // longer names the visible reply after a steer handoff.
          await expect(second.stop(executionId, 'old-reply-stop')).resolves.toEqual({
            success: true,
            stale: true,
          });
          expect(readInboxPause(second.storePath, input)).toBe(0);
          expect(second.bridge.pendingTurns(sessionId)).toEqual([]);
          expect(await reopened.backend.readTurn(input.inputId)).toMatchObject({
            turn: { status: 'processing' },
          });
          await expect(second.stop(assistantId, 'stop-after-owner-loss')).resolves.toEqual({
            success: true,
          });
          expect(readInboxPause(second.storePath, input)).toBe(1);
          expect(second.service.getInboxInputCancellationReason(sessionId, input.inputId)).toBe(
            'user_stop'
          );
          expect(second.bridge.pendingTurns(sessionId)).toEqual([]);
        } else {
          if (status === 'failed') {
            const blocked = vi
              .spyOn(reopened.backend.turnSettlement!, 'ensureFailureNotice')
              .mockRejectedValue(new Error('Notice unavailable'));
            expect(await second.service.repairTurnHistory(sessionId, reopened.doc)).toBe('retry');
            expect(second.bridge.pendingTurns(sessionId)).toEqual([decision]);
            expect((await reopened.doc.getMetaState())?.status?.type).toBe('idle');
            expect(await reopened.backend.readTurn(assistantId)).toMatchObject({
              turn: { finished: true, endedAt: decision!.endedAt },
            });
            blocked.mockRestore();
          }
          vi.spyOn(second.bridge, 'acknowledgeTurn').mockImplementationOnce(() => {
            throw new Error('Interrupted after history write');
          });
          await expect(second.service.repairTurnHistory(sessionId, reopened.doc)).resolves.toBe(
            'retry'
          );
          expect(second.bridge.pendingTurns(sessionId)).toEqual([decision]);
          expect(await second.service.repairTurnHistory(sessionId, reopened.doc)).toBe('repaired');
        }
        expect(await second.service.repairTurnHistory(sessionId, reopened.doc)).toBe('unchanged');
        await second.expectSettled(assistantId, status, decision?.endedAt);
        const meta = await reopened.doc.getMetaState();
        expect(meta?.status?.type).toBe(successor ? 'running' : 'idle');
        expect(meta?.processingUserMsgId).toBe(successor ? 'next-user' : undefined);
        expect(meta?.lastHandledUserMsgId).toBe(successor ? undefined : input.inputId);
        expect(meta?.lastCanceledTurn).toBe('cancel-request:next-stop');
        expect(meta?.latestUserMsgId).toBe('new-message');
        expect(received).toEqual([]);
      } finally {
        await second?.close();
        await first.close();
      }
    }
  );

  it.each(['user', 'assistant', 'pair'] as const)(
    'retires the matching claim and settles each visible record while the %s is missing',
    async (missing) => {
      const native = await nativeFixture();
      const { backend, doc } = native;
      const sessionId = doc.sessionId;
      const f = nativeExecution(native);
      const { input } = f;
      const executionId = 'reply';
      try {
        if (missing === 'assistant') await f.appendUser();
        if (missing === 'user') await f.appendReply(executionId);
        await f.running('newer');
        f.store.inbox.accept(input);
        expect(f.store.inbox.begin(input, executionId)).toBe(true);
        const binding = f.bind(executionId);
        const decision = f.bridge.decideTurn({ ...binding, status: 'failed', endedAt: 343 });
        f.store.inbox.release({ ...input, executionId, outcome: 'failed' });
        vi.spyOn(RoostDispatchIndex.prototype, 'checkpoint').mockRejectedValue(
          new Error('Broken index')
        );
        const release = f.service.tryAcquireSessionRewriteConflictLease(sessionId)!;
        try {
          expect(await f.service.repairTurnHistory(sessionId, doc)).toBe('retry');
          expect(f.bridge.pendingTurns(sessionId)).toEqual([decision]);
        } finally {
          release();
        }
        await f.service.repairTurnHistory(sessionId, doc);
        if (missing === 'user')
          expect(await backend.readTurn(executionId)).toMatchObject({
            turn: { finished: true, endedAt: 343 },
          });
        else if (missing === 'assistant')
          expect(await backend.readTurn(input.inputId)).toMatchObject({
            turn: { status: 'failed' },
          });
        else expect(await backend.readHistoryCount()).toBe(0);
        expect(await doc.getMetaState()).toMatchObject({
          status: { type: 'idle' },
          lastHandledUserMsgId: input.inputId,
          lastFailedUserMsgId: input.inputId,
          latestUserMsgId: 'newer',
        });
        expect(f.bridge.pendingTurns(sessionId)).toEqual([decision]);
        if (missing !== 'assistant') await f.appendUser();
        if (missing !== 'user') await f.appendReply(executionId);
        await f.service.repairTurnHistory(sessionId, doc);
        await f.expectSettled(executionId, 'failed', 343);
      } finally {
        await f.close();
        await native.close();
      }
    }
  );

  it('retries an unbound Stop after queue recovery releases the lease while the index is still blocked', async () => {
    const native = await nativeFixture();
    const { backend, doc } = native;
    const f = nativeExecution(native);
    const { sessionId, inputId } = f.input;
    const watcher = f.watcher();
    const entered = createDeferred();
    const resume = createDeferred();
    let rebuild: ReturnType<typeof blockRebuild> | undefined;
    let discovery: Promise<unknown> | undefined;
    let recovery: Promise<void> | undefined;
    try {
      doc.getSessionBackend = () => backend;
      await backend.initialize({ skipAutoRead: true });
      await f.appendUser();
      await f.appendReply('legacy-reply');
      await f.running(inputId);
      await f.accept();
      expect(f.store.inbox.begin(f.input, 'legacy-reply')).toBe(true);
      // Upgrade from a daemon that had release receipts but no reply bindings.
      f.store.inbox.release({ ...f.input, executionId: 'legacy-reply', outcome: 'failed' });
      await backend.flushLocalWrites();
      rebuild = blockRebuild();
      discovery = backend.readDispatchHistory([inputId]);
      await rebuild.entered;
      const marker = await f.requestStop('legacy-reply', 'stop-orphan');
      const meta = await doc.getMetaState();
      if (!meta) throw new Error('Missing session');
      const read = backend.getMetaState.bind(backend);
      vi.spyOn(backend, 'getMetaState').mockImplementationOnce(async () => {
        entered.resolve();
        await resume.promise;
        return read();
      });
      recovery = watcher['recoverIncompleteQueuePromotions'](doc, meta);
      await entered.promise;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await watcher.start();
      await watcher['enqueueControlCheck'](sessionId, 'cancel', watcher['lifecycleGeneration']);
      expect(readInboxPause(f.storePath, f.input)).toBe(1);
      expect((await doc.getMetaState())?.lastAppliedCancelRequest).not.toBe(marker);
      resume.resolve();
      await recovery;
      // A fresh admission after the first pause must survive delivery of
      // the same cancel ID when the lease becomes available.
      await backend.appendHistoryTurn(nativeUser('fresh-after-stop'));
      await f.service.acceptInboxHumanInput({ ...f.input, inputId: 'fresh-after-stop' });
      await vi.advanceTimersByTimeAsync(250);
      await watcher['controlChecks'].cancel.get(sessionId)?.work;
      await f.expectSettled('legacy-reply', 'canceled');
      expect(f.service.getPreferredInboxHumanInput(sessionId)).toBe('fresh-after-stop');
      expect(readInboxPause(f.storePath, f.input)).toBe(0);
      expect(await doc.getMetaState()).toMatchObject({
        status: { type: 'idle' },
        lastAppliedCancelRequest: marker,
      });
      expect((await doc.getMetaState())?.processingUserMsgId).toBeUndefined();
    } finally {
      watcher.stop();
      vi.useRealTimers();
      resume.resolve();
      rebuild?.resume();
      await Promise.allSettled([discovery, recovery]);
      await f.close();
      await native.close();
    }
  });

  it('retries on a busy lease and preserves the last mirror wake while dispatch is stuck', async () => {
    const native = await nativeFixture();
    const { backend } = native;
    const f = nativeExecution(native);
    const { input, service, bridge, store } = f;
    const { sessionId, inputId } = input;
    const reading = createDeferred();
    const resume = createDeferred();
    const watcher = f.watcher();
    let rebuild: ReturnType<typeof blockRebuild> | undefined;
    let release: (() => void) | null = null;
    try {
      await f.appendUser();
      await f.accept();
      expect(store.inbox.begin(input, 'reply')).toBe(true);
      const binding = f.bind('reply');
      await backend.publishUserTurnActivation(inputId);
      await backend.flushLocalWrites();
      rebuild = blockRebuild();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await watcher.start();
      const dispatch = watcher.enqueueSessionCheck(sessionId);
      await Promise.race([
        rebuild.entered,
        dispatch.then(() => {
          throw new Error('Expected blocked discovery');
        }),
      ]);
      const decision = bridge.decideTurn({ ...binding, status: 'handled', endedAt: 17 });
      store.inbox.release({ ...input, executionId: 'reply', outcome: 'normal' });

      const port = backend.turnSettlement!;
      const repair = port.repair.bind(port);
      const failed = createDeferred();
      vi.spyOn(port, 'repair')
        .mockImplementationOnce(async () => {
          failed.resolve();
          throw new Error('Cannot write history yet');
        })
        .mockImplementationOnce(async (entry) => {
          const result = await repair(entry);
          reading.resolve();
          await resume.promise;
          return result;
        });
      const ack = bridge.acknowledgeTurn.bind(bridge);
      const done = createDeferred();
      vi.spyOn(bridge, 'acknowledgeTurn').mockImplementation((entry) => {
        ack(entry);
        done.resolve();
      });
      const wake = watcher.enqueueSessionCheck(sessionId);
      await failed.promise;
      await vi.advanceTimersByTimeAsync(0);
      expect(bridge.pendingTurns(sessionId)).toEqual([decision]);
      release = service.tryAcquireSessionRewriteConflictLease(sessionId);
      expect(release).toBeTypeOf('function');
      await vi.advanceTimersByTimeAsync(250);
      expect(bridge.pendingTurns(sessionId)).toEqual([decision]);
      release!();
      await vi.advanceTimersByTimeAsync(500);
      await reading.promise;
      // The last missing record arrives after the read, before the check finishes.
      await f.appendReply('reply');
      const late = watcher.enqueueSessionCheck(sessionId);
      resume.resolve();
      await done.promise;
      await f.expectSettled('reply', 'handled', 17);
      watcher.stop();
      vi.useRealTimers();
      rebuild.resume();
      await Promise.all([dispatch, wake, late]);
    } finally {
      watcher.stop();
      vi.useRealTimers();
      release?.();
      resume.resolve();
      rebuild?.resume();
      await f.close();
      await native.close();
    }
  });

  it.each([
    ['handled', 'after-probe'],
    ['delivery_unknown', 'after-probe'],
    ['handled', 'busy'],
    ['delivery_unknown', 'busy'],
    ['handled', 'direct'],
    ['delivery_unknown', 'direct'],
  ] as const)('keeps a %s RPC verdict when the input arrives late (%s)', async (status, timing) => {
    const native = await nativeFixture();
    const { backend } = native;
    const f = nativeExecution(native);
    const { inputId, sessionId } = f.input;
    const watcher = f.watcher();
    let release: (() => void) | null = null;
    try {
      // The RPC ran and released its slot before the input synced here.
      await backend.publishUserTurnActivation(inputId);
      await f.accept();
      expect(f.store.inbox.begin(f.input, 'rpc-reply')).toBe(true);
      const binding = f.bind('rpc-reply');
      await f.appendReply('rpc-reply');
      const decision = f.bridge.decideTurn({ ...binding, status, endedAt: 17 });
      f.store.inbox.release({
        ...f.input,
        executionId: 'rpc-reply',
        outcome: status === 'handled' ? 'normal' : 'failed',
      });
      const arrive = () =>
        backend.appendHistoryTurn({
          ...nativeUser(inputId),
          userId: f.input.userId,
          status: 'pending',
          inputConfig: f.input.config,
        });
      if (timing === 'direct') {
        await arrive();
        f.deps.recordChatFailure = async (_doc, reason, message) => {
          await backend.appendHistoryTurn({
            ...nativeAssistant('unexpected-failure'),
            role: 'system',
            items: [{ type: 'system_notice', name: 'chat_failed', meta: { reason, message } }],
          });
        };
        // A duplicate may already be through selection when admission rejects it.
        await f.service.continueSession(f.message, { dispatchSource: 'rpc' });
        expect(await backend.readTurn('unexpected-failure')).toMatchObject({ state: 'missing' });
      } else if (timing === 'busy') {
        await arrive();
        release = f.service.tryAcquireSessionRewriteConflictLease(sessionId);
        expect(release).toBeTypeOf('function');
      } else {
        const read = backend.readDispatchSelection.bind(backend);
        vi.spyOn(backend, 'readDispatchSelection').mockImplementationOnce(async (...args) => {
          expect(f.bridge.pendingTurns(sessionId)).toEqual([decision]);
          await arrive();
          return read(...args);
        });
      }
      await watcher.enqueueSessionCheck(sessionId);
      expect((await native.doc.getMetaState())?.lastMissingHistoryUserMsgId).not.toBe(inputId);
      if (timing === 'busy') {
        expect(f.bridge.pendingTurns(sessionId)).toEqual([decision]);
        expect(await backend.readTurn(inputId)).toMatchObject({ turn: { status: 'pending' } });
        // Defer only this ID, both with and without a preferred Inbox input.
        await backend.appendHistoryTurn(nativeUser('independent'));
        if (status === 'handled')
          await f.service.acceptInboxHumanInput({ ...f.input, inputId: 'independent' });
        const meta = await native.doc.getMetaState();
        if (!meta) throw new Error('Missing session');
        const selected = await watcher['checkHistoryAndQueue'](native.doc, meta);
        expect(selected.turn?.id).toBe('independent');
      }
      release?.();
      release = null;
      await watcher['enqueueControlCheck'](sessionId, 'settlement', undefined, native.doc);
      await f.expectSettled('rpc-reply', status, 17);
      expect((await native.doc.getMetaState())?.lastFailedUserMsgId).not.toBe(inputId);
    } finally {
      release?.();
      watcher.stop();
      await f.close();
      await native.close();
    }
  });

  it.each(['late history', 'delayed denial', 'Rust release'] as const)(
    'rechecks the primary and processing owner after %s',
    async (source) => {
      const native = await nativeFixture();
      const { doc, backend, repo } = native;
      const f = nativeExecution(native);
      const watcher = f.watcher();
      const { sessionId, inputId } = f.input;
      try {
        const pending = { ...nativeUser(inputId), userId: f.input.userId };
        await backend.appendHistoryTurn(pending);
        const prior = await backend.readTurn(inputId);
        await repo.upsertDocMeta(getSessionRoomId(sessionId), { latestUserMsgId: inputId });
        const selected = (await doc.getMetaState())!;
        f.service.recordTerminalUserTurnStatusWithoutEntry(sessionId, inputId, 'failed');
        // A different verdict is published after selection, before the stale write.
        await backend.applyHistoryAction({
          kind: 'user-status',
          turnId: inputId,
          status: 'canceled',
          cancellationReason: 'machine_update',
        });
        await repo.upsertDocMeta(getSessionRoomId(sessionId), {
          status: SessionStatusFactory.running(),
          latestUserMsgId: 'next',
          processingUserMsgId: 'next',
          lastHandledUserMsgId: 'previous',
          lastFailedUserMsgId: 'earlier',
        });
        if (source === 'late history')
          await watcher['maybeRepairAlreadyHandledTurn'](backend, selected, pending, []);
        else if (source === 'delayed denial')
          await watcher['markDispatchAccessDenied'](sessionId, doc, inputId, 'not_visible');
        else {
          const executionId = 'assistant-' + inputId;
          f.store.inbox.accept(f.input);
          expect(f.store.inbox.begin(f.input, executionId)).toBe(true);
          f.store.inbox.release({ ...f.input, executionId, outcome: 'normal' });
          vi.spyOn(backend, 'readTurn').mockResolvedValueOnce(prior);
          expect(await f.service.repairCompletedRustInput(sessionId, doc, inputId)).toBe(true);
        }
        expect(await backend.readTurn(inputId)).toMatchObject({
          turn: { status: 'canceled', cancellationReason: 'machine_update' },
        });
        expect(await doc.getMetaState()).toMatchObject({
          status: { type: 'running' },
          processingUserMsgId: 'next',
          lastHandledUserMsgId: 'previous',
          lastFailedUserMsgId: 'earlier',
          latestUserMsgId: 'next',
        });
        expect(f.service.getTerminalUserTurnStatusWithoutEntry(sessionId, inputId)).toBeUndefined();
      } finally {
        watcher.stop();
        await f.close();
        await native.close();
      }
    }
  );

  it('closes an orphan without advancing over a different processing input', async () => {
    const native = await nativeFixture();
    const f = nativeExecution(native);
    const { sessionId, inputId } = f.input;
    try {
      await f.appendUser();
      await f.appendReply('orphan');
      await native.repo.upsertDocMeta(getSessionRoomId(sessionId), {
        status: SessionStatusFactory.running(),
        latestUserMsgId: inputId,
        processingUserMsgId: 'other',
        lastHandledUserMsgId: 'previous',
      });
      vi.spyOn(RoostDispatchIndex.prototype, 'checkpoint').mockRejectedValue(new Error('Offline'));
      expect(
        await f.service.closeDeadAssistantTurn(sessionId, {
          turnId: 'orphan',
          requireSettledUserTurn: false,
        })
      ).toBe(true);
      await f.expectSettled('orphan', 'canceled');
      expect(await native.doc.getMetaState()).toMatchObject({
        status: { type: 'running' },
        processingUserMsgId: 'other',
        lastHandledUserMsgId: 'previous',
        latestUserMsgId: inputId,
      });
    } finally {
      await f.close();
      await native.close();
    }
  });

  it('settles an interrupted encrypted claim even with both indexes offline', async () => {
    const native = await nativeFixture();
    const { doc, backend } = native;
    const encrypted = encryptedExecutionFixture();
    const f = nativeExecution(native);
    const { sessionId, inputId } = f.input;
    try {
      const claim = { ...encrypted.intent, sessionId, userTurnId: inputId };
      expect((await Effect.runPromise(encrypted.gate().claim(claim))).state).toBe('claimed');
      f.deps.encryptedExecution = encrypted.gate();
      await f.appendUser();
      await f.appendReply('orphan');
      await f.running();
      await backend.flushLocalWrites();
      vi.spyOn(RoostDispatchIndex.prototype, 'checkpoint').mockRejectedValue(
        new Error('Broken index')
      );
      expect(await f.service.recoverUncertainEncryptedTurn(sessionId, doc, inputId)).toBe(true);
      await f.expectSettled('orphan', 'failed');
      expect(await backend.readTurn('e2ee-interrupted:' + inputId)).toMatchObject({
        state: 'ready',
      });
      expect((await doc.getMetaState())?.status?.type).toBe('idle');
      expect(await f.service.recoverUncertainEncryptedTurn(sessionId, doc, inputId)).toBe(false);
    } finally {
      await f.close();
      encrypted.close();
      await native.close();
    }
  });

  it.each(['orphan', 'bound', 'replace'] as const)(
    'releases the edit barrier while inspection is blocked (%s)',
    async (mode) => {
      const native = await nativeFixture();
      const { backend, doc, repo } = native;
      const f = nativeExecution(native);
      const { input, service } = f;
      const watcher = f.watcher();
      const machineId = 'test-machine';
      const { sessionId, inputId, workspaceId } = input;
      const turnId = `assistant:${inputId}`;
      const preparing = createDeferred();
      const resume = createDeferred();
      Object.assign(f.client, {
        prepareReplacementSession: async () => {
          preparing.resolve();
          await resume.promise;
          return { sessionId: 'acp-replacement' };
        },
        adoptPreparedSession: () => {},
        closeDetachedSession: async () => true,
      });
      const edit = new SessionEditAndResendService({
        executionService: service,
        sessionManager: f.deps.sessionManager,
        workspaceDocument: Object.assign(f.deps.workspaceDocument, {
          repo,
          isEncryptedWorkspace: () => false,
          persistPendingChanges: async () => {},
        }),
        userResolver: new SessionUserResolver(getDefaultLogger(), workspaceId, async () => null),
        machineId,
        workspaceId,
        logger: getDefaultLogger(),
        enqueueDispatch: () => {},
      });
      let rebuild: ReturnType<typeof blockRebuild> | undefined;
      let editing: ReturnType<typeof edit.editAndResend> | undefined;
      let inspection: Promise<unknown> | undefined;
      try {
        doc.getSessionBackend = () => backend;
        await backend.initialize({ skipAutoRead: true });
        await repo.upsertDocMeta(getSessionRoomId(sessionId), {
          machineId,
          cliType: 'builtin',
          agentType: 'codex',
          agentConfigId: 'agent-config-1',
          acpSessionId: f.session.acpSessionId,
          userId: input.userId,
        });
        if (mode === 'replace') {
          await backend.appendHistoryTurn({ ...nativeUser('past'), status: 'handled' });
          await backend.appendHistoryTurn({
            ...nativeAssistant('answer'),
            userTurnId: 'past',
            finished: true,
            acpTurnId: 'last-fork',
          });
          await backend.appendHistoryTurn({ ...nativeAssistant('notice'), role: 'system' });
          await backend.appendHistoryTurn({ ...nativeUser(inputId), status: 'handled' });
        } else {
          await f.appendUser();
          await f.appendReply(turnId);
          await f.running(inputId);
          await f.accept();
          expect(f.store.inbox.begin(input, turnId)).toBe(true);
          if (mode === 'bound') f.bind(turnId);
          f.store.inbox.deactivate(workspaceId, 'owner');
          f.store.inbox.activate(workspaceId, 'owner');
        }
        await backend.flushLocalWrites();
        editing = edit.editAndResend({
          sessionId,
          expectedUserTurnId: inputId,
          requestedByUserId: input.userId,
          replacementUserTurnId: 'replacement',
          inputConfig: input.config,
          timestamp: '2026-10-12T00:00:00Z',
        });
        await Promise.race([
          preparing.promise,
          editing.then((result) => {
            throw new Error(`Preparation skipped: ${JSON.stringify(result)}`);
          }),
        ]);
        expect(service.getExecutionSnapshot(sessionId).hasRewriteBarrier).toBe(true);
        rebuild = blockRebuild();
        inspection = backend.readHistoryQuery();
        await Promise.race([
          rebuild.entered,
          inspection.then(() => {
            throw new Error('Expected a blocked inspection');
          }),
        ]);
        if (mode !== 'replace') {
          await f.requestStop(turnId, 'during-edit');
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
          await watcher.start();
          await watcher['enqueueControlCheck'](sessionId, 'cancel', watcher['lifecycleGeneration']);
          expect(readInboxPause(f.storePath, input)).toBe(1);
          await repo.upsertDocMeta(getSessionRoomId(sessionId), { acpSessionId: 'changed' });
        }
        resume.resolve();
        const result = await editing;
        expect(service.getExecutionSnapshot(sessionId).hasRewriteBarrier).toBe(false);
        if (mode === 'replace') {
          expect(result).toMatchObject({ success: true });
          expect(await backend.readTurn('answer')).toMatchObject({
            turn: { acpTurnId: 'last-fork' },
          });
          expect(await backend.readTurn('replacement')).toMatchObject({
            turn: { status: 'pending' },
          });
          expect((await backend.readTurn(inputId)).state).toBe('missing');
        } else {
          expect(result).toMatchObject({ success: false, error: { code: 'STALE_USER_TURN' } });
          await vi.advanceTimersByTimeAsync(250);
          await watcher['controlChecks'].cancel.get(sessionId)?.work;
          await watcher['controlChecks'].settlement.get(sessionId)?.work;
          await f.expectSettled(turnId, 'canceled');
          expect(await doc.getMetaState()).toMatchObject({
            status: { type: 'idle' },
            lastAppliedCancelRequest: getSessionCancelRequestMarker('during-edit'),
          });
        }
      } finally {
        watcher.stop();
        vi.useRealTimers();
        resume.resolve();
        rebuild?.resume();
        await Promise.allSettled([editing, inspection]);
        await f.close();
        await native.close();
      }
    }
  );

  it.each(['unreadable', 'blocked', 'blocked-bound'] as const)(
    'inactive Stop closes the exact released reply before queue promotion can resume (%s)',
    async (fault) => {
      const before = await nativeFixture();
      await before.backend.appendHistoryTurn(nativeUser('old-unseen'));
      await before.backend.appendHistoryTurn(nativeUser('old-after-resume'));
      for (let n = 0; n < 42; n++)
        await before.backend.appendHistoryTurn({
          ...nativeUser(`settled-${n}`),
          status: 'handled',
        });
      await before.close();
      const native = await nativeFixture(before.doc.sessionId, true);
      const { doc, backend } = native;
      const sessionId = doc.sessionId;
      const f = nativeExecution(native);
      let rebuild: ReturnType<typeof blockRebuild> | undefined;
      let promotion: Promise<unknown> | undefined;
      try {
        const { input } = f;
        const turnId = 'reply-orphan';
        await f.appendUser();
        await f.appendReply(turnId);
        await f.running();
        await f.accept();
        expect(f.store.inbox.begin(input, turnId)).toBe(true);
        if (fault === 'blocked-bound') f.bind(turnId);
        f.store.inbox.release({ ...input, executionId: turnId, outcome: 'failed' });
        if (fault === 'unreadable') {
          vi.spyOn(RoostDispatchIndex.prototype, 'checkpoint').mockRejectedValue(
            new Error('Broken index')
          );
        } else {
          await backend.flushLocalWrites();
          const watcher = f.watcher();
          rebuild = blockRebuild();
          promotion = watcher['promoteNextQueuedMessage'](doc, (await doc.getMetaState())!);
          await Promise.race([
            rebuild.entered,
            promotion.then(() => {
              throw new Error('Rebuild not reached');
            }),
          ]);
        }
        await expect(f.stop(turnId, 'orphan-stop')).resolves.toEqual({ success: true });
        expect(readInboxPause(f.storePath, input)).toBe(1);
        await f.expectSettled(turnId, 'canceled');
        const meta = await doc.getMetaState();
        expect(meta?.processingUserMsgId).toBeUndefined();
        expect(meta?.status?.type).toBe('idle');
        if (rebuild) {
          rebuild.resume();
          await promotion;
          expect((await backend.readTurn('queue-turn')).state).toBe('missing');
          expect((await doc.getMessageQueue())[0]?.paused).toBe(true);
        }
        // These inputs were never accepted or observed on this handle. The
        // earlier one remains canceled even after a fresh message clears pause.
        const accept = (inputId: string) => f.service.acceptInboxHumanInput({ ...input, inputId });
        expect(f.service.isInboxInputCanceled(sessionId, 'old-unseen')).toBe(false);
        await accept('old-unseen');
        expect(f.service.isInboxInputCanceled(sessionId, 'old-unseen')).toBe(true);
        expect(readInboxPause(f.storePath, input)).toBe(1);
        await backend.appendHistoryTurn(nativeUser('fresh'));
        await accept('fresh');
        expect(f.service.getPreferredInboxHumanInput(sessionId)).toBe('fresh');
        expect(readInboxPause(f.storePath, input)).toBe(0);
        await accept('old-after-resume');
        expect(f.service.isInboxInputCanceled(sessionId, 'old-after-resume')).toBe(true);
        expect(f.service.getPreferredInboxHumanInput(sessionId)).toBe('fresh');
      } finally {
        rebuild?.resume();
        await Promise.allSettled([promotion]);
        await f.close();
        await native.close();
      }
    }
  );

  it('uses the Stop generation to classify messages copied into a replacement after reopen', async () => {
    const first = await nativeFixture();
    const sessionId = first.doc.sessionId;
    const original = nativeUser('survivor');
    const after = nativeUser('after-stop');
    await first.backend.appendHistoryTurn(original);
    const boundary = first.backend.turnSettlement!.boundary!;
    await first.backend.appendHistoryTurn(after);
    await first.close();
    const dbPath = join(nativeDirectory, 'history.db');
    const { ownerId: owner } = await loadRoostOwnerLegacy(dbPath);
    const writer = new RoostNativeClient({
      dbPath,
      owner,
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 8 * 1024 * 1024,
    });
    try {
      await writer.ready;
      const generation = new RoostHistoryGeneration(writer, owner, sessionId);
      await generation.replace([original, after, nativeUser('new-input')], 'publish-generation');
    } finally {
      await writer.close();
    }
    const second = await nativeFixture(sessionId);
    const port = second.backend.turnSettlement!;
    expect(port.generation).not.toBe(boundary.generation);
    expect(await port.membershipAt(original.id, boundary)).toBe('prior');
    expect(await port.membershipAt(after.id, boundary)).toBe('later');
    expect(await port.membershipAt('new-input', boundary)).toBe('later');
    expect(await port.membershipAt('absent', boundary)).toBe('missing');
    expect(await port.membershipAt(original.id, { ...boundary, generation: 'unrelated' })).toBe(
      'missing'
    );
    expect(
      await port.repair({
        generation: boundary.generation,
        inputId: original.id,
        assistantId: 'old-reply',
        status: 'canceled',
        endedAt: 42,
      })
    ).toBe('superseded');
    expect(await second.backend.readTurn(original.id)).toMatchObject({ turn: original });
  });

  it.each(['range', 'dispatch'])(
    'fences an index-only generation switch during %s hydration',
    async (readKind) => {
      const id = `native-position-pointer-${nextOrdinal()}`;
      const root = `lody-session:${id}`;
      let client: RoostNativeClient | undefined;
      const onChanges = RoostNativeClient.prototype.onChanges;
      const capture = vi
        .spyOn(RoostNativeClient.prototype, 'onChanges')
        .mockImplementation(function (this: RoostNativeClient, ...args) {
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
      const pointer = {
        table: 'lody_history_generation_v1',
        key: new TextEncoder().encode('next'),
      };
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
        function (this: RoostNativeClient, stream, listener, options) {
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
        async function (this: NodeLodyHistory, ...args) {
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
      if (readKind === 'dispatch') {
        const selection = await reopened.backend.readDispatchSelection(
          [],
          (entries) => entries.find((entry) => entry.role === 'user')?.id
        );
        expect(selection.turnId).toBe(replacement.id);
      }
      expect(await reopened.backend.history.readRange(0, 1)).toMatchObject([
        { state: 'ready', turn: { id: replacement.id, items: replacement.items } },
      ]);
      expect(switched).toBe(true);
      expect(await reopened.backend.history.readRange(0, 1)).toMatchObject([
        { state: 'ready', turn: { id: replacement.id, items: replacement.items } },
      ]);
      armed = false;
    }
  );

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
          this: RoostDispatchIndex,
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
          async function (this: NodeLodyHistory) {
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

  it('rebuilds an old combined checkpoint and a malformed inspection row independently on reopen', async () => {
    const original = await nativeFixture();
    const id = original.doc.sessionId;
    await original.backend.appendHistoryTurn({ ...nativeUser('question'), status: 'processing' });
    await original.backend.appendHistoryTurn(toolAnswer(3));
    const expected = await original.backend.readHistory();
    const discovery = await original.backend.readDispatchHistory(['question']);
    const fields = await original.backend.readHistoryQuery();
    const cursor = BigInt(original.backend.turnSettlement!.boundary!.cursor);
    await original.close();
    const dbPath = join(nativeDirectory, 'history.db');
    const { ownerId: owner } = await loadRoostOwnerLegacy(dbPath);
    const client = new RoostNativeClient({
      dbPath,
      owner,
      allowedOwners: [owner],
      maxQueuedRequests: 32,
      maxQueuedBytes: 8 * 1024 * 1024,
    });
    try {
      await client.ready;
      const host = client.stream(`lody-session:${id}`);
      const marker = { table: 'lody_dispatch_checkpoint_v1', key: new Uint8Array() };
      const damaged = {
        table: 'lody_history_inspection_rows_v1',
        key: Buffer.from('answer'),
        value: Buffer.from('{broken'),
      };
      await host.writeBatch([], {
        indexPuts: [
          {
            ...marker,
            value: Buffer.from(
              JSON.stringify({
                version: 2,
                inspectionVersion: 2,
                cursor: String(cursor),
                count: 2,
                token: '57d67f54-fbd7-4fce-a284-445711f1f803',
              })
            ),
          },
          {
            table: 'lody_dispatch_rows_v1',
            key: Buffer.from('question'),
            value: Buffer.from('{broken'),
          },
          damaged,
        ],
      });
      expect(await new RoostDispatchIndex(host).checkpoint(cursor, 2)).toBeUndefined();
      const reopened = await nativeFixture(id);
      expect(await reopened.backend.readDispatchHistory(['question'])).toEqual(discovery);
      const current = await new RoostDispatchIndex(host).checkpoint(cursor, 2);
      expect(current?.header).toMatchObject({ version: 3, projection: 'dispatch' });
      const [stillBroken] = await host.readIndex([{ table: damaged.table, key: damaged.key }]);
      expect(Buffer.from(stillBroken!)).toEqual(damaged.value);
      expect(await reopened.backend.readHistoryQuery()).toEqual(fields);
      const inspection = await new RoostDispatchIndex(host, 'inspection').checkpoint(cursor, 2);
      expect(inspection?.header).toMatchObject({ version: 3, projection: 'inspection' });
      expect(await new RoostDispatchIndex(host).checkpoint(cursor, 2)).toEqual(current);
      expect(await reopened.backend.readHistory()).toEqual(expected);
    } finally {
      await client.close();
    }
  });

  it('settles by ID while permission lookup and an older body page are waiting for indexes', async () => {
    const { backend } = await nativeFixture();
    for (let i = 0; i < 43; i++)
      await backend.appendHistoryTurn({ ...nativeUser(`earlier-${i}`), status: 'handled' });
    await backend.appendHistoryTurn({ ...nativeUser('question'), status: 'processing' });
    await backend.appendHistoryTurn(toolAnswer(1));
    await backend.readDispatchHistory(['question']);
    await backend.readHistoryQuery();
    const resume = createDeferred();
    const inspecting = createDeferred();
    const paging = createDeferred();
    const range = RoostDispatchIndex.prototype.range;
    const owners = RoostDispatchIndex.prototype.owners;
    vi.spyOn(RoostDispatchIndex.prototype, 'range').mockImplementationOnce(async function (
      this: RoostDispatchIndex,
      ...args
    ) {
      paging.resolve();
      await resume.promise;
      return range.apply(this, args);
    });
    vi.spyOn(RoostDispatchIndex.prototype, 'owners').mockImplementationOnce(async function (
      this: RoostDispatchIndex,
      ...args
    ) {
      inspecting.resolve();
      await resume.promise;
      return owners.apply(this, args);
    });
    const page = backend.history.readRange(0, 1);
    const permission = backend.respondPermission('absent-permission', { outcome: 'cancelled' });
    try {
      await Promise.all([inspecting.promise, paging.promise]);
      const port = backend.turnSettlement!;
      expect(
        await port.repair({
          generation: port.generation,
          inputId: 'question',
          assistantId: 'answer',
          status: 'canceled',
          cancellationReason: 'user_stop',
          endedAt: 56,
        })
      ).toEqual({ input: 'settled', replyPresent: true });
      expect(await backend.readTurn('question')).toMatchObject({ turn: { status: 'canceled' } });
      expect(await backend.readTurn('answer')).toMatchObject({
        turn: { finished: true, endedAt: 56 },
      });
    } finally {
      resume.resolve();
    }
    await expect(page).resolves.toMatchObject([{ turn: { id: 'earlier-0' } }]);
    await expect(permission).resolves.toBe(false);
  });

  it('retires a shared, blocked rebuild without waiting for its producer or publishing a stale marker', async () => {
    const { backend, doc, close } = await nativeFixture();
    await backend.appendHistoryTurn(nativeUser('question'));
    await backend.readDispatchHistory([]);
    const blocked = createDeferred();
    const joined = createDeferred();
    const resume = createDeferred();
    const finished = createDeferred();
    const rebuild = RoostDispatchIndex.prototype.rebuild;
    const checkpoint = vi
      .spyOn(RoostDispatchIndex.prototype, 'checkpoint')
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => {
        joined.resolve();
        return undefined;
      });
    vi.spyOn(RoostDispatchIndex.prototype, 'rebuild').mockImplementationOnce(
      async function (this: RoostDispatchIndex, cursor, count, pages, verify) {
        async function* held() {
          for await (const page of pages) {
            yield page;
            blocked.resolve();
            await resume.promise;
          }
        }
        try {
          return await rebuild.call(this, cursor, count, held(), verify);
        } finally {
          finished.resolve();
        }
      }
    );
    const first = backend.readDispatchHistory([]);
    await blocked.promise;
    const second = backend.readDispatchHistory([]);
    const results = Promise.allSettled([first, second]);
    await joined.promise;
    try {
      await close();
      expect(await results).toMatchObject([{ status: 'rejected' }, { status: 'rejected' }]);
      checkpoint.mockRestore();
      const reopened = await nativeFixture(doc.sessionId);
      await reopened.backend.applyHistoryAction({
        kind: 'user-status',
        turnId: 'question',
        status: 'handled',
      });
      await reopened.backend.readDispatchHistory([]);
      resume.resolve();
      await finished.promise;
      expect(await reopened.backend.readDispatchHistory(['question'])).toMatchObject([
        { id: 'question', status: 'handled' },
      ]);
    } finally {
      resume.resolve();
    }
  });

  it.each(['assistant:', 'assistant-'] as const)(
    'links a cold %s reply preceding its input without trusting the id alone',
    async (prefix) => {
      const before = await nativeFixture();
      const replyId = prefix + 'late';
      await before.backend.appendHistoryTurn({
        ...nativeAssistant(replyId),
        userTurnId: 'late',
        finished: true,
      });
      await before.backend.appendHistoryTurn({
        ...nativeAssistant(prefix + 'other'),
        userTurnId: 'unrelated',
        finished: true,
      });
      for (const id of ['late', 'other'])
        await before.backend.appendHistoryTurn({ ...nativeUser(id), status: 'failed' });
      await before.backend.appendHistoryTurn({
        ...nativeAssistant('notice'),
        role: 'system',
        finished: true,
      });
      for (let i = 0; i < 41; i++)
        await before.backend.appendHistoryTurn({ ...nativeUser('other-' + i), status: 'handled' });
      await before.close();
      const { backend, close } = await nativeFixture(before.doc.sessionId);
      const rebuild = blockRebuild();
      const inspection = backend.readHistoryQuery();
      try {
        await Promise.race([
          rebuild.entered,
          inspection.then(() => {
            throw new Error('Expected blocked inspection');
          }),
        ]);
        const expected = ['late', replyId, 'notice'];
        const read = async (id: string) =>
          (await backend.turnSettlement?.readOutput(id))?.map((t) => t.id);
        expect(await read('late')).toEqual(expected);
        expect(await read('other')).toEqual(['other', 'notice']);
        rebuild.resume();
        await inspection;
        expect((await backend.readTurnOutput('late')).map((t) => t.id)).toEqual(expected);
        expect((await backend.readTurnOutput('other')).map((t) => t.id)).toEqual([
          'other',
          'notice',
        ]);
      } finally {
        rebuild.resume();
        await Promise.allSettled([inspection]);
        await close();
      }
    }
  );

  it('reads a cold delegated result and its failure notices while inspection is rebuilding', async () => {
    const before = await nativeFixture();
    await before.backend.appendHistoryTurn({ ...nativeUser('failed'), status: 'failed' });
    for (let i = 0; i < 41; i++)
      await before.backend.appendHistoryTurn({ ...nativeUser('other-' + i), status: 'handled' });
    await before.backend.appendHistoryTurn({
      ...nativeAssistant('first'),
      userTurnId: 'failed',
      finished: true,
    });
    await before.backend.appendHistoryTurn({
      ...nativeAssistant('second'),
      userTurnId: 'failed',
      finished: true,
    });
    await before.backend.appendHistoryTurn({
      ...nativeAssistant('notice'),
      role: 'system',
      finished: true,
    });
    const expected = await before.backend.readTurnOutput('failed');
    expect(expected.map((turn) => turn.id)).toEqual(['failed', 'first', 'notice']);
    await before.close();
    const { backend, close } = await nativeFixture(before.doc.sessionId);
    const rebuild = blockRebuild();
    const inspection = backend.readHistoryQuery();
    try {
      await Promise.race([
        rebuild.entered,
        inspection.then(() => {
          throw new Error('Expected blocked inspection');
        }),
      ]);
      expect(await backend.turnSettlement?.readOutput('failed')).toEqual(expected);
    } finally {
      rebuild.resume();
      await inspection;
      await close();
    }
  });

  it('keeps dispatch usable when Native rejects a tool-owner batch after a partial rebuild', async () => {
    const { backend } = await nativeFixture();
    await backend.appendHistoryTurn({ ...nativeUser('question'), status: 'processing' });
    await backend.appendHistoryTurn(toolAnswer(2230));
    await backend.readHistoryQuery();
    const rebuild = RoostDispatchIndex.prototype.rebuild;
    vi.spyOn(RoostDispatchIndex.prototype, 'checkpoint').mockResolvedValueOnce(undefined);
    const fault = vi
      .spyOn(RoostDispatchIndex.prototype, 'rebuild')
      .mockImplementationOnce(async function (this: RoostDispatchIndex, ...args) {
        // The generation wraps the stream in a Proxy. Intercept the underlying
        // method so the wrapper still enforces the native receipt contract.
        const stream: RoostNodeStream = Object.getPrototypeOf(this.host);
        const commit = stream.compareAndWriteIndex;
        let wroteOwners = false;
        const blocked = vi
          .spyOn(stream, 'compareAndWriteIndex')
          .mockImplementation(async function (this: RoostNodeStream, expected, changes, options) {
            const hasOwners = changes.some(
              (row) => row.table === 'lody_history_tool_owners_v2' && row.value !== null
            );
            if (hasOwners && wroteOwners) throw new RoostHostError('storage');
            const applied = await commit.call(this, expected, changes, options);
            if (applied && hasOwners) wroteOwners = true;
            return applied;
          });
        try {
          return await rebuild.apply(this, args);
        } finally {
          blocked.mockRestore();
        }
      });
    try {
      await expect(backend.readHistoryQuery()).rejects.toMatchObject({ code: 'storage' });
      await backend.applyHistoryAction({ kind: 'finish-assistant', turnId: 'answer', endedAt: 83 });
      await backend.applyHistoryAction({
        kind: 'user-status',
        turnId: 'question',
        status: 'handled',
      });
      expect(await backend.readDispatchHistory(['question'])).toMatchObject([
        { id: 'question', status: 'handled' },
        { id: 'answer', endedAt: 83 },
      ]);
    } finally {
      fault.mockRestore();
    }
    expect((await backend.readTurnOutput('question')).at(-1)?.items).toHaveLength(2230);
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
      const index = new RoostDispatchIndex(stream, 'inspection');
      const successor = new RoostDispatchIndex(stream, 'inspection');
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
          inspection: () => inspectHistoryEntry(answer),
          segments: [{ turnId: 'a'.repeat(32), segmentId: 'primary' }],
        },
      ]);

      const table = 'lody_history_tool_owners_v2';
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
      const observer = new RoostDispatchIndex(stream, 'inspection');
      expect(successor.current()).toBeDefined();
      expect(await observer.checkpoint(0n, 0)).toEqual(successor.current());
      expect(await stream.scanIndex(table, new Uint8Array(), 1n)).toEqual([]);
    } finally {
      await client.close();
    }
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
      this: RoostDispatchIndex,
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
        inspection: () => inspectHistoryEntry(nativeUser('dispatch-index-fence')),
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
