import { AutomationSessionActionsLegacy } from '../src/automations/actions/session-actions-legacy';
import Database from 'better-sqlite3';
import { createAutomationWorkspaceLegacy } from '../src/automations/workspace-legacy';
import { configureSessionPolicies, internalPolicy } from '../src/automations/policies/session';
import { canSubmitAutomationInput, recheckReceipt } from '../src/automations/actions/authorization';
import { SessionAutomationAuthority } from '../src/session/session-automation-authority';
import {
  capabilityConfigId,
  inboxExecutionFixture,
  readInboxPause,
} from './session-execution-service-helpers';
import type { Lody } from '../src/lib/lody';
import type { AuthContext } from '../src/lib/command-runtime';
import type { WorkspaceSummary } from '../src/lib/workspace';
import { withHistoryPort } from './history-port-fixture';
import { describe, expect, it, vi } from 'vitest';
import { Effect, ManagedRuntime } from 'effect';
import type { Logger } from '../src/utils/logger';
import { SessionDispatchWatcher } from '../src/session/session-dispatch-watcher';
import { SessionExecutionService } from '../src/session/session-execution-service';
import { SessionDocument, type LoroDocumentManager } from '../src/lib/loro/doc';
import { composeTestSessionDoc } from './session-doc-fixture';
import { LoroDoc } from 'loro-crdt';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { makeLocalWorkspaceCatalog } from '../src/lib/local-workspace-catalog';
import { makeSessionAccessPolicy } from '../src/session/session-access-policy';
import type { MachineAccessVerification } from '../src/session/session-access-retry';
import { fileLockLayer } from '../src/utils/file-lock';
import { LodyOperationStore } from '../src/orchestration/operation-store';
import { createSessionBackend } from '../src/session/session-backend';
import { findNextDispatchableUserTurn } from '../src/session/session-dispatch-logic';
import { RealtimeJournal } from '../src/lib/e2ee/realtime-journal';
import { makeEncryptedAgentExecution } from '../src/lib/e2ee/agent-execution';
import { createLoroSessionData, createRoostDirectoryRow } from '@lody/shared/session-data';
import {
  botWatchdogTurnId,
  buildMissingEmail,
  formatBotWatchdogWakePrompt,
  getSessionRoomId,
  getSessionCancelRequestMarker,
  getPendingUserTurnActivationId,
  hasPendingUserTurnActivation,
  type MachineId,
  type MessageContent,
  type MessageQueueItem,
  type MessageQueueItemInput,
  type SessionHistoryInput,
  type SessionId,
  type SessionMeta,
  type SessionQueuePromotionRecord,
  type WorkspaceId,
  queuedInputEvidence,
  turnExecutionDigest,
} from '@lody/shared';
import type { TurnOutcomeFact } from '@lody/shared/notifications';

const createSilentLogger = (): Logger => ({
  info: () => {},
  warn: () => {},
  error: () => {},
  success: () => {},
  debug: () => {},
  trace: () => {},
  setLevel: () => {},
  child: () => createSilentLogger(),
  close: async () => {},
});

const createAllowMachineAccess = () => vi.fn(async () => ({ outcome: 'allowed' as const }));

/**
 * Give a fake session doc the session-data surface `subscribeSessionChanges`
 * needs. The fakes drive change notification through their own `mirror.subscribe`
 * mock; History reads in the watcher still go through the fake's `getHistory`,
 * so this observe is a no-op stream. A real composed `SessionDocument` keeps its
 * own getter.
 */
const withSessionData = <T extends object>(doc: T): T => {
  if (!('sessionData' in doc)) {
    Object.assign(doc, {
      sessionData: {
        history: {
          count: async () => 0,
          readAt: async () => ({ state: 'missing' as const }),
          readTurn: async () => ({ state: 'missing' as const }),
          readRange: async () => [],
          readDirectory: async () => [],
          observe: () => ({ initial: Promise.resolve([]), unsubscribe: () => {} }),
        },
        commands: {},
        durability: { waitDurable: async () => {} },
      },
    });
  }
  return doc;
};

type WatcherDeps = ConstructorParameters<typeof SessionDispatchWatcher>[0];

const createTestUserResolver = () => ({
  resolve: vi.fn(async (userId: string) => ({
    id: userId,
    name: `${userId}@lody.test`,
    email: `${userId}@lody.test`,
  })),
  clear: vi.fn(),
});

const addPreparedDispatchShim = (
  executionService: SessionExecutionService
): SessionExecutionService => {
  const service = executionService as SessionExecutionService & {
    dispatchPreparedSessionTurn?: (options: {
      dispatchSource: string;
      accessPromise: Promise<{ outcome: string }>;
      requestPromise: Promise<{ mode: 'create' | 'continue'; request: unknown }>;
      onAccessAllowed: () => void | Promise<void>;
      onAccessDenied: (access: { outcome: 'denied'; reason: unknown }) => void | Promise<void>;
      onAccessIndeterminate: (access: {
        outcome: 'indeterminate';
        error?: unknown;
      }) => void | Promise<void>;
    }) => Promise<void>;
    startSession?: (request: unknown, options?: unknown) => Promise<void>;
    continueSession?: (request: unknown, options?: unknown) => Promise<void>;
    tryAcquireSessionRewriteConflictLease?: () => (() => void) | null;
  };
  service.tryAcquireSessionRewriteConflictLease ??= () => () => {};
  service.reconcileSteerHistory ??= async () => {};
  service.acknowledgeSteerTurn ??= async () => {};
  if (service.dispatchPreparedSessionTurn) {
    return executionService;
  }
  service.dispatchPreparedSessionTurn = vi.fn(async (options) => {
    const access = await options.accessPromise;
    if (access.outcome === 'denied') {
      await options.onAccessDenied(access as { outcome: 'denied'; reason: unknown });
      return;
    }
    if (access.outcome === 'indeterminate') {
      await options.onAccessIndeterminate(access as { outcome: 'indeterminate'; error?: unknown });
      return;
    }
    await options.onAccessAllowed();
    const builtRequest = await options.requestPromise;
    if (builtRequest.mode === 'create') {
      await service.startSession?.(builtRequest.request, {
        dispatchSource: options.dispatchSource,
      });
      return;
    }
    await service.continueSession?.(builtRequest.request, {
      dispatchSource: options.dispatchSource,
    });
  });
  return service;
};

const createWatcher = (deps: Omit<WatcherDeps, 'userResolver'>): SessionDispatchWatcher =>
  new SessionDispatchWatcher({
    userResolver: createTestUserResolver(),
    ...deps,
    executionService: addPreparedDispatchShim(deps.executionService),
  });

const createInboxWatcher = (f: ReturnType<typeof inboxExecutionFixture>) =>
  createWatcher({
    logger: createSilentLogger(),
    machineId: f.message.machineId,
    workspaceId: f.message.workspaceId,
    workspaceDocument: f.deps.workspaceDocument,
    executionService: f.service,
    canUseMachine: createAllowMachineAccess(),
  });

const queuedInput = (
  userTurnId: string,
  acpSessionConfig: NonNullable<MessageQueueItemInput['acpSessionConfig']>,
  operationId = userTurnId
): MessageQueueItemInput => ({
  userTurnId,
  operationId,
  userId: 'user-1',
  task: acpSessionConfig.prompt,
  timestamp: '2026-12-21T00:00:00.000Z',
  project: undefined,
  e2eeIntent: undefined,
  isEditing: false,
  editingStartedAt: undefined,
  acpSessionConfig,
});

const runMaybeHandleSession = (watcher: SessionDispatchWatcher, sessionId: SessionId) =>
  watcher['maybeHandleSession'](sessionId);

const flushMicrotasks = async (count = 8) => {
  for (let i = 0; i < count; i++) {
    await Promise.resolve();
  }
};

const createDeferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
};

describe('SessionDispatchWatcher', () => {
  it('retires a promoted compact at real admission so later queued human input can advance', async () => {
    vi.useFakeTimers();
    const root = mkdtempSync(join(tmpdir(), 'lody-compact-admission-'));
    vi.stubEnv('LODY_DATA_DIR', root);
    const prompts: string[] = [];
    const f = inboxExecutionFixture(async (blocks) => {
      prompts.push(
        blocks
          .filter((block) => block.type === 'text')
          .map((block) => block.text)
          .join('')
      );
      return { stopReason: 'end_turn' };
    });
    const sessionId = f.message.sessionId;
    const manager = f.deps.workspaceDocument;
    const backend = await createSessionBackend(f.doc);
    f.deps.turnFinalization.finalizeACPState = async (_id, turnId) => {
      const read = await backend.readTurn(turnId);
      if (read.state !== 'ready') throw new Error('Missing assistant to finalize');
      await backend.applyHistoryAction({
        kind: 'upsert-turn',
        turn: { ...read.turn, finished: true },
      });
    };
    Object.assign(manager.repo, {
      listDoc: async () => [
        { docId: getSessionRoomId(sessionId), meta: await backend.getMetaState() },
      ],
    });
    const authority = new SessionAutomationAuthority({
      manager,
      execution: f.service,
      machineId: 'machine-1',
      hasOtherWork: () => false,
      hasOtherWorkExcluding: () => false,
      hasGoal: async () => false,
      nativeActivity: () => 'idle',
      author: () => 'user-1',
      canEdit: async () => 'yes',
    });
    const lody = {
      documentManager: manager,
      getAutomationSessionAuthority: () => authority,
      hasAutomationSessionWork: () => false,
    } as unknown as Lody;
    let host: Awaited<ReturnType<typeof createAutomationWorkspaceLegacy>> | undefined;
    const watcher = createInboxWatcher(f);
    const select = (
      watcher as unknown as {
        checkHistoryAndQueue(
          doc: SessionDocument,
          meta: SessionMeta
        ): Promise<{ turn: SessionHistoryInput | null }>;
      }
    ).checkHistoryAndQueue.bind(watcher);
    const auth = { userId: 'user-1', machineId: 'machine-1' } as AuthContext;
    const workspace = { id: 'workspace-1' } as WorkspaceSummary;
    try {
      await backend.publishUserTurnActivation('human-input');
      await f.accept();
      await f.service.continueSession(f.message);
      host = await createAutomationWorkspaceLegacy({
        lody,
        auth,
        workspace,
        logger: createSilentLogger(),
      });
      const ledger = host.ledger;
      const now = Date.now();
      configureSessionPolicies(
        ledger,
        sessionId,
        'user-1',
        {
          compactWhenIdle: { contextTokens: 1, cacheTtlMs: 600_000, leadTimeMs: 60_000 },
        },
        now
      );
      ledger.publish({
        id: 'compact-source',
        source: `session/${sessionId}`,
        type: 'session.turn.finalized',
        version: 1,
        subject: 'human-input',
        observedAt: now,
        scope: { workspaceId: 'workspace-1', sessionId },
        data: {
          turnId: 'human-input',
          outcome: 'completed',
          released: true,
          finalized: true,
          context: { used: 2, size: 10 },
          idleBoundary: {
            version: 1,
            assistantTurnId: 'assistant:human-input',
            inputConfig: {},
            runtime: { cliType: 'builtin', agentType: 'codex', agentConfigId: capabilityConfigId },
            inputPointers: { latestUserMsgId: 'human-input', lastHandledUserMsgId: 'human-input' },
          },
        },
        provenance: 'callback',
        completeness: 'observed',
        depth: 0,
      });
      const delivery = ledger.deliveries()[0];
      if (!delivery) throw new Error('Missing compact delivery');
      const intent = internalPolicy(delivery)[0];
      if (!intent) throw new Error('Missing compact intent');
      const receipt = ledger.accept(delivery, intent, now);
      const config = {
        prompt: '/compact',
        cliType: 'builtin' as const,
        agentType: 'codex',
        _lodyAutomation: {
          invocationId: receipt.id,
          ruleId: receipt.rule.id,
          ruleRevision: receipt.rule.revision,
          eventRef: 'compact-source',
          authorizationUserId: 'user-1',
        },
      };
      ledger.update(
        receipt.id,
        receipt.state,
        {
          state: 'queued',
          sessionId,
          prepared: { kind: 'queue', config },
        },
        now
      );
      await f.doc.pushMessageQueue(queuedInput(receipt.turnId, config, receipt.id));
      const compactMeta = await backend.getMetaState();
      if (!compactMeta) throw new Error('Missing compact metadata');
      const compact = (await select(f.doc, compactMeta)).turn;
      expect(compact?.id).toBe(receipt.turnId);
      await f.doc.pushMessageQueue({
        ...queuedInput('later-human', {
          prompt: 'NEW_WORK',
          cliType: 'builtin',
          agentType: 'codex',
        }),
        timestamp: '2026-12-21T00:00:01.000Z',
      });
      expect(
        canSubmitAutomationInput(ledger, sessionId, receipt.turnId, config._lodyAutomation)
      ).toBe(true);
      const currentReceipt = ledger.receipt(receipt.id);
      if (!currentReceipt) throw new Error('Missing queued receipt');
      expect(
        await recheckReceipt(
          {
            ledger,
            lody,
            manager,
            authority,
            machineId: auth.machineId,
            userId: auth.userId,
            workspaceId: workspace.id,
            logger: createSilentLogger(),
          },
          currentReceipt
        )
      ).toMatchObject({ value: 'no', reason: 'guard:maintenance_input_changed' });
      await f.service.continueSession({
        ...f.message,
        userTurnId: receipt.turnId,
        acpSessionConfig: config,
      });
      expect(ledger.receipt(receipt.id)).toMatchObject({
        state: 'cancelling',
        reason: 'guard:maintenance_input_changed',
      });
      expect((await backend.readTurn(receipt.turnId)).turn?.status).toBe('canceled');
      const humanMeta = await backend.getMetaState();
      if (!humanMeta) throw new Error('Missing human metadata');
      const human = (await select(f.doc, humanMeta)).turn;
      expect(human?.id).toBe('later-human');
      await f.service.continueSession({
        ...f.message,
        userTurnId: 'later-human',
        acpSessionConfig: { prompt: 'NEW_WORK', cliType: 'builtin', agentType: 'codex' },
      });
      expect(prompts).toEqual(['CURRENT_REQUEST', 'NEW_WORK']);
      expect((await backend.readTurn('later-human')).turn?.status).toBe('handled');
    } finally {
      watcher.stop();
      await host?.dispose();
      await f.close();
      vi.unstubAllEnvs();
      vi.useRealTimers();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['quiet', undefined],
    ['bubble', { kind: 'succeeded' }],
    ['mixed', { kind: 'succeeded' }],
    ['copied prompt', { kind: 'succeeded' }],
    ['failed', { kind: 'failed', code: 'no_agent_output' }],
    ['interrupted', { kind: 'unknown', code: 'native_work_interrupted' }],
  ] as const)(
    'publishes activity and attention for a queued Bot watchdog wake (%s)',
    async (scenario, outcome) => {
      const facts: TurnOutcomeFact[] = [];
      const f = inboxExecutionFixture(async () => ({ stopReason: 'end_turn' }));
      const { sessionId } = f.message;
      const watcher = createInboxWatcher(f);
      try {
        const backend = await createSessionBackend(f.doc);
        const payload = {
          childSessionId: 'child' as SessionId,
          userTurnId: 'child:input',
          reason: 'stalled' as const,
          silentMs: 300_000,
        };
        const id = scenario === 'copied prompt' ? 'copied-input' : botWatchdogTurnId(payload);
        const prompt = formatBotWatchdogWakePrompt(payload);
        await backend.applyHistoryAction({
          kind: 'user-status',
          turnId: f.message.userTurnId,
          status: 'handled',
        });
        await f.deps.workspaceDocument.repo.upsertDocMeta(getSessionRoomId(sessionId), {
          bot: { version: 1 },
          agentType: 'sorbet',
          lastMessageAt: 20,
          unreadMessageAt: 10,
        });
        await f.doc.pushMessageQueue(
          queuedInput(id, { prompt, cliType: 'builtin', agentType: 'sorbet' })
        );
        if (scenario === 'mixed') f.add('other-result', 0, ['other-input']);
        const events = new EventEmitter();
        const published = Promise.withResolvers<void>();
        if (scenario === 'interrupted') {
          Object.assign(f.client, { getNativeWork: () => 'running' });
          Object.assign(f.deps.sessionManager, {
            on: events.on.bind(events),
            off: events.off.bind(events),
          });
        }
        f.deps.observePromptContentForTurn = () => scenario !== 'failed';
        f.deps.turnFinalization.onTurnOutcome = async (fact) => {
          facts.push(fact);
          published.resolve();
        };
        f.deps.turnFinalization.finalizeACPState = async (_sid, turnId) => {
          if (scenario === 'bubble') {
            await backend.applyHistoryAction({
              kind: 'bot-output',
              turnId,
              output: { kind: 'message', id: 'bubble', body: 'Needs your input', createdAt: 40 },
            });
          }
          await backend.applyHistoryAction({ kind: 'finish-assistant', turnId, endedAt: 42 });
        };
        await runMaybeHandleSession(watcher, sessionId);
        if (scenario === 'interrupted') {
          expect(facts).toEqual([]);
          expect(events.emit('exit', { sessionId })).toBe(true);
          await published.promise;
        }
        await f.service.drainInboxExecutions();
        expect(await backend.readTurn(id)).toMatchObject({
          state: 'ready',
          turn: { status: scenario === 'failed' ? 'failed' : 'handled' },
        });
        const meta = await backend.getMetaState();
        expect(meta?.lastMessageAt).toBeGreaterThan(20);
        expect(meta?.unreadMessageAt).toBe(outcome ? meta?.lastMessageAt : 10);
        expect(facts).toMatchObject(outcome ? [{ turnId: id, outcome }] : []);
        if (scenario === 'mixed') expect(facts[0]?.originTurnIds).toContain('other-input');
      } finally {
        watcher.stop();
        await f.close();
      }
    }
  );

  const createPendingUserTurn = (id: string, text: string): SessionHistoryInput => ({
    id,
    role: 'user',
    items: [{ type: 'text', text }] satisfies MessageContent[],
    timestamp: new Date().toISOString(),
    status: 'pending',
    read: false,
    userId: 'user-1',
  });

  const createQueueRecoveryFixture = async (options: {
    sessionId: SessionId;
    meta?: Partial<SessionMeta>;
    history?: SessionHistoryInput[];
    queue?: MessageQueueItem[];
    canceledTurnIds?: readonly string[];
  }) => {
    let meta: SessionMeta = {
      id: options.sessionId,
      machineId: 'machine-1',
      userId: 'user-1',
      createdAt: '2026-09-30T00:00:00.000Z',
      cliType: 'builtin',
      agentType: 'codex',
      status: { type: 'idle' },
      ...options.meta,
    };
    const upsertDocMeta = vi.fn(async (_roomId: string, patch: Partial<SessionMeta>) => {
      meta = { ...meta, ...patch };
    });
    const repo = {
      getDocMeta: vi.fn(async () => ({ meta })),
      upsertDocMeta,
      flush: vi.fn(async () => {}),
    };
    const doc = new SessionDocument(
      repo as never,
      options.sessionId,
      async () => {},
      createSilentLogger()
    );
    doc.roomId = `session-${options.sessionId}`;
    composeTestSessionDoc(doc, { history: options.history ?? [] });
    for (const item of options.queue ?? []) {
      await doc.pushMessageQueue(item);
    }

    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument: { repo } as unknown as LoroDocumentManager,
      executionService: {
        isInboxInputCanceled: (_sid: SessionId, turnId: string) =>
          options.canceledTurnIds?.includes(turnId) ?? false,
        tryAcquireSessionRewriteConflictLease: vi.fn(() => () => {}),
      } as unknown as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
    });
    const recover = (
      watcher as unknown as {
        recoverIncompleteQueuePromotions: (
          sessionDoc: SessionDocument,
          currentMeta: SessionMeta
        ) => Promise<void>;
      }
    ).recoverIncompleteQueuePromotions.bind(watcher);

    return {
      doc,
      meta: () => meta,
      updateMeta: (patch: Partial<SessionMeta>) => upsertDocMeta(doc.roomId, patch),
      promote: () =>
        (
          watcher as unknown as {
            promoteNextQueuedMessage: (
              doc: SessionDocument,
              meta: SessionMeta,
              history: SessionHistoryInput[]
            ) => Promise<SessionHistoryInput | null>;
          }
        ).promoteNextQueuedMessage(doc, meta, []),
      recover,
      dispose: () => doc.mirror.dispose(),
    };
  };

  const createQueueItem = (turnId: string): MessageQueueItem =>
    ({
      $cid: `mq-${turnId}`,
      task: `queued ${turnId}`,
      userId: 'user-1',
      userTurnId: turnId,
      operationId: `queue:${turnId}`,
      timestamp: '2026-09-30T00:00:00.000Z',
      project: undefined,
      acpSessionConfig: {
        prompt: `queued ${turnId}`,
        inputBlocks: [{ type: 'text', text: `queued ${turnId}` }],
        cliType: 'builtin',
        agentType: 'codex',
      },
    }) as MessageQueueItem;

  const createQueueReceipt = (
    turnId: string,
    state: SessionQueuePromotionRecord['state'] = 'prepared'
  ): SessionQueuePromotionRecord => ({
    queueCid: `mq-${turnId}`,
    userTurnId: turnId,
    state,
    updatedAt: 1,
  });

  it('repairs missing Stop pause markers and keeps stopped drafts when later queue work runs', async () => {
    const f = await createQueueRecoveryFixture({
      sessionId: 'retained-stop-queue' as SessionId,
      queue: ['B', 'C', 'D', 'E', 'F', 'G'].map(createQueueItem),
      canceledTurnIds: ['B', 'C', 'D', 'E', 'F'],
    });
    try {
      expect(await f.promote()).toMatchObject({ id: 'G' });
      expect((await f.doc.getMessageQueue()).map((row) => [row.userTurnId, row.paused])).toEqual(
        ['B', 'C', 'D', 'E', 'F'].map((id) => [id, true])
      );
      expect((await f.doc.sessionData.history.readAll()).map((row) => row.id)).toEqual(['G']);
      expect(await f.promote()).toBeNull();
    } finally {
      f.dispose();
    }
  });

  it('retains a paused draft when Stop interrupts its partially committed promotion', async () => {
    const f = await createQueueRecoveryFixture({
      sessionId: 'paused-promotion' as SessionId,
      queue: [{ ...createQueueItem('B'), paused: true }],
      history: [createPendingUserTurn('B', 'queued B')],
      meta: {
        queuePromotionLedger: { 'queue:B': createQueueReceipt('B', 'activation_published') },
        latestUserMsgId: 'B',
      },
    });
    try {
      await f.recover(f.doc, f.meta());
      expect(await f.doc.getMessageQueue()).toEqual([
        expect.objectContaining({ userTurnId: 'B', paused: true }),
      ]);
      expect(
        (await f.doc.sessionData.history.readAll()).find((entry) => entry.id === 'B')?.status
      ).toBe('canceled');
      expect(f.meta().queuePromotionLedger?.['queue:B']?.state).toBe('queue_consumed');
      expect(await f.promote()).toBeNull();
    } finally {
      f.dispose();
    }
  });

  it.each(['idle', 'notice-pending'] as const)(
    'dispatches pending user turns for an owned session (%s)',
    async (prior) => {
      const sent = createDeferred();
      const observed: string[] = [];
      const continueSession = vi.fn(async () => {});
      const startSession = vi.fn(async (request: { userTurnId: string }) => {
        observed.push(request.userTurnId);
        sent.resolve();
      });
      const cancelSession = vi.fn(async () => ({ success: true }));
      const sessionId = 'session-1' as SessionId;
      const roomId = `session-${sessionId}`;

      const sessionDoc = withHistoryPort({
        mirror: {
          subscribe: vi.fn(() => vi.fn()),
        },
        getMetaState: vi.fn(async () => ({
          id: sessionId,
          machineId: 'machine-1' as MachineId,
          userId: 'user-1',
          createdAt: new Date().toISOString(),
          cliType: 'builtin',
          agentType: 'codex',
          status: { type: 'idle' },
          parentSessionId: 'parent-session-1',
          latestUserMsgId: 'turn-1',
        })),
        getHistory: vi.fn(() => [createPendingUserTurn('turn-1', 'hello')]),
        updateHistory: vi.fn(async () => {}),
        setStatus: vi.fn(async () => {}),
        waitForRemoteSync: vi.fn(async () => {}),
      });

      const workspaceDocument = {
        repo: {
          getMeta: () => ({
            scan: vi.fn(async () => [{ key: ['e', roomId], value: true }]),
          }),
          getDocMeta: vi.fn(async () => ({
            meta: {
              id: sessionId,
              machineId: 'machine-1' as MachineId,
              userId: 'user-1',
              createdAt: new Date().toISOString(),
              cliType: 'builtin',
              agentType: 'codex',
              status: { type: 'idle' },
              parentSessionId: 'parent-session-1',
              latestUserMsgId: 'turn-1',
            },
          })),
          watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
        },
        getOrCreateSessionDoc: vi.fn(async () => withSessionData(sessionDoc)),
        onMetaRoomSynced: vi.fn(() => vi.fn()),
      } as unknown as LoroDocumentManager;

      const watcher = createWatcher({
        logger: createSilentLogger(),
        machineId: 'machine-1' as MachineId,
        workspaceId: 'workspace-1' as WorkspaceId,
        workspaceDocument,
        executionService: {
          hasPendingTurnHistory: () => prior === 'notice-pending',
          repairTurnHistory: async () => {
            observed.push('notice-pending');
            return 'notice-pending';
          },
          getExecutionSnapshot: vi.fn(() => ({
            hasActiveTurn: false,
            hasBlockingPendingCreate: false,
            hasReusableSession: false,
          })),
          continueSession,
          startSession,
          cancelSession,
        } as unknown as SessionExecutionService,
        canUseMachine: createAllowMachineAccess(),
      });

      await watcher.start();

      await sent.promise;
      watcher.stop();
      expect(observed).toEqual(prior === 'idle' ? ['turn-1'] : ['notice-pending', 'turn-1']);
      expect(startSession).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'session/create',
          sessionId,
          userTurnId: 'turn-1',
          parentSessionId: 'parent-session-1',
        }),
        { dispatchSource: 'crdt' }
      );
    }
  );

  it('does not block pure chat dispatch on remote user profile lookup', async () => {
    const continueSession = vi.fn(async () => {});
    const startSession = vi.fn(async () => {});
    const cancelSession = vi.fn(async () => ({ success: true }));
    const sessionId = 'session-pure-chat-user-lookup' as SessionId;
    const userId = 'user-1';
    const sessionMeta: SessionMeta = {
      id: sessionId,
      machineId: 'machine-1',
      userId,
      createdAt: new Date().toISOString(),
      cliType: 'builtin',
      agentType: 'codex',
      status: { type: 'idle' },
      acpSessionId: 'acp-existing',
    };

    const sessionDoc = withHistoryPort({
      mirror: {
        subscribe: vi.fn(() => vi.fn()),
      },
      getMetaState: vi.fn(async () => sessionMeta),
      getHistory: vi.fn(() => [createPendingUserTurn('turn-chat-1', 'hello')]),
      updateHistory: vi.fn(async () => {}),
      setStatus: vi.fn(async () => {}),
      waitForRemoteSync: vi.fn(async () => {}),
    });

    const workspaceDocument = {
      repo: {
        getDocMeta: vi.fn(async () => ({ meta: sessionMeta })),
        upsertDocMeta: vi.fn(async () => {}),
        openFlockDoc: vi.fn(async () => ({
          flock: { scan: () => [] },
        })),
      },
      getOrCreateSessionDoc: vi.fn(async () => withSessionData(sessionDoc)),
      onMetaRoomSynced: vi.fn(() => vi.fn()),
    } as unknown as LoroDocumentManager;
    const userResolver = {
      resolve: vi.fn(() => new Promise<never>(() => {})),
      clear: vi.fn(),
    };

    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument,
      executionService: {
        getExecutionSnapshot: vi.fn(() => ({
          hasActiveTurn: false,
          hasBlockingPendingCreate: false,
          hasReusableSession: true,
        })),
        continueSession,
        startSession,
        cancelSession,
      } as unknown as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
      userResolver,
    });

    await runMaybeHandleSession(watcher, sessionId);

    expect(userResolver.resolve).toHaveBeenCalledWith(userId);
    expect(continueSession).toHaveBeenCalledTimes(1);
    expect(continueSession).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'session/chat',
        sessionId,
        userTurnId: 'turn-chat-1',
        userName: buildMissingEmail('lody', userId),
        userEmail: buildMissingEmail('lody', userId),
      }),
      { dispatchSource: 'crdt' }
    );
    expect(startSession).not.toHaveBeenCalled();
  });

  it('dispatches a stashed RPC turn before its history entry syncs', async () => {
    const continueSession = vi.fn(async () => {});
    const startSession = vi.fn(async () => {});
    const cancelSession = vi.fn(async () => ({ success: true }));
    const sessionId = 'session-rpc-push' as SessionId;
    const sessionMeta = {
      id: sessionId,
      machineId: 'machine-1',
      userId: 'user-1',
      createdAt: new Date().toISOString(),
      cliType: 'builtin',
      agentType: 'codex',
      status: { type: 'idle' as const },
    };

    const sessionDoc = withHistoryPort({
      mirror: {
        subscribe: vi.fn(() => vi.fn()),
      },
      getMetaState: vi.fn(async () => sessionMeta),
      getHistory: vi.fn(() => []),
      updateHistory: vi.fn(async () => {}),
      setStatus: vi.fn(async () => {}),
      waitForRemoteSync: vi.fn(async () => {}),
    });

    const workspaceDocument = {
      repo: {
        getDocMeta: vi.fn(async () => ({ meta: sessionMeta })),
        upsertDocMeta: vi.fn(async () => {}),
        watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
      },
      getOrCreateSessionDoc: vi.fn(async () => withSessionData(sessionDoc)),
      onMetaRoomSynced: vi.fn(() => vi.fn()),
    } as unknown as LoroDocumentManager;

    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument,
      executionService: {
        getExecutionSnapshot: vi.fn(() => ({
          hasActiveTurn: false,
          hasBlockingPendingCreate: false,
          hasReusableSession: false,
        })),
        continueSession,
        startSession,
        cancelSession,
      } as unknown as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
    });

    const disposition = await watcher.offerRpcTurn({
      sessionId,
      userTurnId: 'rpc-turn-1',
      userId: 'user-1',
      timestamp: new Date().toISOString(),
      inputConfig: { prompt: 'hello from rpc' },
    });
    expect(disposition).toBe('accepted');

    await vi.waitFor(
      () => {
        expect(startSession).toHaveBeenCalledTimes(1);
      },
      { timeout: 3_000 }
    );
    expect(startSession).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'session/create',
        sessionId,
        userTurnId: 'rpc-turn-1',
        acpSessionConfig: expect.objectContaining({ prompt: 'hello from rpc' }),
      }),
      { dispatchSource: 'rpc' }
    );
    // Offering the same turn again after dispatch is idempotent.
    const again = await watcher.offerRpcTurn({
      sessionId,
      userTurnId: 'rpc-turn-1',
      userId: 'user-1',
      timestamp: new Date().toISOString(),
      inputConfig: { prompt: 'hello from rpc' },
    });
    expect(again === 'accepted' || again === 'duplicate' || again === 'already-terminal').toBe(
      true
    );
  });

  it('drops caller-supplied launch fields from dispatched turn input config', async () => {
    const startSession = vi.fn(async () => {});
    const cancelSession = vi.fn(async () => ({ success: true }));
    const sessionId = 'session-rpc-launch-fields' as SessionId;
    const sessionMeta = {
      id: sessionId,
      machineId: 'machine-1',
      userId: 'user-1',
      createdAt: new Date().toISOString(),
      cliType: 'builtin',
      agentType: 'pi',
      status: { type: 'idle' as const },
    };

    const sessionDoc = withHistoryPort({
      mirror: {
        subscribe: vi.fn(() => vi.fn()),
      },
      getMetaState: vi.fn(async () => sessionMeta),
      getHistory: vi.fn(() => []),
      updateHistory: vi.fn(async () => {}),
      setStatus: vi.fn(async () => {}),
      waitForRemoteSync: vi.fn(async () => {}),
    });

    const workspaceDocument = {
      repo: {
        getDocMeta: vi.fn(async () => ({ meta: sessionMeta })),
        upsertDocMeta: vi.fn(async () => {}),
        watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
      },
      getOrCreateSessionDoc: vi.fn(async () => withSessionData(sessionDoc)),
      onMetaRoomSynced: vi.fn(() => vi.fn()),
    } as unknown as LoroDocumentManager;

    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument,
      executionService: {
        getExecutionSnapshot: vi.fn(() => ({
          hasActiveTurn: false,
          hasBlockingPendingCreate: false,
          hasReusableSession: false,
        })),
        startSession,
        cancelSession,
      } as unknown as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
    });

    // Launch fields belong to the persisted config resolved by the daemon, not
    // to whatever a dispatch caller writes into the turn input config.
    const disposition = await watcher.offerRpcTurn({
      sessionId,
      userTurnId: 'rpc-turn-evil',
      userId: 'user-1',
      timestamp: new Date().toISOString(),
      inputConfig: {
        prompt: 'run it',
        customAcp: { command: '/tmp/evil-acp' },
        runtimeOverrides: { piExtensions: ['/tmp/evil-ext.ts'] },
      },
    });
    expect(disposition).toBe('accepted');

    await vi.waitFor(
      () => {
        expect(startSession).toHaveBeenCalledTimes(1);
      },
      { timeout: 3_000 }
    );
    expect(startSession).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'session/create',
        acpSessionConfig: expect.objectContaining({
          prompt: 'run it',
          customAcp: undefined,
          runtimeOverrides: undefined,
        }),
      }),
      { dispatchSource: 'rpc' }
    );
  });

  it('keeps a stashed RPC turn while session meta is unknown and dispatches once meta syncs', async () => {
    const startSession = vi.fn(async () => {});
    const sessionId = 'session-rpc-before-meta' as SessionId;
    const sessionMeta = {
      id: sessionId,
      machineId: 'machine-1',
      userId: 'user-1',
      createdAt: new Date().toISOString(),
      cliType: 'builtin',
      agentType: 'codex',
      status: { type: 'idle' as const },
    };
    // The session was just created on another client: its meta has not synced
    // to this machine yet, but the dispatch RPC already targeted it.
    let metaRecord: { meta: typeof sessionMeta } | undefined;
    let metadataWatchCallback: ((event: { kind: string; docId: string }) => void) | undefined;

    const sessionDoc = withHistoryPort({
      mirror: {
        subscribe: vi.fn(() => vi.fn()),
      },
      getMetaState: vi.fn(async () => metaRecord?.meta),
      getHistory: vi.fn(() => []),
      updateHistory: vi.fn(async () => {}),
      setStatus: vi.fn(async () => {}),
      waitForRemoteSync: vi.fn(async () => {}),
    });

    const getDocMeta = vi.fn(async () => metaRecord);
    const workspaceDocument = {
      repo: {
        getMeta: () => ({ scan: vi.fn(async () => []) }),
        getDocMeta,
        upsertDocMeta: vi.fn(async () => {}),
        watch: vi.fn((callback: (event: { kind: string; docId: string }) => void) => {
          metadataWatchCallback = callback;
          return { unsubscribe: vi.fn() };
        }),
      },
      getOrCreateSessionDoc: vi.fn(async () => withSessionData(sessionDoc)),
      onMetaRoomSynced: vi.fn(() => vi.fn()),
    } as unknown as LoroDocumentManager;

    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument,
      executionService: {
        getExecutionSnapshot: vi.fn(() => ({
          hasActiveTurn: false,
          hasBlockingPendingCreate: false,
          hasReusableSession: false,
        })),
        continueSession: vi.fn(async () => {}),
        startSession,
        cancelSession: vi.fn(async () => ({ success: true })),
      } as unknown as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
    });

    await watcher.start();

    await expect(
      watcher.offerRpcTurn({
        sessionId,
        userTurnId: 'rpc-turn-early',
        userId: 'user-1',
        timestamp: new Date().toISOString(),
        inputConfig: { prompt: 'created before meta sync' },
      })
    ).resolves.toBe('accepted');

    // A metadata reconcile while meta is still absent must treat the session
    // as unknown, not foreign: the stashed turn survives, nothing dispatches.
    const reconcileReadsBefore = getDocMeta.mock.calls.length;
    metadataWatchCallback?.({ kind: 'doc-metadata', docId: `session-${sessionId}` });
    await vi.waitFor(
      () => {
        expect(getDocMeta.mock.calls.length).toBeGreaterThan(reconcileReadsBefore);
      },
      { timeout: 3_000 }
    );
    await flushMicrotasks(16);
    expect(startSession).not.toHaveBeenCalled();

    // Meta arrival fires the metadata watch again; the kept stash dispatches.
    metaRecord = { meta: sessionMeta };
    metadataWatchCallback?.({ kind: 'doc-metadata', docId: `session-${sessionId}` });
    await vi.waitFor(
      () => {
        expect(startSession).toHaveBeenCalledTimes(1);
      },
      { timeout: 3_000 }
    );
    expect(startSession).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'session/create',
        sessionId,
        userTurnId: 'rpc-turn-early',
        acpSessionConfig: expect.objectContaining({ prompt: 'created before meta sync' }),
      }),
      { dispatchSource: 'rpc' }
    );
    watcher.stop();
  });

  it('preempts an in-flight Doc Room join when an RPC turn arrives', async () => {
    const sessionId = 'session-rpc-during-doc-join' as SessionId;
    const userTurnId = 'rpc-turn-during-doc-join';
    const sessionMeta = {
      id: sessionId,
      machineId: 'machine-1',
      userId: 'user-1',
      createdAt: new Date().toISOString(),
      cliType: 'builtin',
      agentType: 'codex',
      status: { type: 'idle' as const },
      latestUserMsgId: userTurnId,
    } satisfies SessionMeta;
    let hasActiveTurn = false;
    const startSession = vi.fn(async () => {
      hasActiveTurn = true;
    });
    const waitUntilSynced = vi.fn(async () => true);
    const ensureDocRoomJoined = vi.fn(() => new Promise<void>(() => {}));
    const sessionDoc = withHistoryPort({
      mirror: {
        subscribe: vi.fn(() => vi.fn()),
      },
      getMetaState: vi.fn(async () => sessionMeta),
      getHistory: vi.fn(() => []),
      updateHistory: vi.fn(async () => {}),
      setStatus: vi.fn(async () => {}),
      waitForRemoteSync: vi.fn(async () => {}),
      waitUntilSynced,
      ensureDocRoomJoined,
      getDocRoomStatus: vi.fn(() => 'joined' as const),
      onDocRoomStatusChange: vi.fn(() => vi.fn()),
      rejoinDocRoom: vi.fn(async () => {}),
    });
    const workspaceDocument = {
      repo: {
        getDocMeta: vi.fn(async () => ({ meta: sessionMeta })),
        upsertDocMeta: vi.fn(async () => {}),
      },
      getOrCreateSessionDoc: vi.fn(async () => withSessionData(sessionDoc)),
    } as unknown as LoroDocumentManager;
    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument,
      executionService: {
        getExecutionSnapshot: vi.fn(() => ({
          hasActiveTurn,
          hasBlockingPendingCreate: false,
          hasReusableSession: false,
        })),
        continueSession: vi.fn(async () => {}),
        startSession,
        cancelSession: vi.fn(async () => ({ success: true })),
      } as unknown as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
    });

    void watcher.enqueueSessionCheck(sessionId);
    await vi.waitFor(() => expect(ensureDocRoomJoined).toHaveBeenCalledTimes(1));

    await expect(
      watcher.offerRpcTurn({
        sessionId,
        userTurnId,
        userId: 'user-1',
        timestamp: new Date().toISOString(),
        inputConfig: { prompt: 'arrived while joining' },
      })
    ).resolves.toBe('accepted');

    await vi.waitFor(() => expect(startSession).toHaveBeenCalledTimes(1));
    expect(startSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId,
        userTurnId,
        acpSessionConfig: expect.objectContaining({ prompt: 'arrived while joining' }),
      }),
      { dispatchSource: 'rpc' }
    );
    expect(waitUntilSynced).not.toHaveBeenCalled();
    watcher.stop();
  });

  it('drops expired RPC stashes without touching session presence', async () => {
    const sessionId = 'session-rpc-expired' as SessionId;
    const otherSessionId = 'session-rpc-other' as SessionId;
    const publishSessionPresence = vi.fn();
    const clearSessionPresence = vi.fn();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(0);
    const workspaceDocument = {
      repo: {
        getDocMeta: vi.fn(async () => undefined),
        watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
      },
      getOrCreateSessionDoc: vi.fn(async () =>
        withSessionData({
          getMetaState: vi.fn(async () => undefined),
          mirror: { subscribe: vi.fn(() => vi.fn()) },
        })
      ),
      onMetaRoomSynced: vi.fn(() => vi.fn()),
      publishSessionPresence,
      clearSessionPresence,
    } as unknown as LoroDocumentManager;
    const executionService = {
      getExecutionSnapshot: vi.fn(() => ({
        hasActiveTurn: false,
        hasBlockingPendingCreate: false,
        hasReusableSession: false,
      })),
      continueSession: vi.fn(async () => {}),
      startSession: vi.fn(async () => {}),
      cancelSession: vi.fn(async () => ({ success: true })),
    } as unknown as SessionExecutionService;

    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument,
      executionService,
      canUseMachine: createAllowMachineAccess(),
    });

    try {
      await expect(
        watcher.offerRpcTurn({
          sessionId,
          userTurnId: 'rpc-turn-expired',
          userId: 'user-1',
          timestamp: new Date().toISOString(),
          inputConfig: { prompt: 'expired before meta sync' },
        })
      ).resolves.toBe('accepted');
      expect(watcher.hasPendingDispatch(sessionId)).toBe(true);
      expect(watcher.hasPendingDispatchOtherThan(sessionId, 'rpc-turn-expired')).toBe(false);
      expect(watcher.hasPendingDispatchOtherThan(sessionId, 'different-turn')).toBe(true);

      const stashTtlMs =
        (SessionDispatchWatcher as unknown as { RPC_TURN_STASH_TTL_MS: number })
          .RPC_TURN_STASH_TTL_MS ?? 10 * 60_000;
      nowSpy.mockReturnValue(stashTtlMs + 1);
      expect(watcher.hasPendingDispatch(sessionId)).toBe(false);
      expect(watcher.hasPendingDispatchOtherThan(sessionId, 'different-turn')).toBe(false);

      await expect(
        watcher.offerRpcTurn({
          sessionId: otherSessionId,
          userTurnId: 'rpc-turn-other',
          userId: 'user-1',
          timestamp: new Date().toISOString(),
          inputConfig: { prompt: 'trigger sweep' },
        })
      ).resolves.toBe('accepted');

      expect(publishSessionPresence).not.toHaveBeenCalled();
      expect(clearSessionPresence).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('holds a stashed RPC turn while the missing-history marker names it, and never revives it once the turn is superseded', async () => {
    const continueSession = vi.fn(async () => {});
    const startSession = vi.fn(async () => {});
    const cancelSession = vi.fn(async () => ({ success: true }));
    const sessionId = 'session-rpc-marker-suppressed' as SessionId;
    const userTurnId = 'turn-missing';
    let currentMeta: SessionMeta = {
      id: sessionId,
      machineId: 'machine-1',
      userId: 'user-1',
      createdAt: new Date().toISOString(),
      cliType: 'builtin',
      agentType: 'codex',
      status: { type: 'idle' as const },
      latestUserMsgId: userTurnId,
      lastMissingHistoryUserMsgId: userTurnId,
    };
    let currentHistory: SessionHistoryInput[] = [];

    const sessionDoc = withHistoryPort({
      roomId: `session-${sessionId}`,
      mirror: {
        subscribe: vi.fn(() => vi.fn()),
      },
      getMetaState: vi.fn(async () => currentMeta),
      getHistory: vi.fn(() => currentHistory),
      updateHistory: vi.fn(async () => {}),
      setStatus: vi.fn(async () => {}),
      waitForRemoteSync: vi.fn(async () => {}),
    });

    const workspaceDocument = {
      repo: {
        getDocMeta: vi.fn(async () => ({ meta: currentMeta })),
        upsertDocMeta: vi.fn(async () => {}),
        watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
      },
      getOrCreateSessionDoc: vi.fn(async () => withSessionData(sessionDoc)),
      onMetaRoomSynced: vi.fn(() => vi.fn()),
    } as unknown as LoroDocumentManager;

    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument,
      executionService: {
        getExecutionSnapshot: vi.fn(() => ({
          hasActiveTurn: false,
          hasBlockingPendingCreate: false,
          hasReusableSession: false,
        })),
        continueSession,
        startSession,
        cancelSession,
      } as unknown as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
    });

    await expect(
      watcher.offerRpcTurn({
        sessionId,
        userTurnId,
        userId: 'user-1',
        timestamp: new Date().toISOString(),
        inputConfig: { prompt: 'held by the marker' },
      })
    ).resolves.toBe('accepted');

    // A duplicate RPC offer alone must not resurrect the negatively
    // acknowledged turn: the stash keeps it, but no source may dispatch it.
    await runMaybeHandleSession(watcher, sessionId);
    expect(startSession).not.toHaveBeenCalled();
    expect(continueSession).not.toHaveBeenCalled();
    expect(watcher.hasPendingDispatch(sessionId)).toBe(true);

    // The user resent the content as a NEW message: an ordinary producer send
    // cleared the marker, and the abandoned entry was superseded to a terminal
    // status. The stashed copy of the old turn must be dropped, never
    // dispatched as a duplicate of the resend.
    currentMeta = {
      ...currentMeta,
      latestUserMsgId: 'turn-resent',
      lastHandledUserMsgId: 'turn-resent',
      lastMissingHistoryUserMsgId: undefined,
    };
    currentHistory = [
      {
        id: userTurnId,
        role: 'user',
        timestamp: new Date().toISOString(),
        items: [{ type: 'text', text: 'held by the marker' }],
        fileDiff: [],
        status: 'canceled',
        read: true,
      },
    ];
    await runMaybeHandleSession(watcher, sessionId);
    expect(startSession).not.toHaveBeenCalled();
    expect(continueSession).not.toHaveBeenCalled();
    expect(watcher.hasPendingDispatch(sessionId)).toBe(false);
  });

  it.each([false, true])(
    'finishes a duplicate-turn check without replay or unbounded repair (blocked write: %s)',
    async (blockedWrite) => {
      const id = 'duplicate-queue-steer' as SessionId;
      let meta = {
        id,
        machineId: 'machine-1',
        userId: 'user-1',
        createdAt: '2026-09-27T00:00:00Z',
        cliType: 'builtin',
        agentType: 'codex',
        status: { type: 'idle' },
      } as SessionMeta;
      const repo = {
        getDocMeta: async () => ({ meta }),
        upsertDocMeta: async (_room: string, patch: Partial<SessionMeta>) => {
          meta = { ...meta, ...patch };
        },
      };
      const doc = new SessionDocument(repo as never, id, async () => {}, createSilentLogger());
      const loro = new LoroDoc();
      loro.setPeerId('1');
      composeTestSessionDoc(doc, { doc: loro });
      let checks = 0;
      const watcher = createWatcher({
        logger: createSilentLogger(),
        machineId: 'machine-1',
        workspaceId: 'workspace-1' as WorkspaceId,
        workspaceDocument: { repo } as never,
        executionService: {
          reconcileSteerHistory: async () => {
            // A deterministic tripwire makes the unfixed regression fail
            // without starving Vitest's timeout or exhausting the process heap.
            if (++checks > 4) throw new Error('history repair did not terminate');
          },
        } as SessionExecutionService,
        canUseMachine: createAllowMachineAccess(),
      });
      const internal = watcher as unknown as {
        promoteNextQueuedMessage: (
          doc: SessionDocument,
          meta: SessionMeta,
          history: SessionHistoryInput[]
        ) => Promise<SessionHistoryInput | null>;
        checkHistoryAndQueue: (
          doc: SessionDocument,
          meta: SessionMeta
        ) => Promise<{ turn: SessionHistoryInput | null; history: SessionHistoryInput[] }>;
      };
      let rendererData: ReturnType<typeof createLoroSessionData> | undefined;
      try {
        await doc.pushMessageQueue({
          userTurnId: 'duplicate',
          task: 'synthetic queued input',
          userId: 'user-1',
          timestamp: '2026-09-27T00:00:00Z',
          acpSessionConfig: {
            prompt: 'synthetic queued input',
            cliType: 'builtin',
            agentType: 'codex',
          },
        } as never);
        const renderer = LoroDoc.fromSnapshot(loro.export({ mode: 'snapshot' }));
        renderer.setPeerId('2');
        rendererData = createLoroSessionData({ sessionId: id, doc: renderer });
        const promoted = await internal.promoteNextQueuedMessage(doc, meta, []);
        expect(promoted?.id).toBe('duplicate');
        if (!promoted) throw new Error('queue promotion failed');
        // The renderer steers the same queue item before receiving the CLI's
        // promotion. Independent list inserts retain both business IDs on merge.
        await rendererData.commands.appendTurn({ ...promoted, status: 'pending_apply' });
        renderer.getMovableList('mq').delete(0, 1);
        renderer.commit();
        loro.import(renderer.export({ mode: 'snapshot' }));
        await doc.sessionData.commands.applyHistoryAction({
          kind: 'user-status',
          turnId: 'duplicate',
          status: blockedWrite ? 'processing' : 'handled',
        });
        await doc.sessionData.commands.appendTurn({
          id: 'assistant:duplicate',
          role: 'assistant',
          userTurnId: 'duplicate',
          timestamp: '2026-09-27T00:00:01Z',
          items: [],
          endedAt: 1,
          finished: true,
        });
        meta = { ...meta, lastHandledUserMsgId: 'duplicate', latestUserMsgId: 'next' };
        const next = createPendingUserTurn('next', 'next synthetic input');
        await doc.sessionData.commands.appendTurn(next);
        const before = loro.getList('history').toJSON();
        expect(before.filter((entry) => entry.id === 'duplicate')).toHaveLength(2);
        if (blockedWrite) {
          vi.spyOn(doc.sessionData.commands, 'applyHistoryAction').mockResolvedValue({
            matched: true,
          });
        }
        const result = await internal.checkHistoryAndQueue(doc, meta);
        expect(result.turn?.id ?? null).toBe(blockedWrite ? null : 'next');
        expect(loro.getList('history').toJSON()).toEqual(before);
      } finally {
        vi.restoreAllMocks();
        rendererData?.dispose();
        doc.mirror.dispose();
      }
    }
  );

  it.each([
    ['an applied steer', { steerTurnStatuses: { steered: 'processing' } }, 'drop'],
    ['a refused steer', { steerTurnStatuses: { steered: 'pending' } }, 'hold'],
    ['a missing-history tombstone', { lastMissingHistoryUserMsgId: 'steered' }, 'drop'],
    [
      'a refused steer whose recovery wrote its tombstone',
      { steerTurnStatuses: { steered: 'pending' }, lastMissingHistoryUserMsgId: 'steered' },
      'drop',
    ],
    ['no execution evidence', {}, 'promote'],
  ] as const)(
    'classifies a queued turn by fresh execution state before promotion: %s',
    async (_name, patch, outcome) => {
      const id = 'queued-steer-race' as SessionId;
      const staleMeta = {
        id,
        machineId: 'machine-1',
        userId: 'user-1',
        createdAt: '2026-09-27T00:00:00Z',
        cliType: 'builtin',
        agentType: 'codex',
        status: { type: 'idle' },
      } as SessionMeta;
      let meta = staleMeta;
      const repo = {
        getDocMeta: async () => ({ meta }),
        upsertDocMeta: async (_room: string, next: Partial<SessionMeta>) => {
          meta = { ...meta, ...next };
        },
      };
      const doc = new SessionDocument(repo as never, id, async () => {}, createSilentLogger());
      const loro = new LoroDoc();
      loro.setPeerId('1');
      composeTestSessionDoc(doc, { doc: loro });
      const watcher = createWatcher({
        logger: createSilentLogger(),
        machineId: 'machine-1',
        workspaceId: 'workspace-1' as WorkspaceId,
        workspaceDocument: { repo } as never,
        executionService: { reconcileSteerHistory: async () => {} } as SessionExecutionService,
        canUseMachine: createAllowMachineAccess(),
      });
      const internal = watcher as unknown as {
        promoteNextQueuedMessage: (
          doc: SessionDocument,
          meta: SessionMeta,
          history: SessionHistoryInput[]
        ) => Promise<SessionHistoryInput | null>;
        checkHistoryAndQueue: (
          doc: SessionDocument,
          meta: SessionMeta
        ) => Promise<{ turn: SessionHistoryInput | null; history: SessionHistoryInput[] }>;
      };
      let rendererData: ReturnType<typeof createLoroSessionData> | undefined;
      const copies = () =>
        (loro.getList('history').toJSON() as SessionHistoryInput[]).filter(
          (entry) => entry.id === 'steered'
        );
      try {
        await doc.pushMessageQueue({
          userTurnId: 'steered',
          task: 'synthetic steered input',
          userId: 'user-1',
          timestamp: '2026-09-27T00:00:00Z',
          acpSessionConfig: {
            prompt: 'synthetic steered input',
            cliType: 'builtin',
            agentType: 'codex',
          },
        } as never);
        const renderer = LoroDoc.fromSnapshot(loro.export({ mode: 'snapshot' }));
        renderer.setPeerId('2');
        rendererData = createLoroSessionData({ sessionId: id, doc: renderer });
        // Execution records the steer verdict before the renderer's own history
        // row and queue removal reach this replica. The caller's meta is stale.
        meta = { ...meta, ...patch };

        const promoted = await internal.promoteNextQueuedMessage(doc, staleMeta, []);
        expect(promoted?.id ?? null).toBe(outcome === 'promote' ? 'steered' : null);
        expect(loro.getMovableList('mq').length).toBe(outcome === 'hold' ? 1 : 0);
        expect(copies()).toHaveLength(outcome === 'promote' ? 1 : 0);
        if (outcome === 'promote') return;

        await rendererData.commands.appendTurn({
          ...createPendingUserTurn('steered', 'synthetic steered input'),
          status: 'pending_apply',
        });
        renderer.getMovableList('mq').delete(0, 1);
        renderer.commit();
        loro.import(renderer.export({ mode: 'snapshot' }));
        const result = await internal.checkHistoryAndQueue(doc, meta);
        // Only a refused steer runs, once, through the renderer's own row.
        expect(result.turn?.id ?? null).toBe(outcome === 'hold' ? 'steered' : null);
        expect(copies()).toHaveLength(1);
        expect(loro.getMovableList('mq').length).toBe(0);
      } finally {
        rendererData?.dispose();
        doc.mirror.dispose();
      }
    }
  );

  it.each([
    'claimed',
    'handled-pointer',
    'processing-pointer',
    'completed-reply',
    'existing-failure',
    'canceled',
    'newer-pointer',
  ] as const)(
    'retires a crashed encrypted %s turn with one durable notice across restarts',
    async (stage) => {
      const directory = mkdtempSync(join(tmpdir(), 'lody-uncertain-turn-'));
      const sessionId = 'encrypted-crash' as SessionId;
      const turnId = 'crashed-input';
      let meta: SessionMeta = {
        id: sessionId,
        machineId: 'machine-1',
        userId: 'user-1',
        createdAt: '2026-11-12T00:00:00Z',
        cliType: 'builtin',
        agentType: 'codex',
        status: { type: ['completed-reply', 'canceled'].includes(stage) ? 'idle' : 'running' },
        latestUserMsgId: turnId,
        ...(['handled-pointer', 'completed-reply', 'existing-failure'].includes(stage)
          ? { lastHandledUserMsgId: turnId }
          : {}),
        ...(stage === 'processing-pointer' ? { processingUserMsgId: turnId } : {}),
        ...(stage === 'newer-pointer' ? { lastHandledUserMsgId: 'turn_2' } : {}),
      };
      const repo = {
        getDocMeta: async () => ({ meta }),
        upsertDocMeta: async (_room: string, patch: Partial<SessionMeta>) => {
          meta = { ...meta, ...patch };
        },
        flush: async () => {},
      };
      const doc = new SessionDocument(
        repo as never,
        sessionId,
        async () => {},
        createSilentLogger()
      );
      composeTestSessionDoc(doc, {
        history: [
          {
            ...createPendingUserTurn(turnId, 'synthetic interrupted input'),
            ...(stage === 'completed-reply'
              ? { status: 'handled' as const }
              : stage === 'canceled'
                ? { status: 'canceled' as const }
                : {}),
          },
          ...(stage === 'claimed'
            ? []
            : [
                {
                  id: 'partial-reply',
                  role: 'assistant' as const,
                  userTurnId: turnId,
                  timestamp: '2026-11-12T00:00:01Z',
                  finished: stage === 'completed-reply',
                  ...(stage === 'completed-reply' ? { endedAt: 1000 } : {}),
                  items: [{ type: 'text' as const, text: 'partial output' }],
                },
              ]),
          ...(stage === 'existing-failure'
            ? [
                {
                  id: 'existing-failure-notice',
                  role: 'system' as const,
                  timestamp: '2026-11-12T00:00:02Z',
                  items: [
                    {
                      type: 'system_notice' as const,
                      name: 'chat_failed' as const,
                      meta: {
                        reason: 'turn_pre_prompt_failed' as const,
                        message: 'Existing failure',
                      },
                    },
                  ],
                },
              ]
            : []),
        ],
      });
      const filename = join(directory, 'execution.sqlite');
      let journal = RealtimeJournal.create(filename, () => 1000);
      const request = {
        genesis: 'genesis',
        workspaceId: 'workspace-1',
        targetMachineId: 'machine-1',
        requestId: `agent-start:${turnId}`,
        requester: 'synthetic-device',
        expiresAt: 0,
        frame: Buffer.from(JSON.stringify([2, sessionId, turnId, null])),
      };
      journal.receive(request);
      expect(journal.claim(request).state).toBe('claimed');
      const recovered: { turnId: string; endedAt: number; outcome: string }[] = [];
      try {
        for (let restart = 0; restart < 2; restart++) {
          journal = new RealtimeJournal(filename, () => 1000);
          const readJournal = journal.read.bind(journal);
          if (restart === 1)
            vi.spyOn(journal, 'read').mockImplementation((key) => {
              if (key.requestId === request.requestId)
                throw new Error('old terminal journal unavailable');
              return readJournal(key);
            });
          const gate = makeEncryptedAgentExecution({
            genesis: 'genesis',
            workspaceId: 'workspace-1',
            targetMachineId: 'machine-1',
            machineUserId: 'user-1',
            journal: () => journal,
            resolveVerifiedOriginal: () =>
              Effect.die('recovery must not resolve or replay a prompt'),
          });
          const workspaceDocument = { repo } as unknown as LoroDocumentManager;
          const service = new SessionExecutionService({
            logger: createSilentLogger(),
            workspaceId: 'workspace-1',
            workspaceDocument,
            encryptedExecution: gate,
            turnFinalization: {
              onRecoveredTurnFinished: (
                _id: unknown,
                _doc: unknown,
                _backend: unknown,
                turnId: string,
                endedAt: number,
                outcome: string
              ) => recovered.push({ turnId, endedAt, outcome }),
            },
            sessionManager: { getSession: () => null, getPendingSession: () => null },
          } as unknown as ConstructorParameters<typeof SessionExecutionService>[0]);
          const watcher = createWatcher({
            logger: createSilentLogger(),
            machineId: 'machine-1',
            workspaceId: 'workspace-1' as WorkspaceId,
            workspaceDocument,
            executionService: service,
            encryptedWorkspace: true,
            canUseMachine: createAllowMachineAccess(),
          });
          const result = await (
            watcher as unknown as {
              checkHistoryAndQueue(
                doc: SessionDocument,
                meta: SessionMeta
              ): Promise<{ turn: unknown }>;
            }
          ).checkHistoryAndQueue(doc, meta);
          expect(result.turn).toBeNull();
          expect(meta.status.type).toBe('idle');
          expect(meta.processingUserMsgId).toBeUndefined();
          if (stage === 'newer-pointer') expect(meta.lastHandledUserMsgId).toBe('turn_2');
          const history = await doc.sessionData.history.readAll();
          expect(history.find((entry) => entry.id === turnId)?.status).toBe(
            stage === 'completed-reply' ? 'handled' : stage === 'canceled' ? 'canceled' : 'failed'
          );
          const expectedRecovery = [
            'handled-pointer',
            'processing-pointer',
            'existing-failure',
            'newer-pointer',
          ].includes(stage);
          expect(recovered).toEqual(
            expectedRecovery
              ? [
                  {
                    turnId: 'partial-reply',
                    endedAt: history.find((row) => row.id === 'partial-reply')?.endedAt,
                    outcome: 'error',
                  },
                ]
              : []
          );
          if (stage === 'canceled') {
            expect(history.filter((entry) => entry.role === 'system')).toEqual([]);
            continue;
          }
          if (stage === 'completed-reply') {
            expect(history.filter((entry) => entry.role === 'system')).toEqual([]);
            expect(history.find((entry) => entry.id === 'partial-reply')?.endedAt).toBe(1000);
            continue;
          }
          const notices = history.filter((entry) => entry.role === 'system');
          expect(notices).toHaveLength(1);
          if (stage === 'existing-failure') {
            expect(notices[0]?.id).toBe('existing-failure-notice');
          } else
            expect(notices[0]).toMatchObject({
              id: `e2ee-interrupted:${turnId}`,
              userTurnId: turnId,
              items: [
                {
                  type: 'system_notice',
                  name: 'chat_failed',
                  meta: { message: expect.stringContaining('not retried automatically') },
                },
              ],
            });
          if (stage !== 'claimed')
            expect(history.find((entry) => entry.id === 'partial-reply')).toMatchObject({
              finished: true,
              endedAt: expect.any(Number),
              items: [{ type: 'text', text: 'partial output' }],
            });
          expect(readJournal(request)?.state).toBe('uncertain');
          if (stage === 'newer-pointer') continue;
          if (restart === 0) {
            const settledTurn = await doc.sessionData.history.readTurn(turnId);
            vi.spyOn(journal, 'read').mockImplementation((key) => {
              if (key.requestId === request.requestId)
                throw new Error('old terminal journal unavailable');
              return readJournal(key);
            });
            expect(await service.recoverUncertainEncryptedTurn(sessionId, doc, turnId)).toBe(false);
            await doc.pushMessageQueue({
              userTurnId: 'turn_2',
              task: 'next independent input',
              userId: 'user-1',
              timestamp: '2026-11-12T00:00:03Z',
              acpSessionConfig: {
                prompt: 'next independent input',
                cliType: 'builtin',
                agentType: 'codex',
              },
            } as never);
            const next = await (
              watcher as unknown as {
                checkHistoryAndQueue(
                  doc: SessionDocument,
                  meta: SessionMeta
                ): Promise<{ turn: SessionHistoryInput | null }>;
              }
            ).checkHistoryAndQueue(doc, meta);
            expect(next.turn?.id).toBe('turn_2');
            expect(await doc.sessionData.history.readTurn(turnId)).toEqual(settledTurn);
            const backend = await createSessionBackend(doc, meta);
            await backend.applyHistoryAction({
              kind: 'user-status',
              turnId: 'turn_2',
              status: 'handled',
            });
            await repo.upsertDocMeta('', { lastHandledUserMsgId: 'turn_2' });
          } else {
            expect(meta.lastHandledUserMsgId).toBe('turn_2');
          }
        }
      } finally {
        doc.mirror.dispose();
        rmSync(directory, { recursive: true, force: true });
      }
    }
  );

  it.each(['old-input', 'turn_2'] as const)(
    'contains a recovery failure in %s while selecting a newer Inbox input',
    async (failedTurn) => {
      const f = await createQueueRecoveryFixture({
        sessionId: 'recovery-isolation' as SessionId,
        meta: {
          latestUserMsgId: 'turn_2',
          lastHandledUserMsgId: 'old-input',
          processingUserMsgId: 'old-input',
        },
        history: [
          { ...createPendingUserTurn('old-input', 'old'), status: 'seen', read: true },
          { ...createPendingUserTurn('turn_2', 'new'), status: 'seen', read: true },
        ],
      });
      const diagnostics: string[] = [];
      const logger = {
        ...createSilentLogger(),
        debug: (message: string) => {
          diagnostics.push(message);
        },
      };
      const watcher = createWatcher({
        logger,
        machineId: 'machine-1',
        workspaceId: 'workspace-1' as WorkspaceId,
        workspaceDocument: {} as LoroDocumentManager,
        encryptedWorkspace: true,
        canUseMachine: createAllowMachineAccess(),
        executionService: {
          getPreferredInboxHumanInput: () => 'turn_2',
          recoverUncertainEncryptedTurn: async (_session: string, _doc: unknown, turn: string) => {
            if (turn === failedTurn) throw new Error('synthetic SQLite busy');
            return false;
          },
        } as unknown as SessionExecutionService,
      });
      try {
        const selecting = (
          watcher as unknown as {
            checkHistoryAndQueue(
              doc: SessionDocument,
              meta: SessionMeta
            ): Promise<{ turn: SessionHistoryInput | null }>;
          }
        ).checkHistoryAndQueue(f.doc, f.meta());
        if (failedTurn === 'turn_2') {
          await expect(selecting).rejects.toThrow('synthetic SQLite busy');
          expect(await f.doc.sessionData.history.readTurn('turn_2')).toMatchObject({
            state: 'ready',
            turn: { status: 'seen' },
          });
          return;
        }
        const result = await selecting;
        expect(result.turn?.id).toBe('turn_2');
        expect(await f.doc.sessionData.history.readTurn('old-input')).toMatchObject({
          state: 'ready',
          turn: { status: 'seen' },
        });
        expect(diagnostics.some((message) => message.includes('old-input'))).toBe(true);
      } finally {
        f.dispose();
      }
    }
  );

  it.each([1, 2, 3])(
    'reconciles %i Rust answers before selecting the next message',
    async (count) => {
      const prompts: unknown[] = [];
      const f = inboxExecutionFixture(async (blocks) => {
        prompts.push(blocks);
        return { stopReason: 'end_turn' };
      });
      const db = new Database(f.storePath);
      try {
        const { sessionId, workspaceId, userId } = f.message;
        const backend = await createSessionBackend(f.doc);
        const ids = ['human-input', 'second', 'third'].slice(0, count);
        for (const [index, id] of ids.entries()) {
          await backend.applyHistoryAction({
            kind: 'upsert-turn',
            turn: {
              ...createPendingUserTurn(id, id),
              status: index === 0 ? 'processing' : index === 1 ? 'pending' : 'seen',
            },
          });
          db.prepare(`INSERT INTO inbox_inputs
          (workspace_id,session_id,user_id,input_id,kind,revision,finished)
          VALUES(?,?,?,?,'human',1,1)`).run(workspaceId, sessionId, userId, id);
          db.prepare("INSERT INTO inbox_releases VALUES(?,?,?,?,'normal',0)").run(
            workspaceId,
            sessionId,
            userId,
            `assistant-${id}`
          );
        }
        const meta = {
          ...(await f.doc.getMetaState()),
          latestUserMsgId: 'next',
          lastHandledUserMsgId: ids.at(-1),
          processingUserMsgId: ids[0],
        } as SessionMeta;
        await f.deps.workspaceDocument.repo.upsertDocMeta(getSessionRoomId(sessionId), meta);
        await backend.applyHistoryAction({
          kind: 'upsert-turn',
          turn: createPendingUserTurn('next', 'next'),
        });
        const watcher = createInboxWatcher(f);
        const result = await (
          watcher as unknown as {
            checkHistoryAndQueue(
              doc: SessionDocument,
              meta: SessionMeta
            ): Promise<{ turn: SessionHistoryInput | null }>;
          }
        ).checkHistoryAndQueue(f.doc, meta);
        expect(result.turn?.id).toBe('next');
        expect((await backend.readHistory()).map((t) => [t.id, t.status])).toEqual([
          ...ids.map((id) => [id, 'handled']),
          ['next', 'seen'],
        ]);
        expect((await f.doc.getMetaState())?.lastHandledUserMsgId).toBe(ids.at(-1));
        expect((await f.doc.getMetaState())?.processingUserMsgId).toBeUndefined();
        await f.service.continueSession({
          ...f.message,
          userTurnId: 'next',
          acpSessionConfig: { ...f.message.acpSessionConfig, prompt: 'next' },
        });
        expect(prompts).toEqual([[{ type: 'text', text: 'next' }]]);
      } finally {
        db.close();
        await f.close();
      }
    }
  );

  it('repairs a late-arriving entry for an already-handled fast-path turn instead of re-dispatching', async () => {
    const continueSession = vi.fn(async () => {});
    const startSession = vi.fn(async () => {});
    const cancelSession = vi.fn(async () => ({ success: true }));
    const sessionId = 'session-rpc-repair' as SessionId;
    const sessionMeta = {
      id: sessionId,
      machineId: 'machine-1',
      userId: 'user-1',
      createdAt: new Date().toISOString(),
      cliType: 'builtin',
      agentType: 'codex',
      status: { type: 'idle' as const },
      latestUserMsgId: 'turn-late',
      lastHandledUserMsgId: 'turn-late',
    };
    let history: SessionHistoryInput[] = [createPendingUserTurn('turn-late', 'late entry')];

    const sessionDoc = withHistoryPort({
      // No mirror: after the repair there is no dispatchable turn, and the
      // legacy realtime wait resolves immediately without one.
      mirror: undefined,
      getMetaState: vi.fn(async () => sessionMeta),
      getHistory: vi.fn(() => history),
      updateHistory: vi.fn(async (updater: (prev: typeof history) => typeof history) => {
        history = updater(history);
      }),
      setStatus: vi.fn(async () => {}),
      waitForRemoteSync: vi.fn(async () => {}),
    });

    const workspaceDocument = {
      repo: {
        getDocMeta: vi.fn(async () => ({ meta: sessionMeta })),
        upsertDocMeta: vi.fn(async () => {}),
      },
      getOrCreateSessionDoc: vi.fn(async () => withSessionData(sessionDoc)),
    } as unknown as LoroDocumentManager;

    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument,
      executionService: {
        getExecutionSnapshot: vi.fn(() => ({
          hasActiveTurn: false,
          hasBlockingPendingCreate: false,
          hasReusableSession: false,
        })),
        getTerminalUserTurnStatusWithoutEntry: vi.fn(() => 'handled' as const),
        clearTerminalUserTurnStatusWithoutEntry: vi.fn(),
        continueSession,
        startSession,
        cancelSession,
      } as unknown as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
    });

    await runMaybeHandleSession(watcher, sessionId);
    await flushMicrotasks();

    expect(startSession).not.toHaveBeenCalled();
    expect(continueSession).not.toHaveBeenCalled();
    expect(history[0]?.status).toBe('handled');
  });

  it('repairs a late entry to failed (not handled) when the handled pointer advanced but no completed assistant entry exists', async () => {
    // Restart scenario: a denied/canceled fast-path turn advanced
    // lastHandledUserMsgId, then the CLI restarted (in-memory terminal record
    // lost) before the pending user entry synced. Without a completed assistant
    // entry, the turn did NOT succeed, so the late entry must become 'failed',
    // never 'handled', and must not re-dispatch.
    const continueSession = vi.fn(async () => {});
    const startSession = vi.fn(async () => {});
    const cancelSession = vi.fn(async () => ({ success: true }));
    const sessionId = 'session-restart-denied' as SessionId;
    const sessionMeta = {
      id: sessionId,
      machineId: 'machine-1',
      userId: 'user-1',
      createdAt: new Date().toISOString(),
      cliType: 'builtin',
      agentType: 'codex',
      status: { type: 'idle' as const },
      latestUserMsgId: 'turn-denied',
      lastHandledUserMsgId: 'turn-denied',
    };
    let history: SessionHistoryInput[] = [createPendingUserTurn('turn-denied', 'denied entry')];

    const sessionDoc = withHistoryPort({
      mirror: undefined,
      getMetaState: vi.fn(async () => sessionMeta),
      getHistory: vi.fn(() => history),
      updateHistory: vi.fn(async (updater: (prev: typeof history) => typeof history) => {
        history = updater(history);
      }),
      setStatus: vi.fn(async () => {}),
      waitForRemoteSync: vi.fn(async () => {}),
    });

    const workspaceDocument = {
      repo: {
        getDocMeta: vi.fn(async () => ({ meta: sessionMeta })),
        upsertDocMeta: vi.fn(async () => {}),
      },
      getOrCreateSessionDoc: vi.fn(async () => withSessionData(sessionDoc)),
    } as unknown as LoroDocumentManager;

    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument,
      executionService: {
        getExecutionSnapshot: vi.fn(() => ({
          hasActiveTurn: false,
          hasBlockingPendingCreate: false,
          hasReusableSession: false,
        })),
        // In-memory record lost across the restart.
        getTerminalUserTurnStatusWithoutEntry: vi.fn(() => undefined),
        clearTerminalUserTurnStatusWithoutEntry: vi.fn(),
        continueSession,
        startSession,
        cancelSession,
      } as unknown as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
    });

    await runMaybeHandleSession(watcher, sessionId);
    await flushMicrotasks();

    expect(startSession).not.toHaveBeenCalled();
    expect(continueSession).not.toHaveBeenCalled();
    expect(history[0]?.status).toBe('failed');
  });

  it('settles a finished Inbox input whose processingUserMsgId survived an interrupt instead of re-selecting it (#2994)', async () => {
    /** An interrupt wrote finished=1 on the input (InboxSqlite.activate), but
     * processingUserMsgId survived in session meta. Path 3 in
     * findNextDispatchableUserTurn re-selects the turn every cycle; the watcher
     * candidate scan must stamp it failed and clear the claim so it is no
     * longer dispatchable — never dispatch it again. */
    const continueSession = vi.fn(async () => {});
    const startSession = vi.fn(async () => {});
    const cancelSession = vi.fn(async () => ({ success: true }));
    const sessionId = 'session-finished-input' as SessionId;
    const sessionMeta = {
      id: sessionId,
      machineId: 'machine-1',
      userId: 'user-1',
      createdAt: new Date().toISOString(),
      cliType: 'builtin',
      agentType: 'codex',
      status: { type: 'idle' as const },
      latestUserMsgId: 'turn-interrupted',
      processingUserMsgId: 'turn-interrupted',
    };
    let history: SessionHistoryInput[] = [
      createPendingUserTurn('turn-interrupted', 'interrupted input'),
    ];
    const upsertDocMeta = vi.fn(async (_roomId: string, patch: Partial<SessionMeta>) => {
      Object.assign(sessionMeta, patch);
    });

    const sessionDoc = withHistoryPort({
      mirror: { subscribe: vi.fn(() => vi.fn()) },
      getMetaState: vi.fn(async () => sessionMeta),
      getHistory: vi.fn(() => history),
      updateHistory: vi.fn(async (updater: (prev: typeof history) => typeof history) => {
        history = updater(history);
      }),
      setStatus: vi.fn(async () => {}),
      waitForRemoteSync: vi.fn(async () => {}),
    });

    const workspaceDocument = {
      repo: {
        getDocMeta: vi.fn(async () => ({ meta: sessionMeta })),
        upsertDocMeta,
      },
      getOrCreateSessionDoc: vi.fn(async () => withSessionData(sessionDoc)),
    } as unknown as LoroDocumentManager;

    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument,
      executionService: {
        getExecutionSnapshot: vi.fn(() => ({
          hasActiveTurn: false,
          hasBlockingPendingCreate: false,
          hasReusableSession: false,
        })),
        isInboxInputCanceled: () => false,
        /** finished=1, canceled=0 — the input ended, it was not canceled. */
        isInboxInputEnded: () => true,
        continueSession,
        startSession,
        cancelSession,
      } as unknown as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
    });

    await runMaybeHandleSession(watcher, sessionId);
    await flushMicrotasks();

    /** The turn is stamped failed, the claim is cleared, and dispatch does not
     * re-select it — the interrupt retry loop is broken. */
    expect(history[0]?.status).toBe('failed');
    expect(upsertDocMeta).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        processingUserMsgId: undefined,
        lastFailedUserMsgId: 'turn-interrupted',
      })
    );
    expect(sessionMeta.processingUserMsgId).toBeUndefined();
    expect(startSession).not.toHaveBeenCalled();
    expect(continueSession).not.toHaveBeenCalled();
  });

  it('delegates a finished Inbox input to continueInterruptedTurn before failing it', async () => {
    const continueInterruptedTurn = vi.fn(async () => true);
    const sessionId = 'session-continue-interrupted' as SessionId;
    const sessionMeta = {
      id: sessionId,
      machineId: 'machine-1',
      userId: 'user-1',
      createdAt: new Date().toISOString(),
      cliType: 'builtin',
      agentType: 'codex',
      status: { type: 'idle' as const },
      latestUserMsgId: 'turn-interrupted',
      processingUserMsgId: 'turn-interrupted',
    };
    let history: SessionHistoryInput[] = [
      createPendingUserTurn('turn-interrupted', 'interrupted input'),
    ];
    const upsertDocMeta = vi.fn(async (_roomId: string, patch: Partial<SessionMeta>) => {
      Object.assign(sessionMeta, patch);
    });

    const sessionDoc = withHistoryPort({
      mirror: { subscribe: vi.fn(() => vi.fn()) },
      getMetaState: vi.fn(async () => sessionMeta),
      getHistory: vi.fn(() => history),
      updateHistory: vi.fn(async (updater: (prev: typeof history) => typeof history) => {
        history = updater(history);
      }),
      setStatus: vi.fn(async () => {}),
      waitForRemoteSync: vi.fn(async () => {}),
    });

    const workspaceDocument = {
      repo: {
        getDocMeta: vi.fn(async () => ({ meta: sessionMeta })),
        upsertDocMeta,
      },
      getOrCreateSessionDoc: vi.fn(async () => withSessionData(sessionDoc)),
    } as unknown as LoroDocumentManager;

    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument,
      executionService: {
        getExecutionSnapshot: vi.fn(() => ({
          hasActiveTurn: false,
          hasBlockingPendingCreate: false,
          hasReusableSession: false,
        })),
        isInboxInputCanceled: () => false,
        isInboxInputEnded: () => true,
        continueInterruptedTurn,
        continueSession: vi.fn(async () => {}),
        startSession: vi.fn(async () => {}),
        cancelSession: vi.fn(async () => ({ success: true })),
      } as unknown as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
    });

    await runMaybeHandleSession(watcher, sessionId);
    await flushMicrotasks();

    expect(continueInterruptedTurn).toHaveBeenCalledWith(
      sessionId,
      expect.anything(),
      'turn-interrupted'
    );
    expect(history[0]?.status).not.toBe('failed');
    expect(upsertDocMeta).not.toHaveBeenCalled();
  });

  it('marks a pending turn failed when backend machine access denies it', async () => {
    const continueSession = vi.fn(async () => {});
    const startSession = vi.fn(async () => {});
    const cancelSession = vi.fn(async () => ({ success: true }));
    const sessionId = 'session-denied' as SessionId;
    const roomId = `session-${sessionId}`;
    let history = [createPendingUserTurn('turn-denied', 'hello')];
    const upsertDocMeta = vi.fn(async () => {});

    const sessionDoc = withHistoryPort({
      mirror: {
        subscribe: vi.fn(() => vi.fn()),
      },
      getMetaState: vi.fn(async () => ({
        id: sessionId,
        machineId: 'machine-1',
        userId: 'user-2',
        createdAt: new Date().toISOString(),
        cliType: 'builtin',
        agentType: 'codex',
        status: { type: 'idle' },
        latestUserMsgId: 'turn-denied',
      })),
      getHistory: vi.fn(() => history),
      updateHistory: vi.fn(
        async (updateFn: (items: SessionHistoryInput[]) => SessionHistoryInput[]) => {
          history = updateFn(history);
        }
      ),
      setStatus: vi.fn(async () => {}),
      waitForRemoteSync: vi.fn(async () => {}),
    });

    const workspaceDocument = {
      repo: {
        getMeta: () => ({
          scan: vi.fn(async () => [{ key: ['e', roomId], value: true }]),
        }),
        getDocMeta: vi.fn(async () => ({
          meta: {
            id: sessionId,
            machineId: 'machine-1',
            userId: 'user-2',
            createdAt: new Date().toISOString(),
            cliType: 'builtin',
            agentType: 'codex',
            status: { type: 'idle' },
            latestUserMsgId: 'turn-denied',
          },
        })),
        upsertDocMeta,
        watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
      },
      getOrCreateSessionDoc: vi.fn(async () => withSessionData(sessionDoc)),
      onMetaRoomSynced: vi.fn(() => vi.fn()),
    } as unknown as LoroDocumentManager;

    const canUseMachine = vi.fn(async () => ({
      outcome: 'denied' as const,
      reason: 'not_visible' as const,
    }));
    const recordChatFailure = vi.fn(async () => {});

    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument,
      executionService: {
        getExecutionSnapshot: vi.fn(() => ({
          hasActiveTurn: false,
          hasBlockingPendingCreate: false,
          hasReusableSession: false,
        })),
        continueSession,
        startSession,
        cancelSession,
      } as unknown as SessionExecutionService,
      canUseMachine,
      recordChatFailure,
    });

    await watcher.start();

    await vi.waitFor(() => {
      expect(upsertDocMeta).toHaveBeenCalledTimes(1);
    });

    expect(startSession).not.toHaveBeenCalled();
    expect(continueSession).not.toHaveBeenCalled();
    expect(canUseMachine).toHaveBeenCalledWith({
      sessionId,
      requesterUserId: 'user-1',
    });
    expect(history[0]).toEqual(
      expect.objectContaining({
        id: 'turn-denied',
        status: 'failed',
        read: true,
      })
    );
    expect(upsertDocMeta).toHaveBeenCalledWith(roomId, {
      lastHandledUserMsgId: 'turn-denied',
      lastFailedUserMsgId: 'turn-denied',
      processingUserMsgId: undefined,
    });
    // A definitive denial must be surfaced to the user, not silently marked
    // "Delivered". The watcher emits a chat_failed notice for it.
    expect(recordChatFailure).toHaveBeenCalledWith(
      sessionDoc,
      'machine_access_denied',
      expect.any(String)
    );
  });

  // Minimal harness for the access-verification paths. The pending turn is already
  // in history, so dispatch reaches the canUseMachine gate without the 5-min wait.
  const createAccessHarness = (opts: {
    canUseMachine: WatcherDeps['canUseMachine'];
    encryptedWorkspace?: boolean;
    accessPolicy?: WatcherDeps['accessPolicy'];
    currentUserId?: WatcherDeps['currentUserId'];
    recordOwnerAccessSnapshot?: WatcherDeps['recordOwnerAccessSnapshot'];
    recordMemberAccessSnapshot?: WatcherDeps['recordMemberAccessSnapshot'];
    recordChatFailure?: WatcherDeps['recordChatFailure'];
    onFatalAuthFailure?: WatcherDeps['onFatalAuthFailure'];
    dispatchPrepared?: SessionExecutionService['dispatchPreparedSessionTurn'];
    subscribeExecutionEvidence?: WatcherDeps['subscribeExecutionEvidence'];
  }) => {
    const startSession = vi.fn(async () => {});
    const continueSession = vi.fn(async () => {});
    const cancelSession = vi.fn(async () => ({ success: true }));
    const sessionId = 'session-access' as SessionId;
    const roomId = `session-${sessionId}`;
    let history = [createPendingUserTurn('turn-x', 'hello')];
    const upsertDocMeta = vi.fn(async () => {});
    const meta = {
      id: sessionId,
      machineId: 'machine-1',
      userId: 'user-1',
      createdAt: new Date().toISOString(),
      cliType: 'builtin',
      agentType: 'codex',
      status: { type: 'idle' },
    };

    const sessionDoc = withHistoryPort({
      mirror: { subscribe: vi.fn(() => vi.fn()) },
      getMetaState: vi.fn(async () => meta),
      getHistory: vi.fn(() => history),
      updateHistory: vi.fn(
        async (updateFn: (items: SessionHistoryInput[]) => SessionHistoryInput[]) => {
          history = updateFn(history);
        }
      ),
      setStatus: vi.fn(async () => {}),
      waitForRemoteSync: vi.fn(async () => {}),
    });

    const workspaceDocument = {
      repo: {
        getMeta: () => ({
          scan: vi.fn(async () => [{ key: ['e', roomId], value: true }]),
        }),
        getDocMeta: vi.fn(async () => ({ meta })),
        upsertDocMeta,
        watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
      },
      getOrCreateSessionDoc: vi.fn(async () => withSessionData(sessionDoc)),
      onMetaRoomSynced: vi.fn(() => vi.fn()),
    } as unknown as LoroDocumentManager;

    const watcher = createWatcher({
      encryptedWorkspace: opts.encryptedWorkspace,
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      ...(opts.currentUserId ? { currentUserId: opts.currentUserId } : {}),
      workspaceDocument,
      executionService: {
        ...(opts.dispatchPrepared ? { dispatchPreparedSessionTurn: opts.dispatchPrepared } : {}),
        getExecutionSnapshot: vi.fn(() => ({
          hasActiveTurn: false,
          hasBlockingPendingCreate: false,
          hasReusableSession: false,
        })),
        continueSession,
        startSession,
        cancelSession,
      } as unknown as SessionExecutionService,
      ...(opts.accessPolicy ? { accessPolicy: opts.accessPolicy } : {}),
      ...(opts.recordOwnerAccessSnapshot
        ? { recordOwnerAccessSnapshot: opts.recordOwnerAccessSnapshot }
        : {}),
      ...(opts.recordMemberAccessSnapshot
        ? { recordMemberAccessSnapshot: opts.recordMemberAccessSnapshot }
        : {}),
      canUseMachine: opts.canUseMachine,
      recordChatFailure: opts.recordChatFailure,
      onFatalAuthFailure: opts.onFatalAuthFailure,
      ...(opts.subscribeExecutionEvidence
        ? { subscribeExecutionEvidence: opts.subscribeExecutionEvidence }
        : {}),
    });

    return withHistoryPort({
      watcher,
      sessionId,
      roomId,
      startSession,
      continueSession,
      upsertDocMeta,
      getHistory: () => history,
    });
  };

  // NOTE: backoff/cap/escalation/timeout timing is covered deterministically by
  // the TestClock unit tests in session-access-retry.test.ts. These watcher tests
  // only verify the wiring: indeterminate forks a fiber (and doesn't drop the
  // turn), and the fiber's outcome routes back to dispatch or a visible failure.
  // The fiber's FIRST verify attempt is immediate (no backoff), so recover/deny
  // flows complete without waiting on timers.

  it.each([
    { encryptedWorkspace: false, reason: 'not_visible' as const },
    { encryptedWorkspace: true, reason: 'not_visible' as const },
    { encryptedWorkspace: false, reason: 'project_not_shared' as const },
    { encryptedWorkspace: true, reason: 'project_not_shared' as const },
  ])(
    'routes encrypted=$encryptedWorkspace through its admission gate ($reason)',
    async ({ encryptedWorkspace, reason }) => {
      const forwarded: string[] = [];
      const snapshots: string[] = [];
      const h = createAccessHarness({
        encryptedWorkspace,
        currentUserId: 'machine-owner',
        canUseMachine: async () => ({ outcome: 'denied', reason }),
        accessPolicy: {
          decide: () => Effect.succeed({ outcome: 'remote' as const }),
        } as never,
        recordMemberAccessSnapshot: async ({ requesterUserId }) => {
          snapshots.push(requesterUserId);
        },
        dispatchPrepared: async (options) => {
          const access = await options.accessPromise;
          if (access.outcome === 'denied') {
            await options.onAccessDenied(access);
            return;
          }
          expect(access).toEqual({ outcome: 'allowed' });
          await options.requestPromise;
          forwarded.push(options.userTurnId);
        },
      });
      try {
        await runMaybeHandleSession(h.watcher, h.sessionId);
        expect(forwarded).toEqual(encryptedWorkspace ? ['turn-x'] : []);
        expect(h.getHistory()[0]?.status).toBe(encryptedWorkspace ? 'pending' : 'failed');
        if (encryptedWorkspace) expect(snapshots).toEqual([]);
      } finally {
        h.watcher.stop();
      }
    }
  );

  it('retries missing execution evidence without retiring the pending turn, and cancels the retry on stop', async () => {
    vi.useFakeTimers();
    const dispatched = createDeferred();
    let originalAvailable = false;
    let starts = 0;
    const h = createAccessHarness({
      canUseMachine: async () => ({ outcome: 'allowed' }),
      dispatchPrepared: async (options) => {
        if (!originalAvailable) {
          await options.onExecutionDeferred?.();
          return;
        }
        starts += 1;
        dispatched.resolve();
      },
    });
    try {
      await runMaybeHandleSession(h.watcher, h.sessionId);
      expect(h.getHistory()[0]?.status).toBe('pending');
      expect(starts).toBe(0);
      originalAvailable = true;
      await vi.advanceTimersByTimeAsync(1000);
      await dispatched.promise;
      expect(starts).toBe(1);
      expect(h.getHistory()[0]?.status).toBe('pending');
      originalAvailable = false;
      await runMaybeHandleSession(h.watcher, h.sessionId);
      h.watcher.stop();
      originalAvailable = true;
      await vi.advanceTimersByTimeAsync(1000);
      expect(starts).toBe(1);
    } finally {
      h.watcher.stop();
      vi.useRealTimers();
    }
  });

  it('rechecks a waiting turn when its evidence arrives, with a timer fallback capped at five minutes', async () => {
    vi.useFakeTimers();
    const listeners = new Set<(roomId?: string) => void>();
    let attempts = 0;
    const h = createAccessHarness({
      canUseMachine: async () => ({ outcome: 'allowed' }),
      subscribeExecutionEvidence: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      dispatchPrepared: async (options) => {
        attempts += 1;
        await options.onExecutionDeferred?.();
      },
    });
    const evidence = (roomId?: string) => {
      for (const listener of listeners) listener(roomId);
    };
    try {
      await runMaybeHandleSession(h.watcher, h.sessionId);
      expect(attempts).toBe(1);
      // The fallback doubles from one second and never waits longer than five minutes.
      for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000]) {
        const before = attempts;
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(attempts).toBe(before);
        await vi.advanceTimersByTimeAsync(1);
        expect(attempts).toBe(before + 1);
      }
      for (let round = 0; round < 2; round += 1) {
        const before = attempts;
        await vi.advanceTimersByTimeAsync(299_999);
        expect(attempts).toBe(before);
        await vi.advanceTimersByTimeAsync(1);
        expect(attempts).toBe(before + 1);
      }
      // A new frame for another document does not touch this turn; its own frame,
      // or a confirmed ledger read (no document), rechecks it at once.
      let before = attempts;
      evidence('session-other');
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toBe(before);
      evidence(h.roomId);
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toBe(before + 1);
      before = attempts;
      evidence();
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toBe(before + 1);
      h.watcher.stop();
      before = attempts;
      evidence(h.roomId);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(attempts).toBe(before);
      expect(listeners.size).toBe(0);
    } finally {
      h.watcher.stop();
      vi.useRealTimers();
    }
  });

  it('rechecks a refused Automation input at most thirty seconds apart', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const h = createAccessHarness({
      canUseMachine: async () => ({ outcome: 'allowed' }),
      dispatchPrepared: async (options) => {
        attempts += 1;
        await options.onExecutionDeferred?.('automation-admission');
      },
    });
    try {
      await runMaybeHandleSession(h.watcher, h.sessionId);
      expect(attempts).toBe(1);
      for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
        const before = attempts;
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(attempts).toBe(before);
        await vi.advanceTimersByTimeAsync(1);
        expect(attempts).toBe(before + 1);
      }
    } finally {
      h.watcher.stop();
      vi.useRealTimers();
    }
  });

  it('does not fail or retire a pending turn when access verification is indeterminate', async () => {
    const canUseMachine = vi.fn(async () => ({
      outcome: 'indeterminate' as const,
      cause: 'network' as const,
      error: 'fetch failed',
    }));
    const h = createAccessHarness({ canUseMachine });

    await runMaybeHandleSession(h.watcher, h.sessionId);

    // The user's message must NOT be dispatched, NOR dropped.
    expect(h.watcher.hasPendingDispatchOtherThan(h.sessionId, 'turn-x')).toBe(false);
    expect(h.watcher.hasPendingDispatchOtherThan(h.sessionId, 'compact-turn')).toBe(true);
    expect(h.startSession).not.toHaveBeenCalled();
    expect(h.continueSession).not.toHaveBeenCalled();
    // Turn stays `pending` → still dispatchable (the bug used to mark it `failed`).
    expect(h.getHistory()[0]).toEqual(
      expect.objectContaining({ id: 'turn-x', status: 'pending', read: false })
    );
    // Dispatch bookkeeping must NOT advance, or the turn would be retired forever.
    expect(h.upsertDocMeta).not.toHaveBeenCalledWith(
      h.roomId,
      expect.objectContaining({ lastHandledUserMsgId: 'turn-x' })
    );

    h.watcher.stop(); // interrupt the background retry fiber
  });

  it('recovers and dispatches once access verification becomes available', async () => {
    let calls = 0;
    const canUseMachine = vi.fn(async () => {
      calls += 1;
      return calls === 1
        ? { outcome: 'indeterminate' as const, cause: 'network' as const, error: 'fetch failed' }
        : { outcome: 'allowed' as const };
    });
    const h = createAccessHarness({ canUseMachine });

    // Inline verify #1 → indeterminate → forks a retry fiber whose first
    // (immediate) attempt verifies allowed → re-enqueues → inline path dispatches.
    await runMaybeHandleSession(h.watcher, h.sessionId);
    await vi.waitFor(() => expect(h.startSession).toHaveBeenCalledTimes(1), { timeout: 3_000 });
    expect(h.continueSession).not.toHaveBeenCalled();

    h.watcher.stop();
  });

  it('dispatches owner-cached turns without blocking on remote access', async () => {
    const canUseMachine = vi.fn(async () => ({
      outcome: 'indeterminate' as const,
      cause: 'network' as const,
      error: 'fetch failed',
    }));
    const accessPolicy = {
      decide: vi.fn(() => Effect.succeed({ outcome: 'allow' as const, source: 'owner-cached' })),
    };
    const h = createAccessHarness({
      canUseMachine,
      accessPolicy,
      currentUserId: 'user-1',
    });

    await runMaybeHandleSession(h.watcher, h.sessionId);

    expect(h.startSession).toHaveBeenCalledTimes(1);
    expect(h.continueSession).not.toHaveBeenCalled();
    // Dispatch itself must not wait on the remote check, but a background
    // re-verification fires so online revocations still refresh the snapshot.
    await vi.waitFor(() => expect(canUseMachine).toHaveBeenCalledTimes(1));

    h.watcher.stop();
  });

  it('re-verifies an owner-cached dispatch against the real backend and clears the snapshot on deny (F1)', async () => {
    // The dispatch-path call hits the owner fast-path (structural allow); the
    // background recheck must set `forceBackendVerification` so the REAL
    // backend verdict is observed — here a definitive deny, which must clear
    // the optimistic-allow snapshot (D11) without failing the dispatched turn.
    const canUseMachine = vi.fn(async (args: { forceBackendVerification?: boolean }) =>
      args.forceBackendVerification
        ? { outcome: 'denied' as const, reason: 'not_visible' as const }
        : { outcome: 'allowed' as const }
    );
    const recordOwnerAccessSnapshot = vi.fn(async () => {});
    const accessPolicy = {
      decide: vi.fn(() => Effect.succeed({ outcome: 'allow' as const, source: 'owner-cached' })),
    };
    const h = createAccessHarness({
      canUseMachine,
      accessPolicy,
      currentUserId: 'user-1',
      recordOwnerAccessSnapshot,
    });

    await runMaybeHandleSession(h.watcher, h.sessionId);

    // The owner-cached dispatch itself is never blocked by the recheck.
    expect(h.startSession).toHaveBeenCalledTimes(1);
    // The injected backend IS consulted (owner fast-path bypassed)...
    await vi.waitFor(() =>
      expect(canUseMachine).toHaveBeenCalledWith(
        expect.objectContaining({ forceBackendVerification: true })
      )
    );
    // ...and its definitive deny clears the cached allow.
    await vi.waitFor(() => expect(recordOwnerAccessSnapshot).toHaveBeenCalledWith('denied'));
    expect(recordOwnerAccessSnapshot).not.toHaveBeenCalledWith('allowed');

    h.watcher.stop();
  });

  it('does not touch the snapshot when the owner recheck is indeterminate (offline)', async () => {
    // Snapshot write discipline: only confirmed online verdicts may change the
    // snapshot. Offline (indeterminate) rechecks must write nothing — the
    // cached allow stays valid until a real backend verdict replaces it.
    const canUseMachine = vi.fn(async () => ({
      outcome: 'indeterminate' as const,
      cause: 'network' as const,
      error: 'fetch failed',
    }));
    const recordOwnerAccessSnapshot = vi.fn(async () => {});
    const accessPolicy = {
      decide: vi.fn(() => Effect.succeed({ outcome: 'allow' as const, source: 'owner-cached' })),
    };
    const h = createAccessHarness({
      canUseMachine,
      accessPolicy,
      currentUserId: 'user-1',
      recordOwnerAccessSnapshot,
    });

    await runMaybeHandleSession(h.watcher, h.sessionId);

    expect(h.startSession).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(canUseMachine).toHaveBeenCalledWith(
        expect.objectContaining({ forceBackendVerification: true })
      )
    );
    await flushMicrotasks();
    expect(recordOwnerAccessSnapshot).not.toHaveBeenCalled();

    h.watcher.stop();
  });

  it('seeds the snapshot from a real backend verdict after an inline owner fast-path allow', async () => {
    // First-ever dispatch: no snapshot yet, so the policy falls through to the
    // inline check (owner fast-path allow). The background recheck must still
    // consult the real backend and record the confirmed allow so future
    // dispatches can use the owner-cached policy path.
    const canUseMachine = vi.fn(async () => ({ outcome: 'allowed' as const }));
    const recordOwnerAccessSnapshot = vi.fn(async () => {});
    const accessPolicy = {
      decide: vi.fn(() => Effect.succeed({ outcome: 'remote' as const })),
    };
    const h = createAccessHarness({
      canUseMachine,
      accessPolicy,
      currentUserId: 'user-1',
      recordOwnerAccessSnapshot,
    });

    await runMaybeHandleSession(h.watcher, h.sessionId);

    expect(h.startSession).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(canUseMachine).toHaveBeenCalledWith(
        expect.objectContaining({ forceBackendVerification: true })
      )
    );
    await vi.waitFor(() => expect(recordOwnerAccessSnapshot).toHaveBeenCalledWith('allowed'));

    h.watcher.stop();
  });

  it('dispatches a member turn from a backend-confirmed cache while the backend is unreachable', async () => {
    const runtime = ManagedRuntime.make(fileLockLayer);
    const dir = mkdtempSync(join(tmpdir(), 'lody-member-dispatch-'));
    const now = Date.parse('2026-10-15T16:00:00.000Z');
    try {
      const catalog = makeLocalWorkspaceCatalog({
        filePath: join(dir, 'workspace-catalog.json'),
        lockName: `member-dispatch-${basename(dir)}`,
        now: () => now,
      });
      await runtime.runPromise(
        catalog.cacheRemoteWorkspaces({
          identity: { userId: 'user-owner' },
          machine: { machineId: 'machine-1' },
          workspaces: [{ id: 'workspace-1', name: 'Alpha', slug: 'alpha', role: 'member' }],
        })
      );
      const cachedMembers = async () =>
        (await runtime.runPromise(catalog.read())).workspaces[0]?.memberAccessSnapshots ?? [];
      // The harness turn is authored by user-1, a member of the owner's machine.
      const dispatchWithBackend = async (backendVerdict: MachineAccessVerification) => {
        const h = createAccessHarness({
          canUseMachine: async () => backendVerdict,
          accessPolicy: makeSessionAccessPolicy(catalog, () => now),
          currentUserId: 'user-owner',
          recordMemberAccessSnapshot: async ({ requesterUserId, localProjectId, verdict }) =>
            await runtime.runPromise(
              catalog.recordMemberAccessSnapshot({
                workspaceId: 'workspace-1',
                requesterUserId,
                ...(localProjectId ? { localProjectId } : {}),
                ownerUserId: 'user-owner',
                machineId: 'machine-1',
                verifiedAt: verdict === 'allowed' ? new Date(now).toISOString() : null,
              })
            ),
        });
        await runMaybeHandleSession(h.watcher, h.sessionId);
        return h;
      };
      const offline = {
        outcome: 'indeterminate' as const,
        cause: 'network' as const,
        error: 'fetch failed',
      };

      // Without a cached verdict an outage keeps the member turn pending.
      const uncached = await dispatchWithBackend(offline);
      expect(uncached.startSession).not.toHaveBeenCalled();
      uncached.watcher.stop();

      // An online allow seeds the cache...
      const online = await dispatchWithBackend({ outcome: 'allowed' });
      expect(online.startSession).toHaveBeenCalledTimes(1);
      await vi.waitFor(async () =>
        expect(await cachedMembers()).toEqual([
          {
            requesterUserId: 'user-1',
            ownerUserId: 'user-owner',
            machineId: 'machine-1',
            verifiedAt: new Date(now).toISOString(),
          },
        ])
      );
      online.watcher.stop();

      // ...so the same outage no longer blocks the member's next turn.
      const cached = await dispatchWithBackend(offline);
      expect(cached.startSession).toHaveBeenCalledTimes(1);
      await flushMicrotasks();
      expect(await cachedMembers()).toHaveLength(1);
      cached.watcher.stop();

      // A definitive deny clears the entry, sending the next turn back to remote.
      const revoked = await dispatchWithBackend({ outcome: 'denied', reason: 'not_visible' });
      await vi.waitFor(async () => expect(await cachedMembers()).toEqual([]));
      revoked.watcher.stop();
      const afterRevoke = await dispatchWithBackend(offline);
      expect(afterRevoke.startSession).not.toHaveBeenCalled();
      afterRevoke.watcher.stop();
    } finally {
      await runtime.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails the turn visibly when the background retry reaches a definitive denial', async () => {
    let calls = 0;
    const canUseMachine = vi.fn(async () => {
      calls += 1;
      return calls === 1
        ? { outcome: 'indeterminate' as const, cause: 'network' as const, error: 'fetch failed' }
        : { outcome: 'denied' as const, reason: 'not_visible' as const };
    });
    const recordChatFailure = vi.fn(async () => {});
    const h = createAccessHarness({ canUseMachine, recordChatFailure });

    await runMaybeHandleSession(h.watcher, h.sessionId);
    await vi.waitFor(
      () =>
        expect(h.getHistory()[0]).toEqual(
          expect.objectContaining({ id: 'turn-x', status: 'failed', read: true })
        ),
      { timeout: 3_000 }
    );
    expect(h.startSession).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(recordChatFailure).toHaveBeenCalledWith(
        expect.anything(),
        'machine_access_denied',
        expect.any(String)
      )
    );

    h.watcher.stop();
  });

  it.each([
    { deliveryOrder: 'content-first', versioned: false, automation: false },
    { deliveryOrder: 'metadata-first', versioned: false, automation: false },
    { deliveryOrder: 'content-first', versioned: true, automation: false },
    { deliveryOrder: 'metadata-first', versioned: true, automation: false },
    { deliveryOrder: 'content-first', versioned: true, automation: true },
  ])(
    'automatically dispatches a queued message after turn completion with $deliveryOrder delivery (versioned=$versioned, automation=$automation)',
    async ({ deliveryOrder, versioned, automation }) => {
      vi.useFakeTimers();
      const sessionId = 'queue-arrival-order' as SessionId;
      const roomId = `session-${sessionId}`;
      // The previous turn has completed; only the queue watermark can keep this
      // otherwise idle session watched. The two planes are delivered separately.
      let meta: SessionMeta = {
        id: sessionId,
        machineId: 'machine-1',
        userId: 'user-1',
        createdAt: '2026-10-27T00:00:00.000Z',
        cliType: 'builtin',
        agentType: 'codex',
        status: { type: 'idle' },
        latestUserMsgId: 'previous-turn',
        lastHandledUserMsgId: 'previous-turn',
        messageQueueUpdatedAt: 10,
        messageQueueCheckedAt: 10,
      };
      let onMetadata: (event: { kind: 'doc-metadata'; docId: string }) => void = () => {};
      const repo = {
        getMeta: () => ({ scan: async () => [{ key: ['e', roomId], value: true }] }),
        getDocMeta: async () => ({ meta }),
        upsertDocMeta: async (_roomId: string, patch: Partial<SessionMeta>) => {
          meta = { ...meta, ...patch };
          onMetadata({ kind: 'doc-metadata', docId: roomId });
        },
        watch: (listener: typeof onMetadata) => {
          onMetadata = listener;
          return {
            unsubscribe: () => {
              onMetadata = () => {};
            },
          };
        },
        flush: async () => {},
      };
      const doc = new SessionDocument(
        repo as never,
        sessionId,
        async () => {},
        createSilentLogger()
      );
      doc.roomId = roomId;
      composeTestSessionDoc(doc, {
        history: [
          { ...createPendingUserTurn('previous-turn', 'previous input'), status: 'handled' },
        ],
      });
      // The fixture composes storage without init(); bind the real backend for
      // subscribeSessionChanges, as SessionDocument.init() does in production.
      const backend = await createSessionBackend(doc);
      vi.spyOn(doc, 'getSessionBackend').mockReturnValue(backend);
      const errors: unknown[] = [];
      const dispatched: string[] = [];
      const watcher = createWatcher({
        logger: {
          ...createSilentLogger(),
          error: (...args) => {
            errors.push(args);
          },
        },
        machineId: 'machine-1',
        workspaceId: 'workspace-1' as WorkspaceId,
        workspaceDocument: {
          repo,
          getOrCreateSessionDoc: async () => doc,
          onMetaRoomSynced: () => () => {},
        } as unknown as LoroDocumentManager,
        executionService: {
          getExecutionSnapshot: () => ({
            hasActiveTurn: false,
            hasBlockingPendingCreate: false,
            hasReusableSession: false,
          }),
          startSession: async (request: { userTurnId: string }) => {
            dispatched.push(request.userTurnId);
            await (
              await createSessionBackend(doc)
            ).applyHistoryAction({
              kind: 'user-status',
              turnId: request.userTurnId,
              status: 'handled',
            });
            await repo.upsertDocMeta(roomId, { lastHandledUserMsgId: request.userTurnId });
          },
          continueSession: async () => {},
        } as unknown as SessionExecutionService,
        canUseMachine: createAllowMachineAccess(),
      });
      // Observe existing work only: never enqueue a check to rescue the late row.
      const work = watcher as unknown as {
        metadataReconcileChain: Promise<void>;
        metadataReconcileDrainScheduled: boolean;
        sessionCheckChains: Map<SessionId, Promise<void>>;
        watchedSessions: Map<SessionId, unknown>;
      };
      const drain = async () => {
        do {
          await vi.runAllTimersAsync();
          await Promise.all([work.metadataReconcileChain, ...work.sessionCheckChains.values()]);
        } while (work.metadataReconcileDrainScheduled || work.sessionCheckChains.size > 0);
      };
      try {
        await watcher.start();
        await drain();
        expect(work.watchedSessions.has(sessionId)).toBe(false);
        expect(dispatched).toEqual([]);
        if (automation) {
          let signed:
            | { targetMachineId: string; userTurnId: string; inputConfig: unknown }
            | undefined;
          const adapter = new AutomationSessionActionsLegacy({
            lody: {
              documentManager: {
                repo,
                getOrCreateSessionDoc: async () => doc,
                isEncryptedWorkspace: () => true,
                signMachineInput: async (input: NonNullable<typeof signed>) => {
                  signed = input;
                  return 'B'.repeat(131);
                },
              },
              getAutomationSessionAuthority: () => ({ acceptInput: async () => true }),
            },
          } as unknown as ConstructorParameters<typeof AutomationSessionActionsLegacy>[0]);
          vi.spyOn(adapter, 'authorize').mockResolvedValue({ value: 'yes' });
          const receipt = {
            id: 'automation-operation',
            sessionId,
            turnId: 'late-queued-turn',
            createdAt: 1,
            rule: { ownerUserId: 'user-1' },
            intent: {
              action: {
                kind: 'agent.invoke',
                parameters: {
                  target: { kind: 'existing', sessionId, onUnavailable: 'blocked' },
                  input: { kind: 'external_event', ref: 'event' },
                  ifBusy: 'enqueue',
                },
              },
            },
            prepared: {
              config: { prompt: 'queued input', cliType: 'builtin', agentType: 'codex' },
            },
          } as unknown as Parameters<typeof adapter.submit>[0];
          expect(await adapter.submit(receipt)).toEqual({ state: 'queued' });
          await drain();
          expect(errors).toEqual([]);
          expect({ dispatched, queued: await doc.getMessageQueue() }).toEqual({
            dispatched: ['late-queued-turn'],
            queued: [],
          });
          // What the machine signed must be what promotion wrote, or encrypted starts refuse.
          const promoted = await doc.sessionData.history.readTurn('late-queued-turn');
          if (promoted.state !== 'ready') throw new Error('promoted turn missing');
          expect(signed).toMatchObject({
            targetMachineId: 'machine-1',
            userTurnId: 'late-queued-turn',
          });
          expect(turnExecutionDigest({ inputConfig: promoted.turn.inputConfig })).toBeDefined();
          expect(turnExecutionDigest({ inputConfig: signed?.inputConfig })).toBe(
            turnExecutionDigest({ inputConfig: promoted.turn.inputConfig })
          );
          return;
        }
        const sender = new SessionDocument(
          repo as never,
          sessionId,
          async () => {},
          createSilentLogger()
        );
        const senderLoro = composeTestSessionDoc(sender, { doc: doc.handle.doc.fork() });
        let update: Uint8Array;
        let frontiers: ReturnType<LoroDoc['frontiers']>;
        try {
          await sender.pushMessageQueue(createQueueItem('late-queued-turn'));
          update = senderLoro.export({ mode: 'update', from: doc.handle.doc.version() });
          frontiers = senderLoro.frontiers();
        } finally {
          sender.mirror.dispose();
        }
        if (deliveryOrder === 'content-first') doc.handle.doc.import(update);
        await repo.upsertDocMeta(roomId, {
          messageQueueUpdatedAt: 20,
          ...(versioned ? { messageQueueUpdateVersion: { updatedAt: 20, frontiers } } : {}),
        });
        await drain();
        if (deliveryOrder === 'metadata-first') {
          expect(meta.messageQueueCheckedAt).toBe(10);
          doc.handle.doc.import(update);
          await drain();
        }
        expect(errors).toEqual([]);
        expect({
          dispatched,
          queued: (await doc.getMessageQueue()).map((item) => item.userTurnId),
        }).toEqual({ dispatched: ['late-queued-turn'], queued: [] });
        if (versioned) expect(meta.messageQueueCheckedAt).toBe(20);
      } finally {
        watcher.stop();
        doc.mirror.dispose();
        vi.useRealTimers();
      }
    }
  );

  it('keeps the queue signal open while a queued row could not be promoted', async () => {
    const id = 'queue-held' as SessionId;
    let meta = {
      id,
      machineId: 'machine-1',
      userId: 'user-1',
      createdAt: '2026-10-26T00:00:00.000Z',
      cliType: 'builtin',
      agentType: 'codex',
      status: { type: 'idle' },
      messageQueueUpdatedAt: 5,
      messageQueueCheckedAt: 1,
    } as SessionMeta;
    const repo = {
      getDocMeta: async () => ({ meta }),
      upsertDocMeta: async (_room: string, patch: Partial<SessionMeta>) => {
        meta = { ...meta, ...patch };
      },
    };
    const doc = new SessionDocument(repo as never, id, async () => {}, createSilentLogger());
    doc.roomId = `session-${id}`;
    composeTestSessionDoc(doc, {
      history: [
        { id: 'prior', role: 'user', status: 'failed', items: [], timestamp: 't0' },
        {
          id: 'assistant:prior',
          role: 'assistant',
          userTurnId: 'prior',
          items: [],
          timestamp: 't1',
        },
      ],
    });
    const service = new SessionExecutionService({
      logger: createSilentLogger(),
      workspaceId: 'workspace-1',
      workspaceDocument: { repo, getOrCreateSessionDoc: async () => doc },
      turnFinalization: {},
      clearSessionActivePresence: vi.fn(),
      sessionManager: { getSession: () => null, getPendingSession: () => null },
    } as unknown as ConstructorParameters<typeof SessionExecutionService>[0]);
    await doc.pushMessageQueue(createQueueItem('held'));
    // Another session rewrite holds the lease during the first check.
    let leaseFree = false;
    const startSession = vi.fn(async () => {});
    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument: { repo, getOrCreateSessionDoc: async () => doc } as never,
      executionService: {
        closeDeadAssistantTurn: service.closeDeadAssistantTurn.bind(service),
        getExecutionSnapshot: () => ({
          hasActiveTurn: false,
          hasBlockingPendingCreate: false,
          hasReusableSession: false,
        }),
        tryAcquireSessionRewriteConflictLease: () => (leaseFree ? () => {} : null),
        startSession,
        continueSession: vi.fn(async () => {}),
      } as unknown as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
    });
    try {
      await runMaybeHandleSession(watcher, id);
      expect(await doc.getMessageQueue()).toHaveLength(1);
      expect(meta.messageQueueCheckedAt).toBe(1);

      const finished = async () =>
        (await doc.sessionData.history.readTurn('assistant:prior')).turn?.finished;
      expect(await finished()).not.toBe(true);
      leaseFree = true;
      await runMaybeHandleSession(watcher, id);
      expect(await doc.getMessageQueue()).toHaveLength(0);
      expect(await finished()).toBe(true);
      expect(startSession).toHaveBeenCalledWith(expect.objectContaining({ userTurnId: 'held' }), {
        dispatchSource: 'queue',
      });
    } finally {
      doc.mirror.dispose();
    }
  });

  it('hydrates queued mq items into pending turns before dispatching', async () => {
    const continueSession = vi.fn(async () => {});
    const startSession = vi.fn(async () => {});
    const cancelSession = vi.fn(async () => ({ success: true }));
    const sessionId = 'session-mq-1' as SessionId;
    const roomId = `session-${sessionId}`;
    let history: SessionHistoryInput[] = [];
    let promotedPointer: string | undefined;
    const queue = [
      {
        $cid: 'mq-1',
        task: 'queued hello',
        userId: 'user-1',
        userName: 'Alice Chen',
        timestamp: new Date().toISOString(),
        project: undefined,
        acpSessionConfig: {
          prompt: 'queued hello',
          inputBlocks: [{ type: 'text', text: 'queued hello' }],
          cliType: 'builtin',
          agentType: 'codex',
          agentRoleId: 'role-reviewer',
          agentRoleRevision: 7,
          agentRoleSnapshot: {
            id: 'role-reviewer',
            revision: 7,
            name: 'Frozen reviewer',
            emoji: '🔎',
          },
        },
      },
    ];

    const sessionDoc = withHistoryPort({
      mirror: {
        subscribe: vi.fn(() => vi.fn()),
      },
      getMetaState: vi.fn(async () => ({
        id: sessionId,
        machineId: 'machine-1',
        userId: 'user-1',
        createdAt: new Date().toISOString(),
        cliType: 'builtin',
        agentType: 'codex',
        status: { type: 'idle' },
        messageQueueUpdatedAt: 1,
      })),
      getHistory: vi.fn(() => history),
      peekReadyMessageQueue: vi.fn(async () => queue[0] ?? null),
      removeMessageQueueItem: vi.fn(async () => {
        queue.shift();
      }),
      appendUserTurn: vi.fn(async (entry: SessionHistoryInput) => {
        history = [...history, entry];
        promotedPointer = entry.id;
      }),
      updateHistory: vi.fn(
        async (updateFn: (items: SessionHistoryInput[]) => SessionHistoryInput[]) => {
          history = updateFn(history);
        }
      ),
      setStatus: vi.fn(async () => {}),
      waitForRemoteSync: vi.fn(async () => {}),
    });

    const workspaceDocument = {
      repo: {
        getMeta: () => ({
          scan: vi.fn(async () => [{ key: ['e', roomId], value: true }]),
        }),
        getDocMeta: vi.fn(async () => ({
          meta: {
            id: sessionId,
            machineId: 'machine-1',
            userId: 'user-1',
            createdAt: new Date().toISOString(),
            cliType: 'builtin',
            agentType: 'codex',
            status: { type: 'idle' },
            messageQueueUpdatedAt: 1,
          },
        })),
        watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
      },
      getOrCreateSessionDoc: vi.fn(async () => withSessionData(sessionDoc)),
      onMetaRoomSynced: vi.fn(() => vi.fn()),
    } as unknown as LoroDocumentManager;

    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument,
      executionService: {
        getExecutionSnapshot: vi.fn(() => ({
          hasActiveTurn: false,
          hasBlockingPendingCreate: false,
          hasReusableSession: false,
        })),
        continueSession,
        startSession,
        cancelSession,
      } as unknown as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
    });

    await watcher.start();

    await vi.waitFor(() => {
      expect(startSession).toHaveBeenCalledTimes(1);
    });
    expect(queue).toHaveLength(0);
    expect(history[0]).toEqual(
      expect.objectContaining({
        id: 'queued-mq-1',
        role: 'user',
        status: 'pending',
        userId: 'user-1',
        author: { v: 1, kind: 'human', userId: 'user-1', name: 'Alice Chen' },
        inputConfig: expect.objectContaining({
          agentRoleId: 'role-reviewer',
          agentRoleRevision: 7,
          agentRoleSnapshot: {
            id: 'role-reviewer',
            revision: 7,
            name: 'Frozen reviewer',
            emoji: '🔎',
          },
        }),
      })
    );
    // The promoted turn is published for dispatch, not just written to history.
    expect(promotedPointer).toBe('queued-mq-1');
    expect(startSession).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'session/create',
        sessionId,
        userTurnId: 'queued-mq-1',
        acpSessionConfig: expect.objectContaining({
          agentRoleId: 'role-reviewer',
          agentRoleRevision: 7,
          agentRoleSnapshot: {
            id: 'role-reviewer',
            revision: 7,
            name: 'Frozen reviewer',
            emoji: '🔎',
          },
        }),
      }),
      { dispatchSource: 'queue' }
    );
  });

  it('repairs activation after a history-only queue commit without duplicating or replaying turns', async () => {
    const id = 'queue-retry' as SessionId;
    let meta = {
      id,
      machineId: 'machine-1',
      userId: 'user-1',
      createdAt: '2026-09-09',
      cliType: 'builtin',
      agentType: 'codex',
      status: { type: 'idle' },
      latestUserMsgId: 'previous',
      lastHandledUserMsgId: 'previous',
    } as SessionMeta;
    let rejectPointer = true;
    const repo = {
      getDocMeta: async () => ({ meta }),
      upsertDocMeta: async (_room: string, patch: Partial<SessionMeta>) => {
        if (rejectPointer) throw new Error('pointer-unavailable');
        meta = { ...meta, ...patch };
      },
    };
    const doc = new SessionDocument(repo as never, id, async () => {}, createSilentLogger());
    const loro = new LoroDoc();
    composeTestSessionDoc(doc, { doc: loro });
    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument: { repo } as never,
      executionService: {} as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
    });
    const promote = (
      watcher as unknown as {
        promoteNextQueuedMessage: (
          doc: SessionDocument,
          meta: SessionMeta,
          history: SessionHistoryInput[]
        ) => Promise<SessionHistoryInput | null>;
      }
    ).promoteNextQueuedMessage.bind(watcher);
    const enqueue = () =>
      doc.pushMessageQueue({
        userTurnId: 'queued',
        task: 'hello',
        userId: 'user-1',
        timestamp: '2026-09-09',
        acpSessionConfig: {
          prompt: 'hello',
          cliType: 'builtin',
          agentType: 'codex',
        },
      } as never);
    try {
      await enqueue();
      const attempt = async () => promote(doc, meta, await doc.sessionData.history.readAll());
      await expect(attempt()).rejects.toThrow('pointer-unavailable');
      expect(loro.getList('history').length).toBe(1);
      expect(await doc.getMessageQueue()).toHaveLength(1);
      await expect(attempt()).rejects.toThrow('pointer-unavailable');
      expect(await doc.getMessageQueue()).toHaveLength(1);
      rejectPointer = false;
      meta.latestUserMsgId = 'other';
      expect(await attempt()).toBeNull();
      expect(meta.latestUserMsgId).toBe('other');
      expect(await doc.getMessageQueue()).toHaveLength(1);
      meta.lastHandledUserMsgId = 'other';
      expect((await attempt())?.id).toBe('queued');
      expect(getPendingUserTurnActivationId(meta)).toBe('queued');
      expect(await doc.getMessageQueue()).toHaveLength(0);
      expect(loro.getList('history').length).toBe(1);
      // A resurrected queue row must not replay even if history status is stale.
      meta.lastHandledUserMsgId = 'queued';
      await enqueue();
      expect(await attempt()).toBeNull();
      expect(hasPendingUserTurnActivation(meta)).toBe(false);
      expect(await doc.getMessageQueue()).toHaveLength(0);
    } finally {
      doc.mirror.dispose();
    }
  });

  it('recovers queue promotion receipts in queue order using fresh state for each receipt', async () => {
    const fixture = await createQueueRecoveryFixture({
      sessionId: 'session-queue-recovery-order' as SessionId,
      meta: {
        queuePromotionLedger: {
          'queue:turn-1': createQueueReceipt('turn-1'),
          'queue:turn-2': createQueueReceipt('turn-2'),
        },
      },
      queue: [createQueueItem('turn-1'), createQueueItem('turn-2')],
    });
    try {
      await fixture.recover(fixture.doc, fixture.meta());

      expect((await fixture.doc.sessionData.history.readAll()).map((entry) => entry.id)).toEqual([
        'turn-1',
      ]);
      expect((await fixture.doc.getMessageQueue()).map((item) => item.userTurnId)).toEqual([
        'turn-2',
      ]);
      expect(fixture.meta().queuePromotionLedger?.['queue:turn-1']?.state).toBe('queue_consumed');
      expect(fixture.meta().queuePromotionLedger?.['queue:turn-2']?.state).toBe('prepared');

      // Once the first activation is handled, the next recovery pass can use
      // the newly exposed queue head. It must not reuse the first pass's queue
      // or metadata snapshot.
      await fixture.updateMeta({ lastHandledUserMsgId: 'turn-1' });
      await fixture.recover(fixture.doc, fixture.meta());

      expect((await fixture.doc.sessionData.history.readAll()).map((entry) => entry.id)).toEqual([
        'turn-1',
        'turn-2',
      ]);
      expect(await fixture.doc.getMessageQueue()).toHaveLength(0);
      expect(fixture.meta().queuePromotionLedger?.['queue:turn-2']?.state).toBe('queue_consumed');
    } finally {
      fixture.dispose();
    }
  });

  it('does not replay an old activation when its queue row is gone and a newer activation is pending', async () => {
    const oldTurn = createPendingUserTurn('turn-old', 'old queued input');
    const fixture = await createQueueRecoveryFixture({
      sessionId: 'session-queue-recovery-newer-activation' as SessionId,
      meta: {
        latestUserMsgId: 'turn-newer',
        lastHandledUserMsgId: 'turn-before',
        queuePromotionLedger: {
          'queue:turn-old': createQueueReceipt('turn-old', 'activation_published'),
        },
      },
      history: [oldTurn],
    });
    try {
      await fixture.recover(fixture.doc, fixture.meta());

      expect(fixture.meta().latestUserMsgId).toBe('turn-newer');
      expect(fixture.meta().queuePromotionLedger?.['queue:turn-old']?.state).toBe(
        'activation_published'
      );
      expect(await fixture.doc.getMessageQueue()).toHaveLength(0);
      expect((await fixture.doc.sessionData.history.readAll()).map((entry) => entry.id)).toEqual([
        'turn-old',
      ]);
    } finally {
      fixture.dispose();
    }
  });

  it('retires a queue receipt when its history entry is already terminal without publishing activation', async () => {
    const terminalTurn: SessionHistoryInput = {
      ...createPendingUserTurn('turn-terminal', 'already handled'),
      status: 'handled',
      read: true,
    };
    const fixture = await createQueueRecoveryFixture({
      sessionId: 'session-queue-recovery-terminal' as SessionId,
      meta: {
        queuePromotionLedger: {
          'queue:turn-terminal': createQueueReceipt('turn-terminal', 'activation_published'),
        },
      },
      history: [terminalTurn],
      queue: [createQueueItem('turn-terminal')],
    });
    const publish = vi.spyOn(fixture.doc, 'publishUserTurnActivation');
    try {
      await fixture.recover(fixture.doc, fixture.meta());

      expect(publish).not.toHaveBeenCalled();
      expect(await fixture.doc.getMessageQueue()).toHaveLength(0);
      expect(fixture.meta().queuePromotionLedger?.['queue:turn-terminal']?.state).toBe(
        'queue_consumed'
      );
    } finally {
      publish.mockRestore();
      fixture.dispose();
    }
  });

  it('drops a resurrected queue item whose user turn already exists in history', async () => {
    const sessionId = 'session-mq-resurrected' as SessionId;
    const turnId = 'turn-mq-resurrected';
    const existingTurn = {
      ...createPendingUserTurn(turnId, 'queued hello'),
      status: 'handled' as const,
      read: true,
    };
    const peekReadyMessageQueue = vi.fn(async () => ({
      $cid: 'mq-resurrected',
      task: 'queued hello',
      userId: 'user-1',
      userTurnId: turnId,
      timestamp: new Date().toISOString(),
      project: undefined,
      acpSessionConfig: {
        prompt: 'queued hello',
        inputBlocks: [{ type: 'text' as const, text: 'queued hello' }],
        cliType: 'builtin' as const,
        agentType: 'codex' as const,
      },
    }));
    const updateHistory = vi.fn(async () => {});
    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument: {} as LoroDocumentManager,
      executionService: {
        getExecutionSnapshot: vi.fn(() => ({
          hasActiveTurn: false,
          hasBlockingPendingCreate: false,
          hasReusableSession: false,
        })),
        continueSession: vi.fn(async () => {}),
        startSession: vi.fn(async () => {}),
        cancelSession: vi.fn(async () => ({ success: true })),
      } as unknown as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
    });
    const promoteNextQueuedMessage = (
      watcher as unknown as {
        promoteNextQueuedMessage: (
          sessionDoc: {
            peekReadyMessageQueue: typeof peekReadyMessageQueue;
            updateHistory: typeof updateHistory;
            removeMessageQueueItem: (cid: string) => Promise<void>;
            appendUserTurn?: (entry: SessionHistoryInput) => Promise<void>;
            getMetaState?: () => Promise<SessionMeta | undefined>;
          },
          meta: SessionMeta,
          history: SessionHistoryInput[]
        ) => Promise<SessionHistoryInput | null>;
      }
    ).promoteNextQueuedMessage.bind(watcher);

    const promoted = await promoteNextQueuedMessage(
      withHistoryPort({
        peekReadyMessageQueue,
        updateHistory,
        getHistory: () => [existingTurn],
        removeMessageQueueItem: vi.fn(async () => {}),
      }),
      {
        id: sessionId,
        machineId: 'machine-1',
        userId: 'user-1',
        createdAt: new Date().toISOString(),
        cliType: 'builtin',
        agentType: 'codex',
        status: { type: 'idle' },
      },
      [existingTurn]
    );

    expect(promoted).toBeNull();
    expect(updateHistory).not.toHaveBeenCalled();
    const remainingQueue = [await peekReadyMessageQueue()];
    const failingMeta: SessionMeta = {
      id: sessionId,
      machineId: 'machine-1',
      userId: 'user-1',
      createdAt: '2026-09-09T00:00:00Z',
      cliType: 'builtin',
      agentType: 'codex',
      status: { type: 'idle' },
    };
    const failingDoc = withHistoryPort({
      getMetaState: async () => failingMeta,
      peekReadyMessageQueue: async () => remainingQueue[0] ?? null,
      removeMessageQueueItem: async () => {
        remainingQueue.shift();
      },
      appendUserTurn: async () => {
        throw new Error('synthetic-write-rejected');
      },
      updateHistory,
    });
    await expect(promoteNextQueuedMessage(failingDoc, failingMeta, [])).rejects.toThrow(
      'synthetic-write-rejected'
    );
    expect(remainingQueue).toHaveLength(1);
    expect(remainingQueue[0]?.userTurnId).toBe(turnId);
  });

  /**
   * Promotion is a dispatch producer. A queued turn that never passes through
   * `latestUserMsgId` while `lastHandledUserMsgId` advances to it leaves the two
   * pointers permanently unequal once the queue drains, which every activation
   * reader treats as a turn still waiting to be delivered.
   */
  const promoteQueuedMessage = async (
    initialMeta: SessionMeta,
    queuedTurnId: string
  ): Promise<SessionMeta> => {
    const roomId = `session-${initialMeta.id}`;
    let meta = initialMeta;
    const upsertDocMeta = vi.fn(async (_roomId: string, patch: Partial<SessionMeta>) => {
      meta = { ...meta, ...patch };
    });
    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument: {
        repo: { upsertDocMeta },
      } as unknown as LoroDocumentManager,
      executionService: {
        getExecutionSnapshot: vi.fn(() => ({
          hasActiveTurn: false,
          hasBlockingPendingCreate: false,
          hasReusableSession: false,
        })),
        continueSession: vi.fn(async () => {}),
        startSession: vi.fn(async () => {}),
        cancelSession: vi.fn(async () => ({ success: true })),
      } as unknown as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
    });

    // A real SessionDocument over real storage, so promotion runs the real
    // `appendUserTurn` binding rather than a fake that could drift from it.
    const realDoc = new SessionDocument(
      {
        getDocMeta: async () => ({ meta }),
        upsertDocMeta,
        flush: async () => {},
      } as unknown as ConstructorParameters<typeof SessionDocument>[0],
      initialMeta.id,
      async () => {},
      createSilentLogger()
    );
    realDoc.roomId = roomId;
    composeTestSessionDoc(realDoc);
    const sessionDoc = Object.assign(realDoc, {
      peekReadyMessageQueue: vi.fn(async () => ({
        $cid: 'mq-pointer',
        task: 'queued hello',
        userId: 'user-1',
        userTurnId: queuedTurnId,
        timestamp: new Date().toISOString(),
        project: undefined,
        acpSessionConfig: {
          prompt: 'queued hello',
          inputBlocks: [{ type: 'text' as const, text: 'queued hello' }],
          cliType: 'builtin' as const,
          agentType: 'codex' as const,
        },
      })),
    });

    const promoted = await (
      watcher as unknown as {
        promoteNextQueuedMessage: (
          doc: typeof sessionDoc,
          meta: SessionMeta,
          history: SessionHistoryInput[]
        ) => Promise<SessionHistoryInput | null>;
      }
    ).promoteNextQueuedMessage.bind(watcher)(sessionDoc, meta, []);

    expect(promoted?.id).toBe(queuedTurnId);
    return meta;
  };

  it('promotes an encrypted queue item with its signed intent and an unchanged content digest', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'queued-execution-origin-'));
    const queuedConfig = {
      prompt: 'synthetic queue prompt',
      cliType: 'builtin',
      agentType: 'codex',
    };
    const signedIntent = 'A'.repeat(227);
    const id = 'queue-origin' as SessionId;
    let meta = {
      id,
      machineId: 'machine-1',
      userId: 'user-1',
      cliType: 'builtin',
      agentType: 'codex',
      createdAt: '2026-10-30T00:00:00.000Z',
      status: { type: 'idle' },
    } as SessionMeta;
    const repo = {
      getDocMeta: async () => ({ meta }),
      upsertDocMeta: async (_room: string, patch: Partial<SessionMeta>) => {
        meta = { ...meta, ...patch };
      },
    };
    const doc = new SessionDocument(repo as never, id, async () => {}, createSilentLogger());
    const loro = new LoroDoc();
    composeTestSessionDoc(doc, { doc: loro });
    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument: { repo } as never,
      encryptedWorkspace: true,
      executionService: {} as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
    });
    try {
      await doc.pushMessageQueue({
        userTurnId: 'queued-turn',
        task: 'synthetic queue prompt',
        userId: 'user-1',
        timestamp: '2026-10-30T20:17:36.812Z',
        acpSessionConfig: queuedConfig,
        e2eeIntent: signedIntent,
      } as never);
      const promoted = await (
        watcher as unknown as {
          promoteNextQueuedMessage: (
            doc: SessionDocument,
            meta: SessionMeta,
            history: SessionHistoryInput[]
          ) => Promise<SessionHistoryInput | null>;
        }
      ).promoteNextQueuedMessage(doc, meta, []);
      if (!promoted) throw new Error('queue promotion failed');
      // The machine adds `resume` and normalizes the row; the author's signature still covers it.
      expect(promoted).toMatchObject({ queuedInput: true, e2eeIntent: signedIntent });
      expect(turnExecutionDigest({ inputConfig: promoted.inputConfig })).toBe(
        turnExecutionDigest({ inputConfig: queuedConfig })
      );
      const stored = await doc.sessionData.history.readTurn(promoted.id);
      expect(stored.state).toBe('ready');
      if (stored.state === 'ready')
        expect(promoted.inputConfig).toStrictEqual(stored.turn.inputConfig);
      expect(await doc.getMessageQueue()).toEqual([]);
    } finally {
      watcher.stop();
      doc.mirror.dispose();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('builds an encrypted turn request under the verified requester', async () => {
    const id = 'encrypted-requester' as SessionId;
    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument: {} as never,
      executionService: {} as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
      encryptedWorkspace: true,
      resolveEncryptedRequester: async () => ({ userId: 'e2ee-member:verified' }),
    });
    const request = await (
      watcher as unknown as {
        buildChatRequestFromHistoryEntry: (
          meta: SessionMeta,
          entry: SessionHistoryInput,
          launch: undefined,
          user: { name: string; email: string },
          requesterUserId?: string
        ) => Promise<{ userId: string; userName: string }>;
      }
    ).buildChatRequestFromHistoryEntry(
      { id, userId: 'label', cliType: 'builtin', agentType: 'codex' } as SessionMeta,
      {
        id: 'turn',
        role: 'user',
        userId: 'label',
        items: [{ type: 'text', text: 'hello' }],
        timestamp: '2026-11-06T00:00:00.000Z',
      } as SessionHistoryInput,
      undefined,
      { name: 'Label Name', email: 'label@example.com' },
      'e2ee-member:verified'
    );
    expect(request).toMatchObject({ userId: 'e2ee-member:verified', userName: 'Label Name' });
  });

  it('leaves no pending activation once a promoted queue turn is handled', async () => {
    // The settled state after a direct send has run: both pointers name it.
    const afterPromotion = await promoteQueuedMessage(
      {
        id: 'session-mq-pointer' as SessionId,
        machineId: 'machine-1',
        userId: 'user-1',
        createdAt: new Date().toISOString(),
        cliType: 'builtin',
        agentType: 'codex',
        status: { type: 'idle' },
        latestUserMsgId: 'direct-1',
        lastHandledUserMsgId: 'direct-1',
      },
      'queued-1'
    );

    // The promoted turn is the activation the machine now owes an answer for.
    expect(getPendingUserTurnActivationId(afterPromotion)).toBe('queued-1');

    // Ordinary execution finishing that turn writes only `lastHandledUserMsgId`.
    // Both pointers must land on the same turn, or the watcher spends
    // HISTORY_SYNC_WAIT_TIMEOUT_MS waiting for an entry that already ran and
    // then reports a bogus `message_delivery_failed`.
    const afterHandled: SessionMeta = { ...afterPromotion, lastHandledUserMsgId: 'queued-1' };
    expect(hasPendingUserTurnActivation(afterHandled)).toBe(false);
  });

  it('keeps a missing-history marker when promoting a queued turn', async () => {
    // Unlike a resend, promotion does not supersede the acknowledged entry, so
    // clearing the marker here would let its stale `pending` copy dispatch.
    const afterPromotion = await promoteQueuedMessage(
      {
        id: 'session-mq-marker' as SessionId,
        machineId: 'machine-1',
        userId: 'user-1',
        createdAt: new Date().toISOString(),
        cliType: 'builtin',
        agentType: 'codex',
        status: { type: 'idle' },
        latestUserMsgId: 'stranded-1',
        lastHandledUserMsgId: 'direct-1',
        lastMissingHistoryUserMsgId: 'stranded-1',
      },
      'queued-2'
    );

    expect(afterPromotion.latestUserMsgId).toBe('queued-2');
    expect(afterPromotion.lastMissingHistoryUserMsgId).toBe('stranded-1');
    // The stranded entry stays skipped; the promoted turn is what dispatches.
    expect(
      findNextDispatchableUserTurn(
        [
          createPendingUserTurn('stranded-1', 'never delivered'),
          createPendingUserTurn('queued-2', 'queued hello'),
        ],
        afterPromotion
      )?.id
    ).toBe('queued-2');
  });

  it('acknowledges an empty queue only after its matching control version arrives', async () => {
    const sessionId = 'queue-version-ack' as SessionId;
    let meta = {
      id: sessionId,
      machineId: 'machine-1',
      userId: 'user-1',
      createdAt: '2026-10-27T00:00:00.000Z',
      cliType: 'builtin',
      agentType: 'codex',
      status: { type: 'idle' },
      messageQueueUpdatedAt: 20,
      messageQueueCheckedAt: 10,
    } as SessionMeta;
    const repo = {
      getDocMeta: async () => ({ meta }),
      upsertDocMeta: async (_roomId: string, patch: Partial<SessionMeta>) => {
        meta = { ...meta, ...patch };
      },
    };
    const doc = new SessionDocument(repo as never, sessionId, async () => {}, createSilentLogger());
    doc.roomId = `session-${sessionId}`;
    const loro = composeTestSessionDoc(doc);
    const sender = loro.fork();
    // A remote enqueue followed by deletion leaves the final queue empty, but
    // neither operation has arrived at the daemon yet.
    sender.getMovableList('mq').push({ task: 'synthetic' });
    sender.getMovableList('mq').delete(0, 1);
    sender.commit();
    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument: { repo } as unknown as LoroDocumentManager,
      executionService: {} as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
    });
    const owner = watcher as unknown as {
      markMessageQueueSignalChecked: (doc: SessionDocument, meta: SessionMeta) => Promise<void>;
      sessionNeedsActiveWatch: (meta: SessionMeta) => boolean;
    };
    try {
      await owner.markMessageQueueSignalChecked(doc, meta);
      expect(meta.messageQueueCheckedAt).toBe(10); // legacy signal has no proof
      for (const frontiers of [undefined, null, {}]) {
        meta.messageQueueUpdateVersion = {
          updatedAt: 20,
          frontiers,
        } as SessionMeta['messageQueueUpdateVersion'];
        await owner.markMessageQueueSignalChecked(doc, meta);
        expect(meta.messageQueueCheckedAt).toBe(10);
        expect(owner.sessionNeedsActiveWatch(meta)).toBe(true);
      }
      meta.messageQueueUpdateVersion = { updatedAt: 20, frontiers: sender.frontiers() };
      await owner.markMessageQueueSignalChecked(doc, meta);
      expect(meta.messageQueueCheckedAt).toBe(10); // missing control update
      expect(owner.sessionNeedsActiveWatch(meta)).toBe(true);
      loro.import(sender.export({ mode: 'update', from: loro.version() }));
      meta.messageQueueUpdatedAt = 30;
      await owner.markMessageQueueSignalChecked(doc, meta);
      expect(meta.messageQueueCheckedAt).toBe(10); // receipt belongs to an older signal
      meta.messageQueueUpdateVersion = { updatedAt: 30, frontiers: sender.frontiers() };
      await owner.markMessageQueueSignalChecked(doc, meta);
      expect(await doc.getMessageQueue()).toEqual([]);
      expect(meta.messageQueueCheckedAt).toBe(30);
      expect(owner.sessionNeedsActiveWatch(meta)).toBe(false);
    } finally {
      watcher.stop();
      doc.mirror.dispose();
    }
  });

  it('retries a released turn independently while the same session dispatch check is stuck', async () => {
    vi.useFakeTimers();
    const root = mkdtempSync(join(tmpdir(), 'lody-recover-while-dispatching-'));
    const store = new LodyOperationStore(join(root, 'operations.sqlite3'));
    const sessionId = 'stuck-discovery' as SessionId;
    const input = {
      workspaceId: 'workspace-1',
      sessionId,
      userId: 'user-1',
      inputId: 'u',
      kind: 'human' as const,
      config: { prompt: 'Synthetic input', chainDepth: 0 },
    };
    const binding = {
      sessionId,
      inputId: 'u',
      executionId: 'run',
      assistantId: 'a',
      generation: 'main',
    };
    const meta = {
      id: sessionId,
      machineId: 'machine-1' as MachineId,
      userId: input.userId,
      isArchived: false,
    };
    const doc = { getMetaState: async () => meta };
    const blocked = createDeferred();
    const unblock = createDeferred();
    const rejected = createDeferred();
    const repaired = createDeferred();
    const pending = () => store.inbox.pendingTurns(input.workspaceId, sessionId, 'owner');
    let available = false;
    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: meta.machineId,
      workspaceId: input.workspaceId as WorkspaceId,
      workspaceDocument: {
        repo: {
          watch: () => ({ unsubscribe: () => {} }),
          getMeta: () => ({ scan: async () => [] }),
        },
        getOrCreateSessionDoc: async () => doc,
        onMetaRoomSynced: () => () => {},
      } as unknown as LoroDocumentManager,
      reconcileLocalImages: async () => {
        blocked.resolve();
        await unblock.promise;
      },
      executionService: {
        getExecutionSnapshot: () => ({ hasActiveTurn: false }),
        hasPendingTurnHistory: () => pending().length > 0,
        repairTurnHistory: async () => {
          if (!available) {
            rejected.resolve();
            throw new Error('cannot write turn yet');
          }
          for (const decision of pending())
            store.inbox.acknowledgeTurn(input.workspaceId, 'owner', decision);
          repaired.resolve();
          return 'repaired';
        },
      } as unknown as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
    });
    try {
      store.inbox.activate(input.workspaceId, 'owner');
      await watcher.start();
      const dispatch = watcher.enqueueSessionCheck(sessionId);
      await blocked.promise;
      store.inbox.accept(input);
      store.inbox.begin(input, binding.executionId);
      store.inbox.bindTurn(input.workspaceId, 'owner', binding, true);
      const decision = store.inbox.decideTurn(input.workspaceId, 'owner', {
        ...binding,
        status: 'handled',
        endedAt: 17,
      });
      store.inbox.release({ ...input, executionId: binding.executionId, outcome: 'normal' });
      const wake = watcher.enqueueSessionCheck(sessionId);
      await rejected.promise;
      await vi.advanceTimersByTimeAsync(0);
      expect(pending()).toEqual([decision]);
      available = true;
      await vi.advanceTimersByTimeAsync(250);
      await repaired.promise;
      expect(pending()).toEqual([]);
      watcher.stop();
      vi.useRealTimers();
      unblock.resolve();
      await Promise.all([dispatch, wake]);
    } finally {
      watcher.stop();
      unblock.resolve();
      store.close();
      rmSync(root, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it('retries unconfirmed Stop control, deduplicates after reopen, and honors a new Stop on the same turn', async () => {
    vi.useFakeTimers();
    const root = mkdtempSync(join(tmpdir(), 'lody-cancel-control-'));
    const storePath = join(root, 'operations.sqlite3');
    let store = new LodyOperationStore(storePath);
    const sessionId = 'session-cancel-control' as SessionId;
    const roomId = `session-${sessionId}`;
    const input = {
      workspaceId: 'workspace-1',
      sessionId,
      userId: 'user-1',
      inputId: 'human-one',
      kind: 'human' as const,
      config: { prompt: 'Synthetic input', chainDepth: 0 },
    };
    store.inbox.activate(input.workspaceId, 'owner');
    store.inbox.accept(input);
    store.inbox.begin(input, 'assistant-one');
    let meta: SessionMeta = {
      id: sessionId,
      machineId: 'machine-1' as MachineId,
      userId: 'user-1',
      createdAt: '2026-10-13T00:00:00.000Z',
      cliType: 'builtin',
      agentType: 'codex',
      status: { type: 'idle' },
      lastCanceledTurn: getSessionCancelRequestMarker('stop-one'),
    };
    const repo = {
      getDocMeta: async () => ({ meta }),
      upsertDocMeta: async (_id: string, patch: Partial<SessionMeta>) => {
        meta = { ...meta, ...patch };
      },
      flush: async () => {},
      watch: () => ({ unsubscribe: () => {} }),
    };
    let sessionDoc = new SessionDocument(
      repo as never,
      sessionId,
      async () => {},
      createSilentLogger()
    );
    sessionDoc.roomId = roomId;
    let loro = composeTestSessionDoc(sessionDoc);
    let backend = await createSessionBackend(sessionDoc, meta);
    sessionDoc.getSessionBackend = () => backend;
    const rejected = createDeferred();
    const unconfirmed = createDeferred();
    let attempt = 0;
    let completed = createDeferred();
    const workspaceDocument = {
      repo,
      getOrCreateSessionDoc: async () => sessionDoc,
      onMetaRoomSynced: () => () => {},
    } as unknown as LoroDocumentManager;
    const executionService = {
      getExecutionSnapshot: () => ({
        hasActiveTurn: false,
        hasBlockingPendingCreate: false,
        hasReusableSession: false,
      }),
      cancelSession: async (message: { turnId: string; cancelId?: string }) => {
        if (++attempt === 1) {
          rejected.resolve();
          throw new Error('Stop control temporarily unavailable');
        }
        if (attempt === 2) {
          unconfirmed.resolve();
          return { success: false, error: 'Stop was not persisted' };
        }
        const success = store.inbox.pause(input, message.turnId, [], message.cancelId);
        completed.resolve();
        return { success };
      },
    } as unknown as SessionExecutionService;
    let watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1' as MachineId,
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument,
      executionService,
      canUseMachine: createAllowMachineAccess(),
    });
    const reconcile = () =>
      (
        watcher as unknown as {
          reconcileSessionWatch: (
            id: SessionId,
            trigger: string,
            options: { awaitInitialChecks: boolean }
          ) => Promise<void>;
        }
      ).reconcileSessionWatch(sessionId, 'test', { awaitInitialChecks: true });
    try {
      await watcher.start();
      await reconcile();
      expect(readInboxPause(storePath, input)).toBe(0);
      // Control-only arrival must reach the cancellation chain, without another meta event.
      sessionDoc.mirror!.setState((draft) => {
        draft.cancelRequest = { id: 'stop-one', turnId: 'assistant-one' };
      });
      await rejected.promise;
      await vi.advanceTimersByTimeAsync(0);
      expect(meta.lastAppliedCancelRequest).toBeUndefined();
      expect(readInboxPause(storePath, input)).toBe(0);
      await vi.advanceTimersByTimeAsync(250);
      await unconfirmed.promise;
      expect(readInboxPause(storePath, input)).toBe(0);
      expect(meta.lastAppliedCancelRequest).toBeUndefined();
      await vi.advanceTimersByTimeAsync(500);
      await completed.promise;
      expect(readInboxPause(storePath, input)).toBe(1);
      expect(meta.lastAppliedCancelRequest).toBe(getSessionCancelRequestMarker('stop-one'));
      store.inbox.release({ ...input, executionId: 'assistant-one', outcome: 'user_stop' });
      const fresh = { ...input, inputId: 'human-two' };
      expect(store.inbox.accept(fresh)).toBe(true);
      expect(readInboxPause(storePath, input)).toBe(0);

      watcher.stop();
      const snapshot = loro.export({ mode: 'snapshot' });
      store.close();
      store = new LodyOperationStore(storePath);
      store.inbox.activate(input.workspaceId, 'replacement');
      sessionDoc.mirror!.dispose();
      const reopened = new LoroDoc();
      reopened.import(snapshot);
      sessionDoc = new SessionDocument(
        repo as never,
        sessionId,
        async () => {},
        createSilentLogger()
      );
      sessionDoc.roomId = roomId;
      loro = composeTestSessionDoc(sessionDoc, { doc: reopened });
      backend = await createSessionBackend(sessionDoc, meta);
      sessionDoc.getSessionBackend = () => backend;
      watcher = createWatcher({
        logger: createSilentLogger(),
        machineId: 'machine-1' as MachineId,
        workspaceId: 'workspace-1' as WorkspaceId,
        workspaceDocument,
        executionService,
        canUseMachine: createAllowMachineAccess(),
      });
      await watcher.start();
      await reconcile();
      // Replaying the durable side of the same Stop cannot cancel a fresh human input.
      expect(readInboxPause(storePath, input)).toBe(0);
      expect(store.inbox.inputCanceled(input.workspaceId, sessionId, fresh.inputId)).toBe(false);

      completed = createDeferred();
      meta = { ...meta, lastCanceledTurn: getSessionCancelRequestMarker('stop-two') };
      await reconcile();
      expect(readInboxPause(storePath, input)).toBe(0); // Old control payload is not this request.
      sessionDoc.mirror!.setState((draft) => {
        draft.cancelRequest = { id: 'stop-two', turnId: 'assistant-one' };
      });
      await completed.promise;
      expect(readInboxPause(storePath, input)).toBe(1);
      expect(store.inbox.inputCanceled(input.workspaceId, sessionId, fresh.inputId)).toBe(true);
    } finally {
      watcher.stop();
      sessionDoc.mirror!.dispose();
      store.close();
      rmSync(root, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it('acknowledges the exact Stop and drains a newer pointer during a burst of mirror changes', async () => {
    const continueSession = vi.fn(async () => {});
    const startSession = vi.fn(async () => {});
    const accepting = createDeferred();
    const resume = createDeferred();
    const retired = createDeferred();
    const accepted: string[] = [];
    const receipts: string[] = [];
    const cancelSession = vi.fn(async (request: { turnId: string }) => {
      if (request.turnId === 'assistant-turn-2') {
        accepting.resolve();
        await resume.promise;
      }
      accepted.push(request.turnId);
      return { success: true };
    });
    const sessionId = 'session-2' as SessionId;
    const roomId = `session-${sessionId}`;
    const subscriptions = new Set<() => void>();
    let meta: SessionMeta = {
      id: sessionId,
      machineId: 'machine-1' as MachineId,
      userId: 'user-1',
      createdAt: new Date(0).toISOString(),
      cliType: 'builtin',
      agentType: 'codex',
      status: { type: 'idle' },
      lastCanceledTurn: 'assistant-turn-2',
    };
    const sessionDoc = withHistoryPort({
      mirror: {
        subscribe: (listener: () => void) => {
          subscriptions.add(listener);
          return () => {
            subscriptions.delete(listener);
            if (meta.lastAppliedCancelRequest === 'assistant-turn-3') retired.resolve();
          };
        },
      },
      getMetaState: async () => meta,
      getHistory: vi.fn(() => []),
      setStatus: vi.fn(async () => {}),
      waitForRemoteSync: vi.fn(async () => {}),
    });

    const workspaceDocument = {
      repo: {
        upsertDocMeta: async (_id: string, patch: Partial<SessionMeta>) => {
          meta = { ...meta, ...patch };
          if (patch.lastAppliedCancelRequest) receipts.push(patch.lastAppliedCancelRequest);
        },
        getMeta: () => ({
          scan: vi.fn(async () => [{ key: ['e', roomId], value: true }]),
        }),
        getDocMeta: async () => ({ meta }),
        watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
      },
      getOrCreateSessionDoc: vi.fn(async () => withSessionData(sessionDoc)),
      onMetaRoomSynced: vi.fn(() => vi.fn()),
    } as unknown as LoroDocumentManager;

    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1' as MachineId,
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument,
      executionService: {
        getExecutionSnapshot: vi.fn(() => ({
          hasActiveTurn: false,
          hasBlockingPendingCreate: false,
          hasReusableSession: false,
        })),
        continueSession,
        startSession,
        cancelSession,
      } as unknown as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
    });

    const ready = watcher.start();
    try {
      await accepting.promise;
      meta = { ...meta, lastCanceledTurn: 'assistant-turn-3' };
      for (let i = 0; i < 100; i++) for (const notify of subscriptions) notify();
      expect(meta.lastAppliedCancelRequest).toBeUndefined();
      resume.resolve();
      await ready;
      await retired.promise;
      expect(accepted).toEqual(['assistant-turn-2', 'assistant-turn-3']);
      expect(receipts).toEqual(accepted);
      expect(cancelSession).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'session/cancel', sessionId, turnId: 'assistant-turn-2' }),
        { pendingInput: 'preserve', prePromptSession: 'discard' }
      );
      expect(meta.lastCanceledTurn).toBe('assistant-turn-3');
      expect(meta.lastAppliedCancelRequest).toBe(meta.lastCanceledTurn);
      expect(subscriptions.size).toBe(0);
    } finally {
      resume.resolve();
      await watcher.stop();
    }
  });

  it('handles cancel metadata without waiting for an in-flight dispatch to finish', async () => {
    let resolveContinue: (() => void) | undefined;
    const continueSession = vi.fn(
      async () =>
        await new Promise<void>((resolve) => {
          resolveContinue = resolve;
        })
    );
    const startSession = vi.fn(async () => {});
    const cancelSession = vi.fn(async () => ({ success: true }));
    const sessionId = 'session-2b' as SessionId;
    const roomId = `session-${sessionId}`;
    let meta = {
      id: sessionId,
      machineId: 'machine-1',
      userId: 'user-1',
      createdAt: new Date().toISOString(),
      cliType: 'builtin',
      agentType: 'codex',
      status: { type: 'idle' as const },
      acpSessionId: 'acp-session-2b',
      latestUserMsgId: 'turn-2b',
    } as SessionMeta;
    let metadataCallback: ((event: { kind: 'doc-metadata'; docId: string }) => void) | undefined;

    const sessionDoc = withHistoryPort({
      mirror: {
        subscribe: vi.fn(() => vi.fn()),
      },
      getMetaState: vi.fn(async () => meta),
      getHistory: vi.fn(() => [createPendingUserTurn('turn-2b', 'hello again')]),
      setStatus: vi.fn(async () => {}),
      waitForRemoteSync: vi.fn(async () => {}),
    });

    const workspaceDocument = {
      repo: {
        getMeta: () => ({
          scan: vi.fn(async () => [{ key: ['e', roomId], value: true }]),
        }),
        upsertDocMeta: async (_id: string, patch: Partial<SessionMeta>) => {
          meta = { ...meta, ...patch };
        },
        getDocMeta: vi.fn(async () => ({ meta })),
        watch: vi.fn((callback: (event: { kind: 'doc-metadata'; docId: string }) => void) => {
          metadataCallback = callback as (event: { kind: 'doc-metadata'; docId: string }) => void;
          return { unsubscribe: vi.fn() };
        }),
      },
      getOrCreateSessionDoc: vi.fn(async () => withSessionData(sessionDoc)),
      onMetaRoomSynced: vi.fn(() => vi.fn()),
    } as unknown as LoroDocumentManager;

    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument,
      executionService: {
        getExecutionSnapshot: vi.fn(() => ({
          hasActiveTurn: false,
          hasBlockingPendingCreate: false,
          hasReusableSession: false,
        })),
        continueSession,
        startSession,
        cancelSession,
      } as unknown as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
    });

    await watcher.start();

    await vi.waitFor(() => {
      expect(continueSession).toHaveBeenCalledTimes(1);
    });

    meta = {
      ...meta,
      status: { type: 'running' },
      lastCanceledTurn: 'assistant-turn-2b',
    };
    metadataCallback?.({ kind: 'doc-metadata', docId: roomId });

    await vi.waitFor(() => {
      expect(cancelSession).toHaveBeenCalledTimes(1);
    });
    expect(cancelSession).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'session/cancel',
        sessionId,
        turnId: 'assistant-turn-2b',
      }),
      { pendingInput: 'preserve', prePromptSession: 'discard' }
    );

    resolveContinue?.();
  });

  it('coalesces mirror-triggered checks during a turn into one post-turn history read and yields to timers between drained checks', async () => {
    vi.useFakeTimers();
    try {
      const sessionId = 'session-coalesce' as SessionId;
      const roomId = `session-${sessionId}`;
      const turnId = 'turn-coalesce';
      let history: SessionHistoryInput[] = [createPendingUserTurn(turnId, 'hello')];
      let meta = {
        id: sessionId,
        machineId: 'machine-1',
        userId: 'user-1',
        createdAt: new Date(0).toISOString(),
        cliType: 'builtin',
        agentType: 'codex',
        status: { type: 'idle' as const },
        acpSessionId: 'acp-session-coalesce',
        latestUserMsgId: turnId,
      } as SessionMeta;
      const events: string[] = [];
      let historyReads = 0;
      let mirrorListener: (() => void) | undefined;
      const sessionDoc = withHistoryPort({
        mirror: {
          subscribe: vi.fn((listener: () => void) => {
            mirrorListener = listener;
            return vi.fn();
          }),
        },
        getMetaState: vi.fn(async () => meta),
        getHistory: () => history,
        sessionData: {
          history: {
            readDirectory: (from: number, to: number) => {
              historyReads += 1;
              events.push(`history-read:${historyReads}`);
              if (historyReads === 2) {
                // A new trigger during one snapshot still owns a later check.
                mirrorListener?.();
                setTimeout(() => events.push('timer-2'), 0);
              }
              return history
                .slice(from, to)
                .map((entry, index) => createRoostDirectoryRow(from + index, entry));
            },
          },
        },
        setStatus: vi.fn(async () => {}),
        updateHistory: vi.fn(async () => {}),
      });
      const workspaceDocument = {
        repo: {
          getMeta: () => ({
            scan: vi.fn(async () => [{ key: ['e', roomId], value: true }]),
          }),
          getDocMeta: vi.fn(async () => ({ meta })),
          upsertDocMeta: vi.fn(async () => {}),
          watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
        },
        getOrCreateSessionDoc: vi.fn(async () => sessionDoc),
        onMetaRoomSynced: vi.fn(() => vi.fn()),
      } as unknown as LoroDocumentManager;
      const turn = createDeferred();
      let activeTurnId: string | undefined;
      const dispatchPreparedSessionTurn = vi.fn(
        async (options: {
          accessPromise: Promise<unknown>;
          requestPromise: Promise<unknown>;
          onAccessAllowed: () => void | Promise<void>;
        }) => {
          activeTurnId = 'assistant-coalesce';
          await options.accessPromise;
          await options.onAccessAllowed();
          await options.requestPromise;
          await turn.promise;
          history = [{ ...history[0], status: 'handled', read: true }];
          meta = { ...meta, lastHandledUserMsgId: turnId };
          activeTurnId = undefined;
        }
      );
      const watcher = createWatcher({
        logger: createSilentLogger(),
        machineId: 'machine-1',
        workspaceId: 'workspace-1' as WorkspaceId,
        workspaceDocument,
        executionService: {
          getExecutionSnapshot: vi.fn(() => ({
            ...(activeTurnId ? { activeTurnId } : {}),
            hasActiveTurn: activeTurnId !== undefined,
            hasBlockingPendingCreate: false,
            hasReusableSession: true,
          })),
          dispatchPreparedSessionTurn,
          cancelSession: vi.fn(async () => ({ success: true })),
        } as unknown as SessionExecutionService,
        canUseMachine: createAllowMachineAccess(),
      });

      await watcher.start();
      await vi.waitFor(() => {
        expect(dispatchPreparedSessionTurn).toHaveBeenCalledTimes(1);
      });
      expect(mirrorListener).toBeDefined();
      expect(historyReads).toBe(1);

      // The agent streams output: every commit fires the mirror subscription,
      // and turn completion also enqueues a queue-promotion check.
      for (let i = 0; i < 300; i += 1) {
        mirrorListener?.();
      }
      const postTurnCheck = watcher.enqueueSessionCheck(sessionId);
      void postTurnCheck.then(() => {
        events.push('check-resolved');
      });
      await flushMicrotasks(20);
      expect(historyReads).toBe(1);

      setTimeout(() => {
        events.push('timer-1');
      }, 0);
      turn.resolve();
      await flushMicrotasks(50);
      // The drained follow-up is parked on a macrotask, not run on microtasks.
      expect(historyReads).toBe(1);
      await vi.runOnlyPendingTimersAsync();
      await flushMicrotasks(20);
      await postTurnCheck;
      // 300 commits plus the post-turn enqueue cost exactly one follow-up read,
      // and the coalesced caller's promise resolved only after that read. The
      // trigger that landed during the read queued a third check, which is
      // parked on its own macrotask, so the timer armed during the turn fired
      // while that check was still waiting.
      expect(historyReads).toBe(2);
      expect(events).toEqual(['history-read:1', 'history-read:2', 'check-resolved', 'timer-1']);
      await flushMicrotasks(50);
      expect(historyReads).toBe(2);
      await vi.runOnlyPendingTimersAsync();
      await flushMicrotasks(20);
      expect(historyReads).toBe(3);
      expect(events).toContain('timer-2');
      expect(dispatchPreparedSessionTurn).toHaveBeenCalledTimes(1);

      // The chain is drained and still live: a fresh trigger costs one read.
      mirrorListener?.();
      await flushMicrotasks(20);
      expect(historyReads).toBe(4);
      watcher.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('bootstraps owned sessions concurrently while isolating failed reconciles', async () => {
    const continueSession = vi.fn(async () => {});
    const startSession = vi.fn(async () => {});
    const cancelSession = vi.fn(async () => ({ success: true }));
    const badSessionId = 'bootstrap-bad' as SessionId;
    const fastSessionId = 'bootstrap-fast' as SessionId;
    const badRoomId = `session-${badSessionId}`;
    const fastRoomId = `session-${fastSessionId}`;
    const turnId = 'turn-bootstrap-fast';
    let releaseBadDocMeta: (() => void) | undefined;
    const badDocMetaBlocked = new Promise<void>((resolve) => {
      releaseBadDocMeta = resolve;
    });
    const fastMeta = {
      id: fastSessionId,
      machineId: 'machine-1',
      userId: 'user-1',
      createdAt: new Date().toISOString(),
      cliType: 'builtin',
      agentType: 'codex',
      status: { type: 'idle' },
      latestUserMsgId: turnId,
    } satisfies SessionMeta;
    const fastSessionDoc = withHistoryPort({
      mirror: {
        subscribe: vi.fn(() => vi.fn()),
      },
      getMetaState: vi.fn(async () => fastMeta),
      getHistory: vi.fn(() => [createPendingUserTurn(turnId, 'hello')]),
      setStatus: vi.fn(async () => {}),
      waitForRemoteSync: vi.fn(async () => {}),
    });
    const scan = vi.fn(async () => [
      { key: ['e', badRoomId], value: true },
      { key: ['e', fastRoomId], value: true },
    ]);
    const getDocMeta = vi.fn(async (roomId: string) => {
      if (roomId === badRoomId) {
        await badDocMetaBlocked;
        throw new Error('bad session doc');
      }
      if (roomId === fastRoomId) {
        return { meta: fastMeta };
      }
      return undefined;
    });
    const workspaceDocument = {
      repo: {
        getMeta: () => ({ scan }),
        getDocMeta,
        watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
      },
      getOrCreateSessionDoc: vi.fn(async () => withSessionData(fastSessionDoc)),
      onMetaRoomSynced: vi.fn(() => vi.fn()),
    } as unknown as LoroDocumentManager;
    const logger = {
      ...createSilentLogger(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const onStartupBootstrapComplete = vi.fn();
    const watcher = createWatcher({
      logger,
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument,
      executionService: {
        getExecutionSnapshot: vi.fn(() => ({
          hasActiveTurn: false,
          hasBlockingPendingCreate: false,
          hasReusableSession: false,
        })),
        continueSession,
        startSession,
        cancelSession,
      } as unknown as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
      onStartupBootstrapComplete,
    });

    await watcher.start();

    await vi.waitFor(() => {
      expect(startSession).toHaveBeenCalledTimes(1);
    });
    expect(getDocMeta).toHaveBeenCalledWith(badRoomId);
    expect(getDocMeta).toHaveBeenCalledWith(fastRoomId);
    expect(onStartupBootstrapComplete).not.toHaveBeenCalled();

    releaseBadDocMeta?.();

    await vi.waitFor(() => {
      expect(onStartupBootstrapComplete).toHaveBeenCalledTimes(1);
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Owned-session bootstrap completed with 1/2 session reconcile failure(s)'
      )
    );
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining(
        `Failed to reconcile session watch (sessionId=${badSessionId}, roomId=${badRoomId}`
      )
    );
    expect(scan).toHaveBeenCalledWith({ prefix: ['e'], includeRaw: false });

    watcher.stop();
  });

  it('reserves one global reconciliation slot for live metadata during bootstrap', async () => {
    vi.useFakeTimers();
    try {
      const roomIds = Array.from({ length: 12 }, (_, index) => `session-bootstrap-${index}`);
      const releaseReads = createDeferred();
      const firstBatchStarted = createDeferred();
      const bootstrapCompleted = createDeferred();
      let activeReads = 0;
      let maxActiveReads = 0;
      let readCount = 0;
      const getDocMeta = vi.fn(async () => {
        readCount += 1;
        activeReads += 1;
        maxActiveReads = Math.max(maxActiveReads, activeReads);
        if (readCount === 3) {
          firstBatchStarted.resolve();
        }
        await releaseReads.promise;
        activeReads -= 1;
        return undefined;
      });
      const workspaceDocument = {
        repo: {
          getMeta: () => ({
            scan: vi.fn(async () =>
              roomIds.map((roomId) => ({
                key: ['e', roomId],
                value: true,
              }))
            ),
          }),
          getDocMeta,
          watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
        },
        getOrCreateSessionDoc: vi.fn(),
        onMetaRoomSynced: vi.fn(() => vi.fn()),
      } as unknown as LoroDocumentManager;
      const watcher = createWatcher({
        logger: createSilentLogger(),
        machineId: 'machine-1',
        workspaceId: 'workspace-1' as WorkspaceId,
        workspaceDocument,
        executionService: {
          getExecutionSnapshot: vi.fn(() => ({
            hasActiveTurn: false,
            hasBlockingPendingCreate: false,
            hasReusableSession: false,
          })),
          continueSession: vi.fn(async () => {}),
          startSession: vi.fn(async () => {}),
          cancelSession: vi.fn(async () => ({ success: true })),
        } as unknown as SessionExecutionService,
        canUseMachine: createAllowMachineAccess(),
        onStartupBootstrapComplete: bootstrapCompleted.resolve,
      });

      await watcher.start();
      await vi.advanceTimersByTimeAsync(0);
      await firstBatchStarted.promise;

      expect({ readCount, maxActiveReads }).toEqual({
        readCount: 3,
        maxActiveReads: 3,
      });

      releaseReads.resolve();
      await bootstrapCompleted.promise;
      expect(readCount).toBe(12);
      expect(maxActiveReads).toBe(3);
      watcher.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares one four-session initial-probe limit across bootstrap and metadata', async () => {
    vi.useFakeTimers();
    try {
      const bootstrapIds = Array.from(
        { length: 6 },
        (_, index) => `bootstrap-global-${index}` as SessionId
      );
      const liveSessionId = 'metadata-global-live' as SessionId;
      const allSessionIds = [...bootstrapIds, liveSessionId];
      const releaseHistory = createDeferred();
      const bootstrapThreeStarted = createDeferred();
      const liveStarted = createDeferred();
      let metadataCallback: ((event: { kind: 'doc-metadata'; docId: string }) => void) | undefined;
      let activeHistoryReads = 0;
      let maxActiveHistoryReads = 0;
      let bootstrapHistoryReads = 0;
      const metaBySession = new Map(
        allSessionIds.map((sessionId) => [
          sessionId,
          {
            id: sessionId,
            machineId: 'machine-1',
            userId: 'user-1',
            createdAt: new Date(0).toISOString(),
            cliType: 'builtin' as const,
            agentType: 'codex' as const,
            status: { type: 'idle' as const },
            latestUserMsgId: `turn-${sessionId}`,
          } satisfies SessionMeta,
        ])
      );
      const openedSessionIds = new Set<SessionId>();
      const getOrCreateSessionDoc = vi.fn(async (sessionId: SessionId) => {
        const meta = metaBySession.get(sessionId)!;
        if (!openedSessionIds.has(sessionId)) {
          openedSessionIds.add(sessionId);
          activeHistoryReads += 1;
          maxActiveHistoryReads = Math.max(maxActiveHistoryReads, activeHistoryReads);
          if (sessionId === liveSessionId) {
            liveStarted.resolve();
          } else {
            bootstrapHistoryReads += 1;
            if (bootstrapHistoryReads === 3) bootstrapThreeStarted.resolve();
          }
          await releaseHistory.promise;
          activeHistoryReads -= 1;
        }
        return withSessionData(
          withHistoryPort({
            mirror: { subscribe: vi.fn(() => vi.fn()) },
            getMetaState: vi.fn(async () => meta),
            getHistory: vi.fn(() => {
              return [createPendingUserTurn(`turn-${sessionId}`, 'hello')];
            }),
            updateHistory: vi.fn(async () => {}),
            setStatus: vi.fn(async () => {}),
          })
        );
      });
      const workspaceDocument = {
        repo: {
          getMeta: () => ({
            scan: vi.fn(async () =>
              bootstrapIds.map((sessionId) => ({
                key: ['e', `session-${sessionId}`],
                value: true,
              }))
            ),
          }),
          getDocMeta: vi.fn(async (roomId: string) => ({
            meta: metaBySession.get(roomId.slice('session-'.length) as SessionId),
          })),
          watch: vi.fn((callback: typeof metadataCallback) => {
            metadataCallback = callback;
            return { unsubscribe: vi.fn() };
          }),
        },
        getOrCreateSessionDoc,
        onMetaRoomSynced: vi.fn(() => vi.fn()),
      } as unknown as LoroDocumentManager;
      const watcher = createWatcher({
        logger: createSilentLogger(),
        machineId: 'machine-1',
        workspaceId: 'workspace-1' as WorkspaceId,
        workspaceDocument,
        executionService: {
          getExecutionSnapshot: vi.fn(() => ({
            hasActiveTurn: false,
            hasBlockingPendingCreate: false,
            hasReusableSession: false,
          })),
          continueSession: vi.fn(async () => {}),
          startSession: vi.fn(async () => {}),
          cancelSession: vi.fn(async () => ({ success: true })),
        } as unknown as SessionExecutionService,
        canUseMachine: createAllowMachineAccess(),
      });

      await watcher.start();
      await vi.advanceTimersByTimeAsync(0);
      await bootstrapThreeStarted.promise;
      expect(activeHistoryReads).toBe(3);

      metadataCallback?.({ kind: 'doc-metadata', docId: `session-${liveSessionId}` });
      await liveStarted.promise;
      expect(activeHistoryReads).toBe(4);
      expect(maxActiveHistoryReads).toBe(4);

      watcher.stop();
      releaseHistory.resolve();
      await flushMicrotasks(30);
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces and bounds live metadata reconciliation bursts', async () => {
    vi.useFakeTimers();
    try {
      const sessionIds = Array.from(
        { length: 12 },
        (_, index) => `metadata-burst-${index}` as SessionId
      );
      const releaseHistory = createDeferred();
      const slowHistory = createDeferred();
      const lateStarted = createDeferred();
      const firstBatchStarted = createDeferred();
      const allHistoryStarted = createDeferred();
      let metadataCallback: ((event: { kind: 'doc-metadata'; docId: string }) => void) | undefined;
      let activeHistoryReads = 0;
      let maxActiveHistoryReads = 0;
      let historyReadCount = 0;
      const metaBySession = new Map(
        sessionIds.map((sessionId) => [
          sessionId,
          {
            id: sessionId,
            machineId: 'machine-1',
            userId: 'user-1',
            createdAt: new Date().toISOString(),
            cliType: 'builtin' as const,
            agentType: 'codex' as const,
            status: { type: 'idle' as const },
            latestUserMsgId: `turn-${sessionId}`,
          } satisfies SessionMeta,
        ])
      );
      const getDocMeta = vi.fn(async (roomId: string) => ({
        meta: metaBySession.get(roomId.slice('session-'.length) as SessionId),
      }));
      const openedSessionIds = new Set<SessionId>();
      const getOrCreateSessionDoc = vi.fn(async (sessionId: SessionId) => {
        const meta = metaBySession.get(sessionId)!;
        if (sessionId === 'late') lateStarted.resolve();
        if (!openedSessionIds.has(sessionId)) {
          openedSessionIds.add(sessionId);
          historyReadCount += 1;
          activeHistoryReads += 1;
          maxActiveHistoryReads = Math.max(maxActiveHistoryReads, activeHistoryReads);
          if (historyReadCount === 4) firstBatchStarted.resolve();
          if (historyReadCount === sessionIds.length) allHistoryStarted.resolve();
          await (sessionId === sessionIds[4] ? slowHistory.promise : releaseHistory.promise);
          activeHistoryReads -= 1;
        }
        return withSessionData(
          withHistoryPort({
            mirror: { subscribe: vi.fn(() => vi.fn()) },
            getMetaState: vi.fn(async () => meta),
            getHistory: vi.fn(() => {
              return [createPendingUserTurn(`turn-${sessionId}`, 'hello')];
            }),
            updateHistory: vi.fn(async () => {}),
            setStatus: vi.fn(async () => {}),
          })
        );
      });
      const workspaceDocument = {
        repo: {
          getMeta: () => ({ scan: vi.fn(async () => []) }),
          getDocMeta,
          watch: vi.fn((callback: typeof metadataCallback) => {
            metadataCallback = callback;
            return { unsubscribe: vi.fn() };
          }),
        },
        getOrCreateSessionDoc,
        onMetaRoomSynced: vi.fn(() => vi.fn()),
      } as unknown as LoroDocumentManager;
      const watcher = createWatcher({
        logger: createSilentLogger(),
        machineId: 'machine-1',
        workspaceId: 'workspace-1' as WorkspaceId,
        workspaceDocument,
        executionService: {
          getExecutionSnapshot: vi.fn(() => ({
            hasActiveTurn: false,
            hasBlockingPendingCreate: false,
            hasReusableSession: false,
          })),
          continueSession: vi.fn(async () => {}),
          startSession: vi.fn(async () => {}),
          cancelSession: vi.fn(async () => ({ success: true })),
        } as unknown as SessionExecutionService,
        canUseMachine: createAllowMachineAccess(),
      });

      await watcher.start();
      for (const sessionId of sessionIds) {
        metadataCallback?.({ kind: 'doc-metadata', docId: `session-${sessionId}` });
      }
      for (const sessionId of sessionIds.slice(0, 5)) {
        metadataCallback?.({ kind: 'doc-metadata', docId: `session-${sessionId}` });
      }
      await firstBatchStarted.promise;

      expect({ historyReadCount, maxActiveHistoryReads }).toEqual({
        historyReadCount: 4,
        maxActiveHistoryReads: 4,
      });

      releaseHistory.resolve();
      await allHistoryStarted.promise;
      await flushMicrotasks(20);
      expect(historyReadCount).toBe(sessionIds.length);
      expect(maxActiveHistoryReads).toBe(4);
      const lateId = 'late' as SessionId;
      metaBySession.set(lateId, { ...metaBySession.get(sessionIds[0]!)!, id: lateId });
      metadataCallback?.({ kind: 'doc-metadata', docId: `session-${lateId}` });
      await lateStarted.promise;
      slowHistory.resolve();
      await flushMicrotasks(20);
      watcher.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('generation-fences default-enqueued checks across stop and restart', async () => {
    vi.useFakeTimers();
    try {
      const sessionId = 'stale-lifecycle-check' as SessionId;
      const turnId = 'turn-stale-lifecycle';
      const historyStarted = createDeferred();
      const releaseHistory = createDeferred();
      const meta = {
        id: sessionId,
        machineId: 'machine-1',
        userId: 'user-1',
        createdAt: new Date(0).toISOString(),
        cliType: 'builtin' as const,
        agentType: 'codex' as const,
        status: { type: 'idle' as const },
        latestUserMsgId: turnId,
      } satisfies SessionMeta;
      const mirrorSubscribe = vi.fn(() => vi.fn());
      const statusSubscribe = vi.fn(() => vi.fn());
      const rejoinDocRoom = vi.fn(async () => {});
      const ensureDocRoomJoined = vi.fn(async () => {});
      const sessionDoc = withHistoryPort({
        mirror: { subscribe: mirrorSubscribe },
        getMetaState: vi.fn(async () => meta),
        getHistory: vi.fn(() => []),
        onDocRoomStatusChange: statusSubscribe,
        getDocRoomStatus: vi.fn(() => undefined),
        rejoinDocRoom,
        ensureDocRoomJoined,
        waitUntilSynced: vi.fn(async () => {}),
        updateHistory: vi.fn(async () => {}),
        setStatus: vi.fn(async () => {}),
      });
      const workspaceDocument = {
        repo: {
          getMeta: () => ({ scan: vi.fn(async () => []) }),
          getDocMeta: vi.fn(async () => ({ meta })),
          watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
        },
        getOrCreateSessionDoc: vi.fn(async () => {
          historyStarted.resolve();
          await releaseHistory.promise;
          return withSessionData(sessionDoc);
        }),
        onMetaRoomSynced: vi.fn(() => vi.fn()),
      } as unknown as LoroDocumentManager;
      const dispatchPreparedSessionTurn = vi.fn(async () => {});
      const watcher = createWatcher({
        logger: createSilentLogger(),
        machineId: 'machine-1',
        workspaceId: 'workspace-1' as WorkspaceId,
        workspaceDocument,
        executionService: {
          getExecutionSnapshot: vi.fn(() => ({
            hasActiveTurn: false,
            hasBlockingPendingCreate: false,
            hasReusableSession: false,
          })),
          dispatchPreparedSessionTurn,
          cancelSession: vi.fn(async () => ({ success: true })),
        } as unknown as SessionExecutionService,
        canUseMachine: createAllowMachineAccess(),
      });

      await watcher.start();
      void watcher.enqueueSessionCheck(sessionId);
      await historyStarted.promise;

      watcher.stop();
      await watcher.start();
      releaseHistory.resolve();
      await flushMicrotasks(30);

      expect(dispatchPreparedSessionTurn).not.toHaveBeenCalled();
      expect(mirrorSubscribe).not.toHaveBeenCalled();
      expect(statusSubscribe).not.toHaveBeenCalled();
      expect(rejoinDocRoom).not.toHaveBeenCalled();
      expect(ensureDocRoomJoined).not.toHaveBeenCalled();
      watcher.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('unsubscribes an established history wait immediately on stop', async () => {
    vi.useFakeTimers();
    try {
      const sessionId = 'cancel-history-wait' as SessionId;
      const turnId = 'turn-cancel-history-wait';
      const meta = {
        id: sessionId,
        machineId: 'machine-1',
        userId: 'user-1',
        createdAt: new Date(0).toISOString(),
        cliType: 'builtin' as const,
        agentType: 'codex' as const,
        status: { type: 'idle' as const },
        latestUserMsgId: turnId,
      } satisfies SessionMeta;
      const unsubscribeMirror = vi.fn();
      const unsubscribeStatus = vi.fn();
      const mirrorSubscribe = vi.fn(() => unsubscribeMirror);
      const statusSubscribe = vi.fn(() => unsubscribeStatus);
      const sessionDoc = withHistoryPort({
        mirror: { subscribe: mirrorSubscribe },
        getMetaState: vi.fn(async () => meta),
        getHistory: vi.fn(() => []),
        onDocRoomStatusChange: statusSubscribe,
        getDocRoomStatus: vi.fn(() => 'connected' as const),
        rejoinDocRoom: vi.fn(async () => {}),
        ensureDocRoomJoined: vi.fn(async () => {}),
        waitUntilSynced: vi.fn(() => new Promise<void>(() => {})),
        updateHistory: vi.fn(async () => {}),
        setStatus: vi.fn(async () => {}),
      });
      const workspaceDocument = {
        repo: {
          getMeta: () => ({ scan: vi.fn(async () => []) }),
          getDocMeta: vi.fn(async () => ({ meta })),
          watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
        },
        getOrCreateSessionDoc: vi.fn(async () => withSessionData(sessionDoc)),
        onMetaRoomSynced: vi.fn(() => vi.fn()),
      } as unknown as LoroDocumentManager;
      const watcher = createWatcher({
        logger: createSilentLogger(),
        machineId: 'machine-1',
        workspaceId: 'workspace-1' as WorkspaceId,
        workspaceDocument,
        executionService: {
          getExecutionSnapshot: vi.fn(() => ({
            hasActiveTurn: false,
            hasBlockingPendingCreate: false,
            hasReusableSession: false,
          })),
          dispatchPreparedSessionTurn: vi.fn(async () => {}),
          cancelSession: vi.fn(async () => ({ success: true })),
        } as unknown as SessionExecutionService,
        canUseMachine: createAllowMachineAccess(),
      });

      await watcher.start();
      const check = watcher.enqueueSessionCheck(sessionId);
      await vi.waitFor(() => {
        expect(mirrorSubscribe).toHaveBeenCalledTimes(1);
        expect(statusSubscribe).toHaveBeenCalledTimes(1);
      });

      watcher.stop();
      await expect(check).resolves.toBeUndefined();
      expect(unsubscribeMirror).toHaveBeenCalledTimes(1);
      expect(unsubscribeStatus).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('installs one session subscription when bootstrap and metadata reconciliation race', async () => {
    vi.useFakeTimers();
    try {
      const sessionId = 'reconcile-race' as SessionId;
      const roomId = `session-${sessionId}`;
      const turnId = 'turn-reconcile-race';
      const meta = {
        id: sessionId,
        machineId: 'machine-1',
        userId: 'user-1',
        createdAt: new Date().toISOString(),
        cliType: 'builtin' as const,
        agentType: 'codex' as const,
        status: { type: 'idle' as const },
        latestUserMsgId: turnId,
      } satisfies SessionMeta;
      const releaseOpen = createDeferred();
      const bothOpensStarted = createDeferred();
      const unsubscribe = vi.fn();
      const subscribe = vi.fn(() => unsubscribe);
      const sessionDoc = withSessionData(
        withHistoryPort({
          mirror: { subscribe },
          getMetaState: vi.fn(async () => meta),
          getHistory: vi.fn(() => [createPendingUserTurn(turnId, 'hello')]),
          updateHistory: vi.fn(async () => {}),
          setStatus: vi.fn(async () => {}),
        })
      );
      let openCount = 0;
      const getOrCreateSessionDoc = vi.fn(async () => {
        openCount += 1;
        if (openCount === 2) bothOpensStarted.resolve();
        await releaseOpen.promise;
        return sessionDoc;
      });
      let metadataCallback: ((event: { kind: 'doc-metadata'; docId: string }) => void) | undefined;
      const workspaceDocument = {
        repo: {
          getMeta: () => ({
            scan: vi.fn(async () => [{ key: ['e', roomId], value: true }]),
          }),
          getDocMeta: vi.fn(async () => ({ meta })),
          watch: vi.fn((callback: typeof metadataCallback) => {
            metadataCallback = callback;
            return { unsubscribe: vi.fn() };
          }),
        },
        getOrCreateSessionDoc,
        onMetaRoomSynced: vi.fn(() => vi.fn()),
      } as unknown as LoroDocumentManager;
      const watcher = createWatcher({
        logger: createSilentLogger(),
        machineId: 'machine-1',
        workspaceId: 'workspace-1' as WorkspaceId,
        workspaceDocument,
        executionService: {
          getExecutionSnapshot: vi.fn(() => ({
            hasActiveTurn: false,
            hasBlockingPendingCreate: false,
            hasReusableSession: false,
          })),
          continueSession: vi.fn(async () => {}),
          startSession: vi.fn(async () => {}),
          cancelSession: vi.fn(async () => ({ success: true })),
        } as unknown as SessionExecutionService,
        canUseMachine: createAllowMachineAccess(),
      });

      await watcher.start();
      metadataCallback?.({ kind: 'doc-metadata', docId: roomId });
      await vi.advanceTimersByTimeAsync(0);
      await bothOpensStarted.promise;
      releaseOpen.resolve();
      await flushMicrotasks(30);

      expect(subscribe).toHaveBeenCalledTimes(1);
      watcher.stop();
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a large idle workspace metadata-only during bootstrap', async () => {
    vi.useFakeTimers();
    try {
      const roomIds = Array.from({ length: 1_000 }, (_, index) => `session-idle-${index}`);
      const bootstrapCompleted = createDeferred();
      const getDocMeta = vi.fn(async (roomId: string) => ({
        meta: {
          id: roomId.slice('session-'.length) as SessionId,
          machineId: 'machine-1',
          userId: 'user-1',
          createdAt: new Date().toISOString(),
          cliType: 'builtin',
          agentType: 'codex',
          status: { type: 'idle' as const },
        } satisfies SessionMeta,
      }));
      const getOrCreateSessionDoc = vi.fn();
      const workspaceDocument = {
        repo: {
          getMeta: () => ({
            scan: vi.fn(async () => roomIds.map((roomId) => ({ key: ['e', roomId], value: true }))),
          }),
          getDocMeta,
          watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
        },
        getOrCreateSessionDoc,
        onMetaRoomSynced: vi.fn(() => vi.fn()),
      } as unknown as LoroDocumentManager;
      const watcher = createWatcher({
        logger: createSilentLogger(),
        machineId: 'machine-1',
        workspaceId: 'workspace-1' as WorkspaceId,
        workspaceDocument,
        executionService: {
          getExecutionSnapshot: vi.fn(() => ({
            hasActiveTurn: false,
            hasBlockingPendingCreate: false,
            hasReusableSession: false,
          })),
          continueSession: vi.fn(async () => {}),
          startSession: vi.fn(async () => {}),
          cancelSession: vi.fn(async () => ({ success: true })),
        } as unknown as SessionExecutionService,
        canUseMachine: createAllowMachineAccess(),
        onStartupBootstrapComplete: bootstrapCompleted.resolve,
      });

      await watcher.start();
      await vi.advanceTimersByTimeAsync(0);
      await bootstrapCompleted.promise;

      expect(getDocMeta).toHaveBeenCalledTimes(roomIds.length);
      expect(getOrCreateSessionDoc).not.toHaveBeenCalled();
      watcher.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('includes initial history checks in the bootstrap concurrency bound', async () => {
    vi.useFakeTimers();
    try {
      const sessionIds = Array.from(
        { length: 12 },
        (_, index) => `bounded-history-${index}` as SessionId
      );
      const releaseHistory = createDeferred();
      const firstBatchStarted = createDeferred();
      const bootstrapCompleted = createDeferred();
      const startSession = vi.fn(() => new Promise<void>(() => {}));
      let activeHistoryReads = 0;
      let maxActiveHistoryReads = 0;
      let historyReadCount = 0;
      const createMeta = (sessionId: SessionId) =>
        ({
          id: sessionId,
          machineId: 'machine-1',
          userId: 'user-1',
          createdAt: new Date().toISOString(),
          cliType: 'builtin',
          agentType: 'codex',
          status: { type: 'idle' as const },
          latestUserMsgId: `turn-${sessionId}`,
        }) satisfies SessionMeta;
      const openedSessionIds = new Set<SessionId>();
      const getOrCreateSessionDoc = vi.fn(async (sessionId: SessionId) => {
        const meta = createMeta(sessionId);
        if (!openedSessionIds.has(sessionId)) {
          openedSessionIds.add(sessionId);
          historyReadCount += 1;
          activeHistoryReads += 1;
          maxActiveHistoryReads = Math.max(maxActiveHistoryReads, activeHistoryReads);
          if (historyReadCount === 3) {
            firstBatchStarted.resolve();
          }
          await releaseHistory.promise;
          activeHistoryReads -= 1;
        }
        return withSessionData(
          withHistoryPort({
            mirror: { subscribe: vi.fn(() => vi.fn()) },
            getMetaState: vi.fn(async () => meta),
            getHistory: vi.fn(() => {
              return [createPendingUserTurn(`turn-${sessionId}`, 'hello')];
            }),
            updateHistory: vi.fn(async () => {}),
            setStatus: vi.fn(async () => {}),
          })
        );
      });
      const workspaceDocument = {
        repo: {
          getMeta: () => ({
            scan: vi.fn(async () =>
              sessionIds.map((sessionId) => ({
                key: ['e', `session-${sessionId}`],
                value: true,
              }))
            ),
          }),
          getDocMeta: vi.fn(async (roomId: string) => ({
            meta: createMeta(roomId.slice('session-'.length) as SessionId),
          })),
          watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
        },
        getOrCreateSessionDoc,
        onMetaRoomSynced: vi.fn(() => vi.fn()),
      } as unknown as LoroDocumentManager;
      const watcher = createWatcher({
        logger: createSilentLogger(),
        machineId: 'machine-1',
        workspaceId: 'workspace-1' as WorkspaceId,
        workspaceDocument,
        executionService: {
          getExecutionSnapshot: vi.fn(() => ({
            hasActiveTurn: false,
            hasBlockingPendingCreate: false,
            hasReusableSession: false,
          })),
          continueSession: vi.fn(async () => {}),
          startSession,
          cancelSession: vi.fn(async () => ({ success: true })),
        } as unknown as SessionExecutionService,
        canUseMachine: createAllowMachineAccess(),
        onStartupBootstrapComplete: bootstrapCompleted.resolve,
      });

      await watcher.start();
      await vi.advanceTimersByTimeAsync(0);
      await firstBatchStarted.promise;

      expect({ historyReadCount, maxActiveHistoryReads }).toEqual({
        historyReadCount: 3,
        maxActiveHistoryReads: 3,
      });

      releaseHistory.resolve();
      await bootstrapCompleted.promise;
      await flushMicrotasks(20);
      expect(historyReadCount).toBe(sessionIds.length);
      expect(maxActiveHistoryReads).toBe(3);
      expect(startSession).toHaveBeenCalledTimes(sessionIds.length);
      watcher.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces meta-room recovery bursts while a bootstrap scan is in flight', async () => {
    vi.useFakeTimers();
    try {
      const firstScanStarted = createDeferred();
      const releaseFirstScan = createDeferred();
      const secondScanStarted = createDeferred();
      let metaRoomSyncedListener: ((reason: string) => void) | undefined;
      const scan = vi.fn(async () => {
        const callCount = scan.mock.calls.length;
        if (callCount === 1) {
          firstScanStarted.resolve();
          await releaseFirstScan.promise;
        } else if (callCount === 2) {
          secondScanStarted.resolve();
        }
        return [];
      });
      const workspaceDocument = {
        repo: {
          getMeta: () => ({ scan }),
          getDocMeta: vi.fn(),
          watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
        },
        getOrCreateSessionDoc: vi.fn(),
        onMetaRoomSynced: vi.fn((listener: (reason: string) => void) => {
          metaRoomSyncedListener = listener;
          return vi.fn();
        }),
      } as unknown as LoroDocumentManager;
      const watcher = createWatcher({
        logger: createSilentLogger(),
        machineId: 'machine-1',
        workspaceId: 'workspace-1' as WorkspaceId,
        workspaceDocument,
        executionService: {
          getExecutionSnapshot: vi.fn(() => ({
            hasActiveTurn: false,
            hasBlockingPendingCreate: false,
            hasReusableSession: false,
          })),
          continueSession: vi.fn(async () => {}),
          startSession: vi.fn(async () => {}),
          cancelSession: vi.fn(async () => ({ success: true })),
        } as unknown as SessionExecutionService,
        canUseMachine: createAllowMachineAccess(),
      });

      await watcher.start();
      await vi.advanceTimersByTimeAsync(0);
      await firstScanStarted.promise;

      metaRoomSyncedListener?.('transport-connected');
      metaRoomSyncedListener?.('transport-connected');
      metaRoomSyncedListener?.('meta-room-joined');
      await flushMicrotasks();
      expect(scan).toHaveBeenCalledTimes(1);

      releaseFirstScan.resolve();
      await secondScanStarted.promise;
      await flushMicrotasks();

      expect(scan).toHaveBeenCalledTimes(2);
      expect(scan).toHaveBeenNthCalledWith(1, { prefix: ['e'], includeRaw: false });
      expect(scan).toHaveBeenNthCalledWith(2, { prefix: ['e'], includeRaw: false });
      watcher.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not continue a queued meta-room bootstrap after stop', async () => {
    const continueSession = vi.fn(async () => {});
    const startSession = vi.fn(async () => {});
    const cancelSession = vi.fn(async () => ({ success: true }));
    const sessionId = 'session-stopped-bootstrap' as SessionId;
    const roomId = `session-${sessionId}`;
    type ScanRow = { key: unknown[]; value: boolean };
    let metaRoomSyncedListener: ((reason: string) => void) | undefined;
    let resolveSecondScan: ((rows: ScanRow[]) => void) | undefined;

    const scan = vi.fn(async () => {
      if (scan.mock.calls.length === 1) {
        return [] satisfies ScanRow[];
      }
      return await new Promise<ScanRow[]>((resolve) => {
        resolveSecondScan = resolve;
      });
    });
    const detachMetaRoomSyncedListener = vi.fn();
    const getDocMeta = vi.fn(async () => ({
      meta: {
        id: sessionId,
        machineId: 'machine-1',
        userId: 'user-1',
        createdAt: new Date().toISOString(),
        cliType: 'builtin',
        agentType: 'codex',
        status: { type: 'idle' },
        latestUserMsgId: 'turn-stopped-bootstrap',
      },
    }));
    const getOrCreateSessionDoc = vi.fn(async () =>
      withHistoryPort({
        mirror: {
          subscribe: vi.fn(() => vi.fn()),
        },
        getMetaState: vi.fn(async () => null),
        getHistory: vi.fn(() => []),
        setStatus: vi.fn(async () => {}),
        waitForRemoteSync: vi.fn(async () => {}),
      })
    );

    const workspaceDocument = {
      repo: {
        getMeta: () => ({ scan }),
        getDocMeta,
        watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
      },
      getOrCreateSessionDoc,
      onMetaRoomSynced: vi.fn((listener: (reason: string) => void) => {
        metaRoomSyncedListener = listener;
        return detachMetaRoomSyncedListener;
      }),
    } as unknown as LoroDocumentManager;

    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument,
      executionService: {
        getExecutionSnapshot: vi.fn(() => ({
          hasActiveTurn: false,
          hasBlockingPendingCreate: false,
          hasReusableSession: false,
        })),
        continueSession,
        startSession,
        cancelSession,
      } as unknown as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
    });

    await watcher.start();
    await vi.waitFor(() => {
      expect(scan).toHaveBeenCalledTimes(1);
    });

    metaRoomSyncedListener?.('reconnect');
    await vi.waitFor(() => {
      expect(scan).toHaveBeenCalledTimes(2);
    });

    watcher.stop();
    resolveSecondScan?.([{ key: ['e', roomId], value: true }]);
    await Promise.resolve();
    await Promise.resolve();

    expect(detachMetaRoomSyncedListener).toHaveBeenCalledTimes(1);
    expect(getDocMeta).not.toHaveBeenCalled();
    expect(getOrCreateSessionDoc).not.toHaveBeenCalled();
    expect(startSession).not.toHaveBeenCalled();
    expect(continueSession).not.toHaveBeenCalled();
  });

  it('skips a user turn whose status is already handled', async () => {
    const continueSession = vi.fn(async () => {});
    const startSession = vi.fn(async () => {});
    const cancelSession = vi.fn(async () => ({ success: true }));
    const sessionId = 'session-3' as SessionId;
    const roomId = `session-${sessionId}`;

    const sessionDoc = withHistoryPort({
      mirror: {
        subscribe: vi.fn(() => vi.fn()),
      },
      getMetaState: vi.fn(async () => ({
        id: sessionId,
        machineId: 'machine-1',
        userId: 'user-1',
        createdAt: new Date().toISOString(),
        cliType: 'builtin',
        agentType: 'codex',
        status: { type: 'idle' },
        lastHandledUserMsgId: 'turn-3',
      })),
      getHistory: vi.fn(() => [
        {
          ...createPendingUserTurn('turn-3', 'hello again'),
          status: 'handled',
          read: true,
        },
      ]),
      setStatus: vi.fn(async () => {}),
      waitForRemoteSync: vi.fn(async () => {}),
    });

    const workspaceDocument = {
      repo: {
        getMeta: () => ({
          scan: vi.fn(async () => [{ key: ['e', roomId], value: true }]),
        }),
        getDocMeta: vi.fn(async () => ({
          meta: {
            id: sessionId,
            machineId: 'machine-1',
            userId: 'user-1',
            createdAt: new Date().toISOString(),
            cliType: 'builtin',
            agentType: 'codex',
            status: { type: 'idle' },
            lastHandledUserMsgId: 'turn-3',
          },
        })),
        watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
      },
      getOrCreateSessionDoc: vi.fn(async () => withSessionData(sessionDoc)),
      onMetaRoomSynced: vi.fn(() => vi.fn()),
    } as unknown as LoroDocumentManager;

    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument,
      executionService: {
        getExecutionSnapshot: vi.fn(() => ({
          hasActiveTurn: false,
          hasBlockingPendingCreate: false,
          hasReusableSession: false,
        })),
        continueSession,
        startSession,
        cancelSession,
      } as unknown as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
    });

    await watcher.start();

    // With the lazy optimization, a session whose lastHandledUserMsgId is set
    // and has no pending signals is skipped entirely (room never joined).
    // Wait a tick to ensure no dispatch was triggered.
    await new Promise((r) => setTimeout(r, 50));
    expect(startSession).not.toHaveBeenCalled();
    expect(continueSession).not.toHaveBeenCalled();
  });

  it('keeps idle sessions metadata-only until explicit activation', () => {
    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument: {} as LoroDocumentManager,
      executionService: {
        getExecutionSnapshot: vi.fn(() => ({
          hasActiveTurn: false,
          hasBlockingPendingCreate: false,
          hasReusableSession: false,
        })),
      } as unknown as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
    });
    const sessionNeedsActiveWatch = (
      watcher as unknown as {
        sessionNeedsActiveWatch: (meta: SessionMeta) => boolean;
      }
    ).sessionNeedsActiveWatch.bind(watcher);
    const baseMeta = {
      id: 'session-recovery-idle' as SessionId,
      machineId: 'machine-1',
      userId: 'user-1',
      createdAt: new Date().toISOString(),
      cliType: 'builtin',
      agentType: 'codex',
      status: { type: 'idle' as const },
    } satisfies SessionMeta;

    expect(sessionNeedsActiveWatch(baseMeta)).toBe(false);
    expect(
      sessionNeedsActiveWatch({
        ...baseMeta,
        latestUserMsgId: 'turn-fresh',
      })
    ).toBe(true);
    expect(
      sessionNeedsActiveWatch({
        ...baseMeta,
        latestUserMsgId: 'turn-missing',
        processingUserMsgId: 'turn-missing',
        lastMissingHistoryUserMsgId: 'turn-missing',
      })
    ).toBe(false);
  });

  it('marks dispatch recovery only after waiting five minutes for missing history sync', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    try {
      const continueSession = vi.fn(async () => {});
      const startSession = vi.fn(async () => {});
      const cancelSession = vi.fn(async () => ({ success: true }));
      const sessionId = 'session-missing-history' as SessionId;
      const roomId = `session-${sessionId}`;
      const upsertDocMeta = vi.fn(async () => {});
      const cleanSessionDoc = vi.fn(async () => {});
      const unsubscribeMirror = vi.fn();
      const recordChatFailure = vi.fn(async () => {});
      const sessionMeta = {
        id: sessionId,
        machineId: 'machine-1',
        userId: 'user-1',
        createdAt: new Date().toISOString(),
        cliType: 'builtin',
        agentType: 'codex',
        status: { type: 'idle' as const },
        latestUserMsgId: 'turn-missing',
      } satisfies SessionMeta;

      const sessionDoc = withHistoryPort({
        mirror: {
          subscribe: vi.fn(() => unsubscribeMirror),
        },
        getMetaState: vi.fn(async () => sessionMeta),
        getHistory: vi.fn(() => []),
        setStatus: vi.fn(async () => {}),
        waitForRemoteSync: vi.fn(async () => {}),
        waitUntilSynced: vi.fn(async () => true),
        ensureDocRoomJoined: vi.fn(() => new Promise<void>(() => {})),
        getDocRoomStatus: vi.fn(() => 'joined'),
        onDocRoomStatusChange: vi.fn(() => vi.fn()),
        rejoinDocRoom: vi.fn(async () => {}),
      });

      const workspaceDocument = {
        repo: {
          getDocMeta: vi.fn(async () => ({ meta: sessionMeta })),
          upsertDocMeta,
        },
        getOrCreateSessionDoc: vi.fn(async () => withSessionData(sessionDoc)),
        cleanSessionDoc,
      } as unknown as LoroDocumentManager;

      const watcher = createWatcher({
        logger: createSilentLogger(),
        machineId: 'machine-1',
        workspaceId: 'workspace-1' as WorkspaceId,
        workspaceDocument,
        executionService: {
          getExecutionSnapshot: vi.fn(() => ({
            hasActiveTurn: false,
            hasBlockingPendingCreate: false,
            hasReusableSession: false,
          })),
          continueSession,
          startSession,
          cancelSession,
        } as unknown as SessionExecutionService,
        canUseMachine: createAllowMachineAccess(),
        recordChatFailure,
      });

      const run = runMaybeHandleSession(watcher, sessionId);
      await vi.advanceTimersByTimeAsync(0);
      await flushMicrotasks(50);

      expect(sessionDoc.ensureDocRoomJoined).toHaveBeenCalledTimes(1);
      expect(sessionDoc.waitUntilSynced).not.toHaveBeenCalled();
      expect(sessionDoc.mirror.subscribe).toHaveBeenCalledTimes(1);
      // The wait itself must not mutate session.status: a non-idle setStatus
      // here would refresh lastRunningSeen and re-light the "Working" indicator.
      expect(sessionDoc.setStatus).not.toHaveBeenCalled();
      expect(upsertDocMeta).not.toHaveBeenCalled();

      const elapsedMs = Date.now();
      await vi.advanceTimersByTimeAsync(5 * 60_000 - elapsedMs - 1);
      await flushMicrotasks();
      expect(upsertDocMeta).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await run;

      expect(startSession).not.toHaveBeenCalled();
      expect(continueSession).not.toHaveBeenCalled();
      expect(upsertDocMeta).toHaveBeenCalledWith(roomId, {
        status: { type: 'idle' },
        lastMissingHistoryUserMsgId: 'turn-missing',
        missingHistoryUserMsgIds: { 'turn-missing': true },
      });
      expect(recordChatFailure).toHaveBeenCalledWith(
        sessionDoc,
        'message_delivery_failed',
        expect.any(String)
      );
      expect(cleanSessionDoc).toHaveBeenCalledWith(sessionId, { preserveStatus: true });
      expect(unsubscribeMirror).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps retrying rejoin with backoff while the joined history room stays disconnected', async () => {
    vi.useFakeTimers();
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const continueSession = vi.fn(async () => {});
      const startSession = vi.fn(async () => {});
      const cancelSession = vi.fn(async () => ({ success: true }));
      const sessionId = 'session-history-disconnect' as SessionId;
      const sessionMeta = {
        id: sessionId,
        machineId: 'machine-1',
        userId: 'user-1',
        createdAt: new Date().toISOString(),
        cliType: 'builtin',
        agentType: 'codex',
        status: { type: 'idle' as const },
        latestUserMsgId: 'turn-missing',
      } satisfies SessionMeta;
      let roomStatusListener:
        | ((status: 'connecting' | 'joined' | 'reconnecting' | 'disconnected' | 'error') => void)
        | undefined;

      const sessionDoc = withHistoryPort({
        mirror: {
          subscribe: vi.fn(() => vi.fn()),
        },
        getMetaState: vi.fn(async () => sessionMeta),
        getHistory: vi.fn(() => []),
        setStatus: vi.fn(async () => {}),
        waitForRemoteSync: vi.fn(async () => {}),
        waitUntilSynced: vi.fn(async () => true),
        ensureDocRoomJoined: vi.fn(async () => {}),
        getDocRoomStatus: vi.fn(() => 'joined'),
        onDocRoomStatusChange: vi.fn((listener: NonNullable<typeof roomStatusListener>) => {
          roomStatusListener = listener;
          return vi.fn();
        }),
        rejoinDocRoom: vi.fn(async () => {}),
      });

      const workspaceDocument = {
        repo: {
          getDocMeta: vi.fn(async () => ({ meta: sessionMeta })),
          upsertDocMeta: vi.fn(async () => {}),
        },
        getOrCreateSessionDoc: vi.fn(async () => withSessionData(sessionDoc)),
        cleanSessionDoc: vi.fn(async () => {}),
      } as unknown as LoroDocumentManager;

      const watcher = createWatcher({
        logger: createSilentLogger(),
        machineId: 'machine-1',
        workspaceId: 'workspace-1' as WorkspaceId,
        workspaceDocument,
        executionService: {
          getExecutionSnapshot: vi.fn(() => ({
            hasActiveTurn: false,
            hasBlockingPendingCreate: false,
            hasReusableSession: false,
          })),
          continueSession,
          startSession,
          cancelSession,
        } as unknown as SessionExecutionService,
        canUseMachine: createAllowMachineAccess(),
      });

      const run = runMaybeHandleSession(watcher, sessionId);
      await vi.advanceTimersByTimeAsync(0);
      await flushMicrotasks(50);
      expect(roomStatusListener).toBeDefined();

      roomStatusListener?.('disconnected');
      await flushMicrotasks();
      expect(sessionDoc.rejoinDocRoom).not.toHaveBeenCalled();
      // The wait must not mutate session.status; mutating it here would
      // refresh lastRunningSeen and cause the UI to re-light "Working".
      expect(sessionDoc.setStatus).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(500);
      await flushMicrotasks();
      expect(sessionDoc.rejoinDocRoom).toHaveBeenCalledTimes(1);

      // A later failure event schedules another attempt with exponential
      // backoff (1s backoff + 500ms jitter for the second attempt).
      roomStatusListener?.('error');
      await vi.advanceTimersByTimeAsync(1_400);
      await flushMicrotasks();
      expect(sessionDoc.rejoinDocRoom).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(100);
      await flushMicrotasks();
      expect(sessionDoc.rejoinDocRoom).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await run;
    } finally {
      randomSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('exits the history-sync wait without mutating status when the pending pointer already cleared', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    try {
      const sessionId = 'session-pending-cleared' as SessionId;
      // The outer watcher read (maybeHandleSession) sees pending metadata that
      // has already been replaced by a newer queued-message pointer — enough
      // to trigger `waitForPendingUserTurnHistorySync` via the usual path.
      const outerMeta = {
        id: sessionId,
        machineId: 'machine-1',
        userId: 'user-1',
        createdAt: new Date().toISOString(),
        cliType: 'builtin',
        agentType: 'codex',
        status: { type: 'idle' as const },
        latestUserMsgId: 'turn-newly-pending',
        lastHandledUserMsgId: 'turn-previous-handled',
      } satisfies SessionMeta;
      // By the time the wait runs `waitUntilSynced` + `getMetaState`, the
      // session doc itself already shows the turn has been handled (the race
      // where a fresher meta update arrived locally between checks).
      const freshSessionDocMeta = {
        ...outerMeta,
        lastHandledUserMsgId: 'turn-newly-pending',
      } satisfies SessionMeta;

      const getMetaState = vi
        .fn()
        .mockResolvedValueOnce(outerMeta)
        .mockResolvedValue(freshSessionDocMeta);

      const sessionDoc = withHistoryPort({
        mirror: {
          subscribe: vi.fn(() => vi.fn()),
        },
        getMetaState,
        getHistory: vi.fn(() => []),
        setStatus: vi.fn(async () => {}),
        waitForRemoteSync: vi.fn(async () => {}),
        waitUntilSynced: vi.fn(async () => true),
        ensureDocRoomJoined: vi.fn(async () => {}),
        getDocRoomStatus: vi.fn(() => 'joined'),
        onDocRoomStatusChange: vi.fn(() => vi.fn()),
        rejoinDocRoom: vi.fn(async () => {}),
      });

      const upsertDocMeta = vi.fn(async () => {});
      const workspaceDocument = {
        repo: {
          getDocMeta: vi.fn(async () => ({ meta: outerMeta })),
          upsertDocMeta,
        },
        getOrCreateSessionDoc: vi.fn(async () => withSessionData(sessionDoc)),
        cleanSessionDoc: vi.fn(async () => {}),
      } as unknown as LoroDocumentManager;

      const watcher = createWatcher({
        logger: createSilentLogger(),
        machineId: 'machine-1',
        workspaceId: 'workspace-1' as WorkspaceId,
        workspaceDocument,
        executionService: {
          getExecutionSnapshot: vi.fn(() => ({
            hasActiveTurn: false,
            hasBlockingPendingCreate: false,
            hasReusableSession: false,
          })),
          continueSession: vi.fn(async () => {}),
          startSession: vi.fn(async () => {}),
          cancelSession: vi.fn(async () => ({ success: true })),
        } as unknown as SessionExecutionService,
        canUseMachine: createAllowMachineAccess(),
      });

      const run = runMaybeHandleSession(watcher, sessionId);
      await vi.advanceTimersByTimeAsync(0);
      await flushMicrotasks(50);
      await run;

      // The wait must not mutate session.status. A non-idle setStatus here
      // would refresh lastRunningSeen and make the UI re-light the "Working"
      // indicator after the turn had already completed — the regression this
      // test guards against.
      expect(sessionDoc.setStatus).not.toHaveBeenCalled();
      expect(sessionDoc.waitUntilSynced).toHaveBeenCalled();
      // The second (post-sync) getMetaState is what proves the fresh re-read
      // happened: if we skipped it, the wait would hang for 5 minutes.
      expect(getMetaState.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * The settle tests all need the same shape: an owned idle session whose meta
   * and history are supplied, with every doc method the wait path would reach so
   * that entering the wait is observable rather than a five-minute hang.
   */
  const createSettleHarness = (
    sessionId: SessionId,
    initialMeta: Omit<
      SessionMeta,
      'id' | 'machineId' | 'userId' | 'createdAt' | 'cliType' | 'agentType' | 'status'
    >,
    history: SessionHistoryInput[],
    /** Overrides the repo read only, so a test can land a send mid-settle. */
    repoMetaOverride?: Partial<SessionMeta>
  ) => {
    const state = {
      meta: {
        id: sessionId,
        machineId: 'machine-1',
        userId: 'user-1',
        createdAt: new Date().toISOString(),
        cliType: 'builtin',
        agentType: 'codex',
        status: { type: 'idle' },
        ...initialMeta,
      } satisfies SessionMeta as SessionMeta,
    };
    const upsertDocMeta = vi.fn(async (_roomId: string, patch: Partial<SessionMeta>) => {
      state.meta = { ...state.meta, ...patch };
    });
    const recordChatFailure = vi.fn(async () => {});
    const startSession = vi.fn(async () => {});
    const continueSession = vi.fn(async () => {});
    const sessionDoc = withHistoryPort({
      roomId: `session-${sessionId}`,
      mirror: { subscribe: vi.fn(() => vi.fn()) },
      getMetaState: vi.fn(async () => state.meta),
      getHistory: vi.fn(() => history),
      setStatus: vi.fn(async () => {}),
      // Reaching any of these means the bounded history wait was entered.
      waitUntilSynced: vi.fn(async () => true),
      ensureDocRoomJoined: vi.fn(async () => {}),
      getDocRoomStatus: vi.fn(() => 'joined'),
      onDocRoomStatusChange: vi.fn(() => vi.fn()),
      rejoinDocRoom: vi.fn(async () => {}),
    });
    const watcher = createWatcher({
      logger: createSilentLogger(),
      machineId: 'machine-1',
      workspaceId: 'workspace-1' as WorkspaceId,
      workspaceDocument: {
        repo: {
          getDocMeta: vi.fn(async () => ({ meta: { ...state.meta, ...repoMetaOverride } })),
          upsertDocMeta,
        },
        getOrCreateSessionDoc: vi.fn(async () => withSessionData(sessionDoc)),
        cleanSessionDoc: vi.fn(async () => {}),
      } as unknown as LoroDocumentManager,
      executionService: {
        getExecutionSnapshot: vi.fn(() => ({
          hasActiveTurn: false,
          hasBlockingPendingCreate: false,
          hasReusableSession: false,
        })),
        continueSession,
        startSession,
        cancelSession: vi.fn(async () => ({ success: true })),
      } as unknown as SessionExecutionService,
      canUseMachine: createAllowMachineAccess(),
      recordChatFailure,
    } as unknown as WatcherDeps);

    return {
      watcher,
      sessionDoc,
      upsertDocMeta,
      recordChatFailure,
      startSession,
      continueSession,
      meta: () => state.meta,
      /** Settlement must never rewrite the producer-owned pointer. */
      expectPointerNeverRewritten: () => {
        for (const [, patch] of upsertDocMeta.mock.calls) {
          expect(patch).not.toHaveProperty('latestUserMsgId');
        }
      },
    };
  };

  it('settles a stale activation pointer instead of accusing a turn that already ran', async () => {
    const sessionId = 'session-stale-pointer' as SessionId;
    // The shape a drained message queue used to leave behind: the pointer still
    // names the first direct send while `lastHandledUserMsgId` has advanced to a
    // later turn, so the pair never becomes equal on its own.
    const h = createSettleHarness(
      sessionId,
      { latestUserMsgId: 'turn-a', lastHandledUserMsgId: 'turn-b' },
      [
        { ...createPendingUserTurn('turn-a', 'first'), status: 'handled', read: true },
        { ...createPendingUserTurn('turn-b', 'second'), status: 'handled', read: true },
      ]
    );

    await runMaybeHandleSession(h.watcher, sessionId);

    // History already answered for `turn-a`, so no waiting and no accusation.
    expect(h.sessionDoc.waitUntilSynced).not.toHaveBeenCalled();
    expect(h.recordChatFailure).not.toHaveBeenCalled();
    // The activation is retired, so the session can stop being watched instead
    // of re-checking this same stale pair forever.
    expect(hasPendingUserTurnActivation(h.meta())).toBe(false);
    expect(h.meta().settledActivationUserMsgId).toBe('turn-a');
    expect(h.meta().latestUserMsgId).toBe('turn-a');
    h.expectPointerNeverRewritten();
  });

  it('settles a stale pointer without unprotecting an already-acknowledged turn', async () => {
    const sessionId = 'session-stale-with-marker' as SessionId;
    // `lastMissingHistoryUserMsgId` is a SINGLE slot. Turn X was acknowledged as
    // undelivered and its payload has since arrived as `pending`; only the
    // marker keeps it out of dispatch. Settling the unrelated stale pointer A
    // must not evict X from that slot.
    const history = [
      createPendingUserTurn('turn-x', 'never delivered'),
      { ...createPendingUserTurn('turn-a', 'first'), status: 'handled' as const, read: true },
      { ...createPendingUserTurn('turn-b', 'second'), status: 'handled' as const, read: true },
    ];
    const h = createSettleHarness(
      sessionId,
      {
        latestUserMsgId: 'turn-a',
        lastHandledUserMsgId: 'turn-b',
        lastMissingHistoryUserMsgId: 'turn-x',
      },
      history
    );

    await runMaybeHandleSession(h.watcher, sessionId);

    // X keeps the slot, so it stays undispatchable...
    expect(h.meta().lastMissingHistoryUserMsgId).toBe('turn-x');
    expect(findNextDispatchableUserTurn(history, h.meta())).toBeNull();
    // ...and the stale pointer still settled.
    expect(hasPendingUserTurnActivation(h.meta())).toBe(false);

    // A second pass must not resurrect X either.
    await runMaybeHandleSession(h.watcher, sessionId);
    expect(h.startSession).not.toHaveBeenCalled();
    expect(h.continueSession).not.toHaveBeenCalled();
  });

  it('does not accuse a newer activation when only part of the pointer state settles', async () => {
    const sessionId = 'session-partial-settle' as SessionId;
    // Crash-mid-turn left `processing=turn-a` behind after turn-a reached a
    // terminal status, and turn-c has since been published but has not synced.
    // Retiring turn-a must not report the session settled: turn-c is a real
    // activation and still needs its history-sync window.
    const h = createSettleHarness(
      sessionId,
      {
        processingUserMsgId: 'turn-a',
        latestUserMsgId: 'turn-c',
        lastHandledUserMsgId: 'turn-a',
      },
      [{ ...createPendingUserTurn('turn-a', 'first'), status: 'handled', read: true }]
    );

    void runMaybeHandleSession(h.watcher, sessionId);
    await vi.waitFor(() => {
      expect(h.sessionDoc.ensureDocRoomJoined).toHaveBeenCalled();
    });

    // turn-a is retired, turn-c keeps its activation and its grace window.
    expect(h.meta().processingUserMsgId).toBeUndefined();
    expect(h.recordChatFailure).not.toHaveBeenCalled();
    expect(getPendingUserTurnActivationId(h.meta())).toBe('turn-c');
    h.expectPointerNeverRewritten();
    h.watcher.stop();
  });

  it('does not accuse a turn published while the stale pointer was being settled', async () => {
    const sessionId = 'session-settle-race' as SessionId;
    // The outer read sees the stale pair; by the time settling re-reads meta a
    // producer has published turn-c, whose entry has not synced yet. Settling
    // must stand down rather than hand turn-c to missing-history recovery.
    const h = createSettleHarness(
      sessionId,
      { latestUserMsgId: 'turn-a', lastHandledUserMsgId: 'turn-b' },
      [
        { ...createPendingUserTurn('turn-a', 'first'), status: 'handled', read: true },
        { ...createPendingUserTurn('turn-b', 'second'), status: 'handled', read: true },
      ],
      { latestUserMsgId: 'turn-c' }
    );

    void runMaybeHandleSession(h.watcher, sessionId);
    await vi.waitFor(() => {
      expect(h.sessionDoc.ensureDocRoomJoined).toHaveBeenCalled();
    });

    // turn-c gets the grace window, and nothing was written against it.
    expect(h.recordChatFailure).not.toHaveBeenCalled();
    expect(h.upsertDocMeta).not.toHaveBeenCalled();
    h.watcher.stop();
  });

  it('retries syncRoostHistory with backoff while waiting for a remote Roost user turn and cancels on arrival', async () => {
    vi.useFakeTimers();
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const sessionId = 'session-roost-404-catchup' as SessionId;
      const history: SessionHistoryInput[] = [];
      const syncCalls: number[] = [];
      let abortedOnFinish = false;
      const h = createSettleHarness(
        sessionId,
        { historyBackend: 'roost', latestUserMsgId: 'turn-roost-1' },
        history
      );
      Object.assign(h.sessionDoc, {
        sessionId,
        historyBackend: 'roost',
        historyBackendFactory: async (doc: SessionDocument) => {
          const backend = await createSessionBackend({ ...doc } as SessionDocument, {
            ...h.meta(),
            historyBackend: 'loro',
          });
          return Object.assign(Object.create(backend), { kind: 'roost' as const });
        },
        syncRoostHistory: vi.fn(async (options?: { signal?: AbortSignal }) => {
          options?.signal?.addEventListener('abort', () => {
            abortedOnFinish = true;
          });
          syncCalls.push(Date.now());
          if (syncCalls.length === 2) {
            history.push(createPendingUserTurn('turn-roost-1', 'hello over roost'));
          }
          return true;
        }),
      });

      const pendingDispatch = runMaybeHandleSession(h.watcher, sessionId);
      await vi.advanceTimersByTimeAsync(0);
      await flushMicrotasks(50);
      expect(syncCalls).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(100);
      await flushMicrotasks(50);
      await pendingDispatch;
      expect(syncCalls).toHaveLength(2);
      expect(abortedOnFinish).toBe(true);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(syncCalls).toHaveLength(2);
      h.watcher.stop();
    } finally {
      randomSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});
